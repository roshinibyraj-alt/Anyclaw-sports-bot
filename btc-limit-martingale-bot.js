'use strict';

const defaultMarketData = require('./wick-market-data');

const STRATEGY = Object.freeze({
  id: 'polymarket-btc-5m-limit-70-tp-99-round-recovery-200-400-800-v1',
  name: 'BTC 5-minute round recovery · 200 / 400 / 800 shares',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  windowMs: 5 * 60_000,
  entryCheckAfterMs: 60_000,
  eligibleBestAsk: 0.70,
  entryLimit: 0.70,
  fillConfirmBestAsk: 0.69,
  takeProfitLimit: 0.99,
  takeProfitPayout: 1,
  baseShares: 200,
  mediumDrawdown: -300,
  mediumShares: 400,
  deepDrawdown: -700,
  maxShares: 800,
  roundRecoveryTarget: 300,
  pollingMs: 1000,
  bookRefreshMs: 5000,
  quoteMaxAgeMs: 10_000,
  resolutionPollMs: 5000,
  equitySampleMs: 30_000,
});

const EPSILON = 1e-8;
const MAX_EVENTS = 120;
const MAX_TRADES = 5000;
const MAX_ORDERS = 5000;
const MAX_WINDOWS = 1500;
const MAX_EQUITY_POINTS = 5000;
const PAPER_LEDGER_FILENAME = 'btc-5m-flat-200-paper-v1.json';
const PREVIOUS_PAPER_LEDGER_FILENAME = 'btc-5m-limit-martingale-paper-v2.json';
const HISTORY_RESET_REQUEST_ID = 'polymarket-btc-5m-limit-70-flat-200-reset-20261215-v1';
const PREVIOUS_STRATEGY_IDS = [
  'polymarket-btc-5m-limit-70-tp-99-flat-200-v1',
  'polymarket-btc-5m-limit-70-tp-99-antimartingale-v1',
  'polymarket-btc-5m-limit-70-tp-99-martingale-v3',
  'polymarket-btc-5m-limit-70-tp-99-martingale-v2',
  'polymarket-btc-5m-limit-70-tp-99-martingale-v1',
];

function roundShares(value) {
  return Math.floor((Number(value) + Number.EPSILON) * 100) / 100;
}

function calculateLossStreak(trades) {
  const completedTrades = (Array.isArray(trades) ? trades : [])
    .filter((trade) => trade?.closedAt != null && Number.isFinite(Number(trade.closedAt)))
    .slice()
    .sort((a, b) => Number(a.closedAt) - Number(b.closedAt));
  let current = 0;
  let highest = 0;
  for (const trade of completedTrades) {
    if (Number(trade.realizedPnl) < -EPSILON) {
      current += 1;
      highest = Math.max(highest, current);
    } else {
      current = 0;
    }
  }
  return { current, highest };
}

function normalizeLevels(levels, side) {
  return (Array.isArray(levels) ? levels : [])
    .map((level) => ({
      price: Number(level?.price),
      size: Number(level?.size ?? level?.amount ?? level?.quantity),
      availableSize: Number(level?.size ?? level?.amount ?? level?.quantity),
    }))
    .filter((level) => Number.isFinite(level.price)
      && level.price > 0 && level.price < 1
      && Number.isFinite(level.size) && level.size > 0)
    .sort((a, b) => side === 'asks' ? a.price - b.price : b.price - a.price);
}

function quoteFromBook(book, updatedAt) {
  const bids = normalizeLevels(book?.bids, 'bids');
  const asks = normalizeLevels(book?.asks, 'asks');
  const bid = bids[0] || null;
  const ask = asks[0] || null;
  return {
    status: bid || ask ? 'LIVE' : 'EMPTY',
    bestBid: bid?.price ?? null,
    bidSize: bid?.availableSize ?? 0,
    bestAsk: ask?.price ?? null,
    askSize: ask?.availableSize ?? 0,
    bidLevels: bids,
    askLevels: asks,
    updatedAt,
  };
}

function initialRound(id, now) {
  return {
    id,
    status: 'ACTIVE',
    startedAt: now,
    completedAt: null,
    sharesPerEntry: STRATEGY.baseShares,
    highestSharesPerEntry: STRATEGY.baseShares,
    consecutiveNoTpWindows: 0,
    netPnl: 0,
    takeProfitHits: 0,
    noTpWindows: 0,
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
    account: {
      startingCapital: STRATEGY.startingCapital,
      cash: STRATEGY.startingCapital,
      realizedPnl: 0,
      entryCost: 0,
      totalFees: 0,
    },
    round: initialRound(1, now),
    roundCounter: 1,
    currentWindowStart: null,
    windows: [],
    positions: [],
    orders: [],
    trades: [],
    lossStreak: { current: 0, highest: 0 },
    completedRounds: [],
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
    execution: {
      mode: 'PAPER ONLY',
      orderType: 'RESTING LIMIT',
      entryFeeModel: 'No taker fee is charged for modeled resting maker fills; no maker rebates are counted.',
    },
  };
}

