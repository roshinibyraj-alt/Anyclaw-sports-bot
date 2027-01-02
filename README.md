# Anyclaw BTC 5-Minute Resolution Paper Bot

This service runs a paper-only price-band strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- At each ten-second block from window open through the 2:00 elapsed cutoff, check UP and DOWN asks independently.
- If a signal side's best ask enters the inclusive $0.25-$0.45 band at any point during its active block, immediately market-buy $50 of only the opposite side: UP signal buys DOWN, and DOWN signal buys UP. The block remains valid until the next ten-second boundary.
- Each signal side can trigger at most once per block. If both signal sides qualify, each generates its own opposite-side $50 order. Missed blocks are not replayed after a process restart.
- Each order targets $50 of gross share notional; taker fees are charged separately. Market buys sweep the purchase side's visible asks and may execute above its reference ask. If cash or visible depth is insufficient, the remainder is cancelled immediately.
- New entries stop at 2:00 elapsed. The bot uses no price-based take-profit, stop-loss, loss carry, or rearming; it holds filled positions until the official result for that five-minute market.
- Winning shares settle at $1 and losing shares at $0 after official market resolution. Resolution payouts have no modeled fee.

## Account and history

This release archives the prior same-side paper ledger and starts a fresh $10,000 account with empty history. The archive remains available separately; future restarts preserve the new account.

## Dashboard and API

The mobile-friendly dashboard shows UP/DOWN quotes, active ten-second block state, $50 band-entry orders, the 2:00 cutoff, marked window P&L, positions held for resolution, equity, recent trades, and the archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app and Polymarket CLOB feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
