'use strict';

const {
  MAX_MARK_AGE_MS,
  MAX_BOOK_AGE_MS,
  MAX_SLIPPAGE_BPS,
  feeRate,
  maxLeverageForNotional,
  normalizeBook,
  sweepBook,
  accountSnapshot,
} = require('./trend-hedge-bot');

const GRID_ASSETS = ['BTC', 'ETH'];
const GRID_STEP_PCT = 0.002;
const GRID_UNIT_MARGIN_USD = 100;
const GRID_LEVERAGE = 50;
const GRID_MAX_ADDS_PER_LEG = 20;
const INITIAL_MARGIN_PCT = 0.02;
const ROUND_NET_TARGET_PCT = 0.04;
const ROUND_TARGET_BASIS = 'FILLED_MARGIN';
const FIVE_ADD_RECOVERY_THRESHOLD = 5;
const RECOVERY_TRAIL_ARM_PCT = 0.002;
const RECOVERY_TRAIL_DISTANCE_PCT = 0.002;
const LEGACY_ROUND_NET_TARGET_USD = 200;
const MAX_MARGIN_USE_PCT = 0.8;
const SPOT_MAX_AGE_MS = 20000;
const EPSILON = 1e-9;
const FALLBACK_FEES = Object.freeze({ maker: 0.0002, taker: 0.0005 });

function sign(direction) {
  return direction === 'LONG' ? 1 : -1;
}

function positionGrossPnl(position, mark) {
  return sign(position.direction) * Number(position.quantity || 0)
    * (Number(mark || 0) - Number(position.entryPrice || 0));
}

function adverseMovePct(asset, spot, seed) {
  if (!(spot > 0) || !(seed > 0)) return null;
  return asset === 'BTC' ? 1 - spot / seed : spot / seed - 1;
}

function crossedGridLevels(
  asset,
  spot,
  seed,
  used,
  maximum = GRID_MAX_ADDS_PER_LEG,
  stepPct = GRID_STEP_PCT,
) {
  const adverse = adverseMovePct(asset, spot, seed);
  if (!(stepPct > 0) || !Number.isFinite(adverse) || adverse < stepPct - 1e-10) return 0;
  const totalCrossed = Math.floor(adverse / stepPct + 1e-8);
  return Math.max(0, Math.min(maximum - used, totalCrossed - used));
}

function roundTargetUsd(round) {
  const targetPct = Number(round?.targetNetPct);
  const deployedMargin = Number(round?.deployedMarginUsd);
  if (round?.targetBasis === ROUND_TARGET_BASIS
    && Number.isFinite(targetPct) && targetPct > 0
    && Number.isFinite(deployedMargin) && deployedMargin >= 0) {
    return deployedMargin * targetPct;
  }
  const savedTarget = Number(round?.targetNetUsd);
  if (Number.isFinite(savedTarget) && savedTarget > 0) return savedTarget;
  const startEquity = Number(round?.startEquity);
  if (Number.isFinite(targetPct) && targetPct > 0
    && Number.isFinite(startEquity) && startEquity > 0) {
    return startEquity * targetPct;
  }
  return LEGACY_ROUND_NET_TARGET_USD;
}

function usdForMessage(value) {
  return `$${Number(value).toFixed(2)}`;
}

function roundTimeId(counter) {
  return `grid-round-${counter}`;
}

class BtcEthGridBot {
  constructor({ api, spotApi, store, clock = Date.now, intervalMs = 15000 } = {}) {
    if (!api || !spotApi || !store) {
      throw new Error('Perps API, spot API, and ledger store are required.');
    }
    this.api = api;
    this.spotApi = spotApi;
    this.store = store;
    this.clock = clock;
    this.intervalMs = Math.max(5000, Number(intervalMs) || 15000);
    this.state = store.load();
    this.state.strategyRuntime ||= {};
    this.instrumentRows = {};
    this.busy = false;
    this.timer = null;
    this.publish = null;
    this.lastCurveAt = 0;
    this.lastErrorAt = 0;
    this.lastMetadataAt = 0;
  }

  save() {
    try {
      this.store.save(this.state);
      this.state.persistence ||= {};
      this.state.persistence.error = null;
      this.state.persistence.lastSavedAt = this.clock();
    } catch (error) {
      this.state.persistence ||= {};
      this.state.persistence.error = error.message;
      this.event('PERSISTENCE_ERROR', error.message);
    }
  }

  event(type, message, extra = {}) {
    this.state.events ||= [];
    this.state.events.unshift({ at: this.clock(), type, message, ...extra });
    if (this.state.events.length > 300) this.state.events.length = 300;
  }

  emit() {
    if (this.publish) this.publish(this.buildSnapshot());
  }

  setPaused(paused) {
    this.state.paused = Boolean(paused);
    this.event(paused ? 'PAPER_PAUSED' : 'PAPER_RESUMED',
      paused ? 'New paper entries and grid additions are paused; profit-target exits remain active.'
        : 'Paper grid entries resumed.');
    this.save();
    this.emit();
  }

  async initialize() {
    this.state.status = 'starting';
    this.state.statusMessage = 'Loading Polymarket perps books and Coinbase spot trades.';
    this.state.persistence ||= { enabled: true, error: null, lastSavedAt: null };
    await this.tick();
    this.save();
    return this.state;
  }

  start(publish = () => {}) {
    this.publish = publish;
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((error) => this.handleError(error));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.save();
  }

  handleError(error) {
    this.state.status = 'waiting';
    this.state.statusMessage = error?.message || 'Market data is unavailable.';
    this.state.execution ||= {};
    this.state.execution.lastError = this.state.statusMessage;
    if (this.clock() - this.lastErrorAt > 60000) {
      this.event('FEED_ERROR', this.state.statusMessage);
      this.lastErrorAt = this.clock();
    }
    this.save();
    this.emit();
  }

  async refreshMetadata(force = false) {
    if (!force && this.clock() - this.lastMetadataAt < 3600000
      && GRID_ASSETS.every((asset) => this.instrumentRows[asset])) return;
    const [rows, fees] = await Promise.all([this.api.instruments(), this.api.fees()]);
    if (!Array.isArray(rows)) throw new Error('Polymarket instrument metadata is unavailable.');
    const mapped = {};
    for (const asset of GRID_ASSETS) {
      const row = rows.find((item) => item.instrument_type === 'perpetual'
        && item.category === 'crypto'
        && String(item.base_asset || item.symbol || '').split('-')[0].trim().toUpperCase() === asset
        && String(item.symbol || '').toUpperCase() === `${asset}-USD`
        && !item.close_only && !item.post_only);
      if (!row || !(Number(row.max_leverage) > 0)
        || !(Number(row.min_notional) > 0)
        || !Number.isInteger(Number(row.quantity_decimals))
        || !Number.isInteger(Number(row.price_decimals))) {
        throw new Error(`${asset}-USD perpetual contract metadata is unavailable or invalid.`);
      }
      mapped[asset] = row;
    }
    this.instrumentRows = mapped;
    this.state.market.instruments = Object.fromEntries(GRID_ASSETS.map((asset) => {
      const row = mapped[asset];
      return [asset, {
        id: Number(row.instrument_id),
        symbol: row.symbol,
        baseAsset: asset,
        category: row.category,
        minNotional: Number(row.min_notional),
        maxLeverage: Number(row.max_leverage),
        riskTiers: row.risk_tiers || [],
        quantityDecimals: Number(row.quantity_decimals),
        priceDecimals: Number(row.price_decimals),
        maxMarketNotional: Number(row.max_market_notional) || null,
        fundingInterval: row.funding_interval || '1h',
        fundingMultiplier: Number(row.funding_multiplier) || 1,
        feeOverride: row.fee_override || null,
        liquidationFee: Number(row.liquidation_fee) || 0,
      }];
    }));
    this.state.execution.feeSchedule = Array.isArray(fees?.fee_schedule)
      ? fees.fee_schedule : [];
    for (const asset of GRID_ASSETS) {
      feeRate(this.state, mapped[asset], 'TAKER', this.clock());
    }
    this.state.execution.configuredLeverage = Object.fromEntries(GRID_ASSETS.map((asset) => [
      asset,
      Math.min(GRID_LEVERAGE, Number(mapped[asset].max_leverage)),
    ]));
    this.lastMetadataAt = this.clock();
  }

  validateSpot(row, asset, now) {
    const price = Number(row?.price);
    const sourceAt = Number(row?.sourceAt);
    const receivedAt = Number(row?.receivedAt);
    if (!(price > 0) || !Number.isFinite(sourceAt) || !Number.isFinite(receivedAt)
      || sourceAt > now + 2000 || now - sourceAt > SPOT_MAX_AGE_MS
      || now - receivedAt > SPOT_MAX_AGE_MS || receivedAt > now + 2000) {
      throw new Error(`${asset} Coinbase spot trade is missing, stale, or future-dated.`);
    }
    return { ...row, asset, price, sourceAt, receivedAt, stale: false, error: null };
  }

