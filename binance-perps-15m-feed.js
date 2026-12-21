'use strict';

const REST_BASE = 'https://data-api.binance.vision';
const EXCHANGE_INFO_URL = `${REST_BASE}/api/v3/exchangeInfo?permissions=SPOT`;
const KLINES_URL = `${REST_BASE}/api/v3/klines`;
const STREAM_BASE_URL = 'wss://data-stream.binance.vision/stream';
const INTERVAL = '15m';
const TIMEFRAME_MS = 15 * 60_000;
const HISTORY_LIMIT = 64;
const HISTORY_REFRESH_MS = 5 * 60_000;
const FETCH_CONCURRENCY = 6;
const STABLE_QUOTES = ['USDT', 'USDC', 'FDUSD', 'BUSD', 'TUSD', 'USDP'];

function parseKlineRow(row) {
  if (!Array.isArray(row) || row.length < 7) return null;
  const candle = {
    start: Number(row[0]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    closeAt: Number(row[6]),
    end: Number(row[6]) + 1,
    complete: true,
    source: 'BINANCE_SPOT_15M',
  };
  return validCandle(candle) ? candle : null;
}

function parseKlineEvent(kline, symbol) {
  if (!kline || kline.i !== INTERVAL || String(kline.s || symbol || '').toUpperCase() !== symbol) {
    return null;
  }
  const candle = {
    start: Number(kline.t),
    open: Number(kline.o),
    high: Number(kline.h),
    low: Number(kline.l),
    close: Number(kline.c),
    volume: Number(kline.v),
    closeAt: Number(kline.T),
    end: Number(kline.T) + 1,
    complete: Boolean(kline.x),
    source: 'BINANCE_SPOT_15M',
  };
  return validCandle(candle) ? candle : null;
}

function validCandle(candle) {
  return Number.isFinite(candle.start) && Number.isFinite(candle.end)
    && Number.isFinite(candle.open) && candle.open > 0
    && Number.isFinite(candle.high) && candle.high >= Math.max(candle.open, candle.close)
    && Number.isFinite(candle.low) && candle.low > 0
    && candle.low <= Math.min(candle.open, candle.close)
    && Number.isFinite(candle.close) && candle.close > 0;
}

function normalizeFrame(raw) {
  const value = raw?.data !== undefined && raw?.type === 'message' ? raw.data : raw?.data ?? raw;
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString('utf8');
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
  if (value && typeof value.text === 'function') return value.text();
  return value;
}

function mapWithConcurrency(items, concurrency, task) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(items[index], index);
    }
  });
  return Promise.all(workers).then(() => results);
}

class BinancePerps15mFeed {
  constructor({
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    now = Date.now,
    historyLimit = HISTORY_LIMIT,
    restBase = REST_BASE,
    streamBaseUrl = STREAM_BASE_URL,
  } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('Fetch is required for Binance public candles.');
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.now = now;
    this.historyLimit = Math.max(12, Math.min(HISTORY_LIMIT, Number(historyLimit) || HISTORY_LIMIT));
    this.restBase = restBase.replace(/\/+$/, '');
    this.streamBaseUrl = streamBaseUrl;
    this.status = 'WAITING';
    this.historyStatus = 'WAITING';
    this.error = null;
    this.lastMessageAt = null;
    this.lastKlineAt = null;
    this.reconnectCount = 0;
    this.mappedPairCount = 0;
    this.loadedHistoryCount = 0;
    this.symbols = [];
    this.instrumentMappings = new Map();
    this.candlesByInstrument = new Map();
    this.latestClosedBySymbol = new Map();
    this.closedStartsBySymbol = new Map();
    this.currentCandlesBySymbol = new Map();
    this.lastPriceBySymbol = new Map();
    this.onClosedCandle = null;
    this.socket = null;
    this.retryTimer = null;
    this.historyTimer = null;
    this.stopped = true;
    this.preparing = false;
  }

