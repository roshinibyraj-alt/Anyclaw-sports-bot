'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MODEL,
  averageTrueRange,
  evaluateExhaustion,
  relativeStrengthIndex,
} = require('../perps-exhaustion-model');

function reversalCandles(direction) {
  const closes = direction === 'LONG'
    ? [100, 100.5, 100, 99, 98, 97, 96, 95, 95.5]
    : [100, 99.5, 100, 101, 102, 103, 104, 105, 104.5];
  return closes.map((close, index) => {
    const open = index === 8
      ? (direction === 'LONG' ? 95.8 : 104.2)
      : closes[index - 1] ?? close;
    const low = direction === 'LONG' && index === 8 ? 94.7 : Math.min(open, close) - 0.15;
    const high = direction === 'SHORT' && index === 8 ? 105.3 : Math.max(open, close) + 0.15;
    return {
      start: index * MODEL.timeframeMs,
      end: (index + 1) * MODEL.timeframeMs,
      open,
      high,
      low,
      close,
    };
  });
}

test('the exhaustion model waits for enough completed 15-minute candles', () => {
  const result = evaluateExhaustion(reversalCandles('LONG').slice(0, 8));
  assert.equal(result.status, 'WARMING_UP');
  assert.equal(result.requiredCandles, 9);
});

test('a falling flush with lower-wick rejection can score a long exhaustion signal', () => {
  const result = evaluateExhaustion(reversalCandles('LONG'), {
    openInterestChangePct: -0.7,
    fundingRate: -0.00012,
  });
  assert.equal(result.status, 'SIGNAL');
  assert.equal(result.signal, 'LONG');
  assert.ok(result.score >= MODEL.minimumScore);
  assert.equal(result.features.LONG.directionalFlush, true);
  assert.equal(result.features.LONG.lowerWickRejection, true);
});

test('a rising flush with upper-wick rejection can score a short exhaustion signal', () => {
  const result = evaluateExhaustion(reversalCandles('SHORT'), {
    openInterestChangePct: -0.6,
    fundingRate: 0.00012,
  });
  assert.equal(result.status, 'SIGNAL');
  assert.equal(result.signal, 'SHORT');
  assert.ok(result.score >= MODEL.minimumScore);
  assert.equal(result.features.SHORT.directionalFlush, true);
  assert.equal(result.features.SHORT.upperWickRejection, true);
});

test('ATR and RSI reject malformed candle data', () => {
  assert.equal(averageTrueRange([{ high: 1, low: 2, close: 1 }], 1), null);
  assert.equal(relativeStrengthIndex([{ close: 1 }], 1), null);
});
