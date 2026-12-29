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

test('strategy is paper-only and exposes the dipped-side ladder and entry band', () => {
  const { bot } = makeBot();
  const state = bot.snapshot();
  assert.equal(state.mode, 'PAPER ONLY');
  assert.equal(state.strategy.id, 'anyclaw-btc5m-purchased-side-locked-dip-recovery-paper-v3');
  assert.equal(state.strategy.startingCapital, 10_000);
  assert.equal(state.account.cash, 10_000);
  assert.equal(state.strategy.entryBandMinAsk, 0.48);
  assert.equal(state.strategy.entryBandMaxAsk, 0.53);
  assert.equal(state.strategy.maxAskForFill, 0.99);
  assert.match(state.strategy.sideLockRule, /first fill in each window/);
  assert.match(state.strategy.sideSelectionMode, /same UP or DOWN side/);
  assert.match(state.strategy.exitRule, /No stop loss/);
  assert.match(state.strategy.exitRule, /official market settlement/);
  assert.equal(state.strategy.liveOrderSubmission, false);
  assert.deepEqual(BtcDipRecoveryBot.DIP_LEVELS.map(({ threshold, shares }) => [threshold, shares]), [
    [0.40, 100], [0.35, 200], [0.30, 300], [0.25, 400],
    [0.20, 500], [0.15, 600], [0.10, 700], [0.05, 800],
  ]);
});

test('an UP dip/recovery trigger buys 100 UP shares at the UP ask', () => {
  const { bot, window } = makeBot();
  const filledAt = dipAndRecover(bot, window, 'UP', 0.39, 0.50);
  const position = bot.state.positions[0];
  assert.equal(position.signalSide, 'UP');
  assert.equal(position.side, 'UP');
  assert.equal(position.dipLevel, 'dip-40');
  assert.equal(position.requestedShares, 100);
  assert.equal(position.shares, 100);
  assert.equal(position.averageEntryPrice, 0.50);
  assert.equal(position.entrySignal.observedSignalAsk, 0.50);
  assert.equal(position.entrySignal.observedEntryAsk, 0.50);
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
  setBooks(START + 21_000, { upAsk: 0.50 });
  await bot.tick(START + 21_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].openedAt, START + 21_000);
});

test('a CLOB UP book recovery enters the dipped UP side without waiting for the polling tick', () => {
  const { bot, window, setNow } = makeBot();
  setNow(START + 20_000);
  bot.handleMarketMessage({
    event_type: 'book',
    asset_id: 'up-token',
    bids: [{ price: '0.38', size: '1000' }],
    asks: [{ price: '0.39', size: '1000' }],
  });
  assert.equal(window.dipLevels.UP[0].state, 'ARMED');
  bot.applyBook('DOWN', {
    bids: [{ price: '0.49', size: '1000' }],
    asks: [{ price: '0.50', size: '1000' }],
  }, START + 20_000);

  setNow(START + 21_000);
  bot.handleMarketMessage({
    event_type: 'book',
    asset_id: 'up-token',
    bids: [{ price: '0.49', size: '1000' }],
    asks: [{ price: '0.50', size: '1000' }],
  });
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].side, 'UP');
  assert.equal(bot.state.positions[0].signalSide, 'UP');
  assert.equal(bot.state.positions[0].openedAt, START + 21_000);
});

test('a dip below $0.35 arms both reached levels and enters each once', () => {
  const { bot, window } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.34, 0.50);
  assert.equal(bot.state.positions.length, 2);
  assert.deepEqual(
    bot.state.positions.map((position) => [position.signalSide, position.dipLevel, position.side, position.shares]).sort(),
    [['UP', 'dip-35', 'UP', 200], ['UP', 'dip-40', 'UP', 100]],
  );
  assert.equal(window.triggerCounts.UP, 2);
  assert.equal(window.dipLevels.UP[0].state, 'FILLED');
  assert.equal(window.dipLevels.UP[1].state, 'FILLED');
});

test('first purchased side locks the window and later entries on the other side are blocked', () => {
  const { bot, window, setBooks } = makeBot();
  const dipAt = START + 20_000;
  setBooks(dipAt, { upAsk: 0.39, downAsk: 0.39 });
  bot.observeDipLevels(window, dipAt);
  const recoveryAt = dipAt + 1000;
  setBooks(recoveryAt, { upAsk: 0.50, downAsk: 0.50 });
  bot.now = () => recoveryAt;
  bot.processDipRecoveryEntries(window, recoveryAt);
  assert.deepEqual(bot.state.positions.map((position) => `${position.signalSide}->${position.side}`), ['UP->UP']);
  assert.equal(window.lockedSide, 'UP');
  assert.equal(window.dipLevels.DOWN[0].state, 'LOCKED_OUT');
  assert.equal(window.triggerCounts.UP, 1);
  assert.equal(window.triggerCounts.DOWN, 0);

  setBooks(START + 22_000, { upAsk: 0.34, downAsk: 0.50 });
  bot.observeDipLevels(window, START + 22_000);
  assert.equal(window.dipLevels.UP[1].state, 'ARMED');
  assert.equal(window.dipLevels.DOWN[1].state, 'LOCKED_OUT');

  setBooks(START + 23_000, { upAsk: 0.50, downAsk: 0.50 });
  bot.now = () => START + 23_000;
  bot.processDipRecoveryEntries(window, START + 23_000);
  assert.deepEqual(bot.state.positions.map((position) => position.side), ['UP', 'UP']);
  assert.equal(window.triggerCounts.UP, 2);
  assert.equal(window.triggerCounts.DOWN, 0);
});

