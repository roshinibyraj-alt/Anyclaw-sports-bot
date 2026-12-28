# Anyclaw BTC 5-Minute Supertrend Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- Build contiguous 10-second BTCUSDT candles from Binance's public one-second kline feed and calculate Supertrend with ATR length 10 and factor 3.
- Start each five-minute window with no pending signal. Only a newly confirmed Supertrend flip inside the current window can create an entry; never carry the previous window's direction forward. A BUY/UP direction targets DOWN, and a SELL/DOWN direction targets UP.
- Wait at least five seconds after each five-minute market opens. If the targeted contract's best ask is outside $0.35–$0.70, keep waiting for it to enter the band. A newer marker replaces the pending entry side. Do not start a new entry at or after 3 minutes 30 seconds elapsed.
- Use a fixed $150 all-in budget per entry, including taker fees. Fill only when the visible asks inside the band can support the full budget; do not make partial entries.
- When a confirmed flip arrives while a position is open, sell the old side from visible bids at any available price, unless that position has already exceeded $0.80. Once its best bid rises above $0.80, defer flip exits and hold for the pullback band or the hard stop. Do not buy the new side until the old position is fully sold.
- After the position-side best bid rises above $0.80, sell when it returns to the inclusive $0.65–$0.70 best-bid band. The bot sweeps currently visible bids, so actual average exit price depends on available depth. If the sale is partial, keep retrying the remainder after the trigger.
- If the open position's side best bid reaches $0.20 or lower, latch a hard stop and sell from currently visible bids. Retry partial fills until the position closes; if it remains open at window end, the remainder settles at the official market result.
- Positions without a stop or confirmed flip remain open through the five-minute window and settle at the official market result.

Supertrend is a lagging trend indicator and can flip repeatedly in choppy markets. Paper results do not predict future returns.

## Account and history

The BTC strategy uses its existing $2,000 paper account and persistent ledger. This stop/cutoff update preserves the current balance and history.

## Dashboard and API

The mobile-friendly dashboard shows the live BTC feed, 10-second Supertrend chart and markers, UP/DOWN quotes, current window, entry status, paper account, positions, equity curve, recent trades, and archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app, market-data, and Binance feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
