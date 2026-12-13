'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateStages, patternForPriorColor } = require('../src/btc-one-minute-pattern-strategy');

function candle(minute, color, status = 'CLOSED') {
  const open = 100;
  return {
    minute,
    status,
    open,
    close: color === 'GREEN' ? 101 : color === 'RED' ? 99 : 100,
    color,
  };
}

test('green previous 5m candle maps the red/red/green stages to additive UP buys', () => {
  const pattern = patternForPriorColor('GREEN');
  assert.equal(pattern.side, 'UP');
  assert.deepEqual(pattern.stages.map(stage => stage.expectedColors), [
    ['RED'], ['RED', 'RED'], ['RED', 'RED', 'GREEN'],
  ]);
  const result = evaluateStages('GREEN', [
    candle(1, 'RED'), candle(2, 'RED'), candle(3, 'GREEN'),
    candle(4, 'RED', 'FORMING'), candle(5, null, 'WAITING'),
  ]);
  assert.deepEqual(result.stages.map(stage => stage.matches), [true, true, true]);
  assert.deepEqual(result.stages.map(stage => stage.shares), [100, 100, 300]);
});

test('red previous 5m candle maps the exact opposite stages to additive DOWN buys', () => {
  const pattern = patternForPriorColor('RED');
  assert.equal(pattern.side, 'DOWN');
  assert.deepEqual(pattern.stages.map(stage => stage.expectedColors), [
    ['GREEN'], ['GREEN', 'GREEN'], ['GREEN', 'GREEN', 'RED'],
  ]);
  const result = evaluateStages('RED', [
    candle(1, 'GREEN'), candle(2, 'GREEN'), candle(3, 'RED'),
  ]);
  assert.deepEqual(result.stages.map(stage => stage.matches), [true, true, true]);
});

test('minute dojis inherit the previous effective candle color', () => {
  const result = evaluateStages('GREEN', [
    candle(1, 'RED'), candle(2, 'DOJI'), candle(3, 'GREEN'),
  ]);
  assert.deepEqual(result.minutes.map(item => item.effectiveColor), ['RED', 'RED', 'GREEN']);
  assert.deepEqual(result.stages.map(stage => stage.matches), [true, true, true]);
});

test('minute 1 doji inherits the previous 5m candle and cannot create a red UP signal', () => {
  const result = evaluateStages('GREEN', [
    candle(1, 'DOJI'), candle(2, 'RED'), candle(3, 'GREEN'),
  ]);
  assert.deepEqual(result.minutes.map(item => item.effectiveColor), ['GREEN', 'RED', 'GREEN']);
  assert.deepEqual(result.stages.map(stage => stage.matches), [false, false, false]);
});

test('unclosed minute candles cannot trigger a stage', () => {
  const result = evaluateStages('GREEN', [
    candle(1, 'RED', 'FORMING'), candle(2, 'RED', 'WAITING'),
  ]);
  assert.deepEqual(result.stages.map(stage => stage.ready), [false, false, false]);
});
