'use strict';

const { BtcLimitMartingaleBot: MarketBot } = require('./btc-limit-martingale-bot');

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-independent-30-60-maker-v2',
  name: 'Independent UP/DOWN $0.30 resting buys with $0.60 take-profit',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  sharesPerOrder: 100,
  windowMs: 5 * 60_000,
  entryLimit: 0.30,
  entryFillConfirmAsk: 0.29,
  takeProfitLimit: 0.60,
  takeProfitFillConfirmAsk: 0.61,
  quoteMaxAgeMs: 10_000,
  pollingMs: 1000,
  bookRefreshMs: 5000,
  resolutionPollMs: 5000,
  equitySampleMs: 30_000,
});

const EPSILON = 1e-8;
const MAX_ROWS = 5000;
const HISTORY_RESET_REQUEST_ID = 'anyclaw-fixed-limit-fill-reset-20261217-v3';
const PAPER_LEDGER_FILENAME = 'btc-5m-independent-up-down-maker-tp-v2.json';
const PREVIOUS_PAPER_LEDGER_FILENAMES = [
  'btc-5m-independent-up-down-maker-tp-v1.json',
  'btc-shadow-cycle-dual-paper-v1.json',
  'btc-5m-flat-200-paper-v1.json',
  'btc-5m-limit-martingale-paper-v2.json',
  'top-movers-paper-v5.json',
];

function round(value, digits = 8) {
  const factor = 10 ** digits;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
}

function createAccount() {
  return {
    startingCapital: STRATEGY.startingCapital,
    cash: STRATEGY.startingCapital,
    realizedPnl: 0,
    totalEntryCost: 0,
    totalFees: 0,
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
    currentWindowStart: null,
    windows: [],
    positions: [],
    orders: [],
    trades: [],
    events: [],
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital }],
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

