// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// freshnessRules - the list freshness scheduler's pure decisions (when the
// next AniList / Simkl re-check is due, whether a return to the window re-
// checks, whether a click may force one). Import-free so node can check it
// with hand-written cases; listFreshness.ts is the stateful layer over it.
// One rule set for both services.
// ---------------------------------------------------------------------------

/** A re-check every 5 min while a surface showing the list is mounted. */
export const RECHECK_MS = 300_000;
/** Coming back to the window re-checks when the last read is older than this. */
export const RETURN_STALE_MS = 60_000;
/** A click (the ring, "Check now") forces at most one read per this, per service. */
export const CLICK_THROTTLE_MS = 15_000;
/** A failed read is tried again after this. */
export const FAIL_RETRY_MS = 120_000;

/** When the next check is due (ms epoch). A failure newer than the last read
 *  retries `FAIL_RETRY_MS` after it, else `RECHECK_MS` after the read. 0 when
 *  nothing was ever read or failed, meaning "check now". */
export function nextCheckAt(s: { readAt: number; failedAt: number }): number {
  if (s.readAt === 0 && s.failedAt === 0) return 0;
  return s.failedAt > s.readAt ? s.failedAt + FAIL_RETRY_MS : s.readAt + RECHECK_MS;
}

/** Whether coming back to the window (visible again, or focused) checks now. */
export function dueOnReturn(readAt: number, now: number): boolean {
  return now - readAt > RETURN_STALE_MS;
}

/** Whether coming back to the window checks now: the read is `dueOnReturn`
 *  AND no failure (or stalled check, one that landed with no newer read) newer
 *  than the read is still inside its `FAIL_RETRY_MS` window. So a return while
 *  failing (visible, then focus as a separate event, or any alt-tab) never
 *  bypasses the retry rule. */
export function returnCheckAllowed(readAt: number, failedAt: number, stallAt: number, now: number): boolean {
  if (!dueOnReturn(readAt, now)) return false;
  if (failedAt > readAt && now < failedAt + FAIL_RETRY_MS) return false;
  if (stallAt > readAt && now < stallAt + FAIL_RETRY_MS) return false;
  return true;
}

/** Whether a user click may force a read now. */
export function clickAllowed(lastForcedAt: number, now: number): boolean {
  return now - lastForcedAt >= CLICK_THROTTLE_MS;
}
