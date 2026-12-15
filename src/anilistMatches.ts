// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// anilistMatches: the user's AniList "Fix match" picks, per account.
//
// A pick says "this title (and season) is this AniList entry". It is offered
// only where no exact source matched (spec
// docs/superpowers/specs/2026-12-08-anilist-title-match-and-fix-match-design.md)
// and is applied as the ref's `anilistId`, so every resolver honours it.
// "Use automatic match" writes a dated tombstone so the clear syncs.
//
// PER ACCOUNT like auto-bumped: `aura:anilist-matches:<scope>` in localStorage
// with an in-memory mirror, swapped by `setAnilistMatchesScope` (App's
// applySettingsScope). Synced as the `anilist-matches` namespace (sync.ts),
// backed up by userDataBackup.ts. Shape, merge and caps: anilistMatchWire.ts.
//
// Events: ANILIST_MATCHES_CHANGED_EVENT for a local edit or a backup restore
// that added something (sync pushes, a backup is scheduled; a restore MERGES,
// see mergeAnilistMatchesFromBackup), ANILIST_MATCHES_REHYDRATED_EVENT for a
// scope swap or a pull (UI refresh only, no push).
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from "react";
import { safeSetItem } from "./storageQuota";
import {
  fromWire, isPick, matchKey, mergeEntries, pruneEntries, sameEntries, splitMatchKey, toWire,
  TITLE_MAX_CHARS, type MatchEntry, type MatchPick, type MatchWire,
} from "./anilistMatchWire";

export type { MatchPick } from "./anilistMatchWire";

const STORAGE_KEY_PREFIX = "aura:anilist-matches:";
export const ANILIST_MATCHES_CHANGED_EVENT = "aura:anilist-matches-changed";
/** UI refresh with no cloud push (a scope swap, a pull). */
export const ANILIST_MATCHES_REHYDRATED_EVENT = "aura:anilist-matches-rehydrated";
/** Whether the active map reached localStorage (`{ scope, ok }`): sync.ts keeps
 *  the namespace's etag out of the stored etags while it did not. */
export const ANILIST_MATCHES_PERSIST_EVENT = "aura:anilist-matches-persist";

let _scope = "guest";
let _entries: Record<string, MatchEntry> = {};
let _hydrated = false;
let _version = 0;
/** anilistId -> key of its newest pick; rebuilt lazily per version. */
let _reverse: Map<number, string> | null = null;

export function anilistMatchesStorageKey(scope: string): string {
  return `${STORAGE_KEY_PREFIX}${scope || "guest"}`;
}

function loadFromStorage(scope: string): Record<string, MatchEntry> {
  try {
    const raw = localStorage.getItem(anilistMatchesStorageKey(scope));
    if (!raw) return {};
    return pruneEntries(fromWire(JSON.parse(raw)), Date.now());
  } catch {
    return {};
  }
}

function setEntries(next: Record<string, MatchEntry>): void {
  _entries = next;
  _reverse = null;
  _version++;
}

function ensureHydrated(): void {
  if (_hydrated) return;
  setEntries(loadFromStorage(_scope));
  _hydrated = true;
}

/** Writes the active map. Through safeSetItem, so a full origin first gives
 *  up its disposable caches. A write that still fails leaves the in-memory
 *  copy (and the cloud, once its push lands) holding what the stored copy
 *  lacks: sync.ts is told, and stops storing this namespace's etag until a
 *  write lands, so the next launch's pull merges the cloud copy back in. */
function persist(): void {
  let json: string;
  try { json = JSON.stringify(toWire(_entries)); } catch { return; }
  const ok = safeSetItem(anilistMatchesStorageKey(_scope), json);
  if (!ok) console.warn("[anilist] Fix match picks could not be saved locally; the cloud copy restores them");
  window.dispatchEvent(new CustomEvent(ANILIST_MATCHES_PERSIST_EVENT, { detail: { scope: _scope, ok } }));
}

function emit(push: boolean): void {
  window.dispatchEvent(new CustomEvent(push ? ANILIST_MATCHES_CHANGED_EVENT : ANILIST_MATCHES_REHYDRATED_EVENT));
}

/** Swap the active account scope. Called in applySettingsScope beside
 *  setAutoBumpedScope. */
export function setAnilistMatchesScope(scope: string): void {
  const next = scope || "guest";
  if (next === _scope && _hydrated) return;
  _scope = next;
  setEntries(loadFromStorage(next));
  _hydrated = true;
  emit(false);
}

/** The user's pick for this title and season, or null (none, or cleared). */
export function getAnilistPick(rootId: string, season: number | null): MatchPick | null {
  if (!rootId) return null;
  ensureHydrated();
  const e = _entries[matchKey(rootId, season)];
  return isPick(e) ? e : null;
}

