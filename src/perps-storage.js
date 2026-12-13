'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
// Keep the state file path stable so the approved migration can archive the existing ledger.
const STRATEGY_ID = 'anyclaw-btc-martingale-50x-v1';
const LEGACY_STRATEGY_ID = 'anyclaw-trend-cross-hedge-v1';
const PREVIOUS_GRID_STRATEGY_ID = 'anyclaw-btc-eth-spot-grid-v1';
const LEGACY_STRATEGY_IDS = [LEGACY_STRATEGY_ID, PREVIOUS_GRID_STRATEGY_ID];
const RESET_REQUEST_ID = 'anyclaw-btc-martingale-reset-20261213-v1';
const RESET_STARTING_CAPITAL = 5000;
const DEFAULT_PAIR_SPREAD_STEP_PCT = 0.001;
const DEFAULT_LEGACY_WALLET = '0xeebde7a0e019a63e6b476eb425505b7b3e6eba30';

function startingCapital() {
  const configured = Number(process.env.PERPS_START_BALANCE || 5000);
  return Number.isFinite(configured) && configured >= 100 ? configured : 5000;
}

function freshState(now = Date.now(), capital = startingCapital(), archive = null) {
  return {
    schemaVersion: 1,
    strategyId: STRATEGY_ID,
    createdAt: now,
    updatedAt: now,
    status: 'starting',
    statusMessage: 'Waiting for a fresh Polymarket BTC Perps mark.',
    paused: false,
    account: {
      startingCapital: capital,
      cash: capital,
      realizedPnl: 0,
      fees: 0,
      fundingPnl: 0,
      peakEquity: capital,
      maxDrawdown: 0,
    },
    market: {
      asOf: null,
      referenceAsOf: null,
      feedStatus: 'waiting',
      referenceStatus: 'waiting',
      assets: {},
      spot: {},
      instruments: {},
    },
    execution: {
      mode: 'PAPER_ONLY',
      orderModel: 'Paper IOC marketable-limit sweeps of visible Polymarket Perps depth',
      feeStatus: 'waiting',
      feeSchedule: [],
      feeEstimates: {},
      lastError: null,
      latencyMs: null,
      configuredLeverage: {},
      lastBooks: {},
    },
    risk: {
      initialMarginPct: 0.01,
      gridStepPct: 0.005,
      gridUnitMarginUsd: 100,
      gridLeverage: 50,
      maxAddsPerLeg: 6,
      roundNetTargetPct: 0.01,
      roundNetTargetUsd: null,
      roundNetTargetBasis: 'FILLED_MARGIN',
      initialMarginUseCapPct: 0.8,
      shockUsd: 10000,
      shockWindow: '1 hour',
      shockLossCapPct: 0.8,
      pairEntryStressCapPct: 0.8,
      pairTrancheStressPct: 0.08,
      maxPairTranches: 10,
      marginMode: 'CROSS',
      pairSpreadStepPct: DEFAULT_PAIR_SPREAD_STEP_PCT,
      pairProfitCostMultiple: 2,
      currentStressLoss: 0,
      currentStressLossPct: 0,
      stressStatus: 'waiting',
      maxGrossLeverage: 2,
      dailyStopPct: 0.01,
      takeProfitR: 2,
      hedgeFraction: 0.5,
      maxTotalEntries: 7,
      maxMarginUsePct: 0.8,
      martingaleAdverseStepPct: 0.005,
      martingaleTakeProfitPct: 0.01,
    },
    strategyRuntime: { nextDirection: 'LONG', cycleCounter: 0 },
    positions: [],
    trades: [],
    rounds: [],
    signals: [],
    events: [],
    equityCurve: [{ at: now, equity: capital, settledEquity: capital }],
    tradeCounter: 0,
    roundCounter: 0,
    currentRound: null,
    historyReset: {
      requestId: RESET_REQUEST_ID,
      archived: Boolean(archive?.archived),
      archiveFile: archive?.fileName || null,
      archivedAt: archive?.archivedAt || null,
      previousOpenPositions: archive?.openPositions ?? null,
      previousTradeCount: archive?.tradeCount ?? null,
      previousRoundCount: archive?.roundCount ?? null,
      previousStartingBalance: archive?.startingBalance ?? null,
      at: now,
    },
    persistence: { enabled: true, error: null, lastSavedAt: null },
  };
}

function statePath() {
  return path.join(DATA_DIR, 'perps-trend-cross-hedge-v1.json');
}

function legacyPath(wallet = process.env.SOURCE_WALLET || DEFAULT_LEGACY_WALLET) {
  const suffix = String(wallet).trim().toLowerCase().replace(/^0x/, '');
  return path.join(DATA_DIR, `state-${suffix}.json`);
}

function archiveLegacyLedger() {
  const source = legacyPath();
  if (!fs.existsSync(source)) return { archived: false, fileName: null };
  const archiveDir = path.join(DATA_DIR, 'archive');
  fs.mkdirSync(archiveDir, { recursive: true });
  const fileName = 'legacy-wallet-copy-ledger.json';
  const destination = path.join(archiveDir, fileName);
  const temporary = `${destination}.${process.pid}.tmp`;
  let summary = {};
  try {
    const saved = JSON.parse(fs.readFileSync(source, 'utf8'));
    summary = {
      startingBalance: Number(saved?.paper?.startingBalance) || null,
      openPositions: Object.values(saved?.paper?.positions || {})
        .filter((position) => position?.status === 'open' && Number(position?.shares) > 0).length,
    };
  } catch {
    // The byte-for-byte archive below remains the source of truth if parsing fails.
  }
  fs.copyFileSync(source, temporary);
  fs.renameSync(temporary, destination);
  return {
    archived: true,
    fileName: `archive/${fileName}`,
    archivedAt: new Date().toISOString(),
    ...summary,
  };
}

