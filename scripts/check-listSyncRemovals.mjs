// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Queue sync to Simkl (src/listSync.ts): when a removal reaches Simkl while a
// large first sync still has adds waiting for a lookup. Runs the real module
// with every import stubbed, a virtual clock and a planSync that spends Rust's
// lookup budget (RESOLVE_BURST 20 per 10 min, RESOLVE_DAILY 100 a day).
//
// And to AniList with a Queue past 3000 titles: every title keeps its record,
// so one Queue change stays one call and a removal still deletes its entry.
//
// And one show queued under two ids, on either service: the entry stays while
// the second id still waits for its answer, and a title that is never answered
// holds a removal for minutes, not days. A second id whose metadata is not
// cached yet counts as waiting too. A second id that has its answer takes the
// entry over when the removal is due, whatever other title still waits. With
// both services on too: neither one's finished removal restarts the other's
// wait. And a removal that comes due while a long pass runs still gets its own
// pass.
//
// And (`world`) the second id started or marked: the entry is the user's, so
// the first id's removal never deletes it, whether the second id had its
// answer or has to be asked for its entry first. And titles whose details
// nothing cached: a pending removal loads them, and goes out within about two
// minutes whether they load or not. A title Simkl cannot take holds nothing,
// one it or AniList could only be asked about after a hold still gets its
// details loaded, and a service whose hold ends during the other's pass runs.
//
// And changes while a call is in flight (`during`): whatever was started or
// marked when a removal leaves counts, in whichever service's call and however
// late in the pass it landed, and it still counts when its library row or its
// Queue mark goes later. After a service was held for hours the details are
// loaded, once, before the removal goes out, and a moment offline during a load
// proves nothing about a title. A title that came and went while no pass ran (a
// hold, the seconds after launch, the app closed right after) counts too, and a
// failed ask is made once more before the bounded wait ends in a removal. Each
// with the controls: a title that was not started keeps nothing, an unrelated
// removal is not held up.
//
//   node scripts/check-listSyncRemovals.mjs
//
// Nothing here touches the network.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
/** runPass catches what a pass throws, so an import left without a stub would
 *  only end the pass: every name the module imports must be stubbed, and any
 *  pass that failed fails the script. */
const imported = new Set([...built.outputFiles[0].text.matchAll(/\bimport_\w+\.(\w+)/g)].map((m) => m[1]));
const broken = [];
console.debug = (...a) => { if (/pass failed/.test(String(a[0]))) broken.push(a.join(" ")); };
process.on("unhandledRejection", (e) => broken.push(String(e?.stack ?? e)));
function checkStubs() {
  const missing = [...imported].filter((n) => !(n in globalThis.__stubs));
  assert.deepEqual(missing, [], "an import has no stub");
}
/** The real simklItemFor, cut out of anilistStore.ts: which ids Simkl takes, and
 *  which it takes only with a type, decide what a removal waits for. */
const itemFor = (() => {
  const src = readFileSync(new URL("../src/anilistStore.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const from = src.indexOf("const SIMKL_PREFIX_IDS");
  const start = src.indexOf("export function simklItemFor", from);
  const end = src.indexOf("\n}\n", start) + 3;
  assert.ok(from > 0 && start > from && end > start, "simklItemFor is where it was");
  const { code } = esbuild.transformSync(src.slice(from, end).replace("export function", "function"), { loader: "ts" });
  return new Function("isAnimeMeta", `${code}; return simklItemFor;`)((m) => /^(kitsu|mal|anilist|anidb):/.test(m.id));
})();
assert.deepEqual(
  ["kitsu:1", "tt1", "tmdb:1", "tvdb:1", "yt_id:1"].map((id) => [itemFor(id, "series") !== null, itemFor(id, null) !== null]),
  [[true, true], [true, false], [true, false], [false, false], [false, false]],
);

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
    getMetaDetailFallback: async () => null,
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

  checkStubs();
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

/** Sync a Queue of `size` titles to AniList, then report the planSync calls
 *  and adds each of three one-title adds costs and what each removal of
 *  `drop` deletes. */
async function largeQueue({ size, drop }) {
  let now = Date.UTC(2026, 11, 12);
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
  const queue = new Set(Array.from({ length: size }, (_, i) => `kitsu:${i + 1}`));
  let queueChanged = () => {};
  const list = new Set();
  let calls = 0;
  let adds = 0;
  let deleted = [];
  const conn = { scope: "x", anilist: true, anilistQueueSync: true, simkl: false, simklQueueSync: false };
  Object.assign(globalThis.__stubs, {
    invoke: async (_cmd, { action }) => {
      if (action.kind !== "planSync") return {};
      calls += 1;
      now += 2000;
      const results = [];
      for (const { key } of action.add) {
        adds += 1;
        const n = Number(key.slice(6));
        results.push({ key, outcome: list.has(n) ? "exists" : "created", anilistId: n, entryId: n });
        list.add(n);
      }
      for (const r of action.remove) {
        deleted.push(r.key);
        list.delete(r.anilistId);
        results.push({ key: r.key, outcome: "deleted" });
      }
      return { results, account: "acc" };
    },
    getManualWatchedState: (id) => (queue.has(id) ? "planned" : null),
    getPlannedQueue: () => [...queue],
    onManualWatchedChange: (f) => { queueChanged = f; return () => {}; },
    getScrobbleConnections: () => conn,
    safeSetItem: (k, v) => { store.set(k, v); return true; },
  });
  const code = `${built.outputFiles[0].text}\n// run ${++runs}`;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  mod.startListSync({ getManualScope: () => "user-x" });
  // A pass awaits once per batch: let it run dry before the next timer.
  const drain = async () => {
    for (let n = 0; timers.size > 0 && n < 50; n += 1) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].f();
      for (let seen = -1; seen !== calls;) {
        seen = calls;
        for (let i = 0; i < 20; i += 1) await settle();
      }
    }
  };
  await drain();
  const changes = [];
  for (let i = 0; i < 3; i += 1) {
    calls = 0;
    adds = 0;
    queue.add(`kitsu:${90_000 + i}`);
    queueChanged();
    await drain();
    changes.push({ calls, adds });
  }
  const removals = [];
  for (const id of drop) {
    deleted = [];
    queue.delete(id);
    queueChanged();
    await drain();
    removals.push(deleted);
  }
  Date.now = realNow;
  return { listed: list.size, changes, removals };
}

/** One entry, two Queue ids: `kitsu:1` made entry 1 and leaves the Queue
 *  (`backlog` titles queued before that), `second`, the same entry, is queued
 *  `gap` ms later (negative: that long before; null: never). `service` may be
 *  "both"; `lead`: how long the backlog has been queued by then; `fresh`:
 *  titles queued together with that change; `cost`: ms a call takes.
 *  `cached`: when `second`'s metadata is cached, in ms after that change
 *  (-Infinity: from the start, Infinity: never); `hints`: whether it gives
 *  title match hints then. `addons`: what App can load metadata from (none: it
 *  comes only from elsewhere); a load finds nothing. `other`: an unrelated id
 *  queued with that change, its metadata never cached. `leaves`: `second` leaves the Queue 5 min after
 *  the change, "started" (library progress) or marked "watched" by hand.
 *  `answer(key, ask, now, call, svc, item)` is "ok",
 *  "deferred", "failed" or "unmatched" for the `ask`th time `svc` is asked for
 *  `key`. Runs 3 h on the module's own timers, then takes `second` out too.
 *  Returns the deletes of each phase ([entry, ms after the Queue change, svc])
 *  and each service's waiting count 4 min after the change. */
async function twoIds({
  service, second = "kitsu:2", backlog = 0, lead = 4 * MIN, gap = null, fresh = 0, cost = 0,
  cached = Infinity, hints = true, addons = [], other = null, leaves = null, answer,
}) {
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
  const queue = new Set(["kitsu:1"]);
  const library = [];
  const marks = new Map();
  let queueChanged = () => {};
  let queueDiff = () => {};
  let calls = 0;
  const asked = new Map();
  const lists = { anilist: new Set(), simkl: new Set() };
  const entryOf = (key) => (key === second ? 1 : Number(/\d+/.exec(key)[0]));
  let changedAt = 0;
  let cachedFrom = cached === -Infinity ? 0 : Infinity;
  let deletes = [];
  const onAnilist = service !== "simkl";
  const onSimkl = service !== "anilist";
  const conn = {
    scope: "x", anilist: onAnilist, anilistQueueSync: onAnilist, simkl: onSimkl, simklQueueSync: onSimkl,
  };
  Object.assign(globalThis.__stubs, {
    invoke: async (cmd, { action }) => {
      if (action.kind !== "planSync") return {};
      calls += 1;
      now += cost;
      const svc = cmd === "anilist_list" ? "anilist" : "simkl";
      const list = lists[svc];
      const results = [];
      for (const item of action.add) {
        const { key } = item;
        const ask = (asked.get(svc + key) ?? 0) + 1;
        asked.set(svc + key, ask);
        const said = answer(key, ask, now, calls, svc, item);
        if (said !== "ok") { results.push({ key, outcome: said }); continue; }
        const n = entryOf(key);
        results.push({ key, outcome: list.has(n) ? "exists" : "created", anilistId: n, entryId: n, simkl: String(n) });
        list.add(n);
      }
      for (const { key } of action.remove) {
        const n = entryOf(key);
        results.push({ key, outcome: "deleted" });
        deletes.push([n, now - changedAt, svc]);
        list.delete(n);
      }
      return { results, account: "acc" };
    },
    getManualWatchedState: (id) => (queue.has(id) ? "planned" : marks.get(id) ?? null),
    getPlannedQueue: () => [...queue],
    onManualWatchedChange: (f) => { queueChanged = f; return () => {}; },
    onWatchedSync: (f) => { queueDiff = f; return () => {}; },
    getScrobbleConnections: () => conn,
    safeSetItem: (k, v) => { store.set(k, v); return true; },
    useSyncExternalStore: (_subscribe, read) => read(),
    peekCachedDetailById: (id) => (id === second && now >= cachedFrom ? { name: "Show" } : null),
    titleMatchHints: () => (hints ? { title: "Show", year: 2020, episodes: null } : null),
    simklItemFor: itemFor,
    getMetaDetailFallback: async () => null,
  });
  const code = `${built.outputFiles[0].text}\n// run ${++runs}`;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  mod.startListSync({ getManualScope: () => "user-x", getLibrary: () => library, getAddons: () => addons });
  const runTo = async (end) => {
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].f();
      // A pass awaits once per batch: let it run dry before the next timer.
      for (let seen = -1; seen !== calls;) {
        seen = calls;
        for (let i = 0; i < 20; i += 1) await settle();
      }
    }
    now = Math.max(now, end);
  };
  const change = (f) => { f(); queueChanged(); };
  await runTo(t0 + MIN);
  assert.ok((!onAnilist || lists.anilist.has(1)) && (!onSimkl || lists.simkl.has(1)), "the first id made the entry");
  change(() => { for (let i = 0; i < backlog; i += 1) queue.add(`kitsu:${100 + i}`); });
  await runTo(t0 + MIN + lead);
  if (gap !== null && gap <= 0) {
    change(() => queue.add(second));
    await runTo(now - gap);
  }
  changedAt = now;
  cachedFrom = changedAt + cached;
  change(() => {
    queue.delete("kitsu:1");
    for (let i = 0; i < fresh; i += 1) queue.add(`kitsu:${10_000 + i}`);
    if (other) queue.add(other);
  });
  if (gap > 0) {
    await runTo(changedAt + gap);
    change(() => queue.add(second));
  }
  await runTo(changedAt + 4 * MIN);
  const waiting = { anilist: mod.useListSyncStatus("anilist").waiting, simkl: mod.useListSyncStatus("simkl").waiting };
  if (leaves) {
    await runTo(changedAt + 5 * MIN);
    change(() => {
      if (leaves === "started") library.push({ id: second, state: { timeOffset: 5 } });
      else marks.set(second, leaves);
      queue.delete(second);
      queueDiff([{ id: second, oldState: "planned", newState: marks.get(second) ?? null }]);
    });
  }
  await runTo(changedAt + 3 * HOUR);
  const swap = deletes;
  deletes = [];
  changedAt = now;
  change(() => queue.delete(second));
  await runTo(changedAt + HOUR);
  Date.now = realNow;
  return { swap, after: deletes, waiting };
}

/** A Queue, a library, addons and the two services, driven step by step.
 *  Each Queue id is the entry `entry[id]` (else the number in the id); `listed`
 *  entries are the user's own from the start. `answer(key, ask, svc, item)` is
 *  "ok" or the outcome the `ask`th question about `key` gets instead. An item
 *  with `ask` only names its entry ("exists" / "absent"), as in Rust.
 *  `load(id, type)` is what an addon answers: `{ ms, found }`; a detail is
 *  cached once found. `addons`: the list App has, read live. `cost`: ms a call
 *  takes, or a function of the service. `down(svc, call, action)`: whether that
 *  call (counted over both services) fails as a whole: true, the error code, or
 *  (Simkl's daily limit) the time until which it refuses every row. A miss is
 *  kept for 90 s, as metaCache keeps it. Set `w.during(svc, action)` to change
 *  something while a call is in flight (the module has built it by then); when
 *  it returns "quit" that call never returns (`w.restart()` is next). */
