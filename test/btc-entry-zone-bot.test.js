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

test('uses five-minute windows and a fresh $10,000 paper ledger', async () => {
  const f = await fixture();
  const state = f.snap();
  assert.equal(Bot.STRATEGY.id, 'anyclaw-btc5m-combined-round-50-dynamic-rungs-paper-v1');
  assert.equal(state.currentWindow.end - state.currentWindow.start, WINDOW);
  assert.deepEqual(Bot.STRATEGY.entryRungs, [0.4, 0.3, 0.2, 0.1]);
  assert.equal(Bot.STRATEGY.roundTarget, 100);
  assert.equal(Bot.STRATEGY.sizingTarget, 50);
  assert.equal(Bot.STRATEGY.baseSharesPerRung, 500);
  assert.equal(state.account.cash, 10_000);
  assert.equal(state.account.unrecoveredLosses, 0);
  assert.equal(state.currentWindow.roundTarget, 100);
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

test('the $100 target keeps the prior $50 sizing basis and fills fee-free', async () => {
  const f = await fixture();
  const order = await enterAt(f, 'UP', 0.4, 1_200);
  const position = f.snap().positions[0];
  assert.equal(order.status, 'FILLED');
  assert.equal(order.requestedShares, 500);
  assert.equal(position.shares, 500);
  assert.equal(position.totalEntryCost, 200);
  assert.equal(f.snap().account.fees, 0);
  assert.equal(f.snap().currentWindow.targets.UP, 0.6);
});

test('deeper rung sizes cover the accumulated marked loss at the one-rung-up anchor', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  await enterAt(f, 'UP', 0.3, 2_000);
  await enterAt(f, 'UP', 0.2, 3_000);
  await enterAt(f, 'UP', 0.1, 4_000);
  const orders = f.snap().currentWindow.orders.UP;
  assert.deepEqual(orders.map((order) => order.requestedShares), [500, 500, 1_000, 2_000]);
  assert.equal(f.snap().positions.reduce((sum, position) => sum + position.shares, 0), 4_000);
  assert.equal(f.snap().currentWindow.targets.UP, 0.22);
});

test('a gap below several rungs fills each crossed limit without skipping the later rungs', async () => {
  const f = await fixture();
  f.quote('UP', 1_200, 0.14, 0.15);
  assert.deepEqual(f.snap().currentWindow.orders.UP.map((order) => order.status),
    ['RESTING', 'RESTING', 'RESTING', 'WAITING']);
  f.quote('UP', 1_300, 0.14, 0.15);
  assert.deepEqual(f.snap().currentWindow.orders.UP.map((order) => order.status),
    ['FILLED', 'FILLED', 'FILLED', 'WAITING']);
  assert.deepEqual(f.snap().currentWindow.orders.UP.slice(0, 3).map((order) => order.requestedShares),
    [500, 500, 500]);
  assert.equal(f.snap().positions.reduce((sum, position) => sum + position.shares, 0), 1_500);
});

test('target closes both sides and rearms a fresh cycle before 2:50', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  await enterAt(f, 'DOWN', 0.4, 2_000);
  const target = f.snap().currentWindow.targets.UP;
  assert.ok(target > 0.4 && target < 0.7);
  f.quote('UP', 2_300, target, target + 0.01);
  const state = f.snap();
  assert.equal(state.currentWindow.targetHit, false);
  assert.equal(state.currentWindow.cycleNumber, 2);
  assert.equal(state.currentWindow.completedCycles, 1);
  assert.equal(state.currentWindow.status, 'MARKET_READY');
  assert.equal(state.currentWindow.cycles[0].targetHitSide, 'UP');
  assert.equal(state.positions.filter((position) => position.status === 'OPEN').length, 0);
  assert.equal(state.trades.length, 2);
  assert.ok(state.account.realizedPnl >= 100);
  assert.equal(state.account.unrecoveredLosses, 0);

  const firstCycleTradeId = state.trades[0].id;
  await enterAt(f, 'UP', 0.4, 2_500);
  assert.equal(f.snap().currentWindow.cycleNumber, 2);
  assert.equal(f.snap().currentWindow.targets.UP, 0.6);
  assert.notEqual(f.snap().positions[0].id, firstCycleTradeId);
  f.quote('UP', 2_700, 0.6, 0.61);
  assert.equal(f.snap().currentWindow.cycleNumber, 3);
  assert.equal(f.snap().currentWindow.targetCyclesCompleted, 2);
  assert.ok(f.snap().currentWindow.totalRealizedPnl >= 200);
});

