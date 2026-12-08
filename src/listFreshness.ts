// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// listFreshness - ONE module-level scheduler that re-checks the user's AniList
// and Simkl list data while a surface showing it is mounted (the Detail rows,
// the hover card, Settings), plus the hooks those surfaces draw the freshness
// ring from. The decisions are the import-free freshnessRules.ts; this file is
// the state over them.
//
// API
//   useFreshnessConsumer(service, enabled)   refcount: the first consumer of a
//       service arms the scheduler for it, the last disarms. Nothing runs with
//       zero consumers.
//   useListFreshness(service, anilistMediaId?)
//       -> { readAt, nextAt, busy, failed, justRead }   (a STABLE object while
//       nothing changed; never re-renders per second: the ring drains in CSS)
//   checkListNow(service)   a user's forced read (the ring, "Check now");
//       a no-op while throttled (CLICK_THROTTLE_MS per service).
//
// Rules
//   - One setTimeout, to the earliest `nextCheckAt` across services that have
//     consumers. None while the window is hidden.
//   - Back to the window (visible again or focused): each service whose last
//     read is `dueOnReturn` and is not inside a failure / stall retry window
//     (`returnCheckAllowed`) checks ONCE, then the timer re-arms from the new
//     read (no catch-up burst for ticks missed while away).
//   - A service runs only when connected and not on the guest scope. A scope or
//     connection change (or an `aura:scrobble-auth-changed` naming it) resets
//     that service's state; a read still out from before lands into nothing.
//   - One check in flight per service; any other trigger joins it.
//   - AniList check: `ensureAnilistSnapshot(true)`, then `ensureAnilistMedia(id,
//     true)` for every held id. Simkl check: `forceSimklCheck()`.
//   - A check that lands with no newer read and no recorded failure (nothing
//     to read, or Rust's 15 s Simkl floor) is scheduled as a failure, never
//     earlier than the rule's own due time, so it cannot loop.
//
// Bounded: two fixed per-service entries, counters for consumers, one timer,
// one justRead timer per service.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  RECHECK_MS,
  clickAllowed,
  nextCheckAt,
  returnCheckAllowed,
} from "./freshnessRules";
import {
  anilistMediaReadAt,
  anilistSnapshotFreshness,
  ensureAnilistMedia,
  ensureAnilistSnapshot,
  heldAnilistMediaIds,
  subscribeAnilistStore,
} from "./anilistStore";
import { forceSimklCheck, simklFreshness, subscribeSimklStore } from "./simklStore";
import { getScrobbleConnections, subscribeScrobbleConnections } from "./scrobbleConn";
import { isWindowFocused, isWindowHidden, subscribeWindowVisibility } from "./windowVisibility";

export type ListService = "anilist" | "simkl";

export interface ListFreshness {
  /** Last successful read, ms epoch (0 = none). */
  readAt: number;
  /** When the next scheduled check is due, ms epoch (0 = now / unknown). */
  nextAt: number;
  /** A check (scheduled or clicked) is in flight. */
  busy: boolean;
  /** The last read failed (a failure newer than the last read). */
  failed: boolean;
  /** True for JUST_READ_MS after a read the user started lands. */
  justRead: boolean;
}

/** How long the ring shows its check mark after a user-started read. */
const JUST_READ_MS = 700;

interface ServiceState {
  consumers: number;
  /** `${scope}|${connected}` the state below belongs to. */
  key: string;
  /** Bumped on every reset; a check that lands under an older gen is ignored. */
  gen: number;
  inFlight: Promise<void> | null;
  /** The in-flight check was started (or joined) by the user. */
  userWaiting: boolean;
  lastForcedAt: number;
  justRead: boolean;
  justReadTimer: ReturnType<typeof setTimeout> | null;
  /** A check landed with no newer read and no failure recorded: scheduled as
   *  a failure at this time. 0 when the last check moved the read. */
  stallAt: number;
}

const SERVICES: readonly ListService[] = ["anilist", "simkl"];

function freshState(): ServiceState {
  return {
    consumers: 0, key: "", gen: 0, inFlight: null, userWaiting: false,
    lastForcedAt: 0, justRead: false, justReadTimer: null, stallAt: 0,
  };
}

const states: Record<ListService, ServiceState> = {
  anilist: freshState(),
  simkl: freshState(),
};

// ---------------------------------------------------------------------------
// Emitter (the hooks' subscription)
// ---------------------------------------------------------------------------

const listeners = new Set<() => void>();
function emit(): void {
  for (const l of listeners) l();
}

// ---------------------------------------------------------------------------
// Scope / connection
// ---------------------------------------------------------------------------

function connKey(service: ListService): string {
  const c = getScrobbleConnections();
  return `${c.scope}|${c[service] ? 1 : 0}`;
}

function runnable(service: ListService): boolean {
  const c = getScrobbleConnections();
  return !!c[service] && c.scope !== "guest";
}

