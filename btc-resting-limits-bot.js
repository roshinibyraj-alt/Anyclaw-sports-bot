'use strict';

// Paper-only BTC five-minute resting-limit strategies, run side by side with
// separate accounts. Market discovery and the CLOB book/stream come from MarketBot.
const { BtcLimitMartingaleBot: MarketBot } = require('./btc-limit-martingale-bot');
const { feeScheduleFor, takerFeePerShare } = require('./btc-volatility-edge-strategy');

const WINDOW_MS = 300_000;
const CANCEL_AFTER_MS = 180_000;
const PLACE_WITHIN_MS = 30_000;
const SHARES = 300;
const STARTING_CAPITAL = 10_000;
const EPS = 1e-8;
const SIDES = ['UP', 'DOWN'];
const MAX_TRADES = 5000;
const MAX_WINDOWS = 300;
const MAX_POSITIONS = 500;

const PLANS = Object.freeze([
  Object.freeze({ key: 's25', name: 'Strategy 1 · buy $0.25', entry: 0.25, takeProfit: 0.35, stop: 0.15 }),
  Object.freeze({ key: 's40', name: 'Strategy 2 · buy $0.40', entry: 0.40, takeProfit: 0.52, stop: 0.30 }),
]);

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-resting-limits-paper-v1',
  name: 'BTC 5m · two resting-limit strategies',
  mode: 'PAPER ONLY',
  signalSource: 'Polymarket CLOB UP/DOWN order books',
  sharesPerOrder: SHARES,
  startingCapitalPerStrategy: STARTING_CAPITAL,
  cancelAfterMs: CANCEL_AFTER_MS,
  plans: PLANS,
  entryRule: 'At window open each strategy rests a 300-share buy on UP and on DOWN. A buy fills once the best ask is at or below its limit: at the limit if it was resting, or immediately at the visible ask prices with a taker fee if the price was already there when placed. Unfilled buys cancel at 3:00. When one side fills, that strategy cancels its other side, so each strategy enters at most once per window.',
  exitRule: 'A resting sell at the target fills once the best bid is at or above it. A best bid at or below the stop sells into visible bids with a taker fee. Otherwise the position settles with the market.',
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
    fills: 0,
    cancelled: 0,
    wins: 0,
    losses: 0,
    takeProfits: 0,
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
    accounts: Object.fromEntries(PLANS.map((plan) => [plan.key, newAccount()])),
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

class BtcRestingLimitsBot extends MarketBot {
  constructor(options = {}) {
    super({ ...options, windowMs: WINDOW_MS, pollIntervalMs: options.pollIntervalMs || 500 });
    this.state = createState(this.now(), options.historyReset || null);
    this.dirty = true;
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
        || !PLANS.every((plan) => Number.isFinite(Number(saved.accounts?.[plan.key]?.cash)))) {
        throw new Error('The saved ledger does not match the resting-limit strategies; it was left untouched.');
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
        orders: PLANS.flatMap((plan) => SIDES.map((side) => ({
          plan: plan.key,
          side,
          limitPrice: plan.entry,
          shares: SHARES,
          status: 'WAITING',
          placedAt: null,
          filledAt: null,
          note: null,
        }))),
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
    this.expireOrders(window, now);
    if (!this.windowHasLiveMarket(window)) return;
    for (const order of window.orders) {
      const quote = this.usableQuote(order.side, now);
      if (order.status === 'WAITING') this.placeOrder(window, order, quote, now);
      else if (order.status === 'RESTING') this.fillOrder(window, order, quote, now);
    }
    for (const position of this.state.positions) {
      if (position.status === 'OPEN' && position.windowStart === window.start) {
        this.managePosition(position, now);
      }
    }
  }

  expireOrders(window, now) {
    const elapsed = now - window.start;
    this.cancelOtherSides(window);
    for (const order of window.orders) {
      if (order.status === 'WAITING' && elapsed >= PLACE_WITHIN_MS) {
        order.status = 'SKIPPED';
        order.note = 'Not placed: bot or market data was not ready in the first 30 seconds.';
        this.dirty = true;
      } else if (order.status === 'RESTING' && elapsed >= CANCEL_AFTER_MS) {
        this.cancelOrder(order, 'Not filled within 3 minutes.');
      }
    }
  }

