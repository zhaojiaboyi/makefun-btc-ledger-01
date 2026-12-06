# Strategy

The score is the final BTC multiplied by one minus the worst drawdown of the equity
curve, so this bot is built backwards from that formula: protect the BTC first, and
only spend risk where a trend is already established.

## How it decides

- **One position at a time, minimum size.** Every buy is 20% of total holdings, the
  smallest the market allows. A single position can therefore only move the equity
  curve by a fifth of its own move, which caps what any one bad entry can do to the
  drawdown term.
- **Trend entry.** Per asset, the bot keeps a 12-candle and a 48-candle EMA of the
  BTC-quoted closes. It buys only when the fast EMA clears the slow EMA by at least
  0.15% and the close is above both, after at least 12 candles of history — an
  uptrend that already exists, not a prediction of one. A volatility gate sits in
  front of the signal: while the asset's 15-minute realized volatility (24-candle
  window) runs over 0.5%, no entry is taken, because entering into turbulence buys
  exactly the drawdown the score punishes.
- **Fast, mechanical exits.** It sells the whole position when the close falls below
  the fast EMA (trend broken), when the position's mark gives back 1.2% from its peak
  mark since entry (trailing stop), or after 64 steps (16 hours) at the latest. A
  4-hour cooldown follows every exit, so it cannot churn fees in sideways chop.
- **Portfolio brake.** The bot mirrors the house ledger in exact integer arithmetic
  (balances, fills at the next open, the 0.3% fee) and marks its equity at the latest
  closes each step. If that estimate ever sits more than 1% below its peak, it stops
  opening positions for the rest of the window and sits in BTC.
- **Eligibility fallback.** An entry with no filled trade takes no prize, so if nothing
  has filled by step 232 of 288 it takes one 20% buy on the mildest available signal
  (close above the fast EMA), still under the same exit rules.
- **Late-window discipline.** No new entries after step 276: an order on the last step
  never fills, and a position opened at the very end would only pay fees into the
  forced closing sale.

Everything is deterministic — no randomness, no clock, no network — so the two graded
runs answer identically. Fees are the silent drawdown: at 0.3% a side, the bot's
cooldown and one-position rule keep turnover to a handful of round trips at most.
