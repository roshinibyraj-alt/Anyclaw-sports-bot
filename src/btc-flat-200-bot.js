'use strict';

const path = require('node:path');
const { CalibratedBot } = require('./calibrated-bot');

const STRATEGY = Object.freeze({
  id: 'anyclaw-polymarket-btc5m-limit70-tp99-flat200-v1',
  name: 'BTC 5m · $0.70 resting entry · flat 200 shares',
  mode: 'PAPER',
  timeframes: ['5m'],
  windowMs: 300_000,
  pollingMs: 1000,
  quoteMaxAgeMs: 10_000,
  entryCheckAfterMs: 60_000,
  qualifyingAsk: 0.70,
  entryLimit: 0.70,
  fillAsk: 0.69,
  shares: 200,
  takeProfitBid: 0.99,
  takeProfitPayout: 1,
  startingCapital: 1000,
  fees: 0,
  marketDiscoveryRetryMs: 2000,
  bookRefreshMs: 5000,
  resolutionPollMs: 5000,
  equitySampleMs: 30_000,
});

const RESET_REQUEST_ID = 'anyclaw-polymarket-btc5m-flat-200-reset-20261215-v1';
const EPSILON = 1e-8;

function emptyAccount(now = Date.now()) {
  return {
    initialCapital: STRATEGY.startingCapital,
    cash: STRATEGY.startingCapital,
    positions: [],
    history: [],
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital, settledBalance: STRATEGY.startingCapital }],
  };
}

function shareRound(value) {
  return Math.floor((Number(value) + Number.EPSILON) * 100) / 100;
}

