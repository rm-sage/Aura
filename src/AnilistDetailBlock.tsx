// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// AnilistHeroDock - "Your AniList" on the Detail page hero: the second tier of
// the hero meta plate (under the title facts, above the ratings), one row of
// transparent segments on the plate's own frost (open on AniList with the
// status chip and EP, the season / part tag, SCORE). The favourite toggle
// lives in the score menu (2026-12-04, the user: so the AniList and Simkl rows
// align by default); the row shows a small filled heart beside the score when
// the entry is a favourite.
// Spec: docs/superpowers/specs/2026-12-02-anilist-lists-ratings-favourites.md
//
// Split in two: `useAnilistDetailEntry` holds every read, write and rule (the
// season-scoped ref, the one-at-a-time score queue, the Simkl mirror, the
// heart bounce), `AnilistHeroDock` only draws it. Labels use the shared
// vocabulary (styles/glass-anilist-labels.css), the tier glass-anilist.css.
//
// What it shows is the AniList entry Aura would WRITE to: the selected season,
// resolved in this order (spec 2026-12-08, AniList strict title match and Fix
// match): the season's shared AIOMetadata `anilist_id`, else the user's Fix
// match pick (anilistMatches.ts, applied as the ref's `anilistId`), else an
// exact source (an `anilist:` / `kitsu:` / `mal:` / `anidb:` id, or a strict
// Fribb season row), and only after a real miss Rust's STRICT title match
// (exactly one AniList candidate with the same normalized title, year, format
// and episode count; `anilist_title_match.rs`, sent title hints only for a
// movie or a one-season show at title level or season 1, never a split season
// or Specials). Never containment or similarity, never the SEQUEL walk. No
// match means no controls and a "Not matched" segment, which (where a pick can
// apply: no AIOMetadata id, not split, not Specials) is a button opening
// FixMatchMenu; a title or user match draws a "By title" / "Your pick" chip in
// the tag column that opens the same menu. The entry's own title names
// the season ("Sousou no Frieren 2nd Season"): it is the link segment's hover
// and accessible name, and the score picker's header, so the user sees what a
// score lands on at the moment they give one.
//
// SPLIT SEASONS (one Stremio season = several AniList / MAL entries, Slime
// Season 2 = Part 1 episodes 1 to 12 and Part 2 from 13): the row follows the
// part of the current / next episode (auto), and the user can pick a part: the
// tag ("S2 · Part 2") is a quick switch (toggles two parts, opens the menu for
// more) and the score menu carries a Part switch (SegmentedControl for two, a
// list for more). A pick re-targets the WHOLE row (status, EP, score,
// favourite) and the Simkl row, and sticks for that title + season while the
// app runs (bounded); changing season clears it. Rust's resolve answer lists
// the parts with their exact ids (`parts`); a part is asked for with
// `episode = offset + 1`.
//
// `SimklHeroRow` (2026-12-04) is the plate's THIRD tier when Simkl is
// connected, for ANY title (movies and shows too, not only anime): the user's
// Simkl list row (simklStore.ts, read once when the page opens, from Rust's
// activities-gated library snapshot) as the same family of segments: the
// Simkl mark with the status chip (opens the title on Simkl), EP when Simkl
// reports a count, and SCORE (1 to 10, the ScorePicker's Simkl-only chips).
// No favourite: Simkl has none. A title on no Simkl list shows "Not on list"
// and no SCORE: rating it there would make Simkl file it on a list. The
// AniList row follows the same rule since 2026-12-06 (the user: keep the two
// consistent, a list first, never a list picked FOR you by a score): an entry
// on no AniList list shows no SCORE (and so no favourite toggle, which lives
// in the score menu) until it is added. Both rows offer "+ Add" for a title
// on no list (ListAddMenu.tsx: pick a status, the row re-reads and SCORE
// appears), and every Simkl link
// segment opens Simkl (the row's page, Rust's link for an unlisted title, or a
// Simkl search when the season is not matched). An anime
// follows the selected season (and part): Simkl keeps one anime row per cour,
// matched by the cour's exact AniList / MAL ids (Rust, the same Fribb rules as
// the AniList row). A non-anime show is one Simkl row: its status and score
// stay the show's, and EP shows the SELECTED season's progress from Simkl's
// per-season counters (`useSimklSeasons`).
//
// Both rows sit in ONE grid (`.aura-al-tier`, DetailView): logo, status, EP,
// tag and SCORE are shared columns, so the rows line up; one row alone
// collapses to its own widths.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import ScorePicker, { SmileyGlyph, type ScorePickerPart } from "./ScorePicker";
import ListAddMenu, { type ListAddOption } from "./ListAddMenu";
import FixMatchMenu, { type FixMatchPick } from "./FixMatchMenu";
import { isAnilistStatus, type AnilistStatus } from "./anilistScore";
import {
  addAnilistEntry,
  formatScore,
  rawFromSimkl,
  rawToFormat,
  setAnilistFavourite,
  setAnilistScore,
  setSimklRating,
  simklFromRaw,
  simklItemFor,
  statusLabel,
  titleMatchHints,
  useAnilistMedia,
  useAnilistTitle,
  type AnilistRefInput,
  type AnilistTitleState,
  type CourPart,
  type ScoreFormat,
  type SimklItemRef,
  type StatusIfNew,
} from "./anilistStore";
import {
  addSimklTitle,
  noteSimklRated,
  rateSimklTitle,
  SIMKL_PROGRESS,
  simklAddStatuses,
  simklChipStatus,
  simklLinkFor,
  simklSearchUrl,
  simklStatusLabel,
  useSimklSeasons,
  useSimklTitle,
  type SimklRow,
  type SimklSeasonScope,
  type SimklStatus,
} from "./simklStore";
import { getScrobbleConnections, useScrobbleConnections } from "./scrobbleConn";
import { simklQuotaSentence, simklQuotaUntil } from "./simklBudget";
import { isAnimeMeta } from "./aiometadata";
import { clearAnilistPick, setAnilistPick, useAnilistPick, type MatchPick } from "./anilistMatches";
import { useLibraryMap } from "./LibraryContext";
import { getManualWatchedState, useManualWatchedVersion } from "./manualWatched";
import { isSkipped, useSkipMarksVersion } from "./skipMarks";
import { isEpisodeWatched } from "./episodeSpoilers";
import { openExternalUrl } from "./externalUrl";
import { BrandLogo } from "./logodev";
import { bounceGlyph } from "./reducedMotion";
import FreshnessRing from "./FreshnessRing";
import { useFreshnessConsumer } from "./listFreshness";
import { splitPartLabel } from "./splitCours";
import type { LibraryItem, MetaDetail, VideoEntry } from "./types";

// ---------------------------------------------------------------------------
// Split-season parts, shared by the AniList and Simkl rows
// ---------------------------------------------------------------------------

/** Titles + seasons whose part knowledge / manual pick is kept (LRU). */
const PART_CAP = 50;
/** What is known about a `${metaId}|${season}`: its parts, or null when an
 *  answer said the season is not split. Absent = not known yet. */
const knownParts = new Map<string, CourPart[] | null>();
/** The user's manual part pick (an index into the parts), per title + season,
 *  for as long as the app runs; cleared when the user changes season. */
const pickedPart = new Map<string, number>();
const partListeners = new Set<() => void>();

function partEmit(): void {
  for (const l of partListeners) l();
}
function partSubscribe(cb: () => void): () => void {
  partListeners.add(cb);
  return () => { partListeners.delete(cb); };
}

/** What the two maps hold for one key, as one snapshot. Render reads the
 *  maps ONLY through it: a bare `knownParts.get(key)` in render is memoized on
 *  `key` alone under the React Compiler, so a later write never shows. */
interface PartSnap {
  known: CourPart[] | null | undefined;
  picked: number | undefined;
}
const NO_PART_SNAP: PartSnap = { known: undefined, picked: undefined };

/** A getSnapshot for one key: a new object only when either value changed
 *  (useSyncExternalStore needs a stable snapshot between writes). */
function partSnapReader(key: string | null): () => PartSnap {
  let last = NO_PART_SNAP;
  return () => {
    if (!key) return NO_PART_SNAP;
    const known = knownParts.get(key);
    const picked = pickedPart.get(key);
    if (last.known !== known || last.picked !== picked) last = { known, picked };
    return last;
  };
}

function lruSet<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > PART_CAP) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function sameParts(a: CourPart[] | null | undefined, b: CourPart[] | null): boolean {
  if (!a || !b) return a === b;
  return a.length === b.length && a.every((p, i) =>
    p.offset === b[i].offset && p.anilistId === b[i].anilistId && p.malId === b[i].malId);
}

/** Record what an answer said about a season's parts. Parts, once known,
 *  are never overwritten by a "not split" (an exact AIOMetadata id answers
 *  without the split, while the other row's answer still lists it). */
function noteSeasonParts(key: string, parts: CourPart[] | null): void {
  const had = knownParts.get(key);
  if (parts === null && (had || knownParts.has(key))) return;
  if (knownParts.has(key) && sameParts(had, parts)) return;
  lruSet(knownParts, key, parts);
  partEmit();
}

/** The part holding a season's `episode`: the last whose offset is below it
 *  (Rust's `season_cour` rule). Null before every part. */
export function partIndexFor(parts: CourPart[], episode: number): number | null {
  let pick: number | null = null;
  for (let i = 0; i < parts.length; i++) if (parts[i].offset < episode) pick = i;
  return pick;
}

/** The label of part `i` ("Part 2", or its episode span "Eps 13-24" when
 *  the season's first listed part starts past episode 1, so the part numbers
 *  are unknown): splitCours.ts's one rule, shared with the Songs tab. */
function partLabel(parts: CourPart[], i: number): string {
  return splitPartLabel(parts.map((p) => p.offset), i);
}

/** The parts are numbered ("Part k"), not named by episode span. */
function partsNumbered(parts: CourPart[]): boolean {
  return parts.length > 0 && parts[0].offset === 0;
}

interface SeasonPart {
  /** `${metaId}|${season}`, null with no season. */
  key: string | null;
  /** The season's parts (null: not split, or not known yet). */
  parts: CourPart[] | null;
  /** The part shown (manual pick, else the auto one), or null. */
  index: number | null;
  /** The part the current / next episode is in. */
  autoIndex: number | null;
  /** The shown part is the user's pick, not the auto one. */
  manual: boolean;
  /** The episode to send so the resolver picks the shown part: its offset + 1,
   *  else the auto episode. */
  episode: number | null;
  /** What the Simkl read keys by: the shown part's offset once the season is
   *  known split, else null (so watching an episode, or learning the season
   *  is not split, never re-keys the Simkl read). */
  simklCour: number | null;
  /** An answer has said whether the season is split (either row's). */
  partsKnown: boolean;
  /** Show a part (null back to auto). Picking the auto part clears the pick. */
  pick: (i: number | null) => void;
  /** What an answer said about the parts (either row reports it). */
  note: (parts: CourPart[] | null) => void;
}

/** The shared part state of one title + season. `autoEpisode` is the
 *  season's current / next episode (null when it cannot matter). */
