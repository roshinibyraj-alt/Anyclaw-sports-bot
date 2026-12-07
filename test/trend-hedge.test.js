'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TrendHedgeBot,
  feeRate,
  normalizeBook,
  sweepBook,
  stressMetrics,
  accountSnapshot,
} = require('../src/trend-hedge-bot');
const { calculateTrend, estimateBeta, normalizeClosedCandles } = require('../src/reference-api');
const { freshState } = require('../src/perps-storage');

function makeRows(now, count = 180, logReturn = (index) => 0.0007 * index) {
  const interval = 300000;
  const endBase = Math.floor(now / interval) * interval - 1;
  const rows = [];
  let previous = null;
  for (let index = 0; index < count; index += 1) {
    const close = 100 * Math.exp(logReturn(index));
    const open = previous || close * Math.exp(-0.0007);
    rows.push({
      t: endBase - (count - index - 1) * interval - interval + 1,
      T: endBase - (count - index - 1) * interval,
      o: String(open),
      h: String(Math.max(open, close) * 1.0008),
      l: String(Math.min(open, close) * 0.9992),
      c: String(close),
    });
    previous = close;
  }
  rows.push({
    t: endBase + 1,
    T: endBase + interval,
    o: '100',
    h: '200',
    l: '1',
    c: '150',
  });
  return rows;
}

function instrument(id, asset, price) {
  return {
    instrument_id: id,
    symbol: `${asset}-USD`,
    base_asset: asset,
    instrument_type: 'perpetual',
    category: 'crypto',
    close_only: false,
    post_only: false,
    max_leverage: asset === 'SOL' ? 20 : 50,
    min_notional: '10',
    max_market_notional: '1000000',
    quantity_decimals: 5,
    price_decimals: 2,
    funding_interval: '1h',
    funding_multiplier: 1,
    fee_override: null,
    risk_tiers: [
      { lower_bound: '0', max_leverage: asset === 'SOL' ? 20 : 50 },
      { lower_bound: '250000', max_leverage: 25 },
    ],
    mark_price: price,
  };
}

function setupBot(now = 2_000_000_000_000) {
  let currentNow = now;
  const instruments = {
    BTC: instrument(6, 'BTC', 50000),
    ETH: instrument(7, 'ETH', 2500),
    SOL: instrument(8, 'SOL', 200),
  };
  const state = freshState(now, 5000, null);
  state.execution.feeSchedule = [];
  state.market.instruments = Object.fromEntries(Object.entries(instruments).map(([asset, row]) => [
    asset,
    {
      id: row.instrument_id,
      symbol: row.symbol,
      baseAsset: asset,
      category: 'crypto',
      minNotional: 10,
      maxLeverage: row.max_leverage,
      riskTiers: row.risk_tiers,
      quantityDecimals: row.quantity_decimals,
      priceDecimals: row.price_decimals,
      maxMarketNotional: Number(row.max_market_notional),
      fundingInterval: '1h',
      fundingMultiplier: 1,
      feeOverride: null,
      liquidationFee: 0.01,
    },
  ]));
  state.market.assets = {
    BTC: { mark: 50000, markAt: now, stale: false, fundingRate: 0.00001, nextFundingAt: now + 3600000, trend: { ready: true, direction: 1, directionLabel: 'UP', ret15m: 0.003, ret1h: 0.01, score: 1.5, candleEnd: now - 1 } },
    ETH: { mark: 2500, markAt: now, stale: false, fundingRate: 0.00001, nextFundingAt: now + 3600000, betaReady: true, beta: 0.8, residualSigma: 0.001, maxAbs1h: 0.02, trend: { ready: true, direction: 1, directionLabel: 'UP', ret15m: 0.001, ret1h: 0.003, score: 0.8, candleEnd: now - 1 } },
    SOL: { mark: 200, markAt: now, stale: false, fundingRate: 0.00001, nextFundingAt: now + 3600000, betaReady: true, beta: 1.1, residualSigma: 0.002, maxAbs1h: 0.03, trend: { ready: true, direction: 1, directionLabel: 'UP', ret15m: 0.001, ret1h: 0.002, score: 0.4, candleEnd: now - 1 } },
  };
  const api = {
    book: async (id) => {
      const row = Object.values(instruments).find((item) => item.instrument_id === id);
      const price = Number(row.mark_price);
      return {
        instrument_id: id,
        timestamp: currentNow,
        sequence: id,
        bids: [[price * 0.9999, 10], [price * 0.9998, 10]],
        asks: [[price * 1.0001, 10], [price * 1.0002, 10]],
      };
    },
  };
  const bot = new TrendHedgeBot({
    api,
    referenceApi: {},
    store: { load: () => state, save: () => {} },
    clock: () => currentNow,
  });
  bot.instrumentRows = instruments;
  return {
    bot, state, instruments, now,
    advance: (ms) => { currentNow += ms; },
  };
}

