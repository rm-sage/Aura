// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! IMDB → AniList ID resolution map, backed by the community-maintained
//! [Fribb/anime-lists](https://github.com/Fribb/anime-lists) dataset.
//!
//! Purpose: skip the AniList title-search round-trip for known anime.
//! `scrobble_anilist::save_progress` resolves an Aura session to an
//! AniList media id by either (a) consulting this map, (b) hitting the
//! per-show on-disk cache, or (c) falling back to a fuzzy title search.
//! Path (a) is O(1) hash lookup and removes a class of failure modes
//! (AniList's fuzzy search rejecting titles with punctuation — see the
//! Frieren "Beyond Journey's End" case that motivated this whole arc).
//!
//! Lifecycle:
//!   • On startup, `warm_cache()` is spawned on the async runtime.
//!     Reads from `<app_data>/anime-id-map.json` when present + fresh
//!     (≤ 7 days old); otherwise fetches from Fribb's upstream.
//!   • Failure modes are non-fatal — a missing / unreachable map just
//!     leaves the in-memory state empty, and `lookup()` returns None.
//!     scrobble_anilist then takes the existing title-search path,
//!     same as pre-this-task behavior.
//!
//! Multi-season caveat: an IMDB id often spans multiple AniList entries
//! (one per season, each with its own anilist_id and anidb_id). Without
//! the separate `Anime-Lists/anime-lists` XML cour-split mapping, we
//! can't deterministically pick "the AniList id for season N" from
//! Fribb data alone. The heuristic here is: when multiple anilist_ids
//! share an imdb_id, store as Vec, and at lookup time use `season - 1`
//! as the index into that Vec. Fribb's data tends to order entries by
//! anidb_id creation order, which typically matches air-order for
//! sequels — good enough for most cases. When wrong, AniList's
//! `progress > episodes` guard rejects the save and the caller falls
//! through to title-search. Proper season-to-anilist tiebreak would
//! require the Anime-Lists XML wiring — tracked as a future
//! enhancement.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use serde::Deserialize;
use tauri::{AppHandle, Manager, Runtime};

// The FULL dataset, NOT `anime-lists-reduced.json`. Fribb dropped `anilist_id`
// (and mal/kitsu/anidb) from the reduced file — its schema is now just
// anidb/tmdb/tvdb/imdb + season + episode_offset — so the reduced file resolves
// NOTHING here (every row parses with anilist_id=None and lookup() always
// returns None). The full file still carries anilist_id / mal_id / kitsu_id /
// anidb_id alongside imdb_id, which is exactly what `FribbEntry` reads; serde
// ignores the extra provider-id / season / offset fields.
const FRIBB_URL: &str = "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json";
const TTL: Duration = Duration::from_secs(7 * 24 * 3600);

/// Subset of Fribb's per-anime row that we care about. The full row
/// also has tvdb / tmdb fields; we ignore those. Defaulted so rows
/// missing an `anilist_id` (most non-anime) don't fail parsing.
#[derive(Deserialize)]
struct FribbEntry {
    #[serde(default)]
    anilist_id: Option<u64>,
    #[serde(default)]
    mal_id: Option<u64>,
    #[serde(default)]
    kitsu_id: Option<u64>,
    #[serde(default)]
    anidb_id: Option<u64>,
    // Fribb changed `imdb_id` from a plain string ("tt123") to an ARRAY of
    // strings (["tt123"]) for multi-imdb entries (and many rows now omit it).
    // Accept string OR [string] (first wins) OR null/absent — a bare
    // `Option<String>` failed to deserialize the array rows, which made
    // serde reject the WHOLE array and left the map empty ("snapshot
    // unparseable").
    #[serde(default, deserialize_with = "de_imdb_id")]
    imdb_id: Option<String>,
    // Which TVDB / TMDB season this AniList entry maps to (full dataset only),
    // and the entry kind ("TV" / "ONA" / "OVA" / "SPECIAL" / "MOVIE"). These
    // drive the season-aware, main-run-filtered lookup that replaced the
    // fragile positional (season-1) index. Absent on rows Fribb hasn't tagged.
    #[serde(default)]
    season: Option<FribbSeason>,
    #[serde(rename = "type", default)]
    kind: Option<String>,
    /// Where this entry's episode 1 sits inside its TMDB season (Frieren's
    /// second cour is TMDB season 1 from episode 29: `{"tmdb": 28}`).
    #[serde(default)]
    episode_offset: Option<FribbOffset>,
}

/// The `episode_offset` sub-object of a full-dataset Fribb row.
#[derive(Deserialize, Default)]
struct FribbOffset {
    #[serde(default)]
    tvdb: Option<u32>,
    #[serde(default)]
    tmdb: Option<u32>,
}

/// The `season` sub-object of a full-dataset Fribb row (`{tvdb, tmdb}`).
#[derive(Deserialize, Default)]
struct FribbSeason {
    #[serde(default)]
    tvdb: Option<u32>,
    #[serde(default)]
    tmdb: Option<u32>,
}

/// Deserialize Fribb's `imdb_id`: a string, an array of strings (first
/// wins), or null / absent.
fn de_imdb_id<'de, D>(d: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum StringOrVec {
        One(String),
        Many(Vec<String>),
    }
    Ok(match Option::<StringOrVec>::deserialize(d)? {
        Some(StringOrVec::One(s)) => Some(s),
        Some(StringOrVec::Many(v)) => v.into_iter().next(),
        None => None,
    })
}

/// One row's worth of cross-anime ids — what we keep in the in-memory
/// index per imdb-id. Multi-cour shows produce multiple of these
/// under the same imdb-id key (Fribb's data shape).
///
/// The two ids any lookup surfaces (`anilist_id`, `mal_id`) plus the
/// season / main-run signals the season-aware lookup needs. Fribb's
/// `kitsu_id` / `anidb_id` still gate inclusion in `build_index` (a row
/// needs ≥1 anime id of any kind) but aren't read back, so they're not
/// stored. If a future caller needs the cour-specific kitsu / anidb id,
/// re-add the fields here and the assignments in `build_index`.
#[derive(Clone, Debug, Default)]
pub struct AnimeIdRow {
    pub anilist_id: Option<u64>,
    pub mal_id:     Option<u64>,
    /// TVDB / TMDB season this entry maps to (full dataset), used to MATCH a
    /// requested season instead of positionally indexing the Vec.
    pub season_tvdb: Option<u32>,
    pub season_tmdb: Option<u32>,
    /// True for main-run episodic formats (TV / ONA). OVA / SPECIAL / MOVIE
    /// rows interleave the Vec, so they're excluded from season matching to
    /// stop them shifting a pick onto the wrong cour.
    pub is_main: bool,
    /// Where this entry's episode 1 sits inside its TVDB / TMDB season
    /// (Fribb's `episode_offset`): the second cour of a split season starts
    /// past the first (Slime Season 2 Part 2 is TVDB S2 from episode 13:
    /// `{"tvdb": 12}`). Absent = the season's first episode.
    pub offset_tvdb: Option<u32>,
    pub offset_tmdb: Option<u32>,
}

impl AnimeIdRow {
    /// The season this row stands for: its TVDB tag, the TMDB one only when it
    /// has no TVDB tag (TMDB often folds a later cour into season 1).
    pub fn season(&self) -> Option<u32> {
        self.season_tvdb.or(self.season_tmdb)
    }

    /// The episode offset in the numbering [`Self::season`] reads (0 when absent).
    pub fn season_offset(&self) -> u32 {
        if self.season_tvdb.is_some() { self.offset_tvdb } else { self.offset_tmdb }.unwrap_or(0)
    }
}

/// The sorted episode offsets of season `s`'s cours when Fribb splits it into
/// several main-run entries that start at different points (Slime Season 2:
/// `[0, 12]`). None for any season that is not split that way: one tagged
/// main row (whatever its offset), or several sharing no offset above 0 (two
/// equal-offset rows are ambiguous data, not a split: the lookups keep their
/// old answer for them). Only a split season reads [`season_cour`].
pub fn split_season_offsets(rows: &[AnimeIdRow], s: u32) -> Option<Vec<u32>> {
    if s == 0 {
        return None;
    }
    let mut offsets: Vec<u32> = rows
        .iter()
        .filter(|r| r.is_main && r.season() == Some(s))
        .map(AnimeIdRow::season_offset)
        .collect();
    if offsets.len() < 2 || !offsets.iter().any(|o| *o > 0) {
        return None;
    }
    offsets.sort_unstable();
    Some(offsets)
}