  async refreshMarket() {
    const now = this.clock();
    const [tickers, spotResults] = await Promise.all([
      this.api.tickers(),
      Promise.allSettled(GRID_ASSETS.map((asset) => this.spotApi.latestTrade(asset))),
    ]);
    if (!Array.isArray(tickers)) throw new Error('Polymarket perps mark feed is unavailable.');
    const byId = new Map(tickers.map((row) => [String(row.instrument_id), row]));
    const nextAssets = {};
    const spot = {};
    const tickerTimes = [];
    for (let index = 0; index < GRID_ASSETS.length; index += 1) {
      const asset = GRID_ASSETS[index];
      const row = this.instrumentRows[asset];
      const ticker = byId.get(String(row.instrument_id));
      const mark = Number(ticker?.mark_price);
      const markAt = Number(ticker?.timestamp);
      if (!(mark > 0) || !Number.isFinite(markAt)
        || markAt > now + 2000 || now - markAt > MAX_MARK_AGE_MS) {
        throw new Error(`${asset} Polymarket perps mark is missing or stale.`);
      }
      let currentSpot;
      const spotResult = spotResults[index];
      if (spotResult.status === 'fulfilled') {
        try {
          currentSpot = this.validateSpot(spotResult.value, asset, now);
        } catch (error) {
          currentSpot = {
            ...spotResult.value,
            asset,
            price: Number(spotResult.value?.price) || null,
            sourceAt: Number(spotResult.value?.sourceAt) || null,
            receivedAt: Number(spotResult.value?.receivedAt) || null,
            source: 'Coinbase spot',
            stale: true,
            error: error.message,
          };
        }
      } else {
        const previous = this.state.market.spot?.[asset];
        currentSpot = {
          ...(previous || {}),
          asset,
          source: 'Coinbase spot',
          stale: true,
          error: spotResult.reason?.message || 'Coinbase spot request failed.',
        };
      }
      const fundingRate = Number(ticker.funding_rate);
      const nextFundingAt = Number(ticker.next_funding);
      nextAssets[asset] = {
        mark,
        markAt,
        stale: false,
        fundingRate: Number.isFinite(fundingRate) ? fundingRate : null,
        nextFundingAt: Number.isFinite(nextFundingAt) ? nextFundingAt : null,
        spotPrice: currentSpot.price,
        spotAt: currentSpot.sourceAt,
        spotReceivedAt: currentSpot.receivedAt,
      };
      spot[asset] = currentSpot;
      tickerTimes.push(markAt);
    }
    this.state.market.assets = nextAssets;
    this.state.market.spot = spot;
    this.state.market.spotProvider = 'Coinbase spot';
    this.state.market.asOf = now;
    this.state.market.referenceAsOf = now;
    this.state.market.feedStatus = 'connected';
    this.state.market.referenceStatus = GRID_ASSETS.every((asset) => !spot[asset].stale)
      ? 'connected' : 'stale';
    this.state.execution.latencyMs = Math.max(0, now - Math.min(...tickerTimes));
    this.state.execution.lastError = null;
    this.applyFunding(now);
    for (const position of this.state.positions) {
      const asset = nextAssets[position.baseAsset];
      if (asset) {
        position.mark = asset.mark;
        position.markAt = asset.markAt;
      }
    }
  }

  applyFunding(now) {
    const intervals = { '1h': 3600000, '8h': 28800000, '4h': 14400000 };
    for (const position of this.state.positions) {
      const asset = this.state.market.assets[position.baseAsset];
      const rate = asset?.fundingRate;
      const deadline = asset?.nextFundingAt;
      const instrument = this.state.market.instruments[position.baseAsset];
      const interval = intervals[instrument?.fundingInterval] || 3600000;
      const previous = position.fundingQuote;
      if (previous && Number(previous.nextFundingAt) > 0
        && now >= Number(previous.nextFundingAt)
        && Number(previous.nextFundingAt) > Number(position.lastFundingAt || 0)) {
        const periods = Math.min(24,
          Math.floor((now - Number(previous.nextFundingAt)) / interval) + 1);
        const mark = Number(asset?.mark) || Number(position.mark) || Number(position.entryPrice);
        const payment = -sign(position.direction) * Number(position.quantity) * mark
          * Number(previous.rate) * Number(instrument?.fundingMultiplier || 1) * periods;
        this.state.account.cash += payment;
        this.state.account.fundingPnl += payment;
        position.fundingPnl = Number(position.fundingPnl || 0) + payment;
        if (this.state.currentRound?.id === position.roundId) {
          this.state.currentRound.fundingPnl = Number(this.state.currentRound.fundingPnl || 0) + payment;
        }
        position.lastFundingAt = Number(previous.nextFundingAt) + (periods - 1) * interval;
        this.event('FUNDING_ESTIMATE',
          `${position.symbol}: ${payment >= 0 ? '+' : ''}$${payment.toFixed(4)} estimated at published funding time.`);
      }
      if (Number.isFinite(rate) && Math.abs(rate) <= 0.1
        && Number.isFinite(deadline) && deadline > 0) {
        position.fundingQuote = { rate, nextFundingAt: deadline, observedAt: asset.markAt };
      }
    }
  }

  spotReady() {
    return GRID_ASSETS.every((asset) => {
      const row = this.state.market.spot?.[asset];
      return row && !row.stale && Number(row.price) > 0
        && this.clock() - Number(row.sourceAt) <= SPOT_MAX_AGE_MS;
    });
  }

  freshPerpsReady() {
    return GRID_ASSETS.every((asset) => {
      const row = this.state.market.assets[asset];
      return row && !row.stale && Number(row.mark) > 0
        && this.clock() - Number(row.markAt) <= MAX_MARK_AGE_MS;
    });
  }

  async freshBook(asset) {
    const instrument = this.instrumentRows[asset];
    if (!instrument) throw new Error(`${asset} instrument metadata is unavailable.`);
    return normalizeBook(await this.api.book(instrument.instrument_id),
      instrument.instrument_id, this.clock());
  }

  marginFor(notional, asset) {
    const instrument = this.instrumentRows[asset];
    const leverage = maxLeverageForNotional(instrument, notional);
    if (!(leverage >= GRID_LEVERAGE)) {
      return { ok: false, reason: `${asset} contract tier permits only ${leverage || 0}×, below the requested 50×.` };
    }
    const meta = this.state.market.instruments[asset];
    if (notional + EPSILON < Number(meta.minNotional)) {
      return { ok: false, reason: `${asset} order is below the contract's minimum notional.` };
    }
    if (Number(meta.maxMarketNotional) > 0 && notional > Number(meta.maxMarketNotional)) {
      return { ok: false, reason: `${asset} order exceeds the current market notional limit.` };
    }
    return { ok: true, leverage: GRID_LEVERAGE, margin: notional / GRID_LEVERAGE };
  }

  canUseMargin(additionalMargin, account = accountSnapshot(this.state, this.clock())) {
    const equity = Number(account.equity);
    if (!(equity > 0)) return { ok: false, reason: 'Account equity is not positive.' };
    const totalInitialMargin = Number(account.initialMargin || 0) + additionalMargin;
    const cap = equity * MAX_MARGIN_USE_PCT;
    if (totalInitialMargin > cap + EPSILON) {
      return {
        ok: false,
        reason: `The 80% cross-margin usage guard blocks this order; required initial margin would be $${totalInitialMargin.toFixed(2)} of $${equity.toFixed(2)} equity.`,
      };
    }
    if (Number(account.freeMarginEstimate) < additionalMargin) {
      return { ok: false, reason: 'Estimated shared cross margin is insufficient for this order.' };
    }
    return { ok: true };
  }

  nextRoundId() {
    this.state.roundCounter = Number(this.state.roundCounter || 0) + 1;
    return roundTimeId(this.state.roundCounter);
  }

