import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type Command, PROTOCOL_VERSION } from '../server/protocol.ts';
import {
  connect,
  admitGuest,
  configureTable,
  harness,
  type Client,
  type Harness,
  listen,
  ORIGIN,
  request,
  signIn,
  upgradeStatus,
} from './helpers.ts';

let h: Harness;
let port: number;
let host: string;
let guest: string;
let tableId: string;
let invite: string;

before(async () => {
  h = await harness({ dealer: () => 1 });
  port = await listen(h);
  host = await signIn(h, '1001');
  guest = await signIn(h, '1002');
  ({ tableId, invite } = (await request(h, 'POST', '/api/tables', host)).json());
  configureTable(h, tableId);
});
after(() => h.close());

test('the handshake requires the page origin, a session, a seat, and membership', async () => {
  assert.equal(await upgradeStatus(port, tableId, { origin: 'https://evil.example', cookie: host }), 403);
  assert.equal(await upgradeStatus(port, tableId, { cookie: host }), 403);
  assert.equal(await upgradeStatus(port, tableId, { origin: ORIGIN }), 401);
  assert.equal(await upgradeStatus(port, tableId, { origin: ORIGIN, cookie: 'pokerbot-local=forged' }), 401);
  assert.equal(await upgradeStatus(port, tableId, { origin: ORIGIN, cookie: guest }), 404, 'not yet seated');
  assert.equal(await upgradeStatus(port, 'x'.repeat(22), { origin: ORIGIN, cookie: host }), 404);
  assert.equal(await upgradeStatus(port, tableId, { origin: ORIGIN, cookie: host }), 101);
});

test('seat changes reach connected players without reloading; disconnects keep seats', async () => {
  const hostSocket = await connect(port, tableId, { origin: ORIGIN, cookie: host });
  const first = await hostSocket.next((m) => m.type === 'snapshot');
  assert.equal(first.seats[0].connected, true);
  assert.equal(first.seats[1], null);

  await admitGuest(h, tableId, '1002', guest, invite);
  const joined = await hostSocket.next((m) => m.type === 'snapshot' && m.seats[1] !== null);
  assert.ok(joined.version > first.version);
  assert.equal(joined.seats[1].userId, '1002');
  assert.equal(joined.seats[1].connected, false);

  const guestSocket = await connect(port, tableId, { origin: ORIGIN, cookie: guest });
  assert.equal(
    (await hostSocket.next((m) => m.type === 'snapshot' && m.seats[1]?.connected)).seats[1].name,
    'Player 2',
  );
  guestSocket.ws.close();
  const dropped = await hostSocket.next((m) => m.type === 'snapshot' && m.seats[1] && !m.seats[1].connected);
  assert.equal(dropped.seats[1].userId, '1002');

  const back = await connect(port, tableId, { origin: ORIGIN, cookie: guest });
  const restored = await back.next((m) => m.type === 'snapshot');
  assert.equal(restored.seats[1].userId, '1002');
  assert.equal(restored.seats[1].connected, true);
  for (const message of [...hostSocket.messages, ...back.messages])
    assert.ok(!JSON.stringify(message).includes(invite));
  hostSocket.ws.close();
  back.ws.close();
});

test('unknown messages are rejected and oversized messages close the socket', async () => {
  const socket = await connect(port, tableId, { origin: ORIGIN, cookie: host });
  await socket.next((m) => m.type === 'snapshot');
  socket.ws.send(JSON.stringify({ type: 'nonsense' }));
  assert.equal((await socket.next((m) => m.type === 'error')).code, 'unknown-message');
  socket.ws.send('x'.repeat(5000));
  assert.equal((await socket.closed).code, 1009);
});

test('a stalled membership check bounds queued socket commands', { timeout: 5000 }, async (t) => {
  const local = await harness({ dealer: () => 1 });
  t.after(() => local.close());
  const localPort = await listen(local);
  const cookie = await signIn(local, '1001');
  const created = (await request(local, 'POST', '/api/tables', cookie)).json<{ tableId: string }>();
  const socket = await connect(localPort, created.tableId, { origin: ORIGIN, cookie });
  t.after(() => socket.ws.close());
  await socket.next((message) => message.type === 'snapshot');
  local.clock.now += 31_000;
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  local.fake.onMemberCheck = async () => {
    checking.resolve();
    await release.promise;
  };
  try {
    socket.ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'command',
        id: 'queued-0000',
        command: { type: 'stop' },
      }),
    );
    await checking.promise;
    for (let i = 1; i < 33; i += 1) {
      socket.ws.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          type: 'command',
          id: `queued-${String(i).padStart(4, '0')}`,
          command: { type: 'stop' },
        }),
      );
    }
    assert.deepEqual(await socket.closed, { code: 1008, reason: 'Too many pending messages' });
  } finally {
    release.resolve();
  }
});

