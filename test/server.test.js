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

test('dashboard shows opposite-side entries, settlement-only exits, and mobile layout', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /BTC 5-minute opposite-side dip recovery/);
  assert.match(html, /Independent dip triggers/);
  assert.match(html, /First entry win rate/);
  assert.match(html, /Second entry win rate/);
  assert.match(html, /Signal-side ask reaches \$0.70 or higher/);
  assert.match(html, /No entry in first 30 seconds/);
  assert.match(html, /300 shares per qualifying signal, once per signal side/);
  assert.match(html, /At most one trigger per signal side/);
  assert.match(html, /no price ceiling/);
  assert.match(html, /No stop loss/);
  assert.match(html, /official settlement/);
  assert.match(html, /dipLadder/);
  assert.match(html, /archived separately/);
  assert.match(html, /api\/state/);
  assert.match(html, /viewport/);
  assert.doesNotMatch(html, /order signing|connect wallet|live trading/i);
});

test('unknown dashboard paths still return 404', async (t) => {
  const server = startServer({ snapshot: () => ({}) }, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/not-a-route`);
  assert.equal(response.status, 404);
});
