import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type Card, parseCard } from '../server/game/cards.ts';
import { REVEAL_MS, SHOWDOWN_HOLD_MS, SHOWN_HOLD_MS } from '../server/game/engine.ts';
import { shuffledDeck } from '../server/game/shuffle.ts';
import { type Ack, type Command, type LedgerView, PROTOCOL_VERSION, type Snapshot } from '../server/protocol.ts';
import {
  type Client,
  connect,
  admitGuest,
  configureTable,
  harness,
  type Harness,
  listen,
  ORIGIN,
  request,
  signIn,
} from './helpers.ts';

let h: Harness;
let nextDeck: Card[] | null = null;
afterEach(async () => {
  nextDeck = null;
  await h?.close();
});

/** A deck dealing `holes` (by seat, two cards each) in dealing order `order`, then burns and the board. */
function stackedDeck(order: number[], holes: Record<number, string>, board: string): Card[] {
  const cards = (names: string) => names.split(' ').map(parseCard);
  const dealt = order.map((seat) => cards(holes[seat]));
  const top = [...dealt.map((pair) => pair[0]), ...dealt.map((pair) => pair[1])];
  const [f1, f2, f3, turn, river] = cards(board);
  const used = new Set([...top, f1, f2, f3, turn, river]);
  const spare = Array.from({ length: 52 }, (_, i) => i).filter((c) => !used.has(c));
  return [...top, spare.pop()!, f1, f2, f3, spare.pop()!, turn, spare.pop()!, river, ...spare];
}

interface Table {
  tableId: string;
  invite: string;
  cookies: string[];
  users: string[];
}

/** Host 1001 plus guests, seated 1..n; the host funds themselves, guests are approved with their stack.
 * `firstDealer` pins the button draw through the test seam; hosts still cannot choose it on the wire. */
async function setup(players: number, hostGraceMs?: number, firstDealer?: number): Promise<Table> {
  h = await harness({
    deck: () => (nextDeck ? [...nextDeck] : shuffledDeck()),
    hostGraceMs,
    dealer: firstDealer === undefined ? undefined : () => firstDealer,
  });
  const users = Array.from({ length: players }, (_, i) => String(1001 + i));
  const cookies = await Promise.all(users.map((id) => signIn(h, id)));
  const { tableId, invite } = (await request(h, 'POST', '/api/tables', cookies[0])).json();
  configureTable(h, tableId);
  const hostFund: Command = { type: 'buyin', userId: users[0], amountMinor: 0, currency: 'USD', chips: 1000 };
  const ack = h.play.command(users[0], tableId, `fund-${(ids += 1)}`, hostFund);
  ok(ack);
  for (const [i, cookie] of cookies.slice(1).entries()) {
    await admitGuest(h, tableId, users[i + 1], cookie, invite);
  }
  return { tableId, invite, cookies, users };
}

let ids = 0;
function run(t: Table, player: number, command: Command | Record<string, unknown>, id = `command-${(ids += 1)}`): Ack {
  return h.play.command(t.users[player], t.tableId, id, command);
}

function ok(ack: Ack): void {
  assert.ok(ack.ok, ack.ok ? '' : `${ack.code}: ${ack.error}`);
}

const buyIn = (userId: string, chips = 1000, amountMinor = 0, currency = 'USD'): Command => ({
  type: 'buyin',
  userId,
  amountMinor,
  currency,
  chips,
});

function view(t: Table, player = 0): Snapshot {
  return h.play.view(t.tableId, t.users[player], new Set());
}

/** The seated player (index) whose turn it is acts, targeting the current hand and turn. */
function actNow(t: Table, action: string, amount?: number): Ack {
  const hand = view(t).hand!;
  const player = t.users.findIndex((_, i) => view(t, i).you.seat === hand.toAct);
  return run(t, player, {
    type: 'act',
    handId: hand.id,
    turn: hand.turn,
    action,
    ...(amount === undefined ? {} : { amount }),
  });
}

async function startThree(firstDealer = 1): Promise<Table> {
  const t = await setup(3, undefined, firstDealer);
  ok(run(t, 0, { type: 'start' }));
  return t;
}

const CARD = /^[2-9TJQKA][cdhs]$/;
function cardsIn(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string' && CARD.test(value)) found.add(value);
  else if (Array.isArray(value)) for (const item of value) cardsIn(item, found);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) cardsIn(item, found);
  return found;
}

test('a full hand over sockets: each player sees only their own cards until showdown, folded cards never', async () => {
  // Seat 1 is drawn to deal so the stacked deck lands on the expected holes.
  const t = await setup(3, undefined, 1);
  const port = await listen(h);
  const sockets: Client[] = [];
  for (const cookie of t.cookies) sockets.push(await connect(port, t.tableId, { origin: ORIGIN, cookie }));
  let seq = 0;
  const send = async (player: number, command: Command): Promise<Ack> => {
    seq += 1;
    const id = `socket-${seq}-abcdef`;
    sockets[player].ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: 'command', id, command }));
    const ack = await sockets[player].next((m) => m.type === 'ack' && m.id === id);
    return ack as Ack;
  };
  // Broadcasts precede the sender's ack, so its snapshot may already be in the received history.
  const snapshot = (socket: Client, predicate: NonNullable<Parameters<Client['next']>[0]>) =>
    socket.messages.find(predicate) ?? socket.next(predicate);
  const sendTurn = async (action: 'fold' | 'check' | 'call') => {
    const hand = view(t).hand!;
    ok(await send(hand.toAct! - 1, { type: 'act', handId: hand.id, turn: hand.turn, action }));
  };

  // Seat 1 deals: seat 2 posts the small blind, seat 3 the big blind, seat 1 acts first. All stacks are already
  // issued by setup; the guest's buy-in attempt is refused as host-only.
  nextDeck = stackedDeck([2, 3, 1], { 1: '7h 2c', 2: 'As Ad', 3: 'Kc Kd' }, '2s 5h 9c Jd 3s');
  const deniedBuyIn = await send(1, buyIn(t.users[1]));
  assert.equal(deniedBuyIn.ok ? 'ok' : deniedBuyIn.code, 'host-only');
  const guestStart = await send(1, { type: 'start' });
  assert.equal(guestStart.ok ? '' : guestStart.code, 'host-only');
  ok(await send(0, { type: 'start' }));

  const dealt = await snapshot(sockets[0], (m) => m.type === 'snapshot' && m.hand?.id === 1);
  assert.equal(dealt.hand.dealer, 1);
  assert.deepEqual([dealt.hand.smallBlind, dealt.hand.bigBlind, dealt.hand.pot], [2, 3, 15]);
  assert.equal((await sockets[1].next((m) => m.type === 'snapshot' && m.hand?.id === 1)).you.options, null);

  await sendTurn('fold');
  await sendTurn('call');
  await sendTurn('check');
  for (let street = 0; street < 3; street += 1) {
    await sendTurn('check');
    await sendTurn('check');
  }
  const results = await Promise.all(sockets.map((s) => snapshot(s, (m) => m.type === 'snapshot' && m.last?.id === 1)));
  for (const result of results) {
    assert.equal(result.hand, null);
    assert.deepEqual(result.last.board, ['2s', '5h', '9c', 'Jd', '3s']);
    assert.deepEqual(
      result.last.shown.map((s: { seat: number }) => s.seat),
      [2, 3],
      'only live hands are shown',
    );
    assert.deepEqual(result.last.pots, [{ amount: 20, eligible: [2, 3], winners: [{ seat: 2, amount: 20 }] }]);
    assert.deepEqual(
      result.seats.slice(0, 3).map((s: { stack: number }) => s.stack),
      [1000, 1010, 990],
    );
  }

  const holes: Record<number, string[]> = { 1: ['7h', '2c'], 2: ['As', 'Ad'], 3: ['Kc', 'Kd'] };
  const board = ['2s', '5h', '9c', 'Jd', '3s'];
  for (const [index, socket] of sockets.entries()) {
    const seat = index + 1;
    const showdownAt = socket.messages.findIndex((m) => m.type === 'snapshot' && m.last?.id === 1);
    const before = cardsIn(socket.messages.slice(0, showdownAt));
    const allowedBefore = new Set([...holes[seat], ...board]);
    for (const card of before) assert.ok(allowedBefore.has(card), `seat ${seat} saw ${card} before showdown`);
    const after = cardsIn(socket.messages);
    const allowed = new Set([...allowedBefore, ...holes[2], ...holes[3]]);
    for (const card of after) assert.ok(allowed.has(card), `seat ${seat} saw ${card}`);
    if (seat !== 1) for (const card of holes[1]) assert.ok(!after.has(card), `folded cards reached seat ${seat}`);
  }
  for (const socket of sockets) socket.ws.close();
});

