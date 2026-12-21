'use strict';

const { BtcLimitMartingaleBot } = require('./btc-limit-martingale-bot');
const {
  BtcVolatilityValueBot,
  HISTORY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  initialState,
} = require('./btc-last-trade-drop-bot');
const { ClobBtcDirectionalIndicator } = require('./btc-directional-indicator');
const {
  EPSILON,
  feeScheduleFor,
  takerFeePerShare,
} = require('./btc-volatility-edge-strategy');

const SIDES = ['UP', 'DOWN'];
const DELAY_MINUTES = [2, 3, 4, 5, 6];
const MAX_ROWS = 5000;
const MAX_EQUITY_POINTS = 5000;
const MAX_EVENTS = 120;
const OLD_STRATEGY_ID = 'anyclaw-btc5m-volatility-value-paper-v1';
const STRATEGY = Object.freeze({
  id: 'anyclaw-btc15m-directional-indicator-paper-v1',
  name: 'BTC 15-minute weighted directional indicator · paper',
  mode: 'PAPER ONLY',
  liveTradingEnabled: false,
  timeframe: '15m',
  windowMs: 15 * 60_000,
  startingCapital: 5000,
  maxConcurrentExposureUsd: 250,
  riskBudgetPercent: 0.01,
  modelUncertaintyHaircut: 0.05,
  minimumSideProbability: 0.5,
  minimumNetEdge: 0,
  maximumBuyPrice: 0.99,
  volatilityLookbackCandles: 22,
  quoteMaxAgeMs: 5000,
  marketPollMs: 2000,
  bookRefreshMs: 5000,
  resolutionPollMs: 5000,
  equitySampleMs: 30_000,
  shadowDelayMinutes: DELAY_MINUTES,
  entryRule: 'Evaluate the weighted BTC direction indicator continuously through each active 15-minute market. A fresh signal is the first qualified side or a change to the opposite side. The weighted technical side must agree with a modeled side probability above 50%; after a 5-point uncertainty haircut, that probability must exceed the fresh executable ask plus actual taker fees.',
  execution: 'Paper-only marketable buys sweep visible Polymarket asks up to $0.99 only while conservative probability remains above the ask plus actual fees. Record visible-depth fills and fees; cancel any unfilled remainder. Binance BTCUSDT is a spot proxy; Polymarket Chainlink provides the opening reference.',
  sizing: 'Each fresh signal receives a total-cost budget of 1% of that account’s available paper cash, limited by its remaining cash and a $250 maximum unresolved exposure. Main and shadow accounts never share balances or positions.',
  shadowRule: 'Five separate shadow accounts use the same signal, probability, fee, fill, and sizing rules. They skip entries during the first 2, 3, 4, 5, or 6 minutes after each 15-minute window opens, then evaluate only later fresh signals. Each starts with the main account’s available cash at rollout.',
  exitRule: 'Hold filled positions through official market resolution. No take-profit, stop-loss, averaging, or live orders.',
  warning: 'The weighted score and settlement probability are approximations, not calibrated win probabilities or evidence of profitability. Binance BTCUSDT is not Chainlink settlement data.',
});

function round(value, digits = 8) {
  const factor = 10 ** digits;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
}

function createShadowMode(delayMinutes, capital, now) {
  return {
    id: `shadow-${delayMinutes}m`,
    delayMinutes,
    createdAt: now,
    startingCapital: capital,
    account: {
      startingCapital: capital,
      cash: capital,
      realizedPnl: 0,
      totalEntryCost: 0,
      totalFees: 0,
      positions: [],
      trades: [],
      equityCurve: [{ at: now, equity: capital }],
      lastEquitySampleAt: now,
    },
    orders: [],
    entryDepths: {},
    attemptedSignals: 0,
    filledSignals: 0,
    blockedSignals: 0,
    resolutionAttempts: {},
  };
}

function buildBuyPlan(book, budget, conservativeProbability, feeSchedule) {
  if (!book || !Array.isArray(book.asks) || !(budget > 0)
    || !(conservativeProbability > 0)) return null;

  let shares = 0;
  let cost = 0;
  let fees = 0;
  let minimumExpectedEdge = Infinity;
  const fills = [];
  const asks = [...book.asks].sort((left, right) => Number(left.price) - Number(right.price));
  for (const level of asks) {
    const price = Number(level.price);
    const depth = Number(level.availableSize ?? level.size);
    if (!(price > 0 && price <= STRATEGY.maximumBuyPrice)
      || !(depth > EPSILON) || !Number.isFinite(depth)) continue;
    const feePerShare = takerFeePerShare(price, feeSchedule);
    const expectedEdge = conservativeProbability - price - feePerShare;
    if (!(expectedEdge > STRATEGY.minimumNetEdge + EPSILON)) continue;
    const remainingBudget = budget - cost - fees - 0.00001;
    const quantity = Math.floor(Math.min(depth, remainingBudget / (price + feePerShare)) * 1e6) / 1e6;
    if (!(quantity > EPSILON)) continue;
    const fee = Number((quantity * feePerShare).toFixed(5));
    fills.push({
      price,
      shares: quantity,
      fee,
      expectedNetEdgeAfterFees: expectedEdge,
      at: book.updatedAt,
    });
    shares += quantity;
    cost += quantity * price;
    fees += fee;
    minimumExpectedEdge = Math.min(minimumExpectedEdge, expectedEdge);
  }
  if (!(shares > EPSILON) || cost + fees > budget + EPSILON) return null;
  return {
    shares: round(shares, 6),
    cost: round(cost, 6),
    fees: round(fees, 5),
    totalCost: round(cost + fees, 5),
    entryPrice: cost / shares,
    fills,
    expectedEdge: minimumExpectedEdge,
    feeRate: feeSchedule.rate,
    feeExponent: feeSchedule.exponent,
  };
}

