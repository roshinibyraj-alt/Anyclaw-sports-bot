'use strict';

const {
  MAX_MARK_AGE_MS,
  MAX_BOOK_AGE_MS,
  MAX_SLIPPAGE_BPS,
  feeRate,
  maxLeverageForNotional,
  normalizeBook,
  sweepBook,
  accountSnapshot,
} = require('./trend-hedge-bot');
const { STRATEGY_ID } = require('./perps-storage');

const ASSET = 'BTC';
const LEVERAGE = 50;
const INITIAL_MARGIN_PCT = 0.01;
const ADVERSE_STEP_PCT = 0.005;
const TAKE_PROFIT_PCT = 0.01;
const MAX_TOTAL_ENTRIES = 7;
const MAX_MARGIN_USE_PCT = 0.8;
const EPSILON = 1e-9;

function directionSign(direction) {
  return direction === 'LONG' ? 1 : -1;
}

function adverseTriggerPrice(referencePrice, direction, stepPct = ADVERSE_STEP_PCT) {
  if (!(Number(referencePrice) > 0)) return null;
  return Number(referencePrice) * (direction === 'LONG' ? 1 - stepPct : 1 + stepPct);
}

function takeProfitPrice(averageEntryPrice, direction, targetPct = TAKE_PROFIT_PCT) {
  if (!(Number(averageEntryPrice) > 0)) return null;
  return Number(averageEntryPrice) * (direction === 'LONG' ? 1 + targetPct : 1 - targetPct);
}

function targetMarginForEntry(baseMarginUsd, entryNumber) {
  if (!(Number(baseMarginUsd) > 0) || !Number.isInteger(Number(entryNumber)) || entryNumber < 1) {
    return null;
  }
  return Number(baseMarginUsd) * (2 ** (Number(entryNumber) - 1));
}

class BtcMartingaleBot {
  constructor({ api, store, clock = Date.now, intervalMs = 15000 } = {}) {
    if (!api || !store) throw new Error('Perps API and ledger store are required.');
    this.api = api;
    this.store = store;
    this.clock = clock;
    this.intervalMs = Math.max(5000, Number(intervalMs) || 15000);
    this.state = store.load();
    this.state.strategyRuntime ||= { nextDirection: 'LONG', cycleCounter: 0 };
    this.state.strategyRuntime.nextDirection ||= 'LONG';
    this.state.execution ||= {};
    this.state.execution.orderModel = 'Paper IOC marketable-limit sweeps of visible BTC Perps depth';
    this.state.execution.lastBooks ||= {};
    this.state.market ||= { assets: {}, instruments: {}, feedStatus: 'waiting', referenceStatus: 'waiting' };
    this.instrumentRow = null;
    this.busy = false;
    this.timer = null;
    this.publish = null;
    this.lastCurveAt = 0;
    this.lastMetadataAt = 0;
    this.lastErrorAt = 0;
  }

  save() {
    try {
      this.store.save(this.state);
      this.state.persistence ||= {};
      this.state.persistence.error = null;
      this.state.persistence.lastSavedAt = this.clock();
    } catch (error) {
      this.state.persistence ||= {};
      this.state.persistence.error = error.message;
      this.event('PERSISTENCE_ERROR', error.message);
    }
  }

  event(type, message, extra = {}) {
    this.state.events ||= [];
    this.state.events.unshift({ at: this.clock(), type, message, ...extra });
    if (this.state.events.length > 300) this.state.events.length = 300;
  }

  emit() {
    this.publish?.(this.buildSnapshot());
  }

  setPaused(paused) {
    this.state.paused = Boolean(paused);
    this.event(paused ? 'PAPER_PAUSED' : 'PAPER_RESUMED',
      paused
        ? 'New paper entries are paused; take-profit exits remain active.'
        : 'Paper martingale entries resumed.');
    this.save();
    this.emit();
  }

  async initialize() {
    this.state.status = 'starting';
    this.state.statusMessage = 'Loading BTC perpetual market metadata and prices.';
    this.state.persistence ||= { enabled: true, error: null, lastSavedAt: null };
    await this.tick();
    return this.state;
  }

  start(publish = () => {}) {
    this.publish = publish;
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(error => this.handleError(error));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.save();
  }

  handleError(error) {
    this.state.status = 'waiting';
    this.state.statusMessage = error?.message || 'BTC market data is unavailable.';
    this.state.execution.lastError = this.state.statusMessage;
    if (this.clock() - this.lastErrorAt > 60000) {
      this.event('FEED_ERROR', this.state.statusMessage);
      this.lastErrorAt = this.clock();
    }
    this.save();
    this.emit();
  }