test('command shapes are checked at the boundary', async () => {
  const t = await setup(2, undefined, 1);
  const port = await listen(h);
  const socket = await connect(port, t.tableId, { origin: ORIGIN, cookie: t.cookies[0] });
  await socket.next((m) => m.type === 'snapshot');
  socket.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: 'command', id: 'short', command: { type: 'buyin' } }));
  assert.equal((await socket.next((m) => m.type === 'error')).code, 'bad-command');
  socket.ws.send(
    JSON.stringify({
      v: 3,
      type: 'command',
      id: 'old-client-1',
      command: { type: 'buyin', amountMinor: 0, chips: 1000, currency: 'USD' },
    }),
  );
  assert.equal((await socket.next((m) => m.type === 'error')).code, 'protocol-version');
  for (const [command, code] of [
    [{ type: 'teleport' }, 'unknown-command'],
    [{ type: 'act', handId: 1, turn: 0, action: 'shove' }, 'bad-command'],
    [{ type: 'act', handId: 1, turn: 0, action: 'raise', amount: 1.5 }, 'bad-command'],
    [{ type: 'buyin', amountMinor: 0, chips: 1000, currency: 'USD' }, 'bad-command'],
    [{ type: 'buyin', userId: '1002', amountMinor: 2000, chips: 1000, currency: 'usd' }, 'bad-command'],
    [{ type: 'buyin', userId: '1002', amountMinor: 2000.5, chips: 1000, currency: 'USD' }, 'bad-command'],
    [{ type: 'buyin', userId: '1002', amountMinor: 2000, chips: 1000.5, currency: 'USD' }, 'bad-command'],
    [{ type: 'correct-ledger', entryId: 1, amountMinor: 0, chips: 0, reason: '  ' }, 'bad-command'],
    [{ type: 'cashout', userId: '1002' }, 'bad-command'],
    [{ type: 'cashout', userId: '1002', amountMinor: 2000, chips: 1000.5, currency: 'USD' }, 'bad-command'],
    [{ type: 'cashout', userId: '', amountMinor: 2000, chips: 1000, currency: 'USD' }, 'bad-command'],
    [{ type: 'cashout', userId: 'no', amountMinor: 2000, chips: 1000, currency: 'USD' }, 'bad-command'],
    [
      {
        type: 'settings',
        settings: { smallBlind: 10, bigBlind: 5, turnSeconds: 30, startingChips: 1000, buyInMinor: 0, currency: 'USD' },
      },
      'bad-settings',
    ],
    [
      {
        type: 'settings',
        settings: {
          smallBlind: 5,
          bigBlind: 10,
          turnSeconds: 30,
          startingChips: 1000,
          buyInMinor: 2000,
          currency: 'usd',
        },
      },
      'bad-settings',
    ],
    [
      {
        type: 'settings',
        settings: {
          smallBlind: 5,
          bigBlind: 10,
          turnSeconds: 30,
          startingChips: 1000,
          buyInMinor: 0,
          currency: 'USD',
          displayUnit: 'dollars',
        },
      },
      'bad-settings',
    ],
    [
      {
        type: 'settings',
        settings: {
          smallBlind: 5,
          bigBlind: 10,
          turnSeconds: 30,
          startingChips: 1000,
          buyInMinor: 0,
          currency: 'USD',
          chipValueMinor: 0,
        },
      },
      'bad-settings',
    ],
    [
      {
        type: 'settings',
        settings: {
          smallBlind: 5,
          bigBlind: 10,
          turnSeconds: 30,
          startingChips: 1000,
          buyInMinor: 0,
          currency: 'USD',
          chipValueMinor: 99.5,
        },
      },
      'bad-settings',
    ],
    [{ type: 'start', dealer: 1 }, 'bad-command'],
    [{ type: 'randomize-dealer' }, 'unknown-command'],
  ] as const) {
    const ack = run(t, 0, command);
    assert.equal(ack.ok ? 'ok' : ack.code, code, JSON.stringify(command));
  }
  socket.ws.close();
});

