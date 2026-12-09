# Anyclaw BTC / ETH Spot Grid — Paper Only

This service simulates a fixed-direction BTC-long / ETH-short grid. It has no wallet signer, trading-account authentication, or live order-submission route.

## Strategy

- Start a round with BTC long and ETH short. Allocate 2% of closed account equity to the initial pair, split equally; at $5,000 that is $50 margin per leg.
- Use a target leverage of 50× per leg. Published instrument tiers are checked; if 50× is unavailable for the order size, that order is blocked rather than silently reduced.
- Store the Coinbase spot BTC-USD and ETH-USD prices at round start as independent anchors. A 0.20% BTC drop adds $100 margin to BTC long; a 0.20% ETH rise adds $100 margin to ETH short. Each leg has up to 20 additions, subject to the shared margin-use guard.
- The anchors stay fixed for the whole round. If price crosses several levels between scans, one aggregated paper sweep uses the visible book once; partial fills and the levels they consumed are recorded.
- Each round's target is 4% of total **actual filled margin** across both legs. It grows with filled seed/add size and includes margin from a leg that was closed early. Before recovery mode, both legs close together only when a fresh full-depth exit plan is projected to leave at least that target after entry fees, exit fees, slippage and funding.
- When either leg reaches five filled adds, close the opposite leg using the paper book sweep, even if that opposite leg is currently at a loss. Record its fills, fees and P&L in account equity, but exclude its complete net P&L from progress toward the 4% target. This means the remaining leg may need to earn the full target by itself.
- Once the opposite leg is closed, the leg with five or more adds arms a trailing take-profit when its perps mark is 0.20% beyond its weighted average entry. Track the best favorable mark and close on a 0.20% retracement. The trailing exit may close before the 4% target; otherwise the existing target remains active. New grid adds to the heavy leg stop once the trail arms. A completed target/trail exit starts another round using initial margin recalculated at 2% of newly closed equity.

## Feeds and paper execution

- BTC-USD and ETH-USD spot last-trade prices and source timestamps come from Coinbase's public spot ticker endpoint. Stale or invalid spot trades block new seeds and grid additions; there is no fallback to a perpetual mark.
- Polymarket's public Perps API supplies marks, instrument metadata, funding, fees, and order books.
- Simulated execution sweeps visible Polymarket depth as IOC marketable-limit orders with a 25 bps price cap. Partial fills are recorded; a touched price alone never counts as a fill.
- When the public crypto fee schedule omits an applicable row, the bot records the tier-zero taker estimate of 0.05% (maker estimate 0.02%). Funding uses the most recent public rate and scheduled settlement timestamp. Actual charges may differ.
- The engine pauses new entries/adds if estimated initial margin would exceed 80% of equity or shared free margin is insufficient. This is not a liquidation-prevention guarantee. The top dashboard shows indicative cross-margin price estimates using 1 / published maximum leverage as a maintenance proxy plus the published liquidation-fee rate; it assumes the other leg stays at its current mark. The venue's actual maintenance-margin formula is not in the public feed, so these are not venue-confirmed liquidation prices.

At $5,000 starting equity, the seed pair plus 20 $100 additions per leg could reach about $205,000 gross notional (41× starting equity) before P&L changes; the 80% margin-use guard may stop adds earlier. This is paper math, not a safety or profit guarantee. Fast gaps, correlation breaks, funding changes and venue liquidation rules can cause losses beyond what this simulation models.

## Ledger reset

The approved one-time startup reset archives the previous paper ledger and begins a new $5,000 ledger with empty positions, trades, rounds and equity history. `PERPS_STARTUP_RESET_ID` must match the new reset request ID once; the saved marker makes later restarts idempotent. Keep the persistent Railway data volume attached so both the archive and new ledger survive deploys. No exchange credentials are required.

## Run and verify

```sh
npm test
npm start
```

- Dashboard: `/`
- Health: `/api/health` and `/api/healthz`
- Read-only state: `/api/snapshot` and `/api/state`
- Paper controls: `POST /api/perps/pause` and `POST /api/perps/resume`

All orders and ledger changes are paper-only.
