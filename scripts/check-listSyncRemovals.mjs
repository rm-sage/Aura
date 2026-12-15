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
 *  title match hints then. `other`: an unrelated id queued with that change,
 *  its metadata never cached. `leaves`: `second` leaves the Queue 5 min after
 *  the change, "started" (library progress) or marked "watched" by hand.
 *  `answer(key, ask, now, call, svc, item)` is "ok",
 *  "deferred", "failed" or "unmatched" for the `ask`th time `svc` is asked for
 *  `key`. Runs 3 h on the module's own timers, then takes `second` out too.
 *  Returns the deletes of each phase ([entry, ms after the Queue change, svc])
 *  and each service's waiting count 4 min after the change. */
async function twoIds({
  service, second = "kitsu:2", backlog = 0, lead = 4 * MIN, gap = null, fresh = 0, cost = 0,
  cached = Infinity, hints = true, other = null, leaves = null, answer,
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
  const entryOf = (key) => (key === second ? 1 : Number(key.slice(6)));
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
    // As the real one: a tt id alone says neither movie nor show.
    simklItemFor: (id, _type, detail) => (id.startsWith("tt") && !detail ? null : { kind: "anime", ids: {} }),
  });
  const code = `${built.outputFiles[0].text}\n// run ${++runs}`;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  mod.startListSync({ getManualScope: () => "user-x", getLibrary: () => library });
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
  ["Simkl: a tt id, metadata cached 5 min later", { service: "simkl", second: "tt2", gap: 0, cached: 5 * MIN, answer: byTitle }],
  ["Simkl: a tt id queued 12 min before, metadata cached 5 min later", { service: "simkl", second: "tt2", gap: -12 * MIN, cached: 5 * MIN, answer: byTitle }],
  ["Both on: a tt id, metadata cached 5 min later", { service: "both", second: "tt2", gap: 0, cached: 5 * MIN, answer: byTitle }],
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
  ["Simkl: started", [1], { ...uncached, service: "simkl", other: "tt500", leaves: "started" }],
  ["Simkl: marked watched", [1], { ...uncached, service: "simkl", other: "tt500", leaves: "watched" }],
  ["Both on: started", [0, 1], { ...uncached, service: "both", other: "tt500", leaves: "started" }],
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
// Metadata that never comes: the removal waits out its hold and no longer,
// with nothing but that hold to wake the pass. While it waits it counts once
// (and on Simkl so does the title itself).
for (const [service, second, waiting] of [["anilist", "kitsu:2", 1], ["simkl", "tt2", 2]]) {
  for (const gap of [0, -12 * MIN]) {
    const r = await twoIds({ service, second, gap, answer: byTitle });
    const what = `${service}: metadata never cached, queued ${gap / -MIN} min before`;
    assert.deepEqual(r.swap.map(([n]) => n), [1], `${what}: the removal goes out once`);
    const wait = r.swap[0][1];
    assert.ok(wait >= 10 * MIN && wait <= 11 * MIN, `${what}: the removal waited ${(wait / MIN).toFixed(1)} min`);
    assert.equal(r.waiting[service], waiting, `${what}: the waiting count`);
    passed += 1;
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
console.debug = debug;
console.log(`check-listSyncRemovals: ${passed} cases passed`);
process.exit(0);