  startRound(account = accountSnapshot(this.state, this.clock())) {
    if (!this.spotReady() || !this.freshPerpsReady()) {
      this.state.statusMessage = 'Waiting for fresh Coinbase spot trades and Polymarket perps marks.';
      return false;
    }
    if (!(account.equity > 0)) {
      this.state.statusMessage = 'Round paused because paper equity is not positive.';
      return false;
    }
    const marginPerLeg = account.equity * INITIAL_MARGIN_PCT / GRID_ASSETS.length;
    const notionalPerLeg = marginPerLeg * GRID_LEVERAGE;
    const btcSizing = this.marginFor(notionalPerLeg, 'BTC');
    const ethSizing = this.marginFor(notionalPerLeg, 'ETH');
    if (!btcSizing.ok || !ethSizing.ok) {
      this.state.statusMessage = btcSizing.reason || ethSizing.reason;
      this.event('GRID_SEED_BLOCKED', this.state.statusMessage);
      return false;
    }
    const guard = this.canUseMargin(btcSizing.margin + ethSizing.margin, account);
    if (!guard.ok) {
      this.state.statusMessage = guard.reason;
      this.event('GRID_SEED_BLOCKED', guard.reason);
      return false;
    }
    const now = this.clock();
    const seedSpot = Object.fromEntries(GRID_ASSETS.map((asset) => [
      asset, {
        price: Number(this.state.market.spot[asset].price),
        sourceAt: Number(this.state.market.spot[asset].sourceAt),
      },
    ]));
    const round = {
      id: this.nextRoundId(),
      openedAt: now,
      startEquity: account.equity,
      seedMarginTotalUsd: marginPerLeg * GRID_ASSETS.length,
      seedMarginPerLegUsd: marginPerLeg,
      seedNotionalPerLegUsd: notionalPerLeg,
      targetNetPct: ROUND_NET_TARGET_PCT,
      targetBasis: ROUND_TARGET_BASIS,
      deployedMarginUsd: 0,
      targetNetUsd: 0,
      seedSpot,
      gridStepPct: GRID_STEP_PCT,
      maxAddsPerLeg: GRID_MAX_ADDS_PER_LEG,
      gridAdds: { BTC: 0, ETH: 0 },
      seedFilledNotional: { BTC: 0, ETH: 0 },
      targetClosedMarginUsd: 0,
      targetExcludedNetPnlUsd: 0,
      recoveryMode: null,
      seedComplete: false,
      realizedPnl: 0,
      fees: 0,
      fundingPnl: 0,
      status: 'OPEN',
      exitReason: null,
    };
    this.state.currentRound = round;
    this.event('GRID_ROUND_STARTED',
      `Started ${round.id}: ${(INITIAL_MARGIN_PCT * 100).toFixed(1)}% of closed equity split across two legs ($${marginPerLeg.toFixed(2)} margin each) at ${GRID_LEVERAGE}×; the net target will be ${(ROUND_NET_TARGET_PCT * 100).toFixed(1)}% of actual filled margin.`,
      { roundId: round.id });
    return true;
  }

  positionFor(asset, roundId = this.state.currentRound?.id) {
    return this.state.positions.find((row) => row.roundId === roundId && row.baseAsset === asset) || null;
  }

  beginFiveAddRecovery(round) {
    if (!round || round.recoveryMode || !round.seedComplete) return false;
    const candidates = GRID_ASSETS
      .filter((asset) => Number(round.gridAdds?.[asset] || 0) >= FIVE_ADD_RECOVERY_THRESHOLD)
      .sort((a, b) => Number(round.gridAdds[b] || 0) - Number(round.gridAdds[a] || 0)
        || GRID_ASSETS.indexOf(a) - GRID_ASSETS.indexOf(b));
    if (!candidates.length) return false;

    const heavyAsset = candidates[0];
    const oppositeAsset = heavyAsset === 'BTC' ? 'ETH' : 'BTC';
    round.targetClosedMarginUsd = Number(round.targetClosedMarginUsd || 0);
    round.targetExcludedNetPnlUsd = Number(round.targetExcludedNetPnlUsd || 0);
    round.recoveryMode = {
      triggerAdds: Number(round.gridAdds[heavyAsset]),
      heavyAsset,
      oppositeAsset,
      startedAt: this.clock(),
      oppositeCloseStatus: 'PENDING',
      oppositeNetPnlUsd: null,
      trailArmed: false,
      trailStatus: 'WAITING_FOR_0_20_PERCENT_GAIN',
      trailEntryPrice: null,
      bestFavorablePrice: null,
      trailStopPrice: null,
      trailArmedAt: null,
      trailExitTriggeredAt: null,
      heavyCloseStatus: 'OPEN',
    };
    this.event('FIVE_ADD_RECOVERY_STARTED',
      `${heavyAsset} reached ${round.gridAdds[heavyAsset]} filled adds; closing ${oppositeAsset} and switching ${heavyAsset} to a 0.20% trailing take-profit.`,
      { roundId: round.id, heavyAsset, oppositeAsset, adds: round.gridAdds[heavyAsset] });
    return true;
  }

  async attemptRecoveryLegClose(round, asset, exitReason) {
    const position = this.positionFor(asset, round.id);
    if (!position) return { complete: true, position: null };
    if (!(Number(position.quantity) > EPSILON)) return { complete: true, position };
    const book = await this.freshBook(asset);
    const side = position.direction === 'LONG' ? 'SELL' : 'BUY';
    const fill = sweepBook(side === 'BUY' ? book.asks : book.bids, {
      side,
      quantity: position.quantity,
      decimals: Number(this.instrumentRows[asset].quantity_decimals),
      slippageBps: MAX_SLIPPAGE_BPS,
    });
    if (!(fill.filledQuantity > 0)) {
      return {
        complete: false,
        position,
        reason: `${asset} recovery close is waiting for visible depth inside the 25 bps fill limit.`,
      };
    }
    const fee = feeRate(this.state, this.instrumentRows[asset], 'TAKER', this.clock());
    this.closePosition({ position, book, side, fill, fee }, exitReason);
    this.state.positions = this.state.positions.filter((row) => row.quantity > EPSILON);
    const complete = position.quantity <= EPSILON;
    return { complete, position, fill, reason: complete ? null : `${asset} recovery close partially filled; the remainder stays open.` };
  }

  completeRecoveryLegClose(round, mode, asset, position, { excludeFromTarget = false } = {}) {
    if (mode[asset === mode.oppositeAsset ? 'oppositeCloseStatus' : 'heavyCloseStatus'] === 'CLOSED') {
      return;
    }
    const leverage = Number(position?.leverage) > 0 ? Number(position.leverage) : GRID_LEVERAGE;
    round.targetClosedMarginUsd = Number(round.targetClosedMarginUsd || 0)
      + Number(position?.entryNotional || 0) / leverage;
    this.state.positions = this.state.positions.filter((row) => row.quantity > EPSILON);
    if (excludeFromTarget) {
      const excludedNet = Number(position?.realizedPnl || 0)
        - Number(position?.entryFee || 0)
        - Number(position?.exitFees || 0)
        + Number(position?.fundingPnl || 0);
      round.targetExcludedNetPnlUsd = Number(round.targetExcludedNetPnlUsd || 0) + excludedNet;
      mode.oppositeNetPnlUsd = excludedNet;
      mode.oppositeCloseStatus = 'CLOSED';
      mode.oppositeClosedAt = this.clock();
      this.updateRoundTargetFromFilledMargin(round, { emit: true });
      this.event('FIVE_ADD_OPPOSITE_LEG_CLOSED',
        `${mode.oppositeAsset} closed after ${mode.heavyAsset} reached ${mode.triggerAdds} adds; its net P&L is excluded from target progress.`,
        { roundId: round.id, heavyAsset: mode.heavyAsset, oppositeAsset: mode.oppositeAsset, excludedNetPnlUsd: excludedNet });
    } else {
      mode.heavyCloseStatus = 'CLOSED';
      mode.heavyClosedAt = this.clock();
    }
  }

  updateFiveAddTrail(round) {
    const mode = round?.recoveryMode;
    if (!mode || mode.trailExitTriggeredAt) return;
    const position = this.positionFor(mode.heavyAsset, round.id);
    const markRow = this.state.market.assets?.[mode.heavyAsset];
    const mark = Number(markRow?.mark);
    if (!position || !(Number(position.quantity) > EPSILON)
      || markRow?.stale || !(mark > 0)) return;

    const directionSign = sign(position.direction);
    if (!mode.trailArmed) {
      const entryPrice = Number(position.entryPrice);
      const activationPrice = entryPrice * (1 + directionSign * RECOVERY_TRAIL_ARM_PCT);
      const activated = directionSign > 0 ? mark >= activationPrice : mark <= activationPrice;
      if (!activated) {
        mode.trailStatus = 'WAITING_FOR_0_20_PERCENT_GAIN';
        return;
      }
      mode.trailArmed = true;
      mode.trailStatus = 'ARMED';
      mode.trailEntryPrice = entryPrice;
      mode.bestFavorablePrice = mark;
      mode.trailArmedAt = this.clock();
      mode.trailStopPrice = mark * (1 - directionSign * RECOVERY_TRAIL_DISTANCE_PCT);
      this.event('FIVE_ADD_TRAIL_ARMED',
        `${mode.heavyAsset} ${position.direction.toLowerCase()} reached +0.20% from its average entry; the take-profit now trails best favorable mark by 0.20%.`,
        { roundId: round.id, asset: mode.heavyAsset, entryPrice, mark, trailStopPrice: mode.trailStopPrice });
      return;
    }

    const previousBest = Number(mode.bestFavorablePrice);
    mode.bestFavorablePrice = directionSign > 0
      ? Math.max(previousBest > 0 ? previousBest : mark, mark)
      : Math.min(previousBest > 0 ? previousBest : mark, mark);
    mode.trailStopPrice = mode.bestFavorablePrice
      * (1 - directionSign * RECOVERY_TRAIL_DISTANCE_PCT);
    const exitHit = directionSign > 0
      ? mark <= mode.trailStopPrice
      : mark >= mode.trailStopPrice;
    if (exitHit) {
      mode.trailExitTriggeredAt = this.clock();
      mode.trailStatus = 'EXIT_PENDING';
      this.event('FIVE_ADD_TRAIL_EXIT_TRIGGERED',
        `${mode.heavyAsset} mark retraced 0.20% from its best favorable price; closing the remaining leg.`,
        { roundId: round.id, asset: mode.heavyAsset, mark, bestFavorablePrice: mode.bestFavorablePrice, trailStopPrice: mode.trailStopPrice });
    }
  }

