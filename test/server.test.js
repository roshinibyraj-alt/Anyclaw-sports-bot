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

test('dashboard shows the 15-minute indicator, independent shadows, and responsive mobile layout', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /BTC 15-minute indicator/);
  assert.match(html, /Delayed-entry shadow accounts/);
  assert.match(html, /renderCurve/);
  assert.match(html, /Chainlink opening reference/);
  assert.match(html, /Current-window signal attempts/);
  assert.match(html, /Recent settled trades/);
  assert.match(html, /Independent ledgers/);
  assert.match(html, /Binance BTCUSDT is not Chainlink settlement data|BTCUSDT spot proxy/);
  assert.match(html, /PAPER ONLY/);
  assert.match(html, /api\/state/);
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /setInterval\(load,1000\)/);
  assert.doesNotMatch(html, /resting limit|Main strategy|Opposite strategy|round recovery target/i);
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
