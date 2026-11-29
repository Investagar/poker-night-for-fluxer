import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../server/app.ts';
import { loadConfig } from '../server/config.ts';
import { openDatabase } from '../server/db.ts';
import { FakeFluxer } from './fake-fluxer.ts';
import { env } from './helpers.ts';

test('liveness stays up while startup verifies guild membership and readiness is cached', async (t) => {
  const fake = new FakeFluxer();
  fake.botMember = false;
  fake.gateway = 'not-a-url';
  await fake.start();
  t.after(() => fake.stop());
  const config = loadConfig(env(fake.origin, ':memory:', { FLUXER_BOT_COMMANDS: 'true' }));
  const db = openDatabase(config.databasePath);
  const { app, fluxer, bot } = await buildApp({ config, db, logger: false });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const probe = async (status: 200 | 503) => {
    const health = await app.inject('/healthz');
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { status: 'ok' });
    const ready = await app.inject('/readyz');
    assert.equal(ready.statusCode, status);
    assert.equal(ready.headers['cache-control'], 'no-store');
    assert.deepEqual(ready.json(), { status: status === 200 ? 'ready' : 'not-ready' });
  };

  await probe(503);
  assert.equal(fake.botMemberLookups, 0);
  await assert.rejects(() => fluxer.discover(), /community or member was not found/);
  await probe(503);
  assert.equal(fake.botMemberLookups, 1);
  assert.equal((await app.inject('/auth/login')).statusCode, 503);

  fake.botMember = true;
  await fluxer.discover();
  bot.start();
  await probe(200);
  assert.equal((await app.inject('/auth/login')).statusCode, 302);

  await fake.stop();
  await probe(200);
  assert.equal(fake.botMemberLookups, 2);
});
