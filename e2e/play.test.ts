import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { parseCard } from '../server/game/cards.ts';
import { describe, evaluate } from '../server/game/evaluate.ts';
import type { Snapshot } from '../server/protocol.ts';
import {
  activate,
  artifacts,
  buyInAndWaitForSeat,
  chooseTableUnits,
  confirmCheckbox,
  focusWithKeyboard,
  launch,
  player,
  signIn,
  Stack,
} from './support.ts';

const button = (page: Page, name: string | RegExp) =>
  page.getByRole('button', { name, exact: typeof name === 'string' });

function recordSnapshots(page: Page, snapshots: Snapshot[]): void {
  page.on('websocket', (socket) => {
    socket.on('framereceived', ({ payload }) => {
      const data = JSON.parse(String(payload)) as Snapshot;
      if (data.type === 'snapshot') snapshots.push(data);
    });
  });
}

const cardName = /^[2-9TJQKA][cdhs]$/;
function cardsIn(value: unknown): string[] {
  if (typeof value === 'string') return cardName.test(value) ? [value] : [];
  if (value && typeof value === 'object') return Object.values(value).flatMap(cardsIn);
  return [];
}

const mobile = { width: 390, height: 844 };
const seat = (page: Page, n: number) =>
  page
    .getByRole('list', { name: 'Seats' })
    .getByRole('listitem')
    .nth(n - 1);
const yourHand = (page: Page) => page.getByRole('status', { name: 'Your hand', exact: true });

async function expectHandLabel(page: Page, frame: Snapshot): Promise<void> {
  assert.ok(frame.hand);
  const cards = [...frame.you.cards, ...frame.hand.board].map(parseCard);
  const label = describe(evaluate(cards));
  await yourHand(page)
    .and(page.getByText(label, { exact: true }))
    .waitFor();
}

