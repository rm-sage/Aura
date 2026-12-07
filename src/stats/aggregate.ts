// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Watch statistics: the pure aggregation behind the Stats panel
// (src/StatsPanel.tsx, opened from the History page header).
//
// IMPORT-FREE on purpose, so it runs under node with hand-written cases
// (CLAUDE.md: pure modules are checked that way). The panel classifies each
// play with the SAME function the History page's type pills use
// (`classifyMediaKinds`, through `buildHistoryIndex`) and hands this module
// plain `StatPlay` rows, so every number here agrees with the page.
//
// COST: `preparePlays` is one O(n) pass (one Date per play) run once per
// history change; `computeStats` is one O(n) pass per (period, type) choice,
// memoized by the caller. Designed for 100k rows.
//
// RULES (the panel's info tooltip says the same):
// - Watched time of a play: `watched_seconds`, capped at `duration` when the
//   runtime is known; a play with no `watched_seconds` but a runtime counts its
//   runtime (History only logs a play past 80 %). Never negative.
// - A SKIP row counts as a skip: no time, no episode, not an active day.
// - A play belongs to the LOCAL day it ended on (`played_at`), the same day the
//   History page lists it under; hour and weekday are read from that moment.
// - One primary type per play for the stacked charts and the breakdown:
//   anime first, then movie, then series, else "other" (tv / channel). The
//   type FILTER uses the pills' own membership (an anime movie is under both
//   Movies and Anime, as on the page).
// - An episode is a play with a series root (`parent_id`) or an episode
//   number; a movie is any other play classed as a movie.
// - Finished ("watched to the end"): the play stopped within the last
//   `ENDING_ALLOWANCE_S` (4 min) or 10 % of a known runtime, whichever is
//   longer, and past half of it; partial below that; unknown with no runtime.
//   A flat 90 % missed every episode left as its ending started (2026-12-06,
//   the user: an anime episode left at its ED is about 87 % in, so 0 of 40
//   plays counted); 4 min covers an ED plus a preview, and on a film the 10 %
//   wins, so the bar there is the old one. `watched_seconds` is the playhead,
//   so a skipped opening does not lower it. A row whose playhead sits in
//   [79.5 %, 80.5 %) of its runtime is UNKNOWN: until 2026-12-06 the 80 %
//   auto-complete logged a play at that moment and nothing recorded where it
//   stopped (523 of the user's 564 plays in a year read 79.8 to 80.0 % of
//   the runtime the row stores, so the stat said 5 %). New rows are raised to the final playhead
//   (historyStore.ts `raiseHistoryWatched`); a real stop inside that band is
//   rare and reads unknown rather than partial.
// - A session is a run of plays where each starts (end minus watched time)
//   within 30 minutes of the previous one's end.
// ---------------------------------------------------------------------------

export type StatType = "anime" | "series" | "movie" | "other";
export type TypeFilter = "all" | "anime" | "series" | "movie";
export type PeriodId = "7d" | "21d" | "30d" | "90d" | "12m" | "all";
export type Granularity = "day" | "week" | "month" | "year";

export const STAT_TYPES: readonly StatType[] = ["anime", "series", "movie", "other"];

export interface StatKinds {
  movie: boolean;
  series: boolean;
  anime: boolean;
}

/** One history row as the panel hands it over. */
export interface StatPlay {
  ts: number;
  titleKey: string;
  name: string;
  poster?: string | null;
  kinds: StatKinds;
  parentId?: string | null;
  episode?: number | null;
  duration?: number | null;
  watchedSeconds?: number | null;
  skipped?: boolean;
}

/** A play with its derived facts, built once per history change. */
export interface PreparedPlay {
  ts: number;
  day: number;
  month: number;
  hour: number;
  dow: number;
  secs: number;
  type: StatType;
  kinds: StatKinds;
  titleKey: string;
  name: string;
  poster: string | null;
  episode: boolean;
  skipped: boolean;
  /** 1 finished, 0 partial, -1 unknown runtime. */
  finished: 1 | 0 | -1;
}

const DAY_MS = 86_400_000;
const FINISHED_SHARE = 0.9;
const ENDING_ALLOWANCE_S = 240;

/** Whether a play of `secs` into a `dur` second runtime reached the end
 *  (the rule above). `dur` must be above 0. */
