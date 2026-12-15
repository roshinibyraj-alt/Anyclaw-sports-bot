# Polymarket BTC 5-minute paper bot

This service simulates one BTC Up/Down binary position per 5-minute window. It is paper-only: it does not sign transactions or submit real orders, and startup rejects `LIVE_TRADING=true`.

## Strategy

- After one minute, begin monitoring fresh best asks for UP and DOWN through the rest of the window.
- When exactly one side reaches a best ask of at least `$0.70`, place a simulated resting buy limit at `$0.70` on that side. If neither side qualifies before the window ends, skip the window. If both unexpectedly qualify, skip to avoid two-sided exposure.
- Confirm a buy only when the visible best ask reaches `$0.69` or lower. A confirmed resting-limit fill is recorded at the `$0.70` order price; visible ask depth determines whether the fill is partial or complete.
- Place a simulated resting take-profit sell at `$0.99`. Confirm it only when visible bid depth is available at `$0.99` or higher, and credit `$1.00` per filled share. No taker fees or maker rebates are applied to these modeled resting orders.
- Start with `$1,000`. The base stake is 1% of closed capital as a dollar amount, converted to shares at the `$0.70` entry limit. Reduce it to available cash if needed.
- Use anti-martingale sizing: each completed winning position advances the next stake by 3×, for at most two increases above base (1× → 3× → 9×). If the position entered at 9× also wins, the next stake returns to 1× base. A completed losing position resets sizing to 1×; a break-even position leaves it unchanged. An incomplete position does not advance sizing.
- Keep sizing progression separate from profit-round accounting. The round remains open until cumulative realized round P&L is positive and every position in that round has closed; the next base stake then compounds from updated closed capital without resetting the win progression.
- Cancel unfilled entry orders at window end. Positions without a take-profit remain open until the market’s official resolution is available.

## Dashboard and history

The mobile-first dashboard shows cash, closed capital, realized P&L, the longest and current consecutive losing-trade streaks, the active round and sizing, current UP/DOWN asks, open positions, recent trades, and the closed-equity curve. A losing streak counts consecutive completed positions with negative realized P&L; a win or break-even position ends the current streak. The all-time high is retained in the active paper ledger. It identifies the execution mode as paper-only.

The current strategy uses a separate ledger at `/data/btc-5m-limit-martingale-paper-v2.json`. The anti-martingale update migrates the existing ledger in place, preserves its balance and completed trade history, and starts the new win progression at base sizing. The dashboard displays the ledger's original archive counts when available.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` provides the current paper state, and `/api/healthz` reports service health.

The bot uses Polymarket's public Gamma/CLOB market and order-book data for market discovery, visible-book fill simulation, and final settlement checks. No wallet credentials are required.
