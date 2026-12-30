'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Bot = require('../btc-resting-limits-bot');
const PaperLedgerStore = require('../paper-ledger-store');
const { startApplication } = require('../index');

const START = 1_800_000_000_000;
const WINDOW = 300_000;

async function fixture({ openAt = 1_000, winner = null, store = null, ask = 0.50 } = {}) {
  let clock = START + openAt;
  const marketData = {
    getBtcMarket: async (start) => ({
      id: `m-${start}`, start, end: start + WINDOW, title: 'BTC', tokens: { UP: 'u', DOWN: 'd' },
      feeSchedule: { rate: 0.05, exponent: 1 },
    }),
    getBook: async () => ({ bids: [{ price: ask - 0.01, size: 1000 }], asks: [{ price: ask, size: 1000 }] }),
    getMarket: async (id) => ({ id }),
    resolvedWinner: () => winner,
  };
  const bot = new Bot({ now: () => clock, marketData, store });
  bot.log = () => {};
  await bot.tick(clock);
  const quote = (side, at, bid, ask, size = 1000) => {
    clock = START + at;
    bot.applyBook(side, { bids: [{ price: bid, size }], asks: [{ price: ask, size: 1000 }] }, clock);
    bot.evaluate(clock);
  };
  const tick = async (at) => { clock = START + at; await bot.tick(clock); };
  const strategy = (key) => bot.snapshot().strategies.find((item) => item.key === key);
  return { bot, quote, tick, strategy };
}

test('both strategies rest a 300-share buy on each side at window open', async () => {
  const f = await fixture();
  for (const [key, limit] of [['s25', 0.25], ['s40', 0.40]]) {
    assert.deepEqual(f.strategy(key).orders.map((o) => [o.side, o.status, o.limitPrice, o.shares]),
      [['UP', 'RESTING', limit, 300], ['DOWN', 'RESTING', limit, 300]]);
    assert.equal(f.strategy(key).account.cash, 10_000);
  }
});

test('a resting buy fills at the limit with no fee when the ask touches it', async () => {
  const f = await fixture();
  f.quote('UP', 10_000, 0.40, 0.41);
  assert.equal(f.strategy('s40').positions.length, 0);
  f.quote('UP', 11_000, 0.39, 0.40);
  const [position] = f.strategy('s40').positions;
  assert.equal(position.entryPrice, 0.40);
  assert.equal(f.strategy('s40').account.cash, 9_880);
  assert.equal(f.strategy('s25').positions.length, 0);
});

test('a fill cancels only that strategy\'s other side, even after the trade closes', async () => {
  const f = await fixture();
  f.quote('UP', 10_000, 0.37, 0.39);
  assert.deepEqual(f.strategy('s40').orders.map((o) => o.status), ['FILLED', 'CANCELLED']);
  assert.deepEqual(f.strategy('s25').orders.map((o) => o.status), ['RESTING', 'RESTING']);
  f.quote('UP', 12_000, 0.53, 0.54);
  f.quote('DOWN', 13_000, 0.37, 0.39);
  assert.equal(f.strategy('s40').positions.length, 0);
  assert.equal(f.strategy('s40').account.fills, 1);
  f.quote('DOWN', 14_000, 0.23, 0.24);
  assert.deepEqual(f.strategy('s25').orders.map((o) => o.status), ['CANCELLED', 'FILLED']);
});

test('target fills when the bid touches it and pays exactly the target, once per side', async () => {
  const f = await fixture();
  f.quote('UP', 10_000, 0.37, 0.39);
  f.quote('UP', 12_000, 0.51, 0.52);
  assert.equal(f.strategy('s40').positions.length, 1);
  f.quote('UP', 13_000, 0.52, 0.53);
  const { account, trades } = f.strategy('s40');
  assert.equal(trades[0].reason, 'TAKE_PROFIT');
  assert.equal(trades[0].exitPrice, 0.52);
  assert.equal(account.realizedPnl, 36);
  assert.equal(account.cash, 10_036);
  f.quote('UP', 14_000, 0.37, 0.39);
  assert.equal(f.strategy('s40').positions.length, 0);
});

