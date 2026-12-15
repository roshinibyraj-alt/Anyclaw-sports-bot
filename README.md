# Anyclaw BTC 5m Flat-200 Paper Bot

This paper-only bot trades the UP and DOWN tokens in active BTC 5-minute Polymarket markets. It uses fixed 200-share entries and does not submit live orders.

## Strategy

- Wait until 60 seconds after a market window opens.
- If exactly one side's fresh best ask is at least $0.70, place a simulated resting buy limit at $0.70 for 200 shares.
- Confirm fills only when the visible best ask reaches $0.69 or lower. Fills use available displayed asks and may be partial; accounting records the limit price of $0.70.
- Rest a take-profit sell at $0.99. When visible best bids reach $0.99 or higher, simulate fills for a $1.00-per-share payout.
- Model no fees for either resting entry or take-profit sale.
- Cancel unfilled entry shares at window close. Hold any remaining position until official market resolution.
- If both sides qualify simultaneously, skip that window. Do not open a second position in the same window.
- Use a fixed $1,000 starting paper balance. Do not compound or change the 200-share size.
- No live order submission or wallet signing exists in this app.

The old paper ledger is archived on the mounted Railway volume before a clean $1,000 ledger starts. The dashboard shows the current order, open positions, account summary, recent trades, and equity history.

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