  async processFiveAddRecovery(round) {
    const mode = round?.recoveryMode;
    if (!mode) return false;
    if (mode.oppositeCloseStatus !== 'CLOSED') {
      mode.oppositeCloseStatus = 'CLOSING';
      const result = await this.attemptRecoveryLegClose(round, mode.oppositeAsset, 'FIVE_ADD_OPPOSITE_CLOSE');
      if (result.complete) {
        if (result.position) {
          this.completeRecoveryLegClose(round, mode, mode.oppositeAsset, result.position, { excludeFromTarget: true });
        } else {
          mode.oppositeCloseStatus = 'CLOSED';
          mode.oppositeClosedAt = this.clock();
        }
      } else {
        mode.oppositeCloseStatus = 'PARTIAL';
        this.state.statusMessage = result.reason;
      }
    }

    this.updateFiveAddTrail(round);
    if (mode.trailExitTriggeredAt && mode.oppositeCloseStatus === 'CLOSED') {
      mode.heavyCloseStatus = 'CLOSING';
      const result = await this.attemptRecoveryLegClose(round, mode.heavyAsset, 'FIVE_ADD_TRAILING_TP');
      if (result.complete) {
        if (result.position) this.completeRecoveryLegClose(round, mode, mode.heavyAsset, result.position);
        if (!this.state.positions.some((row) => row.roundId === round.id)) {
          mode.trailStatus = 'CLOSED';
          return this.finishRound(round, 'FIVE_ADD_TRAILING_TP',
            `${round.id} closed after the ${mode.heavyAsset} 0.20% trailing take-profit.`);
        }
      } else {
        mode.heavyCloseStatus = 'PARTIAL';
        this.state.statusMessage = result.reason;
      }
    }
    if (mode.oppositeCloseStatus !== 'CLOSED') {
      this.state.statusMessage = `${mode.heavyAsset} has 5+ adds; waiting to close ${mode.oppositeAsset} before target exits.`;
    } else if (mode.trailExitTriggeredAt) {
      this.state.statusMessage = `${mode.heavyAsset} trailing take-profit triggered; closing remaining paper position.`;
    } else if (!mode.trailArmed) {
      this.state.statusMessage = `${mode.oppositeAsset} is closed; waiting for ${mode.heavyAsset} to gain 0.20% from average entry before trailing.`;
    } else {
      this.state.statusMessage = `${mode.heavyAsset} trailing take-profit is armed; stop follows the best favorable mark by 0.20%.`;
    }
    return false;
  }

  finishRound(round, exitReason, message) {
    if (this.state.positions.some((row) => row.roundId === round.id)) return false;
    round.closedAt = this.clock();
    round.exitReason = exitReason;
    round.status = 'CLOSED';
    round.netPnl = Number(round.realizedPnl || 0) - Number(round.fees || 0)
      + Number(round.fundingPnl || 0);
    round.targetProgressNetPnlUsd = round.netPnl - Number(round.targetExcludedNetPnlUsd || 0);
    this.state.rounds.unshift({
      ...round,
      seedSpot: { ...round.seedSpot },
      gridAdds: { ...round.gridAdds },
      recoveryMode: round.recoveryMode ? { ...round.recoveryMode } : null,
    });
    if (this.state.rounds.length > 500) this.state.rounds.length = 500;
    this.event(exitReason === 'ROUND_NET_TARGET' ? 'GRID_ROUND_CLOSED' : 'GRID_ROUND_TRAILING_CLOSED',
      message, { roundId: round.id, exitReason, netPnl: round.netPnl });
    this.state.currentRound = null;
    return true;
  }

  updateRoundTargetFromFilledMargin(round, { emit = false } = {}) {
    if (!round) return 0;
    const previousTarget = Number(round.targetNetUsd);
    const previousBasis = round.targetBasis;
    const targetPct = Number(round.targetNetPct) > 0
      ? Number(round.targetNetPct) : ROUND_NET_TARGET_PCT;
    const deployedMarginUsd = this.state.positions
      .filter((position) => position.roundId === round.id
        && Number(position.quantity) > EPSILON)
      .reduce((sum, position) => {
        const entryNotional = Number(position.entryNotional) > 0
          ? Number(position.entryNotional)
          : Number(position.quantity || 0) * Number(position.entryPrice || 0);
        const leverage = Number(position.leverage) > 0
          ? Number(position.leverage) : GRID_LEVERAGE;
        return sum + entryNotional / leverage;
      }, Number(round.targetClosedMarginUsd || 0));
    const targetNetUsd = deployedMarginUsd * targetPct;
    round.targetBasis = ROUND_TARGET_BASIS;
    round.deployedMarginUsd = deployedMarginUsd;
    round.targetNetPct = targetPct;
    round.targetNetUsd = targetNetUsd;
    this.state.risk ||= {};
    this.state.risk.roundNetTargetPct = targetPct;
    this.state.risk.roundNetTargetBasis = ROUND_TARGET_BASIS;
    this.state.risk.roundNetTargetUsd = targetNetUsd;
    if (emit && (previousBasis !== ROUND_TARGET_BASIS
      || !Number.isFinite(previousTarget)
      || Math.abs(previousTarget - targetNetUsd) >= 0.005)) {
      this.event('ROUND_TARGET_SCALED',
        `${round.id} net target is ${usdForMessage(targetNetUsd)} (${(targetPct * 100).toFixed(2)}% of ${usdForMessage(deployedMarginUsd)} actual filled margin).`);
    }
    return targetNetUsd;
  }

  quantityStepNotional(asset) {
    const mark = Number(this.state.market.assets?.[asset]?.mark || 0);
    const decimals = Number(this.instrumentRows[asset]?.quantity_decimals || 0);
    return Math.max(0.01, mark * 10 ** -decimals);
  }

  addEntryFill({ asset, direction, fill, book, fee, reason, gridLevels = [] }) {
    if (!(fill.filledQuantity > 0) || !(fill.filledNotional > 0)) return false;
    const round = this.state.currentRound;
    const instrument = this.instrumentRows[asset];
    const now = this.clock();
    const entryFee = fill.filledNotional * fee.rate;
    const id = `${round.id}-${asset.toLowerCase()}`;
    let position = this.positionFor(asset, round.id);
    if (!position) {
      position = {
        id,
        roundId: round.id,
        instrumentId: Number(instrument.instrument_id),
        symbol: instrument.symbol,
        baseAsset: asset,
        direction,
        quantity: 0,
        initialQuantity: 0,
        entryAt: now,
        entryPrice: fill.averagePrice,
        entryNotional: 0,
        entryFee: 0,
        exitFees: 0,
        realizedPnl: 0,
        fundingPnl: 0,
        mark: this.state.market.assets[asset].mark,
        markAt: this.state.market.assets[asset].markAt,
        leverage: GRID_LEVERAGE,
        fundingQuote: {
          rate: this.state.market.assets[asset].fundingRate || 0,
          nextFundingAt: this.state.market.assets[asset].nextFundingAt || null,
          observedAt: this.state.market.assets[asset].markAt,
        },
        lastFundingAt: 0,
        lastBookAt: book.timestamp,
        estimatedFee: fee.status === 'estimated',
        addCount: 0,
      };
      this.state.positions.push(position);
    }
    const nextQuantity = position.quantity + fill.filledQuantity;
    position.entryPrice = ((position.entryPrice * position.quantity)
      + (fill.averagePrice * fill.filledQuantity)) / nextQuantity;
    position.quantity = nextQuantity;
    position.initialQuantity += fill.filledQuantity;
    position.entryNotional += fill.filledNotional;
    position.entryFee += entryFee;
    position.lastBookAt = book.timestamp;
    position.estimatedFee ||= fee.status === 'estimated';
    if (gridLevels.length) position.addCount += gridLevels.length;

    this.state.account.cash -= entryFee;
    this.state.account.fees += entryFee;
    round.fees += entryFee;
    this.updateRoundTargetFromFilledMargin(round, { emit: true });
    this.state.tradeCounter = Number(this.state.tradeCounter || 0) + 1;
    this.state.trades.unshift({
      id: `trade-${this.state.tradeCounter}`,
      positionId: position.id,
      roundId: round.id,
      timestamp: now,
      symbol: position.symbol,
      asset,
      direction,
      action: gridLevels.length ? 'GRID_ADD' : 'OPEN_FILL',
      gridLevels,
      side: direction === 'LONG' ? 'BUY' : 'SELL',
      quantity: fill.filledQuantity,
      price: fill.averagePrice,
      notional: fill.filledNotional,
      fee: entryFee,
      realizedPnl: 0,
      netPnl: -entryFee,
      orderType: 'IOC_MARKETABLE_LIMIT',
      liquidity: 'TAKER',
      feeStatus: fee.status,
      fillStatus: fill.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
      slippageBpsCap: MAX_SLIPPAGE_BPS,
      sourceSpot: Number(this.state.market.spot[asset].price),
      reason,
    });
    if (this.state.trades.length > 1500) this.state.trades.length = 1500;
    return true;
  }

