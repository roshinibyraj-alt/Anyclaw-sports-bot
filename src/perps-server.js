'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PerpsPublicApi } = require('./perps-public-api');
const { ReferenceApi } = require('./reference-api');
const { TrendHedgeBot } = require('./trend-hedge-bot');
const { loadState, saveState, resetCurrentLedger } = require('./perps-storage');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const bot = new TrendHedgeBot({
  api: new PerpsPublicApi(),
  referenceApi: new ReferenceApi(),
  store: { load: loadState, save: saveState },
  intervalMs: Number(process.env.PERPS_SCAN_INTERVAL_MS || 15000),
});
const clients = new Set();
let cachedSnapshot = bot.buildSnapshot();

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function resetAuthorized(req) {
  const expected = process.env.PERPS_RESET_TOKEN;
  const received = req.headers['x-perps-reset-token'];
  if (!expected || typeof received !== 'string') return false;
  const expectedBytes = Buffer.from(expected);
  const receivedBytes = Buffer.from(received);
  return expectedBytes.length === receivedBytes.length
    && crypto.timingSafeEqual(expectedBytes, receivedBytes);
}

function publish(snapshot) {
  cachedSnapshot = snapshot;
  const frame = `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
  for (const client of clients) {
    try {
      client.write(frame);
    } catch {
      clients.delete(client);
    }
  }
}

function serveStatic(pathname, res) {
  const files = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  };
  const file = files[pathname];
  if (!file) return false;
  const fullPath = path.join(PUBLIC_DIR, file[0]);
  if (!fs.existsSync(fullPath)) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Dashboard assets are not ready.');
    return true;
  }
  res.writeHead(200, {
    'content-type': file[1],
    'cache-control': pathname === '/' || pathname === '/index.html'
      ? 'no-cache' : 'public, max-age=300',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(fullPath).pipe(res);
  return true;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && ['/api/health', '/api/healthz'].includes(url.pathname)) {
    return sendJson(res, 200, {
      ok: true,
      mode: 'PAPER_ONLY',
      strategyId: cachedSnapshot.strategy.id,
      status: cachedSnapshot.status,
      feedStatus: cachedSnapshot.market.feedStatus,
      referenceStatus: cachedSnapshot.market.referenceStatus,
      paused: cachedSnapshot.paused,
      updatedAt: cachedSnapshot.updatedAt,
      liveOrderSubmission: false,
    });
  }
  if (req.method === 'GET' && ['/api/snapshot', '/api/state'].includes(url.pathname)) {
    return sendJson(res, 200, cachedSnapshot);
  }
  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(cachedSnapshot)}\n\n`);
    clients.add(res);
    const heartbeat = setInterval(() => {
      try { res.write(': keep-alive\n\n'); } catch { clearInterval(heartbeat); clients.delete(res); }
    }, 20000);
    heartbeat.unref?.();
    req.on('close', () => {
      clearInterval(heartbeat);
      clients.delete(res);
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/perps/pause') {
    bot.setPaused(true);
    return sendJson(res, 200, { ok: true, paused: true, mode: 'PAPER_ONLY' });
  }
  if (req.method === 'POST' && url.pathname === '/api/perps/resume') {
    bot.setPaused(false);
    return sendJson(res, 200, { ok: true, paused: false, mode: 'PAPER_ONLY' });
  }
  if (req.method === 'POST' && url.pathname === '/api/perps/reset') {
    if (!resetAuthorized(req)) return sendJson(res, 404, { error: 'Not found.' });
    if (bot.busy) {
      return sendJson(res, 409, { error: 'Paper ledger is being updated; retry the reset shortly.' });
    }
    try {
      const result = resetCurrentLedger(bot.state);
      bot.state = result.state;
      bot.lastCurveAt = 0;
      bot.lastMetadataAt = 0;
      bot.lastErrorAt = 0;
      bot.emit();
      return sendJson(res, 200, {
        ok: true,
        mode: 'PAPER_ONLY',
        alreadyReset: result.alreadyReset,
        strategyId: bot.buildSnapshot().strategy.id,
        startingCapital: bot.state.account.startingCapital,
        cash: bot.state.account.cash,
        positions: bot.state.positions.length,
        trades: bot.state.trades.length,
        rounds: bot.state.rounds.length,
        historyReset: bot.state.historyReset,
      });
    } catch (error) {
      return sendJson(res, 500, { error: error.message || 'Paper ledger reset failed.' });
    }
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
    return sendJson(res, 405, { error: 'Only paper pause/resume controls are available.' });
  }
  if (req.method === 'GET' && serveStatic(url.pathname, res)) return;
  return sendJson(res, 404, { error: 'Not found.' });
});

server.headersTimeout = 15000;
server.requestTimeout = 15000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Anyclaw multi-asset perps simulator listening on port ${PORT}.`);
  console.log('Mode is PAPER_ONLY; no wallet signer or order-submission module is loaded.');
  bot.publish = publish;
  bot.initialize().then(() => {
    publish(bot.buildSnapshot());
    bot.start(publish);
  }).catch((error) => {
    console.error('Perps simulator startup error:', error?.message || error);
    bot.handleError(error);
    bot.start(publish);
  });
});

async function shutdown(signal) {
  console.log(`${signal} received; saving paper perps ledger.`);
  await bot.stop();
  for (const client of clients) {
    try { client.end(); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref?.();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (error) => {
  console.error('Unhandled async error:', error?.message || error);
});
process.on('uncaughtException', (error) => {
  console.error('Uncaught error:', error?.message || error);
  shutdown('uncaughtException');
});
