# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/hizarukuro/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/hizarukuro/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A regime-gated trend-holding bot for the four tokenized US stocks and ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars. A round trip on these DEX pools costs roughly 35-45 bps in fees, slippage and price impact, so the bot trades rarely: per asset, a state machine holds a position only while its slow trend is confirmed up (close above a rising EMA(200), 200-bar momentum above a per-asset floor, and the equal-weight index of the four assets also trending up). Entries split into three tranches and exits into two, exits confirm faster than entries, one top-up tranche rides a strengthening trend, and a portfolio brake flattens everything after a 3% drawdown from peak equity. On the published dev window it grades +$9.23 net (34 trades, 0.97% max drawdown, +$6.12 with fees doubled), against +$1.96 for buy-and-hold.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 protocol: it reads one JSON line per minute (hello, then a batch of 1-minute bars with fills and the account) on stdin and answers each batch with one reply of buy/sell orders on stdout. To grade it on the dev window, run the competition kit's `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=c23ct4sn&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>

Built with make.fun — referral code c23ct4sn