class BtcLimitMartingaleBot {
  constructor({
    marketData = defaultMarketData,
    store = null,
    now = Date.now,
    pollIntervalMs = STRATEGY.pollingMs,
    windowMs = STRATEGY.windowMs,
    historyReset = null,
  } = {}) {
    this.marketData = marketData;
    this.store = store;
    this.now = now;
    this.pollIntervalMs = pollIntervalMs;
    this.windowMs = Number(windowMs) > 0 ? Number(windowMs) : STRATEGY.windowMs;
    this.state = initialState(now(), historyReset);
    this.market = null;
    this.books = { UP: null, DOWN: null };
    this.quotes = { UP: null, DOWN: null };
    this.marketStream = null;
    this.streamMarketId = null;
    this.nextMarketDiscoveryAt = 0;
    this.marketDiscoveryFailures = 0;
    this.nextBookRefreshAt = 0;
    this.resolutionAttempts = new Map();
    this.resolutionInFlight = new Set();
    this.running = false;
    this.busy = false;
    this.timer = null;
    this.saveChain = Promise.resolve();
    this.persistenceError = null;
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1
        || ![STRATEGY.id, ...PREVIOUS_STRATEGY_IDS].includes(saved.strategyId)) {
        throw new Error('The active BTC binary paper ledger does not match the new strategy reset.');
      }
      this.state = saved;
      const derivedLossStreak = calculateLossStreak(this.state.trades);
      this.state.lossStreak = {
        current: derivedLossStreak.current,
        highest: Math.max(
          derivedLossStreak.highest,
          Number(this.state.lossStreak?.highest) || 0,
        ),
      };
      if (PREVIOUS_STRATEGY_IDS.includes(this.state.strategyId)) {
        const priorStrategyId = this.state.strategyId;
        this.state.strategyId = STRATEGY.id;
        this.migrateStartingCapital();
        const round = this.state.round;
        if (round) {
          const roundPnl = Number(round.netPnl) || 0;
          const priorShares = Number(round.sharesPerEntry) || STRATEGY.baseShares;
          const sharesPerEntry = Math.max(
            priorShares >= STRATEGY.maxShares ? STRATEGY.maxShares
              : priorShares >= STRATEGY.mediumShares ? STRATEGY.mediumShares
                : STRATEGY.baseShares,
            roundPnl <= STRATEGY.deepDrawdown ? STRATEGY.maxShares
              : roundPnl <= STRATEGY.mediumDrawdown ? STRATEGY.mediumShares
                : STRATEGY.baseShares,
          );
          round.sharesPerEntry = sharesPerEntry;
          round.highestSharesPerEntry = Math.max(
            Number(round.highestSharesPerEntry) || STRATEGY.baseShares,
            sharesPerEntry,
          );
        }
        const activeWindow = this.currentWindow;
        if (priorStrategyId === 'polymarket-btc-5m-limit-70-tp-99-martingale-v1'
          && activeWindow
          && this.now() < activeWindow.end
          && activeWindow.entryDecisionStatus === 'NO_QUALIFYING_SIDE') {
          const priorDecisionAt = activeWindow.entryDecisionAt;
          activeWindow.entryDecisionAt = null;
          activeWindow.entryDecisionStatus = 'MONITORING_FOR_QUALIFYING_SIDE';
          activeWindow.status = 'WAITING_FOR_PRICE_GATE';
          activeWindow.reason = 'No side qualified at the 1-minute check; monitoring continues until a side qualifies or the window ends.';
          this.log('ENTRY_MONITORING_RESUMED_AFTER_UPDATE', {
            windowStart: activeWindow.start,
            priorDecisionAt,
          });
        }
      }
    }
    this.state.status = 'running';
    this.state.persistence.enabled = Boolean(this.store);
    this.state.persistence.error = null;
    await this.persist();
    return this;
  }

  migrateStartingCapital() {
    const account = this.state.account;
    if (!account) return;
    const previousCapital = Number(account.startingCapital);
    if (!Number.isFinite(previousCapital) || previousCapital === STRATEGY.startingCapital) {
      account.startingCapital = STRATEGY.startingCapital;
      return;
    }
    const adjustment = STRATEGY.startingCapital - previousCapital;
    account.startingCapital = STRATEGY.startingCapital;
    account.cash = (Number(account.cash) || 0) + adjustment;
    for (const point of this.state.equityCurve || []) {
      if (Number.isFinite(Number(point.equity))) point.equity = Number(point.equity) + adjustment;
    }
    this.log('DEMO_CAPITAL_UPDATED', {
      previousCapital,
      startingCapital: STRATEGY.startingCapital,
      cashAdjustment: adjustment,
    });
  }

  get currentWindow() {
    const start = Number(this.state.currentWindowStart);
    return this.state.windows.find((window) => Number(window.start) === start) || null;
  }

  log(type, detail = {}) {
    const event = { at: this.now(), type, ...detail };
    this.state.events.unshift(event);
    this.state.events.length = Math.min(this.state.events.length, MAX_EVENTS);
    console.log(`[btc-paper] ${JSON.stringify(event)}`);
    return event;
  }

  freshQuote(side, now = this.now()) {
    const quote = this.quotes[side];
    if (!quote || quote.status !== 'LIVE' || !Number.isFinite(Number(quote.updatedAt))) return null;
    const age = now - Number(quote.updatedAt);
    return age >= 0 && age <= STRATEGY.quoteMaxAgeMs ? quote : null;
  }

  async tick(now = this.now()) {
    if (this.busy) return this.snapshot(now);
    this.busy = true;
    try {
      await this.finishExpiredWindows(now);
      const start = Math.floor(now / this.windowMs) * this.windowMs;
      let window = this.getOrCreateWindow(start, now);
      await this.discoverMarket(window, now);
      window = this.currentWindow || window;
      await this.refreshBooks(now);
      this.checkEntry(window, now);
      this.fillRestingEntry(window, now);
      this.fillTakeProfits(window, now);
      await this.resolvePendingPositions(now);
      this.maybeCompleteRound(now);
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

  getOrCreateWindow(start, now) {
    let window = this.state.windows.find((item) => Number(item.start) === Number(start));
    if (!window) {
      window = {
        start,
        end: start + this.windowMs,
        marketId: null,
        marketSlug: null,
        marketTitle: null,
        status: 'WAITING_FOR_MARKET',
        entryCheckAt: start + STRATEGY.entryCheckAfterMs,
        entryDecisionAt: null,
        entryDecisionStatus: 'WAITING',
        selectedSide: null,
        orderId: null,
        positionId: null,
        takeProfitHit: false,
        noTpCounted: false,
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

  async discoverMarket(window, now) {
    if (window.marketId && this.market?.start === window.start) return;
    if (now < this.nextMarketDiscoveryAt) return;
    this.nextMarketDiscoveryAt = now + 2000;
    try {
      const market = await this.marketData.getBtcMarket(window.start, this.windowMs);
      if (!market) {
        window.status = 'WAITING_FOR_MARKET';
        return;
      }
      this.market = market;
      window.marketId = String(market.id || market.conditionId || market.slug);
      window.marketSlug = market.slug || null;
      window.marketTitle = market.title || market.question || market.slug || 'BTC Up/Down';
      window.status = 'MARKET_READY';
      this.nextMarketDiscoveryAt = 0;
      this.marketDiscoveryFailures = 0;
      await this.attachMarket(market, now);
      this.log('MARKET_READY', { marketId: window.marketId, marketSlug: window.marketSlug });
    } catch (error) {
      window.status = 'WAITING_FOR_MARKET';
      window.marketError = error?.message || 'Could not load the BTC window market.';
      this.state.marketFeed.error = window.marketError;
      if (Number(error?.status) === 429) {
        this.marketDiscoveryFailures = Math.min(this.marketDiscoveryFailures + 1, 6);
        const backoffMs = Math.min(60_000, 2_000 * (2 ** (this.marketDiscoveryFailures - 1)));
        this.nextMarketDiscoveryAt = now + Math.max(backoffMs, Number(error?.retryAfterMs) || 0);
      } else {
        this.marketDiscoveryFailures = 0;
        this.nextMarketDiscoveryAt = now + 2_000;
      }
    }
  }

  async attachMarket(market, now) {
    this.closeMarketStream();
    this.books = { UP: null, DOWN: null };
    this.quotes = { UP: null, DOWN: null };
    this.streamMarketId = String(market.id || market.conditionId || market.slug);
    const sides = ['UP', 'DOWN'];
    const snapshots = await Promise.allSettled(sides.map((side) =>
      this.marketData.getBook(market.tokens[side])));
    for (let index = 0; index < sides.length; index += 1) {
      const side = sides[index];
      const result = snapshots[index];
      if (result.status === 'fulfilled') {
        this.applyBook(side, result.value, now);
      } else {
        this.state.marketFeed.error = result.reason?.message || `Could not load ${side} order book.`;
      }
    }
    this.nextBookRefreshAt = now + STRATEGY.bookRefreshMs;
    if (typeof this.marketData.connectMarketStream === 'function') {
      this.marketStream = this.marketData.connectMarketStream(
        sides.map((side) => market.tokens[side]),
        {
          heartbeatMs: 10_000,
          reconnectMinMs: 1000,
          reconnectMaxMs: 15_000,
          onStatus: (status) => {
            this.state.marketFeed = {
              ...this.state.marketFeed,
              ...status,
              connectedAt: status.status === 'CONNECTED' ? this.now() : this.state.marketFeed.connectedAt,
            };
          },
          onMessage: (event) => this.handleMarketMessage(event),
        },
      );
    }
  }

  closeMarketStream() {
    this.marketStream?.close?.();
    this.marketStream = null;
    this.streamMarketId = null;
  }

  sideForToken(tokenId) {
    const tokens = this.market?.tokens || {};
    return Object.entries(tokens).find(([, id]) => String(id) === String(tokenId))?.[0] || null;
  }

  applyBook(side, source, now) {
    const book = {
      bids: normalizeLevels(source?.bids, 'bids'),
      asks: normalizeLevels(source?.asks, 'asks'),
      updatedAt: now,
    };
    this.books[side] = book;
    this.quotes[side] = quoteFromBook(book, now);
  }

  handleMarketMessage(event) {
    if (Array.isArray(event)) {
      for (const item of event) this.handleMarketMessage(item);
      return;
    }
    if (!event || typeof event !== 'object') return;
    const type = event.event_type || event.eventType;
    if (!type || type === 'PONG') return;
    const now = this.now();
    this.state.marketFeed.lastMessageAt = now;
    this.state.marketFeed.error = null;
    if (type === 'book') {
      const side = this.sideForToken(event.asset_id || event.assetId);
      if (side) this.applyBook(side, event, now);
      return;
    }
    if (type === 'price_change') {
      const changes = Array.isArray(event.price_changes)
        ? event.price_changes
        : Array.isArray(event.priceChanges) ? event.priceChanges : [];
      for (const change of changes) this.applyPriceChange(change, now);
      return;
    }
    if (type === 'best_bid_ask') {
      const side = this.sideForToken(event.asset_id || event.assetId);
      const quote = side && this.quotes[side];
      if (!quote) return;
      const bestBid = Number(event.best_bid ?? event.bestBid);
      const bestAsk = Number(event.best_ask ?? event.bestAsk);
      if (Number.isFinite(bestBid) && bestBid > 0 && bestBid < 1) quote.bestBid = bestBid;
      if (Number.isFinite(bestAsk) && bestAsk > 0 && bestAsk < 1) quote.bestAsk = bestAsk;
      quote.updatedAt = now;
      return;
    }
  }

  applyPriceChange(change, now) {
    const side = this.sideForToken(change?.asset_id || change?.assetId);
    const book = side && this.books[side];
    if (!book) return;
    const price = Number(change.price);
    const size = Number(change.size);
    if (!(price > 0 && price < 1) || !Number.isFinite(size)) return;
    const direction = String(change.side || '').toUpperCase();
    const isAsk = ['SELL', 'ASK', 'ASKS'].includes(direction);
    const isBid = ['BUY', 'BID', 'BIDS'].includes(direction);
    const levels = isAsk ? book.asks : isBid ? book.bids : null;
    if (!levels) return;
    const existing = levels.find((level) => Math.abs(level.price - price) < EPSILON);
    if (size <= 0) {
      if (existing) levels.splice(levels.indexOf(existing), 1);
    } else if (existing) {
      existing.size = size;
      existing.availableSize = size;
    } else {
      levels.push({ price, size, availableSize: size });
    }
    levels.sort((a, b) => isAsk ? a.price - b.price : b.price - a.price);
    book.updatedAt = now;
    this.quotes[side] = quoteFromBook(book, now);
  }

  async refreshBooks(now) {
    if (!this.market || now < this.nextBookRefreshAt) return;
    this.nextBookRefreshAt = now + STRATEGY.bookRefreshMs;
    const sides = ['UP', 'DOWN'];
    const results = await Promise.allSettled(sides.map((side) =>
      this.marketData.getBook(this.market.tokens[side])));
    for (let index = 0; index < sides.length; index += 1) {
      const side = sides[index];
      const result = results[index];
      if (result.status === 'fulfilled') {
        this.applyBook(side, result.value, now);
      } else {
        this.state.marketFeed.error = result.reason?.message || `Could not refresh ${side} order book.`;
      }
    }
  }

  checkEntry(window, now) {
    if (!window || window.entryDecisionAt || now < window.entryCheckAt || now >= window.end) return;
    const up = this.freshQuote('UP', now);
    const down = this.freshQuote('DOWN', now);
    const quotes = { UP: up, DOWN: down };
    const validAskSides = ['UP', 'DOWN'].filter((side) =>
      quotes[side]
      && Number.isFinite(quotes[side].bestAsk)
      && Number(quotes[side].bestAsk) > 0
      && Number(quotes[side].bestAsk) < 1);
    if (!validAskSides.length) {
      window.entryDecisionStatus = 'WAITING_FOR_FRESH_QUOTES';
      window.status = 'WAITING_FOR_FRESH_QUOTES';
      return;
    }
    const qualifies = ['UP', 'DOWN'].filter((side) =>
      validAskSides.includes(side)
      && Number(quotes[side].bestAsk) + EPSILON >= STRATEGY.eligibleBestAsk);
    if (qualifies.length > 1) {
      window.entryDecisionAt = now;
      window.entryDecisionStatus = 'AMBIGUOUS_BOTH_SIDES';
      window.status = 'SKIPPED_AMBIGUOUS_QUOTES';
      window.reason = 'Both sides appeared at or above $0.70 in the same snapshot; skipped to prevent two-sided exposure.';
      this.log('ENTRY_SKIPPED_AMBIGUOUS_QUOTES', { windowStart: window.start });
      return;
    }
    if (!qualifies.length) {
      if (validAskSides.length < 2) {
        window.entryDecisionStatus = 'WAITING_FOR_FRESH_QUOTES';
        window.status = 'WAITING_FOR_FRESH_QUOTES';
        window.reason = 'Waiting for both best asks before deciding that no side qualifies.';
        return;
      }
      window.entryDecisionStatus = 'MONITORING_FOR_QUALIFYING_SIDE';
      window.status = 'WAITING_FOR_PRICE_GATE';
      window.reason = 'Neither side has reached a $0.70 best ask yet; monitoring continues until a side qualifies or the window ends.';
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
    window.entryDecisionAt = now;
    const side = qualifies[0];
    const shares = Number(this.state.round?.sharesPerEntry) || STRATEGY.baseShares;
    const targetStake = shares * STRATEGY.entryLimit;
    if (Number(this.state.account.cash) + EPSILON < targetStake) {
      window.entryDecisionStatus = 'INSUFFICIENT_CASH';
      window.status = 'SKIPPED_INSUFFICIENT_CASH';
      window.reason = `Skipped: fixed ${shares} shares require $${targetStake.toFixed(2)} available cash.`;
      return;
    }
    const order = {
      id: `btc-limit-order-${window.start}-${side}`,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side,
      status: 'RESTING',
      limitPrice: STRATEGY.entryLimit,
      triggerBestAsk: Number(this.quotes[side].bestAsk),
      targetStake,
      requestedShares: shares,
      filledShares: 0,
      remainingShares: shares,
      fills: [],
      createdAt: now,
      lastFillAt: null,
    };
    this.state.orders.unshift(order);
    this.state.orders.length = Math.min(this.state.orders.length, MAX_ORDERS);
    window.selectedSide = side;
    window.orderId = order.id;
    window.entryDecisionStatus = 'RESTING_ORDER_PLACED';
    window.status = 'RESTING_ORDER';
    window.reason = `${side} best ask was $${Number(this.quotes[side].bestAsk).toFixed(2)}; resting ${shares} shares at $0.70.`;
    this.log('RESTING_BUY_PLACED', {
      orderId: order.id,
      windowStart: window.start,
      side,
      limitPrice: order.limitPrice,
      qualifyingBestAsk: order.triggerBestAsk,
      shares,
      targetStake,
      cashLimited: false,
    });
  }

  getOrder(orderId) {
    return this.state.orders.find((order) => order.id === orderId) || null;
  }

  fillRestingEntry(window, now) {
    if (!window?.orderId || now >= window.end) return;
    const order = this.getOrder(window.orderId);
    if (!order || !['RESTING', 'PARTIALLY_FILLED'].includes(order.status)) return;
    const quote = this.freshQuote(order.side, now);
    const book = this.books[order.side];
    if (!quote || !(Number(quote.bestAsk) <= STRATEGY.fillConfirmBestAsk + EPSILON) || !book) return;
    const eligibleLevels = book.asks.filter((level) =>
      Number(level.price) <= STRATEGY.fillConfirmBestAsk + EPSILON
      && Number(level.availableSize ?? level.size) > EPSILON);
    const available = eligibleLevels.reduce((sum, level) => sum + Number(level.availableSize ?? level.size), 0);
    let remainingOrderShares = Number(order.remainingShares) || 0;
    const affordableShares = roundShares(
      Math.max(0, Number(this.state.account.cash) || 0) / STRATEGY.entryLimit,
    );
    const filledNow = Math.min(remainingOrderShares, available, affordableShares);
    if (!(filledNow > EPSILON)) return;
    let toFill = filledNow;
    let cost = 0;
    const fills = [];
    for (const level of eligibleLevels) {
      if (toFill <= EPSILON) break;
      const levelSize = Number(level.availableSize ?? level.size);
      const quantity = Math.min(toFill, levelSize);
      const fill = {
        price: STRATEGY.entryLimit,
        shares: quantity,
        at: now,
        observedAsk: Number(level.price),
      };
      fills.push(fill);
      cost += fill.price * quantity;
      level.availableSize = Math.max(0, levelSize - quantity);
      level.size = Math.max(0, Number(level.size) - quantity);
      toFill -= quantity;
    }
    if (!(cost > 0)) return;
    let position = this.state.positions.find((item) => item.orderId === order.id);
    if (!position) {
      position = {
        id: `btc-position-${window.start}-${order.side}`,
        roundId: this.state.round.id,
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
        takeProfitLimit: STRATEGY.takeProfitLimit,
        takeProfitPayout: STRATEGY.takeProfitPayout,
        takeProfitHit: false,
        takeProfitShares: 0,
        takeProfitProceeds: 0,
        settlementProceeds: 0,
        realizedPnl: 0,
        openedAt: now,
        updatedAt: now,
        entryFills: [],
        exitFills: [],
        markBid: quote.bestBid ?? null,
        markUpdatedAt: quote.updatedAt,
        resolutionWinner: null,
      };
      this.state.positions.unshift(position);
      window.positionId = position.id;
    }
    for (const fill of fills) {
      position.shares += fill.shares;
      position.remainingShares += fill.shares;
      position.totalEntryCost += fill.price * fill.shares;
      position.remainingCostBasis += fill.price * fill.shares;
      position.entryFills.push(fill);
      this.state.account.cash -= fill.price * fill.shares;
      this.state.account.entryCost += fill.price * fill.shares;
    }
    position.averageEntryPrice = position.totalEntryCost / position.shares;
    position.markBid = quote.bestBid ?? null;
    position.markUpdatedAt = quote.updatedAt;
    position.updatedAt = now;
    order.fills.push(...fills);
    order.filledShares += filledNow;
    order.remainingShares = Math.max(0, remainingOrderShares - filledNow);
    order.lastFillAt = now;
    order.status = order.remainingShares <= EPSILON ? 'FILLED' : 'PARTIALLY_FILLED';
    this.recomputeQuote(order.side, now);
    this.log('RESTING_BUY_FILLED', {
      orderId: order.id,
      positionId: position.id,
      side: order.side,
      shares: filledNow,
      averageFill: cost / filledNow,
      limitPrice: order.limitPrice,
      observedBestAsk: quote.bestAsk,
      status: order.status,
    });
  }

  fillTakeProfits(window, now) {
    if (!window) return;
    const position = this.state.positions.find((item) =>
      item.id === window.positionId && item.status === 'OPEN' && item.remainingShares > EPSILON);
    if (!position) return;
    const quote = this.freshQuote(position.side, now);
    const book = this.books[position.side];
    if (!quote || Number(quote.bestBid) + EPSILON < STRATEGY.takeProfitLimit || !book) return;
    const eligibleLevels = book.bids.filter((level) =>
      Number(level.price) + EPSILON >= STRATEGY.takeProfitLimit
      && Number(level.availableSize ?? level.size) > EPSILON);
    const startingShares = Number(position.remainingShares);
    const startingCostBasis = Number(position.remainingCostBasis);
    let remaining = startingShares;
    const fills = [];
    let sharesFilled = 0;
    let costBasis = 0;
    for (const level of eligibleLevels) {
      if (remaining <= EPSILON) break;
      const available = Number(level.availableSize ?? level.size);
      const quantity = Math.min(remaining, available);
      const basis = startingShares > EPSILON
        ? startingCostBasis * (quantity / startingShares)
        : 0;
      const fill = {
        limitPrice: STRATEGY.takeProfitLimit,
        creditedPayout: STRATEGY.takeProfitPayout,
        shares: quantity,
        at: now,
        observedBid: Number(level.price),
      };
      fills.push(fill);
      sharesFilled += quantity;
      costBasis += basis;
      remaining -= quantity;
      level.availableSize = Math.max(0, available - quantity);
      level.size = Math.max(0, Number(level.size) - quantity);
    }
    if (!(sharesFilled > EPSILON)) return;
    const proceeds = sharesFilled * STRATEGY.takeProfitPayout;
    const pnl = proceeds - costBasis;
    const firstTakeProfitFill = !position.takeProfitHit;
    position.takeProfitHit = true;
    position.takeProfitShares += sharesFilled;
    position.takeProfitProceeds += proceeds;
    position.remainingShares = Math.max(0, position.remainingShares - sharesFilled);
    position.remainingCostBasis = Math.max(0, position.remainingCostBasis - costBasis);
    position.realizedPnl += pnl;
    position.exitFills.push(...fills);
    position.updatedAt = now;
    position.markBid = quote.bestBid;
    position.markUpdatedAt = quote.updatedAt;
    this.state.account.cash += proceeds;
    this.state.account.realizedPnl += pnl;
    this.state.round.netPnl += pnl;
    this.state.round.consecutiveNoTpWindows = 0;
    if (firstTakeProfitFill) this.state.round.takeProfitHits += 1;
    window.takeProfitHit = true;
    window.takeProfitAt = window.takeProfitAt || now;
    if (position.remainingShares <= EPSILON) {
      this.finishPosition(position, 'TAKE_PROFIT', now);
    }
    this.recomputeQuote(position.side, now);
    this.log('TAKE_PROFIT_FILLED', {
      positionId: position.id,
      side: position.side,
      shares: sharesFilled,
      limitPrice: STRATEGY.takeProfitLimit,
      creditedPayout: STRATEGY.takeProfitPayout,
      observedBestBid: quote.bestBid,
      realizedPnl: pnl,
    });
    this.maybeCompleteRound(now);
  }

  async finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (window.closedAt || now < window.end) continue;
      const order = this.getOrder(window.orderId);
      if (order && ['RESTING', 'PARTIALLY_FILLED'].includes(order.status)) {
        order.status = 'CANCELLED_WINDOW_END';
        order.remainingShares = 0;
        order.cancelledAt = now;
        this.log('RESTING_BUY_CANCELLED_WINDOW_END', {
          orderId: order.id,
          filledShares: order.filledShares,
          windowStart: window.start,
        });
      }
      const position = this.state.positions.find((item) =>
        item.id === window.positionId && item.status === 'OPEN');
      if (position && position.remainingShares > EPSILON) {
        if (!window.takeProfitHit && !window.noTpCounted) {
          window.noTpCounted = true;
          window.noTpCountedAt = now;
          this.state.round.noTpWindows += 1;
          this.state.round.consecutiveNoTpWindows += 1;
        }
        position.status = 'PENDING_RESOLUTION';
        position.takeProfitOrderStatus = 'CANCELLED_WINDOW_END';
        position.pendingResolutionSince = now;
        position.markBid = null;
        position.markUpdatedAt = null;
        this.log('POSITION_WAITING_FOR_RESOLUTION', {
          positionId: position.id,
          side: position.side,
          remainingShares: position.remainingShares,
          takeProfitHit: window.takeProfitHit,
        });
      } else if (position && position.status === 'OPEN') {
        this.finishPosition(position, 'TAKE_PROFIT', now);
      }
      window.closedAt = now;
      if (!window.positionId && window.entryDecisionStatus === 'WAITING') {
        window.entryDecisionStatus = 'WINDOW_ENDED_BEFORE_CHECK';
      }
      if (!window.positionId && window.entryDecisionStatus === 'MONITORING_FOR_QUALIFYING_SIDE') {
        window.entryDecisionStatus = 'WINDOW_ENDED_NO_QUALIFYING_SIDE';
        window.reason = 'No side reached the $0.70 best-ask gate before the window ended.';
        this.log('WINDOW_ENDED_NO_QUALIFYING_SIDE', { windowStart: window.start });
      }
      if (window.status !== 'SKIPPED_AMBIGUOUS_QUOTES') window.status = 'WINDOW_ENDED';
      this.maybeCompleteRound(now);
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
    const pnl = proceeds - basis;
    this.state.account.cash += proceeds;
    this.state.account.realizedPnl += pnl;
    this.state.round.netPnl += pnl;
    position.settlementProceeds += proceeds;
    position.realizedPnl += pnl;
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
      positionId: position.id,
      side: position.side,
      winner,
      shares,
      payout,
      realizedPnl: pnl,
      roundId: position.roundId,
    });
    this.maybeCompleteRound(now);
  }

  finishPosition(position, outcome, now) {
    if (position.finishedAt) return;
    position.status = outcome;
    position.finishedAt = now;
    position.updatedAt = now;
    const trade = {
      id: `btc-trade-${position.id}`,
      positionId: position.id,
      orderId: position.orderId,
      roundId: position.roundId,
      windowStart: position.windowStart,
      windowEnd: position.windowEnd,
      marketId: position.marketId,
      marketSlug: position.marketSlug,
      side: position.side,
      outcome,
      entryShares: position.shares,
      entryCost: position.totalEntryCost,
      averageEntryPrice: position.shares > EPSILON ? position.totalEntryCost / position.shares : null,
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
    if (Number(trade.realizedPnl) < -EPSILON) {
      this.state.lossStreak.current += 1;
      this.state.lossStreak.highest = Math.max(
        this.state.lossStreak.highest,
        this.state.lossStreak.current,
      );
    } else {
      this.state.lossStreak.current = 0;
    }
    this.state.account.totalFees = 0;
  }

  maybeCompleteRound(now) {
    const round = this.state.round;
    if (!round || round.status !== 'ACTIVE') return false;
    const roundPnl = Number(round.netPnl) || 0;
    const currentShares = Number(round.sharesPerEntry) || STRATEGY.baseShares;
    let nextShares = currentShares;
    if (roundPnl <= STRATEGY.deepDrawdown && currentShares < STRATEGY.maxShares) {
      nextShares = STRATEGY.maxShares;
    } else if (roundPnl <= STRATEGY.mediumDrawdown && currentShares < STRATEGY.mediumShares) {
      nextShares = STRATEGY.mediumShares;
    }
    if (nextShares !== currentShares) {
      round.sharesPerEntry = nextShares;
      round.highestSharesPerEntry = Math.max(
        Number(round.highestSharesPerEntry) || STRATEGY.baseShares,
        nextShares,
      );
      this.log('ROUND_SIZE_INCREASED', {
        roundId: round.id,
        roundNetPnl: roundPnl,
        previousShares: currentShares,
        sharesPerEntry: nextShares,
        maximumShares: STRATEGY.maxShares,
      });
    }
    if (roundPnl < STRATEGY.roundRecoveryTarget) return false;
    const stillOpen = this.state.positions.some((position) =>
      Number(position.roundId) === Number(round.id)
      && ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
      && Number(position.remainingShares) > EPSILON);
    if (stillOpen) return false;
    round.status = 'PROFIT';
    round.completedAt = now;
    this.state.completedRounds.unshift({
      id: round.id,
      startedAt: round.startedAt,
      completedAt: now,
      netPnl: round.netPnl,
      takeProfitHits: round.takeProfitHits,
      noTpWindows: round.noTpWindows,
      sharesPerEntry: round.sharesPerEntry,
      highestSharesPerEntry: round.highestSharesPerEntry || round.sharesPerEntry,
    });
    this.state.completedRounds.length = Math.min(this.state.completedRounds.length, 1000);
    this.state.roundCounter += 1;
    const closedCapital = STRATEGY.startingCapital + this.state.account.realizedPnl;
    this.state.round = initialRound(this.state.roundCounter, now);
    this.log('PROFIT_ROUND_COMPLETED', {
      completedRoundId: round.id,
      netPnl: round.netPnl,
      closedCapital,
      highestSharesPerEntry: round.highestSharesPerEntry || round.sharesPerEntry,
      nextRoundShares: STRATEGY.baseShares,
    });
    return true;
  }

  recomputeQuote(side, now) {
    const book = this.books[side];
    if (!book) return;
    book.bids = book.bids.filter((level) => Number(level.availableSize ?? level.size) > EPSILON);
    book.asks = book.asks.filter((level) => Number(level.availableSize ?? level.size) > EPSILON);
    this.quotes[side] = quoteFromBook(book, now);
  }

  updateEquityCurve(now) {
    if (now - Number(this.state.lastEquitySampleAt || 0) < STRATEGY.equitySampleMs) return;
    const closedCapital = STRATEGY.startingCapital + this.state.account.realizedPnl;
    this.state.equityCurve.push({ at: now, equity: closedCapital });
    this.state.equityCurve = this.state.equityCurve.slice(-MAX_EQUITY_POINTS);
    this.state.lastEquitySampleAt = now;
  }

  statusMessage(window, now) {
    if (!window) return 'Waiting for a BTC 5-minute market.';
    if (!window.marketId) return window.marketError || 'Waiting for Polymarket to publish the current BTC market.';
    if (now < window.entryCheckAt) {
      return `Waiting for the 1-minute check (${Math.max(0, Math.ceil((window.entryCheckAt - now) / 1000))}s).`;
    }
    if (window.entryDecisionStatus === 'RESTING_ORDER_PLACED') {
      const order = this.getOrder(window.orderId);
      return order?.status === 'FILLED' || order?.status === 'PARTIALLY_FILLED'
        ? `${window.selectedSide} limit order ${order.status.toLowerCase()} at the $0.70 entry limit.`
        : `Resting ${window.selectedSide} buy at $0.70; waiting for a visible ask at or below $0.69.`;
    }
    if (window.entryDecisionStatus === 'MONITORING_FOR_QUALIFYING_SIDE') {
      return 'Monitoring best asks until a side reaches $0.70 or the window ends.';
    }
    if (window.entryDecisionStatus === 'WINDOW_ENDED_NO_QUALIFYING_SIDE') {
      return 'The window ended before either side reached the $0.70 ask gate.';
    }
    if (window.entryDecisionStatus === 'NO_QUALIFYING_SIDE') {
      return 'No side qualified at the previous check; waiting for a $0.70 best ask.';
    }
    if (window.entryDecisionStatus === 'AMBIGUOUS_BOTH_SIDES') return 'Both asks qualified unexpectedly; this window was skipped.';
    return 'Waiting for fresh UP/DOWN order books for the 1-minute check.';
  }

  async persist() {
    if (!this.store) return;
    this.state.persistence.enabled = true;
    this.state.persistence.error = null;
    const payload = JSON.parse(JSON.stringify(this.state));
    const write = this.saveChain.then(() => this.store.save(payload));
    this.saveChain = write.catch(() => {});
    try {
      await write;
      this.persistenceError = null;
      this.state.persistence.error = null;
      this.state.persistence.lastSavedAt = this.now();
    } catch (error) {
      this.persistenceError = error?.message || 'Paper ledger save failed.';
      this.state.persistence.error = this.persistenceError;
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = `Paper ledger save failed: ${this.persistenceError}`;
      throw error;
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      await this.tick(this.now());
      if (this.running) {
        this.timer = setTimeout(loop, this.pollIntervalMs);
        this.timer.unref?.();
      }
    };
    void loop();
  }

  async stopAndFlush() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.closeMarketStream();
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 10));
    await this.persist();
  }

  snapshot(now = this.now()) {
    const currentWindow = this.currentWindow;
    const activePositions = this.state.positions.filter((position) =>
      ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
      && Number(position.remainingShares) > EPSILON);
    const floatingPnl = activePositions.reduce((sum, position) => {
      if (position.status !== 'OPEN') return sum;
      const quote = position.windowStart === currentWindow?.start
        ? this.freshQuote(position.side, now) : null;
      const bid = Number(quote?.bestBid);
      if (!Number.isFinite(bid)) return sum;
      return sum + bid * position.remainingShares - position.remainingCostBasis;
    }, 0);
    const unmarkedPositions = activePositions.filter((position) =>
      position.status === 'PENDING_RESOLUTION'
      || position.windowStart !== currentWindow?.start
      || !this.freshQuote(position.side, now));
    const closedCapital = STRATEGY.startingCapital + this.state.account.realizedPnl;
    const currentOrder = currentWindow?.orderId ? this.getOrder(currentWindow.orderId) : null;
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
    return {
      now,
      mode: 'PAPER ONLY',
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.persistenceError,
      strategy: {
        ...STRATEGY,
        execution: 'PAPER ONLY; no wallet signing or live order placement.',
        sizing: 'Each round starts at 200 shares. At realized round P&L <= -$300, increase to 400; at <= -$700, increase to 800 maximum. Hold until the round reaches +$300 and all positions are closed, then reset to 200.',
        progression: 'The round size is latched at each realized-loss threshold. Floating P&L does not trigger a tier. A recovered round closes at +$300 only after all its positions are closed; the next round starts at 200 shares.',
        settlement: 'Unfilled entry orders cancel at window end; open positions without TP wait for official market resolution.',
      },
      account: {
        startingCapital: STRATEGY.startingCapital,
        cash: this.state.account.cash,
        closedCapital,
        realizedPnl: this.state.account.realizedPnl,
        floatingPnl,
        estimatedEquity: unmarkedPositions.length ? null : this.state.account.cash
          + activePositions.reduce((sum, position) => {
            if (position.status === 'PENDING_RESOLUTION') return sum;
            const quote = position.windowStart === currentWindow?.start
              ? this.freshQuote(position.side, now) : null;
            return sum + (Number(quote?.bestBid) || 0) * position.remainingShares;
          }, 0),
        equityKnown: unmarkedPositions.length === 0,
        unmarkedPositions: unmarkedPositions.length,
        openPositions: activePositions.length,
        totalTrades: this.state.trades.length,
        wins: this.state.trades.filter((trade) => Number(trade.realizedPnl) > 0).length,
        losses: this.state.trades.filter((trade) => Number(trade.realizedPnl) < 0).length,
        fees: this.state.account.totalFees,
      },
      lossStreak: { ...this.state.lossStreak },
      round: { ...this.state.round, sharesPerEntry: this.state.round.sharesPerEntry || STRATEGY.baseShares },
      currentWindow: currentWindow ? {
        ...currentWindow,
        elapsedMs: Math.max(0, now - currentWindow.start),
        secondsRemaining: Math.max(0, Math.ceil((currentWindow.end - now) / 1000)),
        order: currentOrder,
        quotes,
      } : null,
      marketFeed: { ...this.state.marketFeed },
      positions: activePositions.map((position) => ({ ...position })),
      orders: this.state.orders.slice(0, 100),
      trades: this.state.trades.slice(0, 100),
      completedRounds: this.state.completedRounds.slice(0, 100),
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
  BtcLimitMartingaleBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAME,
  initialState,
  quoteFromBook,
  normalizeLevels,
  calculateLossStreak,
};
