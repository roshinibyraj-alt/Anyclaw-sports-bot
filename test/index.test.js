'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { archivePreviousLedger, startApplication } = require('../index');
const {
  BtcLimitMartingaleBot,
  STRATEGY,
  initialState,
} = require('../btc-limit-martingale-bot');
const {
  HISTORY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAMES,
  STRATEGY: SNAPBACK_STRATEGY,
} = require('../btc-last-trade-drop-bot');

const quietMarketData = {
  getBtcMarket: async () => null,
  getBook: async () => ({ bids: [], asks: [] }),
  getMarket: async () => null,
  resolvedWinner: () => null,
};
const quietSpotFeed = {
  status: 'WAITING',
  historyStatus: 'WAITING',
  price: null,
  lastMessageAt: null,
  closedCandles: [],
  start() {},
  stop() {},
  snapshot() {
    return {
      status: this.status,
      historyStatus: this.historyStatus,
      price: this.price,
      lastMessageAt: this.lastMessageAt,
      messageAgeMs: null,
      closedCandles: this.closedCandles,
    };
  },
};
const quietIndicator = {
  start() {},
  stop() {},
  evaluate: () => ({ status: 'WARMUP', reason: 'test feed disabled' }),
  snapshot: () => ({ status: 'WAITING', historyStatus: 'WAITING' }),
};

function createBot(now = 60_000) {
  let clock = now;
  const bot = new BtcLimitMartingaleBot({
    now: () => clock,
    marketData: quietMarketData,
    pollIntervalMs: 60_000,
  });
  return { bot, setNow: (value) => { clock = value; } };
}

function addWindow(bot, start = 0) {
  const window = bot.getOrCreateWindow(start, start);
  window.marketId = `market-${start}`;
  window.marketSlug = `btc-updown-5m-${start / 1000}`;
  window.marketTitle = 'Bitcoin Up or Down';
  return window;
}

function setQuote(bot, side, { ask = 0.5, bid = 0.49, askSize = 100, bidSize = 100 } = {}, at = 60_000) {
  const asks = ask == null ? [] : [{ price: ask, size: askSize, availableSize: askSize }];
  const bids = bid == null ? [] : [{ price: bid, size: bidSize, availableSize: bidSize }];
  bot.books[side] = { asks, bids, updatedAt: at };
  bot.quotes[side] = {
    status: asks.length || bids.length ? 'LIVE' : 'EMPTY',
    bestAsk: asks[0]?.price ?? null,
    askSize: asks[0]?.availableSize ?? 0,
    bestBid: bids[0]?.price ?? null,
    bidSize: bids[0]?.availableSize ?? 0,
    updatedAt: at,
  };
}

function addOpenPosition(bot, window, {
  side = 'UP',
  shares = 10,
  cost = 7,
  id = `position-${window.start}`,
} = {}) {
  const order = {
    id: `order-${window.start}`,
    windowStart: window.start,
    windowEnd: window.end,
    marketId: window.marketId,
    side,
    status: 'FILLED',
    filledShares: shares,
    requestedShares: shares,
    remainingShares: 0,
    fills: [],
  };
  const position = {
    id,
    roundId: bot.state.round.id,
    orderId: order.id,
    windowStart: window.start,
    windowEnd: window.end,
    marketId: window.marketId,
    marketSlug: window.marketSlug,
    side,
    status: 'OPEN',
    shares,
    remainingShares: shares,
    totalEntryCost: cost,
    remainingCostBasis: cost,
    averageEntryPrice: cost / shares,
    takeProfitLimit: 0.99,
    takeProfitPayout: 1,
    takeProfitHit: false,
    takeProfitShares: 0,
    takeProfitProceeds: 0,
    settlementProceeds: 0,
    realizedPnl: 0,
    openedAt: window.start + 60_000,
    updatedAt: window.start + 60_000,
    entryFills: [],
    exitFills: [],
    markBid: null,
    markUpdatedAt: null,
    resolutionWinner: null,
  };
  bot.state.orders.unshift(order);
  bot.state.positions.unshift(position);
  window.orderId = order.id;
  window.positionId = position.id;
  window.selectedSide = side;
  return position;
}

