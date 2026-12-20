'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const {
  BtcVolatilityValueBot,
  STRATEGY,
  HISTORY_RESET_REQUEST_ID,
  PAPER_LEDGER_FILENAME,
  PREVIOUS_PAPER_LEDGER_FILENAMES,
} = require('./btc-last-trade-drop-bot');
const startServer = require('./server');

async function archivePreviousLedger(previousPath, requestId = HISTORY_RESET_REQUEST_ID) {
  try {
    const contents = await fs.promises.readFile(previousPath, 'utf8');
    const saved = JSON.parse(contents);
    const oldState = saved?.state || saved;
    const previousPositions = Array.isArray(oldState?.positions) ? oldState.positions : [];
    const archivePath = `${previousPath}.archive-${requestId}`;
    try {
      await fs.promises.copyFile(previousPath, archivePath, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return {
      requestId,
      archived: true,
      archiveName: path.basename(archivePath),
      previousStrategyId: oldState?.strategyId || null,
      previousTradeCount: Array.isArray(oldState?.trades) ? oldState.trades.length : 0,
      previousTradeCounter: Number(oldState?.tradeCounter) || 0,
      previousPositionRecordCount: previousPositions.length,
      previousOpenPositionCount: previousPositions.length,
      previousCash: Number(oldState?.account?.cash) || 0,
      at: Date.now(),
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {
        requestId,
        archived: false,
        archiveName: null,
        previousStrategyId: null,
        previousTradeCount: 0,
        previousTradeCounter: 0,
        previousPositionRecordCount: 0,
        previousOpenPositionCount: 0,
        previousCash: null,
        at: Date.now(),
        note: 'No legacy ledger was present at reset time.',
      };
    }
    throw new Error(`Could not archive the previous paper ledger: ${error.message || String(error)}`);
  }
}

async function startApplication({
  env = process.env,
  port = Number(env.PORT || 8080),
  store = null,
  bot = null,
  marketData = null,
  spotFeed = null,
  listen = true,
} = {}) {
  if (String(env.LIVE_TRADING || '').toLowerCase() === 'true') {
    throw new Error('Safety stop: the BTC binary strategy is paper-only; LIVE_TRADING must not be enabled.');
  }

  const railwayRuntime = Boolean(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID);
  const configuredPath = env.PAPER_LEDGER_PATH || env.PERPS_COPY_LEDGER_PATH;
  const stateDir = railwayRuntime
    ? '/data'
    : (configuredPath ? path.dirname(configuredPath) : (env.BOT_STATE_DIR || path.join(__dirname, '.data')));
  const resolvedStore = store || new PaperLedgerStore(
    path.join(stateDir, PAPER_LEDGER_FILENAME),
  );
  let resetMetadata = null;
  if (!store && fs.existsSync(resolvedStore.filePath)) {
    const saved = resolvedStore.load();
    const savedState = saved?.state || saved;
    if (savedState?.historyReset?.requestId !== HISTORY_RESET_REQUEST_ID) {
      resetMetadata = await archivePreviousLedger(resolvedStore.filePath, HISTORY_RESET_REQUEST_ID);
      await fs.promises.unlink(resolvedStore.filePath);
    }
  }
  if (!store && !fs.existsSync(resolvedStore.filePath) && !resetMetadata) {
    const previousLedgerPath = PREVIOUS_PAPER_LEDGER_FILENAMES
      .map((filename) => path.join(stateDir, filename))
      .find((candidate) => fs.existsSync(candidate));
    resetMetadata = previousLedgerPath
      ? await archivePreviousLedger(previousLedgerPath, HISTORY_RESET_REQUEST_ID)
      : {
        requestId: HISTORY_RESET_REQUEST_ID,
        archived: false,
        archiveName: null,
        previousStrategyId: null,
        previousTradeCount: 0,
        previousPositionRecordCount: 0,
        previousOpenPositionCount: 0,
        previousCash: null,
        at: Date.now(),
        note: 'No prior paper ledger was found to archive.',
      };
  }
  if (railwayRuntime && !fs.existsSync(stateDir)) {
    throw new Error(`BTC paper-history storage is unavailable at ${stateDir}.`);
  }

  const resolvedBot = bot || new BtcVolatilityValueBot({
    marketData: marketData || undefined,
    spotFeed: spotFeed || undefined,
    store: resolvedStore,
    historyReset: resetMetadata,
  });
  await resolvedBot.initialize();
  resolvedBot.start();
  const server = startServer(resolvedBot, port, { listen });

  console.log(`MODE: ${STRATEGY.mode} — ${STRATEGY.name}; no signing or real order placement.`);
  console.log(`[paper-state] using the volatility-value paper ledger ${resolvedStore.filePath}`);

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
    console.error('Fatal startup error:', error);
    process.exit(1);
  });
}

module.exports = { startApplication, archivePreviousLedger };
