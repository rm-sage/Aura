// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// pickSend: the user's AniList "Fix match" pick, read at SEND time for the
// scrobble pushes that do not come from live playback (a manual skip, a
// History row, a History bulk run).
//
// Live playback stamps the pick on the target (App's enrichment effect,
// `anilist_from_pick`). A History row never stores that pair (historyStore.ts),
// so a changed or cleared pick still applies to old rows and none of them
// freezes an entry the user rejected; the pair is therefore filled in here,
// at the moment a row is pushed, by the live stamp's rules, except where the
// episode list cannot be had:
//
//   - the row's own pair (AIOMetadata's) wins: nothing is read then;
//   - the pick for the title root and the row's season (title level for a
//     movie, whose AniList episode is 1); never on season 0 (Specials):
//     `getTargetPick`;
//   - a row with no season: season 1 only when the title's episode list has no
//     season numbers, so the list is loaded first, as the live stamp does. With
//     no list to be had, a row a season 1 pick may belong to is REFUSED
//     ("unknown", `pickNeedsList`): it is not sent, whatever title-level pick
//     there is, and stays unmarked for a later send. Sent without its pick it
//     would go to the automatic match, the very wrong write the pick exists to
//     prevent. (The live stamp cannot wait for a later run: once its retries
//     fail it takes the title-level pick, if there is one.) With no season 1
//     pick the title-level one applies;
//   - never where AIOMetadata names the season itself (every video of it
//     carries the same `anilist_id`: `seasonHasSharedAnilistId`, read from
//     the given videos, else the cached detail; unknown leaves the pick);
//   - never on a season Fribb REALLY splits into cours (the map not being
//     loaded is not a split, as in the live stamp).
//
// With no pick the push goes out as before (Rust's id map / title chain).
// ---------------------------------------------------------------------------

import { getTargetPick, holdAnilistPicks, pickSeasonOf } from "./anilistMatches";
import { peekCachedDetailById } from "./metaCache";
import { seasonHasSharedAnilistId } from "./pickOverride";
import { loadListDetail, pickNeedsList, resolveSplitCour } from "./skipCour";
import { splitCourQuery } from "./skipCourSplit";
import type { HistoryEntry } from "./historyStore";
import type { VideoEntry } from "./types";

/** App's addon list, for the episode list a send loads (skipCour.ts). */
export { provideListAddons as providePickSendAddons } from "./skipCour";

type PickVideos = readonly Pick<VideoEntry, "season" | "anilist_id">[];

/** What a push needs to know about the row. */
export interface PickSendRow {
  id: string;
  parentId?: string | null;
  mediaType?: string | null;
  season?: number | null;
  episode?: number | null;
  anilistId?: number | null;
}

/** What a user reads about a refused row. */
export const PICK_LIST_FAILED =
  "Not sent: the episode list your Fix match needs could not be loaded. Try again later.";

/** Answers for one send or one bulk run, shared by all its rows. */
export interface SendMemo {
  /** `imdb:season`: whether the season is really split. */
  splits: Map<string, Promise<boolean>>;
  /** Title root: its episode list (null when it could not be loaded, at
   *  `failedAt`) and how often it was loaded. */
  lists: Map<string, { list: Promise<PickVideos | null>; loads: number; failedAt: number | null }>;
  /** Ends a wait for a list at once (a cancelled run). */
  signal?: AbortSignal;
}

export function newSendMemo(signal?: AbortSignal): SendMemo {
  return { splits: new Map(), lists: new Map(), signal };
}

/** The longest a send waits for a title's episode list, its retries included:
 *  the walk asks one addon after another, and a slow or rate-limited one can
 *  hold it longer. */
const LIST_WAIT_MS = 20_000;
const LIST_PAUSES_MS = [1_500, 5_000];
/** A list that failed is loaded again by a later row of the same run, this long
 *  after and this many times in all: every other row of a dead title is refused
 *  without a wait. */
const LIST_RELOAD_MS = 60_000;
const LIST_LOADS_MAX = 3;

/** `needed`: the row is refused without the list, so a failed load is tried
 *  again. A title-level pick alone answers without one. */