test('fresh strategy starts paper-only with $5,000 and 200-share base entries', () => {
  const { bot } = createBot();
  const state = bot.snapshot();
  assert.equal(state.strategy.id, STRATEGY.id);
  assert.equal(state.mode, 'PAPER ONLY');
  assert.equal(state.account.startingCapital, 5000);
  assert.equal(state.account.cash, 5000);
  assert.equal(state.strategy.baseShares, 200);
  assert.equal(state.strategy.mediumShares, 400);
  assert.equal(state.strategy.maxShares, 800);
  assert.equal(state.strategy.roundRecoveryTarget, 300);
  assert.equal(state.round.sharesPerEntry, 200);
});

test('market discovery backs off repeated Gamma 429s and honors Retry-After', async () => {
  let clock = 60_000;
  let calls = 0;
  const marketData = {
    ...quietMarketData,
    getBtcMarket: async () => {
      calls += 1;
      const error = new Error('gamma-api.polymarket.com HTTP 429');
      error.status = 429;
      if (calls === 1) error.retryAfterMs = 7_000;
      throw error;
    },
  };
  const bot = new BtcLimitMartingaleBot({
    now: () => clock,
    marketData,
  });
  const window = bot.getOrCreateWindow(0, clock);

  await bot.discoverMarket(window, clock);
  assert.equal(calls, 1);
  assert.equal(bot.nextMarketDiscoveryAt, clock + 7_000);

  clock += 7_000;
  await bot.discoverMarket(window, clock);
  assert.equal(calls, 2);
  assert.equal(bot.nextMarketDiscoveryAt, clock + 4_000);
});

test('loss-streak dashboard record tracks completed trade outcomes', () => {
  const { bot } = createBot();
  const outcomes = [-1, -2, 4, -1, 0, -5, -6, -7];
  outcomes.forEach((realizedPnl, index) => {
    const start = index * STRATEGY.windowMs;
    const window = addWindow(bot, start);
    const position = addOpenPosition(bot, window, { id: `streak-${index}` });
    position.realizedPnl = realizedPnl;
    bot.finishPosition(position, realizedPnl < 0 ? 'RESOLVED_LOSS' : 'CLOSED', start + STRATEGY.windowMs);
  });
  assert.deepEqual(bot.snapshot().lossStreak, { current: 3, highest: 3 });
});

test('entry check waits until one minute and places one $0.70 limit on the only qualifying side', () => {
  const { bot, setNow } = createBot(59_999);
  const window = addWindow(bot);
  setQuote(bot, 'UP', { ask: 0.70 });
  setQuote(bot, 'DOWN', { ask: 0.69 });
  bot.checkEntry(window, 59_999);
  assert.equal(window.entryDecisionAt, null);
  setNow(60_000);
  bot.checkEntry(window, 60_000);
  assert.equal(window.selectedSide, 'UP');
  assert.equal(window.entryDecisionStatus, 'RESTING_ORDER_PLACED');
  const order = bot.getOrder(window.orderId);
  assert.equal(order.limitPrice, 0.70);
  assert.equal(order.requestedShares, 200);
  assert.equal(order.targetStake, 140);
});

test('price gate keeps monitoring after 60 seconds and enters when a side qualifies later', () => {
  const { bot, setNow } = createBot(60_000);
  const window = addWindow(bot);
  setQuote(bot, 'UP', { ask: 0.34 });
  setQuote(bot, 'DOWN', { ask: 0.67 });
  bot.checkEntry(window, 60_000);
  assert.equal(window.entryDecisionAt, null);
  assert.equal(window.entryDecisionStatus, 'MONITORING_FOR_QUALIFYING_SIDE');
  assert.equal(bot.state.orders.length, 0);

  setNow(70_000);
  setQuote(bot, 'DOWN', { ask: 0.71 }, 70_000);
  bot.checkEntry(window, 70_000);
  assert.equal(window.selectedSide, 'DOWN');
  assert.equal(window.entryDecisionStatus, 'RESTING_ORDER_PLACED');
  assert.equal(bot.getOrder(window.orderId).triggerBestAsk, 0.71);
  assert.equal(bot.getOrder(window.orderId).limitPrice, 0.70);

  setNow(71_000);
  bot.checkEntry(window, 71_000);
  assert.equal(bot.state.orders.length, 1);
});

