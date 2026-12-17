'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BtcLastTradeDropBot,
  STRATEGY,
} = require('../btc-last-trade-drop-bot');
const {
  entryRulesForElapsedMs,
  isQualifyingDrop,
} = require('../btc-last-trade-drop-strategy');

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
  const setTrade = (side, price, timestamp = 1_700_000_000_000 + clock) => {
    const token = side === 'UP' ? 'up-token' : 'down-token';
    bot.handleMarketMessage({
      event_type: 'last_trade_price',
      asset_id: token,
      price: String(price),
      timestamp,
    });
  };
  const flush = () => bot.entryWorkQueue;
  return { bot, window, setNow, setBook, setTrade, flush };
}

test('strategy uses a relative drop delta of -$0.10 or less, not an absolute $0.10 price', () => {
  assert.equal(isQualifyingDrop(0.90, 0.80), true);
  assert.equal(isQualifyingDrop(0.90, 0.79), true);
  assert.equal(isQualifyingDrop(0.90, 0.81), false);
  assert.equal(isQualifyingDrop(0.59, 0.40), false);
  assert.equal(isQualifyingDrop(0.60, 0.34), false);
  assert.equal(isQualifyingDrop(0.60, 0.34, {
    dropFromPreviousSample: 0.10,
    minimumEntryLastTrade: null,
  }), true);
});

test('entry rules boost shares from minute one to two and step the drop after minute two', () => {
  assert.deepEqual(entryRulesForElapsedMs(59_999), {
    sharesPerTrigger: 100,
    dropFromPreviousSample: 0.10,
    minimumEntryLastTrade: 0.35,
  });
  assert.deepEqual(entryRulesForElapsedMs(60_000), {
    sharesPerTrigger: 300,
    dropFromPreviousSample: 0.10,
    minimumEntryLastTrade: 0.35,
  });
  assert.equal(entryRulesForElapsedMs(119_999).sharesPerTrigger, 300);
  assert.deepEqual(entryRulesForElapsedMs(120_000), {
    sharesPerTrigger: 100,
    dropFromPreviousSample: 0.10,
    minimumEntryLastTrade: null,
  });
  assert.equal(entryRulesForElapsedMs(139_999).dropFromPreviousSample, 0.10);
  assert.equal(entryRulesForElapsedMs(140_000).dropFromPreviousSample, 0.12);
  assert.equal(entryRulesForElapsedMs(160_000).dropFromPreviousSample, 0.14);
  assert.equal(entryRulesForElapsedMs(280_000).dropFromPreviousSample, 0.26);
});

test('a qualifying minute-one trigger requests 300 shares', async () => {
  const { bot, setNow, setTrade, flush } = makeBot();
  setNow(60_000);
  setTrade('UP', 0.90);
  setNow(60_500);
  setTrade('UP', 0.80);
  await flush();

  assert.equal(bot.state.orders.length, 1);
  assert.equal(bot.state.orders[0].requestedShares, 300);
  assert.equal(bot.state.orders[0].filledShares, 300);
  assert.equal(bot.state.orders[0].signal.requestedShares, 300);
});

test('minute-two triggers allow prices below $0.35 and use stepped drops', async () => {
  const { bot, setNow, setTrade, flush } = makeBot();
  setNow(120_000);
  setTrade('UP', 0.60);
  setNow(120_500);
  setTrade('UP', 0.34);
  await flush();

  assert.equal(bot.state.orders.length, 1);
  assert.equal(bot.state.orders[0].requestedShares, 100);
  assert.equal(bot.state.orders[0].signal.minimumEntryLastTrade, null);
  assert.equal(bot.state.orders[0].signal.dropThreshold, 0.10);

  setNow(139_500);
  setTrade('UP', 0.60);
  setNow(140_000);
  setTrade('UP', 0.49);
  await flush();
  assert.equal(bot.state.orders.length, 1);

  setNow(140_500);
  setTrade('UP', 0.60);
  setNow(141_000);
  setTrade('UP', 0.48);
  await flush();
  assert.equal(bot.state.orders.length, 2);
  assert.equal(bot.state.orders[0].requestedShares, 100);
  assert.equal(bot.state.orders[0].signal.dropThreshold, 0.12);
});

test('waits 30 seconds, then triggers on a qualifying WebSocket tick within one second', async () => {
  const { bot, window, setNow, setTrade, flush } = makeBot();
  setNow(29_000);
  setTrade('UP', 0.90);
  assert.equal(window.status, 'WAITING_FOR_30_SECOND_DELAY');
  assert.equal(bot.state.orders.length, 0);

  setNow(30_000);
  setTrade('UP', 0.90);
  assert.equal(bot.state.orders.length, 0);

  setNow(30_250);
  setTrade('UP', 0.80);
  await flush();
  assert.equal(bot.state.orders.length, 1);
  assert.equal(bot.state.orders[0].signal.previousPrice, 0.90);
  assert.equal(bot.state.orders[0].signal.currentPrice, 0.80);
  assert.equal(bot.state.orders[0].signal.eventGapMs, 250);
});

