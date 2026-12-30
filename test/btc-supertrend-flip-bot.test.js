'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BtcDipRecoveryBot = require('../btc-supertrend-flip-bot');

const START = 1_800_000_000_000;

function makeBot() {
  let clock = START + 10_000;
  const marketStart = Math.floor(clock / 300_000) * 300_000;
  const books = {
    UP: { bids: [{ price: 0.49, size: 2000 }], asks: [{ price: 0.50, size: 2000 }] },
    DOWN: { bids: [{ price: 0.49, size: 2000 }], asks: [{ price: 0.50, size: 2000 }] },
  };
  const market = {
    id: `market-${marketStart}`,
    slug: `btc-updown-5m-${marketStart}`,
    title: 'Bitcoin Up or Down',
    start: marketStart,
    end: marketStart + 300_000,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: false,
  };
  const marketData = {
    getBtcMarket: async () => market,
    getBook: async (tokenId) => structuredClone(tokenId === 'up-token' ? books.UP : books.DOWN),
    getMarket: async () => null,
    resolvedWinner: () => null,
    connectMarketStream: () => ({ close() {} }),
  };
  const bot = new BtcDipRecoveryBot({ now: () => clock, marketData });
  const window = bot.getOrCreateWindow(marketStart, clock);
  window.marketId = market.id;
  window.marketSlug = market.slug;
  window.marketTitle = market.title;
  bot.market = market;
  bot.streamMarketId = market.id;
  bot.state.marketFeed.status = 'CONNECTED';

  function applyBook(side, at, { bid = 0.49, ask = 0.50, bidSize = 2000, askSize = 2000 } = {}) {
    const record = {
      bids: bid == null ? [] : [{ price: bid, size: bidSize }],
      asks: ask == null ? [] : [{ price: ask, size: askSize }],
    };
    books[side] = structuredClone(record);
    bot.applyBook(side, record, at);
  }

  function setBooks(at, {
    upAsk = 0.50,
    upBid = 0.49,
    downAsk = 0.50,
    downBid = 0.49,
    upAskSize = 2000,
    downAskSize = 2000,
    upBidSize = 2000,
    downBidSize = 2000,
  } = {}) {
    applyBook('UP', at, { bid: upBid, ask: upAsk, bidSize: upBidSize, askSize: upAskSize });
    applyBook('DOWN', at, { bid: downBid, ask: downAsk, bidSize: downBidSize, askSize: downAskSize });
  }

  function setNow(value) {
    clock = value;
  }

  return { bot, window, setBooks, applyBook, setNow, marketStart };
}

function dipAndTrigger(bot, window, side, dipAsk, triggerAsk, dipAt = START + 31_000, options = {}) {
  const recoveryAt = dipAt + 1000;
  const dipBooks = side === 'UP'
    ? { upAsk: dipAsk, downAsk: 0.50 }
    : { upAsk: 0.50, downAsk: dipAsk };
  bot.applyBook('UP', { bids: [{ price: 0.49, size: 2000 }], asks: [{ price: dipBooks.upAsk, size: 2000 }] }, dipAt);
  bot.applyBook('DOWN', { bids: [{ price: 0.49, size: 2000 }], asks: [{ price: dipBooks.downAsk, size: 2000 }] }, dipAt);
  bot.observeDipLevels(window, dipAt);

  const recoveryBooks = side === 'UP'
    ? { upAsk: triggerAsk, downAsk: 0.50 }
    : { upAsk: 0.50, downAsk: triggerAsk };
  bot.applyBook('UP', {
    bids: [{ price: 0.49, size: 2000 }],
    asks: [{ price: recoveryBooks.upAsk, size: side === 'UP' ? options.askSize ?? 2000 : 2000 }],
  }, recoveryAt);
  bot.applyBook('DOWN', {
    bids: [{ price: 0.49, size: 2000 }],
    asks: [{ price: recoveryBooks.downAsk, size: side === 'DOWN' ? options.askSize ?? 2000 : 2000 }],
  }, recoveryAt);
  bot.now = () => recoveryAt;
  bot.processDipRecoveryEntries(window, recoveryAt);
  return recoveryAt;
}

function dipAndRecover(bot, window, side, dipAsk, triggerAsk, dipAt = START + 31_000, options = {}) {
  const triggerAt = dipAndTrigger(bot, window, side, dipAsk, triggerAsk, dipAt, options);
  const fillAt = triggerAt + 1000;
  const fillBook = {
    bids: [{ price: 0.49, size: 2000 }],
    asks: [{ price: 0.50, size: options.fillAskSize ?? 2000 }],
  };
  bot.applyBook(side, fillBook, fillAt);
  bot.now = () => fillAt;
  bot.processDipRecoveryEntries(window, fillAt);
  return fillAt;
}

