// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Writes the static neon logo into index.html's pre-React boot splash.
//
//   node --experimental-strip-types scripts/logo/splash.mjs           (write)
//   node --experimental-strip-types scripts/logo/splash.mjs --check   (exit 1 when stale)
//
// The copy between `<!-- aura-logo:begin -->` and `<!-- aura-logo:end -->` is
// generated from src/brand/auraMark.ts (markSvg(BOOT_SPLASH_MARK)), never
// edited by hand: scripts/check-auraMark.mjs fails when it drifts. Run this
// after any change to the mark, its colours, the bloom or the bevel.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BOOT_SPLASH_MARK, markSvg } from "../../src/brand/auraMark.ts";

export const BEGIN = "<!-- aura-logo:begin -->";
export const END = "<!-- aura-logo:end -->";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const file = path.join(root, "index.html");
const html = fs.readFileSync(file, "utf8");
const a = html.indexOf(BEGIN);
const b = html.indexOf(END);
if (a < 0 || b < a) {
  console.error(`splash: index.html has no ${BEGIN} ... ${END} block`);
  process.exit(2);
}
const svg = markSvg({ ...BOOT_SPLASH_MARK });
const current = html.slice(a + BEGIN.length, b);
if (process.argv.includes("--check")) {
  if (current !== svg) {
    console.error("splash: index.html's logo is stale; run scripts/logo/splash.mjs");
    process.exit(1);
  }
  console.log("splash: index.html's logo is current");
} else if (current === svg) {
  console.log("splash: index.html already current");
} else {
  fs.writeFileSync(file, html.slice(0, a + BEGIN.length) + svg + html.slice(b));
  console.log(`splash: wrote ${svg.length} chars into index.html`);
}
