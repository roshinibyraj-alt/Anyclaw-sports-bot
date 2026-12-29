'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BtcSupertrendFlipBot = require('../btc-supertrend-flip-bot');
const { calculateSupertrend } = require('../supertrend-indicator');

const START = 1_800_000_000_000;

function makeBot(now = START + 10_000) {
  let clock = now;
  let feedFresh = true;
  let candles = [];
  const marketStart = Math.floor(now / 300_000) * 300_000;
  const market = {
    id: 'market-5m',
    slug: 'btc-updown-5m-test',
    title: 'Bitcoin Up or Down',
    start: marketStart,
    end: marketStart + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false,
  };
  const marketData = {
    getBtcMarket: async (start, windowMs) => {
      market.start = start;
      market.end = start + windowMs;
      market.id = `market-${start}`;
      market.slug = `btc-updown-5m-${start}`;
      return market;
    },
    getBook: async (tokenId) => tokenId === 'up-token'
      ? { bids: [{ price: 0.49, size: 1000 }], asks: [{ price: 0.5, size: 1000 }] }
      : { bids: [{ price: 0.49, size: 1000 }], asks: [{ price: 0.5, size: 1000 }] },
    getMarket: async () => null,
    resolvedWinner: () => null,
    connectMarketStream: () => ({ close() {} }),
  };
  const indicatorFeed = {
    get candles() { return candles; },
    start() {},
    stop() {},
    snapshot() {
      return {
        status: 'READY',
        dataFresh: feedFresh,
        historyStatus: 'READY',
        currentPrice: 100,
        messageAgeMs: 0,
        candleCount: 60,
        candles: [],
        currentCandle: null,
        latestClosedCandle: null,
      };
    },
  };
  const bot = new BtcSupertrendFlipBot({
    now: () => clock,
    marketData,
    indicatorFeed,
  });
  const window = bot.getOrCreateWindow(marketStart, now);
  window.marketId = market.id;
  window.marketSlug = market.slug;
  window.marketTitle = market.title;
  bot.market = market;
  bot.streamMarketId = market.id;
  bot.state.marketFeed.status = 'CONNECTED';
  const setBooks = (at, { upAsk = 0.5, upBid = 0.49, downAsk = 0.5, downBid = 0.49, size = 1000 } = {}) => {
    bot.applyBook('UP', {
      bids: [{ price: upBid, size }],
      asks: [{ price: upAsk, size }],
    }, at);
    bot.applyBook('DOWN', {
      bids: [{ price: downBid, size }],
      asks: [{ price: downAsk, size }],
    }, at);
  };
  return {
    bot,
    window,
    setBooks,
    setNow(value) { clock = value; },
    setFeedFresh(value) { feedFresh = value; },
    setCandles(value) { candles = value; },
  };
}

function candlesForTrend(latestEndAt, desiredTrend) {
  const closes = [];
  let close = 100;
  for (let index = 0; index < 12; index += 1) closes.push(close);
  for (let index = 0; index < 8; index += 1) {
    close += 2;
    closes.push(close);
  }
  if (desiredTrend === 'DOWN') {
    for (let index = 0; index < 12; index += 1) {
      close -= 2;
      closes.push(close);
    }
  }
  const finalEnd = Math.floor(latestEndAt / 10_000) * 10_000;
  return closes.map((value, index) => {
    const previous = index ? closes[index - 1] : value;
    const startAt = finalEnd - ((closes.length - index) * 10_000);
    return {
      startAt,
      endAt: startAt + 10_000,
      open: previous,
      high: Math.max(previous, value) + 0.3,
      low: Math.min(previous, value) - 0.3,
      close: value,
    };
  });
}

function flip(marker, trend, endAt = START + 10_000) {
  return {
    marker,
    trend,
    startAt: endAt - 10_000,
    endAt,
    close: 100,
    atr: 1,
    supertrend: 99,
  };
}

