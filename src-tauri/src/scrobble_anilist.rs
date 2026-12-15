// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! AniList scrobble integration. Uses the access_token persisted by
//! scrobble_auth.rs (deep-link OAuth flow) to call AniList's GraphQL
//! API directly. Two responsibilities:
//!
//! 1. Resolve Aura's session (IMDB-id-based) to an AniList media id.
//!    AniList's API doesn't accept IMDB ids, so we search by title and
//!    cache successful mappings to disk so the search runs at most
//!    once per show. Multi-season anime (Demon Slayer S01/S02/S03/...)
//!    is a known weakness here: the search returns the most popular
//!    match, which is usually season 1; users watching season 2+ will
//!    see progress saved to the wrong AniList entry until a proper
//!    IMDB↔AniList mapping is wired (anime-offline-database +
//!    anime-lists/anime-lists XML for TVDB↔AniList season splits).
//!
//! 2. Save progress via `SaveMediaListEntry`. Pre-flight reads the
//!    user's existing progress on the entry; we only update if our
//!    episode is HIGHER (avoids clobbering manual marks where the
//!    user is ahead of what Aura has played).
//!
//! Error handling per the AIOMetadata reference:
//!   * 401, or an "invalid token" / "unauthorized" message: clear the
//!     keyring entry, surface re-auth (handled by caller via
//!     AnilistError::Unauthorized)
//!   * 403: AniList answers EVERY request with it while its API is
//!     switched off (docs: guide/considerations), so it is an outage
//!     (HttpStatus(403)) and never costs the user the token
//!   * 404 → silent (anime not on AniList; common, not an error)
//!   * 429/5xx → retry with backoff 1s/2s/4s (max 3 attempts)
//!   * GraphQL errors come in HTTP 200 with errors[]; parse error
//!     status to bucket as Unauthorized / NotFound / generic
//!
//! AniList does NOT issue refresh tokens (see scrobble_auth.rs); on
//! Unauthorized the only recovery is full re-auth.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::scrobble::ScrobbleSession;
use crate::scrobble_auth;

const ANILIST_API: &str = "https://graphql.anilist.co";
const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RETRIES: u32 = 3;
/// Longest `Retry-After` a 429 is honoured for. AniList's rate-limit timeout is
/// about a minute; a retry before it ends is refused again.
const RETRY_AFTER_CAP: Duration = Duration::from_secs(60);
/// Shortest spacing between two AniList requests from anywhere in the process
/// (the burst limiter AniList keeps on top of the per-minute budget). Every
/// caller (the scrobbler, the list commands) shares ONE pacer.
const PACE: Duration = Duration::from_millis(700);
/// Floor while the last `X-RateLimit-Remaining` was low.
const PACE_LOW: Duration = Duration::from_millis(2100);
/// `X-RateLimit-Remaining` below this switches to the `PACE_LOW` floor.
const LOW_REMAINING: u32 = 15;
/// The per-minute budget assumed until AniList reports `X-RateLimit-Limit`
/// (its degraded budget; 90 normally), so a first burst never overruns it.
const DEFAULT_LIMIT: u32 = 30;
/// The rate-limit window AniList counts the budget over.
const RATE_WINDOW: Duration = Duration::from_secs(60);
/// Requests an ordinary caller leaves unspent in a window: they are the
/// shutdown flush's (which skips the spacing, see `flush_on_shutdown`). Its
/// cheapest save is TWO requests (`fetch_media`, then `save_entry`, on the
/// embedded fast path), so one left over would let the fetch spend it and
/// the save draw a 429. The heuristic path can need more; it is not covered.
const RESERVE: u32 = 2;
/// The window-close flush's whole budget (window close waits on it).
const SHUTDOWN_BUDGET: Duration = Duration::from_secs(2);

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn client() -> &'static reqwest::Client {
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .https_only(true)
            .timeout(TIMEOUT)
            .tcp_nodelay(true)
            .pool_max_idle_per_host(1)
            .pool_idle_timeout(Duration::from_secs(30))
            .user_agent(concat!("Aura/", env!("CARGO_PKG_VERSION"), " anilist"))
            .build()
            .expect("AniList HTTP client init failed")
    })
}

// ---------------------------------------------------------------------------
// Persistent ID cache (title → AniList id, keyed by IMDB show id)
// ---------------------------------------------------------------------------

/// Cache schema version. Bump whenever the resolution algorithm
/// changes in a way that could make existing cached anilist_ids
/// wrong. The cache reader treats multi-cour entries (lookup_season
/// > 1) with `resolver_version < CURRENT_CACHE_VERSION` as misses
/// so a single re-resolve corrects them via the new path.
///
/// History:
///   * v0 (implicit, pre-release): popularity-search picked the
///     franchise root for any season. Multi-cour saves landed on
///     the wrong cour (Frieren S02E10 → S1 entry).
///   * v1: SEQUEL-walk on save_progress finds the correct cour for
///     season > 1. Bumped so existing v0 multi-cour rows get
///     re-resolved on next watch.
const CURRENT_CACHE_VERSION: u32 = 1;

/// How long a "we searched, and nothing on AniList covers episode numbers this
/// high" verdict stands before we are willing to spend the search again. It must
/// EXPIRE: an ongoing show gains a cour eventually, and a permanent verdict would
/// pin it to the wrong entry forever.
const NO_BETTER_TARGET_TTL: u64 = 7 * 24 * 3600;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedMedia {
    anilist_id: u64,
    episodes:   Option<u32>,
    fetched_at: u64,
    /// Cache schema version that wrote this row. `default = 0` so
    /// rows from older Aura versions deserialize cleanly; the reader
    /// then invalidates them for multi-cour keys.
    #[serde(default)]
    resolver_version: u32,
    /// NEGATIVE RESULT. Set when a full title-search + SEQUEL-walk concluded that
    /// no AniList entry exists with enough episodes for the requested episode
    /// number, and we fell back to this (under-covering) id.
    ///
    /// Without it, a show whose addon numbering runs past its AniList entry
    /// re-ran the entire search on EVERY episode: Dr. STONE season 4 is numbered
    /// cumulatively (S04E29) while AniList splits it into ~11-episode cours, so
    /// every one of episodes 25..37 spent a search + a sequel walk (3-4 GraphQL
    /// calls) only to land back on the same 24-episode base entry and clamp the
    /// save away. During a bulk history scrobble that is what exhausts AniList's
    /// rate limit. Remembering the verdict turns those 4 calls into 1.
    #[serde(default)]
    no_better_target_at: Option<u64>,
}

/// Is this row's negative result still within its TTL?
fn no_better_target_fresh(c: &CachedMedia) -> bool {
    match c.no_better_target_at {
        Some(at) => now_secs().saturating_sub(at) < NO_BETTER_TARGET_TTL,
        None => false,
    }
}

#[derive(Default, Serialize, Deserialize)]
struct IdCache {
    /// Key is the IMDB show id (e.g. `tt0903747`). For movies the show
    /// id IS the movie id; for series it's the show root, with season /
    /// episode stripped. Limitation: multi-season anime collide here.
    by_show: HashMap<String, CachedMedia>,
}

static CACHE: OnceLock<Mutex<IdCache>> = OnceLock::new();

fn cache_lock() -> &'static Mutex<IdCache> {
    CACHE.get_or_init(|| Mutex::new(IdCache::default()))
}

fn cache_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("anilist-id-cache.json"))
}

/// Load the persistent cache from disk. Idempotent; safe to call
/// multiple times (subsequent calls overwrite the in-memory cache).
/// Errors are silent (corrupt / missing file = empty cache).
pub fn init_cache<R: Runtime>(app: &AppHandle<R>) {
    let loaded: IdCache = cache_path(app)
        .and_then(|p| std::fs::read_to_string(&p).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    if let Ok(mut g) = cache_lock().lock() {
        let count = loaded.by_show.len();
        *g = loaded;
        crate::devlog!(info, "scrobble", "AniList ID cache loaded ({count} entries)");
    }
}

fn save_cache<R: Runtime>(app: &AppHandle<R>, cache: &IdCache) {
    let Some(path) = cache_path(app) else { return; };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(cache) {
        let _ = std::fs::write(&path, json);
    }
    // Notify the frontend that the cache changed so sync.ts can debounce
    // a push. We can't take an AppHandle in the helper signature for
    // every caller without churn; the Emitter call below relies on the
    // handle the caller already passed in.
    use tauri::Emitter;
    let _ = app.emit("anilist-id-map-changed", ());
}

// ---------------------------------------------------------------------------
// Bulk get/set used by the cloud sync layer (sync.rs).
//
// The IdCache struct is private (its shape is internal to AniList
// scrobbling) so the bulk commands round-trip serde_json::Value
// instead. Sync layer treats it as opaque JSON; the merge strategy in
// sync.ts unions the two `by_show` maps with a "more episodes wins"
// disambiguation for multi-season collisions.
// ---------------------------------------------------------------------------

/// Snapshot the entire cache as JSON for the sync push path.
#[tauri::command]
pub async fn get_anilist_id_map() -> Result<serde_json::Value, String> {
    let guard = cache_lock().lock().map_err(|e| e.to_string())?;
    serde_json::to_value(&*guard).map_err(|e| e.to_string())
}

/// Replace the cache with the given snapshot. Used by sync pull when
/// the proxy returns a merged version. Total replacement: any entries
/// not in `map` are dropped from in-memory and from disk.
#[tauri::command]
pub async fn set_anilist_id_map<R: Runtime>(
    app: AppHandle<R>,
    map: serde_json::Value,
) -> Result<(), String> {
    let parsed: IdCache = serde_json::from_value(map).map_err(|e| e.to_string())?;
    // Take the write AND the snapshot inside one critical section.
    // Dropping the lock between the two created a window where an
    // in-flight scrobble lookup could mutate the cache after our
    // assignment but before our snapshot, and the disk write would
    // then either include the racing mutation (mostly harmless) or
    // overwrite a fresh in-memory entry with stale data (silent loss).
    let snapshot = {
        let mut guard = cache_lock().lock().map_err(|e| e.to_string())?;
        *guard = parsed;
        guard.by_show.clone()
    };
    save_cache(&app, &IdCache { by_show: snapshot });
    Ok(())
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
pub enum AnilistError {
    /// Token revoked or lapsed. Caller must clear the keyring entry
    /// and surface a Reconnect prompt; AniList has no refresh path.
    Unauthorized,
    /// Anime not on AniList, or AniList ID lookup found nothing.
    /// Common for non-Japanese animation, very recent shows, etc.
    /// Should be treated as a no-op, not an error.
    NotFound,
    /// 429 / 5xx after exhausting retry budget.
    RateLimited,
    /// A transport error that may have followed the request leaving (a
    /// timeout, a reset, a body that never came): it may have run on AniList.
    Network(String),
    /// A transport error before any request bytes left: the connection was
    /// never opened (`reqwest::Error::is_connect`: DNS, TCP or TLS failed, or
    /// the pooled checkout was closed before the request started), and no
    /// earlier attempt of the same call reached AniList. Nothing ran there.
    /// Transient like `Network` for every retry decision.
    NotSent(String),
    HttpStatus(u16),
    Decode(String),
    GraphQL(String),
    /// AniList refused the request's document or variables (a 400, or a query
    /// over its complexity limit): the same request is refused every time,
    /// unlike a `GraphQL` error, which may be a passing server fault.
    BadRequest(String),
    MissingData,
    /// A guarded write (`WriteCheck`) found that another Aura writer saved one
    /// of its ids after the caller's read, or that the read grew older than
    /// its `max_age` while the request queued, so it sent nothing.
    Superseded,
}

impl std::fmt::Display for AnilistError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Self::Unauthorized   => write!(f, "unauthorized (token revoked or expired)"),
            Self::NotFound       => write!(f, "not found"),
            Self::RateLimited    => write!(f, "rate-limited"),
            Self::Network(s)     => write!(f, "network: {s}"),
            Self::NotSent(s)     => write!(f, "network (not sent): {s}"),
            Self::HttpStatus(s)  => write!(f, "http {s}"),
            Self::Decode(s)      => write!(f, "decode: {s}"),
            Self::GraphQL(s)     => write!(f, "graphql: {s}"),
            Self::BadRequest(s)  => write!(f, "graphql (refused): {s}"),
            Self::MissingData    => write!(f, "no data"),
            Self::Superseded     => write!(f, "superseded by a newer write"),
        }
    }
}

// ---------------------------------------------------------------------------
// GraphQL plumbing
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct GraphQLBody<'a, V: Serialize> {
    query:     &'a str,
    variables: V,
}

#[derive(Deserialize, Debug)]
struct GraphQLResp<T> {
    #[serde(default = "Option::default")]
    data:   Option<T>,
    #[serde(default = "Option::default")]
    errors: Option<Vec<GraphQLError>>,
}

#[derive(Deserialize, Debug)]
struct GraphQLError {
    #[serde(default)]
    message: String,
    #[serde(default = "Option::default")]
    status:  Option<i64>,
}

/// The process-wide AniList pacer: when the last request went out, the budget
/// AniList last reported (`X-RateLimit-Limit` / `-Remaining`), when the
/// current window opened, the end of a spent window, and the end of a 429
/// timeout.
#[derive(Default, Debug)]
struct PacerState {
    last_send:     Option<Instant>,
    remaining:     Option<u32>,
    limit:         Option<u32>,
    /// The first send of the current rate-limit window (the budget refilled).
    window_start:  Option<Instant>,
    /// The budget is spent down to `RESERVE`: ordinary callers wait for the
    /// window to roll over instead of drawing a 429 and its timeout.
    spent_until:   Option<Instant>,
    /// A real 429 timeout: everyone waits, the shutdown flush gives up.
    blocked_until: Option<Instant>,
}

/// The rate-limit headers of one response.
#[derive(Default, Debug)]
struct RateHeaders {
    status:      u16,
    remaining:   Option<u32>,
    limit:       Option<u32>,
    /// `X-RateLimit-Reset` as a delay from now.
    reset_in:    Option<Duration>,
    retry_after: Option<Duration>,
}

impl RateHeaders {
    fn read(resp: &reqwest::Response) -> Self {
        let num = |name: &str| {
            resp.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse::<u64>().ok())
        };
        RateHeaders {
            status: resp.status().as_u16(),
            remaining: num("x-ratelimit-remaining").map(|n| n.min(u32::MAX as u64) as u32),
            limit: num("x-ratelimit-limit").map(|n| n.min(u32::MAX as u64) as u32),
            reset_in: num("x-ratelimit-reset").map(|at| Duration::from_secs(at.saturating_sub(now_secs()))),
            retry_after: num("retry-after").map(Duration::from_secs),
        }
    }
}

fn pacer() -> &'static tokio::sync::Mutex<PacerState> {
    static PACER: OnceLock<tokio::sync::Mutex<PacerState>> = OnceLock::new();
    PACER.get_or_init(|| tokio::sync::Mutex::new(PacerState::default()))
}

/// A copy of `blocked_until` readable without the pacer lock, so the shutdown
/// flush can give up on a live 429 timeout even while another caller holds
/// the pacer.
fn block_mirror() -> &'static Mutex<Option<Instant>> {
    static BLOCK: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    BLOCK.get_or_init(|| Mutex::new(None))
}

