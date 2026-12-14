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
  let now = start;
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
  const setNow = value => {
    now = value;
    for (const quote of Object.values(bot.records['5m'].quotes)) {
      quote.updatedAt = now;
      quote.exchangeAt = now;
    }
  };
  setAsk('UP', askUp);
  setAsk('DOWN', askDown);
  setNow(start + 30_000);
  return { bot, setNow, setAsk };
}

test('startup skips a partial window, then begins monitoring the next full window', () => {
  let now = start + 180_000;
  const bot = new BtcIndependentRungBot({ now: () => now, marketData: {} });
  bot.records['5m'].market = market;
  for (const side of ['UP', 'DOWN']) {
    bot.records['5m'].quotes[side] = {
      tokenId: market.tokens[side],
      updatedAt: now,
      exchangeAt: now,
      bestAsk: 0.19,
      bestBid: 0.18,
      asks: [{ price: 0.19, size: 1000 }],
      bids: [{ price: 0.18, size: 1000 }],
    };
  }

  bot.consider('5m', now);
  assert.equal(bot.accounts['5m'].positions.length, 0);
  assert.equal(bot.windowSchedules[String(start)].status, 'SKIPPED_LATE_START');
  assert.ok(Object.values(bot.windowSchedules[String(start)].rungAttempts)
    .flatMap(Object.values).every(attempt => attempt.status === 'SKIPPED_STARTUP'));

  const nextStart = start + WINDOW_MS;
  now = nextStart + 1000;
  bot.records['5m'].market = {
    ...market,
    start: nextStart,
    end: nextStart + WINDOW_MS,
    tokens: { UP: 'next-up-token', DOWN: 'next-down-token' },
  };
  for (const side of ['UP', 'DOWN']) {
    bot.records['5m'].quotes[side] = {
      tokenId: bot.records['5m'].market.tokens[side],
      updatedAt: now,
      exchangeAt: now,
      bestAsk: 0.45,
      bestBid: 0.44,
      asks: [{ price: 0.45, size: 1000 }],
      bids: [{ price: 0.44, size: 1000 }],
    };
  }
  bot.consider('5m', now);
  assert.equal(bot.windowSchedules[String(nextStart)].monitoringStartedAt, now);
  assert.equal(bot.accounts['5m'].positions.length, 0);
});

test('the first side to qualify locks the window and freezes new opposite-side buys', () => {
  const f = makeBot({ askUp: 0.39, askDown: 0.45 });
  f.bot.consider('5m', start + 30_000);
  assert.equal(f.bot.windowSchedules[String(start)].lockedSide, 'UP');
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
    [['UP', '30c'], ['UP', '40c']],
  );
  assert.equal(f.bot.windowSchedules[String(start)].rungAttempts.DOWN['40c'].status, 'FROZEN');
});

test('all qualifying rungs on the locked side can fire without buying the opposite side', () => {
  const f = makeBot({ askUp: 0.19, askDown: 0.19 });
  f.setNow(start + 40_000);
  f.bot.consider('5m', start + 40_000);
  const positions = f.bot.accounts['5m'].positions;
  const lockedSide = f.bot.windowSchedules[String(start)].lockedSide;
  const frozenSide = lockedSide === 'UP' ? 'DOWN' : 'UP';
  assert.equal(positions.length, 3);
  assert.ok(positions.every(position => position.side === lockedSide));
  assert.equal(positions.reduce((sum, position) => sum + position.initialShares, 0), 300);
  assert.ok(f.bot.windowSchedules[String(start)].rungAttempts[frozenSide]
    && Object.values(f.bot.windowSchedules[String(start)].rungAttempts[frozenSide])
      .every(attempt => attempt.status === 'FROZEN'));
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

test('timeout buys every remaining rung as a taker at then-visible asks', () => {
  const f = makeBot({ askUp: 0.45, askDown: 0.55 });
  f.setNow(start + 180_000);
  f.bot.consider('5m', start + 180_000);
  const positions = f.bot.accounts['5m'].positions;
  assert.equal(positions.length, 6);
  assert.ok(positions.every(position => position.openedAt === start + 180_000));
  assert.equal(positions.filter(position => position.side === 'UP').length, 3);
  assert.equal(positions.filter(position => position.side === 'DOWN').length, 3);
  assert.ok(positions.filter(position => position.side === 'UP').every(position => position.entryPrice === 0.45));
  assert.ok(positions.filter(position => position.side === 'DOWN').every(position => position.entryPrice === 0.55));
  assert.ok(Object.values(f.bot.windowSchedules[String(start)].rungAttempts)
    .flatMap(Object.values).every(attempt => attempt.status === 'FILLED'
      && attempt.executionType === 'TIMEOUT_TAKER'));
  assert.equal(f.bot.snapshot().currentWindow.entryWindowOpen, false);
});

test('a price-triggered side alone receives timeout buys for its remaining rungs', () => {
  const f = makeBot({ askUp: 0.39, askDown: 0.45 });
  f.bot.consider('5m', start + 30_000);
  assert.equal(f.bot.windowSchedules[String(start)].lockedSide, 'UP');

  f.setNow(start + 180_000);
  f.setAsk('UP', 0.45);
  f.setAsk('DOWN', 0.19);
  f.bot.consider('5m', start + 180_000);

  const positions = f.bot.accounts['5m'].positions;
  assert.equal(positions.length, 3);
  assert.ok(positions.every(position => position.side === 'UP'));
  assert.equal(positions.filter(position => position.entryReason.includes('3-minute cutoff')).length, 2);
  assert.ok(Object.values(f.bot.windowSchedules[String(start)].rungAttempts.DOWN)
    .every(attempt => attempt.status === 'FROZEN'));
});

test('timeout taker buys retry when the cutoff book is stale, then stop when the market closes', () => {
  const f = makeBot({ askUp: 0.45, askDown: 0.55 });
  f.setNow(start + 180_000);
  for (const quote of Object.values(f.bot.records['5m'].quotes)) {
    quote.updatedAt = start + 176_000;
    quote.exchangeAt = start + 176_000;
  }
  f.bot.consider('5m', start + 180_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 0);
  assert.equal(f.bot.windowSchedules[String(start)].rungAttempts.UP['40c'].status, 'WAITING_FOR_TIMEOUT_BOOK');

  f.setNow(start + 180_500);
  f.bot.consider('5m', start + 180_500);
  assert.equal(f.bot.accounts['5m'].positions.length, 6);

  f.setNow(start + 300_000);
  f.bot.consider('5m', start + 300_000);
  assert.equal(f.bot.accounts['5m'].positions.length, 6);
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