  async refreshMetadata(force = false) {
    if (!force && this.instrumentRow && this.clock() - this.lastMetadataAt < 3600000) return;
    const [rows, fees] = await Promise.all([this.api.instruments(), this.api.fees()]);
    if (!Array.isArray(rows)) throw new Error('Polymarket Perps instrument metadata is unavailable.');
    const row = rows.find(item => item.instrument_type === 'perpetual'
      && item.category === 'crypto'
      && String(item.base_asset || item.symbol || '').split('-')[0].trim().toUpperCase() === ASSET
      && String(item.symbol || '').toUpperCase() === 'BTC-USD'
      && !item.close_only && !item.post_only);
    if (!row || !(Number(row.max_leverage) > 0)
      || !(Number(row.min_notional) > 0)
      || !Number.isInteger(Number(row.quantity_decimals))
      || !Number.isInteger(Number(row.price_decimals))) {
      throw new Error('BTC-USD perpetual contract metadata is unavailable or invalid.');
    }

    this.instrumentRow = row;
    this.state.market.instruments = {
      BTC: {
        id: Number(row.instrument_id),
        instrumentId: Number(row.instrument_id),
        symbol: row.symbol,
        baseAsset: ASSET,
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
      },
    };
    this.state.execution.feeSchedule = Array.isArray(fees?.fee_schedule)
      ? fees.fee_schedule : [];
    this.state.execution.feeEstimates ||= {};
    const fee = feeRate(this.state, this.state.market.instruments.BTC, 'TAKER', this.clock());
    this.state.execution.configuredLeverage = {
      BTC: Math.min(LEVERAGE, Number(row.max_leverage)),
    };
    this.state.execution.feeStatus = fee.status;
    this.lastMetadataAt = this.clock();
  }

  async refreshMarket() {
    const now = this.clock();
    const tickers = await this.api.tickers();
    if (!Array.isArray(tickers)) throw new Error('Polymarket BTC Perps mark feed is unavailable.');
    const instrument = this.instrumentRow;
    const ticker = tickers.find(item =>
      String(item.instrument_id) === String(instrument.instrument_id));
    const mark = Number(ticker?.mark_price);
    const markAt = Number(ticker?.timestamp);
    if (!(mark > 0) || !Number.isFinite(markAt)
      || markAt > now + 2000 || now - markAt > MAX_MARK_AGE_MS) {
      throw new Error('BTC perpetual mark is missing, stale, or future-dated.');
    }
    const fundingRate = Number(ticker.funding_rate);
    const nextFundingAt = Number(ticker.next_funding);
    this.state.market.assets = {
      BTC: {
        mark,
        markAt,
        stale: false,
        fundingRate: Number.isFinite(fundingRate) ? fundingRate : null,
        nextFundingAt: Number.isFinite(nextFundingAt) ? nextFundingAt : null,
      },
    };
    this.state.market.spot = {};
    this.state.market.spotProvider = null;
    this.state.market.asOf = now;
    this.state.market.referenceAsOf = markAt;
    this.state.market.feedStatus = 'connected';
    this.state.market.referenceStatus = 'connected';
    this.state.execution.latencyMs = Math.max(0, now - markAt);
    this.state.execution.lastError = null;
    this.applyFunding(now);
  }

  applyFunding(now) {
    const position = this.state.positions.find(row =>
      row.baseAsset === ASSET && Number(row.quantity) > EPSILON);
    if (!position) return;
    const asset = this.state.market.assets.BTC;
    const instrument = this.state.market.instruments.BTC;
    const intervalMs = { '1h': 3600000, '4h': 14400000, '8h': 28800000 }[
      instrument?.fundingInterval
    ] || 3600000;
    const previous = position.fundingQuote;
    if (previous && Number(previous.nextFundingAt) > 0
      && now >= Number(previous.nextFundingAt)
      && Number(previous.nextFundingAt) > Number(position.lastFundingAt || 0)) {
      const periods = Math.min(24,
        Math.floor((now - Number(previous.nextFundingAt)) / intervalMs) + 1);
      const mark = Number(asset?.mark) || Number(position.mark) || Number(position.entryPrice);
      const payment = -directionSign(position.direction) * Number(position.quantity) * mark
        * Number(previous.rate) * Number(instrument?.fundingMultiplier || 1) * periods;
      this.state.account.cash += payment;
      this.state.account.fundingPnl += payment;
      position.fundingPnl = Number(position.fundingPnl || 0) + payment;
      const cycle = this.state.currentRound;
      if (cycle?.id === position.roundId) {
        cycle.fundingPnl = Number(cycle.fundingPnl || 0) + payment;
      }
      position.lastFundingAt = Number(previous.nextFundingAt) + (periods - 1) * intervalMs;
      this.event('FUNDING_ESTIMATE',
        `BTC ${payment >= 0 ? '+' : ''}$${payment.toFixed(4)} funding estimate at the published funding time.`);
    }
    if (Number.isFinite(Number(asset?.fundingRate))
      && Number.isFinite(Number(asset?.nextFundingAt))) {
      position.fundingQuote = {
        rate: Number(asset.fundingRate),
        nextFundingAt: Number(asset.nextFundingAt),
        observedAt: Number(asset.markAt),
      };
    }
  }

