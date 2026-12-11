// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// simklStore - one title's Simkl list row (status, rating, episode counts) for
// the Detail hero's Simkl tier (AnilistDetailBlock.tsx SimklHeroRow). Data
// only, no UI; anilistStore.ts is the model.
//
// API
//   useSimklTitle(ref | null)  -> SimklTitleState
//       { state: "off"|"loading"|"unmatched"|"ready"|"error", row }
//       ref = { kind, ids } from anilistStore `simklItemFor`. Read once when a
//       surface asks (the Detail page opening), never polled. Rust answers from
//       its activities-gated library snapshot (`simkl_list` status with
//       `detail: true`), so a read is local unless the snapshot is due its
//       `/sync/activities` check.
//   rateSimklTitle(ref, row, rating 0..10, title, season?) -> Promise<boolean>
//       Optimistic, rolled back on failure (anilistStore `setSimklRating`
//       raises the toast). Rates by the matched row's OWN Simkl id and kind,
//       so the write lands on exactly the row shown: a listed title only
//       (rating a title on no list would make Simkl file it somewhere).
//   noteSimklRated()  the AniList dock mirrored a score to Simkl: cached rows
//       go stale and a mounted row re-reads (Rust patched its snapshot).
//   simklFreshness() -> { readAt, failedAt, quotaUntil, quotaFrom, reserveAt, lowBudget }
//   forceSimklCheck({ automatic }) -> Promise<void>
//       The list freshness ring's read time (Rust's last activities check,
//       from every status reply's `checkedAtMs`) and its forced re-check
//       (every row on screen re-reads with `force: true`, or one bare forced
//       call when none is). `automatic`: the scheduler's own check (not a
//       click), which Rust's low-budget reserve may answer from the snapshot.
//
// Daily limit (2026-12-10, spec
// docs/superpowers/specs/2026-12-10-simkl-daily-limit-design.md): a "quota"
// answer is NOT a failure (no 2 min retry, no amber ring): it is the hold,
// whose reset (`quotaUntil`, from Rust through simklBudget.ts) the scheduler
// waits for. The scheduler's own check that the reserve answered from the
// snapshot (`reserved`) stamps `reserveAt`, which the scheduler counts as a
// read; a row or hover read the reserve answered stamps nothing. Every read
// nobody clicked is sent `automatic: true`.
//   simklLinkFor(state, title, kind?) -> string | null
//       Where the Simkl row links: the matched row's own page
//       (`row.url`: simkl.com/{movies|tv|anime}/{id}/{slug}), else for a title
//       on no list `state.url` (its page when a lookup already named its Simkl
//       id, else Simkl's documented `api.simkl.com/redirect?to=simkl&<id>`
//       301 to its page; never fetched by Aura, only opened), else a
//       simkl.com search for `title`. Open it with the system browser (the
//       AniList row's siteUrl path). null only with no title either.
//   addSimklTitle(ref, status, title, season?, metaId?) -> Promise<SimklAddResult | SimklAddFailure>
//       The Detail hero's "Add to Simkl" for a title on no list (state
//       "unmatched", not `unresolved`): resolved exactly like the row (season
//       scope, split parts), added with `status` (simklAddStatuses(kind):
//       movies skip watching / hold). Never moves a title that is on a list
//       already (outcome "exists", nothing sent, an info toast names its
//       status). Not Queue-owned: listSync is told (anilistStore
//       LIST_ENTRY_ADDED_EVENT) so a Queue removal never deletes it. On
//       success the row re-reads (Rust patched its snapshot). `{ error }` =
//       failed: "quota", "unmatched" (also "not_ready", toasted as "could not
//       find it"), "signed_out" (also not_connected, no toast) or "failed".
//       Rating a title on no Simkl list is NOT offered (rateSimklTitle needs
//       a listed row: Simkl files a rating of an unlisted title on a list of
//       its own choosing), so rating an unlisted title means adding it first.
//   useSimklSeasons(simklId | null) -> SimklSeasonsState
//       One show's per-season counts (`simkl_list` `seasons`: Simkl's
//       `/sync/watched?extended=counters` for that one item, cached in Rust
//       until `/sync/activities` moves). Only a non-anime show in progress asks.
//
// Season scope (2026-12-04): an anime ref may carry `season` and `episode`
// (`SimklSeasonScope`). Simkl keeps one anime row per cour, so Rust narrows
// the match to the selected season's (and a split season's part's) exact
// AniList / MAL ids by the same Fribb rules as the AniList row; it answers
// `parts` for a split season and `unresolved` when several cours exist and
// none is exactly this season's (shown "Not matched", never the IMDb id's
// row, which is another season's).
//
// Cache: per item (scope + kind + ids + season scope), LRU 40, TTL 3 min,
// in-flight reads joined; season counts per Simkl id, LRU 20, TTL 3 min. A
// failed title read expires after the freshness scheduler's 2 min retry
// (`FAIL_RETRY_MS`, so a row's own re-read joins the scheduler's forced one
// instead of asking Simkl every 30 s), a failed season-count read after 30 s;
// a row still showing either re-reads then (one timer per mounted row). Both
// dropped on a scope or connection change and on any
// `aura:scrobble-auth-changed` that may concern Simkl.
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getScrobbleConnections, subscribeScrobbleConnections, useScrobbleConnections } from "./scrobbleConn";
import {
  LIST_ENTRY_ADDED_EVENT,
  parseCourParts,
  setSimklRating,
  type CourPart,
  type ListEntryAddedDetail,
  type SimklItemRef,
  type SimklKind,
} from "./anilistStore";
import { showAppToast } from "./AppToast";
import { FAIL_RETRY_MS, lowBudgetStands, pastStamp } from "./freshnessRules";
import {
  clearSimklBudget,
  noteSimklBudget,
  refreshSimklBudget,
  simklBudgetState,
  simklQuotaSentence,
  simklQuotaUntil,
  subscribeSimklBudget,
} from "./simklBudget";

/** Simkl's list statuses (`/sync/all-items` `status`). */
export type SimklStatus = "watching" | "plantowatch" | "completed" | "hold" | "dropped";

