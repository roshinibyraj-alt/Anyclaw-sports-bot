'use strict';

// Paper-only BTC five-minute band-entry strategy. Market discovery and CLOB
// data are provided by the shared market bot; this class owns strategy accounting.
const { BtcLimitMartingaleBot: MarketBot } = require('./btc-limit-martingale-bot');
const { feeScheduleFor, takerFeePerShare } = require('./btc-volatility-edge-strategy');
const {
  OPPOSITE,
  SIGNALLED,
  createSwitchingState,
  getRollingWinRates,
  recordCompletedWindow,
  replayAdaptiveHistory,
} = require('./btc-adaptive-switch');

const WINDOW_MS = 300_000;
const ENTRY_INTERVAL_MS = 10_000;
const ENTRY_CUTOFF_MS = 120_000;
const ENTRY_MIN_ASK = 0.25;
const ENTRY_MAX_ASK = 0.45;
const ENTRY_NOTIONAL = 50;
const STARTING_CAPITAL = 10_000;
const EPS = 1e-8;
const NOTIONAL_EPS = 1e-6;
const SIDES = ['UP', 'DOWN'];
const ENTRY_BLOCKS_PER_WINDOW = ENTRY_CUTOFF_MS / ENTRY_INTERVAL_MS;
const MAX_TRADES = 5000;
const MAX_WINDOWS = 1000;
const MAX_POSITIONS = 2000;

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-10s-adaptive-side-switch-paper-v1',
  name: 'BTC 5m · 10s adaptive signal/opposite-side band buys',
  mode: 'PAPER ONLY',
  entryOrderType: 'MARKET',
  signalSource: 'Polymarket CLOB UP/DOWN order books',
  windowMs: WINDOW_MS,
  startingCapital: STARTING_CAPITAL,
  entryIntervalMs: ENTRY_INTERVAL_MS,
  entryBlocksPerWindow: ENTRY_BLOCKS_PER_WINDOW,
  entryNotional: ENTRY_NOTIONAL,
  entryMinAsk: ENTRY_MIN_ASK,
  entryMaxAsk: ENTRY_MAX_ASK,
  entryCutoffMs: ENTRY_CUTOFF_MS,
  entryFormula: 'At each 10-second block from the start of the five-minute window until 2:00 elapsed, check UP and DOWN signal sides independently. If a signal side’s best ask enters the inclusive $0.25-$0.45 band at any point before the block expires, immediately market-buy $50 of the side selected by the adaptive mode. In OPPOSITE mode, UP signal buys DOWN and DOWN signal buys UP; in SIGNALLED mode, each signal buys that same side. Each signal side can trigger once per block.',
  modeSwitchRule: 'Use the last 10 scored traded windows. Switch from OPPOSITE to SIGNALLED when opposite-side win rate is below 61%. Switch from SIGNALLED back to OPPOSITE only after two consecutive readings with signal-side win rate at or below 40% and opposite-side win rate at or above 70%. A window is a win only when its net P&L is positive. Mode changes apply to the next window without a submitted entry. The inactive side is scored from captured reference asks and estimated taker fees, not actual fills.',
  exitRule: 'At 2:00 elapsed, stop submitting new entries. At five-minute window end, hold filled positions until the official market result. No price-based take-profit, stop-loss, recovery carry, or rearming is used.',
  entryFeeModel: 'Each order targets $50 in gross share notional; taker fees are charged separately from available cash. Market buys sweep the selected purchase side’s visible asks and may execute above its reference ask. Any unfilled notional is cancelled immediately. Positions settle at $1 per winning share and $0 per losing share after official resolution.',
  replaySeed: 'Opening realized P&L and cash include a 70-window counterfactual strategy replay. The signal-side arm estimates fills from logged asks and does not include additional sweep slippage or cash constraints; it is not actual trading profit.',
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
    settlements: 0,
  };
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
    entriesClosedAt: null,
    realizedPnl: 0,
    strategyMode: null,
    strategyCandidates: [],
    strategyHistoryRecorded: false,
    entryBlocks: {},
    entryOrders: [],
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
    strategySwitching: createSwitchingState(),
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
    this.replaySeed = options.replaySeed || null;
    this.dirty = true;
  }

  async initialize() {
    const saved = this.store?.load?.();
    if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
        || !Number.isFinite(Number(saved.account?.cash))) {
        throw new Error('The saved ledger does not match the adaptive five-minute strategy; it was left untouched.');
      }
      this.state = saved;
    } else if (this.replaySeed) {
      this.seedReplayHistory(this.replaySeed);
    }
    this.state.strategySwitching = createSwitchingState(this.state.strategySwitching || {});
    for (const window of this.state.windows) {
      window.entriesClosedAt ??= null;
      window.realizedPnl = Number(window.realizedPnl) || 0;
      window.strategyMode ||= this.state.strategySwitching.activeMode;
      window.strategyCandidates ||= [];
      window.strategyHistoryRecorded ??= false;
      window.entryBlocks ||= {};
      window.entryOrders ||= [];
    }
    this.state.status = 'running';
    this.state.persistence = { ...this.state.persistence, enabled: Boolean(this.store), error: null };
    await this.persist();
    return this;
  }

  seedReplayHistory(seed) {
    const replay = replayAdaptiveHistory(seed.windows, seed.entryRule || {});
    const estimatedFees = replay.windows.reduce((sum, replayWindow, index) => {
      const source = seed.windows[index] || {};
      return sum + Number(replayWindow.activeMode === SIGNALLED
        ? source.signalledFees || 0 : source.oppositeFees || 0);
    }, 0);
    this.state.strategySwitching = replay.switching;
    this.state.account.cash = round(STARTING_CAPITAL + replay.netPnl, 6);
    this.state.account.realizedPnl = replay.netPnl;
    this.state.account.replaySeedPnl = replay.netPnl;
    this.state.historyReset = {
      ...(this.state.historyReset || {}),
      simulatedReplay: {
        windowCount: replay.windowCount,
        netPnl: replay.netPnl,
        finalMode: replay.activeMode,
        switchCount: replay.switchHistory.length,
        estimatedFees: round(estimatedFees, 2),
        startingCapital: STARTING_CAPITAL,
        endingPaperCash: round(STARTING_CAPITAL + replay.netPnl, 2),
        source: seed.generatedFrom?.source || 'Counterfactual historical replay',
        limitations: 'Estimated signal-side fills use logged signal asks; no additional book-sweep slippage or cash limits. This is simulated history, not actual fills or profit.',
      },
    };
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
      window.strategyMode = this.state.strategySwitching.activeMode;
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
    if (window.entryOrders.length === 0) {
      window.strategyMode = this.state.strategySwitching.activeMode;
    }
    const cutoffAt = window.start + ENTRY_CUTOFF_MS;
    if (now >= cutoffAt) {
      if (!window.entriesClosedAt) {
        this.cancelUnfilledOrders(window, 'CANCELLED_ENTRY_CUTOFF');
        window.entriesClosedAt = cutoffAt;
        this.log('ENTRY_CUTOFF_REACHED', {
          windowStart: window.start,
          cutoffAt: window.entriesClosedAt,
        });
      }
      return;
    }

    const elapsed = now - window.start;
    if (elapsed < 0) return;
    const blockIndex = Math.floor(elapsed / ENTRY_INTERVAL_MS);
    if (blockIndex < 0 || blockIndex >= ENTRY_BLOCKS_PER_WINDOW) return;
    const blockStart = window.start + blockIndex * ENTRY_INTERVAL_MS;
    const blockEnd = Math.min(blockStart + ENTRY_INTERVAL_MS, cutoffAt);
    const block = this.getOrCreateEntryBlock(window, blockIndex, blockStart, blockEnd);
    window.currentEntryBlockIndex = blockIndex;
    window.currentEntryBlockEndsAt = blockEnd;

    for (const side of SIDES) {
      if (block.sideStatus[side] !== 'WAITING') continue;
      const quote = this.usableQuote(side, now);
      const ask = Number(quote?.bestAsk);
      if (!Number.isFinite(ask)
        || ask < ENTRY_MIN_ASK - EPS
        || ask > ENTRY_MAX_ASK + EPS) continue;
      this.placeBandMarketBuy(window, block, side, ask, now);
    }
  }

  getOrCreateEntryBlock(window, index, start, end) {
    const key = String(index);
    if (window.entryBlocks[key]) return window.entryBlocks[key];
    const block = {
      index,
      start,
      end,
      sideStatus: { UP: 'WAITING', DOWN: 'WAITING' },
      orderIds: { UP: null, DOWN: null },
    };
    window.entryBlocks[key] = block;
    this.dirty = true;
    return block;
  }

  placeBandMarketBuy(window, block, side, ask, now) {
    const signalSide = side;
    const oppositeSide = signalSide === 'UP' ? 'DOWN' : 'UP';
    const mode = window.strategyMode || this.state.strategySwitching.activeMode;
    const purchaseSide = mode === SIGNALLED ? signalSide : oppositeSide;
    const purchaseQuote = this.usableQuote(purchaseSide, now);
    const purchaseAsk = Number(purchaseQuote?.bestAsk);
    const purchaseReferenceAsk = Number.isFinite(purchaseAsk) ? round(purchaseAsk, 6) : null;
    const oppositeQuote = this.usableQuote(oppositeSide, now);
    const oppositeAsk = Number(oppositeQuote?.bestAsk);
    const schedule = feeScheduleFor(this.market);
    const orderId = `band-${window.start}-${block.index}-${signalSide}`;
    const order = {
      id: orderId,
      positionId: `round-${window.start}-${orderId}`,
      orderType: 'MARKET',
      price: round(ask, 6),
      triggerPrice: round(ask, 6),
      signalAsk: round(ask, 6),
      referenceAsk: purchaseReferenceAsk,
      phase: 'TEN_SECOND_BAND',
      signalSide,
      purchaseSide,
      strategyMode: mode,
      status: 'SUBMITTED',
      placedAt: now,
      requestedNotional: ENTRY_NOTIONAL,
      filledShares: 0,
      entryBlockIndex: block.index,
      blockStartedAt: block.start,
      blockExpiresAt: block.end,
    };
    block.sideStatus[signalSide] = 'SUBMITTED';
    block.orderIds[signalSide] = orderId;
    window.entryOrders.push(order);
    this.log('BAND_MARKET_BUY_SUBMITTED', {
      signalSide,
      purchaseSide,
      strategyMode: mode,
      signalAsk: order.signalAsk,
      purchaseReferenceAsk: order.referenceAsk,
      requestedNotional: ENTRY_NOTIONAL,
      blockIndex: block.index,
      blockExpiresAt: block.end,
      windowStart: window.start,
    });
    this.executeMarketBuy(window, order, now);
    if (order.filledShares > EPS) {
      window.strategyCandidates.push({
        signalSide,
        notional: ENTRY_NOTIONAL,
        feeRate: Number(schedule?.rate ?? 0),
        feeExponent: Number(schedule?.exponent ?? 1),
        references: {
          [OPPOSITE]: {
            purchaseSide: oppositeSide,
            ask: Number.isFinite(oppositeAsk) && oppositeAsk > 0 && oppositeAsk < 1
              ? round(oppositeAsk, 6) : null,
          },
          [SIGNALLED]: {
            purchaseSide: signalSide,
            ask: round(ask, 6),
          },
        },
      });
      this.dirty = true;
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

  executeMarketBuy(window, order, now) {
    if (order.status !== 'SUBMITTED') return;
    const signalSide = order.signalSide;
    const side = order.purchaseSide;
    const requestedNotional = Number(order.requestedNotional);
    const quote = this.usableQuote(side, now);
    const book = this.books[side];
    const asks = (book?.asks || []).filter((level) =>
      Number(level.availableSize ?? level.size) > EPS);
    const block = window.entryBlocks[String(order.entryBlockIndex)];
    if (!quote || quote.bestAsk == null || !asks.length) {
      order.status = 'UNFILLED_NO_LIQUIDITY';
      order.completedAt = now;
      order.filledNotional = 0;
      order.remainderNotional = requestedNotional;
      order.remainderStatus = 'CANCELLED_IMMEDIATELY';
      if (block) block.sideStatus[signalSide] = order.status;
      this.dirty = true;
      this.log('MARKET_BUY_SKIPPED', {
        reason: 'NO_FRESH_ASK_LIQUIDITY',
        signalSide,
        purchaseSide: side,
        requestedNotional,
        signalAsk: order.signalAsk,
        purchaseReferenceAsk: order.referenceAsk,
        windowStart: window.start,
      });
      return;
    }

    if (!(requestedNotional > EPS) || !Number.isFinite(requestedNotional)) {
      order.status = 'SKIPPED_INVALID_NOTIONAL';
      order.completedAt = now;
      order.filledNotional = 0;
      order.remainderNotional = 0;
      if (block) block.sideStatus[signalSide] = order.status;
      this.dirty = true;
      return;
    }

    const schedule = feeScheduleFor(this.market);
    let position = this.state.positions.find((item) => item.id === order.positionId);
    let remainingNotional = requestedNotional;
    let grossFilledCost = 0;
    let feesPaid = 0;
    let cashLimited = false;

    for (const level of asks) {
      if (remainingNotional <= NOTIONAL_EPS) break;
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      if (!(price > 0 && price < 1) || !(available > EPS)) continue;

      const feePerShare = takerFeePerShare(price, schedule);
      const spendPerShare = price + feePerShare;
      const cash = Math.max(0, Number(this.state.account.cash) || 0);
      let shares = Math.floor((Math.min(
        available,
        remainingNotional / price,
        cash / spendPerShare,
      ) + EPS) * 1e6) / 1e6;
      if (!(shares > EPS)) {
        cashLimited = cash + EPS < spendPerShare;
        break;
      }

      let grossCost = round(price * shares, 6);
      let fee = round(feePerShare * shares, 6);
      while (shares > EPS
        && (grossCost > remainingNotional + NOTIONAL_EPS || grossCost + fee > cash + EPS)) {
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
          signalAsk: order.signalAsk,
          rungPrice: null,
          entryReferenceAsk: order.referenceAsk,
          entryNotionalTarget: requestedNotional,
          entryBlockIndex: order.entryBlockIndex,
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
      grossFilledCost = round(grossFilledCost + grossCost, 6);
      feesPaid = round(feesPaid + fee, 6);
      remainingNotional = Math.max(0, round(remainingNotional - grossCost, 6));
    }

    order.fillCost = round(grossFilledCost, 6);
    order.filledNotional = order.fillCost;
    order.totalFees = round(feesPaid, 6);
    order.averageFillPrice = order.filledShares > EPS
      ? round(grossFilledCost / order.filledShares, 6) : null;
    order.remainderNotional = Math.max(0, round(requestedNotional - grossFilledCost, 6));
    order.completedAt = now;
    if (order.remainderNotional <= NOTIONAL_EPS) {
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

    if (block) block.sideStatus[signalSide] = order.status;
    if (order.filledShares > EPS) this.refreshQuoteAfterDepth(side, now);
    this.dirty = true;
    this.log('MARKET_BUY_EXECUTED', {
      signalSide,
      purchaseSide: side,
      orderType: 'MARKET',
      triggerPrice: order.triggerPrice,
      signalAsk: order.signalAsk,
      purchaseReferenceAsk: order.referenceAsk,
      requestedNotional,
      filledShares: order.filledShares,
      averageFillPrice: order.averageFillPrice,
      fillCost: order.fillCost,
      remainderNotional: order.remainderNotional,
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
      purchaseSide: position.side,
      signalSide: position.signalSide || position.side,
      signalAsk: position.signalAsk ?? null,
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
    for (const order of window.entryOrders || []) {
      if (['WAITING', 'SUBMITTED'].includes(order.status)) {
        order.status = reason;
        order.cancelledAt = this.now();
        const block = window.entryBlocks?.[String(order.entryBlockIndex)];
        if (block) block.sideStatus[order.signalSide] = reason;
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

  estimateWindowPnl(window, mode, winner) {
    return round((window.strategyCandidates || []).reduce((total, candidate) => {
      const reference = candidate.references?.[mode];
      const price = Number(reference?.ask);
      if (!(price > 0 && price < 1)) return total;
      const shares = Number(candidate.notional) / price;
      const feePerShare = takerFeePerShare(price, {
        rate: Number(candidate.feeRate) || 0,
        exponent: Number(candidate.feeExponent) || 1,
      });
      const fees = shares * feePerShare;
      const payout = reference.purchaseSide === winner ? shares : 0;
      return total + payout - Number(candidate.notional) - fees;
    }, 0), 6);
  }

  recordStrategyWindow(window, winner, now) {
    if (window.strategyHistoryRecorded || !winner) return;
    const filledEntries = (window.entryOrders || []).filter((order) =>
      Number(order.filledShares) > EPS);
    if (!filledEntries.length) return;

    const mode = window.strategyMode || OPPOSITE;
    const actualPnl = round(Number(window.realizedPnl) || 0, 6);
    const oppositePnl = mode === OPPOSITE
      ? actualPnl : this.estimateWindowPnl(window, OPPOSITE, winner);
    const signalledPnl = mode === SIGNALLED
      ? actualPnl : this.estimateWindowPnl(window, SIGNALLED, winner);
    const result = {
      windowStart: window.start,
      oppositePnl,
      signalledPnl,
      source: mode === OPPOSITE
        ? 'paper-opposite-and-estimated-signalled'
        : 'paper-signalled-and-estimated-opposite',
    };
    const outcome = recordCompletedWindow(this.state.strategySwitching, result);
    if (!outcome.added) return;

    window.strategyHistoryRecorded = true;
    window.resolutionWinner = winner;
    window.strategyResult = {
      ...result,
      activeMode: mode,
      actualPnl,
      completedAt: now,
      rollingRates: outcome.rates,
    };
    if (outcome.switched) {
      this.log('STRATEGY_MODE_SWITCH', {
        windowStart: window.start,
        effectiveAfterWindow: window.start,
        from: outcome.switched.from,
        to: outcome.switched.to,
        oppositeWinRate: outcome.switched.oppositeWinRate,
        signalledWinRate: outcome.switched.signalledWinRate,
        returnConfirmationCount: this.state.strategySwitching.returnConfirmationCount,
      });
    } else {
      this.dirty = true;
    }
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
      window.resolutionWinner = winner;
      this.closePosition(position, winner === position.side ? 'SETTLEMENT_WIN' : 'SETTLEMENT_LOSS', now, winner);
      const unresolved = this.state.positions.some((item) =>
        item.windowStart === window.start && ['OPEN', 'PENDING_RESOLUTION'].includes(item.status));
      if (!unresolved) {
        window.status = 'CLOSED';
        this.recordStrategyWindow(window, winner, now);
      }
    } else {
      this.closePosition(position, winner === position.side ? 'SETTLEMENT_WIN' : 'SETTLEMENT_LOSS', now, winner);
    }
    this.dirty = true;
  }

  async tick(now = this.now()) {
    if (this.busy) return this.snapshot(now);
    this.busy = true;
    try {
      await this.finishExpiredWindows(now);
      await this.resolvePendingPositions(now);
      const start = Math.floor(now / WINDOW_MS) * WINDOW_MS;
      const window = this.getOrCreateWindow(start);
      await this.discoverMarket(window, now);
      await this.refreshBooks(now);
      this.evaluate(this.now());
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
    if (window.status === 'PENDING_RESOLUTION') {
      return 'Window ended; filled positions are held for official resolution.';
    }
    if (window.closedAt) return 'Market resolved; positions are settled.';
    const entriesClosed = now >= window.start + ENTRY_CUTOFF_MS || window.entriesClosedAt;
    const modeText = window.strategyMode === SIGNALLED
      ? '10-second signals buy the signalled side'
      : '10-second signals buy the opposite side';
    if (open.length) {
      const mark = this.currentWindowMark(window, now);
      return `${open.length} open positions · marked P&L ${mark == null ? 'unpriced' : `$${mark.toFixed(2)}`} · ${entriesClosed ? 'entries closed; hold to resolution.' : `${modeText}; entries close at 2:00.`}`;
    }
    if (entriesClosed) return 'The 2:00 entry cutoff passed; any filled positions will be held to resolution.';
    return `Checking UP and DOWN signal asks every 10 seconds. Each qualifying side buys $50 of the ${window.strategyMode === SIGNALLED ? 'signalled' : 'opposite'} contract; entries stop at 2:00.`;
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

  windowSideTotals(windowStart) {
    return Object.fromEntries(SIDES.map((side) => {
      const positions = this.state.positions.filter((position) =>
        Number(position.windowStart) === Number(windowStart) && position.side === side);
      const shares = positions.reduce((sum, position) => sum + (Number(position.shares) || 0), 0);
      const entryCost = positions.reduce((sum, position) => sum + (Number(position.totalEntryCost) || 0), 0);
      return [side, {
        shares: round(shares),
        averageEntryPrice: shares > EPS ? round(entryCost / shares, 6) : null,
        entries: positions.filter((position) => Number(position.shares) > EPS).length,
      }];
    }));
  }

  snapshot(now = this.now()) {
    const window = this.currentWindow;
    const previousWindow = window
      ? this.state.windows.find((item) => Number(item.start) === Number(window.start) - WINDOW_MS) || null
      : null;
    const quotes = Object.fromEntries(SIDES.map((side) => {
      const quote = this.windowHasLiveMarket(window) ? this.freshQuote(side, now) : null;
      return [side, { bestBid: quote?.bestBid ?? null, bestAsk: quote?.bestAsk ?? null }];
    }));
    const account = this.state.account;
    const switching = this.state.strategySwitching || createSwitchingState();
    const rollingRates = getRollingWinRates(switching.windowHistory, switching.rule.lookbackWindows);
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
    const orders = window ? Object.fromEntries(SIDES.map((side) => [
      side,
      window.entryOrders
        .filter((order) => order.purchaseSide === side)
        .map((order) => ({ ...order })),
    ])) : { UP: [], DOWN: [] };
    const elapsed = window ? Math.max(0, now - window.start) : 0;
    const activeBlockIndex = window && now < window.start + ENTRY_CUTOFF_MS
      ? Math.floor(elapsed / ENTRY_INTERVAL_MS) : null;
    const activeBlock = activeBlockIndex == null ? null : {
      index: activeBlockIndex,
      start: window.start + activeBlockIndex * ENTRY_INTERVAL_MS,
      end: window.start + (activeBlockIndex + 1) * ENTRY_INTERVAL_MS,
      sideStatus: { UP: 'WAITING', DOWN: 'WAITING' },
      ...(window.entryBlocks[String(activeBlockIndex)] || {}),
    };
    return {
      now,
      mode: STRATEGY.mode,
      liveOrderSubmission: false,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.persistenceError || null,
      strategy: STRATEGY,
      strategySwitching: {
        activeMode: switching.activeMode,
        rule: { ...switching.rule },
        returnConfirmationCount: switching.returnConfirmationCount,
        rollingRates,
        scoredWindowCount: switching.windowHistory.length,
        recentWindows: switching.windowHistory.slice(-10).map((item) => ({ ...item })),
        switchHistory: switching.switchHistory.slice(-20).map((item) => ({ ...item })),
        replaySeed: this.state.historyReset?.simulatedReplay || null,
      },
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
        entryIntervalMs: ENTRY_INTERVAL_MS,
        entryNotional: ENTRY_NOTIONAL,
        entryMinAsk: ENTRY_MIN_ASK,
        entryMaxAsk: ENTRY_MAX_ASK,
        entryBlockIndex: activeBlockIndex,
        entryBlockEndsAt: activeBlock?.end ?? null,
        entryBlock: activeBlock,
        entriesOpened: window.entryOrders.length,
        filledEntries: window.entryOrders.filter((order) => Number(order.filledShares) > EPS).length,
        entriesAllowed: now < window.start + ENTRY_CUTOFF_MS && !window.closedAt,
        entriesClosedAt: window.entriesClosedAt,
        strategyMode: window.strategyMode || switching.activeMode,
        realizedPnl: round(window.realizedPnl, 2),
        combinedPnl: this.windowHasLiveMarket(window) ? this.currentWindowMark(window, now) : null,
        quotes,
        orders,
        sideTotals: this.windowSideTotals(window.start),
      } : null,
      previousWindow: previousWindow ? {
        start: previousWindow.start,
        end: previousWindow.end,
        marketTitle: previousWindow.marketTitle,
        status: previousWindow.status,
        closedAt: previousWindow.closedAt,
        strategyMode: previousWindow.strategyMode || null,
        strategyResult: previousWindow.strategyResult || null,
        sideTotals: this.windowSideTotals(previousWindow.start),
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