  marketReady() {
    const asset = this.state.market.assets?.BTC;
    const instrument = this.state.market.instruments?.BTC;
    return Boolean(asset && !asset.stale && Number(asset.mark) > 0
      && this.clock() - Number(asset.markAt) <= MAX_MARK_AGE_MS
      && instrument);
  }

  async freshBook() {
    const instrument = this.instrumentRow;
    if (!instrument) throw new Error('BTC-USD perpetual metadata is unavailable.');
    const raw = await this.api.book(instrument.instrument_id);
    const book = normalizeBook(raw, instrument.instrument_id, this.clock());
    this.state.execution.lastBooks.BTC = {
      timestamp: book.timestamp,
      bestBid: book.bids[0]?.price ?? null,
      bestAsk: book.asks[0]?.price ?? null,
    };
    return book;
  }

  marginFor(notional) {
    const instrument = this.instrumentRow;
    const leverage = maxLeverageForNotional(instrument, notional);
    if (leverage < LEVERAGE) {
      return {
        ok: false,
        reason: `BTC notional tier permits ${leverage || 0}×, below the requested ${LEVERAGE}×.`,
      };
    }
    const meta = this.state.market.instruments.BTC;
    if (notional + EPSILON < Number(meta.minNotional)) {
      return { ok: false, reason: 'BTC order is below the contract minimum notional.' };
    }
    if (Number(meta.maxMarketNotional) > 0 && notional > Number(meta.maxMarketNotional)) {
      return { ok: false, reason: 'BTC order exceeds the current market notional limit.' };
    }
    return { ok: true, margin: notional / LEVERAGE, leverage: LEVERAGE };
  }

  canUseMargin(additionalMargin) {
    const account = accountSnapshot(this.state, this.clock());
    const equity = Number(account.equity);
    if (!(equity > 0)) return { ok: false, reason: 'Paper equity is not positive.' };
    const total = Number(account.initialMargin || 0) + additionalMargin;
    const cap = equity * MAX_MARGIN_USE_PCT;
    if (total > cap + EPSILON) {
      return {
        ok: false,
        reason: `The 80% cross-margin guard blocks this entry; projected margin is $${total.toFixed(2)} of $${equity.toFixed(2)} equity.`,
      };
    }
    if (Number(account.freeMarginEstimate) < additionalMargin) {
      return { ok: false, reason: 'Estimated BTC cross margin is insufficient for this entry.' };
    }
    return { ok: true };
  }

  nextCycleId() {
    this.state.roundCounter = Number(this.state.roundCounter || 0) + 1;
    return `btc-martingale-${this.state.roundCounter}`;
  }

  async startCycle() {
    if (this.state.paused) {
      this.state.statusMessage = 'Paper entries are paused.';
      return false;
    }
    if (!this.marketReady()) {
      this.state.statusMessage = 'Waiting for fresh BTC Perps marks before starting a cycle.';
      return false;
    }
    const account = accountSnapshot(this.state, this.clock());
    if (!(Number(account.equity) > 0)) {
      this.state.statusMessage = 'New BTC cycle blocked because paper equity is not positive.';
      return false;
    }
    const direction = this.state.strategyRuntime.nextDirection === 'SHORT' ? 'SHORT' : 'LONG';
    const baseMarginUsd = Number(account.equity) * INITIAL_MARGIN_PCT;
    const cycle = {
      id: this.nextCycleId(),
      openedAt: this.clock(),
      closedAt: null,
      status: 'OPEN',
      direction,
      asset: ASSET,
      startEquity: Number(account.equity),
      baseMarginUsd,
      leverage: LEVERAGE,
      adverseStepPct: ADVERSE_STEP_PCT,
      takeProfitPct: TAKE_PROFIT_PCT,
      maxTotalEntries: MAX_TOTAL_ENTRIES,
      entryCount: 0,
      lastEntryReferencePrice: null,
      nextEntryMarginUsd: baseMarginUsd,
      realizedPnl: 0,
      fees: 0,
      fundingPnl: 0,
      takeProfitTriggeredAt: null,
      lastDecision: null,
    };
    this.state.currentRound = cycle;
    this.event('MARTINGALE_CYCLE_STARTED',
      `Started ${direction} BTC: ${INITIAL_MARGIN_PCT * 100}% of paper equity ($${baseMarginUsd.toFixed(2)}) as initial margin at ${LEVERAGE}×.`);
    return this.openEntry();
  }