export function reachedEnd(secs: number, dur: number): boolean {
  if (!(dur > 0)) return false;
  if (secs >= dur * FINISHED_SHARE) return true;
  return secs >= dur * 0.5 && dur - secs <= Math.max(ENDING_ALLOWANCE_S, dur * (1 - FINISHED_SHARE));
}
/** A play logged by the 80 % auto-complete whose stop point was never
 *  recorded (the rule above). `dur` must be above 0. */
export function loggedAtMark(secs: number, dur: number): boolean {
  const r = secs / dur;
  return r >= LOGGED_AT_MARK_LO && r < LOGGED_AT_MARK_HI;
}
const LOGGED_AT_MARK_LO = 0.795;
const LOGGED_AT_MARK_HI = 0.805;
const SESSION_GAP_S = 30 * 60;
export const TOP_TITLES = 8;

/** Local calendar day as an integer (days since 1970-01-01 of the LOCAL date),
 *  DST-proof: built from the local Y/M/D, not from the timestamp. */
export function dayNumOf(ts: number): number {
  const d = new Date(ts);
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

/** Y * 12 + M of a day number. */
export function monthOfDay(day: number): number {
  const d = new Date(day * DAY_MS);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

/** First day number of a Y * 12 + M month. */
export function dayOfMonthStart(month: number): number {
  return Math.floor(Date.UTC(Math.floor(month / 12), month % 12, 1) / DAY_MS);
}

/** A UTC Date for a day number: read it with the getUTC* methods only. */
export function dateOfDay(day: number): Date {
  return new Date(day * DAY_MS);
}

/** Watched time of one play, under the rules above. */
export function playSeconds(p: Pick<StatPlay, "duration" | "watchedSeconds" | "skipped">): number {
  if (p.skipped) return 0;
  const dur = typeof p.duration === "number" && Number.isFinite(p.duration) && p.duration > 0 ? p.duration : 0;
  const w = typeof p.watchedSeconds === "number" && Number.isFinite(p.watchedSeconds) ? p.watchedSeconds : null;
  let secs = w ?? dur;
  if (dur > 0 && secs > dur) secs = dur;
  return secs > 0 ? secs : 0;
}

export function primaryType(k: StatKinds): StatType {
  if (k.anime) return "anime";
  if (k.movie) return "movie";
  if (k.series) return "series";
  return "other";
}

export function matchesType(k: StatKinds, f: TypeFilter): boolean {
  return f === "all" ? true : k[f];
}

export function preparePlays(plays: readonly StatPlay[]): PreparedPlay[] {
  const out: PreparedPlay[] = [];
  for (const p of plays) {
    if (!Number.isFinite(p.ts)) continue;
    const d = new Date(p.ts);
    const day = Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
    const secs = playSeconds(p);
    const dur = typeof p.duration === "number" && Number.isFinite(p.duration) && p.duration > 0 ? p.duration : 0;
    const episode = !!p.parentId || (p.episode != null);
    out.push({
      ts: p.ts,
      day,
      month: d.getFullYear() * 12 + d.getMonth(),
      hour: d.getHours(),
      dow: d.getDay(),
      secs,
      type: primaryType(p.kinds),
      kinds: p.kinds,
      titleKey: p.titleKey,
      name: p.name,
      poster: p.poster ?? null,
      episode,
      skipped: !!p.skipped,
      // The logged playhead settles it when it already reached the end (a
      // short episode at 80 %: the real stop is at or past it); otherwise a
      // play logged at the 80 % mark has no recorded stop point.
      finished: p.skipped || dur <= 0 ? -1 : reachedEnd(secs, dur) ? 1 : loggedAtMark(secs, dur) ? -1 : 0,
    });
  }
  // Oldest first: sessions walk forward in time. Already ordered lists (the
  // store keeps newest first, so a reverse) cost one pass.
  out.reverse();
  let ordered = true;
  for (let i = 1; i < out.length; i++) if (out[i].ts < out[i - 1].ts) { ordered = false; break; }
  if (!ordered) out.sort((a, b) => a.ts - b.ts);
  return out;
}

// ---------------------------------------------------------------------------
// Periods
// ---------------------------------------------------------------------------

export interface PeriodRange {
  /** First and last day number, inclusive. */
  start: number;
  end: number;
  granularity: Granularity;
  /** The previous equal period, or null (All time). */
  prev: { start: number; end: number } | null;
}

export const PERIOD_DAYS: Record<Exclude<PeriodId, "12m" | "all">, number> = {
  "7d": 7, "21d": 21, "30d": 30, "90d": 90,
};

export function periodRange(period: PeriodId, today: number, firstDay: number | null): PeriodRange {
  if (period === "12m") {
    const m = monthOfDay(today);
    const start = dayOfMonthStart(m - 11);
    const prevStart = dayOfMonthStart(m - 23);
    // The current window ends part way through this month, so the previous
    // one ends on the same day of the month a year earlier (clamped to that
    // month's last day): equal spans, still month-aligned.
    const prevEnd = Math.min(dayOfMonthStart(m - 12) + (today - dayOfMonthStart(m)), start - 1);
    return { start, end: today, granularity: "month", prev: { start: prevStart, end: prevEnd } };
  }
  if (period === "all") {
    const start = Math.min(firstDay ?? today, today);
    const months = monthOfDay(today) - monthOfDay(start) + 1;
    return { start, end: today, granularity: months > 48 ? "year" : months > 3 ? "month" : months > 1 ? "week" : "day", prev: null };
  }
  const n = PERIOD_DAYS[period];
  const start = today - n + 1;
  return {
    start,
    end: today,
    granularity: n > 31 ? "week" : "day",
    prev: { start: start - n, end: start - 1 },
  };
}

// ---------------------------------------------------------------------------
// Buckets for the time-over-time chart
// ---------------------------------------------------------------------------

export interface Bucket {
  /** First and last day number covered (clipped to the period). */
  start: number;
  end: number;
  secs: Record<StatType, number>;
  total: number;
  plays: number;
}

function emptyTypes(): Record<StatType, number> {
  return { anime: 0, series: 0, movie: 0, other: 0 };
}

/** Bucket boundaries for a range. Weeks run BACK from the last day, so the
 *  newest bar is always a whole week (the oldest may be short). */
export function makeBuckets(range: { start: number; end: number }, g: Granularity): Bucket[] {
  const out: Bucket[] = [];
  const push = (s: number, e: number) => out.push({ start: s, end: e, secs: emptyTypes(), total: 0, plays: 0 });
  if (g === "day") {
    for (let d = range.start; d <= range.end; d++) push(d, d);
  } else if (g === "week") {
    const starts: number[] = [];
    for (let e = range.end; e >= range.start; e -= 7) starts.push(e);
    starts.reverse();
    for (const e of starts) push(Math.max(range.start, e - 6), e);
  } else if (g === "month") {
    const m0 = monthOfDay(range.start), m1 = monthOfDay(range.end);
    for (let m = m0; m <= m1; m++) {
      push(Math.max(range.start, dayOfMonthStart(m)), Math.min(range.end, dayOfMonthStart(m + 1) - 1));
    }
  } else {
    const y0 = dateOfDay(range.start).getUTCFullYear(), y1 = dateOfDay(range.end).getUTCFullYear();
    for (let y = y0; y <= y1; y++) {
      const s = Math.floor(Date.UTC(y, 0, 1) / DAY_MS), e = Math.floor(Date.UTC(y + 1, 0, 1) / DAY_MS) - 1;
      push(Math.max(range.start, s), Math.min(range.end, e));
    }
  }
  return out;
}

/** Index of the bucket holding `day`, by binary search (buckets are sorted
 *  and contiguous). -1 outside. */
export function bucketIndex(buckets: readonly Bucket[], day: number): number {
  let lo = 0, hi = buckets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const b = buckets[mid];
    if (day < b.start) hi = mid - 1;
    else if (day > b.end) lo = mid + 1;
    else return mid;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// The aggregate
// ---------------------------------------------------------------------------

export interface Summary {
  secs: number;
  plays: number;
  episodes: number;
  movies: number;
  skips: number;
  titles: number;
  activeDays: number;
  longestStreak: number;
  avgPerActiveDay: number;
}

export interface TopTitle {
  titleKey: string;
  name: string;
  poster: string | null;
  type: StatType;
  secs: number;
  plays: number;
  episodes: number;
}

export interface PeriodStats {
  range: PeriodRange;
  summary: Summary;
  prevSummary: Summary | null;
  byType: Record<StatType, number>;
  buckets: Bucket[];
  top: TopTitle[];
  dow: number[];
  hours: number[];
  bestDay: { day: number; episodes: number; secs: number } | null;
  longestSession: { day: number; secs: number; plays: number } | null;
  finished: number;
  partial: number;
  unknown: number;
}

interface Acc {
  summary: Summary;
  days: Set<number>;
}

function summarize(
  plays: readonly PreparedPlay[],
  start: number,
  end: number,
  filter: TypeFilter,
  onPlay?: (p: PreparedPlay) => void,
): Acc {
  let secs = 0, n = 0, episodes = 0, movies = 0, skips = 0;
  const titles = new Set<string>();
  const days = new Set<number>();
  for (const p of plays) {
    if (p.day < start || p.day > end) continue;
    if (!matchesType(p.kinds, filter)) continue;
    if (p.skipped) { skips++; continue; }
    n++;
    secs += p.secs;
    if (p.episode) episodes++;
    else if (p.kinds.movie) movies++;
    titles.add(p.titleKey);
    days.add(p.day);
    onPlay?.(p);
  }
  return {
    summary: {
      secs, plays: n, episodes, movies, skips,
      titles: titles.size,
      activeDays: days.size,
      longestStreak: longestStreak(days),
      avgPerActiveDay: days.size > 0 ? secs / days.size : 0,
    },
    days,
  };
}

export function longestStreak(days: ReadonlySet<number>): number {
  let best = 0;
  for (const d of days) {
    if (days.has(d - 1)) continue;
    let len = 1;
    while (days.has(d + len)) len++;
    if (len > best) best = len;
  }
  return best;
}

/** First day number of the history (oldest play), or null when empty. */
export function firstDayOf(plays: readonly PreparedPlay[]): number | null {
  return plays.length > 0 ? plays[0].day : null;
}

export function computeStats(
  plays: readonly PreparedPlay[],
  period: PeriodId,
  filter: TypeFilter,
  today: number,
): PeriodStats {
  const range = periodRange(period, today, firstDayOf(plays));
  const buckets = makeBuckets(range, range.granularity);
  const byType = emptyTypes();
  const dow = [0, 0, 0, 0, 0, 0, 0];
  const hours = new Array<number>(24).fill(0);
  const titles = new Map<string, TopTitle>();
  const epsPerDay = new Map<number, { episodes: number; secs: number }>();
  let finished = 0, partial = 0, unknown = 0;
  // Sessions: plays arrive oldest first.
  let sessEnd = -Infinity, sessSecs = 0, sessPlays = 0, sessDay = 0;
  let longestSession: PeriodStats["longestSession"] = null;
  const closeSession = () => {
    if (sessPlays > 0 && (!longestSession || sessSecs > longestSession.secs)) {
      longestSession = { day: sessDay, secs: sessSecs, plays: sessPlays };
    }
  };

  const acc = summarize(plays, range.start, range.end, filter, (p) => {
    byType[p.type] += p.secs;
    dow[p.dow] += p.secs;
    hours[p.hour] += p.secs;
    const bi = bucketIndex(buckets, p.day);
    if (bi >= 0) {
      const b = buckets[bi];
      b.secs[p.type] += p.secs;
      b.total += p.secs;
      b.plays++;
    }
    let t = titles.get(p.titleKey);
    if (!t) {
      t = { titleKey: p.titleKey, name: p.name, poster: p.poster, type: p.type, secs: 0, plays: 0, episodes: 0 };
      titles.set(p.titleKey, t);
    }
    t.secs += p.secs;
    t.plays++;
    if (p.episode) t.episodes++;
    // The newest play names the title and gives its poster (oldest first, so
    // the last write wins), as the History page labels it.
    t.name = p.name || t.name;
    if (p.poster) t.poster = p.poster;
    if (p.episode) {
      const e = epsPerDay.get(p.day) ?? { episodes: 0, secs: 0 };
      e.episodes++;
      e.secs += p.secs;
      epsPerDay.set(p.day, e);
    }
    if (p.finished === 1) finished++;
    else if (p.finished === 0) partial++;
    else unknown++;
    const startTs = p.ts - p.secs * 1000;
    if (startTs - sessEnd <= SESSION_GAP_S * 1000) {
      sessSecs += p.secs;
      sessPlays++;
    } else {
      closeSession();
      sessSecs = p.secs;
      sessPlays = 1;
      sessDay = p.day;
    }
    sessEnd = Math.max(sessEnd, p.ts);
  });
  closeSession();

  let bestDay: PeriodStats["bestDay"] = null;
  for (const [day, e] of epsPerDay) {
    if (!bestDay || e.episodes > bestDay.episodes || (e.episodes === bestDay.episodes && e.secs > bestDay.secs)) {
      bestDay = { day, episodes: e.episodes, secs: e.secs };
    }
  }

  const top = [...titles.values()]
    .sort((a, b) => b.secs - a.secs || b.plays - a.plays)
    .slice(0, TOP_TITLES);

  const prevSummary = range.prev
    ? summarize(plays, range.prev.start, range.prev.end, filter).summary
    : null;

  return {
    range, summary: acc.summary, prevSummary, byType, buckets, top, dow, hours,
    bestDay, longestSession, finished, partial, unknown,
  };
}

// ---------------------------------------------------------------------------
// Calendar heat map: minutes per day over the last 53 weeks.
// ---------------------------------------------------------------------------

export const HEAT_STEPS = 4;

export interface Heatmap {
  /** Day number of the first cell (a week-start day). */
  first: number;
  /** Today (the last real cell). */
  today: number;
  weeks: number;
  /** Seconds per day, indexed from `first`. */
  secs: Float64Array;
  /** Thresholds in seconds: level L when secs >= thresholds[L - 1]. */
  thresholds: number[];
  max: number;
}

/** `weekStart` 0 = Sunday. Thresholds are the 25 / 50 / 75 % quantiles of the
 *  user's own active days in the window, so a light watcher sees as much
 *  variation as a binger (like the History calendar). */
export function buildHeatmap(
  plays: readonly PreparedPlay[],
  filter: TypeFilter,
  today: number,
  weekStart: number,
  weeks = 53,
): Heatmap {
  const todayDow = dateOfDay(today).getUTCDay();
  const offset = (todayDow - weekStart + 7) % 7;
  const first = today - offset - (weeks - 1) * 7;
  const len = (weeks - 1) * 7 + offset + 1;
  const secs = new Float64Array(len);
  for (const p of plays) {
    if (p.day < first || p.day > today || p.skipped) continue;
    if (!matchesType(p.kinds, filter)) continue;
    secs[p.day - first] += p.secs;
  }
  const active: number[] = [];
  let max = 0;
  for (const s of secs) {
    if (s > 0) active.push(s);
    if (s > max) max = s;
  }
  active.sort((a, b) => a - b);
  const q = (f: number) => active.length ? active[Math.min(active.length - 1, Math.floor(f * active.length))] : Infinity;
  const thresholds = [Number.MIN_VALUE, q(0.25), q(0.5), q(0.75)];
  // Keep the levels strictly rising, so a flat history still uses level 1 to 4
  // in order instead of jumping.
  for (let i = 1; i < thresholds.length; i++) {
    if (thresholds[i] <= thresholds[i - 1]) thresholds[i] = thresholds[i - 1] + 1e-9;
  }
  return { first, today, weeks, secs, thresholds, max };
}

export function heatLevelOf(secs: number, thresholds: readonly number[]): number {
  if (!(secs > 0)) return 0;
  let level = 0;
  for (let i = 0; i < thresholds.length; i++) if (secs >= thresholds[i]) level = i + 1;
  return Math.min(level, HEAT_STEPS);
}

// ---------------------------------------------------------------------------
// Formatting (shared by the panel and the share image)
// ---------------------------------------------------------------------------

/** "190h 4m", "42m", "0m". */
export function formatHours(secs: number): string {
  const total = Math.max(0, Math.floor(secs));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** Compact axis label: "12h", "45m", "1.5h". */
export function formatAxis(secs: number): string {
  if (secs <= 0) return "0";
  if (secs < 3600) return `${Math.round(secs / 60)}m`;
  const h = secs / 3600;
  return h < 10 && h % 1 !== 0 ? `${h.toFixed(1)}h` : `${Math.round(h)}h`;
}

/** Change against the previous period: null when there is nothing to compare
 *  (no previous period, or both zero); Infinity when it rose from zero. */
export function deltaRatio(cur: number, prev: number | null | undefined): number | null {
  if (prev == null) return null;
  if (prev === 0) return cur === 0 ? null : Infinity;
  return (cur - prev) / prev;
}

/** A round step for a chart axis covering `max` seconds in about 3 lines. */
export function niceAxisStep(max: number): number {
  if (max <= 0) return 3600;
  const steps = [5, 10, 15, 30, 60, 120, 180, 240, 360, 480, 720, 1440, 2880, 4320, 7200, 14400, 28800, 43200]
    .map((m) => m * 60);
  const want = max / 3;
  for (const s of steps) if (s >= want) return s;
  return Math.ceil(want / 86400) * 86400;
}
