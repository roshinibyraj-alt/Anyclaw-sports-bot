'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const BtcIndependentRungBot = require('../src/btc-independent-rung-bot');

const WINDOW_MS = 300_000;
const start = 1_800_000_000_000;
const market = {
  id: 'btc-5m-rungs',
  slug: 'btc-updown-5m-rungs-test',
  title: 'BTC Up or Down · independent price rungs',
  start,
  end: start + WINDOW_MS,
  tokens: { UP: 'up-token', DOWN: 'down-token' },
  feesEnabled: false,
  feeSchedule: { rate: 0, exponent: 1 },
  raw: { closed: false, acceptingOrders: true },
};

function makeBot({ askUp = 0.45, askDown = 0.45 } = {}) {
  let now = start + 30_000;
  const data = {};
  const bot = new BtcIndependentRungBot({ now: () => now, marketData: data });
  bot.records['5m'].market = market;
  const setAsk = (side, ask, size = 1000, exchangeAt = now) => {
    bot.records['5m'].quotes[side] = {
      tokenId: market.tokens[side],
      updatedAt: now,
      exchangeAt,
      bestAsk: ask,
      bestBid: Math.max(0.01, ask - 0.01),
      asks: [{ price: ask, size }],
      bids: [{ price: Math.max(0.01, ask - 0.01), size }],
    };
  };
  setAsk('UP', askUp);
  setAsk('DOWN', askDown);
  return {
    bot,
    setNow(value) {
      now = value;
      for (const quote of Object.values(bot.records['5m'].quotes)) {
        quote.updatedAt = now;
        quote.exchangeAt = now;
      }
    },
    setAsk,
  };
}

test('UP and DOWN rungs trigger independently as asks reach their thresholds', () => {
  const f = makeBot({ askUp: 0.39, askDown: 0.45 });
  f.bot.consider('5m', start + 30_000);
  assert.deepEqual(
    f.bot.accounts['5m'].positions.map(position => [position.side, position.rungId, position.initialShares]),
    [['UP', '40c', 100]],
  );

  f.setNow(start + 60_000);
  f.setAsk('UP', 0.29);
  f.setAsk('DOWN', 0.39);
  f.bot.consider('5m', start + 60_000);
  assert.deepEqual(
    f.bot.accounts['5m'].positions.map(position => [position.side, position.rungId]),
    [['UP', '30c'], ['DOWN', '40c'], ['UP', '40c']],
  );
});

test('all unfilled eligible rungs can fire at the observed ask and each side caps at 300 shares', () => {
  const f = makeBot({ askUp: 0.19, askDown: 0.19 });
  f.setNow(start + 40_000);
  f.bot.consider('5m', start + 40_000);
  const positions = f.bot.accounts['5m'].positions;
  assert.equal(positions.length, 6);
  assert.equal(positions.filter(position => position.side === 'UP')
    .reduce((sum, position) => sum + position.initialShares, 0), 300);
  assert.equal(positions.filter(position => position.side === 'DOWN')
    .reduce((sum, position) => sum + position.initialShares, 0), 300);
  assert.ok(positions.every(position => position.entryPrice <= position.rungThreshold));
  assert.equal(f.bot.snapshot().strategy.maxSharesPerWindow, 600);
});

test('rung fires only once per side even if its price remains below the trigger', () => {
  const f = makeBot({ askUp: 0.39, askDown: 0.45 });
  f.bot.consider('5m', start + 30_000);
  f.setNow(start + 45_000);
  f.bot.consider('5m', start + 45_000);
  assert.equal(f.bot.accounts['5m'].positions.filter(position => position.side === 'UP'
    && position.rungId === '40c').length, 1);
});

test('no entries are placed after the first three minutes of the window', () => {
  const f = makeBot({ askUp: 0.19, askDown: 0.19 });
  f.setNow(start + 180_000);
  f.bot.consider('5m', start + 180_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.snapshot().currentWindow.entryWindowOpen, false);
});

test('an insufficient all-or-none rung can fill later while price still qualifies', () => {
  const f = makeBot({ askUp: 0.39, askDown: 0.45 });
  f.setAsk('UP', 0.39, 40);
  f.bot.consider('5m', start + 30_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);

  f.setNow(start + 45_000);
  f.setAsk('UP', 0.39, 1000);
  f.bot.consider('5m', start + 45_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 1);
  assert.equal(f.bot.accounts['5m'].positions[0].rungId, '40c');
});

test('reset creates a clean $5,000 independent-rung account and restore validates it', async () => {
  const bot = new BtcIndependentRungBot({ now: () => start, marketData: {} });
  bot.resetPaperHistory({
    strategyId: 'anyclaw-btc5m-previous-candle-1m-pattern-paper-v1',
    accounts: { '5m': { cash: 4100, history: [{ id: 'old' }], positions: [{ id: 'open' }] } },
  }, '/data/archive/old-paper-ledger.json');
  assert.equal(bot.accounts['5m'].cash, 5000);
  assert.equal(bot.accounts['5m'].history.length, 0);
  assert.equal(bot.ledgerReset.archivedClosed, 1);
  assert.equal(bot.ledgerReset.archivedOpen, 1);

  let saved;
  bot.ledgerStore = { filePath: '/data/independent.json', save: async payload => { saved = payload; } };
  await bot.flushLedger();
  const restored = new BtcIndependentRungBot({ now: () => start + 1, marketData: {} });
  restored.restoreLedger(saved);
  assert.equal(restored.accounts['5m'].cash, 5000);
  assert.equal(restored.historyResetRequestId, BtcIndependentRungBot.RESET_REQUEST_ID);
});
