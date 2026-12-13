'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BinanceClosedCandleFeed } = require('../src/binance-closed-candle-feed');

function candle(start, open, close) {
  return {
    start,
    end: start + 300_000,
    open,
    close,
    closeAt: start + 299_999,
    source: 'TEST',
    receivedAt: start + 300_000,
  };
}

test('green and red closed BTC candles allow only their matching side', () => {
  const feed = new BinanceClosedCandleFeed({ WebSocketImpl: null });
  feed.mergeClosedCandle(candle(0, 100, 101));
  feed.mergeClosedCandle(candle(300_000, 101, 100));
  assert.equal(feed.gateForWindow(300_000).allowedSide, 'UP');
  assert.equal(feed.gateForWindow(600_000).allowedSide, 'DOWN');
});

test('a doji inverts the immediately preceding candle direction', () => {
  const greenThenDoji = new BinanceClosedCandleFeed({ WebSocketImpl: null });
  greenThenDoji.mergeClosedCandle(candle(0, 100, 101));
  greenThenDoji.mergeClosedCandle(candle(300_000, 101, 101));
  const afterGreen = greenThenDoji.gateForWindow(600_000);
  assert.equal(afterGreen.status, 'DOJI_AFTER_GREEN');
  assert.equal(afterGreen.allowedSide, 'DOWN');

  const redThenDoji = new BinanceClosedCandleFeed({ WebSocketImpl: null });
  redThenDoji.mergeClosedCandle(candle(0, 101, 100));
  redThenDoji.mergeClosedCandle(candle(300_000, 100, 100));
  const afterRed = redThenDoji.gateForWindow(600_000);
  assert.equal(afterRed.status, 'DOJI_AFTER_RED');
  assert.equal(afterRed.allowedSide, 'UP');
});

test('two consecutive dojis and a missing prior candle fail closed', () => {
  const feed = new BinanceClosedCandleFeed({ WebSocketImpl: null });
  feed.mergeClosedCandle(candle(0, 100, 100));
  feed.mergeClosedCandle(candle(300_000, 100, 100));
  const doji = feed.gateForWindow(600_000);
  assert.equal(doji.resolved, true);
  assert.equal(doji.status, 'DOJI_WITHOUT_PRIOR_DIRECTION');
  assert.equal(doji.allowedSide, null);
  assert.equal(feed.gateForWindow(900_000).resolved, false);
});

test('WebSocket updates are accepted only after Binance marks a 5-minute kline closed', () => {
  const feed = new BinanceClosedCandleFeed({ WebSocketImpl: null, now: () => 600_000 });
  const message = (closed) => JSON.stringify({
    e: 'kline',
    s: 'BTCUSDT',
    k: { i: '5m', x: closed, t: 0, T: 299_999, o: '100', c: '101' },
  });
  feed.handleMessage(message(false));
  assert.equal(feed.candles.length, 0);
  feed.handleMessage(message(true));
  assert.equal(feed.candles.length, 1);
  assert.equal(feed.gateForWindow(300_000).allowedSide, 'UP');
  assert.equal(feed.snapshot().lastMessageAt, 600_000);
});
