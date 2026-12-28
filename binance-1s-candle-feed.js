'use strict';

const STREAM_URL = 'wss://data-stream.binance.vision/ws/btcusdt@kline_1s';
const KLINES_URL = 'https://data-api.binance.vision/api/v3/klines';
const SECOND_MS = 1000;
const MAX_MESSAGE_AGE_MS = 5000;
const HISTORY_LIMIT = 1000;
const HISTORY_REFRESH_MS = 60_000;

function normalizeRow(row, source) {
  const startAt = Number(row.startAt ?? row.start ?? row[0]);
  const closeAt = Number(row.closeAt ?? row[6]);
  const endAt = Number(row.endAt ?? (closeAt + 1));
  const open = Number(row.open ?? row[1]);
  const high = Number(row.high ?? row[2]);
  const low = Number(row.low ?? row[3]);
  const close = Number(row.close ?? row[4]);
  const volume = Number(row.volume ?? row[5]) || 0;
  if (![startAt, endAt, open, high, low, close].every(Number.isFinite)
    || endAt !== startAt + SECOND_MS || open <= 0 || high < low || close <= 0
    || high < Math.max(open, close) || low > Math.min(open, close)) return null;
  return { startAt, endAt, open, high, low, close, volume, source };
}

function parseWebSocketKline(kline) {
  return normalizeRow({
    startAt: kline?.t,
    closeAt: kline?.T,
    open: kline?.o,
    high: kline?.h,
    low: kline?.l,
    close: kline?.c,
    volume: kline?.v,
  }, 'BINANCE_BTCUSDT_1S_WEBSOCKET');
}

class BinanceSecondCandleFeed {
  constructor({
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    now = Date.now,
    streamUrl = STREAM_URL,
    historyLimit = HISTORY_LIMIT,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.streamUrl = streamUrl;
    this.historyLimit = historyLimit;
    this.status = 'WAITING';
    this.historyStatus = 'WAITING';
    this.error = null;
    this.price = null;
    this.tickAt = null;
    this.lastMessageAt = null;
    this.currentCandle = null;
    this.closedCandles = [];
    this.socket = null;
    this.retryTimer = null;
    this.historyTimer = null;
    this.stopped = true;
    this.reconnectCount = 0;
  }

  start() {
    if (!this.stopped) return Promise.resolve();
    this.stopped = false;
    this.connect();
    void this.refreshHistory();
    this.historyTimer = setInterval(() => {
      void this.refreshHistory();
    }, HISTORY_REFRESH_MS);
    this.historyTimer.unref?.();
    return Promise.resolve();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.historyTimer);
    clearTimeout(this.retryTimer);
    this.historyTimer = null;
    this.retryTimer = null;
    try { this.socket?.close(); } catch {}
    this.socket = null;
    this.status = 'STOPPED';
  }

