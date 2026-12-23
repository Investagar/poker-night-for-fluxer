import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test, type TestContext } from 'node:test';
import type { Browser, Locator, Page } from 'playwright-core';
import type { EntryStatus, LedgerView, Snapshot } from '../server/protocol.ts';
import {
  activate,
  artifacts,
  buyInAndWaitForSeat,
  chooseTableUnits,
  launch,
  openingHand,
  player,
  signIn,
  Stack,
} from './support.ts';

let stack: Stack;
let browser: Browser;
const mobile = { width: 390, height: 844 };
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

before(async () => {
  browser = await launch();
});
after(async () => {
  await browser?.close();
});

// Table caps and OAuth throttles are real: do not share either across tests.
beforeEach(async () => {
  stack = new Stack();
  await stack.start();
});
afterEach(async () => {
  await stack?.stop();
});

async function profile(t: TestContext, id: string, viewport = mobile) {
  const { page, context } = await player(browser, stack, id, viewport);
  t.after(() => context.close());
  return page;
}

async function createTable(host: Page) {
  await host.goto(stack.origin);
  await signIn(host);
  await button(host, 'Create a table').click();
  await chooseTableUnits(host);
  await button(host, 'Invite').click();
  const invite = await host.getByLabel('Invite link').inputValue();
  await host.getByRole('dialog', { name: 'Invite players' }).getByRole('button', { name: 'Done' }).click();
  return { invite, tablePath: new URL(host.url()).pathname, tableUrl: host.url() };
}

async function fundHost(host: Page, chips?: string) {
  await button(host, 'Table master').click();
  if (chips !== undefined)
    await host.getByRole('form', { name: 'Give chips' }).getByLabel('Chips (chip units)').fill(chips);
  await host.getByRole('checkbox', { name: 'I confirm this external chip issuance.' }).check();
  await button(host, 'Give chips').click();
  await host.getByText(/Ready to play/).waitFor();
  await host.keyboard.press('Escape');
}

async function openTableDisplay(host: Page) {
  await button(host, 'Table master').click();
  await button(host, 'Settings').click();
  await button(host, 'Change table display').click();
  return host.getByRole('dialog', { name: 'Table display' });
}

async function approveGuestIn(
  host: Page,
  guest: Page,
  invite: string,
  unit: 'Chips' | 'Money',
  stack: string,
  cash: string,
) {
  if (unit === 'Money') {
    const dialog = await openTableDisplay(host);
    await dialog.getByRole('radio', { name: /^Money/ }).check();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await host.keyboard.press('Escape');
  }
  await guest.goto(invite);
  await signIn(guest);
  await button(guest, 'Buy in').click();
  await guest.getByText(/Buy-in request sent/).waitFor();
  await button(host, 'Table master').click();
  await button(host, 'Players').click();
  const request = host.getByRole('list', { name: 'Pending entry requests' }).getByRole('listitem').first();
  await request.getByText(/ready to enter/).waitFor();
  await request.getByLabel(unit === 'Chips' ? /^Chips \(chip units\)$/ : /^Stack value/).fill(stack);
  if (cash !== '0') {
    await request.getByText('Record cash received (optional)', { exact: true }).click();
    await request.getByLabel(/^Recorded cash/).fill(cash);
  }
  await request.getByRole('checkbox', { name: 'I confirm this entry and chip issuance.' }).check();
  await request.getByRole('button', { name: 'Approve', exact: true }).click();
  await guest.waitForURL(/\/tables\/[\w-]{22}$/);
  await guest.getByRole('list', { name: 'Seats' }).getByRole('listitem').nth(1).getByText('You').waitFor();
  await host.keyboard.press('Escape');
}

type CardBeat = {
  id: string;
  seat: string | null;
  shownSeat: string | null;
  board: boolean;
  delay: number;
  duration: number;
};
type CardProbe = { beats: CardBeat[]; audio: number[] };
declare global {
  interface Window {
    cardProbe: CardProbe;
  }
}

async function recordCardMotion(page: Page) {
  await page.addInitScript(() => {
    const probe: CardProbe = { beats: [], audio: [] };
    window.cardProbe = probe;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      const motion = animate.call(this, frames, options);
      if (motion.id.startsWith('poker-') && motion.effect) {
        const timing = motion.effect.getComputedTiming();
        probe.beats.push({
          id: motion.id,
          seat: this.closest('[data-seat]')?.getAttribute('data-seat') ?? null,
          shownSeat: this.closest('[data-shown-seat]')?.getAttribute('data-shown-seat') ?? null,
          board: this.closest('.community-cards') !== null,
          delay: timing.delay ?? 0,
          duration: Number(timing.duration),
        });
      }
      return motion;
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args);
      if (this.context.state === 'running') probe.audio.push((args[0] ?? 0) - this.context.currentTime);
    };
  });
}

const cardProbe = (page: Page) => page.evaluate(() => window.cardProbe);

async function cardsAtRest(page: Page) {
  await page.waitForFunction(() => !document.getAnimations().some(({ id }) => id.startsWith('poker-')));
}

test('an abandoned invite does not redirect; a waiting player can leave a closed table', async (t) => {
  const host = await profile(t, '1001');
  const guest = await profile(t, '1002');
  const newcomer = await profile(t, '1003');
  const { invite, tablePath } = await createTable(host);
  await guest.goto(invite);
  await signIn(guest);
  const buyIn = button(guest, 'Buy in');
  await buyIn.waitFor();
  assert.equal(new URL(guest.url()).hash, '');
  await guest.reload();
  await buyIn.waitFor();
  await guest.goto(`${stack.origin}/history`);
  await guest.reload();
  await guest.getByRole('heading', { name: 'Table history' }).waitFor();
  assert.equal(new URL(guest.url()).pathname, '/history');
  await guest.goto(invite);
  await buyIn.waitFor();
  await activate(guest, guest.getByRole('link', { name: 'Back to your tables' }));
  await guest.getByRole('heading', { name: 'Your tables' }).waitFor();
  await guest.goBack();
  await guest.getByRole('heading', { name: 'Could not join this table' }).waitFor();
  assert.equal(await buyIn.count(), 0, 'Back does not restore a dismissed invite token');
  const statusUrl = `${stack.origin}/api${tablePath}/entry-request`;
  assert.deepEqual(await (await guest.request.get(statusUrl)).json(), { status: 'none' });

  await guest.goto(invite);
  await buyIn.click();
  await guest.getByText(/Buy-in request sent/).waitFor();
  const otherSpectator = await profile(t, '1004');
  await otherSpectator.goto(invite);
  await signIn(otherSpectator);
  await button(otherSpectator, 'Buy in').click();
  await otherSpectator.getByText(/Buy-in request sent/).waitFor();
  const rail = host.getByRole('list', { name: 'Waiting players' });
  for (const player of ['Player 2', 'Player 4']) {
    await rail.getByRole('listitem').filter({ hasText: player }).getByText('spectating', { exact: true }).waitFor();
  }
  await button(host, 'Table master').click();
  await host
    .getByRole('list', { name: 'Pending entry requests' })
    .getByText(/Player 2 · ready to enter/)
    .waitFor();
  await button(host, 'Settlement').click();
  await host.getByRole('checkbox', { name: 'I confirm closing the table.' }).check();
  await button(host, 'Close table').click();
  await guest.getByRole('heading', { name: 'This table has closed' }).waitFor();
  assert.deepEqual((await (await guest.request.get(statusUrl)).json()) as EntryStatus, { status: 'closed' });
  const snapshot = (await (await host.request.get(`${stack.origin}/api${tablePath}`)).json()) as Snapshot;
  await otherSpectator.getByRole('heading', { name: 'This table has closed' }).waitFor();
  assert.equal(snapshot.closed, true);
  assert.deepEqual(snapshot.entryRequests, []);
  await guest.reload();
  await guest.getByRole('heading', { name: 'This table has closed' }).waitFor();
  await activate(guest, guest.getByRole('link', { name: 'Back to your tables' }));
  await guest.getByRole('heading', { name: 'Your tables' }).waitFor();

  await newcomer.goto(stack.origin);
  await signIn(newcomer);
  assert.deepEqual(
    await (await newcomer.request.get(statusUrl)).json(),
    { status: 'none' },
    'closing a private table does not disclose it to other members',
  );
});

test('a late spectator is approved on the live table and an uncontested winner chooses what others see', async (t) => {
  const host = await profile(t, '1001', { width: 1280, height: 880 });
  const guest = await profile(t, '1002');
  const newcomer = await profile(t, '1003');
  await recordCardMotion(newcomer);
  const { invite, tablePath } = await createTable(host);
  await fundHost(host);
  await guest.goto(invite);
  await signIn(guest);
  await buyInAndWaitForSeat(guest, host);
  const sounds = button(host, 'Table sounds');
  assert.equal(await sounds.getAttribute('aria-pressed'), 'true', 'new players start with sound enabled');
  await sounds.click();
  await host.reload();
  await sounds.waitFor();
  assert.equal(await sounds.getAttribute('aria-pressed'), 'false', 'muting survives reload');
  await sounds.click();
  assert.equal(await sounds.getAttribute('aria-pressed'), 'true');
  assert.equal(await host.getByLabel('Initial dealer').count(), 0);
  assert.equal(await button(host, 'Randomize dealer').count(), 0);
  await button(host, 'Start game').click();
  const { dealer } = await openingHand(host);
  const [folder, winnerPage] = dealer === 1 ? [host, guest] : [guest, host];
  const winnerSeat = 3 - dealer;
  await newcomer.goto(invite);
  await signIn(newcomer);
  await buyInAndWaitForSeat(newcomer, host, 3);
  await newcomer.getByText(/You’re seated. You can play on the next deal/).waitFor();
  assert.equal(await newcomer.getByRole('group', { name: 'Betting actions' }).count(), 0);
  assert.equal(await newcomer.getByRole('list', { name: 'Your cards' }).count(), 0);
  await button(host, 'Table master').click();
  await button(host, 'Stop after hand').click();
  await host.keyboard.press('Escape');
  const url = `${stack.origin}/api${tablePath}`;
  const cards = ((await (await winnerPage.request.get(url)).json()) as Snapshot).you.cards;
  await button(folder, 'Fold').click();
  await button(winnerPage, 'Show my cards').waitFor();
  assert.ok(await button(winnerPage, 'Keep them private').isVisible());
  assert.equal(await button(folder, 'Show my cards').count(), 0);
  const prompt = winnerPage.getByRole('region', { name: 'Winning hand visibility' });
  for (const viewport of [mobile, { width: 1920, height: 920 }]) {
    await winnerPage.setViewportSize(viewport);
    const position = await prompt.boundingBox();
    assert.ok(
      position && position.y > viewport.height * 0.25 && position.y + position.height < viewport.height * 0.8,
      'the winner’s choice stays close to the center, not in the dock',
    );
  }
  assert.equal(await button(newcomer, 'Show my cards').count(), 0);
  const hidden = (await (await newcomer.request.get(url)).json()) as Snapshot;
  assert.deepEqual(hidden.last?.shown, []);
  const winner = newcomer.locator(`[data-seat="${winnerSeat}"]`);
  assert.equal(await winner.locator('.seat-cards > .card-back').count(), 2);
  assert.equal(await winner.getByRole('list', { name: `Cards shown by Player ${winnerSeat}` }).count(), 0);
  const audioBefore = (await cardProbe(newcomer)).audio.length;
  await button(winnerPage, 'Show my cards').click();
  await button(winnerPage, 'Show my cards').waitFor({ state: 'hidden' });
  const shown = (await (await newcomer.request.get(url)).json()) as Snapshot;
  assert.deepEqual(shown.last?.shown[0].cards, cards);
  await newcomer.getByText(shown.last!.shown[0].label, { exact: true }).first().waitFor();
  const probe = await cardProbe(newcomer);
  const folded = probe.beats.filter(({ id, seat }) => id === 'poker-fold' && seat === String(dealer));
  const shownInPlace = probe.beats.filter(
    ({ id, shownSeat }) => id === 'poker-flip' && shownSeat === String(winnerSeat),
  );
  assert.equal(folded.length, 2);
  assert.equal(shownInPlace.length, 2);
  assert.equal(shownInPlace[1].delay, shownInPlace[0].delay, 'the pair turns over as one packet');
  assert.equal(probe.audio.length, audioBefore + 2, 'the pair flip plays one two-transient card cue');
  await cardsAtRest(newcomer);
  await host.screenshot({ path: join(artifacts, 'table-uncontested-reveal-desktop.png') });
  await newcomer.screenshot({ path: join(artifacts, 'table-uncontested-reveal-mobile.png') });
});

