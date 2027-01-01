'use strict';

// Paper-only BTC five-minute ladder strategy. Market discovery and CLOB data
// are provided by the shared market bot; this class owns all strategy accounting.
const { BtcLimitMartingaleBot: MarketBot } = require('./btc-limit-martingale-bot');
const { feeScheduleFor, takerFeePerShare } = require('./btc-volatility-edge-strategy');

const WINDOW_MS = 300_000;
const STRATEGY_SWITCH_MS = 75_000;
const TIMED_BUY_INTERVAL_MS = 15_000;
const TIMED_BUY_SHARES = 500;
const TIMED_BUY_MAX_ASK = 0.80;
const ENTRY_CUTOFF_MS = 150_000;
const STARTING_CAPITAL = 10_000;
const SIZING_TARGET = 50;
const RUNG_STEP = 0.10;
const RUNG_PRICES = [0.40, 0.30, 0.20, 0.10];
const BASE_SHARES_PER_RUNG = SIZING_TARGET / RUNG_STEP;
const EPS = 1e-8;
const SIDES = ['UP', 'DOWN'];
const MAX_TRADES = 5000;
const MAX_WINDOWS = 1000;
const MAX_POSITIONS = 2000;

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-reversed-side-market-buys-paper-v5',
  name: 'BTC 5m · reversed-side market buys',
  mode: 'PAPER ONLY',
  entryOrderType: 'MARKET',
  signalSource: 'Polymarket CLOB UP/DOWN order books',
  windowMs: WINDOW_MS,
  startingCapital: STARTING_CAPITAL,
  strategySwitchMs: STRATEGY_SWITCH_MS,
  timedBuyIntervalMs: TIMED_BUY_INTERVAL_MS,
  timedBuyShares: TIMED_BUY_SHARES,
  timedBuyMaxAsk: TIMED_BUY_MAX_ASK,
  sizingTarget: SIZING_TARGET,
  entryRungs: RUNG_PRICES,
  rungStep: RUNG_STEP,
  baseSharesPerRung: BASE_SHARES_PER_RUNG,
  entryCutoffMs: ENTRY_CUTOFF_MS,
  entryFormula: 'During the first 1:15, an UP or DOWN signal-side ask reaching a rung immediately submits a market buy for the opposite outcome, using the existing calculated rung size. Market buys sweep currently visible asks and may fill above the displayed best ask; any unfilled remainder is cancelled immediately. At 1:15, stop watching untriggered first-phase rungs. From 1:15 through the 2:30 cutoff, every 15 seconds compare UP and DOWN best asks, select the more expensive signal side, then immediately market-buy 500 shares of the opposite outcome only when that purchase-side best ask is below $0.80. Skip ties and missing quotes.',
  exitRule: 'At 2:30 elapsed, stop submitting new entries; market-order remainders are cancelled immediately after each attempted fill. At five-minute window end, hold filled positions until the official market result. No price-based take-profit, stop-loss, recovery carry, or rearming is used.',
  entryFeeModel: 'Market buys sweep visible asks and pay the market taker fee from market metadata or the existing crypto fallback. Positions settle at $1 per winning share and $0 per losing share after official resolution.',
  paperOnly: true,
  liveOrderSubmission: false,
});

const round = (value, places = 6) => {
  const scale = 10 ** places;
  return Math.round((Number(value) + Number.EPSILON) * scale) / scale;
};

function roundSharesUp(value) {
  return Math.ceil((Number(value) - Number.EPSILON) * 100) / 100;
}

function rungKey(price) {
  return Number(price).toFixed(2);
}

function oppositeSide(side) {
  return side === 'UP' ? 'DOWN' : 'UP';
}

function newAccount() {
  return {
    startingCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    realizedPnl: 0,
    fees: 0,
    entries: 0,
    wins: 0,
    losses: 0,
    settlements: 0,
  };
}

function newRungOrders(phase = 'EARLY') {
  const rungs = () => RUNG_PRICES.map((price) => ({
    price,
    phase,
    signalSide: null,
    purchaseSide: null,
    status: 'WAITING',
    placedAt: null,
    bookAt: null,
    requestedShares: null,
    filledShares: 0,
    positionId: null,
  }));
  return { UP: rungs(), DOWN: rungs() };
}

