# Anyclaw BTC Martingale — Paper Only

This service simulates a single BTC-USD perpetual martingale cycle. It has no wallet signer, trading-account authentication, or live order-submission route.

## Strategy

- Begin with a LONG BTC position. Use 1% of current paper equity as initial margin at 50× leverage. After a take-profit, alternate LONG/SHORT and recalculate the 1% base from updated equity.
- For each 0.50% adverse BTC-USD perpetual mark move from the previous order's actual average fill price, add a position with twice the previous entry's target margin. The initial entry counts toward a maximum of seven total entries.
- Close the entire position when the BTC perpetual mark moves 1% favorably from the weighted average paper fill price. After the close, start the opposite direction.
- Keep the existing 80% cross-margin-use guard and the venue's published leverage-tier, minimum-notional and market-notional checks. These may block an add before the seven-entry ceiling. No stop-loss is configured.

At a $5,000 starting balance, the initial margin is $50. The requested margin sequence through seven total entries sums to 127% of cycle-start equity before price changes, fees or funding. The 80% guard and available margin can therefore stop later adds; seven is a hard maximum, not a promise that all entries will fill.

## Feeds and paper execution

- Polymarket's public Perps API supplies BTC marks, contract metadata, funding, fee schedules and order books. The same BTC perpetual mark drives adverse-step and take-profit checks.
- Simulated execution sweeps visible BTC depth as IOC marketable-limit orders with a 25 bps price cap. Partial fills are recorded; a mark touch alone never counts as a fill.
- The simulator charges taker fees from the public fee schedule when available. If the applicable crypto row is missing, it uses the documented tier-zero estimate of 0.05%. Funding uses the latest public rate and scheduled settlement time. Actual charges may differ.
- The dashboard's liquidation price is a model estimate using public contract data, not a venue-confirmed liquidation price. The 80% guard blocks new margin additions but does not guarantee against liquidation or loss.

## Ledger reset

The approved one-time startup reset archives the previous paper ledger and starts a new $5,000 ledger with no positions, trades, cycles or equity history. `PERPS_STARTUP_RESET_ID` must match the reset request ID once; the saved marker makes later restarts idempotent. Keep the persistent Railway data volume attached so both the archive and the new ledger survive deployments.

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
