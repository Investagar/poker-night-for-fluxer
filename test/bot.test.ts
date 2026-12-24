import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHANNEL_ID, GUILD_ID } from './fake-fluxer.ts';
import { callback, configureTable, cookieValue, harness, ORIGIN, request, signIn } from './helpers.ts';
import type { LedgerView } from '../server/protocol.ts';

const settings = { FLUXER_BOT_COMMANDS: 'true', FLUXER_CHANNEL_ID: CHANNEL_ID };

function message(id: number, user: string, content: string, channel = CHANNEL_ID) {
  return { id: String(id), guild_id: GUILD_ID, channel_id: channel, content, type: 0, author: { id: user } };
}

test('!pokernight creates one owned room and sends management and invite links only by DM', async (t) => {
  let h = await harness({ env: settings });
  t.after(() => h.close());
  const create = message(40001, '1001', '!pokernight', '301');
  for (const ignored of [
    { ...create, guild_id: '999' },
    { ...create, guild_id: undefined },
    { ...create, webhook_id: '600' },
    { ...create, author: { id: '1001', bot: true } },
    { ...create, content: '!pokernight unexpected' },
    message(40002, '2002', '!pokernight'),
  ])
    await h.bot.receive(ignored);
  assert.equal(h.fake.messages.length, 0);

  await h.bot.receive(create);
  const dm = h.fake.directMessages.get('1001');
  assert.ok(dm);
  assert.deepEqual(
    h.fake.messages.map((m) => m.channelId),
    [dm],
  );
  const text = h.fake.messages[0].content;
  const links = /\/tables\/([\w-]{22})\/manage\n[^\n]+\/join\/([\w-]{22})#([\w-]{43})$/.exec(text);
  assert.ok(links);
  const [, tableId, joinedTable, token] = links;
  assert.equal(tableId, joinedTable);
  assert.ok(text.includes(`${ORIGIN}/tables/${tableId}/manage`));
  const [host, guest] = await Promise.all(['1001', '1002'].map((id) => signIn(h, id)));
  const path = `/api/tables/${tableId}`;
  assert.equal((await request(h, 'GET', path, host)).json().hostId, '1001');
  assert.equal((await request(h, 'GET', path, guest)).statusCode, 404, 'the management link is not a seat credential');
  const requested = (await request(h, 'POST', `${path}/join`, guest, { token })).json();
  assert.equal(requested.status, 'waiting', 'redeeming the link only files a request');
  const watching = (await request(h, 'GET', path, guest)).json();
  assert.equal(watching.you.spectating, true, 'a redeemed invite opens only the spectator view');
  assert.equal(watching.you.seat, 0);
  configureTable(h, tableId);
  const approved = h.play.command('1001', tableId, 'approve-guest-1', {
    type: 'buyin',
    userId: '1002',
    amountMinor: 0,
    currency: 'USD',
    chips: 1000,
    requestId: requested.requestId,
  });
  assert.ok(approved.ok, approved.ok ? '' : `${approved.code}: ${approved.error}`);
  assert.equal((await request(h, 'GET', path, guest)).json().seats[1].userId, '1002');
  assert.equal(h.fake.messages.length, 1, 'new requests are surfaced on the table, not sent as another DM link');

  // Only the original room DM carries links.
  const roomDms = () => h.fake.messages.filter((entry) => /\/join\/[\w-]{22}#[\w-]{43}/.test(entry.content)).length;
  h = await h.restart();
  await h.bot.receive(create);
  assert.equal(roomDms(), 1, 'Gateway replay after restart does not DM a second room');
  assert.equal(
    h.fake.messages.filter((entry) => entry.channelId === '301').length,
    0,
    'no link or invite is posted in the community channel',
  );
  assert.deepEqual(
    (await request(h, 'GET', '/api/tables', host)).json().tables.map((table: { id: string }) => table.id),
    [tableId],
  );

  h.fake.blockedDirectMessages.add('1002');
  await h.bot.receive(message(40003, '1002', '!pokernight', '301'));
  const refusal = h.fake.messages.filter((entry) => entry.channelId === '301');
  assert.equal(refusal.length, 1);
  assert.doesNotMatch(refusal[0].content, /\/join\/|\/manage|https?:/);
  assert.equal(
    (await request(h, 'GET', '/api/tables', guest)).json().tables.length,
    1,
    'refused DMs do not create an extra room',
  );
});

test('!pokerleaderboard replays stay unchanged while new commands include ledger corrections', async (t) => {
  let h = await harness({ env: settings });
  t.after(() => h.close());
  const host = await signIn(h, '1001');
  const { tableId } = (await request(h, 'POST', '/api/tables', host)).json();
  configureTable(h, tableId);
  assert.ok(
    h.play.command('1001', tableId, 'fund-before-replay', {
      type: 'buyin',
      userId: '1001',
      amountMinor: 2000,
      currency: 'USD',
      chips: 1000,
    }).ok,
  );
  assert.ok(
    h.play.command('1001', tableId, 'cashout-before-replay', {
      type: 'cashout',
      userId: '1001',
      amountMinor: 1500,
      currency: 'USD',
      chips: 1000,
    }).ok,
  );

  await h.bot.receive(message(40201, '1001', '!pokerleaderboard opt-in'));
  const command = message(40202, '1001', '!pokerleaderboard');
  await h.bot.receive(command);
  const original = h.fake.messages.find((entry) => entry.nonce === `${command.id}-0`);
  assert.match(original?.content ?? '', /Player 1[^\n]*In 2000, Out 1500, Net -500/);

  h = await h.restart();
  const journal = (await request(h, 'GET', `/api/history/${tableId}`, host)).json<LedgerView>();
  const entryId = journal.entries.find((entry) => entry.kind === 'cash-out')!.id;
  assert.ok(
    h.play.command('1001', tableId, 'correct-cashout-after-replay', {
      type: 'correct-ledger',
      entryId,
      amountMinor: 1800,
      chips: 0,
      reason: 'Cash-out amount corrected',
    }).ok,
  );
  const attempts: string[] = [];
  h.fake.onPost = ({ nonce }) => attempts.push(nonce);
  await h.bot.receive(command);
  assert.deepEqual(attempts, [], 'a completed command must not even attempt another POST');

  const updatedCommand = message(40203, '1001', '!pokerleaderboard');
  await Promise.all([h.bot.receive(updatedCommand), h.bot.receive(updatedCommand)]);
  assert.deepEqual(attempts, [`${updatedCommand.id}-0`]);
  assert.match(h.fake.messages.at(-1)!.content, /Player 1[^\n]*In 2000, Out 1800, Net -200/);

  const interrupted = message(40204, '1001', '!pokerleaderboard');
  h.fake.failMessages = 1;
  await assert.rejects(h.bot.receive(interrupted), { code: 'fluxer-unavailable' });
  await h.bot.receive(message(40205, '1001', '!pokerleaderboard opt-out'));
  h = await h.restart();
  attempts.length = 0;
  await h.bot.receive(interrupted);
  await h.bot.receive(updatedCommand);
  assert.deepEqual(attempts, [], 'a replay must not republish withdrawn totals');
  await h.bot.receive(message(40206, '1001', '!pokerleaderboard'));
  assert.match(h.fake.messages.at(-1)!.content, /Nobody is sharing/);
});

test('a chat membership refusal revokes web sessions', async (t) => {
  const h = await harness({ env: settings });
  t.after(() => h.close());
  const cookie = await signIn(h, '1001');
  h.fake.users.get('1001')!.member = false;
  try {
    await h.bot.receive(message(40301, '1001', '!pokerleaderboard opt-in'));
    assert.equal((await request(h, 'GET', '/api/session', cookie)).statusCode, 401);
  } finally {
    h.fake.users.get('1001')!.member = true;
  }
});

test('a late membership success cannot undo a removal during sign-in', { timeout: 5000 }, async (t) => {
  const h = await harness({ env: settings });
  t.after(() => h.close());
  const member = h.fluxer.member.bind(h.fluxer);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(h.fluxer, 'member', async (id: string) => {
    const result = await member(id);
    started.resolve();
    await release.promise;
    return result;
  });
  const login = Promise.resolve((await callback(h, '1001')).response());
  await started.promise;
  h.fake.users.get('1001')!.member = false;
  try {
    await h.bot.receive(message(40302, '1001', '!pokerleaderboard'));
    release.resolve();
    const result = await login;
    assert.equal(result.headers.location, '/?auth=not-member');
    assert.equal(cookieValue(result.headers['set-cookie'], h.auth.cookie), undefined);
    assert.equal(h.auth.freshMember('1001'), undefined);
  } finally {
    release.resolve();
    h.fake.users.get('1001')!.member = true;
  }
  assert.equal((await request(h, 'GET', '/api/session', await signIn(h, '1001'))).statusCode, 200);
});

test('a failed command can retry after using the last token without admitting new commands', async (t) => {
  const h = await harness({ env: settings });
  t.after(() => h.close());
  for (let id = 41001; id < 41005; id++) await h.bot.receive(message(id, '1001', '!pokerleaderboard'));
  const command = message(41005, '1001', '!pokerleaderboard');
  h.fake.failMessages = 1;
  await assert.rejects(h.bot.receive(command), { code: 'fluxer-unavailable' });
  h.clock.now += 1000;
  await h.bot.receive(command);
  await h.bot.receive(message(41006, '1001', '!pokerleaderboard'));
  assert.deepEqual(
    h.fake.messages.map((post) => post.nonce),
    ['41001', '41002', '41003', '41004', '41005'],
  );
});

test('a persistent failure cannot prevent the next command from being processed', async (t) => {
  const h = await harness({ env: settings });
  t.after(() => h.close());
  const failed = message(42001, '1001', '!pokerleaderboard');
  h.fake.failMessages = 3;
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(h.bot.receive(failed), { code: 'fluxer-unavailable' });
  }
  await h.bot.receive(failed);
  await h.bot.receive(message(42002, '1001', '!pokerleaderboard'));
  assert.deepEqual(
    h.fake.messages.map((post) => post.nonce),
    ['42002'],
  );
});

