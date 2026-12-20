# Anyclaw BTC 5-Minute Volatility-Value Paper Bot

The service runs one paper-only BTC value strategy on Polymarket's 5-minute UP/DOWN markets. It estimates settlement probability from BTC movement and realized volatility, then compares that estimate with executable CLOB asks.

## Strategy

- Require the exact Polymarket BTC market's Chainlink price-to-beat reference. If the reference is missing, stale, or does not match the window, do not enter.
- Use Coinbase BTC-USD live spot and its last 20 completed one-minute returns to estimate per-minute volatility. This keeps both the live price and the Polymarket Chainlink opening reference in USD. The probability model assumes zero drift and approximates the midpoint of the final 60-second Chainlink TWAP; it is not calibrated or guaranteed.
- Begin evaluating 30 seconds after the window opens. Stop opening positions after four minutes, leaving at least one minute for the market's closing TWAP and resolution.
- Compare the model's UP and DOWN probabilities with fresh executable CLOB asks. Subtract a five-percentage-point model uncertainty haircut, estimate actual taker fees, and require at least three percentage points of remaining net edge.
- Make at most one entry per window, choosing the side with the strongest qualifying edge. Do not average, re-enter, or force a trade when no edge qualifies.
- Cap each entry at `$50` total cost including fees and cap unresolved exposure at `$250`. Sweep only visible ask levels that remain below the probability/fee-adjusted price ceiling. Record actual level fills and fees; cancel unfilled shares.
- Hold filled shares through official market resolution. Do not use take-profit, stop-loss, or live orders.

This strategy is a testable approximation, not evidence of profitability. Execution remains paper-only and has no wallet-signing or real-order path.

## Dashboard and ledger

The mobile-first dashboard shows BTC spot and opening reference, modeled side probabilities and edges, UP/DOWN asks, current entries, open-position marks, fees, settlement outcomes, and the equity curve. It distinguishes available paper cash from fully marked equity and does not value unresolved positions at zero when no trustworthy mark exists.

On rollout, the previous paper ledger is copied to an archive and the updated strategy starts with `$5,000`. The prior ledger remains intact on Railway's persistent `/data` volume; future code-only updates preserve the new ledger.

## Run and verify

- `npm start` starts the service.
- `npm test` runs the test suite.
- `/api/state` provides the current paper state, and `/api/healthz` reports service health.

The bot uses public Polymarket Gamma/CLOB data, the public Chainlink opening-reference endpoint, and public Coinbase BTC-USD ticker/candle feeds. No wallet credentials are required.
