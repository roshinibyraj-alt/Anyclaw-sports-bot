'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PerpsMoverBot, STRATEGY } = require('../movers-bot');
const { PerpsPaperStore } = require('../perps-paper-store');
const { calculateAtr, normalizeReferenceSnapshot } = require('../hyperliquid-reference-api');
const { archivePreviousLedger, startApplication } = require('../index');

function closedCandles(now, range = 2) {
  const rows = [];
  const interval = 5 * 60 * 1000;
  for (let index = 15; index > 0; index -= 1) {
    const end = Math.floor(now / interval) * interval - index * interval - 1;
    rows.push({
      t: end - interval + 1,
      T: end,
      o: '100',
      h: String(100 + range / 2),
      l: String(100 - range / 2),
      c: '100',
    });
  }
  rows.push({
    t: Math.floor(now / interval) * interval,
    T: Math.floor(now / interval) * interval + interval - 1,
    o: '100',
    h: '500',
    l: '1',
    c: '100',
  });
  return rows;
}

function instrument(id, symbol) {
  return {
    instrument_id: id,
    symbol: `${symbol}-USD`,
    base_asset: symbol,
    instrument_type: 'perpetual',
    category: 'crypto',
    close_only: false,
    post_only: false,
    max_leverage: 20,
    quantity_decimals: 2,
    price_decimals: 2,
    min_notional: '10',
    fee_override: null,
    funding_interval: '1h',
    risk_tiers: [{ lower_bound: '0', max_leverage: 20 }],
  };
}

function makeBotFixture() {
  let now = 2_000_000_000_000;
  let sequence = 0;
  const symbols = ['AAA', 'BBB', 'CCC', 'DDD'];
  const instruments = symbols.map((symbol, index) => instrument(index + 1, symbol));
  const prices = Object.fromEntries(symbols.map((symbol) => [symbol, 100]));
  let changes = { AAA: 50, BBB: -50, CCC: 10, DDD: -10 };
  const perpsApi = {
    instruments: async () => instruments,
    fees: async () => ({ fee_schedule: [{
      category: 'crypto',
      instrument_type: 'perpetual',
      maker_fee_rate: '0.0002',
      taker_fee_rate: '0.0005',
      tiers: [{ min_volume_30d: '0', maker_fee_rate: '0.0002', taker_fee_rate: '0.0005' }],
    }] }),
    tickers: async () => instruments.map((item) => ({
      instrument_id: item.instrument_id,
      symbol: item.symbol,
      mark_price: String(prices[item.base_asset]),
      timestamp: now,
      funding_rate: '0',
      next_funding: now + 60 * 60 * 1000,
    })),
    book: async (instrumentId) => {
      sequence += 1;
      const symbol = instruments.find((row) => row.instrument_id === instrumentId).base_asset;
      const price = prices[symbol];
      return {
        instrument_id: instrumentId,
        timestamp: now,
        sequence,
        bids: [[price - 0.1, 100], [price - 0.2, 100]],
        asks: [[price + 0.1, 100], [price + 0.2, 100]],
      };
    },
  };
  const referenceApi = {
    marketSnapshot: async () => [
      { universe: symbols.map((name) => ({ name })) },
      symbols.map((name) => ({
        markPx: String(100 + changes[name]),
        prevDayPx: '100',
      })),
    ],
    candles: async (_symbol, requestedAt) => closedCandles(requestedAt),
  };
  const bot = new PerpsMoverBot({
    api: perpsApi,
    referenceApi,
    clock: () => now,
    scanIntervalMs: 5000,
    gainersCount: 1,
    losersCount: 1,
  });
  return {
    bot,
    clock: {
      now: () => now,
      advance: (ms = 5000) => { now += ms; },
      prices,
      setChanges: (value) => { changes = value; },
    },
  };
}

