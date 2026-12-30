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

  const entryAsk = options.entryAsk ?? 0.50;
  const recoveryBooks = side === 'UP'
    ? { upAsk: triggerAsk, downAsk: entryAsk }
    : { upAsk: entryAsk, downAsk: triggerAsk };
  const oppositeSide = side === 'UP' ? 'DOWN' : 'UP';
  bot.applyBook('UP', {
    bids: [{ price: 0.49, size: 2000 }],
    asks: [{ price: recoveryBooks.upAsk, size: oppositeSide === 'UP' ? options.askSize ?? 2000 : 2000 }],
  }, recoveryAt);
  bot.applyBook('DOWN', {
    bids: [{ price: 0.49, size: 2000 }],
    asks: [{ price: recoveryBooks.downAsk, size: oppositeSide === 'DOWN' ? options.askSize ?? 2000 : 2000 }],
  }, recoveryAt);
  bot.now = () => recoveryAt;
  bot.processDipRecoveryEntries(window, recoveryAt);
  return recoveryAt;
}

function dipAndRecover(bot, window, side, dipAsk, triggerAsk, dipAt = START + 31_000, options = {}) {
  return dipAndTrigger(bot, window, side, dipAsk, triggerAsk, dipAt, options);
}

test('strategy is paper-only and exposes opposite-side entry and settlement-only exit rules', () => {
  const { bot } = makeBot();
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER ONLY');
  assert.equal(state.strategy.id, 'anyclaw-btc5m-dip-recovery-opposite-immediate-no-stop-paper-v6');
  assert.equal(state.strategy.startingCapital, 10_000);
  assert.equal(state.account.cash, 10_000);
  assert.equal(state.strategy.entryStartDelayMs, 30_000);
  assert.equal(state.strategy.dipThreshold, 0.40);
  assert.equal(state.strategy.recoveryTriggerAsk, 0.70);
  assert.equal(state.strategy.sharesPerEntry, 300);
  assert.equal(state.strategy.maxEntriesPerWindow, 2);
  assert.equal(state.strategy.maxEntriesPerSide, 1);
  assert.match(state.strategy.sideLockRule, /Disabled/);
  assert.match(state.strategy.executionRule, /immediately sweep the opposite side/);
  assert.match(state.strategy.executionRule, /no price ceiling/);
  assert.match(state.strategy.exitRule, /No stop-loss/);
  assert.equal(state.strategy.liveOrderSubmission, false);
  assert.deepEqual(BtcDipRecoveryBot.DIP_LEVELS.map(({ threshold, shares }) => [threshold, shares]), [
    [0.40, 300],
  ]);
});

test('dip monitoring starts at open; after 30 seconds the trigger buys the opposite side immediately', () => {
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
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].openedAt, START + 30_000);
  assert.equal(bot.state.positions[0].signalSide, 'UP');
  assert.equal(bot.state.positions[0].side, 'DOWN');
  assert.equal(bot.state.positions[0].averageEntryPrice, 0.50);
  assert.equal(bot.state.orders[0].type, 'MARKETABLE_BUY');
  assert.equal(bot.state.orders[0].side, 'DOWN');
  assert.equal(bot.state.orders[0].status, 'FILLED');
  assert.equal(window.dipLevels.UP[0].state, 'FILLED');
});

test('a CLOB recovery tick immediately sweeps the opposite side without waiting for polling', () => {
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
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.orders.length, 1);
  assert.equal(bot.state.orders[0].side, 'DOWN');
  assert.equal(bot.state.orders[0].signalSide, 'UP');
  assert.equal(bot.state.orders[0].status, 'FILLED');
  assert.equal(window.entryCount, 1);
});

test('the signal has no upper band and the opposite-side buy has no price ceiling', () => {
  for (const [ask, expected] of [
    [0.6999, 0],
    [0.70, 1],
    [0.72, 1],
    [0.7201, 1],
    [0.99, 1],
  ]) {
    const { bot, window } = makeBot();
    dipAndRecover(bot, window, 'UP', 0.39, ask, START + 31_000, { entryAsk: 0.99 });
    assert.equal(bot.state.positions.length, expected, `ask ${ask}`);
    if (expected) {
      assert.equal(bot.state.positions[0].shares, 300);
      assert.equal(bot.state.positions[0].side, 'DOWN');
      assert.equal(bot.state.positions[0].averageEntryPrice, 0.99);
    }
  }
});