test('the ask sweep remains capped at $0.99 when the same-side best ask is in-band', () => {
  const { bot, window } = makeBot();
  bot.applyBook('UP', { bids: [{ price: 0.49, size: 2000 }], asks: [
    { price: 0.53, size: 20 },
    { price: 0.62, size: 80 },
  ] }, START + 20_000);
  bot.applyBook('DOWN', { bids: [{ price: 0.49, size: 2000 }], asks: [{ price: 0.50, size: 2000 }] }, START + 20_000);
  bot.observeDipLevels(window, START + 20_000);
  bot.applyBook('UP', { bids: [{ price: 0.49, size: 2000 }], asks: [
    { price: 0.39, size: 2000 },
  ] }, START + 21_000);
  bot.observeDipLevels(window, START + 21_000);
  bot.applyBook('UP', { bids: [{ price: 0.49, size: 2000 }], asks: [
    { price: 0.53, size: 20 },
    { price: 0.62, size: 80 },
  ] }, START + 22_000);
  bot.now = () => START + 22_000;
  bot.processDipRecoveryEntries(window, START + 22_000);
  assert.equal(bot.state.positions.length, 1);
  assert.ok(Math.abs(bot.state.positions[0].averageEntryPrice - 0.602) < 1e-9);
  assert.equal(bot.state.orders[0].fills[1].price, 0.62);
});

test('a DOWN dip/recovery trigger buys DOWN without requiring the UP ask to qualify', () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 20_000, { downAsk: 0.39 });
  bot.observeDipLevels(window, START + 20_000);
  setBooks(START + 21_000, { downAsk: 0.53, upAsk: 0.43 });
  bot.now = () => START + 21_000;
  bot.processDipRecoveryEntries(window, START + 21_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].signalSide, 'DOWN');
  assert.equal(bot.state.positions[0].side, 'DOWN');
  assert.equal(bot.state.positions[0].averageEntryPrice, 0.53);
});

test('the entry band includes $0.48 and $0.53 but rejects asks outside it', () => {
  const below = makeBot();
  dipAndRecover(below.bot, below.window, 'UP', 0.39, 0.4799);
  assert.equal(below.bot.state.positions.length, 0);

  const atLow = makeBot();
  dipAndRecover(atLow.bot, atLow.window, 'UP', 0.39, 0.48);
  assert.equal(atLow.bot.state.positions.length, 1);

  const atHigh = makeBot();
  dipAndRecover(atHigh.bot, atHigh.window, 'UP', 0.39, 0.53);
  assert.equal(atHigh.bot.state.positions.length, 1);

  const above = makeBot();
  dipAndRecover(above.bot, above.window, 'UP', 0.39, 0.5301);
  assert.equal(above.bot.state.positions.length, 0);
});

test('a side cannot trigger in the entry band without first dipping below a rung', () => {
  const { bot, window } = makeBot();
  bot.applyBook('UP', { bids: [{ price: 0.49, size: 1000 }], asks: [{ price: 0.50, size: 1000 }] }, START + 20_000);
  bot.processDipRecoveryEntries(window, START + 20_000);
  assert.equal(bot.state.positions.length, 0);
});

test('all-or-none same-side entry waits for complete depth and retries while the signal remains in-band', () => {
  const { bot, window, setBooks } = makeBot();
  setBooks(START + 20_000, { upAsk: 0.39 });
  bot.observeDipLevels(window, START + 20_000);
  setBooks(START + 21_000, { upAsk: 0.50, upAskSize: 99 });
  bot.processDipRecoveryEntries(window, START + 21_000);
  assert.equal(bot.state.positions.length, 0);
  assert.equal(window.dipLevels.UP[0].state, 'ARMED');
  assert.match(window.dipLevels.UP[0].blockedReason, /Full 100-share depth/);

  setBooks(START + 22_000, { upAsk: 0.50, upAskSize: 100 });
  bot.processDipRecoveryEntries(window, START + 22_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(bot.state.positions[0].side, 'UP');
  assert.equal(bot.state.positions[0].shares, 100);
});

test('every filled rung is one-time even after a second dip and recovery', () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.50);
  setBooks(START + 22_000, { upAsk: 0.39 });
  bot.observeDipLevels(window, START + 22_000);
  setBooks(START + 23_000, { upAsk: 0.50 });
  bot.processDipRecoveryEntries(window, START + 23_000);
  assert.equal(bot.state.positions.length, 1);
  assert.equal(window.triggerCounts.UP, 1);
});

test('positions remain open through low bids and settle at window end without a stop', async () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.50);
  const position = bot.state.positions[0];
  setBooks(START + 22_000, { upBid: 0.01, upAsk: 0.02 });
  await bot.tick(START + 22_000);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.remainingShares, 100);
  assert.equal('stopLossState' in position, false);
  assert.equal(bot.state.orders.some((order) => order.type.includes('SELL')), false);

  await bot.finishExpiredWindows(window.end);
  assert.equal(position.status, 'PENDING_RESOLUTION');
});

test('pending dip levels expire at window end while open positions await official resolution', async () => {
  const { bot, window, setBooks } = makeBot();
  dipAndRecover(bot, window, 'UP', 0.39, 0.50);
  setBooks(START + 30_000, { upAsk: 0.34 });
  bot.observeDipLevels(window, START + 30_000);
  await bot.finishExpiredWindows(window.end);
  assert.equal(window.dipLevels.UP[1].state, 'EXPIRED');
  assert.equal(bot.state.positions[0].status, 'PENDING_RESOLUTION');
  assert.equal(window.closedAt, window.end);
});

test('a dip level and its fill survive a ledger restart', async () => {
  const { bot, window } = makeBot();
  dipAndRecover(bot, window, 'DOWN', 0.39, 0.50);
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
  assert.equal(restored.state.positions[0].signalSide, 'DOWN');
  assert.equal(restored.state.positions[0].side, 'DOWN');
});
