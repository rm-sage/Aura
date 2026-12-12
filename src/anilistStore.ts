// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// anilistStore - the user's AniList list, read and written from Aura (data
// only, no UI). Spec: docs/superpowers/specs/2026-12-02-anilist-lists-ratings-favourites.md
//
// API
//   Reading
//     useAnilistTitle(ref | null)      -> AnilistTitleState
//         { state: "off"|"loading"|"unmatched"|"ready", entry, favourite,
//           candidates, scoreFormat, anilistId, season, multiSeason, title }
//         One title's list entry from the cached snapshot. Resolving a ref is
//         local (no AniList request), so a hover costs nothing. "off" also
//         covers "AniList could not be read" (the surface then shows nothing).
//     useAnilistMedia(anilistId | null) -> AnilistMediaState
//         { state: "off"|"loading"|"ready"|"error", media, scoreFormat }
//         The Detail block's `media` read (title naming the season,
//         isFavourite / isFavouriteBlocked, siteUrl, the entry). Cached per
//         id, LRU 50, TTL 3 min.
//     ensureAnilistSnapshot(force?)    -> Promise<AnilistSnapshot | null>
//     invalidateAnilistSnapshot()      marks the snapshot and every cached media
//                                      read stale (refetched when something is
//                                      watching them). listSync calls it after
//                                      a pass, and Rust's `anilist-list-changed`
//                                      (a scrobble saved progress) does too,
//                                      debounced 3 s
//     peekAnilistSnapshot()            the snapshot or null, no fetch
//   Writing (optimistic, rolled back on error, a danger toast naming the title,
//   never the error text; `signed_out` raises no toast: the Reconnect notice
//   already does)
//     setAnilistScore(anilistId, scoreRaw, statusIfNew, opts?) -> Promise<boolean>
//     setAnilistFavourite(anilistId, want, opts?)  -> Promise<boolean | null>
//                                      (the true state after the write, null
//                                      when it failed)
//     addAnilistEntry(anilistId, status: AnilistStatus, opts?)
//                                   -> Promise<"added" | "exists" | { error }>
//         The Detail hero's "Add to AniList" for a title with no entry (the
//         id is `useAnilistTitle(...).anilistId`, already season / split-part
//         resolved). Any of the six statuses (ANILIST_STATUSES). Never touches
//         an existing entry ("exists", an info toast names its status, caches
//         re-read). Private when "Keep new AniList entries private" is on. Not
//         Queue-owned: a Queue removal never deletes it (LIST_ENTRY_ADDED_EVENT,
//         listSync). `{ error: "signed_out" }` = not connected (no toast),
//         `{ error: "failed" }` = failed (toast raised).
//         setAnilistScore can still create an entry at the store level (its
//         `statusIfNew`, COMPLETED / CURRENT / PLANNING, is the new entry's
//         status), but the Detail dock offers SCORE only once the title is on
//         a list (list first, as on Simkl), so a first add goes through
//         addAnilistEntry.
//   Simkl (the score picker's mirror, and listSync's item builder)
//     simklItemFor(id, mediaType?, detail?) -> SimklItemRef | null
//     setSimklRating(item, rating 0..10, opts?) -> Promise<boolean>
//     getSimklStatus(items)             -> Promise<Map<key, { status?, rating? }>>
//   Score helpers (re-exported from the import-free anilistScore.ts)
//     rawToFormat, formatToRaw, formatScore, simklFromRaw, rawFromSimkl,
//     scoreFormatRange, statusLabel, normalizeScoreFormat, POINT3_LABELS
//
// Caches (all bounded): ONE snapshot (current scope, TTL 10 min, a failed
// fetch keeps the old one and backs off 2 min), the resolve cache (600 refs,
// TTL 1 h, refs asked within 50 ms are joined into one `resolve` call), the
// media cache (50 ids, TTL 3 min), the last Simkl rating sent per item (50,
// TTL 10 min). The snapshot and the media cache are dropped on a scope change,
// a sign-out and any `aura:scrobble-auth-changed` that may concern AniList (a
// reconnect can be a different AniList account under the same scope; an event
// whose `detail.service` names another service leaves them alone). A drop bumps
// the account generation, which the hooks' effects depend on, so a mounted
// surface fetches again on its own instead of sitting on "loading".
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { showAppToast } from "./AppToast";
import {
  getScrobbleConnections,
  subscribeScrobbleConnections,
  useScrobbleConnections,
} from "./scrobbleConn";
import {
  isAnilistStatus,
  normalizeScoreFormat,
  statusLabel as anilistStatusLabel,
  type AnilistStatus,
  type ScoreFormat,
} from "./anilistScore";
import { isAnimeMeta } from "./aiometadata";
import { pastStamp } from "./freshnessRules";
import { refreshSimklBudget, simklQuotaSentence, simklQuotaUntil } from "./simklBudget";
import type { MetaDetail } from "./types";

export {
  rawToFormat,
  formatToRaw,
  formatScore,
  simklFromRaw,
  rawFromSimkl,
  scoreFormatRange,
  statusLabel,
  normalizeScoreFormat,
  POINT3_LABELS,
  ANILIST_STATUSES,
  SCORE_FORMATS,
} from "./anilistScore";
export type { ScoreFormat, AnilistStatus } from "./anilistScore";
export { titleMatchHints } from "./titleMatchHints";
export type { TitleMatchHints } from "./titleMatchHints";

// ---------------------------------------------------------------------------
// Wire types (anilist_list / simkl_list, per the spec)
// ---------------------------------------------------------------------------

/** A title reference sent to `anilist_list`. */
export interface AnilistTitleRef {
  /** Caller's opaque key, echoed back. */
  key: string;
  /** Stremio meta id: "tt123", "kitsu:46474", "mal:5114", "anilist:21", "anidb:4563". */
  id: string;
  /** "movie" | "series" | "anime" | ... (movie disables season logic). */
  mediaType?: string;
  /** The Detail page's selected season; null = title level. */
  season?: number | null;
  /** Exact id from AIOMetadata videos (all videos of the season agree), or
   *  the user's Fix match pick (`pick`). */
  anilistId?: number | null;
  /** `anilistId` is the user's pick. Rust then still checks the season
   *  against Fribb: on a season split into cours the pick is ignored and the
   *  answer carries `cours` / `parts`, so the Detail page learns the split
   *  and drops the pick (`pickNeedsRust`). Part of the cache key. */
  pick?: boolean;
  /** The season's current / next episode. Only a season Fribb splits into
   *  several entries reads it (Slime Season 2 Part 1 / Part 2: it picks the
   *  cour, and Rust answers `cours` so the key follows the cour, never the
   *  episode); omitted, such a season has no single answer. */
  episode?: number | null;
  /** Strict title match hints (`titleMatchHints`), sent only for a title the
   *  match may judge (a movie, or a one-season series at title level or
   *  season 1). Rust reads them only after every exact source missed. Not
   *  part of the cache key (`anilistBaseKey`): hints never split the cache. */
  title?: string | null;
  /** The Aura year (first 4-digit year of `release_info`). */
  year?: number | null;
  /** The season's video count (series only). */
  episodes?: number | null;
}

/** What a hook caller passes: a ref without the key (the store keys it). */
export type AnilistRefInput = Omit<AnilistTitleRef, "key">;

export interface AnilistCandidate {
  anilistId: number;
  season: number | null;
  /** 1-based part of a season Fribb splits into cours (Slime Season 2 Part
   *  1 / Part 2); null for any other entry. */
  part: number | null;
  /** "title" for an answer of Rust's strict title match; absent for every
   *  exact source. */
  via?: "title";
  /** The title match's MyAnimeList id (title matches only). */
  malId?: number | null;
}

/** One cour of a split season (Rust `CourPart`, the resolve answer's
 *  `parts`): where its episode 1 sits in the season and its exact ids. A part
 *  is picked by sending `episode: offset + 1`. */
export interface CourPart {
  offset: number;
  anilistId: number | null;
  malId: number | null;
}

/** One list entry, as the snapshot carries it. `score100` is the raw 0..100
 *  score (0 = not rated); `updatedAt` is AniList's unix SECONDS. */
export interface AnilistEntry {
  mediaId: number;
  entryId: number;
  status: AnilistStatus;
  progress: number;
  episodes: number | null;
  score100: number;
  private: boolean;
  started: boolean;
  updatedAt: number;
}

export interface AnilistViewer {
  id: number;
  name: string;
  scoreFormat: ScoreFormat;
}

export interface AnilistSnapshot {
  scope: string;
  viewer: AnilistViewer;
  entries: Map<number, AnilistEntry>;
  favourites: Set<number>;
  fetchedAt: number;
}

/** The entry inside a `media` read. */
export interface AnilistMediaEntry {
  entryId: number;
  status: AnilistStatus;
  progress: number;
  score100: number;
  private: boolean;
  started: boolean;
}

/** One `media` read (the Detail block). `title` names the season
 *  ("Sousou no Frieren 2nd Season"). */
export interface AnilistMedia {
  id: number;
  title: string;
  format: string | null;
  episodes: number | null;
  season: string | null;
  seasonYear: number | null;
  status: string | null;
  isFavourite: boolean;
  isFavouriteBlocked: boolean;
  siteUrl: string | null;
  entry: AnilistMediaEntry | null;
}

/** `save_entry`'s answer. */
interface SavedEntry {
  id: number;
  status: string;
  progress: number;
  score100: number;
  private: boolean;
}

export type StatusIfNew = "COMPLETED" | "CURRENT" | "PLANNING";

/** Error strings `anilist_list` returns. */
export type AnilistListError =
  | "not_connected" | "signed_out" | "rate_limited" | "failed" | "blocked" | "too_many"
  | "not_ready" | "quota" | "unconfirmed" | "not_found";

function errCode(e: unknown): string {
  const s = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
  return s.trim();
}

// ---------------------------------------------------------------------------
// Parsing (defensive: a newer or older backend must not crash a surface)
// ---------------------------------------------------------------------------

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function parseEntry(raw: unknown): AnilistEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const mediaId = num(r.mediaId);
  if (mediaId <= 0 || !isAnilistStatus(r.status)) return null;
  return {
    mediaId,
    entryId: num(r.entryId),
    status: r.status,
    progress: num(r.progress),
    episodes: numOrNull(r.episodes),
    score100: num(r.score100),
    private: r.private === true,
    started: r.started === true,
    updatedAt: num(r.updatedAt),
  };
}

function parseMediaEntry(raw: unknown): AnilistMediaEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!isAnilistStatus(r.status)) return null;
  return {
    entryId: num(r.entryId),
    status: r.status,
    progress: num(r.progress),
    score100: num(r.score100),
    private: r.private === true,
    started: r.started === true,
  };
}

function parseMedia(raw: unknown): AnilistMedia | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = num(r.id);
  if (id <= 0) return null;
  return {
    id,
    title: typeof r.title === "string" ? r.title : "",
    format: strOrNull(r.format),
    episodes: numOrNull(r.episodes),
    season: strOrNull(r.season),
    seasonYear: numOrNull(r.seasonYear),
    status: strOrNull(r.status),
    isFavourite: r.isFavourite === true,
    isFavouriteBlocked: r.isFavouriteBlocked === true,
    siteUrl: strOrNull(r.siteUrl),
    entry: parseMediaEntry(r.entry),
  };
}

// ---------------------------------------------------------------------------
// Store plumbing: one version counter, one listener set
// ---------------------------------------------------------------------------

let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version += 1;
  for (const l of listeners) l();
}

let installed = false;
let lastScope: string | null = null;
let lastConnected = false;

/** Attach the connection and auth listeners once (module lifetime: a few
 *  bytes, like manualWatched's top-level listener). */
function ensureInstalled(): void {
  if (installed) return;
  installed = true;
  const onConn = () => {
    const c = getScrobbleConnections();
    if (c.scope !== lastScope || c.anilist !== lastConnected) {
      const wasConnected = lastConnected;
      lastScope = c.scope;
      lastConnected = c.anilist;
      dropAccountData();
      simklRatingSent.clear();
      // Newly connected: whoever is watching re-asks through their effects
      // (their deps include the connection and the account generation).
      if (wasConnected !== c.anilist || listeners.size > 0) emit();
    }
  };
  subscribeScrobbleConnections(onConn);
  onConn();
  window.addEventListener("aura:scrobble-auth-changed", (ev: Event) => {
    // Any auth change may be a different Simkl account: forget what was sent.
    simklRatingSent.clear();
    // An event that names another service does not touch AniList data. Every
    // dispatcher names its service (`{ service: "anilist" | "simkl" }`); one
    // with no detail is unknown and may be AniList, so it drops (the safe
    // direction).
    const detail = (ev as CustomEvent<unknown>).detail;
    const service = detail && typeof detail === "object"
      ? (detail as Record<string, unknown>).service
      : undefined;
    if (typeof service === "string" && service !== "anilist") return;
    dropAccountData();
    emit();
    // The hooks re-run through their `accountGen` dep; start the snapshot now
    // so a mounted surface leaves "loading" without waiting for a render.
    if (listeners.size > 0) void ensureAnilistSnapshot();
  });
  // Rust's scrobbler saved progress on AniList (the automatic end-of-playback
  // push, a History scrobble): it may have changed a status, a progress or
  // created an entry. Debounced, so a History bulk run costs one re-read at its
  // end rather than one per row (the reads share AniList's pacer).
  void listen("anilist-list-changed", () => {
    if (listChangedTimer) clearTimeout(listChangedTimer);
    listChangedTimer = setTimeout(() => {
      listChangedTimer = null;
      invalidateAnilistSnapshot();
    }, LIST_CHANGED_DEBOUNCE_MS);
  }).catch(() => {});
}