test('migrating the old one-check ledger resumes monitoring without resetting history', async () => {
  let savedAgain = null;
  const saved = initialState(60_000);
  saved.strategyId = 'polymarket-btc-5m-limit-70-tp-99-martingale-v1';
  saved.account.startingCapital = 1000;
  saved.account.cash = 1000;
  saved.equityCurve = [{ at: 60_000, equity: 1000 }];
  saved.currentWindowStart = 0;
  saved.windows.push({
    start: 0,
    end: 300_000,
    entryCheckAt: 60_000,
    entryDecisionAt: 60_000,
    entryDecisionStatus: 'NO_QUALIFYING_SIDE',
    status: 'NO_QUALIFYING_SIDE',
  });
  saved.trades.push({ id: 'preserved-history' });
  const { bot } = createBot(70_000);
  bot.store = {
    load: () => saved,
    save: async (value) => { savedAgain = value; },
  };
  await bot.initialize();
  assert.equal(bot.state.strategyId, STRATEGY.id);
  assert.equal(bot.state.account.startingCapital, 5000);
  assert.equal(bot.state.account.cash, 5000);
  assert.equal(bot.state.round.sharesPerEntry, 200);
  assert.equal(bot.currentWindow.entryDecisionAt, null);
  assert.equal(bot.currentWindow.entryDecisionStatus, 'MONITORING_FOR_QUALIFYING_SIDE');
  assert.equal(bot.state.trades.length, 1);
  assert.equal(savedAgain.trades[0].id, 'preserved-history');
});

test('migrating a prior sizing ledger preserves history without changing fixed shares', async () => {
  const saved = initialState(60_000);
  saved.strategyId = 'polymarket-btc-5m-limit-70-tp-99-martingale-v3';
  saved.account.startingCapital = 1000;
  saved.account.cash = 1080;
  saved.account.realizedPnl = 80;
  saved.equityCurve = [
    { at: 60_000, equity: 1000 },
    { at: 65_000, equity: 1080 },
  ];
  saved.trades = [{ id: 'kept-trade', realizedPnl: 4, closedAt: 50_000 }];
  saved.positions = [{ id: 'kept-position', status: 'OPEN', remainingShares: 10 }];
  const { bot } = createBot(70_000);
  bot.store = { load: () => saved, save: async () => {} };

  await bot.initialize();

  assert.equal(bot.state.strategyId, STRATEGY.id);
  assert.equal(bot.state.account.startingCapital, 5000);
  assert.equal(bot.state.account.cash, 5080);
  assert.equal(bot.state.account.realizedPnl, 80);
  assert.equal(bot.state.round.sharesPerEntry, 200);
  assert.equal(bot.state.round.highestSharesPerEntry, 200);
  assert.deepEqual(bot.state.equityCurve.map((point) => point.equity), [5000, 5080]);
  assert.equal(bot.state.positions[0].id, 'kept-position');
  assert.deepEqual(bot.state.trades.map((trade) => trade.id), ['kept-trade']);
});

test('loading a ledger without loss-streak fields derives the record from completed trades', async () => {
  const saved = initialState(60_000);
  saved.trades = [
    { id: 'newest-loss', closedAt: 300, realizedPnl: -2 },
    { id: 'win', closedAt: 200, realizedPnl: 1 },
    { id: 'older-loss-2', closedAt: 100, realizedPnl: -3 },
    { id: 'older-loss-1', closedAt: 50, realizedPnl: -1 },
  ];
  delete saved.lossStreak;
  const { bot } = createBot(70_000);
  bot.store = { load: () => saved, save: async () => {} };
  await bot.initialize();
  assert.deepEqual(bot.snapshot().lossStreak, { current: 1, highest: 2 });
});

