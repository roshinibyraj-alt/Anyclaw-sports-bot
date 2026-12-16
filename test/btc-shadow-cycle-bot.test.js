'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BtcShadowCycleBot,
  STRATEGY,
} = require('../btc-shadow-cycle-bot');

const marketData = {
  getBtcMarket: async () => null,
  getBook: async () => ({ bids: [], asks: [] }),
  getMarket: async () => null,
  resolvedWinner: () => null,
};

function makeBot(now = 60_000) {
  let clock = now;
  const bot = new BtcShadowCycleBot({
    now: () => clock,
    marketData,
    pollIntervalMs: 60_000,
  });
  return { bot, setNow: (value) => { clock = value; } };
}

function addWindow(bot, start = 0) {
  const window = bot.getOrCreateWindow(start, start);
  window.marketId = `market-${start}`;
  window.marketSlug = `btc-updown-5m-${start / 1000}`;
  window.marketTitle = 'Bitcoin Up or Down';
  bot.market = { id: window.marketId, start };
  bot.streamMarketId = window.marketId;
  return window;
}

function setQuote(bot, side, {
  ask = 0.5,
  bid = 0.49,
  askSize = 1000,
  bidSize = 1000,
} = {}, at = 60_000) {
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

test('both strategies start with independent $5,000 paper accounts and fixed 200-share sizing', () => {
  const { bot } = makeBot();
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER ONLY');
  assert.equal(state.strategy.baseShares, 200);
  assert.equal(state.mainCycle.mode, 'ACTIVE');
  assert.equal(state.mainCycle.signalsRemaining, 2);
  assert.equal(state.strategies.main.account.cash, 5000);
  assert.equal(state.strategies.opposite.account.cash, 5000);
  assert.notEqual(state.strategies.main.account, state.strategies.opposite.account);
});

test('main trades two signals at 200 shares then returns to shadow', () => {
  const { bot } = makeBot();
  const first = addWindow(bot, 0);
  setQuote(bot, 'UP', { ask: 0.71 });
  setQuote(bot, 'DOWN', { ask: 0.29 });
  bot.checkEntry(first, 60_000);
  assert.equal(bot.getOrder(first.orderId).requestedShares, 200);
  assert.equal(bot.state.mainCycle.signalsRemaining, 1);
  assert.equal(bot.state.mainCycle.mode, 'ACTIVE');

  const second = addWindow(bot, STRATEGY.windowMs);
  setQuote(bot, 'UP', { ask: 0.72 }, STRATEGY.windowMs + 60_000);
  setQuote(bot, 'DOWN', { ask: 0.28 }, STRATEGY.windowMs + 60_000);
  bot.checkEntry(second, STRATEGY.windowMs + 60_000);
  assert.equal(bot.getOrder(second.orderId).requestedShares, 200);
  assert.equal(bot.state.mainCycle.mode, 'SHADOW');
  assert.equal(bot.state.mainCycle.signalsRemaining, 0);
  assert.equal(bot.state.mainCycle.shadowCycle, 1);
});

test('the signal ending main shadow counts as trade one and triggers a separate opposite taker buy', () => {
  const { bot } = makeBot();
  bot.state.mainCycle.mode = 'SHADOW';
  bot.state.mainCycle.signalsRemaining = 0;
  bot.state.mainCycle.shadowCycle = 1;
  const window = addWindow(bot);
  setQuote(bot, 'UP', { ask: 0.75 });
  setQuote(bot, 'DOWN', { ask: 0.20 });

  bot.checkEntry(window, 60_000);

  assert.equal(window.selectedSide, 'UP');
  assert.equal(bot.getOrder(window.orderId).requestedShares, 200);
  assert.equal(bot.state.mainCycle.mode, 'ACTIVE');
  assert.equal(bot.state.mainCycle.signalsTaken, 1);
  assert.equal(bot.state.mainCycle.signalsRemaining, 1);

  const oppositeOrder = bot.getOrder(window.oppositeOrderId);
  const position = bot.state.positions.find((item) => item.strategy === 'opposite');
  assert.equal(oppositeOrder.status, 'FILLED_TAKER');
  assert.equal(oppositeOrder.side, 'DOWN');
  assert.equal(position.averageEntryPrice, 0.20);
  assert.equal(position.shares, 200);
  assert.ok(Math.abs(position.entryFees - 1.6) < 1e-8);
  assert.ok(Math.abs(bot.state.opposite.account.cash - 4958.4) < 1e-8);
  assert.equal(bot.state.account.cash, 5000);
});

test('main resting buy fills at its $0.70 order price and its TP credits $1 per share', () => {
  const { bot } = makeBot();
  const window = addWindow(bot);
  setQuote(bot, 'UP', { ask: 0.72 });
  setQuote(bot, 'DOWN', { ask: 0.28 });
  bot.checkEntry(window, 60_000);

  setQuote(bot, 'UP', { ask: 0.69, bid: 0.68, askSize: 200 }, 61_000);
  bot.fillRestingEntry(window, 61_000);
  const position = bot.state.positions.find((item) => item.strategy === 'main');
  assert.equal(position.shares, 200);
  assert.equal(position.averageEntryPrice, 0.70);
  assert.equal(bot.state.account.cash, 4860);

  setQuote(bot, 'UP', { ask: 0.995, bid: 0.99, bidSize: 200 }, 62_000);
  bot.fillTakeProfits(window, 62_000);
  assert.equal(position.status, 'TAKE_PROFIT');
  assert.equal(bot.state.account.cash, 5060);
  assert.equal(bot.state.account.realizedPnl, 60);
  assert.equal(bot.state.account.totalFees, 0);
});

test('stale opposite quote blocks both strategies until the signal has two fresh quotes', () => {
  const { bot } = makeBot();
  bot.state.mainCycle.mode = 'SHADOW';
  bot.state.mainCycle.signalsRemaining = 0;
  bot.state.mainCycle.shadowCycle = 1;
  const window = addWindow(bot);
  setQuote(bot, 'UP', { ask: 0.75 }, 60_000);
  setQuote(bot, 'DOWN', { ask: 0.20 }, 1);

  bot.checkEntry(window, 60_000);

  assert.equal(window.entryDecisionStatus, 'WAITING_FOR_FRESH_QUOTES');
  assert.equal(window.orderId, null);
  assert.equal(window.oppositeStatus, undefined);
  assert.equal(bot.state.orders.length, 0);
  assert.equal(bot.state.positions.filter((item) => item.strategy === 'opposite').length, 0);
});

test('a fresh quote from the previous market cannot trigger a new-window entry', () => {
  const { bot } = makeBot();
  const window = addWindow(bot, STRATEGY.windowMs);
  bot.market = { id: 'market-0', start: 0 };
  bot.streamMarketId = 'market-0';
  setQuote(bot, 'UP', { ask: 0.75 }, STRATEGY.windowMs + 60_000);
  setQuote(bot, 'DOWN', { ask: 0.20 }, STRATEGY.windowMs + 60_000);

  bot.checkEntry(window, STRATEGY.windowMs + 60_000);

  assert.equal(window.entryDecisionStatus, 'WAITING_FOR_CURRENT_MARKET');
  assert.equal(bot.state.orders.length, 0);
});

test('no TP by window end counts immediately as a main loss and sends the main strategy to shadow', async () => {
  const { bot } = makeBot(STRATEGY.windowMs);
  const window = addWindow(bot, 0);
  window.positionIds = ['main-position'];
  window.positionId = 'main-position';
  bot.state.positions.push({
    id: 'main-position',
    strategy: 'main',
    windowStart: 0,
    windowEnd: STRATEGY.windowMs,
    marketId: window.marketId,
    side: 'UP',
    status: 'OPEN',
    shares: 200,
    remainingShares: 200,
    totalEntryCost: 140,
    remainingCostBasis: 140,
    averageEntryPrice: 0.7,
    entryFees: 0,
    takeProfitHit: false,
    takeProfitShares: 0,
    takeProfitProceeds: 0,
    settlementProceeds: 0,
    realizedPnl: 0,
    entryFills: [],
    exitFills: [],
  });

  await bot.finishExpiredWindows(STRATEGY.windowMs);

  assert.equal(window.noTpCounted, true);
  assert.equal(bot.state.mainCycle.noTpLosses, 1);
  assert.equal(bot.state.mainCycle.mode, 'SHADOW');
  assert.equal(bot.state.positions[0].status, 'PENDING_RESOLUTION');
});

test('opposite TP win shadows it until the main strategy enters a later shadow cycle', () => {
  const { bot } = makeBot();
  bot.state.mainCycle.shadowCycle = 2;
  const position = {
    id: 'opp-position',
    strategy: 'opposite',
    strategyWinRecorded: false,
  };
  bot.recordStrategyWin(position, 1000);
  assert.equal(bot.state.opposite.mode, 'SHADOW');
  assert.equal(bot.state.opposite.awaitingMainShadowCycle, 3);

  bot.enterMainShadow('TWO_MAIN_SIGNALS_USED', 2000);
  assert.equal(bot.state.mainCycle.shadowCycle, 3);
  assert.equal(bot.state.opposite.mode, 'ACTIVE');
  assert.equal(bot.state.opposite.awaitingMainShadowCycle, null);
});

test('opposite TP win is eligible again if the main strategy is already shadowing', () => {
  const { bot } = makeBot();
  bot.state.mainCycle.mode = 'SHADOW';
  bot.state.mainCycle.shadowCycle = 4;
  const position = {
    id: 'opp-position-shadow',
    strategy: 'opposite',
    strategyWinRecorded: false,
  };

  bot.recordStrategyWin(position, 1000);

  assert.equal(bot.state.opposite.mode, 'ACTIVE');
  assert.equal(bot.state.opposite.awaitingMainShadowCycle, null);
  assert.equal(bot.snapshot().oppositeCycle.eligible, true);
});

test('TP uses independent accounting and records each strategy outcome separately', () => {
  const { bot } = makeBot();
  const window = addWindow(bot);
  const position = {
    id: 'opp-tp',
    strategy: 'opposite',
    orderId: 'opp-order',
    windowStart: window.start,
    windowEnd: window.end,
    marketId: window.marketId,
    marketSlug: window.marketSlug,
    side: 'DOWN',
    status: 'OPEN',
    shares: 10,
    remainingShares: 10,
    totalEntryCost: 2,
    remainingCostBasis: 2,
    averageEntryPrice: 0.2,
    entryFees: 0.08,
    takeProfitHit: false,
    takeProfitShares: 0,
    takeProfitProceeds: 0,
    settlementProceeds: 0,
    realizedPnl: -0.08,
    openedAt: 0,
    entryFills: [],
    exitFills: [],
    strategyWinRecorded: false,
  };
  bot.state.positions.push(position);
  bot.state.opposite.account.cash = 4998;
  setQuote(bot, 'DOWN', { ask: 0.995, bid: 0.99, bidSize: 10 });

  bot.fillTakeProfits(window, 60_000);

  assert.equal(position.status, 'TAKE_PROFIT');
  assert.equal(position.takeProfitHit, true);
  assert.equal(bot.state.opposite.account.cash, 5008);
  assert.equal(bot.state.account.cash, 5000);
  assert.equal(bot.state.opposite.mode, 'SHADOW');
  const trade = bot.state.trades.find((item) => item.positionId === position.id);
  assert.equal(trade.strategy, 'opposite');
  assert.equal(trade.strategyResult, 'TP_WIN');
});
