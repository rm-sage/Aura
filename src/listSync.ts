// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// listSync - the Queue mirrored to AniList Planning and Simkl Plan to Watch.
// Spec: docs/superpowers/specs/2026-12-02-anilist-lists-ratings-favourites.md
//
//   startListSync(opts) -> cleanup     started ONCE from App.tsx
//   resetListSyncRecords()             forget every record (a local clear or a
//                                      backup restore of the Queue): nothing
//                                      recorded before it is ever deleted
//   seedListSyncExists(scope, items)   record AniList ids the importer put in
//                                      the Queue as "exists" (no read, never
//                                      deleted)
//   graduateListSync(items)            library rows about to go whose Queue
//                                      marks clear only after they are gone
//                                      (the bulk auto-remove sweep)
//   (listens) LIST_ENTRY_ADDED_EVENT    the user added a title to AniList /
//                                      Simkl explicitly (the Detail hero's
//                                      add): every record naming that AniList
//                                      media id / Simkl id loses `created`, so
//                                      no Queue removal ever deletes the
//                                      user's own entry; a Simkl add whose
//                                      reply named no id disowns the record of
//                                      its meta id only when that record names
//                                      no Simkl id (never another season's)
//
// Runs per service: AniList when it is connected and `anilist_queue_sync` is
// on, Simkl when it is connected and `simkl_queue_sync` is on (a service whose
// switch is off is neither added to nor removed from; the other keeps
// syncing), once the account scope is known and the manual-watched store holds THAT account's
// marks. Triggers: a manual-watched change, a connection / settings change,
// start-up (after 8 s) and a retry timer; debounced 4 s, one pass at a time (a
// trigger during a pass schedules one more).
//
// The rules that matter (Rust enforces them again):
//   - Never demote: a title already on a list is left alone ("exists").
//   - Deletes are narrow: only an entry THIS device created, still planning,
//     for a title that left the Queue without being started. Graduation
//     (watched / in progress / library progress) just forgets the record.
//     Library progress is read while it can still be seen: every pass, for
//     each queued title, the moment a title leaves the Queue (a Library
//     removal drops the row, and `library_get` never returns removed rows),
//     and just before the bulk auto-remove sweep drops its rows; any of them
//     strips `created` from its records. Switching a service's Queue sync
//     off strips `created` from all of that service's records too, so
//     switching it back on never deletes what left the Queue meanwhile.
//   - Simkl ownership is bound to the Simkl account: each planSync reply names
//     it (`account`, an opaque hash from Rust, never the token), and a reply
//     from another account wipes the Simkl records (Rust refuses removals sent
//     for another account's records). After a Simkl reconnect one call goes
//     out even with nothing to send, to learn the account. AniList records are
//     bound the same way (`aa`, a hash of the grant from Rust): an empty AniList
//     planSync makes no AniList request, so one goes out on start-up, on every
//     AniList (re)connect and whenever records exist with no account known; a
//     reply from another account (or, after a reconnect, records with no known
//     account) wipes the AniList records, so the new account's Planning gets
//     every queued title. A Simkl removal names the Simkl id its
//     add created (`s`), and when another queued title is the same Simkl entry
//     that title inherits the ownership instead of the entry being deleted.
//     AniList does the same by media id (`aid`): a second queued title of the
//     same media reads "exists", and inherits `eid` and `created` (unless it
//     has library progress) when the creator leaves the Queue.
//   - An entry this device deleted is not re-created when its title merely
//     reappears in the Queue through a cloud pull (the manual-state merge is a
//     union): a tombstone (`gone`, 30 days) holds its adds back until the user
//     queues it again HERE (a local mark, seen through `onWatchedSync`).
//   - A title has to be missing from the Queue for a minute before its entry
//     is deleted, so a transient state (a cloud pull mid-merge, progress that
//     lands a beat after the Queue prune) never deletes anything. Progress is
//     re-checked on every pass of that minute, never decided at first sight,
//     and again right before each removal batch leaves (a later batch can go
//     out minutes after the pass decided).
//   - Removals go out after the adds. While a queued title is unanswered
//     (deferred, failed, in backoff, or its metadata not cached yet: an
//     AniList miss asked without hints, a tt / tmdb id Simkl was not asked
//     about) they wait, until REMOVE_HOLD_MAX_MS after the service's first
//     pass that saw their title gone: the unanswered one can be the same
//     entry, and only its answer makes it the heir. Never longer (a service
//     hold aside), since a title can stay unanswered for days. A removal
//     whose heir is already answered does not wait: the heir takes the entry
//     over while it is still queued (started during the wait it would be no
//     heir any more, and its entry deleted). Each service counts for itself.
//     While a removal is due the last-queued titles are asked first.
//   - Each batch first re-reads the connection: a service disconnected or its
//     Queue sync switched off (or the account scope gone) mid-pass sends
//     nothing more.
//   - A bulk reload of the Queue (Settings > Storage clear, backup restore)
//     resets the records first, so it never reads as a removal.
//   - Failures back off: a quota refusal holds the service until Simkl's
//     reset when Rust names it (`quotaUntil`, simklBudget.ts; a hold known
//     before a pass skips the pass), else 1 h; a rate limit
//     2 min, a "failed" row 10 min for the service and an exponential per-id
//     backoff (10 min doubling to 6 h) so one id that always fails cannot
//     re-hit the service every pass.
//
// AniList matching (2026-12-08, spec
// docs/superpowers/specs/2026-12-08-anilist-title-match-and-fix-match-design.md):
// each AniList add carries the user's Fix match pick as its exact `anilistId`
// (a movie's title-level pick; a series' season-1 pick, else its title-level
// one only while the series lists no numeric season, never over
// AIOMetadata's own season-1 id), else the strict title match's hints from
// the CACHED detail only (`peekCachedDetailById`, never a meta fetch), and
// only for an anime: the Queue holds every kind of title. A
// `deferred` row (the title match could not ask this pass: over Rust's
// per-call cap, a failed lookup, its backoff) is not attempted: nothing is
// recorded, no hold, no per-id backoff, and a later pass asks again
// (DEFERRED_RETRY_MS, doubling while passes keep deferring). A new pick
// clears that title's AniList `miss` and nudges a pass. Records from before
// title matching carry no `missRev`: their AniList misses are dropped once on
// load (MISS_REV), so titles missed under the old rules are asked again.
//
// Record, per scope and service, device-local (never synced):
//   aura:list-sync:v1:<scope> = { anilist: { [auraId]: { aid?, eid?, created?, t, miss? } },
//                                 simkl:   { [auraId]: { created?, t, miss?, k?, s? } },
//                                 sa?: <Simkl account>, aa?: <AniList account>,
//                                 gone?: { [auraId]: t }, missRev?: 2 }
// capped at 10000 ids per service (oldest `t` evicted) and 1000 tombstones.
// The Stremio auth key (so the scope) changes on every sign-in, so only the
// two most recently used scopes keep a record (`aura:list-sync-scopes:v1`).
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { LibraryItem } from "./types";
import {
  getManualWatchedState,
  getPlannedQueue,
  onManualWatchedChange,
  onWatchedSync,
  type WatchedSyncDiff,
} from "./manualWatched";
import { getScrobbleConnections, subscribeScrobbleConnections } from "./scrobbleConn";
import { peekCachedDetailById } from "./metaCache";
import { safeSetItem } from "./storageQuota";
import { isAnimeMeta } from "./aiometadata";
import {
  invalidateAnilistSnapshot,
  LIST_ENTRY_ADDED_EVENT,
  simklItemFor,
  titleMatchHints,
  type AnilistTitleRef,
  type ListEntryAddedDetail,
  type SimklKind,
} from "./anilistStore";
import { getAnilistMatchesScope, getAnilistMatchesWire, getAnilistPick, subscribeAnilistMatches } from "./anilistMatches";
import { isPick, splitMatchKey } from "./anilistMatchWire";
import { noteSimklBudget, refreshSimklBudget, simklQuotaUntil } from "./simklBudget";
import type { MetaDetail } from "./types";

const STORAGE_PREFIX = "aura:list-sync:v1:";
/** Well above any real Queue: a queued title whose record was evicted is sent
 *  again on every pass, and its entry is no longer Aura's to delete. */
const CAP_PER_SERVICE = 10_000;
const START_DELAY_MS = 8_000;
const DEBOUNCE_MS = 4_000;
const RATE_LIMIT_RETRY_MS = 2 * 60 * 1000;
const FAILED_RETRY_MS = 10 * 60 * 1000;
/** A quota hold with no reset time from Rust (AniList's, or Simkl's own
 *  lookup budget). Simkl's daily limit holds until its `quotaUntil`. */
const QUOTA_RETRY_MS = 60 * 60 * 1000;
const MISS_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
/** A miss for an add sent with NO title-match hints because its detail was
 *  not cached (`nh`): it says nothing about the title match, so it is asked
 *  again after this, or at once on a pass that finds the detail cached (the
 *  hinted ask then decides, and its miss is an ordinary one). A hint-less
 *  ask costs no AniList request (Rust answers it from the id maps). */
const MISS_NOHINT_RETRY_MS = 60 * 60 * 1000;
/** The record's miss revision. A record without it (written before the strict
 *  title match) drops its AniList misses once on load, so those titles are
 *  asked again under the new rules; the next save stamps it. */
const MISS_REV = 2;
/** A pass that left AniList adds `deferred` (the title match could not ask)
 *  asks again after this, doubling per pass that still defers, up to
 *  FAILED_RETRY_MS. Past Rust's 60 s title-lookup backoff. */
const DEFERRED_RETRY_MS = 90 * 1000;
/** How long a title must have been out of the Queue before its entry goes. */
const REMOVE_GRACE_MS = 60 * 1000;
/** How long a title may be out of the Queue while its removal waits for queued
 *  titles with no answer yet (`holdRemovals`). One failed-add retry, so one
 *  that failed once is always asked again first (the longer backoffs are not
 *  waited out). Bounded because an answer can take days (Simkl's lookup
 *  budget) or never come (a title search that always fails, metadata nothing
 *  caches); an entry deleted too early is created again once its title is
 *  answered. The pass that ends the hold still asks first every title whose
 *  metadata was cached meanwhile. */
