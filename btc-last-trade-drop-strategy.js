'use strict';

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-last-trade-60-drop-10-paper-v1',
  name: 'BTC 5-minute last-trade drop · 100 shares',
  mode: 'PAPER ONLY',
  startingCapital: 5000,
  sharesPerTrigger: 100,
  windowMs: 5 * 60_000,
  waitAfterStartMs: 30_000,
  monitorIntervalMs: 1000,
  peakPrice: 0.60,
  dropFromPreviousSample: 0.10,
  minimumEntryLastTrade: 0.35,
  lastTradeMaxAgeMs: 2500,
  sampleGapMaxMs: 1500,
  sampleGapMinMs: 750,
  quoteMaxAgeMs: 2500,
  bookRefreshMs: 5000,
  resolutionPollMs: 5000,
  equitySampleMs: 30_000,
  takerFeeRateFallback: 0.05,
});

const EPSILON = 1e-8;

function isQualifyingDrop(previousPrice, currentPrice) {
  const previous = Number(previousPrice);
  const current = Number(currentPrice);
  const change = current - previous;
  return Number.isFinite(previous)
    && Number.isFinite(current)
    && previous >= STRATEGY.peakPrice - EPSILON
    && change <= -STRATEGY.dropFromPreviousSample + EPSILON
    && current >= STRATEGY.minimumEntryLastTrade - EPSILON;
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

module.exports = { STRATEGY, EPSILON, isQualifyingDrop, feeScheduleFor, takerFeePerShare };
