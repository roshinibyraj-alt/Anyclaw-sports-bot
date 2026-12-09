'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { freshState, RESET_REQUEST_ID } = require('../src/perps-storage');
const {
  BtcEthGridBot,
  crossedGridLevels,
  GRID_LEVERAGE,
  GRID_MAX_ADDS_PER_LEG,
  GRID_STEP_PCT,
  ROUND_NET_TARGET_PCT,
  MAX_MARGIN_USE_PCT,
} = require('../src/grid-bot');
const { CoinbaseSpotApi } = require('../src/spot-api');

const INITIAL_TIME = 1_800_000_000_000;

function instrument(asset, id, maxLeverage = 50) {
  return {
    instrument_id: id,
    symbol: `${asset}-USD`,
    base_asset: asset,
    instrument_type: 'perpetual',
    category: 'crypto',
    max_leverage: maxLeverage,
    min_notional: 10,
    max_market_notional: 2_000_000,
    quantity_decimals: asset === 'BTC' ? 5 : 4,
    price_decimals: 2,
    funding_interval: '1h',
    funding_multiplier: 1,
    risk_tiers: [{ lower_bound: 0, max_leverage: maxLeverage }],
  };
}

class FakePerpsApi {
  constructor(clock, { maxLeverage = 50, bookQuantity = 100 } = {}) {
    this.clock = clock;
    this.bookQuantity = bookQuantity;
    this.marks = { BTC: 50000, ETH: 3000 };
    this.maxLeverage = maxLeverage;
    this.rows = [
      instrument('BTC', 101, maxLeverage),
      instrument('ETH', 202, maxLeverage),
    ];
    this.takerFee = 0.0005;
  }

  async instruments() { return this.rows; }

  async fees() {
    return {
      fee_schedule: [{
        instrument_type: 'perpetual',
        category: 'crypto',
        tiers: [{ min_volume_30d: 0, maker_fee_rate: 0.0002, taker_fee_rate: this.takerFee }],
      }],
    };
  }

  async tickers() {
    return this.rows.map((row) => ({
      instrument_id: row.instrument_id,
      mark_price: this.marks[row.base_asset],
      timestamp: this.clock(),
      funding_rate: 0,
      next_funding: this.clock() + 3_600_000,
    }));
  }

  async book(instrumentId) {
    const row = this.rows.find((item) => String(item.instrument_id) === String(instrumentId));
    const mark = this.marks[row.base_asset];
    const quantity = this.bookQuantity;
    const gap = Math.max(0.01, mark * 0.00005);
    return {
      instrument_id: instrumentId,
      timestamp: this.clock(),
      sequence: 1,
      bids: [
        [mark - gap, quantity],
        [mark - gap * 2, quantity],
        [mark - gap * 3, quantity],
      ],
      asks: [
        [mark + gap, quantity],
        [mark + gap * 2, quantity],
        [mark + gap * 3, quantity],
      ],
    };
  }
}

function createHarness(options = {}) {
  let now = INITIAL_TIME;
  const clock = () => now;
  const api = new FakePerpsApi(clock, options);
  const spotPrices = { BTC: 50000, ETH: 3000 };
  let staleSpot = false;
  const spotApi = {
    async latestTrade(asset) {
      return {
        asset,
        product: `${asset}-USD`,
        price: spotPrices[asset],
        bid: spotPrices[asset] - 0.01,
        ask: spotPrices[asset] + 0.01,
        tradeId: `${asset}-trade`,
        sourceAt: now - (staleSpot ? 30000 : 5),
        receivedAt: now,
        source: 'Coinbase spot',
      };
    },
  };
  const state = freshState(now, 5000);
  const store = { load: () => state, save: () => {} };
  const bot = new BtcEthGridBot({ api, spotApi, store, clock });
  return {
    bot, api, state, spotPrices,
    setTime(value) { now = value; },
    advance(ms = 1000) { now += ms; },
    setSpot(asset, value) { spotPrices[asset] = value; },
    setStaleSpot(value) { staleSpot = value; },
  };
}

