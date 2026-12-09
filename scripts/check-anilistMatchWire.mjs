// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for src/anilistMatchWire.ts (the AniList match-pick
// store's stored / synced shape and merge) and the per-account scope swap of
// src/anilistMatches.ts.
//
//   node --experimental-strip-types scripts/check-anilistMatchWire.mjs
//
// anilistMatches.ts imports the wire module without an extension and React
// for its hook, so a resolve hook adds `.ts` and stubs React; `window` and
// `localStorage` are in-memory fakes. Nothing here touches the network.

import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react") {
      return {
        url: "data:text/javascript,export function useSyncExternalStore(){return 0}",
        shortCircuit: true,
      };
    }
    if (specifier.startsWith("./") && !/\.[a-z]+$/i.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

// ---- browser fakes (installed before anilistMatches.ts loads) -------------

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};
const events = [];
const listeners = new Map();
globalThis.window = {
  dispatchEvent: (e) => {
    // The persist event is a local save status (fired on every save), not a
    // change signal: the change-event assertions below ignore it.
    if (e.type !== "aura:anilist-matches-persist") events.push(e.type);
    for (const fn of listeners.get(e.type) ?? []) fn(e);
    return true;
  },
  addEventListener: (t, fn) => {
    if (!listeners.has(t)) listeners.set(t, new Set());
    listeners.get(t).add(fn);
  },
  removeEventListener: (t, fn) => { listeners.get(t)?.delete(fn); },
};
if (typeof globalThis.CustomEvent === "undefined") {
  globalThis.CustomEvent = class CustomEvent extends Event {
    constructor(type, init) { super(type); this.detail = init?.detail; }
  };
}

const W = await import("../src/anilistMatchWire.ts");
const M = await import("../src/anilistMatches.ts");

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`FAIL ${name}`);
    throw e;
  }
}

const DAY = 86_400_000;
const pick = (a, at, t = "Title", m = null) => ({ a, m, t, at });

// ---- merge ----------------------------------------------------------------

test("newest wins", () => {
  const older = { k: pick(1, 100) };
  const newer = { k: pick(2, 200) };
  assert.equal(W.mergeEntries(older, newer).k.a, 2);
  assert.equal(W.mergeEntries(newer, older).k.a, 2);
  // A newer pick beats an older clear and the other way round.
  assert.equal(W.mergeEntries({ k: { cleared: 100 } }, { k: pick(3, 200) }).k.a, 3);
  assert.deepEqual(W.mergeEntries({ k: pick(3, 100) }, { k: { cleared: 200 } }).k, { cleared: 200 });
  // Keys only on one side survive.
  const m = W.mergeEntries({ x: pick(1, 1) }, { y: pick(2, 2) });
  assert.deepEqual(Object.keys(m).sort(), ["x", "y"]);
});

test("tie: a clear wins", () => {
  assert.deepEqual(W.mergeEntries({ k: pick(5, 100) }, { k: { cleared: 100 } }).k, { cleared: 100 });
  assert.deepEqual(W.mergeEntries({ k: { cleared: 100 } }, { k: pick(5, 100) }).k, { cleared: 100 });
});

test("tie: two picks take the higher anilist id", () => {
  assert.equal(W.mergeEntries({ k: pick(5, 100) }, { k: pick(9, 100) }).k.a, 9);
  assert.equal(W.mergeEntries({ k: pick(9, 100) }, { k: pick(5, 100) }).k.a, 9);
});

test("an empty or unreadable side erases nothing", () => {
  const e = { "tt1:0": pick(1, 10) };
  assert.deepEqual(W.mergeEntries(e, W.fromWire(null)), e);
  assert.deepEqual(W.mergeEntries(W.fromWire("garbage"), e), e);
  assert.deepEqual(W.mergeEntries({}, e), e);
});

// ---- prune ----------------------------------------------------------------

test("a tombstone older than 180 days is pruned", () => {
  const now = 400 * DAY;
  const out = W.pruneEntries({
    old: { cleared: now - 181 * DAY },
    young: { cleared: now - 179 * DAY },
    ancientPick: pick(1, 1),
  }, now);
  assert.ok(!("old" in out));
  assert.ok("young" in out);
  assert.ok("ancientPick" in out);
});

