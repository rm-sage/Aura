// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// calendarDay.ts: which LOCAL calendar day a release date names, for labels
// and day grouping (the Calendar, the Detail page's dates).
//
// Import-free, so it is checked under node with hand-written cases.
//
// Addons send two kinds of `released`:
//   - a DAY, written as UTC midnight ("2026-10-26T00:00:00.000Z", Cinemeta's
//     movies and many anime episodes) or a bare "2026-10-26". Formatted as an
//     instant, it reads one day early anywhere west of UTC (all of the
//     Americas: Oct 25), so it is taken as that calendar day in the user's
//     zone, the rule movieRelease.ts already follows for countdowns.
//   - a real air INSTANT ("2026-10-26T14:15:00Z"), kept as an instant and
//     placed on the user's own local day.
// A bare year ("2026") is Jan 1 of that year (Date.parse would read it as UTC
// midnight, Dec 31 of the year before in the Americas).
//
// These are LABEL and GROUPING days only. Whether an episode has aired is
// releasedMs / isVideoAired, which keep the instant, and so does an UNAIRED
// episode's "Airs <date>" label (Detail rows, the player's episode panel): it
// sits beside a countdown to that instant, and the two must agree.

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00(?::00(?:\.0+)?)?(?:Z|[+-]00:?00))?$/;
const DAY_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/;

function localDay(y: string, m: string, d: string): number | null {
  const t = new Date(Number(y), Number(m) - 1, Number(d)).getTime();
  return Number.isFinite(t) ? t : null;
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Local midnight of the day an EPISODE's `released` names: a day stamp as
 *  that calendar day, a real air instant as its local day; null if unreadable. */
export function episodeDayMs(released: string | null | undefined): number | null {
  if (!released) return null;
  const s = released.trim();
  const m = DATE_ONLY.exec(s);
  if (m) return localDay(m[1], m[2], m[3]);
  const t = Date.parse(s);
  return Number.isFinite(t) ? startOfLocalDay(t) : null;
}

/** Local midnight of the day a TITLE's date names (a movie's `released`,
 *  `release_info`, a year): the leading Y-M-D as a local day whatever time
 *  follows it (movie dates are days), a bare year as Jan 1; null if unreadable. */
export function titleDayMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const s = value.trim();
  if (/^\d{4}$/.test(s)) return new Date(Number(s), 0, 1).getTime();
  const m = DAY_PREFIX.exec(s);
  if (m) return localDay(m[1], m[2], m[3]);
  const t = Date.parse(s);
  return Number.isFinite(t) ? startOfLocalDay(t) : null;
}

/** "YYYY-MM-DD" of the user's LOCAL day at an instant (an ISO string or ms),
 *  with the daylight-saving offset of THAT date; null if unreadable. The
 *  AniList History push sends it as the row's day (`played_on`): Rust only
 *  knows today's offset, and the UTC day of `played_at` is a day off for an
 *  evening watch in the Americas or a morning one in Asia. */
export function localIsoDay(at: string | number | null | undefined): string | null {
  if (at == null || at === "") return null;
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return null;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
