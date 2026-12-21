'use strict';

const BinanceTickFeed = require('./binance-tick-feed');
const { standardNormalCdf } = require('./btc-volatility-edge-strategy');

const MINUTE_MS = 60_000;
const KLINES_URL = 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=60';
const COMPONENT_WEIGHTS = Object.freeze({
  intrabarMomentum: 25,
  probabilityAcceleration: 25,
  volumePressure: 20,
  trendAlignment: 15,
  rsiMomentum: 10,
  breakoutConfirmation: 5,
});

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const finite = Number.isFinite;

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function standardDeviation(values) {
  if (values.length < 2) return 0;
  const average = mean(values);
  return Math.sqrt(mean(values.map((value) => (value - average) ** 2)));
}

function calculateEma(values, period) {
  if (values.length < period) return null;
  const alpha = 2 / (period + 1);
  let result = mean(values.slice(0, period));
  for (const value of values.slice(period)) result = value * alpha + result * (1 - alpha);
  return result;
}

function calculateRsi(values, period = 14) {
  if (values.length < period + 1) return null;
  const recent = values.slice(-period - 1);
  const changes = recent.slice(1).map((value, index) => value - recent[index]);
  const averageGain = mean(changes.map((change) => Math.max(0, change)));
  const averageLoss = mean(changes.map((change) => Math.max(0, -change)));
  if (averageLoss === 0) return averageGain > 0 ? 100 : 50;
  return 100 - 100 / (1 + averageGain / averageLoss);
}

function averageTrueRange(candles, period = 14) {
  if (candles.length < period + 1) return null;
  const recent = candles.slice(-period - 1);
  const ranges = recent.slice(1).map((candle, index) => Math.max(
    candle.high - candle.low,
    Math.abs(candle.high - recent[index].close),
    Math.abs(candle.low - recent[index].close),
  ));
  return mean(ranges);
}

function pointAtOrBefore(points, targetAt, maxAgeMs = 2_500) {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    if (Number(point.at) <= targetAt) {
      return targetAt - Number(point.at) <= maxAgeMs ? point : null;
    }
  }
  return null;
}

function weightedScore(supports) {
  return Object.entries(COMPONENT_WEIGHTS)
    .reduce((total, [key, weight]) => total + weight * supports[key], 0);
}