/// A copy of `spent_until` readable without the pacer lock, so a
/// `PaceWait::NoPark` / `Within` request gives up on a spent window at once
/// even while an ordinary caller holds the pacer and sleeps it out. Only
/// `observe` (under the pacer) moves `spent_until`, so this is set, never
/// raised.
fn spent_mirror() -> &'static Mutex<Option<Instant>> {
    static SPENT: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    SPENT.get_or_init(|| Mutex::new(None))
}

/// The spacing between two requests: the reported budget spread over its
/// minute (2 s at 30/min, about 667 ms at 90/min), never under `PACE`, and
/// never under `PACE_LOW` while the remaining budget is low. An unknown limit
/// is taken as the degraded 30, so a reset never snaps the gap back to `PACE`
/// while AniList is still degraded.
fn pace_gap(limit: Option<u32>, remaining: Option<u32>) -> Duration {
    let limit = limit.filter(|l| *l > 0).unwrap_or(DEFAULT_LIMIT);
    let gap = (RATE_WINDOW / limit).max(PACE);
    if remaining.is_some_and(|r| r < LOW_REMAINING) { gap.max(PACE_LOW) } else { gap }
}

/// When the next request may go out. `None`: an urgent (shutdown) request
/// that should give up at once because a real 429 timeout is running. An
/// urgent request skips the spacing and the spent-window wait.
fn ready_at(p: &PacerState, now: Instant, urgent: bool) -> Option<Instant> {
    let blocked = p.blocked_until.filter(|u| *u > now);
    if urgent {
        return if blocked.is_some() { None } else { Some(now) };
    }
    let mut ready = p.last_send.map_or(now, |t| t + pace_gap(p.limit, p.remaining));
    for t in [blocked, p.spent_until].into_iter().flatten() {
        ready = ready.max(t);
    }
    Some(ready.max(now))
}

/// Fold one response's rate-limit headers into the pacer.
fn observe(p: &mut PacerState, sent: Instant, h: &RateHeaders, backoff: Duration) {
    p.last_send = Some(sent);
    if let Some(l) = h.limit.filter(|l| *l > 0) {
        p.limit = Some(l);
    }
    if let Some(rem) = h.remaining {
        // A budget that went UP opened a new window with this request.
        if p.window_start.is_none() || p.remaining.map_or(true, |prev| rem > prev) {
            p.window_start = Some(sent);
        }
        p.remaining = Some(rem);
        p.spent_until = if rem <= RESERVE {
            // Wait for the reported reset, else a minute after the window
            // opened; never longer than one window.
            let roll = h
                .reset_in
                .map(|d| sent + d.min(RATE_WINDOW))
                .unwrap_or_else(|| p.window_start.unwrap_or(sent) + RATE_WINDOW);
            Some(roll.clamp(sent, sent + RATE_WINDOW))
        } else {
            None
        };
    }
    if h.status == 429 {
        // A 429 says how long the timeout lasts; retrying inside it is
        // refused again, so every caller waits it out.
        p.blocked_until = Some(sent + block_wait(h, backoff));
    }
}

/// How long a 429 parks every caller: its `Retry-After` (else the reset),
/// never under `backoff` and never over `RETRY_AFTER_CAP`.
fn block_wait(h: &RateHeaders, backoff: Duration) -> Duration {
    h.retry_after.or(h.reset_in).map_or(backoff, |d| d.clamp(backoff, RETRY_AFTER_CAP))
}

/// Raise the lock-free 429 mirror to `until` (never lowers it, so a caller
/// that saw no 429 cannot wipe one another caller recorded).
fn raise_block_mirror(until: Option<Instant>) {
    let Some(until) = until else { return };
    if let Ok(mut g) = block_mirror().lock() {
        if g.map_or(true, |cur| cur < until) {
            *g = Some(until);
        }
    }
}

fn block_mirror_until() -> Option<Instant> {
    block_mirror().lock().ok().and_then(|g| *g)
}

fn set_spent_mirror(until: Option<Instant>) {
    if let Ok(mut g) = spent_mirror().lock() {
        *g = until;
    }
}

/// Whether the lock-free mirrors show a live 429 timeout or a spent window.
fn parked_by_mirror(now: Instant) -> bool {
    let spent = spent_mirror().lock().ok().and_then(|g| *g);
    [block_mirror_until(), spent].into_iter().flatten().any(|t| t > now)
}

/// How often a `NoPark` / `Within` request waiting for the pacer lock
/// re-reads the lock-free mirrors (and its `Within` bound).
const PARK_POLL: Duration = Duration::from_millis(250);

tokio::task_local! {
    /// Set for the window-close flush only (`flush_on_shutdown`).
    static URGENT: ();
}

fn is_urgent() -> bool {
    URGENT.try_with(|_| ()).is_ok()
}

/// How long an ordinary (not urgent) request may wait on the pacer.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum PaceWait {
    /// Queue like any request: wait out the spacing, a spent window and a 429
    /// timeout.
    Queue,
    /// Never wait out a 429 timeout or a spent window (answer `Blocked` at
    /// once); queue behind ordinary traffic and its spacing otherwise. For a
    /// read the user is watching a spinner for (the Fix match search).
    NoPark,
    /// `NoPark`, and give up (`Blocked`) when the request could not leave
    /// within this long (the pacer queue and its spacing): a read that other
    /// answers wait on (the title match inside `resolve`).
    Within(Duration),
}

/// Why a `NoPark` / `Within` request gave up without sending.
#[derive(Clone, Copy, Debug, PartialEq)]
enum GiveUp {
    /// A live 429 timeout or a spent window (AniList's own limit).
    Parked,
    /// Only the local queue and its spacing: it could not leave within its
    /// `Within` bound. AniList refused nothing.
    Busy,
}

/// Whether a request with this wait policy must give up at once rather
/// than sleep until `ready` (`now` is when it took the pacer, `deadline` its
/// `Within` bound), and why.
fn gives_up(p: &PacerState, now: Instant, ready: Instant, wait: PaceWait, deadline: Option<Instant>) -> Option<GiveUp> {
    if wait == PaceWait::Queue {
        return None;
    }
    if [p.blocked_until, p.spent_until].into_iter().flatten().any(|t| t > now) {
        return Some(GiveUp::Parked);
    }
    deadline.is_some_and(|d| ready > d).then_some(GiveUp::Busy)
}

/// Why `send_paced` sent nothing, or the transport error.
enum PacedError {
    Http(reqwest::Error),
    /// An urgent request met a live 429 timeout, or a `PaceWait::NoPark` /
    /// `Within` request would have had to wait out a 429 timeout or a spent
    /// window.
    Blocked,
    /// A `PaceWait::Within` request could not leave within its bound for the
    /// pacer queue and its spacing alone (nothing parked, AniList refused
    /// nothing).
    Busy,
    /// The `before_send` hook refused (a guarded write was superseded).
    Refused,
}

/// Send one request through the pacer. The pacer is held across the send (up
/// to the response headers), so AniList requests from anywhere in the process
/// go out one at a time, spaced by `pace_gap`. A 429 parks every caller until
/// its `Retry-After` has passed, and a budget spent down to `RESERVE` parks
/// ordinary callers until the window rolls over.
///
/// An urgent request (the shutdown flush) never queues: it takes the pacer only
/// when it is free, skips the spacing, and gives up at once on a 429 timeout.
///
/// `before_send` runs right before the request leaves (after any pacer wait);
/// `false` sends nothing and answers `Refused`. `wait` bounds an ordinary
/// request's wait (`PaceWait`); an urgent one ignores it.
async fn send_paced(
    rb: reqwest::RequestBuilder,
    backoff: Duration,
    before_send: Option<&(dyn Fn() -> bool + Sync)>,
    wait: PaceWait,
) -> Result<reqwest::Response, PacedError> {
    let urgent = is_urgent();
    let no_park = !urgent && wait != PaceWait::Queue;
    // The urgent flush skips a spent window, so only a 429 stops it here.
    if urgent && block_mirror_until().is_some_and(|u| u > Instant::now()) {
        return Err(PacedError::Blocked);
    }
    if no_park && parked_by_mirror(Instant::now()) {
        return Err(PacedError::Blocked);
    }
    let deadline = match wait {
        PaceWait::Within(d) if !urgent => Some(Instant::now() + d),
        _ => None,
    };
    let mut guard = if urgent {
        pacer().try_lock().ok()
    } else if no_park {
        Some(lock_unparked(deadline).await?)
    } else {
        Some(pacer().lock().await)
    };
    if let Some(p) = guard.as_deref_mut() {
        // A 429 an urgent request met without the pacer lands in the mirror
        // only: fold it in, so ordinary callers wait it out too.
        if let Some(m) = block_mirror_until() {
            if p.blocked_until.map_or(true, |b| b < m) {
                p.blocked_until = Some(m);
            }
        }
        let now = Instant::now();
        let Some(ready) = ready_at(p, now, urgent) else { return Err(PacedError::Blocked) };
        match if urgent { None } else { gives_up(p, now, ready, wait, deadline) } {
            Some(GiveUp::Parked) => return Err(PacedError::Blocked),
            Some(GiveUp::Busy) => return Err(PacedError::Busy),
            None => {}
        }
        if ready > now {
            tokio::time::sleep(ready - now).await;
        }
    }
    if before_send.is_some_and(|f| !f()) {
        return Err(PacedError::Refused);
    }
    let res = rb.send().await;
    let sent = Instant::now();
    match (guard.as_deref_mut(), &res) {
        (Some(p), Ok(resp)) => {
            observe(p, sent, &RateHeaders::read(resp), backoff);
            raise_block_mirror(p.blocked_until);
            set_spent_mirror(p.spent_until);
        }
        (Some(p), Err(_)) => p.last_send = Some(sent),
        // An urgent request sent without the pacer still records a 429, so
        // its own retry (and every other caller) waits the timeout out.
        (None, Ok(resp)) => {
            let h = RateHeaders::read(resp);
            if h.status == 429 {
                raise_block_mirror(Some(sent + block_wait(&h, backoff)));
            }
        }
        (None, Err(_)) => {}
    }
    res.map_err(PacedError::Http)
}

/// Take the pacer for a `NoPark` / `Within` request. The pacer is held across
/// every send, and an ordinary caller sleeps out a spent window while it holds
/// it, so the wait re-reads the lock-free mirrors every `PARK_POLL` (keeping
/// its place in the queue) and answers `Blocked` once they show a park, or
/// `Busy` past the `Within` deadline.
async fn lock_unparked(
    deadline: Option<Instant>,
) -> Result<tokio::sync::MutexGuard<'static, PacerState>, PacedError> {
    let lock = pacer().lock();
    tokio::pin!(lock);
    loop {
        let tick = match deadline {
            Some(d) => {
                let left = d.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Err(PacedError::Busy);
                }
                left.min(PARK_POLL)
            }
            None => PARK_POLL,
        };
        if let Ok(g) = tokio::time::timeout(tick, lock.as_mut()).await {
            return Ok(g);
        }
        if parked_by_mirror(Instant::now()) {
            return Err(PacedError::Blocked);
        }
    }
}

/// One unauthenticated AniList GraphQL POST (a public read such as the skip
/// chain's `idMal` lookup) on this module's shared client, through the SAME
/// process-wide pacer the scrobbler and the list commands use, so it spends
/// the per-IP budget in line with them. No retry. `Err(None)`: the pacer sent
/// nothing (a live 429 timeout); `Err(Some(e))`: the transport error (log it
/// through `stremio::reqwest_err_for_log`, its Display carries the URL).
pub(crate) async fn post_public_paced(
    body: &serde_json::Value,
) -> Result<reqwest::Response, Option<reqwest::Error>> {
    let rb = client()
        .post(ANILIST_API)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .json(body);
    match send_paced(rb, Duration::from_secs(1), None, PaceWait::Queue).await {
        Ok(r) => Ok(r),
        Err(PacedError::Http(e)) => Err(Some(e)),
        Err(PacedError::Blocked) | Err(PacedError::Busy) | Err(PacedError::Refused) => Err(None),
    }
}

/// Why `post_public_paced_if` sent nothing, or the transport error.
pub(crate) enum PublicPostError {
    /// A live 429 timeout or a spent window: nothing was sent.
    Blocked,
    /// A `PaceWait::Within` request could not leave within its bound for the
    /// pacer queue alone: nothing was sent and AniList refused nothing.
    Busy,
    /// `still_wanted` answered false once the pacer let the request go.
    Superseded,
    /// The transport error (log it through `stremio::reqwest_err_for_log`).
    Http(reqwest::Error),
}

/// `post_public_paced` for a read that must not sit out a 429 timeout or a
/// spent window (`wait`, never `PaceWait::Queue` here: those answer `Blocked`
/// at once). `still_wanted`, when given, runs right before it would leave,
/// after any pacer wait, and `false` sends nothing, so a queue of superseded
/// searches (the Fix match search as the user types) never spends the shared
/// per-IP budget.
pub(crate) async fn post_public_paced_if(
    body: &serde_json::Value,
    still_wanted: Option<&(dyn Fn() -> bool + Sync)>,
    wait: PaceWait,
) -> Result<reqwest::Response, PublicPostError> {
    let rb = client()
        .post(ANILIST_API)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .json(body);
    match send_paced(rb, Duration::from_secs(1), still_wanted, wait).await {
        Ok(r) => Ok(r),
        Err(PacedError::Http(e)) => Err(PublicPostError::Http(e)),
        Err(PacedError::Blocked) => Err(PublicPostError::Blocked),
        Err(PacedError::Busy) => Err(PublicPostError::Busy),
        Err(PacedError::Refused) => Err(PublicPostError::Superseded),
    }
}

/// The window-close flush of the playing session's progress (the
/// `Push::Shutdown` arm of `scrobble::dispatch`): `save_progress` with the
/// pacer's spacing skipped (fetch and save go back to back), under
/// `SHUTDOWN_BUDGET`. A lost flush is logged at warn.
pub async fn flush_on_shutdown<R: Runtime>(app: &AppHandle<R>, scope: &str, sess: &ScrobbleSession) {
    let run = URGENT.scope((), save_progress(app, scope, sess, None));
    match tokio::time::timeout(SHUTDOWN_BUDGET, run).await {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => crate::devlog!(
            warn, "scrobble",
            "AniList shutdown flush failed for \"{}\": {}",
            sess.title,
            match &e {
                AnilistError::Network(_) | AnilistError::NotSent(_) => "network error".to_string(),
                other => other.to_string(),
            },
        ),
        Err(_) => crate::devlog!(
            warn, "scrobble",
            "AniList shutdown flush timed out after {} s for \"{}\"; progress not saved",
            SHUTDOWN_BUDGET.as_secs(), sess.title,
        ),
    }
}