async function seed(harness) {
  await harness.bot.tick();
  assert.equal(harness.state.currentRound?.seedComplete, true);
  assert.equal(harness.state.positions.length, 2);
  assert.equal(harness.state.positions.find((row) => row.baseAsset === 'BTC').direction, 'LONG');
  assert.equal(harness.state.positions.find((row) => row.baseAsset === 'ETH').direction, 'SHORT');
}

test('Coinbase spot adapter preserves last-trade price, event time, and receive time', async () => {
  let requestUrl = '';
  const api = new CoinbaseSpotApi({
    baseUrl: 'https://spot.example',
    clock: () => INITIAL_TIME + 100,
    fetchImpl: async (url) => {
      requestUrl = url;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          price: '52000.25',
          bid: '52000.20',
          ask: '52000.30',
          trade_id: 1234,
          time: new Date(INITIAL_TIME).toISOString(),
        }),
      };
    },
  });
  const trade = await api.latestTrade('BTC');
  assert.equal(requestUrl, 'https://spot.example/products/BTC-USD/ticker');
  assert.equal(trade.price, 52000.25);
  assert.equal(trade.sourceAt, INITIAL_TIME);
  assert.equal(trade.receivedAt, INITIAL_TIME + 100);
  assert.equal(trade.source, 'Coinbase spot');
});

test('seed opens BTC long and ETH short with 2% equity margin per leg at 50x', async () => {
  const harness = createHarness();
  await seed(harness);
  const round = harness.state.currentRound;
  assert.equal(round.seedMarginTotalUsd, 100);
  assert.equal(round.seedMarginPerLegUsd, 50);
  assert.equal(round.seedNotionalPerLegUsd, 2500);
  assert.deepEqual(round.seedSpot, {
    BTC: { price: 50000, sourceAt: INITIAL_TIME - 5 },
    ETH: { price: 3000, sourceAt: INITIAL_TIME - 5 },
  });
  for (const position of harness.state.positions) {
    assert.equal(position.leverage, GRID_LEVERAGE);
    assert.ok(position.entryNotional > 2499 && position.entryNotional <= 2500);
  }
  const snapshot = harness.bot.buildSnapshot();
  assert.equal(snapshot.mode, 'PAPER_ONLY');
  assert.equal(snapshot.liveOrderSubmission, false);
  assert.equal(snapshot.strategy.marginMode, 'CROSS');
  assert.equal(snapshot.strategy.initialMarginPct, 0.02);
  assert.equal(round.gridStepPct, 0.002);
  assert.equal(round.maxAddsPerLeg, 20);
  assert.equal(round.targetNetPct, 0.04);
  assert.equal(round.targetBasis, 'FILLED_MARGIN');
  assert.equal(round.deployedMarginUsd,
    harness.state.positions.reduce((sum, row) => sum + row.entryNotional / row.leverage, 0));
  assert.equal(round.targetNetUsd, round.deployedMarginUsd * ROUND_NET_TARGET_PCT);
  assert.equal(snapshot.strategy.maximumGrossNotionalUsd, 205000);
  assert.equal(snapshot.strategy.noLiveOrders, true);
});

test('BTC and ETH grid additions trigger independently from their fixed round-start spot anchors', async () => {
  const harness = createHarness();
  await seed(harness);
  const btcSeed = harness.state.currentRound.seedSpot.BTC.price;
  const ethSeed = harness.state.currentRound.seedSpot.ETH.price;

  harness.setSpot('BTC', btcSeed * (1 - GRID_STEP_PCT));
  harness.advance();
  await harness.bot.tick();
  assert.equal(harness.state.currentRound.gridAdds.BTC, 1);
  assert.equal(harness.state.currentRound.gridAdds.ETH, 0);
  assert.equal(harness.state.trades[0].asset, 'BTC');
  assert.equal(harness.state.trades[0].action, 'GRID_ADD');

  harness.setSpot('BTC', btcSeed);
  harness.setSpot('ETH', ethSeed * (1 + GRID_STEP_PCT));
  harness.advance();
  await harness.bot.tick();
  assert.equal(harness.state.currentRound.gridAdds.BTC, 1);
  assert.equal(harness.state.currentRound.gridAdds.ETH, 1);
  assert.ok(harness.state.trades.some((trade) => trade.asset === 'ETH' && trade.action === 'GRID_ADD'));
});