  cancelOrder(order, note) {
    order.status = 'CANCELLED';
    order.note = note;
    this.state.accounts[order.plan].cancelled += 1;
    this.dirty = true;
  }

  // One cancels the other: a strategy's first fill ends its buying for the window.
  cancelOtherSides(window) {
    const filled = new Set(window.orders.filter((o) => o.status === 'FILLED').map((o) => o.plan));
    for (const order of window.orders) {
      if (filled.has(order.plan) && ['WAITING', 'RESTING'].includes(order.status)) {
        this.cancelOrder(order, 'Other side filled first.');
      }
    }
  }

  reservedCash(planKey) {
    const window = this.currentWindow;
    return (window?.orders || [])
      .filter((order) => order.plan === planKey && order.status === 'RESTING')
      .reduce((sum, order) => sum + order.shares * order.limitPrice, 0);
  }

  placeOrder(window, order, quote, now) {
    if (now - window.start >= PLACE_WITHIN_MS || quote?.bestAsk == null) return;
    const available = this.state.accounts[order.plan].cash - this.reservedCash(order.plan);
    if (available + EPS < order.shares * order.limitPrice) {
      order.status = 'SKIPPED';
      order.note = 'Not enough paper cash.';
    } else {
      order.status = 'RESTING';
      order.placedAt = now;
      if (quote.bestAsk <= order.limitPrice + EPS) this.executeBuy(window, order, quote, now, true);
    }
    this.dirty = true;
  }

  fillOrder(window, order, quote, now) {
    if (quote?.bestAsk == null || quote.updatedAt < order.placedAt
      || quote.bestAsk > order.limitPrice + EPS) return;
    this.executeBuy(window, order, quote, now, false);
  }

  // Price paid by an order that crosses on arrival: visible asks up to the limit,
  // with any size beyond them filled at the limit itself.
  marketableFill(order, quote) {
    const schedule = feeScheduleFor(this.market);
    let levels = (this.books[order.side]?.asks || [])
      .filter((level) => level.price <= order.limitPrice + EPS && level.price >= quote.bestAsk - EPS);
    if (!levels.length) levels = [{ price: quote.bestAsk, size: order.shares }];
    let remaining = order.shares;
    let cost = 0;
    let fee = 0;
    for (const level of [...levels, { price: order.limitPrice, size: order.shares }]) {
      const shares = Math.min(remaining, Number(level.size));
      if (!(shares > EPS)) continue;
      cost += shares * level.price;
      fee += shares * takerFeePerShare(level.price, schedule);
      remaining -= shares;
    }
    return { price: round(cost / order.shares), fee: round(fee, 5) };
  }

  executeBuy(window, order, quote, now, marketable) {
    const account = this.state.accounts[order.plan];
    const { price, fee } = marketable
      ? this.marketableFill(order, quote) : { price: order.limitPrice, fee: 0 };
    const cost = order.shares * price;
    order.status = 'FILLED';
    order.filledAt = now;
    account.cash = round(account.cash - cost - fee);
    account.fills += 1;
    this.cancelOtherSides(window);
    this.state.positions.unshift({
      id: `${order.plan}-${window.start}-${order.side}`,
      plan: order.plan,
      side: order.side,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      status: 'OPEN',
      shares: order.shares,
      remainingShares: order.shares,
      entryPrice: price,
      proceeds: 0,
      fees: fee,
      stopTriggeredAt: null,
      stopConsumed: {},
      openedAt: now,
    });
    this.log('BUY_FILLED', {
      plan: order.plan, side: order.side, price, fee, shares: order.shares, observedAsk: quote.bestAsk,
    });
  }

