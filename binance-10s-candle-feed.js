'use strict';

const BinanceSecondCandleFeed = require('./binance-1s-candle-feed');

const TEN_SECONDS_MS = 10_000;
const ATR_LENGTH = 10;

function aggregateClosedCandles(candles) {
  const groups = new Map();
  for (const candle of candles || []) {
    if (Number(candle.endAt) !== Number(candle.startAt) + 1000) continue;
    const startAt = Math.floor(Number(candle.startAt) / TEN_SECONDS_MS) * TEN_SECONDS_MS;
    const rows = groups.get(startAt) || [];
    rows.push(candle);
    groups.set(startAt, rows);
  }
  const complete = [];
  for (const [startAt, rows] of [...groups.entries()].sort(([a], [b]) => a - b)) {
    rows.sort((a, b) => a.startAt - b.startAt);
    if (rows.length !== 10 || rows.some((row, index) =>
      Number(row.startAt) !== startAt + index * 1000
      || Number(row.endAt) !== startAt + (index + 1) * 1000)) continue;
    complete.push({
      startAt,
      endAt: startAt + TEN_SECONDS_MS,
      open: Number(rows[0].open),
      high: Math.max(...rows.map((row) => Number(row.high))),
      low: Math.min(...rows.map((row) => Number(row.low))),
      close: Number(rows.at(-1).close),
      volume: rows.reduce((sum, row) => sum + (Number(row.volume) || 0), 0),
      source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_10S',
      sourceBars: rows.map((row) => ({ ...row })),
      closed: true,
    });
  }
  const contiguous = [];
  for (let index = complete.length - 1; index >= 0; index -= 1) {
    const row = complete[index];
    if (contiguous.length && row.endAt !== contiguous.at(-1).startAt) break;
    contiguous.push(row);
  }
  return contiguous.reverse();
}

function aggregateCurrentCandle(closedCandles, currentCandle) {
  if (!currentCandle || currentCandle.closed) return null;
  const startAt = Math.floor(Number(currentCandle.startAt) / TEN_SECONDS_MS) * TEN_SECONDS_MS;
  const rows = [
    ...(closedCandles || []).filter((row) => row.startAt >= startAt
      && row.endAt <= Number(currentCandle.startAt)),
    currentCandle,
  ].sort((a, b) => a.startAt - b.startAt);
  if (!rows.length || rows.some((row, index) =>
    Number(row.startAt) !== startAt + index * 1000
    || Number(row.endAt) !== Number(row.startAt) + 1000)) return null;
  return {
    startAt,
    endAt: startAt + TEN_SECONDS_MS,
    open: Number(rows[0].open),
    high: Math.max(...rows.map((row) => Number(row.high))),
    low: Math.min(...rows.map((row) => Number(row.low))),
    close: Number(rows.at(-1).close),
    volume: rows.reduce((sum, row) => sum + (Number(row.volume) || 0), 0),
    source: 'BINANCE_BTCUSDT_1S_AGGREGATED_TO_10S',
    sourceBars: rows.map((row) => ({ ...row })),
    closed: false,
  };
}

class BinanceTenSecondCandleFeed {
  constructor(options = {}) {
    this.feed = options.secondFeed || new BinanceSecondCandleFeed(options);
  }

  get candles() {
    return aggregateClosedCandles(this.feed.closedCandles);
  }

  start() {
    return this.feed.start();
  }

  stop() {
    this.feed.stop();
  }

  isFresh(now = this.feed.now?.() ?? Date.now()) {
    const snapshot = this.feed.snapshot();
    return snapshot.status === 'CONNECTED'
      && snapshot.historyStatus === 'READY'
      && Number.isFinite(Number(snapshot.lastMessageAt))
      && now >= Number(snapshot.lastMessageAt)
      && now - Number(snapshot.lastMessageAt) <= BinanceSecondCandleFeed.MAX_MESSAGE_AGE_MS
      && this.candles.length >= ATR_LENGTH;
  }

  snapshot() {
    const oneSecond = this.feed.snapshot();
    const candles = this.candles;
    const now = this.feed.now?.() ?? Date.now();
    const currentCandle = aggregateCurrentCandle(
      oneSecond.closedCandles,
      oneSecond.currentCandle,
    );
    const dataFresh = this.isFresh(now);
    const warm = candles.length >= ATR_LENGTH;
    return {
      status: dataFresh ? 'READY'
        : oneSecond.status === 'CONNECTED' && !warm ? 'WARMING'
          : oneSecond.status === 'CONNECTED' ? 'STALE' : oneSecond.status,
      source: 'Binance BTCUSDT one-second klines aggregated into contiguous UTC 10-second candles',
      product: 'BTCUSDT',
      granularitySeconds: 10,
      candleCount: candles.length,
      latestClosedCandle: candles.at(-1) || null,
      candles: candles.slice(-120),
      currentCandle,
      currentPrice: Number.isFinite(Number(oneSecond.price)) ? Number(oneSecond.price) : null,
      updatedAt: oneSecond.lastMessageAt,
      messageAgeMs: oneSecond.messageAgeMs,
      historyStatus: oneSecond.historyStatus,
      streamStatus: oneSecond.status,
      reconnectCount: oneSecond.reconnectCount,
      dataFresh,
      error: dataFresh ? null : oneSecond.error
        || (!warm ? `Waiting for ${ATR_LENGTH} complete 10-second BTC candles.` : 'Waiting for fresh Binance candles.'),
    };
  }
}

BinanceTenSecondCandleFeed.TEN_SECONDS_MS = TEN_SECONDS_MS;
BinanceTenSecondCandleFeed.ATR_LENGTH = ATR_LENGTH;
BinanceTenSecondCandleFeed.aggregateClosedCandles = aggregateClosedCandles;
BinanceTenSecondCandleFeed.aggregateCurrentCandle = aggregateCurrentCandle;

module.exports = BinanceTenSecondCandleFeed;
