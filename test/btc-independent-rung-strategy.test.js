'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RUNGS, SIDES, STRATEGY, rungKey } = require('../src/btc-independent-rung-strategy');

test('strategy defines three-rung entries with a first-trigger side lock', () => {
  assert.deepEqual(SIDES, ['UP', 'DOWN']);
  assert.deepEqual(RUNGS.map(rung => [rung.threshold, rung.shares]), [
    [0.40, 100],
    [0.30, 100],
    [0.20, 100],
  ]);
  assert.match(STRATEGY.sideLockRule, /first observed side/i);
  assert.match(STRATEGY.startupRule, /next full window/i);
  assert.equal(STRATEGY.maxBuysPerWindow, 6);
  assert.equal(STRATEGY.maxSharesPerWindow, 600);
  assert.equal(STRATEGY.entryWindowSeconds, 180);
  assert.equal(rungKey('UP', '40c'), 'UP:40c');
  assert.equal(rungKey('DOWN', '40c'), 'DOWN:40c');
  assert.equal(STRATEGY.liveTradingEnabled, false);
});