test('!pokerleaderboard ranks corrected cash totals only for consenting players in the private channel', async (t) => {
  const h = await harness({ env: settings });
  t.after(() => h.close());
  const [host, guest, other] = await Promise.all(['1001', '1002', '1003'].map((id) => signIn(h, id)));
  const { tableId, invite } = (await request(h, 'POST', '/api/tables', host)).json();
  configureTable(h, tableId);
  for (const userId of ['1001', '1002', '1003']) {
    const cookie = userId === '1001' ? host : userId === '1002' ? guest : other;
    const entered = (await request(h, 'POST', `/api/tables/${tableId}/join`, cookie, { token: invite })).json();
    assert.ok(
      h.play.command('1001', tableId, `fund-${userId}`, {
        type: 'buyin',
        userId,
        amountMinor: 2000,
        currency: 'USD',
        chips: 1000,
        ...(entered.status === 'seated' ? {} : { requestId: entered.requestId }),
      }).ok,
    );
    const amountMinor = userId === '1001' ? 1600 : userId === '1002' ? 2400 : 4000;
    assert.ok(
      h.play.command('1001', tableId, `cashout-${userId}`, {
        type: 'cashout',
        userId,
        amountMinor,
        currency: 'USD',
        chips: 1000,
      }).ok,
    );
  }
  const journal = (await request(h, 'GET', `/api/history/${tableId}`, guest)).json<LedgerView>();
  const entryId = journal.entries.find((entry) => entry.kind === 'buy-in')!.id;
  assert.ok(
    h.play.command('1001', tableId, 'correct-guest-buyin', {
      type: 'correct-ledger',
      entryId,
      amountMinor: 1700,
      chips: 1000,
      reason: 'Amount typed wrong',
    }).ok,
  );

  await h.bot.receive(message(40101, '1001', '!pokerleaderboard opt-in'));
  await h.bot.receive(message(40102, '1002', '!pokerleaderboard opt-in'));
  await h.bot.receive(message(40103, '1001', '!pokerleaderboard', '301'));
  const posted = () => h.fake.messages.filter((entry) => entry.channelId === CHANNEL_ID);
  assert.equal(posted().length, 2, 'a different channel must never receive a ranking');
  assert.equal(h.fake.messages.filter((entry) => entry.channelId === '301').length, 0);
  await h.bot.receive(message(40104, '1001', '!pokerleaderboard'));
  const ranking = posted().at(-1)!;
  assert.equal(ranking.channelId, CHANNEL_ID);
  assert.match(ranking.content, /USD/);
  assert.match(ranking.content, /Player 2[^\n]*1[,.]?700[^\n]*2[,.]?400[^\n]*700/);
  assert.match(ranking.content, /Player 1[^\n]*2[,.]?000[^\n]*1[,.]?600[^\n]*-400/);
  assert.ok(ranking.content.indexOf('Player 2') < ranking.content.indexOf('Player 1'));
  assert.doesNotMatch(ranking.content, /Player 3|Amount typed wrong/);
  for (let n = 0; n < 4; n += 1) await h.bot.receive(message(40102, '1002', '!pokerleaderboard opt-in'));
  // The guest has spent their reply budget, but withdrawal must still take effect.
  await h.bot.receive(message(40105, '1002', '!pokerleaderboard opt-out'));
  await h.bot.receive(message(40102, '1002', '!pokerleaderboard opt-in')); // Replay older than the opt-out.
  await h.bot.receive(message(40106, '1001', '!pokerleaderboard'));
  assert.doesNotMatch(posted().at(-1)!.content, /Player [23]/);
});