  async attemptSeedLeg(asset) {
    const round = this.state.currentRound;
    const target = Number(round.seedNotionalPerLegUsd);
    const position = this.positionFor(asset, round.id);
    const filled = Number(position?.entryNotional || 0);
    const remaining = Math.max(0, target - filled);
    if (remaining <= this.quantityStepNotional(asset) + 0.01) {
      round.seedFilledNotional[asset] = target;
      return true;
    }
    const sizing = this.marginFor(remaining, asset);
    if (!sizing.ok) {
      this.state.statusMessage = sizing.reason;
      return false;
    }
    const account = accountSnapshot(this.state, this.clock());
    const guard = this.canUseMargin(sizing.margin, account);
    if (!guard.ok) {
      this.state.statusMessage = guard.reason;
      return false;
    }
    const book = await this.freshBook(asset);
    const direction = asset === 'BTC' ? 'LONG' : 'SHORT';
    const side = direction === 'LONG' ? 'BUY' : 'SELL';
    const fill = sweepBook(side === 'BUY' ? book.asks : book.bids, {
      side,
      notional: remaining,
      decimals: Number(this.instrumentRows[asset].quantity_decimals),
      slippageBps: MAX_SLIPPAGE_BPS,
    });
    if (!(fill.filledQuantity > 0)) {
      this.state.statusMessage = `${asset} seed is waiting for executable visible book depth.`;
      return false;
    }
    const fee = feeRate(this.state, this.instrumentRows[asset], 'TAKER', this.clock());
    this.addEntryFill({
      asset, direction, fill, book, fee,
      reason: `Round seed; $${round.seedMarginPerLegUsd.toFixed(2)} per-leg share of the 2% total margin allocation at 50×.`,
    });
    round.seedFilledNotional[asset] = Math.min(target, filled + fill.filledNotional);
    if (!fill.complete) {
      this.state.statusMessage = `${asset} seed partially filled; unfilled IOC remainder expired.`;
    }
    return fill.complete;
  }

  async ensureSeedPair() {
    const round = this.state.currentRound;
    if (!round) return false;
    for (const asset of GRID_ASSETS) {
      const remaining = Number(round.seedNotionalPerLegUsd)
        - Number(this.positionFor(asset, round.id)?.entryNotional || 0);
      if (remaining > this.quantityStepNotional(asset) + 0.01) {
        await this.attemptSeedLeg(asset);
      } else {
        round.seedFilledNotional[asset] = Number(round.seedNotionalPerLegUsd);
      }
    }
    round.seedComplete = GRID_ASSETS.every((asset) =>
      Number(this.positionFor(asset, round.id)?.entryNotional || 0)
        >= Number(round.seedNotionalPerLegUsd) - this.quantityStepNotional(asset) - 0.01);
    if (round.seedComplete) {
      this.state.statusMessage = 'Seed pair filled: BTC long and ETH short; watching independent spot grid levels.';
    }
    return round.seedComplete;
  }

  async addGridLevels(asset) {
    const round = this.state.currentRound;
    const spot = Number(this.state.market.spot?.[asset]?.price);
    const seed = Number(round.seedSpot?.[asset]?.price);
    const used = Number(round.gridAdds?.[asset] || 0);
    const roundStepPct = Number(round.gridStepPct) > 0
      ? Number(round.gridStepPct) : GRID_STEP_PCT;
    const roundMaxAdds = Number.isInteger(Number(round.maxAddsPerLeg))
      ? Number(round.maxAddsPerLeg) : GRID_MAX_ADDS_PER_LEG;
    const crossed = crossedGridLevels(asset, spot, seed, used, roundMaxAdds, roundStepPct);
    if (crossed <= 0) return 0;

    const currentAccount = accountSnapshot(this.state, this.clock());
    const marginAvailable = Math.max(0,
      currentAccount.equity * MAX_MARGIN_USE_PCT - currentAccount.initialMargin);
    const affordableLevels = Math.floor((marginAvailable + EPSILON) / GRID_UNIT_MARGIN_USD);
    const levelsToAttempt = Math.min(crossed, affordableLevels);
    if (levelsToAttempt <= 0) {
      this.state.statusMessage = `${asset} add blocked by the 80% cross-margin usage guard.`;
      this.event('GRID_ADD_BLOCKED', this.state.statusMessage, { asset });
      return 0;
    }
    const targetNotional = levelsToAttempt * GRID_UNIT_MARGIN_USD * GRID_LEVERAGE;
    const sizing = this.marginFor(targetNotional, asset);
    if (!sizing.ok) {
      this.state.statusMessage = sizing.reason;
      this.event('GRID_ADD_BLOCKED', sizing.reason, { asset });
      return 0;
    }
    const guard = this.canUseMargin(sizing.margin, currentAccount);
    if (!guard.ok) {
      this.state.statusMessage = guard.reason;
      this.event('GRID_ADD_BLOCKED', guard.reason, { asset });
      return 0;
    }

    const book = await this.freshBook(asset);
    const direction = asset === 'BTC' ? 'LONG' : 'SHORT';
    const side = direction === 'LONG' ? 'BUY' : 'SELL';
    const fill = sweepBook(side === 'BUY' ? book.asks : book.bids, {
      side,
      notional: targetNotional,
      decimals: Number(this.instrumentRows[asset].quantity_decimals),
      slippageBps: MAX_SLIPPAGE_BPS,
    });
    if (!(fill.filledQuantity > 0)) {
      this.state.statusMessage = `${asset} grid level crossed, but there was no visible depth inside the 25 bps fill limit.`;
      this.event('GRID_ADD_BLOCKED', this.state.statusMessage, { asset, crossedLevels: levelsToAttempt });
      return 0;
    }
    const levelsFilled = Math.min(levelsToAttempt,
      Math.max(1, Math.ceil(fill.filledNotional / (GRID_UNIT_MARGIN_USD * GRID_LEVERAGE) - 1e-9)));
    const firstLevel = used + 1;
    const gridLevels = Array.from({ length: levelsFilled }, (_, index) => firstLevel + index);
    const fee = feeRate(this.state, this.instrumentRows[asset], 'TAKER', this.clock());
    this.addEntryFill({
      asset, direction, fill, book, fee, gridLevels,
      reason: `${asset} spot moved adverse from round-start through grid level(s) ${gridLevels.join(', ')}.`,
    });
    round.gridAdds[asset] = used + levelsFilled;
    const sizeNote = fill.complete ? 'filled' : 'partially filled; IOC remainder expired';
    this.state.statusMessage = `${asset} added ${levelsFilled} grid level(s), ${sizeNote}, after its round-start spot threshold.`;
    this.event('GRID_ADD_FILLED', this.state.statusMessage,
      { asset, gridLevels, triggerSpot: spot, seedSpot: seed, fillNotional: fill.filledNotional });
    return levelsFilled;
  }

  roundNetPnl() {
    const round = this.state.currentRound;
    if (!round) return null;
    let net = Number(round.realizedPnl || 0)
      - Number(round.fees || 0) + Number(round.fundingPnl || 0);
    for (const position of this.state.positions.filter((row) => row.roundId === round.id)) {
      const asset = this.state.market.assets[position.baseAsset];
      if (!asset || asset.stale || !(asset.mark > 0)) return null;
      const exitRate = feeRate(this.state,
        this.instrumentRows[position.baseAsset], 'TAKER', this.clock()).rate;
      net += positionGrossPnl(position, asset.mark)
        - Number(position.quantity) * asset.mark * exitRate;
    }
    return net;
  }

  roundTargetProgressNetPnl() {
    const net = this.roundNetPnl();
    if (net == null) return null;
    return net - Number(this.state.currentRound?.targetExcludedNetPnlUsd || 0);
  }

