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

test('strategy starts with the agreed paper-only Supertrend settings and $2,000 capital', () => {
  const { bot } = makeBot();
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER ONLY');
  assert.equal(state.strategy.id, 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1');
  assert.equal(state.strategy.startingCapital, 2000);
  assert.equal(state.strategy.allInBudgetUsd, 150);
  assert.equal(state.strategy.entryPriceMin, 0.35);
  assert.equal(state.strategy.entryPriceMax, 0.7);
  assert.equal(state.strategy.initialWindowDelayMs, 5000);
  assert.equal(state.strategy.entryCutoffMs, 210_000);
  assert.equal(state.strategy.hardStopBestBid, 0.2);
  assert.equal(state.strategy.paperOnly, true);
  assert.equal(state.strategy.liveOrderSubmission, false);
  assert.equal(state.account.cash, 2000);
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

test('the active Supertrend direction carries into consecutive windows until it changes', async () => {
  for (const trend of ['UP', 'DOWN']) {
    const firstWindowNow = START + 300_000 + 10_000;
    const { bot, setBooks, setNow, setCandles } = makeBot(firstWindowNow);
    const firstWindowStart = Math.floor(firstWindowNow / 300_000) * 300_000;
    const entrySide = trend === 'UP' ? 'DOWN' : 'UP';

    for (let windowIndex = 0; windowIndex < 2; windowIndex += 1) {
      const now = firstWindowNow + windowIndex * 300_000;
      setNow(now);
      const candles = candlesForTrend(now, trend);
      assert.equal(calculateSupertrend(candles).at(-1).trend, trend);
      setCandles(candles);
      setBooks(now);
      bot.state.lastProcessedCandleEndAt = now;
      await bot.tick(now);

      const windowStart = firstWindowStart + windowIndex * 300_000;
      const window = bot.state.windows.find((item) => item.start === windowStart);
      const position = bot.state.positions.find((item) => item.windowStart === windowStart);
      assert.equal(window.lastSignal.source, 'CARRY_FORWARD');
      assert.equal(window.lastSignal.signalSide, trend);
      assert.equal(window.lastSignal.entrySide, entrySide);
      assert.equal(position.side, entrySide);
      assert.equal(position.requestedBudgetUsd, 150);
    }
    assert.equal(bot.state.positions.length, 2);
    assert.equal(bot.state.positions.every((position) => position.side === entrySide), true);
  }
});

test('each confirmed flip targets the opposite side and a later flip replaces a waiting entry', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000, { downAsk: 0.75 });
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  assert.equal(window.pendingSignal.entrySide, 'DOWN');
  await bot.processPendingActions(window, START + 10_000);
  assert.equal(window.status, 'WAITING_FOR_ENTRY_BAND');
  assert.equal(bot.state.positions.length, 0);

  bot.handleSignalFlip(window, flip('SELL', 'DOWN', START + 20_000), START + 20_000);
  assert.equal(window.pendingSignal.entrySide, 'UP');
  setBooks(START + 20_000, { upAsk: 0.5, downAsk: 0.5 });
  await bot.processPendingActions(window, START + 20_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].side, 'UP');
  assert.equal(bot.state.positions[0].requestedBudgetUsd, 150);
  assert.equal(bot.state.positions[0].totalEntryCost, 150);
});

test('entry waits for the five-second window delay and fills the whole $150 all-in budget', async () => {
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
  assert.equal(bot.state.orders[0].status, 'FILLED_ALL_OR_NONE');
  assert.equal(bot.state.account.cash, 1850);
});

test('entry waits below $0.35 and fills when the ask reaches the inclusive lower boundary', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000, { downAsk: 0.34 });
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(window.status, 'WAITING_FOR_ENTRY_BAND');

  setBooks(START + 11_000, { downAsk: 0.35 });
  await bot.processPendingActions(window, START + 11_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].side, 'DOWN');
  assert.equal(bot.state.positions[0].totalEntryCost, 150);
});

test('a reversal sells the old side outside the entry band before buying the new side', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const original = bot.state.positions[0];
  assert.equal(original.side, 'DOWN');

  setBooks(START + 20_000, { downBid: 0.25, upAsk: 0.5 });
  bot.handleSignalFlip(window, flip('SELL', 'DOWN', START + 20_000), START + 20_000);
  assert.equal(window.pendingExitPositionId, original.id);
  await bot.processPendingActions(window, START + 20_000);

  assert.equal(original.status, 'FLIP_EXIT');
  assert.equal(original.exitAveragePrice, 0.25);
  assert.equal(original.realizedPnl, -75);
  assert.equal(bot.state.positions.length, 2);
  assert.equal(bot.state.positions[0].side, 'UP');
  assert.equal(bot.state.positions[0].status, 'OPEN');
  const sell = bot.state.orders.find((order) => order.type === 'MARKETABLE_SELL');
  assert.equal(sell.status, 'FILLED');
  assert.equal(sell.fills[0].price, 0.25);
});