const REMOVE_HOLD_MAX_MS = FAILED_RETRY_MS;
const ANILIST_BATCH = 25;
const SIMKL_BATCH = 50;
/** The per-id backoff after repeated "failed" rows tops out here. */
const FAILED_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
/** At most this many ids carry a failure backoff (oldest dropped). */
const FAILED_BACKOFF_CAP = 500;
/** How long an entry this device deleted is not re-created from a pull. */
const GONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GONE_CAP = 1000;
/** Most-recently-used scopes, newest first: the records kept on disk. */
const SCOPES_KEY = "aura:list-sync-scopes:v1";
const MAX_SCOPES = 2;

/** `nh`: the miss came from an add sent without hints for want of a cached
 *  detail (MISS_NOHINT_RETRY_MS). */
interface AnilistRec { aid?: number; eid?: number; created?: true; t: number; miss?: true; nh?: true }
/** `s`: the Simkl id of the entry the add created or found. */
interface SimklRec { created?: true; t: number; miss?: true; k?: SimklKind; s?: string }
interface SyncRecord {
  anilist: Record<string, AnilistRec>;
  simkl: Record<string, SimklRec>;
  /** The Simkl account (`account` of a planSync reply) the Simkl records
   *  were made under; unset until the first reply. */
  sa?: string;
  /** The AniList account (`account` of an AniList planSync reply, a hash of
   *  the grant) the AniList records were made under; unset until a reply. */
  aa?: string;
  /** auraId -> when this device deleted its entry (see GONE_TTL_MS). */
  gone: Record<string, number>;
  /** MISS_REV once the record's AniList misses were made under the strict
   *  title match rules (absent: an older record, its misses are dropped). */
  missRev?: number;
}

type Service = "anilist" | "simkl";

export interface ListSyncOptions {
  /** The normalized library (App's `libraryRef.current`): a title with
   *  progress there has graduated, never deleted. */
  getLibrary?: () => LibraryItem[];
  /** The manual-watched store's active scope (App's applied scope,
   *  `user-<auth_key 12>`). The pass waits until it matches the account. */
  getManualScope?: () => string | null;
}

// ---------------------------------------------------------------------------
// Record persistence
// ---------------------------------------------------------------------------

function storageKey(scope: string): string {
  return `${STORAGE_PREFIX}${scope}`;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** A Simkl id or account key as the reply carries it (short, plain text). */
function isToken(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9]{1,32}$/.test(v);
}

function loadRecord(scope: string): SyncRecord {
  const out: SyncRecord = { anilist: {}, simkl: {}, gone: {}, missRev: MISS_REV };
  try {
    const raw = localStorage.getItem(storageKey(scope));
    if (!raw) return out;
    const parsed: unknown = JSON.parse(raw);
    if (!isObj(parsed)) return out;
    // An older record's AniList misses predate the strict title match (and
    // Fix match picks): dropped once, so the next pass asks for them again.
    // The Simkl misses stand (nothing about Simkl matching changed).
    const oldMisses = parsed.missRev !== MISS_REV;
    if (isObj(parsed.anilist)) {
      for (const [id, v] of Object.entries(parsed.anilist)) {
        if (!isObj(v) || typeof v.t !== "number") continue;
        if (oldMisses && v.miss === true) continue;
        const rec: AnilistRec = { t: v.t };
        if (typeof v.aid === "number" && v.aid > 0) rec.aid = v.aid;
        if (typeof v.eid === "number" && v.eid > 0) rec.eid = v.eid;
        if (v.created === true) rec.created = true;
        if (v.miss === true) rec.miss = true;
        if (v.miss === true && v.nh === true) rec.nh = true;
        out.anilist[id] = rec;
      }
    }
    if (isObj(parsed.simkl)) {
      for (const [id, v] of Object.entries(parsed.simkl)) {
        if (!isObj(v) || typeof v.t !== "number") continue;
        const rec: SimklRec = { t: v.t };
        if (v.created === true) rec.created = true;
        if (v.miss === true) rec.miss = true;
        if (v.k === "movie" || v.k === "show" || v.k === "anime") rec.k = v.k;
        if (isToken(v.s)) rec.s = v.s;
        out.simkl[id] = rec;
      }
    }
    if (isToken(parsed.sa)) out.sa = parsed.sa;
    if (isToken(parsed.aa)) out.aa = parsed.aa;
    if (isObj(parsed.gone)) {
      for (const [id, t] of Object.entries(parsed.gone)) {
        if (typeof t === "number" && Number.isFinite(t)) out.gone[id] = t;
      }
    }
  } catch { /* corrupted: start over (each pass re-derives "exists") */ }
  return out;
}

/** Whether this device deleted `id`'s entry recently (no add from a pull). */
function isGone(rec: SyncRecord, id: string, now: number): boolean {
  const t = rec.gone[id];
  return t !== undefined && now - t < GONE_TTL_MS;
}

/** Tombstones still in force, newest GONE_CAP of them. */
function capGone(gone: Record<string, number>): Record<string, number> {
  const now = Date.now();
  const ids = Object.keys(gone).filter((id) => now - gone[id] < GONE_TTL_MS);
  ids.sort((a, b) => gone[b] - gone[a]);
  const kept: Record<string, number> = {};
  for (const id of ids.slice(0, GONE_CAP)) kept[id] = gone[id];
  return kept;
}

/** Evict the oldest records past the cap, in place: a pass holds `recs` across
 *  its saves, so a fresh object here would lose every later batch's rows. */
function capService<T extends { t: number }>(recs: Record<string, T>): void {
  const ids = Object.keys(recs);
  if (ids.length <= CAP_PER_SERVICE) return;
  ids.sort((a, b) => recs[b].t - recs[a].t);
  for (const id of ids.slice(CAP_PER_SERVICE)) delete recs[id];
}

function saveRecord(scope: string, rec: SyncRecord): void {
  capService(rec.anilist);
  capService(rec.simkl);
  rec.gone = capGone(rec.gone);
  safeSetItem(storageKey(scope), JSON.stringify(rec));
}

/** Make `scope` the most recently used and drop the records of every scope
 *  past the newest MAX_SCOPES. The scope is the Stremio auth key's prefix,
 *  which a sign-in rotates, so without this every re-login would leave a
 *  record of up to 10000 ids per service behind that nothing reads again. */
function touchScope(scope: string): void {
  if (!scope || scope === "guest") return;
  let recent: string[] = [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SCOPES_KEY) ?? "[]");
    if (Array.isArray(parsed)) recent = parsed.filter((s): s is string => typeof s === "string");
  } catch { /* unreadable: rebuilt from this scope */ }
  recent = [scope, ...recent.filter((s) => s !== scope)].slice(0, MAX_SCOPES);
  safeSetItem(SCOPES_KEY, JSON.stringify(recent));
  const keep = new Set(recent.map(storageKey));
  try {
    const drop: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(STORAGE_PREFIX) && !keep.has(k)) drop.push(k);
    }
    for (const k of drop) localStorage.removeItem(k);
  } catch { /* storage unavailable: nothing to drop */ }
}

// ---------------------------------------------------------------------------
// Pass state
// ---------------------------------------------------------------------------

let started = false;
/** No pass before this (start-up settles first: scope, cloud pull). */
let notBefore = 0;
let opts: ListSyncOptions = {};
let timer: number | null = null;
let running = false;
let again = false;
/** Earliest time a service may be asked again (rate limit / failure). */
const holdUntil: Record<Service, number> = { anilist: 0, simkl: 0 };
/** A service told us it is signed out / not connected / not set up: no more
 *  passes for it until the connection changes. */
const stopped: Record<Service, boolean> = { anilist: false, simkl: false };
/** id -> the service's first pass that saw it out of the Queue (per scope, in
 *  memory). One map each: a service that is done with an id, or runs while the
 *  other is held, must not move the other's grace or removal hold. */
const missingSince: Record<Service, Map<string, number>> = { anilist: new Map(), simkl: new Map() };

function clearMissing(): void {
  missingSince.anilist.clear();
  missingSince.simkl.clear();
}

// ---------------------------------------------------------------------------
// Status (read by Settings through useListSyncStatus)
// ---------------------------------------------------------------------------

/** "daily_limit": Simkl's daily limit, held until the reset Rust named
 *  (`quotaUntil`). "quota": a quota stop with no reset time (AniList's, or
 *  Aura's own Simkl lookup budget), retried after `QUOTA_RETRY_MS`. */
export type ListSyncHoldReason = "rate_limited" | "daily_limit" | "quota" | "failed";

export interface ListSyncStatus {
  /** Connected, its Queue sync switch on, and signed in to Stremio. */
  enabled: boolean;
  /** When this service's last pass ended (0: none since start-up / sign-in). */
  lastRunAt: number;
  /** Adds and removals the last pass left unsent (held back or failed). */
  waiting: number;
  /** The retry-at of a hold (0, or in the past: no hold). */
  holdUntil: number;
  /** Why the hold was set (null with no hold). */
  holdReason: ListSyncHoldReason | null;
}

const holdReason: Record<Service, ListSyncHoldReason | null> = { anilist: null, simkl: null };
const lastRunAt: Record<Service, number> = { anilist: 0, simkl: 0 };
const waiting: Record<Service, number> = { anilist: 0, simkl: 0 };
/** The earliest per-id backoff end among the titles the last pass skipped
 *  for it (0: none). Shown as a "failed" hold when no pass-level hold is set;
 *  never gates a pass (the other titles keep syncing). */
const backoffUntil: Record<Service, number> = { anilist: 0, simkl: 0 };
const statusCache: Record<Service, ListSyncStatus | null> = { anilist: null, simkl: null };
const statusListeners = new Set<() => void>();

function emitStatus(): void {
  for (const l of statusListeners) l();
}

function setHold(service: Service, until: number, reason: ListSyncHoldReason): void {
  holdUntil[service] = until;
  holdReason[service] = reason;
  emitStatus();
}

function clearHold(service: Service): void {
  holdUntil[service] = 0;
  holdReason[service] = null;
  backoffUntil[service] = 0;
}

function readStatus(service: Service): ListSyncStatus {
  const c = getScrobbleConnections();
  const enabled = c.scope !== "guest"
    && (service === "anilist" ? c.anilist && c.anilistQueueSync : c.simkl && c.simklQueueSync);
  const next: ListSyncStatus = {
    enabled,
    lastRunAt: lastRunAt[service],
    waiting: waiting[service],
    holdUntil: holdUntil[service],
    holdReason: holdReason[service],
  };
  // No pass-level hold, but titles wait out a per-id retry backoff.
  if (next.holdReason === null && backoffUntil[service] > 0) {
    next.holdUntil = backoffUntil[service];
    next.holdReason = "failed";
  }
  const prev = statusCache[service];
  if (
    prev && prev.enabled === next.enabled && prev.lastRunAt === next.lastRunAt
    && prev.waiting === next.waiting && prev.holdUntil === next.holdUntil
    && prev.holdReason === next.holdReason
  ) {
    return prev;
  }
  statusCache[service] = next;
  return next;
}

