// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// storyArcs — the frontend face of the Rust `arcs` module.
//
// Arcs come from TMDB's episode groups (type 5, "Story Arc") and are joined to
// Aura's real addon episode ids in Rust, by sequence alignment rather than by
// episode number. See `src-tauri/src/arc_align.rs` for why a numbering join is
// not just wrong but *silently* wrong.
//
// Everything here degrades to nothing: no TMDB key, no TMDB id, no story-arc
// grouping, or an alignment we do not trust -> `null`, and the Detail page
// simply never renders the Arcs toggle. Arcs are a progressive enhancement,
// and most of the library will not have them (arcs are a property of
// long-running manga, not of anime).
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

import { PersistentCache } from "./persistentCache";
import type { MetaDetail, VideoEntry } from "./types";
import { isAnimeMeta } from "./aiometadata";

export interface ArcGrouping {
  id: string;
  name: string;
  description: string;
  /** What Aura shows when the grouping is opened. Null = not worked out (a
   *  slow or failed fetch): show no number, never a guess. */
  arc_count: number | null;
  episode_count: number | null;
}

export interface StoryArc {
  id: string;
  name: string;
  order: number;
  /** Aura video ids, in the arc's own order. A cross-season arc is flat: the
   *  season boundary is invisible and arc order wins. */
  episode_ids: string[];
  image: string | null;
  /** "fandom" | "tmdb" | "episode" | "none" — drives the attribution line. */
  image_source: string;
  year_start: number | null;
  year_end: number | null;
  /** Episodes TMDB listed for this arc that we could not map to an Aura
   *  episode. Non-zero is normal (a special TMDB promoted into the main run);
   *  it is surfaced so the UI can be honest rather than silently short. */
  dropped: number;
}

