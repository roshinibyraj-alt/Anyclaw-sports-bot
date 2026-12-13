'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LEGACY_STRATEGY_IDS = new Set([
  'anyclaw-btc-martingale-50x-v1',
  'anyclaw-trend-cross-hedge-v1',
  'anyclaw-btc-eth-spot-grid-v1',
]);

function strategyIdOf(ledger) {
  return ledger?.strategyId || ledger?.snapshot?.strategy?.id || null;
}

function archivePreviousLedger({ ledgerPath, archiveDirectory, requestId }) {
  if (!fs.existsSync(ledgerPath)) return { ledger: null, archivePath: null };

  let ledger;
  try {
    ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  } catch (error) {
    throw new Error(`The existing paper ledger is unreadable; refusing to replace it: ${error.message}`);
  }

  const strategyId = strategyIdOf(ledger);
  if (!LEGACY_STRATEGY_IDS.has(strategyId)) {
    throw new Error(`Unexpected existing ledger strategy "${strategyId || 'unknown'}"; refusing to archive or reset it.`);
  }

  fs.mkdirSync(archiveDirectory, { recursive: true });
  const timestamp = Date.now();
  const baseName = `ledger-before-${requestId}-${timestamp}`;
  let archivePath = path.join(archiveDirectory, `${baseName}.json`);
  let suffix = 1;
  while (fs.existsSync(archivePath)) {
    archivePath = path.join(archiveDirectory, `${baseName}-${suffix++}.json`);
  }

  const temporaryPath = `${archivePath}.${process.pid}.tmp`;
  fs.copyFileSync(ledgerPath, temporaryPath);
  fs.renameSync(temporaryPath, archivePath);
  return { ledger, archivePath };
}

async function preparePaperLedger({
  bot,
  store,
  strategyId,
  requestId,
  legacyLedgerPath,
  archiveDirectory,
}) {
  const current = store.load();
  if (current) {
    if (current.strategyId !== strategyId || current.historyResetRequestId !== requestId) {
      throw new Error('The active paper ledger does not match this strategy reset; refusing to overwrite it.');
    }
    bot.restoreLedger(current);
    await bot.flushLedger();
    return { status: 'restored', archivePath: current.ledgerReset?.archiveFile || null };
  }

  const archived = archivePreviousLedger({
    ledgerPath: legacyLedgerPath,
    archiveDirectory,
    requestId,
  });
  bot.resetPaperHistory(archived.ledger, archived.archivePath, requestId);
  await bot.flushLedger();
  return {
    status: archived.ledger ? 'reset' : 'fresh',
    archivePath: archived.archivePath,
    archivedStrategyId: strategyIdOf(archived.ledger),
  };
}

module.exports = {
  LEGACY_STRATEGY_IDS,
  strategyIdOf,
  archivePreviousLedger,
  preparePaperLedger,
};
