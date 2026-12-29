# Anyclaw BTC 5-Minute Opposite-Side Paper Bot

This service runs a paper-only strategy on Polymarket BTC five-minute UP/DOWN markets. It does not sign transactions or submit live orders.

## Strategy

- Track UP and DOWN CLOB best asks. Arm a signal-side level when its ask falls strictly below $0.40, $0.35, $0.30, $0.25, $0.20, $0.15, $0.10, or $0.05.
- A reached level can trigger once when its signal-side ask recovers above $0.55 and at or below $0.60.
- Reverse the purchase side: an UP trigger buys DOWN; a DOWN trigger buys UP. Level sizes are 100 through 800 shares in +100-share steps.
- The first filled position locks that window to its purchased side. Later entries can only buy that same side; triggers that would buy the other side are blocked.
- Sweep visible asks through $0.99 and record actual visible fill prices. Require full depth and enough paper cash including fees; do not record partial entries.
- Never sell a position intra-window. Hold positions on the locked side to the official five-minute market resolution.
- Each position settles for $1 per share if its side wins and $0 if it loses. Paper positions can therefore lose their full entry cost.

## Account and history

The strategy starts with $10,000 paper capital. On this release, the existing ledger is archived and a fresh ledger starts; future restarts preserve the new ledger.

## Dashboard and API

The mobile-friendly dashboard shows UP/DOWN quotes, trigger-side levels, opposite-side purchases, current window, paper account, positions, equity curve, recent trades, and the archive marker.

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` and `/api/snapshot` expose read-only paper state.
- `/api/healthz` reports app and Polymarket CLOB feed status.
- `LIVE_TRADING=true` stops startup as a safety measure.

No API keys, wallet credentials, or private signing secrets are required.
