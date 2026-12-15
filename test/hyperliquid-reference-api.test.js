'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HyperliquidReferenceApi } = require('../hyperliquid-reference-api');

test('Hyperliquid candle requests support bounded 5m and 15m closed-history windows', async () => {
  const requests = [];
  const api = new HyperliquidReferenceApi({
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return { ok: true, status: 200, text: async () => '[]' };
    },
  });
  const now = 1_800_000_000_000;
  await api.candles('BTC', '5m', now, 30);
  await api.candles('BTC', '15m', now, 55);
  assert.deepEqual(requests.map((item) => item.req.interval), ['5m', '15m']);
  assert.equal(requests[0].req.startTime, now - 30 * 5 * 60 * 1000);
  assert.equal(requests[1].req.startTime, now - 55 * 15 * 60 * 1000);
  assert.equal(requests[0].req.endTime, now);
  assert.equal(requests[1].req.endTime, now);
});

test('Hyperliquid candle API rejects unsupported trend intervals', async () => {
  const api = new HyperliquidReferenceApi({ fetchImpl: async () => { throw new Error('unexpected request'); } });
  assert.throws(() => api.candles('BTC', '1m', 1_800_000_000_000),
    /Unsupported Hyperliquid candle interval/);
});