test('the result stage highlights the winner, counts down, keeps the recap, and lets the host deal early', async (t) => {
  const host = await profile(t, '1001', { width: 1180, height: 820 });
  const guest = await profile(t, '1002', mobile);
  const { invite } = await createTable(host);
  await fundHost(host);
  await guest.goto(invite);
  await signIn(guest);
  await buyInAndWaitForSeat(guest, host);
  await button(host, 'Start game').click();
  const { dealer } = await openingHand(host);
  const [folder, winner] = dealer === 1 ? [host, guest] : [guest, host];
  const winnerSeat = 3 - dealer;
  const winnerName = `Player ${winnerSeat}`;
  await button(folder, 'Fold').click();
  await winner.getByRole('region', { name: 'Winning hand visibility' }).waitFor();
  await winner.locator(`.seat.winner[data-seat="${winnerSeat}"]`).waitFor();
  await host.locator('.board-result strong').getByText(`${winnerName} wins 10 chips`, { exact: true }).waitFor();
  await host.locator('.hand-recap-shell').getByText(`${winnerName} wins 10 chips`, { exact: true }).waitFor();
  await host.locator('.hand-recap-shell').getByText('Hand 1 details', { exact: true }).waitFor();
  await host.locator('.hand-recap-shell').getByText('Hand 1 details', { exact: true }).click();
  await host.getByRole('heading', { name: 'Hand 1 result' }).waitFor();
  await host.locator('.table-board').click();
  await host.getByRole('heading', { name: 'Hand 1 result' }).waitFor({ state: 'hidden' });
  await host.locator('.hand-recap-shell').getByText('Hand 1 details', { exact: true }).click();
  await host.getByRole('heading', { name: 'Hand 1 result' }).waitFor();
  await host.locator('.hand-recap-shell').getByText('Hand 1 details', { exact: true }).click();
  await host.getByRole('heading', { name: 'Hand 1 result' }).waitFor({ state: 'hidden' });
  const status = host.locator('.table-stage [role="status"][aria-live="polite"]');
  await status.getByText(new RegExp(`Hand 1 complete\\. Won by folds\\. ${winnerName} wins 10 chips\\.`)).waitFor();
  const countdown = host.locator('.next-hand');
  await countdown.waitFor();
  assert.match((await countdown.getAttribute('aria-label')) ?? '', /^Next hand in [0-9]+ seconds?$/);
  assert.equal(await button(host, 'Deal now').count(), 0, 'the host waits for the winner’s decision');
  await button(winner, 'Keep them private').click();
  await winner.getByRole('region', { name: 'Winning hand visibility' }).waitFor({ state: 'hidden' });
  await winner.waitForFunction(() => document.activeElement?.matches('.table-stage'));
  await button(host, 'Deal now').waitFor();
  await button(host, 'Deal now').click();
  await host.getByText('Preflop · Hand 2', { exact: true }).waitFor();
  await host.locator('.hand-recap-shell').getByText('Hand 1 details', { exact: true }).waitFor();
});

test('a new Table Master link chooses one unit before approving different starting amounts', async (t) => {
  const host = await profile(t, '1001', { width: 609, height: 774 });
  const guest = await profile(t, '1002');
  const other = await profile(t, '1003');
  await host.goto(stack.origin);
  await signIn(host);
  const created = await host.request.post(`${stack.origin}/api/tables`, { headers: { Origin: stack.origin } });
  assert.ok(created.ok());
  const { tableId, invite: token } = (await created.json()) as { tableId: string; invite: string };
  const tableUrl = `${stack.origin}/tables/${tableId}`;
  const invite = `${stack.origin}/join/${tableId}#${token}`;
  await host.goto(`${tableUrl}/manage`);
  const setup = host.getByRole('dialog', { name: 'Choose table units' });
  await setup.waitFor();
  assert.equal(await setup.getByRole('radio', { checked: true }).count(), 0, 'neither unit is assumed');
  assert.ok(await setup.getByRole('button', { name: 'Next', exact: true }).isDisabled());
  assert.equal(await host.getByRole('form', { name: 'Give chips' }).count(), 0);
  await setup.screenshot({ path: join(artifacts, 'first-table-unit.png') });
  await setup.getByRole('radio', { name: 'Chips', exact: true }).check();
  await setup.getByRole('button', { name: 'Cancel', exact: true }).click();
  await button(host, 'Choose Chips or Money').click();
  assert.equal(await setup.getByRole('radio', { checked: true }).count(), 0);
  await setup.getByRole('radio', { name: 'Chips', exact: true }).check();
  await button(host, 'Next').click();
  const blinds = host.getByRole('dialog', { name: 'Set blinds' });
  await blinds.waitFor();
  assert.equal(await host.getByRole('form', { name: 'Give chips' }).count(), 0);
  assert.ok(await button(host, 'Save blinds').isDisabled());
  await blinds.getByLabel('Small blind (chips)').fill('1.5');
  await blinds.getByLabel('Big blind (chips)').fill('2');
  assert.ok(await button(host, 'Save blinds').isDisabled());
  await blinds.getByLabel('Small blind (chips)').fill('3');
  assert.ok(await button(host, 'Save blinds').isDisabled());
  await host.keyboard.press('Escape');
  assert.ok(await blinds.isVisible());
  await button(host, 'Back').click();
  await chooseTableUnits(host, 'Money', '.25', '.50');

  await host.goto(`${tableUrl}/manage`);
  await host.getByRole('dialog', { name: 'Table master', exact: true }).waitFor();
  const funding = host.getByRole('form', { name: 'Fund seat' });
  await funding.getByLabel(/^Stack value/).fill('100');
  await funding.getByRole('checkbox').check();
  await funding.getByRole('button', { name: 'Fund seat' }).click();
  await host.getByText(/Ready to play · \$100/).waitFor();
  await host.keyboard.press('Escape');

  for (const [page, stackValue, recorded, name] of [
    [guest, '25.00', '', 'Player 2'],
    [other, '60', '12.50', 'Player 3'],
  ] as const) {
    await page.goto(invite);
    await signIn(page);
    await button(page, 'Buy in').click();
    await page.getByText(/Buy-in request sent/).waitFor();
    await page.getByText(/\$0\.25\/\$0\.50 blinds/).waitFor();
    await button(host, 'Review 1 pending buy-in').click();
    const request = host
      .getByRole('list', { name: 'Pending entry requests' })
      .getByRole('listitem')
      .filter({ hasText: name });
    assert.equal(await request.getByRole('radio').count(), 0);
    assert.equal(await request.getByRole('spinbutton').count(), 1, 'only the shared-unit stack field is visible');
    await request.getByRole('spinbutton', { name: 'Stack value ($)', exact: true }).fill(stackValue);
    if (recorded) {
      await request.getByText('Record cash received (optional)', { exact: true }).click();
      await request.getByLabel('Recorded cash ($)', { exact: true }).fill(recorded);
    }
    await request.getByRole('checkbox').check();
    if (!recorded) await request.screenshot({ path: join(artifacts, 'approval-money-single-amount.png') });
    await request.getByRole('button', { name: 'Approve', exact: true }).click();
    await page.getByText(`Ready to play · $${Number(stackValue)}`, { exact: false }).waitFor();
    await host.keyboard.press('Escape');
  }

  for (const page of [host, guest, other]) {
    await page.getByText(/\$0\.25\/\$0\.50 blinds/).waitFor();
    assert.deepEqual(
      await page
        .locator('.seat:not(.empty) .seat-stack')
        .allTextContents()
        .then((values) => values.sort()),
      ['$100', '$25', '$60'],
    );
  }
  const history = await host.request.get(`${stack.origin}/api/history/${tableId}`);
  const ledger = (await history.json()) as LedgerView;
  assert.deepEqual(
    ledger.entries.map(({ chips, amountMinor }) => [chips, amountMinor]),
    [
      [6000, 1250],
      [2500, 0],
      [10000, 0],
    ],
  );
  await button(host, 'Start game').click();
  const opening = await openingHand(host);
  assert.equal(opening.pot, 75);
  assert.equal(opening.currentBet, 50);
});

test('Table display protects an unsaved choice and updates both open History views', async (t) => {
  const host = await profile(t, '1001');
  const guest = await profile(t, '1002');
  const spectator = await profile(t, '1003');
  const { invite, tablePath } = await createTable(host);
  await fundHost(host);
  await approveGuestIn(host, guest, invite, 'Chips', '1000', '1250');
  await button(host, 'Start game').click();
  const { dealer } = await openingHand(host);
  await button(host, 'Table master').click();
  await button(host, 'Stop after hand').click();
  await host.getByText(/Dealing will stop after this hand/).waitFor();
  await host.keyboard.press('Escape');
  const [folder, winner] = dealer === 1 ? [host, guest] : [guest, host];
  await button(folder, 'Fold').click();
  await winner.getByRole('region', { name: 'Winning hand visibility' }).waitFor();
  await button(winner, 'Keep them private').click();
  await winner.getByRole('region', { name: 'Winning hand visibility' }).waitFor({ state: 'hidden' });
  await spectator.goto(invite);
  await signIn(spectator);
  await button(spectator, 'Buy in').click();
  await spectator.getByText(/Buy-in request sent/).waitFor();
  const standalone = await guest.context().newPage();
  await standalone.goto(`${stack.origin}${tablePath.replace('/tables/', '/history/')}`);
  await guest.getByRole('link', { name: 'Ledger and hand history' }).click();
  const drawer = guest.getByRole('complementary', { name: 'Table history' });
  for (const history of [drawer, standalone]) {
    await history.locator('summary').filter({ hasText: 'Hand 1 ·' }).click();
    await history.locator('.pots-table td').getByText('10 chips', { exact: true }).waitFor();
    await history.getByRole('cell', { name: 'USD 12.50', exact: true }).waitFor();
  }

  let dialog = await openTableDisplay(host);
  const money = dialog.getByRole('radio', { name: /^Money/ });
  await money.check();
  await host.mouse.click(4, 4);
  await host.keyboard.press('Escape');
  assert.ok(await money.isChecked());
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await button(host, 'Change table display').evaluate((element) => element === document.activeElement));
  await host.keyboard.press('Escape');
  await spectator.getByText(/5\/10 blinds/).waitFor();

  dialog = await openTableDisplay(host);
  assert.ok(await dialog.getByRole('radio', { name: 'Chips', exact: true }).isChecked());
  await dialog.getByRole('radio', { name: /^Money/ }).check();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await host.keyboard.press('Escape');
  await spectator.getByText(/\$5\/\$10 blinds/).waitFor();
  await standalone.bringToFront();
  for (const history of [drawer, standalone]) {
    await history.locator('.pots-table td').getByText('$10', { exact: true }).waitFor();
    await history.getByRole('cell', { name: 'USD 12.50', exact: true }).waitFor();
  }
  await host.getByText('Hand 1 details', { exact: true }).click();
  await host.locator('.hand-recap .pots-table td').getByText('$10', { exact: true }).waitFor();
});

