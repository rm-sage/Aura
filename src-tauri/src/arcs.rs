// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! Story arcs for anime episode lists.
//!
//! Source: TMDB's "episode groups" API. A group whose numeric `type` is 5
//! ("Story Arc") partitions a show's episodes into named arcs. Coverage was
//! measured, not assumed: 32 of 44 probed popular anime have at least one
//! such group (One Piece, both Narutos, Bleach, all three Dragon Balls, HxH,
//! AoT, Demon Slayer, JJK, MHA, Fairy Tail, Black Clover, FMA:B, Death Note,
//! Gintama, JoJo, Boruto, Conan, SAO, Re:Zero, Mob Psycho, Chainsaw Man,
//! Spy x Family, Frieren, Haikyu, Blue Lock, Dr. Stone, One-Punch Man,
//! Code Geass, ...). Every other candidate source was checked and has no arc
//! model at all: AniList (schema introspected), MAL/Jikan, Kitsu, AniDB,
//! Simkl, and animefillerlist (whose episode table is exactly four
//! columns: #, Title, Type, Airdate).
//!
//! THE JOIN IS THE HARD PART, AND IT IS NOT A NUMBERING CONVERSION.
//! TMDB's arcs are sets of TMDB (season, episode) pairs. Aura's episode ids
//! come from Stremio meta addons (Cinemeta / TVDB numbering). The two
//! disagree, and not by a constant:
//!
//!   TMDB promotes a Toriko/One Piece/DBZ crossover special into One Piece's
//!   MAIN RUN at absolute 590. Cinemeta files the same episode as special
//!   S0E39. So TMDB abs N == Cinemeta abs N for N <= 589 and N-1 for N >= 591.
//!   A naive absolute-index join misplaces 579 of Cinemeta's 1168 One Piece
//!   episodes: every arc from Punk Hazard onward starts and ends one episode
//!   late, silently. That is worse than not shipping the feature.
//!
//! So the mapping goes through `arc_align`, a banded sequence alignment over
//! air date + title that absorbs promotions/demotions as gaps. See that
//! module for why neither date nor title alone is a usable key.
//!
//! Key: `AURA_TMDB_KEY`, baked by build.rs from `.env.local` (same pattern as
//! `AURA_MDBLIST_KEY` / `AURA_PUBLICMETADB_KEY`). A user-supplied key in the
//! OS keyring wins. Empty key -> the whole feature no-ops, no network, no
//! toggle rendered.
//!
//! Devlog label: `[arcs]`.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::arc_align::{self, AlignEpisode};

const TMDB_API: &str = "https://api.themoviedb.org/3";
/// Episode stills are 16:9. w780 is the smallest rung that still looks right
/// on a wide arc card; everything is re-resized by `img_proxy` downstream
/// anyway (standing rule: never pull a master into a small tile).
const TMDB_STILL_BASE: &str = "https://image.tmdb.org/t/p/w780";
const TIMEOUT: Duration = Duration::from_secs(12);

/// TMDB's episode-group type enum. 1 original air date, 2 absolute, 3 DVD,
/// 4 digital, 5 STORY ARC, 6 production, 7 TV.
const GROUP_TYPE_STORY_ARC: i64 = 5;

/// Ongoing shows gain an episode every week, and TMDB contributors re-cut arc
/// groups, so a long TTL would serve a stale arc that is missing the newest
/// episodes. One day is the right trade.
const TTL: Duration = Duration::from_secs(24 * 3600);
/// Bounded, per the standing "never ship an unbounded cache" rule.
const CACHE_CAP: usize = 60;
/// How long the open grouping waits, once it has its own data, for the others'.
const COUNT_GRACE: Duration = Duration::from_secs(2);

/// Below this, we do not believe the alignment and refuse to render the arc.
/// Measured on real data, One Piece and Naruto Shippuden produce ZERO pairs
/// under this threshold, so tripping it means something genuinely drifted.
///
/// Compared against `AlignPair::confidence` (evidence-normalised), never against
/// the raw score. Against the raw score this threshold would be UNREACHABLE for
/// any episode missing an air date on either side (their ceiling is the title
/// weight, 0.45), so a single dateless episode would silently reject its whole
/// arc even when the alignment is perfect.
const MIN_PAIR_CONFIDENCE: f64 = 0.5;

// ---------------------------------------------------------------------------
// HTTP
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
            .user_agent(concat!("Aura/", env!("CARGO_PKG_VERSION"), " story-arcs"))
            .build()
            .expect("arcs HTTP client init failed")
    })
}

/// Resolve the TMDB key: a user-supplied key in the OS keyring wins, else the
/// build-time baked one. `None` when neither is set, which makes every public
/// entry point here return `Ok(None)` without touching the network.
/// Shared with `release_dates.rs` (movie release dates by region).
pub(crate) fn tmdb_key() -> Option<String> {
    if let Some(k) = crate::api_keyring::read("tmdb") {
        let t = k.trim().to_string();
        if !t.is_empty() {
            return Some(t);
        }
    }
    let baked = env!("AURA_TMDB_KEY").trim();
    if baked.is_empty() {
        None
    } else {
        Some(baked.to_string())
    }
}

/// True when arcs can work at all. Cheap enough for the frontend to gate on.
#[tauri::command]
pub async fn story_arcs_available() -> bool {
    tmdb_key().is_some()
}

