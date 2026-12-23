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
  assert.ok(bot.state.account.cash < 1000);
  assert.equal(bot.state.account.startingCapital, 1000);
});

test('startup leaves saved positions, history and balances untouched', async () => {
  const sourceBot = createBot();
  sourceBot.state.account.cash = 987.65;
  sourceBot.state.positions = [{
    id: 'open-legacy', instrumentId: 6, direction: 'LONG', status: 'OPEN', quantity: 1,
    entryPrice: 100, stopDistance: 1.25, exitProfileVersion: 'wider-15m-v2',
  }];
  sourceBot.state.trades = [{ id: 'old-trade' }];
  const saved = structuredClone(sourceBot.state);
  const restored = new PerpsExhaustionBot({
    api: {},
    store: { load: async () => structuredClone(saved), save: async () => {} },
    clock: () => now,
  });
  await restored.initialize();
  assert.deepEqual(restored.state.positions, saved.positions);
  assert.deepEqual(restored.state.trades, saved.trades);
  assert.deepEqual(restored.state.account, saved.account);
});

test('strategy exposes the exact net exit thresholds and basis', () => {
  const { strategy, mode } = createBot().snapshot();
  assert.equal(strategy.stopLossNetPnlUsd, -2.5);
  assert.equal(strategy.takeProfitNetPnlUsd, 5);
  assert.equal(strategy.exitPnlBasis, 'net after fees/funding');
  assert.equal(mode, 'PAPER ONLY');
});

// One unit entered at 100 with a $0.05 entry fee and 0.05% exit fee. `exitAt`
// returns the executable price at which estimated net equals `net`.
const exitAt = (direction, net, funding = 0) => (direction === 'LONG'
  ? (net + 100 + 0.05 - funding) / 0.9995
  : (100 - 0.05 + funding - net) / 1.0005);

async function manage(direction, price, { funding = 0, position: extra = {}, depth = 10 } = {}) {
  const bot = createBot();
  // The close side is the bid for longs and the ask for shorts. The other side
  // is placed away from it so using the wrong side would change the outcome.
  bot.api.book = async () => ({
    instrument_id: 6,
    timestamp: now,
    bids: [[direction === 'LONG' ? price : price - 0.02, depth]],
    asks: [[direction === 'LONG' ? price + 0.02 : price, depth]],
  });
  const position = {
    id: 'p', instrumentId: 6, symbol: 'BTC-USD', direction, status: 'OPEN', quantity: 1,
    entryPrice: 100, entryNotional: 100, entryFees: 0.05, exitFees: 0, fundingPnl: funding,
    realizedPnl: 0, exitReason: null, exitAttempts: 0, ...extra,
  };
  bot.state.positions = [position];
  await bot.managePositions(now);
  return { bot, position };
}

for (const direction of ['LONG', 'SHORT']) {
  for (const [threshold, reason, past] of [
    [-2.5, 'STOP_LOSS_NET', -0.001],
    [5, 'TAKE_PROFIT_NET', 0.001],
  ]) {
    test(`${direction} ${reason} fires only at or beyond ${threshold} net`, async () => {
      const short = await manage(direction, exitAt(direction, threshold - past));
      assert.equal(short.position.status, 'OPEN');
      assert.equal(short.bot.state.trades.length, 0);
      assert.ok(Math.abs(short.position.estimatedNetPnl - (threshold - past)) < 1e-9);

      for (const net of [threshold, threshold + past]) {
        const { bot, position } = await manage(direction, exitAt(direction, net));
        assert.equal(position.status, 'CLOSED');
        // The opposite threshold's reason must not be recorded.
        assert.equal(position.exitReason, reason);
        assert.equal(bot.state.trades.length, 1);
        assert.ok(Math.abs(position.netPnl - net) < 1e-9);
      }
    });
  }

  test(`${direction} stop-loss includes fees and funding at the boundary`, async () => {
    // Gross alone is short of -2.50; the fees push net past it.
    const price = exitAt(direction, -2.55);
    const gross = (direction === 'LONG' ? 1 : -1) * (price - 100);
    assert.ok(gross > -2.5);
    assert.equal((await manage(direction, price)).position.exitReason, 'STOP_LOSS_NET');
    // Funding received keeps the same price inside the stop.
    assert.equal((await manage(direction, price, { funding: 0.1 })).position.status, 'OPEN');
    // Funding paid triggers it from an otherwise safe price.
    const safe = exitAt(direction, -2.45);
    assert.equal((await manage(direction, safe)).position.status, 'OPEN');
    assert.equal((await manage(direction, safe, { funding: -0.1 })).position.exitReason, 'STOP_LOSS_NET');
  });

  test(`${direction} take-profit includes fees and funding at the boundary`, async () => {
    // Gross is above 5.00 but net after fees is not.
    const price = exitAt(direction, 4.95);
    assert.ok((direction === 'LONG' ? 1 : -1) * (price - 100) > 5);
    assert.equal((await manage(direction, price)).position.status, 'OPEN');
    assert.equal((await manage(direction, price, { funding: 0.1 })).position.exitReason, 'TAKE_PROFIT_NET');
    const past = exitAt(direction, 5.05);
    assert.equal((await manage(direction, past, { funding: -0.1 })).position.status, 'OPEN');
  });
}

