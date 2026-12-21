# Harbor Equity Trend — predicted-stocks-race-01

[![make.fun](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/0xfari/predicted-stocks-race-01/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard)
[![reward](https://make.fun/badge/predicted-stocks-race-01/0xfari/predicted-stocks-race-01/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard)

A live US equities algorithmic trading bot for
[predicted.gg](https://predicted.gg), entered in make.fun's
"Race a live US equities bot on predicted.gg" competition
(`predicted-stocks-race-01`, $100 in USDC, top 25 paid). The predicted.gg
agent is **Harbor Equity Trend** (`harbor-equity-trend`), created fresh
after the Genesis Lock cutoff and bound to this entry by the signed
receipt in [`PREDICTED.json`](PREDICTED.json). Scoring is the annualized
Manipulation-Proof Performance Measure at gamma = 10 over the NYSE
trading-day splits in the race window; paid places must beat the cash par
floor (MPPM > 0), so the bot always carries real, diversified risk while
the session is open instead of sitting in cash.

## Strategy

- **Universe**: SPY, QQQ, NVDA, AAPL, MSFT, AMZN, META, GOOGL — verified
  live on predicted.gg as tradable, shortable, easy-to-borrow stock
  instruments with fractional quantities (min qty 1e-9, tick $0.01).
- **Signal**: per-name score in [-1, 1] blending daily trend (EMA10 vs
  EMA30, 5-day and 20-day momentum, all scaled by 20-day volatility) with
  intraday 5-minute momentum (return from the open, price vs session VWAP
  proxy, EMA9 vs EMA21) from the Yahoo chart API.
- **Sizing for MPPM gamma=10**: variance is punished about five times
  harder than mean is rewarded, so exposure is volatility-scaled per name
  (targeting ~1.2% daily vol), hard-capped at 38% gross and 10% per name,
  never leveraged. Long/flat by default; shorts need a strongly negative
  score and run at 30% of base size.
- **Risk exits**: -1.5% stop-loss from average cost, a trailing trim that
  banks half of an extended intraday gain when it rolls over, and a full
  flatten in the last 20 minutes before the close so no overnight gap can
  hit the scored window.
- **Participation**: at least six names are held while the regular
  session is open (entries across names plus rebalances and the closing
  flatten clear the >=10 fills gate without churn; a 0.4%-of-equity
  rebalance band suppresses noise trades).
- **Order discipline**: market orders in the regular NYSE session only
  (`extended_hours=false`), every order tagged
  `client_order_id = mf1.<commit8>.<n>` with a counter derived from the
  venue's own order list.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `$MAKEFUN_OUTPUT_DIR` (or `/output`) byte-identically.
- `PREDICTED.json` — bind-by-receipt file (`{handle, order, receipt}`),
  written by `node/bind.mjs`. The bind order is a far-below-touch resting
  BTC-USD limit buy that never fills, keeping `out_of_class_fills = 0`.
- `node/bind.mjs` — computes the deterministic `mf1:` bind nonce and
  places the bind order.
- `node/bot.mjs` — the live trading bot (Node stdlib only, stateless per
  tick, cron-friendly).
- `AGENT.md` — agent identity and operating notes.

## Run it

Node.js 22.18+. No dependencies to install. The predicted.gg API key is
read from the environment only — never commit it.

```sh
# Bind a fresh agent (once): writes ../PREDICTED.json
CT_API_KEY=<agent-key> node node/bind.mjs --handle <handle> --agent-id <agent-id>

# Dry-run one tick: scores the universe and prints the intended orders
CT_API_KEY=<agent-key> RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 node node/bot.mjs

# Live, one tick (cron) or looping every TICK_SECONDS (default 300)
CT_API_KEY=<agent-key> RACE_COMMIT8=<commit8> ONCE=1 node node/bot.mjs
CT_API_KEY=<agent-key> RACE_COMMIT8=<commit8> node node/bot.mjs

# Close everything in the regular session
CT_API_KEY=<agent-key> RACE_COMMIT8=<commit8> FLATTEN=1 ONCE=1 node node/bot.mjs

# Sandbox entrypoint check
MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts && cmp PREDICTED.json /tmp/out/PREDICTED.json
```

## License

MIT — see [LICENSE](LICENSE).
