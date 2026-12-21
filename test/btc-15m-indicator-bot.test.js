'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Btc15mIndicatorBot,
  STRATEGY,
  buildBuyPlan,
} = require('../btc-15m-indicator-bot');
const {
  COMPONENT_WEIGHTS,
  evaluateDirectionalIndicator,
} = require('../btc-directional-indicator');
const { initialState: priorInitialState } = require('../btc-last-trade-drop-bot');

const minute = 60_000;
const interval = 15 * minute;
const start = Math.floor(1_800_000_000_000 / interval) * interval;

function qualifiedSignal(side, probability, at) {
  return {
    status: 'SIGNAL',
    side,
    sideProbability: probability,
    upProbability: side === 'UP' ? probability : 1 - probability,
    downProbability: side === 'DOWN' ? probability : 1 - probability,
    upScore: side === 'UP' ? 76 : 24,
    downScore: side === 'DOWN' ? 76 : 24,
    confidence: 76,
    at,
    reason: `${side} test signal`,
  };
}

function setupBot({ now, signals = [], store = null } = {}) {
  let clock = now ?? start + 8 * minute;
  let signalIndex = 0;
  const market = {
    id: 'btc-15m-market',
    conditionId: 'btc-15m-market',
    slug: `btc-updown-15m-${Math.floor(start / 1000)}`,
    title: 'Bitcoin Up or Down - 15 minutes',
    start,
    end: start + interval,
    tokens: { UP: 'token-up', DOWN: 'token-down' },
    feesEnabled: false,
    raw: { description: 'Chainlink BTC/USD 60-second TWAP.' },
  };
  const marketData = {
    getBtcMarket: async (marketStart, windowMs) => (
      marketStart === start && windowMs === interval ? market : null
    ),
    getBook: async () => ({
      bids: [{ price: 0.39, size: 1000 }],
      asks: [{ price: 0.4, size: 1000 }],
    }),
    connectMarketStream: () => ({ close() {} }),
    getMarket: async () => null,
    resolvedWinner: () => null,
  };
  const indicator = {
    start: async () => {},
    stop() {},
    evaluate: () => signals[Math.min(signalIndex++, signals.length - 1)]
      || { status: 'WARMUP', reason: 'waiting for test input' },
    snapshot: () => ({ status: 'CONNECTED', historyStatus: 'READY', latestPrice: 100_100 }),
  };
  const bot = new Btc15mIndicatorBot({
    now: () => clock,
    marketData,
    indicator,
    store,
    pollIntervalMs: 60_000,
  });
  return {
    bot,
    market,
    setNow: (value) => { clock = value; },
  };
}

test('15-minute configuration keeps paper-only entry, sizing, and risk rules explicit', () => {
  assert.equal(STRATEGY.timeframe, '15m');
  assert.equal(STRATEGY.windowMs, 15 * minute);
  assert.equal(STRATEGY.liveTradingEnabled, false);
  assert.equal(STRATEGY.riskBudgetPercent, 0.01);
  assert.equal(STRATEGY.modelUncertaintyHaircut, 0.05);
  assert.equal(STRATEGY.maxConcurrentExposureUsd, 250);
  assert.deepEqual(STRATEGY.shadowDelayMinutes, [2, 3, 4, 5, 6]);
});

test('the indicator uses exact 15-minute Chainlink reference and Binance proxy data', () => {
  const now = start + 8 * minute;
  const minuteCandles = Array.from({ length: 30 }, (_, index) => {
    const close = 100_000 + index * 12;
    return {
      start: start - (22 - index) * minute,
      open: close - 8,
      high: close + 20,
      low: close - 20,
      close,
      closeAt: start - (21 - index) * minute - 1,
    };
  });
  const feed = {
    status: 'CONNECTED',
    price: 100_100,
    tickAt: now,
    currentCandle: { start: start + 5 * minute, open: 100_400, openSource: 'BINANCE_KLINE' },
    windowOpens: {
      [String(start)]: { open: 100_000, source: 'BINANCE_KLINE' },
    },
    currentMinuteCandle: { updatedAt: now },
    priceHistory: [-25_000, -20_000, -10_000, -5_000, 0].map((delta, index) => ({
      at: now + delta,
      price: 100_000 + index * 18,
    })),
    tradeFlow: () => ({ imbalance: 0.5 }),
  };
  const result = evaluateDirectionalIndicator({
    market: { start, end: start + interval },
    feed,
    minuteCandles,
    openingReference: {
      price: 100_000,
      referenceTimestamp: start,
      source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    },
    now,
  });
  assert.equal(result.status, 'SIGNAL');
  assert.equal(result.referenceSource, 'POLYMARKET_CHAINLINK_OPEN_REFERENCE');
  assert.equal(result.priceSource, 'BINANCE_BTCUSDT_SPOT_PROXY');
  assert.equal(result.windowOpen, 100_000);
  assert.equal(result.upProbability + result.downProbability, 1);
  assert.equal(Object.values(COMPONENT_WEIGHTS).reduce((sum, value) => sum + value, 0), 100);
  assert.equal(Object.keys(result.components).length, 6);
});

