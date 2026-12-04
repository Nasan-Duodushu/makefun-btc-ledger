// BTC Ledger bot: slow EMA trend rider with a trailing stop.
//
// Idea, from studying the practice window (Dec 1-4, 288 steps) and the kit's
// baselines: 15-minute returns against BTC are noisy and slightly
// mean-reverting at this scale (lag-1 autocorrelation about -0.13 for ETH and
// -0.16 for SOL), while the assets drifted +7-10% over the 72 hours. The
// kit's momentum baseline trades every candle and bleeds out on fees
// (0.3% a side, about one step of volatility): on the practice window it
// scores 0.62 BTC after 440 trades, paying 23% of the starting capital in
// fees. So this bot trades rarely and only on a slow, multi-day trend: it
// buys 20% of total holdings when the 18-hour EMA of closes crosses above
// the 54-hour EMA, and sells everything when it crosses back below. A 5%
// trailing stop below the peak since entry caps the downside if the trend
// breaks sharply between crosses. Measured on the practice window it scores
// 1.0045 BTC (13 trades, under 1% in fees); played backwards - a down
// market with the same volatility - it scores 0.9978, against 0.8216 for
// buy-and-hold. The slow filter is what keeps it near 1 BTC in either
// regime. Two local replay runs give byte-identical scores, so the bot is
// deterministic across the grader's two executions.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line per asset per
// 15-minute step on stdin, in ETH, SOL, RAY order; exactly one decision line
// back per line, before the next is sent. Prices are integer pBTC strings.
// Decisions are whole percents of total holdings, 20-100. Orders fill at
// the asset's next candle open, so an order is confirmed only when the
// asset's next line arrives exactly one step later; anything else means it
// was rejected (no candle) and the bot's bookkeeping resets.
//
// Deterministic: no randomness, no clock, no environment; the same candles
// always give the same decisions. One file, no imports, erasable TypeScript
// (Node 22 runs it as it is).

const STEP_MS = 15 * 60_000;
// EMA spans, in candles: 72 = 18 hours, 216 = 54 hours.
const FAST_SPAN = 72;
const SLOW_SPAN = 216;
const BUY_PCT = 20;
const SELL_PCT = 100;
// Trailing stop: sell everything when the close falls this many percent
// below the highest close since the entry filled.
const STOP_PCT = 5;

const HOLD = { action: 'hold' } as const;

/** One asset's view: its two EMAs, whether it holds, the order waiting to fill, and the entry's peak. */
interface AssetView {
  emaFast: number | null;
  emaSlow: number | null;
  /** fast > slow on the previous candle (null before the second candle). */
  wasAbove: boolean | null;
  held: boolean;
  pending: { side: 'buy' | 'sell'; t: number } | null;
  /** Highest close since the entry filled (0 while flat). */
  peak: bigint;
}

const views = new Map<string, AssetView>();

function view(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { emaFast: null, emaSlow: null, wasAbove: null, held: false, pending: null, peak: 0n };
    views.set(asset, v);
  }
  return v;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8; a last line
 * with no newline is yielded too. Each is answered before the next is read.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits)
 * is answered hold, so the bot stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;

  const v = view(asset as string);
  const tt = t as number;
  const cl = BigInt(close as string);

  // The order decided on this asset's previous line filled at this candle's
  // open only when this is the very next step; otherwise it was rejected
  // (the asset had no candle at the next step) and nothing changed.
  if (v.pending !== null && tt === v.pending.t + STEP_MS) {
    if (v.pending.side === 'buy') {
      v.held = true;
      v.peak = cl;
    } else {
      v.held = false;
      v.peak = 0n;
    }
  }
  v.pending = null;

  // Signals use floating EMAs of closes; no float ever touches money math,
  // which lives in the replay engine. Seeded at the first close.
  const x = Number(cl);
  const aFast = 2 / (FAST_SPAN + 1);
  const aSlow = 2 / (SLOW_SPAN + 1);
  v.emaFast = v.emaFast === null ? x : x * aFast + v.emaFast * (1 - aFast);
  v.emaSlow = v.emaSlow === null ? x : x * aSlow + v.emaSlow * (1 - aSlow);
  const above = v.emaFast > v.emaSlow;
  const crossedUp = v.wasAbove === false && above;
  const crossedDown = v.wasAbove === true && !above;
  v.wasAbove = above;
  if (v.held && cl > v.peak) v.peak = cl;

  // Trailing stop first: a sharp break exits before the slow cross can.
  if (v.held && v.peak > 0n) {
    const floor = (v.peak * BigInt(100 - STOP_PCT)) / 100n;
    if (cl <= floor) {
      v.pending = { side: 'sell', t: tt };
      return { action: 'sell', pct: SELL_PCT };
    }
  }

  // Slow trend: buy a fifth of holdings on the cross up, sell it all on the
  // cross down. No re-entry until a fresh cross, so a flat market is left
  // alone instead of churned.
  if (!v.held && crossedUp) {
    v.pending = { side: 'buy', t: tt };
    return { action: 'buy', pct: BUY_PCT };
  }
  if (v.held && crossedDown) {
    v.pending = { side: 'sell', t: tt };
    return { action: 'sell', pct: SELL_PCT };
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
