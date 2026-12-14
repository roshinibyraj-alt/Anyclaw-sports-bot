'use strict';

const SIDES = Object.freeze(['UP', 'DOWN']);
const RUNGS = Object.freeze([
  Object.freeze({ id: '40c', label: '$0.40', threshold: 0.40, shares: 100 }),
  Object.freeze({ id: '30c', label: '$0.30', threshold: 0.30, shares: 100 }),
  Object.freeze({ id: '20c', label: '$0.20', threshold: 0.20, shares: 100 }),
]);

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-independent-up-down-rungs-paper-v2',
  name: 'Anyclaw BTC 5m · Independent UP/DOWN price rungs',
  version: 2,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: 'BTC 5-minute market prices',
  signalSource: 'Fresh Polymarket CLOB order books',
  signalRule: 'UP and DOWN are evaluated independently; neither side requires, cancels, or blocks the other.',
  entryRule: 'During the first 3 minutes of each window, each side buys 100 shares once at each rung whose current best ask is at or below $0.40, $0.30, or $0.20.',
  rungs: RUNGS,
  maxBuysPerSidePerWindow: 3,
  maxSharesPerSidePerWindow: 300,
  maxBuysPerWindow: 6,
  maxSharesPerWindow: 600,
  entryWindowSeconds: 180,
  buyExecution: 'Paper taker sweep at available asks no higher than the qualifying rung, using fresh visible depth, available shared paper cash, and the market fee schedule. Each 100-share rung is all-or-none and retries while its price condition is met during the entry window.',
  exits: 'Hold each filled position to official Polymarket resolution. No take-profit, stop-loss, flip, or recovery entry.',
  resolution: 'At official resolution, each UP/DOWN position pays $1 per share if that side wins and $0 otherwise.',
  warning: 'Paper-only experiment; no live orders or wallet signing. A low token price is not evidence of positive expected value.',
});

function rungKey(side, rungId) {
  return `${side}:${rungId}`;
}

module.exports = { SIDES, RUNGS, STRATEGY, rungKey };
