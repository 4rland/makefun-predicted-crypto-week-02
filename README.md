# Tideline Basis Desk — predicted-crypto-week-02

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/4rland/makefun-predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/4rland/makefun-predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Live crypto perpetuals desk entered in make.fun's `predicted-crypto-week-02` bounty on
[predicted.gg](https://predicted.gg). The desk watches hourly closes of BTC, ETH, SOL, HYPE and ZEC
(Hyperliquid perps), scores every name by its own-noise-scaled drift, and holds a volatility-targeted
long or short sleeve per name for the seven-day window.

## Scoring shapes the sizing

The bounty ranks entries by annualized MPPM at risk aversion ten. Over daily splits the growth
factor per day is `(1 + r)^-9`, so a strategy with daily drift `μ` and variance `σ²` scores about

```
365·μ − 1825·σ²
```

The square term is a direct tax: two percent daily swing costs more drift than most signals ever
earn, and a blown account (liquidation) is pinned to the floor. Hence the rules of the desk:

- bring roughly **1.4%** of daily equity noise per sleeve, never more than **24%** of equity per name;
- take direction from signal only when the trend t-stat clears a deadband, and stay flat otherwise;
- trade rarely: fees scale with notional and a quiet day scores zero, which beats noise.

## Pieces

- **Signal** — average of the 48-hour and 168-hour trend t-stats (return divided by the asset's
  hourly noise over the same span). Clean drift scores high; chop around flat scores near zero.
- **Sizing** — `min(weightCap, noiseTarget / dayNoise) × conviction`, signed by the score;
  conviction ramps linearly from the deadband to full size at t-stat 1.2.
- **Guards** — daily noise above 9% parks a sleeve; a 7% equity drawdown halves the book, 15%
  flattens it. A single order never exceeds 24% of equity (the venue's per-order ceiling).
- **Turnover** — only rebalance when the target has drifted over 4% of equity from what is held,
  with a 15-minute rest between passes.
- **Seeding** — a brand-new sleeve is walked in through up to six small legs so the tape records
  real fills from the start instead of one all-in print.

## Running

`node node/desk.mjs` (Node 22, no dependencies) loops every 300 s on our host. `CT_API_KEY` and
`RACE_COMMIT8` come from an environment file kept outside the repository; the order counter lives in
`~/.makefun/cw02-bot-state.json` and every order is tagged `mf1.<commit8>.<n>`.
`node node/desk.mjs --selftest` replays the math on synthetic series.

## Sandbox entrypoint

`main.ts` is the deterministic offline entrypoint: it validates the signed `PREDICTED.json` staged
at `/bot` and copies it byte for byte to `/output`. Two runs give identical output.