test('the 4% net target scales with actual filled margin across both legs and adds', async () => {
  const harness = createHarness();
  await seed(harness);
  const round = harness.state.currentRound;
  const seedTarget = round.targetNetUsd;
  const btcSeed = round.seedSpot.BTC.price;
  const ethSeed = round.seedSpot.ETH.price;

  harness.setSpot('BTC', btcSeed * (1 - GRID_STEP_PCT));
  harness.advance();
  await harness.bot.tick();
  assert.ok(round.targetNetUsd > seedTarget);
  assert.equal(round.deployedMarginUsd,
    harness.state.positions.reduce((sum, row) => sum + row.entryNotional / row.leverage, 0));
  assert.equal(round.targetNetUsd, round.deployedMarginUsd * ROUND_NET_TARGET_PCT);
  const oneAddTarget = round.targetNetUsd;

  harness.setSpot('BTC', btcSeed);
  harness.setSpot('ETH', ethSeed * (1 + GRID_STEP_PCT));
  harness.advance();
  await harness.bot.tick();
  assert.ok(round.targetNetUsd > oneAddTarget);
  assert.equal(round.targetNetUsd, round.deployedMarginUsd * ROUND_NET_TARGET_PCT);
});

test('a price jump batches crossed levels into one visible-book sweep without exceeding twenty adds', async () => {
  const harness = createHarness();
  await seed(harness);
  const seedSpot = harness.state.currentRound.seedSpot.BTC.price;
  harness.setSpot('BTC', seedSpot * (1 - 0.0062));
  harness.advance();
  await harness.bot.tick();
  const add = harness.state.trades.find((trade) => trade.action === 'GRID_ADD' && trade.asset === 'BTC');
  assert.deepEqual(add.gridLevels, [1, 2, 3]);
  assert.equal(harness.state.currentRound.gridAdds.BTC, 3);
  assert.equal(crossedGridLevels('BTC', seedSpot * 0.96, seedSpot, 0), GRID_MAX_ADDS_PER_LEG);
  harness.setSpot('BTC', seedSpot * 0.96);
  harness.advance();
  await harness.bot.tick();
  assert.equal(harness.state.currentRound.gridAdds.BTC, GRID_MAX_ADDS_PER_LEG);
  const btcAdds = harness.state.trades.filter((trade) => trade.asset === 'BTC' && trade.action === 'GRID_ADD');
  assert.equal(btcAdds.length, 2);
  assert.deepEqual(btcAdds[0].gridLevels, Array.from({ length: 17 }, (_, index) => index + 4));
});

test('an already-open round migrates to filled-margin target and keeps saved grid settings', async () => {
  const harness = createHarness();
  await seed(harness);
  const round = harness.state.currentRound;
  round.gridStepPct = 0.001;
  round.maxAddsPerLeg = 10;
  round.targetNetUsd = 200;
  delete round.targetNetPct;
  delete round.targetBasis;
  delete round.deployedMarginUsd;

  harness.setSpot('BTC', round.seedSpot.BTC.price * 0.9985);
  harness.advance();
  await harness.bot.tick();
  assert.equal(round.gridAdds.BTC, 1);

  harness.setSpot('BTC', round.seedSpot.BTC.price * 0.998);
  harness.advance();
  await harness.bot.tick();
  assert.equal(round.gridAdds.BTC, 2);
  const snapshot = harness.bot.buildSnapshot();
  assert.equal(snapshot.strategy.gridStepPct, 0.001);
  assert.equal(snapshot.strategy.maxAddsPerLeg, 10);
  assert.equal(round.targetBasis, 'FILLED_MARGIN');
  assert.equal(round.targetNetPct, ROUND_NET_TARGET_PCT);
  assert.equal(round.deployedMarginUsd,
    harness.state.positions.reduce((sum, row) => sum + row.entryNotional / row.leverage, 0));
  assert.equal(snapshot.strategy.roundNetTargetUsd,
    round.deployedMarginUsd * ROUND_NET_TARGET_PCT);
});