test('host-only commands, settings between hands, and the buy-in rules', async () => {
  h = await harness({ deck: () => (nextDeck ? [...nextDeck] : shuffledDeck()), dealer: () => 2 });
  const hostCookie = await signIn(h, '1001');
  const guestCookie = await signIn(h, '1002');
  const { tableId, invite } = (await request(h, 'POST', '/api/tables', hostCookie)).json();
  const t: Table = { tableId, invite, cookies: [hostCookie, guestCookie], users: ['1001', '1002'] };
  // The request queues while the table is still USD; the settings then change the table to EUR, so the approval
  // is retried with the new currency below.
  const requestEntry = request(h, 'POST', `/api/tables/${tableId}/join`, guestCookie, { token: invite });
  const settings = {
    smallBlind: 25,
    bigBlind: 50,
    turnSeconds: 20,
    startingChips: 5000,
    buyInMinor: 1050,
    currency: 'EUR',
    displayUnit: 'chips',
    chipValueMinor: 100,
  };
  const { requestId } = (await requestEntry).json();
  for (const command of [
    { type: 'settings', settings: { displayUnit: 'currency' } },
    { type: 'settings', settings: { displayUnit: 'chips', smallBlind: 2 } },
    { type: 'settings', settings: { smallBlind: 2, bigBlind: 4 } },
    buyIn(t.users[0]),
    { ...buyIn(t.users[1]), requestId },
    { type: 'adjust-stack', userId: t.users[0], expectedStack: 0, stack: 100 },
    { type: 'start' },
  ]) {
    const blocked = run(t, 0, command);
    assert.equal(blocked.ok ? 'ok' : blocked.code, 'setup-required');
  }
  assert.equal(view(t).displayConfigured, false);
  assert.equal(view(t).seats[0]?.stack, 0);
  assert.equal(view(t).seats[1], null);
  assert.equal(view(t).entryRequests[0].id, requestId);
  ok(run(t, 0, { type: 'settings', settings }));
  assert.deepEqual(view(t, 1).settings, settings);
  const early = run(t, 0, { type: 'start' });
  assert.equal(early.ok ? '' : early.code, 'not-enough-players');
  ok(run(t, 0, buyIn(t.users[0], 5000, 1050, 'EUR')));
  // Approve with the new EUR terms: the queued request plus the master's buyin seat and fund the guest at once.
  const pending = h.db
    .prepare('SELECT id FROM table_entry_requests WHERE table_id = ? AND user_id = ? AND declined = 0')
    .get(tableId, '1002') as { id: number } | undefined;
  const approval = { ...buyIn(t.users[1], 5000, 1050, 'EUR'), requestId: pending!.id };
  ok(run(t, 0, approval));
  assert.equal(view(t, 1).seats[1]!.stack, 5000);
  for (const command of [
    { type: 'settings', settings },
    { type: 'start' },
    { type: 'stop' },
    { type: 'resume' },
    { type: 'close' },
  ]) {
    const ack = run(t, 1, command);
    assert.equal(ack.ok ? 'ok' : ack.code, 'host-only');
  }
  const twice = run(t, 0, buyIn(t.users[0], 5000, 1050, 'EUR'));
  assert.equal(twice.ok ? '' : twice.code, 'has-chips');
  const rebuyWhileFunded = run(t, 0, buyIn(t.users[1], 4500, 2200, 'EUR'));
  assert.equal(rebuyWhileFunded.ok ? '' : rebuyWhileFunded.code, 'has-chips');
  // Bust the guest and reissue at 4500 so the stack is odd.
  ok(run(t, 0, { type: 'cashout', userId: t.users[1], amountMinor: 2200, currency: 'EUR', chips: 5000 }));
  const staleApproval = run(t, 0, approval);
  assert.equal(
    staleApproval.ok ? 'ok' : staleApproval.code,
    'stale-buyin',
    'a spent request must not fund an empty seat',
  );
  ok(run(t, 0, buyIn(t.users[1], 4500, 2200, 'EUR')));
  assert.equal(view(t, 1).seats[1]!.stack, 4500);
  ok(run(t, 0, { type: 'start' }));
  assert.equal(view(t).hand!.dealer, 2, 'the pinned draw picked the guest');
  const during = run(t, 0, { type: 'settings', settings });
  assert.equal(during.ok ? '' : during.code, 'hand-in-progress');
  const hand = view(t).hand!;
  assert.deepEqual(
    [hand.dealer, hand.smallBlind, hand.bigBlind, hand.toAct],
    [2, 2, 1, 2],
    'heads-up: the dealer posts the small blind and acts first',
  );
});

test('turn time changes mid-hand apply from the next turn without moving the current deadline', async () => {
  const t = await startThree(1);
  const opening = view(t).hand!;
  const firstSeat = opening.toAct!;
  ok(run(t, 0, { type: 'settings', settings: { turnSeconds: 12 } }));
  assert.equal(view(t).settings.turnSeconds, 12);
  assert.equal(view(t).hand!.deadline, opening.deadline, 'the current turn keeps its deadline');
  const changedElsewhere = run(t, 0, { type: 'settings', settings: { bigBlind: 20 } });
  assert.equal(changedElsewhere.ok ? '' : changedElsewhere.code, 'hand-in-progress');
  const actor = t.users.findIndex((_, index) => view(t, index).you.seat === firstSeat);
  ok(run(t, actor, { type: 'act', handId: opening.id, turn: opening.turn, action: 'fold' }));
  assert.equal(view(t).hand?.deadline, h.clock.now + 12_000, 'the next turn uses the new turn time');
});

test('only the host can change display between hands without changing stacks or cash', async () => {
  const t = await setup(2);
  const guest = await signIn(h, '1003');
  const history = `/api/history/${t.tableId}`;
  const before = (await request(h, 'GET', history, t.cookies[0])).json() as LedgerView;
  const stacks = view(t).seats.map((seat) => seat?.stack);
  await request(h, 'POST', `/api/tables/${t.tableId}/join`, guest, { token: t.invite });
  const change: Command = { type: 'settings', settings: { displayUnit: 'currency' } };
  const denied = run(t, 1, change);
  assert.equal(denied.ok ? '' : denied.code, 'host-only');
  ok(run(t, 0, change));
  const watcher = h.play.view(t.tableId, '1003', new Set());
  assert.equal(watcher.settings.displayUnit, 'currency');
  assert.equal(watcher.you.options, null);
  const after = (await request(h, 'GET', history, t.cookies[0])).json() as LedgerView;
  assert.deepEqual(after.entries, before.entries);
  assert.deepEqual(
    view(t).seats.map((seat) => seat?.stack),
    stacks,
  );
  assert.equal((await request(h, 'GET', `${history}/settings`, t.cookies[1])).json().settings.displayUnit, 'currency');
  assert.equal((await request(h, 'GET', `${history}/settings`, guest)).statusCode, 404);
  await admitGuest(h, t.tableId, '1003', guest, t.invite, { amountMinor: 1250 });
  assert.equal(
    h.play.view(t.tableId, '1003', new Set()).settings.displayUnit,
    'currency',
    'approving a player leaves the existing display alone',
  );
  ok(run(t, 0, { type: 'start' }));
  const opening = view(t).hand;
  const during = run(t, 0, { type: 'settings', settings: { displayUnit: 'chips' } });
  assert.equal(during.ok ? '' : during.code, 'hand-in-progress');
  assert.deepEqual(view(t).hand, opening);
});