const LIST_CHANGED_DEBOUNCE_MS = 3_000;
let listChangedTimer: ReturnType<typeof setTimeout> | null = null;

function subscribeStore(cb: () => void): () => void {
  ensureInstalled();
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

const getVersion = () => version;

/** Subscribe outside React to any store change (a read landing, a failure,
 *  an account drop). The list freshness scheduler re-arms on it. */
export function subscribeAnilistStore(cb: () => void): () => void {
  return subscribeStore(cb);
}

/** The account generation, read during render so a drop re-runs the hooks'
 *  fetch effects (a drop always emits, so the read is fresh). */
function currentAccountGen(): number {
  return accountGen;
}

// ---------------------------------------------------------------------------
// Snapshot: ONE entry (the current scope)
// ---------------------------------------------------------------------------

const SNAPSHOT_TTL_MS = 10 * 60 * 1000;
const SNAPSHOT_BACKOFF_MS = 2 * 60 * 1000;

let snapshot: AnilistSnapshot | null = null;
let snapshotStale = false;
let snapshotInFlight: Promise<AnilistSnapshot | null> | null = null;
/** Bumped by every drop, so a fetch started for the previous account cannot
 *  land after it. */
let accountGen = 0;
let lastSnapshotFailAt = 0;
/** The last fetch failed and there is nothing to show. */
let snapshotFailed = false;
/** A failed read is asked again once the backoff has passed, while a surface
 *  watches (nothing else re-asks a mounted surface: its effects do not re-run,
 *  and an invalidation with no snapshot returns early). One timer at most. */
let snapshotRetryTimer: ReturnType<typeof setTimeout> | null = null;

function armSnapshotRetry(): void {
  if (snapshotRetryTimer) clearTimeout(snapshotRetryTimer);
  snapshotRetryTimer = null;
  if (listeners.size === 0) return;
  const gen = accountGen;
  snapshotRetryTimer = setTimeout(() => {
    snapshotRetryTimer = null;
    // Only while the failure still stands (a read that landed since reset
    // it) and something still watches; the next mount asks on its own.
    if (gen !== accountGen || lastSnapshotFailAt === 0 || listeners.size === 0) return;
    // Forced: the backoff has run, and a timer that fires a hair early must
    // not read as still inside it.
    void ensureAnilistSnapshot(true);
  }, SNAPSHOT_BACKOFF_MS);
}

function dropAccountData(): void {
  accountGen += 1;
  snapshot = null;
  snapshotStale = false;
  snapshotInFlight = null;
  lastSnapshotFailAt = 0;
  snapshotFailed = false;
  if (snapshotRetryTimer) { clearTimeout(snapshotRetryTimer); snapshotRetryTimer = null; }
  uncertainIds = new Set();
  carryRereads = 0;
  if (carryRereadTimer) { clearTimeout(carryRereadTimer); carryRereadTimer = null; }
  mediaCache.clear();
  mediaInFlight.clear();
  forcedMediaInFlight.clear();
  mediaFailAt.clear();
  forcedMediaFailAt.clear();
  // A write still out for the dropped account finds no marker of its own when
  // it ends (identity check), so it neither clears nor follows up a new one.
  favouriteBusy.clear();
  for (const t of favouriteSettleTimers.values()) clearTimeout(t);
  favouriteSettleTimers.clear();
}

// A read that was out while a write landed may carry the state from before the
// write (Rust paces the two independently: a read queued after the drop can
// reach AniList between setScore's read and its save). Such a read is never
// trusted over the write: the write's own state is kept, or it is read again.

/** What a write changed: the LIST ENTRY (a score, which may create the entry
 *  with a status) or only the favourite flag. A read that overlapped a write is
 *  overridden only in what that write changed. */
type WriteKind = "entry" | "favourite";

/** Bumped whenever a score or favourite write lands. */
let writeSeq = 0;
/** id -> the `writeSeq` of the last entry write and of the last favourite
 *  write that landed for it (0 = none). Bounded by MEDIA_CAP, oldest first. */
const writeSeqById = new Map<number, { entry: number; favourite: number }>();

function noteWriteLanded(anilistId: number, kind: WriteKind): void {
  writeSeq += 1;
  const prev = writeSeqById.get(anilistId) ?? { entry: 0, favourite: 0 };
  writeSeqById.delete(anilistId);
  writeSeqById.set(anilistId, { ...prev, [kind]: writeSeq });
  while (writeSeqById.size > MEDIA_CAP) {
    const oldest = writeSeqById.keys().next().value;
    if (oldest === undefined) break;
    writeSeqById.delete(oldest);
  }
}

/** A favourite write that is still out (sent, not answered). Reads only see a
 *  write once it has LANDED (`noteWriteLanded`), so a read that lands while
 *  one is out (queued before the click, answered first) carries AniList's
 *  pre-toggle flag; it keeps `shown` instead. */
interface FavouriteWriteOut {
  /** The account generation the write was sent for: a marker of an earlier
   *  account never holds a click of the current one. */
  gen: number;
  /** The state the heart shows now (the write's `want`, or the latest click
   *  waiting behind it). */
  shown: boolean;
  /** The latest state the user asked for while this write was out. */
  next?: boolean;
  /** The state shown before this write's optimistic apply (for a follow-up,
   *  the state the write before it landed): AniList's state as far as this
   *  side knows. Null when neither copy existed. A read that carries the flag
   *  of a write that landed while it was out records this as its flag, since
   *  the copy it carries it from already holds this write's unsent state. */
  base: boolean | null;
  /** A snapshot read (or a media read of this id) landed while this write was
   *  out and kept `shown` over its own flag. When the write fails, that read
   *  is made again (`rereadAfterFavouriteOverlap`): the rollback skips a copy
   *  a read replaced, so the unsent state would otherwise stay on screen. A
   *  write that lands applies its own answer to both copies instead. */
  snapshotOverlap: boolean;
  mediaOverlap: boolean;
  /** The latest such snapshot read: the copy it stored and the flag it read
   *  (before keeping `shown`; `base` when the flag was carried from the copy
   *  this write patched). A failed write puts that flag straight back into
   *  the copy while it is still the current snapshot, so the heart matches
   *  AniList even when the re-read fails too (rate limited, offline). */
  snapshotRead?: { snap: AnilistSnapshot; flag: boolean };
  /** The same for the latest such media read: its copy's `read` stamp and the
   *  flag it read. */
  mediaRead?: { read: number; flag: boolean };
}
/** Per-id serialization on this side too: one write per id at a time (Rust
 *  serializes as well, this just avoids the round trip). Holds an id only
 *  while its write is out (so at most a handful); cleared by an account drop. */
const favouriteBusy = new Map<number, FavouriteWriteOut>();

/** The current account's favourite write out for this id, if any. */
function favouriteOut(anilistId: number): FavouriteWriteOut | null {
  const w = favouriteBusy.get(anilistId);
  return w && w.gen === accountGen ? w : null;
}

/** Rust's hold after an unconfirmed favourite toggle (`FAV_UNKNOWN_TTL` in
 *  anilist_list.rs, 2 min) plus a margin: after it, a read is as fresh as
 *  AniList serves. */
const FAV_SETTLE_REREAD_MS = 2 * 60 * 1000 + 5 * 1000;
/** One re-read per id, armed after an `uncertain` answer or an `unconfirmed`
 *  error: nothing else reads the title again (a mounted Detail page fetches
 *  only on mount, the snapshot only after its TTL), so the heart would keep
 *  the rolled-back or guessed state long after the toggle settled. A newer
 *  write for the id clears it only when that write settles the title (a
 *  confirmed answer, or a settle of its own); a write that changed nothing
 *  keeps it. An account drop clears them all. Bounded by
 *  the ids toggled within the last couple of minutes. */
const favouriteSettleTimers = new Map<number, ReturnType<typeof setTimeout>>();

function clearFavouriteSettle(anilistId: number): void {
  const t = favouriteSettleTimers.get(anilistId);
  if (t) clearTimeout(t);
  favouriteSettleTimers.delete(anilistId);
}

function armFavouriteSettle(anilistId: number): void {
  clearFavouriteSettle(anilistId);
  const gen = accountGen;
  favouriteSettleTimers.set(anilistId, setTimeout(() => {
    favouriteSettleTimers.delete(anilistId);
    if (gen !== accountGen) return;
    if (snapshot) snapshotStale = true;
    const m = mediaCache.get(anilistId);
    if (m) mediaCache.set(anilistId, { ...m, ts: 0 });
    if (listeners.size === 0) return;
    void ensureAnilistSnapshot(true);
    void ensureAnilistMedia(anilistId, true);
  }, FAV_SETTLE_REREAD_MS));
}

interface LandedWrite {
  id: number;
  /** An entry write landed after the read started. */
  entry: boolean;
  /** A favourite write landed after the read started. */
  favourite: boolean;
}

/** Writes that landed after `since` (a read started at `since` may predate
 *  them), with what each id's writes changed. */
function writtenSince(since: number): LandedWrite[] {
  const out: LandedWrite[] = [];
  for (const [id, seq] of writeSeqById) {
    const entry = seq.entry > since;
    const favourite = seq.favourite > since;
    if (entry || favourite) out.push({ id, entry, favourite });
  }
  return out;
}

/** The writes for one id that landed after `since`. */
function writtenSinceFor(anilistId: number, since: number): LandedWrite | null {
  const seq = writeSeqById.get(anilistId);
  if (!seq) return null;
  const entry = seq.entry > since;
  const favourite = seq.favourite > since;
  return entry || favourite ? { id: anilistId, entry, favourite } : null;
}

/** Snapshot rows (ids) a read could not settle: a write for them landed while
 *  it was out and there was no earlier snapshot holding the write's state.
 *  A title showing one of them stays on "loading" until the forced re-read
 *  lands. Bounded by MEDIA_CAP (it only holds ids of `writeSeqById`). */
let uncertainIds = new Set<number>();
/** Forced re-reads in a row caused by a carry-over (reset by a read that
 *  carried nothing), so writes that keep landing mid-read cannot loop. */
let carryRereads = 0;
const CARRY_REREAD_MAX = 2;
/** Past the cap, the next settling read waits this long instead of chaining
 *  back to back; writes are user paced, so a beat later the read settles. */
const CARRY_REREAD_DELAY_MS = 5_000;
let carryRereadTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped by every invalidation, snapshot or not. A read compares it with the
 *  value it started with, so an invalidation that arrives while a read is out
 *  (a listSync or import write) is never cleared by that older read. */
let staleEpoch = 0;

/** A write landed after an account drop: the caches it would have patched are
 *  gone, and a read the hooks started since may predate it. Make the next read
 *  of this id (and the snapshot) go to AniList again. Nothing of the write is
 *  applied: the drop may have been a different account. */
function refetchAfterDroppedWrite(anilistId: number): void {
  if (snapshot) snapshotStale = true;
  const m = mediaCache.get(anilistId);
  if (m) mediaCache.set(anilistId, { ...m, ts: 0 });
  mediaFailAt.delete(anilistId);
  if (listeners.size === 0) return;
  // The snapshot held now (if any) predates the write: its row waits on the
  // read below, which settles `uncertainIds` whether it lands or fails.
  if (snapshot) uncertainIds.add(anilistId);
  // An in-flight read returns as is here, and reads again on its own when it
  // lands (it started before this write). Forced, so a failure backoff cannot
  // leave the row waiting.
  void ensureAnilistSnapshot(true);
  void ensureAnilistMedia(anilistId);
}

function parseSnapshot(raw: unknown, scope: string): AnilistSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const v = (r.viewer ?? {}) as Record<string, unknown>;
  const entries = new Map<number, AnilistEntry>();
  if (Array.isArray(r.entries)) {
    for (const e of r.entries) {
      const parsed = parseEntry(e);
      if (parsed) entries.set(parsed.mediaId, parsed);
    }
  }
  const favourites = new Set<number>();
  if (Array.isArray(r.favourites)) {
    for (const f of r.favourites) if (typeof f === "number" && f > 0) favourites.add(f);
  }
  return {
    scope,
    viewer: {
      id: num(v.id),
      name: typeof v.name === "string" ? v.name : "",
      scoreFormat: normalizeScoreFormat(v.scoreFormat),
    },
    entries,
    favourites,
    fetchedAt: Date.now(),
  };
}