class BtcIndependentRestingTpBot extends MarketBot {
  constructor(options = {}) {
    super(options);
    this.state = initialState(this.now(), options.historyReset || null);
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id) {
        throw new Error('The saved ledger does not match the active independent UP/DOWN strategy.');
      }
      this.state = saved;
    }
    this.state.status = 'running';
    this.state.persistence.enabled = Boolean(this.store);
    this.state.persistence.error = null;
    await this.persist();
    return this;
  }

  get currentWindow() {
    const start = Number(this.state.currentWindowStart);
    return this.state.windows.find((window) => Number(window.start) === start) || null;
  }

  log(type, detail = {}) {
    const event = { at: this.now(), type, ...detail };
    this.state.events.unshift(event);
    this.state.events.length = Math.min(this.state.events.length, 120);
    console.log(`[btc-paper] ${JSON.stringify(event)}`);
    return event;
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
        entryOrdersPlaced: false,
        activeBuyOrderIds: { UP: null, DOWN: null },
        positionIds: [],
        rearmCounts: { UP: 0, DOWN: 0 },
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

  windowHasLiveMarket(window) {
    if (!window?.marketId || !this.market) return false;
    const marketId = String(this.market.id || this.market.conditionId || this.market.slug || '');
    return marketId === String(window.marketId)
      && Number(this.market.start) === Number(window.start)
      && String(this.streamMarketId || '') === String(window.marketId);
  }

  placeEntryOrder(window, side, now, rearm = false) {
    if (!window || window.closedAt || now >= window.end) return null;
    const activeId = window.activeBuyOrderIds?.[side];
    const activeOrder = activeId && this.getOrder(activeId);
    if (activeOrder && ['RESTING', 'PARTIALLY_FILLED'].includes(activeOrder.status)) {
      return activeOrder;
    }

    const cycle = rearm ? Number(window.rearmCounts[side] || 0) + 1 : 0;
    if (rearm) window.rearmCounts[side] = cycle;
    const order = {
      id: `btc-buy-${window.start}-${side}-${cycle}`,
      strategy: side,
      type: 'RESTING_LIMIT_BUY',
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side,
      status: 'RESTING',
      limitPrice: STRATEGY.entryLimit,
      fillConfirmAsk: STRATEGY.entryFillConfirmAsk,
      requestedShares: STRATEGY.sharesPerOrder,
      filledShares: 0,
      remainingShares: STRATEGY.sharesPerOrder,
      fills: [],
      createdAt: now,
      rearmCount: cycle,
    };
    this.state.orders.unshift(order);
    this.state.orders.length = Math.min(this.state.orders.length, MAX_ROWS);
    window.activeBuyOrderIds[side] = order.id;
    if (rearm) {
      this.log('BUY_REARMED_AFTER_TP', {
        windowStart: window.start,
        side,
        orderId: order.id,
        rearmCount: cycle,
      });
    } else {
      this.log('RESTING_BUY_PLACED', {
        windowStart: window.start,
        side,
        orderId: order.id,
        limitPrice: order.limitPrice,
        shares: order.requestedShares,
      });
    }
    return order;
  }

  placeWindowEntryOrders(window, now) {
    if (!window?.marketId || window.entryOrdersPlaced || window.closedAt) return;
    for (const side of ['UP', 'DOWN']) this.placeEntryOrder(window, side, now);
    window.entryOrdersPlaced = true;
    window.status = 'ORDERS_RESTING';
    window.reason = 'Independent 100-share UP and DOWN buy limits are resting at $0.30.';
  }

  getOrder(orderId) {
    return this.state.orders.find((order) => order.id === orderId) || null;
  }

  createPosition(order, window, now) {
    const id = `btc-position-${order.id}`;
    const position = {
      id,
      strategy: order.side,
      orderId: order.id,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side: order.side,
      status: 'OPEN',
      shares: 0,
      remainingShares: 0,
      totalEntryCost: 0,
      remainingCostBasis: 0,
      averageEntryPrice: null,
      entryFees: 0,
      takeProfitOrderId: `btc-tp-${order.id}`,
      takeProfitLimit: STRATEGY.takeProfitLimit,
      takeProfitFillConfirmAsk: STRATEGY.takeProfitFillConfirmAsk,
      takeProfitOrderStatus: 'RESTING',
      takeProfitHit: false,
      takeProfitShares: 0,
      takeProfitProceeds: 0,
      settlementProceeds: 0,
      realizedPnl: 0,
      openedAt: now,
      updatedAt: now,
      entryFills: [],
      exitFills: [],
      markBid: this.freshQuote(order.side, now)?.bestBid ?? null,
      markUpdatedAt: now,
      resolutionWinner: null,
    };
    const takeProfitOrder = {
      id: position.takeProfitOrderId,
      strategy: order.side,
      type: 'RESTING_LIMIT_SELL',
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side: order.side,
      status: 'RESTING',
      limitPrice: STRATEGY.takeProfitLimit,
      fillConfirmAsk: STRATEGY.takeProfitFillConfirmAsk,
      requestedShares: 0,
      filledShares: 0,
      remainingShares: 0,
      fills: [],
      createdAt: now,
      positionId: id,
    };
    this.state.positions.unshift(position);
    this.state.positions.length = Math.min(this.state.positions.length, MAX_ROWS);
    this.state.orders.unshift(takeProfitOrder);
    this.state.orders.length = Math.min(this.state.orders.length, MAX_ROWS);
    window.positionIds.push(position.id);
    return position;
  }

  fillRestingEntries(window, now) {
    if (!window || now >= window.end || !this.windowHasLiveMarket(window)) return;
    for (const side of ['UP', 'DOWN']) {
      const order = this.getOrder(window.activeBuyOrderIds?.[side]);
      if (!order || !['RESTING', 'PARTIALLY_FILLED'].includes(order.status)) continue;
      const quote = this.freshQuote(side, now);
      const book = this.books[side];
      if (!quote || Number(quote.bestAsk) > STRATEGY.entryFillConfirmAsk + EPSILON || !book) continue;
      const eligible = book.asks.filter((level) =>
        Number(level.price) > 0
        && Number(level.price) <= STRATEGY.entryFillConfirmAsk + EPSILON
        && Number(level.availableSize ?? level.size) > EPSILON);
      let remaining = Math.min(
        Number(order.remainingShares) || 0,
        eligible.reduce((sum, level) => sum + Number(level.availableSize ?? level.size), 0),
      );
      const fills = [];
      let cost = 0;
      for (const level of eligible) {
        if (remaining <= EPSILON) break;
        const available = Number(level.availableSize ?? level.size);
        const shares = Math.min(remaining, available, this.state.account.cash / Number(order.limitPrice));
        if (!(shares > EPSILON)) continue;
        const fillCost = shares * Number(order.limitPrice);
        fills.push({
          price: Number(order.limitPrice),
          limitPrice: Number(order.limitPrice),
          shares: round(shares),
          value: round(fillCost),
          at: now,
          confirmationAsk: Number(level.price),
        });
        cost += fillCost;
        level.availableSize = Math.max(0, available - shares);
        level.size = Math.max(0, Number(level.size) - shares);
        remaining -= shares;
        this.state.account.cash = round(this.state.account.cash - fillCost);
        this.state.account.totalEntryCost = round(this.state.account.totalEntryCost + fillCost);
      }
      const filled = fills.reduce((sum, fill) => sum + fill.shares, 0);
      if (!(filled > EPSILON)) continue;

      let position = this.state.positions.find((item) => item.orderId === order.id);
      if (!position) position = this.createPosition(order, window, now);
      position.shares = round(position.shares + filled);
      position.remainingShares = round(position.remainingShares + filled);
      position.totalEntryCost = round(position.totalEntryCost + cost);
      position.remainingCostBasis = round(position.remainingCostBasis + cost);
      position.averageEntryPrice = position.totalEntryCost / position.shares;
      position.entryFills.push(...fills);
      position.markBid = quote.bestBid ?? null;
      position.markUpdatedAt = quote.updatedAt;
      position.updatedAt = now;

      order.fills.push(...fills);
      order.filledShares = round(order.filledShares + filled);
      order.remainingShares = round(Math.max(0, order.requestedShares - order.filledShares));
      order.lastFillAt = now;
      order.status = order.remainingShares <= EPSILON ? 'FILLED' : 'PARTIALLY_FILLED';
      const tpOrder = this.getOrder(position.takeProfitOrderId);
      tpOrder.requestedShares = position.remainingShares;
      tpOrder.remainingShares = position.remainingShares;
      tpOrder.status = 'RESTING';

      this.recomputeQuote(side, now);
      this.log('RESTING_BUY_FILLED', {
        windowStart: window.start,
        side,
        orderId: order.id,
        positionId: position.id,
        shares: round(filled),
        averageFillPrice: Number(order.limitPrice),
        limitPrice: order.limitPrice,
        confirmationAsk: quote.bestAsk,
        fees: 0,
        status: order.status,
      });
    }
  }

  fillTakeProfits(window, now) {
    if (!window || !this.windowHasLiveMarket(window)) return;
    const positions = this.state.positions.filter((position) =>
      position.windowStart === window.start
      && position.status === 'OPEN'
      && Number(position.remainingShares) > EPSILON);
    for (const position of positions) {
      const quote = this.freshQuote(position.side, now);
      const order = this.getOrder(position.takeProfitOrderId);
      if (!quote || !order || !['RESTING', 'PARTIALLY_FILLED'].includes(order.status)
        || Number(quote.bestAsk) + EPSILON < STRATEGY.takeProfitFillConfirmAsk) continue;

      const shares = Number(position.remainingShares);
      const costBasis = Number(position.remainingCostBasis);
      const proceeds = shares * STRATEGY.takeProfitLimit;
      const realized = proceeds - costBasis;
      const fill = {
        price: STRATEGY.takeProfitLimit,
        limitPrice: STRATEGY.takeProfitLimit,
        shares: round(shares),
        value: round(proceeds),
        at: now,
        confirmationAsk: Number(quote.bestAsk),
        fees: 0,
      };
      position.takeProfitHit = true;
      position.takeProfitShares = round(position.takeProfitShares + shares);
      position.takeProfitProceeds = round(position.takeProfitProceeds + proceeds);
      position.remainingShares = 0;
      position.remainingCostBasis = 0;
      position.realizedPnl = round(position.realizedPnl + realized);
      position.exitFills.push(fill);
      position.updatedAt = now;
      position.markBid = quote.bestBid ?? null;
      position.markUpdatedAt = quote.updatedAt;
      position.status = 'TAKE_PROFIT';
      position.finishedAt = now;
      this.state.account.cash = round(this.state.account.cash + proceeds);
      this.state.account.realizedPnl = round(this.state.account.realizedPnl + realized);

      order.status = 'FILLED';
      order.filledShares = round(order.filledShares + shares);
      order.remainingShares = 0;
      order.lastFillAt = now;
      order.fills.push(fill);

      const buyOrder = this.getOrder(position.orderId);
      if (buyOrder && ['RESTING', 'PARTIALLY_FILLED'].includes(buyOrder.status)) {
        buyOrder.status = 'CANCELLED_AFTER_TP';
        buyOrder.remainingShares = 0;
        buyOrder.cancelledAt = now;
      }
      this.finishPosition(position, 'TAKE_PROFIT', now);
      this.log('TAKE_PROFIT_FILLED', {
        windowStart: window.start,
        side: position.side,
        positionId: position.id,
        orderId: order.id,
        shares: round(shares),
        fillPrice: STRATEGY.takeProfitLimit,
        limitPrice: STRATEGY.takeProfitLimit,
        confirmationAsk: quote.bestAsk,
        realizedPnl: round(realized),
        fees: 0,
      });
      this.placeEntryOrder(window, position.side, now, true);
    }
  }

  finishPosition(position, outcome, now) {
    if (position.tradeRecorded) return;
    position.tradeRecorded = true;
    const trade = {
      id: `btc-trade-${position.id}`,
      positionId: position.id,
      orderId: position.orderId,
      takeProfitOrderId: position.takeProfitOrderId,
      windowStart: position.windowStart,
      windowEnd: position.windowEnd,
      marketId: position.marketId,
      marketSlug: position.marketSlug,
      side: position.side,
      outcome,
      entryShares: position.shares,
      entryCost: position.totalEntryCost,
      averageEntryPrice: position.shares > EPSILON
        ? position.totalEntryCost / position.shares : null,
      takeProfitShares: position.takeProfitShares,
      takeProfitProceeds: position.takeProfitProceeds,
      settlementProceeds: position.settlementProceeds,
      realizedPnl: position.realizedPnl,
      takeProfitHit: position.takeProfitHit,
      resolutionWinner: position.resolutionWinner,
      openedAt: position.openedAt,
      closedAt: now,
    };
    this.state.trades.unshift(trade);
    this.state.trades.length = Math.min(this.state.trades.length, MAX_ROWS);
  }

  async finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (window.closedAt || now < window.end) continue;
      for (const order of this.state.orders.filter((item) =>
        item.windowStart === window.start
        && ['RESTING', 'PARTIALLY_FILLED'].includes(item.status))) {
        order.status = 'CANCELLED_WINDOW_END';
        order.remainingShares = 0;
        order.cancelledAt = now;
        this.log('RESTING_ORDER_CANCELLED_WINDOW_END', {
          orderId: order.id,
          side: order.side,
          filledShares: order.filledShares,
          windowStart: window.start,
        });
      }
      for (const position of this.state.positions.filter((item) =>
        item.windowStart === window.start && item.status === 'OPEN'
        && Number(item.remainingShares) > EPSILON)) {
        position.status = 'PENDING_RESOLUTION';
        position.pendingResolutionSince = now;
        position.markBid = null;
        position.markUpdatedAt = null;
        const takeProfitOrder = this.getOrder(position.takeProfitOrderId);
        if (takeProfitOrder && ['RESTING', 'PARTIALLY_FILLED'].includes(takeProfitOrder.status)) {
          takeProfitOrder.status = 'CANCELLED_WINDOW_END';
          takeProfitOrder.remainingShares = 0;
          takeProfitOrder.cancelledAt = now;
        }
        this.log('POSITION_WAITING_FOR_RESOLUTION', {
          positionId: position.id,
          side: position.side,
          shares: position.remainingShares,
        });
      }
      window.closedAt = now;
      window.status = 'WINDOW_ENDED';
    }
  }

  finalizePositionResolution(position, winner, now) {
    const won = position.side === winner;
    const shares = Number(position.remainingShares) || 0;
    const basis = Number(position.remainingCostBasis) || 0;
    const payout = won ? shares : 0;
    const realized = payout - basis;
    position.settlementProceeds = round(position.settlementProceeds + payout);
    position.realizedPnl = round(position.realizedPnl + realized);
    position.remainingShares = 0;
    position.remainingCostBasis = 0;
    position.resolutionWinner = winner;
    position.settledAt = now;
    position.updatedAt = now;
    position.status = won ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
    this.state.account.cash = round(this.state.account.cash + payout);
    this.state.account.realizedPnl = round(this.state.account.realizedPnl + realized);
    const window = this.state.windows.find((item) => item.start === position.windowStart);
    if (window) window.winner = winner;
    this.finishPosition(position, position.status, now);
    this.log(won ? 'POSITION_RESOLVED_WIN' : 'POSITION_RESOLVED_LOSS', {
      positionId: position.id,
      side: position.side,
      winner,
      shares,
      payout,
      realizedPnl: realized,
    });
  }

  updateEquityCurve(now) {
    if (now - Number(this.state.lastEquitySampleAt || 0) < STRATEGY.equitySampleMs) return;
    let markedValue = 0;
    let allMarked = true;
    for (const position of this.state.positions.filter((item) =>
      item.status === 'OPEN' && item.remainingShares > EPSILON)) {
      const quote = position.windowStart === this.currentWindow?.start
        ? this.freshQuote(position.side, now) : null;
      if (!quote || !Number.isFinite(Number(quote.bestBid))) allMarked = false;
      else markedValue += Number(quote.bestBid) * position.remainingShares;
    }
    if (allMarked) {
      this.state.equityCurve.push({
        at: now,
        equity: round(this.state.account.cash + markedValue),
      });
      this.state.equityCurve = this.state.equityCurve.slice(-5000);
      this.state.lastEquitySampleAt = now;
    }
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
      if (this.windowHasLiveMarket(window)) this.placeWindowEntryOrders(window, now);
      this.fillRestingEntries(window, now);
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

  statusMessage(window, now) {
    if (!window) return 'Waiting for the next BTC 5-minute market.';
    if (!window.marketId) return window.marketError || 'Waiting for Polymarket to publish the current BTC market.';
    const activeOrders = this.state.orders.filter((order) =>
      order.windowStart === window.start && ['RESTING', 'PARTIALLY_FILLED'].includes(order.status));
    const openPositions = this.state.positions.filter((position) =>
      position.windowStart === window.start && position.status === 'OPEN');
    return `${activeOrders.length} resting order${activeOrders.length === 1 ? '' : 's'}; ${openPositions.length} open position${openPositions.length === 1 ? '' : 's'}. UP and DOWN operate independently.`;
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
      const mark = Number.isFinite(bid) ? bid : null;
      const marketValue = mark === null ? null : mark * position.remainingShares;
      const pnl = marketValue === null ? null : marketValue - position.remainingCostBasis;
      if (pnl === null) unmarkedPositions += 1;
      else {
        floatingPnl += pnl;
        markedValue += marketValue;
      }
      return {
        ...position,
        floatingPnl: pnl,
        markBid: mark,
      };
    });
    const account = this.state.account;
    const totalPnl = account.realizedPnl + (unmarkedPositions === 0 ? floatingPnl : 0);
    const quotes = Object.fromEntries(['UP', 'DOWN'].map((side) => {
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
    const stats = {
      wins: this.state.trades.filter((trade) => Number(trade.realizedPnl) > EPSILON).length,
      losses: this.state.trades.filter((trade) => Number(trade.realizedPnl) < -EPSILON).length,
    };
    const currentOrders = this.state.orders.filter((order) =>
      order.windowStart === window?.start
      && ['RESTING', 'PARTIALLY_FILLED'].includes(order.status));
    return {
      now,
      mode: STRATEGY.mode,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.persistenceError,
      strategy: {
        ...STRATEGY,
        execution: 'Paper-only resting limit simulation; no wallet signing or real order placement.',
        entryRule: 'Place independent 100-share UP and DOWN buy limits at $0.30 when the market opens. An ask at $0.29 or below confirms a fill, which is always recorded at exactly $0.30.',
        takeProfitRule: 'After a buy fill, place a resting sell at $0.60. An ask at $0.61 or above confirms the sale, which is always recorded at exactly $0.60 per share, then rearm that side.',
        fees: 'No taker fees or maker rebates are included in this paper simulation.',
        settlement: 'Cancel unfilled orders at window end; any unsold shares remain open until official resolution.',
      },
      account: {
        startingCapital: account.startingCapital,
        cash: account.cash,
        closedCapital: account.startingCapital + account.realizedPnl,
        realizedPnl: account.realizedPnl,
        floatingPnl: unmarkedPositions === 0 ? floatingPnl : null,
        estimatedEquity: unmarkedPositions === 0 ? account.cash + markedValue : null,
        totalPnl: unmarkedPositions === 0 ? totalPnl : null,
        openPositions: activePositions.length,
        totalTrades: this.state.trades.length,
        wins: stats.wins,
        losses: stats.losses,
        fees: account.totalFees,
        unmarkedPositions,
      },
      currentWindow: window ? {
        ...window,
        elapsedMs: Math.max(0, now - window.start),
        secondsRemaining: Math.max(0, Math.ceil((window.end - now) / 1000)),
        quotes,
        orders: currentOrders,
      } : null,
      marketFeed: { ...this.state.marketFeed },
      positions,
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
  BtcIndependentRestingTpBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAMES,
  initialState,
};
