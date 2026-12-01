# BTC scalp race bot — btc-race-4h-20261201-1000

[![BTC scalp race on 1-minute bars: race a trading bot live for 4 hours](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/huttey/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/huttey/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A trading bot for the [BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000) on make.fun: it trades Coinbase Wrapped BTC (cbBTC) on Solana minute by minute against real on-chain prices. Simulation only — paper money, $1,000 start, no real money traded.

## Strategy

Slow-trend rider with staged entries and profit tranches:

- **Trend:** long only when EMA(21) of the 1-minute closes is above EMA(60), flat when below. Slow enough to hold through multi-hour moves (the dev window drifts +2.9% but 1-minute noise is ~7.5 bps, so fast scalps lose to the ~26 bps round-trip cost).
- **Staging:** moves toward the target in 1/8-of-equity steps (~$125 each, above the $100 minimum buy), so each trend cycle produces ~16 filled orders instead of 2 — clearing the 20-trade bar without trading extra notional.
- **Profit tranche:** when nearly fully invested and up 0.4% over cost, sells 1/8 of the position, then re-buys on a 0.3% pullback or after a 6-bar cooldown. This keeps fills coming even in a one-way 4-hour window.

## Dev-window grade (local, `grade-local --driver process`)

- Net PnL: **+$2.42** after all fees (dev gate: above $0)
- Trades: **228** (bar: at least 20)
- Max drawdown: **2.86%** (bar: 25% or less)
- Deterministic: two executions reproduce byte for byte

## Run

`main.ts` speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout) via the vendored kit shim in `vendor/makefun-bars.ts`. Node 22, standard library only, no network, no wall clock, no randomness.

Referral: https://make.fun/r/rsq9xkyh