function subscribeStatus(cb: () => void): () => void {
  statusListeners.add(cb);
  // `enabled` follows the connection even while no pass runs.
  const offConn = subscribeScrobbleConnections(cb);
  return () => {
    statusListeners.delete(cb);
    offConn();
  };
}

/** Queue sync status for one service: one cached object per service,
 *  replaced only when a field changes. */
export function useListSyncStatus(service: "anilist" | "simkl"): ListSyncStatus {
  return useSyncExternalStore(subscribeStatus, () => readStatus(service));
}

/** The status fields a scope change or a stop forgets. */
function resetStatus(): void {
  for (const s of ["anilist", "simkl"] as Service[]) {
    lastRunAt[s] = 0;
    waiting[s] = 0;
    clearHold(s);
  }
  emitStatus();
}
/** `${service}:${id}` -> consecutive "failed" rows and when it may be asked
 *  again (per scope, in memory, capped at FAILED_BACKOFF_CAP). */
const failBackoff = new Map<string, { n: number; until: number }>();
/** Bumped by resetListSyncRecords: a pass started before it neither writes
 *  its records back nor sends another batch. */
let resetGen = 0;
/** scope -> (auraId -> AniList id) seeded by the importer, merged into the
 *  record by the next load or save (so a pass in flight cannot overwrite
 *  them). Emptied as it is merged. */
const pendingSeeds = new Map<string, Map<string, number>>();
/** scope -> (auraId -> what a local Queue change showed): "started" (it left
 *  the Queue with library progress: graduated, never deleted) or "queued"
 *  (queued again on this device: its tombstone goes). Merged like the seeds,
 *  capped at CAP_PER_SERVICE per scope. */
const pendingMarks = new Map<string, Map<string, "started" | "queued">>();
/** scope -> services whose Queue sync is switched off: every entry recorded
 *  for them loses `created` (reads as "exists", never deleted), so switching
 *  the sync back on never deletes a title that left the Queue while it was
 *  off. Merged like the seeds. */
const pendingPauses = new Map<string, Set<Service>>();
/** scope -> entries the user added explicitly (AniList media ids, Simkl ids,
 *  and the Stremio meta ids Simkl adds were made from, each with the Simkl
 *  ids added under it): every record naming one of the ids loses `created`,
 *  and so does the Simkl record keyed by one of the meta ids when it names no
 *  Simkl id or one added under that meta id (never a record naming another
 *  Simkl id: it owns a different entry). Merged like the seeds, capped. */
interface Disowns {
  anilist: Set<number>;
  simkl: Set<string>;
  simklMeta: Map<string, Set<string>>;
}
const pendingDisowns = new Map<string, Disowns>();
const DISOWN_CAP = 200;
/** scope -> Aura ids the user just matched by hand (a Fix match pick): their
 *  AniList `miss` goes, and a record naming another entry is re-targeted
 *  (`retargetForPick`), so the next pass adds them with the pick. Merged like
 *  the seeds, capped at CAP_PER_SERVICE per scope. */
const pendingUnmiss = new Map<string, Set<string>>();
/** scope -> Aura id -> AniList ids of Fix match picks the user just cleared
 *  ("Use automatic match", or a clear pulled from another device): a record
 *  naming one of them goes (`retargetForClear`), so the next pass asks the
 *  automatic match. Merged like the seeds, capped at CAP_PER_SERVICE per
 *  scope. */
const pendingUnpick = new Map<string, Map<string, Set<number>>>();
/** Consecutive passes that left AniList adds `deferred` (0: the last did not). */
let deferredStreak = 0;
/** Each matched key's AniList id as last seen (`onMatchesChange` diffs it),
 *  null until the first look. Bounded by the match store's own caps. */
let lastPicks: Map<string, number> | null = null;
/** The match store's scope when `lastPicks` was taken: a pick missing after a
 *  scope swap belongs to the other account, never a clear. */
let lastPicksScope = "";
let lastConnKey = "";
/** Simkl was connected again while running (possibly another account, and a
 *  new grant either way): the next Simkl pass makes one call even with
 *  nothing to send, so the reply's `account` can wipe records made under the
 *  old one before they hold back this account's adds. */
let simklProbe = false;
/** AniList account checks (an empty planSync costs no AniList request).
 *  `anilistProbeSeq` is bumped whenever AniList may now answer for another
 *  account (start-up, a scope change, a reconnect, its Queue sync switched
 *  on); `anilistReconnectSeq` takes its value on a reconnect under the same
 *  scope; `anilistProbedSeq` is the newest seq a reply answered. A probe is
 *  due while probed < probe; records with no known account are wiped by the
 *  first reply after an unanswered reconnect. Counters, not flags, so a reply
 *  to a call sent before the reconnect never counts as its answer. */
let anilistProbeSeq = 0;
let anilistReconnectSeq = 0;
let anilistProbedSeq = 0;

function backoffKey(service: Service, id: string): string {
  return `${service}:${id}`;
}

/** Titles a pass skipped for a per-id retry backoff: still not on the site,
 *  so they count as waiting. */
interface BackoffTally {
  n: number;
  /** Earliest backoff end among them (0: none). */
  until: number;
}

/** Count `id` into `tally` when it is in backoff. Returns whether it is. */
function tallyBackoff(service: Service, id: string, now: number, tally: BackoffTally): boolean {
  const b = failBackoff.get(backoffKey(service, id));
  if (!b || b.until <= now) return false;
  tally.n += 1;
  tally.until = tally.until === 0 ? b.until : Math.min(tally.until, b.until);
  return true;
}

function noteFailed(service: Service, id: string): void {
  const key = backoffKey(service, id);
  const n = (failBackoff.get(key)?.n ?? 0) + 1;
  const wait = Math.min(FAILED_RETRY_MS * 2 ** (n - 1), FAILED_BACKOFF_MAX_MS);
  failBackoff.delete(key);
  failBackoff.set(key, { n, until: Date.now() + wait });
  while (failBackoff.size > FAILED_BACKOFF_CAP) {
    const oldest = failBackoff.keys().next().value;
    if (oldest === undefined) break;
    failBackoff.delete(oldest);
  }
}

function noteAnswered(service: Service, id: string): void {
  failBackoff.delete(backoffKey(service, id));
}

/** Graduation: the title was started, so neither service's entry is ever
 *  deleted for it (the records stay, as "exists"). Returns whether it
 *  changed anything. */
function graduate(rec: SyncRecord, id: string): boolean {
  let changed = false;
  const a = rec.anilist[id];
  if (a?.created) { delete a.created; changed = true; }
  const s = rec.simkl[id];
  if (s?.created) { delete s.created; changed = true; }
  return changed;
}

/** Fold any sync pauses, importer seeds and Queue marks for `scope` into `rec`. A seed
 *  never replaces a real record, except a miss (the importer knows the
 *  AniList id). Returns whether `rec` changed. */
function mergeSeeds(scope: string, rec: SyncRecord): boolean {
  let changed = false;
  const disown = pendingDisowns.get(scope);
  if (disown) {
    pendingDisowns.delete(scope);
    for (const r of Object.values(rec.anilist)) {
      if (r.created && r.aid !== undefined && disown.anilist.has(r.aid)) { delete r.created; changed = true; }
    }
    for (const r of Object.values(rec.simkl)) {
      if (r.created && r.s !== undefined && disown.simkl.has(r.s)) { delete r.created; changed = true; }
    }
    // Simkl by record key too: covers an add whose reply named no Simkl id.
    // Only a record with no Simkl id or the one the add named: a record
    // keyed by the series id owns the Queue's entry (often another season),
    // which an add of a different season must never disown. AniList always
    // knows the media id, so the loop above covers it.
    for (const [id, sids] of disown.simklMeta) {
      const s = rec.simkl[id];
      if (s?.created && (s.s === undefined || sids.has(s.s))) { delete s.created; changed = true; }
    }
  }
  const paused = pendingPauses.get(scope);
  if (paused) {
    pendingPauses.delete(scope);
    for (const service of paused) {
      for (const r of Object.values(rec[service])) {
        if (r.created) { delete r.created; changed = true; }
      }
    }
  }
  const unpick = pendingUnpick.get(scope);
  if (unpick) {
    pendingUnpick.delete(scope);
    for (const [id, aids] of unpick) changed = retargetForClear(rec, id, aids) || changed;
  }
  const unmiss = pendingUnmiss.get(scope);
  if (unmiss) {
    pendingUnmiss.delete(scope);
    for (const id of unmiss) changed = retargetForPick(rec, id) || changed;
  }
  const marks = pendingMarks.get(scope);
  if (marks) {
    pendingMarks.delete(scope);
    for (const [id, mark] of marks) {
      if (mark === "started") changed = graduate(rec, id) || changed;
      else if (rec.gone[id] !== undefined) { delete rec.gone[id]; changed = true; }
    }
  }
  const seeds = pendingSeeds.get(scope);
  if (!seeds) return changed;
  pendingSeeds.delete(scope);
  const t = Date.now();
  for (const [id, aid] of seeds) {
    const cur = rec.anilist[id];
    if (cur && !cur.miss) continue;
    rec.anilist[id] = { t, aid };
    changed = true;
  }
  return changed;
}

/** The record key a re-targeted entry's removal rides under (never an Aura
 *  id: no Queue state, no library row, so the ordinary removal path deletes
 *  it once its grace has run, still only while it is PLANNING). One key per
 *  entry: a second re-target inside the grace (a pick of a pick) must not
 *  overwrite the first entry's pending removal. Bounded with the record. */
function retargetKey(id: string, aid: number): string {
  return `${id}#retarget:${aid}`;
}

/** Queue the removal of the entry `id`'s record names when the Queue sync
 *  created it and the title is still queued and not started (a found entry,
 *  "exists", is the user's own and is left alone), then drop the record so
 *  the next pass adds the title's current answer. A pending removal of the
 *  entry the title now wants (`want`, a pick back to an earlier one) is
 *  called off. Returns whether `rec` changed. */
