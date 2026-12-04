# STRATEGY.md — BTC Ledger bot

## How the bot decides

A slow EMA trend rider with a trailing stop, one decision per 15-minute
candle line, per asset (ETH, SOL, RAY, each quoted in BTC).

- **Signal.** Two exponential moving averages of closes per asset: fast
  EMA-72 (18 hours) and slow EMA-216 (54 hours). Both seed at the first
  close seen.
- **Buy.** When the fast EMA crosses above the slow EMA and the bot holds
  none of that asset, buy **20% of total holdings**.
- **Sell.** When the fast EMA crosses back below the slow EMA, sell **100%**
  of the position.
- **Trailing stop.** While holding, track the highest close since the entry
  filled. If a close falls **5%** below that peak, sell 100%.
- **No re-entry** until a fresh cross: a flat market is left alone instead
  of churned.
- **Fill tracking.** An order fills at the asset's next candle open, so the
  bot counts an order as filled only when the asset's next line arrives
  exactly one step (15 minutes) later. If the next line is later (the asset
  had no candle at the next step), the order was rejected and the bot's
  bookkeeping resets without changing its held state.

## Why this shape

The practice window (Dec 1-4, 288 steps) was studied first, along with the
kit's baselines:

- 15-minute returns against BTC are noisy and slightly mean-reverting
  (lag-1 autocorrelation about -0.13 for ETH, -0.16 for SOL), while all
  three assets drifted +7-10% over the 72 hours.
- The kit's momentum baseline trades every candle and bleeds out on fees
  (0.3% a side, about one step's volatility): it scores 0.62 BTC after 440
  trades, paying 23% of the starting capital in fees.
- Faster EMA pairs (6/24, 12/48) also underperform: late entries plus
  whipsaw exits. The slower the filter, the better on this window, up to
  about 72/216; slower still (96/288) is within noise of it, so 72/216 was
  chosen as the middle of the stable family rather than the extreme.

## Measured results (local replay, exact integer engine)

| Window | Score (pBTC) | Final (BTC) | Worst drawdown | Trades |
|---|---|---|---|---|
| Practice Dec 1-4 | 1,004,541,500,618 | 1.0226 | 1.77% | 13 |
| Practice reversed (down market, same volatility) | 997,756,520,641 | 0.9989 | 0.11% | 4 |
| Practice, buy-and-hold for comparison | 1,054,375,555,056 | 1.0809 | 2.45% | 3 |
| Practice reversed, buy-and-hold | 821,559,818,874 | 0.9135 | 10.06% | 3 |

Buy-and-hold wins if the final window drifts up and loses badly if it
drifts down. The slow trend filter is the robust middle: near 1 BTC in
either regime, with fees under 1% of starting capital. The 5% trailing
stop never fired in either test window; it is cheap insurance against a
sharp break between crosses.

## Determinism and limits

- No randomness, no clock, no environment: the same candles always give
  the same decisions. Two local replay runs give byte-identical scores.
- No imports, one file (`main.ts`), erasable TypeScript; reads stdin lines
  and answers each before reading the next.
- Only floats are the two EMAs (signals only); all money math is the
  replay engine's exact integer arithmetic.
- The bot never trades on the first line of an asset (no history yet) and
  answers `hold` to any line it cannot parse, staying in lockstep.
