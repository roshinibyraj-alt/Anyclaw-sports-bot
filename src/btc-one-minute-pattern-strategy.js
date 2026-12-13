'use strict';

const STAGES = Object.freeze([
  Object.freeze({ id: 'minute-1', minute: 1, shares: 100, pattern: ['CONTRARY'] }),
  Object.freeze({ id: 'minute-2', minute: 2, shares: 100, pattern: ['CONTRARY', 'CONTRARY'] }),
  Object.freeze({ id: 'minute-3', minute: 3, shares: 300, pattern: ['CONTRARY', 'CONTRARY', 'PREVIOUS'] }),
]);

const STRATEGY = Object.freeze({
  id: 'anyclaw-btc5m-previous-candle-1m-pattern-paper-v1',
  name: 'Anyclaw BTC 5m · Previous candle / 1m pattern',
  version: 1,
  mode: 'PAPER',
  liveTradingEnabled: false,
  timeframes: ['5m'],
  signalTimeframe: '5m + first three 1m candles',
  signalSource: 'Completed Binance BTCUSDT spot candles',
  signalRule: 'A green previous 5-minute candle selects UP with RED, RED+RED, and RED+RED+GREEN stages. A red previous 5-minute candle selects DOWN with the exact opposite colors. A 1-minute doji inherits the previous effective candle color.',
  entryRule: 'At each matching 1-minute close, attempt that stage once: 100 shares at minute one, 100 additional shares at minute two, and 300 additional shares at minute three. No price or model gate.',
  stageShares: [100, 100, 300],
  maxBuysPerWindow: 3,
  maxSharesPerWindow: 500,
  buyExecution: 'Paper taker sweep using a fresh visible ask book and the market fee schedule. Each stage is all-or-none and requires available cash and sufficient depth; a qualifying stage retries for up to one minute after its candle closes.',
  exits: 'No take-profit, stop-loss, flip, or recovery entry. Hold filled shares to official Polymarket resolution.',
  resolution: 'At official resolution, each UP/DOWN position pays $1 per share if its side wins and $0 otherwise.',
  warning: 'Paper-only experiment; no live orders or wallet signing. Candle-color patterns are not evidence of a predictive edge.',
});

function oppositeColor(color) {
  return color === 'GREEN' ? 'RED' : color === 'RED' ? 'GREEN' : null;
}

function patternForPriorColor(previousColor) {
  if (previousColor !== 'GREEN' && previousColor !== 'RED') return null;
  const contrary = oppositeColor(previousColor);
  return {
    previousColor,
    side: previousColor === 'GREEN' ? 'UP' : 'DOWN',
    contraryColor: contrary,
    stages: STAGES.map(stage => ({
      ...stage,
      expectedColors: stage.pattern.map(color => color === 'CONTRARY' ? contrary : previousColor),
    })),
  };
}

function resolveMinuteColors(previousColor, candles) {
  let inheritedColor = previousColor;
  return (candles || []).map(candle => {
    if (!candle || candle.status !== 'CLOSED') {
      return { ...candle, rawColor: candle?.color || null, effectiveColor: null };
    }
    const rawColor = candle.color;
    const effectiveColor = rawColor === 'DOJI' ? inheritedColor : rawColor;
    if (effectiveColor === 'GREEN' || effectiveColor === 'RED') inheritedColor = effectiveColor;
    return { ...candle, rawColor, effectiveColor: effectiveColor || null };
  });
}

function evaluateStages(previousColor, candles) {
  const pattern = patternForPriorColor(previousColor);
  const minutes = resolveMinuteColors(previousColor, candles);
  if (!pattern) return { previousColor: null, side: null, minutes, stages: [] };
  const stages = pattern.stages.map(stage => {
    const first = minutes.slice(0, stage.minute);
    const ready = first.length === stage.minute && first.every(candle => candle.status === 'CLOSED');
    const actualColors = ready ? first.map(candle => candle.effectiveColor) : [];
    const matches = ready && actualColors.every((color, index) => color === stage.expectedColors[index]);
    return {
      id: stage.id,
      minute: stage.minute,
      shares: stage.shares,
      expectedColors: stage.expectedColors,
      actualColors,
      ready,
      matches,
    };
  });
  return {
    previousColor,
    side: pattern.side,
    contraryColor: pattern.contraryColor,
    minutes,
    stages,
  };
}

module.exports = { STRATEGY, STAGES, oppositeColor, patternForPriorColor, resolveMinuteColors, evaluateStages };