function dropRecordFor(rec: SyncRecord, id: string, want: number | null): boolean {
  const r = rec.anilist[id];
  if (!r || r.aid === undefined) return false;
  if (r.created && r.eid !== undefined && !libraryHasProgress(id)) {
    rec.anilist[retargetKey(id, r.aid)] = { t: Date.now(), aid: r.aid, eid: r.eid, created: true };
  }
  if (want != null) {
    const k = retargetKey(id, want);
    if (rec.anilist[k]) { delete rec.anilist[k]; missingSince.anilist.delete(k); }
  }
  delete rec.anilist[id];
  missingSince.anilist.delete(id);
  return true;
}

/** A Fix match pick changed for `id`: its AniList record must follow it.
 *  A miss goes (the next pass adds the pick). A record naming ANOTHER entry
 *  than the add would now name (a wrong automatic "By title" match, or an
 *  earlier pick) goes too, so the next pass adds the pick's entry: when the
 *  Queue sync created that other entry and the title is still queued and not
 *  started, its removal is queued under `retargetKey` (the old title must not
 *  stay on the user's Planning list); one it only found ("exists") is the
 *  user's own and is left alone. A title no longer queued keeps its record
 *  (the ordinary removal handles it). Returns whether `rec` changed. */
function retargetForPick(rec: SyncRecord, id: string): boolean {
  const r = rec.anilist[id];
  if (!r) return false;
  if (r.miss) { delete rec.anilist[id]; return true; }
  const want = anilistAddRef(id).anilistId;
  if (want == null || r.aid === undefined || r.aid === want) return false;
  if (getManualWatchedState(id) !== "planned") return false;
  return dropRecordFor(rec, id, want);
}

/** A Fix match pick for `id` was cleared ("Use automatic match"): a record
 *  naming one of the cleared picks (`aids`) is dropped by
 *  `retargetForPick`'s rules (the entry goes when the Queue sync created it),
 *  so the next pass asks the automatic match instead of keeping the entry
 *  the user rejected. A record naming any other entry (the automatic answer
 *  already) is left. Returns whether `rec` changed. */
function retargetForClear(rec: SyncRecord, id: string, aids: ReadonlySet<number>): boolean {
  const r = rec.anilist[id];
  if (!r || r.miss || r.aid === undefined || !aids.has(r.aid)) return false;
  // A newer pick of the same title is retargetForPick's.
  if (anilistAddRef(id).anilistId != null) return false;
  if (getManualWatchedState(id) !== "planned") return false;
  return dropRecordFor(rec, id, null);
}

/** Save, unless a reset happened since the pass that holds `rec` began. */
function persist(scope: string, rec: SyncRecord, gen: number): void {
  if (gen !== resetGen) return;
  mergeSeeds(scope, rec);
  saveRecord(scope, rec);
}

function schedule(delay = DEBOUNCE_MS): void {
  if (!started) return;
  if (running) { again = true; return; }
  if (timer !== null) window.clearTimeout(timer);
  const wait = Math.max(delay, notBefore - Date.now());
  timer = window.setTimeout(() => {
    timer = null;
    void runPass();
  }, wait);
}

/** One wake-up for the earliest retry: a held service, or `workAt` (the
 *  earliest time a pending removal or a backed-off id a usable service holds
 *  becomes due, from the last pass; Infinity for none). A removal or a retry
 *  no usable service can act on arms nothing: a reconnect schedules a pass
 *  through onConnChange. */
function scheduleRetry(workAt = Infinity): void {
  const now = Date.now();
  const waits = (["anilist", "simkl"] as Service[])
    .map((s) => holdUntil[s] - now)
    .filter((w) => w > 0);
  const work = Number.isFinite(workAt) ? Math.max(0, workAt - now) + 1000 : Infinity;
  const wait = Math.min(...waits, work);
  if (Number.isFinite(wait)) schedule(Math.max(DEBOUNCE_MS, wait));
}

/** Connected and not told to stop (a hold still counts: it has its own wake). */
function serviceUsable(service: Service): boolean {
  const c = getScrobbleConnections();
  return c[service] && !stopped[service];
}

/** When the next pass has something to do for a usable service: a pending
 *  removal past its grace, or past REMOVE_HOLD_MAX_MS when it waits for an
 *  unanswered title, or a backed-off id (still queued or pending removal) whose
 *  backoff ends, never before that service's hold ends (a due item of a held
 *  service must not wake a pass every few seconds). Infinity when nothing is
 *  due. */
function nextWorkAt(rec: SyncRecord, planned: Set<string>, passStart: number): number {
  let at = Infinity;
  // Only a time after this pass BEGAN counts: something already due then that
  // it did not act on would not be acted on by an immediate re-run either.
  // Not "after now": a large sync's pass takes minutes, and a removal that
  // came due meanwhile was judged too early and has no other wake-up.
  const consider = (t: number) => { if (t > passStart) at = Math.min(at, t); };
  const services: Service[] = (["anilist", "simkl"] as Service[]).filter(serviceUsable);
  if (services.length === 0) return at;
  for (const s of services) {
    for (const [id, since] of missingSince[s]) {
      if (!rec[s][id]) continue;
      const b = failBackoff.get(backoffKey(s, id));
      const free = Math.max(b ? b.until : 0, holdUntil[s]);
      consider(Math.max(since + REMOVE_GRACE_MS, free));
      consider(Math.max(since + REMOVE_HOLD_MAX_MS, free));
    }
  }
  for (const [key, b] of failBackoff) {
    const i = key.indexOf(":");
    const s = key.slice(0, i) as Service;
    const id = key.slice(i + 1);
    if (!services.includes(s)) continue;
    if (planned.has(id) && !rec[s][id]) consider(Math.max(b.until, holdUntil[s]));
  }
  // A hint-less AniList miss is asked again within the hour.
  if (services.includes("anilist")) {
    for (const id of planned) {
      const r = rec.anilist[id];
      if (r?.miss && r.nh) consider(Math.max(r.t + MISS_NOHINT_RETRY_MS, holdUntil.anilist));
    }
  }
  return at;
}

/** Whether the library row shows the title was started. The library holds
 *  only rows that are still in it (`library_get` drops removed ones, and a
 *  Library removal filters the row out first), so this must be asked while
 *  the row is there: on each pass for queued titles, the moment a title
 *  leaves the Queue (`onQueueDiff`) and before a bulk removal
 *  (`graduateListSync`), never only after the removal. */
function itemHasProgress(item: LibraryItem | undefined): boolean {
  if (!item) return false;
  const st = (item.state ?? {}) as Record<string, unknown>;
  const n = (k: string) => (typeof st[k] === "number" ? st[k] as number : 0);
  return n("timeOffset") > 0
    || n("timesWatched") > 0
    || n("flaggedWatched") > 0
    || (typeof st.video_id === "string" && st.video_id.length > 0)
    || (typeof st.lastWatched === "string" && st.lastWatched.length > 0);
}

function libraryHasProgress(id: string): boolean {
  return itemHasProgress((opts.getLibrary?.() ?? []).find((i) => i.id === id));
}

/** The active account scope when the manual-watched store holds its marks,
 *  else null (a guest's or the previous account's Queue is not this one's). */
function activeScope(): string | null {
  const conn = getScrobbleConnections();
  if (!conn.scope || conn.scope === "guest") return null;
  return opts.getManualScope?.() === `user-${conn.scope}` ? conn.scope : null;
}

/** A local Queue change (never a cloud pull: that reloads the store without
 *  per-id diffs). A title that leaves the Queue is checked for library
 *  progress NOW, while its Library row is still in the snapshot (a Library
 *  removal clears the planned mark in the same tick it filters the row out,
 *  before the re-render that drops it from the library ref). A title queued
 *  here again loses its tombstone. */
function onQueueDiff(diffs: WatchedSyncDiff[]): void {
  const found: [string, "started" | "queued"][] = [];
  for (const d of diffs) {
    if (d.oldState === "planned" && d.newState !== "planned") {
      if (libraryHasProgress(d.id)) found.push([d.id, "started"]);
    } else if (d.newState === "planned" && d.oldState !== "planned") {
      found.push([d.id, "queued"]);
    }
  }
  addMarks(found);
}

/** Library rows about to be dropped whose Queue marks clear only LATER, once
 *  the rows are gone (the bulk auto-remove sweep clears them after its cloud
 *  write): a started one graduates now, while its progress can be read. */
export function graduateListSync(items: readonly LibraryItem[]): void {
  addMarks(items.filter(itemHasProgress).map((i) => [i.id, "started"] as [string, "started"]));
}

/** Queue marks for the active scope, written now when no pass holds the
 *  record, else merged by that pass's next save. */
function addMarks(found: readonly [string, "started" | "queued"][]): void {
  if (found.length === 0) return;
  const scope = activeScope();
  if (!scope) return;
  const marks = pendingMarks.get(scope) ?? new Map<string, "started" | "queued">();
  pendingMarks.set(scope, marks);
  for (const [id, mark] of found) {
    marks.delete(id);
    marks.set(id, mark);
  }
  while (marks.size > CAP_PER_SERVICE) {
    const oldest = marks.keys().next().value;
    if (oldest === undefined) break;
    marks.delete(oldest);
  }
  // Written now when no pass holds the record (a restart before the next
  // pass must not lose a graduation); else that pass's next save merges it.
  if (running) return;
  const rec = loadRecord(scope);
  if (mergeSeeds(scope, rec)) saveRecord(scope, rec);
}

/** The removal half shared by both services: which recorded ids left the
 *  Queue, split into forgotten (graduated / never created) and to-delete
 *  (created here, past the grace). Mutates `recs` for the forgotten ones. */
function splitRemovals<T extends { created?: true }>(
  service: Service,
  recs: Record<string, T>,
  planned: Set<string>,
  canDelete: (rec: T) => boolean,
  tally: BackoffTally,
): string[] {
  const now = Date.now();
  const missing = missingSince[service];
  const toDelete: string[] = [];
  for (const id of Object.keys(recs)) {
    if (planned.has(id)) continue;
    const rec = recs[id];
    if (getManualWatchedState(id) !== null || libraryHasProgress(id) || !rec.created || !canDelete(rec)) {
      delete recs[id];
      continue;
    }
    const since = missing.get(id);
    if (since === undefined) { missing.set(id, now); continue; }
    // Inside the grace a removal is not due yet (not waiting); a due one in
    // backoff is waiting.
    if (now - since >= REMOVE_GRACE_MS && !tallyBackoff(service, id, now, tally)) toDelete.push(id);
  }
  return toDelete;
}

/** Take the removals that still wait for an unanswered title
 *  (REMOVE_HOLD_MAX_MS) out of `ids`, in place. Returns how many. One whose
 *  entry (`entryOf`) a queued title's record names too is left in: the heir
 *  check hands the entry over now, while that title is still queued. */