  async getJson(url, label) {
    const response = await this.fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) {
      throw new Error(`${label} request failed (HTTP ${response.status}).`);
    }
    return response.json();
  }

  async loadExchangeSymbols() {
    const url = `${this.restBase}/api/v3/exchangeInfo?permissions=SPOT`;
    const data = await this.getJson(url, 'Binance spot exchange info');
    if (!Array.isArray(data?.symbols)) {
      throw new Error('Binance spot exchange info did not include a symbol list.');
    }
    const priority = new Map(STABLE_QUOTES.map((quote, index) => [quote, index]));
    const active = data.symbols
      .filter((row) => row.status === 'TRADING'
        && priority.has(row.quoteAsset)
        && row.isSpotTradingAllowed !== false
        && /^[A-Z0-9]{2,30}$/.test(String(row.baseAsset || ''))
        && /^[A-Z0-9]{4,30}$/.test(String(row.symbol || '')))
      .sort((a, b) => priority.get(a.quoteAsset) - priority.get(b.quoteAsset));
    const symbols = new Map();
    for (const row of active) {
      const base = row.baseAsset.toUpperCase();
      if (!symbols.has(base)) symbols.set(base, row.symbol.toUpperCase());
    }
    return symbols;
  }

  async fetchHistory(symbol) {
    const params = new URLSearchParams({
      symbol,
      interval: INTERVAL,
      limit: String(this.historyLimit),
    });
    const rows = await this.getJson(`${this.restBase}/api/v3/klines?${params}`, `${symbol} 15-minute history`);
    if (!Array.isArray(rows)) throw new Error(`${symbol} history response is not an array.`);
    return rows.map(parseKlineRow).filter((candle) => candle && candle.closeAt < this.now())
      .slice(-this.historyLimit);
  }

  async prepare(instruments = []) {
    if (this.preparing) return { busy: true };
    this.preparing = true;
    try {
      const exchangeSymbols = await this.loadExchangeSymbols();
      const eligible = instruments.filter((instrument) => instrument.eligible);
      const mappings = eligible.map((instrument) => {
        const base = String(instrument.baseAsset || '').toUpperCase();
        const symbol = exchangeSymbols.get(base) || null;
        return { instrument, base, symbol };
      });
      const mapped = mappings.filter((item) => item.symbol);
      const uniqueSymbols = [...new Set(mapped.map((item) => item.symbol))];
      const histories = new Map();
      const historyErrors = new Map();
      await mapWithConcurrency(uniqueSymbols, FETCH_CONCURRENCY, async (symbol) => {
        try {
          histories.set(symbol, await this.fetchHistory(symbol));
        } catch (error) {
          historyErrors.set(symbol, error?.message || String(error));
        }
      });
      this.instrumentMappings = new Map();
      this.candlesByInstrument = new Map();
      for (const { instrument, base, symbol } of mappings) {
        if (!symbol) {
          this.instrumentMappings.set(String(instrument.id), {
            type: 'POLYMARKET_MARK',
            status: 'FALLBACK_NO_BINANCE_PAIR',
            baseAsset: base,
            binanceSymbol: null,
            reason: 'No active Binance stablecoin-quoted spot pair exists for this asset.',
          });
          continue;
        }
        const error = historyErrors.get(symbol);
        const candles = histories.get(symbol) || [];
        this.instrumentMappings.set(String(instrument.id), {
          type: 'BINANCE_SPOT_15M',
          status: error ? 'HISTORY_ERROR' : candles.length >= 1 ? 'READY' : 'HISTORY_EMPTY',
          baseAsset: base,
          binanceSymbol: symbol,
          reason: error || (candles.length ? null : 'Binance returned no completed 15-minute candles.'),
        });
        if (candles.length) this.candlesByInstrument.set(String(instrument.id), candles);
      }
      for (const symbol of uniqueSymbols) {
        const candles = histories.get(symbol) || [];
        if (candles.length) {
          this.latestClosedBySymbol.set(symbol, candles.at(-1).start);
          this.closedStartsBySymbol.set(symbol, new Set(candles.map((candle) => candle.start)));
        }
      }
      this.mappedPairCount = mapped.length;
      this.loadedHistoryCount = [...histories.values()].reduce((sum, list) => sum + list.length, 0);
      const emptyCount = mapped.filter((item) => !(histories.get(item.symbol) || []).length).length;
      this.historyStatus = !mapped.length ? 'NO_BINANCE_PAIRS'
        : historyErrors.size ? (histories.size ? 'PARTIAL' : 'ERROR')
          : emptyCount ? 'PARTIAL' : 'READY';
      this.error = historyErrors.size
        ? `${historyErrors.size} Binance pair(s) could not backfill 15-minute history.`
        : null;
      this.setSymbols(uniqueSymbols);
      return {
        mappings: new Map(this.instrumentMappings),
        candlesByInstrument: new Map(this.candlesByInstrument),
        mappedPairCount: this.mappedPairCount,
        loadedHistoryCount: this.loadedHistoryCount,
        historyStatus: this.historyStatus,
        error: this.error,
        symbols: [...this.symbols],
      };
    } finally {
      this.preparing = false;
    }
  }

  streamUrl(symbols = this.symbols) {
    const streams = symbols.map((symbol) => `${symbol.toLowerCase()}@kline_${INTERVAL}`);
    return `${this.streamBaseUrl}?streams=${streams.join('/')}`;
  }

  start({ symbols = this.symbols, onClosedCandle = this.onClosedCandle } = {}) {
    this.stopped = false;
    this.onClosedCandle = onClosedCandle;
    this.setSymbols(symbols);
    clearInterval(this.historyTimer);
    this.historyTimer = setInterval(() => {
      this.refreshHistory().catch((error) => this.setError(error));
    }, HISTORY_REFRESH_MS);
    this.historyTimer.unref?.();
  }

  setSymbols(symbols = []) {
    const next = [...new Set(symbols.filter((symbol) => /^[A-Z0-9]{4,30}$/.test(symbol)))].sort();
    if (!next.length) this.status = 'NO_BINANCE_PAIRS';
    if (next.join(',') === this.symbols.join(',')) {
      if (next.length && !this.socket && !this.stopped) this.connect();
      return;
    }
    this.symbols = next;
    if (this.stopped || !next.length) return;
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      try { socket.close(); } catch {}
    }
    this.connect();
  }

  async refreshHistory() {
    if (this.stopped || !this.symbols.length) return;
    let failed = 0;
    await mapWithConcurrency(this.symbols, FETCH_CONCURRENCY, async (symbol) => {
      try {
        const candles = await this.fetchHistory(symbol);
        for (const candle of candles) {
          const seen = this.closedStartsBySymbol.get(symbol) || new Set();
          if (seen.has(candle.start)) continue;
          seen.add(candle.start);
          this.closedStartsBySymbol.set(symbol, seen);
          this.latestClosedBySymbol.set(symbol, Math.max(
            Number(this.latestClosedBySymbol.get(symbol)) || 0,
            candle.start,
          ));
          this.onClosedCandle?.({ symbol, candle, source: 'BINANCE_SPOT_15M_HISTORY' });
        }
      } catch (error) {
        failed += 1;
        this.setError(error);
      }
    });
    if (failed === 0) {
      this.historyStatus = 'READY';
      this.error = null;
      if (this.socket && this.status === 'CONNECTED_WITH_WARNINGS') this.status = 'CONNECTED';
    } else {
      this.historyStatus = 'PARTIAL';
    }
  }

  connect() {
    if (this.stopped || !this.symbols.length) {
      this.status = this.symbols.length ? 'STOPPED' : 'NO_BINANCE_PAIRS';
      return;
    }
    if (typeof this.WebSocketImpl !== 'function') {
      this.status = 'ERROR';
      this.error = 'WebSocket is unavailable; Binance history is loaded but live candle updates cannot continue.';
      return;
    }
    this.status = 'CONNECTING';
    try {
      const socket = new this.WebSocketImpl(this.streamUrl());
      this.socket = socket;
      socket.addEventListener('open', () => {
        if (this.socket !== socket) return;
        this.status = 'CONNECTED';
        if (!this.error || this.historyStatus === 'READY') this.error = null;
      });
      socket.addEventListener('message', (event) => {
        Promise.resolve(normalizeFrame(event)).then((raw) => this.handleMessage(raw))
          .catch((error) => this.setError(error));
      });
      socket.addEventListener('error', () => {
        if (this.socket === socket) this.error = 'Binance 15-minute kline WebSocket reported an error.';
      });
      socket.addEventListener('close', () => {
        const wasCurrent = this.socket === socket;
        if (wasCurrent) this.socket = null;
        if (!wasCurrent || this.stopped) return;
        this.status = 'RECONNECTING';
        this.reconnectCount += 1;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.connect(), Math.min(30_000, 1000 * 2 ** Math.min(5, this.reconnectCount - 1)));
        this.retryTimer.unref?.();
      });
    } catch (error) {
      this.setError(error);
      this.status = 'RECONNECTING';
      this.reconnectCount += 1;
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.connect(), Math.min(30_000, 1000 * 2 ** Math.min(5, this.reconnectCount - 1)));
      this.retryTimer.unref?.();
    }
  }

  handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch (error) {
      this.setError(new Error(`Binance combined stream returned invalid JSON: ${error.message}`));
      return;
    }
    const data = message?.data || message;
    const kline = data?.k;
    const symbol = String(kline?.s || '').toUpperCase();
    if (!kline || !this.symbols.includes(symbol)) return;
    const candle = parseKlineEvent(kline, symbol);
    if (!candle) return;
    const receivedAt = this.now();
    this.lastMessageAt = receivedAt;
    this.lastKlineAt = Number(data.E) || receivedAt;
    this.lastPriceBySymbol.set(symbol, candle.close);
    if (!candle.complete) {
      this.currentCandlesBySymbol.set(symbol, candle);
      return;
    }
    this.currentCandlesBySymbol.delete(symbol);
    const seen = this.closedStartsBySymbol.get(symbol) || new Set();
    if (seen.has(candle.start)) return;
    seen.add(candle.start);
    this.closedStartsBySymbol.set(symbol, seen);
    this.latestClosedBySymbol.set(symbol, Math.max(
      Number(this.latestClosedBySymbol.get(symbol)) || 0,
      candle.start,
    ));
    this.onClosedCandle?.({ symbol, candle, source: 'BINANCE_SPOT_15M_WEBSOCKET' });
    this.error = this.historyStatus === 'ERROR' ? this.error : null;
  }

  setError(error) {
    this.error = error instanceof Error ? error.message : String(error);
    if (this.status === 'CONNECTED') this.status = 'CONNECTED_WITH_WARNINGS';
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

  snapshot() {
    const age = this.lastMessageAt == null ? null : Math.max(0, this.now() - this.lastMessageAt);
    return {
      status: this.status,
      historyStatus: this.historyStatus,
      error: this.error,
      pairCount: this.mappedPairCount,
      symbolCount: this.symbols.length,
      loadedHistoryCount: this.loadedHistoryCount,
      lastMessageAt: this.lastMessageAt,
      messageAgeMs: age,
      reconnectCount: this.reconnectCount,
      currentCandles: Object.fromEntries(this.currentCandlesBySymbol),
      lastPrices: Object.fromEntries(this.lastPriceBySymbol),
    };
  }
}

module.exports = BinancePerps15mFeed;
module.exports.TIMEFRAME_MS = TIMEFRAME_MS;
module.exports.INTERVAL = INTERVAL;
module.exports.EXCHANGE_INFO_URL = EXCHANGE_INFO_URL;
module.exports.KLINES_URL = KLINES_URL;
module.exports.STREAM_BASE_URL = STREAM_BASE_URL;
module.exports.parseKlineRow = parseKlineRow;
module.exports.parseKlineEvent = parseKlineEvent;
module.exports.normalizeFrame = normalizeFrame;