test('the master can pause, correct a stack from the felt, and hand off without ending the hand', async (t) => {
  const host = await profile(t, '1001');
  const guest = await profile(t, '1002');
  const { invite, tablePath } = await createTable(host);
  await fundHost(host);
  await guest.goto(invite);
  await signIn(guest);
  await buyInAndWaitForSeat(guest, host);
  await button(host, 'Start game').click();
  const [folder, winner] = (await openingHand(host)).dealer === 1 ? [host, guest] : [guest, host];
  await button(host, 'Table master').click();
  await button(host, 'Stop after hand').click();
  await button(host, 'Keep dealing').click();
  await button(host, 'Stop after hand').waitFor();
  await button(host, 'Pause table').click();
  await button(host, 'Resume table').waitFor();
  await button(host, 'Settlement').click();
  assert.ok(await button(host, 'Record cash-out').isDisabled());
  await host.keyboard.press('Escape');
  const guestSeat = host.getByRole('list', { name: 'Seats' }).getByRole('listitem').nth(1);
  await guestSeat.getByRole('button', { name: /Player 2/ }).click();
  const panel = host.getByRole('dialog', { name: 'Table master' });
  assert.equal(await panel.getByLabel('Correct this player').inputValue(), '1002');
  await panel.getByLabel('New stack (chip units)').fill('1123');
  await panel.getByRole('checkbox', { name: 'I confirm this stack correction.' }).check();
  await button(host, 'Save correction').click();
  await guest.locator('.seat.you .seat-stack').filter({ hasText: '1,123' }).waitFor();
  const history = await host.context().newPage();
  await history.goto(`${stack.origin}${tablePath.replace('/tables/', '/history/')}`);
  await history.getByText(/All player records\./).waitFor();
  await guest.getByRole('link', { name: 'Ledger and hand history' }).click();
  const drawer = guest.getByRole('complementary', { name: 'Table history' });
  await drawer.getByText(/Your records only\./).waitFor();
  await button(host, 'Settings').click();
  await panel.getByLabel('New table master').selectOption('1002');
  await panel.getByRole('checkbox', { name: 'I confirm the transfer.' }).check();
  await button(host, 'Transfer table master').click();
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await button(host, 'Table master').count(), 0);
  await drawer.getByText(/All player records\./).waitFor();
  await drawer.getByRole('button', { name: 'Back to table' }).click();
  await history.bringToFront();
  await history.getByText(/Your records only\./).waitFor();
  assert.equal(await history.locator('.journal li').filter({ hasText: 'Player 2' }).count(), 0);
  await history.close();
  await button(guest, 'Table master').click();
  await button(guest, 'Resume table').click();
  await button(folder, 'Fold').waitFor();
  const snapshot = (await (await guest.request.get(`${stack.origin}/api${tablePath}`)).json()) as Snapshot;
  assert.equal(snapshot.hostId, '1002');
  assert.equal(snapshot.hand?.id, 1);
  assert.equal(snapshot.hand?.pot, 15);
  await button(guest, 'Stop after hand').click();
  await guest.keyboard.press('Escape');
  await button(folder, 'Fold').click();
  await button(winner, 'Keep them private').click();
  await button(winner, 'Keep them private').waitFor({ state: 'hidden' });
  assert.deepEqual(
    ((await (await guest.request.get(`${stack.origin}/api${tablePath}`)).json()) as Snapshot).last?.shown,
    [],
  );
  await button(guest, 'Table master').click();
  await button(guest, 'Settlement').click();
  await guest.getByRole('checkbox', { name: 'I confirm closing the table.' }).check();
  await button(guest, 'Close table').click();
  await guest.getByRole('heading', { name: 'Table closed' }).waitFor();
  await guest.getByRole('link', { name: 'Ledger and hand history' }).click();
  await guest.getByRole('heading', { name: 'Outstanding balances' }).waitFor();
  await guest.getByText('Corrected by Player 1', { exact: true }).waitFor();
});

test('zero- and three-decimal currencies agree between chip values, settings, and receipts', async (t) => {
  for (const [id, guestId, code, price, rate, starting, amount] of [
    ['1006', '1002', 'JPY', '2', 2, '2000', '500'],
    ['1007', '1003', 'KWD', '0.125', 125, '125.000', '0.123'],
  ] as const) {
    const host = await profile(t, id);
    const guest = await profile(t, guestId);
    const { invite, tablePath } = await createTable(host);
    await button(host, 'Table master').click();
    await button(host, 'Settings').click();
    const settings = host.getByRole('region', { name: 'Table settings' });
    await settings.getByLabel('Currency', { exact: true }).fill(code);
    await button(host, 'Save settings').click();
    await host.keyboard.press('Escape');
    await approveGuestIn(host, guest, invite, 'Money', '1000', '0');
    await button(host, 'Table master').click();
    await button(host, 'Settings').click();
    await settings.getByLabel(/^Chip value/).fill(price);
    await settings.getByLabel(/^Buy-in value/).fill(amount);
    assert.equal(
      await settings.getByLabel(/^Starting stack/).inputValue(),
      starting,
      'repricing does not change the number of chips',
    );
    await button(host, 'Save settings').click();
    await button(host, 'Players').click();
    const issue = host.getByRole('form', { name: 'Fund seat' });
    await issue
      .getByLabel(/^Stack value/)
      .and(host.locator(`input[value="${starting}"]`))
      .waitFor();
    await issue.getByText('Record cash received (optional)', { exact: true }).click();
    const cash = issue.getByLabel(/^Recorded cash/);
    assert.equal(await cash.getAttribute('placeholder'), amount);
    assert.equal(await cash.inputValue(), '');
    await cash.fill(amount);
    await issue.getByRole('checkbox').check();
    await issue.getByRole('button', { name: 'Fund seat' }).click();
    await host.getByText(/Ready to play/).waitFor();
    const { settings: saved, seats } = (await (
      await host.request.get(`${stack.origin}/api${tablePath}`)
    ).json()) as Snapshot;
    assert.equal(saved.chipValueMinor, rate);
    assert.equal(seats[0]?.stack, 1000);
    await host.keyboard.press('Escape');
    await host.getByRole('link', { name: 'Ledger and hand history' }).click();
    await host.getByText(`Buy-in · ${code} ${amount}`, { exact: true }).waitFor();
  }
});

test('currency display converts felt amounts through the configured chip value', async (t) => {
  const host = await profile(t, '1008');
  const guest = await profile(t, '1002');
  const { invite, tableUrl } = await createTable(host);
  await fundHost(host, '1000');
  await approveGuestIn(host, guest, invite, 'Money', '1000', '0');
  const clockTab = await host.context().newPage();
  await clockTab.goto(tableUrl);
  await button(clockTab, 'Table master').click();
  await button(clockTab, 'Settings').click();
  const turnTime = clockTab.getByRole('region', { name: 'Turn time' });
  await turnTime.getByLabel('Turn seconds').fill('45');
  await button(host, 'Table master').click();
  await button(host, 'Settings').click();
  const settings = host.getByRole('region', { name: 'Table settings' });
  assert.equal(await settings.getByLabel('Turn seconds').count(), 0);
  assert.equal(
    await settings.getByRole('radio', { name: /^(Chips|Money)/ }).count(),
    0,
    'display choice moved to entry approval',
  );
  assert.equal(await settings.getByText('Show amounts as', { exact: true }).count(), 0);
  const appOrigin = stack.origin;
  const readSettings = async (): Promise<Snapshot['settings']> => {
    const response = await host.request.get(`${appOrigin}/api${new URL(host.url()).pathname}`);
    return ((await response.json()) as Snapshot).settings;
  };
  await settings.getByLabel('Chip value ($ per chip)').fill('0.25');
  await settings.getByLabel('Small blind ($)').fill('0.25');
  await settings.getByLabel('Big blind ($)').fill('0.50');
  await settings.getByLabel('Starting stack ($)').fill('100.00');
  await host.screenshot({ path: join(artifacts, 'settings-currency.png') });
  await Promise.all([button(host, 'Save settings').click(), button(clockTab, 'Save turn time').click()]);
  await turnTime.locator('input[value="45"]').waitFor();
  await clockTab.close();
  await button(host, 'Settlement').click();
  await host.getByRole('heading', { name: 'Correct the settlement ledger' }).waitFor();
  const cashOut = host.getByRole('form', { name: 'Cash out' });
  await cashOut.getByText(/: \$250 in play\./).waitFor();
  assert.match((await cashOut.locator('select option:checked').textContent()) ?? '', /· \$250\b/);
  await cashOut.getByLabel('Cash-out amount ($)').waitFor();
  await button(host, 'Players').click();
  const correction = host.getByRole('region', { name: 'Correct a stack' });
  await correction.getByLabel('Correct this player').selectOption('1008');
  assert.equal(await correction.getByLabel('New stack ($)').inputValue(), '250.00');
  await host.keyboard.press('Escape');

  await host.getByText(/\$0\.25\/\$0\.50 blinds/).waitFor();
  const seatStack = host.locator('[data-seat="1"] .seat-stack');
  await seatStack.filter({ hasText: '$250' }).waitFor();
  assert.match((await seatStack.textContent()) ?? '', /^\$250(\.00)?$/);
  assert.equal((await seatStack.textContent())!.includes('chips'), false);
  await host.screenshot({ path: join(artifacts, 'table-currency.png') });

  await button(host, 'Table master').click();
  await button(host, 'Settlement').click();
  await cashOut.getByLabel('Cash-out amount ($)').fill('12.34');
  await cashOut.getByRole('checkbox', { name: 'I confirm this external cash-out.' }).check();
  await cashOut.getByRole('button', { name: 'Record cash-out' }).click();
  await host.getByText(/out of chips/i).waitFor();
  assert.equal((await readSettings()).turnSeconds, 45, 'saving display settings does not reset the clock');
  await host.keyboard.press('Escape');
  await host.getByRole('link', { name: 'Ledger and hand history' }).click();
  await host
    .getByRole('complementary', { name: 'Table history' })
    .getByText('Cash-out · USD 12.34', { exact: true })
    .waitFor();
});

test('History retries its initial load and both cursors without hiding the last good page', async (t) => {
  const host = await profile(t, '1001');
  const { tablePath } = await createTable(host);
  await fundHost(host, '1000000000');
  await host.locator('.seat:not(.empty) .seat-stack').filter({ hasText: '1,000,000,000' }).waitFor();
  const historyPath = tablePath.replace('/tables/', '/history/');
  const attempts: string[] = [];
  await host.route(
    (url) => url.pathname === `/api${historyPath}`,
    async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const key = query.toString();
      const failed = !attempts.includes(key);
      attempts.push(key);
      if (failed) return route.fulfill({ status: 503, json: { error: 'History is temporarily unavailable.' } });
      const response = await route.fetch();
      const data = (await response.json()) as LedgerView;
      // Expose both controls without requiring 26 journal entries and completed hands.
      if (!query.has('before')) data.next = data.entries[0].id;
      if (!query.has('beforeHand')) data.nextHand = 1;
      await route.fulfill({ response, json: data });
    },
  );
  await host.goto(`${stack.origin}${historyPath}`);
  const error = host.getByRole('alert').filter({ hasText: 'History is temporarily unavailable.' });
  const receipt = host.getByText('Buy-in · USD 0.00', { exact: true });
  const retry = button(host, 'Retry');
  await error.waitFor();
  await activate(host, retry);
  await receipt.waitFor();
  await error.waitFor({ state: 'hidden' });
  await button(host, 'Older hands').click();
  await error.waitFor();
  await receipt.waitFor();
  assert.equal(await button(host, 'Latest hands').count(), 0, 'the failed request did not replace the shown page');
  await activate(host, retry);
  await button(host, 'Latest hands').waitFor();
  await error.waitFor({ state: 'hidden' });
  await button(host, 'Older entries').click();
  await error.waitFor();
  await receipt.waitFor();
  await button(host, 'Latest hands').waitFor();
  assert.equal(await button(host, 'Latest entries').count(), 0);
  await activate(host, retry);
  await button(host, 'Latest entries').waitFor();
  await receipt.waitFor({ state: 'hidden' });
  await error.waitFor({ state: 'hidden' });
  const lastQuery = new URLSearchParams(attempts.at(-1));
  assert.equal(lastQuery.get('beforeHand'), '1');
  assert.ok(lastQuery.has('before'));
  assert.equal(attempts.at(-1), attempts.at(-2), 'Retry repeats both cursors');
});