async function world({ service, entry = {}, listed = [], answer = () => "ok", load = () => ({ ms: 0, found: false }), addons = ["addon"], cost = 0, down = () => false, record = null }) {
  const costOf = typeof cost === "function" ? cost : () => cost;
  const t0 = Date.UTC(2026, 11, 12);
  let now = t0;
  Date.now = () => now;
  let seq = 0;
  const timers = new Map();
  const store = new Map();
  const listeners = new Set();
  const misses = new Map();
  if (record) store.set("aura:list-sync:v1:x", JSON.stringify(record));
  globalThis.window = {
    setTimeout: (f, d = 0) => { timers.set(++seq, { f, at: now + Math.max(0, d) }); return seq; },
    clearTimeout: (id) => timers.delete(id),
    addEventListener: (type, f) => { if (type === "offline") listeners.add(f); },
    removeEventListener: (type, f) => { if (type === "offline") listeners.delete(f); },
    dispatchEvent() {},
  };
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k),
    key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; },
  };
  const svcs = service === "both" ? ["anilist", "simkl"] : [service];
  const conn = {
    scope: "x", anilist: svcs.includes("anilist"), anilistQueueSync: svcs.includes("anilist"),
    simkl: svcs.includes("simkl"), simklQueueSync: svcs.includes("simkl"),
  };
  const entryOf = (key) => entry[key] ?? Number(/\d+/.exec(key)[0]);
  const queue = new Set();
  const marks = new Map();
  const library = new Map();
  const cache = new Map();
  const asked = new Map();
  let queueChanged = () => {};
  let queueDiff = () => {};
  let connChanged = () => {};
  let loading = 0;
  let calls = 0;
  const w = {
    t0, lists: { anilist: new Set(listed), simkl: new Set(listed) }, conn, queue, marks, library, cache, addons, timers,
    /** planSync calls / [entry, ms since t0, svc] / [key, svc] / { id, type, at } / passes. */
    calls: 0,
    deletes: [], creates: [], asks: [], fetches: [], passes: 0, maxLoading: 0,
    now: () => now - t0, during: () => {},
    /** How long the "offline" event comes after the state. */
    offlineLag: 0,
  };
  let online = true;
  Object.defineProperty(w, "online", { get: () => online, set: (on) => {
    online = on;
    const tell = () => { for (const f of listeners) f(); };
    if (!on && w.offlineLag) timers.set(++seq, { f: tell, at: now + w.offlineLag, net: true });
    else if (!on) tell();
  } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { get onLine() { return w.online; } } });
  const cached = (id) => cache.get(id) ?? null;
  const put = (id, type) => cache.set(id, { id, media_type: type, name: id });
  w.cacheDetail = put;
  Object.assign(globalThis.__stubs, {
    invoke: async (cmd, { action }) => {
      assert.equal(action.kind, "planSync");
      calls += 1;
      w.calls = calls;
      const svc = cmd === "anilist_list" ? "anilist" : "simkl";
      if (w.during(svc, action) === "quit") return new Promise(() => {});
      now += costOf(svc);
      const no = down(svc, calls, action);
      if (typeof no === "number") {
        const keys = [...action.add, ...action.remove].map((r) => r.key);
        return { results: keys.map((key) => ({ key, outcome: "failed" })), account: "acc", quota: true, quotaUntil: t0 + no };
      }
      if (no) throw new Error(no === true ? "failed" : no);
      assert.ok(action.add.length <= 50 && action.remove.length <= 50, "a call Rust takes");
      assert.ok(action.add.length === 0 || action.remove.length === 0, "adds and removals never share a call");
      const list = w.lists[svc];
      const results = [];
      for (const item of action.add) {
        const { key } = item;
        if (item.ask) w.asks.push([key, svc]);
        const nth = (asked.get(svc + key) ?? 0) + 1;
        asked.set(svc + key, nth);
        const said = answer(key, nth, svc, item);
        if (said !== "ok") { results.push({ key, outcome: said }); continue; }
        const n = entryOf(key);
        const ids = { anilistId: n, entryId: n, simkl: String(n) };
        if (list.has(n)) { results.push({ key, outcome: "exists", ...ids }); continue; }
        if (item.ask) { results.push({ key, outcome: "absent", anilistId: n, simkl: String(n) }); continue; }
        list.add(n);
        w.creates.push([key, svc]);
        results.push({ key, outcome: "created", ...ids });
      }
      for (const r of action.remove) {
        const n = svc === "anilist" ? r.anilistId : Number(r.simkl);
        list.delete(n);
        w.deletes.push([n, now - t0, svc]);
        results.push({ key: r.key, outcome: "deleted" });
      }
      return { results, account: "acc" };
    },
    getManualWatchedState: (id) => (queue.has(id) ? "planned" : marks.get(id) ?? null),
    // A pass reads it once itself; what it calls may read it again.
    getPlannedQueue: () => { if (/\brunPass\b/.test(new Error().stack.split("\n")[2])) w.passes += 1; return [...queue]; },
    onManualWatchedChange: (f) => { queueChanged = f; return () => { queueChanged = () => {}; }; },
    onWatchedSync: (f) => { queueDiff = f; return () => { queueDiff = () => {}; }; },
    getScrobbleConnections: () => conn,
    subscribeScrobbleConnections: (f) => { connChanged = f; return () => { connChanged = () => {}; }; },
    safeSetItem: (k, v) => { store.set(k, v); return true; },
    useSyncExternalStore: (_subscribe, read) => read(),
    peekCachedDetailById: cached,
    titleMatchHints: (d) => ({ title: d.name, year: 2020, episodes: 12 }),
    simklItemFor: itemFor,
    getMetaDetailFallback: async (list, type, id, opts) => {
      // Noted, not thrown: the module takes a load that throws for a miss.
      if (list !== w.addons || list.length === 0 || !w.online || opts?.keepThin !== true) broken.push(`a fetch that should not be: ${type} ${id}`);
      const key = `${type} ${id}`;
      if (now - (misses.get(key) ?? -Infinity) < Math.min(90_000, opts?.maxAgeMs ?? Infinity)) return null;
      w.fetches.push({ id, type, at: now - t0 });
      loading += 1;
      w.maxLoading = Math.max(w.maxLoading, loading);
      const { ms, found } = load(id, type, w);
      if (ms === Infinity) await new Promise(() => {});
      if (ms > 0) await new Promise((r) => { timers.set(++seq, { f: r, at: now + ms, net: true }); });
      loading -= 1;
      if (found) put(id, type); else misses.set(key, now);
      return found ? cached(id) : null;
    },
  });
  let mod;
  let stop = () => {};
  const boot = async () => {
    const code = `${built.outputFiles[0].text}\n// run ${++runs}`;
    mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    stop = mod.startListSync({
      getManualScope: () => `user-${conn.scope}`, getLibrary: () => [...library.values()], getAddons: () => w.addons,
    });
  };
  await boot();
  w.runTo = async (at) => {
    const end = t0 + at;
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].f();
      for (let seen = -1; seen !== calls + w.fetches.length;) {
        seen = calls + w.fetches.length;
        for (let i = 0; i < 20; i += 1) await settle();
      }
    }
    now = Math.max(now, end);
  };
  const set = (id, state, gone) => {
    const old = queue.has(id) ? "planned" : marks.get(id) ?? null;
    queue.delete(id);
    marks.delete(id);
    if (state === "planned") queue.add(id);
    else if (state) marks.set(id, state);
    if (gone) library.delete(id);
    queueChanged();
    queueDiff([{ id, oldState: old, newState: state }]);
  };
  w.add = (...ids) => { for (const id of ids) set(id, "planned"); };
  w.remove = (...ids) => { for (const id of ids) set(id, null); };
  /** A cloud pull reloads the store: the Queue mark is gone with no per-id
   *  diff (or replaced by another device's `mark`). */
  w.pulled = (id, mark) => { queue.delete(id); if (mark) marks.set(id, mark); queueChanged(); };
  /** One that brings a mark back (its merge is a union). */
  w.pulledIn = (id) => { queue.add(id); queueChanged(); };
  /** The bulk auto-remove: the rows go now, their Queue marks a little later. */
  w.sweep = (...ids) => { mod.graduateListSync(ids.map((id) => library.get(id))); for (const id of ids) library.delete(id); };
  w.progress = (id) => library.set(id, { id, media_type: "series", state: { timeOffset: 5 } });
  /** Started: progress, then App takes it off the Queue. Or marked by hand. */
  w.leave = (id, how) => { if (how === "started") { w.progress(id); set(id, null); } else set(id, how); };
  w.waiting = (svc) => mod.useListSyncStatus(svc).waiting;
  w.reset = () => mod.resetListSyncRecords();
  w.connChanged = () => connChanged();
  w.stop = () => {
    stop();
    assert.deepEqual([...timers.values()].filter((t) => !t.net), [], "a stop leaves no timer behind");
    assert.equal(listeners.size, 0, "a stop leaves no listener behind");
  };
  w.restart = async () => { w.stop(); timers.clear(); cache.clear(); misses.clear(); loading = 0; await boot(); };
  w.record = () => JSON.parse(store.get("aura:list-sync:v1:x") ?? "null");
  return w;
}

/** Rust's AniList title lookups: 6 per call, the rest of it deferred. */
function sixPerCall() {
  let call = 0;
  let spent = 0;
  return (key, _ask, _now, c) => {
    if (key === "kitsu:1") return "ok";
    if (c !== call) { call = c; spent = 0; }
    spent += 1;
    return spent <= 6 ? "ok" : "deferred";
  };
}

/** Rust's Simkl lookups: 20 per 10 min, the rest "failed". */
function twentyPerBurst() {
  let at = -Infinity;
  let spent = 0;
  return (_key, _ask, now) => {
    if (now - at >= 10 * MIN) { at = now; spent = 0; }
    spent += 1;
    return spent <= 20 ? "ok" : "failed";
  };
}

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
{
  const drop = ["kitsu:1", "kitsu:200", "kitsu:2000", "kitsu:3400"];
  const r = await largeQueue({ size: 3500, drop });
  assert.deepEqual(r.changes, Array(3).fill({ calls: 1, adds: 1 }), "one added title is one call, whatever the Queue holds");
  assert.deepEqual(r.removals, drop.map((id) => [id]), "a removal deletes its own entry, once");
  assert.equal(r.listed, 3500 + 3 - drop.length);
  passed += 1;
}
// One show under two ids: the entry stays for the id still queued, which then
// owns it (its own removal deletes it, once).
const only = (key, n, said) => (k, ask) => (k === key && ask <= n ? said : "ok");
/** AniList finds the second id by its title only: no hints, no match. */
const byTitle = (k, _ask, _now, _call, svc, item) => (svc === "anilist" && !/:1$/.test(k) && !item.title ? "unmatched" : "ok");
for (const [what, run] of [
  ["AniList: deferred twice (the pacer was busy)", { service: "anilist", gap: 0, answer: only("kitsu:2", 2, "deferred") }],
  ["AniList: failed once", { service: "anilist", gap: 62_000, answer: only("kitsu:2", 1, "failed") }],
  ["AniList: behind 120 titles that need a lookup", { service: "anilist", backlog: 120, gap: 0, answer: sixPerCall() }],
  ["AniList: waiting out its second failure", { service: "anilist", gap: -12 * MIN, answer: only("kitsu:2", 2, "failed") }],
  ["Simkl: waiting out its second failure", { service: "simkl", gap: -12 * MIN, answer: only("kitsu:2", 2, "failed") }],
  ["Simkl: failed once", { service: "simkl", gap: 62_000, answer: only("kitsu:2", 1, "failed") }],
  ["Simkl: behind 150 titles that need a lookup", { service: "simkl", backlog: 150, gap: 0, answer: twentyPerBurst() }],
  ["AniList: queued with it, metadata cached 5 min later", { service: "anilist", gap: 0, cached: 5 * MIN, answer: byTitle }],
  ["AniList: first asked as the removal comes due, metadata cached 5 min later", { service: "anilist", gap: 62_000, cached: 5 * MIN, answer: byTitle }],
  ["AniList: asked without hints 12 min before, metadata cached 5 min later", { service: "anilist", gap: -12 * MIN, cached: 5 * MIN, answer: byTitle }],
  ["Simkl: a tmdb id, metadata cached 5 min later", { service: "simkl", second: "tmdb:2", gap: 0, cached: 5 * MIN, answer: byTitle }],
  ["Simkl: a tmdb id queued 12 min before, metadata cached 5 min later", { service: "simkl", second: "tmdb:2", gap: -12 * MIN, cached: 5 * MIN, answer: byTitle }],
  ["Both on: a tmdb id, metadata cached 5 min later", { service: "both", second: "tmdb:2", gap: 0, cached: 5 * MIN, answer: byTitle }],
  ["Both on: deferred twice on AniList", { service: "both", gap: 0, answer: (k, ask, _now, _call, svc) => (svc === "anilist" && k === "kitsu:2" && ask <= 2 ? "deferred" : "ok") }],
  ["Both on: waiting out its second failure on Simkl", { service: "both", gap: -12 * MIN, answer: (k, ask, _now, _call, svc) => (svc === "simkl" && k === "kitsu:2" && ask <= 2 ? "failed" : "ok") }],
]) {
  const r = await twoIds(run);
  assert.deepEqual(r.swap, [], `${what}: the entry the second id still queues was deleted`);
  const owners = run.service === "both" ? ["anilist", "simkl"] : [run.service];
  assert.deepEqual(r.after.map(([n, , svc]) => [svc, n]).sort(), owners.map((svc) => [svc, 1]), `${what}: the second id owns the entry now`);
  passed += 1;
}
// The second id has its answer, an unrelated title has none: the entry goes to
// the second id when the removal is due, so starting or marking it 5 min after
// the swap deletes nothing. The removal is no longer waiting by then, only what
// the other title counts.
const uncached = { gap: 0, cached: -Infinity, answer: byTitle };
for (const [what, waiting, run] of [
  ["AniList: started", [0], { ...uncached, service: "anilist", other: "kitsu:500", leaves: "started" }],
  ["AniList: marked watched", [0], { ...uncached, service: "anilist", other: "kitsu:500", leaves: "watched" }],
  ["AniList: started, the other title always deferred", [1], { service: "anilist", gap: 0, other: "kitsu:500", leaves: "started", answer: (k) => (k === "kitsu:500" ? "deferred" : "ok") }],
  ["Simkl: started", [1], { ...uncached, service: "simkl", other: "tmdb:500", leaves: "started" }],
  ["Simkl: marked watched", [1], { ...uncached, service: "simkl", other: "tmdb:500", leaves: "watched" }],
  ["Both on: started", [0, 1], { ...uncached, service: "both", other: "tmdb:500", leaves: "started" }],
]) {
  const r = await twoIds(run);
  assert.deepEqual([...r.swap, ...r.after], [], `${what} 5 min after the swap: its entry was deleted`);
  const svcs = run.service === "both" ? ["anilist", "simkl"] : [run.service];
  assert.deepEqual(svcs.map((svc) => r.waiting[svc]), waiting, `${what}: the waiting count`);
  passed += 1;
}
// A title that is never answered holds an unrelated removal for minutes only,
// on the module's own timers.
for (const [what, limit, run] of [
  ["AniList: one title always deferred", 11 * MIN, { service: "anilist", backlog: 1, answer: (k) => (k === "kitsu:1" ? "ok" : "deferred") }],
  ["AniList: every add fails (yuna.moe down), 1200 queued", 21 * MIN, { service: "anilist", backlog: 1200, answer: (k) => (k === "kitsu:1" ? "ok" : "failed") }],
  ["Simkl: one title always fails", 21 * MIN, { service: "simkl", backlog: 1, answer: (k) => (k === "kitsu:1" ? "ok" : "failed") }],
]) {
  const r = await twoIds(run);
  assert.deepEqual(r.swap.map(([n]) => n), [1], `${what}: the removal never went out`);
  assert.ok(r.swap[0][1] <= limit, `${what}: the removal waited ${(r.swap[0][1] / MIN).toFixed(1)} min`);
  passed += 1;
}
// Metadata that never comes: with addons to ask, the removal goes out about a
// minute after the title left (their answer is in by then). With none to ask
// (the addon list is not loaded yet) it waits out its hold and no longer;
// while it waits it counts once (and on Simkl so does the title itself).
for (const [service, second, waiting] of [["anilist", "kitsu:2", 1], ["simkl", "tmdb:2", 2]]) {
  for (const gap of [0, -12 * MIN]) {
    for (const [addons, from, to, left] of [[["addon"], MIN, 1.5 * MIN, waiting - 1], [[], 10 * MIN, 11 * MIN, waiting]]) {
      const r = await twoIds({ service, second, gap, addons, answer: byTitle });
      const what = `${service}: metadata never cached, queued ${gap / -MIN} min before, ${addons.length} addons`;
      assert.deepEqual(r.swap.map(([n]) => n), [1], `${what}: the removal goes out once`);
      const wait = r.swap[0][1];
      assert.ok(wait >= from && wait <= to, `${what}: the removal waited ${(wait / MIN).toFixed(1)} min`);
      assert.equal(r.waiting[service], left, `${what}: the waiting count`);
      passed += 1;
    }
  }
}
// A title asked with its metadata cached has its answer, hints or none (not an
// anime, no year): a miss then holds nothing, from an earlier pass (gap 0) or
// the removal's own.
for (const [hints, gap] of [[true, 0], [true, 62_000], [false, 0], [false, 62_000]]) {
  const r = await twoIds({ service: "anilist", gap, cached: -Infinity, hints, answer: (k) => (k === "kitsu:2" ? "unmatched" : "ok") });
  const what = `a real miss (hints: ${hints}, gap ${gap})`;
  assert.deepEqual(r.swap.map(([n]) => n), [1], `${what}: the removal goes out once`);
  assert.ok(r.swap[0][1] <= 2 * MIN, `${what}: the removal waited ${(r.swap[0][1] / MIN).toFixed(1)} min`);
  passed += 1;
}
// Both services on: the one with nothing to wait for deletes its entry at
// once, and the other's removal keeps its own clock and wake-up. 12 h in, the
// failing title's next retry is hours away, so nothing else wakes a pass.
for (const [what, slow, said] of [
  ["Both on: one title always fails on AniList", "anilist", "failed"],
  ["Both on: one title always deferred on AniList", "anilist", "deferred"],
  ["Both on: one title always fails on Simkl", "simkl", "failed"],
]) {
  const answer = (k, _ask, _now, _call, svc) => (svc === slow && k !== "kitsu:1" ? said : "ok");
  const r = await twoIds({ service: "both", backlog: 1, lead: 12 * HOUR, answer });
  assert.deepEqual(r.swap.map(([n, , svc]) => [svc, n]).sort(), [["anilist", 1], ["simkl", 1]], `${what}: each service deletes its entry once`);
  for (const [, wait, svc] of r.swap) {
    assert.ok(wait <= (svc === slow ? 11 : 2) * MIN, `${what}: the ${svc} removal waited ${(wait / MIN).toFixed(1)} min`);
  }
  passed += 1;
}
// A removal that comes due while its own pass still sends a long list of adds
// (48 and 24 calls here, longer than the hold itself) is not forgotten.
for (const [service, cost] of [["anilist", 15_000], ["simkl", 30_000], ["both", 12_000]]) {
  const r = await twoIds({ service, fresh: 1200, cost, answer: () => "ok" });
  const owners = service === "both" ? ["anilist", "simkl"] : [service];
  assert.deepEqual(r.swap.map(([n, , svc]) => [svc, n]).sort(), owners.map((svc) => [svc, 1]), `${service}, a pass of 12 min: the removal never went out`);
  for (const [, wait] of r.swap) assert.ok(wait <= 20 * MIN, `${service}, a pass of 12 min: the removal waited ${(wait / MIN).toFixed(1)} min`);
  passed += 1;
}
// One entry, two Queue ids: kitsu:1 made entry 1 and leaves the Queue at 5 min,
// `two` is the same entry. Once `two` is started or marked the entry is the
// user's, whichever comes first and whether or not `two` had an answer.
const svcIds = { anilist: "kitsu:2", simkl: "tmdb:2" };
/** Every check of a world that ran to the end: entry 1 kept, or deleted once. */
function kept(w, what) {
  assert.deepEqual(w.deletes, [], `${what}: the entry of a title being watched was deleted`);
  for (const svc of Object.keys(svcIds)) if (w.conn[svc]) assert.ok(w.lists[svc].has(1), `${what}: entry 1 is still listed`);
}
function deletedOnce(w, what, from, limit) {
  const svcs = Object.keys(svcIds).filter((s) => w.conn[s]);
  assert.deepEqual(w.deletes.map(([n, , svc]) => [svc, n]).sort(), svcs.map((s) => [s, 1]), `${what}: entry 1 is deleted once`);
  for (const [, at] of w.deletes) assert.ok(at - from <= limit, `${what}: the removal waited ${((at - from) / MIN).toFixed(1)} min`);
}
for (const service of ["anilist", "simkl", "both"]) {
  for (const how of ["started", "watched", "in-progress"]) {
    const two = "kitsu:2";
    const base = async (more = {}) => {
      const w = await world({ service, entry: { [two]: 1 }, ...more });
      w.add("kitsu:1");
      await w.runTo(MIN);
      w.add(two);
      await w.runTo(2 * MIN);
      assert.deepEqual(w.asks, []);
      return w;
    };
    const what = `${service}, the answered second id ${how}`;
    let w = await base();
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(5 * MIN + 30_000);
    w.leave(two, how);
    await w.runTo(3 * HOUR);
    kept(w, `${what} in the minute after`);

    w = await base();
    w.leave(two, how);
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(3 * HOUR);
    kept(w, `${what} before`);

    w = await base();
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    w.leave(two, how);
    await w.runTo(3 * HOUR);
    kept(w, `${what} at the same time`);

    // Left the Queue unstarted with it, started a moment later (no diff then).
    w = await base();
    await w.runTo(5 * MIN);
    w.remove("kitsu:1", two);
    await w.runTo(5 * MIN + 20_000);
    if (how === "started") w.progress(two); else w.marks.set(two, how);
    await w.runTo(3 * HOUR);
    kept(w, `${what} after it left the Queue`);

    // Left the Queue unstarted long before, started later (no diff then).
    w = await base();
    w.remove(two);
    await w.runTo(10 * MIN);
    if (how === "started") w.progress(two); else w.marks.set(two, how);
    await w.runTo(20 * MIN);
    w.remove("kitsu:1");
    await w.runTo(3 * HOUR);
    kept(w, `${what} long after it left the Queue`);

    // The entry was handed over, and the first id is the one that starts.
    w = await base();
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(10 * MIN);
    if (how === "started") w.progress("kitsu:1"); else w.marks.set("kitsu:1", how);
    w.remove(two);
    await w.runTo(3 * HOUR);
    kept(w, `${service}: the entry handed over, then its first id ${how}`);

    // Started while the pass that sends the removal still sends 600 adds, its
    // library row gone again before the removal is built.
    w = await base({ cost: 5_000 });
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(6 * MIN + 2_000);
    w.add(...Array.from({ length: 600 }, (_, i) => `kitsu:${1000 + i}`));
    const { invoke } = globalThis.__stubs;
    let n = 0;
    globalThis.__stubs.invoke = async (cmd, a) => {
      n += 1;
      if (n === 5) { w.leave(two, how); w.library.delete(two); }
      return invoke(cmd, a);
    };
    await w.runTo(3 * HOUR);
    assert.ok(n > 5, "a pass of many calls");
    kept(w, `${what} during a long pass`);
    passed += 7;
  }
  // Still queued and started (a series that stays in the Queue): the entry is
  // the user's already, also once that id leaves too.
  {
    const w = await world({ service, entry: { "kitsu:2": 1 } });
    w.add("kitsu:1");
    await w.runTo(MIN);
    w.add("kitsu:2");
    await w.runTo(4 * MIN);
    w.progress("kitsu:2");
    w.remove("kitsu:1");
    await w.runTo(20 * MIN);
    w.library.clear();
    w.remove("kitsu:2");
    await w.runTo(3 * HOUR);
    kept(w, `${service}: the second id started and still queued`);
    passed += 1;
  }
  // Control: a second id merely taken out of the Queue protects nothing.
  for (const gap of [-2 * MIN, 0, 30_000]) {
    const w = await world({ service, entry: { "kitsu:2": 1 } });
    w.add("kitsu:1");
    await w.runTo(MIN);
    w.add("kitsu:2");
    await w.runTo(5 * MIN + Math.min(gap, 0));
    if (gap < 0) { w.remove("kitsu:2"); await w.runTo(5 * MIN); }
    w.remove("kitsu:1");
    await w.runTo(5 * MIN + Math.max(gap, 0));
    if (gap >= 0) w.remove("kitsu:2");
    await w.runTo(3 * HOUR);
    deletedOnce(w, `${service}: both ids taken out unstarted (gap ${gap / 1000} s)`, 5 * MIN, 3 * MIN);
    passed += 1;
  }
}
// The order the records are visited in does not matter.
for (const order of [["kitsu:1", "kitsu:2"], ["kitsu:2", "kitsu:1"]]) {
  for (const service of ["anilist", "simkl"]) {
    const t = Date.UTC(2026, 11, 11);
    const recs = { "kitsu:1": { t, created: true, aid: 1, eid: 1, s: "1" }, "kitsu:2": { t, aid: 1, s: "1" } };
    const own = Object.fromEntries(order.map((id) => [id, recs[id]]));
    const w = await world({ service, entry: { "kitsu:2": 1 }, listed: [1], record: { anilist: {}, simkl: {}, gone: {}, missRev: 2, sa: "acc", aa: "acc", [service]: own } });
    w.progress("kitsu:2");
    await w.runTo(3 * HOUR);
    kept(w, `${service}: ${order.join(" before ")}`);
    passed += 1;
  }
}
// The second id had NO answer when it was started or marked: the service is
// asked which entry it is before the removal goes out, and nothing is created.
// `other` runs the same with an unrelated title: its removal still goes out.
const tries = (n, said) => (k, nth) => (k !== "kitsu:1" && nth <= n ? said : "ok");
/** A title AniList finds only by its details (hints), and nothing else. */
const needsHints = (k, _nth, svc, item) => (svc === "anilist" && !/:1$/.test(k) && !item.title ? "unmatched" : "ok");
/** Titles whose details nothing loaded: AniList needs them for its hints,
 *  Simkl for the type. */