function holdRemovals<T>(
  service: Service,
  recs: Record<string, T>,
  ids: string[],
  entryOf: (rec: T) => number | string | undefined,
): number {
  const now = Date.now();
  const queued = new Set<number | string>();
  for (const id of Object.keys(recs)) {
    const entry = entryOf(recs[id]);
    if (entry !== undefined && getManualWatchedState(id) === "planned") queued.add(entry);
  }
  const due = ids.filter((id) => {
    if (now - (missingSince[service].get(id) ?? 0) >= REMOVE_HOLD_MAX_MS) return true;
    const entry = recs[id] ? entryOf(recs[id]) : undefined;
    return entry !== undefined && queued.has(entry);
  });
  const held = ids.length - due.length;
  ids.splice(0, ids.length, ...due);
  return held;
}

/** splitRemovals' check again, right before a removal batch is built: a later
 *  batch can leave minutes after the pass decided, so a title queued again
 *  since keeps its record (and is not deleted), and one marked or started
 *  since, or whose record lost `created` (a merged mark or pause), is
 *  forgotten as splitRemovals would. Returns the ids still to delete. */
function recheckRemovals<T extends { created?: true }>(
  service: Service,
  recs: Record<string, T>,
  ids: readonly string[],
): string[] {
  const out: string[] = [];
  for (const id of ids) {
    const rec = recs[id];
    if (!rec) continue;
    const state = getManualWatchedState(id);
    if (state === "planned") { missingSince[service].delete(id); continue; }
    if (state !== null || libraryHasProgress(id) || !rec.created) {
      delete recs[id];
      continue;
    }
    out.push(id);
  }
  return out;
}

/** The add half of recheckRemovals: the adds a pass picked, re-read right
 *  before their batch is sent. One no longer queued (removed, marked watched),
 *  started since, or deleted here since (a tombstone) is dropped; it is picked
 *  again by a later pass if it is queued again. */
function recheckAdds<T>(rec: SyncRecord, items: readonly T[], keyOf: (item: T) => string): T[] {
  const now = Date.now();
  return items.filter((item) => {
    const id = keyOf(item);
    return getManualWatchedState(id) === "planned" && !isGone(rec, id, now) && !libraryHasProgress(id);
  });
}

/** Whether `service` may still be sent anything for `scope`: re-read before
 *  every batch, so disconnecting it, switching its Queue sync off or a scope
 *  change mid-pass stops the batches that are left. */
function stillSyncing(service: Service, scope: string): boolean {
  if (activeScope() !== scope) return false;
  const c = getScrobbleConnections();
  return service === "anilist" ? c.anilist && c.anilistQueueSync : c.simkl && c.simklQueueSync;
}

function errCode(e: unknown): string {
  return (typeof e === "string" ? e : e instanceof Error ? e.message : String(e)).trim();
}

/** What an error means for the rest of this service's pass. `quotaUntil`:
 *  when Simkl's daily limit resets (0: unknown, the fixed hold applies). */
function handleError(service: Service, code: string, quotaUntil = 0): void {
  if (code === "rate_limited") setHold(service, Date.now() + RATE_LIMIT_RETRY_MS, "rate_limited");
  else if (code === "quota") {
    if (quotaUntil > Date.now()) setHold(service, quotaUntil, "daily_limit");
    else setHold(service, Date.now() + QUOTA_RETRY_MS, "quota");
  } else if (code === "signed_out" || code === "not_connected" || code === "not_configured") stopped[service] = true;
  else setHold(service, Date.now() + FAILED_RETRY_MS, "failed");
  console.debug(`[list-sync] ${service} stopped: ${code}`);
}

interface ResultRow {
  key: string;
  outcome: string;
  anilistId?: number;
  entryId?: number;
  /** Simkl: the Simkl id of the entry an add created or found. */
  simkl?: string;
}

interface ParsedResults {
  rows: ResultRow[];
  /** AniList: a rate limit stopped the batch part way. */
  rateLimited: boolean;
  /** Simkl: the daily allowance refused a write; rows not sent are "failed". */
  quota: boolean;
  /** Simkl: when its daily limit resets (ms epoch, 0 when not held). */
  quotaUntil: number;
  /** Simkl: the account the reply was made for (an opaque key). */
  account?: string;
}

function parseResults(res: unknown): ParsedResults {
  const rows: ResultRow[] = [];
  if (!isObj(res)) return { rows, rateLimited: false, quota: false, quotaUntil: 0 };
  if (Array.isArray(res.results)) {
    for (const r of res.results) {
      if (!isObj(r) || typeof r.key !== "string" || typeof r.outcome !== "string") continue;
      rows.push({
        key: r.key,
        outcome: r.outcome,
        ...(typeof r.anilistId === "number" ? { anilistId: r.anilistId } : {}),
        ...(typeof r.entryId === "number" ? { entryId: r.entryId } : {}),
        ...(isToken(r.simkl) ? { simkl: r.simkl } : {}),
      });
    }
  }
  return {
    rows,
    rateLimited: res.rateLimited === true,
    quota: res.quota === true,
    quotaUntil: typeof res.quotaUntil === "number" && Number.isFinite(res.quotaUntil) ? res.quotaUntil : 0,
    ...(isToken(res.account) ? { account: res.account } : {}),
  };
}

/** After a batch: what its flags and failed rows mean for the service.
 *  Returns true when the pass should stop for this service. Failed rows are
 *  never recorded, so the retry asks again; the hold makes sure one comes. */
function settleBatch(
  service: Service,
  parsed: ParsedResults,
  sent: string[],
): { stop: boolean; failed: number } {
  const failed = new Set<string>();
  const answered = new Set<string>();
  /** `deferred` rows (AniList: the title match could not ask this pass): not
   *  attempted, so neither a failure (no hold, no per-id backoff) nor an
   *  answer. */
  const deferred = new Set<string>();
  for (const row of parsed.rows) {
    if (row.outcome === "failed") failed.add(row.key);
    else if (row.outcome === "deferred") deferred.add(row.key);
    else answered.add(row.key);
  }
  // A row the reply left out was not done either.
  for (const id of sent) if (!answered.has(id) && !deferred.has(id)) failed.add(id);
  for (const id of answered) noteAnswered(service, id);
  if (parsed.quota) { handleError(service, "quota", parsed.quotaUntil); return { stop: true, failed: failed.size }; }
  if (parsed.rateLimited) { handleError(service, "rate_limited"); return { stop: true, failed: failed.size }; }
  if (failed.size > 0) {
    for (const id of failed) noteFailed(service, id);
    const until = Date.now() + FAILED_RETRY_MS;
    // A longer hold already set keeps its own reason.
    if (until > holdUntil[service]) setHold(service, until, "failed");
    console.debug(`[list-sync] ${service}: ${failed.size} row(s) failed, retry later`);
    return { stop: true, failed: failed.size };
  }
  return { stop: false, failed: 0 };
}

// ---------------------------------------------------------------------------
// AniList
// ---------------------------------------------------------------------------

/** Returns whether any entry was created or deleted, and how many adds and
 *  removals were left unsent (held back, refused or failed). */
