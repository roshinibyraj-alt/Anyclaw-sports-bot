'use strict';

const { BtcVolatilityValueBot } = require('./btc-last-trade-drop-bot');
const {
  EPSILON,
  feeScheduleFor,
  takerFeePerShare,
} = require('./btc-volatility-edge-strategy');
const BinanceTenSecondCandleFeed = require('./binance-10s-candle-feed');
const {
  DEFAULT_ATR_LENGTH,
  DEFAULT_FACTOR,
  calculateSupertrend,
} = require('./supertrend-indicator');

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1',
  name: 'BTC 5m · persistent opposite-side Supertrend',
  mode: 'PAPER ONLY',
  market: 'BTC 5-minute UP/DOWN',
  signalSource: 'Binance BTCUSDT 10-second candles',
  indicator: 'Supertrend, ATR 10, factor 3',
  startingCapital: 2000,
  allInBudgetUsd: 150,
  entryPriceMin: 0.35,
  entryPriceMax: 0.7,
  initialWindowDelayMs: 5000,
  entryCutoffMs: 3.5 * 60_000,
  hardStopBestBid: 0.2,
  pullbackArmBestBid: 0.8,
  pullbackExitMinBestBid: 0.65,
  pullbackExitMaxBestBid: 0.7,
  windowMs: 5 * 60_000,
  signalMaxAgeMs: 10_000,
  pollIntervalMs: 500,
  equitySampleMs: 30_000,
  entryRule: 'Carry the latest active Supertrend direction into each five-minute window; a new confirmed flip updates that direction. The strategy still targets the opposite Polymarket side. Wait until its best ask is between $0.35 and $0.70, then fill a $150 all-in paper buy from visible asks only. Wait at least 5 seconds after the window opens; no new entry may start at or after 3 minutes 30 seconds elapsed.',
  reversalRule: 'A confirmed flip updates the active direction. Sell the open position on a flip only when the visible bid fills are profitable after entry and exit fees; otherwise keep holding. Once the position-side best bid has risen above $0.80, defer flip sales and only use the $0.65–$0.70 pullback exit when its fills are profitable. The $0.20 hard stop may sell at a loss. Do not enter the new side until the old position is fully sold.',
  exitRule: 'Never intentionally sell at a net loss: Supertrend-flip and pullback exits may fill only at bid levels whose proceeds after fees exceed their allocated cost basis. If the best bid rises above $0.80, arm a pullback exit and consider it when the bid returns to the inclusive $0.65–$0.70 band, subject to that profit check. A $0.20-or-lower best bid still triggers the hard stop regardless of profit. Positions still open at window end settle at the official five-minute result and may lose.',
  paperOnly: true,
  liveOrderSubmission: false,
});

const RESET_REQUEST_ID = 'anyclaw-btc5m-profit-exit-active-trend-reset-20261229-v2';
const SIDES = ['UP', 'DOWN'];
const MAX_ROWS = 5000;
const MAX_WINDOWS = 1500;
const MAX_EVENTS = 300;
const MAX_EQUITY_POINTS = 5000;
const PLAN_EPSILON_USD = 0.01;

function round(value, places = 6) {
  const scale = 10 ** places;
  return Math.round((Number(value) + Number.EPSILON) * scale) / scale;
}

function oppositeSide(side) {
  return side === 'UP' ? 'DOWN' : side === 'DOWN' ? 'UP' : null;
}

function allInBuyPlan(book, budget, schedule) {
  const asks = Array.isArray(book?.asks) ? book.asks : [];
  let shares = 0;
  let notional = 0;
  let fees = 0;
  const fills = [];
  let cashLeft = Number(budget);
  for (const [levelIndex, level] of asks.entries()) {
    const price = Number(level.price);
    const available = Number(level.availableSize ?? level.size);
    if (!(price >= STRATEGY.entryPriceMin && price <= STRATEGY.entryPriceMax)
      || !(available > EPSILON) || !(cashLeft > EPSILON)) continue;
    const feePerShare = takerFeePerShare(price, schedule);
    const byCash = cashLeft / (price + feePerShare);
    let fillShares = Math.floor(Math.min(available, byCash) * 1_000_000) / 1_000_000;
    if (!(fillShares > EPSILON)) continue;
    let gross = fillShares * price;
    let fee = round(fillShares * feePerShare, 5);
    while (fillShares > EPSILON && gross + fee > cashLeft + 1e-7) {
      fillShares = round(fillShares - 0.000001);
      gross = fillShares * price;
      fee = round(fillShares * feePerShare, 5);
    }
    if (!(fillShares > EPSILON)) continue;
    fills.push({
      price,
      shares: round(fillShares),
      notional: round(gross),
      fee,
      feePerShare: round(feePerShare, 8),
      visibleSize: available,
      levelIndex,
    });
    shares += fillShares;
    notional += gross;
    fees += fee;
    cashLeft = Number(budget) - notional - fees;
  }
  const totalCost = notional + fees;
  if (shares <= EPSILON || totalCost > Number(budget) + 1e-6
    || Number(budget) - totalCost > PLAN_EPSILON_USD) return null;
  return {
    shares: round(shares),
    notional: round(notional),
    fees: round(fees, 5),
    totalCost: round(totalCost),
    remainingBudget: round(Number(budget) - totalCost, 6),
    averagePrice: round(notional / shares),
    allInAveragePrice: round(totalCost / shares),
    fills,
  };
}

