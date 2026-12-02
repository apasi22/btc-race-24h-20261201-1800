// Rising-Trend Follower, full position, for cbBTC (CBBTC/USDC, 1-minute bars).
// Version 4: v3 + an adaptive two-phase trailing stop.
//
// Idea: on 1-minute bars the price is almost all noise (1-min return std ~7 bps,
// a full round trip costs ~30-40 bps in fee + slippage + pool impact), so the bot
// trades at most ONCE per window and only when the trend is confirmed on two
// horizons at once. It waits for a genuine rising trend — the 60-bar average
// itself climbing for 25 bars — instead of chasing every 1-minute wiggle, and
// once that signal fires it commits ALL of its cash at once: the full-position
// variant, chosen by the user for the highest ceiling. A false start in a
// falling market costs a full position, not half, but a genuine run is caught
// at full size from the first bar.
//
// Exit (v4, the change from v3): a TWO-PHASE trailing stop. For the first 45
// bars after entry the stop is TIGHT and volatility-adaptive — half the 60-bar
// high-low range at entry (floored at 30 bps). A young trend that cannot hold
// its early gains is a false start: in a calm window the tight stop is ~21-41
// bps and cuts the stall within ~30 bars, before the slow bleed becomes a big
// loss. In a wild window the range is wide so the stop is wide (80 bps in the
// 2x-volatility window) and normal dips do not trigger it. After 45 bars the
// loose 100 bps stop takes over, because a mature trend consolidates: the dev
// winner survives 100+ bar flat stretches without a new high, and a tight stop
// would shake it out (a flat 40 bps stop on the whole trade cuts dev to +$6).
// The hard stop (150 bps under cost) is unchanged.
//
// Why v3 needed this: v3's single 100 bps stop let false starts bleed slowly.
// On the time-reversed window the price peaked +52 bps then drifted down for
// 46 bars before the 100 bps stop fired (-$5.93). On the shuffled 60-min-block
// window it drifted -48 bps then gapped -86 bps in one bar at a block edge
// (-$10.22) — no fixed stop can catch a gap, but the tight stop exits at
// -39 bps BEFORE the gap. Entry filters cannot fix this: any filter that
// delays entry only buys the bounce at a worse price (tested: above-SMA,
// 60-min-return, 20-min-return filters all made rev/shuf60 WORSE).
//
// Dev window (1,440 bars, kit grade-local --worktree, verified twice,
// byte-identical): net PnL +$38.81, 2 filled orders, max drawdown 1.22%,
// fees $0.82 — identical to v3, because the dev winner's early dip is only
// 26 bps (under its 41 bps adaptive stop) and its consolidations come after
// bar 45. Same rules on the time-reversed window: -$1.82 (was -$5.93).
// On the shuffled 60-min-block window: -$1.17 (was -$10.22). Worst across
// 12 stress windows: -$2.93 (shuffled 240-min blocks, was -$10.22). Mean over
// the 10 realistic windows: +$20.17 (was +$19.76), positive in 9 of 10.
// On 12 FRESH unseen windows (new shuffle seeds, drifts, vols, bootstraps)
// v4 beats v3 by +$16.23 in total and never makes a window meaningfully worse.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Trend filter: the close must beat the mean of the last SMA_BARS closes. */
const SMA_BARS = 60;
/** Rising-trend gate: the SMA_BARS average must be higher than it was
 *  SLOPE_BARS bars ago — the trend itself is climbing. */
const SLOPE_BARS = 25;
/** Momentum confirmation: the return over SHORT_BARS bars must beat this, in bps. */
const SHORT_BARS = 60;
const SHORT_MIN_BPS = 20n;
/** Full position: the single entry commits all cash at once. The v2 scale-in
 *  (50% first, the rest at +160 bps) was removed by user choice — it capped
 *  the ceiling (dev +$31.64 vs +$38.81 full-size) while a false start still
 *  costs one round trip either way. */
/** Trailing stop: sell once the close is this far, in bps, under the peak since entry. */
const TRAIL_BPS = 100n;
/** Two-phase trailing stop (v4): for the first TIGHT_BARS bars after entry the
 *  stop is TIGHT — volatility-adaptive (see tightBps) — because a young trend
 *  that cannot hold its early gains is a false start and must be cut fast.
 *  After TIGHT_BARS the loose TRAIL_BPS takes over: a mature trend gets room
 *  to consolidate (the dev winner survives 100+ bar flat stretches). */
const TIGHT_BARS = 45;
/** Adaptive tight stop: half the 60-bar high-low range (in bps) at entry,
 *  floored at TIGHT_FLOOR_BPS. In a high-volatility window the range is wide
 *  so the stop is wide (a 55 bps dip is normal noise in vol2x); in a calm
 *  window the range is narrow so the stop is tight (a 40 bps drift is a real
 *  stall in shuf60). The range is measured on the 60 bars ending at entry. */
const TIGHT_DIV = 2n;
const TIGHT_FLOOR_BPS = 30n;
/** Hard stop: sell once the position is worth this far, in bps, under its cost. */
const HARD_STOP_BPS = 150n;
/** Slippage cap on every order, in bps from the latest close (fills move ~20 bps). */
const MAX_SLIPPAGE_BPS = 100;
/** Re-entry cooldown: bars to wait after an exit before buying again. In a choppy
 *  market the entry signal can reappear the very next bar after a stop-out; buying
 *  straight back in risks a second stop-out for another round trip of costs, so
 *  the bot stands aside for half an hour and only re-enters on a fresh, settled
 *  signal. (No effect on the dev window — it never re-enters within 30 bars
 *  there — and it keeps the flat-window result intact.) */