function reset(service: ListService): void {
  const st = states[service];
  st.gen += 1;
  st.inFlight = null;
  st.userWaiting = false;
  st.lastForcedAt = 0;
  st.justRead = false;
  if (st.justReadTimer) clearTimeout(st.justReadTimer);
  st.justReadTimer = null;
  st.stallAt = 0;
}

/** Reset a service whose scope or connection moved since its state was made.
 *  Lazy (called on every read of the state), so no permanent subscription is
 *  needed to catch a change made while nothing was mounted. */
function syncScope(service: ListService): boolean {
  const st = states[service];
  const key = connKey(service);
  if (key === st.key) return false;
  st.key = key;
  reset(service);
  return true;
}

let authListenerInstalled = false;
function ensureAuthListener(): void {
  if (authListenerInstalled) return;
  authListenerInstalled = true;
  // A reconnect can be another account under the same scope (the stores drop
  // on it too). An event naming no service may concern either: both reset.
  window.addEventListener("aura:scrobble-auth-changed", (ev: Event) => {
    const detail = (ev as CustomEvent<unknown>).detail;
    const service = detail && typeof detail === "object"
      ? (detail as Record<string, unknown>).service
      : undefined;
    for (const s of SERVICES) {
      if (typeof service === "string" && service !== s) continue;
      reset(s);
    }
    emit();
    arm();
  });
}

// ---------------------------------------------------------------------------
// Freshness reads
// ---------------------------------------------------------------------------

function storeFreshness(service: ListService): { readAt: number; failedAt: number } {
  return service === "anilist" ? anilistSnapshotFreshness() : simklFreshness();
}

/** When the scheduler next checks `service`: the rule over the store's
 *  freshness, pushed later (never earlier) by a stalled check, which counts as
 *  a failure at the time it landed. */
function schedDue(service: ListService): number {
  const f = storeFreshness(service);
  const due = nextCheckAt(f);
  const stall = states[service].stallAt;
  if (stall <= f.readAt) return due;
  return Math.max(due, nextCheckAt({ readAt: f.readAt, failedAt: stall }));
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

async function checkAnilist(): Promise<void> {
  await ensureAnilistSnapshot(true);
  await Promise.all(heldAnilistMediaIds().map((id) => ensureAnilistMedia(id, true)));
}

function runCheck(service: ListService, user: boolean): void {
  syncScope(service);
  if (!runnable(service)) return;
  const st = states[service];
  if (st.inFlight) {
    // Join: the read already out answers this trigger too.
    if (user) st.userWaiting = true;
    return;
  }
  const gen = st.gen;
  const before = storeFreshness(service).readAt;
  st.userWaiting = user;
  const work = service === "anilist" ? checkAnilist() : forceSimklCheck();
  st.inFlight = work
    .catch(() => {})
    .then(() => {
      if (gen !== st.gen) return;
      st.inFlight = null;
      const f = storeFreshness(service);
      const failed = f.failedAt > f.readAt;
      st.stallAt = f.readAt <= before && !failed ? Date.now() : 0;
      if (st.userWaiting && !failed) {
        st.justRead = true;
        if (st.justReadTimer) clearTimeout(st.justReadTimer);
        st.justReadTimer = setTimeout(() => {
          if (gen !== st.gen) return;
          st.justReadTimer = null;
          st.justRead = false;
          emit();
        }, JUST_READ_MS);
      }
      st.userWaiting = false;
      emit();
      arm();
    });
  emit();
}

/** A user's forced read. A no-op while throttled; while a check is out it
 *  joins that one (and still takes the throttle). */
export function checkListNow(service: ListService): void {
  ensureAuthListener();
  syncScope(service);
  if (!runnable(service)) return;
  const st = states[service];
  const now = Date.now();
  if (!clickAllowed(st.lastForcedAt, now)) return;
  st.lastForcedAt = now;
  runCheck(service, true);
  arm();
}

/** When the user last forced a read of `service` (0: never, or reset since).
 *  Settings' "Check now" stays disabled for CLICK_THROTTLE_MS after it. */
export function listCheckForcedAt(service: ListService): number {
  syncScope(service);
  return states[service].lastForcedAt;
}

// ---------------------------------------------------------------------------
// The timer and the window-return trigger
// ---------------------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | null = null;
let timerAt = 0;
let unsubs: (() => void)[] = [];
let wasHidden = false;
let wasFocused = true;

function totalConsumers(): number {
  return states.anilist.consumers + states.simkl.consumers;
}

function clearTimer(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  timerAt = 0;
}

/** (Re)set the one timer to the earliest due check among services that have
 *  consumers, are runnable and are not already checking. None while hidden. */
function arm(): void {
  if (totalConsumers() === 0 || isWindowHidden()) {
    clearTimer();
    return;
  }
  let due = Infinity;
  for (const s of SERVICES) {
    const st = states[s];
    syncScope(s);
    if (st.consumers === 0 || st.inFlight || !runnable(s)) continue;
    due = Math.min(due, schedDue(s));
  }
  if (due === Infinity) {
    clearTimer();
    return;
  }
  if (timer && timerAt === due) return;
  clearTimer();
  // Clamped so a clock step (a read time from another machine's clock) can
  // never park the timer for longer than one period; an early fire re-arms.
  const delay = Math.min(Math.max(0, due - Date.now()), RECHECK_MS);
  timerAt = due;
  timer = setTimeout(onTimer, delay);
}

function onTimer(): void {
  timer = null;
  timerAt = 0;
  if (isWindowHidden()) return;
  const now = Date.now();
  for (const s of SERVICES) {
    const st = states[s];
    syncScope(s);
    if (st.consumers === 0 || st.inFlight || !runnable(s)) continue;
    if (schedDue(s) <= now) runCheck(s, false);
  }
  arm();
}

function onVisibility(): void {
  const hidden = isWindowHidden();
  const focused = isWindowFocused();
  const returned = (wasHidden && !hidden) || (!wasFocused && focused && !hidden);
  wasHidden = hidden;
  wasFocused = focused;
  if (returned) {
    const now = Date.now();
    for (const s of SERVICES) {
      const st = states[s];
      syncScope(s);
      if (st.consumers === 0 || st.inFlight || !runnable(s)) continue;
      const f = storeFreshness(s);
      if (returnCheckAllowed(f.readAt, f.failedAt, st.stallAt, now)) runCheck(s, false);
    }
  }
  arm();
}

function onStoreOrConn(): void {
  let changed = false;
  for (const s of SERVICES) if (syncScope(s)) changed = true;
  if (changed) emit();
  arm();
}

function start(): void {
  ensureAuthListener();
  wasHidden = isWindowHidden();
  wasFocused = isWindowFocused();
  unsubs = [
    subscribeWindowVisibility(onVisibility),
    subscribeScrobbleConnections(onStoreOrConn),
    subscribeAnilistStore(onStoreOrConn),
    subscribeSimklStore(onStoreOrConn),
  ];
}

function stop(): void {
  for (const u of unsubs) u();
  unsubs = [];
  clearTimer();
}

function addConsumer(service: ListService): void {
  if (totalConsumers() === 0) start();
  states[service].consumers += 1;
  arm();
}

function removeConsumer(service: ListService): void {
  const st = states[service];
  st.consumers = Math.max(0, st.consumers - 1);
  if (totalConsumers() === 0) stop();
  else arm();
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** Mark this surface as showing `service`'s list data: while at least one is
 *  mounted (and `enabled`), the scheduler re-checks that service. */
export function useFreshnessConsumer(service: ListService, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    addConsumer(service);
    return () => removeConsumer(service);
  }, [service, enabled]);
}

