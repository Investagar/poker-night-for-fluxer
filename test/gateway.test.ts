import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { Fluxer } from '../server/fluxer.ts';
import { FluxerGateway } from '../server/gateway.ts';
import { loadConfig } from '../server/config.ts';
import { BOT_TOKEN, CHANNEL_ID, FakeFluxer, type FakeMessage, GUILD_ID } from './fake-fluxer.ts';
import { env, harness } from './helpers.ts';

interface Payload {
  op: number;
  d?: unknown;
  s?: number;
  t?: string;
}

/** Reads one field after `in`-narrowing, so every access is checked at runtime. */
function field(payload: Payload, name: string): unknown {
  const { d } = payload;
  return d !== null && typeof d === 'object' && name in d ? (d as Record<string, unknown>)[name] : undefined;
}

interface GatewayServer {
  url: string;
  /** Resolves to the next accepted connection; the wait expires if the client stops reconnecting. */
  nextConnection(timeoutMs?: number): Promise<Connection>;
  close(): Promise<void>;
}

interface Connection {
  requestUrl: string;
  /** Resolves to the next client payload matching the predicate. */
  next(predicate?: (payload: Payload) => boolean, timeoutMs?: number): Promise<Payload>;
  send(payload: Payload): void;
  /** Wait for the client to receive all preceding frames, including dispatches queued behind a slow handler. */
  flush(): Promise<void>;
  close(code: number, reason: string): Promise<void>;
  /** Resolves when the client closes this socket, with its close code. */
  closed(): Promise<number>;
  /** Stops the automatic heartbeat ACKs, simulating a dead link. */
  stopAcks: boolean;
}

const HELLO_MS = 80;

function gatewayServer(): Promise<GatewayServer> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const accepted: Connection[] = [];
  const pending: ((connection: Connection) => void)[] = [];
  const register = (connection: Connection): void => {
    const waiter = pending.shift();
    if (waiter) waiter(connection);
    else accepted.push(connection);
  };

  wss.on('connection', (socket, request) => {
    const waiters: { predicate: (p: Payload) => boolean; resolve: (p: Payload) => void }[] = [];
    const received: Payload[] = [];
    let cursor = 0;
    const closed = Promise.withResolvers<number>();
    const connection: Connection = {
      requestUrl: request.url ?? '',
      stopAcks: false,
      next(predicate = () => true, timeoutMs = 5_000): Promise<Payload> {
        const index = received.findIndex((p, i) => i >= cursor && predicate(p));
        if (index >= 0) {
          cursor = index + 1;
          return Promise.resolve(received[index]);
        }
        const { promise, resolve, reject } = Promise.withResolvers<Payload>();
        const waiter = {
          predicate,
          resolve: (p: Payload) => {
            clearTimeout(timer);
            resolve(p);
          },
        };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('timed out waiting for gateway payload'));
        }, timeoutMs);
        waiters.push(waiter);
        return promise;
      },
      send(payload: Payload): void {
        socket.send(JSON.stringify(payload));
      },
      async flush() {
        socket.ping();
        await once(socket, 'pong');
      },
      close(code: number, reason: string): Promise<void> {
        socket.close(code, reason);
        return once(socket, 'close').then(() => undefined);
      },
      closed: () => closed.promise,
    };
    socket.on('message', (chunk: Buffer) => {
      const payload = JSON.parse(chunk.toString('utf8')) as Payload;
      received.push(payload);
      // A live gateway ACKs every client heartbeat so the keepalive never interferes with
      // what a test asserts; tests that need a missed ACK set `stopAcks` first.
      if (payload.op === 1 && !connection.stopAcks) socket.send(JSON.stringify({ op: 11 }));
      const waiter = waiters.find((w) => w.predicate(payload));
      if (waiter) {
        waiters.splice(waiters.indexOf(waiter), 1);
        cursor = received.length;
        waiter.resolve(payload);
      }
    });
    socket.on('close', (code: number) => closed.resolve(code));
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: HELLO_MS } }));
    register(connection);
  });

  const { promise: listening, resolve: resolveListening } = Promise.withResolvers<void>();
  wss.on('listening', () => resolveListening());
  return listening.then(() => {
    const { port } = wss.address() as AddressInfo;
    return {
      url: `ws://127.0.0.1:${port}`,
      nextConnection(timeoutMs = 5_000): Promise<Connection> {
        if (accepted.length) return Promise.resolve(accepted.shift()!);
        const { promise, resolve, reject } = Promise.withResolvers<Connection>();
        const waiter = (connection: Connection) => {
          clearTimeout(timer);
          resolve(connection);
        };
        const timer = setTimeout(() => {
          pending.splice(pending.indexOf(waiter), 1);
          reject(new Error('timed out waiting for a gateway connection'));
        }, timeoutMs);
        pending.push(waiter);
        return promise;
      },
      close: () =>
        new Promise<void>((resolve) => {
          for (const socket of wss.clients) socket.terminate();
          wss.close(() => resolve());
        }),
    };
  });
}

