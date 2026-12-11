# Simkl daily limit: design (2026-12-10)

The user asked for this ("Handle reaching the Simkl daily limit in Aura however you recommend"),
closing the open call from the list freshness audit: a Simkl daily-quota refusal was treated like a
network failure (retried every 2 min, "couldn't reach" copy).

## Facts (https://api.simkl.org/resources/rate-limits, read 2026-12-10)

- Aura signs in with AUTH V2 (PKCE), so the daily quota is PER USER: 500 requests a day on a free
  plan, 1,000 on PRO, shared by every V2 app the user has connected. Approximate (regions count
  separately); build against the published number.
- Every V2 response carries `X-RateLimit-Limit` (the user's allowance) and
  `X-RateLimit-Remaining` (left today). `Remaining: 0` arrives on a SUCCESSFUL response: the counter
  is compared after it increments, so the request that reaches 0 still goes through and the NEXT one
  fails.
- Over the limit: `429 {"error":"user_limit_exceeded"}` (V2) or `app_limit_exceeded` (V1, not
  Aura's case, handled the same way), with `Retry-After` = SECONDS until the reset (a duration).
  `429 {"error":"rate_limit"}` is the per-second burst limit (already handled: retry in about 2 s;
  ignore any Retry-After on it, it carries the daily reset).
- Every quota resets at midnight US Eastern (America/New_York, DST aware), the same instant for
  everyone. Show the reset as a RELATIVE time ("resets in 6 h"), never a clock time.
- Detail lookups (`GET /movies|tv|anime/{id}`, episode lists), `/redirect`, trending and calendar
  files do not count.
- `?debug_limit=user` on any request returns a genuine `user_limit_exceeded` refusal without
  spending anything (for manual testing only; never ship it).

## Goals

1. Once Simkl says the day is spent, Aura stops sending counted requests for that account until
   the reset: no 2 minute retries, no forced checks, no Queue sync attempts, no wasted scrobble POSTs.
2. The user is told plainly, once, in the places that already show Simkl state: "Simkl's daily
   limit is used up, resets in N h" (relative), never "couldn't reach Simkl".
3. Scrobbles are what matters most: when the day's allowance runs low, the automatic background
   checks stand down first so the remaining requests are left for scrobbles and the user's own
   actions.
4. Nothing is lost: a scrobble or list write refused by the hold keeps today's existing failure path
   (it is reported as a quota failure exactly like a real Simkl refusal), never silently dropped.

Non-goals: inbound sync, changing the AniList side, a quota meter UI of its own, persisting the
hold across restarts (one refused request after a restart is cheap and re-arms the hold).

## Design

### Rust (`src-tauri/src/scrobble_simkl.rs`, the only place that talks to Simkl)

- `SimklBudget` per scope (module static, bounded: at most 8 scopes, LRU): `limit`, `remaining`,
  `seen_at`, and `quota_until` (epoch ms or none). Read from EVERY response's `X-RateLimit-*`
  headers at the two send chokepoints (`send_paced`, `send_get_paced`, and any other `.send()` that
  carries the user's bearer, except the OAuth token exchange / refresh / revoke, which are not
  counted user requests).
- Arming the hold:
  - a `429` whose body error is `user_limit_exceeded` or `app_limit_exceeded`: `quota_until` = now
    + `Retry-After` seconds, clamped to (0, 25 h]; without a usable Retry-After, the next midnight
    US Eastern.
  - a successful response with `X-RateLimit-Remaining: 0`: `quota_until` = the next midnight US
    Eastern (the next counted request would be refused).
- Next midnight US Eastern is computed by hand (no new crate): Eastern is UTC-5, or UTC-4 from the
  second Sunday of March 02:00 local to the first Sunday of November 02:00 local. Unit tests cover
  both DST edges, a winter and a summer instant, and a time just before / after midnight Eastern.
- While `now < quota_until` for the scope, every COUNTED Simkl request short-circuits before it is
  sent with the existing quota outcome (`Write::Quota` / `ListFail::Quota` / `Authed::Quota`, the
  "quota" error string), logged once per hold under `[simkl]` ("daily limit reached; holding counted
  requests until the reset in N h"), not per request. A sign-out / account change clears the
  scope's budget.
- The low-budget reserve: when `remaining` is known and at or below `RESERVE` (50), AUTOMATIC reads
  (the 5 min list freshness re-check and the hover / Detail background reads; NOT a forced read the
  user clicked, NOT scrobbles, NOT list writes, NOT Queue sync writes, NOT import) answer from the
  snapshot without asking `/sync/activities`. The frontend tells Rust which reads are automatic (it
  already distinguishes forced reads). A Detail season-counts read (a counted POST) is not sent
  inside the reserve, except to replace counts already shown that the user's own write or a Check now
  click outdated (review round 4: `counts_reserved`, the snapshot's `owed` stamps). After a FAILED
  ask (a 5xx, a timeout), an automatic read with no snapshot or only a stale one asks again at most
  once per activities gap (review round 5: `reserve_floors_failed_ask`), and a counts read that really
  failed is retried after that gap, never held to the reset.
- The status / snapshot answers the frontend reads gain `quotaUntil` (epoch ms, 0 when none) and
  `budget: { limit, remaining } | null`, so the frontend never computes the reset itself. A refused
  read answers the existing `quota` code PLUS `quotaUntil`.
- The `activities calls today` in-memory counter stays as a log line, now also printing the real
  `remaining/limit` when known; its "passed 400" warn becomes a warn when `remaining` first drops
  to `RESERVE` or below (once per stretch; a new Eastern day that starts already low is a new
  stretch).

### Frontend

- `simklStore.ts`: keeps the latest `quotaUntil` (per scope) from any Simkl answer; exposes it in
  `simklFreshness()` (`{ readAt, failedAt, quotaUntil }`). A quota refusal is NOT a failure for the
  2 minute retry: it is its own state.
- `freshnessRules.ts` / `listFreshness.ts`: while `quotaUntil > now`, the Simkl schedule's next
  check is `quotaUntil` (plus a small random 1 to 3 min spread so every client does not hit Simkl at
  the same instant), the ring shows the hold (it drains toward the reset, or a still "paused" ring,
  whichever the existing ring supports cleanly), manual "Check now" is gated with the reason instead
  of the 30 s gap, and nothing is sent. At the reset the normal schedule resumes.
- Copy (no em or en dashes; relative times through the existing `freshTime.ts` formatting):
  - Ring tooltip / Settings status: "Simkl's daily limit is used up. Resets in 6 h 12 min." and, on
    the gated click, the same line lit (like the 30 s gate's line).
  - Rows keep showing what was last read (as with a failure).
  - The existing quota strings ("try again tomorrow") become the relative reset where a `quotaUntil`
    is known.
- `listSync.ts`: the Simkl quota hold uses `quotaUntil` instead of its fixed 1 h
  (`QUOTA_RETRY_MS` stays the fallback when no `quotaUntil` came back). The Settings status panel's
  "daily limit reached" reason shows the relative reset.
- The low-budget reserve on the frontend side: the automatic 5 min check passes `automatic: true`
  (or the existing equivalent) so Rust can apply the reserve; when Rust answers from the snapshot
  because of the reserve, the ring treats it as a successful read (the list is as fresh as Simkl let
  it be) and the Settings status shows "Low on Simkl requests today: background checks paused
  until the reset" while `remaining <= RESERVE`.

### Settings, sync, export

No new setting. Nothing new is stored or synced (the hold and budget are in memory, per scope).

## Testing

- Rust unit tests: header parsing, hold arming from a 429 body + Retry-After (and without one),
  from `Remaining: 0`, short-circuit while held, release at the reset, reserve gating only
  automatic reads, Eastern midnight math, per-scope isolation, scope clear on sign-out.
- Node checks for any import-free TS helper added (e.g. the schedule with a hold).
- Manual (the user's next dev run): append `?debug_limit=user` temporarily in a local build to see
  the refusal path end to end; never commit it.

## Release notes

A user-facing line under v2.5.2's "Fresher lists" (it is part of the same feature, new in 2.5.2, so
NOT under Fixes): when Simkl's daily request limit is used up, Aura pauses its Simkl checks until
the reset and says when that is, and when the day's allowance runs low it pauses background checks
first so scrobbles still go through.
