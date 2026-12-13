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
  assert.equal(state.strategyId, storage.STRATEGY_ID);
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

test('one-time reset archives the current ledger and starts a fresh $5,000 account', () => {
  const before = storage.loadState();
  before.account.startingCapital = 4800;
  before.account.cash = 4712.35;
  before.positions = [{ asset: 'BTC', quantity: 0.01 }, { asset: 'ETH', quantity: -0.02 }];
  before.trades = [{ id: 'before-reset-trade' }];
  before.rounds = [{ id: 'before-reset-round' }];
  before.historyReset.requestId = 'anyclaw-perps-reset-20261206-v1';
  fs.writeFileSync(storage.statePath(), JSON.stringify(before), { mode: 0o600 });

  const { state: reset, alreadyReset } = storage.resetCurrentLedger(before, 1700000001000);
  const archivePath = path.join(tempDir, reset.historyReset.archiveFile);
  const archiveContents = fs.readFileSync(archivePath, 'utf8');
  const archived = JSON.parse(archiveContents);

  assert.equal(alreadyReset, false);
  assert.equal(reset.historyReset.requestId, storage.RESET_REQUEST_ID);
  assert.equal(reset.historyReset.archived, true);
  assert.equal(reset.historyReset.previousStartingBalance, 4800);
  assert.equal(reset.historyReset.previousOpenPositions, 2);
  assert.equal(reset.historyReset.previousTradeCount, 1);
  assert.equal(reset.historyReset.previousRoundCount, 1);
  assert.equal(reset.account.startingCapital, 5000);
  assert.equal(reset.account.cash, 5000);
  assert.equal(reset.positions.length, 0);
  assert.equal(reset.trades.length, 0);
  assert.equal(reset.rounds.length, 0);
  assert.equal(reset.currentRound, null);
  assert.equal(reset.risk.pairTrancheStressPct, 0.08);
  assert.equal(reset.risk.pairEntryStressCapPct, 0.8);
  assert.equal(reset.risk.shockLossCapPct, 0.8);
  assert.equal(reset.risk.maxPairTranches, 10);
  assert.equal(reset.risk.marginMode, 'CROSS');
  assert.equal(archived.trades[0].id, 'before-reset-trade');
  assert.equal(archived.rounds[0].id, 'before-reset-round');

  const restored = storage.loadState();
  assert.equal(restored.historyReset.requestId, storage.RESET_REQUEST_ID);
  assert.equal(restored.trades.length, 0);
  assert.equal(fs.readFileSync(archivePath, 'utf8'), archiveContents);
  assert.equal(storage.resetCurrentLedger(restored).alreadyReset, true);
});

test('armed startup reset archives the saved ledger once and is idempotent', () => {
  const before = storage.loadState();
  const archivePath = path.join(tempDir, 'archive', `perps-ledger-before-${storage.RESET_REQUEST_ID}.json`);
  fs.rmSync(archivePath, { force: true });
  before.historyReset.requestId = 'anyclaw-perps-reset-before-startup-v1';
  before.account.cash = 4900;
  before.positions = [{ id: 'startup-position-1' }];
  before.trades = [{ id: 'startup-trade-1' }];
  before.rounds = [{ id: 'startup-round-1' }];
  fs.writeFileSync(storage.statePath(), JSON.stringify(before), { mode: 0o600 });
  process.env.PERPS_STARTUP_RESET_ID = storage.RESET_REQUEST_ID;

  const reset = storage.loadState(1700000002000);
  assert.equal(reset.historyReset.requestId, storage.RESET_REQUEST_ID);
  assert.equal(reset.historyReset.archived, true);
  assert.equal(reset.historyReset.previousOpenPositions, 1);
  assert.equal(reset.historyReset.previousTradeCount, 1);
  assert.equal(reset.historyReset.previousRoundCount, 1);
  assert.equal(reset.account.startingCapital, 5000);
  assert.equal(reset.account.cash, 5000);
  assert.equal(reset.positions.length, 0);
  assert.equal(reset.trades.length, 0);
  assert.equal(reset.rounds.length, 0);
  const archived = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
  assert.equal(archived.trades[0].id, 'startup-trade-1');

  const again = storage.loadState(1700000003000);
  assert.equal(again.historyReset.requestId, storage.RESET_REQUEST_ID);
  assert.equal(again.account.cash, 5000);
  assert.equal(again.positions.length, 0);
  delete process.env.PERPS_STARTUP_RESET_ID;
});

