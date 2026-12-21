# Anyclaw BTC 15-Minute Indicator Paper Bot

This service runs a paper-only weighted BTC directional indicator on Polymarket's 15-minute UP/DOWN markets. The main account keeps the existing Anyclaw ledger. Five isolated shadow accounts apply entry delays of two through six minutes.

## Main strategy

- Use the exact Polymarket Chainlink BTC/USD opening reference for each 15-minute market. Block entries if that reference is absent, stale, or does not match the market start.
- Use public Binance BTCUSDT aggregate trades and one-minute candles as spot and technical-indicator proxies. Binance is not the Chainlink settlement feed.
- Score six inputs: intrabar momentum (25), probability acceleration (25), volume pressure (20), trend alignment (15), RSI momentum (10), and breakout confirmation (5).
- Require the weighted indicator side to agree with modeled settlement probability above 50%. The probability model is an approximation, not a calibrated win rate.
- A fresh signal is the first qualified side or a change to the opposite side. Persistent same-side ticks do not create duplicate entries; an opposite-side signal may create another entry within that window.
- Subtract a five-point uncertainty haircut. Sweep visible asks only where conservative probability exceeds the ask plus actual taker fees, and where ask price is no higher than `$0.99`.
- Budget 1% of that account's available paper cash per fresh signal, including fees. Limit each account's unresolved exposure to `$250`. Respect visible depth and cancel any unfilled remainder.
- Hold filled positions until official market resolution. The service does not place live orders.

## Shadow accounts and history

Each shadow uses the same indicator, probability gate, fee-aware execution model, and sizing rules as the main strategy. It skips signals in the first 2, 3, 4, 5, or 6 minutes of each market, respectively. Signals skipped during a delay are not queued. Each shadow ledger starts with the main account's available cash at rollout and remains independent from the main account and other shadows.

The main paper balance, positions, trades, equity history, and reset marker are preserved during strategy migration. Unknown live position marks are recorded as gaps rather than zero values.

## Dashboard and operation

The mobile-first dashboard shows the active 15-minute market, CLOB prices, Binance proxy freshness, Chainlink opening reference, the indicator output, open positions, main P&L, and all five shadow-account summaries. It refreshes from `/api/state` every second. `/api/healthz` reports service health.

- `npm start` starts the service.
- `npm test` runs the tests.

Public data only; no wallet credentials or signing keys are used.