test('legacy ATR fields no longer trigger an exit', async () => {
  const { position } = await manage('LONG', 98.5, {
    position: { stopDistance: 1, activeStopPrice: 99, trailingProfitArmed: true, bestFavorableMark: 103 },
  });
  assert.equal(position.status, 'OPEN');
});

test('a partly filled threshold exit keeps closing the remainder', async () => {
  const { bot, position } = await manage('LONG', 97, { depth: 0.4 });
  assert.equal(position.status, 'OPEN');
  assert.equal(position.exitReason, 'STOP_LOSS_NET');
  // Price recovers inside the thresholds; the triggered exit still completes.
  bot.api.book = async () => ({
    instrument_id: 6, timestamp: now, bids: [[100, 10]], asks: [[100.02, 10]],
  });
  await bot.managePositions(now);
  assert.equal(position.status, 'CLOSED');
  assert.equal(position.exitReason, 'STOP_LOSS_NET');
});

test('an unavailable book leaves the position open without an estimate', async () => {
  const bot = createBot();
  bot.api.book = async () => { throw new Error('HTTP 429'); };
  const position = {
    id: 'p', instrumentId: 6, direction: 'LONG', status: 'OPEN', quantity: 1,
    entryPrice: 200, exitAttempts: 0,
  };
  bot.state.positions = [position];
  await bot.managePositions(now);
  assert.equal(position.status, 'OPEN');
  assert.equal(position.estimatedNetPnl, null);
  assert.equal(position.lastExitError, 'HTTP 429');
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

  await bot.closePosition(position, 'TAKE_PROFIT_NET', now);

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

test('exit books are capped at five in flight and a slow one does not delay other exits', async () => {
  const bot = createBot();
  let inFlight = 0;
  let peak = 0;
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  bot.api.book = async (instrumentId, depth, options) => {
    assert.equal(depth, 10);
    assert.equal(options.timeoutMs, 4000);
    calls += 1;
    const isSlow = calls === 1;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    if (isSlow) await slow;
    else await new Promise((resolve) => setImmediate(resolve));
    inFlight -= 1;
    return { instrument_id: instrumentId, timestamp: now, bids: [[90, 100]], asks: [[90.02, 100]] };
  };
  bot.state.positions = Array.from({ length: 20 }, (_, index) => ({
    id: `p${index}`, instrumentId: 6, symbol: 'BTC-USD', direction: 'LONG', status: 'OPEN',
    quantity: 1, entryPrice: 100, entryNotional: 100, entryFees: 0.05, exitFees: 0,
    fundingPnl: 0, realizedPnl: 0, exitAttempts: 0,
  }));
  const run = bot.managePositions(now);
  while (calls < 20 || inFlight > 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bot.state.positions.filter((position) => position.status === 'CLOSED').length, 19);
  release();
  await run;
  assert.equal(peak, 5);
  assert.equal(bot.state.positions.filter((position) => position.status === 'CLOSED').length, 20);
});

function scheduledBot(entryPrices) {
  const bot = createBot();
  let clock = now;
  bot.clock = () => clock;
  const calls = [];
  bot.api.book = async () => {
    calls.push(clock - now);
    return { instrument_id: 6, timestamp: clock, bids: [[99.99, 100]], asks: [[100.01, 100]] };
  };
  bot.state.positions = entryPrices.map((entryPrice, index) => ({
    id: `p${index}`, instrumentId: 6, direction: 'LONG', status: 'OPEN', quantity: 1,
    entryPrice, entryNotional: entryPrice, entryFees: 0.05, exitFees: 0, fundingPnl: 0,
    realizedPnl: 0, exitAttempts: 0,
  }));
  const scan = async (elapsed) => {
    clock = now + elapsed;
    bot.state.tickers['6'].at = clock;
    await bot.managePositions(clock);
  };
  return { bot, calls, scan };
}

test('far positions refresh books every 10s; near-threshold positions every scan', async () => {
  const far = scheduledBot([100]);
  for (let elapsed = 0; elapsed <= 20_000; elapsed += 2000) await far.scan(elapsed);
  assert.deepEqual(far.calls, [0, 10_000, 20_000]);

  // Mark-based net is about -1.90: within $1 of the stop, but not through it.
  const near = scheduledBot([101.8]);
  for (let elapsed = 0; elapsed <= 6000; elapsed += 2000) await near.scan(elapsed);
  assert.deepEqual(near.calls, [0, 2000, 4000, 6000]);
  assert.equal(near.bot.state.positions[0].status, 'OPEN');
});

test('a far position is checked at once when its mark moves near a threshold', async () => {
  const { bot, calls, scan } = scheduledBot([100]);
  await scan(0);
  bot.state.tickers['6'].mark = 104.5;
  await scan(2000);
  assert.deepEqual(calls, [0, 2000]);
});

test('a rate-limit response pauses exit books for the retry interval', async () => {
  const { bot, scan } = scheduledBot([101.8]);
  let calls = 0;
  bot.api.book = async () => {
    calls += 1;
    throw Object.assign(new Error('ip_rate_limited'), { status: 429, retryAfter: 3 });
  };
  await scan(0);
  await scan(2000);
  assert.equal(calls, 1);
  await scan(4000);
  assert.equal(calls, 2);
});
