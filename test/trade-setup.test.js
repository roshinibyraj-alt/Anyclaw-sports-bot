'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTradeSetup } = require('../trade-setup');

function confirmedRow(direction = 'LONG') {
  const isLong = direction === 'LONG';
  return {
    instrumentId: 7,
    symbol: 'BTC-USD',
    direction,
    trend: isLong ? 'UP' : 'DOWN',
    ready: true,
    eligible: true,
    rejectionConfirmed: true,
    signalAt: 10_000,
    reason: 'Aligned structure and confirmed rejection.',
    targetPrice: isLong ? 104 : 96,
    rejectionWickPrice: isLong ? 98.8 : 101.2,
    polymarketMark: 100,
    polymarketMarkAt: 10_000,
    entryCandle: { timeframe: '15m', atr: 2 },
  };
}

test('long setup uses the current 0.1 ATR wick stop and reports fee-aware estimates', () => {
  const setup = buildTradeSetup(confirmedRow('LONG'), {
    notional: 625,
    feeRate: 0.0005,
    leverage: 5,
    now: 10_000,
  });
  assert.equal(setup.status, 'READY');
  assert.equal(setup.direction, 'LONG');
  assert.equal(setup.entryReference, 100);
  assert.ok(Math.abs(setup.stopPrice - 98.6) < 1e-9);
  assert.equal(setup.targetPrice, 104);
  assert.ok(setup.estimatedRiskUsd > 0);
  assert.ok(setup.estimatedRewardUsd > 0);
  assert.ok(setup.riskRewardMultiple > 1);
  assert.match(setup.confidenceLabel, /not a win probability/);
  assert.match(setup.costNote, /funding and slippage are not included/);
});

test('short setup mirrors stop and target geometry', () => {
  const setup = buildTradeSetup(confirmedRow('SHORT'), {
    notional: 625,
    feeRate: 0.0005,
    leverage: 5,
    now: 10_000,
  });
  assert.equal(setup.status, 'READY');
  assert.equal(setup.direction, 'SHORT');
  assert.ok(Math.abs(setup.stopPrice - 101.4) < 1e-9);
  assert.equal(setup.targetPrice, 96);
});

test('waiting and already-open rows never become new-entry recommendations', () => {
  const waiting = buildTradeSetup({
    ...confirmedRow('LONG'),
    eligible: false,
    rejectionConfirmed: false,
    reason: 'Waiting for a 15m rejection.',
  }, { now: 10_000 });
  assert.equal(waiting.status, 'WAITING');
  assert.equal(waiting.direction, 'LONG');
  assert.equal(waiting.stopPrice, null);
  assert.match(waiting.reason, /Stop and risk\/reward are not finalized/);

  const open = buildTradeSetup(confirmedRow('LONG'), {
    hasOpenPosition: true,
    openPositionDirection: 'LONG',
    now: 10_000,
  });
  assert.equal(open.status, 'POSITION_OPEN');
  assert.match(open.reason, /already open/);
});

test('stale marks downgrade an otherwise eligible setup to waiting', () => {
  const setup = buildTradeSetup(confirmedRow('LONG'), {
    now: 30_001,
    maxMarkAgeMs: 15_000,
  });
  assert.equal(setup.status, 'WAITING');
  assert.match(setup.reason, /mark is stale/);
});