test('chip piles stay visual before funding, sign-out is guarded during a hand, and net results are ordered', async (t) => {
  const host = await profile(t, '1001', { width: 1280, height: 900 });
  const guest = await profile(t, '1002');
  const third = await profile(t, '1003');
  const { invite, tablePath, tableUrl } = await createTable(host);
  assert.equal(
    await host.getByRole('region', { name: 'Chip values' }).count(),
    0,
    'the denominations key is not rendered',
  );
  assert.equal(await host.getByRole('list', { name: 'Seats' }).getByRole('img').count(), 0);
  await fundHost(host, '875');
  await host.locator('.seat:not(.empty) .seat-stack').filter({ hasText: '875' }).waitFor();
  for (const [page, seat] of [
    [guest, 2],
    [third, 3],
  ] as const) {
    await page.goto(invite);
    await signIn(page);
    await buyInAndWaitForSeat(page, host, seat);
  }
  await button(host, 'Start game').click();
  const { dealer, smallBlind, bigBlind } = await openingHand(host);
  await host.locator('.table-pot').getByRole('img', { name: '15 chips: 1 blue, 1 red' }).waitFor();
  const blindSeat = host.locator(`.seats .seat[data-seat="${smallBlind}"]`);
  const blindBet = host.locator(`.table-bet-stack[data-seat="${smallBlind}"]`);
  await blindBet.getByText('Bet 5', { exact: true }).waitFor();
  await blindBet.getByRole('img', { name: '5 chips: 1 red' }).waitFor();
  assert.equal(await blindSeat.locator('.chip-pile').count(), 0, 'the seat card no longer carries chip icons');
  assert.equal(
    await blindSeat.locator('.seat-meta .seat-bet, .seat-notice').count(),
    0,
    'the bet label moved to the on-felt stack',
  );
  await host.screenshot({ path: join(artifacts, 'table-chip-piles-desktop.png') });
  await button(host, 'Table master').click();
  await button(host, 'Stop after hand').click();
  await host.getByText(/Dealing will stop after this hand/).waitFor();
  await host.keyboard.press('Escape');

  const signOut = button(guest, 'Sign out');
  const confirm = guest.getByRole('dialog', { name: 'Sign out during a hand?' });
  await activate(guest, signOut);
  await confirm.getByText(/the table will check or fold for you/).waitFor();
  assert.ok(await button(guest, 'Stay signed in').evaluate((node) => document.activeElement === node));
  await guest.screenshot({ path: join(artifacts, 'sign-out-live-mobile.png') });
  await guest.keyboard.press('Escape');
  await confirm.waitFor({ state: 'hidden' });
  assert.ok(await signOut.evaluate((node) => document.activeElement === node));
  assert.equal((await guest.request.get(`${stack.origin}/api/session`)).status(), 200);
  await guest.keyboard.press('Enter');
  await activate(guest, button(guest, 'Stay signed in'));
  await confirm.waitFor({ state: 'hidden' });
  const history = await guest.context().newPage();
  await history.goto(tableUrl.replace('/tables/', '/history/'));
  await history.getByRole('heading', { name: 'Settlement ledger' }).waitFor();
  await activate(history, button(history, 'Sign out'));
  const historyConfirm = history.getByRole('dialog', { name: 'Sign out during a hand?' });
  await historyConfirm.waitFor();
  assert.equal((await history.request.get(`${stack.origin}/api/session`)).status(), 200);
  await historyConfirm.getByRole('button', { name: 'Sign out anyway' }).click();
  await history.getByRole('heading', { name: 'Sign in to play' }).waitFor();
  assert.equal((await history.request.get(`${stack.origin}/api/session`)).status(), 401);
  await guest.getByRole('heading', { name: 'Sign in to play' }).waitFor();
  await history.close();
  await host.getByText('Preflop · Hand 1', { exact: true }).waitFor();
  await signIn(guest);
  await guest.goto(tableUrl);
  await guest.getByRole('list', { name: 'Your cards' }).getByRole('listitem').nth(1).waitFor();

  const pages = [host, guest, third];
  for (const seat of [dealer, smallBlind, bigBlind]) {
    const page = pages[seat - 1];
    const actions = page.getByRole('group', { name: 'Betting actions' });
    await actions.waitFor();
    if (await button(page, 'Raise').isVisible()) {
      await button(page, 'Raise').click();
      await button(page, 'All-in').click();
    } else {
      const allIn = actions.getByRole('button', { name: /^All-in/ });
      if (await allIn.isVisible()) await allIn.click();
      else await actions.getByRole('button', { name: /^Call / }).click();
    }
  }
  await host.getByText('Hand 1 details', { exact: true }).click();
  await host
    .getByRole('table', { name: 'Result pots and winners' })
    .getByRole('rowheader', { name: 'Side pot 1' })
    .waitFor();
  const snapshot = (await (await host.request.get(`${stack.origin}/api${tablePath}`)).json()) as Snapshot;
  assert.deepEqual(
    snapshot.last?.pots.map((pot) => pot.amount),
    [2625, 250],
  );
  const net = host.getByRole('table', { name: 'Net change per seat for this hand' });
  await net.getByRole('columnheader', { name: 'Player', exact: true }).waitFor();
  assert.deepEqual(await net.getByRole('rowheader').allTextContents(), [
    'Seat 1: Player 1',
    'Seat 2: Player 2',
    'Seat 3: Player 3',
  ]);
  await button(guest, 'Sign out').click();
  await guest.getByRole('heading', { name: 'Sign in to play' }).waitFor();
});