/** `getAnilistPick` over the picks as they are now, for a send that waits
 *  before it decides: its push goes out under the account it was started for,
 *  and a sign-out or account switch meanwhile swaps the map. (Every change
 *  replaces the map, none edits it in place.) */
export function holdAnilistPicks(): typeof getAnilistPick {
  ensureHydrated();
  const held = _entries;
  return (rootId, season) => {
    const e = held[matchKey(rootId, season)];
    return isPick(e) ? e : null;
  };
}

/** The parts of a played or sent title a pick is looked up by. */
export interface PickTarget {
  id: string;
  series_id?: string | null;
  media_type?: string | null;
  season?: number | null;
  episode_num?: number | null;
}

const listsSeasons = (videos?: readonly { season?: number | null }[] | null): boolean =>
  !!videos?.some((v) => typeof v.season === "number");

/** The season a target's pick is keyed by; null is the title level (a movie,
 *  or the title itself rather than an episode). An episode's own season, else
 *  the one its IMDb-keyed id names (`tt..:S:E`), else 1 when `videos` (the
 *  title's episode list) has no season numbers at all: the Detail page is on
 *  season 1 there (EpisodesPanel's fallback) and saves the pick there.
 *  Undefined when nothing names the season: the list has season numbers, so
 *  the episode is an extra (season 0 on the Detail page), or it is missing or
 *  empty, so nobody can tell. Never season 1 then. */
export function pickSeasonOf(
  target: PickTarget,
  videos?: readonly { season?: number | null }[] | null,
): number | null | undefined {
  if ((target.media_type ?? "").toLowerCase() === "movie") return null;
  if (Number.isFinite(target.season as number)) return target.season as number;
  const inId = /^tt\d+:(\d+):\d+$/.exec(target.id);
  if (inId) return Number(inId[1]);
  const isEpisode = Number.isFinite(target.episode_num as number)
    || (!!target.series_id && target.series_id !== target.id);
  if (!isEpisode) return null;
  return videos?.length && !listsSeasons(videos) ? 1 : undefined;
}

/** The user's pick for what is playing or being sent: the ONE read of the live
 *  stamp (App), the sends (pickSend.ts) and the skip paths (`skipCourPick`).
 *  Its season's pick (`pickSeasonOf`); with no season sent, the title-level one
 *  after it unless `videos` has season numbers, as Queue sync reads them
 *  (listSync.ts): the Detail page neither shows nor clears a title-level pick
 *  there. So with no list an episode with no season reads the title level only.
 *  Specials (season 0) never take a pick: season 0 is the title-level key, so a
 *  special's number would go to the main entry. `read`: `holdAnilistPicks`. */
export function getTargetPick(
  target: PickTarget,
  videos?: readonly { season?: number | null }[] | null,
  read: typeof getAnilistPick = getAnilistPick,
): MatchPick | null {
  const root = target.series_id ?? target.id;
  const season = pickSeasonOf(target, videos);
  if (season === 0) return null;
  if (season === null) return read(root, null);
  return (season !== undefined ? read(root, season) : null)
    ?? (Number.isFinite(target.season as number) || listsSeasons(videos) ? null : read(root, null));
}

/** A time later than this key's current entry, so a pick or clear made right
 *  after another one always wins the merge. */
function nextTime(key: string): number {
  const prev = _entries[key];
  const prevAt = prev ? (isPick(prev) ? prev.at : prev.cleared) : 0;
  return Math.max(Date.now(), prevAt + 1);
}

function writeEntry(key: string, entry: MatchEntry): void {
  setEntries(pruneEntries({ ..._entries, [key]: entry }, Date.now()));
  persist();
  emit(true);
}

/** Save the user's pick for this title and season. */
export function setAnilistPick(
  rootId: string,
  season: number | null,
  pick: { anilistId: number; malId: number | null; title: string },
): void {
  if (!rootId || !Number.isInteger(pick.anilistId) || pick.anilistId <= 0) return;
  ensureHydrated();
  const key = matchKey(rootId, season);
  const m = pick.malId != null && Number.isInteger(pick.malId) && pick.malId > 0 ? pick.malId : null;
  const t = String(pick.title ?? "").slice(0, TITLE_MAX_CHARS);
  const prev = _entries[key];
  if (isPick(prev) && prev.a === pick.anilistId && prev.m === m && prev.t === t) return;
  writeEntry(key, { a: pick.anilistId, m, t, at: nextTime(key) });
}

