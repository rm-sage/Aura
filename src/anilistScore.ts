// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// anilistScore - pure AniList score / status helpers. NO imports, so it is
// node-checked with hand-written cases (CLAUDE.md "Commands").
//
// AniList stores every score as `scoreRaw` (0 to 100, 0 = not rated). Aura
// WRITES scoreRaw and READS `score(format: POINT_100)`, so the raw value is the
// one number that crosses the wire; these helpers convert it to and from the
// user's display format (`Viewer.mediaListOptions.scoreFormat`).
//
//   rawToFormat(raw, fmt)    raw 0..100 -> the value in that format (0 = none)
//   formatToRaw(value, fmt)  a value in that format -> raw 0..100
//   formatScore(raw, fmt)    display string ("" when not rated)
//   simklFromRaw(raw)        raw -> Simkl's 1..10 (0 = none)
//   scoreFormatRange(fmt)    { min, max, step } for a picker
//   statusLabel(status)      the six AniList statuses as words
// ---------------------------------------------------------------------------

export type ScoreFormat = "POINT_100" | "POINT_10_DECIMAL" | "POINT_10" | "POINT_5" | "POINT_3";

export const SCORE_FORMATS: readonly ScoreFormat[] = [
  "POINT_100", "POINT_10_DECIMAL", "POINT_10", "POINT_5", "POINT_3",
];

export type AnilistStatus = "CURRENT" | "PLANNING" | "COMPLETED" | "DROPPED" | "PAUSED" | "REPEATING";

export const ANILIST_STATUSES: readonly AnilistStatus[] = [
  "CURRENT", "PLANNING", "COMPLETED", "PAUSED", "DROPPED", "REPEATING",
];

/** An unknown or missing format reads as POINT_100: the raw value then shows
 *  as is, which is never wrong, only less familiar. */
export function normalizeScoreFormat(value: unknown): ScoreFormat {
  return typeof value === "string" && (SCORE_FORMATS as readonly string[]).includes(value)
    ? value as ScoreFormat
    : "POINT_100";
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** The raw 0..100 score as a value in `fmt`. 0 (or anything not a positive
 *  number) is "not rated" and stays 0. A rated score never rounds down to 0:
 *  raw 3 in POINT_10 is 1, not "not rated". */
export function rawToFormat(raw: number, fmt: ScoreFormat): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const r = clamp(Math.round(raw), 1, 100);
  switch (fmt) {
    case "POINT_100": return r;
    case "POINT_10_DECIMAL": return r / 10;
    case "POINT_10": return clamp(Math.round(r / 10), 1, 10);
    case "POINT_5": return clamp(Math.round(r / 20), 1, 5);
    case "POINT_3": return r >= 61 ? 3 : r >= 36 ? 2 : 1;
  }
}

/** A value in `fmt` as the raw 0..100 score. 0 (or anything not a positive
 *  number) clears. Out-of-range values clamp to the format's top. */
export function formatToRaw(value: number, fmt: ScoreFormat): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  switch (fmt) {
    case "POINT_100": return clamp(Math.round(value), 1, 100);
    case "POINT_10_DECIMAL": return clamp(Math.round(value * 10), 1, 100);
    case "POINT_10": return clamp(Math.round(value), 1, 10) * 10;
    case "POINT_5": return clamp(Math.round(value), 1, 5) * 20;
    case "POINT_3": {
      const n = clamp(Math.round(value), 1, 3);
      return n === 1 ? 35 : n === 2 ? 60 : 85;
    }
  }
}

/** POINT_3's three smileys, by value (index 0 unused). */
export const POINT3_LABELS = ["", "Disliked", "Neutral", "Liked"] as const;

/** Display string for a raw score in the user's format; "" when not rated (the
 *  caller says "Not rated"). POINT_5 is "4 stars" (the UI draws stars),
 *  POINT_3 a smiley name. */
export function formatScore(raw: number, fmt: ScoreFormat): string {
  const v = rawToFormat(raw, fmt);
  if (v <= 0) return "";
  switch (fmt) {
    case "POINT_100": return String(v);
    case "POINT_10_DECIMAL": return v.toFixed(1);
    case "POINT_10": return String(v);
    case "POINT_5": return v === 1 ? "1 star" : `${v} stars`;
    case "POINT_3": return POINT3_LABELS[v] ?? "";
  }
}

/** Simkl rates 1 to 10. raw 0 is "not rated" (0); anything rated maps to at
 *  least 1. */
export function simklFromRaw(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return clamp(Math.round(raw / 10), 1, 10);
}

/** A Simkl 1..10 rating as a raw score (for showing a Simkl-only rating on
 *  the same scale). 0 stays 0. */
export function rawFromSimkl(rating: number): number {
  if (!Number.isFinite(rating) || rating <= 0) return 0;
  return clamp(Math.round(rating), 1, 10) * 10;
}

/** The picker's range for a format (values in that format). */
export function scoreFormatRange(fmt: ScoreFormat): { min: number; max: number; step: number } {
  switch (fmt) {
    case "POINT_100": return { min: 1, max: 100, step: 1 };
    case "POINT_10_DECIMAL": return { min: 0.5, max: 10, step: 0.5 };
    case "POINT_10": return { min: 1, max: 10, step: 1 };
    case "POINT_5": return { min: 1, max: 5, step: 1 };
    case "POINT_3": return { min: 1, max: 3, step: 1 };
  }
}

const STATUS_LABELS: Record<AnilistStatus, string> = {
  CURRENT: "Watching",
  PLANNING: "Planning",
  COMPLETED: "Completed",
  PAUSED: "Paused",
  DROPPED: "Dropped",
  REPEATING: "Rewatching",
};

/** The word for an AniList list status ("" for an unknown one). */
export function statusLabel(status: string | null | undefined): string {
  if (!status) return "";
  return (STATUS_LABELS as Record<string, string>)[status] ?? "";
}

export function isAnilistStatus(value: unknown): value is AnilistStatus {
  return typeof value === "string" && (ANILIST_STATUSES as readonly string[]).includes(value);
}