export interface SimklRow {
  status: SimklStatus | null;
  /** 1..10, 0 = not rated. */
  rating: number;
  /** The row's own Simkl id (what a rating names). */
  simkl: string | null;
  /** The row's own kind ("anime" rows rate under the anime bucket). */
  itemKind: SimklKind | null;
  watched: number | null;
  total: number | null;
  /** The row's simkl.com page (Rust `simkl_page_url`), else null. */
  url: string | null;
  /** Rust picked this row as the latest of several cours the ids name (an
   *  anime read with no season): fine to show, never a write target for the
   *  AniList score mirror (it is a guess, not this title's own row). */
  latestCour?: boolean;
}

export interface SimklTitleState {
  state: "off" | "loading" | "unmatched" | "ready" | "error";
  row: SimklRow | null;
  /** A title on no list: its simkl.com page, or Simkl's redirect to it, by
   *  the ids the row is matched on (null when unresolved / not known). */
  url?: string | null;
  /** The parts of a split anime season (Rust `parts`), else null. */
  parts: CourPart[] | null;
  /** Several cours and none is exactly the selected season's: not matched. */
  unresolved: boolean;
  /** The answer shown is the last one for the same item while a new season
   *  scope (a part switch) is read: show it, but write nothing against it. */
  pending?: boolean;
  /** When Rust last checked Simkl for the snapshot this answer came from (the
   *  reply's `checkedAtMs`, ms epoch), 0 when unknown. */
  readAt: number;
}

/** The selected season of an anime (and the episode that picks a split
 *  season's cour: the current one, or a picked part's offset + 1). */
export interface SimklSeasonScope {
  season: number;
  /** Sent to Rust (it reads it only for a split season). */
  episode: number | null;
  /** The cache keys by this, never by `episode`: the shown part's offset once
   *  the season is known to be split, else null (one key per season, so
   *  watching an episode, or learning the season is not split, never re-keys
   *  the read). */
  cour?: number | null;
}

/** Statuses whose episode count is a place in the show. */
export const SIMKL_PROGRESS: ReadonlySet<string> = new Set(["watching", "hold", "dropped"]);

const STATUS_LABELS: Record<SimklStatus, string> = {
  watching: "Watching",
  plantowatch: "Plan to Watch",
  completed: "Completed",
  hold: "On Hold",
  dropped: "Dropped",
};

/** The shared status chip's `data-status` (glass-anilist-labels.css) for a
 *  Simkl status, so both rows use one colour per meaning. */
const CHIP_STATUS: Record<SimklStatus, string> = {
  watching: "CURRENT",
  plantowatch: "PLANNING",
  completed: "COMPLETED",
  hold: "PAUSED",
  dropped: "DROPPED",
};

export function simklStatusLabel(s: SimklStatus | null): string {
  return s ? STATUS_LABELS[s] : "Not on list";
}
export function simklChipStatus(s: SimklStatus | null): string {
  return s ? CHIP_STATUS[s] : "NONE";
}
function isSimklStatus(v: unknown): v is SimklStatus {
  return typeof v === "string" && v in STATUS_LABELS;
}

const CACHE_CAP = 40;
const TTL_MS = 3 * 60 * 1000;
/** A failed read is asked again after this, not held for the answer TTL
 *  (anilistStore's RESOLVE_FAIL_TTL_MS rule). */
const ERROR_TTL_MS = 30 * 1000;
/** A season-counts read that really FAILED inside the low-budget reserve is
 *  asked again after this (Rust's activities gap, past which its own floor on
 *  a failed background ask lets one through), not every 30 s: a counts POST
 *  is a counted request. A Check now still re-reads it at once. */
const LOW_BUDGET_COUNTS_ERROR_TTL_MS = 5 * 60 * 1000;
/** A failed TITLE read waits for the freshness scheduler's retry instead
 *  (2026-12-08): every row on screen is a consumer, so the scheduler re-reads
 *  it with `force` at the same moment and the row's own read joins that one.
 *  At 30 s each row asked /sync/activities again on its own (Rust floors only
 *  forced reads), about 120 calls an hour of a 500-a-day budget, while
 *  Simkl was already failing. */
const TITLE_ERROR_TTL_MS = FAIL_RETRY_MS;

/** Fresh by the entry's own TTL: an error expires sooner than an answer. An
 *  error is stale at once when `readAt` (`simklFreshness().readAt`, 0 to skip
 *  the test) is past it: Rust has checked Simkl since that read failed, so
 *  the failure no longer stands and the row re-reads the recovered snapshot
 *  (no Simkl call: that check is inside the activities gap). Without it a
 *  failure cured by ANOTHER row's read (the scheduler then plans 5 min out,
 *  so no forced retry clears it) held "Unavailable" beside a healthy ring
 *  for the whole error TTL. An ANSWER is stale the same way when it came
 *  from an older snapshot than `readAt` (its own `readAt`, when known): an
 *  unforced read past Rust's activities gap (another title's) checks Simkl
 *  and moves the service read time with no forced check, so the old row sat
 *  under a ring saying "read just now" for the rest of its TTL. Its re-read
 *  is local too (Rust is inside its gap after that check). */
function isFresh(e: { state: string; ts: number; readAt?: number } | undefined, errorTtl = ERROR_TTL_MS, readAt = 0): boolean {
  if (!e) return false;
  if (e.state === "error" && readAt > e.ts) return false;
  if (e.state !== "error" && e.readAt && e.readAt > 0 && readAt > e.readAt) return false;
  return Date.now() - e.ts < (e.state === "error" ? errorTtl : TTL_MS);
}

/** A mounted row showing a fresh error re-renders once when it expires, so its
 *  effect re-reads (nothing else re-renders it then). One timer per mounted
 *  row, cleared on unmount or when the entry changes. */
function useErrorExpiry(
  e: { state: string; ts: number } | undefined,
  fresh: boolean,
  errorTtl = ERROR_TTL_MS,
): void {
  const due = e && e.state === "error" && fresh ? e.ts + errorTtl : 0;
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!due) return;
    // A little past the edge, so the render it causes reads the entry stale.
    const t = window.setTimeout(bump, Math.max(0, due - Date.now()) + 50);
    return () => window.clearTimeout(t);
  }, [due]);
}

interface Cached {
  state: "unmatched" | "ready" | "error";
  row: SimklRow | null;
  url?: string | null;
  parts: CourPart[] | null;
  unresolved: boolean;
  /** Rust could not tell the season's cour yet (the id map is not loaded):
   *  shown as loading, never cached as an answer, asked again on a timer. */
  notReady?: boolean;
  ts: number;
  /** The reply's `checkedAtMs` (0 when unknown or on an error). */
  readAt: number;
}