function archiveCurrentLedger(state) {
  const source = statePath();
  const archiveDir = path.join(DATA_DIR, 'archive');
  const fileName = `perps-ledger-before-${RESET_REQUEST_ID}.json`;
  const destination = path.join(archiveDir, fileName);
  fs.mkdirSync(archiveDir, { recursive: true });

  if (!fs.existsSync(destination)) {
    const temporary = `${destination}.${process.pid}.tmp`;
    fs.copyFileSync(source, temporary);
    fs.renameSync(temporary, destination);
  }

  return {
    archived: true,
    fileName: `archive/${fileName}`,
    archivedAt: fs.statSync(destination).mtime.toISOString(),
    openPositions: Array.isArray(state.positions) ? state.positions.length : 0,
    tradeCount: Array.isArray(state.trades) ? state.trades.length : 0,
    roundCount: Array.isArray(state.rounds) ? state.rounds.length : 0,
    startingBalance: Number(state.account?.startingCapital) || null,
  };
}

function resetCurrentLedger(state, now = Date.now()) {
  if (!validateState(state)) {
    throw new Error('Saved perps ledger is invalid; refusing to reset it.');
  }
  if (state.strategyId === STRATEGY_ID
    && state.historyReset?.requestId === RESET_REQUEST_ID) {
    return { state, alreadyReset: true };
  }

  const archive = archiveCurrentLedger(state);
  const reset = freshState(now, RESET_STARTING_CAPITAL, archive);
  saveState(reset);
  return { state: reset, alreadyReset: false };
}

function validateState(state) {
  return Boolean(state && state.schemaVersion === 1
    && [STRATEGY_ID, ...LEGACY_STRATEGY_IDS].includes(state.strategyId)
    && state.account && Array.isArray(state.positions) && Array.isArray(state.trades)
    && Array.isArray(state.rounds) && state.risk);
}

function migratePairSpreadStep(state) {
  let changed = false;
  if (Number(state.risk.pairSpreadStepPct) !== DEFAULT_PAIR_SPREAD_STEP_PCT) {
    state.risk.pairSpreadStepPct = DEFAULT_PAIR_SPREAD_STEP_PCT;
    changed = true;
  }

  const round = state.currentRound;
  if (round?.status === 'OPEN') {
    if (Number(round.spreadStepPct) !== DEFAULT_PAIR_SPREAD_STEP_PCT) {
      round.spreadStepPct = DEFAULT_PAIR_SPREAD_STEP_PCT;
      changed = true;
    }
    const anchor = Number(round.spreadAnchor);
    if (Number.isFinite(anchor)) {
      const usedTranches = Math.max(
        1,
        Math.floor(Number(round.trancheCounter)
          || (Array.isArray(round.tranches) ? round.tranches.length : 0)),
      );
      const nextAddSpread = anchor - DEFAULT_PAIR_SPREAD_STEP_PCT * usedTranches;
      if (!Number.isFinite(Number(round.nextAddSpread))
        || Math.abs(Number(round.nextAddSpread) - nextAddSpread) > 1e-12) {
        round.nextAddSpread = nextAddSpread;
        changed = true;
      }
    }
  }

  if (changed) saveState(state);
  return state;
}

function loadState(now = Date.now()) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = statePath();
  if (fs.existsSync(file)) {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!validateState(state)) {
      throw new Error('Saved perps ledger does not match the active strategy; refusing to overwrite it.');
    }
    if (LEGACY_STRATEGY_IDS.includes(state.strategyId)
      && process.env.PERPS_STARTUP_RESET_ID !== RESET_REQUEST_ID) {
      throw new Error('Legacy strategy ledger requires the approved one-time archive/reset marker; refusing to load it into the new BTC martingale engine.');
    }
    const current = process.env.PERPS_STARTUP_RESET_ID === RESET_REQUEST_ID
      ? resetCurrentLedger(state, now).state : state;
    if (current.strategyId !== STRATEGY_ID) {
      throw new Error('Strategy ledger migration did not complete; refusing to start the BTC martingale engine.');
    }
    return migratePairSpreadStep(current);
  }
  const archive = archiveLegacyLedger();
  return freshState(now, startingCapital(), archive);
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const destination = statePath();
  const temporary = `${destination}.${process.pid}.tmp`;
  state.updatedAt = Date.now();
  fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temporary, destination);
  state.persistence.lastSavedAt = state.updatedAt;
}

module.exports = {
  DATA_DIR,
  STRATEGY_ID,
  LEGACY_STRATEGY_ID,
  PREVIOUS_GRID_STRATEGY_ID,
  LEGACY_STRATEGY_IDS,
  RESET_REQUEST_ID,
  RESET_STARTING_CAPITAL,
  freshState,
  statePath,
  legacyPath,
  archiveLegacyLedger,
  resetCurrentLedger,
  migratePairSpreadStep,
  validateState,
  loadState,
  saveState,
};
