'use strict';

const STREAM_URL = 'wss://ws-feed.exchange.coinbase.com';
const CANDLES_URL = 'https://api.exchange.coinbase.com/products/BTC-USD/candles';
const PRODUCT_ID = 'BTC-USD';
const CANDLE_MS = 60_000;
const HISTORY_LIMIT = 30;

function parseCandleRow(row) {
  const start = Number(row?.[0]) * 1000;
  return {
    start,
    low: Number(row?.[1]),
    high: Number(row?.[2]),
    open: Number(row?.[3]),
    close: Number(row?.[4]),
    closeAt: start + CANDLE_MS - 1,
    closed: true,
    source: 'COINBASE_BTC_USD_1M_REST',
  };
}

function validCandle(candle) {
  return Number.isFinite(candle.start)
    && Number.isFinite(candle.closeAt)
    && candle.open > 0
    && candle.close > 0
    && Number.isFinite(candle.high)
    && Number.isFinite(candle.low);
}

class CoinbaseMinuteFeed {
  constructor({
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    now = Date.now,
    streamUrl = STREAM_URL,
    candlesUrl = CANDLES_URL,
    historyLimit = HISTORY_LIMIT,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.streamUrl = streamUrl;
    this.candlesUrl = candlesUrl;
    this.historyLimit = historyLimit;
    this.status = 'WAITING';
    this.historyStatus = 'WAITING';
    this.error = null;
    this.historyError = null;
    this.price = null;
    this.tickAt = null;
    this.lastMessageAt = null;
    this.closedCandles = [];
    this.socket = null;
    this.retryTimer = null;
    this.historyTimer = null;
    this.stopped = true;
    this.reconnectCount = 0;
  }

  async start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    this.refreshHistory().catch((error) => this.setHistoryError(error));
    this.historyTimer = setInterval(() => {
      this.refreshHistory().catch((error) => this.setHistoryError(error));
    }, CANDLE_MS);
    this.historyTimer.unref?.();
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
      this.historyStatus = this.closedCandles.length >= 2 ? 'READY' : 'ERROR';
      this.setHistoryError('Fetch is unavailable for Coinbase BTC-USD candle history.');
      return;
    }
    const now = this.now();
    const url = new URL(this.candlesUrl);
    url.search = new URLSearchParams({
      granularity: '60',
      start: new Date(now - (this.historyLimit + 2) * CANDLE_MS).toISOString(),
      end: new Date(now).toISOString(),
    }).toString();
    try {
      const response = await this.fetchImpl(url.toString(), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        throw new Error(`Coinbase BTC-USD one-minute candle history failed (${response.status}).`);
      }
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error('Coinbase returned an invalid candle-history response.');
      const candlesByStart = new Map(this.closedCandles.map((candle) => [candle.start, candle]));
      for (const candle of rows.map(parseCandleRow)) {
        if (validCandle(candle) && candle.closeAt < now) {
          candlesByStart.set(candle.start, candle);
        }
      }
      this.closedCandles = [...candlesByStart.values()]
        .sort((a, b) => a.start - b.start)
        .slice(-this.historyLimit);
      this.historyStatus = this.closedCandles.length >= 2 ? 'READY' : 'WAITING';
      if (this.historyStatus === 'READY') this.historyError = null;
      else this.historyError = 'Waiting for at least two completed Coinbase BTC-USD one-minute candles.';
    } catch (error) {
      this.historyStatus = this.closedCandles.length >= 2 ? 'READY' : 'ERROR';
      this.setHistoryError(error);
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
        if (this.socket !== socket) return;
        this.status = 'CONNECTED';
        this.error = null;
        socket.send(JSON.stringify({
          type: 'subscribe',
          product_ids: [PRODUCT_ID],
          channels: ['ticker', 'heartbeat'],
        }));
      });
      socket.addEventListener('message', (event) => this.handleMessage(event.data));
      socket.addEventListener('error', () => {
        this.error = 'Coinbase BTC-USD ticker WebSocket reported an error.';
      });
      socket.addEventListener('close', () => {
        if (this.socket === socket) this.socket = null;
        if (this.stopped) return;
        this.status = 'RECONNECTING';
        this.reconnectCount += 1;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.connect(), 1_000);
        this.retryTimer.unref?.();
      });
    } catch (error) {
      this.setStreamError(error);
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.stopped) return;
    this.status = 'RECONNECTING';
    this.reconnectCount += 1;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), 1_000);
    this.retryTimer.unref?.();
  }

  handleMessage(raw) {
    try {
      const message = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(String(raw));
      if (message.type === 'error') {
        this.setStreamError(message.message || message.reason || 'Coinbase ticker stream returned an error.');
        return;
      }
      if (message.type !== 'ticker' || message.product_id !== PRODUCT_ID) return;
      const price = Number(message.price);
      if (!(price > 0 && Number.isFinite(price))) return;
      const receivedAt = this.now();
      const exchangeAt = Date.parse(message.time);
      const tickAt = Number.isFinite(exchangeAt) ? exchangeAt : receivedAt;
      if (tickAt > receivedAt + 5_000 || receivedAt - tickAt > 30_000) return;
      if (this.tickAt != null && tickAt < this.tickAt) return;
      this.price = price;
      this.tickAt = tickAt;
      this.lastMessageAt = receivedAt;
      this.status = 'CONNECTED';
      this.error = null;
    } catch (error) {
      this.setStreamError(error);
    }
  }

  setStreamError(error) {
    this.error = error instanceof Error ? error.message : String(error);
  }

  setHistoryError(error) {
    this.historyError = error instanceof Error ? error.message : String(error);
  }

  snapshot() {
    const messageAgeMs = this.lastMessageAt == null
      ? null
      : Math.max(0, this.now() - this.lastMessageAt);
    return {
      status: this.status,
      historyStatus: this.historyStatus,
      error: this.error || this.historyError,
      price: this.price,
      tickAt: this.tickAt,
      lastMessageAt: this.lastMessageAt,
      messageAgeMs,
      currentCandle: null,
      closedCandles: this.closedCandles.map((candle) => ({ ...candle })),
      candleCounts: { '1m': this.closedCandles.length },
      reconnectCount: this.reconnectCount,
    };
  }
}

module.exports = CoinbaseMinuteFeed;
module.exports.STREAM_URL = STREAM_URL;
module.exports.CANDLES_URL = CANDLES_URL;
module.exports.PRODUCT_ID = PRODUCT_ID;