test('disjoint settings edits preserve both changes regardless of arrival order', async () => {
  const t = await setup(2);
  ok(run(t, 0, { type: 'settings', settings: { turnSeconds: 60 } }));
  ok(run(t, 0, { type: 'settings', settings: { displayUnit: 'currency', chipValueMinor: 25, smallBlind: 3 } }));
  assert.equal(view(t).settings.turnSeconds, 60);
  ok(run(t, 0, { type: 'settings', settings: { turnSeconds: 45 } }));
  assert.deepEqual(
    [
      view(t).settings.turnSeconds,
      view(t).settings.displayUnit,
      view(t).settings.chipValueMinor,
      view(t).settings.smallBlind,
    ],
    [45, 'currency', 25, 3],
  );
  const invalid = run(t, 0, { type: 'settings', settings: { bigBlind: 2 } });
  assert.equal(invalid.ok ? '' : invalid.code, 'bad-settings', 'patches still validate the combined terms');
  assert.equal(view(t).settings.bigBlind, 10);
});

test('invite guests spectate privately and approval seats them for the next deal', async () => {
  const t = await startThree();
  const guest = await signIn(h, '1004');
  const outsider = await signIn(h, '1005');
  const url = `/api/tables/${t.tableId}`;
  const port = await listen(h);
  const join = () => request(h, 'POST', `${url}/join`, guest, { token: t.invite });
  const requested = (await join()).json();
  assert.equal(requested.status, 'waiting');
  assert.equal((await request(h, 'GET', url, outsider)).statusCode, 404);
  assert.equal((await request(h, 'GET', `/api/history/${t.tableId}`, guest)).statusCode, 404);
  const socket = await connect(port, t.tableId, { origin: ORIGIN, cookie: guest });
  try {
    const watching = await socket.next((m) => m.type === 'snapshot');
    assert.equal(watching.hand.id, 1);
    assert.deepEqual(watching.you, {
      seat: 0,
      cards: [],
      options: null,
      boughtIn: false,
      spectating: true,
      revealUntil: null,
    });
    assert.deepEqual(watching.entryRequests, []);
    socket.ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'command',
        id: 'not-a-player',
        command: {
          type: 'act',
          handId: 1,
          turn: watching.hand.turn,
          action: 'fold',
        },
      }),
    );
    assert.equal((await socket.next((m) => m.type === 'ack')).code, 'not-seated');
    ok(run(t, 0, { type: 'decline-entry', requestId: requested.requestId }));
    assert.equal((await socket.closed).code, 4005);
    assert.equal((await request(h, 'GET', url, guest)).statusCode, 404);
  } finally {
    socket.ws.close();
  }
  assert.equal(
    await admitGuest(h, t.tableId, '1004', guest, t.invite),
    4,
    'a fresh request can be approved during play',
  );
  const inProgress = (await request(h, 'GET', url, guest)).json<Snapshot>();
  assert.equal(inProgress.hand?.id, 1);
  assert.equal(inProgress.seats[3]?.hand, null);
  assert.deepEqual(inProgress.you.cards, []);
  assert.equal(await admitGuest(h, t.tableId, t.users[1], t.cookies[1], t.invite), 2);
  while (view(t).hand) ok(actNow(t, 'fold'));
  h.clock.now = view(t).game.nextHandAt!;
  h.play.wake(t.tableId);
  const dealt = (await request(h, 'GET', url, guest)).json<Snapshot>();
  assert.equal(dealt.hand?.id, 2);
  assert.equal(dealt.you.cards.length, 2);
  assert.equal(dealt.last?.id, 1);
});

test('only an uncontested winner can show within seven seconds; hide and timeout never publish cards', async () => {
  const t = await setup(2, undefined, 1);
  const history = async () => (await request(h, 'GET', `/api/history/${t.tableId}`, t.cookies[0])).json<LedgerView>();
  for (const decision of ['show', 'hide', 'timeout'] as const) {
    ok(run(t, 0, { type: 'start' }));
    const id = view(t).hand!.id;
    // The button rotates each deal, so the folder and the winner swap seats between iterations.
    const loserIndex = view(t).hand!.toAct! - 1;
    const winnerIndex = loserIndex === 0 ? 1 : 0;
    const cards = view(t, winnerIndex).you.cards;
    ok(run(t, 0, { type: 'stop' }));
    ok(actNow(t, 'fold'));
    assert.deepEqual(view(t).last?.shown, []);
    assert.equal(view(t, loserIndex).you.revealUntil, null);
    assert.equal(view(t, winnerIndex).you.revealUntil, h.clock.now + REVEAL_MS);
    assert.equal(cardsIn(view(t)).size, 0);
    const folder = run(t, loserIndex, { type: 'reveal', handId: id, show: true });
    assert.equal(folder.ok ? 'ok' : folder.code, 'reveal-unavailable');
    if (decision === 'timeout') {
      h.clock.now += REVEAL_MS;
      const late = run(t, winnerIndex, { type: 'reveal', handId: id, show: true });
      assert.equal(late.ok ? 'ok' : late.code, 'reveal-unavailable');
      h.play.wake(t.tableId);
    } else {
      h.clock.now += REVEAL_MS - 1;
      ok(run(t, winnerIndex, { type: 'reveal', handId: id, show: decision === 'show' }));
    }
    assert.equal(view(t, winnerIndex).you.revealUntil, null);
    assert.deepEqual(
      view(t).last?.shown.flatMap((hand) => hand.cards),
      decision === 'show' ? cards : [],
    );
    assert.deepEqual((await history()).hands[0].shown, view(t).last?.shown);
  }
});