/// Map a GraphQL `errors[]` to an error. `http` is the HTTP status the body came
/// with when it was not a 2xx (AniList answers a missing Media with a 404 and a
/// bad token with a 400, each carrying an `errors[]` body). A 403 is AniList's
/// "API temporarily disabled", not a refused token, and stays its own error: the
/// snapshot read takes a `GraphQL` or `BadRequest` as a reason to read the
/// separate way, and those reads would be refused too.
fn classify_graphql_errors(errors: Vec<GraphQLError>, http: Option<u16>) -> AnilistError {
    let unauthorized = errors.iter().any(|e| {
        let msg = e.message.to_lowercase();
        e.status == Some(401)
            || msg.contains("unauthorized")
            || msg.contains("invalid token")
    }) || http == Some(401);
    if unauthorized {
        return AnilistError::Unauthorized;
    }
    if errors.iter().any(|e| e.status == Some(403)) || http == Some(403) {
        return AnilistError::HttpStatus(403);
    }
    if errors.iter().any(|e| matches!(e.status, Some(404))) || http == Some(404) {
        return AnilistError::NotFound;
    }
    if errors.iter().any(|e| matches!(e.status, Some(429))) || http == Some(429) {
        return AnilistError::RateLimited;
    }
    let refused = http == Some(400)
        || errors.iter().any(|e| e.status == Some(400) || e.message.to_lowercase().contains("query complexity"));
    let joined = errors
        .into_iter()
        .map(|e| e.message)
        .filter(|m| !m.is_empty())
        .collect::<Vec<_>>()
        .join("; ");
    match (joined.is_empty(), http) {
        (true, Some(code)) => AnilistError::HttpStatus(code),
        _ if refused => AnilistError::BadRequest(joined),
        _ => AnilistError::GraphQL(joined),
    }
}

/// A non-2xx body (other than 401 / 429 / 5xx, which are decided by
/// status alone): read it as a GraphQL error envelope and classify it the same
/// way as a 200 that carries `errors[]`. Anything unreadable stays HttpStatus.
fn classify_error_body(status: u16, body: &str) -> AnilistError {
    match serde_json::from_str::<GraphQLResp<serde_json::Value>>(body) {
        Ok(GraphQLResp { errors: Some(errors), .. }) if !errors.is_empty() => {
            classify_graphql_errors(errors, Some(status))
        }
        _ => AnilistError::HttpStatus(status),
    }
}

/// A 2xx body: the `data`, or the classified `errors[]`.
fn parse_success<T: for<'de> Deserialize<'de>>(body: &str) -> Result<T, AnilistError> {
    let parsed: GraphQLResp<T> =
        serde_json::from_str(body).map_err(|e| AnilistError::Decode(e.to_string()))?;
    if let Some(errors) = parsed.errors.filter(|e| !e.is_empty()) {
        return Err(classify_graphql_errors(errors, None));
    }
    parsed.data.ok_or(AnilistError::MissingData)
}

/// A 2xx body read whole: its `data` (kept even beside an `errors[]`, which a
/// mutation that ran but failed in a nested field answers with) and its
/// classified `errors[]`, if any.
#[derive(Debug, PartialEq)]
pub(crate) struct RawAnswer {
    pub data:  Option<serde_json::Value>,
    pub error: Option<AnilistError>,
}

/// A 2xx body as a `RawAnswer`; only unreadable JSON is an error.
fn parse_raw(body: &str) -> Result<RawAnswer, AnilistError> {
    let parsed: GraphQLResp<serde_json::Value> =
        serde_json::from_str(body).map_err(|e| AnilistError::Decode(e.to_string()))?;
    Ok(RawAnswer {
        data:  parsed.data.filter(|d| !d.is_null()),
        error: parsed.errors.filter(|e| !e.is_empty()).map(|e| classify_graphql_errors(e, None)),
    })
}

/// POST a GraphQL operation with retry on 429/5xx. Backoff: 1s, 2s, 4s.
pub(crate) async fn graphql_post<V: Serialize, T: for<'de> Deserialize<'de>>(
    token:     &str,
    query:     &str,
    variables: V,
) -> Result<T, AnilistError> {
    graphql_send(token, query, variables, MAX_RETRIES, None, parse_success::<T>).await
}

/// One POST with NO retry of any kind (not on a timeout, a 429 or a 5xx), the
/// 2xx body answered whole (`RawAnswer`): for `ToggleFavourite`, where a
/// retried request whose first copy did land flips the favourite straight
/// back, and where the caller must tell "refused before any change" (an `Err`
/// of Unauthorized / RateLimited / a 4xx) from "may have run" (a timeout, a
/// 5xx, a lost body, or a 200 that carries `errors[]`).
pub(crate) async fn graphql_post_once<V: Serialize>(
    token:     &str,
    query:     &str,
    variables: V,
) -> Result<RawAnswer, AnilistError> {
    graphql_send(token, query, variables, 1, None, parse_raw).await
}

/// `graphql_post` for a list write: `check` is tested (and the write recorded)
/// right before every attempt leaves, after any pacer wait, so a check made
/// under `list_write_lock` cannot go stale while the request queues. A refused
/// check answers `Superseded` and sends nothing.
pub(crate) async fn graphql_post_write<V: Serialize, T: for<'de> Deserialize<'de>>(
    token:     &str,
    query:     &str,
    variables: V,
    media_id:  u64,
    check:     Option<WriteCheck<'_>>,
) -> Result<T, AnilistError> {
    let mine: Mutex<Option<Instant>> = Mutex::new(None);
    let hook = || claim_list_write(media_id, check.as_ref(), &mine);
    let res = graphql_send(token, query, variables, MAX_RETRIES, Some(&hook), parse_success::<T>).await;
    // Recorded again on the answer (a read that started while the request
    // was in flight may not have seen it), unless the token was refused or
    // nothing was sent.
    if !matches!(res, Err(AnilistError::Unauthorized) | Err(AnilistError::Superseded)) {
        note_list_write(media_id);
    }
    res
}

/// The error for a failed send. `connect`: `reqwest::Error::is_connect`, so
/// this attempt never opened a connection and wrote nothing. `reached`: some
/// attempt of this call (this one included) may have reached AniList. Only a
/// connect failure with nothing reached before it is `NotSent`; the toggle
/// reads that as refused (nothing ran), every other caller as transient.
fn transport_error(connect: bool, reached: bool, text: String) -> AnilistError {
    if connect && !reached {
        AnilistError::NotSent(text)
    } else {
        AnilistError::Network(text)
    }
}

/// `parse` reads a 2xx body (`parse_success`, or `parse_raw` for the toggle).
async fn graphql_send<V: Serialize, T>(
    token:     &str,
    query:     &str,
    variables: V,
    attempts:  u32,
    before_send: Option<&(dyn Fn() -> bool + Sync)>,
    parse:     fn(&str) -> Result<T, AnilistError>,
) -> Result<T, AnilistError> {
    let body = GraphQLBody { query, variables };

    let mut last_err = AnilistError::Network("no attempts".into());
    // Whether any attempt so far may have reached AniList (a transport error
    // other than a connect failure, or a 5xx). Once true, a later connect
    // failure still answers `Network`, never `NotSent`.
    let mut reached = false;
    for attempt in 0..attempts {
        let backoff = Duration::from_millis(1000u64 << attempt);
        let rb = client()
            .post(ANILIST_API)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .json(&body);
        let resp = match send_paced(rb, backoff, before_send, PaceWait::Queue).await {
            Ok(r) => r,
            Err(PacedError::Blocked) | Err(PacedError::Busy) => return Err(AnilistError::RateLimited),
            Err(PacedError::Refused) => return Err(AnilistError::Superseded),
            Err(PacedError::Http(e)) => {
                let connect = e.is_connect();
                let transient = e.is_timeout() || connect;
                reached |= !connect;
                last_err = transport_error(connect, reached, e.to_string());
                if transient && attempt + 1 < attempts {
                    tokio::time::sleep(backoff).await;
                    continue;
                }
                return Err(last_err);
            }
        };

        let status = resp.status().as_u16();

        if status == 401 {
            return Err(AnilistError::Unauthorized);
        }
        if status == 429 || (500..=599).contains(&status) {
            // A 429 is refused before the operation runs; a 5xx may follow one
            // that ran.
            reached |= status != 429;
            last_err = if status == 429 {
                AnilistError::RateLimited
            } else {
                AnilistError::HttpStatus(status)
            };
            if attempt + 1 < attempts {
                // A 429 already parked the pacer (or, for an urgent request
                // sent without it, the block mirror, which ends that retry at
                // once) for its Retry-After; a 5xx waits out the plain backoff.
                if status != 429 {
                    tokio::time::sleep(backoff).await;
                }
                continue;
            }
            return Err(last_err);
        }
        let text = match resp.text().await {
            Ok(t) => t,
            Err(_) => return Err(AnilistError::Network("body read failed".into())),
        };
        if !(200..300).contains(&status) {
            return Err(classify_error_body(status, &text));
        }
        return parse(&text);
    }

    Err(last_err)
}

// ---------------------------------------------------------------------------
// GraphQL operations
// ---------------------------------------------------------------------------

const SEARCH_QUERY: &str = "
query ($search: String) {
  Page(perPage: 5) {
    media(search: $search, type: ANIME, sort: POPULARITY_DESC) {
      id
      idMal
      episodes
      status
      title { romaji english native }
      mediaListEntry { id status progress startedAt { year month day } }
    }
  }
}
";

const MEDIA_QUERY: &str = "
query ($mediaId: Int) {
  Media(id: $mediaId, type: ANIME) {
    id idMal episodes status
    mediaListEntry { id status progress startedAt { year month day } }
  }
}
";

/// Walks a single SEQUEL edge from a starting Media. Used by the
/// season-aware resolver to map Aura's `season > 1` requests onto
/// AniList's per-cour entries when a popularity-sorted title search
/// returns the franchise root (season 1) instead of the sequel the
/// user is actually watching. One hop per call; the caller iterates
/// `lookup_season - 1` times to reach season N.
const RELATIONS_QUERY: &str = "
query ($mediaId: Int) {
  Media(id: $mediaId, type: ANIME) {
    relations {
      edges {
        relationType
        node { id idMal episodes status }
      }
    }
  }
}
";

/// What one `SaveMediaListEntry` sends. Only the `Some` fields are declared in
/// the document AND put in `variables`: AniList reads a variable sent as JSON
/// `null` as "clear this field" (an explicit `completedAt: null` wipes the
/// date, a `private: null` or `scoreRaw: null` likewise), while a variable
/// that is absent leaves the field untouched. So a `None` is never serialized.
#[derive(Default, Clone, Debug)]
pub(crate) struct SaveArgs {
    pub status:       Option<&'static str>,
    pub progress:     Option<u32>,
    /// 0..=100 whatever the user's score format; 0 clears the score.
    pub score_raw:    Option<u32>,
    pub private:      Option<bool>,
    pub started_at:   Option<FuzzyDate>,
    pub completed_at: Option<FuzzyDate>,
}

/// The entry a save returned (`score` read back in POINT_100).
#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
pub(crate) struct SavedEntry {
    pub id:       u64,
    #[serde(default, deserialize_with = "de_null_default")]
    pub status:   String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub progress: u32,
    #[serde(rename(deserialize = "score"), default, deserialize_with = "de_score100")]
    pub score100: u32,
    #[serde(default, deserialize_with = "de_null_default")]
    pub private:  bool,
}

/// A nullable GraphQL scalar read as its type's default when null.
pub(crate) fn de_null_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// `score(format: POINT_100)` is a Float on the wire; whole points 0..=100.
pub(crate) fn de_score100<'de, D>(d: D) -> Result<u32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = Option::<f64>::deserialize(d)?.unwrap_or(0.0);
    Ok(if v.is_finite() { v.round().clamp(0.0, 100.0) as u32 } else { 0 })
}

fn fuzzy_json(d: FuzzyDate) -> serde_json::Value {
    serde_json::json!({ "year": d.year, "month": d.month, "day": d.day })
}

/// Build the `SaveMediaListEntry` document and its variables for `args`. The
/// document declares exactly the variables the map carries, and none is null.
pub(crate) fn build_save(media_id: u64, args: &SaveArgs) -> (String, serde_json::Map<String, serde_json::Value>) {
    let mut decls: Vec<String> = Vec::new();
    let mut uses: Vec<String> = Vec::new();
    let mut vars = serde_json::Map::new();
    let mut put = |name: &str, ty: &str, value: serde_json::Value| {
        decls.push(format!("${name}: {ty}"));
        uses.push(format!("{name}: ${name}"));
        vars.insert(name.to_string(), value);
    };
    put("mediaId", "Int", serde_json::json!(media_id));
    if let Some(s) = args.status {
        put("status", "MediaListStatus", serde_json::json!(s));
    }
    if let Some(p) = args.progress {
        put("progress", "Int", serde_json::json!(p));
    }
    if let Some(sc) = args.score_raw {
        put("scoreRaw", "Int", serde_json::json!(sc.min(100)));
    }
    if let Some(pr) = args.private {
        put("private", "Boolean", serde_json::json!(pr));
    }
    if let Some(d) = args.started_at {
        put("startedAt", "FuzzyDateInput", fuzzy_json(d));
    }
    if let Some(d) = args.completed_at {
        put("completedAt", "FuzzyDateInput", fuzzy_json(d));
    }
    let doc = format!(
        "mutation ({}) {{ SaveMediaListEntry({}) {{ id status progress private score(format: POINT_100) }} }}",
        decls.join(", "),
        uses.join(", "),
    );
    (doc, vars)
}

/// One lock for every AniList list write in the process. A read-then-write
/// sequence that must not interleave with another writer (the Planning sync's
/// "no entry, so create PLANNING") holds it across its check and its save;
/// `save_entry` takes it for its own save. Taken BEFORE the pacer, never after.
pub(crate) fn list_write_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Entries this process saved, and when (bounded): lets a writer that read
/// the list a while ago see that someone in Aura wrote an id since. A full
/// record evicts only its OLDEST entry, and the cap holds about 5.7 min of
/// writes even at the pacer's fastest (90/min), far beyond planSync's 30 s
/// read window, so a live record is never the one dropped.
const LIST_WRITES_CAP: usize = 512;
const LIST_WRITES_TTL: Duration = Duration::from_secs(15 * 60);

/// The write records plus `evicted_through`: the newest stamp ever dropped.
/// An id whose record is gone reads as "written" for any read that started at
/// or before that stamp, so a lost record makes the caller re-read (fail
/// safe), never skip its re-read.
#[derive(Default, Debug)]
struct ListWrites {
    at: HashMap<u64, Instant>,
    evicted_through: Option<Instant>,
}

impl ListWrites {
    fn drop_stamp(&mut self, at: Instant) {
        if self.evicted_through.map_or(true, |e| e < at) {
            self.evicted_through = Some(at);
        }
    }

    fn note(&mut self, media_id: u64, now: Instant) {
        if !self.at.contains_key(&media_id) && self.at.len() >= LIST_WRITES_CAP {
            let mut expired: Vec<(u64, Instant)> = Vec::new();
            for (id, at) in &self.at {
                if now.saturating_duration_since(*at) >= LIST_WRITES_TTL {
                    expired.push((*id, *at));
                }
            }
            for (id, at) in expired {
                self.at.remove(&id);
                self.drop_stamp(at);
            }
            if self.at.len() >= LIST_WRITES_CAP {
                if let Some((id, at)) = self.at.iter().min_by_key(|(_, at)| **at).map(|(i, a)| (*i, *a)) {
                    self.at.remove(&id);
                    self.drop_stamp(at);
                }
            }
        }
        self.at.insert(media_id, now);
    }