test('stale Coinbase spot blocks new seeds and does not fall back to perps marks', async () => {
  const harness = createHarness();
  harness.setStaleSpot(true);
  await harness.bot.tick();
  assert.equal(harness.state.currentRound, null);
  assert.equal(harness.state.positions.length, 0);
  assert.equal(harness.state.status, 'running');
  assert.equal(harness.state.market.referenceStatus, 'stale');
  assert.match(harness.state.statusMessage, /fresh Coinbase spot/i);
});

test('round closes only after the filled-margin net target and full exit depth are available', async () => {
  const harness = createHarness();
  await seed(harness);
  harness.api.marks.BTC = 52000;
  harness.api.marks.ETH = 2800;
  harness.setSpot('BTC', 52000);
  harness.setSpot('ETH', 2800);
  harness.advance();
  await harness.bot.tick();
  assert.equal(harness.state.rounds.length, 1);
  assert.ok(harness.state.rounds[0].netPnl >= harness.state.rounds[0].targetNetUsd);
  assert.equal(harness.state.currentRound.seedMarginPerLegUsd,
    harness.state.currentRound.startEquity * 0.01);
  assert.equal(harness.state.currentRound.targetNetPct, ROUND_NET_TARGET_PCT);
  assert.equal(harness.state.currentRound.targetNetUsd,
    harness.state.currentRound.deployedMarginUsd * ROUND_NET_TARGET_PCT);
  assert.equal(harness.state.currentRound.gridStepPct, GRID_STEP_PCT);
  assert.equal(harness.state.currentRound.maxAddsPerLeg, GRID_MAX_ADDS_PER_LEG);

  const waiting = createHarness();
  await seed(waiting);
  waiting.api.marks.BTC = 52000;
  waiting.api.marks.ETH = 2800;
  waiting.setSpot('BTC', 52000);
  waiting.setSpot('ETH', 2800);
  waiting.api.bookQuantity = 0.0001;
  waiting.advance();
  await waiting.bot.tick();
  assert.equal(waiting.state.rounds.length, 0);
  assert.equal(waiting.state.positions.length, 2);
  assert.ok(!waiting.state.trades.some((trade) => trade.action === 'CLOSE_FILL'));
});

test('partial seed pairs cannot close before both opening legs are complete', async () => {
  const harness = createHarness();
  await seed(harness);
  const round = harness.state.currentRound;
  round.seedComplete = false;
  harness.api.marks.BTC = 52000;
  harness.api.marks.ETH = 2800;
  await harness.bot.refreshMetadata();
  await harness.bot.refreshMarket();
  assert.equal(await harness.bot.closeRoundAtTarget(), false);
  assert.equal(harness.state.rounds.length, 0);
  assert.equal(harness.state.positions.length, 2);
  assert.ok(!harness.state.trades.some((trade) => trade.action === 'CLOSE_FILL'));
});

test('high taker fees keep the whole round below target even when one leg is strongly profitable', async () => {
  const harness = createHarness();
  harness.api.takerFee = 0.05;
  await seed(harness);
  harness.api.marks.BTC = 53000;
  harness.api.marks.ETH = 3000;
  harness.setSpot('BTC', 53000);
  harness.setSpot('ETH', 3000);
  harness.advance();
  await harness.bot.tick();
  assert.equal(harness.state.rounds.length, 0);
  assert.equal(harness.state.positions.length, 2);
  assert.ok(harness.bot.roundNetPnl() < harness.state.currentRound.targetNetUsd);
});