/// GET a TMDB path, with the api_key appended. Retries 429 / 5xx a few times
/// with a bounded backoff, because TMDB rate-limits a shared key.
/// Shared with `release_dates.rs`. reqwest's Display appends the request URL,
/// which carries the key, so every transport error is stripped of it here
/// (`without_url`): callers log these errors (`[arcs]`) and the frontend
/// warns with them, which reaches the DevConsole and exported logs.
pub(crate) async fn tmdb_get(path: &str, key: &str) -> Result<String, String> {
    let sep = if path.contains('?') { '&' } else { '?' };
    let url = format!("{TMDB_API}{path}{sep}api_key={key}&language=en-US");
    let mut delay_ms = 250u64;
    let mut last = String::new();

    for attempt in 0..4 {
        match client().get(&url).send().await {
            Ok(resp) => {
                let status = resp.status();
                if status.is_success() {
                    return resp.text().await.map_err(|e| e.without_url().to_string());
                }
                if status.as_u16() == 401 {
                    // A bad key is not retryable and is worth surfacing loudly:
                    // it is the one failure a user can actually fix.
                    return Err("TMDB rejected the API key (401)".to_string());
                }
                last = format!("TMDB HTTP {status}");
                if !(status.as_u16() == 429 || status.is_server_error()) {
                    return Err(last);
                }
            }
            Err(e) => last = e.without_url().to_string(),
        }
        if attempt < 3 {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            delay_ms = (delay_ms * 2).min(2000);
        }
    }
    Err(last)
}

// ---------------------------------------------------------------------------
// Disk cache: the TMDB payloads only.
//
// The alignment itself is recomputed per call. It is a banded DP over ~1300
// episodes with a band of ~25, i.e. tens of thousands of f64 ops, which is far
// cheaper than the IPC round trip that delivered the episode list. Caching the
// NETWORK is what matters.
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
struct CacheEntry {
    /// Unix seconds.
    fetched_at: u64,
    body: String,
}

type CacheMap = HashMap<String, CacheEntry>;

static CACHE: OnceLock<Mutex<CacheMap>> = OnceLock::new();

fn cache() -> &'static Mutex<CacheMap> {
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Set once the disk file has been hydrated into `CACHE`, so we read it from
/// disk exactly once per process instead of on every `cached_get`.
static CACHE_LOADED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn cache_path<R: Runtime>(app: &AppHandle<R>) -> Option<std::path::PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join("arcs-cache-v1.json"))
}

/// Hydrate the in-memory cache from disk ONCE. The full-file read + JSON parse
/// (a One Piece payload is 1000+ episodes) runs on a blocking thread so it never
/// stalls a tokio worker, and the CACHE_LOADED flag stops the ~20 `cached_get`
/// calls of a single One Piece arc open from each re-reading and re-parsing the
/// whole file only to throw the result away.
async fn ensure_cache_loaded<R: Runtime>(app: &AppHandle<R>) {
    use std::sync::atomic::Ordering;
    if CACHE_LOADED.swap(true, Ordering::AcqRel) {
        return;
    }
    let Some(path) = cache_path(app) else { return };
    let loaded = tokio::task::spawn_blocking(move || {
        let text = std::fs::read_to_string(&path).ok()?;
        serde_json::from_str::<CacheMap>(&text).ok()
    })
    .await
    .ok()
    .flatten();
    if let Some(map) = loaded {
        if let Ok(mut lock) = cache().lock() {
            if lock.is_empty() {
                *lock = map;
            }
        }
    }
}

/// Snapshot the (bounded) cache and write it once, off the runtime. Call at the
/// END of a fetch, not per sub-request.
async fn persist_cache<R: Runtime>(app: &AppHandle<R>) {
    let Some(path) = cache_path(app) else { return };
    let snapshot = {
        let Ok(mut lock) = cache().lock() else { return };
        // Bound the file: drop the oldest entries past the cap.
        if lock.len() > CACHE_CAP {
            let mut by_age: Vec<(String, u64)> =
                lock.iter().map(|(k, v)| (k.clone(), v.fetched_at)).collect();
            by_age.sort_by_key(|(_, ts)| *ts);
            let excess = lock.len() - CACHE_CAP;
            for (k, _) in by_age.into_iter().take(excess) {
                lock.remove(&k);
            }
        }
        lock.clone()
    };
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(text) = serde_json::to_string(&snapshot) {
            let _ = std::fs::write(path, text);
        }
    })
    .await;
}

/// Fetch through the in-memory cache. Does NO disk I/O of its own: the caller
/// hydrates once via `ensure_cache_loaded` up front and persists once via
/// `persist_cache` at the end. Returns whether a NEW body was fetched, so the
/// caller knows whether a persist is worth doing.
async fn cached_get<R: Runtime>(
    app: &AppHandle<R>,
    cache_key: &str,
    path: &str,
    api_key: &str,
) -> Result<String, String> {
    let _ = app;
    if let Ok(lock) = cache().lock() {
        if let Some(entry) = lock.get(cache_key) {
            if now_secs().saturating_sub(entry.fetched_at) < TTL.as_secs() {
                return Ok(entry.body.clone());
            }
        }
    }
    let body = tmdb_get(path, api_key).await?;
    if let Ok(mut lock) = cache().lock() {
        lock.insert(
            cache_key.to_string(),
            CacheEntry { fetched_at: now_secs(), body: body.clone() },
        );
        CACHE_DIRTY.store(true, std::sync::atomic::Ordering::Release);
    }
    Ok(body)
}

/// Set whenever `cached_get` inserts a new body, so the caller can skip the
/// persist (and its serialize + write) entirely on an all-cache-hit open.
static CACHE_DIRTY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

// ---------------------------------------------------------------------------
// TMDB wire shapes
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct GroupsList {
    #[serde(default)]
    results: Vec<GroupSummary>,
}

#[derive(Deserialize, Clone)]
struct GroupSummary {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
    #[serde(rename = "type", default)]
    kind: i64,
    #[serde(default)]
    group_count: i64,
    #[serde(default)]
    episode_count: i64,
}

#[derive(Serialize, Deserialize)]
struct GroupDetail {
    #[serde(default)]
    groups: Vec<GroupBucket>,
}

#[derive(Serialize, Deserialize)]
struct GroupBucket {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    order: i64,
    #[serde(default)]
    episodes: Vec<GroupEpisode>,
}