  async planRoundClose() {
    const round = this.state.currentRound;
    const positions = this.state.positions.filter((row) => row.roundId === round?.id);
    if (!positions.length) return { complete: false, reason: 'No filled positions to close.' };
    const plans = [];
    for (const asset of GRID_ASSETS) {
      const position = positions.find((row) => row.baseAsset === asset);
      if (!position) continue;
      const book = await this.freshBook(asset);
      const side = position.direction === 'LONG' ? 'SELL' : 'BUY';
      const fill = sweepBook(side === 'BUY' ? book.asks : book.bids, {
        side,
        quantity: position.quantity,
        decimals: Number(this.instrumentRows[asset].quantity_decimals),
        slippageBps: MAX_SLIPPAGE_BPS,
      });
      if (!fill.complete || fill.filledQuantity + EPSILON < position.quantity) {
        return {
          complete: false,
          reason: `${asset} close is waiting for full visible depth inside the 25 bps fill limit.`,
        };
      }
      const fee = feeRate(this.state, this.instrumentRows[asset], 'TAKER', this.clock());
      const gross = positionGrossPnl(position, fill.averagePrice);
      const exitFee = fill.filledNotional * fee.rate;
      plans.push({ position, book, side, fill, fee, gross, exitFee });
    }
    const projectedNet = plans.reduce((sum, plan) =>
      sum + plan.gross - plan.exitFee,
    Number(round.realizedPnl || 0) - Number(round.fees || 0)
      + Number(round.fundingPnl || 0) - Number(round.targetExcludedNetPnlUsd || 0));
    return { complete: plans.length > 0, plans, projectedNet };
  }

  async closeRoundAtTarget() {
    const round = this.state.currentRound;
    if (!round || !round.seedComplete) return false;
    if (round.recoveryMode && round.recoveryMode.oppositeCloseStatus !== 'CLOSED') return false;
    const targetNetUsd = roundTargetUsd(round);
    const markedNet = this.roundNetPnl();
    round.netPnl = markedNet;
    const targetProgressNet = this.roundTargetProgressNetPnl();
    round.targetProgressNetPnlUsd = targetProgressNet;
    if (targetProgressNet == null || targetProgressNet < targetNetUsd - EPSILON) return false;
    let plan;
    try {
      plan = await this.planRoundClose();
    } catch (error) {
      round.lastDecision = `Target reached on marks; waiting for fresh exit books: ${error.message}`;
      return false;
    }
    if (!plan.complete || plan.projectedNet < targetNetUsd - EPSILON) {
      round.lastDecision = plan.reason
        || `Waiting for a full-depth close projected to keep at least $${targetNetUsd.toFixed(2)} net after all costs.`;
      return false;
    }
    for (const execution of plan.plans) {
      this.closePosition(execution, 'ROUND_NET_TARGET');
    }
    this.state.positions = this.state.positions.filter((row) => row.quantity > EPSILON);
    if (this.state.positions.some((row) => row.roundId === round.id)) {
      round.lastDecision = 'Round close was incomplete; remaining fills stay open and visible.';
      return false;
    }
    return this.finishRound(round, 'ROUND_NET_TARGET',
      `${round.id} closed after full-depth exits; target-eligible net was $${(round.targetProgressNetPnlUsd ?? targetProgressNet).toFixed(2)}; restarting from 2% of closed equity.`);
  }

  closePosition(execution, exitReason = 'ROUND_NET_TARGET') {
    const { position, book, side, fill, fee } = execution;
    const gross = positionGrossPnl(position, fill.averagePrice);
    const exitFee = fill.filledNotional * fee.rate;
    position.quantity = Math.max(0, position.quantity - fill.filledQuantity);
    position.realizedPnl += gross;
    position.exitFees += exitFee;
    position.exitNotional = Number(position.exitNotional || 0) + fill.filledNotional;
    position.lastBookAt = book.timestamp;
    position.lastDecision = exitReason === 'FIVE_ADD_OPPOSITE_CLOSE'
      ? `Closed when the opposite leg reached five filled adds; this leg's net P&L is excluded from target progress.`
      : exitReason === 'FIVE_ADD_TRAILING_TP'
        ? 'Closed by the five-add recovery trailing take-profit.'
        : `Closed by the combined ${usdForMessage(roundTargetUsd(this.state.currentRound))} net round target.`;
    this.state.account.cash += gross - exitFee;
    this.state.account.realizedPnl += gross;
    this.state.account.fees += exitFee;
    const round = this.state.currentRound;
    if (round?.id === position.roundId) {
      round.realizedPnl = Number(round.realizedPnl || 0) + gross;
      round.fees = Number(round.fees || 0) + exitFee;
    }
    this.state.tradeCounter = Number(this.state.tradeCounter || 0) + 1;
    this.state.trades.unshift({
      id: `trade-${this.state.tradeCounter}`,
      positionId: position.id,
      roundId: position.roundId,
      timestamp: this.clock(),
      symbol: position.symbol,
      asset: position.baseAsset,
      direction: position.direction,
      action: 'CLOSE_FILL',
      side,
      quantity: fill.filledQuantity,
      price: fill.averagePrice,
      notional: fill.filledNotional,
      fee: exitFee,
      realizedPnl: gross,
      netPnl: gross - exitFee,
      exitReason,
      orderType: 'REDUCE_ONLY_IOC_MARKETABLE_LIMIT',
      liquidity: 'TAKER',
      feeStatus: fee.status,
      fillStatus: fill.complete ? 'FULL_FILL' : 'PARTIAL_FILL',
      slippageBpsCap: MAX_SLIPPAGE_BPS,
    });
  }

  async restartAfterRoundClose() {
    if (!this.state.paused) {
      this.startRound(accountSnapshot(this.state, this.clock()));
      if (this.state.currentRound) await this.ensureSeedPair();
    } else {
      this.state.statusMessage = 'Round closed; next round waits while entries are paused.';
    }
  }

  async evaluate() {
    if (!this.freshPerpsReady()) {
      this.state.statusMessage = 'Waiting for fresh Polymarket perps marks.';
      return;
    }
    let recoveryProcessedThisTick = false;
    if (this.state.currentRound) {
      const activeRound = this.state.currentRound;
      this.updateRoundTargetFromFilledMargin(activeRound, { emit: true });
      this.beginFiveAddRecovery(activeRound);
      if (activeRound.recoveryMode) {
        await this.processFiveAddRecovery(activeRound);
        recoveryProcessedThisTick = true;
        if (!this.state.currentRound) {
          await this.restartAfterRoundClose();
          return;
        }
      }
      const closed = await this.closeRoundAtTarget();
      if (closed) {
        await this.restartAfterRoundClose();
        return;
      }
    } else if (this.state.positions.length) {
      this.state.statusMessage = 'Unassigned saved positions detected; pausing new paper entries for safety.';
      this.event('ORPHAN_POSITION_GUARD', this.state.statusMessage);
      return;
    }
    if (!this.spotReady()) {
      this.state.statusMessage = 'Waiting for fresh Coinbase spot trades; no fallback to perps marks.';
      return;
    }
    if (!this.state.currentRound) {
      if (this.state.paused) {
        this.state.statusMessage = 'Paper entries are paused.';
        return;
      }
      this.startRound(accountSnapshot(this.state, this.clock()));
      if (this.state.currentRound) await this.ensureSeedPair();
      return;
    }
    const round = this.state.currentRound;
    round.netPnl = this.roundNetPnl();
    round.targetProgressNetPnlUsd = this.roundTargetProgressNetPnl();
    if (this.state.paused) {
      this.state.statusMessage = round.recoveryMode
        ? `${round.recoveryMode.heavyAsset} recovery exit remains active; new grid additions are paused.`
        : `Grid additions paused; the ${usdForMessage(roundTargetUsd(round))} combined net exit remains active.`;
      return;
    }
    if (!round.seedComplete) {
      await this.ensureSeedPair();
      return;
    }
    const added = [];
    for (const asset of GRID_ASSETS) {
      if (round.recoveryMode
        && (asset === round.recoveryMode.oppositeAsset
          || round.recoveryMode.trailArmed
          || round.recoveryMode.trailExitTriggeredAt)) continue;
      if (Number(round.gridAdds[asset] || 0)
        >= (Number.isInteger(Number(round.maxAddsPerLeg))
          ? Number(round.maxAddsPerLeg) : GRID_MAX_ADDS_PER_LEG)) continue;
      const count = await this.addGridLevels(asset);
      if (count) {
        added.push(`${asset} +${count}`);
        this.beginFiveAddRecovery(round);
      }
    }
    if (round.recoveryMode && !recoveryProcessedThisTick
      && round.recoveryMode.oppositeCloseStatus !== 'CLOSED') {
      await this.processFiveAddRecovery(round);
      if (!this.state.currentRound) {
        await this.restartAfterRoundClose();
        return;
      }
    }
    round.netPnl = this.roundNetPnl();
    round.targetProgressNetPnlUsd = this.roundTargetProgressNetPnl();
    const targetNetUsd = roundTargetUsd(round);
    const maxAdds = Number.isInteger(Number(round.maxAddsPerLeg))
      ? Number(round.maxAddsPerLeg) : GRID_MAX_ADDS_PER_LEG;
    if (!added.length) {
      this.state.statusMessage = round.recoveryMode
        ? `${round.recoveryMode.heavyAsset} 5+ add recovery: ${round.recoveryMode.oppositeAsset} close ${round.recoveryMode.oppositeCloseStatus.toLowerCase()} · trailing ${round.recoveryMode.trailStatus.toLowerCase()} · target ${usdForMessage(targetNetUsd)}.`
        : `Round ${round.id}: BTC ${round.gridAdds.BTC}/${maxAdds} adverse adds · ETH ${round.gridAdds.ETH}/${maxAdds} · net target ${usdForMessage(targetNetUsd)} after costs.`;
    } else {
      this.state.statusMessage = `${added.join(' · ')} at 50×; combined round target remains ${usdForMessage(targetNetUsd)} net after costs.`;
    }
  }

