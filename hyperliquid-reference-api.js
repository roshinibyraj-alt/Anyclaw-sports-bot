'use strict';

const DEFAULT_URL = 'https://api.hyperliquid.xyz/info';
const CANDLE_INTERVAL_MS = 5 * 60 * 1000;
const CANDLE_INTERVALS = Object.freeze({
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
});

class HyperliquidReferenceApi {
  constructor({ url = DEFAULT_URL, fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
    this.url = url;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async post(body) {
    const response = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let result;
    try {
      result = text ? JSON.parse(text) : null;
    } catch {
      throw new Error(`Reference feed returned invalid JSON (HTTP ${response.status})`);
    }
    if (!response.ok) {
      throw new Error(`Reference feed request failed (HTTP ${response.status})`);
    }
    return result;
  }

  marketSnapshot() {
    return this.post({ type: 'metaAndAssetCtxs' });
  }

  candles(coin, interval = '5m', now = Date.now(), count = null) {
    const intervalMs = CANDLE_INTERVALS[interval];
    if (!intervalMs) throw new Error(`Unsupported Hyperliquid candle interval: ${interval}`);
    const candleCount = Number.isInteger(count) && count > 0
      ? count : interval === '15m' ? 55 : 30;
    return this.post({
      type: 'candleSnapshot',
      req: {
        coin: String(coin),
        interval,
        startTime: now - intervalMs * candleCount,
        endTime: now,
      },
    });
  }
}

function normalizeReferenceSnapshot(payload, now = Date.now()) {
  if (!Array.isArray(payload) || !payload[0]?.universe || !Array.isArray(payload[1])) {
    throw new Error('Reference feed returned an invalid market snapshot');
  }
  const assets = new Map();
  payload[0].universe.forEach((asset, index) => {
    const context = payload[1][index] || {};
    const coin = String(asset?.name || '').trim();
    const symbol = coin.toUpperCase();
    const mark = Number(context.markPx);
    const previous = Number(context.prevDayPx);
    if (!symbol || !(mark > 0) || !(previous > 0)
      || !Number.isFinite(mark) || !Number.isFinite(previous)) return;
    assets.set(symbol, {
      symbol,
      coin,
      mark,
      previousDayMark: previous,
      changePercent: (mark / previous - 1) * 100,
      observedAt: now,
    });
  });
  if (!assets.size) throw new Error('Reference feed has no valid mark and previous-day prices');
  return assets;
}

function calculateAtr(candles, now = Date.now(), period = 14) {
  if (!Array.isArray(candles) || !Number.isInteger(period) || period < 1) {
    throw new Error('Invalid candle history or ATR period');
  }
  const closed = candles.map((candle) => ({
    start: Number(candle.t),
    end: Number(candle.T),
    high: Number(candle.h),
    low: Number(candle.l),
    close: Number(candle.c),
  })).filter((candle) => Number.isFinite(candle.start) && Number.isFinite(candle.end)
    && candle.end <= now && candle.high > 0 && candle.low > 0 && candle.close > 0
    && candle.high >= candle.low && candle.close >= candle.low && candle.close <= candle.high)
    .sort((a, b) => a.start - b.start)
    .filter((candle, index, rows) => index === 0 || candle.start !== rows[index - 1].start);

  const needed = period + 1;
  const rows = closed.slice(-needed);
  if (rows.length < needed) throw new Error(`Need ${needed} closed 5-minute candles for ATR(${period})`);

  const ranges = [];
  for (let index = 1; index < rows.length; index += 1) {
    const candle = rows[index];
    const previousClose = rows[index - 1].close;
    ranges.push(Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previousClose),
      Math.abs(candle.low - previousClose),
    ));
  }
  const atr = ranges.reduce((sum, value) => sum + value, 0) / period;
  const referenceClose = rows.at(-1).close;
  if (!(atr > 0) || !(referenceClose > 0)) throw new Error('ATR is not positive');
  return {
    period,
    timeframe: '5m',
    value: atr,
    referenceClose,
    percent: atr / referenceClose,
    candleEnd: rows.at(-1).end,
    closedCandleCount: rows.length,
  };
}

module.exports = {
  HyperliquidReferenceApi,
  DEFAULT_URL,
  CANDLE_INTERVAL_MS,
  CANDLE_INTERVALS,
  normalizeReferenceSnapshot,
  calculateAtr,
};