/// The cours ("parts") of a season [`split_season_offsets`] calls split, in
/// episode order: each main-run row with its Fribb offset, so the Detail page
/// can label "Part 1" / "Part 2" and target one by its exact ids. None when the
/// season is not split, or when two cours share an offset (ambiguous data:
/// [`season_cour`] refuses it too, so no part could be picked).
pub fn split_season_parts(rows: &[AnimeIdRow], s: u32) -> Option<Vec<&AnimeIdRow>> {
    split_season_offsets(rows, s)?;
    let mut parts: Vec<&AnimeIdRow> = rows.iter().filter(|r| r.is_main && r.season() == Some(s)).collect();
    parts.sort_by_key(|r| r.season_offset());
    if parts.windows(2).any(|w| w[0].season_offset() == w[1].season_offset()) {
        return None;
    }
    Some(parts)
}

/// The cour of season `s` that holds the season's `episode`, and that
/// episode's number LOCAL to the cour, for a season Fribb splits into several
/// entries (Slime Season 2: AniList 108511 for episodes 1-12, 116742 from
/// episode 13, both TVDB season 2). Exact ids only: the season's main-run
/// rows (by [`AnimeIdRow::season`]) ordered by their Fribb episode offset;
/// the pick is the last cour whose offset is below `episode`.
///
/// `None`: no main-run row is tagged with season `s` (the caller keeps its
/// own rules for untagged rows). `Some(None)`: tagged rows exist but none
/// holds the episode, or the data is ambiguous (two cours with the same
/// offset, or a split season whose first cour has an offset: Fribb lists only
/// a later cour, so an early episode has no entry). Never a guess.
pub fn season_cour(rows: &[AnimeIdRow], s: u32, episode: u32) -> Option<Option<(&AnimeIdRow, u32)>> {
    let mut cours: Vec<&AnimeIdRow> = rows.iter().filter(|r| r.is_main && r.season() == Some(s)).collect();
    if cours.is_empty() {
        return None;
    }
    if s == 0 || episode == 0 {
        return Some(None);
    }
    cours.sort_by_key(|r| r.season_offset());
    if cours.windows(2).any(|w| w[0].season_offset() == w[1].season_offset()) {
        return Some(None);
    }
    Some(
        cours
            .iter()
            .rev()
            .find(|r| r.season_offset() < episode)
            .map(|r| (*r, episode - r.season_offset())),
    )
}

/// In-memory lookup. Populated by `warm_cache`; accessed by
/// `scrobble_anilist::save_progress` via `lookup()` for AniList and by
/// `aniskip` resolution paths via `lookup_mal()`.
static MAP: OnceLock<Mutex<HashMap<String, Vec<AnimeIdRow>>>> = OnceLock::new();

fn map_slot() -> &'static Mutex<HashMap<String, Vec<AnimeIdRow>>> {
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The startup warm-up's progress: false until `warm_cache` has finished
/// (installed a map, kept a stale one, or given up for the session), true
/// after. Every `install` also wakes the waiters (`send_modify`), so
/// [`wait_until_loaded`] returns the moment a map is in, without a poll.
static WARMED: OnceLock<tokio::sync::watch::Sender<bool>> = OnceLock::new();

fn warmed_slot() -> &'static tokio::sync::watch::Sender<bool> {
    WARMED.get_or_init(|| tokio::sync::watch::channel(false).0)
}

/// Marks the warm-up finished when `warm_cache` returns by ANY path (early
/// returns, a failed fetch, a panic unwinding through it).
struct WarmDone;

impl Drop for WarmDone {
    fn drop(&mut self) {
        warmed_slot().send_replace(true);
    }
}

/// Wait, at most `max`, for the id map to hold entries. True when it does.
/// Returns at once when the map is already in, or when the warm-up has
/// finished without one (no snapshot and a failed fetch: nothing more will
/// come this session). For the exact-id resolvers that must not let a
/// season-level id stand in while the map is still loading.
pub async fn wait_until_loaded(max: Duration) -> bool {
    let mut rx = warmed_slot().subscribe();
    let waited = tokio::time::timeout(max, async {
        loop {
            if entry_count() > 0 || *rx.borrow_and_update() {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    })
    .await;
    if waited.is_err() {
        crate::devlog!(info, "anime-id-map", "id map still loading after {} s", max.as_secs());
    }
    entry_count() > 0
}

/// Where a MAL entry sits in TMDB's numbering, for EVERY Fribb row with a
/// mal_id, whether or not it carries an imdb_id (`MAP` keeps only rows with
/// one, and Fribb lists many TV cours without: the `kitsu:` / `mal:`
/// PublicMetaDB fallback needs those). A few bytes per entry, ~13k entries.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct MalTmdb {
    season_tmdb: Option<u32>,
    offset_tmdb: Option<u32>,
    /// TV / ONA (see `AnimeIdRow::is_main`).
    is_main: bool,
}

static MAL_TMDB: OnceLock<Mutex<HashMap<u64, MalTmdb>>> = OnceLock::new();

fn mal_tmdb_slot() -> &'static Mutex<HashMap<u64, MalTmdb>> {
    MAL_TMDB.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    if std::fs::create_dir_all(&dir).is_err() {
        return None;
    }
    // -v2: bumped when the upstream source moved from the reduced file to the
    // full file. Ignoring the old `anime-id-map.json` snapshot (reduced schema,
    // no anilist_id) stops a stale <=7-day cache from keeping the map empty
    // after the switch — the next launch refetches the full file cleanly.
    Some(dir.join("anime-id-map-v2.json"))
}

fn parse_entries(text: &str) -> Option<Vec<FribbEntry>> {
    // Fribb's dataset is a top-level array. Fast path: deserialize straight
    // into `Vec<FribbEntry>`. serde ignores the full file's extra fields (the
    // other provider ids, nested season / episode_offset objects), so this is
    // far lighter than building a `serde_json::Value` DOM for the ~7.5 MB full
    // file — it only allocates the five Options we keep per row.
    if let Ok(rows) = serde_json::from_str::<Vec<FribbEntry>>(text) {
        return Some(rows);
    }
    // Fallback: parse the array structurally, then deserialize each row
    // INDEPENDENTLY so a single row whose shape drifted (Fribb periodically
    // restructures — imdb_id became an array; themoviedb_id / tvdb_id became
    // objects) skips just that row instead of failing the whole map. Combined
    // with the string-or-array `imdb_id` handling above, the rows we actually
    // want (those carrying an imdb_id) survive the current format.
    let rows: Vec<serde_json::Value> = serde_json::from_str(text).ok()?;
    Some(
        rows.into_iter()
            .filter_map(|v| serde_json::from_value::<FribbEntry>(v).ok())
            .collect(),
    )
}

fn build_index(entries: &[FribbEntry]) -> HashMap<String, Vec<AnimeIdRow>> {
    let mut m: HashMap<String, Vec<AnimeIdRow>> = HashMap::with_capacity(entries.len());
    for e in entries {
        // Index any row carrying an imdb_id + AT LEAST ONE anime id.
        // The earlier filter required anilist_id specifically, which
        // dropped rows where Fribb has only mal/kitsu but no anilist
        // (occasionally happens for older entries). Inclusive shape
        // lets aniskip mal lookups succeed for those too.
        let Some(imdb) = &e.imdb_id else { continue };
        if imdb.is_empty() { continue; }
        if e.anilist_id.is_none() && e.mal_id.is_none()
            && e.kitsu_id.is_none() && e.anidb_id.is_none() {
            continue;
        }
        m.entry(imdb.clone()).or_default().push(AnimeIdRow {
            anilist_id: e.anilist_id,
            mal_id:     e.mal_id,
            season_tvdb: e.season.as_ref().and_then(|s| s.tvdb),
            season_tmdb: e.season.as_ref().and_then(|s| s.tmdb),
            is_main: is_main_kind(e.kind.as_deref()),
            offset_tvdb: e.episode_offset.as_ref().and_then(|o| o.tvdb),
            offset_tmdb: e.episode_offset.as_ref().and_then(|o| o.tmdb),
        });
    }
    m
}

fn is_main_kind(kind: Option<&str>) -> bool {
    kind.map(|k| k.eq_ignore_ascii_case("TV") || k.eq_ignore_ascii_case("ONA")).unwrap_or(false)
}

