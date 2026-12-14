'use strict';

const SIDES = Object.freeze(['UP', 'DOWN']);
const RUNGS = Object.freeze([
  Object.freeze({ id: '40c', label: '$0.40', threshold: 0.40, shares: 100 }),
  Object.freeze({ id: '30c', label: '$0.30', threshold: 0.30, shares: 100 }),
  Object.freeze({ id: '20c', label: '$0.20', threshold: 0.20, shares: 100 }),
]);

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-independent-up-down-rungs-paper-v4',
  name: 'Anyclaw BTC 5m · First-trigger side-lock price rungs',
  version: 4,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: 'BTC 5-minute market prices',
  signalSource: 'Fresh Polymarket CLOB order books',
  signalRule: 'The first side to qualify a price rung locks the window; neither side can trigger new buys on the opposite side after the lock.',
  entryRule: 'During the first 3 minutes of each window, the first side whose best ask reaches $0.40, $0.30, or $0.20 locks the window. That side can buy 100 shares once at each qualifying rung.',
  rungs: RUNGS,
  maxBuysPerSidePerWindow: 3,
  maxSharesPerSidePerWindow: 300,
  maxBuysPerWindow: 6,
  maxSharesPerWindow: 600,
  entryWindowSeconds: 180,
  buyExecution: 'Before the 3-minute cutoff, paper taker sweeps use visible asks no higher than the qualifying rung. At the cutoff, untriggered rungs on the locked side become taker buys at then-visible asks; if no side locked, both sides time out into taker buys. Both use fresh depth, shared paper cash, and market fees; each 100-share rung is all-or-none and retries while the market is open.',
  sideLockRule: 'The first observed side to meet a rung price filter locks the window to that side. The opposite side is frozen for new buys; any positions already filled there remain open. If neither side triggers before the 3-minute cutoff, timeout buys apply to both sides.',
  startupRule: 'If the bot starts after a market window has already opened, it skips that partial window and begins with the next full window.',
  exits: 'Hold each filled position to official Polymarket resolution. No take-profit, stop-loss, flip, or recovery entry.',
  resolution: 'At official resolution, each UP/DOWN position pays $1 per share if that side wins and $0 otherwise.',
  warning: 'Paper-only experiment; no live orders or wallet signing. A low token price is not evidence of positive expected value.',
});

function rungKey(side, rungId) {
  return `${side}:${rungId}`;
}

module.exports = { SIDES, RUNGS, STRATEGY, rungKey };
