'use strict';

const $ = selector => document.querySelector(selector);
let latestSnapshot = null;
let resizeObserver = null;

const money = (value, digits = 2) => {
  const number = Number(value);
  return Number.isFinite(number)
    ? number.toLocaleString(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits })
    : '—';
};

const price = value => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0
    ? number.toLocaleString(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : '—';
};

const quantity = value => {
  const number = Number(value);
  return Number.isFinite(number) ? `${number.toFixed(5)} BTC` : '—';
};

const signedClass = value => Number(value) > 0 ? 'positive' : Number(value) < 0 ? 'negative' : '';

function setText(selector, value, className) {
  const element = $(selector);
  if (!element) return;
  element.textContent = value ?? '—';
  if (className !== undefined) {
    element.classList.remove('positive', 'negative');
    if (className) element.classList.add(className);
  }
}

function dateTime(value) {
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return '—';
  return new Date(milliseconds).toLocaleString([], {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

function addNode(parent, tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  parent.appendChild(node);
  return node;
}

function renderHistory(cycles) {
  const container = $('#cycleHistory');
  container.replaceChildren();
  const closed = Array.isArray(cycles) ? cycles.filter(cycle => cycle.status === 'CLOSED') : [];
  setText('#closedCount', `${closed.length} ${closed.length === 1 ? 'cycle' : 'cycles'}`);
  if (!closed.length) {
    addNode(container, 'p', 'empty-state', 'No completed cycles yet.');
    return;
  }
  for (const cycle of closed.slice(0, 8)) {
    const row = addNode(container, 'div', 'history-row');
    const info = addNode(row, 'div', 'history-main');
    addNode(info, 'strong', '', `${cycle.direction || 'BTC'} · ${Number(cycle.entryCount) || 0} entries`);
    addNode(info, 'span', '', `${dateTime(cycle.closedAt)} · Avg ${price(cycle.averageEntryPrice)} · Exit ${price(cycle.exitPrice)}`);
    addNode(row, 'div', `history-result ${signedClass(cycle.netPnl)}`, money(cycle.netPnl));
  }
}

function renderTrades(trades) {
  const container = $('#tradeHistory');
  container.replaceChildren();
  const rows = Array.isArray(trades) ? trades.slice(0, 12) : [];
  setText('#tradeCount', `${rows.length} recent fills`);
  if (!rows.length) {
    addNode(container, 'p', 'empty-state', 'No paper fills yet.');
    return;
  }
  for (const trade of rows) {
    const row = addNode(container, 'div', 'trade-row');
    const info = addNode(row, 'div', 'trade-main');
    const entry = trade.action === 'MARTINGALE_ADD'
      ? `Add ${trade.entryNumber}/7`
      : trade.action === 'OPEN_FILL' ? `Initial ${trade.direction}` : 'Take-profit close';
    addNode(info, 'strong', '', entry);
    addNode(info, 'span', '', `${dateTime(trade.timestamp)} · ${quantity(trade.quantity)} at ${price(trade.price)} · fee ${money(trade.fee)}`);
    const result = Number(trade.netPnl);
    addNode(row, 'div', `history-result ${signedClass(result)}`, money(result));
  }
}

function renderChart(points) {
  const canvas = $('#equityChart');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  const width = Math.max(300, rect.width);
  const height = Math.max(140, rect.height);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const context = canvas.getContext('2d');
  context.scale(dpr, dpr);
  context.clearRect(0, 0, width, height);

  const data = Array.isArray(points) ? points.filter(point =>
    Number.isFinite(Number(point.equity)) && Number(point.equity) > 0).slice(-300) : [];
  if (!data.length) {
    context.fillStyle = '#91a0a8';
    context.font = '12px system-ui, sans-serif';
    context.fillText('Equity history will appear here.', 12, 24);
    return;
  }

  const pad = { top: 12, right: 8, bottom: 12, left: 8 };
  const plotWidth = width - pad.left - pad.right;
  const plotHeight = height - pad.top - pad.bottom;
  const values = data.flatMap(point => [Number(point.equity), Number(point.settledEquity)])
    .filter(Number.isFinite);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const range = Math.max(1, high - low);
  const y = value => pad.top + (high - value) / range * plotHeight;
  const x = index => pad.left + (data.length <= 1 ? plotWidth / 2 : index / (data.length - 1) * plotWidth);

  context.strokeStyle = 'rgba(145, 160, 168, .16)';
  context.lineWidth = 1;
  for (let i = 0; i < 4; i += 1) {
    const gy = pad.top + i * plotHeight / 3;
    context.beginPath();
    context.moveTo(pad.left, gy);
    context.lineTo(width - pad.right, gy);
    context.stroke();
  }

  const draw = (key, color, dashed = false) => {
    const valid = data.map((point, index) => ({ index, value: Number(point[key]) }))
      .filter(point => Number.isFinite(point.value));
    if (!valid.length) return;
    context.beginPath();
    context.strokeStyle = color;
    context.lineWidth = key === 'equity' ? 2.2 : 1.2;
    context.setLineDash(dashed ? [4, 4] : []);
    valid.forEach((point, index) => {
      const px = x(point.index);
      const py = y(point.value);
      if (index === 0) context.moveTo(px, py);
      else context.lineTo(px, py);
    });
    context.stroke();
    context.setLineDash([]);
  };
  draw('settledEquity', '#67c7e8', true);
  draw('equity', '#b7f36b');
}

function render(snapshot) {
  latestSnapshot = snapshot;
  const account = snapshot.account || {};
  const cycle = snapshot.currentCycle || snapshot.currentRound;
  const signal = snapshot.currentSignal || {};
  const position = Array.isArray(snapshot.positions) ? snapshot.positions[0] : null;
  const mark = Number(snapshot.market?.assets?.BTC?.mark);
  const equity = Number(account.equity);
  const floating = Number(account.floatingPnl);
  const realized = Number(account.realizedPnl);

  setText('#modeBadge', snapshot.liveOrderSubmission ? 'LIVE SUBMISSION' : 'PAPER ONLY');
  setText('#statusMessage', snapshot.statusMessage || 'BTC paper strategy is active.');
  const reset = snapshot.historyReset;
  const resetNotice = $('#resetNotice');
  if (reset?.archived) {
    const positionCount = Number(reset.previousOpenPositions) || 0;
    const tradeCount = Number(reset.previousTradeCount) || 0;
    resetNotice.textContent = `Previous ledger archived before reset: ${positionCount} open position${positionCount === 1 ? '' : 's'} and ${tradeCount.toLocaleString()} fills preserved.`;
    resetNotice.hidden = false;
  } else {
    resetNotice.hidden = true;
  }
  setText('#connectionText', snapshot.market?.feedStatus === 'connected' && snapshot.market?.referenceStatus === 'connected'
    ? 'BTC feed live' : 'Waiting for BTC feed');
  const dot = $('#connectionDot');
  dot.classList.toggle('connected', snapshot.market?.feedStatus === 'connected' && snapshot.market?.referenceStatus === 'connected');
  dot.classList.toggle('error', snapshot.status === 'waiting' && Boolean(snapshot.execution?.lastError));

  setText('#equityValue', money(equity));
  setText('#equityChange', `${money(equity - Number(account.startingCapital || 5000))} since ${money(account.startingCapital || 5000)} start`, signedClass(equity - Number(account.startingCapital || 5000)));
  setText('#floatingValue', money(floating), signedClass(floating));
  setText('#realizedValue', money(realized), signedClass(realized));
  setText('#feesValue', money(account.fees));

  const direction = cycle?.direction || signal.direction || snapshot.strategy?.nextDirection || 'LONG';
  setText('#cycleTitle', cycle ? `BTC ${direction.toLowerCase()} cycle` : snapshot.paused ? 'Entries paused' : 'Waiting for first entry');
  setText('#directionValue', direction);
  $('#directionValue').classList.toggle('short', direction === 'SHORT');
  const used = Number(cycle?.entryCount ?? signal.entriesUsed ?? 0);
  const max = Number(snapshot.strategy?.maxTotalEntries || 7);
  setText('#entryCount', used);
  $('#entryProgress').style.width = `${Math.min(100, Math.max(0, used / max * 100))}%`;
  const badge = $('#cycleBadge');
  badge.textContent = cycle?.takeProfitTriggeredAt ? 'TAKE PROFIT' : cycle ? 'ACTIVE' : snapshot.paused ? 'PAUSED' : signal.ready ? 'READY' : 'WAITING';
  badge.classList.toggle('short', direction === 'SHORT');
  badge.classList.toggle('waiting', !cycle || !signal.ready);
  setText('#markValue', price(mark));
  setText('#averageValue', price(position?.entryPrice));
  setText('#nextAddValue', used >= max ? 'Max entries' : price(cycle?.nextAddPrice ?? signal.nextAddMark));
  setText('#takeProfitValue', price(cycle?.takeProfitPrice ?? signal.takeProfitPrice));
  setText('#nextMarginValue', used >= max ? '—' : money(signal.nextEntryMarginUsd ?? cycle?.nextEntryMarginUsd));
  setText('#positionSizeValue', position ? quantity(position.quantity) : 'No open position');
  setText('#decisionNote', cycle?.lastDecision || snapshot.statusMessage || 'Waiting for market data.');

  setText('#cashValue', money(account.cash));
  setText('#notionalValue', money(account.openNotional));
  setText('#marginValue', money(account.initialMargin));
  setText('#freeMarginValue', money(account.freeMarginEstimate));
  setText('#fundingValue', money(account.fundingPnl), signedClass(account.fundingPnl));
  const liquidation = snapshot.risk?.estimatedLiquidation;
  setText('#liquidationValue', liquidation?.available ? price(liquidation.estimatedPrice) : '—');

  const cycles = Array.isArray(snapshot.rounds) ? snapshot.rounds : [];
  renderHistory(cycles);
  renderTrades(snapshot.trades);
  renderChart(snapshot.equityCurve);
  setText('#chartUpdated', Array.isArray(snapshot.equityCurve) && snapshot.equityCurve.length
    ? `${snapshot.equityCurve.length} points` : 'Waiting for history');
  setText('#lastUpdated', `Updated ${dateTime(snapshot.updatedAt)}`);
  $('#pauseButton').textContent = snapshot.paused ? 'Resume entries' : 'Pause entries';
  $('#pauseButton').setAttribute('aria-pressed', snapshot.paused ? 'true' : 'false');
}

async function refresh() {
  try {
    const response = await fetch('/api/snapshot', { cache: 'no-store' });
    if (!response.ok) throw new Error(`Snapshot request failed (${response.status}).`);
    render(await response.json());
  } catch (error) {
    setText('#connectionText', error.message || 'Unable to load snapshot');
    $('#connectionDot').classList.add('error');
  }
}

async function togglePause() {
  const button = $('#pauseButton');
  button.disabled = true;
  try {
    const route = latestSnapshot?.paused ? '/api/perps/resume' : '/api/perps/pause';
    const response = await fetch(route, { method: 'POST' });
    if (!response.ok) throw new Error('Could not update paper entry state.');
    await refresh();
  } catch (error) {
    setText('#statusMessage', error.message);
  } finally {
    button.disabled = false;
  }
}

$('#pauseButton').addEventListener('click', togglePause);
window.addEventListener('resize', () => {
  if (latestSnapshot) renderChart(latestSnapshot.equityCurve);
});
if ('ResizeObserver' in window) {
  resizeObserver = new ResizeObserver(() => {
    if (latestSnapshot) renderChart(latestSnapshot.equityCurve);
  });
  resizeObserver.observe($('#equityChart'));
}

refresh();
setInterval(refresh, 10000);
try {
  const events = new EventSource('/api/events');
  events.addEventListener('snapshot', event => {
    try { render(JSON.parse(event.data)); } catch { /* The next poll will recover. */ }
  });
  events.onerror = () => setText('#connectionText', 'Reconnecting…');
} catch {
  // The polling refresh remains active if server-sent events are unavailable.
}