test('entry monitors when neither side qualifies and skips if both unexpectedly qualify', async () => {
  const { bot, setNow } = createBot();
  const neither = addWindow(bot, 0);
  setQuote(bot, 'UP', { ask: 0.69 });
  setQuote(bot, 'DOWN', { ask: 0.68 });
  bot.checkEntry(neither, 60_000);
  assert.equal(neither.entryDecisionStatus, 'MONITORING_FOR_QUALIFYING_SIDE');
  setNow(300_000);
  await bot.finishExpiredWindows(300_000);
  assert.equal(neither.entryDecisionStatus, 'WINDOW_ENDED_NO_QUALIFYING_SIDE');

  const both = addWindow(bot, 300_000);
  setQuote(bot, 'UP', { ask: 0.70 }, 360_000);
  setQuote(bot, 'DOWN', { ask: 0.71 }, 360_000);
  bot.checkEntry(both, 360_000);
  assert.equal(both.entryDecisionStatus, 'AMBIGUOUS_BOTH_SIDES');
  assert.equal(bot.state.orders.length, 0);
});

test('base tier requests 200 shares and fills only visible depth at or below $0.69', () => {
  const { bot } = createBot();
  const window = addWindow(bot);
  setQuote(bot, 'UP', { ask: 0.71 });
  setQuote(bot, 'DOWN', { ask: 0.30 });
  bot.checkEntry(window, 60_000);
  setQuote(bot, 'UP', { ask: 0.69, bid: 0.68, askSize: 200 });
  bot.fillRestingEntry(window, 61_000);
  const position = bot.state.positions[0];
  assert.ok(position);
  assert.equal(position.side, 'UP');
  assert.equal(position.shares, 200);
  assert.ok(Math.abs(position.averageEntryPrice - 0.70) < 1e-9);
  assert.ok(Math.abs(bot.state.account.cash - (STRATEGY.startingCapital - 200 * 0.70)) < 1e-8);
  assert.equal(bot.state.orders[0].status, 'FILLED');
});

test('entry is skipped rather than reducing the fixed size below 200 shares', () => {
  const { bot } = createBot();
  bot.state.account.cash = 2;
  const window = addWindow(bot);
  setQuote(bot, 'UP', { ask: 0.75 });
  setQuote(bot, 'DOWN', { ask: 0.20 });
  bot.checkEntry(window, 60_000);
  assert.equal(window.entryDecisionStatus, 'INSUFFICIENT_CASH');
  assert.equal(bot.state.orders.length, 0);
});

test('TP requires visible bid depth at $0.99 and credits $1 per share without fees', () => {
  const { bot } = createBot();
  const window = addWindow(bot);
  const position = addOpenPosition(bot, window);
  bot.state.account.cash = 993;
  setQuote(bot, 'UP', { ask: 0.995, bid: 0.99, bidSize: 10 });
  bot.fillTakeProfits(window, 61_000);
  assert.equal(position.status, 'TAKE_PROFIT');
  assert.equal(position.takeProfitProceeds, 10);
  assert.equal(position.realizedPnl, 3);
  assert.equal(bot.state.account.cash, 1003);
  assert.equal(bot.state.account.totalFees, 0);
  assert.equal(bot.state.round.consecutiveNoTpWindows, 0);
  assert.equal(bot.state.round.sharesPerEntry, 200);
});

test('partial TP uses a stable average cost basis and counts one TP per position', () => {
  const { bot } = createBot();
  const window = addWindow(bot);
  const position = addOpenPosition(bot, window, { shares: 10, cost: 7 });
  bot.state.account.cash = 993;
  bot.state.round.netPnl = -10;
  setQuote(bot, 'UP', { ask: 0.995, bid: 0.99, bidSize: 3 });
  bot.fillTakeProfits(window, 61_000);
  assert.equal(bot.state.round.sharesPerEntry, 200);
  assert.equal(position.remainingShares, 7);
  assert.ok(Math.abs(position.remainingCostBasis - 4.9) < 1e-8);
  assert.equal(bot.state.round.takeProfitHits, 1);
  setQuote(bot, 'UP', { ask: 0.995, bid: 0.99, bidSize: 7 }, 62_000);
  bot.fillTakeProfits(window, 62_000);
  assert.equal(position.status, 'TAKE_PROFIT');
  assert.equal(bot.state.round.takeProfitHits, 1);
  assert.ok(Math.abs(position.realizedPnl - 3) < 1e-8);
  assert.equal(bot.state.round.sharesPerEntry, 200);
});

