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
  const bookOnly = (side, at, bid, bestAsk, bidSize = 10_000, askSize = 10_000) => {
    clock = START + at;
    bot.applyBook(side, {
      bids: [{ price: bid, size: bidSize }],
      asks: [{ price: bestAsk, size: askSize }],
    }, clock);
  };
  const tick = async (at) => { clock = START + at; await bot.tick(clock); };
  const snap = () => bot.snapshot(clock);
  return { bot, quote, bookOnly, tick, snap, clock: () => clock };
}

const near = (actual, expected, tolerance = 1e-4) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

async function enterAt(f, side, rung, at) {
  const purchaseSide = side === 'UP' ? 'DOWN' : 'UP';
  const purchaseAsk = Math.round((1 - rung) * 100) / 100;
  f.bookOnly(purchaseSide, at - 1, purchaseAsk - 0.01, purchaseAsk);
  f.quote(side, at, rung - 0.01, rung);
  return f.bot.currentWindow.orders[side].find((item) => item.price === rung);
}

test('uses five-minute windows, a fresh $10,000 ledger, and no profit target', async () => {
  const f = await fixture();
  const state = f.snap();
  assert.equal(Bot.STRATEGY.id, 'anyclaw-btc5m-reversed-side-market-buys-paper-v5');
  assert.equal(Bot.STRATEGY.entryOrderType, 'MARKET');
  assert.equal(state.currentWindow.end - state.currentWindow.start, WINDOW);
  assert.deepEqual(Bot.STRATEGY.entryRungs, [0.4, 0.3, 0.2, 0.1]);
  assert.equal(Bot.STRATEGY.sizingTarget, 50);
  assert.equal(Bot.STRATEGY.baseSharesPerRung, 500);
  assert.equal(Bot.STRATEGY.strategySwitchMs, 75_000);
  assert.equal(Bot.STRATEGY.timedBuyIntervalMs, 15_000);
  assert.equal(Bot.STRATEGY.timedBuyShares, 500);
  assert.equal(Bot.STRATEGY.timedBuyMaxAsk, 0.80);
  assert.equal(Bot.STRATEGY.entryCutoffMs, 150_000);
  assert.equal(state.account.cash, 10_000);
  assert.equal(state.account.unrecoveredLosses, undefined);
  assert.equal(state.currentWindow.roundTarget, undefined);
  assert.equal(state.liveOrderSubmission, false);
});

test('each UP and DOWN rung signal immediately market-buys the opposite outcome', async () => {
  const upSignal = await fixture();
  upSignal.quote('UP', 1_100, 0.49, 0.50);
  assert.equal(upSignal.bot.currentWindow.orders.UP.filter((o) => o.status === 'FILLED').length, 0);
  upSignal.quote('UP', 1_200, 0.39, 0.40);
  const upOrder = upSignal.bot.currentWindow.orders.UP[0];
  assert.equal(upOrder.status, 'FILLED');
  assert.equal(upOrder.signalSide, 'UP');
  assert.equal(upOrder.purchaseSide, 'DOWN');
  assert.equal(upOrder.price, 0.40);
  assert.equal(upOrder.orderType, 'MARKET');
  assert.equal(upOrder.referenceAsk, 0.60);
  assert.equal(upOrder.averageFillPrice, 0.60);
  const displayedUpOrder = upSignal.snap().currentWindow.orders.DOWN
    .find((order) => order.signalSide === 'UP' && order.price === 0.40);
  assert.equal(displayedUpOrder?.purchaseSide, 'DOWN');
  assert.equal(displayedUpOrder?.orderType, 'MARKET');

  const downSignal = await fixture();
  downSignal.quote('DOWN', 1_200, 0.39, 0.40);
  const downOrder = downSignal.bot.currentWindow.orders.DOWN[0];
  assert.equal(downOrder.status, 'FILLED');
  assert.equal(downOrder.signalSide, 'DOWN');
  assert.equal(downOrder.purchaseSide, 'UP');
  assert.equal(downOrder.price, 0.40);
});