  async tick() {
    if (this.busy) return this.buildSnapshot();
    this.busy = true;
    try {
      await this.refreshMetadata();
      await this.refreshMarket();
      await this.evaluate();
      this.state.status = 'running';
      this.state.execution.feeStatus = Object.keys(this.state.execution.feeEstimates || {}).length
        ? 'estimated' : 'live';
      const account = accountSnapshot(this.state, this.clock());
      if (Number.isFinite(account.equity)) {
        this.state.account.peakEquity = Math.max(this.state.account.peakEquity, account.equity);
        const drawdown = this.state.account.peakEquity > 0
          ? (this.state.account.peakEquity - account.equity) / this.state.account.peakEquity : 0;
        this.state.account.maxDrawdown = Math.max(this.state.account.maxDrawdown, drawdown);
        if (this.clock() - this.lastCurveAt >= 30000) {
          this.state.equityCurve.push({
            at: this.clock(),
            equity: account.equity,
            settledEquity: this.state.account.cash,
          });
          if (this.state.equityCurve.length > 10000) this.state.equityCurve.shift();
          this.lastCurveAt = this.clock();
        }
      }
      this.state.execution.lastError = null;
    } catch (error) {
      this.state.status = 'waiting';
      this.state.statusMessage = error.message;
      this.state.execution.lastError = error.message;
      this.state.market.feedStatus ||= 'waiting';
      if (this.clock() - this.lastErrorAt > 60000) {
        this.event('FEED_ERROR', error.message);
        this.lastErrorAt = this.clock();
      }
    } finally {
      this.busy = false;
      this.save();
      this.emit();
    }
    return this.buildSnapshot();
  }

  currentSignal() {
    const spot = this.state.market.spot || {};
    const round = this.state.currentRound;
    const roundStepPct = Number(round?.gridStepPct) > 0
      ? Number(round.gridStepPct) : GRID_STEP_PCT;
    const roundMaxAdds = Number.isInteger(Number(round?.maxAddsPerLeg))
      ? Number(round.maxAddsPerLeg) : GRID_MAX_ADDS_PER_LEG;
    const btcValue = Number(spot.BTC?.price);
    const ethValue = Number(spot.ETH?.price);
    const btcSpot = Number.isFinite(btcValue) && btcValue > 0 ? btcValue : null;
    const ethSpot = Number.isFinite(ethValue) && ethValue > 0 ? ethValue : null;
    const btcSeed = Number(round?.seedSpot?.BTC?.price);
    const ethSeed = Number(round?.seedSpot?.ETH?.price);
    const btcMove = Number.isFinite(btcSeed) && btcSeed > 0 && Number.isFinite(btcSpot)
      ? btcSpot / btcSeed - 1 : null;
    const ethMove = Number.isFinite(ethSeed) && ethSeed > 0 && Number.isFinite(ethSpot)
      ? ethSpot / ethSeed - 1 : null;
    const btcNext = round && Number(round.gridAdds?.BTC) < roundMaxAdds
      ? btcSeed * (1 - roundStepPct * (Number(round.gridAdds?.BTC || 0) + 1)) : null;
    const ethNext = round && Number(round.gridAdds?.ETH) < roundMaxAdds
      ? ethSeed * (1 + roundStepPct * (Number(round.gridAdds?.ETH || 0) + 1)) : null;
    return {
      ready: this.spotReady() && this.freshPerpsReady(),
      directionLabel: 'LONG BTC / SHORT ETH',
      reason: 'Spot-price grid anchored at round start; BTC drops add long, ETH rises add short.',
      spotSource: 'Coinbase spot',
      btcSpot,
      ethSpot,
      btcMoveFromSeed: Number.isFinite(btcMove) ? btcMove : null,
      ethMoveFromSeed: Number.isFinite(ethMove) ? ethMove : null,
      btcNextAddSpot: Number.isFinite(btcNext) ? btcNext : null,
      ethNextAddSpot: Number.isFinite(ethNext) ? ethNext : null,
      roundNetPnl: round ? this.roundNetPnl() : null,
      targetProgressNetPnl: round ? this.roundTargetProgressNetPnl() : null,
      targetNetUsd: round ? roundTargetUsd(round) : null,
      gridStepPct: roundStepPct,
      maxAddsPerLeg: roundMaxAdds,
      recoveryMode: round?.recoveryMode || null,
    };
  }

  estimateCrossLiquidationPrice(asset) {
    const positions = this.state.positions.filter((position) =>
      Number(position.quantity) > EPSILON);
    const assetPositions = positions.filter((position) => position.baseAsset === asset);
    const currentMark = Number(this.state.market.assets?.[asset]?.mark);
    if (!assetPositions.length) {
      return { available: false, reason: 'No open position for this asset.' };
    }
    if (!(currentMark > 0) || this.state.market.assets?.[asset]?.stale) {
      return { available: false, reason: 'Waiting for a fresh mark price.' };
    }
    const netQuantity = assetPositions.reduce((total, position) =>
      total + sign(position.direction) * Number(position.quantity), 0);
    if (Math.abs(netQuantity) <= EPSILON) {
      return { available: false, reason: 'Asset exposure nets to zero.' };
    }
    if (positions.some((position) => {
      const mark = this.state.market.assets?.[position.baseAsset];
      return !mark || mark.stale || !(Number(mark.mark) > 0)
        || !this.instrumentRows[position.baseAsset];
    })) {
      return { available: false, reason: 'Waiting for fresh marks and instrument risk tiers for both open legs.' };
    }

    const now = this.clock();
    const headroomAt = (stressedPrice) => {
      let equity = Number(this.state.account.cash || 0);
      let modeledRequirement = 0;
      let grossNotional = 0;
      for (const position of positions) {
        const instrument = this.instrumentRows[position.baseAsset];
        const mark = position.baseAsset === asset
          ? stressedPrice : Number(this.state.market.assets[position.baseAsset].mark);
        const quantity = Number(position.quantity);
        const notional = quantity * mark;
        const leverage = maxLeverageForNotional(instrument, notional);
        if (!(mark > 0) || !(quantity > 0) || !(leverage > 0)) return null;
        const takerFee = feeRate(this.state, instrument, 'TAKER', now).rate;
        const liquidationFee = Number(instrument.liquidation_fee);
        const liquidationFeeRate = Number.isFinite(liquidationFee) && liquidationFee > 0
          ? liquidationFee : 0;
        equity += positionGrossPnl(position, mark) - notional * takerFee;
        modeledRequirement += notional * (1 / leverage + liquidationFeeRate);
        grossNotional += notional;
      }
      return {
        headroom: equity - modeledRequirement,
        equity,
        modeledRequirement,
        grossNotional,
      };
    };

    const current = headroomAt(currentMark);
    if (!current || !(current.grossNotional > 0)) {
      return { available: false, reason: 'Insufficient data to model cross-margin headroom.' };
    }
    const longExposure = netQuantity > 0;
    const adverseDirection = longExposure ? 'DOWN' : 'UP';
    if (current.headroom <= 0) {
      return {
        available: true,
        asset,
        direction: longExposure ? 'LONG' : 'SHORT',
        currentMark,
        estimatedPrice: currentMark,
        distancePct: 0,
        alreadyAtThreshold: true,
        headroomUsd: current.headroom,
        requirementPct: current.modeledRequirement / current.grossNotional,
        adverseDirection,
      };
    }

    let safePrice;
    let breachPrice;
    if (longExposure) {
      safePrice = currentMark;
      breachPrice = Math.max(1e-8, currentMark * 1e-10);
      const lowest = headroomAt(breachPrice);
      if (!lowest || lowest.headroom > 0) {
        return {
          available: false,
          asset,
          direction: 'LONG',
          currentMark,
          reason: 'No modeled threshold before this asset reaches zero.',
          adverseDirection,
        };
      }
    } else {
      safePrice = currentMark;
      breachPrice = currentMark * 2;
      let upper = headroomAt(breachPrice);
      for (let attempt = 0; upper && upper.headroom > 0 && attempt < 40; attempt += 1) {
        breachPrice *= 2;
        upper = headroomAt(breachPrice);
      }
      if (!upper || upper.headroom > 0) {
        return {
          available: false,
          asset,
          direction: 'SHORT',
          currentMark,
          reason: 'No modeled threshold in the supported stress-price range.',
          adverseDirection,
        };
      }
    }

    for (let iteration = 0; iteration < 80; iteration += 1) {
      const midpoint = (safePrice + breachPrice) / 2;
      const point = headroomAt(midpoint);
      if (!point) return { available: false, reason: 'Could not solve the cross-margin estimate.' };
      if (longExposure) {
        if (point.headroom > 0) safePrice = midpoint;
        else breachPrice = midpoint;
      } else if (point.headroom > 0) {
        safePrice = midpoint;
      } else {
        breachPrice = midpoint;
      }
    }
    const estimatedPrice = (safePrice + breachPrice) / 2;
    const atEstimate = headroomAt(estimatedPrice);
    const decimals = Number(this.instrumentRows[asset]?.price_decimals);
    return {
      available: true,
      asset,
      direction: longExposure ? 'LONG' : 'SHORT',
      currentMark,
      estimatedPrice: Number.isInteger(decimals)
        ? Number(estimatedPrice.toFixed(decimals)) : estimatedPrice,
      distancePct: Math.abs(estimatedPrice - currentMark) / currentMark,
      alreadyAtThreshold: false,
      headroomUsd: current.headroom,
      requirementPct: atEstimate && atEstimate.grossNotional > 0
        ? atEstimate.modeledRequirement / atEstimate.grossNotional : null,
      adverseDirection,
    };
  }