/// One episode inside a group. TMDB documents the group payload as carrying
/// full episode objects (name / air_date / still_path), but we do not depend
/// on that: every field past the two numbers is optional, and when the payload
/// turns out to be pointers-only we hydrate from the per-season endpoint.
#[derive(Serialize, Deserialize, Clone)]
struct GroupEpisode {
    #[serde(default)]
    season_number: Option<i64>,
    #[serde(default)]
    episode_number: Option<i64>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    air_date: Option<String>,
    #[serde(default)]
    still_path: Option<String>,
}

#[derive(Deserialize)]
struct SeasonDetail {
    #[serde(default)]
    episodes: Vec<SeasonEpisode>,
}

#[derive(Deserialize)]
struct SeasonEpisode {
    #[serde(default)]
    season_number: Option<i64>,
    #[serde(default)]
    episode_number: Option<i64>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    air_date: Option<String>,
    #[serde(default)]
    still_path: Option<String>,
}

#[derive(Deserialize)]
struct FindResult {
    #[serde(default)]
    tv_results: Vec<FindTv>,
}

#[derive(Deserialize)]
struct FindTv {
    #[serde(default)]
    id: Option<i64>,
}

// ---------------------------------------------------------------------------
// Public shapes (Rust -> React)
//
// NOTE the serde quirk called out in CLAUDE.md: `#[serde(rename)]` is
// BIDIRECTIONAL, so a rename here would change the OUTGOING key too and the TS
// interface would read `undefined`. Everything below serializes with its Rust
// field name, which is exactly what `src/storyArcs.ts` declares.
// ---------------------------------------------------------------------------

/// One selectable arc grouping. A show commonly has several: One Piece has
/// "Story Arc" (55 fine-grained arcs), "Sagas" (11 broad ones), and
/// "Arcs (Official)"; Naruto has "Story Arcs with Filler" (24) and
/// "Manga Story Arcs" (5, canon-only).
#[derive(Clone, Serialize)]
pub struct ArcGrouping {
    pub id: String,
    pub name: String,
    pub description: String,
    /// What Aura shows when it is opened (see `shown_counts`), never TMDB's own
    /// numbers. `None` = not worked out this time (a slow or failed fetch).
    pub arc_count: Option<i64>,
    pub episode_count: Option<i64>,
}

#[derive(Clone, Serialize)]
pub struct StoryArc {
    pub id: String,
    pub name: String,
    pub order: i64,
    /// Aura video ids, in the arc's own order. Cross-season arcs are flat:
    /// the season boundary is invisible and arc order is authoritative.
    pub episode_ids: Vec<String>,
    /// Arc key art. Fandom art when we have it, else an episode still.
    pub image: Option<String>,
    /// "fandom" | "tmdb" | "episode" | "none". Drives the attribution line.
    pub image_source: String,
    /// Earliest / latest release YEAR across the arc's mapped episodes,
    /// taken from AURA's own `released` values so the chip can never
    /// disagree with the episode rows underneath it.
    pub year_start: Option<i64>,
    pub year_end: Option<i64>,
    /// Members TMDB listed that we could not map to an Aura episode (a
    /// special TMDB promoted into the main run, an episode the addon has not
    /// listed yet). Surfaced so the UI can be honest rather than silently
    /// short.
    pub dropped: usize,
}

#[derive(Clone, Serialize)]
pub struct ArcResult {
    pub grouping_id: String,
    pub grouping_name: String,
    /// Every viable grouping, so the UI can offer the switcher.
    pub groupings: Vec<ArcGrouping>,
    pub arcs: Vec<StoryArc>,
    /// Arcs dropped wholesale because the alignment was not confident.
    pub rejected: usize,
}

/// The Aura-side episode list, passed in from the frontend. We take the
/// caller's REAL videos rather than re-fetching a meta, so the ids we hand
/// back are the exact addon ids `fetch_streams` expects. Do not reconstruct
/// them.
#[derive(Deserialize)]
pub struct ArcVideoRef {
    pub id: String,
    #[serde(default)]
    pub season: Option<i64>,
    #[serde(default)]
    pub episode: Option<i64>,
    #[serde(default)]
    pub released: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub thumbnail: Option<String>,
}

// ---------------------------------------------------------------------------
// Grouping selection
// ---------------------------------------------------------------------------

/// Names that are really air-order / season splits which an uploader typed as
/// "Story Arc". Naruto Shippuden alone has a "TVDB Order" and a "Wikipedia
/// Order" both carrying type 5, and Naruto has one literally named "Seasons".
/// These are NOT arcs (they are the season list relabelled), so they are
/// rejected outright rather than merely deprioritised: a "Seasons" tab sitting
/// in the Arcs view is worse than not offering it, and it was slipping onto the
/// grouping switcher on real shows.
fn is_not_an_arc_grouping(name: &str) -> bool {
    let n = name.trim().to_lowercase();
    n == "seasons"
        || n == "season"
        || n.contains("order")     // "TVDB Order", "Wikipedia Order", "Absolute Order", ...
        || n.contains("air date")
        || n.contains("tvdb")
        || n.contains("wikipedia")
}

/// Score a candidate grouping. Higher is better; `None` rejects it outright.
fn score_grouping(g: &GroupSummary, main_run_total: i64) -> Option<f64> {
    if g.kind != GROUP_TYPE_STORY_ARC {
        return None;
    }
    // A single bucket is not a partition, it is the whole show.
    if g.group_count <= 1 {
        return None;
    }
    // Air-order / season splits are not arcs. Drop them entirely.
    if is_not_an_arc_grouping(&g.name) {
        return None;
    }
    // Coverage against the show's real main run. A grouping that only covers
    // half the episodes leaves the rest belonging to no arc at all.
    let coverage = if main_run_total > 0 {
        (g.episode_count as f64) / (main_run_total as f64)
    } else {
        1.0
    };
    if coverage < 0.85 {
        return None;
    }

    let mut score = coverage.min(1.15) * 100.0;
    // Prefer finer arcs, but only as a tiebreak: a show with 55 real arcs is
    // more useful than the same show cut into 12 broad sagas, and the user can
    // switch.
    score += (g.group_count as f64).min(80.0) * 0.25;
    Some(score)
}

