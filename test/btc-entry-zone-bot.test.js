'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Bot = require('../btc-entry-zone-bot');
const PaperLedgerStore = require('../paper-ledger-store');
const { startApplication } = require('../index');

const START = 1_800_000_000_000;
const WINDOW = 300_000;

async function fixture({ openAt = 1_000, winner = null, store = null, ask = 0.60 } = {}) {
  let clock = START + openAt;
  const marketData = {
    getBtcMarket: async (start, windowMs) => ({
      id: `m-${start}`, start, end: start + windowMs, title: 'BTC', tokens: { UP: 'u', DOWN: 'd' },
      feeSchedule: { rate: 0.05, exponent: 1 },
    }),
    getBook: async () => ({
      bids: [{ price: ask - 0.01, size: 10_000 }],
      asks: [{ price: ask, size: 10_000 }],
    }),
    getMarket: async (id) => ({ id, winner }),
    resolvedWinner: (market) => market?.winner || null,
  };
  const bot = new Bot({ now: () => clock, marketData, store });
  bot.log = () => {};
  await bot.tick(clock);
  const quote = (side, at, bid, bestAsk, bidSize = 10_000, askSize = 10_000) => {
    clock = START + at;
    bot.applyBook(side, {
      bids: [{ price: bid, size: bidSize }],
      asks: [{ price: bestAsk, size: askSize }],
    }, clock);
    bot.evaluate(clock);
  };
  const tick = async (at) => { clock = START + at; await bot.tick(clock); };
  const snap = () => bot.snapshot(clock);
  return { bot, quote, tick, snap, clock: () => clock };
}

const near = (actual, expected, tolerance = 1e-4) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

async function enterAt(f, side, rung, at) {
  f.quote(side, at, rung - 0.01, rung);
  const key = rung.toFixed(2);
  const order = f.snap().currentWindow.orders[side].find((item) => item.price === rung);
  assert.equal(order.status, 'RESTING');
  f.quote(side, at + 100, rung - 0.01, rung);
  return f.snap().currentWindow.orders[side].find((item) => item.price === rung);
}

test('uses five-minute windows, a fresh $10,000 ledger, and no profit target', async () => {
  const f = await fixture();
  const state = f.snap();
  assert.equal(Bot.STRATEGY.id, 'anyclaw-btc5m-resolution-ladder-late-opposite-rungs-paper-v2');
  assert.equal(state.currentWindow.end - state.currentWindow.start, WINDOW);
  assert.deepEqual(Bot.STRATEGY.entryRungs, [0.4, 0.3, 0.2, 0.1]);
  assert.equal(Bot.STRATEGY.sizingTarget, 50);
  assert.equal(Bot.STRATEGY.baseSharesPerRung, 500);
  assert.equal(Bot.STRATEGY.strategySwitchMs, 75_000);
  assert.equal(Bot.STRATEGY.lateEntryShareMultiplier, 2);
  assert.equal(Bot.STRATEGY.entryCutoffMs, 150_000);
  assert.equal(state.account.cash, 10_000);
  assert.equal(state.account.unrecoveredLosses, undefined);
  assert.equal(state.currentWindow.roundTarget, undefined);
  assert.equal(state.liveOrderSubmission, false);
});

test('each UP and DOWN side places its own limit ladder only below $0.50', async () => {
  const f = await fixture();
  f.quote('UP', 1_100, 0.49, 0.50);
  assert.equal(f.snap().currentWindow.orders.UP.filter((o) => o.status === 'RESTING').length, 0);
  f.quote('UP', 1_200, 0.39, 0.40);
  f.quote('DOWN', 1_200, 0.39, 0.40);
  assert.equal(f.snap().currentWindow.orders.UP[0].status, 'RESTING');
  assert.equal(f.snap().currentWindow.orders.DOWN[0].status, 'RESTING');
});

test('the prior $50 sizing basis fills 500 shares fee-free', async () => {
  const f = await fixture();
  const order = await enterAt(f, 'UP', 0.4, 1_200);
  const position = f.snap().positions[0];
  assert.equal(order.status, 'FILLED');
  assert.equal(order.requestedShares, 500);
  assert.equal(position.shares, 500);
  assert.equal(position.side, 'UP');
  assert.equal(position.signalSide, 'UP');
  assert.equal(position.totalEntryCost, 200);
  assert.equal(f.snap().account.fees, 0);
  assert.equal(f.snap().currentWindow.targets, undefined);
});

