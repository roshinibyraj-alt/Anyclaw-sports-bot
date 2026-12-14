'use strict';

const { CalibratedBot } = require('./calibrated-bot');
const { fixedSharePlan } = require('./paper-fill-model');
const { SIDES, RUNGS, STRATEGY, rungKey } = require('./btc-independent-rung-strategy');

const STARTING_CAPITAL = 5000;
const ENTRY_WINDOW_MS = STRATEGY.entryWindowSeconds * 1000;
const RESET_REQUEST_ID = 'anyclaw-btc5m-side-lock-timeout-taker-ledger-20261214-v2';

function emptyAccount() {
  return {
    initialCapital: STARTING_CAPITAL,
    cash: STARTING_CAPITAL,
    positions: [],
    history: [],
    equityCurve: [],
  };
}

function feeSchedule(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1 };
  const rate = Number(market?.feeSchedule?.rate);
  const exponent = Number(market?.feeSchedule?.exponent);
  return Number.isFinite(rate) && rate >= 0 && rate <= 1
    && Number.isFinite(exponent) && exponent >= 0 ? { rate, exponent } : null;
}

function blankRungAttempts() {
  return Object.fromEntries(SIDES.map(side => [
    side,
    Object.fromEntries(RUNGS.map(rung => [rung.id, null])),
  ]));
}

class BtcIndependentRungBot extends CalibratedBot {
  constructor(options = {}) {
    super(options);
    this.accounts = { '5m': emptyAccount() };
    this.startedAt = this.now();
    this.windowSchedules = {};
    this.tradeSequence = 0;
    this.ledgerReset = null;
    this.historyResetRequestId = null;
  }

  scheduleFor(market) {
    const key = String(market.start);
    if (!this.windowSchedules[key]) {
      this.windowSchedules[key] = {
        windowStart: Number(market.start),
        rungAttempts: blankRungAttempts(),
        entries: [],
        status: 'WATCHING_BOTH_SIDES',
        lockedSide: null,
        lockedAt: null,
        lockedByRungId: null,
        lockReason: null,
        monitoringStartedAt: null,
      };
    }
    const schedule = this.windowSchedules[key];
    schedule.lockedSide ??= null;
    schedule.lockedAt ??= null;
    schedule.lockedByRungId ??= null;
    schedule.lockReason ??= null;
    schedule.monitoringStartedAt ??= null;
    if (!schedule.rungAttempts) schedule.rungAttempts = blankRungAttempts();
    for (const side of SIDES) {
      schedule.rungAttempts[side] ||= {};
      for (const rung of RUNGS) schedule.rungAttempts[side][rung.id] ??= null;
    }
    return schedule;
  }

  pruneSchedules() {
    const keys = Object.keys(this.windowSchedules).sort((a, b) => Number(a) - Number(b));
    for (const stale of keys.slice(0, Math.max(0, keys.length - 40))) {
      delete this.windowSchedules[stale];
    }
  }

