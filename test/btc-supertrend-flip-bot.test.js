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
    books.UP = { bids: [{ price: upBid, size: upBidSize }], asks: [{ price: upAsk, size: upAskSize }] };
    books.DOWN = { bids: [{ price: downBid, size: downBidSize }], asks: [{ price: downAsk, size: downAskSize }] };
    bot.applyBook('UP', books.UP, at);
    bot.applyBook('DOWN', books.DOWN, at);
  }

  function setNow(value) {
    clock = value;
  }

  return { bot, window, setBooks, setNow, marketStart };
}

function dipAndRecover(bot, window, side, thresholdAsk, entryAsk, at = START + 20_000, options = {}) {
  const dipQuote = side === 'UP'
    ? { upAsk: thresholdAsk, downAsk: 0.50, ...options }
    : { upAsk: 0.50, downAsk: thresholdAsk, ...options };
  bot.applyBook('UP', { bids: [{ price: 0.49, size: 2000 }], asks: [{ price: dipQuote.upAsk, size: dipQuote.upAskSize ?? 2000 }] }, at);
  bot.applyBook('DOWN', { bids: [{ price: 0.49, size: 2000 }], asks: [{ price: dipQuote.downAsk, size: dipQuote.downAskSize ?? 2000 }] }, at);
  bot.observeDipLevels(window, at);
  const recoveryAt = at + 1000;
  const recoveryQuote = side === 'UP'
    ? { upAsk: entryAsk, downAsk: 0.50, ...options }
    : { upAsk: 0.50, downAsk: entryAsk, ...options };
  bot.applyBook('UP', { bids: [{ price: 0.49, size: 2000 }], asks: [{ price: recoveryQuote.upAsk, size: recoveryQuote.upAskSize ?? 2000 }] }, recoveryAt);
  bot.applyBook('DOWN', { bids: [{ price: 0.49, size: 2000 }], asks: [{ price: recoveryQuote.downAsk, size: recoveryQuote.downAskSize ?? 2000 }] }, recoveryAt);
  bot.now = () => recoveryAt;
  bot.processDipRecoveryEntries(window, recoveryAt);
  return recoveryAt;
}

test('strategy is paper-only and exposes the requested independent dip ladder', () => {
  const { bot } = makeBot();
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER ONLY');
  assert.equal(state.strategy.id, 'anyclaw-btc5m-independent-dip-recovery-ladder-paper-v1');
  assert.equal(state.strategy.startingCapital, 10_000);
  assert.equal(state.account.cash, 10_000);
  assert.equal(state.strategy.entryBandMinAsk, 0.55);
  assert.equal(state.strategy.entryBandMaxAsk, 0.60);
  assert.equal(state.strategy.hardStopBestBid, 0.20);
  assert.equal(state.strategy.liveOrderSubmission, false);
  assert.deepEqual(BtcDipRecoveryBot.DIP_LEVELS.map(({ threshold, shares }) => [threshold, shares]), [
    [0.40, 100], [0.35, 200], [0.30, 300], [0.25, 400],
    [0.20, 500], [0.15, 600], [0.10, 700], [0.05, 800],
  ]);
});

test('a strict dip below $0.40 arms 100 shares and buys on recovery inside the band', () => {
  const { bot, window } = makeBot();
  const filledAt = dipAndRecover(bot, window, 'UP', 0.39, 0.56);
  const position = bot.state.positions[0];
  assert.equal(position.side, 'UP');
  assert.equal(position.dipLevel, 'dip-40');
  assert.equal(position.requestedShares, 100);
  assert.equal(position.shares, 100);
  assert.equal(position.averageEntryPrice, 0.56);
  assert.equal(position.openedAt, filledAt);
  assert.equal(window.dipLevels.UP[0].state, 'FILLED');
  assert.equal(window.triggerCounts.UP, 1);
});

