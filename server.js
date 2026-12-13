'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const BtcOneMinutePatternBot = require('./src/btc-one-minute-pattern-bot');
const PaperLedgerStore = require('./src/paper-ledger-store');
const { preparePaperLedger } = require('./src/ledger-migration');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const LEDGER_PATH = path.resolve(process.env.PAPER_LEDGER_PATH
  || path.join(DATA_DIR, 'btc-one-minute-pattern-ledger-v1.json'));
const LEGACY_LEDGER_PATH = path.resolve(process.env.PAPER_LEGACY_LEDGER_PATH
  || path.join(DATA_DIR, 'perps-trend-cross-hedge-v1.json'));
const ARCHIVE_DIR = path.join(DATA_DIR, 'archive');
const DASHBOARD_PATH = path.join(__dirname, 'public', 'btc-one-minute-pattern-dashboard.html');

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function createServer(bot, dashboard) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && ['/api/health', '/api/healthz'].includes(url.pathname)) {
      const snapshot = bot.snapshot();
      const healthy = snapshot.status !== 'ERROR' && snapshot.status !== 'blocked_or_error';
      return sendJson(res, healthy ? 200 : 503, {
        ok: healthy,
        mode: 'PAPER',
        strategyId: snapshot.strategy.id,
        status: snapshot.status,
        marketStatus: snapshot.markets?.['5m']?.status || 'waiting',
        liveOrderSubmission: false,
        updatedAt: snapshot.now,
      });
    }
    if (req.method === 'GET' && ['/api/state', '/api/snapshot'].includes(url.pathname)) {
      return sendJson(res, 200, bot.snapshot());
    }
    if (req.method === 'GET' && ['/', '/index.html'].includes(url.pathname)) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return res.end(dashboard);
    }
    if (url.pathname.startsWith('/api/')) {
      return sendJson(res, 405, { error: 'Only read-only paper status endpoints are available.' });
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found.');
  });
}

async function main() {
  if (process.env.LIVE_TRADING === 'true') {
    throw new Error('This strategy is paper-only; live trading is not supported.');
  }
  if (!fs.existsSync(DASHBOARD_PATH)) throw new Error('The paper dashboard file is missing.');

  const store = new PaperLedgerStore(LEDGER_PATH);
  const bot = new BtcOneMinutePatternBot({ ledgerStore: store });
  const migration = await preparePaperLedger({
    bot,
    store,
    strategyId: BtcOneMinutePatternBot.STRATEGY.id,
    requestId: BtcOneMinutePatternBot.RESET_REQUEST_ID,
    legacyLedgerPath: LEGACY_LEDGER_PATH,
    archiveDirectory: ARCHIVE_DIR,
  });
  const dashboard = fs.readFileSync(DASHBOARD_PATH);
  const server = createServer(bot, dashboard);

  bot.start();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '0.0.0.0', resolve);
  });

  console.log(`Anyclaw BTC 5-minute candle-pattern paper bot listening on port ${PORT}.`);
  console.log(`Strategy ${BtcOneMinutePatternBot.STRATEGY.id}; ledger ${migration.status}; live orders disabled.`);
  if (migration.archivePath) console.log(`Previous ledger archived at ${migration.archivePath}.`);

  let stopping = false;
  const shutdown = async signal => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received; saving the BTC paper ledger.`);
    bot.stop();
    try {
      await bot.flushLedger();
    } catch (error) {
      console.error('Paper ledger save failed:', error?.message || error);
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref?.();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch(error => {
  console.error('Fatal paper bot startup error:', error?.message || error);
  process.exitCode = 1;
});
