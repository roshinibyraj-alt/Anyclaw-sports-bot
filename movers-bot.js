'use strict';

const { normalizeReferenceSnapshot } = require('./hyperliquid-reference-api');
const { roundDown } = require('./perps-grid-execution');

const STRATEGY = Object.freeze({
  id: 'polymarket-top-crypto-movers-dollar-exits-v2',
  name: 'Top crypto movers · fixed net exits',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  leverage: 5,
  marginPerUnit: 125,
  notionalPerUnit: 625,
  maxPositions: 20,
  maxLongs: 10,
  maxShorts: 10,
  gainersCount: 10,
  losersCount: 10,
  scanIntervalMs: 5000,
  takeProfitNetUsd: 50,
  stopLossNetUsd: 25,
  rankingWindow: '24h',
  rankingSource: 'Hyperliquid public perpetual markets',
  executionSource: 'Polymarket Perps public mark prices and order books',
  entryRules: 'Short the top 10 and long the bottom 10 eligible crypto perpetuals by 24h percentage change.',
  positionRules: 'One open position per instrument. New entries are capped at 10 longs and 10 shorts; a position remains open until its per-position net P&L trigger fires.',
  riskRules: 'One $125 initial-margin unit per entry ($625 target notional at 5×), shared cross-margin paper account, maximum 10 long and 10 short positions.',
  exitRules: 'Close a position when estimated net P&L if closed now reaches +$50 or -$25, after paid fees, estimated exit taker fee, and funding. The actual book sweep can differ due to slippage.',
});

const HISTORY_RESET_REQUEST_ID = 'top-movers-dollar-exits-20261202-v1';
const MAX_MARK_AGE_MS = 15_000;
const MAX_BOOK_AGE_MS = 15_000;
const MAX_EVENTS = 250;
const MAX_TRADES = 1000;
const MAX_EQUITY_POINTS = 10000;
const EPSILON = 1e-9;

function initialState(now = Date.now(), historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'starting',
    statusMessage: 'Waiting for public market metadata and reference prices.',
    account: {
      startingCapital: STRATEGY.startingCapital,
      cash: STRATEGY.startingCapital,
      realizedPnl: 0,
      fees: 0,
      fundingPnl: 0,
      peakEquity: STRATEGY.startingCapital,
      maxDrawdown: 0,
    },
    instruments: {},
    positions: [],
    trades: [],
    events: [],
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital }],
    tradeCounter: 0,
    rankings: {
      asOf: null,
      referenceAsOf: null,
      eligibleCount: 0,
      skippedCount: 0,
      gainers: [],
      losers: [],
      excluded: [],
    },
    execution: {
      mode: 'PAPER ONLY',
      latencyMs: null,
      leverage: STRATEGY.leverage,
      feeSchedule: [],
      feeEstimates: {},
      feesUpdatedAt: null,
      lastBooks: {},
      fundingNote: 'Funding is estimated at the published hourly funding timestamps using the last available rate and mark.',
    },
    historyReset: historyReset || {
      requestId: HISTORY_RESET_REQUEST_ID,
      archived: false,
      archiveName: null,
      previousTradeCount: 0,
      at: now,
    },
    persistence: { enabled: false, error: null, lastSavedAt: null },
  };
}

function normalizeBook(raw, instrumentId, now) {
  const timestamp = Number(raw?.timestamp);
  if (String(raw?.instrument_id) !== String(instrumentId)
    || !Number.isFinite(timestamp) || timestamp > now + 2000
    || now - timestamp > MAX_BOOK_AGE_MS) {
    throw new Error('Stale, future or mismatched Polymarket execution book');
  }
  const result = { timestamp, sequence: raw.sequence ?? null, bids: [], asks: [] };
  for (const side of ['bids', 'asks']) {
    if (!Array.isArray(raw[side])) throw new Error(`Missing ${side} depth`);
    result[side] = raw[side].map((level) => ({
      price: Number(Array.isArray(level) ? level[0] : level.price),
      quantity: Number(Array.isArray(level) ? level[1] : level.quantity),
    })).filter((level) => Number.isFinite(level.price) && level.price > 0
      && Number.isFinite(level.quantity) && level.quantity > 0)
      .sort((a, b) => side === 'asks' ? a.price - b.price : b.price - a.price);
  }
  if (!result.bids.length || !result.asks.length
    || result.bids[0].price >= result.asks[0].price) throw new Error('Empty or crossed Polymarket book');
  return result;
}