test('a late uncontested show keeps the winning cards visible for the full hold window', async () => {
  const t = await setup(2);
  ok(run(t, 0, { type: 'start' }));
  const id = view(t).hand!.id;
  const loserIndex = view(t).hand!.toAct! - 1;
  const winnerIndex = loserIndex === 0 ? 1 : 0;
  const winnerCards = view(t, winnerIndex).you.cards;
  const endedAt = h.clock.now;
  ok(actNow(t, 'fold'));
  assert.equal(view(t).game.nextHandAt, endedAt + REVEAL_MS);
  // Show 1ms before the decision deadline; the next deal must still wait the full display hold.
  h.clock.now = endedAt + REVEAL_MS - 1;
  ok(run(t, winnerIndex, { type: 'reveal', handId: id, show: true }));
  const shownAt = h.clock.now;
  assert.equal(view(t).game.nextHandAt, shownAt + SHOWN_HOLD_MS);
  assert.deepEqual(
    view(t).last?.shown.map((hand) => hand.cards),
    [winnerCards],
  );
  h.clock.now = shownAt + SHOWN_HOLD_MS - 1;
  h.play.wake(t.tableId);
  const waiting = view(t);
  assert.equal(waiting.hand, null, 'the next hand waits for the display hold');
  assert.deepEqual(
    waiting.last?.shown.map((hand) => hand.cards),
    [winnerCards],
    'shown cards stay visible',
  );
  h.clock.now = shownAt + SHOWN_HOLD_MS;
  h.play.wake(t.tableId);
  const next = view(t);
  assert.equal(next.hand?.id, id + 1);
  assert.equal(next.last?.id, id);
});

test('showing during a pause replaces the decision clock with the card hold', async () => {
  const t = await setup(2, undefined, 1);
  ok(run(t, 0, { type: 'start' }));
  ok(actNow(t, 'fold'));
  ok(run(t, 0, { type: 'pause' }));
  ok(run(t, 1, { type: 'reveal', handId: 1, show: true }));
  h.clock.now += REVEAL_MS;
  h.play.wake(t.tableId);
  assert.equal(view(t).game.nextHandAt, null);
  assert.equal(view(t).last?.shown[0].seat, 2);
  ok(run(t, 0, { type: 'resume' }));
  assert.equal(view(t).game.nextHandAt, h.clock.now + SHOWN_HOLD_MS);
});

test('a showdown holds both revealed hands before the next deal', async () => {
  const t = await setup(2);
  ok(run(t, 0, { type: 'start' }));
  const id = view(t).hand!.id;
  while (view(t).hand) {
    const actor = view(t).hand!.toAct! - 1;
    const options = view(t, actor).you.options;
    assert.ok(options);
    ok(actNow(t, options.check ? 'check' : 'call'));
  }
  const endedAt = h.clock.now;
  const showdown = view(t);
  assert.equal(showdown.last?.showdown, true);
  assert.equal(showdown.last?.shown.length, 2);
  assert.equal(showdown.game.nextHandAt, endedAt + SHOWDOWN_HOLD_MS);
  h.clock.now = endedAt + SHOWDOWN_HOLD_MS - 1;
  h.play.wake(t.tableId);
  assert.equal(view(t).hand, null, 'the next hand waits for the showdown hold');
  assert.equal(view(t).last?.shown.length, 2, 'both shown hands stay visible');
  h.clock.now = endedAt + SHOWDOWN_HOLD_MS;
  h.play.wake(t.tableId);
  assert.equal(view(t).hand?.id, id + 1);
});

test('the host can deal the next hand early only after the winner decides', async () => {
  const t = await setup(2);
  ok(run(t, 0, { type: 'start' }));
  const id = view(t).hand!.id;
  const duringHand = run(t, 0, { type: 'deal-now' });
  assert.equal(duringHand.ok ? 'ok' : duringHand.code, 'hand-in-progress', 'cannot deal during a hand');
  const loserIndex = view(t).hand!.toAct! - 1;
  const winnerIndex = loserIndex === 0 ? 1 : 0;
  ok(actNow(t, 'fold'));
  assert.equal(view(t).game.revealPending, true);
  const duringDecision = run(t, 0, { type: 'deal-now' });
  assert.equal(duringDecision.ok ? 'ok' : duringDecision.code, 'reveal-pending');
  ok(run(t, winnerIndex, { type: 'reveal', handId: id, show: false }));
  assert.equal(view(t).game.revealPending, false);
  const byGuest = run(t, 1, { type: 'deal-now' });
  assert.equal(byGuest.ok ? 'ok' : byGuest.code, 'host-only');
  ok(run(t, 0, { type: 'deal-now' }));
  const next = view(t);
  assert.equal(next.hand?.id, id + 1);
  assert.equal(next.last?.id, id);
});

