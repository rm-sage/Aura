// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Queue sync to Simkl (src/listSync.ts): when a removal reaches Simkl while a
// large first sync still has adds waiting for a lookup. Runs the real module
// with every import stubbed, a virtual clock and a planSync that spends Rust's
// lookup budget (RESOLVE_BURST 20 per 10 min, RESOLVE_DAILY 100 a day).
//
//   node scripts/check-listSyncRemovals.mjs
//
// Nothing here touches the network.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = createRequire(new URL("../package.json", import.meta.url));
const esbuild = createRequire(root.resolve("vite"))("esbuild");
const built = await esbuild.build({
  entryPoints: [fileURLToPath(new URL("../src/listSync.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", logLevel: "error",
  plugins: [{
    name: "stub",
    setup(b) {
      b.onResolve({ filter: /.*/ }, (a) => (a.kind === "entry-point" ? null : { path: a.path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports = globalThis.__stubs;", loader: "js" }));
    },
  }],
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const realNow = Date.now;
const settle = () => new Promise((r) => setImmediate(r));
let runs = 0;

/** Sync a Queue of `size` unlisted titles, drop the first one after 5 min and
 *  run up to 3 days. `dailyLimit`: Simkl itself refuses after the first call. */
async function simulate({ size, dailyLimit = false }) {
  const t0 = Date.UTC(2026, 11, 12);
  let now = t0;
  Date.now = () => now;
  let seq = 0;
  const timers = new Map();
  const store = new Map();
  globalThis.window = {
    setTimeout: (f, d = 0) => { timers.set(++seq, { f, at: now + Math.max(0, d) }); return seq; },
    clearTimeout: (id) => timers.delete(id),
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  };
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k),
    key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; },
  };
  let queue = Array.from({ length: size }, (_, i) => `kitsu:${i + 1}`);
  let queueChanged = () => {};
  const budget = { burstAt: now, burst: 0, dayAt: now, day: 0 };
  const known = new Set();
  const out = { mixed: 0, removedAt: null, deletedAt: null, callsWhileHeld: 0 };
  let heldUntil = 0;
  const conn = { scope: "x", simkl: true, simklQueueSync: true, anilist: false, anilistQueueSync: false };

  globalThis.__stubs = {
    invoke: async (_cmd, { action }) => {
      if (action.kind !== "planSync") return {};
      if (action.add.length > 0 && action.remove.length > 0) out.mixed += 1;
      if (heldUntil > now) out.callsWhileHeld += 1;
      const results = [];
      let quota = false;
      for (const { key } of action.add) {
        if (!known.has(key)) {
          if (now - budget.dayAt >= DAY) { budget.dayAt = now; budget.day = 0; }
          if (now - budget.burstAt >= 10 * MIN) { budget.burstAt = now; budget.burst = 0; }
          if (budget.day >= 100) quota = true;
          if (budget.day >= 100 || budget.burst >= 20) { results.push({ key, outcome: "failed" }); continue; }
          budget.day += 1;
          budget.burst += 1;
          known.add(key);
        }
        results.push({ key, outcome: "created", simkl: key.slice(6) });
      }
      for (const { key } of action.remove) {
        results.push({ key, outcome: "deleted" });
        out.deletedAt ??= now;
      }
      if (dailyLimit && out.removedAt !== null && action.add.length > 0) {
        heldUntil = now + 5 * HOUR;
        return { results, account: "acc", quota: true, quotaUntil: heldUntil };
      }
      return { results, account: "acc", ...(quota ? { quota: true } : {}) };
    },
    useSyncExternalStore() {},
    getManualWatchedState: (id) => (queue.includes(id) ? "planned" : null),
    getPlannedQueue: () => [...queue],
    onManualWatchedChange: (f) => { queueChanged = f; return () => {}; },
    onWatchedSync: () => () => {},
    getScrobbleConnections: () => conn,
    subscribeScrobbleConnections: () => () => {},
    peekCachedDetailById: () => null,
    safeSetItem: (k, v) => { store.set(k, v); return true; },
    isAnimeMeta: () => true,
    invalidateAnilistSnapshot() {},
    LIST_ENTRY_ADDED_EVENT: "e",
    simklItemFor: (id) => ({ kind: "anime", ids: { kitsu: id.slice(6) } }),
    titleMatchHints: () => null,
    getAnilistMatchesScope: () => "x",
    getAnilistMatchesWire: () => ({ e: {}, x: {} }),
    getAnilistPick: () => null,
    subscribeAnilistMatches: () => () => {},
    isPick: () => false,
    splitMatchKey: () => null,
    noteSimklBudget() {},
    refreshSimklBudget: async () => {},
    simklQuotaUntil: () => 0,
  };

  // A fresh module per run (its state is module-level).
  const code = `${built.outputFiles[0].text}\n// run ${++runs}`;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  mod.startListSync({ getManualScope: () => "user-x" });
  while (now < t0 + 3 * DAY && out.deletedAt === null) {
    const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
    if (out.removedAt === null && (!next || next[1].at >= t0 + 5 * MIN)) {
      now = t0 + 5 * MIN;
      out.removedAt = now;
      queue = queue.slice(1);
      queueChanged();
      continue;
    }
    if (!next) break;
    timers.delete(next[0]);
    now = next[1].at;
    next[1].f();
    await settle();
    await settle();
  }
  Date.now = realNow;
  return { ...out, wait: out.deletedAt === null ? Infinity : out.deletedAt - out.removedAt };
}

const debug = console.debug;
console.debug = () => {};
let passed = 0;
for (const size of [30, 150, 400]) {
  const r = await simulate({ size });
  assert.ok(r.wait <= 30 * MIN, `Queue of ${size}: the removal waited ${(r.wait / HOUR).toFixed(1)} h`);
  assert.equal(r.mixed, 0, "adds and removals never share a call");
  passed += 1;
}
{
  // Simkl's own daily limit stops the removals too, until its reset.
  const r = await simulate({ size: 150, dailyLimit: true });
  assert.equal(r.callsWhileHeld, 0, "nothing is sent while Simkl's daily limit stands");
  assert.ok(r.wait >= 5 * HOUR, "the removal waits for the reset");
  passed += 1;
}
console.debug = debug;
console.log(`check-listSyncRemovals: ${passed} cases passed`);
process.exit(0);
