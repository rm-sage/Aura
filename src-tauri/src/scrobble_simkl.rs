// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! Simkl: sign-in, the completion push and the History backfill.
//!
//! Simkl is the second scrobble provider, and it SUPPLEMENTS AniList rather
//! than replacing it: an anime episode still goes to AniList (list progress)
//! and also to Simkl (a history row), and Simkl takes movies and series too.
//! Every path here is inert while
//! `scrobble_auth::SIMKL_CLIENT_ID` is empty: no request is made, and the only
//! trace is one info line per process.
//!
//! ## Sources
//!
//! The wire facts below come from Simkl's API docs, read 2026-09-24:
//!   * https://api.simkl.org/conventions/headers (three query params on every
//!     request, plus a User-Agent)
//!   * https://api.simkl.org/api-reference/auth-v2 and
//!     https://api.simkl.org/api-reference/oauth2-authorization-code
//!     (authorize on simkl.com, token on api.simkl.com, `state` and `iss`
//!     echoed back, `error=access_denied` on refusal)
//!   * https://api.simkl.org/api-reference/oauth2-pkce (S256 only; the
//!     RFC 7636 appendix B vector pinned in the tests)
//!   * https://api.simkl.org/api-reference/oauth2-tokens (7-day access token,
//!     180-day sliding NON-rotating refresh token, revoke)
//!   * https://api.simkl.org/api-reference/oauth2-scopes (omitting or
//!     misspelling `media:write` silently yields a read-only token)
//!   * https://api.simkl.org/api-reference/simkl/add-to-history and
//!     https://api.simkl.org/guides/sync (body shape, `not_found`,
//!     `use_tvdb_anime_seasons`, the write lock's lowercase `rate_limit` body)
//!   * https://api.simkl.org/resources/rate-limits (1 POST/s; the 400
//!     `RATE_LIMIT` per-user write lock; the 429 bodies; 412)
//!   * https://api.simkl.org/api-reference/simkl/get-user-settings (`user.name`)
//!
//! ## Sign-in: authorization code + PKCE, no proxy
//!
//! Simkl's AUTH V2 treats a desktop app as a PUBLIC client: no client_secret,
//! with PKCE proving that whoever redeems the code is whoever started the flow.
//! So unlike AniList there is nothing for the aura.animasec.dev proxy
//! to hold, and Aura talks to Simkl directly: `authorize_url` mints a verifier
//! and a single-use `state` (an `oauth_callback` nonce that carries the
//! verifier), the user consents in their own browser, Simkl redirects to
//! `REDIRECT_URI` on the loopback bridge, and `oauth_callback::handle_simkl`
//! exchanges the code here and re-emits the ordinary `aura://oauth/simkl?…`
//! deep-link, so the token reaches the keyring through `set_scrobble_auth_token`
//! exactly like every other provider's.
//!
//! ## Completion-only
//!
//! One `POST /sync/history` when playback ends past Aura's completion rule
//! (plus one fallback POST with show-level ids when an anime episode's
//! cour-level ids come back not_found; see `targets`), never
//! `/scrobble/start|pause|stop`. Three reasons: Aura deliberately avoids
//! live "watching now" pushes (a preview should not land on a public feed); Simkl's docs do not say who can see its "Watching now" banner; and
//! live scrobbling multiplies POSTs against a budget of ONE POST per second
//! with a 20-second per-user write lock. Real-time can be a later opt-in.
//!
//! ## Pacing
//!
//! Going over 1 POST/s answers `429 {"error":"rate_limit"}` and also starts a
//! temporary throttling block on the token or client_id (a `412
//! client_id_failed` while it lasts), and repeated overage extends it. The
//! separate `400 RATE_LIMIT` is the 20 s per-user write lock, not a rate
//! limit. Every POST from this module therefore goes through `send_paced`, one
//! at a time and at least `POST_SPACING` apart, which also keeps Aura from
//! colliding with its own per-user write lock. The History backfill batches up
//! to `CHUNK_MAX` rows into each request instead of one request per row.
//!
//! ## Daily limit
//!
//! The per-user daily quota (about 500 requests free, 1,000 PRO, shared by
//! every app the user connected) is read from every response's
//! `X-RateLimit-*` headers in `send_call`. Once Simkl says the day is spent
//! (a `429 user_limit_exceeded`, or a success with `Remaining: 0`), every
//! counted request for that scope answers `quota` WITHOUT being sent until the
//! reset (`Retry-After`, else midnight US Eastern); a read that decides no
//! write answers from the snapshot meanwhile, a write's decision read answers
//! `quota`. See "The daily request budget" below and
//! docs/superpowers/specs/2026-12-10-simkl-daily-limit-design.md.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::scrobble::ScrobbleSession;
use crate::scrobble_auth::{self, RefreshError, RefreshOutcome, ScrobbleAuthToken};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const API_BASE: &str = "https://api.simkl.com";

/// The consent page. On simkl.com, NOT api.simkl.com: that host 404s it.
const AUTHORIZE_URL: &str = "https://simkl.com/oauth2/authorize";

const TOKEN_PATH: &str = "/oauth2/token";
const REVOKE_PATH: &str = "/oauth2/revoke";
const HISTORY_PATH: &str = "/sync/history";
const HISTORY_REMOVE_PATH: &str = "/sync/history/remove";
const RATINGS_PATH: &str = "/sync/ratings";
const RATINGS_REMOVE_PATH: &str = "/sync/ratings/remove";
const ADD_TO_LIST_PATH: &str = "/sync/add-to-list";
const ACTIVITIES_PATH: &str = "/sync/activities";
/// The whole library. No `extended`: the default rows carry `status`,
/// `user_rating` and the external ids (the docs' "Phase 1" example), while
/// `extended=ids_only` returns ONLY the ids block (every external id Simkl
/// knows), without status or rating, so it is merged in by Simkl id.
const ALL_ITEMS_PATH: &str = "/sync/all-items";
/// Catalog lookup by external id (needs the user's token under AUTH V2).
const SEARCH_ID_PATH: &str = "/search/id";
const USER_SETTINGS_PATH: &str = "/users/settings";

/// The redirect URI registered with Simkl, which compares it as a plain
/// string: `127.0.0.1` not `localhost`, no trailing slash. The token exchange
/// must send the identical string (port included) or it burns the code. A test
/// pins it to the bridge's port and `oauth_callback::SIMKL_CALLBACK_PATH`.
pub const REDIRECT_URI: &str = "http://127.0.0.1:11471/oauth/callback/simkl";

/// Both scopes, spelled exactly. Omitting `scope`, or any misspelling of
/// `media:write`, silently grants a READ-ONLY token that only fails at the
/// first write, which is why the exchange also checks what came back.
const SCOPE: &str = "media:read media:write";

/// Simkl's issuer identifier (RFC 9207), echoed as `iss` on the redirect.
pub const ISSUER: &str = "https://simkl.com";

/// `app-name` must be a short lowercase identifier.
const APP_NAME: &str = "aura";
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const USER_AGENT: &str = concat!("Aura/", env!("CARGO_PKG_VERSION"));

/// Access-token lifetime. Simkl documents `expires_in` as always 604800.
pub const ACCESS_TOKEN_TTL_SECS: u64 = 7 * 24 * 3600;
/// Refresh-token lifetime, sliding forward on every refresh.
pub const REFRESH_TOKEN_TTL_SECS: u64 = 180 * 24 * 3600;
/// Refresh before a write once less than this much access-token life is left.
/// A day, as Simkl's docs suggest; the reactive 401 path is the backstop.
const PROACTIVE_REFRESH_WINDOW_SECS: u64 = 24 * 3600;

const OAUTH_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(8);
const REVOKE_TIMEOUT: Duration = Duration::from_secs(5);
/// The window-close flush budget, the same cap the other providers get.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// Minimum gap between two POSTs (the documented budget is 1 per second).
const POST_SPACING: Duration = Duration::from_millis(1100);
/// Wait before the single retry after Simkl's per-user write lock answered
/// (`400 {"error":"RATE_LIMIT"}`, spelled `rate_limit` in the sync guide, or a
/// 409 / 423). The lock is held for at most 20 s, so a retry after that long
/// cannot meet the same write.
const LOCK_RETRY_DELAY: Duration = Duration::from_secs(20);
/// Wait before retrying a per-second `429 rate_limit`, which clears at once.
const RATE_RETRY_DELAY: Duration = Duration::from_secs(2);
/// Wait before retrying a 5xx.
const SERVER_RETRY_DELAY: Duration = Duration::from_secs(5);

/// Most rows per backfill request.
const CHUNK_MAX: usize = 100;
/// Most items per list write (add-to-list, history remove): "every write
/// endpoint accepts arrays, 50 items in one request".
const LIST_CHUNK_MAX: usize = 50;
/// Minimum gap between two GETs (the documented budget is 10 GET/s).
const GET_SPACING: Duration = Duration::from_millis(120);
/// A full-library read can be large.
const READ_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a list snapshot is served to a status read without asking
/// `/sync/activities` again. Free accounts have 500 calls a day shared across
/// every app, and Aura's own writes patch the snapshot, so it does not go
/// stale on them.
const ACTIVITIES_MIN_GAP: Duration = Duration::from_secs(5 * 60);
/// The floor of a FORCED status read (the list freshness scheduler, a ring
/// click): inside it the snapshot answers without asking activities, so a
/// burst of forced checks costs one call (after a failed attempt the floor
/// answers `failed` instead: `within_attempt_floor`). The same 30 s as the
/// frontend's manual gap (`MANUAL_GAP_MS`, freshnessRules.ts).
const FORCED_MIN_GAP: Duration = Duration::from_secs(30);
/// How long after a FAILED attempt an unforced read that decides no write asks
/// nothing (`within_failed_rows_gap`). The same 2 min as the frontend's retry
/// (`FAIL_RETRY_MS`, freshnessRules.ts), whose forced read tests recovery.
const FAILED_ROWS_GAP: Duration = Duration::from_secs(2 * 60);
/// The `/sync/activities` requests sent today: `(local day number, count)`,
/// each retry included. Counted only (logged under `simkl`, beside Simkl's
/// own `remaining/limit` when a response has told it), never capped. In
/// memory only: a restart starts the count again, and other apps share the
/// account's budget, so it is a lower bound on the day's use.
static ACTIVITIES_DAY: std::sync::Mutex<(i64, u32)> = std::sync::Mutex::new((0, 0));

/// Count one activities call on local day `today`: a new day restarts at 1.
/// Returns the new count.
fn bump_activities_day(state: &mut (i64, u32), today: i64) -> u32 {
    if state.0 != today {
        *state = (today, 0);
    }
    state.1 = state.1.saturating_add(1);
    state.1
}

/// Days since the epoch on the local calendar (the derivation of
/// `scrobble_anilist::today_local`).
fn local_day_number() -> i64 {
    (now_secs() as i64 + crate::devlog::local_utc_offset_minutes() as i64 * 60).div_euclid(86_400)
}

/// Count and log one `/sync/activities` call for `scope`.
fn count_activities_call(scope: &str) {
    let n = {
        let mut g = ACTIVITIES_DAY.lock().unwrap_or_else(|e| e.into_inner());
        bump_activities_day(&mut g, local_day_number())
    };
    let known = budget_log_text_in(&budgets(), scope, wall_ms());
    crate::devlog!(info, "simkl", "activities calls today: {n}{known}");
}

/// When each scope last ASKED activities (success or failure; a failed
/// refresh is stamped again when it ENDS, so the floor counts from the
/// failure, not from the start of a slow attempt), so a forced read floors
/// against the last attempt: after a failed call the snapshot's own `checked`
/// time is unchanged, and N serialised forced reads would each call again.
/// Bounded by `ATTEMPT_SCOPES`.
static ACTIVITIES_ATTEMPTS: std::sync::Mutex<Vec<(String, Instant)>> = std::sync::Mutex::new(Vec::new());
const ATTEMPT_SCOPES: usize = 8;

fn note_activities_attempt(scope: &str) {
    let mut g = ACTIVITIES_ATTEMPTS.lock().unwrap_or_else(|e| e.into_inner());
    g.retain(|(s, _)| s != scope);
    g.push((scope.to_string(), Instant::now()));
    while g.len() > ATTEMPT_SCOPES {
        g.remove(0);
    }
}

fn since_activities_attempt(scope: &str) -> Option<Duration> {
    let g = ACTIVITIES_ATTEMPTS.lock().unwrap_or_else(|e| e.into_inner());
    g.iter().find(|(s, _)| s == scope).map(|(_, at)| at.elapsed())
}

/// Forget a scope's last attempt (its snapshot was dropped: a disconnect, a
/// sign-out, another account), so the next forced read asks at once.
fn forget_activities_attempt(scope: &str) {
    ACTIVITIES_ATTEMPTS.lock().unwrap_or_else(|e| e.into_inner()).retain(|(s, _)| s != scope);
}

/// A FORCED read (`max_age` is `FORCED_MIN_GAP`) sends no new activities call
/// while the last attempt FAILED inside the floor: the attempt is newer than
/// the snapshot's last successful check (`since_checked`, None with no
/// snapshot). Such a read answers `failed`, never the old rows as a success:
/// the attempt may have been another caller's (planSync, an add, the seasons
/// read), whose failure the frontend never saw, and a forced read answered
/// from the snapshot would look like a check that found nothing new. A stale
/// snapshot (a write it could not patch) is floored too: the floor never
/// serves its rows, and asking again inside it during an outage would cost a
/// call per serialised forced read. A read after a successful check asks.
/// Other reads keep their own gap (`within_failed_rows_gap` for the unforced
/// ones).
fn within_attempt_floor(
    max_age: Duration,
    since_attempt: Option<Duration>,
    since_checked: Option<Duration>,
) -> bool {
    max_age == FORCED_MIN_GAP && failed_within(FORCED_MIN_GAP, since_attempt, since_checked)
}

/// Whether the last attempt failed less than `gap` ago: it is newer than the
/// snapshot's last successful check (or there is no snapshot).
fn failed_within(gap: Duration, since_attempt: Option<Duration>, since_checked: Option<Duration>) -> bool {
    since_attempt.is_some_and(|attempt| attempt < gap && since_checked.map_or(true, |checked| attempt < checked))
}

/// An UNFORCED read that decides no write (a hovered card, a Detail row) sends
/// nothing while the last attempt failed inside `FAILED_ROWS_GAP`: each title
/// asks for itself, so while Simkl answers 5xx every new card would send its
/// own activities call (and its retry) into the day's budget, all queued on
/// the snapshot lock ahead of the scheduler's recovery check. A write decision
/// (`ReadFor::Write`) always asks.
fn within_failed_rows_gap(
    read: ReadFor,
    max_age: Duration,
    since_attempt: Option<Duration>,
    since_checked: Option<Duration>,
) -> bool {
    read == ReadFor::Rows
        && max_age != FORCED_MIN_GAP
        && failed_within(FAILED_ROWS_GAP, since_attempt, since_checked)
}

// ── The daily request budget ──
//
// https://api.simkl.org/resources/rate-limits (read 2026-12-10): under AUTH
// V2 the daily quota is PER USER (about 500 requests on a free plan, 1,000 on
// PRO), shared by every V2 app the user connected. Every V2 response carries
// `X-RateLimit-Limit` / `X-RateLimit-Remaining`; the request that brings
// Remaining to 0 still succeeds and the NEXT one is refused with
// `429 {"error":"user_limit_exceeded"}` (or `app_limit_exceeded`) and a
// `Retry-After` in SECONDS until the reset, which is midnight US Eastern for
// everyone. So once the day is spent, every counted request for the scope
// short-circuits here as `Write::Quota` until the reset (`quota_held`). The
// numbers themselves are only logged (the activities counter's line). In
// memory only (a restart sends one request, whose refusal re-arms the hold),
// per scope, at most `BUDGET_SCOPES`.

/// The longest hold a `Retry-After` may set (Simkl's reset is under a day
/// away; this only caps a nonsense value).
const QUOTA_HOLD_MAX_MS: u64 = 25 * 3600 * 1000;
/// Scopes whose budget is kept (least recently used evicted).
const BUDGET_SCOPES: usize = 8;

/// One scope's view of its Simkl daily budget.
#[derive(Clone, Debug, Default, PartialEq)]
struct SimklBudget {
    scope: String,
    /// The Simkl account (`account_key`) the numbers belong to, once known: a
    /// different account under the same scope starts over.
    account: Option<String>,
    /// `X-RateLimit-Limit`: the user's daily allowance (logged only).
    limit: Option<u32>,
    /// `X-RateLimit-Remaining`: left today, as of `seen_at_ms` (logged only).
    remaining: Option<u32>,
    /// Wall ms of the response `remaining` came from (0: none).
    seen_at_ms: u64,
    /// Wall ms the hold ends (0: no hold).
    quota_until_ms: u64,
}

static BUDGETS: std::sync::Mutex<Vec<SimklBudget>> = std::sync::Mutex::new(Vec::new());

/// What one response's headers say about the budget.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct RateHeaders {
    limit: Option<u32>,
    remaining: Option<u32>,
    /// `Retry-After` as delta-seconds (an HTTP date is not used by Simkl and
    /// reads as None).
    retry_after_secs: Option<u64>,
}

fn header_number<T: std::str::FromStr>(h: &reqwest::header::HeaderMap, name: &str) -> Option<T> {
    h.get(name)?.to_str().ok()?.trim().parse().ok()
}

fn rate_headers(h: &reqwest::header::HeaderMap) -> RateHeaders {
    RateHeaders {
        limit: header_number(h, "x-ratelimit-limit"),
        remaining: header_number(h, "x-ratelimit-remaining"),
        retry_after_secs: header_number(h, "retry-after"),
    }
}

/// The scope's entry, moved to the back (most recently used), created when
/// missing; the oldest is evicted past `BUDGET_SCOPES`.
fn budget_slot<'a>(v: &'a mut Vec<SimklBudget>, scope: &str) -> &'a mut SimklBudget {
    if let Some(i) = v.iter().position(|b| b.scope == scope) {
        let b = v.remove(i);
        v.push(b);
    } else {
        v.push(SimklBudget { scope: scope.to_string(), ..Default::default() });
        while v.len() > BUDGET_SCOPES {
            v.remove(0);
        }
    }
    let last = v.len() - 1;
    &mut v[last]
}

/// Note one response for `scope`: its budget headers, and the hold a daily
/// refusal (`429 user_limit_exceeded` / `app_limit_exceeded`) or a success
/// with `Remaining: 0` arms. The per-second `429 rate_limit` never arms one
/// (its Retry-After is the daily reset, not its own). Returns the wall ms a
/// NEWLY armed hold ends (for its one log line), None otherwise.
fn note_budget_in(
    v: &mut Vec<SimklBudget>,
    scope: &str,
    status: u16,
    code: &str,
    h: RateHeaders,
    now_ms: u64,
) -> Option<u64> {
    let b = budget_slot(v, scope);
    if h.limit.is_some() {
        b.limit = h.limit;
    }
    let quota_refusal = status == 429 && (code == "user_limit_exceeded" || code == "app_limit_exceeded");
    let remaining = if quota_refusal { Some(h.remaining.unwrap_or(0)) } else { h.remaining };
    if let Some(r) = remaining {
        b.remaining = Some(r);
        b.seen_at_ms = now_ms;
    }
    let until = if quota_refusal {
        Some(match h.retry_after_secs.filter(|s| *s > 0) {
            Some(secs) => now_ms + secs.saturating_mul(1000).min(QUOTA_HOLD_MAX_MS),
            None => next_midnight_eastern_ms(now_ms),
        })
    } else if (200..300).contains(&status) && h.remaining == Some(0) {
        Some(next_midnight_eastern_ms(now_ms))
    } else {
        None
    }?;
    if b.quota_until_ms <= now_ms {
        b.quota_until_ms = until;
        Some(until)
    } else {
        b.quota_until_ms = b.quota_until_ms.max(until);
        None
    }
}

/// The wall ms the scope's hold ends, None with no hold. A hold whose time
/// has come is released here, and the day's numbers with it.
fn held_until_in(v: &mut [SimklBudget], scope: &str, now_ms: u64) -> Option<u64> {
    let b = v.iter_mut().find(|b| b.scope == scope)?;
    if b.quota_until_ms == 0 {
        return None;
    }
    if now_ms >= b.quota_until_ms {
        b.quota_until_ms = 0;
        b.remaining = None;
        b.seen_at_ms = 0;
        return None;
    }
    Some(b.quota_until_ms)
}

/// A different Simkl account under `scope` starts the budget over (the quota
/// is per Simkl user).
fn budget_account_in(v: &mut Vec<SimklBudget>, scope: &str, account: &str) {
    let b = budget_slot(v, scope);
    if b.account.as_deref() == Some(account) {
        return;
    }
    if b.account.is_some() {
        *b = SimklBudget { scope: scope.to_string(), ..Default::default() };
    }
    b.account = Some(account.to_string());
}

/// The budget field every reply the frontend reads carries: `quotaUntil`
/// (wall ms the hold ends, 0 with no hold), so the frontend never works out
/// the reset itself.
fn budget_fields_in(v: &mut [SimklBudget], scope: &str, now_ms: u64) -> Map<String, Value> {
    let until = held_until_in(v, scope, now_ms).unwrap_or(0);
    let mut out = Map::new();
    out.insert("quotaUntil".to_string(), json!(until));
    out
}

/// The scope's `remaining/limit` as read today (Eastern), for the log line.
fn budget_log_text_in(v: &[SimklBudget], scope: &str, now_ms: u64) -> String {
    v.iter()
        .find(|b| b.scope == scope)
        .filter(|b| b.seen_at_ms > 0 && next_midnight_eastern_ms(b.seen_at_ms) > now_ms)
        .and_then(|b| {
            let r = b.remaining?;
            Some(match b.limit {
                Some(l) => format!(" (Simkl: {r}/{l} left)"),
                None => format!(" (Simkl: {r} left)"),
            })
        })
        .unwrap_or_default()
}

fn budgets() -> std::sync::MutexGuard<'static, Vec<SimklBudget>> {
    BUDGETS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Note one response (`note_budget_in`) and log a newly armed hold, once.
fn note_budget(scope: &str, status: u16, code: &str, h: RateHeaders) {
    let now = wall_ms();
    let armed = note_budget_in(&mut budgets(), scope, status, code, h, now);
    if let Some(until) = armed {
        crate::devlog!(
            warn, "simkl",
            "daily limit reached; holding counted requests until the reset in {}",
            reset_in_text(until.saturating_sub(now)),
        );
    }
}

/// The wall ms the scope's hold ends, None with no hold.
fn quota_held(scope: &str) -> Option<u64> {
    held_until_in(&mut budgets(), scope, wall_ms())
}

fn budget_account(scope: &str, account: &str) {
    budget_account_in(&mut budgets(), scope, account);
}

fn budget_fields(scope: &str) -> Map<String, Value> {
    budget_fields_in(&mut budgets(), scope, wall_ms())
}

/// Forget a scope's budget (a disconnect, a sign-out).
fn clear_budget(scope: &str) {
    budgets().retain(|b| b.scope != scope);
}

/// "6 h 12 min", "12 min", "under a minute" (minutes rounded up).
fn reset_in_text(ms: u64) -> String {
    let mins = ms.div_ceil(60_000);
    match (mins / 60, mins % 60) {
        (0, 0) => "under a minute".to_string(),
        (0, m) => format!("{m} min"),
        (h, 0) => format!("{h} h"),
        (h, m) => format!("{h} h {m} min"),
    }
}

/// Day of the week for a day number (days since 1970-01-01), 0 = Sunday.
fn weekday(days: i64) -> i64 {
    (days + 4).rem_euclid(7)
}

/// The day number of the `n`th Sunday of `month` in `year`.
fn nth_sunday(year: i64, month: i64, n: i64) -> i64 {
    let first = crate::arc_align::days_from_civil(year, month, 1);
    first + (7 - weekday(first)) % 7 + 7 * (n - 1)
}

/// US Eastern's UTC offset in seconds at `utc_secs`: -4 h from the second
/// Sunday of March 02:00 EST (07:00 UTC) to the first Sunday of November
/// 02:00 EDT (06:00 UTC), else -5 h. By hand, so no time-zone crate.
fn eastern_offset_secs(utc_secs: i64) -> i64 {
    let (year, _, _) = civil_from_days((utc_secs - 5 * 3600).div_euclid(86_400));
    let start = nth_sunday(year, 3, 2) * 86_400 + 7 * 3600;
    let end = nth_sunday(year, 11, 1) * 86_400 + 6 * 3600;
    if utc_secs >= start && utc_secs < end { -4 * 3600 } else { -5 * 3600 }
}

/// The next midnight in America/New_York after `now_ms`, as wall ms: when
/// every Simkl quota resets. A DST change happens at 02:00, never at
/// midnight, so the offset is read again at the midnight itself.
fn next_midnight_eastern_ms(now_ms: u64) -> u64 {
    let utc = (now_ms / 1000) as i64;
    let local = utc + eastern_offset_secs(utc);
    let midnight_local = (local.div_euclid(86_400) + 1) * 86_400;
    let guess = midnight_local - eastern_offset_secs(utc);
    let at = midnight_local - eastern_offset_secs(guess);
    (at.max(0) as u64) * 1000
}

/// Wall-clock milliseconds since the epoch.
fn wall_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}
/// The oldest snapshot a planSync decision may rest on: the never-demote
/// check of an add and the "still plantowatch" check of a destructive
/// `/sync/history/remove`. Older, one activities read (cheap, and a no-op
/// pull when nothing moved) runs first, and again before each write chunk.
const WRITE_FRESH: Duration = Duration::from_secs(60);
/// Plain `/search/id` failures in a row (network, an odd 4xx) after which a
/// planSync run stops looking titles up; the writes already queued still go.
const LOOKUP_FAIL_STREAK: u32 = 3;
/// Scopes whose list snapshot is kept (oldest evicted).
const SNAPSHOT_SCOPES: usize = 2;
/// Most `/search/id` lookups in one burst window, per scope. Simkl's docs:
/// "Resolving more than ~20 IDs in a loop? Stop".
const RESOLVE_BURST: u32 = 20;
const RESOLVE_BURST_WINDOW: Duration = Duration::from_secs(10 * 60);
/// Most `/search/id` lookups a day, per scope (a free account has 500 calls a
/// day for every app it uses).
const RESOLVE_DAILY: u32 = 100;
const RESOLVE_DAY: Duration = Duration::from_secs(24 * 3600);
/// Lookup results kept (oldest evicted), and for how long.
const RESOLVE_CACHE_MAX: usize = 1000;
const RESOLVE_HIT_TTL: Duration = Duration::from_secs(7 * 24 * 3600);
const RESOLVE_MISS_TTL: Duration = Duration::from_secs(24 * 3600);

/// The error every entry point returns in a build with no client_id.
pub const NOT_CONFIGURED: &str = "Simkl sign-in is not set up in this build";

// ---------------------------------------------------------------------------
// Configuration, HTTP client, request builder, pacing
// ---------------------------------------------------------------------------

/// Whether this build carries a Simkl client_id. Side-effect free, for the
/// availability signal and the Settings summary.
pub fn is_configured() -> bool {
    !scrobble_auth::SIMKL_CLIENT_ID.is_empty()
}

static NOT_CONFIGURED_LOGGED: AtomicBool = AtomicBool::new(false);

/// The client_id, or `None` in a build without one. The first `None` of the
/// process logs one info line; after that it stays silent, so an unconfigured
/// build does not add a line to every playback.
fn client_id() -> Option<&'static str> {
    if is_configured() {
        return Some(scrobble_auth::SIMKL_CLIENT_ID);
    }
    if !NOT_CONFIGURED_LOGGED.swap(true, Ordering::Relaxed) {
        crate::devlog!(
            info, "scrobble",
            "Simkl is not configured in this build (SIMKL_CLIENT_ID is empty); every Simkl path is off",
        );
    }
    None
}

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// Shared client. `https_only` like every other account client; each request
/// sets its own timeout, the client-level one is only a ceiling.
fn http() -> &'static reqwest::Client {
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .https_only(true)
            .timeout(OAUTH_TIMEOUT)
            .pool_max_idle_per_host(1)
            .pool_idle_timeout(Duration::from_secs(30))
            .build()
            .expect("Simkl HTTP client init failed")
    })
}

/// Every Simkl request starts here: the three identifying query params Simkl
/// asks for on EVERY call (`client_id`, `app-name`, `app-version`) and the
/// `Aura/<version>` User-Agent. Callers add the bearer token, body and timeout.
fn request(
    client:    &reqwest::Client,
    method:    reqwest::Method,
    path:      &str,
    client_id: &str,
) -> reqwest::RequestBuilder {
    client
        .request(method, format!("{API_BASE}{path}"))
        .query(&[("client_id", client_id), ("app-name", APP_NAME), ("app-version", APP_VERSION)])
        .header(reqwest::header::USER_AGENT, USER_AGENT)
}

fn post_gate() -> &'static tokio::sync::Mutex<Option<Instant>> {
    static GATE: OnceLock<tokio::sync::Mutex<Option<Instant>>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(None))
}

/// Send a POST no sooner than `POST_SPACING` after the previous one finished.
/// The gate is held across the send, so Simkl POSTs from anywhere in the
/// process (a completion push, a backfill, a refresh) go out one at a time.
async fn send_paced(rb: reqwest::RequestBuilder) -> reqwest::Result<reqwest::Response> {
    let mut last = post_gate().lock().await;
    if let Some(prev) = *last {
        let since = prev.elapsed();
        if since < POST_SPACING {
            tokio::time::sleep(POST_SPACING - since).await;
        }
    }
    let res = rb.send().await;
    *last = Some(Instant::now());
    res
}

fn get_gate() -> &'static tokio::sync::Mutex<Option<Instant>> {
    static GATE: OnceLock<tokio::sync::Mutex<Option<Instant>>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(None))
}

/// Send a GET no sooner than `GET_SPACING` after the previous one went out.
async fn send_get_paced(rb: reqwest::RequestBuilder) -> reqwest::Result<reqwest::Response> {
    {
        let mut last = get_gate().lock().await;
        if let Some(prev) = *last {
            let since = prev.elapsed();
            if since < GET_SPACING {
                tokio::time::sleep(GET_SPACING - since).await;
            }
        }
        *last = Some(Instant::now());
    }
    rb.send().await
}

/// A reqwest error's Display includes the request URL, query and all, so logs
/// name only the category.
fn category(e: &reqwest::Error) -> &'static str {
    if e.is_timeout() {
        "timeout"
    } else if e.is_connect() {
        "connect"
    } else if e.is_decode() {
        "decode"
    } else {
        "send"
    }
}

/// The machine-readable `error` code from a Simkl error body (both the OAuth
/// envelope and the API's own `{error, code, message}` use this key), reduced
/// to a plain identifier so it is safe to log.
fn error_code(raw: &str) -> String {
    #[derive(Deserialize)]
    struct ErrorBody {
        #[serde(default)]
        error: Option<String>,
    }
    serde_json::from_str::<ErrorBody>(raw)
        .ok()
        .and_then(|b| b.error)
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .take(40)
        .collect()
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// PKCE + the authorize URL
// ---------------------------------------------------------------------------

/// Unpadded base64url (RFC 4648 section 5), the encoding PKCE uses for both
/// the verifier and the challenge.
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b1 = chunk.get(1).copied().unwrap_or(0);
        let b2 = chunk.get(2).copied().unwrap_or(0);
        let n = (u32::from(chunk[0]) << 16) | (u32::from(b1) << 8) | u32::from(b2);
        // 1 byte -> 2 chars, 2 -> 3, 3 -> 4; no padding.
        for i in 0..=chunk.len() {
            out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// A fresh `code_verifier`: 32 random bytes, base64url, i.e. 43 characters
/// from the unreserved set, the form Simkl's docs recommend.
///
/// The bytes are the SHA-256 of three v4 UUIDs. The crate has no direct RNG
/// dependency, and `uuid`'s v4 draws from the OS generator (`getrandom`); three
/// of them hold 366 random bits (6 of each 128 are fixed version / variant
/// bits), and hashing condenses that into 32 uniformly distributed bytes.
pub(crate) fn new_verifier() -> Zeroizing<String> {
    let mut hasher = Sha256::new();
    for _ in 0..3 {
        hasher.update(uuid::Uuid::new_v4().as_bytes());
    }
    Zeroizing::new(base64url(&hasher.finalize()))
}

/// S256 challenge: base64url(SHA-256(verifier)), hashing the verifier STRING.
fn challenge_for(verifier: &str) -> String {
    base64url(&Sha256::digest(verifier.as_bytes()))
}

/// Percent-encode a query value, spaces as `%20` (Simkl's documented form for
/// the space-separated scope) rather than the `+` of form encoding.
/// `byte_serialize` escapes a literal `+` as `%2B`, so every `+` it emits is a
/// space and the replacement is exact.
fn pct(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

fn build_authorize_url(client_id: &str, state: &str, challenge: &str) -> String {
    let params = [
        ("client_id", client_id),
        ("redirect_uri", REDIRECT_URI),
        ("response_type", "code"),
        ("scope", SCOPE),
        ("state", state),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
    ];
    let query: Vec<String> = params.iter().map(|(k, v)| format!("{k}={}", pct(v))).collect();
    format!("{AUTHORIZE_URL}?{}", query.join("&"))
}

/// The `simkl` arm of `scrobble_oauth_authorize_url`: the URL the frontend
/// opens in the system browser. Mints the verifier and a single-use `state`
/// holding it (see `oauth_callback::issue_pkce_state`); the URL itself is never
/// logged, since it carries the state.
pub fn authorize_url() -> Result<String, String> {
    let Some(client_id) = client_id() else {
        return Err(NOT_CONFIGURED.to_string());
    };
    if !crate::streaming::is_running() {
        return Err(
            "Simkl sign-in needs Aura's local callback listener on port 11471, which another \
             process is using. Close it and try again."
                .to_string(),
        );
    }
    let verifier = new_verifier();
    let challenge = challenge_for(&verifier);
    let state = crate::oauth_callback::issue_pkce_state("simkl", verifier);
    crate::devlog!(
        info, "scrobble",
        "oauth start (simkl) -> system browser, PKCE S256, loopback callback on {}",
        crate::oauth_callback::SIMKL_CALLBACK_PATH,
    );
    Ok(build_authorize_url(client_id, &state, &challenge))
}

// ---------------------------------------------------------------------------
// Token exchange, display name, refresh, revoke
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
}

/// A successful code exchange, ready for the deep-link.
pub(crate) struct TokenGrant {
    pub access_token: String,
    pub refresh_token: Option<String>,
    /// Absolute unix seconds, the unit `set_scrobble_auth_token` stores.
    pub expires_at: u64,
}

/// Why a code exchange failed, as far as the landing page needs to know.
pub(crate) enum ExchangeError {
    /// No client_id in this build (unreachable in practice: no state is minted).
    NotConfigured,
    /// `401 invalid_client`: the client_id is not enabled for AUTH V2 as a
    /// public app. The most likely first-run failure, so it gets its own page.
    InvalidClient,
    /// Simkl granted a token without `media:write`; the grant was revoked.
    ReadOnly,
    /// Simkl refused the grant (`invalid_grant`: code expired, reused, or a
    /// PKCE mismatch). A failed exchange burns the code either way.
    Rejected,
    /// Network, 5xx, or an unreadable response.
    Transient,
}

fn scope_grants_write(scope: &str) -> bool {
    scope.split_whitespace().any(|s| s == "media:write")
}

/// Exchange an authorization code for tokens. Public client: `client_id` and
/// `code_verifier`, never a secret. Called once per code, never retried, since
/// Simkl consumes a code even when the exchange fails.
pub(crate) async fn exchange_code(code: &str, verifier: &str) -> Result<TokenGrant, ExchangeError> {
    let Some(client_id) = client_id() else {
        return Err(ExchangeError::NotConfigured);
    };
    let form = [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", REDIRECT_URI),
        ("client_id", client_id),
        ("code_verifier", verifier),
    ];
    let rb = request(http(), reqwest::Method::POST, TOKEN_PATH, client_id)
        .timeout(OAUTH_TIMEOUT)
        .form(&form);
    let resp = match send_paced(rb).await {
        Ok(r) => r,
        Err(e) => {
            crate::devlog!(warn, "scrobble", "Simkl code exchange failed: {}", category(&e));
            return Err(ExchangeError::Transient);
        }
    };
    let status = resp.status().as_u16();
    let raw = resp.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        let code = error_code(&raw);
        if code == "invalid_client" {
            crate::devlog!(
                warn, "scrobble",
                "Simkl code exchange: invalid_client. The client_id must have OAuth 2.0 (AUTH V2) \
                 enabled and be registered as a desktop app (a server app needs a secret Aura \
                 does not have) in Simkl's developer settings",
            );
            return Err(ExchangeError::InvalidClient);
        }
        crate::devlog!(warn, "scrobble", "Simkl code exchange refused (status={status}, error={code})");
        return Err(if status >= 500 { ExchangeError::Transient } else { ExchangeError::Rejected });
    }
    let body: TokenResponse = match serde_json::from_str(&raw) {
        Ok(b) => b,
        Err(e) => {
            crate::devlog!(warn, "scrobble", "Simkl code exchange: unreadable token response: {e}");
            return Err(ExchangeError::Transient);
        }
    };
    if body.access_token.is_empty() {
        crate::devlog!(warn, "scrobble", "Simkl code exchange: token response carried no access_token");
        return Err(ExchangeError::Transient);
    }
    let refresh_token = body.refresh_token.filter(|r| !r.is_empty());
    // Check the scope actually granted rather than trusting the request:
    // Simkl downgrades silently. A read-only grant would only surface as a
    // 403 on the first completion, so refuse it now and revoke it.
    if let Some(scope) = body.scope.as_deref() {
        if !scope_grants_write(scope) {
            crate::devlog!(
                warn, "scrobble",
                "Simkl granted scope {scope:?} without media:write; revoking the read-only grant",
            );
            let token = refresh_token.as_deref().unwrap_or(&body.access_token);
            revoke_raw(client_id, token).await;
            return Err(ExchangeError::ReadOnly);
        }
    }
    crate::devlog!(info, "scrobble", "Simkl code exchange OK (refresh token: {})", refresh_token.is_some());
    Ok(TokenGrant {
        access_token: body.access_token,
        refresh_token,
        expires_at: now_secs() + body.expires_in.unwrap_or(ACCESS_TOKEN_TTL_SECS),
    })
}

/// The signed-in user's display name (`GET /users/settings` -> `user.name`),
/// best-effort: any failure connects without a name, as the other providers do.
pub(crate) async fn fetch_username(access_token: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Settings {
        #[serde(default)]
        user: Option<User>,
    }
    #[derive(Deserialize)]
    struct User {
        #[serde(default)]
        name: Option<String>,
    }
    let client_id = client_id()?;
    let resp = match request(http(), reqwest::Method::GET, USER_SETTINGS_PATH, client_id)
        .bearer_auth(access_token)
        .timeout(OAUTH_TIMEOUT)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            crate::devlog!(info, "scrobble", "Simkl /users/settings {}: connecting without a name", category(&e));
            return None;
        }
    };
    if !resp.status().is_success() {
        crate::devlog!(
            info, "scrobble",
            "Simkl /users/settings status {}: connecting without a name",
            resp.status().as_u16(),
        );
        return None;
    }
    let settings: Settings = resp.json().await.ok()?;
    let name = settings.user?.name?;
    let name = name.trim();
    (!name.is_empty()).then(|| name.chars().take(64).collect())
}

/// The `simkl` arm of `scrobble_auth::refresh_access_token`: serialised per
/// scope, a caller whose failing token was
/// already replaced gets the fresh one without a second refresh, `Rejected`
/// clears the keyring entry, `Transient` leaves it alone.
///
/// Simkl's refresh is NON-rotating (the same refresh token comes back), so
/// the serialisation is not about a double-spent refresh token. It matters
/// for a different reason: a refresh replaces the grant's
/// access token and the previous one stops working at once, so two
/// overlapping refreshes would each invalidate what the other just stored.
pub(crate) async fn refresh_token(
    scope: &str,
    failing_access_token: Option<&str>,
) -> Result<RefreshOutcome, RefreshError> {
    let Some(client_id) = client_id() else {
        return Err(RefreshError::Transient(NOT_CONFIGURED.to_string()));
    };
    match scrobble_auth::read_token_for("simkl", scope) {
        Some(t) if t.refresh_token.as_deref().is_some_and(|r| !r.is_empty()) => {}
        _ => return Err(RefreshError::NoRefreshToken),
    }

    let lock = scrobble_auth::refresh_lock_for(&format!("simkl:{scope}"));
    let _guard = lock.lock().await;

    // Re-read under the lock: another task may have refreshed while we queued.
    let Some(stored) = scrobble_auth::read_token_for("simkl", scope) else {
        return Err(RefreshError::NoRefreshToken);
    };
    if let Some(failing) = failing_access_token {
        if failing != stored.access_token {
            crate::devlog!(
                info, "scrobble",
                "Simkl refresh skipped for scope={scope}: another task already refreshed the token",
            );
            return Ok(RefreshOutcome { access_token: stored.access_token });
        }
    }
    let Some(refresh) = stored.refresh_token.clone().filter(|r| !r.is_empty()) else {
        return Err(RefreshError::NoRefreshToken);
    };

    let form = [
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh.as_str()),
        ("client_id", client_id),
    ];
    let rb = request(http(), reqwest::Method::POST, TOKEN_PATH, client_id)
        .timeout(OAUTH_TIMEOUT)
        .form(&form);
    let resp = match send_paced(rb).await {
        Ok(r) => r,
        Err(e) => {
            let reason = format!("network error ({})", category(&e));
            crate::devlog!(warn, "scrobble", "Simkl refresh for scope={scope} failed: {reason}");
            return Err(RefreshError::Transient(reason));
        }
    };
    let status = resp.status().as_u16();
    let raw = resp.text().await.unwrap_or_default();

    if !(200..300).contains(&status) {
        let code = error_code(&raw);
        if code == "invalid_grant" {
            // The refresh token is dead: revoked from Simkl's Connected Apps,
            // or idle past its 180 days. Only a new sign-in helps, so clear
            // the entry and let Settings show the reconnect state.
            scrobble_auth::clear_token_for("simkl", scope);
            crate::devlog!(
                warn, "scrobble",
                "Simkl refresh rejected (invalid_grant) for scope={scope}: refresh token dead, token cleared",
            );
            return Err(RefreshError::Rejected);
        }
        // invalid_client, 429, 5xx and the rest say nothing about THIS token,
        // so it is left in place.
        let reason = format!("status {status} ({code})");
        crate::devlog!(warn, "scrobble", "Simkl refresh for scope={scope} failed: {reason}");
        return Err(RefreshError::Transient(reason));
    }

    let body = match serde_json::from_str::<TokenResponse>(&raw) {
        Ok(b) if !b.access_token.is_empty() => b,
        _ => {
            let reason = "unreadable refresh response".to_string();
            crate::devlog!(warn, "scrobble", "Simkl refresh for scope={scope} failed: {reason}");
            return Err(RefreshError::Transient(reason));
        }
    };
    // Store whatever comes back. Simkl repeats the same refresh token, but
    // keeping the old one when a response omits it is what avoids ending up
    // with no refresh path at all.
    let new_token = ScrobbleAuthToken {
        access_token:  body.access_token.clone(),
        refresh_token: body.refresh_token.filter(|r| !r.is_empty()).or(Some(refresh)),
        expires_at:    Some(now_secs() + body.expires_in.unwrap_or(ACCESS_TOKEN_TTL_SECS)),
        username:      stored.username,
    };
    if let Err(e) = scrobble_auth::store_token_for("simkl", scope, &new_token) {
        return Err(RefreshError::Transient(e));
    }
    crate::devlog!(
        info, "scrobble",
        "Simkl token refreshed for scope={scope} (expires_at={:?})",
        new_token.expires_at,
    );
    Ok(RefreshOutcome { access_token: body.access_token })
}

/// The `simkl` arm of `scrobble_auth::revoke_access_token`. Revokes by the
/// refresh token (revoking either half ends the whole grant), capped at
/// `REVOKE_TIMEOUT`, every failure swallowed: Disconnect never waits on Simkl.
pub(crate) async fn revoke(scope: &str) {
    // A disconnect: this scope's library rows belong to the account going away.
    drop_snapshot(scope).await;
    let Some(client_id) = client_id() else { return };
    let Some(tok) = scrobble_auth::read_token_for("simkl", scope) else { return };
    let token = tok.refresh_token.filter(|r| !r.is_empty()).unwrap_or(tok.access_token);
    revoke_raw(client_id, &token).await;
}

async fn revoke_raw(client_id: &str, token: &str) {
    let form = [("token", token), ("client_id", client_id)];
    let rb = request(http(), reqwest::Method::POST, REVOKE_PATH, client_id)
        .timeout(REVOKE_TIMEOUT)
        .form(&form);
    // The outer cap also covers any wait at the POST gate.
    match tokio::time::timeout(REVOKE_TIMEOUT, send_paced(rb)).await {
        // A 200 is all revoke ever answers (RFC 7009), so it confirms nothing.
        Ok(Ok(r)) if r.status().is_success() => {
            crate::devlog!(info, "scrobble", "Simkl revoke sent");
        }
        Ok(Ok(r)) => {
            crate::devlog!(
                warn, "scrobble",
                "Simkl revoke returned {} (ignored, disconnecting anyway)",
                r.status().as_u16(),
            );
        }
        Ok(Err(e)) => {
            crate::devlog!(
                warn, "scrobble",
                "Simkl revoke request failed ({}) (ignored, disconnecting anyway)",
                category(&e),
            );
        }
        Err(_) => {
            crate::devlog!(warn, "scrobble", "Simkl revoke timed out (ignored, disconnecting anyway)");
        }
    }
}

// ---------------------------------------------------------------------------
// What to send: targets from a ScrobbleSession
//
// Two kinds of episode address, never mixed in one entry:
//
//   * AnimeEpisode: ids naming ONE anime entry (AniList / Kitsu / MAL /
//     AniDB) with the episode number local to it. Simkl's native anime model
//     is AniDB's (each cour its own title, episodes restart at 1), so this
//     needs no numbering translation at all. The source is AIOMetadata's
//     per-video AniList pair when the session has it (the same mapping
//     AniList's fast path trusts), else an anime-database video id.
//   * ShowEpisode: show-level ids (the series-root IMDb id, or a TMDB / TVDB
//     show id) with the VideoEntry's season/episode, which is Cinemeta / TVDB
//     style. Sent with `use_tvdb_anime_seasons: true`, the documented switch
//     that makes Simkl read season/number as TVDB per-season numbering when
//     the title turns out to be anime (the default is AniDB-sequential).
//     Nothing is converted to absolute numbering client-side.
//
// An anime session tries its AnimeEpisode first and its ShowEpisode only if
// Simkl reports the first not_found, one POST each. Mixing both id sets into
// one entry would let Simkl resolve a cour-level id and then read TVDB
// numbers against it.
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
enum SimklTarget {
    Movie { ids: Map<String, Value> },
    ShowEpisode { ids: Map<String, Value>, season: u32, number: u32 },
    AnimeEpisode { ids: Map<String, Value>, number: u32 },
}

/// Stremio id prefixes that name one anime entry, episodes local to it.
const ANIME_ID_KEYS: &[&str] = &["anilist", "anidb", "kitsu", "mal"];
/// Stremio id prefixes that name a whole show (or a movie). TMDB ids are only
/// ever sent inside a typed `movies` / `shows` entry, since a bare TMDB id is
/// ambiguous between the two.
const SHOW_ID_KEYS: &[&str] = &["tmdb", "tvdb"];

fn is_imdb(s: &str) -> bool {
    s.len() >= 3 && s.len() <= 16 && s.starts_with("tt") && s[2..].bytes().all(|b| b.is_ascii_digit())
}

/// A Stremio id split into its database key, id value, and trailing numbers
/// (`tt0903747:1:5` -> imdb "tt0903747", [1, 5]; `kitsu:46474:5` -> kitsu
/// 46474, [5]). `None` for anything not well-formed, so only well-formed ids
/// are ever sent.
struct StremioId {
    key:   &'static str,
    value: Value,
    rest:  Vec<u32>,
}

fn parse_stremio_id(id: &str) -> Option<StremioId> {
    let mut parts = id.trim().split(':');
    let head = parts.next()?;
    let (key, value) = if is_imdb(head) {
        ("imdb", Value::String(head.to_string()))
    } else {
        let key = ANIME_ID_KEYS.iter().chain(SHOW_ID_KEYS).copied().find(|k| *k == head)?;
        let n: u64 = parts.next()?.parse().ok().filter(|n| *n > 0)?;
        (key, json!(n))
    };
    let rest: Option<Vec<u32>> = parts.map(|p| p.parse().ok()).collect();
    Some(StremioId { key, value, rest: rest? })
}

/// Ordered candidates for one session, best first. Empty means Simkl has
/// nothing it can key on and the push is skipped.
fn targets(sess: &ScrobbleSession) -> Vec<SimklTarget> {
    let video = parse_stremio_id(&sess.imdb_id);
    let parent_imdb = sess.series_imdb_id.as_deref().map(str::trim).filter(|s| is_imdb(s));

    if sess.media_type == "movie" {
        let mut ids = Map::new();
        if let Some(v) = video.as_ref().filter(|v| v.rest.is_empty()) {
            ids.insert(v.key.to_string(), v.value.clone());
        }
        if !ids.contains_key("imdb") {
            if let Some(p) = parent_imdb {
                ids.insert("imdb".to_string(), Value::String(p.to_string()));
            }
        }
        return if ids.is_empty() { Vec::new() } else { vec![SimklTarget::Movie { ids }] };
    }

    let cour = match (
        sess.anilist_id.filter(|n| *n > 0),
        sess.anilist_episode.filter(|n| *n > 0),
    ) {
        (Some(id), Some(number)) => {
            let mut ids = Map::new();
            ids.insert("anilist".to_string(), json!(id));
            Some(SimklTarget::AnimeEpisode { ids, number })
        }
        _ => video
            .as_ref()
            .filter(|v| ANIME_ID_KEYS.contains(&v.key) && v.rest.len() == 1 && v.rest[0] > 0)
            .map(|v| {
                let mut ids = Map::new();
                ids.insert(v.key.to_string(), v.value.clone());
                SimklTarget::AnimeEpisode { ids, number: v.rest[0] }
            }),
    };

    let show_video = video.as_ref().filter(|v| v.key == "imdb" || SHOW_ID_KEYS.contains(&v.key));
    let mut show_ids = Map::new();
    if let Some(p) = parent_imdb {
        show_ids.insert("imdb".to_string(), Value::String(p.to_string()));
    }
    if let Some(v) = show_video {
        show_ids.entry(v.key.to_string()).or_insert_with(|| v.value.clone());
    }
    // The VideoEntry's own numbers win over the id-parsed ones.
    let numbering = match (sess.season, sess.episode_num) {
        (Some(season), Some(number)) => Some((season, number)),
        _ => show_video.filter(|v| v.rest.len() == 2).map(|v| (v.rest[0], v.rest[1])),
    };
    let show = match numbering {
        Some((season, number)) if number > 0 && !show_ids.is_empty() => {
            Some(SimklTarget::ShowEpisode { ids: show_ids, season, number })
        }
        _ => None,
    };

    cour.into_iter().chain(show).collect()
}

/// One `/sync/history` entry for `target`, and the top-level array it goes in.
fn history_entry(target: &SimklTarget, watched_at: Option<&str>) -> (&'static str, Value) {
    let stamp = |mut v: Value| -> Value {
        if let Some(ts) = watched_at {
            v["watched_at"] = Value::String(ts.to_string());
        }
        v
    };
    match target {
        SimklTarget::Movie { ids } => ("movies", stamp(json!({ "ids": ids }))),
        SimklTarget::ShowEpisode { ids, season, number } => (
            "shows",
            json!({
                "ids": ids,
                "use_tvdb_anime_seasons": true,
                "seasons": [{ "number": season, "episodes": [stamp(json!({ "number": number }))] }],
            }),
        ),
        SimklTarget::AnimeEpisode { ids, number } => (
            "shows",
            json!({
                "ids": ids,
                "seasons": [{ "number": 1, "episodes": [stamp(json!({ "number": number }))] }],
            }),
        ),
    }
}

/// The request body for a set of entries: one element per entry (entries for
/// the same show are NOT merged, so a `not_found` echo maps back to its row).
fn history_body(entries: &[(&'static str, Value)]) -> Value {
    let mut movies = Vec::new();
    let mut shows = Vec::new();
    for (bucket, entry) in entries {
        if *bucket == "movies" {
            movies.push(entry.clone());
        } else {
            shows.push(entry.clone());
        }
    }
    let mut body = Map::new();
    if !movies.is_empty() {
        body.insert("movies".to_string(), Value::Array(movies));
    }
    if !shows.is_empty() {
        body.insert("shows".to_string(), Value::Array(shows));
    }
    Value::Object(body)
}

/// A short, secret-free description of a target for log lines.
fn describe(target: &SimklTarget) -> String {
    match target {
        SimklTarget::Movie { ids } => format!("movie {}", Value::Object(ids.clone())),
        SimklTarget::ShowEpisode { ids, season, number } => {
            format!("show S{season}E{number} {}", Value::Object(ids.clone()))
        }
        SimklTarget::AnimeEpisode { ids, number } => {
            format!("anime ep {number} {}", Value::Object(ids.clone()))
        }
    }
}

// ---------------------------------------------------------------------------
// Timestamps
// ---------------------------------------------------------------------------

/// Days since 1970-01-01 to (year, month, day), proleptic Gregorian. Howard
/// Hinnant's civil_from_days, the inverse of `arc_align::days_from_civil`.
pub(crate) fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// Unix seconds as `YYYY-MM-DDTHH:MM:SSZ`, the form Simkl documents.
fn iso_utc(secs: u64) -> String {
    let (year, month, day) = civil_from_days((secs / 86_400) as i64);
    let rem = secs % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60,
    )
}

/// A History row's `played_at` in Simkl's form. Empty means no backdate
/// (Simkl then stamps the request time).
/// Fractional seconds, which JavaScript's `toISOString` always adds, are
/// dropped. Anything that is not a UTC timestamp is an `Err`: a malformed value
/// would otherwise fail the whole batched request with a 400.
fn normalize_watched_at(raw: &str) -> Result<Option<String>, ()> {
    let s = raw.trim();
    if s.is_empty() {
        return Ok(None);
    }
    let main = s
        .strip_suffix('Z')
        .or_else(|| s.strip_suffix("+00:00"))
        .ok_or(())?;
    let (head, frac) = main.split_once('.').unwrap_or((main, ""));
    if !frac.bytes().all(|b| b.is_ascii_digit()) {
        return Err(());
    }
    let b = head.as_bytes();
    if b.len() != 19 {
        return Err(());
    }
    for (i, c) in b.iter().enumerate() {
        let ok = match i {
            4 | 7 => *c == b'-',
            10 => *c == b'T',
            13 | 16 => *c == b':',
            _ => c.is_ascii_digit(),
        };
        if !ok {
            return Err(());
        }
    }
    let num = |from: usize, to: usize| head[from..to].parse::<u32>().unwrap_or(u32::MAX);
    let in_range = (1..=12).contains(&num(5, 7))
        && (1..=31).contains(&num(8, 10))
        && num(11, 13) < 24
        && num(14, 16) < 60
        && num(17, 19) <= 60;
    if !in_range {
        return Err(());
    }
    Ok(Some(format!("{head}Z")))
}

// ---------------------------------------------------------------------------
// The /sync/history write
// ---------------------------------------------------------------------------

/// A 2xx reply, parsed as far as Aura needs.
struct HistoryReply {
    status: u16,
    raw: String,
    /// False when the body was not a JSON object at all.
    parsed: bool,
    /// Every `not_found` echo, whichever bucket it came in (Simkl files a
    /// missed anime under `shows` whatever wrapper it was sent in).
    not_found: Vec<Value>,
    added_movies: u64,
    added_episodes: u64,
    statuses: usize,
}

fn parse_reply(status: u16, raw: String) -> HistoryReply {
    let v: Option<Value> = serde_json::from_str(&raw).ok();
    let parsed = v.as_ref().is_some_and(Value::is_object);
    let mut not_found = Vec::new();
    if let Some(buckets) = v.as_ref().and_then(|v| v.get("not_found")).and_then(Value::as_object) {
        for list in buckets.values() {
            if let Some(items) = list.as_array() {
                not_found.extend(items.iter().cloned());
            }
        }
    }
    let added = v.as_ref().and_then(|v| v.get("added"));
    let count = |key: &str| added.and_then(|a| a.get(key)).and_then(Value::as_u64).unwrap_or(0);
    let statuses = added
        .and_then(|a| a.get("statuses"))
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    HistoryReply {
        status,
        added_movies: count("movies"),
        added_episodes: count("episodes"),
        statuses,
        not_found,
        parsed,
        raw,
    }
}

/// What one POST came back as.
enum Write {
    Reply(HistoryReply),
    Unauthorized,
    /// Worth ONE retry after the delay: the per-user write lock, the per-second
    /// rate limit, or a server error.
    Busy(Duration),
    /// The user's daily allowance is spent (it resets at midnight US Eastern).
    Quota,
    /// 412: the client_id was refused, or a throttling block is active.
    ClientRejected,
    /// 403 `insufficient_scope`: this token cannot write.
    ReadOnly,
    /// No status came back (a timeout, a dropped connection): unlike
    /// `Failed`, the request may have been applied before the answer was lost.
    NoAnswer(String),
    Failed(String),
}

fn classify(status: u16, raw: String) -> Write {
    if (200..300).contains(&status) {
        return Write::Reply(parse_reply(status, raw));
    }
    let code = error_code(&raw);
    match status {
        401 => Write::Unauthorized,
        // Not a quota error despite the name: "your previous write for this
        // user is still running", the 20-second per-user lock. Simkl's docs
        // spell the code both ways (rate-limits: `RATE_LIMIT`, the sync
        // guide's example body: `rate_limit`), and the status alone keeps it
        // apart from the per-second 429 below.
        400 if code.eq_ignore_ascii_case("rate_limit") => Write::Busy(LOCK_RETRY_DELAY),
        409 | 423 => Write::Busy(LOCK_RETRY_DELAY),
        429 if code == "user_limit_exceeded" || code == "app_limit_exceeded" => Write::Quota,
        429 => Write::Busy(RATE_RETRY_DELAY),
        412 => Write::ClientRejected,
        403 if code == "insufficient_scope" => Write::ReadOnly,
        500..=599 => Write::Busy(SERVER_RETRY_DELAY),
        _ if code.is_empty() => Write::Failed(format!("status {status}")),
        _ => Write::Failed(format!("status {status}, {code}")),
    }
}

/// `classify` for an answer whose body may have been lost after the headers
/// (a dropped connection, a timeout on a large library). A lost 2xx body is no
/// answer, never an empty one: an empty string reads as an empty library. Any
/// other status still means what it says (a 401 or 429 with no body).
fn classify_body(status: u16, body: Result<String, &'static str>) -> Write {
    match body {
        Ok(raw) => classify(status, raw),
        Err(why) if (200..300).contains(&status) => Write::NoAnswer(format!("network error, body ({why})")),
        Err(_) => classify(status, String::new()),
    }
}

/// One Simkl call: a POST with a JSON body, or a GET with query params (on top
/// of the identifying three). The path names the endpoint in log lines (never
/// a URL, never the params).
#[derive(Clone, Copy)]
enum Call<'a> {
    Post(&'static str, &'a Value),
    Get(&'static str, &'a [(&'static str, String)]),
}

impl Call<'_> {
    fn path(&self) -> &'static str {
        match self {
            Call::Post(path, _) | Call::Get(path, _) => path,
        }
    }
}

/// One request for `scope`. Every call here carries the user's bearer, so
/// each counts against the user's daily Simkl budget: while the scope's hold
/// stands (`quota_held`) it is never sent and answers `Write::Quota`, the
/// path a real daily refusal takes, and every response's budget headers are
/// noted (`note_budget`, which arms the hold).
async fn send_call(client_id: &str, scope: &str, access_token: &str, call: Call<'_>, timeout: Duration) -> Write {
    if quota_held(scope).is_some() {
        return Write::Quota;
    }
    // Every request that goes out is counted, a Busy retry and the call
    // after a 401 refresh included.
    if call.path() == ACTIVITIES_PATH {
        count_activities_call(scope);
    }
    // A test that scripts the answers never reaches Simkl.
    #[cfg(test)]
    if let Some(write) = tests::scripted_answer(scope, call) {
        return write;
    }
    let sent = match call {
        Call::Post(path, body) => {
            let rb = request(http(), reqwest::Method::POST, path, client_id)
                .bearer_auth(access_token)
                .timeout(timeout)
                .json(body);
            send_paced(rb).await
        }
        Call::Get(path, query) => {
            let rb = request(http(), reqwest::Method::GET, path, client_id)
                .query(query)
                .bearer_auth(access_token)
                .timeout(timeout);
            send_get_paced(rb).await
        }
    };
    match sent {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let headers = rate_headers(resp.headers());
            let body = resp.text().await.map_err(|e| category(&e));
            // Only a 429's code arms the hold: a success body (the full
            // library pull is megabytes) is never scanned for it.
            let code = match &body {
                Ok(raw) if status == 429 => error_code(raw),
                _ => String::new(),
            };
            note_budget(scope, status, &code, headers);
            classify_body(status, body)
        }
        Err(e) => Write::NoAnswer(format!("network error, {}", category(&e))),
    }
}

/// One POST to `path` (`HISTORY_PATH`, `RATINGS_PATH`, ...).
async fn post_history(
    client_id: &str,
    scope: &str,
    access_token: &str,
    path: &'static str,
    body: &Value,
    timeout: Duration,
) -> Write {
    send_call(client_id, scope, access_token, Call::Post(path, body), timeout).await
}

/// A call with the single retry a `Busy` answer earns. It re-sends the SAME
/// request after the wait, so it is never used for a list write whose body
/// rests on the snapshot (`simkl_plan_sync` steps through `guard_step`).
async fn call_retrying(client_id: &str, scope: &str, access_token: &str, call: Call<'_>) -> Write {
    let timeout = match call {
        Call::Post(..) => WRITE_TIMEOUT,
        Call::Get(..) => READ_TIMEOUT,
    };
    match send_call(client_id, scope, access_token, call, timeout).await {
        Write::Busy(delay) => {
            crate::devlog!(
                info, "scrobble",
                "Simkl {} busy (write lock, rate limit or server error); retrying once in {}s",
                call.path(), delay.as_secs(),
            );
            tokio::time::sleep(delay).await;
            match send_call(client_id, scope, access_token, call, timeout).await {
                Write::Busy(_) => Write::Failed("Simkl stayed busy after a retry".to_string()),
                other => other,
            }
        }
        other => other,
    }
}

/// A write after token handling: a 401 has been refreshed-and-retried already.
enum Authed {
    Reply(HistoryReply),
    /// The sign-in is gone (refresh rejected, or a refreshed token still 401s).
    /// The keyring entry has been cleared.
    SignedOut,
    Quota,
    ClientRejected,
    Failed(String),
}

/// A POST to `path` with token handling (see `call_authed`).
async fn write_authed(
    client_id: &str,
    scope:     &str,
    token:     &mut ScrobbleAuthToken,
    path:      &'static str,
    body:      &Value,
) -> Authed {
    call_authed(client_id, scope, token, Call::Post(path, body)).await
}

/// A call with token handling: a 401 refreshes the token and tries once more;
/// a second 401 clears the sign-in.
async fn call_authed(
    client_id: &str,
    scope:     &str,
    token:     &mut ScrobbleAuthToken,
    call:      Call<'_>,
) -> Authed {
    let path = call.path();
    let mut write = call_retrying(client_id, scope, &token.access_token, call).await;

    // Reactive refresh on a 401, then the call once more.
    if let Write::Unauthorized = write {
        if let Err(stopped) = refresh_after_401(scope, token, path).await {
            return stopped;
        }
        write = call_retrying(client_id, scope, &token.access_token, call).await;
        if let Write::Unauthorized = write {
            return signed_out_after_refresh(scope, path);
        }
    }
    finish_call(path, write)
}

/// The token refresh a 401 earns. `Ok` with `token` refreshed in place, else
/// the answer the call ends with.
async fn refresh_after_401(scope: &str, token: &mut ScrobbleAuthToken, path: &'static str) -> Result<(), Authed> {
    match scrobble_auth::refresh_access_token("simkl", scope, Some(&token.access_token)).await {
        Ok(refreshed) => {
            crate::devlog!(info, "scrobble", "Simkl 401: token refreshed, trying {path} once more");
            match scrobble_auth::read_token_for("simkl", scope) {
                Some(fresh) => *token = fresh,
                None => token.access_token = refreshed.access_token,
            }
            Ok(())
        }
        // Refresh token dead; refresh_token() already cleared the entry.
        Err(RefreshError::Rejected) => Err(Authed::SignedOut),
        Err(RefreshError::Transient(reason)) => {
            crate::devlog!(
                warn, "scrobble",
                "Simkl 401 + transient refresh failure ({reason}); token left intact",
            );
            Err(Authed::Failed("token refresh failed".to_string()))
        }
        Err(RefreshError::NoRefreshToken) => {
            scrobble_auth::clear_token_for("simkl", scope);
            Err(Authed::SignedOut)
        }
    }
}

/// A refreshed token that still 401s: the sign-in is cleared.
fn signed_out_after_refresh(scope: &str, path: &'static str) -> Authed {
    crate::devlog!(
        warn, "scrobble",
        "Simkl {path} 401 even after refresh; clearing token for scope={scope}",
    );
    scrobble_auth::clear_token_for("simkl", scope);
    Authed::SignedOut
}

/// What a guarded list write does with one attempt's answer. A guarded write
/// is never re-sent as it was: its body rests on the snapshot, so every
/// further attempt re-reads and re-checks first.
#[derive(Debug, PartialEq)]
enum Guard {
    /// The answer stands (`finish_call` maps it).
    Final,
    /// The write lock, the per-second limit or a server error: wait this
    /// long, then mark the snapshot stale (a concurrent write is the likely
    /// cause, and a server error may have applied this one), re-read,
    /// re-check, and send again.
    Recheck(Duration),
    /// A 401: refresh the token, then re-read, re-check and send again.
    Refresh,
    /// Busy a second time.
    GiveUp,
    /// A 401 after a refresh: the sign-in is gone.
    SignOut,
}

/// What a guarded write has already spent: the one Busy wait and the one
/// refresh an unguarded call gets (`call_retrying`, `call_authed`).
#[derive(Clone, Copy, Debug, Default)]
struct Tries {
    waited: bool,
    refreshed: bool,
}

fn guard_step(write: &Write, tries: &mut Tries) -> Guard {
    match write {
        Write::Busy(delay) if !tries.waited => {
            tries.waited = true;
            Guard::Recheck(*delay)
        }
        Write::Busy(_) => Guard::GiveUp,
        Write::Unauthorized if !tries.refreshed => {
            tries.refreshed = true;
            Guard::Refresh
        }
        Write::Unauthorized => Guard::SignOut,
        _ => Guard::Final,
    }
}

/// Whether a guarded add's last answer leaves it unknown if the add landed:
/// no status at all, or a give-up after a server error (on this try or on an
/// earlier one, `earlier_5xx`). A lock or a 429 means nothing was applied.
fn answer_unclear(write: &Write, step: &Guard, earlier_5xx: bool) -> bool {
    match (write, step) {
        (Write::NoAnswer(_), _) => true,
        (Write::Busy(delay), Guard::GiveUp) => earlier_5xx || *delay == SERVER_RETRY_DELAY,
        _ => false,
    }
}

/// A call's last answer, with token handling done.
fn finish_call(path: &'static str, write: Write) -> Authed {
    match write {
        Write::Reply(reply) => Authed::Reply(reply),
        Write::Unauthorized => Authed::SignedOut,
        // Logged once per hold, when it is armed (`note_budget`), never per
        // refused or held request.
        Write::Quota => Authed::Quota,
        Write::ClientRejected => {
            crate::devlog!(
                warn, "scrobble",
                "Simkl 412: the client_id was refused or is temporarily throttled",
            );
            Authed::ClientRejected
        }
        Write::ReadOnly => {
            crate::devlog!(
                warn, "scrobble",
                "Simkl 403 insufficient_scope: this token cannot write; reconnect Simkl",
            );
            Authed::Failed("read-only access, reconnect Simkl".to_string())
        }
        Write::Busy(_) => Authed::Failed("Simkl was busy".to_string()),
        Write::NoAnswer(reason) | Write::Failed(reason) => {
            crate::devlog!(warn, "scrobble", "Simkl {path} failed: {reason}");
            Authed::Failed(reason)
        }
    }
}

/// The stored token, refreshed first when under a day of access-token life is
/// left (at most once per `scrobble::proactive_refresh_allowed` cooldown).
/// `None` when there is no token, or when the refresh found the sign-in dead.
async fn live_token(scope: &str) -> Option<ScrobbleAuthToken> {
    let token = scrobble_auth::read_token_for("simkl", scope)?;
    let Some(exp) = token.expires_at else { return Some(token) };
    if exp.saturating_sub(now_secs()) >= PROACTIVE_REFRESH_WINDOW_SECS
        || !crate::scrobble::proactive_refresh_allowed(&format!("simkl:{scope}"))
    {
        return Some(token);
    }
    match scrobble_auth::refresh_access_token("simkl", scope, Some(&token.access_token)).await {
        Ok(_) => scrobble_auth::read_token_for("simkl", scope),
        Err(RefreshError::Rejected) => None,
        Err(RefreshError::Transient(reason)) => {
            crate::devlog!(
                info, "scrobble",
                "Simkl proactive refresh transient failure for scope={scope}: {reason}; using the current token",
            );
            Some(token)
        }
        Err(RefreshError::NoRefreshToken) => Some(token),
    }
}

// ---------------------------------------------------------------------------
// Completion push + shutdown flush (called from scrobble.rs `dispatch`)
// ---------------------------------------------------------------------------

/// Outcome of one completion push, for `scrobble_test_fire`'s message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SimklSyncResult {
    Fired,
    NotFound,
    NoToken,
    NoUsableId,
    NotConfigured,
    Failed,
}

/// Mark one finished session watched on Simkl: one POST per candidate target,
/// the second only when the first came back not_found.
pub async fn push_completion(scope: &str, sess: &ScrobbleSession) -> SimklSyncResult {
    let Some(client_id) = client_id() else { return SimklSyncResult::NotConfigured };
    if scrobble_auth::read_token_for("simkl", scope).is_none() {
        crate::devlog!(info, "scrobble", "Simkl /sync/history skipped: no token for scope={scope}");
        return SimklSyncResult::NoToken;
    }
    let candidates = targets(sess);
    if candidates.is_empty() {
        crate::devlog!(
            debug, "scrobble",
            "Simkl /sync/history skipped: no id Simkl can use: {} (type={})",
            sess.imdb_id, sess.media_type,
        );
        return SimklSyncResult::NoUsableId;
    }
    let Some(mut token) = live_token(scope).await else {
        crate::devlog!(info, "scrobble", "Simkl /sync/history skipped: sign-in for scope={scope} is gone");
        return SimklSyncResult::NoToken;
    };
    budget_account(scope, &account_key(&token));

    let watched_at = iso_utc(now_secs());
    let total = candidates.len();
    for (idx, target) in candidates.iter().enumerate() {
        if idx > 0 {
            crate::devlog!(
                info, "scrobble",
                "Simkl not_found on attempt {idx}, retrying with candidate {}/{total}",
                idx + 1,
            );
        }
        let body = history_body(&[history_entry(target, Some(&watched_at))]);
        match write_authed(client_id, scope, &mut token, HISTORY_PATH, &body).await {
            Authed::Reply(reply) if reply.parsed && reply.not_found.is_empty() => {
                mark_scope_stale(scope).await;
                crate::devlog!(
                    info, "scrobble",
                    "Simkl /sync/history OK (status={}, added movies={} episodes={}, statuses={}) for {} as {}",
                    reply.status, reply.added_movies, reply.added_episodes, reply.statuses,
                    sess.imdb_id, describe(target),
                );
                if reply.added_movies + reply.added_episodes == 0 && reply.statuses == 0 {
                    // Simkl answers a repeat of an already-watched episode with
                    // a no-op rather than an error.
                    crate::devlog!(
                        info, "scrobble",
                        "Simkl counted nothing new for {} (already in the user's Simkl history)",
                        sess.imdb_id,
                    );
                }
                return SimklSyncResult::Fired;
            }
            Authed::Reply(reply) => {
                // An unreadable body may still have filed something.
                if !reply.parsed {
                    mark_scope_stale(scope).await;
                }
                let preview: String = reply.raw.chars().take(400).collect();
                if reply.parsed {
                    crate::devlog!(
                        warn, "scrobble",
                        "Simkl /sync/history accepted but not_found (status={}, not_found={}) for {} as {}. body: {}",
                        reply.status, reply.not_found.len(), sess.imdb_id, describe(target), preview,
                    );
                } else {
                    // Never report a write nobody could confirm as fired.
                    crate::devlog!(
                        warn, "scrobble",
                        "Simkl /sync/history body unreadable (status={}) for {} as {}; treating as not_found. body: {}",
                        reply.status, sess.imdb_id, describe(target), preview,
                    );
                }
            }
            // A timeout or a server error after the retry may still have
            // filed the completion: the next list read asks activities.
            Authed::Failed(_) => {
                mark_scope_stale(scope).await;
                return SimklSyncResult::Failed;
            }
            Authed::SignedOut | Authed::Quota | Authed::ClientRejected => {
                return SimklSyncResult::Failed;
            }
        }
    }
    crate::devlog!(
        warn, "scrobble",
        "Simkl /sync/history exhausted all {total} candidate target(s) without a match",
    );
    SimklSyncResult::NotFound
}

/// The window-close flush: the best candidate only, one POST, fire-and-forget
/// inside `SHUTDOWN_TIMEOUT` (which also bounds any wait at the POST gate).
pub async fn flush_on_shutdown(scope: &str, sess: &ScrobbleSession, progress_pct: f64) {
    let Some(client_id) = client_id() else { return };
    let Some(target) = targets(sess).into_iter().next() else { return };
    let Some(token) = scrobble_auth::read_token_for("simkl", scope) else { return };
    crate::devlog!(
        info, "scrobble",
        "shutdown_blocking flushing Simkl /sync/history for {} ({:.0}%)",
        sess.imdb_id, progress_pct,
    );
    let body = history_body(&[history_entry(&target, Some(&iso_utc(now_secs())))]);
    let _ = tokio::time::timeout(
        SHUTDOWN_TIMEOUT,
        post_history(client_id, scope, &token.access_token, HISTORY_PATH, &body, SHUTDOWN_TIMEOUT),
    )
    .await;
}

// ---------------------------------------------------------------------------
// History backfill (`scrobble_history_simkl`)
// ---------------------------------------------------------------------------

/// One History row to backfill. The fields are the ones the AniList
/// history command takes, under the same camelCase keys the frontend already
/// sends for them (`parentId`, `mediaType`, `playedAt`, ...); the snake_case
/// spellings of a `HistoryEntry` are accepted too. Deserialize-only: this
/// never flows back to the frontend.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimklHistoryItem {
    pub id: String,
    #[serde(default, alias = "parent_id")]
    pub parent_id: Option<String>,
    #[serde(default, alias = "media_type")]
    pub media_type: String,
    #[serde(default)]
    pub season: Option<u32>,
    #[serde(default)]
    pub episode: Option<u32>,
    #[serde(default)]
    pub name: String,
    /// The original watch time (ISO 8601 UTC) to backdate the row to.
    #[serde(default, alias = "played_at")]
    pub played_at: String,
    #[serde(default, alias = "anilist_id")]
    pub anilist_id: Option<u64>,
    #[serde(default, alias = "anilist_episode")]
    pub anilist_episode: Option<u32>,
}

/// Per-item verdict. `not_found` and `skipped` are verdicts about the ITEM
/// (retrying changes nothing); `failed` is about the attempt and is worth
/// retrying.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SimklItemStatus {
    Added,
    NotFound,
    Failed,
    Skipped,
}

/// One result per input item, in input order (`results[i]` answers
/// `items[i]`). `id` and `played_at` echo the item: the pair the History page
/// keys a row by. Serialize-only, field names as written, no renames.
#[derive(Clone, Debug, Serialize)]
pub struct SimklHistoryResult {
    pub id: String,
    pub played_at: String,
    pub status: SimklItemStatus,
    pub message: String,
}

const MSG_ADDED: &str = "Added to Simkl history";
const MSG_NOT_FOUND: &str = "Simkl has no catalog match for this title.";
const MSG_NO_ID: &str = "This item has no id Simkl can use.";
const MSG_BAD_TIME: &str = "This item's watch time is not a UTC timestamp Simkl accepts.";
const MSG_SIGNED_OUT: &str = "Simkl sign-in expired. Reconnect it in Settings > Scrobbling.";
/// A row refused by the daily limit: the reset as a relative time when the
/// hold knows it (never a clock time).
fn quota_message(scope: &str) -> String {
    match quota_held(scope) {
        Some(until) => format!(
            "Simkl's daily limit is used up. Resets in {}.",
            reset_in_text(until.saturating_sub(wall_ms())),
        ),
        None => "Simkl's daily limit is used up. Try again after it resets.".to_string(),
    }
}
const MSG_CLIENT: &str =
    "Simkl refused Aura's requests (client id rejected or temporarily throttled). Try again later.";

/// Does this `not_found` echo name this entry? Echoes are verbatim copies of
/// what was sent, so the ids must agree, and a show echo that lists seasons
/// covers only the episode it lists. An episode-level echo without ids is
/// matched on its number, narrowed by `watched_at` when it carries one.
fn echo_matches(entry: &Value, echo: &Value) -> bool {
    match echo.get("ids") {
        Some(echo_ids) => {
            let Some(entry_ids) = entry.get("ids") else { return false };
            if !same_ids(entry_ids, echo_ids) {
                return false;
            }
            match (echo.get("seasons").and_then(Value::as_array), entry_episode(entry)) {
                (Some(seasons), Some((season, number, _))) => seasons.iter().any(|s| {
                    s.get("number").is_some_and(|n| same_scalar(n, &json!(season)))
                        && s.get("episodes").and_then(Value::as_array).map_or(true, |eps| {
                            eps.iter()
                                .any(|e| e.get("number").is_some_and(|n| same_scalar(n, &json!(number))))
                        })
                }),
                _ => true,
            }
        }
        None => match (echo.get("number"), entry_episode(entry)) {
            (Some(n), Some((_, number, watched_at))) => {
                same_scalar(n, &json!(number))
                    && echo
                        .get("watched_at")
                        .and_then(Value::as_str)
                        .map_or(true, |w| Some(w) == watched_at.as_deref())
            }
            _ => false,
        },
    }
}

/// (season, episode, watched_at) of an episode entry built by `history_entry`.
fn entry_episode(entry: &Value) -> Option<(u64, u64, Option<String>)> {
    let season = entry.get("seasons")?.get(0)?;
    let episode = season.get("episodes")?.get(0)?;
    Some((
        season.get("number")?.as_u64()?,
        episode.get("number")?.as_u64()?,
        episode.get("watched_at").and_then(Value::as_str).map(String::from),
    ))
}

/// Every id the entry sent is present, with the same value, in the echo.
/// Compared as text so `"46474"` and `46474` agree.
fn same_ids(entry_ids: &Value, echo_ids: &Value) -> bool {
    match (entry_ids.as_object(), echo_ids.as_object()) {
        (Some(sent), Some(echoed)) => {
            !sent.is_empty()
                && sent.iter().all(|(k, v)| echoed.get(k).is_some_and(|w| same_scalar(v, w)))
        }
        _ => false,
    }
}

fn same_scalar(a: &Value, b: &Value) -> bool {
    fn text(v: &Value) -> String {
        match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        }
    }
    text(a) == text(b)
}

/// Turn one batched reply into a verdict per entry.
fn attribute(entries: &[(&'static str, Value)], reply: &HistoryReply) -> Vec<(SimklItemStatus, String)> {
    if !reply.parsed {
        return vec![(SimklItemStatus::Failed, "Simkl's reply could not be read. Try again.".to_string()); entries.len()];
    }
    let mut missed = vec![false; entries.len()];
    let mut unmatched = Vec::new();
    for echo in &reply.not_found {
        let mut hit = false;
        for (k, (_, entry)) in entries.iter().enumerate() {
            if echo_matches(entry, echo) {
                missed[k] = true;
                hit = true;
            }
        }
        if !hit {
            unmatched.push(echo.to_string().chars().take(200).collect::<String>());
        }
    }
    if !unmatched.is_empty() {
        // An echo in a shape this matcher does not know. The rows it cannot
        // name stay "added" (re-sending an already-recorded row is a no-op on
        // Simkl anyway); the log carries the echo so the matcher can learn it.
        crate::devlog!(
            warn, "scrobble",
            "Simkl backfill: {} not_found echo(es) matched no row: {}",
            unmatched.len(), unmatched.join(" | "),
        );
    }
    missed
        .into_iter()
        .map(|miss| {
            if miss {
                (SimklItemStatus::NotFound, MSG_NOT_FOUND.to_string())
            } else {
                (SimklItemStatus::Added, MSG_ADDED.to_string())
            }
        })
        .collect()
}

/// Backfill History rows to Simkl, backdated to each row's watch time.
///
/// Simkl allows about one POST per second with a 20-second per-user write
/// lock, so a row-per-request bulk run is unsafe. Rows are sent in chunks of at
/// most `CHUNK_MAX`, one request at a time, at least `POST_SPACING` apart (the
/// POST gate), each with the single retry a busy answer earns. Pass 0 sends
/// every row's best target; pass 1 re-sends, with the second target, only the
/// rows pass 0 reported not_found. A signed-out, quota or 412 answer stops the
/// run and fails every row not yet answered with that reason.
///
/// `Err` only for the whole-batch conditions (not configured, not connected); otherwise one result per item.
pub async fn history_batch(
    scope: &str,
    items: Vec<SimklHistoryItem>,
) -> Result<Vec<SimklHistoryResult>, String> {
    let Some(client_id) = client_id() else {
        return Err(NOT_CONFIGURED.to_string());
    };
    if scrobble_auth::read_token_for("simkl", scope).is_none() {
        return Err("Simkl is not connected. Connect it in Settings > Scrobbling.".into());
    }

    // Plan every row up front: its candidate targets and its backdate.
    let mut verdicts: Vec<Option<(SimklItemStatus, String)>> = vec![None; items.len()];
    let mut plans: Vec<(Vec<SimklTarget>, Option<String>)> = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        let Ok(watched_at) = normalize_watched_at(&item.played_at) else {
            verdicts[i] = Some((SimklItemStatus::Skipped, MSG_BAD_TIME.to_string()));
            plans.push((Vec::new(), None));
            continue;
        };
        let sess = crate::scrobble::session_from_history(
            item.id.clone(), item.parent_id.clone(), item.media_type.clone(),
            item.season, item.episode, item.name.clone(), false, scope.to_string(),
            item.anilist_id, item.anilist_episode,
        );
        let candidates = targets(&sess);
        if candidates.is_empty() {
            verdicts[i] = Some((SimklItemStatus::Skipped, MSG_NO_ID.to_string()));
        }
        plans.push((candidates, watched_at));
    }
    crate::devlog!(
        info, "scrobble",
        "scrobble_history_simkl: scope={scope} items={} sendable={}",
        items.len(), verdicts.iter().filter(|v| v.is_none()).count(),
    );

    if verdicts.iter().any(Option::is_none) {
        let Some(mut token) = live_token(scope).await else {
            return Err(MSG_SIGNED_OUT.to_string());
        };
        budget_account(scope, &account_key(&token));
        let mut stop: Option<String> = None;
        for pass in 0..2 {
            let work: Vec<usize> = (0..items.len())
                .filter(|&i| {
                    let due = match (pass, &verdicts[i]) {
                        (0, None) => true,
                        (1, Some((SimklItemStatus::NotFound, _))) => true,
                        _ => false,
                    };
                    due && plans[i].0.len() > pass
                })
                .collect();
            let chunk_count = work.len().div_ceil(CHUNK_MAX);
            for (n, chunk) in work.chunks(CHUNK_MAX).enumerate() {
                if let Some(reason) = &stop {
                    for &i in chunk {
                        verdicts[i] = Some((SimklItemStatus::Failed, reason.clone()));
                    }
                    continue;
                }
                let entries: Vec<(&'static str, Value)> = chunk
                    .iter()
                    .map(|&i| history_entry(&plans[i].0[pass], plans[i].1.as_deref()))
                    .collect();
                let body = history_body(&entries);
                match write_authed(client_id, scope, &mut token, HISTORY_PATH, &body).await {
                    Authed::Reply(reply) => {
                        mark_scope_stale(scope).await;
                        let answers = attribute(&entries, &reply);
                        let missed = answers.iter().filter(|a| a.0 == SimklItemStatus::NotFound).count();
                        crate::devlog!(
                            info, "scrobble",
                            "Simkl backfill pass {pass} chunk {}/{chunk_count}: {} row(s), status={}, \
                             added movies={} episodes={}, not_found rows={missed}",
                            n + 1, chunk.len(), reply.status, reply.added_movies, reply.added_episodes,
                        );
                        for (&i, answer) in chunk.iter().zip(answers) {
                            verdicts[i] = Some(answer);
                        }
                    }
                    stopped @ (Authed::SignedOut | Authed::Quota | Authed::ClientRejected) => {
                        // Every later request would get the same answer, so
                        // none is sent: this chunk and everything after fail
                        // with the reason.
                        let reason = match stopped {
                            Authed::SignedOut => MSG_SIGNED_OUT.to_string(),
                            Authed::Quota => quota_message(scope),
                            _ => MSG_CLIENT.to_string(),
                        };
                        for &i in chunk {
                            verdicts[i] = Some((SimklItemStatus::Failed, reason.clone()));
                        }
                        stop = Some(reason);
                    }
                    Authed::Failed(reason) => {
                        // It may have landed (a client-side timeout, a server
                        // error after the retry): the next list read asks
                        // activities.
                        mark_scope_stale(scope).await;
                        let message = format!("Simkl request failed ({reason}). Try again.");
                        for &i in chunk {
                            verdicts[i] = Some((SimklItemStatus::Failed, message.clone()));
                        }
                    }
                }
            }
        }
    }

    Ok(items
        .into_iter()
        .zip(verdicts)
        .map(|(item, verdict)| {
            let (status, message) = verdict.unwrap_or((
                SimklItemStatus::Failed,
                "Not sent. Try again.".to_string(),
            ));
            SimklHistoryResult { id: item.id, played_at: item.played_at, status, message }
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Lists and ratings (`simkl_list`)
//
// The user's Simkl library is held in a per-scope SNAPSHOT (at most
// `SNAPSHOT_SCOPES`, oldest evicted), tagged with the Simkl account it was
// read for (`account_key`), so a reconnect to another account never reuses
// the old rows. It follows Simkl's documented sync loop: ONE full
// `/sync/all-items` pull per account, then on each read (at most every
// `ACTIVITIES_MIN_GAP`) `/sync/activities`, and only for the buckets that
// moved a `date_from` delta: the watchlist rows, the ratings delta, or a
// simkl-ids-only diff for removals (Simkl suspends a client_id that pulls the
// whole library repeatedly). Aura's own writes patch the snapshot from their
// replies instead of forcing a refetch; the next activities check brings the
// delta in anyway.
//
// Rules: add-to-list MOVES an item between statuses, so the Queue sync adds
// only items absent from every Simkl list (never demotes). A library row is
// matched on ANY id it shares with the title. When nothing matches, that
// alone does not prove absence (a row need not carry the key Aura holds: an
// anime row often has no imdb), so unless the title carries a Simkl id it is
// first resolved to one with `/search/id` (paced, budgeted, cached) and
// matched on that, and the add then names exactly that Simkl id. A title that
// cannot be resolved is not sent. A removal is `/sync/history/remove` with
// the row's own Simkl id, which deletes the whole library entry, so it is
// sent only while that one row is still `plantowatch`. The Queue sync's
// removal names the Simkl id its add created (each planSync row reports it),
// and is honoured only for the Simkl account the caller's records were made
// under (each reply reports `account_key`).
// ---------------------------------------------------------------------------

/// The id keys a list item is matched on, best first; any other key the title
/// carries is tried after these. TMDB is handled apart (`match_groups`): a
/// TMDB id is not unique across movies and shows.
const LIST_MATCH_KEYS: &[&str] = &["simkl", "anidb", "mal", "anilist", "kitsu", "imdb", "tvdb"];
/// Id keys accepted from the frontend for a write.
const LIST_WRITE_KEYS: &[&str] = &["simkl", "imdb", "tmdb", "tvdb", "anilist", "mal", "kitsu", "anidb"];

/// One item of the user's Simkl library.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SimklItem {
    /// "movie", "show" or "anime".
    pub kind: &'static str,
    /// A film for TMDB purposes: a movie, or an anime whose `anime_type` is
    /// movie (TMDB files those under its movie ids).
    pub is_film: bool,
    /// An anime row that is not the series itself (`SIDE_ANIME_TYPES`). Simkl
    /// files such a row under the parent's TMDB id, so it never speaks for the
    /// series while a cour of it is listed (`pick_latest_cour`).
    pub is_side: bool,
    pub status: String,
    pub user_rating: Option<u8>,
    /// `watched_episodes_count` / `total_episodes_count` of a default
    /// `/sync/all-items` series row (None for a film, an ids_only row, a row
    /// Aura created, or when Simkl left them out). Shown by the Detail hero's
    /// Simkl row; a removal keeps a row with watched episodes (`remove_target`).
    pub watched: Option<u32>,
    pub total: Option<u32>,
    /// Ids normalised to strings (`"16498"` and `16498` compare equal).
    pub ids: BTreeMap<String, String>,
    /// Simkl's URL slug (`ids.slug`), kept apart from `ids` (it is not an id
    /// a row is matched on), for the item's simkl.com link (`simkl_page_url`).
    pub slug: Option<String>,
}

/// Simkl `anime_type` values of an entry beside a series (its cours are `tv`
/// or `ona`).
const SIDE_ANIME_TYPES: &[&str] = &["ova", "special", "movie", "music video", "music", "pv", "cm"];

impl SimklItem {
    fn simkl(&self) -> Option<&str> {
        self.ids.get("simkl").map(String::as_str)
    }
}

/// An id value as text: strings trimmed, numbers printed. Anything else is not
/// an id.
fn id_text(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.trim().to_string()).filter(|s| !s.is_empty()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn normalize_ids(ids: &Map<String, Value>) -> BTreeMap<String, String> {
    ids.iter()
        .filter(|(k, _)| k.as_str() != "slug")
        .filter_map(|(k, v)| id_text(v).map(|t| (k.to_ascii_lowercase(), t)))
        .collect()
}

/// Parse `/sync/all-items` (any `extended`) or the `/sync/ratings` delta,
/// which has the same shape. `None` when the body is not the documented shape.
fn parse_all_items(raw: &str) -> Option<Vec<SimklItem>> {
    #[derive(Deserialize)]
    struct Stub {
        #[serde(default)]
        ids: Option<Map<String, Value>>,
    }
    #[derive(Deserialize)]
    struct Row {
        #[serde(default)]
        status: Option<String>,
        #[serde(default)]
        user_rating: Option<Value>,
        #[serde(default)]
        anime_type: Option<String>,
        #[serde(default)]
        watched_episodes_count: Option<Value>,
        #[serde(default)]
        total_episodes_count: Option<Value>,
        #[serde(default)]
        show: Option<Stub>,
        #[serde(default)]
        movie: Option<Stub>,
    }
    #[derive(Deserialize)]
    struct AllItems {
        #[serde(default)]
        shows: Option<Vec<Row>>,
        #[serde(default)]
        anime: Option<Vec<Row>>,
        #[serde(default)]
        movies: Option<Vec<Row>>,
    }
    // An empty library is `{}` (and tolerated as `null` / `[]`).
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "null" || trimmed == "[]" {
        return Some(Vec::new());
    }
    let all: AllItems = serde_json::from_str(trimmed).ok()?;
    let mut out = Vec::new();
    for (kind, rows) in [("show", all.shows), ("anime", all.anime), ("movie", all.movies)] {
        for row in rows.unwrap_or_default() {
            let Some(ids) = row.show.or(row.movie).and_then(|s| s.ids) else { continue };
            let slug = slug_of(&ids);
            let ids = normalize_ids(&ids);
            if ids.is_empty() {
                continue;
            }
            let user_rating = row
                .user_rating
                .as_ref()
                .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f.round() as u64)))
                .filter(|r| (1..=10).contains(r))
                .map(|r| r as u8);
            let is_film = kind == "movie" || row.anime_type.as_deref().is_some_and(|t| t.eq_ignore_ascii_case("movie"));
            let is_side = kind == "anime"
                && row.anime_type.as_deref().is_some_and(|t| SIDE_ANIME_TYPES.iter().any(|s| t.eq_ignore_ascii_case(s)));
            let count = |v: &Option<Value>| {
                v.as_ref().and_then(Value::as_u64).filter(|n| *n <= 100_000).map(|n| n as u32)
            };
            let (watched, total) = if is_film {
                (None, None)
            } else {
                (count(&row.watched_episodes_count), count(&row.total_episodes_count).filter(|n| *n > 0))
            };
            out.push(SimklItem {
                kind,
                is_film,
                is_side,
                status: row.status.unwrap_or_default(),
                user_rating,
                watched,
                total,
                ids,
                slug,
            });
        }
    }
    Some(out)
}

/// The TMDB namespace a title's kind names: `Some(true)` the movie ids,
/// `Some(false)` the TV ids. The frontend sends "movie" for every film (an
/// anime film included) and "anime" only for a series, so an anime title is a
/// TV id. `None` (no kind, or one Aura does not know) names neither.
fn tmdb_film(kind: Option<&str>) -> Option<bool> {
    match kind {
        Some("movie") => Some(true),
        Some("show") | Some("anime") => Some(false),
        _ => None,
    }
}

/// Every library row sharing an id with `query`, one group per id key in
/// `LIST_MATCH_KEYS` order (then the title's other keys, then TMDB). A TMDB id
/// only counts within the title's TMDB namespace (`tmdb_film`): a movie title
/// matches only film rows, a show or an anime only series rows. With no known
/// kind the namespace is unknown: `any_namespace` (a status read, whose
/// callers require a unique group) then takes every row, and otherwise (a
/// destructive write) the TMDB id is not matched at all. Empty groups are left
/// out.
fn match_groups(items: &[SimklItem], query: &Map<String, Value>, kind: Option<&str>, any_namespace: bool) -> Vec<Vec<usize>> {
    let q = normalize_ids(query);
    let mut keys: Vec<&str> = LIST_MATCH_KEYS.iter().copied().filter(|k| q.contains_key(*k)).collect();
    keys.extend(q.keys().map(String::as_str).filter(|k| *k != "tmdb" && !LIST_MATCH_KEYS.contains(k)));
    let mut groups: Vec<Vec<usize>> = keys
        .into_iter()
        .map(|key| {
            let v = &q[key];
            items.iter().enumerate().filter(|(_, i)| i.ids.get(key) == Some(v)).map(|(n, _)| n).collect::<Vec<_>>()
        })
        .filter(|g| !g.is_empty())
        .collect();
    let film = tmdb_film(kind);
    if let Some(tmdb) = q.get("tmdb").filter(|_| film.is_some() || any_namespace) {
        let g: Vec<usize> = items
            .iter()
            .enumerate()
            .filter(|(_, i)| i.ids.get("tmdb") == Some(tmdb) && film.map_or(true, |f| i.is_film == f))
            .map(|(n, _)| n)
            .collect();
        if !g.is_empty() {
            groups.push(g);
        }
    }
    groups
}

/// The library item a title names, for a status read: the first key whose
/// match is a single row (a key shared by several rows, such as one TVDB id on
/// every cour of an anime, says nothing about which one).
fn find_list_item<'a>(items: &'a [SimklItem], query: &Map<String, Value>, kind: Option<&str>) -> Option<&'a SimklItem> {
    match_groups(items, query, kind, true).into_iter().find(|g| g.len() == 1).map(|g| &items[g[0]])
}

/// Simkl's list statuses, most current first, for `pick_latest_cour`.
const COUR_STATUS_RANK: &[&str] = &["watching", "hold", "plantowatch", "completed", "dropped"];

/// The cour an anime status read with no season means when one id names
/// several rows (Simkl keeps a row per cour and the rows carry no date or
/// season): the most current status (`COUR_STATUS_RANK`), then the newest cour
/// by an id EVERY row of that status carries: the greatest AniList id, else
/// the greatest MAL id, else the greatest Simkl id. A missing id is unknown,
/// never the lowest: a newer cour Simkl has no AniList mapping for yet (MAL
/// only) must not lose to season 1 for lacking one. One id for all of them,
/// never one per pair: pairs compared by different ids can beat each other in
/// a circle, and the answer would follow the row order. An OVA, special, film
/// or music video row (`is_side`) counts only when no cour of the series is
/// among the rows. A status read only: a destructive write keeps
/// `unique_list_item`.
fn pick_latest_cour<'a>(items: &'a [SimklItem], rows: &[usize]) -> Option<&'a SimklItem> {
    let num = |i: &SimklItem, k: &str| i.ids.get(k).and_then(|v| v.parse::<u64>().ok());
    let rank = |i: &SimklItem| COUR_STATUS_RANK.iter().position(|s| *s == i.status).map_or(0, |p| COUR_STATUS_RANK.len() - p);
    let only_side = rows.iter().filter_map(|&n| items.get(n)).all(|i| i.is_side);
    let mut cours: Vec<&SimklItem> =
        rows.iter().filter_map(|&n| items.get(n)).filter(|i| only_side || !i.is_side).collect();
    let top = cours.iter().map(|i| rank(i)).max()?;
    cours.retain(|i| rank(i) == top);
    // The shared ids first. The others only settle a tie those leave (Simkl's
    // own id is on every row, so there is none in practice).
    let (mut keys, rest): (Vec<&str>, Vec<&str>) =
        ["anilist", "mal", "simkl"].into_iter().partition(|k| cours.iter().all(|i| num(i, k).is_some()));
    keys.extend(rest);
    cours.into_iter().max_by_key(|i| keys.iter().map(|k| num(i, k)).collect::<Vec<_>>())
}

/// The ONE row every shared id agrees on, for a destructive write. `None` when
/// nothing matches or two ids point at different rows. A TMDB id counts only
/// inside the title's known namespace.
fn unique_list_index(items: &[SimklItem], query: &Map<String, Value>, kind: Option<&str>) -> Option<usize> {
    let mut rows: Vec<usize> = match_groups(items, query, kind, false).into_iter().flatten().collect();
    rows.sort_unstable();
    rows.dedup();
    match rows.as_slice() {
        [one] => Some(*one),
        _ => None,
    }
}

fn unique_list_item<'a>(items: &'a [SimklItem], query: &Map<String, Value>, kind: Option<&str>) -> Option<&'a SimklItem> {
    unique_list_index(items, query, kind).map(|n| &items[n])
}

/// Whether `ids` carry one a title's DEFAULT library row does (an anime row has
/// its anime-database ids but often no IMDb id, and no default row a Kitsu
/// id). When none does, only the `ids_only` ids can show the title is listed,
/// so a miss on rows without them says nothing.
fn default_row_names(kind: &str, ids: &Map<String, Value>) -> bool {
    let has = |keys: &[&str]| keys.iter().any(|k| ids.get(*k).and_then(id_text).is_some());
    has(&["simkl", "mal", "anidb", "anilist"]) || (kind != "anime" && has(&["imdb", "tmdb", "tvdb"]))
}

/// Any row the title might be, for the never-demote check: a unique match
/// when there is one, else the first row any id names.
fn any_list_item<'a>(items: &'a [SimklItem], query: &Map<String, Value>, kind: Option<&str>) -> Option<&'a SimklItem> {
    find_list_item(items, query, kind)
        .or_else(|| match_groups(items, query, kind, true).first().map(|g| &items[g[0]]))
}

/// A Simkl id for a request body: the integer the docs show, or the text
/// when it is not one.
fn simkl_json(simkl: &str) -> Value {
    simkl.parse::<u64>().map_or_else(|_| json!(simkl), |n| json!(n))
}

fn find_by_simkl<'a>(items: &'a [SimklItem], simkl: &str) -> Option<&'a SimklItem> {
    items.iter().find(|i| i.simkl() == Some(simkl))
}

/// The ids a write sends: the known keys with a scalar value only.
fn write_ids(ids: &Map<String, Value>) -> Map<String, Value> {
    ids.iter()
        .filter(|(k, _)| LIST_WRITE_KEYS.contains(&k.as_str()))
        .filter(|(_, v)| id_text(v).is_some())
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

// ── simkl.com links (pure, tested) ──
//
// Simkl's API rules ("Link back to Simkl", api.simkl.org/api-rules) give the
// page of an item as `https://simkl.com/{movies|tv|anime}/{simkl_id}/{slug}`;
// the slug is optional (a bare id 301s to the slugged URL) and a missing one
// leaves the trailing `/`. A title Aura has no Simkl id for is linked through
// `GET https://api.simkl.com/redirect?to=simkl&<external id>` (api.simkl.org
// /api-reference/redirect): a passive 301 to the item's page, no token, built
// for "links people click". Only ever a link the user clicks: never fetched
// from Aura (Simkl blocks clients that resolve ids in bulk through it).

const SIMKL_SITE: &str = "https://simkl.com";
const REDIRECT_PATH: &str = "/redirect";

/// A slug safe to put in a URL path: Simkl's are lowercase ASCII words joined
/// by hyphens. Anything else is dropped (the bare-id URL still works).
fn clean_slug(raw: &str) -> Option<String> {
    let t = raw.trim();
    (!t.is_empty() && t.len() <= 200 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
        .then(|| t.to_ascii_lowercase())
}

/// The slug of an `ids` block, if it carries a usable one.
fn slug_of(ids: &Map<String, Value>) -> Option<String> {
    ids.get("slug").and_then(Value::as_str).and_then(clean_slug)
}

/// The simkl.com page of an item: its kind ("movie", "show", "anime"), its
/// Simkl id (digits only, else None) and its slug when known.
fn simkl_page_url(kind: &str, simkl: &str, slug: Option<&str>) -> Option<String> {
    let id = simkl.trim();
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let section = match kind {
        "movie" => "movies",
        "anime" => "anime",
        _ => "tv",
    };
    let slug = slug.and_then(clean_slug).unwrap_or_default();
    Some(format!("{SIMKL_SITE}/{section}/{id}/{slug}"))
}

/// The `/redirect` link for a title Aura has no Simkl id for: the ONE id a
/// lookup would send (`resolve_query`: anime ids first for an anime), plus the
/// app's required URL parameters. None when the title has no id Simkl takes.
fn simkl_redirect_url(client_id: &str, ids: &Map<String, Value>, kind: &str) -> Option<String> {
    if client_id.is_empty() {
        return None;
    }
    let query = resolve_query(ids, kind)?;
    let mut params: Vec<(&str, String)> = vec![("to", "simkl".to_string())];
    params.extend(query.iter().map(|(k, v)| (*k, v.clone())));
    params.push(("client_id", client_id.to_string()));
    params.push(("app-name", APP_NAME.to_string()));
    params.push(("app-version", APP_VERSION.to_string()));
    let q: Vec<String> = params.iter().map(|(k, v)| format!("{k}={}", pct(v))).collect();
    Some(format!("{API_BASE}{REDIRECT_PATH}?{}", q.join("&")))
}

/// The link for a title on no Simkl list: its page when an earlier lookup
/// (`resolve_cache`, no request) named exactly one Simkl id for it, else the
/// `/redirect` link. `cached` is the lookup cache read, injected for tests.
fn unlisted_url(
    client_id: &str,
    ids: &Map<String, Value>,
    kind: &str,
    cached: impl FnOnce(&str) -> Option<Vec<Resolved>>,
) -> Option<String> {
    if let Some(simkl) = ids.get("simkl").and_then(id_text) {
        if let Some(url) = simkl_page_url(kind, &simkl, ids.get("slug").and_then(Value::as_str)) {
            return Some(url);
        }
    }
    if let Some(found) = resolve_query(ids, kind).and_then(|q| cached(&resolve_cache_key(&q))) {
        let mut distinct: Vec<&Resolved> = Vec::new();
        for r in &found {
            if !distinct.iter().any(|d| d.simkl == r.simkl) {
                distinct.push(r);
            }
        }
        if let [one] = distinct.as_slice() {
            if let Some(url) = simkl_page_url(one.kind, &one.simkl, None) {
                return Some(url);
            }
        }
    }
    simkl_redirect_url(client_id, ids, kind)
}

// ── Snapshot maintenance (pure, tested) ──

/// Merge delta rows (watchlist or ratings delta, each a full entry) into the
/// library: a row with a known Simkl id replaces the old one, keeping any id
/// only the old row had (the ids_only enrichment); anything else is added.
fn merge_rows(items: &mut Vec<SimklItem>, rows: Vec<SimklItem>) {
    for row in rows {
        let at = row.simkl().and_then(|s| items.iter().position(|i| i.simkl() == Some(s)));
        match at {
            Some(n) => {
                let mut ids = std::mem::take(&mut items[n].ids);
                ids.extend(row.ids);
                let slug = row.slug.or_else(|| items[n].slug.take());
                items[n] = SimklItem { ids, slug, ..row };
            }
            None => items.push(row),
        }
    }
}

/// Fold an `extended=ids_only` pull into the rows: every id Simkl knows for a
/// title joins the row with the same Simkl id. Status and rating are untouched
/// (ids_only rows carry neither).
fn enrich_ids(items: &mut [SimklItem], id_rows: &[SimklItem]) {
    let by_simkl: HashMap<&str, &SimklItem> = id_rows.iter().filter_map(|r| r.simkl().map(|s| (s, r))).collect();
    for item in items.iter_mut() {
        let Some(extra) = item.simkl().and_then(|s| by_simkl.get(s)).copied() else { continue };
        for (k, v) in extra.ids.iter() {
            item.ids.entry(k.clone()).or_insert_with(|| v.clone());
        }
        if item.slug.is_none() {
            item.slug = extra.slug.clone();
        }
    }
}

/// Set every row's rating from the FULL `/sync/ratings` list: a row the list
/// does not name has no rating any more (removed outside Aura; a `date_from`
/// delta lists only rated titles, so it can never say so). Status and the
/// episode counts are untouched. A rated title the library lacks is added, as
/// the delta merge did. Rows without a Simkl id cannot be matched: kept as
/// they are, and a rated row without one is skipped (it would pile up).
fn apply_ratings(items: &mut Vec<SimklItem>, rated: Vec<SimklItem>) {
    let by_simkl: HashMap<&str, Option<u8>> =
        rated.iter().filter_map(|r| r.simkl().map(|s| (s, r.user_rating))).collect();
    let mut present: HashSet<String> = HashSet::new();
    for item in items.iter_mut() {
        let Some(simkl) = item.simkl() else { continue };
        let rating = by_simkl.get(simkl).copied().flatten();
        present.insert(simkl.to_string());
        item.user_rating = rating;
    }
    let mut seen: HashSet<String> = HashSet::new();
    items.extend(rated.into_iter().filter(|r| {
        r.simkl().is_some_and(|s| !present.contains(s) && seen.insert(s.to_string()))
    }));
}

/// Drop rows a removals diff no longer lists. Rows without a Simkl id stay.
fn retain_listed(items: &mut Vec<SimklItem>, listed: &HashSet<String>) {
    items.retain(|i| i.simkl().map_or(true, |s| listed.contains(s)));
}

/// Which parts of the library moved between two `/sync/activities` replies.
#[derive(Debug, Default, PartialEq)]
struct Moved {
    lists: bool,
    rated: bool,
    removed: bool,
}

fn moved_buckets(old: &Value, new: &Value) -> Moved {
    const DOMAINS: &[&str] = &["tv_shows", "anime", "movies"];
    const LISTS: &[&str] = &["plantowatch", "watching", "completed", "hold", "dropped"];
    let ts = |v: &Value, d: &str, k: &str| v.get(d).and_then(|b| b.get(k)).and_then(id_text);
    let differs = |k: &str| DOMAINS.iter().any(|d| ts(old, *d, k) != ts(new, *d, k));
    // An activities reply without the domain blocks is not the documented
    // shape: pull the watchlist delta rather than miss a change.
    let known = DOMAINS.iter().any(|d| new.get(*d).is_some_and(Value::is_object));
    Moved {
        lists: !known || LISTS.iter().any(|k| differs(*k)),
        rated: differs("rated_at"),
        removed: differs("removed_from_list"),
    }
}

// ── The snapshot store ──

struct ListSnapshot {
    scope: String,
    /// The Simkl account the rows were read for (`account_key`).
    account: String,
    /// The `/sync/activities` reply the rows are current to.
    activities: Value,
    items: Arc<Vec<SimklItem>>,
    checked: Instant,
    /// `checked` on the wall clock (ms since the epoch), for the status
    /// reply's `checkedAtMs` (the "read N min ago" line).
    checked_wall_ms: u64,
    /// Ask activities on the next read, inside the gap too (a write whose
    /// reply could not be read, a rating of a title not in the library).
    stale: bool,
    /// Set while the rows miss the ids only `extended=ids_only` carries (that
    /// read failed, or the daily limit refused it): a later check asks for
    /// them again.
    ids_short: Option<IdsShort>,
}

/// An `ids_only` read that failed (or that the daily limit refused), for a
/// snapshot kept without its ids.
#[derive(Clone, Copy, Debug)]
struct IdsShort {
    /// Failures in a row.
    fails: u32,
    tried: Instant,
}

impl IdsShort {
    /// One more failure, now.
    fn after(prev: Option<IdsShort>) -> Self {
        IdsShort { fails: prev.map_or(0, |p| p.fails).saturating_add(1), tried: Instant::now() }
    }

    fn due(&self) -> bool {
        self.tried.elapsed() >= ids_retry_gap(self.fails)
    }
}

/// How long a check waits after `fails` failed `ids_only` reads in a row: the
/// first retry goes with the next check, then 10, 20 and 30 min (it is a
/// whole-library read, so one that can never succeed must not cost a call,
/// and its timeout, on every check).
fn ids_retry_gap(fails: u32) -> Duration {
    match fails {
        0 | 1 => Duration::ZERO,
        n => Duration::from_secs(10 * 60) * (n - 1).min(3),
    }
}

fn snapshots() -> &'static tokio::sync::Mutex<Vec<ListSnapshot>> {
    static SNAPSHOTS: OnceLock<tokio::sync::Mutex<Vec<ListSnapshot>>> = OnceLock::new();
    SNAPSHOTS.get_or_init(|| tokio::sync::Mutex::new(Vec::new()))
}

/// Serialises Simkl list writes that decide on the snapshot (the Detail
/// "Add to Simkl" and planSync's write chunks), like AniList's
/// `list_write_lock`. A writer holds it from its snapshot re-check through
/// the send and the snapshot patch (or `mark_stale`) after the reply, so the
/// other writer's re-check always sees the row: add-to-list MOVES between
/// statuses, and two "absent" checks racing would let planSync's
/// `to: plantowatch` move an entry the user just added elsewhere. planSync
/// lets go across its Busy / server-retry waits and a token refresh. One lock
/// for every scope (bounded; only one Simkl account is active at a time).
fn list_write_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Who a token belongs to, as far as the snapshot is concerned: a short hash
/// of the grant's refresh token (Simkl's refresh is non-rotating, so it stays
/// put across refreshes), else of the access token. A new sign-in is a new
/// grant, so another account never matches.
fn account_key(token: &ScrobbleAuthToken) -> String {
    let basis = token.refresh_token.as_deref().filter(|r| !r.is_empty()).unwrap_or(&token.access_token);
    Sha256::digest(basis.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// Forget a scope's library and daily budget (disconnect, sign-out).
async fn drop_snapshot(scope: &str) {
    snapshots().lock().await.retain(|s| s.scope != scope);
    season_counts_cache().lock().await.retain(|c| c.scope != scope);
    forget_activities_attempt(scope);
    clear_budget(scope);
}

/// Apply a write's own outcome to the cached rows.
async fn patch_snapshot(scope: &str, account: &str, f: impl FnOnce(&mut Vec<SimklItem>)) {
    let mut g = snapshots().lock().await;
    if let Some(s) = g.iter_mut().find(|s| s.scope == scope && s.account == account) {
        f(Arc::make_mut(&mut s.items));
    }
}

/// Ask activities on the scope's next read, whatever account it holds: a
/// history write (a completion, a backfill) can move a title off
/// plantowatch, which the snapshot does not know.
pub(crate) async fn mark_scope_stale(scope: &str) {
    for s in snapshots().lock().await.iter_mut().filter(|s| s.scope == scope) {
        s.stale = true;
    }
}

async fn mark_stale(scope: &str, account: &str) {
    let mut g = snapshots().lock().await;
    if let Some(s) = g.iter_mut().find(|s| s.scope == scope && s.account == account) {
        s.stale = true;
    }
}

enum ListFail {
    SignedOut,
    Quota,
    Failed,
}

impl ListFail {
    fn code(&self) -> String {
        match self {
            ListFail::SignedOut => "signed_out",
            ListFail::Quota => "quota",
            ListFail::Failed => "failed",
        }
        .to_string()
    }
}

/// A GET with token handling; the raw body of a 2xx.
async fn get_raw(
    client_id: &str,
    scope: &str,
    token: &mut ScrobbleAuthToken,
    path: &'static str,
    query: &[(&'static str, String)],
) -> Result<String, ListFail> {
    // Never touches the snapshot store: `list_snapshot` holds its lock.
    match call_authed(client_id, scope, token, Call::Get(path, query)).await {
        Authed::Reply(reply) => Ok(reply.raw),
        Authed::SignedOut => Err(ListFail::SignedOut),
        Authed::Quota => Err(ListFail::Quota),
        Authed::ClientRejected | Authed::Failed(_) => Err(ListFail::Failed),
    }
}

/// A library read that must parse.
async fn get_rows(
    client_id: &str,
    scope: &str,
    token: &mut ScrobbleAuthToken,
    path: &'static str,
    query: &[(&'static str, String)],
) -> Result<Vec<SimklItem>, ListFail> {
    let raw = get_raw(client_id, scope, token, path, query).await?;
    parse_all_items(&raw).ok_or_else(|| {
        crate::devlog!(warn, "scrobble", "Simkl {path}: unreadable body ({} bytes)", raw.len());
        ListFail::Failed
    })
}

/// The `extended=ids_only` rows for `query` (plus `date_from` on a delta).
/// Best effort: the ids only widen matching, so a plain failure is logged and
/// answers None. Quota and sign-out are passed on: `fold_ids_only` keeps the
/// rows through the first, never the second.
async fn ids_only_rows(
    client_id: &str,
    scope: &str,
    token: &mut ScrobbleAuthToken,
    date_from: Option<&str>,
) -> Result<Option<Vec<SimklItem>>, ListFail> {
    let mut query = vec![("extended", "ids_only".to_string())];
    if let Some(from) = date_from {
        query.push(("date_from", from.to_string()));
    }
    match get_rows(client_id, scope, token, ALL_ITEMS_PATH, &query).await {
        Ok(rows) => Ok(Some(rows)),
        Err(ListFail::Failed) => {
            crate::devlog!(info, "scrobble", "Simkl {ALL_ITEMS_PATH} ids_only read failed; matching on the default ids");
            Ok(None)
        }
        Err(other) => Err(other),
    }
}

/// Fold the `ids_only` answer into rows read just before it: the rows' new
/// `ListSnapshot::ids_short` mark (None: the ids are in). The daily limit
/// running out between the two reads is the same as a plain failure here: the
/// rows are whole without the ids, and thrown away they would leave the user
/// with nothing until the reset. The hold it armed keeps the retry from being
/// sent before then (`refresh_snapshot`).
fn fold_ids_only(
    items: &mut [SimklItem],
    answer: Result<Option<Vec<SimklItem>>, ListFail>,
) -> Result<Option<IdsShort>, ListFail> {
    match answer {
        Ok(Some(id_rows)) => {
            enrich_ids(items, &id_rows);
            Ok(None)
        }
        Ok(None) | Err(ListFail::Quota) => Ok(Some(IdsShort::after(None))),
        Err(other) => Err(other),
    }
}

/// The one-time full pull for an account: the default rows (status, rating),
/// then every external id merged in (or noted as missing).
async fn full_pull(
    client_id: &str,
    scope: &str,
    token: &mut ScrobbleAuthToken,
) -> Result<(Vec<SimklItem>, Option<IdsShort>), ListFail> {
    let mut items = get_rows(client_id, scope, token, ALL_ITEMS_PATH, &[]).await?;
    let mut ids_short = None;
    if !items.is_empty() {
        let answer = ids_only_rows(client_id, scope, token, None).await;
        ids_short = fold_ids_only(&mut items, answer)?;
    }
    crate::devlog!(info, "scrobble", "Simkl list snapshot: full pull, {} item(s)", items.len());
    Ok((items, ids_short))
}

/// Bring `items` up to `new` activities from `old`, with deltas from `from`
/// (the saved top-level `all`, exactly as returned). `ids_short` is the
/// snapshot's own mark; the answer carries the new one. Only the `ids_only`
/// read may go missing: a part that moved and could not be read (the daily
/// limit included) fails the whole delta, or the change would be saved as seen
/// and never asked for again.
async fn apply_delta(
    client_id: &str,
    scope: &str,
    token: &mut ScrobbleAuthToken,
    old: &Value,
    new: &Value,
    from: &str,
    items: &[SimklItem],
    mut ids_short: Option<IdsShort>,
) -> Result<(Vec<SimklItem>, Option<IdsShort>), ListFail> {
    let moved = moved_buckets(old, new);
    let mut out = items.to_vec();
    let since = [("date_from", from.to_string())];
    if moved.lists {
        let rows = get_rows(client_id, scope, token, ALL_ITEMS_PATH, &since).await?;
        if !rows.is_empty() {
            let n = rows.len();
            merge_rows(&mut out, rows);
            // Already short: the whole-library retry covers these rows too.
            if ids_short.is_none() {
                let answer = ids_only_rows(client_id, scope, token, Some(from)).await;
                ids_short = fold_ids_only(&mut out, answer)?;
            }
            crate::devlog!(info, "scrobble", "Simkl list snapshot: {n} changed row(s)");
        }
    }
    if moved.rated {
        // A rating-only change never shows in the watchlist delta, and a
        // `date_from` ratings delta never lists a rating removed outside
        // Aura: read the whole (small) rated set and set every row from it.
        let rows = get_rows(client_id, scope, token, RATINGS_PATH, &[]).await?;
        let n = rows.len();
        apply_ratings(&mut out, rows);
        crate::devlog!(info, "scrobble", "Simkl list snapshot: ratings re-read, {n} rated");
    }
    if moved.removed {
        // Removals are not in any date_from delta: diff the Simkl ids.
        let query = [("extended", "simkl_ids_only".to_string())];
        let listed: HashSet<String> = get_rows(client_id, scope, token, ALL_ITEMS_PATH, &query)
            .await?
            .iter()
            .filter_map(|r| r.simkl().map(String::from))
            .collect();
        let before = out.len();
        retain_listed(&mut out, &listed);
        crate::devlog!(info, "scrobble", "Simkl list snapshot: {} row(s) removed", before - out.len());
    }
    Ok((out, ids_short))
}

/// The user's library for `scope`, read through the activities gate.
/// A snapshot checked longer than `max_age` ago (or marked stale) asks
/// activities first, unless the daily limit is used up (`quota_held`): then
/// a read that decides no write answers from the snapshot (the read that meets
/// the limit included), and a write decision (`ReadFor::Write`) is refused
/// (`Quota`), never made on old rows. Just after a failed attempt an unforced
/// read asks nothing either (`within_failed_rows_gap`).
async fn list_snapshot(
    client_id: &str,
    scope: &str,
    account: &str,
    token: &mut ScrobbleAuthToken,
    max_age: Duration,
    read: ReadFor,
) -> Result<Arc<Vec<SimklItem>>, ListFail> {
    list_snapshot_stamped(client_id, scope, account, token, max_age, read).await.map(|(items, _)| items)
}

/// What a snapshot read is for: it decides how the daily-limit hold treats it.
#[derive(Clone, Copy, Debug, PartialEq)]
enum ReadFor {
    /// A read that decides no write (status rows, season counts, a planSync
    /// with nothing to write): answered from the snapshot while held.
    Rows,
    /// A write's never-demote / still-on-a-list decision (`WRITE_FRESH`):
    /// never answered from an old snapshot, so it is refused while held.
    Write,
}

/// `list_snapshot` plus the wall-clock ms (`checked_wall_ms`) of the snapshot
/// whose rows it returns, read under the SAME lock hold: a second lock for the
/// stamp could read a newer snapshot another caller saved in between, pairing
/// old rows with a newer read time (the status reply's `checkedAtMs`).
async fn list_snapshot_stamped(
    client_id: &str,
    scope: &str,
    account: &str,
    token: &mut ScrobbleAuthToken,
    max_age: Duration,
    read: ReadFor,
) -> Result<(Arc<Vec<SimklItem>>, u64), ListFail> {
    list_snapshot_full(client_id, scope, account, token, max_age, read).await.map(|(items, wall, _)| (items, wall))
}

/// `list_snapshot_stamped` plus whether the rows miss the `ids_only` ids
/// (`ListSnapshot::ids_short`), read under the same lock hold too.
async fn list_snapshot_full(
    client_id: &str,
    scope: &str,
    account: &str,
    token: &mut ScrobbleAuthToken,
    max_age: Duration,
    read: ReadFor,
) -> Result<(Arc<Vec<SimklItem>>, u64, bool), ListFail> {
    // Held across the reads: one snapshot fetch at a time, and two callers
    // never both pull the library.
    let mut g = snapshots().lock().await;
    let res = refresh_snapshot(&mut g, client_id, scope, account, token, max_age, read).await;
    if let Err(ListFail::SignedOut) = res {
        g.retain(|s| s.scope != scope);
        forget_activities_attempt(scope);
        clear_budget(scope);
    }
    let short = g.iter().any(|s| s.scope == scope && s.ids_short.is_some());
    res.map(|(items, wall)| (items, wall, short))
}

/// A `Quota` answer becomes the rows Aura still holds, with their own (old)
/// check time, for a read that decides no write: while the daily limit is
/// used up nothing better can be read. Any other answer stays as it is.
fn held_rows_on_quota(
    res: Result<(Arc<Vec<SimklItem>>, u64), ListFail>,
    read: ReadFor,
    held: Option<(Arc<Vec<SimklItem>>, u64)>,
) -> Result<(Arc<Vec<SimklItem>>, u64), ListFail> {
    match (res, read, held) {
        (Err(ListFail::Quota), ReadFor::Rows, Some(rows)) => Ok(rows),
        (res, _, _) => res,
    }
}

async fn refresh_snapshot(
    g: &mut Vec<ListSnapshot>,
    client_id: &str,
    scope: &str,
    account: &str,
    token: &mut ScrobbleAuthToken,
    max_age: Duration,
    read: ReadFor,
) -> Result<(Arc<Vec<SimklItem>>, u64), ListFail> {
    // Another account's rows are never served for this scope, and the old
    // account's failed attempt never floors the new one.
    let before = g.len();
    g.retain(|s| s.scope != scope || s.account == account);
    if g.len() != before {
        forget_activities_attempt(scope);
    }
    let cached = g
        .iter()
        .find(|s| s.scope == scope)
        .map(|s| (s.activities.clone(), s.items.clone(), s.stale, s.checked, s.checked_wall_ms));
    if let Some((_, items, false, checked, wall)) = &cached {
        if checked.elapsed() < max_age {
            return Ok((items.clone(), *wall));
        }
    }
    let held = cached.as_ref().map(|(_, items, _, _, wall)| (items.clone(), *wall));
    // The daily limit: past the gap, while the hold stands the snapshot
    // answers a read that decides no write (a stale one too: nothing better
    // can be read). With no snapshot, and for a write decision, the read is
    // refused at once (no attempt is noted, so the forced floor never turns
    // it into `failed`).
    if quota_held(scope).is_some() {
        return held_rows_on_quota(Err(ListFail::Quota), read, held);
    }
    // A forced read right after a FAILED attempt (any caller's) fails the
    // same way without asking again: answering the old rows would report a
    // check that never happened. A snapshot checked since that attempt is not
    // floored.
    let since_checked = cached.as_ref().map(|c| c.3.elapsed());
    let since_attempt = since_activities_attempt(scope);
    if within_attempt_floor(max_age, since_attempt, since_checked) {
        return Err(ListFail::Failed);
    }
    // An unforced one still shows the last rows, with their old check time
    // (never a stale snapshot's: a write it could not patch is missing there).
    // No attempt is noted, so the gap runs from the failure and ends.
    if within_failed_rows_gap(read, max_age, since_attempt, since_checked) {
        return match &cached {
            Some((_, items, false, _, wall)) => Ok((items.clone(), *wall)),
            _ => Err(ListFail::Failed),
        };
    }
    note_activities_attempt(scope);
    let res = fetch_snapshot(g, client_id, scope, account, token, cached).await;
    // A failure is stamped again as it ends: a slow one (a 5xx, the retry
    // delay, a read timeout) would otherwise leave the next serialised forced
    // read outside the floor and asking again at once.
    if res.is_err() {
        note_activities_attempt(scope);
    }
    // This very read may be the one that met the daily limit. The stored
    // snapshot is untouched, so the same delta is asked for after the reset.
    held_rows_on_quota(res, read, held)
}

/// The asking half of `refresh_snapshot`: activities, then the delta or the
/// full pull, saved only once every read succeeded (the `ids_only` one aside:
/// `ListSnapshot::ids_short`).
async fn fetch_snapshot(
    g: &mut Vec<ListSnapshot>,
    client_id: &str,
    scope: &str,
    account: &str,
    token: &mut ScrobbleAuthToken,
    cached: Option<(Value, Arc<Vec<SimklItem>>, bool, Instant, u64)>,
) -> Result<(Arc<Vec<SimklItem>>, u64), ListFail> {
    // Read the activities BEFORE the pulls they anchor (a change made while
    // the rows download then moves `all` past what is saved). Counted per
    // request sent (`send_call`).
    let raw = get_raw(client_id, scope, token, ACTIVITIES_PATH, &[]).await?;
    let Some(acts) = serde_json::from_str::<Value>(&raw).ok().filter(Value::is_object) else {
        crate::devlog!(warn, "scrobble", "Simkl {ACTIVITIES_PATH}: unreadable body ({} bytes)", raw.len());
        return Err(ListFail::Failed);
    };
    let new_all = acts.get("all").and_then(id_text);
    let was_short = g.iter().find(|s| s.scope == scope).and_then(|s| s.ids_short);
    let (mut items, mut ids_short) = match cached {
        Some((old_acts, items, _, _, _)) => {
            // A null `all` (a fresh account) matching a null is "unchanged".
            let old_all = old_acts.get("all").and_then(id_text);
            if old_all == new_all {
                (items, was_short)
            } else {
                let (rows, short) = match (old_all, &new_all) {
                    (Some(from), Some(_)) => {
                        apply_delta(client_id, scope, token, &old_acts, &acts, &from, &items, was_short).await?
                    }
                    _ => full_pull(client_id, scope, token).await?,
                };
                (Arc::new(rows), short)
            }
        }
        None => {
            let (rows, short) = full_pull(client_id, scope, token).await?;
            (Arc::new(rows), short)
        }
    };
    // Rows kept without their `ids_only` ids by an earlier check: ask again.
    // The rows themselves are current, so a failure or the daily limit here
    // never fails the read.
    if was_short.is_some_and(|s| s.due()) && ids_short.is_some() {
        match ids_only_rows(client_id, scope, token, None).await {
            Ok(Some(id_rows)) => {
                enrich_ids(Arc::<Vec<SimklItem>>::make_mut(&mut items), &id_rows);
                ids_short = None;
            }
            Ok(None) => ids_short = Some(IdsShort::after(was_short)),
            Err(ListFail::SignedOut) => return Err(ListFail::SignedOut),
            Err(_) => {}
        }
    }
    // Saved only now, after every read but the `ids_only` one succeeded: a
    // failed one keeps the old activities, so the next check asks for the same
    // delta again.
    let now_ms = wall_ms();
    g.retain(|s| s.scope != scope);
    g.push(ListSnapshot {
        scope: scope.to_string(),
        account: account.to_string(),
        activities: acts,
        items: items.clone(),
        checked: Instant::now(),
        checked_wall_ms: now_ms,
        stale: false,
        ids_short,
    });
    while g.len() > SNAPSHOT_SCOPES {
        g.remove(0);
    }
    Ok((items, now_ms))
}

// ── Catalog lookups (`/search/id`) ──

/// A catalog title a lookup found: its Simkl id and kind ("movie", "show",
/// "anime").
#[derive(Clone, Debug, PartialEq)]
struct Resolved {
    simkl: String,
    kind: &'static str,
}

/// The ONE external id a lookup sends (and `type` for TMDB, whose movie and
/// TV ids overlap). Anime-database ids first for an anime title (AniDB alone
/// is enough for Simkl), IMDb first otherwise.
fn resolve_query(ids: &Map<String, Value>, kind: &str) -> Option<Vec<(&'static str, String)>> {
    const ANIME_FIRST: &[&str] = &["anidb", "mal", "anilist", "kitsu", "imdb", "tvdb"];
    const OTHER_FIRST: &[&str] = &["imdb", "tvdb", "anidb", "mal", "anilist", "kitsu"];
    let q = normalize_ids(ids);
    let order = if kind == "anime" { ANIME_FIRST } else { OTHER_FIRST };
    for key in order {
        if let Some(v) = q.get(*key) {
            if *key == "imdb" && !is_imdb(v) {
                continue;
            }
            return Some(vec![(*key, v.clone())]);
        }
    }
    let tmdb = q.get("tmdb")?;
    Some(vec![("tmdb", tmdb.clone()), ("type", if kind == "movie" { "movie" } else { "tv" }.to_string())])
}

/// A `/search/id` reply: every title it names. `None` when it is not the
/// documented array (`[]` is the not-found answer).
fn parse_search_reply(raw: &str) -> Option<Vec<Resolved>> {
    let v: Value = serde_json::from_str(raw.trim()).ok()?;
    let arr = v.as_array()?;
    Some(
        arr.iter()
            .filter_map(|item| {
                let simkl = item.get("ids").and_then(|ids| ids.get("simkl")).and_then(id_text)?;
                let kind = match item.get("type").and_then(Value::as_str)? {
                    "movie" => "movie",
                    "tv" | "show" => "show",
                    "anime" => "anime",
                    _ => return None,
                };
                Some(Resolved { simkl, kind })
            })
            .collect(),
    )
}

fn resolve_cache() -> &'static std::sync::Mutex<HashMap<String, (Instant, Vec<Resolved>)>> {
    static CACHE: OnceLock<std::sync::Mutex<HashMap<String, (Instant, Vec<Resolved>)>>> = OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn resolve_cache_key(query: &[(&'static str, String)]) -> String {
    query.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&")
}

fn resolve_cache_get(key: &str) -> Option<Vec<Resolved>> {
    let g = resolve_cache().lock().ok()?;
    let (at, found) = g.get(key)?;
    let ttl = if found.is_empty() { RESOLVE_MISS_TTL } else { RESOLVE_HIT_TTL };
    (at.elapsed() < ttl).then(|| found.clone())
}

fn resolve_cache_put(key: String, found: Vec<Resolved>) {
    let Ok(mut g) = resolve_cache().lock() else { return };
    if g.len() >= RESOLVE_CACHE_MAX {
        g.retain(|_, (at, f)| at.elapsed() < if f.is_empty() { RESOLVE_MISS_TTL } else { RESOLVE_HIT_TTL });
    }
    while g.len() >= RESOLVE_CACHE_MAX {
        let Some(oldest) = g.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) else { break };
        g.remove(&oldest);
    }
    g.insert(key, (Instant::now(), found));
}

/// What the lookup budget allows right now.
#[derive(Debug, PartialEq)]
enum Spend {
    Ok,
    /// The burst window is used up: try again in a few minutes.
    Burst,
    /// The day's lookups are used up.
    Day,
}

struct ResolveBudget {
    scope: String,
    burst_start: Instant,
    burst: u32,
    day_start: Instant,
    day: u32,
}

impl ResolveBudget {
    fn new(scope: &str, now: Instant) -> Self {
        ResolveBudget { scope: scope.to_string(), burst_start: now, burst: 0, day_start: now, day: 0 }
    }

    fn spend(&mut self, now: Instant) -> Spend {
        if now.duration_since(self.day_start) >= RESOLVE_DAY {
            self.day_start = now;
            self.day = 0;
        }
        if now.duration_since(self.burst_start) >= RESOLVE_BURST_WINDOW {
            self.burst_start = now;
            self.burst = 0;
        }
        if self.day >= RESOLVE_DAILY {
            return Spend::Day;
        }
        if self.burst >= RESOLVE_BURST {
            return Spend::Burst;
        }
        self.day += 1;
        self.burst += 1;
        Spend::Ok
    }
}

/// Take one lookup from `scope`'s budget (a handful of scopes kept).
fn spend_resolve(scope: &str) -> Spend {
    static BUDGETS: OnceLock<std::sync::Mutex<Vec<ResolveBudget>>> = OnceLock::new();
    let Ok(mut g) = BUDGETS.get_or_init(|| std::sync::Mutex::new(Vec::new())).lock() else { return Spend::Burst };
    let now = Instant::now();
    if !g.iter().any(|b| b.scope == scope) {
        while g.len() >= 4 {
            g.remove(0);
        }
        g.push(ResolveBudget::new(scope, now));
    }
    g.iter_mut().find(|b| b.scope == scope).map_or(Spend::Burst, |b| b.spend(now))
}

// ── Action shapes ──

/// A title for `status`: the caller's key, its kind when known, and every id
/// it knows.
#[derive(Deserialize, Debug, Default)]
pub struct SimklStatusQuery {
    /// The caller's key, echoed back (unused by `add`).
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub ids: Map<String, Value>,
    /// The Detail page's selected season of an anime (`season_scope`): Simkl
    /// keeps one anime row per cour, so the season (and, for a season Fribb
    /// splits, the episode's cour) decides which row the title is.
    #[serde(default)]
    pub season: Option<u32>,
    /// The season's current / next episode, or a picked part's first episode
    /// (offset + 1): it picks the cour of a split season.
    #[serde(default)]
    pub episode: Option<u32>,
}

/// A title to rate.
#[derive(Deserialize, Debug)]
pub struct SimklRateItem {
    /// "movie", "show" or "anime".
    pub kind: String,
    #[serde(default)]
    pub ids: Map<String, Value>,
}

#[derive(Deserialize, Debug)]
pub struct SimklPlanAdd {
    pub key: String,
    pub kind: String,
    /// Accepted from the frontend but never sent: a title / year fallback can
    /// make Simkl match (and move) a different library entry.
    #[serde(default)]
    #[allow(dead_code)]
    pub title: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    pub year: Option<i64>,
    #[serde(default)]
    pub ids: Map<String, Value>,
    /// Name the entry this title is and create nothing: it resolves exactly as
    /// an add (the snapshot's own ids first, then a lookup within the same
    /// budget), then answers `exists` with that entry's Simkl id, or `absent`
    /// when the title is on no list.
    #[serde(default)]
    pub ask: bool,
}

#[derive(Deserialize, Debug)]
pub struct SimklPlanRemove {
    pub key: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub ids: Map<String, Value>,
    /// The Simkl id the add that created the entry named (the `simkl` of its
    /// "created" row). When set, the removal matches the library by that id
    /// alone: the title's own ids need not be on the row (a default
    /// `/sync/all-items` anime row often lacks kitsu), and a row with that id
    /// gone means the entry is gone.
    #[serde(default)]
    pub simkl: Option<Value>,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SimklAction {
    Status {
        #[serde(default)]
        items: Vec<SimklStatusQuery>,
        /// Also report the matched row's own Simkl id, its kind and its
        /// episode counts (the Detail hero's Simkl row, which rates by that
        /// Simkl id alone so the write lands on exactly the row it shows).
        #[serde(default)]
        detail: bool,
        /// A forced check (the list freshness scheduler): asks activities
        /// past `ACTIVITIES_MIN_GAP`, floored at `FORCED_MIN_GAP`.
        #[serde(default)]
        force: bool,
    },
    /// The scope's daily-limit hold as Aura knows it (no request is sent):
    /// `{ quotaUntil }` (`budget_fields`). What the
    /// frontend reads after a `quota` error, since an error is a bare code.
    Budget,
    Rate {
        item: SimklRateItem,
        rating: u32,
    },
    PlanSync {
        #[serde(default)]
        add: Vec<SimklPlanAdd>,
        #[serde(default)]
        remove: Vec<SimklPlanRemove>,
        /// The Simkl account (the `account` of an earlier reply) the caller's
        /// ownership records were made under. Removals are sent only when it
        /// is the account connected now: entries Aura created for another
        /// Simkl account are never deleted from this one.
        #[serde(default)]
        account: Option<String>,
    },
    /// The Watching and Plan to Watch rows for "Import from Simkl"
    /// (`{ entries: [...] }`, see `ImportRow`). A read only.
    ImportLists,
    /// One show's per-season episode counts (`{ seasons: [{ number, watched,
    /// total, aired }] }`) by its Simkl id, for the Detail hero's Simkl row.
    /// Cached until `/sync/activities` moves (`simkl_season_counts`).
    Seasons { simkl: Value },
    /// The Detail hero's explicit "Add to Simkl" (a user click, never the
    /// Queue sync): one title, resolved like the Detail row (`season_scope`),
    /// added with the chosen list status. Never moves a title that is on a
    /// list already (answers `exists`). See `simkl_add`.
    Add {
        item: SimklStatusQuery,
        status: String,
    },
}

/// Simkl's list statuses an explicit add may name (`/sync/add-to-list` `to`).
const ADD_STATUSES: &[&str] = &["plantowatch", "watching", "completed", "hold", "dropped"];

/// What an explicit add sends: the body bucket and the ONE id block named
/// (`{ "simkl": n }` when Aura has the Simkl id, else the single external id a
/// lookup would send, anime ids first for an anime, so an IMDb id never picks
/// another cour of a split anime). `Err` is the short code returned: an
/// unknown status, a status Simkl refuses for a film (movies skip `watching`
/// and `hold`, api.simkl.org/conventions/list-statuses), or no usable id.
fn add_request(kind: &str, ids: &Map<String, Value>, status: &str) -> Result<(&'static str, Map<String, Value>), &'static str> {
    if !ADD_STATUSES.contains(&status) {
        return Err("invalid_status");
    }
    let bucket = add_bucket(kind).ok_or("unmatched")?;
    if bucket == "movies" && (status == "watching" || status == "hold") {
        return Err("invalid_status");
    }
    if let Some(simkl) = ids.get("simkl").and_then(id_text).filter(|s| s.bytes().all(|b| b.is_ascii_digit())) {
        return Ok((bucket, [("simkl".to_string(), simkl_json(&simkl))].into_iter().collect()));
    }
    let query = resolve_query(ids, kind).ok_or("unmatched")?;
    // `type` only qualifies a TMDB lookup; the body bucket says it here.
    let sent: Map<String, Value> =
        query.into_iter().filter(|(k, _)| *k != "type").map(|(k, v)| (k.to_string(), json!(v))).collect();
    if sent.is_empty() {
        return Err("unmatched");
    }
    Ok((bucket, sent))
}

/// The body of an explicit add: `to` per item (a top-level `to` with items
/// that carry none is the documented alternative; per item matches planSync).
fn add_body(bucket: &str, sent: &Map<String, Value>, status: &str) -> Value {
    json!({ bucket: [{ "to": status, "ids": sent }] })
}

/// The body bucket for a kind on add endpoints.
fn add_bucket(kind: &str) -> Option<&'static str> {
    match kind {
        "movie" => Some("movies"),
        "show" => Some("shows"),
        "anime" => Some("anime"),
        _ => None,
    }
}

fn bucket_kind(bucket: &str) -> &'static str {
    match bucket {
        "movies" => "movie",
        "anime" => "anime",
        _ => "show",
    }
}

fn push_to_bucket(body: &mut Map<String, Value>, bucket: &str, entry: Value) {
    if let Value::Array(arr) = body.entry(bucket.to_string()).or_insert_with(|| Value::Array(Vec::new())) {
        arr.push(entry);
    }
}

/// Every `not_found` echo of a reply, whatever bucket.
fn not_found_echoes(v: &Value) -> Vec<&Value> {
    v.get("not_found")
        .and_then(Value::as_object)
        .map(|b| b.values().filter_map(Value::as_array).flatten().collect())
        .unwrap_or_default()
}

/// Every `added` echo of an add-to-list reply (`added.shows[]`, ...).
fn added_echoes(v: &Value) -> Vec<&Value> {
    v.get("added")
        .and_then(Value::as_object)
        .map(|b| b.values().filter_map(Value::as_array).flatten().collect())
        .unwrap_or_default()
}

fn echo_names(sent_ids: &Map<String, Value>, echo: &Value) -> bool {
    echo.get("ids").is_some_and(|e| same_ids(&Value::Object(sent_ids.clone()), e))
}

/// The add-to-list verdict for one sent item: `not_found` -> "unmatched"; an
/// `added` echo whose `to` is not plantowatch (Simkl rewrites some statuses)
/// -> "exists" with that status; an echo whose Simkl id the library already
/// held under another status -> "exists" with THAT status (the add moved it:
/// it must never be recorded as created, or a later removal would delete a
/// title the user had on another list); otherwise "created".
fn add_verdict(sent_ids: &Map<String, Value>, reply: &Value, items: &[SimklItem]) -> (&'static str, Option<String>) {
    if not_found_echoes(reply).into_iter().any(|e| echo_names(sent_ids, e)) {
        return ("unmatched", None);
    }
    let echo = added_echoes(reply).into_iter().find(|e| echo_names(sent_ids, e));
    let echo_simkl = echo
        .and_then(|e| e.get("ids"))
        .and_then(|ids| ids.get("simkl"))
        .and_then(id_text)
        .or_else(|| sent_ids.get("simkl").and_then(id_text));
    if let Some(held) = echo_simkl.as_deref().and_then(|s| find_by_simkl(items, s)) {
        if held.status != "plantowatch" {
            crate::devlog!(
                warn, "scrobble",
                "Simkl {ADD_TO_LIST_PATH}: a title already on '{}' was re-filed; reported as existing",
                held.status,
            );
            return ("exists", Some(held.status.clone()));
        }
    }
    match echo.and_then(|e| e.get("to").and_then(Value::as_str)) {
        Some(t) if t != "plantowatch" => ("exists", Some(t.to_string())),
        _ => ("created", Some("plantowatch".to_string())),
    }
}

/// The library row an add created, from its echo (or the ids sent).
fn created_row(sent_ids: &Map<String, Value>, bucket: &str, reply: &Value) -> SimklItem {
    let mut ids = normalize_ids(sent_ids);
    let mut slug = None;
    if let Some(echo_ids) = added_echoes(reply)
        .into_iter()
        .find(|e| echo_names(sent_ids, e))
        .and_then(|e| e.get("ids"))
        .and_then(Value::as_object)
    {
        ids.extend(normalize_ids(echo_ids));
        slug = slug_of(echo_ids);
    }
    let kind = bucket_kind(bucket);
    SimklItem {
        kind,
        is_film: kind == "movie",
        // The echo names no anime type: the next library read does.
        is_side: false,
        status: "plantowatch".to_string(),
        user_rating: None,
        watched: None,
        total: None,
        ids,
        slug,
    }
}

#[derive(Serialize, Debug, Default)]
struct SimklPlanResult {
    key: String,
    outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    /// The Simkl id of the library entry an add created or found: what a
    /// later removal names (`SimklPlanRemove::simkl`), and how listSync
    /// tells two Queue titles that are one Simkl entry apart.
    #[serde(skip_serializing_if = "Option::is_none")]
    simkl: Option<String>,
}

/// A detail query narrowed to its selected season's cour (`season_scope`).
#[derive(Debug, PartialEq)]
struct SeasonScope {
    /// The ids the row is matched on instead of the query's.
    ids: Map<String, Value>,
    /// Several cours and none is exactly this season's: "Not matched", never
    /// the IMDb id's row (that is another season's).
    unresolved: bool,
    /// The parts of a split season, for the Detail page's part switch.
    parts: Option<Vec<crate::anilist_list::CourPart>>,
    /// The id map is not loaded yet, so a season past the first cannot be
    /// told from season 1's row: no answer yet (the frontend asks again),
    /// never the IMDb id's row.
    not_ready: bool,
}

/// Narrow an anime's detail query to the selected season (Simkl keeps one
/// anime row per cour, and the IMDb id is on one of them only, usually the
/// first: matching on it showed season 1's row for every season). `cour` is
/// `anilist_list::season_cour_ids` (the AniList row's exact Fribb rules),
/// injected for tests. None leaves the query as it is: not an anime, no
/// season, no IMDb id, or a title a LOADED Fribb map does not know (unless
/// the query carries the season's exact AniList id past season 1). While the
/// map is not loaded (`map_loaded` false: it knows no title at all), a season
/// past the first with no exact id answers not ready instead: its IMDb id
/// would name season 1's row. Exact ids only.
fn season_scope(
    q: &SimklStatusQuery,
    map_loaded: bool,
    cour: impl FnOnce(&str, u32, Option<u32>) -> (crate::anilist_list::SeasonCour, Option<Vec<crate::anilist_list::CourPart>>),
) -> Option<SeasonScope> {
    use crate::anilist_list::SeasonCour;
    if q.kind.as_deref() != Some("anime") {
        return None;
    }
    let s = q.season?;
    let imdb = q.ids.get("imdb").and_then(id_text).filter(|v| is_imdb(v))?;
    // The frontend's exact season id (AIOMetadata's shared `anilist_id`).
    let exact = q.ids.get("anilist").and_then(id_text);
    let (answer, parts) = cour(&imdb, s, q.episode.filter(|e| *e > 0));
    let strict = |anilist: Option<String>, mal: Option<String>| {
        let mut ids = Map::new();
        if let Some(a) = anilist {
            ids.insert("anilist".to_string(), json!(a));
        }
        if let Some(m) = mal {
            ids.insert("mal".to_string(), json!(m));
        }
        ids
    };
    let num = |n: Option<u64>| n.map(|n| n.to_string());
    let scope = match answer {
        SeasonCour::Unknown => {
            if s <= 1 {
                return None;
            }
            match exact {
                Some(e) => SeasonScope { ids: strict(Some(e), None), unresolved: false, parts, not_ready: false },
                None if !map_loaded => SeasonScope { ids: Map::new(), unresolved: false, parts: None, not_ready: true },
                None => return None,
            }
        }
        SeasonCour::OneEntry { anilist, mal } => {
            // One Simkl row for the show: the title's own ids still name it;
            // the entry's anime ids only widen the match.
            let mut ids = q.ids.clone();
            if let Some(a) = num(anilist) {
                ids.entry("anilist").or_insert_with(|| json!(a));
            }
            if let Some(m) = num(mal) {
                ids.entry("mal").or_insert_with(|| json!(m));
            }
            SeasonScope { ids, unresolved: false, parts, not_ready: false }
        }
        SeasonCour::Cour { anilist, mal } => {
            let cour_anilist = num(anilist);
            // The frontend's exact id wins (the AniList row's rule); the cour's
            // MAL id joins it only when both name the same entry.
            let mal = match &exact {
                Some(e) if Some(e) != cour_anilist.as_ref() => None,
                _ => num(mal),
            };
            SeasonScope { ids: strict(exact.or(cour_anilist), mal), unresolved: false, parts, not_ready: false }
        }
        SeasonCour::Unresolved => match exact {
            Some(e) => SeasonScope { ids: strict(Some(e), None), unresolved: false, parts, not_ready: false },
            None => SeasonScope { ids: Map::new(), unresolved: true, parts, not_ready: false },
        },
    };
    Some(scope)
}

fn status_results(items: &[SimklItem], queries: &[SimklStatusQuery], detail: bool, client_id: &str) -> Value {
    // Read once per call: the map does not know any title until it loads.
    let map_loaded = !detail || crate::anime_id_map::entry_count() > 0;
    status_results_full(items, queries, detail, map_loaded, client_id, crate::anilist_list::season_cour_ids, title_cour_ids)
}

/// The AniList / MAL ids of every main-run cour Fribb lists for an IMDb id
/// (empty when the map is not loaded or does not know it).
fn title_cour_ids(imdb: &str) -> Vec<(Option<u64>, Option<u64>)> {
    main_run_cour_ids(crate::anime_id_map::rows_for_imdb(imdb))
}

/// The ids of the main-run cours among `rows`: main kind (TV / ONA) with an
/// AniList or MAL id, never a row tagged season 0. Fribb lists spin-off ONAs
/// there under the series' IMDb id (Lupin III vs Cat's Eye, Gundam SEED
/// Stargazer), and one never speaks for the series (AniList's
/// `title_candidates` reads it the same way). An untagged main row is kept:
/// a new cour, or an absolute-numbered run, may carry no season tag.
fn main_run_cour_ids(rows: Vec<crate::anime_id_map::AnimeIdRow>) -> Vec<(Option<u64>, Option<u64>)> {
    rows.into_iter()
        .filter(|r| r.is_main && r.season() != Some(0) && (r.anilist_id.is_some() || r.mal_id.is_some()))
        .map(|r| (r.anilist_id, r.mal_id))
        .collect()
}

/// The ids that name one cour of an anime (not the whole title).
const COUR_ID_KEYS: &[&str] = &["anilist", "mal", "anidb", "kitsu"];

/// A title-level anime read (detail, no season, ids naming no cour of their
/// own: the hover card's `{ imdb }`) of a title Fribb splits into several
/// cours: the latest cour the user has a row for, among the rows the title's
/// ids name AND the rows of each of its cours. The IMDb id usually sits on
/// ONE cour's row (season 1's), so a unique match on it is not the title's
/// answer, and a later cour listed without it is still the title's. None for
/// any other read, or when no cour row is listed.
fn title_latest_cour<'a>(
    items: &'a [SimklItem],
    q: &SimklStatusQuery,
    ids: &Map<String, Value>,
    cours: &[(Option<u64>, Option<u64>)],
) -> Option<&'a SimklItem> {
    if cours.len() < 2 {
        return None;
    }
    let mut rows: Vec<usize> = match_groups(items, ids, q.kind.as_deref(), true).into_iter().flatten().collect();
    for (n, item) in items.iter().enumerate() {
        let has = |key: &str, id: Option<u64>| id.is_some_and(|id| item.ids.get(key).is_some_and(|v| *v == id.to_string()));
        if cours.iter().any(|(a, m)| has("anilist", *a) || has("mal", *m)) {
            rows.push(n);
        }
    }
    rows.retain(|&n| items[n].kind == "anime");
    rows.sort_unstable();
    rows.dedup();
    pick_latest_cour(items, &rows)
}

/// `status_results_full` with no title cours known (the tests' entry).
#[cfg(test)]
fn status_results_with(
    items: &[SimklItem],
    queries: &[SimklStatusQuery],
    detail: bool,
    map_loaded: bool,
    client_id: &str,
    cour: impl Fn(&str, u32, Option<u32>) -> (crate::anilist_list::SeasonCour, Option<Vec<crate::anilist_list::CourPart>>),
) -> Value {
    status_results_full(items, queries, detail, map_loaded, client_id, cour, |_: &str| Vec::new())
}

fn status_results_full(
    items: &[SimklItem],
    queries: &[SimklStatusQuery],
    detail: bool,
    map_loaded: bool,
    client_id: &str,
    cour: impl Fn(&str, u32, Option<u32>) -> (crate::anilist_list::SeasonCour, Option<Vec<crate::anilist_list::CourPart>>),
    title_cours: impl Fn(&str) -> Vec<(Option<u64>, Option<u64>)>,
) -> Value {
    let results: Vec<Value> = queries
        .iter()
        .map(|q| {
            let scope = if detail { season_scope(q, map_loaded, &cour) } else { None };
            let ids = scope.as_ref().map_or(&q.ids, |s| &s.ids);
            let is_anime = q.kind.as_deref() == Some("anime");
            // A title-level read of a multi-cour anime: the latest cour of the
            // whole title (`title_latest_cour`), never the one row its IMDb id
            // happens to sit on.
            let title_cour = if detail && is_anime && scope.is_none() && q.season.is_none() {
                let q_ids = normalize_ids(&q.ids);
                if COUR_ID_KEYS.iter().any(|k| q_ids.contains_key(*k)) {
                    None
                } else {
                    q_ids.get("imdb").filter(|v| is_imdb(v)).and_then(|imdb| title_latest_cour(items, q, ids, &title_cours(imdb)))
                }
            } else {
                None
            };
            let hit = if title_cour.is_some() || ids.is_empty() { None } else { find_list_item(items, ids, q.kind.as_deref()) };
            // An anime with no season whose ids each name several cours: the
            // latest cour, where the answer was otherwise "no row". For DISPLAY:
            // the row says so (`latestCour`), and the AniList score mirror
            // never writes to such a row (it is a guess, not this title's own).
            let latest_cour = if title_cour.is_some() {
                title_cour
            } else if hit.is_some() || ids.is_empty() || scope.is_some() || q.season.is_some() || !is_anime {
                None
            } else {
                match_groups(items, ids, q.kind.as_deref(), true).into_iter().next().and_then(|group| {
                    let rows: Vec<usize> = group.into_iter().filter(|&n| items[n].kind == "anime").collect();
                    pick_latest_cour(items, &rows)
                })
            };
            let is_latest_cour = latest_cour.is_some();
            let hit = hit.or(latest_cour);
            let mut row = match hit {
                Some(hit) if detail => json!({
                    "key": q.key,
                    "status": hit.status,
                    "rating": hit.user_rating,
                    "simkl": hit.simkl(),
                    "itemKind": hit.kind,
                    "watched": hit.watched,
                    "total": hit.total,
                    "url": hit.simkl().and_then(|s| simkl_page_url(hit.kind, s, hit.slug.as_deref())),
                }),
                Some(hit) => json!({ "key": q.key, "status": hit.status, "rating": hit.user_rating }),
                // Not on a list: the item's page (or Simkl's redirect to it) by
                // the ids the row is matched on, so a season-scoped anime links
                // the selected cour. Not for an unresolved or not-ready scope
                // (its ids name no row yet; the frontend falls back to search).
                None if detail && !ids.is_empty() => {
                    let url = unlisted_url(client_id, ids, q.kind.as_deref().unwrap_or("show"), resolve_cache_get);
                    json!({ "key": q.key, "url": url })
                }
                None => json!({ "key": q.key }),
            };
            if is_latest_cour && detail {
                if let Some(obj) = row.as_object_mut() {
                    obj.insert("latestCour".to_string(), json!(true));
                }
            }
            if let (Some(scope), Some(obj)) = (scope, row.as_object_mut()) {
                if scope.unresolved {
                    obj.insert("unresolved".to_string(), json!(true));
                }
                if scope.not_ready {
                    obj.insert("notReady".to_string(), json!(true));
                }
                if let Some(parts) = scope.parts {
                    obj.insert("parts".to_string(), json!(parts));
                }
            }
            row
        })
        .collect();
    json!({ "results": results })
}

async fn simkl_rate(
    client_id: &str,
    scope: &str,
    account: &str,
    token: &mut ScrobbleAuthToken,
    item: SimklRateItem,
    rating: u32,
) -> Result<Value, String> {
    // Simkl answers 0, 11 and negatives with a 201 and files them under
    // not_found, so the range is checked here.
    if rating > 10 {
        return Err("not_found".to_string());
    }
    let Some(bucket) = add_bucket(&item.kind) else { return Err("failed".to_string()) };
    let ids = write_ids(&item.ids);
    if ids.is_empty() {
        return Err("not_found".to_string());
    }
    let (path, body) = if rating == 0 {
        // Remove: anime goes under shows (the remove-ratings docs).
        let bucket = if bucket == "movies" { "movies" } else { "shows" };
        (RATINGS_REMOVE_PATH, json!({ bucket: [{ "ids": ids }] }))
    } else {
        (
            RATINGS_PATH,
            json!({ bucket: [{ "rating": rating, "ids": ids, "rated_at": iso_utc(now_secs()) }] }),
        )
    };
    match write_authed(client_id, scope, token, path, &body).await {
        Authed::Reply(reply) => {
            let v: Value = serde_json::from_str(&reply.raw).unwrap_or(Value::Null);
            if !v.is_object() {
                crate::devlog!(warn, "scrobble", "Simkl {path}: unreadable reply (status={})", reply.status);
                mark_stale(scope, account).await;
                return Err("failed".to_string());
            }
            if !not_found_echoes(&v).is_empty() {
                crate::devlog!(info, "scrobble", "Simkl {path}: not_found for a {} item", item.kind);
                return Err("not_found".to_string());
            }
            crate::devlog!(info, "scrobble", "Simkl {path}: rating {rating} saved for a {} item", item.kind);
            // The new score goes into the cached row. Rating a title that is
            // not in the library files it somewhere, which only the next
            // activities check can tell.
            let mut matched = false;
            patch_snapshot(scope, account, |items| {
                if let Some(n) = unique_list_index(items, &item.ids, Some(&item.kind)) {
                    items[n].user_rating = u8::try_from(rating).ok().filter(|r| *r > 0);
                    matched = true;
                }
            })
            .await;
            if !matched {
                mark_stale(scope, account).await;
            }
            Ok(json!({ "rating": rating }))
        }
        Authed::SignedOut => {
            drop_snapshot(scope).await;
            Err("signed_out".to_string())
        }
        Authed::Quota => Err("quota".to_string()),
        Authed::ClientRejected => Err("failed".to_string()),
        // It may have landed: the next read asks activities.
        Authed::Failed(_) => {
            mark_stale(scope, account).await;
            Err("failed".to_string())
        }
    }
}

// ── Explicit add (`add`) ──

/// The library row an explicit add put on a list, from its echo (or the ids
/// sent): status the echo's `to` (Simkl may rewrite it), kind the bucket sent.
fn added_row(sent: &Map<String, Value>, bucket: &str, status: &str, reply: &Value) -> SimklItem {
    let mut row = created_row(sent, bucket, reply);
    let echo_to = added_echoes(reply)
        .into_iter()
        .find(|e| echo_names(sent, e))
        .and_then(|e| e.get("to").and_then(Value::as_str))
        .filter(|t| ADD_STATUSES.contains(t));
    row.status = echo_to.unwrap_or(status).to_string();
    row
}

/// The Detail hero's "Add to Simkl": put ONE title on the user's list with
/// `status`, by the user's click. Resolved exactly like the Detail row
/// (`season_scope`: a split anime season names its cour's AniList / MAL ids;
/// an unresolved or not-ready season is refused, never sent by its IMDb id).
/// Never moves a title already on a list: a snapshot checked within
/// `WRITE_FRESH` finding it answers `exists` with its status and sends
/// nothing (add-to-list MOVES between statuses), and one whose `ids_only` ids
/// are missing is `failed` (`quota` while the daily limit holds) for a title
/// only those could find (`default_row_names`). The reply patches the
/// snapshot, so the next status read shows the row. Check, send and patch run
/// under `list_write_lock`, so planSync cannot write in between.
///
/// This is NOT the Queue sync: the reply carries no `account` and listSync
/// records nothing, so a later Queue removal can never delete this entry
/// (listSync also drops `created` from any record naming the same Simkl id,
/// on the `aura:list-entry-added` event simklStore raises).
///
/// Answer: `{ outcome: "added" | "exists", status, simkl?, itemKind, url? }`.
/// Errors: `invalid_status`, `unmatched` (no id Simkl takes, an unresolved
/// season, or Simkl's `not_found`), `not_ready` (the id map is not loaded),
/// plus the command's `signed_out` / `quota` / `failed`.
async fn simkl_add(
    client_id: &str,
    scope: &str,
    account: &str,
    token: &mut ScrobbleAuthToken,
    item: SimklStatusQuery,
    status: &str,
) -> Result<Value, String> {
    let kind = item.kind.clone().unwrap_or_default();
    // Validate before any read: a bad status never costs a call.
    add_request(&kind, &item.ids, status).map_err(String::from)?;
    let map_loaded = crate::anime_id_map::entry_count() > 0;
    let scope_ids = season_scope(&item, map_loaded, crate::anilist_list::season_cour_ids);
    if let Some(sc) = &scope_ids {
        if sc.not_ready {
            return Err("not_ready".to_string());
        }
        if sc.unresolved || sc.ids.is_empty() {
            return Err("unmatched".to_string());
        }
    }
    let ids = scope_ids.as_ref().map_or(&item.ids, |s| &s.ids);
    let (bucket, sent) = add_request(&kind, ids, status).map_err(String::from)?;

    // `list_write_lock`, held from the check through the send and the snapshot
    // patch (or mark_stale) below: planSync's re-check then sees this row, and
    // this check sees its rows. Let go across a Busy wait and a token refresh
    // and taken again before the next check. Every attempt re-reads and
    // re-checks before it sends (a guarded write, see `Guard`): add-to-list
    // MOVES a title, so it is never re-sent on the decision of an older read.
    let mut lock: Option<tokio::sync::MutexGuard<'static, ()>> = None;
    let mut tries = Tries::default();
    // A server error (5xx) may have applied the add before it answered.
    let mut maybe_applied = false;
    let answer = loop {
        if lock.is_none() {
            lock = Some(list_write_lock().lock().await);
        }
        let (items, _, ids_short) = list_snapshot_full(client_id, scope, account, token, WRITE_FRESH, ReadFor::Write)
            .await
            .map_err(|f| f.code())?;
        let held = find_list_item(&items, ids, Some(&kind))
            .or_else(|| sent.get("simkl").and_then(id_text).and_then(|s| find_by_simkl(&items, &s)));
        if let Some(hit) = held {
            // After a server error, a row now on the status asked for is
            // most likely Aura's own write landing.
            let outcome = if maybe_applied && hit.status == status { "added" } else { "exists" };
            crate::devlog!(info, "scrobble", "Simkl add: a {kind} item is on '{}' ({outcome}); nothing sent", hit.status);
            return Ok(json!({
                "outcome": outcome,
                "status": hit.status,
                "simkl": hit.simkl(),
                "itemKind": hit.kind,
                "url": hit.simkl().and_then(|s| simkl_page_url(hit.kind, s, hit.slug.as_deref())),
            }));
        }
        if ids_short && !default_row_names(&kind, ids) {
            crate::devlog!(info, "scrobble", "Simkl add: the library's extra ids are missing, so a {kind} item may be listed; nothing sent");
            // The daily limit is why they are missing (or why they stay so):
            // say when it resets.
            return Err(if quota_held(scope).is_some() { "quota" } else { "failed" }.to_string());
        }

        let body = add_body(bucket, &sent, status);
        let write = send_call(client_id, scope, &token.access_token, Call::Post(ADD_TO_LIST_PATH, &body), WRITE_TIMEOUT).await;
        match guard_step(&write, &mut tries) {
            Guard::Final => break finish_call(ADD_TO_LIST_PATH, write),
            Guard::Recheck(delay) => {
                crate::devlog!(
                    info, "scrobble",
                    "Simkl add busy (write lock, rate limit or server error); re-checking in {}s before sending again",
                    delay.as_secs(),
                );
                if delay == SERVER_RETRY_DELAY {
                    maybe_applied = true;
                }
                // Stale BEFORE the lock goes: a writer that takes it during
                // the wait must ask activities, not trust the cached rows.
                mark_stale(scope, account).await;
                lock = None;
                tokio::time::sleep(delay).await;
                mark_stale(scope, account).await;
            }
            Guard::Refresh => {
                lock = None;
                if let Err(stopped) = refresh_after_401(scope, token, ADD_TO_LIST_PATH).await {
                    break stopped;
                }
            }
            Guard::GiveUp => {
                if maybe_applied || matches!(write, Write::Busy(d) if d == SERVER_RETRY_DELAY) {
                    // A server error may have applied it: the next read asks
                    // activities.
                    mark_stale(scope, account).await;
                }
                crate::devlog!(warn, "scrobble", "Simkl add: Simkl stayed busy after a retry");
                return Err("failed".to_string());
            }
            Guard::SignOut => break signed_out_after_refresh(scope, ADD_TO_LIST_PATH),
        }
    };
    // Still held (after a send) through the reply's snapshot patch below.
    let _write = lock;
    match answer {
        Authed::Reply(reply) => {
            let v: Value = serde_json::from_str(&reply.raw).unwrap_or(Value::Null);
            if !v.is_object() {
                crate::devlog!(warn, "scrobble", "Simkl add: unreadable reply (status={})", reply.status);
                mark_stale(scope, account).await;
                return Err("failed".to_string());
            }
            if not_found_echoes(&v).into_iter().any(|e| echo_names(&sent, e)) {
                crate::devlog!(info, "scrobble", "Simkl add: not_found for a {kind} item");
                return Err("unmatched".to_string());
            }
            let echoed = added_echoes(&v).into_iter().any(|e| echo_names(&sent, e));
            let row = added_row(&sent, bucket, status, &v);
            let out = json!({
                "outcome": "added",
                "status": row.status,
                "simkl": row.simkl(),
                "itemKind": row.kind,
                "url": row.simkl().and_then(|s| simkl_page_url(row.kind, s, row.slug.as_deref())),
            });
            crate::devlog!(info, "scrobble", "Simkl add: a {kind} item added to '{}'", row.status);
            if echoed && row.simkl().is_some() {
                patch_snapshot(scope, account, |rows| merge_rows(rows, vec![row])).await;
            } else {
                // Landed (a 2xx), but the reply did not name the row: the
                // next read asks activities and brings it in.
                mark_stale(scope, account).await;
            }
            Ok(out)
        }
        Authed::SignedOut => {
            drop_snapshot(scope).await;
            Err("signed_out".to_string())
        }
        Authed::Quota => Err("quota".to_string()),
        Authed::ClientRejected => Err("failed".to_string()),
        // It may have landed: the next read asks activities.
        Authed::Failed(_) => {
            mark_stale(scope, account).await;
            Err("failed".to_string())
        }
    }
}

// ── Per-season counts (`seasons`) ──
//
// A show's library row (default `/sync/all-items`) carries only whole-show
// counts (`watched_episodes_count` / `total_episodes_count`) and no season
// breakdown; per-season episode arrays need `extended=full`, a large payload
// for the whole library that Simkl asks clients to pull once at most. The
// cheapest documented per-season source is `POST /sync/watched` with
// `extended=counters` for ONE item: `seasons[]` with `episodes_total` /
// `episodes_aired` / `episodes_watched`, no episode arrays. The Detail hero's
// Simkl row asks it for a non-anime show only (an anime row is one cour
// already), only for a row in progress (watching / on hold / dropped), and the
// answer is cached per account and Simkl id until `/sync/activities` moves
// (the snapshot's gate: a watch anywhere moves `all`).

/// `/sync/watched` with season counters (no per-episode arrays).
const WATCHED_COUNTERS_PATH: &str = "/sync/watched?extended=counters";
/// Shows whose season counts are kept (a few Detail pages' worth).
const SEASON_COUNTS_CAP: usize = 24;

#[derive(Serialize, Clone, Debug, PartialEq)]
struct SeasonCount {
    number: u32,
    watched: u32,
    /// Episodes in the season (None when Simkl left it out).
    total: Option<u32>,
    aired: Option<u32>,
}

struct SeasonCountsCached {
    scope: String,
    account: String,
    simkl: String,
    /// The activities `all` the counts are current to.
    all: Option<String>,
    seasons: Vec<SeasonCount>,
}

fn season_counts_cache() -> &'static tokio::sync::Mutex<Vec<SeasonCountsCached>> {
    static CACHE: OnceLock<tokio::sync::Mutex<Vec<SeasonCountsCached>>> = OnceLock::new();
    CACHE.get_or_init(|| tokio::sync::Mutex::new(Vec::new()))
}

/// The first item's `seasons[]` of a `/sync/watched?extended=counters` reply.
/// `Some(empty)` for an item Simkl did not match or has no season data for;
/// `None` when the body is not the documented array.
fn parse_watched_counters(raw: &str) -> Option<Vec<SeasonCount>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Some(Vec::new());
    }
    let v: Value = serde_json::from_str(trimmed).ok()?;
    let first = match v.as_array()?.first() {
        Some(f) => f,
        None => return Some(Vec::new()),
    };
    let count = |s: &Value, k: &str| s.get(k).and_then(Value::as_u64).filter(|n| *n <= 100_000).map(|n| n as u32);
    let mut out: Vec<SeasonCount> = first
        .get("seasons")
        .and_then(Value::as_array)
        .map(|seasons| {
            seasons
                .iter()
                .filter_map(|s| {
                    let number = count(s, "number")?;
                    Some(SeasonCount {
                        number,
                        watched: count(s, "episodes_watched").unwrap_or(0),
                        total: count(s, "episodes_total"),
                        aired: count(s, "episodes_aired"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by_key(|s| s.number);
    out.dedup_by_key(|s| s.number);
    Some(out)
}

/// The scope's snapshot `all` activities stamp (what the counts cache keys on).
async fn snapshot_all(scope: &str, account: &str) -> Option<String> {
    let g = snapshots().lock().await;
    g.iter()
        .find(|s| s.scope == scope && s.account == account)
        .and_then(|s| s.activities.get("all").and_then(id_text))
}

async fn simkl_season_counts(
    client_id: &str,
    scope: &str,
    account: &str,
    token: &mut ScrobbleAuthToken,
    simkl: &str,
) -> Result<Value, String> {
    if simkl.is_empty() || !simkl.bytes().all(|b| b.is_ascii_digit()) {
        return Err("failed".to_string());
    }
    // The activities gate first (at most every ACTIVITIES_MIN_GAP): the counts
    // stay valid for exactly as long as the library snapshot does.
    list_snapshot(client_id, scope, account, token, ACTIVITIES_MIN_GAP, ReadFor::Rows).await.map_err(|f| f.code())?;
    let all = snapshot_all(scope, account).await;
    {
        let g = season_counts_cache().lock().await;
        if let Some(hit) = g.iter().find(|c| c.scope == scope && c.account == account && c.simkl == simkl) {
            if hit.all.is_some() && hit.all == all {
                return Ok(json!({ "seasons": hit.seasons }));
            }
        }
    }
    let body = json!([{ "ids": { "simkl": simkl_json(simkl) } }]);
    let seasons = match call_authed(client_id, scope, token, Call::Post(WATCHED_COUNTERS_PATH, &body)).await {
        Authed::Reply(reply) => parse_watched_counters(&reply.raw).ok_or_else(|| {
            crate::devlog!(warn, "scrobble", "Simkl /sync/watched: unreadable body ({} bytes)", reply.raw.len());
            "failed".to_string()
        })?,
        Authed::SignedOut => {
            drop_snapshot(scope).await;
            return Err("signed_out".to_string());
        }
        Authed::Quota => return Err("quota".to_string()),
        Authed::ClientRejected | Authed::Failed(_) => return Err("failed".to_string()),
    };
    let mut g = season_counts_cache().lock().await;
    g.retain(|c| !(c.scope == scope && c.simkl == simkl));
    g.push(SeasonCountsCached {
        scope: scope.to_string(),
        account: account.to_string(),
        simkl: simkl.to_string(),
        all,
        seasons: seasons.clone(),
    });
    while g.len() > SEASON_COUNTS_CAP {
        g.remove(0);
    }
    Ok(json!({ "seasons": seasons }))
}

/// Why a planSync run stopped early.
#[derive(Clone, Copy, PartialEq)]
enum Stop {
    Quota,
    Failed,
}

/// What a queued write must still hold for when it is sent, re-checked
/// against the snapshot read right before its chunk.
#[derive(Clone, Debug)]
enum Recheck {
    /// An add (its index in `add`): the title is still on no list.
    Add(usize),
    /// A removal (its index in `remove`): still the one row, still
    /// plantowatch, still this Simkl id.
    Remove(usize, String),
}

/// One queued write: (result index, body bucket, ids sent, what to re-check).
type Queued = (usize, &'static str, Map<String, Value>, Recheck);

/// The library row that makes an add a demotion: the title itself on any
/// list, or the Simkl id the add would send already in the library.
fn add_blocker<'a>(items: &'a [SimklItem], a: &SimklPlanAdd, sent: &Map<String, Value>) -> Option<&'a SimklItem> {
    any_list_item(items, &a.ids, Some(&a.kind))
        .or_else(|| sent.get("simkl").and_then(id_text).and_then(|s| find_by_simkl(items, &s)))
}

/// Two Queue titles can be one Simkl entry (a Cinemeta tt and an AIOMetadata
/// kitsu id of the same show both resolve to it). Sent together, both would
/// come back "created", and removing either from the Queue would delete the
/// entry the other still queues. Keeps the first add per Simkl id and returns
/// (dropped result index, kept result index) pairs: a dropped row takes its
/// verdict from the kept one after the writes (`dup_outcome`).
fn dedupe_adds(to_send: &mut Vec<Queued>) -> Vec<(usize, usize)> {
    let mut first: HashMap<String, usize> = HashMap::new();
    let mut dups = Vec::new();
    to_send.retain(|(idx, _, sent, _)| {
        let Some(simkl) = sent.get("simkl").and_then(id_text) else { return true };
        match first.get(&simkl) {
            Some(&kept) => {
                dups.push((*idx, kept));
                false
            }
            None => {
                first.insert(simkl, *idx);
                true
            }
        }
    });
    dups
}

/// A dropped duplicate's outcome from the add that was sent for its Simkl id:
/// only that one owns the entry, so the duplicate is never "created".
fn dup_outcome(kept: &'static str) -> &'static str {
    match kept {
        "created" | "exists" => "exists",
        other => other,
    }
}

/// The Simkl id a removal may delete: the ONE row the title names, while it
/// is plantowatch and carries its own Simkl id. Otherwise the status to report
/// (`None` when no single row matched). A removal that names the Simkl id its
/// add created is matched on that id alone, and every library row carries its
/// Simkl id, so no row with it means the entry is gone (never a gap in the
/// external ids a row happens to carry). A plantowatch row that carries user
/// data (watched episodes, a rating) is kept too: the removal deletes the
/// whole library entry, and that data may not be Aura's.
fn remove_target(items: &[SimklItem], r: &SimklPlanRemove) -> Result<String, Option<String>> {
    let owned = r.simkl.as_ref().and_then(id_text);
    let hit = match owned.as_deref() {
        Some(simkl) => find_by_simkl(items, simkl),
        None => unique_list_item(items, &r.ids, r.kind.as_deref()),
    };
    let Some(hit) = hit else { return Err(None) };
    if hit.status != "plantowatch" {
        return Err(Some(hit.status.clone()));
    }
    if hit.watched.is_some_and(|w| w > 0) || hit.user_rating.is_some() {
        return Err(Some(hit.status.clone()));
    }
    // The row's own Simkl id names exactly what is removed; a row without
    // one is left alone.
    hit.simkl().map(String::from).ok_or_else(|| Some(hit.status.clone()))
}

/// Queue sync. Never demotes (see the section comment). Reply contract with
/// `listSync.ts`: rows already answered come back in `results`; a daily-quota
/// refusal (or Aura's own lookup budget for the day) stops the run and returns
/// Ok with `"quota": true`, every row not answered staying "failed". A lookup
/// that fails leaves only its own row "failed". When the FIRST write is
/// refused as a whole the call fails (`failed` or `quota`); a later write
/// refused as a whole stops the run, returning what was answered, the rest
/// "failed". The snapshot changes only on a 2xx reply. Every never-demote and
/// "still plantowatch" decision rests on a snapshot checked within
/// `WRITE_FRESH`, re-checked before each write chunk AND before each re-send
/// of it: a Busy answer (write lock, rate limit, server error) waits, marks
/// the snapshot stale and re-checks; a 401 refreshes and re-checks
/// (`guard_step`). A write that fails (a timeout may have landed) marks the
/// snapshot stale too, and an add that got no answer, or gave up on a server
/// error, is re-checked once (never re-sent) so a row that did land is
/// reported "created", not left to read as "exists" on the next pass.
///
/// Ownership: the reply carries `account` (`account_key`, an opaque hash,
/// never the token), which listSync stores beside its records; removals run
/// only when the request's `account` is that same account. Two adds that
/// resolve to one Simkl id are sent once: the first owns the entry, the other
/// takes its verdict as "exists". An add with `ask` is resolved the same way
/// but never queued as a write: "exists" or "absent".
async fn simkl_plan_sync(
    client_id: &str,
    scope: &str,
    account: &str,
    token: &mut ScrobbleAuthToken,
    add: Vec<SimklPlanAdd>,
    remove: Vec<SimklPlanRemove>,
    owner: Option<&str>,
) -> Result<Value, String> {
    // Records made under another Simkl account (a disconnect and a sign-in to
    // a different one, same Aura scope) name entries that account owns: a
    // removal from them would delete this account's own Plan to Watch rows.
    // They are answered "kept" without a read or a write.
    let owner_ok = owner == Some(account);
    if !owner_ok && !remove.is_empty() {
        crate::devlog!(
            info, "scrobble",
            "Simkl planSync: {} removal(s) recorded under another Simkl account skipped",
            remove.len(),
        );
    }
    let writes = !(add.is_empty() && (remove.is_empty() || !owner_ok));
    let (max_age, read) = if writes { (WRITE_FRESH, ReadFor::Write) } else { (ACTIVITIES_MIN_GAP, ReadFor::Rows) };
    let mut items = list_snapshot(client_id, scope, account, token, max_age, read).await.map_err(|f| f.code())?;
    let mut results: Vec<SimklPlanResult> = Vec::with_capacity(add.len() + remove.len());
    let mut stop: Option<Stop> = None;
    let mut budget_spent = false;

    // ── Adds: only items on NO Simkl list ──
    let mut to_send: Vec<Queued> = Vec::new();
    // (result index, add index) of adds that need a catalog lookup first.
    let mut to_resolve: Vec<(usize, usize)> = Vec::new();
    for (ai, a) in add.iter().enumerate() {
        let idx = results.len();
        results.push(SimklPlanResult { key: a.key.clone(), outcome: "failed", ..Default::default() });
        if let Some(hit) = any_list_item(&items, &a.ids, Some(&a.kind)) {
            results[idx].outcome = "exists";
            results[idx].status = Some(hit.status.clone());
            results[idx].simkl = hit.simkl().map(String::from);
            continue;
        }
        let ids = write_ids(&a.ids);
        let Some(bucket) = add_bucket(&a.kind).filter(|_| !ids.is_empty()) else {
            results[idx].outcome = "unmatched";
            continue;
        };
        // A Simkl id names exactly one title, and every library row carries
        // its own: no row with it means absent. Sent alone, so no other key
        // can make Simkl pick a different title.
        if let Some(simkl) = ids.get("simkl").and_then(id_text) {
            if a.ask {
                results[idx].outcome = "absent";
                results[idx].simkl = Some(simkl);
                continue;
            }
            let sent = [("simkl".to_string(), simkl_json(&simkl))].into_iter().collect();
            to_send.push((idx, bucket, sent, Recheck::Add(ai)));
        } else {
            to_resolve.push((idx, ai));
        }
    }

    // Plain lookup failures in a row: past `LOOKUP_FAIL_STREAK` the lookups
    // stop (the link is likely down), the queued writes still go.
    let mut fail_streak: u32 = 0;
    for (idx, ai) in to_resolve {
        if stop.is_some() || fail_streak >= LOOKUP_FAIL_STREAK {
            break;
        }
        let a = &add[ai];
        let Some(query) = resolve_query(&a.ids, &a.kind) else {
            results[idx].outcome = "unmatched";
            continue;
        };
        let key = resolve_cache_key(&query);
        let found = match resolve_cache_get(&key) {
            Some(found) => found,
            None => {
                match spend_resolve(scope) {
                    Spend::Ok => {}
                    // Left "failed": the next pass (after listSync's hold)
                    // takes the next few.
                    Spend::Burst => continue,
                    Spend::Day => {
                        budget_spent = true;
                        continue;
                    }
                }
                match call_authed(client_id, scope, token, Call::Get(SEARCH_ID_PATH, &query)).await {
                    Authed::Reply(reply) => match parse_search_reply(&reply.raw) {
                        Some(found) => {
                            fail_streak = 0;
                            resolve_cache_put(key, found.clone());
                            found
                        }
                        None => {
                            crate::devlog!(warn, "scrobble", "Simkl {SEARCH_ID_PATH}: unreadable reply (status={})", reply.status);
                            continue;
                        }
                    },
                    Authed::SignedOut => {
                        drop_snapshot(scope).await;
                        return Err("signed_out".to_string());
                    }
                    Authed::Quota => {
                        stop = Some(Stop::Quota);
                        break;
                    }
                    // 412: the client_id itself is refused or throttled, so
                    // every later call (the writes too) would be as well.
                    Authed::ClientRejected => {
                        stop = Some(Stop::Failed);
                        break;
                    }
                    // This title only: its row stays "failed" (listSync's
                    // per-id backoff) and the run goes on.
                    Authed::Failed(reason) => {
                        fail_streak += 1;
                        crate::devlog!(info, "scrobble", "Simkl {SEARCH_ID_PATH}: lookup for a {} item failed ({reason})", a.kind);
                        continue;
                    }
                }
            }
        };
        // Already in the library under any title the lookup names: never
        // touched. Else only an unambiguous answer is added, by its Simkl id.
        if let Some(hit) = found.iter().find_map(|r| find_by_simkl(&items, &r.simkl)) {
            results[idx].outcome = "exists";
            results[idx].status = Some(hit.status.clone());
            results[idx].simkl = hit.simkl().map(String::from);
            continue;
        }
        let mut simkl_ids: Vec<&str> = found.iter().map(|r| r.simkl.as_str()).collect();
        simkl_ids.sort_unstable();
        simkl_ids.dedup();
        match (simkl_ids.as_slice(), found.first()) {
            // An ask is never queued as a write, so no re-check or re-send
            // can create its entry either.
            ([simkl], Some(_)) if a.ask => {
                results[idx].outcome = "absent";
                results[idx].simkl = Some(simkl.to_string());
            }
            ([simkl], Some(first)) => {
                let bucket = add_bucket(first.kind).unwrap_or("shows");
                let sent = [("simkl".to_string(), simkl_json(simkl))].into_iter().collect();
                to_send.push((idx, bucket, sent, Recheck::Add(ai)));
            }
            _ => results[idx].outcome = "unmatched",
        }
    }
    if fail_streak >= LOOKUP_FAIL_STREAK {
        crate::devlog!(info, "scrobble", "Simkl planSync: {fail_streak} lookups failed in a row; the rest wait for the next pass");
    }
    // Every add names exactly one Simkl id: report it, and send each id once.
    for (idx, _, sent, _) in &to_send {
        results[*idx].simkl = sent.get("simkl").and_then(id_text);
    }
    let dups = dedupe_adds(&mut to_send);

    // ── Removes: only the one row, while still plantowatch ──
    let mut to_remove: Vec<Queued> = Vec::new();
    for (ri, r) in remove.iter().enumerate() {
        let idx = results.len();
        results.push(SimklPlanResult { key: r.key.clone(), outcome: "kept", ..Default::default() });
        if !owner_ok {
            continue;
        }
        match remove_target(&items, r) {
            Ok(simkl) => {
                let bucket = if find_by_simkl(&items, &simkl).is_some_and(|h| h.kind == "movie") { "movies" } else { "shows" };
                results[idx].outcome = "failed";
                results[idx].status = Some("plantowatch".to_string());
                let sent = [("simkl".to_string(), simkl_json(&simkl))].into_iter().collect();
                to_remove.push((idx, bucket, sent, Recheck::Remove(ri, simkl)));
            }
            Err(status) => results[idx].status = status,
        }
    }

    // ── Writes ──
    let mut answered = false;
    let add_chunks = to_send.chunks(LIST_CHUNK_MAX).map(|c| (ADD_TO_LIST_PATH, c));
    let remove_chunks = to_remove.chunks(LIST_CHUNK_MAX).map(|c| (HISTORY_REMOVE_PATH, c));
    'chunks: for (path, chunk) in add_chunks.chain(remove_chunks) {
        if stop.is_some() {
            break;
        }
        let adding = path == ADD_TO_LIST_PATH;
        // The rows still to send; a re-check only ever narrows it.
        let mut live: Vec<&Queued> = chunk.iter().collect();
        let mut tries = Tries::default();
        // A server error (5xx) may have applied the add before it answered.
        // A row the re-check then finds in Plan to Watch, absent before the
        // send (it passed add_blocker), is Aura's own write: "created", so a
        // later Queue removal may still delete it. A lock / 429 answer means
        // nothing was applied, so it never sets this.
        let mut maybe_applied = false;
        // Set when an add got no clear answer (no status at all, or a server
        // error on its last try): the next turn re-reads and re-checks once
        // more, then stops with this reason instead of sending again.
        let mut last_check: Option<String> = None;
        // `list_write_lock`, held from the re-check through the send and the
        // reply's snapshot patch, so the Detail "Add to Simkl" never writes in
        // between. Let go across every wait and a token refresh (the explicit
        // add lets go across its waits the same way) and taken again before
        // the next re-check; dropped with the chunk.
        let mut held: Option<tokio::sync::MutexGuard<'static, ()>> = None;
        // Every attempt (the first, and each one after a Busy wait or a token
        // refresh) re-reads the snapshot and re-checks before it sends: a
        // write is never re-sent on the decision of an older read.
        let answer = loop {
            if held.is_none() {
                held = Some(list_write_lock().lock().await);
            }
            // Lookups and waits take time: the decisions are re-made on a
            // snapshot checked within WRITE_FRESH (no call inside the gap;
            // Aura's own earlier writes are patched in).
            match list_snapshot(client_id, scope, account, token, WRITE_FRESH, ReadFor::Write).await {
                Ok(now) => items = now,
                Err(ListFail::SignedOut) => return Err("signed_out".to_string()),
                Err(ListFail::Quota) if !answered => return Err("quota".to_string()),
                Err(ListFail::Failed) if !answered => return Err("failed".to_string()),
                Err(ListFail::Quota) => {
                    stop = Some(Stop::Quota);
                    break 'chunks;
                }
                Err(ListFail::Failed) => {
                    stop = Some(Stop::Failed);
                    break 'chunks;
                }
            }
            live.retain(|q| {
                let (idx, _, sent, check) = q;
                match check {
                    Recheck::Add(ai) => match add_blocker(&items, &add[*ai], sent) {
                        Some(hit) if maybe_applied && hit.status == "plantowatch" => {
                            results[*idx].outcome = "created";
                            results[*idx].status = Some(hit.status.clone());
                            results[*idx].simkl = hit.simkl().map(String::from).or(results[*idx].simkl.take());
                            // A verdict to hand back: a later failure must not
                            // turn the run into an Err that drops it (the next
                            // pass would read Aura's own entry as "exists").
                            answered = true;
                            false
                        }
                        Some(hit) => {
                            results[*idx].outcome = "exists";
                            results[*idx].status = Some(hit.status.clone());
                            results[*idx].simkl = hit.simkl().map(String::from).or(results[*idx].simkl.take());
                            false
                        }
                        None => true,
                    },
                    Recheck::Remove(ri, simkl) => match remove_target(&items, &remove[*ri]) {
                        Ok(now) if now == *simkl => true,
                        Ok(_) => {
                            results[*idx].outcome = "kept";
                            false
                        }
                        Err(status) => {
                            results[*idx].outcome = "kept";
                            results[*idx].status = status;
                            false
                        }
                    },
                }
            });
            if live.is_empty() {
                continue 'chunks;
            }
            if let Some(reason) = last_check.take() {
                // The one re-check after an unclear answer still finds these
                // rows absent: they stay "failed", never re-sent on a guess.
                break Authed::Failed(reason);
            }
            let mut body = Map::new();
            for (_, bucket, ids, _) in &live {
                // `to` is per item: a top-level `to` is a 400. A removal sends
                // ids only, no seasons: the whole library entry goes.
                let entry = if adding { json!({ "to": "plantowatch", "ids": ids }) } else { json!({ "ids": ids }) };
                push_to_bucket(&mut body, bucket, entry);
            }
            let body = Value::Object(body);
            let write = send_call(client_id, scope, &token.access_token, Call::Post(path, &body), WRITE_TIMEOUT).await;
            let step = guard_step(&write, &mut tries);
            // An add with no clear answer may have landed as much as one that
            // got a 5xx: a timeout or a dropped connection, or a server error
            // on its last try. Left at that, a row that did land would read as
            // "exists" on the next pass and Aura's own entry would never be
            // removed. One re-read after the server delay settles it (the
            // top of the loop): a row now in Plan to Watch, absent before the
            // send, is "created"; the rest stay "failed".
            if adding && answer_unclear(&write, &step, maybe_applied) {
                let reason = match &write {
                    Write::NoAnswer(reason) => reason.clone(),
                    _ => "Simkl stayed busy after a retry".to_string(),
                };
                crate::devlog!(
                    info, "scrobble",
                    "Simkl {path}: no clear answer ({reason}); re-checking once in {}s",
                    SERVER_RETRY_DELAY.as_secs(),
                );
                maybe_applied = true;
                last_check = Some(reason);
                // Stale BEFORE the lock goes (see simkl_add's Recheck).
                mark_stale(scope, account).await;
                held = None;
                tokio::time::sleep(SERVER_RETRY_DELAY).await;
                mark_stale(scope, account).await;
                continue;
            }
            match step {
                Guard::Final => break finish_call(path, write),
                Guard::Recheck(delay) => {
                    crate::devlog!(
                        info, "scrobble",
                        "Simkl {path} busy (write lock, rate limit or server error); re-checking in {}s before sending again",
                        delay.as_secs(),
                    );
                    if adding && delay == SERVER_RETRY_DELAY {
                        maybe_applied = true;
                    }
                    // Stale BEFORE the lock goes (see simkl_add's Recheck).
                    mark_stale(scope, account).await;
                    held = None;
                    tokio::time::sleep(delay).await;
                    mark_stale(scope, account).await;
                }
                Guard::Refresh => {
                    held = None;
                    if let Err(stopped) = refresh_after_401(scope, token, path).await {
                        break stopped;
                    }
                }
                Guard::GiveUp => break Authed::Failed("Simkl stayed busy after a retry".to_string()),
                Guard::SignOut => break signed_out_after_refresh(scope, path),
            }
        };
        if let Authed::Failed(_) = answer {
            // A timeout or a server error may have applied it: the next read
            // asks activities.
            mark_stale(scope, account).await;
        }
        match answer {
            Authed::Reply(reply) => {
                answered = true;
                let v: Value = serde_json::from_str(&reply.raw).unwrap_or(Value::Null);
                if !v.is_object() {
                    // It may have happened: the rows stay "failed" and the
                    // next read asks activities.
                    crate::devlog!(warn, "scrobble", "Simkl {path}: unreadable reply (status={})", reply.status);
                    mark_stale(scope, account).await;
                    continue;
                }
                if adding {
                    let mut created: Vec<SimklItem> = Vec::new();
                    for (idx, bucket, ids, _) in &live {
                        let (outcome, status) = add_verdict(ids, &v, &items);
                        results[*idx].outcome = outcome;
                        results[*idx].status = status;
                        if outcome == "created" {
                            created.push(created_row(ids, bucket, &v));
                        }
                    }
                    if !created.is_empty() {
                        patch_snapshot(scope, account, |rows| merge_rows(rows, created)).await;
                    }
                } else {
                    let missed = not_found_echoes(&v);
                    let mut gone: HashSet<String> = HashSet::new();
                    for (idx, _, ids, _) in &live {
                        let deleted = !missed.iter().any(|e| echo_names(ids, e));
                        results[*idx].outcome = if deleted { "deleted" } else { "kept" };
                        if deleted {
                            results[*idx].status = None;
                            if let Some(s) = ids.get("simkl").and_then(id_text) {
                                gone.insert(s);
                            }
                        }
                    }
                    if !gone.is_empty() {
                        patch_snapshot(scope, account, |rows| rows.retain(|i| i.simkl().map_or(true, |s| !gone.contains(s))))
                            .await;
                    }
                }
            }
            Authed::SignedOut => {
                drop_snapshot(scope).await;
                return Err("signed_out".to_string());
            }
            Authed::Quota if !answered => return Err("quota".to_string()),
            Authed::ClientRejected | Authed::Failed(_) if !answered => return Err("failed".to_string()),
            Authed::Quota => stop = Some(Stop::Quota),
            Authed::ClientRejected | Authed::Failed(_) => stop = Some(Stop::Failed),
        }
        // The reply's snapshot patch is in: the next writer may re-check.
        drop(held);
    }
    for (dup, kept) in dups {
        results[dup].outcome = dup_outcome(results[kept].outcome);
        results[dup].status = results[kept].status.clone();
    }

    let quota = stop == Some(Stop::Quota) || budget_spent;
    let count = |o: &str| results.iter().filter(|r| r.outcome == o).count();
    crate::devlog!(
        info, "scrobble",
        "Simkl planSync: created={} exists={} absent={} unmatched={} deleted={} kept={} failed={}{}{}",
        count("created"), count("exists"), count("absent"), count("unmatched"), count("deleted"), count("kept"), count("failed"),
        if stop == Some(Stop::Quota) { " (daily allowance used up)" } else { "" },
        if budget_spent { " (lookup budget for today used up)" } else { "" },
    );
    let mut out = json!({ "results": results, "account": account });
    if quota {
        out["quota"] = Value::Bool(true);
    }
    // `quotaUntil` (0 with no hold): listSync holds until Simkl's reset
    // instead of its fixed hour (a lookup-budget stop leaves it 0).
    if let Some(obj) = out.as_object_mut() {
        obj.extend(budget_fields(scope));
    }
    Ok(out)
}

// ── List import (`importLists`) ──
//
// "Import from Simkl": the account's Watching and Plan to Watch rows, with
// the title, year and poster the Settings import lists and writes. Read with
// one status-filtered `/sync/all-items/{type}/{status}` call per bucket (the
// default rich summary carries title, year, poster and ids), plus the same
// path with `extended=ids_only` for every external id, joined on the Simkl id.
// Status-filtered reads keep it small: this is never a full-library pull, and
// it never touches the snapshot (an import is a rare, user-started read).

/// The buckets the import reads: (default path, kind, status). Movies have no
/// `watching` bucket.
const IMPORT_BUCKETS: &[(&str, &str, &str)] = &[
    ("/sync/all-items/shows/watching", "show", "watching"),
    ("/sync/all-items/anime/watching", "anime", "watching"),
    ("/sync/all-items/shows/plantowatch", "show", "plantowatch"),
    ("/sync/all-items/anime/plantowatch", "anime", "plantowatch"),
    ("/sync/all-items/movies/plantowatch", "movie", "plantowatch"),
];
/// At most this many import rows per bucket (a library is capped at 20,000
/// items per call by Simkl itself).
const IMPORT_ROWS_MAX: usize = 5000;
const IMPORT_TITLE_MAX: usize = 300;
const POSTER_BASE: &str = "https://simkl.in/posters/";

/// One import row, as the frontend reads it.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportRow {
    /// "watching" or "plantowatch".
    pub status: &'static str,
    /// "show", "anime" or "movie" (the top-level key Simkl filed it under).
    pub kind: &'static str,
    pub title: String,
    pub year: Option<u32>,
    /// `https://simkl.in/posters/<path>_m.jpg`, or None.
    pub poster: Option<String>,
    pub ids: ImportIds,
    /// Simkl's anime subtype (`tv`, `movie`, `ova`, `ona`, `special`, ...).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anime_type: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
pub(crate) struct ImportIds {
    pub simkl: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imdb: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmdb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kitsu: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mal: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anilist: Option<u64>,
}

/// A Simkl poster path (`74/7414113ec8ff1cbd4`) as an https URL. Anything
/// that is not a plain relative path is dropped, never passed through.
fn poster_url(path: &str) -> Option<String> {
    let p = path.trim();
    if p.is_empty() || p.len() > 128 || p.starts_with('/') || p.contains("..") {
        return None;
    }
    if !p.chars().all(|c| c.is_ascii_alphanumeric() || c == '/' || c == '_' || c == '-') {
        return None;
    }
    Some(format!("{POSTER_BASE}{p}_m.jpg"))
}

/// A positive integer id, from a number or a numeric string.
fn id_number(v: Option<&String>) -> Option<u64> {
    v.and_then(|s| s.trim().parse::<u64>().ok()).filter(|n| *n > 0)
}

/// An IMDb id's `tt` root, or None.
fn imdb_root(v: Option<&String>) -> Option<String> {
    let s = v?.trim();
    let digits: String = s.strip_prefix("tt")?.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() || digits.len() > 12 {
        return None;
    }
    Some(format!("tt{digits}"))
}

fn clean_title(raw: Option<&str>) -> Option<String> {
    let t: String = raw?.chars().filter(|c| !c.is_control()).collect::<String>().trim().to_string();
    if t.is_empty() {
        return None;
    }
    Some(t.chars().take(IMPORT_TITLE_MAX).collect())
}

/// Parse one status-filtered `/sync/all-items` read (default mode) into
/// import rows. `kind` and `status` are the bucket asked for; a row filed
/// under another top-level key or carrying another status is skipped. Rows
/// with no Simkl id are skipped (nothing can join or dedupe them). `None` when
/// the body is not the documented shape.
fn parse_import_rows(raw: &str, kind: &'static str, status: &'static str) -> Option<Vec<ImportRow>> {
    #[derive(Deserialize)]
    struct Media {
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        year: Option<Value>,
        #[serde(default)]
        poster: Option<String>,
        #[serde(default)]
        ids: Option<Map<String, Value>>,
    }
    #[derive(Deserialize)]
    struct Row {
        #[serde(default)]
        status: Option<String>,
        #[serde(default)]
        anime_type: Option<String>,
        #[serde(default)]
        show: Option<Media>,
        #[serde(default)]
        anime: Option<Media>,
        #[serde(default)]
        movie: Option<Media>,
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "null" || trimmed == "[]" {
        return Some(Vec::new());
    }
    let all: Map<String, Value> = serde_json::from_str(trimmed).ok()?;
    let key = match kind {
        "show" => "shows",
        "anime" => "anime",
        _ => "movies",
    };
    let Some(list) = all.get(key) else { return Some(Vec::new()) };
    let rows: Vec<Row> = serde_json::from_value(list.clone()).ok()?;
    let mut out = Vec::new();
    for row in rows {
        if out.len() >= IMPORT_ROWS_MAX {
            break;
        }
        if let Some(s) = row.status.as_deref() {
            if !s.eq_ignore_ascii_case(status) {
                continue;
            }
        }
        let Some(media) = row.show.or(row.anime).or(row.movie) else { continue };
        let ids = media.ids.as_ref().map(normalize_ids).unwrap_or_default();
        let Some(simkl) = id_number(ids.get("simkl")) else { continue };
        let year = media
            .year
            .as_ref()
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())))
            .filter(|y| (1870..=2200).contains(y))
            .map(|y| y as u32);
        let anime_type = row
            .anime_type
            .map(|t| t.trim().to_ascii_lowercase())
            .filter(|t| !t.is_empty() && t.len() <= 24);
        out.push(ImportRow {
            status,
            kind,
            title: clean_title(media.title.as_deref()).unwrap_or_else(|| format!("Simkl {simkl}")),
            year,
            poster: media.poster.as_deref().and_then(poster_url),
            ids: ImportIds { simkl, ..Default::default() },
            anime_type: if kind == "anime" { anime_type } else { None },
        });
        apply_import_ids(out.last_mut().expect("just pushed"), &ids);
    }
    Some(out)
}

/// Fill a row's external ids from a normalized id map (only the ones it lacks).
fn apply_import_ids(row: &mut ImportRow, ids: &BTreeMap<String, String>) {
    let r = &mut row.ids;
    if r.imdb.is_none() {
        r.imdb = imdb_root(ids.get("imdb"));
    }
    if r.tmdb.is_none() {
        r.tmdb = id_number(ids.get("tmdb"));
    }
    if r.kitsu.is_none() {
        r.kitsu = id_number(ids.get("kitsu"));
    }
    if r.mal.is_none() {
        r.mal = id_number(ids.get("mal"));
    }
    if r.anilist.is_none() {
        r.anilist = id_number(ids.get("anilist"));
    }
}

/// Merge the `ids_only` rows of the same bucket into `rows`, joined on the
/// Simkl id.
fn merge_import_ids(rows: &mut [ImportRow], id_rows: &[SimklItem]) {
    let by_simkl: HashMap<&str, &BTreeMap<String, String>> =
        id_rows.iter().filter_map(|r| r.simkl().map(|s| (s, &r.ids))).collect();
    for row in rows.iter_mut() {
        let key = row.ids.simkl.to_string();
        if let Some(extra) = by_simkl.get(key.as_str()) {
            apply_import_ids(row, extra);
        }
    }
}

/// Read every import bucket. Errors are the list codes (`signed_out`,
/// `quota`, `failed`).
async fn simkl_import_lists(client_id: &str, scope: &str, token: &mut ScrobbleAuthToken) -> Result<Value, String> {
    let mut entries: Vec<ImportRow> = Vec::new();
    for &(path, kind, status) in IMPORT_BUCKETS {
        let raw = match get_raw(client_id, scope, token, path, &[]).await {
            Ok(raw) => raw,
            Err(f) => {
                if let ListFail::SignedOut = f {
                    drop_snapshot(scope).await;
                }
                return Err(f.code());
            }
        };
        let Some(mut rows) = parse_import_rows(&raw, kind, status) else {
            crate::devlog!(warn, "scrobble", "Simkl importLists {kind}/{status}: unreadable body ({} bytes)", raw.len());
            return Err("failed".to_string());
        };
        if !rows.is_empty() {
            // Every external id; best effort (a failed read leaves the ids the
            // default rows carried), but quota and sign-out still stop.
            match get_rows(client_id, scope, token, path, &[("extended", "ids_only".to_string())]).await {
                Ok(id_rows) => merge_import_ids(&mut rows, &id_rows),
                Err(ListFail::Failed) => {
                    crate::devlog!(info, "scrobble", "Simkl importLists {kind}/{status}: ids_only read failed; default ids only");
                }
                Err(f) => {
                    if let ListFail::SignedOut = f {
                        drop_snapshot(scope).await;
                    }
                    return Err(f.code());
                }
            }
        }
        entries.extend(rows);
    }
    let watching = entries.iter().filter(|e| e.status == "watching").count();
    crate::devlog!(
        info, "scrobble",
        "Simkl importLists: {watching} watching, {} plan to watch",
        entries.len() - watching,
    );
    Ok(json!({ "entries": entries }))
}

/// Simkl lists and ratings. Errors are short codes: `not_configured`,
/// `not_connected`, `signed_out`, `quota`, `failed`, and `not_found` (rate).
#[tauri::command]
pub async fn simkl_list(scope: String, action: SimklAction) -> Result<Value, String> {
    let Some(client_id) = client_id() else { return Err("not_configured".to_string()) };
    let Some(stored) = scrobble_auth::read_token_for("simkl", &scope) else {
        drop_snapshot(&scope).await;
        return Err("not_connected".to_string());
    };
    if let SimklAction::Budget = action {
        // Local only: no refresh, no request.
        budget_account(&scope, &account_key(&stored));
        return Ok(Value::Object(budget_fields(&scope)));
    }
    let Some(mut token) = live_token(&scope).await else {
        drop_snapshot(&scope).await;
        return Err("signed_out".to_string());
    };
    let account = account_key(&token);
    budget_account(&scope, &account);
    match action {
        SimklAction::Status { items: queries, detail, force } => {
            let max_age = if force { FORCED_MIN_GAP } else { ACTIVITIES_MIN_GAP };
            // The stamp of the snapshot these rows come from (one lock hold).
            let (items, checked) =
                list_snapshot_stamped(client_id, &scope, &account, &mut token, max_age, ReadFor::Rows)
                    .await
                    .map_err(|f| f.code())?;
            let mut reply = status_results(&items, &queries, detail, client_id);
            if let Some(obj) = reply.as_object_mut() {
                obj.insert("checkedAtMs".to_string(), json!(checked));
                obj.extend(budget_fields(&scope));
            }
            Ok(reply)
        }
        SimklAction::Budget => Ok(Value::Object(budget_fields(&scope))),
        SimklAction::Rate { item, rating } => simkl_rate(client_id, &scope, &account, &mut token, item, rating).await,
        SimklAction::PlanSync { add, remove, account: owner } => {
            simkl_plan_sync(client_id, &scope, &account, &mut token, add, remove, owner.as_deref()).await
        }
        SimklAction::ImportLists => simkl_import_lists(client_id, &scope, &mut token).await,
        SimklAction::Seasons { simkl } => {
            let simkl = id_text(&simkl).unwrap_or_default();
            simkl_season_counts(client_id, &scope, &account, &mut token, &simkl).await
        }
        SimklAction::Add { item, status } => simkl_add(client_id, &scope, &account, &mut token, item, &status).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An `Instant` this long ago. `Instant::now() - d` panics on Windows when
    /// the host has been up for less than `d`, so a test that needs the age
    /// (nothing else stands in for it) returns early, saying so, instead.
    macro_rules! backdated {
        ($secs:expr) => {
            match Instant::now().checked_sub(Duration::from_secs($secs)) {
                Some(t) => t,
                None => {
                    eprintln!("skipped: host uptime is shorter than {} s", $secs);
                    return;
                }
            }
        };
    }

    fn session(id: &str, media_type: &str) -> ScrobbleSession {
        ScrobbleSession {
            imdb_id: id.to_string(),
            media_type: media_type.to_string(),
            episode: None,
            title: "t".to_string(),
            is_anime: false,
            scope: "guest".to_string(),
            season: None,
            episode_num: None,
            series_imdb_id: None,
            anilist_id: None,
            anilist_episode: None,
        }
    }

    fn ids(pairs: &[(&str, Value)]) -> Map<String, Value> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
    }

    #[test]
    fn pkce_matches_rfc7636_appendix_b() {
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
        );
    }

    #[test]
    fn base64url_is_unpadded_and_url_safe() {
        // RFC 4648 section 10 vectors, padding stripped.
        for (input, want) in [
            ("", ""), ("f", "Zg"), ("fo", "Zm8"), ("foo", "Zm9v"),
            ("foob", "Zm9vYg"), ("fooba", "Zm9vYmE"), ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(base64url(input.as_bytes()), want, "input {input:?}");
        }
        // 62 and 63 map to '-' and '_', never '+' and '/'.
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
    }

    #[test]
    fn generated_verifier_is_43_unreserved_chars() {
        let a = new_verifier();
        let b = new_verifier();
        for v in [&a, &b] {
            assert_eq!(v.len(), 43);
            assert!(v.bytes().all(|c| c.is_ascii_alphanumeric() || b"-._~".contains(&c)), "{v:?}");
        }
        assert_ne!(*a, *b);
    }

    #[test]
    fn authorize_url_carries_every_param_encoded() {
        let url = build_authorize_url("client-123", "state-abc", "challenge_xyz");
        assert!(url.starts_with("https://simkl.com/oauth2/authorize?"), "{url}");
        assert!(
            url.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A11471%2Foauth%2Fcallback%2Fsimkl"),
            "{url}",
        );
        assert!(url.contains("scope=media%3Aread%20media%3Awrite"), "{url}");
        assert!(!url.contains('+'), "a space must be %20, not +: {url}");

        let parsed = url::Url::parse(&url).unwrap();
        let q: std::collections::HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        assert_eq!(q.len(), 7);
        assert_eq!(q["client_id"], "client-123");
        assert_eq!(q["redirect_uri"], "http://127.0.0.1:11471/oauth/callback/simkl");
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["scope"], "media:read media:write");
        assert_eq!(q["state"], "state-abc");
        assert_eq!(q["code_challenge"], "challenge_xyz");
        assert_eq!(q["code_challenge_method"], "S256");
    }

    #[test]
    fn redirect_uri_is_the_bridge_route() {
        assert_eq!(
            REDIRECT_URI,
            format!(
                "http://127.0.0.1:{}{}",
                crate::streaming::BRIDGE_PORT,
                crate::oauth_callback::SIMKL_CALLBACK_PATH,
            ),
        );
    }

    #[test]
    fn every_request_carries_app_identity() {
        let req = request(&reqwest::Client::new(), reqwest::Method::POST, HISTORY_PATH, "cid")
            .build()
            .unwrap();
        assert_eq!(req.url().host_str(), Some("api.simkl.com"));
        assert_eq!(req.url().path(), "/sync/history");
        let q: std::collections::HashMap<String, String> =
            req.url().query_pairs().into_owned().collect();
        assert_eq!(q["client_id"], "cid");
        assert_eq!(q["app-name"], "aura");
        assert_eq!(q["app-version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(
            req.headers()[reqwest::header::USER_AGENT],
            format!("Aura/{}", env!("CARGO_PKG_VERSION")).as_str(),
        );
    }

    #[test]
    fn history_body_for_a_movie() {
        let t = targets(&session("tt0111161", "movie"));
        assert_eq!(t, vec![SimklTarget::Movie { ids: ids(&[("imdb", json!("tt0111161"))]) }]);
        let body = history_body(&[history_entry(&t[0], Some("2026-09-24T21:04:00Z"))]);
        assert_eq!(
            body,
            json!({ "movies": [{ "ids": { "imdb": "tt0111161" }, "watched_at": "2026-09-24T21:04:00Z" }] }),
        );
    }

    #[test]
    fn history_body_for_a_series_episode() {
        let mut s = session("tt0903747:1:5", "series");
        s.season = Some(1);
        s.episode_num = Some(5);
        let t = targets(&s);
        assert_eq!(t.len(), 1);
        let body = history_body(&[history_entry(&t[0], Some("2026-09-24T21:04:00Z"))]);
        assert_eq!(
            body,
            json!({ "shows": [{
                "ids": { "imdb": "tt0903747" },
                "use_tvdb_anime_seasons": true,
                "seasons": [{
                    "number": 1,
                    "episodes": [{ "number": 5, "watched_at": "2026-09-24T21:04:00Z" }],
                }],
            }] }),
        );
    }

    #[test]
    fn history_body_for_an_anime_episode() {
        // AIOMetadata anime: a Kitsu video id, an IMDb series root, the
        // VideoEntry's TVDB numbers, and the per-video AniList pair.
        let mut s = session("kitsu:46474:9", "series");
        s.is_anime = true;
        s.series_imdb_id = Some("tt22248376".to_string());
        s.season = Some(1);
        s.episode_num = Some(9);
        s.anilist_id = Some(154587);
        s.anilist_episode = Some(9);
        let t = targets(&s);
        // Cour-level first (the AniList pair beats the Kitsu id), TVDB-style second.
        assert_eq!(
            t,
            vec![
                SimklTarget::AnimeEpisode { ids: ids(&[("anilist", json!(154587))]), number: 9 },
                SimklTarget::ShowEpisode {
                    ids: ids(&[("imdb", json!("tt22248376"))]),
                    season: 1,
                    number: 9,
                },
            ],
        );
        let body = history_body(&[history_entry(&t[0], None)]);
        assert_eq!(
            body,
            json!({ "shows": [{
                "ids": { "anilist": 154587 },
                "seasons": [{ "number": 1, "episodes": [{ "number": 9 }] }],
            }] }),
        );

        // Without the AniList pair the Kitsu video id names the cour.
        s.anilist_id = None;
        s.anilist_episode = None;
        assert_eq!(
            targets(&s)[0],
            SimklTarget::AnimeEpisode { ids: ids(&[("kitsu", json!(46474))]), number: 9 },
        );
    }

    #[test]
    fn only_well_formed_ids_are_sent() {
        assert!(targets(&session("kitsu:abc:3", "series")).is_empty());
        assert!(targets(&session("ttx123:1:2", "series")).is_empty());
        assert!(targets(&session("youtube:xyz", "movie")).is_empty());
        // A TMDB id only ever goes inside a typed entry.
        assert_eq!(
            targets(&session("tmdb:603", "movie")),
            vec![SimklTarget::Movie { ids: ids(&[("tmdb", json!(603))]) }],
        );
        assert_eq!(
            targets(&session("tmdb:1399:2:3", "series")),
            vec![SimklTarget::ShowEpisode { ids: ids(&[("tmdb", json!(1399))]), season: 2, number: 3 }],
        );
    }

    #[test]
    fn backfill_chunks_150_rows_as_100_then_50() {
        let work: Vec<usize> = (0..150).collect();
        let sizes: Vec<usize> = work.chunks(CHUNK_MAX).map(<[usize]>::len).collect();
        assert_eq!(sizes, vec![100, 50]);
        assert!(POST_SPACING >= Duration::from_millis(1100));
    }

    #[test]
    fn classify_maps_simkl_limit_signals() {
        assert!(matches!(classify(201, "{}".into()), Write::Reply(_)));
        assert!(matches!(classify(401, String::new()), Write::Unauthorized));
        assert!(matches!(
            classify(400, r#"{"error":"RATE_LIMIT"}"#.into()),
            Write::Busy(d) if d == LOCK_RETRY_DELAY
        ));
        // The sync guide's spelling of the same lock.
        assert!(matches!(
            classify(
                400,
                r#"{"error":"rate_limit","error_description":"Another sync is in progress for this user, please retry later."}"#
                    .into()
            ),
            Write::Busy(d) if d == LOCK_RETRY_DELAY
        ));
        assert!(matches!(
            classify(429, r#"{"error":"rate_limit"}"#.into()),
            Write::Busy(d) if d == RATE_RETRY_DELAY
        ));
        assert!(matches!(classify(429, r#"{"error":"user_limit_exceeded"}"#.into()), Write::Quota));
        assert!(matches!(classify(412, String::new()), Write::ClientRejected));
        assert!(matches!(classify(403, r#"{"error":"insufficient_scope"}"#.into()), Write::ReadOnly));
        assert!(matches!(classify(503, String::new()), Write::Busy(_)));
        assert!(matches!(classify(400, r#"{"error":"wrong_parameter"}"#.into()), Write::Failed(_)));
    }

    #[test]
    fn a_lost_body_is_no_answer_never_an_empty_library() {
        // A 2xx whose body was cut off says nothing about the library.
        assert!(matches!(classify_body(200, Err("decode")), Write::NoAnswer(_)));
        assert!(matches!(classify_body(201, Err("timeout")), Write::NoAnswer(_)));
        // A refusal keeps its meaning without its body.
        assert!(matches!(classify_body(401, Err("decode")), Write::Unauthorized));
        assert!(matches!(classify_body(429, Err("decode")), Write::Busy(d) if d == RATE_RETRY_DELAY));
        assert!(matches!(classify_body(412, Err("decode")), Write::ClientRejected));
        assert!(matches!(classify_body(503, Err("decode")), Write::Busy(_)));
        // A body that really arrived, empty or not, is an answer.
        assert!(matches!(classify_body(200, Ok(String::new())), Write::Reply(_)));
        assert!(matches!(classify_body(429, Ok(r#"{"error":"user_limit_exceeded"}"#.into())), Write::Quota));
    }

    #[test]
    fn not_found_echoes_map_back_to_their_rows() {
        let a = history_entry(
            &SimklTarget::ShowEpisode { ids: ids(&[("imdb", json!("tt1"))]), season: 1, number: 1 },
            Some("2026-01-01T00:00:00Z"),
        );
        let b = history_entry(
            &SimklTarget::ShowEpisode { ids: ids(&[("imdb", json!("tt1"))]), season: 1, number: 2 },
            Some("2026-01-02T00:00:00Z"),
        );
        let c = history_entry(&SimklTarget::Movie { ids: ids(&[("tmdb", json!(603))]) }, None);
        let entries = vec![a.clone(), b, c];
        // A verbatim copy of row a, with a field Simkl adds.
        let mut echo = a.1.clone();
        echo["rating"] = Value::Null;
        let raw = json!({
            "added": { "movies": 1, "episodes": 1, "statuses": [] },
            "not_found": { "movies": [], "shows": [echo], "episodes": [] },
        })
        .to_string();
        let verdicts: Vec<SimklItemStatus> =
            attribute(&entries, &parse_reply(201, raw)).into_iter().map(|v| v.0).collect();
        assert_eq!(
            verdicts,
            vec![SimklItemStatus::NotFound, SimklItemStatus::Added, SimklItemStatus::Added],
        );

        // A stringified numeric id still matches its row.
        let raw = json!({ "not_found": { "movies": [{ "ids": { "tmdb": "603" } }] } }).to_string();
        let verdicts: Vec<SimklItemStatus> =
            attribute(&entries, &parse_reply(201, raw)).into_iter().map(|v| v.0).collect();
        assert_eq!(
            verdicts,
            vec![SimklItemStatus::Added, SimklItemStatus::Added, SimklItemStatus::NotFound],
        );

        let verdicts: Vec<SimklItemStatus> = attribute(&entries, &parse_reply(201, "not json".into()))
            .into_iter()
            .map(|v| v.0)
            .collect();
        assert_eq!(verdicts, vec![SimklItemStatus::Failed; 3]);
    }

    #[test]
    fn watched_at_is_normalised_or_refused() {
        assert_eq!(normalize_watched_at(""), Ok(None));
        assert_eq!(
            normalize_watched_at("2026-07-12T21:04:00.000Z"),
            Ok(Some("2026-07-12T21:04:00Z".to_string())),
        );
        assert_eq!(
            normalize_watched_at("2026-07-12T21:04:00+00:00"),
            Ok(Some("2026-07-12T21:04:00Z".to_string())),
        );
        assert_eq!(normalize_watched_at("2026-07-12T21:04:00+02:00"), Err(()));
        assert_eq!(normalize_watched_at("2026-13-12T21:04:00Z"), Err(()));
        assert_eq!(normalize_watched_at("yesterday"), Err(()));
    }

    #[test]
    fn iso_utc_formats_known_instants() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(946_684_799), "1999-12-31T23:59:59Z");
        assert_eq!(iso_utc(951_868_800), "2000-03-01T00:00:00Z");
        assert_eq!(iso_utc(1_709_210_096), "2024-02-29T12:34:56Z");
        assert_eq!(iso_utc(1_790_283_840), "2026-09-24T21:04:00Z");
    }

    #[test]
    fn scope_check_needs_media_write() {
        assert!(scope_grants_write("media:read media:write"));
        assert!(!scope_grants_write("media:read"));
        assert!(!scope_grants_write(""));
    }

    #[test]
    fn history_item_accepts_both_key_spellings() {
        let camel: SimklHistoryItem = serde_json::from_value(json!({
            "id": "tt1:1:2", "parentId": "tt1", "mediaType": "series", "season": 1,
            "episode": 2, "name": "n", "playedAt": "2026-01-01T00:00:00.000Z",
            "anilistId": null, "anilistEpisode": null,
        }))
        .unwrap();
        let snake: SimklHistoryItem = serde_json::from_value(json!({
            "id": "tt1:1:2", "parent_id": "tt1", "media_type": "series", "season": 1,
            "episode": 2, "name": "n", "played_at": "2026-01-01T00:00:00.000Z",
        }))
        .unwrap();
        for item in [camel, snake] {
            assert_eq!(item.parent_id.as_deref(), Some("tt1"));
            assert_eq!(item.media_type, "series");
            assert_eq!(item.played_at, "2026-01-01T00:00:00.000Z");
        }
    }

    fn library() -> Vec<SimklItem> {
        parse_all_items(
            r#"{
              "shows": [
                {"status":"plantowatch","user_rating":null,"show":{"title":"Charmed","ids":{"simkl":297,"slug":"charmed","imdb":"tt0158552","tvdb":"70626","tmdb":"1981"}}}
              ],
              "anime": [
                {"status":"completed","user_rating":9,"show":{"title":"Cowboy Bebop","ids":{"simkl":37089,"slug":"cowboy-bebop","mal":"1","anidb":"23","anilist":"1"}},"anime_type":"tv","watched_episodes_count":26,"total_episodes_count":26},
                {"status":"watching","user_rating":null,"show":{"title":"Other","ids":{"simkl":5,"tmdb":"1981"}}}
              ],
              "movies": [
                {"status":"completed","user_rating":10,"movie":{"title":"The Godfather","ids":{"simkl":53434,"imdb":"tt0068646","tmdb":"238"}}}
              ]
            }"#,
        )
        .unwrap()
    }

    #[test]
    fn all_items_parse_with_ids_as_strings() {
        let items = library();
        assert_eq!(items.len(), 4);
        let bebop = items.iter().find(|i| i.ids.get("anilist").map(String::as_str) == Some("1")).unwrap();
        assert_eq!((bebop.kind, bebop.status.as_str(), bebop.user_rating), ("anime", "completed", Some(9)));
        assert_eq!(bebop.ids.get("simkl").map(String::as_str), Some("37089"), "the integer simkl id as text");
        assert!(!bebop.ids.contains_key("slug"));
        assert_eq!(parse_all_items("{}"), Some(Vec::new()));
        assert_eq!(parse_all_items(""), Some(Vec::new()));
        assert_eq!(parse_all_items("not json"), None);
    }

    #[test]
    fn list_status_matches_ids_across_string_and_number_forms() {
        let items = library();
        let q = |pairs: &[(&str, Value)]| -> Map<String, Value> { ids(pairs) };
        // A number from the frontend matches Simkl's string.
        let hit = find_list_item(&items, &q(&[("anilist", json!(1))]), None).unwrap();
        assert_eq!(hit.status, "completed");
        let hit = find_list_item(&items, &q(&[("mal", json!("1"))]), None).unwrap();
        assert_eq!(hit.user_rating, Some(9));
        // Any shared key matches, whatever else the query carries.
        let hit = find_list_item(&items, &q(&[("kitsu", json!(999)), ("imdb", json!("tt0158552"))]), None).unwrap();
        assert_eq!(hit.status, "plantowatch");
        // TMDB alone with no kind matches only when unique: 1981 is on two items.
        assert!(find_list_item(&items, &q(&[("tmdb", json!(1981))]), None).is_none());
        assert_eq!(find_list_item(&items, &q(&[("tmdb", json!("238"))]), None).unwrap().kind, "movie");
        assert!(find_list_item(&items, &q(&[("imdb", json!("tt1"))]), None).is_none());
        assert!(find_list_item(&items, &q(&[]), None).is_none());

        let queries = vec![
            SimklStatusQuery { key: "a".into(), kind: None, ids: q(&[("anilist", json!("1"))]), ..Default::default() },
            SimklStatusQuery { key: "b".into(), kind: None, ids: q(&[("imdb", json!("tt404"))]), ..Default::default() },
        ];
        let out = status_results(&items, &queries, false, "cid");
        assert_eq!(out["results"][0], json!({ "key": "a", "status": "completed", "rating": 9 }));
        assert_eq!(out["results"][1], json!({ "key": "b" }));
        // The detail form adds the row's own Simkl id and kind (what the
        // Detail hero rates by) and its episode counts.
        let out = status_results(&items, &queries, true, "cid");
        assert_eq!(out["results"][0]["simkl"], json!("37089"));
        assert_eq!(out["results"][0]["itemKind"], json!("anime"));
        assert_eq!((out["results"][0]["watched"].clone(), out["results"][0]["total"].clone()), (json!(26), json!(26)));
        // ... and the row's simkl.com page (the all-items slug is kept apart
        // from the ids it is matched on).
        assert_eq!(out["results"][0]["url"], json!("https://simkl.com/anime/37089/cowboy-bebop"));
        // A title on no list links through Simkl's redirect by its id.
        assert_eq!(out["results"][1]["key"], json!("b"));
        assert!(out["results"][1].get("status").is_none());
        let url = out["results"][1]["url"].as_str().unwrap();
        assert!(url.starts_with("https://api.simkl.com/redirect?to=simkl&imdb=tt404&client_id=cid&app-name=aura&app-version="), "{url}");
    }

    #[test]
    fn a_detail_query_follows_the_selected_season_cour() {
        use crate::anilist_list::{CourPart, SeasonCour};
        // Slime: Simkl keeps one anime row per cour; the IMDb id is on S1 only.
        let items = parse_all_items(
            r#"{ "anime": [
                {"status":"completed","user_rating":8,"show":{"ids":{"simkl":1,"mal":"37430","anilist":"101280","imdb":"tt9054364"}}},
                {"status":"completed","user_rating":9,"show":{"ids":{"simkl":2,"mal":"39551","anilist":"108511"}}},
                {"status":"watching","user_rating":null,"show":{"ids":{"simkl":3,"mal":"41487"}}}
            ] }"#,
        )
        .unwrap();
        let parts = vec![
            CourPart { offset: 0, anilist_id: Some(108511), mal_id: Some(39551) },
            CourPart { offset: 12, anilist_id: Some(116742), mal_id: Some(41487) },
        ];
        let fribb = |imdb: &str, s: u32, e: Option<u32>| -> (SeasonCour, Option<Vec<CourPart>>) {
            assert_eq!(imdb, "tt9054364");
            match (s, e) {
                (1, _) => (SeasonCour::Cour { anilist: Some(101280), mal: Some(37430) }, None),
                (2, Some(e)) if e > 12 => (SeasonCour::Cour { anilist: Some(116742), mal: Some(41487) }, Some(parts.clone())),
                (2, Some(_)) => (SeasonCour::Cour { anilist: Some(108511), mal: Some(39551) }, Some(parts.clone())),
                (2, None) => (SeasonCour::Unresolved, Some(parts.clone())),
                _ => (SeasonCour::Unresolved, None),
            }
        };
        let q = |season: Option<u32>, episode: Option<u32>| SimklStatusQuery {
            key: "t".into(),
            kind: Some("anime".into()),
            ids: ids(&[("imdb", json!("tt9054364"))]),
            season,
            episode,
        };
        let one = |season: Option<u32>, episode: Option<u32>| {
            status_results_with(&items, &[q(season, episode)], true, true, "cid", fribb)["results"][0].clone()
        };
        // Season 1: its own cour.
        assert_eq!(one(Some(1), Some(3))["simkl"], json!("1"));
        // Season 2 Part 1 and Part 2 (episode = offset + 1 picks a part).
        let p1 = one(Some(2), Some(1));
        assert_eq!((p1["simkl"].clone(), p1["rating"].clone()), (json!("2"), json!(9)));
        assert_eq!(p1["parts"][1], json!({ "offset": 12, "anilistId": 116742, "malId": 41487 }));
        assert_eq!(one(Some(2), Some(13))["simkl"], json!("3"), "matched on the cour's MAL id");
        // A split season with no episode is "Not matched", never S1's IMDb row.
        let none = one(Some(2), None);
        assert_eq!((none.get("simkl"), none["unresolved"].clone()), (None, json!(true)));
        // Not a detail read, or not an anime: unchanged (the IMDb row).
        let plain = status_results_with(&items, &[q(Some(2), None)], false, true, "cid", fribb);
        assert_eq!(plain["results"][0]["status"], json!("completed"));
        assert!(plain["results"][0].get("unresolved").is_none());
        let show = SimklStatusQuery { kind: Some("show".into()), ..q(Some(2), None) };
        assert_eq!(status_results_with(&items, &[show], true, true, "cid", fribb)["results"][0]["simkl"], json!("1"));
        // A title Fribb does not know keeps its ids, unless the query carries
        // the season's exact AniList id past season 1.
        let unknown = |_: &str, _: u32, _: Option<u32>| (SeasonCour::Unknown, None);
        assert_eq!(status_results_with(&items, &[q(Some(2), None)], true, true, "cid", unknown)["results"][0]["simkl"], json!("1"));
        let exact = SimklStatusQuery { ids: ids(&[("imdb", json!("tt9054364")), ("anilist", json!(108511))]), ..q(Some(2), None) };
        assert_eq!(status_results_with(&items, &[exact], true, true, "cid", unknown)["results"][0]["simkl"], json!("2"));
        // The map not loaded yet: past season 1 the IMDb id would name S1's
        // row, so the answer is "not ready" (no row); season 1 and an exact id
        // still answer.
        let early = status_results_with(&items, &[q(Some(2), Some(3))], true, false, "cid", unknown)["results"][0].clone();
        assert_eq!((early.get("simkl"), early["notReady"].clone(), early.get("unresolved")), (None, json!(true), None));
        assert_eq!(status_results_with(&items, &[q(Some(1), Some(3))], true, false, "cid", unknown)["results"][0]["simkl"], json!("1"));
        let exact = SimklStatusQuery { ids: ids(&[("imdb", json!("tt9054364")), ("anilist", json!(108511))]), ..q(Some(2), None) };
        assert_eq!(status_results_with(&items, &[exact], true, false, "cid", unknown)["results"][0]["simkl"], json!("2"));
        // One entry for the whole title: the IMDb id still names it.
        let single = |_: &str, _: u32, _: Option<u32>| (SeasonCour::OneEntry { anilist: Some(5), mal: None }, None);
        assert_eq!(status_results_with(&items, &[q(Some(3), None)], true, true, "cid", single)["results"][0]["simkl"], json!("1"));
        // The wire shape.
        let a: SimklAction = serde_json::from_value(json!({
            "kind": "status", "detail": true,
            "items": [{ "key": "t", "kind": "anime", "ids": { "imdb": "tt9054364" }, "season": 2, "episode": 13 }]
        }))
        .unwrap();
        assert!(matches!(a, SimklAction::Status { ref items, .. } if items[0].season == Some(2) && items[0].episode == Some(13)));
    }

    #[test]
    fn season_counts_come_from_the_watched_counters_reply() {
        let raw = r#"[{"result":true,"simkl":17465,"list":"watching","last_watched_at":"2026-11-02T20:00:00Z",
            "episodes_total":20,"episodes_aired":20,"episodes_to_be_aired":0,"episodes_watched":13,
            "seasons":[{"number":2,"episodes_total":10,"episodes_aired":10,"episodes_to_be_aired":0,"episodes_watched":3},
                       {"number":1,"episodes_total":10,"episodes_aired":10,"episodes_to_be_aired":0,"episodes_watched":10}]}]"#;
        let got = parse_watched_counters(raw).unwrap();
        assert_eq!(got, vec![
            SeasonCount { number: 1, watched: 10, total: Some(10), aired: Some(10) },
            SeasonCount { number: 2, watched: 3, total: Some(10), aired: Some(10) },
        ]);
        assert_eq!(parse_watched_counters(r#"[{"result":"not_found"}]"#), Some(Vec::new()));
        assert_eq!(parse_watched_counters("null"), Some(Vec::new()));
        assert_eq!(parse_watched_counters("[]"), Some(Vec::new()));
        assert_eq!(parse_watched_counters(r#"{"error":"x"}"#), None);
        let a: SimklAction = serde_json::from_value(json!({ "kind": "seasons", "simkl": 17465 })).unwrap();
        assert!(matches!(a, SimklAction::Seasons { ref simkl } if id_text(simkl).as_deref() == Some("17465")));
    }

    #[test]
    fn list_match_uses_every_id_a_row_carries() {
        let items = library();
        let q = |pairs: &[(&str, Value)]| -> Map<String, Value> { ids(pairs) };
        // Bebop carries simkl / mal / anidb / anilist: each one alone finds it.
        for key in [("simkl", json!(37089)), ("anidb", json!(23)), ("mal", json!(1)), ("anilist", json!("1"))] {
            let hit = any_list_item(&items, &q(&[key.clone()]), Some("anime")).unwrap();
            assert_eq!(hit.status, "completed", "{key:?}");
        }
        // A key no row carries finds nothing (and is then never taken for
        // absent: planSync resolves it first).
        assert!(any_list_item(&items, &q(&[("kitsu", json!(1))]), Some("anime")).is_none());
        // tvdb matches too.
        assert_eq!(any_list_item(&items, &q(&[("tvdb", json!(70626))]), Some("show")).unwrap().status, "plantowatch");
        // A key outside the priority list still counts.
        let mut extra = library();
        extra[0].ids.insert("livechart".into(), "77".into());
        assert_eq!(any_list_item(&extra, &q(&[("livechart", json!(77))]), None).unwrap().status, "plantowatch");
    }

    #[test]
    fn conflicting_ids_never_name_one_row_for_a_removal() {
        let items = library();
        let q = |pairs: &[(&str, Value)]| -> Map<String, Value> { ids(pairs) };
        // imdb names Charmed, mal names Bebop: no single row.
        let both = q(&[("imdb", json!("tt0158552")), ("mal", json!(1))]);
        assert!(unique_list_item(&items, &both, Some("show")).is_none());
        // But the never-demote check still sees a row.
        assert!(any_list_item(&items, &both, Some("show")).is_some());
        // Two ids agreeing on one row are fine.
        let agree = q(&[("anidb", json!(23)), ("mal", json!(1))]);
        assert_eq!(unique_list_item(&items, &agree, Some("anime")).unwrap().simkl(), Some("37089"));
    }

    #[test]
    fn tmdb_match_stays_inside_its_namespace() {
        let items = parse_all_items(
            r#"{ "shows": [ {"status":"plantowatch","show":{"title":"Charmed","ids":{"simkl":297,"tmdb":"1981"}}} ] }"#,
        )
        .unwrap();
        let q = |pairs: &[(&str, Value)]| -> Map<String, Value> { ids(pairs) };
        let tmdb = q(&[("tmdb", json!(1981))]);
        // A MOVIE with tmdb 1981 is not the show Charmed.
        assert!(find_list_item(&items, &tmdb, Some("movie")).is_none());
        assert!(unique_list_item(&items, &tmdb, Some("movie")).is_none());
        assert!(any_list_item(&items, &tmdb, Some("movie")).is_none());
        // The show is.
        assert_eq!(find_list_item(&items, &tmdb, Some("show")).unwrap().simkl(), Some("297"));
        // An anime film is a film for TMDB.
        let films = parse_all_items(
            r#"{ "anime": [ {"status":"completed","anime_type":"movie","show":{"title":"F","ids":{"simkl":9,"tmdb":"129"}}} ] }"#,
        )
        .unwrap();
        assert!(films[0].is_film);
        assert!(find_list_item(&films, &q(&[("tmdb", json!(129))]), Some("movie")).is_some());
        assert!(find_list_item(&films, &q(&[("tmdb", json!(129))]), Some("show")).is_none());
    }

    #[test]
    fn anime_tmdb_is_a_tv_id_and_no_kind_never_removes_by_tmdb() {
        // The library holds an unrelated MOVIE with tmdb 1981 on plantowatch.
        let items = parse_all_items(
            r#"{ "movies": [ {"status":"plantowatch","movie":{"title":"M","ids":{"simkl":55,"tmdb":"1981"}}} ] }"#,
        )
        .unwrap();
        let tmdb = ids(&[("tmdb", json!(1981))]);
        // An anime SERIES tmdb id is a TV id: never the movie.
        assert!(unique_list_item(&items, &tmdb, Some("anime")).is_none());
        assert!(any_list_item(&items, &tmdb, Some("anime")).is_none());
        let rm = SimklPlanRemove { key: "k".into(), kind: Some("anime".into()), ids: tmdb.clone(), simkl: None };
        assert_eq!(remove_target(&items, &rm), Err(None));
        // With no kind the namespace is unknown: a destructive match ignores
        // the TMDB id, a status read still takes a unique row.
        assert!(unique_list_item(&items, &tmdb, None).is_none());
        let rm = SimklPlanRemove { key: "k".into(), kind: None, ids: tmdb.clone(), simkl: None };
        assert_eq!(remove_target(&items, &rm), Err(None));
        assert_eq!(find_list_item(&items, &tmdb, None).unwrap().simkl(), Some("55"));
        // The movie itself still removes while plantowatch.
        let rm = SimklPlanRemove { key: "k".into(), kind: Some("movie".into()), ids: tmdb, simkl: None };
        assert_eq!(remove_target(&items, &rm), Ok("55".to_string()));
        // An anime series tmdb id matches an anime series row.
        let shows = parse_all_items(
            r#"{ "anime": [ {"status":"watching","show":{"title":"A","ids":{"simkl":7,"tmdb":"1981"}}} ] }"#,
        )
        .unwrap();
        assert_eq!(any_list_item(&shows, &ids(&[("tmdb", json!(1981))]), Some("anime")).unwrap().simkl(), Some("7"));
    }

    #[test]
    fn remove_target_needs_one_plantowatch_row_with_a_simkl_id() {
        let items = parse_all_items(
            r#"{ "shows": [
                {"status":"completed","show":{"title":"A","ids":{"simkl":1,"imdb":"tt1"}}},
                {"status":"plantowatch","show":{"title":"B","ids":{"imdb":"tt2"}}}
            ] }"#,
        )
        .unwrap();
        let rm = |imdb: &str| SimklPlanRemove { key: "k".into(), kind: Some("show".into()), ids: ids(&[("imdb", json!(imdb))]), simkl: None };
        assert_eq!(remove_target(&items, &rm("tt1")), Err(Some("completed".to_string())));
        assert_eq!(remove_target(&items, &rm("tt2")), Err(Some("plantowatch".to_string())));
        assert_eq!(remove_target(&items, &rm("tt9")), Err(None));
    }

    #[test]
    fn remove_target_keeps_a_plantowatch_row_with_user_data() {
        // Back on Plan to Watch after episodes watched elsewhere, or rated:
        // the removal would delete the whole entry, so it is kept.
        let items = parse_all_items(
            r#"{ "shows": [
                {"status":"plantowatch","watched_episodes_count":3,"total_episodes_count":10,"show":{"ids":{"simkl":1}}},
                {"status":"plantowatch","user_rating":7,"show":{"ids":{"simkl":2}}},
                {"status":"plantowatch","watched_episodes_count":0,"total_episodes_count":10,"show":{"ids":{"simkl":3}}}
            ],
              "movies": [ {"status":"plantowatch","user_rating":6,"movie":{"ids":{"simkl":4}}} ] }"#,
        )
        .unwrap();
        let rm = |simkl: i64| SimklPlanRemove { key: "k".into(), kind: None, ids: ids(&[]), simkl: Some(json!(simkl)) };
        assert_eq!(remove_target(&items, &rm(1)), Err(Some("plantowatch".to_string())));
        assert_eq!(remove_target(&items, &rm(2)), Err(Some("plantowatch".to_string())));
        assert_eq!(remove_target(&items, &rm(4)), Err(Some("plantowatch".to_string())));
        // No episodes watched and no rating: still removable.
        assert_eq!(remove_target(&items, &rm(3)), Ok("3".to_string()));
    }

    #[test]
    fn a_removal_of_an_aura_created_entry_matches_its_simkl_id() {
        // The default all-items row carries no kitsu: the title's own ids
        // name nothing, the Simkl id the add created names the row.
        let items = parse_all_items(
            r#"{ "anime": [
                {"status":"plantowatch","show":{"title":"F","ids":{"simkl":37089,"mal":"52991"}}},
                {"status":"completed","show":{"title":"G","ids":{"simkl":5,"mal":"6"}}}
            ] }"#,
        )
        .unwrap();
        let rm = |simkl: Option<Value>| SimklPlanRemove {
            key: "kitsu:46474".into(),
            kind: Some("anime".into()),
            ids: ids(&[("kitsu", json!(46474))]),
            simkl,
        };
        assert_eq!(remove_target(&items, &rm(None)), Err(None));
        assert_eq!(remove_target(&items, &rm(Some(json!("37089")))), Ok("37089".to_string()));
        assert_eq!(remove_target(&items, &rm(Some(json!(37089)))), Ok("37089".to_string()));
        // Moved off Plan to Watch: kept, with its status (graduated).
        assert_eq!(remove_target(&items, &rm(Some(json!(5)))), Err(Some("completed".to_string())));
        // No row with the id: the entry is gone.
        assert_eq!(remove_target(&items, &rm(Some(json!(99)))), Err(None));
    }

    #[test]
    fn two_adds_for_one_simkl_id_send_once_and_only_one_owns_it() {
        let q = |idx: usize, simkl: u64| -> Queued {
            (idx, "anime", ids(&[("simkl", json!(simkl))]), Recheck::Add(idx))
        };
        let mut to_send = vec![q(0, 37089), q(1, 7), q(2, 37089)];
        let dups = dedupe_adds(&mut to_send);
        assert_eq!(to_send.iter().map(|t| t.0).collect::<Vec<_>>(), vec![0, 1]);
        assert_eq!(dups, vec![(2, 0)]);
        // The duplicate takes the sent add's verdict, never "created".
        assert_eq!(dup_outcome("created"), "exists");
        assert_eq!(dup_outcome("exists"), "exists");
        assert_eq!(dup_outcome("unmatched"), "unmatched");
        assert_eq!(dup_outcome("failed"), "failed");
    }

    #[test]
    fn an_add_without_a_clear_answer_is_rechecked_once() {
        let mut t = Tries::default();
        let none = Write::NoAnswer("network error, timeout".into());
        assert!(answer_unclear(&none, &guard_step(&none, &mut t), false));
        // A server error on the last try, or after one on an earlier try.
        let mut t = Tries { waited: true, refreshed: false };
        let busy5 = classify(503, String::new());
        assert!(answer_unclear(&busy5, &guard_step(&busy5, &mut t), false));
        let mut t = Tries { waited: true, refreshed: false };
        let lock = classify(409, String::new());
        assert!(answer_unclear(&lock, &guard_step(&lock, &mut t), true));
        // A lock both times, a refused write, a reply: clear answers.
        let mut t = Tries { waited: true, refreshed: false };
        assert!(!answer_unclear(&lock, &guard_step(&lock, &mut t), false));
        let refused = classify(400, r#"{"error":"wrong_parameter"}"#.into());
        assert!(!answer_unclear(&refused, &Guard::Final, true));
        let ok = classify(201, "{}".into());
        assert!(!answer_unclear(&ok, &Guard::Final, true));
        // The first 5xx is a Recheck (it re-sends), not the unclear path.
        let mut t = Tries::default();
        assert!(!answer_unclear(&busy5, &guard_step(&busy5, &mut t), false));
    }

    #[test]
    fn guarded_writes_never_resend_without_a_recheck() {
        let lock = || classify(400, r#"{"error":"rate_limit"}"#.into());
        let mut t = Tries::default();
        // The write lock: wait, then re-check (never a blind re-send).
        assert_eq!(guard_step(&lock(), &mut t), Guard::Recheck(LOCK_RETRY_DELAY));
        // Busy again after the one wait: give up on the chunk.
        assert_eq!(guard_step(&lock(), &mut t), Guard::GiveUp);

        let mut t = Tries::default();
        assert_eq!(guard_step(&classify(409, String::new()), &mut t), Guard::Recheck(LOCK_RETRY_DELAY));
        let mut t = Tries::default();
        assert_eq!(guard_step(&classify(503, String::new()), &mut t), Guard::Recheck(SERVER_RETRY_DELAY));
        let mut t = Tries::default();
        assert_eq!(guard_step(&classify(429, String::new()), &mut t), Guard::Recheck(RATE_RETRY_DELAY));

        // A 401 refreshes (then re-checks); a second one signs out.
        let mut t = Tries::default();
        assert_eq!(guard_step(&Write::Unauthorized, &mut t), Guard::Refresh);
        // The refresh does not spend the Busy wait, nor the wait the refresh.
        assert_eq!(guard_step(&lock(), &mut t), Guard::Recheck(LOCK_RETRY_DELAY));
        assert_eq!(guard_step(&Write::Unauthorized, &mut t), Guard::SignOut);

        // Answers that stand.
        let mut t = Tries::default();
        assert_eq!(guard_step(&classify(201, "{}".into()), &mut t), Guard::Final);
        assert_eq!(guard_step(&classify(429, r#"{"error":"user_limit_exceeded"}"#.into()), &mut t), Guard::Final);
        assert_eq!(guard_step(&classify(412, String::new()), &mut t), Guard::Final);
        assert_eq!(guard_step(&classify(400, r#"{"error":"wrong_parameter"}"#.into()), &mut t), Guard::Final);
        assert_eq!(guard_step(&Write::NoAnswer("network error, timeout".into()), &mut t), Guard::Final);
    }

    #[test]
    fn a_remove_held_by_the_write_lock_is_dropped_once_the_other_write_lands() {
        // Before the lock: X is plantowatch, so the removal is queued.
        let before = parse_all_items(
            r#"{ "movies": [ {"status":"plantowatch","movie":{"title":"X","ids":{"simkl":7,"imdb":"tt7"}}} ] }"#,
        )
        .unwrap();
        let rm = SimklPlanRemove { key: "k".into(), kind: Some("movie".into()), ids: ids(&[("imdb", json!("tt7"))]), simkl: None };
        assert_eq!(remove_target(&before, &rm), Ok("7".to_string()));
        // Simkl answers the write lock: another client is moving X.
        let mut t = Tries::default();
        assert!(matches!(guard_step(&classify(400, r#"{"error":"RATE_LIMIT"}"#.into()), &mut t), Guard::Recheck(_)));
        // The re-read after the wait shows X completed: nothing is sent.
        let after = parse_all_items(
            r#"{ "movies": [ {"status":"completed","movie":{"title":"X","ids":{"simkl":7,"imdb":"tt7"}}} ] }"#,
        )
        .unwrap();
        assert_eq!(remove_target(&after, &rm), Err(Some("completed".to_string())));
        // An add held the same way becomes "exists" once the row is there.
        let a = SimklPlanAdd {
            key: "k".into(),
            kind: "movie".into(),
            title: None,
            year: None,
            ids: ids(&[("kitsu", json!(1))]),
            ask: false,
        };
        let sent = ids(&[("simkl", json!(7))]);
        assert!(add_blocker(&before, &a, &ids(&[("simkl", json!(8))])).is_none());
        assert_eq!(add_blocker(&after, &a, &sent).map(|h| h.status.as_str()), Some("completed"));
    }

    #[test]
    fn add_blocker_sees_the_title_or_its_resolved_simkl_id() {
        let items = parse_all_items(
            r#"{ "anime": [ {"status":"completed","show":{"title":"A","ids":{"simkl":42,"mal":"5"}}} ] }"#,
        )
        .unwrap();
        let a = |pairs: &[(&str, Value)]| SimklPlanAdd {
            key: "k".into(),
            kind: "anime".into(),
            title: None,
            year: None,
            ids: ids(pairs),
            ask: false,
        };
        let none = Map::new();
        // The title names the row.
        assert_eq!(add_blocker(&items, &a(&[("mal", json!(5))]), &none).unwrap().status, "completed");
        // A lookup resolved it to a Simkl id the library holds.
        let sent = ids(&[("simkl", json!(42))]);
        assert_eq!(add_blocker(&items, &a(&[("kitsu", json!(9))]), &sent).unwrap().status, "completed");
        // Absent both ways.
        assert!(add_blocker(&items, &a(&[("kitsu", json!(9))]), &ids(&[("simkl", json!(43))])).is_none());
    }

    #[test]
    fn write_ids_keep_known_scalar_keys() {
        let w = write_ids(&ids(&[("imdb", json!("tt1")), ("anilist", json!(5)), ("slug", json!("x")), ("mal", Value::Null)]));
        assert_eq!(w.len(), 2);
        assert!(w.contains_key("imdb") && w.contains_key("anilist"));
    }

    #[test]
    fn add_to_list_verdicts() {
        let items = library();
        let sent = ids(&[("anilist", json!(16498)), ("mal", json!(16498))]);
        let created = json!({ "added": { "shows": [{ "to": "plantowatch", "ids": { "anilist": "16498", "mal": "16498", "simkl": 1 }, "type": "show" }] }, "not_found": { "shows": [] } });
        assert_eq!(add_verdict(&sent, &created, &items), ("created", Some("plantowatch".to_string())));
        let rewritten = json!({ "added": { "shows": [{ "to": "watching", "ids": { "anilist": 16498, "mal": 16498 } }] } });
        assert_eq!(add_verdict(&sent, &rewritten, &items), ("exists", Some("watching".to_string())));
        let missing = json!({ "added": { "shows": [] }, "not_found": { "shows": [{ "to": "plantowatch", "ids": { "anilist": 16498, "mal": 16498 } }] } });
        assert_eq!(add_verdict(&sent, &missing, &items).0, "unmatched");
        // Another item's not_found does not touch this one.
        let other = json!({ "not_found": { "movies": [{ "ids": { "imdb": "tt1" } }] } });
        assert_eq!(add_verdict(&sent, &other, &items).0, "created");
        // The echo names a title the library held as completed: the add moved
        // it, and it is never recorded as created.
        let kitsu = ids(&[("kitsu", json!(1))]);
        let moved = json!({ "added": { "anime": [{ "to": "plantowatch", "ids": { "kitsu": 1, "simkl": 37089 } }] } });
        assert_eq!(add_verdict(&kitsu, &moved, &items), ("exists", Some("completed".to_string())));
        // A created row carries the echo's ids.
        let row = created_row(&sent, "anime", &created);
        assert_eq!((row.kind, row.status.as_str(), row.simkl()), ("anime", "plantowatch", Some("1")));
    }

    #[test]
    fn deltas_merge_by_simkl_id_and_keep_extra_ids() {
        let mut items = library();
        enrich_ids(
            &mut items,
            &parse_all_items(r#"{ "anime": [ {"show":{"ids":{"simkl":37089,"kitsu":"1","imdb":"tt0213338"}}} ] }"#).unwrap(),
        );
        let bebop = find_by_simkl(&items, "37089").unwrap();
        assert_eq!(bebop.ids.get("kitsu").map(String::as_str), Some("1"));
        assert_eq!(bebop.status, "completed", "ids_only rows never touch status");
        // Enriched: the kitsu / imdb query now finds Bebop.
        assert!(any_list_item(&items, &ids(&[("kitsu", json!(1))]), Some("anime")).is_some());

        // A delta row replaces status and rating, keeps the extra ids.
        let delta = parse_all_items(
            r#"{ "anime": [ {"status":"dropped","user_rating":null,"show":{"ids":{"simkl":37089,"mal":"1"}}} ],
                 "movies": [ {"status":"plantowatch","movie":{"ids":{"simkl":1,"imdb":"tt1"}}} ] }"#,
        )
        .unwrap();
        merge_rows(&mut items, delta);
        let bebop = find_by_simkl(&items, "37089").unwrap();
        assert_eq!((bebop.status.as_str(), bebop.user_rating), ("dropped", None));
        assert_eq!(bebop.ids.get("kitsu").map(String::as_str), Some("1"));
        assert_eq!(items.len(), 5, "a new row is added");

        // A removals diff drops what it no longer lists.
        let listed: HashSet<String> = ["297", "37089", "53434", "1"].iter().map(|s| s.to_string()).collect();
        retain_listed(&mut items, &listed);
        assert!(find_by_simkl(&items, "5").is_none());
        assert_eq!(items.len(), 4);
    }

    #[test]
    fn the_full_ratings_list_clears_a_rating_removed_elsewhere() {
        let mut items = parse_all_items(
            r#"{ "shows": [
                {"status":"watching","user_rating":7,"watched_episodes_count":3,"show":{"ids":{"simkl":1,"imdb":"tt1"}}},
                {"status":"plantowatch","user_rating":5,"show":{"ids":{"simkl":2}}},
                {"status":"completed","show":{"ids":{"simkl":3}}},
                {"status":"plantowatch","user_rating":4,"show":{"ids":{"imdb":"tt4"}}}
            ] }"#,
        )
        .unwrap();
        // Simkl 1 was un-rated on simkl.com, 3 newly rated, 9 rated but not in
        // the library; a rated row with no Simkl id is skipped.
        let rated = parse_all_items(
            r#"{ "shows": [
                {"status":"plantowatch","user_rating":8,"show":{"ids":{"simkl":2}}},
                {"status":"dropped","user_rating":6,"show":{"ids":{"simkl":3}}},
                {"status":"completed","user_rating":9,"show":{"ids":{"simkl":9}}},
                {"status":"completed","user_rating":9,"show":{"ids":{"imdb":"tt8"}}}
            ] }"#,
        )
        .unwrap();
        apply_ratings(&mut items, rated);
        let one = find_by_simkl(&items, "1").unwrap();
        assert_eq!((one.user_rating, one.status.as_str(), one.watched), (None, "watching", Some(3)));
        assert_eq!(find_by_simkl(&items, "2").unwrap().user_rating, Some(8));
        let three = find_by_simkl(&items, "3").unwrap();
        assert_eq!((three.user_rating, three.status.as_str()), (Some(6), "completed"), "status is untouched");
        assert_eq!(find_by_simkl(&items, "9").unwrap().user_rating, Some(9));
        // The row without a Simkl id keeps what it had.
        assert_eq!(items.iter().find(|i| i.simkl().is_none()).unwrap().user_rating, Some(4));
        assert_eq!(items.len(), 5);
        // An empty rated set clears every rating it can match.
        apply_ratings(&mut items, Vec::new());
        assert!(items.iter().filter(|i| i.simkl().is_some()).all(|i| i.user_rating.is_none()));
        assert_eq!(items.len(), 5);
    }

    #[test]
    fn activities_buckets_pick_the_delta_calls() {
        let old = json!({ "all": "1", "tv_shows": { "plantowatch": "a", "rated_at": "r", "removed_from_list": "x" }, "anime": {}, "movies": {} });
        // Only a custom list moved: nothing to pull.
        let custom = json!({ "all": "2", "tv_shows": { "plantowatch": "a", "rated_at": "r", "removed_from_list": "x" }, "anime": {}, "movies": {} });
        assert_eq!(moved_buckets(&old, &custom), Moved::default());
        let list = json!({ "all": "2", "tv_shows": { "plantowatch": "b", "rated_at": "r", "removed_from_list": "x" }, "anime": {}, "movies": {} });
        assert_eq!(moved_buckets(&old, &list), Moved { lists: true, rated: false, removed: false });
        let rated = json!({ "all": "2", "tv_shows": { "plantowatch": "a", "rated_at": "s", "removed_from_list": "y" }, "anime": {}, "movies": {} });
        assert_eq!(moved_buckets(&old, &rated), Moved { lists: false, rated: true, removed: true });
        // An unknown shape pulls the watchlist delta rather than miss it.
        assert!(moved_buckets(&old, &json!({ "all": "2" })).lists);
    }

    #[test]
    fn lookups_send_one_id_and_read_the_catalog_answer() {
        let q = resolve_query(&ids(&[("imdb", json!("tt0213338")), ("kitsu", json!(1))]), "show").unwrap();
        assert_eq!(q, vec![("imdb", "tt0213338".to_string())]);
        let q = resolve_query(&ids(&[("imdb", json!("tt0213338")), ("kitsu", json!(1))]), "anime").unwrap();
        assert_eq!(q, vec![("kitsu", "1".to_string())]);
        let q = resolve_query(&ids(&[("tmdb", json!(1981))]), "movie").unwrap();
        assert_eq!(q, vec![("tmdb", "1981".to_string()), ("type", "movie".to_string())]);
        let q = resolve_query(&ids(&[("tmdb", json!(1981))]), "show").unwrap();
        assert_eq!(q[1], ("type", "tv".to_string()));
        assert!(resolve_query(&ids(&[("imdb", json!("nope"))]), "movie").is_none());

        let found = parse_search_reply(r#"[{"type":"anime","title":"x","ids":{"simkl":37089,"slug":"x"}}]"#).unwrap();
        assert_eq!(found, vec![Resolved { simkl: "37089".into(), kind: "anime" }]);
        assert_eq!(parse_search_reply("[]"), Some(Vec::new()));
        assert_eq!(parse_search_reply(r#"{"error":"x"}"#), None);
        let tv = parse_search_reply(r#"[{"type":"tv","ids":{"simkl":"2090"}}]"#).unwrap();
        assert_eq!(tv[0].kind, "show");
        assert_eq!(simkl_json("2090"), json!(2090));
    }

    #[test]
    fn lookup_budget_has_a_burst_and_a_daily_cap() {
        let t0 = Instant::now();
        let mut b = ResolveBudget::new("s", t0);
        for _ in 0..RESOLVE_BURST {
            assert_eq!(b.spend(t0), Spend::Ok);
        }
        assert_eq!(b.spend(t0), Spend::Burst);
        let mut t = t0;
        let mut spent = RESOLVE_BURST;
        while spent < RESOLVE_DAILY {
            t += RESOLVE_BURST_WINDOW;
            for _ in 0..RESOLVE_BURST.min(RESOLVE_DAILY - spent) {
                assert_eq!(b.spend(t), Spend::Ok);
                spent += 1;
            }
        }
        t += RESOLVE_BURST_WINDOW;
        assert_eq!(b.spend(t), Spend::Day);
        assert_eq!(b.spend(t0 + RESOLVE_DAY), Spend::Ok, "a new day");
    }

    #[test]
    fn account_key_follows_the_grant() {
        let tok = |access: &str, refresh: Option<&str>| ScrobbleAuthToken {
            access_token: access.into(),
            refresh_token: refresh.map(String::from),
            expires_at: None,
            username: None,
        };
        // A refresh replaces the access token but keeps the grant.
        assert_eq!(account_key(&tok("a1", Some("r"))), account_key(&tok("a2", Some("r"))));
        assert_ne!(account_key(&tok("a1", Some("r"))), account_key(&tok("a1", Some("other"))));
        assert_eq!(account_key(&tok("a1", None)).len(), 16);
    }

    #[test]
    fn list_actions_deserialize_from_the_frontend_shape() {
        let a: SimklAction = serde_json::from_value(json!({
            "kind": "rate", "item": { "kind": "anime", "ids": { "anilist": 21 } }, "rating": 8
        }))
        .unwrap();
        assert!(matches!(a, SimklAction::Rate { rating: 8, .. }));
        let a: SimklAction = serde_json::from_value(json!({
            "kind": "planSync",
            "add": [
                { "key": "tt1", "kind": "show", "title": "T", "year": 2020, "ids": { "imdb": "tt1" } },
                { "key": "tt3", "kind": "show", "ids": { "imdb": "tt3" }, "ask": true }
            ],
            "remove": [{ "key": "tt2", "kind": "movie", "ids": { "imdb": "tt2" }, "simkl": "37089" }],
            "account": "0123456789abcdef"
        }))
        .unwrap();
        assert!(matches!(
            a,
            SimklAction::PlanSync { ref add, ref remove, ref account }
                if add.len() == 2 && !add[0].ask && add[1].ask && remove.len() == 1
                    && remove[0].simkl == Some(json!("37089"))
                    && account.as_deref() == Some("0123456789abcdef")
        ));
        // Records from before the account binding send no account.
        let a: SimklAction = serde_json::from_value(json!({ "kind": "planSync", "add": [] })).unwrap();
        assert!(matches!(a, SimklAction::PlanSync { account: None, .. }));
        let a: SimklAction = serde_json::from_value(json!({ "kind": "status", "items": [{ "key": "k", "ids": {} }] })).unwrap();
        assert!(matches!(a, SimklAction::Status { ref items, detail: false, .. } if items.len() == 1));
        let a: SimklAction =
            serde_json::from_value(json!({ "kind": "status", "items": [], "detail": true })).unwrap();
        assert!(matches!(a, SimklAction::Status { detail: true, .. }));
    }

    #[test]
    fn import_lists_action_deserializes() {
        let a: SimklAction = serde_json::from_value(json!({ "kind": "importLists" })).unwrap();
        assert!(matches!(a, SimklAction::ImportLists));
    }

    #[test]
    fn import_rows_parse_the_default_summary() {
        let raw = r#"{
          "anime": [
            { "status": "watching", "anime_type": "TV",
              "show": { "title": " Frieren ", "year": 2023, "poster": "14/1415dd7b5e6b0f1a9",
                        "ids": { "simkl": 2135321, "slug": "frieren", "mal": "52991" } } },
            { "status": "watching", "anime_type": "movie",
              "show": { "title": "A Film", "year": "2019", "poster": "../evil",
                        "ids": { "simkl": "77", "imdb": "tt1234567/" } } },
            { "status": "plantowatch", "show": { "title": "Wrong bucket", "ids": { "simkl": 5 } } },
            { "status": "watching", "show": { "title": "No simkl id", "ids": { "mal": 1 } } }
          ],
          "shows": [ { "status": "watching", "show": { "title": "Not this key", "ids": { "simkl": 9 } } } ]
        }"#;
        let rows = parse_import_rows(raw, "anime", "watching").unwrap();
        assert_eq!(rows.len(), 2);
        let f = &rows[0];
        assert_eq!(f.kind, "anime");
        assert_eq!(f.status, "watching");
        assert_eq!(f.title, "Frieren");
        assert_eq!(f.year, Some(2023));
        assert_eq!(f.poster.as_deref(), Some("https://simkl.in/posters/14/1415dd7b5e6b0f1a9_m.jpg"));
        assert_eq!(f.ids.simkl, 2135321);
        assert_eq!(f.ids.mal, Some(52991));
        assert_eq!(f.ids.imdb, None);
        assert_eq!(f.anime_type.as_deref(), Some("tv"));
        let m = &rows[1];
        assert_eq!(m.year, Some(2019));
        assert_eq!(m.poster, None, "a path that climbs is dropped");
        assert_eq!(m.ids.imdb.as_deref(), Some("tt1234567"));
        assert_eq!(m.anime_type.as_deref(), Some("movie"));
    }

    #[test]
    fn import_rows_tolerate_empty_and_reject_garbage() {
        assert_eq!(parse_import_rows("{}", "movie", "plantowatch"), Some(Vec::new()));
        assert_eq!(parse_import_rows("", "movie", "plantowatch"), Some(Vec::new()));
        assert_eq!(parse_import_rows("null", "show", "watching"), Some(Vec::new()));
        assert_eq!(parse_import_rows("not json", "show", "watching"), None);
        assert_eq!(parse_import_rows(r#"{"movies": 3}"#, "movie", "plantowatch"), None);
    }

    #[test]
    fn import_rows_take_movies_and_drop_anime_type_off_anime() {
        let raw = r#"{ "movies": [ { "status": "plantowatch", "anime_type": "movie",
            "movie": { "title": "Dune", "year": 2021, "poster": "a/b_c-d",
                       "ids": { "simkl": 1, "imdb": "tt1160419", "tmdb": "438631" } } } ] }"#;
        let rows = parse_import_rows(raw, "movie", "plantowatch").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].ids.tmdb, Some(438631));
        assert_eq!(rows[0].ids.imdb.as_deref(), Some("tt1160419"));
        assert_eq!(rows[0].anime_type, None);
        assert_eq!(rows[0].poster.as_deref(), Some("https://simkl.in/posters/a/b_c-d_m.jpg"));
        let out = serde_json::to_value(&rows[0]).unwrap();
        assert_eq!(out["ids"]["simkl"], json!(1));
        assert!(out.get("animeType").is_none());
    }

    #[test]
    fn import_ids_merge_on_the_simkl_id_and_keep_what_is_there() {
        let raw = r#"{ "shows": [ { "status": "plantowatch",
            "show": { "title": "Show", "ids": { "simkl": 42, "imdb": "tt0000001" } } } ] }"#;
        let mut rows = parse_import_rows(raw, "show", "plantowatch").unwrap();
        let id_rows = parse_all_items(r#"{ "shows": [
            { "show": { "ids": { "simkl": 42, "imdb": "tt9999999", "tmdb": 7, "kitsu": "3", "anilist": 4 } } },
            { "show": { "ids": { "simkl": 43, "mal": 8 } } } ] }"#).unwrap();
        merge_import_ids(&mut rows, &id_rows);
        let ids = &rows[0].ids;
        assert_eq!(ids.imdb.as_deref(), Some("tt0000001"), "the row's own imdb stays");
        assert_eq!(ids.tmdb, Some(7));
        assert_eq!(ids.kitsu, Some(3));
        assert_eq!(ids.anilist, Some(4));
        assert_eq!(ids.mal, None);
    }

    #[test]
    fn poster_paths_are_validated() {
        assert_eq!(poster_url("12/abc"), Some("https://simkl.in/posters/12/abc_m.jpg".to_string()));
        assert_eq!(poster_url("/12/abc"), None);
        assert_eq!(poster_url("https://evil.example/x"), None);
        assert_eq!(poster_url("12/a b"), None);
        assert_eq!(poster_url(""), None);
    }

    #[test]
    fn page_urls_follow_simkls_link_back_rules() {
        assert_eq!(simkl_page_url("movie", "53536", Some("x")).unwrap(), "https://simkl.com/movies/53536/x");
        assert_eq!(simkl_page_url("show", "17465", Some("game-of-thrones")).unwrap(), "https://simkl.com/tv/17465/game-of-thrones");
        assert_eq!(simkl_page_url("anime", "38636", Some("One-Piece")).unwrap(), "https://simkl.com/anime/38636/one-piece");
        // No slug (or an unsafe one): the bare id, trailing slash.
        assert_eq!(simkl_page_url("movie", "53536", None).unwrap(), "https://simkl.com/movies/53536/");
        assert_eq!(simkl_page_url("show", "1", Some("a/../b")).unwrap(), "https://simkl.com/tv/1/");
        assert_eq!(simkl_page_url("show", "1", Some("a b?c")).unwrap(), "https://simkl.com/tv/1/");
        // Only a numeric Simkl id makes a path.
        assert_eq!(simkl_page_url("show", "abc", None), None);
        assert_eq!(simkl_page_url("show", "", None), None);
    }

    #[test]
    fn the_snapshot_keeps_the_slug_beside_the_ids() {
        let mut items = parse_all_items(
            r#"{ "shows": [{"status":"watching","show":{"ids":{"simkl":17465,"slug":"game-of-thrones","imdb":"tt0944947"}}}] }"#,
        )
        .unwrap();
        assert_eq!(items[0].slug.as_deref(), Some("game-of-thrones"));
        assert!(!items[0].ids.contains_key("slug"));
        // A delta row without a slug keeps the one the row had.
        let delta = parse_all_items(r#"{ "shows": [{"status":"completed","show":{"ids":{"simkl":17465}}}] }"#).unwrap();
        merge_rows(&mut items, delta);
        assert_eq!((items[0].status.as_str(), items[0].slug.as_deref()), ("completed", Some("game-of-thrones")));
        // An ids_only pull fills a missing slug.
        let mut bare = parse_all_items(r#"{ "anime": [{"status":"watching","show":{"ids":{"simkl":5}}}] }"#).unwrap();
        let ids_only = parse_all_items(r#"{ "anime": [{"show":{"ids":{"simkl":5,"slug":"frieren","mal":"52991"}}}] }"#).unwrap();
        enrich_ids(&mut bare, &ids_only);
        assert_eq!((bare[0].slug.as_deref(), bare[0].ids.get("mal").map(String::as_str)), (Some("frieren"), Some("52991")));
    }

    #[test]
    fn rows_without_the_ids_only_ids_never_prove_a_title_absent() {
        // The docs' default anime row: no kitsu, no imdb.
        let mut items = parse_all_items(
            r#"{ "anime": [{"status":"completed","show":{"ids":{"simkl":5,"mal":"1","anidb":"23","anilist":"1"}}}] }"#,
        )
        .unwrap();
        let kitsu = ids(&[("kitsu", json!(1))]);
        assert!(find_list_item(&items, &kitsu, Some("anime")).is_none());
        assert!(!default_row_names("anime", &kitsu));
        assert!(!default_row_names("movie", &kitsu));
        assert!(!default_row_names("anime", &ids(&[("imdb", json!("tt1"))])));
        // An id the default row carries settles it.
        assert!(default_row_names("anime", &ids(&[("imdb", json!("tt1")), ("anilist", json!(1))])));
        assert!(default_row_names("show", &ids(&[("imdb", json!("tt1"))])));
        assert!(default_row_names("movie", &ids(&[("tmdb", json!(1))])));
        // The retried pull brings the missing ids in.
        let id_rows = parse_all_items(r#"{ "anime": [{"show":{"ids":{"simkl":5,"kitsu":"1"}}}] }"#).unwrap();
        enrich_ids(&mut items, &id_rows);
        assert_eq!(find_list_item(&items, &kitsu, Some("anime")).map(|i| i.status.as_str()), Some("completed"));
    }

    #[test]
    fn a_failing_ids_only_read_is_retried_at_once_then_backs_off() {
        let first = IdsShort::after(None);
        assert!(first.due());
        let second = IdsShort::after(Some(first));
        assert!(!second.due());
        let mins = |n| ids_retry_gap(n).as_secs() / 60;
        assert_eq!([mins(1), mins(2), mins(3), mins(4), mins(5), mins(u32::MAX)], [0, 10, 20, 30, 30, 30]);
        // Last: the rest needs no old instant, so it runs on a fresh boot too.
        let long_ago = backdated!(600);
        assert!(IdsShort { fails: 2, tried: long_ago }.due());
    }

    #[test]
    fn an_unlisted_title_links_by_one_id_or_a_cached_lookup() {
        let none = |_: &str| None;
        // Anime ids first for an anime, so an IMDb id never picks another cour.
        let anime = ids(&[("imdb", json!("tt9054364")), ("mal", json!(41487)), ("anilist", json!("116742"))]);
        let url = unlisted_url("cid", &anime, "anime", none).unwrap();
        assert!(url.starts_with("https://api.simkl.com/redirect?to=simkl&mal=41487&client_id=cid&app-name=aura&app-version="), "{url}");
        assert!(!url.contains("imdb"), "{url}");
        // IMDb first otherwise; TMDB carries its type.
        let show = ids(&[("tmdb", json!(1399)), ("imdb", json!("tt0944947"))]);
        assert!(unlisted_url("cid", &show, "show", none).unwrap().contains("to=simkl&imdb=tt0944947&"));
        let film = ids(&[("tmdb", json!(27205))]);
        assert!(unlisted_url("cid", &film, "movie", none).unwrap().contains("to=simkl&tmdb=27205&type=movie&"));
        // A Simkl id the title carries is its page.
        let own = ids(&[("simkl", json!(37089)), ("imdb", json!("tt0213338"))]);
        assert_eq!(unlisted_url("cid", &own, "anime", none).unwrap(), "https://simkl.com/anime/37089/");
        // An earlier lookup that named exactly one Simkl id: its page, no redirect.
        let one = |k: &str| {
            assert_eq!(k, "mal=41487");
            Some(vec![Resolved { simkl: "1906".into(), kind: "anime" }])
        };
        assert_eq!(unlisted_url("cid", &anime, "anime", one).unwrap(), "https://simkl.com/anime/1906/");
        let two = |_: &str| Some(vec![Resolved { simkl: "1".into(), kind: "show" }, Resolved { simkl: "2".into(), kind: "anime" }]);
        assert!(unlisted_url("cid", &anime, "anime", two).unwrap().starts_with("https://api.simkl.com/redirect?"));
        // No id Simkl takes, or a build with no client_id: no link.
        assert_eq!(unlisted_url("cid", &ids(&[("imdb", json!("x1"))]), "show", none), None);
        assert_eq!(unlisted_url("", &show, "show", none), None);
    }

    #[test]
    fn an_explicit_add_names_one_id_and_a_valid_status() {
        let anime = ids(&[("imdb", json!("tt9054364")), ("anilist", json!(116742)), ("mal", json!("41487"))]);
        let (bucket, sent) = add_request("anime", &anime, "hold").unwrap();
        assert_eq!(bucket, "anime");
        assert_eq!(Value::Object(sent.clone()), json!({ "mal": "41487" }));
        assert_eq!(add_body(bucket, &sent, "hold"), json!({ "anime": [{ "to": "hold", "ids": { "mal": "41487" } }] }));
        // A Simkl id wins, sent alone as the integer the docs show.
        let (_, sent) = add_request("show", &ids(&[("simkl", json!("17465")), ("imdb", json!("tt0944947"))]), "watching").unwrap();
        assert_eq!(Value::Object(sent), json!({ "simkl": 17465 }));
        // TMDB goes without the lookup's `type` (the bucket says it).
        let (bucket, sent) = add_request("movie", &ids(&[("tmdb", json!(27205))]), "completed").unwrap();
        assert_eq!((bucket, Value::Object(sent)), ("movies", json!({ "tmdb": "27205" })));
        // Movies skip watching and hold; unknown statuses and kinds refused.
        assert_eq!(add_request("movie", &ids(&[("imdb", json!("tt1375666"))]), "watching"), Err("invalid_status"));
        assert_eq!(add_request("movie", &ids(&[("imdb", json!("tt1375666"))]), "hold"), Err("invalid_status"));
        assert_eq!(add_request("show", &ids(&[("imdb", json!("tt1"))]), "plan_to_watch"), Err("invalid_status"));
        assert_eq!(add_request("episode", &ids(&[("imdb", json!("tt1"))]), "completed"), Err("unmatched"));
        assert_eq!(add_request("show", &ids(&[("imdb", json!("nope"))]), "completed"), Err("unmatched"));
        for s in ADD_STATUSES {
            assert!(add_request("show", &ids(&[("imdb", json!("tt0944947"))]), s).is_ok(), "{s}");
        }
    }

    #[test]
    fn an_explicit_add_reads_its_row_from_the_echo() {
        let sent = ids(&[("mal", json!("41487"))]);
        let reply = json!({
            "added": { "movies": [], "shows": [
                { "to": "completed", "ids": { "simkl": 1906, "slug": "tensura-2-part-2", "mal": "41487" }, "type": "show", "anime_type": "tv" }
            ] },
            "not_found": { "movies": [], "shows": [] }
        });
        let row = added_row(&sent, "anime", "completed", &reply);
        assert_eq!((row.kind, row.status.as_str(), row.simkl()), ("anime", "completed", Some("1906")));
        assert_eq!(row.slug.as_deref(), Some("tensura-2-part-2"));
        // Simkl may file it elsewhere: the echo's `to` is what the row shows.
        let moved = json!({ "added": { "shows": [{ "to": "watching", "ids": { "simkl": 1906, "mal": "41487" } }] } });
        assert_eq!(added_row(&sent, "anime", "completed", &moved).status, "watching");
        // No echo: the status asked for, no Simkl id (the caller marks stale).
        let bare = added_row(&sent, "anime", "hold", &json!({ "added": {} }));
        assert_eq!((bare.status.as_str(), bare.simkl()), ("hold", None));
    }

    #[test]
    fn the_add_action_deserializes() {
        let a: SimklAction = serde_json::from_value(json!({
            "kind": "add", "status": "plantowatch",
            "item": { "kind": "anime", "ids": { "imdb": "tt9054364" }, "season": 2, "episode": 13 }
        }))
        .unwrap();
        match a {
            SimklAction::Add { item, status } => {
                assert_eq!((status.as_str(), item.kind.as_deref(), item.season, item.episode), ("plantowatch", Some("anime"), Some(2), Some(13)));
                assert_eq!(item.key, "");
            }
            _ => panic!("add"),
        }
    }

    #[test]
    fn status_force_deserializes() {
        let a: SimklAction = serde_json::from_value(json!({ "kind": "status", "items": [], "force": true })).unwrap();
        assert!(matches!(a, SimklAction::Status { force: true, .. }));
        let a: SimklAction = serde_json::from_value(json!({ "kind": "status", "items": [] })).unwrap();
        assert!(matches!(a, SimklAction::Status { force: false, .. }));
        assert_eq!(FORCED_MIN_GAP, Duration::from_secs(30));
    }

    #[test]
    fn forced_read_floors_against_the_last_attempt() {
        let s = Duration::from_secs;
        // A failed attempt (newer than the last successful check, or no
        // snapshot at all) inside the floor: floored.
        assert!(within_attempt_floor(FORCED_MIN_GAP, Some(s(1)), Some(s(60))));
        assert!(within_attempt_floor(FORCED_MIN_GAP, Some(s(1)), None));
        // Past the floor, or no attempt yet: asks.
        assert!(within_attempt_floor(FORCED_MIN_GAP, Some(s(29)), Some(s(60))));
        assert!(!within_attempt_floor(FORCED_MIN_GAP, Some(s(30)), Some(s(60))));
        assert!(!within_attempt_floor(FORCED_MIN_GAP, None, Some(s(60))));
        assert!(!within_attempt_floor(FORCED_MIN_GAP, None, None));
        // The last attempt succeeded (the check is newer than it): asks.
        assert!(!within_attempt_floor(FORCED_MIN_GAP, Some(s(3)), Some(s(2))));
        // An unforced or write-path read keeps its own gap.
        assert!(!within_attempt_floor(ACTIVITIES_MIN_GAP, Some(s(1)), Some(s(60))));
        assert!(!within_attempt_floor(WRITE_FRESH, Some(s(1)), None));
    }

    #[test]
    fn unforced_rows_reads_ask_nothing_just_after_a_failure() {
        let s = Duration::from_secs;
        let gap = |attempt, checked| within_failed_rows_gap(ReadFor::Rows, ACTIVITIES_MIN_GAP, attempt, checked);
        assert!(gap(Some(s(1)), Some(s(600))));
        assert!(gap(Some(s(119)), None));
        // The window ran out, nothing was tried, or the last attempt worked.
        assert!(!gap(Some(s(120)), Some(s(600))));
        assert!(!gap(None, Some(s(600))));
        assert!(!gap(Some(s(3)), Some(s(2))));
        // The scheduler's forced retry and a write decision are not held.
        assert!(!within_failed_rows_gap(ReadFor::Rows, FORCED_MIN_GAP, Some(s(60)), Some(s(600))));
        assert!(!within_failed_rows_gap(ReadFor::Write, WRITE_FRESH, Some(s(1)), Some(s(600))));
    }

    #[test]
    fn a_read_just_after_a_failure_answers_from_the_snapshot_without_asking() {
        let scope = "test-failed-rows-gap";
        let mut token = ScrobbleAuthToken {
            access_token: "a".into(),
            refresh_token: Some("r".into()),
            expires_at: None,
            username: None,
        };
        let account = account_key(&token);
        let old = backdated!(600);
        let snap = |stale| ListSnapshot {
            scope: scope.to_string(),
            account: account.clone(),
            activities: json!({}),
            items: Arc::new(Vec::new()),
            checked: old,
            checked_wall_ms: 7,
            stale,
            ids_short: None,
        };
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        note_activities_attempt(scope);
        let mut ask = |g: &mut Vec<ListSnapshot>| {
            rt.block_on(refresh_snapshot(g, "cid", scope, &account, &mut token, ACTIVITIES_MIN_GAP, ReadFor::Rows))
        };
        // The last rows keep their old check time; a stale snapshot (a write
        // it could not patch) and no snapshot at all answer `failed`.
        assert!(matches!(ask(&mut vec![snap(false)]), Ok((_, 7))));
        assert!(matches!(ask(&mut vec![snap(true)]), Err(ListFail::Failed)));
        std::thread::sleep(Duration::from_millis(20));
        assert!(matches!(ask(&mut Vec::new()), Err(ListFail::Failed)));
        // Not an attempt: the window still runs from the failure.
        assert!(since_activities_attempt(scope).is_some_and(|d| d >= Duration::from_millis(20)));
        forget_activities_attempt(scope);
    }

    #[test]
    fn the_read_that_meets_the_limit_keeps_the_rows_held() {
        let rows = || Some((Arc::new(Vec::<SimklItem>::new()), 7_u64));
        assert!(matches!(held_rows_on_quota(Err(ListFail::Quota), ReadFor::Rows, rows()), Ok((_, 7))));
        // A write decision, or nothing held: refused.
        assert!(matches!(held_rows_on_quota(Err(ListFail::Quota), ReadFor::Write, rows()), Err(ListFail::Quota)));
        assert!(matches!(held_rows_on_quota(Err(ListFail::Quota), ReadFor::Rows, None), Err(ListFail::Quota)));
        // A failure is never dressed up as an answer.
        assert!(matches!(held_rows_on_quota(Err(ListFail::Failed), ReadFor::Rows, rows()), Err(ListFail::Failed)));
        let fresh = Ok((Arc::new(Vec::new()), 9));
        assert!(matches!(held_rows_on_quota(fresh, ReadFor::Rows, rows()), Ok((_, 9))));
    }

    #[test]
    fn activities_day_counter_resets_on_a_new_day() {
        let mut state = (10_i64, 399_u32);
        assert_eq!(bump_activities_day(&mut state, 10), 400);
        assert_eq!(bump_activities_day(&mut state, 10), 401);
        assert_eq!(bump_activities_day(&mut state, 11), 1);
        assert_eq!(state, (11, 1));
    }

    #[test]
    fn latest_cour_never_depends_on_the_row_order() {
        let latest = |raw: [&str; 3]| {
            let mut picked = HashSet::new();
            for order in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
                let rows = order.map(|n| format!(r#"{{"status":"completed","show":{{"ids":{}}}}}"#, raw[n])).join(",");
                let items = parse_all_items(&format!(r#"{{ "anime": [{rows}] }}"#)).unwrap();
                picked.insert(pick_latest_cour(&items, &[0, 1, 2]).unwrap().ids.clone());
            }
            assert_eq!(picked.len(), 1, "{picked:?}");
            picked.into_iter().next().unwrap()
        };
        // Pair by pair A beats C (AniList), C beats B and B beats A (MAL): only
        // the MAL ids compare all three.
        let pick = latest([
            r#"{"simkl":3,"anilist":"100","mal":"50"}"#,
            r#"{"simkl":2,"mal":"60"}"#,
            r#"{"simkl":1,"anilist":"90","mal":"70"}"#,
        ]);
        assert_eq!(pick["simkl"], "1");
        // No database id on all three: Simkl's own.
        let pick = latest([
            r#"{"simkl":1,"anilist":"100","mal":"50"}"#,
            r#"{"simkl":2,"mal":"60"}"#,
            r#"{"simkl":3,"anilist":"90"}"#,
        ]);
        assert_eq!(pick["simkl"], "3");
        // The first shared id ties: the next one decides.
        let pick = latest([
            r#"{"simkl":1,"anilist":"100"}"#,
            r#"{"simkl":2,"anilist":"100"}"#,
            r#"{"simkl":3,"anilist":"90"}"#,
        ]);
        assert_eq!(pick["simkl"], "2");
        // No shared id at all (a row without its Simkl id): still one answer.
        latest([r#"{"anilist":"100"}"#, r#"{"mal":"60"}"#, r#"{"anilist":"90","mal":"70"}"#]);
    }

    #[test]
    fn latest_cour_prefers_watching_then_newest_id() {
        let items = parse_all_items(
            r#"{ "anime": [
                {"status":"completed","show":{"ids":{"simkl":1,"anilist":"100","imdb":"tt1"}}},
                {"status":"watching","show":{"ids":{"simkl":2,"anilist":"200","imdb":"tt1"}}},
                {"status":"completed","show":{"ids":{"simkl":3,"anilist":"300","imdb":"tt1"}}}
            ] }"#,
        )
        .unwrap();
        assert_eq!(pick_latest_cour(&items, &[0, 1, 2]).and_then(|i| i.ids.get("anilist").cloned()), Some("200".into()));
        let done = parse_all_items(
            r#"{ "anime": [
                {"status":"completed","show":{"ids":{"simkl":1,"anilist":"100","imdb":"tt1"}}},
                {"status":"completed","show":{"ids":{"simkl":2,"anilist":"200","imdb":"tt1"}}},
                {"status":"completed","show":{"ids":{"simkl":3,"anilist":"300","imdb":"tt1"}}}
            ] }"#,
        )
        .unwrap();
        assert_eq!(pick_latest_cour(&done, &[0, 1, 2]).and_then(|i| i.ids.get("anilist").cloned()), Some("300".into()));
        // No anilist id: the greatest MAL id breaks the tie.
        let mal = parse_all_items(
            r#"{ "anime": [
                {"status":"hold","show":{"ids":{"simkl":1,"mal":"9","imdb":"tt1"}}},
                {"status":"hold","show":{"ids":{"simkl":2,"mal":"40","imdb":"tt1"}}}
            ] }"#,
        )
        .unwrap();
        assert_eq!(pick_latest_cour(&mal, &[0, 1]).and_then(|i| i.simkl()), Some("2"));
        // A newer cour with no AniList id (MAL only) is not outranked by an
        // older one that has both: the MAL ids decide, in either order.
        let mixed = parse_all_items(
            r#"{ "anime": [
                {"status":"completed","show":{"ids":{"simkl":10,"anilist":"20","mal":"20","imdb":"tt1"}}},
                {"status":"completed","show":{"ids":{"simkl":11,"mal":"52000","imdb":"tt1"}}}
            ] }"#,
        )
        .unwrap();
        assert_eq!(pick_latest_cour(&mixed, &[0, 1]).and_then(|i| i.simkl()), Some("11"));
        assert_eq!(pick_latest_cour(&mixed, &[1, 0]).and_then(|i| i.simkl()), Some("11"));
        // No id in common but Simkl's own: the newer Simkl row.
        let apart = parse_all_items(
            r#"{ "anime": [
                {"status":"hold","show":{"ids":{"simkl":30,"anilist":"500","imdb":"tt1"}}},
                {"status":"hold","show":{"ids":{"simkl":31,"mal":"900","imdb":"tt1"}}}
            ] }"#,
        )
        .unwrap();
        assert_eq!(pick_latest_cour(&apart, &[0, 1]).and_then(|i| i.simkl()), Some("31"));
        assert_eq!(pick_latest_cour(&apart, &[1, 0]).and_then(|i| i.simkl()), Some("31"));
        assert!(pick_latest_cour(&items, &[]).is_none());
        // Through status_results: a no-season anime query now names the row.
        let q = |season: Option<u32>| SimklStatusQuery {
            key: "t".into(),
            kind: Some("anime".into()),
            ids: ids(&[("imdb", json!("tt1"))]),
            season,
            episode: None,
        };
        let r = status_results_with(&items, &[q(None)], true, true, "cid", |_: &str, _: u32, _: Option<u32>| {
            (crate::anilist_list::SeasonCour::Unknown, None)
        });
        assert_eq!((r["results"][0]["status"].clone(), r["results"][0]["simkl"].clone()), (json!("watching"), json!("2")));
        // Marked as a guess, so the AniList score mirror never writes to it.
        assert_eq!(r["results"][0]["latestCour"], json!(true));
        // A query whose ids name one row is that row, unmarked.
        let one = SimklStatusQuery { ids: ids(&[("anilist", json!("100"))]), ..q(None) };
        let r = status_results_with(&items, &[one], true, true, "cid", |_: &str, _: u32, _: Option<u32>| {
            (crate::anilist_list::SeasonCour::Unknown, None)
        });
        assert_eq!((r["results"][0]["simkl"].clone(), r["results"][0].get("latestCour")), (json!("1"), None));
        let plain = status_results_with(&items, &[q(None)], false, true, "cid", |_: &str, _: u32, _: Option<u32>| {
            (crate::anilist_list::SeasonCour::Unknown, None)
        });
        assert_eq!(plain["results"][0]["status"], json!("watching"));
        // A show query keeps "no row" for a shared id.
        let show = SimklStatusQuery { kind: Some("show".into()), ..q(None) };
        let r = status_results_with(&items, &[show], false, true, "cid", |_: &str, _: u32, _: Option<u32>| {
            (crate::anilist_list::SeasonCour::Unknown, None)
        });
        assert!(r["results"][0].get("status").is_none());
        // A query WITH a season keeps the season rule (Unknown past S1 with no
        // exact id and the map loaded: no row).
        let r = status_results_with(&items, &[q(Some(2))], true, true, "cid", |_: &str, _: u32, _: Option<u32>| {
            (crate::anilist_list::SeasonCour::Unknown, None)
        });
        assert!(r["results"][0].get("status").is_none());
    }

    #[test]
    fn title_read_takes_latest_cour_when_imdb_sits_on_one_row() {
        // Three cours; the IMDb id is on season 1's row only (Simkl's usual
        // shape). S1 completed, S3 watching.
        let items = parse_all_items(
            r#"{ "anime": [
                {"status":"completed","show":{"ids":{"simkl":1,"anilist":"100","mal":"10","imdb":"tt1234567"}}},
                {"status":"watching","show":{"ids":{"simkl":3,"anilist":"300","mal":"30"}}},
                {"status":"completed","show":{"ids":{"simkl":9,"anilist":"900"}}}
            ] }"#,
        )
        .unwrap();
        let unknown = |_: &str, _: u32, _: Option<u32>| (crate::anilist_list::SeasonCour::Unknown, None);
        let cours = |imdb: &str| {
            if imdb == "tt1234567" {
                vec![(Some(100), Some(10)), (Some(200), Some(20)), (Some(300), Some(30))]
            } else {
                Vec::new()
            }
        };
        let q = || SimklStatusQuery {
            key: "t".into(),
            kind: Some("anime".into()),
            ids: ids(&[("imdb", json!("tt1234567"))]),
            season: None,
            episode: None,
        };
        let r = status_results_full(&items, &[q()], true, true, "cid", unknown, cours);
        let row = &r["results"][0];
        assert_eq!((row["status"].clone(), row["simkl"].clone()), (json!("watching"), json!("3")));
        assert_eq!(row["latestCour"], json!(true));
        // Only a later cour listed (no row carries the IMDb id): still shown.
        let later = parse_all_items(
            r#"{ "anime": [
                {"status":"plantowatch","show":{"ids":{"simkl":3,"mal":"30"}}}
            ] }"#,
        )
        .unwrap();
        let r = status_results_full(&later, &[q()], true, true, "cid", unknown, cours);
        assert_eq!((r["results"][0]["status"].clone(), r["results"][0]["simkl"].clone()), (json!("plantowatch"), json!("3")));
        // The map not loaded (no cours known): the old unique IMDb match.
        let r = status_results_full(&items, &[q()], true, true, "cid", unknown, |_: &str| Vec::new());
        assert_eq!((r["results"][0]["simkl"].clone(), r["results"][0].get("latestCour")), (json!("1"), None));
        // One cour in the map: the unique match, unmarked.
        let r = status_results_full(&items, &[q()], true, true, "cid", unknown, |_: &str| vec![(Some(100), Some(10))]);
        assert_eq!((r["results"][0]["simkl"].clone(), r["results"][0].get("latestCour")), (json!("1"), None));
        // A query naming its cour (the score mirror's exact AniList id) is that row.
        let exact = SimklStatusQuery { ids: ids(&[("imdb", json!("tt1234567")), ("anilist", json!("100"))]), ..q() };
        let r = status_results_full(&items, &[exact], true, true, "cid", unknown, cours);
        assert_eq!((r["results"][0]["simkl"].clone(), r["results"][0].get("latestCour")), (json!("1"), None));
        // Not a detail read, a season read or a show: untouched.
        let r = status_results_full(&items, &[q()], false, true, "cid", unknown, cours);
        assert_eq!(r["results"][0]["status"], json!("completed"));
        let show = SimklStatusQuery { kind: Some("show".into()), ..q() };
        let r = status_results_full(&items, &[show], true, true, "cid", unknown, cours);
        assert_eq!(r["results"][0]["simkl"], json!("1"));
    }

    #[test]
    fn latest_cour_never_takes_a_side_entry_over_the_series() {
        let unknown = |_: &str, _: u32, _: Option<u32>| (crate::anilist_list::SeasonCour::Unknown, None);
        let q = |id: (&str, Value)| SimklStatusQuery {
            key: "t".into(),
            kind: Some("anime".into()),
            ids: ids(&[id]),
            season: None,
            episode: None,
        };
        let pick = |r: &Value| (r["results"][0]["status"].clone(), r["results"][0]["simkl"].clone());
        // Both cours completed, a planned OVA under the same TMDB id (Simkl's
        // documented shape): the series is completed.
        let tmdb = parse_all_items(
            r#"{ "anime": [
                {"status":"completed","anime_type":"tv","show":{"ids":{"simkl":1,"anilist":"100","tmdb":"1429"}}},
                {"status":"completed","anime_type":"TV","show":{"ids":{"simkl":2,"anilist":"200","tmdb":"1429"}}},
                {"status":"plantowatch","anime_type":"OVA","show":{"ids":{"simkl":7,"anilist":"700","tmdb":"1429"}}}
            ] }"#,
        )
        .unwrap();
        let r = status_results_full(&tmdb, &[q(("tmdb", json!("1429")))], true, true, "cid", unknown, |_: &str| Vec::new());
        assert_eq!(pick(&r), (json!("completed"), json!("2")));
        // The same with a special carrying the series' IMDb id, through the
        // title's cours.
        let imdb = parse_all_items(
            r#"{ "anime": [
                {"status":"completed","anime_type":"tv","show":{"ids":{"simkl":1,"anilist":"100","imdb":"tt7654321"}}},
                {"status":"completed","anime_type":"tv","show":{"ids":{"simkl":2,"anilist":"200"}}},
                {"status":"watching","anime_type":"special","show":{"ids":{"simkl":7,"anilist":"700","imdb":"tt7654321"}}}
            ] }"#,
        )
        .unwrap();
        let cours = |_: &str| vec![(Some(100), None), (Some(200), None)];
        let r = status_results_full(&imdb, &[q(("imdb", json!("tt7654321")))], true, true, "cid", unknown, cours);
        assert_eq!(pick(&r), (json!("completed"), json!("2")));
        // Only side entries listed: the most current of them, as before.
        let side = parse_all_items(
            r#"{ "anime": [
                {"status":"completed","anime_type":"ova","show":{"ids":{"simkl":7,"tmdb":"1429"}}},
                {"status":"plantowatch","anime_type":"special","show":{"ids":{"simkl":8,"tmdb":"1429"}}}
            ] }"#,
        )
        .unwrap();
        let r = status_results_full(&side, &[q(("tmdb", json!("1429")))], true, true, "cid", unknown, |_: &str| Vec::new());
        assert_eq!(pick(&r), (json!("plantowatch"), json!("8")));
    }

    #[test]
    fn title_cours_never_take_a_season_zero_spin_off() {
        use crate::anime_id_map::AnimeIdRow;
        let row = |anilist: u64, season: Option<u32>, is_main: bool| AnimeIdRow {
            anilist_id: Some(anilist),
            mal_id: None,
            season_tvdb: season,
            is_main,
            ..Default::default()
        };
        // S1, S2, a season-0 ONA (main kind), an OVA, an untagged main row.
        let rows = vec![
            row(100, Some(1), true),
            row(200, Some(2), true),
            row(500, Some(0), true),
            row(600, Some(1), false),
            row(700, None, true),
        ];
        assert_eq!(
            main_run_cour_ids(rows),
            vec![(Some(100), None), (Some(200), None), (Some(700), None)],
        );
        // TMDB tag only: season 0 there is a special too.
        let tmdb_zero = AnimeIdRow { anilist_id: Some(800), season_tmdb: Some(0), is_main: true, ..Default::default() };
        assert!(main_run_cour_ids(vec![tmdb_zero]).is_empty());
        // Through status_results: S1 and S2 completed, the spin-off watching.
        // The series' own latest cour answers, never the spin-off.
        let items = parse_all_items(
            r#"{ "anime": [
                {"status":"completed","show":{"ids":{"simkl":1,"anilist":"100","imdb":"tt7654321"}}},
                {"status":"completed","show":{"ids":{"simkl":2,"anilist":"200"}}},
                {"status":"watching","show":{"ids":{"simkl":5,"anilist":"500"}}}
            ] }"#,
        )
        .unwrap();
        let unknown = |_: &str, _: u32, _: Option<u32>| (crate::anilist_list::SeasonCour::Unknown, None);
        let cours = |_: &str| main_run_cour_ids(vec![row(100, Some(1), true), row(200, Some(2), true), row(500, Some(0), true)]);
        let q = SimklStatusQuery {
            key: "t".into(),
            kind: Some("anime".into()),
            ids: ids(&[("imdb", json!("tt7654321"))]),
            season: None,
            episode: None,
        };
        let r = status_results_full(&items, &[q], true, true, "cid", unknown, cours);
        assert_eq!((r["results"][0]["status"].clone(), r["results"][0]["simkl"].clone()), (json!("completed"), json!("2")));
    }

    // ── The daily request budget ──

    fn utc_ms(y: i64, mo: i64, d: i64, h: u64, mi: u64, sec: u64) -> u64 {
        (crate::arc_align::days_from_civil(y, mo, d) as u64) * 86_400_000 + ((h * 60 + mi) * 60 + sec) * 1000
    }

    fn headers(pairs: &[(&'static str, &str)]) -> reqwest::header::HeaderMap {
        let mut h = reqwest::header::HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, reqwest::header::HeaderValue::from_str(v).unwrap());
        }
        h
    }

    const NOW: u64 = 1_768_478_400_000; // 2026-01-15 12:00 UTC (07:00 EST)

    #[test]
    fn utc_ms_helper_matches_a_known_instant() {
        assert_eq!(utc_ms(2026, 1, 15, 12, 0, 0), NOW);
    }

    #[test]
    fn rate_headers_parse_numbers_and_ignore_garbage() {
        let h = headers(&[("X-RateLimit-Limit", "500"), ("X-RateLimit-Remaining", " 42 "), ("Retry-After", "3600")]);
        assert_eq!(
            rate_headers(&h),
            RateHeaders { limit: Some(500), remaining: Some(42), retry_after_secs: Some(3600) },
        );
        let bad = headers(&[("x-ratelimit-limit", "lots"), ("x-ratelimit-remaining", "-1"), ("retry-after", "Wed, 21 Oct 2015 07:28:00 GMT")]);
        assert_eq!(rate_headers(&bad), RateHeaders::default());
        assert_eq!(rate_headers(&headers(&[])), RateHeaders::default());
    }

    #[test]
    fn a_daily_refusal_with_retry_after_arms_the_hold_for_that_long() {
        let mut v = Vec::new();
        let h = RateHeaders { limit: Some(500), remaining: None, retry_after_secs: Some(6 * 3600) };
        assert_eq!(note_budget_in(&mut v, "s", 429, "user_limit_exceeded", h, NOW), Some(NOW + 6 * 3_600_000));
        assert_eq!(held_until_in(&mut v, "s", NOW + 1), Some(NOW + 6 * 3_600_000));
        // The V1 spelling is held the same way.
        let mut w = Vec::new();
        assert_eq!(note_budget_in(&mut w, "s", 429, "app_limit_exceeded", h, NOW), Some(NOW + 6 * 3_600_000));
        // A nonsense Retry-After is capped at 25 h.
        let mut x = Vec::new();
        let long = RateHeaders { retry_after_secs: Some(90 * 3600), ..h };
        assert_eq!(note_budget_in(&mut x, "s", 429, "user_limit_exceeded", long, NOW), Some(NOW + QUOTA_HOLD_MAX_MS));
    }

    #[test]
    fn a_daily_refusal_without_retry_after_holds_until_midnight_eastern() {
        for retry in [None, Some(0)] {
            let mut v = Vec::new();
            let h = RateHeaders { limit: None, remaining: None, retry_after_secs: retry };
            // 2026-01-16 00:00 EST.
            assert_eq!(note_budget_in(&mut v, "s", 429, "user_limit_exceeded", h, NOW), Some(utc_ms(2026, 1, 16, 5, 0, 0)));
        }
    }

    #[test]
    fn the_per_second_rate_limit_never_arms_the_hold() {
        let mut v = Vec::new();
        let h = RateHeaders { limit: Some(500), remaining: Some(300), retry_after_secs: Some(40_000) };
        assert_eq!(note_budget_in(&mut v, "s", 429, "rate_limit", h, NOW), None);
        assert_eq!(held_until_in(&mut v, "s", NOW), None);
    }

    #[test]
    fn a_success_with_nothing_remaining_holds_until_midnight_eastern() {
        let mut v = Vec::new();
        let one = RateHeaders { limit: Some(500), remaining: Some(1), retry_after_secs: None };
        assert_eq!(note_budget_in(&mut v, "s", 200, "", one, NOW), None);
        let zero = RateHeaders { remaining: Some(0), ..one };
        assert_eq!(note_budget_in(&mut v, "s", 200, "", zero, NOW), Some(utc_ms(2026, 1, 16, 5, 0, 0)));
        // A refused request that says Remaining 0 is not a success.
        let mut w = Vec::new();
        assert_eq!(note_budget_in(&mut w, "s", 500, "", zero, NOW), None);
    }

    #[test]
    fn the_hold_is_armed_once_and_released_at_the_reset() {
        let mut v = Vec::new();
        let h = RateHeaders { limit: Some(500), remaining: None, retry_after_secs: Some(60) };
        assert!(note_budget_in(&mut v, "s", 429, "user_limit_exceeded", h, NOW).is_some());
        // A second refusal (a request that was already out) logs nothing new.
        assert_eq!(note_budget_in(&mut v, "s", 429, "user_limit_exceeded", h, NOW + 1000), None);
        assert_eq!(held_until_in(&mut v, "s", NOW + 60_999), Some(NOW + 61_000));
        assert_eq!(held_until_in(&mut v, "s", NOW + 61_000), None);
        // Released with the day's numbers.
        assert_eq!(budget_log_text_in(&v, "s", NOW + 61_000), "");
        assert_eq!(budget_fields_in(&mut v, "s", NOW + 61_000)["quotaUntil"], json!(0));
    }

    #[test]
    fn a_held_scope_sends_nothing_and_answers_quota() {
        let scope = "test-held-scope";
        note_budget(scope, 429, "user_limit_exceeded", RateHeaders { retry_after_secs: Some(3600), ..Default::default() });
        assert!(quota_held(scope).is_some());
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        // An unroutable client id: were it sent, the answer would not be Quota.
        let body = json!({});
        let write = rt.block_on(send_call("cid", scope, "token", Call::Post(HISTORY_PATH, &body), Duration::from_millis(1)));
        assert!(matches!(write, Write::Quota));
        assert!(matches!(finish_call(HISTORY_PATH, write), Authed::Quota));
        assert_eq!(budget_fields(scope)["quotaUntil"].as_u64().map(|u| u > wall_ms()), Some(true));
        clear_budget(scope);
        assert!(quota_held(scope).is_none());
    }

    #[test]
    fn a_held_write_decision_read_answers_quota_not_old_rows() {
        let scope = "test-held-write-read";
        note_budget(scope, 429, "user_limit_exceeded", RateHeaders { retry_after_secs: Some(3600), ..Default::default() });
        let mut token = ScrobbleAuthToken {
            access_token: "a".into(),
            refresh_token: Some("r".into()),
            expires_at: None,
            username: None,
        };
        let account = account_key(&token);
        // A stale snapshot (a write that may have landed).
        let mut g = vec![ListSnapshot {
            scope: scope.to_string(),
            account: account.clone(),
            activities: json!({}),
            items: Arc::new(Vec::new()),
            checked: Instant::now(), // the hold answers before the age is read; `stale` is what matters
            checked_wall_ms: 1,
            stale: true,
            ids_short: None,
        }];
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        // An unroutable client id: were anything sent, the answer would differ.
        let write = rt.block_on(refresh_snapshot(&mut g, "cid", scope, &account, &mut token, WRITE_FRESH, ReadFor::Write));
        assert!(matches!(write, Err(ListFail::Quota)));
        // A status read that decides no write still shows the last rows.
        let status = rt.block_on(refresh_snapshot(&mut g, "cid", scope, &account, &mut token, ACTIVITIES_MIN_GAP, ReadFor::Rows));
        assert!(matches!(status, Ok((_, 1))));
        clear_budget(scope);
    }

    // ── Scripted answers: whole snapshot reads with no request sent ──

    /// One scripted answer: the request it expects (`sent_text`), the status,
    /// `X-RateLimit-Remaining` and the body.
    type Scripted = (&'static str, u16, u32, &'static str);

    thread_local! {
        /// The answers `send_call` gives on this test's thread, in order
        /// (None: not scripted). A request past the last one, or another than
        /// the one expected, fails the test: nothing is ever sent.
        static SCRIPT: std::cell::RefCell<Option<std::collections::VecDeque<Scripted>>> =
            const { std::cell::RefCell::new(None) };
    }

    fn sent_text(call: Call<'_>) -> String {
        match call {
            Call::Post(path, _) => format!("POST {path}"),
            Call::Get(path, query) => {
                query.iter().fold(format!("GET {path}"), |out, (k, v)| format!("{out} {k}={v}"))
            }
        }
    }

    pub(super) fn scripted_answer(scope: &str, call: Call<'_>) -> Option<Write> {
        SCRIPT.with_borrow_mut(|script| {
            let sent = sent_text(call);
            let (want, status, remaining, body) =
                script.as_mut()?.pop_front().unwrap_or_else(|| panic!("a request past the script: {sent}"));
            assert_eq!(sent, want);
            let code = if status == 429 { error_code(body) } else { String::new() };
            note_budget(scope, status, &code, RateHeaders { limit: Some(500), remaining: Some(remaining), retry_after_secs: None });
            Some(classify_body(status, Ok(body.to_string())))
        })
    }

    fn script(answers: &[Scripted]) {
        SCRIPT.with_borrow_mut(|s| *s = Some(answers.iter().copied().collect()));
    }

    /// Every scripted answer was asked for.
    fn script_used_up() -> bool {
        SCRIPT.with_borrow(|s| s.as_ref().is_some_and(|s| s.is_empty()))
    }

    fn test_token() -> ScrobbleAuthToken {
        ScrobbleAuthToken { access_token: "a".into(), refresh_token: Some("r".into()), expires_at: None, username: None }
    }

    /// One snapshot read against the script, as `list_snapshot_full` makes it.
    fn scripted_read(
        g: &mut Vec<ListSnapshot>,
        scope: &str,
        max_age: Duration,
        read: ReadFor,
    ) -> Result<(Arc<Vec<SimklItem>>, u64), ListFail> {
        let mut token = test_token();
        let account = account_key(&token);
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(refresh_snapshot(g, "cid", scope, &account, &mut token, max_age, read))
    }

    const ASK_ACTIVITIES: &str = "GET /sync/activities";
    const ASK_LIBRARY: &str = "GET /sync/all-items";
    const ASK_IDS: &str = "GET /sync/all-items extended=ids_only";
    const LIMIT_BODY: &str = r#"{"error":"user_limit_exceeded"}"#;
    const ONE_ANIME: &str = r#"{ "anime": [{"status":"completed","show":{"ids":{"simkl":5,"mal":"1"}}}] }"#;
    const ONE_ANIME_IDS: &str = r#"{ "anime": [{"show":{"ids":{"simkl":5,"mal":"1","kitsu":"7"}}}] }"#;

    #[test]
    fn only_a_missing_ids_read_keeps_the_rows_never_a_sign_out() {
        let rows = || parse_all_items(ONE_ANIME).unwrap();
        for answer in [Ok(None), Err(ListFail::Quota)] {
            let mut items = rows();
            assert!(matches!(fold_ids_only(&mut items, answer), Ok(Some(IdsShort { fails: 1, .. }))));
            assert_eq!(items, rows());
        }
        assert!(matches!(fold_ids_only(&mut rows(), Err(ListFail::SignedOut)), Err(ListFail::SignedOut)));
        let mut items = rows();
        assert!(matches!(fold_ids_only(&mut items, Ok(parse_all_items(ONE_ANIME_IDS))), Ok(None)));
        assert_eq!(items[0].ids.get("kitsu").map(String::as_str), Some("7"));
    }

    #[test]
    fn a_first_pull_keeps_its_rows_when_the_limit_runs_out_before_the_ids() {
        // The list read itself spends the last request (the ids read is then
        // never sent), or the ids read meets the refusal.
        let spent: &[Scripted] = &[(ASK_ACTIVITIES, 200, 1, r#"{"all":"t1"}"#), (ASK_LIBRARY, 200, 0, ONE_ANIME)];
        let refused: &[Scripted] = &[
            (ASK_ACTIVITIES, 200, 2, r#"{"all":"t1"}"#),
            (ASK_LIBRARY, 200, 1, ONE_ANIME),
            (ASK_IDS, 429, 0, LIMIT_BODY),
        ];
        for (scope, answers) in [("test-first-pull-spent", spent), ("test-first-pull-refused", refused)] {
            let mut g = Vec::new();
            script(answers);
            let Ok((items, _)) = scripted_read(&mut g, scope, ACTIVITIES_MIN_GAP, ReadFor::Rows) else {
                panic!("{scope}: the rows were thrown away");
            };
            assert!(script_used_up());
            assert_eq!((items.len(), items[0].status.as_str()), (1, "completed"));
            // Kept as short of their ids, with the hold armed (and so reported:
            // `quotaUntil` rides on the reply).
            assert_eq!(g[0].ids_short.map(|s| s.fails), Some(1));
            assert!(quota_held(scope).is_some());
            assert!(budget_fields(scope)["quotaUntil"].as_u64().is_some_and(|u| u > wall_ms()));

            // While the hold stands no read asks for the ids, or anything else
            // (the empty script fails the test on a request).
            for _ in 0..3 {
                assert!(matches!(scripted_read(&mut g, scope, Duration::ZERO, ReadFor::Rows), Ok((rows, _)) if rows.len() == 1));
                assert!(matches!(scripted_read(&mut g, scope, Duration::ZERO, ReadFor::Write), Err(ListFail::Quota)));
            }
            assert_eq!(g[0].ids_short.map(|s| s.fails), Some(1));

            // After the reset the next check asks for the ids, once.
            clear_budget(scope);
            script(&[(ASK_ACTIVITIES, 200, 499, r#"{"all":"t1"}"#), (ASK_IDS, 200, 498, ONE_ANIME_IDS)]);
            let Ok((items, _)) = scripted_read(&mut g, scope, Duration::ZERO, ReadFor::Write) else {
                panic!("{scope}: the read after the reset failed");
            };
            assert!(script_used_up());
            assert_eq!(items[0].ids.get("kitsu").map(String::as_str), Some("7"));
            assert!(g[0].ids_short.is_none());
            forget_activities_attempt(scope);
            clear_budget(scope);
        }
    }

    /// A snapshot of `ONE_ANIME` current to `t1`, last checked at `checked`.
    fn anime_snapshot(scope: &str, ids_short: Option<IdsShort>, checked: Instant) -> ListSnapshot {
        ListSnapshot {
            scope: scope.to_string(),
            account: account_key(&test_token()),
            activities: json!({ "all": "t1", "anime": { "watching": "a", "rated_at": "a", "removed_from_list": "a" } }),
            items: Arc::new(parse_all_items(ONE_ANIME).unwrap()),
            checked,
            checked_wall_ms: 7,
            stale: false,
            ids_short,
        }
    }

    const DELTA_LIBRARY: &str = "GET /sync/all-items date_from=t1";
    const DELTA_IDS: &str = "GET /sync/all-items extended=ids_only date_from=t1";
    const TWO_ANIME: &str = r#"{ "anime": [
        {"status":"watching","show":{"ids":{"simkl":5,"mal":"1"}}},
        {"status":"hold","show":{"ids":{"simkl":6,"mal":"2"}}}
    ] }"#;

    #[test]
    fn a_delta_the_limit_cuts_short_keeps_whole_rows_only() {
        // Only the lists moved, and only the ids are missing: kept.
        let scope = "test-delta-short";
        let old = backdated!(600); // past ACTIVITIES_MIN_GAP
        let mut g = vec![anime_snapshot(scope, None, old)];
        script(&[
            (ASK_ACTIVITIES, 200, 2, r#"{"all":"t2","anime":{"watching":"b","rated_at":"a","removed_from_list":"a"}}"#),
            (DELTA_LIBRARY, 200, 1, TWO_ANIME),
            (DELTA_IDS, 429, 0, LIMIT_BODY),
        ]);
        // A write decision may rest on them: every row was read just now.
        let Ok((items, _)) = scripted_read(&mut g, scope, WRITE_FRESH, ReadFor::Write) else {
            panic!("the changed rows were thrown away");
        };
        assert!(script_used_up());
        assert_eq!(items.iter().map(|i| i.status.as_str()).collect::<Vec<_>>(), ["watching", "hold"]);
        assert_eq!(g[0].activities["all"], json!("t2"));
        assert_eq!(g[0].ids_short.map(|s| s.fails), Some(1));
        assert!(quota_held(scope).is_some());
        forget_activities_attempt(scope);
        clear_budget(scope);

        // The ratings or the removals were not read either: saved under the new
        // activities, that change would never be asked for again.
        let rated = r#"{"all":"t2","anime":{"watching":"b","rated_at":"b","removed_from_list":"a"}}"#;
        let removed = r#"{"all":"t2","anime":{"watching":"b","rated_at":"a","removed_from_list":"b"}}"#;
        for (scope, acts) in [("test-delta-no-ratings", rated), ("test-delta-no-removals", removed)] {
            let mut g = vec![anime_snapshot(scope, None, old)];
            script(&[(ASK_ACTIVITIES, 200, 1, acts), (DELTA_LIBRARY, 200, 0, TWO_ANIME)]);
            // The rows held before answer, with their old check time.
            assert!(matches!(
                scripted_read(&mut g, scope, ACTIVITIES_MIN_GAP, ReadFor::Rows),
                Ok((rows, 7)) if rows.len() == 1 && rows[0].status == "completed"
            ));
            assert!(script_used_up());
            assert_eq!(g[0].activities["all"], json!("t1"));
            assert!(g[0].ids_short.is_none());
            assert!(matches!(scripted_read(&mut g, scope, WRITE_FRESH, ReadFor::Write), Err(ListFail::Quota)));
            forget_activities_attempt(scope);
            clear_budget(scope);
        }
    }

    #[test]
    fn adds_stay_safe_on_rows_kept_short_by_the_limit() {
        // The library holds the title (Simkl id 5), but its rows miss the
        // kitsu id that names it.
        let scope = "test-short-adds";
        let mut token = test_token();
        let account = account_key(&token);
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let fresh = || anime_snapshot(scope, Some(IdsShort::after(None)), Instant::now());
        rt.block_on(async { snapshots().lock().await.push(fresh()) });
        script(&[]);
        let kitsu = |id: u32| SimklStatusQuery {
            kind: Some("anime".into()),
            ids: ids(&[("kitsu", json!(id))]),
            ..Default::default()
        };
        // The explicit add: refused, and as the limit while it stands.
        let add = rt.block_on(simkl_add("cid", scope, &account, &mut token, kitsu(990_007), "plantowatch"));
        assert_eq!(add, Err("failed".to_string()));
        note_budget(scope, 429, "user_limit_exceeded", RateHeaders::default());
        let add = rt.block_on(simkl_add("cid", scope, &account, &mut token, kitsu(990_007), "plantowatch"));
        assert_eq!(add, Err("quota".to_string()));
        // Queue sync goes by the Simkl id a lookup names, which every row
        // carries: listed. With no lookup to go by nothing is decided.
        resolve_cache_put("kitsu=990007".into(), vec![Resolved { simkl: "5".into(), kind: "anime" }]);
        let plan = |id: u32| SimklPlanAdd {
            key: id.to_string(),
            kind: "anime".into(),
            title: None,
            year: None,
            ids: ids(&[("kitsu", json!(id))]),
            ask: false,
        };
        let out = rt
            .block_on(simkl_plan_sync("cid", scope, &account, &mut token, vec![plan(990_007), plan(990_008)], vec![], None))
            .unwrap();
        assert_eq!((&out["results"][0]["outcome"], &out["results"][0]["status"]), (&json!("exists"), &json!("completed")));
        assert_eq!((&out["results"][1]["outcome"], &out["quota"]), (&json!("failed"), &json!(true)));
        rt.block_on(drop_snapshot(scope));
    }

    #[test]
    fn an_ask_names_the_listed_entry_and_never_writes() {
        let scope = "test-ask";
        let mut token = test_token();
        let account = account_key(&token);
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        // The library holds Simkl id 5 (MAL 1). Any request panics: no lookup
        // where the snapshot or the cache answers, and never a write.
        rt.block_on(async { snapshots().lock().await.push(anime_snapshot(scope, None, Instant::now())) });
        script(&[]);
        resolve_cache_put("kitsu=990101".into(), vec![Resolved { simkl: "5".into(), kind: "anime" }]);
        resolve_cache_put("kitsu=990102".into(), vec![Resolved { simkl: "77".into(), kind: "anime" }]);
        resolve_cache_put("kitsu=990103".into(), vec![]);
        let ask = |key: &str, from: &str, id: u32| SimklPlanAdd {
            key: key.into(),
            kind: "anime".into(),
            title: None,
            year: None,
            ids: ids(&[(from, json!(id))]),
            ask: true,
        };
        let asks = vec![
            ask("by its own id", "mal", 1),
            ask("by a lookup", "kitsu", 990_101),
            ask("on no list", "kitsu", 990_102),
            ask("by its Simkl id, on no list", "simkl", 78),
            ask("not on Simkl", "kitsu", 990_103),
        ];
        let out = rt.block_on(simkl_plan_sync("cid", scope, &account, &mut token, asks, vec![], None)).unwrap();
        let got: Vec<(&str, &str)> = out["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (r["outcome"].as_str().unwrap(), r["simkl"].as_str().unwrap_or("")))
            .collect();
        assert_eq!(got, [("exists", "5"), ("exists", "5"), ("absent", "77"), ("absent", "78"), ("unmatched", "")]);
        rt.block_on(drop_snapshot(scope));
    }

    #[test]
    fn budgets_are_per_scope_and_bounded() {
        let mut v = Vec::new();
        let h = RateHeaders { retry_after_secs: Some(600), ..Default::default() };
        note_budget_in(&mut v, "a", 429, "user_limit_exceeded", h, NOW);
        let low = RateHeaders { limit: Some(500), remaining: Some(3), retry_after_secs: None };
        note_budget_in(&mut v, "b", 200, "", low, NOW);
        assert!(held_until_in(&mut v, "a", NOW).is_some());
        assert!(held_until_in(&mut v, "b", NOW).is_none());
        assert_eq!(budget_log_text_in(&v, "b", NOW), " (Simkl: 3/500 left)");
        assert_eq!(budget_log_text_in(&v, "c", NOW), "");
        for i in 0..20 {
            note_budget_in(&mut v, &format!("x{i}"), 200, "", low, NOW);
        }
        assert_eq!(v.len(), BUDGET_SCOPES);
        assert!(held_until_in(&mut v, "a", NOW).is_none());
    }

    #[test]
    fn another_account_starts_the_budget_over() {
        let mut v = Vec::new();
        budget_account_in(&mut v, "s", "acct1");
        let h = RateHeaders { retry_after_secs: Some(600), ..Default::default() };
        note_budget_in(&mut v, "s", 429, "user_limit_exceeded", h, NOW);
        budget_account_in(&mut v, "s", "acct1");
        assert!(held_until_in(&mut v, "s", NOW).is_some());
        budget_account_in(&mut v, "s", "acct2");
        assert!(held_until_in(&mut v, "s", NOW).is_none());
        assert_eq!(v.len(), 1);
    }

    #[test]
    fn sign_out_clears_the_scope_budget() {
        let scope = "test-signout-scope";
        note_budget(scope, 429, "user_limit_exceeded", RateHeaders { retry_after_secs: Some(3600), ..Default::default() });
        note_budget("test-other-scope", 429, "user_limit_exceeded", RateHeaders { retry_after_secs: Some(3600), ..Default::default() });
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(drop_snapshot(scope));
        assert!(quota_held(scope).is_none());
        assert!(quota_held("test-other-scope").is_some());
        clear_budget("test-other-scope");
    }

    #[test]
    fn eastern_offset_follows_both_dst_edges() {
        // 2026: DST from Sunday March 8 07:00 UTC to Sunday November 1 06:00 UTC.
        assert_eq!(eastern_offset_secs((utc_ms(2026, 3, 8, 6, 59, 59) / 1000) as i64), -5 * 3600);
        assert_eq!(eastern_offset_secs((utc_ms(2026, 3, 8, 7, 0, 0) / 1000) as i64), -4 * 3600);
        assert_eq!(eastern_offset_secs((utc_ms(2026, 11, 1, 5, 59, 59) / 1000) as i64), -4 * 3600);
        assert_eq!(eastern_offset_secs((utc_ms(2026, 11, 1, 6, 0, 0) / 1000) as i64), -5 * 3600);
        // 2027: March 14 and November 7.
        assert_eq!(eastern_offset_secs((utc_ms(2027, 3, 14, 7, 0, 0) / 1000) as i64), -4 * 3600);
        assert_eq!(eastern_offset_secs((utc_ms(2027, 3, 13, 12, 0, 0) / 1000) as i64), -5 * 3600);
        assert_eq!(eastern_offset_secs((utc_ms(2027, 11, 7, 6, 0, 0) / 1000) as i64), -5 * 3600);
        assert_eq!(eastern_offset_secs((utc_ms(2027, 11, 7, 5, 0, 0) / 1000) as i64), -4 * 3600);
    }

    #[test]
    fn next_midnight_eastern_in_winter_summer_and_across_dst() {
        // Winter (EST, UTC-5) and summer (EDT, UTC-4).
        assert_eq!(next_midnight_eastern_ms(NOW), utc_ms(2026, 1, 16, 5, 0, 0));
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 7, 15, 12, 0, 0)), utc_ms(2026, 7, 16, 4, 0, 0));
        // Just before and at midnight Eastern.
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 1, 16, 4, 59, 59)), utc_ms(2026, 1, 16, 5, 0, 0));
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 1, 16, 5, 0, 0)), utc_ms(2026, 1, 17, 5, 0, 0));
        // An evening (UTC already the next day) resets the same night.
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 1, 16, 2, 0, 0)), utc_ms(2026, 1, 16, 5, 0, 0));
        // Spring forward: the night before is still EST, the day of is EDT.
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 3, 8, 3, 0, 0)), utc_ms(2026, 3, 8, 5, 0, 0));
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 3, 8, 12, 0, 0)), utc_ms(2026, 3, 9, 4, 0, 0));
        // Fall back: the night before is EDT, the day of is EST.
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 11, 1, 3, 0, 0)), utc_ms(2026, 11, 1, 4, 0, 0));
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 11, 1, 12, 0, 0)), utc_ms(2026, 11, 2, 5, 0, 0));
        // Inside the repeated hour (01:30 EDT, then 01:30 EST).
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 11, 1, 5, 30, 0)), utc_ms(2026, 11, 2, 5, 0, 0));
        assert_eq!(next_midnight_eastern_ms(utc_ms(2026, 11, 1, 6, 30, 0)), utc_ms(2026, 11, 2, 5, 0, 0));
    }

    #[test]
    fn reset_text_is_relative_and_rounds_up() {
        assert_eq!(reset_in_text(0), "under a minute");
        assert_eq!(reset_in_text(1), "1 min");
        assert_eq!(reset_in_text(12 * 60_000), "12 min");
        assert_eq!(reset_in_text(6 * 3_600_000 + 12 * 60_000), "6 h 12 min");
        assert_eq!(reset_in_text(3 * 3_600_000), "3 h");
        assert_eq!(reset_in_text(3 * 3_600_000 - 1), "3 h");
    }

    #[test]
    fn status_and_budget_deserialize() {
        let a: SimklAction = serde_json::from_value(json!({ "kind": "status", "items": [] })).unwrap();
        assert!(matches!(a, SimklAction::Status { force: false, .. }));
        let b: SimklAction = serde_json::from_value(json!({ "kind": "status", "items": [], "force": true })).unwrap();
        assert!(matches!(b, SimklAction::Status { force: true, .. }));
        let c: SimklAction = serde_json::from_value(json!({ "kind": "budget" })).unwrap();
        assert!(matches!(c, SimklAction::Budget));
    }
}