test('executes triggered 100-share buys against actual ask prices, not last-trade prices', async () => {
  const { bot, setNow, setTrade, setBook, flush } = makeBot();
  setBook('UP', {
    bids: [{ price: 0.60, size: 500 }],
    asks: [{ price: 0.81, size: 40 }, { price: 0.82, size: 100 }],
  });
  setNow(30_000);
  setTrade('UP', 0.90);
  setNow(31_000);
  setTrade('UP', 0.80);
  await flush();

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
  const { bot, setNow, setTrade, setBook, flush } = makeBot();
  setBook('DOWN', {
    bids: [{ price: 0.40, size: 100 }],
    asks: [{ price: 0.48, size: 35 }],
  });
  setNow(30_000);
  setTrade('DOWN', 0.70);
  setNow(30_750);
  setTrade('DOWN', 0.60);
  await flush();

  const order = bot.state.orders[0];
  assert.equal(order.status, 'PARTIAL_FILL_CANCELLED_REMAINDER');
  assert.equal(order.filledShares, 35);
  assert.equal(order.unfilledShares, 65);
  assert.equal(bot.state.positions[0].remainingShares, 35);
});

test('applies the drop threshold and current-price floor independently for each side', async () => {
  const { bot, setNow, setTrade, flush } = makeBot();
  setNow(30_000);
  setTrade('UP', 0.90);
  setTrade('DOWN', 0.90);

  setNow(30_500);
  setTrade('UP', 0.81);
  setTrade('DOWN', 0.80);
  await flush();
  assert.equal(bot.state.orders.length, 1);
  assert.equal(bot.state.orders[0].side, 'DOWN');

  setNow(31_000);
  setTrade('DOWN', 0.90);
  setNow(31_500);
  setTrade('DOWN', 0.34);
  await flush();
  assert.equal(bot.state.orders.length, 1);
});

test('every later qualifying WebSocket tick can trigger another buy', async () => {
  const { bot, window, setNow, setTrade, flush } = makeBot();
  setNow(30_000);
  setTrade('UP', 0.90);
  setNow(30_500);
  setTrade('UP', 0.80);
  await flush();
  setNow(31_000);
  setTrade('UP', 0.91);
  setNow(31_500);
  setTrade('UP', 0.81);
  await flush();
  assert.equal(bot.state.orders.length, 2);
  assert.equal(window.triggerCounts.UP, 2);
});

test('ignores a drop whose event gap exceeds one second and resumes from the next tick', async () => {
  const { bot, setNow, setTrade, flush } = makeBot();
  setNow(30_000);
  setTrade('UP', 0.90);
  setNow(31_001);
  setTrade('UP', 0.70);
  await flush();
  assert.equal(bot.state.orders.length, 0);

  setNow(31_500);
  setTrade('UP', 0.70);
  setNow(32_000);
  setTrade('UP', 0.60);
  await flush();
  assert.equal(bot.state.orders.length, 1);
});

test('market taker fee metadata is charged on entry and included in settlement P&L', async () => {
  const { bot, setNow, setTrade, flush } = makeBot();
  bot.market.feesEnabled = true;
  bot.market.feeSchedule = { rate: 0.05, exponent: 1 };
  setNow(30_000);
  setTrade('UP', 0.90);
  setNow(31_000);
  setTrade('UP', 0.80);
  await flush();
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
  const { bot, setNow, setTrade, flush } = makeBot();
  setNow(30_000);
  setTrade('UP', 0.90);
  setNow(31_000);
  setTrade('UP', 0.80);
  await flush();
  setNow(STRATEGY.windowMs);
  await bot.finishExpiredWindows(STRATEGY.windowMs);
  const snapshot = bot.snapshot(STRATEGY.windowMs);
  assert.equal(snapshot.account.closedCapital, 5000);
  assert.equal(snapshot.account.estimatedEquity, null);
  assert.equal(snapshot.account.floatingPnlComplete, false);
  assert.equal(snapshot.account.unmarkedPositions, 1);
  assert.equal(snapshot.positions[0].floatingPnl, null);
});

test('upgrades the sampling-mode ledger id without resetting cash or open positions', async () => {
  const { bot } = makeBot();
  const saved = structuredClone(bot.state);
  saved.strategyId = 'anyclaw-btc5m-last-trade-60-drop-10-paper-v1';
  saved.account.cash = 4321;
  saved.entrySequence = 7;
  saved.positions.push({
    id: 'existing-position',
    side: 'UP',
    status: 'OPEN',
    remainingShares: 100,
  });
  let persisted = null;
  bot.store = {
    load: () => structuredClone(saved),
    save: async (payload) => { persisted = payload; },
  };

  await bot.initialize();
  assert.equal(bot.state.strategyId, STRATEGY.id);
  assert.equal(bot.state.account.cash, 4321);
  assert.equal(bot.state.positions[0].id, 'existing-position');
  assert.equal(bot.state.historyReset.archived, false);
  assert.equal(bot.entrySequence, 7);
  assert.equal(persisted.account.cash, 4321);
});
