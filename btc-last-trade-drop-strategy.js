'use strict';

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-tick-time-size-dynamic-drop-paper-v3',
  name: 'BTC 5-minute time-sized last-trade drop',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  sharesPerTrigger: 100,
  boostedSharesPerTrigger: 300,
  boostedSharesStartMs: 60_000,
  boostedSharesEndMs: 120_000,
  windowMs: 5 * 60_000,
  waitAfterStartMs: 30_000,
  eventMaxGapMs: 1000,
  peakPrice: 0.60,
  dropFromPreviousSample: 0.10,
  minimumEntryLastTrade: 0.35,
  dynamicDropStartMs: 120_000,
  dynamicDropStepMs: 20_000,
  dynamicDropStepIncrease: 0.02,
  lastTradeMaxAgeMs: 2500,
  quoteMaxAgeMs: 2500,
  bookRefreshMs: 5000,
  resolutionPollMs: 5000,
  equitySampleMs: 30_000,
  takerFeeRateFallback: 0.05,
});

const EPSILON = 1e-8;

function entryRulesForElapsedMs(elapsedMs) {
  const elapsed = Math.max(0, Number(elapsedMs) || 0);
  const dynamicDropActive = elapsed >= STRATEGY.dynamicDropStartMs;
  const stepsAfterTwoMinutes = dynamicDropActive
    ? Math.floor((elapsed - STRATEGY.dynamicDropStartMs) / STRATEGY.dynamicDropStepMs)
    : 0;
  const dropFromPreviousSample = dynamicDropActive
    ? (
      Math.round(STRATEGY.dropFromPreviousSample * 100)
      + stepsAfterTwoMinutes * Math.round(STRATEGY.dynamicDropStepIncrease * 100)
    ) / 100
    : STRATEGY.dropFromPreviousSample;

  return {
    sharesPerTrigger: elapsed >= STRATEGY.boostedSharesStartMs
      && elapsed < STRATEGY.boostedSharesEndMs
      ? STRATEGY.boostedSharesPerTrigger
      : STRATEGY.sharesPerTrigger,
    dropFromPreviousSample,
    minimumEntryLastTrade: dynamicDropActive ? null : STRATEGY.minimumEntryLastTrade,
  };
}

function isQualifyingDrop(previousPrice, currentPrice, rules = {}) {
  const previous = Number(previousPrice);
  const current = Number(currentPrice);
  const change = current - previous;
  const dropThreshold = Number(rules.dropFromPreviousSample ?? STRATEGY.dropFromPreviousSample);
  const minimumEntryLastTrade = Object.prototype.hasOwnProperty.call(rules, 'minimumEntryLastTrade')
    ? rules.minimumEntryLastTrade
    : STRATEGY.minimumEntryLastTrade;
  return Number.isFinite(previous)
    && Number.isFinite(current)
    && Number.isFinite(dropThreshold)
    && previous >= STRATEGY.peakPrice - EPSILON
    && change <= -dropThreshold + EPSILON
    && (minimumEntryLastTrade === null
      || current >= Number(minimumEntryLastTrade) - EPSILON);
}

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

module.exports = {
  STRATEGY,
  EPSILON,
  entryRulesForElapsedMs,
  isQualifyingDrop,
  feeScheduleFor,
  takerFeePerShare,
};