test('second-phase rungs buy the opposite outcome with double calculated shares', async () => {
  const f = await fixture();
  f.quote('DOWN', 76_100, 0.59, 0.60);
  f.quote('UP', 76_200, 0.39, 0.40);
  const order = f.bot.currentWindow.lateOrders.UP[0];
  assert.equal(order.status, 'RESTING');
  assert.equal(order.phase, 'LATE');
  assert.equal(order.signalSide, 'UP');
  assert.equal(order.purchaseSide, 'DOWN');
  assert.equal(order.requestedShares, null);

  const fillAt = START + 76_300;
  f.bot.applyBook('DOWN', {
    bids: [{ price: 0.39, size: 10_000 }],
    asks: [{ price: 0.40, size: 10_000 }],
  }, fillAt);
  f.bot.tryFillRung(f.bot.currentWindow, 'UP', order, fillAt);

  const state = f.snap();
  assert.equal(order.status, 'FILLED');
  assert.equal(order.requestedShares, 1_000);
  assert.equal(state.positions.length, 1);
  assert.equal(state.positions[0].side, 'DOWN');
  assert.equal(state.positions[0].signalSide, 'UP');
  assert.equal(state.positions[0].shares, 1_000);
  assert.equal(state.positions[0].totalEntryCost, 400);
  assert.equal(state.account.cash, 9_600);
});

test('the 1:15 switch cancels first-phase orders and places independent late rungs', async () => {
  const f = await fixture();
  f.quote('UP', 74_900, 0.39, 0.40);
  const earlyOrder = f.bot.currentWindow.orders.UP[0];
  assert.equal(earlyOrder.status, 'RESTING');
  assert.equal(earlyOrder.purchaseSide, 'UP');

  f.bot.evaluate(START + 75_000);
  let state = f.snap();
  assert.equal(state.currentWindow.orders.UP[0].status, 'CANCELLED_STRATEGY_SWITCH');
  assert.equal(state.currentWindow.orders.UP[0].cancelledAt, START + 75_000);
  assert.equal(state.positions.length, 0);
  assert.equal(f.bot.currentWindow.strategySwitchedAt, START + 75_000);

  f.quote('UP', 75_100, 0.59, 0.60);
  f.quote('DOWN', 75_200, 0.39, 0.40);
  state = f.snap();
  assert.equal(state.currentWindow.orders.UP[0].status, 'CANCELLED_STRATEGY_SWITCH');
  assert.equal(state.currentWindow.orders.DOWN.find((order) =>
    order.phase === 'LATE' && order.price === 0.4).purchaseSide, 'UP');
});

test('the 1:15 switch cancels only the unfilled remainder of a partial first-phase order', async () => {
  const f = await fixture();
  f.quote('UP', 74_900, 0.39, 0.40);
  const earlyOrder = f.bot.currentWindow.orders.UP[0];
  f.bot.applyBook('UP', {
    bids: [{ price: 0.39, size: 10_000 }],
    asks: [{ price: 0.40, size: 100 }],
  }, START + 74_950);
  f.bot.tryFillRung(f.bot.currentWindow, 'UP', earlyOrder, START + 74_950);
  assert.equal(earlyOrder.status, 'PARTIALLY_FILLED');
  assert.ok(earlyOrder.filledShares > 0);
  const filledShares = earlyOrder.filledShares;

  f.bot.evaluate(START + 75_000);
  const state = f.snap();
  assert.equal(state.currentWindow.orders.UP[0].status, 'CANCELLED_STRATEGY_SWITCH');
  assert.equal(state.currentWindow.orders.UP[0].filledShares, filledShares);
  assert.equal(state.positions[0].remainingShares, filledShares);
});