test('a forced all-in has one explicit action at mobile width', async (t) => {
  for (const scenario of [
    { stack: 8, actions: ['Fold', 'Call 3 (all-in)'], move: 'Call 3 (all-in)', pot: 16 },
    { stack: 15, actions: ['Fold', 'Call 5', 'All-in to 15'], move: 'All-in to 15', call: 'Call 5 (all-in)', pot: 30 },
    { stack: 18, actions: ['Fold', 'Check', 'All-in 8'], move: 'All-in 8', call: 'Call 8 (all-in)', pot: 36 },
  ]) {
    const host = await profile(t, '1004', { width: 320, height: 640 });
    const guest = await profile(t, '1005', { width: 320, height: 640 });
    const { invite, tablePath } = await createTable(host);
    await fundHost(host, String(scenario.stack));
    await guest.goto(invite);
    await signIn(guest);
    await buyInAndWaitForSeat(guest, host, 2, 0, scenario.stack);
    await button(host, 'Start game').click();
    const [dealer, other] = (await openingHand(host)).dealer === 1 ? [host, guest] : [guest, host];
    await button(host, 'Table master').click();
    await button(host, 'Stop after hand').click();
    await host.getByText(/Dealing will stop after this hand/).waitFor();
    await host.keyboard.press('Escape');
    if (scenario.stack === 18) {
      await activate(dealer, button(dealer, 'Call 5'));
      await activate(other, button(other, 'Check'));
      await other.getByText('Flop · Hand 1', { exact: true }).waitFor();
      await activate(other, button(other, 'Check'));
    }
    const actions = dealer.getByRole('group', { name: 'Betting actions' });
    await actions.getByRole('button', { name: scenario.move, exact: true }).waitFor();
    assert.deepEqual(await actions.getByRole('button').allTextContents(), scenario.actions);
    assert.ok(await dealer.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await dealer.screenshot({ path: join(artifacts, `forced-all-in-${scenario.stack}-mobile.png`) });
    await activate(dealer, button(dealer, scenario.move));
    if (scenario.call) await activate(other, button(other, scenario.call));
    await host.getByText('Hand 1 details', { exact: true }).waitFor();
    const snapshot = (await (await host.request.get(`${stack.origin}/api${tablePath}`)).json()) as Snapshot;
    assert.deepEqual(
      snapshot.last?.pots.map((pot) => pot.amount),
      [scenario.pot],
    );
    await host.context().close();
    await guest.context().close();
  }
});

test('the raise field fits four-digit amounts and clears the seat in short windows', async (t) => {
  stack.fake.users.set('1006', { ...stack.fake.users.get('1006')!, global_name: 'Longer player name' });
  const host = await profile(t, '1006', { width: 320, height: 640 });
  const guest = await profile(t, '1007');
  const { invite } = await createTable(host);
  await fundHost(host, '5000');
  await guest.goto(invite);
  await signIn(guest);
  await buyInAndWaitForSeat(guest, host);
  await button(host, 'Start game').click();
  const dealer = (await openingHand(host)).dealer === 1 ? host : guest;
  await dealer.setViewportSize({ width: 320, height: 640 });
  await button(dealer, 'Raise').click();
  const amount = dealer.getByRole('spinbutton', { name: 'Raise to (chip units)', exact: true });
  await amount.fill('1000');
  const clipped = await amount.evaluate((input) => input.scrollWidth > input.clientWidth);
  assert.equal(clipped, false, 'all four digits fit inside the field');
  assert.ok(await dealer.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await dealer.screenshot({ path: join(artifacts, 'bet-amount-mobile.png') });
  await button(dealer, 'Cancel').click();

  const checkEditor = async (page: Page, width: number, height: number) => {
    await page.setViewportSize({ width, height });
    await button(page, 'Raise').click();
    await page.getByRole('form', { name: 'Raise amount' }).waitFor();
    const { blocked, wagerOverlap } = await page.locator('.bet-editor :is(input, button)').evaluateAll((controls) => {
      const seat = document.querySelector('.seat.you')!;
      const occupied = [seat, ...seat.querySelectorAll('abbr, .table-bet-label, .table-bet-chips .chip-disc')].map(
        (element) => element.getBoundingClientRect(),
      );
      const intersects = (a: DOMRect, b: DOMRect) =>
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
      const blocked = controls
        .filter((control) => {
          const bounds = control.getBoundingClientRect();
          const { left, top, right, bottom } = bounds;
          return (
            left < 0 ||
            top < 0 ||
            right > innerWidth ||
            bottom > innerHeight ||
            occupied.some((rect) => intersects(bounds, rect)) ||
            !control.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
          );
        })
        .map((control) => control.getAttribute('aria-label') || control.textContent);
      const boardLabels = [...document.querySelectorAll('.board-street, .board-pot')].map((label) =>
        label.getBoundingClientRect(),
      );
      const wagerOverlap = [
        ...document.querySelectorAll('.seat[data-position="5"] :is(.table-bet-label, .table-bet-chips .chip-disc)'),
      ].some((chip) => boardLabels.some((label) => intersects(chip.getBoundingClientRect(), label)));
      return { blocked, wagerOverlap };
    });
    assert.deepEqual(blocked, [], `raise controls are clear of the seat and reachable at ${width}×${height}`);
    assert.equal(wagerOverlap, false, `the far wager clears the board labels at ${width}×${height}`);
  };
  for (const { width, height } of [
    { width: 1200, height: 800 },
    mobile,
    { width: 681, height: 480 },
    { width: 680, height: 480 },
  ]) {
    await checkEditor(dealer, width, height);
    await dealer.screenshot({ path: join(artifacts, `raise-flush-${width}x${height}.png`) });
    await button(dealer, 'Cancel').click();
  }
  await button(dealer, 'Raise').click();
  await button(dealer, 'Confirm raise to 20').click();
  const opponent = dealer === host ? guest : host;
  await opponent.getByRole('button', { name: 'Call 10', exact: true }).waitFor();
  // Exercise the wider master toolbar regardless of who drew the first button.
  await checkEditor(opponent, 681, 480);
});

test('a currency raise shows and submits the same exact amount on mobile', async (t) => {
  const host = await profile(t, '1006', { width: 320, height: 640 });
  const guest = await profile(t, '1007', { width: 320, height: 640 });
  const { invite, tablePath } = await createTable(host);
  await fundHost(host);
  await approveGuestIn(host, guest, invite, 'Money', '1000', '0');
  await button(host, 'Table master').click();
  await button(host, 'Settings').click();
  const settings = host.getByRole('region', { name: 'Table settings' });
  await settings.getByLabel('Chip value ($ per chip)').fill('0.25');
  await button(host, 'Save settings').click();
  await host.keyboard.press('Escape');
  await host.getByText(/\$1\.25\/\$2\.50 blinds/).waitFor();
  await button(host, 'Start game').click();
  const dealer = (await openingHand(host)).dealer === 1 ? host : guest;
  await button(dealer, 'Raise').click();
  const field = dealer.getByRole('spinbutton', { name: 'Raise to ($)', exact: true });
  assert.equal(await field.inputValue(), '5.00');
  await field.fill('5.13');
  assert.ok(await button(dealer, 'Confirm raise').isDisabled(), 'a fraction of one chip cannot be submitted');
  await dealer.getByRole('slider', { name: /^Raise to/ }).press('ArrowRight');
  assert.equal(await field.inputValue(), '5.25');
  await cardsAtRest(dealer);
  const unclipped = await dealer.evaluate(() => {
    const seat = document.querySelector('.seat.to-act')!.getBoundingClientRect();
    const toolbar = document.querySelector('.table-toolbar')!.getBoundingClientRect();
    const controls = document.querySelector('.player-controls.betting')!.getBoundingClientRect();
    return (
      seat.top >= toolbar.bottom &&
      seat.bottom <= innerHeight &&
      controls.bottom <= seat.top + 1 &&
      controls.top >= toolbar.bottom
    );
  });
  assert.ok(unclipped, 'the expanded betting controls stay above the active seat and inside the viewport');
  await dealer.screenshot({ path: join(artifacts, 'currency-raise-mobile.png') });
  await button(dealer, 'Confirm raise to $5.25').click();
  await dealer.getByText('Raised to $5.25', { exact: true }).waitFor();
  const snapshot = (await (await dealer.request.get(`${stack.origin}/api${tablePath}`)).json()) as Snapshot;
  assert.equal(snapshot.hand?.currentBet, 21);
});

test('themes and hats sync live to players and spectators without replacing Fluxer portraits', async (t) => {
  const host = await profile(t, '1001', { width: 1180, height: 820 });
  const guest = await profile(t, '1002');
  const spectator = await profile(t, '1003');
  const { invite } = await createTable(host);
  await fundHost(host);
  await guest.goto(invite);
  await signIn(guest);
  await buyInAndWaitForSeat(guest, host);
  await button(host, 'Start game').click();
  const [dealer, other] = (await openingHand(host)).dealer === 1 ? [host, guest] : [guest, host];
  const hostRoom = host.getByRole('region', { name: 'Private table' });
  const guestRoom = guest.getByRole('region', { name: 'Private table' });
  const spectatorRoom = spectator.getByRole('region', { name: 'Private table' });
  const waitForRoom = (page: Page, room: string) =>
    page
      .getByRole('region', { name: 'Private table' })
      .and(page.locator(`[data-room="${room}"]`))
      .waitFor();
  const portrait = hostRoom.locator('[data-seat=\"2\"] .table-portrait .avatar img');
  await portrait.waitFor();
  assert.ok(await portrait.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0));
  const avatarSrc = await portrait.getAttribute('src');
  assert.match(avatarSrc!, /\/media\/avatars\/1002\/hash1\.webp/);
  await hostRoom.getByText('Flop to come', { exact: true }).waitFor();
  assert.equal(await hostRoom.getByRole('list', { name: 'Board', exact: true }).count(), 0);
  await spectator.goto(invite);
  await signIn(spectator);
  await button(spectator, 'Buy in').click();
  await waitForRoom(spectator, 'after-hours');
  await button(spectator, 'Customize').click();
  assert.ok(await spectator.getByRole('radio', { name: 'Winter Lodge' }).isDisabled());
  assert.ok(await button(spectator, 'Santa').isDisabled());

  const customize = button(guest, 'Customize');
  await customize.press('Enter');
  const winter = guest.getByRole('radio', { name: 'Winter Lodge' });
  await winter.click();
  await Promise.all([guest, host, spectator].map((page) => waitForRoom(page, 'winter-lodge')));
  assert.ok(await spectator.getByRole('radio', { name: 'Winter Lodge' }).isChecked());
  await winter.press('Escape');
  assert.ok(await customize.evaluate((element) => element === document.activeElement));
  await customize.click();
  const motion = guest.getByRole('checkbox', { name: 'Ambient motion' });
  const scene = guest.locator('.table-stage .scene-fx');
  const activeMotion = () => scene.evaluate((element) => element.getAnimations({ subtree: true }).length);
  assert.ok(await motion.isChecked());
  assert.ok((await activeMotion()) > 0, 'Winter Lodge has ambient motion by default');
  await motion.uncheck();
  assert.equal(await activeMotion(), 0);
  assert.ok(
    await host
      .locator('.table-stage .scene-fx')
      .evaluate((element) => element.getAnimations({ subtree: true }).length > 0),
    'motion is a local preference, not a table setting',
  );
  await guest.screenshot({ path: join(artifacts, 'customize-winter-mobile.png'), fullPage: true });
  for (const [value, label] of [
    ['duck', 'Rubber duck'],
    ['wizard', 'Wizard'],
    ['cowboy', 'Cowboy'],
    ['santa', 'Santa'],
  ]) {
    await button(guest, label).click();
    await hostRoom.locator(`[data-seat=\"2\"] [data-hat=\"${value}\"]`).waitFor();
    await spectatorRoom.locator(`[data-seat="2"] [data-hat="${value}"]`).waitFor();
    assert.equal(await portrait.getAttribute('src'), avatarSrc);
    assert.ok(await portrait.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0));
  }
  await guest.reload();
  await guestRoom.locator('[data-seat=\"2\"] [data-hat=\"santa\"] img').waitFor();
  await waitForRoom(guest, 'winter-lodge');
  const waitingRail = await guest.getByRole('list', { name: 'Waiting players' }).boundingBox();
  const privateCards = await guest.getByRole('list', { name: 'Your cards' }).boundingBox();
  assert.ok(
    waitingRail && privateCards && waitingRail.y + waitingRail.height <= privateCards.y,
    'the waiting rail stays clear of hole cards',
  );
  await guest.locator('.seat.to-act').getByRole('timer').waitFor();
  assert.equal(await guest.locator('.seat.empty:visible').count(), 0, 'empty seats recede during active mobile play');
  await guest.screenshot({ path: join(artifacts, 'table-winter-mobile.png'), fullPage: true });

  await button(host, 'Customize').click();
  await host.getByRole('radio', { name: 'Moonbase' }).click();
  await Promise.all([guest, host, spectator].map((page) => waitForRoom(page, 'moonbase')));
  await button(host, 'Customize').click();
  await host.screenshot({ path: join(artifacts, 'table-moonbase-desktop.png'), fullPage: true });
  await guest.setViewportSize({ width: 320, height: 640 });
  await customize.click();
  assert.equal(await motion.isChecked(), false, 'motion preference survives reload');
  assert.equal(await activeMotion(), 0);
  await guest.emulateMedia({ reducedMotion: 'reduce' });
  await motion.check();
  assert.equal(await activeMotion(), 0, 'system reduced motion overrides the enabled setting');
  assert.ok(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const noHat = button(guest, 'No hat');
  await noHat.click();
  // Other clients can render the broadcast before the guest receives its command acknowledgement.
  await noHat.and(guest.locator('[aria-pressed="true"]:enabled')).waitFor();
  await hostRoom.locator('[data-seat=\"2\"] [data-hat=\"none\"]').waitFor();
  await spectatorRoom.locator('[data-seat="2"] [data-hat="none"]').waitFor();
  assert.equal(await portrait.getAttribute('src'), avatarSrc);
  assert.ok(await button(dealer, 'Fold').isEnabled(), 'both cosmetics leave the active turn available');
  await dealer.getByRole('button', { name: /^Call / }).click();
  await button(other, 'Check').click();
  const board = hostRoom.getByRole('list', { name: 'Board', exact: true }).getByRole('listitem');
  await board.nth(2).waitFor();
  assert.equal(await board.count(), 3);
  assert.equal(await hostRoom.getByText('Flop to come', { exact: true }).count(), 0);
  await host.screenshot({ path: join(artifacts, 'table-moonbase-flop.png'), fullPage: true, animations: 'disabled' });
});

test('dealing and all-in runout use ordered motion and default audio without replaying on reload', async (t) => {
  const host = await profile(t, '1001', { width: 1180, height: 820 });
  const guest = await profile(t, '1002', { width: 320, height: 640 });
  const failures: Error[] = [];
  for (const page of [host, guest]) {
    page.on('pageerror', (error) => failures.push(error));
    await recordCardMotion(page);
  }
  await guest.emulateMedia({ reducedMotion: 'reduce' });
  const { invite } = await createTable(host);
  await fundHost(host);
  await guest.goto(invite);
  await signIn(guest);
  await buyInAndWaitForSeat(guest, host);
  await button(guest, 'Table sounds').click();
  await host.evaluate(() => {
    window.cardProbe.audio.length = 0;
    window.cardProbe.beats.length = 0;
  });
  await guest.evaluate(() => {
    window.cardProbe.audio.length = 0;
    window.cardProbe.beats.length = 0;
  });
  await button(host, 'Start game').click();
  const dealerSeat = (await openingHand(host)).dealer;
  const [dealer, other] = dealerSeat === 1 ? [host, guest] : [guest, host];
  await guest.getByRole('list', { name: 'Your cards', exact: true }).getByRole('listitem').nth(1).waitFor();
  const opening = await cardProbe(host);
  const dealt = opening.beats.filter(({ id }) => id === 'poker-deal');
  assert.deepEqual(
    dealt.map(({ seat }) => Number(seat)),
    [3 - dealerSeat, dealerSeat, 3 - dealerSeat, dealerSeat],
  );
  assert.ok(dealt.every(({ delay, duration }, index) => duration >= 250 && (!index || delay > dealt[index - 1].delay)));
  assert.equal(opening.beats.filter(({ id, seat }) => id === 'poker-flip' && seat === null).length, 2);
  assert.equal(opening.audio.filter((delay) => delay >= 0.1).length, 4, 'each sliding card emits a paper cue');
  assert.ok(opening.audio.every((delay, i) => !i || delay >= opening.audio[i - 1]));
  assert.deepEqual(
    await cardProbe(guest),
    { beats: [], audio: [] },
    'reduced motion and mute leave cards immediately readable',
  );
  await cardsAtRest(host);
  await host.screenshot({ path: join(artifacts, 'cards-dealt-desktop.png'), fullPage: true });

  await button(host, 'Table master').click();
  await button(host, 'Stop after hand').click();
  await host.getByText(/Dealing will stop after this hand/).waitFor();
  await host.keyboard.press('Escape');
  await button(dealer, 'Raise').click();
  await button(dealer, 'All-in').click();
  await other.getByRole('button', { name: /^Call .*all-in/ }).click();
  await host.waitForFunction(() => {
    const cards = document.querySelectorAll('.community-cards > .card');
    return (
      cards.length === 5 &&
      getComputedStyle(cards[2]).visibility === 'visible' &&
      getComputedStyle(cards[3]).visibility === 'hidden' &&
      getComputedStyle(cards[4]).visibility === 'hidden'
    );
  });
  await host.screenshot({ path: join(artifacts, 'cards-mid-runout-desktop.png') });
  const finished = await cardProbe(host);
  const runout = finished.beats.filter(({ id }) => id === 'poker-flip');
  const community = runout.filter(({ board }) => board);
  const showdown = runout.filter(({ shownSeat }) => shownSeat !== null);
  assert.equal(community.length, 5);
  assert.ok(community.every(({ delay }, i) => !i || delay > community[i - 1].delay));
  assert.ok(
    community[3].delay - community[2].delay > community[2].delay - community[1].delay,
    'take a beat before the turn',
  );
  assert.equal(showdown.length, 4);
  assert.ok(showdown[0].delay >= community[4].delay + community[4].duration);
  assert.equal(
    finished.audio.slice(opening.audio.length).filter((delay) => delay >= 0.18).length,
    14,
    'two paper transients per community card and shown pair',
  );
  assert.deepEqual(await cardProbe(guest), { beats: [], audio: [] });
  const trayFits = await guest.locator('.showdown-tray').evaluateAll((trays) => {
    const arena = document.querySelector('.table-arena')!.getBoundingClientRect();
    return (
      trays.length > 0 &&
      trays.every((tray) => {
        const box = tray.getBoundingClientRect();
        return (
          box.left >= arena.left &&
          box.right <= arena.right &&
          box.top >= arena.top &&
          box.bottom <= arena.bottom &&
          box.height > 0
        );
      })
    );
  });
  assert.equal(trayFits, true, 'the shown hands stay inside the felt');
  await cardsAtRest(host);
  await host.screenshot({ path: join(artifacts, 'cards-showdown-desktop.png'), fullPage: true });
  await guest.screenshot({ path: join(artifacts, 'cards-showdown-mobile.png'), fullPage: true });

  await host.reload();
  await host.getByText('Live', { exact: true }).waitFor();
  await host.getByRole('list', { name: 'Cards shown by Player 2' }).waitFor();
  assert.deepEqual(await cardProbe(host), { beats: [], audio: [] }, 'refreshing the result does not replay the runout');
  assert.deepEqual(failures, []);
});

test('table menus dismiss outside and live History keeps the host connected until they confirm Lobby', async (t) => {
  const host = await profile(t, '1009', { width: 1180, height: 820 });
  const guest = await profile(t, '1002', { width: 320, height: 640 });
  let tableDisconnects = 0;
  host.on('websocket', (socket) => {
    if (socket.url().includes('/ws/tables/'))
      socket.on('close', () => {
        tableDisconnects += 1;
      });
  });
  const { invite, tablePath, tableUrl } = await createTable(host);
  await button(host, 'Fund your seat').click();
  await host.getByRole('checkbox', { name: 'I confirm this external chip issuance.' }).check();
  await button(host, 'Give chips').click();
  await host.getByText(/Ready to play/).waitFor();
  await host.keyboard.press('Escape');
  await button(host, 'Invite players').click();
  assert.equal(await host.getByLabel('Invite link').inputValue(), invite);
  await host.keyboard.press('Escape');
  const stage = host.getByRole('region', { name: 'Private table' });
  const felt = stage.getByText('Waiting to deal', { exact: true });
  const customize = button(host, 'Customize');
  await customize.click();
  await stage.getByText('Everyone at the table sees this room.').click();
  assert.equal(await customize.getAttribute('aria-expanded'), 'true', 'inside clicks keep Customize open');
  await felt.click();
  assert.equal(await customize.getAttribute('aria-expanded'), 'false');
  await customize.click();
  await customize.click();
  assert.equal(await customize.getAttribute('aria-expanded'), 'false', 'the trigger also closes Customize');

  for (const [name, title] of [
    ['Invite', 'Invite players'],
    ['Table master', 'Table master'],
  ]) {
    const trigger = button(host, name);
    await trigger.click();
    const dialog = host.getByRole('dialog', { name: title, exact: true });
    const bounds = await dialog.boundingBox();
    assert.ok(bounds && bounds.x > 8, 'left edge is outside the centered dialog');
    await dialog.getByRole('heading', { name: title, exact: true }).click();
    assert.ok(await dialog.isVisible(), 'an inside click does not dismiss a dialog');
    await host.mouse.click(4, 4);
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(
      await trigger.evaluate((element) => element === document.activeElement),
      'outside click restores trigger focus',
    );
  }

  const back = host.getByRole('link', { name: /Back to table/ });
  await stage.getByText('Lobby', { exact: true }).click();
  await host.getByRole('heading', { name: 'Your tables' }).waitFor();
  await back.click();
  await host.waitForURL(`${stack.origin}${tablePath}`);
  await guest.goto(invite);
  await signIn(guest);
  await button(guest, 'Buy in').click();
  await button(host, 'Review 1 pending buy-in').click();
  const request = host.getByRole('list', { name: 'Pending entry requests' }).getByRole('listitem').first();
  await request.getByLabel('Chips (chip units)').fill('1000');
  await request.getByRole('checkbox').check();
  await request.getByRole('button', { name: 'Approve' }).click();
  await guest.waitForURL(tableUrl);
  await host.keyboard.press('Escape');
  await button(host, 'Start game').click();
  const hand = await openingHand(host);
  const actor = hand.dealer === 1 ? host : guest;
  const beforeHistory = tableDisconnects;
  await host.setViewportSize({ width: 390, height: 844 });
  await stage.getByText('History', { exact: true }).click();
  const drawer = host.getByRole('complementary', { name: 'Table history' });
  await drawer.getByRole('heading', { name: 'Completed hands' }).waitFor();
  assert.equal(host.url(), tableUrl);
  assert.equal(tableDisconnects, beforeHistory);
  assert.ok(
    ((await (await guest.request.get(`${stack.origin}/api${tablePath}`)).json()) as Snapshot).seats[0]?.connected,
  );
  await host.screenshot({ path: join(artifacts, 'live-history-mobile.png') });
  await button(actor, 'Fold').click();
  await drawer.getByText(/^Hand 1 ·/).waitFor();
  await button(host, 'Back to table').click();
  await drawer.waitFor({ state: 'hidden' });
  await stage.getByText('Lobby', { exact: true }).click();
  const leave = host.getByRole('dialog', { name: 'Go to the lobby?' });
  await leave.getByText(/Table master may pass/).waitFor();
  await leave.getByRole('button', { name: 'Stay at table' }).click();
  assert.equal(host.url(), tableUrl);
  await stage.getByText('Lobby', { exact: true }).click();
  await leave.getByRole('button', { name: 'Go to lobby' }).click();
  await host.getByRole('heading', { name: 'Your tables' }).waitFor();
  await back.click();
  await host.waitForURL(tableUrl);
});

type Box = {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
};
type ShellMeasure = Box & { scrollHeight: number; scrollWidth: number; innerWidth: number; innerHeight: number };
type ShellCheck = {
  width: number;
  height: number;
  scrollHeight: number;
  scrollWidth: number;
  innerWidth: number;
  innerHeight: number;
};
type ShellViewport = { innerWidth: number; innerHeight: number };

test('the table route is a full-viewport game shell', async (t) => {
  const host = await profile(t, '1009', { width: 1280, height: 900 });
  await createTable(host);
  await fundHost(host);
  await host.locator('.app-shell.table-screen').waitFor();
  await host.getByText('Live', { exact: true }).waitFor();

  const box = (locator: Locator): Promise<Box> =>
    locator.evaluate((node) => {
      const { x, y, width, height, top, bottom, left, right } = node.getBoundingClientRect();
      return { x, y, width, height, top, bottom, left, right };
    });
  const inside = (inner: Box, outer: Box, tolerance = 0.5) =>
    inner.x >= outer.x - tolerance &&
    inner.y >= outer.y - tolerance &&
    inner.right <= outer.right + tolerance &&
    inner.bottom <= outer.bottom + tolerance;
  const shown = (value: Box | ShellMeasure | ShellCheck | ShellViewport) => JSON.stringify(value);

  assert.equal(await host.locator('.app-header').isVisible(), false, 'the game hides the website header');

  const shell = await host.evaluate((): ShellMeasure => {
    const box = document.querySelector('.app-shell.table-screen')!.getBoundingClientRect();
    return {
      width: box.width,
      height: box.height,
      x: box.x,
      y: box.y,
      top: box.top,
      left: box.left,
      bottom: box.bottom,
      right: box.right,
      scrollHeight: document.documentElement.scrollHeight,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth,
      innerHeight,
    };
  });
  assert.ok(
    Math.abs(shell.width - shell.innerWidth) <= 1 && Math.abs(shell.height - shell.innerHeight) <= 1,
    `the shell fills the viewport: shell ${shown(shell)} vs viewport ${shell.innerWidth}x${shell.innerHeight}`,
  );
  assert.ok(
    shell.scrollHeight <= shell.innerHeight + 1 && shell.scrollWidth <= shell.innerWidth,
    `the game shell never scrolls the page: scroll ${shell.scrollWidth}x${shell.scrollHeight} vs viewport ${shell.innerWidth}x${shell.innerHeight}`,
  );

  const stage = host.locator('.table-stage');
  const stageBox = await box(stage);
  assert.ok(
    stageBox.top <= 2 && stageBox.bottom >= shell.innerHeight - 2 && stageBox.height > 500,
    `the stage spans the viewport: ${shown(stageBox)} vs viewport height ${shell.innerHeight}`,
  );

  const arena = host.locator('.table-arena');
  const arenaBox = await box(arena);
  assert.ok(arenaBox.height > 300, `the arena keeps a playable felt height: ${shown(arenaBox)}`);
  assert.ok(
    inside(arenaBox, stageBox),
    `the arena stays inside the stage: arena ${shown(arenaBox)} vs stage ${shown(stageBox)}`,
  );

  const toolbar = host.locator('.table-toolbar');
  const toolbarItems = [
    ['Customize', toolbar.getByRole('button', { name: 'Customize', exact: true })],
    ['Table master', toolbar.getByRole('button', { name: 'Table master', exact: true })],
    ['Lobby', toolbar.getByText('Lobby', { exact: true })],
    ['History', toolbar.getByText('History', { exact: true })],
    ['Sign out', toolbar.getByRole('button', { name: 'Sign out', exact: true })],
  ] as const;
  for (const [name, item] of toolbarItems) {
    assert.equal(await item.isVisible(), true, `${name} stays visible in the toolbar`);
    assert.ok(
      inside(await box(item), stageBox),
      `${name} stays inside the stage: ${shown(await box(item))} vs stage ${shown(stageBox)}`,
    );
  }

  const dock = host.locator('.table-dock');
  assert.equal(await dock.isVisible(), true, 'the dock stays visible');
  const dockBox = await box(dock);
  assert.ok(dockBox.bottom <= shell.innerHeight + 1, `the dock bottom stays inside the viewport: ${shown(dockBox)}`);

  const stageBefore = await box(stage);
  await button(host, 'Customize').click();
  const panel = host.locator('.appearance-panel');
  await panel.waitFor();
  assert.equal(await panel.isVisible(), true, 'Customize opens the appearance panel');
  const panelBox = await box(panel);
  const stageDuring = await box(stage);
  assert.ok(
    panelBox.x < stageDuring.right &&
      stageDuring.x < panelBox.right &&
      panelBox.y < stageDuring.bottom &&
      stageDuring.y < panelBox.bottom,
    `the panel overlays the stage: panel ${shown(panelBox)} vs stage ${shown(stageDuring)}`,
  );
  assert.ok(
    Math.abs(stageDuring.width - stageBefore.width) <= 0.5 && Math.abs(stageDuring.height - stageBefore.height) <= 0.5,
    `Customize is an overlay, not layout: stage ${shown(stageDuring)} vs before ${shown(stageBefore)}`,
  );
  await host.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });

  for (const [width, height] of [
    [1415, 926],
    [1377, 926],
    [1280, 882],
    [1917, 935],
    [1120, 520],
  ]) {
    await host.setViewportSize({ width, height });
    const bounds = await box(stage);
    assert.ok(
      Math.abs(bounds.width - width) <= 1 && Math.abs(bounds.height - height) <= 1,
      `table fills resized ${width}×${height} viewport: ${shown(bounds)}`,
    );
    assert.ok(
      inside(await box(toolbar), bounds) && inside(await box(dock), bounds),
      'toolbar and dock remain reachable',
    );
  }

  await host.setViewportSize({ width: 390, height: 844 });
  await host.waitForFunction(() => innerWidth === 390);
  const mobileShell = await host.evaluate((): ShellCheck => {
    const box = document.querySelector('.app-shell.table-screen')!.getBoundingClientRect();
    return {
      width: box.width,
      height: box.height,
      scrollHeight: document.documentElement.scrollHeight,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth,
      innerHeight,
    };
  });
  assert.ok(
    mobileShell.scrollWidth <= mobileShell.innerWidth,
    `no page scroll at phone width: scroll ${mobileShell.scrollWidth} vs viewport ${mobileShell.innerWidth}`,
  );
  assert.ok(
    Math.abs(mobileShell.width - mobileShell.innerWidth) <= 1 &&
      Math.abs(mobileShell.height - mobileShell.innerHeight) <= 1,
    `the shell still fills the viewport: shell ${shown(mobileShell)} vs viewport ${mobileShell.innerWidth}x${mobileShell.innerHeight}`,
  );
  assert.equal(await toolbar.isVisible(), true, 'the toolbar remains visible at phone width');
  assert.equal(await dock.isVisible(), true, 'the dock remains visible at phone width');
  const mobileDock = await box(dock);
  assert.ok(
    mobileDock.bottom <= mobileShell.innerHeight + 1,
    `the dock bottom stays inside the viewport: ${shown(mobileDock)} vs viewport ${mobileShell.innerHeight}`,
  );
});