function episodeList(
  root: string, mediaType: string, memo: SendMemo, needed: boolean,
): Promise<PickVideos | null> {
  const had = memo.lists.get(root);
  if (had && (
    !needed || had.failedAt === null || had.loads >= LIST_LOADS_MAX || Date.now() - had.failedAt < LIST_RELOAD_MS
  )) return had.list;
  const list = loadListDetail(root, mediaType, {
    waitMs: LIST_WAIT_MS, pausesMs: needed ? LIST_PAUSES_MS : [], signal: memo.signal,
  }).then((detail) => {
    if (!detail) entry.failedAt = Date.now();
    return detail?.videos ?? null;
  });
  const entry: { list: typeof list; loads: number; failedAt: number | null } =
    { list, loads: (had?.loads ?? 0) + 1, failedAt: null };
  memo.lists.set(root, entry);
  return list;
}

/** The pick's pair for this row, or null (the row has its own pair, no pick
 *  applies, or the season refuses one). "unknown": a season 1 pick may apply
 *  and the episode list that would say so could not be loaded; the row must
 *  not be sent. */
export async function sendPickPair(
  row: PickSendRow,
  videos?: PickVideos | null,
  memo: SendMemo = newSendMemo(),
): Promise<{ anilistId: number; anilistEpisode: number } | "unknown" | null> {
  if (row.anilistId != null) return null;
  const isMovie = (row.mediaType ?? "").toLowerCase() === "movie";
  const episode = isMovie ? 1 : row.episode;
  if (typeof episode !== "number" || !Number.isInteger(episode) || episode <= 0) return null;
  // The title root the pick is keyed by: the series for an episode, the
  // movie itself. An episode row with no parent has no reliable root.
  const root = row.parentId || (isMovie ? row.id : null);
  if (!root) return null;
  const target = {
    id: row.id, series_id: root, media_type: row.mediaType,
    season: row.season ?? undefined, episode_num: episode,
  };
  // Most rows have no pick: the episode list is looked up only for one that
  // may. It can only take a pick away, except the season 1 pick, which a row
  // with no season gets only from a list.
  const noSeason = pickSeasonOf(target) === undefined;
  // Held from before the first wait: the push keeps the account it was started
  // for, whoever is signed in once the list arrives.
  const held = holdAnilistPicks();
  if (!getTargetPick(target, null, held) && !(noSeason && held(root, 1))) return null;
  let vids: PickVideos | null | undefined = isMovie ? null : videos;
  if (noSeason && !vids?.length) {
    vids = await episodeList(root, row.mediaType || "series", memo, held(root, 1) != null);
  }
  if (!isMovie) vids ??= peekCachedDetailById(root)?.videos;
  if (pickNeedsList(target, vids, held)) return "unknown";
  const pick = getTargetPick(target, vids, held);
  if (!pick) return null;
  const season = pickSeasonOf(target, vids);
  if (season != null) {
    if (seasonHasSharedAnilistId(vids, season)) return null;
    const q = splitCourQuery(target);
    if (q) {
      const key = `${q.imdb}:${q.season}`;
      let split = memo.splits.get(key);
      if (!split) {
        split = resolveSplitCour({ ...q, episode: null })
          .then((a) => a.split && !a.notReady);
        memo.splits.set(key, split);
      }
      if (await split) return null;
    }
  }
  return { anilistId: pick.a, anilistEpisode: episode };
}

/** A History row with the pick's pair filled in for one push (the stored row
 *  is never changed). Null: the row must not be sent now (`sendPickPair`'s
 *  "unknown"; PICK_LIST_FAILED says why), and is never marked ineligible. */
export async function historyEntryForSend(entry: HistoryEntry, memo?: SendMemo): Promise<HistoryEntry | null> {
  const pair = await sendPickPair({
    id: entry.id,
    parentId: entry.parent_id ?? null,
    mediaType: entry.media_type,
    season: entry.season,
    episode: entry.episode,
    anilistId: entry.anilist_id,
  }, null, memo);
  if (pair === "unknown") return null;
  return pair ? { ...entry, anilist_id: pair.anilistId, anilist_episode: pair.anilistEpisode } : entry;
}
