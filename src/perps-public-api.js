'use strict';

const DEFAULT_BASE_URL = 'https://api.perpetuals.polymarket.com';

class PerpsPublicApi {
  constructor({ baseUrl = DEFAULT_BASE_URL, fetchImpl = globalThis.fetch, timeoutMs = 12000 } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async get(path) {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Polymarket Perps returned invalid JSON (HTTP ${response.status})`);
    }
    if (!response.ok) {
      const detail = body?.error || body?.message || `HTTP ${response.status}`;
      const error = new Error(`Polymarket Perps request failed: ${detail}`);
      error.status = response.status;
      error.retryAfter = Number(response.headers.get('retry-after')) || null;
      throw error;
    }
    return body;
  }

  instruments() { return this.get('/v1/info/instruments'); }
  fees() { return this.get('/v1/info/fees'); }
  tickers() { return this.get('/v1/info/tickers'); }
  book(instrumentId, depth = 100) {
    return this.get(`/v1/info/book?instrument_id=${encodeURIComponent(instrumentId)}&depth=${depth}`);
  }
}

module.exports = { PerpsPublicApi, DEFAULT_BASE_URL };
