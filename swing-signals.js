'use strict';

const TIMEFRAMES = Object.freeze({
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
});

const SWING_CONFIRM_BARS = 2;
const ATR_PERIOD = 14;

function normalizeClosedCandles(rawCandles, timeframe, now = Date.now()) {
  const intervalMs = TIMEFRAMES[timeframe];
  if (!intervalMs || !Array.isArray(rawCandles)) return [];
  const byStart = new Map();
  for (const raw of rawCandles) {
    const candle = {
      start: Number(raw?.t),
      end: Number(raw?.T),
      open: Number(raw?.o),
      high: Number(raw?.h),
      low: Number(raw?.l),
      close: Number(raw?.c),
    };
    if (!Number.isFinite(candle.start) || !Number.isFinite(candle.end)
      || candle.end > now || candle.open <= 0 || candle.high <= 0
      || candle.low <= 0 || candle.close <= 0
      || candle.high < candle.low
      || candle.close < candle.low || candle.close > candle.high) continue;
    byStart.set(candle.start, candle);
  }
  const rows = [...byStart.values()].sort((a, b) => a.start - b.start);
  if (rows.length < 2) return rows;

  let segmentStart = 0;
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index].start - rows[index - 1].start !== intervalMs) segmentStart = index;
  }
  return rows.slice(segmentStart);
}

function calculateAtr(rows, period = ATR_PERIOD) {
  if (!Array.isArray(rows) || rows.length < period + 1) return null;
  const sample = rows.slice(-(period + 1));
  const ranges = [];
  for (let index = 1; index < sample.length; index += 1) {
    const candle = sample[index];
    const previousClose = sample[index - 1].close;
    ranges.push(Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previousClose),
      Math.abs(candle.low - previousClose),
    ));
  }
  const value = ranges.reduce((sum, range) => sum + range, 0) / period;
  return value > 0 ? value : null;
}

function confirmedSwings(rows, confirmBars = SWING_CONFIRM_BARS) {
  const highs = [];
  const lows = [];
  if (!Array.isArray(rows) || rows.length < confirmBars * 2 + 1) return { highs, lows };

  for (let index = confirmBars; index < rows.length - confirmBars; index += 1) {
    const candle = rows[index];
    const neighbors = [
      ...rows.slice(index - confirmBars, index),
      ...rows.slice(index + 1, index + confirmBars + 1),
    ];
    if (neighbors.every((row) => candle.high > row.high)) {
      highs.push({ index, at: candle.end, price: candle.high });
    }
    if (neighbors.every((row) => candle.low < row.low)) {
      lows.push({ index, at: candle.end, price: candle.low });
    }
  }
  return { highs, lows };
}

function classifyStructure(swings) {
  if (swings.highs.length < 2 || swings.lows.length < 2) return 'NEUTRAL';
  const [previousHigh, latestHigh] = swings.highs.slice(-2);
  const [previousLow, latestLow] = swings.lows.slice(-2);
  if (latestHigh.price > previousHigh.price && latestLow.price > previousLow.price) return 'UP';
  if (latestHigh.price < previousHigh.price && latestLow.price < previousLow.price) return 'DOWN';
  return 'NEUTRAL';
}