  async openEntry() {
    const cycle = this.state.currentRound;
    if (!cycle || cycle.entryCount >= MAX_TOTAL_ENTRIES) return false;
    const entryNumber = cycle.entryCount + 1;
    const targetMarginUsd = targetMarginForEntry(cycle.baseMarginUsd, entryNumber);
    const targetNotional = targetMarginUsd * LEVERAGE;
    const sizing = this.marginFor(targetNotional);
    if (!sizing.ok) {
      cycle.lastDecision = sizing.reason;
      this.state.statusMessage = sizing.reason;
      this.event('MARTINGALE_ENTRY_BLOCKED', sizing.reason, { entryNumber });
      return false;
    }
    const guard = this.canUseMargin(sizing.margin);
    if (!guard.ok) {
      cycle.lastDecision = guard.reason;
      this.state.statusMessage = guard.reason;
      this.event('MARTINGALE_ENTRY_BLOCKED', guard.reason, { entryNumber, targetMarginUsd });
      return false;
    }

    const book = await this.freshBook();
    const side = cycle.direction === 'LONG' ? 'BUY' : 'SELL';
    const fill = sweepBook(side === 'BUY' ? book.asks : book.bids, {
      side,
      notional: targetNotional,
      decimals: Number(this.instrumentRow.quantity_decimals),
      slippageBps: MAX_SLIPPAGE_BPS,
    });
    if (!(fill.filledQuantity > 0)) {
      const message = `BTC entry ${entryNumber}/${MAX_TOTAL_ENTRIES} is waiting for executable visible book depth inside the 25 bps limit.`;
      cycle.lastDecision = message;
      this.state.statusMessage = message;
      this.event('MARTINGALE_ENTRY_WAITING', message, { entryNumber });
      return false;
    }

    const fee = feeRate(this.state, this.state.market.instruments.BTC, 'TAKER', this.clock());
    const entryFee = fill.filledNotional * fee.rate;
    const mark = Number(this.state.market.assets.BTC.mark);
    const position = this.state.positions.find(row =>
      row.roundId === cycle.id && row.baseAsset === ASSET);
    if (position) {
      const nextQuantity = position.quantity + fill.filledQuantity;
      position.entryPrice = ((position.entryPrice * position.quantity)
        + (fill.averagePrice * fill.filledQuantity)) / nextQuantity;
      position.quantity = nextQuantity;
      position.initialQuantity += fill.filledQuantity;
      position.entryNotional += fill.filledNotional;
      position.entryFee += entryFee;
      position.addCount += 1;
      position.mark = mark;
      position.markAt = this.state.market.assets.BTC.markAt;
      position.lastBookAt = book.timestamp;
      position.estimatedFee ||= fee.status === 'estimated';
    } else {
      this.state.positions.push({
        id: `${cycle.id}-btc`,
        roundId: cycle.id,
        instrumentId: Number(this.instrumentRow.instrument_id),
        symbol: 'BTC-USD',
        baseAsset: ASSET,
        direction: cycle.direction,
        quantity: fill.filledQuantity,
        initialQuantity: fill.filledQuantity,
        entryAt: this.clock(),
        entryPrice: fill.averagePrice,
        entryNotional: fill.filledNotional,
        entryFee,
        exitFees: 0,
        realizedPnl: 0,
        fundingPnl: 0,
        mark,
        markAt: this.state.market.assets.BTC.markAt,
        leverage: LEVERAGE,
        fundingQuote: {
          rate: Number(this.state.market.assets.BTC.fundingRate) || 0,
          nextFundingAt: Number(this.state.market.assets.BTC.nextFundingAt) || null,
          observedAt: this.state.market.assets.BTC.markAt,
        },
        lastFundingAt: 0,
        lastBookAt: book.timestamp,
        estimatedFee: fee.status === 'estimated',
        addCount: 0,
      });
    }

    cycle.entryCount = entryNumber;
    cycle.lastEntryPrice = fill.averagePrice;
    cycle.lastEntryReferencePrice = fill.averagePrice;
    cycle.lastEntryMarginUsd = targetMarginUsd;
    cycle.nextEntryMarginUsd = targetMarginUsd * 2;
    cycle.lastDecision = fill.complete
      ? `Filled martingale entry ${entryNumber}/${MAX_TOTAL_ENTRIES}.`
      : `Partial fill on martingale entry ${entryNumber}/${MAX_TOTAL_ENTRIES}; IOC remainder expired.`;
    cycle.averageEntryPrice = this.state.positions.find(row => row.roundId === cycle.id)?.entryPrice;
    cycle.takeProfitPrice = takeProfitPrice(cycle.averageEntryPrice, cycle.direction);
    cycle.nextAddPrice = entryNumber < MAX_TOTAL_ENTRIES
      ? adverseTriggerPrice(fill.averagePrice, cycle.direction) : null;
    cycle.fees += entryFee;
    this.state.account.cash -= entryFee;
    this.state.account.fees += entryFee;

    this.state.tradeCounter = Number(this.state.tradeCounter || 0) + 1;
    this.state.trades.unshift({
      id: `trade-${this.state.tradeCounter}`,
      positionId: `${cycle.id}-btc`,
      roundId: cycle.id,
      timestamp: this.clock(),
      symbol: 'BTC-USD',
      asset: ASSET,
      direction: cycle.direction,
      action: entryNumber === 1 ? 'OPEN_FILL' : 'MARTINGALE_ADD',
      entryNumber,
      maxEntries: MAX_TOTAL_ENTRIES,
      side,
      quantity: fill.filledQuantity,
      price: fill.averagePrice,
      notional: fill.filledNotional,
      targetMarginUsd,
      targetNotionalUsd: targetNotional,
      fee: entryFee,
      realizedPnl: 0,
      netPnl: -entryFee,
      orderType: 'IOC_MARKETABLE_LIMIT',
      liquidity: 'TAKER',
      feeStatus: fee.status,
      fillStatus: fill.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
      slippageBpsCap: MAX_SLIPPAGE_BPS,
      triggerMark: mark,
      reason: entryNumber === 1
        ? `Initial ${cycle.direction.toLowerCase()} entry; 1% of cycle-start equity as margin at 50×.`
        : `Adverse BTC mark step reached; doubled the previous target margin to $${targetMarginUsd.toFixed(2)}.`,
    });
    if (this.state.trades.length > 1500) this.state.trades.length = 1500;
    this.state.execution.feeStatus = fee.status;
    this.state.statusMessage = `${cycle.direction} BTC entry ${entryNumber}/${MAX_TOTAL_ENTRIES} filled $${fill.filledNotional.toFixed(2)} notional at ${fill.averagePrice.toFixed(2)}; TP ${cycle.takeProfitPrice.toFixed(2)}.`;
    this.event(entryNumber === 1 ? 'BTC_INITIAL_ENTRY_FILLED' : 'BTC_MARTINGALE_ADD_FILLED',
      this.state.statusMessage,
      { cycleId: cycle.id, entryNumber, marginUsd: targetMarginUsd, notionalUsd: fill.filledNotional });
    return true;
  }