/// The `MAL_TMDB` index: every row with a mal_id (the first row wins when
/// Fribb lists one twice).
fn build_mal_index(entries: &[FribbEntry]) -> HashMap<u64, MalTmdb> {
    let mut m: HashMap<u64, MalTmdb> = HashMap::with_capacity(entries.len());
    for e in entries {
        let Some(mal) = e.mal_id else { continue };
        m.entry(mal).or_insert(MalTmdb {
            offset_tmdb: e.episode_offset.as_ref().and_then(|o| o.tmdb),
            season_tmdb: e.season.as_ref().and_then(|s| s.tmdb),
            is_main: is_main_kind(e.kind.as_deref()),
        });
    }
    m
}

fn install(entries: Vec<FribbEntry>) {
    // Build the resident index, then drop the parse Vec (~2-3 MB of full
    // Fribb rows) BEFORE taking the map lock — so the transient overlap of
    // {parse Vec + new index + old index under lock} is trimmed at startup.
    let next = build_index(&entries);
    let next_mal = build_mal_index(&entries);
    drop(entries);
    let count = next.len();
    // Both indexes are replaced together, never one without the other.
    if let (Ok(mut g), Ok(mut gm)) = (map_slot().lock(), mal_tmdb_slot().lock()) {
        *g = next;
        *gm = next_mal;
    }
    // Wake `wait_until_loaded` (the value is unchanged: only the warm-up's
    // end sets it).
    warmed_slot().send_modify(|_| {});
    crate::devlog!(info, "anime-id-map", "installed {count} imdb->anime-ids entries");
}

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
fn client() -> &'static reqwest::Client {
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .https_only(true)
            .user_agent(concat!("Aura/", env!("CARGO_PKG_VERSION"), " anime-id-map"))
            .build()
            .expect("anime-id-map HTTP client init failed")
    })
}

async fn fetch_fresh() -> Result<String, String> {
    let resp = client().get(FRIBB_URL).send().await.map_err(|e| format!("fetch: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("upstream returned HTTP {}", status.as_u16()));
    }
    resp.text().await.map_err(|e| format!("read body: {e}"))
}

/// Parse a snapshot file straight from disk, so the ~7.5 MB text is never held
/// beside the parse. Only when that fast path fails is the text read whole for
/// `parse_entries`' row-by-row fallback. Blocking: run it on the blocking pool.
fn parse_file(path: &std::path::Path) -> Option<Vec<FribbEntry>> {
    let file = std::fs::File::open(path).ok()?;
    if let Ok(rows) = serde_json::from_reader::<_, Vec<FribbEntry>>(std::io::BufReader::new(file)) {
        return Some(rows);
    }
    let text = std::fs::read_to_string(path).ok()?;
    parse_entries(&text)
}

/// Parse and install the on-disk snapshot. False when it is missing or
/// unparseable. Blocking.
fn install_from_disk(path: &std::path::Path) -> bool {
    match parse_file(path) {
        Some(entries) => {
            install(entries);
            true
        }
        None => false,
    }
}

/// Replace `path` with `text` atomically: written beside it, then renamed over
/// it, so a reader (the import's `reverse_lookup`, while `warm_cache`
/// refreshes a stale snapshot) sees the old file or the new one, never a
/// truncated one. std opens files with FILE_SHARE_DELETE on Windows, so the
/// rename succeeds while a reader holds the old file open.
fn write_atomic(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let res = std::fs::write(&tmp, text).and_then(|()| std::fs::rename(&tmp, path));
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

/// Write a freshly fetched snapshot, then parse and install it. The text is
/// dropped as soon as it is on disk and the parse reads the file, so the text,
/// the parse and the indexes are never all resident together. A failed write
/// parses the text in memory instead. Blocking.
fn store_and_install(path: &std::path::Path, text: String) -> bool {
    // Written before parsing so a later run can use the cache even if this
    // parse trips a transient error.
    let parsed = match write_atomic(path, &text) {
        Ok(()) => {
            drop(text);
            parse_file(path)
        }
        Err(e) => {
            crate::devlog!(warn, "anime-id-map", "cache write failed: {e}");
            let parsed = parse_entries(&text);
            drop(text);
            parsed
        }
    };
    match parsed {
        Some(entries) => {
            install(entries);
            true
        }
        None => false,
    }
}

/// Run blocking work (file reads, the parse, the index build) off the async
/// workers. `None` when the task panicked.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tauri::async_runtime::spawn_blocking(f).await.ok()
}

/// Background warm-up. Call once during app setup; non-blocking.
///
/// Flow:
///   1. Install the on-disk snapshot, fresh or not, so the resolvers have a
///      map within moments of launch (an empty map reads every IMDb title as
///      unmatched). If it is <= 7 days old, that is all. A snapshot whose age
///      cannot be told (unreadable metadata, an mtime in the future after the
///      clock moved back) is installed too, and refreshed like a stale one.
///   2. Otherwise fetch from Fribb upstream, write to disk, and install it in
///      place of the stale copy.
///   3. On network failure the stale snapshot stays installed: anything is
///      better than nothing for the resolver.
///
/// File reads, parses and index builds run on the blocking pool. While a
/// refresh runs, the installed (stale) index stays resident beside the new
/// parse and index (that keeps the map answering), but never beside the
/// fetched text, which is dropped once written.
///
/// Failures here are silent / log-only. The resolver returns None when
/// the map is empty, which gracefully degrades to the existing title-
/// search code path in scrobble_anilist.
pub async fn warm_cache<R: Runtime>(app: AppHandle<R>) {
    let _done = WarmDone;
    let path = match cache_path(&app) {
        Some(p) => p,
        None => {
            crate::devlog!(warn, "anime-id-map", "no app_data_dir: disabled");
            return;
        }
    };

    // One-time cleanup of the pre-v2 snapshot (reduced schema, no anilist_id).
    // cache_path now only ever references the -v2 file, so the legacy file would
    // otherwise linger in app_data forever. Best-effort; ignore any error.
    if let Some(dir) = path.parent() {
        let _ = std::fs::remove_file(dir.join("anime-id-map.json"));
    }

    let meta = std::fs::metadata(&path);
    // Present unless the OS says it is not there: unreadable metadata still
    // gets a read attempt.
    let on_disk = match &meta {
        Ok(_) => true,
        Err(e) => e.kind() != std::io::ErrorKind::NotFound,
    };
    // None: unknown (no metadata, no mtime, or an mtime in the future).
    let disk_age = meta
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| SystemTime::now().duration_since(t).ok());
    let installed = on_disk && {
        let p = path.clone();
        blocking(move || install_from_disk(&p)).await.unwrap_or(false)
    };
    if installed && disk_age.is_some_and(|age| age < TTL) {
        return;
    }
    if installed && disk_age.is_none() {
        crate::devlog!(info, "anime-id-map", "cached snapshot age unknown: installed it, refreshing");
    }
    if on_disk && !installed {
        crate::devlog!(warn, "anime-id-map", "cached snapshot unparseable: refetching");
    }

    match fetch_fresh().await {
        Ok(text) => {
            let p = path.clone();
            if !blocking(move || store_and_install(&p, text)).await.unwrap_or(false) {
                crate::devlog!(warn, "anime-id-map", "fresh snapshot unparseable");
            }
        }
        Err(e) if installed => {
            crate::devlog!(warn, "anime-id-map", "fetch failed ({e}): keeping the stale snapshot");
        }
        Err(e) => {
            crate::devlog!(warn, "anime-id-map", "fetch failed ({e}): no id map this session");
        }
    }
}

/// Resolve an IMDB show id to an AniList media id.
///
/// `season` is the user's-VideoEntry-authoritative season number when
/// available. Single-row shows resolve directly. For multi-row shows
/// (multi-cour anime) with season > 1 we MATCH the row whose Fribb
/// TVDB/TMDB season equals `season`, restricted to main-run (TV/ONA)
/// rows and only when that match is UNIQUE — a deliberate change from
/// the old positional `season - 1` index, which the full dataset's
/// interleaved OVA/SPECIAL/MOVIE rows shifted onto the wrong cour. A
/// non-unique or unmatched season returns None so the caller's own
/// resolver disambiguates rather than trusting a wrong-cour guess.
///
/// Returns None when the imdb_id isn't in the map (uncached, niche, or
/// the map hasn't been warmed yet) OR when the season is ambiguous.
/// Caller is expected to fall through to the existing cache +
/// title-search / SEQUEL-walk resolution.
pub fn lookup(imdb_id: &str, season: Option<u32>) -> Option<u64> {
    lookup_row(imdb_id, season).and_then(|r| r.anilist_id)
}

