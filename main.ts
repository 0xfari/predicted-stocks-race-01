// Harbor Equity Trend — sandbox entrypoint for make.fun predicted-stocks-race-01.
//
// The scored artifact is PREDICTED.json, the bind-by-receipt file that ties
// this entry to the fresh predicted.gg agent "Harbor Equity Trend". The
// sandbox runs this file twice in a network-isolated container and compares
// /output/PREDICTED.json byte for byte, so the copy must be exact and the
// program must be deterministic: no timestamps, no randomness, no network.
//
// The live trading bot (node/bot.mjs) runs on the entrant's own machine
// against api.predicted.gg; nothing here trades.

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// In the grader the repository is mounted at /bot; locally PREDICTED.json
// sits beside this file. Prefer the file beside us, fall back to /bot.
const candidates = [join(here, "PREDICTED.json"), "/bot/PREDICTED.json"];
const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error("PREDICTED.json not found beside main.ts or at /bot/PREDICTED.json");
  process.exit(1);
}

const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
mkdirSync(outDir, { recursive: true });

// Clear the contents, never the directory itself: /output is a mount point
// in the grader and removing it raises EBUSY.
for (const name of readdirSync(outDir)) {
  rmSync(join(outDir, name), { recursive: true, force: true });
}

copyFileSync(source, join(outDir, "PREDICTED.json"));
console.log(`copied ${source} -> ${join(outDir, "PREDICTED.json")}`);
