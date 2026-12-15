'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateTrendSignal, confirmedSwings } = require('../swing-signals');

function candles({ now, interval, count, trend, spread = 0.2 }) {
  const pattern = [0, 3, 1, 4];
  const boundary = Math.floor(now / interval) * interval;
  const lastStart = boundary - interval;
  return Array.from({ length: count }, (_, index) => {
    const cycle = Math.floor(index / pattern.length);
    const drift = cycle * 0.4 * (trend === 'UP' ? 1 : -1);
    const center = (trend === 'UP' ? 100 : 120) + drift + pattern[index % pattern.length];
    const start = lastStart - (count - index - 1) * interval;
    return {
      t: start,
      T: start + interval - 1,
      o: String(center),
      h: String(center + spread),
      l: String(center - spread),
      c: String(center),
    };
  });
}

function makeSignal(trend) {
  const now = 2_000_000_000_000;
  const five = candles({ now, interval: 300_000, count: 30, trend });
  const fifteen = candles({ now, interval: 900_000, count: 60, trend });
  const beforeRejection = calculateTrendSignal(five, fifteen, now);
  assert.equal(beforeRejection.ready, true);
  if (trend === 'UP') {
    five.at(-1).l = String(beforeRejection.fiveMinute.swingLow.price - 0.1);
  } else {
    const confirmedHighs = confirmedSwings(
      five.map((row) => ({
        high: Number(row.h),
        low: Number(row.l),
        end: Number(row.T),
      })),
    ).highs;
    const priorResistance = confirmedHighs.at(-2);
    five.at(-1).h = String(priorResistance.price + 0.1);
  }
  return calculateTrendSignal(five, fifteen, now);
}

test('higher 15m swing highs and lows plus 5m support rejection signal long', () => {
  const signal = makeSignal('UP');
  assert.equal(signal.ready, true);
  assert.equal(signal.trend, 'UP');
  assert.equal(signal.direction, 'LONG');
  assert.equal(signal.status, 'LONG_REJECTION');
  assert.equal(signal.longRejection, true);
  assert.ok(signal.fiveMinute.swingLow.price < signal.fiveMinute.close);
  assert.ok(signal.fiveMinute.swingHigh.price > signal.fiveMinute.close);
  assert.equal(signal.fiveMinute.swingConfirmBars, 2);
});

test('lower 15m swing highs and lows plus 5m resistance rejection signal short', () => {
  const signal = makeSignal('DOWN');
  assert.equal(signal.ready, true);
  assert.equal(signal.trend, 'DOWN');
  assert.equal(signal.direction, 'SHORT');
  assert.equal(signal.status, 'SHORT_REJECTION');
  assert.equal(signal.shortRejection, true);
  assert.ok(signal.fiveMinute.swingHigh.price > signal.fiveMinute.close);
  assert.ok(signal.fiveMinute.swingLow.price < signal.fiveMinute.close);
});

test('a touch without a wick-through-and-close-back is not an entry', () => {
  const now = 2_000_000_000_000;
  const five = candles({ now, interval: 300_000, count: 30, trend: 'UP' });
  const fifteen = candles({ now, interval: 900_000, count: 60, trend: 'UP' });
  const base = calculateTrendSignal(five, fifteen, now);
  five.at(-1).l = String(base.fiveMinute.swingLow.price + 0.01);
  const noSweep = calculateTrendSignal(five, fifteen, now);
  assert.equal(noSweep.trend, 'UP');
  assert.equal(noSweep.longRejection, false);
  assert.equal(noSweep.direction, null);
});

test('15m trend and entry use the same completed 15m rejection candle', () => {
  const now = 2_000_000_000_000;
  const fifteen = candles({ now, interval: 900_000, count: 60, trend: 'UP' });
  const options = { entryTimeframe: '15m', trendTimeframe: '15m' };
  const beforeRejection = calculateTrendSignal(fifteen, fifteen, now, options);
  assert.equal(beforeRejection.ready, true);
  fifteen.at(-1).l = String(beforeRejection.entryCandle.swingLow.price - 0.1);

  const signal = calculateTrendSignal(fifteen, fifteen, now, options);
  assert.equal(signal.trend, 'UP');
  assert.equal(signal.direction, 'LONG');
  assert.equal(signal.entryTimeframe, '15m');
  assert.equal(signal.entryCandle.timeframe, '15m');
  assert.equal(signal.signalAt, Number(fifteen.at(-1).T));
  assert.ok(signal.entryCandle.atr > 0);
  assert.equal(signal.fiveMinute, undefined);
});

test('a pivot is confirmed only after two candles form on its right', () => {
  const rows = [10, 12, 11, 13, 12, 15, 13, 14, 12, 16].map((value, index) => ({
    high: value + 0.2,
    low: value - 0.2,
    end: index,
  }));
  const { highs } = confirmedSwings(rows, 2);
  assert.deepEqual(highs.map((pivot) => pivot.index), [5]);
});