test('the normal polling tick detects a dip and enters on a later recovery quote', async () => {
  const { bot, window, setBooks, setNow } = makeBot();
  setNow(START + 20_000);
  setBooks(START + 20_000, { upAsk: 0.39 });
  await bot.tick(START + 20_000);
  assert.equal(window.dipLevels.UP[0].state, 'ARMED');
  assert.equal(bot.state.positions.length, 0);

  setNow(START + 21_000);
  setBooks(START + 21_000, { upAsk: 0.56 });
  await bot.tick(START + 21_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].openedAt, START + 21_000);
});

test('CLOB book events arm and enter without waiting for the polling tick', () => {
  const { bot, window, setNow } = makeBot();
  setNow(START + 20_000);
  bot.handleMarketMessage({
    event_type: 'book',
    asset_id: 'up-token',
    bids: [{ price: '0.38', size: '1000' }],
    asks: [{ price: '0.39', size: '1000' }],
  });
  assert.equal(window.dipLevels.UP[0].state, 'ARMED');

  setNow(START + 21_000);
  bot.handleMarketMessage({
    event_type: 'book',
    asset_id: 'up-token',
    bids: [{ price: '0.55', size: '1000' }],
    asks: [{ price: '0.56', size: '1000' }],
  });
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].openedAt, START + 21_000);
});

test('a dip below $0.35 arms both reached levels and enters each once', () => {
  const { bot, window } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.34, 0.56);
  assert.equal(bot.state.positions.length, 2);
  assert.deepEqual(
    bot.state.positions.map((position) => [position.dipLevel, position.shares]).sort(),
    [['dip-35', 200], ['dip-40', 100]],
  );
  assert.equal(window.triggerCounts.UP, 2);
  assert.equal(window.dipLevels.UP[0].state, 'FILLED');
  assert.equal(window.dipLevels.UP[1].state, 'FILLED');
});

test('UP and DOWN arm and enter independently in the same window', () => {
  const { bot, window } = makeBot();
  const dipAt = START + 20_000;
  bot.applyBook('UP', { bids: [{ price: 0.38, size: 2000 }], asks: [{ price: 0.39, size: 2000 }] }, dipAt);
  bot.applyBook('DOWN', { bids: [{ price: 0.36, size: 2000 }], asks: [{ price: 0.37, size: 2000 }] }, dipAt);
  bot.observeDipLevels(window, dipAt);
  const recoveryAt = dipAt + 1000;
  bot.applyBook('UP', { bids: [{ price: 0.55, size: 2000 }], asks: [{ price: 0.56, size: 2000 }] }, recoveryAt);
  bot.applyBook('DOWN', { bids: [{ price: 0.55, size: 2000 }], asks: [{ price: 0.56, size: 2000 }] }, recoveryAt);
  bot.processDipRecoveryEntries(window, recoveryAt);
  assert.deepEqual(new Set(bot.state.positions.map((position) => position.side)), new Set(['UP', 'DOWN']));
  assert.equal(window.triggerCounts.UP, 1);
  assert.equal(window.triggerCounts.DOWN, 1);
});

test('entry ask must be strictly above $0.55 and may equal $0.60', () => {
  const low = makeBot();
  dipAndRecover(low.bot, low.window, 'UP', 0.39, 0.55);
  assert.equal(low.bot.state.positions.length, 0);

  const high = makeBot();
  dipAndRecover(high.bot, high.window, 'UP', 0.39, 0.6001);
  assert.equal(high.bot.state.positions.length, 0);

  const inclusiveHigh = makeBot();
  dipAndRecover(inclusiveHigh.bot, inclusiveHigh.window, 'UP', 0.39, 0.60);
  assert.equal(inclusiveHigh.bot.state.positions.length, 1);
});

test('a side cannot enter in the recovery band without having dipped below a rung', () => {
  const { bot, window } = makeBot();
  bot.applyBook('UP', { bids: [{ price: 0.55, size: 1000 }], asks: [{ price: 0.56, size: 1000 }] }, START + 20_000);
  bot.processDipRecoveryEntries(window, START + 20_000);
  assert.equal(bot.state.positions.length, 0);
});

