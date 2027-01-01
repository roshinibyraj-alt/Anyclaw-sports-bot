# Anyclaw BTC 5-Minute Resolution Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- The first-phase ladder uses $0.40, $0.30, $0.20, and $0.10 rungs. During the first 1:15 of each five-minute window, a rung signal buys that same outcome.
- At 1:15, cancel any still-unfilled first-phase orders; retain any shares already filled.
- From 1:15 until the 2:30 entry cutoff, compare the current UP and DOWN best asks every 15 seconds. If one side is strictly more expensive and its best ask is below $0.80, place a 500-share limit buy on that side at the observed ask. Skip ties and intervals where the expensive side is $0.80 or higher.
- Each 15-second check places at most one order. If the process misses intervals, it does not burst-buy missed slots on restart.
- New entries stop at 2:30 elapsed; unfilled buy orders are cancelled at that cutoff.
- The bot uses no price-based take-profit, stop-loss, loss carry, or rearming. It holds filled positions until the official result for that five-minute market.
- Winning shares settle at $1 and losing shares at $0 after official market resolution. Limit buys and resolution payouts have no modeled fees.

## Account and history

This release archives the prior paper ledger and starts a fresh $10,000 account. Future restarts preserve the new ledger.

## Dashboard and API

The mobile-friendly dashboard shows UP/DOWN quotes, first-phase rungs, timed expensive-side orders, the 2:30 entry cutoff, marked window P&L, positions held for resolution, equity, recent trades, and the archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app and Polymarket CLOB feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
