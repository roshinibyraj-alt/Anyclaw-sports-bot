'use strict';

const { BtcVolatilityValueBot } = require('./btc-last-trade-drop-bot');
const {
  EPSILON,
  feeScheduleFor,
  takerFeePerShare,
} = require('./btc-volatility-edge-strategy');

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-independent-dip-recovery-limit-050-stop-020-paper-v5',
  name: 'BTC 5m · dip-recovery resting-limit',
  mode: 'PAPER ONLY',
  market: 'BTC 5-minute UP/DOWN',
  signalSource: 'Polymarket CLOB UP/DOWN best asks',
  indicator: 'Independent CLOB dip-and-recovery trigger for UP and DOWN',
  sideSelectionMode: 'Buy the same side whose best ask dipped below $0.40 and later reached $0.70 or higher.',
  startingCapital: 10_000,
  entryStartDelayMs: 30_000,
  dipThreshold: 0.40,
  recoveryTriggerAsk: 0.70,
  limitBuyPrice: 0.50,
  sharesPerEntry: 300,
  maxEntriesPerWindow: 2,
  maxEntriesPerSide: 1,
  windowMs: 5 * 60_000,
  pollIntervalMs: 500,
  equitySampleMs: 30_000,
  quoteMaxAgeMs: 10_000,
  bookMaxAgeMs: 5_000,
  stopLossBestBid: 0.20,
  entryRule: 'Watch both CLOB best asks from window open, including during the first 30 seconds. Arm each side only after its ask is strictly below $0.40. From 30 seconds onward, when that same side reaches an ask of $0.70 or higher, post one resting $0.50 limit buy for 300 shares. Each side can enter once, so a window can have one UP and one DOWN entry.',
  reversalRule: 'UP and DOWN qualify independently; an entry on one side does not block the other side. Maximum one fill per side and two entries per window.',
  sideLockRule: 'Disabled. UP and DOWN are independent, with one entry allowed on each side per window.',
  executionRule: 'Post a resting paper limit buy at $0.50. Fill only when the ask is at or below $0.50 and the full 300-share visible depth and fees are available; record fills at the $0.50 limit. Unfilled orders remain open until filled or the window ends.',
  exitRule: 'A fresh same-side best bid at or below $0.20 triggers a paper market sell through visible bids. Record actual prices and fees; any shares without visible bid depth remain open with the stop active. Unstopped shares wait for official settlement.',
  paperOnly: true,
  liveOrderSubmission: false,
});

const RESET_REQUEST_ID = 'anyclaw-btc5m-independent-dip-recovery-limit-050-stop-020-reset-20261230-v1';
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

const DIP_LEVELS = Object.freeze([Object.freeze({
  id: 'dip-40',
  threshold: STRATEGY.dipThreshold,
  shares: STRATEGY.sharesPerEntry,
  index: 0,
})]);

function round(value, places = 6) {
  const scale = 10 ** places;
  return Math.round((Number(value) + Number.EPSILON) * scale) / scale;
}

function fixedShareBuyPlan(
  book,
  targetShares,
  schedule,
  maxPrice = Infinity,
  minPrice = 0,
  executionPrice = null,
) {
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
    const fillPrice = executionPrice == null ? price : Number(executionPrice);
    if (!(fillPrice > 0 && fillPrice <= 1)) continue;
    const feePerShare = takerFeePerShare(fillPrice, schedule);
    let fillShares = Math.floor(Math.min(available, remaining) * 1_000_000) / 1_000_000;
    if (!(fillShares > EPSILON)) continue;
    let gross = fillShares * fillPrice;
    let fee = round(fillShares * feePerShare, 5);
    fills.push({
      price: fillPrice,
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
    triggerAsk: null,
    triggeredAt: null,
    blockedReason: null,
    lastBlockedLogAt: null,
  }))]));
}

