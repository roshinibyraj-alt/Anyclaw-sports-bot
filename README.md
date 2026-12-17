# Anyclaw BTC 5-Minute Last-Trade Drop Paper Bot

The service runs a paper-only strategy on Polymarket BTC 5-minute binary markets. UP and DOWN are monitored independently, and both sides may produce entries during the same window.

## Strategy

- Wait 30 seconds after each 5-minute market opens.
- Then evaluate each token's CLOB last-trade WebSocket event immediately.
- For each side independently, compare consecutive events no more than one second apart. Trigger when the previous price is at least `$0.60`, the next price is at least `$0.10` lower (`change <= -$0.10`), and the next price remains at or above `$0.35`.
- Each qualifying dip requests a new 100-share buy on that same side. Repeated qualifying dips can trigger repeatedly.
- Execute immediately against the visible best-ask book, sweeping available ask levels and recording each actual fill price. If depth or paper cash is insufficient, record a partial fill and cancel the unfilled remainder.
- Apply the market's advertised taker fee schedule when available. If market fee metadata is absent, use the configured crypto fee fallback formula. There are no maker rebates.
- Hold every filled position through the end of its window and settle at the official market result. There is no take-profit or stop-loss.

This is a simulation only. It has no signing or real-order execution path.

## Dashboard and ledger

The mobile-first dashboard shows fresh last-trade ticks, best asks, the latest tick per side, trigger and buy counts, current marketable buys, open-position marks, fees, settlement outcomes, and the equity curve. It distinguishes available paper cash from fully marked equity and does not value unresolved positions at zero when no trustworthy mark exists.

On first startup with the new strategy, the previous paper ledger is copied to an archive and the new strategy starts with `$5,000`. The original ledger remains intact on Railway's persistent `/data` volume.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` provides the current paper state, and `/api/healthz` reports service health.

The bot uses public Polymarket Gamma/CLOB market data for BTC market discovery, order books, last-trade WebSocket updates, and official resolution. No wallet credentials are required.