    fn written_since(&self, media_id: u64, since: Instant) -> bool {
        match self.at.get(&media_id) {
            Some(at) => *at >= since,
            None => self.evicted_through.is_some_and(|e| e >= since),
        }
    }

    /// Test `check` (ignoring this write's own earlier stamp `mine`), then
    /// record the write at `now`. `false`: another writer saved one of the
    /// checked ids since the caller's read, and nothing is recorded.
    fn claim(&mut self, media_id: u64, check: Option<&WriteCheck<'_>>, mine: &mut Option<Instant>, now: Instant) -> bool {
        if let Some(c) = check {
            // The read is too old to speak for edits made OUTSIDE Aura (the
            // website, another device), which no record here can catch.
            if c.max_age.is_some_and(|m| now.saturating_duration_since(c.since) >= m) {
                return false;
            }
            let other = c.ids.iter().any(|id| {
                let own = *id == media_id && mine.is_some_and(|m| self.at.get(id) == Some(&m));
                !own && self.written_since(*id, c.since)
            });
            if other {
                return false;
            }
        }
        self.note(media_id, now);
        *mine = Some(now);
        true
    }
}

fn list_writes() -> &'static Mutex<ListWrites> {
    static WRITES: OnceLock<Mutex<ListWrites>> = OnceLock::new();
    WRITES.get_or_init(|| Mutex::new(ListWrites::default()))
}

fn note_list_write(media_id: u64) {
    if let Ok(mut g) = list_writes().lock() {
        g.note(media_id, Instant::now());
    }
}

/// Did Aura save `media_id` at or after `since`? A record that was dropped
/// reads as yes when it may have been, so a caller re-reads rather than trust
/// a read that could be stale. A poisoned record reads as yes too.
pub(crate) fn list_written_since(media_id: u64, since: Instant) -> bool {
    list_writes().lock().map_or(true, |g| g.written_since(media_id, since))
}

/// The last check of a guarded list write: no id in `ids` may have been saved
/// by another Aura writer at or after `since` (the caller's read), and, with
/// `max_age`, the read must still be younger than that when the request
/// leaves. The age is tested at SEND time, after any pacer wait (a 429 can
/// park the pacer for up to `RETRY_AFTER_CAP`), so a caller's freshness window
/// holds however long the write queued.
#[derive(Clone, Copy, Debug)]
pub(crate) struct WriteCheck<'a> {
    pub ids:     &'a [u64],
    pub since:   Instant,
    pub max_age: Option<Duration>,
}

/// Right before a list write leaves: test `check`, then record the write,
/// both under the record lock, so another writer's record lands either before
/// the check (which then refuses) or after this write was already on its way.
/// `mine` is this write's own last stamp, so its own retry is not mistaken for
/// another writer.
fn claim_list_write(media_id: u64, check: Option<&WriteCheck<'_>>, mine: &Mutex<Option<Instant>>) -> bool {
    let Ok(mut g) = list_writes().lock() else { return check.is_none() };
    let Ok(mut mine) = mine.lock() else { return false };
    g.claim(media_id, check, &mut mine, Instant::now())
}

/// One `SaveMediaListEntry` carrying only what `args` sets. `mediaId` alone
/// upserts the user's entry for that media. Holds `list_write_lock`; the
/// shutdown flush takes it only when free (it must not queue), and a guarded
/// writer that holds it (planSync) re-checks right before its own send, so
/// the flush is never overwritten by a write decided before it.
pub(crate) async fn save_entry(token: &str, media_id: u64, args: &SaveArgs) -> Result<SavedEntry, AnilistError> {
    let _guard = if is_urgent() {
        list_write_lock().try_lock().ok()
    } else {
        Some(list_write_lock().lock().await)
    };
    save_entry_unlocked(token, media_id, args, None).await
}

/// `save_entry` for a caller that already holds `list_write_lock`. `check`, when
/// set, is re-tested right before the request leaves (`graphql_post_write`).
pub(crate) async fn save_entry_unlocked(
    token: &str,
    media_id: u64,
    args: &SaveArgs,
    check: Option<WriteCheck<'_>>,
) -> Result<SavedEntry, AnilistError> {
    #[derive(Deserialize)]
    struct SaveResp {
        #[serde(rename = "SaveMediaListEntry", default)]
        save: Option<SavedEntry>,
    }
    let (doc, vars) = build_save(media_id, args);
    let res: SaveResp = graphql_post_write(token, &doc, serde_json::Value::Object(vars), media_id, check).await?;
    res.save.ok_or(AnilistError::MissingData)
}

/// Today's LOCAL calendar date, for `startedAt` (day precision, no chrono):
/// the user's own day, with the offset (daylight saving included) in force
/// now. It was the UTC day, so an evening watch in the Americas was dated
/// tomorrow on AniList (and a morning one in Asia yesterday).
pub(crate) fn today_local() -> FuzzyDate {
    let local_secs = now_secs() as i64 + crate::devlog::local_utc_offset_minutes() as i64 * 60;
    let (year, month, day) = crate::scrobble_simkl::civil_from_days(local_secs.div_euclid(86_400));
    FuzzyDate { year: year as i32, month, day }
}

/// Day-precision completion date threaded from a History item's
/// `played_at`. AniList's `FuzzyDateInput` is `{ year, month, day }`
/// with no time component, so this is the finest granularity the API
/// accepts for backdating a completion.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FuzzyDate {
    pub year:  i32,
    pub month: u32,
    pub day:   u32,
}

/// Parse the leading `YYYY-MM-DD` out of a date or an ISO 8601 timestamp.
/// String-sliced rather than pulled through a date crate to avoid adding
/// a `chrono` dependency for one field. The History push passes the row's
/// LOCAL day (`played_on`, computed by the frontend, which knows the
/// daylight-saving offset of a past date); a bare `played_at`
/// (`2026-07-12T21:04:00.000Z`) gives the UTC day, the fallback for a
/// caller that sends no `played_on`.
pub fn parse_fuzzy_date(iso: &str) -> Option<FuzzyDate> {
    let date = iso.get(0..10)?;
    let mut parts = date.split('-');
    let year:  i32 = parts.next()?.parse().ok()?;
    let month: u32 = parts.next()?.parse().ok()?;
    let day:   u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() { return None; }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(FuzzyDate { year, month, day })
}

/// What `save_progress` actually did, so the manual-scrobble command
/// can build a legible toast ("AniList progress set to 12") instead of
/// a bare Ok. The automatic scrobble callers ignore the payload.
#[derive(Clone, Debug)]
pub enum SaveOutcome {
    /// A write went out. `completed` reflects whether we marked the
    /// entry COMPLETED (progress reached the entry total).
    Saved { progress: u32, total: Option<u32>, completed: bool },
    /// The user's tracked progress was already at/ahead of ours, so we
    /// left it untouched. Still a success from the caller's view.
    AlreadyAhead { progress: u32 },
    /// Not applicable: session not flagged anime, or no AniList token.
    /// The automatic path treats this as a silent no-op.
    NotApplicable,
    /// The session id could not be resolved to an AniList media id
    /// (non-IMDB, non-anime-prefix shape, or no episode number).
    Unresolvable,
}

#[derive(Deserialize, Debug, Clone)]
#[allow(dead_code)] // id_mal kept for future MAL cross-mapping work
pub struct MediaInfo {
    pub id:       u64,
    #[serde(rename = "idMal", default)]
    pub id_mal:   Option<u64>,
    #[serde(default)]
    pub episodes: Option<u32>,
    /// AniList release status — one of `FINISHED`, `RELEASING`,
    /// `NOT_YET_RELEASED`, `CANCELLED`, `HIATUS`. Aura uses this as
    /// an additional wrong-mapping signal: when the id-map (Fribb)
    /// hands us an entry that's `NOT_YET_RELEASED` but the user is
    /// requesting progress > 0, the mapping is almost certainly off
    /// (Fribb has Frieren's cour rows in the wrong order, for
    /// example, mapping S2 → S3's anilist_id). The existing
    /// `episodes >= episode_num` guard didn't fire for unaired
    /// entries because `episodes` is None until the schedule is set.
    #[serde(default)]
    pub status:   Option<String>,
    #[serde(rename = "mediaListEntry", default)]
    pub media_list_entry: Option<MediaListEntry>,
}

#[derive(Deserialize, Debug, Clone)]
#[allow(dead_code)] // id and status are surfaced for diagnostics / future UI
pub struct MediaListEntry {
    pub id:       u64,
    pub status:   String,
    pub progress: u32,
    /// The entry's start date. A `year` that is Some means it is set.
    #[serde(rename = "startedAt", default)]
    pub started_at: Option<FuzzyDateOut>,
}

/// A FuzzyDate as AniList returns it (every part nullable). Only the year is
/// read: a year that is Some is what "the date is set" means.
#[derive(Deserialize, Debug, Clone, Copy, Default)]
pub struct FuzzyDateOut {
    #[serde(default)]
    pub year: Option<i32>,
}

#[derive(Deserialize, Debug)]
struct SearchResponse {
    #[serde(rename = "Page")]
    page: SearchPage,
}

#[derive(Deserialize, Debug)]
struct SearchPage {
    media: Vec<MediaInfo>,
}

#[derive(Deserialize, Debug)]
struct MediaResponse {
    #[serde(rename = "Media")]
    media: Option<MediaInfo>,
}

/// Minimal Media shape returned by the relations query — only the
/// fields needed to decide whether a sequel candidate is the right
/// cour. Re-fetched via fetch_media at the end of the walk to pick
/// up `mediaListEntry`, which the relations payload doesn't include.
#[derive(Deserialize, Debug, Clone)]
struct RelationNode {
    id: u64,
    /// Episode count surfaced for log diagnostics; the walk's final
    /// is_plausible_target check looks at the destination Media's
    /// episodes rather than the intermediate node's.
    #[allow(dead_code)]
    #[serde(default)]
    episodes: Option<u32>,
    #[serde(default)]
    status: Option<String>,
}

#[derive(Deserialize, Debug)]
struct RelationEdge {
    #[serde(rename = "relationType", default)]
    relation_type: String,
    node: RelationNode,
}

#[derive(Deserialize, Debug)]
struct RelationsPayload {
    #[serde(default)]
    edges: Vec<RelationEdge>,
}

#[derive(Deserialize, Debug)]
struct RelationsMedia {
    #[serde(default)]
    relations: Option<RelationsPayload>,
}

#[derive(Deserialize, Debug)]
struct RelationsResponse {
    #[serde(rename = "Media")]
    media: Option<RelationsMedia>,
}

async fn search_anilist(token: &str, title: &str) -> Result<Vec<MediaInfo>, AnilistError> {
    let resp: SearchResponse =
        graphql_post(token, SEARCH_QUERY, serde_json::json!({ "search": title })).await?;
    Ok(resp.page.media)
}

async fn fetch_media(token: &str, anilist_id: u64) -> Result<MediaInfo, AnilistError> {
    let resp: MediaResponse =
        graphql_post(token, MEDIA_QUERY, serde_json::json!({ "mediaId": anilist_id as i64 })).await?;
    resp.media.ok_or(AnilistError::NotFound)
}

/// Fetch the SEQUEL relation edges from a Media. Returns the bare
/// nodes (not full MediaInfo) — the caller traverses to a target
/// hop and only fetches full Media for the final pick.
async fn fetch_sequel_node(token: &str, anilist_id: u64) -> Result<Option<RelationNode>, AnilistError> {
    let resp: RelationsResponse = graphql_post(
        token,
        RELATIONS_QUERY,
        serde_json::json!({ "mediaId": anilist_id as i64 }),
    )
    .await?;
    let edges = resp
        .media
        .and_then(|m| m.relations)
        .map(|r| r.edges)
        .unwrap_or_default();
    Ok(edges.into_iter().find(|e| e.relation_type == "SEQUEL").map(|e| e.node))
}

/// Walk N SEQUEL hops from `start_id`, returning a fully-populated
/// MediaInfo for the destination. Returns Ok(None) when the chain
/// runs out (no SEQUEL edge) before reaching the target hop, or when
/// the destination Media fails the plausible-target check (e.g. the
/// chosen sequel is NOT_YET_RELEASED — the user can't be watching
/// episode N of an unaired entry).
async fn walk_sequel_chain(
    token: &str,
    start_id: u64,
    hops: u32,
    episode_num: u32,
) -> Result<Option<MediaInfo>, AnilistError> {
    if hops == 0 {
        return Ok(None);
    }
    let mut current_id = start_id;
    for hop in 0..hops {
        let next = match fetch_sequel_node(token, current_id).await {
            Ok(Some(n)) => n,
            Ok(None) => {
                crate::devlog!(
                    info, "scrobble",
                    "AniList SEQUEL walk: chain ended at id={current_id} after {} hop(s); needed {hops}",
                    hop,
                );
                return Ok(None);
            }
            Err(e) => return Err(e),
        };
        current_id = next.id;
        // Reject branches that point at an unaired entry while the
        // user is requesting concrete progress — same wrong-mapping
        // signal the id-map / cache resolvers use. Without this an
        // S2→S3 walk could land on a NOT_YET_RELEASED S3 row and
        // silently save progress to the wrong cour again.
        if next.status.as_deref() == Some("NOT_YET_RELEASED") && episode_num > 0 {
            crate::devlog!(
                info, "scrobble",
                "AniList SEQUEL walk: hop {} landed on id={} (NOT_YET_RELEASED); abandoning chain",
                hop + 1, current_id,
            );
            return Ok(None);
        }
    }
    let final_media = fetch_media(token, current_id).await?;
    if is_plausible_target(&final_media, episode_num) {
        Ok(Some(final_media))
    } else {
        crate::devlog!(
            info, "scrobble",
            "AniList SEQUEL walk: final hop id={} rejected (eps={:?} status={:?} ep_num={episode_num})",
            final_media.id, final_media.episodes, final_media.status,
        );
        Ok(None)
    }
}

// ---------------------------------------------------------------------------
// Session id parsing
// ---------------------------------------------------------------------------

/// Anime-provider prefixes that yuna.moe's relations API maps to a
/// canonical AniList id. Keep this aligned with the
/// `match source.to_lowercase()` arms in `aniskip::resolve_mal_id`.
const ANIME_PREFIXES: &[&str] = &["kitsu", "mal", "anilist", "anidb"];

/// Pull the show root from a session id.
///
/// Accepted shapes (in priority order):
///   • `tt0903747`              → `Some("tt0903747")` (IMDb movie)
///   • `tt0903747:1:5`          → `Some("tt0903747")` (IMDb episode)
///   • `kitsu:46474`            → `Some("kitsu:46474")` (anime prefix show)
///   • `kitsu:46474:5`          → `Some("kitsu:46474")` (anime prefix ep)
///   • same for mal / anilist / anidb prefixes
///
/// The anime-prefix branch returns the `<provider>:<id>` slice so the
/// caller has the provider tag for routing — IMDb roots go through the
/// Fribb id-map cour-aware path, anime-prefix roots route through
/// yuna.moe's exact-mapping API (no fuzzy season heuristic needed
/// because AIOMetadata has already encoded the cour-specific provider
/// id).
pub(crate) fn parse_show_id(id: &str) -> Option<&str> {
    let parts: Vec<&str> = id.split(':').collect();
    match parts.as_slice() {
        [first] if first.starts_with("tt") => Some(*first),
        [first, _, _] if first.starts_with("tt") => Some(*first),
        // `kitsu:46474` (2-segment, no episode) — returns whole id.
        [first, _] if ANIME_PREFIXES.contains(&first.to_lowercase().as_str()) => {
            Some(id)
        }
        // `kitsu:46474:5` — slice off the trailing `:<episode>`.
        [first, _, _] if ANIME_PREFIXES.contains(&first.to_lowercase().as_str()) => {
            id.match_indices(':').nth(1).map(|(i, _)| &id[..i])
        }
        _ => None,
    }
}