test('all-or-none entry waits for complete depth and retries while still in the band', () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 20_000, { upAsk: 0.39 });
  bot.observeDipLevels(window, START + 20_000);
  setBooks(START + 21_000, { upAsk: 0.56, upAskSize: 99 });
  bot.processDipRecoveryEntries(window, START + 21_000);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(window.dipLevels.UP[0].state, 'ARMED');
  assert.match(window.dipLevels.UP[0].blockedReason, /Full 100-share depth/);

  setBooks(START + 22_000, { upAsk: 0.56, upAskSize: 100 });
  bot.processDipRecoveryEntries(window, START + 22_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].shares, 100);
});

test('every filled rung is one-time even after a second dip and recovery', () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.56);
  setBooks(START + 22_000, { upAsk: 0.39 });
  bot.observeDipLevels(window, START + 22_000);
  setBooks(START + 23_000, { upAsk: 0.56 });
  bot.processDipRecoveryEntries(window, START + 23_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(window.triggerCounts.UP, 1);
});

test('hard stop sells at or below $0.20 and records visible bid execution', () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.56);
  const position = bot.state.positions[0];
  setBooks(START + 22_000, { upBid: 0.20, upAsk: 0.21, upBidSize: 1000 });
  assert.equal(bot.processHardStopExit(window, START + 22_000), true);
  assert.equal(position.status, 'STOP_LOSS_EXIT');
  assert.equal(position.remainingShares, 0);
  assert.equal(position.exitAveragePrice, 0.20);
  assert.equal(position.stopLossState, 'FILLED');
  assert.equal(bot.state.trades[0].exitReason, 'HARD_STOP_LOSS');
});

test('hard stop stays latched through a partial sell and retries the remainder', () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.56);
  const position = bot.state.positions[0];
  setBooks(START + 22_000, { upBid: 0.20, upAsk: 0.21, upBidSize: 40 });
  assert.equal(bot.processHardStopExit(window, START + 22_000), true);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 60);
  assert.equal(position.stopLossState, 'PENDING');

  setBooks(START + 23_000, { upBid: 0.19, upAsk: 0.20, upBidSize: 100 });
  assert.equal(bot.processHardStopExit(window, START + 23_000), true);
  assert.equal(position.status, 'STOP_LOSS_EXIT');
  assert.equal(position.remainingShares, 0);
  assert.equal(position.stopLossState, 'FILLED');
});

test('a best bid above $0.20 does not trigger the hard stop', () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.56);
  const position = bot.state.positions[0];
  setBooks(START + 22_000, { upBid: 0.21, upAsk: 0.22 });
  assert.equal(bot.processHardStopExit(window, START + 22_000), false);
  assert.equal(position.status, 'OPEN');
});

test('pending dip levels expire at window end while open positions await official resolution', async () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.56);
  setBooks(START + 30_000, { downAsk: 0.34 });
  bot.observeDipLevels(window, START + 30_000);
  await bot.finishExpiredWindows(window.end);
  assert.equal(window.dipLevels.DOWN[0].state, 'EXPIRED');
  assert.equal(bot.state.positions[0].status, 'PENDING_RESOLUTION');
  assert.equal(window.closedAt, window.end);
});

test('a dip level and its fill survive a ledger restart', async () => {
  const { bot, window } = makeBot();
  dipAndRecover(bot, window, 'DOWN', 0.39, 0.57);
  const saved = structuredClone(bot.state);
  const restored = new BtcDipRecoveryBot({
    now: () => START + 22_000,
    marketData: {
      getBtcMarket: async () => null,
      getBook: async () => ({ bids: [], asks: [] }),
      connectMarketStream: () => ({ close() {} }),
    },
    store: { load: () => saved, save() {} },
  });
  await restored.initialize();
  assert.equal(restored.state.windows[0].dipLevels.DOWN[0].state, 'FILLED');
  assert.equal(restored.state.positions[0].dipLevel, 'dip-40');
});
