# Anyclaw BTC 5-Minute Opposite-Side Dip-Recovery Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- Observe both UP and DOWN CLOB best asks from window open. Arm a signal side when its ask falls strictly below $0.40.
- After the first 30 seconds, when an armed signal side's ask reaches $0.70 or higher, immediately buy the opposite side.
- Buy exactly 300 shares per qualifying signal side. Each signal side may trigger once, for a maximum of two entries per window.
- Sweep the opposite side's current visible ask book with no price ceiling. Require full 300-share depth and enough paper cash; record actual fill prices and fees. If depth or cash is unavailable, keep the qualified trigger pending and retry until the window ends.
- Do not sell positions during a window and do not use a stop-loss. Hold filled shares to settlement: $1 per share if the purchased side wins and $0 if it loses.

## Account and history

The strategy starts with $10,000 paper capital. On this release, the existing ledger is archived and a fresh ledger starts; future restarts preserve the new ledger.

## Dashboard and API

The mobile-friendly dashboard shows UP/DOWN quotes, dip/recovery state, first-entry and second-entry win rates, current window, opposite-side sweep fills, settlement-only positions, equity, recent trades, and the archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app and Polymarket CLOB feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
