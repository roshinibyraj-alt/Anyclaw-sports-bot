'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BtcIndependentRestingTpBot,
  STRATEGY,
} = require('../btc-independent-resting-tp-bot');

const marketData = {
  getBtcMarket: async () => null,
  getBook: async () => ({ bids: [], asks: [] }),
  getMarket: async () => null,
  resolvedWinner: () => null,
};

function makeBot(now = 60_000) {
  let clock = now;
  const bot = new BtcIndependentRestingTpBot({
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

function setQuote(bot, side, { ask = 0.5, bid = 0.49, size = 1000 } = {}, at = 60_000) {
  const asks = ask == null ? [] : [{ price: ask, size, availableSize: size }];
  const bids = bid == null ? [] : [{ price: bid, size, availableSize: size }];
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

test('the replacement starts paper-only with one shared $5,000 balance and 100-share orders', () => {
  const { bot } = makeBot();
  const snapshot = bot.snapshot();
  assert.equal(snapshot.mode, 'PAPER ONLY');
  assert.equal(snapshot.strategy.id, STRATEGY.id);
  assert.equal(snapshot.strategy.sharesPerOrder, 100);
  assert.equal(snapshot.account.startingCapital, 5000);
  assert.equal(snapshot.account.cash, 5000);
});

test('each window places independent UP and DOWN resting buys at $0.30', () => {
  const { bot } = makeBot();
  const window = addWindow(bot);

  bot.placeWindowEntryOrders(window, 60_000);

  assert.equal(bot.state.orders.length, 2);
  assert.deepEqual(bot.state.orders.map((order) => order.side).sort(), ['DOWN', 'UP']);
  assert.ok(bot.state.orders.every((order) =>
    order.type === 'RESTING_LIMIT_BUY'
    && order.status === 'RESTING'
    && order.limitPrice === 0.30
    && order.requestedShares === 100));
});

test('buy fills require asks at or below $0.29 but always record the $0.30 limit', () => {
  const { bot } = makeBot();
  const window = addWindow(bot);
  bot.placeWindowEntryOrders(window, 60_000);
  setQuote(bot, 'UP', { ask: 0.06, bid: 0.05, size: 100 });
  setQuote(bot, 'DOWN', { ask: 0.30, bid: 0.29, size: 100 });

  bot.fillRestingEntries(window, 60_000);

  const upPosition = bot.state.positions.find((position) => position.side === 'UP');
  assert.equal(upPosition.shares, 100);
  assert.equal(upPosition.averageEntryPrice, 0.30);
  assert.equal(upPosition.entryFills[0].price, 0.30);
  assert.equal(upPosition.entryFills[0].confirmationAsk, 0.06);
  assert.equal(upPosition.takeProfitLimit, 0.60);
  assert.equal(bot.state.account.cash, 4970);
  assert.equal(bot.state.positions.some((position) => position.side === 'DOWN'), false);
  const buyOrder = bot.getOrder(upPosition.orderId);
  assert.equal(buyOrder.fills[0].price, 0.30);
  assert.equal(buyOrder.fills[0].confirmationAsk, 0.06);
  const tp = bot.getOrder(upPosition.takeProfitOrderId);
  assert.equal(tp.type, 'RESTING_LIMIT_SELL');
  assert.equal(tp.status, 'RESTING');
  assert.equal(tp.requestedShares, 100);
});

test('TP requires ask at or above $0.61, sells at $0.60, and rearms only that side', () => {
  const { bot } = makeBot();
  const window = addWindow(bot);
  bot.placeWindowEntryOrders(window, 60_000);
  setQuote(bot, 'UP', { ask: 0.29, bid: 0.28, size: 100 });
  setQuote(bot, 'DOWN', { ask: 0.35, bid: 0.34, size: 100 });
  bot.fillRestingEntries(window, 60_000);
  const position = bot.state.positions.find((item) => item.side === 'UP');
  const initialDownOrderId = window.activeBuyOrderIds.DOWN;

  setQuote(bot, 'UP', { ask: 0.60, bid: 0.59, size: 100 }, 61_000);
  bot.fillTakeProfits(window, 61_000);
  assert.equal(position.status, 'OPEN');

  setQuote(bot, 'UP', { ask: 0.61, bid: 0.60, size: 100 }, 62_000);
  bot.fillTakeProfits(window, 62_000);

  assert.equal(position.status, 'TAKE_PROFIT');
  assert.equal(position.takeProfitProceeds, 60);
  assert.equal(position.exitFills[0].price, 0.60);
  assert.equal(position.exitFills[0].confirmationAsk, 0.61);
  assert.equal(position.realizedPnl, 30);
  assert.equal(bot.state.account.cash, 5030);
  assert.equal(bot.state.account.realizedPnl, 30);
  assert.equal(bot.state.account.totalFees, 0);
  assert.equal(window.rearmCounts.UP, 1);
  assert.notEqual(window.activeBuyOrderIds.UP, position.orderId);
  assert.equal(window.activeBuyOrderIds.DOWN, initialDownOrderId);
  assert.equal(bot.getOrder(window.activeBuyOrderIds.UP).status, 'RESTING');
});

test('window end cancels unfilled orders and holds any unsold shares for resolution', async () => {
  const { bot } = makeBot(STRATEGY.windowMs);
  const window = addWindow(bot);
  bot.placeWindowEntryOrders(window, 0);
  setQuote(bot, 'UP', { ask: 0.29, bid: 0.28, size: 100 }, 1000);
  setQuote(bot, 'DOWN', { ask: 0.50, bid: 0.49, size: 100 }, 1000);
  bot.fillRestingEntries(window, 1000);

  await bot.finishExpiredWindows(STRATEGY.windowMs);

  assert.equal(window.status, 'WINDOW_ENDED');
  assert.ok(bot.state.orders.filter((order) => order.windowStart === 0)
    .every((order) => !['RESTING', 'PARTIALLY_FILLED'].includes(order.status)));
  const position = bot.state.positions.find((item) => item.side === 'UP');
  assert.equal(position.status, 'PENDING_RESOLUTION');
});