test('a partial reversal sale blocks the new entry until the old side is fully closed', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const original = bot.state.positions[0];

  bot.applyBook('DOWN', {
    bids: [{ price: 0.21, size: 100 }],
    asks: [{ price: 0.5, size: 1000 }],
  }, START + 20_000);
  bot.handleSignalFlip(window, flip('SELL', 'DOWN', START + 20_000), START + 20_000);
  await bot.processPendingActions(window, START + 20_000);
  assert.equal(original.remainingShares, 200);
  assert.equal(original.status, 'OPEN');
  assert.equal(bot.state.positions.length, 1);
  assert.equal(window.status, 'REVERSAL_EXIT_PENDING');

  bot.applyBook('DOWN', {
    bids: [{ price: 0.22, size: 1000 }],
    asks: [{ price: 0.5, size: 1000 }],
  }, START + 21_000);
  bot.applyBook('UP', {
    bids: [{ price: 0.49, size: 1000 }],
    asks: [{ price: 0.5, size: 1000 }],
  }, START + 21_000);
  await bot.processPendingActions(window, START + 21_000);
  assert.equal(original.status, 'FLIP_EXIT');
  assert.equal(bot.state.positions.length, 2);
  assert.equal(bot.state.positions[0].side, 'UP');
  assert.equal(bot.state.positions[0].status, 'OPEN');
});

test('hard stop triggers at a $0.20 position-side best bid and sells visible depth', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];
  setBooks(START + 20_000, { downBid: 0.2 });
  assert.equal(bot.processHardStopExit(window, START + 20_000), true);
  assert.equal(position.status, 'STOP_LOSS_EXIT');
  assert.equal(position.remainingShares, 0);
  assert.equal(position.exitReason, 'HARD_STOP_LOSS');
  assert.equal(position.exitAveragePrice, 0.2);
  assert.equal(bot.state.trades[0].outcome, 'STOP_LOSS_EXIT');
  const sell = bot.state.orders.find((order) => order.type === 'MARKETABLE_SELL');
  assert.equal(sell.status, 'FILLED');
  assert.equal(sell.exitReason, 'HARD_STOP_LOSS');
  assert.equal(sell.fills[0].price, 0.2);
});

test('hard stop remains latched through partial bid depth until the position is closed', async () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 10_000);
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  const position = bot.state.positions[0];

  bot.applyBook('DOWN', {
    bids: [{ price: 0.2, size: 100 }],
    asks: [{ price: 0.5, size: 1000 }],
  }, START + 20_000);
  assert.equal(bot.processHardStopExit(window, START + 20_000), true);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 200);
  assert.equal(window.pendingExitReason, 'HARD_STOP_LOSS');

  bot.applyBook('DOWN', {
    bids: [{ price: 0.19, size: 1000 }],
    asks: [{ price: 0.5, size: 1000 }],
  }, START + 21_000);
  assert.equal(bot.processHardStopExit(window, START + 21_000), true);
  assert.equal(position.status, 'STOP_LOSS_EXIT');
  assert.equal(position.remainingShares, 0);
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

test('hard stop runs even when the Binance signal feed is stale', async () => {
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

  assert.equal(position.status, 'STOP_LOSS_EXIT');
  assert.equal(position.remainingShares, 0);
});

test('new entries remain allowed just before 3:30 and stop at the cutoff', async () => {
  const nearCutoff = START + 210_000 - 1;
  const { bot: beforeBot, window: beforeWindow, setBooks: setBeforeBooks, setNow: setBeforeNow } = makeBot(nearCutoff);
  setBeforeNow(nearCutoff);
  setBeforeBooks(nearCutoff);
  beforeBot.handleSignalFlip(beforeWindow, flip('BUY', 'UP', nearCutoff), nearCutoff);
  await beforeBot.processPendingActions(beforeWindow, nearCutoff);
  assert.equal(beforeBot.state.positions.length, 1);

  const { bot, window, setBooks, setNow } = makeBot();
  setBooks(START + 10_000, { downAsk: 0.75 });
  bot.handleSignalFlip(window, flip('BUY', 'UP'), START + 10_000);
  await bot.processPendingActions(window, START + 10_000);
  assert.equal(window.pendingSignal.entrySide, 'DOWN');

  setNow(START + 210_000);
  setBooks(START + 210_000, { downAsk: 0.5 });
  await bot.processPendingActions(window, START + 210_000);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(window.pendingSignal, null);
  assert.equal(window.entryCutoffReached, true);
  assert.equal(window.status, 'ENTRY_CUTOFF_REACHED');
});

test('all-or-none plan rejects insufficient band depth without consuming the book', () => {
  const book = {
    asks: [
      { price: 0.5, size: 200, availableSize: 200 },
      { price: 0.71, size: 1000, availableSize: 1000 },
    ],
  };
  const plan = BtcSupertrendFlipBot.allInBuyPlan(book, 150, {
    rate: 0,
    exponent: 1,
    source: 'test',
  });
  assert.equal(plan, null);
  assert.equal(book.asks[0].availableSize, 200);
  assert.equal(book.asks[1].availableSize, 1000);
});

test('all-in entry budgeting reserves taker fees inside the $150 cap', () => {
  const plan = BtcSupertrendFlipBot.allInBuyPlan({
    asks: [{ price: 0.5, size: 1000, availableSize: 1000 }],
  }, 150, { rate: 0.05, exponent: 1, source: 'test' });
  assert.ok(plan);
  assert.ok(plan.totalCost <= 150);
  assert.ok(plan.totalCost >= 149.99);
  assert.ok(plan.shares < 300);
  assert.equal(plan.totalCost, plan.notional + plan.fees);
});
