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

test('dashboard shows the new limit-entry rules, current state, and equity chart', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /BTC 5-minute bot/);
  assert.match(html, /Closed equity/);
  assert.match(html, /renderCurve/);
  assert.match(html, /resting \$0\.70 entry/i);
  assert.match(html, /visible ask reaches \$0\.69 or lower/i);
  assert.match(html, /monitoring both best asks until one side reaches \$0\.70 or the window ends/i);
  assert.match(html, /\$5,000 demo/);
  assert.match(html, /200 \/ 400 \/ 800 shares/);
  assert.match(html, /−\$300[^<]*400/);
  assert.match(html, /−\$700[^<]*800 maximum/);
  assert.match(html, /round recovery target/i);
  assert.match(html, /800 shares/);
  assert.match(html, /Floating P&amp;L does not trigger a tier/);
  assert.doesNotMatch(html, /Flat 200 shares|fixed 200 shares|anti-martingale|3×|9×/i);
  assert.match(html, /Longest loss streak/);
  assert.match(html, /lossStreakMeta/);
  assert.match(html, /take-profit/);
  assert.match(html, /PAPER ONLY/);
  assert.match(html, /api\/state/);
  assert.match(html, /viewport-fit=cover/);
  assert.doesNotMatch(html, /fixed \$250|50× cross margin|rolling-range|double reversal/i);
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