test('keyboard-only mobile play: private cards, reconnect facing a raise, restart and showdown', async (t) => {
  const stack = new Stack();
  t.after(() => stack.stop());
  await stack.start();
  const browser = await launch();
  t.after(() => browser.close());
  const { page: host } = await player(browser, stack, '1001', mobile);
  await host.emulateMedia({ reducedMotion: 'reduce' });
  const guest = await player(browser, stack, '1002', mobile);
  const { page: third } = await player(browser, stack, '1003', mobile);
  const hostFrames: Snapshot[] = [];
  const guestFrames: Snapshot[] = [];
  const thirdFrames: Snapshot[] = [];
  recordSnapshots(host, hostFrames);
  recordSnapshots(guest.page, guestFrames);
  recordSnapshots(third, thirdFrames);

  await host.goto(stack.origin);
  await signIn(host);
  await activate(host, button(host, 'Create a table'));
  await chooseTableUnits(host);
  await activate(host, button(host, 'Invite'));
  const invite = await host.getByLabel('Invite link').inputValue();
  await host.keyboard.press('Escape');
  await activate(host, button(host, 'Table master'));
  await activate(host, button(host, 'Settings'));
  await focusWithKeyboard(host, host.getByLabel('Turn seconds'));
  await host.keyboard.press('Control+a');
  await host.keyboard.type('60');
  await activate(host, button(host, 'Save turn time'));
  // Fund the host before the first deal.
  await activate(host, button(host, 'Players'));
  await confirmCheckbox(host, 'I confirm this external chip issuance.');
  await activate(host, button(host, 'Give chips'));
  await host.keyboard.press('Escape');
  for (const [page, seatIndex] of [
    [guest.page, 2],
    [third, 3],
  ] as const) {
    await page.goto(invite);
    await signIn(page);
    await buyInAndWaitForSeat(page, host, seatIndex);
  }
  // Approval issued each guest the settings' stack, so both seats are already funded.
  assert.equal(await yourHand(host).count(), 0, 'no hand label before cards are dealt');
  await activate(host, button(host, 'Start game'));
  for (const [page, frames] of [
    [host, hostFrames],
    [guest.page, guestFrames],
    [third, thirdFrames],
  ] as const) {
    await page.getByLabel('Your cards', { exact: true }).getByRole('listitem').nth(1).waitFor();
    await expectHandLabel(page, frames.find((f) => f.hand?.id === 1)!);
  }
  const deal = (frames: Snapshot[]) => frames.find((f) => f.hand?.id === 1)!;
  assert.equal(deal(hostFrames).settings.turnSeconds, 60);
  const order = [
    { page: host, frames: hostFrames },
    { page: guest.page, frames: guestFrames },
    { page: third, frames: thirdFrames },
  ];
  const firstSeat = deal(hostFrames).hand!.toAct!;
  const first = order[firstSeat - 1];
  const facing = order[firstSeat % 3];
  const folding = order[(firstSeat + 1) % 3];
  const acting = first.page;
  const raise = button(acting, 'Raise');
  await raise.waitFor();
  const foldedCards = deal(folding.frames).you.cards;
  assert.equal(foldedCards.length, 2);
  for (const frames of [hostFrames, guestFrames, thirdFrames]) {
    const initial = deal(frames);
    assert.equal(initial.you.cards.length, 2);
    assert.deepEqual(cardsIn(initial), initial.you.cards, `seat ${initial.you.seat} sees only its own hole cards`);
  }
  const arena = acting.locator('.table-arena');
  assert.deepEqual(
    await arena
      .locator('.seat .seat-cards')
      .evaluateAll((groups) => groups.map((group) => group.querySelectorAll('.card-back').length)),
    [2, 2, 2],
  );
  assert.ok(await facing.page.locator('.table-arena.dimmed').isVisible());
  assert.equal(await button(guest.page, 'Table master').count(), 0);
  assert.equal(
    await acting.getByRole('spinbutton', { name: 'Raise to' }).count(),
    0,
    'the default dock has no sizing field',
  );
  for (const viewport of [{ width: 1120, height: 840 }, { width: 320, height: 640 }, mobile]) {
    await acting.setViewportSize(viewport);
    const arena = acting.locator('.table-arena');
    const board = acting.locator('.table-board');
    const cards = acting.getByLabel('Your cards', { exact: true });
    const actions = acting.getByRole('group', { name: 'Betting actions' });
    const seats = acting.getByRole('list', { name: 'Seats' });
    const [arenaBox, boardBox, cardsBox, actionsBox, seatsBox] = await Promise.all(
      [arena, board, cards, actions, seats].map((part) => part.boundingBox()),
    );
    assert.ok(arenaBox && boardBox && cardsBox && actionsBox && seatsBox);
    assert.ok(
      boardBox.y <= cardsBox.y && cardsBox.y + cardsBox.height <= boardBox.y + boardBox.height + 1,
      `private cards sit on the board at ${viewport.width}px`,
    );
    assert.ok(
      boardBox.y + boardBox.height <= actionsBox.y,
      `betting controls sit below the board at ${viewport.width}px`,
    );
    assert.ok(
      actionsBox.y + actionsBox.height <= arenaBox.y + arenaBox.height + 1,
      `betting controls stay on the felt at ${viewport.width}px`,
    );
    assert.ok(
      Math.abs(seatsBox.y - arenaBox.y) <= 1 && Math.abs(seatsBox.height - arenaBox.height) <= 1,
      'seats remain positioned around the arena instead of becoming a second list',
    );
    const pageSize = await acting.evaluate(() => ({ scrollY, scrollWidth: document.documentElement.scrollWidth }));
    assert.ok(
      actionsBox.y + actionsBox.height + pageSize.scrollY <= viewport.height - 24,
      `betting sits above the bottom edge at ${viewport.width}px`,
    );
    assert.ok(
      await seats
        .locator('.seat-stack')
        .evaluateAll((nodes) => nodes.every((node) => node.scrollWidth <= node.clientWidth)),
      `chip balances are readable at ${viewport.width}px`,
    );
    assert.ok(pageSize.scrollWidth <= viewport.width, 'no horizontal overflow');
  }
  await acting.screenshot({ path: join(artifacts, 'table-mobile-playing.png'), fullPage: true });

  await activate(acting, raise);
  const amount = acting.getByRole('spinbutton', { name: 'Raise to (chip units)', exact: true });
  const confirm = button(acting, /^Confirm raise/);
  const slider = acting.getByRole('slider', { name: /raise/i });
  assert.ok(await slider.evaluate((node) => node === document.activeElement), 'opening the editor focuses the slider');
  await acting.keyboard.press('ArrowRight');
  assert.equal(await amount.inputValue(), '21', 'the keyboard slider changes the exact raise amount');
  assert.equal(await confirm.textContent(), 'Confirm raise to 21');
  await acting.keyboard.press('Tab');
  assert.ok(await amount.evaluate((node) => node === document.activeElement));
  await acting.keyboard.type('19');
  assert.equal(await confirm.isEnabled(), false, 'a raise below the minimum cannot be submitted');
  await acting.keyboard.press('Escape');
  await amount.waitFor({ state: 'hidden' });
  assert.ok(await raise.evaluate((node) => node === document.activeElement), 'Escape restores focus to Raise');
  await activate(acting, raise);
  await activate(acting, confirm);
  await acting.getByText('Raised to 20', { exact: true }).waitFor();
  const call = (page: Page) => button(page, 'Call 15');
  const facingSeat = deal(facing.frames).you.seat;
  await call(facing.page).waitFor();
  const tableUrl = facing.page.url();
  const context = facing.page.context();
  await facing.page.close();
  await seat(acting, facingSeat)
    .getByText(/offline|away/i)
    .waitFor();
  facing.page = await context.newPage();
  recordSnapshots(facing.page, facing.frames);
  await facing.page.goto(tableUrl);
  await call(facing.page).waitFor();
  const before = facing.frames.at(-1)!;
  assert.equal(before.you.seat, facingSeat);
  assert.equal(before.hand?.toAct, facingSeat);
  assert.deepEqual(before.you.cards, deal(facing.frames).you.cards);
  await expectHandLabel(facing.page, before);

  await stack.restart();
  for (const { page } of [first, facing]) await page.getByText('Hand paused', { exact: true }).waitFor();
  assert.equal(await call(facing.page).count(), 0);
  const paused = facing.frames.at(-1)!;
  assert.equal(paused.hand?.deadline, null);
  assert.equal(paused.hand?.turn, before.hand?.turn);
  assert.deepEqual(paused.you.cards, before.you.cards);
  await expectHandLabel(facing.page, paused);
  const tm = order[0].page;
  await activate(tm, button(tm, 'Resume hand'));
  await activate(tm, button(tm, 'Table master'));
  await activate(tm, button(tm, 'Stop after hand'));
  await tm.getByText(/Dealing will stop after this hand/).waitFor();
  await tm.keyboard.press('Escape');
  await activate(facing.page, call(facing.page));
  await activate(folding.page, button(folding.page, 'Fold'));
  await yourHand(folding.page).waitFor({ state: 'hidden' });
  await activate(folding.page, button(folding.page, 'Sign out'));
  await folding.page.getByRole('heading', { name: 'Sign in to play' }).waitFor();
  for (const boardSize of [3, 4, 5]) {
    for (const { page, frames } of [first, facing]) {
      await page
        .getByRole('list', { name: 'Board', exact: true })
        .getByRole('listitem')
        .nth(boardSize - 1)
        .waitFor();
      await expectHandLabel(page, frames.findLast((frame) => frame.hand?.board.length === boardSize)!);
    }
    if (boardSize === 5)
      await acting.screenshot({ path: join(artifacts, 'table-mobile-hand-label.png'), fullPage: true });
    await activate(facing.page, button(facing.page, 'Check'));
    await activate(acting, button(acting, 'Check'));
  }
  for (const { page } of [first, facing]) {
    await yourHand(page).waitFor({ state: 'hidden' });
    await page.getByText('Hand 1 details', { exact: true }).press('Enter');
    await page.getByRole('heading', { name: 'Hand 1 result' }).waitFor();
  }
  for (const { frames } of [first, facing]) {
    const result = frames.find((f) => f.last?.id === 1)!.last!;
    assert.equal(result.board.length, 5);
    assert.deepEqual(result.shown.map((p) => p.seat).sort(), [firstSeat, facingSeat].sort());
    for (const card of foldedCards)
      assert.ok(!frames.some((f) => cardsIn(f).includes(card)), 'folded cards never reach another player');
  }
  await facing.page.screenshot({ path: join(artifacts, 'table-mobile-showdown.png'), fullPage: true });
});

