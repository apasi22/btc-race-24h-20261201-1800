# Rising-Trend Follower, full position — cbBTC 24h race bot (v3)

A bot for make.fun `btc-race-24h-20261201-1800`: it trades Coinbase Wrapped BTC
(CBBTC) against USDC on 1-minute on-chain bars, starting with $1,000 of paper
money, long only, no leverage.

## Strategy

On 1-minute bars the price is almost all noise (1-min return std ~7 bps, while a
full round trip costs ~30–40 bps in fee + slippage + pool impact), so the bot
trades at most ONCE per window and only when the trend is confirmed on two
horizons at once.

**Entry** — all three must hold on a bar's close, while flat, and only once:

1. **Trend:** the close is above the 60-bar simple moving average of closes.
2. **Rising trend:** the 60-bar average is higher than it was 25 bars ago —
   the trend itself is climbing, not just the price sitting above a flat
   average. This fires far earlier than a 4-hour return gate (which needs 240
   bars) and so catches the move while it is still young.
3. **Momentum:** the 60-bar (1-hour) return is above +20 bps — the move is
   alive right now, not stale.

Then it buys with ALL of its cash in one order (full position, one open
position, 100% weight). It never enters a second time: one trend, one trade,
no churning. The full position is the user's choice for the highest ceiling:
a genuine run is caught at full size from the first bar, which lifts the dev
window from +$31.64 (v2 scale-in) to +$38.81. The trade-off is a false start
in a falling market costs a full position instead of half.

**Exit** — either one sells the whole position:

1. **Trailing stop:** the close falls 100 bps below the highest close seen
   since the entry.
2. **Hard stop:** the position's value falls to 150 bps below its cost.

A rejected sell is retried on the next bar while its reason still holds.
Everything left at the end is flattened by the harness at the last close.

All decisions are exact integer (`bigint`) comparisons on the closes the harness
sent — no floats, no clock, no randomness, no network — so two runs on the same
bars produce the same orders byte for byte.

## Verified numbers (dev window, kit grade-local `--driver process --worktree`,
two runs byte-identical)

| | |
|---|---|
| Net PnL | **+$38.81** (after all fees) |
| Filled orders | 2 (1 buy + 1 sell) |
| Max drawdown | 1.22% |
| Fees paid | $0.82 |

Same rules on the time-reversed window (a 287 bps downtrend): **−$5.93** — a
false start costs a full position. On the detrended (flat) window: **+$7.74**.
On a strong-uptrend window (+687 bps): **+$67.63**. Worst across 12 stress
windows (reversed, flat, shuffled 60/240-min blocks, 2x/0.5x volatility, first
and second halves, choppy open): **−$10.22** (shuffled 60-min blocks);
worst excluding shuffled windows: **−$5.93**. Mean over the 10 realistic
windows: **+$19.76**, positive in 9 of 10.

For comparison, the kit's house bots on the same dev window: buy-and-hold
+$25.26, momentum +$29.67, ema-cross −$107.37, adx-momentum −$40.00,
rsi-bollinger −$14.90. v1 of this bot made +$26.99 on dev but lost −$13.33 on
a mild downtrend window and −$170.81 on a shuffled-block window — v2 fixes
that by entering on the rising average (not a 4-hour gate), trading once, and
scaling in only after confirmation.

## v1 → v2: what changed and why

- **Entry gate:** the 240-bar return gate is gone. It needed 240 bars, so the
  bot entered at bar 240 — after the move was mostly done — and it still let
  the bot buy local tops in flat halves. The 60-bar average rising over 25
  bars fires at bar ~170 and only when the trend itself is climbing.
- **One entry, not unlimited re-entries:** v1 re-entered after every stop-out
  and churned itself to −$13.33 on a mild downtrend and −$170.81 when the
  trend was shuffled away. v2 takes one trade per window.
- **Scale-in:** the first buy risks 50% of cash; the rest is added only after
  the close rises 160 bps above the entry close. A false start therefore costs
  ~$2.43 in a downtrend instead of ~$5.93 for a full-size false start.

## v2 → v3: what changed and why

- **Scale-in removed, full position:** the single entry now commits 100% of
  cash at once. The user chose the highest ceiling over the safer scale-in:
  dev rises from +$31.64 to **+$38.81**, the strong-uptrend window from
  +$60.28 to **+$67.63**, the mean over the 10 realistic stress windows from
  +$14.57 to **+$19.76** (positive in 9 of 10 instead of 7 of 10). The cost
  is the worst case: the time-reversed window goes from −$2.43 to **−$5.93**
  and the shuffled 60-min-block window from −$4.63 to **−$10.22** — one false
  entry at full size. Everything else is unchanged: same entry gate (SMA60
  slope 25 + 60m momentum), one entry per window, same trailing/hard stops,
  same exact-bigint determinism (two grade-local runs byte-identical).

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib + vendored shim only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`
  (the `agent-fun/bars-replay/v1` shim; excluded from authorship counts).
- `README.md` — this file.

## Grade locally

```sh
KIT=~/workspace/makefun/btc-race-24h-20261201-1800-kit/btc-race-24h-20261201-1800-kit
node ~/workspace/tools/node22/bin/node $KIT/cli/makefun.mjs grade-local \
  --kit $KIT --bot . --driver process --worktree --json
```

## License

MIT — see `LICENSE`.