/// Same lookup heuristic as `lookup`, but returns the MAL id slot.
/// Used by the AniSkip submission path so cour-2 episodes of multi-
/// cour anime get the correct per-cour MAL entry (e.g. Frieren cour 2
/// → MAL 59978 rather than the show-root cour 1 MAL 52991).
pub fn lookup_mal(imdb_id: &str, season: Option<u32>) -> Option<u64> {
    lookup_row(imdb_id, season).and_then(|r| r.mal_id)
}

/// STRICT season variants for AniSkip, whose timings belong to one MAL entry
/// and one LOCAL episode. They differ from `lookup` / `lookup_mal` only for a
/// season > 1 on a show with a single Fribb row: the lenient lookup returns
/// that row for ANY season (One Piece, Naruto Shippuden: one absolute-numbered
/// entry), and pairing it with a later season's LOCAL episode fetches another
/// episode's opening. Here the lone row must be a main-run row tagged with
/// that season, as for multi-row shows. The scrobblers keep the lenient
/// lookup (their offset handling expects it).
pub fn lookup_mal_for_season(imdb_id: &str, season: Option<u32>) -> Option<u64> {
    lookup_row_with(imdb_id, season, true).and_then(|r| r.mal_id)
}

/// AniList slot of [`lookup_mal_for_season`].
pub fn lookup_for_season(imdb_id: &str, season: Option<u32>) -> Option<u64> {
    lookup_row_with(imdb_id, season, true).and_then(|r| r.anilist_id)
}

fn lookup_row(imdb_id: &str, season: Option<u32>) -> Option<AnimeIdRow> {
    lookup_row_with(imdb_id, season, false)
}

/// The lenient lookup for one EPISODE: the cour of a split season that holds
/// it (see [`season_cour`]) and the episode's number local to that cour.
/// Seasons Fribb does not split ([`split_season_offsets`]) answer exactly as
/// [`lookup`] does, with the episode unchanged. The scrobbler uses it.
pub fn lookup_episode(imdb_id: &str, season: Option<u32>, episode: u32) -> Option<(AnimeIdRow, u32)> {
    let g = map_slot().lock().ok()?;
    pick_row_for_episode(g.get(imdb_id)?, season, episode)
}

/// [`lookup_episode`]'s pure half (tests).
pub(crate) fn pick_row_for_episode(entries: &[AnimeIdRow], season: Option<u32>, episode: u32) -> Option<(AnimeIdRow, u32)> {
    if let Some(s) = season {
        // Specials with a main-run row tagged season 0 (Slime's Visions of
        // Coleus ONA): never one main cour's episode.
        if s == 0 && entries.iter().any(|r| r.is_main && r.season() == Some(0)) {
            return None;
        }
        if split_season_offsets(entries, s).is_some() {
            return season_cour(entries, s, episode)
                .flatten()
                .map(|(r, local)| (r.clone(), local));
        }
    }
    pick_row(entries, season, false).map(|r| (r, episode))
}

/// The cour of a SPLIT season only: the row holding `episode` when
/// [`split_season_offsets`] says season `s` is split, else None. No lenient
/// fallback (a lone S1 row never answers for S2), so a per-cour resolver
/// cannot credit an unmapped later season to an earlier cour.
fn split_cour_row(entries: &[AnimeIdRow], season: Option<u32>, episode: u32) -> Option<(AnimeIdRow, u32)> {
    let s = season?;
    split_season_offsets(entries, s)?;
    season_cour(entries, s, episode).flatten().map(|(r, local)| (r.clone(), local))
}

/// What the skip pipeline (AniSkip, its submit, the theme match, the
/// pre-scan) may use for one episode of an IMDb-keyed season, by Fribb's split
/// rows alone (exact ids, no search).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SkipCour {
    /// Fribb does not split the season: the caller's own resolution applies,
    /// exactly as before.
    NotSplit,
    /// The map is not loaded (still parsing at startup, or no snapshot and a
    /// failed fetch), so nothing tells a split season from an unsplit one.
    /// Read like [`SkipCour::Unresolved`] by the skip pipeline: no
    /// season-level id may stand in, since for a split season (Spy x Family
    /// S1) the series MAL and the title search name the first cour.
    NotReady,
    /// The season is split but no cour holds the episode (no episode number,
    /// an early cour Fribb does not list, two cours with one offset). There
    /// is no answer, and the season-level ids (series MAL, title search, the
    /// lenient first-row pick) must not stand in: they name the first cour.
    Unresolved,
    /// The cour holding the episode and the episode's number LOCAL to it
    /// (Slime S2E13 is MAL 41487 episode 1).
    Cour { mal_id: Option<u64>, anilist_id: Option<u64>, local: u32 },
}

/// [`skip_cour`]'s pure half (tests).
pub(crate) fn skip_cour_in(entries: &[AnimeIdRow], season: Option<u32>, episode: Option<u32>) -> SkipCour {
    let Some(s) = season else { return SkipCour::NotSplit };
    if split_season_offsets(entries, s).is_none() {
        return SkipCour::NotSplit;
    }
    match episode.filter(|e| *e > 0).and_then(|e| split_cour_row(entries, Some(s), e)) {
        Some((r, local)) => SkipCour::Cour { mal_id: r.mal_id, anilist_id: r.anilist_id, local },
        None => SkipCour::Unresolved,
    }
}

/// The skip cour of `episode` (the addon's number within `season`) for an
/// IMDb-keyed show. NotReady while the map is empty (not loaded: an empty
/// map would read every show as unsplit), NotSplit when the loaded map has no
/// row for the show.
pub fn skip_cour(imdb_id: &str, season: Option<u32>, episode: Option<u32>) -> SkipCour {
    let Ok(g) = map_slot().lock() else { return SkipCour::NotReady };
    if g.is_empty() {
        return SkipCour::NotReady;
    }
    g.get(imdb_id).map_or(SkipCour::NotSplit, |rows| skip_cour_in(rows, season, episode))
}

/// True when Fribb splits `season` of this show into several cours, so the
/// season alone names no MAL / AniList entry. False while the map is not
/// loaded: a caller that must not guess then checks [`entry_count`] itself
/// (the skip pipeline does, through `SkipCour::NotReady`).
pub fn is_split_season(imdb_id: &str, season: Option<u32>) -> bool {
    matches!(skip_cour(imdb_id, season, None), SkipCour::Unresolved | SkipCour::Cour { .. })
}

fn lookup_row_with(imdb_id: &str, season: Option<u32>, strict: bool) -> Option<AnimeIdRow> {
    let g = map_slot().lock().ok()?;
    pick_row(g.get(imdb_id)?, season, strict)
}

/// The row choice behind every lookup, kept pure so it can be tested.
fn pick_row(entries: &[AnimeIdRow], season: Option<u32>, strict: bool) -> Option<AnimeIdRow> {
    if entries.is_empty() { return None; }
    // Unambiguous single-row show: no season disambiguation needed, except
    // in strict mode for a later season (see lookup_mal_for_season).
    let later_season = matches!(season, Some(s) if s > 1);
    if entries.len() == 1 && !(strict && later_season) {
        return entries.first().cloned();
    }
    match season {
        Some(s) if s > 1 => {
            // Match on the Fribb per-row SEASON among main-run (TV / ONA) rows —
            // NOT a positional (season-1) index. The full dataset interleaves
            // OVA / SPECIAL / MOVIE rows, so positional indexing lands on the
            // wrong cour (an OVA between S2 and S3 shifts S3's index onto S2,
            // silently writing S3 progress to the S2 AniList entry). Require a
            // UNIQUE main match; on 0 matches (season untagged) or >1 (a
            // cour-split season) return None so the caller's own resolver
            // (SEQUEL walk / addon-embedded id / title search) disambiguates
            // instead of us guessing a wrong cour.
            let mut it = entries.iter().filter(|r| {
                r.is_main && (r.season_tvdb == Some(s) || r.season_tmdb == Some(s))
            });
            let pick = it.next()?;
            if it.next().is_some() { return None; }
            Some(pick.clone())
        }
        // Season 1 / unknown: first main-run row (skips a leading OVA / movie),
        // falling back to the first row when nothing is tagged main.
        _ => entries.iter().find(|r| r.is_main).or_else(|| entries.first()).cloned(),
    }
}