test('strategy is paper-only and exposes the independent entry and stop rules', () => {
  const { bot } = makeBot();
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER ONLY');
  assert.equal(state.strategy.id, 'anyclaw-btc5m-independent-dip-recovery-limit-050-stop-020-paper-v5');
  assert.equal(state.strategy.startingCapital, 10_000);
  assert.equal(state.account.cash, 10_000);
  assert.equal(state.strategy.entryStartDelayMs, 30_000);
  assert.equal(state.strategy.dipThreshold, 0.40);
  assert.equal(state.strategy.recoveryTriggerAsk, 0.70);
  assert.equal(state.strategy.limitBuyPrice, 0.50);
  assert.equal(state.strategy.sharesPerEntry, 300);
  assert.equal(state.strategy.maxEntriesPerWindow, 2);
  assert.equal(state.strategy.maxEntriesPerSide, 1);
  assert.equal(state.strategy.stopLossBestBid, 0.20);
  assert.match(state.strategy.sideLockRule, /Disabled/);
  assert.match(state.strategy.executionRule, /resting paper limit buy at \$0.50/);
  assert.match(state.strategy.exitRule, /at or below \$0.20/);
  assert.equal(state.strategy.liveOrderSubmission, false);
  assert.deepEqual(BtcDipRecoveryBot.DIP_LEVELS.map(({ threshold, shares }) => [threshold, shares]), [
    [0.40, 300],
  ]);
});

test('dip monitoring starts at open; the resting limit trigger cannot post before 30 seconds', () => {
  const { bot, window, setBooks, setNow } = makeBot();
  setBooks(START + 10_000, { upAsk: 0.39 });
  bot.observeDipLevels(window, START + 10_000);
  assert.equal(window.dipLevels.UP[0].state, 'ARMED');

  setBooks(START + 29_999, { upAsk: 0.71 });
  setNow(START + 29_999);
  bot.processDipRecoveryEntries(window, START + 29_999);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(bot.state.orders.length, 0);

  setBooks(START + 30_000, { upAsk: 0.71 });
  setNow(START + 30_000);
  bot.processDipRecoveryEntries(window, START + 30_000);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(bot.state.orders[0].type, 'LIMIT_BUY');
  assert.equal(bot.state.orders[0].limitPrice, 0.50);
  assert.equal(bot.state.orders[0].status, 'OPEN');
  assert.equal(window.dipLevels.UP[0].state, 'LIMIT_ORDER_OPEN');

  setBooks(START + 31_000, { upAsk: 0.50 });
  setNow(START + 31_000);
  bot.processDipRecoveryEntries(window, START + 31_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].openedAt, START + 31_000);
  assert.equal(bot.state.positions[0].averageEntryPrice, 0.50);
});

test('a CLOB recovery tick posts the resting limit without waiting for the polling cycle', () => {
  const { bot, window, setBooks, setNow } = makeBot();
  const dipAt = START + 15_000;
  setBooks(dipAt, { upAsk: 0.39 });
  bot.observeDipLevels(window, dipAt);

  const entryAt = START + 31_000;
  setBooks(entryAt, { upAsk: 0.70 });
  setNow(entryAt);
  bot.handleMarketMessage({
    event_type: 'book',
    asset_id: 'up-token',
    bids: [{ price: '0.69', size: '1000' }],
    asks: [{ price: '0.70', size: '1000' }],
  });
  assert.equal(bot.state.positions.length, 0);
  assert.equal(bot.state.orders.length, 1);
  assert.equal(bot.state.orders[0].side, 'UP');
  assert.equal(bot.state.orders[0].status, 'OPEN');
  assert.equal(bot.state.orders[0].limitPrice, 0.50);
  assert.equal(window.entryCount, 0);
});

test('the recovery trigger is $0.70 or higher with no upper price band', () => {
  for (const [ask, expected] of [
    [0.6999, 0],
    [0.70, 1],
    [0.72, 1],
    [0.7201, 1],
    [0.99, 1],
  ]) {
    const { bot, window } = makeBot();
    dipAndRecover(bot, window, 'UP', 0.39, ask);
    assert.equal(bot.state.positions.length, expected, `ask ${ask}`);
    if (expected) {
      assert.equal(bot.state.positions[0].shares, 300);
      assert.equal(bot.state.positions[0].averageEntryPrice, 0.50);
    }
  }
});

