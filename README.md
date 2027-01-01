# Anyclaw BTC 5-Minute Resolution Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- The ladder uses $0.40, $0.30, $0.20, and $0.10 rungs. During the first 1:15 of each five-minute window, a rung signal buys that same outcome.
- At 1:15, cancel any still-unfilled first-phase orders; retain any shares already filled.
- From 1:15 until the 2:30 entry cutoff, a separate ladder re-evaluates every UP and DOWN rung, including rungs filled during the first phase. Each qualifying signal buys the opposite outcome at the corresponding rung limit and requests twice the calculated rung shares.
- The base size remains 500 shares per rung. Deeper-rung sizes retain the existing marked-deficit sizing rule at the next-rung-up anchor, then double in the late phase.
- New entries stop at 2:30 elapsed; unfilled buy orders are cancelled at that cutoff.
- The bot uses no price-based take-profit, stop-loss, loss carry, or rearming. It holds filled positions until the official result for that five-minute market.
- Winning shares settle at $1 and losing shares at $0 after official market resolution. Limit buys and resolution payouts have no modeled fees.

## Account and history

This release archives the prior paper ledger and starts a fresh $10,000 account. Future restarts preserve the new ledger.

## Dashboard and API

The mobile-friendly dashboard shows UP/DOWN quotes, rung orders, the 2:30 entry cutoff, marked window P&L, positions held for resolution, equity, recent trades, and the archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app and Polymarket CLOB feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