test('a target hit at or after 2:50 does not rearm', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  const target = f.snap().currentWindow.targets.UP;
  f.quote('UP', 170_000, target, target + 0.01);
  const state = f.snap();
  assert.equal(state.currentWindow.targetHit, true);
  assert.equal(state.currentWindow.cycleNumber, 1);
  assert.equal(state.currentWindow.targetCyclesCompleted, 1);
  assert.equal(state.currentWindow.rearmAvailable, false);
  assert.equal(state.currentWindow.status, 'TARGET_HIT');
});

test('cutoff losses carry into the next round target and partial gains reduce the carry', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  f.quote('UP', WINDOW - 500, 0.35, 0.36);
  await f.bot.closeExpiredWindow(f.bot.currentWindow, START + WINDOW + 1);
  const firstLoss = -f.bot.state.windows[0].realizedPnl;
  assert.ok(firstLoss > 0);
  near(f.bot.state.account.unrecoveredLosses, firstLoss);

  await f.tick(WINDOW + 1_000);
  assert.ok(f.snap().currentWindow.roundTarget > 100);
  near(f.snap().currentWindow.roundTarget, 100 + firstLoss);
  await enterAt(f, 'UP', 0.4, WINDOW + 1_200);
  f.quote('UP', (2 * WINDOW) - 500, 0.43, 0.44);
  await f.bot.closeExpiredWindow(f.bot.currentWindow, START + (2 * WINDOW) + 1);
  const partialGain = f.bot.state.windows[1].realizedPnl;
  assert.ok(partialGain > 0);
  near(f.bot.state.account.unrecoveredLosses, Math.max(0, firstLoss - partialGain));
});

test('hitting the loss-adjusted target clears the recovery carry', async () => {
  const f = await fixture();
  f.bot.state.account.unrecoveredLosses = 20;
  await f.tick(WINDOW + 1_000);
  assert.equal(f.snap().currentWindow.roundTarget, 120);
  await enterAt(f, 'UP', 0.4, WINDOW + 1_200);
  assert.equal(f.snap().currentWindow.orders.UP[0].requestedShares, 500);
  assert.equal(f.snap().currentWindow.targets.UP, 0.64);
  f.quote('UP', WINDOW + 1_500, 0.64, 0.65);
  const state = f.snap();
  assert.equal(state.currentWindow.targetHit, false);
  assert.equal(state.currentWindow.cycleNumber, 2);
  assert.ok(state.currentWindow.cycles[0].realizedPnl >= 120);
  assert.ok(state.account.realizedPnl >= 120);
  assert.equal(state.account.unrecoveredLosses, 0);
});

test('migration reconstructs outstanding losses from existing closed rounds', async () => {
  const f = await fixture();
  const saved = structuredClone(f.bot.state);
  delete saved.account.unrecoveredLosses;
  const activeWindow = saved.windows[0];
  activeWindow.start = START + (2 * WINDOW);
  activeWindow.end = START + (3 * WINDOW);
  activeWindow.closedAt = null;
  activeWindow.status = 'MARKET_READY';
  activeWindow.realizedPnl = 0;
  saved.windows = [
    { start: START, end: START + WINDOW, closedAt: START + WINDOW, status: 'CLOSED', realizedPnl: -30 },
    { start: START + WINDOW, end: START + (2 * WINDOW), closedAt: START + (2 * WINDOW), status: 'CLOSED', realizedPnl: 10 },
    activeWindow,
  ];
  saved.currentWindowStart = START + (2 * WINDOW);
  const store = { load: () => saved, save: async () => {} };
  const restored = new Bot({ now: f.clock, marketData: f.bot.marketData, store });
  await restored.initialize();
  const state = restored.snapshot(f.clock());
  assert.equal(state.account.unrecoveredLosses, 20);
  assert.equal(state.currentWindow.roundTarget, 120);
});

