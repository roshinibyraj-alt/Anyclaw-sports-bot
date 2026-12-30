# Anyclaw BTC 5-Minute Independent Dip-Recovery Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- Observe both UP and DOWN CLOB best asks from window open. Arm a side when its ask falls strictly below $0.40.
- Monitor both sides for dips below $0.40 from window open. After the first 30 seconds, when a dipped side's ask reaches $0.70 or higher, post one resting buy limit at $0.50.
- Buy exactly 300 shares per qualifying side. UP and DOWN are independent, so one window can have one UP and one DOWN entry.
- Keep the limit order resting until the ask is at or below $0.50 and the full 300-share visible depth and fees are available. Record the entry at the $0.50 limit; cancel an unfilled order when the window ends.
- A same-side best bid at or below $0.20 triggers a marketable paper sell against visible bids. Record actual exit prices and fees; an unsold remainder keeps its stop active and can settle if depth remains unavailable.
- Positions not stopped settle for $1 per share if their side wins and $0 if it loses.

## Account and history

The strategy starts with $10,000 paper capital. On this release, the existing ledger is archived and a fresh ledger starts; future restarts preserve the new ledger.

## Dashboard and API

The mobile-friendly dashboard shows UP/DOWN quotes, dip/recovery state, first-entry and second-entry win rates, current window, positions, stop status, equity, recent trades, and the archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app and Polymarket CLOB feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