/** Delivers gateway dispatches to an awaited queue instead of wall-clock polling. */
function dispatchQueue() {
  const seen: unknown[] = [];
  const waiters: { predicate: (data: unknown) => boolean; settle: (data: unknown) => void }[] = [];
  let cursor = 0;
  return {
    seen,
    push: (data: unknown): void => {
      seen.push(data);
      const index = waiters.findIndex((waiter) => waiter.predicate(data));
      if (index < 0) return;
      const [waiter] = waiters.splice(index, 1);
      waiter.settle(data);
    },
    /** Resolves on the next matching dispatch; a dispatch that does not match never cancels a waiter. */
    next(predicate: (data: unknown) => boolean, timeoutMs = 2_000): Promise<unknown> {
      const index = seen.findIndex((data, i) => i >= cursor && predicate(data));
      if (index >= 0) {
        cursor = index + 1;
        return Promise.resolve(seen[index]);
      }
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      const waiter = {
        predicate,
        settle: (data: unknown): void => {
          clearTimeout(timer);
          cursor = seen.length;
          resolve(data);
        },
      };
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1);
        reject(new Error('timed out waiting for a dispatch'));
      }, timeoutMs);
      waiters.push(waiter);
      return promise;
    },
  };
}

test('gateway identifies, heartbeats, and resumes after a server-ordered reconnect', { timeout: 15_000 }, async (t) => {
  const server = await gatewayServer();
  const dispatches = dispatchQueue();
  let downCalls = 0;
  const gw = new FluxerGateway(`${server.url}/gateway?v=0&keep=me`, 'bot-token-123', dispatches.push, () => {
    downCalls += 1;
  });
  // Registered before any assertion so a failure still releases the socket and the listening server.
  t.after(async () => {
    gw.stop();
    await server.close();
  });

  gw.start();
  const conn = await server.nextConnection();

  const identify = await conn.next((p) => p.op === 2);
  assert.equal(field(identify, 'token'), 'bot-token-123', 'the raw token is sent without a prefix');
  assert.equal(typeof field(identify, 'properties'), 'object');

  conn.send({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-1' } });
  conn.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'm1', content: '!pokernight' } });
  const first = await dispatches.next((d) => field({ op: 0, d }, 'id') === 'm1');
  assert.deepEqual(first, { id: 'm1', content: '!pokernight' });

  const heartbeat = await conn.next((p) => p.op === 1);
  assert.equal(heartbeat.d, 2, 'the heartbeat carries the last processed dispatch sequence');

  // A drain close keeps the session, so the client resumes inside the 60,000 ms replay window.
  await conn.close(4000, 'Session drain requested; reconnect to continue');
  const conn2 = await server.nextConnection();
  const resume = await conn2.next((p) => p.op === 6);
  assert.equal(field(resume, 'token'), 'bot-token-123');
  assert.equal(field(resume, 'session_id'), 'sess-1');
  assert.equal(field(resume, 'seq'), 2);

  conn2.send({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { id: 'm2' } });
  // RESUMED repeats the last sequence this client already processed; it still ends the handshake.
  conn2.send({ op: 0, t: 'RESUMED', s: 3 });
  await dispatches.next((d) => field({ op: 0, d }, 'id') === 'm2');
  assert.deepEqual(
    dispatches.seen.map((dispatch) => (dispatch as { id?: unknown }).id),
    ['m1', 'm2'],
    'replay delivers each event once',
  );
  assert.equal(downCalls, 0);

  // A beat may already be in flight from before m2, so wait for the one carrying the new sequence.
  const heartbeat2 = await conn2.next((p) => p.op === 1 && p.d === 3);
  assert.equal(heartbeat2.d, 3, 'the sequence survives the resume');

  gw.stop();
  assert.equal(await conn2.closed(), 1000);
});