function evaluateDirectionalIndicator({
  market,
  feed,
  minuteCandles,
  openingReference,
  now,
  previousProbabilities = [],
}) {
  const blocked = (status, reason, extras = {}) => ({ status, reason, at: now, ...extras });
  const start = Number(market?.start);
  const end = Number(market?.end);
  const remainingSeconds = (end - now) / 1000;
  const durationMinutes = (end - start) / MINUTE_MS;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= now
    || Math.abs(durationMinutes - 15) > 0.001) {
    return blocked('WAITING', 'Waiting for the active BTC 15-minute market.');
  }

  const referencePrice = Number(openingReference?.price);
  if (!(referencePrice > 0)
    || Number(openingReference?.referenceTimestamp) !== start
    || openingReference?.source !== 'POLYMARKET_CHAINLINK_OPEN_REFERENCE') {
    return blocked('WAITING_FOR_REFERENCE', 'Waiting for the exact-window Polymarket Chainlink opening reference.');
  }

  const tickAt = Number(feed?.tickAt);
  const spot = Number(feed?.price);
  const tickAgeMs = Number.isFinite(tickAt) ? Math.max(0, now - tickAt) : null;
  if (feed?.status !== 'CONNECTED' || !(spot > 0) || tickAgeMs == null || tickAgeMs > 3_000) {
    return blocked('WAITING_FOR_BTC', 'Waiting for a fresh Binance BTCUSDT aggregate-trade tick.', {
      spot: spot > 0 ? spot : null,
      tickAgeMs,
      feedStatus: feed?.status || 'WAITING',
    });
  }

  const currentCandle = feed.currentCandle;
  const cachedWindowOpen = feed.windowOpens instanceof Map
    ? feed.windowOpens.get(start)
    : feed.windowOpens?.[String(start)];
  const liveWindowOpen = Number(currentCandle?.start) === start
    && currentCandle?.openSource === 'BINANCE_KLINE'
    ? currentCandle.open
    : null;
  const binanceWindowOpen = Number(cachedWindowOpen?.open ?? liveWindowOpen);
  const windowOpenSource = cachedWindowOpen?.source
    ?? (liveWindowOpen == null ? null : currentCandle?.openSource);
  if (!(binanceWindowOpen > 0) || windowOpenSource !== 'BINANCE_KLINE') {
    return blocked('WAITING_FOR_WINDOW_OPEN', 'Waiting for the matching Binance window-start candle open.', {
      spot,
      tickAgeMs,
      binanceWindowOpen: binanceWindowOpen > 0 ? binanceWindowOpen : null,
      openingReference: referencePrice,
      priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    });
  }

  const closedCandles = (minuteCandles || [])
    .filter((candle) => Number(candle.closeAt) < now
      && Number.isFinite(Number(candle.close))
      && Number(candle.close) > 0)
    .sort((left, right) => Number(left.start) - Number(right.start))
    .slice(-60);
  const currentMinute = feed.currentMinuteCandle;
  if (closedCandles.length < 22 || !currentMinute
    || now - Number(currentMinute.updatedAt) > 5_000) {
    return blocked('WARMUP', 'Waiting for fresh one-minute BTC history for EMA, RSI, and volatility calculations.', {
      spot,
      tickAgeMs,
      historyCandles: closedCandles.length,
      priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    });
  }

  const atr = averageTrueRange(closedCandles, 14);
  const closes = closedCandles.map((candle) => Number(candle.close));
  closes.push(spot);
  const ema9 = calculateEma(closes, 9);
  const ema21 = calculateEma(closes, 21);
  const rsi = calculateRsi(closes, 14);
  const recentCandles = closedCandles.slice(-22);
  const logReturns = recentCandles.slice(1).map((candle, index) => (
    Math.log(Number(candle.close) / Number(recentCandles[index].close))
  )).filter(finite);
  const volatilityPerMinute = Math.max(
    standardDeviation(logReturns) * spot,
    (Number(atr) || 0) * 0.4,
    spot * 0.00003,
  );
  if (!(atr > 0) || !finite(ema9) || !finite(ema21) || !finite(rsi)) {
    return blocked('WARMUP', 'Waiting for stable one-minute volatility and trend indicators.', {
      spot,
      tickAgeMs,
      historyCandles: closedCandles.length,
      priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    });
  }

  const priceHistory = Array.isArray(feed.priceHistory) ? feed.priceHistory : [];
  const probabilityStd = Math.sqrt(
    volatilityPerMinute ** 2 * Math.max(remainingSeconds, 1) / 60
      + Math.max(atr * 0.15, spot * 0.00003) ** 2,
  );
  const upProbability = clamp(
    standardNormalCdf((spot - referencePrice) / probabilityStd),
    0.02,
    0.98,
  );
  const priorProbability = [...previousProbabilities].reverse().find((sample) => (
    now - Number(sample.at) >= 8_000
    && now - Number(sample.at) <= 20_000
    && finite(Number(sample.upProbability))
  ));
  const probabilityDelta = priorProbability
    ? upProbability - Number(priorProbability.upProbability)
    : 0;
  const probabilityAccelerationUp = clamp(0.5 + probabilityDelta / 0.08, 0, 1);

  const momentumSupports = [];
  for (const horizonSeconds of [5, 10, 20]) {
    const previous = pointAtOrBefore(priceHistory, now - horizonSeconds * 1000);
    if (!previous || !(Number(previous.price) > 0)) {
      return blocked('WARMUP', `Waiting for ${horizonSeconds}-second BTC momentum history.`, {
        spot,
        tickAgeMs,
        atrUsd: atr,
        upProbability,
        downProbability: 1 - upProbability,
        priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
      });
    }
    const expectedMove = Math.max(
      volatilityPerMinute * Math.sqrt(horizonSeconds / 60),
      spot * 0.000005,
    );
    const z = (spot - Number(previous.price)) / expectedMove;
    momentumSupports.push(clamp(0.5 + 0.5 * Math.tanh(z), 0, 1));
  }
  const momentumUp = mean(momentumSupports);
  const flow = typeof feed.tradeFlow === 'function' ? feed.tradeFlow(now) : null;
  const volumeUp = finite(Number(flow?.imbalance))
    ? clamp(0.5 + Number(flow.imbalance) / 2, 0, 1)
    : 0.5;
  const trendZ = ((ema9 - ema21) + 0.5 * (spot - ema21)) / atr;
  const trendUp = clamp(0.5 + 0.5 * Math.tanh(trendZ), 0, 1);
  const rsiUp = clamp((rsi - 35) / 30, 0, 1);
  const priorRange = closedCandles.slice(-5);
  const recentHigh = Math.max(...priorRange.map((candle) => Number(candle.high)));
  const recentLow = Math.min(...priorRange.map((candle) => Number(candle.low)));
  const breakoutUp = spot > recentHigh ? 1 : spot < recentLow ? 0 : 0.5;

  const upSupports = {
    intrabarMomentum: momentumUp,
    probabilityAcceleration: probabilityAccelerationUp,
    volumePressure: volumeUp,
    trendAlignment: trendUp,
    rsiMomentum: rsiUp,
    breakoutConfirmation: breakoutUp,
  };
  const downSupports = Object.fromEntries(
    Object.entries(upSupports).map(([key, value]) => [key, 1 - value]),
  );
  const upScore = weightedScore(upSupports);
  const downScore = weightedScore(downSupports);
  const side = upScore >= downScore ? 'UP' : 'DOWN';
  const confidence = side === 'UP' ? upScore : downScore;
  const sideProbability = side === 'UP' ? upProbability : 1 - upProbability;
  const scoreGap = Math.abs(upScore - downScore);
  const reason = `${side} candidate from the higher weighted technical score (${confidence.toFixed(1)} vs ${Math.min(upScore, downScore).toFixed(1)}); modeled side probability ${(sideProbability * 100).toFixed(1)}%.`;
  const componentDetails = Object.fromEntries(
    Object.entries(upSupports).map(([key, value]) => [key, {
      weight: COMPONENT_WEIGHTS[key],
      upSupport: Number(value.toFixed(4)),
      downSupport: Number((1 - value).toFixed(4)),
    }]),
  );
  return {
    status: 'SIGNAL',
    reason,
    at: now,
    side,
    candidateSide: side,
    confidence: Number(confidence.toFixed(2)),
    upScore: Number(upScore.toFixed(2)),
    downScore: Number(downScore.toFixed(2)),
    scoreGap: Number(scoreGap.toFixed(2)),
    upProbability: Number(upProbability.toFixed(6)),
    downProbability: Number((1 - upProbability).toFixed(6)),
    sideProbability: Number(sideProbability.toFixed(6)),
    probabilityDelta: Number(probabilityDelta.toFixed(6)),
    probabilityAccelerationReady: Boolean(priorProbability),
    spot,
    windowOpen: referencePrice,
    binanceWindowOpen,
    openingReference: referencePrice,
    distanceUsd: spot - referencePrice,
    secondsRemaining: Number(remainingSeconds.toFixed(1)),
    tickAgeMs,
    atrUsd: Number(atr.toFixed(4)),
    volatilityPerMinuteUsd: Number(volatilityPerMinute.toFixed(4)),
    ema9,
    ema21,
    rsi: Number(rsi.toFixed(2)),
    volumeImbalance: finite(Number(flow?.imbalance)) ? Number(flow.imbalance) : null,
    breakout: breakoutUp === 1 ? 'UP' : breakoutUp === 0 ? 'DOWN' : 'NONE',
    components: componentDetails,
    historyCandles: closedCandles.length,
    priceSource: 'BINANCE_BTCUSDT_SPOT_PROXY',
    referenceSource: 'POLYMARKET_CHAINLINK_OPEN_REFERENCE',
    warning: 'Documented-rule approximation only; technical confidence is not a measured win probability and Binance spot is not the Chainlink settlement feed.',
  };
}