test('reference snapshot ranks 24-hour changes and ATR ignores an open candle', () => {
  const now = 2_000_000_000_000;
  const snapshot = normalizeReferenceSnapshot([
    { universe: [{ name: 'AAA' }, { name: 'kSHIB' }] },
    [{ markPx: '110', prevDayPx: '100' }, { markPx: '90', prevDayPx: '100' }],
  ], now);
  assert.ok(Math.abs(snapshot.get('AAA').changePercent - 10) < 1e-9);
  assert.ok(Math.abs(snapshot.get('KSHIB').changePercent + 10) < 1e-9);
  assert.equal(snapshot.get('KSHIB').coin, 'kSHIB');

  const atr = calculateAtr(closedCandles(now, 2), now, 14);
  assert.equal(atr.value, 2);
  assert.equal(atr.percent, 0.02);
  assert.equal(atr.closedCandleCount, 15);
});

test('shorts gainers, longs losers, sizes at $125 margin and uses fixed net-dollar exits', async () => {
  const { bot, clock } = makeBotFixture();
  await bot.initialize();
  await bot.tick();

  assert.equal(bot.state.positions.length, 2);
  const gainer = bot.state.positions.find((position) => position.symbol === 'AAA-USD');
  const loser = bot.state.positions.find((position) => position.symbol === 'BBB-USD');
  assert.equal(gainer.direction, 'SHORT');
  assert.equal(loser.direction, 'LONG');
  assert.ok(Math.abs(gainer.margin - 125) < 1);
  assert.ok(Math.abs(loser.margin - 125) < 1);
  assert.equal(gainer.takeProfitNetUsd, 50);
  assert.equal(gainer.stopLossNetUsd, 25);
  assert.equal(gainer.stopPrice, undefined);
  assert.equal(gainer.takeProfitPrice, undefined);
  assert.equal(STRATEGY.maxLongs, 10);
  assert.equal(STRATEGY.maxShorts, 10);

  clock.setChanges({ AAA: 0, BBB: 0, CCC: 40, DDD: -40 });
  clock.advance();
  await bot.tick();
  assert.ok(bot.state.positions.some((position) => position.id === gainer.id));
  assert.ok(bot.state.positions.some((position) => position.id === loser.id));
  assert.equal(gainer.direction, 'SHORT');
  assert.equal(loser.direction, 'LONG');
  assert.ok(bot.state.positions.some((position) => position.symbol === 'CCC-USD'));
  assert.ok(bot.state.positions.some((position) => position.symbol === 'DDD-USD'));
});

test('net close estimate includes entry fee, expected exit fee, realized P&L and funding', async () => {
  const { bot } = makeBotFixture();
  await bot.initialize();
  await bot.tick();
  const position = bot.state.positions.find((row) => row.symbol === 'AAA-USD');
  const direction = position.direction === 'LONG' ? 1 : -1;
  const expected = position.realizedPnl
    + direction * position.quantity * (position.mark - position.entryPrice)
    - position.entryFee - position.exitFees + position.fundingPnl
    - position.quantity * position.mark * 0.0005;
  assert.ok(Math.abs(bot.positionNetPnlIfClosed(position) - expected) < 1e-9);
  const account = bot.account();
  assert.ok(Math.abs(
    account.equity - (account.cash + account.floatingPnl - account.estimatedExitFees),
  ) < 1e-9);
});

test('an open position closes when its estimated net P&L reaches the $50 target', async () => {
  const { bot, clock } = makeBotFixture();
  await bot.initialize();
  await bot.tick();
  const gainer = bot.state.positions.find((position) => position.symbol === 'AAA-USD');

  clock.prices.AAA = 90;
  clock.advance();
  await bot.tick();
  assert.equal(bot.state.positions.some((position) => position.id === gainer.id), false);
  assert.ok(bot.state.trades.some((trade) => trade.action === 'CLOSED'
    && trade.id === `${gainer.id}-closed`
    && trade.exitReason === 'TAKE_PROFIT'
    && trade.netPnl >= STRATEGY.takeProfitNetUsd));
});

