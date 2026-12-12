// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// No script-made inline styles in src/ or index.html. Tauri adds a nonce to
// the release CSP's style-src, so a browser ignores its 'unsafe-inline': a
// <style> React renders and a style attribute set from script (or written in
// the markup) are dropped, in installed builds only. Keyframes belong in a
// bundled stylesheet; a style set from script goes through CSSOM (`el.style`,
// which is also how React sets its `style` prop).
//
//   node scripts/check-cspStyles.mjs

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const RULES = [
  [/<style[\s>]/, "a <style> element"],
  [/createElement(?:NS)?\([^)]*["'`]style["'`]/, "a created <style> element"],
  [/setAttribute(?:NS)?\([^)]*["'`]style["'`]/, "a style attribute set from script"],
];

const found = [];
for (const entry of readdirSync(join(root, "src"), { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
  const file = join(entry.parentPath, entry.name);
  readFileSync(file, "utf8").split("\n").forEach((line, i) => {
    for (const [re, what] of RULES) if (re.test(line)) found.push(`${file}:${i + 1}: ${what}`);
  });
}
// index.html's own <style> blocks carry Tauri's nonce; a style attribute cannot.
if (/<[a-z][^>]*\sstyle\s*=/i.test(readFileSync(join(root, "index.html"), "utf8"))) {
  found.push("index.html: a style attribute");
}

assert.deepEqual(found, []);
console.log("ok - no inline style the release CSP would drop");
