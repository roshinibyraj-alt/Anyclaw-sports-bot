# Polymarket BTC 5-minute paper bot

This service is a paper-only copy of the Polymarket BTC 5-minute limit bot. It does not sign transactions or submit real orders, and startup rejects `LIVE_TRADING=true`.

## Strategy

- After one minute, begin monitoring fresh best asks for UP and DOWN through the rest of the window.
- When exactly one side reaches a best ask of at least `$0.70`, place a simulated resting buy limit at `$0.70` on that side. If neither side qualifies before the window ends, skip the window. If both unexpectedly qualify, skip to avoid two-sided exposure.
- Confirm a buy only when the visible best ask reaches `$0.69` or lower. A confirmed resting-limit fill is recorded at the `$0.70` order price; visible ask depth determines whether the fill is partial or complete.
- Place a simulated resting take-profit sell at `$0.99`. Confirm it only when visible bid depth is available at `$0.99` or higher, and credit `$1.00` per filled share. No taker fees or maker rebates are applied to these modeled resting orders.
- Start with `$5,000` demo capital and a `200`-share base. At realized round net P&L of `−$300`, increase to `400` shares; at `−$700`, increase to `800` shares maximum. Floating P&L does not trigger a tier. Each increase stays in force until the round recovers to `+$300` and all positions in that round close.
- After a recovered round closes, start the next round at `200` shares. Wins or partial recovery below `+$300` do not reduce the latched size. At the `$0.70` limit, entries cost `$140`, `$280`, or `$560`; skip an order if available cash cannot cover its full cost rather than shrinking its size.
- Cancel unfilled entry orders at window end. Positions without a take-profit remain open until the market’s official resolution is available.

## Dashboard and history

The mobile-first dashboard shows cash, closed capital, realized P&L, the longest and current consecutive losing-trade streaks, the active round and sizing, current UP/DOWN asks, open positions, recent trades, and the closed-equity curve. A losing streak counts consecutive completed positions with negative realized P&L; a win or break-even position ends the current streak. The all-time high is retained in the active paper ledger. It identifies the execution mode as paper-only.

The strategy continues using `/data/btc-5m-flat-200-paper-v1.json` so deployment preserves the active ledger. Migration adds `$4,000` to the previous `$1,000` demo capital, cash, and closed-equity history while retaining realized P&L, trades, open positions, and the current round. The mobile dashboard shows the active share tier, next drawdown step, `$300` recovery target, and maximum size.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` provides the current paper state, and `/api/healthz` reports service health.

The bot uses Polymarket's public Gamma/CLOB market and order-book data for market discovery, visible-book fill simulation, and final settlement checks. No wallet credentials are required.