test('a paused stack correction cannot change committed chips and an all-in correction waits for payout', async () => {
  const t = await setup(3, undefined, 1);
  const adjust = (userId: string, expectedStack: number, stack: number, reason?: string): Command => ({
    type: 'adjust-stack',
    userId,
    expectedStack,
    stack,
    ...(reason === undefined ? {} : { reason }),
  });
  // The reason is optional: an omitted or blank note is kept as an empty string.
  const blank = run(t, 0, adjust(t.users[0], 1000, 100, '   '));
  assert.equal(blank.ok ? 'ok' : blank.code, 'ok');
  assert.equal(
    (await request(h, 'GET', `/api/history/${t.tableId}`, t.cookies[0])).json<LedgerView>().adjustments[0].reason,
    '',
  );
  const omitted = run(t, 0, adjust(t.users[0], 100, 200));
  assert.equal(omitted.ok ? 'ok' : omitted.code, 'ok');
  assert.equal(
    (await request(h, 'GET', `/api/history/${t.tableId}`, t.cookies[0])).json<LedgerView>().adjustments[0].reason,
    '',
  );
  // Overlong notes are refused; the stack stays at 200.
  const tooLong = run(t, 0, adjust(t.users[0], 200, 300, 'x'.repeat(121)));
  assert.equal(tooLong.ok ? 'ok' : tooLong.code, 'bad-command');
  const malformed = run(t, 0, { type: 'adjust-stack', userId: t.users[0], expectedStack: 200, stack: 300, reason: 42 });
  assert.equal(malformed.ok ? 'ok' : malformed.code, 'bad-command');
  ok(run(t, 0, adjust(t.users[0], 200, 100, 'Correct the play-chip count')));
  nextDeck = stackedDeck([2, 3, 1], { 1: 'As Ad', 2: 'Ks Kd', 3: 'Qs Qd' }, '2c 3d 7h 8s 9c');
  ok(run(t, 0, { type: 'start' }));
  ok(actNow(t, 'allin'));
  const edit = adjust(t.users[1], 995, 1045, 'Seat up a stack');
  const unpaused = run(t, 0, edit);
  assert.equal(unpaused.ok ? 'ok' : unpaused.code, 'hand-in-progress');
  h.clock.now += 1000;
  ok(run(t, 0, { type: 'pause' }));
  const cashout = run(t, 0, { type: 'cashout', userId: t.users[1], amountMinor: 0, chips: 995, currency: 'USD' });
  assert.equal(cashout.ok ? 'ok' : cashout.code, 'hand-in-progress');
  ok(run(t, 0, edit));
  const stale = run(t, 0, edit);
  assert.equal(stale.ok ? 'ok' : stale.code, 'stale-stack');
  ok(run(t, 0, adjust(t.users[0], 0, 50), 'queue-chip-fix'));
  ok(run(t, 0, adjust(t.users[0], 0, 50), 'queue-chip-fix'));
  const paused = view(t);
  assert.equal(paused.hand?.pot, 115);
  assert.equal(paused.seats[0]?.stack, 0);
  assert.equal(paused.seats[0]?.pendingAdjustment, 50);
  assert.equal(paused.seats[1]?.stack, 1045);
  assert.equal(paused.seats[1]?.hand?.bet, 5);
  h.clock.now += 40_000;
  h.play.wake(t.tableId);
  assert.equal(view(t).hand?.turn, paused.hand?.turn);
  ok(run(t, 0, { type: 'resume' }));
  assert.equal(view(t).hand?.deadline, h.clock.now + 29_000);
  ok(actNow(t, 'call'));
  ok(actNow(t, 'call'));
  ok(actNow(t, 'bet', 50));
  ok(actNow(t, 'call'));
  assert.deepEqual(view(t).hand?.pots, [{ amount: 300 }, { amount: 100 }]);
  assert.deepEqual(
    view(t)
      .actions.slice(-2)
      .map(({ action, amount, spent }) => [action, amount, spent]),
    [
      ['bet', 50, 50],
      ['call', 50, 50],
    ],
  );
  while (view(t).hand) ok(actNow(t, 'check'));
  assert.equal(view(t).seats[0]?.stack, 350, 'queued chips increase the stack only after it wins the main pot');
  assert.equal(view(t).seats[0]?.pendingAdjustment, null);
  const path = `/api/history/${t.tableId}`;
  const all = (await request(h, 'GET', path, t.cookies[0])).json<LedgerView>();
  // The host's optional-reason explorations and the queued all-in edit are all recorded.
  assert.deepEqual(
    all.adjustments.map((entry) => entry.delta),
    [50, 50, -100, 100, -900],
  );
  assert.equal(all.adjustments[0].appliedAt, h.clock.now);
  assert.equal(all.entries.length, 3, 'edits do not create a monetary receipt');
  const mine = (await request(h, 'GET', path, t.cookies[1])).json<LedgerView>();
  assert.deepEqual(
    mine.adjustments.map((entry) => entry.delta),
    [50],
  );
  // Paging at the queued pair's boundary keeps everything from before the pause queue.
  const older = (
    await request(h, 'GET', `${path}?beforeAdjustment=${all.adjustments[0].id}`, t.cookies[0])
  ).json<LedgerView>();
  assert.deepEqual(
    older.adjustments.map((entry) => entry.delta),
    [50, -100, 100, -900],
  );
  // Every reason is kept, blank or not; the list is newest first.
  assert.deepEqual(
    all.adjustments.map((entry) => entry.reason),
    ['', 'Seat up a stack', 'Correct the play-chip count', '', ''],
  );
});

test('only the last table-master tab starts handoff, and voluntary transfer withdraws former permissions', async () => {
  const t = await setup(3, 80, 1);
  const port = await listen(h);
  const open = (player: number) => connect(port, t.tableId, { origin: ORIGIN, cookie: t.cookies[player] });
  const [first, second, newer, oldest] = await Promise.all([open(0), open(0), open(2), open(1)]);
  try {
    for (const client of [first, second, newer, oldest]) await client.next((m) => m.type === 'snapshot');
    first.ws.close();
    await first.closed;
    await delay(120);
    assert.equal(view(t).hostId, t.users[0]);
    second.ws.close();
    await second.closed;
    await oldest.next((m) => m.type === 'snapshot' && m.hostId === t.users[1]);
    assert.equal(view(t).hostId, t.users[1]);
    const unauthorized = run(t, 0, { type: 'transfer-host', userId: t.users[2] });
    assert.equal(unauthorized.ok ? 'ok' : unauthorized.code, 'host-only');
    const offline = run(t, 1, { type: 'transfer-host', userId: t.users[0] });
    assert.equal(offline.ok ? 'ok' : offline.code, 'host-target');
    ok(run(t, 1, { type: 'transfer-host', userId: t.users[2] }));
    await newer.next((m) => m.type === 'snapshot' && m.hostId === t.users[2]);
    const ledger = (await request(h, 'GET', `/api/history/${t.tableId}`, t.cookies[2])).json<LedgerView>();
    assert.equal(ledger.host, true);
    assert.equal(ledger.entries.length, 3);
    const former = run(t, 1, { type: 'start' });
    assert.equal(former.ok ? 'ok' : former.code, 'host-only');
  } finally {
    for (const client of [first, second, newer, oldest]) client.ws.close();
  }
});

test('a retried command applies once, also after a restart; reusing its ID for another payload is refused', async () => {
  const t = await startThree();
  const hand = view(t).hand!;
  const command = { type: 'act', handId: hand.id, turn: hand.turn, action: 'call' };
  const first = run(t, 0, command, 'retry-me-1');
  ok(first);
  const version = view(t).version;
  assert.deepEqual(run(t, 0, command, 'retry-me-1'), first);
  assert.equal(view(t).version, version, 'the retry changed nothing');
  const reused = run(t, 0, { ...command, action: 'fold' }, 'retry-me-1');
  assert.equal(reused.ok ? '' : reused.code, 'command-id-reused');
  const other = run(t, 1, command, 'retry-me-1');
  assert.equal(other.ok ? '' : other.code, 'stale', 'IDs are scoped per player');

  h = await h.restart();
  assert.deepEqual(run(t, 0, command, 'retry-me-1'), first);
  assert.deepEqual(run(t, 1, command, 'retry-me-1'), other, 'a recorded failure is returned again, never re-applied');
});

test('a stale action never applies to a later turn', async () => {
  const t = await startThree();
  const hand = view(t).hand!;
  ok(actNow(t, 'call'));
  const stale = run(t, 0, { type: 'act', handId: hand.id, turn: hand.turn, action: 'fold' });
  assert.equal(stale.ok ? '' : stale.code, 'stale');
  const wrongHand = run(t, 1, { type: 'act', handId: hand.id + 1, turn: view(t).hand!.turn, action: 'call' });
  assert.equal(wrongHand.ok ? '' : wrongHand.code, 'stale');
  const notYours = run(t, 0, { type: 'act', handId: hand.id, turn: view(t).hand!.turn, action: 'call' });
  assert.equal(notYours.ok ? '' : notYours.code, 'not-your-turn');
});

