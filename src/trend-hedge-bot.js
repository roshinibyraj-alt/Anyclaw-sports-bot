'use strict';

const { calculateTrend, estimateBeta, normalizeClosedCandles } = require('./reference-api');

const ASSETS = ['BTC', 'ETH', 'SOL'];
const MAX_MARK_AGE_MS = 15000;
const MAX_BOOK_AGE_MS = 15000;
const MAX_SLIPPAGE_BPS = 25;
const MAX_EVENTS = 300;
const MAX_TRADES = 1500;
const MAX_ROUNDS = 500;
const MAX_SIGNALS = 500;
const EPSILON = 1e-9;
const FALLBACK_FEES = Object.freeze({ maker: 0.0002, taker: 0.0005 });

function round(value, digits = 8) {
  const factor = 10 ** digits;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
}

function roundDown(value, decimals) {
  const factor = 10 ** Math.max(0, Number(decimals) || 0);
  return Math.floor((Number(value) + 1e-12) * factor) / factor;
}

function instrumentBase(row) {
  return String(row?.base_asset || row?.symbol || '').split('-')[0].trim().toUpperCase();
}

function maxLeverageForNotional(instrument, notional) {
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

function feeRate(state, instrument, liquidity = 'TAKER', now = Date.now()) {
  const override = instrument?.fee_override || instrument?.feeOverride;
  if (override && now >= Number(override.start_time || 0)
    && (override.end_time == null || now < Number(override.end_time))) {
    const row = override.tiers?.[0] || override;
    const rate = Number(row[liquidity === 'MAKER' ? 'maker_fee_rate' : 'taker_fee_rate']);
    if (Number.isFinite(rate)) return { rate, status: 'live' };
  }
  const rows = state.execution.feeSchedule || [];
  const schedule = rows.find((row) => row.instrument_type === 'perpetual'
    && row.category === instrument?.category);
  if (schedule) {
    const tiers = schedule.tiers || [];
    const tier = tiers.find((row) => Number(row.min_volume_30d) === 0) || schedule;
    const rate = Number(tier[liquidity === 'MAKER' ? 'maker_fee_rate' : 'taker_fee_rate']);
    if (Number.isFinite(rate)) return { rate, status: 'live' };
  }
  state.execution.feeEstimates.crypto =
    'Estimated tier-0 rate: 0.02% maker / 0.05% taker; no crypto row in public fee response.';
  return {
    rate: liquidity === 'MAKER' ? FALLBACK_FEES.maker : FALLBACK_FEES.taker,
    status: 'estimated',
  };
}

function normalizeBook(raw, instrumentId, now = Date.now()) {
  const timestamp = Number(raw?.timestamp);
  if (String(raw?.instrument_id) !== String(instrumentId)
    || !Number.isFinite(timestamp) || timestamp > now + 2000
    || now - timestamp > MAX_BOOK_AGE_MS) {
    throw new Error('Stale, future, or mismatched Polymarket execution book.');
  }
  const result = { timestamp, sequence: raw.sequence ?? null, bids: [], asks: [] };
  for (const side of ['bids', 'asks']) {
    if (!Array.isArray(raw[side])) throw new Error(`Missing ${side} depth.`);
    result[side] = raw[side].map((level) => ({
      price: Number(Array.isArray(level) ? level[0] : level.price),
      quantity: Number(Array.isArray(level) ? level[1] : level.quantity),
    })).filter((level) => Number.isFinite(level.price) && level.price > 0
      && Number.isFinite(level.quantity) && level.quantity > 0)
      .sort((a, b) => side === 'asks' ? a.price - b.price : b.price - a.price);
  }
  if (!result.bids.length || !result.asks.length
    || result.bids[0].price >= result.asks[0].price) {
    throw new Error('Empty or crossed Polymarket execution book.');
  }
  return result;
}

function sweepBook(levels, { side, notional = null, quantity = null, decimals = 8, slippageBps = MAX_SLIPPAGE_BPS }) {
  if (!['BUY', 'SELL'].includes(side)) throw new Error('Order side must be BUY or SELL.');
  const sorted = [...(levels || [])].filter((level) => Number(level.price) > 0
    && Number(level.quantity) > 0).sort((a, b) => side === 'BUY'
    ? a.price - b.price : b.price - a.price);
  if (!sorted.length) return { fills: [], filledQuantity: 0, filledNotional: 0, averagePrice: null, complete: false };

  const reference = sorted[0].price;
  const cap = reference * (side === 'BUY'
    ? 1 + Number(slippageBps) / 10000
    : 1 - Number(slippageBps) / 10000);
  let remainingQuantity = quantity == null ? Infinity : Math.max(0, Number(quantity));
  let remainingNotional = notional == null ? Infinity : Math.max(0, Number(notional));
  let filledQuantity = 0;
  let filledNotional = 0;
  const fills = [];
  for (const level of sorted) {
    if (side === 'BUY' ? level.price > cap : level.price < cap) break;
    if (remainingQuantity <= EPSILON || remainingNotional <= EPSILON) break;
    const maxByNotional = remainingNotional / level.price;
    const wanted = Math.min(level.quantity, remainingQuantity, maxByNotional);
    const fillQuantity = roundDown(wanted, decimals);
    if (!(fillQuantity > 0)) continue;
    const value = fillQuantity * level.price;
    fills.push({ price: level.price, quantity: fillQuantity, notional: value });
    filledQuantity += fillQuantity;
    filledNotional += value;
    remainingQuantity -= fillQuantity;
    remainingNotional -= value;
  }
  const complete = quantity != null
    ? remainingQuantity < 10 ** -Math.max(0, Number(decimals) || 0) / 2
    : remainingNotional < Math.max(1e-7, reference * 10 ** -Math.max(0, Number(decimals) || 0) / 2);
  return {
    fills,
    filledQuantity: round(filledQuantity, decimals),
    filledNotional: round(filledNotional, 8),
    averagePrice: filledQuantity > 0 ? filledNotional / filledQuantity : null,
    remainingQuantity: quantity == null ? null : Math.max(0, remainingQuantity),
    remainingNotional: notional == null ? null : Math.max(0, remainingNotional),
    complete,
    referencePrice: reference,
    worstFillPrice: fills.length ? fills.at(-1).price : null,
  };
}

function sign(direction) {
  return direction === 'LONG' ? 1 : -1;
}

function positionUnrealized(position, mark) {
  return sign(position.direction) * Number(position.quantity || 0)
    * (Number(mark || 0) - Number(position.entryPrice || 0));
}

function accountSnapshot(state, now = Date.now()) {
  let floatingPnl = 0;
  let estimatedExitFees = 0;
  let openNotional = 0;
  let initialMargin = 0;
  for (const position of state.positions) {
    const asset = state.market.assets[position.baseAsset];
    if (!asset || asset.stale || !(asset.mark > 0)) continue;
    const notional = Number(position.quantity) * asset.mark;
    const fee = feeRate(state, state.market.instruments[position.baseAsset], 'TAKER', now);
    floatingPnl += positionUnrealized(position, asset.mark);
    estimatedExitFees += notional * fee.rate;
    openNotional += notional;
    initialMargin += notional / Math.max(1, Number(position.leverage) || 1);
  }
  const equity = state.account.cash + floatingPnl - estimatedExitFees;
  const totalPnl = equity - state.account.startingCapital;
  const grossLeverage = equity > 0 ? openNotional / equity : null;
  return {
    startingCapital: state.account.startingCapital,
    cash: state.account.cash,
    equity: Number.isFinite(equity) ? equity : null,
    totalPnl: Number.isFinite(totalPnl) ? totalPnl : null,
    realizedPnl: state.account.realizedPnl - state.account.fees + state.account.fundingPnl,
    grossRealizedPnl: state.account.realizedPnl,
    fees: state.account.fees,
    fundingPnl: state.account.fundingPnl,
    floatingPnl,
    estimatedExitFees,
    openNotional,
    initialMargin,
    freeMarginEstimate: equity - initialMargin,
    grossLeverage,
    openPositions: state.positions.length,
    peakEquity: state.account.peakEquity,
    maxDrawdown: state.account.maxDrawdown,
    equityKnown: state.positions.every((position) => {
      const asset = state.market.assets[position.baseAsset];
      return asset && !asset.stale && asset.mark > 0;
    }),
  };
}

function stressMetrics(state, account = accountSnapshot(state)) {
  const btc = state.market.assets.BTC;
  if (!btc || btc.stale || !(btc.mark > 0)) {
    return { ready: false, loss: null, lossPct: null, cap: null, assetShockPct: {} };
  }
  const btcShockPct = Number(state.risk.shockUsd) / btc.mark;
  const assetShockPct = { BTC: btcShockPct };
  for (const asset of ['ETH', 'SOL']) {
    const row = state.market.assets[asset];
    if (!row || !row.betaReady) return { ready: false, loss: null, lossPct: null, cap: null, assetShockPct };
    const projected = Math.abs(row.beta) * btcShockPct
      + 3 * Number(row.residualSigma || 0) * Math.sqrt(12);
    assetShockPct[asset] = Math.max(projected, Number(row.maxAbs1h || 0));
  }
  const loss = state.positions.reduce((sum, position) => {
    const asset = state.market.assets[position.baseAsset];
    const shockedPct = assetShockPct[position.baseAsset];
    if (!asset || !(asset.mark > 0) || !Number.isFinite(shockedPct)) return sum;
    return sum + Math.abs(Number(position.quantity) * asset.mark) * shockedPct;
  }, 0);
  const lossPct = account.equity > 0 ? loss / account.equity : null;
  return {
    ready: true,
    loss,
    lossPct,
    cap: Math.max(0, account.equity * Number(state.risk.shockLossCapPct)),
    capPct: Number(state.risk.shockLossCapPct),
    btcShockUsd: Number(state.risk.shockUsd),
    assetShockPct,
    withinCap: lossPct != null && lossPct <= Number(state.risk.shockLossCapPct) + 1e-9,
  };
}

class TrendHedgeBot {
  constructor({
    api,
    referenceApi,
    store,
    clock = Date.now,
    intervalMs = 15000,
  } = {}) {
    if (!api || !referenceApi || !store) throw new Error('Perps API, reference API, and ledger store are required.');
    this.api = api;
    this.referenceApi = referenceApi;
    this.store = store;
    this.clock = clock;
    this.intervalMs = Math.max(5000, Number(intervalMs) || 15000);
    this.state = store.load();
    this.instrumentRows = {};
    this.rawCandles = {};
    this.busy = false;
    this.timer = null;
    this.publish = null;
    this.lastCurveAt = 0;
    this.lastMetadataAt = 0;
    this.lastErrorAt = 0;
  }

  event(type, message, extra = {}) {
    this.state.events.unshift({ at: this.clock(), type, message, ...extra });
    if (this.state.events.length > MAX_EVENTS) this.state.events.length = MAX_EVENTS;
  }

  save() {
    try {
      this.store.save(this.state);
      this.state.persistence.error = null;
      this.state.persistence.lastSavedAt = this.clock();
    } catch (error) {
      this.state.persistence.error = error.message;
      this.event('PERSISTENCE_ERROR', error.message);
    }
  }

  async initialize() {
    this.state.status = 'starting';
    this.state.statusMessage = 'Loading public perpetual markets and reference candles.';
    this.state.persistence.enabled = true;
    await this.tick();
    this.save();
    return this.state;
  }

  start(publish = () => {}) {
    this.publish = publish;
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((error) => this.handleError(error));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.save();
  }

  setPaused(paused) {
    this.state.paused = Boolean(paused);
    this.event(paused ? 'PAPER_PAUSED' : 'PAPER_RESUMED',
      paused ? 'New paper entries are paused; risk management and exits remain active.'
        : 'Paper entries resumed.');
    this.save();
    this.emit();
  }

  emit() {
    if (this.publish) this.publish(this.buildSnapshot());
  }

  handleError(error) {
    this.state.status = 'waiting';
    this.state.statusMessage = error?.message || 'Market data is unavailable.';
    this.state.execution.lastError = this.state.statusMessage;
    if (this.clock() - this.lastErrorAt > 60000) {
      this.event('FEED_ERROR', this.state.statusMessage);
      this.lastErrorAt = this.clock();
    }
    this.save();
    this.emit();
  }

  async refreshMetadata(force = false) {
    const now = this.clock();
    if (!force && now - this.lastMetadataAt < 3600000
      && Object.keys(this.instrumentRows).length === ASSETS.length) return;
    const [rows, fees] = await Promise.all([this.api.instruments(), this.api.fees()]);
    if (!Array.isArray(rows)) throw new Error('Polymarket instrument metadata is unavailable.');
    const mapped = {};
    for (const asset of ASSETS) {
      const row = rows.find((item) => item.instrument_type === 'perpetual'
        && item.category === 'crypto' && instrumentBase(item) === asset
        && String(item.symbol || '').toUpperCase() === `${asset}-USD`
        && !item.close_only && !item.post_only);
      if (!row) throw new Error(`${asset}-USD perpetual instrument is unavailable.`);
      if (!(Number(row.max_leverage) > 0) || !(Number(row.min_notional) > 0)
        || !Number.isInteger(Number(row.quantity_decimals))
        || !Number.isInteger(Number(row.price_decimals))) {
        throw new Error(`${asset}-USD returned invalid contract metadata.`);
      }
      mapped[asset] = row;
    }
    this.instrumentRows = mapped;
    this.state.market.instruments = Object.fromEntries(ASSETS.map((asset) => {
      const row = mapped[asset];
      return [asset, {
        id: Number(row.instrument_id),
        symbol: row.symbol,
        baseAsset: asset,
        category: row.category,
        minNotional: Number(row.min_notional),
        maxLeverage: Number(row.max_leverage),
        riskTiers: row.risk_tiers || [],
        quantityDecimals: Number(row.quantity_decimals),
        priceDecimals: Number(row.price_decimals),
        maxMarketNotional: Number(row.max_market_notional) || null,
        fundingInterval: row.funding_interval || '1h',
        fundingMultiplier: Number(row.funding_multiplier) || 1,
        feeOverride: row.fee_override || null,
        liquidationFee: Number(row.liquidation_fee) || 0,
      }];
    }));
    this.state.execution.feeSchedule = Array.isArray(fees?.fee_schedule)
      ? fees.fee_schedule : [];
    for (const asset of ASSETS) {
      feeRate(this.state, mapped[asset], 'TAKER', now);
    }
    this.lastMetadataAt = now;
  }

  async refreshMarket() {
    const now = this.clock();
    const tickers = await this.api.tickers();
    if (!Array.isArray(tickers)) throw new Error('Polymarket mark-price feed is unavailable.');
    const byId = new Map(tickers.map((row) => [String(row.instrument_id), row]));
    const candles = await Promise.all(ASSETS.map((asset) =>
      this.referenceApi.candles(asset, '5m', now, 288)));
    const candleMap = Object.fromEntries(ASSETS.map((asset, index) => [asset, candles[index]]));
    const next = {};
    const tickerTimes = [];
    for (const asset of ASSETS) {
      const instrument = this.instrumentRows[asset];
      const ticker = byId.get(String(instrument.instrument_id));
      const mark = Number(ticker?.mark_price);
      const at = Number(ticker?.timestamp);
      if (!(mark > 0) || !Number.isFinite(at) || at > now + 2000 || now - at > MAX_MARK_AGE_MS) {
        throw new Error(`${asset} mark is missing or stale.`);
      }
      const closed = normalizeClosedCandles(candleMap[asset], now);
      const trend = calculateTrend(closed.map((candle) => ({
        t: candle.start, T: candle.end, o: candle.open, h: candle.high,
        l: candle.low, c: candle.close,
      })), now);
      if (!trend.ready || now - trend.candleEnd > 10 * 60 * 1000) {
        throw new Error(`${asset} reference candles are missing or stale.`);
      }
      this.rawCandles[asset] = closed;
      const tickerFundingRate = Number(ticker.funding_rate);
      const nextFundingAt = Number(ticker.next_funding);
      next[asset] = {
        mark,
        markAt: at,
        stale: false,
        trend,
        fundingRate: Number.isFinite(tickerFundingRate) ? tickerFundingRate : null,
        nextFundingAt: Number.isFinite(nextFundingAt) ? nextFundingAt : null,
        referenceClose: trend.close,
        referenceCandleEnd: trend.candleEnd,
        referenceAt: now,
      };
      tickerTimes.push(at);
    }
    for (const asset of ['ETH', 'SOL']) {
      const beta = estimateBeta(this.rawCandles[asset], this.rawCandles.BTC, now, 144);
      next[asset].betaReady = beta.ready;
      next[asset].beta = beta.beta;
      next[asset].residualSigma = beta.residualSigma || 0;
      next[asset].maxAbs1h = beta.maxAbs1h || 0;
      next[asset].betaSampleCount = beta.count;
    }
    next.BTC.betaReady = true;
    next.BTC.beta = 1;
    next.BTC.residualSigma = 0;
    next.BTC.maxAbs1h = 0;
    this.state.market.assets = next;
    this.state.market.asOf = now;
    this.state.market.referenceAsOf = now;
    this.state.market.feedStatus = 'connected';
    this.state.market.referenceStatus = 'connected';
    this.state.execution.latencyMs = Math.max(0, now - Math.min(...tickerTimes));
    this.state.execution.lastError = null;
    this.applyFunding(next, now);
  }

  applyFunding(assets, now) {
    const intervals = { '1h': 3600000, '8h': 28800000, '4h': 14400000 };
    for (const position of this.state.positions) {
      const ticker = assets[position.baseAsset];
      const rate = ticker?.fundingRate;
      const deadline = ticker?.nextFundingAt;
      const instrument = this.state.market.instruments[position.baseAsset];
      const interval = intervals[instrument?.fundingInterval] || 3600000;
      const previous = position.fundingQuote;
      if (previous && Number(previous.nextFundingAt) > 0
        && now >= Number(previous.nextFundingAt)
        && Number(previous.nextFundingAt) > Number(position.lastFundingAt || 0)) {
        const periods = Math.min(24,
          Math.floor((now - Number(previous.nextFundingAt)) / interval) + 1);
        const mark = Number(ticker?.mark) || Number(position.lastMark) || Number(position.entryPrice);
        const payment = -sign(position.direction) * Number(position.quantity) * mark
          * Number(previous.rate) * Number(instrument?.fundingMultiplier || 1) * periods;
        this.state.account.cash += payment;
        this.state.account.fundingPnl += payment;
        position.fundingPnl = Number(position.fundingPnl || 0) + payment;
        if (this.state.currentRound?.id === position.roundId) {
          this.state.currentRound.fundingPnl = Number(this.state.currentRound.fundingPnl || 0) + payment;
        }
        position.lastFundingAt = Number(previous.nextFundingAt) + (periods - 1) * interval;
        this.event('FUNDING_ESTIMATE',
          `${position.symbol}: ${payment >= 0 ? '+' : ''}$${payment.toFixed(4)} estimated at published funding time.`);
      }
      if (Number.isFinite(rate) && Math.abs(rate) <= 0.1
        && Number.isFinite(deadline) && deadline > 0) {
        position.fundingQuote = { rate, nextFundingAt: deadline, observedAt: ticker.markAt };
      }
    }
  }

  signal() {
    const btc = this.state.market.assets.BTC;
    if (!btc?.trend?.ready) return { ready: false, direction: 0, reason: 'BTC trend is unavailable.' };
    if (!btc.trend.direction) return {
      ready: true, direction: 0, reason: 'No strong move on the latest closed 5-minute BTC candle; 15-minute trend is context only.',
    };
    const dir = btc.trend.direction;
    const choices = ['ETH', 'SOL'].filter((asset) =>
      this.state.market.assets[asset]?.betaReady
      && this.state.market.assets[asset]?.trend?.ready);
    if (choices.length < 2) return { ready: false, direction: 0, reason: 'ETH/SOL beta history is not ready.' };
    const ranked = choices.map((asset) => ({
      asset,
      beta: this.state.market.assets[asset].beta,
      relativeScore: this.state.market.assets[asset].trend.score * dir,
      trend: this.state.market.assets[asset].trend,
    })).sort((a, b) => a.relativeScore - b.relativeScore);
    const hedge = ranked[0];
    const relativeEdge = btc.trend.score * dir - hedge.relativeScore;
    if (relativeEdge < 0.25) return {
      ready: true,
      direction: 0,
      reason: 'BTC has no clear relative-strength edge over the candidate hedge.',
      btcTrend: btc.trend,
      candidateHedge: hedge,
      relativeEdge,
    };
    return {
      ready: true,
      direction: dir,
      directionLabel: dir > 0 ? 'LONG BTC' : 'SHORT BTC',
      hedgeAsset: hedge.asset,
      hedgeDirection: dir > 0 ? 'SHORT' : 'LONG',
      beta: hedge.beta,
      hedgeFraction: Number(this.state.risk.hedgeFraction),
      hedgeNotionalRatio: Math.max(0.2, Math.min(0.75,
        Number(hedge.beta) * Number(this.state.risk.hedgeFraction))),
      relativeEdge,
      btcTrend: btc.trend,
      hedgeTrend: hedge.trend,
      reason: `${dir > 0 ? 'Long' : 'Short'} BTC 5-minute move; 15-minute momentum is context. Hedge with ${hedge.asset}, the weaker relative trend.`,
      candleEnd: btc.trend.candleEnd,
    };
  }

  stressScenario() {
    const btc = this.state.market.assets.BTC;
    if (!btc || !(btc.mark > 0)) return null;
    const btcShockPct = Number(this.state.risk.shockUsd) / btc.mark;
    const result = { BTC: btcShockPct };
    for (const asset of ['ETH', 'SOL']) {
      const row = this.state.market.assets[asset];
      if (!row?.betaReady) return null;
      result[asset] = Math.max(
        Math.abs(Number(row.beta)) * btcShockPct
          + 3 * Number(row.residualSigma || 0) * Math.sqrt(12),
        Number(row.maxAbs1h || 0),
      );
    }
    return result;
  }

  sizeForSignal(signal, account) {
    const shocks = this.stressScenario();
    if (!shocks || !(account.equity > 0)) return { ok: false, reason: 'Stress model is not ready.' };
    const hedgeRatio = Number(signal.hedgeNotionalRatio);
    const lossPerCoreNotional = shocks.BTC + hedgeRatio * shocks[signal.hedgeAsset];
    if (!(lossPerCoreNotional > 0)) return { ok: false, reason: 'Stress loss per notional is invalid.' };
    const riskBudget = account.equity * Number(this.state.risk.shockLossCapPct);
    const grossCapCore = account.equity * Number(this.state.risk.maxGrossLeverage)
      / (1 + hedgeRatio);
    let btcNotional = Math.min(riskBudget / lossPerCoreNotional, grossCapCore);
    const btcMeta = this.state.market.instruments.BTC;
    const hedgeMeta = this.state.market.instruments[signal.hedgeAsset];
    const maxBtc = Number(btcMeta.maxMarketNotional) || Infinity;
    const maxHedge = Number(hedgeMeta.maxMarketNotional) || Infinity;
    btcNotional = Math.min(btcNotional, maxBtc, maxHedge / hedgeRatio);
    const hedgeNotional = btcNotional * hedgeRatio;
    const btcLeverage = maxLeverageForNotional(this.instrumentRows.BTC, btcNotional);
    const hedgeLeverage = maxLeverageForNotional(this.instrumentRows[signal.hedgeAsset], hedgeNotional);
    if (!(btcLeverage > 0) || !(hedgeLeverage > 0)) {
      return { ok: false, reason: 'Current market risk tiers do not allow the requested exposure.' };
    }
    if (btcNotional < btcMeta.minNotional || hedgeNotional < hedgeMeta.minNotional) {
      return { ok: false, reason: 'The stress-capped pair is below a contract minimum notional.' };
    }
    const margin = btcNotional / btcLeverage + hedgeNotional / hedgeLeverage;
    if (account.freeMarginEstimate < margin) {
      return { ok: false, reason: 'Estimated shared margin is insufficient for the stress-capped pair.' };
    }
    return {
      ok: true,
      btcNotional,
      hedgeNotional,
      hedgeRatio,
      riskBudget,
      modeledStressLoss: btcNotional * shocks.BTC
        + hedgeNotional * shocks[signal.hedgeAsset],
      btcLeverage,
      hedgeLeverage,
      margin,
      assetShockPct: shocks,
    };
  }

  async freshBook(asset) {
    const instrument = this.instrumentRows[asset];
    if (!instrument) throw new Error(`${asset} instrument metadata is unavailable.`);
    return normalizeBook(await this.api.book(instrument.instrument_id),
      instrument.instrument_id, this.clock());
  }

  async openPair(signal, sizing, account) {
    const now = this.clock();
    const assets = ['BTC', signal.hedgeAsset];
    const books = await Promise.all(assets.map((asset) => this.freshBook(asset)));
    const plans = [];
    for (let index = 0; index < assets.length; index += 1) {
      const asset = assets[index];
      const instrument = this.instrumentRows[asset];
      const isBtc = asset === 'BTC';
      const direction = isBtc
        ? (signal.direction > 0 ? 'LONG' : 'SHORT')
        : signal.hedgeDirection;
      const side = direction === 'LONG' ? 'BUY' : 'SELL';
      const levels = side === 'BUY' ? books[index].asks : books[index].bids;
      const notional = isBtc ? sizing.btcNotional : sizing.hedgeNotional;
      const fill = sweepBook(levels, {
        side,
        notional,
        decimals: Number(instrument.quantity_decimals),
        slippageBps: MAX_SLIPPAGE_BPS,
      });
      const priceFee = feeRate(this.state, instrument, 'TAKER', now);
      plans.push({ asset, instrument, direction, side, notional, fill, feeRate: priceFee, book: books[index] });
    }
    if (plans.every((plan) => plan.fill.filledQuantity <= 0)) {
      this.event('ENTRY_REJECTED', 'No executable depth within the 25 bps paper IOC limit.');
      return false;
    }

    const roundId = `round-${++this.state.roundCounter}`;
    const roundRecord = {
      id: roundId,
      openedAt: now,
      startEquity: account.equity,
      shockRiskBudget: sizing.riskBudget,
      targetNetUsd: Math.max(account.equity * 0.02, this.estimatedRoundTripCosts(plans) * 2),
      stopNetUsd: -(account.equity * Number(this.state.risk.dailyStopPct)),
      btcDirection: signal.directionLabel,
      hedgeAsset: signal.hedgeAsset,
      hedgeRatio: sizing.hedgeRatio,
      plannedBtcNotional: sizing.btcNotional,
      plannedHedgeNotional: sizing.hedgeNotional,
      estimatedStressLoss: sizing.modeledStressLoss,
      realizedPnl: 0,
      fees: 0,
      fundingPnl: 0,
      trendCandleEnd: signal.candleEnd,
      relativeEdge: signal.relativeEdge,
      status: 'OPEN',
      exitReason: null,
      lastEvaluatedCandleEnd: signal.candleEnd,
      reversalBars: 0,
      neutralBars: 0,
    };
    this.state.currentRound = roundRecord;
    let filledGross = 0;
    for (const plan of plans) {
      const { fill, asset, instrument, direction, feeRate: fee } = plan;
      if (!(fill.filledQuantity > 0)) continue;
      const entryFee = fill.filledNotional * fee.rate;
      const leverage = asset === 'BTC' ? sizing.btcLeverage : sizing.hedgeLeverage;
      const position = {
        id: `${roundId}-${asset.toLowerCase()}`,
        roundId,
        instrumentId: Number(instrument.instrument_id),
        symbol: instrument.symbol,
        baseAsset: asset,
        direction,
        quantity: fill.filledQuantity,
        initialQuantity: fill.filledQuantity,
        entryAt: now,
        entryPrice: fill.averagePrice,
        entryNotional: fill.filledNotional,
        entryFee,
        exitFees: 0,
        realizedPnl: 0,
        fundingPnl: 0,
        mark: this.state.market.assets[asset].mark,
        markAt: this.state.market.assets[asset].markAt,
        leverage,
        fundingQuote: {
          rate: this.state.market.assets[asset].fundingRate || 0,
          nextFundingAt: this.state.market.assets[asset].nextFundingAt || null,
          observedAt: this.state.market.assets[asset].markAt,
        },
        lastFundingAt: 0,
        lastBookAt: plan.book.timestamp,
        estimatedFee: fee.status === 'estimated',
        lastDecision: fill.complete
          ? 'Paper IOC fill completed against visible depth.'
          : `Paper IOC partial fill; ${round(fill.remainingNotional, 2)} USD remained unfilled.`,
      };
      this.state.positions.push(position);
      this.state.account.cash -= entryFee;
      this.state.account.fees += entryFee;
      roundRecord.fees += entryFee;
      filledGross += fill.filledNotional;
      this.addTrade({
        positionId: position.id,
        roundId,
        timestamp: now,
        symbol: position.symbol,
        asset,
        direction,
        action: 'OPEN_FILL',
        side: plan.side,
        quantity: fill.filledQuantity,
        price: fill.averagePrice,
        notional: fill.filledNotional,
        fee: entryFee,
        realizedPnl: 0,
        netPnl: -entryFee,
        orderType: 'IOC_MARKETABLE_LIMIT',
        liquidity: 'TAKER',
        feeStatus: fee.status,
        fillStatus: fill.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
        slippageBpsCap: MAX_SLIPPAGE_BPS,
        reason: signal.reason,
      });
    }

    const actualBtc = this.state.positions.find((position) => position.id === `${roundId}-btc`);
    const actualHedge = this.state.positions.find((position) => position.id === `${roundId}-${signal.hedgeAsset.toLowerCase()}`);
    const actualRatio = actualBtc && actualHedge
      ? actualHedge.quantity * this.state.market.assets[signal.hedgeAsset].mark
        / Math.max(EPSILON, actualBtc.quantity * this.state.market.assets.BTC.mark)
      : 0;
    if (!actualBtc || !actualHedge || Math.abs(actualRatio - sizing.hedgeRatio) > 0.2) {
      roundRecord.status = 'CLOSING';
      roundRecord.exitReason = 'HEDGE_INCOMPLETE';
      this.event('HEDGE_INCOMPLETE',
        'One leg was unfilled or the filled hedge ratio drifted; the bot will flatten any remaining leg.');
    } else {
      this.event('PAIR_OPENED',
        `${signal.directionLabel}; hedge ${signal.hedgeAsset} at ${actualRatio.toFixed(2)}× relative notional. Paper fills only.`);
    }
    const updatedAccount = accountSnapshot(this.state, this.clock());
    const updatedStress = stressMetrics(this.state, updatedAccount);
    this.state.risk.currentStressLoss = updatedStress.loss;
    this.state.risk.currentStressLossPct = updatedStress.lossPct;
    this.state.risk.stressStatus = !updatedStress.ready ? 'waiting'
      : updatedStress.withinCap ? 'within-cap' : 'over-cap';
    if (updatedStress.ready && !updatedStress.withinCap) {
      roundRecord.status = 'CLOSING';
      roundRecord.exitReason = 'STRESS_CAP';
    }
    if (!filledGross) this.state.currentRound = null;
    return Boolean(filledGross);
  }

  estimatedRoundTripCosts(plans) {
    return plans.reduce((sum, plan) => {
      const amount = Number(plan.fill.filledNotional || 0);
      return sum + amount * plan.feeRate.rate * 2
        + amount * Math.abs(Number(this.state.market.assets[plan.asset]?.fundingRate || 0)) * 2;
    }, 0);
  }

  addTrade(trade) {
    this.state.tradeCounter += 1;
    this.state.trades.unshift({ id: `trade-${this.state.tradeCounter}`, ...trade });
    if (this.state.trades.length > MAX_TRADES) this.state.trades.length = MAX_TRADES;
  }

  roundNetPnl() {
    const round = this.state.currentRound;
    if (!round) return null;
    let net = Number(round.realizedPnl || 0)
      - Number(round.fees || 0) + Number(round.fundingPnl || 0);
    for (const position of this.state.positions.filter((row) => row.roundId === round.id)) {
      const asset = this.state.market.assets[position.baseAsset];
      if (!asset || asset.stale || !(asset.mark > 0)) return null;
      const closeFee = feeRate(this.state, this.instrumentRows[position.baseAsset], 'TAKER', this.clock()).rate;
      net += positionUnrealized(position, asset.mark)
        - Number(position.quantity) * asset.mark * closeFee;
    }
    return net;
  }

  async closePosition(position, reason) {
    const instrument = this.instrumentRows[position.baseAsset];
    if (!instrument || !(position.quantity > 0)) return;
    const book = await this.freshBook(position.baseAsset);
    const side = position.direction === 'LONG' ? 'SELL' : 'BUY';
    const levels = side === 'BUY' ? book.asks : book.bids;
    const fill = sweepBook(levels, {
      side,
      quantity: position.quantity,
      decimals: Number(instrument.quantity_decimals),
      slippageBps: MAX_SLIPPAGE_BPS,
    });
    if (!(fill.filledQuantity > 0)) {
      position.lastDecision = 'Exit pending; no executable depth within the IOC slippage limit.';
      return;
    }
    const fee = feeRate(this.state, instrument, 'TAKER', this.clock());
    const gross = sign(position.direction) * fill.filledQuantity
      * (fill.averagePrice - position.entryPrice);
    const exitFee = fill.filledNotional * fee.rate;
    position.quantity = Math.max(0, position.quantity - fill.filledQuantity);
    position.realizedPnl += gross;
    position.exitFees += exitFee;
    position.exitNotional = Number(position.exitNotional || 0) + fill.filledNotional;
    position.lastBookAt = book.timestamp;
    position.lastDecision = fill.complete
      ? `Closed by ${reason}.`
      : `Partial close by ${reason}; waiting for fresh depth.`;
    this.state.account.cash += gross - exitFee;
    this.state.account.realizedPnl += gross;
    this.state.account.fees += exitFee;
    const round = this.state.currentRound;
    if (round?.id === position.roundId) {
      round.realizedPnl = Number(round.realizedPnl || 0) + gross;
      round.fees = Number(round.fees || 0) + exitFee;
    }
    this.addTrade({
      positionId: position.id,
      roundId: position.roundId,
      timestamp: this.clock(),
      symbol: position.symbol,
      asset: position.baseAsset,
      direction: position.direction,
      action: 'CLOSE_FILL',
      side,
      quantity: fill.filledQuantity,
      price: fill.averagePrice,
      notional: fill.filledNotional,
      fee: exitFee,
      realizedPnl: gross,
      netPnl: gross - exitFee,
      exitReason: reason,
      orderType: 'REDUCE_ONLY_IOC_MARKETABLE_LIMIT',
      liquidity: 'TAKER',
      feeStatus: fee.status,
      fillStatus: fill.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
      slippageBpsCap: MAX_SLIPPAGE_BPS,
    });
  }

  async closeRound(reason) {
    const round = this.state.currentRound;
    if (!round) return;
    round.status = 'CLOSING';
    round.exitReason = round.exitReason || reason;
    for (const position of [...this.state.positions].filter((row) => row.roundId === round.id)) {
      try {
        await this.closePosition(position, round.exitReason);
      } catch (error) {
        position.lastDecision = `Exit pending: ${error.message}`;
        this.state.execution.lastError = error.message;
      }
    }
    this.state.positions = this.state.positions.filter((position) => position.quantity > EPSILON);
    if (this.state.positions.some((position) => position.roundId === round.id)) return;
    const netPnl = this.roundNetClosed(round.id);
    round.closedAt = this.clock();
    round.netPnl = netPnl;
    round.status = 'CLOSED';
    this.state.rounds.unshift({ ...round });
    if (this.state.rounds.length > MAX_ROUNDS) this.state.rounds.length = MAX_ROUNDS;
    this.event('ROUND_CLOSED', `${round.id} closed by ${round.exitReason}; net P&L ${netPnl == null ? 'unknown' : `$${netPnl.toFixed(2)}`}.`);
    this.state.currentRound = null;
  }

  roundNetClosed(roundId) {
    const round = this.state.currentRound?.id === roundId
      ? this.state.currentRound : this.state.rounds.find((row) => row.id === roundId);
    if (!round) return null;
    return Number(round.realizedPnl || 0) - Number(round.fees || 0)
      + Number(round.fundingPnl || 0);
  }

  shouldCloseRound(signal, stress, account) {
    const round = this.state.currentRound;
    if (!round) return null;
    if (round.exitReason) return round.exitReason;
    if (!stress.ready) return null;
    if (!stress.withinCap) return 'STRESS_CAP';
    const net = this.roundNetPnl();
    if (net == null) return null;
    if (net <= round.stopNetUsd) return 'ROUND_STOP';
    if (net >= round.targetNetUsd) return 'NET_TARGET';
    if (this.clock() - round.openedAt > 12 * 60 * 60 * 1000) return 'MAX_HOLD';
    const candleEnd = Number(signal.candleEnd || signal.btcTrend?.candleEnd || 0);
    if (candleEnd && candleEnd !== round.lastEvaluatedCandleEnd) {
      round.lastEvaluatedCandleEnd = candleEnd;
      const original = String(round.btcDirection || '').includes('LONG') ? 1 : -1;
      if (signal.direction && signal.direction !== original) {
        round.reversalBars += 1;
        round.neutralBars = 0;
      } else if (signal.direction) {
        round.reversalBars = 0;
        round.neutralBars = 0;
      } else if (!signal.direction) {
        round.neutralBars += 1;
        round.reversalBars = 0;
      } else {
        round.reversalBars = 0;
        round.neutralBars = 0;
      }
      if (round.reversalBars >= 2) return 'TREND_REVERSAL';
      if (round.neutralBars >= 3) return 'TREND_NEUTRAL';
    }
    return null;
  }

  async evaluate() {
    const signal = this.signal();
    const account = accountSnapshot(this.state, this.clock());
    const stress = stressMetrics(this.state, account);
    this.state.risk.currentStressLoss = stress.loss;
    this.state.risk.currentStressLossPct = stress.lossPct;
    this.state.risk.stressStatus = !stress.ready ? 'waiting'
      : stress.withinCap ? 'within-cap' : 'over-cap';
    this.state.signals.unshift({
      at: this.clock(),
      ready: signal.ready,
      direction: signal.directionLabel || 'NEUTRAL',
      hedgeAsset: signal.hedgeAsset || null,
      relativeEdge: signal.relativeEdge ?? null,
      reason: signal.reason,
      candleEnd: signal.candleEnd || signal.btcTrend?.candleEnd || null,
      stressLoss: stress.loss,
      stressCap: stress.cap,
    });
    if (this.state.signals.length > MAX_SIGNALS) this.state.signals.length = MAX_SIGNALS;

    if (this.state.currentRound) {
      const exit = this.shouldCloseRound(signal, stress, account);
      if (exit) await this.closeRound(exit);
      return;
    }
    if (this.state.paused) {
      this.state.statusMessage = 'Paper entries paused; open-risk management remains active.';
      return;
    }
    if (!signal.ready || !signal.direction) {
      this.state.statusMessage = signal.reason || 'Waiting for a 5-minute trigger.';
      return;
    }
    if (!stress.ready) {
      this.state.statusMessage = 'Waiting for enough aligned 5-minute history to calculate the shock cap.';
      return;
    }
    const sizing = this.sizeForSignal(signal, account);
    if (!sizing.ok) {
      this.state.statusMessage = sizing.reason;
      this.event('ENTRY_BLOCKED', sizing.reason);
      return;
    }
    await this.openPair(signal, sizing, account);
  }

  async tick() {
    if (this.busy) return this.buildSnapshot();
    this.busy = true;
    try {
      await this.refreshMetadata();
      await this.refreshMarket();
      await this.evaluate();
      this.state.status = 'running';
      if (this.state.currentRound?.status === 'OPEN') {
        this.state.statusMessage = `${this.state.currentRound.btcDirection}; hedged with ${this.state.currentRound.hedgeAsset}. Paper only.`;
      } else if (this.state.currentRound?.status === 'CLOSING') {
        this.state.statusMessage = `Flattening the paper pair: ${this.state.currentRound.exitReason}.`;
      }
      this.state.execution.feeStatus = Object.keys(this.state.execution.feeEstimates).length
        ? 'estimated' : 'live';
      const account = accountSnapshot(this.state, this.clock());
      if (Number.isFinite(account.equity)) {
        this.state.account.peakEquity = Math.max(this.state.account.peakEquity, account.equity);
        const drawdown = this.state.account.peakEquity > 0
          ? (this.state.account.peakEquity - account.equity) / this.state.account.peakEquity : 0;
        this.state.account.maxDrawdown = Math.max(this.state.account.maxDrawdown, drawdown);
        if (this.clock() - this.lastCurveAt >= 30000) {
          this.state.equityCurve.push({
            at: this.clock(),
            equity: account.equity,
            settledEquity: this.state.account.cash,
          });
          if (this.state.equityCurve.length > 10000) this.state.equityCurve.shift();
          this.lastCurveAt = this.clock();
        }
      }
      this.state.execution.lastError = null;
    } catch (error) {
      this.state.status = 'waiting';
      this.state.statusMessage = error.message;
      this.state.execution.lastError = error.message;
      if (this.clock() - this.lastErrorAt > 60000) {
        this.event('FEED_ERROR', error.message);
        this.lastErrorAt = this.clock();
      }
    } finally {
      this.busy = false;
      this.save();
      this.emit();
    }
    return this.buildSnapshot();
  }

  buildSnapshot() {
    const now = this.clock();
    const account = accountSnapshot(this.state, now);
    const stress = stressMetrics(this.state, account);
    const signal = this.state.signals[0] || null;
    return JSON.parse(JSON.stringify({
      mode: 'PAPER_ONLY',
      liveOrderSubmission: false,
      strategy: {
        id: this.state.strategyId,
        name: 'Trend core with cross-asset hedge',
        assets: ASSETS,
        timeframe: '5m entry / 15m context; closed 5m candles',
        entryRule: 'A 5m BTC move of at least 0.5 ATR triggers; 15m momentum adjusts conviction but is not a veto. Hedge with the weaker relative ETH/SOL trend.',
        sizingRule: 'Risk-sized from closed equity; current portfolio stress loss capped at 5% under BTC ±$10,000/hour model.',
        exitRule: '2R net target, 1% equity round stop, two-bar trend reversal, three neutral bars, or 12-hour time stop.',
        leverageRule: 'Use current per-instrument and notional-tier leverage ceiling; position notional remains stress-capped.',
        executionRule: 'Paper IOC marketable-limit sweeps, 25 bps price cap, partial fills, taker fees and funding.',
        noLiveOrders: true,
      },
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      paused: this.state.paused,
      updatedAt: this.state.updatedAt,
      market: this.state.market,
      currentSignal: signal,
      account,
      risk: { ...this.state.risk, stress },
      execution: this.state.execution,
      positions: this.state.positions,
      trades: this.state.trades.slice(0, 100),
      rounds: this.state.rounds.slice(0, 100),
      events: this.state.events.slice(0, 100),
      equityCurve: this.state.equityCurve,
      currentRound: this.state.currentRound,
      historyReset: this.state.historyReset,
      persistence: this.state.persistence,
    }));
  }
}

module.exports = {
  ASSETS,
  MAX_MARK_AGE_MS,
  MAX_BOOK_AGE_MS,
  MAX_SLIPPAGE_BPS,
  FALLBACK_FEES,
  round,
  roundDown,
  instrumentBase,
  maxLeverageForNotional,
  feeRate,
  normalizeBook,
  sweepBook,
  accountSnapshot,
  stressMetrics,
  TrendHedgeBot,
};