test("at 2001 entries the tombstones go first", () => {
  const now = 10 * DAY;
  const e = {};
  for (let i = 0; i < 1000; i++) e[`p${i}:1`] = pick(i + 1, 1000 + i);
  for (let i = 0; i < 1001; i++) e[`c${i}:1`] = { cleared: 5000 + i };
  const out = W.pruneEntries(e, now);
  assert.equal(Object.keys(out).length, 2000);
  assert.ok(!("c0:1" in out), "oldest tombstone dropped");
  assert.ok("c1:1" in out);
  for (let i = 0; i < 1000; i++) assert.ok(`p${i}:1` in out, "every pick kept");
});

test("1001 live picks drop the oldest", () => {
  const e = {};
  for (let i = 0; i < 1001; i++) e[`p${i}:1`] = pick(i + 1, 1000 + i);
  const out = W.pruneEntries(e, 10 * DAY);
  assert.equal(Object.keys(out).length, 1000);
  assert.ok(!("p0:1" in out));
  assert.ok("p1000:1" in out);
});

test("prune returns a new object and keeps a small map as is", () => {
  const e = { "tt1:0": pick(1, 10), "tt2:1": { cleared: 20 } };
  const out = W.pruneEntries(e, 30);
  assert.notEqual(out, e);
  assert.deepEqual(out, e);
});

// ---- validation -----------------------------------------------------------

test("fromWire drops bad rows", () => {
  const good = pick(137662, 50, "Release that Witch", 62927);
  const out = W.fromWire({
    v: 1,
    e: {
      "tt40370555:1": good,
      "bad1:1": { a: -1, m: null, t: "x", at: 1 },
      "bad2:1": { a: 1.5, m: null, t: "x", at: 1 },
      "bad3:1": { a: 1, t: 5, at: 1 },
      "bad4:1": "x",
      "bad5:1": 5,
      "bad6:1": null,
      "bad7:1": [],
      "bad8:1": { a: 1, m: -2, t: "x", at: 1 },
      "bad9:1": { a: 1, m: null, t: "x" },
      "bad10:1": { cleared: -5 },
      "bad11:1": { cleared: "x" },
      "": pick(1, 1),
      "nocolon": pick(1, 1),
      "tt5:1": { cleared: 40 },
    },
  });
  assert.deepEqual(Object.keys(out).sort(), ["tt40370555:1", "tt5:1"]);
  assert.deepEqual(out["tt40370555:1"], good);
  assert.deepEqual(out["tt5:1"], { cleared: 40 });
});

test("fromWire tolerates garbage and caps a long title", () => {
  assert.deepEqual(W.fromWire(null), {});
  assert.deepEqual(W.fromWire(undefined), {});
  assert.deepEqual(W.fromWire([]), {});
  assert.deepEqual(W.fromWire("x"), {});
  assert.deepEqual(W.fromWire({ v: 1 }), {});
  assert.deepEqual(W.fromWire({ v: 1, e: [] }), {});
  const out = W.fromWire({ v: 1, e: { "tt1:0": { a: 1, m: null, t: "y".repeat(500), at: 5 } } });
  assert.equal(out["tt1:0"].t.length, 120);
  // A missing mal id reads as null.
  const noM = W.fromWire({ v: 1, e: { "tt1:0": { a: 1, t: "x", at: 5 } } });
  assert.equal(noM["tt1:0"].m, null);
});

test("toWire round-trips", () => {
  const e = { "tt1:0": pick(1, 10, "A", 7), "kitsu:5:0": { cleared: 20 } };
  const w = W.toWire(e);
  assert.equal(w.v, 1);
  assert.deepEqual(W.fromWire(JSON.parse(JSON.stringify(w))), e);
});

// ---- keys -----------------------------------------------------------------

test("matchKey normalizes the root and the season", () => {
  assert.equal(W.matchKey("tt40370555:1:3", 1), "tt40370555:1");
  assert.equal(W.matchKey("kitsu:50563", null), "kitsu:50563:0");
  assert.equal(W.matchKey("kitsu:50563:4", 1), "kitsu:50563:1");
  assert.equal(W.matchKey("tt0903747", 0), "tt0903747:0");
  assert.equal(W.matchKey("tt0903747", null), "tt0903747:0");
  assert.equal(W.matchKey("tt0903747:2:5", 2), "tt0903747:2");
  assert.equal(W.matchKey("mal:1535:3", 1), "mal:1535:1");
});

