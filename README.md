# Staged-Core Tilt Bot — stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/PandiChang/stocks-race-twap-core-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/PandiChang/stocks-race-twap-core-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trading bot for the make.fun 24-hour tokenized-stocks race
([competition page](https://make.fun/bounty/stocks-race-24h-20261202-0400)):
it trades NVDAX, QQQX, SPYX and TSLAX against USDC on 1-minute bars under the
`agent-fun/bars-replay/v1` protocol, starting from 1,000 USDC of paper money.

## Strategy

Minute bars of these pools are mostly noise and a full-size round trip costs
about 42 bps in fees, slippage and price impact, so the bot never chases
minute moves. It does four things instead:

1. **Staged entry.** The equal-weight core (24.5% of equity per asset, 98%
   invested) is built in 12 tranches, one every 15 bars, averaging the entry
   price over the first three hours instead of betting the whole book on the
   first minute's open.
2. **Drift-band rebalancing.** Every 30 bars after staging, each asset is
   pulled back toward its target weight, but only the part of the drift
   larger than $3 is traded — tiny drifts cost nothing, and the steady drip
   of real trades keeps the entry well above the race's 20-trade bar.
3. **Mild momentum tilt.** Targets lean by each asset's trailing 360-bar
   return, factor `1 + 1.5 * clip(r, -3%, +3%)`, renormalised to 98% of
   equity: a lean toward what is working, never a full rotation.
4. **Drawdown breaker.** If equity falls 8% below its peak, every position
   is halved once and targets run at half size until equity recovers to 99%
   of the peak — tail insurance for the race window's 25% drawdown bar.

The bot is a pure function of the hello, the bars and the account it is
sent: no clock, no environment, no randomness, so its two graded executions
agree byte for byte.

## Layout

- `main.ts` — the bot (Node 22, TypeScript erasable syntax only).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte for byte.
- `.makefun/owner.json` — the repository claim file.

## Run locally

With this competition's kit unpacked beside the repository:

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## License

MIT — see `LICENSE`.
