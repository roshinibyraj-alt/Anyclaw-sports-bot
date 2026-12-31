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

test('no entry in the first 70 seconds, then buys only if the ask is still in the zone', async () => {
  const f = await fixture();
  f.quote('UP', 10_000, 0.83, 0.84);
  f.quote('UP', 69_999, 0.83, 0.84);
  assert.equal(f.snap().positions.length, 0);
  f.quote('UP', 70_000, 0.83, 0.84);
  assert.equal(f.snap().positions.length, 1);
});

test('buys 300 shares only when the ask is inside the zone, once per window', async () => {
  const f = await fixture();
  f.quote('UP', 80_000, 0.81, 0.82);
  f.quote('UP', 81_000, 0.86, 0.87);
  assert.equal(f.snap().positions.length, 0);
  f.quote('UP', 82_000, 0.83, 0.84);
  f.quote('DOWN', 83_000, 0.83, 0.84);
  const { positions, account } = f.snap();
  assert.equal(positions.length, 1);
  assert.deepEqual([positions[0].side, positions[0].entryPrice, positions[0].shares], ['UP', 0.84, 300]);
  const fee = 300 * 0.05 * 0.84 * 0.16;
  assert.ok(Math.abs(account.cash - (10_000 - 252 - fee)) < 1e-4);
});

test('both edges of the zone buy', async () => {
  for (const ask of [0.83, 0.85]) {
    const f = await fixture();
    f.quote('DOWN', 80_000, ask - 0.01, ask);
    assert.equal(f.snap().positions[0].entryPrice, ask);
  }
});

test('the stop is $0.55 for 30 seconds after the buy, then $0.69', async () => {
  const f = await fixture();
  f.quote('UP', 80_000, 0.83, 0.84);
  f.quote('UP', 90_000, 0.56, 0.58);
  f.quote('UP', 109_999, 0.69, 0.71);
  assert.equal(f.snap().trades.length, 0);
  assert.equal(f.snap().positions[0].stopTriggeredAt, null);
  f.quote('UP', 110_000, 0.69, 0.71);
  assert.equal(f.snap().trades[0].reason, 'STOP_LOSS');

  const early = await fixture();
  early.quote('UP', 80_000, 0.83, 0.84);
  early.quote('UP', 81_000, 0.55, 0.57);
  assert.equal(early.snap().trades[0].reason, 'STOP_LOSS');
});

test('stop sells into visible bids with fees, finishes partial size, and does not re-enter', async () => {
  const f = await fixture();
  f.quote('UP', 80_000, 0.83, 0.84);
  f.quote('UP', 111_000, 0.70, 0.71);
  assert.equal(f.snap().trades.length, 0);
  f.quote('UP', 112_000, 0.69, 0.71, 100);
  assert.equal(f.snap().positions[0].remainingShares, 200);
  f.quote('UP', 113_000, 0.60, 0.62);
  const [trade] = f.snap().trades;
  assert.equal(trade.reason, 'STOP_LOSS');
  const fees = 0.05 * (300 * 0.84 * 0.16 + 100 * 0.69 * 0.31 + 200 * 0.6 * 0.4);
  assert.ok(Math.abs(trade.pnl - (69 + 120 - 252 - fees)) < 1e-3);
  assert.ok(Math.abs(f.snap().account.cash - (10_000 + trade.pnl)) < 1e-3);
  f.quote('UP', 114_000, 0.83, 0.84);
  assert.equal(f.snap().positions.length, 0);
});

test('a held position pays $1 a share when it wins and nothing when it loses', async () => {
  for (const [winner, payout, reason] of [['UP', 300, 'SETTLEMENT_WIN'], ['DOWN', 0, 'SETTLEMENT_LOSS']]) {
    const f = await fixture({ winner });
    f.quote('UP', 80_000, 0.83, 0.84);
    f.quote('UP', 90_000, 0.99, 1.0);
    assert.equal(f.snap().trades.length, 0);
    await f.tick(WINDOW + 6_000);
    const [trade] = f.snap().trades;
    assert.equal(trade.reason, reason);
    assert.ok(Math.abs(trade.pnl - (payout - 252 - 300 * 0.05 * 0.84 * 0.16)) < 1e-4);
  }
});

test('a crossed quote confirms nothing', async () => {
  const f = await fixture();
  f.quote('UP', 80_000, 0.90, 0.84);
  assert.equal(f.snap().positions.length, 0);
});

test('the ledger restores after restart, and first start archives the previous strategy', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'resting-'));
  const previous = path.join(directory, 'anyclaw-btc5m-resting-limits-v1.json');
  await fs.writeFile(previous, JSON.stringify({ trades: [{}, {}], positions: [], account: { cash: 9000 } }));
  const api = { getBtcMarket: async () => null, getBook: async () => ({}), getMarket: async () => null, resolvedWinner: () => null };
  const options = { env: { BOT_STATE_DIR: directory }, api, listen: false };
  const first = await startApplication(options);
  await first.bot.stopAndFlush();
  assert.equal(first.bot.snapshot().historyReset.previousTradeCount, 2);
  const store = new PaperLedgerStore(path.join(directory, 'anyclaw-btc5m-entry-zone-v1.json'));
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