class BtcFlat200Bot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.marketDiscoveryRetryMs = STRATEGY.marketDiscoveryRetryMs;
    this.bookRefreshMs = STRATEGY.bookRefreshMs;
    this.equitySampleMs = STRATEGY.equitySampleMs;
    this.resolutionPollMs = STRATEGY.resolutionPollMs;
    this.accounts = { '5m': emptyAccount(this.now()) };
    this.windowOrders = {};
    this.depthStates = {};
    this.historyResetRequestId = RESET_REQUEST_ID;
    this.ledgerReset = null;
  }

  fresh(quote, market, side, now) {
    return quote?.tokenId === market.tokens[side]
      && quote.updatedAt <= now && now - quote.updatedAt <= STRATEGY.quoteMaxAgeMs
      && quote.exchangeAt <= now && now - quote.exchangeAt <= STRATEGY.quoteMaxAgeMs;
  }

  depthFor(market, side, bookSide, quote) {
    const key = `${market.start}:${side}:${bookSide}`;
    let depth = this.depthStates[key];
    if (!depth) {
      const prefix = `${market.start}:`;
      for (const oldKey of Object.keys(this.depthStates)) {
        if (!oldKey.startsWith(prefix)) delete this.depthStates[oldKey];
      }
      depth = this.depthStates[key] = { at: 0, levels: {} };
    }
    if (Number(quote.exchangeAt) > depth.at) {
      const next = {};
      for (const level of quote[bookSide] || []) {
        const price = String(level.price);
        const size = Math.max(0, Number(level.size) || 0);
        const old = depth.levels[price];
        next[price] = {
          seen: size,
          available: old
            ? Math.min(size, old.available + Math.max(0, size - old.seen))
            : size,
        };
      }
      depth.at = Number(quote.exchangeAt);
      depth.levels = next;
    }
    return (quote[bookSide] || []).map(level => ({
      ...level,
      availableSize: depth.levels[String(level.price)]?.available || 0,
    }));
  }

  setStatus(record, status, decision, extra = {}) {
    record.status = status;
    record.decision = { at: this.now(), decision, ...extra };
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    const account = this.accounts[timeframe];
    if (timeframe !== '5m' || !record || !market || !account) return;

    const key = String(market.start);
    const orderCutoff = now - 60 * 60_000;
    for (const [oldKey, oldOrder] of Object.entries(this.windowOrders)) {
      if (Number(oldOrder.windowEnd) < orderCutoff) delete this.windowOrders[oldKey];
    }
    const order = this.windowOrders[key];
    if (now >= market.end) {
      if (order && ['RESTING', 'PARTIALLY_FILLED'].includes(order.status)) {
        order.status = order.filledShares > 0 ? 'CANCELED_PARTIAL' : 'CANCELED';
        order.canceledAt = now;
        order.remainingShares = 0;
        this.dirty = true;
      }
      this.setStatus(record, 'Window ended; waiting for settlement.', 'WINDOW_CLOSED');
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      this.setStatus(record, 'Market is not accepting orders.', 'MARKET_CLOSED');
      return;
    }

    let entryOrder = order;
    const position = account.positions.find(item => Number(item.windowStart) === Number(market.start));
    if (entryOrder && ['RESTING', 'PARTIALLY_FILLED'].includes(entryOrder.status)) {
      const side = entryOrder.side;
      const quote = record.quotes[side];
      if (this.fresh(quote, market, side, now)
        && Number(quote.bestAsk) <= STRATEGY.fillAsk + EPSILON) {
        const asks = this.depthFor(market, side, 'asks', quote)
          .filter(level => Number(level.price) <= STRATEGY.fillAsk + EPSILON
            && Number(level.availableSize) > EPSILON);
        const available = asks.reduce((sum, level) => sum + Number(level.availableSize), 0);
        const affordable = shareRound(Math.max(0, account.cash) / STRATEGY.entryLimit);
        let toFill = Math.min(entryOrder.remainingShares, available, affordable);
        let filled = 0;
        for (const level of asks) {
          if (toFill <= EPSILON) break;
          const size = Number(level.availableSize);
          const shares = Math.min(toFill, size);
          const levelState = this.depthStates[`${market.start}:${side}:asks`].levels[String(level.price)];
          levelState.available = Math.max(0, levelState.available - shares);
          filled += shares;
          toFill -= shares;
        }
        if (filled > EPSILON) {
          const cost = filled * STRATEGY.entryLimit;
          let active = position || account.positions.find(item => item.orderId === entryOrder.id);
          if (!active) {
            active = {
              id: entryOrder.id.replace('order', 'position'),
              strategyId: STRATEGY.id,
              timeframe: '5m',
              marketId: market.id,
              marketSlug: market.slug,
              title: market.title,
              tokenId: market.tokens[side],
              side,
              windowStart: market.start,
              windowEnd: market.end,
              initialShares: 0,
              shares: 0,
              cost: 0,
              remainingCostBasis: 0,
              averageEntryPrice: STRATEGY.entryLimit,
              entryPrice: STRATEGY.entryLimit,
              entryFees: 0,
              exitFees: 0,
              fees: 0,
              feeRate: 0,
              feeExponent: 1,
              proceeds: 0,
              realizedPnl: 0,
              takeProfitShares: 0,
              takeProfitProceeds: 0,
              exitFills: [],
              openedAt: now,
              status: 'OPEN',
              mark: null,
            };
            account.positions.unshift(active);
          }
          active.initialShares += filled;
          active.shares += filled;
          active.cost += cost;
          active.remainingCostBasis += cost;
          account.cash -= cost;
          entryOrder.filledShares += filled;
          entryOrder.remainingShares = Math.max(0, entryOrder.requestedShares - entryOrder.filledShares);
          entryOrder.status = entryOrder.remainingShares <= EPSILON ? 'FILLED' : 'PARTIALLY_FILLED';
          entryOrder.lastFillAt = now;
          entryOrder.fills.push({ at: now, shares: filled, price: STRATEGY.entryLimit });
          this.log(`BTC 5m ${side}: filled ${filled.toFixed(2)} shares at $0.70; no fees.`);
          this.dirty = true;
        }
      }
    }

    const activePosition = account.positions.find(item => Number(item.windowStart) === Number(market.start));
    if (activePosition?.shares > EPSILON) {
      const quote = record.quotes[activePosition.side];
      if (this.fresh(quote, market, activePosition.side, now)
        && Number(quote.bestBid) + EPSILON >= STRATEGY.takeProfitBid) {
        const bids = this.depthFor(market, activePosition.side, 'bids', quote)
          .filter(level => Number(level.price) + EPSILON >= STRATEGY.takeProfitBid
            && Number(level.availableSize) > EPSILON);
        let remaining = activePosition.shares;
        let filled = 0;
        for (const level of bids) {
          if (remaining <= EPSILON) break;
          const amount = Math.min(remaining, Number(level.availableSize));
          const levelState = this.depthStates[
            `${market.start}:${activePosition.side}:bids`
          ].levels[String(level.price)];
          levelState.available = Math.max(0, levelState.available - amount);
          filled += amount;
          remaining -= amount;
        }
        if (filled > EPSILON) {
          const proceeds = filled * STRATEGY.takeProfitPayout;
          const basis = activePosition.averageEntryPrice * filled;
          activePosition.shares = Math.max(0, activePosition.shares - filled);
          activePosition.remainingCostBasis = Math.max(0, activePosition.remainingCostBasis - basis);
          activePosition.proceeds += proceeds;
          activePosition.takeProfitShares += filled;
          activePosition.takeProfitProceeds += proceeds;
          activePosition.realizedPnl += proceeds - basis;
          activePosition.takeProfitHit = true;
          activePosition.updatedAt = now;
          account.cash += proceeds;
          if (activePosition.shares <= EPSILON) {
            activePosition.shares = 0;
            activePosition.closedAt = now;
            activePosition.exitPrice = STRATEGY.takeProfitPayout;
            activePosition.payout = activePosition.proceeds;
            activePosition.pnl = activePosition.proceeds - activePosition.cost;
            activePosition.realizedPnl = activePosition.pnl;
            activePosition.status = 'TAKE_PROFIT';
            activePosition.shares = activePosition.initialShares;
            account.positions = account.positions.filter(item => item.id !== activePosition.id);
            account.history.unshift(activePosition);
          }
          this.log(`BTC 5m ${activePosition.side}: sold ${filled.toFixed(2)} shares at $1.00 payout; no fees.`);
          this.dirty = true;
        }
      }
      this.setStatus(record, 'Position open; take-profit at $0.99 or settlement.', 'HOLD_POSITION');
      return;
    }

    if (entryOrder && ['RESTING', 'PARTIALLY_FILLED'].includes(entryOrder.status)) {
      this.setStatus(record, `Resting ${entryOrder.side} buy at $0.70 (${entryOrder.status}).`,
        'RESTING_ENTRY', { order: entryOrder });
      return;
    }
    if ([...account.positions, ...account.history].some(item => Number(item.windowStart) === Number(market.start))) {
      this.setStatus(record, 'This window already has a completed position.', 'WINDOW_ALREADY_TRADED');
      return;
    }
    if (entryOrder) {
      this.setStatus(record, `Window entry finished: ${entryOrder.status}.`, entryOrder.status, { order: entryOrder });
      return;
    }
    if (now < Number(market.start) + STRATEGY.entryCheckAfterMs) {
      this.setStatus(record, 'Waiting until one minute after the window opens.', 'ENTRY_WAIT');
      return;
    }

    const sides = ['UP', 'DOWN'];
    const valid = sides.filter(side => this.fresh(record.quotes[side], market, side, now)
      && Number(record.quotes[side].bestAsk) > 0 && Number(record.quotes[side].bestAsk) < 1);
    if (valid.length < 2) {
      this.setStatus(record, 'Waiting for fresh UP and DOWN asks.', 'WAITING_FOR_QUOTES');
      return;
    }
    const qualifies = valid.filter(side => Number(record.quotes[side].bestAsk) + EPSILON >= STRATEGY.qualifyingAsk);
    if (qualifies.length > 1) {
      this.windowOrders[key] = {
        id: `btc-flat200-${market.start}-ambiguous`,
        windowStart: market.start,
        windowEnd: market.end,
        status: 'SKIPPED_AMBIGUOUS',
        requestedShares: STRATEGY.shares,
        filledShares: 0,
        remainingShares: 0,
      };
      this.setStatus(record, 'Both sides qualified at once; skipped this window.', 'AMBIGUOUS_SIGNAL');
      this.dirty = true;
      return;
    }
    if (!qualifies.length) {
      this.setStatus(record, 'Waiting for either side ask to reach $0.70 or higher.', 'WAITING_FOR_PRICE');
      return;
    }
    const cashRequired = STRATEGY.shares * STRATEGY.entryLimit;
    if (account.cash + EPSILON < cashRequired) {
      this.setStatus(record, `Skipped: fixed 200 shares require $${cashRequired.toFixed(2)} cash.`, 'INSUFFICIENT_CASH');
      return;
    }
    const side = qualifies[0];
    entryOrder = this.windowOrders[key] = {
      id: `btc-flat200-order-${market.start}-${side}`,
      windowStart: market.start,
      windowEnd: market.end,
      marketId: market.id,
      marketSlug: market.slug,
      side,
      status: 'RESTING',
      limitPrice: STRATEGY.entryLimit,
      qualifyingAsk: Number(record.quotes[side].bestAsk),
      requestedShares: STRATEGY.shares,
      filledShares: 0,
      remainingShares: STRATEGY.shares,
      fills: [],
      createdAt: now,
    };
    this.log(`BTC 5m ${side}: resting buy for 200 shares at $0.70; waiting for an ask at $0.69 or lower.`);
    this.setStatus(record, `Resting ${side} buy for 200 shares at $0.70.`, 'RESTING_ENTRY', { order: entryOrder });
    this.dirty = true;
  }

  async settle(now) {
    for (const order of Object.values(this.windowOrders)) {
      if (now >= Number(order.windowEnd) && ['RESTING', 'PARTIALLY_FILLED'].includes(order.status)) {
        order.status = order.filledShares > 0 ? 'CANCELED_PARTIAL' : 'CANCELED';
        order.remainingShares = 0;
        order.canceledAt = now;
        this.dirty = true;
      }
    }
    await super.settle(now);
    for (const position of this.accounts['5m'].history) {
      if (Number.isFinite(Number(position.pnl))) position.realizedPnl = position.pnl;
    }
  }

  account(timeframe, now) {
    const result = super.account(timeframe, now);
    const raw = this.accounts[timeframe];
    const partialRealized = raw.positions.reduce((sum, position) => sum + (Number(position.realizedPnl) || 0), 0);
    const realizedPnl = result.realizedPnl + partialRealized;
    const positions = result.positions.map(position => ({
      ...position,
      realizedPnl: Number(position.realizedPnl) || 0,
    }));
    const unrealizedPnl = positions.some(position => position.unrealizedPnl == null)
      ? null
      : positions.reduce((sum, position) => sum + Number(position.unrealizedPnl), 0);
    return {
      ...result,
      positions,
      realizedPnl,
      settledBalance: raw.initialCapital + realizedPnl,
      unrealizedPnl,
    };
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const previous = savedLedger?.accounts?.['5m'];
    this.accounts = { '5m': emptyAccount(this.now()) };
    this.events = [];
    this.windowOrders = {};
    this.depthStates = {};
    this.historyResetRequestId = requestId;
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STRATEGY.startingCapital,
      archiveFile: archiveFile && this.ledgerStore?.filePath
        ? path.relative(path.dirname(this.ledgerStore.filePath), archiveFile)
        : (archiveFile ? path.basename(archiveFile) : null),
      archivedOpen: previous?.positions?.length || 0,
      archivedClosed: previous?.history?.length || savedLedger?.trades?.length || 0,
      previousTradeCount: previous?.history?.length || savedLedger?.trades?.length || 0,
      previousCash: previous?.cash ?? savedLedger?.account?.cash ?? null,
    };
    this.dirty = true;
    this.log(`Archived the previous Anyclaw paper ledger and reset to $1,000 with fixed 200-share entries.`);
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id
      || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !saved.accounts?.['5m']) throw new Error('Wrong fixed-200 BTC strategy ledger.');
    const account = saved.accounts['5m'];
    if (account.initialCapital !== STRATEGY.startingCapital
      || !Number.isFinite(Number(account.cash))
      || !Array.isArray(account.positions)
      || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) throw new Error('Invalid fixed-200 paper account.');
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.windowOrders = saved.windowOrders && typeof saved.windowOrders === 'object' ? saved.windowOrders : {};
    this.depthStates = saved.depthStates && typeof saved.depthStates === 'object' ? saved.depthStates : {};
    this.ledgerReset = saved.ledgerReset || null;
    this.historyResetRequestId = saved.historyResetRequestId;
  }

  async flushLedger() {
    if (!this.ledgerStore) return;
    const payload = JSON.parse(JSON.stringify({
      strategyId: STRATEGY.id,
      historyResetRequestId: this.historyResetRequestId,
      accounts: this.accounts,
      events: this.events,
      windowOrders: this.windowOrders,
      depthStates: this.depthStates,
      ledgerReset: this.ledgerReset,
      savedAt: this.now(),
    }));
    const write = this.saveChain.catch(() => {}).then(() => this.ledgerStore.save(payload));
    this.saveChain = write;
    try {
      await write;
      this.lastSavedAt = this.now();
      this.persistenceError = null;
    } catch (error) {
      this.persistenceError = error.message;
      throw error;
    }
  }

  start() {
    this.running = true;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), STRATEGY.pollingMs);
    this.timer.unref?.();
  }

  snapshot() {
    const now = this.now();
    const base = super.snapshot();
    const record = base.markets['5m'];
    const market = record?.market || null;
    const order = market ? this.windowOrders[String(market.start)] || null : null;
    const account = this.account('5m', now);
    return {
      now,
      mode: 'PAPER',
      status: this.status,
      lastError: this.lastError,
      strategy: {
        ...STRATEGY,
        execution: 'Paper-only resting limit simulation; no wallet signing or live order submission.',
        entryRule: 'After 60 seconds, if exactly one side best ask is at least $0.70, rest a $0.70 buy for 200 shares. Confirm fills when visible asks reach $0.69 or lower.',
        takeProfitRule: 'Rest a $0.99 sell; visible bids at $0.99 or higher fill shares for a $1.00 payout. No fees are modeled.',
        settlementRule: 'Unfilled buys cancel at window end. Remaining shares wait for official Polymarket resolution.',
      },
      account,
      markets: base.markets,
      currentWindow: market ? {
        title: market.title,
        marketId: market.id,
        slug: market.slug,
        start: market.start,
        end: market.end,
        secondsElapsed: Math.max(0, Math.floor((now - market.start) / 1000)),
        secondsRemaining: Math.max(0, Math.ceil((market.end - now) / 1000)),
        order,
        quotes: record.quotes,
        marketFeed: record.stream || null,
        status: record.status,
        decision: record.decision || null,
      } : null,
      orders: Object.values(this.windowOrders).sort((a, b) => Number(b.createdAt || b.windowStart) - Number(a.createdAt || a.windowStart)).slice(0, 100),
      positions: account.positions,
      trades: account.history.slice(0, 100),
      equityCurve: account.equityCurve.slice(-500),
      events: this.events,
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
      persistence: { enabled: !!this.ledgerStore, lastSavedAt: this.lastSavedAt, error: this.persistenceError },
    };
  }
}

BtcFlat200Bot.STRATEGY = STRATEGY;
BtcFlat200Bot.RESET_REQUEST_ID = RESET_REQUEST_ID;
module.exports = BtcFlat200Bot;
