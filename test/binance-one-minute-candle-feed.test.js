'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BinanceOneMinuteCandleFeed } = require('../src/binance-one-minute-candle-feed');

test('one-minute stream stores only confirmed closes as tradable candles and exposes forming candle', () => {
  const now = 1_800_000_060_000;
  const feed = new BinanceOneMinuteCandleFeed({ WebSocketImpl: null, now: () => now });
  const message = (minuteStart, open, close, isClosed) => JSON.stringify({
    e: 'kline',
    s: 'BTCUSDT',
    k: {
      i: '1m',
      x: isClosed,
      t: minuteStart,
      T: minuteStart + 59_999,
      o: String(open),
      h: String(Math.max(open, close)),
      l: String(Math.min(open, close)),
      c: String(close),
    },
  });

  feed.handleMessage(message(now - 60_000, 100, 99, false));
  assert.equal(feed.candles.length, 0);
  assert.equal(feed.currentCandle.status, 'FORMING');
  feed.handleMessage(message(now - 60_000, 100, 99, true));
  assert.equal(feed.candles.length, 1);
  assert.equal(feed.candles[0].color, 'RED');
  assert.equal(feed.currentCandle, null);
});

test('dashboard candle list includes all five 1m candles with close, forming and waiting states', () => {
  const start = 1_800_000_000_000;
  const now = start + 150_000;
  const feed = new BinanceOneMinuteCandleFeed({ WebSocketImpl: null, now: () => now });
  feed.mergeClosedCandle({
    start, open: 100, high: 101, low: 99, close: 99, source: 'TEST',
  });
  feed.mergeClosedCandle({
    start: start + 60_000, open: 99, high: 100, low: 98, close: 100, source: 'TEST',
  });
  feed.currentCandle = {
    start: start + 120_000, end: start + 180_000,
    open: 100, high: 102, low: 100, close: 102, status: 'FORMING',
  };
  const candles = feed.candlesForWindow(start, now);
  assert.equal(candles.length, 5);
  assert.deepEqual(candles.map(candle => candle.status), [
    'CLOSED', 'CLOSED', 'FORMING', 'WAITING', 'WAITING',
  ]);
  assert.deepEqual(candles.map(candle => candle.color), ['RED', 'GREEN', 'GREEN', null, null]);
});