class ClobBtcDirectionalIndicator {
  constructor({
    now = Date.now,
    fetchImpl = globalThis.fetch,
    feed,
  } = {}) {
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.feed = feed || new BinanceTickFeed({ now, fetchImpl });
    this.minuteCandles = [];
    this.historyStatus = 'WAITING';
    this.historyError = null;
    this.historyUpdatedAt = null;
    this.refreshing = null;
    this.running = false;
    this.historyTimer = null;
  }

  start() {
    if (this.running) return Promise.resolve();
    this.running = true;
    Promise.resolve(this.feed.start()).catch((error) => {
      this.historyError = String(error?.message || error).slice(0, 180);
    });
    void this.refreshMinuteHistory();
    this.historyTimer = setInterval(() => {
      void this.refreshMinuteHistory();
    }, MINUTE_MS);
    this.historyTimer.unref?.();
    return Promise.resolve();
  }

  stop() {
    this.running = false;
    clearInterval(this.historyTimer);
    this.historyTimer = null;
    this.feed.stop?.();
  }

  async refreshMinuteHistory() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      if (typeof this.fetchImpl !== 'function') {
        this.historyStatus = 'ERROR';
        this.historyError = 'Fetch is unavailable for Binance one-minute candle history.';
        return;
      }
      try {
        const response = await this.fetchImpl(KLINES_URL, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8_000),
        });
        if (!response.ok) throw new Error(`Binance one-minute history request failed (${response.status}).`);
        const rows = await response.json();
        const now = this.now();
        this.minuteCandles = rows.map((row) => ({
          start: Number(row[0]),
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
          volume: Number(row[5]) || 0,
          closeAt: Number(row[6]),
        })).filter((candle) => Number.isFinite(candle.start)
          && candle.open > 0 && candle.close > 0 && candle.closeAt < now)
          .slice(-60);
        this.historyUpdatedAt = now;
        this.historyStatus = this.minuteCandles.length >= 22 ? 'READY' : 'WARMING';
        this.historyError = null;
      } catch (error) {
        this.historyError = String(error?.message || error).slice(0, 180);
        this.historyStatus = this.minuteCandles.length >= 22 ? 'STALE' : 'ERROR';
      }
    })();
    try {
      await this.refreshing;
    } finally {
      this.refreshing = null;
    }
  }

  evaluate(market, now = this.now(), previousProbabilities = [], openingReference = null) {
    if (this.historyUpdatedAt == null || now - this.historyUpdatedAt > 120_000) {
      return {
        status: 'WAITING_FOR_HISTORY',
        reason: this.historyError || 'Waiting for fresh Binance one-minute BTC history.',
        at: now,
        historyCandles: this.minuteCandles.length,
      };
    }
    return evaluateDirectionalIndicator({
      market,
      feed: this.feed,
      minuteCandles: this.minuteCandles,
      openingReference,
      now,
      previousProbabilities,
    });
  }

  snapshot() {
    const feed = this.feed.snapshot();
    return {
      source: 'Binance BTCUSDT aggregate trades and one-minute klines',
      priceSource: 'Binance BTCUSDT spot proxy; not Chainlink',
      status: feed.status,
      historyStatus: this.historyStatus,
      historyCandles: this.minuteCandles.length,
      historyUpdatedAt: this.historyUpdatedAt,
      latestPrice: feed.price,
      tickAt: feed.tickAt,
      tickAgeMs: feed.tickAgeMs,
      historyError: this.historyError,
      streamError: feed.error,
      reconnectCount: feed.reconnectCount,
    };
  }
}

module.exports = {
  ClobBtcDirectionalIndicator,
  COMPONENT_WEIGHTS,
  KLINES_URL,
  averageTrueRange,
  calculateEma,
  calculateRsi,
  evaluateDirectionalIndicator,
  weightedScore,
};