test('an open position closes when its estimated net P&L reaches the $25 stop', async () => {
  const { bot, clock } = makeBotFixture();
  await bot.initialize();
  await bot.tick();
  const loser = bot.state.positions.find((position) => position.symbol === 'BBB-USD');

  clock.prices.BBB = 95;
  clock.advance();
  await bot.tick();
  assert.equal(bot.state.positions.some((position) => position.id === loser.id), false);
  assert.ok(bot.state.trades.some((trade) => trade.action === 'CLOSED'
    && trade.id === `${loser.id}-closed`
    && trade.exitReason === 'STOP_LOSS'
    && trade.netPnl <= -STRATEGY.stopLossNetUsd));
});

test('side caps block extra longs while allowing an eligible short', async () => {
  const { bot, clock } = makeBotFixture();
  await bot.initialize();
  await bot.tick();
  for (let index = 0; index < 9; index += 1) {
    bot.state.positions.push({
      id: `existing-long-${index}`,
      instrumentId: 100 + index,
      symbol: `OLD${index}-USD`,
      category: 'crypto',
      direction: 'LONG',
      quantity: 1,
      entryPrice: 100,
      mark: 100,
      markAt: clock.now(),
      markStale: false,
      entryFee: 0,
      exitFees: 0,
      realizedPnl: 0,
      fundingPnl: 0,
      exitTriggered: null,
    });
  }
  clock.setChanges({ AAA: 0, BBB: 0, CCC: 40, DDD: -40 });
  clock.advance();
  await bot.tick();

  assert.equal(bot.state.positions.filter((position) => position.direction === 'LONG').length, 10);
  assert.equal(bot.state.positions.filter((position) => position.direction === 'SHORT').length, 2);
  assert.ok(bot.state.positions.some((position) => position.symbol === 'CCC-USD'));
  assert.equal(bot.state.positions.some((position) => position.symbol === 'DDD-USD'), false);
});

test('history reset archives the old ledger and leaves its source intact', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'movers-reset-'));
  try {
    const legacyPath = path.join(directory, 'independent-btc-eth-grid-v2.json');
    const original = JSON.stringify({ state: { trades: [{ id: 'a' }, { id: 'b' }] } });
    await fs.writeFile(legacyPath, original);
    const marker = await archivePreviousLedger(legacyPath);
    assert.equal(marker.archived, true);
    assert.equal(marker.previousTradeCount, 2);
    assert.equal(await fs.readFile(legacyPath, 'utf8'), original);
    assert.equal(await fs.readFile(path.join(directory, marker.archiveName), 'utf8'), original);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('dollar-exit reset archives the old ledger and initializes a fresh $5,000 account', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'movers-dollar-reset-'));
  try {
    const previousPath = path.join(directory, 'top-movers-paper-v1.json');
    const previous = JSON.stringify({
      version: 1,
      state: {
        trades: [{ id: 'old-trade' }],
        tradeCounter: 8,
        positions: [{ id: 'old-open-position' }],
      },
    });
    await fs.writeFile(previousPath, previous);
    const reset = await archivePreviousLedger(previousPath);
    const store = new PerpsPaperStore(path.join(directory, 'top-movers-paper-v2.json'));
    const bot = new PerpsMoverBot({ api: {}, referenceApi: {}, store, historyReset: reset });
    await bot.initialize();

    assert.equal(bot.state.strategyId, STRATEGY.id);
    assert.equal(bot.state.account.startingCapital, 5000);
    assert.equal(bot.state.positions.length, 0);
    assert.equal(bot.state.trades.length, 0);
    assert.equal(bot.state.historyReset.archived, true);
    assert.equal(bot.state.historyReset.previousTradeCount, 1);
    assert.equal(bot.state.historyReset.previousOpenPositionCount, 1);
    assert.equal(await fs.readFile(previousPath, 'utf8'), previous);
    assert.equal(await fs.readFile(path.join(directory, reset.archiveName), 'utf8'), previous);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('paper-only startup refuses a true live-trading flag', async () => {
  await assert.rejects(
    startApplication({ env: { LIVE_TRADING: 'true' }, listen: false }),
    /paper-only; LIVE_TRADING must not be enabled/,
  );
  assert.equal(STRATEGY.mode, 'PAPER ONLY');
});