test('stop sells into visible bids with a taker fee and finishes any remainder', async () => {
  const f = await fixture();
  f.quote('DOWN', 10_000, 0.23, 0.24);
  assert.equal(f.strategy('s25').positions.length, 1);
  f.quote('DOWN', 11_000, 0.14, 0.16, 100);
  assert.equal(f.strategy('s25').positions[0].remainingShares, 200);
  f.quote('DOWN', 11_100, 0.14, 0.16, 100);
  assert.equal(f.strategy('s25').positions[0].remainingShares, 200, 'the same liquidity is not sold twice');
  f.quote('DOWN', 12_000, 0.12, 0.13);
  const [trade] = f.strategy('s25').trades;
  assert.equal(trade.reason, 'STOP_LOSS');
  const fees = 100 * 0.05 * 0.14 * 0.86 + 200 * 0.05 * 0.12 * 0.88;
  assert.ok(Math.abs(trade.fees - fees) < 1e-4);
  assert.ok(Math.abs(trade.pnl - (14 + 24 - 75 - fees)) < 1e-4);
  assert.ok(Math.abs(f.strategy('s25').account.cash - (10_000 + trade.pnl)) < 1e-4);
});

test('a buy placed when the ask is already at or below its limit fills immediately', async () => {
  const f = await fixture({ ask: 0.38 });
  const [position] = f.strategy('s40').positions;
  assert.equal(position.entryPrice, 0.38);
  const fee = 300 * 0.05 * 0.38 * 0.62;
  assert.ok(Math.abs(position.fees - fee) < 1e-4);
  assert.ok(Math.abs(f.strategy('s40').account.cash - (10_000 - 114 - fee)) < 1e-4);
  assert.equal(f.strategy('s40').account.fills, 1);
  assert.deepEqual(f.strategy('s40').orders.map((o) => o.status), ['FILLED', 'CANCELLED']);
  assert.equal(f.strategy('s25').orders[0].status, 'RESTING');
});

test('a crossed quote confirms nothing', async () => {
  const f = await fixture();
  f.quote('UP', 10_000, 0.45, 0.20);
  assert.equal(f.strategy('s25').positions.length, 0);
});

test('unfilled buys cancel at three minutes and filled positions stay managed', async () => {
  const f = await fixture();
  f.quote('UP', 10_000, 0.37, 0.39);
  await f.tick(180_000);
  assert.deepEqual(f.strategy('s40').orders.map((o) => o.status), ['FILLED', 'CANCELLED']);
  f.quote('DOWN', 181_000, 0.20, 0.21);
  assert.equal(f.strategy('s25').positions.length, 0);
  f.quote('UP', 200_000, 0.53, 0.54);
  assert.equal(f.strategy('s40').trades[0].reason, 'TAKE_PROFIT');
});

test('a bot that starts late does not place orders in that window', async () => {
  const f = await fixture({ openAt: 60_000 });
  assert.ok(f.strategy('s25').orders.every((o) => o.status === 'SKIPPED'));
});

test('a position hitting neither level settles with the market without a fee', async () => {
  const f = await fixture({ winner: 'UP' });
  f.quote('UP', 10_000, 0.37, 0.39);
  await f.tick(WINDOW + 6_000);
  const [trade] = f.strategy('s40').trades;
  assert.equal(trade.reason, 'SETTLEMENT_WIN');
  assert.equal(trade.pnl, 180);
  assert.equal(f.strategy('s40').account.cash, 10_180);
});

test('the ledger restores after restart, and first start archives the previous strategy', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'resting-'));
  const previous = path.join(directory, 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1.json');
  await fs.writeFile(previous, JSON.stringify({ trades: [{}, {}], positions: [], account: { cash: 9000 } }));
  const api = { getBtcMarket: async () => null, getBook: async () => ({}), getMarket: async () => null, resolvedWinner: () => null };
  const options = { env: { BOT_STATE_DIR: directory }, api, listen: false };
  const first = await startApplication(options);
  await first.bot.stopAndFlush();
  assert.equal(first.bot.snapshot().historyReset.previousTradeCount, 2);
  const store = new PaperLedgerStore(path.join(directory, 'anyclaw-btc5m-resting-limits-v1.json'));
  const saved = store.load();
  saved.accounts.s25.cash = 9_500;
  await store.save(saved);
  const second = await startApplication(options);
  await second.bot.stopAndFlush();
  assert.equal(second.bot.snapshot().strategies[0].account.cash, 9_500);
  assert.equal((await fs.readdir(directory)).filter((name) => name.includes('.archive-')).length, 1);
  assert.ok(await fs.readFile(previous, 'utf8'));
  await fs.rm(directory, { recursive: true, force: true });
});