test('upgrade raises the active window to the $100 baseline without resetting loss carry', async () => {
  const f = await fixture();
  const saved = structuredClone(f.bot.state);
  saved.account.unrecoveredLosses = 20;
  saved.windows[0].roundTarget = 70;
  const store = { load: () => saved, save: async () => {} };
  const restored = new Bot({ now: f.clock, marketData: f.bot.marketData, store });
  await restored.initialize();
  const state = restored.snapshot(f.clock());
  assert.equal(state.account.unrecoveredLosses, 20);
  assert.equal(state.currentWindow.roundTarget, 120);
});

test('five-minute cutoff cancels pending rungs and sells open shares with taker fees', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  f.quote('UP', WINDOW - 500, 0.35, 0.36);
  await f.bot.closeExpiredWindow(f.bot.currentWindow, START + WINDOW + 1);
  const state = f.snap();
  assert.equal(state.account.fees > 0, true);
  assert.equal(state.trades[0].reason, 'WINDOW_CLOSE');
  assert.equal(state.trades[0].shares, 500);
  near(state.trades[0].pnl, 500 * 0.35 - 500 * 0.05 * 0.35 * 0.65 - 200);
  assert.equal(state.currentWindow.status, 'CLOSED');
  assert.ok(state.currentWindow.orders.UP.every((order) => order.status === 'CANCELLED_WINDOW_END'
    || order.status === 'FILLED'));
});

test('cutoff leaves unsold shares pending for official settlement', async () => {
  const f = await fixture({ winner: 'DOWN' });
  await enterAt(f, 'UP', 0.4, 1_200);
  f.quote('UP', WINDOW - 500, 0.35, 0.36, 100);
  await f.bot.closeExpiredWindow(f.bot.currentWindow, START + WINDOW + 1);
  const pending = f.snap().positions.find((position) => position.status === 'PENDING_RESOLUTION');
  assert.equal(pending.remainingShares, 400);
  assert.equal(f.snap().account.unrecoveredLosses, 0);
  f.bot.marketData.getMarket = async (id) => ({ id, winner: 'DOWN' });
  f.bot.marketData.resolvedWinner = (market) => market.winner;
  await f.bot.resolvePendingPositions(START + WINDOW + 7_000);
  assert.equal(f.bot.state.positions.find((position) => position.id === pending.id).status, 'CLOSED');
  assert.equal(f.snap().account.settlements, 1);
  near(f.snap().account.unrecoveredLosses, -f.bot.currentWindow.realizedPnl);
  near(f.bot.currentWindow.cycles[0].realizedPnl, f.bot.currentWindow.realizedPnl);
  near(f.bot.currentWindow.totalRealizedPnl, f.bot.currentWindow.realizedPnl);
});

test('the first five-minute startup archives the prior fifteen-minute ledger once', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'round50-'));
  const previous = path.join(directory, 'anyclaw-btc15m-limit-090-v1.json');
  await fs.writeFile(previous, JSON.stringify({
    strategyId: 'anyclaw-btc15m-limit-090-paper-v1',
    trades: [{}, {}],
    positions: [],
    account: { cash: 9_900 },
  }));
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
  const store = new PaperLedgerStore(path.join(directory, 'anyclaw-btc5m-round-50-dynamic-v1.json'));
  const saved = store.load();
  saved.account.cash = 9_500;
  saved.account.unrecoveredLosses = 23.5;
  await store.save(saved);
  const second = await startApplication(options);
  await second.bot.stopAndFlush();
  assert.equal(second.bot.snapshot().account.cash, 9_500);
  assert.equal(second.bot.snapshot().account.unrecoveredLosses, 23.5);
  assert.equal((await fs.readdir(directory)).filter((name) => name.includes('.archive-')).length, 1);
  assert.ok(await fs.readFile(previous, 'utf8'));
  await fs.rm(directory, { recursive: true, force: true });
});
