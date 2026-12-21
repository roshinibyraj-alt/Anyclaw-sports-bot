'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PerpsExhaustionBot = require('../perps-exhaustion-bot');

const now = 1_800_000_000_000;

function instrument(overrides = {}) {
  return {
    id: 6,
    symbol: 'BTC-USD',
    baseAsset: 'BTC',
    category: 'crypto',
    instrumentType: 'perpetual',
    closeOnly: false,
    postOnly: false,
    isolatedOnly: false,
    minNotional: 10,
    maxMarketNotional: 1_000_000,
    maxLeverage: 50,
    riskTiers: [{ lower_bound: '0', max_leverage: 50 }],
    quantityDecimals: 5,
    priceDecimals: 1,
    fundingInterval: '1h',
    fundingMultiplier: 1,
    liquidationFee: 0.01,
    feeOverride: null,
    unsupportedReason: null,
    ...overrides,
  };
}

function createBot() {
  const api = {
    book: async (instrumentId) => ({
      instrument_id: instrumentId,
      timestamp: now,
      sequence: 1,
      bids: [[99.9, 10]],
      asks: [[100, 10]],
    }),
  };
  const bot = new PerpsExhaustionBot({ api, clock: () => now });
  const row = instrument();
  bot.instrumentById.set(String(row.id), row);
  bot.state.universe = [{
    ...row,
    eligible: true,
    liveStatus: 'LIVE',
  }];
  bot.state.tickers['6'] = {
    instrumentId: 6,
    symbol: 'BTC-USD',
    mark: 100,
    indexPrice: 100,
    openInterest: 10,
    fundingRate: 0,
    nextFundingAt: now + 3_600_000,
    at: now,
    receivedAt: now,
    stale: false,
  };
  bot.state.fees.schedules = [{
    instrument_type: 'perpetual',
    category: 'crypto',
    taker_fee_rate: '0.0005',
    tiers: [{ min_volume_30d: '0', taker_fee_rate: '0.0005' }],
  }];
  return bot;
}

test('only cross-margin contracts with 10x support are eligible', () => {
  const crossEligible = instrument();
  assert.equal(PerpsExhaustionBot.isCrossTradable(crossEligible), null);
  assert.match(PerpsExhaustionBot.isCrossTradable(instrument({ isolatedOnly: true })), /isolated margin/);
  assert.match(PerpsExhaustionBot.isCrossTradable(instrument({
    maxLeverage: 5,
    riskTiers: [{ lower_bound: '0', max_leverage: 5 }],
  })), /does not support 10×/);
});

test('first paper entry compounds 1% equity into $100 notional at 10x', async () => {
  const bot = createBot();
  const signal = {
    id: 'signal-6-1',
    symbol: 'BTC-USD',
    instrumentId: 6,
    direction: 'LONG',
    candleStart: 1,
    score: 75,
    reason: 'Test exhaustion signal',
    status: 'SIGNAL',
  };
  await bot.openPosition({
    instrument: bot.instrumentById.get('6'),
    signal,
    ticker: bot.state.tickers['6'],
    model: { atr: 1 },
  }, now);
  const position = bot.state.positions[0];
  assert.equal(signal.status, 'ENTERED');
  assert.equal(position.direction, 'LONG');
  assert.equal(position.marginAtEntry, 10);
  assert.ok(Math.abs(position.entryNotional - 100) < 0.001);
  assert.equal(position.leverage, 10);
  assert.equal(position.stopDistance, 2);
  assert.equal(position.profitActivation, 1.5);
  assert.equal(position.profitTrailDistance, 1);
  assert.equal(position.exitProfileVersion, 'wider-15m-v2');
  assert.ok(bot.state.account.cash < 1000);
  assert.equal(bot.state.account.startingCapital, 1000);
});

