'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'btc-supertrend-dashboard.html'));

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

function startServer(bot, port, { listen = true } = {}) {
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (request.method === 'GET' && ['/api/health', '/api/healthz'].includes(pathname)) {
      const state = bot.snapshot();
      const healthy = !['error', 'failed', 'stopped'].includes(String(state.status).toLowerCase());
      sendJson(response, healthy ? 200 : 503, {
        ok: healthy,
        mode: 'PAPER ONLY',
        status: state.status,
        now: state.now,
        strategyId: state.strategy?.id,
        feedStatus: state.marketFeed?.status || state.feed?.marketStatus,
        binanceStatus: state.feed?.status || state.binance?.status,
        signalTimeframe: state.strategy?.signalSource,
        currentTrend: state.supertrend?.currentTrend,
        liveOrderSubmission: false,
      });
      return;
    }
    if (request.method === 'GET' && ['/api/state', '/api/snapshot'].includes(pathname)) {
      sendJson(response, 200, bot.snapshot());
      return;
    }
    if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      response.end(INDEX_HTML);
      return;
    }
    if (pathname.startsWith('/api/')) {
      sendJson(response, 405, { error: 'Only read-only paper status endpoints are available.' });
      return;
    }
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('not found');
  });
  if (listen) {
    server.listen(port, '0.0.0.0', () => {
      console.log(`[dashboard] listening on :${port}`);
    });
  }
  return server;
}

module.exports = startServer;
