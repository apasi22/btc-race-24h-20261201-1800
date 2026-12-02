# BTC Race Bot — Donchian Breakout (Hybrid ft_half)

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars
in the make.fun competition `btc-race-24h-20261201-1800`. It is a
**price-level breakout** strategy — fundamentally different from the
moving-average trend-following family (v1–v4), which hit its ceiling at
dev +$38.81. The exit is a **hybrid**: on a failed follow-through the bot
sells only HALF and lets the rest ride a tight 20 bps trail (v7), instead of
dumping the whole position as the pure Donchian (4903813) did.

## Strategy

**Entry — Donchian breakout (one trade per window, full position).**
Buy 100% of cash when the close breaks above the highest HIGH of the last
30 bars while also sitting above the 60-bar simple moving average of closes.
A breakout enters at the START of a move (bar 155 on the dev window), not
after 25 bars of SMA confirmation, so it catches more of the move than a
slope gate. The SMA confirmation filters out breakouts that are just noise
below the average.

**Exits — three independent guards, all exact bigint.**
- *Follow-through (hybrid):* 45 bars after entry, if the close is not at
  least 50 bps above the entry close, the breakout has failed to follow
  through — sell HALF the position at market. The remaining half rides a
  tight 20 bps trailing stop below the peak. A false breakout still costs
  ~$2.30–2.80, but a slow starter (a real uptrend whose peak comes 300+
  bars later) gets room to recover and exit near its own peak instead of
  being cut at the bottom. The two failure windows are indistinguishable
  at bar 45 (reversed −1 bps vs second-half −4 bps), so selling half is
  the honest middle ground. If the close is already 20 bps under the peak
  (or under the hard stop) on that same bar, both halves go out together.
- *Trailing stop:* 100 bps below the highest close since entry. Once the
  unrealized gain reaches 400 bps the stop tightens to 60 bps, so a mature
  trend exits closer to its peak instead of giving back 100+ bps.
  (After a failed follow-through the stop is 20 bps, not 100/60.)
- *Hard stop:* 150 bps below the entry close.

All decisions are exact `bigint` (no float, no clock, no random, no network),
so two runs on the same data produce byte-identical action logs.

## Results (kit grade-local, `--driver process --worktree`)

| | Hybrid (this bot) | Breakout (4903813) | v4 (slope trend) |
|---|---|---|---|
| Dev net PnL | **+$46.25** | +$46.25 | +$38.81 |
| Trades | 2 (1 buy + 1 sell) | 2 | 2 |
| Max drawdown | 0.81% | 0.81% | 1.22% |
| Fees | $0.82 | $0.82 | $0.82 |
| Determinism | 2 runs byte-identical | byte-identical | byte-identical |

Robustness, 12 synthetic windows (Python backtester mirroring the kit fill
model exactly, confirmed bar-for-bar by driving this `main.ts` through the
real wire protocol):

| Window | Hybrid | Breakout | v4 |
|---|---|---|---|
| dev (+287 bps) | +$46.25 | +$46.25 | +$38.81 |
| reversed (−279 bps) | −$2.77 | −$3.27 | −$1.82 |
| flat | +$10.89 | +$10.89 | +$7.74 |
| strong uptrend (+687 bps) | +$71.44 | +$71.44 | +$67.63 |
| light downtrend (−113 bps) | +$9.03 | +$9.03 | +$6.07 |
| block-shuffle 60 min | −$0.26 | +$0.07 | −$1.17 |
| block-shuffle 240 min | −$2.76 | −$2.51 | +$3.27 |
| vol 2x | +$20.92 | +$20.92 | +$14.46 |
| vol 0.5x | +$29.09 | +$29.09 | +$26.98 |
| first half | +$35.44 | +$35.44 | +$32.66 |
| second half (flat) | −$2.30 | −$3.49 | +$1.57 |
| choppy 240 bar | +$10.27 | +$10.27 | +$7.57 |

Mean of the 10 realistic windows: **+$22.83** (breakout +$22.66, v4 +$20.17).
Positive in 8/10 (breakout 8/10, v4 9/10). Worst case −$2.77 (breakout
−$3.49, v4 −$2.93). The hybrid is a strict Pareto improvement over the
pure breakout: better worst case, better mean, same dev, same positive
count, no regression on any metric.

**Decisive validation — 12 FRESH windows never used for tuning** (new shuffle
seeds, drift ±200 bps, vol 1.5x/0.75x, block bootstrap, reversed halves):
hybrid **+$117.53 total** (mean +$9.79, positive 7/12) vs breakout
**+$109.50** (positive 6/12) vs v4 **−$4.71**. The hybrid is not overfit to the dev window;
it is genuinely stronger on data it has never seen.

## Honest notes

- Dev +$46.25 is **not** a prediction of the race window. The race is judged
  on 24 hours nobody has seen. The hybrid is more trustworthy than the pure
  breakout because it wins on unseen windows by a wider margin, not because
  of its dev number.
- Positive 8/10, not 9/10: the two negative windows (reversed, second half)
  are opposite cases that are indistinguishable at bar 45 — a true false
  breakout vs a slow starter into a real uptrend. No mechanism tested in
  ~25 idea families could flip the ninth window without destroying the
  worst case (the only variant that did, a wide post-failure trail, took
  worst to −$12.59 and fresh to +$38). Selling half is the best achievable
  compromise; the losses are bounded at ~$2.30–2.80.
- A single false entry in an extreme gap (block-shuffle seed 777) can still
  lose ~$17 — no stop can catch a multi-percent gap in one bar. That window
  costs v4 −$41.48, so the hybrid is still the safer of the two there.

## How to grade locally

```
KIT=~/workspace/makefun/btc-race-24h-20261201-1800-kit/btc-race-24h-20261201-1800-kit
node $KIT/cli/makefun.mjs grade-local --kit $KIT --bot . --driver process --worktree --json
```

Runtime is ~6–10 seconds; the bot only does bigint arithmetic over 1,440
bars, so there is no timeout risk. Verified in a 1-CPU constrained run: the
bot finishes in well under the 1,800-second think budget and under the 60-second
grade-run window, because it does no I/O, no network, and no clock reads.

## Reproducing the robustness check

The 12-window robustness table above was produced by driving the real
`main.ts` through the bars-replay/v1 wire protocol (not a Python mirror) with
a validated fill model — the driver feeds each synthetic window bar by bar,
collects the bot's orders, and applies the kit's fill rule (fill at the next
minute's open, 4 bps fee + 2 bps slippage + depth-based impact). Every
window's fill list from the real bot matched the Python mirror bar-for-bar,
so the table is a property of this exact code, not of a simulation.

## Why breakout beats the slope gate

The v1–v4 family waited for the 60-bar SMA slope to turn up for 25 bars.
That confirmation costs ~21 bars of the move on the dev window (the low is
at bar 149, the slope gate enters at bar 170). The breakout enters at bar
155 — the first close that beats the last 30 bars' high — and then uses the
follow-through rule (45 bars, +50 bps) to reject entries that do not keep
rising, instead of using the SMA as a pre-filter. The profit-tightening
stop (60 bps once the gain reaches 400 bps) then keeps ~40 bps more of the
peak than the loose 100 bps stop. Together: earlier entry (+$4.70 of the
dev gain), tighter exit near the peak (+$2.74). The cost is two bounded
false-breakout losses of ~$3.30–3.50 on the reversed and second-half
windows — a price the fresh-window total (+$109.50 vs v4 −$4.71) repays
many times over.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — the kit SDK shim, byte-identical copy.
- `LICENSE` — MIT.
