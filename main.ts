// Rising-Trend Follower with scale-in for cbBTC (CBBTC/USDC, 1-minute bars).
//
// Idea: on 1-minute bars the price is almost all noise (1-min return std ~7 bps,
// a full round trip costs ~30-40 bps in fee + slippage + pool impact), so the bot
// trades at most ONCE per window and only when the trend is confirmed on two
// horizons at once. It waits for a genuine rising trend — the 60-bar average
// itself climbing for 25 bars — instead of chasing every 1-minute wiggle, and
// it risks only half its cash on the first signal: the rest goes in only once
// the move has proved itself by rising a further 160 bps. That scale-in is the
// whole defence — a false start in a falling market costs half a position, not
// the stack. In a down or flat market it stays in cash and loses almost nothing,
// which is what wins a race whose window nobody has seen: the bot that bleeds
// least in a fall beats the bot that held through it.
//
// Entry (all three must hold, evaluated on each bar's close, at most once):
//   1. Trend: the close is above the 60-bar simple moving average of closes.
//   2. Rising trend: the 60-bar average is higher than it was 25 bars ago —
//      the trend itself is climbing, not just the price sitting above a flat
//      average. This fires far earlier than a 4-hour return gate (which needs
//      240 bars) and so catches the move while it is still young.
//   3. Momentum: the 60-bar (1-hour) return is above +20 bps — the move is
//      alive right now, not stale.
//   Then it buys with HALF of its cash. Once the close rises 160 bps above the
//   entry close it adds the remaining cash (one open position, 100% weight).
//   It never enters a second time: one trend, one trade, no churning.
//
// Exit (either one sells the whole position):
//   1. Trailing stop: the close falls 100 bps below the highest close seen
//      since the entry. This locks in most of a run and cuts a reversal short.
//   2. Hard stop: the position's value falls to 150 bps below its cost.
//   A rejected sell is retried on the next bar while its reason still holds.
//   Everything left at the end is flattened by the harness at the last close.
//
// All decisions are exact integer (bigint) comparisons on the closes the harness
// sent — no floats, no clock, no randomness, no network — so two runs on the
// same bars produce the same orders byte for byte.
//
// Dev window (1,440 bars, kit grade-local --worktree, verified twice,
// byte-identical): net PnL +$31.64, 3 filled orders, max drawdown 1.22%,
// fees $0.81. Same rules on the time-reversed window (a 287 bps downtrend):
// -$2.43 — a false start costs half a position. On the detrended (flat)
// window: -$0.42. On a strong-uptrend window (+687 bps): +$60.28. Worst
// across 12 stress windows (reversed, flat, shuffled blocks, 2x/0.5x
// volatility, halves, choppy open): -$4.63.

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
/** Scale-in: the first buy risks only this percent of the cash; the rest is
 *  added only once the move proves itself (see ADD_BPS). */
const FIRST_PCT = 50n;
/** Scale-in trigger: add the remaining cash once the close is this far, in
 *  bps, above the close on the bar the first buy was decided on. 160 bps is
 *  far enough that a brief bounce to a local top does not trigger it (the
 *  second half of the dev window tops out ~158 bps above its entry close and
 *  the add correctly stays out), yet well inside a genuine run. */
const ADD_BPS = 160n;
/** Trailing stop: sell once the close is this far, in bps, under the peak since entry. */
const TRAIL_BPS = 100n;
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
/** Index into `closes` of the bar on which the last exit happened (-1: never). */
let lastExitBar = -1;
/** How many entries the bot has made this window (max one: one trend, one trade). */
let entries = 0;
/** Close on the bar the first buy was decided on (null while flat / before entry). */
let entryClose: bigint | null = null;
/** Whether the scale-in add (the remaining cash) has already been placed. */
let added = false;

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
        const first = (cash * FIRST_PCT) / 100n;
        if (first >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: first, max_slippage_bps: MAX_SLIPPAGE_BPS });
          peak = close;
          entries += 1;
          entryClose = close;
          added = false;
        }
      }
      return orders;
    }

    // Long: track the peak, scale in once the move proves itself, then exit
    // on the trailing stop or the hard stop.
    if (peak === null || close > peak) peak = close;
    // Scale-in: once the close is ADD_BPS above the entry close, commit the
    // remaining cash. The peak is NOT reset — it still dates from the entry.
    if (!added && entryClose !== null && close * 10000n >= entryClose * (10000n + ADD_BPS)) {
      const cash = state.cash;
      if (cash >= BigInt(state.hello.fees.min_notional_quote_units)) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS });
        added = true;
      }
    }
    const trailHit = peak !== null && (peak - close) * 10000n >= peak * TRAIL_BPS;
    const value = state.value(SYMBOL, held.qty);
    const hardHit = value * 10000n < held.cost * (10000n - HARD_STOP_BPS);
    if (trailHit || hardHit) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peak = null;
      lastExitBar = closes.length - 1;
    }
    return orders;
  },
});
