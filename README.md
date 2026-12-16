# Anyclaw BTC 5-Minute Independent Resting-Order Bot

The service runs a paper-only BTC binary-market strategy. UP and DOWN have independent orders and positions; both may be active in the same window.

## Strategy

- When a BTC 5-minute market is available, place a 100-share resting buy limit at $0.30 on UP and another on DOWN.
- Confirm a buy fill only when that token's fresh best ask is $0.29 or lower and visible ask depth is available. The confirmation threshold does not change the accounting price: every buy is recorded at exactly $0.30 per share.
- After any buy fill, place a resting sell limit at $0.60 for the filled shares. Confirm its modeled take-profit when that token's fresh best ask reaches $0.61 or higher. Record the sale at exactly $0.60 per share and rearm that side after the TP completes.
- UP and DOWN can both fill; neither side cancels or blocks the other. They use one shared $5,000 paper balance.
- Cancel unfilled orders at window end. Hold any remaining position until the official market resolution if its take-profit did not complete.

## Dashboard and ledger

The mobile-first dashboard shows the shared balance, both asks, per-side resting orders, re-arms, open positions, floating P&L, recent results and the equity curve. Trigger quotes only confirm fills; they never improve the recorded limit price.

Resting orders are simulated and no live orders are submitted. No taker fees or maker rebates are modeled. The strategy reset archives the previous ledger and starts a new $5,000 ledger with no trades or positions. The Railway `/data` volume keeps the new ledger and archive persistent.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` provides the current paper state, and `/api/healthz` reports service health.

The bot uses Polymarket's public Gamma/CLOB market and order-book data for market discovery, book-based buy-fill simulation and final settlement checks. No wallet credentials are required.