test('the server clock owns deadlines: a missed turn checks or folds, two make the player away', async () => {
  const t = await startThree();
  const hand = view(t).hand!;
  assert.equal(hand.deadline, h.clock.now + 30_000);
  h.play.wake(t.tableId);
  assert.equal(view(t).hand!.turn, hand.turn, 'nothing happens before the deadline');
  h.clock.now += 30_000;
  const late = actNow(t, 'call');
  assert.equal(late.ok ? 'ok' : late.code, 'stale', 'an action at the deadline loses even before the timer fires');
  h.play.wake(t.tableId);
  const after = view(t);
  assert.equal(after.seats[0]!.hand!.folded, true, 'facing the big blind, a timeout folds');
  assert.equal(after.hand!.toAct, 2);
  ok(actNow(t, 'call'));
  h.clock.now += 30_000;
  h.play.wake(t.tableId);
  const checked = view(t);
  assert.equal(checked.hand!.street, 'flop', 'with nothing to call, a timeout checks');

  for (let i = 0; i < 2; i += 1) {
    h.clock.now += 30_000;
    h.play.wake(t.tableId);
  }
  const flop = view(t);
  assert.equal(flop.hand!.street, 'turn');
  assert.deepEqual(
    flop.seats.slice(0, 3).map((s) => s!.away),
    [false, false, true],
    'two misses in a row make seat 3 away; acting resets seat 2',
  );
  h.clock.now += 30_000;
  h.play.wake(t.tableId);
  const finished = view(t);
  assert.equal(finished.hand, null, 'both live players are away, so the river also checks through immediately');
  assert.equal(finished.last?.board.length, 5);
  assert.equal(finished.seats[1]!.away, true);
  ok(run(t, 2, { type: 'back' }));
  assert.equal(view(t).seats[2]!.away, false);
});

for (const paused of [false, true]) {
  test(`a cash-out leaving one opponent away keeps heads-up dealing ${paused ? 'after resume' : 'on schedule'}`, async () => {
    const t = await startThree();
    ok(actNow(t, 'fold'));
    ok(actNow(t, 'call'));
    for (let i = 0; i < 2; i += 1) {
      h.clock.now = view(t).hand!.deadline!;
      h.play.wake(t.tableId);
      ok(actNow(t, i === 0 ? 'check' : 'bet', i === 0 ? undefined : 10));
    }
    const finished = view(t);
    assert.equal(finished.seats[2]?.away, true);
    assert.equal(finished.hand, null);
    if (paused) ok(run(t, 0, { type: 'pause' }));
    ok(run(t, 0, { type: 'cashout', userId: t.users[0], amountMinor: 0, chips: 1000, currency: 'USD' }));
    if (paused) {
      assert.equal(view(t).game.nextHandAt, null);
      ok(run(t, 0, { type: 'resume' }));
    }
    assert.equal(view(t).game.nextHandAt, finished.game.nextHandAt);
    h.clock.now = finished.game.nextHandAt!;
    h.play.wake(t.tableId);
    assert.equal(view(t).hand?.id, 2);
    assert.equal(view(t, 2).you.cards.length, 2);
  });
}

test('a server restart pauses the interrupted hand until the host resumes; downtime is not a timeout', async () => {
  const t = await startThree();
  ok(actNow(t, 'call'));
  const before = view(t);
  h.clock.now += 10 * 60_000;
  h = await h.restart();
  const paused = view(t);
  assert.equal(paused.game.paused, true);
  assert.equal(paused.hand!.deadline, null);
  assert.equal(paused.hand!.turn, before.hand!.turn);
  assert.deepEqual(
    paused.seats.map((s) => s?.stack),
    before.seats.map((s) => s?.stack),
  );
  assert.equal(paused.you.options, null);
  h.play.wake(t.tableId);
  assert.equal(view(t).hand!.turn, before.hand!.turn, 'no timeout while paused');
  const blocked = actNow(t, 'call');
  assert.equal(blocked.ok ? '' : blocked.code, 'paused');
  const guest = run(t, 1, { type: 'resume' });
  assert.equal(guest.ok ? '' : guest.code, 'host-only');
  ok(run(t, 0, { type: 'resume' }));
  assert.equal(view(t).hand!.deadline, h.clock.now + 30_000);
  ok(actNow(t, 'call'));
});

test('hands repeat on the server clock and the button moves to the next eligible seat', async () => {
  // The server draws the first button (pinned to seat 2 here); hosts never choose it on the wire.
  const t = await setup(3, undefined, 2);
  ok(run(t, 0, { type: 'start' }));
  const drawn = 2;
  assert.equal(view(t).hand!.dealer, drawn);
  ok(run(t, 0, { type: 'stop' }));
  assert.equal(view(t).game.running, false);
  ok(run(t, 0, { type: 'continue' }));
  assert.equal(view(t).game.running, true);
  assert.equal(view(t).hand!.id, 1, 'undoing stop does not deal another hand');
  ok(actNow(t, 'fold'));
  ok(actNow(t, 'fold'));
  const between = view(t);
  assert.equal(between.hand, null);
  assert.equal(between.game.nextHandAt, h.clock.now + REVEAL_MS);
  h.play.wake(t.tableId);
  assert.equal(view(t).hand, null, 'not before the gap');
  h.clock.now += REVEAL_MS;
  h.play.wake(t.tableId);
  assert.equal(view(t).hand!.id, 2);
  assert.equal(view(t).hand!.dealer, (drawn % 3) + 1);

  ok(run(t, 0, { type: 'stop' }));
  while (view(t).hand) ok(actNow(t, 'fold'));
  assert.equal(view(t).game.nextHandAt, null, 'stopping lets the current hand finish, then waits');
  // Starting a stopped table does not deal at once; the next gap deals after the last button.
  ok(run(t, 0, { type: 'start' }));
  h.clock.now = view(t).game.nextHandAt!;
  h.play.wake(t.tableId);
  assert.equal(view(t).hand!.dealer, ((drawn + 1) % 3) + 1);
});