test('startup widens open-position exits without resetting the ledger', async () => {
  const sourceBot = createBot();
  sourceBot.state.account.cash = 987.65;
  sourceBot.state.account.realizedPnl = -12.35;
  sourceBot.state.positions = [
    {
      id: 'open-legacy',
      instrumentId: 6,
      symbol: 'BTC-USD',
      direction: 'LONG',
      status: 'OPEN',
      quantity: 1,
      entryPrice: 100,
      entryNotional: 100,
      atrAtEntry: 1,
      stopDistance: 1.25,
      profitActivation: 0.9,
      profitTrailDistance: 0.6,
      bestFavorableMark: 101,
      trailingProfitArmed: true,
    },
    {
      id: 'open-short-legacy',
      instrumentId: 6,
      symbol: 'BTC-USD',
      direction: 'SHORT',
      status: 'OPEN',
      quantity: 1,
      entryPrice: 100,
      entryNotional: 100,
      atrAtEntry: 1,
      stopDistance: 1.25,
      profitActivation: 0.9,
      profitTrailDistance: 0.6,
      bestFavorableMark: 98,
      trailingProfitArmed: true,
    },
    {
      id: 'closed-history',
      status: 'CLOSED',
      netPnl: -3.21,
      exitReason: 'TRAILING_STOP_LOSS',
    },
  ];
  const saved = structuredClone(sourceBot.state);
  let persisted = null;
  const restored = new PerpsExhaustionBot({
    api: {},
    store: {
      load: async () => structuredClone(saved),
      save: async (state) => { persisted = structuredClone(state); },
    },
    clock: () => now,
  });

  await restored.initialize();

  const [open, short, closed] = restored.state.positions;
  assert.equal(open.stopDistance, 2);
  assert.equal(open.profitActivation, 1.5);
  assert.equal(open.profitTrailDistance, 1);
  assert.equal(open.trailingProfitArmed, false);
  assert.equal(open.activeStopPrice, 99);
  assert.equal(open.exitProfileVersion, 'wider-15m-v2');
  assert.equal(short.stopDistance, 2);
  assert.equal(short.trailingProfitArmed, true);
  assert.equal(short.activeStopPrice, 100);
  assert.equal(closed.netPnl, -3.21);
  assert.equal(restored.state.account.cash, 987.65);
  assert.equal(restored.state.account.realizedPnl, -12.35);
  assert.equal(persisted.account.cash, 987.65);
  assert.equal(persisted.events[0].type, 'EXIT_PROFILE_UPDATED');
  assert.equal(persisted.events[0].data.count, 2);

  const secondRestore = new PerpsExhaustionBot({
    api: {},
    store: {
      load: async () => structuredClone(persisted),
      save: async (state) => { persisted = structuredClone(state); },
    },
    clock: () => now,
  });
  await secondRestore.initialize();
  assert.equal(
    secondRestore.state.events.filter((event) => event.type === 'EXIT_PROFILE_UPDATED').length,
    1,
  );
});

test('closed exit rows report full-position net while retaining the exit-leg result', async () => {
  const bot = createBot();
  const position = {
    id: 'position-close-test',
    instrumentId: 6,
    symbol: 'BTC-USD',
    direction: 'LONG',
    status: 'OPEN',
    quantity: 1,
    entryPrice: 100,
    entryNotional: 100,
    entryFees: 0.05,
    exitFees: 0,
    fundingPnl: 0.02,
    realizedPnl: 0,
    marginAtEntry: 10,
    leverage: 10,
    openedAt: now - 1000,
    lastMark: 100,
  };
  bot.state.positions.unshift(position);

  await bot.closePosition(position, 'TRAILING_TAKE_PROFIT', now);

  const trade = bot.state.trades[0];
  assert.equal(position.status, 'CLOSED');
  assert.equal(trade.pnlScope, 'FULL_POSITION');
  assert.equal(trade.netPnl, position.netPnl);
  assert.equal(trade.positionNetPnl, position.netPnl);
  assert.equal(trade.exitLegNetPnl, trade.grossRealizedPnl - trade.fee);
  assert.notEqual(trade.netPnl, trade.exitLegNetPnl);
});

test('snapshot corrects legacy close rows and does not call partial exits final P&L', () => {
  const bot = createBot();
  bot.state.positions = [
    { id: 'legacy-closed', status: 'CLOSED', netPnl: -0.31 },
    {
      id: 'partial-open',
      instrumentId: 6,
      status: 'OPEN',
      direction: 'LONG',
      quantity: 1,
      entryPrice: 100,
      lastMark: 100,
    },
  ];
  bot.state.trades = [
    {
      id: 'legacy-close',
      positionId: 'legacy-closed',
      action: 'CLOSE',
      netPnl: -0.26,
    },
    {
      id: 'partial-close',
      positionId: 'partial-open',
      action: 'CLOSE',
      netPnl: 0.12,
    },
  ];

  const [closed, partial] = bot.snapshot().recentTrades;
  assert.equal(closed.pnlScope, 'FULL_POSITION');
  assert.equal(closed.netPnl, -0.31);
  assert.equal(closed.positionNetPnl, -0.31);
  assert.equal(closed.exitLegNetPnl, -0.26);
  assert.equal(partial.pnlScope, 'EXIT_LEG');
  assert.equal(partial.netPnl, null);
  assert.equal(partial.exitLegNetPnl, 0.12);
});