test('logout closes that session’s sockets', async () => {
  const cookie = await signIn(h, '1001');
  const socket = await connect(port, tableId, { origin: ORIGIN, cookie });
  await socket.next((m) => m.type === 'snapshot');
  await request(h, 'POST', '/auth/logout', cookie);
  assert.equal((await socket.closed).code, 4001);
  assert.equal(await upgradeStatus(port, tableId, { origin: ORIGIN, cookie }), 401);
});

test('protected reads share a short membership cache and a confirmed removal revokes every session', async () => {
  const firstCookie = await signIn(h, '1002');
  const secondCookie = await signIn(h, '1002');
  const first = await connect(port, tableId, { origin: ORIGIN, cookie: firstCookie });
  const second = await connect(port, tableId, { origin: ORIGIN, cookie: secondCookie });
  await first.next((m) => m.type === 'snapshot');
  await second.next((m) => m.type === 'snapshot');
  h.fake.users.get('1002')!.member = false;
  try {
    assert.equal(
      (await request(h, 'GET', '/api/tables', firstCookie)).statusCode,
      200,
      'use the fresh cached verification',
    );
    h.clock.now += 31_000;
    const denied = await request(h, 'GET', `/api/history/${tableId}`, firstCookie);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().code, 'not-member');
    for (const socket of [first, second]) assert.equal((await socket.closed).code, 4003);
    assert.equal(await upgradeStatus(port, tableId, { origin: ORIGIN, cookie: secondCookie }), 401);
    assert.equal(h.tables.seatOf(tableId, '1002'), 2);
  } finally {
    h.fake.users.get('1002')!.member = true;
    first.ws.close();
    second.ws.close();
  }
});

test('a passive socket must revalidate before receiving a new table snapshot', async () => {
  const cookie = await signIn(h, '1002');
  const socket = await connect(port, tableId, { origin: ORIGIN, cookie });
  await socket.next((m) => m.type === 'snapshot');
  h.fake.users.get('1002')!.member = false;
  h.clock.now += 31_000;
  try {
    h.hub.broadcast(tableId);
    assert.equal((await socket.closed).code, 4003);
    assert.equal(socket.messages.filter((message) => message.type === 'snapshot').length, 1);
  } finally {
    h.fake.users.get('1002')!.member = true;
    socket.ws.close();
  }
});

test('an idle socket closes when its session expires', { timeout: 3000 }, async (t) => {
  const local = await harness({ env: { SESSION_SECONDS: '300' } });
  t.after(() => local.close());
  const localPort = await listen(local);
  const cookie = await signIn(local, '1001');
  const created = (await request(local, 'POST', '/api/tables', cookie)).json<{ tableId: string }>();
  local.clock.now += 299_800;
  const socket = await connect(localPort, created.tableId, { origin: ORIGIN, cookie });
  t.after(() => socket.ws.close());
  await socket.next((m) => m.type === 'snapshot');
  local.clock.now += 200;
  assert.deepEqual(await socket.closed, { code: 4001, reason: 'signed-out' });
  assert.equal(await upgradeStatus(localPort, created.tableId, { origin: ORIGIN, cookie }), 401);
});