// ---------------------------------------------------------------------------
// Counts
// ---------------------------------------------------------------------------

/// A grouping's buckets and episodes. Cached with only the fields Aura reads
/// (re-serialized from `GroupDetail`): TMDB's own body for One Piece is ~700 KB,
/// mostly overviews, and every grouping of a show is kept.
async fn group_detail(group_id: &str, api_key: &str) -> Result<GroupDetail, String> {
    let cache_key = format!("group:{group_id}");
    let parse = |body: &str| {
        serde_json::from_str::<GroupDetail>(body)
            .map_err(|e| format!("TMDB episode_group parse failed: {e}"))
    };
    let cached = cache().lock().ok().and_then(|lock| {
        lock.get(&cache_key)
            .filter(|e| now_secs().saturating_sub(e.fetched_at) < TTL.as_secs())
            .map(|e| e.body.clone())
    });
    if let Some(body) = cached {
        return parse(&body);
    }
    let detail = parse(&tmdb_get(&format!("/tv/episode_group/{group_id}"), api_key).await?)?;
    if let (Ok(mut lock), Ok(body)) = (cache().lock(), serde_json::to_string(&detail)) {
        lock.insert(cache_key, CacheEntry { fetched_at: now_secs(), body });
        CACHE_DIRTY.store(true, std::sync::atomic::Ordering::Release);
    }
    Ok(detail)
}

/// TMDB's side of the join: every main-run episode a group references, keyed by
/// (season, episode), deduped.
fn main_run_episodes(detail: &GroupDetail) -> HashMap<(i64, i64), GroupEpisode> {
    let mut eps = HashMap::new();
    for e in detail.groups.iter().flat_map(|b| &b.episodes) {
        let (Some(s), Some(n)) = (e.season_number, e.episode_number) else { continue };
        if s >= 1 {
            eps.entry((s, n)).or_insert_with(|| e.clone());
        }
    }
    eps
}

/// Align a grouping's episodes with Aura's. Both sides are sorted by their own
/// (season, episode), which is what guarantees the two lists are in the same
/// broadcast order; TMDB's episode_number within a Story-Arc group is already
/// broadcast-sequential, so this is its natural order.
fn align_group(
    eps: &HashMap<(i64, i64), GroupEpisode>,
    aura: &[&ArcVideoRef],
) -> arc_align::Alignment {
    let mut sorted: Vec<(&(i64, i64), &GroupEpisode)> = eps.iter().collect();
    sorted.sort_by_key(|(k, _)| **k);
    let left: Vec<AlignEpisode> = sorted
        .iter()
        .map(|((s, e), ep)| AlignEpisode {
            key: format!("{s}:{e}"),
            title: ep.name.clone().unwrap_or_default(),
            day: ep.air_date.as_deref().and_then(arc_align::parse_day),
        })
        .collect();
    let right: Vec<AlignEpisode> = aura
        .iter()
        .map(|v| AlignEpisode {
            key: v.id.clone(),
            title: v.title.clone().unwrap_or_default(),
            day: v.released.as_deref().and_then(arc_align::parse_day),
        })
        .collect();
    arc_align::align(&left, &right)
}

/// TMDB "s:e" -> (Aura id, confidence), so a lookup is O(1) instead of a scan of
/// ~1168 pairs.
fn aligned_index(alignment: &arc_align::Alignment) -> HashMap<&str, (&str, f64)> {
    alignment
        .pairs
        .iter()
        .map(|p| (p.left_key.as_str(), (p.right_key.as_str(), p.confidence)))
        .collect()
}

/// One TMDB bucket joined to Aura's episodes.
struct MappedBucket {
    episode_ids: Vec<String>,
    dropped: usize,
    low_conf: usize,
    worst: f64,
}

impl MappedBucket {
    /// Confidence gate, but a MAJORITY-based one. A single episode whose title
    /// is a divergent translation (or whose date is a few days off) scores low
    /// but is still the right episode; dropping the whole arc for one such
    /// outlier was killing legitimate tail arcs. A genuinely mis-aligned arc,
    /// by contrast, has MOST of its pairs wrong. So drop only when at least
    /// half the mapped episodes are low-confidence: off-by-one protection
    /// intact, single outliers tolerated.
    fn rejected(&self) -> bool {
        self.low_conf * 2 >= self.episode_ids.len()
    }
}

fn map_bucket(bucket: &GroupBucket, aligned: &HashMap<&str, (&str, f64)>) -> MappedBucket {
    let mut out = MappedBucket { episode_ids: Vec::new(), dropped: 0, low_conf: 0, worst: 1.0 };
    for e in &bucket.episodes {
        // A season-0 member is never mapped: TMDB's and the addon's specials do
        // not correspond, and dropping beats guessing.
        let hit = match (e.season_number, e.episode_number) {
            (Some(s), Some(n)) if s >= 1 => aligned.get(format!("{s}:{n}").as_str()),
            _ => None,
        };
        let Some(&(aura_id, confidence)) = hit else {
            out.dropped += 1;
            continue;
        };
        out.worst = out.worst.min(confidence);
        if confidence < MIN_PAIR_CONFIDENCE {
            out.low_conf += 1;
        }
        out.episode_ids.push(aura_id.to_string());
    }
    out
}

