'use strict';

const MODEL = Object.freeze({
  timeframeMs: 15 * 60_000,
  atrPeriod: 8,
  rsiPeriod: 7,
  minimumClosedCandles: 9,
  minimumScore: 70,
  minimumDirectionalMoveAtr: 1.5,
});

function finitePositive(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0;
}

function trueRange(candle, previousClose) {
  const high = Number(candle.high);
  const low = Number(candle.low);
  if (!finitePositive(high) || !finitePositive(low) || high < low) return null;
  if (!finitePositive(previousClose)) return high - low;
  return Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose));
}

function averageTrueRange(candles, period = MODEL.atrPeriod) {
  if (!Array.isArray(candles) || candles.length < period + 1) return null;
  const ranges = [];
  for (let index = candles.length - period; index < candles.length; index += 1) {
    const value = trueRange(candles[index], Number(candles[index - 1]?.close));
    if (!Number.isFinite(value)) return null;
    ranges.push(value);
  }
  return ranges.reduce((sum, value) => sum + value, 0) / ranges.length;
}

function exponentialMovingAverage(values, period) {
  if (!Array.isArray(values) || values.length < period || !(period > 0)) return null;
  const alpha = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((sum, value) => sum + Number(value), 0) / period;
  for (const value of values.slice(period)) ema += alpha * (Number(value) - ema);
  return ema;
}

function relativeStrengthIndex(candles, period = MODEL.rsiPeriod) {
  if (!Array.isArray(candles) || candles.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  const start = candles.length - period;
  for (let index = start; index < candles.length; index += 1) {
    const change = Number(candles[index].close) - Number(candles[index - 1].close);
    if (!Number.isFinite(change)) return null;
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  const relativeStrength = gains / losses;
  return 100 - (100 / (1 + relativeStrength));
}

function evaluateExhaustion(candles, context = {}) {
  if (!Array.isArray(candles) || candles.length < MODEL.minimumClosedCandles) {
    return {
      status: 'WARMING_UP',
      requiredCandles: MODEL.minimumClosedCandles,
      availableCandles: Array.isArray(candles) ? candles.length : 0,
      signal: null,
    };
  }

  const latest = candles.at(-1);
  const previous = candles.at(-2);
  const priorTrendAnchor = candles.at(-5);
  const closes = candles.map((candle) => Number(candle.close));
  const atr = averageTrueRange(candles);
  const ema = exponentialMovingAverage(closes.slice(-12), Math.min(8, closes.length));
  const rsi = relativeStrengthIndex(candles);
  const range = Number(latest.high) - Number(latest.low);
  if (!finitePositive(atr) || !finitePositive(latest.close)
    || !finitePositive(previous.close) || !finitePositive(priorTrendAnchor?.close)
    || !(range > 0) || !Number.isFinite(ema) || !Number.isFinite(rsi)) {
    return { status: 'INVALID_CANDLE_DATA', signal: null };
  }

  const directionalMove = Number(latest.close) - Number(priorTrendAnchor.close);
  const moveAtr = Math.abs(directionalMove) / atr;
  const body = Math.abs(Number(latest.close) - Number(latest.open));
  const previousBody = Math.abs(Number(previous.close) - Number(previous.open));
  const upperWick = Number(latest.high) - Math.max(Number(latest.open), Number(latest.close));
  const lowerWick = Math.min(Number(latest.open), Number(latest.close)) - Number(latest.low);
  const closeLocation = (Number(latest.close) - Number(latest.low)) / range;
  const extensionAtr = Math.abs(Number(latest.close) - ema) / atr;

  const longFeatures = {
    directionalFlush: directionalMove < 0 && moveAtr >= MODEL.minimumDirectionalMoveAtr,
    stretchedBelowMean: Number(latest.close) < ema && extensionAtr >= 0.75,
    lowerWickRejection: lowerWick / range >= 0.35,
    reversalClose: Number(latest.close) > Number(previous.close) || closeLocation >= 0.7,
    momentumDeceleration: body <= previousBody * 0.8
      || Number(latest.close) > Number(previous.close),
    oversoldMomentum: rsi <= 38,
    openInterestFlush: Number.isFinite(Number(context.openInterestChangePct))
      && Number(context.openInterestChangePct) <= -0.5,
    crowdedShortFunding: Number.isFinite(Number(context.fundingRate))
      && Number(context.fundingRate) <= -0.0001,
  };
  const shortFeatures = {
    directionalFlush: directionalMove > 0 && moveAtr >= MODEL.minimumDirectionalMoveAtr,
    stretchedAboveMean: Number(latest.close) > ema && extensionAtr >= 0.75,
    upperWickRejection: upperWick / range >= 0.35,
    reversalClose: Number(latest.close) < Number(previous.close) || closeLocation <= 0.3,
    momentumDeceleration: body <= previousBody * 0.8
      || Number(latest.close) < Number(previous.close),
    overboughtMomentum: rsi >= 62,
    openInterestFlush: Number.isFinite(Number(context.openInterestChangePct))
      && Number(context.openInterestChangePct) <= -0.5,
    crowdedLongFunding: Number.isFinite(Number(context.fundingRate))
      && Number(context.fundingRate) >= 0.0001,
  };
  const weights = {
    directionalFlush: 20,
    stretchedBelowMean: 15,
    stretchedAboveMean: 15,
    lowerWickRejection: 15,
    upperWickRejection: 15,
    reversalClose: 15,
    momentumDeceleration: 10,
    oversoldMomentum: 10,
    overboughtMomentum: 10,
    openInterestFlush: 5,
    crowdedShortFunding: 5,
    crowdedLongFunding: 5,
  };
  const score = (features, side) => Object.entries(features).reduce(
    (total, [key, enabled]) => total + (enabled ? (weights[key] || 0) : 0), 0,
  );
  const longScore = score(longFeatures, 'LONG');
  const shortScore = score(shortFeatures, 'SHORT');
  const chosenSide = longScore === shortScore ? null : longScore > shortScore ? 'LONG' : 'SHORT';
  const chosenFeatures = chosenSide === 'LONG' ? longFeatures : shortFeatures;
  const chosenScore = chosenSide === 'LONG' ? longScore : shortScore;
  const hasDirectionalFlush = Boolean(chosenFeatures?.directionalFlush);
  const hasRejectionConfirmation = Boolean(chosenFeatures?.lowerWickRejection
    || chosenFeatures?.upperWickRejection || chosenFeatures?.reversalClose);
  const qualifies = Boolean(chosenSide && hasDirectionalFlush && hasRejectionConfirmation
    && chosenScore >= MODEL.minimumScore);

  return {
    status: qualifies ? 'SIGNAL' : 'NO_SIGNAL',
    signal: qualifies ? chosenSide : null,
    score: chosenScore,
    longScore,
    shortScore,
    moveAtr,
    atr,
    ema,
    rsi,
    closeLocation,
    extensionAtr,
    candleStart: Number(latest.start),
    evaluatedAt: Number(latest.end),
    reason: qualifies
      ? `${chosenSide} exhaustion score ${chosenScore}/100 after a ${moveAtr.toFixed(2)} ATR move and rejection confirmation.`
      : `No exhaustion setup met the ${MODEL.minimumScore}/100 score and reversal-confirmation requirements.`,
    features: { LONG: longFeatures, SHORT: shortFeatures },
  };
}

module.exports = {
  MODEL,
  averageTrueRange,
  evaluateExhaustion,
  exponentialMovingAverage,
  relativeStrengthIndex,
  trueRange,
};
