'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const BtcEntryZoneBot = require('./btc-entry-zone-bot');
const startServer = require('./server');
const marketData = require('./wick-market-data');
const adaptiveReplaySeed = require('./adaptive-switch-replay-seed.json');

const PREVIOUS_STRATEGY_IDS = new Set([
  'anyclaw-btc5m-10s-opposite-band-025-045-market-buys-paper-v1',
  'anyclaw-btc5m-10s-band-025-045-market-buys-paper-v1',
  'anyclaw-btc5m-reversed-side-market-buys-paper-v5',
  'anyclaw-btc5m-reversed-side-timed-expensive-15s-paper-v4',
  'anyclaw-btc5m-timed-expensive-side-15s-paper-v3',
]);
const HISTORY_RESET_REQUEST_ID = 'anyclaw-btc5m-adaptive-side-switch-reset-20270102-v1';
const ACTIVE_LEDGER_NAME = 'anyclaw-btc5m-10s-band-025-045-paper-v1.json';
const PREVIOUS_LEDGER_NAMES = [
  'anyclaw-btc5m-reversed-side-market-buys-paper-v5.json',
  'anyclaw-btc5m-reversed-side-timed-expensive-15s-paper-v4.json',
  'anyclaw-btc5m-timed-expensive-side-15s-paper-v3.json',
  'anyclaw-btc5m-round-50-dynamic-v1.json',
];

async function archivePreviousLedger(sourcePath, requestId = 'paper-ledger-archive', now = Date.now()) {
  const resolvedPath = path.resolve(sourcePath);
  const previous = JSON.parse(await fs.promises.readFile(resolvedPath, 'utf8'));
  const state = previous.state || previous;
  const trades = Array.isArray(state.trades) ? state.trades : [];
  const positions = Array.isArray(state.positions) ? state.positions : [];
  const archiveName = `${path.basename(resolvedPath)}.archive-${String(requestId).replace(/[^a-zA-Z0-9_-]/g, '-')}-${now}.json`;
  const archivePath = path.join(path.dirname(resolvedPath), archiveName);
  await fs.promises.copyFile(resolvedPath, archivePath, fs.constants.COPYFILE_EXCL);
  return {
    archived: true,
    archiveName,
    previousTradeCount: trades.length,
    previousOpenPositionCount: positions.filter((position) => {
      const status = String(position.status || '').toUpperCase();
      return !status || ['OPEN', 'EXIT_PENDING', 'PENDING_RESOLUTION'].includes(status);
    }).length,
    previousPositionRecordCount: positions.length,
    previousCash: Number(state.account?.cash) || 0,
    previousStrategyId: state.strategyId || null,
    requestId,
    at: now,
  };
}

async function startApplication({
  env = process.env,
  port = Number(env.PORT || 8080),
  api = marketData,
  store = null,
  bot = null,
  listen = true,
} = {}) {
  if (String(env.LIVE_TRADING || '').toLowerCase() === 'true') {
    throw new Error('Safety stop: paper-only; LIVE_TRADING must not be enabled.');
  }
  const railwayRuntime = Boolean(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID);
  const stateDir = path.resolve(env.DATA_DIR || (railwayRuntime
    ? '/data' : (env.BOT_STATE_DIR || path.join(__dirname, '.data'))));
  await fs.promises.mkdir(stateDir, { recursive: true });
  const ledgerPath = path.resolve(env.BTC_ROUND50_LEDGER_PATH
    || path.join(stateDir, ACTIVE_LEDGER_NAME));
  const resolvedStore = store || new PaperLedgerStore(ledgerPath);
  const saved = !bot ? resolvedStore.load?.() : null;
  let historyReset = null;
  if (saved && saved.strategyId !== BtcEntryZoneBot.STRATEGY.id) {
    if (!PREVIOUS_STRATEGY_IDS.has(saved.strategyId) || !resolvedStore.filePath) {
      throw new Error('The saved paper history is not the expected prior strategy; it was left untouched.');
    }
    historyReset = await archivePreviousLedger(resolvedStore.filePath, HISTORY_RESET_REQUEST_ID);
    await fs.promises.unlink(resolvedStore.filePath);
    console.log(`[paper-state] archived prior strategy to ${historyReset.archiveName}; `
      + 'starting a fresh adaptive 10-second band-entry ledger with replay-seeded paper P&L.');
  } else if (!bot && !saved) {
    for (const previousName of PREVIOUS_LEDGER_NAMES) {
      const candidatePath = path.join(stateDir, previousName);
      try {
        const previousPayload = JSON.parse(await fs.promises.readFile(candidatePath, 'utf8'));
        const previousState = previousPayload.state || previousPayload;
        if (!PREVIOUS_STRATEGY_IDS.has(previousState.strategyId)) {
          throw new Error('The prior paper ledger does not match a known Anyclaw strategy; it was left untouched.');
        }
        historyReset = await archivePreviousLedger(candidatePath, HISTORY_RESET_REQUEST_ID);
        console.log(`[paper-state] archived prior history to ${historyReset.archiveName}; `
          + `${historyReset.previousTradeCount} trades, ${historyReset.previousOpenPositionCount} open positions.`);
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  const resolvedBot = bot || new BtcEntryZoneBot({
    marketData: api,
    store: resolvedStore,
    historyReset,
    replaySeed: adaptiveReplaySeed,
  });

  await resolvedBot.initialize();
  const server = startServer(resolvedBot, port, { listen });
  resolvedBot.start();
  console.log(`MODE: PAPER ONLY — ${BtcEntryZoneBot.STRATEGY.name}; no live order submission.`);
  console.log(`[paper-state] ledger ${ledgerPath}; replay-seeded $10,000 paper account baseline.`);

  const shutdown = async () => {
    try {
      await resolvedBot.stopAndFlush();
    } catch (error) {
      console.error(`[paper-state] final save failed: ${error.message || String(error)}`);
    }
    if (server.listening) server.close(() => process.exit(0));
    else process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return { bot: resolvedBot, server };
}

if (require.main === module) {
  startApplication().catch((error) => {
    console.error('Fatal Anyclaw BTC paper bot startup error:', error);
    process.exit(1);
  });
}

module.exports = { archivePreviousLedger, startApplication };
