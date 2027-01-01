# Anyclaw BTC 5-Minute $100 Plus Losses Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- UP and DOWN run independently. Each side places resting buy limits at $0.40, $0.30, $0.20, and $0.10 when its ask reaches each rung.
- Keep the prior $50 sizing basis: 500 base shares per rung. Deeper-rung sizes increase only to cover the combined marked deficit at the next-rung-up anchor; raising the profit target does not raise the base stake.
- The target starts at $100 plus unrecovered net losses from earlier rounds. Partial profits reduce carried losses; hitting the adjusted target closes both sides and clears the carry.
- The take-profit price is recalculated from the current round target, realized P&L, open cost basis, and the other side's visible liquidation value.
- After a target hit, the bot can start another cycle in the same five-minute window until 2:50 elapsed. A cycle already active at that cutoff can continue managing until the five-minute cutoff.
- At the five-minute cutoff, unfilled buys are cancelled and open shares are sold into visible bids with taker fees. Any shares that lack visible depth wait for official market settlement.
- Resting limit buys and take-profit limit fills are modeled without fees. The strategy uses no stop-loss.

## Account and history

The strategy starts with $10,000 paper capital. On this release, the existing 15-minute ledger is archived and a fresh five-minute ledger starts; future restarts preserve the new ledger.

## Dashboard and API

The mobile-friendly dashboard shows UP/DOWN quotes, rung orders, dynamic side take-profit prices, combined window P&L, open positions, equity, recent trades, and the archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app and Polymarket CLOB feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
