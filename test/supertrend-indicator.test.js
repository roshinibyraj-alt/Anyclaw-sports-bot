'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BinanceTenSecondCandleFeed = require('../binance-10s-candle-feed');
const { calculateSupertrend } = require('../supertrend-indicator');

function secondBars() {
  const rows = [];
  for (let index = 0; index < 30; index += 1) {
    const startAt = index * 1000;
    const price = 100 + index * 0.1;
    rows.push({
      startAt,
      endAt: startAt + 1000,
      open: price,
      high: price + 0.1,
      low: price - 0.1,
      close: price + 0.02,
      volume: 1,
    });
  }
  return rows;
}

test('10-second aggregation requires all ten contiguous Binance one-second candles', () => {
  const rows = secondBars();
  rows.splice(3, 1);
  const aggregate = BinanceTenSecondCandleFeed.aggregateClosedCandles(rows);
  assert.deepEqual(aggregate.map((candle) => candle.startAt), [10_000, 20_000]);
  assert.equal(aggregate[0].endAt, 20_000);
  assert.equal(aggregate[0].open, 101);
  assert.equal(aggregate[0].close, 101.92);
  assert.equal(aggregate[0].volume, 10);
});

test('Supertrend computes a stable trend and emits markers only when direction changes', () => {
  const candles = [];
  let close = 100;
  for (let index = 0; index < 12; index += 1) {
    candles.push({
      startAt: index * 10_000,
      endAt: (index + 1) * 10_000,
      open: close,
      high: close + 0.4,
      low: close - 0.4,
      close,
    });
  }
  for (let index = 0; index < 8; index += 1) {
    const open = close;
    close += 2;
    candles.push({
      startAt: (candles.length) * 10_000,
      endAt: (candles.length + 1) * 10_000,
      open,
      high: close + 0.3,
      low: open - 0.3,
      close,
    });
  }
  for (let index = 0; index < 12; index += 1) {
    const open = close;
    close -= 2;
    candles.push({
      startAt: candles.length * 10_000,
      endAt: (candles.length + 1) * 10_000,
      open,
      high: open + 0.3,
      low: close - 0.3,
      close,
    });
  }
  const result = calculateSupertrend(candles, 10, 3);
  const markers = result.filter((candle) => candle.marker);
  assert.ok(markers.some((candle) => candle.marker === 'BUY' && candle.trend === 'UP'));
  assert.ok(markers.some((candle) => candle.marker === 'SELL' && candle.trend === 'DOWN'));
  assert.ok(result.every((candle, index) => !candle.marker || index > 0));
  assert.equal(result.at(-1).trend, 'DOWN');
});