class Btc15mIndicatorBot extends BtcVolatilityValueBot {
  constructor(options = {}) {
    super({
      ...options,
      pollIntervalMs: options.pollIntervalMs ?? 500,
      windowMs: STRATEGY.windowMs,
    });
    this.windowMs = STRATEGY.windowMs;
    this.state = initialState(this.now(), null);
    this.state.strategyId = STRATEGY.id;
    this.state.statusMessage = 'Waiting for the next BTC 15-minute market.';
    this.state.shadowModes = {};
    this.state.entryDepths = { main: {} };
    this.state.strategyMigration = null;
    this.indicator = options.indicator || new ClobBtcDirectionalIndicator({
      now: this.now,
      fetchImpl: options.fetchImpl,
      feed: options.binanceFeed,
    });
    this.shadowResolutionAttempts = new Map();
    this.entrySequence = 0;
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      const supportedIds = [STRATEGY.id, OLD_STRATEGY_ID];
      if (saved.schemaVersion !== 1 || !supportedIds.includes(saved.strategyId)
        || !saved.account || !Number.isFinite(Number(saved.account.cash))
        || !Array.isArray(saved.positions) || !Array.isArray(saved.trades)
        || !Array.isArray(saved.windows)) {
        throw new Error('The saved Anyclaw ledger is not safe to migrate; paper history was left unchanged.');
      }
      const previousStrategyId = saved.strategyId;
      this.state = saved;
      this.state.strategyId = STRATEGY.id;
      this.state.windows = Array.isArray(this.state.windows) ? this.state.windows : [];
      this.state.positions = Array.isArray(this.state.positions) ? this.state.positions : [];
      this.state.orders = Array.isArray(this.state.orders) ? this.state.orders : [];
      this.state.trades = Array.isArray(this.state.trades) ? this.state.trades : [];
      this.state.events = Array.isArray(this.state.events) ? this.state.events : [];
      this.state.equityCurve = Array.isArray(this.state.equityCurve) ? this.state.equityCurve : [];
      this.state.marketFeed ||= {
        status: 'WAITING',
        connectedAt: null,
        lastMessageAt: null,
        reconnectCount: 0,
        error: null,
      };
      this.state.persistence ||= { enabled: false, error: null, lastSavedAt: null };
      this.state.historyReset ||= initialState(this.now(), null).historyReset;
      this.state.entryDepths = this.state.entryDepths || { main: {} };
      this.state.entryDepths.main ||= {};
      this.state.shadowModes = this.state.shadowModes || {};
      this.entrySequence = Number(this.state.entrySequence) || this.state.orders.length;
      if (!Number.isFinite(Number(this.state.lastEquitySampleAt))) {
        this.state.lastEquitySampleAt = Number(this.state.updatedAt) || this.now();
      }
      if (previousStrategyId !== STRATEGY.id) {
        this.state.strategyMigration = {
          at: this.now(),
          fromStrategyId: previousStrategyId,
          toStrategyId: STRATEGY.id,
          historyPreserved: true,
          balancePreserved: true,
          migratedTradeCount: this.state.trades.length,
          migratedPositionCount: this.state.positions.length,
        };
        this.log('STRATEGY_MIGRATED_HISTORY_PRESERVED', {
          fromStrategyId: previousStrategyId,
          toStrategyId: STRATEGY.id,
          tradeCount: this.state.trades.length,
          openPositionCount: this.state.positions.filter((position) =>
            ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)).length,
          cash: this.state.account.cash,
        });
      }
    }

    const shadowSeedCapital = Math.max(0, Number(this.state.account.cash) || 0);
    for (const delayMinutes of DELAY_MINUTES) {
      const key = String(delayMinutes);
      if (!this.state.shadowModes[key]) {
        this.state.shadowModes[key] = createShadowMode(delayMinutes, shadowSeedCapital, this.now());
      } else {
        const mode = this.state.shadowModes[key];
        mode.account ||= createShadowMode(delayMinutes, shadowSeedCapital, this.now()).account;
        mode.orders = Array.isArray(mode.orders) ? mode.orders : [];
        mode.entryDepths ||= {};
        mode.resolutionAttempts ||= {};
        mode.blockedSignals = Number(mode.blockedSignals) || 0;
        mode.attemptedSignals = Number(mode.attemptedSignals) || 0;
        mode.filledSignals = Number(mode.filledSignals) || 0;
        mode.delayMinutes = delayMinutes;
      }
    }

    this.state.status = 'running';
    this.state.persistence.enabled = Boolean(this.store);
    this.state.persistence.error = null;
    await this.persist();
    return this;
  }

  getOrCreateWindow(start, now) {
    let window = this.state.windows.find((item) => Number(item.start) === Number(start)
      && (item.timeframe === '15m' || item.strategyId === STRATEGY.id));
    if (!window) {
      window = {
        strategyId: STRATEGY.id,
        timeframe: '15m',
        start,
        end: start + STRATEGY.windowMs,
        marketId: null,
        marketSlug: null,
        marketTitle: null,
        status: 'WAITING_FOR_MARKET',
        openingReference: null,
        referenceStatus: 'WAITING',
        referenceError: null,
        lastEvaluation: null,
        lastSignalSide: null,
        signalCount: 0,
        triggerCounts: { UP: 0, DOWN: 0 },
        positionIds: [],
        shadowSignalCounts: Object.fromEntries(DELAY_MINUTES.map((minutes) => [String(minutes), 0])),
        shadowBlockedSignalCounts: Object.fromEntries(DELAY_MINUTES.map((minutes) => [String(minutes), 0])),
        closedAt: null,
        winner: null,
      };
      this.state.windows.push(window);
      this.state.windows = this.state.windows.slice(-1500);
      this.log('WINDOW_STARTED', { windowStart: start, windowEnd: window.end, timeframe: '15m' });
    }
    this.state.currentWindowStart = start;
    return window;
  }

  get currentWindow() {
    const start = Number(this.state.currentWindowStart);
    return this.state.windows.find((window) => Number(window.start) === start
      && (window.timeframe === '15m' || window.strategyId === STRATEGY.id)) || null;
  }

  freshQuote(side, now = this.now()) {
    const quote = this.quotes[side];
    if (!quote || quote.status !== 'LIVE' || !Number.isFinite(Number(quote.updatedAt))) return null;
    const age = now - Number(quote.updatedAt);
    return age >= 0 && age <= STRATEGY.quoteMaxAgeMs ? quote : null;
  }

  start() {
    if (this.running) return;
    Promise.resolve(this.indicator.start()).catch((error) => {
      this.indicatorStartError = String(error?.message || error).slice(0, 180);
      this.log('BINANCE_INDICATOR_START_ERROR', { message: this.indicatorStartError });
    });
    BtcLimitMartingaleBot.prototype.start.call(this);
  }

  async stopAndFlush() {
    this.indicator.stop?.();
    await BtcLimitMartingaleBot.prototype.stopAndFlush.call(this);
  }

  getAccountForMode(modeKey) {
    if (modeKey === 'main') return this.state.account;
    return this.state.shadowModes?.[String(modeKey)]?.account || null;
  }

  exposureFor(account) {
    const positions = account === this.state.account
      ? this.state.positions
      : account?.positions || [];
    return positions
      .filter((position) => ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
        && Number(position.remainingShares) > EPSILON)
      .reduce((sum, position) => sum + (Number(position.remainingCostBasis) || 0), 0);
  }

  riskBudgetFor(account) {
    const cash = Math.max(0, Number(account?.cash) || 0);
    const exposure = this.exposureFor(account);
    return {
      amount: Math.max(0, Math.min(
        cash * STRATEGY.riskBudgetPercent,
        cash,
        STRATEGY.maxConcurrentExposureUsd - exposure,
      )),
      availableCash: cash,
      unresolvedExposure: exposure,
      exposureRoom: Math.max(0, STRATEGY.maxConcurrentExposureUsd - exposure),
    };
  }

  entryBook(side, modeKey, now) {
    const quote = this.freshQuote(side, now);
    const book = this.books[side];
    if (!quote || !book) return null;
    const root = modeKey === 'main'
      ? (this.state.entryDepths.main ||= {})
      : (this.state.shadowModes[String(modeKey)].entryDepths ||= {});
    let depth = root[String(this.market.start)];
    if (!depth) depth = root[String(this.market.start)] = { updatedAt: 0, levels: {} };
    if (Number(quote.updatedAt) > Number(depth.updatedAt)) {
      const next = {};
      for (const level of book.asks) {
        const key = String(level.price);
        const old = depth.levels[key];
        const seen = Number(level.size);
        next[key] = {
          seen,
          available: old
            ? Math.min(seen, Number(old.available) + Math.max(0, seen - Number(old.seen)))
            : seen,
        };
      }
      depth.updatedAt = Number(quote.updatedAt);
      depth.levels = next;
    }
    return {
      updatedAt: Number(quote.updatedAt),
      asks: book.asks.map((level) => ({
        ...level,
        availableSize: Math.max(0, Number(depth.levels[String(level.price)]?.available) || 0),
      })),
    };
  }

  consumeEntryDepth(modeKey, side, fills) {
    const root = modeKey === 'main'
      ? this.state.entryDepths.main
      : this.state.shadowModes[String(modeKey)].entryDepths;
    const depth = root?.[String(this.market.start)];
    if (!depth) return;
    for (const fill of fills) {
      const level = depth.levels[String(fill.price)];
      if (level) level.available = Math.max(0, Number(level.available) - Number(fill.shares));
    }
  }

  async executeSignal(modeKey, window, signal, rawBook, now) {
    const mode = modeKey === 'main' ? null : this.state.shadowModes[String(modeKey)];
    const account = mode ? mode.account : this.state.account;
    const orders = mode ? mode.orders : this.state.orders;
    const risk = this.riskBudgetFor(account);
    const side = signal.side;
    const conservativeProbability = Math.max(
      0,
      Number(signal.sideProbability) - STRATEGY.modelUncertaintyHaircut,
    );
    const orderId = `btc15m-${mode?.id || 'main'}-${window.start}-${signal.signalNumber}-${side}`;
    const order = {
      id: orderId,
      strategyId: STRATEGY.id,
      mode: mode?.id || 'main',
      timeframe: '15m',
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side,
      signalNumber: signal.signalNumber,
      status: 'PENDING',
      requestedShares: 0,
      filledShares: 0,
      unfilledShares: 0,
      fills: [],
      createdAt: now,
      signal: { ...signal },
      conservativeProbability,
      riskBudget: risk.amount,
      riskExposureBefore: risk.unresolvedExposure,
      totalFees: 0,
      totalCost: 0,
    };
    orders.unshift(order);
    orders.length = Math.min(orders.length, MAX_ROWS);
    if (mode) mode.attemptedSignals += 1;

    const tokenId = this.market?.tokens?.[side];
    if (!tokenId || !rawBook) {
      order.status = 'NO_FILL';
      order.reason = !tokenId ? 'The current outcome token is unavailable.' : 'No current visible ask book was available.';
      order.completedAt = now;
      return order;
    }
    this.applyBook(side, rawBook, now);
    const quote = this.freshQuote(side, now);
    const ask = Number(quote?.bestAsk);
    order.bestAskAtSignal = Number.isFinite(Number(signal.bestAskAtSignal))
      ? Number(signal.bestAskAtSignal) : null;
    order.executionBestAsk = Number.isFinite(ask) ? ask : null;
    if (!quote || !(ask > 0 && ask <= STRATEGY.maximumBuyPrice)) {
      order.status = 'NO_FILL';
      order.reason = 'The selected side does not have a fresh executable ask at or below $0.99.';
      order.completedAt = now;
      return order;
    }

    const feeSchedule = feeScheduleFor(this.market);
    const bestAskEdge = conservativeProbability - ask - takerFeePerShare(ask, feeSchedule);
    order.expectedEdgeAtBestAsk = bestAskEdge;
    if (!(bestAskEdge > STRATEGY.minimumNetEdge + EPSILON)) {
      order.status = 'NO_FILL';
      order.reason = `Conservative ${side} probability does not exceed the current ask plus actual fees.`;
      order.completedAt = now;
      return order;
    }
    if (!(risk.amount > EPSILON)) {
      order.status = 'NO_FILL';
      order.reason = 'Available paper cash or the $250 unresolved-exposure limit leaves no budget.';
      order.completedAt = now;
      return order;
    }

    const book = this.entryBook(side, modeKey, now);
    order.requestedShares = Math.floor(
      (risk.amount / (ask + takerFeePerShare(ask, feeSchedule))) * 1e6,
    ) / 1e6;
    const plan = buildBuyPlan(book, risk.amount, conservativeProbability, feeSchedule);
    if (!plan) {
      order.status = 'NO_FILL';
      order.reason = 'No visible ask depth remained with positive conservative edge after fees.';
      order.completedAt = now;
      return order;
    }

    const totalCost = plan.totalCost;
    if (!(totalCost > 0) || totalCost > Number(account.cash) + EPSILON) {
      order.status = 'NO_FILL';
      order.reason = 'The total-cost paper cash guard rejected the entry.';
      order.completedAt = now;
      return order;
    }
    const position = {
      id: `${orderId}-position`,
      strategyId: STRATEGY.id,
      mode: mode?.id || 'main',
      timeframe: '15m',
      orderId,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side,
      status: 'OPEN',
      shares: plan.shares,
      remainingShares: plan.shares,
      totalEntryCost: plan.cost,
      totalEntryFees: plan.fees,
      remainingCostBasis: totalCost,
      averageEntryPrice: plan.entryPrice,
      allInAveragePrice: totalCost / plan.shares,
      realizedPnl: 0,
      settlementProceeds: 0,
      entrySignal: { ...signal },
      entryFills: plan.fills,
      exitFills: [],
      openedAt: now,
      updatedAt: now,
      markBid: this.quotes[side]?.bestBid ?? null,
      markUpdatedAt: this.quotes[side]?.updatedAt ?? null,
      resolutionWinner: null,
    };
    account.cash = round(Number(account.cash) - totalCost, 8);
    account.totalEntryCost = round((Number(account.totalEntryCost) || 0) + plan.cost, 8);
    account.totalFees = round((Number(account.totalFees) || 0) + plan.fees, 8);
    if (mode) {
      account.positions.unshift(position);
      account.positions.length = Math.min(account.positions.length, MAX_ROWS);
      mode.filledSignals += 1;
    } else {
      this.state.positions.unshift(position);
      this.state.positions.length = Math.min(this.state.positions.length, MAX_ROWS);
      window.positionIds.push(position.id);
    }
    this.consumeEntryDepth(modeKey, side, plan.fills);
    const unfilledShares = round(Math.max(0, order.requestedShares - plan.shares), 6);
    const isPartial = unfilledShares > Math.max(0.0001, order.requestedShares * 0.0001);
    Object.assign(order, {
      positionId: position.id,
      fills: plan.fills,
      filledShares: plan.shares,
      unfilledShares: isPartial ? unfilledShares : 0,
      averageFillPrice: round(plan.entryPrice, 8),
      totalCost,
      totalFees: plan.fees,
      feeRate: plan.feeRate,
      feeExponent: plan.feeExponent,
      completedAt: now,
      status: isPartial
        ? 'PARTIAL_FILL_CANCELLED_REMAINDER' : 'FILLED',
      reason: isPartial
        ? 'The visible book or risk budget filled only part of the requested shares; the remainder was cancelled.'
        : 'The requested shares filled from visible asks with positive conservative edge after fees.',
    });
    window.triggerCounts[side] = Number(window.triggerCounts[side] || 0) + 1;
    this.log(mode
      ? 'SHADOW_SIGNAL_FILLED'
      : 'MAIN_SIGNAL_FILLED', {
      mode: mode?.id || 'main',
      delayMinutes: mode?.delayMinutes ?? 0,
      signalNumber: signal.signalNumber,
      windowStart: window.start,
      side,
      shares: plan.shares,
      averageEntryPrice: plan.entryPrice,
      fees: plan.fees,
      totalCost,
      conservativeProbability,
      expectedEdge: plan.expectedEdge,
      riskBudget: risk.amount,
    });
    return order;
  }

  updateProbabilitySamples(window, signal, now) {
    if (!Number.isFinite(Number(signal?.upProbability))) return;
    const samples = Array.isArray(window.probabilitySamples) ? window.probabilitySamples : [];
    const previous = samples.at(-1);
    if (!previous || now - Number(previous.at) >= 5_000) {
      samples.push({ at: now, upProbability: Number(signal.upProbability) });
    }
    window.probabilitySamples = samples.filter((sample) => now - Number(sample.at) <= 30_000).slice(-20);
  }

  async processFreshSignal(window, indicator, now) {
    const side = indicator.side;
    const sideProbability = Number(indicator.sideProbability);
    if (!(sideProbability > STRATEGY.minimumSideProbability)) {
      window.status = 'WAITING_FOR_SIDE_AGREEMENT';
      window.lastEvaluation = {
        ...indicator,
        status: 'WAITING_FOR_SIDE_AGREEMENT',
        reason: `The weighted ${side} side does not agree with modeled probability above 50%.`,
      };
      return;
    }

    if (window.lastSignalSide === side) {
      window.status = 'SIGNAL_ACTIVE_NO_NEW_ENTRY';
      window.lastEvaluation = { ...indicator, status: window.status, signalNumber: window.signalCount };
      return;
    }
    window.lastSignalSide = side;
    window.signalCount = (Number(window.signalCount) || 0) + 1;
    window.lastSignalAt = now;
    const signal = {
      ...indicator,
      signalNumber: window.signalCount,
      signalSide: side,
      sideProbability,
    };
    window.lastEvaluation = {
      ...signal,
      status: 'FRESH_SIGNAL',
      reason: `${side} is a fresh qualified signal; checking the latest CLOB ask and fee-adjusted edge.`,
    };

    let rawBook = null;
    try {
      rawBook = await this.marketData.getBook(this.market.tokens[side]);
      if (!this.windowHasLiveMarket(window) || this.now() >= window.end) {
        rawBook = null;
      }
    } catch (error) {
      this.state.marketFeed.error = error?.message || 'Could not load the fresh CLOB book for the signal.';
    }
    const executionAt = this.now();
    const executableSignal = { ...signal, bestAskAtSignal: this.quotes[side]?.bestAsk ?? null };
    const mainOrder = await this.executeSignal('main', window, executableSignal, rawBook, executionAt);
    window.status = mainOrder.status === 'FILLED' || mainOrder.status === 'PARTIAL_FILL_CANCELLED_REMAINDER'
      ? 'SIGNAL_TRADED'
      : 'SIGNAL_NO_FILL';
    window.lastEvaluation = {
      ...signal,
      status: window.status,
      orderStatus: mainOrder.status,
      orderReason: mainOrder.reason,
      reason: mainOrder.reason,
    };

    const elapsedMs = Math.max(0, executionAt - Number(window.start));
    for (const delayMinutes of DELAY_MINUTES) {
      const mode = this.state.shadowModes[String(delayMinutes)];
      const counts = window.shadowSignalCounts || (window.shadowSignalCounts = {});
      const blockedCounts = window.shadowBlockedSignalCounts || (window.shadowBlockedSignalCounts = {});
      if (elapsedMs < delayMinutes * 60_000) {
        mode.blockedSignals += 1;
        blockedCounts[String(delayMinutes)] = Number(blockedCounts[String(delayMinutes)] || 0) + 1;
        continue;
      }
      counts[String(delayMinutes)] = Number(counts[String(delayMinutes)] || 0) + 1;
      await this.executeSignal(delayMinutes, window, executableSignal, rawBook, executionAt);
    }
    this.state.lastTradePrices = this.state.lastTradePrices || { UP: null, DOWN: null };
    this.state.updatedAt = executionAt;
  }

  async finishExpiredWindows(now) {
    for (const window of this.state.windows) {
      if (window.closedAt || now < Number(window.end)) continue;
      for (const position of this.state.positions.filter((item) =>
        Number(item.windowStart) === Number(window.start)
        && item.status === 'OPEN'
        && Number(item.remainingShares) > EPSILON)) {
        position.status = 'PENDING_RESOLUTION';
        position.pendingResolutionSince = now;
        position.markBid = null;
        position.markUpdatedAt = null;
      }
      for (const mode of Object.values(this.state.shadowModes || {})) {
        for (const position of mode.account.positions.filter((item) =>
          Number(item.windowStart) === Number(window.start)
          && item.status === 'OPEN'
          && Number(item.remainingShares) > EPSILON)) {
          position.status = 'PENDING_RESOLUTION';
          position.pendingResolutionSince = now;
          position.markBid = null;
          position.markUpdatedAt = null;
        }
      }
      window.closedAt = now;
      window.status = 'WINDOW_ENDED';
      this.log('WINDOW_ENDED', {
        windowStart: window.start,
        timeframe: '15m',
        signalCount: window.signalCount,
      });
    }
  }

  async resolvePendingPositions(now) {
    await BtcLimitMartingaleBot.prototype.resolvePendingPositions.call(this, now);
    const due = [];
    for (const mode of Object.values(this.state.shadowModes || {})) {
      const grouped = new Map();
      for (const position of mode.account.positions) {
        if (position.status !== 'PENDING_RESOLUTION' || !position.marketId) continue;
        const marketId = String(position.marketId);
        const group = grouped.get(marketId) || [];
        group.push(position);
        grouped.set(marketId, group);
      }
      for (const [marketId, positions] of grouped) {
        const lastAttempt = Number(mode.resolutionAttempts?.[marketId]) || 0;
        if (now - lastAttempt < STRATEGY.resolutionPollMs) continue;
        mode.resolutionAttempts[marketId] = now;
        due.push({ mode, marketId, positions });
      }
    }
    const marketIds = [...new Set(due.map(({ marketId }) => marketId))];
    const results = await Promise.all(marketIds.map(async (marketId) => {
      try {
        const market = await this.marketData.getMarket(marketId);
        const winner = this.marketData.resolvedWinner(market);
        return { marketId, winner };
      } catch (error) {
        this.state.marketFeed.error = error?.message || 'Could not read official shadow-market resolution.';
        return { marketId, winner: null };
      }
    }));
    const winners = new Map(results.map((result) => [result.marketId, result.winner]));
    for (const { mode, marketId, positions } of due) {
      const winner = winners.get(marketId);
      if (winner !== 'UP' && winner !== 'DOWN') continue;
      for (const position of positions) {
        this.settleShadowPosition(mode, position, winner, now);
      }
      delete mode.resolutionAttempts[marketId];
    }
  }

  settleShadowPosition(mode, position, winner, now) {
    if (position.finishedAt) return;
    const account = mode.account;
    const shares = Number(position.remainingShares) || 0;
    const basis = Number(position.remainingCostBasis) || 0;
    const payout = position.side === winner ? shares : 0;
    const pnl = payout - basis;
    account.cash = round(Number(account.cash) + payout);
    account.realizedPnl = round(Number(account.realizedPnl) + pnl);
    position.settlementProceeds = round((Number(position.settlementProceeds) || 0) + payout);
    position.realizedPnl = round((Number(position.realizedPnl) || 0) + pnl);
    position.remainingShares = 0;
    position.remainingCostBasis = 0;
    position.resolutionWinner = winner;
    position.settledAt = now;
    position.finishedAt = now;
    position.updatedAt = now;
    position.status = position.side === winner ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
    const trade = {
      id: `btc-trade-${position.id}`,
      positionId: position.id,
      strategyId: STRATEGY.id,
      mode: mode.id,
      delayMinutes: mode.delayMinutes,
      timeframe: '15m',
      marketId: position.marketId,
      marketSlug: position.marketSlug,
      windowStart: position.windowStart,
      windowEnd: position.windowEnd,
      side: position.side,
      outcome: position.status,
      entryShares: position.shares,
      entryCost: position.totalEntryCost,
      entryFees: position.totalEntryFees,
      averageEntryPrice: position.averageEntryPrice,
      allInAveragePrice: position.allInAveragePrice,
      settlementProceeds: payout,
      realizedPnl: pnl,
      resolutionWinner: winner,
      entrySignal: position.entrySignal,
      openedAt: position.openedAt,
      closedAt: now,
    };
    account.trades.unshift(trade);
    account.trades.length = Math.min(account.trades.length, MAX_ROWS);
    this.log('SHADOW_POSITION_RESOLVED', {
      mode: mode.id,
      windowStart: position.windowStart,
      side: position.side,
      winner,
      realizedPnl: pnl,
    });
  }

  updateOneEquityCurve(account, now) {
    if (now - Number(account.lastEquitySampleAt || 0) < STRATEGY.equitySampleMs) return;
    const active = (account.positions || []).filter((position) =>
      ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
      && Number(position.remainingShares) > EPSILON);
    let markedValue = 0;
    let complete = true;
    for (const position of active) {
      const quote = position.status === 'OPEN' && Number(position.windowStart) === Number(this.currentWindow?.start)
        ? this.freshQuote(position.side, now) : null;
      const bid = Number(quote?.bestBid);
      if (!Number.isFinite(bid)) {
        complete = false;
        break;
      }
      markedValue += bid * Number(position.remainingShares);
    }
    account.equityCurve ||= [];
    account.equityCurve.push({
      at: now,
      equity: complete ? round(Number(account.cash) + markedValue) : null,
    });
    account.equityCurve = account.equityCurve.slice(-MAX_EQUITY_POINTS);
    account.lastEquitySampleAt = now;
  }

  updateEquityCurve(now) {
    if (now - Number(this.state.lastEquitySampleAt || 0) < STRATEGY.equitySampleMs) return;
    const active = this.state.positions.filter((position) =>
      ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
      && Number(position.remainingShares) > EPSILON);
    let markedValue = 0;
    let complete = true;
    for (const position of active) {
      const quote = position.status === 'OPEN' && Number(position.windowStart) === Number(this.currentWindow?.start)
        ? this.freshQuote(position.side, now) : null;
      const bid = Number(quote?.bestBid);
      if (!Number.isFinite(bid)) {
        complete = false;
        break;
      }
      markedValue += bid * Number(position.remainingShares);
    }
    this.state.equityCurve.push({
      at: now,
      equity: complete ? round(Number(this.state.account.cash) + markedValue) : null,
    });
    this.state.equityCurve = this.state.equityCurve.slice(-MAX_EQUITY_POINTS);
    for (const mode of Object.values(this.state.shadowModes || {})) {
      this.updateOneEquityCurve(mode.account, now);
    }
    this.state.lastEquitySampleAt = now;
  }

  statusMessage(window, now) {
    if (!window) return 'Waiting for the next BTC 15-minute market.';
    if (!window.marketId) return window.marketError || 'Waiting for Polymarket to publish the current BTC 15-minute market.';
    if (!windowHasReference(window)) return window.referenceError || 'Waiting for the exact-window Chainlink opening reference.';
    if (window.lastEvaluation?.status && window.lastEvaluation.status !== 'SIGNAL') {
      return window.lastEvaluation.reason || 'Waiting for fresh Binance indicator data.';
    }
    if (window.status === 'SIGNAL_ACTIVE_NO_NEW_ENTRY') {
      return `The ${window.lastSignalSide} signal remains active; waiting for a new opposite-side signal.`;
    }
    if (window.lastEvaluation?.status === 'FRESH_SIGNAL') {
      return `Fresh ${window.lastSignalSide} signal evaluated for the main account and eligible shadow modes.`;
    }
    if (now >= window.end) return 'Window ended; filled positions are held for official market resolution.';
    return 'Evaluating the weighted BTC direction indicator against fresh Polymarket asks and fees.';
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
      if (!this.windowHasLiveMarket(window)) {
        window.status = 'WAITING_FOR_LIVE_MARKET';
      } else if (window.marketId && now < window.end) {
        this.requestOpeningReference(window, now);
        const signal = this.indicator.evaluate(
          this.market,
          now,
          window.probabilitySamples || [],
          window.openingReference,
        );
        window.lastEvaluation = signal;
        this.updateProbabilitySamples(window, signal, now);
        if (signal.status === 'SIGNAL' && SIDES.includes(signal.side)
          && Number(signal.sideProbability) > STRATEGY.minimumSideProbability) {
          await this.processFreshSignal(window, signal, now);
        } else if (signal.status === 'SIGNAL') {
          window.status = 'WAITING_FOR_SIDE_AGREEMENT';
          window.lastEvaluation = {
            ...signal,
            status: 'WAITING_FOR_SIDE_AGREEMENT',
            reason: `The weighted ${signal.side} side needs modeled probability above 50%.`,
          };
        } else {
          window.status = signal.status || 'WAITING_FOR_INDICATOR';
        }
      }
      await this.resolvePendingPositions(now);
      this.updateEquityCurve(now);
      this.state.updatedAt = now;
      this.state.status = 'running';
      this.state.statusMessage = this.statusMessage(window, now);
      await this.persist();
    } catch (error) {
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = error?.message || 'The 15-minute paper bot encountered an update error.';
      this.log('BOT_UPDATE_ERROR', { message: this.state.statusMessage });
      await this.persist();
    } finally {
      this.busy = false;
    }
    return this.snapshot(now);
  }

  snapshot(now = this.now()) {
    const window = this.currentWindow;
    const activeMain = this.state.positions.filter((position) =>
      ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
      && Number(position.remainingShares) > EPSILON);
    let mainFloating = 0;
    let mainMarkedValue = 0;
    let mainUnmarked = 0;
    const mainPositions = activeMain.map((position) => {
      const quote = position.status === 'OPEN' && Number(position.windowStart) === Number(window?.start)
        ? this.freshQuote(position.side, now) : null;
      const bid = Number(quote?.bestBid);
      const marketValue = Number.isFinite(bid) ? bid * Number(position.remainingShares) : null;
      const floatingPnl = marketValue == null ? null : marketValue - Number(position.remainingCostBasis);
      if (floatingPnl == null) mainUnmarked += 1;
      else {
        mainFloating += floatingPnl;
        mainMarkedValue += marketValue;
      }
      return { ...position, markBid: Number.isFinite(bid) ? bid : null, floatingPnl };
    });
    const account = this.state.account;
    const mainAccount = {
      startingCapital: account.startingCapital,
      cash: account.cash,
      settledBalance: Number(account.startingCapital) + Number(account.realizedPnl),
      closedCapital: Number(account.startingCapital) + Number(account.realizedPnl),
      realizedPnl: account.realizedPnl,
      floatingPnl: mainFloating,
      floatingPnlComplete: mainUnmarked === 0,
      estimatedEquity: mainUnmarked === 0 ? Number(account.cash) + mainMarkedValue : null,
      openPositions: activeMain.length,
      totalTrades: this.state.trades.length,
      wins: this.state.trades.filter((trade) => Number(trade.realizedPnl) > EPSILON).length,
      losses: this.state.trades.filter((trade) => Number(trade.realizedPnl) < -EPSILON).length,
      fees: account.totalFees,
      unmarkedPositions: mainUnmarked,
      unresolvedExposure: this.exposureFor(account),
      availableCash: account.cash,
    };
    const shadowModes = DELAY_MINUTES.map((delayMinutes) => {
      const mode = this.state.shadowModes[String(delayMinutes)];
      const shadowAccount = mode.account;
      const active = shadowAccount.positions.filter((position) =>
        ['OPEN', 'PENDING_RESOLUTION'].includes(position.status)
        && Number(position.remainingShares) > EPSILON);
      let floatingPnl = 0;
      let markedValue = 0;
      let unmarked = 0;
      const positions = active.map((position) => {
        const quote = position.status === 'OPEN'
          && Number(position.windowStart) === Number(window?.start)
          ? this.freshQuote(position.side, now) : null;
        const bid = Number(quote?.bestBid);
        const value = Number.isFinite(bid) ? bid * Number(position.remainingShares) : null;
        const pnl = value == null ? null : value - Number(position.remainingCostBasis);
        if (pnl == null) unmarked += 1;
        else {
          floatingPnl += pnl;
          markedValue += value;
        }
        return { ...position, markBid: Number.isFinite(bid) ? bid : null, floatingPnl: pnl };
      });
      const delayStart = Number(window?.start) + delayMinutes * 60_000;
      const closedTrades = shadowAccount.trades || [];
      return {
        id: mode.id,
        delayMinutes,
        blockedUntil: window ? delayStart : null,
        secondsUntilActive: window ? Math.max(0, Math.ceil((delayStart - now) / 1000)) : null,
        blockedNow: Boolean(window && now < delayStart),
        startingCapital: shadowAccount.startingCapital,
        cash: shadowAccount.cash,
        settledBalance: Number(shadowAccount.startingCapital) + Number(shadowAccount.realizedPnl),
        realizedPnl: shadowAccount.realizedPnl,
        floatingPnl,
        floatingPnlComplete: unmarked === 0,
        estimatedEquity: unmarked === 0 ? Number(shadowAccount.cash) + markedValue : null,
        openPositions: active.length,
        totalTrades: closedTrades.length,
        wins: closedTrades.filter((trade) => Number(trade.realizedPnl) > EPSILON).length,
        losses: closedTrades.filter((trade) => Number(trade.realizedPnl) < -EPSILON).length,
        fees: shadowAccount.totalFees,
        blockedSignals: mode.blockedSignals,
        attemptedSignals: mode.attemptedSignals,
        filledSignals: mode.filledSignals,
        unresolvedExposure: this.exposureFor(shadowAccount),
        positions,
        trades: closedTrades.slice(0, 20),
        orders: mode.orders.slice(0, 20),
        equityCurve: (shadowAccount.equityCurve || []).slice(-500),
      };
    });
    const quotes = Object.fromEntries(SIDES.map((side) => {
      const quote = this.freshQuote(side, now);
      return [side, quote ? {
        status: quote.status,
        bestBid: quote.bestBid,
        bidSize: quote.bidSize,
        bestAsk: quote.bestAsk,
        askSize: quote.askSize,
        updatedAt: quote.updatedAt,
        ageMs: Math.max(0, now - quote.updatedAt),
      } : {
        status: 'STALE_OR_MISSING',
        bestBid: null,
        bidSize: 0,
        bestAsk: null,
        askSize: 0,
        updatedAt: null,
        ageMs: null,
      }];
    }));
    const latestOrders = this.state.orders.filter((order) =>
      Number(order.windowStart) === Number(window?.start)).slice(0, 30);
    const feed = this.indicator.snapshot();
    return {
      now,
      mode: STRATEGY.mode,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.persistenceError,
      strategy: {
        ...STRATEGY,
        timeframe: '15m',
        execution: STRATEGY.execution,
        sizing: STRATEGY.sizing,
        shadowRule: STRATEGY.shadowRule,
        resolution: 'A correct Polymarket resolution pays $1 per share; an incorrect side pays $0. The Chainlink 60-second TWAP determines the market result.',
      },
      account: mainAccount,
      currentWindow: window ? {
        ...window,
        elapsedMs: Math.max(0, now - Number(window.start)),
        secondsRemaining: Math.max(0, Math.ceil((Number(window.end) - now) / 1000)),
        quotes,
        entries: latestOrders,
        orders: latestOrders,
        signalCount: Number(window.signalCount) || 0,
      } : null,
      model: {
        status: window?.lastEvaluation?.status || 'WAITING',
        type: 'Weighted BTC direction indicator with Chainlink opening reference',
        direction: window?.lastEvaluation?.side || null,
        upProbability: window?.lastEvaluation?.upProbability ?? null,
        downProbability: window?.lastEvaluation?.downProbability ?? null,
        sideScores: {
          UP: window?.lastEvaluation?.upScore ?? null,
          DOWN: window?.lastEvaluation?.downScore ?? null,
        },
        confidence: window?.lastEvaluation?.confidence ?? null,
        source: 'Approximate weighted indicator; Binance BTCUSDT movement plus Polymarket Chainlink opening reference',
        reason: window?.lastEvaluation?.reason || 'Waiting for current BTC market, fresh spot ticks, and indicator history.',
        details: window?.lastEvaluation || null,
      },
      btcModelData: {
        ...feed,
        openingReference: window?.openingReference || null,
      },
      feed: {
        source: 'Polymarket CLOB + Binance BTCUSDT aggregate trades / one-minute klines + Chainlink open reference',
        indicator: feed,
        startError: this.indicatorStartError || null,
      },
      marketFeed: { ...this.state.marketFeed },
      positions: mainPositions,
      orders: this.state.orders.slice(0, 100),
      trades: this.state.trades.slice(0, 100),
      shadowModes,
      equityCurve: this.state.equityCurve.slice(-500),
      historyReset: { ...this.state.historyReset },
      strategyMigration: this.state.strategyMigration || null,
      persistence: {
        enabled: Boolean(this.store),
        error: this.persistenceError,
        lastSavedAt: this.state.persistence.lastSavedAt,
      },
      events: this.state.events.slice(0, 30),
      risk: {
        availableCash: account.cash,
        unresolvedExposure: this.exposureFor(account),
        maxConcurrentExposureUsd: STRATEGY.maxConcurrentExposureUsd,
      },
    };
  }
}

function windowHasReference(window) {
  return Boolean(window?.openingReference
    && Number(window.openingReference.referenceTimestamp) === Number(window.start)
    && window.openingReference.source === 'POLYMARKET_CHAINLINK_OPEN_REFERENCE'
    && Number(window.openingReference.price) > 0);
}

Btc15mIndicatorBot.STRATEGY = STRATEGY;
Btc15mIndicatorBot.HISTORY_RESET_REQUEST_ID = HISTORY_RESET_REQUEST_ID;
Btc15mIndicatorBot.PAPER_LEDGER_FILENAME = PAPER_LEDGER_FILENAME;
Btc15mIndicatorBot.buildBuyPlan = buildBuyPlan;

module.exports = {
  Btc15mIndicatorBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  buildBuyPlan,
  createShadowMode,
};
