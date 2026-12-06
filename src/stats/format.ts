// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Labels and colours shared by the Stats panel and its share image.

import { dateOfDay, type Bucket, type Granularity, type PeriodId, type StatType, type TypeFilter } from "./aggregate";

/** One colour per type, the same in the panel, its charts and the share
 *  image, in both materials. Fixed hues (not the theme accent), so four types
 *  stay apart on every theme; the accent is kept for single-series marks
 *  (heat map, weekday and hour bars). Each is light enough to read as a mark
 *  on the dark glass and on the share image's near-black. */
export const TYPE_COLORS: Record<StatType, string> = {
  anime: "#b69cff",
  series: "#4fd1c5",
  movie: "#f6b55e",
  other: "#94a0b4",
};

export const TYPE_LABELS: Record<StatType, string> = {
  anime: "Anime",
  series: "Series",
  movie: "Movies",
  other: "Other",
};

export const PERIOD_LABELS: Record<PeriodId, string> = {
  "7d": "Last 7 days",
  "21d": "Last 3 weeks",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  "12m": "Last 12 months",
  all: "All time",
};

export const PERIOD_SHORT: Record<PeriodId, string> = {
  "7d": "7 days",
  "21d": "3 weeks",
  "30d": "30 days",
  "90d": "90 days",
  "12m": "12 months",
  all: "All time",
};

export const FILTER_LABELS: Record<TypeFilter, string> = {
  all: "All",
  anime: "Anime",
  series: "Series",
  movie: "Movies",
};

const DAY_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const DAY_YEAR_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const WEEKDAY_FMT = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });
const LONG_DAY_FMT = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const MONTH_FMT = new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" });
const MONTH_YEAR_FMT = new Intl.DateTimeFormat(undefined, { month: "short", year: "2-digit", timeZone: "UTC" });
const MONTH_LONG_FMT = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" });

export const fmtDay = (day: number) => DAY_FMT.format(dateOfDay(day));
export const fmtDayYear = (day: number) => DAY_YEAR_FMT.format(dateOfDay(day));
export const fmtLongDay = (day: number) => LONG_DAY_FMT.format(dateOfDay(day));
export const fmtMonthShort = (day: number) => MONTH_FMT.format(dateOfDay(day));

/** "Nov 16 - Dec 6, 2026" (a hyphen, never a dash). */
export function rangeLabel(start: number, end: number): string {
  if (start === end) return fmtDayYear(end);
  const sy = dateOfDay(start).getUTCFullYear(), ey = dateOfDay(end).getUTCFullYear();
  return sy === ey ? `${fmtDay(start)} - ${fmtDayYear(end)}` : `${fmtDayYear(start)} - ${fmtDayYear(end)}`;
}

/** The x-axis label of a bucket. */
export function bucketLabel(b: Bucket, g: Granularity, count: number): string {
  const d = dateOfDay(b.start);
  if (g === "day") return count <= 7 ? WEEKDAY_FMT.format(d) : DAY_FMT.format(d);
  if (g === "week") return DAY_FMT.format(d);
  if (g === "month") return count > 12 || d.getUTCMonth() === 0 ? MONTH_YEAR_FMT.format(d) : MONTH_FMT.format(d);
  return String(d.getUTCFullYear());
}

/** The tooltip heading of a bucket. */
export function bucketTitle(b: Bucket, g: Granularity): string {
  if (g === "day") return fmtLongDay(b.start);
  if (g === "month" && dateOfDay(b.start).getUTCDate() === 1) return MONTH_LONG_FMT.format(dateOfDay(b.start));
  if (g === "year") return String(dateOfDay(b.start).getUTCFullYear());
  return rangeLabel(b.start, b.end);
}
