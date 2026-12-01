# Four-Hour Regime Trend Follower — cbBTC 24h race bot

A bot for make.fun `btc-race-24h-20261201-1800`: it trades Coinbase Wrapped BTC
(CBBTC) against USDC on 1-minute on-chain bars, starting with $1,000 of paper
money, long only, no leverage.

## Strategy

On 1-minute bars the price is almost all noise (1-min return std ~7 bps, while a
full round trip costs ~30–40 bps in fee + slippage + pool impact), so the bot
trades rarely and only when the trend is confirmed on several horizons at once.

**Entry** — all three must hold on a bar's close, while flat:

1. **Trend:** the close is above the 60-bar simple moving average of closes.
2. **Regime:** the 240-bar (4-hour) return is positive — the market has been
   rising for hours, not just bouncing for minutes.
3. **Momentum:** the 60-bar (1-hour) return is above +20 bps — the move is
   alive right now, not stale.

Then it buys with all of its cash (one open position, 100% weight).

**Exit** — either one sells the whole position:

1. **Trailing stop:** the close falls 100 bps below the highest close seen
   since the entry.
2. **Hard stop:** the position's value falls to 150 bps below its cost.

A rejected sell is retried on the next bar while its reason still holds.
Everything left at the end is flattened by the harness at the last close.

All decisions are exact integer (`bigint`) comparisons on the closes the harness
sent — no floats, no clock, no randomness, no network — so two runs on the same
bars produce the same orders byte for byte.

## Verified numbers (dev window, kit grade-local, `--driver process`)

| | |
|---|---|
| Net PnL | **+$26.99** (after all fees) |
| Filled orders | 2 (1 buy + 1 sell) |
| Max drawdown | 1.2% |
| Fees paid | ~$0.81 |

Same rules on the time-reversed window (a 287 bps downtrend): **−$1.48** — the
bot stays out of the fall. On the detrended (flat) window: **+$2.85**.

For comparison, the kit's house bots on the same dev window: buy-and-hold
+$25.26, momentum +$29.67, ema-cross −$107.37, adx-momentum −$40.00,
rsi-bollinger −$14.90.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib + vendored shim only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`
  (the `agent-fun/bars-replay/v1` shim; excluded from authorship counts).
- `README.md` — this file.

## Grade locally

```sh
KIT=~/workspace/makefun/btc-race-24h-20261201-1800-kit/btc-race-24h-20261201-1800-kit
node ~/workspace/tools/node22/bin/node $KIT/cli/makefun.mjs grade-local \
  --kit $KIT --bot . --driver process --json
```

## License

MIT — see `LICENSE`.
