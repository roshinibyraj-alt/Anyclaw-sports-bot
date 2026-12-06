'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anyclaw-perps-ledger-'));
process.env.DATA_DIR = tempDir;
process.env.SOURCE_WALLET = '0xeebde7a0e019a63e6b476eb425505b7b3e6eba30';
process.env.PERPS_START_BALANCE = '5000';
const storage = require('../src/perps-storage');

test('migration archives the old copier ledger and starts a separate empty $5,000 ledger', () => {
  fs.mkdirSync(tempDir, { recursive: true });
  const legacy = storage.legacyPath();
  const original = JSON.stringify({
    schemaVersion: 1,
    sourceWallet: process.env.SOURCE_WALLET,
    sourceTrades: [{ id: 'prior-trade' }],
    paper: {
      startingBalance: 10000,
      positions: {
        tokenA: { status: 'open', shares: 12 },
        tokenB: { status: 'resolved', shares: 0 },
      },
      settlements: [{ tokenId: 'resolved-token' }],
    },
  });
  fs.writeFileSync(legacy, original, { mode: 0o600 });

  const state = storage.loadState(1700000000000);
  const archived = path.join(tempDir, 'archive', 'legacy-wallet-copy-ledger.json');
  assert.equal(fs.readFileSync(legacy, 'utf8'), original);
  assert.equal(fs.readFileSync(archived, 'utf8'), original);
  assert.equal(state.strategyId, 'anyclaw-trend-cross-hedge-v1');
  assert.equal(state.account.startingCapital, 5000);
  assert.equal(state.account.cash, 5000);
  assert.equal(state.positions.length, 0);
  assert.equal(state.trades.length, 0);
  assert.equal(state.historyReset.archived, true);
  assert.equal(state.historyReset.previousOpenPositions, 1);
  assert.equal(state.historyReset.previousStartingBalance, 10000);

  storage.saveState(state);
  const restored = storage.loadState();
  assert.equal(restored.account.startingCapital, 5000);
  assert.equal(restored.historyReset.archived, true);
  assert.equal(restored.positions.length, 0);
});

test.after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});
