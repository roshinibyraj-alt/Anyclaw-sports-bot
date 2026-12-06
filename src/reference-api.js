'use strict';

const DEFAULT_URL = 'https://api.hyperliquid.xyz/info';

class ReferenceApi {
  constructor({ url = DEFAULT_URL, fetchImpl = globalThis.fetch, timeoutMs = 12000 } = {}) {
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
    if (!response.ok) throw new Error(`Reference feed request failed (HTTP ${response.status})`);
    return result;
  }

  candles(coin, interval = '5m', now = Date.now(), count = 288) {
    const intervalMs = interval === '5m' ? 300000 : interval === '15m' ? 900000 : null;
    if (!intervalMs) throw new Error(`Unsupported candle interval: ${interval}`);
    const safeCount = Math.max(30, Math.min(500, Math.floor(Number(count) || 288)));
    return this.post({
      type: 'candleSnapshot',
      req: {
        coin: String(coin),
        interval,
        startTime: now - intervalMs * safeCount,
        endTime: now,
      },
    });
  }
}

function normalizeClosedCandles(rows, now = Date.now()) {
  if (!Array.isArray(rows)) throw new Error('Reference feed returned invalid candle history');
  const seen = new Set();
  return rows.map((row) => ({
    start: Number(row.t ?? row.start),
    end: Number(row.T ?? row.end),
    open: Number(row.o ?? row.open),
    high: Number(row.h ?? row.high),
    low: Number(row.l ?? row.low),
    close: Number(row.c ?? row.close),
  })).filter((row) => Number.isFinite(row.start) && Number.isFinite(row.end)
    && row.end <= now && row.open > 0 && row.high >= row.low && row.low > 0
    && row.close >= row.low && row.close <= row.high)
    .sort((a, b) => a.start - b.start)
    .filter((row) => {
      if (seen.has(row.start)) return false;
      seen.add(row.start);
      return true;
    });
}

function calculateTrend(candles, now = Date.now()) {
  const rows = normalizeClosedCandles(candles, now);
  if (rows.length < 24) return { ready: false, reason: 'Need 24 closed 5-minute candles.' };
  const last = rows.at(-1);
  const ret5m = last.close / rows.at(-2).close - 1;
  const ret15m = last.close / rows.at(-4).close - 1;
  const ret1h = last.close / rows.at(-13).close - 1;
  const ranges = [];
  for (let index = Math.max(1, rows.length - 15); index < rows.length; index += 1) {
    const current = rows[index];
    const previousClose = rows[index - 1].close;
    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previousClose),
      Math.abs(current.low - previousClose),
    ));
  }
  const atr = ranges.reduce((sum, value) => sum + value, 0) / ranges.length;
  const atrPct = atr / last.close;
  const normalized5m = ret5m / Math.max(atrPct, 1e-9);
  const normalized15m = ret15m / Math.max(atrPct * Math.sqrt(3), 1e-9);
  const normalized1h = ret1h / Math.max(atrPct * Math.sqrt(12), 1e-9);
  // A strong closed 5-minute move triggers; 15-minute momentum softens or
  // strengthens the score, but neither it nor the 1-hour context vetoes entry.
  const score = normalized5m * 0.7 + normalized15m * 0.3;
  const direction = Math.abs(normalized5m) >= 0.5 ? Math.sign(ret5m) : 0;
  return {
    ready: true,
    direction,
    directionLabel: direction > 0 ? 'UP' : direction < 0 ? 'DOWN' : 'NEUTRAL',
    ret5m,
    ret15m,
    ret1h,
    normalized5m,
    normalized15m,
    normalized1h,
    score,
    atr,
    atrPct,
    close: last.close,
    candleEnd: last.end,
    closedCandleCount: rows.length,
  };
}

function estimateBeta(assetCandles, btcCandles, now = Date.now(), lookback = 144) {
  const asset = normalizeClosedCandles(assetCandles, now);
  const btc = normalizeClosedCandles(btcCandles, now);
  const btcByStart = new Map(btc.map((row) => [row.start, row]));
  const pairs = [];
  for (let index = 1; index < asset.length; index += 1) {
    const prior = asset[index - 1];
    const current = asset[index];
    const priorBtc = btcByStart.get(prior.start);
    const currentBtc = btcByStart.get(current.start);
    if (!priorBtc || !currentBtc || prior.close <= 0 || priorBtc.close <= 0) continue;
    pairs.push({
      x: currentBtc.close / priorBtc.close - 1,
      y: current.close / prior.close - 1,
    });
  }
  const sample = pairs.slice(-Math.max(24, lookback));
  if (sample.length < 24) return { ready: false, beta: null, count: sample.length };
  const meanX = sample.reduce((sum, row) => sum + row.x, 0) / sample.length;
  const meanY = sample.reduce((sum, row) => sum + row.y, 0) / sample.length;
  const variance = sample.reduce((sum, row) => sum + (row.x - meanX) ** 2, 0) / sample.length;
  if (!(variance > 1e-12)) return { ready: false, beta: null, count: sample.length };
  const covariance = sample.reduce((sum, row) =>
    sum + (row.x - meanX) * (row.y - meanY), 0) / sample.length;
  const beta = covariance / variance;
  if (!Number.isFinite(beta) || beta <= 0) return { ready: false, beta: null, count: sample.length };
  const residuals = sample.map((row) => row.y - beta * row.x);
  const residualSigma = Math.sqrt(residuals.reduce((sum, value) => sum + value ** 2, 0) / sample.length);
  const oneHourReturns = [];
  for (let index = 12; index < sample.length; index += 1) {
    let assetMove = 1;
    for (let offset = index - 11; offset <= index; offset += 1) {
      assetMove *= 1 + sample[offset].y;
    }
    oneHourReturns.push(assetMove - 1);
  }
  const maxAbs1h = oneHourReturns.length
    ? Math.max(...oneHourReturns.map((value) => Math.abs(value)))
    : 0;
  return {
    ready: true,
    beta: Math.max(0.1, Math.min(3, beta)),
    residualSigma,
    maxAbs1h,
    count: sample.length,
  };
}

module.exports = {
  ReferenceApi,
  DEFAULT_URL,
  normalizeClosedCandles,
  calculateTrend,
  estimateBeta,
};
