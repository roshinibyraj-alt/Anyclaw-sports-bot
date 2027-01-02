'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const seed = require('../adaptive-switch-replay-seed.json');
const {
  OPPOSITE,
  SIGNALLED,
  createSwitchingState,
  recordCompletedWindow,
  replayAdaptiveHistory,
} = require('../btc-adaptive-switch');

test('the approved 70-window replay seeds $4,394.52 and ends in signalled mode', () => {
  const replay = replayAdaptiveHistory(seed.windows, seed.entryRule);
  assert.equal(replay.windowCount, 70);
  assert.equal(replay.netPnl, 4394.52);
  assert.equal(replay.activeMode, SIGNALLED);
  assert.equal(replay.switchHistory.length, 3);
  assert.deepEqual(replay.switchHistory.map((item) => [item.from, item.to]), [
    [OPPOSITE, SIGNALLED],
    [SIGNALLED, OPPOSITE],
    [OPPOSITE, SIGNALLED],
  ]);
  assert.equal(replay.switching.windowHistory.length, 70);
});

test('opposite mode switches at 60% and below after a full ten-window sample', () => {
  const state = createSwitchingState();
  for (let index = 0; index < 9; index += 1) {
    recordCompletedWindow(state, {
      windowStart: index,
      oppositePnl: index < 6 ? 1 : -1,
      signalledPnl: index < 4 ? 1 : -1,
    });
  }
  assert.equal(state.activeMode, OPPOSITE);
  const result = recordCompletedWindow(state, {
    windowStart: 9,
    oppositePnl: -1,
    signalledPnl: 1,
  });
  assert.equal(result.rates.oppositeWinRate, 60);
  assert.equal(state.activeMode, SIGNALLED);
});

test('signal mode returns to opposite only after two separated confirming readings', () => {
  const state = createSwitchingState({
    activeMode: SIGNALLED,
    windowHistory: Array.from({ length: 9 }, (_, index) => ({
      windowStart: index,
      oppositePnl: 1,
      signalledPnl: -1,
    })),
    lastCompletedWindowStart: 8,
  });
  recordCompletedWindow(state, { windowStart: 9, oppositePnl: 1, signalledPnl: -1 });
  assert.equal(state.returnConfirmationCount, 1);
  assert.equal(state.activeMode, SIGNALLED);

  recordCompletedWindow(state, { windowStart: 10, oppositePnl: 1, signalledPnl: -1 });
  assert.equal(state.returnConfirmationCount, 0);
  assert.equal(state.activeMode, OPPOSITE);
  assert.equal(state.switchHistory.length, 1);
});
