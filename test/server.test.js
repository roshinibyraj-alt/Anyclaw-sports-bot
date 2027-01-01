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

test('dashboard is mobile-first and states the reversed-side entry rules', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  for (const text of [/BTC 5-minute/, /PAPER ONLY/, /immediately market-buy the opposite outcome for 1:15/,
    /opposite the higher best-ask side every 15s/,
    /At 1:15, stop watching untriggered rungs/,
    /500 shares/, /purchase-side best ask is below \$0\.80/, /stop entries at 2:30/, /settle at official result/,
    /no price-based take-profit/, /\$0\.40 \/ \$0\.30 \/ \$0\.20 \/ \$0\.10/,
    /market buys pay the applicable taker fee/i,
    /Base rung size/, /Entry cutoff/, /Strategy switch/, /Entry orders/, /Open positions/,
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