test('closed-candle normalization excludes the current candle and duplicate starts', () => {
  const now = 2_000_000_000_000;
  const raw = makeRows(now, 40);
  const normalized = normalizeClosedCandles([...raw, raw[1]], now);
  assert.equal(normalized.some((row) => row.end > now), false);
  assert.equal(new Set(normalized.map((row) => row.start)).size, normalized.length);
});

test('a strong closed 5-minute move triggers even when 15-minute and 1-hour context disagree', () => {
  const now = 2_000_000_000_000;
  const candles = makeRows(now, 60, (i) => {
    if (i < 57) return 0;
    if (i === 57) return Math.log(99.6 / 100);
    if (i === 58) return Math.log(99.2 / 100);
    return Math.log(99.9 / 100);
  });
  const trend = calculateTrend(candles, now);
  assert.equal(trend.ready, true);
  assert.equal(trend.direction, 1);
  assert.ok(trend.ret5m > 0);
  assert.ok(trend.ret15m < 0);
  assert.ok(trend.ret1h < 0);
  assert.ok(trend.normalized5m >= 0.5);
  assert.ok(trend.candleEnd <= now);
});

test('small 5-minute moves stay neutral even when broader context is available', () => {
  const now = 2_000_000_000_000;
  const trend = calculateTrend(makeRows(now, 60, () => 0), now);
  assert.equal(trend.ready, true);
  assert.equal(trend.direction, 0);
  assert.equal(trend.normalized5m, 0);
});

test('the BTC/ETH pair signal ignores candle direction and uses a live spread', () => {
  const { bot, state, now } = setupBot();
  state.market.assets.BTC.trend = { ready: false, direction: 0 };
  const signal = bot.signal();
  assert.equal(signal.direction, 1);
  assert.equal(signal.directionLabel, 'LONG BTC / SHORT ETH');
  assert.equal(signal.hedgeAsset, 'ETH');
  assert.equal(signal.hedgeDirection, 'SHORT');
  assert.equal(Number.isFinite(signal.spread), true);
  assert.match(signal.reason, /not candle patterns/);
});

test('beta estimate is positive for aligned asset returns and tracks the sample', () => {
  const now = 2_000_000_000_000;
  const btc = makeRows(now, 180, (i) => 0.0004 * i + 0.003 * Math.sin(i / 6));
  const eth = makeRows(now, 180, (i) => 0.0002 * i + 0.0018 * Math.sin(i / 6));
  const beta = estimateBeta(
    normalizeClosedCandles(eth, now),
    normalizeClosedCandles(btc, now),
    now,
    144,
  );
  const rawBeta = estimateBeta(eth, btc, now, 144);
  assert.equal(beta.ready, true);
  assert.ok(beta.beta > 0.1 && beta.beta < 2);
  assert.ok(beta.count >= 24);
  assert.ok(beta.residualSigma >= 0);
  assert.equal(rawBeta.ready, true);
  assert.ok(Math.abs(rawBeta.beta - beta.beta) < 1e-9);
});

