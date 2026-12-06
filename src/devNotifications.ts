// Test notifications for the DevConsole `notifysend` command (one command:
// a burst or a spaced run, one for a library title, `stop` and `clear`).
//
// Import-free on purpose (checked under node with hand-written cases, like
// skipWindows.ts): the parser and the builder decide everything the commands
// do, and the DevConsole only dispatches what they return.
//
// Every test notification's id starts with DEV_NOTIF_PREFIX. That prefix is
// the whole contract:
//   - sync.ts treats such an entry as device-local, so a test run never
//     reaches the cloud or another device, and a pull keeps it locally;
//   - `notifysend clear` removes exactly these entries and nothing else.

export const DEV_NOTIF_PREFIX = "devtest:";

/** Most notifications one run may send. Matches the bubble's folded-arrival
 *  cap (FOLDED_CAP in NotificationsContext), which drops test arrivals before
 *  real ones. Runs pile up until `notifysend clear`, but the bell's eviction
 *  (capItems) never lets a test entry displace a real one. */
export const DEV_NOTIF_MAX_COUNT = 50;
/** Longest gap between two spaced sends (1 minute). */
export const DEV_NOTIF_MAX_INTERVAL_MS = 60_000;

export type DevNotifKind = "notice" | "success" | "warning" | "error" | "episode" | "release";
const KINDS: readonly DevNotifKind[] = ["notice", "success", "warning", "error", "episode", "release"];

export interface NotifySendPlan {
  count: number;
  /** 0 sends them all at once (one merged bubble); above 0, one every intervalMs. */
  intervalMs: number;
  kind: DevNotifKind;
}

export type NotifySendParse =
  | { ok: true; action: "send"; plan: NotifySendPlan }
  /** One notification shaped like the release scanner's, for a library title. */
  | { ok: true; action: "title"; imdbId: string }
  | { ok: true; action: "stop" }
  | { ok: true; action: "clear" }
  | { ok: false; error: string };

export const NOTIFYSEND_USAGE =
  "Usage: notifysend <count> [ms] [kind]  " +
  `(count 1-${DEV_NOTIF_MAX_COUNT}; ms 0-${DEV_NOTIF_MAX_INTERVAL_MS} between sends, none or 0 = all at once; ` +
  `kind: ${KINDS.join(" | ")}, default notice)  |  notifysend <tt id> (one for that library title)  ` +
  "|  notifysend stop (end a spaced run)  |  notifysend clear (remove every test notification)";

/** An IMDb title id: `tt` then digits. */
export function isImdbId(s: string): boolean {
  return /^tt\d{1,10}$/.test(s);
}

/** The prompt's inline hints for `notifysend` (devConsoleHints.ts): the
 *  placeholders still open for the words typed so far, or null before any.
 *  `stop`, `clear` and a title id take nothing more; after a count, [ms]
 *  goes once a number is typed and [kind] once a word is, in either order,
 *  as parseNotifySendArgs reads them. */
export function notifySendRemaining(args: readonly string[]): string[] | null {
  if (args.length === 0) return null;
  const a = args[0].toLowerCase();
  if (a === "stop" || a === "clear" || isImdbId(a)) return [];
  const rest = args.slice(1);
  const hasMs = rest.some((p) => /^\d+$/.test(p));
  const hasKind = rest.some((p) => !/^\d+$/.test(p));
  return [...(hasMs ? [] : ["[ms]"]), ...(hasKind ? [] : ["[kind]"])];
}

function isDevNotifKind(s: string): s is DevNotifKind {
  return (KINDS as readonly string[]).includes(s);
}

/** Whole non-negative integer in decimal, nothing else ("1e3", "2.5", "0x10" are refused). */
function parseWhole(s: string): number | null {
  if (!/^\d{1,7}$/.test(s)) return null;
  return Number(s);
}

/** Parse the text after `notifysend`. Arguments after the count may come in
 *  either order: a number is the interval, a word is the kind. */
export function parseNotifySendArgs(args: string): NotifySendParse {
  const parts = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { ok: false, error: NOTIFYSEND_USAGE };
  if (parts.length === 1 && parts[0] === "stop") return { ok: true, action: "stop" };
  if (parts.length === 1 && parts[0] === "clear") return { ok: true, action: "clear" };
  if (isImdbId(parts[0])) {
    if (parts.length > 1) return { ok: false, error: `notifysend: a title id takes nothing after it. ${NOTIFYSEND_USAGE}` };
    return { ok: true, action: "title", imdbId: parts[0] };
  }
  if (parts.length > 3) return { ok: false, error: NOTIFYSEND_USAGE };

  const count = parseWhole(parts[0]);
  if (count === null || count < 1 || count > DEV_NOTIF_MAX_COUNT) {
    return { ok: false, error: `notifysend: count must be a whole number from 1 to ${DEV_NOTIF_MAX_COUNT}. ${NOTIFYSEND_USAGE}` };
  }
  let intervalMs: number | null = null;
  let kind: DevNotifKind | null = null;
  for (const p of parts.slice(1)) {
    const n = parseWhole(p);
    if (n !== null) {
      if (intervalMs !== null) return { ok: false, error: `notifysend: two intervals given. ${NOTIFYSEND_USAGE}` };
      if (n > DEV_NOTIF_MAX_INTERVAL_MS) {
        return { ok: false, error: `notifysend: interval must be at most ${DEV_NOTIF_MAX_INTERVAL_MS} ms. ${NOTIFYSEND_USAGE}` };
      }
      intervalMs = n;
    } else if (isDevNotifKind(p)) {
      if (kind !== null) return { ok: false, error: `notifysend: two kinds given. ${NOTIFYSEND_USAGE}` };
      kind = p;
    } else {
      return { ok: false, error: `notifysend: "${p}" is not an interval or a kind. ${NOTIFYSEND_USAGE}` };
    }
  }
  return { ok: true, action: "send", plan: { count, intervalMs: intervalMs ?? 0, kind: kind ?? "notice" } };
}

export interface DevNotification {
  id: string;
  kind: DevNotifKind;
  title: string;
  subtitle: string;
  data: Record<string, unknown>;
}

/** The i-th (0-based) notification of run `runId`. Ids are unique per run
 *  and per index, so the bell's same-id re-fire guard never swallows one. */
export function buildDevNotification(runId: string, index: number, total: number, kind: DevNotifKind): DevNotification {
  const n = index + 1;
  return {
    id: `${DEV_NOTIF_PREFIX}${runId}:${n}`,
    kind,
    title: `Test notification ${n} of ${total}`,
    subtitle: `Sent by the DevConsole (notifysend, ${kind})`,
    data: { synthetic: true, devTest: true },
  };
}

export function isDevTestNotificationId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(DEV_NOTIF_PREFIX);
}