test('a window without TP waits for resolution without advancing size tiers', async () => {
  const { bot, setNow } = createBot();
  const first = addWindow(bot, 0);
  const firstPosition = addOpenPosition(bot, first, { id: 'position-first' });
  setNow(300_000);
  await bot.finishExpiredWindows(300_000);
  assert.equal(bot.state.round.consecutiveNoTpWindows, 1);
  assert.equal(bot.state.round.sharesPerEntry, 200);
  assert.equal(bot.state.round.noTpWindows, 1);

  const unfilled = addWindow(bot, 300_000);
  const unfilledOrder = {
    id: 'unfilled-order', status: 'RESTING', remainingShares: 10, windowStart: 300_000,
  };
  bot.state.orders.unshift(unfilledOrder);
  unfilled.orderId = unfilledOrder.id;
  unfilled.entryDecisionStatus = 'RESTING_ORDER_PLACED';
  setNow(600_000);
  await bot.finishExpiredWindows(600_000);
  assert.equal(bot.state.round.consecutiveNoTpWindows, 1);
  assert.equal(bot.state.round.sharesPerEntry, 200);
  assert.equal(bot.state.round.noTpWindows, 1);

  const second = addWindow(bot, 600_000);
  addOpenPosition(bot, second, { id: 'position-second' });
  setNow(900_000);
  await bot.finishExpiredWindows(900_000);
  assert.equal(bot.state.round.consecutiveNoTpWindows, 2);
  assert.equal(bot.state.round.sharesPerEntry, 200);
  assert.equal(bot.state.round.noTpWindows, 2);

  bot.finalizePositionResolution(firstPosition, 'DOWN', 900_001);
  assert.equal(firstPosition.status, 'RESOLVED_LOSS');
  assert.equal(bot.state.round.sharesPerEntry, 200);
});

test('round loss thresholds latch size at 400 and 800 until a $300 recovery', () => {
  const { bot } = createBot();
  bot.state.round.netPnl = -299;
  assert.equal(bot.maybeCompleteRound(60_000), false);
  assert.equal(bot.state.round.sharesPerEntry, 200);

  bot.state.round.netPnl = -300;
  assert.equal(bot.maybeCompleteRound(61_000), false);
  assert.equal(bot.state.round.sharesPerEntry, 400);

  bot.state.round.netPnl = -100;
  bot.maybeCompleteRound(62_000);
  assert.equal(bot.state.round.sharesPerEntry, 400);
  bot.state.round.netPnl = 299;
  bot.maybeCompleteRound(62_500);
  assert.equal(bot.state.round.sharesPerEntry, 400);

  bot.state.round.netPnl = -700;
  bot.maybeCompleteRound(63_000);
  assert.equal(bot.state.round.sharesPerEntry, 800);

  bot.state.round.netPnl = 299;
  bot.maybeCompleteRound(64_000);
  assert.equal(bot.state.round.sharesPerEntry, 800);
  assert.equal(bot.state.round.id, 1);

  bot.state.round.netPnl = 300;
  assert.equal(bot.maybeCompleteRound(65_000), true);
  assert.equal(bot.state.round.id, 2);
  assert.equal(bot.state.round.sharesPerEntry, 200);
  assert.equal(bot.state.round.netPnl, 0);
  assert.equal(bot.state.completedRounds[0].sharesPerEntry, 800);
  assert.equal(bot.state.completedRounds[0].highestSharesPerEntry, 800);
});