function sweepDepth(levels, requestedQuantity, decimals) {
  let remaining = requestedQuantity;
  let notional = 0;
  const fills = [];
  for (const level of levels) {
    if (remaining <= EPSILON) break;
    const quantity = roundDown(Math.min(remaining, level.quantity), decimals);
    if (!(quantity > 0)) continue;
    fills.push({ price: level.price, quantity, notional: level.price * quantity });
    notional += level.price * quantity;
    remaining = Math.max(0, remaining - quantity);
  }
  return {
    fills,
    filledQuantity: requestedQuantity - remaining,
    remainingQuantity: remaining,
    notional,
    averagePrice: fills.length ? notional / (requestedQuantity - remaining) : null,
    complete: remaining < (10 ** -decimals) / 2,
  };
}

function parseFundingInterval(value) {
  const match = /^(\d+(?:\.\d+)?)(m|h|d)$/i.exec(String(value || '1h'));
  if (!match) return 60 * 60 * 1000;
  const multiplier = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2].toLowerCase()];
  return Number(match[1]) * multiplier;
}

function instrumentBase(instrument) {
  const base = String(instrument.base_asset || instrument.symbol || '').split('-')[0];
  return base.trim().toUpperCase();
}

function isUsableInstrument(instrument) {
  return instrument?.instrument_type === 'perpetual'
    && instrument?.category === 'crypto'
    && !instrument.close_only && !instrument.post_only
    && Number(instrument.max_leverage) >= STRATEGY.leverage
    && Number.isInteger(Number(instrument.quantity_decimals))
    && Number.isInteger(Number(instrument.price_decimals))
    && Number(instrument.min_notional) > 0;
}

function feeRate(state, instrument, liquidity = 'TAKER', now = Date.now()) {
  const override = instrument.fee_override;
  if (override && now >= Number(override.start_time || 0)
    && (override.end_time == null || now < Number(override.end_time))) {
    const rate = Number(override.tiers?.[0]?.[
      liquidity === 'MAKER' ? 'maker_fee_rate' : 'taker_fee_rate'
    ]);
    if (!Number.isFinite(rate)) throw new Error(`Invalid active fee override for ${instrument.symbol}`);
    return rate;
  }
  const rows = state.execution.feeSchedule;
  const row = rows.find((item) => item.instrument_type === 'perpetual'
    && item.category === instrument.category);
  if (!row) {
    if (!['crypto', 'index', 'commodity', 'equity'].includes(instrument.category)) {
      throw new Error(`No verified fee schedule for ${instrument.symbol}`);
    }
    state.execution.feeEstimates[instrument.category] =
      'Published standard tier-0 estimate; category absent from live fee API';
    return liquidity === 'MAKER' ? 0.0002 : 0.0005;
  }
  const tier = (row.tiers || []).find((item) => Number(item.min_volume_30d) === 0) || row;
  const rate = Number(tier[liquidity === 'MAKER' ? 'maker_fee_rate' : 'taker_fee_rate']);
  if (!Number.isFinite(rate)) throw new Error(`Invalid fee schedule for ${instrument.symbol}`);
  return rate;
}

function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = { value: await worker(items[index], index) };
      } catch (error) {
        results[index] = { error };
      }
    }
  };
  return Promise.all(Array.from({ length: Math.min(limit, items.length) }, run)).then(() => results);
}

class PerpsMoverBot {
  constructor({
    api,
    referenceApi,
    store = null,
    clock = Date.now,
    scanIntervalMs = STRATEGY.scanIntervalMs,
    gainersCount = STRATEGY.gainersCount,
    losersCount = STRATEGY.losersCount,
    historyReset = null,
  } = {}) {
    if (!api || !referenceApi) throw new Error('Polymarket and reference APIs are required');
    this.api = api;
    this.referenceApi = referenceApi;
    this.store = store;
    this.clock = clock;
    this.scanIntervalMs = scanIntervalMs;
    this.gainersCount = gainersCount;
    this.losersCount = losersCount;
    this.state = initialState(clock(), historyReset);
    this.timer = null;
    this.busy = false;
    this.persistenceError = null;
    this.lastSavedAt = null;
    this.instrumentRows = [];
    this.executionRows = [];
    this.entryFailures = new Map();
    this.lastTickerRows = [];
    this.referenceAssets = new Map();
  }

