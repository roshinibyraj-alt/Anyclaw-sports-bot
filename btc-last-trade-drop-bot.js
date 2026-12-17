'use strict';

const { BtcLimitMartingaleBot: MarketBot } = require('./btc-limit-martingale-bot');
const {
  STRATEGY,
  EPSILON,
  entryRulesForElapsedMs,
  isQualifyingDrop,
  feeScheduleFor,
  takerFeePerShare,
} = require('./btc-last-trade-drop-strategy');

const SIDES = ['UP', 'DOWN'];
const MAX_ROWS = 5000;
const MAX_WINDOWS = 1500;
const MAX_EQUITY_POINTS = 5000;
const MAX_EVENTS = 120;
const HISTORY_RESET_REQUEST_ID = 'anyclaw-btc5m-variable-tick-sizing-reset-20261218-v1';
const PAPER_LEDGER_FILENAME = 'btc-5m-last-trade-drop-paper-v2.json';
const PREVIOUS_STRATEGY_IDS = [
  'anyclaw-btc5m-last-trade-tick-60-drop-10-paper-v2',
  'anyclaw-btc5m-last-trade-60-drop-10-paper-v1',
];
const PREVIOUS_PAPER_LEDGER_FILENAMES = [
  'btc-5m-last-trade-drop-paper-v1.json',
  'btc-5m-independent-up-down-maker-tp-v2.json',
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
    lastTradePrices: { UP: null, DOWN: null },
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
      previousPositionRecordCount: 0,
      previousOpenPositionCount: 0,
      previousCash: null,
      at: now,
    },
    persistence: { enabled: false, error: null, lastSavedAt: null },
  };
}

function parseExchangeTimestamp(value, fallback) {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return fallback;
  return timestamp < 10_000_000_000 ? timestamp * 1000 : timestamp;
}

