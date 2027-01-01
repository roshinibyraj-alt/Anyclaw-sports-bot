# Anyclaw BTC 5-Minute Resolution Paper Bot

This service runs a paper-only reversed-side strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- The first-phase ladder uses $0.40, $0.30, $0.20, and $0.10 rungs. During the first 1:15 of each five-minute window, a rung signal on one outcome places a limit buy for the opposite outcome at the same rung price, using the existing calculated rung size.
- At 1:15, cancel any still-unfilled first-phase orders; retain any shares already filled.
- From 1:15 until the 2:30 entry cutoff, compare the current UP and DOWN best asks every 15 seconds, select the more expensive signal side, then buy the opposite outcome. Place a 500-share limit buy at the purchase-side ask only when that ask is below $0.80. Skip ties and purchase-side asks at or above $0.80.
- Each 15-second check places at most one order. If the process misses intervals, it does not burst-buy missed slots on restart.
- New entries stop at 2:30 elapsed; unfilled buy orders are cancelled at that cutoff.
- The bot uses no price-based take-profit, stop-loss, loss carry, or rearming. It holds filled positions until the official result for that five-minute market.
- Winning shares settle at $1 and losing shares at $0 after official market resolution. Limit buys and resolution payouts have no modeled fees.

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
