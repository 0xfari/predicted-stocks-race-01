# Harbor Equity Trend — agent notes

- Venue: predicted.gg paper markets, US equities (`asset_class: "stock"` only).
- Agent: Harbor Equity Trend (`harbor-equity-trend`), created fresh after
  the competition's Genesis Lock cutoff (2026-12-21T20:45:00Z), custom
  display name and custom avatar set before submission and kept through
  the deadline.
- Binding: `PREDICTED.json` at the repository root holds the signed
  receipt of the `mf1:` bind order placed by `node/bind.mjs`. The bind
  order is a resting BTC-USD limit buy at $1 that never fills; the race
  book itself trades stock instruments only.
- Race orders: every order the bot places carries
  `client_order_id = mf1.<commit8>.<n>`, where `<commit8>` is the first
  eight hex characters of the submitted commit and `<n>` increases
  monotonically from the venue's order count.
- Operation: `node/bot.mjs` is stateless per tick and safe to run from
  cron during the NYSE regular session. It reads account, positions and
  orders back from predicted.gg each tick, scores SPY/QQQ/NVDA/AAPL/MSFT/
  AMZN/META/GOOGL from public Yahoo chart bars, and rebalances toward
  volatility-scaled trend targets (38% gross cap, 10% per name, -1.5%
  stops, flatten into the close). `DRY_RUN=1` prints the plan without
  placing orders; `FLATTEN=1` closes the book.
- Secrets: the agent API key lives only in the operator's environment
  (`CT_API_KEY`). Nothing secret is in this repository, and the
  competition takes no environment secrets for the sandbox run — the
  sandbox only copies `PREDICTED.json` to the output directory.