  event(type, message, extra = {}) {
    this.state.events.unshift({ timestamp: this.clock(), type, message, ...extra });
    if (this.state.events.length > MAX_EVENTS) this.state.events.length = MAX_EVENTS;
  }

  validateState(saved) {
    if (!saved || saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
      || !Array.isArray(saved.positions) || !Array.isArray(saved.trades)
      || !Array.isArray(saved.events) || !saved.account
      || Number(saved.account.startingCapital) !== STRATEGY.startingCapital
      || !Number.isFinite(Number(saved.account.cash))) {
      throw new Error('Top-movers paper ledger mismatch; refusing to import unrelated history.');
    }
    for (const position of saved.positions) {
      if (!(Number(position.quantity) > 0) || !(Number(position.entryPrice) > 0)
        || !['LONG', 'SHORT'].includes(position.direction)) {
        throw new Error('Invalid saved top-movers position');
      }
    }
  }

  async initialize() {
    const saved = await this.store?.load();
    if (saved) {
      this.validateState(saved);
      this.state = saved;
      this.state.status = 'starting';
      this.state.statusMessage = 'Restored the paper ledger; refreshing live prices and rankings.';
    }
    this.state.persistence.enabled = Boolean(this.store);
    await this.persist();
  }

  account() {
    const now = this.clock();
    const stale = this.state.positions.filter((position) => position.quantity > 0
      && (!Number.isFinite(position.markAt) || position.markAt > now
        || now - position.markAt > MAX_MARK_AGE_MS)).map((position) => position.symbol);
    let floatingPnl = 0;
    let openNotional = 0;
    let initialMargin = 0;
    let estimatedExitFees = 0;
    for (const position of this.state.positions) {
      if (!(position.quantity > 0) || !(position.mark > 0)) continue;
      const direction = position.direction === 'LONG' ? 1 : -1;
      floatingPnl += direction * position.quantity * (position.mark - position.entryPrice);
      const notional = position.quantity * position.mark;
      openNotional += notional;
      initialMargin += notional / STRATEGY.leverage;
      const instrument = this.executionRows.find((row) => String(row.instrument_id) === String(position.instrumentId))
        || {
          instrument_type: 'perpetual',
          category: position.category || 'crypto',
          symbol: position.symbol,
          fee_override: null,
        };
      estimatedExitFees += notional * feeRate(this.state, instrument, 'TAKER', now);
    }
    const known = stale.length === 0;
    const equity = known ? this.state.account.cash + floatingPnl - estimatedExitFees : null;
    const openLongCount = this.state.positions.filter((position) => position.direction === 'LONG').length;
    const openShortCount = this.state.positions.filter((position) => position.direction === 'SHORT').length;
    const availableSideSlots = Math.max(0, STRATEGY.maxLongs - openLongCount)
      + Math.max(0, STRATEGY.maxShorts - openShortCount);
    const availablePositionSlots = Math.max(0, STRATEGY.maxPositions - this.state.positions.length);
    const feeReservePerUnit = STRATEGY.notionalPerUnit * 0.0005;
    const affordableUnits = known
      ? Math.max(0, Math.floor((equity - initialMargin) / (STRATEGY.marginPerUnit + feeReservePerUnit)))
      : null;
    return {
      ...this.state.account,
      equityKnown: known,
      stalePositions: stale,
      floatingPnl: known ? floatingPnl : null,
      estimatedExitFees: known ? estimatedExitFees : null,
      equity,
      openNotional,
      initialMargin,
      freeMargin: known ? equity - initialMargin : null,
      marginUtilization: known && equity > 0 ? initialMargin / equity : null,
      openPositionCount: this.state.positions.length,
      openLongCount,
      openShortCount,
      availableUnits: known
        ? Math.min(availablePositionSlots, availableSideSlots, affordableUnits)
        : null,
    };
  }

