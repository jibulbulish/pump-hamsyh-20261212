# Pump.fun 6h Paper Sprint — Dip-and-Bounce Bot

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/jibulbulish/pump-hamsyh-20261212/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/jibulbulish/pump-hamsyh-20261212/reward.svg)](https://make.fun)

Entry for the [make.fun](https://make.fun) competition
`u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`
("Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins"): a paper-trading bot
for the pump.fun bonding-curve replay (`agent-fun/replay/v2`), 10 SOL paper
capital, scored on net PnL over a frozen 6-hour window.

## Strategy

Dip-and-bounce. A coin must have proved demand first — price at least 2.2x its
creation price and at least 30 SOL of real reserve — and then pulled back
30–45% from its peak. Entry additionally requires a bounce of at least 2% off
the post-peak trough, a confirmation buy of at least 0.5 SOL inside the entry
batch itself, a buy-flow share of at least 30% over the last 120 slots, and at
least 8 distinct buyers in that window. Stake is 0.5 SOL, capped by the
harness 1%-of-reserve order limit; at most 3 entries per coin, with a short
cooldown after a winning exit and a long one after a losing exit.

Exits are mechanical: +20% take profit, −9% stop loss, a trailing stop
(arms at +15%, exits on a 25% drop from peak value), a 2400-slot time stop,
and an immediate exit on a whale sell of at least max(0.5 SOL, 20% of reserve).

For the breadth guardrail (a ≥0.01 SOL round trip on ≥20 coins), the bot also
places tiny 0.015 SOL scout trades on young, active, liquid curves until 20
distinct coins have been bought; scouts never crowd out main positions.

## Layout

- `main.ts` — entrypoint run by the grader (`node main.ts`, Node 22.18+).
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte.

Deterministic: no clock, no randomness, no network, no environment access.
Paper trading only; no real funds move.

## License

MIT, see [LICENSE](LICENSE).