  buildSnapshot() {
    const now = this.clock();
    const account = accountSnapshot(this.state, now);
    const round = this.state.currentRound;
    const signal = this.currentSignal();
    const activeGridStepPct = Number(round?.gridStepPct) > 0
      ? Number(round.gridStepPct) : GRID_STEP_PCT;
    const activeMaxAdds = Number.isInteger(Number(round?.maxAddsPerLeg))
      ? Number(round.maxAddsPerLeg) : GRID_MAX_ADDS_PER_LEG;
    const targetNetUsd = round
      ? roundTargetUsd(round)
      : Math.max(0, Number(account.equity) || 0)
        * INITIAL_MARGIN_PCT * ROUND_NET_TARGET_PCT;
    const currentRound = round ? {
      ...round,
      netPnl: this.roundNetPnl(),
      targetProgressNetPnlUsd: this.roundTargetProgressNetPnl(),
      seedSpot: { ...round.seedSpot },
      gridAdds: { ...round.gridAdds },
      recoveryMode: round.recoveryMode ? { ...round.recoveryMode } : null,
    } : null;
    const maximumGrossNotionalUsd = round
      ? 2 * (Number(round.seedNotionalPerLegUsd || 0)
        + activeMaxAdds * GRID_UNIT_MARGIN_USD * GRID_LEVERAGE)
      : null;
    return JSON.parse(JSON.stringify({
      mode: 'PAPER_ONLY',
      liveOrderSubmission: false,
      strategy: {
        id: 'anyclaw-btc-eth-spot-grid-v1',
        name: 'BTC long / ETH short spot grid',
        marginMode: 'CROSS',
        assets: GRID_ASSETS,
        timeframe: 'Live Coinbase spot-price levels from each round start',
        entryRule: 'Start LONG BTC and SHORT ETH together; allocate 2% of closed equity total, split equally across both legs, at 50×.',
        addRule: round
          ? `Current round: BTC down ${(activeGridStepPct * 100).toFixed(2)}% adds $100 margin to BTC long; ETH up ${(activeGridStepPct * 100).toFixed(2)}% adds $100 margin to ETH short, up to ${activeMaxAdds} additions per leg. Next round: 0.20% steps, up to 20 adds per leg.`
          : 'BTC down 0.20% from round-start spot adds $100 margin to BTC long; ETH up 0.20% adds $100 margin to ETH short. Each leg has up to 20 additions.',
        exitRule: `At ${FIVE_ADD_RECOVERY_THRESHOLD} adds on either leg, close the opposite leg and exclude its net P&L from target progress. Keep the ${((ROUND_NET_TARGET_PCT * 100).toFixed(1))}% target on total filled margin (${usdForMessage(targetNetUsd)}); the remaining leg's trailing TP arms at +${(RECOVERY_TRAIL_ARM_PCT * 100).toFixed(2)}% from average entry and exits on a ${(RECOVERY_TRAIL_DISTANCE_PCT * 100).toFixed(2)}% pullback from its best favorable mark. This trail may close before the target; otherwise the full-depth net target remains active. Restart using ${(INITIAL_MARGIN_PCT * 100).toFixed(1)}% of newly closed equity.`,
        sizingRule: 'Seed: 2% of closed equity total split equally across legs. Adds: $100 margin per triggered leg per grid level × 50×, subject to tiers and the 80% initial-margin-use guard.',
        leverageRule: 'Target 50× per leg; use the published per-instrument notional tier and block an order if 50× is unavailable.',
        executionRule: 'Paper IOC marketable-limit sweeps of visible Polymarket Perps depth with a 25 bps cap; taker fees, funding, and partial fills are recorded.',
        spotPriceSource: 'Coinbase BTC-USD and ETH-USD spot last trades with source timestamps; stale spot data blocks new entries/adds.',
        initialMarginPct: INITIAL_MARGIN_PCT,
        initialMarginPerLegUsd: round?.seedMarginPerLegUsd ?? null,
        gridUnitMarginUsd: GRID_UNIT_MARGIN_USD,
        gridLeverage: GRID_LEVERAGE,
        gridStepPct: activeGridStepPct,
        maxAddsPerLeg: activeMaxAdds,
        fiveAddRecoveryThreshold: FIVE_ADD_RECOVERY_THRESHOLD,
        recoveryTrailArmPct: RECOVERY_TRAIL_ARM_PCT,
        recoveryTrailDistancePct: RECOVERY_TRAIL_DISTANCE_PCT,
        nextRoundGridStepPct: GRID_STEP_PCT,
        nextRoundMaxAddsPerLeg: GRID_MAX_ADDS_PER_LEG,
        roundNetTargetPct: round
          ? (Number(round.targetNetPct) > 0 ? Number(round.targetNetPct) : null)
          : ROUND_NET_TARGET_PCT,
        nextRoundNetTargetPct: ROUND_NET_TARGET_PCT,
        roundNetTargetUsd: targetNetUsd,
        targetBasis: '4% of total filled margin including the closed opposite leg; that leg’s net P&L is excluded from target progress.',
        deployedMarginUsd: round ? Number(round.deployedMarginUsd) || 0 : null,
        maximumGrossNotionalUsd: maximumGrossNotionalUsd,
        noLiveOrders: true,
      },
      status: this.state.status,
      statusMessage: this.state.statusMessage,
      paused: this.state.paused,
      updatedAt: this.state.updatedAt,
      market: this.state.market,
      currentSignal: signal,
      account,
      risk: {
        marginMode: 'CROSS',
        initialMarginUseCapPct: MAX_MARGIN_USE_PCT,
        marginUsePct: account.equity > 0 ? account.initialMargin / account.equity : null,
        maxAddsPerLeg: activeMaxAdds,
        currentGrossLeverage: account.grossLeverage,
        estimatedMaximumGrossNotionalUsd: maximumGrossNotionalUsd,
        grossLeverageAtFullGrid: account.equity > 0 && maximumGrossNotionalUsd != null
          ? maximumGrossNotionalUsd / account.equity : null,
        liquidationEstimates: {
          BTC: this.estimateCrossLiquidationPrice('BTC'),
          ETH: this.estimateCrossLiquidationPrice('ETH'),
        },
        liquidationModel: {
          status: 'MODEL_ONLY',
          maintenanceProxy: '1 / published maximum leverage for the current notional tier',
          liquidationFee: 'Published instrument liquidation-fee rate, when available',
          scenario: 'One asset moves adversely; the other open leg stays at its current mark.',
          caveat: 'The public feed does not publish venue maintenance-margin rules. These are indicative estimates, not venue liquidation prices or guarantees.',
        },
      },
      execution: this.state.execution,
      positions: this.state.positions,
      trades: this.state.trades.slice(0, 100),
      rounds: this.state.rounds.slice(0, 100),
      events: this.state.events.slice(0, 100),
      equityCurve: this.state.equityCurve,
      currentRound,
      historyReset: this.state.historyReset,
      persistence: this.state.persistence,
    }));
  }
}

module.exports = {
  GRID_ASSETS,
  GRID_STEP_PCT,
  GRID_UNIT_MARGIN_USD,
  GRID_LEVERAGE,
  GRID_MAX_ADDS_PER_LEG,
  ROUND_NET_TARGET_PCT,
  LEGACY_ROUND_NET_TARGET_USD,
  MAX_MARGIN_USE_PCT,
  SPOT_MAX_AGE_MS,
  crossedGridLevels,
  adverseMovePct,
  roundTargetUsd,
  BtcEthGridBot,
};