/** When the list snapshot was last read (`fetchedAt`, wall clock, kept
 *  through an invalidation) and when a read last failed, 0 when the last
 *  read since succeeded or there is none (a held title's failed forced media
 *  read stands past a later list read: see below). Both 0 after an account
 *  drop. A
 *  stamp ahead of the present (the clock stepped back) reads 0 (`pastStamp`). */
export function anilistSnapshotFreshness(): { readAt: number; failedAt: number } {
  const now = Date.now();
  const readAt = pastStamp(snapshot?.fetchedAt ?? 0, now);
  const listFail = pastStamp(lastSnapshotFailAt, now);
  let failedAt = listFail > readAt ? listFail : 0;
  // A forced media read of a title on screen that failed counts too: the
  // Detail row shows that read's entry, so a list read must not read as "just
  // read" while it stands (the row would keep its old copy). It stands until
  // a read of THAT id lands or the id leaves the screen, so a list read that
  // landed after it does not end it: it then counts as still failing at that
  // read, and the 2 min retry runs from there.
  let mediaFail = 0;
  for (const id of mountedMedia.keys()) {
    const at = pastStamp(forcedMediaFailAt.get(id) ?? 0, now);
    if (at > mediaFail) mediaFail = at;
  }
  if (mediaFail > 0) failedAt = Math.max(failedAt, mediaFail, readAt + 1);
  return { readAt, failedAt };
}

/** The cached snapshot, fetched when missing or older than 10 min (or when
 *  `force`). One fetch at a time. Resolves null when AniList is not connected
 *  or nothing could be read; a failed refetch keeps the previous snapshot. */
export function ensureAnilistSnapshot(force = false): Promise<AnilistSnapshot | null> {
  ensureInstalled();
  const conn = getScrobbleConnections();
  if (!conn.anilist || conn.scope === "guest") return Promise.resolve(null);
  const scope = conn.scope;
  const now = Date.now();
  if (snapshot && snapshot.scope === scope && !force && !snapshotStale
      && now - snapshot.fetchedAt < SNAPSHOT_TTL_MS) {
    return Promise.resolve(snapshot);
  }
  if (snapshotInFlight) return snapshotInFlight;
  if (!force && now - lastSnapshotFailAt < SNAPSHOT_BACKOFF_MS) {
    return Promise.resolve(snapshot && snapshot.scope === scope ? snapshot : null);
  }
  const gen = accountGen;
  const startSeq = writeSeq;
  const startEpoch = staleEpoch;
  /** A write landed while this read was out: whatever was kept or taken for
   *  it is uncertain (the read may predate the write, or postdate it and hold
   *  newer state from elsewhere), so one forced re-read settles it. */
  let readAgain = false;
  const p = invoke<unknown>("anilist_list", { scope, action: { kind: "snapshot" } })
    .then((raw) => {
      if (gen !== accountGen) return null;
      const parsed = parseSnapshot(raw, scope);
      if (!parsed) throw new Error("failed");
      const written = writtenSince(startSeq);
      const uncertain = new Set<number>();
      /** Ids whose favourite flag was carried from `prev` (a favourite write
       *  landed while this read was out). */
      const carriedFav = new Set<number>();
      if (written.length > 0) {
        // Keep what those writes left in the snapshot being replaced (their
        // saved state), and ONLY what each write changed: a score write keeps
        // its list entry, a favourite write keeps only the favourite flag (it
        // saved no entry, so the read's entry stands, e.g. one a listSync
        // pass just created). With no such snapshot the write's state is
        // unknown here: the id waits on the re-read.
        const prev = snapshot && snapshot.scope === scope ? snapshot : null;
        for (const w of written) {
          // An id already uncertain (a write that landed across an account
          // drop) has no saved state in `prev` either.
          if (!prev || uncertainIds.has(w.id)) {
            uncertain.add(w.id);
            continue;
          }
          if (w.entry) {
            const e = prev.entries.get(w.id);
            if (e) parsed.entries.set(w.id, e);
            else parsed.entries.delete(w.id);
          }
          if (w.favourite) {
            if (prev.favourites.has(w.id)) parsed.favourites.add(w.id);
            else parsed.favourites.delete(w.id);
            carriedFav.add(w.id);
          }
        }
        if (carryRereads < CARRY_REREAD_MAX) {
          carryRereads += 1;
          readAgain = true;
        } else if (!carryRereadTimer) {
          // Writes keep landing mid-read: stop chaining back to back. The
          // uncertain ids keep waiting (never shown from a read that may
          // predate their write) and one read a beat later settles them.
          carryRereadTimer = setTimeout(() => {
            carryRereadTimer = null;
            carryRereads = 0;
            if (gen === accountGen && listeners.size > 0) void ensureAnilistSnapshot(true);
          }, CARRY_REREAD_DELAY_MS);
        }
      } else {
        carryRereads = 0;
      }
      // A favourite write still out: this read may predate it (Rust only
      // overlays a toggle once it has answered), so the heart keeps the state
      // it shows. A failed write reads it again (`snapshotOverlap`), not this
      // read: a write parked in the pacer would otherwise chain reads.
      for (const [id, out] of favouriteBusy) {
        if (out.gen !== gen) continue;
        // A flag carried from `prev` is this write's unsent state (it patched
        // `prev`), not AniList's: record the state from before it instead.
        const readFlag = parsed.favourites.has(id);
        out.snapshotRead = { snap: parsed, flag: carriedFav.has(id) ? out.base ?? readFlag : readFlag };
        if (out.shown) parsed.favourites.add(id);
        else parsed.favourites.delete(id);
        out.snapshotOverlap = true;
      }
      snapshot = parsed;
      const invalidatedMeanwhile = staleEpoch !== startEpoch;
      snapshotStale = written.length > 0 || invalidatedMeanwhile;
      if (invalidatedMeanwhile) readAgain = true;
      uncertainIds = uncertain;
      snapshotFailed = false;
      lastSnapshotFailAt = 0;
      return parsed;
    })
    .catch((e) => {
      if (gen !== accountGen) return null;
      lastSnapshotFailAt = Date.now();
      if (!snapshot) snapshotFailed = true;
      armSnapshotRetry();
      // Nothing better is coming: show what there is.
      uncertainIds = new Set();
      console.debug("[anilist] snapshot read failed:", errCode(e));
      return snapshot && snapshot.scope === scope ? snapshot : null;
    })
    .finally(() => {
      if (gen === accountGen) {
        snapshotInFlight = null;
        // Forced, so neither the TTL nor a failure backoff can skip it. With
        // no surface watching, the stale flag alone makes the next reader
        // fetch (its read lands or fails, and either settles `uncertainIds`).
        if (readAgain && listeners.size > 0) void ensureAnilistSnapshot(true);
        emit();
      }
    });
  snapshotInFlight = p;
  return p;
}

/** Mark the snapshot and every cached media read stale (something outside
 *  the store changed the list: a Queue sync pass, a scrobble). Surfaces that
 *  are watching refetch now; the rest refetch on their next read. */
export function invalidateAnilistSnapshot(): void {
  staleEpoch += 1;
  // The Detail block shows the media read's entry over the snapshot's, so a
  // snapshot-only invalidation never reached it.
  expireMedia();
  if (!snapshot) return;
  snapshotStale = true;
  if (listeners.size > 0) void ensureAnilistSnapshot();
}

export function peekAnilistSnapshot(): AnilistSnapshot | null {
  return snapshot;
}

// ---------------------------------------------------------------------------
// Resolve cache: refKey -> candidates (600, TTL 1 h), batched within 50 ms
// ---------------------------------------------------------------------------

const RESOLVE_CAP = 600;
const RESOLVE_TTL_MS = 60 * 60 * 1000;
/** A failed resolve is retried after this, not cached for the hour. */
const RESOLVE_FAIL_TTL_MS = 30 * 1000;
const RESOLVE_BATCH_MS = 50;
const RESOLVE_MAX_PER_CALL = 100;
/** No answer yet (`not_ready`): the id map is still loading, or a kitsu /
 *  mal / anidb ref's yuna.moe lookup failed. The refs still mounted are asked
 *  again after this, and their surfaces stay on "loading" meanwhile. Neither
 *  is ever cached as "not matched" or as failed. */
const RESOLVE_NOT_READY_RETRY_MS = 15 * 1000;
/** Once the map has been missing this long (wall clock, not a count of
 *  answers), the retry slows to RESOLVE_NOT_READY_SLOW_RETRY_MS. */
const RESOLVE_NOT_READY_SLOW_AFTER_MS = 2 * 60 * 1000;
const RESOLVE_NOT_READY_SLOW_RETRY_MS = 60 * 1000;
/** Once the map has been missing this long, a waiting surface shows nothing
 *  instead of a skeleton. Display only: nothing is cached, the retry keeps
 *  running while it is mounted, and the first answer brings it back. */
const RESOLVE_NOT_READY_QUIET_AFTER_MS = 5 * 60 * 1000;

interface ResolveEntry {
  candidates: AnilistCandidate[] | null; // null = the call failed
  ts: number;
  /** The answer was asked with title-match hints (or needed none: a local
   *  exact answer). A miss asked WITHOUT them (the hover card's title-level
   *  ref of a movie shares the Detail page's key) is asked again by a ref
   *  that carries hints, so a hint-less miss never hides a title match. */
  hinted: boolean;
}

const resolveCache = new Map<string, ResolveEntry>();
const resolvePending = new Map<string, AnilistTitleRef>();
const resolveInFlight = new Set<string>();
/** Hinted refs that arrived while a hint-less ask of the same key was in
 *  flight: asked once that answer lands, if it is a hint-less miss. Bounded
 *  by RESOLVE_CAP. */
const resolveHintedAfterFlight = new Map<string, AnilistTitleRef>();
let resolveTimer: number | null = null;
/** Refs answered `not_ready` and not answered since (bounded by RESOLVE_CAP).
 *  The retry timer asks again for the ones a surface still holds. */
const resolveRetry = new Map<string, AnilistTitleRef>();
let resolveRetryTimer: number | null = null;
/** When the current run of `not_ready` answers began (0 = the map answers). */
let notReadySince = 0;
/** When the last `not_ready` answer landed. */
let lastNotReadyAt = 0;
/** Ref keys a mounted `useAnilistTitle` holds, with a count per key (one per
 *  mounted hook, so bounded by what is on screen). */
const mountedRefs = new Map<string, number>();

function holdRef(key: string): () => void {
  mountedRefs.set(key, (mountedRefs.get(key) ?? 0) + 1);
  return () => {
    const n = (mountedRefs.get(key) ?? 1) - 1;
    if (n > 0) mountedRefs.set(key, n);
    else mountedRefs.delete(key);
  };
}

function armNotReadyRetry(now = false): void {
  if (now && resolveRetryTimer !== null) {
    window.clearTimeout(resolveRetryTimer);
    resolveRetryTimer = null;
  }
  if (resolveRetryTimer !== null || resolveRetry.size === 0) return;
  const waited = notReadySince > 0 ? Date.now() - notReadySince : 0;
  const delay = now
    ? 0
    : waited >= RESOLVE_NOT_READY_SLOW_AFTER_MS
      ? RESOLVE_NOT_READY_SLOW_RETRY_MS
      : RESOLVE_NOT_READY_RETRY_MS;
  resolveRetryTimer = window.setTimeout(() => {
    resolveRetryTimer = null;
    for (const [key, r] of [...resolveRetry]) {
      // Only refs a surface still holds: an unmounted one leaves the waiting
      // set and asks again through its own effect when it mounts. A held one
      // STAYS in the set while it is re-asked, so its real answer (when it
      // comes) is what tells `flushResolve` the map has loaded. A hinted ref is
      // not answered by a hint-less miss of its key (resolvedFor), so it keeps
      // being asked rather than sit on "loading" behind it.
      if (!mountedRefs.has(key) || resolvedFor(r, key)) {
        resolveRetry.delete(key);
        continue;
      }
      if (resolveInFlight.has(key) || resolvePending.has(key)) continue;
      resolvePending.set(key, r);
    }
    if (resolvePending.size > 0 && resolveTimer === null) {
      resolveTimer = window.setTimeout(() => { void flushResolve(); }, RESOLVE_BATCH_MS);
    }
  }, delay);
}

