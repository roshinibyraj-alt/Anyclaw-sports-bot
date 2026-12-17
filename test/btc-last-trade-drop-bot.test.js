'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BtcLastTradeDropBot,
  STRATEGY,
} = require('../btc-last-trade-drop-bot');
const { isQualifyingDrop } = require('../btc-last-trade-drop-strategy');

function makeBot() {
  let clock = 0;
  const books = {
    'up-token': { bids: [{ price: 0.49, size: 1000 }], asks: [{ price: 0.52, size: 1000 }] },
    'down-token': { bids: [{ price: 0.47, size: 1000 }], asks: [{ price: 0.50, size: 1000 }] },
  };
  const marketData = {
    getBtcMarket: async () => null,
    getBook: async (tokenId) => structuredClone(books[tokenId]),
    getMarket: async () => null,
    resolvedWinner: () => null,
  };
  const bot = new BtcLastTradeDropBot({
    now: () => clock,
    marketData,
    pollIntervalMs: 60_000,
  });
  const window = bot.getOrCreateWindow(0, 0);
  window.marketId = 'market-0';
  window.marketSlug = 'btc-updown-5m-0';
  bot.market = {
    id: 'market-0',
    start: 0,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false,
  };
  bot.streamMarketId = 'market-0';
  const setNow = (value) => { clock = value; };
  const setBook = (side, book) => { books[side === 'UP' ? 'up-token' : 'down-token'] = book; };
  const setTrade = (side, price) => {
    const token = side === 'UP' ? 'up-token' : 'down-token';
    bot.handleMarketMessage({
      event_type: 'last_trade_price',
      asset_id: token,
      price: String(price),
      timestamp: clock,
    });
  };
  return { bot, window, setNow, setBook, setTrade };
}

test('strategy uses a relative drop delta of -$0.10 or less, not an absolute $0.10 price', () => {
  assert.equal(isQualifyingDrop(0.90, 0.80), true);
  assert.equal(isQualifyingDrop(0.90, 0.79), true);
  assert.equal(isQualifyingDrop(0.90, 0.81), false);
  assert.equal(isQualifyingDrop(0.59, 0.40), false);
  assert.equal(isQualifyingDrop(0.60, 0.34), false);
});

test('waits 30 seconds and requires two adjacent one-second last-trade readings', async () => {
  const { bot, window, setNow, setTrade } = makeBot();
  setNow(29_000);
  setTrade('UP', 0.90);
  await bot.sampleSignals(window, 29_000);
  assert.equal(window.status, 'WAITING_FOR_30_SECOND_DELAY');
  assert.equal(bot.state.orders.length, 0);

  setNow(30_000);
  setTrade('UP', 0.90);
  await bot.sampleSignals(window, 30_000);
  assert.equal(bot.state.orders.length, 0);

  setNow(31_000);
  setTrade('UP', 0.80);
  await bot.sampleSignals(window, 31_000);
  assert.equal(bot.state.orders.length, 1);
  assert.equal(bot.state.orders[0].signal.previousPrice, 0.90);
  assert.equal(bot.state.orders[0].signal.currentPrice, 0.80);
});

test('executes triggered 100-share buys against actual ask prices, not last-trade prices', async () => {
  const { bot, window, setNow, setTrade, setBook } = makeBot();
  setBook('UP', {
    bids: [{ price: 0.60, size: 500 }],
    asks: [{ price: 0.81, size: 40 }, { price: 0.82, size: 100 }],
  });
  setNow(30_000);
  setTrade('UP', 0.90);
  await bot.sampleSignals(window, 30_000);
  setNow(31_000);
  setTrade('UP', 0.80);
  await bot.sampleSignals(window, 31_000);

  const order = bot.state.orders[0];
  const position = bot.state.positions[0];
  assert.equal(order.status, 'FILLED');
  assert.equal(order.requestedShares, 100);
  assert.equal(order.fills[0].price, 0.81);
  assert.equal(order.fills[0].shares, 40);
  assert.equal(order.fills[1].price, 0.82);
  assert.equal(order.fills[1].shares, 60);
  assert.equal(position.averageEntryPrice, 0.816);
  assert.equal(position.status, 'OPEN');
  assert.equal(bot.state.account.cash, 4918.4);
});

test('partial ask depth fills what is visible and cancels the remainder immediately', async () => {
  const { bot, window, setNow, setTrade, setBook } = makeBot();
  setBook('DOWN', {
    bids: [{ price: 0.40, size: 100 }],
    asks: [{ price: 0.48, size: 35 }],
  });
  setNow(30_000);
  setTrade('DOWN', 0.70);
  await bot.sampleSignals(window, 30_000);
  setNow(31_000);
  setTrade('DOWN', 0.60);
  await bot.sampleSignals(window, 31_000);

  const order = bot.state.orders[0];
  assert.equal(order.status, 'PARTIAL_FILL_CANCELLED_REMAINDER');
  assert.equal(order.filledShares, 35);
  assert.equal(order.unfilledShares, 65);
  assert.equal(bot.state.positions[0].remainingShares, 35);
});

