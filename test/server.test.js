'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const startServer = require('../server');

test('state endpoint returns the current paper strategy without caching', async (t) => {
  const expected = {
    mode: 'PAPER ONLY',
    strategy: { id: 'polymarket-btc-5m-limit-70-tp-99-flat-200-v1' },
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
    snapshot: () => ({ mode: 'PAPER ONLY', status: 'running', now: 123 }),
  }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, mode: 'PAPER ONLY', status: 'running', now: 123,
  });
});

test('health endpoint reports a waiting strategy as unhealthy', async (t) => {
  const server = startServer({
    snapshot: () => ({ mode: 'PAPER ONLY', status: 'waiting', now: 123 }),
  }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/healthz`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false, mode: 'PAPER ONLY', status: 'waiting', now: 123,
  });
});

test('dashboard shows WebSocket tick triggers, marketable fills, and responsive layout', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /BTC 5-minute last-trade drop bot/);
  assert.match(html, /WebSocket tick monitoring/);
  assert.match(html, /time-based size/);
  assert.match(html, /renderCurve/);
  assert.match(html, /Wait 30 seconds, then evaluate every CLOB last-trade WebSocket tick/);
  assert.match(html, /no more than one second apart/);
  assert.match(html, /prior tick must be at least \$0\.60/);
  assert.match(html, /require a drop of at least \$0\.10/);
  assert.match(html, /current price of at least \$0\.35/);
  assert.match(html, /remove the \$0\.35 floor/);
  assert.match(html, /increase the required drop by \$0\.02 every 20 seconds/);
  assert.match(html, /300 shares from 1:00–2:00/);
  assert.match(html, /visible asks at their actual prices/);
  assert.match(html, /market taker fees/i);
  assert.match(html, /Current-window entries/);
  assert.match(html, /Recent trades/);
  assert.match(html, /position record\(s\)/);
  assert.match(html, /PAPER ONLY/);
  assert.match(html, /api\/state/);
  assert.match(html, /viewport-fit=cover/);
  assert.doesNotMatch(html, /rearm|resting limit|recorded at exactly \$0\.30/i);
  assert.doesNotMatch(html, /Main strategy|Opposite strategy|round recovery target|anti-martingale/i);
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
