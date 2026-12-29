'use strict';

const { BtcVolatilityValueBot } = require('./btc-last-trade-drop-bot');
const {
  EPSILON,
  feeScheduleFor,
  takerFeePerShare,
} = require('./btc-volatility-edge-strategy');

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-independent-dip-recovery-ladder-paper-v1',
  name: 'BTC 5m · independent dip-recovery ladder',
  mode: 'PAPER ONLY',
  market: 'BTC 5-minute UP/DOWN',
  signalSource: 'Polymarket CLOB UP/DOWN best asks',
  indicator: 'Independent CLOB dip-and-recovery levels',
  startingCapital: 10_000,
  entryBandMinAsk: 0.55,
  entryBandMaxAsk: 0.60,
  baseDipThreshold: 0.40,
  dipStep: 0.05,
  sharesPerDipStep: 100,
  maxDipLevels: 8,
  hardStopBestBid: 0.20,
  windowMs: 5 * 60_000,
  pollIntervalMs: 500,
  equitySampleMs: 30_000,
  quoteMaxAgeMs: 10_000,
  bookMaxAgeMs: 5_000,
  maxAskForFill: 0.60,
  entryRule: 'Monitor UP and DOWN independently. Arm each side’s dip level when its best ask falls strictly below $0.40, $0.35, $0.30, $0.25, $0.20, $0.15, $0.10, or $0.05. Each reached level can enter once per side and window after recovery, only when the best ask is above $0.55 and at or below $0.60. Level sizes are 100, 200, 300, 400, 500, 600, 700, and 800 shares respectively. Require full visible ask depth through $0.60 and enough paper cash including fees; never record partial buys.',
  reversalRule: 'UP and DOWN dip levels are independent. A dip below multiple levels arms every reached level; each gets its own one-time entry when that side’s ask recovers into the entry band.',
  exitRule: 'For each open position, trigger a hard stop when that side’s best bid is at or below $0.20. Sell available visible bid depth and keep retrying any remainder on fresh books. Positions not stopped out remain open for official settlement.',
  paperOnly: true,
  liveOrderSubmission: false,
});

const RESET_REQUEST_ID = 'anyclaw-btc5m-independent-dip-recovery-reset-20261229-v1';
const SIDES = ['UP', 'DOWN'];
const MAX_ROWS = 5000;
const MAX_WINDOWS = 1500;
const MAX_EVENTS = 300;
const MAX_EQUITY_POINTS = 5000;
const NOOP_SPOT_FEED = Object.freeze({
  start() {},
  stop() {},
  snapshot: () => ({ status: 'NOT_USED' }),
});

const DIP_LEVELS = Object.freeze(Array.from(
  { length: STRATEGY.maxDipLevels },
  (_, index) => Object.freeze({
    id: `dip-${String(Math.round((STRATEGY.baseDipThreshold - index * STRATEGY.dipStep) * 100)).padStart(2, '0')}`,
    threshold: round(STRATEGY.baseDipThreshold - index * STRATEGY.dipStep, 2),
    shares: STRATEGY.sharesPerDipStep * (index + 1),
    index,
  }),
));

function round(value, places = 6) {
  const scale = 10 ** places;
  return Math.round((Number(value) + Number.EPSILON) * scale) / scale;
}

function fixedShareBuyPlan(book, targetShares, schedule, maxPrice = Infinity, minPrice = 0) {
  const asks = Array.isArray(book?.asks) ? book.asks : [];
  let remaining = Number(targetShares);
  if (!(remaining > EPSILON) || !Number.isFinite(remaining)) return null;
  const requestedShares = remaining;
  let shares = 0;
  let notional = 0;
  let fees = 0;
  const fills = [];
  const sortedAsks = asks
    .map((level, levelIndex) => ({ level, levelIndex }))
    .sort((a, b) => Number(a.level?.price) - Number(b.level?.price));
  const firstValidAsk = sortedAsks.find(({ level }) =>
    Number(level?.price) > 0 && Number(level?.price) <= 1);
  if (firstValidAsk && Number(firstValidAsk.level.price) < Number(minPrice)) return null;
  for (const { level, levelIndex } of sortedAsks) {
    const price = Number(level.price);
    const available = Number(level.availableSize ?? level.size);
    if (price > Number(maxPrice)) break;
    if (price < Number(minPrice)) return null;
    if (!(price > 0 && price <= 1)
      || !(available > EPSILON) || !(remaining > EPSILON)) continue;
    const feePerShare = takerFeePerShare(price, schedule);
    let fillShares = Math.floor(Math.min(available, remaining) * 1_000_000) / 1_000_000;
    if (!(fillShares > EPSILON)) continue;
    let gross = fillShares * price;
    let fee = round(fillShares * feePerShare, 5);
    fills.push({
      price,
      shares: round(fillShares),
      notional: round(gross),
      fee,
      feePerShare: round(feePerShare, 8),
      visibleSize: available,
      levelIndex,
    });
    shares += fillShares;
    notional += gross;
    fees += fee;
    remaining = Math.max(0, requestedShares - shares);
  }
  const totalCost = notional + fees;
  if (remaining > EPSILON) return null;
  return {
    shares: round(requestedShares),
    notional: round(notional),
    fees: round(fees, 5),
    totalCost: round(totalCost),
    averagePrice: round(notional / requestedShares),
    allInAveragePrice: round(totalCost / requestedShares),
    fills,
  };
}