test('strategy starts with the agreed paper-only Supertrend settings and $10,000 capital', () => {
  const { bot } = makeBot();
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER ONLY');
  assert.equal(state.strategy.id, 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1');
  assert.equal(state.strategy.startingCapital, 10_000);
  assert.equal(state.strategy.sharesPerEntry, 300);
  assert.equal('allInBudgetUsd' in state.strategy, false);
  assert.match(state.strategy.entryRule, /exactly 300 shares/);
  assert.match(state.strategy.reversalRule, /new 300-share/);
  assert.equal('entryPriceMin' in state.strategy, false);
  assert.equal('entryPriceMax' in state.strategy, false);
  assert.equal(state.strategy.initialWindowDelayMs, 5000);
  assert.equal('entryCutoffMs' in state.strategy, false);
  assert.match(state.strategy.exitRule, /Do not sell positions during/);
  assert.equal(state.strategy.noIntraWindowSells, true);
  assert.equal(state.strategy.paperOnly, true);
  assert.equal(state.strategy.liveOrderSubmission, false);
  assert.equal(state.account.cash, 10_000);
});

test('window leaves the stale-candle state when Binance data becomes fresh', async () => {
  const { bot, window, setBooks, setFeedFresh } = makeBot();
  setFeedFresh(false);
  window.status = 'WAITING_FOR_BINANCE_CANDLES';
  await bot.tick(START + 10_000);
  assert.equal(window.status, 'WAITING_FOR_BINANCE_CANDLES');

  setFeedFresh(true);
  setBooks(START + 11_000);
  await bot.tick(START + 11_000);
  assert.equal(window.status, 'WATCHING_FOR_SUPERTREND_FLIP');
});

test('a new window carries the active Supertrend direction until a fresh flip updates it', async () => {
  const now = START + 300_000 + 10_000;
  const { bot, window, setBooks, setCandles } = makeBot(now);
  const previousWindowCandles = candlesForTrend(START + 300_000, 'UP');
  assert.equal(calculateSupertrend(previousWindowCandles).at(-1).trend, 'UP');
  setCandles(previousWindowCandles);
  setBooks(now);
  await bot.tick(now);

  assert.equal(window.carryForwardPending, false);
  assert.equal(window.lastSignal.source, 'CARRY_FORWARD');
  assert.equal(window.lastSignal.signalSide, 'UP');
  assert.equal(window.pendingSignal, null);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].entrySignal.source, 'CARRY_FORWARD');
  assert.equal(bot.state.positions[0].side, 'DOWN');

  bot.activationAt = now - 10_000;
  bot.state.lastProcessedCandleEndAt = now - 10_000;
  bot.processSignalRows(window, [flip('SELL', 'DOWN', now)], now);
  assert.equal(window.lastSignal.signalSide, 'DOWN');
  assert.equal(window.pendingSignal.entrySide, 'UP');
  setBooks(now + 1_000);
  await bot.processPendingActions(window, now + 1_000);
  assert.equal(bot.state.positions.length, 2);
  assert.deepEqual(bot.state.positions.map((position) => position.side), ['UP', 'DOWN']);
});

test('each fresh flip opens an opposite-side position without a price band', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000, { downAsk: 0.75 });
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].side, 'DOWN');
  assert.equal(bot.state.positions[0].allInAveragePrice, 0.75);
  assert.equal(bot.state.positions[0].remainingShares, 300);
  assert.equal(bot.state.positions[0].totalEntryCost, 225);

  setBooks(START + 20_000, { upAsk: 0.2, downAsk: 0.5 });
  bot.handleSignalFlip(window, flip('SELL', 'DOWN', START + 20_000), START + 20_000);
  await bot.processPendingActions(window, START + 20_000);
  assert.equal(bot.state.positions.length, 2);
  assert.equal(bot.state.positions[0].side, 'UP');
  assert.equal(bot.state.positions[0].allInAveragePrice, 0.2);
  assert.equal(bot.state.positions[0].remainingShares, 300);
  assert.equal(bot.state.positions[0].totalEntryCost, 60);
  assert.equal(bot.state.positions[1].status, 'OPEN');
  assert.equal(bot.state.orders.filter((order) => order.type === 'MARKETABLE_SELL').length, 0);
});