test('gateway resumes an established session after the server goes away', { timeout: 15_000 }, async (t) => {
  const server = await gatewayServer();
  let downCalls = 0;
  const gw = new FluxerGateway(
    server.url,
    'bot-token-123',
    () => {},
    () => {
      downCalls += 1;
    },
  );
  t.after(async () => {
    gw.stop();
    await server.close();
  });

  gw.start();
  const conn = await server.nextConnection();
  await conn.next((p) => p.op === 2);
  conn.send({ op: 0, t: 'READY', s: 7, d: { session_id: 'sess-going-away' } });

  // 1001 is transient during a server restart or deployment drain, not an intentional client shutdown.
  await conn.close(1001, 'Server restarting');
  const conn2 = await server.nextConnection();
  const resume = await conn2.next((p) => p.op === 6);
  assert.equal(field(resume, 'token'), 'bot-token-123');
  assert.equal(field(resume, 'session_id'), 'sess-going-away');
  assert.equal(field(resume, 'seq'), 7);
  assert.equal(downCalls, 0);
});

test('gateway acknowledges dispatches only after async processing in order', { timeout: 15_000 }, async (t) => {
  const server = await gatewayServer();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const seen: string[] = [];
  const gw = new FluxerGateway(
    server.url,
    'bot-token-123',
    async (data) => {
      const id = String(field({ op: 0, d: data }, 'id') ?? '');
      seen.push(`start:${id}`);
      if (id === 'm2') {
        started.resolve();
        await release.promise;
      }
      seen.push(`end:${id}`);
      if (id === 'm3') finished.resolve();
    },
    () => {},
  );
  t.after(async () => {
    gw.stop();
    await server.close();
  });
  gw.start();
  const conn = await server.nextConnection();
  await conn.next((p) => p.op === 2);
  conn.send({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-async' } });
  conn.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'm2' } });
  conn.send({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { id: 'm3' } });
  await started.promise;
  const pendingBeat = await conn.next((p) => p.op === 1);
  assert.equal(pendingBeat.d, 1, 'an unfinished command is not acknowledged in heartbeats');
  assert.deepEqual(seen, ['start:m2'], 'later dispatches wait for the earlier handler');
  release.resolve();
  await finished.promise;
  assert.deepEqual(seen, ['start:m2', 'end:m2', 'start:m3', 'end:m3']);
  const doneBeat = await conn.next((p) => p.op === 1 && p.d === 3);
  assert.equal(doneBeat.d, 3);
});

test('Resume waits for a running handler and does not execute its replay twice', { timeout: 10000 }, async (t) => {
  const server = await gatewayServer();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const seen: unknown[] = [];
  const gw = new FluxerGateway(
    server.url,
    BOT_TOKEN,
    async (data) => {
      seen.push(data);
      if (data === 'pending') {
        started.resolve();
        await release.promise;
      }
    },
    () => {},
  );
  t.after(async () => {
    release.resolve();
    gw.stop();
    await server.close();
  });
  gw.start();
  const first = await server.nextConnection();
  await first.next((p) => p.op === 2);
  first.send({ op: 0, t: 'READY', s: 1, d: { session_id: 'overlap' } });
  const pending = { op: 0, t: 'MESSAGE_CREATE', s: 2, d: 'pending' };
  first.send(pending);
  await started.promise;
  await first.close(4000, 'reconnect');
  const second = await server.nextConnection();
  assert.equal(field(await second.next((p) => p.op === 6), 'seq'), 1);
  second.send(pending);
  second.send({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: 'next' });
  second.send({ op: 0, t: 'RESUMED', s: 3 });
  await second.flush();
  assert.deepEqual(seen, ['pending']);
  assert.equal((await second.next((p) => p.op === 1)).d, 1);
  release.resolve();
  await second.next((p) => p.op === 1 && p.d === 3);
  assert.deepEqual(seen, ['pending', 'next']);
});