function useSeasonPart(metaId: string, season: number | null, autoEpisode: number | null): SeasonPart {
  const key = season != null && season > 0 ? `${metaId}|${season}` : null;
  const readSnap = useMemo(() => partSnapReader(key), [key]);
  const snap = useSyncExternalStore(partSubscribe, readSnap, readSnap);
  // A season change clears the pick of the season left (the user's rule:
  // the pick holds for that title + season, until the season changes).
  const prev = useRef<{ metaId: string; season: number | null } | null>(null);
  useEffect(() => {
    const was = prev.current;
    prev.current = { metaId, season };
    if (!was || was.metaId !== metaId || was.season === season || was.season == null) return;
    if (pickedPart.delete(`${metaId}|${was.season}`)) partEmit();
  }, [metaId, season]);
  const known = snap.known;
  const parts = known && known.length >= 2 ? known : null;
  const autoIndex = parts && autoEpisode != null ? partIndexFor(parts, autoEpisode) : null;
  const rawPick = snap.picked;
  const pickIndex = parts && rawPick != null && rawPick < parts.length ? rawPick : null;
  const index = pickIndex ?? autoIndex;
  const episode = parts && index != null ? parts[index].offset + 1 : autoEpisode;
  const simklCour = parts && index != null ? parts[index].offset : null;
  // A pick that progress has reached is no longer a pick: drop it, so the
  // part follows progress again when the auto part moves on (else the old
  // pick would silently take back over as a manual one).
  useEffect(() => {
    if (!key || pickIndex == null || pickIndex !== autoIndex) return;
    if (pickedPart.delete(key)) partEmit();
  }, [key, pickIndex, autoIndex]);
  const pick = useCallback((i: number | null) => {
    if (!key) return;
    const cur = knownParts.get(key);
    const auto = cur && autoEpisode != null ? partIndexFor(cur, autoEpisode) : null;
    if (i == null || i === auto) {
      if (pickedPart.delete(key)) partEmit();
      return;
    }
    if (pickedPart.get(key) === i) return;
    lruSet(pickedPart, key, i);
    partEmit();
  }, [key, autoEpisode]);
  const note = useCallback((p: CourPart[] | null) => {
    if (key) noteSeasonParts(key, p);
  }, [key]);
  return {
    key, parts, index, autoIndex, manual: pickIndex != null && pickIndex !== autoIndex,
    episode, simklCour, partsKnown: key != null && known !== undefined, pick, note,
  };
}

/** The picker's part switch props for a row, or null with no parts. */
function pickerPart(sp: SeasonPart): ScorePickerPart | null {
  if (!sp.parts || sp.index == null) return null;
  return {
    labels: sp.parts.map((_, i) => partLabel(sp.parts!, i)),
    index: sp.index,
    autoIndex: sp.autoIndex,
    onPick: sp.pick,
  };
}

/** The season's current / next episode for a series rooted on an IMDb id
 *  (the only roots Fribb splits), else null. Memo deps: the watch state. */
function useAutoEpisode(
  metaId: string,
  isMovie: boolean,
  season: number | null,
  videos: VideoEntry[],
  exactSeasonId: number | null,
): number | null {
  const byId = useLibraryMap();
  const manualVersion = useManualWatchedVersion();
  const skipVersion = useSkipMarksVersion();
  return useMemo(
    () => (isMovie || exactSeasonId != null || season == null || season <= 0
      || !/^tt\d+/i.test(metaId.trim())
      ? null
      : currentSeasonEpisode(byId, videos, season)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isMovie, exactSeasonId, season, metaId, byId, videos, manualVersion, skipVersion],
  );
}

interface Props {
  /** The Stremio meta id ("tt123", "kitsu:46474", ...). */
  metaId: string;
  /** The title's media type ("movie" disables season logic). */
  mediaType: string | null | undefined;
  /** The Detail page's selected season (null until the episode panel picks). */
  season: number | null;
  /** The title's videos (any order). The season's shared `anilist_id` and the
   *  "Adds it as ..." status are derived from them. */
  videos: VideoEntry[];
  /** False while the meta detail is still loading. */
  detailReady: boolean;
  /** The meta detail (null while loading): the strict title match's hints
   *  (`titleMatchHints`: title, year, episode count) are read from it. */
  detail: MetaDetail | null;
  /** The title's name, for a failure toast before the AniList title is read. */
  titleName: string;
  /** DetailView is fading out: the picker (portalled) closes at once. */
  closing: boolean;
}

/** One queued score pick and the entry it was made for. */
interface ScoreJob {
  raw: number;
  anilistId: number;
  statusIfNew: StatusIfNew;
  /** The listed Simkl row to mirror to, by its own Simkl id (null: none). */
  simklItem: SimklItemRef | null;
  title: string;
}

/** The season's AniList id when EVERY video of the season carries the same
 *  AIOMetadata `anilist_id` (a split cour has two: then there is no exact id
 *  and the resolver decides). */
export function sharedSeasonAnilistId(videos: VideoEntry[], season: number | null): number | null {
  if (season == null) return null;
  let id: number | null = null;
  for (const v of videos) {
    if ((v.season ?? 0) !== season) continue;
    const a = v.anilist_id;
    if (typeof a !== "number" || !(a > 0)) return null;
    if (id === null) id = a;
    else if (id !== a) return null;
  }
  return id;
}

/** The season's AniList id as BOTH Detail rows apply it, and where it came
 *  from. Precedence (spec 2026-12-08): AIOMetadata's shared season id, else
 *  the user's Fix match pick for this title and season, else nothing (the
 *  resolver decides: the other exact sources, then the strict title match).
 *  The pick is applied as the ref's exact `anilistId`, so every resolver
 *  honours it with no branch of its own. It never applies to Specials (season
 *  0 shares the title-level key) nor to a season known to be split into cours
 *  (the Part switch is the only tool there). */
interface SeasonMatch {
  /** AIOMetadata's shared season id (null for a movie). */
  exact: number | null;
  /** The user's pick, when it is the one applied (no exact id, not split). */
  pick: MatchPick | null;
  /** `exact ?? pick.a`, or null. */
  seasonAnilistId: number | null;
}

function useSeasonMatch(
  metaId: string,
  isMovie: boolean,
  videos: VideoEntry[],
  season: number | null,
): SeasonMatch {
  const exact = useMemo(
    () => (isMovie ? null : sharedSeasonAnilistId(videos, season)),
    [isMovie, videos, season],
  );
  // The split test reads the shared part store (either row may learn it).
  const partKey = !isMovie && season != null && season > 0 ? `${metaId}|${season}` : null;
  const readSnap = useMemo(() => partSnapReader(partKey), [partKey]);
  const partSnap = useSyncExternalStore(partSubscribe, readSnap, readSnap);
  const split = (partSnap.known?.length ?? 0) >= 2;
  const pickable = isMovie || season == null || season > 0;
  const rawPick = useAnilistPick(pickable ? metaId : null, isMovie ? null : season);
  const pick = exact == null && !split ? rawPick : null;
  return { exact, pick, seasonAnilistId: exact ?? pick?.a ?? null };
}

/** The Simkl ids a pick adds: its MAL id, when AniList knows one. */
function pickMalIds(pick: MatchPick | null): { mal: number } | Record<string, never> {
  return pick && pick.m != null && pick.m > 0 ? { mal: pick.m } : {};
}

/** The strict title match the AniList row's resolve made for this title, as
 *  Simkl ids (`anilist`, plus `mal` when AniList knows one), or null. Only
 *  where the title match may answer: no exact or picked id, a movie or a
 *  series at title level or season 1, no known split. */
function titleMatchSimklIds(
  t: AnilistTitleState,
): { anilist: number; mal?: number } | null {
  if (t.state !== "ready" || t.matchVia !== "title" || t.anilistId == null) return null;
  const c = t.candidates.find((x) => x.anilistId === t.anilistId && x.via === "title");
  if (!c) return null;
  return c.malId != null && c.malId > 0 ? { anilist: c.anilistId, mal: c.malId } : { anilist: c.anilistId };
}

/** The AniList row's resolve state for a title the strict title match may
 *  answer (no exact or picked id, a movie or a series at title level or
 *  season 1, no known split), read through the shared resolve cache with
 *  the AniList row's own cache key (hints are not part of it), so it costs
 *  no extra request. Null ref (OFF) everywhere else. */
function useTitleMatchFor(
  metaId: string,
  mediaType: string | null | undefined,
  isMovie: boolean,
  season: number | null,
  hasMatch: boolean,
  split: boolean,
  enabled: boolean,
): AnilistTitleState {
  const eligible = enabled && !hasMatch && !split
    && (isMovie || season == null || season === 1) && /^tt\d+/i.test(metaId.trim());
  const ref = useMemo<AnilistRefInput | null>(
    () => (eligible
      ? { id: metaId, ...(mediaType ? { mediaType } : {}), season: isMovie ? null : season, anilistId: null }
      : null),
    [eligible, metaId, mediaType, isMovie, season],
  );
  return useAnilistTitle(ref);
}

/** Whether the AniList entry being rated stands for the WHOLE Simkl item, the
 *  only case a score may be mirrored there. Simkl keeps one rating per title
 *  (no seasons), while AniList keeps one per season: mirroring a per-season
 *  score would let season 2 overwrite (or a Clear remove) the rating season 1
 *  gave. True for a movie; for an anime-database root (`kitsu:` / `mal:` /
 *  `anilist:` / `anidb:`: it names one cour, which is also the Simkl item's
 *  id) at title level or its first season; and for any other series root (`tt`,
 *  `tmdb:`: a whole show, seasons and all) only with ONE main season whose
 *  videos name at most one AniList entry (a split cour names two). Never for
 *  Specials. */
export function scoreMirrorsWholeTitle(
  metaId: string,
  isMovie: boolean,
  videos: VideoEntry[],
  season: number | null,
): boolean {
  if (isMovie) return true;
  if (season === 0) return false;
  if (/^(anilist|kitsu|mal|anidb):\d+/i.test(metaId.trim())) return season == null || season === 1;
  const seasons = new Set<number>();
  const ids = new Set<number>();
  for (const v of videos) {
    const s = v.season ?? 1;
    if (s <= 0) continue;
    seasons.add(s);
    if (typeof v.anilist_id === "number" && v.anilist_id > 0) ids.add(v.anilist_id);
  }
  return seasons.size <= 1 && ids.size <= 1;
}

/** What a FIRST score creates on AniList (the spec's statusIfNew): Completed
 *  when Aura shows the season (or the movie) fully watched, Watching with any
 *  progress, else Completed (rating something is mostly done after watching). */
function statusIfNewFor(
  byId: Map<string, LibraryItem>,
  metaId: string,
  isMovie: boolean,
  videos: VideoEntry[],
  season: number | null,
  /** A split season's shown part: only its episodes, (lo, hi] by number. */
  range: { lo: number; hi: number } | null = null,
): StatusIfNew {
  if (isMovie) {
    if (isEpisodeWatched(byId, metaId)) return "COMPLETED";
    const off = Number(byId.get(metaId)?.state?.timeOffset) || 0;
    if (getManualWatchedState(metaId) === "in-progress" || off > 0) return "CURRENT";
    return "COMPLETED";
  }
  const list = videos.filter((v) => (season == null ? (v.season ?? 1) > 0 : (v.season ?? 0) === season)
    && (!range || (typeof v.episode === "number" && v.episode > range.lo && v.episode <= range.hi)));
  if (list.length === 0) return "COMPLETED";
  const root = byId.get(metaId)?.state;
  const resumeId = (Number(root?.timeOffset) || 0) > 0 && typeof root?.video_id === "string"
    ? root.video_id : null;
  let done = 0;
  let started = false;
  for (const v of list) {
    if (isSkipped(v.id) || isEpisodeWatched(byId, v.id)) done += 1;
    else if (getManualWatchedState(v.id) === "in-progress" || v.id === resumeId) started = true;
  }
  if (done === list.length) return "COMPLETED";
  return done > 0 || started ? "CURRENT" : "COMPLETED";
}

