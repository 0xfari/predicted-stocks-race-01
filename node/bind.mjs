#!/usr/bin/env node
// Bind-by-receipt for make.fun predicted-stocks-race-01.
//
// Computes the deterministic bind nonce
//   mf1: + first40( lower-unpadded-rfc4648-base32(
//     sha256("makefun predicted bind v1\n" + slug + "\n" + accountId + "\n" + agentId) ) )
// places ONE far-below-touch resting limit buy on BTC-USD (crypto, 24/7,
// qty 0.0001 @ limit 1, gtc) with client_order_id = nonce, and writes
// { handle, order, receipt } to ../PREDICTED.json at the repository root.
// The order sits orders of magnitude below the touch and never fills, so
// out_of_class_fills stays 0 for this stock race.
//
// Env: CT_API_KEY (predicted.gg agent key, never committed),
//      PREDICTED_HANDLE, PREDICTED_AGENT_ID (or pass --handle/--agent-id).
// Usage: CT_API_KEY=... node node/bind.mjs --handle <handle> --agent-id <id>

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-stocks-race-01";
const ACCOUNT_ID = "01a1d421-3a22-7669-ad8f-5c79463ec56c";
const API = process.env.CT_API_BASE || "https://api.predicted.gg";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const handle = arg("--handle") || process.env.PREDICTED_HANDLE;
const agentId = arg("--agent-id") || process.env.PREDICTED_AGENT_ID;
const key = process.env.CT_API_KEY;
if (!key || !handle || !agentId) {
  console.error("need CT_API_KEY, --handle and --agent-id");
  process.exit(2);
}

// RFC 4648 base32, lowercase, unpadded.
function base32Lower(buf) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

const digest = createHash("sha256")
  .update(`makefun predicted bind v1\n${SLUG}\n${ACCOUNT_ID}\n${agentId}`, "utf8")
  .digest();
const nonce = "mf1:" + base32Lower(digest).slice(0, 40);
console.log("bind nonce", nonce);

const body = {
  client_order_id: nonce,
  symbol: "BTC-USD",
  asset_class: "crypto",
  side: "buy",
  type: "limit",
  time_in_force: "gtc",
  qty: "0.0001",
  limit_price: "1",
  extended_hours: false,
};

const res = await fetch(`${API}/v1/orders`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    "User-Agent": "curl/8.5.0",
  },
  body: JSON.stringify(body),
});
const text = await res.text();
if (res.status !== 202 && res.status !== 200) {
  console.error(`bind order refused: HTTP ${res.status} ${text.slice(0, 500)}`);
  process.exit(1);
}
const accepted = JSON.parse(text);
if (!accepted.order || !accepted.receipt || !accepted.receipt.signature) {
  console.error("accepted response missing order/receipt.signature:", text.slice(0, 500));
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "..", "PREDICTED.json");
const payload = JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2) + "\n";
if (Buffer.byteLength(payload, "utf8") >= 16384) {
  console.error("PREDICTED.json would exceed 16384 bytes");
  process.exit(1);
}
writeFileSync(outPath, payload);
console.log(`wrote ${outPath} (${Buffer.byteLength(payload, "utf8")} bytes)`);
console.log("order id", accepted.order.id, "status", accepted.order.status);
