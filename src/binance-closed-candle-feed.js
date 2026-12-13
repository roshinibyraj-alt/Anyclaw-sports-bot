'use strict';

const WINDOW_MS = 5 * 60 * 1000;
const STREAM_URL = 'wss://data-stream.binance.vision/ws/btcusdt@kline_5m';
const HISTORY_URL = 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&limit=12';

function candleColor(candle) {
  if (!candle || !Number.isFinite(Number(candle.open)) || !Number.isFinite(Number(candle.close))) return null;
  if (Number(candle.close) > Number(candle.open)) return 'GREEN';
  if (Number(candle.close) < Number(candle.open)) return 'RED';
  return 'DOJI';
}

function parseHistoryRow(row, receivedAt) {
  if (!Array.isArray(row)) return null;
  const start = Number(row[0]);
  const open = Number(row[1]);
  const close = Number(row[4]);
  const closeAt = Number(row[6]);
  if (!Number.isFinite(start) || !(open > 0) || !(close > 0) || !Number.isFinite(closeAt)) return null;
  return {
    start,
    end: start + WINDOW_MS,
    open,
    close,
    closeAt,
    source: 'BINANCE_SPOT_5M',
    receivedAt,
  };
}

class BinanceClosedCandleFeed {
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
    }, 60_000);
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

  async refreshHistory() {
    if (typeof this.fetchImpl !== 'function') {
      this.historyStatus = 'ERROR';
      this.error = 'Fetch is unavailable for Binance 5-minute candle history.';
      return;
    }
    try {
      const response = await this.fetchImpl(HISTORY_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Binance candle request failed (${response.status}).`);
      const rows = await response.json();
      const now = Number(this.now());
      for (const row of rows) {
        const candle = parseHistoryRow(row, now);
        if (candle && candle.closeAt < now) this.mergeClosedCandle(candle);
      }
      this.historyStatus = this.candles.length >= 2 ? 'READY' : 'WAITING';
      if (this.historyStatus === 'READY') this.error = null;
    } catch (error) {
      this.historyStatus = this.candles.length >= 2 ? 'READY' : 'ERROR';
      this.error = String(error?.message || error).slice(0, 180);
    }
  }

  mergeClosedCandle(candle) {
    if (!candle || !Number.isFinite(Number(candle.start))) return;
    const normalized = { ...candle, end: Number(candle.start) + WINDOW_MS };
    const index = this.candles.findIndex(item => Number(item.start) === Number(normalized.start));
    if (index >= 0) this.candles[index] = normalized;
    else this.candles.push(normalized);
    this.candles.sort((a, b) => Number(a.start) - Number(b.start));
    this.candles = this.candles.slice(-24);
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
        this.error = 'Binance 5-minute kline stream reported a WebSocket error.';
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
      if (String(kline?.i || '') !== '5m' || kline?.x !== true) return;
      const candle = {
        start: Number(kline.t),
        end: Number(kline.t) + WINDOW_MS,
        open: Number(kline.o),
        close: Number(kline.c),
        closeAt: Number(kline.T),
        source: 'BINANCE_SPOT_5M',
        receivedAt: Number(this.now()),
      };
      if (!Number.isFinite(candle.start) || !(candle.open > 0) || !(candle.close > 0)) return;
      this.mergeClosedCandle(candle);
      this.lastMessageAt = Number(this.now());
      this.historyStatus = this.candles.length >= 2 ? 'READY' : 'WAITING';
      this.error = null;
    } catch (error) {
      this.error = `Invalid Binance kline message: ${String(error?.message || error).slice(0, 120)}`;
    }
  }

  gateForWindow(windowStart) {
    const start = Number(windowStart);
    const current = this.candles.find(candle => Number(candle.end) === start) || null;
    if (!current) {
      return {
        resolved: false,
        status: 'WAITING_FOR_CLOSED_CANDLE',
        source: 'BINANCE_SPOT_5M',
        windowStart: start,
        allowedSide: null,
        reason: 'Waiting for the exact prior BTC 5-minute candle to close on Binance.',
      };
    }

    const color = candleColor(current);
    let priorColor = null;
    let allowedSide = color === 'GREEN' ? 'UP' : color === 'RED' ? 'DOWN' : null;
    let status = color === 'DOJI' ? 'DOJI_NEEDS_PRIOR_DIRECTION' : `${color}_CANDLE`;
    let reason = color === 'GREEN'
      ? 'The previous closed BTC candle was green; only UP may arm.'
      : color === 'RED'
        ? 'The previous closed BTC candle was red; only DOWN may arm.'
        : 'The previous closed BTC candle was a doji; checking the immediately preceding candle.';

    if (color === 'DOJI') {
      const prior = this.candles.find(candle => Number(candle.end) === Number(current.start)) || null;
      priorColor = candleColor(prior);
      if (priorColor === 'GREEN') {
        allowedSide = 'DOWN';
        status = 'DOJI_AFTER_GREEN';
        reason = 'The last candle was a doji and the candle before it was green; only DOWN may arm.';
      } else if (priorColor === 'RED') {
        allowedSide = 'UP';
        status = 'DOJI_AFTER_RED';
        reason = 'The last candle was a doji and the candle before it was red; only UP may arm.';
      } else {
        status = 'DOJI_WITHOUT_PRIOR_DIRECTION';
        reason = 'The last candle and the candle before it were dojis; neither side may arm until a directional candle closes.';
      }
    }

    return {
      resolved: true,
      status,
      source: 'BINANCE_SPOT_5M',
      windowStart: start,
      allowedSide,
      candleColor: color,
      candleStart: Number(current.start),
      candleCloseAt: Number(current.end),
      candleOpen: Number(current.open),
      candleClose: Number(current.close),
      candleReceivedAt: Number(current.receivedAt) || null,
      priorColor,
      reason,
    };
  }

  snapshot() {
    const lastClosedCandle = this.candles[this.candles.length - 1] || null;
    return {
      status: this.status,
      historyStatus: this.historyStatus,
      source: 'BINANCE_SPOT_5M',
      streamUrl: STREAM_URL,
      lastMessageAt: this.lastMessageAt,
      reconnectCount: this.reconnectCount,
      lastClosedCandle: lastClosedCandle ? {
        ...lastClosedCandle,
        color: candleColor(lastClosedCandle),
      } : null,
      error: this.error,
    };
  }
}

module.exports = { BinanceClosedCandleFeed, candleColor, parseHistoryRow, WINDOW_MS };