function calculateTrendSignal(entryRaw, trendRaw, now = Date.now(), {
  entryTimeframe = '5m',
  trendTimeframe = '15m',
} = {}) {
  const entryCandles = normalizeClosedCandles(entryRaw, entryTimeframe, now);
  const trendCandles = normalizeClosedCandles(trendRaw, trendTimeframe, now);
  const entrySwings = confirmedSwings(entryCandles);
  const trendSwings = confirmedSwings(trendCandles);
  const entryAtr = calculateAtr(entryCandles);
  const lastEntry = entryCandles.at(-1) || null;
  const trend = classifyStructure(trendSwings);
  const requiredEntry = ATR_PERIOD + 1;
  const hasRange = entrySwings.highs.length > 0 && entrySwings.lows.length > 0;
  const hasTrendStructure = trendSwings.highs.length >= 2 && trendSwings.lows.length >= 2;
  const ready = entryCandles.length >= requiredEntry && Boolean(entryAtr)
    && hasRange && hasTrendStructure;
  const resistance = entrySwings.highs.at(-1) || null;
  const support = entrySwings.lows.at(-1) || null;
  const entryCandle = lastEntry ? {
    timeframe: entryTimeframe,
    close: lastEntry.close,
    high: lastEntry.high,
    low: lastEntry.low,
    atr: entryAtr,
    atrPercent: entryAtr ? entryAtr / lastEntry.close : null,
    swingHigh: resistance,
    swingLow: support,
    swingConfirmBars: SWING_CONFIRM_BARS,
  } : null;
  const legacyFiveMinute = entryTimeframe === '5m' ? entryCandle : undefined;

  if (!ready) {
    return {
      ready: false,
      status: 'WARMING_UP',
      direction: null,
      trend,
      reason: `Waiting for ${entryTimeframe} ATR and confirmed swing levels (${entrySwings.highs.length} highs, ${entrySwings.lows.length} lows); ${trendTimeframe} structure has ${trendSwings.highs.length} highs and ${trendSwings.lows.length} lows.`,
      entryTimeframe,
      trendTimeframe,
      entryCandle,
      fiveMinute: legacyFiveMinute,
      entryCandleCount: entryCandles.length,
      trendCandleCount: trendCandles.length,
    };
  }

  const longRejection = lastEntry.low < support.price && lastEntry.close > support.price;
  const shortRejection = lastEntry.high > resistance.price && lastEntry.close < resistance.price;
  let direction = null;
  let status;
  let reason;

  if (trend === 'UP' && longRejection) {
    direction = 'LONG';
    status = 'LONG_REJECTION';
    reason = `${trendTimeframe} structure is higher-high/higher-low; closed ${entryTimeframe} candle swept support and closed back above it.`;
  } else if (trend === 'DOWN' && shortRejection) {
    direction = 'SHORT';
    status = 'SHORT_REJECTION';
    reason = `${trendTimeframe} structure is lower-high/lower-low; closed ${entryTimeframe} candle swept resistance and closed back below it.`;
  } else if (trend === 'UP') {
    status = 'UPTREND_WAITING';
    reason = `${trendTimeframe} structure is up; waiting for a closed ${entryTimeframe} rejection at the latest swing low.`;
  } else if (trend === 'DOWN') {
    status = 'DOWNTREND_WAITING';
    reason = `${trendTimeframe} structure is down; waiting for a closed ${entryTimeframe} rejection at the latest swing high.`;
  } else {
    status = 'NO_TREND';
    reason = `${trendTimeframe} swing structure is mixed; waiting for higher highs/higher lows or lower highs/lower lows.`;
  }

  const lastTwoHighs = trendSwings.highs.slice(-2);
  const lastTwoLows = trendSwings.lows.slice(-2);
  entryCandle.rejectionWickLow = lastEntry.low;
  entryCandle.rejectionWickHigh = lastEntry.high;
  return {
    ready: true,
    status,
    direction,
    trend,
    reason,
    signalAt: lastEntry.end,
    longRejection,
    shortRejection,
    entryTimeframe,
    trendTimeframe,
    entryCandle,
    fiveMinute: legacyFiveMinute,
    entryCandleCount: entryCandles.length,
    trendCandleCount: trendCandles.length,
    fifteenMinute: {
      trend,
      swingHighs: lastTwoHighs.map((pivot) => pivot.price),
      swingLows: lastTwoLows.map((pivot) => pivot.price),
      swingHigh: trendSwings.highs.at(-1) || null,
      swingLow: trendSwings.lows.at(-1) || null,
      swingConfirmBars: SWING_CONFIRM_BARS,
      candleEnd: trendCandles.at(-1).end,
    },
  };
}

module.exports = {
  TIMEFRAMES,
  SWING_CONFIRM_BARS,
  ATR_PERIOD,
  normalizeClosedCandles,
  calculateAtr,
  confirmedSwings,
  classifyStructure,
  calculateTrendSignal,
};