test('a dip must be strictly below $0.40 before that signal side can trigger an opposite buy', () => {
  const atThreshold = makeBot();
  dipAndRecover(atThreshold.bot, atThreshold.window, 'UP', 0.40, 0.71);
  assert.equal(atThreshold.window.dipLevels.UP[0].state, 'WAITING_FOR_DIP');
  assert.equal(atThreshold.bot.state.positions.length, 0);

  const noDip = makeBot();
  noDip.bot.applyBook('UP', { bids: [{ price: 0.69, size: 1000 }], asks: [{ price: 0.71, size: 1000 }] }, START + 31_000);
  noDip.bot.processDipRecoveryEntries(noDip.window, START + 31_000);
  assert.equal(noDip.bot.state.positions.length, 0);
});

test('opposite-side sweep waits for full depth, then records actual ask levels without a price cap', () => {
  const { bot, window, applyBook, setNow } = makeBot();
  const dipAt = START + 31_000;
  applyBook('UP', dipAt, { ask: 0.39 });
  bot.observeDipLevels(window, dipAt);

  const triggerAt = dipAt + 1000;
  applyBook('UP', triggerAt, { bid: 0.69, ask: 0.70 });
  bot.applyBook('DOWN', {
    bids: [{ price: 0.49, size: 1000 }],
    asks: [{ price: 0.65, size: 200 }, { price: 0.66, size: 99 }],
  }, triggerAt);
  setNow(triggerAt);
  bot.processDipRecoveryEntries(window, triggerAt);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(bot.state.orders[0].status, 'WAITING_FOR_BOOK');
  assert.equal(window.dipLevels.UP[0].state, 'OPPOSITE_ENTRY_PENDING');

  const fillAt = triggerAt + 1000;
  bot.applyBook('DOWN', {
    bids: [{ price: 0.49, size: 1000 }],
    asks: [{ price: 0.60, size: 200 }, { price: 0.61, size: 100 }],
  }, fillAt);
  setNow(fillAt);
  bot.processDipRecoveryEntries(window, fillAt);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].shares, 300);
  assert.ok(Math.abs(bot.state.positions[0].averageEntryPrice - ((200 * 0.60 + 100 * 0.61) / 300)) < 1e-6);
  assert.equal(bot.state.orders[0].limitPrice, null);
  assert.equal(bot.state.orders[0].fills[1].price, 0.61);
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
    [[1, 'DOWN', 300], [2, 'UP', 300]],
  );
  assert.equal(window.entryCount, 2);
  assert.deepEqual(window.entriesBySide, { UP: 1, DOWN: 1 });
  assert.deepEqual(window.entriesBySignalSide, { UP: 1, DOWN: 1 });

  setBooks(START + 38_000, { upAsk: 0.39, downAsk: 0.50 });
  bot.observeDipLevels(window, START + 38_000);
  setBooks(START + 39_000, { upAsk: 0.71 });
  bot.now = () => START + 39_000;
  bot.processDipRecoveryEntries(window, START + 39_000);
  assert.equal(bot.state.positions.length, 2);
  assert.equal(window.triggerCounts.UP, 1);
  assert.equal(window.triggerCounts.DOWN, 1);
});

test('a collapsing best bid does not trigger an intrawindow sale', async () => {
  const { bot, window, applyBook } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.70);
  const position = bot.state.positions[0];

  applyBook('DOWN', START + 35_000, { bid: 0.10, ask: 0.11, bidSize: 300 });
  await bot.tick(START + 35_000);
  assert.equal(position.side, 'DOWN');
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 300);
  assert.equal(position.stopLossTriggeredAt, undefined);
  assert.equal(bot.state.orders.some((order) => order.type === 'MARKETABLE_SELL'), false);
  assert.equal(bot.state.trades.length, 0);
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

test('a qualified trigger with insufficient opposite depth expires at window end', async () => {
  const { bot, window, applyBook, setNow } = makeBot();
  const dipAt = START + 31_000;
  applyBook('UP', dipAt, { ask: 0.39 });
  bot.observeDipLevels(window, dipAt);
  const triggerAt = dipAt + 1000;
  applyBook('UP', triggerAt, { ask: 0.70 });
  applyBook('DOWN', triggerAt, { ask: 0.60, askSize: 100 });
  setNow(triggerAt);
  bot.processDipRecoveryEntries(window, triggerAt);
  assert.equal(bot.state.orders[0].status, 'WAITING_FOR_BOOK');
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

  bot.finalizePositionResolution(first, first.side, START + 200_000);
  bot.finalizePositionResolution(second, first.side, START + 200_001);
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
  assert.deepEqual(restored.state.windows[0].entriesBySide, { UP: 1, DOWN: 0 });
  assert.deepEqual(restored.state.windows[0].entriesBySignalSide, { UP: 0, DOWN: 1 });
  assert.equal(restored.state.positions[0].entryNumberInWindow, 1);
  assert.equal(restored.state.positions[0].signalSide, 'DOWN');
  assert.equal(restored.state.positions[0].side, 'UP');
});
