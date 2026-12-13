'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { freshState, STRATEGY_ID } = require('../src/perps-storage');
const {
  ADVERSE_STEP_PCT,
  INITIAL_MARGIN_PCT,
  LEVERAGE,
  MAX_MARGIN_USE_PCT,
  MAX_TOTAL_ENTRIES,
  TAKE_PROFIT_PCT,
  adverseTriggerPrice,
  takeProfitPrice,
  targetMarginForEntry,
  BtcMartingaleBot,
} = require('../src/btc-martingale-bot');

const INSTRUMENT = {
  instrument_id: 101,
  symbol: 'BTC-USD',
  base_asset: 'BTC',
  category: 'crypto',
  instrument_type: 'perpetual',
  min_notional: 10,
  max_market_notional: 10000000,
  max_leverage: 50,
  risk_tiers: [{ lower_bound: 0, max_leverage: 50 }],
  quantity_decimals: 5,
  price_decimals: 2,
  funding_interval: '1h',
  funding_multiplier: 1,
  liquidation_fee: 0.005,
};

function createHarness({ mark = 50000, bookQuantity = 1000, feeSchedule = true } = {}) {
  let now = 1800000000000;
  let currentMark = mark;
  const calls = { instrumentReads: 0, bookReads: 0 };
  const state = freshState(now, 5000);
  const store = {
    load: () => state,
    save: () => {},
  };
  const api = {
    async instruments() {
      calls.instrumentReads += 1;
      return [INSTRUMENT];
    },
    async fees() {
      return {
        fee_schedule: feeSchedule ? [{
          instrument_type: 'perpetual',
          category: 'crypto',
          tiers: [{ min_volume_30d: 0, maker_fee_rate: 0.0002, taker_fee_rate: 0.0005 }],
        }] : [],
      };
    },
    async tickers() {
      return [{
        instrument_id: INSTRUMENT.instrument_id,
        mark_price: currentMark,
        timestamp: now,
        funding_rate: 0,
        next_funding: now + 3600000,
      }];
    },
    async book(instrumentId) {
      calls.bookReads += 1;
      assert.equal(String(instrumentId), String(INSTRUMENT.instrument_id));
      return {
        instrument_id: INSTRUMENT.instrument_id,
        timestamp: now,
        bids: [[currentMark * 0.9999, bookQuantity], [currentMark * 0.999, bookQuantity]],
        asks: [[currentMark * 1.0001, bookQuantity], [currentMark * 1.001, bookQuantity]],
      };
    },
  };
  const bot = new BtcMartingaleBot({
    api,
    store,
    clock: () => now,
    intervalMs: 15000,
  });
  return {
    bot,
    state,
    calls,
    get now() { return now; },
    setMark(value) { currentMark = value; },
    advance(ms = 15000) { now += ms; },
  };
}

test('martingale sizing and trigger helpers match the approved rules', () => {
  assert.equal(STRATEGY_ID, 'anyclaw-btc-martingale-50x-v1');
  assert.equal(INITIAL_MARGIN_PCT, 0.01);
  assert.equal(LEVERAGE, 50);
  assert.equal(ADVERSE_STEP_PCT, 0.005);
  assert.equal(TAKE_PROFIT_PCT, 0.01);
  assert.equal(MAX_TOTAL_ENTRIES, 7);
  assert.equal(MAX_MARGIN_USE_PCT, 0.8);
  assert.deepEqual(
    Array.from({ length: MAX_TOTAL_ENTRIES }, (_, index) => targetMarginForEntry(50, index + 1)),
    [50, 100, 200, 400, 800, 1600, 3200],
  );
  assert.ok(Math.abs(adverseTriggerPrice(50000, 'LONG') - 49750) < 1e-8);
  assert.ok(Math.abs(adverseTriggerPrice(50000, 'SHORT') - 50250) < 1e-8);
  assert.ok(Math.abs(takeProfitPrice(50000, 'LONG') - 50500) < 1e-8);
  assert.ok(Math.abs(takeProfitPrice(50000, 'SHORT') - 49500) < 1e-8);
  assert.equal(targetMarginForEntry(50, 0), null);
});

test('startup places one BTC long seed, uses 1% equity margin, and charges taker fees', async () => {
  const harness = createHarness();
  await harness.bot.tick();

  assert.equal(harness.state.currentRound.direction, 'LONG');
  assert.equal(harness.state.currentRound.entryCount, 1);
  assert.equal(harness.state.currentRound.baseMarginUsd, 50);
  assert.equal(harness.state.positions.length, 1);
  assert.equal(harness.state.positions[0].baseAsset, 'BTC');
  assert.equal(harness.state.trades[0].action, 'OPEN_FILL');
  assert.equal(harness.state.trades[0].targetMarginUsd, 50);
  assert.ok(harness.state.trades[0].fee > 0);
  assert.equal(harness.state.market.assets.ETH, undefined);
  assert.deepEqual(harness.bot.buildSnapshot().strategy.assets, ['BTC']);
  assert.equal(harness.bot.buildSnapshot().liveOrderSubmission, false);
});

