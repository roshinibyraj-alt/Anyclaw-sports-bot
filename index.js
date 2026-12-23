'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PaperLedgerStore = require('./paper-ledger-store');
const { PerpsPublicApi } = require('./perps-public-api');
const BinancePerps15mFeed = require('./binance-perps-15m-feed');
const PerpsExhaustionBot = require('./perps-exhaustion-bot');
const startServer = require('./server');

async function archivePreviousLedger(sourcePath, requestId = 'paper-ledger-archive') {
  const resolvedPath = path.resolve(sourcePath);
  const previous = JSON.parse(await fs.promises.readFile(resolvedPath, 'utf8'));
  const state = previous.state || previous;
  const trades = Array.isArray(state.trades) ? state.trades : [];
  const positions = Array.isArray(state.positions) ? state.positions : [];
  const archiveName = `${path.basename(resolvedPath)}.archive-${String(requestId).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const archivePath = path.join(path.dirname(resolvedPath), archiveName);
  await fs.promises.copyFile(resolvedPath, archivePath, fs.constants.COPYFILE_EXCL);
  return {
    archived: true,
    archiveName,
    previousTradeCount: trades.length,
    previousOpenPositionCount: positions.length,
    previousPositionRecordCount: positions.length,
    previousCash: Number(state.account?.cash) || 0,
    requestId,
  };
}

async function startApplication({
  env = process.env,
  port = Number(env.PORT || 8080),
  api = null,
  binanceFeed = null,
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
  const ledgerPath = path.resolve(env.PERPS_EXHAUSTION_LEDGER_PATH
    || path.join(stateDir, 'anyclaw-perps-exhaustion-15m-ledger-v1.json'));
  const resolvedStore = store || new PaperLedgerStore(ledgerPath);
  const resolvedApi = api || new PerpsPublicApi({
    baseUrl: env.POLYMARKET_PERPS_API_URL || undefined,
  });
  const resolvedBinanceFeed = binanceFeed || new BinancePerps15mFeed();
  const resolvedBot = bot || new PerpsExhaustionBot({
    api: resolvedApi,
    binanceFeed: resolvedBinanceFeed,
    store: resolvedStore,
    pollIntervalMs: Number(env.PERPS_SCAN_INTERVAL_MS || 2000),
    resetId: env.PERPS_EXHAUSTION_RESET_ID,
  });

  await resolvedBot.initialize();
  const server = startServer(resolvedBot, port, { listen });
  resolvedBot.start();
  console.log(`MODE: PAPER ONLY — ${PerpsExhaustionBot.STRATEGY.name}; no live order submission.`);
  console.log(`[paper-state] dedicated ledger ${ledgerPath}; existing binary-market history remains separate.`);

  const shutdown = async () => {
    try {
      await resolvedBot.stop();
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
    console.error('Fatal perps exhaustion startup error:', error);
    process.exit(1);
  });
}

module.exports = { archivePreviousLedger, startApplication };