async function passAnilist(
  scope: string,
  rec: SyncRecord,
  planned: string[],
  gen: number,
): Promise<{ changed: boolean; waiting: number; backoffUntil: number; deferred: number }> {
  const recs = rec.anilist;
  const plannedSet = new Set(planned);
  const now = Date.now();
  const tally: BackoffTally = { n: 0, until: 0 };
  /** Queued titles whose miss is hint-less (`nh`) and not due again. Not
   *  waiting (they were sent), but unanswered. */
  let unhinted = 0;
  const adds = planned.filter((id) => {
    const r = recs[id];
    if (isGone(rec, id, now)) return false;
    if (r && !(r.miss === true && missDue(r, id, now))) {
      if (r.nh) unhinted += 1;
      return false;
    }
    return !tallyBackoff("anilist", id, now, tally);
  });
  /** Queued titles with no answer yet: in backoff or `unhinted`, then the adds
   *  this pass leaves deferred, failed or with a hint-less miss. Removals wait
   *  for them (`holdRemovals`). A miss of a title whose detail was cached is an
   *  answer even when that detail gives no hints (not an anime, no year). */
  let unanswered = tally.n + unhinted;
  const removeIds = splitRemovals("anilist", recs, plannedSet, (r) => !!r.aid && !!r.eid, tally);
  // A title queued again under another id is the last one in the Queue: asked
  // first, it is answered in time even behind a long list of title lookups.
  if (removeIds.length > 0) adds.reverse();
  let changed = false;
  // With no record there is nothing an account change could hold back: the
  // account is forgotten and the next reply's is adopted, and a pending
  // account check is answered.
  if (Object.keys(recs).length === 0) {
    delete rec.aa;
    anilistProbedSeq = anilistProbeSeq;
  }
  // One call even with nothing to send while an account check is due, or
  // while records exist with no account known (an import's seeds).
  let probe = anilistProbedSeq < anilistProbeSeq
    || (rec.aa === undefined && Object.keys(recs).length > 0);
  /** Rows of a batch that went out but were not done. */
  let unsent = 0;
  /** Adds answered `deferred` (also counted in `unsent`). */
  let deferred = 0;
  /** Removals held back for the unanswered titles. */
  let held = 0;
  /** An add batch had failed rows: the adds left are dropped and only the due
   *  removals still go out. */
  let removalsOnly = false;

  while (adds.length > 0 || removeIds.length > 0 || probe) {
    if (gen !== resetGen) break;
    // The hold a failed add batch set is for the adds, not for these.
    if (stopped.anilist || (!removalsOnly && holdUntil.anilist > Date.now())) break;
    if (!stillSyncing("anilist", scope)) break;
    // The adds were picked when the pass began, and a later batch can leave
    // minutes after: one that left the Queue, was marked, started or deleted
    // here since is dropped (no Planning entry for it), as recheckRemovals
    // does for the removals.
    const addBatch = recheckAdds(rec, adds.splice(0, ANILIST_BATCH), (id) => id);
    const removeBatch: string[] = [];
    // Removals go out only after every add, never in the same call: an add
    // can find ("exists") the very entry a removal names (a pick cleared back
    // to the match it replaced, a second title of the same media), and only
    // its record lets the heir check below keep it. While a queued title is
    // unanswered the ones with no heir yet wait, for REMOVE_HOLD_MAX_MS at
    // most.
    const addsDone = adds.length === 0 && addBatch.length === 0;
    if (addsDone && unanswered > 0) held += holdRemovals("anilist", recs, removeIds, (r) => r.aid);
    const dueRemovals = addsDone ? removeIds.splice(0, ANILIST_BATCH) : [];
    for (const id of recheckRemovals("anilist", recs, dueRemovals)) {
      const r = recs[id];
      // Two Queue titles can be one AniList media (a tt and a kitsu id of the
      // same show): the second add finds the entry the first one made and
      // reads "exists". While another of them is still queued the entry
      // stays, and that title takes over the ownership, so ITS removal
      // deletes it. Queued is read live: a batch can leave minutes after the
      // pass began.
      const heir = Object.keys(recs).find(
        (o) => o !== id && recs[o].aid === r.aid && getManualWatchedState(o) === "planned",
      );
      if (heir) {
        const h = recs[heir];
        h.eid = r.eid;
        // A started heir has graduated: the entry is the user's to keep.
        if (!libraryHasProgress(heir)) h.created = true;
        delete recs[id];
        missingSince.anilist.delete(id);
        continue;
      }
      removeBatch.push(id);
    }
    if (addBatch.length === 0 && removeBatch.length === 0 && !probe) continue;
    probe = false;
    const add: AnilistTitleRef[] = addBatch.map((id) => anilistAddRef(id));
    // Adds that went out with no pick and no hints for want of a cached
    // detail: their miss is recorded `nh` (asked again soon), never the
    // week-long miss a judged title gets.
    const hintless = new Set<string>();
    for (const r of add) {
      if (r.anilistId == null && r.title == null && peekCachedDetailById(r.key) == null) hintless.add(r.key);
    }
    const remove = removeBatch.map((id) => ({
      key: id, anilistId: recs[id].aid as number, entryId: recs[id].eid as number,
    }));
    const seqAtSend = anilistProbeSeq;
    // Records whose account is unknown are trusted only when no reconnect is
    // still unanswered (they were seeded under the account connected now).
    const reconnectOpen = anilistProbedSeq < anilistReconnectSeq;
    let res: unknown;
    try {
      res = await invoke("anilist_list", { scope, action: { kind: "planSync", add, remove } });
    } catch (e) {
      handleError("anilist", errCode(e));
      unsent += addBatch.length + removeBatch.length;
      break;
    }
    if (gen !== resetGen) break;
    const parsed = parseResults(res);
    if (parsed.account) {
      anilistProbedSeq = Math.max(anilistProbedSeq, seqAtSend);
      if (parsed.account !== rec.aa && (rec.aa !== undefined || reconnectOpen)) {
        // The records were made under another AniList account (or a grant
        // since replaced). What they say ("exists", "created", a miss) is
        // about THAT account: forget them (a removal sent for one is refused
        // by Rust's entry id check) and re-derive this account's on a fresh
        // pass. This reply's add rows were made for this account, so they are
        // recorded below.
        const hadRecords = Object.keys(recs).length > 0;
        for (const id of Object.keys(recs)) delete recs[id];
        removeIds.length = 0;
        if (hadRecords) again = true;
      }
      rec.aa = parsed.account;
    }
    const t = Date.now();
    for (const row of parsed.rows) {
      switch (row.outcome) {
        case "created":
          recs[row.key] = {
            t, created: true,
            ...(row.anilistId ? { aid: row.anilistId } : {}),
            ...(row.entryId ? { eid: row.entryId } : {}),
          };
          changed = true;
          break;
        case "exists":
          recs[row.key] = { t, ...(row.anilistId ? { aid: row.anilistId } : {}) };
          break;
        case "unmatched":
          recs[row.key] = hintless.has(row.key) ? { t, miss: true, nh: true } : { t, miss: true };
          if (hintless.has(row.key)) unanswered += 1;
          break;
        case "deleted":
          delete recs[row.key];
          missingSince.anilist.delete(row.key);
          rec.gone[row.key] = t;
          changed = true;
          break;
        case "kept":
          delete recs[row.key];
          missingSince.anilist.delete(row.key);
          break;
        case "deferred":
          // Not attempted (the title match could not ask this pass): nothing
          // recorded, no hold, no per-id backoff; a later pass asks again.
          deferred += 1;
          unsent += 1;
          unanswered += 1;
          break;
        default:
          // "failed": nothing recorded, the retry asks again.
          break;
      }
    }
    persist(scope, rec, gen);
    const settled = settleBatch("anilist", parsed, [...addBatch, ...removeBatch]);
    if (settled.stop) {
      unsent += settled.failed;
      // As in passSimkl: adds can fail for hours (yuna.moe down with a large
      // Queue), and a removal past its hold must not wait for them. AniList's
      // own rate limit still stops everything.
      if (addBatch.length === 0 || removeIds.length === 0 || parsed.rateLimited) break;
      const dropped = adds.splice(0).length;
      unsent += dropped;
      unanswered += settled.failed + dropped;
      removalsOnly = true;
    }
  }
  return {
    changed,
    waiting: adds.length + removeIds.length + held + unsent + tally.n,
    backoffUntil: tally.until,
    deferred,
  };
}

/** Whether an AniList miss is due to be asked again: a judged miss after
 *  MISS_RETRY_MS; a hint-less one (`nh`) after MISS_NOHINT_RETRY_MS, or at
 *  once when the detail is cached now (the add then carries its hints, or
 *  is judged without them for good). */
function missDue(r: AnilistRec, id: string, now: number): boolean {
  if (!r.nh) return now - r.t > MISS_RETRY_MS;
  return now - r.t > MISS_NOHINT_RETRY_MS || peekCachedDetailById(id) != null;
}

/** Whether every season-1 video of a cached detail carries the same
 *  AIOMetadata `anilist_id` (the Detail row's exact season id, which beats a
 *  pick). */
function seasonOneHasExactId(detail: MetaDetail | null): boolean {
  let id: number | null = null;
  for (const v of detail?.videos ?? []) {
    if ((v.season ?? 0) !== 1) continue;
    const a = v.anilist_id;
    if (typeof a !== "number" || !(a > 0)) return false;
    if (id === null) id = a;
    else if (id !== a) return false;
  }
  return id !== null;
}

/** Whether a cached detail lists any video with a numeric season. Only a
 *  series WITHOUT one keeps a title-level Fix match pick: that is the only
 *  place the Detail row writes one (with seasons it reads and writes only the
 *  selected season, so an older title-level pick is out of sight and can no
 *  longer be cleared there). No cached detail counts as none. */
function hasNumericSeason(detail: MetaDetail | null): boolean {
  return (detail?.videos ?? []).some((v) => typeof v.season === "number");
}

/** One AniList Planning add: title level (Planning a series is its first
 *  season). The user's Fix match pick is its exact `anilistId` (a movie's
 *  title-level one; a series' season-1 one, else its title-level one only
 *  while it lists no numeric season), unless AIOMetadata names the season
 *  itself; with no pick, the strict title match's hints from the CACHED
 *  detail (no meta fetch), for an anime only (the Detail page's AniList row
 *  has the same gate: a Queue title of any kind lands here). */
function anilistAddRef(id: string): AnilistTitleRef {
  const detail = peekCachedDetailById(id);
  const mediaType = detail?.media_type;
  const isMovie = (mediaType ?? "").toLowerCase() === "movie";
  const pick = isMovie
    ? getAnilistPick(id, null)
    : !seasonOneHasExactId(detail)
      ? getAnilistPick(id, 1) ?? (hasNumericSeason(detail) ? null : getAnilistPick(id, null))
      : null;
  const ref: AnilistTitleRef = { key: id, id, ...(mediaType ? { mediaType } : {}), season: null };
  // `pick`: Rust ignores it on a season Fribb splits into cours.
  if (pick) return { ...ref, anilistId: pick.a, pick: true };
  if (!detail || !isAnimeMeta(detail)) return ref;
  const hints = titleMatchHints(detail, detail.videos, null, isMovie);
  if (!hints) return ref;
  return {
    ...ref,
    title: hints.title,
    year: hints.year,
    ...(hints.episodes != null ? { episodes: hints.episodes } : {}),
  };
}

// ---------------------------------------------------------------------------
// Simkl
// ---------------------------------------------------------------------------

/** Returns how many adds and removals were left unsent (held back, refused
 *  or failed). */