function scheduleNotReadyRetry(refs: AnilistTitleRef[]): void {
  const now = Date.now();
  // The clock of a run nobody waits on any more (the page closed before its
  // answer, so nothing reset it) is not this ref's: one page's deferred title
  // lookup would turn the next page quiet at once, minutes later. A run still
  // going, or one that met a not-ready answer a moment ago, keeps its clock.
  if (resolveRetry.size === 0 && now - lastNotReadyAt > RESOLVE_NOT_READY_SLOW_AFTER_MS) notReadySince = 0;
  lastNotReadyAt = now;
  if (notReadySince === 0) notReadySince = now;
  for (const r of refs) {
    resolveRetry.delete(r.key);
    resolveRetry.set(r.key, r);
    while (resolveRetry.size > RESOLVE_CAP) {
      const oldest = resolveRetry.keys().next().value;
      if (oldest === undefined) break;
      resolveRetry.delete(oldest);
    }
  }
  armNotReadyRetry();
}

/** Refs whose resolve FAILED (cached `null`) while a surface held them, with
 *  when each may be asked again (RESOLVE_FAIL_TTL_MS after its failure). A
 *  mounted surface's effects never re-run on their own, so without this the
 *  failure would stand for as long as the page stays open. Bounded by what is
 *  mounted (only held refs enter) and by RESOLVE_CAP. */
const resolveFailRetry = new Map<string, { ref: AnilistTitleRef; due: number }>();
let resolveFailTimer: number | null = null;

function armResolveFailRetry(): void {
  if (resolveFailTimer !== null || resolveFailRetry.size === 0) return;
  let due = Infinity;
  for (const e of resolveFailRetry.values()) if (e.due < due) due = e.due;
  resolveFailTimer = window.setTimeout(() => {
    resolveFailTimer = null;
    const now = Date.now();
    for (const [key, e] of [...resolveFailRetry]) {
      // Unmounted: it asks again through its own effect when it mounts.
      if (!mountedRefs.has(key)) { resolveFailRetry.delete(key); continue; }
      // Answered since (another surface asked): nothing to retry.
      const cached = resolveCache.get(key);
      if (cached && cached.candidates !== null) { resolveFailRetry.delete(key); continue; }
      // Not due yet (a later failure): the timer is re-armed for it below.
      if (e.due > now) continue;
      resolveFailRetry.delete(key);
      // Already being asked: its answer (or failure, which re-enters) settles it.
      if (resolveInFlight.has(key) || resolvePending.has(key)) continue;
      resolvePending.set(key, e.ref);
    }
    if (resolvePending.size > 0 && resolveTimer === null) {
      resolveTimer = window.setTimeout(() => { void flushResolve(); }, RESOLVE_BATCH_MS);
    }
    armResolveFailRetry();
  }, Math.max(0, due - Date.now()));
}

function scheduleResolveFailRetry(refs: AnilistTitleRef[]): void {
  const due = Date.now() + RESOLVE_FAIL_TTL_MS;
  for (const r of refs) {
    if (!mountedRefs.has(r.key)) continue;
    resolveFailRetry.delete(r.key);
    resolveFailRetry.set(r.key, { ref: r, due });
    while (resolveFailRetry.size > RESOLVE_CAP) {
      const oldest = resolveFailRetry.keys().next().value;
      if (oldest === undefined) break;
      resolveFailRetry.delete(oldest);
    }
  }
  armResolveFailRetry();
}

/** The map has been missing long enough that a surface still waiting for a
 *  resolve goes quiet (also while its retry is out, so it does not flicker). */
function notReadyQuiet(): boolean {
  return notReadySince > 0 && Date.now() - notReadySince >= RESOLVE_NOT_READY_QUIET_AFTER_MS;
}

/** Seasons Rust reported as split into cours (`cours`: the sorted Fribb
 *  episode offsets, Slime Season 2 is [0, 12]), by base key. Bounded like the
 *  resolve cache. Only these key by cour; every other ref ignores `episode`. */
const splitCours = new Map<string, number[]>();

/** A ref carries title-match hints (a title and a year: Rust needs both). */
function refHasHints(ref: AnilistRefInput): boolean {
  return typeof ref.title === "string" && ref.title.trim() !== ""
    && typeof ref.year === "number" && ref.year > 0;
}

/** A ref's key without its episode. The title-match hints (`title`, `year`,
 *  `episodes`) are deliberately NOT part of it: hints never split the cache
 *  (a hint-less miss is asked again by a hinted ref instead, `ResolveEntry`). */
function anilistBaseKey(ref: AnilistRefInput): string {
  const aid = ref.anilistId && ref.anilistId > 0 ? `${ref.anilistId}${ref.pick ? "p" : ""}` : "";
  const season = ref.season == null ? "t" : String(ref.season);
  return `${ref.id}|${(ref.mediaType ?? "").toLowerCase()}|${season}|${aid}`;
}

/** The cour suffix of a split season's episode: the last cour offset below
 *  it (Rust's `season_cour` rule), "-" before every cour. */
function courSuffix(cours: number[], episode: number): string {
  let pick: number | null = null;
  for (const o of cours) if (o < episode && (pick === null || o > pick)) pick = o;
  return `|c${pick === null ? "-" : pick}`;
}

/** The cache key for a ref: everything that changes the answer. The episode
 *  counts only for a season Rust has reported split, and then only through
 *  its cour, so watching an episode never re-keys an unsplit season and
 *  re-keys a split one only when the cour changes. */
export function anilistRefKey(ref: AnilistRefInput): string {
  const base = anilistBaseKey(ref);
  const cours = ref.episode != null && ref.episode > 0 ? splitCours.get(base) : undefined;
  return cours ? base + courSuffix(cours, ref.episode as number) : base;
}

/** The parts of a split season (Rust's `parts`), by base key, bounded with
 *  `splitCours`. What the Detail page's part switch labels and targets. */
const splitParts = new Map<string, CourPart[]>();

function noteSplitCours(base: string, cours: number[], parts: CourPart[] | null): void {
  splitCours.delete(base);
  splitCours.set(base, cours);
  splitParts.delete(base);
  if (parts) splitParts.set(base, parts);
  while (splitCours.size > RESOLVE_CAP) {
    const oldest = splitCours.keys().next().value;
    if (oldest === undefined) break;
    splitCours.delete(oldest);
    splitParts.delete(oldest);
  }
}

/** A resolve row's `parts`, or null when absent / malformed (fewer than two,
 *  or not in strictly rising offset order). */
export function parseCourParts(raw: unknown): CourPart[] | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const out: CourPart[] = [];
  for (const p of raw) {
    if (!p || typeof p !== "object") return null;
    const r = p as Record<string, unknown>;
    const offset = r.offset;
    if (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0) return null;
    if (out.length > 0 && offset <= out[out.length - 1].offset) return null;
    const aid = num(r.anilistId);
    const mid = num(r.malId);
    out.push({ offset, anilistId: aid > 0 ? aid : null, malId: mid > 0 ? mid : null });
  }
  return out;
}

/** A resolve row's `cours` (sorted offsets), or null when absent / malformed. */
function parseCours(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const out: number[] = [];
  for (const v of raw) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
    out.push(v);
  }
  return out.sort((a, b) => a - b);
}

/** A pick a split could concern (Rust's `pick_split_root`): a series on an
 *  IMDb id at title level or a season above 0. Rust answers it (it checks
 *  the season against Fribb), never `localCandidates`. */
function pickNeedsRust(ref: AnilistRefInput): boolean {
  return ref.pick === true
    && (ref.mediaType ?? "").toLowerCase() !== "movie"
    && ref.season !== 0
    && /^tt\d+/.test(ref.id.trim());
}

/** Exact answers that need no Rust call. */
function localCandidates(ref: AnilistRefInput): AnilistCandidate[] | null {
  if (pickNeedsRust(ref)) return null;
  if (ref.anilistId && ref.anilistId > 0) {
    return [{ anilistId: ref.anilistId, season: ref.season ?? null, part: null }];
  }
  const m = /^anilist:(\d+)$/i.exec(ref.id.trim());
  if (m) {
    const n = Number(m[1]);
    if (!(n > 0)) return [];
    // The same rule as Rust's `resolve_local_with`: an anime-database id names
    // the meta's ROOT (one cour), so it answers for the title or its first
    // season only. Any other season (Specials included) is a strict miss,
    // never the root's entry relabelled.
    if (ref.season != null && ref.season !== 1) return [];
    return [{ anilistId: n, season: null, part: null }];
  }
  return null;
}

function setResolved(key: string, candidates: AnilistCandidate[] | null, hinted = true): void {
  resolveCache.delete(key);
  resolveCache.set(key, { candidates, ts: Date.now(), hinted });
  while (resolveCache.size > RESOLVE_CAP) {
    const oldest = resolveCache.keys().next().value;
    if (oldest === undefined) break;
    resolveCache.delete(oldest);
  }
}

/** A title match just answered for `id`: every cached hint-less MISS of the
 *  same id at title level or season 1 with no exact id (the hover card's
 *  title-level ref and the Detail page's season-1 ref are separate keys) is
 *  made stale, so the next ask goes to Rust, which answers it from its title
 *  match cache (`by_root`) with no AniList request. Kept (stale) rather than
 *  deleted, so a surface showing it keeps its state until the re-ask lands. */
function staleHintlessMisses(id: string, except: string): void {
  for (const [key, e] of resolveCache) {
    if (key === except || e.hinted || !e.candidates || e.candidates.length !== 0) continue;
    const parts = key.split("|");
    if (parts.length < 4 || parts[0] !== id || parts[3] !== "") continue;
    if (parts[2] !== "t" && parts[2] !== "1") continue;
    e.ts = 0;
  }
}

function freshResolved(key: string): ResolveEntry | null {
  const e = resolveCache.get(key);
  if (!e) return null;
  const ttl = e.candidates === null ? RESOLVE_FAIL_TTL_MS : RESOLVE_TTL_MS;
  if (Date.now() - e.ts >= ttl) return null;
  return e;
}

function parseCandidates(raw: unknown): AnilistCandidate[] {
  if (!Array.isArray(raw)) return [];
  const out: AnilistCandidate[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const r = c as Record<string, unknown>;
    const id = num(r.anilistId);
    const part = num(r.part);
    if (!(id > 0)) continue;
    const cand: AnilistCandidate = { anilistId: id, season: numOrNull(r.season), part: part > 0 ? part : null };
    if (r.via === "title") {
      const mal = num(r.malId);
      cand.via = "title";
      cand.malId = mal > 0 ? mal : null;
    }
    out.push(cand);
  }
  return out;
}

async function flushResolve(): Promise<void> {
  resolveTimer = null;
  const conn = getScrobbleConnections();
  const batch = [...resolvePending.values()];
  resolvePending.clear();
  if (batch.length === 0) return;
  if (!conn.anilist || conn.scope === "guest") return;
  for (const r of batch) resolveInFlight.add(r.key);
  for (let i = 0; i < batch.length; i += RESOLVE_MAX_PER_CALL) {
    const refs = batch.slice(i, i + RESOLVE_MAX_PER_CALL);
    try {
      const res = await invoke<{ results?: unknown }>("anilist_list", {
        scope: conn.scope,
        action: { kind: "resolve", refs },
      });
      // Rust answers per ref: a ref that needs the id map while it is still
      // loading, or whose yuna.moe lookup failed (kitsu / mal / anidb refs),
      // comes back `{key, notReady: true}`; the rest of the batch is answered
      // as usual.
      const answered = new Set<string>();
      const notReady: AnilistTitleRef[] = [];
      /** A ref that was waiting on the map got a real answer: the map loaded. */
      let mapAnswered = false;
      const byKey = new Map(refs.map((r) => [r.key, r]));
      if (Array.isArray(res?.results)) {
        for (const row of res.results) {
          if (!row || typeof row !== "object") continue;
          const r = row as Record<string, unknown>;
          if (typeof r.key !== "string") continue;
          answered.add(r.key);
          if (r.notReady === true) {
            // Not a miss and not a failure: nothing is cached (the surface
            // stays on "loading") and it is asked again while held.
            const ref = byKey.get(r.key);
            if (ref) notReady.push(ref);
            continue;
          }
          if (resolveRetry.has(r.key)) mapAnswered = true;
          // A split season: from now on its refs key by cour, and this answer
          // (for the ref's episode) is stored under that cour's key.
          const cours = parseCours(r.cours);
          const sent = byKey.get(r.key);
          let storeKey = r.key;
          if (cours && sent) {
            const base = anilistBaseKey(sent);
            noteSplitCours(base, cours, parseCourParts(r.parts));
            storeKey = anilistRefKey(sent);
          }
          const candidates = parseCandidates(r.candidates);
          setResolved(storeKey, candidates, sent ? refHasHints(sent) : false);
          resolveRetry.delete(r.key);
          if (sent && candidates.some((c) => c.via === "title")) staleHintlessMisses(sent.id, storeKey);
        }
      }
      for (const r of refs) {
        if (answered.has(r.key)) continue;
        setResolved(r.key, [], refHasHints(r));
        resolveRetry.delete(r.key);
      }
      if (notReady.length > 0) {
        // The clock keeps running: a batch that still met the loading map
        // never resets it, whatever else it answered.
        scheduleNotReadyRetry(notReady);
      } else if (mapAnswered && notReadySince !== 0) {
        // Only a ref that WAITED on the map, answered for real, says the map
        // loaded (a kitsu-only batch says nothing about it). Nothing reads as
        // quiet any more, and whatever still waits is asked now rather than
        // at the next (up to 60 s) retry.
        notReadySince = 0;
        armNotReadyRetry(true);
      }
    } catch (e) {
      const code = errCode(e);
      console.debug("[anilist] resolve failed:", code);
      // The id map is still loading: not a miss and not a failure. Nothing is
      // cached (the surface stays on "loading") and the refs are asked again
      // while a surface holds them.
      if (code === "not_ready") scheduleNotReadyRetry(refs);
      else {
        for (const r of refs) {
          setResolved(r.key, null);
          resolveRetry.delete(r.key);
        }
        // A surface still showing one of these asks again once the fail TTL
        // has run, rather than staying "Unavailable" until it is reopened.
        scheduleResolveFailRetry(refs);
      }
    } finally {
      for (const r of refs) resolveInFlight.delete(r.key);
    }
  }
  emit();
  // Hinted refs that waited on a hint-less ask of their key: asked now if
  // that answer was a hint-less miss (requestResolve decides).
  if (resolveHintedAfterFlight.size > 0) {
    const waiting = [...resolveHintedAfterFlight];
    resolveHintedAfterFlight.clear();
    for (const [key, r] of waiting) {
      if (!resolveInFlight.has(key)) requestResolve(r);
      else resolveHintedAfterFlight.set(key, r);
    }
  }
}

