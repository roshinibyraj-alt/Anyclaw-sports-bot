# Anyclaw Polymarket Perps 15-Minute Exhaustion Model

This service paper-trades cross-margin Polymarket perpetuals. It does not sign transactions or submit live orders.

## Strategy

- Discover perpetual instruments dynamically from Polymarket's public Perps instrument endpoint. The scanner displays all perpetuals and only considers contracts that support cross margin, are not close-only or post-only, and support 10× at the planned notional.
- Map each eligible Perps contract to an active Binance stablecoin-quoted spot pair when one exists. Load 64 completed 15-minute Binance candles through the public REST API and continue that same candle series through Binance's public 15-minute kline WebSocket. The model evaluates the latest fresh closed Binance candle immediately after backfill, then each newly closed Binance candle.
- For Perps contracts without a matching Binance stablecoin-quoted spot pair, poll public Perps tickers every two seconds and construct 15-minute candles from the Polymarket mark snapshots. Those pairs need nine complete candles from the live feed before they can signal.
- Continue using Polymarket Perps data for each pair's marks, funding, order-book depth, execution estimates, and position exits. Binance OHLC is only the signal-price proxy and may differ from the Perps mark. Binance-backed model scores omit historical open-interest change because Binance spot candles do not contain that Perps metric; current Perps funding remains available.
- Score an opposite-direction setup from a directional flush, ATR-normalized extension, rejection wick or reversal close, momentum slowdown, RSI, open-interest change, and funding context. A signal requires at least 70/100 plus both a 1.5 ATR directional move and reversal evidence. The score is a transparent heuristic, not a trained probability or proven profitable strategy.
- Enter at the next available evaluation after a completed candle. Hold one position per pair; do not pyramid or reverse while that position remains open.
- Allocate 1% of realized paper equity as margin for each new pair, compound that allocation from realized results, and apply 10× leverage. The default portfolio gross-notional cap is 2× equity; a 10% peak-to-trough drawdown halts new entries and tries to flatten open positions.
- Use Polymarket order-book depth for paper fills, with a 25-basis-point execution cap and the public taker-fee schedule. When a category has no live fee row, the dashboard labels the tier-zero fee estimate. Funding is estimated from public ticker rates and settlement times.
- Exit each position on estimated net P&L after fees/funding: stop-loss at -$2.50 or lower, take-profit at +$5.00 or higher. Net includes entry fees, estimated exit fees and accrued funding, priced against the visible order book with the 25-basis-point cap. A position whose mark-based net is within $1 of either threshold has its book checked every scan; others every 10 seconds, to stay within the public API limit of 1,000 request weight per minute. A rate-limit response pauses exit-book requests for the stated retry interval. These are trigger conditions, not guaranteed fills: gaps and thin depth can realize a different result. Partial exits remain open and retry on later fresh books.

## Account and history

The new paper account starts at $1,000. Each position starts with a $10 margin allocation and about $100 notional at 10×, before fees and slippage. The allocation increases or decreases with realized account equity; unrealized P&L does not change the next entry allocation.

The new strategy uses `anyclaw-perps-exhaustion-15m-ledger-v1.json` on the persistent data volume. It does not overwrite or import the previous BTC binary-market ledger. Existing binary paper positions remain in that old ledger and are not resolved by the perps scanner.

### One-time permanent reset

Set `PERPS_EXHAUSTION_RESET_ID` to a new non-empty value (for example `reset-1`). On the next start, before any scan or position management, the perps ledger is replaced with a fresh $1,000 account: all positions, trades and history are deleted, with no archive. The request ID and time are saved in the ledger (`historyReset` in `/api/state`), so restarts with the same ID, or any previously used ID, do nothing. An unreadable ledger or one belonging to another strategy stops startup and is not overwritten. Other ledger files are not touched.

## Data and limitations

- Public instrument metadata provides category, margin eligibility, leverage tiers, minimum notional, quantity precision, and funding information.
- Public tickers provide the live mark, open interest, long/short counts, funding rate, and next funding time.
- Public order books are fetched for new entries and periodically for open positions; there is no live order submission.
- The current fee endpoint may omit some categories. Unsupported fee categories block entry unless an explicitly documented fallback is available.
- Binance pair mapping uses active Binance stablecoin-quoted spot symbols, prioritized as USDT, USDC, FDUSD, BUSD, TUSD, then USDP. Contracts without a match use the current Polymarket mark warm-up strategy and need nine complete live candles (about 2¼ hours). Binance history is refreshed periodically to reconcile missed WebSocket candles; signal evaluation skips non-contiguous candle sequences.
- The cross-margin maintenance calculation is an estimate, not Polymarket's guaranteed liquidation formula. Paper results do not predict future returns.

## Dashboard and operation

The mobile-first dashboard shows equity, realized and floating P&L, open positions, net-P&L exit thresholds, market eligibility, model scores, feed freshness, and recent activity.

- `npm start` starts the service.
- `npm test` runs the full test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports application and feed health.

No API keys, wallet credentials, or private signing secrets are required.