export interface ArcResult {
  grouping_id: string;
  grouping_name: string;
  /** Every viable grouping. One Piece has four: 55 fine-grained arcs, 11 broad
   *  sagas, an "official" cut, and a combo. */
  groupings: ArcGrouping[];
  arcs: StoryArc[];
  rejected: number;
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

/** Keyed `${seriesId}::${groupingId ?? "default"}`. 24 h because an ongoing
 *  show gains an episode weekly, and a stale arc would be missing it.
 *
 *  The version suffix discards every older cached entry. Bump it whenever the
 *  arc-building or alignment logic changes in a way that invalidates previously
 *  cached results, because a stale result would otherwise hide the fix for 24 h.
 *  History: v2 dropped the raw-score gate's over-rejected arcs; v3 the widened
 *  band; v4 the residual pass; v5 air-date sorting; v6 majority gate; v7 strong-title recovery;
 *  v8 reverted to (season, episode) sort + strong-exact-far + interior-bracket-fill (fixes the
 *  AIOMetadata date-shift that stranded 3 of Naruto's 23 arcs). v9: the groupings' counts leave
 *  out TMDB's Specials bucket. */
const arcCache = new PersistentCache<ArcResult | null>({
  storageKey: "aura:story-arcs:v9",
  ttlMs: 24 * 60 * 60 * 1000,
  maxEntries: 60,
});

// One-shot cleanup of orphaned older blobs so a version bump does not leave dead
// bytes in localStorage.
try {
  for (let v = 1; v <= 8; v++) localStorage.removeItem(`aura:story-arcs:v${v}`);
} catch { /* localStorage unavailable; nothing to clean */ }

/** The user's Seasons-vs-Arcs choice, and chosen grouping, per series. Bounded
 *  so a big library cannot grow it without limit. */
const arcModeCache = new PersistentCache<{ mode: EpisodeGrouping; groupingId?: string }>({
  storageKey: "aura:arc-mode:v1",
  ttlMs: 365 * 24 * 60 * 60 * 1000,
  maxEntries: 200,
});

/** Per-series memory of whether the last successful fetch found any arcs.
 *
 *  The full arc RESULT (`arcCache`) lives 24 h and is what actually populates the
 *  view. But whether a show HAS arcs is a stable property that barely changes, so
 *  it is remembered far longer here. On a revisit whose result cache has expired,
 *  this lets the Detail page show the Seasons/Arcs toggle IMMEDIATELY (in a
 *  loading state) instead of popping it in a few seconds later once the cold TMDB
 *  fetch + alignment resolves. A long-running show like One Piece felt broken
 *  otherwise: the toggle just was not there for the first few seconds. */
const arcAvailabilityCache = new PersistentCache<boolean>({
  storageKey: "aura:arc-available:v1",
  ttlMs: 90 * 24 * 60 * 60 * 1000,
  maxEntries: 400,
});

/** True when a prior fetch found arcs for this series. Drives the toggle's
 *  loading state so it never pops in on a revisit. */
export function arcsLikelyAvailable(seriesId: string | null): boolean {
  return !!seriesId && arcAvailabilityCache.get(seriesId) === true;
}

/** Has this series been PROVEN to have no arcs?
 *
 *  The inverse of `arcsLikelyAvailable`, and deliberately not its negation:
 *  `undefined` (never asked) is false here AND false there. Callers that are
 *  merely smoothing a UI transition want "known yes"; callers deciding whether
 *  to spend a fetch want "not known no", because treating unknown as no makes
 *  the fetch that would resolve it unreachable.
 *
 *  That deadlock was real: the Continue Watching arc art gated itself on
 *  `arcsLikelyAvailable`, but `fetchStoryArcs` is the only writer of this
 *  cache, so a series whose arcs had never been fetched could never pass the
 *  gate, and never would. */
export function arcsKnownUnavailable(seriesId: string | null): boolean {
  return !!seriesId && arcAvailabilityCache.get(seriesId) === false;
}

/** The parenthesised absolute-episode annotation to show next to a per-season
 *  `SxxEyy` label, e.g. `"(E88)"`. Empty string when it would be redundant or
 *  noise, so callers can drop it in unconditionally:
 *
 *   - the show has NO arcs — absolute numbering is only worth following on shows
 *     with Sagas/arcs, so a plain multi-season drama does not get annotated;
 *   - the addon ALREADY numbers absolutely (a single-season run like Bleach where
 *     `S01E168` IS the absolute number) — the per-season number equals the
 *     absolute, so there is nothing to add and no meaningful inverse to show;
 *   - no absolute number is known for this episode.
 *
 *  Each surface computes the absolute number however it can (the position-based
 *  `absoluteEpisodeMap`, or the target's pre-computed `absolute_episode_num` —
 *  both are prior-season episode counts plus the per-season number, so they
 *  agree) and passes it in here for the single gating decision. */
export function formatAbsoluteEpisode(
  seriesId: string | null,
  perSeasonEpisode: number | null | undefined,
  absoluteEpisode: number | null | undefined,
): string {
  if (!arcsLikelyAvailable(seriesId)) return "";
  if (absoluteEpisode == null) return "";
  if (perSeasonEpisode != null && perSeasonEpisode === absoluteEpisode) return "";
  return `(E${absoluteEpisode})`;
}

/** The hover text that explains a season-mode episode's second number, or
 *  null when there is none (same gate as formatAbsoluteEpisode). Episode
 *  LISTS show only the per-season number and put the overall one here: two
 *  numbers per row pushed long lists into horizontal scrolling. */
export function absoluteEpisodeHint(
  seriesId: string | null,
  perSeasonEpisode: number | null | undefined,
  absoluteEpisode: number | null | undefined,
): string | null {
  if (!formatAbsoluteEpisode(seriesId, perSeasonEpisode, absoluteEpisode)) return null;
  return `Episode ${absoluteEpisode} overall. Seasons view numbers episodes within each season, `
    + `as your metadata addon does; Arcs view and most anime sites count every episode in order.`;
}

export type EpisodeGrouping = "seasons" | "arcs";

export function loadArcMode(seriesId: string): { mode: EpisodeGrouping; groupingId?: string } {
  return arcModeCache.get(seriesId) ?? { mode: "seasons" };
}

export function saveArcMode(seriesId: string, mode: EpisodeGrouping, groupingId?: string): void {
  arcModeCache.set(seriesId, { mode, groupingId });
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

/** Cheap gate: false when no TMDB key is baked or stored, so the Detail page
 *  never even asks for arcs. Memoised per session, but INVALIDATED when the user
 *  changes an API key: without that, pasting a TMDB key into Settings would do
 *  nothing at all until the next app launch (the memo would keep answering
 *  "false"), and even then nothing for 24 hours (the arc cache would keep
 *  serving the `null` recorded while the key was missing). */
let availablePromise: Promise<boolean> | null = null;
export function storyArcsAvailable(): Promise<boolean> {
  if (!availablePromise) {
    availablePromise = invoke<boolean>("story_arcs_available").catch(() => false);
  }
  return availablePromise;
}

if (typeof window !== "undefined") {
  window.addEventListener("aura:api-keys-changed", () => {
    availablePromise = null;
    arcCache.clear();
  });
}

/** The series-root IMDb id, when the show has one. Episode ids look like
 *  `tt0388629:7:1`; anime-only ids (`kitsu:12345:9`) have none, and those
 *  shows fall back to the addon's `tmdb_id`. */
function imdbRootOf(seriesId: string): string | null {
  const head = seriesId.split(":")[0] ?? "";
  return head.startsWith("tt") ? head : null;
}

/** Requests in flight, by the same key as `arcCache`. The detail page and its
 *  episode panel both ask on mount, before either answer can land in the
 *  cache, so without this one detail open ran the TMDB fetch and the whole
 *  alignment twice. An entry lives only until its request settles. */
const arcsInFlight = new Map<string, Promise<ArcResult | null>>();

export function fetchStoryArcs(
  detail: MetaDetail,
  seriesId: string,
  groupingId?: string,
): Promise<ArcResult | null> {
  const key = `${seriesId}::${groupingId ?? "default"}`;
  const cached = arcCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = arcsInFlight.get(key);
  if (pending) return pending;
  const run = requestStoryArcs(detail, seriesId, groupingId, key)
    .finally(() => arcsInFlight.delete(key));
  arcsInFlight.set(key, run);
  return run;
}

async function requestStoryArcs(
  detail: MetaDetail,
  seriesId: string,
  groupingId: string | undefined,
  key: string,
): Promise<ArcResult | null> {
  // Pass Aura's REAL videos. The Rust side maps arcs onto these exact ids, so
  // what comes back is directly playable — never reconstruct an episode id.
  const videos = detail.videos.map((v: VideoEntry) => ({
    id: v.id,
    season: v.season,
    episode: v.episode,
    released: v.released,
    title: v.title,
    thumbnail: v.thumbnail,
  }));

  try {
    const result = await invoke<ArcResult | null>("fetch_story_arcs", {
      tmdbId: detail.tmdb_id ?? null,
      imdbId: imdbRootOf(seriesId),
      videos,
      groupingId: groupingId ?? null,
    });
    arcCache.set(key, result ?? null);
    // Remember availability on the series root (independent of the grouping) so a
    // future visit can pre-show the toggle. Only a definitive answer updates it: a
    // null result is a transient miss (see the catch below) and must not erase a
    // known-good verdict.
    if (result) arcAvailabilityCache.set(seriesId, result.arcs.length > 0);
    return result ?? null;
  } catch (e) {
    // A TMDB hiccup must never break the episode list. Do NOT cache the miss:
    // a transient 429 should not blank arcs for 24 hours.
    console.warn("[arcs] fetch failed", e);
    return null;
  }
}

/** The id of the synthetic trailing arc (see withNewerEpisodes). */
export const NEWER_EPISODES_ARC_ID = "aura:newer-episodes";

/** Append the main-run episodes that come AFTER the last episode any arc
 *  covers as one clearly named trailing group. TMDB's arc lists are
 *  community-maintained and lag an ongoing show: One Piece's "Sagas" list
 *  stopped at episode 1163 while 1179 had aired, so Arcs view hid every newer
 *  episode. Stretching the last arc over them would be wrong whenever a new
 *  arc has begun that TMDB has not listed yet (fail visible, never fail
 *  off-by-one), so they get their own group instead. Episodes inside the
 *  covered range that no arc claims are left alone: those are the aligner's
 *  deliberate drops. Computed per render from the page's own videos, never
 *  cached, so it grows with the show. */
export function withNewerEpisodes(
  result: ArcResult | null,
  videos: VideoEntry[],
  showArt: string | null = null,
): ArcResult | null {
  if (!result || result.arcs.length === 0) return result;
  if (result.arcs.some((a) => a.id === NEWER_EPISODES_ARC_ID)) return result;
  const mapped = new Set(result.arcs.flatMap((a) => a.episode_ids));
  const mainRun = videos
    .filter((v) => (v.season ?? 0) > 0 && v.episode != null)
    .sort((a, b) => (a.season! - b.season!) || (a.episode! - b.episode!));
  let lastMapped = -1;
  mainRun.forEach((v, i) => { if (mapped.has(v.id)) lastMapped = i; });
  if (lastMapped < 0) return result;
  const newer = mainRun.slice(lastMapped + 1).filter((v) => !mapped.has(v.id));
  if (newer.length === 0) return result;
  const years = newer
    .map((v) => (v.released ? new Date(v.released).getUTCFullYear() : NaN))
    .filter((y) => Number.isFinite(y));
  return {
    ...result,
    arcs: [...result.arcs, {
      id: NEWER_EPISODES_ARC_ID,
      name: "Newer episodes (not in an arc yet)",
      order: Math.max(...result.arcs.map((a) => a.order)) + 1,
      episode_ids: newer.map((v) => v.id),
      // The show's own landscape backdrop (the same image a Continue
      // Watching card falls back to), not a newer episode's thumbnail: that
      // is a frame from an episode the user may not have seen. Tagged "show"
      // so nothing that wants real arc key art (arcArtFor, the Fandom credit)
      // mistakes it for some.
      image: showArt,
      image_source: showArt ? "show" : "none",
      year_start: years.length ? Math.min(...years) : null,
      year_end: years.length ? Math.max(...years) : null,
      dropped: 0,
    }],
  };
}

/** Load arcs for an anime detail page. Returns `null` for anything that is not
 *  an anime series with arc data, which is most of the library. The result
 *  carries the trailing newer-episodes group (withNewerEpisodes). */
export function useStoryArcs(
  detail: MetaDetail | null,
  seriesId: string | null,
  groupingId?: string,
): { arcs: ArcResult | null; loading: boolean } {
  const [arcs, setArcs] = useState<ArcResult | null>(null);
  const [settledKey, setSettledKey] = useState<string | null>(null);

  const eligible =
    !!detail &&
    !!seriesId &&
    detail.videos.length > 1 &&
    isAnimeMeta({
      media_type: detail.media_type,
      id: detail.id,
      genres: detail.genres,
      original_language: detail.original_language,
      production_countries: detail.production_countries,
    });

  // Derived, not set from the effect: a flag raised there is still false for the commit
  // that first has this request. In a remembered Arcs mode that one commit rendered the
  // season list, which spent the resume target on a row about to be replaced by the
  // skeleton, so the arc it belonged to never opened.
  const requestKey = eligible
    ? `${seriesId}|${groupingId ?? ""}|${detail.videos.length}|${detail.tmdb_id ?? ""}`
    : null;
  const loading = requestKey !== null && settledKey !== requestKey;

  useEffect(() => {
    if (!eligible || !detail || !seriesId) {
      setArcs(null);
      return;
    }
    let cancelled = false;
    (async () => {
      if (!(await storyArcsAvailable())) {
        if (!cancelled) {
          setArcs(null);
          setSettledKey(requestKey);
        }
        return;
      }
      const result = await fetchStoryArcs(detail, seriesId, groupingId);
      if (!cancelled) {
        setArcs(withNewerEpisodes(result, detail.videos, detail.background ?? null));
        setSettledKey(requestKey);
      }
    })();
    return () => {
      cancelled = true;
    };
    // `detail.videos.length` rather than `detail`: a re-fetch that returns the
    // same episode count must not re-run the join, but a show that just gained
    // an episode must.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligible, seriesId, groupingId, detail?.videos.length, detail?.tmdb_id]);

  return { arcs, loading };
}

// ---------------------------------------------------------------------------
// Lookups used by the player surfaces
// ---------------------------------------------------------------------------

export interface ArcPosition {
  arc: StoryArc;
  index: number;
  /** True when this is the arc's final episode, i.e. finishing it crosses an
   *  arc boundary. */
  isLast: boolean;
  /** The arc that follows, when there is one. */
  next: StoryArc | null;
}

/** Where an episode sits in the arc order. `null` when the episode belongs to
 *  no arc (unaired, a special, or an episode the grouping omits). */
export function arcPositionOf(result: ArcResult | null, episodeId: string): ArcPosition | null {
  if (!result) return null;
  for (let i = 0; i < result.arcs.length; i++) {
    const arc = result.arcs[i];
    const idx = arc.episode_ids.indexOf(episodeId);
    if (idx === -1) continue;
    return {
      arc,
      index: idx,
      isLast: idx === arc.episode_ids.length - 1,
      next: result.arcs[i + 1] ?? null,
    };
  }
  return null;
}

/**
 * Synchronous, network-free read of an already-cached arc result.
 *
 * Exists for the detail hero. That hero latches its artwork ONCE per open and
 * nothing automatic changes it afterwards (a backdrop that swaps under the
 * user reads as a glitch; only an explicit backdrop pick may, see the
 * INVARIANT in DetailView), so arc art has to be known at latch time or not
 * at all. A live fetch cannot be: it is a TMDB round-trip plus a banded
 * alignment, and waiting on it would delay the reveal for every anime,
 * including the large majority that turn out to have no arcs.
 *
 * So the hero takes the warm path only. Cached arcs win the latch over the
 * addon's art (a stored per-title backdrop from heroBackdrop.ts outranks them,
 * being an explicit choice); an uncached series shows its normal artwork and
 * picks up arc art on the next open, once the arcs view has populated the
 * cache. `undefined` from the cache means MISS (never fetched, or expired),
 * which is different from a cached `null` meaning "this show genuinely has no
 * arcs".
 */
export function peekCachedArcs(seriesId: string): ArcResult | null {
  // Match whichever grouping the user last chose for this series, since that
  // is the one fetchStoryArcs cached and the one the arcs view is showing.
  const groupingId = loadArcMode(seriesId).groupingId;
  const cached = arcCache.get(`${seriesId}::${groupingId ?? "default"}`);
  return cached ?? null;
}

/**
 * The arc key art to use for a given episode, or null.
 *
 * FANDOM ONLY, deliberately. `arcs.rs` falls back through TMDB stills and
 * addon episode thumbnails when a wiki has no art, and those are just frames
 * from an episode. Substituting a random frame for designed landscape art is a
 * downgrade, so anything that is not real key art declines to participate and
 * the caller keeps whatever it already had.
 */
export function arcArtFor(result: ArcResult | null, episodeId: string | null): string | null {
  if (!result || !episodeId) return null;
  const pos = arcPositionOf(result, episodeId);
  if (!pos) return null;
  return pos.arc.image_source === "fandom" ? pos.arc.image : null;
}

/** `2001` or `2001-2002`. Empty string when the arc has no dated episodes. */
export function arcYearRange(arc: StoryArc): string {
  if (arc.year_start == null) return "";
  if (arc.year_end == null || arc.year_end === arc.year_start) return String(arc.year_start);
  return `${arc.year_start}-${arc.year_end}`;
}

// ---------------------------------------------------------------------------
// Grouping display order + default
//
// The backend returns groupings sorted by an internal score, which puts
// whatever it liked best first. The UI wants a STABLE, meaningful order that a
// user can build a habit around: the broad view first, the fine-grained view
// next, the mashups last. That is a general rule keyed on the grouping NAME, not
// a One Piece special case: any show whose TMDB episode groups are named
// "... Sagas" gets the coarse view first, anything named "combo"/"combined"
// sinks to the end, and everything else keeps the backend's relative order in
// the middle. A show with no saga-ish grouping simply starts at its first
// grouping, which is what happens today.
// ---------------------------------------------------------------------------

/** A grouping name in a language other than the app's English UI. TMDB carries
 *  localized cuts (Naruto's "Italian Sagas", CJK-named groupings). These are
 *  hidden from the switcher entirely (see orderGroupings). Detected by a leading
 *  language word or any non-ASCII character. */
function isLocalizedGroupingName(name: string): boolean {
  // Any non-ASCII char (CJK names, accented locale titles).
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) > 127) return true;
  }
  const first = name.trim().toLowerCase().split(/\s+/)[0] ?? "";
  return [
    "italian", "german", "french", "spanish", "portuguese", "brazilian",
    "japanese", "korean", "chinese", "russian", "polish", "dutch", "turkish",
    "latin", "castilian", "mexican",
  ].includes(first);
}

/** Display-order rank. Lower sorts left and (since the default is the leftmost)
 *  is preferred. Order: an ENGLISH saga grouping, then arc groupings, then
 *  combos. Localized groupings are FILTERED OUT before ranking, so they never
 *  reach this. */
function groupingRank(name: string): number {
  const n = name.toLowerCase();
  // COMBO IS TESTED FIRST, AND THAT ORDER IS LOAD-BEARING. One Piece's combo
  // grouping is literally named "Season, Arc & Saga Combos", so a "saga" check
  // that ran first would match it, sort it leftmost, AND make it the default -
  // the exact opposite of what we want.
  if (n.includes("combo") || n.includes("combined")) return 2;
  // Only an ENGLISH "Sagas" leads (One Piece).
  if (n.includes("saga")) return 0;
  return 1;
}

/** Display name for a grouping. TMDB's own label for the fine-grained grouping
 *  is the singular "Story Arc", which reads wrong on a tab that contains 55 of
 *  them. Everything else is shown as the source names it. */
export function groupingDisplayName(name: string): string {
  return name.trim().toLowerCase() === "story arc" ? "Story Arcs" : name;
}

/** English-only groupings, Sagas first, story arcs next, combos last. Stable
 *  within a rank, so the backend's own ordering breaks ties. Localized
 *  groupings (Italian Sagas, CJK-named cuts) are HIDDEN entirely: they read as
 *  clutter in an English UI, and a whole show of them (all groupings localized)
 *  is vanishingly rare. If filtering would leave nothing, we keep the localized
 *  ones so the user is never stranded with an empty switcher. Never mutates
 *  the input. */
export function orderGroupings(groupings: ArcGrouping[]): ArcGrouping[] {
  const english = groupings.filter((g) => !isLocalizedGroupingName(g.name));
  const usable = english.length > 0 ? english : groupings;
  return usable
    .map((g, i) => ({ g, i }))
    .sort((a, b) => groupingRank(a.g.name) - groupingRank(b.g.name) || a.i - b.i)
    .map((e) => e.g);
}

/** The grouping to open on by default: the first one in display order, i.e. the
 *  Sagas grouping when the show has one. `undefined` for a show with no
 *  groupings (the caller then leaves the backend's own pick alone). */
export function preferredGroupingId(groupings: ArcGrouping[]): string | undefined {
  return orderGroupings(groupings)[0]?.id;
}

/** True while `result` is a grouping about to be replaced by the one asked for (or, with
 *  none pinned, by the preferred default the panels adopt). Arc ids are per grouping, so
 *  an arc opened from this result vanishes when the other arrives: anything that opens
 *  an arc once, for a resume or a notification, has to wait for the final result. */
export function arcResultIsInterim(result: ArcResult | null, groupingId?: string): boolean {
  if (!result || result.groupings.length < 2) return false;
  const target = groupingId ?? preferredGroupingId(result.groupings);
  return !!target && target !== result.grouping_id
    && result.groupings.some((g) => g.id === target);
}

// ---------------------------------------------------------------------------
// Episode-number range
// ---------------------------------------------------------------------------

/** Absolute (whole-series) episode number for every main-run video id, 1-based
 *  in broadcast order. This is what lets arc ranges read as a plain, unambiguous
 *  `E20-E67` regardless of how the addon splits the show into seasons: an addon
 *  that numbers Naruto per-season (S04E1 = the 160th episode) would otherwise
 *  make a range read "E1-E6" for a mid-series arc. Specials (season 0) are
 *  excluded so they do not shift the main-run count. */
export function absoluteEpisodeMap(videos: VideoEntry[]): Map<string, number> {
  // BROADCAST order, by (season, episode) -- the SAME order the Rust join uses
  // (see arcs.rs). The addon's own numbering is its reliable broadcast order; its
  // air dates are the field providers most often corrupt. AIOMetadata dates
  // Naruto's "Jiraiya Returns" block ~18 weeks early, so an air-date sort scatters
  // those episodes and hands every one of them the WRONG absolute number (the arc
  // range then read a nonsensical jumble). Sorting by (season, episode) numbers
  // "Gotta See!" (addon S2E49) as episode 101, which is exactly right, so the row
  // labels and the arc's `E101-E208` range agree. Undated episodes are unaffected.
  const main = videos
    .filter((v) => (v.season ?? 0) >= 1 && v.episode != null)
    .sort((a, b) => (a.season! - b.season!) || (a.episode! - b.episode!));
  const m = new Map<string, number>();
  main.forEach((v, i) => m.set(v.id, i + 1));
  return m;
}

/** Human episode range for an arc, always as absolute `Eyy` (no season prefix),
 *  e.g. `E20-E67` or the single `E135`. Empty string when NONE of the arc's
 *  episode ids resolve. `absoluteById` comes from `absoluteEpisodeMap`. */
export function arcEpisodeRange(
  arc: StoryArc,
  absoluteById: Map<string, number>,
): string {
  let first: number | null = null;
  let last: number | null = null;
  for (const id of arc.episode_ids) {
    const abs = absoluteById.get(id);
    if (abs == null) continue;
    if (first == null) first = abs;
    last = abs;
  }
  if (first == null || last == null) return "";
  return first === last ? `E${first}` : `E${first}-E${last}`;
}

// ---------------------------------------------------------------------------
// Arc kind labelling: trust Aura's episodes, not TMDB's arc NAME.
//
// TMDB bakes a filler marker into the arc's title string ("The Past (Filler)",
// "Gotei 13 Invading Army (Filler)"), and Aura used to render that verbatim.
// It is wrong often enough to matter, in both directions:
//
//   * Bleach's "The Past" arc is titled "(Filler)" and is fully CANON. Every
//     episode row underneath it correctly showed no filler tag, so the tile
//     and the list it opened contradicted each other.
//   * "Gotei 13 Invading Army" is titled "(Filler)" and is filler EXCEPT for
//     its last episode (E342), which is canon. A flat label cannot say that.
//
// Aura already has per-episode filler / recap data from AIOMetadata and the
// Aura Cloud release signal, and that is what every other surface renders. So
// the arc tile derives its label from the SAME data, using the SAME predicate,
// and the two can no longer disagree.
//
// The fallback matters as much as the fix: for a show Aura has NO kind data
// for, TMDB's parenthetical is the only signal there is, so it is kept. The
// test is made at the SHOW level, not the arc level, because a fully-canon arc
// inside a show that does have data carries no flags at all, and an arc-level
// test would read that as "no data" and fall straight back to the wrong label.
// ---------------------------------------------------------------------------

/** Trailing parenthetical or dash-suffixed kind marker in a TMDB arc name. */
const ARC_KIND_SUFFIX =
  /\s*[([\u2013-]\s*(?:mostly\s+|partly\s+|part\s+)?(?:filler|anime[- ]only|non[- ]canon|recap)(?:\s+arc)?\s*[)\]]?\s*$/i;

/** Drop TMDB's baked-in kind marker so Aura can render its own, accurate one. */
export function stripArcKindSuffix(name: string): string {
  const out = name.replace(ARC_KIND_SUFFIX, "").trim();
  // Never return an empty title: an arc genuinely called "Filler" would
  // otherwise lose its whole name.
  return out.length > 0 ? out : name.trim();
}

export interface ArcKindSummary {
  /** The name to render: TMDB's, minus its kind marker, when Aura has data. */
  name: string;
  /** Episodes in this arc that Aura considers filler. */
  filler: number;
  /** The arc's REAL length, not the number of episodes that resolved. Those
   *  differ: TMDB lists episodes Aura cannot always map (see `StoryArc.dropped`),
   *  and counting only the resolved ones made `filler === total` true for an arc
   *  where 3 of 20 ids resolved and all 3 happened to be filler, flattening a
   *  mostly-canon arc to the bare word "Filler". */
  total: number;
  /** How many of `total` Aura could actually look at. `filler` is drawn from
   *  these, so `resolved < total` means the filler figure is a floor. */
  resolved: number;
  /** False when the show has no kind data anywhere, in which case `filler` is
   *  meaningless and TMDB's own marker was left in `name`. */
  known: boolean;
}

/** True when this show carries filler / recap data from any source, and Aura is
 *  therefore the better authority on an arc's composition than TMDB's title. */
export function showHasKindData(
  videos: VideoEntry[],
  kinds: { id: string; kind: string }[],
): boolean {
  if (kinds.length > 0) return true;
  return videos.some(
    (v) =>
      v.is_filler === true ||
      v.is_recap === true ||
      v.episode_kind === "filler" ||
      v.episode_kind === "recap",
  );
}

/** How much of an arc is filler, by Aura's own reckoning.
 *
 *  The predicate is deliberately identical to DetailView's `countFillerRecap`
 *  and to `mergedKindFlags`: cloud signal first, then the VideoEntry booleans,
 *  then the legacy string. Any divergence here would put a tile and the
 *  episode rows it opens into disagreement, which is the bug this exists to
 *  prevent. */
export function arcKindSummary(
  arc: StoryArc,
  byId: Map<string, VideoEntry>,
  kinds: { id: string; kind: string }[],
  known: boolean,
): ArcKindSummary {
  const total = arc.episode_ids.length;
  if (!known) {
    return { name: arc.name, filler: 0, total, resolved: total, known: false };
  }
  let filler = 0;
  let resolved = 0;
  for (const id of arc.episode_ids) {
    const v = byId.get(id);
    if (!v) continue;
    resolved += 1;
    const isFiller =
      kinds.some((k) => k.id === id && k.kind === "filler") ||
      v.is_filler === true ||
      v.episode_kind === "filler";
    if (isFiller) filler += 1;
  }
  return { name: stripArcKindSuffix(arc.name), filler, total, resolved, known: true };
}