// ---- the store: per-account scope ----------------------------------------

test("an account switch never shows the previous account's picks", () => {
  M.setAnilistMatchesScope("user-aaaaaaaaaaaa");
  M.setAnilistPick("tt40370555:1:3", 1, { anilistId: 137662, malId: 62927, title: "Release that Witch" });
  assert.equal(M.getAnilistPick("tt40370555", 1)?.a, 137662);
  assert.deepEqual(M.findPickByAnilistId(137662), { rootId: "tt40370555", season: 1 });
  assert.ok(store.has("aura:anilist-matches:user-aaaaaaaaaaaa"));

  M.setAnilistMatchesScope("user-bbbbbbbbbbbb");
  assert.equal(M.getAnilistPick("tt40370555", 1), null);
  assert.equal(M.findPickByAnilistId(137662), null);
  assert.deepEqual(M.getAnilistMatchesWire(), { v: 1, e: {} });

  M.setAnilistMatchesScope("guest");
  assert.equal(M.getAnilistPick("tt40370555", 1), null);

  M.setAnilistMatchesScope("user-aaaaaaaaaaaa");
  assert.equal(M.getAnilistPick("tt40370555", 1)?.a, 137662);
});

test("a clear writes a tombstone that beats the pick", () => {
  M.setAnilistMatchesScope("user-cccccccccccc");
  M.setAnilistPick("kitsu:50563", null, { anilistId: 11, malId: null, title: "X" });
  const v0 = M.getAnilistMatchesVersion();
  M.clearAnilistPick("kitsu:50563", null);
  assert.ok(M.getAnilistMatchesVersion() > v0);
  assert.equal(M.getAnilistPick("kitsu:50563", null), null);
  const e = M.getAnilistMatchesWire().e;
  assert.ok("cleared" in e["kitsu:50563:0"]);
  // Re-picking right after the clear wins over it.
  M.setAnilistPick("kitsu:50563", null, { anilistId: 12, malId: null, title: "Y" });
  assert.equal(M.getAnilistPick("kitsu:50563", null)?.a, 12);
});

test("a cloud apply merges, and only a push apply schedules a push", () => {
  M.setAnilistMatchesScope("user-dddddddddddd");
  M.setAnilistPick("tt1", null, { anilistId: 1, malId: null, title: "One" });
  events.length = 0;
  M.replaceAnilistMatchesFromWire({ v: 1, e: { "tt2:1": pick(2, 10) } }, { push: false });
  // The local pick is kept (newer than nothing), the cloud one is added.
  assert.equal(M.getAnilistPick("tt1", null)?.a, 1);
  assert.equal(M.getAnilistPick("tt2", 1)?.a, 2);
  // The local pick was not in what came in, so this apply must push it.
  assert.ok(events.includes(M.ANILIST_MATCHES_CHANGED_EVENT));
  events.length = 0;
  M.replaceAnilistMatchesFromWire(M.getAnilistMatchesWire(), { push: false });
  assert.deepEqual(events, [M.ANILIST_MATCHES_REHYDRATED_EVENT]);
  events.length = 0;
  M.replaceAnilistMatchesFromWire(M.getAnilistMatchesWire(), { push: true });
  assert.deepEqual(events, [M.ANILIST_MATCHES_CHANGED_EVENT]);
});

// ---- the store: backup restore merge --------------------------------------

test("a restore merges a snapshot pick, and a newer live pick survives it", () => {
  const scope = "user-eeeeeeeeeeee";
  M.setAnilistMatchesScope(scope);
  M.setAnilistPick("tt9", 1, { anilistId: 900, malId: null, title: "Live" });
  events.length = 0;
  // The snapshot holds an OLDER pick for the same key plus one the live map lacks.
  M.mergeAnilistMatchesFromBackup({ v: 1, e: { "tt9:1": pick(9, 5), "tt8:1": pick(8, 5) } }, scope);
  assert.equal(M.getAnilistPick("tt9", 1)?.a, 900, "the pick made after the snapshot wins");
  assert.equal(M.getAnilistPick("tt8", 1)?.a, 8, "the snapshot pick merges in");
  assert.deepEqual(events, [M.ANILIST_MATCHES_CHANGED_EVENT]);
  // It is persisted under the active scope's key.
  const stored = W.fromWire(JSON.parse(store.get(`aura:anilist-matches:${scope}`)));
  assert.equal(stored["tt8:1"].a, 8);
  assert.equal(stored["tt9:1"].a, 900);
});

