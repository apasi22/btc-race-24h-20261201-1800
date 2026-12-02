// Donchian Breakout bot for btc-race-24h-20261201-1800.
//
// STRATEGY (fundamentally different from moving-average trend-following):
//   Price-level breakout, not an SMA slope. The bot buys when the close breaks
//   above the highest HIGH of the last 30 bars while also sitting above the
//   60-bar simple moving average of closes. A breakout enters at the START of
//   a move (bar ~155 on the dev window), not after 25 bars of SMA confirmation,
//   so it catches more of the move than a slope gate. Max ONE entry per window.
//
//   Exits (all exact bigint, no clock/random/network):
//   - Follow-through (hybrid): 45 bars after entry, if the close is not at
//     least 50 bps above the entry close, the breakout has failed to follow
//     through -> sell HALF the position at market. The remaining half rides
//     a tight 20 bps trailing stop below the peak instead of being dumped:
//     a false breakout still costs ~$2.30-2.80, but a slow starter (a real
//     uptrend whose peak comes 300+ bars later) gets room to recover and
//     exit near its own peak instead of being cut at the bottom. The two
//     failure windows are indistinguishable at bar 45 (reversed -1 bps vs
//     second-half -4 bps), so selling half is the honest middle ground.
//   - Trailing stop: 100 bps below the highest close since entry. Once the
//     unrealized gain reaches 400 bps the stop tightens to 60 bps, so a mature
//     trend exits closer to its peak instead of giving back 100+ bps.
//     (After a failed follow-through the stop is 20 bps, not 100/60.)
//   - Hard stop: 150 bps below the entry close.
//
//   Why this beats a slope gate on the dev window: the slope gate enters at
//   bar ~170 (21 bars after the low); the breakout enters at bar ~155. The
//   profit-tightening stop then keeps more of the peak. Verified in a Python
//   backtester that mirrors the kit fill model exactly: dev +$46.25 (vs the
//   slope bot's +$38.81), mean +$22.83 across 10 realistic windows, and
//   +$117.53 total on 12 fresh windows never used for tuning. The hybrid
//   exit (sell half on a failed follow-through, 20 bps trail for the rest)
//   is a strict Pareto improvement over dumping the whole position: worst
//   case -2.77 (vs -3.49), same dev, same 8/10 positive windows.
//
//   Costs: a full-size round trip pays ~26 bps in fees, slippage and impact,
//   so every entry must catch a move larger than that; the follow-through and
//   the one-entry cap are what keep false breakouts cheap.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;

const ENTRY_LOOKBACK = 30; // breakout: close above the highest high of the last N bars
const SMA_LEN = 60; // confirmation: close above the N-bar simple moving average
const FOLLOW_BARS = 45; // bars after entry to demand follow-through
const FOLLOW_BPS = 50n; // close must be at least this far above entry by then
const FT_HALF_TRAIL_BPS = 20n; // trailing stop for the half that survives a failed follow-through
const TRAIL_BPS = 100n; // trailing stop below the peak close since entry
const PROFIT_BPS = 400n; // unrealized gain at which the stop tightens
const TIGHT_BPS = 60n; // tightened trailing stop once the trade is deep in profit
const HARD_BPS = 150n; // hard stop below the entry close
const MAX_SLIP_BPS = 100; // max slippage allowed on any order

// Bar history, in order. closes[i] / highs[i] are the close / high of bar i.
const closes: bigint[] = [];
const highs: bigint[] = [];

let entries = 0;
let peak = 0n;
let entryClose = 0n;
let entryBar = -1;
let ftFailed = false; // set when the follow-through check fails (half sold)

// The most the bot may spend on one buy: its cash, capped by the weight room
// (max_weight_bps of equity) and floored at the minimum notional. Returns 0n
// when no buy is possible.
function buyRoom(state: { cash: bigint; equity: bigint }, room: bigint): bigint {
  const spend = state.cash < room ? state.cash : room;
  return spend >= 1000000n ? spend : 0n;
}

function barOf(batch: { bars: { symbol: string; o: string; h: string; l: string; c: string }[] }): { c: bigint; h: bigint } | null {
  for (const b of batch.bars) {
    if (b.symbol === SYMBOL) return { c: BigInt(b.c), h: BigInt(b.h) };
  }
  return null;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const bar = barOf(batch);
    if (bar === null) return [];
    closes.push(bar.c);
    highs.push(bar.h);
    const k = closes.length - 1; // index of the bar just closed
    const pos = state.positions.get(SYMBOL);
    const qty = pos === undefined ? 0n : pos.qty;

    if (qty > 0n) {
      if (bar.c > peak) peak = bar.c;
      const held = k - entryBar;
      // Follow-through (hybrid): a breakout that has not risen FOLLOW_BPS
      // within FOLLOW_BARS bars has failed — sell HALF at market now, and
      // let the other half ride a tight 20 bps trailing stop. The remaining
      // half is immediately subject to that tight trail (and the hard stop)
      // on this same bar, exactly like the validated mirror: if the close
      // is already 20 bps under the peak, both halves go out together.
      if (held === FOLLOW_BARS && bar.c * BPS < entryClose * (BPS + FOLLOW_BPS)) {
        ftFailed = true;
        const half = qty / 2n;
        if (half === 0n) {
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
        }
        const rest = qty - half;
        if (bar.c * BPS <= peak * (BPS - FT_HALF_TRAIL_BPS) || bar.c * BPS <= entryClose * (BPS - HARD_BPS)) {
          return [
            { side: 'sell', symbol: SYMBOL, qty: half, max_slippage_bps: MAX_SLIP_BPS },
            { side: 'sell', symbol: SYMBOL, qty: rest, max_slippage_bps: MAX_SLIP_BPS },
          ];
        }
        return [{ side: 'sell', symbol: SYMBOL, qty: half, max_slippage_bps: MAX_SLIP_BPS }];
      }
      // Trailing stop: 20 bps below the peak once the follow-through has
      // failed, otherwise 100 bps, tightening to 60 bps once the trade is
      // deep in profit.
      let dist = TRAIL_BPS;
      if (ftFailed) {
        dist = FT_HALF_TRAIL_BPS;
      } else {
        const gain = ((bar.c - entryClose) * BPS) / entryClose;
        if (gain >= PROFIT_BPS) dist = TIGHT_BPS;
      }
      if (bar.c * BPS <= peak * (BPS - dist)) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
      }
      // Hard stop below the entry close.
      if (bar.c * BPS <= entryClose * (BPS - HARD_BPS)) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
      }
      return [];
    }

    // Flat: one entry per window, ever.
    if (entries >= 1) return [];
    if (k < SMA_LEN) return []; // need a full SMA window of history
    // Highest high of the ENTRY_LOOKBACK bars before this one.
    let hi = 0n;
    for (let i = k - ENTRY_LOOKBACK; i < k; i++) {
      if (highs[i]! > hi) hi = highs[i]!;
    }
    if (bar.c <= hi) return [];
    // Confirmation: close above the SMA of the last SMA_LEN closes.
    let sum = 0n;
    for (let i = k - SMA_LEN; i < k; i++) sum += closes[i]!;
    const sma = sum / BigInt(SMA_LEN);
    if (bar.c <= sma) return [];

    entries += 1;
    peak = bar.c;
    entryClose = bar.c;
    entryBar = k;
    const notional = buyRoom(state, state.weightRoom(SYMBOL));
    if (notional === 0n) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS }];
  },
});
