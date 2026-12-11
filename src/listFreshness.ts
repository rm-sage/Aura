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
//   useListFreshness(service)
//       -> { readAt, spanFrom, nextAt, manualAt, busy, failed, justRead }
//       (a STABLE object while nothing changed; never re-renders per second:
//       the ring paints its own drain steps with timers, see FreshnessRing.tsx)
//   checkListNow(service) -> "started" | "joined" | "gated" | "off"
//       a user's forced read (the ring, "Check now"); "gated" inside the
//       manual gap (MANUAL_GAP_MS after the latest read, failed or stalled
//       check, or manual check), so the caller can show it.
//
// Rules
//   - One setTimeout, to the earliest `nextCheckAt` across services that have
//     consumers. None while the window is hidden.
//   - No check on a return to the window (user's call, 2026-12-08). Showing
//     the window again only re-arms the timer, so a check that fell due while
//     it was hidden runs once then (no catch-up burst).
//   - ONE read time per service: the list read. The ring drains from
//     `spanFrom` (the read, or the failure being retried) to `nextAt`, the
//     same instants the countdown uses, so the two always agree. A Detail
//     title's own media read is NOT mixed in (it restarted the ring with a
//     shorter span than the countdown: the 2026-12-08 mismatch).
//   - A service runs only when connected and not on the guest scope. A scope or
//     connection change (or an `aura:scrobble-auth-changed` naming it) resets
//     that service's state; a read still out from before lands into nothing.
//   - One check in flight per service; any other trigger joins it.
//   - AniList check: `ensureAnilistSnapshot(true)`, then `ensureAnilistMedia(id,
//     true)` for every held id. Simkl check: `forceSimklCheck()`. A held
//     id's failed forced media read counts as the AniList failure (folded into
//     `anilistSnapshotFreshness`) until a read of that id lands or it leaves
//     the screen, even past a later list read: the Detail row shows that read,
//     so a list read alone must not read as fresh. AniList answering that it
//     has no such title ("not_found") is not a failure.
//   - A check is judged by what happened DURING it: one that lands with no
//     newer read and no failure recorded since it started (nothing to read,
//     or Rust's 30 s Simkl floor answering from a snapshot it checked inside
//     the floor; after a failed attempt that floor answers `failed`) is scheduled as
//     a failure at the time it landed, never earlier than the rule's own due
//     time, so it cannot loop. An older failure still standing does not count
//     as this check's: its retry time is the one that just fired.
//   - Simkl's daily limit (2026-12-10): while a hold stands (`quotaUntil`,
//     from Rust) nothing is sent; the next check is the reset plus a random
//     1 to 3 min (`quotaSchedule`), the ring drains toward it, and a click is
//     gated until the reset itself (`holdUntil` names why). A due check the
//     low-budget reserve answered from the snapshot (`reserveAt`) counts as a
//     read for the schedule (never for the manual gate: a click must still
//     go); `lowBudget` tells the surfaces (until the reset Rust names,
//     `lowBudgetStands`). The scheduler's own check is sent `automatic` (a
//     click is not); a click that joins it while the reserve answers it from
//     the snapshot gets its own non-automatic read once it lands
//     (`joinedClickNeedsRead`), and only that read shows the check mark.
//   - Every stamp is wall clock. One ahead of the present (the clock stepped
//     back since it was taken) counts as unknown (`pastStamp`), so a step can
//     never hold the next check or the manual gate off for its length.
//
// Bounded: two fixed per-service entries, counters for consumers, one timer,
// one justRead timer per service.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  RECHECK_MS,
  joinedClickNeedsRead,
  manualAllowedAt,
  nextCheckAt,
  pastStamp,
  quotaSchedule,
  quotaSpreadMs,
  spanStartAt,
} from "./freshnessRules";
import {
  anilistSnapshotFreshness,
  ensureAnilistMedia,
  ensureAnilistSnapshot,
  heldAnilistMediaIds,
  subscribeAnilistStore,
} from "./anilistStore";
import { forceSimklCheck, simklFreshness, subscribeSimklStore } from "./simklStore";
import { getScrobbleConnections, subscribeScrobbleConnections } from "./scrobbleConn";
import { isWindowHidden, subscribeWindowVisibility } from "./windowVisibility";

export type ListService = "anilist" | "simkl";