  async refreshMetadata(force = false) {
    const now = this.clock();
    if (!force && this.instrumentRows.length && this.state.execution.feesUpdatedAt
      && now - this.state.execution.feesUpdatedAt < 60 * 60 * 1000) return;
    const [instruments, fees] = await Promise.all([this.api.instruments(), this.api.fees()]);
    if (!Array.isArray(instruments) || !Array.isArray(fees?.fee_schedule)) {
      throw new Error('Polymarket instrument metadata or fee schedule unavailable');
    }
    const eligible = instruments.filter(isUsableInstrument);
    const mapped = {};
    const heldIds = new Set(this.state.positions.map((position) => String(position.instrumentId)));
    for (const instrument of instruments.filter((row) => isUsableInstrument(row)
      || heldIds.has(String(row.instrument_id)))) {
      mapped[String(instrument.instrument_id)] = {
        id: Number(instrument.instrument_id),
        symbol: String(instrument.symbol),
        baseAsset: instrumentBase(instrument),
        category: instrument.category,
        instrumentType: instrument.instrument_type,
        quantityDecimals: Number(instrument.quantity_decimals),
        priceDecimals: Number(instrument.price_decimals),
        minNotional: Number(instrument.min_notional),
        maxLeverage: Number(instrument.max_leverage),
        riskTiers: instrument.risk_tiers || [],
        feeOverride: instrument.fee_override || null,
        fundingInterval: instrument.funding_interval || '1h',
      };
    }
    this.instrumentRows = eligible;
    this.executionRows = instruments;
    this.state.instruments = mapped;
    this.state.execution.feeSchedule = fees.fee_schedule;
    this.state.execution.feesUpdatedAt = now;
  }

  updateMarks(rows) {
    if (!Array.isArray(rows)) throw new Error('Polymarket mark prices unavailable');
    const now = this.clock();
    const map = new Map(rows.map((row) => [String(row.instrument_id), row]));
    this.lastTickerRows = rows;
    for (const position of this.state.positions) {
      const ticker = map.get(String(position.instrumentId));
      const mark = Number(ticker?.mark_price);
      const at = Number(ticker?.timestamp);
      if (!(mark > 0) || !Number.isFinite(mark) || !Number.isFinite(at)
        || at > now + 2000 || now - at > MAX_MARK_AGE_MS) {
        position.markStale = true;
        continue;
      }
      position.mark = mark;
      position.markAt = at;
      position.markStale = false;
      const rate = Number(ticker.funding_rate);
      const nextFunding = Number(ticker.next_funding);
      if (Number.isFinite(rate) && Math.abs(rate) <= 0.04
        && Number.isFinite(nextFunding) && nextFunding > 0) {
        this.applyFunding(position, rate, nextFunding, mark, now);
        position.fundingQuote = { rate, deadline: nextFunding, observedAt: at };
      }
    }
  }

  applyFunding(position, rate, nextFunding, mark, now) {
    const previous = position.fundingQuote;
    const lastApplied = Number(position.lastFundingAt || 0);
    if (!previous || previous.deadline > now || previous.deadline <= lastApplied) return;
    const instrument = this.state.instruments[String(position.instrumentId)];
    const interval = parseFundingInterval(instrument?.fundingInterval);
    const periods = Math.floor((now - previous.deadline) / interval) + 1;
    const direction = position.direction === 'LONG' ? 1 : -1;
    const payment = -direction * position.quantity * mark * previous.rate * periods;
    this.state.account.cash += payment;
    this.state.account.fundingPnl += payment;
    position.fundingPnl = Number(position.fundingPnl || 0) + payment;
    position.lastFundingAt = previous.deadline + (periods - 1) * interval;
    this.event('FUNDING_ESTIMATE',
      `${position.symbol}: estimated ${periods} funding settlement${periods === 1 ? '' : 's'}: ${payment >= 0 ? '+' : ''}$${payment.toFixed(4)}.`);
  }

  updateRankings(payload) {
    const now = this.clock();
    const assets = normalizeReferenceSnapshot(payload, now);
    this.referenceAssets = assets;
    const candidates = [];
    const excluded = [];
    for (const instrument of this.instrumentRows) {
      const symbol = String(instrument.symbol);
      const base = instrumentBase(instrument);
      const reference = assets.get(base);
      if (!reference) {
        excluded.push({ symbol, reason: 'No matching reference-market data' });
        continue;
      }
      const ticker = this.lastTickerRows.find((row) => String(row.instrument_id) === String(instrument.instrument_id));
      const mark = Number(ticker?.mark_price);
      const at = Number(ticker?.timestamp);
      if (!(mark > 0) || !Number.isFinite(at) || at > now + 2000 || now - at > MAX_MARK_AGE_MS) {
        excluded.push({ symbol, reason: 'Polymarket mark is missing or stale' });
        continue;
      }
      candidates.push({
        instrumentId: Number(instrument.instrument_id),
        symbol,
        baseAsset: base,
        category: instrument.category,
        changePercent: reference.changePercent,
        referenceCoin: reference.coin,
        referenceMark: reference.mark,
        previousDayMark: reference.previousDayMark,
        polymarketMark: mark,
        markAt: at,
      });
    }
    const gainers = [...candidates].sort((a, b) => b.changePercent - a.changePercent)
      .slice(0, this.gainersCount).map((row, index) => ({
        ...row, rank: index + 1, direction: 'SHORT', label: '24h gainer',
      }));
    const losers = [...candidates].sort((a, b) => a.changePercent - b.changePercent)
      .slice(0, this.losersCount).map((row, index) => ({
        ...row, rank: index + 1, direction: 'LONG', label: '24h loser',
      }));
    this.state.rankings = {
      asOf: now,
      referenceAsOf: now,
      referenceSource: STRATEGY.rankingSource,
      eligibleCount: candidates.length,
      skippedCount: excluded.length,
      gainers,
      losers,
      excluded: excluded.slice(0, 20),
    };
    return [...gainers, ...losers];
  }