function createInitialState(now, historyReset = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY.id,
    createdAt: now,
    updatedAt: now,
    status: 'starting',
    statusMessage: 'Starting the BTC five-minute Supertrend paper bot.',
    account: {
      startingCapital: STRATEGY.startingCapital,
      cash: STRATEGY.startingCapital,
      realizedPnl: 0,
      totalEntryCost: 0,
      totalFees: 0,
    },
    currentWindowStart: null,
    windows: [],
    positions: [],
    orders: [],
    trades: [],
    events: [],
    equityCurve: [{ at: now, equity: STRATEGY.startingCapital, cash: STRATEGY.startingCapital }],
    lastEquitySampleAt: now,
    lastProcessedCandleEndAt: now,
    marketFeed: {
      status: 'WAITING',
      connectedAt: null,
      lastMessageAt: null,
      reconnectCount: 0,
      error: null,
    },
    supertrend: {
      status: 'WARMING',
      candles: [],
      currentTrend: null,
      currentSignal: null,
      updatedAt: now,
    },
    historyReset: historyReset || {
      requestId: RESET_REQUEST_ID,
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

class BtcSupertrendFlipBot extends BtcVolatilityValueBot {
  constructor(options = {}) {
    super({
      ...options,
      windowMs: STRATEGY.windowMs,
      pollIntervalMs: options.pollIntervalMs || STRATEGY.pollIntervalMs,
    });
    this.indicatorFeed = options.indicatorFeed || new BinanceTenSecondCandleFeed({ now: this.now });
    this.initialHistoryReset = options.historyReset || null;
    this.activationAt = null;
    this.lastCandleRows = [];
    this.entrySequence = 0;
    this.persistenceDirty = true;
    this.state = createInitialState(this.now(), this.initialHistoryReset);
    this.state.persistence.enabled = Boolean(this.store);
  }

  async initialize() {
    const saved = this.store?.load?.();
    const requestedLedgerReset = Boolean(saved
      && this.initialHistoryReset?.requestId === RESET_REQUEST_ID
      && saved.historyReset?.requestId !== RESET_REQUEST_ID);
    if (requestedLedgerReset) {
      this.state = createInitialState(this.now(), this.initialHistoryReset);
      this.entrySequence = 0;
    } else if (saved) {
      if (saved.schemaVersion !== 1 || saved.strategyId !== STRATEGY.id
        || !saved.account || !Number.isFinite(Number(saved.account.cash))
        || !Array.isArray(saved.positions) || !Array.isArray(saved.trades)) {
        throw new Error('The saved ledger does not match the active BTC Supertrend strategy.');
      }
      this.state = saved;
      this.state.windows = Array.isArray(this.state.windows) ? this.state.windows : [];
      this.state.positions = Array.isArray(this.state.positions) ? this.state.positions : [];
      this.state.orders = Array.isArray(this.state.orders) ? this.state.orders : [];
      this.state.trades = Array.isArray(this.state.trades) ? this.state.trades : [];
      this.state.events = Array.isArray(this.state.events) ? this.state.events : [];
      this.state.equityCurve = Array.isArray(this.state.equityCurve) ? this.state.equityCurve : [];
      this.state.account.totalEntryCost = Number(this.state.account.totalEntryCost) || 0;
      this.state.account.totalFees = Number(this.state.account.totalFees) || 0;
      this.entrySequence = Number(this.state.entrySequence) || this.state.positions.length;
      this.state.historyReset ||= this.initialHistoryReset || createInitialState(this.now()).historyReset;
      for (const window of this.state.windows) {
        window.carryForwardPending ??= false;
      }
      for (const position of this.state.positions) {
        position.highWaterBestBid = position.highWaterBestBid != null
          && Number.isFinite(Number(position.highWaterBestBid))
          ? Number(position.highWaterBestBid) : null;
        position.pullbackExitArmed = Boolean(position.pullbackExitArmed);
      }
    } else {
      this.state = createInitialState(this.now(), this.initialHistoryReset);
      this.entrySequence = 0;
    }
    this.state.status = 'running';
    this.state.persistence ||= { enabled: Boolean(this.store), error: null, lastSavedAt: null };
    this.state.persistence.enabled = Boolean(this.store);
    this.state.persistence.error = null;
    this.state.lastProcessedCandleEndAt = Math.max(
      Number(this.state.lastProcessedCandleEndAt) || 0,
      this.now(),
    );
    await this.persist();
    return this;
  }

  log(type, detail = {}) {
    this.persistenceDirty = true;
    return super.log(type, detail);
  }

  async persist() {
    await super.persist();
    this.persistenceDirty = false;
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
        carryForwardPending: true,
        positionIds: [],
        signalCount: 0,
        lastSignal: null,
        pendingSignal: null,
        pendingExitPositionId: null,
        pendingExitReason: null,
        exitOrderId: null,
        entryCutoffReached: false,
        closedAt: null,
        winner: null,
      };
      this.state.windows.push(window);
      this.state.windows = this.state.windows.slice(-MAX_WINDOWS);
      this.log('WINDOW_STARTED', { windowStart: start, windowEnd: window.end });
    } else {
      window.positionIds ||= [];
      window.signalCount = Number(window.signalCount) || 0;
      window.carryForwardPending ??= true;
      window.pendingSignal ??= null;
      window.pendingExitPositionId ??= null;
      window.pendingExitReason ??= null;
      window.exitOrderId ??= null;
      window.entryCutoffReached ??= false;
    }
    this.state.currentWindowStart = start;
    return window;
  }

  start() {
    if (this.running) return;
    this.activationAt = this.now();
    this.state.lastProcessedCandleEndAt = Math.max(
      Number(this.state.lastProcessedCandleEndAt) || 0,
      this.activationAt,
    );
    Promise.resolve(this.indicatorFeed.start()).catch((error) => {
      this.state.supertrend.status = 'ERROR';
      this.state.supertrend.error = error?.message || 'Could not start Binance candle feed.';
    });
    this.running = true;
    const cycle = async () => {
      if (!this.running) return;
      await this.tick(this.now());
      if (!this.running) return;
      this.timer = setTimeout(cycle, this.pollIntervalMs);
      this.timer.unref?.();
    };
    void cycle();
  }

  async stopAndFlush() {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.indicatorFeed.stop();
    this.closeMarketStream?.();
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 10));
    await this.persist();
  }

  processSignalRows(window, rows, now) {
    const activationAt = Number(this.activationAt) || Number(this.state.createdAt) || now;
    const lastProcessed = Math.max(
      activationAt,
      Number(this.state.lastProcessedCandleEndAt) || activationAt,
    );
    for (const row of rows) {
      if (!Number.isFinite(Number(row.endAt)) || row.endAt <= lastProcessed || row.endAt > now) continue;
      this.state.lastProcessedCandleEndAt = row.endAt;
      if (!row.marker) continue;
      const isActiveWindow = row.endAt > window.start
        && row.endAt < window.end
        && now < window.end
        && !window.closedAt;
      if (!isActiveWindow) {
        this.log('SUPERTREND_FLIP_IGNORED', {
          marker: row.marker,
          trend: row.trend,
          candleEndAt: row.endAt,
          reason: 'Flip was outside the active five-minute market window.',
        });
        continue;
      }
      if (now - row.endAt > STRATEGY.signalMaxAgeMs) {
        this.log('SUPERTREND_FLIP_IGNORED', {
          marker: row.marker,
          trend: row.trend,
          candleEndAt: row.endAt,
          ageMs: now - row.endAt,
          reason: 'Flip candle was too old to trade safely.',
        });
        continue;
      }
      this.handleSignalFlip(window, row, now);
    }
  }

  handleSignalFlip(window, candle, now) {
    window.carryForwardPending = false;
    const signalSide = candle.trend;
    const entrySide = oppositeSide(signalSide);
    if (!entrySide) return;
    const signal = {
      id: `supertrend-${candle.endAt}-${candle.trend}`,
      indicator: 'SUPERTREND',
      marker: candle.marker,
      signalSide,
      entrySide,
      candleStartAt: candle.startAt,
      candleEndAt: candle.endAt,
      signalPrice: candle.close,
      atr: candle.atr,
      supertrend: candle.supertrend,
      receivedAt: now,
    };
    window.signalCount += 1;
    window.lastSignal = signal;
    const entryOpen = now < window.start + STRATEGY.entryCutoffMs;
    window.pendingSignal = entryOpen ? signal : null;
    window.status = entryOpen ? 'WAITING_FOR_ENTRY_BAND' : 'ENTRY_CUTOFF_REACHED';
    if (!entryOpen) this.markEntryCutoff(window, now);
    this.log('SUPERTREND_FLIP', {
      windowStart: window.start,
      marker: signal.marker,
      signalSide,
      oppositeEntrySide: entrySide,
      candleClose: signal.signalPrice,
      candleEndAt: signal.candleEndAt,
      pendingRule: 'Newest confirmed flip replaces the pending entry side.',
    });
    const position = this.state.positions.find((item) =>
      item.windowStart === window.start
      && item.status === 'OPEN'
      && Number(item.remainingShares) > EPSILON);
    if (position && position.side !== entrySide) {
      if (position.pullbackExitArmed) {
        this.cancelDeferredFlipExit(window, position, now);
        window.status = 'POSITION_OPEN';
        this.log('SUPERTREND_FLIP_EXIT_DEFERRED', {
          windowStart: window.start,
          positionId: position.id,
          side: position.side,
          highWaterBestBid: position.highWaterBestBid,
          pullbackBand: [
            STRATEGY.pullbackExitMinBestBid,
            STRATEGY.pullbackExitMaxBestBid,
          ],
          reason: 'The position already exceeded $0.80; hold for its pullback exit or hard stop.',
        });
      } else {
        window.pendingExitPositionId = position.id;
        window.pendingExitReason = 'SUPERTREND_FLIP';
        position.exitReason = 'SUPERTREND_FLIP';
        position.exitRequestedAt ||= now;
        window.status = 'REVERSAL_EXIT_PENDING';
      }
    } else if (position) {
      window.pendingSignal = null;
      if (!window.exitOrderId) {
        window.pendingExitPositionId = null;
        window.pendingExitReason = null;
        window.status = 'POSITION_OPEN';
      }
    } else if (!position) {
      window.pendingExitPositionId = null;
      window.pendingExitReason = null;
      window.exitOrderId = null;
    }
  }

  cancelDeferredFlipExit(window, position, now) {
    if (window.pendingExitReason !== 'SUPERTREND_FLIP') return false;
    const order = window.exitOrderId
      ? this.state.orders.find((item) => item.id === window.exitOrderId)
      : null;
    if (order && ['PENDING', 'PARTIAL_FILL_PENDING'].includes(order.status)) {
      order.status = 'CANCELLED_HIGH_PRICE_HOLD';
      order.completedAt = now;
      order.reason = 'Remaining flip-exit quantity was cancelled after the position exceeded $0.80; waiting for the pullback exit.';
    }
    window.pendingExitPositionId = null;
    window.pendingExitReason = null;
    window.exitOrderId = null;
    position.exitReason = null;
    position.exitRequestedAt = null;
    return true;
  }

  carryActiveTrendIntoWindow(window, candle, now) {
    if (!window?.carryForwardPending || !['UP', 'DOWN'].includes(candle?.trend)) return false;
    window.carryForwardPending = false;
    const signalSide = candle.trend;
    const entrySide = oppositeSide(signalSide);
    const signal = {
      id: `supertrend-carry-${window.start}-${candle.endAt}-${signalSide}`,
      indicator: 'SUPERTREND',
      marker: signalSide === 'UP' ? 'BUY' : 'SELL',
      source: 'CARRY_FORWARD',
      signalSide,
      entrySide,
      candleStartAt: candle.startAt,
      candleEndAt: candle.endAt,
      signalPrice: candle.close,
      atr: candle.atr,
      supertrend: candle.supertrend,
      receivedAt: now,
    };
    window.signalCount += 1;
    window.lastSignal = signal;
    window.pendingSignal = now < window.start + STRATEGY.entryCutoffMs ? signal : null;
    window.status = window.pendingSignal ? 'WAITING_FOR_ENTRY_BAND' : 'ENTRY_CUTOFF_REACHED';
    if (!window.pendingSignal) this.markEntryCutoff(window, now);
    this.log('SUPERTREND_DIRECTION_CARRIED_FORWARD', {
      windowStart: window.start,
      signalSide,
      oppositeEntrySide: entrySide,
      sourceCandleEndAt: candle.endAt,
      source: 'The active Supertrend direction carries until a new confirmed flip.',
    });
    return true;
  }

  async processPendingActions(window, now) {
    if (!window || window.closedAt || now >= window.end || !this.windowHasLiveMarket(window)) return;
    if (now < window.start + STRATEGY.initialWindowDelayMs) {
      window.status = 'WAITING_FOR_INITIAL_DELAY';
      return;
    }

    let position = window.pendingExitPositionId
      ? this.state.positions.find((item) => item.id === window.pendingExitPositionId
        && item.status === 'OPEN' && Number(item.remainingShares) > EPSILON)
      : null;
    if (position) {
      const reason = window.pendingExitReason || 'SUPERTREND_FLIP';
      const closed = this.sellPosition(window, position, now, reason);
      if (!closed) {
        window.status = reason === 'HARD_STOP_LOSS' ? 'HARD_STOP_EXIT_PENDING' : 'REVERSAL_EXIT_PENDING';
        return;
      }
      window.pendingExitPositionId = null;
      window.pendingExitReason = null;
      window.exitOrderId = null;
    } else {
      window.pendingExitPositionId = null;
      window.pendingExitReason = null;
      window.exitOrderId = null;
    }

    position = this.state.positions.find((item) =>
      item.windowStart === window.start
      && item.status === 'OPEN'
      && Number(item.remainingShares) > EPSILON);
    if (position) {
      if (!window.pendingSignal) window.status = 'POSITION_OPEN';
      return;
    }
    if (now >= window.start + STRATEGY.entryCutoffMs) {
      this.markEntryCutoff(window, now);
      return;
    }
    if (!window.pendingSignal) {
      return;
    }
    await this.tryPendingEntry(window, now);
  }

  markEntryCutoff(window, now) {
    if (!window || now < window.start + STRATEGY.entryCutoffMs) return false;
    if (!window.entryCutoffReached) {
      window.entryCutoffReached = true;
      this.log('ENTRY_CUTOFF_REACHED', {
        windowStart: window.start,
        cutoffAt: window.start + STRATEGY.entryCutoffMs,
        elapsedMs: now - window.start,
        rule: 'No new entries start at or after 3 minutes 30 seconds elapsed.',
      });
    }
    if (window.pendingSignal) {
      window.pendingSignal = null;
      window.waitingForPrice = null;
      window.entryBlockedReason = 'The 3 minute 30 second entry cutoff has passed.';
      this.persistenceDirty = true;
    }
    const positionOpen = this.state.positions.some((item) =>
      item.windowStart === window.start
      && item.status === 'OPEN'
      && Number(item.remainingShares) > EPSILON);
    if (!positionOpen && !window.pendingExitPositionId) {
      window.status = 'ENTRY_CUTOFF_REACHED';
    }
    return true;
  }

  processHardStopExit(window, now) {
    if (!window || window.closedAt || now >= window.end || !this.windowHasLiveMarket(window)) return false;
    const position = this.state.positions.find((item) =>
      item.windowStart === window.start
      && item.status === 'OPEN'
      && Number(item.remainingShares) > EPSILON);
    if (!position) return false;

    const alreadyTriggered = window.pendingExitPositionId === position.id
      && window.pendingExitReason === 'HARD_STOP_LOSS';
    const quote = this.freshQuote(position.side, now);
    const bestBid = Number(quote?.bestBid);
    if (!alreadyTriggered && (!Number.isFinite(bestBid) || bestBid > STRATEGY.hardStopBestBid)) {
      return false;
    }

    if (!alreadyTriggered) {
      window.pendingSignal = null;
      window.waitingForPrice = null;
      window.pendingExitPositionId = position.id;
      window.pendingExitReason = 'HARD_STOP_LOSS';
      window.status = 'HARD_STOP_EXIT_PENDING';
      position.exitReason = 'HARD_STOP_LOSS';
      position.exitRequestedAt ||= now;
      this.log('HARD_STOP_TRIGGERED', {
        windowStart: window.start,
        positionId: position.id,
        side: position.side,
        bestBid,
        stopPrice: STRATEGY.hardStopBestBid,
        execution: 'Sell against currently visible bid depth; the stop remains latched until closed.',
      });
    }

    const closed = this.sellPosition(window, position, now, 'HARD_STOP_LOSS');
    if (closed) {
      window.pendingExitPositionId = null;
      window.pendingExitReason = null;
      window.exitOrderId = null;
      window.status = 'HARD_STOP_EXIT';
      return true;
    }
    window.status = 'HARD_STOP_EXIT_PENDING';
    return true;
  }

  processHighPricePullbackExit(window, now) {
    if (!window || window.closedAt || now >= window.end || !this.windowHasLiveMarket(window)) return false;
    const position = this.state.positions.find((item) =>
      item.windowStart === window.start
      && item.status === 'OPEN'
      && Number(item.remainingShares) > EPSILON);
    if (!position) return false;

    const quote = this.freshQuote(position.side, now);
    const bestBid = Number(quote?.bestBid);
    const alreadyTriggered = window.pendingExitPositionId === position.id
      && window.pendingExitReason === 'HIGH_PRICE_PULLBACK';
    if (!Number.isFinite(bestBid) && !alreadyTriggered) return false;

    if (Number.isFinite(bestBid)) {
      position.highWaterBestBid = Math.max(
        Number(position.highWaterBestBid) || 0,
        bestBid,
      );
      if (bestBid > STRATEGY.pullbackArmBestBid) {
        position.pullbackExitArmed = true;
      }
    }
    if (!position.pullbackExitArmed) return false;

    this.cancelDeferredFlipExit(window, position, now);
    const inPullbackBand = Number.isFinite(bestBid)
      && bestBid >= STRATEGY.pullbackExitMinBestBid
      && bestBid <= STRATEGY.pullbackExitMaxBestBid;
    if (!alreadyTriggered && !inPullbackBand) return false;
    if (!alreadyTriggered && !this.hasProfitableVisibleExit(position, now)) {
      window.status = 'HOLDING_FOR_PROFIT';
      return false;
    }

    if (!alreadyTriggered) {
      window.pendingExitPositionId = position.id;
      window.pendingExitReason = 'HIGH_PRICE_PULLBACK';
      position.exitReason = 'HIGH_PRICE_PULLBACK';
      position.exitRequestedAt ||= now;
      position.pullbackExitTriggeredAt = now;
      window.status = 'PULLBACK_EXIT_PENDING';
      this.log('HIGH_PRICE_PULLBACK_TRIGGERED', {
        windowStart: window.start,
        positionId: position.id,
        side: position.side,
        bestBid,
        highWaterBestBid: position.highWaterBestBid,
        exitBand: [STRATEGY.pullbackExitMinBestBid, STRATEGY.pullbackExitMaxBestBid],
        execution: 'Sell against visible bids; keep the exit latched through partial fills.',
      });
    }

    const closed = this.sellPosition(window, position, now, 'HIGH_PRICE_PULLBACK');
    if (closed) {
      window.pendingExitPositionId = null;
      window.pendingExitReason = null;
      window.exitOrderId = null;
      window.status = 'PULLBACK_EXIT';
    } else {
      window.status = 'PULLBACK_EXIT_PENDING';
    }
    return true;
  }

  hasProfitableVisibleExit(position, now) {
    const quote = this.freshQuote(position.side, now);
    const book = this.books?.[position.side];
    if (!quote || !book || !Array.isArray(book.bids) || !book.bids.length) return false;
    const schedule = feeScheduleFor(this.market);
    let remaining = Number(position.remainingShares);
    let remainingCostBasis = Number(position.remainingCostBasis);
    for (const level of book.bids) {
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      if (!(price > 0 && price < 1) || !(available > EPSILON) || !(remaining > EPSILON)) continue;
      const shares = Math.min(remaining, available);
      const fee = round(shares * takerFeePerShare(price, schedule), 5);
      const allocatedBasis = shares >= remaining - EPSILON
        ? remainingCostBasis
        : remainingCostBasis * (shares / remaining);
      if (shares * price - fee > allocatedBasis + EPSILON) return true;
      remaining -= shares;
      remainingCostBasis -= allocatedBasis;
    }
    return false;
  }

  sellPosition(window, position, now, reason = 'SUPERTREND_FLIP') {
    const quote = this.freshQuote(position.side, now);
    const book = this.books?.[position.side];
    if (!quote || !book || !Array.isArray(book.bids) || !book.bids.length) return false;
    const order = window.exitOrderId
      ? this.state.orders.find((item) => item.id === window.exitOrderId)
      : null;
    const activeOrder = order || {
      id: `btc-${reason.toLowerCase()}-sell-${position.id}-${now}`,
      strategyId: STRATEGY.id,
      type: 'MARKETABLE_SELL',
      side: position.side,
      positionId: position.id,
      windowStart: window.start,
      requestedShares: round(position.remainingShares),
      filledShares: 0,
      totalProceeds: 0,
      totalFees: 0,
      fills: [],
      status: 'PENDING',
      reason: reason === 'HARD_STOP_LOSS'
        ? 'Hard stop triggered at or below $0.20 best bid; selling against visible bids.'
        : reason === 'HIGH_PRICE_PULLBACK'
          ? 'Position exceeded $0.80 and returned to the $0.65–$0.70 best-bid band; selling against visible bids.'
          : 'Selling the previous side on a confirmed Supertrend flip; exits may execute outside the entry band.',
      createdAt: now,
    };
    if (!order) {
      this.state.orders.unshift(activeOrder);
      window.exitOrderId = activeOrder.id;
    }
    const schedule = feeScheduleFor(this.market);
    activeOrder.feeRate = schedule.rate;
    activeOrder.feeExponent = schedule.exponent;
    activeOrder.feeSource = schedule.source;
    activeOrder.exitReason = reason;
    let remaining = Number(position.remainingShares);
    let grossTotal = 0;
    let feeTotal = 0;
    const basisBefore = Number(position.remainingCostBasis);
    const sharesBefore = remaining;
    for (const level of book.bids) {
      const price = Number(level.price);
      const available = Number(level.availableSize ?? level.size);
      if (!(price > 0 && price < 1) || !(available > EPSILON) || !(remaining > EPSILON)) continue;
      const shares = Math.min(remaining, available);
      const gross = shares * price;
      const fee = round(shares * takerFeePerShare(price, schedule), 5);
      const allocatedBasis = shares >= remaining - EPSILON
        ? Number(position.remainingCostBasis)
        : Number(position.remainingCostBasis) * (shares / Number(position.remainingShares));
      const realized = gross - fee - allocatedBasis;
      if (reason !== 'HARD_STOP_LOSS' && realized <= EPSILON) continue;
      position.remainingShares = round(Number(position.remainingShares) - shares);
      position.remainingCostBasis = round(Math.max(0, Number(position.remainingCostBasis) - allocatedBasis));
      position.realizedPnl = round(Number(position.realizedPnl || 0) + realized);
      position.exitFees = round(Number(position.exitFees || 0) + fee, 5);
      position.settlementProceeds = round(Number(position.settlementProceeds || 0) + gross);
      position.updatedAt = now;
      position.exitFills ||= [];
      position.exitFills.push({
        price,
        shares: round(shares),
        notional: round(gross),
        fee,
        allocatedCostBasis: round(allocatedBasis),
        realizedPnl: round(realized),
        at: now,
        visibleBidSize: available,
      });
      this.state.account.cash = round(Number(this.state.account.cash) + gross - fee);
      this.state.account.realizedPnl = round(Number(this.state.account.realizedPnl) + realized);
      this.state.account.totalFees = round(Number(this.state.account.totalFees) + fee, 5);
      activeOrder.fills.push(position.exitFills.at(-1));
      activeOrder.filledShares = round(Number(activeOrder.filledShares) + shares);
      activeOrder.totalProceeds = round(Number(activeOrder.totalProceeds) + gross);
      activeOrder.totalFees = round(Number(activeOrder.totalFees) + fee, 5);
      grossTotal += gross;
      feeTotal += fee;
      remaining = Number(position.remainingShares);
      level.availableSize = Math.max(0, available - shares);
      level.size = Math.max(0, Number(level.size) - shares);
    }
    if (grossTotal <= EPSILON) return false;
    activeOrder.updatedAt = now;
    activeOrder.completedAt = null;
    const fullyClosed = Number(position.remainingShares) <= EPSILON;
    activeOrder.status = fullyClosed ? 'FILLED' : 'PARTIAL_FILL_PENDING';
    activeOrder.averageFillPrice = activeOrder.filledShares > EPSILON
      ? round(activeOrder.totalProceeds / activeOrder.filledShares) : null;
    activeOrder.reason = fullyClosed
      ? reason === 'HARD_STOP_LOSS'
        ? 'Hard stop closed the position by selling visible bids at or below the $0.20 trigger.'
        : reason === 'HIGH_PRICE_PULLBACK'
          ? 'Pullback exit closed the position from visible bids after the best bid returned to the $0.65–$0.70 band.'
          : 'The previous position was fully sold from visible bids before the new side could enter.'
      : reason === 'HARD_STOP_LOSS'
        ? 'Hard stop triggered; only visible bid depth filled, so the remaining position stays open and the stop remains latched.'
        : reason === 'HIGH_PRICE_PULLBACK'
          ? 'Pullback exit triggered in the $0.65–$0.70 band; only visible bid depth filled, so the remaining sale stays latched.'
          : 'Only part of the visible bid depth was available; remaining shares stay open and the new side is blocked.';
    if (fullyClosed) {
      position.remainingShares = 0;
      position.remainingCostBasis = 0;
      const outcome = reason === 'HARD_STOP_LOSS'
        ? 'STOP_LOSS_EXIT'
        : reason === 'HIGH_PRICE_PULLBACK' ? 'PULLBACK_EXIT' : 'FLIP_EXIT';
      position.status = outcome;
      position.closedBy = reason;
      position.updatedAt = now;
      position.exitReason = reason;
      position.exitAveragePrice = activeOrder.averageFillPrice;
      position.exitAt = now;
      this.finishPosition(position, outcome, now);
      activeOrder.completedAt = now;
      this.log(reason === 'HARD_STOP_LOSS'
        ? 'POSITION_HARD_STOP_EXIT'
        : reason === 'HIGH_PRICE_PULLBACK' ? 'POSITION_PULLBACK_EXIT' : 'POSITION_FLIP_EXIT', {
        positionId: position.id,
        side: position.side,
        shares: activeOrder.filledShares,
        averageExitPrice: activeOrder.averageFillPrice,
        proceeds: round(grossTotal),
        exitFees: round(feeTotal, 5),
        realizedPnl: position.realizedPnl,
        basisBefore,
        sharesBefore,
        exitOutsideBandAllowed: true,
        exitReason: reason,
      });
      return true;
    }
    this.log(reason === 'HARD_STOP_LOSS'
      ? 'POSITION_PARTIAL_HARD_STOP_EXIT'
      : reason === 'HIGH_PRICE_PULLBACK' ? 'POSITION_PARTIAL_PULLBACK_EXIT' : 'POSITION_PARTIAL_FLIP_EXIT', {
      positionId: position.id,
      side: position.side,
      soldShares: activeOrder.filledShares,
      remainingShares: position.remainingShares,
      averageExitPrice: activeOrder.averageFillPrice,
      exitOutsideBandAllowed: true,
      exitReason: reason,
    });
    return false;
  }

  async tryPendingEntry(window, now) {
    const signal = window.pendingSignal;
    if (!signal || now < window.start + STRATEGY.initialWindowDelayMs
      || now >= window.end || !this.windowHasLiveMarket(window)) return null;
    if (now >= window.start + STRATEGY.entryCutoffMs) {
      this.markEntryCutoff(window, now);
      return null;
    }
    const activePosition = this.state.positions.find((item) =>
      item.windowStart === window.start
      && item.status === 'OPEN'
      && Number(item.remainingShares) > EPSILON);
    if (activePosition) return null;
    const quote = this.freshQuote(signal.entrySide, now);
    if (!quote || !Number.isFinite(Number(quote.bestAsk))) {
      window.status = 'WAITING_FOR_FRESH_ENTRY_QUOTE';
      return null;
    }
    const bestAsk = Number(quote.bestAsk);
    if (bestAsk < STRATEGY.entryPriceMin || bestAsk > STRATEGY.entryPriceMax) {
      window.status = 'WAITING_FOR_ENTRY_BAND';
      window.waitingForPrice = {
        side: signal.entrySide,
        bestAsk,
        minimum: STRATEGY.entryPriceMin,
        maximum: STRATEGY.entryPriceMax,
        since: window.waitingForPrice?.since || now,
      };
      return null;
    }
    if (Number(this.state.account.cash) + EPSILON < STRATEGY.allInBudgetUsd) {
      window.status = 'WAITING_FOR_PAPER_CASH';
      window.entryBlockedReason = `A full $${STRATEGY.allInBudgetUsd} all-in entry is unavailable; partial stakes are not used.`;
      return null;
    }
    const book = this.books?.[signal.entrySide];
    if (!book || now - Number(book.updatedAt) > 5000) {
      window.status = 'WAITING_FOR_FRESH_ENTRY_BOOK';
      return null;
    }
    const schedule = feeScheduleFor(this.market);
    const plan = allInBuyPlan(book, STRATEGY.allInBudgetUsd, schedule);
    if (!plan) {
      window.status = 'WAITING_FOR_FULL_DEPTH';
      window.entryBlockedReason = 'The visible ask depth inside the $0.35–$0.70 band cannot fill the full $150 all-in stake. No partial entry was made.';
      return null;
    }
    const executionAt = this.now();
    if (executionAt >= window.end || window.closedAt || !this.windowHasLiveMarket(window)
      || window.pendingSignal?.id !== signal.id
      || executionAt < window.start + STRATEGY.initialWindowDelayMs) {
      window.status = 'ENTRY_SIGNAL_EXPIRED';
      return null;
    }
    if (executionAt >= window.start + STRATEGY.entryCutoffMs) {
      this.markEntryCutoff(window, executionAt);
      return null;
    }
    for (const fill of plan.fills) {
      const level = book.asks[fill.levelIndex];
      if (!level) continue;
      const available = Number(level.availableSize ?? level.size);
      level.availableSize = Math.max(0, available - fill.shares);
      level.size = Math.max(0, Number(level.size) - fill.shares);
    }
    this.entrySequence += 1;
    this.state.entrySequence = this.entrySequence;
    const orderId = `btc-supertrend-buy-${signal.id}-${this.entrySequence}`;
    const totalCost = plan.totalCost;
    const position = {
      id: `btc-supertrend-position-${this.entrySequence}`,
      strategy: STRATEGY.id,
      orderId,
      windowStart: window.start,
      windowEnd: window.end,
      marketId: window.marketId,
      marketSlug: window.marketSlug,
      side: signal.entrySide,
      status: 'OPEN',
      requestedBudgetUsd: STRATEGY.allInBudgetUsd,
      shares: plan.shares,
      remainingShares: plan.shares,
      totalEntryCost: plan.notional,
      totalEntryFees: plan.fees,
      remainingCostBasis: totalCost,
      averageEntryPrice: plan.averagePrice,
      allInAveragePrice: plan.allInAveragePrice,
      entryFees: plan.fees,
      exitFees: 0,
      settlementProceeds: 0,
      realizedPnl: 0,
      openedAt: executionAt,
      updatedAt: executionAt,
      entrySignal: { ...signal },
      entryFills: plan.fills.map(({ levelIndex, ...fill }) => ({ ...fill, at: executionAt })),
      exitFills: [],
      markBid: this.quotes?.[signal.entrySide]?.bestBid ?? null,
      markUpdatedAt: this.quotes?.[signal.entrySide]?.updatedAt ?? null,
      highWaterBestBid: null,
      pullbackExitArmed: false,
      pullbackExitTriggeredAt: null,
      resolutionWinner: null,
    };
    const order = {
      id: orderId,
      strategyId: STRATEGY.id,
      type: 'MARKETABLE_BUY',
      side: signal.entrySide,
      windowStart: window.start,
      positionId: position.id,
      signalId: signal.id,
      requestedBudgetUsd: STRATEGY.allInBudgetUsd,
      filledShares: plan.shares,
      averageFillPrice: plan.averagePrice,
      allInAveragePrice: plan.allInAveragePrice,
      notional: plan.notional,
      totalFees: plan.fees,
      totalCost,
      feeRate: schedule.rate,
      feeExponent: schedule.exponent,
      feeSource: schedule.source,
      fills: plan.fills.map(({ levelIndex, ...fill }) => ({ ...fill, at: executionAt })),
      status: 'FILLED_ALL_OR_NONE',
      reason: 'Full $150 all-in paper stake filled from visible asks inside the entry-price band.',
      createdAt: executionAt,
      completedAt: executionAt,
    };
    this.state.orders.unshift(order);
    this.state.positions.unshift(position);
    this.state.positions.length = Math.min(this.state.positions.length, MAX_ROWS);
    this.state.orders.length = Math.min(this.state.orders.length, MAX_ROWS);
    window.positionIds.push(position.id);
    window.positionId = position.id;
    window.pendingSignal = null;
    window.waitingForPrice = null;
    window.entryBlockedReason = null;
    window.status = 'POSITION_OPEN';
    window.triggerCounts ||= { UP: 0, DOWN: 0 };
    window.triggerCounts[signal.entrySide] = (Number(window.triggerCounts[signal.entrySide]) || 0) + 1;
    this.state.account.cash = round(Number(this.state.account.cash) - totalCost);
    this.state.account.totalEntryCost = round(Number(this.state.account.totalEntryCost) + plan.notional);
    this.state.account.totalFees = round(Number(this.state.account.totalFees) + plan.fees, 5);
    this.log('SUPERTREND_ENTRY_FILLED', {
      windowStart: window.start,
      signalId: signal.id,
      marker: signal.marker,
      signalSide: signal.signalSide,
      entrySide: signal.entrySide,
      orderId,
      positionId: position.id,
      stakeBudget: STRATEGY.allInBudgetUsd,
      totalCost,
      shares: plan.shares,
      averagePrice: plan.averagePrice,
      allInAveragePrice: plan.allInAveragePrice,
      fees: plan.fees,
      feeSource: schedule.source,
      band: [STRATEGY.entryPriceMin, STRATEGY.entryPriceMax],
      allOrNone: true,
    });
    this.recomputeQuote?.(signal.entrySide, executionAt);
    return order;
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
      this.markEntryCutoff(window, now);
      const feedSnapshot = this.indicatorFeed.snapshot();
      this.lastCandleRows = calculateSupertrend(
        this.indicatorFeed.candles,
        DEFAULT_ATR_LENGTH,
        DEFAULT_FACTOR,
      );
      this.state.supertrend = {
        status: feedSnapshot.status,
        error: feedSnapshot.error || null,
        currentTrend: this.lastCandleRows.at(-1)?.trend || null,
        currentSignal: this.lastCandleRows.at(-1)?.marker || null,
        updatedAt: now,
        candles: this.lastCandleRows.slice(-150),
      };
      this.state.binanceFeed = {
        status: feedSnapshot.status,
        historyStatus: feedSnapshot.historyStatus,
        error: feedSnapshot.error || null,
        dataFresh: Boolean(feedSnapshot.dataFresh),
        currentPrice: feedSnapshot.currentPrice,
        messageAgeMs: feedSnapshot.messageAgeMs,
        candleCount: feedSnapshot.candleCount,
        streamStatus: feedSnapshot.streamStatus,
        reconnectCount: feedSnapshot.reconnectCount,
        lastMessageAt: feedSnapshot.updatedAt,
        currentCandle: feedSnapshot.currentCandle
          ? Object.fromEntries(Object.entries(feedSnapshot.currentCandle)
            .filter(([key]) => key !== 'sourceBars'))
          : null,
        latestClosedCandle: feedSnapshot.latestClosedCandle
          ? Object.fromEntries(Object.entries(feedSnapshot.latestClosedCandle)
            .filter(([key]) => key !== 'sourceBars'))
          : null,
      };
      if (feedSnapshot.dataFresh) {
        if (window.status === 'WAITING_FOR_BINANCE_CANDLES') {
          window.status = 'WATCHING_FOR_SUPERTREND_FLIP';
        }
        this.carryActiveTrendIntoWindow(window, this.lastCandleRows.at(-1), now);
        this.processSignalRows(window, this.lastCandleRows, now);
      } else {
        window.feedStatus = feedSnapshot.status;
      }

      if (!this.windowHasLiveMarket(window)) {
        window.status = 'WAITING_FOR_LIVE_MARKET';
      } else {
        const hardStopHandled = this.processHardStopExit(window, now);
        const pullbackExitHandled = !hardStopHandled
          && this.processHighPricePullbackExit(window, now);
        if (!feedSnapshot.dataFresh) {
          if (!hardStopHandled && !pullbackExitHandled) window.status = 'WAITING_FOR_BINANCE_CANDLES';
        } else if (!hardStopHandled && !pullbackExitHandled) {
          await this.processPendingActions(window, now);
        }
      }
      await this.resolvePendingPositions(now);
      this.updateEquityCurve(now);
      this.state.updatedAt = now;
      this.state.status = 'running';
      this.state.statusMessage = this.statusMessage(window, now);
      if (this.store && (this.persistenceDirty
        || now - Number(this.state.persistence.lastSavedAt || 0) >= 10_000)) {
        await this.persist();
      }
    } catch (error) {
      this.state.status = 'running_with_warnings';
      this.state.statusMessage = error?.message || 'The paper bot encountered an update error.';
      this.state.marketFeed.error = this.state.statusMessage;
      this.log('BOT_UPDATE_ERROR', { message: this.state.statusMessage });
      await this.persist();
    } finally {
      this.busy = false;
    }
    return this.snapshot(now);
  }

  statusMessage(window, now) {
    if (!window) return 'Waiting for the next BTC five-minute market.';
    if (!window.marketId) return window.marketError || 'Waiting for Polymarket to publish the current BTC five-minute market.';
    if (window.pendingExitPositionId && window.pendingExitReason === 'HARD_STOP_LOSS') {
      return `Hard stop triggered; selling ${window.pendingExitPositionId} against visible bids. The stop stays active until closed.`;
    }
    if (window.pendingExitPositionId && window.pendingExitReason === 'SUPERTREND_FLIP') {
      const held = this.state.positions.find((position) => position.id === window.pendingExitPositionId);
      return `Holding ${held?.side || 'position'} until visible bid fills are profitable after fees; the $0.20 hard stop remains active.`;
    }
    const open = this.state.positions.find((position) =>
      position.windowStart === window.start && position.status === 'OPEN'
      && Number(position.remainingShares) > EPSILON);
    if (open?.pullbackExitArmed) {
      if (window.pendingExitReason === 'HIGH_PRICE_PULLBACK') {
        return `Profitable pullback exit triggered; selling ${open.side} only into profitable visible bids.`;
      }
      return `Holding ${open.side}; best bid peaked at ${money(open.highWaterBestBid)}. Sell on a profitable return to $0.65–$0.70; hard stop remains at or below $0.20.`;
    }
    if (!this.state.binanceFeed?.dataFresh) return this.state.binanceFeed?.error || 'Waiting for fresh Binance BTC candles.';
    if (now < window.start + STRATEGY.initialWindowDelayMs) return 'Waiting for the first five seconds of this market window.';
    if (window.pendingExitPositionId) return 'Holding the previous side until its visible fills can close at a net profit.';
    if (window.pendingSignal) {
      const quote = this.freshQuote(window.pendingSignal.entrySide, now);
      const price = Number(quote?.bestAsk);
      if (!Number.isFinite(price)) return `Waiting for a fresh ${window.pendingSignal.entrySide} ask.`;
      if (price < STRATEGY.entryPriceMin || price > STRATEGY.entryPriceMax) {
        return `Waiting for ${window.pendingSignal.entrySide} to enter the $0.35–$0.70 buy band.`;
      }
      return 'Waiting for full visible depth to fill the $150 all-in entry.';
    }
    if (open) return `Holding ${open.side}; sell only for net profit after fees, except the hard stop at or below $0.20. Positions can still lose at settlement.`;
    if (window.status === 'HARD_STOP_EXIT') {
      return 'Hard stop closed the position after its best bid reached $0.20 or lower; the active Supertrend direction remains eligible for the next window.';
    }
    if (window.entryCutoffReached || now >= window.start + STRATEGY.entryCutoffMs) {
      return 'Entry cutoff passed at 3:30 elapsed; no more entries this window.';
    }
    if (window.pendingSignal?.source === 'CARRY_FORWARD') {
      return `Carrying active ${window.pendingSignal.signalSide} Supertrend direction; target ${window.pendingSignal.entrySide} inside the $0.35–$0.70 band.`;
    }
    return 'Waiting for the active Supertrend direction or a confirmed flip.';
  }

  async finishExpiredWindows(now) {
    await super.finishExpiredWindows(now);
    for (const window of this.state.windows) {
      if (!window.closedAt) continue;
      const exitOrder = window.exitOrderId
        ? this.state.orders.find((item) => item.id === window.exitOrderId)
        : null;
      if (exitOrder && ['PENDING', 'PARTIAL_FILL_PENDING'].includes(exitOrder.status)) {
        exitOrder.status = 'CANCELLED_WINDOW_END';
        exitOrder.completedAt = now;
        exitOrder.reason = 'Unfilled market-sell remainder was cancelled at window end; remaining shares wait for official resolution.';
      }
      if (!window.pendingSignal && !window.pendingExitPositionId && !window.exitOrderId) continue;
      window.pendingSignal = null;
      window.pendingExitPositionId = null;
      window.pendingExitReason = null;
      window.exitOrderId = null;
      window.status = 'WINDOW_ENDED';
      this.persistenceDirty = true;
    }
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
      equity: round(Number(this.state.account.cash) + markedValue),
      cash: round(Number(this.state.account.cash)),
      realizedPnl: round(Number(this.state.account.realizedPnl)),
    });
    this.persistenceDirty = true;
    this.state.equityCurve = this.state.equityCurve.slice(-MAX_EQUITY_POINTS);
    this.state.lastEquitySampleAt = now;
  }

  finalizePositionResolution(position, winner, now) {
    const won = position.side === winner;
    const shares = Number(position.remainingShares) || 0;
    const basis = Number(position.remainingCostBasis) || 0;
    const payout = won ? shares : 0;
    const realized = payout - basis;
    position.settlementProceeds = round(Number(position.settlementProceeds || 0) + payout);
    position.realizedPnl = round(Number(position.realizedPnl || 0) + realized);
    position.remainingShares = 0;
    position.remainingCostBasis = 0;
    position.resolutionWinner = winner;
    position.settledAt = now;
    position.updatedAt = now;
    position.status = won ? 'RESOLVED_WIN' : 'RESOLVED_LOSS';
    this.state.account.cash = round(Number(this.state.account.cash) + payout);
    this.state.account.realizedPnl = round(Number(this.state.account.realizedPnl) + realized);
    const window = this.state.windows.find((item) => item.start === position.windowStart);
    if (window) window.winner = winner;
    this.finishPosition(position, position.status, now);
    this.log(won ? 'POSITION_RESOLVED_WIN' : 'POSITION_RESOLVED_LOSS', {
      positionId: position.id,
      side: position.side,
      winner,
      shares,
      payout: round(payout),
      realizedPnl: round(realized),
    });
  }

  finishPosition(position, outcome, now) {
    super.finishPosition(position, outcome, now);
    const trade = this.state.trades.find((item) => item.positionId === position.id);
    if (!trade) return;
    trade.exitFees = round(Number(position.exitFees) || 0, 5);
    trade.exitFills = Array.isArray(position.exitFills) ? position.exitFills : [];
    trade.exitAveragePrice = position.exitAveragePrice ?? null;
    trade.exitReason = position.exitReason || (outcome.startsWith('RESOLVED_') ? 'OFFICIAL_RESOLUTION' : null);
    trade.totalFees = round(Number(position.totalEntryFees || 0) + Number(position.exitFees || 0), 5);
    trade.remainingSharesAtClose = 0;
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
      const markBid = Number.isFinite(bid) ? bid : null;
      const marketValue = markBid == null ? null : markBid * Number(position.remainingShares);
      const pnl = marketValue == null ? null : marketValue - Number(position.remainingCostBasis);
      if (pnl == null) unmarkedPositions += 1;
      else {
        floatingPnl += pnl;
        markedValue += marketValue;
      }
      return {
        ...position,
        markBid,
        floatingPnl: pnl,
        pullbackExitBand: position.pullbackExitArmed
          ? [STRATEGY.pullbackExitMinBestBid, STRATEGY.pullbackExitMaxBestBid]
          : null,
      };
    });
    const quotes = Object.fromEntries(SIDES.map((side) => {
      const quote = this.freshQuote(side, now);
      return [side, {
        status: quote ? quote.status : 'STALE_OR_MISSING',
        bestBid: quote?.bestBid ?? null,
        bidSize: quote?.bidSize ?? 0,
        bestAsk: quote?.bestAsk ?? null,
        askSize: quote?.askSize ?? 0,
        updatedAt: quote?.updatedAt ?? null,
        ageMs: quote ? Math.max(0, now - quote.updatedAt) : null,
      }];
    }));
    const trades = this.state.trades;
    const wins = trades.filter((trade) => Number(trade.realizedPnl) > EPSILON).length;
    const losses = trades.filter((trade) => Number(trade.realizedPnl) < -EPSILON).length;
    const equityComplete = unmarkedPositions === 0;
    const feed = this.state.binanceFeed || this.indicatorFeed.snapshot();
    const currentWindow = window ? {
      ...window,
      elapsedMs: Math.max(0, now - window.start),
      secondsRemaining: Math.max(0, Math.ceil((window.end - now) / 1000)),
      quotes,
      openPosition: positions.find((position) =>
        position.windowStart === window.start && position.status === 'OPEN') || null,
    } : null;
    return {
      now,
      mode: STRATEGY.mode,
      liveOrderSubmission: false,
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      error: this.state.marketFeed.error || this.state.persistence.error || null,
      strategy: STRATEGY,
      account: {
        startingCapital: this.state.account.startingCapital,
        cash: this.state.account.cash,
        closedCapital: round(this.state.account.startingCapital + this.state.account.realizedPnl),
        realizedPnl: this.state.account.realizedPnl,
        floatingPnl: equityComplete ? round(floatingPnl) : null,
        floatingPnlComplete: equityComplete,
        estimatedEquity: equityComplete ? round(Number(this.state.account.cash) + markedValue) : null,
        totalPnl: equityComplete
          ? round(Number(this.state.account.realizedPnl) + floatingPnl) : null,
        openPositions: activePositions.length,
        totalTrades: trades.length,
        wins,
        losses,
        winRate: trades.length ? round(wins / trades.length * 100, 2) : 0,
        fees: this.state.account.totalFees,
        unmarkedPositions,
      },
      currentWindow,
      marketFeed: { ...this.state.marketFeed },
      feed: {
        status: feed.status,
        historyStatus: feed.historyStatus,
        error: feed.error,
        price: feed.currentPrice,
        messageAgeMs: feed.messageAgeMs,
        currentCandle: feed.currentCandle,
        lastClosedCandle: feed.latestClosedCandle,
      },
      supertrend: {
        ...this.state.supertrend,
        candles: this.state.supertrend.candles.slice(-150),
        currentSignal: this.state.supertrend.currentSignal,
      },
      positions,
      orders: this.state.orders.slice(0, 100),
      trades: trades.slice(0, 100),
      equityCurve: this.state.equityCurve.slice(-500),
      historyReset: { ...this.state.historyReset },
      persistence: {
        enabled: Boolean(this.store),
        error: this.state.persistence.error,
        lastSavedAt: this.state.persistence.lastSavedAt,
      },
      events: this.state.events.slice(0, 50),
    };
  }
}

BtcSupertrendFlipBot.STRATEGY = STRATEGY;
BtcSupertrendFlipBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
BtcSupertrendFlipBot.allInBuyPlan = allInBuyPlan;
BtcSupertrendFlipBot.createInitialState = createInitialState;
BtcSupertrendFlipBot.oppositeSide = oppositeSide;

module.exports = BtcSupertrendFlipBot;
