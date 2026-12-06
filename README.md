# Anyclaw BTC / ETH Paired Spread — Paper Only

This service simulates a live-mark BTC-long/ETH-short relative-spread strategy. It does not sign transactions, authenticate to a trading account, submit orders, or place live trades.

## Data and execution

- Perpetual marks, instrument metadata, funding rates, fee schedules, and visible books come from Polymarket's public Perps API.
- Closed 5-minute reference data is used to estimate BTC/ETH beta and stress; candle direction and candle shape are not entry signals. A stale or missing mark, book, or required beta sample blocks entries.
- Entries and exits are simulated as IOC marketable-limit orders that sweep visible book depth, with a 25 bps price cap. Partial fills are recorded; the simulation never assumes a passive maker order filled just because a price was touched.
- Crypto fee rows are not always present in the public fee response. When absent, the dashboard labels the tier-0 estimate of 0.05% taker / 0.02% maker; this strategy uses taker fills. Funding uses the last public rate and scheduled funding time. Both may differ from an actual account's charges.
- The current public instrument feed exposes maximum leverage and notional risk tiers, but not maintenance-margin formulas. The paper account reports initial-margin estimates, not liquidation prices.

## Strategy

1. When fresh BTC/ETH marks and rolling beta are ready, open a seed LONG BTC / SHORT ETH pair. Direction is fixed; there is no candle-pattern entry.
2. Lock the rolling beta for the round and track the relative log spread `ln(BTC) - beta × ln(ETH)`. Add one fixed-size matched pair each time that spread moves another 0.5% against the seed. Adds never double in size.
3. Estimate beta from up to 144 aligned 5-minute returns. Size ETH short notional from the beta-adjusted BTC notional so the pair targets relative exposure rather than a standalone BTC bet.
4. Each tranche uses up to 0.8% of equity in modeled stress risk. Stop adding at 4% of equity; keep the existing 5% hard guard for BTC +/-$10,000/hour and beta/residual-based ETH stress. Gross exposure remains capped at 2x equity.
5. Close both legs of an individual tranche together only when its combined net P&L, including entry fees, estimated exit fees and funding, reaches at least 2x estimated round-trip costs. A 1%-of-equity round stop, 12-hour time stop and breached 5% stress cap flatten the remaining pair.
6. After a forced stop, wait five minutes before seeding again. New tranche sizing uses current equity and remaining stress capacity; this is paper compounding, not a profit guarantee.

Stress-loss figures are model outputs, not promises that the account will survive every move. Real gaps, spread changes, outages, funding changes, correlation breaks, and liquidation rules can produce losses beyond the modeled scenario.

## Ledger migration

The wallet-copy ledger is separate and remains archived. This strategy change preserves the existing perps ledger, trade history, balance and reset marker in place; it does not create a fresh account or reset history. The existing persistent data directory must remain attached.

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
