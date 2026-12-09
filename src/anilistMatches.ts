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
// Events: ANILIST_MATCHES_CHANGED_EVENT for a local edit (sync pushes, a
// backup is scheduled), ANILIST_MATCHES_REHYDRATED_EVENT for a scope swap, a
// pull or a restore (UI refresh only, no push).
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from "react";
import {
  fromWire, isPick, matchKey, mergeEntries, pruneEntries, sameEntries, splitMatchKey, toWire,
  TITLE_MAX_CHARS, type MatchEntry, type MatchPick, type MatchWire,
} from "./anilistMatchWire";

export type { MatchPick } from "./anilistMatchWire";

const STORAGE_KEY_PREFIX = "aura:anilist-matches:";
export const ANILIST_MATCHES_CHANGED_EVENT = "aura:anilist-matches-changed";
/** UI refresh with no cloud push (a scope swap, a pull, a restore). */
export const ANILIST_MATCHES_REHYDRATED_EVENT = "aura:anilist-matches-rehydrated";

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

function persist(): void {
  try {
    localStorage.setItem(anilistMatchesStorageKey(_scope), JSON.stringify(toWire(_entries)));
  } catch { /* quota / private mode: the in-memory copy still holds it */ }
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

/** Re-read the active scope from localStorage (after a backup restore wrote
 *  the key directly). */
export function reloadAnilistMatchesFromStorage(): void {
  setEntries(loadFromStorage(_scope));
  _hydrated = true;
  emit(false);
}
