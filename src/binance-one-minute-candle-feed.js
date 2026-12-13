'use strict';

const CANDLE_MS = 60_000;
const STREAM_URL = 'wss://data-stream.binance.vision/ws/btcusdt@kline_1m';
const HISTORY_URL = 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=20';

function candleColor(candle) {
  if (!candle || !Number.isFinite(Number(candle.open)) || !Number.isFinite(Number(candle.close))) return null;
  if (Number(candle.close) > Number(candle.open)) return 'GREEN';
  if (Number(candle.close) < Number(candle.open)) return 'RED';
  return 'DOJI';
}

class BinanceOneMinuteCandleFeed {
  constructor({
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    now = Date.now,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.status = 'WAITING';
    this.historyStatus = 'WAITING';
    this.error = null;
    this.lastMessageAt = null;
    this.reconnectCount = 0;
    this.candles = [];
    this.currentCandle = null;
    this.socket = null;
    this.retryTimer = null;
    this.historyTimer = null;
    this.stopped = true;
  }

  async start() {
    if (!this.stopped) return this.snapshot();
    this.stopped = false;
    await this.refreshHistory();
    this.connect();
    this.historyTimer = setInterval(() => {
      void this.refreshHistory();
    }, 10_000);
    this.historyTimer.unref?.();
    return this.snapshot();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.historyTimer);
    clearTimeout(this.retryTimer);
    this.historyTimer = null;
    this.retryTimer = null;
    if (this.socket) {
      try { this.socket.close(); } catch {}
    }
    this.socket = null;
    this.status = 'STOPPED';
  }

  mergeClosedCandle(candle) {
    if (!candle || !Number.isFinite(Number(candle.start)) || !(Number(candle.open) > 0)
      || !(Number(candle.close) > 0)) return;
    const normalized = {
      ...candle,
      start: Number(candle.start),
      end: Number(candle.start) + CANDLE_MS,
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      status: 'CLOSED',
      color: candleColor(candle),
    };
    const index = this.candles.findIndex(item => item.start === normalized.start);
    if (index >= 0) this.candles[index] = normalized;
    else this.candles.push(normalized);
    this.candles.sort((a, b) => a.start - b.start);
    this.candles = this.candles.slice(-300);
    if (this.currentCandle?.start === normalized.start) this.currentCandle = null;
    this.historyStatus = this.candles.length ? 'READY' : 'WAITING';
  }

  async refreshHistory() {
    if (typeof this.fetchImpl !== 'function') {
      this.historyStatus = 'ERROR';
      this.error = 'Fetch is unavailable for Binance 1-minute candle history.';
      return;
    }
    try {
      const response = await this.fetchImpl(HISTORY_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Binance 1-minute candle request failed (${response.status}).`);
      const rows = await response.json();
      const now = Number(this.now());
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        const closeAt = Number(row[6]);
        const start = Number(row[0]);
        if (!Number.isFinite(start) || !Number.isFinite(closeAt)
          || !(Number(row[1]) > 0) || !(Number(row[4]) > 0)) continue;
        const candle = {
          start,
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
          closeAt,
          source: 'BINANCE_SPOT_1M',
          receivedAt: now,
        };
        if (closeAt < now) this.mergeClosedCandle(candle);
        else if (start === Math.floor(now / CANDLE_MS) * CANDLE_MS
          && this.currentCandle?.start !== start) {
          this.currentCandle = {
            ...candle,
            end: start + CANDLE_MS,
            status: 'FORMING',
            color: candleColor(candle),
          };
        }
      }
      this.historyStatus = this.candles.length ? 'READY' : 'WAITING';
      if (this.historyStatus === 'READY') this.error = null;
    } catch (error) {
      this.historyStatus = this.candles.length ? 'READY' : 'ERROR';
      this.error = String(error?.message || error).slice(0, 180);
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
      const socket = new this.WebSocketImpl(STREAM_URL);
      this.socket = socket;
      socket.addEventListener('open', () => {
        this.status = 'CONNECTED';
        this.error = null;
      });
      socket.addEventListener('message', event => this.handleMessage(event.data));
      socket.addEventListener('error', () => {
        this.error = 'Binance 1-minute candle stream reported a WebSocket error.';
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
      this.error = String(error?.message || error).slice(0, 180);
      this.status = 'RECONNECTING';
      this.reconnectCount += 1;
      this.retryTimer = setTimeout(() => this.connect(), 1000);
      this.retryTimer.unref?.();
    }
  }

  handleMessage(raw) {
    try {
      const message = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(String(raw));
      const kline = message?.k;
      if (String(kline?.i || '') !== '1m') return;
      const candle = {
        start: Number(kline.t),
        end: Number(kline.t) + CANDLE_MS,
        open: Number(kline.o),
        high: Number(kline.h),
        low: Number(kline.l),
        close: Number(kline.c),
        closeAt: Number(kline.T),
        source: 'BINANCE_SPOT_1M',
        receivedAt: Number(this.now()),
      };
      if (!Number.isFinite(candle.start) || !(candle.open > 0) || !(candle.close > 0)) return;
      this.lastMessageAt = Number(this.now());
      if (kline.x === true) {
        this.mergeClosedCandle(candle);
        this.error = null;
        return;
      }
      this.currentCandle = {
        ...candle,
        status: 'FORMING',
        color: candleColor(candle),
      };
      this.status = this.status === 'WAITING' ? 'CONNECTED' : this.status;
    } catch (error) {
      this.error = `Invalid Binance 1-minute kline message: ${String(error?.message || error).slice(0, 120)}`;
    }
  }

  candlesForWindow(windowStart, now = Number(this.now())) {
    const start = Number(windowStart);
    return Array.from({ length: 5 }, (_, index) => {
      const candleStart = start + index * CANDLE_MS;
      const closed = this.candles.find(candle => candle.start === candleStart) || null;
      const forming = this.currentCandle?.start === candleStart ? this.currentCandle : null;
      const candle = closed || forming;
      return candle ? {
        minute: index + 1,
        ...candle,
        status: closed ? 'CLOSED' : 'FORMING',
        color: candleColor(candle),
      } : {
        minute: index + 1,
        start: candleStart,
        end: candleStart + CANDLE_MS,
        status: now >= candleStart + CANDLE_MS ? 'WAITING_FOR_FEED' : 'WAITING',
        color: null,
      };
    });
  }

  snapshot() {
    return {
      status: this.status,
      historyStatus: this.historyStatus,
      source: 'BINANCE_SPOT_1M',
      streamUrl: STREAM_URL,
      lastMessageAt: this.lastMessageAt,
      reconnectCount: this.reconnectCount,
      currentCandle: this.currentCandle ? { ...this.currentCandle } : null,
      candles: this.candles.map(candle => ({ ...candle })),
      error: this.error,
    };
  }
}

module.exports = { BinanceOneMinuteCandleFeed, candleColor, CANDLE_MS, HISTORY_URL, STREAM_URL };
