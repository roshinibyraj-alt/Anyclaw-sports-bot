'use strict';

// Paper-only BTC five-minute ladder strategy. Market discovery and CLOB data
// are provided by the shared market bot; this class owns all strategy accounting.
const { BtcLimitMartingaleBot: MarketBot } = require('./btc-limit-martingale-bot');
const { feeScheduleFor, takerFeePerShare } = require('./btc-volatility-edge-strategy');

const WINDOW_MS = 300_000;
const STARTING_CAPITAL = 10_000;
const ROUND_TARGET = 100;
const SIZING_TARGET = 50;
const RUNG_STEP = 0.10;
const RUNG_PRICES = [0.40, 0.30, 0.20, 0.10];
const BASE_SHARES_PER_RUNG = SIZING_TARGET / RUNG_STEP;
const REARM_CUTOFF_MS = 170_000;
const EPS = 1e-8;
const SIDES = ['UP', 'DOWN'];
const MAX_TRADES = 5000;
const MAX_WINDOWS = 1000;
const MAX_POSITIONS = 2000;

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-combined-round-50-dynamic-rungs-paper-v1',
  name: 'BTC 5m · $100 plus unrecovered losses',
  mode: 'PAPER ONLY',
  signalSource: 'Polymarket CLOB UP/DOWN order books',
  windowMs: WINDOW_MS,
  startingCapital: STARTING_CAPITAL,
  roundTarget: ROUND_TARGET,
  sizingTarget: SIZING_TARGET,
  entryRungs: RUNG_PRICES,
  rungStep: RUNG_STEP,
  baseSharesPerRung: BASE_SHARES_PER_RUNG,
  entryFormula: 'Start at $0.40, then place one $0.10-spaced limit buy per side at $0.30, $0.20, and $0.10. Keep the prior $50 sizing basis: 500 base shares per rung. Increase deeper rung sizes only to cover the combined marked deficit at the one-rung-up anchor; the $100 profit target does not increase base stake.',
  targetFormula: 'The round target is $100 plus unrecovered net losses from prior rounds. For each side, calculate the limit-sell price that makes the whole cycle net its current target if every position is closed: include realized P&L, all same-side cost basis, and the other side’s current visible-bid liquidation value and taker fees. Recalculate on fresh books. A reached target closes both sides and clears the recovery carry.',
  rearmRule: 'After a target hit, both sides close and a fresh cycle can rearm repeatedly until 2:50 elapsed in the five-minute window. A cycle already active at 2:50 can continue managing until the normal five-minute cutoff.',
  exitRule: 'At the five-minute cutoff, cancel unfilled buys and sell all open shares into visible bids, charging taker fees. Any unsold remainder waits for official market settlement.',
  entryFeeModel: 'Resting limit buys and take-profit limit fills have no modeled fee. Window-cutoff marketable sells pay taker fees.',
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

function newAccount() {
  return {
    startingCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    realizedPnl: 0,
    unrecoveredLosses: 0,
    fees: 0,
    entries: 0,
    wins: 0,
    losses: 0,
    takeProfitRounds: 0,
    windowCloseRounds: 0,
    settlements: 0,
  };
}

function newRungOrders() {
  const rungs = () => RUNG_PRICES.map((price) => ({
    price,
    status: 'WAITING',
    placedAt: null,
    bookAt: null,
    requestedShares: null,
    filledShares: 0,
    positionId: null,
  }));
  return { UP: rungs(), DOWN: rungs() };
}