/// Where a cour's LOCAL episode sits in TMDB's numbering, for a skip source
/// keyed by TMDB season + episode (PublicMetaDB) when the playing id carries
/// no season of its own (`kitsu:42416:1`). Only a main-run (TV / ONA) entry
/// with a mapped TMDB season answers: an OVA, special or movie hangs off its
/// parent show's TMDB id, and asking that show's S1E{n} put the TV episode 1
/// opening 476-566 s into the Mob Psycho 100 OVA. `Err` says why not.
///
/// Reads the `MAL_TMDB` index, which holds every Fribb row with a mal_id
/// (imdb-less TV cours included). A mal id still missing from a loaded map
/// stays skipped, which keeps the OVA protection.
pub fn tmdb_episode_for_mal(mal_id: u64, episode: u32) -> Result<(u32, u32), &'static str> {
    let g = mal_tmdb_slot().lock().map_err(|_| "id map unavailable")?;
    if g.is_empty() {
        return Err("id map not loaded");
    }
    let row = g.get(&mal_id).copied();
    drop(g);
    tmdb_episode_for_row(row.as_ref(), episode)
}

fn tmdb_episode_for_row(row: Option<&MalTmdb>, episode: u32) -> Result<(u32, u32), &'static str> {
    let row = row.ok_or("not in the id map")?;
    if !row.is_main {
        return Err("not a TV / ONA entry");
    }
    let season = row.season_tmdb.filter(|s| *s > 0).ok_or("no TMDB season mapped")?;
    Ok((season, episode.saturating_add(row.offset_tmdb.unwrap_or(0))))
}

/// Tauri command — surface `lookup_mal` to the frontend so the
/// AniSkipMenu's submission path can resolve cour-specific MAL ids
/// for tt-style video ids (where the cour-specific anime id isn't
/// embedded in `target.id`). Returns None when the map hasn't been
/// warmed or the imdb id isn't in Fribb's dataset.
///
/// `episode` (optional, the season's own episode number) asks for the cour of
/// a SPLIT season (Slime Season 2 Part 1 / Part 2) and answers ONLY for one:
/// any other season returns None with an episode (never the lenient pick,
/// which hands a lone S1 row to every season). Without it a split season has
/// no single answer and returns None.
#[tauri::command]
pub fn resolve_cour_mal_id(imdb_id: String, season: Option<u32>, episode: Option<u32>) -> Option<u64> {
    let id = match episode.filter(|e| *e > 0) {
        Some(e) => map_slot()
            .lock()
            .ok()
            .and_then(|g| g.get(&imdb_id).and_then(|rows| split_cour_row(rows, season, e)))
            .and_then(|(r, _)| r.mal_id),
        None => lookup_mal(&imdb_id, season),
    };
    crate::devlog!(
        info, "anime-id-map",
        "resolve_cour_mal_id imdb={imdb_id} season={season:?} episode={episode:?} → {id:?}",
    );
    id
}

/// One cour of a split season for the anime extras: where its episode 1 sits
/// in the season (Fribb's offset) and its MAL id (None for a Fribb row with
/// only an AniList id, common for a recent cour). Its place in the list IS its
/// part number when the first part's offset is 0.
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SplitMalPart {
    pub offset: u32,
    pub mal_id: Option<u64>,
}

/// [`resolve_split_season_mal_parts`]'s pure half (tests): every cour of a
/// season [`split_season_parts`] calls split, MAL-less ones kept in place so
/// the parts after them keep their numbers.
fn split_season_mal_parts_in(rows: &[AnimeIdRow], s: u32) -> Option<Vec<SplitMalPart>> {
    split_season_parts(rows, s).map(|parts| {
        parts.iter().map(|r| SplitMalPart { offset: r.season_offset(), mal_id: r.mal_id }).collect()
    })
}

/// Tauri command: the cours of a season Fribb splits into several entries, in
/// episode order, so the anime extras label each MAL entry by its real part
/// (not by how many MAL ids were found). None for a season that is not split
/// (or whose cours share an offset), or while the map is not loaded. Reads the
/// Fribb map only: no network, exact ids.
#[tauri::command]
pub fn resolve_split_season_mal_parts(imdb_id: String, season: u32) -> Option<Vec<SplitMalPart>> {
    let parts = map_slot()
        .lock()
        .ok()
        .and_then(|g| g.get(&imdb_id).and_then(|rows| split_season_mal_parts_in(rows, season)));
    crate::devlog!(
        info, "anime-id-map",
        "resolve_split_season_mal_parts imdb={imdb_id} season={season} → {} part(s)",
        parts.as_ref().map_or(0, Vec::len),
    );
    parts
}

/// Tauri command — surface the cour-specific AniList id directly.
/// Mirrors `resolve_cour_mal_id` but returns the AniList slot of the
/// Fribb row instead of MAL. Used as a step-2b fallback in the
/// AniSkipMenu resolver: when Fribb has a row for the imdb+season
/// pair but its `mal_id` slot is None (recent anime where Fribb
/// hasn't filled in MAL yet), the AniList slot is often populated,
/// and the frontend can chain through yuna.moe's `anilist → mal`
/// mapping to land on the right MAL id anyway.
#[tauri::command]
pub fn resolve_cour_anilist_id(imdb_id: String, season: Option<u32>) -> Option<u64> {
    let id = lookup(&imdb_id, season);
    crate::devlog!(
        info, "anime-id-map",
        "resolve_cour_anilist_id imdb={imdb_id} season={season:?} → {id:?}",
    );
    id
}

/// Every Fribb row for an IMDb id (empty when absent or the map is not
/// loaded). A clone: the caller never holds the map lock.
pub fn rows_for_imdb(imdb_id: &str) -> Vec<AnimeIdRow> {
    map_slot()
        .lock()
        .ok()
        .and_then(|g| g.get(imdb_id).cloned())
        .unwrap_or_default()
}

/// What the AniList import needs to turn an AniList id back into a Stremio
/// id: the series IMDb id and its season (TVDB, else TMDB), the Kitsu / MAL
/// ids, and whether the entry is a movie.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ReverseIds {
    pub imdb:     Option<String>,
    pub season:   Option<u32>,
    pub kitsu:    Option<u64>,
    pub mal:      Option<u64>,
    pub is_movie: bool,
}

/// One Fribb row as the reverse lookup reads it.
#[derive(Deserialize)]
struct ReverseRow {
    #[serde(default)]
    anilist_id: Option<u64>,
    #[serde(default)]
    mal_id: Option<u64>,
    #[serde(default)]
    kitsu_id: Option<u64>,
    #[serde(default, deserialize_with = "de_imdb_id")]
    imdb_id: Option<String>,
    #[serde(default)]
    season: Option<FribbSeason>,
    #[serde(rename = "type", default)]
    kind: Option<String>,
}

impl ReverseRow {
    fn into_ids(self) -> ReverseIds {
        ReverseIds {
            imdb: self.imdb_id.filter(|s| !s.is_empty()),
            season: self.season.as_ref().and_then(|s| s.tvdb.or(s.tmdb)),
            kitsu: self.kitsu_id,
            mal: self.mal_id,
            is_movie: self.kind.as_deref().is_some_and(|k| k.eq_ignore_ascii_case("MOVIE")),
        }
    }
}

/// Streams the Fribb array, keeping only rows whose anilist_id is wanted, so
/// the whole file is never held as rows.
struct WantedRows<'a>(&'a std::collections::HashSet<u64>);

impl<'de, 'a> serde::de::DeserializeSeed<'de> for WantedRows<'a> {
    type Value = HashMap<u64, ReverseIds>;
    fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_seq(self)
    }
}

impl<'de, 'a> serde::de::Visitor<'de> for WantedRows<'a> {
    type Value = HashMap<u64, ReverseIds>;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("an array of Fribb rows")
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut out = HashMap::new();
        while let Some(row) = seq.next_element::<ReverseRow>()? {
            keep_reverse_row(&mut out, self.0, row);
        }
        Ok(out)
    }
}

/// The first row for a wanted anilist id wins.
fn keep_reverse_row(out: &mut HashMap<u64, ReverseIds>, wanted: &std::collections::HashSet<u64>, row: ReverseRow) {
    if let Some(aid) = row.anilist_id.filter(|a| wanted.contains(a)) {
        out.entry(aid).or_insert_with(|| row.into_ids());
    }
}