async function passSimkl(
  scope: string,
  rec: SyncRecord,
  planned: string[],
  gen: number,
): Promise<{ waiting: number; backoffUntil: number }> {
  const recs = rec.simkl;
  const plannedSet = new Set(planned);
  const now = Date.now();
  type AddItem = { key: string; kind: SimklKind; title?: string; year?: number; ids: Record<string, string | number> };
  const adds: AddItem[] = [];
  const tally: BackoffTally = { n: 0, until: 0 };
  /** Queued tt / tmdb ids held back for want of cached meta: still waiting. */
  let noMeta = 0;
  for (const id of planned) {
    const r = recs[id];
    if (r && !(r.miss === true && now - r.t > MISS_RETRY_MS)) continue;
    if (isGone(rec, id, now) || tallyBackoff("simkl", id, now, tally)) continue;
    const detail = peekCachedDetailById(id);
    const item = simklItemFor(id, detail?.media_type ?? null, detail);
    if (!item) {
      // A tt or tmdb id with no cached meta waits for a later pass (no meta
      // fetch from here): neither says movie or show, so simklItemFor answers
      // null until the meta is cached. It counts as waiting, so the status
      // never says "nothing waiting" over it, and as unanswered. Only an id
      // Simkl cannot take at all (no recognised id) is recorded as a miss.
      if (/^(tt\d+|tmdb:\d+)/i.test(id.trim())) noMeta += 1;
      else recs[id] = { t: now, miss: true };
      continue;
    }
    const year = detail?.release_info ? Number.parseInt(detail.release_info, 10) : NaN;
    adds.push({
      key: id,
      kind: item.kind,
      ...(detail?.name ? { title: detail.name } : {}),
      ...(Number.isFinite(year) && year > 1800 ? { year } : {}),
      ids: item.ids,
    });
  }
  /** Queued titles with no answer yet, as in passAnilist. A title with no
   *  cached meta is one: never asked, it can be the entry a removal names. */
  let unanswered = tally.n + noMeta;
  // Only an entry whose Simkl id the add recorded is ever deleted: the
  // removal names that id, so a row missing the title's own external ids
  // (a default all-items anime row has no kitsu) can never strand it.
  const removeIds = splitRemovals("simkl", recs, plannedSet, (r) => !!r.s, tally);
  // The last-queued title first, as in passAnilist: a large first sync has
  // only a few lookups per pass.
  if (removeIds.length > 0) adds.reverse();
  if (Object.keys(recs).length === 0) simklProbe = false;
  let probe = simklProbe;
  /** Rows of a batch that went out but were not done. */
  let unsent = 0;
  /** Removals held back for the unanswered titles. */
  let held = 0;
  /** An add batch could not be finished now (failed rows, the lookup budget):
   *  the adds left are dropped and only the due removals still go out. */
  let removalsOnly = false;

  while (adds.length > 0 || removeIds.length > 0 || probe) {
    if (gen !== resetGen) break;
    // The hold a half-answered add batch set is for the adds, not for these.
    if (stopped.simkl || (!removalsOnly && holdUntil.simkl > Date.now())) break;
    if (!stillSyncing("simkl", scope)) break;
    // Adds re-read against the live Queue, as in passAnilist.
    const addBatch = recheckAdds(rec, adds.splice(0, SIMKL_BATCH), (a) => a.key);
    // Removals never share a call with adds, and the ones with no heir yet
    // wait for the unanswered titles, REMOVE_HOLD_MAX_MS at most, as in
    // passAnilist.
    const addsDone = adds.length === 0 && addBatch.length === 0;
    if (addsDone && unanswered > 0) held += holdRemovals("simkl", recs, removeIds, (r) => r.s);
    const dueRemovals = addsDone ? removeIds.splice(0, SIMKL_BATCH) : [];
    const removeBatch = recheckRemovals("simkl", recs, dueRemovals);
    const remove: { key: string; simkl: string }[] = [];
    for (const id of removeBatch) {
      const r = recs[id];
      if (!r?.s) { delete recs[id]; missingSince.simkl.delete(id); continue; }
      // Two Queue titles can be one Simkl entry (a tt and a kitsu id of the
      // same show). While another of them is still queued the entry stays,
      // and that title takes over the ownership, so ITS removal deletes it.
      // Queued is read live: a batch can leave minutes after the pass began.
      const heir = Object.keys(recs).find(
        (o) => o !== id && recs[o].s === r.s && getManualWatchedState(o) === "planned",
      );
      if (heir) {
        // A started heir has graduated: the entry is the user's to keep.
        if (!libraryHasProgress(heir)) recs[heir].created = true;
        delete recs[id];
        missingSince.simkl.delete(id);
        continue;
      }
      remove.push({ key: id, simkl: r.s });
    }
    if (addBatch.length === 0 && remove.length === 0 && !probe) continue;
    probe = false;
    let res: unknown;
    try {
      res = await invoke("simkl_list", {
        scope,
        action: { kind: "planSync", add: addBatch, remove, ...(rec.sa ? { account: rec.sa } : {}) },
      });
    } catch (e) {
      const code = errCode(e);
      if (code === "quota") await refreshSimklBudget(scope);
      handleError("simkl", code, code === "quota" ? simklQuotaUntil(scope) : 0);
      unsent += addBatch.length + remove.length;
      break;
    }
    if (gen !== resetGen) break;
    noteSimklBudget(scope, res);
    const parsed = parseResults(res);
    simklProbe = false;
    if (parsed.account && parsed.account !== rec.sa) {
      // The records were made under another Simkl account (or none was known
      // yet). What they say ("created", "exists", a miss) is about THAT
      // account: forget them all (Rust already refused their removals) and
      // re-derive this account's on a fresh pass. This reply's add rows were
      // made for this account, so they are recorded below.
      const hadRecords = Object.keys(recs).length > 0;
      for (const id of Object.keys(recs)) delete recs[id];
      removeIds.length = 0;
      rec.sa = parsed.account;
      if (hadRecords) again = true;
    }
    const kinds = new Map(addBatch.map((a) => [a.key, a.kind] as const));
    const t = Date.now();
    for (const row of parsed.rows) {
      const k = kinds.get(row.key);
      const s = row.simkl;
      switch (row.outcome) {
        case "created":
          recs[row.key] = { t, created: true, ...(k ? { k } : {}), ...(s ? { s } : {}) };
          break;
        case "exists":
          recs[row.key] = { t, ...(k ? { k } : {}), ...(s ? { s } : {}) };
          break;
        case "unmatched":
          recs[row.key] = { t, miss: true };
          break;
        case "deleted":
          delete recs[row.key];
          missingSince.simkl.delete(row.key);
          rec.gone[row.key] = t;
          break;
        case "kept":
          delete recs[row.key];
          missingSince.simkl.delete(row.key);
          break;
        default:
          // "failed": nothing recorded, the retry asks again.
          break;
      }
    }
    persist(scope, rec, gen);
    const settled = settleBatch("simkl", parsed, [...addBatch.map((a) => a.key), ...remove.map((r) => r.key)]);
    if (settled.stop) {
      unsent += settled.failed;
      // A title on no Simkl list costs a lookup and Rust allows 100 a day, so
      // a large first sync leaves adds unanswered for days: a removal past its
      // hold must not wait for them. Every answered add is recorded above (the
      // heir check sees it). Simkl's own limits still stop everything.
      if (addBatch.length === 0 || removeIds.length === 0) break;
      if (parsed.rateLimited || parsed.quotaUntil > Date.now()) break;
      const dropped = adds.splice(0).length;
      unsent += dropped;
      unanswered += settled.failed + dropped;
      removalsOnly = true;
    }
  }
  return { waiting: adds.length + removeIds.length + held + unsent + tally.n + noMeta, backoffUntil: tally.until };
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

/** Stamp a finished service pass for the status, unless the scope moved
 *  while it ran (its numbers are another account's). */
function noteRun(service: Service, scope: string, left: { waiting: number; backoffUntil: number }): void {
  if (activeScope() !== scope) return;
  lastRunAt[service] = Date.now();
  waiting[service] = left.waiting;
  backoffUntil[service] = left.backoffUntil;
  emitStatus();
}

async function runPass(): Promise<void> {
  if (!started || running) return;
  const conn = getScrobbleConnections();
  if (conn.scope === "guest") return;
  if (!conn.anilistQueueSync && !conn.simklQueueSync) return;
  // The manual-watched store must hold THIS account's marks, or the guest's
  // (or the previous account's) Queue would be pushed, and this account's
  // created entries read as removed.
  const manualScope = opts.getManualScope?.() ?? null;
  if (manualScope !== `user-${conn.scope}`) return;
  // Simkl's daily limit, learned anywhere (a list read, a scrobble's reply
  // seen by the scheduler): no pass is attempted until the reset.
  const quotaUntil = conn.simkl ? simklQuotaUntil(conn.scope) : 0;
  if (quotaUntil > holdUntil.simkl) setHold("simkl", quotaUntil, "daily_limit");
  const useAnilist = conn.anilist && conn.anilistQueueSync && !stopped.anilist && holdUntil.anilist <= Date.now();
  const useSimkl = conn.simkl && conn.simklQueueSync && !stopped.simkl && holdUntil.simkl <= Date.now();
  // Only a hold's own wake here: pending removals for a service that cannot
  // run are not a reason to wake every minute (a reconnect schedules a pass).
  if (!useAnilist && !useSimkl) { scheduleRetry(); return; }

  running = true;
  const scope = conn.scope;
  const gen = resetGen;
  const passStart = Date.now();
  let workAt = Infinity;
  /** When deferred AniList adds are asked again (Infinity: none). */
  let deferredRetryAt = Infinity;
  try {
    const rec = loadRecord(scope);
    mergeSeeds(scope, rec);
    const planned = getPlannedQueue();
    const plannedSet = new Set(planned);
    // Forget "missing" marks for ids that came back.
    for (const missing of Object.values(missingSince)) {
      for (const id of [...missing.keys()]) {
        if (plannedSet.has(id)) missing.delete(id);
      }
    }
    // A queued title the library shows started has graduated: record it
    // while the row is visible, since a later Library removal takes the row
    // (and the evidence) with it.
    const lib = opts.getLibrary?.() ?? [];
    if (lib.length > 0 && planned.length > 0) {
      const byId = new Map(lib.map((i) => [i.id, i] as const));
      for (const id of planned) {
        if ((rec.anilist[id]?.created || rec.simkl[id]?.created) && itemHasProgress(byId.get(id))) {
          graduate(rec, id);
        }
      }
    }
    if (useAnilist) {
      // The hold (if any) has run out: its reason goes with it.
      clearHold("anilist");
      const res = await passAnilist(scope, rec, planned, gen);
      if (res.changed) invalidateAnilistSnapshot();
      noteRun("anilist", scope, res);
      // Deferred adds were not attempted: ask again later (sooner than any
      // hold, longer each pass that still defers).
      if (res.deferred > 0) {
        deferredRetryAt = Date.now() + Math.min(DEFERRED_RETRY_MS * 2 ** deferredStreak, FAILED_RETRY_MS);
        deferredStreak = Math.min(deferredStreak + 1, 8);
      } else {
        deferredStreak = 0;
      }
    }
    // The account may have switched, or Simkl been disconnected or its Queue
    // sync switched off, while AniList answered.
    if (useSimkl && stillSyncing("simkl", scope)) {
      clearHold("simkl");
      noteRun("simkl", scope, await passSimkl(scope, rec, planned, gen));
    }
    if (gen === resetGen) {
      // Drop stale missing marks (ids the service no longer records) and
      // backoffs for ids neither queued nor pending removal.
      for (const s of ["anilist", "simkl"] as Service[]) {
        for (const id of [...missingSince[s].keys()]) {
          if (!rec[s][id]) missingSince[s].delete(id);
        }
      }
      for (const key of [...failBackoff.keys()]) {
        const i = key.indexOf(":");
        const id = key.slice(i + 1);
        if (!plannedSet.has(id) && !missingSince[key.slice(0, i) as Service].has(id)) failBackoff.delete(key);
      }
      persist(scope, rec, gen);
      workAt = Math.min(nextWorkAt(rec, plannedSet, passStart), deferredRetryAt);
    }
  } catch (e) {
    console.debug("[list-sync] pass failed:", errCode(e));
  } finally {
    running = false;
  }
  if (again) { again = false; schedule(); return; }
  scheduleRetry(workAt);
}

function onConnChange(): void {
  const c = getScrobbleConnections();
  const key = `${c.scope}|${c.anilist}|${c.simkl}|${c.anilistQueueSync}|${c.simklQueueSync}`;
  if (key === lastConnKey) return;
  const scopeChanged = !lastConnKey.startsWith(`${c.scope}|`);
  // Simkl coming into play (a reconnect, or its Queue sync switched back on)
  // sends one call even with nothing to send, to learn the account.
  const prev = lastConnKey.split("|");
  if (
    lastConnKey !== "" && !scopeChanged && c.simkl && c.simklQueueSync
    && (prev[2] !== "true" || prev[4] !== "true")
  ) {
    simklProbe = true;
  }
  const hadKey = lastConnKey !== "";
  lastConnKey = key;
  // A change is a fresh start only for the service it touched (connected or
  // its Queue sync switch): switching one service's sync must not lift the
  // other's quota hold or stop. A scope change restarts both.
  const anilistChanged = scopeChanged || prev[1] !== String(c.anilist) || prev[3] !== String(c.anilistQueueSync);
  const simklChanged = scopeChanged || prev[2] !== String(c.simkl) || prev[4] !== String(c.simklQueueSync);
  // AniList may now answer for another account (start-up, a new scope, a
  // reconnect, or its sync back on after a gap in which it could have
  // changed): the next AniList pass checks the account, at no AniList cost.
  if (anilistChanged && c.anilist) {
    anilistProbeSeq += 1;
    if (hadKey && !scopeChanged && prev[1] !== "true") anilistReconnectSeq = anilistProbeSeq;
  }
  if (anilistChanged) { stopped.anilist = false; clearHold("anilist"); }
  if (simklChanged) { stopped.simkl = false; clearHold("simkl"); }
  if (scopeChanged) {
    clearMissing();
    failBackoff.clear();
    touchScope(c.scope);
    resetStatus();
  } else if (anilistChanged || simklChanged) {
    emitStatus();
  }
  // A service whose Queue sync is off stops managing its list: what Aura
  // created there reads as "exists" from now on.
  const paused: Service[] = [];
  if (!c.anilistQueueSync) paused.push("anilist");
  if (!c.simklQueueSync) paused.push("simkl");
  if (paused.length > 0) pauseServices(c.scope, paused);
  schedule();
}

/** The user added a title to a list explicitly: it is theirs, so no record
 *  may own it (a Simkl removal names only the Simkl id, and the user may have
 *  re-added the very entry an earlier Queue add created). Now when no pass is
 *  running, else by that pass's save. */
function onListEntryAdded(ev: Event): void {
  const d = (ev as CustomEvent<ListEntryAddedDetail>).detail;
  if (!d || !d.scope || d.scope === "guest") return;
  if (d.service !== "anilist" && d.service !== "simkl") return;
  const aid = d.service === "anilist" && typeof d.anilistId === "number" && d.anilistId > 0 ? d.anilistId : null;
  const sid = d.service === "simkl" && typeof d.simkl === "string" && d.simkl ? d.simkl : null;
  // AniList disowns by media id only (always known): a meta id would reach
  // the series record, which owns the Queue's entry for another season.
  const meta = d.service === "simkl" && typeof d.metaId === "string" && d.metaId ? d.metaId : null;
  if (aid === null && sid === null && meta === null) return;
  let set = pendingDisowns.get(d.scope);
  if (!set) {
    set = { anilist: new Set(), simkl: new Set(), simklMeta: new Map() };
    pendingDisowns.set(d.scope, set);
  }
  if (aid !== null) set.anilist.add(aid);
  if (sid !== null) set.simkl.add(sid);
  if (meta !== null) {
    const sids = set.simklMeta.get(meta) ?? new Set<string>();
    set.simklMeta.delete(meta);
    set.simklMeta.set(meta, sids);
    if (sid !== null) {
      sids.add(sid);
      while (sids.size > DISOWN_CAP) {
        const oldest = sids.values().next().value;
        if (oldest === undefined) break;
        sids.delete(oldest);
      }
    }
  }
  for (const s of [set.anilist, set.simkl, set.simklMeta] as (Set<unknown> | Map<unknown, unknown>)[]) {
    while (s.size > DISOWN_CAP) {
      const oldest = s.keys().next().value;
      s.delete(oldest);
    }
  }
  if (running) return;
  const rec = loadRecord(d.scope);
  if (mergeSeeds(d.scope, rec)) saveRecord(d.scope, rec);
}

/** The match store changed (a pick, a clear, a pull, an account swap): every
 *  title with a NEW or changed pick loses its AniList `miss` or its record of
 *  another entry (`retargetForPick`; now when no pass holds the record, else
 *  by that pass's save) and a pass is nudged, so the Queue adds it with the
 *  pick. A CLEARED pick (same scope only: after a swap a missing pick is the
 *  other account's) drops a record naming it (`retargetForClear`), so the
 *  next pass asks the automatic match. */
function onMatchesChange(): void {
  const wire = getAnilistMatchesWire();
  const pickScope = getAnilistMatchesScope();
  const cur = new Map<string, number>();
  for (const [k, e] of Object.entries(wire.e)) if (isPick(e)) cur.set(k, e.a);
  const prev = lastPicks;
  const sameScope = pickScope === lastPicksScope;
  lastPicks = cur;
  lastPicksScope = pickScope;
  if (prev === null) return;
  const ids: string[] = [];
  for (const [k, a] of cur) {
    if (prev.get(k) === a) continue;
    const root = splitMatchKey(k)?.rootId;
    if (root) ids.push(root);
  }
  const cleared = new Map<string, Set<number>>();
  if (sameScope) {
    for (const [k, a] of prev) {
      if (cur.has(k)) continue;
      const root = splitMatchKey(k)?.rootId;
      if (!root) continue;
      const aids = cleared.get(root) ?? new Set<number>();
      aids.add(a);
      cleared.set(root, aids);
    }
  }
  if (ids.length === 0 && cleared.size === 0) return;
  const scope = activeScope();
  if (!scope) return;
  if (ids.length > 0) {
    const set = pendingUnmiss.get(scope) ?? new Set<string>();
    pendingUnmiss.set(scope, set);
    for (const id of ids) { set.delete(id); set.add(id); }
    while (set.size > CAP_PER_SERVICE) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }
  if (cleared.size > 0) {
    const map = pendingUnpick.get(scope) ?? new Map<string, Set<number>>();
    pendingUnpick.set(scope, map);
    for (const [id, aids] of cleared) {
      const had = map.get(id);
      map.delete(id);
      map.set(id, had ? new Set([...had, ...aids]) : aids);
    }
    while (map.size > CAP_PER_SERVICE) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  if (!running) {
    const rec = loadRecord(scope);
    if (mergeSeeds(scope, rec)) saveRecord(scope, rec);
  }
  schedule();
}

/** Strip `created` from every record of `services` in `scope` (now when no
 *  pass is running, else by that pass's save). */
function pauseServices(scope: string, services: Service[]): void {
  if (!scope || scope === "guest") return;
  let set = pendingPauses.get(scope);
  if (!set) { set = new Set(); pendingPauses.set(scope, set); }
  for (const s of services) set.add(s);
  if (running) return;
  const rec = loadRecord(scope);
  if (mergeSeeds(scope, rec)) saveRecord(scope, rec);
}

/** Forget every list-sync record on this device (every scope) and every
 *  pending removal. Call it BEFORE a bulk reload of the Queue (Settings >
 *  Storage clearing the manual marks, a backup restore), so the reload never
 *  reads as the user removing titles: nothing recorded before it is deleted
 *  remotely. A title the Queue holds again later is recorded as "exists" (no
 *  write, never deleted), which is the safe direction. A pass in flight stops
 *  before its next batch and writes nothing back. */
export function resetListSyncRecords(): void {
  resetGen += 1;
  clearMissing();
  failBackoff.clear();
  pendingSeeds.clear();
  pendingMarks.clear();
  pendingPauses.clear();
  pendingDisowns.clear();
  pendingUnmiss.clear();
  pendingUnpick.clear();
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(STORAGE_PREFIX)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch { /* storage unavailable: the gen bump still stops a pass in flight */ }
}

/** Record AniList ids the importer put in the Queue (from AniList Planning) as
 *  "exists", so the next pass needs no AniList read for them and a later
 *  removal from the Queue only forgets them. `items` maps the Aura id to its
 *  AniList id. Merged into the stored record now when no pass is running,
 *  else by that pass's next save. */
export function seedListSyncExists(scope: string, items: Iterable<readonly [string, number]>): void {
  if (!scope || scope === "guest") return;
  let seeds = pendingSeeds.get(scope);
  if (!seeds) { seeds = new Map(); pendingSeeds.set(scope, seeds); }
  for (const [id, aid] of items) {
    if (id && Number.isInteger(aid) && aid > 0) seeds.set(id, aid);
  }
  if (seeds.size === 0) { pendingSeeds.delete(scope); return; }
  // Cap what waits in memory the same way the record is capped.
  while (seeds.size > CAP_PER_SERVICE) {
    const oldest = seeds.keys().next().value;
    if (oldest === undefined) break;
    seeds.delete(oldest);
  }
  if (running) return;
  const rec = loadRecord(scope);
  mergeSeeds(scope, rec);
  saveRecord(scope, rec);
}

/** Start the Queue mirror. Returns the cleanup. Safe to call once; a second
 *  call while running is a no-op whose cleanup does nothing. */
export function startListSync(options: ListSyncOptions = {}): () => void {
  if (started) return () => {};
  started = true;
  opts = options;
  notBefore = Date.now() + START_DELAY_MS;
  const offManual = onManualWatchedChange(() => schedule());
  const offDiff = onWatchedSync(onQueueDiff);
  const offConn = subscribeScrobbleConnections(onConnChange);
  window.addEventListener(LIST_ENTRY_ADDED_EVENT, onListEntryAdded);
  lastPicks = null;
  onMatchesChange();
  const offMatches = subscribeAnilistMatches(onMatchesChange);
  onConnChange();
  return () => {
    started = false;
    offManual();
    offDiff();
    offConn();
    offMatches();
    window.removeEventListener(LIST_ENTRY_ADDED_EVENT, onListEntryAdded);
    if (timer !== null) { window.clearTimeout(timer); timer = null; }
    opts = {};
    again = false;
    clearMissing();
    failBackoff.clear();
    pendingSeeds.clear();
    pendingMarks.clear();
    pendingPauses.clear();
    pendingDisowns.clear();
    pendingUnmiss.clear();
    pendingUnpick.clear();
    deferredStreak = 0;
    lastPicks = null;
    lastPicksScope = "";
    lastConnKey = "";
    simklProbe = false;
    anilistProbeSeq = 0;
    anilistReconnectSeq = 0;
    anilistProbedSeq = 0;
    resetStatus();
  };
}