function newWindow(start) {
  return {
    start,
    end: start + WINDOW_MS,
    marketId: null,
    marketSlug: null,
    marketTitle: null,
    status: 'WAITING_FOR_MARKET',
    closedAt: null,
    strategySwitchedAt: null,
    entriesClosedAt: null,
    realizedPnl: 0,
    orders: newRungOrders('EARLY'),
    lateBuys: [],
    lastTimedBuySlot: -1,
    nextTimedBuyAt: start + STRATEGY_SWITCH_MS,
  };
}

function createState(now, historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'running',
    statusMessage: 'Waiting for the next BTC five-minute market.',
    account: newAccount(),
    currentWindowStart: null,
    windows: [],
    positions: [],
    trades: [],
    events: [],
    marketFeed: { status: 'WAITING', lastMessageAt: null, error: null },
    historyReset,
    persistence: { enabled: false, error: null, lastSavedAt: null },
  };
}

class BtcEntryZoneBot extends MarketBot {
  constructor(options = {}) {
    super({ ...options, windowMs: WINDOW_MS, pollIntervalMs: options.pollIntervalMs || 500 });
    this.state = createState(this.now(), options.historyReset || null);
    this.dirty = true;
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
        || !Number.isFinite(Number(saved.account?.cash))) {
        throw new Error('The saved ledger does not match the resolution-only five-minute strategy; it was left untouched.');
      }
      this.state = saved;
    }
    for (const window of this.state.windows) {
      window.strategySwitchedAt ??= null;
      window.entriesClosedAt ??= null;
      window.realizedPnl = Number(window.realizedPnl) || 0;
      window.orders ||= newRungOrders('EARLY');
      window.lateBuys ||= [];
      window.lastTimedBuySlot ??= -1;
      window.nextTimedBuyAt ??= window.start + STRATEGY_SWITCH_MS;
      for (const side of SIDES) for (const order of window.orders[side] || []) order.phase ||= 'EARLY';
    }
    this.state.status = 'running';
    this.state.persistence = { ...this.state.persistence, enabled: Boolean(this.store), error: null };
    await this.persist();
    return this;
  }

  log(type, detail = {}) {
    this.dirty = true;
    return super.log(type, detail);
  }

  async persist() {
    this.dirty = false;
    try {
      await super.persist();
    } catch (error) {
      this.dirty = true;
      throw error;
    }
  }

  getOrCreateWindow(start) {
    let window = this.state.windows.find((item) => Number(item.start) === Number(start));
    if (!window) {
      window = newWindow(start);
      this.state.windows.push(window);
      this.state.windows = this.state.windows.slice(-MAX_WINDOWS);
      this.log('WINDOW_STARTED', { windowStart: start, windowEnd: window.end });
    }
    this.state.currentWindowStart = start;
    return window;
  }

  windowHasLiveMarket(window) {
    return Boolean(window?.marketId && this.market && this.market.start === window.start
      && this.streamMarketId === window.marketId);
  }

  usableQuote(side, now) {
    const quote = this.freshQuote(side, now);
    if (!quote) return null;
    if (quote.bestBid != null && quote.bestAsk != null && quote.bestBid >= quote.bestAsk) return null;
    return quote;
  }

  handleMarketMessage(event) {
    super.handleMarketMessage(event);
    if (!Array.isArray(event)) this.evaluate(this.now());
  }

  evaluate(now) {
    const window = this.currentWindow;
    if (!window || window.closedAt || now >= window.end || !this.windowHasLiveMarket(window)) return;
    this.cancelFirstPhaseOrdersAtStrategySwitch(window, now);
    if (now >= window.start + ENTRY_CUTOFF_MS) {
      if (!window.entriesClosedAt) {
        this.cancelUnfilledOrders(window, 'CANCELLED_ENTRY_CUTOFF');
        window.entriesClosedAt = window.start + ENTRY_CUTOFF_MS;
        this.log('ENTRY_CUTOFF_REACHED', {
          windowStart: window.start,
          cutoffAt: window.entriesClosedAt,
        });
      }
      return;
    }

    const latePhase = now - window.start >= STRATEGY_SWITCH_MS;
    if (latePhase) this.placeTimedExpensiveSideBuy(window, now);
    else for (const side of SIDES) this.placeTriggeredRungs(window, side, now);
  }

  cancelFirstPhaseOrdersAtStrategySwitch(window, now) {
    const switchAt = window.start + STRATEGY_SWITCH_MS;
    if (now < switchAt || window.strategySwitchedAt) return;
    let cancelledOrders = 0;
    let cancelledPartialOrders = 0;
    const cancellableStatuses = new Set(['WAITING']);
    for (const signalSide of SIDES) {
      for (const order of window.orders[signalSide] || []) {
        if (!cancellableStatuses.has(order.status)) continue;
        if (Number(order.filledShares || 0) > EPS) cancelledPartialOrders += 1;
        order.status = 'CANCELLED_STRATEGY_SWITCH';
        order.cancelledAt = switchAt;
        cancelledOrders += 1;
      }
    }
    window.strategySwitchedAt = switchAt;
    this.dirty = true;
    this.log('STRATEGY_SWITCH_REACHED', {
      windowStart: window.start,
      switchAt,
      cancelledFirstPhaseOrders: cancelledOrders,
      cancelledPartiallyFilledFirstPhaseOrders: cancelledPartialOrders,
    });
  }

  placeTriggeredRungs(window, side, now) {
    const quote = this.usableQuote(side, now);
    if (!quote || quote.bestAsk == null) return;
    const purchaseSide = oppositeSide(side);
    for (const order of window.orders[side]) {
      if (order.status !== 'WAITING' || quote.bestAsk > order.price + EPS) continue;
      order.signalSide = side;
      order.purchaseSide = purchaseSide;
      order.placedAt = now;
      order.orderType = 'MARKET';
      order.triggerPrice = order.price;
      order.referenceAsk = this.usableQuote(purchaseSide, now)?.bestAsk ?? null;
      order.positionId = `round-${window.start}-${side}-${purchaseSide}-${rungKey(order.price)}`;
      const requestedShares = this.calculateRungSize(window, purchaseSide, order.price, now);
      if (requestedShares == null) {
        order.status = 'SKIPPED_UNAVAILABLE_SIZING_DATA';
        order.completedAt = now;
        this.dirty = true;
        this.log('RUNG_MARKET_BUY_SKIPPED', {
          reason: 'UNAVAILABLE_SIZING_DATA',
          signalSide: side,
          purchaseSide,
          triggerPrice: order.price,
          windowStart: window.start,
        });
        continue;
      }
      order.requestedShares = roundSharesUp(requestedShares);
      order.status = 'SUBMITTED';
      this.log('RUNG_MARKET_BUY_SUBMITTED', {
        signalSide: side,
        purchaseSide,
        triggerPrice: order.price,
        referenceAsk: order.referenceAsk,
        requestedShares: order.requestedShares,
        windowStart: window.start,
      });
      this.executeMarketBuy(window, order, now);
    }
  }

  placeTimedExpensiveSideBuy(window, now) {
    const elapsed = now - window.start;
    if (elapsed < STRATEGY_SWITCH_MS || elapsed >= ENTRY_CUTOFF_MS) return;
    const slot = Math.floor((elapsed - STRATEGY_SWITCH_MS) / TIMED_BUY_INTERVAL_MS);
    if (slot <= Number(window.lastTimedBuySlot ?? -1)) return;

    window.lastTimedBuySlot = slot;
    window.nextTimedBuyAt = window.start + STRATEGY_SWITCH_MS + (slot + 1) * TIMED_BUY_INTERVAL_MS;
    this.dirty = true;

    const up = this.usableQuote('UP', now);
    const down = this.usableQuote('DOWN', now);
    if (!up?.bestAsk || !down?.bestAsk) {
      this.log('TIMED_BUY_SKIPPED', {
        reason: 'MISSING_FRESH_QUOTES',
        slot,
        windowStart: window.start,
      });
      return;
    }

    const upAsk = Number(up.bestAsk);
    const downAsk = Number(down.bestAsk);
    if (Math.abs(upAsk - downAsk) <= EPS) {
      this.log('TIMED_BUY_SKIPPED', {
        reason: 'NO_UNIQUE_EXPENSIVE_SIDE',
        slot,
        upAsk,
        downAsk,
        windowStart: window.start,
      });
      return;
    }

    const signalSide = upAsk > downAsk ? 'UP' : 'DOWN';
    const purchaseSide = oppositeSide(signalSide);
    const quote = purchaseSide === 'UP' ? up : down;
    const ask = Number(quote.bestAsk);
    if (ask >= TIMED_BUY_MAX_ASK) {
      this.log('TIMED_BUY_SKIPPED', {
        reason: 'OPPOSITE_PURCHASE_SIDE_AT_OR_ABOVE_CAP',
        signalSide,
        purchaseSide,
        ask,
        maxAskExclusive: TIMED_BUY_MAX_ASK,
        slot,
        windowStart: window.start,
      });
      return;
    }

    const orderId = `timed-${window.start}-${slot}-${purchaseSide}`;
    const order = {
      id: orderId,
      positionId: `round-${window.start}-${orderId}`,
      orderType: 'MARKET',
      price: round(ask, 6),
      triggerPrice: null,
      referenceAsk: round(ask, 6),
      phase: 'TIMED_OPPOSITE_EXPENSIVE',
      signalSide,
      purchaseSide,
      status: 'SUBMITTED',
      placedAt: now,
      requestedShares: TIMED_BUY_SHARES,
      filledShares: 0,
    };
    window.lateBuys.push(order);
    this.log('TIMED_OPPOSITE_SIDE_MARKET_BUY_SUBMITTED', {
      signalSide,
      purchaseSide,
      referenceAsk: order.referenceAsk,
      requestedShares: TIMED_BUY_SHARES,
      slot,
      windowStart: window.start,
    });
    this.executeMarketBuy(window, order, now);
  }

  sidePositions(window, side) {
    return this.state.positions.filter((position) =>
      position.windowStart === window.start
      && position.side === side
      && position.status === 'OPEN'
      && position.remainingShares > EPS);
  }

  sideOpenTotals(window, side) {
    const positions = this.sidePositions(window, side);
    return {
      positions,
      shares: positions.reduce((sum, position) => sum + Number(position.remainingShares || 0), 0),
      cost: positions.reduce((sum, position) => sum + Number(position.remainingCostBasis || 0), 0),
    };
  }

  visibleSellValue(side, shares, now, { minimumPrice = 0, includeFees = true } = {}) {
    const quote = this.usableQuote(side, now);
    const book = this.books[side];
    if (!quote || !book || !(shares > EPS)) return null;
    let left = shares;
    let proceeds = 0;
    let fees = 0;
    const schedule = feeScheduleFor(this.market);
    for (const level of book.bids || []) {
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      if (price + EPS < minimumPrice || !(available > EPS)) continue;
      const sold = Math.min(left, available);
      proceeds += sold * price;
      if (includeFees) fees += sold * takerFeePerShare(price, schedule);
      left -= sold;
      if (left <= EPS) break;
    }
    if (left > EPS) return null;
    return { proceeds, fees, left: 0 };
  }

  projectedNetAtAnchor(window, side, anchorPrice, now) {
    const own = this.sideOpenTotals(window, side);
    const oppositeSide = side === 'UP' ? 'DOWN' : 'UP';
    const opposite = this.sideOpenTotals(window, oppositeSide);
    let oppositeNet = 0;
    if (opposite.shares > EPS) {
      const sale = this.visibleSellValue(oppositeSide, opposite.shares, now);
      if (!sale) return null;
      oppositeNet = sale.proceeds - sale.fees - opposite.cost;
    }
    return Number(window.realizedPnl || 0)
      + own.shares * anchorPrice - own.cost
      + oppositeNet;
  }

  calculateRungSize(window, side, rungPrice, now) {
    const anchorPrice = round(rungPrice + RUNG_STEP, 2);
    if (anchorPrice >= 1) return null;
    const projected = this.projectedNetAtAnchor(window, side, anchorPrice, now);
    if (projected == null) return null;
    const needed = SIZING_TARGET - projected;
    const recoveryShares = needed > EPS ? roundSharesUp(needed / RUNG_STEP) : 0;
    return Math.max(BASE_SHARES_PER_RUNG, recoveryShares);
  }

  executeMarketBuy(window, order, now) {
    if (order.status !== 'SUBMITTED') return;
    const signalSide = order.signalSide;
    const side = order.purchaseSide;
    const quote = this.usableQuote(side, now);
    const book = this.books[side];
    const asks = (book?.asks || []).filter((level) =>
      Number(level.availableSize ?? level.size) > EPS);
    if (!quote || quote.bestAsk == null || !asks.length) {
      order.status = 'UNFILLED_NO_LIQUIDITY';
      order.completedAt = now;
      order.remainderShares = Number(order.requestedShares) || 0;
      order.remainderStatus = 'CANCELLED_IMMEDIATELY';
      this.dirty = true;
      this.log('MARKET_BUY_SKIPPED', {
        reason: 'NO_FRESH_ASK_LIQUIDITY',
        signalSide,
        purchaseSide: side,
        requestedShares: order.requestedShares,
        referenceAsk: order.referenceAsk,
        windowStart: window.start,
      });
      return;
    }

    const requestedShares = Number(order.requestedShares);
    if (!(requestedShares > EPS)) {
      order.status = 'SKIPPED_INVALID_SIZE';
      order.completedAt = now;
      this.dirty = true;
      return;
    }

    const schedule = feeScheduleFor(this.market);
    let position = this.state.positions.find((item) => item.id === order.positionId);
    let left = requestedShares;
    let grossFilledCost = 0;
    let feesPaid = 0;
    let cashLimited = false;

    for (const level of asks) {
      if (left <= EPS) break;
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      if (!(price > 0 && price < 1) || !(available > EPS)) continue;

      const feePerShare = takerFeePerShare(price, schedule);
      const spendPerShare = price + feePerShare;
      const cash = Math.max(0, Number(this.state.account.cash) || 0);
      let shares = Math.floor((Math.min(left, available, cash / spendPerShare) + EPS) * 1e6) / 1e6;
      if (!(shares > EPS)) {
        cashLimited = cash + EPS < spendPerShare;
        break;
      }

      let grossCost = round(price * shares, 6);
      let fee = round(feePerShare * shares, 6);
      while (shares > EPS && grossCost + fee > cash + EPS) {
        shares = Math.floor((shares - 1e-6 + EPS) * 1e6) / 1e6;
        grossCost = round(price * shares, 6);
        fee = round(feePerShare * shares, 6);
      }
      if (!(shares > EPS)) break;

      if (!position) {
        position = {
          id: order.positionId,
          windowStart: window.start,
          windowEnd: window.end,
          marketId: window.marketId,
          marketSlug: window.marketSlug,
          side,
          signalSide,
          rungPrice: order.triggerPrice == null ? null : order.triggerPrice,
          entryReferenceAsk: order.referenceAsk,
          status: 'OPEN',
          shares: 0,
          remainingShares: 0,
          totalEntryCost: 0,
          remainingCostBasis: 0,
          entryFees: 0,
          soldCostBasis: 0,
          proceeds: 0,
          exitFees: 0,
          realizedPnl: 0,
          entryFills: [],
          exitFills: [],
          openedAt: now,
          updatedAt: now,
        };
        this.state.positions.unshift(position);
        this.state.account.entries += 1;
      }

      level.availableSize = Math.max(0, available - shares);
      level.size = Math.max(0, Number(level.size) - shares);
      const fill = {
        price,
        shares: round(shares),
        at: now,
        fee,
        orderType: 'MARKET',
      };
      position.entryFills.push(fill);
      position.shares = round(position.shares + fill.shares);
      position.remainingShares = round(position.remainingShares + fill.shares);
      position.totalEntryCost = round(position.totalEntryCost + grossCost, 6);
      position.remainingCostBasis = round(position.remainingCostBasis + grossCost + fee, 6);
      position.entryFees = round(Number(position.entryFees || 0) + fee, 6);
      position.updatedAt = now;
      this.state.account.cash = round(Math.max(0, cash - grossCost - fee), 6);
      this.state.account.fees = round(Number(this.state.account.fees || 0) + fee, 6);
      order.filledShares = round(Number(order.filledShares || 0) + fill.shares);
      left = Math.max(0, round(left - fill.shares));
      grossFilledCost += grossCost;
      feesPaid += fee;
    }

    order.fillCost = round(grossFilledCost, 6);
    order.totalFees = round(feesPaid, 6);
    order.averageFillPrice = order.filledShares > EPS
      ? round(grossFilledCost / order.filledShares, 6) : null;
    order.remainderShares = Math.max(0, round(requestedShares - Number(order.filledShares || 0)));
    order.completedAt = now;
    if (order.filledShares + EPS >= requestedShares) {
      order.status = 'FILLED';
    } else if (order.filledShares > EPS) {
      order.status = 'PARTIALLY_FILLED_MARKET';
      order.remainderStatus = 'CANCELLED_IMMEDIATELY';
      order.remainderReason = cashLimited ? 'INSUFFICIENT_CASH' : 'INSUFFICIENT_VISIBLE_DEPTH';
    } else if (Number(this.state.account.cash) <= EPS) {
      order.status = 'SKIPPED_INSUFFICIENT_CASH';
      order.remainderStatus = 'CANCELLED_IMMEDIATELY';
    } else if (cashLimited) {
      order.status = 'SKIPPED_INSUFFICIENT_CASH';
      order.remainderStatus = 'CANCELLED_IMMEDIATELY';
    } else {
      order.status = 'UNFILLED_NO_LIQUIDITY';
      order.remainderStatus = 'CANCELLED_IMMEDIATELY';
    }

    if (order.filledShares > EPS) this.refreshQuoteAfterDepth(side, now);
    this.dirty = true;
    this.log('MARKET_BUY_EXECUTED', {
      signalSide,
      purchaseSide: side,
      orderType: 'MARKET',
      triggerPrice: order.triggerPrice,
      referenceAsk: order.referenceAsk,
      requestedShares,
      filledShares: order.filledShares,
      averageFillPrice: order.averageFillPrice,
      fillCost: order.fillCost,
      fees: order.totalFees,
      status: order.status,
      windowStart: window.start,
    });
  }

  refreshQuoteAfterDepth(side, now) {
    const book = this.books[side];
    const quote = this.quotes[side];
    if (!book || !quote) return;
    book.asks = book.asks.filter((level) => Number(level.availableSize ?? level.size) > EPS);
    book.bids = book.bids.filter((level) => Number(level.availableSize ?? level.size) > EPS);
    quote.bestAsk = book.asks[0]?.price ?? null;
    quote.askSize = book.asks[0]?.availableSize ?? 0;
    quote.bestBid = book.bids[0]?.price ?? null;
    quote.bidSize = book.bids[0]?.availableSize ?? 0;
    quote.updatedAt = now;
  }

  closePosition(position, reason, now, winner = null) {
    if (!['OPEN', 'PENDING_RESOLUTION'].includes(position.status) || position.remainingShares > EPS) return;
    position.status = 'CLOSED';
    position.closedAt = now;
    position.remainingShares = 0;
    position.remainingCostBasis = 0;
    const pnl = round(position.realizedPnl, 6);
    if (pnl > EPS) this.state.account.wins += 1;
    else if (pnl < -EPS) this.state.account.losses += 1;
    this.state.trades.unshift({
      id: position.id,
      side: position.side,
      signalSide: position.signalSide || position.side,
      rungPrice: position.rungPrice,
      entryReferenceAsk: position.entryReferenceAsk ?? null,
      windowStart: position.windowStart,
      shares: position.shares,
      entryPrice: position.totalEntryCost / Math.max(EPS, position.shares),
      exitPrice: position.proceeds / Math.max(EPS, position.shares - position.remainingShares),
      reason,
      winner,
      fees: round(Number(position.entryFees || 0) + Number(position.exitFees || 0), 6),
      pnl,
      openedAt: position.openedAt,
      closedAt: now,
    });
    this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);
    this.log('POSITION_CLOSED', {
      side: position.side,
      rungPrice: position.rungPrice,
      reason,
      pnl,
      windowStart: position.windowStart,
    });
  }

  cancelUnfilledOrders(window, reason) {
    for (const side of SIDES) {
      for (const order of [
        ...window.orders[side],
        ...window.lateBuys.filter((entry) => entry.purchaseSide === side),
      ]) {
        if (order.status === 'WAITING') {
          order.status = reason;
          order.cancelledAt = this.now();
        }
      }
    }
  }

  async closeExpiredWindow(window, now) {
    if (window.closedAt || now < window.end) return;
    this.cancelUnfilledOrders(window, 'CANCELLED_WINDOW_END');
    for (const position of this.state.positions) {
      if (position.windowStart === window.start && position.status === 'OPEN') {
        position.status = 'PENDING_RESOLUTION';
      }
    }
    window.closedAt = now;
    window.status = this.state.positions.some((item) =>
      item.windowStart === window.start && item.status === 'PENDING_RESOLUTION')
      ? 'PENDING_RESOLUTION' : 'CLOSED';
    this.log('WINDOW_CLOSED', {
      windowStart: window.start,
      status: window.status,
      openPositionsHeld: this.state.positions.filter((item) =>
        item.windowStart === window.start && item.status === 'PENDING_RESOLUTION').length,
    });
    this.dirty = true;
  }

  async finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (!window.closedAt && now >= window.end) await this.closeExpiredWindow(window, now);
    }
  }

  async resolvePendingPositions(now) {
    const pending = this.state.positions.filter((position) =>
      position.status === 'PENDING_RESOLUTION'
      && position.marketId
      && !this.resolutionInFlight.has(position.marketId)
      && now - (this.resolutionAttempts.get(position.marketId) || 0) >= 5000);
    const marketIds = [...new Set(pending.map((position) => position.marketId))];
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
      } catch (error) {
        this.state.marketFeed.error = error?.message || 'Could not read official market resolution.';
      } finally {
        this.resolutionInFlight.delete(marketId);
      }
    }));
  }

  finalizePositionResolution(position, winner, now) {
    const payout = position.side === winner ? position.remainingShares : 0;
    const pnl = payout - position.remainingCostBasis;
    this.state.account.cash = round(this.state.account.cash + payout, 6);
    this.state.account.realizedPnl = round(this.state.account.realizedPnl + pnl, 6);
    this.state.account.settlements += 1;
    position.proceeds = round(position.proceeds + payout, 6);
    position.realizedPnl = round(position.realizedPnl + pnl, 6);
    position.remainingShares = 0;
    position.remainingCostBasis = 0;
    position.resolutionWinner = winner;
    position.settledAt = now;
    const window = this.state.windows.find((item) => item.start === position.windowStart);
    if (window) {
      window.realizedPnl = round(window.realizedPnl + pnl, 6);
      if (!this.state.positions.some((item) =>
        item.windowStart === window.start && item.status === 'PENDING_RESOLUTION' && item.id !== position.id)) {
        window.status = 'CLOSED';
      }
    }
    this.closePosition(position, winner === position.side ? 'SETTLEMENT_WIN' : 'SETTLEMENT_LOSS', now, winner);
    this.dirty = true;
  }

  async tick(now = this.now()) {
    if (this.busy) return this.snapshot(now);
    this.busy = true;
    try {
      await this.finishExpiredWindows(now);
      const start = Math.floor(now / WINDOW_MS) * WINDOW_MS;
      const window = this.getOrCreateWindow(start);
      await this.discoverMarket(window, now);
      await this.refreshBooks(now);
      this.evaluate(this.now());
      await this.resolvePendingPositions(now);
      this.state.updatedAt = now;
      this.state.status = 'running';
      this.state.statusMessage = this.statusMessage(window, now);
      if (this.dirty || now - Number(this.state.persistence.lastSavedAt || 0) >= 10_000) {
        await this.persist();
      }
    } catch (error) {
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = error?.message || 'The paper bot encountered an update error.';
      this.log('BOT_UPDATE_ERROR', { message: this.state.statusMessage });
      await this.persist().catch(() => {});
    } finally {
      this.busy = false;
    }
    return this.snapshot(now);
  }

  statusMessage(window, now) {
    if (!window) return 'Waiting for a BTC five-minute market.';
    if (!this.windowHasLiveMarket(window)) {
      return window.marketError || 'Waiting for the current BTC five-minute market.';
    }
    const open = this.state.positions.filter((item) =>
      item.windowStart === window.start && item.status === 'OPEN');
    const strategyPhase = now - window.start < STRATEGY_SWITCH_MS
      ? 'immediate market buys on opposite-side rung signals until 1:15'
      : '500-share immediate market buys opposite the expensive side every 15 seconds';
    if (window.status === 'PENDING_RESOLUTION') {
      return 'Window ended; filled positions are held for official resolution.';
    }
    if (window.closedAt) return 'Market resolved; positions are settled.';
    const entriesClosed = now >= window.start + ENTRY_CUTOFF_MS || window.entriesClosedAt;
    if (open.length) {
      const mark = this.currentWindowMark(window, now);
      return `${open.length} open ladder positions · marked P&L ${mark == null ? 'unpriced' : `$${mark.toFixed(2)}`} · ${entriesClosed ? 'entries closed; hold to resolution.' : `${strategyPhase}; entries close at 2:30.`}`;
    }
    if (entriesClosed) return 'The 2:30 entry cutoff passed; any filled positions will be held to resolution.';
    return now - window.start < STRATEGY_SWITCH_MS
      ? `Watching UP/DOWN rungs; a trigger executes an immediate opposite-side market buy. ${strategyPhase}; entries stop at 2:30.`
      : `Waiting for the next 15-second check. ${strategyPhase}; entries stop at 2:30.`;
  }

  currentWindowMark(window, now) {
    let net = Number(window.realizedPnl) || 0;
    for (const side of SIDES) {
      const totals = this.sideOpenTotals(window, side);
      if (totals.shares <= EPS) continue;
      const quote = this.usableQuote(side, now);
      if (!quote || quote.bestBid == null) return null;
      net += totals.shares * quote.bestBid - totals.cost;
    }
    return round(net, 2);
  }

  snapshot(now = this.now()) {
    const window = this.currentWindow;
    const quotes = Object.fromEntries(SIDES.map((side) => {
      const quote = this.windowHasLiveMarket(window) ? this.freshQuote(side, now) : null;
      return [side, { bestBid: quote?.bestBid ?? null, bestAsk: quote?.bestAsk ?? null }];
    }));
    const account = this.state.account;
    let floatingPnl = 0;
    let openValue = 0;
    let unpricedPositions = 0;
    const positions = this.state.positions
      .filter((item) => item.status !== 'CLOSED')
      .map((position) => {
        const bid = position.windowStart === window?.start && position.status === 'OPEN'
          ? quotes[position.side].bestBid : null;
        const mark = bid == null ? null : round(position.remainingShares * bid - position.remainingCostBasis, 2);
        if (mark == null) {
          unpricedPositions += 1;
        } else {
          floatingPnl += mark;
          openValue += position.remainingCostBasis + mark;
        }
        return { ...position, markBid: bid, floatingPnl: mark };
      });
    const earlyOrders = window
      ? SIDES.flatMap((signalSide) => window.orders[signalSide].map((order) => ({
        ...order,
        phase: 'EARLY',
        signalSide: order.signalSide || signalSide,
        purchaseSide: order.purchaseSide || signalSide,
      })))
      : [];
    const orders = window ? Object.fromEntries(SIDES.map((side) => [
      side,
      [
        ...earlyOrders.filter((order) => order.purchaseSide === side),
        ...window.lateBuys
          .filter((order) => order.purchaseSide === side)
          .map((order) => ({ ...order, phase: 'TIMED_OPPOSITE_EXPENSIVE' })),
      ],
    ])) : { UP: [], DOWN: [] };
    return {
      now,
      mode: STRATEGY.mode,
      liveOrderSubmission: false,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.persistenceError || null,
      strategy: STRATEGY,
      priceSource: 'POLYMARKET_CLOB',
      marketFeed: { ...this.state.marketFeed },
      currentWindow: window ? {
        start: window.start,
        end: window.end,
        marketTitle: window.marketTitle,
        secondsElapsed: Math.max(0, Math.floor((now - window.start) / 1000)),
        secondsRemaining: Math.max(0, Math.ceil((window.end - now) / 1000)),
        status: window.status,
        entryCutoffAt: window.start + ENTRY_CUTOFF_MS,
        strategySwitchAt: window.start + STRATEGY_SWITCH_MS,
        nextTimedBuyAt: window.nextTimedBuyAt,
        entriesAllowed: now < window.start + ENTRY_CUTOFF_MS && !window.closedAt,
        entriesClosedAt: window.entriesClosedAt,
        realizedPnl: round(window.realizedPnl, 2),
        combinedPnl: this.windowHasLiveMarket(window) ? this.currentWindowMark(window, now) : null,
        quotes,
        orders,
      } : null,
      account: {
        ...account,
        floatingPnl: round(floatingPnl, 2),
        unpricedPositions,
        equity: unpricedPositions ? null : round(account.cash + openValue, 2),
        closedTrades: this.state.trades.length,
        winRate: account.wins + account.losses
          ? round(account.wins / (account.wins + account.losses) * 100, 1) : null,
      },
      positions,
      trades: this.state.trades.slice(0, 50),
      historyReset: this.state.historyReset,
      persistence: { ...this.state.persistence },
      events: this.state.events.slice(0, 30),
    };
  }
}

BtcEntryZoneBot.STRATEGY = STRATEGY;

module.exports = BtcEntryZoneBot;
