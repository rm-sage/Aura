// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// broadcastLocal.ts: MAL's weekly broadcast slot ("Saturdays at 23:30 (JST)")
// in the user's own time zone, for the Details list (DetailFacts.tsx).
//
// Import-free, so it is checked under node with hand-written cases.
//
// JST is UTC+9 all year (Japan keeps no daylight saving). The slot is placed
// on its NEXT occurrence from `now` before it is formatted, so the user's
// zone applies the offset in force this week (a DST change moves it).
// Anything MAL writes that is not a plain weekday and time ("Unknown",
// "Fridays at Unknown", "Not scheduled once per week") gives null: no line is
// better than a wrong one.

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const SLOT_RE = /^\s*([A-Za-z]+?)s?\s+at\s+(\d{1,2}):(\d{2})\s*\(JST\)\s*$/i;
const JST_OFFSET_MS = 9 * 3600_000;

/** The next instant (UTC ms) the JST slot airs at or after `now`, or null. */
export function nextBroadcastMs(broadcast: string, now: number): number | null {
  const m = SLOT_RE.exec(broadcast);
  if (!m) return null;
  const day = DAYS.indexOf(m[1].toLowerCase());
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  if (day < 0 || hh > 23 || mm > 59) return null;
  // "Now" as a JST wall clock, read through UTC getters.
  const jst = new Date(now + JST_OFFSET_MS);
  const ahead = (day - jst.getUTCDay() + 7) % 7;
  let at = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate() + ahead, hh, mm) - JST_OFFSET_MS;
  if (at < now) at += 7 * 86400_000;
  return at;
}

/** "Saturdays at 9:30 AM (EST)" in `timeZone` (default: the system zone), or
 *  null when the slot cannot be read or the zone is already JST's offset. */
export function localBroadcast(broadcast: string, now: number, timeZone?: string): string | null {
  const at = nextBroadcastMs(broadcast, now);
  if (at == null) return null;
  const d = new Date(at);
  // Same wall clock as Japan: the JST line already says it.
  const offsetMin = (() => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    }).formatToParts(d);
    const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    return (Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute")) - at) / 60_000;
  })();
  if (Math.round(offsetMin) === 540) return null;
  // English weekday (the copy around it is English); the time in the user's
  // own format (12 or 24 hour).
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(d);
  const time = new Intl.DateTimeFormat(undefined, { timeZone, hour: "numeric", minute: "2-digit" }).format(d);
  const zone = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
    .formatToParts(d).find((p) => p.type === "timeZoneName")?.value;
  return `${weekday}s at ${time}${zone ? ` (${zone})` : ""}`;
}
