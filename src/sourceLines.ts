// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// sourceLines: what an anime adapts from its manga / light novel, as text.
//
// IMPORT-FREE on purpose (no React, no Tauri), so it can be checked by
// running it under node (which strips the types) with hand-written cases.
// `mangaChapters.ts` re-exports all of it, so callers import from there.
//
// RENDERER CONTRACT (the detail page)
//
//   const state = useMangaState(meta.id);           // mangaChapters.ts
//   const facts = sourceFacts(state, detail.videos, selectedSeason);
//
// `sourceFacts` (mangaChapters.ts) returns one row per source, manga first:
//   { kind, label: "Manga" | "Light novel" | "Web novel" | "Novel",
//     value,   // the line to show: the SELECTED season's line when the
//              // season joined safely, else the series-level line
//     detail,  // the series-level line when `value` is a season line (show
//              // it under / after it, or in the tooltip), else null
//     title,   // hover text: where it came from, notes, caveats
//     url,     // MangaUpdates page, or null
//     scope: "season" | "series" | "none", available }
// A "Manga" row is always present for an eligible anime once asked
// ("Checking…", a figure, or "Not available"), EXCEPT when the anime is
// novel-sourced and the novel was found (then only the novel row). What
// marks "novel-sourced" is a novel with a `source_label`: Rust sets it only
// when MAL's source for the anime is a novel, so a manga-sourced anime whose
// manga search came back empty but whose novel matched alongside keeps its
// Manga row. A novel row is present only when a novel was found.
//
// `sourceLines({ manga, novel, season })` below is the same thing without
// the Checking / Not available states and without the fan-wiki fallback:
// the pure core, and what the node checks exercise.
//
// SEASONS. `MangaSeries.aura_seasons` is keyed by AURA's season number (the
// episode list's), and holds ONLY seasons the Rust join could tie to a
// MangaUpdates season through the MAL / Fribb cours (manga_chapters.rs,
// `join_aura_seasons`). A season missing from it shows the series line,
// never a neighbour's numbers. Season 0 (specials) never has a line.
// ---------------------------------------------------------------------------

export type SourceKind = "manga" | "novel";

/** One position, as MangaUpdates wrote it. Manga: `chap` is the chapter,
 *  `vol` its volume when given. Novel: `vol` is the volume (may be 7.5),
 *  `chap` a chapter WITHIN that volume. */
export interface SourcePoint {
  vol: number | null;
  chap: number | null;
  /** The anime stops partway into this point. */
  partial: boolean;
}

export interface SourcePart {
  part: number | null;
  start: SourcePoint | null;
  end: SourcePoint | null;
  abridged: boolean;
  note: string | null;
}

/** A season in MangaUpdates' numbering (the anime's official seasons). */
export interface SourceSeason {
  season: number;
  parts: SourcePart[];
  start: SourcePoint | null;
  end: SourcePoint | null;
  open: boolean;
  abridged: boolean;
  notes: string[];
}

/** A season in AURA's numbering, joined safely to a MangaUpdates season. */
export interface AuraSeasonSource {
  season: number;
  source_season: number;
  start: SourcePoint | null;
  end: SourcePoint | null;
  /** Still being adapted: `end` (if any) is only how far it is recorded. */
  open: boolean;
  parts_recorded: number;
  parts_total: number;
  abridged: boolean;
  notes: string[];
}

export interface MangaSeries {
  series_id: number;
  title: string;
  url: string | null;
  /** MANGA ONLY. First chapter the anime adapts, when known. */
  adapts_from: number | null;
  /** MANGA ONLY. Furthest chapter adapted. Null when MangaUpdates records a
   *  part that has started without an end (see `last_reach` / `open_from`). */
  reach: number | null;
  /** MANGA ONLY. The anime stops partway into `reach`. */
  reach_partial: boolean;
  /** Manga: latest chapter; novel: MAL's volume count for a finished series.
   *  Only when past the reach. */
  latest: number | null;
  /** `latest` is MyAnimeList's count, not MangaUpdates' (absent on a pair
   *  cached before the field: read as false). */
  latest_from_mal?: boolean;
  completed: boolean;
  kind: SourceKind;
  first: SourcePoint | null;
  /** The furthest recorded end, even when a later part is open. */
  last_reach: SourcePoint | null;
  /** The start of a part that began and has not ended (an airing season). */
  open_from: SourcePoint | null;
  /** That part's MangaUpdates season, when tagged. */
  open_season: number | null;
  abridged: boolean;
  /** MAL's source for a novel: "Light novel", "Web novel", "Novel". */
  source_label: string | null;
  seasons: SourceSeason[];
  aura_seasons: AuraSeasonSource[];
}