test('book sweeps honor the IOC slippage cap and report partial depth', () => {
  const now = 200000;
  const book = normalizeBook({
    instrument_id: 6,
    timestamp: now,
    bids: [[99.9, 5]],
    asks: [[100, 0.5], [100.1, 0.5], [101, 100]],
  }, 6, now);
  const result = sweepBook(book.asks, {
    side: 'BUY', notional: 150, decimals: 2, slippageBps: 25,
  });
  assert.equal(result.complete, false);
  assert.ok(result.filledNotional > 99 && result.filledNotional < 101);
  assert.equal(result.fills.some((fill) => fill.price === 101), false);
});

test('missing crypto fee row uses an explicitly estimated tier-zero taker rate', () => {
  const state = freshState(10, 5000);
  const result = feeRate(state, { category: 'crypto', fee_override: null }, 'TAKER', 10);
  assert.equal(result.status, 'estimated');
  assert.equal(result.rate, 0.0005);
  assert.match(state.execution.feeEstimates.crypto, /Estimated tier-0/);
});

test('each new pair tranche stays inside the 8% risk slice and 80% entry budget', () => {
  const { bot, state } = setupBot();
  const account = accountSnapshot(state, 2_000_000_000_000);
  const signal = bot.signal();
  const sizing = bot.sizeForSignal(signal, account);
  assert.equal(sizing.ok, true);
  assert.ok(sizing.modeledStressLoss <= account.equity * 0.08 + 1e-7);
  assert.equal(state.risk.pairEntryStressCapPct, 0.8);
  assert.equal(state.risk.maxPairTranches, 10);
  assert.equal(state.risk.marginMode, 'CROSS');
  assert.ok(sizing.btcNotional > 0);
  assert.ok(sizing.hedgeNotional > 0);
  assert.equal(sizing.btcLeverage, 50);
  const risk = stressMetrics(state, account);
  assert.equal(risk.ready, true);
  assert.equal(account.marginMode, 'CROSS');
});

test('cross margin shares account equity across both paired legs', () => {
  const { state, now } = setupBot();
  state.positions = [
    { baseAsset: 'BTC', quantity: 0.02, entryPrice: 50000, direction: 'LONG', leverage: 10 },
    { baseAsset: 'ETH', quantity: 0.2, entryPrice: 2500, direction: 'SHORT', leverage: 10 },
  ];
  const account = accountSnapshot(state, now);
  assert.equal(account.marginMode, 'CROSS');
  assert.equal(account.initialMargin, 150);
  assert.ok(account.freeMarginEstimate < account.equity);
  assert.ok(account.freeMarginEstimate > 4800);
});

test('the tenth matched tranche is the hard per-round limit', () => {
  const { bot, state } = setupBot();
  state.currentRound = {
    id: 'round-test',
    trancheCounter: 10,
    tranches: Array.from({ length: 10 }, (_, index) => ({ id: `round-test-t${index + 1}` })),
  };
  const sizing = bot.sizeForSignal(bot.signal(), accountSnapshot(state, 2_000_000_000_000));
  assert.equal(sizing.ok, false);
  assert.match(sizing.reason, /10-tranche limit/);
});