test('market fills sweep visible asks and charge the taker fee', async () => {
  const f = await fixture();
  f.bot.applyBook('DOWN', {
    bids: [{ price: 0.59, size: 10_000 }],
    asks: [{ price: 0.60, size: 100 }, { price: 0.65, size: 500 }],
  }, START + 1_199);
  f.quote('UP', 1_200, 0.39, 0.40);
  const order = f.bot.currentWindow.orders.UP[0];
  const position = f.snap().positions[0];
  assert.equal(order.status, 'FILLED');
  assert.equal(order.requestedShares, 500);
  assert.equal(position.shares, 500);
  assert.equal(position.side, 'DOWN');
  assert.equal(position.signalSide, 'UP');
  assert.equal(position.totalEntryCost, 320);
  assert.equal(position.entryFees, 5.75);
  assert.equal(position.remainingCostBasis, 325.75);
  assert.equal(order.averageFillPrice, 0.64);
  assert.equal(f.snap().account.fees, 5.75);
  assert.equal(f.snap().account.cash, 9_674.25);
  assert.equal(f.snap().currentWindow.targets, undefined);
});

test('timed buys start at 1:15 and immediately market-buy opposite the expensive side', async () => {
  const f = await fixture();
  f.quote('UP', 74_900, 0.59, 0.60);
  f.quote('DOWN', 74_900, 0.69, 0.70);
  f.quote('UP', 75_000, 0.59, 0.60);

  const order = f.bot.currentWindow.lateBuys[0];
  assert.equal(order.status, 'FILLED');
  assert.equal(order.phase, 'TIMED_OPPOSITE_EXPENSIVE');
  assert.equal(order.signalSide, 'DOWN');
  assert.equal(order.purchaseSide, 'UP');
  assert.equal(order.price, 0.60);
  assert.equal(order.orderType, 'MARKET');
  assert.equal(order.requestedShares, 500);

  const state = f.snap();
  assert.equal(order.status, 'FILLED');
  assert.equal(order.requestedShares, 500);
  assert.equal(state.positions.length, 1);
  assert.equal(state.positions[0].side, 'UP');
  assert.equal(state.positions[0].signalSide, 'DOWN');
  assert.equal(state.positions[0].shares, 500);
  assert.equal(state.positions[0].totalEntryCost, 300);
  assert.equal(state.positions[0].entryFees, 6);
  assert.equal(state.account.fees, 6);
  assert.equal(state.account.cash, 9_694);
});

test('timed market buys repeat every 15 seconds and gate on opposite-side best ask', async () => {
  const f = await fixture();
  f.quote('UP', 74_900, 0.79, 0.80);
  f.quote('DOWN', 74_900, 0.89, 0.90);
  f.quote('UP', 75_000, 0.79, 0.80);
  assert.equal(f.bot.currentWindow.lateBuys.length, 0);
  assert.equal(f.bot.currentWindow.lastTimedBuySlot, 0);

  f.quote('DOWN', 89_900, 0.78, 0.79);
  f.quote('UP', 90_000, 0.77, 0.78);
  assert.equal(f.bot.currentWindow.lateBuys.length, 1);
  assert.equal(f.bot.currentWindow.lateBuys[0].signalSide, 'DOWN');
  assert.equal(f.bot.currentWindow.lateBuys[0].purchaseSide, 'UP');
  assert.equal(f.bot.currentWindow.lateBuys[0].price, 0.78);
  assert.equal(f.bot.currentWindow.lateBuys[0].orderType, 'MARKET');
  assert.equal(f.bot.currentWindow.lateBuys[0].status, 'FILLED');
  assert.equal(f.bot.currentWindow.lateBuys[0].requestedShares, 500);
});