test('multiple fresh flips found in one feed update each get their own entry', async () => {
  const { bot, window, setBooks, setNow } = makeBot();
  const now = START + 30_000;
  setNow(now);
  setBooks(now);
  bot.activationAt = START + 10_000;
  bot.state.lastProcessedCandleEndAt = START + 10_000;
  bot.processSignalRows(window, [
    flip('BUY', 'UP', START + 20_000),
    flip('SELL', 'DOWN', START + 30_000),
  ], now);
  assert.equal(window.pendingSignals.length, 2);

  await bot.processPendingActions(window, now);
  assert.equal(bot.state.positions.length, 2);
  assert.deepEqual(bot.state.positions.map((position) => position.side), ['UP', 'DOWN']);
  assert.equal(window.pendingSignals.length, 0);
});

test('entry waits for the five-second window delay and fills exactly 300 shares', async () => {
  const { bot, window, setBooks, setNow } = makeBot(START + 4999);
  setBooks(START + 4999);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 4999);
  await bot.processPendingActions(window, START + 4999);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(window.status, 'WAITING_FOR_INITIAL_DELAY');

  setNow(START + 5000);
  setBooks(START + 5000);
  await bot.processPendingActions(window, START + 5000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].side, 'DOWN');
  assert.equal(bot.state.positions[0].remainingShares, 300);
  assert.equal(bot.state.positions[0].totalEntryCost, 150);
  assert.equal(bot.state.positions[0].requestedShares, 300);
  assert.equal(bot.state.orders[0].requestedShares, 300);
  assert.equal(bot.state.orders[0].status, 'FILLED_ALL_OR_NONE');
  assert.equal(bot.state.account.cash, 9850);
});

test('entry fills below the former minimum price without waiting for a price band', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000, { downAsk: 0.34 });
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].side, 'DOWN');
  assert.equal(bot.state.positions[0].remainingShares, 300);
  assert.equal(bot.state.positions[0].totalEntryCost, 102);
});

test('a fresh opposite signal adds a position instead of selling the previous one', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const original = bot.state.positions[0];
  assert.equal(original.side, 'DOWN');

  setBooks(START + 20_000, { downBid: 0.25, upAsk: 0.5 });
  bot.handleSignalFlip(window, flip('SELL', 'DOWN', START + 20_000), START + 20_000);
  await bot.processPendingActions(window, START + 20_000);

  assert.equal(original.status, 'OPEN');
  assert.equal(original.remainingShares, 300);
  assert.equal(original.realizedPnl, 0);
  assert.equal(bot.state.positions.length, 2);
  assert.equal(bot.state.positions[0].side, 'UP');
  assert.equal(bot.state.positions[0].status, 'OPEN');
  assert.equal(bot.state.orders.filter((order) => order.type === 'MARKETABLE_SELL').length, 0);
});

test('every separate flip adds an entry while all older positions remain open', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const original = bot.state.positions[0];

  setBooks(START + 20_000, { upAsk: 0.5, downAsk: 0.5, downBid: 0.55 });
  bot.handleSignalFlip(window, flip('SELL', 'DOWN', START + 20_000), START + 20_000);
  await bot.processPendingActions(window, START + 20_000);
  assert.equal(original.status, 'OPEN');
  assert.equal(original.remainingShares, 300);
  assert.equal(bot.state.positions.length, 2);
  assert.equal(bot.state.positions[0].side, 'UP');

  setBooks(START + 30_000, { downAsk: 0.5, upAsk: 0.5 });
  bot.handleSignalFlip(window, flip('BUY', 'UP', START + 30_000), START + 30_000);
  await bot.processPendingActions(window, START + 30_000);
  assert.equal(bot.state.positions.length, 3);
  assert.equal(bot.state.positions[0].side, 'DOWN');
  assert.equal(bot.state.positions.every((position) => position.status === 'OPEN'), true);
  assert.equal(bot.state.orders.filter((order) => order.type === 'MARKETABLE_SELL').length, 0);
});

