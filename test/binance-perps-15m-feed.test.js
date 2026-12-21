'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BinancePerps15mFeed = require('../binance-perps-15m-feed');
const { normalizeFrame } = require('../binance-perps-15m-feed');

const now = 1_800_000_000_000;

function response(body, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
  };
}

function row(start, closeAt, close = 100) {
  return [start, String(close - 0.2), String(close + 0.5), String(close - 0.5),
    String(close), '123.4', closeAt, '12340', 45, '61.7', '6170', '0'];
}

function completedCandles(count = 12) {
  const lastStart = Math.floor(now / BinancePerps15mFeed.TIMEFRAME_MS) * BinancePerps15mFeed.TIMEFRAME_MS
    - BinancePerps15mFeed.TIMEFRAME_MS;
  return Array.from({ length: count }, (_, index) => {
    const start = lastStart - (count - index - 1) * BinancePerps15mFeed.TIMEFRAME_MS;
    return row(start, start + BinancePerps15mFeed.TIMEFRAME_MS - 1, 100 + index / 10);
  });
}

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.handlers = new Map();
    this.closed = false;
    FakeSocket.latest = this;
  }

  addEventListener(name, callback) {
    this.handlers.set(name, callback);
  }

  emit(name, payload = {}) {
    this.handlers.get(name)?.(payload);
  }

  close() {
    this.closed = true;
    this.emit('close');
  }
}

test('Binance mapping seeds completed 15-minute history and falls back only for unlisted assets', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('exchangeInfo')) {
      return response({ symbols: [
        { baseAsset: 'BTC', quoteAsset: 'USDT', symbol: 'BTCUSDT', status: 'TRADING', isSpotTradingAllowed: true },
        { baseAsset: 'ETH', quoteAsset: 'USDT', symbol: 'ETHUSDT', status: 'TRADING', isSpotTradingAllowed: true },
        { baseAsset: 'NOTREAL', quoteAsset: 'USDT', symbol: 'NOTREALUSDT', status: 'BREAK', isSpotTradingAllowed: true },
      ] });
    }
    const symbol = new URL(url).searchParams.get('symbol');
    assert.equal(new URL(url).searchParams.get('interval'), '15m');
    return response(completedCandles(12));
  };
  const feed = new BinancePerps15mFeed({ fetchImpl, WebSocketImpl: null, now: () => now });
  const result = await feed.prepare([
    { id: 1, baseAsset: 'BTC', eligible: true },
    { id: 2, baseAsset: 'ETH', eligible: true },
    { id: 3, baseAsset: 'NOTREAL', eligible: true },
  ]);
  assert.equal(result.mappedPairCount, 2);
  assert.deepEqual(result.symbols, ['BTCUSDT', 'ETHUSDT']);
  assert.equal(result.mappings.get('1').type, 'BINANCE_SPOT_15M');
  assert.equal(result.mappings.get('1').status, 'READY');
  assert.equal(result.candlesByInstrument.get('1').length, 12);
  assert.equal(result.candlesByInstrument.get('1').at(-1).source, 'BINANCE_SPOT_15M');
  assert.equal(result.mappings.get('3').type, 'POLYMARKET_MARK');
  assert.equal(result.mappings.get('3').status, 'FALLBACK_NO_BINANCE_PAIR');
  feed.stop();
});

test('Binance history loader excludes the currently open candle', async () => {
  const openStart = Math.floor(now / BinancePerps15mFeed.TIMEFRAME_MS)
    * BinancePerps15mFeed.TIMEFRAME_MS;
  const feed = new BinancePerps15mFeed({
    fetchImpl: async () => response([
      ...completedCandles(2),
      row(openStart, openStart + BinancePerps15mFeed.TIMEFRAME_MS - 1, 104),
    ]),
    WebSocketImpl: null,
    now: () => now,
  });
  const candles = await feed.fetchHistory('BTCUSDT');
  assert.equal(candles.length, 2);
  assert.ok(candles.every((candle) => candle.closeAt < now));
});

test('combined Binance WebSocket emits only newly completed 15-minute klines', async () => {
  const feed = new BinancePerps15mFeed({ WebSocketImpl: FakeSocket, now: () => now });
  const received = [];
  feed.start({ symbols: ['BTCUSDT'], onClosedCandle: (event) => received.push(event) });
  const socket = FakeSocket.latest;
  assert.match(socket.url, /^wss:\/\/data-stream\.binance\.vision\/stream\?streams=btcusdt@kline_15m$/);
  socket.emit('open');
  const start = now - BinancePerps15mFeed.TIMEFRAME_MS;
  const message = {
    stream: 'btcusdt@kline_15m',
    data: {
      E: now,
      k: {
        s: 'BTCUSDT', i: '15m', t: start, T: start + BinancePerps15mFeed.TIMEFRAME_MS - 1,
        o: '100', h: '101', l: '99', c: '100.5', v: '50', x: true,
      },
    },
  };
  feed.handleMessage(JSON.stringify(message));
  feed.handleMessage(JSON.stringify(message));
  assert.equal(received.length, 1);
  assert.equal(received[0].candle.complete, true);
  assert.equal(received[0].candle.source, 'BINANCE_SPOT_15M');
  assert.equal(feed.snapshot().status, 'CONNECTED');
  feed.stop();
});

test('partial candle updates refresh the Binance price without creating a signal candle', () => {
  const feed = new BinancePerps15mFeed({ WebSocketImpl: FakeSocket, now: () => now });
  const received = [];
  feed.start({ symbols: ['BTCUSDT'], onClosedCandle: (event) => received.push(event) });
  feed.handleMessage(JSON.stringify({
    stream: 'btcusdt@kline_15m',
    data: {
      E: now,
      k: {
        s: 'BTCUSDT', i: '15m', t: now, T: now + BinancePerps15mFeed.TIMEFRAME_MS - 1,
        o: '100', h: '101', l: '99', c: '100.7', v: '10', x: false,
      },
    },
  }));
  assert.equal(received.length, 0);
  assert.equal(feed.snapshot().lastPrices.BTCUSDT, 100.7);
  assert.equal(feed.snapshot().currentCandles.BTCUSDT.complete, false);
  feed.stop();
});

test('WebSocket frame normalization supports event, Buffer, and typed-array payloads', async () => {
  const expected = '{"e":"kline"}';
  assert.equal(normalizeFrame({ type: 'message', data: expected }), expected);
  assert.equal(normalizeFrame({ type: 'message', data: Buffer.from(expected) }), expected);
  assert.equal(normalizeFrame(new TextEncoder().encode(expected)), expected);
  assert.equal(await normalizeFrame({ type: 'message', data: new Blob([expected]) }), expected);
});
