// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// mangaChapters: the frontend face of the Rust `manga_chapters` module.
//
// Which manga chapters (or light-novel volumes) an anime adapts, at four
// grains:
//   * series:  "The anime reaches chapter 1,150 · continue from 1,151"
//              (MangaUpdates, via the detail page); for a novel-sourced
//              anime "Reaches volume 4" from the NOVEL record instead,
//   * season:  "Season 2 adapts chapters 53-86 (vol. 12-19)" for the season
//              picked in the episode list, ONLY when Rust's join could tie
//              Aura's season to MangaUpdates' season (see sourceLines.ts,
//              which documents the renderer contract: `sourceFacts` below),
//   * arc:     "Ch. 1,058-1,125" on an arc tile (the arc's Fandom infobox, or
//              derived from per-episode data when that covers the arc),
//   * episode: "Ch. 402-404" in an episode row's hover text and the player
//              (per-episode Fandom pages, joined to Aura's episodes by AIR
//              DATE in Rust, never by number: see manga_chapters.rs); for a
//              light-novel adaptation whose wiki lists it per episode
//              (Re:Zero, Mushoku Tensei, ...) "Vol. 1 ch. 1-4" the same way.
//
// Everything is lazy and degrades to nothing. A show with no match, no wiki,
// or no per-episode field simply shows no chapter text anywhere; a guess is
// never shown in place of an answer.
//
// State is per series id, in memory, bounded (the Rust side holds the disk
// cache), and shared through a tiny external store so the player overlay can
// read what the detail page or the episode drawer already fetched without
// fetching anything itself.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useSyncExternalStore } from "react";

import { isAnimeMeta } from "./aiometadata";
import {
  formatChapter, mangaSeriesLine, seasonLineFor, seriesLineFor, seriesTooltip, sourceLabel,
  type MangaSeries, type SourceKind,
} from "./sourceLines";
import { NEWER_EPISODES_ARC_ID, type ArcResult, type StoryArc } from "./storyArcs";
import type { MetaDetail, VideoEntry } from "./types";

export * from "./sourceLines";

export interface ChapterRange {
  start: number;
  end: number;
}

/** A point in a light-novel volume (Rust `NovelMark`): a numbered chapter or
 *  a named part ("prologue", "epilogue", "extra chapter", ...). */
export type NovelMark = { chapter: number } | { part: string };

/** A chapter, a named part, or a run of them ("prologue" to "chapter 1"). */
export interface NovelItem {
  from: NovelMark;
  to?: NovelMark | null;
}

/** One light-novel volume an episode adapts. `items` empty: the wiki names
 *  the volume only. */
export interface NovelVolume {
  volume: number;
  items: NovelItem[];
}

export interface SeriesState {
  /** The MANGA. undefined = not asked yet; null = asked, nothing to show
   *  (also null for a novel-sourced anime: a manga adaptation's chapters are
   *  not what it adapts). */
  series?: MangaSeries | null;
  /** The NOVEL, asked in the same call as `series`: for a novel-sourced
   *  anime, or alongside the manga when one was matched cleanly (Slime). */
  novel?: MangaSeries | null;
  /** Aura video id -> chapters. An empty list is the wiki saying "adapts
   *  nothing" (an anime original). `null` = this show's wiki has no
   *  per-episode field. */
  episodes?: Record<string, number[]> | null;
  /** Arc NAME -> the range its wiki page's infobox gives. */
  arcRanges?: Record<string, ChapterRange>;
  /** Aura video id -> the light-novel volumes it adapts, for a show whose
   *  wiki lists them per episode. An empty list: an anime original. `null`:
   *  this show's wiki has no per-episode novel field. Fetched with
   *  `episodes`, in the same call. */
  novelEpisodes?: Record<string, NovelVolume[]> | null;
}

// ---------------------------------------------------------------------------
// Store: bounded, immutable snapshots.
// ---------------------------------------------------------------------------

/** A handful of series is all a session looks at; the Rust side keeps the
 *  real cache on disk. */