test('Gateway backlog overflow resumes without acknowledging queued messages', { timeout: 10000 }, async (t) => {
  const server = await gatewayServer();
  const release = Promise.withResolvers<void>();
  const seen: unknown[] = [];
  const gw = new FluxerGateway(
    server.url,
    BOT_TOKEN,
    async (data) => {
      seen.push(data);
      await release.promise;
    },
    () => {},
  );
  t.after(async () => {
    release.resolve();
    gw.stop();
    await server.close();
  });
  gw.start();
  const first = await server.nextConnection();
  await first.next((p) => p.op === 2);
  first.send({ op: 0, t: 'READY', s: 1, d: { session_id: 'backlog' } });
  for (let s = 2; s <= 4099; s++) first.send({ op: 0, t: 'MESSAGE_CREATE', s, d: s });
  assert.equal(await first.closed(), 4000);
  const second = await server.nextConnection();
  assert.equal(field(await second.next((p) => p.op === 6), 'seq'), 1);
  second.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: 2 });
  second.send({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: 3 });
  release.resolve();
  await second.next((p) => p.op === 1 && p.d === 3);
  assert.deepEqual(seen, [2, 3]);
});

test(
  'a queued withdrawal stops an in-flight multi-part leaderboard before later posts',
  { timeout: 10000 },
  async (t) => {
    const server = await gatewayServer();
    const fake = new FakeFluxer([{ id: '1001', username: 'reader' }]);
    fake.gateway = server.url;
    const h = await harness({ fake, env: { FLUXER_BOT_COMMANDS: 'true', FLUXER_CHANNEL_ID: CHANNEL_ID } });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(async () => {
      release.resolve();
      await h.close();
      await server.close();
    });
    h.db.exec(`WITH RECURSIVE players(n) AS (VALUES(2000) UNION ALL SELECT n+1 FROM players WHERE n<2119)
    INSERT INTO users(id, name, updated_at) SELECT n, 'Player'||n, 0 FROM players;
    INSERT INTO tables(id, host_id, created_at) VALUES('t', '2000', 0);
    INSERT INTO commands(table_id, user_id, command_id, payload_hash, result, created_at)
      SELECT 't', id, 'buy', 'hash', 'ok', 0 FROM users;
    INSERT INTO ledger_entries(table_id, user_id, actor_id, command_id, kind, amount_minor, currency, chips, created_at)
      SELECT 't', id, id, 'buy', 'buy-in', 1000, 'USD', 1, 0 FROM users;`);
    h.db
      .prepare('INSERT INTO poker_leaderboard_opt_in SELECT id, 1, id, ? FROM users')
      .run(`${fake.origin}|${GUILD_ID}|${CHANNEL_ID}`);
    const post = h.fluxer.postMessage.bind(h.fluxer);
    t.mock.method(h.fluxer, 'postMessage', async (channel: string, text: string, nonce: string) => {
      if (nonce === '5000-0') {
        started.resolve();
        await release.promise;
      }
      return post(channel, text, nonce);
    });
    h.bot.start();
    const conn = await server.nextConnection();
    await conn.next((p) => p.op === 2);
    conn.send({ op: 0, t: 'READY', s: 1, d: { session_id: 'withdraw' } });
    const command = { guild_id: GUILD_ID, channel_id: CHANNEL_ID, type: 0 };
    conn.send({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 2,
      d: { ...command, id: '5000', author: { id: '1001' }, content: '!pokerleaderboard' },
    });
    await started.promise;
    conn.send({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 3,
      d: { ...command, id: '5001', author: { id: '2119' }, content: '!pokerleaderboard opt-out' },
    });
    await conn.flush();
    release.resolve();
    await conn.next((p) => p.op === 1 && p.d === 3);
    assert.deepEqual(
      fake.messages.map((message) => message.nonce),
      ['5000-0', '5001'],
    );
    assert.doesNotMatch(fake.messages[0].content, /Player2119/);
    assert.match(fake.messages[1].content, /Opted out/);
  },
);