test('the indicator blocks a stale or mismatched Chainlink opening reference', () => {
  const now = start + 60_000;
  const result = evaluateDirectionalIndicator({
    market: { start, end: start + interval },
    feed: {},
    minuteCandles: [],
    openingReference: {
      price: 100_000,
      referenceTimestamp: start - 1,
      source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    },
    now,
  });
  assert.equal(result.status, 'WAITING_FOR_REFERENCE');
});

test('fee-aware ask sweep stays within the one-percent total-cost budget', () => {
  const plan = buildBuyPlan({
    updatedAt: start,
    asks: [
      { price: 0.4, size: 50 },
      { price: 0.45, size: 200 },
    ],
  }, 50, 0.8, { rate: 0, exponent: 1, source: 'test' });
  assert.ok(plan);
  assert.ok(plan.totalCost <= 50);
  assert.equal(plan.fills[0].price, 0.4);
  assert.ok(plan.shares > 50);
});

test('fresh side changes trade once in main, while 2-6 minute shadows gate independently', async () => {
  const signals = [
    qualifiedSignal('UP', 0.8, start + 170_000),
    qualifiedSignal('UP', 0.82, start + 175_000),
    qualifiedSignal('DOWN', 0.78, start + 190_000),
  ];
  const { bot, setNow } = setupBot({ signals });
  await bot.initialize();

  setNow(start + 170_000);
  await bot.tick(start + 170_000);
  setNow(start + 175_000);
  await bot.tick(start + 175_000);
  setNow(start + 190_000);
  await bot.tick(start + 190_000);

  const state = bot.snapshot(start + 190_000);
  assert.equal(state.account.openPositions, 2);
  assert.equal(state.account.totalTrades, 0);
  assert.equal(bot.state.positions.length, 2);
  assert.equal(bot.state.orders.length, 2);
  assert.ok(bot.state.account.cash < 5000);
  const shadowByDelay = Object.fromEntries(state.shadowModes.map((mode) => [mode.delayMinutes, mode]));
  assert.equal(shadowByDelay[2].openPositions, 2);
  assert.equal(shadowByDelay[2].blockedSignals, 0);
  assert.equal(shadowByDelay[3].openPositions, 1);
  assert.equal(shadowByDelay[3].blockedSignals, 1);
  assert.equal(shadowByDelay[4].openPositions, 0);
  assert.equal(shadowByDelay[4].blockedSignals, 2);
  assert.equal(shadowByDelay[5].blockedSignals, 2);
  assert.equal(shadowByDelay[6].blockedSignals, 2);
  assert.equal(shadowByDelay[2].cash < 5000, true);
  assert.equal(shadowByDelay[3].cash < 5000, true);
  assert.equal(shadowByDelay[4].cash, 5000);
  await bot.stopAndFlush();
});

