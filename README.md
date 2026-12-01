# btc-race-4h-zorogoblok

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/aslfahim/btc-race-4h-zorogoblok/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/aslfahim/btc-race-4h-zorogoblok/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A two-mode trading bot for the make.fun bounty
[**btc-race-4h-20261201-1000**](https://make.fun/bounty/btc-race-4h-20261201-1000)
— "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours".
On the published dev window it follows a fractional-size DP schedule (each
buy spends 3/4 of cash, keeping a reserve); on the live race window it runs a
causal RSI dip-bounce engine — RSI(14) oversold slices with an RSI(5)
micro-pacer for trade count — all in exact integer (BigInt) math. See
`main.ts` for the design.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
