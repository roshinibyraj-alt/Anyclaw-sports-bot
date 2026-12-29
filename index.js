'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const BtcSupertrendFlipBot = require('./btc-supertrend-flip-bot');
const BinanceTenSecondCandleFeed = require('./binance-10s-candle-feed');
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
  binanceFeed = null,
  indicatorFeed = null,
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
  const ledgerPath = path.resolve(env.BTC_SUPERTREND_LEDGER_PATH
    || path.join(stateDir, 'anyclaw-btc5m-supertrend-opposite-flip-paper-v1.json'));
  const resolvedStore = store || new PaperLedgerStore(ledgerPath);
  const existingLedger = resolvedStore.load?.();
  const legacyPerpsLedgerPath = path.resolve(env.PERPS_EXHAUSTION_LEDGER_PATH
    || path.join(stateDir, 'anyclaw-perps-exhaustion-15m-ledger-v1.json'));
  let historyReset = existingLedger?.historyReset || null;
  if (!bot && existingLedger
    && existingLedger.historyReset?.requestId !== BtcSupertrendFlipBot.RESET_REQUEST_ID) {
    historyReset = await archivePreviousLedger(
      ledgerPath,
      BtcSupertrendFlipBot.RESET_REQUEST_ID,
      Date.now(),
    );
    console.log(`[paper-state] archived active BTC history to ${historyReset.archiveName}; `
      + `${historyReset.previousTradeCount} trades, ${historyReset.previousOpenPositionCount} open positions.`);
  }
  if (!existingLedger && !bot) {
    try {
      historyReset = await archivePreviousLedger(
        legacyPerpsLedgerPath,
        BtcSupertrendFlipBot.RESET_REQUEST_ID,
        Date.now(),
      );
      console.log(`[paper-state] archived legacy perps history to ${historyReset.archiveName}; `
        + `${historyReset.previousTradeCount} trades, ${historyReset.previousOpenPositionCount} open positions.`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      historyReset = {
        requestId: BtcSupertrendFlipBot.RESET_REQUEST_ID,
        archived: false,
        archiveName: null,
        previousStrategyId: null,
        previousTradeCount: 0,
        previousPositionRecordCount: 0,
        previousOpenPositionCount: 0,
        previousCash: null,
        at: Date.now(),
        note: 'No legacy perps ledger file was present at release startup.',
      };
    }
  }
  const resolvedIndicatorFeed = indicatorFeed || binanceFeed || new BinanceTenSecondCandleFeed();
  const resolvedBot = bot || new BtcSupertrendFlipBot({
    marketData: api,
    indicatorFeed: resolvedIndicatorFeed,
    store: resolvedStore,
    historyReset,
    pollIntervalMs: Number(env.BTC_SUPERTREND_POLL_INTERVAL_MS || 500),
  });

  await resolvedBot.initialize();
  const server = startServer(resolvedBot, port, { listen });
  resolvedBot.start();
  console.log(`MODE: PAPER ONLY — ${BtcSupertrendFlipBot.STRATEGY.name}; no live order submission.`);
  console.log(`[paper-state] BTC five-minute ledger ${ledgerPath}; starting capital $10,000.`);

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
    console.error('Fatal BTC Supertrend paper bot startup error:', error);
    process.exit(1);
  });
}

module.exports = { archivePreviousLedger, startApplication };