/// Parse a Fribb snapshot for the wanted anilist ids. A row whose shape drifted
/// fails the streaming pass, so the fallback reads rows one at a time and skips
/// only the bad ones (the same tolerance as `parse_entries`).
fn reverse_from_text(text: &str, wanted: &std::collections::HashSet<u64>) -> HashMap<u64, ReverseIds> {
    use serde::de::DeserializeSeed;
    let mut de = serde_json::Deserializer::from_str(text);
    if let Ok(map) = WantedRows(wanted).deserialize(&mut de) {
        return map;
    }
    let mut out = HashMap::new();
    if let Ok(rows) = serde_json::from_str::<Vec<serde_json::Value>>(text) {
        for v in rows {
            if let Ok(row) = serde_json::from_value::<ReverseRow>(v) {
                keep_reverse_row(&mut out, wanted, row);
            }
        }
    }
    out
}

/// AniList id to Stremio-usable ids, for the AniList import ONLY. Reads the
/// on-disk snapshot (`anime-id-map-v2.json`) on the blocking pool, keeps only
/// the requested rows and drops the parse: none of it is resident. A missing
/// or unreadable snapshot gives an empty map.
pub async fn reverse_lookup<R: Runtime>(app: &AppHandle<R>, anilist_ids: Vec<u64>) -> HashMap<u64, ReverseIds> {
    if anilist_ids.is_empty() {
        return HashMap::new();
    }
    let Some(path) = cache_path(app) else { return HashMap::new() };
    let wanted: std::collections::HashSet<u64> = anilist_ids.into_iter().collect();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let text = std::fs::read_to_string(&path).ok()?;
        Some(reverse_from_text(&text, &wanted))
    })
    .await;
    match joined {
        Ok(Some(map)) => map,
        Ok(None) => {
            crate::devlog!(info, "anime-id-map", "reverse lookup: no snapshot on disk");
            HashMap::new()
        }
        Err(_) => HashMap::new(),
    }
}

/// Number of imdb→anime-ids entries in the in-memory index: 0 until the map is
/// loaded (the AniList list command reads that as "not ready", never as a
/// miss).
pub fn entry_count() -> usize {
    map_slot().lock().map(|g| g.len()).unwrap_or(0)
}