/// (arcs, episodes) a grouping would show if it were opened: the same join and
/// the same gate as the open one. TMDB's `group_count` / `episode_count` are not
/// that: they include the "Specials" bucket (One Piece's 11 sagas read as 12)
/// and arcs the addon files as another show (Bleach's Thousand-Year Blood War).
fn shown_counts(detail: &GroupDetail, alignment: &arc_align::Alignment) -> (i64, i64) {
    let aligned = aligned_index(alignment);
    let shown: Vec<MappedBucket> = detail
        .groups
        .iter()
        .map(|b| map_bucket(b, &aligned))
        .filter(|m| !m.episode_ids.is_empty() && !m.rejected())
        .collect();
    let episodes: std::collections::HashSet<&str> =
        shown.iter().flat_map(|m| &m.episode_ids).map(String::as_str).collect();
    (shown.len() as i64, episodes.len() as i64)
}

/// Whether the episodes carry dates or titles, i.e. anything to align on.
fn is_hydrated(eps: &HashMap<(i64, i64), GroupEpisode>) -> bool {
    let with = eps.values().filter(|e| e.air_date.is_some() || e.name.is_some()).count();
    with * 2 >= eps.len()
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/// Resolve a TMDB tv id from an IMDb id. Only used when the addon meta did not
/// stamp one (`MetaDetail.tmdb_id`) and the caller could not resolve one via
/// the existing kitsu/anidb/anilist path in `publicmetadb::resolve_anime_tmdb_id`.
/// `Ok(None)` means TMDB genuinely has no TV match for this IMDb id (a real,
/// cacheable "no arcs"). An `Err` means we could not ASK (429, 5xx, offline) and
/// must propagate so the caller does not cache a transient failure as a
/// permanent verdict for 24 hours.
async fn find_tmdb_by_imdb<R: Runtime>(
    app: &AppHandle<R>,
    imdb_id: &str,
    key: &str,
) -> Result<Option<i64>, String> {
    let body = cached_get(
        app,
        &format!("find:{imdb_id}"),
        &format!("/find/{imdb_id}?external_source=imdb_id"),
        key,
    )
    .await?;
    let parsed: FindResult = serde_json::from_str(&body)
        .map_err(|e| format!("TMDB /find parse failed: {e}"))?;
    Ok(parsed.tv_results.first().and_then(|t| t.id))
}

/// The TMDB tv id for a show, the way `fetch_story_arcs` resolves it: the
/// addon's own `tmdb_id` when it stamped one, else TMDB's `/find` by IMDb id
/// (through this module's cache). `Ok(None)` when there is no key or no match;
/// an `Err` is a failure to ASK. Used by `manga_chapters.rs` to reach the
/// curated wiki table, which is keyed by TMDB id.
pub async fn resolve_tv_id<R: Runtime>(
    app: &AppHandle<R>,
    tmdb_id: Option<i64>,
    imdb_id: Option<&str>,
) -> Result<Option<i64>, String> {
    if let Some(id) = tmdb_id.filter(|id| *id > 0) {
        return Ok(Some(id));
    }
    let Some(imdb) = imdb_id.filter(|i| i.starts_with("tt")) else { return Ok(None) };
    let Some(key) = tmdb_key() else { return Ok(None) };
    ensure_cache_loaded(app).await;
    let out = find_tmdb_by_imdb(app, imdb, &key).await;
    if CACHE_DIRTY.swap(false, std::sync::atomic::Ordering::AcqRel) {
        persist_cache(app).await;
    }
    out
}

#[tauri::command]
pub async fn fetch_story_arcs<R: Runtime>(
    app: AppHandle<R>,
    tmdb_id: Option<i64>,
    imdb_id: Option<String>,
    videos: Vec<ArcVideoRef>,
    grouping_id: Option<String>,
) -> Result<Option<ArcResult>, String> {
    // Hydrate the disk cache once, up front, off the runtime. Then run the
    // fetch (which touches only the in-memory cache), and persist ONCE at the
    // end, and only if a new body was actually fetched. This wrapper is what
    // guarantees the single load / single conditional write no matter which of
    // the many early-return paths inside the inner fn is taken.
    ensure_cache_loaded(&app).await;
    let out = fetch_story_arcs_inner(&app, tmdb_id, imdb_id, videos, grouping_id).await;
    if CACHE_DIRTY.swap(false, std::sync::atomic::Ordering::AcqRel) {
        persist_cache(&app).await;
    }
    out
}

async fn fetch_story_arcs_inner<R: Runtime>(
    app: &AppHandle<R>,
    tmdb_id: Option<i64>,
    imdb_id: Option<String>,
    videos: Vec<ArcVideoRef>,
    grouping_id: Option<String>,
) -> Result<Option<ArcResult>, String> {
    let Some(key) = tmdb_key() else {
        // No key baked and none supplied: the feature is simply off. This is
        // the same clean no-op MDBList ratings and PublicMetaDB skips take.
        return Ok(None);
    };

    let tv_id = match tmdb_id {
        Some(id) if id > 0 => id,
        _ => match imdb_id.as_deref() {
            // A propagated Err here is deliberate: the frontend caches a
            // successful `null` for 24 h, so laundering a 429 / offline blip
            // into "this show has no arcs" would hide the toggle for a day.
            Some(imdb) if imdb.starts_with("tt") => match find_tmdb_by_imdb(app, imdb, &key).await? {
                Some(id) => id,
                None => {
                    crate::devlog!(info, "arcs", "no TMDB id for {imdb}; arcs unavailable");
                    return Ok(None);
                }
            },
            _ => return Ok(None),
        },
    };

    // Aura's main run, in broadcast order. Specials (season 0) are excluded on
    // both sides: the two databases disagree wildly about them (One Piece:
    // Cinemeta 63 specials vs TMDB 39) and no arc is defined over them.
    //
    // Sort by (season, episode), NOT air date. An earlier build sorted by air
    // date on the theory that a season split might not be broadcast order, but
    // that was a misread of the very case it cited: AIOMetadata labels Naruto's
    // "Jiraiya Returns" as season 2 episode 1, and season 1 has 52 episodes, so a
    // (season, episode) sort places it at position 53 -- exactly right. What
    // AIOMetadata actually corrupts is the DATE (that block is dated ~18 weeks
    // early), so sorting by date is what re-scatters it 17 positions out of place
    // and defeats the alignment. The addon's own numbering is its reliable
    // broadcast order; the aligner uses date + title only for the JOIN, never for
    // ordering. (arc_align's strong-exact-far + interior-fill then survive the bad
    // dates within that correct order.)
    let mut aura: Vec<&ArcVideoRef> = videos
        .iter()
        .filter(|v| v.season.unwrap_or(0) >= 1 && v.episode.is_some())
        .collect();
    aura.sort_by_key(|v| (v.season.unwrap_or(0), v.episode.unwrap_or(0)));
    if aura.len() < 2 {
        return Ok(None);
    }

    // 1. List the groups and pick one.
    let list_body = cached_get(app, &format!("groups:{tv_id}"), &format!("/tv/{tv_id}/episode_groups"), &key).await?;
    let list: GroupsList = serde_json::from_str(&list_body)
        .map_err(|e| format!("TMDB episode_groups parse failed: {e}"))?;

    let main_run_total = aura.len() as i64;
    let mut candidates: Vec<(GroupSummary, f64)> = list
        .results
        .iter()
        .filter_map(|g| score_grouping(g, main_run_total).map(|s| (g.clone(), s)))
        .collect();
    if candidates.is_empty() {
        crate::devlog!(info, "arcs", "tmdb {tv_id}: no viable story-arc grouping");
        return Ok(None);
    }
    candidates.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    let chosen = grouping_id
        .as_deref()
        .and_then(|want| candidates.iter().find(|(g, _)| g.id == want))
        .unwrap_or(&candidates[0])
        .0
        .clone();

    let mut groupings: Vec<ArcGrouping> = candidates
        .iter()
        .map(|(g, _)| ArcGrouping {
            id: g.id.clone(),
            name: g.name.clone(),
            description: g.description.clone(),
            arc_count: None,
            episode_count: None,
        })
        .collect();

    // 2. Expand the chosen group, and meanwhile the others for their counts. Each
    //    of those runs as its own task, so one that outlives the short wait below
    //    still lands in the cache for the next open. Names the switcher hides
    //    (orderGroupings in storyArcs.ts: non-English cuts) are mostly non-ASCII
    //    and not worth a download.
    let others: Vec<_> = groupings
        .iter()
        .map(|g| {
            (g.id != chosen.id && g.name.is_ascii()).then(|| {
                let (id, key) = (g.id.clone(), key.clone());
                tauri::async_runtime::spawn(async move { group_detail(&id, &key).await })
            })
        })
        .collect();
    let detail = group_detail(&chosen.id, &key).await?;
    // Arc art needs only the arcs' names, so its wiki requests run beside the
    // rest. A task, so the alignment below cannot stall them; one an early
    // return leaves behind still lands in the cache.
    let art_task = tauri::async_runtime::spawn({
        let app = app.clone();
        let arc_names: Vec<String> = detail.groups.iter().map(|b| b.name.clone()).collect();
        async move { arc_art::resolve_arc_art(&app, tv_id, &arc_names).await }
    });
    // The open grouping never waits long for a number on another chip.
    let deadline = tokio::time::Instant::now() + COUNT_GRACE;
    let mut other_details: Vec<Option<GroupDetail>> = Vec::with_capacity(others.len());
    for task in others {
        other_details.push(match task {
            Some(t) => tokio::time::timeout_at(deadline, t)
                .await
                .ok()
                .and_then(|joined| joined.ok())
                .and_then(|fetched| fetched.ok()),
            None => None,
        });
    }

    // 3. TMDB's side of the join. The aligner needs order + date + title; it
    //    does NOT need absolute numbers, which is what lets us skip the whole
    //    absolute-numbering minefield.
    let mut tmdb_eps = main_run_episodes(&detail);
    if tmdb_eps.is_empty() {
        return Ok(None);
    }

    // TMDB documents the group payload as carrying full episode objects, but
    // do not bet the feature on it: if the payload came back as bare pointers
    // (no dates AND no titles) the aligner has nothing to score on, so hydrate
    // from the per-season endpoint instead.
    if !is_hydrated(&tmdb_eps) {
        crate::devlog!(
            info, "arcs",
            "tmdb {tv_id}: group payload is pointer-only ({} episodes); fetching seasons",
            tmdb_eps.len()
        );
        let mut seasons: Vec<i64> = tmdb_eps.keys().map(|(s, _)| *s).collect();
        seasons.sort_unstable();
        seasons.dedup();
        for s in seasons {
            let body = match cached_get(
                &app,
                &format!("season:{tv_id}:{s}"),
                &format!("/tv/{tv_id}/season/{s}"),
                &key,
            )
            .await
            {
                Ok(b) => b,
                Err(e) => {
                    crate::devlog!(warn, "arcs", "season {s} fetch failed: {e}");
                    continue;
                }
            };
            let Ok(sd) = serde_json::from_str::<SeasonDetail>(&body) else { continue };
            for se in sd.episodes {
                let (Some(sn), Some(en)) = (se.season_number, se.episode_number) else { continue };
                if let Some(slot) = tmdb_eps.get_mut(&(sn, en)) {
                    if slot.name.is_none() {
                        slot.name = se.name;
                    }
                    if slot.air_date.is_none() {
                        slot.air_date = se.air_date;
                    }
                    if slot.still_path.is_none() {
                        slot.still_path = se.still_path;
                    }
                }
            }
        }
    }

    // 4. Align.
    let alignment = align_group(&tmdb_eps, &aura);

    // The other groupings' counts. A show's groupings mostly cut the same
    // episodes differently (three of One Piece's four), so each distinct set of
    // episodes is aligned once: it is the expensive step.
    let mut other_sets: Vec<(HashMap<(i64, i64), GroupEpisode>, arc_align::Alignment)> = Vec::new();
    for (g, other) in groupings.iter_mut().zip(&other_details) {
        let Some(other) = other else { continue };
        let eps = main_run_episodes(other);
        let same = |set: &HashMap<(i64, i64), GroupEpisode>| {
            set.len() == eps.len() && eps.keys().all(|k| set.contains_key(k))
        };
        let (arcs, episodes) = if same(&tmdb_eps) {
            shown_counts(other, &alignment)
        } else if !is_hydrated(&eps) {
            continue; // nothing to match on: unknown, not zero
        } else if let Some((_, a)) = other_sets.iter().find(|(set, _)| same(set)) {
            shown_counts(other, a)
        } else {
            let a = align_group(&eps, &aura);
            let counts = shown_counts(other, &a);
            other_sets.push((eps, a));
            counts
        };
        g.arc_count = Some(arcs);
        g.episode_count = Some(episodes);
    }
    drop((other_details, other_sets));
    // Opening a grouping none of whose arcs can be shown would show nothing.
    groupings.retain(|g| g.arc_count != Some(0));

    // min_confidence is the number that matters (it is what the arc gate below
    // compares against); min_score is logged alongside it because a big gap
    // between the two means the data was thin, not that the join was bad.
    crate::devlog!(
        info, "arcs",
        "tmdb {tv_id} grouping '{}': {} tmdb eps vs {} aura eps -> aligned {} pairs ({} tmdb-only, {} aura-only), min confidence {:.2} (raw score {:.2})",
        chosen.name,
        tmdb_eps.len(),
        aura.len(),
        alignment.pairs.len(),
        alignment.left_only.len(),
        alignment.right_only.len(),
        alignment.min_confidence(),
        alignment.min_score()
    );
    // Fast lookup of the Aura video behind a mapped id, for year ranges and
    // the still fallback.
    let by_id: HashMap<&str, &ArcVideoRef> =
        aura.iter().map(|v| (v.id.as_str(), *v)).collect();

    // When episodes go unmatched, dump BOTH sides of the break: the TMDB
    // episodes with their dates+titles, and the Aura episodes with theirs, so a
    // bad join against a user's addon is diagnosable without the addon's config.
    // This is the one thing that says WHY the tail did not align (missing dates,
    // a different calendar, or a genuinely different title).
    let tmdb_by_key: HashMap<String, &GroupEpisode> = tmdb_eps
        .iter()
        .map(|((s, e), ep)| (format!("{s}:{e}"), ep))
        .collect();

    if !alignment.left_only.is_empty() {
        let tmdb_sample: Vec<String> = alignment.left_only.iter().take(6).map(|k| {
            let e = tmdb_by_key.get(k);
            format!("{k}[{} {:?}]",
                e.and_then(|e| e.air_date.clone()).unwrap_or_default(),
                e.and_then(|e| e.name.clone()).unwrap_or_default())
        }).collect();
        let aura_sample: Vec<String> = alignment.right_only.iter().take(6).map(|id| {
            let v = by_id.get(id.as_str());
            format!("{id}[{} {:?}]",
                v.and_then(|v| v.released.clone()).unwrap_or_default(),
                v.and_then(|v| v.title.clone()).unwrap_or_default())
        }).collect();
        crate::devlog!(warn, "arcs", "tmdb {tv_id}: {} unmatched TMDB: {:?}", alignment.left_only.len(), tmdb_sample);
        crate::devlog!(warn, "arcs", "tmdb {tv_id}: {} unmatched ADDON: {:?}", alignment.right_only.len(), aura_sample);
    }

    // 5. Arc art. Best-effort and never fatal: a failed wiki fetch just means
    //    the cards fall back to episode stills.
    let art = art_task.await.unwrap_or_default();

    // 6. Build the arcs.
    let mut buckets: Vec<&GroupBucket> = detail.groups.iter().collect();
    buckets.sort_by_key(|b| b.order);

    let aligned = aligned_index(&alignment);

    let mut arcs: Vec<StoryArc> = Vec::new();
    let mut rejected = 0usize;

    for bucket in buckets {
        let mapped = map_bucket(bucket, &aligned);
        let rejected_arc = mapped.rejected();
        let MappedBucket { episode_ids, dropped, low_conf, worst } = mapped;

        if episode_ids.is_empty() {
            crate::devlog!(
                warn, "arcs",
                "arc '{}' empty: 0 of {} episodes mapped (dropped {})",
                bucket.name, bucket.episodes.len(), dropped
            );
            continue;
        }
        if rejected_arc {
            crate::devlog!(
                warn, "arcs",
                "dropping arc '{}': {}/{} episodes low-confidence (worst {:.2})",
                bucket.name, low_conf, episode_ids.len(), worst
            );
            rejected += 1;
            continue;
        }

        // Year range, from Aura's own release dates so the chip agrees with
        // the episode rows.
        let years: Vec<i64> = episode_ids
            .iter()
            .filter_map(|id| by_id.get(id.as_str()))
            .filter_map(|v| v.released.as_deref())
            .filter_map(|d| d.get(0..4).and_then(|y| y.parse::<i64>().ok()))
            .filter(|y| *y > 1900 && *y < 2200)
            .collect();

        // The first mapped episode that has a still.
        let still = bucket
            .episodes
            .iter()
            .filter_map(|e| Some(format!("{}:{}", e.season_number?, e.episode_number?)))
            .filter(|k| aligned.contains_key(k.as_str()))
            .find_map(|k| tmdb_by_key.get(&k)?.still_path.clone())
            .map(|p| format!("{TMDB_STILL_BASE}{p}"));
        let image_fandom = art.get(&arc_art::normalize_arc_name(&bucket.name)).cloned();
        let image_episode = episode_ids
            .first()
            .and_then(|id| by_id.get(id.as_str()))
            .and_then(|v| v.thumbnail.clone());

        let (image, image_source) = match (image_fandom, still, image_episode) {
            (Some(f), _, _) => (Some(f), "fandom"),
            (None, Some(s), _) => (Some(s), "tmdb"),
            (None, None, Some(e)) => (Some(e), "episode"),
            _ => (None, "none"),
        };

        arcs.push(StoryArc {
            id: if bucket.id.is_empty() {
                format!("{}:{}", chosen.id, bucket.order)
            } else {
                bucket.id.clone()
            },
            name: bucket.name.clone(),
            order: bucket.order,
            episode_ids,
            image,
            image_source: image_source.to_string(),
            year_start: years.iter().min().copied(),
            year_end: years.iter().max().copied(),
            dropped,
        });
    }

    if arcs.is_empty() {
        crate::devlog!(warn, "arcs", "tmdb {tv_id}: every arc was rejected or empty");
        return Ok(None);
    }

    if let Some(g) = groupings.iter_mut().find(|g| g.id == chosen.id) {
        let episodes: std::collections::HashSet<&str> =
            arcs.iter().flat_map(|a| &a.episode_ids).map(String::as_str).collect();
        g.arc_count = Some(arcs.len() as i64);
        g.episode_count = Some(episodes.len() as i64);
    }

    Ok(Some(ArcResult {
        grouping_id: chosen.id,
        grouping_name: chosen.name,
        groupings,
        arcs,
        rejected,
    }))
}

// Re-export so `arcs::arc_art` reads naturally at the one call site above.
use crate::arc_art;

#[cfg(test)]
mod tests {
    use super::*;

    fn grp(name: &str, kind: i64, count: i64, eps: i64) -> GroupSummary {
        GroupSummary {
            id: "x".into(),
            name: name.into(),
            description: String::new(),
            kind,
            group_count: count,
            episode_count: eps,
        }
    }

    #[test]
    fn counts_are_the_arcs_the_list_would_show() {
        // In miniature: TMDB's "Specials" bucket (One Piece), an arc the addon
        // files as another show (Bleach's Thousand-Year Blood War), an empty
        // bucket, and a special listed inside a real arc.
        let ep = |s: i64, n: i64| {
            let (date, title) = (format!("{}-01-{:02}", 2000 + s * 10, n), format!("Title {s} number {n}"));
            format!(r#"{{"season_number":{s},"episode_number":{n},"air_date":"{date}","name":"{title}"}}"#)
        };
        let bucket = |name: &str, eps: &[String]| {
            format!(r#"{{"name":"{name}","episodes":[{}]}}"#, eps.join(","))
        };
        let json = format!(
            r#"{{"groups":[{},{},{},{},{}]}}"#,
            bucket("Specials", &[ep(0, 1)]),
            bucket("One", &[ep(1, 1), ep(1, 2), ep(1, 3)]),
            bucket("Two", &[ep(0, 2), ep(1, 4), ep(1, 5), ep(1, 6)]),
            bucket("Blood War", &[ep(2, 1), ep(2, 2), ep(2, 3)]),
            bucket("Next", &[]),
        );
        let detail: GroupDetail = serde_json::from_str(&json).unwrap();
        let videos: Vec<ArcVideoRef> = (1..=6)
            .map(|n| {
                serde_json::from_value(serde_json::json!({
                    "id": format!("tt1:1:{n}"), "season": 1, "episode": n,
                    "released": format!("2010-01-{n:02}"), "title": format!("Title 1 number {n}"),
                }))
                .unwrap()
            })
            .collect();
        let aura: Vec<&ArcVideoRef> = videos.iter().collect();
        let alignment = align_group(&main_run_episodes(&detail), &aura);
        assert_eq!(shown_counts(&detail, &alignment), (2, 6));
        let nothing = align_group(&main_run_episodes(&detail), &[]);
        assert_eq!(shown_counts(&detail, &nothing), (0, 0));
        // What is cached reads back the same.
        let again: GroupDetail =
            serde_json::from_str(&serde_json::to_string(&detail).unwrap()).unwrap();
        let alignment = align_group(&main_run_episodes(&again), &aura);
        assert_eq!(shown_counts(&again, &alignment), (2, 6));
    }

    #[test]
    fn air_order_and_season_groupings_are_rejected_outright() {
        // These carry TMDB type 5 ("Story Arc") on real shows but are the season
        // list relabelled, not arcs. Naruto's "Seasons" was slipping onto the
        // grouping switcher; it must score None.
        for bad in ["Seasons", "season", "TVDB Order", "Wikipedia Order", "Absolute Order"] {
            assert!(is_not_an_arc_grouping(bad), "{bad} should be rejected");
            assert!(
                score_grouping(&grp(bad, GROUP_TYPE_STORY_ARC, 20, 220), 220).is_none(),
                "{bad} must not score",
            );
        }
    }

    #[test]
    fn real_arc_groupings_score() {
        // Naruto's genuine arc groupings must survive.
        for good in ["Story Arcs with Filler", "Official Story Arcs", "Italian Sagas", "Sagas"] {
            assert!(!is_not_an_arc_grouping(good), "{good} should NOT be rejected");
            assert!(
                score_grouping(&grp(good, GROUP_TYPE_STORY_ARC, 10, 220), 220).is_some(),
                "{good} must score",
            );
        }
    }

    #[test]
    fn low_coverage_and_single_bucket_are_rejected() {
        // "Manga Story Arcs" (129 of 220) leaves a third of the show in no arc.
        assert!(score_grouping(&grp("Manga Story Arcs", GROUP_TYPE_STORY_ARC, 5, 129), 220).is_none());
        // A single bucket is the whole show, not a partition.
        assert!(score_grouping(&grp("Everything", GROUP_TYPE_STORY_ARC, 1, 220), 220).is_none());
        // Wrong type is never an arc grouping.
        assert!(score_grouping(&grp("Absolute", 2, 2, 220), 220).is_none());
    }
}