test('a first-phase UP fill at $0.30 does not consume the independent late UP rung', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  await enterAt(f, 'UP', 0.3, 2_000);
  f.quote('DOWN', 74_900, 0.59, 0.60);
  f.quote('UP', 75_000, 0.29, 0.30);

  const state = f.snap();
  const earlyUpRung = state.currentWindow.orders.UP.find((order) =>
    order.phase === 'EARLY' && order.price === 0.3);
  const lateUpRung = state.currentWindow.orders.UP.find((order) =>
    order.phase === 'LATE' && order.price === 0.3);
  const lateDownRung = state.currentWindow.orders.DOWN.find((order) =>
    order.phase === 'LATE' && order.price === 0.3);
  assert.equal(earlyUpRung.status, 'FILLED');
  assert.equal(lateUpRung.status, 'RESTING');
  assert.equal(lateUpRung.signalSide, 'UP');
  assert.equal(lateUpRung.purchaseSide, 'DOWN');
  assert.equal(lateUpRung.price, 0.3);
  assert.equal(lateDownRung.status, 'WAITING');
  assert.equal(lateDownRung.purchaseSide, 'UP');
});

test('deeper rung sizes cover the accumulated marked loss at the one-rung-up anchor', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  await enterAt(f, 'UP', 0.3, 2_000);
  await enterAt(f, 'UP', 0.2, 3_000);
  await enterAt(f, 'UP', 0.1, 4_000);
  const orders = f.snap().currentWindow.orders.UP.filter((order) => order.phase === 'EARLY');
  assert.deepEqual(orders.map((order) => order.requestedShares), [500, 500, 1_000, 2_000]);
  assert.equal(f.snap().positions.reduce((sum, position) => sum + position.shares, 0), 4_000);
  assert.equal(f.snap().currentWindow.targets, undefined);
});

test('a gap below several rungs fills each crossed limit without skipping the later rungs', async () => {
  const f = await fixture();
  f.quote('UP', 1_200, 0.14, 0.15);
  assert.deepEqual(f.snap().currentWindow.orders.UP
    .filter((order) => order.phase === 'EARLY').map((order) => order.status),
    ['RESTING', 'RESTING', 'RESTING', 'WAITING']);
  f.quote('UP', 1_300, 0.14, 0.15);
  assert.deepEqual(f.snap().currentWindow.orders.UP
    .filter((order) => order.phase === 'EARLY').map((order) => order.status),
    ['FILLED', 'FILLED', 'FILLED', 'WAITING']);
  assert.deepEqual(f.snap().currentWindow.orders.UP
    .filter((order) => order.phase === 'EARLY').slice(0, 3).map((order) => order.requestedShares),
    [500, 500, 500]);
  assert.equal(f.snap().positions.reduce((sum, position) => sum + position.shares, 0), 1_500);
});

test('price increases do not take profit or rearm positions', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  f.quote('UP', 90_000, 0.99, 1);
  const state = f.snap();
  assert.equal(state.positions.length, 1);
  assert.equal(state.positions[0].status, 'OPEN');
  assert.equal(state.positions[0].remainingShares, 500);
  assert.equal(state.trades.length, 0);
  assert.equal(state.account.cash, 9_800);
  assert.equal(state.currentWindow.targets, undefined);
  assert.equal(state.currentWindow.targetHit, undefined);
  assert.equal(state.currentWindow.cycleNumber, undefined);
});

test('the 2:30 entry cutoff cancels unfilled rungs but keeps filled shares', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  f.quote('DOWN', 149_800, 0.59, 0.60);
  f.quote('UP', 149_900, 0.29, 0.30);
  assert.equal(f.snap().currentWindow.orders.UP.find((order) =>
    order.phase === 'LATE' && order.price === 0.3).status, 'RESTING');
  f.quote('UP', 150_000, 0.29, 0.30);
  f.quote('UP', 160_000, 0.09, 0.10);
  const state = f.snap();
  assert.equal(state.currentWindow.entriesAllowed, false);
  assert.equal(state.currentWindow.entriesClosedAt, START + 150_000);
  assert.equal(state.currentWindow.orders.UP[0].status, 'FILLED');
  assert.equal(state.currentWindow.orders.UP.find((order) =>
    order.phase === 'LATE' && order.price === 0.3).status, 'CANCELLED_ENTRY_CUTOFF');
  assert.equal(state.positions.length, 1);
  assert.equal(state.positions[0].remainingShares, 500);
  assert.equal(state.account.cash, 9_800);
});

