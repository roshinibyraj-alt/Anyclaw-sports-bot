'use strict';

const { normalizeBook, feeRate } = require('./movers-bot');
const { roundDown } = require('./perps-grid-execution');

const STRATEGY = Object.freeze({
  id: 'polymarket-btc-fixed-250-single-side-double-reversal-v4',
  name: 'BTC Fixed-$250 Single-Side Double Reversal',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  leverage: 50,
  marginMode: 'CROSS',
  scanIntervalMs: 5000,
  asset: 'BTC',
  fixedGapUsd: 250,
  costCheckRefreshIntervalMs: 5 * 60_000,
  roundMarginFraction: 0.01,
  reversalMultiplier: 2,
  costCoverageMultiple: 2,
  netProfitTargetPercent: 0.25,
  stuckExitDelayMs: 2 * 60 * 60_000,
  stuckExitNetTargetUsd: 200,
  executionSource: 'Polymarket BTC perpetual mark triggers; Polymarket public order-book sweeps for paper fills',
  gapSource: 'Fixed $250 BTC price move; no rolling-candle calculation',
  entryRules: 'Anchor one round at the current BTC mark and wait for the first fixed-$250 move up or down; open only one initial position. After a profitable gap exit, immediately open the opposite side.',
  positionRules: 'The initial single-side unit uses 1% of closed net equity as margin. On each adverse fixed-$250 reversal, close all open positions on the old side and open the opposite side at twice the active leg’s unit count. Never retain both LONG and SHORT exposure. Recalculate the base after a take-profit completes the round; never size from unrealized P&L.',
  exitRules: 'A fixed-$250 favorable move must be touched, and projected net P&L for the whole round after accumulated fees, funding, and executable exit costs must reach 0.25% of current gross BTC notional before the round is closed. If risk-tier or cross-margin limits block the next double, start a two-hour timer. Once due, close profitable legs first at executable book prices and record their realized net; close all remaining legs and restart in the opposite direction when projected whole-round net reaches $200 after costs. The fixed $250 target and reversal distance never change with candle volatility. The 2× cost estimate is informational only; it never blocks entries or reversals.',
  riskRules: 'Paper-only 50× shared cross margin. New exposure is blocked when available margin is insufficient or the instrument risk tier no longer supports 50×; the existing active side remains open when a double is blocked. Cost estimates are informational only. These checks do not model exchange liquidation or guarantee capital protection.',
});

const PREVIOUS_STRATEGY_IDS = new Set([
  'polymarket-btc-rolling-range-double-reversal-v1',
  'polymarket-btc-half-range-double-reversal-v2',
  'polymarket-btc-half-range-single-side-double-reversal-v3',
]);
const HISTORY_RESET_REQUEST_ID = 'polymarket-btc-rolling-range-double-reversal-reset-20261205-v1';
const MAX_MARK_AGE_MS = 15_000;
const MAX_BOOK_AGE_MS = 15_000;
const MAX_EVENTS = 300;
const MAX_TRADES = 2_000;
const MAX_ROUNDS = 250;
const MAX_EQUITY_POINTS = 10_000;
const MAX_MARK_SAMPLES = 300;
const FUNDING_RATE_LIMIT = 0.04;
const EPSILON = 1e-9;
const FALLBACK_TAKER_FEE = 0.0005;

function initialState(now = Date.now(), historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'starting',
    statusMessage: 'Loading BTC perpetual market with a fixed $250 trigger gap.',
    account: {
      startingCapital: STRATEGY.startingCapital,
      cash: STRATEGY.startingCapital,
      realizedPnl: 0,
      closedNetPnl: 0,
      closedNetEquity: STRATEGY.startingCapital,
      fees: 0,
      fundingPnl: 0,
      peakEquity: STRATEGY.startingCapital,
      maxDrawdown: 0,
    },
    instruments: {},
    positions: [],
    trades: [],
    events: [],
    completedRounds: [],
    round: null,
    market: {
      instrumentId: null,
      symbol: 'BTC-USD',
      mark: null,
      markAt: null,
      indexPrice: null,
      fundingRate: null,
      nextFundingAt: null,
      markSamples: [],
      latestRange: null,
    },
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital }],
    tradeCounter: 0,
    roundCounter: 0,
    execution: {
      mode: 'PAPER ONLY',
      leverage: STRATEGY.leverage,
      marginMode: STRATEGY.marginMode,
      feeSchedule: [],
      feeEstimates: {},
      feesUpdatedAt: null,
      lastBooks: {},
      fundingNote: 'Funding is estimated at published settlement times using the last observed funding rate and Polymarket mark.',
      riskTierNote: '50× is permitted only while BTC notional remains in a market risk tier that supports 50×.',
    },
    historyReset: historyReset || {
      requestId: HISTORY_RESET_REQUEST_ID,
      archived: false,
      archiveName: null,
      previousTradeCount: 0,
      previousOpenPositionCount: 0,
      at: now,
    },
    persistence: { enabled: false, error: null, lastSavedAt: null },
  };
}

function newStuckExitState() {
  return {
    maxSizeReachedAt: null,
    maxSizeReachedReason: null,
    maxSizeReachedInferred: false,
    maxSizeReachedSource: null,
    startedAt: null,
    restartDirection: null,
    status: 'WAITING_FOR_MAX_SIZE',
    netTargetUsd: STRATEGY.stuckExitNetTargetUsd,
    harvestedNetPnl: 0,
    harvestedCount: 0,
    projectedRoundNetPnl: null,
    lastCheckedAt: null,
    lastDecision: 'Waiting for cross-margin or risk-tier limits to block another add.',
  };
}

function parseFundingInterval(value) {
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/i.exec(String(value || '1h'));
  if (!match) return 60 * 60 * 1000;
  const multiplier = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2].toLowerCase()];
  return Number(match[1]) * multiplier;
}

function instrumentBase(instrument) {
  return String(instrument?.base_asset || instrument?.symbol || '')
    .split('-')[0].trim().toUpperCase();
}

function quantizeDown(value, decimals) {
  const scale = 10 ** Math.max(0, Number(decimals) || 0);
  return roundDown(Number(value), Math.max(0, Number(decimals) || 0))
    || Math.floor((Number(value) + Number.EPSILON) * scale) / scale;
}

function applyFixedGapToRound(round, now = Date.now()) {
  if (!round) return;
  round.gapUsd = STRATEGY.fixedGapUsd;
  round.gapSource = STRATEGY.gapSource;
  round.gapFraction = null;
  round.gapAsOf = null;
  round.gapHigh = null;
  round.gapLow = null;
  round.gapCandleCount = 0;
  round.gapRawRangeUsd = null;
  round.gapUpdatedAt = now;
  round.candidateGapUsd = null;
  round.upperTrigger = Number(round.anchorPrice) + STRATEGY.fixedGapUsd;
  round.lowerTrigger = Number(round.anchorPrice) - STRATEGY.fixedGapUsd;
  if (round.phase === 'DIRECTIONAL' && round.activeDirection
    && Number(round.activeEntryMark) > 0) {
    const sign = round.activeDirection === 'LONG' ? 1 : -1;
    round.targetPrice = Number(round.activeEntryMark) + sign * STRATEGY.fixedGapUsd;
    round.reversalPrice = Number(round.activeEntryMark) - sign * STRATEGY.fixedGapUsd;
  }
}

