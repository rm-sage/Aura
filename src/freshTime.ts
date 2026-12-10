/** Import-free time helpers for list freshness (read age, check countdown,
 *  ring fill). No imports so it can be checked under plain node. */

/** Compact relative-time formatter. Deliberately NO seconds bucket: the
 *  clock behind this advances every tick, so a "42s ago" reading would be
 *  wrong the instant after it rendered; "just now" is true for the whole
 *  sub-minute window. If you ever want real seconds here, the tick has to
 *  drop to 1 s with it (same rule as releaseCountdown.ts::showsSeconds). */
export function formatAgo(diffMs: number): string {
  if (diffMs < 0) return "just now";
  const sec = Math.round(diffMs / 1000);
  if (sec < 45) return "just now";
  const min = Math.round(diffMs / 60_000);
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(diffMs / 3_600_000);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(diffMs / 86_400_000);
  if (day < 30) return `${day}d ago`;
  const mon = Math.round(diffMs / (86_400_000 * 30));
  if (mon < 12) return `${mon}mo ago`;
  const yr = Math.round(diffMs / (86_400_000 * 365));
  return `${yr}y ago`;
}

/** A list read's age for the freshness surfaces (the ring's tip, Settings'
 *  list line): whole minutes rounded DOWN, so the age never reaches the
 *  5 min cadence while the countdown beside it still has time left ("read
 *  5 min ago" next to "next check in 0m 20s" read as an overdue check).
 *  An hour or more falls back to `formatAgo`. */
export function formatReadAgo(diffMs: number): string {
  if (diffMs < 60_000) return "just now";
  const min = Math.floor(diffMs / 60_000);
  return min < 60 ? `${min} min ago` : formatAgo(diffMs);
}

/** Time until the next re-check as m:ss ("4m 05s"). Rounds UP to whole
 *  seconds and floors at 0. Hours never occur at a 5 min cadence, but a
 *  value of an hour or more still reads sanely ("1h 05m"). */
export function formatCheckCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  }
  return `${m}m ${String(total % 60).padStart(2, "0")}s`;
}

/** A short wait as whole seconds ("18s"), rounded UP and floored at 0;
 *  a minute or more falls back to `formatCheckCountdown`. */
export function formatShortWait(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return total < 60 ? `${total}s` : formatCheckCountdown(ms);
}

/** Fraction of the read-to-next-check span still REMAINING, clamped 0..1.
 *  0 when the span is empty or inverted. */
export function ringProgress(readAt: number, nextAt: number, now: number): number {
  if (nextAt <= readAt) return 0;
  const f = (nextAt - now) / (nextAt - readAt);
  return Math.min(1, Math.max(0, f));
}

/** Time until a reset as words ("6 h 12 min", "12 min", "under a minute"),
 *  minutes rounded UP (Rust's `reset_in_text`, scrobble_simkl.rs). Never a
 *  clock time: Simkl's reset is midnight US Eastern, which is no one's local
 *  midnight but the East Coast's. */
export function formatResetIn(ms: number): string {
  const mins = Math.max(0, Math.ceil(ms / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return m === 0 ? "under a minute" : `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}