/** A cached answer that still stands for this ref: anything but a miss asked
 *  without hints, when this ref carries them. */
function resolvedFor(ref: AnilistRefInput, key: string): boolean {
  const e = freshResolved(key);
  if (!e) return false;
  return e.hinted || !(e.candidates && e.candidates.length === 0) || !refHasHints(ref);
}

/** The wire form of a ref (only the fields it sets). */
function wireRef(key: string, ref: AnilistRefInput): AnilistTitleRef {
  const hinted = refHasHints(ref);
  return {
    key,
    id: ref.id,
    ...(ref.mediaType ? { mediaType: ref.mediaType } : {}),
    season: ref.season ?? null,
    ...(ref.anilistId && ref.anilistId > 0 ? { anilistId: ref.anilistId } : {}),
    ...(ref.pick && ref.anilistId && ref.anilistId > 0 ? { pick: true } : {}),
    ...(ref.episode != null && ref.episode > 0 ? { episode: ref.episode } : {}),
    ...(hinted ? { title: (ref.title as string).trim(), year: ref.year as number } : {}),
    ...(hinted && ref.episodes != null && ref.episodes > 0 ? { episodes: ref.episodes } : {}),
  };
}

function requestResolve(ref: AnilistRefInput): void {
  const key = anilistRefKey(ref);
  if (resolvedFor(ref, key)) return;
  const local = localCandidates(ref);
  if (local) {
    setResolved(key, local);
    emit();
    return;
  }
  if (resolveInFlight.has(key)) {
    // A hint-less ask of the same key is out: this one goes once it lands.
    if (refHasHints(ref)) {
      resolveHintedAfterFlight.delete(key);
      resolveHintedAfterFlight.set(key, wireRef(key, ref));
      while (resolveHintedAfterFlight.size > RESOLVE_CAP) {
        const oldest = resolveHintedAfterFlight.keys().next().value;
        if (oldest === undefined) break;
        resolveHintedAfterFlight.delete(oldest);
      }
    }
    return;
  }
  const pending = resolvePending.get(key);
  // A queued hint-less ask is upgraded to carry the hints (same key, same
  // exact answer; only the title match reads them).
  if (pending && (refHasHints(pending) || !refHasHints(ref))) return;
  resolvePending.set(key, wireRef(key, ref));
  if (resolveTimer === null) {
    resolveTimer = window.setTimeout(() => { void flushResolve(); }, RESOLVE_BATCH_MS);
  }
}

// ---------------------------------------------------------------------------
// useAnilistTitle
// ---------------------------------------------------------------------------

export interface AnilistTitleState {
  state: "off" | "loading" | "unmatched" | "ready";
  /** The shown entry (null = not on the list). For several candidates (a
   *  title-level series) it is the one updated most recently. */
  entry: AnilistEntry | null;
  favourite: boolean;
  candidates: AnilistCandidate[];
  scoreFormat: ScoreFormat;
  /** The AniList id the shown state belongs to (the entry's, else the lowest
   *  season's candidate). Null unless ready. */
  anilistId: number | null;
  /** The shown candidate's season, for a label ("S2"). */
  season: number | null;
  /** The shown candidate's part of a split season ("S2 · P2"), else null. */
  part: number | null;
  /** More than one candidate: label the season. */
  multiSeason: boolean;
  /** The ref's season is split into cours: each part's offset and exact ids
   *  (the Detail page's part switch). Null for any other season. */
  parts: CourPart[] | null;
  /** How the shown candidate was matched: an exact source, or Rust's strict
   *  title match ("title"). The store never answers "pick": a user's pick
   *  reaches it as the ref's `anilistId` (an exact answer), and the Detail
   *  rows, which know they sent one, label it themselves. */
  matchVia: "exact" | "title" | "pick";
  /** The state shown is the last ready one of the same title / season, held
   *  while a re-keyed ref (a cour or part switch) resolves: show it, but write
   *  nothing against it (it may be the previous part's entry). */
  pending?: boolean;
}

const OFF_TITLE: AnilistTitleState = {
  state: "off", entry: null, favourite: false, candidates: [],
  scoreFormat: "POINT_100", anilistId: null, season: null, part: null, multiSeason: false, parts: null,
  matchVia: "exact",
};
const LOADING_TITLE: AnilistTitleState = { ...OFF_TITLE, state: "loading" };

/** The candidate a write or an empty state targets: the lowest season (planning
 *  a series is its first season), title-level rows (no season) first. */
function primaryCandidate(cands: AnilistCandidate[]): AnilistCandidate | null {
  let best: AnilistCandidate | null = null;
  for (const c of cands) {
    if (!best) { best = c; continue; }
    const a = c.season ?? -1;
    const b = best.season ?? -1;
    if (a < b) best = c;
  }
  return best;
}

function computeTitle(ref: AnilistRefInput | null): AnilistTitleState {
  if (!ref) return OFF_TITLE;
  const conn = getScrobbleConnections();
  if (!conn.anilist || conn.scope === "guest") return OFF_TITLE;
  const cached = freshResolved(anilistRefKey(ref)) ?? resolveCache.get(anilistRefKey(ref)) ?? null;
  // A miss asked WITHOUT hints does not stand for a ref that carries them
  // (resolvedFor): its hinted re-ask is pending, so it reads as no answer yet
  // (loading, or quiet while the map is missing), never as "unmatched". A
  // notReady answer to that re-ask (over the lookup cap, a failed lookup's
  // backoff) caches nothing, so the stale miss would otherwise stay on screen
  // as a miss through every retry.
  const resolved = cached && !cached.hinted && cached.candidates !== null
    && cached.candidates.length === 0 && refHasHints(ref)
    ? null
    : cached;
  if (resolved && resolved.candidates === null) return OFF_TITLE;
  const snap = snapshot && snapshot.scope === conn.scope ? snapshot : null;
  if (!resolved || !snap) {
    if (!snap && snapshotFailed && !snapshotInFlight) return OFF_TITLE;
    // The id map has been missing for minutes: show nothing rather than a
    // skeleton (nothing cached; the retry brings the answer when it loads).
    // Only a ref that is itself waiting on the map (a kitsu ref asked
    // meanwhile needs no map and keeps its skeleton until it is answered).
    if (!resolved && resolveRetry.has(anilistRefKey(ref)) && notReadyQuiet()) return OFF_TITLE;
    return LOADING_TITLE;
  }
  const candidates = resolved.candidates ?? [];
  const scoreFormat = snap.viewer.scoreFormat;
  if (candidates.length === 0) {
    return { ...OFF_TITLE, state: "unmatched", scoreFormat, parts: splitParts.get(anilistBaseKey(ref)) ?? null };
  }
  let shown: AnilistCandidate | null = null;
  let entry: AnilistEntry | null = null;
  for (const c of candidates) {
    const e = snap.entries.get(c.anilistId);
    if (e && (!entry || e.updatedAt > entry.updatedAt)) { entry = e; shown = c; }
  }
  // A write for one of these landed during the read that brought this
  // snapshot, with no earlier state to keep: the forced re-read settles it,
  // so the surface waits rather than show a value the write may have changed.
  if (uncertainIds.size > 0 && candidates.some((c) => uncertainIds.has(c.anilistId))) {
    return LOADING_TITLE;
  }
  if (!shown) shown = primaryCandidate(candidates);
  const anilistId = shown?.anilistId ?? null;
  return {
    state: "ready",
    entry,
    favourite: anilistId != null && snap.favourites.has(anilistId),
    candidates,
    scoreFormat,
    anilistId,
    season: shown?.season ?? null,
    part: shown?.part ?? null,
    multiSeason: candidates.length > 1,
    parts: splitParts.get(anilistBaseKey(ref)) ?? null,
    matchVia: shown?.via === "title" ? "title" : "exact",
  };
}

/** The user's AniList state for one title. Pass null to get "off". The ref's
 *  `season: null` asks at title level (the hover card, the Queue); the Detail
 *  page passes its selected season and the season's shared `anilist_id`. */
export function useAnilistTitle(ref: AnilistRefInput | null): AnilistTitleState {
  // Reads module-level store state during render (computeTitle, the account
  // gen) and re-renders only through the store version: the React Compiler
  // trial (AURA_REACT_COMPILER=1) would cache those reads on the hook's
  // arguments alone and drop the version, so this hook opts out.
  "use no memo";
  const conn = useScrobbleConnections();
  const v = useSyncExternalStore(subscribeStore, getVersion, getVersion);
  const key = ref ? anilistRefKey(ref) : null;
  const refRef = useRef(ref);
  refRef.current = ref;
  const live = conn.anilist && conn.scope !== "guest";
  // The hints are not part of the key, and they can arrive after the first
  // answer (a second addon supplies the episodes): a hint-less miss is then
  // asked again with them (resolvedFor).
  const hinted = ref ? refHasHints(ref) : false;
  // A drop (an auth change) bumps this, so the fetch below runs again.
  const gen = currentAccountGen();
  // Held while mounted, so a `not_ready` answer is asked again for it (and
  // only for it) until the id map loads.
  useEffect(() => {
    if (!key || !live) return;
    return holdRef(key);
  }, [key, live]);
  useEffect(() => {
    const r = refRef.current;
    if (!key || !r || !live) return;
    void ensureAnilistSnapshot();
    requestResolve(r);
  }, [key, live, conn.scope, gen, hinted]);
  // `v` is the store version; the ref itself is captured by its key and hints.
  const computed = useMemo(() => computeTitle(refRef.current), [v, key, live, conn.scope, hinted]);
  // A split season moving to its next cour re-keys the ref: keep showing the
  // last ready state of the same title / season while the new key resolves,
  // so the block never drops to a skeleton between cours. Only across a KEY
  // change: a same-key "loading" (a write the forced re-read must settle)
  // still shows as loading.
  const base = ref ? anilistBaseKey(ref) : null;
  const lastReady = useRef<{
    base: string;
    key: string;
    state: AnilistTitleState;
    /** `state` flagged pending, built once per hold (a stable object). */
    pending?: AnilistTitleState;
  } | null>(null);
  if (computed.state === "ready" && base && key) {
    if (lastReady.current?.state !== computed) lastReady.current = { base, key, state: computed };
  } else if (computed.state === "loading") {
    const held = lastReady.current;
    if (held && held.base === base && held.key !== key) {
      held.pending ??= { ...held.state, pending: true };
      return held.pending;
    }
  } else {
    lastReady.current = null;
  }
  return computed;
}

// ---------------------------------------------------------------------------
// Media cache: id -> media (LRU 50, TTL 3 min)
// ---------------------------------------------------------------------------

const MEDIA_CAP = 50;
const MEDIA_TTL_MS = 3 * 60 * 1000;
const MEDIA_FAIL_BACKOFF_MS = 30 * 1000;

/** `read` stamps the AniList read a value came from (a write's optimistic or
 *  saved state copies it), so a failed write rolls back only when no newer read
 *  has replaced the value it patched. */
const mediaCache = new Map<number, { media: AnilistMedia; ts: number; read: number }>();
const mediaInFlight = new Map<number, Promise<AnilistMedia | null>>();
/** The ids whose read in `mediaInFlight` was FORCED. A forced caller never
 *  joins an unforced read: that read's failure would not stamp
 *  `forcedMediaFailAt`, so a check's held-id re-read could fail unseen. */