/// Tests only: install a Fribb snapshot (the `anime-id-map-v2.json` the app
/// writes) without an AppHandle, so a test can drive the resolvers that read
/// the map. Returns the number of indexed imdb ids.
#[cfg(test)]
pub(crate) fn install_snapshot_for_test(text: &str) -> usize {
    if let Some(entries) = parse_entries(text) {
        install(entries);
    }
    entry_count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tmdb_episode_only_for_a_mapped_main_run_entry() {
        let tv = MalTmdb { season_tmdb: Some(1), offset_tmdb: Some(28), is_main: true };
        assert_eq!(tmdb_episode_for_row(Some(&tv), 9), Ok((1, 37)), "Frieren cour 2 ep 9 is TMDB S1E37");
        let plain = MalTmdb { season_tmdb: Some(2), is_main: true, ..Default::default() };
        assert_eq!(tmdb_episode_for_row(Some(&plain), 4), Ok((2, 4)));
        // Mob Psycho 100 OVA: TMDB season 0 under the TV show's id.
        let ova = MalTmdb { season_tmdb: Some(0), offset_tmdb: Some(7), is_main: false };
        assert!(tmdb_episode_for_row(Some(&ova), 1).is_err());
        let unmapped = MalTmdb { is_main: true, ..Default::default() };
        assert!(tmdb_episode_for_row(Some(&unmapped), 1).is_err(), "Doraemon: TV, no TMDB season");
        assert!(tmdb_episode_for_row(None, 1).is_err());
        let rows = parse_entries(r#"[{"type":"OVA","mal_id":39651,"imdb_id":["tt5897304"],"season":{"tvdb":0,"tmdb":0},"episode_offset":{"tvdb":7,"tmdb":7}},
            {"type":"TV","mal_id":59978,"imdb_id":["tt22248376"],"season":{"tvdb":2,"tmdb":1},"episode_offset":{"tmdb":28}}]"#).unwrap();
        let idx = build_index(&rows);
        let f = idx.get("tt22248376").unwrap()[0].clone();
        assert_eq!((f.season_tmdb, f.is_main), (Some(1), true));
        assert!(!idx.get("tt5897304").unwrap()[0].is_main);
        let mal = build_mal_index(&rows);
        assert_eq!(mal.get(&59978), Some(&MalTmdb { season_tmdb: Some(1), offset_tmdb: Some(28), is_main: true }));
        assert_eq!(tmdb_episode_for_row(mal.get(&59978), 9), Ok((1, 37)));
        assert!(tmdb_episode_for_row(mal.get(&39651), 1).is_err());
    }

    #[test]
    fn parse_file_reads_from_disk_with_the_row_fallback() {
        let dir = std::env::temp_dir().join(format!("aura-idmap-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let good = dir.join("good.json");
        std::fs::write(&good, r#"[{"type":"TV","anilist_id":1,"mal_id":1,"imdb_id":"tt0213338"}]"#).unwrap();
        let rows = parse_file(&good).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].imdb_id.as_deref(), Some("tt0213338"));
        // One drifted row: the fast path fails, the row fallback keeps the rest.
        let drift = dir.join("drift.json");
        std::fs::write(&drift, r#"[{"anilist_id":"x"},{"type":"TV","anilist_id":2,"imdb_id":["tt1"]}]"#).unwrap();
        let rows = parse_file(&drift).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].anilist_id, Some(2));
        assert!(parse_file(&dir.join("missing.json")).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_atomic_replaces_the_file_and_leaves_no_temp() {
        let dir = std::env::temp_dir().join(format!("aura-idmap-atomic-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("map.json");
        std::fs::write(&path, "old").unwrap();
        // A reader holding the old file open does not block the replace.
        let reader = std::fs::File::open(&path).unwrap();
        write_atomic(&path, "new").unwrap();
        drop(reader);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
        assert!(!dir.join("map.json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mal_index_keeps_rows_without_an_imdb_id() {
        // A TV cour Fribb lists with a TMDB season but no imdb_id: absent from
        // the imdb index, present in the MAL one, so the kitsu: / mal:
        // PublicMetaDB fallback can still map it.
        let rows = parse_entries(r#"[{"type":"TV","mal_id":337,"season":{"tmdb":1},"themoviedb_id":{"tv":115967}},
            {"type":"OVA","mal_id":39651,"imdb_id":["tt5897304"],"season":{"tvdb":0,"tmdb":0},"episode_offset":{"tmdb":7}}]"#).unwrap();
        assert!(build_index(&rows).values().flatten().all(|r| r.mal_id != Some(337)));
        let mal = build_mal_index(&rows);
        assert_eq!(tmdb_episode_for_row(mal.get(&337), 5), Ok((1, 5)));
        assert!(tmdb_episode_for_row(mal.get(&39651), 1).is_err(), "the OVA stays skipped");
        assert!(tmdb_episode_for_row(mal.get(&1), 1).is_err(), "absent from a loaded map");
    }

    #[test]
    fn reverse_rows_keep_only_wanted_ids() {
        let text = r#"[{"type":"TV","anilist_id":1,"mal_id":1,"kitsu_id":1,"imdb_id":"tt0213338","season":{"tvdb":1,"tmdb":1}},
            {"type":"MOVIE","anilist_id":5,"mal_id":5,"imdb_id":["tt0275277"]},
            {"type":"TV","anilist_id":7,"mal_id":7,"season":{"tmdb":2}},
            {"type":"TV","anilist_id":1,"mal_id":99,"imdb_id":"tt999"}]"#;
        let wanted: std::collections::HashSet<u64> = [1, 5, 7, 8].into_iter().collect();
        let m = reverse_from_text(text, &wanted);
        assert_eq!(m.len(), 3);
        assert_eq!(m[&1], ReverseIds { imdb: Some("tt0213338".into()), season: Some(1), kitsu: Some(1), mal: Some(1), is_movie: false });
        assert!(m[&5].is_movie);
        assert_eq!(m[&5].imdb.as_deref(), Some("tt0275277"));
        assert_eq!((m[&7].imdb.clone(), m[&7].season), (None, Some(2)), "TMDB season when TVDB is absent");
        // A drifted row (kitsu_id as an object) only skips itself.
        let drifted = r#"[{"anilist_id":1,"kitsu_id":{"x":1}},{"anilist_id":5,"mal_id":5,"type":"MOVIE"}]"#;
        let m = reverse_from_text(drifted, &wanted);
        assert_eq!(m.len(), 1);
        assert!(m[&5].is_movie);
    }

    fn row(mal: u64, season: Option<u32>, main: bool) -> AnimeIdRow {
        AnimeIdRow { anilist_id: Some(mal + 100_000), mal_id: Some(mal), season_tvdb: season, season_tmdb: None, is_main: main, ..Default::default() }
    }

    /// The real Fribb rows for That Time I Got Reincarnated as a Slime
    /// (tt9054364, fetched 2026-12-04, trimmed to the fields Aura reads).
    /// Season 2 is two AniList / MAL entries under one TVDB season.
    const SLIME: &str = r#"[
        {"type":"TV","anilist_id":101280,"mal_id":37430,"imdb_id":["tt9054364"],"season":{"tvdb":1,"tmdb":1}},
        {"type":"OVA","anilist_id":106509,"mal_id":38793,"imdb_id":["tt9054364"],"season":{"tvdb":0,"tmdb":0},"episode_offset":{"tvdb":1,"tmdb":1}},
        {"type":"TV","anilist_id":108511,"mal_id":39551,"imdb_id":["tt9054364"],"season":{"tvdb":2,"tmdb":2}},
        {"type":"TV","anilist_id":116742,"mal_id":41487,"imdb_id":["tt9054364"],"season":{"tvdb":2,"tmdb":2},"episode_offset":{"tvdb":12,"tmdb":12}},
        {"type":"TV","anilist_id":156822,"mal_id":53580,"imdb_id":["tt9054364"],"season":{"tvdb":3,"tmdb":3}},
        {"type":"ONA","anilist_id":161802,"mal_id":54565,"imdb_id":["tt9054364"],"season":{"tvdb":0,"tmdb":0},"episode_offset":{"tvdb":9,"tmdb":9}},
        {"type":"TV","anilist_id":182205,"mal_id":59970,"imdb_id":["tt9054364"],"season":{"tvdb":4,"tmdb":4}}
    ]"#;

    fn slime_rows() -> Vec<AnimeIdRow> {
        build_index(&parse_entries(SLIME).unwrap()).remove("tt9054364").unwrap()
    }

    #[test]
    fn slime_season_two_is_a_split_season_without_an_episode() {
        // The bug: two main rows share TVDB season 2, so the season alone has
        // no single answer (lenient and strict alike).
        let rows = slime_rows();
        assert_eq!(pick_row(&rows, Some(2), false).and_then(|r| r.anilist_id), None);
        assert_eq!(pick_row(&rows, Some(2), true).and_then(|r| r.mal_id), None);
        assert_eq!(pick_row(&rows, Some(3), false).and_then(|r| r.anilist_id), Some(156822));
    }

    #[test]
    fn slime_season_two_picks_the_cour_by_episode() {
        let rows = slime_rows();
        let pick = |s: u32, e: u32| pick_row_for_episode(&rows, Some(s), e).map(|(r, local)| (r.anilist_id.unwrap(), r.mal_id.unwrap(), local));
        assert_eq!(pick(2, 1), Some((108511, 39551, 1)));
        assert_eq!(pick(2, 12), Some((108511, 39551, 12)));
        assert_eq!(pick(2, 13), Some((116742, 41487, 1)), "Part 2 starts at S2E13");
        assert_eq!(pick(2, 24), Some((116742, 41487, 12)));
        // Unsplit seasons keep their row and the episode unchanged.
        assert_eq!(pick(1, 5), Some((101280, 37430, 5)));
        assert_eq!(pick(3, 20), Some((156822, 53580, 20)));
        // Specials never resolve to a main-run cour; a missing season is nothing.
        assert_eq!(pick(0, 1), None);
        assert_eq!(pick(5, 1), None);
    }

    #[test]
    fn slime_season_two_lists_its_parts_in_episode_order() {
        let rows = slime_rows();
        let parts = |s: u32| {
            split_season_parts(&rows, s)
                .map(|p| p.iter().map(|r| (r.season_offset(), r.anilist_id.unwrap(), r.mal_id.unwrap())).collect::<Vec<_>>())
        };
        assert_eq!(parts(2), Some(vec![(0, 108511, 39551), (12, 116742, 41487)]));
        // Unsplit seasons and Specials have no parts.
        assert_eq!(parts(1), None);
        assert_eq!(parts(3), None);
        assert_eq!(parts(0), None);
        // Two cours with one offset: ambiguous, no parts (season_cour refuses it too).
        let mut a = row(1, Some(2), true);
        let mut b = row(2, Some(2), true);
        let mut c = row(3, Some(2), true);
        a.offset_tvdb = Some(0);
        b.offset_tvdb = Some(12);
        c.offset_tvdb = Some(12);
        assert!(split_season_parts(&[a.clone(), b.clone(), c], 2).is_none());
        // Listed out of order: sorted by offset.
        let got: Vec<u64> = split_season_parts(&[b, a], 2).unwrap().iter().map(|r| r.mal_id.unwrap()).collect();
        assert_eq!(got, vec![1, 2]);
    }

    #[test]
    fn split_mal_parts_keep_a_mal_less_cour_in_place() {
        let mk = |p: SplitMalPart| (p.offset, p.mal_id);
        let slime: Vec<_> = split_season_mal_parts_in(&slime_rows(), 2).unwrap().into_iter().map(mk).collect();
        assert_eq!(slime, vec![(0, Some(39551)), (12, Some(41487))]);
        // Part 1 has only an AniList id: it keeps its slot, so Part 2 and
        // Part 3 are still the second and third entries (never renumbered).
        let mut p1 = row(1, Some(2), true);
        let mut p2 = row(2, Some(2), true);
        let mut p3 = row(3, Some(2), true);
        p1.mal_id = None;
        p1.offset_tvdb = Some(0);
        p2.offset_tvdb = Some(12);
        p3.offset_tvdb = Some(24);
        let got: Vec<_> = split_season_mal_parts_in(&[p3, p1, p2], 2).unwrap().into_iter().map(mk).collect();
        assert_eq!(got, vec![(0, None), (12, Some(2)), (24, Some(3))]);
        assert_eq!(split_season_mal_parts_in(&slime_rows(), 3), None, "unsplit");
        // The wire shape the frontend reads.
        assert_eq!(
            serde_json::to_value(SplitMalPart { offset: 12, mal_id: None }).unwrap(),
            serde_json::json!({ "offset": 12, "malId": null }),
        );
    }

    #[test]
    fn season_cour_refuses_ambiguity_and_unlisted_early_cours() {
        let mut p1 = row(1, Some(2), true);
        let mut p2 = row(2, Some(2), true);
        p2.offset_tvdb = Some(12);
        // Only the later cour is listed: an early episode has no entry.
        assert!(matches!(season_cour(std::slice::from_ref(&p2), 2, 3), Some(None)));
        assert_eq!(season_cour(std::slice::from_ref(&p2), 2, 13).map(|o| o.map(|(r, l)| (r.mal_id, l))), Some(Some((Some(2), 1))));
        // Two cours with the same offset: ambiguous.
        p1.offset_tvdb = Some(12);
        assert!(matches!(season_cour(&[p1.clone(), p2.clone()], 2, 15), Some(None)));
        // No row tagged with the season: the caller's own rules apply.
        assert!(season_cour(&[p1, p2], 3, 1).is_none());
        // An untagged absolute row (One Piece) still answers every season leniently.
        let one = [row(21, None, true)];
        assert_eq!(pick_row_for_episode(&one, Some(5), 100).map(|(r, l)| (r.mal_id, l)), Some((Some(21), 100)));
        // The TMDB offset counts when a row has no TVDB tag.
        let mut t = row(9, None, true);
        t.season_tmdb = Some(1);
        t.offset_tmdb = Some(28);
        let first = AnimeIdRow { season_tmdb: Some(1), ..row(8, None, true) };
        assert_eq!(season_cour(&[first, t], 1, 29).map(|o| o.map(|(r, l)| (r.mal_id, l))), Some(Some((Some(9), 1))));
    }

    #[test]
    fn only_a_season_split_by_offset_reads_the_cour() {
        // Season 1 with two main rows and no offsets (tt0374407 shape): not a
        // split, so the lookup keeps the first main row as before.
        let equal = [row(93, Some(1), true), row(94, Some(1), true)];
        assert_eq!(split_season_offsets(&equal, 1), None);
        assert_eq!(pick_row_for_episode(&equal, Some(1), 1).map(|(r, l)| (r.mal_id, l)), Some((Some(93), 1)));
        // A lone row carrying an offset (tt0158415 shape) still answers episode 1.
        let mut lone = row(7, Some(1), true);
        lone.offset_tvdb = Some(1);
        let lone = [lone];
        assert_eq!(split_season_offsets(&lone, 1), None);
        assert_eq!(pick_row_for_episode(&lone, Some(1), 1).map(|(r, l)| (r.mal_id, l)), Some((Some(7), 1)));
        // Slime S2 is split; S1 and S3 are not.
        let rows = slime_rows();
        assert_eq!(split_season_offsets(&rows, 2), Some(vec![0, 12]));
        assert_eq!(split_season_offsets(&rows, 1), None);
        assert_eq!(split_season_offsets(&rows, 0), None);
    }

    #[test]
    fn the_split_only_cour_lookup_never_falls_back_to_the_lenient_pick() {
        // One S1 row: the lenient lookup hands it to any season, the per-cour
        // resolver must not (an unmapped S2 is not S1's MAL entry).
        let one = [row(500, Some(1), true)];
        assert!(pick_row_for_episode(&one, Some(2), 3).is_some(), "the scrobbler's lenient pick");
        assert_eq!(split_cour_row(&one, Some(2), 3).map(|(r, _)| r.mal_id), None);
        assert_eq!(split_cour_row(&one, Some(1), 3).map(|(r, _)| r.mal_id), None);
        let rows = slime_rows();
        assert_eq!(split_cour_row(&rows, Some(2), 5).map(|(r, l)| (r.mal_id, l)), Some((Some(39551), 5)));
        assert_eq!(split_cour_row(&rows, Some(2), 13).map(|(r, l)| (r.mal_id, l)), Some((Some(41487), 1)));
        assert_eq!(split_cour_row(&rows, Some(3), 1).map(|(r, _)| r.mal_id), None);
    }

    #[test]
    fn slime_skip_cour_follows_the_episode_across_the_part_boundary() {
        let rows = slime_rows();
        let cour = |s: Option<u32>, e: Option<u32>| skip_cour_in(&rows, s, e);
        let part = |mal: u64, anilist: u64, local: u32| SkipCour::Cour { mal_id: Some(mal), anilist_id: Some(anilist), local };
        // S2 Part 1, then Part 2 from S2E13 (local episode 1), to S2E24.
        assert_eq!(cour(Some(2), Some(1)), part(39551, 108511, 1));
        assert_eq!(cour(Some(2), Some(12)), part(39551, 108511, 12));
        assert_eq!(cour(Some(2), Some(13)), part(41487, 116742, 1), "S2E13 is Part 2 episode 1");
        assert_eq!(cour(Some(2), Some(24)), part(41487, 116742, 12));
        // Split, but no episode: no answer, and never Part 1 by default.
        assert_eq!(cour(Some(2), None), SkipCour::Unresolved);
        assert_eq!(cour(Some(2), Some(0)), SkipCour::Unresolved);
        // Unsplit seasons, specials and unknown seasons keep the old path.
        assert_eq!(cour(Some(1), Some(5)), SkipCour::NotSplit);
        assert_eq!(cour(Some(3), Some(20)), SkipCour::NotSplit);
        assert_eq!(cour(Some(0), Some(1)), SkipCour::NotSplit);
        assert_eq!(cour(None, Some(13)), SkipCour::NotSplit);
        assert_eq!(cour(Some(5), Some(1)), SkipCour::NotSplit);
        // Row order does not matter (another season's row in between), and a
        // season with one tagged row is not a split.
        let mut p2 = row(2, Some(1), true);
        p2.offset_tvdb = Some(12);
        let mixed = [row(1, Some(2), true), p2.clone(), row(3, Some(1), true)];
        assert_eq!(skip_cour_in(&mixed, Some(1), Some(3)), SkipCour::Cour { mal_id: Some(3), anilist_id: Some(100_003), local: 3 });
        assert_eq!(skip_cour_in(&mixed, Some(1), Some(14)), SkipCour::Cour { mal_id: Some(2), anilist_id: Some(100_002), local: 2 });
        assert_eq!(skip_cour_in(&mixed, Some(2), Some(14)), SkipCour::NotSplit);
        assert_eq!(skip_cour_in(&[p2.clone(), row(9, Some(2), true)], Some(1), Some(3)), SkipCour::NotSplit, "one row: not a split");
        let mut p1 = row(4, Some(1), true);
        p1.offset_tvdb = Some(12);
        // Two cours at one offset: ambiguous, so no answer (never a guess).
        assert_eq!(skip_cour_in(&[p1, p2], Some(1), Some(15)), SkipCour::Unresolved);
    }

    #[test]
    fn a_split_season_one_never_takes_the_first_row() {
        // Spy x Family shape: Part 2 is TVDB season 1 from episode 13. The
        // strict season pick hands season 1 its first main row, which is
        // Part 1: the skip pipeline asks skip_cour first.
        let mut p2 = row(50602, Some(1), true);
        p2.offset_tvdb = Some(12);
        let rows = [row(50265, Some(1), true), p2];
        assert_eq!(pick_row(&rows, Some(1), true).and_then(|r| r.mal_id), Some(50265));
        assert!(matches!(skip_cour_in(&rows, Some(1), Some(15)), SkipCour::Cour { mal_id: Some(50602), local: 3, .. }));
        assert!(matches!(skip_cour_in(&rows, Some(1), Some(12)), SkipCour::Cour { mal_id: Some(50265), local: 12, .. }));
        assert_eq!(skip_cour_in(&rows, Some(1), None), SkipCour::Unresolved);
    }

    #[tokio::test]
    async fn a_map_waiter_wakes_when_the_warm_up_ends() {
        // A waiter parked on an unloaded map returns as soon as the warm-up
        // finishes (a failed fetch, no snapshot), not at its bound. Touches
        // only the warm-up flag, never the shared map other tests install.
        let t0 = std::time::Instant::now();
        let waiter = tokio::spawn(wait_until_loaded(Duration::from_secs(60)));
        tokio::task::yield_now().await;
        drop(WarmDone);
        waiter.await.expect("waiter");
        assert!(t0.elapsed() < Duration::from_secs(10), "woke at the bound, not at the warm-up's end");
    }

    #[test]
    fn lenient_single_row_answers_every_season() {
        let one = [row(21, None, true)];
        assert_eq!(pick_row(&one, Some(3), false).and_then(|r| r.mal_id), Some(21));
    }

    #[test]
    fn strict_single_row_needs_the_season_tag_for_later_seasons() {
        // One Piece / Naruto Shippuden shape: one untagged absolute entry.
        let untagged = [row(21, None, true)];
        assert_eq!(pick_row(&untagged, Some(3), true).and_then(|r| r.mal_id), None);
        // A lone row tagged for another season is another cour.
        let other = [row(500, Some(1), true)];
        assert_eq!(pick_row(&other, Some(2), true).and_then(|r| r.mal_id), None);
        // Tagged for the requested season: accepted.
        let tagged = [row(600, Some(2), true)];
        assert_eq!(pick_row(&tagged, Some(2), true).and_then(|r| r.mal_id), Some(600));
        // Season 1 / unknown behave as before.
        assert_eq!(pick_row(&untagged, Some(1), true).and_then(|r| r.mal_id), Some(21));
        assert_eq!(pick_row(&untagged, None, true).and_then(|r| r.mal_id), Some(21));
    }

    #[test]
    fn multi_row_season_match_is_unchanged_by_strict() {
        let rows = [row(1, Some(1), true), row(2, None, false), row(3, Some(2), true)];
        for strict in [false, true] {
            assert_eq!(pick_row(&rows, Some(2), strict).and_then(|r| r.mal_id), Some(3));
            assert_eq!(pick_row(&rows, Some(1), strict).and_then(|r| r.mal_id), Some(1));
            assert_eq!(pick_row(&rows, Some(4), strict).and_then(|r| r.mal_id), None);
        }
    }
}
