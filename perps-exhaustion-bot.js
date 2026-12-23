'use strict';

const {
  MODEL,
  evaluateExhaustion,
} = require('./perps-exhaustion-model');
const { normalizeBook, roundDown } = require('./perps-grid-execution');

const EPSILON = 1e-9;
const MAX_TICK_AGE_MS = 15_000;
const MAX_BOOK_AGE_MS = 15_000;
const EXIT_BOOK_CONCURRENCY = 5;
const EXIT_BOOK_TIMEOUT_MS = 4000;
// The public API allows 1,000 weight per minute per IP; a depth-10 book costs 2.
const EXIT_BOOK_DEPTH = 10;
const EXIT_BOOK_REFRESH_MS = 10_000;
const EXIT_URGENT_MARGIN_USD = 1;
const MAX_SLIPPAGE_BPS = 25;
const MAX_GROSS_LEVERAGE = 2;
const MAX_DRAWDOWN_PCT = 0.10;
const MAX_CANDLES_PER_MARKET = 64;
const MAX_TRADES = 3000;
const MAX_EVENTS = 250;
const FUNDING_INTERVAL_MS = 60 * 60_000;
const STOP_LOSS_NET_PNL_USD = -2.5;
const TAKE_PROFIT_NET_PNL_USD = 5;
const NET_EXIT_REASONS = Object.freeze(['STOP_LOSS_NET', 'TAKE_PROFIT_NET']);
const STRATEGY = Object.freeze({
  id: 'anyclaw-polymarket-perps-15m-exhaustion-paper-v1',
  name: 'Polymarket perps 15-minute exhaustion model · paper',
  mode: 'PAPER ONLY',
  timeframe: '15m',
  timeframeMs: MODEL.timeframeMs,
  startingCapital: 1000,
  leverage: 10,
  marginPerPairPercent: 0.01,
  maxGrossLeverage: MAX_GROSS_LEVERAGE,
  maxDrawdownPercent: MAX_DRAWDOWN_PCT,
  signalScoreMinimum: MODEL.minimumScore,
  minimumWarmupCandles: MODEL.minimumClosedCandles,
  maximumSlippageBps: MAX_SLIPPAGE_BPS,
  liveTradingEnabled: false,
  entryRule: 'Use Binance 15-minute spot candles when an active USDT pair exists; otherwise build 15-minute candles from Polymarket Perps marks. Score mean-reversion exhaustion after a directional flush, extension, and reversal evidence.',
  sizingRule: 'Each new position uses 1% of realized paper equity as margin, compounded after realized outcomes, then applies 10× leverage. A portfolio-wide gross-exposure cap blocks additional entries.',
  stopLossNetPnlUsd: STOP_LOSS_NET_PNL_USD,
  takeProfitNetPnlUsd: TAKE_PROFIT_NET_PNL_USD,
  exitPnlBasis: 'net after fees/funding',
  exitRule: 'Per position, on estimated net P&L after fees/funding (entry fees, estimated exit fees, accrued funding) at the executable order-book close price: stop-loss at -$2.50 or lower, take-profit at +$5.00 or higher. These are trigger thresholds, not guaranteed fills. The 10% portfolio drawdown and cross-margin safety guards remain unchanged.',
  warning: 'This is an interpretable heuristic, not a trained or proven profitable model. Binance spot candles are signal proxies; Perps marks, books, execution simulation, and funding remain Polymarket data. Pairs without a Binance USDT spot market need live mark warm-up.',
});

function initialState(now = Date.now()) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'starting',
    statusMessage: 'Loading active Polymarket perpetual markets.',
    halted: false,
    haltedReason: null,
    account: {
      startingCapital: STRATEGY.startingCapital,
      cash: STRATEGY.startingCapital,
      realizedPnl: 0,
      fees: 0,
      fundingPnl: 0,
      peakEquity: STRATEGY.startingCapital,
      maxDrawdown: 0,
    },
    universe: [],
    tickers: {},
    candles: {},
    currentCandles: {},
    signalSourcesByInstrument: {},
    pendingClosedCandles: [],
    lastEvaluatedCandleByInstrument: {},
    signals: [],
    positions: [],
    trades: [],
    events: [],
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital }],
    counters: { opened: 0, closed: 0, blocked: 0, skippedUnsupported: 0 },
    feed: {
      status: 'WAITING',
      lastTickerAt: null,
      tickerAgeMs: null,
      error: null,
      lastUniverseAt: null,
      marketCount: 0,
      eligibleCount: 0,
      staleCount: 0,
    },
    binance: {
      status: 'WAITING',
      historyStatus: 'WAITING',
      error: null,
      mappedPairCount: 0,
      symbolCount: 0,
      preparedAt: null,
    },
    fees: {
      schedules: [],
      estimates: {},
      source: 'Polymarket Perps public fee endpoint; tier-zero estimate where category is absent.',
      updatedAt: null,
    },
    persistence: { enabled: false, error: null, lastSavedAt: null },
    lastSignalByInstrument: {},
    lastFundingByInstrument: {},
    lastEquitySampleAt: now,
    nextInstrumentRefreshAt: 0,
  };
}