const forcedMediaInFlight = new Set<number>();
const mediaFailAt = new Map<number, number>();
/** When a FORCED media read of an id last failed (a check's or an
 *  invalidation's re-read: the shown copy is now known to be behind), until a
 *  read of that id lands (a list read does not end it). Folded into
 *  `anilistSnapshotFreshness` for the ids on screen. A "not_found" answer
 *  (AniList has no such title) is never recorded: it is not an outage. Bounded
 *  like `mediaFailAt`. */
const forcedMediaFailAt = new Map<number, number>();
/** Bumped by every media read that lands (the `read` stamp above). */
let mediaReadSeq = 0;
/** Bumped by every invalidation: a media read that was out when one arrived
 *  may predate the change it announced, so it is kept as stale and read again. */
let mediaEpoch = 0;
/** Ids a mounted `useAnilistMedia` shows, with a count per id (bounded by what
 *  is on screen): an invalidation reads these again at once. */
const mountedMedia = new Map<number, number>();

function holdMedia(id: number): () => void {
  mountedMedia.set(id, (mountedMedia.get(id) ?? 0) + 1);
  return () => {
    const n = (mountedMedia.get(id) ?? 1) - 1;
    if (n > 0) mountedMedia.set(id, n);
    else {
      mountedMedia.delete(id);
      // Its failure no longer speaks for what is shown: the ring re-reads.
      if (forcedMediaFailAt.has(id)) emit();
    }
  };
}

/** The AniList ids a mounted `useAnilistMedia` shows (what a forced re-check
 *  re-reads through `ensureAnilistMedia(id, true)`). */
export function heldAnilistMediaIds(): number[] {
  return [...mountedMedia.keys()];
}

/** Every cached media read goes stale (the copy is still shown until its
 *  re-read lands); the ones on screen are read again now. */
function expireMedia(): void {
  mediaEpoch += 1;
  for (const [id, m] of mediaCache) mediaCache.set(id, { ...m, ts: 0 });
  for (const id of mountedMedia.keys()) void ensureAnilistMedia(id, true);
}

function putMedia(media: AnilistMedia, ts = Date.now()): void {
  mediaReadSeq += 1;
  mediaCache.delete(media.id);
  mediaCache.set(media.id, { media, ts, read: mediaReadSeq });
  while (mediaCache.size > MEDIA_CAP) {
    const oldest = mediaCache.keys().next().value;
    if (oldest === undefined) break;
    mediaCache.delete(oldest);
  }
}

function touchMedia(id: number): AnilistMedia | null {
  const hit = mediaCache.get(id);
  if (!hit) return null;
  mediaCache.delete(id);
  mediaCache.set(id, hit);
  return hit.media;
}

/** Fetch (or reuse) one `media` read. */
export function ensureAnilistMedia(anilistId: number, force = false): Promise<AnilistMedia | null> {
  ensureInstalled();
  const conn = getScrobbleConnections();
  if (!conn.anilist || conn.scope === "guest" || !(anilistId > 0)) return Promise.resolve(null);
  const hit = mediaCache.get(anilistId);
  if (hit && !force && Date.now() - hit.ts < MEDIA_TTL_MS) return Promise.resolve(hit.media);
  const inflight = mediaInFlight.get(anilistId);
  if (inflight) {
    if (!force || forcedMediaInFlight.has(anilistId)) return inflight;
    // An unforced read is out: let it land, then send the forced one (it
    // joins any forced read another caller started meanwhile).
    const chainGen = accountGen;
    return inflight.then(() => (chainGen === accountGen ? ensureAnilistMedia(anilistId, true) : null));
  }
  const failAt = mediaFailAt.get(anilistId) ?? 0;
  if (!force && Date.now() - failAt < MEDIA_FAIL_BACKOFF_MS) return Promise.resolve(hit?.media ?? null);
  const gen = accountGen;
  const startSeq = writeSeq;
  const startEpoch = mediaEpoch;
  /** A write for this id landed while this read was out. */
  let readAgain = false;
  /** An invalidation arrived while this read was out. */
  let invalidated = false;
  const p: Promise<AnilistMedia | null> = invoke<unknown>("anilist_list", {
    scope: conn.scope,
    action: { kind: "media", anilistId },
  })
    .then((raw) => {
      if (gen !== accountGen) return null;
      const media = parseMedia(raw);
      if (!media) throw new Error("failed");
      mediaFailAt.delete(anilistId);
      forcedMediaFailAt.delete(anilistId);
      const w = writtenSinceFor(anilistId, startSeq);
      // A favourite write still out: this read may predate it, so the flag
      // keeps the state the heart shows (with or without a cached copy). A
      // failed write reads it again (`mediaOverlap`); a read again from here
      // would chain while the write is parked in the pacer.
      const out = favouriteOut(anilistId);
      if (out) out.mediaOverlap = true;
      if (w) {
        // This read may predate the write. The cached copy carries the
        // write's saved state: keep it, only in what the write changed (an
        // entry write its entry, a favourite write its flag), and read again
        // either way.
        readAgain = true;
        const cur = mediaCache.get(anilistId);
        if (cur) {
          const readFlag = w.favourite ? cur.media.isFavourite : media.isFavourite;
          putMedia({
            ...media,
            ...(w.entry ? { entry: cur.media.entry } : {}),
            isFavourite: out ? out.shown : readFlag,
          }, 0);
          // With a favourite write out, a carried flag is that write's unsent
          // state (it patched `cur`): record the state from before it instead.
          if (out) out.mediaRead = { read: mediaReadSeq, flag: w.favourite ? out.base ?? readFlag : readFlag };
          return mediaCache.get(anilistId)?.media ?? null;
        }
        return null;
      }
      if (out) {
        // Stale (ts 0): the next reader asks again once the write is over.
        const kept = { ...media, isFavourite: out.shown };
        putMedia(kept, 0);
        // The flag this read carried, for a failed write to put back.
        out.mediaRead = { read: mediaReadSeq, flag: media.isFavourite };
        return kept;
      }
      // Shown (it is newer than what was cached), but kept stale: it may
      // predate the change the invalidation announced.
      invalidated = mediaEpoch !== startEpoch;
      putMedia(media, invalidated ? 0 : Date.now());
      return media;
    })
    .catch((e) => {
      if (gen !== accountGen) return null;
      const code = errCode(e);
      console.debug("[anilist] media read failed:", code);
      const failedAt = Date.now();
      mediaFailAt.set(anilistId, failedAt);
      if (mediaFailAt.size > MEDIA_CAP) {
        const oldest = mediaFailAt.keys().next().value;
        if (oldest !== undefined) mediaFailAt.delete(oldest);
      }
      if (code === "not_found") {
        // AniList answered: it has no such title (a stale or deleted mapped
        // id). Not an outage, so it never counts as the service's failure.
        forcedMediaFailAt.delete(anilistId);
      } else if (force) {
        forcedMediaFailAt.delete(anilistId);
        forcedMediaFailAt.set(anilistId, failedAt);
        if (forcedMediaFailAt.size > MEDIA_CAP) {
          const oldest = forcedMediaFailAt.keys().next().value;
          if (oldest !== undefined) forcedMediaFailAt.delete(oldest);
        }
      }
      return hit?.media ?? null;
    })
    .finally(() => {
      if (gen === accountGen && mediaInFlight.get(anilistId) === p) {
        mediaInFlight.delete(anilistId);
        forcedMediaInFlight.delete(anilistId);
        // Started before the emit, so a watching surface stays on "loading"
        // (or on the kept copy) instead of reading as failed.
        if ((readAgain && listeners.size > 0) || (invalidated && mountedMedia.has(anilistId))) {
          void ensureAnilistMedia(anilistId, true);
        }
        emit();
      }
    });
  mediaInFlight.set(anilistId, p);
  if (force) forcedMediaInFlight.add(anilistId); else forcedMediaInFlight.delete(anilistId);
  return p;
}

export interface AnilistMediaState {
  state: "off" | "loading" | "ready" | "error";
  media: AnilistMedia | null;
  scoreFormat: ScoreFormat;
}