test('new entries use the current round tier and full stake at each size', () => {
  for (const [roundPnl, shares, stake] of [[-300, 400, 280], [-700, 800, 560]]) {
    const { bot } = createBot();
    bot.state.round.netPnl = roundPnl;
    bot.maybeCompleteRound(59_999);
    const window = addWindow(bot);
    setQuote(bot, 'UP', { ask: 0.72 });
    setQuote(bot, 'DOWN', { ask: 0.20 });
    bot.checkEntry(window, 60_000);
    const order = bot.getOrder(window.orderId);
    assert.equal(order.requestedShares, shares);
    assert.equal(order.targetStake, stake);
  }
});

test('higher tiers skip orders when the full tier stake is unavailable', () => {
  const { bot } = createBot();
  bot.state.round.netPnl = -300;
  bot.maybeCompleteRound(59_999);
  bot.state.account.cash = 279.99;
  const window = addWindow(bot);
  setQuote(bot, 'UP', { ask: 0.72 });
  setQuote(bot, 'DOWN', { ask: 0.20 });
  bot.checkEntry(window, 60_000);
  assert.equal(window.entryDecisionStatus, 'INSUFFICIENT_CASH');
  assert.equal(bot.state.orders.length, 0);
});

test('round recovery target waits for positions in the round to close', () => {
  const { bot } = createBot();
  const window = addWindow(bot);
  const position = addOpenPosition(bot, window, { id: 'still-open' });
  bot.state.round.netPnl = 300;
  assert.equal(bot.maybeCompleteRound(70_000), false);
  assert.equal(bot.state.round.id, 1);
  bot.finishPosition(position, 'CLOSED', 71_000);
  assert.equal(bot.maybeCompleteRound(72_000), true);
  assert.equal(bot.state.round.id, 2);
});