const cache = new Map<string, Cached>();

/** The latest `checkedAtMs` of ANY status reply (also a forced call with no
 *  items), and the last time a status read failed. Both cleared by `drop()`. */
let lastCheckedAt = 0;
let lastFailAt = 0;
/** When Rust's low-budget reserve last answered the scheduler's own due
 *  check from the snapshot (`reserved` on a forced `automatic` read): the
 *  scheduler counts it as a read. A row or hover read the reserve answered
 *  never stamps it (nothing was checked, and it must not close the manual
 *  gate or hide a failure). */
let lastReservedAt = 0;

function errCodeOf(e: unknown): string {
  return (typeof e === "string" ? e : e instanceof Error ? e.message : String(e)).trim();
}

/** Note a status reply's budget fields and, for the scheduler's own check
 *  (`schedulerCheck`: forced and automatic), its `reserved` flag. */
function noteReply(scope: string, res: unknown, schedulerCheck: boolean): void {
  noteSimklBudget(scope, res);
  if (schedulerCheck && res && typeof res === "object" && (res as Record<string, unknown>).reserved === true) {
    lastReservedAt = Date.now();
  }
}

/** Keys a mounted, non-waiting `useSimklTitle` shows, with a count per key
 *  (bounded by the hooks on screen, removed on unmount): what
 *  `forceSimklCheck` re-reads. `season` is the hook's own ref, so a forced read
 *  sends its current episode. */
interface MountedKey {
  count: number;
  scope: string;
  ref: SimklItemRef;
  season: { current: SimklSeasonScope | null };
}
const mountedKeys = new Map<string, MountedKey>();

function holdKey(key: string, scope: string, ref: SimklItemRef, season: { current: SimklSeasonScope | null }): () => void {
  const cur = mountedKeys.get(key);
  mountedKeys.set(key, { count: (cur?.count ?? 0) + 1, scope, ref, season });
  return () => {
    const now = mountedKeys.get(key);
    if (!now) return;
    if (now.count > 1) mountedKeys.set(key, { ...now, count: now.count - 1 });
    else mountedKeys.delete(key);
  };
}

/** Record a reply's `checkedAtMs`. Grows only, except that a stamp ahead of
 *  the present (taken before the clock stepped back) never pins it. */
function noteCheckedAt(readAt: number): void {
  if (readAt > lastCheckedAt || pastStamp(lastCheckedAt, Date.now()) === 0) lastCheckedAt = readAt;
}

/** A reply's `checkedAtMs`, 0 when absent or not a plausible ms epoch. */
function checkedAtOf(res: unknown): number {
  const v = res && typeof res === "object" ? (res as Record<string, unknown>).checkedAtMs : undefined;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/** A `notReady` answer is asked again after this (slower once the map has
 *  been missing a while), only by a row still mounted on it. */
const NOT_READY_RETRY_MS = 15 * 1000;
const NOT_READY_SLOW_AFTER_MS = 2 * 60 * 1000;
const NOT_READY_SLOW_RETRY_MS = 60 * 1000;
/** Once the map has been missing this long, a row still waiting on it shows
 *  nothing instead of a skeleton (anilistStore's
 *  RESOLVE_NOT_READY_QUIET_AFTER_MS, so the two tiers settle together).
 *  Display only: nothing is cached, the retry keeps running while the row is
 *  mounted, and the first real answer brings the row back. */
const NOT_READY_QUIET_AFTER_MS = 5 * 60 * 1000;
/** Bumped by the retry timer: a mounted row whose hit is `notReady` re-reads. */
let notReadyTick = 0;
let notReadyTimer: number | null = null;
/** When the current run of `notReady` answers began (0 = none). */
let notReadySince = 0;

function armNotReadyRetry(): void {
  if (notReadyTimer !== null) return;
  if (notReadySince === 0) notReadySince = Date.now();
  const delay = Date.now() - notReadySince >= NOT_READY_SLOW_AFTER_MS
    ? NOT_READY_SLOW_RETRY_MS
    : NOT_READY_RETRY_MS;
  notReadyTimer = window.setTimeout(() => {
    notReadyTimer = null;
    notReadyTick += 1;
    emit();
  }, delay);
}

/** The map has been missing long enough that a row still waiting on it goes
 *  quiet (also while its retry is out, so it does not flicker). */
function notReadyQuiet(): boolean {
  return notReadySince > 0 && Date.now() - notReadySince >= NOT_READY_QUIET_AFTER_MS;
}

/** One season's counts from `useSimklSeasons`. */
export interface SimklSeasonCount {
  watched: number;
  total: number | null;
  aired: number | null;
}

export interface SimklSeasonsState {
  state: "off" | "loading" | "ready" | "error";
  /** By season number. */
  seasons: Map<number, SimklSeasonCount> | null;
}

const SEASONS_CAP = 20;
/** `reserved`: an error entry whose read the low-budget reserve refused (never
 *  sent), held while the reserve stands; any other error keeps its expiry. */
const seasonsCache = new Map<string, {
  state: "ready" | "error";
  seasons: Map<number, SimklSeasonCount> | null;
  ts: number;
  reserved?: boolean;
}>();
const seasonsInFlight = new Set<string>();
/** Bumped when a forced check settles: a seasons read that started before it
 *  may hold the pre-check snapshot, so it is stored stale (ts 0), never fresh. */
let seasonsEpoch = 0;
const inFlight = new Map<string, Promise<void>>();
/** Keys whose read in `inFlight` was sent with `force`. A forced call that
 *  finds an UNFORCED read out chains a forced one after it instead of joining
 *  it: Rust may answer the unforced read from its snapshot (its 5 min
 *  activities gap), so joining it could send no check at all (a 2 min retry
 *  that never reached Simkl). Bounded by `inFlight`. */
const forcedInFlight = new Set<string>();
/** Rating writes by cache key (`rateSimklTitle`): a status read that overlaps
 *  one may carry the rating from before it (Rust patches its snapshot only
 *  once Simkl answers the POST, and a forced read can reach the snapshot
 *  first), so it never lands over the write. `seq` is when the write ended
 *  (`ratingSeq` then), 0 while it is out. Bounded by CACHE_CAP. */
interface RatingWrite { rating: number; seq: number; ok: boolean }
const ratingWrites = new Map<string, RatingWrite>();
let ratingSeq = 0;
let gen = 0;
let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version += 1;
  for (const l of listeners) l();
}