test('positions remain open for official result at the five-minute cutoff', async () => {
  const f = await fixture({ winner: 'UP' });
  await enterAt(f, 'UP', 0.4, 1_200);
  f.quote('UP', WINDOW - 500, 0.35, 0.36);
  await f.bot.closeExpiredWindow(f.bot.currentWindow, START + WINDOW + 1);
  const position = f.bot.state.positions[0];
  assert.equal(position.status, 'PENDING_RESOLUTION');
  assert.equal(position.remainingShares, 500);
  assert.equal(f.bot.state.account.cash, 9_800);
  assert.equal(f.bot.state.account.fees, 0);
  assert.equal(f.bot.state.trades.length, 0);
  assert.equal(f.snap().account.equity, null);
  assert.equal(f.snap().account.unpricedPositions, 1);

  await f.bot.resolvePendingPositions(START + WINDOW + 7_000);
  assert.equal(f.bot.state.positions[0].status, 'CLOSED');
  assert.equal(f.bot.state.account.cash, 10_300);
  assert.equal(f.bot.state.account.realizedPnl, 300);
  assert.equal(f.bot.state.account.settlements, 1);
  assert.equal(f.bot.state.account.fees, 0);
  assert.equal(f.bot.state.trades[0].reason, 'SETTLEMENT_WIN');
});

test('settlement losses do not carry into later windows', async () => {
  const f = await fixture({ winner: 'DOWN' });
  await enterAt(f, 'UP', 0.4, 1_200);
  await f.bot.closeExpiredWindow(f.bot.currentWindow, START + WINDOW + 1);
  await f.bot.resolvePendingPositions(START + WINDOW + 7_000);
  assert.equal(f.bot.state.account.realizedPnl, -200);
  assert.equal(f.bot.state.account.cash, 9_800);
  assert.equal(f.bot.state.account.unrecoveredLosses, undefined);

  await f.tick(WINDOW + 8_000);
  assert.equal(f.snap().currentWindow.roundTarget, undefined);
  assert.equal(f.snap().account.unrecoveredLosses, undefined);
});

test('rung sizes stay at the prior sizing formula without a round target', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  await enterAt(f, 'UP', 0.3, 2_000);
  assert.deepEqual(f.snap().currentWindow.orders.UP.slice(0, 2).map((order) => order.requestedShares),
    [500, 500]);
  assert.equal(f.snap().account.unrecoveredLosses, undefined);
  assert.equal(f.snap().currentWindow.roundTarget, undefined);
});

test('reset archives the current paper ledger once and starts fresh at $10,000', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'round50-'));
  const ledgerPath = path.join(directory, 'anyclaw-btc5m-round-50-dynamic-v1.json');
  const previous = {
    schemaVersion: 1,
    strategyId: 'anyclaw-btc5m-resolution-ladder-late-opposite-double-paper-v1',
    trades: [{}, {}],
    positions: [{ status: 'OPEN', remainingShares: 500 }],
    account: { cash: 9_900, realizedPnl: -100, unrecoveredLosses: 100 },
  };
  await fs.writeFile(ledgerPath, JSON.stringify(previous));
  const api = {
    getBtcMarket: async () => null,
    getBook: async () => ({}),
    getMarket: async () => null,
    resolvedWinner: () => null,
  };
  const options = { env: { BOT_STATE_DIR: directory }, api, listen: false };
  const first = await startApplication(options);
  await first.bot.stopAndFlush();
  assert.equal(first.bot.snapshot().historyReset.previousTradeCount, 2);
  assert.equal(first.bot.snapshot().historyReset.previousOpenPositionCount, 1);
  assert.equal(first.bot.snapshot().account.cash, 10_000);
  assert.equal(first.bot.snapshot().trades.length, 0);
  assert.equal(first.bot.snapshot().positions.length, 0);
  const archivePath = path.join(directory, first.bot.snapshot().historyReset.archiveName);
  assert.deepEqual(JSON.parse(await fs.readFile(archivePath, 'utf8')), previous);
  const store = new PaperLedgerStore(ledgerPath);
  const saved = store.load();
  saved.account.cash = 9_500;
  await store.save(saved);
  const second = await startApplication(options);
  await second.bot.stopAndFlush();
  assert.equal(second.bot.snapshot().account.cash, 9_500);
  assert.equal(second.bot.snapshot().account.unrecoveredLosses, undefined);
  assert.equal((await fs.readdir(directory)).filter((name) => name.includes('.archive-')).length, 1);
  assert.equal(second.bot.snapshot().strategy.id, Bot.STRATEGY.id);
  await fs.rm(directory, { recursive: true, force: true });
});
