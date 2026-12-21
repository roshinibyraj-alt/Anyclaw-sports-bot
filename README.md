# Anyclaw Polymarket Perps 15-Minute Exhaustion Model

This service paper-trades cross-margin Polymarket perpetuals. It does not sign transactions or submit live orders.

## Strategy

- Discover perpetual instruments dynamically from Polymarket's public Perps instrument endpoint. The scanner displays all perpetuals and only considers contracts that support cross margin, are not close-only or post-only, and support 10× at the planned notional.
- Poll the public Perps tickers endpoint every two seconds and construct 15-minute candles from mark-price snapshots. The API routes used here do not provide verified historical 15-minute candles, so the model waits for nine complete candles before it can signal.
- Score an opposite-direction setup from a directional flush, ATR-normalized extension, rejection wick or reversal close, momentum slowdown, RSI, open-interest change, and funding context. A signal requires at least 70/100 plus both a 1.5 ATR directional move and reversal evidence. The score is a transparent heuristic, not a trained probability or proven profitable strategy.
- Enter at the next available evaluation after a completed candle. Hold one position per pair; do not pyramid or reverse while that position remains open.
- Allocate 1% of realized paper equity as margin for each new pair, compound that allocation from realized results, and apply 10× leverage. The default portfolio gross-notional cap is 2× equity; a 10% peak-to-trough drawdown halts new entries and tries to flatten open positions.
- Use Polymarket order-book depth for paper fills, with a 25-basis-point execution cap and the public taker-fee schedule. When a category has no live fee row, the dashboard labels the tier-zero fee estimate. Funding is estimated from public ticker rates and settlement times.
- Use an ATR-based protective trailing stop and a separately armed trailing-profit exit. The public mark triggers the exit; visible order-book depth determines the simulated fill. Partial exits remain open and retry on later fresh books.

## Account and history

The new paper account starts at $1,000. Each position starts with a $10 margin allocation and about $100 notional at 10×, before fees and slippage. The allocation increases or decreases with realized account equity; unrealized P&L does not change the next entry allocation.

The new strategy uses `anyclaw-perps-exhaustion-15m-ledger-v1.json` on the persistent data volume. It does not overwrite or import the previous BTC binary-market ledger. Existing binary paper positions remain in that old ledger and are not resolved by the perps scanner.

## Data and limitations

- Public instrument metadata provides category, margin eligibility, leverage tiers, minimum notional, quantity precision, and funding information.
- Public tickers provide the live mark, open interest, long/short counts, funding rate, and next funding time.
- Public order books are fetched only for new entries and triggered exits; there is no live order submission.
- The current fee endpoint may omit some categories. Unsupported fee categories block entry unless an explicitly documented fallback is available.
- Because the service cannot backfill perps 15-minute OHLC history through the endpoints used, every pair needs about 2¼ hours of complete live candle data before its first eligible signal. Gaps reset that pair's warm-up.
- The cross-margin maintenance calculation is an estimate, not Polymarket's guaranteed liquidation formula. Paper results do not predict future returns.

## Dashboard and operation

The mobile-first dashboard shows equity, realized and floating P&L, open positions, stops, trailing-profit status, market eligibility, model scores, feed freshness, and recent activity.

- `npm start` starts the service.
- `npm test` runs the full test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports application and feed health.

No API keys, wallet credentials, or private signing secrets are required.
