#!/usr/bin/env node
// Harbor Equity Trend — live US equities bot for predicted.gg.
// make.fun competition: predicted-stocks-race-01 (stock race, MPPM gamma=10).
//
// Strategy in one paragraph: a diversified trend/momentum book over the most
// liquid US names (SPY, QQQ and mega-cap tech, all confirmed listed and
// shortable on predicted.gg with fractional quantities). Each name gets a
// score in [-1, 1] from daily trend (EMA10 vs EMA30, 5d/20d returns) blended
// with intraday 5-minute momentum (return from the open, price vs session
// VWAP proxy, EMA9 vs EMA21). Position size is the name's base weight times
// a volatility scalar (targeting ~1.2% daily vol per name), hard-capped at
// 38% gross and 10% per name — sizing tuned for MPPM at gamma=10, which
// punishes variance roughly five times harder than it rewards mean, so the
// book stays diversified and never leverages. Long/flat by default; a short
// (at 30% of base size) needs a strongly negative score. A -1.5% stop from
// average cost cuts losers, a trailing trim banks extended intraday gains,
// and the book flattens into the close so no overnight gap can hit the
// scored window. Sitting in cash scores exactly par (MPPM 0) and takes no
// prize, so while the session is open at least six names are always held.
//
// Stateless per tick (cron-friendly): all state is read back from
// predicted.gg (account, positions, orders) plus public Yahoo chart bars.
// Orders are market orders in the regular NYSE session only
// (extended_hours=false), each tagged client_order_id mf1.<commit8>.<n>.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, first 8 hex of the
//      submitted commit), ONCE=1 single tick, DRY_RUN=1 plan only,
//      FLATTEN=1 close everything, TICK_SECONDS loop interval (default 300).
// Node stdlib only. The API key is read from the environment and is never
// logged or written to disk.

const API = process.env.CT_API_BASE || "https://api.predicted.gg";
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const DRY = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";
const FLATTEN = process.env.FLATTEN === "1";
const TICK_SECONDS = Number(process.env.TICK_SECONDS || 300);

if (!KEY) { console.error("CT_API_KEY is required"); process.exit(2); }
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) { console.error("RACE_COMMIT8 must be 8 hex chars"); process.exit(2); }

// Universe with base weights (share of the gross budget). All eight were
// verified live on predicted.gg: asset_class stock, tradable, shortable,
// easy_to_borrow, min_qty 1e-9, qty_increment 1e-9, price_increment 0.01.
const UNIVERSE = [
  { symbol: "SPY", base: 0.18 },
  { symbol: "QQQ", base: 0.18 },
  { symbol: "NVDA", base: 0.14 },
  { symbol: "AAPL", base: 0.12 },
  { symbol: "MSFT", base: 0.12 },
  { symbol: "AMZN", base: 0.10 },
  { symbol: "META", base: 0.08 },
  { symbol: "GOOGL", base: 0.08 },
];

const GROSS_CAP = 0.38;        // max gross exposure, share of equity
const NAME_CAP = 0.10;         // max single-name exposure, share of equity
const MIN_NAMES = 6;           // always hold at least this many names in-session
const MIN_WEIGHT = 0.015;      // floor weight for a held name, share of equity
const SHORT_FRACTION = 0.30;   // shorts run at 30% of base size
const SHORT_SCORE = -0.45;     // score needed to short at all
const LONG_SCORE = 0.12;       // score needed for a full-size long
const STOP_LOSS = 0.015;       // -1.5% from average cost exits the position
const REBALANCE_BAND = 0.004;  // ignore target drift under 0.4% of equity
const FLATTEN_MINUTES = 20;    // flatten this many minutes before the close

const log = (...a) => console.log(new Date().toISOString(), ...a);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

async function fetchRetry(url, options = {}, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, options);
    } catch (e) {
      lastError = e;
      // Transient socket/proxy drops happen; back off and retry. Order
      // POSTs are safe to retry: client_order_id is an idempotency key.
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastError;
}

async function api(path, options = {}) {
  const res = await fetchRetry(API + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      // api.predicted.gg sits behind Cloudflare; a bare fetch UA is refused
      // with error 1010, a curl-like UA passes.
      "User-Agent": "curl/8.5.0",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, json, text };
}