  async closeAtTakeProfit() {
    const cycle = this.state.currentRound;
    const position = this.state.positions.find(row =>
      row.roundId === cycle?.id && row.baseAsset === ASSET);
    if (!cycle || !position || !(position.quantity > EPSILON)) return false;
    const book = await this.freshBook();
    const side = position.direction === 'LONG' ? 'SELL' : 'BUY';
    const fill = sweepBook(side === 'BUY' ? book.asks : book.bids, {
      side,
      quantity: position.quantity,
      decimals: Number(this.instrumentRow.quantity_decimals),
      slippageBps: MAX_SLIPPAGE_BPS,
    });
    if (!(fill.filledQuantity > 0)) {
      cycle.lastDecision = 'Take-profit is triggered; waiting for executable visible BTC book depth.';
      this.state.statusMessage = cycle.lastDecision;
      return false;
    }

    const fee = feeRate(this.state, this.state.market.instruments.BTC, 'TAKER', this.clock());
    const gross = directionSign(position.direction) * fill.filledQuantity
      * (fill.averagePrice - position.entryPrice);
    const exitFee = fill.filledNotional * fee.rate;
    position.quantity = Math.max(0, position.quantity - fill.filledQuantity);
    position.realizedPnl += gross;
    position.exitFees += exitFee;
    position.exitNotional = Number(position.exitNotional || 0) + fill.filledNotional;
    position.lastBookAt = book.timestamp;
    position.lastExitPrice = fill.averagePrice;
    this.state.account.cash += gross - exitFee;
    this.state.account.realizedPnl += gross;
    this.state.account.fees += exitFee;
    cycle.realizedPnl += gross;
    cycle.fees += exitFee;

    this.state.tradeCounter = Number(this.state.tradeCounter || 0) + 1;
    this.state.trades.unshift({
      id: `trade-${this.state.tradeCounter}`,
      positionId: position.id,
      roundId: cycle.id,
      timestamp: this.clock(),
      symbol: 'BTC-USD',
      asset: ASSET,
      direction: position.direction,
      action: 'CLOSE_FILL',
      entryNumber: cycle.entryCount,
      side,
      quantity: fill.filledQuantity,
      price: fill.averagePrice,
      notional: fill.filledNotional,
      fee: exitFee,
      realizedPnl: gross,
      netPnl: gross - exitFee,
      exitReason: 'TAKE_PROFIT',
      orderType: 'REDUCE_ONLY_IOC_MARKETABLE_LIMIT',
      liquidity: 'TAKER',
      feeStatus: fee.status,
      fillStatus: fill.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
      slippageBpsCap: MAX_SLIPPAGE_BPS,
      reason: `${position.direction} BTC take-profit at 1% favorable move from weighted average entry.`,
    });
    if (this.state.trades.length > 1500) this.state.trades.length = 1500;
    this.state.execution.feeStatus = fee.status;

    if (position.quantity <= 10 ** -Number(this.instrumentRow.quantity_decimals) / 2) {
      position.quantity = 0;
      this.state.positions = this.state.positions.filter(row => row.quantity > EPSILON);
      cycle.closedAt = this.clock();
      cycle.status = 'CLOSED';
      cycle.exitReason = 'TAKE_PROFIT';
      cycle.exitPrice = fill.averagePrice;
      cycle.netPnl = cycle.realizedPnl - cycle.fees + cycle.fundingPnl;
      cycle.averageEntryPrice = position.entryPrice;
      cycle.takeProfitPrice = takeProfitPrice(position.entryPrice, position.direction);
      this.state.rounds.unshift({ ...cycle });
      if (this.state.rounds.length > 500) this.state.rounds.length = 500;
      this.state.strategyRuntime.nextDirection = position.direction === 'LONG' ? 'SHORT' : 'LONG';
      this.event('BTC_CYCLE_TAKE_PROFIT',
        `${cycle.id} closed at take-profit; net cycle P&L $${cycle.netPnl.toFixed(2)}. Next cycle starts ${this.state.strategyRuntime.nextDirection}.`,
        { cycleId: cycle.id, netPnl: cycle.netPnl, nextDirection: this.state.strategyRuntime.nextDirection });
      this.state.currentRound = null;
      return true;
    }

    cycle.lastDecision = `Take-profit is triggered; ${position.quantity.toFixed(5)} BTC remains after a partial exit.`;
    this.state.statusMessage = cycle.lastDecision;
    this.event('BTC_TAKE_PROFIT_PARTIAL',
      cycle.lastDecision, { cycleId: cycle.id, remainingQuantity: position.quantity });
    return false;
  }