  positionFor(instrumentId) {
    return this.state.positions.find((position) => String(position.instrumentId) === String(instrumentId));
  }

  async entryMarket(candidate, rawBook = null) {
    const instrument = this.instrumentRows.find((row) => String(row.instrument_id) === String(candidate.instrumentId));
    const metadata = this.state.instruments[String(candidate.instrumentId)];
    if (!instrument || !metadata) return;
    if (this.positionFor(candidate.instrumentId)) return;
    if (this.state.positions.length >= STRATEGY.maxPositions) return;
    const sameSideCount = this.state.positions.filter((position) => position.direction === candidate.direction).length;
    const sideLimit = candidate.direction === 'LONG' ? STRATEGY.maxLongs : STRATEGY.maxShorts;
    if (sameSideCount >= sideLimit) return;
    const account = this.account();
    if (!account.equityKnown || !(account.freeMargin > 0)) return;

    const book = normalizeBook(
      rawBook || await this.api.book(candidate.instrumentId),
      candidate.instrumentId,
      this.clock(),
    );
    const bookKey = `${book.sequence ?? ''}:${book.timestamp}`;
    if (this.state.execution.lastBooks[String(candidate.instrumentId)] === bookKey) {
      this.event('ENTRY_WAITING_BOOK', `${candidate.symbol}: waiting for a new book snapshot.`);
      return;
    }
    const sign = candidate.direction === 'LONG' ? 1 : -1;
    const levels = book[sign > 0 ? 'asks' : 'bids'];
    const referencePrice = levels[0]?.price;
    if (!(referencePrice > 0)) return;
    const requestedNotional = STRATEGY.notionalPerUnit;
    const requestedQuantity = roundDown(requestedNotional / referencePrice, metadata.quantityDecimals);
    if (!(requestedQuantity > 0)) return;
    const result = sweepDepth(levels, requestedQuantity, metadata.quantityDecimals);
    if (!result.complete || !(result.filledQuantity > 0)) {
      this.state.execution.lastBooks[String(candidate.instrumentId)] = bookKey;
      this.event('ENTRY_SKIPPED_DEPTH',
        `${candidate.symbol}: $${requestedNotional.toFixed(2)} target notional did not fit fully in the current book; no partial unit opened.`);
      return;
    }
    const notional = result.notional;
    const fee = notional * feeRate(this.state, instrument, 'TAKER', this.clock());
    const margin = notional / STRATEGY.leverage;
    const latestAccount = this.account();
    if (!latestAccount.equityKnown || latestAccount.freeMargin < margin + fee) {
      this.state.execution.lastBooks[String(candidate.instrumentId)] = bookKey;
      this.event('ENTRY_SKIPPED_MARGIN',
        `${candidate.symbol}: shared cross-margin equity cannot fund the full $125 unit plus fees.`);
      return;
    }
    this.state.execution.lastBooks[String(candidate.instrumentId)] = bookKey;
    this.state.account.cash -= fee;
    this.state.account.fees += fee;
    this.state.tradeCounter += 1;
    const position = {
      id: `mover-${this.state.tradeCounter}`,
      instrumentId: Number(candidate.instrumentId),
      symbol: candidate.symbol,
      baseAsset: candidate.baseAsset,
      category: candidate.category,
      direction: candidate.direction,
      entryAt: this.clock(),
      entryPrice: result.averagePrice,
      entryNotional: notional,
      initialQuantity: result.filledQuantity,
      quantity: result.filledQuantity,
      margin: margin,
      entryFee: fee,
      exitFees: 0,
      realizedPnl: 0,
      fundingPnl: 0,
      mark: Number(candidate.polymarketMark),
      markAt: Number(candidate.markAt),
      markStale: false,
      referenceChangePercent: candidate.changePercent,
      referenceMarkAtEntry: this.referenceAssets.get(candidate.baseAsset)?.mark ?? null,
      rankingSide: candidate.label,
      entryRank: candidate.rank,
      takeProfitNetUsd: STRATEGY.takeProfitNetUsd,
      stopLossNetUsd: STRATEGY.stopLossNetUsd,
      exitTriggered: null,
      exitTriggerPrice: null,
      exitTriggerNetPnl: null,
      exitTriggeredAt: null,
      exitNotional: 0,
      lastBookAt: book.timestamp,
      fundingQuote: null,
      lastFundingAt: 0,
      lastDecision: 'Open; held until estimated net P&L reaches +$50 or -$25.',
    };
    const ticker = this.lastTickerRows.find((row) => String(row.instrument_id) === String(candidate.instrumentId));
    if (ticker) {
      const rate = Number(ticker.funding_rate);
      const deadline = Number(ticker.next_funding);
      if (Number.isFinite(rate) && Math.abs(rate) <= 0.04 && Number.isFinite(deadline) && deadline > this.clock()) {
        position.fundingQuote = { rate, deadline, observedAt: Number(ticker.timestamp) };
      }
    }
    this.state.positions.push(position);
    this.state.trades.unshift({
      id: position.id,
      timestamp: position.entryAt,
      symbol: position.symbol,
      direction: position.direction,
      action: 'OPEN',
      quantity: position.quantity,
      price: position.entryPrice,
      notional,
      fee,
      realizedPnl: 0,
      netPnl: -fee,
      fillStatus: 'FULL_FILL',
      rankingSide: position.rankingSide,
      rank: position.entryRank,
      changePercent: position.referenceChangePercent,
      takeProfitNetUsd: STRATEGY.takeProfitNetUsd,
      stopLossNetUsd: STRATEGY.stopLossNetUsd,
    });
    this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);
    this.event('POSITION_OPENED',
      `${candidate.direction} ${candidate.symbol} from ${candidate.label} rank #${candidate.rank} (${candidate.changePercent.toFixed(2)}%); $${notional.toFixed(2)} notional, $${margin.toFixed(2)} margin; net exit thresholds +$${STRATEGY.takeProfitNetUsd}/-$${STRATEGY.stopLossNetUsd}.`);
  }

  positionNetPnlIfClosed(position) {
    if (position.markStale || !(position.mark > 0) || !(position.quantity > 0)) return null;
    const direction = position.direction === 'LONG' ? 1 : -1;
    const instrument = this.executionRows.find((row) => String(row.instrument_id) === String(position.instrumentId))
      || {
        instrument_type: 'perpetual',
        category: position.category || 'crypto',
        symbol: position.symbol,
        fee_override: null,
      };
    const estimatedExitFee = position.quantity * position.mark
      * feeRate(this.state, instrument, 'TAKER', this.clock());
    const floatingGross = direction * position.quantity * (position.mark - position.entryPrice);
    return Number(position.realizedPnl || 0) + floatingGross
      - Number(position.entryFee || 0) - Number(position.exitFees || 0)
      + Number(position.fundingPnl || 0) - estimatedExitFee;
  }

  async processPositionExit(position) {
    if (position.markStale || !(position.mark > 0)) return;
    const direction = position.direction === 'LONG' ? 1 : -1;
    if (!position.exitTriggered) {
      const estimatedNetPnl = this.positionNetPnlIfClosed(position);
      if (estimatedNetPnl <= -STRATEGY.stopLossNetUsd) {
        position.exitTriggered = 'STOP_LOSS';
        position.exitTriggerPrice = position.mark;
        position.exitTriggerNetPnl = estimatedNetPnl;
      } else if (estimatedNetPnl >= STRATEGY.takeProfitNetUsd) {
        position.exitTriggered = 'TAKE_PROFIT';
        position.exitTriggerPrice = position.mark;
        position.exitTriggerNetPnl = estimatedNetPnl;
      }
      if (position.exitTriggered) {
        position.exitTriggeredAt = this.clock();
        position.lastDecision = `${position.exitTriggered.replace('_', ' ')} triggered at estimated net P&L $${estimatedNetPnl.toFixed(2)}; sweeping fresh Polymarket depth until fully closed.`;
        this.event('EXIT_TRIGGERED',
          `${position.symbol}: ${position.exitTriggered.replace('_', ' ')} triggered at estimated net P&L $${estimatedNetPnl.toFixed(2)}; closing by book sweep.`);
      }
    }
    if (!position.exitTriggered) return;

    const instrument = this.executionRows.find((row) => String(row.instrument_id) === String(position.instrumentId));
    const metadata = this.state.instruments[String(position.instrumentId)];
    if (!instrument || !metadata || !(position.quantity > 0)) return;
    const raw = await this.api.book(position.instrumentId);
    const book = normalizeBook(raw, position.instrumentId, this.clock());
    if (book.timestamp <= Number(position.lastBookAt || 0)) {
      position.lastDecision = 'Exit triggered; waiting for a newer book snapshot.';
      return;
    }
    const sign = direction > 0 ? -1 : 1;
    const levels = book[sign > 0 ? 'asks' : 'bids'];
    const result = sweepDepth(levels, position.quantity, metadata.quantityDecimals);
    if (!(result.filledQuantity > 0)) {
      position.lastDecision = 'Exit triggered; no executable depth yet.';
      return;
    }
    const fee = result.notional * feeRate(this.state, instrument, 'TAKER', this.clock());
    const gross = direction * result.filledQuantity * (result.averagePrice - position.entryPrice);
    const netClose = gross - fee;
    position.quantity = Math.max(0, position.quantity - result.filledQuantity);
    position.realizedPnl += gross;
    position.exitFees += fee;
    position.exitNotional += result.notional;
    position.lastBookAt = book.timestamp;
    this.state.account.cash += netClose;
    this.state.account.realizedPnl += gross;
    this.state.account.fees += fee;
    this.state.tradeCounter += 1;
    this.state.trades.unshift({
      id: `mover-${this.state.tradeCounter}`,
      positionId: position.id,
      timestamp: this.clock(),
      symbol: position.symbol,
      direction: position.direction,
      action: 'CLOSE_FILL',
      exitReason: position.exitTriggered,
      quantity: result.filledQuantity,
      price: result.averagePrice,
      notional: result.notional,
      fee,
      realizedPnl: gross,
      netPnl: netClose,
      fillStatus: result.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
    });
    this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);

    const step = 10 ** -metadata.quantityDecimals;
    if (position.quantity < step / 2) {
      const closed = {
        ...position,
        quantity: 0,
        exitAt: this.clock(),
        exitPrice: position.exitNotional / Math.max(EPSILON, position.initialQuantity),
        exitNotional: position.exitNotional,
        grossPnl: position.realizedPnl,
        totalFees: position.entryFee + position.exitFees,
        netPnl: position.realizedPnl - position.entryFee - position.exitFees + position.fundingPnl,
        exitReason: position.exitTriggered,
      };
      this.state.trades.unshift({
        id: `${position.id}-closed`,
        timestamp: closed.exitAt,
        symbol: position.symbol,
        direction: position.direction,
        action: 'CLOSED',
        entryPrice: position.entryPrice,
        exitPrice: closed.exitPrice,
        quantity: position.initialQuantity,
        grossPnl: closed.grossPnl,
        fees: closed.totalFees,
        fundingPnl: closed.fundingPnl,
        netPnl: closed.netPnl,
        exitReason: closed.exitReason,
        rankAtEntry: position.entryRank,
      });
      this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);
      this.state.positions = this.state.positions.filter((item) => item.id !== position.id);
      this.event('POSITION_CLOSED',
        `${position.direction} ${position.symbol} closed by ${position.exitTriggered.replace('_', ' ')}; net P&L $${closed.netPnl.toFixed(2)} after fees and funding.`);
    } else {
      position.lastDecision = `Exit triggered; ${position.quantity.toFixed(metadata.quantityDecimals)} units remain after partial book fill.`;
      this.event('EXIT_PARTIAL_FILL',
        `${position.symbol}: ${result.filledQuantity} closed; ${position.quantity} remains. The stop/target exit stays active.`);
    }
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    const errors = [];
    try {
      if (this.persistenceError) await this.persist();
      try {
        await this.refreshMetadata();
      } catch (error) {
        if (!this.instrumentRows.length) throw error;
        errors.push(`Metadata refresh: ${error.message}`);
      }

      const tickers = await this.api.tickers();
      this.updateMarks(tickers);

      for (const position of [...this.state.positions]) {
        try {
          await this.processPositionExit(position);
        } catch (error) {
          position.lastDecision = `Exit check waiting: ${error.message}`;
          errors.push(`${position.symbol} exit: ${error.message}`);
        }
      }

      const reference = await this.referenceApi.marketSnapshot();
      const candidates = this.updateRankings(reference);
      const alreadyOpen = new Set(this.state.positions.map((position) => String(position.instrumentId)));
      const now = this.clock();
      const available = this.account();
      const openLongs = this.state.positions.filter((position) => position.direction === 'LONG').length;
      const openShorts = this.state.positions.filter((position) => position.direction === 'SHORT').length;
      const toOpen = available.equityKnown && available.freeMargin >= STRATEGY.marginPerUnit
        ? candidates.filter((candidate) => !alreadyOpen.has(String(candidate.instrumentId)))
          .filter((candidate) => this.state.positions.length < STRATEGY.maxPositions)
          .filter((candidate) => candidate.direction === 'LONG'
            ? openLongs < STRATEGY.maxLongs : openShorts < STRATEGY.maxShorts)
          .filter((candidate) => (this.entryFailures.get(candidate.baseAsset) || 0) <= now)
        : [];
      const prepared = await mapLimit(toOpen, 4, async (candidate) => {
        const book = await this.api.book(candidate.instrumentId);
        return { candidate, book };
      });
      for (const [index, item] of prepared.entries()) {
        if (item.error) {
          const candidate = toOpen[index];
          if (candidate) {
            this.entryFailures.set(candidate.baseAsset, this.clock() + 60_000);
            this.event('ENTRY_DATA_UNAVAILABLE',
              `${candidate.symbol}: entry data unavailable; retrying after a short cooldown.`);
            errors.push(`${candidate.symbol} entry data: ${item.error.message}`);
          } else errors.push(`Candidate entry data: ${item.error.message}`);
          continue;
        }
        const { candidate, book } = item.value;
        this.entryFailures.delete(candidate.baseAsset);
        try {
          await this.entryMarket(candidate, book);
        } catch (error) {
          errors.push(`${candidate.symbol} entry: ${error.message}`);
        }
      }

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
      this.state.status = errors.length ? 'running_with_warnings' : 'running';
      this.state.statusMessage = errors.length
        ? errors.slice(0, 3).join(' · ')
        : `Scanning ${this.state.rankings.eligibleCount} eligible crypto perps every ${Math.round(this.scanIntervalMs / 1000)}s; ${this.state.positions.length}/${STRATEGY.maxPositions} positions open (${this.state.positions.filter((position) => position.direction === 'LONG').length} long, ${this.state.positions.filter((position) => position.direction === 'SHORT').length} short).`;
    } catch (error) {
      this.state.status = 'waiting';
      this.state.statusMessage = error.message;
      errors.push(error.message);
      this.event('SCAN_WAITING', error.message);
    } finally {
      const now = this.clock();
      this.state.updatedAt = now;
      const equity = this.account().equity;
      const last = this.state.equityCurve.at(-1);
      if (!last || now - last.at >= 30_000) {
        this.state.equityCurve.push({ at: now, equity });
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
      const direction = position.direction === 'LONG' ? 1 : -1;
      const unrealizedPnl = position.mark > 0
        ? direction * position.quantity * (position.mark - position.entryPrice) : null;
      return {
        ...structuredClone(position),
        unrealizedPnl,
        notional: position.mark > 0 ? position.quantity * position.mark : null,
        initialMargin: position.mark > 0 ? position.quantity * position.mark / STRATEGY.leverage : null,
        movePercent: position.mark > 0
          ? direction * (position.mark / position.entryPrice - 1) * 100 : null,
        markAgeMs: Number.isFinite(position.markAt) ? Math.max(0, now - position.markAt) : null,
        netPnlIfClosedNow: this.positionNetPnlIfClosed(position),
        takeProfitNetUsd: STRATEGY.takeProfitNetUsd,
        stopLossNetUsd: STRATEGY.stopLossNetUsd,
      };
    });
    return {
      ...structuredClone(this.state),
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
  PerpsMoverBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  initialState,
  normalizeBook,
  sweepDepth,
  feeRate,
};
