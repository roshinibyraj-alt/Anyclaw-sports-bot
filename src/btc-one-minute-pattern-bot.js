'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const { fixedSharePlan } = require('./paper-fill-model');
const { BinanceClosedCandleFeed, candleColor } = require('./binance-closed-candle-feed');
const { BinanceOneMinuteCandleFeed } = require('./binance-one-minute-candle-feed');
const { STRATEGY, STAGES, evaluateStages } = require('./btc-one-minute-pattern-strategy');

const STARTING_CAPITAL = 5000;
const RESET_REQUEST_ID = 'anyclaw-btc5m-1m-pattern-ledger-20261214-v1';
const SIDES = ['UP', 'DOWN'];
const CANDLE_MS = 60_000;

function emptyAccount() {
  return { initialCapital: STARTING_CAPITAL, cash: STARTING_CAPITAL,
    positions: [], history: [], equityCurve: [] };
}

function feeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

class BtcOneMinutePatternBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': emptyAccount() };
    this.directionFeed = options.directionFeed || new BinanceClosedCandleFeed({
      now: this.now,
      fetchImpl: options.fetchImpl,
      WebSocketImpl: options.WebSocketImpl,
    });
    this.minuteFeed = options.minuteFeed || new BinanceOneMinuteCandleFeed({
      now: this.now,
      fetchImpl: options.fetchImpl,
      WebSocketImpl: options.WebSocketImpl,
    });
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
  }

  start() {
    void this.directionFeed.start().catch(error => {
      this.lastError = `5-minute candle feed: ${String(error?.message || error).slice(0, 180)}`;
    });
    void this.minuteFeed.start().catch(error => {
      this.lastError = `1-minute candle feed: ${String(error?.message || error).slice(0, 180)}`;
    });
    super.start();
  }

  stop() {
    this.directionFeed.stop();
    this.minuteFeed.stop();
    super.stop();
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        stageAttempts: {},
        entries: [],
        status: 'WAITING_FOR_CANDLES',
      };
    }
    return this.windowSchedules[key];
  }

  entriesInWindow(market) {
    const account = this.accounts['5m'];
    return [...account.positions, ...account.history]
      .filter(position => Number(position.windowStart) === Number(market.start)
        && position.strategyId === STRATEGY.id);
  }

  pruneSchedules() {
    const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(a) - Number(b));
    for (const stale of keys.slice(0, Math.max(0, keys.length - 40))) delete this.windowSchedules[stale];
  }

  decide(record, action, reason, extra = {}) {
    record.status = reason;
    record.decision = { at: this.now(), action, reason, ...extra };
  }

  fresh(quote, market, side, now) {
    return quote?.tokenId === market.tokens[side]
      && quote.updatedAt <= now && now - quote.updatedAt <= 3000
      && quote.exchangeAt <= now && now - quote.exchangeAt <= 3000
      && quote.updatedAt >= market.start;
  }

  entryBook(record, market, side) {
    const quote = record.quotes[side];
    record.entryDepths = record.entryDepths || {};
    let depth = record.entryDepths[side];
    if (!depth || depth.start !== market.start) {
      depth = record.entryDepths[side] = { start: market.start, at: 0, levels: {} };
    }
    if (quote.exchangeAt > depth.at) {
      const next = {};
      for (const level of quote.asks) {
        const old = depth.levels[level.price];
        next[level.price] = {
          seen: level.size,
          available: old
            ? Math.min(level.size, old.available + Math.max(0, level.size - old.seen))
            : level.size,
        };
      }
      depth.at = quote.exchangeAt;
      depth.levels = next;
    }
    return {
      ...quote,
      asks: quote.asks.map(level => ({
        ...level,
        size: depth.levels[level.price]?.available || 0,
      })),
    };
  }

  previousCandleForWindow(windowStart) {
    const current = this.directionFeed.candles
      .find(candle => Number(candle.end) === Number(windowStart)) || null;
    if (!current) return { candle: null, color: null, usedFallback: false };
    let color = candleColor(current);
    if (color !== 'DOJI') return { candle: current, color, usedFallback: false };
    const prior = this.directionFeed.candles
      .filter(candle => Number(candle.end) <= Number(current.start))
      .sort((a, b) => Number(b.end) - Number(a.end))
      .find(candle => candleColor(candle) === 'GREEN' || candleColor(candle) === 'RED') || null;
    color = prior ? candleColor(prior) : null;
    return { candle: current, color, usedFallback: true, inheritedFrom: prior };
  }

  setStageAttempt(schedule, stage, attempt) {
    const key = stage.id;
    const previous = schedule.stageAttempts[key];
    if (JSON.stringify(previous) !== JSON.stringify(attempt)) {
      schedule.stageAttempts[key] = attempt;
      this.dirty = true;
    }
  }

  consider(timeframe, now) {
    const record = this.records[timeframe];
    const market = record?.market;
    const account = this.accounts[timeframe];
    if (timeframe !== '5m' || !record || !market || !account || now < Number(market.start)) {
      if (record) this.decide(record, 'WAIT', 'Waiting for the current BTC 5-minute market.');
      return;
    }

    const schedule = this.scheduleFor(market);
    this.pruneSchedules();
    const previous = this.previousCandleForWindow(market.start);
    const rawMinuteCandles = this.minuteFeed.candlesForWindow(market.start, now);
    const pattern = evaluateStages(previous.color, rawMinuteCandles);
    record.model = null;
    record.edges = Object.fromEntries(SIDES.map(side => {
      const quote = record.quotes?.[side];
      const isFresh = this.fresh(quote, market, side, now);
      const fees = feeSchedule(market);
      return [side, {
        ask: isFresh && Number.isFinite(Number(quote.bestAsk)) ? Number(quote.bestAsk) : null,
        bid: isFresh && Number.isFinite(Number(quote.bestBid)) ? Number(quote.bestBid) : null,
        feePerShare: isFresh && fees && Number.isFinite(Number(quote.bestAsk))
          ? fees.rate * Math.pow(Number(quote.bestAsk) * (1 - Number(quote.bestAsk)), fees.exponent)
          : null,
        fresh: !!isFresh,
      }];
    }));

    schedule.entries = this.entriesInWindow(market)
      .slice()
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt))
      .map(position => ({
        positionId: position.id,
        side: position.side,
        shares: position.initialShares,
        ask: position.entryPrice,
        openedAt: position.openedAt,
        stage: position.signalStage,
        reason: position.entryReason,
      }));

    if (now >= Number(market.end)) {
      schedule.status = 'WINDOW_CLOSED_HOLDING_TO_RESOLUTION';
      this.decide(record, 'WINDOW_CLOSED',
        'This 5-minute window has ended. Filled positions remain open for official resolution.',
        { entries: schedule.entries.length });
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      schedule.status = 'MARKET_NOT_ACCEPTING_ORDERS';
      this.decide(record, 'WAIT', 'The market is not accepting orders; no new paper entry is placed.',
        { entries: schedule.entries.length });
      return;
    }
    if (!previous.color) {
      schedule.status = 'WAITING_FOR_PREVIOUS_DIRECTIONAL_CANDLE';
      this.decide(record, 'WAIT',
        'Waiting for the previous closed Binance 5-minute candle to provide a green or red direction.',
        { previousCandleColor: previous.candle ? candleColor(previous.candle) : null });
      return;
    }

    const side = pattern.side;
    const fees = feeSchedule(market);
    let lastBought = null;
    for (const stage of STAGES) {
      if (schedule.stageAttempts[stage.id]
        && ['FILLED', 'NO_SIGNAL', 'MISSED'].includes(schedule.stageAttempts[stage.id].status)) continue;

      const evaluation = pattern.stages.find(item => item.id === stage.id);
      if (!evaluation?.ready) break;

      const signalAt = Number(market.start) + stage.minute * CANDLE_MS;
      const deadlineAt = Math.min(signalAt + CANDLE_MS, Number(market.end));
      if (!evaluation.matches) {
        this.setStageAttempt(schedule, stage, {
          status: 'NO_SIGNAL',
          side,
          minute: stage.minute,
          shares: stage.shares,
          expectedColors: evaluation.expectedColors,
          actualColors: evaluation.actualColors,
          signalAt,
          reason: `Minute ${stage.minute} pattern did not match; no buy for this stage.`,
        });
        continue;
      }
      if (now >= deadlineAt) {
        this.setStageAttempt(schedule, stage, {
          status: 'MISSED',
          side,
          minute: stage.minute,
          shares: stage.shares,
          signalAt,
          deadlineAt,
          reason: 'The fresh-book, depth, fee, or cash checks did not pass within the one-minute stage window.',
        });
        continue;
      }

      const quote = record.quotes?.[side];
      if (!this.fresh(quote, market, side, now) || !Number.isFinite(Number(quote.bestAsk))) {
        this.setStageAttempt(schedule, stage, {
          status: 'WAITING',
          side,
          minute: stage.minute,
          shares: stage.shares,
          signalAt,
          deadlineAt,
          reason: `Waiting for a fresh ${side} ask after the minute ${stage.minute} signal.`,
        });
        break;
      }
      if (!fees) {
        this.setStageAttempt(schedule, stage, {
          status: 'WAITING',
          side,
          minute: stage.minute,
          shares: stage.shares,
          signalAt,
          deadlineAt,
          reason: 'The market taker-fee schedule is unavailable.',
        });
        break;
      }

      const book = this.entryBook(record, market, side);
      const plan = fixedSharePlan(book, account.cash, fees, () => true, stage.shares);
      if (!plan) {
        this.setStageAttempt(schedule, stage, {
          status: 'WAITING',
          side,
          minute: stage.minute,
          shares: stage.shares,
          signalAt,
          deadlineAt,
          reason: `Waiting for enough visible asks and paper cash for all ${stage.shares} shares plus fees.`,
        });
        break;
      }

      const entryReason = `Previous 5m candle ${previous.color}; minute ${stage.minute} pattern ${evaluation.expectedColors.join('+')} matched; stage buys ${stage.shares} ${side} shares.`;
      const position = {
        id: `one-minute-pattern-${market.start}-${++this.tradeSequence}`,
        strategyId: STRATEGY.id,
        timeframe,
        marketId: market.id,
        marketSlug: market.slug,
        title: market.title,
        tokenId: market.tokens[side],
        side,
        windowStart: Number(market.start),
        windowEnd: Number(market.end),
        ...plan,
        initialShares: plan.shares,
        initialCost: plan.cost,
        entryFees: plan.fees,
        exitFees: 0,
        fees: plan.fees,
        proceeds: 0,
        sales: [],
        feeRate: fees.rate,
        feeExponent: fees.exponent,
        openedAt: now,
        mark: null,
        status: 'OPEN',
        signalStage: stage.id,
        signalMinute: stage.minute,
        signalAt,
        previous5mColor: previous.color,
        minutePattern: evaluation.actualColors,
        entryReason,
      };
      account.cash -= plan.cost + plan.fees;
      account.positions.unshift(position);
      for (const fill of plan.fills) {
        const depth = record.entryDepths?.[side]?.levels?.[fill.price];
        if (depth) depth.available = Math.max(0, Number(depth.available) - Number(fill.shares));
      }
      position.mark = this.mark(position, quote, now);
      schedule.entries.push({
        positionId: position.id,
        side,
        shares: position.initialShares,
        ask: position.entryPrice,
        openedAt: now,
        stage: stage.id,
        reason: entryReason,
      });
      this.setStageAttempt(schedule, stage, {
        status: 'FILLED',
        side,
        minute: stage.minute,
        shares: stage.shares,
        signalAt,
        filledAt: now,
        entryPrice: position.entryPrice,
        fee: position.entryFees,
        positionId: position.id,
        actualColors: evaluation.actualColors,
        reason: entryReason,
      });
      schedule.status = 'ACTIVE';
      this.dirty = true;
      this.decide(record, 'BOUGHT',
        `Bought ${stage.shares} ${side} shares for minute ${stage.minute} pattern stage at $${plan.entryPrice.toFixed(4)} VWAP.`,
        {
          side,
          shares: position.initialShares,
          entryPrice: position.entryPrice,
          stage: stage.id,
          entries: schedule.entries.length,
          maxEntries: STRATEGY.maxBuysPerWindow,
          reason: entryReason,
        });
      lastBought = {
        reason: `Bought ${stage.shares} ${side} shares for minute ${stage.minute} pattern stage at $${plan.entryPrice.toFixed(4)} VWAP.`,
        stage: stage.id,
        shares: stage.shares,
        entryPrice: plan.entryPrice,
      };
      this.log(`${side} BUY ${position.initialShares} shares at $${plan.entryPrice.toFixed(4)} VWAP; fees $${plan.fees.toFixed(4)}. ${entryReason}`);
    }

    const nextStage = STAGES.find(stage => !schedule.stageAttempts[stage.id]
      || !['FILLED', 'NO_SIGNAL', 'MISSED'].includes(schedule.stageAttempts[stage.id].status));
    schedule.status = nextStage
      ? (schedule.stageAttempts[nextStage.id]?.status === 'WAITING'
        ? 'WAITING_FOR_EXECUTABLE_BOOK' : 'WAITING_FOR_MINUTE_CLOSE')
      : 'PATTERN_STAGES_COMPLETE';
    const totalShares = schedule.entries.reduce((sum, entry) => sum + Number(entry.shares || 0), 0);
    const stageResults = STAGES.map(stage => schedule.stageAttempts[stage.id]);
    const completionReason = schedule.entries.length
      ? `Pattern evaluation complete; ${schedule.entries.length} stage buys filled this window.`
      : stageResults.every(result => result?.status === 'NO_SIGNAL')
        ? 'None of the three minute-pattern stages matched; no buys in this window.'
        : 'A pattern matched, but no paper fill passed the execution checks before its deadline.';
    this.decide(record, lastBought ? 'BOUGHT' : 'WAIT',
      lastBought ? lastBought.reason
        : nextStage
          ? schedule.stageAttempts[nextStage.id]?.reason
            || `Following the ${previous.color} previous 5m candle pattern; waiting for minute ${nextStage.minute} to close.`
          : completionReason,
      {
        side,
        previousCandleColor: previous.color,
        entries: schedule.entries.length,
        maxEntries: STRATEGY.maxBuysPerWindow,
        sharesEntered: totalShares,
        nextStage: nextStage?.id || null,
        lastBought,
      });
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const previous = savedLedger?.accounts?.['5m'];
    const legacyPositions = Array.isArray(savedLedger?.positions) ? savedLedger.positions.length : 0;
    const legacyTrades = Array.isArray(savedLedger?.trades) ? savedLedger.trades.length : 0;
    const legacyRounds = Array.isArray(savedLedger?.rounds) ? savedLedger.rounds.length : 0;
    const archivedOpen = previous?.positions?.length ?? legacyPositions;
    const archivedClosed = previous?.history?.length ?? legacyRounds;
    const path = require('node:path');
    const archiveRelativePath = archiveFile && this.ledgerStore?.filePath
      ? path.relative(path.dirname(this.ledgerStore.filePath), archiveFile)
      : archiveFile ? path.basename(archiveFile) : null;
    this.accounts = { '5m': emptyAccount() };
    this.events = [];
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = {
      requestId,
      at: this.now(),
      fromStrategyId: savedLedger?.strategyId || null,
      toStrategyId: STRATEGY.id,
      initialCapital: STARTING_CAPITAL,
      archiveFile: archiveRelativePath,
      archivedClosed,
      archivedOpen,
      previousTradeCount: savedLedger?.trades?.length ?? previous?.history?.length ?? 0,
      previousRoundCount: legacyRounds || previous?.history?.length || 0,
      previousStartingCapital: savedLedger?.account?.startingCapital
        ?? savedLedger?.accounts?.['5m']?.initialCapital ?? null,
      previousCash: savedLedger?.account?.cash ?? previous?.cash ?? null,
      reason: 'User requested the first-three-minute candle-pattern strategy with a clean $5,000 paper ledger.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived ${legacyTrades || previous?.history?.length || 0} prior trades, ${legacyRounds || previous?.history?.length || 0} closed rounds, and ${archivedOpen} open positions; reset the paper ledger to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !saved.accounts?.['5m']) throw new Error('Wrong 1-minute pattern strategy ledger.');
    const account = saved.accounts['5m'];
    if (account.initialCapital !== STARTING_CAPITAL || !Number.isFinite(account.cash)
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) throw new Error('Invalid 1-minute pattern account.');

    let expectedCash = STARTING_CAPITAL;
    const ids = new Set();
    for (const position of [...account.positions, ...account.history]) {
      if (!position || ids.has(position.id) || position.strategyId !== STRATEGY.id
        || !SIDES.includes(position.side) || ![100, 300].includes(Number(position.initialShares))
        || !Number.isFinite(Number(position.cost)) || !Number.isFinite(Number(position.entryFees))
        || !Number.isFinite(Number(position.proceeds || 0))
        || !Number.isFinite(Number(position.exitFees || 0))) {
        throw new Error('Invalid or duplicated position in the 1-minute pattern ledger.');
      }
      ids.add(position.id);
      expectedCash -= Number(position.cost) + Number(position.entryFees);
      expectedCash += account.positions.includes(position)
        ? Number(position.proceeds || 0) : Number(position.payout || 0);
    }
    if (Math.abs(expectedCash - account.cash) > 0.001) {
      throw new Error('1-minute pattern ledger cash reconciliation failed.');
    }
    this.accounts = saved.accounts;
    this.events = Array.isArray(saved.events) ? saved.events : [];
    this.windowSchedules = saved.windowSchedules && typeof saved.windowSchedules === 'object'
      ? saved.windowSchedules : {};
    this.tradeSequence = Number(saved.tradeSequence) || 0;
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
      windowSchedules: this.windowSchedules,
      tradeSequence: this.tradeSequence,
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

  snapshot() {
    const state = super.snapshot();
    const record = this.records['5m'];
    const market = record.market;
    const previous = market ? this.previousCandleForWindow(market.start)
      : { candle: null, color: null, usedFallback: false };
    const minuteCandles = market ? this.minuteFeed.candlesForWindow(market.start, state.now) : [];
    const pattern = evaluateStages(previous.color, minuteCandles);
    const schedule = market
      ? this.windowSchedules[String(market.start)] || {
        windowStart: market.start, entries: [], stageAttempts: {}, status: 'WAITING_FOR_CANDLES',
      }
      : null;
    const entries = schedule?.entries || [];
    const nextStage = STAGES.find(stage => !schedule?.stageAttempts?.[stage.id]
      || !['FILLED', 'NO_SIGNAL', 'MISSED'].includes(schedule.stageAttempts[stage.id].status));
    const currentWindow = {
      title: market?.title || 'Waiting for the current BTC 5-minute window',
      marketId: market?.id || null,
      slug: market?.slug || null,
      start: market?.start ?? null,
      end: market?.end ?? null,
      secondsElapsed: market ? Math.max(0, Math.floor((state.now - market.start) / 1000)) : 0,
      secondsRemaining: market ? Math.max(0, Math.ceil((market.end - state.now) / 1000)) : null,
      quotes: record.quotes || {},
      decision: record.decision || null,
      status: record.status,
      entries,
      entryCount: entries.length,
      maxEntries: STRATEGY.maxBuysPerWindow,
      sharesEntered: entries.reduce((sum, entry) => sum + Number(entry.shares || 0), 0),
      plannedShares: nextStage?.shares ?? null,
      nextStage: nextStage ? { ...nextStage, status: schedule?.stageAttempts?.[nextStage.id]?.status || 'WAITING' } : null,
      scheduleStatus: schedule?.status || 'WAITING_FOR_CANDLES',
      previousCandle: previous.candle ? {
        ...previous.candle,
        color: candleColor(previous.candle),
        effectiveColor: previous.color,
        inheritedFrom: previous.inheritedFrom ? {
          start: previous.inheritedFrom.start,
          end: previous.inheritedFrom.end,
          color: candleColor(previous.inheritedFrom),
        } : null,
      } : null,
      previousCandleColor: previous.color,
      previousCandleUsedFallback: previous.usedFallback,
      side: pattern.side,
      minuteCandles: pattern.minutes,
      stages: pattern.stages.map(stage => ({
        ...stage,
        status: schedule?.stageAttempts?.[STAGES[stage.minute - 1]?.id]?.status
          || (stage.ready ? (stage.matches ? 'SIGNAL' : 'NO_SIGNAL') : 'WAITING'),
        attempt: schedule?.stageAttempts?.[STAGES[stage.minute - 1]?.id] || null,
      })),
      directionReason: pattern.side
        ? `${previous.color} previous 5m candle selects ${pattern.side}; each minute close is checked against the three-stage pattern.`
        : 'Waiting for the previous closed 5-minute candle.',
      edges: record.edges || {},
    };
    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      account: state.accounts['5m'],
      currentWindow,
      directionSignal: {
        status: previous.color ? `${previous.color}_PREVIOUS_5M_CANDLE` : 'WAITING_FOR_PREVIOUS_CANDLE',
        side: pattern.side,
        color: previous.color,
        candle: currentWindow.previousCandle,
        reason: currentWindow.directionReason,
      },
      candleFeed: this.directionFeed.snapshot(),
      minuteFeed: this.minuteFeed.snapshot(),
      schedule,
      risk: {
        availableCash: this.accounts['5m'].cash,
        buysThisWindow: currentWindow.entryCount,
        maxBuysPerWindow: STRATEGY.maxBuysPerWindow,
        sharesEntered: currentWindow.sharesEntered,
        maxSharesPerWindow: STRATEGY.maxSharesPerWindow,
        nextStage: currentWindow.nextStage,
      },
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
    };
  }
}

BtcOneMinutePatternBot.STRATEGY = STRATEGY;
BtcOneMinutePatternBot.STARTING_CAPITAL = STARTING_CAPITAL;
BtcOneMinutePatternBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
BtcOneMinutePatternBot.feeSchedule = feeSchedule;
BtcOneMinutePatternBot.STAGES = STAGES;

module.exports = BtcOneMinutePatternBot;