function createDipLevelStates() {
  return Object.fromEntries(SIDES.map((side) => [side, DIP_LEVELS.map((level) => ({
    id: level.id,
    threshold: level.threshold,
    shares: level.shares,
    state: 'WAITING_FOR_DIP',
    dipAt: null,
    lowestAsk: null,
    positionId: null,
    orderId: null,
    blockedReason: null,
    lastBlockedLogAt: null,
  }))]));
}

function createInitialState(now, historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'starting',
    statusMessage: 'Starting the independent CLOB dip-recovery paper bot.',
    account: {
      startingCapital: STRATEGY.startingCapital,
      cash: STRATEGY.startingCapital,
      realizedPnl: 0,
      totalEntryCost: 0,
      totalFees: 0,
    },
    currentWindowStart: null,
    windows: [],
    positions: [],
    orders: [],
    trades: [],
    events: [],
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital, cash: STRATEGY.startingCapital }],
    lastEquitySampleAt: now,
    marketFeed: {
      status: 'WAITING',
      connectedAt: null,
      lastMessageAt: null,
      reconnectCount: 0,
      error: null,
    },
    historyReset: historyReset || {
      requestId: RESET_REQUEST_ID,
      archived: false,
      archiveName: null,
      previousStrategyId: null,
      previousTradeCount: 0,
      previousPositionRecordCount: 0,
      previousOpenPositionCount: 0,
      previousCash: null,
      at: now,
    },
    persistence: { enabled: false, error: null, lastSavedAt: null },
  };
}

class BtcSupertrendFlipBot extends BtcVolatilityValueBot {
  constructor(options = {}) {
    super({
      ...options,
      spotFeed: NOOP_SPOT_FEED,
      windowMs: STRATEGY.windowMs,
      pollIntervalMs: options.pollIntervalMs || STRATEGY.pollIntervalMs,
    });
    this.initialHistoryReset = options.historyReset || null;
    this.entrySequence = 0;
    this.persistenceDirty = true;
    this.state = createInitialState(this.now(), this.initialHistoryReset);
    this.state.persistence.enabled = Boolean(this.store);
  }

