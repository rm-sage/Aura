// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for when the user's Fix match pick applies:
//   - src/pickOverride.ts: AIOMetadata's exact season AniList id beats it;
//   - src/anilistMatches.ts `getTargetPick`, and its readers src/skipCour.ts and
//     src/pickSend.ts: which key an episode reads, with or without a season;
//   - src/pickSend.ts: when a send loads the title's episode list, and how often;
//   - a list that cannot be loaded while a season 1 pick waits for it: the row is
//     refused in a bulk run (src/scrobbleRun.ts, the Simkl batch included), a
//     skip (src/skipActions.ts) and History, and the skip chain
//     (src/skipCour.ts) and the AniSkip menu (src/AniSkipMenu.tsx, bundled with
//     a stand-in for React) name no AniSkip entry;
//   - src/App.tsx: its live stamp effect, cut out and run, loads that list again;
//   - src/skipCour.ts: a split check that fails never lets a pick through, and
//     which cour the Next-Up theme prefetch asks for after one.
//
//   node --experimental-strip-types scripts/check-pickOverride.mjs
//
// React, the Tauri call, the meta cache and the toast host are stubbed; every
// other module is the real one. Nothing here touches the network.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const stub = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react") return stub("export function useSyncExternalStore(){return 0} export function useEffect(){}");
    if (specifier === "./AppToast") return stub("export const showAppToast = (...args) => { globalThis.__toasts.push(args); };");
    if (specifier === "@tauri-apps/api/core") {
      return stub("export const invoke = (cmd, args) => globalThis.__invoke(cmd, args);");
    }
    if (specifier === "./metaCache") {
      return stub("export const peekCachedDetailById = (id) => globalThis.__details.get(id) ?? null;"
        + "export const getMetaDetailFallback = (...args) => globalThis.__loadDetail(...args);");
    }
    if (specifier.startsWith("./") && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context);
    return next(specifier, context);
  },
});

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
};
globalThis.window = { dispatchEvent: () => true, addEventListener() {}, removeEventListener() {} };
/** Every toast raised, as `[message, options]`. */
globalThis.__toasts = [];
/** The meta cache's details by root id (pickSend.ts reads it). */
globalThis.__details = new Map();
/** Every detail a send loaded (`[addons, type, root]`), and what it answers. */
let loads = [];
let loadReply = () => null;
globalThis.__loadDetail = async (...args) => { loads.push(args); return loadReply(...args); };
/** The History file, which the sends write to and the marks read the size of:
 *  empty, and every append kept in `historyRows`. */
const historyRows = [];
const historyFile = ({ action }) => {
  if (action.op === "append") historyRows.push(...action.entries);
  return { entries: [...historyRows], verified: true };
};
/** Modules call this as they load (scrobbleRun.ts clears its run flag). */
globalThis.__invoke = async (cmd, args) => (cmd === "history_store" ? historyFile(args) : null);

const { seasonHasSharedAnilistId, pickOverriddenByExactId } = await import("../src/pickOverride.ts");
const M = await import("../src/anilistMatches.ts");
const Cour = await import("../src/skipCour.ts");
const { nextEpisodeCour, resolveSkipCour, skipCourPick } = Cour;
const Send = await import("../src/pickSend.ts");
const { historyEntryForSend, providePickSendAddons, sendPickPair } = Send;
/** What one bulk run remembers between its rows. */
const newMemo = () => Send.newSendMemo?.() ?? new Map();
const { cancelScrobbleRun, startScrobbleRun } = await import("../src/scrobbleRun.ts");
const { isIneligible, isScrobbled } = await import("../src/scrobbledStore.ts");
const { markEpisodesSkipped } = await import("../src/skipActions.ts");
(await import("../src/historyStore.ts")).getHistory();
const ADDONS = [{ url: "https://addon.test" }];
providePickSendAddons?.(() => ADDONS);

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`not ok - ${name}\n    ${String(e.message).split("\n").join("\n    ")}`);
  }
}

const v = (season, anilist_id) => ({ season, anilist_id });

/** Runs `fn` on a clock of its own: whenever nothing else can go on, the next
 *  timer fires and the time moves to it. Answers what `fn` did, the time it
 *  took, and how many timers it left running. */
