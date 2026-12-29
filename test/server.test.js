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
      strategy: { id: 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1', signalSource: 'Binance BTCUSDT 10-second candles' },
      marketFeed: { status: 'CONNECTED' },
      feed: { status: 'READY' },
      supertrend: { currentTrend: 'UP' },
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
    strategyId: 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1',
    feedStatus: 'CONNECTED',
    binanceStatus: 'READY',
    signalTimeframe: 'Binance BTCUSDT 10-second candles',
    currentTrend: 'UP',
    liveOrderSubmission: false,
  });
});

test('health endpoint treats normal paper warm-up as healthy', async (t) => {
  const server = startServer({
    snapshot: () => ({
      mode: 'PAPER ONLY',
      status: 'waiting',
      now: 123,
      strategy: { id: 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1', signalSource: 'Binance BTCUSDT 10-second candles' },
      marketFeed: { status: 'WAITING' },
      feed: { status: 'WARMING' },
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
    strategyId: 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1',
    feedStatus: 'WAITING',
    binanceStatus: 'WARMING',
    signalTimeframe: 'Binance BTCUSDT 10-second candles',
    liveOrderSubmission: false,
  });
});

test('dashboard shows the BTC Supertrend paper strategy and mobile layout', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /BTC 5-minute Supertrend/);
  assert.match(html, /Every fresh flip can add a position/);
  assert.match(html, /Active signal/);
  assert.match(html, /No intra-window sales/);
  assert.match(html, /Carried/);
  assert.match(html, /10-second candles/);
  assert.match(html, /Entry price filter/);
  assert.match(html, /300 shares per fresh flip; cash cost varies with fill prices and fees/);
  assert.match(html, /Hold to official settlement/);
  assert.match(html, /Open until settlement/);
  assert.match(html, /archived separately/);
  assert.match(html, /api\/state/);
  assert.match(html, /viewport/);
  assert.match(html, /setInterval\(refresh, 1000\)/);
  assert.doesNotMatch(html, /order signing|connect wallet|live trading/i);
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
