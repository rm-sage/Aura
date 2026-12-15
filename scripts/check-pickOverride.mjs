// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for when the user's Fix match pick applies:
//   - src/pickOverride.ts: AIOMetadata's exact season AniList id beats it;
//   - src/anilistMatches.ts `getTargetPick`, and its readers src/skipCour.ts and
//     src/pickSend.ts: which key an episode reads, with or without a season;
//   - src/pickSend.ts: when a send loads the title's episode list, and how often;
//   - src/skipCour.ts: a split check that fails never lets a pick through, and
//     which cour the Next-Up theme prefetch asks for after one.
//
//   node --experimental-strip-types scripts/check-pickOverride.mjs
//
// Every import outside these modules is stubbed. Nothing here touches the
// network.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const stub = (code) => ({ url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react") return stub("export function useSyncExternalStore(){return 0}");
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
/** The meta cache's details by root id (pickSend.ts reads it). */
globalThis.__details = new Map();
/** Every detail a send loaded (`[addons, type, root]`), and what it answers. */
let loads = [];
let loadReply = () => null;
globalThis.__loadDetail = async (...args) => { loads.push(args); return loadReply(...args); };

const { seasonHasSharedAnilistId, pickOverriddenByExactId } = await import("../src/pickOverride.ts");
const M = await import("../src/anilistMatches.ts");
const { nextEpisodeCour, resolveSkipCour, skipCourPick } = await import("../src/skipCour.ts");
const { historyEntryForSend, providePickSendAddons, sendPickPair } = await import("../src/pickSend.ts");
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
  const pair = await sendPickPair({
    id: target.id, parentId: target.series_id, mediaType: target.media_type,
    season: target.season, episode: target.media_type === "movie" ? null : target.episode_num,
  }, videos);
  return [
    M.getTargetPick?.(target, videos)?.a ?? null,
    skipCourPick(target, videos)?.a ?? null,
    pair?.anilistId ?? null,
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

await check("with no episode list an episode with no season is never season 1", async () => {
  for (const none of [null, undefined, []]) {
    picks([SHOW, 1, 77, 7]);
    assert.deepEqual(await readers(ep(8), none), [null, null, null]);
    const cour = await resolveSkipCour(ep(8), none ? { videos: none } : null, { log: false });
    assert.notEqual(cour.malSource, "user-match");
    // The title-level key still answers, as it did before season 1 was read.
    picks([SHOW, null, 70], [SHOW, 1, 77]);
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

await check("a list that cannot be loaded: the cached one, else no season 1", async () => {
  const replies = {
    "no answer": () => null,
    "a failure": () => { throw new Error("offline"); },
    "a meta with no videos": () => ({ videos: [] }),
  };
  for (const [what, reply] of Object.entries(replies)) {
    picks([SHOW, 1, 77]);
    loadReply = reply;
    assert.equal(await sent(row(8)), null, what);
    globalThis.__details.set(SHOW, { videos: noSeasons });
    assert.deepEqual(await sent(row(8)), [77, 8], what);
    picks([SHOW, null, 70], [SHOW, 1, 77]);
    loadReply = reply;
    assert.deepEqual(await sent(row(8)), [70, 8], what);
  }
});

await check("a load that never answers is given up on, and its timer never outlives an answer", async () => {
  const real = [globalThis.setTimeout, globalThis.clearTimeout];
  const timers = new Map();
  let n = 0;
  globalThis.setTimeout = (fn) => { timers.set(++n, fn); return n; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  try {
    picks([SHOW, 1, 77]);
    loadReply = () => new Promise(() => {});
    const pending = sent(row(8));
    for (let i = 0; i < 10; i++) await null;
    assert.equal(timers.size, 1);
    for (const fn of [...timers.values()]) fn();
    assert.equal(await pending, null);
    loadReply = () => ({ videos: noSeasons });
    assert.deepEqual(await sent(row(8)), [77, 8]);
    assert.equal(timers.size, 0);
  } finally {
    [globalThis.setTimeout, globalThis.clearTimeout] = real;
  }
});

await check("an account change while the list loads: the row keeps the picks it was sent with", async () => {
  // The other account's season 1 pick, its title-level one, or none.
  for (const other of [[SHOW, 1, 999], [SHOW, null, 999], null]) {
    for (const [videos, want] of [[noSeasons, 77], [null, 70], [withSeasons, null]]) {
      picks([SHOW, null, 70], [SHOW, 1, 77]);
      loadReply = () => {
        M.setAnilistMatchesScope(`user-${++scopes}`);
        if (other) M.setAnilistPick(other[0], other[1], { anilistId: other[2], malId: null, title: "T" });
        return videos && { videos };
      };
      assert.deepEqual(await sent(row(8)), want && [want, 8]);
    }
  }
});

await check("a bulk run loads each title's list once, an answer or not", async () => {
  for (const [videos, want] of [[noSeasons, 77], [null, undefined]]) {
    picks([SHOW, 1, 77], ["kitsu:600", 1, 88]);
    loadReply = () => (videos ? { videos } : null);
    const memo = new Map();
    // One by one (the AniList rows), then all at once (the Simkl batch).
    for (const n of [1, 2, 3]) assert.equal((await sent(row(n), memo))?.[0], want);
    const batch = await Promise.all([4, 5, 6].map((n) => sent(row(n), memo)));
    assert.deepEqual(batch.map((p) => p?.[0]), [want, want, want]);
    assert.equal(loads.length, 1);
    await Promise.all([1, 2].map((n) => sent(row(n, { id: `kitsu:600:${n}`, parent_id: "kitsu:600" }), memo)));
    assert.equal(loads.length, 2);
  }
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