  async initialize() {
    const saved = this.store?.load?.();
    const requestedLedgerReset = Boolean(saved
      && this.initialHistoryReset?.requestId === RESET_REQUEST_ID
      && saved.historyReset?.requestId !== RESET_REQUEST_ID);
    if (requestedLedgerReset) {
      this.state = createInitialState(this.now(), this.initialHistoryReset);
      this.entrySequence = 0;
    } else if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
        || !saved.account || !Number.isFinite(Number(saved.account.cash))
        || !Array.isArray(saved.positions) || !Array.isArray(saved.trades)) {
        throw new Error('The saved ledger does not match the active BTC dip-recovery ladder strategy.');
      }
      this.state = saved;
      this.state.windows = Array.isArray(this.state.windows) ? this.state.windows : [];
      this.state.positions = Array.isArray(this.state.positions) ? this.state.positions : [];
      this.state.orders = Array.isArray(this.state.orders) ? this.state.orders : [];
      this.state.trades = Array.isArray(this.state.trades) ? this.state.trades : [];
      this.state.events = Array.isArray(this.state.events) ? this.state.events : [];
      this.state.equityCurve = Array.isArray(this.state.equityCurve) ? this.state.equityCurve : [];
      this.state.account.totalEntryCost = Number(this.state.account.totalEntryCost) || 0;
      this.state.account.totalFees = Number(this.state.account.totalFees) || 0;
      this.entrySequence = Number(this.state.entrySequence) || this.state.positions.length;
      this.state.historyReset ||= this.initialHistoryReset || createInitialState(this.now()).historyReset;
      for (const window of this.state.windows) {
        window.dipLevels ||= createDipLevelStates();
      }
      for (const position of this.state.positions) {
        position.stopLossState ||= 'ARMED';
      }
    } else {
      this.state = createInitialState(this.now(), this.initialHistoryReset);
      this.entrySequence = 0;
    }
    this.state.status = 'running';
    this.state.persistence ||= { enabled: Boolean(this.store), error: null, lastSavedAt: null };
    this.state.persistence.enabled = Boolean(this.store);
    this.state.persistence.error = null;
    await this.persist();
    return this;
  }

  log(type, detail = {}) {
    this.persistenceDirty = true;
    return super.log(type, detail);
  }

  freshQuote(side, now = this.now()) {
    const quote = this.quotes?.[side];
    if (!quote || quote.status !== 'LIVE' || !Number.isFinite(Number(quote.updatedAt))) return null;
    const age = now - Number(quote.updatedAt);
    return age >= 0 && age <= STRATEGY.quoteMaxAgeMs ? quote : null;
  }

  handleMarketMessage(event) {
    if (Array.isArray(event)) {
      for (const message of event) this.handleMarketMessage(message);
      return;
    }
    super.handleMarketMessage(event);
    const type = event?.event_type || event?.eventType;
    if (!['book', 'price_change', 'best_bid_ask'].includes(type)) return;
    const window = this.currentWindow;
    const now = this.now();
    if (!window || !this.windowHasLiveMarket(window)) return;
    this.observeDipLevels(window, now);
    this.processDipRecoveryEntries(window, now);
    this.processHardStopExit(window, now);
  }

  async persist() {
    await super.persist();
    this.persistenceDirty = false;
  }

  getOrCreateWindow(start, now) {
    let window = this.state.windows.find((item) => Number(item.start) === Number(start));
    if (!window) {
      window = {
        start,
        end: start + STRATEGY.windowMs,
        marketId: null,
        marketSlug: null,
        marketTitle: null,
        status: 'WAITING_FOR_MARKET',
        dipLevels: createDipLevelStates(),
        triggerCounts: { UP: 0, DOWN: 0 },
        positionIds: [],
        signalCount: 0,
        closedAt: null,
        winner: null,
      };
      this.state.windows.push(window);
      this.state.windows = this.state.windows.slice(-MAX_WINDOWS);
      this.log('WINDOW_STARTED', { windowStart: start, windowEnd: window.end });
    } else {
      window.positionIds ||= [];
      window.signalCount = Number(window.signalCount) || 0;
      window.triggerCounts ||= { UP: 0, DOWN: 0 };
      window.dipLevels ||= createDipLevelStates();
    }
    this.state.currentWindowStart = start;
    return window;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const cycle = async () => {
      if (!this.running) return;
      await this.tick(this.now());
      if (!this.running) return;
      this.timer = setTimeout(cycle, this.pollIntervalMs);
      this.timer.unref?.();
    };
    void cycle();
  }

  async stopAndFlush() {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.closeMarketStream?.();
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 10));
    await this.persist();
  }

  processHardStopExit(window, now) {
    if (!window || window.closedAt || now >= window.end || !this.windowHasLiveMarket(window)) return false;
    let stopActive = false;
    const positions = this.state.positions.filter((item) =>
      item.windowStart === window.start
      && item.status === 'OPEN'
      && Number(item.remainingShares) > EPSILON);
    for (const position of positions) {
      const alreadyTriggered = ['TRIGGERED', 'PENDING'].includes(position.stopLossState);
      const quote = this.freshQuote(position.side, now);
      const bestBid = Number(quote?.bestBid);
      if (!alreadyTriggered
        && (!Number.isFinite(bestBid) || bestBid > STRATEGY.hardStopBestBid)) continue;

      if (!alreadyTriggered) {
        position.stopLossState = 'TRIGGERED';
        position.exitReason = 'HARD_STOP_LOSS';
        position.exitRequestedAt ||= now;
        this.log('HARD_STOP_TRIGGERED', {
          windowStart: window.start,
          positionId: position.id,
          side: position.side,
          dipLevel: position.dipLevel,
          bestBid,
          stopPrice: STRATEGY.hardStopBestBid,
          execution: 'Sell against visible bid depth; retry any remainder on fresh books.',
        });
      }

      stopActive = true;
      const closed = this.sellPosition(window, position, now, 'HARD_STOP_LOSS');
      if (closed) {
        position.stopLossState = 'FILLED';
        continue;
      }
      position.stopLossState = 'PENDING';
      window.status = 'HARD_STOP_EXIT_PENDING';
    }
    return stopActive;
  }

  sellPosition(window, position, now, reason = 'HARD_STOP_LOSS') {
    if (reason !== 'HARD_STOP_LOSS') return false;
    const quote = this.freshQuote(position.side, now);
    const book = this.books?.[position.side];
    const bookAge = book ? now - Number(book.updatedAt) : Infinity;
    if (!quote || !book || bookAge < 0 || bookAge > STRATEGY.bookMaxAgeMs
      || !Array.isArray(book.bids) || !book.bids.length) return false;
    const order = position.exitOrderId
      ? this.state.orders.find((item) => item.id === position.exitOrderId)
      : null;
    const activeOrder = order || {
      id: `btc-${reason.toLowerCase()}-sell-${position.id}-${now}`,
      strategyId: STRATEGY.id,
      type: 'MARKETABLE_SELL',
      side: position.side,
      positionId: position.id,
      windowStart: window.start,
      requestedShares: round(position.remainingShares),
      filledShares: 0,
      totalProceeds: 0,
      totalFees: 0,
      fills: [],
      status: 'PENDING',
      reason: 'Hard stop triggered at or below $0.20 best bid; sell only against visible bids.',
      createdAt: now,
    };
    if (!order) {
      this.state.orders.unshift(activeOrder);
      position.exitOrderId = activeOrder.id;
    }
    const schedule = feeScheduleFor(this.market);
    activeOrder.feeRate = schedule.rate;
    activeOrder.feeExponent = schedule.exponent;
    activeOrder.feeSource = schedule.source;
    activeOrder.exitReason = reason;
    let remaining = Number(position.remainingShares);
    let grossTotal = 0;
    let feeTotal = 0;
    const basisBefore = Number(position.remainingCostBasis);
    const sharesBefore = remaining;
    for (const level of book.bids) {
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      if (!(price > 0 && price < 1) || !(available > EPSILON) || !(remaining > EPSILON)) continue;
      const shares = Math.min(remaining, available);
      const gross = shares * price;
      const fee = round(shares * takerFeePerShare(price, schedule), 5);
      const allocatedBasis = shares >= remaining - EPSILON
        ? Number(position.remainingCostBasis)
        : Number(position.remainingCostBasis) * (shares / Number(position.remainingShares));
      const realized = gross - fee - allocatedBasis;
      position.remainingShares = round(Number(position.remainingShares) - shares);
      position.remainingCostBasis = round(Math.max(0, Number(position.remainingCostBasis) - allocatedBasis));
      position.realizedPnl = round(Number(position.realizedPnl || 0) + realized);
      position.exitFees = round(Number(position.exitFees || 0) + fee, 5);
      position.settlementProceeds = round(Number(position.settlementProceeds || 0) + gross);
      position.updatedAt = now;
      position.exitFills ||= [];
      position.exitFills.push({
        price,
        shares: round(shares),
        notional: round(gross),
        fee,
        allocatedCostBasis: round(allocatedBasis),
        realizedPnl: round(realized),
        at: now,
        visibleBidSize: available,
      });
      this.state.account.cash = round(Number(this.state.account.cash) + gross - fee);
      this.state.account.realizedPnl = round(Number(this.state.account.realizedPnl) + realized);
      this.state.account.totalFees = round(Number(this.state.account.totalFees) + fee, 5);
      activeOrder.fills.push(position.exitFills.at(-1));
      activeOrder.filledShares = round(Number(activeOrder.filledShares) + shares);
      activeOrder.totalProceeds = round(Number(activeOrder.totalProceeds) + gross);
      activeOrder.totalFees = round(Number(activeOrder.totalFees) + fee, 5);
      grossTotal += gross;
      feeTotal += fee;
      remaining = Number(position.remainingShares);
      level.availableSize = Math.max(0, available - shares);
      level.size = Math.max(0, Number(level.size) - shares);
    }
    if (grossTotal <= EPSILON) return false;
    activeOrder.updatedAt = now;
    activeOrder.completedAt = null;
    const fullyClosed = Number(position.remainingShares) <= EPSILON;
    activeOrder.status = fullyClosed ? 'FILLED' : 'PARTIAL_FILL_PENDING';
    activeOrder.averageFillPrice = activeOrder.filledShares > EPSILON
      ? round(activeOrder.totalProceeds / activeOrder.filledShares) : null;
    activeOrder.reason = fullyClosed
      ? 'Hard stop closed the position by selling visible bids at or below the $0.20 trigger.'
      : 'Hard stop triggered; only available bid depth filled, so the remaining shares stay open and the stop remains latched.';
    if (fullyClosed) {
      position.remainingShares = 0;
      position.remainingCostBasis = 0;
      const outcome = 'STOP_LOSS_EXIT';
      position.status = outcome;
      position.closedBy = reason;
      position.updatedAt = now;
      position.exitReason = reason;
      position.exitAveragePrice = activeOrder.averageFillPrice;
      position.exitAt = now;
      position.stopLossState = 'FILLED';
      this.finishPosition(position, outcome, now);
      activeOrder.completedAt = now;
      this.log('POSITION_HARD_STOP_EXIT', {
        positionId: position.id,
        side: position.side,
        shares: activeOrder.filledShares,
        averageExitPrice: activeOrder.averageFillPrice,
        proceeds: round(grossTotal),
        exitFees: round(feeTotal, 5),
        realizedPnl: position.realizedPnl,
        basisBefore,
        sharesBefore,
        exitOutsideBandAllowed: true,
        exitReason: reason,
      });
      return true;
    }
    this.log('POSITION_PARTIAL_HARD_STOP_EXIT', {
      positionId: position.id,
      side: position.side,
      soldShares: activeOrder.filledShares,
      remainingShares: position.remainingShares,
      averageExitPrice: activeOrder.averageFillPrice,
      exitOutsideBandAllowed: true,
      exitReason: reason,
    });
    return false;
  }

  observeDipLevels(window, now) {
    if (!window || window.closedAt || now >= window.end || !this.windowHasLiveMarket(window)) return;
    window.dipLevels ||= createDipLevelStates();
    for (const side of SIDES) {
      const quote = this.freshQuote(side, now);
      const ask = Number(quote?.bestAsk);
      if (!Number.isFinite(ask) || ask <= 0 || ask >= 1) continue;
      for (const level of window.dipLevels[side]) {
        if (level.state === 'ARMED') {
          level.lowestAsk = Math.min(Number(level.lowestAsk) || ask, ask);
          continue;
        }
        if (level.state !== 'WAITING_FOR_DIP' || ask >= Number(level.threshold)) continue;
        level.state = 'ARMED';
        level.dipAt = now;
        level.lowestAsk = ask;
        level.blockedReason = null;
        this.log('DIP_LEVEL_ARMED', {
          windowStart: window.start,
          side,
          dipLevel: level.id,
          dipThreshold: level.threshold,
          entryShares: level.shares,
          observedBestAsk: ask,
          rule: 'A strict dip below the level arms one entry after recovery into the $0.55–$0.60 ask band.',
        });
      }
    }
  }

  processDipRecoveryEntries(window, now) {
    if (!window || window.closedAt || now >= window.end || !this.windowHasLiveMarket(window)) return;
    window.dipLevels ||= createDipLevelStates();
    for (const side of SIDES) {
      const quote = this.freshQuote(side, now);
      const ask = Number(quote?.bestAsk);
      if (!Number.isFinite(ask)
        || ask <= STRATEGY.entryBandMinAsk
        || ask > STRATEGY.entryBandMaxAsk) continue;
      const armedLevels = window.dipLevels[side]
        .filter((level) => level.state === 'ARMED')
        .sort((a, b) => Number(b.shares) - Number(a.shares)
          || Number(a.dipAt) - Number(b.dipAt));
      for (const level of armedLevels) this.tryDipLevelEntry(window, side, level, now);
    }
  }

  tryDipLevelEntry(window, side, level, now) {
    if (level.state !== 'ARMED' || window.closedAt || now >= window.end
      || !this.windowHasLiveMarket(window)) return null;
    const quote = this.freshQuote(side, now);
    const bestAsk = Number(quote?.bestAsk);
    if (!Number.isFinite(bestAsk)
      || bestAsk <= STRATEGY.entryBandMinAsk
      || bestAsk > STRATEGY.entryBandMaxAsk) return null;

    const book = this.books?.[side];
    const bookAge = book ? now - Number(book.updatedAt) : Infinity;
    if (!book || bookAge < 0 || bookAge > STRATEGY.bookMaxAgeMs) {
      this.markDipEntryBlocked(window, side, level, now, 'Waiting for a fresh ask book.');
      return null;
    }

    const schedule = feeScheduleFor(this.market);
    const plan = fixedShareBuyPlan(
      book,
      level.shares,
      schedule,
      STRATEGY.maxAskForFill,
      STRATEGY.entryBandMinAsk,
    );
    if (!plan) {
      this.markDipEntryBlocked(
        window,
        side,
        level,
        now,
        `Full ${level.shares}-share depth is not available through $${STRATEGY.maxAskForFill.toFixed(2)}.`,
      );
      return null;
    }
    if (Number(this.state.account.cash) + EPSILON < plan.totalCost) {
      this.markDipEntryBlocked(
        window,
        side,
        level,
        now,
        `Paper cash cannot cover all ${level.shares} shares and fees.`,
      );
      return null;
    }

    const executionAt = this.now();
    if (executionAt >= window.end || window.closedAt
      || level.state !== 'ARMED' || !this.windowHasLiveMarket(window)) return null;
    for (const fill of plan.fills) {
      const bookLevel = book.asks[fill.levelIndex];
      if (!bookLevel) continue;
      const available = Number(bookLevel.availableSize ?? bookLevel.size);
      bookLevel.availableSize = Math.max(0, available - fill.shares);
      bookLevel.size = Math.max(0, Number(bookLevel.size) - fill.shares);
    }

    this.entrySequence += 1;
    this.state.entrySequence = this.entrySequence;
    const orderId = `btc-dip-buy-${window.start}-${side}-${level.id}-${this.entrySequence}`;
    const positionId = `btc-dip-position-${this.entrySequence}`;
    const entrySignal = {
      source: 'CLOB_DIP_RECOVERY',
      side,
      dipLevel: level.id,
      dipThreshold: Number(level.threshold),
      dipShares: Number(level.shares),
      dipAt: Number(level.dipAt),
      lowestObservedAsk: Number(level.lowestAsk),
      recoveryBand: [STRATEGY.entryBandMinAsk, STRATEGY.entryBandMaxAsk],
      observedEntryAsk: bestAsk,
      entryAt: executionAt,
    };
    const fills = plan.fills.map(({ levelIndex, ...fill }) => ({ ...fill, at: executionAt }));
    const position = {
      id: positionId,
      strategy: STRATEGY.id,
      orderId,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side,
      status: 'OPEN',
      dipLevel: level.id,
      dipThreshold: Number(level.threshold),
      requestedShares: Number(level.shares),
      shares: plan.shares,
      remainingShares: plan.shares,
      totalEntryCost: plan.notional,
      totalEntryFees: plan.fees,
      remainingCostBasis: plan.totalCost,
      averageEntryPrice: plan.averagePrice,
      allInAveragePrice: plan.allInAveragePrice,
      entryFees: plan.fees,
      exitFees: 0,
      settlementProceeds: 0,
      realizedPnl: 0,
      openedAt: executionAt,
      updatedAt: executionAt,
      entrySignal,
      entryFills: fills,
      markBid: this.quotes?.[side]?.bestBid ?? null,
      markUpdatedAt: this.quotes?.[side]?.updatedAt ?? null,
      stopLossState: 'ARMED',
      exitOrderId: null,
      resolutionWinner: null,
    };
    const order = {
      id: orderId,
      strategyId: STRATEGY.id,
      type: 'MARKETABLE_BUY',
      side,
      windowStart: window.start,
      positionId,
      dipLevel: level.id,
      dipThreshold: Number(level.threshold),
      requestedShares: Number(level.shares),
      filledShares: plan.shares,
      averageFillPrice: plan.averagePrice,
      allInAveragePrice: plan.allInAveragePrice,
      notional: plan.notional,
      totalFees: plan.fees,
      totalCost: plan.totalCost,
      feeRate: schedule.rate,
      feeExponent: schedule.exponent,
      feeSource: schedule.source,
      fills,
      status: 'FILLED_ALL_OR_NONE',
      reason: `Filled the ${level.id} dip level with ${level.shares} shares after recovery into the $0.55–$0.60 ask band.`,
      createdAt: executionAt,
      completedAt: executionAt,
    };

    this.state.orders.unshift(order);
    this.state.positions.unshift(position);
    this.state.orders.length = Math.min(this.state.orders.length, MAX_ROWS);
    this.state.positions.length = Math.min(this.state.positions.length, MAX_ROWS);
    window.positionIds.push(positionId);
    window.triggerCounts ||= { UP: 0, DOWN: 0 };
    window.triggerCounts[side] = (Number(window.triggerCounts[side]) || 0) + 1;
    window.signalCount = (Number(window.signalCount) || 0) + 1;
    window.status = 'POSITION_OPEN';
    level.state = 'FILLED';
    level.positionId = positionId;
    level.orderId = orderId;
    level.entryAsk = bestAsk;
    level.enteredAt = executionAt;
    level.blockedReason = null;
    level.lastBlockedLogAt = null;
    this.state.account.cash = round(Number(this.state.account.cash) - plan.totalCost);
    this.state.account.totalEntryCost = round(Number(this.state.account.totalEntryCost) + plan.notional);
    this.state.account.totalFees = round(Number(this.state.account.totalFees) + plan.fees, 5);
    this.log('DIP_LEVEL_ENTRY_FILLED', {
      windowStart: window.start,
      side,
      dipLevel: level.id,
      dipThreshold: level.threshold,
      shares: plan.shares,
      bestAsk,
      averageFillPrice: plan.averagePrice,
      allInAveragePrice: plan.allInAveragePrice,
      notional: plan.notional,
      fees: plan.fees,
      positionId,
      orderId,
      allOrNone: true,
    });
    this.recomputeQuote?.(side, executionAt);
    return order;
  }

  markDipEntryBlocked(window, side, level, now, reason) {
    level.blockedReason = reason;
    level.state = 'ARMED';
    if (level.lastBlockedLogAt != null && now - Number(level.lastBlockedLogAt) < 3000) return;
    level.lastBlockedLogAt = now;
    this.log('DIP_LEVEL_ENTRY_WAITING', {
      windowStart: window.start,
      side,
      dipLevel: level.id,
      requestedShares: level.shares,
      bestAsk: this.freshQuote(side, now)?.bestAsk ?? null,
      reason,
    });
  }

  async tick(now = this.now()) {
    if (this.busy) return this.snapshot(now);
    this.busy = true;
    try {
      await this.finishExpiredWindows(now);
      const start = Math.floor(now / STRATEGY.windowMs) * STRATEGY.windowMs;
      let window = this.getOrCreateWindow(start, now);
      await this.discoverMarket(window, now);
      window = this.currentWindow || window;
      await this.refreshBooks(now);
      if (!this.windowHasLiveMarket(window)) {
        window.status = 'WAITING_FOR_LIVE_MARKET';
      } else {
        this.observeDipLevels(window, now);
        this.processDipRecoveryEntries(window, now);
        this.processHardStopExit(window, now);
        const currentWindowPositions = this.state.positions.filter((position) =>
          position.windowStart === window.start
          && position.status === 'OPEN'
          && Number(position.remainingShares) > EPSILON);
        const pendingStop = currentWindowPositions.some((position) => position.stopLossState === 'PENDING');
        window.status = pendingStop ? 'HARD_STOP_EXIT_PENDING'
          : currentWindowPositions.length ? 'POSITION_OPEN' : 'WATCHING_FOR_DIPS';
      }
      await this.resolvePendingPositions(now);
      this.updateEquityCurve(now);
      this.state.updatedAt = now;
      this.state.status = 'running';
      this.state.statusMessage = this.statusMessage(window, now);
      if (this.store && (this.persistenceDirty
        || now - Number(this.state.persistence.lastSavedAt || 0) >= 10_000)) {
        await this.persist();
      }
    } catch (error) {
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = error?.message || 'The paper bot encountered an update error.';
      this.state.marketFeed.error = this.state.statusMessage;
      this.log('BOT_UPDATE_ERROR', { message: this.state.statusMessage });
      await this.persist();
    } finally {
      this.busy = false;
    }
    return this.snapshot(now);
  }

  statusMessage(window, now) {
    if (!window) return 'Waiting for the next Polymarket BTC five-minute market.';
    if (!window.marketId) return window.marketError || 'Waiting for Polymarket to publish the current BTC five-minute market.';
    const openPositions = this.state.positions.filter((position) =>
      position.windowStart === window.start && position.status === 'OPEN'
      && Number(position.remainingShares) > EPSILON);
    const pendingStops = openPositions.filter((position) => position.stopLossState === 'PENDING').length;
    if (pendingStops) return `Hard stop active for ${pendingStops} position(s); waiting for fresh visible bids to finish the exits.`;
    const armed = SIDES.flatMap((side) => window.dipLevels?.[side] || [])
      .filter((level) => level.state === 'ARMED');
    if (armed.length) {
      const side = armed[0] && SIDES.find((candidate) =>
        window.dipLevels[candidate].some((level) => level.state === 'ARMED'));
      return `${armed.length} dip level(s) armed${side ? ` on ${side}` : ''}; waiting for ask >$0.55 and ≤$0.60.`;
    }
    if (openPositions.length) {
      return `${openPositions.length} independent position(s) open; stop each one at its side’s best bid ≤$0.20, otherwise settle officially.`;
    }
    const quotesReady = SIDES.every((side) => Boolean(this.freshQuote(side, now)));
    return quotesReady
      ? 'Watching UP and DOWN asks for strict dips below the $0.40-to-$0.05 levels.'
      : 'Waiting for fresh UP and DOWN CLOB quotes.';
  }

  async finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      let changed = false;
      if (!window.closedAt && now >= Number(window.end)) {
        for (const position of this.state.positions.filter((item) =>
          item.windowStart === window.start
          && item.status === 'OPEN'
          && Number(item.remainingShares) > EPSILON)) {
          const exitOrder = position.exitOrderId
            ? this.state.orders.find((order) => order.id === position.exitOrderId)
            : null;
          if (exitOrder && ['PENDING', 'PARTIALLY_FILLED', 'PARTIAL_FILL_PENDING'].includes(exitOrder.status)) {
            exitOrder.status = 'CANCELLED_WINDOW_END';
            exitOrder.cancelledAt = now;
            exitOrder.unfilledShares = Math.max(
              0,
              Number(exitOrder.requestedShares) - Number(exitOrder.filledShares || 0),
            );
          }
          position.status = 'PENDING_RESOLUTION';
          position.pendingResolutionSince = now;
          position.markBid = null;
          position.markUpdatedAt = null;
          this.log('POSITION_WAITING_FOR_RESOLUTION', {
            positionId: position.id,
            side: position.side,
            dipLevel: position.dipLevel,
            remainingShares: position.remainingShares,
            stopLossState: position.stopLossState,
          });
        }
        window.closedAt = now;
        changed = true;
      }
      if (!window.closedAt) continue;
      for (const side of SIDES) {
        for (const level of window.dipLevels?.[side] || []) {
          if (level.state === 'WAITING_FOR_DIP' || level.state === 'ARMED') {
            level.state = 'EXPIRED';
            changed = true;
          }
        }
      }
      if (window.status !== 'WINDOW_ENDED') {
        window.status = 'WINDOW_ENDED';
        changed = true;
      }
      if (changed) this.persistenceDirty = true;
    }
  }

  updateEquityCurve(now) {
    if (now - Number(this.state.lastEquitySampleAt || 0) < STRATEGY.equitySampleMs) return;
    let markedValue = 0;
    for (const position of this.state.positions.filter((item) =>
      ['OPEN', 'PENDING_RESOLUTION'].includes(item.status)
      && Number(item.remainingShares) > EPSILON)) {
      if (position.status !== 'OPEN' || position.windowStart !== this.currentWindow?.start) return;
      const quote = this.freshQuote(position.side, now);
      if (!quote || !Number.isFinite(Number(quote.bestBid))) return;
      markedValue += Number(quote.bestBid) * Number(position.remainingShares);
    }
    this.state.equityCurve.push({
      at: now,
      equity: round(Number(this.state.account.cash) + markedValue),
      cash: round(Number(this.state.account.cash)),
      realizedPnl: round(Number(this.state.account.realizedPnl)),
    });
    this.persistenceDirty = true;
    this.state.equityCurve = this.state.equityCurve.slice(-MAX_EQUITY_POINTS);
    this.state.lastEquitySampleAt = now;
  }

  finalizePositionResolution(position, winner, now) {
    const won = position.side === winner;
    const shares = Number(position.remainingShares) || 0;
    const basis = Number(position.remainingCostBasis) || 0;
    const payout = won ? shares : 0;
    const realized = payout - basis;
    position.settlementProceeds = round(Number(position.settlementProceeds || 0) + payout);
    position.realizedPnl = round(Number(position.realizedPnl || 0) + realized);
    position.remainingShares = 0;
    position.remainingCostBasis = 0;
    position.resolutionWinner = winner;
    position.settledAt = now;
    position.updatedAt = now;
    position.status = won ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
    this.state.account.cash = round(Number(this.state.account.cash) + payout);
    this.state.account.realizedPnl = round(Number(this.state.account.realizedPnl) + realized);
    const window = this.state.windows.find((item) => item.start === position.windowStart);
    if (window) window.winner = winner;
    this.finishPosition(position, position.status, now);
    this.log(won ? 'POSITION_RESOLVED_WIN' : 'POSITION_RESOLVED_LOSS', {
      positionId: position.id,
      side: position.side,
      winner,
      shares,
      payout: round(payout),
      realizedPnl: round(realized),
    });
  }

  finishPosition(position, outcome, now) {
    super.finishPosition(position, outcome, now);
    const trade = this.state.trades.find((item) => item.positionId === position.id);
    if (!trade) return;
    trade.dipLevel = position.dipLevel || null;
    trade.dipThreshold = position.dipThreshold ?? null;
    trade.exitFees = round(Number(position.exitFees) || 0, 5);
    trade.exitFills = Array.isArray(position.exitFills) ? position.exitFills : [];
    trade.exitAveragePrice = position.exitAveragePrice ?? null;
    trade.exitReason = position.exitReason || (outcome.startsWith('RESOLVED_') ? 'OFFICIAL_RESOLUTION' : null);
    trade.totalFees = round(Number(position.totalEntryFees || 0) + Number(position.exitFees || 0), 5);
    trade.remainingSharesAtClose = 0;
  }

  snapshot(now = this.now()) {
    const window = this.currentWindow;
    const activePositions = this.state.positions.filter((position) =>
      ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
      && Number(position.remainingShares) > EPSILON);
    let floatingPnl = 0;
    let markedValue = 0;
    let unmarkedPositions = 0;
    const positions = activePositions.map((position) => {
      const quote = position.status === 'OPEN' && position.windowStart === window?.start
        ? this.freshQuote(position.side, now) : null;
      const bid = Number(quote?.bestBid);
      const markBid = Number.isFinite(bid) ? bid : null;
      const marketValue = markBid == null ? null : markBid * Number(position.remainingShares);
      const pnl = marketValue == null ? null : marketValue - Number(position.remainingCostBasis);
      if (pnl == null) unmarkedPositions += 1;
      else {
        floatingPnl += pnl;
        markedValue += marketValue;
      }
      return {
        ...position,
        markBid,
        floatingPnl: pnl,
        exitPolicy: 'HARD_STOP_AT_0.20_THEN_SETTLEMENT',
      };
    });
    const quotes = Object.fromEntries(SIDES.map((side) => {
      const quote = this.freshQuote(side, now);
      return [side, {
        status: quote ? quote.status : 'STALE_OR_MISSING',
        bestBid: quote?.bestBid ?? null,
        bidSize: quote?.bidSize ?? 0,
        bestAsk: quote?.bestAsk ?? null,
        askSize: quote?.askSize ?? 0,
        updatedAt: quote?.updatedAt ?? null,
        ageMs: quote ? Math.max(0, now - quote.updatedAt) : null,
      }];
    }));
    const trades = this.state.trades;
    const wins = trades.filter((trade) => Number(trade.realizedPnl) > EPSILON).length;
    const losses = trades.filter((trade) => Number(trade.realizedPnl) < -EPSILON).length;
    const equityComplete = unmarkedPositions === 0;
    const currentWindow = window ? {
      ...window,
      elapsedMs: Math.max(0, now - window.start),
      secondsRemaining: Math.max(0, Math.ceil((window.end - now) / 1000)),
      quotes,
      openPosition: positions.find((position) =>
        position.windowStart === window.start && position.status === 'OPEN') || null,
    } : null;
    return {
      now,
      mode: STRATEGY.mode,
      liveOrderSubmission: false,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.state.persistence.error || null,
      strategy: STRATEGY,
      account: {
        startingCapital: this.state.account.startingCapital,
        cash: this.state.account.cash,
        closedCapital: round(this.state.account.startingCapital + this.state.account.realizedPnl),
        realizedPnl: this.state.account.realizedPnl,
        floatingPnl: equityComplete ? round(floatingPnl) : null,
        floatingPnlComplete: equityComplete,
        estimatedEquity: equityComplete ? round(Number(this.state.account.cash) + markedValue) : null,
        totalPnl: equityComplete
          ? round(Number(this.state.account.realizedPnl) + floatingPnl) : null,
        openPositions: activePositions.length,
        totalTrades: trades.length,
        wins,
        losses,
        winRate: trades.length ? round(wins / trades.length * 100, 2) : 0,
        fees: this.state.account.totalFees,
        unmarkedPositions,
      },
      currentWindow,
      marketFeed: { ...this.state.marketFeed },
      priceSource: 'POLYMARKET_CLOB',
      positions,
      orders: this.state.orders.slice(0, 100),
      trades: trades.slice(0, 100),
      equityCurve: this.state.equityCurve.slice(-500),
      historyReset: { ...this.state.historyReset },
      persistence: {
        enabled: Boolean(this.store),
        error: this.state.persistence.error,
        lastSavedAt: this.state.persistence.lastSavedAt,
      },
      events: this.state.events.slice(0, 50),
    };
  }
}

BtcSupertrendFlipBot.STRATEGY = STRATEGY;
BtcSupertrendFlipBot.DIP_LEVELS = DIP_LEVELS;
BtcSupertrendFlipBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
BtcSupertrendFlipBot.fixedShareBuyPlan = fixedShareBuyPlan;
BtcSupertrendFlipBot.createInitialState = createInitialState;
BtcSupertrendFlipBot.createDipLevelStates = createDipLevelStates;

module.exports = BtcSupertrendFlipBot;
