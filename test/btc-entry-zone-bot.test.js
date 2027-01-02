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
const RESET_REQUEST_ID = 'anyclaw-btc5m-10s-band-reset-20270102-v1';

async function fixture({ openAt = 1_000, winner = null, store = null, ask = 0.60 } = {}) {
  let clock = START + openAt;
  const marketData = {
    getBtcMarket: async (start, windowMs) => ({
      id: `m-${start}`, start, end: start + windowMs, title: 'BTC',
      tokens: { UP: 'u', DOWN: 'd' },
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
  const book = (side, at, bids, asks) => {
    clock = START + at;
    bot.applyBook(side, { bids, asks }, clock);
  };
  const evaluate = (at) => { clock = START + at; bot.evaluate(clock); };
  const tick = async (at) => { clock = START + at; await bot.tick(clock); };
  const snap = () => bot.snapshot(clock);
  return { bot, quote, book, evaluate, tick, snap, clock: () => clock };
}

test('starts a fresh $10,000 paper account with the 10-second band rules', async () => {
  const f = await fixture();
  const state = f.snap();
  assert.equal(Bot.STRATEGY.id, 'anyclaw-btc5m-10s-band-025-045-market-buys-paper-v1');
  assert.equal(Bot.STRATEGY.mode, 'PAPER ONLY');
  assert.equal(Bot.STRATEGY.entryOrderType, 'MARKET');
  assert.equal(Bot.STRATEGY.windowMs, WINDOW);
  assert.equal(Bot.STRATEGY.entryIntervalMs, 10_000);
  assert.equal(Bot.STRATEGY.entryBlocksPerWindow, 12);
  assert.equal(Bot.STRATEGY.entryNotional, 50);
  assert.equal(Bot.STRATEGY.entryMinAsk, 0.25);
  assert.equal(Bot.STRATEGY.entryMaxAsk, 0.45);
  assert.equal(Bot.STRATEGY.entryCutoffMs, 120_000);
  assert.equal(state.account.startingCapital, 10_000);
  assert.equal(state.account.cash, 10_000);
  assert.equal(state.liveOrderSubmission, false);
  assert.equal(state.currentWindow.entriesAllowed, true);
});

test('buys $50 gross notional of the qualifying side and accounts for taker fees', async () => {
  const f = await fixture();
  f.quote('UP', 1_000, 0.29, 0.30);

  const order = f.bot.currentWindow.entryOrders[0];
  const position = f.bot.state.positions[0];
  assert.equal(order.status, 'FILLED');
  assert.equal(order.signalSide, 'UP');
  assert.equal(order.purchaseSide, 'UP');
  assert.equal(order.phase, 'TEN_SECOND_BAND');
  assert.equal(order.requestedNotional, 50);
  assert.equal(order.fillCost, 50);
  assert.equal(order.remainderNotional, 0);
  assert.equal(position.side, 'UP');
  assert.equal(position.signalSide, 'UP');
  assert.equal(position.rungPrice, null);
  assert.equal(position.totalEntryCost, 50);
  assert.equal(position.entryFees, 1.75);
  assert.equal(f.snap().account.cash, 9_948.25);
  assert.equal(f.snap().account.fees, 1.75);
  assert.equal(f.snap().currentWindow.orders.UP[0].requestedNotional, 50);
});

test('both sides can buy independently in the same ten-second block', async () => {
  const f = await fixture();
  f.quote('UP', 1_000, 0.29, 0.30);
  f.quote('DOWN', 5_000, 0.29, 0.30);

  assert.deepEqual(f.bot.currentWindow.entryOrders.map((order) => order.purchaseSide), ['UP', 'DOWN']);
  assert.ok(f.bot.currentWindow.entryOrders.every((order) => order.requestedNotional === 50));
  assert.deepEqual(f.bot.state.positions.map((position) => position.side), ['DOWN', 'UP']);
  assert.equal(f.snap().currentWindow.entriesOpened, 2);
});

test('a ten-second block remains eligible until its boundary, then allows a new order', async () => {
  const f = await fixture();
  f.quote('UP', 1_000, 0.45, 0.46);
  assert.equal(f.bot.currentWindow.entryOrders.length, 0);

  f.quote('UP', 9_999, 0.44, 0.45);
  assert.equal(f.bot.currentWindow.entryOrders.length, 1);
  assert.equal(f.bot.currentWindow.entryOrders[0].entryBlockIndex, 0);
  assert.equal(f.bot.currentWindow.entryOrders[0].status, 'FILLED');

  f.quote('UP', 10_000, 0.29, 0.30);
  assert.equal(f.bot.currentWindow.entryOrders.length, 2);
  assert.equal(f.bot.currentWindow.entryOrders[1].entryBlockIndex, 1);
});

test('each side triggers at most once per block, even if price re-enters the band', async () => {
  const f = await fixture();
  f.quote('UP', 1_000, 0.29, 0.30);
  f.quote('UP', 5_000, 0.44, 0.45);
  assert.equal(f.bot.currentWindow.entryOrders.length, 1);

  f.quote('UP', 10_000, 0.29, 0.30);
  assert.equal(f.bot.currentWindow.entryOrders.length, 2);
  assert.deepEqual(f.bot.currentWindow.entryOrders.map((order) => order.entryBlockIndex), [0, 1]);
});

test('snapshot aggregates current and previous window shares and weighted average entry prices', async () => {
  const f = await fixture();
  f.quote('UP', 1_000, 0.29, 0.30);
  f.quote('DOWN', 5_000, 0.34, 0.35);
  f.book('UP', 10_000, [{ price: 0.50, size: 10_000 }], [{ price: 0.51, size: 10_000 }]);
  f.book('DOWN', 10_000, [{ price: 0.50, size: 10_000 }], [{ price: 0.51, size: 10_000 }]);
  f.evaluate(10_000);
  f.quote('UP', 11_000, 0.39, 0.40);

  await f.tick(WINDOW + 1_000);
  f.quote('UP', WINDOW + 1_500, 0.24, 0.25);
  f.quote('DOWN', WINDOW + 2_000, 0.44, 0.45);

  const state = f.snap();
  assert.equal(state.currentWindow.start, START + WINDOW);
  assert.equal(state.previousWindow.start, START);
  assert.equal(state.previousWindow.sideTotals.UP.entries, 2);
  assert.equal(state.previousWindow.sideTotals.UP.shares, 291.666666);
  assert.equal(state.previousWindow.sideTotals.UP.averageEntryPrice, 0.342857);
  assert.equal(state.previousWindow.sideTotals.DOWN.shares, 142.857142);
  assert.equal(state.previousWindow.sideTotals.DOWN.averageEntryPrice, 0.35);
  assert.equal(state.currentWindow.sideTotals.UP.shares, 200);
  assert.equal(state.currentWindow.sideTotals.UP.averageEntryPrice, 0.25);
  assert.equal(state.currentWindow.sideTotals.DOWN.shares, 111.111111);
  assert.equal(state.currentWindow.sideTotals.DOWN.averageEntryPrice, 0.45);
});

test('only asks inside the inclusive band trigger entries', async () => {
  const f = await fixture();
  f.quote('UP', 1_000, 0.23, 0.24);
  f.quote('DOWN', 2_000, 0.46, 0.46);
  assert.equal(f.bot.currentWindow.entryOrders.length, 0);

  f.quote('UP', 3_000, 0.24, 0.25);
  f.quote('DOWN', 4_000, 0.44, 0.45);
  assert.deepEqual(f.bot.currentWindow.entryOrders.map((order) => order.referenceAsk), [0.25, 0.45]);
});

test('market buys spend up to $50 across visible asks and can sweep above the band', async () => {
  const f = await fixture();
  f.book('UP', 999, [
    { price: 0.39, size: 10_000 },
  ], [
    { price: 0.40, size: 50 },
    { price: 0.52, size: 100 },
  ]);
  f.evaluate(1_000);

  const order = f.bot.currentWindow.entryOrders[0];
  const position = f.bot.state.positions[0];
  assert.equal(order.referenceAsk, 0.40);
  assert.equal(order.fillCost, 50);
  assert.ok(position.entryFills.some((fill) => fill.price === 0.52));
  assert.ok(order.averageFillPrice > 0.40);
  assert.ok(order.totalFees > 0);
});

test('visible depth below $50 creates a partial fill and cancels the remainder', async () => {
  const f = await fixture();
  f.book('UP', 999, [{ price: 0.29, size: 1_000 }], [{ price: 0.30, size: 100 }]);
  f.evaluate(1_000);

  const order = f.bot.currentWindow.entryOrders[0];
  assert.equal(order.status, 'PARTIALLY_FILLED_MARKET');
  assert.equal(order.filledShares, 100);
  assert.equal(order.fillCost, 30);
  assert.equal(order.remainderNotional, 20);
  assert.equal(order.remainderStatus, 'CANCELLED_IMMEDIATELY');
  assert.equal(f.bot.state.positions[0].shares, 100);
});

test('the 2:00 cutoff blocks new buys and preserves positions already entered', async () => {
  const f = await fixture();
  f.quote('UP', 119_999, 0.29, 0.30);
  assert.equal(f.bot.currentWindow.entryOrders.length, 1);

  f.quote('DOWN', 120_000, 0.29, 0.30);
  const state = f.snap();
  assert.equal(state.currentWindow.entriesAllowed, false);
  assert.equal(state.currentWindow.entriesClosedAt, START + 120_000);
  assert.equal(state.currentWindow.orders.DOWN.length, 0);
  assert.equal(f.bot.currentWindow.entryOrders.length, 1);
  assert.equal(state.positions.length, 1);
});

test('positions stay open to official five-minute settlement', async () => {
  const f = await fixture({ winner: 'UP' });
  f.quote('UP', 1_000, 0.29, 0.30);
  const position = f.bot.state.positions[0];
  await f.bot.closeExpiredWindow(f.bot.currentWindow, START + WINDOW + 1);
  assert.equal(position.status, 'PENDING_RESOLUTION');
  assert.equal(position.remainingShares, position.shares);
  assert.equal(f.bot.state.trades.length, 0);

  await f.bot.resolvePendingPositions(START + WINDOW + 7_000);
  assert.equal(position.status, 'CLOSED');
  assert.equal(position.resolutionWinner, 'UP');
  assert.equal(f.bot.state.account.settlements, 1);
  assert.equal(f.bot.state.trades[0].reason, 'SETTLEMENT_WIN');
  const expectedPnl = position.shares - position.totalEntryCost - position.entryFees;
  assert.ok(Math.abs(f.bot.state.account.realizedPnl - expectedPnl) < 1e-6);
});

test('reset archives the live v5 ledger and starts a clean $10,000 ledger once', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'anyclaw-band-'));
  const oldLedgerPath = path.join(directory, 'anyclaw-btc5m-reversed-side-market-buys-paper-v5.json');
  const previous = {
    schemaVersion: 1,
    strategyId: 'anyclaw-btc5m-reversed-side-market-buys-paper-v5',
    trades: Array.from({ length: 221 }, (_, index) => ({ id: `old-${index}` })),
    positions: [
      { status: 'OPEN', remainingShares: 500 },
      { status: 'PENDING_RESOLUTION', remainingShares: 250 },
    ],
    account: { cash: 0, realizedPnl: -10_000 },
  };
  await fs.writeFile(oldLedgerPath, JSON.stringify(previous));
  const api = {
    getBtcMarket: async () => null,
    getBook: async () => ({}),
    getMarket: async () => null,
    resolvedWinner: () => null,
  };
  const options = { env: { BOT_STATE_DIR: directory }, api, listen: false };

  const first = await startApplication(options);
  await first.bot.stopAndFlush();
  const firstState = first.bot.snapshot();
  assert.equal(firstState.historyReset.requestId, RESET_REQUEST_ID);
  assert.equal(firstState.historyReset.previousStrategyId, previous.strategyId);
  assert.equal(firstState.historyReset.previousTradeCount, 221);
  assert.equal(firstState.historyReset.previousOpenPositionCount, 2);
  assert.equal(firstState.account.cash, 10_000);
  assert.equal(firstState.account.realizedPnl, 0);
  assert.equal(firstState.trades.length, 0);
  assert.equal(firstState.positions.length, 0);
  const archivePath = path.join(directory, firstState.historyReset.archiveName);
  assert.deepEqual(JSON.parse(await fs.readFile(archivePath, 'utf8')), previous);
  assert.deepEqual(JSON.parse(await fs.readFile(oldLedgerPath, 'utf8')), previous);

  const second = await startApplication(options);
  await second.bot.stopAndFlush();
  assert.equal(second.bot.snapshot().strategy.id, Bot.STRATEGY.id);
  assert.equal(second.bot.snapshot().account.cash, 10_000);
  assert.equal(second.bot.snapshot().historyReset.requestId, RESET_REQUEST_ID);
  assert.equal((await fs.readdir(directory)).filter((name) => name.includes('.archive-')).length, 1);
  await fs.rm(directory, { recursive: true, force: true });
});