function drop(): void {
  gen += 1;
  cache.clear();
  inFlight.clear();
  forcedInFlight.clear();
  ratingWrites.clear();
  seasonsCache.clear();
  seasonsInFlight.clear();
  notReadySince = 0;
  lastCheckedAt = 0;
  lastFailAt = 0;
  lastReservedAt = 0;
  clearSimklBudget();
  emit();
}

let installed = false;
let lastScope: string | null = null;
let lastConnected = false;
function ensureInstalled(): void {
  if (installed) return;
  installed = true;
  const onConn = () => {
    const c = getScrobbleConnections();
    if (c.scope !== lastScope || c.simkl !== lastConnected) {
      lastScope = c.scope;
      lastConnected = c.simkl;
      drop();
    }
  };
  subscribeScrobbleConnections(onConn);
  onConn();
  // The hold or the reserve moved (a planSync reply, a `budget` read): the
  // freshness scheduler and the rows re-read the store.
  subscribeSimklBudget(emit);
  window.addEventListener("aura:scrobble-auth-changed", (ev: Event) => {
    const detail = (ev as CustomEvent<unknown>).detail;
    const service = detail && typeof detail === "object"
      ? (detail as Record<string, unknown>).service
      : undefined;
    if (typeof service === "string" && service !== "simkl") return;
    drop();
  });
}

