'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BtcVolatilityValueBot,
  STRATEGY,
} = require('../btc-last-trade-drop-bot');
const {
  estimateVolatilityPerMinute,
  standardNormalCdf,
  estimateSettlementProbability,
  assessSideValue,
  feeScheduleFor,
  sharesForStake,
} = require('../btc-volatility-edge-strategy');

const START = 1_800_000_000_000;

function candles(count = 21) {
  return Array.from({ length: count }, (_, index) => ({
    start: START - (count - index) * 60_000,
    close: 100 * (1 + (index % 2 ? 0.0001 : -0.0001)),
    closed: true,
  }));
}

function makeBot({
  now = START + 100_000,
  spotPrice = 100.02,
  upAsk = 0.55,
  downAsk = 0.46,
  upAsks = null,
  downAsks = null,
  feeEnabled = false,
  feedAgeMs = 0,
  candleRows = candles(),
  reference = {
    price: 100,
    at: START + 1000,
    referenceTimestamp: START,
    source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
  },
  marketReference,
} = {}) {
  let clock = now;
  const books = {
    'up-token': {
      bids: [{ price: upAsk - 0.01, size: 1000 }],
      asks: upAsks || [{ price: upAsk, size: 1000 }],
    },
    'down-token': {
      bids: [{ price: downAsk - 0.01, size: 1000 }],
      asks: downAsks || [{ price: downAsk, size: 1000 }],
    },
  };
  const marketData = {
    getBtcMarket: async () => null,
    getBtcPriceToBeat: marketReference || (async () => reference),
    getBook: async (tokenId) => structuredClone(books[tokenId]),
    getMarket: async () => null,
    resolvedWinner: () => null,
  };
  const spotFeed = {
    status: 'CONNECTED',
    historyStatus: 'READY',
    error: null,
    price: spotPrice,
    lastMessageAt: now - feedAgeMs,
    closedCandles: candleRows,
    started: false,
    stopped: false,
    start() { this.started = true; },
    stop() { this.stopped = true; },
    snapshot() {
      return {
        status: this.status,
        historyStatus: this.historyStatus,
        error: this.error,
        price: this.price,
        lastMessageAt: this.lastMessageAt,
        messageAgeMs: clock - this.lastMessageAt,
        closedCandles: this.closedCandles,
      };
    },
  };
  const bot = new BtcVolatilityValueBot({
    now: () => clock,
    marketData,
    spotFeed,
    pollIntervalMs: 60_000,
  });
  const window = bot.getOrCreateWindow(START, now);
  window.marketId = 'market-0';
  window.marketSlug = 'btc-updown-5m-market-0';
  window.openingReference = reference;
  window.referenceStatus = 'READY';
  bot.market = {
    id: 'market-0',
    start: START,
    end: START + STRATEGY.windowMs,
    tokens: { UP: 'up-token', DOWN: 'down-token' },
    feesEnabled: feeEnabled ? undefined : false,
    feeSchedule: feeEnabled ? { rate: 0.05, exponent: 1 } : undefined,
  };
  bot.streamMarketId = 'market-0';
  bot.quotes.UP = {
    status: 'LIVE',
    bestAsk: upAsk,
    askSize: 1000,
    bestBid: upAsk - 0.01,
    updatedAt: now,
  };
  bot.quotes.DOWN = {
    status: 'LIVE',
    bestAsk: downAsk,
    askSize: 1000,
    bestBid: downAsk - 0.01,
    updatedAt: now,
  };
  const setNow = (value) => {
    clock = value;
    spotFeed.lastMessageAt = value - feedAgeMs;
    bot.quotes.UP.updatedAt = value;
    bot.quotes.DOWN.updatedAt = value;
  };
  const setAskBook = (side, asks) => {
    books[side === 'UP' ? 'up-token' : 'down-token'].asks = asks;
  };
  return { bot, window, spotFeed, setNow, setAskBook };
}

test('normal CDF is centered, monotonic, and bounded', () => {
  assert.equal(standardNormalCdf(0), 0.5);
  assert.ok(standardNormalCdf(-2) < 0.03);
  assert.ok(standardNormalCdf(2) > 0.97);
  assert.ok(standardNormalCdf(-1) < standardNormalCdf(1));
});

