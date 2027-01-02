'use strict';

const OPPOSITE = 'OPPOSITE';
const SIGNALLED = 'SIGNALLED';
const DEFAULT_RULE = Object.freeze({
  lookbackWindows: 10,
  switchToSignalledBelowPercent: 61,
  returnToOppositeSignalledAtOrBelowPercent: 40,
  returnToOppositeOppositeAtOrAbovePercent: 70,
  returnConfirmationWindows: 2,
});

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

function createSwitchingState(overrides = {}) {
  return {
    activeMode: OPPOSITE,
    rule: { ...DEFAULT_RULE },
    returnConfirmationCount: 0,
    lastCompletedWindowStart: null,
    windowHistory: [],
    switchHistory: [],
    ...overrides,
    rule: { ...DEFAULT_RULE, ...(overrides.rule || {}) },
  };
}

function getRollingWinRates(windowHistory, lookbackWindows = DEFAULT_RULE.lookbackWindows) {
  const recent = (Array.isArray(windowHistory) ? windowHistory : []).slice(-lookbackWindows);
  const ready = recent.length >= lookbackWindows;
  const oppositeWins = recent.filter((item) => Number(item.oppositePnl) > 0).length;
  const signalledWins = recent.filter((item) => Number(item.signalledPnl) > 0).length;
  return {
    ready,
    sampleCount: recent.length,
    lookbackWindows,
    oppositeWins,
    signalledWins,
    oppositeWinRate: ready ? oppositeWins / lookbackWindows * 100 : null,
    signalledWinRate: ready ? signalledWins / lookbackWindows * 100 : null,
    fromWindowStart: recent[0]?.windowStart ?? null,
    toWindowStart: recent.at(-1)?.windowStart ?? null,
  };
}

function recordCompletedWindow(switchingState, row, maxHistory = 1000) {
  const state = switchingState;
  const windowStart = Number(row.windowStart);
  if (!Number.isFinite(windowStart)
    || windowStart <= Number(state.lastCompletedWindowStart ?? -Infinity)) {
    return { added: false, switched: null, rates: getRollingWinRates(state.windowHistory, state.rule.lookbackWindows) };
  }
  const record = {
    windowStart,
    oppositePnl: roundMoney(row.oppositePnl),
    signalledPnl: roundMoney(row.signalledPnl),
    source: row.source || 'paper',
  };
  state.windowHistory.push(record);
  if (state.windowHistory.length > maxHistory) {
    state.windowHistory = state.windowHistory.slice(-maxHistory);
  }
  state.lastCompletedWindowStart = windowStart;

  const rates = getRollingWinRates(state.windowHistory, state.rule.lookbackWindows);
  if (!rates.ready) {
    state.returnConfirmationCount = 0;
    return { added: true, switched: null, rates };
  }

  let nextMode = null;
  if (state.activeMode === OPPOSITE
    && rates.oppositeWinRate < state.rule.switchToSignalledBelowPercent) {
    nextMode = SIGNALLED;
    state.returnConfirmationCount = 0;
  } else if (state.activeMode === SIGNALLED) {
    const returnCondition = rates.signalledWinRate
        <= state.rule.returnToOppositeSignalledAtOrBelowPercent
      && rates.oppositeWinRate
        >= state.rule.returnToOppositeOppositeAtOrAbovePercent;
    state.returnConfirmationCount = returnCondition
      ? state.returnConfirmationCount + 1
      : 0;
    if (state.returnConfirmationCount >= state.rule.returnConfirmationWindows) {
      nextMode = OPPOSITE;
      state.returnConfirmationCount = 0;
    }
  }

  let switched = null;
  if (nextMode && nextMode !== state.activeMode) {
    switched = {
      afterWindowStart: windowStart,
      from: state.activeMode,
      to: nextMode,
      oppositeWinRate: rates.oppositeWinRate,
      signalledWinRate: rates.signalledWinRate,
    };
    state.activeMode = nextMode;
    state.switchHistory.push(switched);
    state.switchHistory = state.switchHistory.slice(-100);
  }
  return { added: true, switched, rates };
}

function replayAdaptiveHistory(rows, rule = {}) {
  const switching = createSwitchingState({ rule });
  const replayedWindows = [];
  let netPnl = 0;

  for (const input of rows || []) {
    const windowStart = Number(input.start ?? input.windowStart);
    const activeMode = switching.activeMode;
    const oppositePnl = roundMoney(input.oppositePnl);
    const signalledPnl = roundMoney(input.signalledPnl);
    const activePnl = activeMode === SIGNALLED ? signalledPnl : oppositePnl;
    netPnl = roundMoney(netPnl + activePnl);
    const recorded = recordCompletedWindow(switching, {
      windowStart,
      oppositePnl,
      signalledPnl,
      source: 'replay-seed',
    });
    replayedWindows.push({
      windowStart,
      oppositePnl,
      signalledPnl,
      activeMode,
      activePnl,
      modeSwitch: recorded.switched,
    });
  }

  return {
    activeMode: switching.activeMode,
    netPnl: roundMoney(netPnl),
    windowCount: replayedWindows.length,
    switchHistory: switching.switchHistory,
    switching,
    windows: replayedWindows,
  };
}

module.exports = {
  OPPOSITE,
  SIGNALLED,
  DEFAULT_RULE,
  createSwitchingState,
  getRollingWinRates,
  recordCompletedWindow,
  replayAdaptiveHistory,
};
