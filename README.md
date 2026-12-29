# Anyclaw BTC 5-Minute Supertrend Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- Build contiguous 10-second BTCUSDT candles from Binance's public one-second kline feed and calculate Supertrend with ATR length 10 and factor 3.
- Carry the latest active Supertrend direction into each new five-minute window. A new confirmed flip updates that direction. A BUY/UP direction targets DOWN, and a SELL/DOWN direction targets UP.
- Wait at least five seconds after each five-minute market opens. If the targeted contract's best ask is outside $0.35–$0.70, keep waiting for it to enter the band. A newer marker replaces the pending entry side. Do not start a new entry at or after 3 minutes 30 seconds elapsed.
- Use a fixed $150 all-in budget per entry, including taker fees. Fill only when the visible asks inside the band can support the full budget; do not make partial entries.
- A flip may sell an open position only at visible bid levels where the proceeds after fees exceed the allocated cost basis. If no profitable bid is available, keep holding; do not enter another position until the old one closes.
- After the position-side best bid rises above $0.80, consider an exit when it returns to the inclusive $0.65–$0.70 best-bid band, but only if the visible fills are profitable after fees. If the sale is partial, keep retrying profitable levels.
- If the open position's side best bid reaches $0.20 or lower, latch a hard stop and sell from currently visible bids. Retry partial fills until the position closes; if it remains open at window end, the remainder settles at the official market result.
- A $0.20-or-lower best bid still triggers the hard stop and may sell at a loss. Any position still open at window end settles at the official market result and can also lose.

Supertrend is a lagging trend indicator and can flip repeatedly in choppy markets. Paper results do not predict future returns.

## Account and history

The strategy starts with $2,000 paper capital. On this release, the existing ledger is archived and a fresh ledger starts; future restarts preserve the new ledger.

## Dashboard and API

The mobile-friendly dashboard shows the live BTC feed, 10-second Supertrend chart and markers, UP/DOWN quotes, current window, entry status, paper account, positions, equity curve, recent trades, and archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app, market-data, and Binance feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