function safeNumber(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function instrumentLeverageAt(instrument, notional) {
  const tiers = Array.isArray(instrument?.risk_tiers)
    ? [...instrument.risk_tiers].sort((a, b) => Number(a.lower_bound) - Number(b.lower_bound))
    : [];
  let leverage = Number(instrument?.max_leverage) || 0;
  for (const tier of tiers) {
    if (Number(notional) + EPSILON >= Number(tier.lower_bound || 0)) {
      leverage = Number(tier.max_leverage) || leverage;
    }
  }
  return leverage;
}

function normalizeInstrument(row) {
  return {
    id: Number(row.instrument_id),
    symbol: String(row.symbol || ''),
    baseAsset: String(row.base_asset || String(row.symbol || '').split('-')[0] || ''),
    category: String(row.category || 'unknown'),
    instrumentType: String(row.instrument_type || ''),
    closeOnly: Boolean(row.close_only),
    postOnly: Boolean(row.post_only),
    isolatedOnly: Boolean(row.isolated_only),
    minNotional: Number(row.min_notional),
    maxMarketNotional: Number(row.max_market_notional),
    maxLeverage: Number(row.max_leverage),
    riskTiers: Array.isArray(row.risk_tiers) ? row.risk_tiers : [],
    quantityDecimals: Number(row.quantity_decimals),
    priceDecimals: Number(row.price_decimals),
    fundingInterval: row.funding_interval || '1h',
    fundingMultiplier: Number(row.funding_multiplier) || 1,
    liquidationFee: Number(row.liquidation_fee) || 0,
    feeOverride: row.fee_override || null,
  };
}

function isCrossTradable(instrument) {
  if (instrument.instrumentType !== 'perpetual') return 'Not a perpetual contract.';
  if (instrument.closeOnly) return 'Contract is close-only.';
  if (instrument.postOnly) return 'Contract is post-only; this paper strategy uses marketable orders.';
  if (instrument.isolatedOnly) return 'Contract requires isolated margin, not cross margin.';
  if (!(instrument.minNotional > 0) || !(instrument.maxMarketNotional >= 100)
    || !Number.isInteger(instrument.quantityDecimals)
    || !Number.isInteger(instrument.priceDecimals)) return 'Contract metadata is incomplete.';
  if (instrumentLeverageAt({ max_leverage: instrument.maxLeverage, risk_tiers: instrument.riskTiers }, 100)
    < STRATEGY.leverage) return 'This contract does not support 10× at the planned notional.';
  return null;
}

function normalizeTicker(ticker, now) {
  const mark = safeNumber(ticker?.mark_price);
  const at = safeNumber(ticker?.timestamp);
  const openInterest = safeNumber(ticker?.open_interest);
  if (!(mark > 0) || !(at > 0) || at > now + 2000 || now - at > MAX_TICK_AGE_MS) return null;
  return {
    instrumentId: Number(ticker.instrument_id),
    symbol: String(ticker.symbol || ''),
    mark,
    indexPrice: safeNumber(ticker.index_price),
    lastPrice: safeNumber(ticker.last_price),
    midPrice: safeNumber(ticker.mid_price),
    openInterest,
    longCount: safeNumber(ticker.long_count),
    shortCount: safeNumber(ticker.short_count),
    fundingRate: safeNumber(ticker.funding_rate, 0),
    nextFundingAt: safeNumber(ticker.next_funding),
    at,
    receivedAt: now,
    stale: false,
  };
}

function freshBook(raw, instrument, now) {
  const book = normalizeBook(raw, instrument.id, now);
  if (!book.bids.length || !book.asks.length) throw new Error('Order book has no two-sided depth.');
  return book;
}

function sweepBook(levels, { side, notional = null, quantity = null, decimals = 8 }) {
  if (!['BUY', 'SELL'].includes(side)) throw new Error('Invalid paper order side.');
  const sorted = [...(levels || [])].filter((level) => Number(level.price) > 0
    && Number(level.quantity) > 0).sort((a, b) => side === 'BUY'
    ? Number(a.price) - Number(b.price) : Number(b.price) - Number(a.price));
  if (!sorted.length) return { fills: [], quantity: 0, notional: 0, averagePrice: null, complete: false };
  const bestPrice = Number(sorted[0].price);
  const capPrice = bestPrice * (side === 'BUY'
    ? 1 + MAX_SLIPPAGE_BPS / 10_000
    : 1 - MAX_SLIPPAGE_BPS / 10_000);
  let remainingNotional = notional == null ? Infinity : Math.max(0, Number(notional));
  let remainingQuantity = quantity == null ? Infinity : Math.max(0, Number(quantity));
  let filledQuantity = 0;
  let filledNotional = 0;
  const fills = [];
  for (const level of sorted) {
    const price = Number(level.price);
    if (side === 'BUY' ? price > capPrice : price < capPrice) break;
    const wanted = Math.min(Number(level.quantity), remainingQuantity, remainingNotional / price);
    const filled = roundDown(wanted, decimals);
    if (!(filled > 0)) continue;
    const value = filled * price;
    fills.push({ price, quantity: filled, notional: value });
    filledQuantity += filled;
    filledNotional += value;
    remainingQuantity -= filled;
    remainingNotional -= value;
    if (remainingNotional <= EPSILON || remainingQuantity <= EPSILON) break;
  }
  const quantityComplete = quantity == null
    || remainingQuantity < 10 ** -Math.max(0, decimals) / 2;
  const notionalComplete = notional == null
    || remainingNotional < Math.max(1e-6, bestPrice * 10 ** -Math.max(0, decimals) / 2);
  return {
    fills,
    quantity: roundDown(filledQuantity, decimals),
    notional: filledNotional,
    averagePrice: filledQuantity > 0 ? filledNotional / filledQuantity : null,
    complete: quantityComplete && notionalComplete,
    remainingNotional: Number.isFinite(remainingNotional) ? Math.max(0, remainingNotional) : null,
    remainingQuantity: Number.isFinite(remainingQuantity) ? Math.max(0, remainingQuantity) : null,
    slippageCapPrice: capPrice,
  };
}

function directionSign(direction) {
  return direction === 'LONG' ? 1 : -1;
}

class PerpsExhaustionBot {
  constructor({ api, store, binanceFeed = null, clock = Date.now, pollIntervalMs = 2000, resetId = null } = {}) {
    if (!api) throw new Error('Polymarket Perps public API is required.');
    this.api = api;
    this.store = store || null;
    this.resetId = String(resetId || '').trim() || null;
    this.binanceFeed = binanceFeed;
    this.clock = clock;
    this.pollIntervalMs = Math.max(1000, Number(pollIntervalMs) || 2000);
    this.state = initialState(this.clock());
    this.instrumentById = new Map();
    this.instrumentBySymbol = new Map();
    this.running = false;
    this.busy = false;
    this.timer = null;
    this.saveChain = Promise.resolve();
    this.nextBinancePrepareAt = 0;
    this.exitBookCheckedAt = new Map();
    this.exitBooksPausedUntil = 0;
  }

  async initialize() {
    const saved = await this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
        || !Array.isArray(saved.universe) || !Array.isArray(saved.positions)
        || !Array.isArray(saved.trades) || !saved.account
        || !Number.isFinite(Number(saved.account.cash))) {
        throw new Error('The perps exhaustion ledger is invalid or belongs to another strategy; it was not overwritten.');
      }
      this.state = saved;
      this.state.persistence ||= { enabled: true, error: null, lastSavedAt: null };
      this.state.feed ||= initialState(this.clock()).feed;
      this.state.candles ||= {};
      this.state.currentCandles ||= {};
      this.state.signalSourcesByInstrument ||= {};
      this.state.pendingClosedCandles ||= [];
      this.state.lastEvaluatedCandleByInstrument ||= {};
      this.state.tickers ||= {};
      this.state.lastSignalByInstrument ||= {};
      this.state.lastFundingByInstrument ||= {};
      this.state.events ||= [];
      this.state.signals ||= [];
      this.state.trades ||= [];
      this.state.positions ||= [];
      this.state.equityCurve ||= [];
      this.state.counters ||= { opened: 0, closed: 0, blocked: 0, skippedUnsupported: 0 };
      this.state.fees ||= { schedules: [], estimates: {}, updatedAt: null };
      this.state.binance ||= initialState(this.clock()).binance;
      this.state.status = 'starting';
      this.state.statusMessage = 'Restored paper positions and 15-minute candle history; reconnecting to Perps data.';
    }
    this.applyOneTimeReset();
    this.state.persistence.enabled = Boolean(this.store);
    // A failed write rejects here, so nothing is scanned or managed.
    await this.persist();
    return this;
  }

  // Runs only from initialize(), after the saved ledger passed validation and
  // before the first scan. Replaces this ledger once per request ID.
  applyOneTimeReset() {
    const applied = this.state.historyReset?.appliedRequestIds || [];
    if (!this.resetId || applied.includes(this.resetId)) return false;
    if (!this.store?.save) throw new Error('A paper-ledger reset requires a persistent store.');
    const at = this.clock();
    this.state = initialState(at);
    this.state.historyReset = {
      requestId: this.resetId,
      at,
      appliedRequestIds: [...applied, this.resetId],
    };
    console.log(`[paper-state] one-time reset ${this.resetId}: perps paper ledger replaced with a fresh $${STRATEGY.startingCapital} account.`);
    return true;
  }

  log(type, message, data = null) {
    const previous = this.state.events[0];
    if (previous?.type === type && previous.message === message) return;
    this.state.events.unshift({ at: this.clock(), type, message, ...(data ? { data } : {}) });
    this.state.events = this.state.events.slice(0, MAX_EVENTS);
  }

  feeRate(instrument, now = this.clock()) {
    const override = instrument.feeOverride;
    if (override && now >= Number(override.start_time || 0)
      && (override.end_time == null || now < Number(override.end_time))) {
      const row = override.tiers?.[0] || override;
      const rate = Number(row.taker_fee_rate);
      if (!Number.isFinite(rate)) throw new Error(`Invalid active fee override for ${instrument.symbol}.`);
      return { rate, source: 'instrument fee override', status: 'LIVE' };
    }
    const schedule = this.state.fees.schedules.find((row) =>
      row.instrument_type === 'perpetual' && row.category === instrument.category);
    if (schedule) {
      const tier = (schedule.tiers || []).find((row) => Number(row.min_volume_30d) === 0) || schedule;
      const rate = Number(tier.taker_fee_rate);
      if (Number.isFinite(rate)) return { rate, source: 'public fee schedule, tier zero', status: 'LIVE' };
    }
    if (['crypto', 'index', 'commodity', 'equity'].includes(instrument.category)) {
      this.state.fees.estimates[instrument.category] =
        'Estimated tier-zero taker fee 0.05%; category is absent from the live fee response.';
      return { rate: 0.0005, source: 'estimated published standard tier-zero fee', status: 'ESTIMATED' };
    }
    throw new Error(`No verified or supported fee estimate exists for ${instrument.symbol}.`);
  }

  async refreshUniverse() {
    const now = this.clock();
    const [rows, feeResponse] = await Promise.all([this.api.instruments(), this.api.fees()]);
    if (!Array.isArray(rows)) throw new Error('Perps instrument list is not an array.');
    const normalized = rows
      .filter((row) => row?.instrument_type === 'perpetual')
      .map(normalizeInstrument)
      .map((instrument) => ({ ...instrument, unsupportedReason: isCrossTradable(instrument) }));
    this.instrumentById = new Map(normalized.map((row) => [String(row.id), row]));
    this.instrumentBySymbol = new Map(normalized.map((row) => [row.symbol, row]));
    this.state.universe = normalized.map((instrument) => ({
      ...instrument,
      eligible: !instrument.unsupportedReason,
      unsupportedReason: instrument.unsupportedReason,
      liveStatus: 'WAITING_FOR_TICKER',
    }));
    this.state.counters.skippedUnsupported = normalized.filter((row) => row.unsupportedReason).length;
    this.state.fees.schedules = Array.isArray(feeResponse?.fee_schedule) ? feeResponse.fee_schedule : [];
    this.state.fees.updatedAt = now;
    this.state.feed.lastUniverseAt = now;
    this.state.feed.marketCount = normalized.length;
    this.state.feed.eligibleCount = normalized.filter((row) => !row.unsupportedReason).length;
    this.state.nextInstrumentRefreshAt = now + 30 * 60_000;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const run = async () => {
      if (!this.running) return;
      try {
        await this.update();
      } catch (error) {
        this.state.feed.error = error?.message || String(error);
        this.state.feed.status = 'WARNING';
        this.state.status = 'running_with_warnings';
        this.state.statusMessage = this.state.feed.error;
        this.log('FEED_ERROR', this.state.feed.error);
        await this.persist();
      }
      if (this.running) {
        this.timer = setTimeout(run, this.pollIntervalMs);
        this.timer.unref?.();
      }
    };
    run();
  }

  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.binanceFeed?.stop?.();
    await this.persist();
  }

  async update(now = this.clock()) {
    if (this.busy) return this.snapshot(now);
    this.busy = true;
    try {
      if (!this.instrumentById.size || now >= this.state.nextInstrumentRefreshAt) {
        await this.refreshUniverse();
      }
      if (this.binanceFeed && now >= this.nextBinancePrepareAt) {
        await this.prepareSignalSources(now);
      }
      const rawTickers = await this.api.tickers();
      if (!Array.isArray(rawTickers)) throw new Error('Perps ticker response is not an array.');
      const tickerById = new Map();
      for (const raw of rawTickers) {
        const ticker = normalizeTicker(raw, now);
        if (!ticker) continue;
        tickerById.set(String(ticker.instrumentId), ticker);
      }
      const closedBars = [];
      for (const instrument of this.state.universe) {
        if (!instrument.eligible) continue;
        const ticker = tickerById.get(String(instrument.id));
        if (!ticker) {
          instrument.liveStatus = 'STALE_OR_MISSING';
          if (this.state.tickers[String(instrument.id)]) {
            this.state.tickers[String(instrument.id)].stale = true;
          }
          continue;
        }
        instrument.liveStatus = 'LIVE';
        const previousTicker = this.state.tickers[String(instrument.id)];
        this.state.tickers[String(instrument.id)] = ticker;
        const source = this.state.signalSourcesByInstrument[String(instrument.id)];
        const closed = !source || source.type === 'POLYMARKET_MARK'
          ? this.ingestTicker(instrument, ticker, previousTicker) : null;
        if (closed) closedBars.push({ instrument, candle: closed });
      }
      closedBars.push(...this.consumePendingClosedCandles(now));
      this.state.feed.staleCount = this.state.universe.filter((row) =>
        row.eligible && row.liveStatus !== 'LIVE').length;
      const newestTickerAt = Math.max(0, ...[...tickerById.values()].map((row) => row.at));
      this.state.feed.lastTickerAt = newestTickerAt || null;
      this.state.feed.tickerAgeMs = newestTickerAt ? Math.max(0, now - newestTickerAt) : null;
      this.state.feed.status = newestTickerAt && now - newestTickerAt <= MAX_TICK_AGE_MS
        ? 'CONNECTED' : 'STALE';
      this.state.feed.error = null;

      await this.accrueFunding(now);
      await this.managePositions(now);
      const candidates = this.buildCandidates(closedBars);
      for (const candidate of candidates) {
        if (this.state.halted) break;
        await this.openPosition(candidate, now);
      }
      this.updateAccount(now);
      this.state.updatedAt = now;
      this.state.status = this.state.halted ? 'halted'
        : this.state.feed.staleCount > 0 ? 'running_with_warnings' : 'running';
      this.state.statusMessage = this.statusMessage();
      this.sampleEquity(now);
      await this.persist();
      return this.snapshot(now);
    } finally {
      this.busy = false;
    }
  }

  ingestTicker(instrument, ticker, previousTicker) {
    const key = String(instrument.id);
    const bucketStart = Math.floor(ticker.at / MODEL.timeframeMs) * MODEL.timeframeMs;
    let current = this.state.currentCandles[key];
    if (!current || current.start !== bucketStart) {
      let closed = null;
      if (current) {
        const coverageMs = Math.max(0, Number(current.lastAt) - Number(current.firstAt));
        const complete = current.start + 15_000 >= current.firstAt
          && current.lastAt >= current.end - MAX_TICK_AGE_MS
          && current.start + MODEL.timeframeMs <= ticker.at
          && coverageMs >= MODEL.timeframeMs * 0.8 && current.samples >= 30;
        if (complete) {
          closed = { ...current, end: current.start + MODEL.timeframeMs, complete: true };
          const candles = this.state.candles[key] || [];
          const prior = candles.at(-1);
          if (prior && prior.end !== closed.start) {
            this.state.candles[key] = [];
            this.log('CANDLE_GAP', `${instrument.symbol}: skipped candle data reset model warm-up.`);
          }
          this.state.candles[key] = [...(this.state.candles[key] || []), closed]
            .slice(-MAX_CANDLES_PER_MARKET);
        } else {
          this.state.candles[key] = [];
          this.log('INCOMPLETE_CANDLE', `${instrument.symbol}: 15-minute mark candle did not meet coverage checks.`);
        }
      }
      current = {
        start: bucketStart,
        end: bucketStart + MODEL.timeframeMs,
        open: ticker.mark,
        high: ticker.mark,
        low: ticker.mark,
        close: ticker.mark,
        firstAt: ticker.at,
        lastAt: ticker.at,
        samples: 1,
        openInterestOpen: ticker.openInterest,
        openInterestClose: ticker.openInterest,
        fundingRateClose: ticker.fundingRate,
      };
      this.state.currentCandles[key] = current;
      if (closed) return closed;
      return null;
    }
    if (ticker.at <= current.lastAt) return null;
    current.high = Math.max(current.high, ticker.mark);
    current.low = Math.min(current.low, ticker.mark);
    current.close = ticker.mark;
    current.lastAt = ticker.at;
    current.samples += 1;
    current.openInterestClose = ticker.openInterest;
    current.fundingRateClose = ticker.fundingRate;
    return null;
  }

  async prepareSignalSources(now = this.clock()) {
    this.nextBinancePrepareAt = now + 30 * 60_000;
    try {
      const result = await this.binanceFeed.prepare(this.state.universe);
      if (result?.busy) return;
      for (const instrument of this.state.universe) {
        if (!instrument.eligible) continue;
        const key = String(instrument.id);
        const mapping = result.mappings?.get(key);
        if (!mapping) continue;
        const previous = this.state.signalSourcesByInstrument[key];
        const switchedSource = previous
          ? previous.type !== mapping.type || previous.binanceSymbol !== mapping.binanceSymbol
          : mapping.type === 'BINANCE_SPOT_15M';
        if (switchedSource) {
          this.state.candles[key] = [];
          delete this.state.currentCandles[key];
          delete this.state.lastEvaluatedCandleByInstrument[key];
        }
        this.state.signalSourcesByInstrument[key] = mapping;
        const history = result.candlesByInstrument?.get(key) || [];
        if (mapping.type === 'BINANCE_SPOT_15M' && history.length) {
          const merged = new Map((this.state.candles[key] || []).map((candle) => [candle.start, candle]));
          for (const candle of history) merged.set(candle.start, candle);
          this.state.candles[key] = [...merged.values()]
            .sort((a, b) => a.start - b.start).slice(-MAX_CANDLES_PER_MARKET);
          delete this.state.currentCandles[key];
        }
        if (mapping.type === 'BINANCE_SPOT_15M') {
          const latest = this.state.candles[key]?.at(-1);
          if (latest && now - latest.end < MODEL.timeframeMs
            && this.state.lastEvaluatedCandleByInstrument[key] !== latest.start) {
            this.queueClosedCandle(instrument.id, latest);
          }
        }
      }
      const symbols = result.symbols || [];
      this.binanceFeed.start({
        symbols,
        onClosedCandle: (event) => this.ingestBinanceCandle(event),
      });
      this.state.binance = {
        ...this.state.binance,
        status: this.binanceFeed.snapshot().status,
        historyStatus: result.historyStatus,
        error: result.error,
        mappedPairCount: result.mappedPairCount,
        symbolCount: symbols.length,
        preparedAt: now,
      };
      this.log('SIGNAL_DATA_SOURCES_READY',
        `Loaded Binance 15-minute history for ${result.mappedPairCount} eligible Perps pairs; remaining pairs use live Perps marks.`);
    } catch (error) {
      this.nextBinancePrepareAt = now + 60_000;
      this.state.binance = {
        ...(this.state.binance || {}),
        status: 'MAPPING_ERROR',
        error: error?.message || String(error),
        preparedAt: now,
      };
      for (const instrument of this.state.universe) {
        if (!instrument.eligible) continue;
        const key = String(instrument.id);
        const known = this.state.signalSourcesByInstrument[key];
        if (known) {
          known.status = 'BINANCE_MAPPING_ERROR';
          known.reason = `Keeping the previously verified signal source; Binance mapping refresh failed. ${this.state.binance.error}`;
        } else {
          this.state.signalSourcesByInstrument[key] = {
            type: 'SOURCE_PENDING',
            status: 'BINANCE_MAPPING_ERROR',
            baseAsset: instrument.baseAsset,
            binanceSymbol: null,
            reason: `Waiting for Binance mapping before selecting a signal-price source. ${this.state.binance.error}`,
          };
        }
      }
      this.log('BINANCE_MAPPING_WARNING',
        `Binance symbol lookup failed; unconfirmed pairs are blocked until mapping recovers. ${this.state.binance.error}`);
    }
  }

  queueClosedCandle(instrumentId, candle) {
    const key = `${instrumentId}:${candle.start}`;
    if (this.state.pendingClosedCandles.some((item) => item.key === key)) return;
    this.state.pendingClosedCandles.push({
      key,
      instrumentId: Number(instrumentId),
      candle,
      source: candle.source || 'BINANCE_SPOT_15M',
    });
    this.state.pendingClosedCandles = this.state.pendingClosedCandles.slice(-200);
  }

  ingestBinanceCandle({ symbol, candle }) {
    if (!candle?.complete) return;
    const matching = this.state.universe.filter((instrument) => instrument.eligible
      && this.state.signalSourcesByInstrument[String(instrument.id)]?.binanceSymbol === symbol);
    for (const instrument of matching) {
      const key = String(instrument.id);
      const candles = this.state.candles[key] || [];
      const existing = candles.find((item) => item.start === candle.start);
      if (existing) continue;
      const next = [...candles, candle].sort((a, b) => a.start - b.start)
        .slice(-MAX_CANDLES_PER_MARKET);
      this.state.candles[key] = next;
      const hasGap = next.some((item, index) =>
        index > 0 && Number(next[index - 1].end) !== Number(item.start));
      if (hasGap) {
        this.state.signalSourcesByInstrument[key].status = 'CANDLE_GAP';
        this.log('BINANCE_CANDLE_GAP', `${instrument.symbol}: Binance candle gap detected; waiting for REST history reconciliation.`);
      } else if (this.state.signalSourcesByInstrument[key].status === 'CANDLE_GAP') {
        this.state.signalSourcesByInstrument[key].status = 'READY';
      }
      const latest = next.at(-1);
      if (!hasGap && latest && this.clock() - latest.end < MODEL.timeframeMs
        && this.state.lastEvaluatedCandleByInstrument[key] !== latest.start) {
        this.queueClosedCandle(instrument.id, latest);
      }
    }
  }

  consumePendingClosedCandles(now = this.clock()) {
    const pending = this.state.pendingClosedCandles || [];
    this.state.pendingClosedCandles = [];
    const byId = new Map(this.state.universe.map((instrument) => [Number(instrument.id), instrument]));
    const results = [];
    for (const item of pending) {
      const instrument = byId.get(Number(item.instrumentId));
      const end = Number(item.candle?.end);
      if (!instrument?.eligible || !Number.isFinite(end) || end > now
        || now - end > MODEL.timeframeMs) continue;
      results.push({ instrument, candle: item.candle });
    }
    return results;
  }

  buildCandidates(closedBars) {
    const candidates = [];
    for (const { instrument, candle } of closedBars) {
      const key = String(instrument.id);
      const candles = this.state.candles[key] || [];
      const source = this.state.signalSourcesByInstrument[key]?.type || 'POLYMARKET_MARK';
      if (source === 'SOURCE_PENDING') continue;
      if (this.state.lastEvaluatedCandleByInstrument[key] === candle.start) continue;
      if (candles.length > 1 && candles.some((item, index) =>
        index > 0 && Number(candles[index - 1].end) !== Number(item.start))) {
        this.state.signalSourcesByInstrument[key] ||= { type: 'POLYMARKET_MARK' };
        this.state.signalSourcesByInstrument[key].status = 'CANDLE_GAP';
        this.log('CANDLE_GAP_BLOCK', `${instrument.symbol}: model is waiting for contiguous 15-minute candles.`);
        continue;
      }
      this.state.lastEvaluatedCandleByInstrument[key] = candle.start;
      const previousIndex = Math.max(0, candles.length - 4);
      const olderOi = safeNumber(candles[previousIndex]?.openInterestOpen);
      const newestOi = safeNumber(candles.at(-1)?.openInterestClose);
      const oiChangePct = olderOi > 0 && newestOi != null
        ? (newestOi / olderOi - 1) * 100 : null;
      const ticker = this.state.tickers[key];
      const model = evaluateExhaustion(candles, {
        openInterestChangePct: source === 'BINANCE_SPOT_15M' ? null : oiChangePct,
        fundingRate: source === 'BINANCE_SPOT_15M'
          ? safeNumber(ticker?.fundingRate) : safeNumber(candles.at(-1)?.fundingRateClose),
      });
      const signal = {
        id: `signal-${instrument.id}-${candle.start}`,
        instrumentId: instrument.id,
        symbol: instrument.symbol,
        candleStart: candle.start,
        at: this.clock(),
        score: Number(model.score) || 0,
        longScore: Number(model.longScore) || 0,
        shortScore: Number(model.shortScore) || 0,
        direction: model.signal,
        status: model.status,
        reason: model.reason,
        model,
      };
      this.state.signals.unshift(signal);
      this.state.signals = this.state.signals.slice(0, 1000);
      if (signal.direction) candidates.push({ instrument, signal, model, ticker });
    }
    return candidates.sort((a, b) => b.signal.score - a.signal.score);
  }

  account() {
    const open = this.state.positions.filter((position) => position.status === 'OPEN'
      && Number(position.quantity) > EPSILON);
    let floatingPnl = 0;
    let openNotional = 0;
    let initialMargin = 0;
    let maintenanceMargin = 0;
    let unmarkedPositions = 0;
    for (const position of open) {
      const ticker = this.state.tickers[String(position.instrumentId)];
      const mark = ticker && !ticker.stale ? Number(ticker.mark) : null;
      if (!(mark > 0)) {
        unmarkedPositions += 1;
        continue;
      }
      const notional = position.quantity * mark;
      floatingPnl += directionSign(position.direction) * position.quantity * (mark - position.entryPrice);
      openNotional += notional;
      initialMargin += notional / STRATEGY.leverage;
      const instrument = this.instrumentById.get(String(position.instrumentId));
      const maxLeverage = instrument
        ? Math.max(1, instrumentLeverageAt({
          max_leverage: instrument.maxLeverage,
          risk_tiers: instrument.riskTiers,
        }, notional))
        : STRATEGY.leverage;
      maintenanceMargin += notional * 0.5 / maxLeverage;
    }
    const equity = unmarkedPositions === 0
      ? Number(this.state.account.cash) + floatingPnl : null;
    const grossLeverage = equity > 0 ? openNotional / equity : null;
    return {
      startingCapital: this.state.account.startingCapital,
      cash: this.state.account.cash,
      realizedPnl: this.state.account.realizedPnl,
      fees: this.state.account.fees,
      fundingPnl: this.state.account.fundingPnl,
      netRealizedPnl: this.state.account.realizedPnl - this.state.account.fees
        + this.state.account.fundingPnl,
      floatingPnl: unmarkedPositions === 0 ? floatingPnl : null,
      equity,
      equityKnown: unmarkedPositions === 0,
      peakEquity: this.state.account.peakEquity,
      maxDrawdown: this.state.account.maxDrawdown,
      drawdownPercent: this.state.account.peakEquity > 0
        ? Math.max(0, (this.state.account.peakEquity - (equity ?? this.state.account.cash))
          / this.state.account.peakEquity) : null,
      openPositions: open.length,
      openNotional: unmarkedPositions === 0 ? openNotional : null,
      grossLeverage,
      initialMargin: unmarkedPositions === 0 ? initialMargin : null,
      maintenanceMargin: unmarkedPositions === 0 ? maintenanceMargin : null,
      freeMargin: equity != null ? equity - initialMargin : null,
      availableGrossNotional: equity != null
        ? Math.max(0, equity * MAX_GROSS_LEVERAGE - openNotional) : null,
      unmarkedPositions,
      totalTrades: this.state.trades.length,
      wins: this.state.positions.filter((position) => position.status === 'CLOSED'
        && Number(position.netPnl) > EPSILON).length,
      losses: this.state.positions.filter((position) => position.status === 'CLOSED'
        && Number(position.netPnl) < -EPSILON).length,
    };
  }

  async openPosition(candidate, now) {
    const { instrument, signal, model, ticker } = candidate;
    const key = String(instrument.id);
    if (this.state.lastSignalByInstrument[key] === signal.candleStart) return;
    this.state.lastSignalByInstrument[key] = signal.candleStart;
    const existing = this.state.positions.find((position) => position.instrumentId === instrument.id
      && position.status === 'OPEN' && position.quantity > EPSILON);
    if (existing) {
      this.blockSignal(signal, 'A position is already open for this pair.');
      return;
    }
    if (!ticker || now - ticker.at > MAX_TICK_AGE_MS) {
      this.blockSignal(signal, 'The mark is stale; entry blocked.');
      return;
    }
    if (!model?.atr || !(model.atr > 0)) {
      this.blockSignal(signal, 'ATR was unavailable for volatility-based risk sizing.');
      return;
    }
    const account = this.account();
    const equityForSizing = Math.max(0, Number(this.state.account.cash) || 0);
    const marginBudget = equityForSizing * STRATEGY.marginPerPairPercent;
    const requestedNotional = Math.min(
      marginBudget * STRATEGY.leverage,
      Number(instrument.maxMarketNotional) || marginBudget * STRATEGY.leverage,
    );
    const maxLeverage = instrumentLeverageAt({
      max_leverage: instrument.maxLeverage,
      risk_tiers: instrument.riskTiers,
    }, requestedNotional);
    const grossRoom = account.equity == null ? 0
      : Math.max(0, account.equity * MAX_GROSS_LEVERAGE - (account.openNotional || 0));
    if (!(marginBudget > 0) || requestedNotional + EPSILON < instrument.minNotional
      || maxLeverage < STRATEGY.leverage
      || requestedNotional > grossRoom + EPSILON
      || (account.freeMargin != null && account.freeMargin + EPSILON < marginBudget)) {
      this.blockSignal(signal, `Risk guard blocked entry: 1% margin budget $${marginBudget.toFixed(2)}, 10× notional $${requestedNotional.toFixed(2)}, available gross room $${grossRoom.toFixed(2)}.`);
      return;
    }
    let fee;
    try {
      fee = this.feeRate(instrument, now);
    } catch (error) {
      this.blockSignal(signal, error.message);
      return;
    }
    if (account.freeMargin != null
      && account.freeMargin + EPSILON < marginBudget + requestedNotional * Math.max(0, fee.rate)) {
      this.blockSignal(signal, 'Insufficient cross-margin free balance for the 1% margin allocation and estimated entry fee.');
      return;
    }
    let book;
    try {
      book = freshBook(await this.api.book(instrument.id, 100), instrument, this.clock());
    } catch (error) {
      this.blockSignal(signal, `Fresh entry book unavailable: ${error.message}`);
      return;
    }
    const orderSide = signal.direction === 'LONG' ? 'BUY' : 'SELL';
    const fill = sweepBook(book[orderSide === 'BUY' ? 'asks' : 'bids'], {
      side: orderSide,
      notional: requestedNotional,
      decimals: instrument.quantityDecimals,
    });
    if (!(fill.quantity > 0) || !(fill.notional >= instrument.minNotional)) {
      this.blockSignal(signal, 'Visible order-book depth could not fill the exchange minimum notional.');
      return;
    }
    const entryFee = fill.notional * fee.rate;
    const actualMargin = fill.notional / STRATEGY.leverage;
    if (actualMargin > marginBudget + EPSILON
      || (account.freeMargin != null && actualMargin + entryFee > account.freeMargin + EPSILON)
      || fill.notional > grossRoom + EPSILON) {
      this.blockSignal(signal, 'The actual sweep exceeded the pair margin or portfolio exposure budget.');
      return;
    }
    const position = {
      id: `position-${instrument.id}-${signal.candleStart}`,
      strategyId: STRATEGY.id,
      instrumentId: instrument.id,
      symbol: instrument.symbol,
      category: instrument.category,
      direction: signal.direction,
      status: 'OPEN',
      quantity: fill.quantity,
      entryPrice: fill.averagePrice,
      entryNotional: fill.notional,
      entryFees: entryFee,
      exitFees: 0,
      fundingPnl: 0,
      realizedPnl: 0,
      netPnl: null,
      marginAtEntry: actualMargin,
      leverage: STRATEGY.leverage,
      openedAt: this.clock(),
      closedAt: null,
      lastMark: ticker.mark,
      lastMarkAt: ticker.at,
      bestFavorableMark: fill.averagePrice,
      worstAdverseMark: fill.averagePrice,
      atrAtEntry: model.atr,
      exitReason: null,
      lastFundingAt: ticker.nextFundingAt,
      feeRate: fee.rate,
      feeSource: fee.source,
      signalId: signal.id,
      signalScore: signal.score,
      signalReason: signal.reason,
      fills: fill.fills,
      orderBookAt: book.timestamp,
      slippageCapPrice: fill.slippageCapPrice,
      partialEntry: !fill.complete,
      exitAttempts: 0,
    };
    this.state.positions.unshift(position);
    this.state.positions = this.state.positions.slice(0, MAX_TRADES);
    this.state.account.cash -= entryFee;
    this.state.account.fees += entryFee;
    this.state.trades.unshift({
      id: `trade-${this.state.counters.opened + 1}-open`,
      positionId: position.id,
      at: position.openedAt,
      symbol: position.symbol,
      direction: position.direction,
      action: 'OPEN',
      quantity: fill.quantity,
      notional: fill.notional,
      averagePrice: fill.averagePrice,
      fee: entryFee,
      feeSource: fee.source,
      fillStatus: fill.complete ? 'FULL' : 'PARTIAL',
      slippageCapPrice: fill.slippageCapPrice,
      signalScore: signal.score,
      signalId: signal.id,
    });
    this.state.trades = this.state.trades.slice(0, MAX_TRADES);
    this.state.counters.opened += 1;
    signal.status = fill.complete ? 'ENTERED' : 'PARTIALLY_ENTERED';
    signal.positionId = position.id;
    signal.execution = {
      quantity: fill.quantity,
      notional: fill.notional,
      averagePrice: fill.averagePrice,
      fee: entryFee,
      feeStatus: fee.status,
      fillStatus: fill.complete ? 'FULL' : 'PARTIAL',
    };
    this.log('POSITION_OPENED', `${position.symbol} ${position.direction}: $${fill.notional.toFixed(2)} notional at ${STRATEGY.leverage}×; model score ${signal.score}/100.`, {
      positionId: position.id,
    });
  }

  blockSignal(signal, reason) {
    signal.status = 'BLOCKED';
    signal.blockReason = reason;
    this.state.counters.blocked += 1;
    this.log('SIGNAL_BLOCKED', `${signal.symbol}: ${reason}`);
  }

  async accrueFunding(now) {
    for (const position of this.state.positions.filter((item) => item.status === 'OPEN')) {
      const ticker = this.state.tickers[String(position.instrumentId)];
      if (!ticker || !(ticker.mark > 0) || !(ticker.nextFundingAt > 0)) continue;
      const instrument = this.instrumentById.get(String(position.instrumentId));
      const multiplier = Number(instrument?.fundingMultiplier) || 1;
      const interval = String(instrument?.fundingInterval || '1h').toLowerCase() === '1h'
        ? FUNDING_INTERVAL_MS : FUNDING_INTERVAL_MS;
      let dueAt = Number(position.lastFundingAt);
      if (!(dueAt > 0)) {
        position.lastFundingAt = ticker.nextFundingAt;
        continue;
      }
      let charged = 0;
      while (dueAt <= now && dueAt < ticker.nextFundingAt && charged < 24) {
        const payment = -directionSign(position.direction) * position.quantity * ticker.mark
          * Number(ticker.fundingRate || 0) * multiplier;
        position.fundingPnl += payment;
        this.state.account.cash += payment;
        this.state.account.fundingPnl += payment;
        dueAt += interval;
        charged += 1;
      }
      if (dueAt !== Number(position.lastFundingAt)) {
        position.lastFundingAt = dueAt;
        this.log('FUNDING_ESTIMATE', `${position.symbol}: estimated ${charged} funding settlement(s), net ${position.fundingPnl >= 0 ? '+' : ''}$${position.fundingPnl.toFixed(4)}.`);
      }
    }
  }

  async fetchExitBook(position) {
    const instrument = this.instrumentById.get(String(position.instrumentId));
    if (!instrument || this.clock() < this.exitBooksPausedUntil) return null;
    try {
      const raw = await this.api.book(instrument.id, EXIT_BOOK_DEPTH,
        { timeoutMs: EXIT_BOOK_TIMEOUT_MS });
      return freshBook(raw, instrument, this.clock());
    } catch (error) {
      if (error.status === 429) {
        this.exitBooksPausedUntil = this.clock() + Math.max(1, Number(error.retryAfter) || 0) * 1000;
      }
      position.lastExitError = error.message;
      return null;
    }
  }

  // Mark-based screen that only decides how often a book is requested; exits
  // are still triggered by the executable book price.
  isExitUrgent(position) {
    if (this.state.halted || NET_EXIT_REASONS.includes(position.exitReason)) return true;
    const mark = Number(this.state.tickers[String(position.instrumentId)]?.mark);
    const net = Number(position.realizedPnl || 0)
      + directionSign(position.direction) * position.quantity * (mark - position.entryPrice)
      - Number(position.entryFees || 0) - Number(position.exitFees || 0)
      - position.quantity * mark * Number(position.feeRate ?? 0.0005)
      + Number(position.fundingPnl || 0);
    return net <= STOP_LOSS_NET_PNL_USD + EXIT_URGENT_MARGIN_USD
      || net >= TAKE_PROFIT_NET_PNL_USD - EXIT_URGENT_MARGIN_USD;
  }

  // Net P&L of the whole position if the remaining quantity closed against this
  // book now: booked partial exits, entry and exit fees (paid plus estimated)
  // and accrued funding. If depth inside the slippage cap only covers part of
  // the position, its average price is applied to the whole remainder.
  estimateExit(position, book, now = this.clock()) {
    const instrument = this.instrumentById.get(String(position.instrumentId));
    if (!instrument || !book) return null;
    const side = position.direction === 'LONG' ? 'SELL' : 'BUY';
    const fill = sweepBook(book[side === 'BUY' ? 'asks' : 'bids'], {
      side,
      quantity: position.quantity,
      decimals: instrument.quantityDecimals,
    });
    if (!(fill.quantity > 0)) return null;
    let fee;
    try {
      fee = this.feeRate(instrument, now);
    } catch (error) {
      position.lastExitError = error.message;
      return null;
    }
    const gross = directionSign(position.direction) * position.quantity
      * (fill.averagePrice - position.entryPrice);
    const estimatedExitFee = position.quantity * fill.averagePrice * fee.rate;
    const netPnl = Number(position.realizedPnl || 0) + gross
      - Number(position.entryFees || 0) - Number(position.exitFees || 0) - estimatedExitFee
      + Number(position.fundingPnl || 0);
    return { netPnl, exitPrice: fill.averagePrice };
  }

  async managePosition(position, now) {
    const ticker = this.state.tickers[String(position.instrumentId)];
    position.lastMark = ticker.mark;
    position.lastMarkAt = ticker.at;
    const long = position.direction === 'LONG';
    position.bestFavorableMark = (long ? Math.max : Math.min)(
      position.bestFavorableMark ?? position.entryPrice, ticker.mark);
    position.worstAdverseMark = (long ? Math.min : Math.max)(
      position.worstAdverseMark ?? position.entryPrice, ticker.mark);
    const checkedAt = this.exitBookCheckedAt.get(position.id);
    // Between refreshes the previous estimate is kept.
    if (!this.isExitUrgent(position) && checkedAt != null
      && now - checkedAt < EXIT_BOOK_REFRESH_MS) return;
    const book = await this.fetchExitBook(position);
    if (book) this.exitBookCheckedAt.set(position.id, now);
    const estimate = this.estimateExit(position, book, now);
    position.estimatedNetPnl = estimate?.netPnl ?? null;
    position.estimatedExitPrice = estimate?.exitPrice ?? null;
    // A threshold exit that only partly filled keeps closing the remainder.
    let exitReason = NET_EXIT_REASONS.includes(position.exitReason) ? position.exitReason : null;
    if (!exitReason && estimate) {
      if (estimate.netPnl <= STOP_LOSS_NET_PNL_USD + EPSILON) exitReason = 'STOP_LOSS_NET';
      else if (estimate.netPnl >= TAKE_PROFIT_NET_PNL_USD - EPSILON) exitReason = 'TAKE_PROFIT_NET';
    }
    if (this.state.halted && !exitReason) exitReason = 'PORTFOLIO_DRAWDOWN_LIMIT';
    if (exitReason) await this.closePosition(position, exitReason, now, book);
  }

  async managePositions(now) {
    const managed = this.state.positions.filter((position) => {
      if (position.status !== 'OPEN' || !(position.quantity > EPSILON)) return false;
      const ticker = this.state.tickers[String(position.instrumentId)];
      const fresh = Boolean(ticker) && now - ticker.at <= MAX_TICK_AGE_MS;
      if (!fresh) position.estimatedNetPnl = null;
      return fresh;
    });
    // Positions near a threshold are requested first.
    managed.sort((a, b) => Number(this.isExitUrgent(b)) - Number(this.isExitUrgent(a)));
    // A few books at a time. Each position is evaluated as soon as its own book
    // arrives, so one slow request does not delay or age the others.
    let next = 0;
    const worker = async () => {
      while (next < managed.length) {
        const position = managed[next];
        next += 1;
        await this.managePosition(position, now);
      }
    };
    const results = await Promise.allSettled(Array.from(
      { length: Math.min(EXIT_BOOK_CONCURRENCY, managed.length) }, worker,
    ));
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    this.updateAccount(now);
    if (!this.state.halted && this.state.account.peakEquity > 0) {
      const equity = this.account().equity;
      const drawdown = equity == null ? 0
        : (this.state.account.peakEquity - equity) / this.state.account.peakEquity;
      if (drawdown >= MAX_DRAWDOWN_PCT) {
        this.state.halted = true;
        this.state.haltedReason = `Portfolio drawdown reached ${(MAX_DRAWDOWN_PCT * 100).toFixed(0)}% of peak equity.`;
        this.log('DRAWDOWN_HALT', `${this.state.haltedReason} New entries stopped; open positions are being flattened.`);
        for (const position of this.state.positions.filter((item) => item.status === 'OPEN')) {
          await this.closePosition(position, 'PORTFOLIO_DRAWDOWN_LIMIT', now);
        }
      }
    }
    const account = this.account();
    if (account.equity != null && account.maintenanceMargin != null
      && account.equity <= account.maintenanceMargin + 2
      && this.state.positions.some((position) => position.status === 'OPEN')) {
      this.state.halted = true;
      this.state.haltedReason = 'Cross-margin maintenance buffer reached; flattening positions.';
      this.log('CROSS_MARGIN_GUARD', this.state.haltedReason);
      for (const position of this.state.positions.filter((item) => item.status === 'OPEN')) {
        await this.closePosition(position, 'CROSS_MARGIN_GUARD', now);
      }
    }
  }

  async closePosition(position, reason, now = this.clock(), evaluatedBook = null) {
    const instrument = this.instrumentById.get(String(position.instrumentId));
    if (!instrument || !(position.quantity > EPSILON)) return;
    // Fill on the same book that triggered the exit, when one is supplied.
    const book = evaluatedBook || await this.fetchExitBook(position);
    if (!book) {
      position.exitAttempts += 1;
      return;
    }
    const side = position.direction === 'LONG' ? 'SELL' : 'BUY';
    const fee = this.feeRate(instrument, now);
    const fill = sweepBook(book[side === 'BUY' ? 'asks' : 'bids'], {
      side,
      quantity: position.quantity,
      decimals: instrument.quantityDecimals,
    });
    if (!(fill.quantity > 0)) {
      position.lastExitError = 'No visible executable depth inside the slippage cap.';
      position.exitAttempts += 1;
      return;
    }
    const gross = directionSign(position.direction) * fill.quantity
      * (fill.averagePrice - position.entryPrice);
    const exitFee = fill.notional * fee.rate;
    position.quantity = Math.max(0, position.quantity - fill.quantity);
    position.realizedPnl += gross;
    position.exitFees += exitFee;
    position.exitNotional = Number(position.exitNotional || 0) + fill.notional;
    position.lastExitError = null;
    this.state.account.cash += gross - exitFee;
    this.state.account.realizedPnl += gross;
    this.state.account.fees += exitFee;
    const closeTrade = {
      id: `trade-${this.state.counters.opened + this.state.counters.closed + this.state.trades.length + 1}-close`,
      positionId: position.id,
      at: this.clock(),
      symbol: position.symbol,
      direction: position.direction,
      action: 'CLOSE',
      exitReason: reason,
      side,
      quantity: fill.quantity,
      notional: fill.notional,
      averagePrice: fill.averagePrice,
      grossRealizedPnl: gross,
      fee: exitFee,
      feeSource: fee.source,
      netPnl: null,
      exitLegNetPnl: gross - exitFee,
      pnlScope: 'EXIT_LEG',
      fillStatus: fill.complete ? 'FULL' : 'PARTIAL',
      slippageCapPrice: fill.slippageCapPrice,
    };
    this.state.trades.unshift(closeTrade);
    this.state.trades = this.state.trades.slice(0, MAX_TRADES);
    if (position.quantity <= 10 ** -instrument.quantityDecimals / 2) {
      position.quantity = 0;
      position.status = 'CLOSED';
      position.closedAt = this.clock();
      position.exitReason = reason;
      position.netPnl = position.realizedPnl - position.entryFees - position.exitFees
        + position.fundingPnl;
      position.exitAveragePrice = position.exitNotional / Math.max(EPSILON, position.entryNotional / position.entryPrice);
      closeTrade.netPnl = position.netPnl;
      closeTrade.positionNetPnl = position.netPnl;
      closeTrade.pnlScope = 'FULL_POSITION';
      this.state.counters.closed += 1;
      this.log('POSITION_CLOSED', `${position.symbol} ${position.direction} closed by ${reason}; net P&L ${position.netPnl >= 0 ? '+' : ''}$${position.netPnl.toFixed(4)}.`);
    } else {
      position.lastDecision = `Partial exit: ${position.quantity.toFixed(instrument.quantityDecimals)} contracts remain; retrying on fresh depth.`;
      position.exitReason = reason;
    }
  }

  updateAccount(now = this.clock()) {
    const account = this.account();
    const equity = account.equity;
    if (equity != null) {
      this.state.account.peakEquity = Math.max(Number(this.state.account.peakEquity) || 0, equity);
      this.state.account.maxDrawdown = Math.max(
        Number(this.state.account.maxDrawdown) || 0,
        this.state.account.peakEquity - equity,
      );
    }
    this.state.account.updatedAt = now;
  }

  sampleEquity(now) {
    if (now - Number(this.state.lastEquitySampleAt || 0) < 30_000) return;
    const account = this.account();
    this.state.equityCurve.push({
      at: now,
      equity: account.equity,
      cash: account.cash,
      floatingPnl: account.floatingPnl,
      complete: account.equityKnown,
    });
    this.state.equityCurve = this.state.equityCurve.slice(-5000);
    this.state.lastEquitySampleAt = now;
  }

  statusMessage() {
    if (this.state.halted) return this.state.haltedReason || 'The portfolio is halted by a risk guard.';
    if (this.state.feed.status !== 'CONNECTED') return this.state.feed.error || 'Waiting for fresh Polymarket Perps marks.';
    const eligible = this.state.universe.filter((row) => row.eligible);
    const warm = eligible.filter((row) => (this.state.candles[String(row.id)] || []).length
      < MODEL.minimumClosedCandles).length;
    const binanceCount = eligible.filter((row) =>
      this.state.signalSourcesByInstrument[String(row.id)]?.type === 'BINANCE_SPOT_15M').length;
    const markCount = eligible.filter((row) =>
      this.state.signalSourcesByInstrument[String(row.id)]?.type === 'POLYMARKET_MARK').length;
    const pendingCount = eligible.length - binanceCount - markCount;
    if (warm) {
      return `Scanning ${binanceCount} Binance-backed and ${markCount} Perps-mark pairs; ${pendingCount} pair sources are pending and ${warm} pairs are warming up.`;
    }
    if (pendingCount) return `Scanning ${binanceCount} Binance-backed and ${markCount} Perps-mark pairs; ${pendingCount} eligible pair sources are waiting for Binance mapping.`;
    return `Scanning ${eligible.length} cross-margin pairs with Binance 15-minute candles where available and Perps marks otherwise.`;
  }

  async persist() {
    if (!this.store?.save) return;
    const write = this.saveChain.catch(() => {}).then(async () => {
      await this.store.save(this.state);
      this.state.persistence.error = null;
      this.state.persistence.lastSavedAt = this.clock();
    });
    this.saveChain = write.catch((error) => {
      this.state.persistence.error = error?.message || String(error);
      this.state.status = 'running_with_warnings';
    });
    await write;
  }

  snapshot(now = this.clock()) {
    const account = this.account();
    const positionById = new Map(this.state.positions.map((position) => [
      String(position.id),
      position,
    ]));
    const recentTrades = this.state.trades.slice(0, 100).map((trade) => {
      if (trade.action !== 'CLOSE') return trade;
      const position = positionById.get(String(trade.positionId));
      const exitLegNetPnl = trade.exitLegNetPnl ?? trade.netPnl ?? null;
      const storedPositionNetPnl = position?.status === 'CLOSED'
        ? position.netPnl : trade.pnlScope === 'FULL_POSITION'
          ? trade.positionNetPnl ?? trade.netPnl : null;
      const positionNetPnl = storedPositionNetPnl == null
        ? null : Number(storedPositionNetPnl);
      const isFullyClosed = Number.isFinite(positionNetPnl);
      return {
        ...trade,
        exitLegNetPnl,
        netPnl: isFullyClosed ? positionNetPnl : null,
        positionNetPnl: isFullyClosed ? positionNetPnl : null,
        pnlScope: isFullyClosed ? 'FULL_POSITION' : 'EXIT_LEG',
      };
    });
    const markets = this.state.universe.map((instrument) => {
      const ticker = this.state.tickers[String(instrument.id)] || null;
      const candles = this.state.candles[String(instrument.id)] || [];
      const latestSignal = this.state.signals.find((signal) =>
        signal.instrumentId === instrument.id) || null;
      const openPosition = this.state.positions.find((position) =>
        position.instrumentId === instrument.id && position.status === 'OPEN') || null;
      return {
        id: instrument.id,
        symbol: instrument.symbol,
        category: instrument.category,
        eligible: instrument.eligible,
        unsupportedReason: instrument.unsupportedReason,
        liveStatus: instrument.liveStatus,
        mark: ticker?.mark ?? null,
        indexPrice: ticker?.indexPrice ?? null,
        fundingRate: ticker?.fundingRate ?? null,
        openInterest: ticker?.openInterest ?? null,
        lastTickAt: ticker?.at ?? null,
        tickAgeMs: ticker ? Math.max(0, now - ticker.at) : null,
        candleCount: candles.length,
        warmupRequired: MODEL.minimumClosedCandles,
        candleSource: this.state.signalSourcesByInstrument[String(instrument.id)]?.type === 'BINANCE_SPOT_15M'
          ? `Binance ${this.state.signalSourcesByInstrument[String(instrument.id)].binanceSymbol} 15m`
          : this.state.signalSourcesByInstrument[String(instrument.id)]?.type === 'POLYMARKET_MARK'
            ? 'Polymarket Perps mark 15m' : 'Waiting for source map',
        sourceStatus: this.state.signalSourcesByInstrument[String(instrument.id)]?.status || 'WAITING_FOR_SOURCE',
        sourceReason: this.state.signalSourcesByInstrument[String(instrument.id)]?.reason || null,
        latestSignal,
        openPosition: openPosition ? {
          id: openPosition.id,
          direction: openPosition.direction,
          quantity: openPosition.quantity,
          entryPrice: openPosition.entryPrice,
          mark: ticker?.mark ?? openPosition.lastMark,
          unrealizedPnl: ticker ? directionSign(openPosition.direction)
            * openPosition.quantity * (ticker.mark - openPosition.entryPrice) : null,
          estimatedNetPnl: openPosition.estimatedNetPnl ?? null,
          stopLossNetPnlUsd: STOP_LOSS_NET_PNL_USD,
          takeProfitNetPnlUsd: TAKE_PROFIT_NET_PNL_USD,
          exitPnlBasis: STRATEGY.exitPnlBasis,
          marginAtEntry: openPosition.marginAtEntry,
          openedAt: openPosition.openedAt,
        } : null,
      };
    }).sort((a, b) => Number(b.latestSignal?.score || 0) - Number(a.latestSignal?.score || 0)
      || a.symbol.localeCompare(b.symbol));
    return {
      now,
      mode: STRATEGY.mode,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      halted: this.state.halted,
      haltedReason: this.state.haltedReason,
      strategy: STRATEGY,
      account,
      feed: { ...this.state.feed },
      binance: this.binanceFeed?.snapshot?.() || { ...this.state.binance },
      fees: { ...this.state.fees },
      historyReset: this.state.historyReset
        ? { requestId: this.state.historyReset.requestId, at: this.state.historyReset.at } : null,
      universe: {
        totalPerpetuals: this.state.feed.marketCount,
        eligibleForCross10x: this.state.feed.eligibleCount,
        unsupported: this.state.counters.skippedUnsupported,
        stale: this.state.feed.staleCount,
      },
      markets,
      openPositions: this.state.positions.filter((position) => position.status === 'OPEN'),
      recentPositions: this.state.positions.slice(0, 50),
      recentTrades,
      recentSignals: this.state.signals.slice(0, 100),
      equityCurve: this.state.equityCurve.slice(-500),
      events: this.state.events.slice(0, 40),
      counters: { ...this.state.counters },
      persistence: { ...this.state.persistence },
    };
  }
}

PerpsExhaustionBot.STRATEGY = STRATEGY;
PerpsExhaustionBot.initialState = initialState;
PerpsExhaustionBot.instrumentLeverageAt = instrumentLeverageAt;
PerpsExhaustionBot.isCrossTradable = isCrossTradable;
PerpsExhaustionBot.normalizeInstrument = normalizeInstrument;
PerpsExhaustionBot.normalizeTicker = normalizeTicker;
PerpsExhaustionBot.sweepBook = sweepBook;

module.exports = PerpsExhaustionBot;