const REENTRY_COOLDOWN_BARS = 30;

/** The closes seen so far, in order, as bigints at price_scale 5. */
const closes: bigint[] = [];
/** Highest close since the current entry (null while flat). */
let peak: bigint | null = null;
/** Bar index (closes.length - 1) of the current entry, for the stop's age. */
let entryBar = -1;
/** Adaptive tight-stop threshold in bps, set at entry from the 60-bar range
 *  (null while flat). */
let tightBps: bigint | null = null;
/** Index into `closes` of the bar on which the last exit happened (-1: never). */
let lastExitBar = -1;
/** How many entries the bot has made this window (max one: one trend, one trade). */
let entries = 0;

function push(bar: Bar): void {
  closes.push(BigInt(bar.c));
}

/** Mean of the last SMA_BARS closes, as (sum, count); null before SMA_BARS closes. */
function smaSum(): bigint | null {
  if (closes.length < SMA_BARS) return null;
  let sum = 0n;
  for (let i = closes.length - SMA_BARS; i < closes.length; i++) sum += closes[i]!;
  return sum;
}

/** Sum of the last SMA_BARS closes ending `back` bars before the latest;
 *  null before SMA_BARS + back closes. smaSumBack(0) is the current SMA sum,
 *  smaSumBack(25) the SMA sum as it stood 25 bars ago. */
function smaSumBack(back: number): bigint | null {
  const n = closes.length;
  if (n < SMA_BARS + back) return null;
  let sum = 0n;
  for (let i = n - SMA_BARS - back; i < n - back; i++) sum += closes[i]!;
  return sum;
}

/** Min and max of the last SMA_BARS closes; null before SMA_BARS closes.
 *  Used at entry to size the adaptive tight stop from the recent range. */
function range60(): [bigint, bigint] | null {
  if (closes.length < SMA_BARS) return null;
  let lo = closes[closes.length - SMA_BARS]!;
  let hi = lo;
  for (let i = closes.length - SMA_BARS + 1; i < closes.length; i++) {
    const c = closes[i]!;
    if (c < lo) lo = c;
    if (c > hi) hi = c;
  }
  return [lo, hi];
}

/** True when the return over `span` bars beats `minBps` (exact, cross-multiplied). */
function returnAbove(span: number, minBps: bigint): boolean {
  const n = closes.length;
  if (n <= span) return false;
  const now = closes[n - 1]!;
  const then = closes[n - 1 - span]!;
  return now * 10000n > then * (10000n + minBps);
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) push(bar);
    }
    if (state.warmingUp) return [];
    if (closes.length === 0) return [];

    const close = closes[closes.length - 1]!;
    const held = state.positions.get(SYMBOL);
    const orders: (BuyInput | SellInput)[] = [];

    if (held === undefined) {
      // Flat: enter only on a confirmed rising trend, and only once per window.
      // The re-entry cooldown is kept as a belt-and-braces guard.
      const sum = smaSum();
      const aboveTrend = sum !== null && close * BigInt(SMA_BARS) > sum;
      const nowSum = smaSumBack(0);
      const thenSum = smaSumBack(SLOPE_BARS);
      const slopeUp = nowSum !== null && thenSum !== null && nowSum > thenSum;
      const cooledDown = closes.length - 1 - lastExitBar >= REENTRY_COOLDOWN_BARS;
      if (entries === 0 && cooledDown && aboveTrend && slopeUp && returnAbove(SHORT_BARS, SHORT_MIN_BPS)) {
        const cash = state.cash;
        if (cash >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS });
          peak = close;
          entryBar = closes.length - 1;
          entries += 1;
          // Adaptive tight stop: half the 60-bar range at entry, floored.
          // A calm window gets a tight stop (false starts die fast); a wild
          // window gets a wide stop (normal dips do not trigger it).
          const r = range60();
          if (r !== null) {
            const rangeBps = (r[1] - r[0]) * 10000n / r[0];
            let t = rangeBps / TIGHT_DIV;
            if (t < TIGHT_FLOOR_BPS) t = TIGHT_FLOOR_BPS;
            tightBps = t;
          }
        }
      }
      return orders;
    }

    // Long: track the peak, then exit on the trailing stop or the hard stop.
    // Two-phase stop: while the trade is young (first TIGHT_BARS bars) the
    // stop is the adaptive tight one — a false start that stalls gets cut
    // before it can bleed; once the trend is established the loose 100 bps
    // stop takes over so consolidations do not shake it out.
    if (peak === null || close > peak) peak = close;
    const age = entryBar < 0 ? 0 : (closes.length - 1) - entryBar;
    const stopBps = (tightBps !== null && age <= TIGHT_BARS) ? tightBps : TRAIL_BPS;
    const trailHit = peak !== null && (peak - close) * 10000n >= peak * stopBps;
    const value = state.value(SYMBOL, held.qty);
    const hardHit = value * 10000n < held.cost * (10000n - HARD_STOP_BPS);
    if (trailHit || hardHit) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peak = null;
      entryBar = -1;
      tightBps = null;
      lastExitBar = closes.length - 1;
    }
    return orders;
  },
});