const MAX_SERIES = 24;
const store = new Map<string, SeriesState>();
const listeners = new Set<() => void>();
const EMPTY: SeriesState = Object.freeze({});

function update(seriesId: string, patch: Partial<SeriesState>): void {
  const prev = store.get(seriesId) ?? EMPTY;
  store.delete(seriesId);
  store.set(seriesId, { ...prev, ...patch });
  while (store.size > MAX_SERIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  listeners.forEach((l) => l());
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** The chapter state for a series, re-rendering when it changes. */
export function useMangaState(seriesId: string | null | undefined): SeriesState {
  return useSyncExternalStore(
    subscribe,
    () => (seriesId ? store.get(seriesId) ?? EMPTY : EMPTY),
  );
}

/** Requests in flight, so the detail page and the episode drawer asking at
 *  once cost one IPC round trip. An entry lives until its request settles. */
const inFlight = new Map<string, Promise<void>>();

function once(key: string, run: () => Promise<void>): void {
  if (inFlight.has(key)) return;
  const p = run().catch((e) => console.warn("[manga]", key, e)).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
}

/** Whether a title gets any manga-chapter lookup at all: an anime series
 *  with an episode list. */
export function mangaEligible(detail: MetaDetail | null | undefined): detail is MetaDetail {
  return eligible(detail);
}

function eligible(detail: MetaDetail | null | undefined): detail is MetaDetail {
  return !!detail
    && detail.videos.length > 1
    && isAnimeMeta({
      media_type: detail.media_type,
      id: detail.id,
      genres: detail.genres,
      original_language: detail.original_language,
      production_countries: detail.production_countries,
    });
}

function imdbRootOf(seriesId: string): string | null {
  const head = seriesId.split(":")[0] ?? "";
  return head.startsWith("tt") ? head : null;
}

// ---------------------------------------------------------------------------
// Hooks (the only things that fetch)
// ---------------------------------------------------------------------------

/** The detail page's "continue in the manga" data. `ready` holds the call
 *  until the MAL id resolution has settled, because MAL's "Adaptation"
 *  relation is the safest way to name the source manga. */
export function useMangaSeries(
  detail: MetaDetail | null | undefined,
  seriesId: string,
  malId: number | null,
  ready: boolean,
): MangaSeries | null {
  const state = useMangaState(seriesId);
  const ok = eligible(detail) && ready;
  useEffect(() => {
    if (!ok || !detail || state.series !== undefined) return;
    const year = (() => {
      const y = parseInt((detail.release_info ?? detail.released ?? "").slice(0, 4), 10);
      return Number.isFinite(y) && y > 1900 ? y : null;
    })();
    // Aura's seasons and their episode counts, for Rust's per-season join
    // (season 0, specials, never joins).
    // `recent`: the season's first episode aired in the last ~200 days (or
    // has no date yet while other seasons do), so Rust can tell a new airing season from an addon
    // that splits an old one.
    const counts = new Map<number, number>();
    const firstAired = new Map<number, number>();
    for (const v of detail.videos) {
      if (typeof v.season !== "number" || v.season <= 0) continue;
      counts.set(v.season, (counts.get(v.season) ?? 0) + 1);
      const t = v.released ? Date.parse(v.released) : NaN;
      if (Number.isFinite(t)) firstAired.set(v.season, Math.min(firstAired.get(v.season) ?? t, t));
    }
    // An undated season counts as recent only when other seasons carry dates
    // (an announced season ahead of its dates): a list with no dates at all
    // reads as not recent, so Rust refuses an addon that splits an old season.
    const recentSince = Date.now() - 200 * 86_400_000;
    const anyDated = firstAired.size > 0;
    const seasons = [...counts].sort((a, b) => a[0] - b[0]).map(([season, episodes]) => {
      const first = firstAired.get(season);
      return { season, episodes, recent: first === undefined ? anyDated : first >= recentSince };
    });
    once(`series:${seriesId}`, async () => {
      const reply = await invoke<{ result: "series"; series: MangaSeries | null; novel: MangaSeries | null }>(
        "manga_chapters",
        {
          action: {
            op: "series", titles: [detail.name], year, mal_id: malId,
            imdb_id: imdbRootOf(seriesId), seasons,
          },
        },
      );
      update(seriesId, { series: reply.series ?? null, novel: reply.novel ?? null });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ok, seriesId, malId, state.series === undefined]);
  return state.series ?? null;
}

/** Per-episode chapters. Call only where an episode list is on screen. */
export function useEpisodeChapters(
  detail: MetaDetail | null | undefined,
  seriesId: string,
): Record<string, number[]> | null {
  const state = useMangaState(seriesId);
  const ok = eligible(detail);
  const count = detail?.videos.length ?? 0;
  useEffect(() => {
    if (!ok || !detail || state.episodes !== undefined) return;
    once(`episodes:${seriesId}:${count}`, async () => {
      const videos = detail.videos.map((v: VideoEntry) => ({
        id: v.id, released: v.released, title: v.title, season: v.season,
      }));
      const reply = await invoke<{
        result: "episodes";
        supported: boolean;
        chapters: Record<string, number[]>;
        novel_supported?: boolean;
        novel?: Record<string, NovelVolume[]>;
      }>(
        "manga_chapters",
        { action: { op: "episodes", tmdb_id: detail.tmdb_id ?? null, imdb_id: imdbRootOf(seriesId), videos } },
      );
      update(seriesId, {
        episodes: reply.supported ? reply.chapters : null,
        novelEpisodes: reply.novel_supported ? reply.novel ?? {} : null,
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ok, seriesId, count, state.episodes === undefined]);
  return state.episodes ?? null;
}

/** Infobox ranges for the arcs of the grouping on screen. */
export function useArcChapterRanges(
  detail: MetaDetail | null | undefined,
  seriesId: string,
  arcs: ArcResult | null,
): Record<string, ChapterRange> {
  const state = useMangaState(seriesId);
  const ok = eligible(detail) && !!arcs && arcs.arcs.length > 0;
  const names = (arcs?.arcs ?? []).filter((a) => a.id !== NEWER_EPISODES_ARC_ID).map((a) => a.name);
  const missing = names.filter((n) => !(state.arcRanges && n in state.arcRanges));
  const asked = arcsAsked.get(seriesId);
  const want = missing.filter((n) => !asked?.has(n));
  const key = want.join("\u0000");
  useEffect(() => {
    if (!ok || !detail || want.length === 0) return;
    const set = arcsAsked.get(seriesId) ?? new Set<string>();
    want.forEach((n) => set.add(n));
    arcsAsked.set(seriesId, set);
    if (arcsAsked.size > MAX_SERIES) {
      const oldest = arcsAsked.keys().next().value;
      if (oldest !== undefined) arcsAsked.delete(oldest);
    }
    once(`arcs:${seriesId}:${key}`, async () => {
      let reply: { result: "arcs"; ranges: Record<string, ChapterRange> };
      try {
        reply = await invoke("manga_chapters", {
          action: { op: "arcs", tmdb_id: detail.tmdb_id ?? null, imdb_id: imdbRootOf(seriesId), arc_names: names },
        });
      } catch (e) {
        // A failure to ASK is not an answer: let a later render ask again.
        want.forEach((n) => set.delete(n));
        throw e;
      }
      const merged = { ...(store.get(seriesId)?.arcRanges ?? {}), ...reply.ranges };
      update(seriesId, { arcRanges: merged });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ok, seriesId, key]);
  return state.arcRanges ?? {};
}

/** Arc names already requested per series, answered or not, so a name the
 *  wiki has no range for is not asked again on every render. Bounded with
 *  the store. */
const arcsAsked = new Map<string, Set<string>>();

// ---------------------------------------------------------------------------
// Formatting. ASCII hyphens only.
// ---------------------------------------------------------------------------

export function formatRange(r: ChapterRange): string {
  return r.start === r.end ? formatChapter(r.start) : `${formatChapter(r.start)}-${formatChapter(r.end)}`;
}

/** Sorted chapters grouped into runs, allowing a small gap (an adaptation
 *  that skips a chapter is still one run). */
function runs(chapters: number[], gap: number): number[][] {
  const sorted = [...new Set(chapters)].sort((a, b) => a - b);
  const out: number[][] = [];
  for (const c of sorted) {
    const last = out[out.length - 1];
    if (last && c - last[last.length - 1] <= gap) last.push(c);
    else out.push([c]);
  }
  return out;
}

/** "635, 654, 659-661, 674": every chapter, consecutive ones collapsed. */
function compressedList(chapters: number[]): string {
  return runs(chapters, 1)
    .map((r) => (r.length === 1 ? formatChapter(r[0]) : `${formatChapter(r[0])}-${formatChapter(r[r.length - 1])}`))
    .join(", ");
}

/** The chapters an episode is mainly about: the one run clearly larger than
 *  the others. Bleach 406 lists 635 and 654 (flashbacks) and 674 (a
 *  flash-forward) around 659-661. Null when no run is strictly largest. */
function coreRange(chapters: number[]): ChapterRange | null {
  const rs = runs(chapters, 3);
  if (rs.length === 0) return null;
  const sorted = [...rs].sort((a, b) => b.length - a.length);
  if (sorted.length > 1 && sorted[0].length === sorted[1].length) return null;
  const core = sorted[0];
  return { start: core[0], end: core[core.length - 1] };
}

/** Short label for the player and similar tight spots: "Ch. 590",
 *  "Ch. 402-404", "Anime original". Null when there is nothing to say. */
export function episodeChapterLabel(chapters: number[] | undefined | null): string | null {
  if (!chapters) return null;
  if (chapters.length === 0) return "Anime original";
  const core = coreRange(chapters);
  return core ? `Ch. ${formatRange(core)}` : `Ch. ${compressedList(chapters)}`;
}

/** Sentence for an episode row's hover text. */
export function episodeChapterHint(chapters: number[] | undefined | null): string | null {
  if (!chapters) return null;
  if (chapters.length === 0) return "Anime original: this episode does not adapt the manga.";
  const core = coreRange(chapters);
  if (!core) return `Adapts manga chapters ${compressedList(chapters)}.`;
  const one = core.start === core.end;
  const main = `Adapts manga chapter${one ? "" : "s"} ${formatRange(core)}.`;
  const extra = chapters.filter((c) => c < core.start || c > core.end);
  return extra.length > 0 ? `${main} Also draws on ${compressedList(extra)}.` : main;
}

// ---------------------------------------------------------------------------
// Light-novel volumes per episode. ASCII hyphens only.
// ---------------------------------------------------------------------------

function isChapter(m: NovelMark | null | undefined): m is { chapter: number } {
  return !!m && typeof (m as { chapter?: unknown }).chapter === "number";
}

function markText(m: NovelMark, short: boolean): string {
  if (isChapter(m)) return `${short ? "ch." : "chapter"} ${formatChapter(m.chapter)}`;
  return m.part;
}

/** A volume's items as phrases: runs of plain chapters gathered into one
 *  ("chapters 1, 6-7"), named parts by name, a mixed run as "prologue to
 *  chapter 1". */
function novelPhrases(items: NovelItem[], short: boolean): string[] {
  const out: string[] = [];
  let nums: string[] = [];
  let many = false;
  const flush = () => {
    if (nums.length === 0) return;
    const word = short ? "ch." : many || nums.length > 1 ? "chapters" : "chapter";
    out.push(`${word} ${nums.join(", ")}`);
    nums = [];
    many = false;
  };
  for (const it of items) {
    const to = it.to ?? null;
    if (isChapter(it.from) && (to == null || isChapter(to))) {
      if (to && to.chapter !== it.from.chapter) {
        nums.push(`${formatChapter(it.from.chapter)}-${formatChapter(to.chapter)}`);
        many = true;
      } else {
        nums.push(formatChapter(it.from.chapter));
      }
      continue;
    }
    flush();
    out.push(to ? `${markText(it.from, short)} to ${markText(to, short)}` : markText(it.from, short));
  }
  flush();
  return out;
}

function joinAnd(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** Sentence for an episode row's hover text: "Adapts light novel volume 1
 *  (chapters 1-4).", "Adapts light novel volume 2 (chapter 7) and volume 3
 *  (prologue).". Null when nothing is known. */
export function episodeNovelHint(volumes: NovelVolume[] | undefined | null): string | null {
  if (!volumes) return null;
  if (volumes.length === 0) return "Anime original: this episode does not adapt the light novel.";
  const parts = volumes.map((v) => {
    const p = novelPhrases(v.items, false);
    return p.length > 0 ? `volume ${v.volume} (${p.join(", ")})` : `volume ${v.volume}`;
  });
  return `Adapts light novel ${joinAnd(parts)}.`;
}

/** Short label for the player: "Vol. 1 ch. 1-4", "Vol. 1 prologue, ch. 1",
 *  "Vol. 7-8" (several volumes give their numbers only). */
export function episodeNovelLabel(volumes: NovelVolume[] | undefined | null): string | null {
  if (!volumes) return null;
  if (volumes.length === 0) return "Anime original";
  if (volumes.length === 1) {
    const p = novelPhrases(volumes[0].items, true);
    return `Vol. ${volumes[0].volume}${p.length > 0 ? ` ${p.join(", ")}` : ""}`;
  }
  const nums = [...new Set(volumes.map((v) => v.volume))].sort((a, b) => a - b);
  const contiguous = nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);
  return contiguous ? `Vol. ${nums[0]}-${nums[nums.length - 1]}` : `Vol. ${nums.join(", ")}`;
}

/** An episode row's source hover: the light novel when the wiki lists it per
 *  episode, else the manga chapters. `filler`: the episode is flagged filler
 *  (an "anime original" only when the show has source data to say so).
 *  Null when nothing is known; DetailView adds the arc range after this. */
export function episodeSourceHint(state: SeriesState, id: string, filler: boolean): string | null {
  const novel = episodeNovelHint(state.novelEpisodes?.[id]);
  if (novel) return novel;
  if (state.novelEpisodes && filler) return "Anime original: filler, not adapted from the light novel.";
  if (!hasMangaData(state)) return null;
  return episodeChapterHint(state.episodes?.[id])
    ?? (filler ? "Anime original: filler, not adapted from the manga." : null);
}

/** Range derived from per-episode data over a set of episodes (an arc or a
 *  season), or null when the data does not cover them well enough to say.
 *  At least 80% of the episodes must have an answer from the wiki (an
 *  anime-original answer counts), and the range is the dominant run of the
 *  chapters they name, so a stray flashback cannot stretch it. */
export function derivedRange(
  ids: string[],
  episodes: Record<string, number[]> | null | undefined,
): ChapterRange | null {
  if (!episodes || ids.length === 0) return null;
  let answered = 0;
  const all: number[] = [];
  for (const id of ids) {
    const ch = episodes[id];
    if (!ch) continue;
    answered += 1;
    all.push(...ch);
  }
  if (answered < Math.ceil(ids.length * 0.8) || all.length === 0) return null;
  return coreRange(all);
}

/** The chapter range to show for an arc. Per-episode data wins when it
 *  covers the arc (it describes what the ANIME adapted); otherwise the arc
 *  page's infobox, which describes the MANGA arc, so it is cut at how far the
 *  anime has got when MangaUpdates says so, and is not shown for the last arc
 *  when nothing says how far that is. */
export function arcChapterRange(
  arc: StoryArc,
  state: SeriesState,
  isLastArc: boolean,
): ChapterRange | null {
  if (arc.id === NEWER_EPISODES_ARC_ID) return null;
  const derived = derivedRange(arc.episode_ids, state.episodes);
  if (derived) return derived;
  const r = state.arcRanges?.[arc.name];
  if (!r) return null;
  const reach = state.series?.reach ?? null;
  if (reach == null) return isLastArc ? null : r;
  if (r.start > reach) return null;
  return r.end > reach ? { start: r.start, end: reach } : r;
}

/** Is this the final arc TMDB lists (ignoring Aura's trailing
 *  newer-episodes group)? That arc may still be airing. */
export function isLastRealArc(result: ArcResult, arc: StoryArc): boolean {
  const real = result.arcs.filter((a) => a.id !== NEWER_EPISODES_ARC_ID);
  const maxOrder = Math.max(...real.map((a) => a.order));
  return arc.order === maxOrder;
}

/** True when the show has ANY chapter data, which is what licenses calling a
 *  filler episode an "anime original" (a show adapted from a light novel has
 *  filler too, and no chapters). */
export function hasMangaData(state: SeriesState): boolean {
  return !!state.series || !!state.episodes || Object.keys(state.arcRanges ?? {}).length > 0;
}

/** The detail page's manga line, or null (see `mangaSeriesLine`). */
export function seriesChapterLine(s: MangaSeries | null): string | null {
  return mangaSeriesLine(s);
}

/** The detail line's FALLBACK, from the fan wiki's per-episode chapters,
 *  for when MangaUpdates has no usable figure (Bleach: its last part is
 *  recorded as started with no end). The reach is the highest chapter any
 *  already-aired episode adapts; "continue from" follows it, and MangaUpdates'
 *  latest chapter is added when it has one past that reach. Null when the
 *  wiki has no per-episode data or no aired episode adapts anything. */
export function wikiChapterLine(
  episodes: Record<string, number[]> | null | undefined,
  videos: VideoEntry[],
  s: MangaSeries | null,
): string | null {
  if (!episodes) return null;
  const now = Date.now();
  let reach = 0;
  for (const v of videos) {
    if ((v.season ?? 0) <= 0) continue;
    const t = v.released ? Date.parse(v.released) : NaN;
    if (!Number.isFinite(t) || t > now) continue;
    for (const c of episodes[v.id] ?? []) if (c > reach) reach = c;
  }
  if (reach <= 0) return null;
  const latest = s?.latest != null && s.latest > reach ? s.latest : null;
  return `Reaches chapter ${formatChapter(reach)} · continue from ${formatChapter(reach + 1)}`
    + (latest != null ? ` (latest: ${formatChapter(latest)})` : "");
}

/** The Details list's "Manga" row. Always an answer once asked, so the row
 *  can say "Not available" rather than silently vanish: MangaUpdates first,
 *  then the fan wiki's per-episode chapters, then "Checking" while either
 *  source is still out, then "Not available" with the reason on hover. */
export interface MangaFact {
  value: string;
  /** Hover text: where the figure came from, or why there is none. */
  title: string;
  /** A real figure, as opposed to Checking / Not available. */
  available: boolean;
}

export function mangaFact(state: SeriesState, videos: VideoEntry[]): MangaFact {
  const s = state.series ?? null;
  const fromMu = seriesChapterLine(s);
  const muTitle = s ? seriesTooltip(s) : "";
  // A closed MangaUpdates reach wins. With a part still open (Bleach's last
  // part, Slime's airing season) the fan wiki's per-episode reach is more
  // current when the show has one, so it goes first.
  if (fromMu && s && s.reach != null) return { value: fromMu, title: muTitle, available: true };
  const fromWiki = wikiChapterLine(state.episodes, videos, s);
  if (fromWiki) {
    return {
      value: fromWiki,
      title: "From the fan wiki's episode pages: the furthest chapter any aired episode adapts.",
      available: true,
    };
  }
  if (fromMu && s) return { value: fromMu, title: muTitle, available: true };
  if (state.series === undefined || state.episodes === undefined) {
    return { value: "Checking…", title: "Looking up the manga chapters this anime adapts.", available: false };
  }
  return {
    value: "Not available",
    title: s
      ? `MangaUpdates (${s.title}) does not record how far the anime has adapted, and no fan wiki Aura reads lists its chapters per episode.`
      : "No chapter data was found: MangaUpdates has no matching manga for this anime, and no fan wiki Aura reads lists its chapters per episode.",
    available: false,
  };
}

/** One row of the detail page's source facts (see the contract at the top
 *  of sourceLines.ts). */
export interface SourceFact extends MangaFact {
  kind: SourceKind;
  /** "Manga", "Light novel", "Web novel" or "Novel". */
  label: string;
  /** The series-level line when `value` is a season line, else null. */
  detail: string | null;
  url: string | null;
  /** What `value` describes: the selected season, the whole anime, or
   *  nothing (Checking / Not available). */
  scope: "season" | "series" | "none";
}

/** The fan wiki's season range, for a show whose wiki lists chapters per
 *  episode (joined by air date in Rust) when MangaUpdates has no season line.
 *  Same 80% coverage rule as an arc tile. */
function wikiSeasonLine(state: SeriesState, videos: VideoEntry[], season: number): string | null {
  const ids = videos.filter((v) => v.season === season).map((v) => v.id);
  const r = derivedRange(ids, state.episodes);
  if (!r) return null;
  return r.start === r.end
    ? `Season ${season} adapts chapter ${formatChapter(r.start)}`
    : `Season ${season} adapts chapters ${formatRange(r)}`;
}

/** The detail page's source rows for the season picked in the episode list
 *  (`season` null or 0: series lines only). Manga row first, then the novel
 *  row when a novel was found. See sourceLines.ts for the contract. */
export function sourceFacts(state: SeriesState, videos: VideoEntry[], season: number | null | undefined): SourceFact[] {
  const out: SourceFact[] = [];
  const manga = state.series ?? null;
  const novel = state.novel ?? null;
  const multiSeason = new Set(videos.map((v) => v.season).filter((x) => typeof x === "number" && x > 0)).size > 1;

  // Manga row: omitted only when the anime is novel-sourced and the novel
  // was found (manga null, novel present). Rust sets a novel's
  // `source_label` only for a novel-sourced anime: a manga-sourced anime
  // whose manga search came back empty can still match a novel alongside,
  // and it keeps its Manga row (fan wiki, Checking or Not available).
  const novelSourced = state.series === null && novel != null && (novel.source_label ?? "").trim() !== "";
  if (!novelSourced) {
    const base = mangaFact(state, videos);
    const mu = seasonLineFor(manga, season);
    const wiki = !mu && multiSeason && season != null && season > 0 ? wikiSeasonLine(state, videos, season) : null;
    if (mu) {
      out.push({
        kind: "manga", label: "Manga", value: mu.text, detail: base.available ? base.value : null,
        title: mu.tooltip, url: manga?.url ?? null, scope: "season", available: true,
      });
    } else if (wiki) {
      out.push({
        kind: "manga", label: "Manga", value: wiki, detail: base.available ? base.value : null,
        title: "From the fan wiki's episode pages, joined to this season's episodes by air date: the chapters most of them adapt.",
        url: manga?.url ?? null, scope: "season", available: true,
      });
    } else {
      out.push({
        ...base, kind: "manga", label: "Manga", detail: null, url: manga?.url ?? null,
        scope: base.available ? "series" : "none",
      });
    }
  }

  if (novel) {
    const line = seriesLineFor(novel);
    const se = seasonLineFor(novel, season);
    if (se) {
      out.push({
        kind: "novel", label: sourceLabel(novel), value: se.text, detail: line,
        title: se.tooltip, url: novel.url, scope: "season", available: true,
      });
    } else if (line) {
      out.push({
        kind: "novel", label: sourceLabel(novel), value: line, detail: null,
        title: seriesTooltip(novel), url: novel.url, scope: "series", available: true,
      });
    }
  }
  return out;
}

/** Synchronous lookup for the player: the label for an episode and what it
 *  cites, from whatever the detail page or the episode drawer already
 *  fetched. The light novel wins when the wiki lists it per episode. */
export function useEpisodeChapterLabel(
  seriesId: string | null | undefined,
  episodeId: string | null | undefined,
): { text: string; title: string } | null {
  const state = useMangaState(seriesId);
  if (!episodeId) return null;
  const novel = episodeNovelLabel(state.novelEpisodes?.[episodeId]);
  if (novel) return { text: novel, title: "Light novel volume and chapters this episode adapts" };
  const manga = episodeChapterLabel(state.episodes?.[episodeId]);
  return manga ? { text: manga, title: "Manga chapters this episode adapts" } : null;
}