/// The id-map hit for one episode: the AniList id of the row the Fribb map
/// picked (`anime_id_map::lookup_episode`), plus the episode LOCAL to that
/// cour when the pick moved it (a split season: S2E13 of Slime is Part 2
/// episode 1), else None. Pure, so the cour choice is tested.
fn id_map_hit(
    pick: Option<(crate::anime_id_map::AnimeIdRow, u32)>,
    parsed_episode: u32,
) -> Option<(u64, Option<u32>)> {
    let (row, local) = pick?;
    let anilist_id = row.anilist_id?;
    Some((anilist_id, (local != parsed_episode).then_some(local)))
}

/// The episode an id-map hit is checked and committed with: the cour-local
/// one when the pick moved it, else the session's episode.
fn id_map_commit_episode(cour_local: Option<u32>, episode_num: u32) -> u32 {
    cour_local.unwrap_or(episode_num)
}

/// A season Fribb splits into cours resolves ONLY through its exact cour
/// rows (as `SkipCour::Unresolved` and the list views do): the title search
/// and SEQUEL walk name the first cour or the base season, so a save they
/// pick would write progress onto an entry the episode does not belong to.
fn log_split_season_unresolved(show_id: &str, season: Option<u32>, episode_num: u32, why: &str) {
    crate::devlog!(
        info, "scrobble",
        "AniList: split season {show_id} S{} ep {episode_num} left unresolved ({why}); \
         a split season never falls back to the title search",
        season.unwrap_or(0),
    );
}

/// Did `parse_show_id` return an anime-provider root (vs an IMDb root)?
fn is_anime_prefix_root(show_id: &str) -> bool {
    let Some((provider, _)) = show_id.split_once(':') else { return false; };
    ANIME_PREFIXES.contains(&provider.to_lowercase().as_str())
}

/// Resolve an anime-provider show id to an AniList media id via
/// yuna.moe's relations API. Returns the bare AniList id directly
/// when the provider is already `anilist:N`. For other prefixes, hits
/// `https://relations.yuna.moe/api/ids` and pulls the `anilist`
/// field out of the response.
///
/// Errors / no-match cases (network failure, unrecognised provider,
/// no AniList counterpart) return Ok(None). Callers fall back to the
/// title-search path.
pub(crate) async fn resolve_anilist_id_for_anime_prefix(show_id: &str) -> Result<Option<u64>, String> {
    let Some((source_raw, id_str)) = show_id.split_once(':') else {
        return Ok(None);
    };
    let source = source_raw.to_lowercase();
    let id: u64 = id_str.parse().map_err(|e| format!("bad anime prefix id: {e}"))?;
    if source == "anilist" {
        return Ok(Some(id));
    }
    Ok(yuna_anilist_id(&source, id).await.unwrap_or(None))
}

/// yuna.moe's AniList id for a `kitsu` / `mal` / `anidb` id. `Ok(None)` is an
/// answer (no AniList counterpart, or a provider yuna.moe does not map);
/// `Err(())` is a failed lookup (network, server error, unreadable body) that
/// says nothing about the mapping, so a caller must not cache it as a miss.
pub(crate) async fn yuna_anilist_id(source: &str, id: u64) -> Result<Option<u64>, ()> {
    let api_source = match source {
        "kitsu" | "mal" | "anidb" => source,
        _ => return Ok(None),
    };
    #[derive(serde::Deserialize)]
    struct YunaResponse {
        #[serde(default)]
        anilist: Option<serde_json::Value>,
    }
    let url = format!("https://relations.yuna.moe/api/ids?source={api_source}&id={id}");
    // Reuse the module's pooled client (connection + TLS session reuse) rather
    // than building a fresh one per lookup.
    let resp = match client().get(&url).send().await {
        Ok(r) => r,
        Err(e) => {
            let kind = if e.is_timeout() { "timeout" } else if e.is_connect() { "connect" } else { "send" };
            crate::devlog!(warn, "scrobble", "yuna.moe lookup failed for {api_source}={id}: {kind}");
            return Err(());
        }
    };
    let status = resp.status().as_u16();
    if status == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        crate::devlog!(warn, "scrobble", "yuna.moe HTTP {status} for {api_source}={id}");
        return Err(());
    }
    let parsed: YunaResponse = match resp.json().await {
        Ok(v) => v,
        Err(_) => {
            crate::devlog!(warn, "scrobble", "yuna.moe JSON parse error for {api_source}={id}");
            return Err(());
        }
    };
    // A number today; a numeric string is accepted too.
    Ok(parsed.anilist.and_then(|v| match v {
        serde_json::Value::Number(n) => n.as_u64(),
        serde_json::Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }).filter(|n| *n > 0))
}

/// Parse the episode number from the session id. Movies always return 1
/// (AniList treats movies as 1-episode anime). Series ids
/// `<show>:<season>:<episode>` return the trailing episode component.
/// Anything else returns None and the caller should skip.
fn parse_episode_num(id: &str, media_type: &str) -> Option<u32> {
    if media_type == "movie" {
        return Some(1);
    }
    let parts: Vec<&str> = id.split(':').collect();
    match parts.as_slice() {
        [_, _, e] => e.parse().ok(),
        _ => None,
    }
}