const IDLE: ListFreshness = Object.freeze({
  readAt: 0, nextAt: 0, busy: false, failed: false, justRead: false,
});

function subscribeAll(cb: () => void): () => void {
  listeners.add(cb);
  const unsubs = [
    subscribeScrobbleConnections(cb),
    subscribeAnilistStore(cb),
    subscribeSimklStore(cb),
  ];
  return () => {
    listeners.delete(cb);
    for (const u of unsubs) u();
  };
}

function compute(service: ListService, mediaId: number | null): ListFreshness | null {
  syncScope(service);
  if (!runnable(service)) return null;
  const st = states[service];
  const f = storeFreshness(service);
  let readAt = f.readAt;
  if (service === "anilist" && mediaId != null && mediaId > 0) {
    readAt = Math.max(readAt, anilistMediaReadAt(mediaId));
  }
  return {
    readAt,
    nextAt: schedDue(service),
    busy: st.inFlight !== null,
    // Against the SNAPSHOT read time only, so Detail (with a media read) and
    // Settings agree on a failed snapshot.
    failed: f.failedAt > f.readAt,
    justRead: st.justRead,
  };
}

/** The freshness ring's data for `service` (for AniList on Detail, pass the
 *  title's id: the read time is the newer of the list and that title's read).
 *  Returns the same object until a field changes. */
export function useListFreshness(service: ListService, anilistMediaId?: number | null): ListFreshness {
  const last = useRef<ListFreshness>(IDLE);
  const mediaId = service === "anilist" ? anilistMediaId ?? null : null;
  const getSnapshot = useCallback((): ListFreshness => {
    const next = compute(service, mediaId);
    if (!next) {
      last.current = IDLE;
      return IDLE;
    }
    const p = last.current;
    if (p.readAt === next.readAt && p.nextAt === next.nextAt && p.busy === next.busy
        && p.failed === next.failed && p.justRead === next.justRead) {
      return p;
    }
    last.current = next;
    return next;
  }, [service, mediaId]);
  return useSyncExternalStore(subscribeAll, getSnapshot, getSnapshot);
}