function createInitialState(now, historyReset = null) {
  return {
    schemaVersion: 3,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'starting',
    statusMessage: 'Starting the independent dip-recovery paper bot.',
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
      if (saved.schemaVersion !== 3 || saved.strategyId !== STRATEGY.id
        || !saved.account || !Number.isFinite(Number(saved.account.cash))
        || !Array.isArray(saved.positions) || !Array.isArray(saved.trades)) {
        throw new Error('The saved ledger does not match the active BTC dip-recovery strategy.');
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
        const windowPositions = this.state.positions.filter((position) =>
          Number(position.windowStart) === Number(window.start) && SIDES.includes(position.side));
        window.entryCount = Math.max(Number(window.entryCount) || 0, windowPositions.length);
        window.entriesBySide = Object.fromEntries(SIDES.map((side) => [
          side,
          Math.max(Number(window.entriesBySide?.[side]) || 0,
            windowPositions.filter((position) => position.side === side).length),
        ]));
        window.triggerCounts = { ...(window.triggerCounts || {}) };
        for (const position of windowPositions) {
          const level = window.dipLevels[position.side]?.[0];
          if (!level) continue;
          level.state = 'FILLED';
          level.positionId = position.id;
          level.orderId = position.orderId;
          level.entryConsumed = true;
          level.enteredAt = Number(position.openedAt) || null;
        }
        for (const side of SIDES) {
          const pending = this.state.orders.some((order) =>
            Number(order.windowStart) === Number(window.start)
            && order.side === side && order.type === 'LIMIT_BUY' && order.status === 'OPEN');
          window.triggerCounts[side] = Math.max(
            Number(window.triggerCounts[side]) || 0,
            Number(window.entriesBySide[side]) || 0,
            pending ? 1 : 0,
          );
        }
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
    this.checkStopLosses(window, now);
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
        entryCount: 0,
        entriesBySide: { UP: 0, DOWN: 0 },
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
      window.dipLevels ||= createDipLevelStates();
      const windowPositions = this.state.positions.filter((position) =>
        Number(position.windowStart) === Number(start) && SIDES.includes(position.side));
      window.entryCount = Math.max(Number(window.entryCount) || 0, windowPositions.length);
      window.entriesBySide ||= { UP: 0, DOWN: 0 };
      for (const side of SIDES) {
        window.entriesBySide[side] = Math.max(
          Number(window.entriesBySide[side]) || 0,
          windowPositions.filter((position) => position.side === side).length,
        );
      }
      window.triggerCounts ||= {};
      for (const side of SIDES) {
        const pending = this.state.orders.some((order) =>
          Number(order.windowStart) === Number(start)
          && order.side === side && order.type === 'LIMIT_BUY' && order.status === 'OPEN');
        window.triggerCounts[side] = Math.max(
          Number(window.triggerCounts[side]) || 0,
          Number(window.entriesBySide[side]) || 0,
          pending ? 1 : 0,
        );
      }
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

  observeDipLevels(window, now) {
    if (!window || window.closedAt || now >= window.end || !this.windowHasLiveMarket(window)) return;
    window.dipLevels ||= createDipLevelStates();
    for (const side of SIDES) {
      const quote = this.freshQuote(side, now);
      const ask = Number(quote?.bestAsk);
      if (!Number.isFinite(ask) || ask <= 0 || ask >= 1) continue;
      for (const level of window.dipLevels[side]) {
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
          rule: 'Monitor from window open; after the 30-second entry delay, this same side posts one resting $0.50 limit when its ask reaches $0.70 or higher.',
        });
      }
    }
  }

  processDipRecoveryEntries(window, now) {
    if (!window || window.closedAt || now >= window.end || !this.windowHasLiveMarket(window)) return;
    if (now < Number(window.start) + STRATEGY.entryStartDelayMs
      || Number(window.entryCount) >= STRATEGY.maxEntriesPerWindow) return;
    window.dipLevels ||= createDipLevelStates();
    for (const side of SIDES) {
      const level = window.dipLevels[side].find((item) =>
        ['ARMED', 'LIMIT_ORDER_OPEN'].includes(item.state));
      if (!level) continue;
      if (level.state === 'ARMED') {
        const quote = this.freshQuote(side, now);
        const ask = Number(quote?.bestAsk);
        if (!Number.isFinite(ask) || ask < STRATEGY.recoveryTriggerAsk || ask > 1) continue;
        this.placeDipLimitOrder(window, side, level, now);
        continue;
      }
      this.tryDipLevelEntry(window, side, level, now);
    }
  }

  placeDipLimitOrder(window, side, level, now) {
    if (level.state !== 'ARMED' || window.closedAt || now >= window.end
      || !this.windowHasLiveMarket(window)
      || now < Number(window.start) + STRATEGY.entryStartDelayMs
      || Number(window.entryCount) >= STRATEGY.maxEntriesPerWindow
      || Number(window.entriesBySide?.[side]) >= STRATEGY.maxEntriesPerSide) return null;
    const quote = this.freshQuote(side, now);
    const ask = Number(quote?.bestAsk);
    if (!Number.isFinite(ask) || ask < STRATEGY.recoveryTriggerAsk || ask > 1) return null;

    const executionAt = this.now();
    if (executionAt >= window.end || window.closedAt
      || level.state !== 'ARMED'
      || executionAt < Number(window.start) + STRATEGY.entryStartDelayMs) return null;
    const orderId = `btc-dip-limit-buy-${window.start}-${side}-${level.id}`;
    if (this.state.orders.some((order) => order.id === orderId)) return null;
    const order = {
      id: orderId,
      strategyId: STRATEGY.id,
      type: 'LIMIT_BUY',
      side,
      signalSide: side,
      windowStart: window.start,
      windowEnd: window.end,
      dipLevel: level.id,
      dipThreshold: Number(level.threshold),
      requestedShares: Number(level.shares),
      filledShares: 0,
      remainingShares: Number(level.shares),
      limitPrice: STRATEGY.limitBuyPrice,
      averageFillPrice: null,
      totalFees: 0,
      fills: [],
      status: 'OPEN',
      triggerAsk: ask,
      reason: `The ${side} ask reached $${STRATEGY.recoveryTriggerAsk.toFixed(2)} after dipping below $${Number(level.threshold).toFixed(2)}; resting ${Number(level.shares)}-share buy limit at $${STRATEGY.limitBuyPrice.toFixed(2)}.`,
      createdAt: executionAt,
      completedAt: null,
    };
    this.state.orders.unshift(order);
    this.state.orders.length = Math.min(this.state.orders.length, MAX_ROWS);
    window.triggerCounts ||= { UP: 0, DOWN: 0 };
    window.triggerCounts[side] = (Number(window.triggerCounts[side]) || 0) + 1;
    window.signalCount = (Number(window.signalCount) || 0) + 1;
    window.status = 'RESTING_LIMIT_ORDERS';
    level.state = 'LIMIT_ORDER_OPEN';
    level.orderId = orderId;
    level.triggerAsk = ask;
    level.triggeredAt = executionAt;
    level.blockedReason = 'Resting at $0.50; waiting for the ask to reach the limit with full visible depth.';
    level.lastBlockedLogAt = null;
    this.log('DIP_LEVEL_LIMIT_ORDER_PLACED', {
      windowStart: window.start,
      side,
      dipLevel: level.id,
      dipThreshold: level.threshold,
      triggerAsk: ask,
      limitPrice: STRATEGY.limitBuyPrice,
      requestedShares: level.shares,
      orderId,
    });
    return order;
  }

  tryDipLevelEntry(window, side, level, now) {
    if (level.state !== 'LIMIT_ORDER_OPEN' || window.closedAt || now >= window.end
      || !this.windowHasLiveMarket(window)
      || now < Number(window.start) + STRATEGY.entryStartDelayMs
      || Number(window.entryCount) >= STRATEGY.maxEntriesPerWindow
      || Number(window.entriesBySide?.[side]) >= STRATEGY.maxEntriesPerSide) return null;
    const order = this.state.orders.find((item) => item.id === level.orderId);
    if (!order || order.status !== 'OPEN') return null;
    const quote = this.freshQuote(side, now);
    const bestAsk = Number(quote?.bestAsk);
    if (!Number.isFinite(bestAsk) || bestAsk > STRATEGY.limitBuyPrice) return null;
    if (!(bestAsk > 0 && bestAsk < 1)) {
      this.markDipEntryBlocked(window, side, side, level, now, 'Waiting for a fresh same-side ask.');
      return null;
    }

    const book = this.books?.[side];
    const bookAge = book ? now - Number(book.updatedAt) : Infinity;
    if (!book || bookAge < 0 || bookAge > STRATEGY.bookMaxAgeMs) {
      this.markDipEntryBlocked(window, side, side, level, now, 'Waiting for a fresh same-side ask book.');
      return null;
    }

    const schedule = feeScheduleFor(this.market);
    const plan = fixedShareBuyPlan(
      book,
      order.remainingShares,
      schedule,
      STRATEGY.limitBuyPrice,
      0,
      STRATEGY.limitBuyPrice,
    );
    if (!plan) {
      this.markDipEntryBlocked(
        window,
        side,
        side,
        level,
        now,
        `The $${STRATEGY.limitBuyPrice.toFixed(2)} limit is touched, but full ${level.shares}-share ask depth is not available yet.`,
      );
      return null;
    }
    if (Number(this.state.account.cash) + EPSILON < plan.totalCost) {
      this.markDipEntryBlocked(
        window,
        side,
        side,
        level,
        now,
        `Paper cash cannot cover all ${level.shares} shares at the $${STRATEGY.limitBuyPrice.toFixed(2)} limit and fees.`,
      );
      return null;
    }

    const executionAt = this.now();
    if (executionAt >= window.end || window.closedAt
      || level.state !== 'LIMIT_ORDER_OPEN' || order.status !== 'OPEN'
      || !this.windowHasLiveMarket(window)
      || executionAt < Number(window.start) + STRATEGY.entryStartDelayMs
      || Number(window.entryCount) >= STRATEGY.maxEntriesPerWindow
      || Number(window.entriesBySide?.[side]) >= STRATEGY.maxEntriesPerSide) return null;
    for (const fill of plan.fills) {
      const bookLevel = book.asks[fill.levelIndex];
      if (!bookLevel) continue;
      const available = Number(bookLevel.availableSize ?? bookLevel.size);
      bookLevel.availableSize = Math.max(0, available - fill.shares);
      bookLevel.size = Math.max(0, Number(bookLevel.size) - fill.shares);
    }

    this.entrySequence += 1;
    this.state.entrySequence = this.entrySequence;
    const entryNumberInWindow = Number(window.entryCount) + 1;
    const positionId = `btc-dip-position-${this.entrySequence}`;
    const entrySignal = {
      source: 'CLOB_DIP_RECOVERY_RESTING_LIMIT',
      entryNumberInWindow,
      signalSide: side,
      side,
      dipLevel: level.id,
      dipThreshold: Number(level.threshold),
      dipShares: Number(level.shares),
      dipAt: Number(level.dipAt),
      lowestObservedAsk: Number(level.lowestAsk),
      recoveryTriggerAsk: STRATEGY.recoveryTriggerAsk,
      limitBuyPrice: STRATEGY.limitBuyPrice,
      observedSignalAsk: Number(level.triggerAsk),
      observedEntryAsk: bestAsk,
      entryAt: executionAt,
    };
    const fills = plan.fills.map(({ levelIndex, ...fill }) => ({ ...fill, at: executionAt }));
    const position = {
      id: positionId,
      strategy: STRATEGY.id,
      orderId: order.id,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side,
      entryNumberInWindow,
      signalSide: side,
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
      exitFills: [],
      exitProceeds: 0,
      exitShares: 0,
      stopLossTriggeredAt: null,
      stopLossState: 'ARMED',
      settlementProceeds: 0,
      realizedPnl: 0,
      openedAt: executionAt,
      updatedAt: executionAt,
      entrySignal,
      entryFills: fills,
      markBid: this.quotes?.[side]?.bestBid ?? null,
      markUpdatedAt: this.quotes?.[side]?.updatedAt ?? null,
      resolutionWinner: null,
    };
    Object.assign(order, {
      positionId,
      entryNumberInWindow,
      filledShares: plan.shares,
      remainingShares: 0,
      averageFillPrice: plan.averagePrice,
      allInAveragePrice: plan.allInAveragePrice,
      notional: plan.notional,
      totalFees: plan.fees,
      totalCost: plan.totalCost,
      feeRate: schedule.rate,
      feeExponent: schedule.exponent,
      feeSource: schedule.source,
      fills,
      status: 'FILLED',
      reason: `Resting ${side} buy limit filled at $${STRATEGY.limitBuyPrice.toFixed(2)} after the ask reached the limit.`,
      completedAt: executionAt,
    });

    this.state.positions.unshift(position);
    this.state.positions.length = Math.min(this.state.positions.length, MAX_ROWS);
    window.positionIds ||= [];
    window.positionIds.push(positionId);
    window.entryCount = entryNumberInWindow;
    window.entriesBySide ||= { UP: 0, DOWN: 0 };
    window.entriesBySide[side] = (Number(window.entriesBySide[side]) || 0) + 1;
    window.status = 'POSITION_OPEN';
    level.state = 'FILLED';
    level.positionId = positionId;
    level.entryAsk = STRATEGY.limitBuyPrice;
    level.enteredAt = executionAt;
    level.entryNumberInWindow = entryNumberInWindow;
    level.entryConsumed = true;
    level.blockedReason = null;
    level.lastBlockedLogAt = null;
    this.state.account.cash = round(Number(this.state.account.cash) - plan.totalCost);
    this.state.account.totalEntryCost = round(Number(this.state.account.totalEntryCost) + plan.notional);
    this.state.account.totalFees = round(Number(this.state.account.totalFees) + plan.fees, 5);
    this.log('DIP_LEVEL_LIMIT_ORDER_FILLED', {
      windowStart: window.start,
      side,
      entryNumberInWindow,
      dipLevel: level.id,
      dipThreshold: level.threshold,
      shares: plan.shares,
      bestAsk,
      triggerAsk: level.triggerAsk,
      limitPrice: STRATEGY.limitBuyPrice,
      averageFillPrice: plan.averagePrice,
      allInAveragePrice: plan.allInAveragePrice,
      notional: plan.notional,
      fees: plan.fees,
      positionId,
      orderId: order.id,
      orderType: 'LIMIT_BUY',
      allOrNone: true,
    });
    this.recomputeQuote?.(side, executionAt);
    return order;
  }

  checkStopLosses(window, now) {
    if (!window || !this.windowHasLiveMarket(window)) return;
    for (const position of this.state.positions) {
      if (position.windowStart !== window.start || position.status !== 'OPEN'
        || Number(position.remainingShares) <= EPSILON) continue;
      const quote = this.freshQuote(position.side, now);
      if (!quote || quote.bestBid == null || !Number.isFinite(Number(quote.bestBid))
        || Number(quote.bestBid) <= 0) continue;
      const stopAlreadyTriggered = position.stopLossTriggeredAt != null
        && Number.isFinite(Number(position.stopLossTriggeredAt));
      if (!stopAlreadyTriggered && Number(quote.bestBid) > STRATEGY.stopLossBestBid + EPSILON) continue;
      if (!stopAlreadyTriggered) {
        position.stopLossTriggeredAt = now;
        position.stopLossState = 'TRIGGERED';
        this.log('STOP_LOSS_TRIGGERED', {
          windowStart: window.start,
          side: position.side,
          positionId: position.id,
          entryNumberInWindow: position.entryNumberInWindow,
          triggerBestBid: Number(quote.bestBid),
          stopLossBestBid: STRATEGY.stopLossBestBid,
        });
      }
      this.executeStopLoss(position, quote, now);
    }
  }

  executeStopLoss(position, quote, now) {
    const book = this.books?.[position.side];
    const bookAge = book ? now - Number(book.updatedAt) : Infinity;
    if (!book || !Number.isFinite(bookAge) || bookAge < 0 || bookAge > STRATEGY.bookMaxAgeMs) {
      position.stopLossState = 'TRIGGERED_WAITING_FOR_FRESH_BOOK';
      this.persistenceDirty = true;
      return null;
    }

    let order = this.state.orders.find((item) => item.id === position.stopLossOrderId);
    if (!order) {
      order = {
        id: `btc-stop-sell-${position.windowStart}-${position.side}-${position.id}`,
        strategyId: STRATEGY.id,
        positionId: position.id,
        windowStart: position.windowStart,
        windowEnd: position.windowEnd,
        side: position.side,
        type: 'MARKETABLE_SELL',
        status: 'WAITING_FOR_BID_DEPTH',
        requestedShares: Number(position.shares),
        filledShares: 0,
        remainingShares: Number(position.remainingShares),
        averageFillPrice: null,
        totalFees: 0,
        fills: [],
        createdAt: position.stopLossTriggeredAt,
        triggerBestBid: Number(quote.bestBid),
        stopLossBestBid: STRATEGY.stopLossBestBid,
        reason: 'Stop triggered; sell the available visible bids, with the trigger staying active for any remainder.',
      };
      this.state.orders.unshift(order);
      this.state.orders.length = Math.min(this.state.orders.length, MAX_ROWS);
      position.stopLossOrderId = order.id;
    }

    const schedule = feeScheduleFor(this.market);
    const startingShares = Number(position.remainingShares) || 0;
    const startingBasis = Number(position.remainingCostBasis) || 0;
    let remaining = startingShares;
    let soldShares = 0;
    let proceeds = 0;
    let exitFees = 0;
    let allocatedBasis = 0;
    const fills = [];
    for (const level of book.bids || []) {
      if (remaining <= EPSILON) break;
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      if (!(price > 0 && price <= 1) || !(available > EPSILON)) continue;
      const shares = Math.floor(Math.min(remaining, available) * 1_000_000) / 1_000_000;
      if (!(shares > EPSILON)) continue;
      const notional = shares * price;
      const fee = round(shares * takerFeePerShare(price, schedule), 5);
      const basis = shares >= startingShares - EPSILON
        ? Math.max(0, startingBasis - allocatedBasis)
        : startingBasis * (shares / startingShares);
      fills.push({
        price,
        shares: round(shares),
        notional: round(notional),
        fee,
        allocatedCostBasis: round(basis),
        at: now,
        visibleSize: available,
      });
      soldShares += shares;
      proceeds += notional;
      exitFees += fee;
      allocatedBasis += basis;
      remaining = Math.max(0, startingShares - soldShares);
      level.availableSize = Math.max(0, available - shares);
      level.size = Math.max(0, Number(level.size) - shares);
    }

    if (!(soldShares > EPSILON)) {
      order.status = 'WAITING_FOR_BID_DEPTH';
      order.remainingShares = round(startingShares);
      position.stopLossState = 'TRIGGERED_WAITING_FOR_DEPTH';
      this.persistenceDirty = true;
      return order;
    }

    const realized = proceeds - exitFees - allocatedBasis;
    position.remainingShares = round(Math.max(0, startingShares - soldShares));
    position.remainingCostBasis = round(Math.max(0, startingBasis - allocatedBasis));
    position.exitShares = round(Number(position.exitShares || 0) + soldShares);
    position.exitProceeds = round(Number(position.exitProceeds || 0) + proceeds);
    position.exitFees = round(Number(position.exitFees || 0) + exitFees, 5);
    position.exitFills ||= [];
    position.exitFills.push(...fills);
    position.realizedPnl = round(Number(position.realizedPnl || 0) + realized);
    position.updatedAt = now;
    position.markBid = Number(quote.bestBid);
    position.markUpdatedAt = quote.updatedAt;
    position.exitAveragePrice = position.exitProceeds / Math.max(EPSILON, position.exitShares);
    this.state.account.cash = round(Number(this.state.account.cash) + proceeds - exitFees);
    this.state.account.realizedPnl = round(Number(this.state.account.realizedPnl) + realized);
    this.state.account.totalFees = round(Number(this.state.account.totalFees || 0) + exitFees, 5);

    order.fills.push(...fills);
    order.filledShares = round(Number(order.filledShares || 0) + soldShares);
    order.remainingShares = position.remainingShares;
    order.totalFees = round(Number(order.totalFees || 0) + exitFees, 5);
    order.proceeds = round(Number(order.proceeds || 0) + proceeds);
    order.averageFillPrice = order.filledShares > EPSILON
      ? round(order.proceeds / order.filledShares) : null;
    order.status = position.remainingShares <= EPSILON ? 'FILLED' : 'PARTIALLY_FILLED';
    order.completedAt = position.remainingShares <= EPSILON ? now : null;
    order.lastFillAt = now;
    order.lastObservedBestBid = Number(quote.bestBid);

    if (position.remainingShares <= EPSILON) {
      position.remainingShares = 0;
      position.remainingCostBasis = 0;
      position.exitAt = now;
      position.exitPrice = round(position.exitAveragePrice);
      position.exitReason = 'STOP_LOSS_BEST_BID_AT_OR_BELOW_020';
      position.stopLossState = 'FILLED';
      position.status = 'STOP_LOSS';
      this.finishPosition(position, 'STOP_LOSS', now);
    } else {
      position.stopLossState = 'TRIGGERED_PARTIAL';
    }
    this.recomputeQuote?.(position.side, now);
    this.log(position.remainingShares <= EPSILON ? 'STOP_LOSS_FILLED' : 'STOP_LOSS_PARTIAL', {
      windowStart: position.windowStart,
      side: position.side,
      positionId: position.id,
      entryNumberInWindow: position.entryNumberInWindow,
      soldShares: round(soldShares),
      remainingShares: position.remainingShares,
      averageExitPrice: round(fills.reduce((sum, fill) => sum + fill.price * fill.shares, 0) / soldShares),
      exitFees: round(exitFees, 5),
      realizedPnl: round(realized),
    });
    return order;
  }

  markDipEntryBlocked(window, signalSide, side, level, now, reason) {
    level.blockedReason = reason;
    if (level.state !== 'LIMIT_ORDER_OPEN') level.state = 'ARMED';
    if (level.lastBlockedLogAt != null && now - Number(level.lastBlockedLogAt) < 3000) return;
    level.lastBlockedLogAt = now;
    this.log('DIP_LEVEL_ENTRY_WAITING', {
      windowStart: window.start,
      side,
      signalSide,
      dipLevel: level.id,
      requestedShares: level.shares,
      bestAsk: this.freshQuote(side, now)?.bestAsk ?? null,
      signalAsk: this.freshQuote(signalSide, now)?.bestAsk ?? null,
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
        this.checkStopLosses(window, now);
        const currentWindowPositions = this.state.positions.filter((position) =>
          position.windowStart === window.start
          && position.status === 'OPEN'
          && Number(position.remainingShares) > EPSILON);
        const restingLimitOrders = this.state.orders.some((order) =>
          Number(order.windowStart) === Number(window.start)
          && order.type === 'LIMIT_BUY' && order.status === 'OPEN');
        window.status = currentWindowPositions.length
          ? 'POSITION_OPEN'
          : restingLimitOrders ? 'RESTING_LIMIT_ORDERS' : 'WATCHING_FOR_DIPS';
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
    if (openPositions.length) {
      const stopTriggered = openPositions.filter((position) => position.stopLossTriggeredAt != null).length;
      return `${openPositions.length} position(s) open across independent UP/DOWN entries; ${stopTriggered} stop order(s) triggered or waiting for bid depth.`;
    }
    const restingOrders = this.state.orders.filter((order) =>
      Number(order.windowStart) === Number(window.start)
      && order.type === 'LIMIT_BUY' && order.status === 'OPEN');
    if (restingOrders.length) {
      return `${restingOrders.length} resting $${STRATEGY.limitBuyPrice.toFixed(2)} limit order(s) open; waiting for the matching ask to reach the limit with full visible depth.`;
    }
    if (now < Number(window.start) + STRATEGY.entryStartDelayMs) {
      return `Monitoring both sides for an ask below $0.40; entries unlock in ${Math.ceil((Number(window.start) + STRATEGY.entryStartDelayMs - now) / 1000)}s.`;
    }
    const quotesReady = SIDES.every((side) => Boolean(this.freshQuote(side, now)));
    return quotesReady
      ? `Watching dipped sides for an ask at or above $${STRATEGY.recoveryTriggerAsk.toFixed(2)}; then resting a $${STRATEGY.limitBuyPrice.toFixed(2)} limit for 300 shares, one UP plus one DOWN maximum.`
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
          position.status = 'PENDING_RESOLUTION';
          position.pendingResolutionSince = now;
          position.markBid = null;
          position.markUpdatedAt = null;
          this.log('POSITION_WAITING_FOR_RESOLUTION', {
            positionId: position.id,
            side: position.side,
            dipLevel: position.dipLevel,
            remainingShares: position.remainingShares,
          });
        }
        window.closedAt = now;
        changed = true;
      }
      if (!window.closedAt) continue;
      for (const order of this.state.orders.filter((item) =>
        Number(item.windowStart) === Number(window.start)
        && item.type === 'LIMIT_BUY' && item.status === 'OPEN')) {
        order.status = 'CANCELLED';
        order.cancelledAt = now;
        order.reason = 'Window ended before the resting limit order filled.';
        const level = window.dipLevels?.[order.side]?.find((item) => item.orderId === order.id);
        if (level) level.state = 'EXPIRED';
        this.log('DIP_LEVEL_LIMIT_ORDER_EXPIRED', {
          windowStart: window.start,
          side: order.side,
          orderId: order.id,
          limitPrice: order.limitPrice,
          remainingShares: order.remainingShares,
        });
        changed = true;
      }
      for (const side of SIDES) {
        for (const level of window.dipLevels?.[side] || []) {
          if (level.state === 'WAITING_FOR_DIP' || level.state === 'ARMED'
            || level.state === 'LIMIT_ORDER_OPEN') {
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
    trade.signalSide = position.signalSide || null;
    trade.entryNumberInWindow = Number(position.entryNumberInWindow) || null;
    trade.exitFees = round(Number(position.exitFees) || 0, 5);
    trade.exitFills = Array.isArray(position.exitFills) ? position.exitFills : [];
    trade.exitProceeds = round(Number(position.exitProceeds) || 0);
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
        exitPolicy: 'HOLD_TO_SETTLEMENT_NO_STOP',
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
    const entryWinRates = Object.fromEntries([1, 2].map((entryNumber) => {
      const entryTrades = trades.filter((trade) =>
        Number(trade.entryNumberInWindow) === entryNumber);
      const entryWins = entryTrades.filter((trade) => Number(trade.realizedPnl) > EPSILON).length;
      const entryLosses = entryTrades.filter((trade) => Number(trade.realizedPnl) < -EPSILON).length;
      return [entryNumber === 1 ? 'first' : 'second', {
        closedTrades: entryTrades.length,
        wins: entryWins,
        losses: entryLosses,
        breakeven: entryTrades.length - entryWins - entryLosses,
        winRate: entryTrades.length ? round(entryWins / entryTrades.length * 100, 2) : null,
      }];
    }));
    const equityComplete = unmarkedPositions === 0;
    const currentWindow = window ? {
      ...window,
      elapsedMs: Math.max(0, now - window.start),
      secondsRemaining: Math.max(0, Math.ceil((window.end - now) / 1000)),
      entryCount: Number(window.entryCount) || 0,
      entriesBySide: { ...(window.entriesBySide || { UP: 0, DOWN: 0 }) },
      orders: this.state.orders.filter((order) =>
        Number(order.windowStart) === Number(window.start)).slice(0, 10),
      quotes,
      openPosition: positions.find((position) =>
        position.windowStart === window.start && position.status === 'OPEN') || null,
      openPositions: positions.filter((position) =>
        position.windowStart === window.start && position.status === 'OPEN'),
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
        entryWinRates,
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
