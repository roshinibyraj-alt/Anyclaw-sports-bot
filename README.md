# Anyclaw BTC 5m Side-Lock Paper Bot

This paper-only bot watches the UP and DOWN tokens in the active BTC 5-minute Polymarket market and locks new entries to the first side that reaches a price rung.

## Strategy

- During the first 180 seconds of each 5-minute window, monitor both outcome books.
- The first side whose fresh best ask reaches $0.40 or lower locks the window; the opposite side is frozen for new buys.
- The locked side can buy 100 shares at each rung when its fresh best ask is at or below $0.40, $0.30, or $0.20.
- A qualifying rung simulates an immediate taker buy using only visible asks no higher than that rung, the current market fee schedule, and available paper cash.
- At the three-minute cutoff, any remaining rungs on the locked side become taker buys at then-visible asks. If neither side triggered a rung, timeout buys apply to both sides.
- Rungs are all-or-none; no fills are assumed from price alone. A side can reach 300 shares; when neither side triggered by timeout, both sides can reach 300 shares each.
- Any opposite-side positions already filled remain open. The positions share one $5,000 paper balance.
- If the bot starts or restarts after a window has already opened, it skips that partial window and begins with the next full window.
- Hold every filled position until official market resolution. There is no take-profit, stop-loss, flip, or recovery buy.
- No live order submission or wallet signing exists in this app.

The active ledger is reset to $5,000 for this strategy. The prior paper ledger is archived on the mounted Railway volume before the new ledger is written.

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
