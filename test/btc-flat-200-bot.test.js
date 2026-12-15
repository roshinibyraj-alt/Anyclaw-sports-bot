'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BtcFlat200Bot = require('../src/btc-flat-200-bot');
const PaperLedgerStore = require('../src/paper-ledger-store');
const { preparePaperLedger } = require('../src/ledger-migration');

const WINDOW_MS = 300_000;
const START = 1_800_000_000_000;
const market = {
  id: 'btc-flat-200-test',
  slug: 'btc-updown-5m-test',
  title: 'BTC Up or Down',
  start: START,
  end: START + WINDOW_MS,
  tokens: { UP: 'up-token', DOWN: 'down-token' },
  raw: { closed: false, acceptingOrders: true },
};

function createBot({ askUp = 0.50, askDown = 0.50 } = {}) {
  let now = START + 60_000;
  const data = {
    getMarket: async id => ({
      id,
      closed: true,
      outcomes: ['Up', 'Down'],
      outcomePrices: ['1', '0'],
    }),
    resolvedWinner: () => 'UP',
  };
  const bot = new BtcFlat200Bot({ now: () => now, marketData: data });
  bot.records['5m'].market = market;
  const setQuote = (side, { ask, bid = Math.max(0.01, ask - 0.01), askSize = 1000, bidSize = 1000 }) => {
    bot.records['5m'].quotes[side] = {
      tokenId: market.tokens[side],
      updatedAt: now,
      exchangeAt: now,
      bestAsk: ask,
      bestBid: bid,
      asks: [{ price: ask, size: askSize }],
      bids: [{ price: bid, size: bidSize }],
    };
  };
  const setNow = value => {
    now = value;
    for (const quote of Object.values(bot.records['5m'].quotes)) {
      quote.updatedAt = now;
      quote.exchangeAt = now;
    }
  };
  setQuote('UP', { ask: askUp });
  setQuote('DOWN', { ask: askDown });
  return { bot, setNow, setQuote };
}

test('waits one minute, rests at 70¢, and fills 200 shares at the 69¢ confirmation', () => {
  const { bot, setNow, setQuote } = createBot({ askUp: 0.72, askDown: 0.48 });
  bot.consider('5m', START + 60_000);
  const order = bot.windowOrders[String(START)];
  assert.equal(order.side, 'UP');
  assert.equal(order.status, 'RESTING');
  assert.equal(order.limitPrice, 0.70);
  assert.equal(order.requestedShares, 200);
  assert.equal(bot.accounts['5m'].positions.length, 0);

  setNow(START + 62_000);
  setQuote('UP', { ask: 0.69, bid: 0.68, askSize: 200 });
  bot.consider('5m', START + 62_000);
  const position = bot.accounts['5m'].positions[0];
  assert.equal(order.status, 'FILLED');
  assert.equal(position.shares, 200);
  assert.equal(position.averageEntryPrice, 0.70);
  assert.equal(bot.accounts['5m'].cash, 860);
  assert.equal(position.fees, 0);
  assert.equal(bot.mark(position, bot.records['5m'].quotes.UP, START + 62_000).value, 136);
});

test('take-profit credits one dollar per share with no fees', () => {
  const { bot, setNow, setQuote } = createBot({ askUp: 0.72, askDown: 0.48 });
  bot.consider('5m', START + 60_000);
  setNow(START + 62_000);
  setQuote('UP', { ask: 0.69, bid: 0.68, askSize: 200 });
  bot.consider('5m', START + 62_000);

  setNow(START + 64_000);
  setQuote('UP', { ask: 0.99, bid: 0.99, bidSize: 200 });
  bot.consider('5m', START + 64_000);

  const trade = bot.accounts['5m'].history[0];
  assert.equal(trade.status, 'TAKE_PROFIT');
  assert.equal(trade.payout, 200);
  assert.equal(trade.pnl, 60);
  assert.equal(bot.accounts['5m'].cash, 1060);
});

test('both qualifying sides skip the window rather than opening two positions', () => {
  const { bot } = createBot({ askUp: 0.72, askDown: 0.74 });
  bot.consider('5m', START + 60_000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.windowOrders[String(START)].status, 'SKIPPED_AMBIGUOUS');
});

test('retries market discovery after two seconds like the source bot', async () => {
  let now = START + 1000;
  let attempts = 0;
  const marketData = {
    getBtcMarket: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('gamma-api.polymarket.com HTTP 429');
      return market;
    },
    getBook: async tokenId => ({
      asset_id: tokenId,
      timestamp: now,
      bids: [],
      asks: [],
    }),
  };
  const bot = new BtcFlat200Bot({ now: () => now, marketData });
  await bot.refresh('5m', now);
  assert.match(bot.records['5m'].status, /HTTP 429/);
  assert.equal(bot.records['5m'].nextLookup, now + 2000);
  await bot.refresh('5m', now + 1999);
  assert.equal(attempts, 1);
  now += 2000;
  await bot.refresh('5m', now);
  assert.equal(attempts, 2);
  assert.equal(bot.records['5m'].market.id, market.id);
});

