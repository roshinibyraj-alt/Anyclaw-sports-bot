'use strict';

function buildTradeSetup(row, {
  notional = null,
  feeRate = 0,
  leverage = 1,
  now = Date.now(),
  maxMarkAgeMs = 15_000,
  maxSignalAgeMs = 920_000,
  hasOpenPosition = false,
  openPositionDirection = null,
} = {}) {
  const trend = row?.trend || row?.fifteenMinute?.trend || 'NEUTRAL';
  const direction = row?.direction
    || (trend === 'UP' ? 'LONG' : trend === 'DOWN' ? 'SHORT' : null);
  const setup = {
    instrumentId: row?.instrumentId ?? null,
    symbol: row?.symbol || '—',
    signalAt: Number.isFinite(Number(row?.signalAt)) ? Number(row.signalAt) : null,
    status: 'WAITING',
    direction,
    trend,
    entryReference: Number.isFinite(Number(row?.polymarketMark)) && Number(row.polymarketMark) > 0
      ? Number(row.polymarketMark) : null,
    targetPrice: Number.isFinite(Number(row?.targetPrice)) && Number(row.targetPrice) > 0
      ? Number(row.targetPrice) : null,
    stopPrice: null,
    riskRewardMultiple: null,
    estimatedNotional: Number.isFinite(Number(notional)) && Number(notional) > 0
      ? Number(notional) : null,
    estimatedMargin: Number.isFinite(Number(notional)) && Number(notional) > 0
      && Number(leverage) > 0 ? Number(notional) / Number(leverage) : null,
    estimatedRiskUsd: null,
    estimatedRewardUsd: null,
    confidenceLabel: 'Not confirmed',
    reason: row?.reason || 'Waiting for valid candle and market data.',
    costNote: 'Estimates use the current mark and modeled taker fees; funding and slippage are not included.',
    entryNote: 'Planning reference only; actual paper entry uses a fresh Polymarket order-book sweep.',
  };

  if (hasOpenPosition) {
    return {
      ...setup,
      status: 'POSITION_OPEN',
      direction: openPositionDirection || direction,
      confidenceLabel: 'No new entry while a position is open',
      reason: `A ${openPositionDirection || direction || 'current'} position is already open for this instrument.`,
    };
  }

  if (!row?.eligible) {
    if (direction && !row?.rejectionConfirmed && row?.ready) {
      setup.reason = `${row.reason || 'Trend bias is present.'} Stop and risk/reward are not finalized until a rejection wick is confirmed.`;
    }
    return setup;
  }

  const markAt = Number(row.polymarketMarkAt);
  const signalAt = Number(row.signalAt);
  if (!Number.isFinite(markAt) || markAt > now + 2000 || now - markAt > maxMarkAgeMs) {
    return {
      ...setup,
      status: 'WAITING',
      confidenceLabel: 'Execution mark is stale',
      reason: 'The latest Polymarket mark is stale; wait for fresh execution data.',
    };
  }
  if (!Number.isFinite(signalAt) || signalAt > now + 2000 || now - signalAt > maxSignalAgeMs) {
    return {
      ...setup,
      status: 'WAITING',
      confidenceLabel: 'Signal is stale',
      reason: 'The confirmed 15-minute rejection has expired; wait for a fresh signal.',
    };
  }

  const entry = Number(row.polymarketMark);
  const atr = Number(row.entryCandle?.atr);
  const wick = Number(row.rejectionWickPrice);
  const target = Number(row.targetPrice);
  const size = Number(notional);
  const rate = Number(feeRate);
  const sign = direction === 'LONG' ? 1 : direction === 'SHORT' ? -1 : 0;
  const stop = sign > 0 ? wick - atr * 0.1 : wick + atr * 0.1;
  const validStop = sign > 0 ? stop < entry : sign < 0 && stop > entry;
  const validTarget = sign > 0 ? target > entry : sign < 0 && target < entry;

  if (!sign || !(entry > 0) || !(atr > 0) || !(wick > 0) || !(target > 0)
    || !(size > 0) || !Number.isFinite(rate) || rate < 0
    || !(stop > 0) || !validStop || !validTarget) {
    return {
      ...setup,
      status: 'NOT_ACTIONABLE',
      confidenceLabel: 'Price levels need review',
      reason: 'The signal is confirmed, but the current mark does not support a valid stop and target on the correct sides of entry.',
    };
  }

  const quantity = size / entry;
  const entryFee = size * rate;
  const stopExitFee = quantity * stop * rate;
  const targetExitFee = quantity * target * rate;
  const estimatedRiskUsd = quantity * Math.abs(entry - stop) + entryFee + stopExitFee;
  const estimatedRewardUsd = quantity * Math.abs(target - entry) - entryFee - targetExitFee;

  return {
    ...setup,
    status: 'READY',
    entryReference: entry,
    stopPrice: stop,
    targetPrice: target,
    riskRewardMultiple: estimatedRiskUsd > 0
      ? estimatedRewardUsd / estimatedRiskUsd : null,
    estimatedRiskUsd,
    estimatedRewardUsd,
    confidenceLabel: 'Rules confirmed; not a win probability',
    reason: row.reason,
    checks: [
      `${trend} 15-minute swing structure`,
      'Completed 15-minute wick-through and reclaim',
      'Fresh Hyperliquid reference and Polymarket mark',
      'Stop and opposite-swing target are on valid sides of entry',
    ],
  };
}

module.exports = { buildTradeSetup };
