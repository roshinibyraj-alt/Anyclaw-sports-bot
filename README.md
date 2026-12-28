# Anyclaw BTC 5-Minute Supertrend Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- Build contiguous 10-second BTCUSDT candles from Binance's public one-second kline feed and calculate Supertrend with ATR length 10 and factor 3.
- Keep the latest confirmed Supertrend direction active across five-minute windows until the next confirmed flip. At a new window, carry that direction forward if no fresh flip occurs; a BUY/UP direction targets DOWN, and a SELL/DOWN direction targets UP.
- Wait at least five seconds after each five-minute market opens. If the targeted contract's best ask is outside $0.35–$0.70, keep waiting for it to enter the band. A newer marker replaces the pending entry side.
- Use a fixed $150 all-in budget per entry, including taker fees. Fill only when the visible asks inside the band can support the full budget; do not make partial entries.
- When a confirmed flip arrives while a position is open, sell the old side from visible bids at any available price, without an exit-band restriction. Do not buy the new side until the old position is fully sold. If bid depth is insufficient, retry and keep the next entry blocked.
- Do not use a stop loss. Hold any remaining position through the five-minute window and settle it at the official market result unless a later flip closes it first.

Supertrend is a lagging trend indicator and can flip repeatedly in choppy markets. Paper results do not predict future returns.

## Account and history

The new BTC strategy has a fresh $2,000 paper account and its own persistent ledger. At first startup, the service copies the prior active perps ledger to a timestamped archive before opening the fresh account. The active dashboard shows only the new BTC ledger; the archive marker reports the previous strategy, trade count, open-position count, cash, and archive filename. The old ledger is preserved and is not imported into the new account.

## Dashboard and API

The mobile-friendly dashboard shows the live BTC feed, 10-second Supertrend chart and markers, UP/DOWN quotes, current window, entry status, paper account, positions, equity curve, recent trades, and archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app, market-data, and Binance feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