// ---- market data: Yahoo chart API (verified reachable from the bot host;
// Stooq answers a JS bot-wall and Nasdaq's API returns empty there) ----
async function yahooBars(symbol, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}` +
    `?interval=${interval}&range=${range}&includePrePost=false`;
  const res = await fetchRetry(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`yahoo ${symbol} ${interval} HTTP ${res.status}`);
  const data = await res.json();
  const result = data?.chart?.result?.[0];
  if (!result) throw new Error(`yahoo ${symbol} ${interval}: no result`);
  const quote = result.indicators?.quote?.[0] || {};
  const bars = [];
  const ts = result.timestamp || [];
  for (let i = 0; i < ts.length; i++) {
    const close = quote.close?.[i];
    if (close == null || !(close > 0)) continue;
    bars.push({
      t: ts[i] * 1000,
      open: quote.open?.[i] ?? close,
      high: quote.high?.[i] ?? close,
      low: quote.low?.[i] ?? close,
      close,
      volume: quote.volume?.[i] ?? 0,
    });
  }
  return { bars, price: result.meta?.regularMarketPrice ?? bars.at(-1)?.close };
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function stdev(xs) {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

// Score one name in [-1, 1] and estimate its daily volatility.
async function scoreName(symbol) {
  const daily = await yahooBars(symbol, "1d", "3mo");
  const closes = daily.bars.map((b) => b.close);
  if (closes.length < 35) throw new Error(`${symbol}: only ${closes.length} daily bars`);
  const price = daily.price;
  const ema10 = ema(closes, 10), ema30 = ema(closes, 30);
  const ret = (n) => closes.at(-1) / closes.at(-1 - n) - 1;
  const logRets = [];
  for (let i = closes.length - 20; i < closes.length; i++) {
    logRets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const vol = Math.max(stdev(logRets), 0.003);

  // Daily trend block: EMA spread in vol units, 5d and 20d momentum.
  const trend = clamp(((ema10 / ema30 - 1) / (vol * 2)), -1, 1);
  const mom5 = clamp(ret(5) / (vol * Math.sqrt(5) * 1.5), -1, 1);
  const mom20 = clamp(ret(20) / (vol * Math.sqrt(20) * 1.5), -1, 1);
  let score = 0.40 * trend + 0.30 * mom5 + 0.30 * mom20;

  // Intraday block (5m bars): only when today's session has bars.
  let intraday = null;
  try {
    const intra = await yahooBars(symbol, "5m", "1d");
    const today = intra.bars.filter((b) => Date.now() - b.t < 12 * 3600e3);
    if (today.length >= 6) {
      const open = today[0].open;
      const last = today.at(-1).close;
      let pv = 0, vv = 0;
      for (const b of today) {
        const typical = (b.high + b.low + b.close) / 3;
        pv += typical * b.volume; vv += b.volume;
      }
      const vwap = vv > 0 ? pv / vv : last;
      const ic = today.map((b) => b.close);
      const fromOpen = clamp((last / open - 1) / (vol * 0.8), -1, 1);
      const vsVwap = clamp((last / vwap - 1) / (vol * 0.5), -1, 1);
      const emaSpread = clamp((ema(ic, 9) / ema(ic, 21) - 1) / (vol * 0.4), -1, 1);
      intraday = 0.4 * fromOpen + 0.3 * vsVwap + 0.3 * emaSpread;
      score = 0.65 * score + 0.35 * intraday;
      var dayHigh = Math.max(...today.map((b) => b.high));
      var dayLow = Math.min(...today.map((b) => b.low));
      var ema9 = ema(ic, 9);
    }
  } catch (e) {
    log(symbol, "intraday feed unavailable, daily score only:", e.message);
  }
  return { symbol, price, score: clamp(score, -1, 1), vol, dayHigh, dayLow, ema9 };
}

// Target signed weight (share of equity) for one scored name.
function targetWeight({ base }, { score, vol }) {
  const volScalar = clamp(0.012 / vol, 0.45, 1.25);
  if (score >= LONG_SCORE) {
    // Scale in with conviction: 55% of base at the threshold, full at +0.8.
    const conviction = 0.55 + 0.45 * clamp((score - LONG_SCORE) / 0.68, 0, 1);
    return Math.min(base * GROSS_CAP * volScalar * conviction * 3.4, NAME_CAP);
  }
  if (score <= SHORT_SCORE) {
    const conviction = clamp((-score + SHORT_SCORE) / 0.55, 0.3, 1);
    return -Math.min(base * GROSS_CAP * volScalar * SHORT_FRACTION * conviction * 3.4, NAME_CAP);
  }
  return 0;
}

async function nextOrderCounter() {
  const { status, json } = await api("/v1/orders");
  if (status !== 200) throw new Error(`GET /v1/orders HTTP ${status}`);
  const items = json.items || [];
  let maxTag = 0;
  for (const o of items) {
    const m = /^mf1\.[0-9a-f]{8}\.(\d+)$/.exec(o.client_order_id || "");
    if (m) maxTag = Math.max(maxTag, Number(m[1]));
  }
  return Math.max(items.length, maxTag) + 1;
}

async function tick() {
  const clock = await api("/v1/clock");
  if (clock.status !== 200) throw new Error(`GET /v1/clock HTTP ${clock.status}`);
  const stock = (clock.json.classes || []).find((c) => c.asset_class === "stock");
  const now = Date.now();
  const minutesToClose = stock?.next_close
    ? (Date.parse(stock.next_close) - now) / 60000 : Infinity;
  const regularOpen = Boolean(stock?.takes_market_orders) && stock?.session !== "after_hours"
    && stock?.session !== "pre_market" && stock?.session !== "closed";
  log(`clock ${clock.json.time} stock session=${stock?.session} takes_market=${stock?.takes_market_orders}` +
      ` next_open=${stock?.next_open} next_close=${stock?.next_close}`);

  const account = await api("/v1/account");
  if (account.status !== 200) throw new Error(`GET /v1/account HTTP ${account.status}`);
  const equity = Number(account.json.equity);
  const positionsRes = await api("/v1/positions");
  if (positionsRes.status !== 200) throw new Error(`GET /v1/positions HTTP ${positionsRes.status}`);
  const positions = new Map();
  for (const p of positionsRes.json.items || []) {
    if (p.asset_class === "stock") positions.set(p.symbol, p);
  }
  log(`equity=${equity.toFixed(2)} cash=${account.json.cash} positions=` +
      [...positions.values()].map((p) => `${p.symbol}:${p.qty}@${p.avg_cost}`).join(",") || "none");

  const flattening = FLATTEN || (regularOpen && minutesToClose <= FLATTEN_MINUTES);
  if (!regularOpen && !DRY) {
    log("regular NYSE session is not open; no orders this tick" +
        (FLATTEN ? " (FLATTEN waits for the regular session)" : ""));
    return;
  }

  // Score the universe (also in DRY_RUN outside hours, to show the plan).
  const scored = [];
  for (const u of UNIVERSE) {
    try {
      const s = await scoreName(u.symbol);
      scored.push({ ...u, ...s, target: flattening ? 0 : targetWeight(u, s) });
    } catch (e) {
      log(u.symbol, "scoring failed:", e.message);
    }
  }
  for (const s of scored) {
    log(`${s.symbol} price=${s.price?.toFixed(2)} score=${s.score.toFixed(3)}` +
        ` vol=${(s.vol * 100).toFixed(2)}% target=${(s.target * 100).toFixed(2)}%`);
  }

  if (!flattening) {
    // Minimum participation: cash scores par and takes no prize, and the
    // race needs >=10 fills. Hold at least MIN_NAMES names at MIN_WEIGHT,
    // picking the strongest scores, direction by sign.
    const held = scored.filter((s) => Math.abs(s.target) >= MIN_WEIGHT);
    if (held.length < MIN_NAMES) {
      const rest = scored.filter((s) => Math.abs(s.target) < MIN_WEIGHT)
        .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
      for (const s of rest.slice(0, MIN_NAMES - held.length)) {
        s.target = (s.score >= -0.10 ? 1 : -1) * MIN_WEIGHT *
          (s.score >= -0.10 ? 1.6 : 1);
        log(`${s.symbol} minimum-participation target=${(s.target * 100).toFixed(2)}%`);
      }
    }
    // Enforce the gross cap by proportional scale-down.
    const gross = scored.reduce((a, s) => a + Math.abs(s.target), 0);
    if (gross > GROSS_CAP) {
      for (const s of scored) s.target *= GROSS_CAP / gross;
      log(`gross ${(gross * 100).toFixed(1)}% scaled to cap ${(GROSS_CAP * 100).toFixed(0)}%`);
    }
  }

  // Risk exits override targets: stop-loss and trailing trim.
  for (const s of scored) {
    const p = positions.get(s.symbol);
    if (!p) continue;
    const qty = Number(p.qty), avg = Number(p.avg_cost);
    const mark = Number(p.mark_price ?? s.price);
    if (qty > 0 && mark <= avg * (1 - STOP_LOSS)) {
      log(`${s.symbol} STOP-LOSS mark=${mark} avg=${avg}; target 0`);
      s.target = 0;
    } else if (qty < 0 && mark >= avg * (1 + STOP_LOSS)) {
      log(`${s.symbol} STOP-LOSS (short) mark=${mark} avg=${avg}; target 0`);
      s.target = 0;
    } else if (qty > 0 && mark >= avg * 1.012 && s.dayHigh && s.ema9 &&
               mark < s.dayHigh * 0.995 && mark < s.ema9) {
      // Extended intraday gain rolling over: bank half, keep the trend half.
      const current = (qty * mark) / equity;
      s.target = Math.min(s.target, current / 2);
      log(`${s.symbol} trailing trim to ${(s.target * 100).toFixed(2)}%`);
    }
  }
  // Positions outside the scored set still flatten on FLATTEN.
  if (flattening) {
    for (const [symbol, p] of positions) {
      if (!scored.some((s) => s.symbol === symbol)) {
        scored.push({ symbol, price: Number(p.mark_price ?? p.avg_cost), target: 0, score: 0, vol: 0 });
      }
    }
  }

  // Diff targets against current weights and build the order list.
  const orders = [];
  for (const s of scored) {
    const p = positions.get(s.symbol);
    const qty = p ? Number(p.qty) : 0;
    const mark = Number(p?.mark_price ?? s.price);
    if (!(mark > 0)) continue;
    const currentWeight = (qty * mark) / equity;
    const deltaWeight = s.target - currentWeight;
    const opening = qty === 0 && s.target !== 0;
    const closing = qty !== 0 && s.target === 0;
    if (!opening && !closing && Math.abs(deltaWeight) < REBALANCE_BAND) continue;
    if (!closing && Math.abs(deltaWeight) * equity < 50) continue; // dust
    const deltaQty = closing ? -qty : (deltaWeight * equity) / mark;
    if (Math.abs(deltaQty) < 1e-6) continue;
    orders.push({
      symbol: s.symbol,
      side: deltaQty > 0 ? "buy" : "sell",
      qty: Math.abs(deltaQty),
      notional: Math.abs(deltaQty) * mark,
      from: currentWeight, to: s.target,
    });
  }
  // Closes and risk exits first, then entries by size.
  orders.sort((a, b) => (a.to === 0 ? 0 : 1) - (b.to === 0 ? 0 : 1) || b.notional - a.notional);

  if (orders.length === 0) { log("no orders this tick (targets within band)"); return; }
  let counter = DRY ? 0 : await nextOrderCounter();
  for (const o of orders) {
    // Venue volume_cap: one order may not exceed 10% of the venue's
    // 1-minute volume in that symbol. On that refusal, halve the quantity
    // and retry with a fresh tag; later ticks pick up the remainder.
    let qty = o.qty;
    for (let attempt = 0; attempt <= 14; attempt++) {
      const qtyStr = qty.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
      const tag = `mf1.${COMMIT8}.${DRY ? "dry" : counter}`;
      log(`${DRY ? "DRY " : ""}${o.side} ${qtyStr} ${o.symbol} (~$${(o.notional * qty / o.qty).toFixed(0)})` +
          ` weight ${(o.from * 100).toFixed(2)}% -> ${(o.to * 100).toFixed(2)}% tag=${tag}`);
      if (DRY || !regularOpen) break;
      const body = {
        client_order_id: tag,
        symbol: o.symbol,
        asset_class: "stock",
        side: o.side,
        type: "market",
        time_in_force: "day",
        qty: qtyStr,
        extended_hours: false,
      };
      const res = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
      counter++;
      if (res.status === 202 || res.status === 200) {
        log(`accepted ${o.symbol} order=${res.json.order?.id} status=${res.json.order?.status}`);
        break;
      }
      const capped = /volume_cap/i.test(res.text);
      if (!capped || attempt === 14 || qty / 2 < 1e-6) {
        log(`REFUSED ${o.symbol} HTTP ${res.status}: ${res.text.slice(0, 300)}`);
        break;
      }
      log(`  volume_cap refusal ${o.symbol} qty=${qtyStr}; halving`);
      qty /= 2;
    }
  }
  if (!regularOpen) log("session closed: plan shown only, nothing placed");
}

if (ONCE) {
  await tick();
} else {
  for (;;) {
    try { await tick(); } catch (e) { log("tick failed:", e.message); }
    await new Promise((r) => setTimeout(r, TICK_SECONDS * 1000));
  }
}
