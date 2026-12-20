'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const CoinbaseMinuteFeed = require('../coinbase-minute-feed');
const { BtcVolatilityValueBot } = require('../btc-last-trade-drop-bot');

test('paper strategy defaults to USD-aligned Coinbase spot and candle sources', () => {
  const bot = new BtcVolatilityValueBot({ now: () => 1_800_000_120_000 });
  const snapshot = bot.snapshot();

  assert.ok(bot.spotFeed instanceof CoinbaseMinuteFeed);
  assert.equal(snapshot.btcModelData.source, 'Coinbase BTC-USD ticker WebSocket');
  assert.equal(snapshot.btcModelData.candleSource, 'Coinbase BTC-USD REST candles');
  assert.match(snapshot.strategy.entryRule, /Chainlink opening reference in BTC\/USD/);
  assert.match(snapshot.strategy.entryRule, /Coinbase BTC-USD/);
});

test('Coinbase history seeds only completed BTC-USD one-minute candles', async () => {
  const now = 1_800_000_120_000;
  const rows = [
    [1_800_000_120, '102', '104', '103', '103.5', '7'],
    [1_800_000_060, '100', '103', '101', '102', '6'],
    [1_800_000_000, '99', '102', '100', '101', '5'],
  ];
  const feed = new CoinbaseMinuteFeed({
    now: () => now,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      assert.match(parsed.pathname, /products\/BTC-USD\/candles$/);
      assert.equal(parsed.searchParams.get('granularity'), '60');
      return { ok: true, json: async () => rows };
    },
  });

  await feed.refreshHistory();

  const snapshot = feed.snapshot();
  assert.equal(snapshot.historyStatus, 'READY');
  assert.equal(snapshot.closedCandles.length, 2);
  assert.equal(snapshot.closedCandles[0].start, 1_800_000_000_000);
  assert.equal(snapshot.closedCandles[1].close, 102);
  assert.equal(snapshot.closedCandles[0].source, 'COINBASE_BTC_USD_1M_REST');
  assert.equal(snapshot.price, null);
  assert.match(CoinbaseMinuteFeed.STREAM_URL, /ws-feed\.exchange\.coinbase\.com$/);
});

test('Coinbase ticker WebSocket subscribes to BTC-USD and updates fresh spot only from that product', async () => {
  const now = 1_800_000_120_000;
  const sent = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      queueMicrotask(() => this.listeners.open?.());
    }

    addEventListener(type, listener) {
      this.listeners[type] = listener;
    }

    send(value) {
      sent.push(JSON.parse(value));
    }

    close() {}
  }
  const feed = new CoinbaseMinuteFeed({
    now: () => now,
    WebSocketImpl: FakeWebSocket,
  });
  feed.stopped = false;
  feed.connect();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sent[0].type, 'subscribe');
  assert.deepEqual(sent[0].product_ids, ['BTC-USD']);
  feed.handleMessage(JSON.stringify({
    type: 'ticker',
    product_id: 'BTC-USD',
    price: '46500.25',
    time: new Date(now - 100).toISOString(),
  }));
  feed.handleMessage(JSON.stringify({
    type: 'ticker',
    product_id: 'BTC-USDT',
    price: '1',
    time: new Date(now).toISOString(),
  }));

  const snapshot = feed.snapshot();
  assert.equal(snapshot.price, 46500.25);
  assert.equal(snapshot.status, 'CONNECTED');
  assert.equal(snapshot.messageAgeMs, 0);
  feed.stop();
});

test('Coinbase feed rejects invalid, stale, and out-of-order ticker updates', () => {
  const now = 1_800_000_120_000;
  const feed = new CoinbaseMinuteFeed({ now: () => now });
  const event = (price, time) => JSON.stringify({
    type: 'ticker',
    product_id: 'BTC-USD',
    price,
    time: new Date(time).toISOString(),
  });

  feed.handleMessage(event('0', now));
  feed.handleMessage(event('46500', now - 31_000));
  feed.handleMessage(event('46510', now - 100));
  feed.handleMessage(event('46505', now - 200));

  assert.equal(feed.price, 46510);
  assert.equal(feed.tickAt, now - 100);
  assert.equal(feed.lastMessageAt, now);
});