test(
  'a three-player game handles raises, checkdowns, side pots, rebuys, and adaptive layouts',
  { timeout: 60_000 },
  async (t) => {
    const host = await profile(t, '1001', { width: 1180, height: 820 });
    const guest = await profile(t, '1002', mobile);
    const third = await profile(t, '1003', { width: 1024, height: 768 });
    const { invite, tablePath } = await createTable(host);
    const errors: string[] = [];
    const watch = (page: Page, label: string) => {
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(`${label}: ${message.text()}`);
      });
      page.on('pageerror', (error) => errors.push(`${label}: ${error.message}`));
      page.on('response', (response) => {
        if (response.status() >= 500) errors.push(`${label}: HTTP ${response.status()} ${response.url()}`);
      });
    };
    watch(host, 'host');
    await fundHost(host, '500');
    await guest.goto(invite);
    await signIn(guest);
    watch(guest, 'guest');
    // Keep all stacks distinct after any split of the first two pots (30 and 210).
    await buyInAndWaitForSeat(guest, host, 2, 0, 310);
    await third.goto(invite);
    await signIn(third);
    watch(third, 'third');
    await buyInAndWaitForSeat(third, host, 3, 0, 110);
    const pages: Record<string, Page> = { '1001': host, '1002': guest, '1003': third };
    const read = async (page: Page = host) =>
      (await page.request.get(`${stack.origin}/api${tablePath}`)).json() as Promise<Snapshot>;
    const waitUntil = async <T>(
      read: () => Promise<T | null | undefined>,
      label: string,
      timeout = 15_000,
    ): Promise<T> => {
      const start = Date.now();
      for (;;) {
        const value = await read();
        if (value) return value;
        if (Date.now() - start > timeout) assert.fail(`Timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 70));
      }
    };
    const actions = (page: Page) => page.getByRole('group', { name: 'Betting actions' });
    const actor = async () => {
      const state = await waitUntil(async () => {
        const s = await read();
        return s.hand && s.hand.toAct !== null ? s : null;
      }, 'next actor');
      const seat = state.seats[state.hand!.toAct! - 1]!;
      const page = pages[seat.userId];
      const own = await read(page);
      return { state, page, options: own.you.options! };
    };
    const checkOrCall = async (page: Page, options: Snapshot['you']['options']) => {
      assert.ok(options);
      if (options.check) await actions(page).getByRole('button', { name: 'Check', exact: true }).click();
      else await actions(page).getByRole('button', { name: /^Call/ }).click();
    };
    const assertClearBets = async () => {
      const hits = await guest.evaluate(() => {
        const overlap = (a: DOMRect, b: DOMRect) =>
          a.width > 0 &&
          b.width > 0 &&
          a.left < b.right - 1 &&
          a.right > b.left + 1 &&
          a.top < b.bottom - 1 &&
          a.bottom > b.top + 1;
        const targets = [
          ...document.querySelectorAll(
            '.seat:not(.empty), .seat-cards, .seat-notice, .player-controls.betting, .hole-cards, .turn-state, .table-pot, .community-cards, .board-street, .board-pending',
          ),
        ];
        const found: string[] = [];
        for (const bet of document.querySelectorAll('.table-bet-stack'))
          for (const target of targets) {
            if (overlap(bet.getBoundingClientRect(), target.getBoundingClientRect()))
              found.push(`${(bet as HTMLElement).dataset.position}->${target.className}`);
          }
        return found;
      });
      assert.deepEqual(hits, [], 'bet stacks never cover seats, cards, notices, pot, or controls');
    };
    const raiseTo = async (page: Page, options: NonNullable<Snapshot['you']['options']>, desired: number) => {
      const sizing = options.raise!;
      await actions(page)
        .getByRole('button', { name: /^(Raise|Bet)$/ })
        .click();
      const input = page.getByRole('spinbutton', { name: /^(Raise to|Bet) / });
      await input.fill(String(Math.max(sizing.min, Math.min(sizing.max, desired))));
      if (page === guest) {
        await assertClearBets();
        await guest.setViewportSize({ width: 320, height: 640 });
        await assertClearBets();
        await guest.setViewportSize(mobile);
      }
      await page.getByRole('button', { name: /^Confirm (raise|bet)/ }).click();
    };
    const allIn = async (page: Page) => {
      const group = actions(page);
      const direct = group.getByRole('button', { name: /^All-in/ });
      const raise = group.getByRole('button', { name: /^(Raise|Bet)$/ });
      if (await direct.count()) await direct.first().click();
      else if (await raise.count()) {
        await raise.click();
        await page
          .getByRole('form', { name: /^(Raise|Bet) amount$/ })
          .getByRole('button', { name: 'All-in', exact: true })
          .click();
      } else if (await group.getByRole('button', { name: /^Call/ }).count())
        await group.getByRole('button', { name: /^Call/ }).click();
      else await group.getByRole('button', { name: 'Check', exact: true }).click();
    };
    const advance = async () => {
      const deal = button(host, 'Deal now');
      await waitUntil(async () => ((await deal.isVisible()) ? true : null), 'Deal now', 3_000).catch(() => null);
      if (await deal.isVisible()) await deal.click();
    };
    const settle = (page: Page) =>
      page.waitForFunction(() => !document.getAnimations().some(({ id }) => id.startsWith('poker-')));

    await button(host, 'Start game').click();
    await openingHand(host);
    let total = 500 + 310 + 110;
    const totals: number[] = [];

    // Hand 1: checkdown to a three-way showdown.
    await waitUntil(async () => {
      const s = await read();
      return s.hand?.id === 1 ? s : null;
    }, 'hand 1');
    while (true) {
      const state = await read();
      if (!state.hand) break;
      if (state.hand.toAct === null) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        continue;
      }
      const turn = await actor();
      await checkOrCall(turn.page, turn.options);
    }
    const end1 = await waitUntil(async () => {
      const s = await read();
      return s.hand === null && s.last?.id === 1 ? s : null;
    }, 'hand 1 end');
    assert.equal(end1.last!.showdown, true);
    assert.equal(
      end1.seats.reduce((sum, seat) => sum + (seat?.stack ?? 0), 0),
      total,
    );
    await advance();

    // Hand 2: a preflop raising war, then checkdown. Check the felt stack geometry and labels at mobile width.
    await waitUntil(async () => {
      const s = await read();
      return s.hand?.id === 2 ? s : null;
    }, 'hand 2');
    let acted = 0;
    while (true) {
      const state = await read();
      if (!state.hand) break;
      if (state.hand.toAct === null) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        continue;
      }
      const turn = await actor();
      const shouldRaise = acted < 3 && turn.options.raise?.kind === 'raise' && turn.options.raise.min >= 20;
      if (shouldRaise) await raiseTo(turn.page, turn.options, 30);
      else await checkOrCall(turn.page, turn.options);
      acted += 1;
      if (state.hand.street === 'preflop' && acted === 2) {
        assert.ok((await guest.locator('.table-bet-stack').count()) >= 2, 'preflop bets are visible on the felt');
        const labels = await guest.locator('.table-bet-label').allTextContents();
        assert.ok(
          labels.some(
            (label) => /\b(Bet|Called|Raised to|All-in)\b/.test(label) && !/(Raisedto|Called\d|Bet\d)/.test(label),
          ),
          `bet labels space words and amounts: ${labels.join(' | ')}`,
        );
        assert.equal(
          await guest.locator('.seat:has(.table-bet-stack) .seat-notice').count(),
          0,
          'bet seats use one on-felt label instead of a duplicate notice',
        );
        await assertClearBets();
        await guest.screenshot({ path: join(artifacts, 'playthrough-preflop-mobile.png') });
      }
    }
    const end2 = await waitUntil(async () => {
      const s = await read();
      return s.hand === null && s.last?.id === 2 ? s : null;
    }, 'hand 2 end');
    assert.equal(end2.last!.showdown, true);
    assert.equal(
      end2.seats.reduce((sum, seat) => sum + (seat?.stack ?? 0), 0),
      total,
    );
    await advance();

    // Hand 3: all-in with unequal stacks produces a side pot and runs out the board.
    await waitUntil(async () => {
      const s = await read();
      return s.hand?.id === 3 ? s : null;
    }, 'hand 3');
    while (true) {
      const state = await read();
      if (!state.hand) break;
      if (state.hand.toAct === null) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        continue;
      }
      const turn = await actor();
      await allIn(turn.page);
    }
    const end3 = await waitUntil(
      async () => {
        const s = await read();
        return s.hand === null && s.last?.id === 3 ? s : null;
      },
      'hand 3 end',
      20_000,
    );
    assert.equal(end3.last!.showdown, true);
    assert.ok(end3.last!.pots.length > 1, 'unequal all-in stacks create a side pot');
    const [short, middle] = end2.seats.flatMap((seat) => (seat ? [seat.stack] : [])).sort((a, b) => a - b);
    assert.deepEqual(
      end3.last!.pots.map((pot) => pot.amount),
      [3 * short, 2 * (middle - short)],
      'the largest stack gets its uncalled excess back',
    );
    assert.equal(
      end3.seats.reduce((sum, seat) => sum + (seat?.stack ?? 0), 0),
      total,
    );
    totals.push(total);

    // Rebuy every busted seat through the Table master UI, then finish with one more hand.
    await button(host, 'Table master').click();
    await button(host, 'Players').click();
    const busted = end3.seats.flatMap((seat) => (seat && seat.stack === 0 && !seat.hand ? [seat.userId] : []));
    for (const userId of busted) {
      const form = host.getByRole('form', { name: 'Give chips' });
      await form.getByLabel('Player', { exact: true }).selectOption(userId);
      await form.getByLabel('Chips (chip units)', { exact: true }).fill('200');
      await form.getByRole('checkbox', { name: 'I confirm this external chip issuance.' }).check();
      await form.getByRole('button', { name: 'Give chips', exact: true }).click();
      await waitUntil(
        async () => ((await read()).seats.some((seat) => seat?.userId === userId && seat.stack === 200) ? true : null),
        `rebuy ${userId}`,
      );
      total += 200;
    }
    await host.keyboard.press('Escape');
    await advance();
    await waitUntil(async () => {
      const s = await read();
      return s.hand?.id === 4 ? s : null;
    }, 'hand 4');
    while (true) {
      const state = await read();
      if (!state.hand) break;
      if (state.hand.toAct === null) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        continue;
      }
      const turn = await actor();
      await checkOrCall(turn.page, turn.options);
    }
    const end4 = await waitUntil(async () => {
      const s = await read();
      return s.hand === null && s.last?.id === 4 ? s : null;
    }, 'hand 4 end');
    assert.equal(
      end4.seats.reduce((sum, seat) => sum + (seat?.stack ?? 0), 0),
      total,
    );
    assert.deepEqual(totals, [920], 'the side-pot hand conserves every chip');

    // The mobile result stage stays clear of seats and controls, and compacts into a container query at 320px.
    await settle(guest);
    const resultOverlap = () =>
      guest.evaluate(() => {
        const overlap = (a: DOMRect, b: DOMRect) =>
          a.width > 0 &&
          b.width > 0 &&
          a.left < b.right - 1 &&
          a.right > b.left + 1 &&
          a.top < b.bottom - 1 &&
          a.bottom > b.top + 1;
        const targets = [
          ...document.querySelectorAll(
            '.board-result, .community-cards, .showdown-hand, .next-hand, .hand-recap-shell, .board-status',
          ),
        ];
        const found: string[] = [];
        for (const seat of document.querySelectorAll('.seat:not(.empty)'))
          for (const target of targets) {
            if (overlap(seat.getBoundingClientRect(), target.getBoundingClientRect()))
              found.push(`${(seat as HTMLElement).dataset.position}->${target.className}`);
          }
        return found;
      });
    assert.deepEqual(await resultOverlap(), [], 'result stage clears seats at 390px');
    await guest.screenshot({ path: join(artifacts, 'playthrough-result-mobile.png') });
    await guest.setViewportSize({ width: 320, height: 640 });
    await guest.waitForFunction(() => innerWidth === 320);
    await guest.waitForTimeout(120);
    assert.deepEqual(await resultOverlap(), [], 'result stage clears seats at 320px');
    const tray = guest.getByRole('list', { name: 'Shown hands' });
    await tray.getByRole('listitem').first().waitFor();
    if ((await tray.locator('.showdown-hand.winner').count()) === 1) {
      assert.ok(
        await tray.evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
        'all three hands fit without scrolling for a single winner at 320px',
      );
    }
    await guest.screenshot({ path: join(artifacts, 'playthrough-result-mobile320.png') });
    await guest.setViewportSize(mobile);

    await host.getByRole('link', { name: 'Ledger and hand history' }).click();
    await host.getByRole('heading', { name: 'Settlement ledger' }).waitFor();
    for (const id of [1, 2, 3, 4])
      await host
        .locator('summary')
        .filter({ hasText: `Hand ${id} ·` })
        .waitFor();
    assert.deepEqual(errors, [], 'no browser console, page, or server errors during the game');
  },
);

test('History and Lobby honor the default-on Menu clicks setting and master mute', async (t) => {
  const host = await profile(t, '1001', { width: 1180, height: 820 });
  await recordCardMotion(host);
  const { invite, tableUrl } = await createTable(host);
  const history = host.getByRole('link', { name: 'Ledger and hand history', exact: true });
  const lobby = host.getByRole('link', { name: 'Back to your tables', exact: true });
  const back = host.getByRole('link', { name: 'Back to table' });
  const customize = button(host, 'Customize');
  const sounds = button(host, 'Table sounds');
  const menuClicks = host.getByRole('checkbox', { name: 'Menu clicks', exact: true });
  const count = async () => (await cardProbe(host)).audio.length;

  let before = await count();
  await history.click();
  assert.equal(await count(), before + 1);
  await host.keyboard.press('Escape');
  before = await count();
  await lobby.click();
  assert.equal(await count(), before + 1);
  await back.click();

  await host.setViewportSize({ width: 680, height: 480 });
  await customize.click();
  assert.ok(await menuClicks.isChecked(), 'menu clicks start enabled');
  const motion = host.getByRole('checkbox', { name: /^Ambient motion/ });
  assert.ok(await motion.isChecked());
  await menuClicks.scrollIntoViewIfNeeded();
  await host
    .getByRole('dialog', { name: 'Customize table' })
    .screenshot({ path: join(artifacts, 'customize-menu-clicks.png') });

  const peer = await host.context().newPage();
  await peer.goto(tableUrl);
  await button(peer, 'Customize').click();
  await peer.getByRole('checkbox', { name: 'Menu clicks', exact: true, checked: true }).waitFor();
  before = await count();
  await menuClicks.uncheck();
  assert.equal(await count(), before, 'turning menu clicks off is silent');
  assert.ok(await motion.isChecked(), 'the separate motion preference is unchanged');
  await peer.getByRole('checkbox', { name: 'Menu clicks', exact: true, checked: false }).waitFor();
  await peer.close();

  await host.reload();
  await customize.click();
  assert.ok(!(await menuClicks.isChecked()), 'menu clicks stay off after reload');
  await host.keyboard.press('Escape');
  assert.equal(await sounds.getAttribute('aria-pressed'), 'true', 'gameplay sounds remain on');
  before = await count();
  await history.click();
  await host.keyboard.press('Escape');
  await lobby.click();
  assert.equal(await count(), before);
  await back.click();

  await fundHost(host);
  const guest = await profile(t, '1002');
  await approveGuestIn(host, guest, invite, 'Chips', '1000', '0');
  await host.emulateMedia({ reducedMotion: 'reduce' });
  before = await count();
  await button(host, 'Start game').click();
  await openingHand(host);
  await host.waitForFunction((count) => window.cardProbe.audio.length > count, before);
  assert.equal(await count(), before + 1, 'the deal cue still plays with menu clicks off');

  await customize.click();
  before = await count();
  await menuClicks.check();
  assert.equal(await count(), before + 1, 'turning menu clicks on plays a single preview');
  await host.keyboard.press('Escape');
  await sounds.click();
  before = await count();
  await history.click();
  await host.keyboard.press('Escape');
  await lobby.click();
  await host.getByRole('dialog', { name: 'Go to the lobby?' }).getByRole('button', { name: 'Stay at table' }).click();
  assert.equal(await count(), before, 'master mute also silences menu clicks');
});

test('turn time changed during a hand applies from the next turn', async (t) => {
  const host = await profile(t, '1001', { width: 1180, height: 820 });
  const guest = await profile(t, '1002');
  const { invite, tablePath } = await createTable(host);
  await fundHost(host);
  await approveGuestIn(host, guest, invite, 'Chips', '1000', '0');
  await button(host, 'Start game').click();
  const opening = await openingHand(host);
  const read = async (): Promise<Snapshot> =>
    (await (await host.request.get(`${stack.origin}/api${tablePath}`)).json()) as Snapshot;
  await button(host, 'Table master').click();
  await button(host, 'Settings').click();
  const turnTime = host.getByRole('region', { name: 'Turn time' });
  await turnTime.getByLabel('Turn seconds').fill('12');
  await button(host, 'Save turn time').click();
  await turnTime.locator('input[value="12"]').waitFor();
  const saved = await read();
  assert.equal(saved.settings.turnSeconds, 12);
  assert.equal(saved.hand?.deadline, opening.deadline, 'the active turn keeps its original deadline');
  await host.keyboard.press('Escape');
  const pages = [host, guest];
  const first = pages[opening.toAct! - 1];
  const actions = first.getByRole('group', { name: 'Betting actions' });
  await actions.waitFor();
  const call = actions.getByRole('button', { name: /^Call/ });
  if (await call.count()) await call.click();
  else await button(first, 'Check').click();
  const next = await read();
  assert.ok(next.hand, 'the hand continues after the first action');
  const remaining = next.hand.deadline! - next.serverNow;
  assert.ok(remaining > 9000 && remaining <= 12_000, `the next turn uses 12 seconds (saw ${remaining}ms)`);
  assert.notEqual(next.hand.deadline, opening.deadline);
});

test('bet stacks stay visible during a street and sweep into the pot when it ends', async (t) => {
  const host = await profile(t, '1001', { width: 1180, height: 820 });
  const guest = await profile(t, '1002');
  const { invite } = await createTable(host);
  await fundHost(host);
  await approveGuestIn(host, guest, invite, 'Chips', '1000', '0');
  await button(host, 'Start game').click();
  const opening = await openingHand(host);
  await host.waitForFunction(() => {
    const stacks = [...document.querySelectorAll('.table-bet-stack')];
    return stacks.length === 2 && stacks.every((stack) => Number(getComputedStyle(stack).opacity) > 0.9);
  });
  const pages = [host, guest];
  const first = pages[opening.toAct! - 1];
  await first.getByRole('group', { name: 'Betting actions' }).waitFor();
  const call = first.getByRole('button', { name: /^Call/ });
  if (await call.count()) await call.click();
  else await button(first, 'Check').click();
  await host.waitForTimeout(250);
  assert.equal(
    await host.locator('.table-bet-stack').count(),
    2,
    'both stacks remain in front of players after the first action',
  );
  assert.ok(
    await host
      .locator('.table-bet-stack')
      .evaluateAll((nodes) => nodes.every((node) => Number(getComputedStyle(node).opacity) > 0.9)),
    'the stacks stay visible while the street is live',
  );
  const other = pages[opening.toAct === 1 ? 1 : 0];
  const check = other.getByRole('button', { name: 'Check', exact: true });
  const sweep = host.locator('.chip-fly.sweep').first();
  await Promise.all([sweep.waitFor({ state: 'attached' }), check.click()]);
  assert.ok(
    (await host.locator('.chip-fly.sweep .chip-disc').count()) > 0,
    'the ending street visibly sweeps chips toward the pot',
  );
  await host.getByText('Flop · Hand 1', { exact: true }).waitFor();
  await host.screenshot({ path: join(artifacts, 'bet-stack-sweep-desktop.png') });
});
