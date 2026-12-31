'use strict';

// Paper-only BTC five-minute entry-zone strategy. Market discovery and the CLOB book/stream come from MarketBot.
const { BtcLimitMartingaleBot: MarketBot } = require('./btc-limit-martingale-bot');
const { feeScheduleFor, takerFeePerShare } = require('./btc-volatility-edge-strategy');

const WINDOW_MS = 300_000;
const SHARES = 300;
const STARTING_CAPITAL = 10_000;
const ENTRY_MIN = 0.83;
const ENTRY_MAX = 0.85;
const STOP = 0.69;
const EARLY_STOP = 0.55;
const EARLY_STOP_MS = 30_000;
const ENTRY_DELAY_MS = 70_000;
const EPS = 1e-8;
const SIDES = ['UP', 'DOWN'];
const MAX_TRADES = 5000;
const MAX_WINDOWS = 300;
const MAX_POSITIONS = 500;

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-entry-zone-083-085-paper-v1',
  name: 'BTC 5m · entry zone $0.83–$0.85',
  mode: 'PAPER ONLY',
  signalSource: 'Polymarket CLOB UP/DOWN order books',
  shares: SHARES,
  startingCapital: STARTING_CAPITAL,
  entryMin: ENTRY_MIN,
  entryMax: ENTRY_MAX,
  stop: STOP,
  earlyStop: EARLY_STOP,
  earlyStopMs: EARLY_STOP_MS,
  entryDelayMs: ENTRY_DELAY_MS,
  takeProfit: 1,
  entryRule: 'Buy 300 shares of the first side whose best ask is from $0.83 to $0.85, from 70 seconds into the window. One trade per window.',
  exitRule: 'For the first 30 seconds after the buy the stop is $0.55, then $0.69. A best bid at or below the stop sells into visible bids. Otherwise the position is held to market settlement, where a winning share pays $1. Taker fees apply to the buy and to a stop.',
  paperOnly: true,
  liveOrderSubmission: false,
});

const stopFor = (position, now) => (now - position.openedAt < EARLY_STOP_MS ? EARLY_STOP : STOP);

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
        entry: null,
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
    for (const side of SIDES) this.tryEntry(window, side, now);
    for (const position of this.state.positions) {
      if (position.status === 'OPEN' && position.windowStart === window.start) {
        this.managePosition(position, now);
      }
    }
  }

  // Visible asks up to the top of the zone, with any size beyond them at $0.85.
  buyPrice(side, bestAsk) {
    const schedule = feeScheduleFor(this.market);
    let levels = (this.books[side]?.asks || [])
      .filter((level) => level.price >= bestAsk - EPS && level.price <= ENTRY_MAX + EPS);
    if (!levels.length) levels = [{ price: bestAsk, size: SHARES }];
    let remaining = SHARES;
    let cost = 0;
    let fee = 0;
    for (const level of [...levels, { price: ENTRY_MAX, size: SHARES }]) {
      const shares = Math.min(remaining, Number(level.size));
      if (!(shares > EPS)) continue;
      cost += shares * level.price;
      fee += shares * takerFeePerShare(level.price, schedule);
      remaining -= shares;
    }
    return { price: round(cost / SHARES), fee: round(fee, 5) };
  }

  tryEntry(window, side, now) {
    if (window.entry || now - window.start < ENTRY_DELAY_MS) return;
    const ask = this.usableQuote(side, now)?.bestAsk;
    if (ask == null || ask < ENTRY_MIN - EPS || ask > ENTRY_MAX + EPS) return;
    const account = this.state.account;
    const { price, fee } = this.buyPrice(side, ask);
    if (account.cash + EPS < SHARES * price + fee) return;
    window.entry = { side, price, at: now };
    account.cash = round(account.cash - SHARES * price - fee);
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
      entryPrice: price,
      proceeds: 0,
      fees: fee,
      stopTriggeredAt: null,
      stopConsumed: {},
      openedAt: now,
    });
    this.log('BUY_FILLED', { side, price, fee, shares: SHARES, observedAsk: ask });
  }

  managePosition(position, now) {
    const quote = this.usableQuote(position.side, now);
    if (quote?.bestBid == null) return;
    if (!position.stopTriggeredAt) {
      const stop = stopFor(position, now);
      if (quote.bestBid > stop + EPS) return;
      position.stopTriggeredAt = now;
      this.log('STOP_TRIGGERED', { side: position.side, stop, bestBid: quote.bestBid });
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
      return window.marketError || 'Waiting for the current BTC five-minute market.';
    }
    if (window.entry) return `${window.entry.side} bought this window.`;
    const wait = Math.ceil((window.start + ENTRY_DELAY_MS - now) / 1000);
    if (wait > 0) return `No entry for another ${wait}s.`;
    return 'Watching for an ask from $0.83 to $0.85.';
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
        return { ...visible, markBid: bid, floatingPnl: pnl, stopPrice: stopFor(position, now) };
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