  decide(record, action, reason, extra = {}) {
    record.status = action === 'BOUGHT' ? 'Active paper entries' : reason;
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
    record.entryDepths ||= {};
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

  setRungAttempt(schedule, side, rung, attempt) {
    const previous = schedule.rungAttempts[side][rung.id];
    if (JSON.stringify(previous) !== JSON.stringify(attempt)) {
      schedule.rungAttempts[side][rung.id] = attempt;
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
    if (schedule.monitoringStartedAt == null && Number(market.start) < this.startedAt) {
      if (schedule.status !== 'SKIPPED_LATE_START') {
        schedule.status = 'SKIPPED_LATE_START';
        for (const side of SIDES) {
          for (const rung of RUNGS) {
            this.setRungAttempt(schedule, side, rung, {
              status: 'SKIPPED_STARTUP',
              side,
              rungId: rung.id,
              threshold: rung.threshold,
              shares: rung.shares,
              reason: 'This window was already open when the bot started; waiting for the next full window.',
            });
          }
        }
        this.dirty = true;
      }
      this.decide(record, 'WAIT', 'This window started before the bot; skipping the partial window and waiting for the next full one.');
      return;
    }
    if (schedule.monitoringStartedAt == null) {
      schedule.monitoringStartedAt = now;
      this.dirty = true;
    }
    const entryCutoff = Number(market.start) + ENTRY_WINDOW_MS;
    const entryWindowOpen = now < entryCutoff;

    schedule.entries = [...account.positions, ...account.history]
      .filter(position => Number(position.windowStart) === Number(market.start)
        && position.strategyId === STRATEGY.id)
      .slice()
      .sort((a, b) => Number(a.openedAt) - Number(b.openedAt))
      .map(position => ({
        positionId: position.id,
        side: position.side,
        rungId: position.rungId,
        threshold: position.rungThreshold,
        shares: position.initialShares,
        entryPrice: position.entryPrice,
        openedAt: position.openedAt,
      }));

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
        fresh: Boolean(isFresh),
      }];
    }));

    if (now >= Number(market.end)) {
      schedule.status = 'WINDOW_CLOSED_HOLDING_TO_RESOLUTION';
      this.decide(record, 'WINDOW_CLOSED',
        'The window has ended. Filled UP and DOWN positions remain open for resolution.',
        { entries: schedule.entries.length });
      return;
    }
    if (market.raw?.closed || market.raw?.acceptingOrders === false) {
      schedule.status = 'MARKET_NOT_ACCEPTING_ORDERS';
      this.decide(record, 'WAIT', 'The market is not accepting orders; no new paper entry is placed.',
        { entries: schedule.entries.length });
      return;
    }

    let lastBought = null;
    const sideOrder = Math.floor(Number(market.start) / 300_000) % 2 === 0
      ? SIDES
      : [...SIDES].reverse();
    const fees = feeSchedule(market);

    if (!schedule.lockedSide) {
      const priorTriggers = SIDES.flatMap(side => RUNGS.map(rung => ({
        side,
        rung,
        triggeredAt: schedule.rungAttempts[side][rung.id]?.triggeredAt == null
          ? null
          : Number(schedule.rungAttempts[side][rung.id].triggeredAt),
      }))).filter(item => Number.isFinite(item.triggeredAt));
      const priorTrigger = priorTriggers.sort((a, b) => a.triggeredAt - b.triggeredAt
        || sideOrder.indexOf(a.side) - sideOrder.indexOf(b.side))[0];
      if (priorTrigger) {
        schedule.lockedSide = priorTrigger.side;
        schedule.lockedAt = priorTrigger.triggeredAt;
        schedule.lockedByRungId = priorTrigger.rung.id;
        schedule.lockReason = `${priorTrigger.side} had the earliest recorded qualifying rung.`;
        this.dirty = true;
      }
    }

    if (!schedule.lockedSide && entryWindowOpen) {
      const firstObserved = sideOrder.map(side => {
        const quote = record.quotes?.[side];
        if (!this.fresh(quote, market, side, now)
          || !Number.isFinite(Number(quote.bestAsk))
          || Number(quote.bestAsk) > RUNGS[0].threshold) return null;
        return {
          side,
          quote,
          observedAt: Number(quote.exchangeAt) || Number(quote.updatedAt) || now,
          rung: RUNGS.find(rung => Number(quote.bestAsk) <= rung.threshold) || RUNGS[0],
        };
      }).filter(Boolean).sort((a, b) => a.observedAt - b.observedAt
        || sideOrder.indexOf(a.side) - sideOrder.indexOf(b.side))[0];

      if (firstObserved) {
        schedule.lockedSide = firstObserved.side;
        schedule.lockedAt = firstObserved.observedAt;
        schedule.lockedByRungId = firstObserved.rung.id;
        schedule.lockReason = `${firstObserved.side} was first to meet a rung price filter.`;
        this.dirty = true;
        this.log(`Window locked to ${firstObserved.side}: its ${firstObserved.rung.label} rung qualified first.`);
      }
    }

    for (const rung of RUNGS) {
      for (const side of sideOrder) {
        const attempt = schedule.rungAttempts[side][rung.id];
        if (attempt?.status === 'FILLED' || attempt?.status === 'NOT_TRIGGERED'
          || attempt?.status === 'MISSED') continue;

        if (schedule.lockedSide && side !== schedule.lockedSide) {
          if (attempt?.status !== 'FROZEN') {
            this.setRungAttempt(schedule, side, rung, {
              status: 'FROZEN',
              side,
              rungId: rung.id,
              threshold: rung.threshold,
              shares: rung.shares,
              frozenAt: now,
              reason: `The window locked to ${schedule.lockedSide} after its first qualifying price rung.`,
            });
          }
          continue;
        }

        const timeoutTaker = !entryWindowOpen;

        const quote = record.quotes?.[side];
        if (!this.fresh(quote, market, side, now) || !Number.isFinite(Number(quote.bestAsk))) {
          this.setRungAttempt(schedule, side, rung, {
            ...(attempt || {}),
            status: timeoutTaker ? 'WAITING_FOR_TIMEOUT_BOOK' : 'WAITING_FOR_FRESH_BOOK',
            side,
            rungId: rung.id,
            threshold: rung.threshold,
            shares: rung.shares,
            reason: timeoutTaker
              ? `The price-filter period ended; waiting for a fresh ${side} book to place the remaining taker buy.`
              : `Waiting for a fresh ${side} ask and order book.`,
          });
          continue;
        }
        if (!timeoutTaker && Number(quote.bestAsk) > rung.threshold) {
          this.setRungAttempt(schedule, side, rung, {
            ...(attempt || {}),
            status: 'WAITING_FOR_PRICE',
            side,
            rungId: rung.id,
            threshold: rung.threshold,
            shares: rung.shares,
            reason: `${side} best ask is ${quote.bestAsk.toFixed(2)}; waiting for $${rung.threshold.toFixed(2)} or lower.`,
          });
          continue;
        }

        const triggeredAt = attempt?.triggeredAt ?? (timeoutTaker ? null : now);
        if (!fees) {
          this.setRungAttempt(schedule, side, rung, {
            ...(attempt || {}),
            status: 'WAITING_FOR_FEES',
            side,
            rungId: rung.id,
            threshold: rung.threshold,
            shares: rung.shares,
            triggeredAt: attempt?.triggeredAt || null,
            reason: timeoutTaker
              ? 'The 3-minute cutoff passed; waiting for the market taker-fee schedule before buying remaining shares.'
              : 'The market taker-fee schedule is unavailable.',
          });
          continue;
        }

        const book = this.entryBook(record, market, side);
        const plan = fixedSharePlan(
          book,
          account.cash,
          fees,
          price => timeoutTaker || price <= rung.threshold,
          rung.shares,
        );
        if (!plan) {
          this.setRungAttempt(schedule, side, rung, {
            ...(attempt || {}),
            status: timeoutTaker ? 'WAITING_FOR_TIMEOUT_DEPTH_OR_CASH' : 'WAITING_FOR_DEPTH_OR_CASH',
            side,
            rungId: rung.id,
            threshold: rung.threshold,
            shares: rung.shares,
            triggeredAt: attempt?.triggeredAt || null,
            reason: timeoutTaker
              ? `The price-filter period ended; retrying the ${rung.shares}-share taker buy when fresh ask depth and paper cash can cover it.`
              : `Price qualified, but the full ${rung.shares} shares plus fees are not currently executable within the rung price.`,
          });
          continue;
        }

        const position = {
          id: `independent-rung-${market.start}-${side}-${rung.id}-${++this.tradeSequence}`,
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
          rungId: rung.id,
          rungThreshold: rung.threshold,
          entryReason: timeoutTaker
            ? `The $${rung.threshold.toFixed(2)} rung had not filled by the 3-minute cutoff; bought 100 shares with a taker sweep at then-visible asks.`
          : `${side} ask reached $${rung.threshold.toFixed(2)} or lower during the first 3 minutes; bought 100 shares from visible asks.`,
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
          rungId: rung.id,
          threshold: rung.threshold,
          shares: position.initialShares,
          entryPrice: position.entryPrice,
          openedAt: now,
        });
        this.setRungAttempt(schedule, side, rung, {
          status: 'FILLED',
          side,
          rungId: rung.id,
          threshold: rung.threshold,
          shares: rung.shares,
          triggeredAt,
          filledAt: now,
          entryPrice: position.entryPrice,
          fee: position.entryFees,
          positionId: position.id,
          executionType: timeoutTaker ? 'TIMEOUT_TAKER' : 'RUNG_TAKER',
          timeoutAt: timeoutTaker ? now : null,
          reason: timeoutTaker
            ? `The $${rung.threshold.toFixed(2)} price filter timed out; bought 100 ${side} shares at $${position.entryPrice.toFixed(4)} VWAP from then-visible asks.`
            : `Bought 100 ${side} shares at $${position.entryPrice.toFixed(4)} VWAP; rung trigger was $${rung.threshold.toFixed(2)}.`,
        });
        schedule.status = 'ACTIVE';
        this.dirty = true;
        lastBought = {
          side,
          rungId: rung.id,
          shares: position.initialShares,
          entryPrice: position.entryPrice,
        };
        this.log(`${side} ${rung.label} rung${timeoutTaker ? ' timeout taker' : ''}: bought ${position.initialShares} shares at $${plan.entryPrice.toFixed(4)} VWAP; fees $${plan.fees.toFixed(4)}.`);
      }
    }

    const statuses = SIDES.flatMap(side => RUNGS.map(rung => schedule.rungAttempts[side][rung.id]));
    const terminalCount = statuses.filter(item => ['FILLED', 'FROZEN', 'NOT_TRIGGERED', 'MISSED'].includes(item?.status)).length;
    schedule.status = terminalCount === statuses.length
      ? 'ENTRY_WINDOW_COMPLETE'
      : entryWindowOpen ? 'WATCHING_BOTH_SIDES' : 'ENTRY_WINDOW_CLOSED';
    const filledCount = statuses.filter(item => item?.status === 'FILLED').length;
    const reason = lastBought
      ? `Bought 100 ${lastBought.side} shares on the $${RUNGS.find(rung => rung.id === lastBought.rungId).threshold.toFixed(2)} rung.`
      : entryWindowOpen
        ? schedule.lockedSide
          ? `Locked to ${schedule.lockedSide}; monitoring its remaining rungs at or below $0.40, $0.30, and $0.20.`
          : 'Monitoring both sides for the first ask to reach a rung at or below $0.40.'
        : 'The price-filter period ended; buying remaining rungs with taker orders as fresh books and paper cash allow. Filled positions hold to resolution.';
    this.decide(record, lastBought ? 'BOUGHT' : 'WAIT', reason, {
      entries: filledCount,
      maxEntries: STRATEGY.maxBuysPerWindow,
      maxSharesPerWindow: STRATEGY.maxSharesPerWindow,
      lastBought,
      entryWindowOpen,
    });
  }

  resetPaperHistory(savedLedger, archiveFile, requestId = RESET_REQUEST_ID) {
    const previous = savedLedger?.accounts?.['5m'];
    const legacyPositions = Array.isArray(savedLedger?.positions) ? savedLedger.positions.length : 0;
    const legacyTrades = Array.isArray(savedLedger?.trades) ? savedLedger.trades.length : 0;
    const legacyRounds = Array.isArray(savedLedger?.rounds) ? savedLedger.rounds.length : 0;
    const path = require('node:path');
    const archiveRelativePath = archiveFile && this.ledgerStore?.filePath
      ? path.relative(path.dirname(this.ledgerStore.filePath), archiveFile)
      : archiveFile ? path.basename(archiveFile) : null;
    const archivedOpen = previous?.positions?.length ?? legacyPositions;
    const archivedClosed = previous?.history?.length ?? legacyRounds;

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
        ?? previous?.initialCapital ?? null,
      previousCash: savedLedger?.account?.cash ?? previous?.cash ?? null,
      reason: 'User requested first-trigger side-lock $0.40/$0.30/$0.20 paper entries, timeout taker buys, and a clean $5,000 ledger.',
    };
    this.historyResetRequestId = requestId;
    this.dirty = true;
    this.log(`Archived ${archivedClosed} closed trades and ${archivedOpen} open positions; reset the paper ledger to $${STARTING_CAPITAL.toFixed(2)}.`);
  }

  restoreLedger(saved) {
    if (saved?.strategyId !== STRATEGY.id || saved?.historyResetRequestId !== RESET_REQUEST_ID
      || !saved.accounts?.['5m']) throw new Error('Wrong independent-rung strategy ledger.');
    const account = saved.accounts['5m'];
    if (account.initialCapital !== STARTING_CAPITAL || !Number.isFinite(account.cash)
      || !Array.isArray(account.positions) || !Array.isArray(account.history)
      || !Array.isArray(account.equityCurve)) throw new Error('Invalid independent-rung account.');

    let expectedCash = STARTING_CAPITAL;
    const ids = new Set();
    for (const position of [...account.positions, ...account.history]) {
      if (!position || ids.has(position.id) || position.strategyId !== STRATEGY.id
        || !SIDES.includes(position.side) || Number(position.initialShares) !== 100
        || !RUNGS.some(rung => rung.id === position.rungId)
        || !Number.isFinite(Number(position.cost)) || !Number.isFinite(Number(position.entryFees))
        || !Number.isFinite(Number(position.proceeds || 0))
        || !Number.isFinite(Number(position.exitFees || 0))) {
        throw new Error('Invalid or duplicated position in the independent-rung ledger.');
      }
      ids.add(position.id);
      expectedCash -= Number(position.cost) + Number(position.entryFees);
      expectedCash += account.positions.includes(position)
        ? Number(position.proceeds || 0) : Number(position.payout || 0);
    }
    if (Math.abs(expectedCash - account.cash) > 0.001) {
      throw new Error('Independent-rung ledger cash reconciliation failed.');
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
    const record = state.markets['5m'];
    const market = record?.market;
    const now = state.now;
    const schedule = market
      ? this.scheduleFor(market)
      : null;
    const entryCutoff = market ? Number(market.start) + ENTRY_WINDOW_MS : null;
    const rungs = Object.fromEntries(SIDES.map(side => [
      side,
      RUNGS.map(rung => {
        const attempt = schedule?.rungAttempts?.[side]?.[rung.id] || null;
        return {
          ...rung,
          status: attempt?.status || (market && now < entryCutoff ? 'WAITING_FOR_PRICE' : 'NOT_STARTED'),
          attempt,
        };
      }),
    ]));
    const entries = schedule?.entries || [];
    const currentWindow = {
      title: market?.title || 'Waiting for current BTC 5-minute market',
      marketId: market?.id || null,
      slug: market?.slug || null,
      start: market?.start ?? null,
      end: market?.end ?? null,
      secondsElapsed: market ? Math.max(0, Math.floor((now - market.start) / 1000)) : 0,
      secondsRemaining: market ? Math.max(0, Math.ceil((market.end - now) / 1000)) : null,
      entrySecondsRemaining: market
        ? Math.max(0, Math.ceil((entryCutoff - now) / 1000))
        : null,
      entryWindowOpen: Boolean(market && now >= market.start && now < entryCutoff),
      quotes: record?.quotes || {},
      decision: record?.decision || null,
      status: record?.status || 'WAITING_FOR_MARKET',
      entries,
      entryCount: entries.length,
      maxEntries: STRATEGY.maxBuysPerWindow,
      sharesEntered: entries.reduce((sum, entry) => sum + Number(entry.shares || 0), 0),
      lockedSide: schedule?.lockedSide || null,
      lockedAt: schedule?.lockedAt || null,
      lockedByRungId: schedule?.lockedByRungId || null,
      lockReason: schedule?.lockReason || null,
      startupSkipped: schedule?.status === 'SKIPPED_LATE_START',
      rungs,
      scheduleStatus: schedule?.status || 'WAITING_FOR_MARKET',
      entryCutoff,
    };
    const account = state.accounts['5m'];
    return {
      ...state,
      mode: 'PAPER',
      strategy: STRATEGY,
      account,
      currentWindow,
      risk: {
        availableCash: account.cash,
        buysThisWindow: currentWindow.entryCount,
        maxBuysPerWindow: STRATEGY.maxBuysPerWindow,
        sharesEntered: currentWindow.sharesEntered,
        maxSharesPerWindow: STRATEGY.maxSharesPerWindow,
        entrySecondsRemaining: currentWindow.entrySecondsRemaining,
      },
      ledgerReset: this.ledgerReset,
      historyResetRequestId: this.historyResetRequestId,
    };
  }
}

BtcIndependentRungBot.STRATEGY = STRATEGY;
BtcIndependentRungBot.STARTING_CAPITAL = STARTING_CAPITAL;
BtcIndependentRungBot.RESET_REQUEST_ID = RESET_REQUEST_ID;
BtcIndependentRungBot.RUNGS = RUNGS;
BtcIndependentRungBot.feeSchedule = feeSchedule;

module.exports = BtcIndependentRungBot;
