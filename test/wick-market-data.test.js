'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const marketData = require('../wick-market-data');

test('Binance candle loader requests the five-minute window and filters unfinished candles', async () => {
  const start = 1_800_000_000_000;
  const rows = Array.from({ length: 6 }, (_, index) => {
    const openTime = start - (6 - index) * 300000;
    return [openTime, '100', '102', '99', '101', '250', openTime + 299999];
  });
  rows[5] = [start, '101', '103', '100', '102', '300', start + 299999];
  const originalFetch = global.fetch;
  let requestedUrl;
  global.fetch = async url => {
    requestedUrl = new URL(url);
    return { ok: true, json: async () => rows };
  };
  try {
    const candles = await marketData.getBinanceCandles('BTC', start, 5);
    assert.equal(requestedUrl.hostname, 'data-api.binance.vision');
    assert.equal(requestedUrl.searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(requestedUrl.searchParams.get('interval'), '5m');
    assert.equal(requestedUrl.searchParams.get('endTime'), String(start - 1));
    assert.equal(candles.length, 5);
    assert.ok(candles.every(candle => candle.closeTime < start));
  } finally {
    global.fetch = originalFetch;
  }
});

test('Binance candle loader rejects unsupported assets', async () => {
  await assert.rejects(marketData.getBinanceCandles('SOL', 1_800_000_000_000, 5), /Unsupported candle asset/);
});

test('Gamma market loader supports all four requested assets and maps UP/DOWN tokens', async () => {
  const start = 1_800_000_000_000;
  const originalFetch = global.fetch;
  let requestedSlug = null;
  global.fetch = async url => {
    requestedSlug = new URL(url).searchParams.get('slug');
    return {
      ok: true,
      json: async () => [{
        id: 'market-id',
        question: 'Asset Up or Down',
        outcomes: '["Up","Down"]',
        clobTokenIds: '["up-token","down-token"]',
      }],
    };
  };
  try {
    for (const asset of ['BTC', 'ETH', 'SOL', 'DOGE']) {
      const market = await marketData.getAssetMarket(asset, start, 300_000);
      assert.equal(requestedSlug, `${asset.toLowerCase()}-updown-5m-${Math.floor(start / 1000)}`);
      assert.equal(market.asset, asset);
      assert.deepEqual(market.tokens, { UP: 'up-token', DOWN: 'down-token' });
    }
  } finally {
    global.fetch = originalFetch;
  }
});

test('Gamma market loader falls back to the official event endpoint after a markets 429', async () => {
  const start = 1_800_000_000_000;
  const slug = `btc-updown-5m-${Math.floor(start / 1000)}`;
  const originalFetch = global.fetch;
  const requestedUrls = [];
  global.fetch = async url => {
    const parsed = new URL(url);
    requestedUrls.push(parsed);
    if (parsed.pathname === '/markets') {
      return {
        ok: false,
        status: 429,
        headers: { get: () => '3' },
      };
    }
    return {
      ok: true,
      json: async () => [{
        slug,
        markets: [{
          id: 'event-market',
          slug,
          question: 'Bitcoin Up or Down',
          outcomes: '["Up","Down"]',
          clobTokenIds: '["event-up","event-down"]',
        }],
      }],
    };
  };
  try {
    const market = await marketData.getBtcMarket(start, 300_000);
    assert.equal(requestedUrls.length, 2);
    assert.equal(requestedUrls[0].pathname, '/markets');
    assert.equal(requestedUrls[1].pathname, '/events');
    assert.equal(requestedUrls[1].searchParams.get('slug'), slug);
    assert.equal(market.id, 'event-market');
    assert.deepEqual(market.tokens, { UP: 'event-up', DOWN: 'event-down' });
  } finally {
    global.fetch = originalFetch;
  }
});

test('Chainlink opening-reference lookup requests the exact BTC five-minute window', async () => {
  const start = 1_800_000_000_000;
  const now = start + 20_000;
  const originalFetch = global.fetch;
  let requestedUrl;
  global.fetch = async (url) => {
    requestedUrl = new URL(url);
    return {
      ok: true,
      json: async () => ({ openPrice: '65000.25', timestamp: now }),
    };
  };
  try {
    const reference = await marketData.getBtcPriceToBeat({
      start,
      end: start + 300_000,
      raw: {
        description: 'Bitcoin market resolves using Chainlink BTC/USD 60-second TWAP.',
        resolutionSource: 'https://data.chain.link/streams/btc-usd-60s',
      },
    }, now);
    assert.equal(requestedUrl.origin, 'https://polymarket.com');
    assert.equal(requestedUrl.pathname, '/api/crypto/crypto-price');
    assert.equal(requestedUrl.searchParams.get('symbol'), 'BTC');
    assert.equal(requestedUrl.searchParams.get('eventStartTime'), new Date(start).toISOString());
    assert.equal(requestedUrl.searchParams.get('endDate'), new Date(start + 300_000).toISOString());
    assert.equal(requestedUrl.searchParams.get('variant'), 'fiveminute');
    assert.equal(reference.price, 65000.25);
    assert.equal(reference.referenceTimestamp, start);
    assert.equal(reference.source, 'POLYMARKET_CHAINLINK_OPEN_REFERENCE');
  } finally {
    global.fetch = originalFetch;
  }
});

test('Chainlink opening-reference lookup requests the exact BTC fifteen-minute window', async () => {
  const start = 1_800_000_000_000;
  const now = start + 30_000;
  const originalFetch = global.fetch;
  let requestedUrl;
  global.fetch = async (url) => {
    requestedUrl = new URL(url);
    return {
      ok: true,
      json: async () => ({ openPrice: '65000.75', timestamp: now }),
    };
  };
  try {
    const reference = await marketData.getBtcPriceToBeat({
      start,
      end: start + 900_000,
      raw: {
        description: 'Bitcoin market resolves using Chainlink BTC/USD 60-second TWAP.',
        resolutionSource: 'https://data.chain.link/streams/btc-usd-60s',
      },
    }, now);
    assert.equal(requestedUrl.searchParams.get('eventStartTime'), new Date(start).toISOString());
    assert.equal(requestedUrl.searchParams.get('endDate'), new Date(start + 900_000).toISOString());
    assert.equal(requestedUrl.searchParams.get('variant'), 'fifteenminute');
    assert.equal(reference.price, 65000.75);
    assert.equal(reference.referenceTimestamp, start);
    assert.equal(reference.source, 'POLYMARKET_CHAINLINK_OPEN_REFERENCE');
  } finally {
    global.fetch = originalFetch;
  }
});

test('Chainlink reference lookup rejects non-TWAP rules and stale data', async () => {
  const start = 1_800_000_000_000;
  const now = start + 50_000;
  const market = {
    start,
    end: start + 300_000,
    raw: {
      description: 'Bitcoin price market.',
      resolutionSource: 'https://example.invalid/spot',
    },
  };
  await assert.rejects(marketData.getBtcPriceToBeat(market, now), /Chainlink 60-second TWAP/);

  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ openPrice: '65000', timestamp: now - 61_000 }),
  });
  try {
    market.raw.description = 'Chainlink BTC/USD time weighted average price.';
    market.raw.resolutionSource = 'https://data.chain.link/streams/btc-usd-60s';
    await assert.rejects(marketData.getBtcPriceToBeat(market, now), /Missing or stale/);
  } finally {
    global.fetch = originalFetch;
  }
});