test('volatility estimate uses closed one-minute returns with a conservative floor', () => {
  const value = estimateVolatilityPerMinute(candles());
  assert.ok(value >= STRATEGY.volatilityFloorPerMinute);
  assert.equal(estimateVolatilityPerMinute(candles(5)), null);
});

test('settlement probability uses distance to the Chainlink reference and remaining TWAP horizon', () => {
  const flat = estimateSettlementProbability({
    openingReference: 100,
    spotPrice: 100,
    candles: candles(),
    windowEnd: START + STRATEGY.windowMs,
    now: START + 100_000,
  });
  const above = estimateSettlementProbability({
    openingReference: 100,
    spotPrice: 100.02,
    candles: candles(),
    windowEnd: START + STRATEGY.windowMs,
    now: START + 100_000,
  });
  const sameMoveLater = estimateSettlementProbability({
    openingReference: 100,
    spotPrice: 100.02,
    candles: candles(),
    windowEnd: START + STRATEGY.windowMs,
    now: START + 200_000,
  });
  assert.equal(flat.upProbability, 0.5);
  assert.ok(above.upProbability > 0.5);
  assert.ok(sameMoveLater.upProbability > above.upProbability);
  assert.ok(above.horizonMinutes < 3);
});

test('value check subtracts the uncertainty haircut and actual taker fees', () => {
  const fees = feeScheduleFor({ feesEnabled: true, feeSchedule: { rate: 0.05, exponent: 1 } });
  const value = assessSideValue(0.75, 0.60, fees);
  assert.equal(value.conservativeProbability, 0.70);
  assert.ok(value.feePerShare > 0);
  assert.ok(value.netEdge < 0.10);
  assert.equal(value.eligible, true);
  assert.equal(sharesForStake(50, 0.5), 100);
  assert.equal(sharesForStake(50, 0.5, fees), 97.56);
});

test('one window takes the side with the strongest fee-adjusted edge, once, within $50', async () => {
  const { bot, window, setNow } = makeBot();
  setNow(START + 100_000);
  bot.evaluateWindow(window, START + 100_000);
  await bot.entryWorkQueue;

  assert.equal(window.entryUsed, true);
  assert.equal(window.triggerCounts.UP, 1);
  assert.equal(window.triggerCounts.DOWN, 0);
  assert.equal(bot.state.orders.length, 1);
  assert.equal(bot.state.orders[0].side, 'UP');
  assert.ok(bot.state.orders[0].totalCost <= 50 + 1e-6);
  assert.ok(bot.state.orders[0].signal.expectedNetEdge >= STRATEGY.minimumNetEdge);

  bot.quotes.DOWN.bestAsk = 0.10;
  bot.evaluateWindow(window, START + 101_000);
  await bot.entryWorkQueue;
  assert.equal(bot.state.orders.length, 1);
});

test('requested shares reserve taker fees inside the per-window $50 total-cost cap', async () => {
  const { bot, window, setNow } = makeBot({ feeEnabled: true });
  setNow(START + 100_000);
  bot.evaluateWindow(window, START + 100_000);
  await bot.entryWorkQueue;
  const order = bot.state.orders[0];
  assert.ok(order);
  assert.equal(order.status, 'FILLED');
  assert.equal(order.feeSource, 'market-metadata');
  assert.ok(order.totalCost <= STRATEGY.maxStakePerWindowUsd + 1e-6);
  assert.ok(order.totalCost > STRATEGY.maxStakePerWindowUsd - 0.01);
});