test('price drops never trigger an intra-window hard stop sale', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];
  setBooks(START + 20_000, { downBid: 0.2 });
  assert.equal(bot.processHardStopExit(window, START + 20_000), false);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);
  assert.equal(bot.state.orders.filter((order) => order.type === 'MARKETABLE_SELL').length, 0);
});

test('very low bids do not create a hard-stop order or alter the position', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];

  bot.applyBook('DOWN', {
    bids: [{ price: 0.2, size: 100 }],
    asks: [{ price: 0.5, size: 1000 }],
  }, START + 20_000);
  assert.equal(bot.processHardStopExit(window, START + 20_000), false);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);

  bot.applyBook('DOWN', {
    bids: [{ price: 0.19, size: 1000 }],
    asks: [{ price: 0.5, size: 1000 }],
  }, START + 21_000);
  assert.equal(bot.processHardStopExit(window, START + 21_000), false);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);
});

test('best bid above $0.20 does not trigger the hard stop', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];

  setBooks(START + 20_000, { downBid: 0.21 });
  assert.equal(bot.processHardStopExit(window, START + 20_000), false);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);
  assert.equal(bot.state.orders.filter((order) => order.type === 'MARKETABLE_SELL').length, 0);
});

test('neither high bids nor pullbacks sell positions within the window', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];
  assert.equal(position.side, 'DOWN');

  setBooks(START + 20_000, { downBid: 0.81 });
  assert.equal(bot.processHighPricePullbackExit(window, START + 20_000), false);

  bot.handleSignalFlip(window, flip('SELL', 'DOWN', START + 21_000), START + 21_000);
  await bot.processPendingActions(window, START + 21_000);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);
  assert.equal(bot.state.positions.length, 2);

  setBooks(START + 30_000, { downBid: 0.71 });
  assert.equal(bot.processHighPricePullbackExit(window, START + 30_000), false);
  assert.equal(position.status, 'OPEN');

  setBooks(START + 31_000, { downBid: 0.7 });
  assert.equal(bot.processHighPricePullbackExit(window, START + 31_000), false);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);
  assert.equal(bot.state.orders.filter((order) => order.type === 'MARKETABLE_SELL').length, 0);
});

test('pullback price levels do not sell positions', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000, { downAsk: 0.69 });
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];
  assert.equal(position.allInAveragePrice, 0.69);
  const sharesBeforeExit = position.remainingShares;

  setBooks(START + 20_000, { downBid: 0.81 });
  bot.processHighPricePullbackExit(window, START + 20_000);
  setBooks(START + 21_000, { downBid: 0.68 });
  assert.equal(bot.processHighPricePullbackExit(window, START + 21_000), false);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, sharesBeforeExit);
  assert.equal(bot.state.orders.filter((order) => order.type === 'MARKETABLE_SELL').length, 0);
});

test('pullback price bands never trigger a sale, including at formerly eligible prices', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];

  setBooks(START + 20_000, { downBid: 0.82 });
  bot.processHighPricePullbackExit(window, START + 20_000);
  setBooks(START + 21_000, { downBid: 0.64 });
  assert.equal(bot.processHighPricePullbackExit(window, START + 21_000), false);
  assert.equal(position.status, 'OPEN');

  bot.applyBook('DOWN', {
    bids: [{ price: 0.68, size: 100 }],
    asks: [{ price: 0.5, size: 1000 }],
  }, START + 22_000);
  assert.equal(bot.processHighPricePullbackExit(window, START + 22_000), false);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);

  bot.applyBook('DOWN', {
    bids: [{ price: 0.74, size: 1000 }],
    asks: [{ price: 0.5, size: 1000 }],
  }, START + 23_000);
  assert.equal(bot.processHighPricePullbackExit(window, START + 23_000), false);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);
});