test('a 0.50% adverse mark adds twice the previous target margin from the prior actual fill price', async () => {
  const harness = createHarness();
  await harness.bot.tick();

  harness.advance();
  harness.setMark(49750);
  await harness.bot.tick();
  assert.equal(harness.state.currentRound.entryCount, 2);
  assert.equal(harness.state.trades[0].action, 'MARTINGALE_ADD');
  assert.equal(harness.state.trades[0].targetMarginUsd, 100);
  assert.equal(harness.state.currentRound.lastEntryReferencePrice, harness.state.trades[0].price);
  assert.ok(Math.abs(harness.state.currentRound.nextAddPrice
    - harness.state.trades[0].price * (1 - ADVERSE_STEP_PCT)) < 1e-8);

  harness.advance();
  harness.setMark(harness.state.currentRound.nextAddPrice);
  await harness.bot.tick();
  assert.equal(harness.state.currentRound.entryCount, 3);
  assert.equal(harness.state.trades[0].targetMarginUsd, 200);
});

test('take-profit closes the old side, alternates direction, and compounds the next base margin', async () => {
  const harness = createHarness();
  await harness.bot.tick();
  const originalEntry = harness.state.positions[0].entryPrice;

  harness.advance();
  harness.setMark(originalEntry * (1 + TAKE_PROFIT_PCT));
  await harness.bot.tick();

  assert.equal(harness.state.rounds.length, 1);
  assert.equal(harness.state.rounds[0].direction, 'LONG');
  assert.equal(harness.state.rounds[0].exitReason, 'TAKE_PROFIT');
  assert.ok(harness.state.rounds[0].netPnl > 0);
  assert.equal(harness.state.currentRound.direction, 'SHORT');
  assert.equal(harness.state.currentRound.entryCount, 1);
  assert.ok(harness.state.currentRound.baseMarginUsd > 50);
  assert.equal(harness.state.positions[0].direction, 'SHORT');

  const shortEntry = harness.state.positions[0].entryPrice;
  harness.advance();
  harness.setMark(shortEntry * (1 - TAKE_PROFIT_PCT));
  await harness.bot.tick();
  assert.equal(harness.state.rounds.length, 2);
  assert.equal(harness.state.rounds[0].direction, 'SHORT');
  assert.equal(harness.state.currentRound.direction, 'LONG');
});

test('partial IOC depth is recorded as a partial paper fill, not a full requested order', async () => {
  const harness = createHarness({ bookQuantity: 0.01 });
  await harness.bot.tick();

  assert.equal(harness.state.currentRound.entryCount, 1);
  assert.equal(harness.state.trades[0].fillStatus, 'PARTIAL_FILL');
  assert.ok(harness.state.positions[0].quantity < 0.05);
  assert.match(harness.state.currentRound.lastDecision, /Partial fill/i);
});

test('the cross-margin guard blocks adds that would exceed 80% of current equity', () => {
  const harness = createHarness();
  harness.state.account.cash = 1000;
  harness.state.market.assets.BTC = { mark: 50000, markAt: harness.now, stale: false };
  harness.state.market.instruments.BTC = {
    id: INSTRUMENT.instrument_id,
    category: 'crypto',
    maxLeverage: 50,
  };
  harness.state.execution.feeSchedule = [{
    instrument_type: 'perpetual',
    category: 'crypto',
    tiers: [{ min_volume_30d: 0, taker_fee_rate: 0.0005 }],
  }];
  harness.state.positions.push({
    baseAsset: 'BTC',
    direction: 'LONG',
    quantity: 0.79,
    entryPrice: 50000,
    leverage: 50,
  });

  const result = harness.bot.canUseMargin(100);
  assert.equal(result.ok, false);
  assert.match(result.reason, /80% cross-margin guard/i);
});

test('unavailable fee schedule uses the documented estimated taker rate', async () => {
  const harness = createHarness({ feeSchedule: false });
  await harness.bot.tick();
  assert.equal(harness.state.trades[0].feeStatus, 'estimated');
  assert.ok(harness.state.trades[0].fee > 0);
  assert.equal(harness.state.execution.feeStatus, 'estimated');
});