test('a legacy ledger file is left untouched and a fresh active ledger starts at $5,000', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-limit-reset-'));
  const previousPath = path.join(directory, PREVIOUS_PAPER_LEDGER_FILENAMES[0]);
  const previous = JSON.stringify({
    state: {
      strategyId: 'old-btc-perps-strategy',
      trades: [{ id: 'old-1' }, { id: 'old-2' }],
      tradeCounter: 2,
      positions: [{ id: 'old-open', status: 'OPEN' }],
      account: { cash: 812.5 },
    },
  });
  await fs.writeFile(previousPath, previous);
  let application;
  try {
    application = await startApplication({
      env: { BOT_STATE_DIR: directory },
      port: 0,
      marketData: quietMarketData,
      spotFeed: quietSpotFeed,
      indicator: quietIndicator,
      listen: false,
    });
    const state = application.bot.snapshot();
    assert.equal(state.strategy.id, require('../btc-15m-indicator-bot').STRATEGY.id);
    assert.equal(state.account.startingCapital, 5000);
    assert.equal(state.account.cash, 5000);
    assert.equal(state.positions.length, 0);
    assert.equal(state.trades.length, 0);
    assert.equal(state.historyReset.archived, false);
    assert.equal(state.historyReset.requestId, HISTORY_RESET_REQUEST_ID);
    assert.equal(await fs.readFile(previousPath, 'utf8'), previous);
    const ledgerPath = path.join(directory, PAPER_LEDGER_FILENAME);
    const saved = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
    assert.equal(saved.strategyId, require('../btc-15m-indicator-bot').STRATEGY.id);
    assert.equal(saved.account.startingCapital, 5000);
    assert.equal(saved.account.cash, 5000);
    assert.equal(saved.trades.length, 0);
  } finally {
    if (application) await application.bot.stopAndFlush();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('strategy migration preserves the active paper balance and full history across restart', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-active-reset-'));
  const ledgerPath = path.join(directory, PAPER_LEDGER_FILENAME);
  const previous = JSON.stringify({
    schemaVersion: 1,
    strategyId: SNAPBACK_STRATEGY.id,
    historyReset: { requestId: 'anyclaw-btc5m-volatility-value-reset-20261220-v1' },
    account: { startingCapital: 5000, cash: 4631.48, realizedPnl: -368.52, totalFees: 42 },
    positions: [{
      id: 'open-paper-position',
      status: 'OPEN',
      side: 'UP',
      marketId: 'old-market',
      windowStart: 1_800_000_000_000,
      windowEnd: 1_800_000_300_000,
      shares: 10,
      remainingShares: 10,
      totalEntryCost: 5,
      totalEntryFees: 1,
      remainingCostBasis: 6,
      averageEntryPrice: 0.5,
      openedAt: 1_800_000_001_000,
    }],
    trades: [{ id: 'old-paper-trade-1' }, { id: 'old-paper-trade-2' }],
    orders: [{ id: 'old-paper-order' }],
    windows: [{ start: 1_800_000_000_000, end: 1_800_000_300_000, status: 'WINDOW_ENDED' }],
    equityCurve: [{ at: 1_800_000_000_000, equity: 4631.48 }],
  });
  await fs.writeFile(ledgerPath, previous);
  let firstApplication;
  let secondApplication;
  try {
    const options = {
      env: { BOT_STATE_DIR: directory },
      port: 0,
      marketData: quietMarketData,
      spotFeed: quietSpotFeed,
      indicator: quietIndicator,
      listen: false,
    };
    firstApplication = await startApplication(options);
    const firstState = firstApplication.bot.snapshot();
    assert.equal(firstState.account.startingCapital, 5000);
    assert.equal(firstState.account.cash, 4631.48);
    assert.equal(firstState.account.realizedPnl, -368.52);
    assert.equal(firstState.account.totalTrades, 2);
    assert.equal(firstState.positions.length, 1);
    assert.equal(firstState.orders.length, 1);
    assert.ok(firstApplication.bot.state.windows.some((window) =>
      window.start === 1_800_000_000_000));
    assert.equal(firstState.historyReset.requestId, 'anyclaw-btc5m-volatility-value-reset-20261220-v1');
    assert.equal(firstState.strategyMigration.historyPreserved, true);
    assert.equal(firstState.strategyMigration.balancePreserved, true);
    assert.equal(await fs.readFile(ledgerPath, 'utf8').then((value) => JSON.parse(value).trades.length), 2);

    await firstApplication.bot.stopAndFlush();
    firstApplication = null;
    secondApplication = await startApplication(options);
    const secondState = secondApplication.bot.snapshot();
    assert.equal(secondState.account.cash, 4631.48);
    assert.equal(secondState.historyReset.requestId, 'anyclaw-btc5m-volatility-value-reset-20261220-v1');
    assert.equal(secondState.trades.length, 2);
    assert.deepEqual(secondState.shadowModes.map((mode) => mode.delayMinutes), [2, 3, 4, 5, 6]);
    assert.equal(await fs.readFile(ledgerPath, 'utf8').then((value) => JSON.parse(value).trades.length), 2);
  } finally {
    if (firstApplication) await firstApplication.bot.stopAndFlush();
    if (secondApplication) await secondApplication.bot.stopAndFlush();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('startup refuses any accidental live-trading mode', async () => {
  await assert.rejects(
    startApplication({ env: { LIVE_TRADING: 'true', BOT_STATE_DIR: os.tmpdir() }, listen: false }),
    /paper-only/,
  );
});

test('archivePreviousLedger preserves prior records in a separate archive file', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'btc-limit-archive-'));
  const sourcePath = path.join(directory, 'old-ledger.json');
  const previous = JSON.stringify({
    version: 1,
    state: {
      strategyId: 'old-strategy',
      trades: [{ id: 'old-trade' }],
      positions: [
        { id: 'old-position' , status: 'OPEN' },
        { id: 'old-closed-position', status: 'RESOLVED_WIN' },
      ],
      account: { cash: 1200 },
    },
  });
  try {
    await fs.writeFile(sourcePath, previous);
    const result = await archivePreviousLedger(sourcePath, HISTORY_RESET_REQUEST_ID);
    assert.equal(result.archived, true);
    assert.equal(result.previousTradeCount, 1);
    assert.equal(result.previousOpenPositionCount, 2);
    assert.equal(result.previousPositionRecordCount, 2);
    assert.equal(result.previousCash, 1200);
    assert.equal(await fs.readFile(sourcePath, 'utf8'), previous);
    assert.equal(await fs.readFile(path.join(directory, result.archiveName), 'utf8'), previous);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