export interface ListFreshness {
  /** Last successful read, ms epoch (0 = none). */
  readAt: number;
  /** Where the ring's drain starts: the instant `nextAt` counts from (the
   *  read, or the failure / stalled check being retried). */
  spanFrom: number;
  /** When the next scheduled check is due, ms epoch (0 = now / unknown). */
  nextAt: number;
  /** When a manual check is next allowed, ms epoch (at or before now: now). */
  manualAt: number;
  /** A check (scheduled or clicked) is in flight. */
  busy: boolean;
  /** The last read failed (a failure newer than the last read). */
  failed: boolean;
  /** True for JUST_READ_MS after a read the user started lands. */
  justRead: boolean;
  /** The daily limit is used up until this ms epoch (Simkl); 0 with no hold.
   *  Compare with the present: the object is not re-made when it passes. */
  holdUntil: number;
  /** Few requests left today (Simkl): background checks answer from the
   *  snapshot until the reset. */
  lowBudget: boolean;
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
  /** The in-flight check was sent `automatic` (the scheduler's), so a click
   *  that joins it may still need its own read (`joinedClickNeedsRead`). */
  sentAutomatic: boolean;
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
    consumers: 0, key: "", gen: 0, inFlight: null, userWaiting: false, sentAutomatic: false,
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
  st.sentAutomatic = false;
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

interface StoreFreshness {
  readAt: number;
  failedAt: number;
  quotaUntil: number;
  quotaFrom: number;
  reserveAt: number;
  lowBudget: boolean;
}

function storeFreshness(service: ListService): StoreFreshness {
  if (service === "simkl") return simklFreshness();
  return { ...anilistSnapshotFreshness(), quotaUntil: 0, quotaFrom: 0, reserveAt: 0, lowBudget: false };
}

/** The read the schedule counts from: the last read, or a due check the
 *  reserve answered from the snapshot, whichever is later. */
function effectiveRead(f: StoreFreshness): number {
  return Math.max(f.readAt, f.reserveAt);
}

/** The random spread past a hold's reset, picked once per hold. */
let spread = { until: 0, ms: 0 };
function spreadFor(until: number): number {
  if (spread.until !== until) spread = { until, ms: quotaSpreadMs(Math.random()) };
  return spread.ms;
}

/** The daily-limit hold's schedule for `service`, null with none standing. */
function holdSchedule(service: ListService, f: StoreFreshness, now: number) {
  if (service !== "simkl" || f.quotaUntil <= 0 || f.readAt > f.quotaUntil) return null;
  return quotaSchedule({ quotaUntil: f.quotaUntil, quotaFrom: f.quotaFrom, spreadMs: spreadFor(f.quotaUntil) }, now);
}

/** When the scheduler next checks `service` (`due`) and the instant that
 *  counts from (`from`, where the ring's drain starts): the hold's schedule
 *  while one stands, else the rule over the store's freshness, pushed later
 *  (never earlier) by a stalled check, which counts as a failure at the time
 *  it landed. */
function schedule(service: ListService): { due: number; from: number } {
  const raw = storeFreshness(service);
  const held = holdSchedule(service, raw, Date.now());
  if (held) return { due: held.due, from: held.from };
  const f = { readAt: effectiveRead(raw), failedAt: raw.failedAt };
  const due = nextCheckAt(f);
  const from = spanStartAt(f);
  const stall = pastStamp(states[service].stallAt, Date.now());
  if (stall <= f.readAt) return { due, from };
  const stalled = { readAt: f.readAt, failedAt: stall };
  const stallDue = nextCheckAt(stalled);
  return stallDue > due ? { due: stallDue, from: spanStartAt(stalled) } : { due, from };
}

function schedDue(service: ListService): number {
  return schedule(service).due;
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
  // Nothing is sent while the daily limit is used up (the timer waits for
  // the reset; a click is gated).
  if (heldUntil(service, Date.now()) > 0) return;
  const gen = st.gen;
  const beforeF = storeFreshness(service);
  const before = effectiveRead(beforeF);
  const startedAt = Date.now();
  st.userWaiting = user;
  st.sentAutomatic = !user;
  const work = service === "anilist" ? checkAnilist() : forceSimklCheck({ automatic: !user });
  st.inFlight = work
    .catch(() => {})
    .then(() => {
      if (gen !== st.gen) return;
      st.inFlight = null;
      const f = storeFreshness(service);
      // THIS check's outcome: a failure recorded since it started, a newer
      // read (a reserve answer counts), or neither (a stall). A failure from
      // before it is not its own. A daily-limit refusal is neither: the hold
      // schedules the next check.
      const read = effectiveRead(f);
      const failed = f.failedAt >= startedAt && f.failedAt > read;
      const moved = read !== before;
      st.stallAt = !moved && !failed ? Date.now() : 0;
      // A click that joined the scheduler's automatic check, which the
      // reserve answered from the snapshot: the click gets its own read (a
      // click is never held back by the reserve, and its check mark stands
      // for a real read only).
      if (service === "simkl" && joinedClickNeedsRead({
        joined: st.userWaiting,
        sentAutomatic: st.sentAutomatic,
        readBefore: beforeF.readAt,
        readAfter: f.readAt,
        reserveBefore: beforeF.reserveAt,
        reserveAfter: f.reserveAt,
        failed: f.failedAt > read,
        held: heldUntil(service, Date.now()) > 0,
      })) {
        st.userWaiting = false;
        st.lastForcedAt = Date.now();
        runCheck(service, true);
        arm();
        return;
      }
      if (st.userWaiting && !(f.failedAt > read) && heldUntil(service, Date.now()) === 0) {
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

export type ManualCheckResult = "started" | "joined" | "gated" | "off";

/** When the daily-limit hold standing for `service` ends, 0 with none. */
function heldUntil(service: ListService, now: number): number {
  const f = storeFreshness(service);
  return holdSchedule(service, f, now) && f.quotaUntil > now ? f.quotaUntil : 0;
}

/** When a manual check of `service` is next allowed (ms epoch; at or before
 *  now: now): the reset while a hold stands, else the manual gap. */
function manualAt(service: ListService): number {
  const f = storeFreshness(service);
  const st = states[service];
  const now = Date.now();
  // From real reads only: a reserve answer checked nothing, and a click must
  // still go while the budget is low.
  const gap = manualAllowedAt(
    f.readAt,
    Math.max(f.failedAt, pastStamp(st.stallAt, now)),
    pastStamp(st.lastForcedAt, now),
  );
  const held = heldUntil(service, now);
  return held > gap ? held : gap;
}

/** A user's forced read. While a check is out it joins that one ("joined":
 *  the spinner already shows it). Inside the manual gap it does nothing and
 *  says so ("gated"), for the caller to show. "off": the service cannot run. */
export function checkListNow(service: ListService): ManualCheckResult {
  ensureAuthListener();
  syncScope(service);
  if (!runnable(service)) return "off";
  const st = states[service];
  if (st.inFlight) {
    st.userWaiting = true;
    return "joined";
  }
  const now = Date.now();
  if (manualAt(service) > now) return "gated";
  st.lastForcedAt = now;
  runCheck(service, true);
  arm();
  return "started";
}

// ---------------------------------------------------------------------------
// The timer and the window-return trigger
// ---------------------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | null = null;
let timerAt = 0;
let unsubs: (() => void)[] = [];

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
  // Clamped as a backstop: the due time is never more than one period out
  // (stamps ahead of the present are dropped, `pastStamp`); an early fire
  // re-arms.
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

/** Hidden: the timer stops. Shown again: it re-arms (a check that fell due
 *  meanwhile runs then). Never a check of its own on a return. */
function onVisibility(): void {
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
  readAt: 0, spanFrom: 0, nextAt: 0, manualAt: 0, busy: false, failed: false, justRead: false,
  holdUntil: 0, lowBudget: false,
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

function compute(service: ListService): ListFreshness | null {
  syncScope(service);
  if (!runnable(service)) return null;
  const st = states[service];
  const f = storeFreshness(service);
  const sched = schedule(service);
  const holdUntil = heldUntil(service, Date.now());
  return {
    readAt: f.readAt,
    spanFrom: sched.from,
    nextAt: sched.due,
    manualAt: manualAt(service),
    busy: st.inFlight !== null,
    failed: holdUntil === 0 && f.failedAt > effectiveRead(f),
    justRead: st.justRead,
    holdUntil,
    lowBudget: holdUntil === 0 && f.lowBudget,
  };
}

/** The freshness ring's data for `service`. Returns the same object until a
 *  field changes. */
export function useListFreshness(service: ListService): ListFreshness {
  const last = useRef<ListFreshness>(IDLE);
  const getSnapshot = useCallback((): ListFreshness => {
    const next = compute(service);
    if (!next) {
      last.current = IDLE;
      return IDLE;
    }
    const p = last.current;
    if (p.readAt === next.readAt && p.spanFrom === next.spanFrom && p.nextAt === next.nextAt
        && p.manualAt === next.manualAt && p.busy === next.busy
        && p.failed === next.failed && p.justRead === next.justRead
        && p.holdUntil === next.holdUntil && p.lowBudget === next.lowBudget) {
      return p;
    }
    last.current = next;
    return next;
  }, [service]);
  return useSyncExternalStore(subscribeAll, getSnapshot, getSnapshot);
}