/** The season's current / next episode: the first (by number) Aura does not
 *  show watched or skipped, else the last one (a finished season stands at its
 *  end). Null with no numbered episode. Picks the cour (the auto part) of a
 *  split season. */
export function currentSeasonEpisode(
  byId: Map<string, LibraryItem>,
  videos: VideoEntry[],
  season: number,
): number | null {
  let next: number | null = null;
  let last: number | null = null;
  for (const v of videos) {
    if ((v.season ?? 0) !== season) continue;
    const e = v.episode;
    if (typeof e !== "number" || !(e > 0)) continue;
    if (last === null || e > last) last = e;
    if (isSkipped(v.id) || isEpisodeWatched(byId, v.id)) continue;
    if (next === null || e < next) next = e;
  }
  return next ?? last;
}

/** The favourite mark beside the score on the row (visual only; the row's
 *  and the SCORE button's accessible names say "favourite"). */
function FavBadge() {
  return (
    <span className="aura-al-fav aura-al-fav-badge" aria-hidden>
      <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor"
           strokeWidth="1.9" strokeLinejoin="round">
        <path d="M12 20.3s-7.6-4.6-7.6-10.2A4.3 4.3 0 0 1 12 7.4a4.3 4.3 0 0 1 7.6 2.7c0 5.6-7.6 10.2-7.6 10.2z" />
      </svg>
    </span>
  );
}

/** A season's plain tag: "S2", or "Specials" for season 0, so a matched
 *  specials entry is never read as the main series. */
function seasonTagText(season: number): string {
  return season === 0 ? "Specials" : `S${season}`;
}

/** Two opposed arrows: the season tag switches the part. */
function SwapGlyph() {
  return (
    <svg className="aura-al-swap" width="9" height="9" viewBox="0 0 24 24" aria-hidden fill="none"
         stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 4v14M3.5 14.5 7 18l3.5-3.5M17 20V6M13.5 9.5 17 6l3.5 3.5" />
    </svg>
  );
}

function LockGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden fill="none"
         stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5" y="11" width="14" height="9.5" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

/** The "opens in the browser" mark on the link segment (shown on hover). */
function ExtGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} width="10" height="10" viewBox="0 0 24 24" aria-hidden fill="none"
         stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 5h5v5M19 5l-8 8M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4" />
    </svg>
  );
}

/** The score as spoken ("8 out of 10", "4 out of 5", "Liked"); "" unrated. */
function spokenScore(raw: number, format: ScoreFormat): string {
  const text = formatScore(raw, format);
  if (!text) return "";
  if (format === "POINT_3") return text;
  if (format === "POINT_5") return `${rawToFormat(raw, format)} out of 5`;
  return `${text} out of ${format === "POINT_100" ? 100 : 10}`;
}

/** The score in the user's own format, in the shared label vocabulary: the
 *  value bright and its scale dim ("8" + "/10"), five stars for POINT_5, the
 *  smiley and its word for POINT_3. The visual part is aria-hidden behind a
 *  spoken form. Null when unrated. */