/** The Detail block's read of one AniList entry. */
export function useAnilistMedia(anilistId: number | null): AnilistMediaState {
  // Reads module-level Maps (touchMedia, mediaInFlight, mediaFailAt), the
  // snapshot's score format and the account gen during render, re-rendering
  // only through the store version `v`. The React Compiler trial
  // (AURA_REACT_COMPILER=1) drops `v` as unread and caches those reads on `id`
  // (or once), so the dock would stay on "loading" or on a pre-write entry:
  // this hook opts out.
  "use no memo";
  const conn = useScrobbleConnections();
  const v = useSyncExternalStore(subscribeStore, getVersion, getVersion);
  const live = conn.anilist && conn.scope !== "guest";
  const id = anilistId && anilistId > 0 ? anilistId : null;
  // A drop (an auth change) bumps this, so the reads below run again.
  const gen = currentAccountGen();
  // Held while mounted, so an invalidation (a Queue sync pass, a scrobble)
  // reads this id again instead of leaving the cached entry on screen.
  useEffect(() => {
    if (!id || !live) return;
    return holdMedia(id);
  }, [id, live]);
  useEffect(() => {
    if (!id || !live) return;
    void ensureAnilistMedia(id);
    // The score format lives on the snapshot.
    void ensureAnilistSnapshot();
  }, [id, live, conn.scope, gen]);
  return useMemo<AnilistMediaState>(() => {
    const scoreFormat = snapshot?.viewer.scoreFormat ?? "POINT_100";
    if (!id || !live) return { state: "off", media: null, scoreFormat };
    const media = touchMedia(id);
    if (media) return { state: "ready", media, scoreFormat };
    if (mediaInFlight.has(id)) return { state: "loading", media: null, scoreFormat };
    if (mediaFailAt.has(id)) return { state: "error", media: null, scoreFormat };
    return { state: "loading", media: null, scoreFormat };
  }, [v, id, live, conn.scope]);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

interface WriteOpts {
  /** The title to name in a failure toast when no media read is cached. */
  title?: string;
}

function titleFor(anilistId: number, opts?: WriteOpts): string {
  return mediaCache.get(anilistId)?.media.title || opts?.title || "this title";
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

function parseSaved(raw: unknown): SavedEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = num(r.id);
  if (id <= 0) return null;
  return {
    id,
    status: typeof r.status === "string" ? r.status : "",
    progress: num(r.progress),
    score100: num(r.score100),
    private: r.private === true,
  };
}

/** Save a score (raw 0..100, 0 clears). With no list entry yet, AniList gets
 *  one with `statusIfNew` (and private when that setting is on). Resolves true
 *  when it was saved. */
export async function setAnilistScore(
  anilistId: number,
  scoreRaw: number,
  statusIfNew: StatusIfNew,
  opts?: WriteOpts,
): Promise<boolean> {
  ensureInstalled();
  const conn = getScrobbleConnections();
  if (!conn.anilist || conn.scope === "guest" || !(anilistId > 0)) return false;
  const raw = Math.max(0, Math.min(100, Math.round(Number.isFinite(scoreRaw) ? scoreRaw : 0)));
  const gen = accountGen;

  // Optimistic: snapshot entry and media entry.
  const snap = snapshot && snapshot.scope === conn.scope ? snapshot : null;
  const prevEntry = snap?.entries.get(anilistId) ?? null;
  const prevMedia = mediaCache.get(anilistId) ?? null;
  /** The optimistic row, by identity: a failure rolls back only while the
   *  snapshot still holds it (a read that landed meanwhile replaced the
   *  snapshot with newer state, which a rollback must not overwrite). */
  let optimistic: AnilistEntry | null = null;
  if (snap) {
    if (prevEntry) {
      optimistic = { ...prevEntry, score100: raw, updatedAt: nowSecs() };
      snap.entries.set(anilistId, optimistic);
    } else if (raw > 0) {
      optimistic = {
        mediaId: anilistId,
        entryId: 0,
        status: statusIfNew,
        progress: 0,
        episodes: prevMedia?.media.episodes ?? null,
        score100: raw,
        private: conn.privateEntries,
        started: false,
        updatedAt: nowSecs(),
      };
      snap.entries.set(anilistId, optimistic);
    }
  }
  if (prevMedia) {
    const m = prevMedia.media;
    const entry: AnilistMediaEntry | null = m.entry
      ? { ...m.entry, score100: raw }
      : raw > 0
        ? { entryId: 0, status: statusIfNew, progress: 0, score100: raw, private: conn.privateEntries, started: false }
        : null;
    mediaCache.set(anilistId, { ...prevMedia, media: { ...m, entry } });
  }
  emit();

  try {
    const res = await invoke<{ entry?: unknown }>("anilist_list", {
      scope: conn.scope,
      action: { kind: "setScore", anilistId, scoreRaw: raw, statusIfNew },
    });
    noteWriteLanded(anilistId, "entry");
    if (gen !== accountGen) {
      // Saved, but the caches it would patch were dropped meanwhile (an auth
      // change). Read it back rather than show a read that predates it.
      refetchAfterDroppedWrite(anilistId);
      return true;
    }
    const saved = parseSaved(res?.entry);
    if (saved && isAnilistStatus(saved.status)) {
      const status = saved.status;
      const s = snapshot && snapshot.scope === conn.scope ? snapshot : null;
      if (s) {
        const cur = s.entries.get(anilistId);
        s.entries.set(anilistId, {
          mediaId: anilistId,
          entryId: saved.id,
          status,
          progress: saved.progress,
          episodes: cur?.episodes ?? prevMedia?.media.episodes ?? null,
          score100: saved.score100,
          private: saved.private,
          started: cur?.started ?? false,
          updatedAt: nowSecs(),
        });
      }
      const m = mediaCache.get(anilistId);
      if (m) {
        mediaCache.set(anilistId, {
          ...m,
          media: {
            ...m.media,
            entry: {
              entryId: saved.id,
              status,
              progress: saved.progress,
              score100: saved.score100,
              private: saved.private,
              started: m.media.entry?.started ?? false,
            },
          },
        });
      }
    } else if (!saved) {
      // `{ entry: null }`: a clear with no entry. Nothing on the list.
      const s = snapshot && snapshot.scope === conn.scope ? snapshot : null;
      if (s && !prevEntry) s.entries.delete(anilistId);
    }
    emit();
    return true;
  } catch (e) {
    if (gen !== accountGen) return false;
    // Roll back exactly what was replaced, and only while it still holds this
    // write's optimistic state: a read that landed meanwhile (a listSync
    // invalidation, a forced re-read) is newer than `prev*`, so it stands.
    if (optimistic && snap && snapshot === snap && snap.entries.get(anilistId) === optimistic) {
      if (prevEntry) snap.entries.set(anilistId, prevEntry);
      else snap.entries.delete(anilistId);
    }
    // Only the entry this write patched: a favourite write may have landed on
    // the same copy meanwhile, and its flag stands.
    const curMedia = mediaCache.get(anilistId);
    if (prevMedia && curMedia && curMedia.read === prevMedia.read) {
      mediaCache.set(anilistId, { ...curMedia, media: { ...curMedia.media, entry: prevMedia.media.entry } });
    }
    emit();
    const code = errCode(e);
    console.debug("[anilist] setScore failed:", code);
    if (code !== "signed_out" && code !== "not_connected") {
      showAppToast(`Could not save your score for "${titleFor(anilistId, opts)}"`, { tone: "danger" });
    }
    return false;
  }
}

/** Why an `addAnilistEntry` failed: "signed_out" (AniList is not connected
 *  or the grant is gone; no toast, the Reconnect notice covers it) or
 *  "failed" (anything else; a danger toast already named the title). */
export type AnilistAddFailure = "signed_out" | "failed";

/** What `addAnilistEntry` resolves: "added" (the entry was created),
 *  "exists" (the title already had one; nothing was written, an info toast
 *  says so and the caches are re-read), or `{ error }` (failed). */
export type AnilistAddOutcome = "added" | "exists" | { error: AnilistAddFailure };

/** Fired on `window` after the user added a title to a list explicitly
 *  (`addAnilistEntry` / simklStore `addSimklTitle`). listSync listens: an
 *  entry the user added is theirs, so no Queue record may own it. */
export const LIST_ENTRY_ADDED_EVENT = "aura:list-entry-added";
export interface ListEntryAddedDetail {
  service: "anilist" | "simkl";
  scope: string;
  /** AniList: the media id added. */
  anilistId?: number;
  /** Simkl: the Simkl id of the row (when the reply named it). */
  simkl?: string;
  /** The Stremio meta id the add was made from (the listSync record key).
   *  listSync reads it for Simkl only, and only disowns that record when it
   *  names no Simkl id or the one this add named; AniList disowns by media
   *  id alone (a series record owns the Queue's entry for another season). */
  metaId?: string;
}

/** The Detail hero's explicit "Add to AniList": create the title's entry with
 *  `status` (any of the six). Rust reads first under the list write lock and
 *  never touches an entry that exists (it answers "exists"), so a stale "Not
 *  on list" row can never overwrite or demote anything. Private when "Keep new
 *  AniList entries private" is on. NOT the Queue sync: nothing is recorded as
 *  Queue-created, and LIST_ENTRY_ADDED_EVENT tells listSync to disown the
 *  title, so a later Queue removal never deletes it. On success the snapshot
 *  and the media read show the new entry (patched from the saved answer); on
 *  "exists" both are re-read. No optimistic state: the row shows a pending
 *  control until this resolves. */
export async function addAnilistEntry(
  anilistId: number,
  status: AnilistStatus,
  opts?: WriteOpts & { metaId?: string },
): Promise<AnilistAddOutcome> {
  ensureInstalled();
  const conn = getScrobbleConnections();
  if (!conn.anilist || conn.scope === "guest") return { error: "signed_out" };
  if (!(anilistId > 0) || !isAnilistStatus(status)) return { error: "failed" };
  const gen = accountGen;
  try {
    const res = await invoke<{ outcome?: unknown; entry?: unknown }>("anilist_list", {
      scope: conn.scope,
      action: { kind: "addEntry", anilistId, status },
    });
    noteWriteLanded(anilistId, "entry");
    const outcome = res?.outcome === "exists" ? "exists" : "added";
    if (outcome === "exists" && gen === accountGen) {
      // Never overwritten, but never silent either: the pick was not applied.
      const had = res?.entry && typeof res.entry === "object"
        ? anilistStatusLabel((res.entry as { status?: unknown }).status as string | null | undefined)
        : "";
      showAppToast(
        `"${titleFor(anilistId, opts)}" is already on your AniList${had ? ` as ${had}` : ""}: nothing was changed`,
      );
    }
    if (outcome === "added") {
      window.dispatchEvent(new CustomEvent<ListEntryAddedDetail>(LIST_ENTRY_ADDED_EVENT, {
        detail: { service: "anilist", scope: conn.scope, anilistId, ...(opts?.metaId ? { metaId: opts.metaId } : {}) },
      }));
    }
    const saved = outcome === "added" ? parseSaved(res?.entry) : null;
    if (gen !== accountGen || !saved || !isAnilistStatus(saved.status)) {
      // Another account's caches, an entry that was already there, or an
      // answer this build cannot read: read it back.
      refetchAfterDroppedWrite(anilistId);
      emit();
      return outcome;
    }
    const savedStatus = saved.status;
    const s = snapshot && snapshot.scope === conn.scope ? snapshot : null;
    const m = mediaCache.get(anilistId);
    if (s) {
      s.entries.set(anilistId, {
        mediaId: anilistId,
        entryId: saved.id,
        status: savedStatus,
        progress: saved.progress,
        episodes: s.entries.get(anilistId)?.episodes ?? m?.media.episodes ?? null,
        score100: saved.score100,
        private: saved.private,
        started: false,
        updatedAt: nowSecs(),
      });
    }
    if (m) {
      mediaCache.set(anilistId, {
        ...m,
        media: {
          ...m.media,
          entry: {
            entryId: saved.id,
            status: savedStatus,
            progress: saved.progress,
            score100: saved.score100,
            private: saved.private,
            started: false,
          },
        },
      });
    }
    emit();
    return outcome;
  } catch (e) {
    if (gen !== accountGen) return { error: "failed" };
    const code = errCode(e);
    console.debug("[anilist] addEntry failed:", code);
    if (code === "signed_out" || code === "not_connected") return { error: "signed_out" };
    showAppToast(`Could not add "${titleFor(anilistId, opts)}" to your AniList`, { tone: "danger" });
    return { error: "failed" };
  }
}

/** A favourite write failed after a read replaced the copy it patched (the
 *  read kept the write's unsent state, and the rollback only touches the copy
 *  it patched). The rollback has already put that read's own flag back into
 *  the copy it produced (`snapshotRead` / `mediaRead`), so this is only a
 *  refresh: when it fails too (it often fails for the write's reason), the
 *  copy it keeps already shows AniList's state. */
function rereadAfterFavouriteOverlap(anilistId: number, out: FavouriteWriteOut): void {
  if (out.snapshotOverlap && snapshot) snapshotStale = true;
  const m = mediaCache.get(anilistId);
  if (out.mediaOverlap && m) mediaCache.set(anilistId, { ...m, ts: 0 });
  if (listeners.size === 0) return;
  if (out.snapshotOverlap) void ensureAnilistSnapshot(true);
  if (out.mediaOverlap) void ensureAnilistMedia(anilistId, true);
}

/** Show `fav` for one id in the snapshot and the media cache. */
function applyFavourite(scope: string, anilistId: number, fav: boolean, blocked?: boolean): void {
  const s = snapshot && snapshot.scope === scope ? snapshot : null;
  if (s) {
    if (fav) s.favourites.add(anilistId);
    else s.favourites.delete(anilistId);
  }
  const m = mediaCache.get(anilistId);
  if (m) {
    mediaCache.set(anilistId, {
      ...m,
      media: {
        ...m.media,
        isFavourite: fav,
        ...(blocked !== undefined ? { isFavouriteBlocked: blocked } : {}),
      },
    });
  }
}

/** Set (not toggle) the favourite. Resolves the true state after the write,
 *  or null when it failed (state rolled back). A call while a write for the
 *  same id is out is not dropped: the heart follows it at once, the call
 *  resolves null, and when the write lands CONFIRMED one more write is sent if
 *  the last state asked for differs from the result (Rust decides the
 *  direction from its own confirmed result before a read, so that follow-up
 *  is safe). The state Rust answers comes from the toggle's own payload, never
 *  from a re-read: AniList's reads lag a toggle by 15 s or more (spec,
 *  "Favourite read lag"), and Rust holds its snapshot and Media reads at the
 *  state it reported for 2 min (confirmed or unconfirmed), so no later read
 *  flips the heart back; a confirmed state decides the next toggle's direction
 *  for 90 s (`FAV_RECENT_TTL` / `FAV_DIRECTION_TTL` / `FAV_UNKNOWN_TTL` in
 *  anilist_list.rs). An unconfirmed outcome is `warning: "uncertain"`
 *  (or the `unconfirmed` error when it may have landed); Rust then sends no
 *  toggle of that title for 2 min, so nothing here follows it up with a
 *  write; the title is read again once that hold has run out
 *  (`armFavouriteSettle`). Every `uncertain` answer is toasted, also one
 *  matching the click (it may be Rust's guess), so the hold is never first
 *  seen as a refused click. */
export async function setAnilistFavourite(
  anilistId: number,
  want: boolean,
  opts?: WriteOpts,
): Promise<boolean | null> {
  ensureInstalled();
  const conn = getScrobbleConnections();
  if (!conn.anilist || conn.scope === "guest" || !(anilistId > 0)) return null;
  const busy = favouriteOut(anilistId);
  if (busy) {
    busy.next = want;
    busy.shown = want;
    applyFavourite(conn.scope, anilistId, want);
    emit();
    return null;
  }
  // A marker left by an earlier account's write (still out) is replaced: that
  // write finds no marker of its own when it ends and touches nothing here.
  const gen = accountGen;
  const mine: FavouriteWriteOut = { gen, shown: want, base: null, snapshotOverlap: false, mediaOverlap: false };
  favouriteBusy.set(anilistId, mine);
  // A settle re-read left by an earlier unconfirmed toggle stays armed until
  // this write settles the title (a confirmed answer, or a new settle armed):
  // a write that changed nothing (rate limited, failed, blocked) must not
  // leave the heart on the earlier guess with nothing reading it again.
  const hadSettle = favouriteSettleTimers.has(anilistId);
  const snap =snapshot && snapshot.scope === conn.scope ? snapshot : null;
  const prevFav = snap ? snap.favourites.has(anilistId) : null;
  const prevMedia = mediaCache.get(anilistId) ?? null;
  // Read before the optimistic apply below (a follow-up's is `landed`, put
  // back by the previous write's finally just before this call).
  mine.base = prevMedia?.media.isFavourite ?? prevFav;

  const applyState = (fav: boolean, blocked?: boolean) => {
    applyFavourite(conn.scope, anilistId, fav, blocked);
  };
  /** The state after this write, for the follow-up check (null: failed). */
  let landed: boolean | null = null;
  /** The write failed for the current account (rolled back). */
  let failed = false;

  applyState(want);
  emit();
  try {
    const res = await invoke<{ isFavourite?: unknown; warning?: unknown }>("anilist_list", {
      scope: conn.scope,
      action: { kind: "setFavourite", anilistId, want },
    });
    noteWriteLanded(anilistId, "favourite");
    if (gen !== accountGen) {
      refetchAfterDroppedWrite(anilistId);
      // That refetch reads Rust's held guess when the new account is the same
      // AniList user: read the title again once the hold has run out (the drop
      // cleared every settle timer, so this one belongs to the new account).
      if (res?.warning === "uncertain") armFavouriteSettle(anilistId);
      return null;
    }
    const truth = res?.isFavourite === true;
    // Unconfirmed: Rust reports what AniList's answer showed (or the state
    // asked for when it showed nothing) and sends no toggle of this title for
    // a while, so a waiting click is dropped (no follow-up) rather than shown.
    const uncertain = res?.warning === "uncertain";
    landed = uncertain ? null : truth;
    // A newer click is waiting: keep showing it rather than flicker back.
    const pending = mine.next;
    applyState(pending !== undefined && !uncertain ? pending : truth);
    emit();
    // The reported state may be a lagging payload or the guessed `want`: read
    // the title again once Rust's hold has run out.
    // A confirmed answer settles the title: any earlier settle re-read goes.
    if (uncertain) armFavouriteSettle(anilistId);
    else clearFavouriteSettle(anilistId);
    // A waiting click that differs from the state now shown is dropped: say so.
    const dropped = pending !== undefined && pending !== truth;
    if (uncertain && truth !== want) {
      // Only here did the payload show a state: Rust's guess is always `want`
      // (an answer showing `want` is a confirmation). Never "changed
      // elsewhere": a stale starting state and a lagging answer look the same,
      // so the copy claims neither.
      showAppToast(
        `AniList did not confirm your favourite for "${titleFor(anilistId, opts)}"; it reports it ${truth ? "on" : "off"}${dropped ? ", so your last change was not sent" : ""}. Check it on AniList`,
        { tone: "danger" },
      );
    } else if (uncertain && dropped) {
      // The shown state may be Rust's guess: never present it as AniList's.
      showAppToast(
        `AniList has not confirmed your favourite for "${titleFor(anilistId, opts)}" yet, so your last change was not sent. Check it on AniList; it can be changed again in a couple of minutes`,
        { tone: "danger" },
      );
    } else if (uncertain) {
      // The reported state matches the click, but it may be Rust's guess (the
      // payload showed nothing: a list past the pages asked, a failed page),
      // and Rust refuses any toggle of this title until its hold runs out. Say
      // so now, without presenting the state as AniList's, rather than let the
      // next click's refusal be the first sign.
      showAppToast(
        `AniList has not confirmed your favourite for "${titleFor(anilistId, opts)}" yet. Check it on AniList; it can be changed again in a couple of minutes`,
      );
    }
    return truth;
  } catch (e) {
    if (gen !== accountGen) {
      // It may have landed (an `unconfirmed` answer) before the drop: the
      // current account's reads go to AniList again rather than trust a read
      // started meanwhile. When it may have landed, Rust holds the reads at
      // its guess, so the title is read again once that hold has run out.
      refetchAfterDroppedWrite(anilistId);
      if (errCode(e) === "unconfirmed") armFavouriteSettle(anilistId);
      return null;
    }
    failed = true;
    const code = errCode(e);
    // Roll back, but only into the state this write patched: a read that
    // replaced the snapshot (or the media copy) meanwhile kept this write's
    // unsent state over its own flag, so that copy gets the read's flag back
    // (while it is still the copy that read produced) and is read again below
    // (finally) as a refresh. A `blocked` answer is news either way.
    const snapRead = mine.snapshotRead;
    if (snap && snapshot === snap && prevFav !== null) {
      if (prevFav) snap.favourites.add(anilistId);
      else snap.favourites.delete(anilistId);
    } else if (snapRead && snapshot === snapRead.snap) {
      if (snapRead.flag) snapRead.snap.favourites.add(anilistId);
      else snapRead.snap.favourites.delete(anilistId);
    }
    // Only the flag: a score write may have landed on the same copy meanwhile.
    const curMedia = mediaCache.get(anilistId);
    const mediaRead = mine.mediaRead;
    const rollbackFlag =
      prevMedia && curMedia && curMedia.read === prevMedia.read
        ? prevMedia.media.isFavourite
        : mediaRead && curMedia && curMedia.read === mediaRead.read
          ? mediaRead.flag
          : null;
    if (curMedia && rollbackFlag !== null) {
      mediaCache.set(anilistId, {
        ...curMedia,
        media: {
          ...curMedia.media,
          isFavourite: rollbackFlag,
          ...(code === "blocked" ? { isFavouriteBlocked: true } : {}),
        },
      });
    } else if (curMedia && code === "blocked") {
      mediaCache.set(anilistId, { ...curMedia, media: { ...curMedia.media, isFavouriteBlocked: true } });
    }
    emit();
    console.debug("[anilist] setFavourite failed:", code);
    if (code === "unconfirmed") {
      // The last toggle may have landed but AniList has not confirmed which
      // way it went; Rust sends no toggle of this title until it can tell. The
      // rollback only matches AniList by luck, so the title is read again once
      // that hold has run out.
      armFavouriteSettle(anilistId);
      showAppToast(
        `AniList has not confirmed the last change to your favourite for "${titleFor(anilistId, opts)}". Check it on AniList, or try again in a couple of minutes`,
        { tone: "danger" },
      );
    } else if (code !== "signed_out" && code !== "not_connected") {
      // This write changed nothing, so an earlier toggle's settle re-read is
      // still owed. It normally stays armed; if it fired while this write was
      // out (its read may have overlapped the write), arm it once more.
      if (hadSettle && !favouriteSettleTimers.has(anilistId)) armFavouriteSettle(anilistId);
      showAppToast(`Could not update your favourite for "${titleFor(anilistId, opts)}"`, { tone: "danger" });
    }
    return null;
  } finally {
    // Only this write's own marker: after an account drop the id may hold a
    // newer account's write.
    if (favouriteBusy.get(anilistId) === mine) favouriteBusy.delete(anilistId);
    const next = mine.next;
    // A failed write (rolled back, toast shown) sends nothing more; a
    // successful one is followed by the last state asked for, when it differs.
    if (next !== undefined && landed !== null && next !== landed && gen === accountGen) {
      // Put the landed state back first (no emit), so the follow-up's
      // rollback base is the truth; its synchronous start shows `next` again
      // before anything renders.
      applyState(landed);
      void setAnilistFavourite(anilistId, next, opts);
    } else if (failed && gen === accountGen) {
      rereadAfterFavouriteOverlap(anilistId, mine);
    }
  }
}

// ---------------------------------------------------------------------------
// Simkl
// ---------------------------------------------------------------------------

export type SimklKind = "movie" | "show" | "anime";

/** An item reference for `simkl_list`: its kind and the ids Simkl matches on.
 *  Numeric ids are sent as numbers, the IMDb id as its string. */
export interface SimklItemRef {
  kind: SimklKind;
  ids: Record<string, string | number>;
}

const SIMKL_PREFIX_IDS: Record<string, string> = {
  kitsu: "kitsu",
  mal: "mal",
  anilist: "anilist",
  anidb: "anidb",
  tmdb: "tmdb",
};
const ANIME_PREFIXES = new Set(["kitsu", "mal", "anilist", "anidb"]);

/** The Simkl item for an Aura id, or null when its kind cannot be told yet.
 *  `movie` -> movie; an anime id prefix or an anime meta -> anime; else show.
 *  A `tt` id with no type and no cached meta is not guessed (null). */
export function simklItemFor(
  id: string,
  mediaType?: string | null,
  detail?: Pick<MetaDetail, "media_type" | "id" | "genres" | "original_language" | "production_countries"> | null,
): SimklItemRef | null {
  const root = id.trim();
  if (!root) return null;
  let ids: Record<string, string | number> | null = null;
  let animePrefix = false;
  const tt = /^(tt\d+)/.exec(root);
  if (tt) {
    ids = { imdb: tt[1] };
  } else {
    const m = /^([a-z]+):(\d+)/i.exec(root);
    if (m) {
      const key = SIMKL_PREFIX_IDS[m[1].toLowerCase()];
      const n = Number(m[2]);
      if (key && n > 0) {
        ids = { [key]: n };
        animePrefix = ANIME_PREFIXES.has(m[1].toLowerCase());
      }
    }
  }
  if (!ids) return null;
  const type = (detail?.media_type ?? mediaType ?? "").toLowerCase();
  if (type === "movie") return { kind: "movie", ids };
  if (animePrefix || type === "anime") return { kind: "anime", ids };
  if (detail && isAnimeMeta(detail)) return { kind: "anime", ids };
  if (!detail && !type) return null;
  if (!detail && isAnimeMeta({ id: root, media_type: type })) return { kind: "anime", ids };
  return { kind: "show", ids };
}

/** The last Simkl rating saved per item (scope + item key), so a score commit
 *  whose Simkl value did not change (AniList 85 -> 86 -> 87 are all Simkl 9)
 *  sends nothing. Only a SUCCESSFUL write is remembered, so a failed one is
 *  retried on the next commit, and the first commit for an item is always sent
 *  (a rating set on Simkl's own site may differ). LRU 50, TTL 10 min, cleared
 *  on any auth change. */
const SIMKL_SENT_CAP = 50;
const SIMKL_SENT_TTL_MS = 10 * 60 * 1000;
const simklRatingSent = new Map<string, { rating: number; ts: number }>();

function simklItemKey(scope: string, item: SimklItemRef): string {
  const ids = Object.keys(item.ids).sort().map((k) => `${k}=${item.ids[k]}`).join(",");
  return `${scope}|${item.kind}|${ids}`;
}

/** Rate on Simkl (1..10; 0 removes the rating). Resolves true when saved (or
 *  when the same rating was saved for the item moments ago, which sends
 *  nothing); a danger toast names the title on failure (never for a
 *  sign-out). */
export async function setSimklRating(
  item: SimklItemRef,
  rating: number,
  opts?: WriteOpts & { force?: boolean },
): Promise<boolean> {
  const conn = getScrobbleConnections();
  if (!conn.simkl || conn.scope === "guest") return false;
  if (!Number.isInteger(rating) || rating < 0 || rating > 10) return false;
  const sentKey = simklItemKey(conn.scope, item);
  const sent = simklRatingSent.get(sentKey);
  // `force` skips the dedupe: the Simkl hero row passes it, since it already
  // compared against a fresh read and the remembered value may be stale (a
  // mirror written under another item key, or a change made on simkl.com).
  if (!opts?.force && sent && sent.rating === rating && Date.now() - sent.ts < SIMKL_SENT_TTL_MS) return true;
  try {
    await invoke("simkl_list", {
      scope: conn.scope,
      action: { kind: "rate", item, rating },
    });
    simklRatingSent.delete(sentKey);
    simklRatingSent.set(sentKey, { rating, ts: Date.now() });
    while (simklRatingSent.size > SIMKL_SENT_CAP) {
      const oldest = simklRatingSent.keys().next().value;
      if (oldest === undefined) break;
      simklRatingSent.delete(oldest);
    }
    return true;
  } catch (e) {
    simklRatingSent.delete(sentKey);
    const code = errCode(e);
    console.debug("[simkl] rate failed:", code);
    if (code !== "signed_out" && code !== "not_connected" && code !== "not_configured") {
      const name = opts?.title || "this title";
      if (code === "quota") await refreshSimklBudget(conn.scope);
      showAppToast(
        code === "not_found"
          ? `Simkl does not know "${name}", so the rating was not saved there`
          : code === "quota"
            ? `Your Simkl rating for "${name}" was not saved. ${simklQuotaSentence(simklQuotaUntil(conn.scope))}`
            : `Could not save your Simkl rating for "${name}"`,
        { tone: "danger" },
      );
    }
    return false;
  }
}

export interface SimklItemStatus {
  status?: string;
  rating?: number;
}

/** The user's Simkl status / rating for items, from Rust's activities-gated
 *  list snapshot. Keys are the caller's. An empty map when Simkl is not
 *  connected or the read failed. */
export async function getSimklStatus(
  items: { key: string; ids: Record<string, string | number> }[],
): Promise<Map<string, SimklItemStatus>> {
  const out = new Map<string, SimklItemStatus>();
  const conn = getScrobbleConnections();
  if (!conn.simkl || conn.scope === "guest" || items.length === 0) return out;
  try {
    const res = await invoke<{ results?: unknown }>("simkl_list", {
      scope: conn.scope,
      action: { kind: "status", items },
    });
    if (Array.isArray(res?.results)) {
      for (const row of res.results) {
        if (!row || typeof row !== "object") continue;
        const r = row as Record<string, unknown>;
        if (typeof r.key !== "string") continue;
        out.set(r.key, {
          ...(typeof r.status === "string" ? { status: r.status } : {}),
          ...(typeof r.rating === "number" ? { rating: r.rating } : {}),
        });
      }
    }
  } catch (e) {
    console.debug("[simkl] status read failed:", errCode(e));
  }
  return out;
}
