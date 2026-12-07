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
const PAIR_ENTRY_STRESS_CAP_PCT = 0.8;
const PAIR_TRANCHE_STRESS_PCT = 0.08;
const PAIR_MAX_TRANCHES = 10;
const PAIR_SPREAD_STEP_PCT = 0.001;
const PAIR_PROFIT_COST_MULTIPLE = 2;
const PAIR_STOP_COOLDOWN_MS = 5 * 60 * 1000;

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
    marginMode: 'CROSS',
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
  const heldAssets = new Set(state.positions.map((position) => position.baseAsset));
  for (const asset of ['ETH', 'SOL']) {
    const row = state.market.assets[asset];
    if ((!row || !row.betaReady) && (asset === 'ETH' || heldAssets.has(asset))) {
      return { ready: false, loss: null, lossPct: null, cap: null, assetShockPct };
    }
    if (!row?.betaReady) continue;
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
    this.state.strategyRuntime ||= { cooldownUntil: null };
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

  requiredAssets() {
    const assets = new Set(['BTC', 'ETH']);
    for (const position of this.state.positions) {
      if (ASSETS.includes(position.baseAsset)) assets.add(position.baseAsset);
    }
    return [...assets];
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
    const assets = this.requiredAssets();
    if (!force && now - this.lastMetadataAt < 3600000
      && assets.every((asset) => this.instrumentRows[asset])) return;
    const [rows, fees] = await Promise.all([this.api.instruments(), this.api.fees()]);
    if (!Array.isArray(rows)) throw new Error('Polymarket instrument metadata is unavailable.');
    const mapped = {};
    for (const asset of assets) {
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
    this.state.market.instruments = Object.fromEntries(assets.map((asset) => {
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
    for (const asset of assets) {
      feeRate(this.state, mapped[asset], 'TAKER', now);
    }
    this.lastMetadataAt = now;
  }

  async refreshMarket() {
    const now = this.clock();
    const assets = this.requiredAssets();
    const tickers = await this.api.tickers();
    if (!Array.isArray(tickers)) throw new Error('Polymarket mark-price feed is unavailable.');
    const byId = new Map(tickers.map((row) => [String(row.instrument_id), row]));
    const candles = await Promise.all(assets.map((asset) =>
      this.referenceApi.candles(asset, '5m', now, 288)));
    const candleMap = Object.fromEntries(assets.map((asset, index) => [asset, candles[index]]));
    const next = {};
    const tickerTimes = [];
    for (const asset of assets) {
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
    for (const asset of assets.filter((asset) => asset !== 'BTC')) {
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
          const tranche = this.state.currentRound.tranches?.find((row) => row.id === position.trancheId);
          if (tranche) tranche.fundingPnl = Number(tranche.fundingPnl || 0) + payment;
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
    const eth = this.state.market.assets.ETH;
    if (!btc || btc.stale || !(btc.mark > 0) || !eth || eth.stale || !(eth.mark > 0)) {
      return { ready: false, direction: 0, reason: 'Fresh BTC and ETH marks are required.' };
    }
    if (!eth.betaReady || !Number.isFinite(Number(eth.beta))) {
      return { ready: false, direction: 0, reason: 'Rolling BTC/ETH beta is not ready.' };
    }
    const beta = Math.max(0.2, Math.min(1.5, Math.abs(Number(
      this.state.currentRound?.hedgeBeta || eth.beta,
    ))));
    const hedgeRatio = Number(this.state.currentRound?.hedgeRatio) || beta;
    const spread = Math.log(btc.mark) - beta * Math.log(eth.mark);
    const spreadAnchor = Number(this.state.currentRound?.spreadAnchor);
    const spreadPct = Number.isFinite(spreadAnchor) ? Math.expm1(spread - spreadAnchor) : 0;
    const nextAddSpread = Number(this.state.currentRound?.nextAddSpread);
    return {
      ready: true,
      direction: 1,
      directionLabel: 'LONG BTC / SHORT ETH',
      hedgeAsset: 'ETH',
      hedgeDirection: 'SHORT',
      beta,
      hedgeNotionalRatio: hedgeRatio,
      spread,
      spreadPct,
      nextAddSpread,
      nextAddSpreadPct: Number.isFinite(nextAddSpread) && Number.isFinite(spreadAnchor)
        ? Math.expm1(nextAddSpread - spreadAnchor) : null,
      reason: 'Maintain the BTC-long/ETH-short spread. Entries and adds use live relative prices, not candle patterns.',
    };
  }

  stressScenario() {
    const btc = this.state.market.assets.BTC;
    if (!btc || !(btc.mark > 0)) return null;
    const btcShockPct = Number(this.state.risk.shockUsd) / btc.mark;
    const result = { BTC: btcShockPct };
    const heldAssets = new Set(this.state.positions.map((position) => position.baseAsset));
    for (const asset of ['ETH', 'SOL']) {
      const row = this.state.market.assets[asset];
      if (!row?.betaReady && (asset === 'ETH' || heldAssets.has(asset))) return null;
      if (!row?.betaReady) continue;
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
    const currentRound = this.state.currentRound;
    const maxTranches = Math.max(1, Math.floor(
      Number(this.state.risk.maxPairTranches) || PAIR_MAX_TRANCHES,
    ));
    const usedTranches = currentRound
      ? Math.max(
        Number(currentRound.trancheCounter) || 0,
        Array.isArray(currentRound.tranches) ? currentRound.tranches.length : 0,
      )
      : 0;
    if (currentRound && usedTranches >= maxTranches) {
      return { ok: false, reason: `The ${maxTranches}-tranche limit is reached; no additional pair is allowed.` };
    }
    const hedgeRatio = Number(signal.hedgeNotionalRatio);
    const lossPerCoreNotional = shocks.BTC + hedgeRatio * shocks[signal.hedgeAsset];
    if (!(lossPerCoreNotional > 0)) return { ok: false, reason: 'Stress loss per notional is invalid.' };
    const currentStress = stressMetrics(this.state, account);
    if (!currentStress.ready) return { ok: false, reason: 'Current portfolio stress is not ready.' };
    const entryStressCap = account.equity
      * (Number(this.state.risk.pairEntryStressCapPct) || PAIR_ENTRY_STRESS_CAP_PCT);
    const availableStress = Math.max(0, entryStressCap - currentStress.loss);
    const riskBudget = Math.min(
      account.equity * (Number(this.state.risk.pairTrancheStressPct) || PAIR_TRANCHE_STRESS_PCT),
      availableStress,
    );
    if (!(riskBudget > 0)) {
      const capPct = Math.round((entryStressCap / account.equity) * 100);
      return { ok: false, reason: `The ${capPct}% entry stress budget is full; no additional pair tranche is allowed.` };
    }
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

  async openPair(signal, sizing, account, { isAdd = false } = {}) {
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

    const isNewRound = !this.state.currentRound;
    const roundId = isNewRound
      ? `round-${++this.state.roundCounter}` : this.state.currentRound.id;
    const roundRecord = this.state.currentRound || {
      id: roundId,
      openedAt: now,
      startEquity: account.equity,
      shockRiskBudget: account.equity
        * (Number(this.state.risk.pairEntryStressCapPct) || PAIR_ENTRY_STRESS_CAP_PCT),
      stopNetUsd: -(account.equity * Number(this.state.risk.dailyStopPct)),
      btcDirection: 'LONG BTC',
      hedgeAsset: 'ETH',
      hedgeRatio: sizing.hedgeRatio,
      hedgeBeta: signal.beta,
      spreadAnchor: signal.spread,
      spreadStepPct: Number(this.state.risk.pairSpreadStepPct) || PAIR_SPREAD_STEP_PCT,
      nextAddSpread: signal.spread
        - (Number(this.state.risk.pairSpreadStepPct) || PAIR_SPREAD_STEP_PCT),
      estimatedStressLoss: 0,
      realizedPnl: 0,
      fees: 0,
      fundingPnl: 0,
      tranches: [],
      trancheCounter: 0,
      status: 'OPEN',
      exitReason: null,
    };
    if (isNewRound) this.state.currentRound = roundRecord;
    const trancheNumber = Number(roundRecord.trancheCounter || 0) + 1;
    const trancheId = `${roundId}-t${trancheNumber}`;
    const trancheFeeTarget = this.estimatedRoundTripCosts(plans)
      * (Number(this.state.risk.pairProfitCostMultiple) || PAIR_PROFIT_COST_MULTIPLE);
    const tranche = {
      id: trancheId,
      number: trancheNumber,
      openedAt: now,
      spreadAtEntry: signal.spread,
      beta: signal.beta,
      hedgeRatio: sizing.hedgeRatio,
      plannedBtcNotional: sizing.btcNotional,
      plannedHedgeNotional: sizing.hedgeNotional,
      modeledStressLoss: sizing.modeledStressLoss,
      targetNetUsd: trancheFeeTarget,
      realizedPnl: 0,
      fees: 0,
      fundingPnl: 0,
      status: 'OPEN',
      exitReason: null,
      netPnl: null,
    };
    roundRecord.tranches.push(tranche);
    roundRecord.trancheCounter = trancheNumber;
    roundRecord.hedgeRatio = sizing.hedgeRatio;
    roundRecord.hedgeBeta = signal.beta;
    roundRecord.plannedBtcNotional = Number(roundRecord.plannedBtcNotional || 0)
      + sizing.btcNotional;
    roundRecord.plannedHedgeNotional = Number(roundRecord.plannedHedgeNotional || 0)
      + sizing.hedgeNotional;
    roundRecord.estimatedStressLoss = Number(roundRecord.estimatedStressLoss || 0)
      + sizing.modeledStressLoss;
    let filledGross = 0;
    for (const plan of plans) {
      const { fill, asset, instrument, direction, feeRate: fee } = plan;
      if (!(fill.filledQuantity > 0)) continue;
      const entryFee = fill.filledNotional * fee.rate;
      const leverage = asset === 'BTC' ? sizing.btcLeverage : sizing.hedgeLeverage;
      const position = {
        id: `${trancheId}-${asset.toLowerCase()}`,
        roundId,
        trancheId,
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
      tranche.fees += entryFee;
      filledGross += fill.filledNotional;
      this.addTrade({
        positionId: position.id,
        roundId,
        trancheId,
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

    if (!filledGross) {
      roundRecord.tranches = roundRecord.tranches.filter((row) => row.id !== trancheId);
      roundRecord.trancheCounter -= 1;
      if (isNewRound) this.state.currentRound = null;
      return false;
    }
    const actualBtc = this.state.positions.find((position) => position.id === `${trancheId}-btc`);
    const actualHedge = this.state.positions.find((position) => position.id === `${trancheId}-${signal.hedgeAsset.toLowerCase()}`);
    const actualRatio = actualBtc && actualHedge
      ? actualHedge.quantity * this.state.market.assets[signal.hedgeAsset].mark
        / Math.max(EPSILON, actualBtc.quantity * this.state.market.assets.BTC.mark)
      : 0;
    if (!actualBtc || !actualHedge || Math.abs(actualRatio - sizing.hedgeRatio) > 0.2) {
      tranche.status = 'OPEN';
      tranche.exitReason = null;
      tranche.fillMismatch = true;
      roundRecord.riskPauseReason ||= 'PAIR_FILL_MISMATCH';
      roundRecord.riskPausedAt ||= now;
      this.state.strategyRuntime.cooldownUntil = now + PAIR_STOP_COOLDOWN_MS;
      this.event('PAIR_FILL_MISMATCH',
        'A pair tranche did not fill in its intended BTC/ETH ratio; it remains open under profit-only exits and new adds are paused.');
    } else {
      if (isAdd) roundRecord.nextAddSpread -= Number(roundRecord.spreadStepPct || PAIR_SPREAD_STEP_PCT);
      this.event(isAdd ? 'PAIR_TRANCHE_ADDED' : 'PAIR_SEEDED',
        `${isAdd ? 'Added' : 'Opened'} matched tranche ${tranche.number}: LONG BTC / SHORT ETH at ${actualRatio.toFixed(2)}×. Paper only.`);
    }
    const updatedAccount = accountSnapshot(this.state, this.clock());
    const updatedStress = stressMetrics(this.state, updatedAccount);
    this.state.risk.currentStressLoss = updatedStress.loss;
    this.state.risk.currentStressLossPct = updatedStress.lossPct;
    this.state.risk.stressStatus = !updatedStress.ready ? 'waiting'
      : updatedStress.withinCap ? 'within-cap' : 'over-cap';
    if (updatedStress.ready && !updatedStress.withinCap) {
      await this.closeRound('STRESS_CAP');
    }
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

  trancheNetPnl(tranche) {
    if (!tranche) return null;
    let net = Number(tranche.realizedPnl || 0) - Number(tranche.fees || 0)
      + Number(tranche.fundingPnl || 0);
    for (const position of this.state.positions.filter((row) => row.trancheId === tranche.id)) {
      const asset = this.state.market.assets[position.baseAsset];
      if (!asset || asset.stale || !(asset.mark > 0)) return null;
      const closeFee = feeRate(this.state, this.instrumentRows[position.baseAsset], 'TAKER', this.clock()).rate;
      net += positionUnrealized(position, asset.mark)
        - Number(position.quantity) * asset.mark * closeFee;
    }
    return net;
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

  async planTrancheClose(tranche) {
    const positions = this.state.positions
      .filter((row) => row.trancheId === tranche.id && row.quantity > EPSILON);
    if (!positions.length) {
      return { complete: false, reason: 'No open fills are available for a close.' };
    }

    const plans = await Promise.all(positions.map(async (position) => {
      const instrument = this.instrumentRows[position.baseAsset];
      if (!instrument) return { complete: false, reason: `${position.baseAsset} metadata is unavailable.` };
      const book = await this.freshBook(position.baseAsset);
      const side = position.direction === 'LONG' ? 'SELL' : 'BUY';
      const levels = side === 'BUY' ? book.asks : book.bids;
      const fill = sweepBook(levels, {
        side,
        quantity: position.quantity,
        decimals: Number(instrument.quantity_decimals),
        slippageBps: MAX_SLIPPAGE_BPS,
      });
      if (!fill.complete || fill.filledQuantity + EPSILON < position.quantity) {
        return {
          complete: false,
          reason: `Waiting for full ${position.baseAsset} depth; no partial loss exits are sent.`,
        };
      }
      const fee = feeRate(this.state, instrument, 'TAKER', this.clock());
      const gross = sign(position.direction) * fill.filledQuantity
        * (fill.averagePrice - position.entryPrice);
      const exitFee = fill.filledNotional * fee.rate;
      return { complete: true, position, book, side, fill, fee, gross, exitFee };
    }));
    const incomplete = plans.find((plan) => !plan.complete);
    if (incomplete) return { complete: false, reason: incomplete.reason };

    const projectedNet = plans.reduce((net, plan) =>
      net + plan.gross - plan.exitFee,
    Number(tranche.realizedPnl || 0) - Number(tranche.fees || 0)
      + Number(tranche.fundingPnl || 0));
    return { complete: true, plans, projectedNet };
  }

  async closeTranche(tranche, reason) {
    if (!tranche || !this.state.currentRound) return false;
    let plan;
    try {
      plan = await this.planTrancheClose(tranche);
    } catch (error) {
      tranche.status = 'OPEN';
      tranche.exitReason = null;
      tranche.lastDecision = `Waiting for a fresh executable book: ${error.message}`;
      return false;
    }
    const requiredNet = Math.max(0.01, Number(tranche.targetNetUsd) || 0);
    if (!plan.complete || plan.projectedNet + EPSILON < requiredNet) {
      tranche.status = 'OPEN';
      tranche.exitReason = null;
      tranche.lastDecision = plan.reason
        || `Waiting for at least $${requiredNet.toFixed(2)} net after fees and funding.`;
      return false;
    }

    tranche.status = 'CLOSING';
    tranche.exitReason = 'TRANCHE_NET_AFTER_FEES';
    for (const executionPlan of plan.plans) {
      try {
        await this.closePosition(executionPlan.position, tranche.exitReason, executionPlan);
      } catch (error) {
        executionPlan.position.lastDecision = `Exit pending: ${error.message}`;
        this.state.execution.lastError = error.message;
      }
    }
    this.state.positions = this.state.positions.filter((position) => position.quantity > EPSILON);
    if (this.state.positions.some((position) => position.trancheId === tranche.id)) {
      tranche.status = 'OPEN';
      tranche.exitReason = null;
      tranche.lastDecision = 'The full tranche did not close; it remains open until a profitable full-depth exit is available.';
      return false;
    }
    tranche.closedAt = this.clock();
    tranche.status = 'CLOSED';
    tranche.netPnl = Number(tranche.realizedPnl || 0) - Number(tranche.fees || 0)
      + Number(tranche.fundingPnl || 0);
    this.event('PAIR_TRANCHE_CLOSED',
      `Tranche ${tranche.number} closed after a full-depth check; net P&L $${tranche.netPnl.toFixed(2)}.`);
    return true;
  }

  finishRound(reason) {
    const round = this.state.currentRound;
    if (!round) return;
    if (this.state.positions.some((position) => position.roundId === round.id)) return;
    round.closedAt = this.clock();
    round.exitReason = reason;
    round.netPnl = this.roundNetClosed(round.id);
    round.status = 'CLOSED';
    this.state.rounds.unshift({ ...round });
    if (this.state.rounds.length > MAX_ROUNDS) this.state.rounds.length = MAX_ROUNDS;
    this.event('ROUND_CLOSED',
      `${round.id} closed by ${reason}; net P&L ${round.netPnl == null ? 'unknown' : `$${round.netPnl.toFixed(2)}`}.`);
    this.state.currentRound = null;
  }

  async closePosition(position, reason, executionPlan = null) {
    const instrument = this.instrumentRows[position.baseAsset];
    if (!instrument || !(position.quantity > 0)) return;
    const book = executionPlan?.book || await this.freshBook(position.baseAsset);
    const side = executionPlan?.side || (position.direction === 'LONG' ? 'SELL' : 'BUY');
    const levels = side === 'BUY' ? book.asks : book.bids;
    const fill = executionPlan?.fill || sweepBook(levels, {
      side,
      quantity: position.quantity,
      decimals: Number(instrument.quantity_decimals),
      slippageBps: MAX_SLIPPAGE_BPS,
    });
    if (!(fill.filledQuantity > 0)) {
      position.lastDecision = 'Exit pending; no executable depth within the IOC slippage limit.';
      return;
    }
    const fee = executionPlan?.fee || feeRate(this.state, instrument, 'TAKER', this.clock());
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
    const tranche = round?.tranches?.find((row) => row.id === position.trancheId);
    if (tranche) {
      tranche.realizedPnl = Number(tranche.realizedPnl || 0) + gross;
      tranche.fees = Number(tranche.fees || 0) + exitFee;
    }
    this.addTrade({
      positionId: position.id,
      roundId: position.roundId,
      trancheId: position.trancheId || null,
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
    const firstPause = !round.riskPauseReason;
    round.riskPauseReason ||= reason;
    round.riskPausedAt ||= this.clock();
    round.status = 'OPEN';
    round.exitReason = null;
    if (firstPause) {
      this.event('PROFIT_ONLY_RISK_PAUSE',
        `${reason} was reached. New adds are paused; losing tranches remain open until their fee-adjusted profit target is executable.`);
    }
    for (const tranche of [...(round.tranches || [])]) {
      if (tranche.status === 'CLOSED') continue;
      try {
        await this.closeTranche(tranche, 'TRANCHE_NET_AFTER_FEES');
      } catch (error) {
        this.state.execution.lastError = error.message;
      }
    }
    this.state.positions = this.state.positions.filter((position) => position.quantity > EPSILON);
    if (!this.state.positions.some((position) => position.roundId === round.id)) {
      this.finishRound('ALL_TRANCHES_REALIZED');
    }
  }

  roundNetClosed(roundId) {
    const round = this.state.currentRound?.id === roundId
      ? this.state.currentRound : this.state.rounds.find((row) => row.id === roundId);
    if (!round) return null;
    return Number(round.realizedPnl || 0) - Number(round.fees || 0)
      + Number(round.fundingPnl || 0);
  }

  roundRiskPauseReason(stress) {
    const round = this.state.currentRound;
    if (!round) return null;
    if (round.riskPauseReason) return null;
    if (!stress.ready) return null;
    if (!stress.withinCap) return 'STRESS_CAP';
    const net = this.roundNetPnl();
    if (net == null) return null;
    if (net <= round.stopNetUsd) return 'ROUND_STOP';
    if (!Array.isArray(round.tranches) && Number.isFinite(Number(round.targetNetUsd))
      && net >= Number(round.targetNetUsd)) return 'NET_TARGET';
    if (this.clock() - round.openedAt > 12 * 60 * 60 * 1000) return 'MAX_HOLD';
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
      direction: signal.directionLabel || 'WAITING',
      hedgeAsset: signal.hedgeAsset || null,
      relativeEdge: null,
      reason: signal.reason,
      spread: signal.spread ?? null,
      spreadPct: signal.spreadPct ?? null,
      nextAddSpread: this.state.currentRound?.nextAddSpread ?? null,
      nextAddSpreadPct: signal.nextAddSpreadPct ?? null,
      activeTranches: this.state.currentRound?.tranches?.filter((row) => row.status !== 'CLOSED').length || 0,
      stressLoss: stress.loss,
      stressCap: stress.cap,
    });
    if (this.state.signals.length > MAX_SIGNALS) this.state.signals.length = MAX_SIGNALS;

    if (this.state.currentRound) {
      const round = this.state.currentRound;
      if (round.exitReason) {
        round.riskPauseReason ||= round.exitReason;
        round.exitReason = null;
        round.status = 'OPEN';
      }
      const riskPause = this.roundRiskPauseReason(stress);
      if (riskPause) {
        await this.closeRound(riskPause);
        return;
      }
      if (!Array.isArray(round.tranches)) {
        this.state.statusMessage = 'Legacy pair is held; profit-only exits apply and new adds are paused.';
        return;
      }
      for (const tranche of [...round.tranches]) {
        if (tranche.status === 'CLOSING') {
          await this.closeTranche(tranche, tranche.exitReason || 'PAIR_EXIT_PENDING');
          continue;
        }
        if (tranche.status !== 'OPEN') continue;
        const trancheNet = this.trancheNetPnl(tranche);
        if (trancheNet != null && trancheNet >= Number(tranche.targetNetUsd || Infinity)) {
          await this.closeTranche(tranche, 'TRANCHE_NET_AFTER_FEES');
        }
      }
      const openTranches = round.tranches.filter((row) => row.status !== 'CLOSED');
      if (!openTranches.length) {
        this.finishRound('ALL_TRANCHES_REALIZED');
        return;
      }
      if (round.riskPauseReason) {
        this.state.statusMessage = `${round.riskPauseReason} risk pause; no new adds. Open tranches wait for their net-profit exit target.`;
        return;
      }
      if (this.state.paused) {
        this.state.statusMessage = 'New pair adds paused; open tranches remain managed.';
        return;
      }
      const addCooldownUntil = Number(this.state.strategyRuntime?.cooldownUntil || 0);
      if (addCooldownUntil > this.clock()) {
        this.state.statusMessage = `Pair additions paused until ${new Date(addCooldownUntil).toISOString()}.`;
        return;
      }
      if (signal.ready && signal.spread <= Number(round.nextAddSpread)) {
        const maxTranches = Math.max(1, Math.floor(
          Number(this.state.risk.maxPairTranches) || PAIR_MAX_TRANCHES,
        ));
        const usedTranches = Math.max(
          Number(round.trancheCounter) || 0,
          Array.isArray(round.tranches) ? round.tranches.length : 0,
        );
        if (usedTranches >= maxTranches) {
          this.state.statusMessage = `Maximum ${maxTranches} matched tranches used; managing open pairs only.`;
          return;
        }
        const latestAccount = accountSnapshot(this.state, this.clock());
        const sizing = this.sizeForSignal(signal, latestAccount);
        if (!sizing.ok) {
          this.state.statusMessage = sizing.reason;
          this.event('PAIR_ADD_BLOCKED', sizing.reason);
          return;
        }
        await this.openPair(signal, sizing, latestAccount, { isAdd: true });
        return;
      }
      this.state.statusMessage = `BTC/ETH spread active; ${openTranches.length} matched tranche(s) open.`;
      return;
    }
    if (this.state.positions.length) {
      this.state.statusMessage = 'Unmatched saved positions detected; pausing new pair entries for safety.';
      if (this.state.events[0]?.type !== 'ORPHAN_POSITION_GUARD') {
        this.event('ORPHAN_POSITION_GUARD', this.state.statusMessage);
      }
      return;
    }
    if (this.state.paused) {
      this.state.statusMessage = 'Paper pair entries paused.';
      return;
    }
    if (!signal.ready) {
      this.state.statusMessage = signal.reason || 'Waiting for fresh BTC/ETH marks and beta.';
      return;
    }
    if (!stress.ready) {
      this.state.statusMessage = 'Waiting for the BTC/ETH shock model.';
      return;
    }
    const cooldownUntil = Number(this.state.strategyRuntime?.cooldownUntil || 0);
    if (cooldownUntil > this.clock()) {
      this.state.statusMessage = `Pair restart paused until ${new Date(cooldownUntil).toISOString()}.`;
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
        if (Array.isArray(this.state.currentRound.tranches)) {
          const active = this.state.currentRound.tranches.filter((row) => row.status !== 'CLOSED').length;
          const used = Math.max(
            Number(this.state.currentRound.trancheCounter) || 0,
            this.state.currentRound.tranches.length,
          );
          const max = Math.max(1, Math.floor(
            Number(this.state.risk.maxPairTranches) || PAIR_MAX_TRANCHES,
          ));
          this.state.statusMessage = `LONG BTC / SHORT ETH · ${used}/${max} pairs used · ${active} open · cross margin · paper only.`;
        } else {
          this.state.statusMessage = `Managing pre-update ${this.state.currentRound.btcDirection}, hedge ${this.state.currentRound.hedgeAsset}; no new adds.`;
        }
      } else if (this.state.currentRound?.status === 'CLOSING') {
        this.state.statusMessage = `Closing the paper BTC/ETH pair: ${this.state.currentRound.exitReason}.`;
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
        id: 'anyclaw-btc-eth-paired-spread-v1',
        name: 'BTC/ETH paired spread grid',
        marginMode: 'CROSS',
        maxTranches: PAIR_MAX_TRANCHES,
        assets: ['BTC', 'ETH'],
        timeframe: 'Live mark-price spread; no candle-direction trigger',
        entryRule: 'Seed a matched LONG BTC / SHORT ETH pair when marks and rolling beta are ready; add up to 10 total matched tranches every 0.1% adverse spread move.',
        sizingRule: 'Each tranche uses up to 8% of equity in modeled shock risk; the aggregate entry budget and hard stress guard are both 80%.',
        exitRule: 'Close a tranche only after a full-depth paper sweep is projected to meet its net target (at least 2× estimated round-trip costs) after fees and funding. Loss-stop, stress-cap, fill-mismatch and 12-hour conditions pause new adds; they never force-close an unprofitable tranche. Unprofitable positions may remain open indefinitely.',
        leverageRule: 'Use current per-instrument and notional-tier leverage ceiling; position notional remains stress-capped.',
        executionRule: 'Paper IOC marketable-limit sweeps, 25 bps price cap, matched BTC/ETH fill validation, taker fees and funding.',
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