test('gateway resumes an unprocessed command after its handler fails', { timeout: 15_000 }, async (t) => {
  const server = await gatewayServer();
  const seen: string[] = [];
  const replayed = Promise.withResolvers<void>();
  let fail = true;
  const gw = new FluxerGateway(
    server.url,
    'bot-token-123',
    async (data) => {
      const id = String(field({ op: 0, d: data }, 'id') ?? '');
      seen.push(id);
      if (id === 'm2' && fail) {
        fail = false;
        throw new Error('provider failed');
      }
      replayed.resolve();
    },
    () => {},
  );
  t.after(async () => {
    gw.stop();
    await server.close();
  });
  gw.start();
  const conn = await server.nextConnection();
  await conn.next((p) => p.op === 2);
  conn.send({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-retry' } });
  conn.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'm2' } });
  assert.equal(await conn.closed(), 4000, 'a failed handler closes with a resumable code');
  const resumed = await server.nextConnection();
  const resume = await resumed.next((p) => p.op === 6);
  assert.equal(field(resume, 'session_id'), 'sess-retry');
  assert.equal(field(resume, 'seq'), 1, 'the failed command stays unacknowledged');
  resumed.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'm2' } });
  resumed.send({ op: 0, t: 'RESUMED', s: 2 });
  await replayed.promise;
  assert.deepEqual(seen, ['m2', 'm2']);
});

test(
  'gateway re-identifies on the same socket after Invalid Session and stops on a fatal close',
  { timeout: 15_000 },
  async (t) => {
    const server = await gatewayServer();
    const dispatches = dispatchQueue();
    let downCalls = 0;
    const down = Promise.withResolvers<void>();
    const gw = new FluxerGateway(server.url, 'bot-token-123', dispatches.push, () => {
      downCalls += 1;
      down.resolve();
    });
    t.after(async () => {
      gw.stop();
      await server.close();
    });

    gw.start();
    const conn = await server.nextConnection();
    await conn.next((p) => p.op === 2, 2_000);
    conn.send({ op: 0, t: 'READY', s: 10, d: { session_id: 'old' } });
    conn.send({ op: 0, t: 'MESSAGE_CREATE', s: 11, d: { id: 'before-invalidation' } });
    await dispatches.next((d) => field({ op: 0, d }, 'id') === 'before-invalidation');

    await conn.close(4000, 'Reconnect');
    const replacement = await server.nextConnection();
    const resume = await replacement.next((p) => p.op === 6);
    assert.equal(field(resume, 'seq'), 11);
    replacement.send({ op: 9, d: false });
    const reidentify = await replacement.next((p) => p.op === 2);
    assert.equal(field(reidentify, 'token'), 'bot-token-123');

    replacement.send({ op: 0, t: 'READY', s: 1, d: { session_id: 'new' } });
    replacement.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'after-invalidation' } });
    await dispatches.next((d) => field({ op: 0, d }, 'id') === 'after-invalidation');

    // An invalid token cannot be fixed by retrying; the client must not reconnect.
    await replacement.close(4004, 'Invalid token');
    await down.promise;
    await assert.rejects(() => server.nextConnection(300), /timed out/);
    assert.equal(downCalls, 1, 'a fatal close reports the connection down exactly once');
  },
);

