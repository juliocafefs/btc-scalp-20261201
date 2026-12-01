# btc-scalp-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/juliocafefs/btc-scalp-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/juliocafefs/btc-scalp-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

TrendScalp is a strict, long-only cbBTC scalper on 1-minute bars: it buys only when the fast EMA is above the slow EMA, trailing 10-bar momentum clears a threshold set well above the ~26 bps round-trip cost, and recent realised volatility is alive, then exits on a take-profit, a stop-loss, a momentum fade, or a maximum hold. A single position is held at a time, sized at about 62% of current equity. A deterministic pacing rule watches filled orders against the target rate of one fill per 12 bars and progressively relaxes the momentum threshold when fills lag, so the bot stays active enough for the race's 20-trade bar without churning in chop.

## Run it

```sh
node main.ts
```

---
<sub>Entered on [make.fun](https://make.fun/?ref=91wfp2sq&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