function newWindow(start, unrecoveredLosses = 0) {
  return {
    start,
    end: start + WINDOW_MS,
    cycleNumber: 1,
    cycleStartedAt: start,
    cycles: [],
    totalRealizedPnl: 0,
    recoveryCarryAtStart: round(unrecoveredLosses, 6),
    roundTarget: round(ROUND_TARGET + Number(unrecoveredLosses || 0), 6),
    recoveryApplied: false,
    marketId: null,
    marketSlug: null,
    marketTitle: null,
    status: 'WAITING_FOR_MARKET',
    closedAt: null,
    targetHit: false,
    targetHitAt: null,
    targetHitSide: null,
    realizedPnl: 0,
    orders: newRungOrders(),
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
        throw new Error('The saved ledger does not match the five-minute round-target strategy; it was left untouched.');
      }
      this.state = saved;
    }
    if (this.state.account.unrecoveredLosses == null
      || !Number.isFinite(Number(this.state.account.unrecoveredLosses))) {
      this.state.account.unrecoveredLosses = this.rebuildRecoveryCarryFromHistory();
    } else {
      this.state.account.unrecoveredLosses = Math.max(0, Number(this.state.account.unrecoveredLosses));
    }
    for (const window of this.state.windows) {
      window.cycleNumber = Math.max(1, Number(window.cycleNumber) || 1);
      window.cycleStartedAt = Number(window.cycleStartedAt) || window.start;
      window.cycles = Array.isArray(window.cycles) ? window.cycles : [];
      window.totalRealizedPnl = Number.isFinite(Number(window.totalRealizedPnl))
        ? Number(window.totalRealizedPnl) : 0;
      if (window.roundTarget == null || !Number.isFinite(Number(window.roundTarget))) {
        window.recoveryCarryAtStart = this.state.account.unrecoveredLosses;
        window.roundTarget = ROUND_TARGET + this.state.account.unrecoveredLosses;
      }
      if (!window.closedAt) {
        window.recoveryCarryAtStart = this.state.account.unrecoveredLosses;
        window.roundTarget = ROUND_TARGET + this.state.account.unrecoveredLosses;
      }
      if (window.closedAt && window.recoveryApplied == null) window.recoveryApplied = true;
    }
    this.state.status = 'running';
    this.state.persistence = { ...this.state.persistence, enabled: Boolean(this.store), error: null };
    await this.persist();
    return this;
  }

  rebuildRecoveryCarryFromHistory() {
    let carry = 0;
    const windows = this.state.windows.slice().sort((a, b) => Number(a.start) - Number(b.start));
    for (const window of windows) {
      const unsettled = this.state.positions.some((position) =>
        position.windowStart === window.start
        && ['OPEN', 'PENDING_RESOLUTION'].includes(position.status));
      window.recoveryCarryAtStart = round(carry, 6);
      window.roundTarget = round(ROUND_TARGET + carry, 6);
      if (!window.closedAt || unsettled) {
        window.recoveryApplied = false;
        continue;
      }
      const before = carry;
      carry = Math.max(0, carry - (Number(window.realizedPnl) || 0));
      window.recoveryApplied = true;
      window.recoveryCarryBefore = round(before, 6);
      window.recoveryCarryAfter = round(carry, 6);
    }
    return round(carry, 6);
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
      window = newWindow(start, this.state.account.unrecoveredLosses);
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

  roundTargetFor(window) {
    return Math.max(ROUND_TARGET, Number(window?.roundTarget) || ROUND_TARGET);
  }

  applyRoundRecovery(window) {
    if (!window?.closedAt || window.recoveryApplied) return false;
    const unsettled = this.state.positions.some((position) =>
      position.windowStart === window.start
      && ['OPEN', 'PENDING_RESOLUTION'].includes(position.status));
    if (unsettled) return false;

    const before = Math.max(0, Number(this.state.account.unrecoveredLosses) || 0);
    const pnl = Number(window.realizedPnl) || 0;
    const after = window.targetHit ? 0 : Math.max(0, before - pnl);
    this.state.account.unrecoveredLosses = round(after, 6);
    window.recoveryApplied = true;
    window.recoveryCarryBefore = round(before, 6);
    window.recoveryCarryAfter = round(after, 6);
    for (const active of this.state.windows) {
      if (!active.closedAt) active.roundTarget = round(ROUND_TARGET + after, 6);
    }
    this.log('ROUND_RECOVERY_UPDATED', {
      windowStart: window.start,
      roundPnl: round(pnl, 6),
      previousCarry: round(before, 6),
      nextCarry: round(after, 6),
      nextTarget: round(ROUND_TARGET + after, 6),
      targetHit: Boolean(window.targetHit),
    });
    this.dirty = true;
    return true;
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
    if (this.tryRoundTarget(window, now)) return;

    for (const side of SIDES) this.placeTriggeredRungs(window, side, now);
    for (const side of SIDES) {
      for (const order of window.orders[side].slice().sort((a, b) => b.price - a.price)) {
        this.tryFillRung(window, side, order, now);
      }
    }
    this.tryRoundTarget(window, now);
  }

  placeTriggeredRungs(window, side, now) {
    const quote = this.usableQuote(side, now);
    if (!quote || quote.bestAsk == null) return;
    for (const order of window.orders[side]) {
      if (order.status !== 'WAITING' || quote.bestAsk > order.price + EPS) continue;
      order.status = 'RESTING';
      order.placedAt = now;
      order.bookAt = quote.updatedAt;
      this.log('RUNG_LIMIT_PLACED', {
        side,
        limitPrice: order.price,
        windowStart: window.start,
      });
    }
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

  tryFillRung(window, side, order, now) {
    if (!['RESTING', 'PARTIALLY_FILLED', 'WAITING_FOR_CASH'].includes(order.status)) return;
    const quote = this.usableQuote(side, now);
    const book = this.books[side];
    if (!quote || !book || !(quote.updatedAt > Number(order.bookAt || 0))) return;

    const bestAsk = (book.asks || []).find((level) =>
      Number(level.availableSize ?? level.size) > EPS)?.price;
    if (bestAsk == null || Number(bestAsk) > order.price + EPS) return;
    if (order.requestedShares == null) {
      order.requestedShares = this.calculateRungSize(window, side, order.price, now);
      if (order.requestedShares == null) {
        order.status = 'WAITING_FOR_FRESH_BOOKS';
        order.bookAt = quote.updatedAt;
        return;
      }
      if (Number(this.state.account.cash) + EPS < order.requestedShares * order.price) {
        order.status = 'SKIPPED_INSUFFICIENT_CASH';
        this.log('RUNG_SKIPPED_INSUFFICIENT_CASH', {
          side,
          limitPrice: order.price,
          requestedShares: order.requestedShares,
          availableCash: this.state.account.cash,
        });
        return;
      }
      order.status = 'RESTING';
    }

    let position = this.state.positions.find((item) => item.id === order.positionId);
    if (!position) {
      position = {
        id: `round-${window.start}-${window.cycleNumber}-${side}-${rungKey(order.price)}`,
        windowStart: window.start,
        windowEnd: window.end,
        marketId: window.marketId,
        marketSlug: window.marketSlug,
        side,
        rungPrice: order.price,
        status: 'OPEN',
        shares: 0,
        remainingShares: 0,
        totalEntryCost: 0,
        remainingCostBasis: 0,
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
      order.positionId = position.id;
      this.state.account.entries += 1;
    }

    let left = Math.max(0, Number(order.requestedShares) - Number(order.filledShares || 0));
    let cost = 0;
    for (const level of book.asks || []) {
      if (left <= EPS) break;
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      if (price > order.price + EPS || !(available > EPS)) continue;
      const cashShares = Math.max(0, Number(this.state.account.cash)) / Math.max(price, EPS);
      const shares = Math.min(left, available, cashShares);
      if (!(shares > EPS)) break;
      level.availableSize = Math.max(0, available - shares);
      level.size = Math.max(0, Number(level.size) - shares);
      const fill = { price, shares: round(shares), at: now, fee: 0 };
      position.entryFills.push(fill);
      position.shares = round(position.shares + fill.shares);
      position.remainingShares = round(position.remainingShares + fill.shares);
      position.totalEntryCost = round(position.totalEntryCost + fill.price * fill.shares, 6);
      position.remainingCostBasis = round(position.remainingCostBasis + fill.price * fill.shares, 6);
      this.state.account.cash = round(this.state.account.cash - fill.price * fill.shares, 6);
      order.filledShares = round(Number(order.filledShares || 0) + fill.shares);
      left -= fill.shares;
      cost += fill.price * fill.shares;
    }
    if (cost <= EPS) {
      order.status = 'RESTING';
      order.bookAt = quote.updatedAt;
      return;
    }
    order.status = order.filledShares + EPS >= order.requestedShares ? 'FILLED' : 'PARTIALLY_FILLED';
    position.updatedAt = now;
    this.refreshQuoteAfterDepth(side, now);
    this.dirty = true;
    this.log('RUNG_LIMIT_FILLED', {
      side,
      rungPrice: order.price,
      shares: round(order.filledShares),
      requestedShares: order.requestedShares,
      fillCost: round(cost, 6),
      averageFillPrice: round(cost / Math.max(EPS, order.filledShares), 6),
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

  dynamicTakeProfitPrice(window, side, now) {
    const own = this.sideOpenTotals(window, side);
    if (own.shares <= EPS) return null;
    const oppositeSide = side === 'UP' ? 'DOWN' : 'UP';
    const opposite = this.sideOpenTotals(window, oppositeSide);
    let oppositeNet = 0;
    if (opposite.shares > EPS) {
      const sale = this.visibleSellValue(oppositeSide, opposite.shares, now);
      if (!sale) return null;
      oppositeNet = sale.proceeds - sale.fees - opposite.cost;
    }
    const raw = (this.roundTargetFor(window) - Number(window.realizedPnl || 0)
      + own.cost - oppositeNet) / own.shares;
    if (!Number.isFinite(raw) || raw <= 0 || raw > 0.99 + EPS) return null;
    return round(Math.ceil((raw - EPS) * 100) / 100, 2);
  }

  liquidationPlan(window, makerSide = null, minimumMakerPrice = 0, now = this.now()) {
    const schedule = feeScheduleFor(this.market);
    const plan = { sides: {}, netPnl: Number(window.realizedPnl || 0), complete: true };
    for (const side of SIDES) {
      const totals = this.sideOpenTotals(window, side);
      if (totals.shares <= EPS) continue;
      const quote = this.usableQuote(side, now);
      const book = this.books[side];
      if (!quote || !book) {
        plan.complete = false;
        continue;
      }
      let left = totals.shares;
      let proceeds = 0;
      let fees = 0;
      const levels = [];
      for (const level of book.bids || []) {
        const price = Number(level.price);
        const available = Number(level.availableSize ?? level.size);
        if (side === makerSide && price + EPS < minimumMakerPrice) continue;
        if (!(available > EPS)) continue;
        const shares = Math.min(left, available);
        levels.push({ price, shares });
        proceeds += price * shares;
        if (side !== makerSide) fees += shares * takerFeePerShare(price, schedule);
        left -= shares;
        if (left <= EPS) break;
      }
      plan.sides[side] = {
        positions: totals.positions,
        shares: totals.shares,
        cost: totals.cost,
        proceeds,
        fees,
        levels,
        maker: side === makerSide,
        soldShares: totals.shares - left,
      };
      plan.netPnl += proceeds - fees - totals.cost;
      if (left > EPS) plan.complete = false;
    }
    return plan;
  }

  tryRoundTarget(window, now) {
    if (window.targetHit || window.closedAt) return false;
    for (const side of SIDES) {
      const targetPrice = this.dynamicTakeProfitPrice(window, side, now);
      if (targetPrice == null) continue;
      const quote = this.usableQuote(side, now);
      if (!quote || quote.bestBid == null || quote.bestBid + EPS < targetPrice) continue;
      const plan = this.liquidationPlan(window, side, targetPrice, now);
      const roundTarget = this.roundTargetFor(window);
      if (!plan.complete || plan.netPnl + EPS < roundTarget) continue;
      this.executeLiquidationPlan(window, plan, 'ROUND_TAKE_PROFIT', now);
      window.targetHit = true;
      window.targetHitAt = now;
      window.targetHitSide = side;
      window.closedAt = now;
      window.status = 'TARGET_HIT';
      const canRearm = now < window.start + REARM_CUTOFF_MS;
      window.cycles.push({
        cycleNumber: window.cycleNumber,
        startedAt: window.cycleStartedAt,
        closedAt: now,
        target: roundTarget,
        realizedPnl: round(window.realizedPnl, 6),
        targetHitSide: side,
        rearmed: canRearm,
      });
      window.cycles = window.cycles.slice(-50);
      window.totalRealizedPnl = round(window.totalRealizedPnl + window.realizedPnl, 6);
      this.cancelUnfilledOrders(window, 'CANCELLED_TARGET_HIT');
      this.state.account.takeProfitRounds += 1;
      this.log('ROUND_TARGET_HIT', {
        side,
        targetPrice,
        netPnl: round(window.realizedPnl, 2),
        target: roundTarget,
        windowStart: window.start,
      });
      this.applyRoundRecovery(window);
      if (canRearm) this.rearmAfterTarget(window, now);
      return true;
    }
    return false;
  }

  rearmAfterTarget(window, now) {
    window.cycleNumber += 1;
    window.cycleStartedAt = now;
    window.orders = newRungOrders();
    window.recoveryCarryAtStart = this.state.account.unrecoveredLosses;
    window.roundTarget = round(ROUND_TARGET + this.state.account.unrecoveredLosses, 6);
    window.recoveryApplied = false;
    window.realizedPnl = 0;
    window.targetHit = false;
    window.targetHitAt = null;
    window.targetHitSide = null;
    window.closedAt = null;
    window.status = 'MARKET_READY';
    window.lastTargetHitAt = now;
    window.lastTargetHitSide = window.cycles.at(-1)?.targetHitSide || null;
    this.log('ROUND_REARMED', {
      windowStart: window.start,
      cycleNumber: window.cycleNumber,
      roundTarget: window.roundTarget,
      rearmCutoffAt: window.start + REARM_CUTOFF_MS,
    });
    this.dirty = true;
  }

  executeLiquidationPlan(window, plan, reason, now) {
    for (const side of SIDES) {
      const sidePlan = plan.sides[side];
      if (!sidePlan) continue;
      const positions = sidePlan.positions.slice();
      for (const level of sidePlan.levels) {
        let available = level.shares;
        for (const position of positions) {
          if (available <= EPS) break;
          if (position.status !== 'OPEN' || position.remainingShares <= EPS) continue;
          const shares = Math.min(available, position.remainingShares);
          const basis = position.remainingShares > EPS
            ? position.remainingCostBasis * (shares / position.remainingShares) : 0;
          const fee = !sidePlan.maker && sidePlan.shares > EPS
            ? shares * takerFeePerShare(level.price, feeScheduleFor(this.market)) : 0;
          const proceeds = shares * level.price;
          const pnl = proceeds - fee - basis;
          position.remainingShares = round(position.remainingShares - shares);
          position.remainingCostBasis = round(position.remainingCostBasis - basis, 6);
          position.soldCostBasis = round(position.soldCostBasis + basis, 6);
          position.proceeds = round(position.proceeds + proceeds, 6);
          position.exitFees = round(position.exitFees + fee, 6);
          position.realizedPnl = round(position.realizedPnl + pnl, 6);
          position.exitFills.push({ price: level.price, shares: round(shares), fee: round(fee, 6), at: now, reason });
          this.state.account.cash = round(this.state.account.cash + proceeds - fee, 6);
          this.state.account.realizedPnl = round(this.state.account.realizedPnl + pnl, 6);
          this.state.account.fees = round(this.state.account.fees + fee, 6);
          window.realizedPnl = round(window.realizedPnl + pnl, 6);
          available -= shares;
          if (position.remainingShares <= EPS) this.closePosition(position, reason, now);
        }
        const bookLevel = (this.books[side]?.bids || []).find((item) =>
          Math.abs(Number(item.price) - level.price) < EPS);
        if (bookLevel) {
          const remainingAtLevel = Number(bookLevel.availableSize ?? bookLevel.size);
          bookLevel.availableSize = Math.max(0, remainingAtLevel - level.shares);
          bookLevel.size = Math.max(0, Number(bookLevel.size) - level.shares);
        }
      }
      this.refreshQuoteAfterDepth(side, now);
    }
    this.dirty = true;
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
      rungPrice: position.rungPrice,
      windowStart: position.windowStart,
      shares: position.shares,
      entryPrice: position.totalEntryCost / Math.max(EPS, position.shares),
      exitPrice: position.proceeds / Math.max(EPS, position.shares - position.remainingShares),
      reason,
      winner,
      fees: position.exitFees,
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
      for (const order of window.orders[side]) {
        if (['WAITING', 'RESTING', 'PARTIALLY_FILLED', 'WAITING_FOR_CASH', 'WAITING_FOR_FRESH_BOOKS']
          .includes(order.status)) {
          order.status = reason;
          order.cancelledAt = this.now();
        }
      }
    }
  }

  async closeExpiredWindow(window, now) {
    if (window.closedAt || now < window.end) return;
    this.cancelUnfilledOrders(window, 'CANCELLED_WINDOW_END');
    const plan = this.liquidationPlan(window, null, 0, now);
    if (Object.keys(plan.sides).length) {
      this.executeLiquidationPlan(window, plan, 'WINDOW_CLOSE', now);
    }
    for (const position of this.state.positions) {
      if (position.windowStart === window.start && position.status === 'OPEN') {
        position.status = 'PENDING_RESOLUTION';
      }
    }
    window.closedAt = now;
    window.status = this.state.positions.some((item) =>
      item.windowStart === window.start && item.status === 'PENDING_RESOLUTION')
      ? 'PENDING_RESOLUTION' : 'CLOSED';
    if (window.status === 'CLOSED') this.state.account.windowCloseRounds += 1;
    window.cycles.push({
      cycleNumber: window.cycleNumber,
      startedAt: window.cycleStartedAt,
      closedAt: now,
      target: this.roundTargetFor(window),
      realizedPnl: round(window.realizedPnl, 6),
      targetHitSide: null,
      rearmed: false,
    });
    window.cycles = window.cycles.slice(-50);
    window.totalRealizedPnl = round(window.totalRealizedPnl + window.realizedPnl, 6);
    this.applyRoundRecovery(window);
    this.log('WINDOW_CLOSED', {
      windowStart: window.start,
      status: window.status,
      realizedPnl: round(window.realizedPnl, 2),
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
      if (window.closedAt && !window.targetHit) {
        const cycle = window.cycles.at(-1);
        if (cycle?.cycleNumber === window.cycleNumber && !cycle.targetHitSide) {
          cycle.realizedPnl = round(cycle.realizedPnl + pnl, 6);
          window.totalRealizedPnl = round(window.totalRealizedPnl + pnl, 6);
        }
      }
      if (!this.state.positions.some((item) =>
        item.windowStart === window.start && item.status === 'PENDING_RESOLUTION' && item.id !== position.id)) {
        window.status = 'CLOSED';
      }
    }
    this.closePosition(position, winner === position.side ? 'SETTLEMENT_WIN' : 'SETTLEMENT_LOSS', now, winner);
    if (window) this.applyRoundRecovery(window);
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
    if (window.targetHit) {
      const rearmNote = now >= window.start + REARM_CUTOFF_MS ? ' The 2:50 rearm cutoff has passed.' : '';
      return `Cycle ${window.cycleNumber} hit its $${this.roundTargetFor(window).toFixed(2)} target; both sides closed.${rearmNote}`;
    }
    if (now >= window.end) return 'Window ended; positions are closing or awaiting settlement.';
    const open = this.state.positions.filter((item) =>
      item.windowStart === window.start && item.status === 'OPEN');
    const resting = SIDES.flatMap((side) => window.orders[side])
      .filter((order) => ['RESTING', 'PARTIALLY_FILLED', 'WAITING_FOR_CASH'].includes(order.status));
    const cycle = `Cycle ${window.cycleNumber} · `;
    const completed = window.cycles.filter((item) => item.targetHitSide).length;
    const prefix = completed ? `${completed} target hit${completed === 1 ? '' : 's'} · ` : '';
    if (open.length) {
      const net = this.currentWindowNet(window, now);
      return `${prefix}${cycle}open ladder positions · combined P&L ${net == null ? 'unpriced' : `$${net.toFixed(2)}`} · target $${this.roundTargetFor(window).toFixed(2)}.`;
    }
    if (resting.length) return `${prefix}${cycle}${resting.length} rung limit${resting.length === 1 ? '' : 's'} active.`;
    return `${prefix}${cycle}waiting for an UP or DOWN ask to reach the $0.40 entry rung.`;
  }

  currentWindowNet(window, now) {
    let net = Number(window.realizedPnl) || 0;
    for (const side of SIDES) {
      const totals = this.sideOpenTotals(window, side);
      if (totals.shares <= EPS) continue;
      const sale = this.visibleSellValue(side, totals.shares, now);
      if (!sale) return null;
      net += sale.proceeds - sale.fees - totals.cost;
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
          openValue += position.remainingCostBasis;
        } else {
          floatingPnl += mark;
          openValue += position.remainingCostBasis + mark;
        }
        return { ...position, markBid: bid, floatingPnl: mark };
      });
    const targets = window ? Object.fromEntries(SIDES.map((side) => [
      side,
      this.windowHasLiveMarket(window) ? this.dynamicTakeProfitPrice(window, side, now) : null,
    ])) : { UP: null, DOWN: null };
    const orders = window ? Object.fromEntries(SIDES.map((side) => [
      side,
      window.orders[side].map((order) => ({ ...order })),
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
        cycleNumber: window.cycleNumber,
        completedCycles: window.cycles.length,
        targetCyclesCompleted: window.cycles.filter((item) => item.targetHitSide).length,
        totalRealizedPnl: round(window.totalRealizedPnl, 2),
        lastTargetHitAt: window.lastTargetHitAt || null,
        lastTargetHitSide: window.lastTargetHitSide || null,
        rearmCutoffAt: window.start + REARM_CUTOFF_MS,
        rearmAvailable: now < window.start + REARM_CUTOFF_MS,
        cycles: window.cycles.slice(-10),
        targetHit: window.targetHit,
        targetHitSide: window.targetHitSide,
        recoveryCarryAtStart: window.recoveryCarryAtStart,
        roundTarget: this.roundTargetFor(window),
        recoveryApplied: Boolean(window.recoveryApplied),
        realizedPnl: round(window.realizedPnl, 2),
        combinedPnl: this.windowHasLiveMarket(window) ? this.currentWindowNet(window, now) : null,
        quotes,
        targets,
        orders,
      } : null,
      account: {
        ...account,
        floatingPnl: round(floatingPnl, 2),
        unpricedPositions,
        equity: round(account.cash + openValue, 2),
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