async function onClock(fn) {
  const real = [globalThis.setTimeout, globalThis.clearTimeout, Date.now];
  const t0 = Date.now();
  let now = t0;
  let seq = 0;
  const timers = new Map();
  globalThis.setTimeout = (f, ms = 0) => { timers.set(++seq, { f, at: now + ms }); return seq; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  Date.now = () => now;
  try {
    let out;
    fn().then((value) => { out = { value }; }, (error) => { out = { error }; });
    for (let idle = 0; !out;) {
      await new Promise((r) => setImmediate(r));
      if (out) break;
      let next = null;
      for (const [id, t] of timers) if (next == null || t.at < timers.get(next).at) next = id;
      if (next == null) {
        if (++idle > 5) throw new Error("stuck: nothing left to wait for");
        continue;
      }
      idle = 0;
      const { f, at } = timers.get(next);
      timers.delete(next);
      now = Math.max(now, at);
      f();
    }
    if (out.error) throw out.error;
    return { value: out.value, ms: now - t0, left: timers.size };
  } finally {
    [globalThis.setTimeout, globalThis.clearTimeout, Date.now] = real;
  }
}

await check("one id on every video of the season is exact", () => {
  assert.equal(seasonHasSharedAnilistId([v(1, 5), v(1, 5), v(2, 9)], 1), true);
});

await check("a split cour (two ids) is not exact", () => {
  assert.equal(seasonHasSharedAnilistId([v(1, 5), v(1, 6)], 1), false);
});

await check("one video without an id is not exact", () => {
  assert.equal(seasonHasSharedAnilistId([v(1, 5), v(1, null)], 1), false);
});

await check("no videos, or none in the season, is not exact", () => {
  assert.equal(seasonHasSharedAnilistId([], 1), false);
  assert.equal(seasonHasSharedAnilistId(null, 1), false);
  assert.equal(seasonHasSharedAnilistId([v(2, 9)], 1), false);
});

await check("a video with no season counts as season 0", () => {
  assert.equal(seasonHasSharedAnilistId([v(null, 3)], 0), true);
});

await check("nothing cached leaves the pick alone", () => {
  assert.equal(pickOverriddenByExactId(null, 1), false);
  assert.equal(pickOverriddenByExactId({ media_type: "series" }, 1), false);
});

await check("a movie's pick always stands", () => {
  assert.equal(pickOverriddenByExactId({ media_type: "movie", videos: [v(1, 5)] }, 0), false);
});

await check("a title-level pick on a series reads season 1", () => {
  assert.equal(pickOverriddenByExactId({ media_type: "series", videos: [v(1, 5), v(1, 5)] }, 0), true);
  assert.equal(pickOverriddenByExactId({ media_type: "series", videos: [v(1, 5), v(1, null)] }, 0), false);
});

await check("a season pick reads its own season", () => {
  assert.equal(pickOverriddenByExactId({ media_type: "series", videos: [v(1, 5), v(2, 7)] }, 2), true);
  assert.equal(pickOverriddenByExactId({ media_type: "series", videos: [v(1, 5), v(2, null)] }, 2), false);
});

// ---- which pick a played or sent episode reads -----------------------------

let scopes = 0;
/** A fresh account holding only these picks (`[root, season, anilistId, malId]`). */
function picks(...rows) {
  M.setAnilistMatchesScope(`user-${++scopes}`);
  for (const [root, season, a, m = null] of rows) {
    M.setAnilistPick(root, season, { anilistId: a, malId: m, title: "T" });
  }
  globalThis.__details.clear();
  loads = [];
  loadReply = () => null;
}
const SHOW = "kitsu:500";
/** An episode of an addon that sends episode numbers and no season, as the
 *  Detail page hands it to the player. */
const ep = (n, over = {}) => ({
  id: `${SHOW}:${n}`, series_id: SHOW, media_type: "series", season: undefined, episode_num: n, ...over,
});
const noSeasons = [v(null, null), v(null, null)];
const withSeasons = [v(1, null), v(null, null)];
/** The three readers, as one answer each: live stamp, skip paths, sends. */
async function readers(target, videos) {
  const { value: pair } = await onClock(() => sendPickPair({
    id: target.id, parentId: target.series_id, mediaType: target.media_type,
    season: target.season, episode: target.media_type === "movie" ? null : target.episode_num,
  }, videos));
  return [
    M.getTargetPick?.(target, videos)?.a ?? null,
    skipCourPick(target, videos)?.a ?? null,
    typeof pair === "string" ? pair : pair?.anilistId ?? null,
  ];
}
/** `skip_detect` cour replies; anything else resolves nothing. */
const courReply = (reply) => {
  globalThis.__invoke = async (cmd, args) => {
    if (cmd === "skip_detect" && args.action.op === "cour") return typeof reply === "function" ? reply() : reply;
    return null;
  };
};
const NOT_SPLIT = { result: "cour", split: false, mal_id: null, episode: null, not_ready: false };
const SPLIT = { result: "cour", split: true, mal_id: 222, episode: 1, not_ready: false };
courReply(NOT_SPLIT);

await check("an episode with no season reads the season 1 pick the Detail page saves", async () => {
  picks([SHOW, 1, 77, 7]);
  assert.deepEqual(await readers(ep(3), noSeasons), [77, 77, 77]);
  const cour = await resolveSkipCour(ep(3), { videos: noSeasons }, { log: false });
  assert.equal(cour.malId, 7);
  assert.equal(cour.malSource, "user-match");
  assert.equal(cour.episodeNum, 3);
});

await check("a title-level pick still answers an episode with no season, after season 1's", async () => {
  picks([SHOW, null, 70]);
  assert.deepEqual(await readers(ep(3), noSeasons), [70, 70, 70]);
  picks([SHOW, null, 70], [SHOW, 1, 77]);
  assert.deepEqual(await readers(ep(3), noSeasons), [77, 77, 77]);
});

await check("an episode with a season reads that season only", async () => {
  picks([SHOW, null, 70], [SHOW, 1, 77], [SHOW, 2, 78]);
  assert.deepEqual(await readers(ep(3, { season: 2 })), [78, 78, 78]);
  assert.deepEqual(await readers(ep(3, { season: 3 })), [null, null, null]);
});

await check("Specials never take a pick", async () => {
  picks([SHOW, null, 70], [SHOW, 1, 77], ["tt5", null, 70], ["tt5", 1, 77]);
  assert.deepEqual(await readers(ep(3, { season: 0 })), [null, null, null]);
  // The season in an IMDb-keyed id counts when the addon sends none.
  assert.deepEqual(await readers(ep(3, { id: "tt5:0:3", series_id: "tt5" })), [null, null, null]);
});

await check("with no season sent, an IMDb-keyed id names it, never season 1 for a later one", async () => {
  picks(["tt5", 1, 77], ["tt5", 2, 78]);
  assert.deepEqual(await readers(ep(3, { id: "tt5:2:3", series_id: "tt5" })), [78, 78, 78]);
  picks(["tt5", 1, 77]);
  assert.deepEqual(await readers(ep(3, { id: "tt5:2:3", series_id: "tt5" })), [null, null, null]);
  // A title-level pick keeps answering an episode with no season sent.
  picks(["tt5", null, 70]);
  assert.deepEqual(await readers(ep(3, { id: "tt5:2:3", series_id: "tt5" })), [70, 70, 70]);
  // Not in a show that lists seasons, as in Queue sync.
  assert.deepEqual(await readers(ep(3, { id: "tt5:2:3", series_id: "tt5" }), withSeasons), [null, null, null]);
});

await check("an extra with no season, in a show that lists seasons, is not season 1", async () => {
  picks([SHOW, 1, 77]);
  assert.deepEqual(await readers(ep(3), withSeasons), [null, null, null]);
});

await check("nor the title level there: the Detail page can no longer clear that pick", async () => {
  picks([SHOW, null, 70]);
  assert.deepEqual(await readers(ep(3), withSeasons), [null, null, null]);
  picks([SHOW, null, 70], [SHOW, 1, 77]);
  assert.deepEqual(await readers(ep(3), withSeasons), [null, null, null]);
});

await check("with no episode list an episode with no season is never season 1, and its send is refused", async () => {
  for (const none of [null, undefined, []]) {
    picks([SHOW, 1, 77, 7]);
    assert.deepEqual(await readers(ep(8), none), [null, null, "unknown"]);
    // A title-level pick beside it is no answer for a send: a loaded list
    // gives the season 1 pick or none, never that one.
    picks([SHOW, null, 70], [SHOW, 1, 77]);
    assert.deepEqual(await readers(ep(8), none), [70, 70, "unknown"]);
    // On its own it still answers.
    picks([SHOW, null, 70]);
    assert.deepEqual(await readers(ep(8), none), [70, 70, 70]);
  }
});

await check("the AniSkip menu, with the cached list gone: the season 1 pick App stamped with it", () => {
  const stamped = (a) => ep(8, { anilist_id: a, anilist_episode: 8, anilist_from_pick: true });
  picks([SHOW, 1, 77, 7]);
  for (const none of [null, undefined, []]) {
    assert.equal(skipCourPick(stamped(77), none)?.m, 7);
    // Nothing stamped, or the video's own pair: nobody has judged the pick.
    assert.equal(skipCourPick(ep(8), none), null);
    assert.equal(skipCourPick({ ...stamped(77), anilist_from_pick: undefined }, none), null);
  }
  // A list in hand decides by itself.
  assert.equal(skipCourPick(stamped(77), withSeasons), null);
  // The stamp outlives the pick: one changed or cleared since is not brought back.
  picks([SHOW, 1, 78, 8]);
  assert.equal(skipCourPick(stamped(77), null), null);
  M.clearAnilistPick(SHOW, 1);
  assert.equal(skipCourPick(stamped(78), null), null);
  // Stamped from the title level (App had no list either): still that one.
  picks([SHOW, null, 70], [SHOW, 1, 77]);
  assert.equal(skipCourPick(stamped(70), null)?.a, 70);
  assert.equal(skipCourPick(stamped(77), null)?.a, 77);
  const menu = readFileSync(new URL("../src/AniSkipMenu.tsx", import.meta.url), "utf8");
  assert.ok(/skipCourPick\(activeTarget, /.test(menu));
});

// ---- the episode list a send loads -----------------------------------------

/** A History row of a show whose addon sends episode numbers and no season. */
const row = (n, over = {}) => ({
  id: `${SHOW}:${n}`, parent_id: SHOW, media_type: "series", name: "T", episode: n,
  played_at: "2026-12-15T00:00:00.000Z", ...over,
});
const sent = async (entry, memo) => {
  const e = await historyEntryForSend(entry, memo);
  if (!e) return "refused";
  return e.anilist_id == null ? null : [e.anilist_id, e.anilist_episode];
};

await check("a History row with no season loads the episode list, then decides", async () => {
  picks([SHOW, 1, 77]);
  loadReply = () => ({ videos: noSeasons });
  assert.deepEqual(await sent(row(8)), [77, 8]);
  assert.deepEqual(loads, [[ADDONS, "series", SHOW]]);
  picks([SHOW, null, 70], [SHOW, 1, 77]);
  loadReply = () => ({ videos: withSeasons });
  assert.equal(await sent(row(8)), null);
});

/** Every way a title's list cannot be had. A meta that names the title and
 *  lists nothing says no more about seasons than no answer at all. */
const noList = {
  "no answer": () => null,
  "a failure": () => { throw new Error("offline"); },
  "a meta with no videos": () => ({ name: "T", mal_id: 9, videos: [] }),
};

await check("a list that cannot be loaded: the cached one, else the row is not sent", async () => {
  for (const [what, reply] of Object.entries(noList)) {
    picks([SHOW, 1, 77]);
    loadReply = reply;
    assert.equal((await onClock(() => sent(row(8)))).value, "refused", what);
    globalThis.__details.set(SHOW, { videos: noSeasons });
    assert.deepEqual((await onClock(() => sent(row(8)))).value, [77, 8], what);
    picks([SHOW, null, 70], [SHOW, 1, 77]);
    loadReply = reply;
    assert.equal((await onClock(() => sent(row(8)))).value, "refused", what);
    // Nothing but a title-level pick: it stands, as the live stamp has it.
    picks([SHOW, null, 70]);
    loadReply = reply;
    assert.deepEqual((await onClock(() => sent(row(8)))).value, [70, 8], what);
  }
});

await check("a first load that fails is tried again, past the cached miss", async () => {
  for (const fails of [1, 2]) {
    picks([SHOW, 1, 77]);
    let n = 0;
    loadReply = () => (++n <= fails ? null : { videos: noSeasons });
    const { value, ms, left } = await onClock(() => sent(row(8)));
    assert.deepEqual(value, [77, 8]);
    // getMetaDetail keeps a miss for 90 s: only a zero age asks the addon.
    assert.deepEqual(loads.map((a) => a[3]?.maxAgeMs), [undefined, ...Array(fails).fill(0)]);
    assert.ok(ms < 20_000, `took ${ms} ms`);
    assert.equal(left, 0);
  }
});

await check("a load that never answers is given up on, and no timer outlives an answer", async () => {
  picks([SHOW, 1, 77]);
  loadReply = () => new Promise(() => {});
  const { value, ms, left } = await onClock(() => sent(row(8)));
  assert.deepEqual([value, ms, left], ["refused", 20_000, 0]);
  loadReply = () => ({ videos: noSeasons });
  const next = await onClock(() => sent(row(8)));
  assert.deepEqual([next.value, next.ms, next.left], [[77, 8], 0, 0]);
});

await check("an account change while the list loads: the row keeps the picks it was sent with", async () => {
  // The other account's season 1 pick, its title-level one, or none.
  for (const other of [[SHOW, 1, 999], [SHOW, null, 999], null]) {
    for (const [videos, want] of [[noSeasons, [77, 8]], [null, "refused"], [withSeasons, null]]) {
      picks([SHOW, null, 70], [SHOW, 1, 77]);
      loadReply = () => {
        M.setAnilistMatchesScope(`user-${++scopes}`);
        if (other) M.setAnilistPick(other[0], other[1], { anilistId: other[2], malId: null, title: "T" });
        return videos && { videos };
      };
      assert.deepEqual((await onClock(() => sent(row(8)))).value, want);
    }
  }
});

await check("a bulk run loads each title's list once", async () => {
  picks([SHOW, 1, 77], ["kitsu:600", 1, 88]);
  loadReply = () => ({ videos: noSeasons });
  const memo = newMemo();
  // One by one (the AniList rows), then all at once (the Simkl batch).
  for (const n of [1, 2, 3]) assert.equal((await sent(row(n), memo))?.[0], 77);
  const batch = await Promise.all([4, 5, 6].map((n) => sent(row(n), memo)));
  assert.deepEqual(batch.map((p) => p?.[0]), [77, 77, 77]);
  assert.equal(loads.length, 1);
  await Promise.all([1, 2].map((n) => sent(row(n, { id: `kitsu:600:${n}`, parent_id: "kitsu:600" }), memo)));
  assert.equal(loads.length, 2);
});

await check("a dead title costs a run one wait, however many rows it has", async () => {
  for (const reply of [() => null, () => new Promise(() => {})]) {
    picks([SHOW, 1, 77]);
    loadReply = reply;
    const memo = newMemo();
    const { value, ms, left } = await onClock(async () => {
      const got = new Set();
      for (let n = 1; n <= 250; n++) got.add(String(await sent(row(n), memo)));
      for (const p of await Promise.all(Array.from({ length: 250 }, (_, i) => sent(row(i + 251), memo)))) got.add(String(p));
      return [...got];
    });
    assert.deepEqual(value, ["refused"]);
    assert.ok(ms <= 20_000, `took ${ms} ms`);
    assert.ok(loads.length <= 3, `${loads.length} loads`);
    assert.equal(left, 0);
  }
});

await check("a title-level pick alone never waits for a second try: it answers with no list", async () => {
  picks([SHOW, null, 70]);
  const memo = newMemo();
  const { value, ms } = await onClock(async () => {
    const got = [];
    for (let n = 1; n <= 3; n++) {
      got.push((await sent(row(n), memo))?.[0]);
      await new Promise((r) => setTimeout(r, 120_000));
    }
    return got;
  });
  assert.deepEqual([value, ms, loads.length], [[70, 70, 70], 360_000, 1]);
});

await check("later in the same run the title is asked again, a bounded number of times", async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  picks([SHOW, 1, 77]);
  const memo = newMemo();
  let up = false;
  loadReply = () => (up ? { videos: noSeasons } : null);
  const { value } = await onClock(async () => {
    const first = await sent(row(1), memo);
    up = true;
    await wait(120_000);
    return [first, await sent(row(2), memo)];
  });
  assert.deepEqual(value, ["refused", [77, 2]]);
  // Down for good: the loads stop, however long the run goes on.
  picks([SHOW, 1, 77]);
  loadReply = () => null;
  const dead = newMemo();
  await onClock(async () => {
    for (let n = 1; n <= 40; n++) {
      assert.equal(await sent(row(n), dead), "refused");
      await wait(120_000);
    }
  });
  assert.ok(loads.length <= 9, `${loads.length} loads`);
});

await check("only a row whose season is unknown, with a pick to place, loads a list", async () => {
  picks([SHOW, null, 70], [SHOW, 1, 77], ["tt5", null, 50], ["tt5", 2, 52], ["tt6", null, 60]);
  assert.deepEqual(await sent(row(8, { season: 1 })), [77, 8]);
  assert.equal(await sent(row(8, { season: 0 })), null);
  assert.deepEqual(await sent(row(3, { id: "tt5:2:3", parent_id: "tt5" })), [52, 3]);
  assert.deepEqual(await sent(row(3, { id: "tt5:4:3", parent_id: "tt5" })), [50, 3]);
  assert.deepEqual(await sent({ ...row(1), id: "tt6", parent_id: undefined, media_type: "movie", episode: undefined }), [60, 1]);
  assert.equal(await sent(row(8, { id: "kitsu:9:8", parent_id: "kitsu:9" })), null);
  assert.deepEqual(await sent(row(8, { anilist_id: 5, anilist_episode: 8 })), [5, 8]);
  assert.equal(loads.length, 0);
});

// ---- the sends themselves --------------------------------------------------

const DEAD = "kitsu:600";
const deadRow = (n) => row(n, { id: `${DEAD}:${n}`, parent_id: DEAD, name: "Dead" });
/** The rows each command was sent, and Simkl's answers by row id. */
const commands = { anilist: [], simkl: [] };
let simklStatus = () => "added";
/** Two shows with a season 1 pick: SHOW's list loads, DEAD's never does. */
function twoShows() {
  picks([SHOW, 1, 77], [DEAD, 1, 88]);
  loadReply = (_addons, _type, root) => (root === SHOW ? { videos: noSeasons } : null);
  commands.anilist = [];
  commands.simkl = [];
  simklStatus = () => "added";
  globalThis.__invoke = async (cmd, args) => {
    if (cmd === "scrobble_history_anilist") { commands.anilist.push(args); return "ok"; }
    if (cmd === "scrobble_history_simkl") {
      commands.simkl.push(args.items);
      return args.items.map((i) => ({ id: i.id, played_at: i.playedAt, status: simklStatus(i.id), message: "m" }));
    }
    if (cmd === "history_store") return historyFile(args);
    if (cmd === "skip_detect") return NOT_SPLIT;
    return null;
  };
}
let runs = 0;
async function run(work) {
  const scope = `run-${++runs}`;
  const { value: summary, ms, left } = await onClock(() => startScrobbleRun(scope, work, "test"));
  return { scope, summary, ms, left };
}

await check("a bulk run: a refused AniList row fails with a message, unsent and unmarked", async () => {
  twoShows();
  const work = [deadRow(1), row(8), deadRow(2)].map((entry) => ({ entry, service: "anilist" }));
  const { scope, summary } = await run(work);
  assert.deepEqual(commands.anilist.map((a) => [a.id, a.anilistId, a.anilistEpisode]), [[`${SHOW}:8`, 77, 8]]);
  assert.deepEqual([summary.ok, summary.failed, summary.cancelled], [1, 2, false]);
  assert.equal(summary.firstError, `Dead: ${Send.PICK_LIST_FAILED}`);
  assert.ok(Send.PICK_LIST_FAILED.length > 20 && !Send.PICK_LIST_FAILED.includes("[permanent]"));
  for (const n of [1, 2]) {
    assert.equal(isScrobbled(scope, "anilist", deadRow(n).id, deadRow(n).played_at), false);
    assert.equal(isIneligible(scope, "anilist", deadRow(n).id), false);
  }
  assert.equal(isScrobbled(scope, "anilist", row(8).id, row(8).played_at), true);
  // The next run tries them again.
  loadReply = () => ({ videos: noSeasons });
  const again = await run(work.filter((w) => w.entry.name === "Dead"));
  assert.deepEqual([again.summary.ok, again.summary.failed], [2, 0]);
  assert.deepEqual(commands.anilist.slice(1).map((a) => a.anilistId), [88, 88]);
});

await check("a bulk run: 500 rows of one dead title take one wait, not 500 and not their pacing", async () => {
  twoShows();
  loadReply = () => new Promise(() => {});
  const rows = Array.from({ length: 250 }, (_, i) => deadRow(i + 1));
  const { summary, ms, left } = await run([
    ...rows.map((entry) => ({ entry, service: "anilist" })),
    ...rows.map((entry) => ({ entry, service: "simkl" })),
  ]);
  assert.deepEqual([commands.anilist.length, commands.simkl.length], [0, 0]);
  assert.deepEqual([summary.ok, summary.failed], [0, 500]);
  assert.ok(ms <= 25_000, `took ${ms} ms`);
  assert.equal(left, 0);
});

await check("the Simkl batch: a refused row is left out, and every answer marks its own row", async () => {
  twoShows();
  simklStatus = (id) => (id === `${SHOW}:9` ? "not_found" : id === `${SHOW}:10` ? "failed" : "added");
  const work = [deadRow(1), row(8), deadRow(2), row(9), row(10), row(11)].map((entry) => ({ entry, service: "simkl" }));
  const { scope, summary } = await run(work);
  assert.equal(commands.simkl.length, 1);
  assert.deepEqual(commands.simkl[0].map((i) => [i.id, i.anilistId]), [8, 9, 10, 11].map((n) => [`${SHOW}:${n}`, 77]));
  const marks = (is) => work.map(({ entry }) => Number(is(entry))).join("");
  assert.equal(marks((e) => isScrobbled(scope, "simkl", e.id, e.played_at)), "010001");
  assert.equal(marks((e) => isIneligible(scope, "simkl", e.id)), "000100");
  assert.deepEqual([summary.ok, summary.failed], [2, 4]);
  // All refused: nothing to send at all.
  const none = await run([{ entry: deadRow(1), service: "simkl" }]);
  assert.deepEqual([none.summary.ok, none.summary.failed, commands.simkl.length], [0, 1, 1]);
});

await check("a cancel ends a run that waits for a list at once, with nothing sent or failed", async () => {
  for (const service of ["anilist", "simkl"]) {
    twoShows();
    loadReply = () => new Promise(() => {});
    const { value, ms, left } = await onClock(() => {
      setTimeout(cancelScrobbleRun, 300);
      return startScrobbleRun(`cancel-${service}`, [deadRow(1), deadRow(2)].map((entry) => ({ entry, service })), "test");
    });
    assert.deepEqual([value.ok, value.failed, value.cancelled], [0, 0, true], service);
    assert.deepEqual([commands.anilist.length, commands.simkl.length], [0, 0], service);
    assert.ok(ms <= 400, `${service} took ${ms} ms`);
    assert.equal(left, 0);
  }
});

await check("a skip: a refused episode goes to no service, its History row stays, the others go", async () => {
  twoShows();
  globalThis.__toasts = [];
  const skipped = (root, n) => ({
    id: `${root}:${n}`, parentId: root, name: "T", mediaType: "series", season: null, episode: n,
    episodeTitle: null, poster: null, background: null, anilistId: null, anilistEpisode: null,
  });
  const skip = async (targets, over = {}) => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      await onClock(() => markEpisodesSkipped(targets, {
        userInitiated: true, autoScrobbleEnabled: true, scrobbleScope: "skip", services: ["simkl", "anilist"], ...over,
      }));
    } finally {
      console.warn = warn;
    }
  };
  await skip([skipped(DEAD, 31), skipped(DEAD, 32), skipped(SHOW, 31)]);
  assert.deepEqual(commands.anilist.map((a) => [a.id, a.anilistId]), [[`${SHOW}:31`, 77]]);
  assert.deepEqual(commands.simkl.map((b) => b.map((i) => i.id)), [[`${SHOW}:31`]]);
  assert.ok(historyRows.some((e) => e.id === `${DEAD}:31`), "the History row is the way to send it later");
  // Said once for the whole skip, with the title; nothing when all were sent,
  // or when nothing would have been.
  assert.equal(globalThis.__toasts.length, 1);
  const [message, options] = globalThis.__toasts[0];
  assert.ok(/^T: /.test(message) && /not scrobbled/.test(message) && /History/.test(message), message);
  assert.equal(options?.tone, "danger");
  await skip([skipped(SHOW, 32)]);
  await skip([skipped(DEAD, 33)], { userInitiated: false });
  await skip([skipped(DEAD, 34)], { services: [] });
  assert.equal(globalThis.__toasts.length, 1);
});

