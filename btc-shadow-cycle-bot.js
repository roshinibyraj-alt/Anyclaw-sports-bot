'use strict';

const {
  BtcLimitMartingaleBot: MarketBot,
} = require('./btc-limit-martingale-bot');

const BASE = require('./btc-limit-martingale-bot').STRATEGY;
const EPSILON = 1e-8;
const MAX_TRADES = 5000;
const MAX_POSITIONS = 1000;
const HISTORY_RESET_REQUEST_ID = 'anyclaw-shadow-cycle-dual-reset-20261216-v1';
const PAPER_LEDGER_FILENAME = 'btc-shadow-cycle-dual-paper-v1.json';
const PREVIOUS_PAPER_LEDGER_FILENAMES = [
  'btc-5m-flat-200-paper-v1.json',
  'btc-5m-limit-martingale-paper-v2.json',
  'top-movers-paper-v5.json',
];

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc-5m-shadow-cycle-opposite-paper-v1',
  name: 'BTC 5-minute shadow cycle + independent opposite paper strategy',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  baseShares: 200,
  mainSignalsPerActiveCycle: 2,
  windowMs: 5 * 60_000,
  entryCheckAfterMs: BASE.entryCheckAfterMs,
  eligibleBestAsk: BASE.eligibleBestAsk,
  entryLimit: BASE.entryLimit,
  fillConfirmBestAsk: BASE.fillConfirmBestAsk,
  takeProfitLimit: BASE.takeProfitLimit,
  takeProfitPayout: BASE.takeProfitPayout,
  takerFeeRateFallback: 0.05,
  quoteMaxAgeMs: BASE.quoteMaxAgeMs,
  pollingMs: BASE.pollingMs,
  bookRefreshMs: BASE.bookRefreshMs,
  resolutionPollMs: BASE.resolutionPollMs,
  equitySampleMs: BASE.equitySampleMs,
});

function createAccount() {
  return {
    startingCapital: STRATEGY.startingCapital,
    cash: STRATEGY.startingCapital,
    realizedPnl: 0,
    entryCost: 0,
    totalFees: 0,
    takeProfitWins: 0,
    noTpLosses: 0,
  };
}

function initialState(now = Date.now(), historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'running',
    statusMessage: 'Waiting for the next BTC 5-minute market.',
    account: createAccount(),
    opposite: {
      id: 'opposite',
      name: 'Opposite-side strategy',
      mode: 'ACTIVE',
      awaitingMainShadowCycle: null,
      account: createAccount(),
    },
    mainCycle: {
      mode: 'ACTIVE',
      signalsRemaining: STRATEGY.mainSignalsPerActiveCycle,
      signalsTaken: 0,
      shadowCycle: 0,
      wins: 0,
      noTpLosses: 0,
      shadowReason: null,
      lastTransitionAt: now,
    },
    currentWindowStart: null,
    windows: [],
    positions: [],
    orders: [],
    trades: [],
    events: [],
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital }],
    oppositeEquityCurve: [{ at: now, equity: STRATEGY.startingCapital }],
    lastEquitySampleAt: now,
    marketFeed: {
      status: 'WAITING',
      connectedAt: null,
      lastMessageAt: null,
      reconnectCount: 0,
      error: null,
    },
    historyReset: historyReset || {
      requestId: HISTORY_RESET_REQUEST_ID,
      archived: false,
      archiveName: null,
      previousStrategyId: null,
      previousTradeCount: 0,
      previousOpenPositionCount: 0,
      previousCash: null,
      at: now,
    },
    persistence: { enabled: false, error: null, lastSavedAt: null },
  };
}

function normalizeFeeRate(market) {
  if (market?.feesEnabled === false) return 0;
  const configured = Number(market?.feeSchedule?.rate ?? market?.takerFeeRate);
  return Number.isFinite(configured) && configured >= 0
    ? configured
    : STRATEGY.takerFeeRateFallback;
}