test('attaches the source CLOB stream and refreshes REST books every five seconds', async () => {
  let now = START + 1000;
  let bookCalls = 0;
  let handlers;
  let closed = false;
  const marketData = {
    getBtcMarket: async () => market,
    getBook: async tokenId => {
      bookCalls += 1;
      return {
        asset_id: tokenId,
        timestamp: now,
        bids: [{ price: 0.48, size: 1000 }],
        asks: [{ price: 0.50, size: 1000 }],
      };
    },
    connectMarketStream: (tokens, callbacks) => {
      assert.deepEqual(tokens, ['up-token', 'down-token']);
      handlers = callbacks;
      return { close: () => { closed = true; } };
    },
  };
  const bot = new BtcFlat200Bot({ now: () => now, marketData });
  await bot.refresh('5m', now);
  assert.equal(bookCalls, 2);
  assert.ok(handlers);
  handlers.onStatus({ status: 'CONNECTED' });
  assert.equal(bot.records['5m'].stream.status, 'CONNECTED');

  now = START + 3000;
  await bot.refresh('5m', now);
  assert.equal(bookCalls, 2);

  now = START + 6000;
  await bot.refresh('5m', now);
  assert.equal(bookCalls, 4);

  now = START + 60_000;
  handlers.onMessage({
    event_type: 'book',
    asset_id: 'up-token',
    timestamp: now,
    bids: [{ price: 0.70, size: 500 }],
    asks: [{ price: 0.72, size: 500 }],
  });
  handlers.onMessage({
    event_type: 'book',
    asset_id: 'down-token',
    timestamp: now,
    bids: [{ price: 0.39, size: 500 }],
    asks: [{ price: 0.40, size: 500 }],
  });
  bot.consider('5m', now);
  assert.equal(bot.windowOrders[String(START)].side, 'UP');
  bot.stop();
  assert.equal(closed, true);
});

test('remaining shares settle at official resolution without modeled fees', async () => {
  const { bot, setNow, setQuote } = createBot({ askUp: 0.72, askDown: 0.48 });
  bot.consider('5m', START + 60_000);
  setNow(START + 62_000);
  setQuote('UP', { ask: 0.69, bid: 0.68, askSize: 200 });
  bot.consider('5m', START + 62_000);

  await bot.settle(START + WINDOW_MS + 1);
  assert.equal(bot.accounts['5m'].history[0].status, 'RESOLVED');
  assert.equal(bot.accounts['5m'].history[0].pnl, 60);
  assert.equal(bot.accounts['5m'].cash, 1060);
});

test('reset archives the target v4 ledger and starts a clean $1,000 flat-size ledger', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anyclaw-flat-200-'));
  const legacyPath = path.join(dataDir, 'btc-one-minute-pattern-ledger-v1.json');
  const store = new PaperLedgerStore(path.join(dataDir, 'btc-flat-200-ledger-v1.json'));
  const oldLedger = {
    strategyId: 'anyclaw-btc5m-independent-up-down-rungs-paper-v4',
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 2986,
        positions: [{ id: 'old-open' }],
        history: [{ id: 'old-trade' }],
        equityCurve: [],
      },
    },
  };
  fs.writeFileSync(legacyPath, JSON.stringify(oldLedger));
  const bot = new BtcFlat200Bot({ ledgerStore: store, marketData: {}, now: () => START });
  const result = await preparePaperLedger({
    bot,
    store,
    strategyId: BtcFlat200Bot.STRATEGY.id,
    requestId: BtcFlat200Bot.RESET_REQUEST_ID,
    legacyLedgerPath: legacyPath,
    archiveDirectory: path.join(dataDir, 'archive'),
  });

  assert.equal(result.status, 'reset');
  assert.equal(bot.accounts['5m'].initialCapital, 1000);
  assert.equal(bot.accounts['5m'].cash, 1000);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.ledgerReset.archivedOpen, 1);
  assert.equal(bot.ledgerReset.archivedClosed, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.archivePath, 'utf8')), oldLedger);

  const restored = new BtcFlat200Bot({ ledgerStore: store, marketData: {}, now: () => START + 1 });
  const second = await preparePaperLedger({
    bot: restored,
    store,
    strategyId: BtcFlat200Bot.STRATEGY.id,
    requestId: BtcFlat200Bot.RESET_REQUEST_ID,
    legacyLedgerPath: legacyPath,
    archiveDirectory: path.join(dataDir, 'archive'),
  });
  assert.equal(second.status, 'restored');
  assert.equal(restored.accounts['5m'].cash, 1000);
  assert.equal(fs.readdirSync(path.join(dataDir, 'archive')).length, 1);
});