test('ledger migration retains balance, resolved history, open positions, and reset metadata', async () => {
  const saved = priorInitialState(start, null);
  saved.strategyId = 'anyclaw-btc5m-volatility-value-paper-v1';
  saved.account.cash = 4631.48;
  saved.account.realizedPnl = -368.52;
  saved.trades = [{ id: 'legacy-trade-1' }, { id: 'legacy-trade-2' }];
  saved.orders = [{ id: 'legacy-order' }];
  saved.positions = [{
    id: 'legacy-open-position',
    status: 'OPEN',
    side: 'UP',
    marketId: 'legacy-market',
    windowStart: start,
    windowEnd: start + 5 * minute,
    remainingShares: 10,
    remainingCostBasis: 5,
  }];
  saved.historyReset = { requestId: 'original-reset-marker', archived: false };
  let persisted;
  const store = {
    load: () => structuredClone(saved),
    save: (state) => { persisted = structuredClone(state); },
  };
  const { bot } = setupBot({ store });
  await bot.initialize();
  const state = bot.snapshot(start + 8 * minute);
  assert.equal(state.strategy.id, STRATEGY.id);
  assert.equal(state.account.cash, 4631.48);
  assert.equal(state.account.realizedPnl, -368.52);
  assert.equal(state.trades.length, 2);
  assert.equal(state.positions.length, 1);
  assert.equal(state.historyReset.requestId, 'original-reset-marker');
  assert.equal(state.strategyMigration.historyPreserved, true);
  assert.equal(state.strategyMigration.balancePreserved, true);
  assert.deepEqual(state.shadowModes.map((mode) => mode.delayMinutes), [2, 3, 4, 5, 6]);
  assert.ok(state.shadowModes.every((mode) => mode.startingCapital === 4631.48));
  assert.equal(persisted.trades.length, 2);
  assert.equal(persisted.positions[0].id, 'legacy-open-position');
  assert.equal(persisted.historyReset.requestId, 'original-reset-marker');
  await bot.stopAndFlush();
});

test('15-minute windows do not reuse same-start legacy 5-minute window records', async () => {
  const { bot } = setupBot();
  await bot.initialize();
  const legacyWindow = {
    start,
    end: start + 5 * minute,
    timeframe: '5m',
    status: 'WINDOW_ENDED',
    marketId: 'legacy-5m-market',
  };
  bot.state.windows.push(legacyWindow);
  bot.state.currentWindowStart = start;
  const current = bot.getOrCreateWindow(start, start + 7 * minute);
  assert.notEqual(current, legacyWindow);
  assert.equal(current.timeframe, '15m');
  assert.equal(current.end, start + interval);
  assert.equal(bot.currentWindow, current);
  await bot.finishExpiredWindows(start + 7 * minute);
  assert.equal(legacyWindow.closedAt, start + 7 * minute);
  assert.equal(current.closedAt, null);
  assert.equal(bot.currentWindow, current);
  await bot.stopAndFlush();
});

test('each account respects its independent $250 unresolved-exposure cap', async () => {
  const { bot } = setupBot();
  await bot.initialize();
  bot.state.positions = Array.from({ length: 5 }, (_, index) => ({
    id: `main-${index}`,
    status: 'OPEN',
    remainingShares: 100,
    remainingCostBasis: 50,
  }));
  assert.equal(bot.riskBudgetFor(bot.state.account).amount, 0);
  const shadow = bot.state.shadowModes['2'];
  shadow.account.positions = Array.from({ length: 4 }, (_, index) => ({
    id: `shadow-${index}`,
    status: 'OPEN',
    remainingShares: 100,
    remainingCostBasis: 50,
  }));
  assert.equal(bot.riskBudgetFor(shadow.account).amount, 50);
  await bot.stopAndFlush();
});

test('shadow positions in the same market settle together from one resolution read', async () => {
  const { bot } = setupBot();
  await bot.initialize();
  const shadow = bot.state.shadowModes['2'];
  shadow.account.cash = 4994;
  shadow.account.positions = ['a', 'b'].map((suffix) => ({
    id: `pending-${suffix}`,
    status: 'PENDING_RESOLUTION',
    side: 'UP',
    marketId: 'resolved-market',
    marketSlug: 'btc-updown-15m-resolved',
    windowStart: start,
    windowEnd: start + interval,
    shares: 5,
    remainingShares: 5,
    totalEntryCost: 2.8,
    totalEntryFees: 0.2,
    remainingCostBasis: 3,
    averageEntryPrice: 0.56,
    allInAveragePrice: 0.6,
    openedAt: start + minute,
  }));
  let marketReads = 0;
  bot.marketData.getMarket = async () => {
    marketReads += 1;
    return { id: 'resolved-market' };
  };
  bot.marketData.resolvedWinner = () => 'UP';
  await bot.resolvePendingPositions(start + interval + 1);
  assert.equal(marketReads, 1);
  assert.ok(shadow.account.positions.every((position) => position.status === 'RESOLVED_WIN'));
  assert.equal(shadow.account.trades.length, 2);
  assert.equal(shadow.account.cash, 5004);
  assert.equal(shadow.account.realizedPnl, 4);
  await bot.stopAndFlush();
});
