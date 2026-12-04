import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import type { Browser, Page } from 'playwright-core';
import type { EntryStatus, LedgerView, Snapshot } from '../server/protocol.ts';
import { activate, artifacts, buyInAndWaitForSeat, launch, player, signIn, Stack } from './support.ts';

let stack: Stack;
let browser: Browser;
const mobile = { width: 390, height: 844 };
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

before(async () => {
  stack = new Stack();
  await stack.start();
  browser = await launch();
});
after(async () => {
  await browser?.close();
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
  await button(host, 'Invite').click();
  const invite = await host.getByLabel('Invite link').inputValue();
  await host.getByRole('dialog', { name: 'Invite players' }).getByRole('button', { name: 'Done' }).click();
  return { invite, tablePath: new URL(host.url()).pathname, tableUrl: host.url() };
}

async function fundHost(host: Page, chips?: string) {
  await button(host, 'Table master').click();
  if (chips !== undefined) await host.getByRole('form', { name: 'Give chips' }).getByLabel('Chips (chip units)').fill(chips);
  await host.getByRole('checkbox', { name: 'I confirm this external chip issuance.' }).check();
  await button(host, 'Give chips').click();
  await host.getByText(/Ready to play/).waitFor();
  await host.keyboard.press('Escape');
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
  await button(host, 'Table master').click();
  await host.getByRole('list', { name: 'Pending entry requests' }).getByText(/Player 2 · ready to enter/).waitFor();
  await button(host, 'Close table').click();
  await guest.getByRole('heading', { name: 'This table has closed' }).waitFor();
  assert.deepEqual(await (await guest.request.get(statusUrl)).json() as EntryStatus, { status: 'closed' });
  const snapshot = await (await host.request.get(`${stack.origin}/api${tablePath}`)).json() as Snapshot;
  assert.equal(snapshot.closed, true);
  assert.deepEqual(snapshot.entryRequests, []);
  await guest.reload();
  await guest.getByRole('heading', { name: 'This table has closed' }).waitFor();
  await activate(guest, guest.getByRole('link', { name: 'Back to your tables' }));
  await guest.getByRole('heading', { name: 'Your tables' }).waitFor();

  await newcomer.goto(stack.origin);
  await signIn(newcomer);
  assert.deepEqual(await (await newcomer.request.get(statusUrl)).json(), { status: 'none' }, 'closing a private table does not disclose it to other members');
});