class BtcShadowCycleBot extends MarketBot {
  constructor(options = {}) {
    super(options);
    this.state = initialState(this.now(), options.historyReset || null);
    this.resolutionAttempts = new Map();
    this.resolutionInFlight = new Set();
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id) {
        throw new Error('The dual-strategy paper ledger does not match the active strategy.');
      }
      this.state = saved;
    }
    this.state.status = 'running';
    this.state.persistence.enabled = Boolean(this.store);
    this.state.persistence.error = null;
    await this.persist();
    return this;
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
        entryCheckAt: start + STRATEGY.entryCheckAfterMs,
        entryDecisionAt: null,
        entryDecisionStatus: 'WAITING',
        selectedSide: null,
        orderId: null,
        oppositeSide: null,
        oppositeOrderId: null,
        positionIds: [],
        takeProfitHit: false,
        mainTakeProfitHit: false,
        oppositeTakeProfitHit: false,
        noTpCounted: false,
        oppositeNoTpCounted: false,
        closedAt: null,
        winner: null,
      };
      this.state.windows.push(window);
      this.state.windows = this.state.windows.slice(-1500);
      this.log('WINDOW_STARTED', { windowStart: start, windowEnd: window.end });
    }
    this.state.currentWindowStart = start;
    return window;
  }

  accountFor(strategy) {
    return strategy === 'opposite' ? this.state.opposite.account : this.state.account;
  }

  windowHasLiveMarket(window) {
    if (!window?.marketId || !this.market) return false;
    const marketId = String(this.market.id || this.market.conditionId || this.market.slug || '');
    return marketId === String(window.marketId)
      && Number(this.market.start) === Number(window.start)
      && String(this.streamMarketId || '') === String(window.marketId);
  }

  enterMainShadow(reason, now) {
    const cycle = this.state.mainCycle;
    if (cycle.mode === 'SHADOW') return false;
    cycle.mode = 'SHADOW';
    cycle.signalsRemaining = 0;
    cycle.signalsTaken = 0;
    cycle.shadowCycle += 1;
    cycle.shadowReason = reason;
    cycle.lastTransitionAt = now;
    if (this.state.opposite.awaitingMainShadowCycle != null
      && cycle.shadowCycle >= this.state.opposite.awaitingMainShadowCycle) {
      this.state.opposite.mode = 'ACTIVE';
      this.state.opposite.awaitingMainShadowCycle = null;
      this.log('OPPOSITE_STRATEGY_REACTIVATED', {
        mainShadowCycle: cycle.shadowCycle,
        at: now,
      });
    }
    this.log('MAIN_ENTERED_SHADOW', {
      reason,
      mainShadowCycle: cycle.shadowCycle,
      at: now,
    });
    return true;
  }

  checkEntry(window, now) {
    if (!window || window.entryDecisionAt || now < window.entryCheckAt || now >= window.end) return;
    if (!this.windowHasLiveMarket(window)) {
      window.entryDecisionStatus = 'WAITING_FOR_CURRENT_MARKET';
      window.status = 'WAITING_FOR_MARKET';
      window.reason = 'Waiting for the current window market and its own order books.';
      return;
    }
    const up = this.freshQuote('UP', now);
    const down = this.freshQuote('DOWN', now);
    const quotes = { UP: up, DOWN: down };
    const validSides = ['UP', 'DOWN'].filter((side) =>
      quotes[side]
      && Number.isFinite(Number(quotes[side].bestAsk))
      && Number(quotes[side].bestAsk) > 0
      && Number(quotes[side].bestAsk) < 1);
    if (validSides.length < 2) {
      window.entryDecisionStatus = 'WAITING_FOR_FRESH_QUOTES';
      window.status = 'WAITING_FOR_FRESH_QUOTES';
      window.reason = 'Waiting for fresh, valid UP and DOWN asks before checking the price gate.';
      return;
    }
    const qualifies = ['UP', 'DOWN'].filter((side) =>
      validSides.includes(side)
      && Number(quotes[side].bestAsk) + EPSILON >= STRATEGY.eligibleBestAsk);
    if (qualifies.length > 1) {
      window.entryDecisionAt = now;
      window.entryDecisionStatus = 'AMBIGUOUS_BOTH_SIDES';
      window.status = 'SKIPPED_AMBIGUOUS_QUOTES';
      window.reason = 'Both best asks qualified in the same fresh snapshot; skipped to avoid ambiguous direction.';
      this.log('ENTRY_SKIPPED_AMBIGUOUS_QUOTES', { windowStart: window.start });
      return;
    }
    if (!qualifies.length) {
      window.entryDecisionStatus = 'MONITORING_FOR_QUALIFYING_SIDE';
      window.status = 'WAITING_FOR_PRICE_GATE';
      window.reason = 'Monitoring fresh best asks until one side reaches $0.70 or the window ends.';
      if (!window.priceGateMonitoringLoggedAt) {
        window.priceGateMonitoringLoggedAt = now;
        this.log('ENTRY_MONITORING_PRICE_GATE', {
          windowStart: window.start,
          upBestAsk: up.bestAsk,
          downBestAsk: down.bestAsk,
        });
      }
      return;
    }

    const side = qualifies[0];
    const mainWasShadow = this.state.mainCycle.mode === 'SHADOW';
    if (mainWasShadow) {
      this.state.mainCycle.mode = 'ACTIVE';
      this.state.mainCycle.signalsRemaining = STRATEGY.mainSignalsPerActiveCycle;
      this.state.mainCycle.signalsTaken = 0;
      this.state.mainCycle.shadowReason = null;
      this.state.mainCycle.lastTransitionAt = now;
      this.log('MAIN_LEFT_SHADOW', {
        mainShadowCycle: this.state.mainCycle.shadowCycle,
        side,
        at: now,
      });
    }

    window.entryDecisionAt = now;
    window.selectedSide = side;
    window.entryDecisionStatus = 'SIGNAL_ACCEPTED';
    window.signalSourceQuote = Number(quotes[side].bestAsk);
    window.mainWasShadowAtSignal = mainWasShadow;
    window.status = 'SIGNAL_ACCEPTED';

    const signalNumber = STRATEGY.mainSignalsPerActiveCycle
      - this.state.mainCycle.signalsRemaining + 1;
    this.state.mainCycle.signalsTaken += 1;
    this.state.mainCycle.signalsRemaining = Math.max(0, this.state.mainCycle.signalsRemaining - 1);

    this.placeMainOrder(window, side, now, signalNumber);
    if (mainWasShadow) this.placeOppositeBuy(window, side, now);
    if (this.state.mainCycle.signalsRemaining === 0) {
      this.enterMainShadow('TWO_MAIN_SIGNALS_USED', now);
    }
  }

  placeMainOrder(window, side, now, signalNumber) {
    const shares = STRATEGY.baseShares;
    const targetStake = shares * STRATEGY.entryLimit;
    if (Number(this.state.account.cash) + EPSILON < targetStake) {
      window.entryDecisionStatus = 'MAIN_INSUFFICIENT_CASH';
      window.status = 'MAIN_SKIPPED_INSUFFICIENT_CASH';
      window.reason = `Main signal ${signalNumber} was recorded, but $${targetStake.toFixed(2)} is not available for 200 shares.`;
      this.log('MAIN_ENTRY_SKIPPED_INSUFFICIENT_CASH', {
        windowStart: window.start,
        side,
        targetStake,
      });
      return;
    }
    const order = {
      id: `btc-main-limit-${window.start}-${side}`,
      strategy: 'main',
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side,
      status: 'RESTING',
      limitPrice: STRATEGY.entryLimit,
      triggerBestAsk: Number(this.freshQuote(side, now)?.bestAsk),
      targetStake,
      requestedShares: shares,
      filledShares: 0,
      remainingShares: shares,
      fills: [],
      createdAt: now,
      lastFillAt: null,
      signalNumber,
    };
    this.state.orders.unshift(order);
    this.state.orders.length = Math.min(this.state.orders.length, MAX_TRADES);
    window.orderId = order.id;
    window.entryDecisionStatus = 'RESTING_ORDER_PLACED';
    window.status = 'RESTING_ORDER';
    window.reason = `Main ${side} signal ${signalNumber}/${STRATEGY.mainSignalsPerActiveCycle}: resting 200-share buy at $0.70.`;
    this.log('MAIN_RESTING_BUY_PLACED', {
      orderId: order.id,
      windowStart: window.start,
      side,
      shares,
      limitPrice: order.limitPrice,
      signalNumber,
    });
  }

  placeOppositeBuy(window, mainSide, now) {
    const opposite = this.state.opposite;
    if (opposite.mode !== 'ACTIVE'
      || (opposite.awaitingMainShadowCycle != null
        && this.state.mainCycle.shadowCycle < opposite.awaitingMainShadowCycle)) {
      window.oppositeStatus = 'SHADOW_AFTER_WIN';
      window.oppositeReason = 'The opposite strategy is shadowing after its last TP win.';
      return;
    }
    const side = mainSide === 'UP' ? 'DOWN' : 'UP';
    const quote = this.freshQuote(side, now);
    const book = this.books[side];
    if (!quote || !(Number(quote.bestAsk) > 0 && Number(quote.bestAsk) < 1) || !book) {
      window.oppositeStatus = 'SKIPPED_STALE_OR_INVALID_QUOTE';
      window.oppositeReason = 'Opposite-side entry skipped because its quote or order book is stale or invalid.';
      this.log('OPPOSITE_ENTRY_SKIPPED_DATA_QUALITY', { windowStart: window.start, side });
      return;
    }

    const account = opposite.account;
    const feeRate = normalizeFeeRate(this.market);
    const levels = book.asks.filter((level) =>
      Number(level.price) > 0
      && Number(level.price) < 1
      && Number(level.availableSize ?? level.size) > EPSILON);
    let remaining = STRATEGY.baseShares;
    let notional = 0;
    let fees = 0;
    let remainingCash = Number(account.cash) || 0;
    const fills = [];
    for (const level of levels) {
      if (remaining <= EPSILON) break;
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      const shares = Math.min(remaining, available);
      const fee = shares * feeRate * price * (1 - price);
      const cost = shares * price + fee;
      if (remainingCash + EPSILON < cost) break;
      fills.push({ price, shares, fee, at: now });
      notional += shares * price;
      fees += fee;
      remainingCash -= cost;
      remaining -= shares;
      level.availableSize = Math.max(0, available - shares);
      level.size = Math.max(0, Number(level.size) - shares);
    }
    const shares = STRATEGY.baseShares - remaining;
    if (!(shares > EPSILON)) {
      window.oppositeStatus = 'SKIPPED_NO_EXECUTABLE_DEPTH';
      window.oppositeReason = 'No affordable visible ask depth was available for the opposite-side buy.';
      this.log('OPPOSITE_ENTRY_SKIPPED_NO_DEPTH', {
        windowStart: window.start,
        side,
      });
      return;
    }
    const cost = notional + fees;
    const id = `btc-opposite-${window.start}-${side}`;
    const position = this.createPosition({
      id: `btc-opposite-position-${window.start}-${side}`,
      orderId: id,
      window,
      side,
      strategy: 'opposite',
      shares,
      notional,
      fees,
      fills,
      now,
    });
    account.cash -= cost;
    account.entryCost += notional + fees;
    account.totalFees += fees;
    this.state.orders.unshift({
      id,
      strategy: 'opposite',
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      side,
      status: remaining <= EPSILON ? 'FILLED_TAKER' : 'PARTIALLY_FILLED_TAKER',
      orderType: 'TAKER_AT_VISIBLE_ASK',
      requestedShares: STRATEGY.baseShares,
      filledShares: shares,
      remainingShares: remaining,
      averageFillPrice: notional / shares,
      fees,
      fills,
      createdAt: now,
    });
    this.state.orders.length = Math.min(this.state.orders.length, MAX_TRADES);
    window.oppositeSide = side;
    window.oppositeOrderId = id;
    window.oppositePositionId = position.id;
    window.oppositeStatus = remaining <= EPSILON ? 'FILLED_TAKER' : 'PARTIAL_TAKER_FILL';
    window.oppositeReason = `${side} bought at visible asks for ${shares.toFixed(2)} shares; taker fees $${fees.toFixed(2)}.`;
    this.recomputeQuote(side, now);
    this.log('OPPOSITE_TAKER_BUY_FILLED', {
      orderId: id,
      positionId: position.id,
      windowStart: window.start,
      mainSignalSide: mainSide,
      side,
      shares,
      averageFillPrice: notional / shares,
      fees,
      feeRate,
    });
  }

  createPosition({ id, orderId, window, side, strategy, shares, notional, fees = 0, fills, now }) {
    const quote = this.freshQuote(side, now);
    const position = {
      id,
      strategy,
      orderId,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side,
      status: 'OPEN',
      shares,
      entryNotional: notional,
      remainingShares: shares,
      totalEntryCost: notional + fees,
      remainingCostBasis: notional + fees,
      averageEntryPrice: shares > EPSILON ? notional / shares : null,
      entryFees: fees,
      takeProfitLimit: STRATEGY.takeProfitLimit,
      takeProfitPayout: STRATEGY.takeProfitPayout,
      takeProfitHit: false,
      takeProfitShares: 0,
      takeProfitProceeds: 0,
      settlementProceeds: 0,
      realizedPnl: 0,
      openedAt: now,
      updatedAt: now,
      entryFills: fills.slice(),
      exitFills: [],
      markBid: quote?.bestBid ?? null,
      markUpdatedAt: quote?.updatedAt ?? null,
      resolutionWinner: null,
      strategyWinRecorded: false,
    };
    this.state.positions.unshift(position);
    this.state.positions.length = Math.min(this.state.positions.length, MAX_POSITIONS);
    window.positionIds = window.positionIds || [];
    window.positionIds.push(position.id);
    return position;
  }

  getOrder(orderId) {
    return this.state.orders.find((order) => order.id === orderId) || null;
  }

  fillRestingEntry(window, now) {
    if (!window?.orderId || now >= window.end || !this.windowHasLiveMarket(window)) return;
    const order = this.getOrder(window.orderId);
    if (!order || order.strategy !== 'main'
      || !['RESTING', 'PARTIALLY_FILLED'].includes(order.status)) return;
    const quote = this.freshQuote(order.side, now);
    const book = this.books[order.side];
    if (!quote || Number(quote.bestAsk) > STRATEGY.fillConfirmBestAsk + EPSILON || !book) return;
    const levels = book.asks.filter((level) =>
      Number(level.price) <= STRATEGY.fillConfirmBestAsk + EPSILON
      && Number(level.availableSize ?? level.size) > EPSILON);
    let remaining = Math.min(
      Number(order.remainingShares) || 0,
      levels.reduce((sum, level) => sum + Number(level.availableSize ?? level.size), 0),
      Math.floor((Number(this.state.account.cash) + EPSILON) / STRATEGY.entryLimit * 100) / 100,
    );
    const requestedFill = remaining;
    const fills = [];
    for (const level of levels) {
      if (remaining <= EPSILON) break;
      const available = Number(level.availableSize ?? level.size);
      const shares = Math.min(remaining, available);
      fills.push({
        price: STRATEGY.entryLimit,
        observedAsk: Number(level.price),
        shares,
        at: now,
      });
      level.availableSize = Math.max(0, available - shares);
      level.size = Math.max(0, Number(level.size) - shares);
      remaining -= shares;
    }
    const shares = requestedFill - remaining;
    if (!(shares > EPSILON)) return;
    const notional = shares * STRATEGY.entryLimit;
    let position = this.state.positions.find((item) => item.orderId === order.id);
    if (!position) {
      position = this.createPosition({
        id: `btc-main-position-${window.start}-${order.side}`,
        orderId: order.id,
        window,
        side: order.side,
        strategy: 'main',
        shares: 0,
        notional: 0,
        fills: [],
        now,
      });
      window.positionId = position.id;
    }
    position.shares += shares;
    position.remainingShares += shares;
    position.entryNotional += notional;
    position.totalEntryCost += notional;
    position.remainingCostBasis += notional;
    position.averageEntryPrice = position.entryNotional / position.shares;
    position.entryFills.push(...fills);
    position.updatedAt = now;
    position.markBid = quote.bestBid ?? null;
    position.markUpdatedAt = quote.updatedAt;
    this.state.account.cash -= notional;
    this.state.account.entryCost += notional;
    order.fills.push(...fills);
    order.filledShares += shares;
    order.remainingShares = Math.max(0, Number(order.remainingShares) - shares);
    order.lastFillAt = now;
    order.status = order.remainingShares <= EPSILON ? 'FILLED' : 'PARTIALLY_FILLED';
    this.recomputeQuote(order.side, now);
    this.log('MAIN_RESTING_BUY_FILLED', {
      orderId: order.id,
      positionId: position.id,
      side: order.side,
      shares,
      averageFill: STRATEGY.entryLimit,
      observedBestAsk: quote.bestAsk,
      status: order.status,
    });
  }

  fillTakeProfits(window, now) {
    if (!window || !this.windowHasLiveMarket(window)) return;
    const positions = this.state.positions.filter((position) =>
      position.windowStart === window.start
      && position.status === 'OPEN'
      && Number(position.remainingShares) > EPSILON);
    for (const position of positions) this.fillPositionTakeProfit(position, window, now);
  }

  fillPositionTakeProfit(position, window, now) {
    const quote = this.freshQuote(position.side, now);
    const book = this.books[position.side];
    if (!quote || Number(quote.bestBid) + EPSILON < STRATEGY.takeProfitLimit || !book) return;
    const levels = book.bids.filter((level) =>
      Number(level.price) + EPSILON >= STRATEGY.takeProfitLimit
      && Number(level.availableSize ?? level.size) > EPSILON);
    const startShares = Number(position.remainingShares);
    const startBasis = Number(position.remainingCostBasis);
    let remaining = startShares;
    let sharesFilled = 0;
    let costBasis = 0;
    const fills = [];
    for (const level of levels) {
      if (remaining <= EPSILON) break;
      const available = Number(level.availableSize ?? level.size);
      const shares = Math.min(remaining, available);
      const basis = startShares > EPSILON ? startBasis * (shares / startShares) : 0;
      fills.push({
        limitPrice: STRATEGY.takeProfitLimit,
        creditedPayout: STRATEGY.takeProfitPayout,
        observedBid: Number(level.price),
        shares,
        at: now,
      });
      sharesFilled += shares;
      costBasis += basis;
      remaining -= shares;
      level.availableSize = Math.max(0, available - shares);
      level.size = Math.max(0, Number(level.size) - shares);
    }
    if (!(sharesFilled > EPSILON)) return;
    const account = this.accountFor(position.strategy);
    const proceeds = sharesFilled * STRATEGY.takeProfitPayout;
    const realized = proceeds - costBasis;
    const firstTp = !position.takeProfitHit;
    position.takeProfitHit = true;
    position.takeProfitShares += sharesFilled;
    position.takeProfitProceeds += proceeds;
    position.remainingShares = Math.max(0, position.remainingShares - sharesFilled);
    position.remainingCostBasis = Math.max(0, position.remainingCostBasis - costBasis);
    position.realizedPnl += realized;
    position.exitFills.push(...fills);
    position.updatedAt = now;
    position.markBid = quote.bestBid;
    position.markUpdatedAt = quote.updatedAt;
    account.cash += proceeds;
    account.realizedPnl += realized;
    window.takeProfitHit = true;
    if (position.strategy === 'main') {
      window.mainTakeProfitHit = true;
      window.mainTakeProfitAt = window.mainTakeProfitAt || now;
    } else {
      window.oppositeTakeProfitHit = true;
      window.oppositeTakeProfitAt = window.oppositeTakeProfitAt || now;
    }
    if (firstTp) this.recordStrategyWin(position, now);
    if (position.remainingShares <= EPSILON) this.finishPosition(position, 'TAKE_PROFIT', now);
    this.recomputeQuote(position.side, now);
    this.log('TAKE_PROFIT_FILLED', {
      strategy: position.strategy,
      positionId: position.id,
      side: position.side,
      shares: sharesFilled,
      limitPrice: STRATEGY.takeProfitLimit,
      creditedPayout: STRATEGY.takeProfitPayout,
      observedBestBid: quote.bestBid,
      realizedPnl: realized,
    });
  }

  recordStrategyWin(position, now) {
    if (position.strategyWinRecorded) return;
    position.strategyWinRecorded = true;
    const account = this.accountFor(position.strategy);
    account.takeProfitWins += 1;
    if (position.strategy === 'main') {
      this.state.mainCycle.wins += 1;
      return;
    }
    const cycle = this.state.mainCycle.shadowCycle;
    if (this.state.mainCycle.mode === 'SHADOW') {
      this.state.opposite.mode = 'ACTIVE';
      this.state.opposite.awaitingMainShadowCycle = null;
    } else {
      this.state.opposite.mode = 'SHADOW';
      this.state.opposite.awaitingMainShadowCycle = cycle + 1;
    }
    this.log('OPPOSITE_ENTERED_SHADOW_AFTER_WIN', {
      positionId: position.id,
      mainShadowCycle: cycle,
      reactivatesWhenMainShadows: this.state.opposite.mode === 'SHADOW'
        ? cycle + 1 : cycle,
      at: now,
    });
  }

  async finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (window.closedAt || now < window.end) continue;
      const order = this.getOrder(window.orderId);
      if (order && ['RESTING', 'PARTIALLY_FILLED'].includes(order.status)) {
        order.status = 'CANCELLED_WINDOW_END';
        order.remainingShares = 0;
        order.cancelledAt = now;
        this.log('MAIN_RESTING_BUY_CANCELLED_WINDOW_END', {
          orderId: order.id,
          filledShares: order.filledShares,
          windowStart: window.start,
        });
      }
      const positions = this.state.positions.filter((position) =>
        position.windowStart === window.start && position.status === 'OPEN');
      for (const position of positions) {
        if (position.remainingShares > EPSILON) {
          if (!position.takeProfitHit) {
            if (position.strategy === 'main' && !window.noTpCounted) {
              window.noTpCounted = true;
              window.noTpCountedAt = now;
              this.state.mainCycle.noTpLosses += 1;
              this.state.account.noTpLosses += 1;
              this.enterMainShadow('NO_TP_BY_WINDOW_CLOSE', now);
            } else if (position.strategy === 'opposite' && !window.oppositeNoTpCounted) {
              window.oppositeNoTpCounted = true;
              this.state.opposite.account.noTpLosses += 1;
              this.log('OPPOSITE_NO_TP_LOSS_AT_WINDOW_END', {
                positionId: position.id,
                side: position.side,
                windowStart: window.start,
              });
            }
          }
          position.status = 'PENDING_RESOLUTION';
          position.pendingResolutionSince = now;
          position.markBid = null;
          position.markUpdatedAt = null;
          this.log('POSITION_WAITING_FOR_RESOLUTION', {
            strategy: position.strategy,
            positionId: position.id,
            side: position.side,
            remainingShares: position.remainingShares,
            takeProfitHit: position.takeProfitHit,
          });
        } else {
          this.finishPosition(position, 'TAKE_PROFIT', now);
        }
      }
      window.closedAt = now;
      if (!window.entryDecisionAt && window.entryDecisionStatus === 'WAITING') {
        window.entryDecisionStatus = 'WINDOW_ENDED_BEFORE_CHECK';
      }
      if (!window.entryDecisionAt && window.entryDecisionStatus === 'MONITORING_FOR_QUALIFYING_SIDE') {
        window.entryDecisionStatus = 'WINDOW_ENDED_NO_QUALIFYING_SIDE';
        window.reason = 'No side reached the $0.70 best-ask signal gate before the window ended.';
        this.log('WINDOW_ENDED_NO_QUALIFYING_SIDE', { windowStart: window.start });
      }
      window.status = window.status === 'SKIPPED_AMBIGUOUS_QUOTES' ? window.status : 'WINDOW_ENDED';
    }
  }

  async resolvePendingPositions(now) {
    const due = this.state.positions.filter((position) =>
      position.status === 'PENDING_RESOLUTION'
      && position.marketId
      && !this.resolutionInFlight.has(position.marketId)
      && now - (this.resolutionAttempts.get(position.marketId) || 0) >= STRATEGY.resolutionPollMs);
    const marketIds = [...new Set(due.map((position) => position.marketId))];
    for (const marketId of marketIds) {
      this.resolutionAttempts.set(marketId, now);
      this.resolutionInFlight.add(marketId);
    }
    await Promise.all(marketIds.map(async (marketId) => {
      try {
        const market = await this.marketData.getMarket(marketId);
        const winner = this.marketData.resolvedWinner(market);
        if (!winner) return;
        for (const position of this.state.positions.filter((item) =>
          item.status === 'PENDING_RESOLUTION' && item.marketId === marketId)) {
          this.finalizePositionResolution(position, winner, now);
        }
        this.resolutionAttempts.delete(marketId);
      } catch (error) {
        this.state.marketFeed.error = error?.message || 'Could not read official market resolution.';
      } finally {
        this.resolutionInFlight.delete(marketId);
      }
    }));
  }

  finalizePositionResolution(position, winner, now) {
    const won = position.side === winner;
    const payout = won ? 1 : 0;
    const shares = Number(position.remainingShares) || 0;
    const basis = Number(position.remainingCostBasis) || 0;
    const proceeds = shares * payout;
    const realized = proceeds - basis;
    const account = this.accountFor(position.strategy);
    account.cash += proceeds;
    account.realizedPnl += realized;
    position.settlementProceeds += proceeds;
    position.realizedPnl += realized;
    position.remainingShares = 0;
    position.remainingCostBasis = 0;
    position.resolutionWinner = winner;
    position.settledAt = now;
    position.updatedAt = now;
    position.status = won ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
    const window = this.state.windows.find((item) => item.start === position.windowStart);
    if (window) window.winner = winner;
    this.finishPosition(position, position.status, now);
    this.log(won ? 'POSITION_RESOLVED_WIN' : 'POSITION_RESOLVED_LOSS', {
      strategy: position.strategy,
      positionId: position.id,
      side: position.side,
      winner,
      shares,
      payout,
      realizedPnl: realized,
    });
  }

  finishPosition(position, outcome, now) {
    if (position.finishedAt) return;
    position.status = outcome;
    position.finishedAt = now;
    position.updatedAt = now;
    const trade = {
      id: `btc-${position.strategy}-trade-${position.id}`,
      strategy: position.strategy,
      positionId: position.id,
      orderId: position.orderId,
      windowStart: position.windowStart,
      windowEnd: position.windowEnd,
      marketId: position.marketId,
      marketSlug: position.marketSlug,
      side: position.side,
      outcome,
      strategyResult: position.takeProfitHit ? 'TP_WIN' : 'NO_TP_LOSS',
      entryShares: position.shares,
      entryCost: position.totalEntryCost,
      entryNotional: position.entryNotional,
      entryFees: position.entryFees || 0,
      averageEntryPrice: position.shares > EPSILON
        ? (Number(position.entryNotional) || 0) / position.shares : null,
      takeProfitShares: position.takeProfitShares,
      takeProfitProceeds: position.takeProfitProceeds,
      settlementProceeds: position.settlementProceeds,
      realizedPnl: position.realizedPnl,
      takeProfitHit: position.takeProfitHit,
      resolutionWinner: position.resolutionWinner,
      openedAt: position.openedAt,
      closedAt: now,
    };
    const existing = this.state.trades.findIndex((item) => item.positionId === position.id);
    if (existing >= 0) this.state.trades[existing] = trade;
    else this.state.trades.unshift(trade);
    this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);
  }

  updateEquityCurve(now) {
    if (now - Number(this.state.lastEquitySampleAt || 0) < STRATEGY.equitySampleMs) return;
    this.state.equityCurve.push({
      at: now,
      equity: STRATEGY.startingCapital + this.state.account.realizedPnl,
    });
    this.state.equityCurve = this.state.equityCurve.slice(-5000);
    this.state.oppositeEquityCurve.push({
      at: now,
      equity: STRATEGY.startingCapital + this.state.opposite.account.realizedPnl,
    });
    this.state.oppositeEquityCurve = this.state.oppositeEquityCurve.slice(-5000);
    this.state.lastEquitySampleAt = now;
  }

  statusMessage(window, now) {
    if (!window) return 'Waiting for the next BTC 5-minute market.';
    if (!window.marketId) return window.marketError || 'Waiting for Polymarket to publish the current BTC market.';
    if (this.state.mainCycle.mode === 'SHADOW') {
      return `Main strategy is shadowing after ${this.state.mainCycle.shadowReason || 'its last cycle'}; waiting for the next $0.70 signal.`;
    }
    if (now < window.entryCheckAt) {
      return `Main strategy active · first signal check in ${Math.max(0, Math.ceil((window.entryCheckAt - now) / 1000))}s.`;
    }
    if (window.entryDecisionStatus === 'RESTING_ORDER_PLACED') {
      const order = this.getOrder(window.orderId);
      return order?.status === 'FILLED' || order?.status === 'PARTIALLY_FILLED'
        ? `Main ${window.selectedSide} order ${order.status.toLowerCase()} at the $0.70 limit.`
        : `Main ${window.selectedSide} buy rests at $0.70; waiting for an ask at or below $0.69.`;
    }
    if (window.entryDecisionStatus === 'MONITORING_FOR_QUALIFYING_SIDE') {
      return 'Main strategy is monitoring fresh asks for the $0.70 signal gate.';
    }
    return 'Waiting for fresh UP/DOWN books and the one-minute entry check.';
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
      this.checkEntry(window, now);
      this.fillRestingEntry(window, now);
      this.fillTakeProfits(window, now);
      await this.resolvePendingPositions(now);
      this.updateEquityCurve(now);
      this.state.updatedAt = now;
      this.state.status = 'running';
      this.state.statusMessage = this.statusMessage(window, now);
      await this.persist();
    } catch (error) {
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = error?.message || 'The paper bot encountered an update error.';
      this.log('BOT_UPDATE_ERROR', { message: this.state.statusMessage });
      await this.persist();
    } finally {
      this.busy = false;
    }
    return this.snapshot(now);
  }

  portfolioSnapshot(strategy, now, window) {
    const account = this.accountFor(strategy);
    const positions = this.state.positions.filter((position) =>
      position.strategy === strategy
      && ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
      && Number(position.remainingShares) > EPSILON);
    const realizedPnl = Number(account.realizedPnl) || 0;
    const wins = Number(account.takeProfitWins) || 0;
    const losses = Number(account.noTpLosses) || 0;
    const activePositions = positions.map((position) => {
      const quote = position.status === 'OPEN' && position.windowStart === window?.start
        ? this.freshQuote(position.side, now)
        : null;
      const bid = Number(quote?.bestBid);
      const floatingPnl = Number.isFinite(bid)
        ? bid * position.remainingShares - position.remainingCostBasis
        : null;
      return { ...position, floatingPnl, markBid: Number.isFinite(bid) ? bid : null };
    });
    return {
      account: {
        startingCapital: account.startingCapital,
        cash: account.cash,
        closedCapital: account.startingCapital + realizedPnl,
        realizedPnl,
        fees: account.totalFees,
        wins,
        losses,
        totalTrades: this.state.trades.filter((trade) => trade.strategy === strategy).length,
        openPositions: positions.length,
        floatingPnl: activePositions.reduce((sum, position) => sum + (position.floatingPnl ?? 0), 0),
        estimatedEquity: account.cash + activePositions.reduce((sum, position) => {
          if (position.status !== 'OPEN' || position.markBid == null) return sum;
          return sum + position.markBid * position.remainingShares;
        }, 0),
      },
      positions: activePositions,
      trades: this.state.trades.filter((trade) => trade.strategy === strategy).slice(0, 100),
      equityCurve: strategy === 'opposite'
        ? this.state.oppositeEquityCurve.slice(-500)
        : this.state.equityCurve.slice(-500),
    };
  }

  snapshot(now = this.now()) {
    const window = this.currentWindow;
    const getQuotes = () => Object.fromEntries(['UP', 'DOWN'].map((side) => {
      const quote = this.freshQuote(side, now);
      return [side, quote ? {
        status: quote.status,
        bestBid: quote.bestBid,
        bidSize: quote.bidSize,
        bestAsk: quote.bestAsk,
        askSize: quote.askSize,
        updatedAt: quote.updatedAt,
        ageMs: Math.max(0, now - quote.updatedAt),
      } : { status: 'STALE_OR_MISSING', bestBid: null, bestAsk: null, updatedAt: null, ageMs: null }];
    }));
    const main = this.portfolioSnapshot('main', now, window);
    const opposite = this.portfolioSnapshot('opposite', now, window);
    const mainOrder = window?.orderId ? this.getOrder(window.orderId) : null;
    const oppositeOrder = window?.oppositeOrderId ? this.getOrder(window.oppositeOrderId) : null;
    return {
      now,
      mode: STRATEGY.mode,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.persistenceError,
      strategy: {
        ...STRATEGY,
        execution: 'PAPER ONLY; no wallet signing or live order placement.',
        mainEntry: 'After 60 seconds, a fresh ask >= $0.70 selects the side; rest 200 shares at $0.70 and model fill at visible ask <= $0.69.',
        oppositeEntry: 'Only while the main strategy was shadowing at signal time; buy up to 200 opposite-side shares at visible asks with taker fees.',
        takeProfit: 'Rest a $0.99 sell and credit $1.00/share when visible bid depth reaches $0.99.',
        filters: 'Require fresh valid CLOB quotes and executable visible ask depth; no extra directional filters.',
      },
      mainCycle: { ...this.state.mainCycle },
      oppositeCycle: {
        mode: this.state.opposite.mode,
        awaitingMainShadowCycle: this.state.opposite.awaitingMainShadowCycle,
        eligible: this.state.mainCycle.mode === 'SHADOW'
          && this.state.opposite.mode === 'ACTIVE',
      },
      account: main.account,
      strategies: { main, opposite },
      currentWindow: window ? {
        ...window,
        elapsedMs: Math.max(0, now - window.start),
        secondsRemaining: Math.max(0, Math.ceil((window.end - now) / 1000)),
        order: mainOrder,
        oppositeOrder,
        quotes: getQuotes(),
      } : null,
      marketFeed: { ...this.state.marketFeed },
      positions: [...main.positions, ...opposite.positions],
      orders: this.state.orders.slice(0, 100),
      trades: this.state.trades.slice(0, 100),
      equityCurve: this.state.equityCurve.slice(-500),
      historyReset: { ...this.state.historyReset },
      persistence: {
        enabled: Boolean(this.store),
        error: this.persistenceError,
        lastSavedAt: this.state.persistence.lastSavedAt,
      },
      events: this.state.events.slice(0, 30),
    };
  }
}

module.exports = {
  BtcShadowCycleBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAMES,
  initialState,
  normalizeFeeRate,
};
