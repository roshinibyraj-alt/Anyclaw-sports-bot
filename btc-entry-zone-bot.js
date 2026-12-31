'use strict';

// Paper-only BTC fifteen-minute $0.90 resting-limit strategy. Market discovery and the CLOB book/stream come from MarketBot.
const { BtcLimitMartingaleBot: MarketBot } = require('./btc-limit-martingale-bot');
const { feeScheduleFor, takerFeePerShare } = require('./btc-volatility-edge-strategy');

const WINDOW_MS = 900_000;
const SHARES = 300;
const STARTING_CAPITAL = 10_000;
const TRIGGER = 0.90;
const LIMIT = 0.90;
const STOP = 0.80;
const ENTRY_CUTOFF_MS = 810_000;
const ENTRY_DELAY_MS = 360_000;
const EPS = 1e-8;
const SIDES = ['UP', 'DOWN'];
const MAX_TRADES = 5000;
const MAX_WINDOWS = 300;
const MAX_POSITIONS = 500;

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc15m-limit-090-paper-v1',
  name: 'BTC 15m · $0.90 limit buy',
  mode: 'PAPER ONLY',
  signalSource: 'Polymarket CLOB UP/DOWN order books',
  shares: SHARES,
  startingCapital: STARTING_CAPITAL,
  trigger: TRIGGER,
  limitPrice: LIMIT,
  stop: STOP,
  entryCutoffMs: ENTRY_CUTOFF_MS,
  entryDelayMs: ENTRY_DELAY_MS,
  takeProfit: 1,
  entryRule: 'When a side\'s best ask is $0.90 or higher, a $0.90 limit buy for 300 shares is placed. It is filled on a later book update whose mid price is $0.90 or below. One UP and one DOWN entry per window, none in the first 6 minutes or from 13:30.',
  exitRule: 'The stop is $0.80 from the fill. A best bid at or below the stop sells into visible bids. Otherwise the position is held to market settlement, where a winning share pays $1. The resting buy has no fee; a stop pays the taker fee.',
  paperOnly: true,
  liveOrderSubmission: false,
});

const round = (value, places = 6) => {
  const scale = 10 ** places;
  return Math.round((Number(value) + Number.EPSILON) * scale) / scale;
};

function newAccount() {
  return {
    startingCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    realizedPnl: 0,
    fees: 0,
    entries: 0,
    wins: 0,
    losses: 0,
    stops: 0,
    settlements: 0,
  };
}