  async evaluate() {
    if (!this.marketReady()) {
      this.state.statusMessage = 'Waiting for a fresh BTC perpetual mark.';
      return;
    }
    const cycle = this.state.currentRound;
    const position = this.state.positions.find(row =>
      row.roundId === cycle?.id && row.baseAsset === ASSET);

    if (cycle && cycle.entryCount === 0) {
      if (this.state.paused) {
        this.state.statusMessage = 'Paper entries are paused.';
        return;
      }
      await this.openEntry();
      return;
    }

    if (cycle && position && position.quantity > EPSILON) {
      const mark = Number(this.state.market.assets.BTC.mark);
      const target = takeProfitPrice(position.entryPrice, position.direction);
      const takeProfitHit = position.direction === 'LONG' ? mark >= target : mark <= target;
      if (cycle.takeProfitTriggeredAt || takeProfitHit) {
        cycle.takeProfitTriggeredAt ||= this.clock();
        await this.closeAtTakeProfit();
        if (this.state.currentRound) return;
      }
    }

    if (!this.state.currentRound) {
      if (!this.state.paused) await this.startCycle();
      else this.state.statusMessage = 'Paper entries are paused; waiting for resume.';
      return;
    }

    const active = this.state.currentRound;
    if (this.state.paused) {
      this.state.statusMessage = 'New martingale entries are paused; take-profit exits remain active.';
      return;
    }
    if (active.entryCount >= MAX_TOTAL_ENTRIES) {
      this.state.statusMessage = `BTC ${active.direction.toLowerCase()} cycle has reached the ${MAX_TOTAL_ENTRIES}-entry maximum; holding for its 1% take-profit.`;
      return;
    }
    const currentMark = Number(this.state.market.assets.BTC.mark);
    const trigger = adverseTriggerPrice(active.lastEntryReferencePrice, active.direction);
    const adverse = active.direction === 'LONG'
      ? currentMark <= trigger : currentMark >= trigger;
    if (!adverse) {
      this.state.statusMessage = `${active.direction} BTC cycle ${active.entryCount}/${MAX_TOTAL_ENTRIES}; next doubled entry at ${trigger.toFixed(2)}, TP at ${takeProfitPrice(position?.entryPrice, active.direction)?.toFixed(2) || '—'}.`;
      return;
    }
    await this.openEntry();
  }