class BtcLastTradeDropBot extends MarketBot {
  constructor(options = {}) {
    super(options);
    this.state = initialState(this.now(), options.historyReset || null);
    this.lastTradePrices = { UP: null, DOWN: null };
    this.entrySequence = 0;
    this.entryWorkQueue = Promise.resolve();
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1
        || ![STRATEGY.id, ...PREVIOUS_STRATEGY_IDS].includes(saved.strategyId)) {
        throw new Error('The saved ledger does not match the active last-trade-drop strategy.');
      }
      this.state = saved;
      this.state.strategyId = STRATEGY.id;
      this.state.windows = Array.isArray(this.state.windows) ? this.state.windows : [];
      for (const window of this.state.windows) {
        window.lastTradeSamples = { UP: null, DOWN: null };
      }
      this.entrySequence = Number(this.state.entrySequence) || 0;
    }
    this.lastTradePrices = { UP: null, DOWN: null };
    this.state.lastTradePrices = { UP: null, DOWN: null };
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
        lastTradeSamples: { UP: null, DOWN: null },
        triggerCounts: { UP: 0, DOWN: 0 },
        positionIds: [],
        closedAt: null,
        winner: null,
      };
      this.state.windows.push(window);
      this.state.windows = this.state.windows.slice(-MAX_WINDOWS);
      this.log('WINDOW_STARTED', { windowStart: start, windowEnd: window.end });
    }
    this.state.currentWindowStart = start;
    return window;
  }

  async attachMarket(market, now) {
    this.lastTradePrices = { UP: null, DOWN: null };
    this.state.lastTradePrices = { UP: null, DOWN: null };
    await super.attachMarket(market, now);
  }

  handleMarketMessage(event) {
    if (Array.isArray(event)) {
      for (const message of event) this.handleMarketMessage(message);
      return;
    }
    if (!event || typeof event !== 'object') return;
    const type = event.event_type || event.eventType;
    if (type !== 'last_trade_price' && type !== 'lastTradePrice') {
      super.handleMarketMessage(event);
      return;
    }

    const side = this.sideForToken(event.asset_id || event.assetId);
    const price = Number(event.price);
    if (!side || !(price > 0 && price < 1)) return;
    const receivedAt = this.now();
    const trade = {
      price,
      receivedAt,
      exchangeAt: parseExchangeTimestamp(event.timestamp, receivedAt),
    };
    this.lastTradePrices[side] = trade;
    this.state.lastTradePrices[side] = trade;
    this.state.marketFeed.lastMessageAt = receivedAt;
    this.state.marketFeed.error = null;

    const window = this.currentWindow;
    if (!window || window.closedAt || receivedAt >= window.end) return;
    const monitoringStartsAt = window.start + STRATEGY.waitAfterStartMs;
    if (receivedAt < monitoringStartsAt) {
      window.status = 'WAITING_FOR_30_SECOND_DELAY';
      return;
    }
    if (!this.windowHasLiveMarket(window)) {
      window.status = 'WAITING_FOR_LIVE_MARKET';
      return;
    }

    const previous = window.lastTradeSamples?.[side] || null;
    window.lastTradeSamples[side] = {
      price,
      sampledAt: receivedAt,
      receivedAt,
      exchangeAt: trade.exchangeAt,
    };
    if (!previous || Number(previous.receivedAt) < monitoringStartsAt) {
      window.status = 'MONITORING_LAST_TRADE';
      return;
    }

    let eventGapMs = Number(trade.exchangeAt) - Number(previous.exchangeAt);
    if (!Number.isFinite(eventGapMs) || eventGapMs <= 0) {
      eventGapMs = receivedAt - Number(previous.receivedAt);
    }
    if (eventGapMs < 0 || eventGapMs > STRATEGY.eventMaxGapMs) {
      window.status = 'MONITORING_LAST_TRADE';
      return;
    }
    const elapsedMs = receivedAt - window.start;
    const entryRules = entryRulesForElapsedMs(elapsedMs);
    if (!isQualifyingDrop(previous.price, price, entryRules)) {
      window.status = 'MONITORING_LAST_TRADE';
      return;
    }

    const drop = round(Number(previous.price) - price);
    const trigger = {
      side,
      previousPrice: Number(previous.price),
      currentPrice: price,
      change: -drop,
      drop,
      eventGapMs,
      previousExchangeAt: previous.exchangeAt,
      exchangeAt: trade.exchangeAt,
      receivedAt,
      triggeredAt: receivedAt,
      elapsedMs,
      requestedShares: entryRules.sharesPerTrigger,
      dropThreshold: entryRules.dropFromPreviousSample,
      minimumEntryLastTrade: entryRules.minimumEntryLastTrade,
    };
    window.lastTrigger = trigger;
    window.status = 'ENTRY_TRIGGERED';
    window.triggerCounts[side] = Number(window.triggerCounts[side] || 0) + 1;
    this.log('LAST_TRADE_TICK_DROP_TRIGGERED', {
      windowStart: window.start,
      side,
      previousLastTrade: trigger.previousPrice,
      currentLastTrade: trigger.currentPrice,
      change: trigger.change,
      drop,
      dropThreshold: trigger.dropThreshold,
      minimumEntryLastTrade: trigger.minimumEntryLastTrade,
      eventGapMs,
      triggerNumber: window.triggerCounts[side],
      requestedShares: trigger.requestedShares,
    });
    this.entryWorkQueue = this.entryWorkQueue
      .then(async () => {
        await this.placeMarketBuy(window, trigger, receivedAt);
        await this.persist();
      })
      .catch((error) => {
        this.state.marketFeed.error = error?.message || 'The triggered paper buy could not be processed.';
        this.log('MARKET_BUY_QUEUE_ERROR', {
          windowStart: window.start,
          side,
          message: this.state.marketFeed.error,
        });
      });
  }

  freshLastTrade(side, now) {
    const trade = this.lastTradePrices[side];
    if (!trade || !Number.isFinite(Number(trade.price))) return null;
    const ageMs = now - Number(trade.receivedAt);
    if (ageMs < 0 || ageMs > STRATEGY.lastTradeMaxAgeMs) return null;
    return { ...trade, ageMs };
  }

  windowHasLiveMarket(window) {
    if (!window?.marketId || !this.market || !this.streamMarketId) return false;
    const marketId = String(this.market.id || this.market.conditionId || this.market.slug);
    return String(window.marketId) === marketId && this.streamMarketId === marketId;
  }

  async placeMarketBuy(window, trigger, now) {
    this.entrySequence += 1;
    this.state.entrySequence = this.entrySequence;
    const requestedShares = Number(trigger.requestedShares ?? STRATEGY.sharesPerTrigger);
    const orderId = `btc-snapback-buy-${window.start}-${trigger.side}-${this.entrySequence}`;
    const order = {
      id: orderId,
      type: 'MARKETABLE_BUY',
      strategy: STRATEGY.id,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side: trigger.side,
      status: 'PENDING',
      requestedShares,
      filledShares: 0,
      remainingShares: 0,
      unfilledShares: requestedShares,
      fills: [],
      createdAt: trigger.receivedAt ?? now,
      signal: { ...trigger },
      feeRate: null,
      feeSource: null,
    };
    this.state.orders.unshift(order);
    this.state.orders.length = Math.min(this.state.orders.length, MAX_ROWS);

    try {
      const tokenId = this.market?.tokens?.[trigger.side];
      if (!tokenId || !this.windowHasLiveMarket(window)) {
        order.status = 'NO_FILL';
        order.reason = 'The current market token is unavailable.';
        this.log('MARKET_BUY_NO_FILL', { orderId, side: trigger.side, reason: order.reason });
        return order;
      }
      if (this.now() - Number(trigger.receivedAt ?? now) > STRATEGY.lastTradeMaxAgeMs
        || window.closedAt
        || this.now() >= window.end) {
        order.status = 'NO_FILL';
        order.reason = 'The WebSocket trigger was stale or its market window had ended before execution.';
        order.completedAt = this.now();
        this.log('MARKET_BUY_NO_FILL', { orderId, side: trigger.side, reason: order.reason });
        return order;
      }
      const rawBook = await this.marketData.getBook(tokenId);
      const executionAt = this.now();
      if (!this.windowHasLiveMarket(window) || window.closedAt || executionAt >= window.end
        || executionAt - Number(trigger.receivedAt ?? now) > STRATEGY.lastTradeMaxAgeMs) {
        order.status = 'NO_FILL';
        order.reason = 'The trigger expired while the fresh ask book was being loaded.';
        order.completedAt = executionAt;
        this.log('MARKET_BUY_NO_FILL', { orderId, side: trigger.side, reason: order.reason });
        return order;
      }
      this.applyBook(trigger.side, rawBook, executionAt);
      const book = this.books[trigger.side];
      if (!book || executionAt - Number(book.updatedAt) > STRATEGY.quoteMaxAgeMs) {
        order.status = 'NO_FILL';
        order.reason = 'No fresh ask book was available for immediate execution.';
        this.log('MARKET_BUY_NO_FILL', { orderId, side: trigger.side, reason: order.reason });
        return order;
      }

      const feeSchedule = feeScheduleFor(this.market);
      order.feeRate = feeSchedule.rate;
      order.feeExponent = feeSchedule.exponent;
      order.feeSource = feeSchedule.source;
      let remainingShares = requestedShares;
      let cashLeft = Math.max(0, Number(this.state.account.cash) || 0);
      let notional = 0;
      let fees = 0;
      const fills = [];
      const asks = book.asks || [];
      for (const level of asks) {
        if (remainingShares <= EPSILON || cashLeft <= EPSILON) break;
        const price = Number(level.price);
        const available = Number(level.availableSize ?? level.size);
        if (!(price > 0 && price < 1) || !(available > EPSILON)) continue;
        const feePerShare = takerFeePerShare(price, feeSchedule);
        const shares = Math.min(
          remainingShares,
          available,
          cashLeft / (price + feePerShare),
        );
        if (!(shares > EPSILON)) continue;
        const gross = shares * price;
        const fee = shares * feePerShare;
        fills.push({
          price,
          shares: round(shares),
          notional: round(gross),
          fee: round(fee),
          at: executionAt,
          askLevelSize: available,
        });
        notional += gross;
        fees += fee;
        cashLeft -= gross + fee;
        remainingShares -= shares;
        level.availableSize = Math.max(0, available - shares);
        level.size = Math.max(0, Number(level.size) - shares);
      }

      const sharesFilled = round(fills.reduce((sum, fill) => sum + fill.shares, 0));
      if (!(sharesFilled > EPSILON)) {
        order.status = 'NO_FILL';
        order.reason = cashLeft <= EPSILON
          ? 'No shares were affordable with the remaining paper cash.'
          : 'No executable ask liquidity was visible.';
        order.unfilledShares = requestedShares;
        this.log('MARKET_BUY_NO_FILL', { orderId, side: trigger.side, reason: order.reason });
        return order;
      }

      const totalCost = notional + fees;
      const position = {
        id: `btc-position-${orderId}`,
        strategy: STRATEGY.id,
        orderId,
        windowStart: window.start,
        windowEnd: window.end,
        marketId: window.marketId,
        marketSlug: window.marketSlug,
        side: trigger.side,
        status: 'OPEN',
        requestedShares,
        shares: sharesFilled,
        remainingShares: sharesFilled,
        totalEntryCost: round(notional),
        totalEntryFees: round(fees),
        remainingCostBasis: round(totalCost),
        averageEntryPrice: round(notional / sharesFilled),
        allInAveragePrice: round(totalCost / sharesFilled),
        entryFees: round(fees),
        settlementProceeds: 0,
        realizedPnl: 0,
        openedAt: executionAt,
        updatedAt: executionAt,
        entrySignal: { ...trigger },
        entryFills: fills,
        markBid: this.quotes[trigger.side]?.bestBid ?? null,
        markUpdatedAt: this.quotes[trigger.side]?.updatedAt ?? null,
        resolutionWinner: null,
      };
      this.state.positions.unshift(position);
      this.state.positions.length = Math.min(this.state.positions.length, MAX_ROWS);
      window.positionIds.push(position.id);
      this.state.account.cash = round(this.state.account.cash - totalCost);
      this.state.account.totalEntryCost = round(this.state.account.totalEntryCost + notional);
      this.state.account.totalFees = round(this.state.account.totalFees + fees);

      order.positionId = position.id;
      order.fills = fills;
      order.filledShares = sharesFilled;
      order.unfilledShares = round(Math.max(0, requestedShares - sharesFilled));
      order.status = order.unfilledShares > EPSILON ? 'PARTIAL_FILL_CANCELLED_REMAINDER' : 'FILLED';
      order.averageFillPrice = round(notional / sharesFilled);
      order.totalCost = round(totalCost);
      order.totalFees = round(fees);
      order.feeSource = feeSchedule.source;
      order.completedAt = executionAt;
      order.reason = order.unfilledShares > EPSILON
        ? 'The visible ask book or paper cash filled only part of the marketable buy; the remainder was cancelled.'
        : 'The requested shares filled by sweeping the visible ask book.';
      this.recomputeQuote(trigger.side, executionAt);
      this.log(order.unfilledShares > EPSILON ? 'MARKET_BUY_PARTIAL' : 'MARKET_BUY_FILLED', {
        orderId,
        positionId: position.id,
        windowStart: window.start,
        side: trigger.side,
        requestedShares: order.requestedShares,
        filledShares: sharesFilled,
        averageFillPrice: order.averageFillPrice,
        notional: order.totalCost - order.totalFees,
        fees: order.totalFees,
        feeSource: order.feeSource,
        unfilledShares: order.unfilledShares,
      });
      return order;
    } catch (error) {
      order.status = 'NO_FILL';
      order.reason = error?.message || 'The current ask book could not be read.';
      order.completedAt = this.now();
      this.state.marketFeed.error = order.reason;
      this.log('MARKET_BUY_NO_FILL', { orderId, side: trigger.side, reason: order.reason });
      return order;
    }
  }

  async finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (window.closedAt || now < window.end) continue;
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
          shares: position.remainingShares,
        });
      }
      window.closedAt = now;
      window.status = 'WINDOW_ENDED';
      this.log('WINDOW_ENDED', {
        windowStart: window.start,
        triggerCount: window.triggerCounts,
      });
    }
  }

  finalizePositionResolution(position, winner, now) {
    const won = position.side === winner;
    const shares = Number(position.remainingShares) || 0;
    const basis = Number(position.remainingCostBasis) || 0;
    const payout = won ? shares : 0;
    const realized = payout - basis;
    position.settlementProceeds = round((Number(position.settlementProceeds) || 0) + payout);
    position.realizedPnl = round((Number(position.realizedPnl) || 0) + realized);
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

  finishPosition(position, outcome, now) {
    if (position.tradeRecorded) return;
    position.tradeRecorded = true;
    position.status = outcome;
    position.finishedAt = now;
    position.updatedAt = now;
    const trade = {
      id: `btc-trade-${position.id}`,
      positionId: position.id,
      orderId: position.orderId,
      windowStart: position.windowStart,
      windowEnd: position.windowEnd,
      marketId: position.marketId,
      marketSlug: position.marketSlug,
      side: position.side,
      outcome,
      entryShares: position.shares,
      entryCost: position.totalEntryCost,
      entryFees: position.totalEntryFees,
      averageEntryPrice: position.averageEntryPrice,
      allInAveragePrice: position.allInAveragePrice,
      settlementProceeds: position.settlementProceeds,
      realizedPnl: position.realizedPnl,
      resolutionWinner: position.resolutionWinner,
      entrySignal: position.entrySignal,
      openedAt: position.openedAt,
      closedAt: now,
    };
    this.state.trades.unshift(trade);
    this.state.trades.length = Math.min(this.state.trades.length, MAX_ROWS);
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
      equity: round(this.state.account.cash + markedValue),
    });
    this.state.equityCurve = this.state.equityCurve.slice(-MAX_EQUITY_POINTS);
    this.state.lastEquitySampleAt = now;
  }

  statusMessage(window, now) {
    if (!window) return 'Waiting for the next BTC 5-minute market.';
    if (!window.marketId) return window.marketError || 'Waiting for Polymarket to publish the current BTC market.';
    const elapsedMs = now - Number(window.start);
    if (elapsedMs < STRATEGY.waitAfterStartMs) {
      return `Waiting ${Math.ceil((STRATEGY.waitAfterStartMs - elapsedMs) / 1000)}s before monitoring last-trade prices.`;
    }
    if (now >= window.end) return 'Window ended; filled positions are held for official resolution.';
    if (window.status === 'WAITING_FOR_FRESH_LAST_TRADES') {
      return 'Waiting for fresh UP and DOWN last-trade prices.';
    }
    return `Monitoring UP and DOWN CLOB last-trade ticks; ${window.triggerCounts.UP + window.triggerCounts.DOWN} entry trigger(s) this window.`;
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
      if (now - window.start < STRATEGY.waitAfterStartMs) {
        window.status = 'WAITING_FOR_30_SECOND_DELAY';
      } else if (!this.windowHasLiveMarket(window)) {
        window.status = 'WAITING_FOR_LIVE_MARKET';
      } else if (window.status !== 'ENTRY_TRIGGERED') {
        window.status = 'MONITORING_LAST_TRADE';
      }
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
      return { ...position, floatingPnl: pnl, markBid: mark };
    });
    const quotes = Object.fromEntries(SIDES.map((side) => {
      const quote = this.freshQuote(side, now);
      const lastTrade = this.freshLastTrade(side, now);
      return [side, {
        status: quote ? quote.status : 'STALE_OR_MISSING',
        bestBid: quote?.bestBid ?? null,
        bidSize: quote?.bidSize ?? 0,
        bestAsk: quote?.bestAsk ?? null,
        askSize: quote?.askSize ?? 0,
        updatedAt: quote?.updatedAt ?? null,
        ageMs: quote ? Math.max(0, now - quote.updatedAt) : null,
        lastTrade: lastTrade ? {
          price: lastTrade.price,
          receivedAt: lastTrade.receivedAt,
          exchangeAt: lastTrade.exchangeAt,
          ageMs: lastTrade.ageMs,
        } : {
          price: this.lastTradePrices[side]?.price ?? null,
          receivedAt: this.lastTradePrices[side]?.receivedAt ?? null,
          exchangeAt: this.lastTradePrices[side]?.exchangeAt ?? null,
          ageMs: this.lastTradePrices[side]
            ? Math.max(0, now - Number(this.lastTradePrices[side].receivedAt))
            : null,
          stale: Boolean(this.lastTradePrices[side]),
        },
      }];
    }));
    const account = this.state.account;
    const totalPnl = unmarkedPositions === 0
      ? account.realizedPnl + floatingPnl
      : null;
    const wins = this.state.trades.filter((trade) => Number(trade.realizedPnl) > EPSILON).length;
    const losses = this.state.trades.filter((trade) => Number(trade.realizedPnl) < -EPSILON).length;
    const currentOrders = this.state.orders
      .filter((order) => order.windowStart === window?.start)
      .slice(0, 30);

    return {
      now,
      mode: STRATEGY.mode,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.persistenceError,
      strategy: {
        ...STRATEGY,
        execution: 'Paper marketable buys sweep the visible ask book at actual level prices; partial fills are possible and the unfilled remainder is cancelled immediately.',
        entryRule: 'Wait 30 seconds after window start and evaluate every CLOB last-trade WebSocket event. Compare consecutive same-side events no more than one second apart. The previous tick must be at least $0.60. From 0:30 to 2:00, require a drop of at least $0.10 and a current price of at least $0.35. From 2:00 onward, remove the current-price floor and increase the required drop by $0.02 every 20 seconds, starting at $0.10.',
        sizing: 'Request 300 shares for each qualifying trigger from 1:00 to 2:00; request 100 shares at other times. Visible depth and available paper cash determine the actual fill; partial fills are recorded.',
        exits: 'No take-profit or stop-loss. Filled shares remain open through window end and settle at the official Polymarket result.',
        fees: 'Marketable buys include the market-advertised taker fee schedule. If fee metadata is absent, the 5% crypto fallback formula is used; no maker rebate is modeled.',
        resolution: 'At official resolution each winning share pays $1 and each losing share pays $0.',
      },
      account: {
        startingCapital: account.startingCapital,
        cash: account.cash,
        closedCapital: account.startingCapital + account.realizedPnl,
        realizedPnl: account.realizedPnl,
        floatingPnl,
        floatingPnlComplete: unmarkedPositions === 0,
        estimatedEquity: unmarkedPositions === 0 ? account.cash + markedValue : null,
        totalPnl,
        openPositions: activePositions.length,
        totalTrades: this.state.trades.length,
        wins,
        losses,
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
  BtcLastTradeDropBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAMES,
  initialState,
  parseExchangeTimestamp,
};
