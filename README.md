# Anyclaw BTC 5-Minute Candle Pattern — Paper Only

This service runs the first-three-minute BTC binary-market pattern strategy in paper mode. It does not sign transactions or submit live orders.

## Strategy

- Read the previous completed Binance BTCUSDT 5-minute candle. Green selects UP; red selects DOWN. A doji inherits the most recent earlier non-doji 5-minute color.
- For a green previous candle, buy UP after RED, RED+RED, and RED+RED+GREEN minute patterns. For a red previous candle, use the exact inverse pattern to buy DOWN.
- Evaluate each stage at its matching 1-minute close. Buy 100 shares at minute one, another 100 at minute two, and 300 at minute three. A doji minute inherits the preceding effective candle color.
- Each stage is attempted once it matches. If fresh book, visible depth, fee, or cash checks fail, the stage can retry until one minute after its signal close.
- A stage requires enough visible asks and cash for its full share amount plus fees. Filled positions stay open until official Polymarket resolution. The strategy has no price/model gate, take-profit, stop-loss, flip, or separate recovery trade.

## Market data and paper fills

- Binance supplies the closed 5-minute and 1-minute BTCUSDT candle colors.
- Polymarket Gamma and CLOB public endpoints supply the active BTC 5-minute market, token IDs, visible order books, fee schedule, and resolution result.
- Paper entries sweep fresh visible ask depth and use the market's fee schedule. Each stage is all-or-none; the bot never treats a price touch alone as a fill.
- A winning share pays $1 at official resolution; a losing share pays $0. Open-position value is marked from visible bids when sufficient fresh depth is available.

## Ledger migration

The approved replacement archives the current paper ledger under the attached data volume's `archive/` directory and starts a separate, empty $5,000 paper ledger. The old ledger file is left intact. The new ledger uses `btc-one-minute-pattern-ledger-v1.json`; later restarts restore it rather than resetting it again.

## Run and verify

```sh
npm test
npm start
```

- Dashboard: `/`
- Health: `/api/health` and `/api/healthz`
- Read-only state: `/api/state` and `/api/snapshot`

All strategy decisions and accounting are paper-only.