test('a thin market book cancels the unfilled buy remainder immediately', async () => {
  const f = await fixture();
  f.bookOnly('DOWN', 74_899, 0.59, 0.60, 10_000, 100);
  f.quote('UP', 74_900, 0.39, 0.40);
  const earlyOrder = f.bot.currentWindow.orders.UP[0];
  assert.equal(earlyOrder.status, 'PARTIALLY_FILLED_MARKET');
  assert.equal(earlyOrder.filledShares, 100);
  assert.equal(earlyOrder.remainderShares, 400);
  assert.equal(earlyOrder.remainderStatus, 'CANCELLED_IMMEDIATELY');

  f.bot.evaluate(START + 75_000);
  const state = f.snap();
  assert.equal(state.currentWindow.orders.DOWN.find((order) => order.price === 0.30).status,
    'CANCELLED_STRATEGY_SWITCH');
  assert.equal(state.currentWindow.orders.DOWN.find((order) =>
    order.signalSide === 'UP' && order.price === 0.40).filledShares, 100);
  assert.equal(state.positions[0].remainingShares, 100);
});

test('late scheduled buys remain separate from reversed first-phase positions', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  await enterAt(f, 'UP', 0.3, 2_000);
  f.quote('UP', 74_900, 0.59, 0.60);
  f.quote('DOWN', 74_900, 0.69, 0.70);
  f.quote('UP', 75_000, 0.59, 0.60);
  f.quote('UP', 75_100, 0.59, 0.60);

  const state = f.snap();
  assert.equal(state.positions.length, 3);
  assert.deepEqual(state.positions.filter((position) => position.signalSide === 'UP')
    .map((position) => position.rungPrice).sort(), [0.3, 0.4]);
  assert.equal(f.bot.currentWindow.lateBuys.length, 1);
  assert.equal(f.bot.currentWindow.lateBuys[0].signalSide, 'DOWN');
  assert.equal(f.bot.currentWindow.lateBuys[0].purchaseSide, 'UP');
  assert.equal(f.bot.currentWindow.lateBuys[0].requestedShares, 500);
  assert.deepEqual(state.positions.map((position) => [position.side, position.signalSide]),
    [['UP', 'DOWN'], ['DOWN', 'UP'], ['DOWN', 'UP']]);
});

test('deeper rung sizes retain the existing formula using actual market fill costs', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  await enterAt(f, 'UP', 0.3, 2_000);
  await enterAt(f, 'UP', 0.2, 3_000);
  await enterAt(f, 'UP', 0.1, 4_000);
  const orders = f.bot.currentWindow.orders.UP.filter((order) => order.phase === 'EARLY');
  assert.deepEqual(orders.map((order) => order.requestedShares), [500, 1_560, 8_463.81, 61_983.77]);
  assert.equal(orders[3].status, 'PARTIALLY_FILLED_MARKET');
  assert.equal(orders[3].remainderStatus, 'CANCELLED_IMMEDIATELY');
  assert.ok(f.snap().account.cash >= 0);
  assert.equal(f.snap().currentWindow.targets, undefined);
});

test('a gap below several rungs immediately executes each crossed market entry', async () => {
  const f = await fixture();
  f.quote('UP', 1_200, 0.14, 0.15);
  assert.deepEqual(f.bot.currentWindow.orders.UP
    .filter((order) => order.phase === 'EARLY').map((order) => order.status),
    ['FILLED', 'FILLED', 'FILLED', 'WAITING']);
  assert.equal(f.bot.currentWindow.orders.UP.filter((order) => order.status === 'FILLED').length, 3);
  assert.equal(f.snap().positions.length, 3);
  assert.ok(f.snap().positions.every((position) => position.side === 'DOWN'));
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
  assert.equal(state.account.cash, 9_694);
  assert.equal(state.currentWindow.targets, undefined);
  assert.equal(state.currentWindow.targetHit, undefined);
  assert.equal(state.currentWindow.cycleNumber, undefined);
});

test('the 2:30 cutoff stops new market entries and keeps already bought shares', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  f.quote('UP', 74_900, 0.59, 0.60);
  f.quote('DOWN', 74_900, 0.69, 0.70);
  f.quote('UP', 75_000, 0.59, 0.60);
  const timedOrder = f.bot.currentWindow.lateBuys[0];
  assert.equal(timedOrder.status, 'FILLED');
  f.quote('UP', 150_000, 0.29, 0.30);
  const state = f.snap();
  assert.equal(state.currentWindow.entriesAllowed, false);
  assert.equal(state.currentWindow.entriesClosedAt, START + 150_000);
  assert.equal(timedOrder.status, 'FILLED');
  assert.ok(state.positions.length >= 2);
  assert.equal(state.positions[0].remainingShares, 500);
  assert.ok(state.account.cash < 9_700);
});