function subscribe(cb: () => void): () => void {
  ensureInstalled();
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** Subscribe outside React to any store change. The list freshness
 *  scheduler re-arms on it. */
export function subscribeSimklStore(cb: () => void): () => void {
  return subscribe(cb);
}
const getVersion = () => version;

function keyFor(scope: string, ref: SimklItemRef, season?: SimklSeasonScope | null): string {
  const ids = Object.keys(ref.ids).sort().map((k) => `${k}=${ref.ids[k]}`).join(",");
  const s = season ? `|s${season.season}c${season.cour ?? "-"}` : "";
  return `${scope}|${ref.kind}|${ids}${s}`;
}

/** The offset of the part holding `episode` (the last below it), else null. */
function courOffsetFor(parts: CourPart[], episode: number): number | null {
  let pick: number | null = null;
  for (const p of parts) if (p.offset < episode) pick = p.offset;
  return pick;
}

function put(key: string, v: Cached): void {
  cache.delete(key);
  cache.set(key, v);
  while (cache.size > CACHE_CAP) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function countOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

function parseRow(r: Record<string, unknown>): SimklRow | null {
  if (!isSimklStatus(r.status)) return null;
  const rating = typeof r.rating === "number" && r.rating >= 1 && r.rating <= 10 ? Math.round(r.rating) : 0;
  const simkl = typeof r.simkl === "string" && r.simkl ? r.simkl
    : typeof r.simkl === "number" && r.simkl > 0 ? String(r.simkl) : null;
  const k = r.itemKind;
  const itemKind: SimklKind | null = k === "movie" || k === "show" || k === "anime" ? k : null;
  return {
    status: r.status, rating, simkl, itemKind,
    watched: countOrNull(r.watched), total: countOrNull(r.total), url: simklUrlOrNull(r.url),
    ...(r.latestCour === true ? { latestCour: true } : {}),
  };
}

/** Only an https link to Simkl's own site or its API redirect is ever shown. */
function simklUrlOrNull(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 600) return null;
  return /^https:\/\/(simkl\.com|api\.simkl\.com)\//.test(v) ? v : null;
}

function load(
  scope: string,
  ref: SimklItemRef,
  key: string,
  season: SimklSeasonScope | null,
  force = false,
  automatic = true,
): Promise<void> {
  const running = inFlight.get(key);
  if (running) {
    if (!force || forcedInFlight.has(key)) return running;
    // An unforced read is out: let it land, then send the forced one (it
    // joins any forced read another caller started meanwhile).
    const chainGen = gen;
    return running.then(() => (chainGen === gen ? load(scope, ref, key, season, true, automatic) : undefined));
  }
  const myGen = gen;
  const startSeq = ratingSeq;
  const p = (async () => {
    let next: Cached;
    try {
      const item = {
        key: "t",
        kind: ref.kind,
        ids: ref.ids,
        ...(season ? { season: season.season } : {}),
        ...(season && season.episode != null && season.episode > 0 ? { episode: season.episode } : {}),
      };
      const res = await invoke<{ results?: unknown; checkedAtMs?: unknown }>("simkl_list", {
        scope,
        action: {
          kind: "status", detail: true, items: [item],
          ...(force ? { force: true } : {}),
          ...(automatic ? { automatic: true } : {}),
        },
      });
      const readAt = checkedAtOf(res);
      if (myGen === gen) {
        noteCheckedAt(readAt);
        noteReply(scope, res, force && automatic);
      }
      const first = Array.isArray(res?.results) ? res.results[0] : null;
      const rec = first && typeof first === "object" ? first as Record<string, unknown> : null;
      const row = rec ? parseRow(rec) : null;
      const notReady = !row && rec?.notReady === true;
      next = {
        state: row ? "ready" : "unmatched",
        row,
        parts: rec ? parseCourParts(rec.parts) : null,
        unresolved: !row && rec?.unresolved === true,
        url: row ? row.url : simklUrlOrNull(rec?.url),
        ...(notReady ? { notReady: true } : {}),
        // Never fresh: the retry tick re-reads it while a row shows it.
        ts: notReady ? 0 : Date.now(),
        readAt,
      };
    } catch (e) {
      const code = errCodeOf(e);
      console.debug("[simkl] title read failed:", code);
      // The daily limit (Rust had no snapshot to answer from): the hold, not
      // a failure. Its reset is read from Rust before this read settles, so
      // the scheduler never sees it as a stalled check; the answer shown
      // stays (a forced read's rule, for every read).
      const quota = code === "quota";
      if (quota) await refreshSimklBudget(scope);
      // The scheduler's failure stamp (`simklFreshness().failedAt`, which its
      // 2 min retry and the manual gate count from) is moved by a forced
      // read, or by the first failure after the last read. A row's own
      // unforced re-read failing while a failure already stands leaves it:
      // moving it each time pushed the retry back forever and closed the
      // manual gate again before a click could land.
      if (!quota && myGen === gen && (force || simklFreshness().failedAt === 0)) lastFailAt = Date.now();
      // A forced re-read (the freshness check) that fails keeps the answer
      // already shown, fresh for the answer TTL (the scheduler retries it, so
      // the error expiry must not re-ask Simkl meanwhile); only the
      // failure is recorded (the ring turns amber). anilistStore's rule: a
      // failed refetch keeps the previous snapshot.
      const prev = force || quota ? cache.get(key) : undefined;
      next = prev && prev.state !== "error" && !prev.notReady
        ? { ...prev, ts: Date.now() }
        : { state: "error", row: null, parts: null, unresolved: false, ts: Date.now(), readAt: 0 };
    }
    if (myGen !== gen) return;
    inFlight.delete(key);
    forcedInFlight.delete(key);
    // A rating write for this key that was out during the read (still out,
    // or ended after the read began): the answer may predate it. It keeps the
    // written rating while the write is out or after it saved, and is stored
    // stale once the write has ended, so the row re-reads the patched
    // snapshot (a write still out marks it stale itself when it ends).
    const w = ratingWrites.get(key);
    if (w && (w.seq === 0 || w.seq > startSeq) && next.state !== "error") {
      if (next.row && (w.seq === 0 || w.ok)) next = { ...next, row: { ...next.row, rating: w.rating } };
      if (w.seq !== 0) next = { ...next, ts: 0 };
    }
    // A key that was waiting on the map and now has its answer: the map has
    // loaded, so the next wait (if any) starts on the fast retry again.
    if (!next.notReady && cache.get(key)?.notReady) notReadySince = 0;
    put(key, next);
    // The first read of a season (its parts not known yet) is answered for the
    // cour its episode falls in: file the answer under that cour's key too, so
    // learning the split does not cost a second read of the same row.
    if (season && season.cour == null && next.parts && next.state !== "error" && !next.notReady
      && season.episode != null && season.episode > 0) {
      const offset = courOffsetFor(next.parts, season.episode);
      if (offset != null) {
        const courKey = keyFor(scope, ref, { ...season, cour: offset });
        if (!inFlight.has(courKey)) put(courKey, next);
      }
    }
    emit();
    if (next.notReady) armNotReadyRetry();
  })();
  inFlight.set(key, p);
  if (force) forcedInFlight.add(key); else forcedInFlight.delete(key);
  return p;
}

const OFF: SimklTitleState = { state: "off", row: null, parts: null, unresolved: false, readAt: 0 };
const LOADING: SimklTitleState = { ...OFF, state: "loading" };
const UNMATCHED: SimklTitleState = { ...OFF, state: "unmatched" };
/** A `notReady` answer: shown as loading (its own object, so the held-row
 *  rule below can tell it from an ordinary load). */
const NOT_READY: SimklTitleState = { ...OFF, state: "loading" };
/** A `notReady` answer once the map has been missing for minutes: no tier
 *  (the AniList tier hides at the same point). Its own object, so the
 *  held-row rule never holds it. */
const NOT_READY_QUIET: SimklTitleState = { ...OFF };

/** One title's Simkl row. `ref` null (no id Simkl can match, or the kind is not
 *  known yet) reads "off" when Simkl is not connected, else "unmatched".
 *  `season` narrows an anime to the selected season's cour (see the header). */
export function useSimklTitle(
  ref: SimklItemRef | null,
  wait = false,
  season: SimklSeasonScope | null = null,
): SimklTitleState {
  // Reads the module-level cache and `gen` during render, re-rendering only
  // through the store version: opted out of the React Compiler trial
  // (AURA_REACT_COMPILER=1), which would cache those reads on the arguments.
  "use no memo";
  const conn = useScrobbleConnections();
  useSyncExternalStore(subscribe, getVersion);
  const connected = conn.simkl && conn.scope !== "guest";
  const key = connected && ref ? keyFor(conn.scope, ref, season) : null;
  const hit = key ? cache.get(key) : undefined;
  // Against when Simkl was last read (see `isFresh`): an error once a read
  // lands, an answer once a newer snapshot exists.
  const fresh = isFresh(hit, TITLE_ERROR_TTL_MS, hit ? simklFreshness().readAt : 0);
  useErrorExpiry(hit, fresh, TITLE_ERROR_TTL_MS);
  const seasonRef = useRef(season);
  seasonRef.current = season;
  // Only a row waiting on a `notReady` answer follows the retry tick.
  const retryTick = hit?.notReady ? notReadyTick : 0;
  // A non-waiting row is what a forced check re-reads (see `forceSimklCheck`).
  useEffect(() => {
    if (!key || !ref || wait) return;
    return holdKey(key, conn.scope, ref, seasonRef);
    // `ref` is keyed by `key` (and the scope is in the key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, wait]);
  useEffect(() => {
    if (!key || !ref || wait || fresh) return;
    void load(conn.scope, ref, key, seasonRef.current);
    // `ref` and `season` are keyed by `key`; `gen` re-runs it after a drop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, wait, fresh, gen, retryTick]);
  // A part switch (or a cour change) re-keys the read: keep showing the last
  // answer for the same item while the new one loads, so the row never drops
  // to a skeleton between parts (the AniList row's rule). The hold key carries
  // the season: a tt-rooted anime has the same ids in every season, and another
  // season's row must never show under this season's tag (a skeleton instead,
  // as the AniList row does). It also carries the store generation: a drop (a
  // Simkl account change that keeps the connection and scope) clears what the
  // last answer was read under, so the old account's row is never held.
  const itemKey = connected && ref
    ? keyFor(conn.scope, ref) + (season ? `|s${season.season}` : "")
    : null;
  const held = useRef<{ itemKey: string; gen: number; state: SimklTitleState } | null>(null);
  const computed = useMemo<SimklTitleState>(() => {
    if (!connected) return OFF;
    if (wait) return LOADING;
    if (!ref) return UNMATCHED;
    // Not answerable until the id map loads: a skeleton, never the held row
    // (that is another season's, and the wait can be long). Once the map has
    // been missing for minutes, no tier at all (the retry tick re-renders
    // this, and the first real answer brings the row back).
    if (hit?.notReady) return notReadyQuiet() ? NOT_READY_QUIET : NOT_READY;
    // A stale hit is still shown while it is re-read (no skeleton flash).
    if (hit) return { state: hit.state, row: hit.row, parts: hit.parts, unresolved: hit.unresolved, url: hit.url ?? null, readAt: hit.readAt };
    return LOADING;
    // `retryTick` re-reads the quiet clock on every retry, not only on a new hit.
  }, [connected, wait, ref, hit, retryTick]);
  if (computed.state === "loading" && computed !== NOT_READY && !wait
    && held.current && held.current.itemKey === itemKey && held.current.gen === gen) {
    return { ...held.current.state, pending: true };
  }
  // The quiet state is a display fallback, never an answer to hold.
  if (computed === NOT_READY_QUIET) return computed;
  if (computed.state !== "loading" && itemKey) held.current = { itemKey, gen, state: computed };
  else if (computed.state !== "loading") held.current = null;
  return computed;
}

/** One show's per-season counts by its Simkl id (null asks nothing). */
export function useSimklSeasons(simklId: string | null): SimklSeasonsState {
  // Store reads during render: see useSimklTitle.
  "use no memo";
  const conn = useScrobbleConnections();
  useSyncExternalStore(subscribe, getVersion);
  const connected = conn.simkl && conn.scope !== "guest";
  const key = connected && simklId ? `${conn.scope}|${simklId}` : null;
  const hit = key ? seasonsCache.get(key) : undefined;
  // A failed counts read is not asked again while a status failure stands
  // (the scheduler's 2 min retry is out for it, and the Detail row keeps its
  // last answer meanwhile, so this read stays mounted): the unforced read is
  // past Rust's activities gap, so each retry here was another
  // /sync/activities call, every 30 s for as long as Simkl kept failing. The
  // read that ends the failure makes the error stale (`isFresh`'s `readAt`;
  // a forced check that lands also marks every counts entry stale). A failure
  // of the counts read alone (no status failure standing) keeps the 30 s.
  const sf = hit?.state === "error" ? simklFreshness() : null;
  // The daily-limit hold holds a failed counts read too, until the reset
  // (its re-read would be refused in Rust without reaching Simkl anyway), and
  // so does the low-budget reserve for a read IT refused: Rust sends no counts
  // read inside it for a title with no counts cached (it answers "reserved"),
  // so a retry would only ask Rust again. A read that really failed (a 5xx, a
  // timeout) is not held to the reset: it is asked again after
  // LOW_BUDGET_COUNTS_ERROR_TTL_MS, or at once on Check now, or counts the
  // user's own scrobble outdated (Rust's `counts_reserved`, read through the
  // reserve) would stay wrong for the rest of the day.
  const errorHeld = !!sf && ((sf.failedAt > 0 && sf.readAt <= hit!.ts) || simklQuotaUntil(conn.scope) > 0
    || (sf.lowBudget && !!hit!.reserved));
  const errorTtl = sf?.lowBudget ? LOW_BUDGET_COUNTS_ERROR_TTL_MS : ERROR_TTL_MS;
  const fresh = errorHeld || isFresh(hit, errorTtl, sf?.readAt ?? 0);
  useErrorExpiry(hit, fresh && !errorHeld, errorTtl);
  useEffect(() => {
    if (!key || !simklId || fresh || seasonsInFlight.has(key)) return;
    seasonsInFlight.add(key);
    const myGen = gen;
    const myEpoch = seasonsEpoch;
    const scope = conn.scope;
    void (async () => {
      let next: { state: "ready" | "error"; seasons: Map<number, SimklSeasonCount> | null; ts: number; reserved?: boolean };
      try {
        const res = await invoke<{ seasons?: unknown }>("simkl_list", {
          scope,
          action: { kind: "seasons", simkl: /^\d+$/.test(simklId) ? Number(simklId) : simklId },
        });
        const map = new Map<number, SimklSeasonCount>();
        if (Array.isArray(res?.seasons)) {
          for (const raw of res.seasons) {
            if (!raw || typeof raw !== "object") continue;
            const r = raw as Record<string, unknown>;
            const n = countOrNull(r.number);
            if (n == null) continue;
            map.set(n, { watched: countOrNull(r.watched) ?? 0, total: countOrNull(r.total), aired: countOrNull(r.aired) });
          }
        }
        next = { state: "ready", seasons: map, ts: Date.now() };
      } catch (e) {
        const code = errCodeOf(e);
        console.debug("[simkl] season counts failed:", code);
        const refused = code === "quota" || code === "reserved";
        if (refused) await refreshSimklBudget(scope);
        // A read the hold or the reserve refused (never sent) keeps the counts
        // already shown, as `load()` keeps a refused title read: a list change
        // misses Rust's counts cache, and an error here would swap the EP's
        // season figure for the whole show until the reset.
        const prev = refused ? seasonsCache.get(key) : undefined;
        next = prev && prev.state === "ready"
          ? { ...prev, ts: Date.now() }
          : { state: "error", seasons: null, ts: Date.now(), reserved: code === "reserved" };
      }
      if (myGen !== gen) return;
      if (myEpoch !== seasonsEpoch) next = { ...next, ts: 0 };
      seasonsInFlight.delete(key);
      seasonsCache.delete(key);
      seasonsCache.set(key, next);
      while (seasonsCache.size > SEASONS_CAP) {
        const oldest = seasonsCache.keys().next().value;
        if (oldest === undefined) break;
        seasonsCache.delete(oldest);
      }
      emit();
    })();
    // `hit`: a read stored stale (it began before a check settled) lands while
    // `fresh` stays false, so the new entry itself re-runs this to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, fresh, gen, hit]);
  return useMemo<SimklSeasonsState>(() => {
    if (!connected) return { state: "off", seasons: null };
    if (!simklId) return { state: "off", seasons: null };
    if (hit) return { state: hit.state, seasons: hit.seasons };
    return { state: "loading", seasons: null };
  }, [connected, simklId, hit]);
}

/** Rate the row shown (1..10, 0 clears) on Simkl. Resolves true when saved. */
export async function rateSimklTitle(
  ref: SimklItemRef,
  row: SimklRow,
  rating: number,
  title: string,
  season: SimklSeasonScope | null = null,
): Promise<boolean> {
  const conn = getScrobbleConnections();
  if (!conn.simkl || conn.scope === "guest" || !row.simkl || !row.status) return false;
  const key = keyFor(conn.scope, ref, season);
  const before = cache.get(key);
  const target: SimklItemRef = {
    kind: row.itemKind ?? ref.kind,
    ids: { simkl: /^\d+$/.test(row.simkl) ? Number(row.simkl) : row.simkl },
  };
  if (before && before.row) {
    put(key, { ...before, row: { ...before.row, rating } });
    emit();
  }
  const myGen = gen;
  const mine: RatingWrite = { rating, seq: 0, ok: false };
  ratingWrites.delete(key);
  ratingWrites.set(key, mine);
  while (ratingWrites.size > CACHE_CAP) {
    const oldest = ratingWrites.keys().next().value;
    if (oldest === undefined) break;
    ratingWrites.delete(oldest);
  }
  // `force`: the row already compared against its freshly read rating, so the
  // 10 min sent-dedupe (keyed per item ref, blind to the AniList mirror's
  // imdb / anilist key and to simkl.com edits) must not swallow this write.
  const ok = await setSimklRating(target, rating, { title, force: true });
  if (myGen !== gen) return ok;
  ratingSeq += 1;
  mine.seq = ratingSeq;
  mine.ok = ok;
  const now = cache.get(key);
  if (!ok && before?.row && now && now.row && now.row.rating === rating) {
    // Roll back only what this write changed (a drop in between wins).
    put(key, { ...now, row: { ...now.row, rating: before.row.rating } });
  }
  // Stale either way: a status read that overlapped the write may have
  // stored the rating from before it, so the row re-reads Rust's snapshot
  // (patched by now) instead of holding that answer for its TTL.
  const cur = cache.get(key);
  if (cur) put(key, { ...cur, ts: 0 });
  emit();
  return ok;
}

/** The AniList dock mirrored a score to Simkl: every cached row goes stale, so
 *  a mounted row re-reads (keeping what it shows until the answer lands). */
export function noteSimklRated(): void {
  if (cache.size === 0) return;
  for (const [k, v] of cache) cache.set(k, { ...v, ts: 0 });
  emit();
}

export interface SimklFreshness {
  readAt: number;
  failedAt: number;
  /** The daily-limit reset (ms epoch) of the latest hold, 0 with none seen.
   *  Raw: it stays once the reset has passed (the scheduler's spread). */
  quotaUntil: number;
  /** When that hold was first seen. */
  quotaFrom: number;
  /** When Rust's reserve last answered the scheduler's own due check from
   *  the snapshot. */
  reserveAt: number;
  /** At or below Rust's reserve today (dropped at the reset Rust named,
   *  `lowBudgetStands`, so it never outlives the day or a hold). */
  lowBudget: boolean;
}

const NO_FRESHNESS: SimklFreshness = Object.freeze({
  readAt: 0, failedAt: 0, quotaUntil: 0, quotaFrom: 0, reserveAt: 0, lowBudget: false,
});

/** When Rust last checked Simkl (the latest `checkedAtMs` of any status reply,
 *  or of a cached answer of the current scope), and when a status read last
 *  failed, 0 when a read has landed since or there is none; plus the daily budget (see `SimklFreshness`). All 0 when Simkl is not
 *  connected and after a drop. */
export function simklFreshness(): SimklFreshness {
  ensureInstalled();
  const conn = getScrobbleConnections();
  if (!conn.simkl || conn.scope === "guest") return NO_FRESHNESS;
  // A stamp ahead of the present (the clock stepped back since) is skipped.
  const now = Date.now();
  let readAt = pastStamp(lastCheckedAt, now);
  const prefix = `${conn.scope}|`;
  for (const [k, v] of cache) {
    if (v.readAt > readAt && k.startsWith(prefix) && pastStamp(v.readAt, now) > 0) readAt = v.readAt;
  }
  const failAt = pastStamp(lastFailAt, now);
  const reserveAt = pastStamp(lastReservedAt, now);
  const budget = simklBudgetState(conn.scope);
  return {
    readAt,
    // Only a real read ends a failure here; the scheduler weighs the reserve
    // answer itself (`effectiveRead`).
    failedAt: failAt > readAt ? failAt : 0,
    quotaUntil: budget.quotaUntil,
    quotaFrom: budget.quotaFrom,
    reserveAt,
    lowBudget: lowBudgetStands(budget.low, budget.lowUntil, now),
  };
}

/** Key of the forced call sent with no items (no row on screen). Cannot
 *  collide with a title key (those carry `|kind|ids`). */
const BARE_FORCE_KEY = "|force";

/** Ask Rust to check Simkl now (`force: true`, past its activities gap; its
 *  own 30 s floor still answers from the snapshot). Every cached answer goes
 *  stale (the `noteSimklRated` pattern) and each row on screen re-reads with
 *  `force`; with no row on screen, one forced status call with no items still
 *  refreshes the Rust snapshot. A forced read already out for a key is joined,
 *  never doubled; an unforced one is let land first, then the forced read goes. Resolves when the reads land (a failure is recorded, not thrown). */
export function forceSimklCheck(opts?: { automatic?: boolean }): Promise<void> {
  const automatic = opts?.automatic === true;
  ensureInstalled();
  const conn = getScrobbleConnections();
  if (!conn.simkl || conn.scope === "guest") return Promise.resolve();
  const scope = conn.scope;
  for (const [k, v] of cache) cache.set(k, { ...v, ts: 0 });
  const reads: Promise<void>[] = [];
  for (const [key, m] of mountedKeys) {
    if (m.scope !== scope) continue;
    reads.push(load(scope, m.ref, key, m.season.current, true, automatic));
  }
  if (reads.length === 0) reads.push(bareForce(scope, automatic));
  const readBefore = simklFreshness().readAt;
  // After the loads are registered, so a row's effect (re-run by this emit)
  // joins the forced read instead of starting its own.
  emit();
  const myGen = gen;
  // A show's per-season counts (Detail EP) have their own cache, marked stale
  // only once the forced reads settle with a NEWER read: a seasons read sent
  // now could reach Rust's snapshot before the forced one and get the old
  // rows. Bumping the epoch stores any seasons read still out as stale too.
  // A check that failed (or was answered from the snapshot) moved nothing,
  // and a seasons read then would only ask Simkl again at once.
  const settled = Promise.all(reads.map((r) => r.catch(() => undefined)));
  return settled.then(() => {
    if (myGen !== gen) return;
    if (simklFreshness().readAt <= readBefore) return;
    seasonsEpoch += 1;
    for (const [k, v] of seasonsCache) seasonsCache.set(k, { ...v, ts: 0 });
    emit();
  });
}

function bareForce(scope: string, automatic: boolean): Promise<void> {
  const key = scope + BARE_FORCE_KEY;
  const running = inFlight.get(key);
  if (running) return running;
  const myGen = gen;
  const p = (async () => {
    try {
      const res = await invoke<{ checkedAtMs?: unknown }>("simkl_list", {
        scope,
        action: { kind: "status", detail: true, items: [], force: true, ...(automatic ? { automatic: true } : {}) },
      });
      if (myGen !== gen) return;
      noteCheckedAt(checkedAtOf(res));
      noteReply(scope, res, automatic);
    } catch (e) {
      const code = errCodeOf(e);
      console.debug("[simkl] forced check failed:", code);
      // The daily limit is the hold, never a failure (see `load`).
      if (code === "quota") await refreshSimklBudget(scope);
      if (myGen !== gen) return;
      if (code !== "quota") lastFailAt = Date.now();
    }
    inFlight.delete(key);
    emit();
  })();
  inFlight.set(key, p);
  return p;
}

// ---------------------------------------------------------------------------
// Links and the explicit add
// ---------------------------------------------------------------------------

/** A simkl.com search for a title: the fallback when Aura knows no link. */
export function simklSearchUrl(title: string, kind?: SimklKind | null): string | null {
  const q = title.trim().slice(0, 200);
  if (!q) return null;
  const type = kind === "movie" ? "movies" : kind === "anime" ? "anime" : kind === "show" ? "tv" : "all";
  return `https://simkl.com/search/?type=${type}&q=${encodeURIComponent(q)}`;
}

/** Where the Simkl row links (see the header). */
export function simklLinkFor(state: SimklTitleState, title: string, kind?: SimklKind | null): string | null {
  return state.row?.url ?? state.url ?? simklSearchUrl(title, kind);
}

/** The list statuses an explicit add may name for a kind, in menu order
 *  (Simkl's movies skip watching and hold). */
export function simklAddStatuses(kind: SimklKind): SimklStatus[] {
  return kind === "movie"
    ? ["plantowatch", "completed", "dropped"]
    : ["plantowatch", "watching", "completed", "hold", "dropped"];
}

export interface SimklAddResult {
  /** "exists": the title was on a list already; nothing was sent (an info
   *  toast names the status it is on). */
  outcome: "added" | "exists";
  status: SimklStatus | null;
  simkl: string | null;
}

/** Why an `addSimklTitle` failed (its toast, if any, is already raised):
 *  "quota" (the account's daily limit), "unmatched" (Simkl cannot find the
 *  title, or the id map is not loaded yet), "signed_out" (not connected, no
 *  toast) or "failed" (anything else, a retry may work). */
export interface SimklAddFailure {
  error: "quota" | "unmatched" | "signed_out" | "failed";
}

/** Add a title on no Simkl list with `status` (see the header). */
export async function addSimklTitle(
  ref: SimklItemRef,
  status: SimklStatus,
  title: string,
  season: SimklSeasonScope | null = null,
  metaId?: string,
): Promise<SimklAddResult | SimklAddFailure> {
  ensureInstalled();
  const conn = getScrobbleConnections();
  if (!conn.simkl || conn.scope === "guest") return { error: "signed_out" };
  if (!isSimklStatus(status)) return { error: "failed" };
  if (ref.kind === "movie" && !simklAddStatuses("movie").includes(status)) return { error: "failed" };
  const myGen = gen;
  const scope = conn.scope;
  const item = {
    kind: ref.kind,
    ids: ref.ids,
    ...(season ? { season: season.season } : {}),
    ...(season && season.episode != null && season.episode > 0 ? { episode: season.episode } : {}),
  };
  try {
    const res = await invoke<Record<string, unknown>>("simkl_list", {
      scope,
      action: { kind: "add", item, status },
    });
    const outcome = res?.outcome === "exists" ? "exists" : "added";
    const simkl = typeof res?.simkl === "string" && res.simkl ? res.simkl
      : typeof res?.simkl === "number" && res.simkl > 0 ? String(res.simkl) : null;
    const out: SimklAddResult = { outcome, status: isSimklStatus(res?.status) ? res.status : null, simkl };
    if (outcome === "exists" && myGen === gen) {
      // Never overwritten, but never silent either: the pick was not applied.
      const who = title.trim() ? `"${title.trim()}"` : "This title";
      showAppToast(
        `${who} is already on your Simkl list${out.status ? ` as ${simklStatusLabel(out.status)}` : ""}: nothing was changed`,
      );
    }
    if (outcome === "added") {
      window.dispatchEvent(new CustomEvent<ListEntryAddedDetail>(LIST_ENTRY_ADDED_EVENT, {
        detail: { service: "simkl", scope, ...(simkl ? { simkl } : {}), ...(metaId ? { metaId } : {}) },
      }));
    }
    // Rust patched its snapshot (or marked it stale): every cached row
    // re-reads, keeping what it shows until the answer lands.
    if (myGen === gen) {
      for (const [k, v] of cache) cache.set(k, { ...v, ts: 0 });
      for (const [k, v] of seasonsCache) seasonsCache.set(k, { ...v, ts: 0 });
      emit();
    }
    return out;
  } catch (e) {
    const code = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
    console.debug("[simkl] add failed:", code.trim());
    if (myGen !== gen) return { error: "failed" };
    const c = code.trim();
    if (c === "signed_out" || c === "not_connected") return { error: "signed_out" };
    if (c === "failed") {
      // The add may have landed (Rust marked its snapshot stale): every
      // cached row re-reads rather than keep a fresh "Not on list". Nothing
      // is disowned: with no Simkl id a disown by meta id alone could strip
      // the Queue's ownership of another season's entry, and an entry that
      // existed already would have answered "exists", not failed.
      for (const [k, v] of cache) cache.set(k, { ...v, ts: 0 });
      for (const [k, v] of seasonsCache) seasonsCache.set(k, { ...v, ts: 0 });
      emit();
    }
    const name = title.trim() || "this title";
    if (c === "quota") await refreshSimklBudget(scope);
    showAppToast(
      c === "unmatched" || c === "not_ready"
        ? `Simkl could not find "${name}" to add it`
        : c === "quota"
          ? simklQuotaSentence(simklQuotaUntil(scope))
          : `Could not add "${name}" to your Simkl list`,
      { tone: "danger" },
    );
    return {
      error: c === "unmatched" || c === "not_ready" ? "unmatched" : c === "quota" ? "quota" : "failed",
    };
  }
}