test('legacy cross-hedge ledger is refused without the reset marker and archived when armed', () => {
  const state = storage.freshState(1700000003500, 5000, null);
  const archivePath = path.join(tempDir, 'archive',
    `perps-ledger-before-${storage.RESET_REQUEST_ID}.json`);
  fs.rmSync(archivePath, { force: true });
  state.strategyId = storage.LEGACY_STRATEGY_ID;
  state.historyReset.requestId = 'legacy-reset-marker';
  state.account.cash = 4780;
  state.positions = [{ id: 'legacy-position-1' }];
  state.trades = [{ id: 'legacy-trade-1' }];
  state.rounds = [{ id: 'legacy-round-1' }];
  storage.saveState(state);
  delete process.env.PERPS_STARTUP_RESET_ID;
  assert.throws(() => storage.loadState(1700000003600), /requires the approved one-time archive\/reset marker/i);

  process.env.PERPS_STARTUP_RESET_ID = storage.RESET_REQUEST_ID;
  const reset = storage.loadState(1700000003700);
  const archived = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
  assert.equal(reset.strategyId, storage.STRATEGY_ID);
  assert.equal(reset.historyReset.archived, true);
  assert.equal(reset.historyReset.previousOpenPositions, 1);
  assert.equal(reset.historyReset.previousTradeCount, 1);
  assert.equal(reset.historyReset.previousRoundCount, 1);
  assert.equal(reset.account.cash, 5000);
  assert.equal(reset.positions.length, 0);
  assert.equal(reset.trades.length, 0);
  assert.equal(reset.rounds.length, 0);
  assert.equal(archived.account.cash, 4780);
  assert.equal(archived.positions[0].id, 'legacy-position-1');
  delete process.env.PERPS_STARTUP_RESET_ID;
});

test('the deployed BTC/ETH grid ledger is archived before the martingale ledger starts', () => {
  const state = storage.freshState(1700000003900, 5000, null);
  const archivePath = path.join(tempDir, 'archive',
    `perps-ledger-before-${storage.RESET_REQUEST_ID}.json`);
  fs.rmSync(archivePath, { force: true });
  state.strategyId = storage.PREVIOUS_GRID_STRATEGY_ID;
  state.historyReset.requestId = 'previous-grid-ledger';
  state.account.cash = 4321;
  state.positions = [{ id: 'old-open-btc-position', baseAsset: 'BTC' }];
  state.trades = [{ id: 'old-btc-fill' }];
  state.rounds = [{ id: 'old-grid-round' }];
  storage.saveState(state);

  delete process.env.PERPS_STARTUP_RESET_ID;
  assert.throws(() => storage.loadState(1700000003950),
    /requires the approved one-time archive\/reset marker/i);

  process.env.PERPS_STARTUP_RESET_ID = storage.RESET_REQUEST_ID;
  const reset = storage.loadState(1700000004000);
  const archived = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
  assert.equal(reset.strategyId, storage.STRATEGY_ID);
  assert.equal(reset.account.startingCapital, 5000);
  assert.equal(reset.positions.length, 0);
  assert.equal(reset.trades.length, 0);
  assert.equal(reset.rounds.length, 0);
  assert.equal(reset.historyReset.previousOpenPositions, 1);
  assert.equal(archived.account.cash, 4321);
  assert.equal(archived.positions[0].id, 'old-open-btc-position');
  delete process.env.PERPS_STARTUP_RESET_ID;
});

test('loading an open round migrates its next add from 0.50% to 0.10%', () => {
  const state = storage.freshState(1700000004000, 5000, null);
  state.risk.pairSpreadStepPct = 0.005;
  state.currentRound = {
    id: 'round-live',
    status: 'OPEN',
    spreadAnchor: 4.85,
    spreadStepPct: 0.005,
    nextAddSpread: 4.845,
    trancheCounter: 1,
    tranches: [{ id: 'round-live-t1', spreadAtEntry: 4.85 }],
  };
  storage.saveState(state);

  const migrated = storage.loadState(1700000005000);
  assert.equal(migrated.risk.pairSpreadStepPct, 0.001);
  assert.equal(migrated.currentRound.spreadStepPct, 0.001);
  assert.ok(Math.abs(migrated.currentRound.nextAddSpread - 4.849) < 1e-12);

  migrated.currentRound.trancheCounter = 2;
  storage.saveState(migrated);
  const afterOneAdd = storage.loadState(1700000006000);
  assert.ok(Math.abs(afterOneAdd.currentRound.nextAddSpread - 4.848) < 1e-12);
});

test('a previously applied startup reset marker does not skip risk migration', () => {
  const state = storage.freshState(1700000007000, 5000, null);
  state.historyReset.requestId = storage.RESET_REQUEST_ID;
  state.risk.pairSpreadStepPct = 0.005;
  state.currentRound = {
    id: 'round-already-reset',
    status: 'OPEN',
    spreadAnchor: 4.85,
    spreadStepPct: 0.005,
    nextAddSpread: 4.845,
    trancheCounter: 1,
    tranches: [{ id: 'round-already-reset-t1', spreadAtEntry: 4.85 }],
  };
  storage.saveState(state);
  process.env.PERPS_STARTUP_RESET_ID = storage.RESET_REQUEST_ID;

  const migrated = storage.loadState(1700000008000);
  assert.equal(migrated.historyReset.requestId, storage.RESET_REQUEST_ID);
  assert.equal(migrated.risk.pairSpreadStepPct, 0.001);
  assert.equal(migrated.currentRound.spreadStepPct, 0.001);
  assert.ok(Math.abs(migrated.currentRound.nextAddSpread - 4.849) < 1e-12);
  delete process.env.PERPS_STARTUP_RESET_ID;
});

test.after(() => {
  delete process.env.PERPS_STARTUP_RESET_ID;
  fs.rmSync(tempDir, { recursive: true, force: true });
});