const bareIds = (service, n, from = 100) => Array.from({ length: n }, (_, i) => `${service === "simkl" ? "tmdb:" : "kitsu:"}${from + i}`);
const byDetails = (k, _nth, svc, item) => (svc === "anilist" && /:\d{3,}$/.test(k) && !item.title ? "unmatched" : "ok");
for (const service of ["anilist", "simkl", "both"]) {
  for (const how of ["started", "watched"]) {
    for (const [name, more, steps] of [
      ["its add failed", { answer: tries(1, "failed") }, async (w, id) => { w.add(id); await w.runTo(3 * MIN); w.leave(id, how); }],
      ["its add was deferred", { answer: tries(2, "deferred") }, async (w, id) => { w.add(id); await w.runTo(3 * MIN); w.leave(id, how); }],
      ["queued and gone before any pass", {}, async (w, id) => { w.add(id); w.leave(id, how); }],
      ["queued and gone before any pass, its library row too", {}, async (w, id) => { w.add(id); w.leave(id, how); w.library.delete(id); }],
      ["found by its details only, cached", { answer: needsHints, load: () => ({ ms: 500, found: true }) }, async (w, id) => { w.add(id); await w.runTo(3 * MIN); w.cacheDetail(id, "series"); w.leave(id, how); }],
      ["found by its details only, loaded for it", { answer: needsHints, load: () => ({ ms: 500, found: true }) }, async (w, id) => { w.add(id); await w.runTo(3 * MIN); w.leave(id, how); }],
      ...(how === "started" ? [
        ["still queued, started before any pass", {}, async (w, id) => { w.add(id); w.progress(id); }],
        ["still queued, its add failed", { answer: tries(1, "failed") }, async (w, id) => { w.add(id); await w.runTo(3 * MIN); w.progress(id); }],
      ] : []),
    ]) {
      for (const restart of [false, true]) {
        for (const [kind, num] of [["same", 1], ["listed", 7], ["other", 8]]) {
          const id = service !== "simkl" ? "kitsu:2" : name.includes("details only") ? "tmdb:2" : "tt2";
          const w = await world({ service, entry: { [id]: num }, listed: [7], ...more });
          const what = `${service}: ${name}, ${how}${restart ? ", a restart between" : ""} (${kind})`;
          w.add("kitsu:1");
          await w.runTo(2 * MIN);
          await steps(w, id);
          const made = w.creates.length;
          await w.runTo(4 * MIN);
          // Its details are gone with the old run; they load again.
          if (restart) await w.restart();
          await w.runTo(5 * MIN);
          w.remove("kitsu:1");
          await w.runTo(3 * HOUR);
          if (kind === "same") kept(w, what);
          else deletedOnce(w, what, 5 * MIN, 12 * MIN);
          assert.deepEqual(w.creates.slice(made), [], `${what}: an entry was created for a started title`);
          assert.ok(w.asks.length > 0 && w.asks.every(([k]) => k === id), `${what}: it was asked about`);
          assert.ok(w.asks.length <= 4, `${what}: asked ${w.asks.length} times`);
          passed += 1;
        }
      }
    }
  }
}
// It left with no per-id diff (a cloud pull), its progress seen then or a
// little later; or its started row went in a bulk removal before its mark did.
for (const service of ["anilist", "simkl", "both"]) {
  const two = service === "simkl" ? "tmdb:2" : "kitsu:2";
  // Deferred, or (on Simkl) a tmdb id nothing names the type of: no hold.
  const open = (k, nth, svc) => (svc === "anilist" && k === two && nth === 1 ? "deferred" : "ok");
  for (const [name, num, steps, answer = open] of [
    ["pulled, started on another device", 1, async (w) => { w.progress(two); w.pulled(two); }],
    ["pulled, its progress 20 s later", 1, async (w) => { w.remove("kitsu:1"); w.pulled(two); await w.runTo(5 * MIN + 20_000); w.progress(two); }],
    ["pulled while the service is held, its progress 20 s later", 1, async (w) => { w.remove("kitsu:1"); w.pulled(two); await w.runTo(5 * MIN + 20_000); w.progress(two); }, tries(1, "failed")],
    ["swept", 1, async (w) => { w.progress(two); w.sweep(two); await w.runTo(5 * MIN + 2_000); w.remove(two); }],
    ["pulled and never started", 1, async (w) => { w.pulled(two); }],
    ["an unrelated one pulled, started on another device", 8, async (w) => { w.progress(two); w.pulled(two); }],
  ]) {
    const w = await world({ service, entry: { [two]: num }, answer, load: () => ({ ms: 300, found: true }) });
    w.add("kitsu:1");
    await w.runTo(4 * MIN + 50_000);
    w.add(two);
    await w.runTo(5 * MIN);
    await steps(w);
    await w.runTo(6 * MIN);
    if (w.queue.has("kitsu:1")) w.remove("kitsu:1");
    await w.runTo(3 * HOUR);
    if (num === 1 && !/never/.test(name)) kept(w, `${service}, no answer: ${name}`);
    else deletedOnce(w, `${service}, no answer: ${name}`, 5 * MIN, 14 * MIN);
    passed += 1;
  }
}
// Started in the minute after, with no answer yet; and one that never gets an
// answer holds the removal for the bounded wait only.
for (const service of ["anilist", "simkl"]) {
  let w = await world({ service, entry: { "kitsu:2": 1 }, answer: tries(1, "failed") });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  w.add("kitsu:2");
  await w.runTo(5 * MIN + 30_000);
  w.leave("kitsu:2", "started");
  await w.runTo(3 * HOUR);
  kept(w, `${service}: queued at the swap, failed, started 30 s later`);
  for (const said of service === "anilist" ? ["failed", "deferred"] : ["failed"]) {
    w = await world({ service, answer: (k) => (k === "kitsu:1" ? "ok" : said) });
    w.add("kitsu:1");
    await w.runTo(MIN);
    w.add("kitsu:500");
    w.leave("kitsu:500", "started");
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(9 * MIN);
    assert.deepEqual([w.deletes, w.waiting(service)], [[], 1], `${service}, ${said}: only the removal counts as waiting`);
    await w.runTo(3 * HOUR);
    deletedOnce(w, `${service}: a started title always ${said}`, 5 * MIN, 12 * MIN);
    assert.ok(w.asks.length <= 5 && w.passes <= 14, `${service}: always ${said}, ${w.asks.length} asks in ${w.passes} passes`);
    passed += 1;
  }
  // Its ask fails once: asked again soon, not at the end of the bounded wait.
  // So does one whose add had failed twice before (20 min of backoff).
  w = await world({ service, answer: tries(1, "failed") });
  w.add("kitsu:1");
  await w.runTo(MIN);
  w.add("kitsu:500");
  w.leave("kitsu:500", "watched");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  deletedOnce(w, `${service}: its ask failed once`, 5 * MIN, 2.5 * MIN);
  w = await world({ service, answer: tries(2, "failed") });
  w.add("kitsu:1");
  await w.runTo(MIN);
  w.add("kitsu:500");
  await w.runTo(23 * MIN);
  w.leave("kitsu:500", "watched");
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  deletedOnce(w, `${service}: its add had failed twice`, 23 * MIN, 1.5 * MIN);
  // It owes its answer for 5 min while other titles' details load: the wait
  // for details is not the wait for it.
  w = await world({ service, entry: { "kitsu:2": 1 }, load: () => ({ ms: 300, found: false }), answer: (k, nth, svc, item) => (k === "kitsu:2" && nth <= 2 ? "failed" : byDetails(k, nth, svc, item)) });
  w.add("kitsu:1", ...bareIds(service, 5));
  await w.runTo(MIN);
  w.add("kitsu:2");
  w.leave("kitsu:2", "watched");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  assert.ok(w.fetches.length > 0);
  kept(w, `${service}: its ask failed twice while details load`);
  // The lookups left go to the ask, not to the 150 titles queued after it.
  {
    const spend = twentyPerBurst();
    const listed = new Set();
    w = await world({
      service, entry: { "kitsu:2": 1 },
      answer: (k) => {
        if (k === "kitsu:1" || listed.has(k)) return "ok";
        const said = spend(k, 0, Date.now());
        if (said === "ok") listed.add(k);
        return said;
      },
    });
    w.add("kitsu:1");
    await w.runTo(MIN);
    w.add(...Array.from({ length: 150 }, (_, i) => `kitsu:${1000 + i}`));
    await w.runTo(2 * MIN);
    w.add("kitsu:2");
    w.leave("kitsu:2", "started");
    w.remove("kitsu:1");
    await w.runTo(3 * HOUR);
    kept(w, `${service}: asked before a long list of adds that need lookups`);
  }
  passed += 4;
  // Details it needs and nothing has: it cannot be told, so an unrelated
  // removal goes out as if it were not there.
  const bare = svcIds[service];
  w = await world({ service, entry: { [bare]: 8 }, answer: needsHints, load: () => ({ ms: 500, found: false }) });
  w.add("kitsu:1");
  await w.runTo(MIN);
  w.add(bare);
  w.leave(bare, "watched");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(3 * HOUR);
  deletedOnce(w, `${service}: a started title with no details anywhere`, 5 * MIN, 1.5 * MIN);
  assert.deepEqual([w.fetches.length, w.asks.length], [3, service === "simkl" ? 0 : 1]);
  // Nothing is asked while no removal is pending, and an answer is not asked twice.
  w = await world({ service });
  w.add("kitsu:1", "kitsu:3");
  await w.runTo(MIN);
  w.add("kitsu:500");
  w.leave("kitsu:500", "started");
  await w.runTo(10 * HOUR);
  assert.deepEqual(w.asks, []);
  w.remove("kitsu:1");
  await w.runTo(11 * HOUR);
  w.remove("kitsu:3");
  await w.runTo(12 * HOUR);
  assert.deepEqual([w.asks.length, w.deletes.map(([n]) => n)], [1, [1, 3]], `${service}: one ask for both removals`);
  passed += 1;
  // With no entry of Aura's left there is nothing to remember it for.
  w.add("kitsu:501");
  w.leave("kitsu:501", "started");
  await w.runTo(13 * HOUR);
  assert.deepEqual(w.record().twins, { anilist: {}, simkl: {} }, `${service}: nothing left to protect`);
  passed += 2;
}
// Details no one loaded: a pending removal loads them, in the background, and
// goes out within about two minutes whether they load or not.
for (const service of ["anilist", "simkl"]) {
  for (const [name, n, limit, load] of [
    ["they load", 5, 1.5 * MIN, () => ({ ms: 800, found: true })],
    ["only the last type tried loads", 5, 1.5 * MIN, (_id, type) => ({ ms: 400, found: type === "movie" })],
    ["they never load", 5, 1.5 * MIN, () => ({ ms: 400, found: false })],
    ["the addon never answers", 40, 2 * MIN, () => ({ ms: Infinity, found: false })],
    ["100 of them", 100, 2 * MIN, () => ({ ms: 800, found: true })],
    ["100 that never load", 100, 2 * MIN, () => ({ ms: 200, found: false })],
  ]) {
    const what = `${service}: ${n} titles with no details, ${name}`;
    const w = await world({ service, answer: byDetails, load });
    const ids = bareIds(service, n);
    w.add("kitsu:1", "kitsu:3", "kitsu:4", ...ids);
    await w.runTo(30 * MIN);
    assert.deepEqual(w.fetches, [], `${what}: nothing is fetched while no removal is pending`);
    const before = w.passes;
    w.remove("kitsu:1");
    await w.runTo(34 * MIN);
    assert.deepEqual(w.deletes.map(([e]) => e), [1], `${what}: the removal goes out`);
    const wait = (w.deletes[0]?.[1] ?? Infinity) - 30 * MIN;
    assert.ok(wait >= MIN && wait <= limit, `${what}: the removal waited ${(wait / MIN).toFixed(1)} min`);
    assert.deepEqual([...new Set(w.fetches.map((f) => f.id))].sort(), [...ids].sort(), `${what}: each title is loaded`);
    assert.equal(w.fetches[0]?.id, ids[n - 1], `${what}: the last queued first`);
    assert.equal(new Set(w.fetches.map((f) => `${f.id} ${f.type}`)).size, w.fetches.length, `${what}: each type once`);
    if (n === 5) assert.deepEqual(w.fetches.filter((f) => f.id === ids[0]).map((f) => f.type), name === "they load" ? ["series"] : ["series", "anime", "movie"]);
    assert.ok(w.fetches[0]?.at - 30 * MIN <= 10_000, `${what}: loading starts with the first pass that sees it gone`);
    assert.ok(w.maxLoading <= (name === "the addon never answers" ? 40 : 3), `${what}: ${w.maxLoading} at once`);
    assert.ok(w.passes - before <= 4 + Math.ceil(n / 40), `${what}: ${w.passes - before} passes`);
    const found = /only|they load|100 of/.test(name);
    assert.equal(w.waiting(service), service === "simkl" && !found ? n : 0, `${what}: the waiting count`);
    // Loaded once, not on every removal.
    const fetched = w.fetches.length;
    w.remove("kitsu:3");
    await w.runTo(38 * MIN);
    assert.deepEqual(w.deletes.map(([e]) => e), [1, 3]);
    assert.ok(w.deletes[1]?.[1] - 34 * MIN <= 1.5 * MIN, `${what}: the next removal`);
    assert.equal(w.fetches.length, fetched, `${what}: nothing is loaded again`);
    // Hours later the ones that gave nothing are tried again.
    await w.runTo(5 * HOUR);
    assert.equal(w.fetches.length, fetched);
    w.remove("kitsu:4");
    await w.runTo(6 * HOUR);
    assert.deepEqual(w.deletes.map(([e]) => e), [1, 3, 4]);
    assert.equal(w.fetches.length > fetched, !found, `${what}: tried again later`);
    passed += 1;
  }
  // More than one chunk of titles that all hang: the wait for details ends by
  // itself, and the load with the removal.
  {
    const w = await world({ service, answer: byDetails, load: () => ({ ms: Infinity, found: false }) });
    w.add("kitsu:1", ...bareIds(service, 100));
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(HOUR);
    assert.deepEqual(w.deletes.map(([e]) => e), [1]);
    assert.ok(w.deletes[0][1] - 5 * MIN <= 2 * MIN, `${service}: 100 that hang, the removal waited ${((w.deletes[0][1] - 5 * MIN) / MIN).toFixed(1)} min`);
    assert.ok(w.fetches.at(-1).at <= w.deletes[0][1], `${service}: nothing is loaded after the removal`);
    passed += 1;
  }
  // The second id of the entry is one of them: its details make it the heir,
  // also when they arrive after the loader gave up on them.
  for (const [name, n, ms] of [["fast", 1, 500], ["slow", 1, 20_000], ["behind 39 others", 40, 900]]) {
    const two = svcIds[service];
    const w = await world({ service, entry: { [two]: 1 }, answer: (k, _n, svc, item) => (svc === "anilist" && k !== "kitsu:1" && !item.title ? "unmatched" : "ok"), load: () => ({ ms, found: true }) });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    w.add(two, ...bareIds(service, n - 1));
    await w.runTo(HOUR);
    const what = `${service}: the second id's details load (${name})`;
    kept(w, what);
    w.remove(two);
    await w.runTo(2 * HOUR);
    assert.deepEqual(w.deletes.map(([e]) => e), [1], `${what}: it owns the entry now`);
    passed += 1;
  }
  // No addon list yet, or offline: nothing is fetched and nothing counts as
  // tried, so the details still load once it is there.
  for (const block of ["no addons", "offline"]) {
    const two = svcIds[service];
    const w = await world({
      service, entry: { [two]: 1 }, load: () => ({ ms: 500, found: true }),
      answer: (k, _n, svc, item) => (svc === "anilist" && k !== "kitsu:1" && !item.title ? "unmatched" : "ok"),
    });
    const real = w.addons;
    if (block === "offline") w.online = false; else w.addons = [];
    w.add("kitsu:1", two);
    await w.runTo(5 * MIN);
    assert.ok(w.passes <= 2, `${service}, ${block}: ${w.passes} passes with nothing to remove`);
    w.remove("kitsu:1");
    const before = w.passes;
    await w.runTo(8 * MIN + 30_000);
    assert.deepEqual([w.fetches, w.deletes], [[], []], `${service}, ${block}: waits`);
    assert.ok(w.passes - before <= 6, `${service}, ${block}: ${w.passes - before} passes in 3.5 min`);
    w.online = true;
    w.addons = real;
    await w.runTo(HOUR);
    kept(w, `${service}, ${block} for 3 min`);
    assert.equal(w.fetches.length, 1);
    passed += 1;
  }
  // The loader stops with the sync, a reset, an account change, or once the
  // title is queued again.
  for (const [name, act] of [
    ["a stop", (w) => w.stop()],
    ["a reset", (w) => { w.reset(); }],
    ["another account", (w) => { w.conn.scope = "y"; w.connChanged(); }],
    ["the title queued again", (w) => w.add("kitsu:1")],
  ]) {
    const w = await world({ service, answer: byDetails, load: () => ({ ms: 4000, found: true }) });
    w.add("kitsu:1", ...bareIds(service, 30));
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(5 * MIN + 14_000);
    const seen = w.fetches.length;
    assert.ok(seen >= 3 && seen < 30, `${service}, ${name}: loading when it happens (${seen})`);
    act(w);
    await w.runTo(HOUR);
    assert.ok(w.fetches.length <= seen + (name === "the title queued again" ? 3 : 0), `${service}, ${name}: ${w.fetches.length - seen} more fetches`);
    assert.deepEqual(w.deletes, [], `${service}, ${name}: nothing deleted`);
    passed += 1;
  }
}
// Simkl takes a tt id as it is, and a tmdb id whose type the library row names,
// with no details at all. A title AniList needs them for is loaded by that
// type first.
{
  let w = await world({ service: "simkl" });
  w.library.set("tmdb:100", { id: "tmdb:100", media_type: "movie", state: {} });
  w.add("kitsu:1", "tmdb:100", "tt101");
  await w.runTo(5 * MIN);
  assert.deepEqual(w.creates.map(([k]) => k), ["kitsu:1", "tmdb:100", "tt101"]);
  assert.equal(w.waiting("simkl"), 0);
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  deletedOnce(w, "Simkl: the type known from the library", 5 * MIN, 1.5 * MIN);
  assert.deepEqual(w.fetches, []);
  w = await world({ service: "anilist", answer: byDetails });
  w.library.set("kitsu:100", { id: "kitsu:100", media_type: "movie", state: {} });
  w.add("kitsu:1", "kitsu:100");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  assert.deepEqual(w.fetches.map((f) => f.type), ["movie", "series", "anime"], "the library's type first");
  passed += 2;
}
// Both ids taken out, the entry deleted: the second id queued again makes it
// anew (its old answer named an entry that is gone).
for (const service of ["anilist", "simkl", "both"]) {
  const w = await world({ service, entry: { "kitsu:2": 1 } });
  w.add("kitsu:1");
  await w.runTo(MIN);
  w.add("kitsu:2");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1", "kitsu:2");
  await w.runTo(8 * MIN);
  deletedOnce(w, `${service}: both out`, 5 * MIN, 2 * MIN);
  w.add("kitsu:2");
  await w.runTo(HOUR);
  for (const svc of Object.keys(svcIds)) if (w.conn[svc]) assert.ok(w.lists[svc].has(1), `${svc}: queued again, its entry was not made`);
  passed += 1;
}
// Loaded, 60 titles still need a title search, and Rust runs 6 a call: those
// are real waits, so the removal goes out at the bound, never later.
{
  let call = 0;
  let spent = 0;
  const w = await world({
    service: "anilist", load: () => ({ ms: 300, found: true }),
    answer: (k, _n, _svc, item) => {
      if (k === "kitsu:1") return "ok";
      if (!item.title) return "unmatched";
      if (w.calls !== call) { call = w.calls; spent = 0; }
      spent += 1;
      return spent <= 6 ? "ok" : "deferred";
    },
  });
  w.add("kitsu:1", ...bareIds("anilist", 60));
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  assert.deepEqual(w.deletes.map(([e]) => e), [1]);
  assert.ok(w.deletes[0][1] - 5 * MIN <= 12 * MIN, "60 title searches: the bound");
  assert.equal(new Set(w.fetches.map((f) => f.id)).size, 60);
  passed += 1;
}
// A started or queued title under an id Simkl cannot take can never be asked:
// it holds no removal, its details cached or not. AniList is still asked.
for (const [service, odd] of [["simkl", "tvdb:500"], ["simkl", "yt_id:500"], ["simkl", "tmdb:0"], ["simkl", "TT500"], ["both", "tvdb:500"]]) {
  for (const how of ["started", "watched", "still queued", "still queued, started"]) {
    for (const cached of [true, false]) {
      const what = `${service}: ${odd}, ${how}, its details ${cached ? "cached" : "not cached"}`;
      const w = await world({ service, load: () => ({ ms: 500, found: true }) });
      w.add("kitsu:1", "kitsu:3");
      await w.runTo(MIN);
      if (cached) w.cacheDetail(odd, "series");
      w.add(odd);
      if (how === "still queued, started") w.progress(odd);
      else if (how !== "still queued") w.leave(odd, how);
      let from = 5 * MIN;
      for (const id of ["kitsu:1", "kitsu:3"]) {
        await w.runTo(from);
        w.remove(id);
        await w.runTo(from + HOUR);
        const n = Number(id.slice(6));
        assert.deepEqual(w.deletes.filter(([e]) => e === n).length, service === "both" ? 2 : 1, `${what}: entry ${n} is deleted`);
        for (const [e, at, svc] of w.deletes) {
          if (e === n) assert.ok(at - from <= 1.5 * MIN, `${what}: the ${svc} removal of ${n} waited ${((at - from) / MIN).toFixed(2)} min`);
        }
        from += HOUR;
      }
      assert.deepEqual(w.asks.filter(([, svc]) => svc === "simkl"), [], `${what}: Simkl was asked`);
      if (service === "both" && !how.startsWith("still")) assert.deepEqual(w.asks, [[odd, "anilist"]], `${what}: AniList is asked once`);
      if (service === "simkl") assert.equal(w.waiting("simkl"), 0, `${what}: the waiting count`);
      passed += 1;
    }
  }
}
{
  // One a record still holds open goes with the load.
  const t = Date.UTC(2026, 11, 11);
  const w = await world({
    service: "simkl", listed: [1],
    record: { anilist: {}, simkl: { "kitsu:1": { t, created: true, s: "1" } }, gone: {}, missRev: 2, sa: "acc", twins: { anilist: {}, simkl: { "tvdb:500": { t } } } },
  });
  w.add("kitsu:1");
  w.cacheDetail("tvdb:500", "series");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  deletedOnce(w, "Simkl: a stored title it cannot take", 5 * MIN, 1.5 * MIN);
  passed += 1;
}
// The service was held (one failed add, 10 min) from the pass that saw the
// title gone, so the bounded wait is over when it may be asked again: a title
// it can only tell by its details still gets the time to load them. `early`:
// another title's details were loaded before the hold.
for (const service of ["anilist", "simkl"]) {
  const bare = svcIds[service];
  const answer = (k, nth, svc, item) => (k === "kitsu:50" && nth === 1 ? "failed" : svc === "anilist" && k === bare && !item.title ? "unmatched" : byDetails(k, nth, svc, item));
  for (const early of [false, true]) {
    for (const [name, num, load, steps] of [
      ["marked during the hold", 1, () => ({ ms: 500, found: true }), (w) => { w.add(bare); w.leave(bare, "watched"); }],
      ["started during the hold, still queued", 1, () => ({ ms: 500, found: true }), (w) => { w.add(bare); w.library.set(bare, { id: bare, state: { timeOffset: 5 } }); }],
      ["queued during the hold", 1, () => ({ ms: 500, found: true }), (w) => w.add(bare)],
      ["an unrelated one marked", 8, () => ({ ms: 500, found: true }), (w) => { w.add(bare); w.leave(bare, "watched"); }],
      ["an unrelated one marked, nothing loads", 8, () => ({ ms: 500, found: false }), (w) => { w.add(bare); w.leave(bare, "watched"); }],
      ["an unrelated one marked, the addon never answers", 8, () => ({ ms: Infinity, found: false }), (w) => { w.add(bare); w.leave(bare, "watched"); }],
    ]) {
      const what = `${service}: held when the title left, ${name}${early ? ", other details loaded before" : ""}`;
      const w = await world({ service, entry: { [bare]: num }, answer, load });
      w.add("kitsu:1", ...(early ? bareIds(service, 3) : []));
      await w.runTo(5 * MIN);
      w.remove("kitsu:1");
      w.add("kitsu:50");
      await w.runTo(7 * MIN);
      assert.equal(w.fetches.length > 0, early, what);
      steps(w);
      await w.runTo(3 * HOUR);
      if (num === 1) kept(w, what);
      else deletedOnce(w, what, 5 * MIN, 12 * MIN);
      assert.ok(w.fetches.some((f) => f.id === bare), `${what}: its details were loaded`);
      passed += 1;
    }
  }
}
// Held again in the pass after the hold (an add that always fails), with more
// titles than one chunk still to load: the bound and the one wait for details
// past it end the wait, not the end of the second hold.
for (const service of ["anilist", "simkl"]) {
  for (const load of [() => ({ ms: 500, found: true }), () => ({ ms: Infinity, found: false })]) {
    const w = await world({ service, load, answer: (k, nth, svc, item) => (k === "kitsu:50" ? "failed" : byDetails(k, nth, svc, item)) });
    w.add("kitsu:1", ...bareIds(service, 100));
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    w.add("kitsu:50");
    await w.runTo(HOUR);
    deletedOnce(w, `${service}: 100 to load and an add that always fails`, 5 * MIN, 12 * MIN);
    passed += 1;
  }
}
// The details land while the title is asked without them, in the very pass that
// the removal is due: it is asked again at once, not at the end of the wait.
for (const num of [2, 1]) {
  const w = await world({
    service: "anilist", entry: { "kitsu:2": num },
    answer: (k, _n, _svc, item) => { if (k !== "kitsu:2" || item.title) return "ok"; w.cacheDetail(k, "series"); return "unmatched"; },
  });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(6 * MIN + 2_000);
  w.add("kitsu:2");
  await w.runTo(HOUR);
  if (num === 1) kept(w, "details that land during the ask");
  else deletedOnce(w, "details that land during the ask", 5 * MIN, 1.5 * MIN);
  passed += 1;
}
{
  // Details something else cached before their turn came are not loaded again:
  // a tmdb number is a film's and a show's, and the last one loaded counts.
  const w = await world({ service: "simkl", load: () => ({ ms: 2000, found: true }) });
  w.add("kitsu:1", ...bareIds("simkl", 12));
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(5 * MIN + 5_000);
  w.cacheDetail("tmdb:100", "movie");
  await w.runTo(HOUR);
  assert.deepEqual([w.fetches.length, w.fetches.some((f) => f.id === "tmdb:100")], [11, false]);
  deletedOnce(w, "Simkl: details cached meanwhile", 5 * MIN, 1.5 * MIN);
  passed += 1;
}
// More started titles with no answer than are remembered, all still queued:
// every pass finds those again, so they never push out one that left the Queue.
for (const service of ["anilist", "simkl"]) {
  for (const n of [130, 600]) {
    const w = await world({ service, entry: { "kitsu:2": 1 } });
    const many = Array.from({ length: n }, (_, i) => `kitsu:${1000 + i}`);
    w.add("kitsu:1", "kitsu:3", "kitsu:4");
    await w.runTo(MIN);
    for (const id of many) w.progress(id);
    w.add(...many);
    await w.runTo(2 * MIN);
    w.add("kitsu:2");
    w.leave("kitsu:2", "watched");
    for (let i = 0; i < 4; i += 1) { await w.runTo((3 + i) * MIN); w.add(`kitsu:${5000 + i}`); }
    await w.runTo(10 * MIN);
    w.remove("kitsu:1");
    await w.runTo(HOUR);
    const what = `${service}: ${n} started titles still queued`;
    kept(w, what);
    const asks = w.asks.length;
    w.remove("kitsu:3");
    await w.runTo(2 * HOUR);
    w.remove("kitsu:4");
    await w.runTo(3 * HOUR);
    assert.deepEqual(w.deletes.map(([e]) => e), [3, 4], `${what}: the unrelated removals go out`);
    assert.ok(w.deletes[0][1] - HOUR <= 1.5 * MIN && w.deletes[1][1] - 2 * HOUR <= 1.5 * MIN, what);
    assert.equal(w.asks.length, asks, `${what}: an answer is not asked twice`);
    assert.ok(Object.keys(w.record().twins[service]).length <= 500, `${what}: bounded`);
    passed += 1;
  }
}
// And the one that left the Queue is the oldest, with no place free when the
// next one is marked: a title still queued gives up its place first.
for (const service of ["anilist", "simkl"]) {
  const w = await world({ service, entry: { "kitsu:2": 1 } });
  w.add("kitsu:1");
  await w.runTo(MIN);
  w.add("kitsu:2");
  w.leave("kitsu:2", "watched");
  await w.runTo(2 * MIN);
  const many = Array.from({ length: 600 }, (_, i) => `kitsu:${1000 + i}`);
  for (const id of many) w.progress(id);
  w.add(...many);
  await w.runTo(3 * MIN);
  w.add("kitsu:700");
  w.leave("kitsu:700", "watched");
  await w.runTo(10 * MIN);
  const twins = Object.keys(w.record().twins[service]);
  assert.deepEqual([twins.length, twins.includes("kitsu:2"), twins.includes("kitsu:700")], [500, true, true], `${service}: the places`);
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  kept(w, `${service}: marked before 600 started titles were queued`);
  passed += 1;
}
// Both services held, and the second hold ends while the first service's pass
// still runs: the second one gets its own pass.
{
  const w = await world({ service: "both", cost: (svc) => (svc === "anilist" ? 6000 : 1000), down: (_svc, call) => call <= 2 });
  w.add(...Array.from({ length: 60 }, (_, i) => `kitsu:${i + 1}`));
  await w.runTo(HOUR);
  assert.deepEqual([w.lists.anilist.size, w.lists.simkl.size], [60, 60], "both lists hold every title");
  assert.ok(w.passes <= 4, `${w.passes} passes`);
  passed += 1;
}
// A service that stays off or down wakes nothing by its old hold.
for (const what of ["signed out", "always down"]) {
  const w = await world({ service: "both", cost: (svc) => (svc === "anilist" ? 6000 : 1000), down: (svc, call) => call <= 2 || (svc === "simkl" && what === "always down") });
  if (what === "signed out") {
    const { invoke } = globalThis.__stubs;
    globalThis.__stubs.invoke = async (cmd, a) => { if (cmd === "simkl_list" && w.calls > 2) { w.calls += 1; throw new Error("signed_out"); } return invoke(cmd, a); };
  }
  w.add(...Array.from({ length: 60 }, (_, i) => `kitsu:${i + 1}`));
  await w.runTo(3 * HOUR);
  assert.equal(w.lists.anilist.size, 60);
  assert.ok(w.passes <= (what === "signed out" ? 4 : 20), `Simkl ${what}: ${w.passes} passes in 3 h`);
  passed += 1;
}
// --- changes while a call is in flight ---
// Every removal is checked against what is started or marked by THEN, not when
// its pass began: the second id of entry 1 is started during the other
// service's call, or during a call for newer titles queued behind it.
const hows = {
  "started, still queued": (w, id) => w.progress(id),
  "started, left the Queue": (w, id) => w.leave(id, "started"),
  "started and its row gone at once": (w, id) => { w.leave(id, "started"); w.library.delete(id); },
  "started and swept, its mark still set": (w, id) => { w.progress(id); w.sweep(id); },
  "started, left the Queue, then swept": (w, id) => { w.leave(id, "started"); w.sweep(id); },
  "marked watched": (w, id) => w.leave(id, "watched"),
};
/** Run `act` once, in the first call `when` takes. */
const once = (w, when, act) => {
  let done = false;
  w.during = (svc, action) => { if (!done && when(svc, action)) { done = true; act(w); } };
  return () => done;
};
for (const [how, act] of Object.entries({ ...hows, "taken out unstarted": (w, id) => w.remove(id), "not touched": () => {} })) {
  const started = how in hows;
  for (const [what, service, newer, queuedAt, load, cost, id] of [
    ["both, in the AniList call", "both", 0, 6 * MIN + 2_000, "cached", 2_000, "kitsu:2"],
    ["both, in the AniList half of an import", "both", 150, 5 * MIN + 30_000, "cached", (s) => (s === "anilist" ? 20_000 : 3_000), "tt2"],
    ["both, its Simkl details not loaded", "both", 0, 6 * MIN + 2_000, "loads", 2_000, "tmdb:2"],
    ["AniList alone, behind newer titles", "anilist", 60, 6 * MIN + 2_000, "cached", 10_000, "kitsu:2"],
    ["AniList alone, behind newer titles, found by its details", "anilist", 60, 6 * MIN + 2_000, "loads", 10_000, "kitsu:2"],
    ["Simkl alone, behind newer titles", "simkl", 120, 6 * MIN + 2_000, "cached", 10_000, "kitsu:2"],
    ["Simkl alone, behind newer titles, its details not loaded", "simkl", 120, 6 * MIN + 2_000, "loads", 10_000, "tmdb:2"],
  ]) {
    for (const num of started ? [1, 8] : [1]) {
      const w = await world({ service, entry: { [id]: num }, cost, answer: load === "loads" ? (k, n, s, item) => (k === id ? needsHints(k, n, s, item) : "ok") : () => "ok", load: () => ({ ms: 500, found: true }) });
      w.add("kitsu:1");
      await w.runTo(5 * MIN);
      w.remove("kitsu:1");
      await w.runTo(queuedAt);
      if (load === "cached") w.cacheDetail(id, "series");
      w.add(id, ...Array.from({ length: newer }, (_, i) => `kitsu:${1000 + i}`));
      const did = once(w, (_svc, action) => action.add.length > 0, (x) => act(x, id));
      await w.runTo(3 * HOUR);
      assert.ok(did());
      const name = `${what}: ${how} (${num === 1 ? "same" : "unrelated"})`;
      if (num === 1 && how !== "taken out unstarted") kept(w, name);
      else deletedOnce(w, name, 5 * MIN, (newer ? 6 : 3) * MIN);
      for (const svc of Object.keys(svcIds)) if (w.conn[svc]) assert.ok(Array.from({ length: newer }, (_, i) => 1000 + i).every((e) => w.lists[svc].has(e)), `${name}: a queued title was never added`);
      passed += 1;
    }
  }
}
// Queued and started within one call: no pass ever saw it in the Queue. And a
// call that fails as a whole still hands its marks to the other service.
for (const [what, service, down] of [["both", "both", () => false], ["both, the call fails", "both", (svc, n) => svc === "anilist" && n > 2], ["Simkl", "simkl", () => false]]) {
  for (const [how, act] of Object.entries(hows)) {
    const w = await world({ service, entry: { "kitsu:2": 1 }, cost: 2_000, down });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(6 * MIN + 2_000);
    w.add("kitsu:50");
    const did = once(w, (_svc, action) => action.add.length > 0, (x) => { x.add("kitsu:2"); act(x, "kitsu:2"); });
    await w.runTo(3 * HOUR);
    assert.ok(did());
    if (service !== "both" || w.conn.simkl) assert.ok(w.lists.simkl.has(1), `${what}, queued and ${how} within one call: entry 1 is still listed`);
    if (what === "both") kept(w, `${what}, queued and ${how} within one call`);
    passed += 1;
  }
}
// One Simkl cannot be asked about holds nothing there.
for (const [how, cached] of [["started, left the Queue", false], ["marked watched", false], ["marked watched", true]]) {
  const w = await world({ service: "simkl", cost: 2_000 });
  if (cached) w.cacheDetail("yt_id:2", "series");
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(6 * MIN + 2_000);
  w.add("kitsu:50");
  once(w, () => true, (x) => { x.add("yt_id:2"); hows[how](x, "yt_id:2"); });
  await w.runTo(3 * HOUR);
  deletedOnce(w, `Simkl: a YouTube title queued and ${how} within one call${cached ? ", its details cached" : ""}`, 5 * MIN, 1.5 * MIN);
  passed += 1;
}
// AniList's call fails as a whole while the second id, which has its answer, is
// started and loses its row: only the mark tells Simkl, whose first call of
// the pass would be the removal.
for (const how of ["started and its row gone at once", "started, left the Queue, then swept", "taken out unstarted"]) {
  let fail = false;
  const w = await world({ service: "both", entry: { "kitsu:2": 1 }, cost: 2_000, down: (svc) => svc === "anilist" && fail });
  w.add("kitsu:1", "kitsu:2");
  await w.runTo(5 * MIN);
  // Its removals are due, but the Queue holds another title of the entry.
  w.conn.anilistQueueSync = w.conn.simklQueueSync = false;
  w.remove("kitsu:1");
  await w.runTo(6 * MIN);
  w.conn.anilistQueueSync = w.conn.simklQueueSync = true;
  w.add("yt_id:50");
  await w.runTo(7 * MIN + 1_000);
  fail = true;
  const did = once(w, (svc) => svc === "anilist", (x) => (how in hows ? hows[how](x, "kitsu:2") : x.remove("kitsu:2")));
  w.add("yt_id:51");
  await w.runTo(7 * MIN + 8_000);
  fail = false;
  await w.runTo(3 * HOUR);
  assert.ok(did());
  if (how in hows) kept(w, `the AniList call fails, the second id ${how}`);
  else assert.deepEqual(w.deletes.map(([e, , svc]) => [e, svc]).sort(), [[1, "anilist"], [1, "simkl"]], `the AniList call fails, the second id ${how}`);
  passed += 1;
}
// Remembered also while Aura owns nothing yet: the first id's own add is still
// to be answered, and makes the entry later.
for (const service of ["anilist", "simkl"]) {
  for (const num of [1, 8]) {
    const w = await world({ service, entry: { "kitsu:2": num }, answer: (k, nth) => (nth === 1 ? "failed" : "ok") });
    w.add("kitsu:1", "kitsu:2");
    await w.runTo(MIN);
    w.leave("kitsu:2", "watched");
    await w.runTo(30 * MIN);
    assert.deepEqual(w.creates, [["kitsu:1", service]]);
    w.remove("kitsu:1");
    await w.runTo(HOUR);
    const name = `${service}: started before the first id's entry was made (${num === 1 ? "same" : "unrelated"})`;
    if (num === 1) kept(w, name); else deletedOnce(w, name, 30 * MIN, 1.5 * MIN);
    passed += 1;
  }
}
// A title deleted here that a pull brings back is owed nothing (it is not added
// again), and a miss of last week is asked again.
for (const service of ["anilist", "simkl"]) {
  const w = await world({ service, record: { anilist: { "kitsu:5": { t: Date.UTC(2026, 11, 4), miss: true } }, simkl: { "kitsu:5": { t: Date.UTC(2026, 11, 4), miss: true } }, missRev: 2, sa: "acc", aa: "acc" } });
  w.add("kitsu:1", "kitsu:5", "kitsu:9");
  await w.runTo(5 * MIN);
  assert.ok(w.lists[service].has(5), `${service}: an old miss was asked again`);
  w.remove("kitsu:9");
  await w.runTo(10 * MIN);
  w.pulledIn("kitsu:9");
  await w.runTo(15 * MIN);
  assert.deepEqual([w.deletes.length, w.lists[service].has(9)], [1, false]);
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  assert.ok(w.deletes.length === 2 && w.deletes[1][1] <= 16.5 * MIN, `${service}: a deleted title back in the Queue holds nothing`);
  passed += 1;
}
// The second id is only queued during that call: no pass has asked about it, so
// its answer is owed like any other.
for (const service of ["anilist", "simkl", "both"]) {
  for (const num of [1, 8]) {
    const w = await world({ service, entry: { "kitsu:2": num }, cost: 2_000 });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(6 * MIN + 2_000);
    w.add("kitsu:50");
    once(w, () => true, (x) => x.add("kitsu:2"));
    await w.runTo(HOUR);
    const name = `${service}: queued during the call (${num === 1 ? "same" : "unrelated"})`;
    if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 1.5 * MIN);
    passed += 1;
  }
}
// Queued again by hand during a call of the very pass that would delete it.
for (const service of ["anilist", "simkl"]) {
  const w = await world({ service, cost: 2_000 });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(6 * MIN + 2_000);
  w.add("kitsu:50");
  once(w, () => true, (x) => x.add("kitsu:1"));
  await w.runTo(HOUR);
  assert.deepEqual([w.deletes, w.creates.length], [[], 2], `${service}: queued again during the call`);
  w.remove("kitsu:1");
  await w.runTo(2 * HOUR);
  deletedOnce(w, `${service}: queued again during the call, out later`, HOUR, 1.5 * MIN);
  passed += 1;
}
// Aura quits while a call is in flight: what was started by then is on disk.
for (const service of ["anilist", "simkl"]) {
  for (const [how, act] of Object.entries(hows)) {
    const w = await world({ service, entry: { "kitsu:2": 1 } });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.add("kitsu:2");
    w.during = () => { act(w, "kitsu:2"); return "quit"; };
    await w.runTo(5 * MIN + 10_000);
    w.during = () => {};
    await w.restart();
    await w.runTo(7 * MIN);
    w.remove("kitsu:1", "kitsu:2");
    await w.runTo(HOUR);
    kept(w, `${service}: ${how}, then Aura quit`);
    assert.deepEqual(w.creates, [["kitsu:1", service]], `${service}: ${how}, then Aura quit: nothing else was added`);
    passed += 1;
  }
}
// The removals leave in batches: started while the first one is on its way.
for (const service of ["anilist", "simkl"]) {
  const w = await world({ service, cost: 2_000, entry: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`kitsu:${900 + i}`, 70 + i])) });
  const first = Array.from({ length: 70 }, (_, i) => `kitsu:${5 + i}`);
  w.add(...first);
  await w.runTo(5 * MIN);
  w.remove(...first);
  await w.runTo(6 * MIN + 2_000);
  once(w, (_svc, action) => action.remove.length > 0, (x) => { for (let i = 0; i < 5; i += 1) { x.add(`kitsu:${900 + i}`); x.progress(`kitsu:${900 + i}`); } });
  await w.runTo(3 * HOUR);
  assert.deepEqual([...w.lists[service]].sort(), [70, 71, 72, 73, 74], `${service}: started while the first batch of removals left`);
  passed += 1;
}
// A title that was started while its add was owed holds nothing once its own
// question is answered: the unrelated removal does not wait out the bound.
for (const service of ["anilist", "simkl"]) {
  const w = await world({ service, cost: 2_000, answer: (k, nth) => (k === "kitsu:50" && nth === 1 ? (service === "anilist" ? "deferred" : "failed") : "ok") });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(6 * MIN + 2_000);
  w.add("kitsu:50");
  once(w, (_svc, action) => action.add.length > 0, (x) => x.progress("kitsu:50"));
  await w.runTo(3 * HOUR);
  deletedOnce(w, `${service}: the title it waited for was started`, 5 * MIN, 1.5 * MIN);
  passed += 1;
}
// Remembered as started is a fact: its row may go while it is still queued,
// and a later sweep of its row takes nothing back. It ends when the title is
// queued again by hand.
for (const service of ["anilist", "simkl", "both"]) {
  const two = service === "simkl" ? "tmdb:2" : "kitsu:2";
  for (const num of [1, 8]) {
    for (const [what, steps] of [
      ["swept, a pass before its mark clears", async (w) => { w.add("kitsu:71"); w.progress(two); w.sweep(two); await w.runTo(6 * MIN + 10_000); w.remove(two); }],
      ["swept, two passes before its mark clears", async (w) => { w.add("kitsu:71"); w.progress(two); w.sweep(two); await w.runTo(6 * MIN + 10_000); w.add("kitsu:72"); await w.runTo(6 * MIN + 20_000); w.remove(two); }],
      ["left started, then swept, in one call", async (w) => { once(w, () => true, (x) => { x.progress(two); const row = x.library.get(two); x.leave(two, "started"); x.library.set(two, row); x.sweep(two); }); w.add("kitsu:70"); }],
      ["left started, its row gone, then brought back by a pull", async (w) => { w.leave(two, "started"); w.library.delete(two); await w.runTo(7 * MIN); w.pulledIn(two); await w.runTo(8 * MIN); w.pulled(two); }],
      ["pulled out, then started and swept between two passes", async (w) => { w.remove("kitsu:1"); w.pulled(two); await w.runTo(6 * MIN + 20_000); w.progress(two); w.sweep(two); }],
    ]) {
      const w = await world({ service, entry: { [two]: num }, cost: 1_000, answer: needsHints, load: () => ({ ms: 300, found: true }) });
      w.add("kitsu:1");
      await w.runTo(4 * MIN);
      // Its add gets no answer (AniList: no hints; Simkl: no type).
      w.add(two);
      await w.runTo(6 * MIN);
      const made = w.creates.length;
      await steps(w);
      await w.runTo(10 * MIN);
      const from = w.queue.has("kitsu:1") ? 10 * MIN : 6 * MIN;
      if (w.queue.has("kitsu:1")) w.remove("kitsu:1");
      await w.runTo(3 * HOUR);
      const name = `${service}: ${what} (${num === 1 ? "same" : "unrelated"})`;
      if (num === 1) kept(w, name); else deletedOnce(w, name, from, 2 * MIN);
      assert.ok(!w.creates.slice(made).some(([k]) => k === two), `${name}: a started title was added`);
      passed += 1;
    }
  }
  // Queued again by hand, never started since: an ordinary title once more. It
  // owns the entry after the first id, and takes it along when it leaves.
  for (const inCall of [false, true]) {
    const w = await world({ service, entry: { "kitsu:2": 1 }, cost: 1_000, answer: (k, nth, svc) => (k === "kitsu:2" && nth === 1 ? (svc === "anilist" ? "deferred" : "failed") : "ok") });
    w.add("kitsu:1");
    await w.runTo(4 * MIN);
    w.add("kitsu:2");
    await w.runTo(4 * MIN + 5_000);
    w.leave("kitsu:2", "watched");
    await w.runTo(15 * MIN);
    const again = (x) => x.add("kitsu:2");
    if (inCall) { once(w, () => true, again); w.add("kitsu:60"); } else again(w);
    await w.runTo(20 * MIN);
    for (const svc of Object.keys(svcIds)) if (w.conn[svc]) assert.deepEqual(w.record().twins[svc]["kitsu:2"], undefined, `${service}: forgotten as started`);
    w.remove("kitsu:1");
    await w.runTo(40 * MIN);
    kept(w, `${service}: queued again by hand`);
    w.remove("kitsu:2");
    await w.runTo(HOUR);
    deletedOnce(w, `${service}: queued again by hand, then both out`, 40 * MIN, 1.5 * MIN);
    passed += 1;
  }
}
// In between, with its mark still set and its row gone, a started title is no
// ordinary add, whether Aura owns anything then or not. And a sweep of started
// titles the Queue never held asks nothing about them.
for (const service of ["anilist", "simkl", "both"]) {
  for (const owns of [true, false]) {
    const w = await world({ service, entry: { "kitsu:2": 1 }, answer: (k, nth, svc) => (k === "kitsu:2" && nth === 1 ? (svc === "anilist" ? "deferred" : "failed") : "ok") });
    if (owns) w.add("kitsu:1");
    await w.runTo(4 * MIN);
    w.add("kitsu:2");
    await w.runTo(4 * MIN + 5_000);
    w.progress("kitsu:2");
    w.sweep("kitsu:2");
    const [made, asked] = [w.creates.length, w.calls];
    await w.runTo(30 * MIN);
    for (const id of ["yt_id:3", "yt_id:4"]) { w.add(id); await w.runTo(w.now() + 10 * MIN); }
    assert.ok(w.calls - asked <= 3, `${service}: ${w.calls - asked} calls for a started title`);
    w.remove("kitsu:2");
    await w.runTo(2 * HOUR);
    if (owns) w.remove("kitsu:1");
    await w.runTo(3 * HOUR);
    assert.ok(!w.creates.slice(made).some(([k]) => k === "kitsu:2"), `${service}: a swept title was added while its mark was still set`);
    assert.deepEqual(w.deletes, [], `${service}: swept, its mark cleared long after`);
    passed += 1;
  }
  const w = await world({ service });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(5 * MIN + 10_000);
  const rows = bareIds("simkl", 30);
  for (const id of rows) w.progress(id);
  w.sweep(...rows);
  await w.runTo(HOUR);
  assert.deepEqual(w.asks, [], `${service}: nothing is asked about a library the Queue never held`);
  deletedOnce(w, `${service}: 30 started titles never queued swept`, 5 * MIN, 1.5 * MIN);
  passed += 1;
}
// Queued again and started at once, in one call: started is the last word.
for (const service of ["anilist", "simkl"]) {
  const w = await world({ service, entry: { "kitsu:2": 1 }, cost: 1_000, answer: (k, nth) => (k === "kitsu:2" && nth === 1 ? "failed" : "ok") });
  w.add("kitsu:1");
  await w.runTo(4 * MIN);
  w.add("kitsu:2");
  await w.runTo(4 * MIN + 5_000);
  w.leave("kitsu:2", "watched");
  await w.runTo(15 * MIN);
  once(w, () => true, (x) => { x.add("kitsu:2"); x.progress("kitsu:2"); });
  w.add("kitsu:60");
  await w.runTo(15 * MIN + 5_500);
  w.library.delete("kitsu:2");
  await w.runTo(20 * MIN);
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  kept(w, `${service}: queued again and started in one call, its row gone after`);
  passed += 1;
}
// The service is held for hours: the first pass after it loads the details a
// title needs and asks, before the removal goes out, once.
for (const [service, hold, down] of [
  ["simkl", 5 * HOUR, (_svc, _n, action) => (action.remove.length > 0 ? 5 * HOUR + 6 * MIN : false)],
  ["anilist", HOUR, (_svc, _n, action) => (action.remove.length > 0 ? "quota" : false)],
]) {
  const two = svcIds[service];
  const end = hold + 6 * MIN;
  for (const [what, num, load, steps, limit] of [
    ["marked in it", 1, () => ({ ms: 500, found: true }), (w) => { w.add(two); w.leave(two, "watched"); }],
    ["started in it, its row gone", 1, () => ({ ms: 500, found: true }), (w) => { w.add(two); w.leave(two, "started"); w.library.delete(two); }],
    ["queued in it", 1, () => ({ ms: 500, found: true }), (w) => w.add(two)],
    ["marked in it, behind 30 others", 1, () => ({ ms: 4_000, found: true }), (w) => { w.add(...bareIds(service, 30)); w.add(two); w.leave(two, "watched"); }],
    ["marked in it, another add always fails", 1, () => ({ ms: 500, found: true }), (w) => { w.add("kitsu:50", two); w.leave(two, "watched"); }],
    ["started during the first call after it, another add always fails", 1, () => ({ ms: 500, found: true }), (w) => { w.add("kitsu:50", two); once(w, () => true, (x) => x.leave(two, "started")); }],
    // (No pass runs in the hold, so none saw these in the Queue.)
    ["queued in it, then marked on another device", 1, () => ({ ms: 500, found: true }), (w) => { w.add(two); w.pulled(two, "watched"); }],
    ["queued in it, then started and pulled out", 1, () => ({ ms: 500, found: true }), (w) => { w.add(two); w.progress(two); w.pulled(two); }],
    ["pulled in, then marked on another device", 1, () => ({ ms: 500, found: true }), (w) => { w.pulledIn(two); w.pulled(two, "in-progress"); }],
    ["an unrelated one queued in it, then marked on another device", 8, () => ({ ms: 500, found: true }), (w) => { w.add(two); w.pulled(two, "watched"); }, 0.5 * MIN],
    ["one queued in it, then pulled out", 8, () => ({ ms: 500, found: true }), (w) => { w.add(two); w.pulled(two); }, 0.5 * MIN],
    ["an unrelated one marked", 8, () => ({ ms: 500, found: true }), (w) => { w.add(two); w.leave(two, "watched"); }, 0.5 * MIN],
    ["an unrelated one marked, nothing loads", 8, () => ({ ms: 500, found: false }), (w) => { w.add(two); w.leave(two, "watched"); }, 0.5 * MIN],
    ["an unrelated one marked, the addon never answers", 8, () => ({ ms: Infinity, found: false }), (w) => { w.add(two); w.leave(two, "watched"); }, 0.5 * MIN],
    ["100 that never answer", 8, () => ({ ms: Infinity, found: false }), (w) => w.add(...bareIds(service, 100)), 2 * MIN],
    ["100 that never answer, another add always fails", 8, () => ({ ms: Infinity, found: false }), (w) => w.add("kitsu:50", ...bareIds(service, 100)), 2.5 * MIN],
  ]) {
    let refused = false;
    const w = await world({
      service, entry: { [two]: num }, load, cost: 1_000,
      answer: (k, n, svc, item) => (k === "kitsu:50" ? "failed" : svc === "anilist" && k === two && !item.title ? "unmatched" : byDetails(k, n, svc, item)),
      down: (svc, n, action) => { const no = refused ? false : down(svc, n, action); if (no) refused = true; return no; },
    });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(30 * MIN);
    assert.ok(refused && w.deletes.length === 0);
    steps(w);
    await w.runTo(end - MIN);
    const fetched = w.fetches.length;
    await w.runTo(end + 3 * HOUR);
    const name = `${service}: held for ${hold / HOUR} h, ${what}`;
    if (num === 1) kept(w, name); else deletedOnce(w, name, end, limit);
    // (A title started in the library has its type there: Simkl needs no more.)
    assert.ok(fetched === 0 && (w.fetches.length > 0 || w.library.has(two) || what === "one queued in it, then pulled out"), `${name}: the details were loaded after it`);
    passed += 1;
  }
}
// The pull at launch lands before the first pass: a title without an answer it
// takes out of the Queue was in it.
for (const service of ["anilist", "simkl"]) {
  for (const num of [1, 8]) {
    for (const late of [false, true]) {
      const w = await world({ service, entry: { "kitsu:2": num }, answer: tries(1, "failed") });
      w.add("kitsu:1");
      await w.runTo(5 * MIN);
      w.add("kitsu:2");
      await w.runTo(5 * MIN + 10_000);
      if (late) w.conn.scope = "";
      await w.restart();
      await w.runTo(5 * MIN + 12_000);
      if (late) { w.conn.scope = "x"; w.connChanged(); }
      await w.runTo(5 * MIN + 13_000);
      w.pulled("kitsu:2", "watched");
      w.pulled("kitsu:1");
      await w.runTo(3 * HOUR);
      const name = `${service}: marked on another device, pulled at launch${late ? ", the account known late" : ""} (${num === 1 ? "same" : "unrelated"})`;
      if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 2 * MIN);
      passed += 1;
    }
  }
}
// Marked on another device, and the mark is seen by no pass: the app quits, or
// another pull brings the Queue mark back.
for (const service of ["anilist", "simkl", "both"]) {
  for (const [what, num, after] of [
    ["the app quits", 1, (w) => w.restart()],
    ["the app quits, unrelated", 8, (w) => w.restart()],
    ["not marked, the app quits", 8, (w) => w.restart(), null],
  ]) {
    const w = await world({ service, entry: { "kitsu:2": num } });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.add("kitsu:2");
    await w.runTo(5 * MIN + 500);
    w.pulled("kitsu:2", what.startsWith("not marked") ? undefined : "watched");
    w.pulled("kitsu:1");
    await w.runTo(5 * MIN + 1_000);
    await after(w);
    await w.runTo(3 * HOUR);
    const name = `${service}: marked on another device before any pass: ${what}`;
    if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 2 * MIN);
    passed += 1;
  }
  for (const mark of ["watched", undefined]) {
    const w = await world({ service });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.pulled("kitsu:1", mark);
    await w.runTo(5 * MIN + 500);
    w.marks.delete("kitsu:1");
    w.pulledIn("kitsu:1");
    await w.runTo(10 * MIN);
    w.remove("kitsu:1");
    await w.runTo(3 * HOUR);
    const name = `${service}: ${mark ?? "not marked"}, back in the Queue by a pull, then taken out`;
    if (mark) kept(w, name); else deletedOnce(w, name, 10 * MIN, 1.5 * MIN);
    passed += 1;
  }
}
// Queued while a pass runs, marked on another device before the next one.
for (const service of ["anilist", "simkl"]) {
  for (const num of [1, 8]) {
    const w = await world({ service, entry: { "kitsu:2": num }, cost: 2_000 });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.add("kitsu:50");
    const did = once(w, () => true, (x) => x.add("kitsu:2"));
    await w.runTo(5 * MIN + 7_000);
    assert.ok(did());
    w.pulled("kitsu:2", "watched");
    w.pulled("kitsu:1");
    const from = w.now();
    await w.runTo(3 * HOUR);
    const name = `${service}: queued during a pass, marked on another device before the next (${num === 1 ? "same" : "unrelated"})`;
    if (num === 1) kept(w, name); else deletedOnce(w, name, from, 2 * MIN);
    passed += 1;
  }
}
// Queued again and taken out once more where no pass sees it queued (between two
// passes, inside a call, at the end of a hold): the minute starts anew, so its progress,
// which can land a little after, still keeps the entry.
for (const service of ["anilist", "simkl"]) {
  let refused = false;
  for (const started of [true, false]) {
    for (const [what, at, more, setup] of [
      ["between two passes", 5 * MIN + 50_000, {}],
      ["in a call", 6 * MIN + 2_000, { cost: 5_000 }, (w) => { w.add("kitsu:50"); }],
      ["in a hold", 5 * MIN + 20_000, { down: (_svc, _n, action) => action.add.some((a) => a.key === "kitsu:50") && !refused && (refused = true) }, (w) => { w.add("kitsu:50"); }],
    ]) {
      refused = false;
      const w = await world({ service, ...more });
      w.add("kitsu:1");
      await w.runTo(5 * MIN);
      w.remove("kitsu:1");
      await w.runTo(at);
      const flip = (x) => { x.add("kitsu:1"); x.remove("kitsu:1"); };
      let from = at;
      if (what === "in a call") { once(w, () => true, (x) => { from = x.now(); flip(x); }); setup(w); await w.runTo(at + 10_000); assert.ok(from > at); }
      else if (what === "in a hold") { setup(w); await w.runTo(15 * MIN + 10_000); from = w.now(); assert.ok(refused); flip(w); }
      else flip(w);
      await w.runTo(from + 30_000);
      assert.equal(w.deletes.length, 0, `${service}, ${what}: deleted within 30 s`);
      if (started) w.progress("kitsu:1");
      await w.runTo(3 * HOUR);
      const name = `${service}: queued again and taken out ${what}${started ? ", its progress 30 s later" : ""}`;
      if (started) kept(w, name); else deletedOnce(w, name, from, 1.5 * MIN);
      assert.ok(started || w.deletes[0]?.[1] >= from + MIN, `${name}: a minute at least`);
      passed += 1;
    }
  }
}
// The same for the second service of a pass: it goes by the Queue as it is when
// its half begins, not as it was when the pass did, minutes before.
for (const started of [true, false]) {
  const w = await world({ service: "both", cost: (svc) => (svc === "anilist" ? 5_000 : 90_000) });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  w.add("kitsu:50");
  const did = once(w, (svc) => svc === "anilist", (x) => x.add("kitsu:1"));
  await w.runTo(5 * MIN + 10_000);
  assert.ok(did());
  const from = w.now();
  assert.ok(from > 6 * MIN + 30_000, "Simkl's call has ended");
  w.remove("kitsu:1");
  await w.runTo(from + 30_000);
  assert.equal(w.deletes.length, 0, "both, back in the Queue in AniList's half: deleted within 30 s");
  if (started) w.progress("kitsu:1");
  await w.runTo(3 * HOUR);
  const name = `both: back in the Queue in AniList's half, taken out after Simkl's${started ? ", its progress 30 s later" : ""}`;
  if (started) kept(w, name); else deletedOnce(w, name, from, 4 * MIN);
  passed += 1;
}
// The removal's bounded wait is over while a failed ask still backs off: it is
// asked once more, before the removal and in the same pass. Never sooner,
// however often the Queue changes meanwhile.
for (const service of ["anilist", "simkl"]) {
  for (const [fails, num, busy] of [[3, 1], [3, 8], [99, 8], [3, 1, true], [99, 8, true]]) {
    const w = await world({ service, entry: { "kitsu:2": num }, answer: (k, nth) => (k === "kitsu:2" && nth <= fails ? "failed" : "ok") });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.add("kitsu:2");
    w.leave("kitsu:2", "watched");
    w.remove("kitsu:1");
    for (let i = 1; busy && i <= 25; i += 1) { await w.runTo(5 * MIN + i * 20_000); w.add(`kitsu:${50 + i}`); }
    await w.runTo(3 * HOUR);
    const name = `${service}: ${fails} failed asks${busy ? ", a busy Queue" : ""} (${num === 1 ? "same" : "unrelated"})`;
    if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 10.5 * MIN);
    assert.equal(w.asks.length, 4, `${name}: asked ${w.asks.length} times`);
    passed += 1;
  }
}
// Started while the first half of a long pass runs, behind 60 newer titles whose
// details never come: however long their loads take, it gets its turn and is
// asked before the removal.
for (const [what, act] of [["started, still queued", (w) => w.progress("kitsu:2")], ["marked", (w) => w.leave("kitsu:2", "watched")]]) {
  for (const cost of [12_000, 20_000]) {
    for (const num of [1, 8]) {
      const w = await world({ service: "both", cost, entry: { "kitsu:2": num }, answer: (k, n, svc, item) => (k === "kitsu:2" ? needsHints(k, n, svc, item) : byDetails(k, n, svc, item)), load: (id) => ({ ms: id === "kitsu:2" ? 300 : Infinity, found: id === "kitsu:2" }) });
      w.add("kitsu:1");
      await w.runTo(5 * MIN);
      w.remove("kitsu:1");
      w.add("kitsu:2", ...bareIds("anilist", 60));
      const did = once(w, () => true, act);
      await w.runTo(HOUR);
      assert.ok(did());
      const name = `both: ${what} in the first half of a pass, calls of ${cost / 1000} s (${num === 1 ? "same" : "unrelated"})`;
      if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 5.5 * MIN);
      passed += 1;
    }
  }
}
// The load begins with the first service's wait, not after the second one's
// calls: those take longer than the wait here.
for (const num of [1, 8]) {
  const w = await world({ service: "both", cost: (svc) => (svc === "anilist" ? 500 : 20_000), entry: { "kitsu:2": num }, answer: (k, n, svc, item) => (k === "kitsu:2" ? needsHints(k, n, svc, item) : byDetails(k, n, svc, item)), load: (id) => ({ ms: id === "kitsu:2" ? 5_500 : Infinity, found: id === "kitsu:2" }) });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.add("kitsu:2", ...bareIds("anilist", 200));
  w.leave("kitsu:2", "watched");
  w.remove("kitsu:1");
  await w.runTo(HOUR);
  const name = `both: Simkl's calls outlast the wait for details (${num === 1 ? "same" : "unrelated"})`;
  if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 6.5 * MIN);
  passed += 1;
}
// Started during Simkl's half, 60 loads that never end already running: it joins
// them at the front.
for (const num of [1, 8]) {
  const w = await world({ service: "both", cost: (svc) => (svc === "anilist" ? 500 : 40_000), entry: { "kitsu:2": num }, answer: (k, n, svc, item) => (k === "kitsu:2" ? needsHints(k, n, svc, item) : byDetails(k, n, svc, item)), load: (id) => ({ ms: id === "kitsu:2" ? 5_500 : Infinity, found: id === "kitsu:2" }) });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.add("kitsu:2", ...bareIds("anilist", 60));
  w.remove("kitsu:1");
  const did = once(w, (svc) => svc === "simkl", (x) => x.leave("kitsu:2", "watched"));
  await w.runTo(HOUR);
  assert.ok(did());
  const name = `both: marked during Simkl's half, 60 loads running (${num === 1 ? "same" : "unrelated"})`;
  if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 6 * MIN);
  passed += 1;
}
// Another account during AniList's call: the titles it found wanting are the old
// account's, and nothing is loaded for them.
{
  const w = await world({ service: "both", cost: 2_000, answer: byDetails, load: () => ({ ms: 300, found: true }) });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  w.add(...bareIds("anilist", 60));
  const did = once(w, (svc) => svc === "anilist", (x) => { x.conn.scope = "y"; x.connChanged(); });
  await w.runTo(HOUR);
  assert.ok(did());
  assert.deepEqual([w.fetches.length, w.deletes.length], [0, 0], "another account in AniList's call: nothing loaded, nothing deleted");
  passed += 1;
}
// A started title only Simkl needs details for is loaded before the 60 queued
// ones AniList needs them for.
for (const num of [1, 8]) {
  const w = await world({ service: "both", cost: 500, entry: { "tmdb:2": num }, answer: byDetails, load: (id) => ({ ms: id === "tmdb:2" ? 300 : Infinity, found: id === "tmdb:2" }) });
  w.add("kitsu:1", "kitsu:3");
  await w.runTo(5 * MIN);
  w.add("tmdb:2", ...bareIds("anilist", 60));
  w.leave("tmdb:2", "watched");
  w.remove("kitsu:3", "kitsu:1");
  await w.runTo(HOUR);
  w.deletes = w.deletes.filter(([n]) => n !== 3); // the one that keeps AniList waiting
  const name = `both: started, only Simkl needs its details, behind 60 of AniList's (${num === 1 ? "same" : "unrelated"})`;
  if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 5.5 * MIN);
  passed += 1;
}
// Nor once per pass while a removal past the bound waits for details: a title
// whose ask fails is asked when the wait begins, when its backoff ends, and at
// the end.
for (const service of ["anilist", "simkl"]) {
  let held = false;
  const w = await world({
    service, load: () => ({ ms: Infinity, found: false }), answer: (k, n, svc, item) => (k === "kitsu:2" ? "failed" : byDetails(k, n, svc, item)),
    down: (_svc, _n, action) => { if (held || action.remove.length === 0) return false; held = true; return service === "simkl" ? w.now() + HOUR : "quota"; },
  });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(30 * MIN);
  assert.ok(held);
  w.add("kitsu:2");
  w.leave("kitsu:2", "watched");
  w.add(...bareIds(service, 100));
  while (w.asks.length === 0 && w.now() < 2 * HOUR) await w.runTo(w.now() + 1_000);
  const from = w.now();
  for (let i = 0; i < 15; i += 1) { await w.runTo(from + i * 6_000); w.add(`kitsu:${50 + i}`); }
  await w.runTo(5 * HOUR);
  deletedOnce(w, `${service}: a failing ask in the wait past the bound`, from, 2.5 * MIN);
  assert.ok(w.asks.length <= 3, `${service}: asked ${w.asks.length} times in the wait past the bound`);
  passed += 1;
}
// Once: a removal refused again after that wait does not get another one.
{
  let holds = 0;
  let until = 0;
  const w = await world({
    service: "simkl", load: () => ({ ms: Infinity, found: false }),
    down: (_svc, _n, action) => { if (action.remove.length === 0 || holds === 3) return false; holds += 1; until = w.now() + HOUR; return until; },
  });
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(6 * MIN + 10_000);
  for (let i = 0; i < 400; i += 1) w.add(`tmdb:${100 + i}`);
  await w.runTo(6 * HOUR);
  assert.equal(holds, 3);
  deletedOnce(w, "Simkl: refused three times", until, 15_000);
  assert.ok((w.deletes[0]?.[1] ?? Infinity) <= 6 * MIN + 10_000 + 3 * HOUR + 2.5 * MIN, `one wait in three holds: ${((w.deletes[0]?.[1] ?? Infinity) / MIN).toFixed(1)} min`);
  passed += 1;
}
// Offline for a moment, at any point of a title's load: it was not tried, so
// it is loaded again and asked before the removal goes out.
for (const service of ["anilist", "simkl"]) {
  const two = svcIds[service];
  for (const at of [4_100, 5_200, 6_900]) {
    for (const back of [200, 2_500, 20_000]) {
      for (const num of [1, 8]) {
        const w = await world({ service, entry: { [two]: num }, answer: needsHints, load: (_id, type, x) => ({ ms: 1000, found: x.online && type === "movie" && !x.blip }) });
        w.add("kitsu:1", two);
        await w.runTo(5 * MIN);
        w.remove("kitsu:1");
        await w.runTo(5 * MIN + at);
        const loading = w.fetches.length;
        assert.ok(loading > 0, `${at}: it loads by then`);
        w.online = false;
        // What was asked while offline comes back empty, whenever it does.
        w.blip = true;
        await w.runTo(5 * MIN + at + back);
        w.online = true;
        await w.runTo(5 * MIN + Math.max(at + back, 7_050));
        w.blip = false;
        await w.runTo(HOUR);
        const name = `${service}: offline ${back} ms, ${at} ms after the title left (${num === 1 ? "same" : "unrelated"})`;
        if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 2 * MIN);
        if (at < 6_000) assert.ok(w.fetches.length > loading, `${name}: loaded again`);
        passed += 1;
      }
    }
  }
}
// A load that ends between the offline state and its event: not tried either.
for (const service of ["anilist", "simkl"]) {
  const two = svcIds[service];
  const w = await world({ service, entry: { [two]: 1 }, answer: needsHints, load: (_id, type, x) => ({ ms: 1000, found: x.online && type === "movie" }) });
  w.offlineLag = 50;
  w.add("kitsu:1", two);
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(5 * MIN + 4_980);
  assert.deepEqual(w.fetches.map((f) => [f.type, f.at]), [["series", 5 * MIN + 4_000]]);
  w.online = false;
  await w.runTo(5 * MIN + 7_000);
  w.online = true;
  await w.runTo(HOUR);
  kept(w, `${service}: its load ends just before the offline event`);
  passed += 1;
}
// A title whose details land in the very call it is started in is asked as a
// started one; as a queued one it holds nothing any more.
for (const service of ["anilist", "simkl"]) {
  const w = await world({ service, cost: 1_000, answer: needsHints });
  const id = svcIds[service];
  w.add("kitsu:1", id);
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(6 * MIN + 2_000);
  once(w, () => true, (x) => { x.cacheDetail(id, "series"); x.progress(id); });
  w.add("kitsu:61");
  await w.runTo(HOUR);
  deletedOnce(w, `${service}: its details land in the call it is started in`, 5 * MIN, 1.5 * MIN);
  passed += 1;
}
// And late in a long list: the last title of a chunk is loaded again too, it
// does not wait for the next thing to wake a pass.
for (const service of ["anilist", "simkl"]) {
  const two = svcIds[service];
  const w = await world({ service, entry: { [two]: 1 }, answer: needsHints, load: (id, type) => ({ ms: id === two ? 1_000 : 2_000, found: id === two && type === "movie" }) });
  w.add("kitsu:1", two, ...bareIds(service, 36));
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  const load = () => w.fetches.filter((f) => f.id === two).length;
  for (let at = 5 * MIN; load() === 0; at += 500) await w.runTo(at);
  assert.ok(w.now() > 6 * MIN + 10_000, `${service}: it loads after the pass that ends the grace`);
  await w.runTo(w.now() + 200);
  w.online = false;
  await w.runTo(w.now() + 1_000);
  w.online = true;
  await w.runTo(HOUR);
  kept(w, `${service}: offline for a second at the end of a chunk`);
  passed += 1;
}
// A title queued or started a minute and a half into the wait, its details not
// loaded, behind 60 that never answer: it gets the time to be asked too, though
// its own load outlasts the first one's wait. And one whose details no addon has
// is asked by the type its library row gives it, which came with its start.
for (const service of ["anilist", "simkl"]) {
  const two = svcIds[service];
  for (const [what, first, act] of [
    ["queued and marked", false, (w) => { w.add(two); w.leave(two, "watched"); }],
    ["queued", false, (w) => w.add(two)],
    ["queued all along, marked", true, (w) => w.leave(two, "watched")],
  ]) {
    for (const num of [1, 8]) {
      const w = await world({ service, entry: { [two]: num }, answer: needsHints, load: (id) => ({ ms: id === two ? 5_500 : Infinity, found: id === two }) });
      w.add("kitsu:1", ...(first ? [two] : []), ...bareIds(service, 60));
      await w.runTo(5 * MIN);
      w.remove("kitsu:1");
      await w.runTo(6 * MIN + 38_000);
      assert.equal(w.deletes.length, 0);
      act(w);
      await w.runTo(HOUR);
      const name = `${service}: ${what} at the end of the wait (${num === 1 ? "same" : "unrelated"})`;
      if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 3.5 * MIN);
      passed += 1;
    }
  }
  // Each removal has its own wait: the second one, 80 s after the first, does
  // not end with the first one's.
  let w = await world({ service, entry: { [two]: 3 }, answer: (k, n, svc, item) => (k === "kitsu:3" ? "ok" : needsHints(k, n, svc, item)), load: (id) => ({ ms: id === two ? 500 : Infinity, found: id === two }) });
  w.add("kitsu:1", "kitsu:3", two, ...bareIds(service, 75));
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(6 * MIN + 20_000);
  w.remove("kitsu:3");
  await w.runTo(HOUR);
  assert.deepEqual(w.deletes.map(([e]) => e), [1], `${service}: a second removal during the first one's wait`);
  // A hold that began after the wait did, with more than one chunk to load: the
  // title's turn comes only after it, and so does the removal's.
  for (const num of [1, 8]) {
    w = await world({ service, entry: { [two]: num }, answer: (k, n, svc, item) => (k === "kitsu:50" ? (n === 1 ? "failed" : "ok") : needsHints(k, n, svc, item)), load: () => ({ ms: 300, found: true }) });
    w.add("kitsu:1", two, ...bareIds(service, 60));
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    w.add("kitsu:50");
    await w.runTo(HOUR);
    const name = `${service}: held with its details still to load (${num === 1 ? "same" : "unrelated"})`;
    if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, 11.7 * MIN);
    passed += 1;
  }
  passed += 1;
}
for (const num of [3, 8]) {
  const w = await world({ service: "simkl", entry: { "tmdb:2": num }, cost: 1_000 });
  w.add("kitsu:1", "kitsu:3", "tmdb:2");
  await w.runTo(5 * MIN);
  w.remove("kitsu:1");
  await w.runTo(10 * MIN);
  w.remove("kitsu:3");
  await w.runTo(11 * MIN + 2_000);
  once(w, () => true, (x) => x.progress("tmdb:2"));
  w.add("kitsu:60");
  await w.runTo(HOUR);
  assert.deepEqual(w.deletes.map(([e]) => e), num === 3 ? [1] : [1, 3], `Simkl: a tmdb title no addon knows, started in the call (${num === 3 ? "same" : "unrelated"})`);
  passed += 1;
}
// Details that land for a title already tried, during a call of the pass the
// removal is due in: the next pass can ask, so the removal waits for it.
for (const service of ["anilist", "simkl"]) {
  const two = svcIds[service];
  for (const num of [3, 8]) {
    const w = await world({ service, entry: { [two]: num }, cost: 1_000, answer: (k, n, svc, item) => (k === two ? needsHints(k, n, svc, item) : "ok"), load: () => ({ ms: 300, found: false }) });
    w.add("kitsu:1", "kitsu:3", two);
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    await w.runTo(10 * MIN);
    assert.deepEqual([w.deletes.length, w.fetches.length], [1, 3]);
    w.remove("kitsu:3");
    await w.runTo(11 * MIN + 2_000);
    once(w, () => true, (x) => x.cacheDetail(two, "series"));
    w.add("kitsu:60");
    await w.runTo(HOUR);
    const name = `${service}: tried before, its details land in the call (${num === 3 ? "same" : "unrelated"})`;
    assert.deepEqual(w.deletes.map(([e]) => e), num === 3 ? [1] : [1, 3], name);
    if (num !== 3) assert.ok((w.deletes[1]?.[1] ?? Infinity) - 10 * MIN <= 1.5 * MIN, `${name}: the removal waited ${(((w.deletes[1]?.[1] ?? Infinity) - 10 * MIN) / MIN).toFixed(2)} min`);
    passed += 1;
  }
}
// The second id is queued a minute into a wait for another title's details, and
// the calls are slow: it gets the time to have its own loaded, the removal does
// not go out at the end of the first wait. `late`: it is queued during a call,
// so the pass knows nothing of it. One whose details nobody has, or never come,
// holds an unrelated removal for its own load only.
for (const service of ["anilist", "simkl", "both"]) {
  for (const late of [false, true]) {
    for (const [what, num, found, ms] of [["same", 1, true, 1_500], ["unrelated", 8, true, 1_500], ["unrelated, no details anywhere", 8, false, 1_500], ["unrelated, its details never come", 8, false, Infinity]]) {
      const two = service === "simkl" ? "tmdb:2" : "kitsu:2";
      const bare = service === "simkl" ? "tmdb:50" : "kitsu:50";
      const w = await world({
        service, entry: { [two]: num }, cost: 15_000, load: (id) => (id === two ? { ms, found } : { ms: 0, found: false }),
        answer: (k, _n, svc, item) => (svc === "anilist" && (k === two || k === bare) && !item.title ? "unmatched" : "ok"),
      });
      w.add("kitsu:1", bare);
      await w.runTo(5 * MIN);
      w.remove("kitsu:1");
      await w.runTo(6 * MIN);
      if (late) once(w, () => true, (x) => x.add(two)); else w.add(two);
      w.add(...Array.from({ length: service === "simkl" ? 200 : 100 }, (_, i) => `kitsu:${100 + i}`));
      await w.runTo(HOUR);
      const name = `${service}: queued late in the wait${late ? ", in a call" : ""}, slow calls (${what})`;
      if (num === 1) kept(w, name); else deletedOnce(w, name, 5 * MIN, service === "both" ? 5 * MIN : 4 * MIN);
      passed += 1;
    }
  }
}
// And with fast calls: titles that need their details and keep coming, one every
// 20 s, do not add up to a longer wait.
for (const service of ["anilist", "simkl"]) {
  for (const load of [() => ({ ms: 500, found: true }), () => ({ ms: 0, found: false }), () => ({ ms: Infinity, found: false })]) {
    const w = await world({ service, answer: needsHints, load });
    w.add("kitsu:1");
    await w.runTo(5 * MIN);
    w.remove("kitsu:1");
    for (const id of bareIds(service, 30)) { w.add(id); await w.runTo(w.now() + 20_000); }
    await w.runTo(HOUR);
    deletedOnce(w, `${service}: a title that needs its details every 20 s`, 5 * MIN, 2 * MIN);
    passed += 1;
  }
}
// Nothing of Aura's is on the list yet, and a started title is remembered for as
// long as a queued one can still make its entry: one whose answer is owed, or
// whose details are missing. And a pass the account changed under asked nothing
// of that: it read the other account's Queue.
for (const service of ["anilist", "simkl"]) {
  for (const why of ["its answer is owed", "its details are missing", "another account during the call"]) {
    for (const num of [1, 8]) {
      const [one, two] = service === "simkl" ? ["tmdb:1", "kitsu:2"] : ["kitsu:1", "kitsu:2"];
      const no = service === "simkl" ? "failed" : "deferred";
      const w = await world({
        service, entry: { [two]: num },
        answer: (k, nth, svc, item) => {
          if (k === "kitsu:61") return "ok";
          if (k === two) return nth <= (why === "another account during the call" ? 2 : 1) ? no : "ok";
          if (why !== "its details are missing") return nth <= 2 ? no : "ok";
          return svc === "anilist" && !item.title ? "unmatched" : "ok";
        },
      });
      if (why !== "its details are missing") w.cacheDetail(one, "series");
      w.add(one, two);
      await w.runTo(MIN);
      const leave = (x) => {
        x.leave(two, "watched");
        if (why !== "another account during the call") return;
        x.queue.clear();
        x.conn.scope = "y";
        x.connChanged();
      };
      // (In the call that asks `one` again: nothing is made in it.)
      if (why === "another account during the call") once(w, () => true, leave); else leave(w);
      await w.runTo(40 * MIN);
      if (why === "another account during the call") {
        assert.equal(w.conn.scope, "y", `${service}: the account changed in a call`);
        w.queue.add(one);
        w.conn.scope = "x";
        w.connChanged();
        await w.runTo(90 * MIN);
      }
      w.cacheDetail(one, "series");
      w.add("kitsu:61");
      await w.runTo(3 * HOUR);
      assert.deepEqual(w.creates.map(([k]) => k), [one, "kitsu:61"]);
      const name = `${service}: started before the entry was made, ${why} (${num === 1 ? "same" : "unrelated"})`;
      assert.ok(w.lists[service].has(1), `${name}: the first id made the entry`);
      w.remove(one);
      await w.runTo(5 * HOUR);
      if (num === 1) kept(w, name); else deletedOnce(w, name, 3 * HOUR, 2 * MIN);
      passed += 1;
    }
  }
}
// A second id that left the Queue unanswered and unstarted is still known when it
// is marked later: also when no removal was pending yet (it left first, or in a
// pass that had looked already) and when the service itself was held meanwhile.
for (const service of ["anilist", "simkl"]) {
  const two = service === "simkl" ? "tmdb:2" : "kitsu:2";
  for (const how of ["it left a minute earlier", "both left during a long pass"]) {
    for (const [num, mark] of [[1, true], [1, false], [8, true]]) {
      const inPass = how !== "it left a minute earlier";
      const w = await world({
        service, entry: { [two]: num }, cost: inPass ? 2_500 : 500,
        answer: (k, _n, svc, item) => (svc === "anilist" && k === two && !item.title ? "unmatched" : "ok"),
        load: () => ({ ms: 300, found: true }),
      });
      w.add("kitsu:1", two);
      await w.runTo(5 * MIN);
      if (inPass) {
        let left = false;
        w.during = () => { if (!left && w.now() >= 5 * MIN + 6_000) { left = true; w.remove("kitsu:1", two); } };
        w.add(...Array.from({ length: 200 }, (_, i) => `kitsu:${1000 + i}`));
        await w.runTo(5 * MIN + 48_000);
        assert.ok(left, "they left in a call");
      } else {
        w.remove(two);
        await w.runTo(6 * MIN);
        w.remove("kitsu:1");
        await w.runTo(6 * MIN + 20_000);
      }
      if (mark) w.leave(two, "watched");
      await w.runTo(HOUR);
      const name = `${service}: ${how}, ${mark ? "then marked" : "never marked"} (${num === 1 ? "same" : "unrelated"})`;
      if (num === 1 && mark) kept(w, name); else deletedOnce(w, name, 5 * MIN, 4 * MIN);
      passed += 1;
    }
  }
}
for (const mark of [true, false]) {
  let hold = false;
  const w = await world({
    service: "both", entry: { "tmdb:2": 1 }, cost: 500, load: () => ({ ms: 300, found: true }),
    down: (svc) => { if (svc !== "simkl" || !hold) return false; hold = false; return w.now() + HOUR; },
  });
  w.add("kitsu:1", "tmdb:2");
  await w.runTo(5 * MIN);
  hold = true;
  w.add("kitsu:50");
  await w.runTo(6 * MIN);
  w.remove("kitsu:1", "tmdb:2");
  await w.runTo(15 * MIN);
  if (mark) w.leave("tmdb:2", "watched");
  await w.runTo(3 * HOUR);
  assert.deepEqual(w.deletes.map(([, , svc]) => svc), mark ? ["anilist"] : ["anilist", "simkl"], `Simkl held, ${mark ? "marked" : "never marked"} meanwhile`);
  passed += 1;
}
// A Fix match pick set or cleared after AniList said what a started title is:
// the old answer does not count, it is asked again with the pick.
for (const queued of [true, false]) {
  for (const [what, before, after, stays] of [["set", null, 1, true], ["changed", 5, 1, true], ["cleared", 5, null, true], ["left alone", 5, 5, false]]) {
    let picks = new Map(before === null ? [] : [["kitsu:2", before]]);
    let changed = () => {};
    const stubs = globalThis.__stubs;
    const saved = { ...stubs };
    Object.assign(stubs, {
      getAnilistMatchesWire: () => ({ e: Object.fromEntries([...picks].map(([k, a]) => [`${k}:1`, { a }])), x: {} }),
      getAnilistPick: (id) => (picks.has(id) ? { a: picks.get(id) } : null),
      subscribeAnilistMatches: (f) => { changed = f; return () => {}; },
      isPick: (e) => typeof e?.a === "number",
      splitMatchKey: (k) => ({ rootId: k.slice(0, k.lastIndexOf(":")) }),
    });
    // The automatic match names entry 1 only where the pick is cleared.
    const w = await world({ service: "anilist", entry: { "kitsu:2": what === "cleared" ? 1 : 7 }, cost: 500 });
    const invoke = stubs.invoke;
    stubs.invoke = async (cmd, arg) => {
      const out = await invoke(cmd, arg);
      for (const item of arg.action.add) {
        const row = out.results.find((r) => r.key === item.key);
        if (item.anilistId != null && row) row.anilistId = item.anilistId;
      }
      return out;
    };
    w.add("kitsu:1", "kitsu:9");
    await w.runTo(5 * MIN);
    w.progress("kitsu:2");
    w.add("kitsu:2");
    await w.runTo(10 * MIN);
    if (!queued) w.remove("kitsu:2");
    w.remove("kitsu:9");
    await w.runTo(20 * MIN);
    const first = w.asks.length;
    assert.ok(first > 0, "the unrelated removal asked what it is");
    picks = new Map(after === null ? [] : [["kitsu:2", after]]);
    changed();
    await w.runTo(30 * MIN);
    w.deletes.length = 0;
    w.remove("kitsu:1");
    await w.runTo(HOUR);
    const name = `a pick ${what} for a started title${queued ? "" : " out of the Queue"}`;
    assert.deepEqual(w.deletes.map(([n]) => n), stays ? [] : [1], name);
    assert.equal(w.asks.length > first, stays, `${name}: asked again`);
    Object.assign(stubs, saved);
    passed += 1;
  }
}
// Simkl signed out or its Queue sync off, its daily limit (learned elsewhere)
// over while AniList's calls still run: that wakes no pass for it.
for (const off of ["signed out", "switched off"]) {
  const w = await world({ service: "both", cost: (svc) => (svc === "anilist" ? 6_000 : 1_000), down: (svc) => (svc === "simkl" && off === "signed out" ? "signed_out" : false) });
  w.conn.simklQueueSync = off === "signed out";
  w.add("kitsu:1");
  await w.runTo(5 * MIN);
  globalThis.__stubs.simklQuotaUntil = () => w.t0 + 5 * MIN + 10_000;
  w.add(...Array.from({ length: 60 }, (_, i) => `kitsu:${100 + i}`));
  const before = w.passes;
  await w.runTo(HOUR);
  globalThis.__stubs.simklQuotaUntil = () => 0;
  assert.deepEqual([w.lists.anilist.size, w.passes - before], [61, 1], `Simkl ${off}: one pass for one change`);
  passed += 1;
}
assert.deepEqual(broken, [], "a pass failed");
console.log(`check-listSyncRemovals: ${passed} cases passed`);
process.exit(0);