test(
  'a Fluxer outage allows bounded live play but blocks host actions and unrelated reads',
  { timeout: 5000 },
  async (t) => {
    const local = await harness({ dealer: () => 1 });
    t.after(() => local.close());
    const localPort = await listen(local);
    const hostCookie = await signIn(local, '1001');
    const guestCookie = await signIn(local, '1002');
    const created = (await request(local, 'POST', '/api/tables', hostCookie)).json<{
      tableId: string;
      invite: string;
    }>();
    const path = `/api/tables/${created.tableId}`;
    configureTable(local, created.tableId);
    await admitGuest(local, created.tableId, '1002', guestCookie, created.invite);
    assert.equal(
      local.play.command('1001', created.tableId, 'fund-host', {
        type: 'buyin',
        userId: '1001',
        chips: 1000,
        amountMinor: 0,
        currency: 'USD',
      }).ok,
      true,
    );
    const idle = (await request(local, 'POST', '/api/tables', hostCookie)).json();
    const socket = await connect(localPort, created.tableId, { origin: ORIGIN, cookie: hostCookie });
    t.after(() => socket.ws.close());
    const send = async (client: Client, id: string, command: Command) => {
      client.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: 'command', id, command }));
      return client.next((m) => m.type === 'ack' && m.id === id);
    };
    local.clock.now += 29_000;
    assert.equal((await send(socket, 'start-hand', { type: 'start' })).ok, true);
    local.clock.now += 2_000;
    local.fake.outage = true;
    assert.equal((await request(local, 'GET', `/api/session?tableId=${created.tableId}`, hostCookie)).statusCode, 200);
    const snapshot = await request(local, 'GET', path, hostCookie);
    assert.equal(snapshot.statusCode, 200);
    const { id: handId, turn } = snapshot.json<{ hand: { id: number; turn: number } }>().hand;
    assert.equal(await upgradeStatus(localPort, created.tableId, { origin: ORIGIN, cookie: guestCookie }), 101);
    assert.equal(await upgradeStatus(localPort, idle.tableId, { origin: ORIGIN, cookie: hostCookie }), 503);
    assert.equal((await request(local, 'GET', '/api/history', hostCookie)).statusCode, 503);
    assert.equal((await request(local, 'POST', `${path}/invite`, hostCookie)).statusCode, 503);
    assert.equal((await send(socket, 'stop-hand', { type: 'stop' })).code, 'fluxer-unavailable');
    assert.equal((await send(socket, 'call-blind', { type: 'act', handId, turn, action: 'call' })).ok, true);

    local.clock.now += 270_000;
    assert.equal(
      (await request(local, 'GET', path, hostCookie)).statusCode,
      503,
      'failures cannot extend the five-minute grace',
    );
    local.hub.broadcast(created.tableId);
    assert.equal((await socket.closed).code, 1013);
    local.fake.outage = false;
    local.clock.now += 5_000;
    assert.equal(
      (await request(local, 'GET', '/api/history', hostCookie)).statusCode,
      200,
      'outages do not revoke the session',
    );
  },
);

test(
  'a live action advances both the ack and snapshot while a stale membership check is in flight',
  { timeout: 5000 },
  async (t) => {
    const local = await harness({ dealer: () => 1 });
    t.after(() => local.close());
    const localPort = await listen(local);
    const master = await signIn(local, '1001');
    const opponent = await signIn(local, '1002');
    const created = (await request(local, 'POST', '/api/tables', master)).json<{ tableId: string; invite: string }>();
    configureTable(local, created.tableId);
    await admitGuest(local, created.tableId, '1002', opponent, created.invite);
    assert.equal(
      local.play.command('1001', created.tableId, 'fund-host', {
        type: 'buyin',
        userId: '1001',
        chips: 1000,
        amountMinor: 0,
        currency: 'USD',
      }).ok,
      true,
    );
    const socket = await connect(localPort, created.tableId, { origin: ORIGIN, cookie: master });
    t.after(() => socket.ws.close());
    await socket.next((message) => message.type === 'snapshot');
    local.clock.now += 29_000;
    assert.equal(local.play.command('1001', created.tableId, 'start-hand', { type: 'start' }).ok, true);
    const starting = await socket.next((message) => message.type === 'snapshot' && message.hand !== null);
    assert.ok(starting.hand);
    local.clock.now += 2_000;
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let lookups = 0;
    local.fake.onMemberCheck = async (userId) => {
      if (userId !== '1001') return;
      lookups += 1;
      checking.resolve();
      await release.promise;
    };
    try {
      const { id: handId, turn } = starting.hand;
      socket.ws.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          type: 'command',
          id: 'call-blind',
          command: { type: 'act', handId, turn, action: 'call' },
        }),
      );
      await checking.promise;
      // The server broadcasts committed state before acknowledging its command.
      const advanced = await socket.next((message) => message.type === 'snapshot' && message.hand?.toAct === 2);
      assert.equal(advanced.hand?.currentBet, 10);
      assert.equal((await socket.next((message) => message.type === 'ack' && message.id === 'call-blind')).ok, true);
      assert.equal(lookups, 1, 'the broadcast shares the action’s background check');
      local.fake.users.get('1001')!.member = false;
    } finally {
      release.resolve();
    }
    assert.deepEqual(await socket.closed, { code: 4003, reason: 'not-member' });
    assert.equal((await request(local, 'GET', '/api/session', master)).statusCode, 401);
  },
);
