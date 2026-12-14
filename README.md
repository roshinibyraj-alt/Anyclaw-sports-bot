# Anyclaw BTC 5m Independent-Rung Paper Bot

This paper-only bot independently watches the UP and DOWN tokens in the active BTC 5-minute Polymarket market.

## Strategy

- During the first 180 seconds of each 5-minute window, monitor both outcome books independently.
- Each side can buy 100 shares once at each rung when its fresh best ask is at or below $0.40, $0.30, or $0.20.
- If a price qualifies but a full 100-share fill is not yet available, keep watching for a qualifying price and enough visible depth until the three-minute entry cutoff.
- A qualifying rung simulates an immediate taker buy using only visible asks no higher than that rung, the current market fee schedule, and available paper cash.
- Rungs are all-or-none; no fills are assumed from price alone. Each side can reach 300 shares, or 600 total shares per window.
- UP and DOWN do not cancel, block, or reverse each other. The positions share one $5,000 paper balance.
- Hold every filled position until official market resolution. There is no take-profit, stop-loss, flip, or recovery buy.
- No live order submission or wallet signing exists in this app.

The initial ledger is reset to $5,000 for this strategy. The prior paper ledger is archived on the mounted Railway volume before the new ledger is written.

## Run and test

Requires Node.js 20 or newer. There are no runtime package dependencies.

```sh
npm start
npm test
```

The service listens on Railway's `PORT` (default 8080). The paper ledger is stored under `DATA_DIR` (default `./data`).

## Endpoints

- `GET /api/health`
- `GET /api/healthz`
- `GET /api/state`
- `GET /api/snapshot`
- `/` — mobile-first paper dashboard

`LIVE_TRADING=true` is rejected at startup.
