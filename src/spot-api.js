'use strict';

const DEFAULT_BASE_URL = 'https://api.exchange.coinbase.com';
const ASSET_PRODUCTS = Object.freeze({ BTC: 'BTC-USD', ETH: 'ETH-USD' });

class CoinbaseSpotApi {
  constructor({
    baseUrl = DEFAULT_BASE_URL,
    fetchImpl = globalThis.fetch,
    clock = Date.now,
    timeoutMs = 10000,
  } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this.timeoutMs = timeoutMs;
  }

  async latestTrade(asset) {
    const product = ASSET_PRODUCTS[String(asset).toUpperCase()];
    if (!product) throw new Error(`Unsupported spot asset: ${asset}`);
    const response = await this.fetchImpl(`${this.baseUrl}/products/${product}/ticker`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let body;
    try {
      body = await response.json();
    } catch {
      throw new Error(`Coinbase spot returned invalid JSON (HTTP ${response.status})`);
    }
    if (!response.ok) {
      throw new Error(`Coinbase spot request failed (HTTP ${response.status})`);
    }
    const price = Number(body?.price);
    const sourceAt = Date.parse(body?.time);
    if (!(price > 0) || !Number.isFinite(sourceAt)) {
      throw new Error(`Coinbase spot returned an invalid ${product} trade.`);
    }
    return {
      asset: String(asset).toUpperCase(),
      product,
      price,
      bid: Number(body.bid) > 0 ? Number(body.bid) : null,
      ask: Number(body.ask) > 0 ? Number(body.ask) : null,
      tradeId: body.trade_id == null ? null : String(body.trade_id),
      sourceAt,
      receivedAt: this.clock(),
      source: 'Coinbase spot',
    };
  }
}

module.exports = { CoinbaseSpotApi, DEFAULT_BASE_URL, ASSET_PRODUCTS };
