'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const BtcRestingLimitsBot = require('./btc-resting-limits-bot');
const startServer = require('./server');
const marketData = require('./wick-market-data');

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
  const ledgerPath = path.resolve(env.BTC_RESTING_LEDGER_PATH
    || path.join(stateDir, 'anyclaw-btc5m-resting-limits-v1.json'));
  const previousLedgerPath = path.join(stateDir, 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1.json');
  const resolvedStore = store || new PaperLedgerStore(ledgerPath);
  let historyReset = null;
  // A missing new ledger means this is the first start: archive the previous strategy once.
  if (!bot && !resolvedStore.load?.()) {
    try {
      historyReset = await archivePreviousLedger(previousLedgerPath, 'resting-limits-reset');
      console.log(`[paper-state] archived previous history to ${historyReset.archiveName}; `
        + `${historyReset.previousTradeCount} trades, ${historyReset.previousOpenPositionCount} open positions.`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const resolvedBot = bot || new BtcRestingLimitsBot({
    marketData: api,
    store: resolvedStore,
    historyReset,
  });

  await resolvedBot.initialize();
  const server = startServer(resolvedBot, port, { listen });
  resolvedBot.start();
  console.log(`MODE: PAPER ONLY — ${BtcRestingLimitsBot.STRATEGY.name}; no live order submission.`);
  console.log(`[paper-state] ledger ${ledgerPath}; $10,000 per strategy.`);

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
    console.error('Fatal BTC resting-limit paper bot startup error:', error);
    process.exit(1);
  });
}

module.exports = { archivePreviousLedger, startApplication };
