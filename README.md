# Anyclaw BTC 5-Minute Resolution Paper Bot

This service runs a paper-only reversed-side strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- The first-phase ladder uses $0.40, $0.30, $0.20, and $0.10 rungs. During the first 1:15 of each five-minute window, a rung signal on one outcome immediately market-buys the opposite outcome using the existing calculated rung size.
- Each market buy sweeps currently visible ask depth immediately. If the available depth or cash cannot fill all requested shares, the remainder is cancelled at once; it never rests in the book. Market buys pay the market's taker fee schedule (or the existing crypto fallback when fee metadata is unavailable).
- At 1:15, stop watching any untriggered first-phase rungs; keep all shares already bought.
- From 1:15 until the 2:30 entry cutoff, compare the current UP and DOWN best asks every 15 seconds, select the more expensive signal side, then immediately market-buy 500 shares of the opposite outcome. The opposite-side best ask must be below $0.80 to trigger; a market order can sweep deeper asks and fill above $0.80. Skip ties and purchase-side best asks at or above $0.80.
- Each 15-second check places at most one order. If the process misses intervals, it does not burst-buy missed slots on restart.
- New entries stop at 2:30 elapsed; unfilled buy orders are cancelled at that cutoff.
- The bot uses no price-based take-profit, stop-loss, loss carry, or rearming. It holds filled positions until the official result for that five-minute market.
- Winning shares settle at $1 and losing shares at $0 after official market resolution. Resolution payouts have no modeled fee.

## Account and history

This release archives the prior paper ledger without deleting it and starts a fresh $10,000 account in a separate ledger file. Future restarts preserve the new ledger.

## Dashboard and API

The mobile-friendly dashboard shows UP/DOWN quotes, first-phase rungs, timed expensive-side orders, the 2:30 entry cutoff, marked window P&L, positions held for resolution, equity, recent trades, and the archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app and Polymarket CLOB feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