test('a dip must be strictly below $0.40 before the same side can post a recovery limit', () => {
  const atThreshold = makeBot();
  dipAndRecover(atThreshold.bot, atThreshold.window, 'UP', 0.40, 0.71);
  assert.equal(atThreshold.window.dipLevels.UP[0].state, 'WAITING_FOR_DIP');
  assert.equal(atThreshold.bot.state.positions.length, 0);

  const noDip = makeBot();
  noDip.bot.applyBook('UP', { bids: [{ price: 0.69, size: 1000 }], asks: [{ price: 0.71, size: 1000 }] }, START + 31_000);
  noDip.bot.processDipRecoveryEntries(noDip.window, START + 31_000);
  assert.equal(noDip.bot.state.positions.length, 0);
});

test('resting limit waits for full 300-share ask depth at or below $0.50, then records its limit price', () => {
  const { bot, window, applyBook, setNow } = makeBot();
  const dipAt = START + 31_000;
  applyBook('UP', dipAt, { ask: 0.39 });
  bot.observeDipLevels(window, dipAt);

  const triggerAt = dipAt + 1000;
  applyBook('UP', triggerAt, { bid: 0.69, ask: 0.70 });
  applyBook('DOWN', triggerAt, { ask: 0.50 });
  setNow(triggerAt);
  bot.processDipRecoveryEntries(window, triggerAt);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(bot.state.orders[0].status, 'OPEN');
  assert.equal(window.dipLevels.UP[0].state, 'LIMIT_ORDER_OPEN');

  const aboveLimitAt = triggerAt + 500;
  applyBook('UP', aboveLimitAt, { ask: 0.51 });
  setNow(aboveLimitAt);
  bot.processDipRecoveryEntries(window, aboveLimitAt);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(bot.state.orders[0].status, 'OPEN');

  const firstTouchAt = triggerAt + 1000;
  bot.applyBook('UP', {
    bids: [{ price: 0.49, size: 1000 }],
    asks: [{ price: 0.50, size: 200 }, { price: 0.49, size: 99 }],
  }, firstTouchAt);
  setNow(firstTouchAt);
  bot.processDipRecoveryEntries(window, firstTouchAt);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(window.dipLevels.UP[0].state, 'LIMIT_ORDER_OPEN');
  assert.match(window.dipLevels.UP[0].blockedReason, /full 300-share ask depth/);

  const fillAt = firstTouchAt + 1000;
  bot.applyBook('UP', {
    bids: [{ price: 0.49, size: 1000 }],
    asks: [{ price: 0.50, size: 200 }, { price: 0.49, size: 100 }],
  }, fillAt);
  setNow(fillAt);
  bot.processDipRecoveryEntries(window, fillAt);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].shares, 300);
  assert.equal(bot.state.positions[0].averageEntryPrice, 0.50);
  assert.equal(bot.state.orders[0].limitPrice, 0.50);
  assert.equal(bot.state.orders[0].fills[1].price, 0.50);
  assert.equal(bot.state.orders[0].status, 'FILLED');
});

test('UP and DOWN may each enter once in the same window; a filled side cannot re-enter', () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.70);
  dipAndRecover(bot, window, 'DOWN', 0.38, 0.72, START + 34_000);

  assert.equal(bot.state.positions.length, 2);
  assert.deepEqual(
    bot.state.positions.map((position) => [position.entryNumberInWindow, position.side, position.shares])
      .sort((a, b) => a[0] - b[0]),
    [[1, 'UP', 300], [2, 'DOWN', 300]],
  );
  assert.equal(window.entryCount, 2);
  assert.deepEqual(window.entriesBySide, { UP: 1, DOWN: 1 });

  setBooks(START + 38_000, { upAsk: 0.39, downAsk: 0.50 });
  bot.observeDipLevels(window, START + 38_000);
  setBooks(START + 39_000, { upAsk: 0.71 });
  bot.now = () => START + 39_000;
  bot.processDipRecoveryEntries(window, START + 39_000);
  assert.equal(bot.state.positions.length, 2);
  assert.equal(window.triggerCounts.UP, 1);
  assert.equal(window.triggerCounts.DOWN, 1);
});

test('best bid above $0.20 does not stop; at $0.20 it sells at observed bid prices', () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.70);
  const position = bot.state.positions[0];

  setBooks(START + 35_000, { upBid: 0.21, upAsk: 0.22 });
  bot.checkStopLosses(window, START + 35_000);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.stopLossTriggeredAt, null);

  setBooks(START + 36_000, { upBid: 0.20, upAsk: 0.21, upBidSize: 300 });
  bot.checkStopLosses(window, START + 36_000);
  assert.equal(position.status, 'STOP_LOSS');
  assert.equal(position.remainingShares, 0);
  assert.equal(position.exitPrice, 0.20);
  assert.equal(position.exitReason, 'STOP_LOSS_BEST_BID_AT_OR_BELOW_020');
  assert.equal(position.realizedPnl, -90);
  assert.equal(bot.state.account.cash, 9_910);
  assert.equal(bot.state.orders[0].type, 'MARKETABLE_SELL');
  assert.equal(bot.state.orders[0].status, 'FILLED');
  assert.equal(bot.state.trades[0].entryNumberInWindow, 1);
});