test('History retries its initial load and both cursors without hiding the last good page', async (t) => {
  const host = await profile(t, '1001');
  const { tablePath } = await createTable(host);
  await fundHost(host, '1000000000');
  await host.getByRole('img', { name: '1,000,000,000 chips: 10,000,000 black' }).waitFor();
  const historyPath = tablePath.replace('/tables/', '/history/');
  const attempts: string[] = [];
  await host.route((url) => url.pathname === `/api${historyPath}`, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const key = query.toString();
    const failed = !attempts.includes(key);
    attempts.push(key);
    if (failed) return route.fulfill({ status: 503, json: { error: 'History is temporarily unavailable.' } });
    const response = await route.fetch();
    const data = await response.json() as LedgerView;
    // Expose both controls without requiring 26 journal entries and completed hands.
    if (!query.has('before')) data.next = data.entries[0].id;
    if (!query.has('beforeHand')) data.nextHand = 1;
    await route.fulfill({ response, json: data });
  });
  await host.goto(`${stack.origin}${historyPath}`);
  const error = host.getByRole('alert').filter({ hasText: 'History is temporarily unavailable.' });
  const receipt = host.getByText('Buy-in · 0 USD minor units', { exact: true });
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

test('chip values are public before funding, sign-out is guarded during a hand, and net results are ordered', async (t) => {
  const host = await profile(t, '1001', { width: 1280, height: 900 });
  const guest = await profile(t, '1002');
  const third = await profile(t, '1003');
  const { invite, tablePath, tableUrl } = await createTable(host);
  const key = host.getByRole('region', { name: 'Chip values' });
  await key.getByText('red: 5', { exact: true }).waitFor();
  assert.equal(await host.getByRole('list', { name: 'Seats' }).getByRole('img').count(), 0);
  await button(host, 'Table master').click();
  await host.getByLabel('Chip value for red chips').fill('250');
  await button(host, 'Save settings').click();
  await host.keyboard.press('Escape');
  await key.getByText('red: 250', { exact: true }).waitFor();
  await fundHost(host, '875');
  await host.getByRole('img', { name: '875 chips: 3 red, 1 black, 1 green' }).waitFor();
  for (const [page, seat] of [[guest, 2], [third, 3]] as const) {
    await page.goto(invite);
    await signIn(page);
    await buyInAndWaitForSeat(page, host, seat);
  }
  await host.getByLabel('Initial dealer').selectOption('3');
  await button(host, 'Start game').click();
  await button(third, 'Raise').waitFor();
  await host.locator('.board-pot').getByRole('img', { name: '15 chips: 1 blue, 5 white' }).waitFor();
  await guest.getByText('Bet 5', { exact: true }).getByRole('img', { name: '5 chips: 5 white' }).waitFor();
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

  await button(third, 'Raise').click();
  await third.getByRole('spinbutton', { name: 'Raise to' }).fill('1000');
  await button(third, 'Confirm raise').click();
  await button(host, 'Call 870 (all-in)').click();
  await button(guest, 'Call 990 (all-in)').click();
  await host.getByText('Hand 1 details', { exact: true }).click();
  await host.getByRole('table', { name: 'Result pots and winners' }).getByRole('rowheader', { name: 'Side pot 1' }).waitFor();
  const snapshot = await (await host.request.get(`${stack.origin}/api${tablePath}`)).json() as Snapshot;
  assert.deepEqual(snapshot.last?.pots.map((pot) => pot.amount), [2625, 250]);
  const net = host.getByRole('table', { name: 'Net chip change per seat for this hand' });
  await net.getByRole('columnheader', { name: 'Player', exact: true }).waitFor();
  assert.deepEqual(await net.getByRole('rowheader').allTextContents(), ['Seat 1: Player 1', 'Seat 2: Player 2', 'Seat 3: Player 3']);
  await button(guest, 'Sign out').click();
  await guest.getByRole('heading', { name: 'Sign in to play' }).waitFor();
});

test('a forced all-in has one explicit action at mobile width', async (t) => {
  for (const scenario of [
    { stack: 8, actions: ['Fold', 'Call 3 (all-in)'], move: 'Call 3 (all-in)', pot: 16 },
    { stack: 15, actions: ['Fold', 'Call 5', 'All-in to 15'], move: 'All-in to 15', call: 'Call 5', pot: 30 },
    { stack: 18, actions: ['Fold', 'Check', 'All-in 8'], move: 'All-in 8', call: 'Call 8', pot: 36 },
  ]) {
    const host = await profile(t, '1004', { width: 320, height: 640 });
    const guest = await profile(t, '1005');
    const { invite, tablePath } = await createTable(host);
    await fundHost(host, String(scenario.stack));
    await guest.goto(invite);
    await signIn(guest);
    await buyInAndWaitForSeat(guest, host);
    await host.getByLabel('Initial dealer').selectOption('1');
    await button(host, 'Start game').click();
    await button(host, 'Table master').click();
    await button(host, 'Stop after hand').click();
    await host.getByText(/Dealing will stop after this hand/).waitFor();
    await host.keyboard.press('Escape');
    if (scenario.stack === 18) {
      await activate(host, button(host, 'Call 5'));
      await activate(guest, button(guest, 'Check'));
      await guest.getByText('Flop · Hand 1', { exact: true }).waitFor();
      await activate(guest, button(guest, 'Check'));
    }
    const actions = host.getByRole('group', { name: 'Betting actions' });
    await actions.getByRole('button', { name: scenario.move, exact: true }).waitFor();
    assert.deepEqual(await actions.getByRole('button').allTextContents(), scenario.actions);
    assert.ok(await host.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await host.screenshot({ path: join(artifacts, `forced-all-in-${scenario.stack}-mobile.png`) });
    await activate(host, button(host, scenario.move));
    if (scenario.call) await activate(guest, button(guest, scenario.call));
    await host.getByText('Hand 1 details', { exact: true }).waitFor();
    const snapshot = await (await host.request.get(`${stack.origin}/api${tablePath}`)).json() as Snapshot;
    assert.deepEqual(snapshot.last?.pots.map((pot) => pot.amount), [scenario.pot]);
    await host.context().close();
    await guest.context().close();
  }
});