function createState(now, historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'running',
    statusMessage: 'Waiting for the next BTC fifteen-minute market.',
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
        throw new Error('The saved ledger does not match the entry-zone strategy; it was left untouched.');
      }
      this.state = saved;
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
      window = {
        start,
        end: start + WINDOW_MS,
        marketId: null,
        marketSlug: null,
        marketTitle: null,
        status: 'WAITING_FOR_MARKET',
        closedAt: null,
        orders: {},
      };
      this.state.windows.push(window);
      this.state.windows = this.state.windows.slice(-MAX_WINDOWS);
      this.log('WINDOW_STARTED', { windowStart: start });
    }
    this.state.currentWindowStart = start;
    return window;
  }

  windowHasLiveMarket(window) {
    return Boolean(window?.marketId && this.market && this.market.start === window.start
      && this.streamMarketId === window.marketId);
  }

  // A crossed book is a half-applied update, so it cannot confirm anything.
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
    if (!window || window.closedAt || now >= window.end) return;
    if (!this.windowHasLiveMarket(window)) return;
    for (const side of SIDES) this.tryOrder(window, side, now);
    for (const position of this.state.positions) {
      if (position.status === 'OPEN' && position.windowStart === window.start) {
        this.managePosition(position, now);
      }
    }
  }

  // Trigger places a resting buy; only a later book update can fill it.
  tryOrder(window, side, now) {
    if (now - window.start < ENTRY_DELAY_MS || now - window.start >= ENTRY_CUTOFF_MS) return;
    const quote = this.usableQuote(side, now);
    if (!quote) return;
    const order = window.orders[side];
    if (!order) {
      if (quote.bestAsk == null || quote.bestAsk < TRIGGER - EPS) return;
      window.orders[side] = { status: 'RESTING', price: LIMIT, placedAt: now, bookAt: quote.updatedAt };
      this.log('LIMIT_PLACED', { side, price: LIMIT, observedAsk: quote.bestAsk });
      return;
    }
    if (order.status !== 'RESTING' || !(quote.updatedAt > order.bookAt)) return;
    if (quote.bestBid == null || quote.bestAsk == null) return;
    const mid = round((quote.bestBid + quote.bestAsk) / 2);
    if (mid > LIMIT + EPS) return;
    const account = this.state.account;
    if (account.cash + EPS < SHARES * LIMIT) return;
    order.status = 'FILLED';
    order.filledAt = now;
    account.cash = round(account.cash - SHARES * LIMIT);
    account.entries += 1;
    this.state.positions.unshift({
      id: `${window.start}-${side}`,
      side,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      status: 'OPEN',
      shares: SHARES,
      remainingShares: SHARES,
      entryPrice: LIMIT,
      proceeds: 0,
      fees: 0,
      stopTriggeredAt: null,
      stopConsumed: {},
      openedAt: now,
    });
    this.log('BUY_FILLED', { side, price: LIMIT, shares: SHARES, mid });
  }

  managePosition(position, now) {
    const quote = this.usableQuote(position.side, now);
    if (quote?.bestBid == null) return;
    if (!position.stopTriggeredAt) {
      if (quote.bestBid > STOP + EPS) return;
      position.stopTriggeredAt = now;
      this.log('STOP_TRIGGERED', { side: position.side, stop: STOP, bestBid: quote.bestBid });
    }
    this.sellStop(position, quote, now);
  }

  sellStop(position, quote, now) {
    const account = this.state.account;
    const schedule = feeScheduleFor(this.market);
    for (const level of this.books[position.side]?.bids || []) {
      if (position.remainingShares <= EPS) break;
      const price = Number(level.price);
      if (price > quote.bestBid + EPS) continue;
      const used = Number(position.stopConsumed[price]) || 0;
      const shares = Math.min(position.remainingShares, Number(level.size) - used);
      if (!(shares > EPS)) continue;
      const fee = round(shares * takerFeePerShare(price, schedule), 5);
      position.stopConsumed[price] = used + shares;
      position.remainingShares = round(position.remainingShares - shares);
      position.proceeds = round(position.proceeds + shares * price);
      position.fees = round(position.fees + fee, 5);
      account.cash = round(account.cash + shares * price - fee);
      this.dirty = true;
    }
    if (position.remainingShares <= EPS) this.closePosition(position, 'STOP_LOSS', now);
  }

  closePosition(position, reason, now, winner = null) {
    const account = this.state.account;
    const pnl = round(position.proceeds - position.fees - position.shares * position.entryPrice);
    const exitPrice = round(position.proceeds / position.shares);
    Object.assign(position, { status: 'CLOSED', remainingShares: 0 });
    account.realizedPnl = round(account.realizedPnl + pnl);
    account.fees = round(account.fees + position.fees, 5);
    if (pnl > EPS) account.wins += 1;
    else if (pnl < -EPS) account.losses += 1;
    if (reason === 'STOP_LOSS') account.stops += 1;
    else account.settlements += 1;
    this.state.trades.unshift({
      id: position.id,
      side: position.side,
      windowStart: position.windowStart,
      shares: position.shares,
      entryPrice: position.entryPrice,
      exitPrice,
      reason,
      winner,
      fees: position.fees,
      pnl,
      openedAt: position.openedAt,
      closedAt: now,
    });
    this.state.trades.length = Math.min(this.state.trades.length, MAX_TRADES);
    this.log('POSITION_CLOSED', { side: position.side, reason, exitPrice, pnl });
  }

  finalizePositionResolution(position, winner, now) {
    const won = position.side === winner;
    const payout = won ? position.remainingShares : 0;
    const account = this.state.account;
    account.cash = round(account.cash + payout);
    position.proceeds = round(position.proceeds + payout);
    this.closePosition(position, won ? 'SETTLEMENT_WIN' : 'SETTLEMENT_LOSS', now, winner);
  }

  finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (window.closedAt || now < window.end) continue;
      for (const position of this.state.positions) {
        if (position.windowStart === window.start && position.status === 'OPEN') {
          position.status = 'PENDING_RESOLUTION';
        }
      }
      window.closedAt = now;
      this.dirty = true;
    }
    // Closed positions live on in the trade history.
    if (this.state.positions.length > MAX_POSITIONS) {
      this.state.positions = this.state.positions.filter((item, index) =>
        item.status !== 'CLOSED' || index < MAX_POSITIONS);
    }
  }

  async tick(now = this.now()) {
    if (this.busy) return this.snapshot(now);
    this.busy = true;
    try {
      this.finishExpiredWindows(now);
      const window = this.getOrCreateWindow(Math.floor(now / WINDOW_MS) * WINDOW_MS);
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
    if (!this.windowHasLiveMarket(window)) {
      return window.marketError || 'Waiting for the current BTC fifteen-minute market.';
    }
    const filled = SIDES.filter((side) => window.orders[side]?.status === 'FILLED');
    const resting = SIDES.filter((side) => window.orders[side]?.status === 'RESTING');
    const bought = filled.length ? `${filled.join(' and ')} bought this window. ` : '';
    if (now - window.start >= ENTRY_CUTOFF_MS) return `${bought}Entries are closed for this window.`;
    const wait = Math.ceil((window.start + ENTRY_DELAY_MS - now) / 1000);
    if (wait > 0) return `No entry for another ${wait}s.`;
    if (resting.length) return `${bought}$0.90 limit resting on ${resting.join(' and ')}.`;
    if (filled.length === SIDES.length) return bought.trim();
    return `${bought}Watching for an ask of $0.90 or higher.`;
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
    let unpriced = 0;
    const positions = this.state.positions
      .filter((item) => item.status !== 'CLOSED')
      .map((position) => {
        const bid = position.windowStart === window?.start && position.status === 'OPEN'
          ? quotes[position.side].bestBid : null;
        const cost = position.remainingShares * position.entryPrice;
        const pnl = bid == null ? null : round(position.remainingShares * bid - cost, 2);
        if (pnl == null) {
          unpriced += 1;
          openValue += cost;
        } else {
          floatingPnl += pnl;
          openValue += cost + pnl;
        }
        const { stopConsumed, ...visible } = position;
        return { ...visible, markBid: bid, floatingPnl: pnl, stopPrice: STOP };
      });
    const closed = account.stops + account.settlements;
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
        quotes,
        orders: SIDES.filter((side) => window.orders[side]).map((side) => {
          const order = window.orders[side];
          const expired = order.status === 'RESTING' && now - window.start >= ENTRY_CUTOFF_MS;
          return { side, price: order.price, status: expired ? 'CANCELLED' : order.status, placedAt: order.placedAt };
        }),
      } : null,
      account: {
        ...account,
        floatingPnl: round(floatingPnl, 2),
        unpricedPositions: unpriced,
        equity: round(account.cash + openValue, 2),
        closedTrades: closed,
        winRate: closed ? round(account.wins / closed * 100, 1) : null,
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