test('a 15-minute candle is accepted only after full-window snapshot coverage', () => {
  const bot = createBot();
  const row = bot.instrumentById.get('6');
  const start = 1_800_000_000_000;
  let closed = null;
  for (let index = 0; index < 37; index += 1) {
    const at = start + 1000 + index * 24_900;
    closed = bot.ingestTicker(row, {
      instrumentId: row.id,
      mark: 100 + index / 100,
      openInterest: 10,
      fundingRate: 0,
      at,
    }) || closed;
  }
  assert.equal(closed, null);
  closed = bot.ingestTicker(row, {
    instrumentId: row.id,
    mark: 101,
    openInterest: 10,
    fundingRate: 0,
    at: start + 15 * 60_000 + 1000,
  });
  assert.ok(closed);
  assert.equal(closed.complete, true);
  assert.equal(bot.state.candles['6'].length, 1);
});

test('Binance backfill replaces mark candles only for matched pairs and queues the latest fresh candle', async () => {
  const start = Math.floor(now / 900_000) * 900_000 - 9 * 900_000;
  const history = Array.from({ length: 9 }, (_, index) => ({
    start: start + index * 900_000,
    end: start + (index + 1) * 900_000,
    open: 100 + index,
    high: 101 + index,
    low: 99 + index,
    close: 100.5 + index,
    complete: true,
    source: 'BINANCE_SPOT_15M',
  }));
  const feed = {
    prepare: async () => ({
      mappings: new Map([
        ['6', { type: 'BINANCE_SPOT_15M', status: 'READY', binanceSymbol: 'BTCUSDT' }],
        ['7', { type: 'POLYMARKET_MARK', status: 'FALLBACK_NO_BINANCE_PAIR', binanceSymbol: null }],
      ]),
      candlesByInstrument: new Map([['6', history]]),
      mappedPairCount: 1,
      loadedHistoryCount: history.length,
      historyStatus: 'READY',
      symbols: ['BTCUSDT'],
    }),
    start({ onClosedCandle }) { this.onClosedCandle = onClosedCandle; },
    stop() {},
    snapshot: () => ({ status: 'CONNECTED', historyStatus: 'READY', symbolCount: 1 }),
  };
  const bot = new PerpsExhaustionBot({ api: {}, binanceFeed: feed, clock: () => now });
  bot.state.universe = [
    { ...instrument(), eligible: true, liveStatus: 'LIVE' },
    { ...instrument({ id: 7, symbol: 'ALT-USD', baseAsset: 'ALT' }), eligible: true, liveStatus: 'LIVE' },
  ];
  bot.state.currentCandles['6'] = { start: 1, end: 2, samples: 1 };
  bot.state.currentCandles['7'] = { start: 1, end: 2, samples: 1 };
  await bot.prepareSignalSources(now);
  assert.equal(bot.state.signalSourcesByInstrument['6'].type, 'BINANCE_SPOT_15M');
  assert.equal(bot.state.candles['6'].length, 9);
  assert.equal(bot.state.candles['6'][0].source, 'BINANCE_SPOT_15M');
  assert.equal(bot.state.currentCandles['6'], undefined);
  assert.equal(bot.state.signalSourcesByInstrument['7'].type, 'POLYMARKET_MARK');
  assert.ok(bot.state.currentCandles['7']);
  assert.equal(bot.state.pendingClosedCandles.length, 1);
  const backfilled = bot.consumePendingClosedCandles(now);
  assert.equal(backfilled.length, 1);
  assert.equal(bot.buildCandidates(backfilled).length, 0);
  assert.equal(bot.state.signals.length, 1);
  assert.equal(bot.state.lastEvaluatedCandleByInstrument['6'], history.at(-1).start);
});

test('entry is blocked when public fee data does not cover a category', async () => {
  const bot = createBot();
  const row = instrument({ category: 'pre_ipo' });
  bot.instrumentById.set(String(row.id), row);
  bot.state.universe[0] = { ...row, eligible: true, liveStatus: 'LIVE' };
  const signal = {
    id: 'signal-preipo',
    symbol: row.symbol,
    instrumentId: row.id,
    direction: 'LONG',
    candleStart: 2,
    score: 80,
    reason: 'Test',
    status: 'SIGNAL',
  };
  await bot.openPosition({
    instrument: row,
    signal,
    ticker: { ...bot.state.tickers['6'], instrumentId: row.id },
    model: { atr: 1 },
  }, now);
  assert.equal(signal.status, 'BLOCKED');
  assert.match(signal.blockReason, /fee estimate/);
});
