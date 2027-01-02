'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const startServer = require('../server');

test('state endpoint returns the current paper strategy without caching', async (t) => {
  const expected = {
    mode: 'PAPER ONLY',
    strategy: { id: 'polymarket-perps-15m-exhaustion-paper-v1' },
    status: 'running',
  };
  const server = startServer({ snapshot: () => expected }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/state`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('health endpoint reports a running paper service without secrets', async (t) => {
  const server = startServer({
    snapshot: () => ({
      mode: 'PAPER ONLY',
      status: 'running',
      now: 123,
      strategy: { id: 'anyclaw-btc5m-dip-recovery-opposite-immediate-no-stop-paper-v6', signalSource: 'Polymarket CLOB UP/DOWN best asks' },
      marketFeed: { status: 'CONNECTED' },
      priceSource: 'POLYMARKET_CLOB',
    }),
  }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    mode: 'PAPER ONLY',
    status: 'running',
    now: 123,
      strategyId: 'anyclaw-btc5m-dip-recovery-opposite-immediate-no-stop-paper-v6',
    feedStatus: 'CONNECTED',
    priceSource: 'POLYMARKET_CLOB',
    liveOrderSubmission: false,
  });
});

test('health endpoint treats normal paper warm-up as healthy', async (t) => {
  const server = startServer({
    snapshot: () => ({
      mode: 'PAPER ONLY',
      status: 'waiting',
      now: 123,
      strategy: { id: 'anyclaw-btc5m-dip-recovery-opposite-immediate-no-stop-paper-v6', signalSource: 'Polymarket CLOB UP/DOWN best asks' },
      marketFeed: { status: 'WAITING' },
    }),
  }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    mode: 'PAPER ONLY',
    status: 'waiting',
    now: 123,
    strategyId: 'anyclaw-btc5m-dip-recovery-opposite-immediate-no-stop-paper-v6',
    feedStatus: 'WAITING',
    priceSource: 'Polymarket CLOB UP/DOWN best asks',
    liveOrderSubmission: false,
  });
});

test('dashboard is mobile-first and states the 10-second opposite-side rules', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  for (const text of [/BTC 5-minute/, /PAPER ONLY/, /UP signal buys DOWN/,
    /DOWN signal buys UP/, /best ask is \$0\.25-\$0\.45/, /one trigger per signal side per 10-second block/,
    /each ten-second block remains eligible until the next block/,
    /both opposite-side purchases may occur/i, /signal that enters the band later in its block can still trigger/,
    /entries stop at 2:00/, /settle at official result/, /no price-based take-profit/,
    /taker fees are charged separately/i,
    /UP \/ DOWN by window/, /Current window/, /Previous window/, /accumulated shares/,
    /Average entry uses filled share cost and excludes fees/,
    /Per-side order size/, /Entry cutoff/, /10-second block/, /Entry orders/, /Open positions/,
    /Paper cash/, /Marked equity/, /Unpriced positions/,
    /Recent trades/, /Window marked P&amp;L/,
    /viewport/, /api\/state/]) assert.match(html, text);
  assert.doesNotMatch(html, /Combined target|Losses to recover|rearm after targets|take-profit price/);
  assert.doesNotThrow(() => new (require('node:vm').Script)(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
