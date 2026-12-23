# solana-rot12-top4

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/warcomander/solana-rot12-top4/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/warcomander/solana-rot12-top4/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

ROT12-TOP4-GATE05: a deterministic TypeScript trading bot for the hourly
Solana bars replay (`agent-fun/bars-replay/v1`, paper simulation only — no
real funds). Every 12 scored bars it ranks FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF by risk-adjusted 12-bar momentum
(`mom12 / (vol12 * sqrt(12))`), holds the top 4 names whose 12-bar return
clears +0.5%, sizes each toward 25% of equity, exits on a 6% trailing stop,
and runs a small-rotation safeguard late in the window so a quiet market
still clears the 8-trade guardrail. No clock, no randomness, no environment:
two runs of the same window reply byte-identically.

## Run it

The grader runs `node main.ts` and speaks the bars-replay protocol on
stdin/stdout; `vendor/makefun-bars.ts` is the kit SDK shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=warcomander&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