test('paper pair opens with book-swept fees, and no live order path is required', async () => {
  const { bot, state, now } = setupBot();
  const signal = {
    direction: 1,
    directionLabel: 'LONG BTC',
    hedgeAsset: 'ETH',
    hedgeDirection: 'SHORT',
    hedgeNotionalRatio: 0.5,
    relativeEdge: 0.7,
    beta: 0.5,
    spread: Math.log(50000) - 0.5 * Math.log(2500),
    candleEnd: now - 1,
    reason: 'Matched BTC/ETH pair seed.',
  };
  const sizing = {
    ok: true,
    btcNotional: 200,
    hedgeNotional: 100,
    hedgeRatio: 0.5,
    riskBudget: 250,
    modeledStressLoss: 90,
    btcLeverage: 50,
    hedgeLeverage: 50,
    assetShockPct: { BTC: 0.2, ETH: 0.25 },
  };
  await bot.openPair(signal, sizing, accountSnapshot(state, now));
  assert.equal(state.positions.length, 2);
  assert.equal(state.currentRound.status, 'OPEN');
  assert.equal(state.currentRound.tranches.length, 1);
  assert.equal(state.positions.every((position) => position.trancheId === state.currentRound.tranches[0].id), true);
  assert.equal(state.currentRound.exitReason, null);
  assert.equal(state.risk.stressStatus, 'within-cap');
  assert.ok(state.account.fees > 0);
  assert.ok(state.trades.every((trade) => trade.orderType === 'IOC_MARKETABLE_LIMIT'));
  assert.ok(state.positions.every((position) => position.quantity > 0));
  assert.equal(bot.buildSnapshot().liveOrderSubmission, false);
});

test('a round loss threshold pauses adds but never closes an unprofitable tranche', async () => {
  const { bot, state, instruments, advance } = setupBot();
  await bot.evaluate();
  state.currentRound.stopNetUsd = 0;
  await bot.evaluate();

  assert.equal(state.positions.length, 2);
  assert.equal(state.currentRound.status, 'OPEN');
  assert.equal(state.currentRound.riskPauseReason, 'ROUND_STOP');
  assert.equal(state.currentRound.tranches[0].status, 'OPEN');
  assert.equal(state.trades.some((trade) => trade.action === 'CLOSE_FILL'), false);

  const favorableBtc = 50000 * Math.exp(0.01);
  instruments.BTC.mark_price = favorableBtc;
  state.market.assets.BTC.mark = favorableBtc;
  advance(15000);
  await bot.evaluate();

  assert.equal(state.positions.length, 0);
  assert.equal(state.currentRound, null);
  assert.ok(state.rounds[0].tranches[0].netPnl > 0);
});

test('a full-depth book exit is rejected when its projected net is below target', async () => {
  const { bot, state, instruments } = setupBot();
  await bot.evaluate();
  const tranche = state.currentRound.tranches[0];
  instruments.BTC.mark_price = 50500;
  state.market.assets.BTC.mark = 50500;
  const originalBook = bot.api.book;
  bot.api.book = async (id) => {
    if (id !== 6) return originalBook(id);
    return {
      instrument_id: id,
      timestamp: bot.clock(),
      bids: [[49900, 10]],
      asks: [[49901, 10]],
    };
  };

  await bot.closeTranche(tranche, 'TEST_EXIT');
  assert.equal(state.positions.length, 2);
  assert.equal(tranche.status, 'OPEN');
  assert.equal(state.trades.some((trade) => trade.action === 'CLOSE_FILL'), false);
});

test('the live spread seeds, waits above -0.10%, then adds one matched tranche', async () => {
  const { bot, state, instruments, advance } = setupBot();
  await bot.evaluate();
  assert.equal(state.currentRound.tranches.length, 1);
  assert.deepEqual(state.positions.map((position) => position.direction).sort(), ['LONG', 'SHORT']);
  assert.equal(state.positions.find((position) => position.baseAsset === 'BTC').direction, 'LONG');
  assert.equal(state.positions.find((position) => position.baseAsset === 'ETH').direction, 'SHORT');

  const shallowBtc = 50000 * Math.exp(-0.0009);
  instruments.BTC.mark_price = shallowBtc;
  state.market.assets.BTC.mark = shallowBtc;
  advance(15000);
  await bot.evaluate();
  assert.equal(state.currentRound.tranches.length, 1);

  const adverseBtc = 50000 * Math.exp(-0.0011);
  instruments.BTC.mark_price = adverseBtc;
  state.market.assets.BTC.mark = adverseBtc;
  advance(15000);
  await bot.evaluate();

  assert.equal(state.currentRound.tranches.length, 2);
  assert.equal(state.positions.length, 4);
  assert.equal(state.currentRound.tranches[1].number, 2);
  assert.equal(state.currentRound.nextAddSpread < state.currentRound.tranches[1].spreadAtEntry, true);
  assert.equal(state.positions.filter((position) => position.trancheId === state.currentRound.tranches[1].id).length, 2);
});

