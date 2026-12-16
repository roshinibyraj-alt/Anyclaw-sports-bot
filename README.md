# BTC 5-minute shadow-cycle paper bot

This service runs two independent paper strategies on Polymarket BTC 5-minute markets. It does not sign transactions or submit real orders, and startup rejects `LIVE_TRADING=true`.

## Strategy

- Both independent paper accounts start at `$5,000`; both request a flat `200` shares per entry.
- The main strategy starts active. After one minute, monitor fresh valid UP/DOWN best asks until one side reaches `$0.70`. Rest a 200-share buy at `$0.70`; a visible ask at or below `$0.69` confirms a fill at the resting price, limited by visible depth. If neither side qualifies, skip the window; if both qualify at once, skip the ambiguous signal.
- After a filled main position reaches window close without any take-profit fill, count that signal as a loss and put the main strategy into shadow mode immediately. In shadow mode, the next qualifying signal reactivates the main strategy and counts as trade one; the next qualifying signal is trade two, after which the main strategy returns to shadow. Unfilled orders do not count as losses.
- Whenever a signal arrives while the main strategy is already shadowing, the independent opposite strategy may buy the other side immediately at visible ask depth. It uses up to 200 shares and the market's advertised taker fee schedule (with a 5% fallback only when market fee metadata is missing). It does not share the main account's cash, positions, trades, or P&L.
- Each strategy uses a simulated resting take-profit at `$0.99`. A visible bid at or above `$0.99` with sufficient size confirms the fill and credits `$1.00` per share without taker fees. A position with no TP by window close counts as a strategy loss; any remaining shares stay open for official resolution, with realized P&L recorded separately from the strategy's TP/no-TP result.
- After an opposite-side TP win, that strategy shadows until the main strategy is shadowing again. If the main strategy is already shadowing at the win, the opposite strategy can take the next eligible shadow signal. It can place at most one entry per window.
- Data-quality checks require fresh valid quotes and visible executable ask depth. There are no extra directional filters. All orders are simulated; live trading remains disabled.

## Dashboard and history

The mobile-first dashboard keeps the main and opposite strategy accounts, positions, trade results, and equity curves separate. It shows both cycle modes, current UP/DOWN asks, the current window decision, open positions, and the most recent results.

The replacement uses `/data/btc-shadow-cycle-dual-paper-v1.json`. On first startup, the previous paper ledger is copied to an archive and left intact; both new strategies start with fresh `$5,000` accounts and empty histories.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` provides the current paper state, and `/api/healthz` reports service health.

The bot uses Polymarket's public Gamma/CLOB market and order-book data for market discovery, visible-book fill simulation, and final settlement checks. No wallet credentials are required.