  async refreshHistory() {
    if (typeof this.fetchImpl !== 'function') {
      this.historyStatus = 'ERROR';
      this.error = 'Fetch is unavailable for Binance one-second candle history.';
      return;
    }
    const url = new URL(KLINES_URL);
    url.search = new URLSearchParams({
      symbol: 'BTCUSDT',
      interval: '1s',
      limit: String(this.historyLimit),
    }).toString();
    try {
      const response = await this.fetchImpl(url.toString(), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Binance one-second candle history failed (${response.status}).`);
      const rows = await response.json();
      const now = this.now();
      const byStart = new Map(this.closedCandles.map((candle) => [candle.startAt, candle]));
      for (const row of rows) {
        const candle = normalizeRow(row, 'BINANCE_BTCUSDT_1S_HISTORY');
        if (!candle || candle.endAt > now) continue;
        const existing = byStart.get(candle.startAt);
        if (!existing || existing.source === 'BINANCE_BTCUSDT_1S_HISTORY') {
          byStart.set(candle.startAt, candle);
        }
      }
      this.closedCandles = [...byStart.values()]
        .sort((a, b) => a.startAt - b.startAt)
        .slice(-this.historyLimit);
      const current = rows
        .map((row) => normalizeRow(row, 'BINANCE_BTCUSDT_1S_HISTORY'))
        .find((candle) => candle && candle.startAt <= now && candle.endAt > now);
      if (current && (this.currentCandle?.startAt !== current.startAt
        || this.currentCandle.source === 'BINANCE_BTCUSDT_1S_HISTORY')) {
        this.currentCandle = { ...current, source: 'BINANCE_BTCUSDT_1S_HISTORY', closed: false };
        this.price = current.close;
      }
      this.historyStatus = this.closedCandles.length >= 100 ? 'READY' : 'WARMING';
      this.error = this.historyStatus === 'READY'
        ? null : 'Waiting for enough one-second BTC candles to build 10-second bars.';
    } catch (error) {
      this.historyStatus = this.closedCandles.length >= 100 ? 'READY' : 'ERROR';
      this.error = error?.message || 'Binance one-second candle history request failed.';
    }
  }

  connect() {
    if (this.stopped) return;
    if (typeof this.WebSocketImpl !== 'function') {
      this.status = 'ERROR';
      this.error = 'WebSocket is unavailable in this Node runtime.';
      return;
    }
    this.status = 'CONNECTING';
    try {
      const socket = new this.WebSocketImpl(this.streamUrl);
      this.socket = socket;
      socket.addEventListener('open', () => {
        this.status = 'CONNECTED';
        this.error = null;
      });
      socket.addEventListener('message', (event) => this.handleMessage(event.data));
      socket.addEventListener('error', () => {
        this.error = 'Binance one-second kline WebSocket reported an error.';
      });
      socket.addEventListener('close', () => {
        if (this.socket === socket) this.socket = null;
        if (this.stopped) return;
        this.status = 'RECONNECTING';
        this.reconnectCount += 1;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.connect(), 1000);
        this.retryTimer.unref?.();
      });
    } catch (error) {
      this.error = error?.message || String(error);
      this.status = 'RECONNECTING';
      this.reconnectCount += 1;
      this.retryTimer = setTimeout(() => this.connect(), 1000);
      this.retryTimer.unref?.();
    }
  }

  handleMessage(raw) {
    try {
      const text = typeof raw === 'string' ? raw : String(raw ?? '');
      const message = JSON.parse(text);
      const kline = message?.k;
      if (!kline || kline.i !== '1s' || kline.s !== 'BTCUSDT') return;
      const candle = parseWebSocketKline(kline);
      if (!candle) return;
      this.lastMessageAt = this.now();
      this.tickAt = Number(message.E) || this.lastMessageAt;
      this.price = candle.close;
      this.currentCandle = { ...candle, closed: Boolean(kline.x) };
      if (!kline.x) return;
      const index = this.closedCandles.findIndex((item) => item.startAt === candle.startAt);
      if (index >= 0) this.closedCandles[index] = candle;
      else this.closedCandles.push(candle);
      this.closedCandles.sort((a, b) => a.startAt - b.startAt);
      this.closedCandles = this.closedCandles.slice(-this.historyLimit);
      this.historyStatus = this.closedCandles.length >= 100 ? 'READY' : 'WARMING';
    } catch (error) {
      this.error = error?.message || 'Could not read Binance one-second candle.';
    }
  }

  snapshot() {
    return {
      status: this.status,
      historyStatus: this.historyStatus,
      error: this.error,
      price: this.price,
      tickAt: this.tickAt,
      lastMessageAt: this.lastMessageAt,
      messageAgeMs: this.lastMessageAt == null ? null : Math.max(0, this.now() - this.lastMessageAt),
      currentCandle: this.currentCandle ? { ...this.currentCandle } : null,
      closedCandles: this.closedCandles.map((candle) => ({ ...candle })),
      candleCount: this.closedCandles.length,
      reconnectCount: this.reconnectCount,
    };
  }
}

BinanceSecondCandleFeed.STREAM_URL = STREAM_URL;
BinanceSecondCandleFeed.KLINES_URL = KLINES_URL;
BinanceSecondCandleFeed.MAX_MESSAGE_AGE_MS = MAX_MESSAGE_AGE_MS;
BinanceSecondCandleFeed.HISTORY_LIMIT = HISTORY_LIMIT;
BinanceSecondCandleFeed.normalizeRow = normalizeRow;
BinanceSecondCandleFeed.parseWebSocketKline = parseWebSocketKline;

module.exports = BinanceSecondCandleFeed;