await check("History's own buttons say that a row was refused, and send and retire nothing", () => {
  const view = readFileSync(new URL("../src/views/HistoryView.tsx", import.meta.url), "utf8");
  const refusals = view.match(
    /const sendEntry = await historyEntryForSend\(entry\);\s+if \(!sendEntry\) \{\s+showAppToast\(PICK_LIST_FAILED,[^\n]*\);\s+return;\s+\}/g,
  );
  assert.equal(refusals?.length, 2);
  assert.equal(view.match(/historyEntryForSend\(/g).length, 2);
});

courReply(NOT_SPLIT);

await check("a movie reads the title-level pick only", async () => {
  const movie = { id: "tt6", series_id: "tt6", media_type: "movie" };
  picks(["tt6", null, 60], ["tt6", 1, 61]);
  assert.deepEqual(await readers(movie), [60, 60, 60]);
  picks(["tt6", 1, 61]);
  assert.deepEqual(await readers(movie), [null, null, null]);
});

await check("a title-level read (the Details tabs) never falls to season 1", () => {
  // animeExtras.ts asks season 1 itself, behind its own split check.
  picks([SHOW, 1, 77]);
  assert.equal(skipCourPick({ id: SHOW, season: undefined }, noSeasons), null);
  picks([SHOW, null, 70]);
  assert.equal(skipCourPick({ id: SHOW, season: undefined }, noSeasons)?.a, 70);
  // The title itself, not an extra: what its list holds changes nothing.
  assert.equal(skipCourPick({ id: SHOW, season: undefined }, [v(0, null)])?.a, 70);
});

await check("a season 1 read from the id keeps the exact id and split refusals", async () => {
  const t = ep(13, { id: "tt5:1:13", series_id: "tt5" });
  picks(["tt5", 1, 77]);
  assert.deepEqual((await readers(t, [v(1, 5), v(1, 5)])).slice(1), [null, null]);
  courReply(SPLIT);
  assert.equal((await readers(t, null))[2], null, "a split season's send takes no pick");
  courReply(NOT_SPLIT);
  assert.equal((await readers(t, null))[2], 77);
});

// ---- the skip paths with no episode list -----------------------------------

/** The commands asked. The automatic match answers MAL 999 to every one. */
let asked = [];
function automatic() {
  asked = [];
  globalThis.__invoke = async (cmd) => {
    asked.push(cmd);
    if (cmd === "skip_detect") return NOT_SPLIT;
    return cmd.startsWith("resolve_mal") ? 999 : null;
  };
}
const closed = { malId: null, malSource: null, courEpisode: null, laterSeasonTt: true, splitSeason: true };
const courOf = (cour) => Object.fromEntries(Object.keys(closed).map((k) => [k, cour[k]]));

await check("the skip chain with no list and a season 1 pick: no entry, and no automatic match", async () => {
  for (const [what, reply] of Object.entries(noList)) {
    for (const extra of [[], [[SHOW, null, 70, 6]]]) {
      picks([SHOW, 1, 77, 7], ...extra);
      automatic();
      loadReply = reply;
      const detail = what === "a failure" ? null : reply();
      const { value, ms, left } = await onClock(() => resolveSkipCour(ep(8), detail, { log: false }));
      assert.deepEqual(courOf(value), closed, what);
      assert.deepEqual(asked, [], what);
      assert.ok(ms <= 5_000, `${what}: took ${ms} ms`);
      assert.equal(left, 0);
    }
  }
  // One that never answers is not waited for long either.
  picks([SHOW, 1, 77, 7]);
  automatic();
  loadReply = () => new Promise(() => {});
  const hung = await onClock(() => resolveSkipCour(ep(8), null, { log: false }));
  assert.deepEqual([courOf(hung.value), hung.ms <= 5_000, hung.left], [closed, true, 0]);
});

await check("the skip chain loads the missing list, past a cached miss, and reads it whole", async () => {
  picks([SHOW, 1, 77, 7]);
  automatic();
  loadReply = (...a) => (a[3]?.maxAgeMs === 0 ? { videos: noSeasons } : null);
  const { value: match } = await onClock(() => resolveSkipCour(ep(8), null, { log: false }));
  assert.deepEqual([match.malId, match.malSource, match.episodeNum, match.splitSeason], [7, "user-match", 8, false]);
  // The video's own pair in it, and an extra of a show with seasons: the steps
  // run as they do when the detail was there from the start.
  loadReply = () => ({ videos: [{ id: `${SHOW}:8`, season: null, mal_id: 55, mal_episode: 2 }] });
  const { value: own } = await onClock(() => resolveSkipCour(ep(8), null, { log: false }));
  assert.deepEqual([own.malId, own.episodeNum], [55, 2]);
  loadReply = () => ({ videos: withSeasons });
  const { value: extra } = await onClock(() => resolveSkipCour(ep(8), null, { log: false }));
  assert.deepEqual([extra.malId, extra.malSource, extra.splitSeason], [999, null, false]);
});

await check("a list another page cached answers a failed load at once, for a send and the skip chain", async () => {
  picks([SHOW, 1, 77, 7]);
  automatic();
  loadReply = () => { throw new Error("offline"); };
  globalThis.__details.set(SHOW, { videos: noSeasons });
  const send = await onClock(() => sent(row(8)));
  assert.deepEqual([send.value, send.ms, loads.length], [[77, 8], 0, 1]);
  const { value: cour, ms } = await onClock(() => resolveSkipCour(ep(8), null, { log: false }));
  assert.deepEqual([cour.malId, cour.splitSeason, ms, loads.length], [7, false, 0, 2]);
});

await check("the skip chain without a season 1 pick: as before, and no load", async () => {
  for (const [rows, want] of [[[], 999], [[[SHOW, null, 70, 6]], 6], [[[SHOW, 2, 78, 8]], 999], [[[DEAD, 1, 88, 8]], 999]]) {
    picks(...rows);
    automatic();
    const cour = await resolveSkipCour(ep(8), null, { log: false });
    assert.deepEqual([cour.malId, cour.splitSeason, loads.length], [want, false, 0]);
  }
  // Nor with one, when the season or the list is known, or App's stamp answers.
  picks([SHOW, 1, 77, 7]);
  automatic();
  for (const [target, detail] of [
    [ep(8, { season: 1 }), null],
    [ep(8), { videos: noSeasons }],
    [ep(8, { anilist_id: 77, anilist_episode: 8, anilist_from_pick: true }), null],
  ]) assert.equal((await resolveSkipCour(target, detail, { log: false })).malId, 7);
  assert.equal(loads.length, 0);
});

// The real menu, opened once: a stand-in for React renders it a single time and
// then runs its effects. Every module it imports is named here; one that is not,
// or a name its stand-in does not have, fails the case.
const root = createRequire(new URL("../package.json", import.meta.url));
const esbuild = createRequire(root.resolve("vite"))("esbuild");
const menuBuild = await esbuild.build({
  entryPoints: [fileURLToPath(new URL("../src/AniSkipMenu.tsx", import.meta.url))],
  bundle: true, write: false, format: "esm", logLevel: "error", jsx: "automatic",
  plugins: [{
    name: "stub",
    setup(b) {
      b.onResolve({ filter: /.*/ }, (a) => (a.kind === "entry-point" ? null : { path: a.path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({
        contents: `module.exports = globalThis.__menuModule(${JSON.stringify(a.path)});`, loader: "js",
      }));
    },
  }],
});
let menuStates = [];
let menuEffects = [];
let menuFault = null;
const nothing = () => null;
const menuModules = {
  react: {
    useState: (init) => {
      const at = menuStates.push(typeof init === "function" ? init() : init) - 1;
      return [menuStates[at], (next) => { menuStates[at] = typeof next === "function" ? next(menuStates[at]) : next; }];
    },
    useMemo: (f) => f(),
    useCallback: (f) => f,
    useEffect: (f) => { menuEffects.push(f); },
  },
  "react/jsx-runtime": { jsx: nothing, jsxs: nothing, Fragment: "fragment" },
  "react-dom": { createPortal: nothing },
  "@tauri-apps/api/core": { invoke: (cmd, args) => globalThis.__invoke(cmd, args) },
  "./settingsControls": { SegmentedControl: nothing },
  "./GlassSelect": { default: nothing },
  "./introdb": {
    introDbHasKey: async () => false, introDbImdbRoot: nothing, introDbPrimaryNumbering: nothing, submitToIntroDb: nothing,
  },
  "./metaCache": { peekCachedDetailById: (id) => globalThis.__details.get(id) ?? null },
  "./skipCour": Cour,
  "./skipCourSplit": await import("../src/skipCourSplit.ts"),
  "./skipSource": {
    skipConfidenceInfo: nothing, skipHeldReason: nothing, skipKindLabel: nothing, skipSourceHint: nothing, skipSourceLabel: nothing,
  },
  "./SkipConfidenceBadge": { default: nothing },
  "./Tooltip": { default: nothing },
  "./menuTracker": { useMenuOpenSync() {} },
  "./skipRescan": { useSkipRescan: nothing },
};
globalThis.__menuModule = (path) => {
  const fault = (what) => {
    menuFault ??= new Error(`the menu uses ${what}, which has no stand-in here`);
    throw menuFault;
  };
  const mod = menuModules[path] ?? fault(path);
  return new Proxy({ ...mod, __esModule: true }, {
    get: (t, k) => (k in t || typeof k === "symbol" ? t[k] : fault(`${path} ${k}`)),
  });
};
globalThis.document ??= { body: {} };
const { default: AniSkipMenu } = await import(
  `data:text/javascript;base64,${Buffer.from(menuBuild.outputFiles[0].text).toString("base64")}`
);
/** Opens the menu on `target`: the entry it settles on, as [MAL id, episode]. */
async function openMenu(target, windows = []) {
  menuStates = [];
  menuEffects = [];
  menuFault = null;
  const log = console.info;
  console.info = () => {};
  try {
    const { ms } = await onClock(async () => {
      AniSkipMenu({ open: true, onClose() {}, activeTarget: target, getTime: () => 0, duration: 1400, windows });
      for (const f of menuEffects) f();
      // The component's first states: the MAL id, resolving, the episode.
      while (menuStates[1] && !menuFault) await new Promise((r) => setTimeout(r, 10));
    });
    if (menuFault) throw menuFault;
    assert.equal(menuStates[1], false);
    return { entry: [menuStates[0], menuStates[2]], ms };
  } finally {
    console.info = log;
  }
}

await check("the AniSkip menu with no list and a season 1 pick: no entry, then one on a later open", async () => {
  for (const [what, reply] of Object.entries(noList)) {
    for (const extra of [[], [[SHOW, null, 70, 6]]]) {
      picks([SHOW, 1, 77, 7], ...extra);
      automatic();
      loadReply = reply;
      const { entry, ms } = await openMenu(ep(8));
      assert.deepEqual(entry, [null, null], what);
      assert.equal(asked.some((c) => c.startsWith("resolve_mal")), false, what);
      assert.ok(ms <= 5_100, `${what}: took ${ms} ms`);
    }
  }
  loadReply = () => ({ videos: noSeasons });
  assert.deepEqual((await openMenu(ep(8))).entry, [7, 8]);
  // An extra of a show that lists seasons keeps the automatic match.
  loadReply = () => ({ videos: withSeasons });
  assert.equal((await openMenu(ep(8))).entry[0], 999);
});

await check("the AniSkip menu otherwise: the same entry as before, and no load", async () => {
  picks([SHOW, 1, 77, 7]);
  automatic();
  // App's stamped pick, the video's own pair on the target, the entry of the
  // windows on screen, and the cached list.
  assert.deepEqual((await openMenu(ep(8, { anilist_id: 77, anilist_episode: 8, anilist_from_pick: true }))).entry, [7, 8]);
  assert.deepEqual((await openMenu(ep(8, { anilist_id: 5, anilist_episode: 3 }))).entry, [999, 3]);
  const onScreen = { type: "op", start: 0, end: 90, source: "aniskip", auto: true, skip_ref: "12:4" };
  assert.deepEqual((await openMenu(ep(8), [onScreen])).entry, [12, 4]);
  globalThis.__details.set(SHOW, { videos: noSeasons });
  assert.deepEqual((await openMenu(ep(8))).entry, [7, 8]);
  assert.equal(loads.length, 0);
  for (const [rows, want] of [[[], 999], [[[SHOW, null, 70, 6]], 6]]) {
    picks(...rows);
    assert.deepEqual([(await openMenu(ep(8))).entry[0], loads.length], [want, 0]);
  }
});

/** As `automatic`, but an AniList id has no MAL id. */
function unmappedPair() {
  asked = [];
  globalThis.__invoke = async (cmd) => {
    asked.push(cmd);
    if (cmd === "skip_detect") return NOT_SPLIT;
    return cmd === "resolve_mal_for_aniskip" ? 999 : null;
  };
}
/** The video's own pair on the target, which App stamped from a list since gone. */
const ownPair = (n) => ep(n, { anilist_id: 5, anilist_episode: 3 });

await check("the AniSkip menu, the target's own pair without a MAL id and no list: no entry, as the skip chain", async () => {
  for (const [what, reply] of Object.entries(noList)) {
    for (const extra of [[], [[SHOW, null, 70, 6]]]) {
      picks([SHOW, 1, 77, 7], ...extra);
      unmappedPair();
      loadReply = reply;
      const { entry, ms } = await openMenu(ownPair(8));
      assert.deepEqual(entry, [null, null], what);
      assert.equal(asked.includes("resolve_mal_for_aniskip"), false, what);
      assert.ok(ms <= 5_100, `${what}: took ${ms} ms`);
      const { value: cour } = await onClock(() => resolveSkipCour(ownPair(8), null, { log: false }));
      assert.equal(cour.malId, null, what);
    }
  }
});

await check("the AniSkip menu, the same pair and a list that loads: what the skip chain reads from it", async () => {
  picks([SHOW, 1, 77, 7]);
  const own = { id: `${SHOW}:8`, season: null, mal_id: 55, mal_episode: 2 };
  for (const [videos, want] of [[noSeasons, [7, 8]], [[own], [55, 2]]]) {
    unmappedPair();
    loadReply = () => ({ videos });
    assert.deepEqual((await openMenu(ownPair(8))).entry, want);
    const { value: cour } = await onClock(() => resolveSkipCour(ownPair(8), null, { log: false }));
    assert.deepEqual([cour.malId, cour.episodeNum], want);
  }
  // An extra of a show that lists seasons keeps the automatic match.
  unmappedPair();
  loadReply = () => ({ videos: withSeasons });
  assert.equal((await openMenu(ownPair(8))).entry[0], 999);
});

await check("the AniSkip menu, the target's own pair otherwise: as before, and no load", async () => {
  // No season 1 pick waits for the list.
  for (const [rows, want] of [[[], [999, null]], [[[SHOW, null, 70, 6]], [6, 8]], [[[SHOW, 2, 78, 8]], [999, null]]]) {
    picks(...rows);
    unmappedPair();
    const { entry, ms } = await openMenu(ownPair(8));
    assert.deepEqual([entry, loads.length, ms <= 100], [want, 0, true]);
    assert.equal(asked.filter((c) => c === "resolve_mal_id").length, 1);
  }
  // One does, but the pair names the entry, or the season is known.
  picks([SHOW, 1, 77, 7]);
  automatic();
  assert.deepEqual((await openMenu(ownPair(8))).entry, [999, 3]);
  unmappedPair();
  assert.deepEqual((await openMenu({ ...ownPair(8), season: 1 })).entry, [7, 8]);
  assert.equal(loads.length, 0);
});

courReply(NOT_SPLIT);

await check("the pre-scan and the live chain resolve the cour through the same function", () => {
  for (const file of ["app/playStream.ts", "app/useNextEpisodePrescan.ts"]) {
    const src = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.ok(/await resolveSkipCour\(target, detail \?\? null/.test(src), file);
  }
});

// App's stamp effect itself, cut out of App.tsx and run on its own: every name it
// reads is a parameter here, so one that is not stops the script.
const stampSource = /── Absolute-episode patch effect ──[\s\S]*?\n  (useEffect\(\(\) => \{[\s\S]*?\n  \}, \[activeTarget, addons\]\);)/
  .exec(readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8"))[1];
const stampNames = [
  "useEffect", "activeTarget", "setActiveTarget", "addons", "isLivePlayback", "isTrailerPlayback", "window",
  "getMetaDetailFallback", "getTargetPick", "pickNeedsList", "splitCourQuery", "resolveSplitCour",
];
const stampEffect = new Function(...stampNames, (await esbuild.transform(stampSource, { loader: "ts" })).code);
const { splitCourQuery } = menuModules["./skipCourSplit"];
/** Plays `target` for `ms`, the effect run again on each new target as React
 *  does. Answers the target it ends on, and when each load was asked. */
async function playStamped(target, ms) {
  const at = [];
  const { value, left } = await onClock(async () => {
    const t0 = Date.now();
    let current = target;
    let cleanup;
    const render = () => stampEffect(
      (effect) => { cleanup = effect(); }, current, set, ADDONS, false, false,
      { setTimeout: (...a) => setTimeout(...a), clearTimeout: (id) => clearTimeout(id) },
      (...a) => {
        if (at.push(Date.now() - t0) > 20) throw new Error("the stamp never stops loading");
        return globalThis.__loadDetail(...a);
      },
      M.getTargetPick, Cour.pickNeedsList, splitCourQuery, Cour.resolveSplitCour,
    );
    const set = (update) => {
      const next = update(current);
      if (next === current) return;
      current = next;
      cleanup?.();
      render();
    };
    render();
    await new Promise((r) => setTimeout(r, ms));
    cleanup?.();
    return current;
  });
  return { stamp: [value.anilist_id ?? null, value.anilist_episode ?? null, value.anilist_from_pick ?? false], at, left };
}

await check("App's live stamp loads a missing list again, for such an episode only", async () => {
  // The list comes back: the pick is stamped, and nothing more is loaded. Only
  // a zero age asks past the meta cache's 90 s miss.
  for (const [what, reply] of Object.entries(noList)) {
    for (const fails of [1, 2, 3]) {
      picks([SHOW, null, 70], [SHOW, 1, 77]);
      let n = 0;
      loadReply = () => (++n <= fails ? reply() : { videos: noSeasons });
      const { stamp, at, left } = await playStamped(ep(8), 600_000);
      assert.deepEqual([stamp, at.length, left], [[77, 8, true], fails + 1, 0], `${what}, ${fails} times`);
      assert.deepEqual(loads.map((a) => a[3]?.maxAgeMs), [undefined, ...Array(fails).fill(0)]);
    }
  }
  // Never back: a bounded number of loads, with the default start of a scrobble
  // (2 min watched) still ahead of the last; then the title-level pick, if any.
  for (const [rows, want] of [[[[SHOW, 1, 77]], [null, null, false]], [[[SHOW, null, 70], [SHOW, 1, 77]], [70, 8, true]]]) {
    picks(...rows);
    const { stamp, at, left } = await playStamped(ep(8), 600_000);
    assert.deepEqual([stamp, at.length, left], [want, 4, 0]);
    assert.ok(at[3] < 120_000, String(at));
  }
  // Playback moves on while one waits: no further load, no timer.
  picks([SHOW, 1, 77]);
  const stopped = await playStamped(ep(8), 5_000);
  assert.deepEqual([stopped.stamp, stopped.at, stopped.left], [[null, null, false], [0], 0]);
});

await check("App's live stamp with nothing waiting for a list: one load, as before", async () => {
  for (const [rows, target, want] of [
    [[], ep(8), [null, null, false]],
    [[[SHOW, null, 70]], ep(8), [70, 8, true]],
    [[[SHOW, 2, 78]], ep(8), [null, null, false]],
    [[[DEAD, 1, 88]], ep(8), [null, null, false]],
    [[[SHOW, 1, 77]], ep(8, { season: 1 }), [77, 8, true]],
    [[[SHOW, 1, 77]], ep(8, { season: 0 }), [null, null, false]],
  ]) {
    picks(...rows);
    const { stamp, at, left } = await playStamped(target, 600_000);
    assert.deepEqual([stamp, at, left], [want, [0], 0], JSON.stringify([rows, target.season]));
  }
  // An extra of a show that lists seasons takes no pick, and is not asked again.
  picks([SHOW, null, 70], [SHOW, 1, 77]);
  loadReply = () => ({ videos: withSeasons });
  const extra = await playStamped(ep(8), 600_000);
  assert.deepEqual([extra.stamp, extra.at], [[null, null, false], [0]]);
});

await check("App's live stamp reads the pick through the shared helper", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(/getTargetPick\(activeTarget/.test(app));
  // The read that is stamped has the episode list, whatever the read before the
  // list found: a season 1 pick of an episode with no season shows up only then.
  assert.ok(/const heldAid = needAnilist \? getTargetPick\(activeTarget, detail\?\.videos\)/.test(app));
});

// ---- the split check that fails --------------------------------------------

const S2E13 = { id: "tt7:2:13", series_id: "tt7", media_type: "series", season: 2, episode_num: 13 };
const S1E13 = { ...S2E13, id: "tt7:1:13", season: 1 };
const failures = {
  "a rejected call": () => { throw new Error("ipc"); },
  "an unreadable reply": () => ({ result: "busy" }),
};

for (const [what, reply] of Object.entries(failures)) {
  await check(`${what} never pairs the pick with the season's episode`, async () => {
    picks(["tt7", 2, 39, 390]);
    courReply(reply);
    const cour = await resolveSkipCour(S2E13, null, { log: false });
    assert.equal(cour.malId, null);
    assert.notEqual(cour.malSource, "user-match");
    assert.equal(cour.courEpisode, null);
  });
  await check(`${what} lets no series-level id stand in on season 1 either`, async () => {
    picks(["tt7", 1, 39, 390]);
    courReply(reply);
    assert.equal((await resolveSkipCour(S1E13, { mal_id: 391, videos: [] }, { log: false })).malId, null);
  });
  await check(`${what} keeps the pick for a send (only a real split refuses it)`, async () => {
    picks(["tt7", 2, 39, 390]);
    courReply(reply);
    assert.equal((await readers(S2E13))[2], 39);
  });
}

await check("a season that is not split takes the pick; a split one takes its own cour", async () => {
  picks(["tt7", 2, 39, 390]);
  courReply(NOT_SPLIT);
  const plain = await resolveSkipCour(S2E13, null, { log: false });
  assert.deepEqual([plain.malId, plain.episodeNum, plain.malSource], [390, 13, "user-match"]);
  courReply(SPLIT);
  const split = await resolveSkipCour(S2E13, null, { log: false });
  assert.deepEqual([split.malId, split.episodeNum, split.malSource], [222, 1, "fribb-split"]);
});

await check("the Next-Up prefetch after a failed split check: the next episode's own answer", async () => {
  const q = { imdb: "tt7", season: 2, episode: 14 };
  // The playing episode's own ids named MAL 390 episode 13, so the next is 14.
  const playing = { malId: 390, episode: 14 };
  courReply(NOT_SPLIT);
  assert.deepEqual(await nextEpisodeCour(q, playing), playing);
  courReply(SPLIT);
  assert.deepEqual(await nextEpisodeCour(q, playing), { malId: 222, episode: 1 });
  // Split with no cour for it, and no answer (yet): nothing to prefetch.
  for (const not_ready of [false, true]) {
    courReply({ ...SPLIT, mal_id: null, episode: null, not_ready });
    assert.equal(await nextEpisodeCour(q, playing), null);
  }
  for (const reply of Object.values(failures)) {
    courReply(reply);
    assert.equal(await nextEpisodeCour(q, playing), null);
  }
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.ok(/nextEpisodeCour\(splitQuery, /.test(app));
});

await check("with nothing to ask (an anime-keyed id) the pick applies", async () => {
  picks([SHOW, 1, 77, 7]);
  courReply(() => { throw new Error("must not be asked"); });
  assert.equal((await resolveSkipCour(ep(3, { season: 1 }), null, { log: false })).malSource, "user-match");
});

console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ""}`);
if (failed) process.exit(1);