function AnilistScoreValue({ raw, format }: { raw: number; format: ScoreFormat }) {
  const spoken = spokenScore(raw, format);
  if (!spoken) return null;
  const v = rawToFormat(raw, format);
  let visual: React.ReactNode;
  if (format === "POINT_5") {
    visual = (
      <span aria-hidden className="aura-al-stars inline-flex items-center gap-px self-center">
        {[1, 2, 3, 4, 5].map((i) => (
          <svg key={i} width="12" height="12" viewBox="0 0 24 24"
               fill={i <= v ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8"
               strokeLinejoin="round" className={i <= v ? "" : "opacity-55"}>
            <path d="M12 3.2l2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 17l-5.4 2.9 1.1-6.1-4.5-4.2 6.1-.8z" />
          </svg>
        ))}
      </span>
    );
  } else if (format === "POINT_3") {
    visual = (
      <span aria-hidden className="aura-al-num inline-flex items-center gap-1.5 self-center">
        <SmileyGlyph value={v as 1 | 2 | 3} size={14} />
        {formatScore(raw, format)}
      </span>
    );
  } else {
    visual = (
      <span aria-hidden className="aura-al-num">
        {formatScore(raw, format)}
        <span className="aura-al-of">/{format === "POINT_100" ? 100 : 10}</span>
      </span>
    );
  }
  return (
    <>
      {visual}
      <span className="sr-only">{spoken}</span>
    </>
  );
}

/** Statuses whose episode count is worth showing (a plan has none started, a
 *  completed entry's count is the total). */
const PROGRESS_STATUSES = new Set(["CURRENT", "REPEATING", "PAUSED", "DROPPED"]);

/** Every read, write and rule behind the dock. The render (AnilistHeroDock)
 *  draws what this returns and calls its handlers; nothing here knows layout. */
export function useAnilistDetailEntry({
  metaId, mediaType, season, videos, detailReady, detail, titleName,
}: Props) {
  const conn = useScrobbleConnections();
  const isMovie = (mediaType ?? "").toLowerCase() === "movie";
  // A series whose episode panel has not picked a season yet waits for it
  // (asking at title level first would flash another season's entry).
  const hasSeasons = !isMovie && videos.some((v) => typeof v.season === "number");
  const waiting = !detailReady || (hasSeasons && season == null);
  const seasonForRef = isMovie ? null : season;

  // AIOMetadata's season id, else the user's Fix match pick (useSeasonMatch).
  const seasonMatch = useSeasonMatch(metaId, isMovie, videos, season);
  const seasonAnilistId = seasonMatch.seasonAnilistId;
  const matchPick = seasonMatch.pick;
  // Aura's own watch state, for what a first score creates.
  const byId = useLibraryMap();
  const manualVersion = useManualWatchedVersion();
  const skipVersion = useSkipMarksVersion();
  // The season's current / next episode, sent only where it can matter: an
  // IMDb-rooted series season with no exact AIOMetadata id. Rust reads it only
  // for a season Fribb splits into several entries (Slime Season 2 Part 1 /
  // Part 2), so the block shows the cour being watched. The store keys by it
  // only once Rust has reported the season split, and then by COUR
  // (`anilistRefKey`), so marking an episode watched re-resolves nothing on an
  // unsplit season and only a cour change on a split one. A part the user
  // picked is asked for with its own first episode (offset + 1).
  // A pick still gets the episode (it is checked against Fribb's split).
  const autoEpisode = useAutoEpisode(metaId, isMovie, season, videos, seasonMatch.exact);
  const sp = useSeasonPart(metaId, seasonForRef, autoEpisode);
  const shownPart = sp.parts && sp.index != null ? sp.parts[sp.index] : null;
  // An exact AIOMetadata season id that names one cour while the other row
  // has learnt the split: a picked part's own exact id replaces it.
  const refAnilistId = seasonAnilistId != null && shownPart?.anilistId != null
    ? shownPart.anilistId : seasonAnilistId;
  // The ref's id is the user's pick: Rust still checks the season against
  // Fribb (a split Fribb added after the pick comes back as `parts`, and
  // useSeasonMatch then drops the pick), so it gets the episode as well.
  const refIsPick = seasonMatch.exact == null && matchPick != null && refAnilistId === matchPick.a;
  const courEpisode = refAnilistId != null && !refIsPick ? null : sp.episode;
  // The strict title match's hints, only where it may run: no exact id (an
  // AIOMetadata id or a pick answers locally) and no known split.
  const hints = useMemo(
    () => (refAnilistId != null || sp.parts != null ? null : titleMatchHints(detail, videos, seasonForRef, isMovie)),
    [refAnilistId, sp.parts, detail, videos, seasonForRef, isMovie],
  );
  const hintTitle = hints?.title ?? null;
  const hintYear = hints?.year ?? null;
  const hintEpisodes = hints?.episodes ?? null;
  const ref = useMemo<AnilistRefInput | null>(
    () => (waiting || !conn.anilist ? null : {
      id: metaId,
      ...(mediaType ? { mediaType } : {}),
      season: seasonForRef,
      anilistId: refAnilistId,
      ...(refIsPick ? { pick: true } : {}),
      ...(courEpisode != null ? { episode: courEpisode } : {}),
      ...(hintTitle != null && hintYear != null
        ? { title: hintTitle, year: hintYear, ...(hintEpisodes != null ? { episodes: hintEpisodes } : {}) }
        : {}),
    }),
    [waiting, conn.anilist, metaId, mediaType, seasonForRef, refAnilistId, refIsPick, courEpisode, hintTitle, hintYear, hintEpisodes],
  );
  const title = useAnilistTitle(ref);
  // Report what the answer says about the season's parts (the Simkl row reads
  // the same shared state; either row may learn them first).
  const note = sp.note;
  useEffect(() => {
    if (!ref || ref.season == null || ref.season <= 0) return;
    if (title.state === "ready" || title.state === "unmatched") note(title.parts);
  }, [ref, title.state, title.parts, note]);
  const anilistId = title.state === "ready" ? title.anilistId : null;
  // How the shown entry was matched (Fix match draws a chip for "title" and
  // "pick"): AIOMetadata's id is exact, a pick it beats is not applied.
  const matchVia: "exact" | "title" | "pick" = seasonMatch.exact != null
    ? "exact"
    : matchPick
      ? "pick"
      : title.matchVia === "title" ? "title" : "exact";
  // A part switch is in flight until the store answers for the picked part
  // (the last part's state is held meanwhile, so nothing jumps): shown, but
  // nothing is written against it. The store flags the held answer itself
  // (`pending`), which also covers a part with no AniList id of its own (a
  // MAL-only Fribb row), where the id comparison below cannot tell.
  const partPending = title.pending === true
    || (shownPart?.anilistId != null && anilistId != null && anilistId !== shownPart.anilistId);
  const mediaState = useAnilistMedia(anilistId);
  const media = mediaState.media && mediaState.media.id === anilistId ? mediaState.media : null;

  const partRange = useMemo(() => {
    if (!sp.parts || sp.index == null) return null;
    const next = sp.parts[sp.index + 1];
    return { lo: sp.parts[sp.index].offset, hi: next ? next.offset : Number.POSITIVE_INFINITY };
  }, [sp.parts, sp.index]);
  const statusIfNew = useMemo(
    () => statusIfNewFor(byId, metaId, isMovie, videos, season, partRange),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [byId, metaId, isMovie, videos, season, partRange, manualVersion, skipVersion],
  );

  /** The title + season the picker was opened for (null = closed). Keyed on
   *  the slot, not the entry: a part switch from inside the menu keeps it
   *  open, while a season switch or an account drop and reconnect closes it
   *  (never reopens it by itself elsewhere). `focus` says what takes focus. */
  const slot = `${metaId}|${seasonForRef ?? "t"}`;
  const [pickerFor, setPickerFor] = useState<{ slot: string; focus: "score" | "parts" } | null>(null);
  const rateRef = useRef<HTMLButtonElement>(null);
  /** The part tag: a menu it opened returns focus to it, not to Score. */
  const tagRef = useRef<HTMLButtonElement>(null);
  const heartRef = useRef<HTMLButtonElement>(null);
  const closePicker = useCallback(() => setPickerFor(null), []);

  // The entry shown: the media read's (fresh, names the season) when it has
  // landed, else the snapshot's.
  const entry = media
    ? media.entry
    : title.entry
      ? {
        entryId: title.entry.entryId,
        status: title.entry.status,
        progress: title.entry.progress,
        score100: title.entry.score100,
        private: title.entry.private,
        started: title.entry.started,
      }
      : null;
  const episodes = media?.episodes ?? title.entry?.episodes ?? null;
  const favourite = media ? media.isFavourite : title.favourite;
  const favouriteBlocked = media?.isFavouriteBlocked === true;
  const scoreFormat = title.scoreFormat;
  const scoreRaw = entry?.score100 ?? 0;
  const entryTitle = media?.title || null;
  const nameForToast = entryTitle || titleName;
  // A title-level answer with several seasons (no season list to pick from) is
  // shown, never written: which season a score belongs to is not known.
  const writable = title.state === "ready" && anilistId != null && !title.multiSeason;
  // A score (and the favourite, in the same menu) needs a list entry first,
  // as on the Simkl row: "+ Add" files it, then SCORE appears.
  const rateable = writable && entry != null;
  const pickerOpen = rateable && pickerFor !== null && pickerFor.slot === slot;
  // Forget an open picker once its slot is gone (a switch, a reload through
  // "loading", a drop): `pickerOpen` above already hides it this render.
  useLayoutEffect(() => {
    if (pickerFor !== null && !pickerOpen) setPickerFor(null);
  }, [pickerFor, pickerOpen]);
  const togglePicker = useCallback(
    () => setPickerFor((o) => (o !== null && o.slot === slot ? null : { slot, focus: "score" })),
    [slot],
  );
  // The part tag toggles the menu it opened (it is exempt from the menu's
  // outside click, so a second click closes rather than reopens).
  const openPartPicker = useCallback(
    () => setPickerFor((o) => (o !== null && o.slot === slot && o.focus === "parts" ? null : { slot, focus: "parts" })),
    [slot],
  );

  // Score writes, one at a time: a second pick while one is in flight waits
  // and only the LAST pick is sent (two overlapping writes could land out of
  // order, and a rollback of the first would erase the second's optimistic state).
  // Each queued pick carries its OWN target (entry, status, Simkl item, title):
  // the loop outlives a season or part switch, so a pick made on season B
  // while season A's write is in flight must still land on B, never on A.
  const writeRef = useRef<{ busy: boolean; next: ScoreJob | null }>({ busy: false, next: null });
  // Simkl only when this entry is the whole Simkl item (scoreMirrorsWholeTitle):
  // a per-season score, or its Clear, never touches Simkl's one title rating.
  // Never for a season Fribb splits into parts (Simkl keeps one row per part,
  // and the title's IMDb id names Part 1's: Part 2's score would overwrite
  // it), nor for an IMDb-rooted season while no answer has said whether it is
  // split.
  const splitOrUnknown = sp.parts != null
    || (!isMovie && sp.key != null && !sp.partsKnown && /^tt\d+/i.test(metaId.trim()));
  const mirrorsWhole = useMemo(
    () => !splitOrUnknown && scoreMirrorsWholeTitle(metaId, isMovie, videos, seasonForRef),
    [splitOrUnknown, metaId, isMovie, videos, seasonForRef],
  );
  // And only to a row ALREADY on one of the user's Simkl lists: `/sync/ratings`
  // files an unlisted title on a list by itself (the Simkl row refuses to rate
  // one for that reason). The Simkl row's own read, with the same ref and
  // season scope it builds for this title (so the store shares the one read),
  // names the row; the mirror rates it by that row's OWN Simkl id and kind.
  // No listed row (or still loading, or a held answer for another scope, or a
  // row Rust only guessed as the latest of several cours): the score stays on
  // AniList alone.
  // The strict title match this row's own resolve made (shown "By title"),
  // which names the Simkl row too when nothing exact or picked does.
  const titleIds = matchVia === "title" && seasonAnilistId == null ? titleMatchSimklIds(title) : null;
  const titleAid = titleIds?.anilist ?? null;
  const titleMal = titleIds?.mal ?? null;
  const mirrorRef = useMemo<SimklItemRef | null>(() => {
    if (waiting || !conn.simkl || !mirrorsWhole) return null;
    const base = simklItemFor(metaId, isMovie ? "movie" : "anime");
    if (!base) return base;
    // The same ids the Simkl row builds (a pick adds its MAL id, a movie's
    // pick too; a title match its AniList and MAL ids), so the store shares
    // the one read.
    if (seasonAnilistId != null) {
      return { kind: base.kind, ids: { ...base.ids, anilist: seasonAnilistId, ...pickMalIds(matchPick) } };
    }
    if (titleAid != null) {
      return { kind: base.kind, ids: { ...base.ids, anilist: titleAid, ...(titleMal != null ? { mal: titleMal } : {}) } };
    }
    return base;
  }, [waiting, conn.simkl, mirrorsWhole, metaId, isMovie, seasonAnilistId, matchPick, titleAid, titleMal]);
  const mirrorScope = useMemo<SimklSeasonScope | null>(
    () => (mirrorRef && !isMovie && season != null && /^tt\d+/i.test(metaId.trim())
      ? { season, episode: sp.episode, cour: sp.simklCour }
      : null),
    [mirrorRef, isMovie, season, metaId, sp.episode, sp.simklCour],
  );
  const mirrorRead = useSimklTitle(mirrorRef, waiting, mirrorScope);
  const mirrorRow = mirrorRef && !mirrorRead.pending && mirrorRead.state === "ready" ? mirrorRead.row : null;
  const mirrorSimkl = mirrorRow?.status && !mirrorRow.latestCour ? mirrorRow.simkl : null;
  const mirrorKind = mirrorRow?.itemKind ?? mirrorRef?.kind ?? null;
  const simklItem = useMemo<SimklItemRef | null>(
    () => (mirrorSimkl && mirrorKind
      ? { kind: mirrorKind, ids: { simkl: /^\d+$/.test(mirrorSimkl) ? Number(mirrorSimkl) : mirrorSimkl } }
      : null),
    [mirrorSimkl, mirrorKind],
  );
  const sendScore = useCallback(async (raw: number) => {
    if (anilistId == null || partPending) return;
    const job: ScoreJob = { raw, anilistId, statusIfNew, simklItem, title: nameForToast };
    const q = writeRef.current;
    if (q.busy) { q.next = job; return; }
    q.busy = true;
    let cur = job;
    try {
      for (;;) {
        const opts = { title: cur.title };
        // Simkl follows AniList, never leads it: a failed AniList save is
        // rolled back with a toast, and Simkl must not keep a score that
        // AniList (the score the dock shows) does not have.
        const saved = await setAnilistScore(cur.anilistId, cur.raw, cur.statusIfNew, opts);
        // The Simkl row under the dock re-reads the mirrored rating.
        if (saved && cur.simklItem && await setSimklRating(cur.simklItem, simklFromRaw(cur.raw), opts)) {
          noteSimklRated();
        }
        const next = q.next;
        q.next = null;
        // Only the same value for the same entry is already sent: a
        // same-value pick for another season still goes out.
        if (next === null || (next.anilistId === cur.anilistId && next.raw === cur.raw)) break;
        cur = next;
      }
    } finally {
      q.busy = false;
    }
  }, [anilistId, partPending, nameForToast, statusIfNew, simklItem]);

  const onCommit = useCallback((raw: number) => {
    if (raw === scoreRaw && !writeRef.current.busy) return;
    void sendScore(raw);
  }, [scoreRaw, sendScore]);

  // The heart (in the score menu) bounces when the state it shows actually
  // flips to the clicked value (the store applies a write optimistically),
  // never on a click the store refused: a bounce with no change would claim
  // the click was taken. A rollback after a failed write flips it back
  // without a bounce.
  const bounceWantRef = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    const want = bounceWantRef.current;
    bounceWantRef.current = null;
    if (want !== null && want === favourite) {
      bounceGlyph(heartRef.current?.querySelector(".aura-al-heart-glyph") ?? null);
    }
  }, [favourite]);
  const onHeart = useCallback(() => {
    if (anilistId == null || favouriteBlocked || partPending) return;
    const want = !favourite;
    bounceWantRef.current = want;
    void setAnilistFavourite(anilistId, want, { title: nameForToast });
    // A refused click changes nothing, so the effect above never consumes the
    // mark: drop it once the store's re-render (if any) has committed, or a
    // later unrelated flip to the same value would bounce.
    requestAnimationFrame(() => {
      if (bounceWantRef.current === want) bounceWantRef.current = null;
    });
  }, [anilistId, favouriteBlocked, partPending, favourite, nameForToast]);

  const siteUrl = media?.siteUrl || (anilistId != null ? `https://anilist.co/anime/${anilistId}` : null);

  // "Add to list" (2026-12-06): a writable entry with no list entry yet. The
  // menu is keyed on the slot like the score menu (a season or part switch
  // closes it). The add itself is addAnilistEntry: the store updates the
  // snapshot and the media read, so the row shows the entry once it lands.
  const canAdd = writable && !entry && !partPending;
  const [addFor, setAddFor] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const addOpen = canAdd && addFor === slot;
  useLayoutEffect(() => {
    if (addFor !== null && !addOpen) setAddFor(null);
  }, [addFor, addOpen]);
  const toggleAdd = useCallback(() => setAddFor((o) => (o === slot ? null : slot)), [slot]);
  const closeAdd = useCallback(() => setAddFor(null), []);
  /** The link segment: where the closing add menu parks focus once the Add
   *  button is gone, before SCORE takes it. */
  const linkRef = useRef<HTMLButtonElement>(null);
  // Set BEFORE the add is awaited: the store emits (and the row re-renders
  // with SCORE) before addAnilistEntry resolves.
  const focusAfterAdd = useRef<FocusAfterAdd | null>(null);
  const addEntry = useCallback(async (status: string): Promise<string | null> => {
    if (anilistId == null || !isAnilistStatus(status)) return "This entry cannot be added right now.";
    focusAfterAdd.current = { slot, until: performance.now() + FOCUS_AFTER_ADD_MS };
    const out = await addAnilistEntry(anilistId, status, { title: nameForToast, metaId });
    if (typeof out === "string") return null;
    focusAfterAdd.current = null;
    return out.error === "signed_out"
      ? "Reconnect AniList in Settings."
      : "Could not add it to your AniList list. Try again.";
  }, [anilistId, nameForToast, slot, metaId]);
  useLayoutEffect(() => {
    landFocusAfterAdd(focusAfterAdd, slot, rateable, rateRef.current, linkRef.current, tagRef.current);
  }, [rateable, slot]);

  // Fix match (spec 2026-12-08): "Not matched", or the "By title" / "Your
  // pick" chip, opens FixMatchMenu. Offered only where a pick can apply: no
  // AIOMetadata season id (it wins over any pick), a season that is not split
  // into cours (the Part switch is the only tool there), never Specials. The
  // menu is keyed on the slot like the add menu (a season switch closes it).
  const pickable = isMovie || season == null || season > 0;
  const fixable = pickable && !waiting && seasonMatch.exact == null && sp.parts == null;
  const fixOffered = fixable
    && (title.state === "unmatched" || (title.state === "ready" && matchVia !== "exact"));
  const [fixFor, setFixFor] = useState<string | null>(null);
  /** The menu's trigger: the "Not matched" segment or the match chip (one
   *  is drawn at a time). */
  const fixRef = useRef<HTMLButtonElement>(null);
  const fixOpen = fixOffered && fixFor === slot;
  useLayoutEffect(() => {
    if (fixFor !== null && !fixOpen) setFixFor(null);
  }, [fixFor, fixOpen]);
  const toggleFix = useCallback(() => setFixFor((o) => (o === slot ? null : slot)), [slot]);
  const closeFix = useCallback(() => setFixFor(null), []);
  // After a pick (or "Use automatic match") the row re-resolves; once it has
  // settled, focus lands on its link segment (as after an add).
  const focusAfterPick = useRef<FocusAfterAdd | null>(null);
  const pickMatch = useCallback((r: FixMatchPick) => {
    focusAfterPick.current = { slot, until: performance.now() + FOCUS_AFTER_ADD_MS };
    setAnilistPick(metaId, seasonForRef, r);
  }, [metaId, seasonForRef, slot]);
  const clearMatchPick = useCallback(() => {
    focusAfterPick.current = { slot, until: performance.now() + FOCUS_AFTER_ADD_MS };
    clearAnilistPick(metaId, seasonForRef);
  }, [metaId, seasonForRef, slot]);
  const matchSettled = !waiting && title.pending !== true
    && (title.state === "ready" || title.state === "unmatched");
  useLayoutEffect(() => {
    landFocusAfterPick(focusAfterPick, slot, matchSettled, linkRef.current, fixRef.current);
  }, [matchSettled, slot, anilistId]);
  const fixSubject = isMovie || season == null ? titleName : `${titleName} · Season ${season}`;
  return {
    canAdd,
    addOpen,
    addRef,
    toggleAdd,
    closeAdd,
    addEntry,
    linkRef,
    /** Nothing to show at all: AniList not connected (or a guest scope), or
     *  the store answered "off" for a settled ref. */
    hidden: !conn.anilist || conn.scope === "guest" || (!waiting && title.state === "off"),
    /** Connected, but the store answered "off" (AniList could not be read). */
    unavailable: !!conn.anilist && conn.scope !== "guest" && !waiting && title.state === "off",
    loading: waiting || title.state === "loading",
    unmatched: title.state === "unmatched",
    isMovie,
    entry,
    episodes,
    favourite,
    favouriteBlocked,
    scoreFormat,
    scoreRaw,
    entryTitle,
    multiSeason: title.multiSeason,
    /** The season the title-level answer stands for (multi-season only). */
    titleSeason: title.season,
    writable,
    rateable,
    pickerOpen,
    pickerFocus: pickerFor?.focus ?? "score",
    togglePicker,
    openPartPicker,
    closePicker,
    rateRef,
    tagRef,
    heartRef,
    onCommit,
    onHeart,
    siteUrl,
    /** The split season's part state (shared with the Simkl row). */
    seasonPart: sp,
    partPending,
    services: simklItem ? ["AniList", "Simkl"] : ["AniList"],
    /** The matched AniList media id (null until matched). The freshness
     *  ring does NOT take it: it counts from the list read alone. */
    anilistId,
    /** How the shown entry was matched: an exact source, Rust's strict title
     *  match, or the user's Fix match pick. */
    matchVia,
    /** The user's pick, when it is the one applied (null otherwise). */
    matchPick,
    /** Fix match is offered on this row now (the trigger is drawn). */
    fixOffered,
    fixOpen,
    fixRef,
    toggleFix,
    closeFix,
    pickMatch,
    clearMatchPick,
    fixSubject,
    /** The AniList account scope (the Fix match search runs under it). */
    scope: conn.scope,
  };
}

