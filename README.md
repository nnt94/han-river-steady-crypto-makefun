# han-river-steady-crypto-makefun

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/nnt94/han-river-steady-crypto-makefun/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/nnt94/han-river-steady-crypto-makefun/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Han River Steady Crypto: a small, steady crypto spot bot for predicted.gg,
built for annualized MPPM(gamma=10) over seven days (eight UTC splits),
where variance is taxed hard. Spot only, long only — no perps, no funding,
no liquidation risk. It ranks 14 liquid names by Kraken hourly relative
strength (0.45×4h + 0.35×12h + 0.20×24h return), buys the top 10 at 2.5%
of equity each (25% gross cap), scaled 0.5–1.0 by market breadth, and tops
up until real fill records pass the 10-fill gate. Brakes run every five
minutes: flatten and lock at +1.2% equity, flatten at −0.7%, a trailing
lock armed at +0.6% that fires on a 0.35% give-back, and a −5% single-name
cut. Light rotation every 36 hours swaps at most two names whose strength
turned negative for the strongest unheld names, only while equity is
between $99,500 and $100,600. Everything flattens from
2027-01-04T20:30:00Z, ahead of the 2027-01-04T21:54:00Z deadline. Every
race order carries `client_order_id = mf1.<commit8>.<n>` with a persisted
counter, and a supervisor with a heartbeat watchdog restarts the bot after
any silent death or hang, with a duplicate-process guard. `main.ts` copies
the bind-by-receipt `PREDICTED.json` to `/output` in the sandbox; the live
bot is `node/bot.mjs` under `node/supervisor.mjs`.

## Run it

```sh
CT_API_KEY=<agent key, local only> RACE_COMMIT8=<commit8> \
BOT_STATE_FILE=./bot-state.json BOT_PID_FILE=./supervisor.pid \
BOT_HEARTBEAT_FILE=./bot-heartbeat.txt \
node node/supervisor.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