function migratePreviousStrategyState(saved) {
  if (!saved || !PREVIOUS_STRATEGY_IDS.has(saved.strategyId)) return saved;
  const migrated = structuredClone(saved);
  migrated.market ||= {};
  migrated.market.latestRange = null;
  const round = migrated.round;
  if (round) {
    const positions = Array.isArray(migrated.positions) ? migrated.positions : [];
    let activeDirection = ['LONG', 'SHORT'].includes(round.activeDirection)
      ? round.activeDirection : null;
    if (!activeDirection && positions.length) {
      activeDirection = [...positions].sort((a, b) =>
        (Number(b.lastAddAt) || Number(b.entryAt) || 0)
          - (Number(a.lastAddAt) || Number(a.entryAt) || 0))[0].direction;
    }
    const activePosition = positions.find((position) =>
      position.id === round.activePositionId && position.direction === activeDirection)
      || [...positions].reverse().find((position) => position.direction === activeDirection);
    if (positions.length && (!activePosition || !['LONG', 'SHORT'].includes(activeDirection))) {
      throw new Error('Cannot migrate the BTC ledger: the active direction cannot be matched to an open position.');
    }

    if (activePosition) {
      round.phase = 'DIRECTIONAL';
      round.activeDirection = activeDirection;
      round.activePositionId = activePosition.id;
      round.activeUnits = Number(round.activeUnits) > 0
        ? Number(round.activeUnits) : Number(activePosition.units) || 1;
      round.activeEntryMark = Number(round.activeEntryMark) > 0
        ? Number(round.activeEntryMark) : Number(activePosition.entryPrice);
      round.singleSideCleanupDirection = activeDirection === 'LONG' ? 'SHORT' : 'LONG';
      round.singleSideCleanupPending = positions.some((position) =>
        position.direction !== activeDirection);
    } else {
      round.phase = 'WAITING_ENTRY';
      round.activeDirection = null;
      round.activeUnits = null;
      round.activePositionId = null;
      round.activeEntryMark = null;
      round.targetPrice = null;
      round.reversalPrice = null;
      round.singleSideCleanupDirection = null;
      round.singleSideCleanupPending = false;
    }
    if (['polymarket-btc-rolling-range-double-reversal-v1',
      'polymarket-btc-half-range-double-reversal-v2'].includes(saved.strategyId)) {
      const baseEquity = Number(round.baseEquity)
        || Number(migrated.account?.closedNetEquity)
        || STRATEGY.startingCapital;
      round.baseEquity = baseEquity;
      round.baseMarginTotal = baseEquity * STRATEGY.roundMarginFraction;
      round.baseMarginSingleSide = round.baseMarginTotal;
      round.baseMarginPerSide = round.baseMarginTotal;
      round.baseUnitNotional = round.baseMarginSingleSide * STRATEGY.leverage;
    }
    applyFixedGapToRound(round);
    round.tradingPaused = false;
    round.pauseReason = null;
    round.pendingDirection = null;
    round.lastDecision = round.singleSideCleanupPending
      ? `Migrated to the fixed $250 single-side rule. Preserving ${activeDirection} and paper-closing the opposite side from fresh book depth.`
      : activePosition
        ? `Migrated to a fixed $250 gap; existing ${activeDirection} position and ledger are preserved.`
        : 'Migrated to the fixed $250 gap; waiting for the first $250 BTC move.';
  }
  migrated.strategyId = STRATEGY.id;
  migrated.strategyMigration = {
    from: saved.strategyId,
    to: STRATEGY.id,
    fixedGapUsd: STRATEGY.fixedGapUsd,
    at: Date.now(),
    positionsPreserved: true,
    historyPreserved: true,
  };
  migrated.events ||= [];
  migrated.events.unshift({
    timestamp: migrated.strategyMigration.at,
    type: 'FIXED_GAP_SINGLE_SIDE_MIGRATION',
    message: round?.singleSideCleanupPending
      ? `Migrated to the fixed $250 gap; ${round.activeDirection} stays active while the opposing positions are paper-closed.`
      : 'Migrated to the fixed $250 gap; preserved open positions, fills, and prior history.',
  });
  migrated.events.length = Math.min(migrated.events.length, MAX_EVENTS);
  return migrated;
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

function sweepSequence(levels, quantities, decimals) {
  const available = levels.map((level) => ({
    price: Number(level.price),
    quantity: Number(level.quantity),
  }));
  const results = [];
  for (const requested of quantities) {
    let remaining = Number(requested);
    let notional = 0;
    const fills = [];
    for (const level of available) {
      if (remaining <= EPSILON) break;
      const quantity = quantizeDown(Math.min(remaining, level.quantity), decimals);
      if (!(quantity > 0)) continue;
      const fill = { price: level.price, quantity, notional: level.price * quantity };
      fills.push(fill);
      notional += fill.notional;
      level.quantity = Math.max(0, level.quantity - quantity);
      remaining = Math.max(0, remaining - quantity);
    }
    const step = 10 ** -Math.max(0, Number(decimals) || 0);
    const complete = remaining < step / 2;
    if (!complete) return null;
    const filledQuantity = Number(requested) - remaining;
    results.push({
      fills,
      filledQuantity,
      remainingQuantity: remaining,
      notional,
      averagePrice: filledQuantity > 0 ? notional / filledQuantity : null,
      complete,
    });
  }
  return results;
}

class BtcHedgeBot {
  constructor({
    api,
    store = null,
    clock = Date.now,
    scanIntervalMs = STRATEGY.scanIntervalMs,
    historyReset = null,
    resetLedger = false,
  } = {}) {
    if (!api) throw new Error('Polymarket API is required');
    this.api = api;
    this.store = store;
    this.clock = clock;
    this.scanIntervalMs = scanIntervalMs;
    this.state = initialState(clock(), historyReset);
    this.resetLedger = resetLedger;
    this.timer = null;
    this.busy = false;
    this.persistenceError = null;
    this.lastSavedAt = null;
    this.instrument = null;
    this.lastTicker = null;
  }

  event(type, message, extra = {}) {
    this.state.events.unshift({ timestamp: this.clock(), type, message, ...extra });
    if (this.state.events.length > MAX_EVENTS) this.state.events.length = MAX_EVENTS;
  }

  validateState(saved) {
    if (!saved || saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
      || !saved.account || !Array.isArray(saved.positions) || !Array.isArray(saved.trades)
      || !Array.isArray(saved.events) || !Number.isFinite(Number(saved.account.cash))
      || Number(saved.account.startingCapital) !== STRATEGY.startingCapital
      || !Number.isInteger(Number(saved.roundCounter))) {
      throw new Error('BTC single-side paper ledger mismatch; refusing to import unrelated history.');
    }
    if (saved.positions.length && !saved.round) {
      throw new Error('Saved BTC positions have no active round; refusing unsafe migration.');
    }
    for (const position of saved.positions) {
      if (!(Number(position.quantity) > 0) || !(Number(position.entryPrice) > 0)
        || !['LONG', 'SHORT'].includes(position.direction)) {
        throw new Error('Invalid saved BTC position.');
      }
      if (position.roundId && saved.round?.id && position.roundId !== saved.round.id) {
        throw new Error('Saved BTC position belongs to a different round.');
      }
    }
    if (saved.round && !(Number(saved.round.gapUsd) > 0)) {
      throw new Error('Saved BTC round has no valid measured gap.');
    }
    if (saved.round?.phase === 'DIRECTIONAL' && saved.positions.length
      && !saved.positions.some((position) => position.direction === saved.round.activeDirection)) {
      throw new Error('Saved active BTC direction has no matching position.');
    }
  }

  async initialize() {
    let saved = this.resetLedger ? null : await this.store?.load();
    if (saved) {
      saved = migratePreviousStrategyState(saved);
      this.validateState(saved);
      this.state = saved;
      this.state.status = 'starting';
      this.state.statusMessage = 'Restored the BTC paper ledger; checking live marks and books.';
      this.state.round ||= null;
      if (this.state.round && this.state.positions.length) {
        const active = this.state.positions.find((position) =>
          position.id === this.state.round.activePositionId
          && position.direction === this.state.round.activeDirection)
          || [...this.state.positions].reverse().find((position) =>
            position.direction === this.state.round.activeDirection);
        if (!active) throw new Error('Saved active BTC leg cannot be matched to its round.');
        this.state.round.activePositionId = active.id;
        this.state.round.activeUnits = Number(this.state.round.activeUnits) > 0
          ? Number(this.state.round.activeUnits) : Number(active.units) || 1;
        this.state.round.activeEntryMark = Number(this.state.round.activeEntryMark) > 0
          ? Number(this.state.round.activeEntryMark) : Number(active.entryPrice);
      }
      if (this.state.round) {
        this.state.round.stuckExit = {
          ...newStuckExitState(),
          ...(this.state.round.stuckExit || {}),
        };
        if (this.state.round.reversalBlocked
          && (this.state.round.stuckExit.maxSizeReachedAt == null
            || !Number.isFinite(Number(this.state.round.stuckExit.maxSizeReachedAt)))) {
          const latestAddAt = this.state.positions
            .filter((position) => !position.roundId || position.roundId === this.state.round.id)
            .reduce((latest, position) => Math.max(
              latest,
              Number(position.lastAddAt) || Number(position.entryAt) || 0,
            ), 0);
          const blockEvent = this.state.events.find((event) =>
            ['MAX_SIZE_REACHED', 'REVERSAL_BLOCKED'].includes(event.type)
            && (!event.roundId || event.roundId === this.state.round.id)
            && Number(event.timestamp) >= latestAddAt);
          const eventAt = Number(blockEvent?.timestamp);
          const hasMatchingEvent = Number.isFinite(eventAt) && eventAt > 0;
          this.state.round.stuckExit.maxSizeReachedAt = hasMatchingEvent
            ? eventAt : (latestAddAt || this.clock());
          this.state.round.stuckExit.maxSizeReachedInferred = true;
          this.state.round.stuckExit.maxSizeReachedSource = hasMatchingEvent
            ? 'SAVED_BLOCK_EVENT' : latestAddAt ? 'LATEST_POSITION_TIMESTAMP' : 'RESTORE_TIME';
          this.state.round.stuckExit.maxSizeReachedReason = this.state.round.blockedReason
            || 'Restored a previously blocked maximum-size add.';
          this.state.round.stuckExit.status = 'WAITING_TWO_HOURS';
          this.state.round.stuckExit.lastDecision = hasMatchingEvent
            ? 'Recovered the size-cap timer from the saved blocked-add event.'
            : latestAddAt
              ? 'Recovered the size-cap timer from the latest saved position timestamp.'
            : 'Started the size-cap timer from restoration time because no position timestamp was saved.';
          this.event('MAX_SIZE_TIME_INFERRED', this.state.round.stuckExit.lastDecision, {
            maxSizeReachedAt: this.state.round.stuckExit.maxSizeReachedAt,
            roundId: this.state.round.id,
          });
        }
      }
    }
    this.state.persistence.enabled = Boolean(this.store);
    try {
      await this.refreshMetadata(true);
      this.state.status = 'running';
      this.state.statusMessage = 'BTC perpetual market is ready; waiting for the live mark and current book.';
    } catch (error) {
      this.state.status = 'waiting';
      this.state.statusMessage = error.message;
      this.event('STARTUP_WAITING', error.message);
    }
    await this.persist();
  }

  async refreshMetadata(force = false) {
    const now = this.clock();
    if (!force && this.instrument && this.state.execution.feesUpdatedAt
      && now - this.state.execution.feesUpdatedAt < 60 * 60 * 1000) return;
    const [instruments, fees] = await Promise.all([this.api.instruments(), this.api.fees()]);
    if (!Array.isArray(instruments) || !Array.isArray(fees?.fee_schedule)) {
      throw new Error('Polymarket BTC instrument metadata or fee schedule unavailable.');
    }
    const btc = instruments.find((row) => row?.instrument_type === 'perpetual'
      && row?.category === 'crypto'
      && instrumentBase(row) === 'BTC'
      && !row.close_only && !row.post_only
      && String(row.symbol || '').toUpperCase() === 'BTC-USD');
    if (!btc) throw new Error('The BTC-USD perpetual instrument is unavailable.');
    if (Number(btc.max_leverage) < STRATEGY.leverage) {
      throw new Error(`BTC-USD does not support the configured ${STRATEGY.leverage}× leverage.`);
    }
    if (!Number.isInteger(Number(btc.quantity_decimals))
      || !Number.isInteger(Number(btc.price_decimals))
      || !(Number(btc.min_notional) > 0)) {
      throw new Error('BTC-USD returned invalid order-size metadata.');
    }
    this.instrument = btc;
    this.state.instruments[String(btc.instrument_id)] = {
      id: Number(btc.instrument_id),
      symbol: btc.symbol,
      baseAsset: 'BTC',
      category: btc.category,
      instrumentType: btc.instrument_type,
      quantityDecimals: Number(btc.quantity_decimals),
      priceDecimals: Number(btc.price_decimals),
      minNotional: Number(btc.min_notional),
      maxLeverage: Number(btc.max_leverage),
      riskTiers: btc.risk_tiers || [],
      feeOverride: btc.fee_override || null,
      fundingInterval: btc.funding_interval || '1h',
    };
    this.state.execution.feeSchedule = fees.fee_schedule;
    this.state.execution.feesUpdatedAt = now;
  }

  takerRate(now = this.clock()) {
    if (!this.instrument) return FALLBACK_TAKER_FEE;
    try {
      return feeRate(this.state, this.instrument, 'TAKER', now);
    } catch (error) {
      this.event('FEE_FALLBACK', error.message);
      this.state.execution.feeEstimates.crypto =
        'Published standard tier-0 taker estimate; the live fee endpoint omitted crypto.';
      return FALLBACK_TAKER_FEE;
    }
  }

  updateMark(tickers) {
    if (!Array.isArray(tickers)) throw new Error('Polymarket BTC mark-price feed is unavailable.');
    const row = tickers.find((ticker) =>
      String(ticker.instrument_id) === String(this.instrument.instrument_id));
    const mark = Number(row?.mark_price);
    const at = Number(row?.timestamp);
    const now = this.clock();
    if (!(mark > 0) || !Number.isFinite(at) || at > now + 2000 || now - at > MAX_MARK_AGE_MS) {
      this.state.market.mark = null;
      this.state.market.markAt = Number.isFinite(at) ? at : null;
      throw new Error('Waiting for a fresh Polymarket BTC perpetual mark.');
    }
    this.lastTicker = row;
    this.state.market.instrumentId = Number(row.instrument_id);
    this.state.market.symbol = String(row.symbol || this.instrument.symbol);
    this.state.market.mark = mark;
    this.state.market.markAt = at;
    this.state.market.indexPrice = Number(row.index_price) > 0 ? Number(row.index_price) : null;
    this.state.market.fundingRate = Number.isFinite(Number(row.funding_rate))
      ? Number(row.funding_rate) : null;
    this.state.market.nextFundingAt = Number.isFinite(Number(row.next_funding))
      ? Number(row.next_funding) : null;
    const samples = this.state.market.markSamples || [];
    const last = samples.at(-1);
    if (!last || last.at < at) samples.push({ at, mark });
    this.state.market.markSamples = samples.filter((sample) => sample.at >= now - 15 * 60_000)
      .slice(-MAX_MARK_SAMPLES);
    for (const position of this.state.positions) {
      position.mark = mark;
      position.markAt = at;
      position.markStale = false;
      this.applyFunding(position, row, mark, now);
    }
  }

  applyFunding(position, ticker, mark, now) {
    const previous = position.fundingQuote;
    const lastApplied = Number(position.lastFundingAt || 0);
    if (previous && previous.deadline <= now && previous.deadline > lastApplied) {
      const interval = parseFundingInterval(
        this.state.instruments[String(position.instrumentId)]?.fundingInterval,
      );
      const periods = Math.floor((now - previous.deadline) / interval) + 1;
      const sign = position.direction === 'LONG' ? 1 : -1;
      const payment = -sign * position.quantity * mark * previous.rate * periods;
      this.state.account.cash += payment;
      this.state.account.fundingPnl += payment;
      position.fundingPnl = Number(position.fundingPnl || 0) + payment;
      if (this.state.round) this.state.round.fundingPnl += payment;
      position.lastFundingAt = previous.deadline + (periods - 1) * interval;
      this.event('FUNDING_ESTIMATE',
        `${position.direction} BTC: estimated ${periods} funding settlement${periods === 1 ? '' : 's'}: ${payment >= 0 ? '+' : ''}$${payment.toFixed(4)}.`);
    }
    const rate = Number(ticker?.funding_rate);
    const deadline = Number(ticker?.next_funding);
    if (Number.isFinite(rate) && Math.abs(rate) <= FUNDING_RATE_LIMIT
      && Number.isFinite(deadline) && deadline > 0) {
      position.fundingQuote = { rate, deadline, observedAt: Number(ticker.timestamp) || now };
    }
  }

  calculateRoundGap() {
    return {
      gapUsd: STRATEGY.fixedGapUsd,
      source: STRATEGY.gapSource,
      asOf: null,
      high: null,
      low: null,
      rawRangeUsd: null,
      candleCount: 0,
    };
  }

  account() {
    const now = this.clock();
    let floatingPnl = 0;
    let openNotional = 0;
    let initialMargin = 0;
    let estimatedExitFees = 0;
    const stale = [];
    const rate = this.takerRate(now);
    for (const position of this.state.positions) {
      if (!(position.quantity > 0) || !(position.mark > 0)
        || !Number.isFinite(position.markAt) || now - position.markAt > MAX_MARK_AGE_MS) {
        stale.push(position.symbol);
        continue;
      }
      const sign = position.direction === 'LONG' ? 1 : -1;
      const notional = position.quantity * position.mark;
      floatingPnl += sign * position.quantity * (position.mark - position.entryPrice);
      openNotional += notional;
      initialMargin += notional / STRATEGY.leverage;
      estimatedExitFees += notional * rate;
    }
    const equityKnown = stale.length === 0;
    const equity = equityKnown ? this.state.account.cash + floatingPnl - estimatedExitFees : null;
    const long = this.state.positions.filter((position) => position.direction === 'LONG');
    const short = this.state.positions.filter((position) => position.direction === 'SHORT');
    const baseMarginTotal = Math.max(0, Number(this.state.account.closedNetEquity) || 0)
      * STRATEGY.roundMarginFraction;
    const baseMarginPerSide = baseMarginTotal;
    const unitNotional = baseMarginTotal * STRATEGY.leverage;
    return {
      ...this.state.account,
      equityKnown,
      stalePositions: stale,
      floatingPnl: equityKnown ? floatingPnl : null,
      estimatedExitFees: equityKnown ? estimatedExitFees : null,
      equity,
      openNotional,
      initialMargin,
      freeMargin: equityKnown ? equity - initialMargin : null,
      marginUtilization: equityKnown && equity > 0 ? initialMargin / equity : null,
      openPositionCount: this.state.positions.length,
      openLongCount: long.length,
      openShortCount: short.length,
      openLongNotional: long.reduce((sum, position) => sum + position.quantity * position.mark, 0),
      openShortNotional: short.reduce((sum, position) => sum + position.quantity * position.mark, 0),
      baseMarginTotal,
      baseMarginSingleSide: baseMarginTotal,
      baseMarginPerSide,
      baseUnitNotional: unitNotional,
      sizeMultiplier: this.state.account.closedNetEquity / STRATEGY.startingCapital,
      marginMode: STRATEGY.marginMode,
      leverage: STRATEGY.leverage,
    };
  }

  async freshBook() {
    const id = this.instrument.instrument_id;
    const book = normalizeBook(await this.api.book(id), id, this.clock());
    const key = `${book.sequence ?? ''}:${book.timestamp}`;
    if (this.state.execution.lastBooks[String(id)] === key) {
      throw new Error('Waiting for a newer Polymarket order-book snapshot.');
    }
    this.state.execution.lastBooks[String(id)] = key;
    return book;
  }

  feeFor(notional) {
    return Number(notional) * this.takerRate(this.clock());
  }

  sizeAtNotional(notional, price) {
    const meta = this.state.instruments[String(this.instrument.instrument_id)];
    const quantity = quantizeDown(Number(notional) / Number(price), meta.quantityDecimals);
    if (!(quantity > 0) || quantity * price + EPSILON < meta.minNotional) {
      throw new Error('The requested BTC size is below the market minimum.');
    }
    return quantity;
  }

  riskTierSupports(notional) {
    return maxLeverageForNotional(this.instrument, notional) >= STRATEGY.leverage;
  }

  projectedAccount(positions, cash) {
    let floating = 0;
    let margin = 0;
    let exitFees = 0;
    const rate = this.takerRate(this.clock());
    for (const position of positions) {
      const mark = this.state.market.mark;
      const sign = position.direction === 'LONG' ? 1 : -1;
      const notional = position.quantity * mark;
      floating += sign * position.quantity * (mark - position.entryPrice);
      margin += notional / STRATEGY.leverage;
      exitFees += notional * rate;
    }
    const equity = cash + floating - exitFees;
    return { equity, margin, freeMargin: equity - margin };
  }

  projectedGrossNotional(positions) {
    return positions.reduce((sum, position) =>
      sum + position.quantity * this.state.market.mark, 0);
  }

  makePosition(direction, execution, units, entryFee, fundingQuote = null) {
    const now = this.clock();
    return {
      id: `btc-position-${this.state.tradeCounter + 1}`,
      roundId: this.state.round.id,
      instrumentId: Number(this.instrument.instrument_id),
      symbol: this.instrument.symbol,
      baseAsset: 'BTC',
      direction,
      units,
      entryAt: now,
      lastAddAt: now,
      entryPrice: execution.averagePrice,
      entryNotional: execution.notional,
      initialQuantity: execution.filledQuantity,
      quantity: execution.filledQuantity,
      entryFee,
      exitFees: 0,
      realizedPnl: 0,
      fundingPnl: 0,
      mark: this.state.market.mark,
      markAt: this.state.market.markAt,
      markStale: false,
      fundingQuote,
      lastFundingAt: 0,
      lastBookAt: this.clock(),
      lastDecision: `${direction} BTC paper position; target and reversal use the active $${this.state.round.gapUsd.toFixed(2)} gap.`,
    };
  }

  fundingQuote() {
    const rate = Number(this.lastTicker?.funding_rate);
    const deadline = Number(this.lastTicker?.next_funding);
    if (!Number.isFinite(rate) || Math.abs(rate) > FUNDING_RATE_LIMIT
      || !Number.isFinite(deadline) || deadline <= 0) return null;
    return { rate, deadline, observedAt: Number(this.lastTicker.timestamp) || this.clock() };
  }

  recordTrade(trade) {
    this.state.tradeCounter += 1;
    this.state.trades.unshift({
      id: `btc-trade-${this.state.tradeCounter}`,
      timestamp: this.clock(),
      roundId: this.state.round?.id || null,
      symbol: this.instrument.symbol,
      ...trade,
    });
    if (this.state.trades.length > MAX_TRADES) this.state.trades.length = MAX_TRADES;
  }

  openPosition(direction, execution, units, fee, action = 'OPEN') {
    const position = this.makePosition(
      direction, execution, units, fee, this.fundingQuote(),
    );
    this.state.positions.push(position);
    this.state.account.cash -= fee;
    this.state.account.fees += fee;
    this.state.round.fees += fee;
    this.recordTrade({
      action,
      direction,
      units,
      quantity: execution.filledQuantity,
      price: execution.averagePrice,
      notional: execution.notional,
      fee,
      feeRate: this.takerRate(this.clock()),
      realizedPnl: 0,
      netPnl: -fee,
      fillStatus: 'FULL_FILL',
      executionType: 'TAKER_BOOK_SWEEP',
    });
    return position;
  }

  closePosition(position, execution, exitReason, allowPartial = false) {
    const sign = position.direction === 'LONG' ? 1 : -1;
    const quantity = Math.min(position.quantity, execution.filledQuantity);
    if (!(quantity > 0)) return false;
    const proportion = quantity / execution.filledQuantity;
    const notional = execution.notional * proportion;
    const fee = this.feeFor(notional);
    const gross = sign * quantity * (execution.averagePrice - position.entryPrice);
    const net = gross - fee;
    position.quantity = Math.max(0, position.quantity - quantity);
    position.realizedPnl += gross;
    position.exitFees += fee;
    position.lastBookAt = this.clock();
    this.state.account.cash += net;
    this.state.account.realizedPnl += gross;
    this.state.account.fees += fee;
    this.state.round.realizedGross += gross;
    this.state.round.fees += fee;
    this.recordTrade({
      action: 'CLOSE',
      direction: position.direction,
      units: position.units,
      quantity,
      price: execution.averagePrice,
      entryPrice: position.entryPrice,
      notional,
      fee,
      realizedPnl: gross,
      netPnl: net,
      exitReason,
      fillStatus: execution.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
      executionType: 'TAKER_BOOK_SWEEP',
    });
    const step = 10 ** -this.state.instruments[String(position.instrumentId)].quantityDecimals;
    if (position.quantity < step / 2) {
      this.state.positions = this.state.positions.filter((row) => row.id !== position.id);
      return true;
    }
    position.lastDecision = `${exitReason.replaceAll('_', ' ')}: ${position.quantity} units remain after a partial book fill.`;
    if (!allowPartial) return false;
    return false;
  }

  copyRangeToRound(round, range) {
    applyFixedGapToRound(round, this.clock());
    if (range?.source && range.source !== STRATEGY.gapSource) {
      round.lastDecision = `Gap fixed at $${STRATEGY.fixedGapUsd}; rolling range data is ignored.`;
    }
  }

  estimateTargetCosts(
    direction,
    gapUsd,
    quantity,
    entryPrice,
    entryFee,
    book,
    targetAnchor,
    entrySlippage = 0,
    additionalExecutionCosts = 0,
  ) {
    const sign = direction === 'LONG' ? 1 : -1;
    const targetPrice = Number(targetAnchor) + sign * Number(gapUsd);
    const grossTargetPnl = sign * Number(quantity) * (targetPrice - Number(entryPrice));
    const meta = this.state.instruments[String(this.instrument.instrument_id)];
    const exitLevels = direction === 'LONG' ? book.bids : book.asks;
    const exitSweep = sweepSequence(exitLevels, [quantity], meta.quantityDecimals)?.[0];
    if (!exitSweep || !(targetPrice > 0) || !(grossTargetPnl > 0)) {
      return {
        viable: false,
        targetPrice,
        grossTargetPnl,
        estimatedCosts: null,
        reason: 'Target profit or executable exit depth is insufficient.',
      };
    }
    const mark = Number(this.state.market.mark);
    const exitSlippage = Math.abs(exitSweep.averagePrice - mark) * Number(quantity);
    const exitFee = this.feeFor(Number(quantity) * targetPrice);
    const rate = Math.abs(Number(this.state.market.fundingRate) || 0);
    const fundingCost = Number(quantity) * mark * rate;
    const estimatedCosts = Number(entryFee || 0) + exitFee + entrySlippage
      + exitSlippage + fundingCost + Math.max(0, Number(additionalExecutionCosts) || 0);
    return {
      viable: grossTargetPnl + EPSILON >= STRATEGY.costCoverageMultiple * estimatedCosts,
      targetPrice,
      grossTargetPnl,
      entryFee: Number(entryFee || 0),
      exitFee,
      entrySlippage,
      exitSlippage,
      fundingCost,
      additionalExecutionCosts: Math.max(0, Number(additionalExecutionCosts) || 0),
      estimatedCosts,
      costCoverageMultiple: STRATEGY.costCoverageMultiple,
      reason: grossTargetPnl + EPSILON >= STRATEGY.costCoverageMultiple * estimatedCosts
        ? 'Projected target profit clears the 2× cost benchmark.'
        : 'Projected target profit is below the 2× cost benchmark; this estimate is advisory.',
    };
  }

  estimateRoundTargetCosts(direction, gapUsd, book, targetAnchor) {
    const round = this.state.round;
    const sign = direction === 'LONG' ? 1 : -1;
    const targetPrice = Number(targetAnchor) + sign * Number(gapUsd);
    const positions = this.state.positions.filter((position) => Number(position.quantity) > 0);
    if (!round || !positions.length || !(targetPrice > 0)) {
      return {
        viable: false,
        targetPrice,
        grossTargetPnl: 0,
        estimatedCosts: null,
        reason: 'Target profit or executable exit depth is insufficient.',
      };
    }

    let grossTargetPnl = Number(round.realizedGross) || 0;
    for (const position of positions) {
      const positionSign = position.direction === 'LONG' ? 1 : -1;
      grossTargetPnl += positionSign * Number(position.quantity)
        * (targetPrice - Number(position.entryPrice));
    }

    const mark = Number(this.state.market.mark);
    const fundingRate = Math.abs(Number(this.state.market.fundingRate) || 0);
    let projectedExitFees = 0;
    let exitSlippage = 0;
    let nextFundingCost = 0;
    for (const directionGroup of ['LONG', 'SHORT']) {
      const retained = positions.filter((position) => position.direction === directionGroup);
      if (!retained.length) continue;
      const instrument = this.state.instruments[String(retained[0].instrumentId)];
      const exitLevels = directionGroup === 'LONG' ? book.bids : book.asks;
      const sweeps = instrument
        ? sweepSequence(exitLevels, retained.map((position) => Number(position.quantity)), instrument.quantityDecimals)
        : null;
      if (!sweeps || sweeps.length !== retained.length) {
        return {
          viable: false,
          targetPrice,
          grossTargetPnl,
          estimatedCosts: null,
          positionCount: positions.length,
          reason: 'Target profit or executable exit depth is insufficient.',
        };
      }
      retained.forEach((position, index) => {
        const quantity = Number(position.quantity);
        projectedExitFees += this.feeFor(quantity * targetPrice);
        exitSlippage += Math.abs(Number(sweeps[index].averagePrice) - mark) * quantity;
        nextFundingCost += quantity * mark * fundingRate;
      });
    }

    const accumulatedFees = Math.max(0, Number(round.fees) || 0);
    const accumulatedFunding = Number(round.fundingPnl) || 0;
    const adverseFunding = Math.max(0, -accumulatedFunding);
    const estimatedCosts = accumulatedFees + adverseFunding
      + projectedExitFees + exitSlippage + nextFundingCost;
    const projectedTargetNet = grossTargetPnl + accumulatedFunding
      - accumulatedFees - projectedExitFees - exitSlippage - nextFundingCost;
    const viable = grossTargetPnl + Math.max(0, accumulatedFunding) + EPSILON
      >= STRATEGY.costCoverageMultiple * estimatedCosts;
    return {
      viable,
      targetPrice,
      grossTargetPnl,
      projectedTargetNet,
      accumulatedFees,
      accumulatedFunding,
      projectedExitFees,
      exitSlippage,
      nextFundingCost,
      estimatedCosts,
      positionCount: positions.length,
      costCoverageMultiple: STRATEGY.costCoverageMultiple,
      reason: viable
        ? 'Projected whole-round target profit clears the 2× cost benchmark.'
        : 'Projected whole-round target profit is below the 2× cost benchmark; this estimate is advisory.',
    };
  }

  clearLegacyCostPause(round) {
    if (!round?.tradingPaused
      || round.costCheck?.viable !== false
      || ![
        'Projected target profit is below 2× estimated all-in costs.',
        'Projected whole-round target profit is below 2× estimated all-in costs.',
        'Target profit or executable exit depth is insufficient.',
      ].includes(round.pauseReason)) return false;
    round.tradingPaused = false;
    round.pauseReason = null;
    round.candidateGapUsd = null;
    round.lastDecision = 'Resumed the existing round: cost estimates are advisory and do not block strategy actions.';
    this.event('COST_GATE_REMOVED',
      'Cleared a saved cost-based trading block; the existing round and positions were preserved.');
    return true;
  }

  async ensureFixedGapAndCostCheck(round) {
    const gapChanged = Math.abs(Number(round.gapUsd) - STRATEGY.fixedGapUsd) > EPSILON
      || round.gapSource !== STRATEGY.gapSource;
    if (gapChanged) {
      const previousGap = Number(round.gapUsd) || null;
      this.copyRangeToRound(round, this.calculateRoundGap());
      const message = `The active gap is now fixed at $${STRATEGY.fixedGapUsd}; the trailing 15-minute range is no longer used.`;
      round.lastDecision = message;
      this.event('FIXED_GAP_ENFORCED', message, { previousGap });
    } else {
      applyFixedGapToRound(round, round.gapUpdatedAt || this.clock());
    }
    if (round.phase !== 'DIRECTIONAL' || !this.state.positions.length) return true;
    const now = this.clock();
    if (now - Number(round.costCheck?.checkedAt || 0)
      < STRATEGY.costCheckRefreshIntervalMs) return true;
    if (!this.state.positions.some((position) => position.id === round.activePositionId
      && position.direction === round.activeDirection)) {
      round.tradingPaused = true;
      round.pauseReason = 'The active BTC position is missing; no strategy orders will be sent.';
      return false;
    }
    try {
      const book = await this.freshBook();
      const costCheck = this.estimateRoundTargetCosts(
        round.activeDirection,
        STRATEGY.fixedGapUsd,
        book,
        round.activeEntryMark,
      );
      costCheck.checkedAt = now;
      round.costCheck = costCheck;
      if (costCheck.viable === false) {
        this.event('COST_WARNING',
          `The 2× cost estimate is advisory only; the $${STRATEGY.fixedGapUsd} gap remains active.`);
      }
    } catch (error) {
      round.costCheck = {
        checkedAt: now,
        viable: null,
        reason: `Cost estimate unavailable: ${error.message || String(error)}.`,
      };
    }
    return true;
  }

  async closeMigratedOppositeSide(round) {
    if (!round?.singleSideCleanupPending) return true;
    const opposing = this.state.positions.filter((position) =>
      (!position.roundId || position.roundId === round.id)
        && position.direction !== round.activeDirection);
    if (!opposing.length) {
      round.singleSideCleanupPending = false;
      round.singleSideCleanupDirection = null;
      return true;
    }
    const direction = opposing[0].direction;
    const book = await this.freshBook();
    const meta = this.state.instruments[String(opposing[0].instrumentId)];
    const levels = direction === 'LONG' ? book.bids : book.asks;
    const fills = sweepSequence(levels, opposing.map((position) => position.quantity), meta.quantityDecimals);
    if (!fills || fills.length !== opposing.length) {
      round.lastDecision = `Keeping the active ${round.activeDirection} side; waiting for fresh book depth to close the remaining ${direction} paper legs.`;
      return false;
    }
    opposing.forEach((position, index) => {
      this.closePosition(position, fills[index], 'SINGLE_SIDE_MIGRATION_CLOSE', true);
    });
    if (this.state.positions.some((position) =>
      position.roundId === round.id && position.direction !== round.activeDirection)) {
      round.lastDecision = `The ${direction} cleanup was partial; waiting for another fresh book to finish closing that side.`;
      return false;
    }
    round.singleSideCleanupPending = false;
    round.singleSideCleanupDirection = null;
    round.lastDecision = `Closed ${opposing.length} legacy ${direction} paper leg(s); only ${round.activeDirection} remains active.`;
    this.event('SINGLE_SIDE_CLEANUP_COMPLETE', round.lastDecision, {
      roundId: round.id,
      closedDirection: direction,
      activeDirection: round.activeDirection,
      closedCount: opposing.length,
    });
    return true;
  }

  async openSingleSide(direction, { action = 'OPEN', units = 1, entryMark = null } = {}) {
    const round = this.state.round;
    if (!round || this.state.positions.length || !['LONG', 'SHORT'].includes(direction)) return false;
    const book = await this.freshBook();
    const meta = this.state.instruments[String(this.instrument.instrument_id)];
    const levels = direction === 'LONG' ? book.asks : book.bids;
    const mark = Number(entryMark || this.state.market.mark);
    const quantity = this.sizeAtNotional(round.baseUnitNotional * units, levels[0]?.price);
    const fill = sweepSequence(levels, [quantity], meta.quantityDecimals)?.[0];
    if (!fill) {
      round.lastDecision = `Waiting for fresh book depth to open the ${direction} side.`;
      this.event('ENTRY_WAITING_DEPTH', round.lastDecision);
      return false;
    }
    const fee = this.feeFor(fill.notional);
    const costCheck = this.estimateTargetCosts(
      direction,
      round.gapUsd,
      fill.filledQuantity,
      fill.averagePrice,
      fee,
      book,
      mark,
      Math.abs(fill.averagePrice - mark) * fill.filledQuantity,
    );
    costCheck.checkedAt = this.clock();
    round.costCheck = costCheck;
    if (!costCheck.viable) {
      this.event('COST_WARNING',
        `${direction} entry proceeds; advisory 2× cost estimate: ${costCheck.reason}`);
    }
    const proposed = [{
      direction,
      quantity: fill.filledQuantity,
      entryPrice: fill.averagePrice,
    }];
    const projected = this.projectedAccount(proposed, this.state.account.cash - fee);
    if (!this.riskTierSupports(this.projectedGrossNotional(proposed))) {
      round.lastDecision = `The BTC risk tier does not support 50× for this ${direction} entry.`;
      this.event('ENTRY_BLOCKED_RISK_TIER', round.lastDecision);
      return false;
    }
    if (projected.freeMargin < -EPSILON) {
      round.lastDecision = `Shared cross margin cannot fund the ${direction} entry and fees.`;
      this.event('ENTRY_BLOCKED_MARGIN', round.lastDecision);
      return false;
    }
    this.openPosition(direction, fill, units, fee, action);
    const sign = direction === 'LONG' ? 1 : -1;
    round.phase = 'DIRECTIONAL';
    round.activeDirection = direction;
    round.activeUnits = units;
    round.activePositionId = this.state.positions.at(-1)?.id || null;
    round.activeEntryMark = mark;
    round.targetPrice = mark + sign * round.gapUsd;
    round.reversalPrice = mark - sign * round.gapUsd;
    round.pendingDirection = null;
    round.tradingPaused = false;
    round.pauseReason = null;
    round.reversalBlocked = false;
    round.lastDecision = `${direction} opened as a single-side position; target $${round.targetPrice.toFixed(2)}, reversal $${round.reversalPrice.toFixed(2)}.`;
    this.event('SINGLE_SIDE_OPENED', round.lastDecision);
    return true;
  }

  async beginRound(immediateDirection = null) {
    if (this.state.round || this.state.positions.length) return false;
    if (!(this.state.account.closedNetEquity > 0)) {
      this.state.statusMessage = 'Closed net equity is not positive; no new base unit is available.';
      this.event('ROUND_BLOCKED_EQUITY', this.state.statusMessage);
      return false;
    }
    const mark = Number(this.state.market.mark);
    if (!(mark > 0) || this.clock() - Number(this.state.market.markAt) > MAX_MARK_AGE_MS) {
      throw new Error('Waiting for a fresh BTC mark before starting the single-side round.');
    }
    const range = this.calculateRoundGap();
    const totalBaseMargin = this.state.account.closedNetEquity * STRATEGY.roundMarginFraction;
    const unitNotional = totalBaseMargin * STRATEGY.leverage;
    this.state.roundCounter += 1;
    const round = {
      id: `btc-round-${this.state.roundCounter}`,
      status: 'ACTIVE',
      phase: 'WAITING_ENTRY',
      startedAt: this.clock(),
      anchorPrice: mark,
      gapUsd: range.gapUsd,
      gapSource: range.source,
      gapFraction: null,
      gapAsOf: range.asOf,
      gapHigh: range.high,
      gapLow: range.low,
      gapCandleCount: range.candleCount,
      gapRawRangeUsd: range.rawRangeUsd,
      gapUpdatedAt: this.clock(),
      baseEquity: this.state.account.closedNetEquity,
      baseMarginTotal: totalBaseMargin,
      baseMarginSingleSide: totalBaseMargin,
      baseMarginPerSide: totalBaseMargin,
      baseUnitNotional: unitNotional,
      upperTrigger: mark + range.gapUsd,
      lowerTrigger: mark - range.gapUsd,
      activeDirection: null,
      activeUnits: null,
      activePositionId: null,
      activeEntryMark: null,
      targetPrice: null,
      reversalPrice: null,
      pendingDirection: immediateDirection,
      tradingPaused: false,
      pauseReason: null,
      costCheck: null,
      reversalCount: 0,
      reversalBlocked: false,
      stuckExit: newStuckExitState(),
      realizedGross: 0,
      fees: 0,
      fundingPnl: 0,
      takeProfitProfitCheck: null,
      lastDecision: immediateDirection
        ? `New round will open ${immediateDirection} immediately after fresh-book and margin checks.`
        : `Waiting for the first $${STRATEGY.fixedGapUsd} BTC move from $${mark.toFixed(2)} to choose a single side.`,
    };
    this.state.round = round;
    this.event('ROUND_STARTED',
      `Round ${round.id} anchored at $${mark.toFixed(2)} with $${range.gapUsd.toFixed(2)} gap; waiting for one side. Initial margin is $${totalBaseMargin.toFixed(2)}.`);
    if (immediateDirection) return this.openSingleSide(immediateDirection, { action: 'POST_TP_OPEN' });
    return true;
  }

  async handleFirstBreak(direction) {
    const round = this.state.round;
    if (!round || this.state.positions.length) return false;
    round.pendingDirection = direction;
    return this.openSingleSide(direction, { action: 'OPEN' });
  }

  async reverseActiveSide() {
    const round = this.state.round;
    const currentDirection = round.activeDirection;
    const current = this.state.positions.find((position) =>
      position.id === round.activePositionId && position.direction === currentDirection)
      || [...this.state.positions].reverse().find((position) =>
        position.direction === currentDirection);
    if (!current || round.reversalBlocked) return false;
    const nextDirection = currentDirection === 'LONG' ? 'SHORT' : 'LONG';
    const activeUnits = Number(round.activeUnits) > 0
      ? Number(round.activeUnits) : Number(current.units);
    const nextUnits = activeUnits * STRATEGY.reversalMultiplier;
    const targetNotional = round.baseUnitNotional * nextUnits;
    const book = await this.freshBook();
    const meta = this.state.instruments[String(this.instrument.instrument_id)];
    const toClose = this.state.positions.filter((position) =>
      (!position.roundId || position.roundId === round.id)
        && position.direction === currentDirection);
    const closeLevels = currentDirection === 'LONG' ? book.bids : book.asks;
    const closeFills = sweepSequence(
      closeLevels, toClose.map((position) => position.quantity), meta.quantityDecimals,
    );
    if (!closeFills || closeFills.length !== toClose.length) {
      round.lastDecision = `The $${STRATEGY.fixedGapUsd} reversal is waiting for complete book depth to close the existing ${currentDirection} side.`;
      this.event('REVERSAL_WAITING_DEPTH', round.lastDecision);
      return false;
    }
    const remainingLevels = closeLevels.map((level) => ({
      price: Number(level.price),
      quantity: Number(level.quantity),
    }));
    for (const closeFill of closeFills) {
      for (const levelFill of closeFill.fills) {
        let remaining = Number(levelFill.quantity);
        for (const level of remainingLevels) {
          if (Math.abs(level.price - Number(levelFill.price)) > EPSILON || remaining <= EPSILON) continue;
          const used = Math.min(level.quantity, remaining);
          level.quantity = Math.max(0, level.quantity - used);
          remaining = Math.max(0, remaining - used);
        }
      }
    }
    const levelsToSweep = remainingLevels.filter((level) => level.quantity > EPSILON);
    let entryQuantity;
    let openFill;
    if (!levelsToSweep.length) {
      round.lastDecision = `The $${STRATEGY.fixedGapUsd} reversal is waiting for enough remaining book depth to open ${nextUnits} ${nextDirection} units. The existing side stays open.`;
      this.event('REVERSAL_WAITING_DEPTH', round.lastDecision);
      return false;
    }
    try {
      entryQuantity = this.sizeAtNotional(targetNotional, levelsToSweep[0]?.price);
      openFill = sweepSequence(levelsToSweep, [entryQuantity], meta.quantityDecimals)?.[0];
    } catch (error) {
      round.lastDecision = `The $${STRATEGY.fixedGapUsd} reversal is waiting for a valid ${nextDirection} double: ${error.message || String(error)}. The existing side stays open.`;
      this.event('REVERSAL_WAITING_DEPTH', round.lastDecision);
      return false;
    }
    if (!openFill) {
      round.lastDecision = `The $${STRATEGY.fixedGapUsd} reversal is waiting for enough remaining book depth to open ${nextUnits} ${nextDirection} units. The existing side stays open.`;
      this.event('REVERSAL_WAITING_DEPTH', round.lastDecision);
      return false;
    }

    let projectedCash = this.state.account.cash;
    const projectedPositions = this.state.positions.filter((position) =>
      !((!position.roundId || position.roundId === round.id)
        && position.direction === currentDirection))
      .map((position) => ({ ...position }));
    toClose.forEach((position, index) => {
      const fill = closeFills[index];
      const sign = currentDirection === 'LONG' ? 1 : -1;
      const gross = sign * fill.filledQuantity * (fill.averagePrice - position.entryPrice);
      projectedCash += gross - this.feeFor(fill.notional);
    });
    const openFee = this.feeFor(openFill.notional);
    projectedCash -= openFee;
    projectedPositions.push({
      direction: nextDirection,
      quantity: openFill.filledQuantity,
      entryPrice: openFill.averagePrice,
    });
    const projected = this.projectedAccount(projectedPositions, projectedCash);
    const riskAllowed = this.riskTierSupports(this.projectedGrossNotional(projectedPositions));
    if (!riskAllowed || projected.freeMargin < -EPSILON) {
      round.reversalBlocked = true;
      round.blockedReason = !riskAllowed
        ? 'BTC risk tier no longer supports 50×'
        : 'insufficient shared cross margin';
      round.stuckExit ||= newStuckExitState();
      if (round.stuckExit.maxSizeReachedAt == null) {
        round.stuckExit.maxSizeReachedAt = this.clock();
        round.stuckExit.maxSizeReachedReason = round.blockedReason;
        round.stuckExit.maxSizeReachedSource = 'LIVE_BLOCK_EVENT';
        round.stuckExit.status = 'WAITING_TWO_HOURS';
        round.stuckExit.lastDecision = 'The maximum double was blocked; the two-hour timer has started.';
        this.event('MAX_SIZE_REACHED',
          `The maximum double was blocked by ${round.blockedReason}; the two-hour stuck-round timer started.`,
          { maxSizeReachedAt: round.stuckExit.maxSizeReachedAt, roundId: round.id });
      }
      round.lastDecision = `The ${nextDirection} double is blocked (${round.blockedReason}); the existing ${currentDirection} side remains open.`;
      this.event('REVERSAL_BLOCKED', round.lastDecision, { roundId: round.id });
      return false;
    }

    const nextEntryMark = Number(this.state.market.mark);
    const costCheck = this.estimateTargetCosts(
      nextDirection,
      STRATEGY.fixedGapUsd,
      openFill.filledQuantity,
      openFill.averagePrice,
      openFee,
      book,
      nextEntryMark,
      Math.abs(openFill.averagePrice - nextEntryMark) * openFill.filledQuantity,
    );
    costCheck.checkedAt = this.clock();
    round.costCheck = costCheck;
    if (!costCheck.viable) {
      this.event('COST_WARNING',
        `The doubled ${nextDirection} reversal proceeds; advisory 2× cost estimate: ${costCheck.reason}`);
    }
    toClose.forEach((position, index) => {
      this.closePosition(position, closeFills[index], 'DOUBLED_REVERSAL', true);
    });
    const nextPosition = this.openPosition(nextDirection, openFill, nextUnits, openFee, 'REVERSE_OPEN');
    round.activeDirection = nextDirection;
    round.activeUnits = nextUnits;
    round.activePositionId = nextPosition.id;
    round.activeEntryMark = nextEntryMark;
    round.targetPrice = round.activeEntryMark
      + (nextDirection === 'LONG' ? round.gapUsd : -round.gapUsd);
    round.reversalPrice = round.activeEntryMark
      + (nextDirection === 'LONG' ? -round.gapUsd : round.gapUsd);
    round.reversalCount += 1;
    round.tradingPaused = false;
    round.pauseReason = null;
    round.reversalBlocked = false;
    round.pendingDirection = null;
    round.lastDecision = `Closed ${toClose.length} ${currentDirection} leg(s); doubled into ${nextDirection} at ${nextUnits} units. Fixed $${STRATEGY.fixedGapUsd} target: $${round.targetPrice.toFixed(2)}.`;
    this.event('REVERSAL_EXECUTED',
      `Closed all ${currentDirection} legs before opening ${nextDirection} at ${nextUnits} units; target $${round.targetPrice.toFixed(2)} using the fixed $${STRATEGY.fixedGapUsd} gap.`,
      { roundId: round.id, closedDirection: currentDirection, activeDirection: nextDirection });
    return true;
  }

  planRoundClose(book, positions = this.state.positions) {
    const round = this.state.round;
    const closeFills = [];
    let projectedGross = Number(round?.realizedGross) || 0;
    let projectedFees = Number(round?.fees) || 0;
    let currentNotional = 0;
    for (const direction of ['LONG', 'SHORT']) {
      const rows = positions.filter((position) => position.direction === direction);
      if (!rows.length) continue;
      const levels = direction === 'LONG' ? book.bids : book.asks;
      const meta = this.state.instruments[String(rows[0].instrumentId)];
      const fills = sweepSequence(levels, rows.map((position) => position.quantity), meta.quantityDecimals);
      if (!fills || fills.length !== rows.length) return null;
      rows.forEach((position, index) => {
        const fill = fills[index];
        const sign = direction === 'LONG' ? 1 : -1;
        projectedGross += sign * fill.filledQuantity * (fill.averagePrice - position.entryPrice);
        projectedFees += this.feeFor(fill.notional);
        currentNotional += position.quantity * Number(position.mark || this.state.market.mark);
        closeFills.push({ position, fill });
      });
    }
    return {
      closeFills,
      currentNotional,
      projectedGross,
      projectedFees,
      projectedExitFees: projectedFees - (Number(round?.fees) || 0),
      projectedNetPnl: projectedGross - projectedFees + (Number(round?.fundingPnl) || 0),
    };
  }

  planProfitableStuckCloses(book, positions = this.state.positions) {
    const candidates = positions.map((position) => {
      const sign = position.direction === 'LONG' ? 1 : -1;
      const mark = Number(position.mark || this.state.market.mark);
      const markGross = sign * position.quantity * (mark - position.entryPrice);
      const markExitFee = this.feeFor(position.quantity * mark);
      const legNet = (Number(position.realizedPnl) || 0) + markGross
        - (Number(position.entryFee) || 0)
        - (Number(position.exitFees) || 0)
        - markExitFee
        + (Number(position.fundingPnl) || 0);
      return { position, estimatedNet: legNet };
    }).filter((row) => row.estimatedNet > EPSILON);
    // Keep at least one open leg unless the whole-round $200 exit is already met.
    if (!candidates.length || candidates.length >= positions.length) return [];

    const plans = [];
    for (const direction of ['LONG', 'SHORT']) {
      let selected = candidates
        .filter((row) => row.position.direction === direction)
        .sort((a, b) => b.estimatedNet - a.estimatedNet);
      if (!selected.length) continue;
      const levels = direction === 'LONG' ? book.bids : book.asks;
      const meta = this.state.instruments[String(selected[0].position.instrumentId)];
      while (selected.length) {
        const fills = sweepSequence(
          levels,
          selected.map((row) => row.position.quantity),
          meta.quantityDecimals,
        );
        if (!fills || fills.length !== selected.length) {
          selected = selected.slice(0, -1);
          continue;
        }
        const withFills = selected.map((row, index) => {
          const position = row.position;
          const fill = fills[index];
          const sign = direction === 'LONG' ? 1 : -1;
          const gross = sign * fill.filledQuantity * (fill.averagePrice - position.entryPrice);
          const fee = this.feeFor(fill.notional);
          const legNet = (Number(position.realizedPnl) || 0) + gross
            - (Number(position.entryFee) || 0)
            - (Number(position.exitFees) || 0)
            - fee
            + (Number(position.fundingPnl) || 0);
          return { position, fill, gross, fee, legNet };
        });
        const stillGreen = withFills.filter((row) => row.legNet > EPSILON);
        if (stillGreen.length === withFills.length) {
          plans.push(...withFills);
          break;
        }
        selected = stillGreen.map((row) => ({
          position: row.position,
          estimatedNet: row.legNet,
        }));
      }
    }
    return plans;
  }

  reconcileStuckActivePosition(round) {
    if (this.state.positions.some((position) => position.id === round.activePositionId
      && position.direction === round.activeDirection)) return;
    const replacement = [...this.state.positions].sort((a, b) =>
      (Number(b.lastAddAt) || Number(b.entryAt) || 0)
        - (Number(a.lastAddAt) || Number(a.entryAt) || 0))[0];
    if (!replacement) return;
    round.activePositionId = replacement.id;
    round.activeDirection = replacement.direction;
    round.activeUnits = Number(replacement.units) || 1;
    round.activeEntryMark = Number(replacement.entryPrice);
    const sign = replacement.direction === 'LONG' ? 1 : -1;
    round.targetPrice = round.activeEntryMark + sign * round.gapUsd;
    round.reversalPrice = round.activeEntryMark - sign * round.gapUsd;
    this.event('STUCK_EXIT_ACTIVE_LEG_UPDATED',
      `The previous active leg was harvested; ${replacement.direction} position ${replacement.id} now represents the remaining open round.`);
  }

  async manageStuckExit(round) {
    round.stuckExit ||= newStuckExitState();
    const stuck = round.stuckExit;
    if (!round.reversalBlocked || stuck.maxSizeReachedAt == null || !this.state.positions.length) {
      return false;
    }
    const elapsed = this.clock() - Number(stuck.maxSizeReachedAt);
    if (!Number.isFinite(elapsed) || elapsed < STRATEGY.stuckExitDelayMs) {
      stuck.status = 'WAITING_TWO_HOURS';
      return false;
    }
    if (!stuck.startedAt) {
      stuck.startedAt = this.clock();
      stuck.restartDirection = round.activeDirection === 'LONG' ? 'SHORT' : 'LONG';
      stuck.status = 'HARVESTING_GREEN_LEGS';
      stuck.lastDecision = 'Maximum size has been held for two hours; closing net-profitable legs first.';
      this.event('STUCK_EXIT_STARTED',
        `The two-hour maximum-size timer elapsed; the bot will harvest profitable legs and target +$${STRATEGY.stuckExitNetTargetUsd.toFixed(2)} net for the whole round.`);
    }
    let book;
    try {
      book = await this.freshBook();
    } catch (error) {
      stuck.status = 'WAITING_FOR_FRESH_BOOK';
      stuck.lastCheckedAt = this.clock();
      stuck.lastDecision = `Stuck-round exit is active but waiting for a fresh executable book: ${error.message || String(error)}`;
      round.lastDecision = stuck.lastDecision;
      return true;
    }
    const fullPlan = this.planRoundClose(book);
    stuck.lastCheckedAt = this.clock();
    stuck.projectedRoundNetPnl = fullPlan?.projectedNetPnl ?? null;
    stuck.netTargetUsd = STRATEGY.stuckExitNetTargetUsd;
    if (fullPlan && fullPlan.projectedNetPnl + EPSILON >= STRATEGY.stuckExitNetTargetUsd) {
      stuck.status = 'CLOSING_ROUND';
      stuck.lastDecision = `Whole-round projected net is $${fullPlan.projectedNetPnl.toFixed(2)}; closing all legs at the +$${STRATEGY.stuckExitNetTargetUsd.toFixed(2)} recovery target.`;
      round.lastDecision = stuck.lastDecision;
      for (const { position, fill } of fullPlan.closeFills) {
        this.closePosition(position, fill, 'STUCK_ROUND_NET_200', true);
      }
      if (this.state.positions.length) return true;
      const nextDirection = stuck.restartDirection
        || (round.activeDirection === 'LONG' ? 'SHORT' : 'LONG');
      await this.finishRoundAndRestart(nextDirection, {
        completionStatus: 'STUCK_EXIT_COMPLETE',
        completionReason: 'whole-round net reached $200 after costs',
      });
      return true;
    }

    const greenPlans = this.planProfitableStuckCloses(book);
    if (!greenPlans.length) {
      stuck.status = fullPlan ? 'WAITING_FOR_200_NET' : 'WAITING_FOR_EXIT_DEPTH';
      stuck.lastDecision = fullPlan
        ? `No profitable green leg can be closed while retaining the red side; projected whole-round net is $${fullPlan.projectedNetPnl.toFixed(2)} of $${STRATEGY.stuckExitNetTargetUsd.toFixed(2)}.`
        : 'Waiting for sufficient fresh book depth to price a full-round exit; profitable legs will still be closed when safely executable.';
      round.lastDecision = stuck.lastDecision;
      return true;
    }

    let batchNet = 0;
    let closedCount = 0;
    for (const { position, fill, legNet } of greenPlans) {
      const closed = this.closePosition(position, fill, 'STUCK_GREEN_HARVEST', true);
      if (!closed) continue;
      const net = legNet;
      batchNet += net;
      stuck.harvestedNetPnl += net;
      stuck.harvestedCount += 1;
      closedCount += 1;
      this.event('STUCK_GREEN_LEG_CLOSED',
        `${position.direction} position ${position.id} closed; full-leg net ${net >= 0 ? '+' : ''}$${net.toFixed(2)} after entry/exit fees and funding.`,
        { positionId: position.id, netPnl: net, exitReason: 'STUCK_GREEN_HARVEST' });
    }
    this.reconcileStuckActivePosition(round);
    if (closedCount) {
      stuck.status = 'HARVESTING_GREEN_LEGS';
      stuck.lastDecision = `Closed ${closedCount} profitable leg(s) for ${batchNet >= 0 ? '+' : ''}$${batchNet.toFixed(2)} net after exit fees; cumulative green-leg exit net is ${stuck.harvestedNetPnl >= 0 ? '+' : ''}$${stuck.harvestedNetPnl.toFixed(2)}. Remaining positions stay open until the whole-round net reaches +$${STRATEGY.stuckExitNetTargetUsd.toFixed(2)}.`;
    } else {
      stuck.status = 'WAITING_FOR_EXIT_DEPTH';
      stuck.lastDecision = 'Profitable legs were identified but the current book could not fully close them; retrying with a fresh book.';
    }
    round.lastDecision = stuck.lastDecision;
    return true;
  }

  async closeForTakeProfit() {
    const round = this.state.round;
    if (!round) return false;
    const nextDirection = round.activeDirection === 'LONG' ? 'SHORT' : 'LONG';
    const alreadyClosing = round.phase === 'TAKE_PROFIT_CLOSING';
    let closeFills = [];
    if (this.state.positions.length) {
      const book = await this.freshBook();
      const plan = this.planRoundClose(book);
      if (!plan) {
        round.lastDecision = 'Target touched; waiting for sufficient fresh depth to close every round leg.';
        this.event('TAKE_PROFIT_WAITING_DEPTH', round.lastDecision);
        return false;
      }
      const {
        closeFills: plannedFills,
        currentNotional,
        projectedNetPnl,
        projectedExitFees,
      } = plan;
      closeFills = plannedFills;
      const requiredNetProfit = currentNotional * STRATEGY.netProfitTargetPercent / 100;
      const passed = projectedNetPnl + EPSILON >= requiredNetProfit;
      round.takeProfitProfitCheck = {
        checkedAt: this.clock(),
        currentNotional,
        requiredNetProfit,
        targetPercent: STRATEGY.netProfitTargetPercent,
        projectedRoundNetPnl: projectedNetPnl,
        accumulatedFees: Number(round.fees) || 0,
        projectedExitFees,
        fundingPnl: Number(round.fundingPnl) || 0,
        passed,
      };
      if (!alreadyClosing && !passed) {
        round.lastDecision = `Gap target touched, but projected round net is $${projectedNetPnl.toFixed(2)}; it must reach $${requiredNetProfit.toFixed(2)} (${STRATEGY.netProfitTargetPercent}% of current BTC notional) before TP closes. Existing position and reversal rules remain active.`;
        return false;
      }
    }
    if (!alreadyClosing) {
      round.phase = 'TAKE_PROFIT_CLOSING';
      round.status = 'TAKE_PROFIT_CLOSING';
      round.lastDecision = 'Gap target and size-based round net-profit floor reached; closing all round legs before opening the opposite side.';
    }
    for (const { position, fill } of closeFills) {
      this.closePosition(position, fill, 'FIXED_GAP_TAKE_PROFIT', true);
    }
    if (this.state.positions.length) return false;
    await this.finishRoundAndRestart(nextDirection);
    return true;
  }

  async finishRoundAndRestart(nextDirection, {
    completionStatus = 'TAKE_PROFIT_COMPLETE',
    completionReason = 'gap target',
  } = {}) {
    const completed = this.state.round;
    if (!completed || completed.completedAt) return;
    completed.completedAt = this.clock();
    completed.status = completionStatus;
    completed.netPnl = completed.realizedGross - completed.fees + completed.fundingPnl;
    this.state.account.closedNetPnl += completed.netPnl;
    this.state.account.closedNetEquity += completed.netPnl;
    this.state.completedRounds.unshift(structuredClone(completed));
    this.state.completedRounds.length = Math.min(this.state.completedRounds.length, MAX_ROUNDS);
    const stuckExitCompleted = completionStatus === 'STUCK_EXIT_COMPLETE';
    this.event(stuckExitCompleted ? 'STUCK_EXIT_ROUND_COMPLETED' : 'ROUND_COMPLETED',
      `Round ${completed.id} closed after ${completionReason}; net P&L ${completed.netPnl >= 0 ? '+' : ''}$${completed.netPnl.toFixed(2)} after fees and funding. The next ${nextDirection} base uses closed net equity $${this.state.account.closedNetEquity.toFixed(2)}.`);
    this.state.round = null;
    await this.beginRound(nextDirection);
  }

  async evaluateRound() {
    const round = this.state.round;
    if (!round) {
      await this.beginRound();
      return;
    }
    if (round.phase === 'TAKE_PROFIT_CLOSING') {
      await this.closeForTakeProfit();
      return;
    }
    const mark = Number(this.state.market.mark);
    if (!(mark > 0) || !Number.isFinite(mark)) return;
    this.clearLegacyCostPause(round);
    if (!await this.ensureFixedGapAndCostCheck(round)) return;
    if (!await this.closeMigratedOppositeSide(round)) return;
    if (round.tradingPaused) {
      if (round.phase === 'WAITING_ENTRY' && round.pendingDirection) {
        await this.openSingleSide(round.pendingDirection, { action: 'POST_TP_OPEN' });
      }
      return;
    }
    if (round.phase === 'WAITING_ENTRY') {
      if (round.pendingDirection) {
        await this.openSingleSide(round.pendingDirection, { action: 'POST_TP_OPEN' });
        return;
      }
      if (mark >= round.upperTrigger) await this.handleFirstBreak('LONG');
      else if (mark <= round.lowerTrigger) await this.handleFirstBreak('SHORT');
      return;
    }
    if (round.phase !== 'DIRECTIONAL') return;
    if (await this.manageStuckExit(round)) return;
    const directionSign = round.activeDirection === 'LONG' ? 1 : -1;
    const targetHit = directionSign > 0
      ? mark >= round.targetPrice : mark <= round.targetPrice;
    if (targetHit) {
      await this.closeForTakeProfit();
      return;
    }
    const reversalHit = directionSign > 0
      ? mark <= round.reversalPrice : mark >= round.reversalPrice;
    if (reversalHit && !round.reversalBlocked) await this.reverseActiveSide();
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    const errors = [];
    try {
      if (this.persistenceError) await this.persist();
      await this.refreshMetadata();
      this.updateMark(await this.api.tickers());
      await this.evaluateRound();
      const account = this.account();
      if (account.equityKnown && account.equity > this.state.account.peakEquity) {
        this.state.account.peakEquity = account.equity;
      }
      if (account.equityKnown) {
        this.state.account.maxDrawdown = Math.max(
          this.state.account.maxDrawdown,
          this.state.account.peakEquity - account.equity,
        );
      }
      this.state.status = 'running';
      this.state.statusMessage = this.state.round?.tradingPaused
        ? `WAITING FOR REQUIRED DATA · ${this.state.round.pauseReason || 'valid market/range data unavailable'} · last valid levels retained; execution checks still apply.`
        : this.state.round
          ? `${this.state.round.id} · ${this.state.round.phase}: ${this.state.round.activeDirection || 'waiting for first one-gap move'} · $${this.state.round.gapUsd.toFixed(2)} gap · ${this.state.positions.length} open position${this.state.positions.length === 1 ? '' : 's'}.`
      : 'BTC market is ready; starting the next single-side round.';
    } catch (error) {
      errors.push(error.message || String(error));
      this.state.status = this.instrument ? 'running_with_warnings' : 'waiting';
      this.state.statusMessage = errors[0];
      this.event('SCAN_WAITING', errors[0]);
    } finally {
      const now = this.clock();
      this.state.updatedAt = now;
      const account = this.account();
      const last = this.state.equityCurve.at(-1);
      if (!last || now - last.at >= 30_000) {
        this.state.equityCurve.push({ at: now, equity: account.equity });
        if (this.state.equityCurve.length > MAX_EQUITY_POINTS) {
          this.state.equityCurve = this.state.equityCurve.filter((_, index) => index === 0 || index % 2);
        }
      }
      try {
        await this.persist();
      } catch (error) {
        this.state.status = 'persistence_error';
        this.state.statusMessage = error.message;
      }
      this.busy = false;
    }
  }

  async persist() {
    if (!this.store) return;
    this.state.persistence.enabled = true;
    try {
      this.lastSavedAt = this.clock();
      this.state.persistence.lastSavedAt = this.lastSavedAt;
      await this.store.save(this.state);
      this.persistenceError = null;
      this.state.persistence.error = null;
    } catch (error) {
      this.persistenceError = error.message;
      this.state.persistence.error = error.message;
      this.lastSavedAt = null;
      this.state.persistence.lastSavedAt = null;
      throw error;
    }
  }

  start() {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.scanIntervalMs);
  }

  async stopAndFlush() {
    clearInterval(this.timer);
    this.timer = null;
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 20));
    await this.persist();
  }

  snapshot() {
    const now = this.clock();
    const account = this.account();
    const positions = this.state.positions.map((position) => {
      const sign = position.direction === 'LONG' ? 1 : -1;
      const unrealizedPnl = position.mark > 0
        ? sign * position.quantity * (position.mark - position.entryPrice) : null;
      const notional = position.mark > 0 ? position.quantity * position.mark : null;
      const estimatedExitFee = notional == null ? null : notional * this.takerRate(now);
      return {
        ...structuredClone(position),
        unrealizedPnl,
        netPnlIfClosedNow: unrealizedPnl == null || estimatedExitFee == null
          ? null : position.realizedPnl - position.entryFee - position.exitFees
            + position.fundingPnl + unrealizedPnl - estimatedExitFee,
        notional,
        initialMargin: notional == null ? null : notional / STRATEGY.leverage,
        markAgeMs: Number.isFinite(position.markAt) ? Math.max(0, now - position.markAt) : null,
      };
    });
    const round = structuredClone(this.state.round);
    if (round) {
      const roundPositions = positions.filter((position) => position.roundId === round.id);
      const roundNotional = roundPositions.reduce((sum, position) =>
        sum + (Number(position.notional) || 0), 0);
      const roundNetKnown = account.equityKnown && Number.isFinite(account.floatingPnl)
        && Number.isFinite(account.estimatedExitFees);
      round.liveNetPnl = roundNetKnown
        ? Number(round.realizedGross || 0) - Number(round.fees || 0)
          + Number(round.fundingPnl || 0) + account.floatingPnl - account.estimatedExitFees
        : null;
      round.openNotional = roundNetKnown ? roundNotional : null;
      round.requiredNetProfit = roundNetKnown
        ? (round.stuckExit?.startedAt
          ? STRATEGY.stuckExitNetTargetUsd
          : roundNotional * STRATEGY.netProfitTargetPercent / 100) : null;
      round.netProfitTargetPercent = STRATEGY.netProfitTargetPercent;
      round.netProfitTargetType = round.stuckExit?.startedAt ? 'STUCK_EXIT_NET_USD' : 'GAP_TARGET_PERCENT';
    }
    return {
      ...structuredClone(this.state),
      round,
      strategy: STRATEGY,
      mode: 'PAPER ONLY',
      now,
      account,
      positions,
      persistence: {
        enabled: Boolean(this.store),
        error: this.persistenceError,
        lastSavedAt: this.lastSavedAt,
      },
    };
  }
}

module.exports = {
  BtcHedgeBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  initialState,
  migratePreviousStrategyState,
  maxLeverageForNotional,
  sweepSequence,
  parseFundingInterval,
};