/** What a row shows in its three value cells, compared across reads. */
interface RowValues { status: string; ep: string; score: string }

/** "Values that change light up": when the row's status, EP or SCORE differs
 *  from what it showed for the SAME title (a read landed with news), the
 *  changed value's glyph bounces (bounceGlyph, the favourite heart's spring;
 *  skipped under reduced motion). Never on the first values shown, nor across
 *  a title, season or part change (`key`). `values` null (loading, a row with
 *  no values) keeps the last snapshot, so a re-read through the skeleton still
 *  compares against what was shown before it. */
function useValueBounce(rootRef: RefObject<HTMLDivElement | null>, key: string | null, values: RowValues | null): void {
  const prev = useRef<{ key: string; v: RowValues } | null>(null);
  const status = values?.status ?? null;
  const ep = values?.ep ?? null;
  const score = values?.score ?? null;
  useLayoutEffect(() => {
    if (key == null) { prev.current = null; return; }
    if (status == null || ep == null || score == null) {
      if (prev.current && prev.current.key !== key) prev.current = null;
      return;
    }
    const last = prev.current;
    prev.current = { key, v: { status, ep, score } };
    if (!last || last.key !== key) return;
    const root = rootRef.current;
    if (!root) return;
    if (last.v.status !== status) bounceGlyph(root.querySelector(".aura-al-c-status"));
    if (last.v.ep !== ep) bounceGlyph(root.querySelector(".aura-al-c-ep .aura-al-num"));
    if (last.v.score !== score) {
      bounceGlyph(root.querySelector(".aura-al-c-score > :not(.aura-al-key):not(.sr-only)"));
    }
  }, [rootRef, key, status, ep, score]);
}

/** The AniList brand mark in a fixed 14 px box (the text fallback stays in
 *  the same box height, so a failed logo does not change the dock's height),
 *  in the tier's logo column. */
function AnilistMark() {
  return (
    <span className="aura-al-c-mark">
      <BrandLogo
        domain="anilist.co"
        alt=""
        size={32}
        className="h-[14px] w-[14px] flex-none rounded-[3px]"
        fallback={<span className="aura-al-key">AniList</span>}
      />
    </span>
  );
}

/** The season / part tag, in the tier's tag column. For a split season it is
 *  a quick switch: two parts toggle, more open `onOpenPicker` (else step to
 *  the next part). Otherwise a static qualifier ("S2"), or nothing. */
function SeasonTag({ season, sp, plain, service, onOpenPicker, tagRef, expanded = false }: {
  season: number | null;
  sp: SeasonPart;
  /** The tag with no parts ("S2"), or null. */
  plain: string | null;
  /** "AniList" / "Simkl", for the accessible name. */
  service: string;
  /** Toggles the row's score menu on its part switch (null: no menu here). */
  onOpenPicker: (() => void) | null;
  /** The tag button, where focus returns when the menu it opened closes. */
  tagRef?: RefObject<HTMLButtonElement | null>;
  /** The menu this tag opened is open. */
  expanded?: boolean;
}) {
  const parts = sp.parts;
  if (parts && sp.index != null && season != null) {
    const i = sp.index;
    const n = parts.length;
    const shown = partLabel(parts, i);
    const text = `S${season} · ${shown}`;
    const where = sp.manual ? "picked" : "where you are";
    const two = n === 2;
    const other = two ? 1 - i : (i + 1) % n;
    const menu = !two && onOpenPicker != null;
    // Spoken: the span spelled out ("Episodes 13-24"), and "of N" only for
    // numbered parts (a span is not a place in a known count).
    const offsets = parts.map((p) => p.offset);
    const spokenPart = `${splitPartLabel(offsets, i, true)}${partsNumbered(parts) ? ` of ${n}` : ""}`;
    const label = menu
      ? `Your ${service}: Season ${season}, ${spokenPart} (${where}). Choose a part`
      : `Your ${service}: Season ${season}, ${spokenPart} (${where}). Show ${splitPartLabel(offsets, other, true)}`;
    return (
      <button
        ref={tagRef}
        type="button"
        className="aura-al-seg is-tag aura-al-c-tag"
        aria-label={label}
        title={menu ? `Showing ${shown} (${where}). Choose a part` : `Showing ${shown} (${where}). Click for ${partLabel(parts, other)}`}
        {...(menu ? { "aria-haspopup": "dialog" as const, "aria-expanded": expanded } : {})}
        data-manual={sp.manual || undefined}
        onClick={() => { if (menu) onOpenPicker!(); else sp.pick(other); }}
      >
        <span className="aura-al-tag">{text}</span>
        <SwapGlyph />
      </button>
    );
  }
  if (!plain) return null;
  return (
    <span className="aura-al-seg is-static is-tag aura-al-c-tag">
      <span className="aura-al-tag">{plain}</span>
    </span>
  );
}

/** The statuses an explicit AniList add offers, in menu order (REPEATING is
 *  for a rewatch of something already on a list, never a first add). */
const ANILIST_ADD_STATUSES: AnilistStatus[] = ["PLANNING", "CURRENT", "COMPLETED", "PAUSED", "DROPPED"];
const ANILIST_ADD_OPTIONS: ListAddOption[] = ANILIST_ADD_STATUSES.map((s) => ({
  value: s, label: statusLabel(s), chip: s,
}));

function PlusGlyph() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className="flex-none">
      <path d="M5 1.5v7M1.5 5h7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />
    </svg>
  );
}

/** A pending "focus SCORE once the add lands" mark, for one slot. */
type FocusAfterAdd = { slot: string; until: number };
/** How long a successful add may still move focus to SCORE (a Simkl re-read
 *  draws a skeleton first, then the listed row). */
const FOCUS_AFTER_ADD_MS = 8000;

/** Run on every `rateable` / slot change: once the row can rate after an add
 *  picked in its menu, focus SCORE (else the link segment, else the tag), but
 *  only while focus is still the row's (on `<body>`, a segment of this row or
 *  the closing add menu): a user who moved on is never pulled back. A mark for
 *  another slot, or past its time, is dropped. */
function landFocusAfterAdd(
  mark: { current: FocusAfterAdd | null },
  slot: string,
  rateable: boolean,
  score: HTMLElement | null,
  link: HTMLElement | null,
  tag: HTMLElement | null,
) {
  const m = mark.current;
  if (!m) return;
  if (m.slot !== slot || performance.now() > m.until) { mark.current = null; return; }
  if (!rateable) return;
  mark.current = null;
  const active = document.activeElement;
  const ours = !active || active === document.body
    || !!active.closest("[data-list-add-menu]")
    || [link, tag].some((el) => !!el && el.contains(active));
  if (!ours) return;
  const target = [score, link, tag].find((el) => el?.isConnected && !el.matches(":disabled"));
  target?.focus({ preventScroll: true });
}

/** Run once the row has settled after a Fix match pick or clear: focus its
 *  link segment (else the "Not matched" segment), but only while focus is
 *  still the row's (on `<body>`, the closing menu, or that segment): a user
 *  who moved on is never pulled back. A mark for another slot, or past its
 *  time, is dropped. */
function landFocusAfterPick(
  mark: { current: FocusAfterAdd | null },
  slot: string,
  settled: boolean,
  link: HTMLElement | null,
  trigger: HTMLElement | null,
) {
  const m = mark.current;
  if (!m) return;
  if (m.slot !== slot || performance.now() > m.until) { mark.current = null; return; }
  if (!settled) return;
  mark.current = null;
  const active = document.activeElement;
  const ours = !active || active === document.body
    || !!active.closest("[data-fix-match-menu]")
    || [link, trigger].some((el) => !!el && el.contains(active));
  if (!ours) return;
  const target = [link, trigger].find((el) => el?.isConnected && !el.matches(":disabled"));
  target?.focus({ preventScroll: true });
}