test('ten seated clients each see only their own hole cards', { timeout: 180_000 }, async (t) => {
  const stack = new Stack();
  t.after(() => stack.stop());
  await stack.start();
  const browser = await launch();
  t.after(() => browser.close());
  const { page: host } = await player(browser, stack, '1001', mobile);
  const pages: Page[] = [host];
  const captured: Snapshot[][] = [];
  const watch = (page: Page): void => {
    const own: Snapshot[] = [];
    captured.push(own);
    recordSnapshots(page, own);
  };
  watch(host);
  await host.goto(stack.origin);
  await signIn(host);
  await activate(host, button(host, 'Create a table'));
  await chooseTableUnits(host);
  await activate(host, button(host, 'Invite'));
  const invite = await host.getByLabel('Invite link').inputValue();
  await host.keyboard.press('Escape');
  await activate(host, button(host, 'Table master'));
  await confirmCheckbox(host, 'I confirm this external chip issuance.');
  await activate(host, button(host, 'Give chips'));
  await host.getByText(/Ready to play/).waitFor();
  await host.keyboard.press('Escape');
  for (let id = 1002; id <= 1010; id += 1) {
    const { page } = await player(browser, stack, String(id), mobile);
    pages.push(page);
    watch(page);
    await page.goto(invite);
    await signIn(page);
    await buyInAndWaitForSeat(page, host, id - 1000);
  }
  await seat(host, 10).getByText('Player 10').waitFor();

  await activate(host, button(host, 'Start game'));
  for (const page of pages) {
    await page.getByLabel('Your cards', { exact: true }).getByRole('listitem').nth(1).waitFor();
  }
  for (const own of captured) {
    const dealt = own.find((frame) => frame.hand?.id === 1);
    assert.ok(dealt, 'every seated client saw the opening deal');
    assert.equal(dealt.you.cards.length, 2);
    assert.equal(dealt.seats.filter(Boolean).length, 10);
    assert.deepEqual(cardsIn(dealt), dealt.you.cards, `seat ${dealt.you.seat} receives only its own hole cards`);
  }
});