test('five BTC adds close ETH, preserve the 4% total-margin target, and exclude ETH net P&L', async () => {
  const harness = createHarness();
  await seed(harness);
  const round = harness.state.currentRound;
  const originalTarget = round.targetNetUsd;
  const originalMargin = round.deployedMarginUsd;
  const eth = harness.state.positions.find((row) => row.baseAsset === 'ETH');
  round.gridAdds.BTC = 5;
  harness.api.marks.ETH = 3100;
  harness.setSpot('ETH', 3100);
  harness.advance();
  await harness.bot.tick();

  assert.equal(round.recoveryMode.heavyAsset, 'BTC');
  assert.equal(round.recoveryMode.oppositeAsset, 'ETH');
  assert.equal(round.recoveryMode.oppositeCloseStatus, 'CLOSED');
  assert.equal(harness.state.positions.some((row) => row.baseAsset === 'ETH'), false);
  assert.equal(harness.state.positions.some((row) => row.baseAsset === 'BTC'), true);
  assert.ok(round.targetExcludedNetPnlUsd < 0, 'the user-selected close-at-five rule closes even if ETH is red');
  assert.equal(round.targetNetUsd, originalTarget);
  assert.equal(round.deployedMarginUsd, originalMargin);
  assert.ok(Math.abs(round.targetClosedMarginUsd - (originalMargin
    - harness.state.positions.find((row) => row.baseAsset === 'BTC').entryNotional / GRID_LEVERAGE)) < 1e-8);
  assert.equal(round.targetProgressNetPnlUsd,
    round.netPnl - round.targetExcludedNetPnlUsd);
  const snapshot = harness.bot.buildSnapshot();
  assert.equal(snapshot.strategy.fiveAddRecoveryThreshold, 5);
  assert.equal(snapshot.strategy.recoveryTrailArmPct, 0.002);
  assert.equal(snapshot.strategy.recoveryTrailDistancePct, 0.002);
  assert.match(snapshot.strategy.exitRule, /exclude its net P&L from target progress/);
  assert.equal(snapshot.currentRound.recoveryMode.heavyAsset, 'BTC');
  const dashboard = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../public/index.html'), 'utf8');
  assert.match(dashboard, /Five-add recovery exit/);
  assert.match(dashboard, /0\.20% pullback from the best favorable mark/);
  assert.ok(harness.state.trades.some((trade) =>
    trade.asset === 'ETH' && trade.action === 'CLOSE_FILL'
      && trade.exitReason === 'FIVE_ADD_OPPOSITE_CLOSE'));
  assert.equal(round.recoveryMode.trailStatus, 'WAITING_FOR_0_20_PERCENT_GAIN');
});

test('five ETH adds close BTC as the opposite leg', async () => {
  const harness = createHarness();
  await seed(harness);
  const round = harness.state.currentRound;
  round.gridAdds.ETH = 5;
  harness.advance();
  await harness.bot.tick();

  assert.equal(round.recoveryMode.heavyAsset, 'ETH');
  assert.equal(round.recoveryMode.oppositeCloseStatus, 'CLOSED');
  assert.equal(harness.state.positions.some((row) => row.baseAsset === 'BTC'), false);
  assert.equal(harness.state.positions.some((row) => row.baseAsset === 'ETH'), true);
  assert.ok(harness.state.trades.some((trade) =>
    trade.asset === 'BTC' && trade.exitReason === 'FIVE_ADD_OPPOSITE_CLOSE'));
});

test('partial opposite-leg closes are recorded and retried without excluding P&L twice', async () => {
  const harness = createHarness();
  await seed(harness);
  const round = harness.state.currentRound;
  round.gridAdds.BTC = 5;
  harness.api.bookQuantity = 0.1;
  harness.advance();
  await harness.bot.tick();
  assert.equal(round.recoveryMode.oppositeCloseStatus, 'PARTIAL');
  assert.ok(harness.state.positions.find((row) => row.baseAsset === 'ETH').quantity > 0);
  assert.equal(round.targetExcludedNetPnlUsd, 0);
  assert.ok(harness.state.trades.some((trade) =>
    trade.exitReason === 'FIVE_ADD_OPPOSITE_CLOSE' && trade.fillStatus === 'PARTIAL_FILL'));

  harness.api.bookQuantity = 100;
  harness.advance();
  await harness.bot.tick();
  assert.equal(round.recoveryMode.oppositeCloseStatus, 'CLOSED');
  const excludedAfterClose = round.targetExcludedNetPnlUsd;
  harness.advance();
  await harness.bot.tick();
  assert.equal(round.targetExcludedNetPnlUsd, excludedAfterClose);
  assert.equal(harness.state.positions.some((row) => row.baseAsset === 'ETH'), false);
});