test('even the former hard-stop price does not trigger an intra-window sale', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];

  setBooks(START + 20_000, { downBid: 0.81 });
  bot.processHighPricePullbackExit(window, START + 20_000);
  setBooks(START + 21_000, { downBid: 0.2 });
  assert.equal(bot.processHardStopExit(window, START + 21_000), false);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);
});

test('a stale feed does not cause an intra-window sale', async () => {
  const { bot, window, setBooks, setFeedFresh } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];

  bot.marketData.getBook = async (tokenId) => tokenId === 'down-token'
    ? { bids: [{ price: 0.2, size: 1000 }], asks: [{ price: 0.21, size: 1000 }] }
    : { bids: [{ price: 0.49, size: 1000 }], asks: [{ price: 0.5, size: 1000 }] };
  setFeedFresh(false);
  await bot.tick(START + 20_000);

  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);
});

test('fresh entries can trigger at 4:30 and 4:59 but not after window end', async () => {
  for (const elapsed of [270_000, 299_999]) {
    const now = START + elapsed;
    const { bot, window, setBooks, setNow } = makeBot(now);
    setNow(now);
    setBooks(now, { downAsk: 0.75 });
    bot.handleSignalFlip(window, flip('BUY', 'UP', now), now);
    await bot.processPendingActions(window, now);
    assert.equal(bot.state.positions.length, 1);
    assert.equal(bot.state.positions[0].side, 'DOWN');
  }

  const now = START + 299_999;
  const { bot, window, setBooks, setNow } = makeBot(now);
  setNow(now);
  setBooks(now);
  bot.handleSignalFlip(window, flip('BUY', 'UP', now), now);
  await bot.processPendingActions(window, now);
  assert.equal(bot.state.positions.length, 1);
  setNow(START + 300_000);
  await bot.processPendingActions(window, START + 300_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(window.pendingSignal, null);
});

test('all-or-none plan uses asks above the former maximum and leaves the book unchanged', () => {
  const book = {
    asks: [
      { price: 0.5, size: 200, availableSize: 200 },
      { price: 0.71, size: 1000, availableSize: 1000 },
    ],
  };
  const plan = BtcSupertrendFlipBot.fixedShareBuyPlan(book, 300, {
    rate: 0,
    exponent: 1,
    source: 'test',
  });
  assert.ok(plan);
  assert.equal(plan.shares, 300);
  assert.equal(plan.notional, 171);
  assert.equal(plan.totalCost, 171);
  assert.equal(plan.fills.length, 2);
  assert.equal(book.asks[0].availableSize, 200);
  assert.equal(book.asks[1].availableSize, 1000);
});

test('a fixed 300-share entry includes its actual taker fees in cash cost', () => {
  const plan = BtcSupertrendFlipBot.fixedShareBuyPlan({
    asks: [{ price: 0.5, size: 1000, availableSize: 1000 }],
  }, 300, { rate: 0.05, exponent: 1, source: 'test' });
  assert.ok(plan);
  assert.equal(plan.shares, 300);
  assert.equal(plan.notional, 150);
  assert.ok(plan.totalCost > plan.notional);
  assert.ok(plan.fees > 0);
  assert.equal(plan.totalCost, plan.notional + plan.fees);
});

test('fixed-share entries do not partially fill when visible depth is short', () => {
  const plan = BtcSupertrendFlipBot.fixedShareBuyPlan({
    asks: [{ price: 0.5, size: 299, availableSize: 299 }],
  }, 300, { rate: 0, exponent: 1, source: 'test' });
  assert.equal(plan, null);
});

test('fixed-share entry waits when cash cannot cover all shares and fees', async () => {
  const { bot, window, setBooks } = makeBot();
  bot.state.account.cash = 149;
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(window.status, 'WAITING_FOR_PAPER_CASH');
  assert.match(window.entryBlockedReason, /all 300 shares/i);
});
