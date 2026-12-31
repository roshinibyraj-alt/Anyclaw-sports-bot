'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Bot = require('../btc-entry-zone-bot');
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
  const snap = () => bot.snapshot();
  return { bot, quote, tick, snap };
}

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-3, `${a} != ${b}`);
const buy = (f, side, at) => { f.quote(side, at, 0.90, 0.91); f.quote(side, at + 100, 0.89, 0.90); };

test('an ask of $0.90 places a limit; a later mid at or below $0.90 fills it', async () => {
  const f = await fixture();
  f.quote('UP', 121100, 0.88, 0.89);
  assert.equal(f.snap().currentWindow.orders.length, 0);
  f.quote('UP', 121200, 0.89, 0.90);
  assert.equal(f.snap().currentWindow.orders[0].status, 'RESTING');
  f.bot.evaluate(START + 121300); // same book, not a new tick
  f.quote('UP', 121400, 0.90, 0.91);
  assert.equal(f.snap().positions.length, 0);
  f.quote('UP', 121500, 0.89, 0.91);
  const { positions, account } = f.snap();
  assert.deepEqual([positions.length, positions[0].entryPrice, positions[0].shares, positions[0].fees], [1, 0.90, 300, 0]);
  near(account.cash, 10_000 - 270);
});

test('one UP and one DOWN entry per window, never a second on the same side', async () => {
  const f = await fixture();
  buy(f, 'UP', 122000);
  buy(f, 'DOWN', 123000);
  assert.equal(f.snap().positions.length, 2);
  f.quote('UP', 124000, 0.79, 0.81);
  assert.equal(f.snap().trades.length, 1);
  buy(f, 'UP', 125000);
  assert.equal(f.snap().account.entries, 2);
});

test('no order in the first 120 seconds', async () => {
  const f = await fixture();
  f.quote('UP', 1_000, 0.92, 0.93);
  f.quote('UP', 119_999, 0.92, 0.93);
  assert.equal(f.snap().currentWindow.orders.length, 0);
  f.quote('UP', 120_000, 0.92, 0.93);
  assert.equal(f.snap().currentWindow.orders.length, 1);
});

test('no new order or fill from 4:30', async () => {
  const f = await fixture();
  f.quote('UP', 269_000, 0.92, 0.93);
  f.quote('UP', 270_000, 0.88, 0.89);
  f.quote('DOWN', 270_100, 0.92, 0.93);
  assert.equal(f.snap().positions.length, 0);
  assert.deepEqual(f.snap().currentWindow.orders.map((o) => [o.side, o.status]), [['UP', 'CANCELLED']]);
});

test('the $0.80 stop sells into visible bids with fees and finishes partial size', async () => {
  const f = await fixture();
  buy(f, 'UP', 122000);
  f.quote('UP', 123000, 0.81, 0.83);
  assert.equal(f.snap().trades.length, 0);
  f.quote('UP', 124000, 0.80, 0.82, 100);
  assert.equal(f.snap().positions[0].remainingShares, 200);
  f.quote('UP', 125000, 0.60, 0.62);
  const [trade] = f.snap().trades;
  assert.equal(trade.reason, 'STOP_LOSS');
  const fees = 0.05 * (100 * 0.8 * 0.2 + 200 * 0.6 * 0.4);
  near(trade.pnl, 80 + 120 - 270 - fees);
  near(f.snap().account.cash, 10_000 + trade.pnl);
});

test('a held position pays $1 a share when it wins and nothing when it loses', async () => {
  for (const [winner, payout, reason] of [['UP', 300, 'SETTLEMENT_WIN'], ['DOWN', 0, 'SETTLEMENT_LOSS']]) {
    const f = await fixture({ winner });
    buy(f, 'UP', 122000);
    await f.tick(WINDOW + 126000);
    const [trade] = f.snap().trades;
    assert.equal(trade.reason, reason);
    near(trade.pnl, payout - 270);
  }
});

test('a crossed quote places nothing', async () => {
  const f = await fixture();
  f.quote('UP', 122000, 0.95, 0.91);
  assert.equal(f.snap().currentWindow.orders.length, 0);
});

test('the ledger restores after restart, and first start archives the previous strategy', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'resting-'));
  const previous = path.join(directory, 'anyclaw-btc5m-entry-zone-v1.json');
  await fs.writeFile(previous, JSON.stringify({ trades: [{}, {}], positions: [], account: { cash: 9000 } }));
  const api = { getBtcMarket: async () => null, getBook: async () => ({}), getMarket: async () => null, resolvedWinner: () => null };
  const options = { env: { BOT_STATE_DIR: directory }, api, listen: false };
  const first = await startApplication(options);
  await first.bot.stopAndFlush();
  assert.equal(first.bot.snapshot().historyReset.previousTradeCount, 2);
  const store = new PaperLedgerStore(path.join(directory, 'anyclaw-btc5m-limit-090-v1.json'));
  const saved = store.load();
  saved.account.cash = 9_500;
  await store.save(saved);
  const second = await startApplication(options);
  await second.bot.stopAndFlush();
  assert.equal(second.bot.snapshot().account.cash, 9_500);
  assert.equal((await fs.readdir(directory)).filter((name) => name.includes('.archive-')).length, 1);
  assert.ok(await fs.readFile(previous, 'utf8'));
  await fs.rm(directory, { recursive: true, force: true });
});