test('five-add trailing TP arms at +0.20%, trails by 0.20%, and may close before 4%', async () => {
  const harness = createHarness();
  await seed(harness);
  const round = harness.state.currentRound;
  round.gridAdds.BTC = 5;
  harness.advance();
  await harness.bot.tick();
  assert.equal(round.recoveryMode.oppositeCloseStatus, 'CLOSED');

  const btc = harness.state.positions.find((row) => row.baseAsset === 'BTC');
  const entry = btc.entryPrice;
  harness.api.marks.BTC = entry * 1.0021;
  harness.advance();
  await harness.bot.tick();
  assert.equal(round.recoveryMode.trailArmed, true);
  assert.equal(round.recoveryMode.trailEntryPrice, entry);
  assert.ok(round.targetProgressNetPnlUsd < round.targetNetUsd);

  harness.api.marks.BTC = entry * 1.0025;
  harness.advance();
  await harness.bot.tick();
  const expectedStop = harness.api.marks.BTC * (1 - 0.002);
  assert.ok(Math.abs(round.recoveryMode.trailStopPrice - expectedStop) < 1e-8);
  assert.ok(round.targetProgressNetPnlUsd < round.targetNetUsd);

  harness.api.marks.BTC = expectedStop * 0.9999;
  harness.advance();
  await harness.bot.tick();
  assert.equal(round.recoveryMode.trailStatus, 'CLOSED');
  assert.equal(harness.state.rounds[0].exitReason, 'FIVE_ADD_TRAILING_TP');
  assert.ok(harness.state.rounds[0].targetProgressNetPnlUsd < harness.state.rounds[0].targetNetUsd);
  assert.notEqual(harness.state.currentRound, null, 'a completed trailing exit starts a fresh round');
});

test('fresh perps exits remain active when Coinbase spot goes stale, but no new seed starts', async () => {
  const harness = createHarness();
  await seed(harness);
  harness.api.marks.BTC = 52000;
  harness.api.marks.ETH = 2800;
  harness.setSpot('BTC', 52000);
  harness.setSpot('ETH', 2800);
  harness.setStaleSpot(true);
  harness.advance();
  await harness.bot.tick();
  assert.equal(harness.state.rounds.length, 1);
  assert.ok(harness.state.rounds[0].netPnl >= 200);
  assert.equal(harness.state.positions.length, 0);
  assert.equal(harness.state.currentRound, null);
  assert.equal(harness.state.market.referenceStatus, 'stale');
});

test('50x tier and the shared cross-margin usage guard block unsafe orders', async () => {
  const lowerTier = createHarness({ maxLeverage: 25 });
  await lowerTier.bot.tick();
  assert.equal(lowerTier.state.currentRound, null);
  assert.equal(lowerTier.state.positions.length, 0);
  assert.match(lowerTier.state.statusMessage, /below the requested 50/i);

  const harness = createHarness();
  const result = harness.bot.canUseMargin(100, {
    equity: 1000,
    initialMargin: 790,
    freeMarginEstimate: 500,
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /80% cross-margin usage guard/i);
  assert.equal(MAX_MARGIN_USE_PCT, 0.8);
});

test('cross-margin dashboard estimates both asset thresholds and clearly flags model-only assumptions', async () => {
  const harness = createHarness();
  await seed(harness);
  for (const position of harness.state.positions) position.quantity *= 5;
  const snapshot = harness.bot.buildSnapshot();
  const btc = snapshot.risk.liquidationEstimates.BTC;
  const eth = snapshot.risk.liquidationEstimates.ETH;
  assert.equal(btc.available, true);
  assert.equal(eth.available, true);
  assert.equal(btc.direction, 'LONG');
  assert.equal(eth.direction, 'SHORT');
  assert.ok(btc.estimatedPrice < btc.currentMark);
  assert.ok(eth.estimatedPrice > eth.currentMark);
  assert.equal(snapshot.risk.liquidationModel.status, 'MODEL_ONLY');
  assert.match(snapshot.risk.liquidationModel.caveat, /not venue liquidation prices/i);
});

test('reset marker is unique to the new BTC/ETH grid strategy', () => {
  assert.equal(RESET_REQUEST_ID, 'anyclaw-btc-eth-spot-grid-reset-20261207-v2');
});