test('a stop gap fills at actual lower bids, and a depth-short stop retries remaining shares', () => {
  const { bot, window, applyBook } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.70);
  const position = bot.state.positions[0];

  applyBook('UP', START + 35_000, { bid: 0.18, ask: 0.19, bidSize: 100 });
  bot.checkStopLosses(window, START + 35_000);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 200);
  assert.equal(position.stopLossState, 'TRIGGERED_PARTIAL');
  assert.equal(bot.state.orders[0].status, 'PARTIALLY_FILLED');
  assert.equal(bot.state.trades.length, 0);

  applyBook('UP', START + 36_000, { bid: 0.17, ask: 0.18, bidSize: 200 });
  bot.checkStopLosses(window, START + 36_000);
  assert.equal(position.status, 'STOP_LOSS');
  assert.equal(position.remainingShares, 0);
  assert.ok(Math.abs(position.exitPrice - ((100 * 0.18 + 200 * 0.17) / 300)) < 1e-6);
  assert.equal(bot.state.orders[0].status, 'FILLED');
  assert.equal(bot.state.trades.length, 1);
});

test('an unsold position waits for official resolution at the end of the window', async () => {
  const { bot, window } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.70);
  const position = bot.state.positions[0];
  await bot.finishExpiredWindows(window.end);
  assert.equal(position.status, 'PENDING_RESOLUTION');
  assert.equal(position.remainingShares, 300);
  assert.equal(window.closedAt, window.end);
});

test('an unfilled resting limit expires and is cancelled when the five-minute window ends', async () => {
  const { bot, window } = makeBot();
  dipAndTrigger(bot, window, 'UP', 0.39, 0.70);
  assert.equal(bot.state.orders[0].status, 'OPEN');
  assert.equal(bot.state.positions.length, 0);

  await bot.finishExpiredWindows(window.end);
  assert.equal(bot.state.orders[0].status, 'CANCELLED');
  assert.equal(window.dipLevels.UP[0].state, 'EXPIRED');
  assert.equal(bot.state.positions.length, 0);
});

test('dashboard win rates separate first and second entries by their total realized P&L', () => {
  const { bot, window } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.70);
  dipAndRecover(bot, window, 'DOWN', 0.39, 0.70, START + 34_000);
  const first = bot.state.positions.find((position) => position.entryNumberInWindow === 1);
  const second = bot.state.positions.find((position) => position.entryNumberInWindow === 2);

  bot.finalizePositionResolution(first, 'UP', START + 200_000);
  bot.finalizePositionResolution(second, 'UP', START + 200_001);
  const account = bot.snapshot().account;
  assert.deepEqual(account.entryWinRates.first, {
    closedTrades: 1, wins: 1, losses: 0, breakeven: 0, winRate: 100,
  });
  assert.deepEqual(account.entryWinRates.second, {
    closedTrades: 1, wins: 0, losses: 1, breakeven: 0, winRate: 0,
  });
  assert.equal(bot.state.trades.find((trade) => trade.entryNumberInWindow === 1).realizedPnl, 150);
  assert.equal(bot.state.trades.find((trade) => trade.entryNumberInWindow === 2).realizedPnl, -150);
});

test('dip state, entry number, and the second-side allowance survive a restart', async () => {
  const { bot, window } = makeBot();
  dipAndRecover(bot, window, 'DOWN', 0.39, 0.70);
  const saved = structuredClone(bot.state);
  const restored = new BtcDipRecoveryBot({
    now: () => START + 33_000,
    marketData: {
      getBtcMarket: async () => null,
      getBook: async () => ({ bids: [], asks: [] }),
      connectMarketStream: () => ({ close() {} }),
    },
    store: { load: () => saved, save() {} },
  });
  await restored.initialize();
  assert.equal(restored.state.windows[0].dipLevels.DOWN[0].state, 'FILLED');
  assert.equal(restored.state.windows[0].entryCount, 1);
  assert.deepEqual(restored.state.windows[0].entriesBySide, { UP: 0, DOWN: 1 });
  assert.equal(restored.state.positions[0].entryNumberInWindow, 1);
  assert.equal(restored.state.positions[0].side, 'DOWN');
});