test("a restore's older tombstone does not clear a live pick", () => {
  const scope = "user-ffffffffffff";
  M.setAnilistMatchesScope(scope);
  M.setAnilistPick("tt7", 2, { anilistId: 700, malId: null, title: "Kept" });
  events.length = 0;
  // Recent enough to survive the 180 day prune, older than the live pick.
  M.mergeAnilistMatchesFromBackup({ v: 1, e: { "tt7:2": { cleared: Date.now() - 60_000 } } }, scope);
  assert.equal(M.getAnilistPick("tt7", 2)?.a, 700);
  assert.deepEqual(events, [], "nothing changed, so no event");
});

test("an empty or invalid snapshot emits nothing", () => {
  const scope = "user-ffffffffffff";
  M.setAnilistMatchesScope(scope);
  const v0 = M.getAnilistMatchesVersion();
  const before = JSON.stringify(M.getAnilistMatchesWire());
  events.length = 0;
  for (const bad of [null, undefined, "garbage", 5, [], {}, { v: 1 }, { v: 1, e: {} }, { v: 1, e: { "x:1": "bad" } }]) {
    M.mergeAnilistMatchesFromBackup(bad, scope);
  }
  assert.deepEqual(events, []);
  assert.equal(M.getAnilistMatchesVersion(), v0);
  assert.equal(JSON.stringify(M.getAnilistMatchesWire()), before);
});

test("a restore that adds emits the change event once; a repeat emits nothing", () => {
  const scope = "user-ffffffffffff";
  M.setAnilistMatchesScope(scope);
  const snap = { v: 1, e: { "tt6:1": pick(6, 5, "Six") } };
  events.length = 0;
  M.mergeAnilistMatchesFromBackup(snap, scope);
  assert.deepEqual(events, [M.ANILIST_MATCHES_CHANGED_EVENT]);
  assert.equal(M.getAnilistPick("tt6", 1)?.a, 6);
  events.length = 0;
  const v1 = M.getAnilistMatchesVersion();
  M.mergeAnilistMatchesFromBackup(snap, scope);
  assert.deepEqual(events, []);
  assert.equal(M.getAnilistMatchesVersion(), v1);
});

test("a restore for another scope touches only that scope's stored key", () => {
  const active = "user-ffffffffffff";
  const other = "user-999999999999";
  M.setAnilistMatchesScope(active);
  const otherKey = `aura:anilist-matches:${other}`;
  store.set(otherKey, JSON.stringify({ v: 1, e: { "tt4:1": pick(4, 5) } }));
  const activeKey = `aura:anilist-matches:${active}`;
  const activeStored = store.get(activeKey);
  const liveBefore = JSON.stringify(M.getAnilistMatchesWire());
  const v0 = M.getAnilistMatchesVersion();
  events.length = 0;
  M.mergeAnilistMatchesFromBackup({ v: 1, e: { "tt3:1": pick(3, 5) } }, other);
  assert.deepEqual(events, []);
  assert.equal(M.getAnilistMatchesVersion(), v0);
  assert.equal(JSON.stringify(M.getAnilistMatchesWire()), liveBefore);
  assert.equal(M.getAnilistPick("tt3", 1), null, "the live map is untouched");
  assert.equal(store.get(activeKey), activeStored);
  const otherStored = W.fromWire(JSON.parse(store.get(otherKey)));
  assert.equal(otherStored["tt3:1"].a, 3);
  assert.equal(otherStored["tt4:1"].a, 4, "the other scope's own pick is kept");
  // Switching to that account shows the merged picks.
  M.setAnilistMatchesScope(other);
  assert.equal(M.getAnilistPick("tt3", 1)?.a, 3);
  assert.equal(M.getAnilistPick("tt4", 1)?.a, 4);
});

console.log(`anilistMatchWire: ${passed} cases passed`);
