# Anyclaw BTC 5-Minute Supertrend Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- Build contiguous 10-second BTCUSDT candles from Binance's public one-second kline feed and calculate Supertrend with ATR length 10 and factor 3.
- Carry the latest active Supertrend direction into each new five-minute window. A BUY/UP direction targets DOWN, and a SELL/DOWN direction targets UP.
- Each fresh confirmed flip queues another opposite-side position, including while earlier positions remain open. There is no entry-price filter or elapsed-time cutoff. Wait at least five seconds after the window opens; fresh flips remain eligible until the five-minute market window ends.
- Buy exactly 300 shares per trigger by sweeping visible asks at any valid contract price. Cash cost varies with the fill prices and fees; require enough visible depth and cash for all 300 shares, and do not make partial entries.
- Never sell a position intra-window, whether the signal flips, price moves, or losses grow. Hold every position independently to the official five-minute market resolution.
- Each position settles for $1 per share if its side wins and $0 if it loses. Paper positions can therefore lose their full entry cost.

Supertrend is a lagging trend indicator and can flip repeatedly in choppy markets. Paper results do not predict future returns.

## Account and history

The strategy starts with $10,000 paper capital. On this release, the existing ledger is archived and a fresh ledger starts; future restarts preserve the new ledger.

## Dashboard and API

The mobile-friendly dashboard shows the live BTC feed, 10-second Supertrend chart and markers, UP/DOWN quotes, current window, entry status, paper account, positions, equity curve, recent trades, and archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app, market-data, and Binance feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
