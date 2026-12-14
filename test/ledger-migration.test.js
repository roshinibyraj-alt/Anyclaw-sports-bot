'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BtcIndependentRungBot = require('../src/btc-independent-rung-bot');
const PaperLedgerStore = require('../src/paper-ledger-store');
const { preparePaperLedger } = require('../src/ledger-migration');

function createBot(store) {
  return new BtcIndependentRungBot({
    ledgerStore: store,
    marketData: {},
    directionFeed: { start() {}, stop() {}, snapshot: () => ({ status: 'WAITING' }), candles: [] },
    minuteFeed: {
      start() {},
      stop() {},
      snapshot: () => ({ status: 'WAITING' }),
      candlesForWindow: () => [],
    },
  });
}

test('archives the old Anyclaw ledger, starts at $5,000, and restores idempotently', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anyclaw-pattern-ledger-'));
  const legacyLedgerPath = path.join(dataDir, 'perps-trend-cross-hedge-v1.json');
  const newLedgerPath = path.join(dataDir, 'btc-one-minute-pattern-ledger-v1.json');
  const archiveDirectory = path.join(dataDir, 'archive');
  const legacyContents = JSON.stringify({
    schemaVersion: 1,
    strategyId: 'anyclaw-btc-martingale-50x-v1',
    account: { startingCapital: 5000, cash: 4998 },
    positions: [{ id: 'open-position' }],
    trades: [{ id: 'old-trade' }],
    rounds: [],
    risk: {},
  });
  fs.writeFileSync(legacyLedgerPath, legacyContents);
  const store = new PaperLedgerStore(newLedgerPath);

  const firstBot = createBot(store);
  const first = await preparePaperLedger({
    bot: firstBot,
    store,
    strategyId: BtcIndependentRungBot.STRATEGY.id,
    requestId: BtcIndependentRungBot.RESET_REQUEST_ID,
    legacyLedgerPath,
    archiveDirectory,
  });

  assert.equal(first.status, 'reset');
  assert.equal(fs.readFileSync(legacyLedgerPath, 'utf8'), legacyContents);
  assert.equal(fs.readFileSync(first.archivePath, 'utf8'), legacyContents);
  const saved = store.load();
  assert.equal(saved.strategyId, BtcIndependentRungBot.STRATEGY.id);
  assert.equal(saved.accounts['5m'].initialCapital, 5000);
  assert.equal(saved.accounts['5m'].cash, 5000);
  assert.equal(saved.accounts['5m'].positions.length, 0);
  assert.equal(saved.accounts['5m'].history.length, 0);
  assert.equal(saved.ledgerReset.archivedOpen, 1);
  assert.equal(saved.ledgerReset.previousTradeCount, 1);

  const secondBot = createBot(store);
  const second = await preparePaperLedger({
    bot: secondBot,
    store,
    strategyId: BtcIndependentRungBot.STRATEGY.id,
    requestId: BtcIndependentRungBot.RESET_REQUEST_ID,
    legacyLedgerPath,
    archiveDirectory,
  });
  assert.equal(second.status, 'restored');
  assert.equal(secondBot.accounts['5m'].cash, 5000);
  assert.equal(fs.readdirSync(archiveDirectory).length, 1);
});

test('archives a known strategy ledger at the active path before resetting it', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anyclaw-current-ledger-'));
  const ledgerPath = path.join(dataDir, 'btc-one-minute-pattern-ledger-v1.json');
  const archiveDirectory = path.join(dataDir, 'archive');
  const prior = {
    strategyId: 'anyclaw-btc5m-previous-candle-1m-pattern-paper-v1',
    historyResetRequestId: 'previous-reset',
    accounts: {
      '5m': {
        initialCapital: 5000,
        cash: 4950,
        positions: [{ id: 'old-open' }],
        history: [{ id: 'old-closed' }],
      },
    },
  };
  fs.writeFileSync(ledgerPath, JSON.stringify(prior));
  const store = new PaperLedgerStore(ledgerPath);
  const bot = createBot(store);
  const result = await preparePaperLedger({
    bot,
    store,
    strategyId: BtcIndependentRungBot.STRATEGY.id,
    requestId: BtcIndependentRungBot.RESET_REQUEST_ID,
    legacyLedgerPath: path.join(dataDir, 'not-present.json'),
    archiveDirectory,
  });

  assert.equal(result.status, 'reset');
  assert.equal(result.archivedStrategyId, prior.strategyId);
  assert.equal(JSON.parse(fs.readFileSync(result.archivePath, 'utf8')).strategyId, prior.strategyId);
  assert.equal(store.load().accounts['5m'].cash, 5000);
  assert.equal(store.load().accounts['5m'].positions.length, 0);
  assert.equal(store.load().accounts['5m'].history.length, 0);
});

test('refuses to archive an unrecognized previous strategy', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anyclaw-pattern-unknown-'));
  const legacyLedgerPath = path.join(dataDir, 'perps-trend-cross-hedge-v1.json');
  const store = new PaperLedgerStore(path.join(dataDir, 'new-ledger.json'));
  fs.writeFileSync(legacyLedgerPath, JSON.stringify({ strategyId: 'unknown-strategy' }));

  await assert.rejects(
    preparePaperLedger({
      bot: createBot(store),
      store,
      strategyId: BtcIndependentRungBot.STRATEGY.id,
      requestId: BtcIndependentRungBot.RESET_REQUEST_ID,
      legacyLedgerPath,
      archiveDirectory: path.join(dataDir, 'archive'),
    }),
    /Unexpected existing ledger strategy/,
  );
  assert.equal(store.load(), null);
  assert.equal(fs.existsSync(path.join(dataDir, 'archive')), false);
});