  estimateLiquidationPrice() {
    const position = this.state.positions.find(row =>
      row.baseAsset === ASSET && Number(row.quantity) > EPSILON);
    const currentMark = Number(this.state.market.assets?.BTC?.mark);
    if (!position) return { available: false, reason: 'No open BTC position.' };
    if (!(currentMark > 0) || !this.state.market.instruments?.BTC) {
      return { available: false, reason: 'Waiting for current BTC market data.' };
    }
    const instrument = this.instrumentRow;
    const leverage = maxLeverageForNotional(instrument, position.quantity * currentMark);
    if (!(leverage > 0)) return { available: false, reason: 'Current BTC leverage tier is unavailable.' };
    const takerFee = feeRate(this.state, this.state.market.instruments.BTC, 'TAKER', this.clock()).rate;
    const liquidationFee = Number(instrument.liquidation_fee) || 0;
    const headroom = price => {
      const notional = position.quantity * price;
      const equity = Number(this.state.account.cash)
        + directionSign(position.direction) * position.quantity * (price - position.entryPrice)
        - notional * takerFee;
      const requirement = notional * (1 / leverage + liquidationFee);
      return equity - requirement;
    };
    const current = headroom(currentMark);
    if (current <= 0) {
      return { available: true, estimatedPrice: currentMark, distancePct: 0, modelOnly: true };
    }
    let safe = currentMark;
    let breach = position.direction === 'LONG' ? currentMark * 1e-10 : currentMark * 2;
    if (position.direction === 'LONG') {
      if (headroom(breach) > 0) return { available: false, reason: 'No model threshold before BTC reaches zero.' };
    } else {
      for (let i = 0; headroom(breach) > 0 && i < 40; i += 1) breach *= 2;
      if (headroom(breach) > 0) return { available: false, reason: 'No model threshold in supported range.' };
    }
    for (let i = 0; i < 80; i += 1) {
      const mid = (safe + breach) / 2;
      const positive = headroom(mid) > 0;
      if (position.direction === 'LONG' ? positive : positive) safe = mid;
      else breach = mid;
    }
    const price = (safe + breach) / 2;
    return {
      available: true,
      estimatedPrice: Number(price.toFixed(Number(instrument.price_decimals) || 2)),
      distancePct: Math.abs(price - currentMark) / currentMark,
      direction: position.direction,
      modelOnly: true,
    };
  }