export interface SourceLine {
  kind: SourceKind;
  scope: "season" | "series";
  label: string;
  text: string;
  tooltip: string;
  url: string | null;
}

// ---------------------------------------------------------------------------
// Numbers. ASCII hyphens only.
// ---------------------------------------------------------------------------

export function formatChapter(n: number): string {
  return n.toLocaleString("en-US");
}

/** "12", "7.5". */
export function formatVolume(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function span(a: string, b: string): string {
  return a === b ? a : `${a}-${b}`;
}

export function sourceLabel(s: MangaSeries): string {
  if (s.kind === "manga") return "Manga";
  const l = (s.source_label ?? "").trim().toLowerCase();
  if (l === "web novel") return "Web novel";
  if (l === "novel") return "Novel";
  return "Light novel";
}

function provenance(s: MangaSeries): string {
  return `From MangaUpdates (${s.title}), as of the anime's position it last recorded.`;
}

// ---------------------------------------------------------------------------
// Series lines
// ---------------------------------------------------------------------------

/** How a series line names the open part: "Season N" only when MangaUpdates'
 *  season joined safely to Aura's (`aura_seasons`), since its numbering need
 *  not match the episode list's; else the neutral "a newer part". */
function openPartName(s: MangaSeries): string {
  const joined = s.open_season != null ? s.aura_seasons.find((a) => a.source_season === s.open_season) : undefined;
  return joined ? `Season ${joined.season}` : "a newer part";
}

/** The manga's series line, or null. MangaUpdates' numbers as-is; the
 *  episode it was recorded at is never printed, because MangaUpdates counts
 *  episodes the official way and Aura's list may not. */
export function mangaSeriesLine(s: MangaSeries | null): string | null {
  if (!s || s.kind !== "manga") return null;
  const firstChap = s.first?.chap ?? s.adapts_from;
  const from = firstChap != null && firstChap > 1
    ? `adapts from chapter ${formatChapter(firstChap)}`
    : null;
  if (s.reach == null) {
    // A part has started and not ended: keep the last COMPLETED reach and
    // the open part's start, both recorded data.
    const last = s.last_reach?.chap ?? null;
    const open = s.open_from?.chap ?? null;
    // Rust already checked the order; a partial end sits half a chapter
    // below the whole chapter, so an open part may start in that chapter.
    if (last != null && open != null && (open > last || (open === last && s.last_reach?.partial === true))) {
      const reached = s.last_reach?.partial
        ? `Reaches partway into chapter ${formatChapter(last)}`
        : `Reaches chapter ${formatChapter(last)}`;
      const who = openPartName(s);
      return `${reached} · ${who} adapts from ${formatChapter(open)}`;
    }
    return firstChap != null && firstChap > 1 ? `Adapts from chapter ${formatChapter(firstChap)}` : null;
  }
  const reached = s.reach_partial
    ? `Reaches partway into chapter ${formatChapter(s.reach)}`
    : `Reaches chapter ${formatChapter(s.reach)}`;
  const next = s.reach_partial ? s.reach : s.reach + 1;
  // Without a latest chapter past the reach, a finished manga may have been
  // adapted to its end, so "continue from" would point past the last page.
  const canContinue = s.latest != null || !s.completed;
  const cont = canContinue
    ? ` · continue from ${formatChapter(next)}${s.latest != null ? ` (latest: ${formatChapter(s.latest)})` : ""}`
    : "";
  return `${reached}${cont}${from ? ` · ${from}` : ""}`;
}

function novelPoint(p: SourcePoint): string {
  const v = p.vol != null ? `volume ${formatVolume(p.vol)}` : "";
  return p.chap != null ? `${v}, chapter ${formatChapter(p.chap)}` : v;
}

/** The novel's series line, or null. Volumes only: MangaUpdates records a
 *  novel by volume, and a season can end partway into one (Re:Zero's first
 *  season ends in volume 9, where the second starts), so no "continue from
 *  the next volume" is claimed unless a chapter inside the volume is given. */
export function novelSeriesLine(s: MangaSeries | null): string | null {
  if (!s || s.kind !== "novel") return null;
  const last = s.last_reach;
  const open = s.open_from;
  const latest = s.latest != null ? ` (latest: vol. ${formatChapter(s.latest)})` : "";
  if (last?.vol == null) {
    return open?.vol != null ? `Adapts from ${novelPoint(open)}` : null;
  }
  const reached = `Reaches ${novelPoint(last)}`;
  if (open?.vol != null) {
    const who = openPartName(s);
    return `${reached} · ${who} adapts from ${novelPoint(open)}`;
  }
  if (last.chap != null && Number.isInteger(last.vol)) {
    return `${reached} · continue from chapter ${formatChapter(last.chap + 1)} of volume ${formatVolume(last.vol)}${latest}`;
  }
  return `${reached}${latest}`;
}

/** Whether the series line prints the latest figure: only the manga line
 *  with a closed reach, and the novel line with a reach and no open part.
 *  The tooltip explains that figure only when it is on screen. */
function seriesLineShowsLatest(s: MangaSeries): boolean {
  if (s.latest == null) return false;
  if (s.kind === "novel") return s.last_reach?.vol != null && s.open_from?.vol == null;
  return s.reach != null;
}

export function seriesLineFor(s: MangaSeries | null): string | null {
  if (!s) return null;
  return s.kind === "novel" ? novelSeriesLine(s) : mangaSeriesLine(s);
}

/** The abridged seasons in Aura's numbering, or null when any abridged
 *  MangaUpdates season did not join safely (`aura_seasons`): its numbering
 *  need not match the episode list's (see `openPartName`). A split cour can
 *  give one MangaUpdates season more than one Aura season. */
function abridgedSeasons(s: MangaSeries): number[] | null {
  const out = new Set<number>();
  for (const x of s.seasons) {
    if (!x.abridged) continue;
    const joined = s.aura_seasons.filter((a) => a.source_season === x.season);
    if (joined.length === 0) return null;
    for (const a of joined) out.add(a.season);
  }
  return [...out].sort((a, b) => a - b);
}

function seasonList(ss: number[]): string {
  if (ss.length === 1) return `Season ${ss[0]}`;
  const head = ss.slice(0, -1).join(", ");
  return `Seasons ${head} and ${ss[ss.length - 1]}`;
}

export function seriesTooltip(s: MangaSeries): string {
  const out = [provenance(s)];
  if (s.kind === "novel") {
    out.push("Novels are recorded by volume, so a season can stop partway into the last volume named.");
  }
  // A novel's latest is always MAL's volume count. A manga's is MAL's only
  // when Rust says so: a finished manga MAL has no finished count for falls
  // back to MangaUpdates' figure (a pair cached before the flag reads false).
  if (seriesLineShowsLatest(s) && (s.kind === "novel" || s.latest_from_mal === true)) {
    out.push(s.kind === "novel"
      ? "The latest figure is MyAnimeList's volume count for the finished series."
      : "The latest figure is MyAnimeList's chapter count for the finished manga, which can include extras.");
  }
  if (s.abridged) {
    const ss = abridgedSeasons(s);
    out.push(ss != null && ss.length > 0
      ? `MangaUpdates notes the anime abridges ${seasonList(ss)}.`
      : "MangaUpdates notes the anime abridges part of it.");
  }
  return out.join(" ");
}

// ---------------------------------------------------------------------------
// Season lines
// ---------------------------------------------------------------------------

function volSuffix(a: SourcePoint | null, b: SourcePoint | null): string {
  if (a?.vol == null && b?.vol == null) return "";
  if (a?.vol != null && b?.vol != null) return ` (vol. ${span(formatVolume(a.vol), formatVolume(b.vol))})`;
  const v = (a?.vol ?? b?.vol) as number;
  return ` (vol. ${formatVolume(v)})`;
}

function mangaSeasonText(x: AuraSeasonSource): string | null {
  const a = x.start?.chap ?? null;
  const b = x.end?.chap ?? null;
  const head = `Season ${x.season} adapts`;
  if (a == null) return null;
  if (b == null || b < a) {
    return `${head} from chapter ${formatChapter(a)}${volSuffix(x.start, null)}`;
  }
  if (x.open) {
    return `${head} from chapter ${formatChapter(a)} (recorded through ${formatChapter(b)} so far)`;
  }
  const one = a === b;
  const body = one ? `chapter ${formatChapter(a)}` : `chapters ${formatChapter(a)}-${formatChapter(b)}`;
  const partial = x.end?.partial ? `, ending partway into ${formatChapter(b)}` : "";
  return `${head} ${body}${volSuffix(x.start, x.end)}${partial}`;
}

function novelSeasonText(x: AuraSeasonSource): string | null {
  const a = x.start?.vol ?? null;
  const b = x.end?.vol ?? null;
  const head = `Season ${x.season} adapts`;
  if (a == null) return null;
  if (b == null || b < a) return `${head} from volume ${formatVolume(a)}`;
  if (x.open) return `${head} from volume ${formatVolume(a)} (recorded through ${novelPoint(x.end as SourcePoint)} so far)`;
  const body = a === b ? `volume ${formatVolume(a)}` : `volumes ${formatVolume(a)}-${formatVolume(b)}`;
  const chap = x.end?.chap != null ? ` (to chapter ${formatChapter(x.end.chap)} of volume ${formatVolume(b)})` : "";
  return `${head} ${body}${chap}`;
}

/** The line for one AURA season, or null when that season did not join
 *  (or the series has a single season, where the series line says it all). */
export function seasonLineFor(s: MangaSeries | null, season: number | null | undefined): SourceLine | null {
  if (!s || season == null || season < 1 || s.seasons.length <= 1) return null;
  const x = s.aura_seasons.find((a) => a.season === season);
  if (!x) return null;
  const base = s.kind === "novel" ? novelSeasonText(x) : mangaSeasonText(x);
  if (!base) return null;
  const text = x.abridged ? `${base} · abridged` : base;
  const tips = [
    `From MangaUpdates (${s.title}). Season ${x.season} here is your episode list's season ${x.season}, matched to MangaUpdates' season ${x.source_season} through its MyAnimeList entries.`,
  ];
  if (x.open && x.parts_recorded < x.parts_total) {
    tips.push(`MangaUpdates records ${x.parts_recorded} of the season's ${x.parts_total} parts so far.`);
  } else if (x.open) {
    tips.push("The season is still airing: MangaUpdates has no end for it yet.");
  }
  if (x.abridged) tips.push("MangaUpdates notes the anime abridges this season.");
  if (x.notes.length > 0) tips.push(`MangaUpdates notes: ${x.notes.join("; ")}.`);
  return { kind: s.kind, scope: "season", label: sourceLabel(s), text, tooltip: tips.join(" "), url: s.url };
}

/** Every line for the detail page, manga first: per source, the selected
 *  season's line when it joined, then the series line. */
export function sourceLines(input: {
  manga: MangaSeries | null | undefined;
  novel: MangaSeries | null | undefined;
  season?: number | null;
}): SourceLine[] {
  const out: SourceLine[] = [];
  for (const s of [input.manga ?? null, input.novel ?? null]) {
    if (!s) continue;
    const seasonLine = seasonLineFor(s, input.season);
    if (seasonLine) out.push(seasonLine);
    const text = seriesLineFor(s);
    if (text) {
      out.push({ kind: s.kind, scope: "series", label: sourceLabel(s), text, tooltip: seriesTooltip(s), url: s.url });
    }
  }
  return out;
}
