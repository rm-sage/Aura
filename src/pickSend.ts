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
// at the moment a row is pushed, by the SAME rules as the live stamp:
//
//   - the row's own pair (AIOMetadata's) wins: nothing is read then;
//   - the pick for the title root and the row's season (title level for a
//     movie, whose AniList episode is 1); never on season 0 (Specials):
//     `getTargetPick`;
//   - a row with no season: season 1 only when the title's episode list has no
//     season numbers, so the list is loaded first, as the live stamp does. With
//     no list to be had, the title-level pick only;
//   - never where AIOMetadata names the season itself (every video of it
//     carries the same `anilist_id`: `seasonHasSharedAnilistId`, read from
//     the given videos, else the cached detail; unknown leaves the pick);
//   - never on a season Fribb REALLY splits into cours (the map not being
//     loaded is not a split, as in the live stamp).
//
// With no pick the push goes out as before (Rust's id map / title chain).
// ---------------------------------------------------------------------------

import { getTargetPick, holdAnilistPicks, pickSeasonOf } from "./anilistMatches";
import { getMetaDetailFallback, peekCachedDetailById } from "./metaCache";
import { seasonHasSharedAnilistId } from "./pickOverride";
import { resolveSplitCour } from "./skipCour";
import { splitCourQuery } from "./skipCourSplit";
import type { HistoryEntry } from "./historyStore";
import type { AddonEntry, VideoEntry } from "./types";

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

/** Answers for one send (a bulk run asks each once): `imdb:season`, whether
 *  the season is really split; `list:root`, the title's episode list (null when
 *  it could not be loaded). */
export type SplitMemo = Map<string, Promise<boolean | PickVideos | null>>;

const noAddons = (): AddonEntry[] => [];
let readAddons = noAddons;

/** App hands over its addon list, which loading an episode list needs. Returns
 *  the way to take it back. */
export function providePickSendAddons(read: () => AddonEntry[]): () => void {
  readAddons = read;
  return () => { readAddons = noAddons; };
}

/** The longest a send waits for a title's episode list: the walk asks one
 *  addon after another, and a slow or rate-limited one can hold it longer. */
const LIST_WAIT_MS = 20_000;

/** The title's episode list through the meta cache, as the live stamp reads
 *  it; null when no addon answers with one in time. */
async function loadEpisodeList(root: string, mediaType: string): Promise<PickVideos | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), LIST_WAIT_MS); });
  try {
    const detail = await Promise.race([getMetaDetailFallback(readAddons(), mediaType, root), late]);
    return detail?.videos?.length ? detail.videos : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The pick's pair for this row, or null (the row has its own pair, no pick
 *  applies, or the season refuses one). */
export async function sendPickPair(
  row: PickSendRow,
  videos?: PickVideos | null,
  splitMemo?: SplitMemo,
): Promise<{ anilistId: number; anilistEpisode: number } | null> {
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
    const key = `list:${root}`;
    let list = splitMemo?.get(key);
    if (!list) {
      list = loadEpisodeList(root, row.mediaType || "series");
      splitMemo?.set(key, list);
    }
    const loaded = await list;
    vids = Array.isArray(loaded) ? loaded : null;
  }
  if (!isMovie) vids ??= peekCachedDetailById(root)?.videos;
  const pick = getTargetPick(target, vids, held);
  if (!pick) return null;
  const season = pickSeasonOf(target, vids);
  if (season != null) {
    if (seasonHasSharedAnilistId(vids, season)) return null;
    const q = splitCourQuery(target);
    if (q) {
      const key = `${q.imdb}:${q.season}`;
      let split = splitMemo?.get(key);
      if (!split) {
        split = resolveSplitCour({ ...q, episode: null })
          .then((a) => a.split && !a.notReady);
        splitMemo?.set(key, split);
      }
      if (await split) return null;
    }
  }
  return { anilistId: pick.a, anilistEpisode: episode };
}

/** A History row with the pick's pair filled in for one push (the stored row
 *  is never changed). */
export async function historyEntryForSend(entry: HistoryEntry, splitMemo?: SplitMemo): Promise<HistoryEntry> {
  const pair = await sendPickPair({
    id: entry.id,
    parentId: entry.parent_id ?? null,
    mediaType: entry.media_type,
    season: entry.season,
    episode: entry.episode,
    anilistId: entry.anilist_id,
  }, null, splitMemo);
  return pair ? { ...entry, anilist_id: pair.anilistId, anilist_episode: pair.anilistEpisode } : entry;
}