test('gateway resumes from its last sequence after a heartbeat timeout', { timeout: 15_000 }, async (t) => {
  const server = await gatewayServer();
  const dispatches = dispatchQueue();
  const gw = new FluxerGateway(server.url, 'bot-token-123', dispatches.push, () => {});
  t.after(async () => {
    gw.stop();
    await server.close();
  });

  gw.start();
  const conn = await server.nextConnection();
  await conn.next((p) => p.op === 2, 2_000);
  conn.send({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-3' } });
  conn.send({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'm1' } });
  await dispatches.next((d) => field({ op: 0, d }, 'id') === 'm1');

  const firstBeat = await conn.next((p) => p.op === 1);
  assert.equal(firstBeat.d, 2, 'the beat carries the sequence from before the reconnect');
  conn.stopAcks = true; // a dead link stops answering: the next beat gets no ACK
  assert.equal(await conn.closed(), 4009, 'the client closes with the documented heartbeat-timeout code');

  const conn2 = await server.nextConnection();
  const resume = await conn2.next((p) => p.op === 6);
  assert.equal(field(resume, 'seq'), 2, 'the resume offers the last processed sequence');

  conn2.send({ op: 0, t: 'RESUMED', s: 2 });
});

test('discovery connects to the advertised gateway and delivers a command', { timeout: 5000 }, async (t) => {
  const server = await gatewayServer();
  t.after(() => server.close());
  const fake = new FakeFluxer([{ id: '1001', username: 'player1' }]);
  t.after(() => fake.stop());
  fake.gateway = `${server.url}/gateway?instance=keepme`;
  const post = Promise.withResolvers<FakeMessage>();
  fake.onPost = post.resolve;
  const h = await harness({ fake, env: { FLUXER_BOT_COMMANDS: 'true' } });
  t.after(() => h.close());
  h.bot.start();
  const conn = await server.nextConnection(2000);
  const identify = await conn.next((p) => p.op === 2);
  assert.equal(field(identify, 'token'), BOT_TOKEN);
  const target = new URL(conn.requestUrl, server.url);
  assert.equal(target.pathname, '/gateway');
  assert.equal(target.searchParams.get('instance'), 'keepme');
  assert.equal(target.searchParams.get('v'), '1');
  assert.equal(target.searchParams.get('encoding'), 'json');

  conn.send({ op: 0, t: 'READY', s: 1, d: { session_id: 'test-session' } });
  conn.send({
    op: 0,
    t: 'MESSAGE_CREATE',
    s: 2,
    d: {
      id: '40001',
      guild_id: GUILD_ID,
      channel_id: '301',
      content: '!pokernight',
      type: 0,
      author: { id: '1001' },
    },
  });
  const dm = await post.promise;
  assert.equal(dm.channelId, fake.directMessages.get('1001'));
  assert.match(dm.content, /\/tables\/[\w-]{22}\/manage/);
});

test('production discovery accepts wss and ignores missing, malformed, or insecure gateways', async (t) => {
  const origin = 'https://fluxer.example';
  let advertised: string | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    switch (new URL(input).pathname) {
      case '/.well-known/fluxer':
        return Response.json({ endpoints: { api: origin, webapp: origin, gateway: advertised } });
      case '/v1/users/@me':
        return Response.json({ id: '900', bot: true });
      case `/v1/guilds/${GUILD_ID}/members/@me`:
        return Response.json({ user: { id: '900' } });
      default:
        return new Response(null, { status: 404 });
    }
  });
  const config = loadConfig(
    env(origin, ':memory:', {
      PUBLIC_ORIGIN: 'https://poker.example',
      ALLOW_INSECURE_LOCAL: 'false',
    }),
  );
  const secureGateway = 'wss://fluxer.example/gateway?instance=keepme';
  for (const gateway of [secureGateway, undefined, 'not-a-url', 'ws://fluxer.example/gateway']) {
    advertised = gateway;
    const fluxer = new Fluxer(config);
    await fluxer.discover();
    assert.equal(fluxer.gateway, gateway === secureGateway ? secureGateway : '');
    assert.ok(fluxer.ready);
  }
});
