// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Import-free on purpose: checked under node with hand-written cases.
//
// The skip pipeline's split-season step. One IMDb season can be two MAL /
// AniList entries (Fribb rows sharing a TVDB season, with episode offsets):
// That Time I Got Reincarnated as a Slime S2 is MAL 39551 (episodes 1-12) and
// MAL 41487 (from S2E13, its own episode 1). For such a season the cour and
// the episode LOCAL to it come from the episode (`skip_detect` `cour`, exact
// Fribb ids), and no season-level id (series MAL, title search, the first
// Fribb row) may stand in: each names the first cour.

/** What to ask the `cour` verb for one playback target. */
export interface SplitCourQuery {
  imdb: string;
  season: number;
  /** The addon's episode number within the season; null when unknown (the
   *  verb then still says whether the season is split). */
  episode: number | null;
}

/** The verb's answer. `split` false: Fribb does not split the season, the
 *  cascade runs as before. `split` true with `malId` null: no answer, and no
 *  season-level id may be used. `malId` and `episode` are set together.
 *  `notReady`: that "no answer" is the id map not being loaded, or a call that
 *  failed or could not be read, not a real split (the skip paths still fail
 *  closed on it; the scrobble enrichment keeps the user's pick). */
export interface SplitCourAnswer {
  split: boolean;
  malId: number | null;
  episode: number | null;
  notReady: boolean;
}

interface CourTarget {
  id: string;
  series_id?: string;
  season?: number;
  episode_num?: number;
}

const posInt = (n: unknown): number | null =>
  typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;

/** The query for an IMDb-keyed episode id (`tt...:S:E`), else null (an anime
 *  provider id names its cour already; a movie or a bare id has no season).
 *  The season and episode are the target's own, else the id's segments. */
export function splitCourQuery(target: CourTarget): SplitCourQuery | null {
  const segs = target.id.split(":");
  if (segs.length !== 3 || !/^tt\d+$/.test(segs[0])) return null;
  const seriesRoot = target.series_id?.split(":")[0];
  const imdb = seriesRoot && /^tt\d+$/.test(seriesRoot) ? seriesRoot : segs[0];
  const season = posInt(Number.isFinite(target.season as number) ? target.season : Number(segs[1]));
  if (season == null) return null;
  const episode = posInt(Number.isFinite(target.episode_num as number) ? target.episode_num : Number(segs[2]));
  return { imdb, season, episode };
}

/** Read the verb's reply defensively. Null for anything that is not a cour
 *  reply (`resolveSplitCour` answers `notReady` then, never "not split"). A cour id without its local
 *  episode is no answer: a pair is used only whole. */
export function readSplitCour(reply: unknown): SplitCourAnswer | null {
  if (!reply || typeof reply !== "object") return null;
  const r = reply as { result?: unknown; split?: unknown; mal_id?: unknown; episode?: unknown; not_ready?: unknown };
  if (r.result !== "cour" || typeof r.split !== "boolean") return null;
  if (!r.split) return { split: false, malId: null, episode: null, notReady: false };
  const malId = posInt(r.mal_id);
  const episode = posInt(r.episode);
  return malId != null && episode != null
    ? { split: true, malId, episode, notReady: false }
    : { split: true, malId: null, episode: null, notReady: r.not_ready === true };
}
