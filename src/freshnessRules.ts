// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// freshnessRules - the list freshness scheduler's pure decisions (when the
// next AniList / Simkl re-check is due, where the ring's drain starts, when a
// click may force one). Import-free so node can check it with hand-written
// cases; listFreshness.ts is the stateful layer over it. One rule set for both
// services. There is no re-check on a return to the window (user's call,
// 2026-12-08): the 5 min timer and the manual check are the only triggers; a
// check that fell due while the window was hidden runs when it shows again.
// ---------------------------------------------------------------------------

/** A re-check every 5 min while a surface showing the list is mounted. */
export const RECHECK_MS = 300_000;
/** A manual check (the ring, "Check now") is allowed this long after the
 *  later of the last read, the last failed or stalled check and the last
 *  manual check, per service (see `manualAllowedAt`). Rust's forced Simkl
 *  floor (`FORCED_MIN_GAP`) is the same 30 s. */
export const MANUAL_GAP_MS = 30_000;
/** A failed read is tried again after this. */
export const FAIL_RETRY_MS = 120_000;

/** When the next check is due (ms epoch). A failure newer than the last read
 *  retries `FAIL_RETRY_MS` after it, else `RECHECK_MS` after the read. 0 when
 *  nothing was ever read or failed, meaning "check now". */
export function nextCheckAt(s: { readAt: number; failedAt: number }): number {
  if (s.readAt === 0 && s.failedAt === 0) return 0;
  return s.failedAt > s.readAt ? s.failedAt + FAIL_RETRY_MS : s.readAt + RECHECK_MS;
}

/** Where the countdown drains FROM: the moment the due time above counts
 *  from (the failure when retrying a failure, else the read). Pairs with
 *  `nextCheckAt`, so the drain always spans the real interval (5 min, or the
 *  2 min retry) and agrees with the countdown. */
export function spanStartAt(s: { readAt: number; failedAt: number }): number {
  return s.failedAt > s.readAt ? s.failedAt : s.readAt;
}

/** When a manual check is next allowed (ms epoch; at or before `now` means
 *  now): `MANUAL_GAP_MS` after the latest check of any kind, i.e. the later
 *  of the last successful read, the last failed (or stalled) check and the
 *  last manual check. A failure counts so a click never lands inside Rust's
 *  forced Simkl floor, which counts from the last attempt. */
export function manualAllowedAt(readAt: number, failedAt: number, lastManualAt: number): number {
  const from = Math.max(readAt, failedAt, lastManualAt);
  return from > 0 ? from + MANUAL_GAP_MS : 0;
}

/** How far past `now` a stamp may sit before it counts as from a clock that
 *  has since stepped back (Rust's wall stamps are taken before the reply
 *  reaches the webview, so a real one is never ahead of it). */
export const CLOCK_SLACK_MS = 5_000;

/** `stamp` as a time in the past, or 0 ("unknown") when it lies ahead of
 *  `now`: every freshness stamp is wall clock, and after a backward clock step
 *  a stamp from before the step would hold the next check (and the manual
 *  gate) off for as long as the step. Dropping it makes the next check due
 *  at once, and that read's stamp is on the corrected clock. */
export function pastStamp(stamp: number, now: number): number {
  return stamp > now + CLOCK_SLACK_MS ? 0 : stamp;
}

/** A daily-limit hold (Simkl) is checked again this long past the reset, plus
 *  up to `QUOTA_SPREAD_SPAN_MS` more picked at random per hold, so every client
 *  does not ask Simkl at the same instant (the reset is the same moment for
 *  everyone: midnight US Eastern). */
export const QUOTA_SPREAD_MIN_MS = 60_000;
export const QUOTA_SPREAD_SPAN_MS = 120_000;

/** The spread for a random `seed` in [0, 1): 1 to 3 min. */
export function quotaSpreadMs(seed: number): number {
  const s = Number.isFinite(seed) ? Math.min(Math.max(seed, 0), 0.999999) : 0;
  return QUOTA_SPREAD_MIN_MS + Math.floor(s * QUOTA_SPREAD_SPAN_MS);
}

/** The schedule while a daily-limit hold stands, null with none (or once the
 *  reset and its spread have passed): the next check is due at the reset plus
 *  the spread, the ring drains from when the hold was first seen
 *  (`quotaFrom`), and a manual check waits for the reset itself
 *  (`manualAt`). Nothing is sent before then: Rust would refuse it anyway. */
export function quotaSchedule(
  q: { quotaUntil: number; quotaFrom: number; spreadMs: number },
  now: number,
): { due: number; from: number; manualAt: number } | null {
  if (q.quotaUntil <= 0) return null;
  const due = q.quotaUntil + Math.max(0, q.spreadMs);
  if (now >= due) return null;
  const from = q.quotaFrom > 0 && q.quotaFrom < due ? q.quotaFrom : Math.min(now, due - 1);
  return { due, from, manualAt: q.quotaUntil };
}

/** Whether Rust's low-budget reserve flag still stands (Simkl): Rust says
 *  `low` with the instant it lapses on its own (`lowUntil`, the US Eastern
 *  midnight after `remaining` was read), so the flag drops at the reset
 *  without the frontend working the reset out. A flag with no lapse time
 *  does not stand. */
export function lowBudgetStands(low: boolean, lowUntil: number, now: number): boolean {
  return low && lowUntil > now;
}

/** Whether a user's click that JOINED a check sent `automatic` still needs
 *  its own read once that check lands: the reserve answered the automatic
 *  check from the snapshot (`reserveAt` moved, the real read did not), and
 *  nothing failed or holds requests. A click is never held back by the
 *  reserve, and its check mark must stand for a real read. */
export function joinedClickNeedsRead(s: {
  joined: boolean;
  sentAutomatic: boolean;
  readBefore: number;
  readAfter: number;
  reserveBefore: number;
  reserveAfter: number;
  failed: boolean;
  held: boolean;
}): boolean {
  return s.joined && s.sentAutomatic && !s.failed && !s.held
    && s.readAfter === s.readBefore && s.reserveAfter !== s.reserveBefore;
}
