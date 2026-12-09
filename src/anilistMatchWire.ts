// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// anilistMatchWire: the stored and synced shape of the user's AniList "Fix
// match" picks, and their merge. Import-free (checked under node by
// scripts/check-anilistMatchWire.mjs).
//
// One entry per title and season, keyed `${seriesRootId}:${season}` (season 0
// is a movie or the title level). An entry is a pick `{ a, m, t, at }` (AniList
// id, MAL id or null, AniList title capped at 120 chars, ms it was made) or a
// tombstone `{ cleared }` written by "Use automatic match", so a clear syncs.
//
// Merge: per key, the newest entry wins (`at` against `cleared`); on a tie a
// clear wins, and two picks made in the same ms take the higher AniList id, so
// both devices land on the same answer. A missing key never removes anything,
// so an empty or unreadable side can never erase the other's picks.
//
// Bounds: at most 1000 live picks and 2000 entries in all; tombstones expire
// after 180 days (long enough for every device to have pulled the clear) and
// go first when the total is over, then the oldest picks.

export type MatchPick = { a: number; m: number | null; t: string; at: number };
export type MatchEntry = MatchPick | { cleared: number };
export type MatchWire = { v: 1; e: Record<string, MatchEntry> };

export const MAX_LIVE_PICKS = 1000;
export const MAX_ENTRIES = 2000;
export const TOMBSTONE_TTL_MS = 180 * 86_400_000;
export const TITLE_MAX_CHARS = 120;
const KEY_MAX_CHARS = 200;

/** The store key for a title (any of its episode ids works) and a season.
 *  The root is the id before the first `:` for an IMDb id, else the
 *  `prefix:num` pair (kitsu, mal, anilist, ...). A null, 0 or invalid season
 *  is 0: a movie, or the title level. */
export function matchKey(rootId: string, season: number | null): string {
  const parts = String(rootId ?? "").split(":");
  const root = parts[0].startsWith("tt") || parts.length < 2
    ? parts[0]
    : `${parts[0]}:${parts[1]}`;
  const s = typeof season === "number" && Number.isFinite(season) && season > 0
    ? Math.floor(season)
    : 0;
  return `${root}:${s}`;
}

/** The key's root id and season (the reverse of `matchKey`). */
export function splitMatchKey(key: string): { rootId: string; season: number } | null {
  const i = key.lastIndexOf(":");
  if (i <= 0) return null;
  const season = Number(key.slice(i + 1));
  if (!Number.isInteger(season) || season < 0) return null;
  return { rootId: key.slice(0, i), season };
}

export function isPick(e: MatchEntry | undefined | null): e is MatchPick {
  return !!e && typeof (e as MatchPick).a === "number";
}

function entryTime(e: MatchEntry): number {
  return isPick(e) ? e.at : e.cleared;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function isPositiveTime(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function isValidKey(k: string): boolean {
  return k.length > 0 && k.length <= KEY_MAX_CHARS && /^.+:\d+$/.test(k);
}

/** One row read defensively: null when it is not a valid pick or tombstone. */
function readEntry(v: unknown): MatchEntry | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if ("a" in o) {
    if (!isPositiveInt(o.a) || typeof o.t !== "string" || !isPositiveTime(o.at)) return null;
    const m = o.m === undefined || o.m === null ? null : o.m;
    if (m !== null && !isPositiveInt(m)) return null;
    return { a: o.a, m, t: o.t.slice(0, TITLE_MAX_CHARS), at: o.at };
  }
  if (isPositiveTime(o.cleared)) return { cleared: o.cleared };
  return null;
}

/** True when `x` should replace `y`: the later time wins; on a tie a clear
 *  wins, and of two picks the higher AniList id. */
function newer(x: MatchEntry, y: MatchEntry): boolean {
  const tx = entryTime(x), ty = entryTime(y);
  if (tx !== ty) return tx > ty;
  const px = isPick(x), py = isPick(y);
  if (px !== py) return !px;
  if (px && py) return x.a > y.a;
  return false;
}

/** Per-key newest-wins merge of two entry maps. */
export function mergeEntries(
  a: Record<string, MatchEntry>,
  b: Record<string, MatchEntry>,
): Record<string, MatchEntry> {
  const out: Record<string, MatchEntry> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    if (prev === undefined || newer(v, prev)) out[k] = v;
  }
  return out;
}

/** Drops expired tombstones, keeps the newest MAX_LIVE_PICKS picks, then
 *  enforces MAX_ENTRIES (tombstones first, then picks, each oldest first).
 *  Returns a new object. */
export function pruneEntries(e: Record<string, MatchEntry>, now: number): Record<string, MatchEntry> {
  let kept = Object.entries(e).filter(
    ([, v]) => isPick(v) || now - v.cleared < TOMBSTONE_TTL_MS,
  );
  const picks = kept.filter(([, v]) => isPick(v));
  if (picks.length > MAX_LIVE_PICKS) {
    picks.sort((x, y) => entryTime(x[1]) - entryTime(y[1]));
    const drop = new Set(picks.slice(0, picks.length - MAX_LIVE_PICKS).map(([k]) => k));
    kept = kept.filter(([k]) => !drop.has(k));
  }
  if (kept.length > MAX_ENTRIES) {
    kept.sort((x, y) => {
      const tx = !isPick(x[1]), ty = !isPick(y[1]);
      if (tx !== ty) return tx ? -1 : 1;
      return entryTime(x[1]) - entryTime(y[1]);
    });
    kept.splice(0, kept.length - MAX_ENTRIES);
  }
  return Object.fromEntries(kept);
}

/** Reads a stored or synced blob, dropping every row that does not validate. */
export function fromWire(v: unknown): Record<string, MatchEntry> {
  const out: Record<string, MatchEntry> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  const e = (v as { e?: unknown }).e;
  if (!e || typeof e !== "object" || Array.isArray(e)) return out;
  for (const [k, raw] of Object.entries(e as Record<string, unknown>)) {
    if (!isValidKey(k)) continue;
    const entry = readEntry(raw);
    if (entry) out[k] = entry;
  }
  return out;
}

export function toWire(e: Record<string, MatchEntry>): MatchWire {
  return { v: 1, e: { ...e } };
}

/** Same keys, and every entry equal field by field. */
export function sameEntries(x: Record<string, MatchEntry>, y: Record<string, MatchEntry>): boolean {
  const kx = Object.keys(x), ky = Object.keys(y);
  if (kx.length !== ky.length) return false;
  for (const k of kx) {
    const a = x[k], b = y[k];
    if (b === undefined) return false;
    if (isPick(a) !== isPick(b)) return false;
    if (isPick(a) && isPick(b)) {
      if (a.a !== b.a || a.m !== b.m || a.t !== b.t || a.at !== b.at) return false;
    } else if (entryTime(a) !== entryTime(b)) {
      return false;
    }
  }
  return true;
}
