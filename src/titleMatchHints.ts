// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// titleMatchHints: what the AniList strict title match (Rust
// `anilist_title_match.rs`) is allowed to judge, and the facts it judges by.
// Spec: docs/superpowers/specs/2026-12-08-anilist-title-match-and-fix-match-design.md
//
// Hints are sent only for a movie, or a series whose videos have exactly ONE
// season above 0 (Specials never count), asked at title level or season 1.
// Title search cannot tell seasons apart, so any other title gets no hints and
// is never matched by title (Fix match is left). Rust also refuses a season
// Fribb splits into cours; it is not known here.
//
// A movie also needs proof that it is animation: an Animation or Anime genre,
// or an anime-database id. Title, year and format are all a movie is judged
// by, and a live-action film can share all three with an anime film (Love Me,
// Love Me Not, 2020). A Japanese language and country prove nothing here
// (`isAnimeMeta` accepts them): live-action films have them too.
//
//   year     = the first 4-digit year of `release_info`, else of the earliest
//              video `released` (of the counted season). No year, no hints:
//              a year is a gate the match can never skip.
//   episodes = the season's video count (null for a movie). A series with no
//              videos gets no hints (no candidate could pass the count gate).
//
// Import-free (checked under node by scripts/check-titleMatchHints.mjs);
// re-exported by anilistStore.ts. The shapes below are the fields read from
// MetaDetail / VideoEntry, so both pass as they are.

/** The fields of a meta detail the hints read. */
export interface HintDetail {
  id?: string | null;
  name?: string | null;
  release_info?: string | null;
  genres?: string[] | null;
}

/** The fields of a video the hints read. */
export interface HintVideo {
  season?: number | null;
  released?: string | null;
}

export interface TitleMatchHints {
  title: string;
  year: number;
  episodes: number | null;
}

/** Longest title (in chars) sent; Rust caps it again. */
const TITLE_MAX_CHARS = 200;

/** The first plausible 4-digit year in a text, or null. */
function firstYear(text: string | null | undefined): number | null {
  if (typeof text !== "string") return null;
  const re = /(?:^|\D)(\d{4})(?!\d)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const y = Number(m[1]);
    if (y >= 1900 && y <= 2100) return y;
  }
  return null;
}

/** The year of the earliest dated video, or null. */
function earliestVideoYear(videos: HintVideo[]): number | null {
  let best: number | null = null;
  for (const v of videos) {
    const y = firstYear(v.released);
    if (y != null && (best == null || y < best)) best = y;
  }
  return best;
}

/** Whether a movie is known to be animation (see the header). */
function isAnimationMovie(detail: HintDetail): boolean {
  if (/^(kitsu|mal|anidb|anilist):/i.test(String(detail.id ?? "").trim())) return true;
  return Array.isArray(detail.genres)
    && detail.genres.some((g) => typeof g === "string" && /^(animation|anime)$/i.test(g.trim()));
}

/** The strict title match's hints for a title, or null when it may not be
 *  judged by title (see the header). `season` is the Detail page's selected
 *  season (null = title level). */
export function titleMatchHints(
  detail: HintDetail | null,
  videos: HintVideo[] | undefined,
  season: number | null,
  isMovie: boolean,
): TitleMatchHints | null {
  if (!detail) return null;
  const title = String(detail.name ?? "").trim().slice(0, TITLE_MAX_CHARS);
  if (!title) return null;
  const list = videos ?? [];
  if (isMovie) {
    if (!isAnimationMovie(detail)) return null;
    const year = firstYear(detail.release_info) ?? earliestVideoYear(list);
    return year == null ? null : { title, year, episodes: null };
  }
  if (season != null && season !== 1) return null;
  const seasons = new Set<number>();
  const counted: HintVideo[] = [];
  for (const v of list) {
    const s = v.season ?? 1;
    if (!(s > 0)) continue;
    seasons.add(s);
    counted.push(v);
  }
  if (seasons.size !== 1) return null;
  if (season === 1 && !seasons.has(1)) return null;
  const year = firstYear(detail.release_info) ?? earliestVideoYear(counted);
  if (year == null) return null;
  return { title, year, episodes: counted.length };
}
