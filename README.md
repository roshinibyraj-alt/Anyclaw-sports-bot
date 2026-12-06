# Anyclaw BTC / ETH / SOL Perps — Paper Only

This service simulates a BTC-led perpetual trend strategy with an ETH or SOL cross-asset hedge. It does not sign transactions, authenticate to a trading account, submit orders, or place live trades.

## Data and execution

- Perpetual marks, instrument metadata, funding rates, fee schedules, and visible books come from Polymarket's public Perps API.
- Closed 5-minute reference candles come from Hyperliquid's public info API. A stale or missing mark, book, or candle blocks new entries.
- Entries and exits are simulated as IOC marketable-limit orders that sweep visible book depth, with a 25 bps price cap. Partial fills are recorded; the simulation never assumes a passive maker order filled just because a price was touched.
- Crypto fee rows are not always present in the public fee response. When absent, the dashboard labels the tier-0 estimate of 0.05% taker / 0.02% maker; this strategy uses taker fills. Funding uses the last public rate and scheduled funding time. Both may differ from an actual account's charges.
- The current public instrument feed exposes maximum leverage and notional risk tiers, but not maintenance-margin formulas. The paper account reports initial-margin estimates, not liquidation prices.

## Strategy

1. Trigger from BTC's latest closed 5-minute move when it reaches at least 0.5 of recent ATR. The 15-minute normalized return adjusts the score but cannot veto the entry; 1-hour direction is context only.
2. Compare ETH and SOL against the BTC direction using a composite score weighted 70% to 5-minute momentum and 30% to 15-minute momentum. If BTC has at least a 0.25 normalized-score edge over the weaker relative alt, enter BTC in its 5-minute direction and hedge with that ETH/SOL contract in the opposite direction.
3. Estimate hedge beta from up to 144 aligned 5-minute returns. Hedge notional is beta-adjusted, starts at half beta, and is clamped to 20%–75% of BTC notional.
4. Size the pair so the sum of per-leg adverse stress losses is at most 5% of current equity for BTC +/-$10,000 in one hour and beta/residual-based ETH/SOL moves. Gross exposure is also capped at 2x equity. New positions use the current contract risk-tier leverage ceiling, but the notional cap—not maximum leverage—sets the actual risk.
5. Do not double down or add to losing positions. Close the whole pair on a 2R net target (at least twice estimated round-trip costs), a 1%-of-equity round stop, two confirmed opposite 5-minute BTC signals, three neutral 5-minute signals, a 12-hour time stop, or a breached modeled stress cap.
6. Recalculate sizing from closed account equity after the round is fully closed. This is compounding in the paper ledger; it is not a profit guarantee.

Stress-loss figures are model outputs, not promises that the account will survive every move. Real gaps, spread changes, outages, funding changes, correlation breaks, and liquidation rules can produce losses beyond the modeled scenario.

## Ledger migration

The Anyclaw wallet-copy ledger is no longer loaded by the application. On the first start of the perps strategy, the app copies the existing `state-<wallet>.json` to `DATA_DIR/archive/legacy-wallet-copy-ledger.json` when present, leaves the source file untouched, and creates a separate `perps-trend-cross-hedge-v1.json` ledger. The fresh perps balance defaults to $5,000 and can be changed with `PERPS_START_BALANCE`.

Railway should keep `DATA_DIR=/data` and its existing persistent volume. No exchange credentials or secrets are required.

## Run and verify

```sh
npm test
npm start
```

- Dashboard: `/`
- Health: `/api/health` and `/api/healthz`
- Read-only state: `/api/snapshot` and `/api/state`
- Paper controls: `POST /api/perps/pause` and `POST /api/perps/resume`

The HTTP API contains no live order-submission route.
