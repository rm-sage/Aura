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