test('busted players rebuy between hands; leaving needs an empty stack; the host closes between hands', async () => {
  h = await harness({ deck: () => (nextDeck ? [...nextDeck] : shuffledDeck()), dealer: () => 1 });
  const hostCookie = await signIn(h, '1001');
  const guestCookie = await signIn(h, '1002');
  const { tableId, invite } = (await request(h, 'POST', '/api/tables', hostCookie)).json();
  const t: Table = { tableId, invite, cookies: [hostCookie, guestCookie], users: ['1001', '1002'] };
  ok(
    run(t, 0, {
      type: 'settings',
      settings: {
        displayUnit: 'chips',
        smallBlind: 5,
        bigBlind: 10,
        turnSeconds: 30,
        startingChips: 100,
        buyInMinor: 500,
        currency: 'USD',
      },
    }),
  );
  // The queued request is approved with the small 100-chip terms; the host funds themselves too.
  const requestEntry = request(h, 'POST', `/api/tables/${tableId}/join`, guestCookie, { token: invite });
  await requestEntry;
  const pending = h.db
    .prepare('SELECT id FROM table_entry_requests WHERE table_id = ? AND user_id = ? AND declined = 0')
    .get(tableId, '1002') as { id: number } | undefined;
  ok(
    run(t, 0, { type: 'buyin', userId: '1002', amountMinor: 500, currency: 'USD', chips: 100, requestId: pending!.id }),
  );
  ok(run(t, 0, buyIn(t.users[0], 100, 500)));
  nextDeck = stackedDeck([2, 1], { 1: 'As Ad', 2: '7h 2c' }, 'Ks 9d 4c 3h 8s');
  ok(run(t, 0, { type: 'start' }));
  assert.equal(view(t).hand!.dealer, 1);
  ok(actNow(t, 'allin'));
  ok(actNow(t, 'call'));
  const done = view(t);
  assert.deepEqual([done.seats[0]!.stack, done.seats[1]!.stack], [200, 0]);
  assert.equal(done.game.nextHandAt, null, 'no next hand without two players with chips');
  const guestId = t.users[1];
  const leaveRich = run(t, 0, { type: 'leave' });
  assert.equal(leaveRich.ok ? '' : leaveRich.code, 'host-stays');
  ok(run(t, 0, buyIn(guestId, 100, 500)));
  assert.equal(
    view(t).game.nextHandAt,
    done.last!.endedAt + SHOWDOWN_HOLD_MS,
    'an immediate rebuy preserves the showdown hold',
  );
  ok(run(t, 0, { type: 'stop' }));

  // Real cash-outs: each remaining stack leaves the game as an external settlement.
  ok(
    run(t, 0, {
      type: 'cashout',
      userId: guestId,
      amountMinor: view(t).seats[1]!.stack * 5,
      currency: 'USD',
      chips: view(t).seats[1]!.stack,
    }),
  );
  assert.equal(view(t).seats[1]!.stack, 0, 'the cashed-out stack leaves the game');
  ok(
    run(t, 0, {
      type: 'cashout',
      userId: '1001',
      amountMinor: view(t).seats[0]!.stack * 5,
      currency: 'USD',
      chips: view(t).seats[0]!.stack,
    }),
  );
  assert.equal(view(t).seats[0]!.stack, 0, 'the host cashes out too');
  ok(run(t, 1, { type: 'leave' }));
  assert.equal(h.tables.seatOf(t.tableId, guestId), null);
  const gone = run(t, 0, buyIn(guestId, 100, 500));
  assert.equal(gone.ok ? '' : gone.code, 'stale-buyin');

  ok(run(t, 0, { type: 'close' }));
  assert.equal(view(t).closed, true);
  const afterClose = run(t, 0, buyIn(t.users[0], 100, 500));
  assert.equal(afterClose.ok ? '' : afterClose.code, 'table-closed');
  assert.equal((await request(h, 'GET', '/api/tables', t.cookies[0])).json().tables.length, 0);
});

test('leaving over the socket closes that player’s table sockets', async () => {
  const t = await setup(2, undefined, 1);
  // The setup approval issued the guest a stack; leaving requires an empty one.
  ok(run(t, 0, { type: 'cashout', userId: t.users[1], amountMinor: 0, currency: 'USD', chips: 1000 }));
  const port = await listen(h);
  const socket = await connect(port, t.tableId, { origin: ORIGIN, cookie: t.cookies[1] });
  await socket.next((m) => m.type === 'snapshot');
  socket.ws.send(
    JSON.stringify({ v: PROTOCOL_VERSION, type: 'command', id: 'leave-now-1', command: { type: 'leave' } }),
  );
  assert.equal((await socket.next((m) => m.type === 'ack')).ok, true);
  assert.equal((await socket.closed).code, 4004);

  await admitGuest(h, t.tableId, t.users[1], t.cookies[1], t.invite);
  const rejoined = await connect(port, t.tableId, { origin: ORIGIN, cookie: t.cookies[1] });
  try {
    await rejoined.next((m) => m.type === 'snapshot');
    rejoined.ws.send(
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'command', id: 'leave-now-1', command: { type: 'leave' } }),
    );
    assert.equal((await rejoined.next((m) => m.type === 'ack')).ok, true);
    ok(run(t, 0, { type: 'start' }));
    const dealt = await rejoined.next((m) => m.type === 'snapshot' && m.hand?.id === 1);
    assert.equal(dealt.you.cards.length, 2, 'replaying an old leave must not disconnect the new seat');
  } finally {
    rejoined.ws.close();
  }
});

test('a seated player changes the table theme and only their own hat without changing the live hand', async () => {
  const table = await setup(2, undefined, 1);
  ok(run(table, 0, { type: 'start' }));
  const before = view(table);
  ok(run(table, 1, { type: 'set-hat', hat: 'duck' }));
  ok(run(table, 1, { type: 'set-room', room: 'winter-lodge' }));
  const after = view(table);
  assert.equal(after.room, 'winter-lodge');
  assert.deepEqual(after.hand, before.hand);
  assert.deepEqual(
    after.seats.map((s) => s?.stack),
    before.seats.map((s) => s?.stack),
  );
  assert.deepEqual(
    after.seats.slice(0, 2).map((s) => s?.hat),
    ['none', 'duck'],
  );
  assert.equal(after.seats[1]?.avatar, before.seats[1]?.avatar);
  for (const command of [
    { type: 'set-hat', hat: 'custom' },
    { type: 'set-hat', hat: 'santa', userId: table.users[0] },
    { type: 'set-room', room: 'unknown' },
    { type: 'set-room', room: 'moonbase', tableId: 'other' },
  ]) {
    const invalid = run(table, 1, command);
    assert.equal(invalid.ok ? 'ok' : invalid.code, 'bad-command');
  }
  const guest = await signIn(h, '1003');
  await request(h, 'POST', `/api/tables/${table.tableId}/join`, guest, { token: table.invite });
  for (const command of [
    { type: 'set-hat', hat: 'wizard' },
    { type: 'set-room', room: 'moonbase' },
  ]) {
    const refused = h.play.command('1003', table.tableId, `spectator-${command.type}`, command);
    assert.equal(refused.ok ? 'ok' : refused.code, 'not-seated');
  }
  h = await h.restart();
  assert.equal(view(table).room, 'winter-lodge');
  assert.equal(view(table).seats[1]?.hat, 'duck');
  ok(run(table, 1, { type: 'set-hat', hat: 'none' }));
  assert.equal(view(table).seats[1]?.hat, 'none');
});