/** The "Add" segment of an unlisted row, in the tier's add column. */
function AddSegment({ service, open, onClick, addRef }: {
  service: string;
  open: boolean;
  onClick: () => void;
  addRef: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <button
      ref={addRef}
      type="button"
      className="aura-al-seg is-add aura-al-c-add"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`Add to your ${service} list`}
      title={`Add it to your ${service} list (then rate it here)`}
      onClick={onClick}
    >
      <PlusGlyph />
      <span>Add</span>
    </button>
  );
}

export default function AnilistHeroDock(props: Props) {
  const d = useAnilistDetailEntry(props);
  const { titleName, closing, season, videos, metaId } = props;
  // The dock is the meta plate's second tier, so once it has drawn for this
  // title it keeps its height: a skeleton that resolves to "off" (AniList
  // could not be read) shows a static note instead of pulling the hero up.
  const shownFor = useRef<string | null>(null);
  if (!d.hidden && !d.unavailable) shownFor.current = metaId;
  const showUnavailable = d.unavailable && shownFor.current === metaId;
  // Every branch that draws a ring keeps the scheduler armed (never the
  // loading skeleton, never a hidden dock).
  useFreshnessConsumer("anilist", showUnavailable || (!d.hidden && !d.loading));
  const dockRef = useRef<HTMLDivElement>(null);
  const shownValues = !d.hidden && !d.loading && !d.unmatched;
  useValueBounce(
    dockRef,
    d.anilistId != null ? `${metaId}|${season ?? "t"}|${d.anilistId}` : null,
    shownValues
      ? {
        status: d.entry?.status ?? "NONE",
        ep: d.entry ? `${d.entry.progress}/${d.episodes ?? ""}` : "",
        score: `${d.scoreRaw}`,
      }
      : null,
  );
  // Keyed: every branch below returns the same root and puts the ring LAST,
  // so a check that changes the branch (Not on list to listed, Unavailable
  // to a row) keeps the one ring node: its focus and open tip survive.
  const ring = <FreshnessRing key="fresh-ring" service="anilist" size="row" className="aura-al-c-ring" />;
  // Fix match: portalled, so it draws nothing in the row. Keyed and placed
  // before the ring in every branch that can follow a pick (loading,
  // unmatched, listed), so a pick that re-resolves the row keeps the one
  // menu through its exit.
  const fixMenu = (
    <FixMatchMenu
      key="fix-match"
      anchorRef={d.fixRef}
      open={d.fixOpen && !closing}
      onClose={d.closeFix}
      scope={d.scope}
      initialQuery={titleName}
      subject={d.fixSubject}
      isMovie={d.isMovie}
      hasPick={d.matchPick != null}
      onPick={d.pickMatch}
      onUseAutomatic={d.clearMatchPick}
    />
  );
  if (showUnavailable) {
    return (
      <div role="group" aria-label="Your AniList: could not be read"
           className="aura-al-dock" data-state="unavailable">
        <span className="aura-al-seg is-static is-link" title="AniList could not be read right now">
          <AnilistMark />
          <span className="aura-al-unset is-static aura-al-c-status">Unavailable</span>
        </span>
        {ring}
      </div>
    );
  }
  if (d.hidden) return null;

  if (d.loading) {
    return (
      <div role="group" aria-label="Your AniList" aria-busy="true"
           className="aura-al-dock" data-state="loading">
        <span className="aura-al-seg is-static is-link">
          <AnilistMark />
          <span className="aura-al-ph aura-al-c-status" style={{ width: 56 }} aria-hidden />
          <span className="aura-al-ph aura-al-c-ep" style={{ width: 40 }} aria-hidden />
        </span>
        {fixMenu}
      </div>
    );
  }

  const sp = d.seasonPart;
  if (d.unmatched) {
    const scope = d.isMovie ? "This title" : sp.parts && sp.index != null ? "This part" : "This season";
    return (
      <div role="group" aria-label={`Your AniList: ${scope.toLowerCase()} is not matched`}
           className="aura-al-dock" data-state="unmatched">
        {d.fixOffered ? (
          // Fix match: the segment opens the AniList search to pick the entry.
          <button
            ref={d.fixRef}
            type="button"
            className="aura-al-seg is-link"
            aria-haspopup="dialog"
            aria-expanded={d.fixOpen}
            aria-label={`${scope} is not matched on AniList. Match it on AniList`}
            title={`${scope} is not matched to an AniList entry. Click to match it`}
            onClick={d.toggleFix}
          >
            <AnilistMark />
            <span className="aura-al-unset aura-al-fm-unset aura-al-c-status">Not matched</span>
          </button>
        ) : (
          <span className="aura-al-seg is-static is-link" title={`${scope} is not matched to an AniList entry`}>
            <AnilistMark />
            <span className="aura-al-unset is-static aura-al-c-status">Not matched</span>
          </span>
        )}
        {/* The tag keeps `tagRef`: a part picked in the score menu that has no
            AniList entry lands here, and the closing menu returns focus to it. */}
        <SeasonTag season={season} sp={sp} plain={null} service="AniList" onOpenPicker={null} tagRef={d.tagRef} />
        {fixMenu}
        {ring}
      </div>
    );
  }

  const { entry, episodes } = d;
  const name = d.entryTitle ?? titleName;
  // The season qualifier: a title-level answer spanning several entries, or
  // a later season of a title with a season list (a split season names its
  // part too, through SeasonTag).
  const hasSeasons = !d.isMovie && videos.some((v) => typeof v.season === "number");
  const plainTag = d.multiSeason
    ? (d.titleSeason != null ? `S${d.titleSeason}` : null)
    : hasSeasons && season != null && season !== 1 ? seasonTagText(season) : null;
  const partText = sp.parts && sp.index != null && season != null ? `S${season} ${partLabel(sp.parts, sp.index)}` : null;
  const showEp = !!entry && entry.progress > 0 && PROGRESS_STATUSES.has(entry.status);
  const status = entry ? statusLabel(entry.status) : "Not on list";
  const spoken = spokenScore(d.scoreRaw, d.scoreFormat);
  const summary = [
    `Your AniList${partText ? ` (${partText})` : plainTag ? ` (${plainTag})` : ""}: ${status}`,
    showEp ? `episode ${entry!.progress}${episodes ? ` of ${episodes}` : ""}` : null,
    spoken ? `score ${spoken}` : "not rated",
    // Spoken only where a FavBadge is drawn (the SCORE segment).
    d.favourite && (d.rateable || d.multiSeason) ? "favourite" : null,
    entry?.private ? "private" : null,
  ].filter(Boolean).join(", ");
  const favouriteNote = d.favouriteBlocked
    ? "AniList does not allow this entry as a favourite"
    : null;
  const seasonTag = (
    <SeasonTag
      season={season}
      sp={sp}
      plain={plainTag}
      service="AniList"
      onOpenPicker={d.rateable ? d.openPartPicker : null}
      tagRef={d.tagRef}
      expanded={d.pickerOpen && d.pickerFocus === "parts"}
    />
  );
  // "By title" (Rust's strict title match) or "Your pick" (the user's Fix
  // match pick): opens the same menu. Never for an exact match (an
  // AIOMetadata id beats a pick, so no chip is drawn then).
  // The first word goes in a very narrow window (glass-anilist.css).
  const matchLabel = d.matchVia === "pick" ? ["Your", "pick"] : d.matchVia === "title" ? ["By", "title"] : null;
  const matchChip = d.fixOffered && matchLabel ? (
    <button
      ref={d.fixRef}
      type="button"
      className={`aura-al-seg is-tag${plainTag ? "" : " aura-al-c-tag"}`}
      data-manual=""
      aria-haspopup="dialog"
      aria-expanded={d.fixOpen}
      aria-label={`${d.matchVia === "pick" ? "Matched by your pick" : "Matched by title"}. Change the AniList match`}
      title={d.matchVia === "pick"
        ? "You picked this AniList entry. Click to change it"
        : "Matched to AniList by its title. Click to change it"}
      onClick={d.toggleFix}
    >
      <span className="aura-al-tag">
        <span className="aura-al-tag-lead">{matchLabel[0]}&nbsp;</span>
        <span className="aura-al-tag-word">{matchLabel[1]}</span>
      </span>
    </button>
  ) : null;

  return (
    <div ref={dockRef} role="group" aria-label={summary}
         className="aura-al-dock"
         data-state={entry ? "listed" : "unlisted"}>
      <button
        ref={d.linkRef}
        type="button"
        className="aura-al-seg is-link"
        onClick={() => { if (d.siteUrl) openExternalUrl(d.siteUrl); }}
        disabled={!d.siteUrl}
        aria-label={`Open ${name} on AniList`}
        title={`${name} (open on AniList)`}
      >
        <AnilistMark />
        <span className="aura-al-status aura-al-c-status" data-status={entry ? entry.status : "NONE"}>{status}</span>
        {(showEp || entry?.private) && (
          <span className="aura-al-c-ep">
            {showEp && (
              <span className="aura-al-stat">
                <span className="aura-al-key">EP</span>
                <span className="aura-al-num">
                  {entry!.progress}
                  {episodes ? <span className="aura-al-of">/{episodes}</span> : null}
                </span>
              </span>
            )}
            {entry?.private && (
              <span className="aura-al-lock" role="img" aria-label="Private on AniList" title="Private on AniList">
                <LockGlyph />
              </span>
            )}
          </span>
        )}
        <ExtGlyph className="aura-al-ext" />
      </button>

      {matchChip && plainTag ? (
        // The season tag and the match chip share the tag column.
        <span className="aura-al-c-tag aura-al-tagpair">
          {seasonTag}
          {matchChip}
        </span>
      ) : matchChip ?? seasonTag}

      {d.canAdd && (
        <AddSegment service="AniList" open={d.addOpen} onClick={d.toggleAdd} addRef={d.addRef} />
      )}
      {/* Mounted outside the `canAdd` gate: a successful add closes it (with
          its exit) rather than unmounting it with the Add button. */}
      <ListAddMenu
        open={d.addOpen}
        anchorRef={d.addRef}
        fallbackFocusRef={d.linkRef}
        service="AniList"
        subject={name}
        options={ANILIST_ADD_OPTIONS}
        onPick={d.addEntry}
        onClose={d.closeAdd}
        closing={closing}
      />
      {fixMenu}

      {d.rateable ? (
        <>
          <i className="aura-al-dock-sep" aria-hidden />
          <button
            ref={d.rateRef}
            type="button"
            className="aura-al-seg is-score aura-al-c-score"
            aria-haspopup="dialog"
            aria-expanded={d.pickerOpen}
            aria-label={`${spoken ? `Your score ${spoken}` : "Not rated"}${d.favourite ? ", in your favourites" : ""}. Change score or favourite`}
            title={d.favourite ? "Score and favourite (in your AniList favourites)" : "Score and favourite"}
            onClick={d.togglePicker}
          >
            <span className="aura-al-key">Score</span>
            {d.scoreRaw > 0 && spoken
              ? <AnilistScoreValue raw={d.scoreRaw} format={d.scoreFormat} />
              : <span className="aura-al-unset">Not rated</span>}
            {d.favourite && <FavBadge />}
          </button>
          <ScorePicker
            open={d.pickerOpen}
            anchorRef={d.rateRef}
            returnFocusRef={d.pickerFocus === "parts" ? d.tagRef : null}
            fallbackFocusRef={d.tagRef}
            format={d.scoreFormat}
            valueRaw={d.scoreRaw}
            onCommit={d.onCommit}
            onClose={d.closePicker}
            services={d.services}
            subject={d.entryTitle}
            closing={closing}
            busy={d.partPending}
            part={pickerPart(sp)}
            focusPart={d.pickerFocus === "parts"}
            favourite={{
              on: d.favourite,
              blocked: d.favouriteBlocked,
              blockedNote: favouriteNote,
              onToggle: d.onHeart,
              buttonRef: d.heartRef,
            }}
          />
        </>
      ) : d.multiSeason ? (
        // Only a title-level answer is multi-season, and that happens only when
        // the page has no season list: there is nothing to pick here, so the
        // score is shown read-only and the link segment is the way to rate.
        <>
          <i className="aura-al-dock-sep" aria-hidden />
          <span
            className="aura-al-seg is-static aura-al-c-score"
            title="Rating needs one season, and this title spans several AniList entries. Rate it on AniList."
          >
            <span className="aura-al-key">Score</span>
            {d.scoreRaw > 0 && spoken
              ? <AnilistScoreValue raw={d.scoreRaw} format={d.scoreFormat} />
              : <span className="aura-al-unset is-static">Several entries</span>}
            {d.favourite && <FavBadge />}
          </span>
        </>
      ) : null}
      {ring}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The Simkl tier
// ---------------------------------------------------------------------------

interface SimklRowProps {
  metaId: string;
  mediaType: string | null | undefined;
  /** The meta detail (null while loading): tells an anime from a show. */
  detail: MetaDetail | null;
  season: number | null;
  videos: VideoEntry[];
  titleName: string;
  closing: boolean;
}

/** The Simkl brand mark in the same fixed 14 px box (and column) as the
 *  AniList mark. */
function SimklMark() {
  return (
    <span className="aura-al-c-mark">
      <BrandLogo
        domain="simkl.com"
        alt=""
        size={32}
        className="h-[14px] w-[14px] flex-none rounded-[3px]"
        fallback={<span className="aura-al-key">Simkl</span>}
      />
    </span>
  );
}

/** Simkl's page for a row: /movies, /tv or /anime plus its Simkl id. */
function simklUrl(row: SimklRow, fallbackKind: SimklItemRef["kind"]): string | null {
  if (!row.simkl || !/^\d+$/.test(row.simkl)) return null;
  const kind = row.itemKind ?? fallbackKind;
  const path = kind === "movie" ? "movies" : kind === "anime" ? "anime" : "tv";
  return `https://simkl.com/${path}/${row.simkl}`;
}

export function SimklHeroRow({ metaId, mediaType, detail, season, videos, titleName, closing }: SimklRowProps) {
  const conn = useScrobbleConnections();
  const isMovie = ((detail?.media_type ?? mediaType) ?? "").toLowerCase() === "movie";
  const hasSeasons = !isMovie && videos.some((v) => typeof v.season === "number");
  // The same wait as the AniList dock: the detail (which tells anime from a
  // show) and, for a series with a season list, the picked season.
  const waiting = detail == null || (hasSeasons && season == null);
  const base = useMemo(
    () => (waiting ? null : simklItemFor(metaId, mediaType, detail)),
    [waiting, metaId, mediaType, detail],
  );
  const isAnime = base?.kind === "anime";
  const prefixRoot = /^(anilist|kitsu|mal|anidb):/i.test(metaId.trim());
  // The season's AniList id: AIOMetadata's (shared by every video), else the
  // user's Fix match pick (useSeasonMatch, the AniList row's own rule).
  // A movie's pick applies too (simklItemFor files an anime movie as kind
  // "movie", so `isAnime` is false for it).
  const seasonMatch = useSeasonMatch(metaId, isMovie, videos, season);
  const seasonAnilistId = isMovie || isAnime ? seasonMatch.seasonAnilistId : null;
  const matchPick = isMovie || isAnime ? seasonMatch.pick : null;
  // The exact id only, as the AniList row: a pick on a season Fribb splits is
  // ignored there, so the cour still follows the episode (same key, one read).
  const autoEpisode = useAutoEpisode(metaId, isMovie || !isAnime, season, videos, seasonMatch.exact);
  const sp = useSeasonPart(metaId, isAnime && !isMovie ? season : null, autoEpisode);
  // With no exact or picked id, the AniList row's strict title match (the
  // shared resolve answer, no extra request where the AniList row shows the
  // same title) names the row ("By title"). Only where the answer can be
  // used: Simkl connected (else no row is drawn) and an anime (a movie only
  // when it is one, DetailView's `isAnimeDetail` rule: simklItemFor files every
  // movie as kind "movie"), so a live-action film never pulls the AniList
  // snapshot or sends a resolve with no AniList surface on screen.
  const isAnimeMovie = isMovie && detail != null && isAnimeMeta(detail);
  const titleMatch = useTitleMatchFor(
    metaId, mediaType, isMovie, season, seasonAnilistId != null, sp.parts != null,
    !waiting && conn.simkl && conn.scope !== "guest" && (isAnime || isAnimeMovie),
  );
  const titleIds = seasonAnilistId == null ? titleMatchSimklIds(titleMatch) : null;
  const titleAid = titleIds?.anilist ?? null;
  const titleMal = titleIds?.mal ?? null;
  // An anime-database root names ONE cour (the meta's own, season 1): any
  // other season, Specials (season 0) included, is named only by an exact
  // season id, else "Not matched" (never the root's row: a score picked on
  // Specials must not overwrite the main series' rating).
  const laterSeason = season != null && season !== 1;
  const localUnmatched = isAnime && prefixRoot && laterSeason && seasonAnilistId == null;
  const ref = useMemo<SimklItemRef | null>(() => {
    if (!base || localUnmatched) return null;
    if (!isAnime && !isMovie) return base;
    if (seasonAnilistId == null) {
      if (titleAid == null) return base;
      return { kind: base.kind, ids: { ...base.ids, anilist: titleAid, ...(titleMal != null ? { mal: titleMal } : {}) } };
    }
    const picked = pickMalIds(matchPick);
    if (prefixRoot && laterSeason) return { kind: base.kind, ids: { anilist: seasonAnilistId, ...picked } };
    return { kind: base.kind, ids: { ...base.ids, anilist: seasonAnilistId, ...picked } };
  }, [base, localUnmatched, isAnime, isMovie, seasonAnilistId, matchPick, prefixRoot, laterSeason, titleAid, titleMal]);
  // An IMDb-rooted anime is narrowed in Rust to the selected season's cour
  // (and a split season's shown part), by the AniList row's exact Fribb rules.
  const scope = useMemo<SimklSeasonScope | null>(
    () => (isAnime && !isMovie && season != null && /^tt\d+/i.test(metaId.trim())
      ? { season, episode: sp.episode, cour: sp.simklCour }
      : null),
    [isAnime, isMovie, season, metaId, sp.episode, sp.simklCour],
  );
  const t = useSimklTitle(ref, waiting, scope);
  const note = sp.note;
  useEffect(() => {
    if (!scope || t.pending) return;
    if (t.state === "ready" || t.state === "unmatched") note(t.parts);
  }, [scope, t.state, t.parts, t.pending, note]);

  const slot = `${metaId}|${season ?? "t"}`;
  const [pickerFor, setPickerFor] = useState<{ slot: string; focus: "score" | "parts" } | null>(null);
  const rateRef = useRef<HTMLButtonElement>(null);
  const tagRef = useRef<HTMLButtonElement>(null);
  const row = t.state === "ready" ? t.row : null;
  const pickerOpen = !!row?.simkl && pickerFor !== null && pickerFor.slot === slot;
  useLayoutEffect(() => {
    if (pickerFor !== null && !pickerOpen) setPickerFor(null);
  }, [pickerFor, pickerOpen]);

  // A non-anime show is ONE Simkl row: its status and score are the show's,
  // and EP shows the SELECTED season's progress from Simkl's per-season
  // counters (one small read per show, cached until Simkl's activities move),
  // asked only while the show is in progress (EP is shown for no other status).
  const perSeason = !isAnime && !isMovie && hasSeasons && season != null && season > 0
    && !!row?.simkl && !!row.status && SIMKL_PROGRESS.has(row.status);
  const counts = useSimklSeasons(perSeason ? row!.simkl : null);

  // One write at a time, only the last pick sent (the AniList dock's rule).
  type Job = { rating: number; row: SimklRow; ref: SimklItemRef; scope: SimklSeasonScope | null };
  const writeRef = useRef<{ busy: boolean; next: Job | null }>({ busy: false, next: null });
  const onCommit = useCallback((raw: number) => {
    if (!row || !ref || t.pending) return;
    const rating = simklFromRaw(raw);
    if (rating === row.rating && !writeRef.current.busy) return;
    const q = writeRef.current;
    const job: Job = { rating, row, ref, scope };
    if (q.busy) { q.next = job; return; }
    q.busy = true;
    void (async () => {
      let cur = job;
      try {
        for (;;) {
          await rateSimklTitle(cur.ref, cur.row, cur.rating, titleName, cur.scope);
          const next = q.next;
          q.next = null;
          if (next === null || (next.row.simkl === cur.row.simkl && next.rating === cur.rating)) break;
          cur = next;
        }
      } finally {
        q.busy = false;
      }
    })();
  }, [row, ref, scope, t.pending, titleName]);

  // "Add to list" (2026-12-06): a title on no Simkl list, matched (not
  // `unresolved`), with a ref to add by. Keyed on the slot like the score
  // menu. addSimklTitle marks every cached row stale, so this row re-reads and
  // shows the new entry (and its SCORE) once Simkl answers.
  const canAdd = !waiting && !!ref && !t.pending && t.state === "unmatched" && !t.unresolved && !localUnmatched;
  const [addFor, setAddFor] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const addOpen = canAdd && addFor === slot;
  useLayoutEffect(() => {
    if (addFor !== null && !addOpen) setAddFor(null);
  }, [addFor, addOpen]);
  const closeAdd = useCallback(() => setAddFor(null), []);
  const addKind = ref?.kind ?? null;
  const addOptions = useMemo<ListAddOption[]>(
    () => (addKind ? simklAddStatuses(addKind).map((s) => ({
      value: s, label: simklStatusLabel(s), chip: simklChipStatus(s),
    })) : []),
    [addKind],
  );
  const linkRef = useRef<HTMLButtonElement>(null);
  // Survives the re-read's skeleton: SCORE takes focus once the listed row
  // draws (landFocusAfterAdd).
  const focusAfterAdd = useRef<FocusAfterAdd | null>(null);
  const addTitle = useCallback(async (status: string): Promise<string | null> => {
    if (!ref) return "This title cannot be added right now.";
    focusAfterAdd.current = { slot, until: performance.now() + FOCUS_AFTER_ADD_MS };
    const res = await addSimklTitle(ref, status as SimklStatus, titleName, scope, metaId);
    if (!("error" in res)) return null;
    focusAfterAdd.current = null;
    switch (res.error) {
      case "quota": return simklQuotaSentence(simklQuotaUntil(getScrobbleConnections().scope));
      case "unmatched": return "Simkl could not find this title.";
      case "signed_out": return "Reconnect Simkl in Settings.";
      default: return "Could not add it to your Simkl list. Try again.";
    }
  }, [ref, titleName, scope, slot, metaId]);
  const rateable = !!row?.simkl;
  useLayoutEffect(() => {
    landFocusAfterAdd(focusAfterAdd, slot, rateable, rateRef.current, linkRef.current, tagRef.current);
  }, [rateable, slot]);

  // EP: the selected season's counts for a show (when Simkl answered), else
  // the row's own counts (an anime cour, or a show whose counters failed).
  let watched = row?.watched ?? null;
  let total = row?.total ?? null;
  let epScope: string | null = null;
  if (row && perSeason && counts.state !== "error") {
    const c = counts.state === "ready" ? counts.seasons?.get(season!) ?? null : null;
    watched = counts.state === "ready" ? c?.watched ?? 0 : null;
    const ownTotal = videos.filter((v) => (v.season ?? 0) === season).length;
    total = c?.total ?? (ownTotal > 0 ? ownTotal : null);
    epScope = `S${season}`;
  }

  const hiddenRow = !conn.simkl || conn.scope === "guest" || t.state === "off" || (!waiting && base == null);
  const loadingRow = t.state === "loading" && !localUnmatched;
  // Every branch that draws a ring keeps the scheduler armed (never the
  // loading skeleton, never a hidden row).
  useFreshnessConsumer("simkl", !hiddenRow && !loadingRow);
  const dockRef = useRef<HTMLDivElement>(null);
  const unmatchedRow = localUnmatched || (!row && t.unresolved);
  // Held while a show's season counts are still coming (EP is a placeholder),
  // and while a held answer stands in for a part not read yet (`pending`: the
  // old part's values must never be filed under the new part's key, or its
  // own row landing would bounce them).
  const shownValues = !hiddenRow && !loadingRow && t.state !== "error" && !unmatchedRow
    && !t.pending && !(perSeason && counts.state === "loading");
  // The ref's ids are in the key (as the AniList dock keys on its
  // anilistId): a Fix match pick, "Use automatic match" or a landing title
  // match moves the row to another Simkl entry, which is never a bounce.
  const refKey = ref ? `${ref.kind}:${JSON.stringify(ref.ids)}` : "-";
  useValueBounce(
    dockRef,
    `${slot}|${sp.index ?? "-"}|${refKey}`,
    shownValues
      ? {
        status: row?.status ?? "NONE",
        ep: row ? `${watched ?? ""}/${total ?? ""}` : "",
        score: row ? `${row.rating}` : "",
      }
      : null,
  );
  // Keyed, and LAST in every branch (see the AniList ring): one node across them.
  const ring = <FreshnessRing key="fresh-ring" service="simkl" size="row" className="aura-al-c-ring" />;

  if (!conn.simkl || conn.scope === "guest" || t.state === "off") return null;
  // No id Simkl can match (a `yt_id:` or other custom-addon id, a `tvdb:`
  // root): Rust never looked it up, so "Not on list" (and its "add it on
  // Simkl" advice) would be wrong. No tier at all.
  if (!waiting && base == null) return null;

  if (loadingRow) {
    return (
      <div role="group" aria-label="Your Simkl" aria-busy="true"
           className="aura-al-dock" data-service="simkl" data-state="loading">
        <span className="aura-al-seg is-static is-link">
          <SimklMark />
          <span className="aura-al-ph aura-al-c-status" style={{ width: 56 }} aria-hidden />
          <span className="aura-al-ph aura-al-c-ep" style={{ width: 40 }} aria-hidden />
        </span>
      </div>
    );
  }
  if (t.state === "error") {
    return (
      <div role="group" aria-label="Your Simkl: could not be read"
           className="aura-al-dock" data-service="simkl" data-state="unavailable">
        <span className="aura-al-seg is-static is-link" title="Simkl could not be read right now">
          <SimklMark />
          <span className="aura-al-unset is-static aura-al-c-status">Unavailable</span>
        </span>
        {ring}
      </div>
    );
  }
  const plainTag = isAnime && laterSeason ? seasonTagText(season!) : null;
  // Links (2026-12-06): a listed row's own page, else the page (or Simkl's
  // redirect) Rust named for an unlisted title, else a Simkl search by name.
  const linkKind = ref?.kind ?? base?.kind ?? null;
  const searchUrl = simklSearchUrl(titleName, linkKind);
  const unlistedUrl = simklLinkFor(t, titleName, linkKind);
  if (unmatchedRow) {
    // Several Simkl entries could be this season and none is exactly it.
    const scopeName = sp.parts && sp.index != null ? "This part" : "This season";
    return (
      <div role="group" aria-label={`Your Simkl: ${scopeName.toLowerCase()} is not matched`}
           className="aura-al-dock" data-service="simkl" data-state="unmatched">
        <button
          type="button"
          className="aura-al-seg is-link"
          onClick={() => { if (searchUrl) openExternalUrl(searchUrl); }}
          disabled={!searchUrl}
          aria-label={`${scopeName} is not matched to a Simkl entry. Search for ${titleName} on Simkl`}
          title={`${scopeName} is not matched to a Simkl entry (search on Simkl)`}
        >
          <SimklMark />
          <span className="aura-al-unset is-static aura-al-c-status">Not matched</span>
          <ExtGlyph className="aura-al-ext" />
        </button>
        <SeasonTag season={season} sp={sp} plain={plainTag} service="Simkl" onOpenPicker={null} tagRef={tagRef} />
        {ring}
      </div>
    );
  }
  if (!row) {
    // No row on any of the user's Simkl lists shares an id with the title (or
    // with the selected season's cour).
    return (
      <div ref={dockRef} role="group" aria-label="Your Simkl: not on your lists"
           className="aura-al-dock" data-service="simkl" data-state="unlisted">
        <button
          ref={linkRef}
          type="button"
          className="aura-al-seg is-link"
          onClick={() => { if (unlistedUrl) openExternalUrl(unlistedUrl); }}
          disabled={!unlistedUrl}
          aria-label={`Not on your Simkl lists. Open ${titleName} on Simkl`}
          title={canAdd
            ? `Not on your Simkl lists (open on Simkl). Add it to rate it here.`
            : `Not on your Simkl lists (open on Simkl)`}
        >
          <SimklMark />
          <span className="aura-al-status aura-al-c-status" data-status="NONE">Not on list</span>
          <ExtGlyph className="aura-al-ext" />
        </button>
        <SeasonTag season={season} sp={sp} plain={plainTag} service="Simkl" onOpenPicker={null} tagRef={tagRef} />
        {canAdd && (
          <AddSegment service="Simkl" open={addOpen}
                      onClick={() => setAddFor((o) => (o === slot ? null : slot))} addRef={addRef} />
        )}
        {/* Outside the `canAdd` gate, so a close plays its exit. */}
        <ListAddMenu
          open={addOpen}
          anchorRef={addRef}
          fallbackFocusRef={linkRef}
          service="Simkl"
          subject={titleName}
          options={addOptions}
          onPick={addTitle}
          onClose={closeAdd}
          closing={closing}
        />
        {ring}
      </div>
    );
  }

  const url = row.url ?? simklUrl(row, ref?.kind ?? "show") ?? simklLinkFor(t, titleName, linkKind);
  const status = simklStatusLabel(row.status);
  const seasonTag = epScope && videos.some((v) => (v.season ?? 0) > 0 && v.season !== season) ? epScope : plainTag;
  const showEp = !!row.status && SIMKL_PROGRESS.has(row.status) && (watched ?? 0) > 0;
  // The season counts are still coming: hold the EP column (the loading row's
  // placeholder) so the row and the shared tier grid do not widen when they land.
  const epPending = perSeason && counts.state === "loading";
  const spoken = row.rating > 0 ? `${row.rating} out of 10` : "";
  const partText = sp.parts && sp.index != null && season != null ? `S${season} ${partLabel(sp.parts, sp.index)}` : null;
  const summary = [
    `Your Simkl${partText ? ` (${partText})` : seasonTag ? ` (${seasonTag})` : ""}: ${status}`,
    showEp ? `episode ${watched}${total ? ` of ${total}` : ""}${epScope ? ` in season ${season}` : ""}` : null,
    spoken ? `score ${spoken}` : "not rated",
  ].filter(Boolean).join(", ");
  const name = isAnime && partText ? `${titleName} (${partText})` : titleName;

  return (
    <div ref={dockRef} role="group" aria-label={summary} className="aura-al-dock" data-service="simkl" data-state="listed">
      <button
        ref={linkRef}
        type="button"
        className="aura-al-seg is-link"
        onClick={() => { if (url) openExternalUrl(url); }}
        disabled={!url}
        aria-label={`Open ${name} on Simkl`}
        title={`${name} (open on Simkl)`}
      >
        <SimklMark />
        <span className="aura-al-status aura-al-c-status" data-status={simklChipStatus(row.status)}>{status}</span>
        {epPending && <span className="aura-al-ph aura-al-c-ep" style={{ width: 40 }} aria-hidden />}
        {showEp && (
          <span className="aura-al-c-ep">
            <span className="aura-al-stat">
              <span className="aura-al-key">EP</span>
              <span className="aura-al-num">
                {watched}
                {total ? <span className="aura-al-of">/{total}</span> : null}
              </span>
            </span>
          </span>
        )}
        <ExtGlyph className="aura-al-ext" />
      </button>
      <SeasonTag
        season={season}
        sp={sp}
        plain={seasonTag}
        service="Simkl"
        onOpenPicker={row.simkl
          ? () => setPickerFor((o) => (o !== null && o.slot === slot && o.focus === "parts" ? null : { slot, focus: "parts" }))
          : null}
        tagRef={tagRef}
        expanded={pickerOpen && pickerFor?.focus === "parts"}
      />
      {row.simkl ? (
        <>
          <i className="aura-al-dock-sep" aria-hidden />
          <button
            ref={rateRef}
            type="button"
            className="aura-al-seg is-score aura-al-c-score"
            aria-haspopup="dialog"
            aria-expanded={pickerOpen}
            aria-label={spoken ? `Your Simkl score ${spoken}. Change score` : "Not rated. Rate on Simkl"}
            onClick={() => setPickerFor((o) => (o !== null && o.slot === slot ? null : { slot, focus: "score" }))}
          >
            <span className="aura-al-key">Score</span>
            {row.rating > 0 ? (
              <>
                <span aria-hidden className="aura-al-num">
                  {row.rating}
                  <span className="aura-al-of">/10</span>
                </span>
                <span className="sr-only">{spoken}</span>
              </>
            ) : <span className="aura-al-unset">Not rated</span>}
          </button>
          <ScorePicker
            open={pickerOpen}
            anchorRef={rateRef}
            returnFocusRef={pickerFor?.focus === "parts" ? tagRef : null}
            fallbackFocusRef={tagRef}
            format={null}
            valueRaw={rawFromSimkl(row.rating)}
            onCommit={onCommit}
            onClose={() => setPickerFor(null)}
            services={["Simkl"]}
            subject={name}
            closing={closing}
            busy={!!t.pending}
            part={isAnime ? pickerPart(sp) : null}
            focusPart={pickerFor?.focus === "parts"}
          />
        </>
      ) : null}
      {ring}
    </div>
  );
}