test('a profitable tranche closes both legs only after fee-adjusted target is met', async () => {
  const { bot, state, instruments, advance } = setupBot();
  await bot.evaluate();
  const tranche = state.currentRound.tranches[0];
  const target = tranche.targetNetUsd;
  assert.ok(target > 0);

  const favorableBtc = 50000 * Math.exp(0.01);
  instruments.BTC.mark_price = favorableBtc;
  state.market.assets.BTC.mark = favorableBtc;
  advance(15000);
  await bot.evaluate();

  assert.equal(state.positions.length, 0);
  assert.equal(state.currentRound, null);
  assert.equal(state.rounds[0].tranches[0].status, 'CLOSED');
  assert.equal(state.rounds[0].tranches[0].exitReason, 'TRANCHE_NET_AFTER_FEES');
  const closes = state.trades.filter((trade) => trade.action === 'CLOSE_FILL');
  assert.deepEqual(new Set(closes.map((trade) => trade.asset)), new Set(['BTC', 'ETH']));
  assert.ok(state.rounds[0].tranches[0].netPnl >= target - 0.02);
});

test('a mismatched pair is retained and pauses further adds', async () => {
  const { bot, state, now } = setupBot();
  const originalBook = bot.api.book;
  bot.api.book = async (id) => {
    if (id !== 7) return originalBook(id);
    return {
      instrument_id: id,
      timestamp: now,
      bids: [[2499.75, 0.00001]],
      asks: [[2500.25, 0.00001]],
    };
  };
  await bot.evaluate();
  assert.ok(state.positions.length > 0);
  assert.equal(state.currentRound.status, 'OPEN');
  assert.equal(state.currentRound.riskPauseReason, 'PAIR_FILL_MISMATCH');
  assert.equal(state.currentRound.tranches[0].status, 'OPEN');
  assert.equal(state.currentRound.tranches[0].fillMismatch, true);
  assert.equal(state.trades.some((trade) => trade.action === 'CLOSE_FILL'), false);
  assert.ok(state.strategyRuntime.cooldownUntil > now);
});

test('the stress guard pauses adds but does not flatten an unprofitable round', async () => {
  const { bot, state, advance } = setupBot();
  await bot.evaluate();
  assert.equal(state.positions.length, 2);
  state.risk.shockLossCapPct = 0.001;
  advance(15000);
  await bot.evaluate();
  assert.equal(state.positions.length, 2);
  assert.equal(state.currentRound.status, 'OPEN');
  assert.equal(state.currentRound.riskPauseReason, 'STRESS_CAP');
  assert.equal(state.trades.some((trade) => trade.action === 'CLOSE_FILL'), false);
});

test('strategy initialization preserves the existing paper account and reset marker', () => {
  const { bot, state, now } = setupBot();
  state.account.cash = 4876.54;
  state.trades.push({ id: 'existing-trade', action: 'CLOSE_FILL' });
  state.rounds.push({ id: 'existing-round', status: 'CLOSED' });
  state.historyReset = { requestId: 'preserve-marker', archived: true, archivedAt: '2026-01-01T00:00:00.000Z' };
  const migrated = new TrendHedgeBot({
    api: bot.api,
    referenceApi: {},
    store: { load: () => state, save: () => {} },
    clock: () => now,
  });
  assert.equal(migrated.state.account.cash, 4876.54);
  assert.equal(migrated.state.trades[0].id, 'existing-trade');
  assert.equal(migrated.state.rounds[0].id, 'existing-round');
  assert.equal(migrated.state.historyReset.requestId, 'preserve-marker');
  assert.ok(migrated.state.strategyRuntime);
});