  managePosition(position, now) {
    const plan = PLANS.find((item) => item.key === position.plan);
    const quote = this.usableQuote(position.side, now);
    if (quote?.bestBid == null) return;
    if (!position.stopTriggeredAt) {
      if (quote.bestBid >= plan.takeProfit - EPS) {
        position.proceeds = round(position.remainingShares * plan.takeProfit);
        this.state.accounts[plan.key].cash = round(this.state.accounts[plan.key].cash + position.proceeds);
        position.remainingShares = 0;
        this.closePosition(position, 'TAKE_PROFIT', now);
        return;
      }
      if (quote.bestBid > plan.stop + EPS) return;
      position.stopTriggeredAt = now;
      this.log('STOP_TRIGGERED', { plan: plan.key, side: position.side, bestBid: quote.bestBid });
    }
    this.sellStop(position, quote, now);
  }

  sellStop(position, quote, now) {
    const account = this.state.accounts[position.plan];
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
    const account = this.state.accounts[position.plan];
    const pnl = round(position.proceeds - position.fees - position.shares * position.entryPrice);
    const exitPrice = round(position.proceeds / position.shares);
    Object.assign(position, { status: 'CLOSED', remainingShares: 0 });
    account.realizedPnl = round(account.realizedPnl + pnl);
    account.fees = round(account.fees + position.fees, 5);
    if (pnl > EPS) account.wins += 1;
    else if (pnl < -EPS) account.losses += 1;
    if (reason === 'TAKE_PROFIT') account.takeProfits += 1;
    else if (reason === 'STOP_LOSS') account.stops += 1;
    else account.settlements += 1;
    this.state.trades.unshift({
      id: position.id,
      plan: position.plan,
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
    this.log('POSITION_CLOSED', { plan: position.plan, side: position.side, reason, exitPrice, pnl });
  }

  finalizePositionResolution(position, winner, now) {
    const won = position.side === winner;
    const payout = won ? position.remainingShares : 0;
    const account = this.state.accounts[position.plan];
    account.cash = round(account.cash + payout);
    position.proceeds = round(position.proceeds + payout);
    this.closePosition(position, won ? 'SETTLEMENT_WIN' : 'SETTLEMENT_LOSS', now, winner);
  }

  finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (window.closedAt || now < window.end) continue;
      for (const order of window.orders) {
        if (order.status === 'RESTING') this.cancelOrder(order, 'Window ended.');
        else if (order.status === 'WAITING') order.status = 'SKIPPED';
      }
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
      this.expireOrders(window, now);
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
    const resting = window.orders.filter((order) => order.status === 'RESTING').length;
    const left = Math.ceil((window.start + CANCEL_AFTER_MS - now) / 1000);
    return left > 0
      ? `${resting} buy order(s) resting · unfilled orders cancel in ${left}s.`
      : 'Unfilled buys cancelled · open positions are still managed.';
  }

  snapshot(now = this.now()) {
    const window = this.currentWindow;
    const quotes = Object.fromEntries(SIDES.map((side) => {
      const quote = this.windowHasLiveMarket(window) ? this.freshQuote(side, now) : null;
      return [side, { bestBid: quote?.bestBid ?? null, bestAsk: quote?.bestAsk ?? null }];
    }));
    const strategies = PLANS.map((plan) => {
      const account = this.state.accounts[plan.key];
      let floatingPnl = 0;
      let openValue = 0;
      let unpriced = 0;
      const positions = this.state.positions
        .filter((item) => item.plan === plan.key && item.status !== 'CLOSED')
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
          return { ...visible, markBid: bid, floatingPnl: pnl };
        });
      const closed = account.takeProfits + account.stops + account.settlements;
      return {
        ...plan,
        account: {
          ...account,
          floatingPnl: round(floatingPnl, 2),
          unpricedPositions: unpriced,
          equity: round(account.cash + openValue, 2),
          closedTrades: closed,
          winRate: closed ? round(account.wins / closed * 100, 1) : null,
        },
        orders: (window?.orders || []).filter((order) => order.plan === plan.key),
        positions,
        trades: this.state.trades.filter((trade) => trade.plan === plan.key).slice(0, 30),
      };
    });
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
      strategies,
      historyReset: this.state.historyReset,
      persistence: { ...this.state.persistence },
      events: this.state.events.slice(0, 30),
    };
  }
}

BtcRestingLimitsBot.STRATEGY = STRATEGY;

module.exports = BtcRestingLimitsBot;
