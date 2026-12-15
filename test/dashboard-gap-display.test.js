'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const dashboard = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'btc-hedge-dashboard.html'),
  'utf8',
);

test('BTC dashboard presents the fixed gap and a simplified mobile-first layout', () => {
  assert.match(dashboard, /BTC \$250 Strategy/);
  assert.match(dashboard, /Fixed gap/);
  assert.match(dashboard, /id="activeGap"/);
  assert.match(dashboard, /no volatility feed/);
  assert.match(dashboard, /data-label="Fill price"/);
  assert.match(dashboard, /@media\(max-width:560px\)/);
  assert.match(dashboard, /font-weight:950/);
  assert.match(dashboard, /close the old side, then open/i);
  assert.doesNotMatch(dashboard, /blocked by cost gate|frozen target|Pause when costs dominate/);
  assert.doesNotMatch(dashboard, /candidateGap|latestRange|rolling 15-minute/);
});

test('BTC dashboard renders fixed-gap state and paper-only advisory information', async () => {
  const elements = new Map(
    [...dashboard.matchAll(/\bid="([^"]+)"/g)]
      .map((match) => [match[1], { textContent: '', innerHTML: '', className: '' }]),
  );
  const state = {
    mode: 'PAPER ONLY',
    status: 'running',
    statusMessage: 'btc-round-test · DIRECTIONAL',
    now: 2000,
    updatedAt: 2000,
    account: { startingCapital: 5000, equity: 5000, closedNetEquity: 5000 },
    strategy: { fixedGapUsd: 250, executionSource: 'test' },
    market: {
      mark: 48000,
      markAt: 2000,
    },
    round: {
      id: 'btc-round-test',
      status: 'ACTIVE',
      phase: 'DIRECTIONAL',
      anchorPrice: 48000,
      gapUsd: 250,
      gapUpdatedAt: 2000,
      upperTrigger: 48250,
      lowerTrigger: 47750,
      activeDirection: 'LONG',
      activeUnits: 2,
      targetPrice: 48250,
      reversalPrice: 47750,
      tradingPaused: false,
      costCheck: { viable: false, grossTargetPnl: 1.32, estimatedCosts: 9.73 },
      liveNetPnl: -5,
      requiredNetProfit: 100,
      fees: 1,
      fundingPnl: 0,
      lastDecision: 'Fixed $250 gap remains active; cost estimate is advisory only.',
    },
    positions: [],
    trades: [],
    events: [],
  };
  const script = dashboard.match(/<script>([\s\S]*?)<\/script>/)[1];

  runInNewContext(script, {
    document: { getElementById: (id) => elements.get(id) || null },
    fetch: async () => ({ ok: true, json: async () => state }),
    setInterval: () => 0,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(elements.get('activeGap').textContent, '$250.00 FIXED');
  assert.match(elements.get('activeGapMeta').textContent, /no volatility feed/);
  assert.match(elements.get('roundReason').textContent, /Fixed \$250 BTC moves/);
  assert.match(elements.get('roundDecision').textContent, /advisory/);
});
