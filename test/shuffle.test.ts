import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardName } from '../server/game/cards.ts';
import { type Game, SHOWDOWN_HOLD_MS } from '../server/game/engine.ts';
import { shuffledDeck } from '../server/game/shuffle.ts';
import type { Command } from '../server/protocol.ts';
import { admitGuest, configureTable, harness, request, signIn } from './helpers.ts';

const cards = Array.from({ length: 52 }, (_, index) => index);

test('Fisher–Yates uses every remaining position as a possible swap', () => {
  const bounds: number[] = [];
  const deck = shuffledDeck((bound) => {
    bounds.push(bound);
    return 0;
  });
  assert.deepEqual(
    bounds,
    cards
      .slice(1)
      .map((index) => index + 1)
      .reverse(),
  );
  assert.deepEqual(deck, [...cards.slice(1), 0]);
  assert.deepEqual(
    shuffledDeck((bound) => bound - 1),
    cards,
  );
});

test('production deals unique cards from one shuffled 52-card deck through river and all-in runout', async (t) => {
  const h = await harness(); // No injected deck: use the same crypto shuffle as the running app.
  t.after(() => h.close());
  const [host, guest] = await Promise.all([signIn(h, '1001'), signIn(h, '1002')]);
  const { tableId, invite } = (await request(h, 'POST', '/api/tables', host)).json();
  const viewers = ['1001', '1002'];
  let commandNo = 0;
  const send = (user: string, command: Command) => {
    const ack = h.play.command(user, tableId, `deck-test-${++commandNo}`, command);
    assert.ok(ack.ok, ack.ok ? '' : ack.error);
  };
  const snapshot = () => h.play.view(tableId, '1001', new Set());
  const persistedHand = () => {
    const value = h.db.prepare('SELECT game FROM tables WHERE id = ?').get(tableId)?.game;
    assert.equal(typeof value, 'string');
    const { hand } = JSON.parse(value as string) as Game;
    assert.ok(hand);
    return hand;
  };
  const openingDeck = () => {
    const { players, deck } = persistedHand();
    const permutation = [...players.map(({ hole }) => hole[0]), ...players.map(({ hole }) => hole[1]), ...deck];
    assert.deepEqual(
      permutation.toSorted((a, b) => a - b),
      cards,
    );
    for (const player of players) {
      assert.deepEqual(h.play.view(tableId, player.userId, new Set()).you.cards, player.hole.map(cardName));
    }
    return deck;
  };
  const act = (action: 'call' | 'check' | 'allin') => {
    const { hand } = snapshot();
    assert.ok(hand?.toAct);
    send(viewers[hand.toAct - 1], { type: 'act', handId: hand.id, turn: hand.turn, action });
  };

  configureTable(h, tableId);
  send('1001', { type: 'buyin', userId: '1001', chips: 1000, amountMinor: 0, currency: 'USD' });
  await admitGuest(h, tableId, '1002', guest, invite);
  send('1001', { type: 'start' });
  const first = openingDeck();
  act('call');
  act('check');
  assert.deepEqual(snapshot().hand?.board, first.slice(1, 4).map(cardName));
  assert.deepEqual(persistedHand().deck, first.slice(4));
  act('check');
  act('check');
  assert.deepEqual(snapshot().hand?.board, [...first.slice(1, 4), first[5]].map(cardName));
  assert.deepEqual(persistedHand().deck, first.slice(6));
  act('check');
  act('check');
  assert.deepEqual(snapshot().hand?.board, [...first.slice(1, 4), first[5], first[7]].map(cardName));
  assert.deepEqual(persistedHand().deck, first.slice(8));
  act('check');
  act('check');

  h.clock.now += SHOWDOWN_HOLD_MS;
  h.play.wake(tableId);
  assert.equal(snapshot().hand?.id, 2);
  const second = openingDeck();
  act('allin');
  act('call');
  assert.deepEqual(snapshot().last?.board, [...second.slice(1, 4), second[5], second[7]].map(cardName));
  assert.equal(snapshot().last?.shown.length, 2);
});