test('uses the next-reading delta threshold and current-price floor for each side', async () => {
  const { bot, window, setNow, setTrade } = makeBot();
  setNow(30_000);
  setTrade('UP', 0.90);
  setTrade('DOWN', 0.90);
  await bot.sampleSignals(window, 30_000);

  setNow(31_000);
  setTrade('UP', 0.81);
  setTrade('DOWN', 0.80);
  await bot.sampleSignals(window, 31_000);
  assert.equal(bot.state.orders.length, 1);
  assert.equal(bot.state.orders[0].side, 'DOWN');

  setNow(32_000);
  setTrade('DOWN', 0.90);
  await bot.sampleSignals(window, 32_000);
  setNow(33_000);
  setTrade('DOWN', 0.34);
  await bot.sampleSignals(window, 33_000);
  assert.equal(bot.state.orders.length, 1);
});

test('every later qualifying dip can trigger again without a one-entry cap', async () => {
  const { bot, window, setNow, setTrade } = makeBot();
  setNow(30_000);
  setTrade('UP', 0.90);
  await bot.sampleSignals(window, 30_000);
  setNow(31_000);
  setTrade('UP', 0.80);
  await bot.sampleSignals(window, 31_000);
  setNow(32_000);
  setTrade('UP', 0.91);
  await bot.sampleSignals(window, 32_000);
  setNow(33_000);
  setTrade('UP', 0.81);
  await bot.sampleSignals(window, 33_000);
  assert.equal(bot.state.orders.length, 2);
  assert.equal(window.triggerCounts.UP, 2);
});

test('a delayed sample cannot be mistaken for the next one-second reading', async () => {
  const { bot, window, setNow, setTrade } = makeBot();
  setNow(30_000);
  setTrade('UP', 0.90);
  await bot.sampleSignals(window, 30_000);
  setNow(32_000);
  setTrade('UP', 0.70);
  await bot.sampleSignals(window, 32_000);
  assert.equal(bot.state.orders.length, 0);
  setNow(33_000);
  setTrade('UP', 0.70);
  await bot.sampleSignals(window, 33_000);
  setNow(34_000);
  setTrade('UP', 0.60);
  await bot.sampleSignals(window, 34_000);
  assert.equal(bot.state.orders.length, 1);
});

test('market taker fee metadata is charged on entry and included in settlement P&L', async () => {
  const { bot, window, setNow, setTrade } = makeBot();
  bot.market.feesEnabled = true;
  bot.market.feeSchedule = { rate: 0.05, exponent: 1 };
  setNow(30_000);
  setTrade('UP', 0.90);
  await bot.sampleSignals(window, 30_000);
  setNow(31_000);
  setTrade('UP', 0.80);
  await bot.sampleSignals(window, 31_000);
  const position = bot.state.positions[0];
  assert.equal(position.totalEntryFees, 1.248);
  assert.equal(bot.state.account.totalFees, 1.248);

  setNow(STRATEGY.windowMs);
  await bot.finishExpiredWindows(STRATEGY.windowMs);
  assert.equal(position.status, 'PENDING_RESOLUTION');
  bot.finalizePositionResolution(position, 'UP', STRATEGY.windowMs + 1);
  assert.equal(position.status, 'RESOLVED_WIN');
  assert.equal(position.realizedPnl, 100 - 52 - 1.248);
  assert.equal(bot.state.account.cash, 5000 + position.realizedPnl);
});

test('snapshot reports closed capital separately and leaves unresolved marks unknown', async () => {
  const { bot, window, setNow, setTrade } = makeBot();
  setNow(30_000);
  setTrade('UP', 0.90);
  await bot.sampleSignals(window, 30_000);
  setNow(31_000);
  setTrade('UP', 0.80);
  await bot.sampleSignals(window, 31_000);
  setNow(STRATEGY.windowMs);
  await bot.finishExpiredWindows(STRATEGY.windowMs);
  const snapshot = bot.snapshot(STRATEGY.windowMs);
  assert.equal(snapshot.account.closedCapital, 5000);
  assert.equal(snapshot.account.estimatedEquity, null);
  assert.equal(snapshot.account.floatingPnlComplete, false);
  assert.equal(snapshot.account.unmarkedPositions, 1);
  assert.equal(snapshot.positions[0].floatingPnl, null);
});
