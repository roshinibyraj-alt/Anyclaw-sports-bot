# Anyclaw BTC 5-Minute Last-Trade Drop Paper Bot

The service runs a paper-only strategy on Polymarket BTC 5-minute binary markets. UP and DOWN are monitored independently, and both sides may produce entries during the same window.

## Strategy

- Wait 30 seconds after each 5-minute market opens.
- Then evaluate each token's CLOB last-trade WebSocket event immediately.
- For each side independently, compare consecutive events no more than one second apart. The previous price must be at least `$0.60`.
- From 0:30 to 2:00 into the window, trigger on a drop of at least `$0.10` when the current price remains at or above `$0.35`.
- From 2:00 to window close, remove the `$0.35` current-price floor. Start with a `$0.10` drop requirement and increase it by `$0.02` every 20 seconds.
- Each qualifying dip requests a new buy on that same side: 300 shares from 1:00 to 2:00, and 100 shares at other times. Repeated qualifying dips can trigger repeatedly.
- Execute immediately against the visible best-ask book, sweeping available ask levels and recording each actual fill price. If depth or paper cash is insufficient, record a partial fill and cancel the unfilled remainder.
- Apply the market's advertised taker fee schedule when available. If market fee metadata is absent, use the configured crypto fee fallback formula. There are no maker rebates.
- Hold every filled position through the end of its window and settle at the official market result. There is no take-profit or stop-loss.

This is a simulation only. It has no signing or real-order execution path.

## Dashboard and ledger

The mobile-first dashboard shows fresh last-trade ticks, best asks, the latest tick per side, trigger and buy counts, current marketable buys, open-position marks, fees, settlement outcomes, and the equity curve. It distinguishes available paper cash from fully marked equity and does not value unresolved positions at zero when no trustworthy mark exists.

On rollout, the previous paper ledger is copied to an archive and the updated strategy starts with `$5,000`. The prior ledger remains intact on Railway's persistent `/data` volume; future code-only updates preserve the new ledger.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` provides the current paper state, and `/api/healthz` reports service health.

The bot uses public Polymarket Gamma/CLOB market data for BTC market discovery, order books, last-trade WebSocket updates, and official resolution. No wallet credentials are required.