/// Parse the season number from the session id (`<show>:<season>:<ep>`).
/// Used to pick the season-specific AniList entry for multi-cour anime
/// — AIOMetadata's split-season patch encodes the cour into this slot,
/// and that's a more reliable cour signal than the frontend
/// VideoEntry's `season` field (which can carry the library's merged
/// shape for shows that Stremio collapses to "season 1, 35 episodes").
fn parse_season_num(id: &str, media_type: &str) -> Option<u32> {
    if media_type == "movie" {
        return None;
    }
    let parts: Vec<&str> = id.split(':').collect();
    match parts.as_slice() {
        [_, s, _] => s.parse().ok(),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/// Resolution helper extracted from the inline cache-or-search match in
/// `save_progress` so the new id-map path can fall through cleanly when
/// its fetch_media returns NotFound or the wrong-season heuristic miss.
/// Mirrors the legacy three-branch cache/search behaviour exactly.
/// True when a Media we just fetched is plausibly the user's
/// target — episode count accommodates the requested episode AND
/// the show is actually airing (or finished). A
/// `NOT_YET_RELEASED` entry hit while requesting progress > 0 is
/// almost always a Fribb id-map mis-mapping (an unaired cour ends
/// up at an earlier cour's index, e.g. Frieren tt22248376 season=2
/// pointing at "Sousou no Frieren 3rd Season"). Rejecting it
/// pushes the resolver to fall through to the title-search path.
fn is_plausible_target(m: &MediaInfo, episode_num: u32) -> bool {
    let episode_ok = m.episodes.map(|e| e >= episode_num).unwrap_or(true);
    let status_ok  = m.status.as_deref() != Some("NOT_YET_RELEASED") || episode_num == 0;
    episode_ok && status_ok
}

async fn resolve_via_cache_or_search(
    access: &str,
    cached: &Option<CachedMedia>,
    title: &str,
    show_id: &str,
    episode_num: u32,
    season: Option<u32>,
) -> Result<MediaInfo, AnilistError> {
    match cached {
        Some(c) if c.episodes.map(|e| e >= episode_num).unwrap_or(true) => {
            crate::devlog!(
                info, "scrobble",
                "AniList cache hit: show={} → anilist_id={} (episodes={:?})",
                show_id, c.anilist_id, c.episodes,
            );
            match fetch_media(access, c.anilist_id).await {
                Ok(m) if is_plausible_target(&m, episode_num) => Ok(m),
                Ok(m) => {
                    // Cached id resolves to an entry that can't be
                    // what the user is watching (most often a
                    // NOT_YET_RELEASED cour the prior version cached
                    // before the wrong-mapping guard existed). Drop
                    // it from cache so subsequent runs don't keep
                    // hitting the same dead end, then search.
                    let reason = if m.status.as_deref() == Some("NOT_YET_RELEASED") {
                        "status=NOT_YET_RELEASED"
                    } else {
                        "episodes insufficient"
                    };
                    crate::devlog!(
                        warn, "scrobble",
                        "AniList cached id {} rejected ({reason}) for ep {episode_num} — \
                         invalidating cache row and re-searching for \"{title}\"",
                        c.anilist_id,
                    );
                    if let Ok(mut g) = cache_lock().lock() {
                        // Walk every key that points at this anilist_id
                        // and remove. We don't have the cache_key here
                        // (intentional — keeps this helper reusable);
                        // a tiny value-scan is fine since the map is
                        // small (one entry per (show, cour) pair).
                        g.by_show.retain(|_, v| v.anilist_id != c.anilist_id);
                    }
                    search_and_pick(access, title, episode_num, season).await
                }
                Err(AnilistError::NotFound) => {
                    crate::devlog!(
                        warn, "scrobble",
                        "AniList cached id {} returned NotFound — falling back to title search for \"{}\"",
                        c.anilist_id, title,
                    );
                    search_and_pick(access, title, episode_num, season).await
                }
                Err(e) => Err(e),
            }
        }
        // The cached entry does NOT cover this episode number, but we have already
        // searched for a better one and found none. Reuse it rather than paying
        // for the same fruitless search + SEQUEL-walk on every single episode.
        // `is_plausible_target` is deliberately NOT applied: we know it is
        // implausible by episode count, and are accepting it anyway because it is
        // the best AniList has. commit_progress clamps to its episode total, which
        // is the same outcome the search was reaching by a much longer road.
        Some(c) if no_better_target_fresh(c) => {
            crate::devlog!(
                info, "scrobble",
                "AniList: cached id={} has only {:?} episodes (< requested ep {}), but a prior \
                 search found no better entry for show={} — reusing it without re-searching",
                c.anilist_id, c.episodes, episode_num, show_id,
            );
            fetch_media(access, c.anilist_id).await
        }
        Some(c) => {
            crate::devlog!(
                info, "scrobble",
                "AniList cache inconsistent: cached episodes={:?} < requested ep={} — re-searching",
                c.episodes, episode_num,
            );
            search_and_pick(access, title, episode_num, season).await
        }
        None => {
            crate::devlog!(
                info, "scrobble",
                "AniList cache miss for show={} — searching by title \"{}\"",
                show_id, title,
            );
            search_and_pick(access, title, episode_num, season).await
        }
    }
}

/// Steps 3-6 of a scrobble save, shared by the heuristic resolver and the
/// addon-embedded fast path: clamp the episode to the entry's total, skip when
/// the user's tracked progress already leads, then write CURRENT / COMPLETED.
/// `episode_num` is the episode LOCAL to `media` (the embedded fast path passes
/// the addon's cour-local value; the heuristic path passes the user's absolute
/// ep, which clamps to the entry total for split-cour anime). `label` is only
/// used in the log line.
async fn commit_progress(
    access:       &str,
    media:        &MediaInfo,
    episode_num:  u32,
    label:        &str,
    completed_at: Option<FuzzyDate>,
) -> Result<SaveOutcome, AnilistError> {
    // 3. Clamp the candidate to the entry's total. AniList rejects
    //    `progress > episodes`, so clamping turns "user watched ep 34 of a
    //    28-ep entry" into "save 28 + mark COMPLETED".
    let to_save = match media.episodes {
        Some(total) if episode_num > total => total,
        _ => episode_num,
    };
    // 4. Don't clobber user-tracked progress that's ahead of us. Compare
    //    against the clamped value so a user on ep 34 of a 28-ep entry with
    //    list_progress=20 isn't skipped forever.
    let existing = media
        .media_list_entry
        .as_ref()
        .map(|e| e.progress)
        .unwrap_or(0);
    if existing >= to_save {
        crate::devlog!(
            info, "scrobble",
            "AniList: progress already {existing} (>= clamped {to_save}, raw episode={episode_num}); skipping save for {label}",
        );
        return Ok(SaveOutcome::AlreadyAhead { progress: existing });
    }
    // 5. Status: COMPLETED if we know the total and we're at or past it.
    let completed = matches!(media.episodes, Some(total) if to_save >= total);
    let status = if completed { "COMPLETED" } else { "CURRENT" };
    let entry = media.media_list_entry.as_ref();
    let has_start = entry.and_then(|e| e.started_at).and_then(|d| d.year).is_some();
    let first_episode = entry.map_or(true, |e| e.progress == 0);
    let started_at = start_date_for(has_start, first_episode, to_save, completed_at, today_local);
    // Privacy applies only to an entry Aura is about to CREATE; an existing
    // entry's `private` is the user's and is never touched.
    let private = (entry.is_none() && crate::settings::snapshot().anilist_private_entries).then_some(true);
    // 6. Save. completedAt only when marking COMPLETED (backdating a
    //    completion to the original watch date for the manual History path).
    let args = SaveArgs {
        status: Some(status),
        progress: Some(to_save),
        started_at,
        private,
        completed_at: completed_at.filter(|_| completed),
        ..Default::default()
    };
    save_entry(access, media.id, &args).await?;
    let total_str = media.episodes.map(|e| e.to_string()).unwrap_or_else(|| "?".into());
    let fmt_date = |d: Option<FuzzyDate>| {
        d.map(|d| format!("{:04}-{:02}-{:02}", d.year, d.month, d.day)).unwrap_or_else(|| "none".into())
    };
    crate::devlog!(
        info, "scrobble",
        "AniList: saved {}/{} ({}) for {label} (anilist_id={}, raw episode={episode_num}, completedAt={}, startedAt={}, private={})",
        to_save, total_str, status, media.id,
        fmt_date(args.completed_at), fmt_date(args.started_at), args.private.is_some(),
    );
    Ok(SaveOutcome::Saved { progress: to_save, total: media.episodes, completed })
}

/// The `startedAt` a progress save sends: only when the entry has no start
/// date and nothing tracked yet (no entry, or progress 0), so a date the user
/// set is never touched. A live save (`watched_at` None) sends today (the local day).
/// The History path sends its row's watch date only when that row IS the
/// entry's first episode (`to_save == 1`): History pushes an entry's HIGHEST
/// episode (and pushes newest first), so the row's date is usually the last
/// watch, and a start date once set is never corrected. Otherwise nothing is
/// sent: no start date beats a wrong one.
fn start_date_for(
    has_start: bool,
    first_episode: bool,
    to_save: u32,
    watched_at: Option<FuzzyDate>,
    today: impl FnOnce() -> FuzzyDate,
) -> Option<FuzzyDate> {
    if has_start || !first_episode {
        return None;
    }
    match watched_at {
        Some(d) => (to_save == 1).then_some(d),
        None => Some(today()),
    }
}

/// Save scrobble progress to AniList for the given session. No-op when:
///   * `sess.is_anime` is false AND no addon-embedded AniList id was supplied
///   * No AniList token is stored for `scope`
///   * Session id can't be parsed (non-IMDB shape)
///   * Existing progress on AniList is already >= our episode
///
/// Best-effort. Errors are returned so the caller can clear tokens on
/// Unauthorized; everything else is a "log and move on" outcome.
pub async fn save_progress<R: Runtime>(
    app:          &AppHandle<R>,
    scope:        &str,
    sess:         &ScrobbleSession,
    completed_at: Option<FuzzyDate>,
) -> Result<SaveOutcome, AnilistError> {
    // An addon that attached an explicit AniList media id + episode has told us
    // outright that this is an AniList-tracked title. That is direct evidence,
    // so it outranks `is_anime`, which is a heuristic over genres / original
    // language / id prefixes and returns false for plenty of real anime (an
    // IMDB-id'd series whose meta carries neither an Anime genre nor a resolved
    // MAL id). Without this the embedded fast path 20 lines below was
    // unreachable precisely when it was most valuable.
    let has_embedded_id = matches!(
        (sess.anilist_id, sess.anilist_episode),
        (Some(aid), Some(ep)) if aid > 0 && ep > 0
    );
    if !sess.is_anime && !has_embedded_id {
        return Ok(SaveOutcome::NotApplicable);
    }
    let Some(token_obj) = scrobble_auth::read_token_for("anilist", scope) else {
        return Ok(SaveOutcome::NotApplicable);
    };
    let access = token_obj.access_token;

    // ── Fast path: addon-embedded AniList id + cour-local episode ──
    // AIOMetadata attaches the exact AniList media id and the episode number
    // LOCAL to that entry on each video (Aura<->AIOMetadata scrobble contract).
    // When both are present we save straight to that entry and skip the whole
    // Fribb id-map / title-search / sequel-walk / offset stack: the addon owns
    // the numbering scheme, so this is both exact and immune to the Fribb
    // dataset drift that periodically breaks the heuristic path. On a NotFound
    // (bad/stale embedded id) we fall through to the heuristic resolver.
    if let (Some(aid), Some(local_ep)) = (sess.anilist_id, sess.anilist_episode) {
        if aid > 0 && local_ep > 0 {
            crate::devlog!(
                info, "scrobble",
                "AniList embedded id (addon-provided): show=\"{}\" → anilist_id={aid} episode={local_ep}; skipping heuristic resolution",
                sess.title,
            );
            match fetch_media(&access, aid).await {
                Ok(media) => {
                    return commit_progress(&access, &media, local_ep, &format!("\"{}\" (embedded)", sess.title), completed_at).await;
                }
                Err(AnilistError::NotFound) => {
                    crate::devlog!(
                        warn, "scrobble",
                        "AniList embedded id {aid} returned NotFound — falling back to heuristic resolution for \"{}\"",
                        sess.title,
                    );
                }
                Err(e) => return Err(e),
            }
        }
    }

    // Everything below is heuristic resolution (Fribb id-map, title search,
    // sequel walk). That is only defensible for a title our own detector agrees
    // is anime. When the sole reason we got past the gate was an addon-supplied
    // id, and that id failed to resolve, stop here: title-searching AniList for
    // a show it may not track at all risks writing progress to the wrong entry.
    if !sess.is_anime {
        crate::devlog!(
            info, "scrobble",
            "AniList: embedded id did not resolve and is_anime=false for \"{}\"; not falling back to heuristics",
            sess.title,
        );
        return Ok(SaveOutcome::Unresolvable);
    }

    let Some(show_id) = parse_show_id(&sess.imdb_id) else {
        crate::devlog!(
            info, "scrobble",
            "AniList: skipping non-IMDB session id ({})",
            sess.imdb_id,
        );
        return Ok(SaveOutcome::Unresolvable);
    };
    let Some(parsed_episode) = parse_episode_num(&sess.imdb_id, &sess.media_type) else {
        return Ok(SaveOutcome::Unresolvable);
    };
    // Prefer the VideoEntry-authoritative absolute episode number (set
    // by App.tsx from active.episode_num) over the id-string's trailing
    // segment. After AIOMetadata's split-season patch, the id encodes
    // cour-relative episodes (e.g. `tt…:2:6` for absolute ep 34); but
    // AniList for most multi-cour anime has a SINGLE entry covering all
    // cours with a flat 1..N episode list, so sending the cour-relative
    // value (6) silently misaligns with whatever AniList has (where 6
    // is cour 1 ep 6, not cour 2 ep 6).
    //
    // Fallback to the id-parse when sess.episode_num is missing — that
    // path covers movies and older addons whose VideoEntry doesn't
    // populate the field.
    let episode_num: u32 = sess.episode_num.unwrap_or(parsed_episode);

    // Prefer the id-string season over sess.season for multi-cour
    // lookup. After AIOMetadata's split-season patch, `tt…:N:M` carries
    // the authoritative cour index in N. The VideoEntry-side
    // `sess.season` lags for shows Stremio renders as "season 1, all
    // episodes" — we'd pick the wrong AniList entry every time. Fall
    // back to sess.season only when the id slot is missing.
    let id_season = parse_season_num(&sess.imdb_id, &sess.media_type);
    let lookup_season = id_season.or(sess.season);

    crate::devlog!(
        info, "scrobble",
        "AniList resolve: show=\"{}\" id={} episode_num={} \
         (id_season={:?} sess.season={:?} → lookup_season={:?}; sess.episode_num={:?})",
        sess.title, show_id, episode_num,
        id_season, sess.season, lookup_season, sess.episode_num,
    );

    // 0. Resolve the AniList id. Two paths:
    //    a) Anime-provider prefix (`kitsu:46474`, `mal:N`, `anilist:N`,
    //       `anidb:N`) — yuna.moe direct mapping. Exact, no fuzzy
    //       heuristic; AIOMetadata has already encoded the cour-
    //       specific provider id so we don't need Fribb's season index.
    //       `anilist:N` is even shorter: N IS the anilist id.
    //    b) IMDb (`ttN`) — Fribb/anime-lists id-map with the
    //       `season - 1` heuristic for multi-cour anime. Falls back to
    //       title search down-stream when the heuristic misses.
    // Set when the id map picked one cour of a split season: the episode
    // number local to that entry, used ONLY for the id-map hit (a fallback to
    // the cache / search keeps the old absolute-episode behaviour).
    let mut cour_local_episode: Option<u32> = None;
    let id_map_anilist_id = if is_anime_prefix_root(show_id) {
        match resolve_anilist_id_for_anime_prefix(show_id).await {
            Ok(Some(id)) => {
                crate::devlog!(
                    info, "scrobble",
                    "AniList anime-prefix resolved: show={} → anilist_id={}",
                    show_id, id,
                );
                Some(id)
            }
            Ok(None) => {
                crate::devlog!(
                    info, "scrobble",
                    "AniList anime-prefix lookup yielded no anilist id for {show_id} — falling through to title search",
                );
                None
            }
            Err(e) => {
                crate::devlog!(warn, "scrobble", "anime-prefix resolve error: {e}");
                None
            }
        }
    } else {
        // A season Fribb splits into several entries (Slime Season 2 Part 1 /
        // Part 2, both TVDB season 2) answers with the cour holding the id's
        // own episode, and the episode LOCAL to that cour (S2E15 is Part 2
        // episode 3). Unsplit seasons answer as `lookup` does.
        let hit = id_map_hit(
            crate::anime_id_map::lookup_episode(show_id, lookup_season, parsed_episode),
            parsed_episode,
        );
        if let Some((anilist_id, local)) = hit {
            cour_local_episode = local;
            crate::devlog!(
                info, "scrobble",
                "AniList id-map hit: show={} → anilist_id={} (cour-local episode {:?}; skipping title search)",
                show_id, anilist_id, cour_local_episode,
            );
        }
        hit.map(|(a, _)| a)
    };

    // 1. Cache lookup. Keyed by show + season so multi-cour anime
    // (Frieren, Demon Slayer, Mushoku Tensei …) doesn't ping-pong a
    // single show_id slot between cours' anilist_ids on alternating
    // saves. Movies and single-cour shows fall back to season=0, which
    // gives them a stable single key just like before.
    let cache_key = format!("{}:{}", show_id, lookup_season.unwrap_or(0));
    // A season Fribb splits into cours (Slime S2 Part 1 / Part 2) names no
    // ONE AniList entry, so the per-season row can never be trusted for it:
    // whichever cour was written last would be reused for the other part's
    // episodes whenever the id map gives no hit (map not installed yet, no
    // cour holds the episode, a rejected or NotFound id-map entry). Such a
    // season neither reads nor writes the row, and a row left from an
    // earlier write is dropped so a later scrobble made before the map is
    // installed cannot reuse it either. Nor does it fall back to the title
    // search when the id map gives no usable cour: that save is Unresolvable
    // (see `log_split_season_unresolved`).
    let split_season = !is_anime_prefix_root(show_id)
        && crate::anime_id_map::is_split_season(show_id, lookup_season);
    let cached_raw = if split_season {
        if let Ok(mut g) = cache_lock().lock() {
            if g.by_show.remove(&cache_key).is_some() {
                crate::devlog!(
                    info, "scrobble",
                    "AniList cache: dropped the per-season row {cache_key} (split season: \
                     its cours are resolved per episode by the id map)",
                );
                save_cache(app, &g);
            }
        }
        None
    } else {
        cache_lock()
            .lock()
            .ok()
            .and_then(|g| g.by_show.get(&cache_key).cloned())
    };
    // Multi-cour cache rows written by a pre-v1 Aura mapped many
    // season > 1 keys to the franchise root's anilist_id (the
    // popularity-search winner before the SEQUEL walk landed). Treat
    // those as misses so a single re-resolve corrects the mapping;
    // season-1 / movie rows aren't affected because v0's behaviour
    // was correct for them.
    let cached = cached_raw.clone().filter(|c| {
        let multi_cour = lookup_season.map(|s| s > 1).unwrap_or(false);
        let fresh = c.resolver_version >= CURRENT_CACHE_VERSION;
        !multi_cour || fresh
    });
    if cached_raw.is_some() && cached.is_none() {
        crate::devlog!(
            info, "scrobble",
            "AniList cache: invalidating stale pre-v{CURRENT_CACHE_VERSION} multi-cour entry \
             for {cache_key} so the SEQUEL-walk path can re-resolve the correct cour",
        );
    }

    // Resolve to an AniList MediaInfo. Four layered strategies, each
    // surfacing a clear log line so the DevConsole shows which path
    // produced the result (or NotFound) without the user having to
    // re-instrument the binary.
    //
    //   • ID-map hit → fetch_media against the Fribb-mapped anilist_id.
    //     On NotFound (rare; stale Fribb data), fall through to cache /
    //     search same as the cached-but-stale path.
    //   • Cached + consistent → fetch_media on the cached id. NotFound
    //     here falls back to search (stale on-disk cache).
    //   • Cached + inconsistent → re-search (the cached entry doesn't
    //     have enough episodes for our ep number).
    //   • Uncached → search.
    // The episode the committed entry counts in: cour-local only while the
    // id-map's cour pick is the entry being written.
    let mut commit_episode = episode_num;
    let media = if let Some(id_anilist) = id_map_anilist_id {
        let map_episode = id_map_commit_episode(cour_local_episode, episode_num);
        match fetch_media(&access, id_anilist).await {
            Ok(m) if is_plausible_target(&m, map_episode) => {
                commit_episode = map_episode;
                m
            }
            Ok(m) => {
                let reason = if m.status.as_deref() == Some("NOT_YET_RELEASED") {
                    "status=NOT_YET_RELEASED while episode_num>0 (Fribb row mis-mapped to unaired cour)"
                } else {
                    "episodes insufficient for the requested episode"
                };
                if split_season {
                    log_split_season_unresolved(show_id, lookup_season, episode_num, "the id-map cour entry was rejected");
                    crate::devlog!(info, "scrobble", "AniList id-map entry {id_anilist} rejected ({reason})");
                    return Ok(SaveOutcome::Unresolvable);
                }
                crate::devlog!(
                    info, "scrobble",
                    "AniList id-map entry {id_anilist} rejected ({reason}) for ep {episode_num} \
                     — falling through to cache/search (multi-season heuristic miss)",
                );
                resolve_via_cache_or_search(&access, &cached, &sess.title, show_id, episode_num, lookup_season).await?
            }
            Err(AnilistError::NotFound) => {
                if split_season {
                    log_split_season_unresolved(show_id, lookup_season, episode_num, "the id-map cour entry returned NotFound");
                    return Ok(SaveOutcome::Unresolvable);
                }
                crate::devlog!(
                    warn, "scrobble",
                    "AniList id-map entry {id_anilist} returned NotFound — falling through to cache/search",
                );
                resolve_via_cache_or_search(&access, &cached, &sess.title, show_id, episode_num, lookup_season).await?
            }
            Err(e) => return Err(e),
        }
    } else {
        if split_season {
            log_split_season_unresolved(show_id, lookup_season, episode_num, "the id map names no cour for this episode");
            return Ok(SaveOutcome::Unresolvable);
        }
        resolve_via_cache_or_search(&access, &cached, &sess.title, show_id, episode_num, lookup_season).await?
    };

    crate::devlog!(
        info, "scrobble",
        "AniList resolved: show={} → anilist_id={} (episodes={:?}, current_list_progress={:?})",
        show_id, media.id, media.episodes,
        media.media_list_entry.as_ref().map(|e| e.progress),
    );

    // 2. Persist mapping (write-through cache). Use the same composite
    // key as the read above so multi-cour shows store one entry per
    // cour.
    //
    // `short_of_request` records the NEGATIVE result: we resolved, and the winner
    // still has fewer episodes than the one we were asked for. That is the
    // "searched and found nothing better" verdict, and it MUST be persisted --
    // otherwise the id-comparison below sees the search returned the same id it
    // already had, decides nothing changed, writes nothing, and the very next
    // episode of the same show re-runs the identical search. That is exactly the
    // loop that burned AniList's rate limit on Dr. STONE.
    let short_of_request = media.episodes.map(|e| e < commit_episode).unwrap_or(false);
    let id_changed = cached.as_ref().map(|c| c.anilist_id) != Some(media.id);
    let verdict_changed = short_of_request != cached.as_ref().map(no_better_target_fresh).unwrap_or(false);
    // A split season never writes the per-season row (see `split_season`):
    // it would hold one cour's id for both parts.
    if !split_season && (id_changed || verdict_changed) {
        if let Ok(mut g) = cache_lock().lock() {
            g.by_show.insert(
                cache_key.clone(),
                CachedMedia {
                    anilist_id:       media.id,
                    episodes:         media.episodes,
                    fetched_at:       now_secs(),
                    resolver_version: CURRENT_CACHE_VERSION,
                    // Only stamp it when the shortfall is real; a normal
                    // resolution clears any stale verdict.
                    no_better_target_at: if short_of_request { Some(now_secs()) } else { None },
                },
            );
            save_cache(app, &g);
        }
        if short_of_request {
            crate::devlog!(
                info, "scrobble",
                "AniList: recorded 'no better target' for {cache_key} (best id={} has {:?} \
                 episodes, needed {episode_num}) — later episodes will skip the search",
                media.id, media.episodes,
            );
        }
    }

    // Steps 3-6 (clamp / skip-if-ahead / status / save) are shared with the
    // addon-embedded fast path near the top of this function.
    commit_progress(&access, &media, commit_episode, &format!("\"{}\"", sess.title), completed_at).await
}

/// Run the search query and pick the best candidate. Prefers entries
/// whose total episode count is >= the user's current episode (filters
/// out single-cour seasons when the user is on episode 24+ of a long
/// runner). Falls back to the first result if no candidate clears that
/// bar — better to attempt a save than return NotFound for matches the
/// search did rank.
/// Generate progressively more permissive search variants from a title.
/// AniList's search algorithm is sensitive to punctuation in ways that
/// real-world titles trip over — "Frieren: Beyond Journey's End" returns
/// zero candidates while "Frieren" returns the show as the top hit. We
/// try the original first (best precision), then strip punctuation, then
/// fall back to the first clause before a delimiter, then the first
/// word. Dedupes so we never re-query AniList with the same string.
///
/// Order matters: less-specific variants risk matching the wrong show
/// (a one-word query like "Sword" could resolve to half a dozen distinct
/// anime). We accept that risk only after more-specific variants have
/// genuinely failed.
fn title_search_variants(title: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push_unique = |s: String| {
        let trimmed = s.trim();
        if trimmed.is_empty() { return; }
        if out.iter().any(|existing| existing.eq_ignore_ascii_case(trimmed)) { return; }
        out.push(trimmed.to_string());
    };

    push_unique(title.to_string());

    // Strip ASCII + curly punctuation. Keep alphanumerics, spaces, and
    // non-Latin scripts (so a Japanese title stays usable).
    let stripped: String = title
        .chars()
        .map(|c| match c {
            ':' | ';' | ',' | '.' | '!' | '?' | '–' | '—' | '-'
            | '\'' | '"' | '`' | '’' | '‘' | '“' | '”'
            | '(' | ')' | '[' | ']' | '{' | '}' => ' ',
            _ => c,
        })
        .collect();
    let stripped_normalized = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    push_unique(stripped_normalized);

    // First clause — text before the first `:`, `–`, `—`, ` - `, or `(`.
    // Many anime sequel titles read "{Show}: {Subtitle}" or
    // "{Show} - Season 2"; the lead clause is usually the canonical
    // searchable form.
    for delim in [':', '–', '—', '('] {
        if let Some(idx) = title.find(delim) {
            push_unique(title[..idx].to_string());
            break;
        }
    }
    if let Some(idx) = title.find(" - ") {
        push_unique(title[..idx].to_string());
    }

    // Final fallback — the first word. Most useful for one-name brands
    // (Frieren, Naruto, Bleach) where the franchise IS the show on
    // AniList's catalogue. Risks false-matching for generic words but
    // only fires when nothing else found anything.
    if let Some(first_word) = title.split_whitespace().next() {
        push_unique(first_word.to_string());
    }

    out
}

async fn search_and_pick(
    token:       &str,
    title:       &str,
    episode_num: u32,
    season:      Option<u32>,
) -> Result<MediaInfo, AnilistError> {
    let variants = title_search_variants(title);
    for (i, variant) in variants.iter().enumerate() {
        let candidates = search_anilist(token, variant).await?;
        if candidates.is_empty() {
            crate::devlog!(
                info, "scrobble",
                "AniList search variant {}/{}: \"{}\" → 0 candidates",
                i + 1, variants.len(), variant,
            );
            continue;
        }
        crate::devlog!(
            info, "scrobble",
            "AniList search variant {}/{}: \"{}\" → {} candidate(s): [{}]",
            i + 1, variants.len(), variant, candidates.len(),
            candidates.iter()
                .map(|m| format!("id={} eps={:?}", m.id, m.episodes))
                .collect::<Vec<_>>()
                .join(", "),
        );
        // Pick the first plausible candidate as the franchise root.
        // For season=1 (or unspecified) this IS the answer; for
        // season>1 it's the starting point of a SEQUEL walk.
        // Note we deliberately ignore `episodes >= episode_num` when
        // `season > 1` — the popular S1 row's episode count
        // (typically 24-28) coincidentally also satisfies a cour-2
        // ep number like 10, which used to make us pick S1 and save
        // Frieren S02E10's progress against S01.
        let base_pick = candidates
            .iter()
            .find(|m| m.episodes.map(|e| e >= episode_num).unwrap_or(true))
            .or_else(|| candidates.first())
            .cloned();
        let Some(base) = base_pick else { continue; };

        // Season-aware walk. When the user is watching season N>1,
        // AniList typically links seasons via SEQUEL relations from
        // the franchise root, so (season-1) hops lands on the cour
        // the user is actually watching. Falls back to the base
        // candidate on any walk failure (chain stops short, sequel
        // is unaired, network error) so we never regress past the
        // prior behaviour.
        if let Some(target_season) = season.filter(|&s| s > 1) {
            let hops = target_season - 1;
            match walk_sequel_chain(token, base.id, hops, episode_num).await {
                Ok(Some(seq)) => {
                    crate::devlog!(
                        info, "scrobble",
                        "AniList SEQUEL walk: base id={} → season {} id={} ({} hop(s), eps={:?})",
                        base.id, target_season, seq.id, hops, seq.episodes,
                    );
                    return Ok(seq);
                }
                Ok(None) => {
                    crate::devlog!(
                        info, "scrobble",
                        "AniList SEQUEL walk: no plausible season-{target_season} sequel of id={} — falling back to base",
                        base.id,
                    );
                }
                Err(e) => {
                    crate::devlog!(
                        warn, "scrobble",
                        "AniList SEQUEL walk error: {e}; falling back to base id={}", base.id,
                    );
                }
            }
        }

        return Ok(base);
    }
    crate::devlog!(
        warn, "scrobble",
        "AniList search exhausted {} variant(s) for title=\"{}\" — returning NotFound",
        variants.len(), title,
    );
    Err(AnilistError::NotFound)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_split_season_scrobbles_the_cour_local_episode() {
        use crate::anime_id_map::{pick_row_for_episode, AnimeIdRow};
        // Slime (tt9054364) Season 2: Part 1 (AniList 108511) and Part 2
        // (116742, Fribb `episode_offset.tvdb` 12), plus Season 1.
        let cour = |anilist: u64, season: u32, offset: Option<u32>| AnimeIdRow {
            anilist_id: Some(anilist),
            season_tvdb: Some(season),
            offset_tvdb: offset,
            is_main: true,
            ..Default::default()
        };
        let rows = [cour(101280, 1, None), cour(108511, 2, None), cour(116742, 2, Some(12))];
        let commit = |s: u32, e: u32| {
            id_map_hit(pick_row_for_episode(&rows, Some(s), e), e)
                .map(|(id, local)| (id, id_map_commit_episode(local, e)))
        };
        assert_eq!(commit(2, 13), Some((116742, 1)), "S2E13 is Part 2 progress 1");
        assert_eq!(commit(2, 24), Some((116742, 12)));
        assert_eq!(commit(2, 12), Some((108511, 12)), "Part 1 keeps the episode");
        assert_eq!(commit(1, 5), Some((101280, 5)), "an unsplit season is unchanged");
        // A moved pick reports its cour-local episode; an unmoved one none.
        assert_eq!(id_map_hit(pick_row_for_episode(&rows, Some(2), 15), 15), Some((116742, Some(3))));
        assert_eq!(id_map_hit(pick_row_for_episode(&rows, Some(2), 3), 3), Some((108511, None)));
        // The session's own episode number is used when nothing moved it.
        assert_eq!(id_map_commit_episode(None, 7), 7);
    }

    /// The `$name` variables a document declares, in order.
    fn declared(doc: &str) -> Vec<String> {
        let head = &doc[doc.find('(').unwrap() + 1..doc.find(')').unwrap()];
        head.split(',').map(|d| d.trim().trim_start_matches('$').split(':').next().unwrap().trim().to_string()).collect()
    }

    #[test]
    fn save_document_declares_exactly_the_sent_variables() {
        let date = FuzzyDate { year: 2026, month: 12, day: 2 };
        // Every combination of the six optional fields.
        for mask in 0u32..64 {
            let args = SaveArgs {
                status:       (mask & 1 != 0).then_some("CURRENT"),
                progress:     (mask & 2 != 0).then_some(5),
                score_raw:    (mask & 4 != 0).then_some(85),
                private:      (mask & 8 != 0).then_some(true),
                started_at:   (mask & 16 != 0).then_some(date),
                completed_at: (mask & 32 != 0).then_some(date),
            };
            let (doc, vars) = build_save(21, &args);
            let mut decl = declared(&doc);
            let mut sent: Vec<String> = vars.keys().cloned().collect();
            decl.sort();
            sent.sort();
            assert_eq!(decl, sent, "mask {mask}: {doc}");
            assert!(vars.values().all(|v| !v.is_null()), "mask {mask}: a null variable");
            assert_eq!(vars.len(), 1 + mask.count_ones() as usize);
            // Each declared variable is also passed to the field.
            for name in &decl {
                assert!(doc.contains(&format!("{name}: ${name}")), "mask {mask}: {name} unused");
            }
            assert_eq!(vars["mediaId"], serde_json::json!(21));
        }
        let (doc, vars) = build_save(7, &SaveArgs { score_raw: Some(250), ..Default::default() });
        assert_eq!(vars["scoreRaw"], serde_json::json!(100), "scoreRaw clamps to 100");
        assert!(!doc.contains("status:") && !doc.contains("$private"));
        let (_, vars) = build_save(7, &SaveArgs { started_at: Some(date), ..Default::default() });
        assert_eq!(vars["startedAt"], serde_json::json!({ "year": 2026, "month": 12, "day": 2 }));
    }

    #[test]
    fn saved_entry_reads_a_float_score_and_nulls() {
        let e: SavedEntry = serde_json::from_str(
            r#"{"id":9,"status":"PLANNING","progress":null,"private":null,"score":84.6}"#,
        )
        .unwrap();
        assert_eq!(e, SavedEntry { id: 9, status: "PLANNING".into(), progress: 0, score100: 85, private: false });
        let out = serde_json::to_value(&e).unwrap();
        assert_eq!(out["score100"], serde_json::json!(85));
        assert!(out.get("score").is_none());
    }

    #[test]
    fn error_bodies_classify_like_graphql_errors() {
        let not_found = r#"{"data":{"Media":null},"errors":[{"message":"Not Found.","status":404}]}"#;
        assert_eq!(classify_error_body(404, not_found), AnilistError::NotFound);
        let bad_token = r#"{"data":null,"errors":[{"message":"Invalid token","status":400}]}"#;
        assert_eq!(classify_error_body(400, bad_token), AnilistError::Unauthorized);
        let unauth = r#"{"errors":[{"message":"Unauthenticated.","status":401}]}"#;
        assert_eq!(classify_error_body(400, unauth), AnilistError::Unauthorized);
        // The API switched off during an outage: the token is kept.
        let off = r#"{"data":null,"errors":[{"message":"The AniList API has been temporarily disabled due to severe stability issues.","status":403}]}"#;
        assert_eq!(classify_error_body(403, off), AnilistError::HttpStatus(403));
        assert_eq!(classify_error_body(403, "<html>blocked</html>"), AnilistError::HttpStatus(403));
        assert_eq!(parse_success::<serde_json::Value>(off), Err(AnilistError::HttpStatus(403)));
        let refused = r#"{"data":null,"errors":[{"message":"Invalid token","status":403}]}"#;
        assert_eq!(classify_error_body(403, refused), AnilistError::Unauthorized);
        let validation = r#"{"data":null,"errors":[{"message":"validation","status":400,"validation":{"score":["too big"]}}]}"#;
        assert_eq!(classify_error_body(400, validation), AnilistError::BadRequest("validation".into()));
        assert_eq!(classify_error_body(404, "<html>gateway</html>"), AnilistError::HttpStatus(404));
        assert_eq!(classify_error_body(400, ""), AnilistError::HttpStatus(400));
        assert_eq!(classify_error_body(418, r#"{"errors":[]}"#), AnilistError::HttpStatus(418));
        // An errors[] with no message and no status keeps the HTTP status.
        assert_eq!(classify_error_body(422, r#"{"errors":[{}]}"#), AnilistError::HttpStatus(422));
        // A 404 status in the body wins even under another HTTP status.
        assert_eq!(classify_error_body(400, not_found), AnilistError::NotFound);
    }

    #[test]
    fn only_a_400_or_a_complexity_error_is_a_refused_request() {
        let read = parse_success::<serde_json::Value>;
        // A passing server fault, with or without a status, data or not.
        for body in [
            r#"{"data":null,"errors":[{"message":"Internal Server Error","status":500}]}"#,
            r#"{"data":null,"errors":[{"message":"Internal Server Error"}]}"#,
            r#"{"data":{"Viewer":{"id":1}},"errors":[{"message":"Internal Server Error","status":500}]}"#,
        ] {
            assert_eq!(read(body), Err(AnilistError::GraphQL("Internal Server Error".into())), "{body}");
        }
        let unknown_field = r#"{"errors":[{"message":"Cannot query field \"x\".","status":400}]}"#;
        assert_eq!(read(unknown_field), Err(AnilistError::BadRequest("Cannot query field \"x\".".into())));
        let complex = r#"{"errors":[{"message":"Max query complexity should be 500 but got 900."}]}"#;
        assert!(matches!(read(complex), Err(AnilistError::BadRequest(_))));
    }

    #[test]
    fn only_a_connect_failure_with_nothing_reached_is_not_sent() {
        assert_eq!(transport_error(true, false, "x".into()), AnilistError::NotSent("x".into()));
        // A connect failure after an earlier attempt that may have landed.
        assert_eq!(transport_error(true, true, "x".into()), AnilistError::Network("x".into()));
        // A timeout or reset after the connection opened.
        assert_eq!(transport_error(false, true, "x".into()), AnilistError::Network("x".into()));
    }

    #[test]
    fn success_bodies_return_data_or_the_classified_errors() {
        #[derive(Deserialize, Debug, PartialEq)]
        struct D { n: u32 }
        assert_eq!(parse_success::<D>(r#"{"data":{"n":3}}"#), Ok(D { n: 3 }));
        assert_eq!(
            parse_success::<D>(r#"{"data":null,"errors":[{"message":"Not Found.","status":404}]}"#),
            Err(AnilistError::NotFound),
        );
        assert_eq!(parse_success::<D>(r#"{"data":null}"#), Err(AnilistError::MissingData));
        assert!(matches!(parse_success::<D>("garbage"), Err(AnilistError::Decode(_))));
        assert_eq!(
            parse_success::<D>(r#"{"errors":[{"message":"Too Many Requests.","status":429}]}"#),
            Err(AnilistError::RateLimited),
        );
    }

    #[test]
    fn raw_bodies_keep_data_beside_errors() {
        // A mutation that ran but failed in a nested field: the data stays.
        let partial = parse_raw(r#"{"data":{"T":{"p1":null}},"errors":[{"message":"boom","status":500}]}"#)
            .expect("readable");
        assert_eq!(partial.data, Some(serde_json::json!({ "T": { "p1": null } })));
        assert_eq!(partial.error, Some(AnilistError::GraphQL("boom".into())));
        let clean = parse_raw(r#"{"data":{"T":{}}}"#).expect("readable");
        assert_eq!(clean.error, None);
        assert!(clean.data.is_some());
        let refused = parse_raw(r#"{"data":null,"errors":[{"message":"Not Found.","status":404}]}"#)
            .expect("readable");
        assert_eq!(refused, RawAnswer { data: None, error: Some(AnilistError::NotFound) });
        assert_eq!(parse_raw(r#"{}"#), Ok(RawAnswer { data: None, error: None }));
        assert!(matches!(parse_raw("garbage"), Err(AnilistError::Decode(_))));
    }

    #[test]
    fn civil_dates_from_days() {
        use crate::scrobble_simkl::civil_from_days;
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(-1), (1969, 12, 31));
        assert_eq!(civil_from_days(10_956), (1999, 12, 31));
        assert_eq!(civil_from_days(11_016), (2000, 2, 29));
        assert_eq!(civil_from_days(19_782), (2024, 2, 29));
        assert_eq!(civil_from_days(20_789), (2026, 12, 2));
        let today = today_local();
        assert!(today.year >= 2026 && (1..=12).contains(&today.month) && (1..=31).contains(&today.day));
    }

    #[test]
    fn no_park_reads_give_up_instead_of_waiting() {
        let t0 = Instant::now();
        let free = PacerState::default();
        let ready = ready_at(&free, t0, false).unwrap();
        // A free pacer: every policy sends.
        assert_eq!(gives_up(&free, t0, ready, PaceWait::Queue, None), None);
        assert_eq!(gives_up(&free, t0, ready, PaceWait::NoPark, None), None);
        assert_eq!(gives_up(&free, t0, ready, PaceWait::Within(Duration::from_secs(3)), Some(t0 + Duration::from_secs(3))), None);
        // A live 429 timeout: only Queue waits it out.
        let parked = PacerState { blocked_until: Some(t0 + Duration::from_secs(60)), ..Default::default() };
        let ready = ready_at(&parked, t0, false).unwrap();
        assert_eq!(gives_up(&parked, t0, ready, PaceWait::Queue, None), None);
        assert_eq!(gives_up(&parked, t0, ready, PaceWait::NoPark, None), Some(GiveUp::Parked));
        assert_eq!(gives_up(&parked, t0, ready, PaceWait::Within(Duration::from_secs(3)), Some(t0 + Duration::from_secs(3))), Some(GiveUp::Parked));
        // A park beats the bound: it is AniList's limit, not the queue.
        assert_eq!(gives_up(&parked, t0, ready, PaceWait::Within(Duration::from_secs(1)), Some(t0)), Some(GiveUp::Parked));
        // A spent window parks the same way.
        let spent = PacerState { spent_until: Some(t0 + Duration::from_secs(40)), ..Default::default() };
        let ready = ready_at(&spent, t0, false).unwrap();
        assert_eq!(gives_up(&spent, t0, ready, PaceWait::NoPark, None), Some(GiveUp::Parked));
        // An expired park no longer counts.
        let old = PacerState { blocked_until: Some(t0), spent_until: Some(t0), ..Default::default() };
        let ready = ready_at(&old, t0, false).unwrap();
        assert_eq!(gives_up(&old, t0, ready, PaceWait::NoPark, None), None);
        // Only the spacing: NoPark waits it, Within gives up past its bound.
        let spaced = PacerState { last_send: Some(t0), ..Default::default() };
        let ready = ready_at(&spaced, t0, false).unwrap();
        assert_eq!(ready, t0 + Duration::from_secs(2));
        assert_eq!(gives_up(&spaced, t0, ready, PaceWait::NoPark, None), None);
        assert_eq!(gives_up(&spaced, t0, ready, PaceWait::Within(Duration::from_secs(3)), Some(t0 + Duration::from_secs(3))), None);
        assert_eq!(gives_up(&spaced, t0, ready, PaceWait::Within(Duration::from_secs(1)), Some(t0 + Duration::from_secs(1))), Some(GiveUp::Busy));
    }

    #[tokio::test]
    async fn no_park_wait_for_the_pacer_reads_the_park_mirrors() {
        // Another caller holds the pacer and sleeps out a spent window.
        let held = pacer().lock().await;
        set_spent_mirror(Some(Instant::now() + Duration::from_secs(50)));
        let r = tokio::time::timeout(Duration::from_secs(5), lock_unparked(None))
            .await
            .expect("a NoPark wait gives up on a spent window instead of sitting it out");
        assert!(matches!(r, Err(PacedError::Blocked)));
        // Nothing parked: a Within wait gives up past its bound as Busy.
        set_spent_mirror(None);
        let r = lock_unparked(Some(Instant::now() + Duration::from_millis(300))).await;
        assert!(matches!(r, Err(PacedError::Busy)));
        drop(held);
        // A free pacer is taken.
        assert!(lock_unparked(Some(Instant::now() + Duration::from_secs(1))).await.is_ok());
    }

    #[test]
    fn pacer_gap_follows_the_reported_budget() {
        // Unknown limit: the degraded 30/min, 2 s apart.
        assert_eq!(pace_gap(None, None), Duration::from_secs(2));
        assert_eq!(pace_gap(Some(30), Some(29)), Duration::from_secs(2));
        // 90/min spreads to 667 ms, floored at PACE.
        assert_eq!(pace_gap(Some(90), Some(80)), PACE);
        assert_eq!(pace_gap(Some(0), None), Duration::from_secs(2), "a zero limit reads as unknown");
        // A low remaining budget floors at PACE_LOW whatever the limit.
        assert_eq!(pace_gap(Some(90), Some(LOW_REMAINING)), PACE);
        assert_eq!(pace_gap(Some(90), Some(LOW_REMAINING - 1)), PACE_LOW);
        assert_eq!(pace_gap(Some(30), Some(0)), PACE_LOW);
        // 30 requests at the 30/min gap span at least 58 s.
        assert!(pace_gap(Some(30), Some(20)) * 29 >= Duration::from_secs(58));
    }

    #[test]
    fn pacer_never_snaps_back_after_a_reset_while_degraded() {
        let t0 = Instant::now();
        let mut p = PacerState::default();
        let h = |remaining, status| RateHeaders { status, remaining: Some(remaining), limit: Some(30), ..Default::default() };
        observe(&mut p, t0, &h(3, 200), Duration::from_secs(1));
        assert_eq!(ready_at(&p, t0, false), Some(t0 + PACE_LOW));
        // The window rolled over: remaining jumps back up, the limit is still 30.
        let t1 = t0 + Duration::from_secs(61);
        observe(&mut p, t1, &h(29, 200), Duration::from_secs(1));
        assert_eq!(ready_at(&p, t1, false), Some(t1 + Duration::from_secs(2)));
        assert_eq!(p.window_start, Some(t1));
    }

    #[test]
    fn pacer_waits_out_a_spent_window_and_a_429() {
        let t0 = Instant::now();
        let backoff = Duration::from_secs(1);
        let mut p = PacerState::default();
        let h = |remaining, reset_in| RateHeaders {
            status: 200, remaining: Some(remaining), limit: Some(30), reset_in, ..Default::default()
        };
        observe(&mut p, t0, &h(29, None), backoff);
        // Spent down to the reserve with no reset header: wait for a minute
        // after the window opened.
        let t1 = t0 + Duration::from_secs(50);
        observe(&mut p, t1, &h(RESERVE, None), backoff);
        assert_eq!(p.spent_until, Some(t0 + RATE_WINDOW));
        assert_eq!(ready_at(&p, t1, false), Some(t0 + RATE_WINDOW));
        // With a reset header, that time (capped at one window).
        observe(&mut p, t1, &h(0, Some(Duration::from_secs(5))), backoff);
        assert_eq!(ready_at(&p, t1, false), Some(t1 + Duration::from_secs(5)));
        observe(&mut p, t1, &h(0, Some(Duration::from_secs(600))), backoff);
        assert_eq!(p.spent_until, Some(t1 + RATE_WINDOW));
        // The urgent flush skips the spacing and a spent window...
        assert_eq!(ready_at(&p, t1, true), Some(t1));
        // ...but gives up on a live 429 timeout, which parks everyone else.
        let t2 = t1 + Duration::from_secs(1);
        let r429 = RateHeaders {
            status: 429, remaining: Some(0), limit: Some(30), retry_after: Some(Duration::from_secs(30)), ..Default::default()
        };
        observe(&mut p, t2, &r429, backoff);
        assert_eq!(p.blocked_until, Some(t2 + Duration::from_secs(30)));
        assert_eq!(ready_at(&p, t2, true), None);
        assert!(ready_at(&p, t2, false).unwrap() >= t2 + Duration::from_secs(30));
        // After the timeout the urgent path may send again.
        assert_eq!(ready_at(&p, t2 + Duration::from_secs(31), true), Some(t2 + Duration::from_secs(31)));
        // A refilled budget clears the spent window.
        let t3 = t2 + Duration::from_secs(70);
        observe(&mut p, t3, &h(29, None), backoff);
        assert_eq!(p.spent_until, None);
    }

    #[test]
    fn list_write_records_are_read_by_time() {
        let before = Instant::now();
        note_list_write(987_654_321);
        assert!(list_written_since(987_654_321, before));
        assert!(!list_written_since(987_654_321, Instant::now() + Duration::from_secs(1)));
        assert!(!list_written_since(987_654_320, before));
    }

    #[test]
    fn list_write_record_evicts_oldest_only() {
        let t0 = Instant::now();
        let mut w = ListWrites::default();
        // A full record of young writes, one second apart.
        for i in 0..LIST_WRITES_CAP as u64 {
            w.note(i, t0 + Duration::from_secs(i));
        }
        let read_at = t0 + Duration::from_secs(100);
        let live = 300u64; // written after the read
        assert!(w.written_since(live, read_at));
        // One more write drops only the oldest record, never the live one.
        let next = t0 + Duration::from_secs(LIST_WRITES_CAP as u64);
        w.note(9_999, next);
        assert_eq!(w.at.len(), LIST_WRITES_CAP);
        assert!(!w.at.contains_key(&0));
        assert!(w.written_since(live, read_at));
        assert!(w.written_since(9_999, read_at));
        // The dropped id reads as written for a read at or before its stamp
        // (fail safe: the caller re-reads)...
        assert!(w.written_since(0, t0));
        // ...but not for a read after it, and an id never written stays no.
        assert!(!w.written_since(0, read_at));
        assert!(!w.written_since(77_777, read_at));
    }

    #[test]
    fn list_write_record_sweeps_expired_first() {
        let t0 = Instant::now();
        let mut w = ListWrites::default();
        w.note(1, t0);
        for i in 2..=LIST_WRITES_CAP as u64 {
            w.note(i, t0 + LIST_WRITES_TTL);
        }
        // Full: the next write sweeps the expired record and keeps the rest.
        let now = t0 + LIST_WRITES_TTL + Duration::from_secs(1);
        w.note(10_000, now);
        assert!(!w.at.contains_key(&1));
        assert_eq!(w.at.len(), LIST_WRITES_CAP);
        assert_eq!(w.evicted_through, Some(t0));
        // Re-noting an id already present evicts nothing.
        w.note(2, now);
        assert_eq!(w.at.len(), LIST_WRITES_CAP);
    }

    #[test]
    fn guarded_write_refuses_after_another_writer() {
        let t0 = Instant::now();
        let mut w = ListWrites::default();
        let ids = [10u64, 11];
        let check = WriteCheck { ids: &ids, since: t0, max_age: None };
        let mut mine = None;
        // Nobody wrote since the read: claimed and recorded.
        assert!(w.claim(10, Some(&check), &mut mine, t0 + Duration::from_secs(1)));
        assert_eq!(mine, Some(t0 + Duration::from_secs(1)));
        // Its own retry is not mistaken for another writer.
        assert!(w.claim(10, Some(&check), &mut mine, t0 + Duration::from_secs(2)));
        // Another writer (the shutdown flush) saves a candidate: refused.
        let mut flush = None;
        assert!(w.claim(11, None, &mut flush, t0 + Duration::from_secs(3)));
        assert!(!w.claim(10, Some(&check), &mut mine, t0 + Duration::from_secs(4)));
        // ...and the same id written by another writer after ours: refused.
        let mut other = None;
        assert!(w.claim(10, None, &mut other, t0 + Duration::from_secs(5)));
        let only = [10u64];
        let check10 = WriteCheck { ids: &only, since: t0, max_age: None };
        assert!(!w.claim(10, Some(&check10), &mut mine, t0 + Duration::from_secs(6)));
    }

    #[test]
    fn guarded_write_refuses_a_read_older_than_its_max_age() {
        let t0 = Instant::now();
        let mut w = ListWrites::default();
        let ids = [20u64];
        let check = WriteCheck { ids: &ids, since: t0, max_age: Some(Duration::from_secs(30)) };
        // Sent inside the window: claimed.
        let mut mine = None;
        assert!(w.claim(20, Some(&check), &mut mine, t0 + Duration::from_secs(29)));
        // A pacer wait pushed the send past it: refused, nothing recorded.
        let mut late = None;
        let ids21 = [21u64];
        let check21 = WriteCheck { ids: &ids21, since: t0, max_age: Some(Duration::from_secs(30)) };
        assert!(!w.claim(21, Some(&check21), &mut late, t0 + Duration::from_secs(30)));
        assert_eq!(late, None);
        assert!(!w.written_since(21, t0));
    }

    #[test]
    fn start_date_is_a_history_date_only_for_the_first_episode() {
        let day = |d| FuzzyDate { year: 2026, month: 11, day: d };
        let today = || day(30);
        // Live save on a fresh entry: today, whatever the episode.
        assert_eq!(start_date_for(false, true, 5, None, today), Some(day(30)));
        // History push of episode 1: its watch date.
        assert_eq!(start_date_for(false, true, 1, Some(day(1)), today), Some(day(1)));
        // History push of the entry's highest episode (12): that is the LAST
        // watch, not the start; nothing is sent.
        assert_eq!(start_date_for(false, true, 12, Some(day(20)), today), None);
        // A start date already set, or progress already tracked: never sent.
        assert_eq!(start_date_for(true, true, 1, Some(day(1)), today), None);
        assert_eq!(start_date_for(false, false, 1, None, today), None);
    }

    #[test]
    fn list_entry_reads_started_at() {
        let m: MediaInfo = serde_json::from_str(
            r#"{"id":1,"episodes":12,"mediaListEntry":{"id":5,"status":"CURRENT","progress":0,"startedAt":{"year":null,"month":null,"day":null}}}"#,
        )
        .unwrap();
        let e = m.media_list_entry.unwrap();
        assert!(e.started_at.and_then(|d| d.year).is_none());
        let m: MediaInfo = serde_json::from_str(
            r#"{"id":1,"mediaListEntry":{"id":5,"status":"CURRENT","progress":3,"startedAt":{"year":2025,"month":4,"day":1}}}"#,
        )
        .unwrap();
        assert_eq!(m.media_list_entry.unwrap().started_at.and_then(|d| d.year), Some(2025));
    }
}
