# Anyclaw BTC 5-Minute Resolution Paper Bot

This service runs a paper-only adaptive side-selection strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- At each ten-second block from window open through the 2:00 elapsed cutoff, check UP and DOWN asks independently. A qualifying price band is inclusive from $0.25 to $0.45, and each signal side can trigger once in each block.
- Each trigger immediately market-buys $50 notional on the selected mode's side. OPPOSITE mode buys the other contract; SIGNALLED mode buys the qualifying signal contract. A block remains valid until the next ten-second boundary.
- Use the last 10 scored traded windows. Switch OPPOSITE → SIGNALLED when opposite-side win rate is below 61%. Switch SIGNALLED → OPPOSITE only after two consecutive readings where signalled-side win rate is at or below 40% and opposite-side win rate is at or above 70%. A window counts as a win only when its net P&L is positive; windows without a filled entry are not scored. A change applies to the next window without a submitted entry.
- Each order targets $50 of gross share notional; taker fees are charged separately. Market buys sweep the purchase side's visible asks and may execute above its reference ask. If cash or visible depth is insufficient, the remainder is cancelled immediately.
- New entries stop at 2:00 elapsed. There is no price-based take-profit, stop-loss, loss carry, or rearming; filled positions are held until the official five-minute market result.
- Winning shares settle at $1 and losing shares at $0 after official market resolution. Resolution payouts have no modeled fee.

## Account and history

This release archives the previous paper ledger and seeds a $10,000 paper account with the approved 70-window adaptive replay: simulated P&L of +$4,394.52 and ending paper cash of $14,394.52. The replay switches modes three times and ends in SIGNALLED mode. It is explicitly counterfactual, not actual fills or profit. Signal-side replay entries use logged signal asks and estimated taker fees; they do not include additional book-sweep slippage or cash constraints. The original ledger is retained as a separate archive. Future restarts preserve the seed and do not apply it twice.

After launch, each scored window uses actual paper P&L for the mode that traded and a reference-ask estimate for the inactive mode. The rolling comparison is therefore still partly counterfactual; the dashboard labels it accordingly.

## Dashboard and API

The mobile-friendly dashboard shows UP/DOWN quotes, active ten-second block state, the current adaptive mode, both rolling win rates, replay-seed disclosure, $50 band-entry orders, the 2:00 cutoff, marked window P&L, positions held for resolution, equity, recent trades, and the archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app and Polymarket CLOB feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
