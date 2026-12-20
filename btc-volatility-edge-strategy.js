'use strict';

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-volatility-value-paper-v1',
  name: 'BTC 5-minute volatility-adjusted value',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  maxStakePerWindowUsd: 50,
  maxEntriesPerWindow: 1,
  maxConcurrentExposureUsd: 250,
  windowMs: 5 * 60_000,
  entryStartMs: 30_000,
  entryCutoffMs: 240_000,
  targetTwapMidpointBeforeCloseMs: 30_000,
  volatilityLookbackCandles: 20,
  minimumVolatilityReturns: 15,
  volatilityFloorPerMinute: 0.00025,
  probabilityHaircut: 0.05,
  minimumNetEdge: 0.03,
  maxExecutionSlippagePerShare: 0.02,
  minimumShares: 1,
  spotMaxAgeMs: 5000,
  lastTradeMaxAgeMs: 2500,
  quoteMaxAgeMs: 5000,
  referenceRetryMs: 10_000,
  bookRefreshMs: 5000,
  resolutionPollMs: 5000,
  equitySampleMs: 30_000,
  takerFeeRateFallback: 0.05,
});

const EPSILON = 1e-8;

function feeScheduleFor(market) {
  if (market?.feesEnabled === false) return { rate: 0, exponent: 1, source: 'fees-disabled' };
  const advertisedRate = Number(market?.feeSchedule?.rate ?? market?.takerFeeRate);
  const advertisedExponent = Number(market?.feeSchedule?.exponent ?? 1);
  const validRate = Number.isFinite(advertisedRate) && advertisedRate >= 0;
  const validExponent = Number.isFinite(advertisedExponent) && advertisedExponent >= 0;
  return {
    rate: validRate ? advertisedRate : STRATEGY.takerFeeRateFallback,
    exponent: validExponent ? advertisedExponent : 1,
    source: validRate ? 'market-metadata' : 'crypto-fallback',
  };
}

function takerFeePerShare(price, feeSchedule) {
  const value = Number(price);
  if (!(value > 0 && value < 1)) return 0;
  return feeSchedule.rate * Math.pow(value * (1 - value), feeSchedule.exponent);
}

function estimateVolatilityPerMinute(candles, lookback = STRATEGY.volatilityLookbackCandles) {
  const rows = (Array.isArray(candles) ? candles : [])
    .filter((candle) => candle?.closed !== false
      && Number.isFinite(Number(candle?.close))
      && Number(candle.close) > 0)
    .slice(-Math.max(lookback + 1, 2));
  const returns = [];
  for (let index = 1; index < rows.length; index += 1) {
    const previous = Number(rows[index - 1].close);
    const current = Number(rows[index].close);
    if (previous > 0 && current > 0) returns.push(Math.log(current / previous));
  }
  if (returns.length < STRATEGY.minimumVolatilityReturns) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + ((value - mean) ** 2), 0)
    / Math.max(1, returns.length - 1);
  if (!Number.isFinite(variance) || variance < 0) return null;
  return Math.max(Math.sqrt(variance), STRATEGY.volatilityFloorPerMinute);
}

function standardNormalCdf(value) {
  const z = Number(value);
  if (!Number.isFinite(z)) return null;
  if (z === 0) return 0.5;
  const absolute = Math.abs(z);
  const t = 1 / (1 + 0.2316419 * absolute);
  const density = 0.3989422804014327 * Math.exp(-0.5 * absolute * absolute);
  const tail = density * t * (
    0.319381530
    + t * (-0.356563782
    + t * (1.781477937
    + t * (-1.821255978
    + t * 1.330274429)))
  );
  const result = z > 0 ? 1 - tail : tail;
  return Math.max(0, Math.min(1, result));
}

function estimateSettlementProbability({
  openingReference,
  spotPrice,
  candles,
  windowEnd,
  now,
}) {
  const reference = Number(openingReference);
  const spot = Number(spotPrice);
  const end = Number(windowEnd);
  const at = Number(now);
  if (!(reference > 0) || !(spot > 0) || !Number.isFinite(end) || !Number.isFinite(at)) return null;
  const sigma = estimateVolatilityPerMinute(candles);
  if (!(sigma > 0)) return null;

  // Chainlink resolves from the final 60-second TWAP. Model its midpoint,
  // rather than treating the last spot tick as the settlement print.
  const targetTime = end - STRATEGY.targetTwapMidpointBeforeCloseMs;
  const horizonMinutes = Math.max(0.25, (targetTime - at) / 60_000);
  const standardDeviation = sigma * Math.sqrt(horizonMinutes);
  const zScore = Math.log(spot / reference) / standardDeviation;
  const upProbability = standardNormalCdf(zScore);
  if (!Number.isFinite(upProbability)) return null;
  return {
    upProbability,
    downProbability: 1 - upProbability,
    volatilityPerMinute: sigma,
    horizonMinutes,
    zScore,
    openingReference: reference,
    spotPrice: spot,
  };
}

function assessSideValue(probability, ask, feeSchedule) {
  const rawProbability = Number(probability);
  const price = Number(ask);
  if (!(rawProbability >= 0 && rawProbability <= 1) || !(price > 0 && price < 1)) return null;
  const feePerShare = takerFeePerShare(price, feeSchedule);
  const conservativeProbability = Math.max(0, rawProbability - STRATEGY.probabilityHaircut);
  const netEdge = conservativeProbability - price - feePerShare;
  return {
    rawProbability,
    conservativeProbability,
    ask: price,
    feePerShare,
    netEdge,
    maximumAllInPrice: conservativeProbability - STRATEGY.minimumNetEdge,
    eligible: netEdge >= STRATEGY.minimumNetEdge - EPSILON,
  };
}

function sharesForStake(stakeUsd, ask, feeSchedule = null) {
  const stake = Number(stakeUsd);
  const price = Number(ask);
  if (!(stake > 0) || !(price > 0 && price < 1)) return 0;
  const fee = feeSchedule ? takerFeePerShare(price, feeSchedule) : 0;
  return Math.floor((stake / (price + fee) + EPSILON) * 100) / 100;
}

module.exports = {
  STRATEGY,
  EPSILON,
  feeScheduleFor,
  takerFeePerShare,
  estimateVolatilityPerMinute,
  standardNormalCdf,
  estimateSettlementProbability,
  assessSideValue,
  sharesForStake,
};