/** "Use automatic match": replaces the pick with a dated tombstone. */
export function clearAnilistPick(rootId: string, season: number | null): void {
  if (!rootId) return;
  ensureHydrated();
  const key = matchKey(rootId, season);
  if (!isPick(_entries[key])) return;
  writeEntry(key, { cleared: nextTime(key) });
}

/** Which title and season the user matched to this AniList entry (the newest
 *  pick naming it), for list import. */
export function findPickByAnilistId(anilistId: number): { rootId: string; season: number } | null {
  ensureHydrated();
  if (!_reverse) {
    const rev = new Map<number, string>();
    const at = new Map<number, number>();
    for (const [k, e] of Object.entries(_entries)) {
      if (!isPick(e)) continue;
      if ((at.get(e.a) ?? -1) < e.at) {
        rev.set(e.a, k);
        at.set(e.a, e.at);
      }
    }
    _reverse = rev;
  }
  const key = _reverse.get(anilistId);
  return key ? splitMatchKey(key) : null;
}

export function subscribeAnilistMatches(fn: () => void): () => void {
  window.addEventListener(ANILIST_MATCHES_CHANGED_EVENT, fn);
  window.addEventListener(ANILIST_MATCHES_REHYDRATED_EVENT, fn);
  return () => {
    window.removeEventListener(ANILIST_MATCHES_CHANGED_EVENT, fn);
    window.removeEventListener(ANILIST_MATCHES_REHYDRATED_EVENT, fn);
  };
}

/** Moves on every change to the active map (useSyncExternalStore snapshot). */
export function getAnilistMatchesVersion(): number {
  ensureHydrated();
  return _version;
}

/** The pick for this title and season, re-rendering when the store changes. */
export function useAnilistPick(rootId: string | null, season: number | null): MatchPick | null {
  useSyncExternalStore(subscribeAnilistMatches, getAnilistMatchesVersion);
  return rootId ? getAnilistPick(rootId, season) : null;
}

/** The account scope the active map belongs to (listSync tells a scope swap
 *  from a cleared pick with it). */
export function getAnilistMatchesScope(): string {
  ensureHydrated();
  return _scope;
}

/** The active account's map in its cloud shape (sync.ts readLocal). */
export function getAnilistMatchesWire(): MatchWire {
  ensureHydrated();
  return toWire(_entries);
}

/** Applies a merged cloud blob (sync.ts writeLocal). It is merged once more
 *  with the live map, so a pick made while the pull was in flight survives.
 *  Pushes when asked to (the merge differs from the cloud copy) or when that
 *  second merge kept something the incoming blob lacks. */
export function replaceAnilistMatchesFromWire(v: unknown, opts: { push: boolean }): void {
  ensureHydrated();
  const now = Date.now();
  const incoming = pruneEntries(fromWire(v), now);
  const next = pruneEntries(mergeEntries(_entries, incoming), now);
  const push = opts.push || !sameEntries(next, incoming);
  setEntries(next);
  persist();
  emit(push);
}

/** Folds a backup snapshot's picks into the live map (a restore). MERGES,
 *  never replaces: newest entry per key wins, as in a pull, so a restore can
 *  bring back a pick the live map lost but never drops one made after the
 *  snapshot. Replacing would also leave the cloud etag valid, so the next
 *  pull would answer 304 and the next push would publish the shrunken map
 *  over every pick the cloud held. `scope` is the snapshot's scope: a
 *  snapshot of another account is merged into that account's stored key and
 *  leaves the live map alone. When the merge changed the active map it emits
 *  the change event, so sync publishes the merged map with the usual
 *  If-Match (a superset of what it held) and a backup is scheduled. */
export function mergeAnilistMatchesFromBackup(v: unknown, scope: string): void {
  const target = scope || "guest";
  const now = Date.now();
  const incoming = pruneEntries(fromWire(v), now);
  if (Object.keys(incoming).length === 0) return;
  if (target !== _scope) {
    const stored = loadFromStorage(target);
    const merged = pruneEntries(mergeEntries(stored, incoming), now);
    if (sameEntries(merged, stored)) return;
    // Another account's stored map: nothing but this snapshot holds these
    // picks, so a full origin gives up its disposable caches first.
    let json: string;
    try { json = JSON.stringify(toWire(merged)); } catch { return; }
    if (!safeSetItem(anilistMatchesStorageKey(target), json)) {
      console.warn("[anilist] restored Fix match picks for another account could not be saved");
    }
    return;
  }
  ensureHydrated();
  const next = pruneEntries(mergeEntries(_entries, incoming), now);
  if (sameEntries(next, _entries)) return;
  setEntries(next);
  persist();
  emit(true);
}