test('the $0.02 cushion sweeps qualifying levels but rejects asks above its ceiling', async () => {
  const { bot, window, setNow } = makeBot({ feeEnabled: false });
  let withinCushionPrice;
  bot.marketData.getBook = async () => {
    const signal = bot.state.orders[0].signal;
    withinCushionPrice = Math.ceil((signal.modelMaxAllInPrice + 0.01) * 100) / 100;
    return {
      bids: [],
      asks: [
        { price: signal.bestAsk, size: 1 },
        { price: withinCushionPrice, size: 1000 },
        { price: signal.maxAllInPrice + 0.03, size: 1000 },
      ],
    };
  };
  setNow(START + 100_000);
  bot.evaluateWindow(window, START + 100_000);
  await bot.entryWorkQueue;
  const order = bot.state.orders[0];
  assert.ok(order);
  assert.equal(order.signal.maxExecutionSlippagePerShare, 0.02);
  assert.equal(order.signal.maxAllInPrice, order.signal.modelMaxAllInPrice + 0.02);
  assert.ok(order.fills.some((fill) => fill.price === withinCushionPrice));
  assert.ok(order.fills.every((fill) => fill.price <= order.signal.maxAllInPrice + 1e-8));
  assert.ok(order.fills.every((fill) => fill.estimatedNetEdgeAfterFees <= order.signal.expectedNetEdge + 1e-8));
  assert.ok(order.averageSlippageFromSignalAsk > 0);
  assert.ok(order.totalCost <= 50 + 1e-6);
});

test('unresolved positions enforce a $250 combined exposure cap', () => {
  const { bot, window } = makeBot();
  bot.state.positions.push({
    id: 'prior-window-position',
    status: 'PENDING_RESOLUTION',
    remainingShares: 100,
    remainingCostBasis: STRATEGY.maxConcurrentExposureUsd,
  });
  bot.evaluateWindow(window, START + 100_000);
  assert.equal(window.status, 'INSUFFICIENT_PAPER_CASH');
  assert.equal(bot.state.orders.length, 0);
});

test('freshness and volatility requirements fail closed', () => {
  const stale = makeBot({ feedAgeMs: STRATEGY.spotMaxAgeMs + 1 });
  stale.bot.evaluateWindow(stale.window, START + 100_000);
  assert.equal(stale.window.status, 'WAITING_FOR_BTC_DATA');
  assert.equal(stale.bot.state.orders.length, 0);

  const thin = makeBot({ candleRows: candles(5) });
  thin.bot.evaluateWindow(thin.window, START + 100_000);
  assert.equal(thin.window.status, 'WAITING_FOR_VOLATILITY_HISTORY');
  assert.equal(thin.bot.state.orders.length, 0);

  const missingReference = makeBot({ reference: null });
  missingReference.window.openingReference = null;
  missingReference.bot.evaluateWindow(missingReference.window, START + 100_000);
  assert.equal(missingReference.window.status, 'WAITING_FOR_OFFICIAL_REFERENCE');
  assert.equal(missingReference.bot.state.orders.length, 0);
});

test('window timing allows one full minute before the close TWAP and never enters after cutoff', () => {
  const early = makeBot({ now: START + STRATEGY.entryStartMs - 1 });
  early.bot.evaluateWindow(early.window, START + STRATEGY.entryStartMs - 1);
  assert.equal(early.window.status, 'WAITING_FOR_MODEL_START');

  const late = makeBot({ now: START + STRATEGY.entryCutoffMs + 1 });
  late.bot.evaluateWindow(late.window, START + STRATEGY.entryCutoffMs + 1);
  assert.equal(late.window.status, 'ENTRY_CUTOFF');
  assert.equal(late.bot.state.orders.length, 0);
});

test('opening-reference loader accepts only a fresh exact-window Chainlink TWAP value', async () => {
  const reference = {
    price: 100,
    at: START + 100_000,
    referenceTimestamp: START,
    source: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
  };
  const fixture = makeBot({
    marketReference: async () => reference,
  });
  fixture.window.openingReference = null;
  fixture.window.referenceStatus = 'WAITING';
  fixture.bot.requestOpeningReference(fixture.window, START + 100_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.window.referenceStatus, 'READY');
  assert.equal(fixture.window.openingReference.price, 100);

  const mismatch = makeBot({
    marketReference: async () => ({ ...reference, referenceTimestamp: START - 300_000 }),
  });
  mismatch.window.openingReference = null;
  mismatch.bot.requestOpeningReference(mismatch.window, START + 100_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mismatch.window.referenceStatus, 'ERROR');
  assert.match(mismatch.window.referenceError, /did not match/);
});