test('positions remain open for official result at the five-minute cutoff', async () => {
  const f = await fixture({ winner: 'UP' });
  await enterAt(f, 'DOWN', 0.4, 1_200);
  f.quote('UP', WINDOW - 500, 0.35, 0.36);
  await f.bot.closeExpiredWindow(f.bot.currentWindow, START + WINDOW + 1);
  const position = f.bot.state.positions[0];
  assert.equal(position.side, 'UP');
  assert.equal(position.signalSide, 'DOWN');
  assert.equal(position.status, 'PENDING_RESOLUTION');
  assert.equal(position.remainingShares, 500);
  assert.equal(f.bot.state.account.cash, 9_694);
  assert.equal(f.bot.state.account.fees, 6);
  assert.equal(f.bot.state.trades.length, 0);
  assert.equal(f.snap().account.equity, null);
  assert.equal(f.snap().account.unpricedPositions, 1);

  await f.bot.resolvePendingPositions(START + WINDOW + 7_000);
  assert.equal(f.bot.state.positions[0].status, 'CLOSED');
  assert.equal(f.bot.state.account.cash, 10_194);
  assert.equal(f.bot.state.account.realizedPnl, 194);
  assert.equal(f.bot.state.account.settlements, 1);
  assert.equal(f.bot.state.account.fees, 6);
  assert.equal(f.bot.state.trades[0].fees, 6);
  assert.equal(f.bot.state.trades[0].reason, 'SETTLEMENT_WIN');
});

test('market-buy settlement losses do not carry into later windows', async () => {
  const f = await fixture({ winner: 'DOWN' });
  await enterAt(f, 'DOWN', 0.4, 1_200);
  await f.bot.closeExpiredWindow(f.bot.currentWindow, START + WINDOW + 1);
  await f.bot.resolvePendingPositions(START + WINDOW + 7_000);
  assert.equal(f.bot.state.account.realizedPnl, -306);
  assert.equal(f.bot.state.account.cash, 9_694);
  assert.equal(f.bot.state.account.unrecoveredLosses, undefined);

  await f.tick(WINDOW + 8_000);
  assert.equal(f.snap().currentWindow.roundTarget, undefined);
  assert.equal(f.snap().account.unrecoveredLosses, undefined);
});

test('rung sizing keeps the existing formula and has no round target', async () => {
  const f = await fixture();
  await enterAt(f, 'UP', 0.4, 1_200);
  await enterAt(f, 'UP', 0.3, 2_000);
  assert.deepEqual(f.bot.currentWindow.orders.UP.slice(0, 2).map((order) => order.requestedShares),
    [500, 1_560]);
  assert.equal(f.snap().account.unrecoveredLosses, undefined);
  assert.equal(f.snap().currentWindow.roundTarget, undefined);
});

test('reset archives the current paper ledger once and starts fresh at $10,000', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'round50-'));
  const previousLedgerPath = path.join(directory, 'anyclaw-btc5m-reversed-side-timed-expensive-15s-paper-v4.json');
  const ledgerPath = path.join(directory, 'anyclaw-btc5m-reversed-side-market-buys-paper-v5.json');
  const previous = {
    schemaVersion: 1,
    strategyId: 'anyclaw-btc5m-reversed-side-timed-expensive-15s-paper-v4',
    trades: [{}, {}],
    positions: [{ status: 'OPEN', remainingShares: 500 }],
    account: { cash: 9_900, realizedPnl: -100, unrecoveredLosses: 100 },
  };
  await fs.writeFile(previousLedgerPath, JSON.stringify(previous));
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
  assert.deepEqual(JSON.parse(await fs.readFile(previousLedgerPath, 'utf8')), previous);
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