  async tick() {
    if (this.busy) return this.buildSnapshot();
    this.busy = true;
    try {
      await this.refreshMetadata();
      await this.refreshMarket();
      await this.evaluate();
      this.state.status = 'running';
      this.state.execution.lastError = null;
      const account = accountSnapshot(this.state, this.clock());
      if (Number.isFinite(account.equity)) {
        this.state.account.peakEquity = Math.max(Number(this.state.account.peakEquity) || 0, account.equity);
        const drawdown = this.state.account.peakEquity > 0
          ? (this.state.account.peakEquity - account.equity) / this.state.account.peakEquity : 0;
        this.state.account.maxDrawdown = Math.max(Number(this.state.account.maxDrawdown) || 0, drawdown);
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
    } catch (error) {
      this.state.status = 'waiting';
      this.state.statusMessage = error.message || 'BTC market data is unavailable.';
      this.state.execution.lastError = this.state.statusMessage;
      this.state.market.feedStatus ||= 'waiting';
      if (this.clock() - this.lastErrorAt > 60000) {
        this.event('FEED_ERROR', this.state.statusMessage);
        this.lastErrorAt = this.clock();
      }
    } finally {
      this.busy = false;
      this.save();
      this.emit();
    }
    return this.buildSnapshot();
  }

  currentSignal() {
    const cycle = this.state.currentRound;
    const position = this.state.positions.find(row => row.roundId === cycle?.id);
    const mark = Number(this.state.market.assets?.BTC?.mark);
    const nextAddMark = cycle?.entryCount > 0 && cycle.entryCount < MAX_TOTAL_ENTRIES
      ? adverseTriggerPrice(cycle.lastEntryReferencePrice, cycle.direction) : null;
    return {
      ready: this.marketReady(),
      direction: cycle?.direction || this.state.strategyRuntime.nextDirection || 'LONG',
      mark: Number.isFinite(mark) && mark > 0 ? mark : null,
      averageEntryPrice: position?.entryPrice ?? null,
      nextAddMark,
      takeProfitPrice: position
        ? takeProfitPrice(position.entryPrice, position.direction) : null,
      entriesUsed: Number(cycle?.entryCount || 0),
      maxEntries: MAX_TOTAL_ENTRIES,
      nextEntryMarginUsd: cycle?.entryCount < MAX_TOTAL_ENTRIES
        ? Number(cycle?.nextEntryMarginUsd || cycle?.baseMarginUsd || 0) : null,
    };
  }

  buildSnapshot() {
    const now = this.clock();
    const account = accountSnapshot(this.state, now);
    const cycle = this.state.currentRound;
    const position = this.state.positions.find(row => row.roundId === cycle?.id);
    const signal = this.currentSignal();
    const instrument = this.state.market.instruments?.BTC || {};
    const risk = {
      marginMode: 'CROSS',
      initialMarginUseCapPct: MAX_MARGIN_USE_PCT,
      marginUsePct: account.equity > 0 ? account.initialMargin / account.equity : null,
      maxTotalEntries: MAX_TOTAL_ENTRIES,
      currentGrossLeverage: account.grossLeverage,
      estimatedLiquidation: this.estimateLiquidationPrice(),
      liquidationModel: {
        status: 'MODEL_ONLY',
        caveat: 'Estimated from public tier data, not venue-confirmed maintenance-margin rules. It is not a guaranteed liquidation price.',
      },
    };
    const strategy = {
      id: STRATEGY_ID,
      name: 'BTC 50× compounding martingale',
      assets: [ASSET],
      marginMode: 'CROSS',
      initialMarginPct: INITIAL_MARGIN_PCT,
      leverage: LEVERAGE,
      adverseStepPct: ADVERSE_STEP_PCT,
      maxTotalEntries: MAX_TOTAL_ENTRIES,
      takeProfitPct: TAKE_PROFIT_PCT,
      entryRule: 'Start LONG BTC using 1% of current paper equity as initial margin at 50×.',
      addRule: 'Each additional 0.50% adverse BTC Perps mark move from the previous order’s actual average fill price doubles the previous target margin. Seven total entries maximum, including the initial entry.',
      exitRule: 'Close the full BTC position when the Perps mark reaches 1% favorable to its weighted average fill price. After a take-profit, alternate direction and recalculate 1% from updated equity.',
      sizingRule: 'Initial margin is 1% of equity at cycle start; later entries target 2× the previous margin amount, with 50× leverage.',
      executionRule: 'Paper IOC marketable-limit sweeps of visible Polymarket Perps depth; taker fees, funding and up to 25 bps slippage are modeled.',
      triggerPriceSource: 'Polymarket BTC-USD perpetual mark; each new adverse threshold anchors to the previous order’s actual average fill price.',
      takeProfitPriceSource: 'BTC-USD perpetual mark compared with weighted average paper fill price.',
      nextDirection: this.state.strategyRuntime.nextDirection || 'LONG',
      maxMarginUsePct: MAX_MARGIN_USE_PCT,
      currentCycleBaseMarginUsd: cycle?.baseMarginUsd ?? (account.equity > 0 ? account.equity * INITIAL_MARGIN_PCT : null),
      currentCycleEntryCount: cycle?.entryCount ?? 0,
      nextEntryMarginUsd: signal.nextEntryMarginUsd,
      noLiveOrders: true,
    };
    const currentCycle = cycle ? {
      ...cycle,
      averageEntryPrice: position?.entryPrice ?? null,
      takeProfitPrice: position ? takeProfitPrice(position.entryPrice, position.direction) : null,
      nextAddPrice: signal.nextAddMark,
      unrealizedPnl: position
        ? directionSign(position.direction) * position.quantity
          * (Number(this.state.market.assets?.BTC?.mark) - position.entryPrice)
        : null,
    } : null;
    return JSON.parse(JSON.stringify({
      mode: 'PAPER_ONLY',
      liveOrderSubmission: false,
      strategy,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      paused: this.state.paused,
      updatedAt: this.state.updatedAt,
      market: this.state.market,
      currentSignal: signal,
      account,
      risk,
      execution: this.state.execution,
      positions: this.state.positions,
      trades: this.state.trades.slice(0, 100),
      rounds: this.state.rounds.slice(0, 100),
      events: this.state.events.slice(0, 100),
      equityCurve: this.state.equityCurve,
      currentRound: currentCycle,
      currentCycle,
      historyReset: this.state.historyReset,
      persistence: this.state.persistence,
      activeInstrument: instrument,
    }));
  }
}

module.exports = {
  ASSET,
  LEVERAGE,
  INITIAL_MARGIN_PCT,
  ADVERSE_STEP_PCT,
  TAKE_PROFIT_PCT,
  MAX_TOTAL_ENTRIES,
  MAX_MARGIN_USE_PCT,
  adverseTriggerPrice,
  takeProfitPrice,
  targetMarginForEntry,
  BtcMartingaleBot,
};
