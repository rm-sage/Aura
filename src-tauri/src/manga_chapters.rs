// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! Which manga chapters (or light-novel volumes) an anime adapts.
//!
//! Four answers, from two sources, each at the grain its source actually has:
//!
//! 1. SERIES: how far the anime has got, and where to pick the source up.
//!    MangaUpdates' public API (no key) records it per series as two strings,
//!    `anime.start` / `anime.end`, e.g. "Vol 113, Chap 1150 (As of EP 1180)",
//!    one " / "-separated segment per season or part ("(S2P1)"). The strings
//!    are parsed strictly (`parse_mu_anime`): anything the parser does not
//!    fully understand yields nothing, never the raw text and never a guess.
//!    Accepted beyond a plain segment: a trailing skip list ("Skips Chap
//!    62.5, 78", "Partly skips ...") and an abridgement note ("Anime
//!    abridged", "S2&3 abridged", a flag); any other trailing note voids the
//!    answer. A part that has started and not ended (Slime's airing season 4)
//!    keeps the last COMPLETED reach (`last_reach`) and the open start
//!    (`open_from`); the legacy `reach` stays None then.
//!    WHICH series: MAL (Tenrai) names the source. A manga-sourced anime gets
//!    the manga; a novel-sourced one (light / web novel) the NOVEL record and
//!    never a manga adaptation's chapters (Apothecary has two manga with
//!    different numbering); a manga-sourced anime also gets the novel when it
//!    matches cleanly (an author shared with the manga: Slime). Titles must
//!    match exactly once a trailing "(...)" disambiguator is dropped, and
//!    several matches are settled only by MAL's credited author ("Kaku,
//!    Yuuji" = "KAKU Yuuji") or, failing that, the first year; never "the
//!    earliest" (Jigokuraku: the 2005 MORISU Hiroshi manga is not Hell's
//!    Paradise). A finished manga's latest chapter is MAL's count, because
//!    MangaUpdates' can be wildly low.
//! 1b. SEASON: the same span per season, for the season picked in the
//!    episode list. MangaUpdates' "S2P1" follows the anime's OFFICIAL cours
//!    and Aura's seasons are the addon's, so the join (`join_aura_seasons`)
//!    goes through the Fribb map's MAL cours and trusts a season only when
//!    all three numberings agree; one mismatch stops it for every later
//!    season. See that function for the rules.
//! 2. ARC: a chapter range per story arc, read from the RENDERED infobox of
//!    the arc's Fandom page ("Manga Chapters: 1058-1125, 68 chapters"). The
//!    wikitext often says `chapter = auto`, so only the rendered HTML has the
//!    numbers. Arcs reach their page through `arc_art::resolve_arc_pages`,
//!    i.e. BY PAGE, never by episode number.
//! 3. EPISODE: on wikis whose episode infobox lists the chapters it adapts
//!    (Bleach `chapters`, Jujutsu Kaisen `adapted from`, see the curated table
//!    in `arc_art.rs`).
//!
//! THE NUMBERING LANDMINE (CLAUDE.md, Story arcs). Wikis number episodes the
//! OFFICIAL way (One Piece counts the Toriko crossover special as 590), while
//! Aura's episodes come from the user's metadata addon (Cinemeta files it as
//! S0E39, so Aura's 590 is the wiki's 591). A per-episode join by number would
//! be off by one for half of One Piece and look right. So the wiki's "Episode
//! N" is only a page NAME here: episodes are joined on AIR DATE
//! (`join_by_air_date`), with title similarity as the tie-break for two
//! episodes on one day, and anything still ambiguous is dropped. One Piece's
//! episode pages carry no Japanese air date at all (only the 2012 remaster's),
//! so One Piece gets arc ranges and no per-episode chapters, which is the
//! honest answer.
//!
//! Everything is lazy (the frontend asks only for an anime series' detail
//! page, and for episodes only while the episode list is shown), batched (50
//! episode pages per request), and cached on disk, bounded
//! (`manga-chapters-v1.json`; the series answer, manga and novel together,
//! is keyed `mus2:` since its shape changed in 2026-12, and the per-season
//! join is computed per request, never stored).
//!
//! Devlog label: `[manga]`.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::Semaphore;

use crate::arc_align::{dice_bigram, normalize_title};
use crate::arc_art::{self, EpisodeFields, EpisodePages, NovelFields, Wiki};

const MU_API: &str = "https://api.mangaupdates.com/v1";
const TIMEOUT: Duration = Duration::from_secs(12);

/// A series match: a week. MangaUpdates moves `anime.end` forward as the
/// anime airs, so a longer TTL would keep an old "continue from".
const MU_TTL: Duration = Duration::from_secs(7 * 24 * 3600);
/// Wiki pages (arc infoboxes, episode pages): a month. A finished arc's
/// chapters do not change.
const WIKI_TTL: Duration = Duration::from_secs(30 * 24 * 3600);
/// Every miss, and anything that may still be being written (a recent episode
/// page): a day. A miss is ambiguous between "not there" and "not there yet".
const MISS_TTL: Duration = Duration::from_secs(24 * 3600);
/// A series answer given WITHOUT MAL's verdict on the source although the
/// caller named a MAL id (Tenrai unreachable or erroring): the title-only
/// fallback may name a manga for a novel-sourced anime, so it is held only
/// briefly and asked again once MAL can answer.
const NO_MAL_TTL: Duration = Duration::from_secs(3600);
/// An episode page for something that aired within this window is cached like
/// a miss: new pages are often created before their chapter field is filled.
const FRESH_EPISODE_DAYS: i64 = 60;

/// Bounds. Episode pages dominate (Bleach is ~410), so the cap is sized for a
/// handful of long shows, and the oldest entries go first.
const CACHE_CAP: usize = 5000;
/// Never ask for more episode pages than this for one show.
const MAX_EPISODE_PAGES: u32 = 1500;
/// MediaWiki's per-request title limit for a non-bot client.
const TITLES_PER_REQUEST: usize = 50;
/// Wiki fetches in flight at once (arc infoboxes, episode page batches), to be
/// gentle with Fandom. `WIKI_GATE` holds it across commands too: a show's
/// episode pages and its arc ranges can be asked for at the same time.
const WIKI_FETCH_CONCURRENCY: usize = 4;
static WIKI_GATE: Semaphore = Semaphore::const_new(WIKI_FETCH_CONCURRENCY);
const MAX_ARC_PAGES: usize = 120;

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn client() -> &'static reqwest::Client {
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .https_only(true)
            .timeout(TIMEOUT)
            .pool_max_idle_per_host(1)
            .user_agent(concat!("Aura/", env!("CARGO_PKG_VERSION"), " (+https://github.com/rm-sage/Aura) manga-chapters"))
            .build()
            .expect("manga_chapters HTTP client init failed")
    })
}

async fn get_text(url: &str) -> Result<String, String> {
    let resp = client().get(url).send().await.map_err(|e| crate::stremio::reqwest_err_for_log(&e))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    resp.text().await.map_err(|e| crate::stremio::reqwest_err_for_log(&e))
}

/// `get_text` for a wiki page, waiting for one of its few slots.
async fn get_wiki_text(url: &str) -> Result<String, String> {
    let _slot = WIKI_GATE.acquire().await;
    get_text(url).await
}

// ---------------------------------------------------------------------------
// Disk cache: one file, typed values stored as JSON, per-entry TTL.
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
struct CacheEntry {
    fetched_at: u64,
    ttl_secs: u64,
    value: serde_json::Value,
}

type CacheMap = HashMap<String, CacheEntry>;

static CACHE: OnceLock<Mutex<CacheMap>> = OnceLock::new();
static CACHE_LOADED: AtomicBool = AtomicBool::new(false);
static CACHE_DIRTY: AtomicBool = AtomicBool::new(false);

fn cache() -> &'static Mutex<CacheMap> {
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn cache_path<R: Runtime>(app: &AppHandle<R>) -> Option<std::path::PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join("manga-chapters-v1.json"))
}

async fn ensure_cache_loaded<R: Runtime>(app: &AppHandle<R>) {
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

/// Write once per command, and only when something new was inserted.
async fn persist_if_dirty<R: Runtime>(app: &AppHandle<R>) {
    if !CACHE_DIRTY.swap(false, Ordering::AcqRel) {
        return;
    }
    let Some(path) = cache_path(app) else { return };
    let snapshot = {
        let Ok(mut lock) = cache().lock() else { return };
        let now = now_secs();
        lock.retain(|_, e| now.saturating_sub(e.fetched_at) < e.ttl_secs);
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

/// `Some(value)` for a fresh entry (whose value may itself be a cached miss).
fn cache_get<T: serde::de::DeserializeOwned>(key: &str) -> Option<T> {
    let lock = cache().lock().ok()?;
    let e = lock.get(key)?;
    if now_secs().saturating_sub(e.fetched_at) >= e.ttl_secs {
        return None;
    }
    serde_json::from_value(e.value.clone()).ok()
}

fn cache_put<T: Serialize>(key: String, value: &T, ttl: Duration) {
    let Ok(value) = serde_json::to_value(value) else { return };
    if let Ok(mut lock) = cache().lock() {
        lock.insert(key, CacheEntry { fetched_at: now_secs(), ttl_secs: ttl.as_secs(), value });
        CACHE_DIRTY.store(true, Ordering::Release);
    }
}

// ---------------------------------------------------------------------------
// Public shapes (Rust -> React). No serde renames: see CLAUDE.md's quirk.
// ---------------------------------------------------------------------------

/// Which kind of source a [`MangaSeries`] describes. A manga counts in
/// chapters; a (light) novel in volumes, optionally "chapter M of volume N".
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    #[default]
    Manga,
    Novel,
}

/// One position in the source, as MangaUpdates wrote it. For a manga `chap`
/// is the chapter (always present) and `vol` the volume it is in, when
/// given. For a novel `vol` is the volume (always present, may be 7.5) and
/// `chap` a chapter WITHIN that volume ("Vol 15, Chap 5": partway in).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct SourcePoint {
    pub vol: Option<f64>,
    pub chap: Option<u32>,
    /// The anime stops partway into this point ("Chap 181 Page 14", or a
    /// novel end given as "Vol 15, Chap 5").
    pub partial: bool,
}

/// One MangaUpdates part of a season ("S2P1"). `part` is None for an
/// untagged season ("S3"). MangaUpdates lists a season's first start and
/// last end, so a middle part often has only one of the two.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SourcePart {
    pub part: Option<u32>,
    pub start: Option<SourcePoint>,
    pub end: Option<SourcePoint>,
    pub abridged: bool,
    /// A trailing note, verbatim and capped: "Skips Chap 62.5, 68-68.5, 78".
    pub note: Option<String>,
}

/// One season in MANGAUPDATES' numbering (the anime's official seasons),
/// all its parts folded together.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SourceSeason {
    pub season: u32,
    pub parts: Vec<SourcePart>,
    pub start: Option<SourcePoint>,
    pub end: Option<SourcePoint>,
    /// Started and not ended: the latest part has a start and no end.
    pub open: bool,
    pub abridged: bool,
    pub notes: Vec<String>,
}

/// A season in AURA's numbering (the user's metadata addon), with the
/// source span it adapts. Present only for seasons the safe join
/// ([`join_aura_seasons`]) could tie to a MangaUpdates season.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AuraSeasonSource {
    /// Aura's season number (the episode list's season).
    pub season: u32,
    /// The MangaUpdates season it was joined to (equal by construction today).
    pub source_season: u32,
    pub start: Option<SourcePoint>,
    pub end: Option<SourcePoint>,
    /// The season is still being adapted: no end recorded yet, or
    /// MangaUpdates records fewer parts than the season has
    /// (`parts_recorded < parts_total`), so `end` is only how far it has
    /// RECORDED, not where the season ends.
    pub open: bool,
    pub parts_recorded: u32,
    pub parts_total: u32,
    pub abridged: bool,
    pub notes: Vec<String>,
}

/// A MangaUpdates series, reduced to what the detail page can say truthfully.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MangaSeries {
    pub series_id: u64,
    pub title: String,
    pub url: Option<String>,
    /// MANGA ONLY. The first chapter the anime adapts, when that is known.
    pub adapts_from: Option<u32>,
    /// MANGA ONLY. The furthest chapter the anime has adapted. `None` when
    /// MangaUpdates records a segment that has started but not ended (Bleach:
    /// TYBW part 4 starts at 661 with no end yet; Slime: season 4 from 119),
    /// because the last recorded end would then understate the anime. The
    /// last recorded end is still in `last_reach`, and the open start in
    /// `open_from`.
    pub reach: Option<u32>,
    /// MANGA ONLY. The anime stops partway into `reach` ("Chap 181 Page 14").
    pub reach_partial: bool,
    /// Manga: the latest chapter (MAL's count for a finished manga, else
    /// MangaUpdates'). Novel: MAL's volume count for a finished series.
    /// Only when it is past `last_reach`. (MangaUpdates' figure can be wrong:
    /// Bleach's reads 250 for a 686-chapter manga, Jigokuraku's 3.)
    pub latest: Option<u32>,
    /// `latest` is MAL's count (a finished manga's chapters, a finished
    /// novel's volumes), not MangaUpdates' figure. A pair cached before this
    /// field reads false.
    #[serde(default)]
    pub latest_from_mal: bool,
    pub completed: bool,
    #[serde(default)]
    pub kind: SourceKind,
    /// The first position adapted.
    #[serde(default)]
    pub first: Option<SourcePoint>,
    /// The furthest END MangaUpdates records, even when a later segment is
    /// open (then it is the last COMPLETED reach).
    #[serde(default)]
    pub last_reach: Option<SourcePoint>,
    /// The start of a segment that has begun and not ended (an airing
    /// season), when it lies past `last_reach`.
    #[serde(default)]
    pub open_from: Option<SourcePoint>,
    /// That open segment's MangaUpdates season, when tagged ("S4P1" -> 4).
    #[serde(default)]
    pub open_season: Option<u32>,
    /// Some part of the anime abridges the source (a MangaUpdates note).
    #[serde(default)]
    pub abridged: bool,
    /// MAL's `source` for the anime ("Light novel", "Web novel"), on a novel.
    #[serde(default)]
    pub source_label: Option<String>,
    /// MangaUpdates' seasons, in ITS numbering. Empty unless every segment is
    /// season-tagged and the tags are consistent.
    #[serde(default)]
    pub seasons: Vec<SourceSeason>,
    /// Aura's seasons joined to `seasons` (see [`join_aura_seasons`]).
    /// Computed per request from the episode list, never cached.
    #[serde(default)]
    pub aura_seasons: Vec<AuraSeasonSource>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChapterRange {
    pub start: u32,
    pub end: u32,
}

#[derive(Deserialize)]
pub struct EpisodeRef {
    pub id: String,
    #[serde(default)]
    pub released: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub season: Option<i64>,
}

/// One of Aura's seasons as the episode list has it.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct SeasonCount {
    pub season: i64,
    pub episodes: u32,
    /// The season's first episode aired within the last ~200 days (or has
    /// no date yet while other seasons do; a list with no dates at all sends
    /// false). Only read for the newest season.
    #[serde(default)]
    pub recent: bool,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum MangaAction {
    /// The detail page's "continue in the manga / novel" lines.
    Series {
        /// The anime's own titles (name first), used only when MAL gives no
        /// adaptation title.
        #[serde(default)]
        titles: Vec<String>,
        #[serde(default)]
        year: Option<u32>,
        /// MyAnimeList id of the first cour, when Aura resolved one. Its
        /// `source` and "Adaptation" relation make the match far safer.
        #[serde(default)]
        mal_id: Option<u32>,
        /// The series' IMDb id ("tt..."), for the per-season join.
        #[serde(default)]
        imdb_id: Option<String>,
        /// Aura's seasons and their episode counts, for the per-season join.
        #[serde(default)]
        seasons: Vec<SeasonCount>,
    },
    /// Chapter ranges for a set of TMDB arc names.
    Arcs {
        #[serde(default)]
        tmdb_id: Option<i64>,
        #[serde(default)]
        imdb_id: Option<String>,
        arc_names: Vec<String>,
    },
    /// Per-episode chapters, joined onto Aura's own episode ids.
    Episodes {
        #[serde(default)]
        tmdb_id: Option<i64>,
        #[serde(default)]
        imdb_id: Option<String>,
        videos: Vec<EpisodeRef>,
    },
}

#[derive(Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum MangaReply {
    /// `series` is the MANGA (None for an anime adapted from a novel: a
    /// manga adaptation's chapters are not what the anime adapts); `novel`
    /// the novel, for a novel-sourced anime, or alongside the manga when a
    /// manga-sourced anime also has a cleanly matched novel (Slime).
    Series { series: Option<MangaSeries>, novel: Option<MangaSeries> },
    /// Keyed by the arc name exactly as it was sent.
    Arcs { ranges: HashMap<String, ChapterRange> },
    /// `supported` is false when the show's wiki has no per-episode field.
    /// An empty chapter list is the wiki saying the episode adapts nothing
    /// (an anime original). `novel_supported` / `novel` are the same for a
    /// wiki whose episode pages give the LIGHT NOVEL volume and chapters
    /// instead (an empty list: an anime original).
    Episodes {
        supported: bool,
        chapters: HashMap<String, Vec<u32>>,
        novel_supported: bool,
        novel: HashMap<String, Vec<NovelVolume>>,
    },
}

#[tauri::command]
pub async fn manga_chapters<R: Runtime>(app: AppHandle<R>, action: MangaAction) -> Result<MangaReply, String> {
    ensure_cache_loaded(&app).await;
    let out = match action {
        MangaAction::Series { titles, year, mal_id, imdb_id, seasons } => {
            match series(&titles, year, mal_id).await {
                Ok(mut pair) => {
                    attach_aura_seasons(&mut pair, imdb_id.as_deref(), &seasons).await;
                    Ok(MangaReply::Series { series: pair.manga, novel: pair.novel })
                }
                Err(e) => Err(e),
            }
        }
        MangaAction::Arcs { tmdb_id, imdb_id, arc_names } => {
            arcs(&app, tmdb_id, imdb_id.as_deref(), &arc_names).await.map(|ranges| MangaReply::Arcs { ranges })
        }
        MangaAction::Episodes { tmdb_id, imdb_id, videos } => episodes(&app, tmdb_id, imdb_id.as_deref(), &videos)
            .await
            .map(|e| MangaReply::Episodes {
                supported: e.supported,
                chapters: e.chapters,
                novel_supported: e.novel_supported,
                novel: e.novel,
            }),
    };
    persist_if_dirty(&app).await;
    out
}

// ---------------------------------------------------------------------------
// 1. Series, from MangaUpdates
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct MuSearch {
    #[serde(default)]
    results: Vec<MuHit>,
}

#[derive(Deserialize)]
struct MuHit {
    record: MuRecord,
    #[serde(default)]
    hit_title: Option<String>,
}

#[derive(Deserialize)]
struct MuRecord {
    series_id: u64,
    #[serde(default)]
    title: String,
    #[serde(rename(deserialize = "type"), default)]
    kind: Option<String>,
    #[serde(default)]
    year: Option<String>,
}

#[derive(Deserialize)]
struct MuSeries {
    series_id: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    anime: Option<MuAnime>,
    #[serde(default)]
    latest_chapter: Option<u32>,
    #[serde(default)]
    completed: Option<bool>,
    #[serde(default)]
    authors: Vec<MuAuthor>,
}

#[derive(Deserialize)]
struct MuAuthor {
    #[serde(default)]
    name: String,
    #[serde(rename(deserialize = "type"), default)]
    kind: Option<String>,
}

#[derive(Deserialize)]
struct MuAnime {
    #[serde(default)]
    start: Option<String>,
    #[serde(default)]
    end: Option<String>,
}

/// What a segment's parenthesised tag says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SegTag {
    /// "(S2P1)", "(S3)", "(S1P2 + OVA)".
    Season { season: u32, part: Option<u32> },
    /// "(Movie)", "(OVA)": not a season of the series.
    NonSeason,
    /// No tag, or one that is not a season ("(As of EP 1180)", "(TYBW P1)").
    Other,
}

/// One "Vol 113, Chap 1150 (S3) Skips ..." in `anime.start` / `anime.end`.
#[derive(Clone, Debug, PartialEq)]
struct MuSegment {
    vol: Option<f64>,
    /// The chapter, or a range "Chap 1150-1151" (`lo..=hi`).
    lo: Option<u32>,
    hi: Option<u32>,
    /// "Chap 181 Page 14": only part of the chapter.
    partial: bool,
    tag: SegTag,
    abridged: bool,
    /// Seasons an abridgement note names ("S2&3 abridged" -> [2, 3]); empty
    /// means the segment's own season.
    abridged_seasons: Vec<u32>,
    note: Option<String>,
}

/// What `anime.start` + `anime.end` say, together.
#[derive(Clone, Debug, PartialEq)]
struct Adaptation {
    first: Option<SourcePoint>,
    last_reach: Option<SourcePoint>,
    open_from: Option<SourcePoint>,
    open_season: Option<u32>,
    abridged: bool,
    seasons: Vec<SourceSeason>,
}

impl Adaptation {
    /// The manga-only legacy fields: (adapts_from, reach, reach_partial).
    fn chapter_fields(&self) -> (Option<u32>, Option<u32>, bool) {
        let from = self.first.and_then(|p| p.chap);
        match (self.open_from, self.last_reach) {
            (Some(_), _) | (None, None) => (from, None, false),
            (None, Some(r)) => (from, r.chap, r.partial),
        }
    }
}

const NOTE_CAP: usize = 120;

/// Split a segment into the text before its first parenthesised group, the
/// contents of every top-level group, and the text after the first group.
/// `None` on unbalanced parentheses.
fn split_segment(s: &str) -> Option<(String, Vec<String>, String)> {
    let mut head = String::new();
    let mut tail = String::new();
    let mut groups: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut depth = 0i32;
    let mut seen_group = false;
    for c in s.chars() {
        match c {
            '(' | '[' => {
                if depth > 0 {
                    cur.push(c);
                }
                depth += 1;
            }
            ')' | ']' => {
                depth -= 1;
                if depth < 0 {
                    return None;
                }
                if depth == 0 {
                    groups.push(std::mem::take(&mut cur));
                    seen_group = true;
                } else {
                    cur.push(c);
                }
            }
            _ if depth > 0 => cur.push(c),
            _ if seen_group => tail.push(c),
            _ => head.push(c),
        }
    }
    (depth == 0).then_some((head, groups, tail))
}

/// "S2P1", "s3", "S1P2 + OVA", "Season 2 Part 1" -> (2, Some(1)).
fn parse_season_tag(g: &str) -> Option<(u32, Option<u32>)> {
    let mut t: String = g.to_ascii_lowercase().chars().filter(|c| !c.is_whitespace()).collect();
    if let Some((main, extra)) = t.split_once('+') {
        if !matches!(extra, "ova" | "ovas" | "oad" | "special" | "specials" | "movie" | "movies") {
            return None;
        }
        t = main.to_string();
    }
    let rest = t.strip_prefix("season").or_else(|| t.strip_prefix('s'))?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() || digits.len() > 3 {
        return None;
    }
    let season: u32 = digits.parse().ok().filter(|n| *n > 0)?;
    let rest = &rest[digits.len()..];
    if rest.is_empty() {
        return Some((season, None));
    }
    let rest = rest.strip_prefix("part").or_else(|| rest.strip_prefix('p'))?;
    if rest.is_empty() || rest.len() > 2 || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let part: u32 = rest.parse().ok().filter(|n| *n > 0)?;
    Some((season, Some(part)))
}

fn is_non_season_tag(g: &str) -> bool {
    let t = g.trim().to_ascii_lowercase();
    t.contains("movie") || t.contains("film") || matches!(t.as_str(), "ova" | "ovas" | "oad" | "special" | "specials")
}

/// Seasons named in an abridgement note: "S2&3 abridged" -> [2, 3],
/// "S2-4" -> [2, 3, 4]. Empty when the note names none.
fn note_seasons(note: &str) -> Vec<u32> {
    let t: Vec<char> = note.to_ascii_lowercase().chars().filter(|c| !c.is_whitespace()).collect();
    let mut out = Vec::new();
    let mut i = 0;
    let num = |t: &[char], i: &mut usize| -> Option<u32> {
        let s0 = *i;
        while *i < t.len() && t[*i].is_ascii_digit() {
            *i += 1;
        }
        if *i == s0 || *i - s0 > 2 { None } else { t[s0..*i].iter().collect::<String>().parse().ok() }
    };
    while i < t.len() {
        let boundary = i == 0 || !t[i - 1].is_ascii_alphanumeric();
        if t[i] == 's' && boundary && t.get(i + 1).is_some_and(|c| c.is_ascii_digit()) {
            i += 1;
            let Some(first) = num(&t, &mut i) else { continue };
            out.push(first);
            let mut last = first;
            while i < t.len() && matches!(t[i], '&' | ',' | '/' | '-') {
                let range = t[i] == '-';
                i += 1;
                if t.get(i) == Some(&'s') {
                    i += 1;
                }
                let Some(n) = num(&t, &mut i) else { break };
                if range && n > last && n - last <= 10 {
                    out.extend(last + 1..=n);
                } else {
                    out.push(n);
                }
                last = n;
            }
        } else {
            i += 1;
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

/// A MangaUpdates chapter number. Unlike [`parse_chapter_number`], 0 is a
/// chapter here (Solo Leveling's prologue is "Chap 0").
fn parse_mu_chapter(s: &str) -> Option<u32> {
    let s = s.trim();
    if s.is_empty() || s.len() > 6 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

/// "7" or "7.5" (one decimal digit at most). A range or anything else is None.
fn parse_volume(s: &str) -> Option<f64> {
    let s = s.trim();
    let (int, frac) = match s.split_once('.') {
        Some((a, b)) => (a, Some(b)),
        None => (s, None),
    };
    if int.is_empty() || int.len() > 4 || !int.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut v: f64 = int.parse().ok()?;
    if let Some(f) = frac {
        if f.len() != 1 || !f.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        v += f64::from(f.as_bytes()[0] - b'0') / 10.0;
    }
    (v > 0.0).then_some(v)
}

/// Parse one segment strictly. Accepts "Vol 1, Chap 1", "Chap 1150",
/// "Chapter 1150-1151", "Ch. 12", "Vol 21, Chap 181 Page 14", "Vol 7.5",
/// each with optional parenthesised tags, and a trailing note only when it
/// is a skip list ("Skips Chap 62.5", "Partly skips Chap 79, Skips 80-81",
/// "Skips most of Chap 2-3") or an abridgement ("Anime abridged", "S2&3
/// abridged"). Any other trailing note ("Based on material from ...") and
/// any decimal chapter or second chapter or volume mention is `None`.
/// Whether a chapter (manga) or a volume (novel) is required is the
/// caller's business.
fn parse_mu_segment(raw: &str) -> Option<MuSegment> {
    let (head, groups, tail) = split_segment(raw.trim())?;

    let tail = tail.trim();
    let (mut abridged, mut abridged_seasons, mut note) = (false, Vec::new(), None);
    if !tail.is_empty() {
        let low = tail.to_ascii_lowercase();
        if low.starts_with("skips") || low.starts_with("partly skips") {
            note = Some(tail.chars().take(NOTE_CAP).collect::<String>());
        } else if low.contains("abridged") {
            abridged = true;
            abridged_seasons = note_seasons(&low);
            note = Some(tail.chars().take(NOTE_CAP).collect::<String>());
        } else {
            return None;
        }
    }

    let mut tag = SegTag::Other;
    let mut season_tags = 0;
    let mut non_season = false;
    for g in &groups {
        if let Some((season, part)) = parse_season_tag(g) {
            season_tags += 1;
            tag = SegTag::Season { season, part };
        } else if is_non_season_tag(g) {
            non_season = true;
        }
    }
    if season_tags > 1 {
        tag = SegTag::Other;
    } else if season_tags == 0 && non_season {
        tag = SegTag::NonSeason;
    }

    let text = head.to_ascii_lowercase().replace(',', " ");
    let words: Vec<&str> = text.split_whitespace().collect();
    let mut chap: Option<(u32, u32)> = None;
    let mut vol: Option<f64> = None;
    let mut partial = false;
    let mut i = 0;
    while i < words.len() {
        let w = words[i];
        if matches!(w, "vol" | "vol." | "volume" | "v.") || w.strip_prefix("vol.").is_some_and(|r| !r.is_empty()) {
            let (tok, next) = match w.strip_prefix("vol.").filter(|r| !r.is_empty()) {
                Some(r) => (r, i + 1),
                None => (*words.get(i + 1)?, i + 2),
            };
            if vol.is_some() {
                return None;
            }
            vol = Some(parse_volume(tok)?);
            i = next;
            continue;
        }
        let is_chap = matches!(w, "chap" | "chap." | "chapter" | "ch" | "ch." | "c.");
        // "ch.1150", "c.1150" written without a space.
        let glued = ["chap.", "ch.", "c."]
            .iter()
            .find_map(|p| w.strip_prefix(p).filter(|r| r.starts_with(|c: char| c.is_ascii_digit())));
        let (num_token, next) = if is_chap {
            (*words.get(i + 1)?, i + 2)
        } else if let Some(rest) = glued {
            (rest, i + 1)
        } else {
            i += 1;
            continue;
        };
        if chap.is_some() {
            return None; // two chapter mentions in one segment
        }
        let (lo, hi) = parse_mu_range(num_token)?;
        let mut j = next;
        // "1150 - 1151" spelled with spaces.
        if matches!(words.get(j), Some(&"-") | Some(&"~")) {
            let (hi2, _) = parse_mu_range(words.get(j + 1)?)?;
            if hi2 < lo {
                return None;
            }
            chap = Some((lo, hi2));
            j += 2;
        } else {
            chap = Some((lo, hi));
        }
        if matches!(words.get(j), Some(&"page") | Some(&"pages") | Some(&"pg") | Some(&"p.") | Some(&"p")) {
            partial = true;
            j += 2;
        }
        i = j;
    }
    if chap.is_none() && vol.is_none() {
        return None;
    }
    Some(MuSegment {
        vol,
        lo: chap.map(|c| c.0),
        hi: chap.map(|c| c.1),
        partial,
        tag,
        abridged,
        abridged_seasons,
        note,
    })
}

/// "1150" or "1150-1151" (0 allowed). A decimal, a sign, or anything else is `None`.
fn parse_mu_range(tok: &str) -> Option<(u32, u32)> {
    let tok = tok.trim();
    let (a, b) = match tok.split_once(['-', '~']) {
        Some((a, b)) => (a, Some(b)),
        None => (tok, None),
    };
    let lo = parse_mu_chapter(a)?;
    let hi = match b {
        Some(b) => parse_mu_chapter(b)?,
        None => lo,
    };
    (lo <= hi).then_some((lo, hi))
}

/// "1150" or "1150-1151". A decimal, a sign, or anything else is `None`.
fn parse_number_or_range(tok: &str) -> Option<(u32, u32)> {
    let tok = tok.trim();
    let (a, b) = match tok.split_once(['-', '~']) {
        Some((a, b)) => (a, Some(b)),
        None => (tok, None),
    };
    let lo = parse_chapter_number(a)?;
    let hi = match b {
        Some(b) => parse_chapter_number(b)?,
        None => lo,
    };
    (lo <= hi).then_some((lo, hi))
}

fn parse_chapter_number(s: &str) -> Option<u32> {
    let s = s.trim();
    if s.is_empty() || s.len() > 6 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok().filter(|n: &u32| *n > 0)
}

impl MuSegment {
    fn start_point(&self, kind: SourceKind) -> SourcePoint {
        match kind {
            SourceKind::Manga => SourcePoint { vol: self.vol, chap: self.lo, partial: false },
            SourceKind::Novel => SourcePoint { vol: self.vol, chap: self.lo, partial: false },
        }
    }
    fn end_point(&self, kind: SourceKind) -> SourcePoint {
        match kind {
            SourceKind::Manga => SourcePoint { vol: self.vol, chap: self.hi, partial: self.partial },
            SourceKind::Novel => SourcePoint { vol: self.vol, chap: self.hi, partial: self.hi.is_some() },
        }
    }
    /// Ordering key of this segment as a START.
    fn start_key(&self, kind: SourceKind) -> f64 {
        match kind {
            SourceKind::Manga => f64::from(self.lo.unwrap_or(0)),
            SourceKind::Novel => self.vol.unwrap_or(0.0) + f64::from(self.lo.unwrap_or(0)) / 1000.0,
        }
    }
    /// Ordering key of this segment as an END. A partial manga chapter sits
    /// just below the whole one; a novel volume with no chapter is the
    /// whole volume.
    fn end_key(&self, kind: SourceKind) -> f64 {
        match kind {
            SourceKind::Manga => f64::from(self.hi.unwrap_or(0)) - if self.partial { 0.5 } else { 0.0 },
            SourceKind::Novel => {
                self.vol.unwrap_or(0.0) + self.hi.map(|c| f64::from(c) / 1000.0).unwrap_or(0.999)
            }
        }
    }
    fn valid_for(&self, kind: SourceKind) -> bool {
        match kind {
            SourceKind::Manga => self.lo.is_some(),
            SourceKind::Novel => self.vol.is_some(),
        }
    }
    fn season_key(&self) -> Option<(u32, u32)> {
        match self.tag {
            SegTag::Season { season, part } => Some((season, part.unwrap_or(0))),
            _ => None,
        }
    }
}

/// Parse `anime.start` and `anime.end` together. Segments are separated by
/// " / " (Bleach and Jujutsu Kaisen list one per season or part). Any
/// segment that does not parse (or lacks the chapter a manga needs, or the
/// volume a novel needs) makes the whole answer `None`.
fn parse_mu_anime(start: &str, end: &str, kind: SourceKind) -> Option<Adaptation> {
    let parse_list = |s: &str| -> Option<Vec<MuSegment>> {
        let s = s.trim();
        if s.is_empty() {
            return Some(Vec::new());
        }
        s.split(" / ")
            .map(|seg| parse_mu_segment(seg).filter(|m| m.valid_for(kind)))
            .collect()
    };
    let starts = parse_list(start)?;
    let ends = parse_list(end)?;
    if starts.is_empty() && ends.is_empty() {
        return None;
    }
    let first_seg = starts
        .iter()
        .min_by(|a, b| a.start_key(kind).total_cmp(&b.start_key(kind)));
    let last_end = ends.iter().max_by(|a, b| a.end_key(kind).total_cmp(&b.end_key(kind)));
    let last_start = starts.iter().max_by(|a, b| a.start_key(kind).total_cmp(&b.start_key(kind)));

    // Open: the latest tagged part has a start and no end, or (untagged) a
    // start lies past the last end. Either way the open start must lie past
    // the last end, or the reach still stands.
    let all_tagged = starts.iter().chain(ends.iter()).all(|s| s.tag != SegTag::Other)
        && starts.iter().chain(ends.iter()).any(|s| s.season_key().is_some());
    let open_seg: Option<&MuSegment> = if all_tagged {
        let latest = starts.iter().chain(ends.iter()).filter_map(MuSegment::season_key).max();
        latest.and_then(|k| {
            let in_ends = ends.iter().any(|e| e.season_key() == Some(k));
            if in_ends { None } else { starts.iter().find(|s| s.season_key() == Some(k)) }
        })
    } else {
        last_start
    };
    let open_seg = open_seg.filter(|s| match last_end {
        Some(e) => s.start_key(kind) > e.end_key(kind),
        None => true,
    });

    let abridged = starts.iter().chain(ends.iter()).any(|s| s.abridged);
    Some(Adaptation {
        first: first_seg.map(|s| s.start_point(kind)),
        last_reach: last_end.map(|e| e.end_point(kind)),
        open_from: open_seg.map(|s| s.start_point(kind)),
        open_season: open_seg.and_then(|s| s.season_key()).map(|k| k.0),
        abridged,
        seasons: build_seasons(&starts, &ends, kind),
    })
}

/// Fold season-tagged segments into seasons, in MangaUpdates' numbering.
/// Empty unless every segment is tagged with a season (movie / OVA segments
/// are left out), the seasons run 1..K with no gap, each season's parts are
/// all untagged (one) or P1..Pn with no gap, and no part is listed twice on
/// one side.
fn build_seasons(starts: &[MuSegment], ends: &[MuSegment], kind: SourceKind) -> Vec<SourceSeason> {
    use std::collections::BTreeMap;
    let mut parts: BTreeMap<(u32, u32), SourcePart> = BTreeMap::new();
    let mut abridged_seasons: HashSet<u32> = HashSet::new();
    for (is_start, list) in [(true, starts), (false, ends)] {
        for seg in list {
            let (season, part) = match seg.tag {
                SegTag::Season { season, part } => (season, part),
                SegTag::NonSeason => continue,
                SegTag::Other => return Vec::new(),
            };
            let entry = parts.entry((season, part.unwrap_or(0))).or_insert(SourcePart {
                part,
                start: None,
                end: None,
                abridged: false,
                note: None,
            });
            if is_start {
                if entry.start.is_some() {
                    return Vec::new();
                }
                entry.start = Some(seg.start_point(kind));
            } else {
                if entry.end.is_some() {
                    return Vec::new();
                }
                entry.end = Some(seg.end_point(kind));
            }
            if seg.abridged {
                if seg.abridged_seasons.is_empty() {
                    entry.abridged = true;
                } else {
                    abridged_seasons.extend(seg.abridged_seasons.iter().copied());
                }
            }
            if let Some(n) = &seg.note {
                entry.note = Some(match entry.note.take() {
                    Some(prev) if prev != *n => format!("{prev}; {n}"),
                    _ => n.clone(),
                });
            }
        }
    }
    if parts.is_empty() {
        return Vec::new();
    }
    let mut by_season: BTreeMap<u32, Vec<SourcePart>> = BTreeMap::new();
    for ((season, _), p) in parts {
        by_season.entry(season).or_default().push(p);
    }
    let mut out = Vec::new();
    for (i, (season, parts)) in by_season.into_iter().enumerate() {
        if season != i as u32 + 1 {
            return Vec::new();
        }
        let untagged = parts.iter().filter(|p| p.part.is_none()).count();
        if untagged > 0 && parts.len() > 1 {
            return Vec::new();
        }
        if untagged == 0 && parts.iter().enumerate().any(|(j, p)| p.part != Some(j as u32 + 1)) {
            return Vec::new();
        }
        let key_s = |p: &SourcePoint| match kind {
            SourceKind::Manga => f64::from(p.chap.unwrap_or(0)),
            SourceKind::Novel => p.vol.unwrap_or(0.0) + f64::from(p.chap.unwrap_or(0)) / 1000.0,
        };
        let key_e = |p: &SourcePoint| match kind {
            SourceKind::Manga => f64::from(p.chap.unwrap_or(0)) - if p.partial { 0.5 } else { 0.0 },
            SourceKind::Novel => p.vol.unwrap_or(0.0) + p.chap.map(|c| f64::from(c) / 1000.0).unwrap_or(0.999),
        };
        let start = parts.iter().filter_map(|p| p.start).min_by(|a, b| key_s(a).total_cmp(&key_s(b)));
        let end = parts.iter().filter_map(|p| p.end).max_by(|a, b| key_e(a).total_cmp(&key_e(b)));
        let last = parts.last().expect("non-empty");
        let open = end.is_none() || (last.start.is_some() && last.end.is_none());
        let abridged = abridged_seasons.contains(&season) || parts.iter().any(|p| p.abridged);
        let notes: Vec<String> = parts.iter().filter_map(|p| p.note.clone()).collect();
        out.push(SourceSeason { season, parts, start, end, open, abridged, notes });
    }
    out
}

// ---------------------------------------------------------------------------
// 1b. Aura's seasons -> MangaUpdates' seasons, the safe join
// ---------------------------------------------------------------------------

/// One main-run (TV / ONA) Fribb cour: its TVDB season and the episode
/// offset it starts at inside that season.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CourRow {
    pub season: u32,
    pub offset: u32,
}

/// MAL's airing status of Fribb's NEWEST season (its last cour's entry),
/// read only to tell a legitimate one-season difference from a split or
/// merged older season (see [`join_aura_seasons`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MalAiring {
    Airing,
    Finished,
    NotYetAired,
}

impl MalAiring {
    /// MAL's `status` text: "Finished Airing", "Currently Airing",
    /// "Not yet aired". Anything else is unknown.
    fn from_mal(status: &str) -> Option<Self> {
        let s = status.trim().to_ascii_lowercase();
        if s.starts_with("finished") {
            Some(Self::Finished)
        } else if s.starts_with("currently") {
            Some(Self::Airing)
        } else if s.starts_with("not yet") {
            Some(Self::NotYetAired)
        } else {
            None
        }
    }
}

/// Tie Aura's seasons to MangaUpdates' seasons, or to nothing.
///
/// THE NUMBERING LANDMINE: Aura's seasons are the metadata addon's
/// (TVDB-style for an IMDb id), MangaUpdates' "S2P1" tags follow the anime's
/// official cours, and the two need not agree (a split cour filed as its
/// own season, two seasons merged, absolute numbering). A wrong season line
/// is worse than none, so a season is joined only when THREE independent
/// numberings line up:
///
/// * MangaUpdates: seasons 1..K, each one part or P1..Pn (already checked by
///   `build_seasons`; empty `mu` joins nothing).
/// * Fribb (the anime-id map, keyed by IMDb id): its main-run cours, grouped
///   by TVDB season, must run 1..F with distinct offsets starting at 0 in
///   each season. This is the MAL entries of the franchise in broadcast
///   order, which is what MangaUpdates' cours count.
/// * Aura: seasons with episodes run 1..M, and |M - F| <= 1 (either side may
///   list one season the other has not caught up with yet). A one-season
///   difference also needs MAL's status of Fribb's newest season
///   (`fribb_last_status`): Finished when Aura lists one more (Aura's extra
///   season is a new one Fribb has not mapped), Not yet aired when Fribb
///   lists one more (an announced season). Unknown refuses both.
///
/// Then, in order n = 1..K, season n joins only if Aura and Fribb both have
/// season n, MangaUpdates' part count for n equals Fribb's cour count for n
/// (fewer is accepted for MangaUpdates' LATEST season only, and only when
/// that season is still open or its parts are tagged Pn, so a later part can
/// still be recorded; it is then `open`. An untagged season is one part by
/// construction and never gains a P2), and when Fribb splits
/// season n, Aura's season n has more episodes than the last cour's offset
/// (so Aura's season really holds every cour). The first season that fails
/// stops the join: a mismatch shifts every later season, so nothing after it
/// is trusted either. Re:Zero is the known conservative miss: MangaUpdates
/// splits season 3 into two parts that MAL lists as one entry, so seasons 3
/// and 4 get no season line (the series line still shows).
pub(crate) fn join_aura_seasons(
    mu: &[SourceSeason],
    cours: &[CourRow],
    aura: &[(u32, u32)],
    last_recent: bool,
    fribb_last_status: Option<MalAiring>,
) -> Vec<AuraSeasonSource> {
    use std::collections::BTreeMap;
    if mu.is_empty() || mu.iter().enumerate().any(|(i, s)| s.season != i as u32 + 1) {
        return Vec::new();
    }
    let mut fribb: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
    for c in cours.iter().filter(|c| c.season >= 1) {
        fribb.entry(c.season).or_default().push(c.offset);
    }
    for (i, (season, offsets)) in fribb.iter_mut().enumerate() {
        if *season != i as u32 + 1 {
            return Vec::new();
        }
        offsets.sort_unstable();
        if offsets[0] != 0 || offsets.windows(2).any(|w| w[0] == w[1]) {
            return Vec::new();
        }
    }
    let mut aura_eps: BTreeMap<u32, u32> = BTreeMap::new();
    for &(season, episodes) in aura {
        if season >= 1 && episodes > 0 {
            *aura_eps.entry(season).or_default() += episodes;
        }
    }
    if aura_eps.keys().enumerate().any(|(i, s)| *s != i as u32 + 1) {
        return Vec::new();
    }
    let (f, m) = (fribb.len() as i64, aura_eps.len() as i64);
    if f == 0 || m == 0 || (f - m).abs() > 1 {
        return Vec::new();
    }
    // A one-season difference is trusted only in its two legitimate shapes:
    // the addon lists a NEW airing season the Fribb map has not caught up
    // with (so Aura's extra season must be the newest one and recent), or
    // Fribb lists an announced season no addon or MangaUpdates has yet (so
    // MangaUpdates cannot record more seasons than Aura has). Anything else
    // is an addon that splits or merges seasons mid-run: no per-season line.
    // The season COUNTS cannot tell those apart (an old season split in two
    // while the real next season airs looks exactly like a new season), so
    // MAL's status of Fribb's newest season decides: Aura's extra season is
    // new only if Fribb's newest one has finished (if it is still airing,
    // Aura's extra season IS that one, numbered one later by a split), and
    // Fribb's extra season is announced only if it has not aired (if it has,
    // the addon merged two seasons). Unknown refuses: a missing line beats a
    // wrong one.
    if m == f + 1 && !(last_recent && fribb_last_status == Some(MalAiring::Finished)) {
        return Vec::new();
    }
    if f == m + 1 && (mu.len() as i64 > m || fribb_last_status != Some(MalAiring::NotYetAired)) {
        return Vec::new();
    }

    let k = mu.len();
    let mut out = Vec::new();
    for (i, s) in mu.iter().enumerate() {
        let n = s.season;
        let (Some(offsets), Some(&episodes)) = (fribb.get(&n), aura_eps.get(&n)) else { break };
        let cours_n = offsets.len() as u32;
        let parts_n = s.parts.len() as u32;
        let is_latest = i + 1 == k;
        let short_ok = is_latest
            && parts_n < cours_n
            && (s.open || s.parts.iter().all(|p| p.part.is_some()));
        if !(parts_n == cours_n || short_ok) {
            break;
        }
        if cours_n > 1 && episodes <= *offsets.last().expect("non-empty") {
            break;
        }
        out.push(AuraSeasonSource {
            season: n,
            source_season: n,
            start: s.start,
            end: s.end,
            open: s.open || short_ok,
            parts_recorded: parts_n,
            parts_total: cours_n,
            abridged: s.abridged,
            notes: s.notes.clone(),
        });
    }
    out
}

/// Fill `aura_seasons` on both answers for this request's episode list.
async fn attach_aura_seasons(pair: &mut SeriesPair, imdb_id: Option<&str>, seasons: &[SeasonCount]) {
    let wants = |s: &Option<MangaSeries>| s.as_ref().is_some_and(|s| !s.seasons.is_empty());
    let Some(imdb) = imdb_id.filter(|i| i.starts_with("tt")) else { return };
    if seasons.is_empty() || !(wants(&pair.manga) || wants(&pair.novel)) {
        return;
    }
    if !crate::anime_id_map::wait_until_loaded(Duration::from_secs(4)).await {
        return;
    }
    let rows = crate::anime_id_map::rows_for_imdb(imdb);
    let main: Vec<(CourRow, Option<u64>)> = rows
        .iter()
        .filter(|r| r.is_main)
        .filter_map(|r| r.season().map(|season| (CourRow { season, offset: r.season_offset() }, r.mal_id)))
        .collect();
    let cours: Vec<CourRow> = main.iter().map(|(c, _)| *c).collect();
    let aura: Vec<(u32, u32)> = seasons
        .iter()
        .filter(|s| s.season >= 1 && s.season <= 500)
        .map(|s| (s.season as u32, s.episodes))
        .collect();
    let last_recent = seasons
        .iter()
        .filter(|s| s.season >= 1 && s.season <= 500)
        .max_by_key(|s| s.season)
        .is_some_and(|s| s.recent);
    // A one-season difference needs MAL's status of Fribb's newest season
    // (its last cour's entry); asked only then, through the cached lookup.
    let f = cours.iter().filter(|c| c.season >= 1).map(|c| c.season).collect::<std::collections::BTreeSet<_>>().len();
    let m = aura.iter().filter(|(s, e)| *s >= 1 && *e > 0).map(|(s, _)| *s).collect::<std::collections::BTreeSet<_>>().len();
    let fribb_last_status = if f.abs_diff(m) == 1 {
        let last_mal = main
            .iter()
            .filter(|(c, _)| c.season >= 1)
            .max_by_key(|(c, _)| (c.season, c.offset))
            .and_then(|(_, mal)| mal.and_then(|id| u32::try_from(id).ok()));
        match last_mal {
            Some(id) => crate::tenrai::anime_full(id)
                .await
                .and_then(|full| full.status.as_deref().and_then(MalAiring::from_mal)),
            None => None,
        }
    } else {
        None
    };
    for s in [&mut pair.manga, &mut pair.novel].into_iter().flatten() {
        s.aura_seasons = join_aura_seasons(&s.seasons, &cours, &aura, last_recent, fribb_last_status);
        crate::devlog!(
            info, "manga",
            "{} {}: {} source seasons, {} joined to Aura's {} seasons ({} Fribb cours, newest {:?})",
            if s.kind == SourceKind::Novel { "novel" } else { "manga" },
            s.series_id, s.seasons.len(), s.aura_seasons.len(), aura.len(), cours.len(), fribb_last_status
        );
    }
}

// ---------------------------------------------------------------------------
// 1c. Finding the series on MangaUpdates
// ---------------------------------------------------------------------------

/// The manga types an anime can adapt with chapter numbering.
fn is_comic_type(kind: Option<&str>) -> bool {
    kind.is_some_and(|k| {
        let k = k.to_ascii_lowercase();
        k == "manga" || k == "manhwa" || k == "manhua"
    })
}

fn type_matches(kind: Option<&str>, want: SourceKind) -> bool {
    match want {
        SourceKind::Manga => is_comic_type(kind),
        SourceKind::Novel => kind.is_some_and(|k| k.eq_ignore_ascii_case("novel")),
    }
}

/// A title with a trailing disambiguator removed: "Jigokuraku (KAKU Yuuji)"
/// and "Kusuriya no Hitorigoto (Novel)" compare as "Jigokuraku" and
/// "Kusuriya no Hitorigoto". The disambiguator is exactly why two series can
/// now share a title, which `choose_series` settles.
fn base_title(t: &str) -> String {
    let t = t.trim();
    if t.ends_with(')') {
        if let Some(open) = t.rfind(" (") {
            if open > 0 {
                return normalize_title(&t[..open]);
            }
        }
    }
    normalize_title(t)
}

/// An author name as a set of folded tokens, so "Kaku, Yuuji" (MAL) and
/// "KAKU Yuuji" (MangaUpdates) are the same person. Long vowels are folded
/// ("Yuuji" / "Yuji", "Shougo" / "Shogo"); nothing else is.
fn author_key(name: &str) -> Vec<String> {
    let mut toks: Vec<String> = name
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.replace("uu", "u").replace("ou", "o").replace("oo", "o"))
        .collect();
    toks.sort();
    toks
}

fn authors_match(a: &[String], b: &[String]) -> bool {
    let bk: Vec<Vec<String>> = b.iter().map(|n| author_key(n)).filter(|k| !k.is_empty()).collect();
    a.iter().map(|n| author_key(n)).filter(|k| !k.is_empty()).any(|k| bk.contains(&k))
}

/// The exact-title candidates among search hits: the wanted type, a title
/// (or the matched alternate title) EXACTLY equal to one of `queries` after
/// dropping a trailing "(...)" and normalizing, not dated after the anime.
/// Returns `(series_id, year)`, deduplicated, in hit order.
fn title_candidates(hits: &[MuHit], queries: &[String], anime_year: Option<u32>, want: SourceKind) -> Vec<(u64, Option<u32>)> {
    let wanted: HashSet<String> = queries.iter().map(|q| base_title(q)).filter(|q| !q.is_empty()).collect();
    let mut out: Vec<(u64, Option<u32>)> = Vec::new();
    for h in hits {
        if !type_matches(h.record.kind.as_deref(), want) {
            continue;
        }
        let title_ok = wanted.contains(&base_title(&h.record.title))
            || h.hit_title.as_deref().is_some_and(|t| wanted.contains(&base_title(t)));
        if !title_ok {
            continue;
        }
        let year = h.record.year.as_deref().and_then(|y| y.trim().parse::<u32>().ok());
        if let (Some(y), Some(a)) = (year, anime_year) {
            if y > a {
                continue;
            }
        }
        if !out.iter().any(|(id, _)| *id == h.record.series_id) {
            out.push((h.record.series_id, year));
        }
    }
    out
}

/// One candidate for `choose_series`.
#[derive(Clone, Debug)]
struct Cand {
    id: u64,
    year: Option<u32>,
    /// MangaUpdates' credited people; `None` when not fetched.
    authors: Option<Vec<String>>,
}

/// Settle the candidates. With known authors (MAL's credits for the source,
/// or for a novel next to a manga, the manga's author), exactly one
/// candidate must share an author, whether there is one candidate or
/// several. Without them, a lone candidate stands (unless `require_author`),
/// and several are settled only by a unique match on the source's first
/// year. Never "the earliest": two exact titles with no other evidence is
/// no answer (Jigokuraku: the 2005 MORISU Hiroshi manga is not Hell's
/// Paradise).
fn choose_series(cands: &[Cand], authors: &[String], year: Option<u32>, require_author: bool) -> Option<u64> {
    let unique_year = |y: Option<u32>| -> Option<u64> {
        let y = y?;
        let mut hits = cands.iter().filter(|c| c.year == Some(y));
        let first = hits.next()?;
        hits.next().is_none().then_some(first.id)
    };
    if !authors.is_empty() {
        let matched: Vec<&Cand> =
            cands.iter().filter(|c| c.authors.as_deref().is_some_and(|a| authors_match(a, authors))).collect();
        return match matched.as_slice() {
            [one] => Some(one.id),
            // Nobody shares an author (a romanization MAL and MangaUpdates
            // spell differently): only the source's exact first year may
            // still settle it, and never for a novel found next to a manga.
            [] if !require_author => unique_year(year),
            _ => None,
        };
    }
    if require_author {
        return None;
    }
    match cands {
        [] => None,
        [only] => Some(only.id),
        _ => unique_year(year),
    }
}

/// More candidates than this means the title is too common to settle.
const MAX_CANDIDATES: usize = 4;

async fn mu_search(query: &str, want: SourceKind) -> Result<Vec<MuHit>, String> {
    let types: &[&str] = match want {
        SourceKind::Manga => &["Manga", "Manhwa", "Manhua"],
        SourceKind::Novel => &["Novel"],
    };
    let body = serde_json::json!({ "search": query, "perpage": 25, "type": types });
    let resp = client()
        .post(format!("{MU_API}/series/search"))
        .json(&body)
        .send()
        .await
        .map_err(|e| crate::stremio::reqwest_err_for_log(&e))?;
    if !resp.status().is_success() {
        return Err(format!("MangaUpdates search HTTP {}", resp.status()));
    }
    let parsed: MuSearch = resp.json().await.map_err(|e| format!("MangaUpdates search parse: {e}"))?;
    Ok(parsed.results)
}

async fn mu_series(id: u64) -> Result<MuSeries, String> {
    let text = get_text(&format!("{MU_API}/series/{id}")).await?;
    serde_json::from_str(&text).map_err(|e| format!("MangaUpdates series parse: {e}"))
}

/// What identifies the source: the titles to search, and (when MAL names
/// the source entry) its credits, first year and length.
#[derive(Default)]
struct SourceHints {
    queries: Vec<String>,
    authors: Vec<String>,
    year: Option<u32>,
    brief: Option<crate::tenrai::MangaBrief>,
    /// A MAL source lookup failed (not a 404): the hints are degraded, so the
    /// answer built on them is cached briefly and asked again.
    brief_failed: bool,
}

/// Look one source up: search the queries in order until one yields exact
/// title candidates, settle them, and fetch the winner. `Ok(None)` is an
/// answer (no match); `Err` a failure to ask.
async fn find_source(
    hints: &SourceHints,
    anime_year: Option<u32>,
    want: SourceKind,
    require_author: bool,
) -> Result<Option<MuSeries>, String> {
    for q in &hints.queries {
        let hits = mu_search(q, want).await?;
        let found = title_candidates(&hits, &hints.queries, anime_year, want);
        if found.is_empty() {
            continue;
        }
        if found.len() > MAX_CANDIDATES {
            crate::devlog!(info, "manga", "{} exact {:?} titles for {:?}: too many to settle", found.len(), want, hints.queries);
            return Ok(None);
        }
        let mut cands: Vec<Cand> = found.iter().map(|&(id, year)| Cand { id, year, authors: None }).collect();
        let mut fetched: HashMap<u64, MuSeries> = HashMap::new();
        if !hints.authors.is_empty() {
            for c in cands.iter_mut() {
                let s = mu_series(c.id).await?;
                c.authors = Some(s.authors.iter().map(|a| a.name.clone()).collect());
                fetched.insert(c.id, s);
            }
        }
        let Some(id) = choose_series(&cands, &hints.authors, hints.year, require_author) else {
            crate::devlog!(info, "manga", "{} {:?} candidates for {:?} did not settle", cands.len(), want, hints.queries);
            return Ok(None);
        };
        return match fetched.remove(&id) {
            Some(s) => Ok(Some(s)),
            None => mu_series(id).await.map(Some),
        };
    }
    Ok(None)
}

/// MAL's verdict on the source.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SourceClass {
    /// "Manga", "Web manga", "4-koma manga".
    Manga,
    /// "Light novel", "Novel", "Web novel" (not "Visual novel", a game).
    Novel,
    /// An original, a game, ...: nothing printed to count.
    Other,
    /// No MAL answer: the manga lookup runs on titles alone, as before.
    Unknown,
}

fn source_class(src: Option<&str>) -> SourceClass {
    let Some(s) = src.map(str::to_ascii_lowercase) else { return SourceClass::Unknown };
    if s.contains("manga") {
        SourceClass::Manga
    } else if s.contains("novel") && !s.contains("visual") {
        SourceClass::Novel
    } else {
        SourceClass::Other
    }
}

fn is_novel_media(m: &str) -> bool {
    let m = m.to_ascii_lowercase();
    m.contains("novel") && !m.contains("visual")
}

/// Both answers for one anime.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct SeriesPair {
    pub manga: Option<MangaSeries>,
    pub novel: Option<MangaSeries>,
}

/// The hints for one kind from MAL's "Adaptation" relations: entry names as
/// queries, and the credits / year / length of the source entry (up to two
/// entries of that kind are read; their credits are pooled).
async fn adaptation_hints(full: Option<&crate::tenrai::AnimeFull>, want: SourceKind) -> SourceHints {
    let mut hints = SourceHints::default();
    let Some(full) = full else { return hints };
    let mut ids: Vec<u32> = Vec::new();
    for rel in &full.relations {
        if !rel.relation.as_deref().is_some_and(|r| r.eq_ignore_ascii_case("Adaptation")) {
            continue;
        }
        for e in &rel.entry {
            if !e.kind.as_deref().is_some_and(|k| k.eq_ignore_ascii_case("manga")) {
                continue;
            }
            let novel = e.media_type.as_deref().is_some_and(is_novel_media);
            // An entry with no media type is taken as a manga (MAL's
            // pre-2026 shape, and the old behaviour).
            if novel != (want == SourceKind::Novel) {
                continue;
            }
            if let Some(n) = e.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
                hints.queries.push(n.to_string());
            }
            if !ids.contains(&e.mal_id) {
                ids.push(e.mal_id);
            }
        }
    }
    for id in ids.into_iter().take(2) {
        match crate::tenrai::manga_brief(id).await {
            Ok(Some(b)) => {
                hints.authors.extend(b.authors.iter().cloned());
                if hints.brief.is_none() {
                    hints.year = b.year;
                    hints.brief = Some(b);
                }
            }
            Ok(None) => {}
            Err(e) => {
                crate::devlog!(info, "manga", "MAL source {id} lookup failed: {e}");
                hints.brief_failed = true;
            }
        }
    }
    hints
}

fn push_titles(queries: &mut Vec<String>, titles: &[String]) {
    for t in titles {
        let t = t.trim();
        if !t.is_empty() {
            queries.push(t.to_string());
        }
    }
    let mut seen = HashSet::new();
    queries.retain(|q| seen.insert(base_title(q)));
    queries.truncate(3);
}

pub(crate) async fn series(titles: &[String], year: Option<u32>, mal_id: Option<u32>) -> Result<SeriesPair, String> {
    // "mus2": the stored shape changed (novels, seasons, the open reach) in
    // 2026-12; old "mu:" entries age out on their own TTL.
    let key = {
        use sha2::{Digest, Sha256};
        let mut h = Sha256::new();
        for t in titles {
            h.update(normalize_title(t).as_bytes());
            h.update([0u8]);
        }
        format!("mus2:{}:{}:{}", mal_id.unwrap_or(0), year.unwrap_or(0), hex::encode(&h.finalize()[..6]))
    };
    if let Some(hit) = cache_get::<SeriesPair>(&key) {
        return Ok(hit);
    }

    let full = match mal_id {
        Some(id) if id > 0 => crate::tenrai::anime_full(id).await,
        _ => None,
    };
    let class = source_class(full.as_ref().and_then(|f| f.source.as_deref()));
    let mut pair = SeriesPair::default();
    if class == SourceClass::Other {
        crate::devlog!(info, "manga", "mal {:?}: not adapted from a manga or novel; no source line", mal_id);
        cache_put(key, &pair, MU_TTL);
        return Ok(pair);
    }

    // The manga, for a manga-sourced anime (or when MAL gave no answer).
    let mut manga_raw: Option<MuSeries> = None;
    // A MAL source lookup (or the novel lookup beside a manga) failed: the
    // answer is built on degraded hints.
    let mut degraded = false;
    if matches!(class, SourceClass::Manga | SourceClass::Unknown) {
        let mut hints = adaptation_hints(full.as_ref(), SourceKind::Manga).await;
        degraded |= hints.brief_failed;
        push_titles(&mut hints.queries, titles);
        if let Some(mu) = find_source(&hints, year, SourceKind::Manga, false).await? {
            pair.manga = build_series(&mu, SourceKind::Manga, hints.brief.as_ref(), None);
            manga_raw = Some(mu);
        } else {
            crate::devlog!(info, "manga", "no MangaUpdates manga matched {:?}", hints.queries);
        }
    }

    // The novel: for a novel-sourced anime, and next to the manga when MAL
    // names the manga as the source but a novel is behind it too (Slime).
    // The second case must be clean: an author shared with MAL's novel entry
    // or, failing that, with the matched manga's credited author.
    if matches!(class, SourceClass::Novel | SourceClass::Manga) {
        let mut hints = adaptation_hints(full.as_ref(), SourceKind::Novel).await;
        degraded |= hints.brief_failed;
        let alongside = class == SourceClass::Manga;
        if let Some(m) = &manga_raw {
            hints.queries.push(m.title.clone());
            if hints.authors.is_empty() {
                hints.authors = m
                    .authors
                    .iter()
                    .filter(|a| a.kind.as_deref().is_some_and(|k| k.eq_ignore_ascii_case("author")))
                    .map(|a| a.name.clone())
                    .collect();
            }
        }
        if alongside && manga_raw.is_none() && hints.queries.is_empty() {
            // Nothing names a novel: do not search on the anime's title alone.
        } else {
            push_titles(&mut hints.queries, titles);
            let label = full.as_ref().and_then(|f| f.source.clone()).filter(|_| class == SourceClass::Novel);
            match find_source(&hints, year, SourceKind::Novel, alongside).await {
                Ok(Some(mu)) => pair.novel = build_series(&mu, SourceKind::Novel, hints.brief.as_ref(), label),
                Ok(None) => crate::devlog!(info, "manga", "no MangaUpdates novel matched {:?}", hints.queries),
                // The manga answer stands on its own; only a novel-sourced
                // anime fails the whole request. A failed lookup is not a
                // "no novel" answer: the pair is cached briefly (degraded).
                Err(e) if alongside => {
                    crate::devlog!(info, "manga", "novel lookup failed: {e}");
                    degraded = true;
                }
                Err(e) => return Err(e),
            }
        }
    }

    for s in [&pair.manga, &pair.novel].into_iter().flatten() {
        crate::devlog!(
            info, "manga",
            "MangaUpdates {} {} '{}': first {:?}, reach {:?}, open {:?} (S{:?}), latest {:?}, {} seasons",
            if s.kind == SourceKind::Novel { "novel" } else { "manga" },
            s.series_id, s.title, s.first, s.last_reach, s.open_from, s.open_season, s.latest, s.seasons.len()
        );
    }
    let found = pair.manga.is_some() || pair.novel.is_some();
    let mal_missing = mal_id.is_some_and(|id| id > 0) && full.is_none();
    // A failed MAL lookup (the anime or a source entry) or a failed
    // MangaUpdates novel lookup beside the manga is asked again soon, never
    // pinned for a week.
    cache_put(key, &pair, if mal_missing || degraded { NO_MAL_TTL } else if found { MU_TTL } else { MISS_TTL });
    Ok(pair)
}

fn build_series(
    mu: &MuSeries,
    kind: SourceKind,
    brief: Option<&crate::tenrai::MangaBrief>,
    source_label: Option<String>,
) -> Option<MangaSeries> {
    let anime = mu.anime.as_ref()?;
    let a = parse_mu_anime(anime.start.as_deref().unwrap_or(""), anime.end.as_deref().unwrap_or(""), kind)?;
    let finished = brief.is_some_and(|b| b.finished());
    let completed = mu.completed.unwrap_or(false) || finished;
    let (latest, latest_from_mal) = match kind {
        // MangaUpdates' latest chapter is unreliable (Jigokuraku: 3, of a
        // finished 127-chapter manga), so a finished manga takes MAL's count.
        SourceKind::Manga => {
            let mal = brief.filter(|b| b.finished()).and_then(|b| b.chapters);
            let from_mal = completed && mal.is_some();
            let latest = if from_mal { mal } else { mu.latest_chapter };
            let latest = latest.filter(|l| a.last_reach.and_then(|r| r.chap).is_some_and(|r| *l > r));
            (latest, from_mal && latest.is_some())
        }
        // A novel's MangaUpdates "latest chapter" counts web chapters, not
        // volumes: only MAL's volume count for a finished series is used.
        SourceKind::Novel => {
            let latest = brief
                .filter(|b| b.finished())
                .and_then(|b| b.volumes)
                .filter(|v| a.last_reach.and_then(|r| r.vol).is_some_and(|r| f64::from(*v) > r.floor()));
            (latest, latest.is_some())
        }
    };
    let (adapts_from, reach, reach_partial) = match kind {
        SourceKind::Manga => a.chapter_fields(),
        SourceKind::Novel => (None, None, false),
    };
    Some(MangaSeries {
        series_id: mu.series_id,
        title: mu.title.clone(),
        url: mu.url.clone().filter(|u| u.starts_with("https://")),
        adapts_from,
        reach,
        reach_partial,
        latest,
        latest_from_mal,
        completed,
        kind,
        first: a.first,
        last_reach: a.last_reach,
        open_from: a.open_from,
        open_season: a.open_season,
        abridged: a.abridged,
        source_label,
        seasons: a.seasons,
        aura_seasons: Vec::new(),
    })
}

// ---------------------------------------------------------------------------
// 2. Arc ranges, from the rendered arc infobox
// ---------------------------------------------------------------------------

/// Decode the handful of entities a portable infobox uses and fold dash
/// variants to an ASCII hyphen.
fn decode_entities(s: &str) -> String {
    s.replace("&#160;", " ")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&#8211;", "-")
        .replace("&#8212;", "-")
        .replace("&ndash;", "-")
        .replace("&mdash;", "-")
        .replace(['\u{2013}', '\u{2014}', '\u{2212}'], "-")
}

/// Drop every `<...>` tag, keeping the text between them.
fn strip_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for c in s.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}

/// The first chapter range in an infobox value: "1058-1125, 68 chapters",
/// "Chapter 138 - 221", "Chapters 186 - 318", "67 - 97". An OPEN range
/// ("1126-present", "Chapter 138 - TBA") is `None`: its end is not known.
fn parse_range_value(value: &str) -> Option<ChapterRange> {
    let v = decode_entities(value);
    let b = v.as_bytes();
    let mut i = 0;
    while i < b.len() && !b[i].is_ascii_digit() {
        i += 1;
    }
    let s0 = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let start = parse_chapter_number(&v[s0..i])?;
    let mut j = i;
    while j < b.len() && b[j] == b' ' {
        j += 1;
    }
    if j < b.len() && (b[j] == b'-' || b[j] == b'~') {
        j += 1;
        while j < b.len() && b[j] == b' ' {
            j += 1;
        }
        // "Chapters 1 - Chapter 20" is not a format any wiki uses; only a
        // number may follow the dash.
        let e0 = j;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        let end = parse_chapter_number(&v[e0..j])?;
        return (start <= end).then_some(ChapterRange { start, end });
    }
    Some(ChapterRange { start, end: start })
}

/// Read the manga chapter range out of a rendered portable infobox. An item
/// counts when its `data-source` is `chapter` / `chapters`, or its label
/// mentions chapters, or the label is just "Manga" (Jujutsu Kaisen and Demon
/// Slayer), and never when the label is about episodes.
pub(crate) fn parse_infobox_chapters(html: &str) -> Option<ChapterRange> {
    let marker = "data-source=\"";
    let mut rest = html;
    while let Some(pos) = rest.find(marker) {
        let after = &rest[pos + marker.len()..];
        let Some(q) = after.find('"') else { break };
        let source = after[..q].to_ascii_lowercase();
        // This item runs to the next item.
        let body_end = after[q..].find(marker).map(|n| q + n).unwrap_or(after.len());
        let body = &after[q..body_end];
        rest = &after[q..];

        let label = body
            .find("<h3")
            .and_then(|h| body[h..].find('>').map(|g| h + g + 1))
            .and_then(|l0| body[l0..].find("</h3>").map(|l1| &body[l0..l0 + l1]))
            .map(|l| decode_entities(&strip_tags(l)).trim().trim_end_matches(':').trim().to_ascii_lowercase())
            .unwrap_or_default();
        let is_chapter_item = (source == "chapter"
            || source == "chapters"
            || label.contains("chapter")
            || label == "manga")
            && !label.contains("episode")
            && !source.contains("episode");
        if !is_chapter_item {
            continue;
        }
        let Some(v0) = body.find("pi-data-value") else { continue };
        let Some(g) = body[v0..].find('>') else { continue };
        let value_html = &body[v0 + g + 1..];
        let value_html = value_html.find("</div>").map(|e| &value_html[..e]).unwrap_or(value_html);
        return parse_range_value(&strip_tags(value_html));
    }
    None
}

#[derive(Deserialize)]
struct ParseResponse {
    #[serde(default)]
    parse: Option<ParseBody>,
    #[serde(default)]
    error: Option<serde::de::IgnoredAny>,
}

#[derive(Deserialize)]
struct ParseBody {
    #[serde(default)]
    text: String,
}

/// One arc page's range, cached. `Err` is a failure to ask.
async fn arc_page_range(host: &str, page: &str) -> Result<Option<ChapterRange>, String> {
    let key = format!("arc:{host}:{page}");
    if let Some(hit) = cache_get::<Option<ChapterRange>>(&key) {
        return Ok(hit);
    }
    let url = format!(
        "https://{host}/api.php?action=parse&page={}&prop=text&section=0&redirects=1&format=json&formatversion=2",
        urlencode(page)
    );
    let text = get_wiki_text(&url).await?;
    let parsed: ParseResponse = serde_json::from_str(&text).map_err(|e| format!("parse response: {e}"))?;
    let range = match (parsed.parse, parsed.error) {
        (Some(p), _) => parse_infobox_chapters(&p.text),
        (None, Some(_)) => None, // missingtitle and friends: an answer
        (None, None) => return Err("empty parse response".into()),
    };
    cache_put(key, &range, if range.is_some() { WIKI_TTL } else { MISS_TTL });
    Ok(range)
}

async fn arcs<R: Runtime>(
    app: &AppHandle<R>,
    tmdb_id: Option<i64>,
    imdb_id: Option<&str>,
    arc_names: &[String],
) -> Result<HashMap<String, ChapterRange>, String> {
    let Some(tv) = crate::arcs::resolve_tv_id(app, tmdb_id, imdb_id).await? else { return Ok(HashMap::new()) };
    let Some(wiki) = arc_art::wiki_for(tv) else { return Ok(HashMap::new()) };
    let pages = arc_art::resolve_arc_pages(app, tv, arc_names).await;
    arc_ranges_for(wiki, arc_names, &pages).await
}

/// Given each arc's page, fetch the ranges. A part of an arc ("Wano Country
/// Part 2") and any arc sharing its page with another arc get NOTHING: the
/// page's range is the whole arc's, and showing it on a part would claim the
/// part covers all of it.
pub(crate) async fn arc_ranges_for(
    wiki: &Wiki,
    arc_names: &[String],
    pages: &HashMap<String, String>,
) -> Result<HashMap<String, ChapterRange>, String> {
    use futures_util::stream::{self, StreamExt};

    let mut per_page: HashMap<&str, usize> = HashMap::new();
    for p in pages.values() {
        *per_page.entry(p.as_str()).or_default() += 1;
    }
    let mut wanted: Vec<(String, String)> = Vec::new();
    for name in arc_names {
        let norm = arc_art::normalize_arc_name(name);
        if arc_art::part_family(&norm) != norm {
            continue;
        }
        let Some(page) = pages.get(&norm) else { continue };
        if per_page.get(page.as_str()).copied().unwrap_or(0) > 1 || !names_one_arc(name, page) {
            continue;
        }
        wanted.push((name.clone(), page.clone()));
    }
    wanted.truncate(MAX_ARC_PAGES);

    let host = wiki.host;
    let results: Vec<(String, Result<Option<ChapterRange>, String>)> = stream::iter(wanted)
        .map(|(name, page): (String, String)| async move {
            let r = arc_page_range(host, &page).await;
            (name, r)
        })
        .buffer_unordered(WIKI_FETCH_CONCURRENCY)
        .collect()
        .await;
    let mut out = HashMap::new();
    let mut failed = 0usize;
    for (name, r) in results {
        match r {
            // A one-chapter "arc" is a page about something else (Bleach's
            // "The Lost Agent" lands on a page whose infobox says 424 alone,
            // for an arc that runs 424-479).
            Ok(Some(range)) if range.end > range.start => {
                out.insert(name, range);
            }
            Ok(_) => {}
            Err(_) => failed += 1,
        }
    }
    crate::devlog!(
        info, "manga",
        "{host}: chapter ranges for {}/{} arcs ({} pages resolved{})",
        out.len(), arc_names.len(), pages.len(),
        if failed > 0 { format!(", {failed} fetches failed") } else { String::new() }
    );
    Ok(out)
}

/// May this arc take its page's range? The art matcher accepts a similar
/// page (0.6 bigram similarity), which is fine for a picture and wrong for a
/// number: One Piece's combo grouping names "Water 7 & Enies Lobby Arc", which
/// lands on "Enies Lobby Arc", and printing 375-430 on it would drop Water 7's
/// 53 chapters. So a name that joins several arcs never takes one arc's range,
/// and the page's name must be about as long as the arc's (a spelling
/// difference like Alabasta / Arabasta, Skypia / Skypiea, Fishman / Fish-Man,
/// not a sub-arc).
fn names_one_arc(arc_name: &str, page: &str) -> bool {
    let raw = format!(" {} ", arc_name.to_ascii_lowercase());
    if [" & ", " and ", " / ", ", ", " + "].iter().any(|j| raw.contains(j)) {
        return false;
    }
    let (a, p) = (arc_art::normalize_arc_name(arc_name), arc_art::normalize_arc_name(page));
    let (a, p) = (a.replace(' ', ""), p.replace(' ', ""));
    let (short, long) = if a.len() <= p.len() { (a.len(), p.len()) } else { (p.len(), a.len()) };
    long > 0 && short * 4 >= long * 3
}

// ---------------------------------------------------------------------------
// 3. Per-episode chapters, from episode pages, joined by AIR DATE
// ---------------------------------------------------------------------------

/// One wiki episode page, reduced.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WikiEpisode {
    /// Every Japanese broadcast date the page lists, as days since the epoch.
    pub days: Vec<i64>,
    pub title: String,
    /// `None`: the page has no chapter field. `Some(empty)`: the field is
    /// there and names no chapter (an anime original).
    pub chapters: Option<Vec<u32>>,
}

/// `|key = value` parameters of the page's templates, one per line. Keys are
/// lowercased and trimmed; the value runs to the end of its line, plus any
/// bulleted lines (`* ...`) right under it, joined with a newline (Mushoku
/// Tensei lists its Japanese and English air dates that way).
fn template_params(wikitext: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut open = false;
    for line in wikitext.lines() {
        let l = line.trim_start();
        if open && l.starts_with('*') {
            if let Some((_, v)) = out.last_mut() {
                v.push_str("\n");
                v.push_str(l.trim());
            }
            continue;
        }
        open = false;
        let Some(rest) = l.strip_prefix('|') else { continue };
        let Some((k, v)) = rest.split_once('=') else { continue };
        let key = k.trim().to_ascii_lowercase();
        if key.is_empty() || key.len() > 40 {
            continue;
        }
        out.push((key, v.trim().to_string()));
        open = true;
    }
    out
}

/// Does `key` name the field `want`, or a numbered continuation of it
/// ("adapted 2" for "adapted")?
fn key_matches(key: &str, want: &str) -> bool {
    let want = want.to_ascii_lowercase();
    if key == want {
        return true;
    }
    key.strip_prefix(&want)
        .and_then(|r| r.strip_prefix(' '))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Chapter numbers in a chapter field. Linked chapters first: `[[Chapter
/// 402]]`, `[[Chapter 29|29]]`; anything that is not a "Chapter N" link
/// ("[[Short Mission 4]]") is ignored. With no links, a bare list or range
/// ("1-5", "45, 46") is read. A field that is empty or says none is
/// `Some(empty)`; one with text but no chapter at all is `None` (unknown).
pub(crate) fn parse_chapter_field(values: &[&str]) -> Option<Vec<u32>> {
    let mut nums: Vec<u32> = Vec::new();
    let mut any_text = false;
    for v in values {
        let mut rest = *v;
        while let Some(p) = rest.find("[[") {
            let after = &rest[p + 2..];
            let end = after.find("]]").unwrap_or(after.len());
            let target = after[..end].split('|').next().unwrap_or("").trim();
            if let Some(n) = target
                .strip_prefix("Chapter ")
                .or_else(|| target.strip_prefix("chapter "))
                .and_then(|n| parse_chapter_number(n.trim()))
            {
                nums.push(n);
            }
            rest = &after[end.min(after.len())..];
        }
        let plain = strip_tags(v).trim().to_string();
        let lowered = plain.to_ascii_lowercase();
        if !plain.is_empty() && !matches!(lowered.as_str(), "none" | "n/a" | "na" | "-" | "tba" | "?") {
            any_text = true;
        }
    }
    if nums.is_empty() && any_text {
        // Unlinked: only a value made of numbers, ranges, commas and "and".
        let joined = values.join(",");
        let cleaned = decode_entities(&strip_tags(&joined)).replace(" and ", ",");
        let ok = cleaned.chars().all(|c| c.is_ascii_digit() || matches!(c, ',' | '-' | ' '));
        if !ok {
            return None;
        }
        for part in cleaned.split(',') {
            let part = part.trim();
            if part.is_empty() {
                continue;
            }
            let (lo, hi) = parse_number_or_range(&part.replace(' ', ""))?;
            if hi - lo > 60 {
                return None;
            }
            nums.extend(lo..=hi);
        }
        if nums.is_empty() {
            return None;
        }
    }
    nums.sort_unstable();
    nums.dedup();
    Some(nums)
}

const MONTHS: [&str; 12] = [
    "january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
    "november", "december",
];

fn month_number(word: &str) -> Option<i64> {
    let w = word.trim_end_matches('.').to_ascii_lowercase();
    if w.len() < 3 {
        return None;
    }
    MONTHS.iter().position(|m| m.starts_with(&w) && (w.len() == 3 || w.len() == m.len() || w == "sept"))
        .map(|i| i as i64 + 1)
}

/// Remove `<sup>`, `<small>` and `<ref>` elements WITH their content ("2<sup>nd
/// </sup>", "<small>(Oct 12, at 00:00)</small>", a citation), `{{...}}`
/// templates, and every other tag.
fn clean_date_text(s: &str) -> String {
    let mut t = s.to_string();
    for tag in ["sup", "small", "ref"] {
        loop {
            let lower = t.to_ascii_lowercase();
            let Some(a) = lower.find(&format!("<{tag}")) else { break };
            let close = format!("</{tag}>");
            let b = match lower[a..].find(&close) {
                Some(n) => a + n + close.len(),
                None => match lower[a..].find("/>") {
                    Some(n) => a + n + 2,
                    None => t.len(),
                },
            };
            t.replace_range(a..b, " ");
        }
    }
    let mut out = String::with_capacity(t.len());
    let mut depth = 0i32;
    let mut chars = t.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '{' && chars.peek() == Some(&'{') {
            chars.next();
            depth += 1;
        } else if c == '}' && chars.peek() == Some(&'}') && depth > 0 {
            chars.next();
            depth -= 1;
        } else if depth == 0 {
            out.push(c);
        }
    }
    strip_tags(&out)
}

/// One date in free text: "2016-04-03", "October 3, 2020", "3 October 2020".
fn parse_date_text(s: &str) -> Option<i64> {
    let t = s.trim();
    // ISO anywhere in the text.
    for (i, _) in t.char_indices() {
        if let Some(d) = t.get(i..i + 10).and_then(crate::arc_align::parse_day) {
            return Some(d);
        }
    }
    let words: Vec<String> = t
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|w| !w.is_empty())
        .map(|w| w.to_string())
        .collect();
    let num = |w: &str| -> Option<i64> {
        let d: String = w.chars().take_while(|c| c.is_ascii_digit()).collect();
        if d.is_empty() || d.len() > 4 { None } else { d.parse().ok() }
    };
    for i in 0..words.len() {
        let Some(m) = month_number(&words[i]) else { continue };
        // Month D, YYYY
        if let (Some(d), Some(y)) = (words.get(i + 1).and_then(|w| num(w)), words.get(i + 2).and_then(|w| num(w))) {
            if (1..=31).contains(&d) && y > 1900 {
                return crate::arc_align::parse_day(&format!("{y:04}-{m:02}-{d:02}"));
            }
        }
        // D Month YYYY
        if i >= 1 {
            if let (Some(d), Some(y)) = (num(&words[i - 1]), words.get(i + 1).and_then(|w| num(w))) {
                if (1..=31).contains(&d) && y > 1900 {
                    return crate::arc_align::parse_day(&format!("{y:04}-{m:02}-{d:02}"));
                }
            }
        }
    }
    None
}

/// Every Japanese broadcast date in an air-date field. The field sometimes
/// lists other releases on further lines ("December 2, 2017 (Toonami)",
/// "(SimulDub)", "(Director's Cut)"); those lines are skipped, because a dub
/// date that lands on another episode's broadcast day would join the wrong
/// episode.
pub(crate) fn parse_air_dates(value: &str) -> Vec<i64> {
    let lowered = value.replace("<br />", "\n").replace("<br/>", "\n").replace("<br>", "\n");
    let mut days = Vec::new();
    for seg in lowered.split('\n') {
        let l = seg.to_ascii_lowercase();
        if ["dub", "toonami", "simul", "english", "(us", "us)", "(en)", "<sup>en", "netflix", "crunchyroll", "director", "re-air", "rerun", "remaster", "premiere"]
            .iter()
            .any(|m| l.contains(m))
        {
            continue;
        }
        // A bulleted line ("*January 10, 2021"): the bullet is no part of it.
        if let Some(d) = parse_date_text(&clean_date_text(seg.trim_start().trim_start_matches('*'))) {
            if !days.contains(&d) {
                days.push(d);
            }
        }
    }
    days
}

/// Reduce one episode page's lead section. `page_title` is the page it
/// landed on (Bleach redirects "Episode 20" to "Gin Ichimaru's Shadow").
pub(crate) fn parse_episode_page(page_title: &str, wikitext: &str, f: &EpisodeFields) -> WikiEpisode {
    let params = template_params(wikitext);
    let chapter_values: Vec<&str> = params
        .iter()
        .filter(|(k, _)| key_matches(k, f.chapters))
        .map(|(_, v)| v.as_str())
        .collect();
    let chapters = if chapter_values.is_empty() { None } else { parse_chapter_field(&chapter_values) };
    let air_key = f.airdate.to_ascii_lowercase();
    let days = params
        .iter()
        .find(|(k, _)| *k == air_key)
        .map(|(_, v)| parse_air_dates(v))
        .unwrap_or_default();
    let title = match f.title {
        Some(tf) => {
            let tk = tf.to_ascii_lowercase();
            params
                .iter()
                .find(|(k, _)| *k == tk)
                .map(|(_, v)| decode_entities(&clean_date_text(v)).trim().to_string())
                .unwrap_or_default()
        }
        None => episode_title_from_page(page_title),
    };
    WikiEpisode { days, title, chapters }
}

/// A page title as an episode title: "BLACK (episode)" -> "BLACK", "Episode 1
/// (2011)" -> "" (a number is no title, and useless as a tie-break).
fn episode_title_from_page(t: &str) -> String {
    let mut s = t.trim().to_string();
    if let Some(open) = s.rfind(" (") {
        if s.ends_with(')') {
            s.truncate(open);
        }
    }
    let mut lower = s.to_ascii_lowercase();
    // "Season 2 Episode 01" (the Apothecary Diaries wiki) is a number too.
    if let Some(rest) = lower.strip_prefix("season ") {
        if let Some((n, tail)) = rest.split_once(' ') {
            if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) && tail.starts_with("episode ") {
                lower = tail.to_string();
            }
        }
    }
    if let Some(n) = lower.strip_prefix("episode ") {
        if n.split(['-', ' ']).next().is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit())) {
            return String::new();
        }
    }
    s
}

/// An Aura episode, for the join.
#[derive(Clone, Debug)]
pub(crate) struct AuraEpisode {
    pub id: String,
    pub day: Option<i64>,
    pub title: String,
}

/// Join wiki episodes to Aura's by AIR DATE, never by number.
///
/// Pass 1 pairs on the same day, pass 2 lets the rest differ by one day (a
/// late-night JST broadcast is the previous day in UTC, which is how many
/// addons store it). Within a pass, episodes are grouped into connected
/// components of "could be the same broadcast"; a one-to-one component is a
/// match, and a larger one (two episodes on one day, a special on the same
/// day as a regular episode) is settled only by a clear, mutual title winner.
/// Everything else is dropped: a missing hint is better than a wrong one.
///
/// Returns `aura id -> index into wiki`.
pub(crate) fn join_by_air_date(aura: &[AuraEpisode], wiki: &[WikiEpisode]) -> HashMap<String, usize> {
    let mut matched: HashMap<String, usize> = HashMap::new();
    let mut wiki_used = vec![false; wiki.len()];
    for tolerance in [0i64, 1] {
        let aura_open: Vec<usize> = (0..aura.len())
            .filter(|&a| aura[a].day.is_some() && !matched.contains_key(&aura[a].id))
            .collect();
        let wiki_open: Vec<usize> = (0..wiki.len()).filter(|&w| !wiki_used[w] && !wiki[w].days.is_empty()).collect();
        // Index wiki episodes by day for the edge build.
        let mut by_day: HashMap<i64, Vec<usize>> = HashMap::new();
        for &w in &wiki_open {
            for d in &wiki[w].days {
                by_day.entry(*d).or_default().push(w);
            }
        }
        // Union-find over aura nodes [0, A) and wiki nodes [A, A + W).
        let a_n = aura.len();
        let mut parent: Vec<usize> = (0..a_n + wiki.len()).collect();
        fn find(p: &mut [usize], x: usize) -> usize {
            let mut r = x;
            while p[r] != r {
                r = p[r];
            }
            let mut c = x;
            while p[c] != r {
                let n = p[c];
                p[c] = r;
                c = n;
            }
            r
        }
        let mut edges: Vec<(usize, usize)> = Vec::new();
        for &a in &aura_open {
            let day = aura[a].day.unwrap_or_default();
            let mut ws: Vec<usize> = Vec::new();
            for d in (day - tolerance)..=(day + tolerance) {
                if let Some(list) = by_day.get(&d) {
                    ws.extend(list);
                }
            }
            ws.sort_unstable();
            ws.dedup();
            for w in ws {
                edges.push((a, w));
                let (ra, rw) = (find(&mut parent, a), find(&mut parent, a_n + w));
                if ra != rw {
                    parent[ra] = rw;
                }
            }
        }
        let mut comps: HashMap<usize, (Vec<usize>, Vec<usize>)> = HashMap::new();
        for &(a, w) in &edges {
            let r = find(&mut parent, a);
            let c = comps.entry(r).or_default();
            if !c.0.contains(&a) {
                c.0.push(a);
            }
            if !c.1.contains(&w) {
                c.1.push(w);
            }
        }
        for (_, (auras, wikis)) in comps {
            if auras.len() == 1 && wikis.len() == 1 {
                matched.insert(aura[auras[0]].id.clone(), wikis[0]);
                wiki_used[wikis[0]] = true;
                continue;
            }
            // Title tie-break, mutual and clear, restricted to this component's
            // own date edges.
            let score = |a: usize, w: usize| -> f64 {
                if !edges.contains(&(a, w)) {
                    return 0.0;
                }
                let (ta, tw) = (normalize_title(&aura[a].title), normalize_title(&wiki[w].title));
                if ta.is_empty() || tw.is_empty() { 0.0 } else { dice_bigram(&ta, &tw) }
            };
            let best_of = |scores: Vec<(usize, f64)>| -> Option<usize> {
                let mut s = scores;
                s.sort_by(|x, y| y.1.partial_cmp(&x.1).unwrap_or(std::cmp::Ordering::Equal));
                let top = s.first()?;
                let second = s.get(1).map(|x| x.1).unwrap_or(0.0);
                (top.1 >= 0.5 && top.1 - second >= 0.2).then_some(top.0)
            };
            for &a in &auras {
                let Some(w) = best_of(wikis.iter().map(|&w| (w, score(a, w))).collect()) else { continue };
                let Some(back) = best_of(auras.iter().map(|&x| (x, score(x, w))).collect()) else { continue };
                if back == a && !wiki_used[w] {
                    matched.insert(aura[a].id.clone(), w);
                    wiki_used[w] = true;
                }
            }
        }
    }
    matched
}

#[derive(Deserialize)]
struct RevQueryResponse {
    #[serde(default)]
    query: Option<RevQuery>,
}

#[derive(Deserialize)]
struct RevQuery {
    #[serde(default)]
    normalized: Vec<FromTo>,
    #[serde(default)]
    redirects: Vec<FromTo>,
    #[serde(default)]
    pages: Vec<RevPage>,
}

#[derive(Deserialize)]
struct FromTo {
    #[serde(default)]
    from: String,
    #[serde(default)]
    to: String,
}

#[derive(Deserialize)]
struct RevPage {
    #[serde(default)]
    title: String,
    #[serde(default)]
    missing: Option<serde::de::IgnoredAny>,
    #[serde(default)]
    revisions: Vec<Revision>,
}

#[derive(Deserialize)]
struct Revision {
    #[serde(default)]
    slots: Option<Slots>,
}

#[derive(Deserialize)]
struct Slots {
    #[serde(default)]
    main: Option<SlotMain>,
}

#[derive(Deserialize)]
struct SlotMain {
    #[serde(default)]
    content: String,
}

/// Fetch the lead section (`rvsection=0`: the infobox lives there, and the
/// rest of a page is a long plot summary) of every page in `titles`, 50 per
/// request, following redirects. Returns `requested title -> (landed page
/// title, wikitext)`, `None` for a page that does not exist. One failed
/// request fails the lot: an unanswered title must never read as `None`,
/// which the callers cache as a real miss.
async fn fetch_lead_sections(host: &str, titles: &[String]) -> Result<LeadSections, String> {
    use futures_util::stream::{self, StreamExt, TryStreamExt};

    let chunks: Vec<Vec<String>> = titles.chunks(TITLES_PER_REQUEST).map(<[String]>::to_vec).collect();
    let maps: Vec<LeadSections> = stream::iter(chunks)
        .map(|chunk: Vec<String>| async move {
            let url = format!(
                "https://{host}/api.php?action=query&titles={}&prop=revisions&rvprop=content&rvslots=main&rvsection=0&redirects=1&format=json&formatversion=2",
                urlencode(&chunk.join("|"))
            );
            lead_sections_from(&chunk, &get_wiki_text(&url).await?)
        })
        .buffer_unordered(WIKI_FETCH_CONCURRENCY)
        .try_collect()
        .await?;
    Ok(maps.into_iter().flatten().collect())
}

type LeadSections = HashMap<String, Option<(String, String)>>;

/// One request's answer, keyed by the titles it asked for. Its `normalized`
/// and `redirects` describe only those.
fn lead_sections_from(requested: &[String], body: &str) -> Result<LeadSections, String> {
    let resp: RevQueryResponse = serde_json::from_str(body).map_err(|e| format!("episode pages parse: {e}"))?;
    let Some(q) = resp.query else { return Err("episode pages: no query".into()) };
    let normalized: HashMap<&str, &str> = q.normalized.iter().map(|m| (m.from.as_str(), m.to.as_str())).collect();
    let redirects: HashMap<&str, &str> = q.redirects.iter().map(|m| (m.from.as_str(), m.to.as_str())).collect();
    let pages: HashMap<&str, &RevPage> = q.pages.iter().map(|p| (p.title.as_str(), p)).collect();
    let mut out = LeadSections::new();
    for title in requested {
        let mut t = title.as_str();
        if let Some(to) = normalized.get(t) {
            t = to;
        }
        for _ in 0..4 {
            match redirects.get(t) {
                Some(to) => t = to,
                None => break,
            }
        }
        let page = pages.get(t).filter(|p| p.missing.is_none()).and_then(|p| {
            let content = p.revisions.first()?.slots.as_ref()?.main.as_ref()?.content.clone();
            Some((p.title.clone(), content))
        });
        out.insert(title.clone(), page);
    }
    Ok(out)
}

/// Fetch "Episode {n}" pages for every `n` in `numbers`, returning `n ->
/// page` for the ones that exist.
async fn fetch_episode_pages(
    wiki: &Wiki,
    fields: &EpisodeFields,
    numbers: &[u32],
) -> Result<HashMap<u32, Option<WikiEpisode>>, String> {
    let titles: Vec<String> = numbers.iter().map(|n| format!("Episode {n}")).collect();
    let pages = fetch_lead_sections(wiki.host, &titles).await?;
    Ok(numbers
        .iter()
        .zip(titles.iter())
        .map(|(n, t)| {
            let ep = pages.get(t).cloned().flatten().map(|(title, content)| parse_episode_page(&title, &content, fields));
            (*n, ep)
        })
        .collect())
}

/// What the episode list asks for: manga chapters and / or light-novel
/// volumes per Aura episode id.
#[derive(Default)]
struct EpisodesOut {
    supported: bool,
    chapters: HashMap<String, Vec<u32>>,
    novel_supported: bool,
    novel: HashMap<String, Vec<NovelVolume>>,
}

async fn episodes<R: Runtime>(
    app: &AppHandle<R>,
    tmdb_id: Option<i64>,
    imdb_id: Option<&str>,
    videos: &[EpisodeRef],
) -> Result<EpisodesOut, String> {
    let Some(tv) = crate::arcs::resolve_tv_id(app, tmdb_id, imdb_id).await? else { return Ok(EpisodesOut::default()) };
    let Some(wiki) = arc_art::wiki_for(tv) else { return Ok(EpisodesOut::default()) };
    let mut out = EpisodesOut::default();
    if let Some(fields) = wiki.episodes {
        out.chapters = episode_chapters_for(wiki, &fields, videos).await?;
        out.supported = true;
    }
    if let Some(fields) = wiki.novel {
        out.novel = episode_novel_for(wiki, &fields, videos).await?;
        out.novel_supported = true;
    }
    Ok(out)
}

/// The Aura side of the air-date join.
fn aura_episodes(videos: &[EpisodeRef]) -> Vec<AuraEpisode> {
    videos
        .iter()
        .map(|v| AuraEpisode {
            id: v.id.clone(),
            day: v.released.as_deref().and_then(crate::arc_align::parse_day),
            title: v.title.clone().unwrap_or_default(),
        })
        .collect()
}

/// A page for something that aired recently (or has no date yet) may not
/// have its chapters filled in: keep it only for a day.
fn page_ttl(days: Option<&Vec<i64>>) -> Duration {
    let today = (now_secs() / 86_400) as i64;
    let settled = days.and_then(|d| d.iter().max()).is_some_and(|d| today - d > FRESH_EPISODE_DAYS);
    if settled { WIKI_TTL } else { MISS_TTL }
}

pub(crate) async fn episode_chapters_for(
    wiki: &Wiki,
    fields: &EpisodeFields,
    videos: &[EpisodeRef],
) -> Result<HashMap<String, Vec<u32>>, String> {
    let main_run = videos.iter().filter(|v| v.season.unwrap_or(1) >= 1).count() as u32;
    if main_run == 0 {
        return Ok(HashMap::new());
    }
    // The wiki may number a few more episodes than the addon lists (specials
    // promoted into the main run, an episode the addon has not caught up
    // with), so ask a little past the end. The tail misses cost one request a
    // day.
    let upto = (main_run + (main_run / 10).max(5)).min(MAX_EPISODE_PAGES);

    let mut pages: HashMap<u32, Option<WikiEpisode>> = HashMap::new();
    let mut need: Vec<u32> = Vec::new();
    for n in 1..=upto {
        match cache_get::<Option<WikiEpisode>>(&format!("ep:{}:{n}", wiki.host)) {
            Some(hit) => {
                pages.insert(n, hit);
            }
            None => need.push(n),
        }
    }
    if !need.is_empty() {
        let fetched = fetch_episode_pages(wiki, fields, &need).await?;
        for (n, ep) in fetched {
            cache_put(format!("ep:{}:{n}", wiki.host), &ep, page_ttl(ep.as_ref().map(|e| &e.days)));
            pages.insert(n, ep);
        }
    }

    let mut numbers: Vec<u32> = pages.iter().filter(|(_, e)| e.is_some()).map(|(n, _)| *n).collect();
    numbers.sort_unstable();
    let wiki_eps: Vec<WikiEpisode> = numbers.iter().filter_map(|n| pages.get(n).cloned().flatten()).collect();
    let aura = aura_episodes(videos);
    let joined = join_by_air_date(&aura, &wiki_eps);
    let mut out: HashMap<String, Vec<u32>> = HashMap::new();
    for (id, w) in &joined {
        if let Some(ch) = wiki_eps[*w].chapters.clone() {
            out.insert(id.clone(), ch);
        }
    }
    crate::devlog!(
        info, "manga",
        "{}: {} episode pages, {} joined by air date to {} addon episodes, {} with chapter data",
        wiki.host, wiki_eps.len(), joined.len(), aura.len(), out.len()
    );
    Ok(out)
}

// ---------------------------------------------------------------------------
// 4. Per-episode LIGHT NOVEL volumes, from the same kind of episode pages
// ---------------------------------------------------------------------------
//
// A light novel is cited by volume, then by chapter within it, and every wiki
// writes it its own way ("Volume 1 Ch 1-3", "[[Light Novel Volume 1]]:
// Prologue & Chapter 1", "Volume 3：Chapters 18-19 (partial) & Epilogue",
// "(Ch 8-Final Chapter)", "Chapter 11: The Final Push"). The parser below
// reads only what it can name: chapter numbers introduced by "Ch" /
// "Chapter(s)", ranges and lists of them, and a fixed set of named parts
// (prologue, epilogue, interlude, ...). A volume whose text holds anything
// else (86's chapters go by name: "Varlet, Banks of Lethe, & Fido") keeps the
// volume and drops the detail: a volume alone is never wrong, a misread
// chapter would be. A manga volume cited beside the novel (Shield Hero) is
// never read as the novel's.

/// One point in a light-novel volume: a numbered chapter or a named part.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NovelMark {
    Chapter(u32),
    /// One of `NOVEL_PARTS`' names, lowercase.
    Part(String),
}

/// A chapter, a named part, or a run of them ("Prologue-Ch 1").
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NovelItem {
    pub from: NovelMark,
    #[serde(default)]
    pub to: Option<NovelMark>,
}

/// One light-novel volume an episode adapts. `items` empty: the wiki names
/// the volume and nothing it can be read for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NovelVolume {
    pub volume: u32,
    #[serde(default)]
    pub items: Vec<NovelItem>,
}

/// One wiki episode page, reduced, for the novel join.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WikiNovelEpisode {
    /// The page the request landed on, so two page names redirecting to one
    /// page count once (the Apothecary wiki's "Season 2 Episode 25" is its
    /// "Season 2 Episode 01").
    pub page: String,
    pub days: Vec<i64>,
    pub title: String,
    /// `None`: no usable field. `Some(empty)`: the wiki says the episode
    /// adapts nothing from the novel (an anime original).
    pub volumes: Option<Vec<NovelVolume>>,
}

/// Named parts of a light-novel volume, as the parser emits them. Two-word
/// names are matched as two words ("extra chapter", "side story", or
/// "side-story").
const NOVEL_PARTS: &[&str] = &[
    "prologue", "epilogue", "interlude", "intermission", "afterword", "extra chapter", "side story",
    "short story", "final chapter",
];

#[derive(Clone, Debug, PartialEq)]
enum NTok {
    Word(String),
    Num(u32),
    /// `,` `&` `;` `/` a line break, or the word "and".
    Sep,
    Dash,
    Colon,
    /// `(` or `[`: an aside opens. Its numbers are not chapters ("(1/2)",
    /// "(2)") unless a chapter word inside it says so.
    Open,
    /// `)` or `]`: the aside ends and the reading before it resumes
    /// ("Chapters 8 (partial)-9").
    Close,
    /// Something no reading can name: a decimal point ("Chapter 12.5").
    Other,
    /// A link to a MANGA page: what follows cites the manga, not the novel.
    Stop,
}

/// Wikitext to plain text for the novel parser: comments, references and
/// templates dropped, links replaced by their label (a link to a manga page
/// by `\u{1}`), tags and entities folded, `<br>` kept as a newline. Lines
/// about a director's cut are dropped (Re:Zero cites its re-edit beside the
/// broadcast).
fn novel_plain_text(values: &[&str]) -> String {
    let mut t = values.join("\n");
    // Comments.
    while let Some(a) = t.find("<!--") {
        let b = t[a..].find("-->").map(|n| a + n + 3).unwrap_or(t.len());
        t.replace_range(a..b, " ");
    }
    // References, with their content.
    loop {
        let lower = t.to_ascii_lowercase();
        let Some(a) = lower.find("<ref") else { break };
        let b = match (lower[a..].find("</ref>"), lower[a..].find("/>")) {
            (Some(c), Some(s)) if s < c && !lower[a..a + s].contains('>') => a + s + 2,
            (Some(c), _) => a + c + 6,
            (None, Some(s)) => a + s + 2,
            (None, None) => t.len(),
        };
        t.replace_range(a..b, " ");
    }
    for br in ["<br />", "<br/>", "<br>", "<BR>", "<Br>"] {
        t = t.replace(br, "\n");
    }
    // Links and templates.
    let mut out = String::with_capacity(t.len());
    let mut rest = t.as_str();
    loop {
        let link = rest.find("[[");
        let tpl = rest.find("{{");
        let (pos, is_link) = match (link, tpl) {
            (Some(l), Some(p)) => if l < p { (l, true) } else { (p, false) },
            (Some(l), None) => (l, true),
            (None, Some(p)) => (p, false),
            (None, None) => break,
        };
        out.push_str(&rest[..pos]);
        let after = &rest[pos + 2..];
        let close = if is_link { "]]" } else { "}}" };
        let end = after.find(close).unwrap_or(after.len());
        if is_link {
            let inner = &after[..end];
            let mut parts = inner.splitn(2, '|');
            let target = parts.next().unwrap_or("");
            let label = parts.next();
            if target.to_ascii_lowercase().contains("manga") {
                out.push_str(" \u{1} ");
            } else if let Some(n) = label
                .map(str::trim)
                .filter(|l| !l.is_empty() && l.len() <= 3 && l.chars().all(|c| c.is_ascii_digit()))
                .filter(|_| target.to_ascii_lowercase().contains("volume"))
            {
                // A bare number labelling a volume page ("[[Re:Zero Light
                // Novel Volume 25|25]]") is that volume.
                out.push_str(" Volume ");
                out.push_str(n);
                out.push(' ');
            } else {
                out.push(' ');
                out.push_str(label.unwrap_or(target));
                out.push(' ');
            }
        } else {
            out.push(' ');
        }
        rest = after.get(end + 2..).unwrap_or("");
    }
    out.push_str(rest);
    let plain = decode_entities(&strip_tags(&out)).replace('\u{FF1A}', ":");
    plain
        .lines()
        .filter(|l| !l.to_ascii_lowercase().contains("director"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn novel_tokens(text: &str) -> Vec<NTok> {
    let mut out = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_ascii_alphabetic() {
            let mut w = String::new();
            while let Some(&d) = chars.peek() {
                if d.is_ascii_alphabetic() || d == '\'' {
                    w.push(d.to_ascii_lowercase());
                    chars.next();
                } else {
                    break;
                }
            }
            if w == "and" {
                out.push(NTok::Sep);
            } else {
                out.push(NTok::Word(w));
            }
        } else if c.is_ascii_digit() {
            let mut n = String::new();
            while let Some(&d) = chars.peek() {
                if d.is_ascii_digit() {
                    n.push(d);
                    chars.next();
                } else {
                    break;
                }
            }
            match n.parse::<u32>() {
                Ok(v) if n.len() <= 4 => out.push(NTok::Num(v)),
                // A number too long to be a chapter: nothing here can be read.
                _ => out.push(NTok::Word(n)),
            }
        } else {
            chars.next();
            match c {
                ',' | '&' | ';' | '/' | '\n' | '\u{FF0C}' | '\u{3001}' => out.push(NTok::Sep),
                // Hyphens, dashes and the wave dashes (U+FF5E, U+301C) a
                // Japanese-styled wiki writes for a range.
                '-' | '~' | '\u{2010}'..='\u{2015}' | '\u{2212}' | '\u{FF0D}' | '\u{FF5E}' | '\u{301C}' => {
                    out.push(NTok::Dash)
                }
                ':' => out.push(NTok::Colon),
                '(' | '[' | '\u{FF08}' => out.push(NTok::Open),
                ')' | ']' | '\u{FF09}' => out.push(NTok::Close),
                // A point between two digits is a decimal; anywhere else
                // ("Vol. 3", "Ch. 4") it is an abbreviation.
                '.' if matches!(out.last(), Some(NTok::Num(_))) && chars.peek().is_some_and(|d| d.is_ascii_digit()) => {
                    out.push(NTok::Other)
                }
                '\u{1}' => out.push(NTok::Stop),
                _ => {}
            }
        }
    }
    out
}

/// Words that carry nothing in a volume's text.
const NOVEL_FILLER_WORDS: &[&str] = &["original", "partial", "light", "novel", "ln", "the"];

/// Read one volume's tokens into items, or `None` when anything in them
/// cannot be named (the caller then keeps the volume alone).
fn novel_items(toks: &[NTok]) -> Option<Vec<NovelItem>> {
    const MAX_ITEMS: usize = 12;
    let mut items: Vec<NovelItem> = Vec::new();
    let mut chapter_mode = false;
    let mut in_range = false;
    // The chapter reading an open aside interrupted (None: not in one).
    let mut aside: Option<bool> = None;
    let mut i = 0;
    let push = |items: &mut Vec<NovelItem>, in_range: &mut bool, m: NovelMark| {
        if *in_range {
            if let Some(last) = items.last_mut() {
                last.to = Some(m);
            }
            *in_range = false;
        } else {
            items.push(NovelItem { from: m, to: None });
        }
    };
    while i < toks.len() {
        match &toks[i] {
            NTok::Word(w) => {
                let next = match toks.get(i + 1) {
                    Some(NTok::Word(n)) => Some(n.as_str()),
                    _ => None,
                };
                // "Side-Story" arrives as side, dash, story.
                let after_dash = match (toks.get(i + 1), toks.get(i + 2)) {
                    (Some(NTok::Dash), Some(NTok::Word(n))) => Some(n.as_str()),
                    _ => None,
                };
                let w = w.as_str();
                if matches!(w, "ch" | "chap" | "chapter" | "chapters" | "chs") {
                    chapter_mode = true;
                } else if matches!(w, "p" | "pp" | "page" | "pages") {
                    // A page reference: the number after it is no chapter.
                    chapter_mode = false;
                } else if let Some(two) = [next, after_dash].into_iter().flatten().find_map(|n| {
                    let name = format!("{w} {n}");
                    NOVEL_PARTS.contains(&name.as_str()).then_some(name)
                }) {
                    i += if next.is_some() && format!("{w} {}", next.unwrap_or("")) == two { 1 } else { 2 };
                    push(&mut items, &mut in_range, NovelMark::Part(two));
                    chapter_mode = false;
                } else if NOVEL_PARTS.contains(&w) {
                    push(&mut items, &mut in_range, NovelMark::Part(w.to_string()));
                    chapter_mode = false;
                } else if !NOVEL_FILLER_WORDS.contains(&w) {
                    return None;
                }
            }
            NTok::Num(n) => {
                if !chapter_mode || *n == 0 || *n > 500 {
                    return None;
                }
                push(&mut items, &mut in_range, NovelMark::Chapter(*n));
            }
            NTok::Dash => {
                // A dash between two marks is a range; anywhere else it is
                // decoration ("- " before a list).
                if !items.is_empty() && !in_range && items.last().is_some_and(|l| l.to.is_none()) {
                    // An aside between a mark and the dash belongs to the
                    // mark ("8 (partial)-9").
                    let prev_is_mark = matches!(
                        toks.get(i.wrapping_sub(1)),
                        Some(NTok::Num(_)) | Some(NTok::Word(_)) | Some(NTok::Close)
                    );
                    if prev_is_mark {
                        in_range = true;
                    }
                }
            }
            NTok::Sep => {
                if in_range {
                    return None; // "Ch 4-" with no end
                }
            }
            NTok::Colon => {
                // A colon after a chapter or part opens its TITLE ("Chapter
                // 11: The Final Push"): skip to the next separator. Anywhere
                // else (right after the volume) it is punctuation. A title can
                // hold a separator of its own ("Days 1, 2"), so after it only
                // a chapter word or a part name reads on.
                if !items.is_empty() {
                    while i + 1 < toks.len() && !matches!(toks[i + 1], NTok::Sep | NTok::Stop) {
                        i += 1;
                    }
                    chapter_mode = false;
                }
            }
            NTok::Open => {
                if in_range || aside.is_some() {
                    return None;
                }
                aside = Some(chapter_mode);
                chapter_mode = false;
            }
            NTok::Close => {
                if in_range {
                    return None;
                }
                if let Some(mode) = aside.take() {
                    chapter_mode = mode;
                }
            }
            NTok::Other => return None,
            NTok::Stop => break,
        }
        if items.len() > MAX_ITEMS {
            return None;
        }
        i += 1;
    }
    if in_range || aside.is_some() {
        return None;
    }
    // A range runs forward: "Ch 5-Ch 3" is a typo, not something to show.
    for it in &items {
        if let (NovelMark::Chapter(a), Some(NovelMark::Chapter(b))) = (&it.from, &it.to) {
            if b < a {
                return None;
            }
        }
    }
    Some(items)
}

/// The light-novel volumes in an episode's novel field. `None` when the
/// field is empty or names no volume (unknown: a page written before its
/// field is filled must not read as an anime original), `Some(empty)` when it
/// says the episode is an anime original.
pub(crate) fn parse_novel_field(values: &[&str]) -> Option<Vec<NovelVolume>> {
    const MAX_VOLUMES: usize = 6;
    let text = novel_plain_text(values);
    let toks = novel_tokens(&text);
    // Volume starts: "Volume N" / "Vol N" / "Vol. N", not after a manga link
    // on the same citation (the Stop token ends a citation).
    let mut starts: Vec<(usize, u32)> = Vec::new();
    for i in 0..toks.len() {
        if let (NTok::Word(w), Some(NTok::Num(n))) = (&toks[i], toks.get(i + 1)) {
            // "Volume 7.5" is a side volume, no whole-numbered one: it is not
            // read as volume 7 (its text then leaves the rest unreadable).
            if matches!(w.as_str(), "volume" | "vol")
                && (1..=200).contains(n)
                && !matches!(toks.get(i + 2), Some(NTok::Other))
            {
                starts.push((i, *n));
            }
        }
    }
    if starts.is_empty() {
        let lowered = text.trim().to_ascii_lowercase();
        let lowered = lowered.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '/');
        return matches!(lowered, "anime original" | "original" | "none" | "n/a" | "anime-original")
            .then(Vec::new);
    }
    let mut out: Vec<NovelVolume> = Vec::new();
    let add = |out: &mut Vec<NovelVolume>, volume: u32, items: Option<Vec<NovelItem>>| {
        match out.iter_mut().find(|v| v.volume == volume) {
            // Cited twice: keep both readings only when both were readable.
            Some(v) => match items {
                Some(mut more) if !v.items.is_empty() => v.items.append(&mut more),
                _ => v.items.clear(),
            },
            None => out.push(NovelVolume { volume, items: items.unwrap_or_default() }),
        }
    };
    // A range that ran on from the previous volume ("Volume 3 Ch 5-Volume 4
    // Ch 2"): this volume's chapters are only its end, so none are shown.
    let mut ran_in = false;
    for (k, &(at, volume)) in starts.iter().enumerate() {
        let end = starts.get(k + 1).map(|s| s.0).unwrap_or(toks.len());
        let seg = &toks[at + 2..end];
        let seg_end = seg.iter().position(|t| *t == NTok::Stop).unwrap_or(seg.len());
        let seg = &seg[..seg_end];
        // A list or range of volumes ("Volume 1-2", "Volume 1 & 2: Chapters
        // 3-4"): each is named, none with chapters (which one they are in
        // cannot be told).
        let mut listed: Vec<u32> = Vec::new();
        let mut j = 0;
        while let (Some(NTok::Dash | NTok::Sep), Some(NTok::Num(m))) = (seg.get(j), seg.get(j + 1)) {
            // Only a number that stands alone names a volume: "2nd half"
            // (2, nd) after a dash is a part of this one.
            if matches!(seg.get(j + 2), Some(NTok::Word(_) | NTok::Num(_) | NTok::Other)) {
                break;
            }
            let from = listed.last().copied().unwrap_or(volume);
            if !(1..=200).contains(m) {
                return None;
            }
            if seg[j] == NTok::Dash {
                // A range runs forward and stays short ("Volume 1-10" is not
                // something to list, "Volume 12-1" is a typo).
                if *m <= from || *m - from > MAX_VOLUMES as u32 {
                    return None;
                }
                listed.extend(from + 1..=*m);
            } else {
                listed.push(*m);
            }
            j += 2;
        }
        let runs_on = seg.last() == Some(&NTok::Dash) && k + 1 < starts.len();
        let items = if ran_in || !listed.is_empty() { None } else { novel_items(seg) };
        add(&mut out, volume, items);
        for m in listed {
            add(&mut out, m, None);
        }
        ran_in = runs_on;
    }
    if out.len() > MAX_VOLUMES {
        return None;
    }
    Some(out)
}

/// `join_by_air_date`, main-run episodes first, then specials (season 0)
/// against the pages left over. Cinemeta lists Re:Zero's "Break Time" shorts
/// as specials dated the same day as every season 3 and 4 episode, so in one
/// join each such day held two Aura episodes against one wiki page, no title
/// settled it, and both went unanswered (35 of 85 episodes, live 2026-12-06).
/// The wiki's episode pages are the broadcast run; a special still joins
/// when a page on its day is left for it.
fn join_main_run_first(aura: &[AuraEpisode], videos: &[EpisodeRef], wiki: &[WikiEpisode]) -> HashMap<String, usize> {
    let is_special = |i: usize| videos.get(i).and_then(|v| v.season) == Some(0);
    let main: Vec<AuraEpisode> = (0..aura.len()).filter(|&i| !is_special(i)).map(|i| aura[i].clone()).collect();
    let mut joined = join_by_air_date(&main, wiki);
    let used: std::collections::HashSet<usize> = joined.values().copied().collect();
    // A page a main-run episode could still be (dated within a day of one the
    // main join left unmatched, as two episodes on one day are) is never the
    // specials': the main join dropped it as ambiguous, not as a special's.
    let open_days: Vec<i64> = main.iter().filter(|e| !joined.contains_key(&e.id)).filter_map(|e| e.day).collect();
    let claimable = |w: &WikiEpisode| w.days.iter().any(|d| open_days.iter().any(|o| (d - o).abs() <= 1));
    let rest_idx: Vec<usize> = (0..wiki.len()).filter(|&w| !used.contains(&w) && !claimable(&wiki[w])).collect();
    let rest: Vec<WikiEpisode> = rest_idx.iter().map(|&w| wiki[w].clone()).collect();
    let specials: Vec<AuraEpisode> = (0..aura.len()).filter(|&i| is_special(i)).map(|i| aura[i].clone()).collect();
    if !specials.is_empty() && !rest.is_empty() {
        for (id, w) in join_by_air_date(&specials, &rest) {
            joined.insert(id, rest_idx[w]);
        }
    }
    joined
}

/// Reduce one episode page for the novel join.
pub(crate) fn parse_novel_page(page_title: &str, wikitext: &str, f: &NovelFields) -> WikiNovelEpisode {
    let params = template_params(wikitext);
    let key = f.field.to_ascii_lowercase();
    let values: Vec<&str> = params.iter().filter(|(k, _)| key_matches(k, &key)).map(|(_, v)| v.as_str()).collect();
    let volumes = if values.is_empty() { None } else { parse_novel_field(&values) };
    let air_key = f.airdate.to_ascii_lowercase();
    let days = params.iter().find(|(k, _)| *k == air_key).map(|(_, v)| parse_air_dates(v)).unwrap_or_default();
    WikiNovelEpisode {
        page: page_title.to_string(),
        days,
        title: episode_title_from_page(page_title),
        volumes,
    }
}

/// The page names to ask a novel wiki for. Numbered wikis: "Episode N" a
/// little past the addon's main run. Seasoned wikis: "Season S Episode NN"
/// for one season past the addon's last, each up to the addon's longest
/// season plus a few (a wiki's seasons need not be the addon's; the join is
/// by air date, so a page asked for and not there costs only a cached miss).
fn novel_page_titles(pages: EpisodePages, videos: &[EpisodeRef]) -> Vec<String> {
    let main: Vec<&EpisodeRef> = videos.iter().filter(|v| v.season.unwrap_or(1) >= 1).collect();
    if main.is_empty() {
        return Vec::new();
    }
    match pages {
        EpisodePages::Numbered => {
            let n = main.len() as u32;
            let upto = (n + (n / 10).max(5)).min(MAX_EPISODE_PAGES);
            (1..=upto).map(|n| format!("Episode {n}")).collect()
        }
        EpisodePages::Seasoned => {
            let mut counts: HashMap<i64, u32> = HashMap::new();
            for v in &main {
                *counts.entry(v.season.unwrap_or(1)).or_default() += 1;
            }
            let seasons = counts.keys().copied().max().unwrap_or(1).clamp(1, 30) + 1;
            let longest = counts.values().copied().max().unwrap_or(1).min(200) + 3;
            let mut out = Vec::new();
            for s in 1..=seasons {
                for e in 1..=longest {
                    out.push(format!("Season {s} Episode {e:02}"));
                }
            }
            out.truncate(MAX_EPISODE_PAGES as usize);
            out
        }
    }
}

pub(crate) async fn episode_novel_for(
    wiki: &Wiki,
    fields: &NovelFields,
    videos: &[EpisodeRef],
) -> Result<HashMap<String, Vec<NovelVolume>>, String> {
    let titles = novel_page_titles(fields.pages, videos);
    if titles.is_empty() {
        return Ok(HashMap::new());
    }
    // Versioned: the entry is the PARSED page, so a parser change bumps it.
    let key = |t: &str| format!("ln2:{}:{t}", wiki.host);
    let mut pages: HashMap<String, Option<WikiNovelEpisode>> = HashMap::new();
    let mut need: Vec<String> = Vec::new();
    for t in &titles {
        match cache_get::<Option<WikiNovelEpisode>>(&key(t)) {
            Some(hit) => {
                pages.insert(t.clone(), hit);
            }
            None => need.push(t.clone()),
        }
    }
    if !need.is_empty() {
        let fetched = fetch_lead_sections(wiki.host, &need).await?;
        for t in &need {
            let ep = fetched
                .get(t)
                .cloned()
                .flatten()
                .map(|(title, content)| parse_novel_page(&title, &content, fields));
            cache_put(key(t), &ep, page_ttl(ep.as_ref().map(|e| &e.days)));
            pages.insert(t.clone(), ep);
        }
    }

    // In page-name order, each landed page once.
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let wiki_eps: Vec<WikiNovelEpisode> = titles
        .iter()
        .filter_map(|t| pages.get(t).cloned().flatten())
        .filter(|e| seen.insert(e.page.clone()))
        .collect();
    let for_join: Vec<WikiEpisode> = wiki_eps
        .iter()
        .map(|e| WikiEpisode { days: e.days.clone(), title: e.title.clone(), chapters: None })
        .collect();
    let aura = aura_episodes(videos);
    let joined = join_main_run_first(&aura, videos, &for_join);
    let mut out: HashMap<String, Vec<NovelVolume>> = HashMap::new();
    for (id, w) in &joined {
        if let Some(v) = wiki_eps[*w].volumes.clone() {
            out.insert(id.clone(), v);
        }
    }
    crate::devlog!(
        info, "manga",
        "{}: {} episode pages, {} joined by air date to {} addon episodes, {} with light novel data",
        wiki.host, wiki_eps.len(), joined.len(), aura.len(), out.len()
    );
    Ok(out)
}

/// Percent-encode a MediaWiki query parameter (see `arc_art::urlencoding`).
fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // ------------------------------------------------------- MangaUpdates text

    use SourceKind::{Manga, Novel};

    fn seg(raw: &str) -> Option<(Option<f64>, Option<u32>, Option<u32>, bool, SegTag)> {
        parse_mu_segment(raw).map(|s| (s.vol, s.lo, s.hi, s.partial, s.tag))
    }

    fn s_tag(season: u32, part: Option<u32>) -> SegTag {
        SegTag::Season { season, part }
    }

    fn pt(vol: Option<f64>, chap: Option<u32>, partial: bool) -> SourcePoint {
        SourcePoint { vol, chap, partial }
    }

    #[test]
    fn mu_segments_parse_the_live_shapes() {
        // Recorded 2026-09-27 from api.mangaupdates.com.
        assert_eq!(seg("Vol 1, Chap 1 (Chap 1 adapted in EP 4)"), Some((Some(1.0), Some(1), Some(1), false, SegTag::Other)));
        assert_eq!(seg("Vol 113, Chap 1150 (As of EP 1180)"), Some((Some(113.0), Some(1150), Some(1150), false, SegTag::Other)));
        assert_eq!(seg("Vol 21, Chap 181 Page 14 (S3)"), Some((Some(21.0), Some(181), Some(181), true, s_tag(3, None))));
        assert_eq!(seg("Chap 1150-1151"), Some((None, Some(1150), Some(1151), false, SegTag::Other)));
        assert_eq!(seg("Chapter 12 - 14"), Some((None, Some(12), Some(14), false, SegTag::Other)));
        assert_eq!(seg("Ch.40"), Some((None, Some(40), Some(40), false, SegTag::Other)));
        // Recorded 2026-12-06: no space after the comma (Jigokuraku), the
        // Solo Leveling prologue, tags with parts.
        assert_eq!(seg("Vol 1,Chap 1 (S1)"), Some((Some(1.0), Some(1), Some(1), false, s_tag(1, None))));
        assert_eq!(seg("Chap 0 (S1)"), Some((None, Some(0), Some(0), false, s_tag(1, None))));
        assert_eq!(seg("Vol 12, Chap 53 (S2P1)"), Some((Some(12.0), Some(53), Some(53), false, s_tag(2, Some(1)))));
        assert_eq!(seg("Vol 6 (S1P2 + OVA)"), Some((Some(6.0), None, None, false, s_tag(1, Some(2)))));
        assert_eq!(seg("Vol 7.5 (S2)"), Some((Some(7.5), None, None, false, s_tag(2, None))));
        assert_eq!(seg("Vol 15, Chap 5 (S3P1)"), Some((Some(15.0), Some(5), Some(5), false, s_tag(3, Some(1)))));
        assert_eq!(seg("Vol 3 (Movie)").map(|s| s.4), Some(SegTag::NonSeason));
        assert_eq!(seg("Vol 3 (TYBW P1)").map(|s| s.4), Some(SegTag::Other));
        // Refused rather than guessed.
        assert_eq!(parse_mu_segment("Chap 1150.5"), None);
        assert_eq!(parse_mu_segment("Chap 10, Chap 12"), None);
        assert_eq!(parse_mu_segment("Vol 2, Vol 3"), None);
        assert_eq!(parse_mu_segment("Chap 1150 (As of EP 1180"), None);
        assert_eq!(parse_mu_segment("the whole thing"), None);
        // A manga segment needs a chapter, a novel segment a volume.
        assert_eq!(parse_mu_anime("Vol 113", "", Manga), None);
        assert_eq!(parse_mu_anime("Chap 3", "", Novel), None);
    }

    #[test]
    fn mu_trailing_notes_skips_and_abridgements_pass_others_refuse() {
        let s = parse_mu_segment("Vol 13, Chap 87 (S3) Skips Chap 62.5, 68-68.5, 78").unwrap();
        assert_eq!((s.lo, s.tag), (Some(87), s_tag(3, None)));
        assert_eq!(s.note.as_deref(), Some("Skips Chap 62.5, 68-68.5, 78"));
        assert!(!s.abridged);
        let s = parse_mu_segment("Vol 11, Chap 82 (S2) Partly skips Chap 79, Skips 80-81\n").unwrap();
        assert_eq!((s.lo, s.tag), (Some(82), s_tag(2, None)));
        let s = parse_mu_segment("Vol 9, Chap 74 (S1P2) Skips most of Chap 2-3, 16, 32").unwrap();
        assert_eq!((s.lo, s.tag), (Some(74), s_tag(1, Some(2))));
        // Abridgements are a flag, not a rejection.
        let s = parse_mu_segment("Vol 25 (S4P2) Anime abridged\n").unwrap();
        assert!(s.abridged && s.abridged_seasons.is_empty());
        assert_eq!(s.vol, Some(25.0));
        let s = parse_mu_segment("Vol 11 (S3) S2&3 abridged").unwrap();
        assert!(s.abridged);
        assert_eq!(s.abridged_seasons, vec![2, 3]);
        // Any other note voids the segment (Ghost in the Shell, a movie note).
        assert_eq!(parse_mu_segment("Vol 1, Chap 1 (Movie) Based on material from Chap 3"), None);
        assert_eq!(parse_mu_segment("Vol 2, Chap 9 (S1) Movies different from the TV run"), None);
        assert_eq!(note_seasons("s2-4 abridged"), vec![2, 3, 4]);
        assert_eq!(note_seasons("anime abridged"), Vec::<u32>::new());
    }

    #[test]
    fn mu_anime_one_piece_single_segment() {
        let a = parse_mu_anime("Vol 1, Chap 1 (Chap 1 adapted in EP 4)", "Vol 113, Chap 1150 (As of EP 1180)", Manga).unwrap();
        assert_eq!(a.chapter_fields(), (Some(1), Some(1150), false));
        assert!(a.seasons.is_empty(), "an untagged record has no seasons");
    }

    #[test]
    fn mu_anime_multi_segment_partial_end() {
        // Jujutsu Kaisen: three seasons, the last ending partway into 181.
        let a = parse_mu_anime(
            "Vol 1, Chap 1 (S1) / Vol 8, Chap 64 (S2) / Vol 16, Chap 138 (S3)",
            "Vol 8, Chap 63 (S1) / Vol 16, Chap 137 (S2) / Vol 21, Chap 181 Page 14 (S3)",
            Manga,
        )
        .unwrap();
        assert_eq!(a.chapter_fields(), (Some(1), Some(181), true));
        assert_eq!(a.seasons.len(), 3);
        assert_eq!(a.seasons[2].start, Some(pt(Some(16.0), Some(138), false)));
        assert_eq!(a.seasons[2].end, Some(pt(Some(21.0), Some(181), true)));
        assert!(a.seasons.iter().all(|s| !s.open));
    }

    #[test]
    fn mu_anime_open_segment_keeps_the_last_completed_reach() {
        // Bleach: TYBW part 4 has started (661) and has no end yet, so the
        // last recorded end (660) would understate the anime: `reach` stays
        // None, but the last completed reach and the open start are kept.
        let a = parse_mu_anime(
            "Vol 1, Chap 1 (Bleach) / Vol 55, Chap 480 (TYBW P1) / Vol 61, Chap 543 (TYBW P2) / Vol 67, Chap 610 (TYBW P3) / Vol 72, Chap 661 (TYBW P4)",
            "Vol 54, Chap 479 (Bleach) / Vol 61, Chap 542 (TYBW P1) / Vol 67, Chap 609 (TYBW P2) / Vol 72, Chap 660 (TYBW P3)",
            Manga,
        )
        .unwrap();
        assert_eq!(a.chapter_fields(), (Some(1), None, false));
        assert_eq!(a.last_reach.and_then(|p| p.chap), Some(660));
        assert_eq!(a.open_from.and_then(|p| p.chap), Some(661));
        assert_eq!(a.open_season, None);
        assert!(a.seasons.is_empty());

        // Slime (manga, live 2026-12-06): season 4 is airing.
        let a = parse_mu_anime(
            "Vol 1, Chap 1 (S1) / Vol 12, Chap 53 (S2P1) / Vol 19, Chap 87 (S3) / Vol 27, Chap 119 (S4P1)",
            "Vol 11, Chap 52 (S1) / Vol 19, Chap 86 (S2P2) / Vol 27, Chap 118 (S3)",
            Manga,
        )
        .unwrap();
        assert_eq!(a.chapter_fields(), (Some(1), None, false));
        assert_eq!(a.last_reach, Some(pt(Some(27.0), Some(118), false)));
        assert_eq!(a.open_from, Some(pt(Some(27.0), Some(119), false)));
        assert_eq!(a.open_season, Some(4));
        let s: Vec<(u32, Option<u32>, Option<u32>, bool, usize)> = a
            .seasons
            .iter()
            .map(|s| (s.season, s.start.and_then(|p| p.chap), s.end.and_then(|p| p.chap), s.open, s.parts.len()))
            .collect();
        assert_eq!(
            s,
            vec![
                (1, Some(1), Some(52), false, 1),
                (2, Some(53), Some(86), false, 2),
                (3, Some(87), Some(118), false, 1),
                (4, Some(119), None, true, 1),
            ]
        );
        assert_eq!(a.seasons[1].start.and_then(|p| p.vol), Some(12.0));
        assert_eq!(a.seasons[1].end.and_then(|p| p.vol), Some(19.0));
    }

    #[test]
    fn mu_anime_unreadable_segment_voids_the_answer() {
        assert_eq!(parse_mu_anime("Vol 1, Chap 1 / Vol 3", "Vol 5, Chap 40", Manga), None);
        assert_eq!(parse_mu_anime("", "", Manga), None);
        // A start with no end at all: the anime has begun, reach unknown.
        let a = parse_mu_anime("Vol 1, Chap 1", "", Manga).unwrap();
        assert_eq!(a.chapter_fields(), (Some(1), None, false));
        assert_eq!(a.open_from.and_then(|p| p.chap), Some(1));
    }

    #[test]
    fn mu_novels_by_volume() {
        // Apothecary Diaries (novel, live 2026-12-06).
        let a = parse_mu_anime("Vol 1 (S1) / Vol 3 (S2)", "Vol 2 (S1) / Vol 4 (S2)", Novel).unwrap();
        assert_eq!(a.chapter_fields(), (None, None, false), "a novel has no chapter fields");
        assert_eq!(a.last_reach, Some(pt(Some(4.0), None, false)));
        assert_eq!(a.open_from, None);
        assert_eq!(a.seasons.len(), 2);

        // Re:Zero: a season's first part has only a start and its last part
        // only an end; S2 starts in the volume S1 ended in; abridged S4P2.
        let a = parse_mu_anime(
            "Vol 1 (S1) / Vol 9 (S2P1) / Vol 16 (S3P1) / Vol 21 (S4P1)",
            "Vol 9 (S1) / Vol 15 (S2P2) / Vol 20 (S3P2) / Vol 25 (S4P2) Anime abridged\n",
            Novel,
        )
        .unwrap();
        assert_eq!(a.last_reach.and_then(|p| p.vol), Some(25.0));
        assert_eq!(a.open_from, None);
        assert!(a.abridged);
        let s2 = &a.seasons[1];
        assert_eq!((s2.start.and_then(|p| p.vol), s2.end.and_then(|p| p.vol), s2.open), (Some(9.0), Some(15.0), false));
        assert!(a.seasons[3].abridged && !a.seasons[2].abridged);

        // Mushoku Tensei: "S1P2 + OVA", and an end partway into a volume.
        let a = parse_mu_anime(
            "Vol 1 (S1P1) / Vol 7 (S2P1) / Vol 13 (S3P1)",
            "Vol 6 (S1P2 + OVA) / Vol 12 (S2P2) / Vol 15, Chap 5 (S3P1)",
            Novel,
        )
        .unwrap();
        assert_eq!(a.last_reach, Some(pt(Some(15.0), Some(5), true)));
        assert_eq!(a.seasons.iter().map(|s| s.parts.len()).collect::<Vec<_>>(), vec![2, 2, 1]);

        // Classroom of the Elite: a decimal volume and a note naming two seasons.
        let a = parse_mu_anime(
            "Vol 1 (S1) / Vol 4 (S2) / Vol 8 (S3)",
            "Vol 3 (S1) / Vol 7.5 (S2) / Vol 11 (S3) S2&3 abridged",
            Novel,
        )
        .unwrap();
        assert_eq!(a.seasons[1].end.and_then(|p| p.vol), Some(7.5));
        assert_eq!(a.seasons.iter().map(|s| s.abridged).collect::<Vec<_>>(), vec![false, true, true]);
    }

    #[test]
    fn seasons_refuse_inconsistent_tags() {
        // A gap (S1, S3), a part P2 with no P1, a part listed twice, a mix of
        // tagged and untagged segments: no seasons at all.
        assert!(parse_mu_anime("Chap 1 (S1) / Chap 50 (S3)", "Chap 49 (S1)", Manga).unwrap().seasons.is_empty());
        assert!(parse_mu_anime("Chap 1 (S1P2)", "Chap 49 (S1P2)", Manga).unwrap().seasons.is_empty());
        assert!(parse_mu_anime("Chap 1 (S1) / Chap 2 (S1)", "", Manga).unwrap().seasons.is_empty());
        assert!(parse_mu_anime("Chap 1 (S1) / Chap 50", "Chap 49 (S1)", Manga).unwrap().seasons.is_empty());
        // A movie segment is left out of the seasons, not a reason to drop them.
        let a = parse_mu_anime("Chap 1 (S1) / Chap 60 (Movie)", "Chap 49 (S1) / Chap 70 (Movie)", Manga).unwrap();
        assert_eq!(a.seasons.len(), 1);
    }

    fn mu_record(series_id: u64, start: &str, end: &str, latest: Option<u32>, completed: bool) -> MuSeries {
        MuSeries {
            series_id,
            title: "X".into(),
            url: Some("https://www.mangaupdates.com/series/x".into()),
            anime: Some(MuAnime { start: Some(start.into()), end: Some(end.into()) }),
            latest_chapter: latest,
            completed: Some(completed),
            authors: Vec::new(),
        }
    }

    #[test]
    fn build_series_drops_a_latest_below_the_reach() {
        let mu = mu_record(70994361491, "Vol 1, Chap 1", "Vol 54, Chap 479", Some(250), true);
        let s = build_series(&mu, Manga, None, None).expect("parses");
        assert_eq!(s.reach, Some(479));
        assert_eq!(s.latest, None, "250 is below the anime's reach, so it is not the manga's latest");
        let mu = MuSeries { latest_chapter: Some(1194), ..mu };
        assert_eq!(build_series(&mu, Manga, None, None).unwrap().latest, Some(1194));
    }

    #[test]
    fn a_finished_manga_takes_mals_chapter_count() {
        // Jigokuraku (live 2026-12-06): MangaUpdates says latest 3, completed.
        let mu = mu_record(61508275290, "Vol 1,Chap 1 (S1) / Vol 5, Chap 45 (S2)", "Vol 5, Chap 45 (S1) / Vol 10, Chap 89 (S2)", Some(3), true);
        assert_eq!(build_series(&mu, Manga, None, None).unwrap().latest, None);
        let brief = crate::tenrai::MangaBrief {
            kind: Some("Manga".into()),
            status: Some("Finished".into()),
            chapters: Some(128),
            volumes: Some(13),
            year: Some(2018),
            authors: vec!["Kaku, Yuuji".into()],
        };
        let s = build_series(&mu, Manga, Some(&brief), None).unwrap();
        assert_eq!((s.reach, s.latest, s.completed), (Some(89), Some(128), true));
        // Slime: MangaUpdates' 106 is below the anime's 118, so no latest.
        let mu = mu_record(
            270105846,
            "Vol 1, Chap 1 (S1) / Vol 12, Chap 53 (S2P1) / Vol 19, Chap 87 (S3) / Vol 27, Chap 119 (S4P1)",
            "Vol 11, Chap 52 (S1) / Vol 19, Chap 86 (S2P2) / Vol 27, Chap 118 (S3)",
            Some(106),
            false,
        );
        let s = build_series(&mu, Manga, None, None).unwrap();
        assert_eq!((s.reach, s.latest, s.open_season), (None, None, Some(4)));
        assert_eq!(s.last_reach.and_then(|p| p.chap), Some(118));
        assert_eq!(s.open_from.and_then(|p| p.chap), Some(119));
    }

    fn hit(id: u64, title: &str, hit_title: Option<&str>, kind: &str, year: &str) -> MuHit {
        MuHit {
            record: MuRecord {
                series_id: id,
                title: title.into(),
                kind: Some(kind.into()),
                year: Some(year.into()),
            },
            hit_title: hit_title.map(str::to_string),
        }
    }

    fn pick(hits: &[MuHit], queries: &[&str], anime_year: Option<u32>, want: SourceKind, authors: &[(u64, &[&str])], mal_authors: &[&str], year: Option<u32>, require: bool) -> Option<u64> {
        let q: Vec<String> = queries.iter().map(|s| s.to_string()).collect();
        let cands: Vec<Cand> = title_candidates(hits, &q, anime_year, want)
            .into_iter()
            .map(|(id, y)| Cand {
                id,
                year: y,
                authors: authors.iter().find(|(a, _)| *a == id).map(|(_, n)| n.iter().map(|s| s.to_string()).collect()),
            })
            .collect();
        let mal: Vec<String> = mal_authors.iter().map(|s| s.to_string()).collect();
        choose_series(&cands, &mal, year, require)
    }

    #[test]
    fn pick_requires_an_exact_title_and_never_takes_the_earliest_of_several() {
        let hits = vec![
            hit(1, "One Piece dj - Short Piece", None, "Doujinshi", "2009"),
            hit(2, "Odekake One Piece", None, "Manga", "2015"),
            hit(3, "One Piece", Some("One Piece"), "Manga", "1997"),
            hit(4, "One Piece Color Walk", None, "Artbook", "2001"),
        ];
        assert_eq!(pick(&hits, &["One Piece"], Some(1999), Manga, &[], &[], None, false), Some(3));
        // Matched through an alternate title.
        let hits = vec![hit(9, "Kimetsu no Yaiba", Some("Demon Slayer: Kimetsu no Yaiba"), "Manga", "2016")];
        assert_eq!(pick(&hits, &["Demon Slayer: Kimetsu no Yaiba"], Some(2019), Manga, &[], &[], None, false), Some(9));
        // A manga dated after the anime is not its source.
        assert_eq!(pick(&hits, &["Kimetsu no Yaiba"], Some(2010), Manga, &[], &[], None, false), None);
        // Two exact matches, nothing else known: none (not the earliest).
        let hits = vec![hit(5, "Monster", None, "Manga", "1994"), hit(6, "Monster", None, "Manga", "1998")];
        assert_eq!(pick(&hits, &["Monster"], None, Manga, &[], &[], None, false), None);
        // ... unless the source's first year settles it.
        assert_eq!(pick(&hits, &["Monster"], None, Manga, &[], &[], Some(1994), false), Some(5));
        // Only a similar title: none.
        let hits = vec![hit(7, "Bleach Unmasked", None, "Manga", "2011")];
        assert_eq!(pick(&hits, &["Bleach"], None, Manga, &[], &[], None, false), None);
    }

    #[test]
    fn jigokuraku_is_settled_by_the_author() {
        // Live search for "Jigokuraku", 2026-12-06 (first four hits). MAL
        // 46569 (Hell's Paradise) names its source "Jigokuraku" by
        // "Kaku, Yuuji"; MangaUpdates' plain "Jigokuraku" is MORISU
        // Hiroshi's 2005 manga, which the old earliest-exact rule picked.
        let hits = vec![
            hit(10294535868, "Jigokuraku", Some("Jigokuraku"), "Manga", "2005"),
            hit(76554797640, "Jigokuraku (Oohashi)", Some("Jigokuraku (Oohashi)"), "Manga", "2020"),
            hit(55431132229, "Jigokuraku Mandara", Some("Jigokuraku Mandara"), "Manga", "2011"),
            hit(61508275290, "Jigokuraku (KAKU Yuuji)", Some("Jigokuraku (KAKU Yuuji)"), "Manga", "2018"),
        ];
        let q: Vec<String> = vec!["Jigokuraku".into()];
        let ids: Vec<u64> = title_candidates(&hits, &q, Some(2023), Manga).into_iter().map(|c| c.0).collect();
        assert_eq!(ids, vec![10294535868, 76554797640, 61508275290], "the parenthetical is dropped before comparing");
        let authors: &[(u64, &[&str])] = &[
            (10294535868, &["MORISU Hiroshi", "HANAKOJI Yumi"]),
            (76554797640, &["OOHASHI Kaoru"]),
            (61508275290, &["KAKU Yuuji", "KAKU Yuuji"]),
        ];
        assert_eq!(
            pick(&hits, &["Jigokuraku"], Some(2023), Manga, authors, &["Kaku, Yuuji"], Some(2018), false),
            Some(61508275290)
        );
        // Without the author the three cannot be told apart by title.
        assert_eq!(pick(&hits, &["Jigokuraku"], Some(2023), Manga, &[], &[], None, false), None);
        // A lone exact title whose author is someone else is refused.
        let lone = vec![hit(10294535868, "Jigokuraku", None, "Manga", "2005")];
        assert_eq!(pick(&lone, &["Jigokuraku"], Some(2023), Manga, authors, &["Kaku, Yuuji"], Some(2018), false), None);
    }

    #[test]
    fn author_names_fold_across_sites() {
        assert!(authors_match(&["Kaku, Yuuji".into()], &["KAKU Yuuji".into()]));
        assert!(authors_match(&["Oda, Eiichirou".into()], &["ODA Eiichiro".into()]));
        assert!(authors_match(&["Hyuuga, Natsu".into()], &["SHINO Touko".into(), "HYUUGA Natsu".into()]));
        assert!(!authors_match(&["Kaku, Yuuji".into()], &["MORISU Hiroshi".into()]));
        assert!(!authors_match(&["Kaku, Yuuji".into()], &["Kaku Yuuta".into()]));
    }

    #[test]
    fn novels_only_match_novel_records_and_a_side_novel_needs_its_author() {
        // Live type-filtered search, 2026-12-06.
        let hits = vec![
            hit(15124812002, "Kusuriya no Hitorigoto", None, "Manga", "2017"),
            hit(78134994925, "Kusuriya no Hitorigoto (Novel)", None, "Novel", "2011"),
            hit(65911780085, "Kusuriya no Hitorigoto: Maomao no Koukyuu Nazotoki Techou", None, "Manga", "2017"),
        ];
        let q: Vec<String> = vec!["Kusuriya no Hitorigoto".into()];
        assert_eq!(title_candidates(&hits, &q, Some(2023), Novel), vec![(78134994925, Some(2011))]);
        let authors: &[(u64, &[&str])] = &[(78134994925, &["HYUUGA Natsu", "SHINO Touko"])];
        assert_eq!(
            pick(&hits, &["Kusuriya no Hitorigoto"], Some(2023), Novel, authors, &["Hyuuga, Natsu", "Shino, Touko"], Some(2014), false),
            Some(78134994925)
        );
        // Slime: a novel looked up NEXT TO the manga must share the manga's author.
        let hits = vec![
            hit(52148786668, "Tensei Shitara Kyuuketsuki-san Datta Ken (Novel)", None, "Novel", "2016"),
            hit(56937377860, "Tensei Shitara Slime datta Ken (Novel)", None, "Novel", "2013"),
        ];
        let authors: &[(u64, &[&str])] = &[(56937377860, &["Fuse", "Mitz Vah"])];
        assert_eq!(pick(&hits, &["Tensei Shitara Slime datta Ken"], Some(2018), Novel, authors, &["Fuse"], None, true), Some(56937377860));
        assert_eq!(pick(&hits, &["Tensei Shitara Slime datta Ken"], Some(2018), Novel, &[], &[], None, true), None);
    }

    #[test]
    fn source_classes() {
        assert_eq!(source_class(Some("Manga")), SourceClass::Manga);
        assert_eq!(source_class(Some("Web manga")), SourceClass::Manga);
        assert_eq!(source_class(Some("Light novel")), SourceClass::Novel);
        assert_eq!(source_class(Some("Web novel")), SourceClass::Novel);
        assert_eq!(source_class(Some("Visual novel")), SourceClass::Other);
        assert_eq!(source_class(Some("Original")), SourceClass::Other);
        assert_eq!(source_class(None), SourceClass::Unknown);
    }

    // ------------------------------------------------------- season join

    use super::MalAiring::{Airing, Finished, NotYetAired};

    /// Fribb main-run cours (season, offset), recorded from the live
    /// anime-list-full.json on 2026-11-29.
    fn cours(rows: &[(u32, u32)]) -> Vec<CourRow> {
        rows.iter().map(|&(season, offset)| CourRow { season, offset }).collect()
    }

    fn joined(a: &[AuraSeasonSource]) -> Vec<(u32, bool, u32, u32)> {
        a.iter().map(|s| (s.season, s.open, s.parts_recorded, s.parts_total)).collect()
    }

    fn slime_manga() -> Vec<SourceSeason> {
        parse_mu_anime(
            "Vol 1, Chap 1 (S1) / Vol 12, Chap 53 (S2P1) / Vol 19, Chap 87 (S3) / Vol 27, Chap 119 (S4P1)",
            "Vol 11, Chap 52 (S1) / Vol 19, Chap 86 (S2P2) / Vol 27, Chap 118 (S3)",
            Manga,
        )
        .unwrap()
        .seasons
    }

    #[test]
    fn join_slime_split_second_season() {
        // tt9054364: 37430 S1, 39551 S2, 41487 S2 from episode 13, 53580 S3,
        // 59970 S4 (season 0 OVA / ONA rows are not main-run seasons).
        let fribb = cours(&[(1, 0), (2, 0), (2, 12), (3, 0), (4, 0), (0, 1), (0, 9)]);
        let aura = [(1, 24), (2, 24), (3, 24), (4, 6)];
        let j = join_aura_seasons(&slime_manga(), &fribb, &aura, true, None);
        assert_eq!(joined(&j), vec![(1, false, 1, 1), (2, false, 2, 2), (3, false, 1, 1), (4, true, 1, 1)]);
        assert_eq!((j[1].start.and_then(|p| p.chap), j[1].end.and_then(|p| p.chap)), (Some(53), Some(86)));
        assert_eq!((j[3].start.and_then(|p| p.chap), j[3].end), (Some(119), None));

        // An addon that files Season 2 Part 2 as its own season 3 has a
        // 12-episode season 2: Fribb's second cour (from episode 13) is not
        // in it, so season 2 and everything after it is refused. That is
        // five seasons to Fribb's four: with Fribb's newest season still
        // airing (or its status unknown) nothing joins at all.
        let aura = [(1, 24), (2, 12), (3, 12), (4, 24), (5, 6)];
        let j = join_aura_seasons(&slime_manga(), &fribb, &aura, true, Some(Finished));
        assert_eq!(joined(&j), vec![(1, false, 1, 1)]);
        assert!(join_aura_seasons(&slime_manga(), &fribb, &aura, true, Some(Airing)).is_empty());
        assert!(join_aura_seasons(&slime_manga(), &fribb, &aura, true, None).is_empty());
    }

    #[test]
    fn join_apothecary_three_aura_seasons_two_recorded() {
        // tt26743760: 54492 S1, 58514 S2, 61987 S3, 62841 S4 (announced).
        let mu = parse_mu_anime("Vol 1 (S1) / Vol 3 (S2)", "Vol 2 (S1) / Vol 4 (S2)", Novel).unwrap().seasons;
        let fribb = cours(&[(1, 0), (2, 0), (3, 0), (4, 0)]);
        let j = join_aura_seasons(&mu, &fribb, &[(1, 24), (2, 24), (3, 12)], true, Some(NotYetAired));
        assert_eq!(joined(&j), vec![(1, false, 1, 1), (2, false, 1, 1)]);
        assert_eq!(j[1].end.and_then(|p| p.vol), Some(4.0));
        // Season 3 has no MangaUpdates season: no line, never season 2's.
        assert!(j.iter().all(|s| s.season != 3));
    }

    #[test]
    fn join_mushoku_tensei_split_first_season() {
        // tt13293588: 39535 S1, 45576 S1 from episode 12, 51179 S2, 55888 S2
        // from episode 13, 59193 S3.
        let mu = parse_mu_anime(
            "Vol 1 (S1P1) / Vol 7 (S2P1) / Vol 13 (S3P1)",
            "Vol 6 (S1P2 + OVA) / Vol 12 (S2P2) / Vol 15, Chap 5 (S3P1)",
            Novel,
        )
        .unwrap()
        .seasons;
        let fribb = cours(&[(1, 0), (1, 11), (2, 0), (2, 12), (3, 0)]);
        let j = join_aura_seasons(&mu, &fribb, &[(1, 23), (2, 25), (3, 12)], true, None);
        assert_eq!(joined(&j), vec![(1, false, 2, 2), (2, false, 2, 2), (3, false, 1, 1)]);
        assert_eq!((j[0].start.and_then(|p| p.vol), j[0].end.and_then(|p| p.vol)), (Some(1.0), Some(6.0)));
        // Season 3 part 2 airing: Fribb gains a second cour MangaUpdates has
        // not recorded. The latest season joins, marked open.
        let fribb = cours(&[(1, 0), (1, 11), (2, 0), (2, 12), (3, 0), (3, 12)]);
        let j = join_aura_seasons(&mu, &fribb, &[(1, 23), (2, 25), (3, 16)], true, None);
        assert_eq!(joined(&j)[2], (3, true, 1, 2));
        // An addon that splits season 1's cours into seasons 1 and 2 has an
        // 11-episode season 1, and four seasons to Fribb's three.
        let fribb = cours(&[(1, 0), (1, 11), (2, 0), (2, 12), (3, 0)]);
        assert!(join_aura_seasons(&mu, &fribb, &[(1, 11), (2, 12), (3, 13), (4, 12), (5, 12)], true, None).is_empty());
    }

    #[test]
    fn join_untagged_finished_season_never_short() {
        // MangaUpdates records season 2 as one untagged part with an end;
        // MAL / Fribb splits it into two cours. An untagged season never
        // gains a P2, so it is not "still recording": season 2 is refused.
        let mu = parse_mu_anime(
            "Vol 1, Chap 1 (S1) / Vol 12, Chap 53 (S2)",
            "Vol 11, Chap 52 (S1) / Vol 19, Chap 86 (S2)",
            Manga,
        )
        .unwrap()
        .seasons;
        let fribb = cours(&[(1, 0), (2, 0), (2, 12)]);
        let aura = [(1, 24), (2, 24)];
        let j = join_aura_seasons(&mu, &fribb, &aura, true, None);
        assert_eq!(joined(&j), vec![(1, false, 1, 1)]);

        // The same season with no end yet is still open: it joins short.
        let mu = parse_mu_anime("Vol 1, Chap 1 (S1) / Vol 12, Chap 53 (S2)", "Vol 11, Chap 52 (S1)", Manga)
            .unwrap()
            .seasons;
        let j = join_aura_seasons(&mu, &fribb, &aura, true, None);
        assert_eq!(joined(&j), vec![(1, false, 1, 1), (2, true, 1, 2)]);
    }

    #[test]
    fn join_hells_paradise_and_refusals() {
        // tt13911284: 46569 S1, 55825 S2.
        let mu = parse_mu_anime(
            "Vol 1,Chap 1 (S1) / Vol 5, Chap 45 (S2)",
            "Vol 5, Chap 45 (S1) / Vol 10, Chap 89 (S2)",
            Manga,
        )
        .unwrap()
        .seasons;
        let fribb = cours(&[(1, 0), (2, 0)]);
        let j = join_aura_seasons(&mu, &fribb, &[(1, 13), (2, 13)], true, None);
        assert_eq!(joined(&j), vec![(1, false, 1, 1), (2, false, 1, 1)]);
        assert_eq!((j[1].start.and_then(|p| p.chap), j[1].end.and_then(|p| p.chap)), (Some(45), Some(89)));

        // Absolute numbering (One Piece style: one Fribb row, many addon
        // seasons): nothing.
        assert!(join_aura_seasons(&mu, &cours(&[(1, 0)]), &[(1, 8), (2, 22), (3, 17), (4, 13)], true, None).is_empty());
        // A gap in Aura's seasons, or in Fribb's: nothing.
        assert!(join_aura_seasons(&mu, &fribb, &[(1, 13), (3, 13)], true, None).is_empty());
        assert!(join_aura_seasons(&mu, &cours(&[(1, 0), (3, 0)]), &[(1, 13), (2, 13)], true, None).is_empty());
        // No Fribb rows (map not loaded, or the show is not in it): nothing.
        assert!(join_aura_seasons(&mu, &[], &[(1, 13), (2, 13)], true, None).is_empty());
        // Re:Zero: MangaUpdates splits season 3 into two parts MAL lists as
        // one entry. Seasons 1 and 2 join; 3 and 4 are refused (the known
        // conservative miss).
        let rz = parse_mu_anime(
            "Vol 1 (S1) / Vol 9 (S2P1) / Vol 16 (S3P1) / Vol 21 (S4P1)",
            "Vol 9 (S1) / Vol 15 (S2P2) / Vol 20 (S3P2) / Vol 25 (S4P2) Anime abridged\n",
            Novel,
        )
        .unwrap()
        .seasons;
        let j = join_aura_seasons(&rz, &cours(&[(1, 0), (2, 0), (2, 13), (3, 0), (4, 0)]), &[(1, 25), (2, 25), (3, 16), (4, 12)], true, None);
        assert_eq!(joined(&j), vec![(1, false, 1, 1), (2, false, 2, 2)]);
    }

    #[test]
    fn join_refuses_a_one_season_mismatch_that_is_not_a_new_or_announced_season() {
        let mu = parse_mu_anime(
            "Vol 1,Chap 1 (S1) / Vol 5, Chap 45 (S2)",
            "Vol 5, Chap 45 (S1) / Vol 10, Chap 89 (S2)",
            Manga,
        )
        .unwrap()
        .seasons;
        let fribb = cours(&[(1, 0), (2, 0)]);
        // The addon splits season 1 into two seasons: three to Fribb's two,
        // and the third is old. Nothing joins.
        assert!(join_aura_seasons(&mu, &fribb, &[(1, 6), (2, 7), (3, 13)], false, Some(Finished)).is_empty());
        // A new season airing now that Fribb does not list yet: the two
        // mapped seasons still join.
        let j = join_aura_seasons(&mu, &fribb, &[(1, 13), (2, 13), (3, 4)], true, Some(Finished));
        assert_eq!(joined(&j), vec![(1, false, 1, 1), (2, false, 1, 1)]);
        // The addon merges both seasons into one while MangaUpdates records
        // two: nothing.
        assert!(join_aura_seasons(&mu, &fribb, &[(1, 26)], true, Some(NotYetAired)).is_empty());
    }

    #[test]
    fn join_one_season_difference_follows_fribb_newest_status() {
        let mu = parse_mu_anime(
            "Vol 1,Chap 1 (S1) / Vol 5, Chap 45 (S2)",
            "Vol 5, Chap 45 (S1) / Vol 10, Chap 89 (S2)",
            Manga,
        )
        .unwrap()
        .seasons;
        // Aura one season ahead with a recent newest season. If Fribb's newest
        // season is still airing, Aura's extra season is that one numbered
        // later by a split of an older season: nothing joins.
        let fribb = cours(&[(1, 0), (2, 0)]);
        let aura = [(1, 6), (2, 7), (3, 13)];
        assert!(join_aura_seasons(&mu, &fribb, &aura, true, Some(Airing)).is_empty());
        assert!(join_aura_seasons(&mu, &fribb, &aura, true, None).is_empty());
        // Fribb's newest season has finished: Aura's extra season is new.
        let j = join_aura_seasons(&mu, &fribb, &aura, true, Some(Finished));
        assert_eq!(joined(&j), vec![(1, false, 1, 1), (2, false, 1, 1)]);

        // Fribb one season ahead and MangaUpdates no further than Aura. If
        // Fribb's newest season has aired, the addon merged two seasons:
        // nothing joins.
        let fribb = cours(&[(1, 0), (2, 0), (3, 0)]);
        let aura = [(1, 26), (2, 12)];
        assert!(join_aura_seasons(&mu, &fribb, &aura, true, Some(Airing)).is_empty());
        assert!(join_aura_seasons(&mu, &fribb, &aura, true, Some(Finished)).is_empty());
        assert!(join_aura_seasons(&mu, &fribb, &aura, true, None).is_empty());
        // An announced season (Apothecary-style): the mapped seasons join.
        let j = join_aura_seasons(&mu, &fribb, &aura, true, Some(NotYetAired));
        assert_eq!(joined(&j), vec![(1, false, 1, 1), (2, false, 1, 1)]);
    }

    #[test]
    fn mal_airing_status_text() {
        assert_eq!(MalAiring::from_mal("Finished Airing"), Some(Finished));
        assert_eq!(MalAiring::from_mal("Currently Airing"), Some(Airing));
        assert_eq!(MalAiring::from_mal("Not yet aired"), Some(NotYetAired));
        assert_eq!(MalAiring::from_mal(""), None);
    }

    // ------------------------------------------------------- rendered infobox

    /// Trimmed from the live `action=parse&page=Egghead_Arc&section=0` HTML.
    const EGGHEAD_HTML: &str = r#"<section class="pi-item pi-group pi-border-color">
<h2 class="pi-item pi-header"> Arc Statistics</h2>
<div class="pi-item pi-data pi-item-spacing pi-border-color" data-source="vol">
	<h3 class="pi-data-label pi-secondary-font">Volumes</h3>
	<div class="pi-data-value pi-font">105-111, 7 volumes</div>
</div>
<div class="pi-item pi-data pi-item-spacing pi-border-color" data-source="chapter">
	<h3 class="pi-data-label pi-secondary-font">Manga Chapters:</h3>
	<div class="pi-data-value pi-font">1058-1125, 68 chapters</div>
</div>
<div class="pi-item pi-data pi-item-spacing pi-border-color" data-source="episode">
	<h3 class="pi-data-label pi-secondary-font">Anime Episodes:</h3>
	<div class="pi-data-value pi-font">1086-1155, 70 episodes</div>
</div>"#;

    #[test]
    fn infobox_one_piece_arc() {
        assert_eq!(parse_infobox_chapters(EGGHEAD_HTML), Some(ChapterRange { start: 1058, end: 1125 }));
    }

    #[test]
    fn infobox_label_variants_and_open_ranges() {
        // Jujutsu Kaisen and Demon Slayer label the item just "Manga".
        let jjk = r#"<div class="pi-item pi-data" data-source="kanji"><h3 class="pi-data-label">Kanji</h3><div class="pi-data-value pi-font">x</div></div>
<div class="pi-item pi-data" data-source="chapters"><h3 class="pi-data-label">Manga</h3><div class="pi-data-value pi-font"> Chapter 79 - 137</div></div>
<div class="pi-item pi-data" data-source="episodes"><h3 class="pi-data-label">Anime</h3><div class="pi-data-value pi-font"> Episode 30 - 47</div></div>"#;
        assert_eq!(parse_infobox_chapters(jjk), Some(ChapterRange { start: 79, end: 137 }));
        // Hunter x Hunter.
        let hxh = r#"<div class="pi-item pi-data" data-source="chapters"><h3 class="pi-data-label">Manga Chapters</h3><div class="pi-data-value pi-font">Chapters 186 &#8211; 318</div></div>"#;
        assert_eq!(parse_infobox_chapters(hxh), Some(ChapterRange { start: 186, end: 318 }));
        // An arc still running has no end: nothing, never "1126-1126".
        let open = r#"<div class="pi-item pi-data" data-source="chapter"><h3 class="pi-data-label">Manga Chapters:</h3><div class="pi-data-value pi-font">1126-present</div></div>"#;
        assert_eq!(parse_infobox_chapters(open), None);
        let tba = r#"<div class="pi-item pi-data" data-source="chapters"><h3 class="pi-data-label">Manga</h3><div class="pi-data-value pi-font">Chapter 138 - TBA</div></div>"#;
        assert_eq!(parse_infobox_chapters(tba), None);
        // Episodes alone are not chapters.
        let eps = r#"<div class="pi-item pi-data" data-source="episode"><h3 class="pi-data-label">Anime Episodes:</h3><div class="pi-data-value pi-font">1-61</div></div>"#;
        assert_eq!(parse_infobox_chapters(eps), None);
    }

    #[test]
    fn a_combined_or_partial_name_never_takes_one_arcs_range() {
        // Live matches from One Piece's groupings (2026-09-27).
        assert!(names_one_arc("Alabasta", "Arabasta Arc"));
        assert!(names_one_arc("Skypia Arc", "Skypiea Arc"));
        assert!(names_one_arc("Fishman Island", "Fish-Man Island Arc"));
        assert!(names_one_arc("Sky Island Saga", "Sky Island Saga"));
        assert!(!names_one_arc("Water 7 & Enies Lobby Arc", "Enies Lobby Arc"));
        assert!(!names_one_arc("Zou & Whole Cake Island Arc", "Whole Cake Island Arc"));
        assert!(!names_one_arc("Amazon Lily, Impel Down & Marine Ford Arc", "Impel Down Arc"));
        assert!(!names_one_arc("Hidden Inventory / Premature Death", "Hidden Inventory Arc"));
        assert!(!names_one_arc("Wano Kuni Arc (Onigashima)", "Wano Country Arc"));
    }

    // ------------------------------------------------------- episode pages

    const BLEACH_FIELDS: EpisodeFields = EpisodeFields { chapters: "chapters", airdate: "japair", title: None };
    const JJK_FIELDS: EpisodeFields = EpisodeFields { chapters: "adapted from", airdate: "jp air date", title: Some("ep title") };

    #[test]
    fn bleach_episode_page() {
        // Live "Episode 406" -> "MY LAST WORDS (episode)", lead section.
        let text = "{{Template:Bleach Wiki:Episode Template\n|title           = {{PAGENAME}}\n|episodenumber   = 406\n|chapters        = [[Chapter 635]] (pages 2-3),<br>[[Chapter 654]] (pages 6-14),<br>[[Chapter 659]] (pages 7-10),<br>[[Chapter 660]],<br>[[Chapter 661]] (pages 1-10),<br>[[Chapter 674]] (pages 16-17)\n|japair          = December 28, 2024\n|engair          = December 28, 2024\n}}";
        let ep = parse_episode_page("MY LAST WORDS (episode)", text, &BLEACH_FIELDS);
        assert_eq!(ep.chapters, Some(vec![635, 654, 659, 660, 661, 674]));
        assert_eq!(ep.days, vec![parse_date_text("2024-12-28").unwrap()]);
        assert_eq!(ep.title, "MY LAST WORDS");
        // Live "Episode 168": a filler, whose field literally says None.
        let text = "|episodenumber   = 168\n|chapters        =  None\n|japair          = April 23, 2008\n";
        let ep = parse_episode_page("The New Captain Appears!", text, &BLEACH_FIELDS);
        assert_eq!(ep.chapters, Some(vec![]));
    }

    #[test]
    fn jjk_episode_page() {
        // Live "Episode 1": two dates (early screening, then broadcast).
        let text = "{{Episode Infobox\n|season number = 1\n|ep number = 1\n|ep title = Ryomen Sukuna\n|jp air date = September 19, 2020 {{Sub|(Early Screening)}}<br>October 3, 2020\n|us air date = November 20, 2020\n|adapted from = [[Chapter 2]] (p. 2 - 3)<br>[[Chapter 1]]\n}}";
        let ep = parse_episode_page("Episode 1", text, &JJK_FIELDS);
        assert_eq!(ep.chapters, Some(vec![1, 2]));
        assert_eq!(ep.title, "Ryomen Sukuna");
        assert_eq!(
            ep.days,
            vec![parse_date_text("2020-09-19").unwrap(), parse_date_text("2020-10-03").unwrap()]
        );
        // Live "Episode 48": ISO date.
        let text = "|jp air date = 2026-01-09\n|adapted from = [[Chapter 138]] (pp. 1 - 12, 14 - 19)<br/>[[Chapter 139]]<br/>[[Chapter 140]]<br/>[[Chapter 141]] (p. 1 - 15)\n";
        let ep = parse_episode_page("Episode 48", text, &JJK_FIELDS);
        assert_eq!(ep.chapters, Some(vec![138, 139, 140, 141]));
        assert_eq!(ep.title, "");
    }

    #[test]
    fn other_wiki_field_shapes() {
        // Hunter x Hunter: numbered continuation fields, <sup> ordinals.
        let hxh = EpisodeFields { chapters: "Adapted", airdate: "Air Date", title: None };
        let text = "|Air Date = October 2<sup>nd</sup>, 2011\n|English Air Date = April 16<sup>th</sup>, 2016\n|Adapted = [[Chapter 1]] (pages 1-6,24-34)\n|Adapted 2 = [[Chapter 2]]\n";
        let ep = parse_episode_page("Episode 1 (2011)", text, &hxh);
        assert_eq!(ep.chapters, Some(vec![1, 2]));
        assert_eq!(ep.days, vec![parse_date_text("2011-10-02").unwrap()]);
        assert_eq!(ep.title, "");
        // Black Clover: dub dates on further lines are not broadcasts.
        let bc = EpisodeFields { chapters: "chapter", airdate: "airdate", title: None };
        let text = "|airdate= December 5, 2017<br />December 24, 2017 (Simuldub)<br />February 17, 2018 (Toonami)\n|chapter= [[Chapter 7]]<br />[[Chapter 8]]<br />[[Chapter 9]]\n";
        let ep = parse_episode_page("Episode 10", text, &bc);
        assert_eq!(ep.days, vec![parse_date_text("2017-12-05").unwrap()]);
        assert_eq!(ep.chapters, Some(vec![7, 8, 9]));
        // Chainsaw Man: the <small> note carries a second, yearless date.
        assert_eq!(
            parse_air_dates("October 11, 2022 <small>(Oct 12, at 00:00)</small>"),
            vec![parse_date_text("2022-10-11").unwrap()]
        );
        // Piped links and non-chapter links.
        assert_eq!(parse_chapter_field(&["[[Chapter 29]], [[Chapter 30|30]], [[Chapter 31|31]] (p.1-18)"]), Some(vec![29, 30, 31]));
        assert_eq!(parse_chapter_field(&["[[Short Mission 4]]<br>[[Chapter 15]]"]), Some(vec![15]));
        // Bare numbers and ranges (JoJo shape).
        assert_eq!(parse_chapter_field(&["1-5"]), Some(vec![1, 2, 3, 4, 5]));
        // Text that is not chapters is unknown, not "anime original".
        assert_eq!(parse_chapter_field(&["[[Response]]"]), None);
        assert_eq!(parse_chapter_field(&["N/A"]), Some(vec![]));
        // No field at all is unknown.
        let ep = parse_episode_page("X", "|japair = April 23, 2008\n", &BLEACH_FIELDS);
        assert_eq!(ep.chapters, None);
    }

    #[test]
    fn date_text_shapes() {
        let d = |s: &str| parse_date_text(s);
        assert_eq!(d("October 3, 2020"), d("2020-10-03"));
        assert_eq!(d("3 October 2020"), d("2020-10-03"));
        assert_eq!(d("Oct. 3, 2020"), d("2020-10-03"));
        assert_eq!(d("Sept 3, 2020"), d("2020-09-03"));
        assert!(d("2020-10-03").is_some());
        assert_eq!(d("TBA"), None);
        assert_eq!(d("Oct 12, at 00:00"), None);
        assert!(month_number("ma").is_none());
    }

    // ------------------------------------------------------- the join

    fn day(s: &str) -> i64 {
        crate::arc_align::parse_day(s).unwrap()
    }

    fn aura(id: &str, date: &str, title: &str) -> AuraEpisode {
        AuraEpisode { id: id.into(), day: Some(day(date)), title: title.into() }
    }

    fn wiki(date: &str, title: &str, chapters: &[u32]) -> WikiEpisode {
        WikiEpisode { days: vec![day(date)], title: title.into(), chapters: Some(chapters.to_vec()) }
    }

    #[test]
    fn join_is_by_date_not_number_across_a_promoted_special() {
        // The One Piece shape: the wiki numbers the crossover special INTO the
        // main run (its 590), the addon files it as a special (S0E39), so from
        // there on the addon's N is the wiki's N+1. A number join would be off
        // by one for every later episode; the date join is not.
        let wiki_eps = vec![
            wiki("2013-03-24", "Luffy vs Caesar", &[680]),         // wiki 589
            wiki("2013-04-07", "Toriko Crossover", &[]),           // wiki 590 (special)
            wiki("2013-04-14", "The Return to Punk Hazard", &[681]), // wiki 591
            wiki("2013-04-21", "Caesar's Trap", &[682]),           // wiki 592
        ];
        let aura_eps = vec![
            aura("op:1:589", "2013-03-24", "Luffy vs Caesar"),
            aura("op:1:590", "2013-04-14", "The Return to Punk Hazard"),
            aura("op:1:591", "2013-04-21", "Caesar's Trap"),
            aura("op:0:39", "2013-04-07", "Dream Crossover"),
        ];
        let m = join_by_air_date(&aura_eps, &wiki_eps);
        assert_eq!(m.get("op:1:589"), Some(&0));
        assert_eq!(m.get("op:1:590"), Some(&2), "addon 590 is wiki 591");
        assert_eq!(m.get("op:1:591"), Some(&3));
        assert_eq!(m.get("op:0:39"), Some(&1), "the special joins its own page by date");
    }

    #[test]
    fn join_settles_a_shared_air_date_by_title_or_drops_it() {
        // Two episodes on one day (Jujutsu Kaisen's season 3 premiere shape).
        let wiki_eps = vec![
            wiki("2026-01-09", "Execution", &[138, 139]),
            wiki("2026-01-09", "Perfect Preparation", &[140, 141]),
            wiki("2026-01-16", "Culling Game", &[144]),
        ];
        let aura_eps = vec![
            aura("jjk:3:1", "2026-01-09", "Execution"),
            aura("jjk:3:2", "2026-01-09", "Perfect Preparation"),
            aura("jjk:3:3", "2026-01-16", "The Culling Game"),
        ];
        let m = join_by_air_date(&aura_eps, &wiki_eps);
        assert_eq!(m.get("jjk:3:1"), Some(&0));
        assert_eq!(m.get("jjk:3:2"), Some(&1));
        assert_eq!(m.get("jjk:3:3"), Some(&2));

        // Same day, titles that do not tell them apart: both dropped, and the
        // unambiguous neighbour still joins.
        let aura_eps = vec![
            aura("x:1", "2026-01-09", "Part One"),
            aura("x:2", "2026-01-09", "Part Two"),
            aura("x:3", "2026-01-16", "Something"),
        ];
        let m = join_by_air_date(&aura_eps, &wiki_eps);
        assert!(!m.contains_key("x:1") && !m.contains_key("x:2"), "got {m:?}");
        assert_eq!(m.get("x:3"), Some(&2));
    }

    #[test]
    fn join_tolerates_a_one_day_timezone_shift_but_prefers_the_exact_day() {
        // The addon stores a late-night JST broadcast as the previous UTC day.
        let wiki_eps = vec![wiki("2020-10-03", "Ryomen Sukuna", &[1, 2]), wiki("2020-10-10", "For Myself", &[3])];
        let aura_eps = vec![aura("a:1", "2020-10-02", "Ryomen Sukuna"), aura("a:2", "2020-10-10", "For Myself")];
        let m = join_by_air_date(&aura_eps, &wiki_eps);
        assert_eq!(m.get("a:1"), Some(&0));
        assert_eq!(m.get("a:2"), Some(&1));
        // Undated episodes never join.
        let undated = vec![AuraEpisode { id: "u".into(), day: None, title: "Ryomen Sukuna".into() }];
        assert!(join_by_air_date(&undated, &wiki_eps).is_empty());
    }

    // ------------------------------------------------------- light novel

    fn ch(n: u32) -> NovelMark { NovelMark::Chapter(n) }
    fn part(p: &str) -> NovelMark { NovelMark::Part(p.into()) }
    fn one(m: NovelMark) -> NovelItem { NovelItem { from: m, to: None } }
    fn run(a: NovelMark, b: NovelMark) -> NovelItem { NovelItem { from: a, to: Some(b) } }
    fn vol(volume: u32, items: Vec<NovelItem>) -> NovelVolume { NovelVolume { volume, items } }
    fn ln(v: &str) -> Option<Vec<NovelVolume>> { parse_novel_field(&[v]) }

    #[test]
    fn novel_fields_of_every_listed_wiki() {
        // Re:Zero (live, 2026-12-06).
        assert_eq!(ln("[[Re:Zero Light Novel Volume 1|Volume 1]] Ch 1-3"), Some(vec![vol(1, vec![run(ch(1), ch(3))])]));
        assert_eq!(ln("[[Re:Zero Light Novel Volume 10|Volume 10]] (Ch 3,5)"), Some(vec![vol(10, vec![one(ch(3)), one(ch(5))])]));
        assert_eq!(ln("[[Re:Zero Light Novel Volume 9|Volume 9]] (Interlude-Ch 6)"), Some(vec![vol(9, vec![run(part("interlude"), ch(6))])]));
        assert_eq!(ln("[[Re:Zero Light Novel Volume 15|Volume 15]] (Ch 8-Final Chapter)"), Some(vec![vol(15, vec![run(ch(8), part("final chapter"))])]));
        assert_eq!(
            ln("[[Re:Zero Light Novel Volume 16|Volume 16]] (Ch 1-Ch 5), [[Re:Zero Light Novel Volume 17|Volume 17]] (Ch 4)"),
            Some(vec![vol(16, vec![run(ch(1), ch(5))]), vol(17, vec![one(ch(4))])])
        );
        assert_eq!(ln("[[Re:Zero Light Novel Volume 20|Volume 20]] (Ch 1, Ch 6-Ch 7)"), Some(vec![vol(20, vec![one(ch(1)), run(ch(6), ch(7))])]));
        // Its director's cut line is not the broadcast's.
        assert_eq!(
            ln("[[Re:Zero Light Novel Volume 9|Volume 9]] Ch 4-5 (Original)<br>[[Re:Zero Light Novel Volume 9|Volume 9]] Ch 4- (Director's Cut)"),
            Some(vec![vol(9, vec![run(ch(4), ch(5))])])
        );
        // Shield Hero: the manga volume beside it is never the novel's.
        assert_eq!(
            ln("[[Light Novel Volume 1]] (Chapter 1-9)<br>[[Manga Volume 1]] (Chapter 1-2)"),
            Some(vec![vol(1, vec![run(ch(1), ch(9))])])
        );
        assert_eq!(
            ln("[[Light Novel Volume 3]] (Chapter 15-20, epilogue) <br> [[Manga Volume 5]] (Chapter 19-20)"),
            Some(vec![vol(3, vec![run(ch(15), ch(20)), one(part("epilogue"))])])
        );
        assert_eq!(ln("[[Light Novel Volume 6]]<br>[[Manga Volume 11]] (Chapter 44)"), Some(vec![vol(6, vec![])]));
        assert_eq!(ln("[[Light Novel Volume 9]]<br>Epilogue"), Some(vec![vol(9, vec![one(part("epilogue"))])]));
        assert_eq!(ln("[[Light Novel Volume 13]] (Prologue, Chapters 1-3)"), Some(vec![vol(13, vec![one(part("prologue")), run(ch(1), ch(3))])]));
        // 86: named chapters keep the volume alone; "Epilogue 1 & 2" is not
        // chapters 1 and 2.
        assert_eq!(ln("[[Light Novel Volume 1]]: Prologue & Chapter 1"), Some(vec![vol(1, vec![one(part("prologue")), one(ch(1))])]));
        assert_eq!(ln("[[Light Novel Volume 1]]: Chapter 3 & 4"), Some(vec![vol(1, vec![one(ch(3)), one(ch(4))])]));
        assert_eq!(
            ln("[[Light Novel Volume 10]]: Varlet, Banks of Lethe, & Fido<br>[[Side Story: For Nameless Soldiers Have No Graves]]"),
            Some(vec![vol(10, vec![])])
        );
        assert_eq!(
            ln("[[Light Novel Volume 1]]: Epilogue 1 & 2<br>[[Light Novel Volume 3]]: Epilogue"),
            Some(vec![vol(1, vec![]), vol(3, vec![one(part("epilogue"))])])
        );
        // Mushoku Tensei.
        assert_eq!(ln("[[Light Novel Volume 1]]: Prologue, Chapter 4-6"), Some(vec![vol(1, vec![one(part("prologue")), run(ch(4), ch(6))])]));
        assert_eq!(ln("[[Light Novel Volume 4]]: Chapter 1-3, Side-Story"), Some(vec![vol(4, vec![run(ch(1), ch(3)), one(part("side story"))])]));
        assert_eq!(
            ln("[[Light Novel Volume 1]]:<br>Extra Chapter <br> [[Light Novel Volume 6]]:<br>Chapter 13 & Interlude <br>"),
            Some(vec![vol(1, vec![one(part("extra chapter"))]), vol(6, vec![one(ch(13)), one(part("interlude"))])])
        );
        assert_eq!(ln("[[Light Novel Volume 9]] Chapter 11: The Final Push"), Some(vec![vol(9, vec![one(ch(11))])]));
        assert_eq!(ln("[[Light Novel Volume 8]] Chapters 4-6"), Some(vec![vol(8, vec![run(ch(4), ch(6))])]));
        // The Apothecary Diaries: a full-width colon inside the link label.
        assert_eq!(
            ln("[[Light Novel Volume 01#Chapters|Volume 1\u{FF1A}Chapters 1-5]]"),
            Some(vec![vol(1, vec![run(ch(1), ch(5))])])
        );
        assert_eq!(
            ln("[[Light Novel Volume 03#Chapters|Volume 3\u{FF1A}Chapters 18-19 (partial) & Epilogue]]"),
            Some(vec![vol(3, vec![run(ch(18), ch(19)), one(part("epilogue"))])])
        );
    }

    #[test]
    fn novel_field_unknowns_and_originals() {
        // Empty or a comment: not filled in yet, never "anime original".
        assert_eq!(ln(""), None);
        assert_eq!(ln("<!--Chapter ??-->"), None);
        assert_eq!(ln("TBA"), None);
        assert_eq!(ln("Anime Original"), Some(vec![]));
        assert_eq!(ln("N/A"), Some(vec![]));
        // An open range, or one that runs backwards, is not shown.
        assert_eq!(ln("Volume 2 Ch 4-"), Some(vec![vol(2, vec![])]));
        assert_eq!(ln("Volume 2 Ch 5-3"), Some(vec![vol(2, vec![])]));
        // Numbers with no chapter word are not chapters.
        assert_eq!(ln("Volume 2 (4, 5)"), Some(vec![vol(2, vec![])]));
        // A reference inside the field is not read.
        assert_eq!(ln("Volume 2 Ch 1<ref>Volume 7 Ch 9</ref>"), Some(vec![vol(2, vec![one(ch(1))])]));
        // Numbers that are no chapter: a decimal, a page, an aside.
        assert_eq!(ln("[[Light Novel Volume 3]] Chapter 12.5"), Some(vec![vol(3, vec![])]));
        assert_eq!(ln("Volume 3: Chapter 4, p. 120"), Some(vec![vol(3, vec![])]));
        assert_eq!(ln("Volume 2: Chapters 1-3 (1/2)"), Some(vec![vol(2, vec![])]));
        assert_eq!(ln("Volume 2: Chapter 3 (2)"), Some(vec![vol(2, vec![])]));
        // An aside of words keeps the chapters; "Vol." and "Ch." abbreviate.
        assert_eq!(ln("Vol. 2: Ch. 3 (partial)"), Some(vec![vol(2, vec![one(ch(3))])]));
        // A volume page linked under its bare number.
        assert_eq!(
            ln("[[Re:Zero Light Novel Volume 25|25]] Chapter 3"),
            Some(vec![vol(25, vec![one(ch(3))])])
        );
        // A side volume is no whole-numbered one.
        assert_eq!(ln("[[Light Novel Volume 7.5]]: Chapter 1"), None);
        assert_eq!(ln("Volume 6: Ch 2, Volume 7.5: Ch 1"), Some(vec![vol(6, vec![])]));
        // A range across volumes, a list or range of volumes.
        assert_eq!(ln("Volume 3 Ch 5-Volume 4 Ch 2"), Some(vec![vol(3, vec![]), vol(4, vec![])]));
        assert_eq!(
            ln("[[LN 16|Volume 16]] (Ch 6)-[[LN 17|Volume 17]] (Ch 2)"),
            Some(vec![vol(16, vec![]), vol(17, vec![])])
        );
        assert_eq!(ln("Volume 1-2"), Some(vec![vol(1, vec![]), vol(2, vec![])]));
        assert_eq!(ln("Volume 1 & 2: Chapters 3-4"), Some(vec![vol(1, vec![]), vol(2, vec![])]));
        // An ordinal after a dash is part of the volume, not another one; a
        // long or backwards volume range names nothing.
        assert_eq!(ln("Volume 5 - 2nd half: Chapters 1-3"), Some(vec![vol(5, vec![])]));
        assert_eq!(ln("Volume 1-10"), None);
        assert_eq!(ln("Volume 12-1"), None);
        // A number in a chapter's title is no chapter (and a bare number
        // after a title cannot be placed: the volume alone).
        assert_eq!(ln("Volume 3: Chapter 7: Days 1, 2"), Some(vec![vol(3, vec![])]));
        assert_eq!(
            ln("Volume 3: Chapter 7: Days 1, Chapter 8"),
            Some(vec![vol(3, vec![one(ch(7)), one(ch(8))])])
        );
        // The Apothecary Diaries writes the aside inside a range.
        assert_eq!(
            ln("Volume 3\u{FF1A}Chapters 8 (partial)-9"),
            Some(vec![vol(3, vec![run(ch(8), ch(9))])])
        );
        assert_eq!(
            ln("Volume 2\u{FF1A}Chapters 5-6 (partial), 8 (partial)"),
            Some(vec![vol(2, vec![run(ch(5), ch(6)), one(ch(8))])])
        );
        // Wave and other dashes are ranges.
        assert_eq!(ln("Volume 3: Chapters 1\u{FF5E}5"), Some(vec![vol(3, vec![run(ch(1), ch(5))])]));
        assert_eq!(ln("Volume 3: Chapters 1\u{301C}5"), Some(vec![vol(3, vec![run(ch(1), ch(5))])]));
        assert_eq!(ln("Volume 3: Chapters 1\u{2013}5"), Some(vec![vol(3, vec![run(ch(1), ch(5))])]));
    }

    #[test]
    fn novel_pages_parse_and_join_by_air_date() {
        // Mushoku Tensei: bulleted dates under the field, English one skipped.
        let mt = NovelFields { field: "adaptation", airdate: "airdate", pages: EpisodePages::Numbered };
        let text = "{{Infobox Anime Episode\n|season     = 1\n|airdate    = \n*January 10, 2021<ref>The episode was pre-broadcasted in December 27, 2020 in NicoNico</ref><sup>JP</sup>\n*February 14, 2021 <sup>EN</sup>\n|adaptation = [[Light Novel Volume 1]]: Chapter 1-4\n|next       = [[Master (Episode)|Master]]}}";
        let ep = parse_novel_page("Jobless Reincarnation", text, &mt);
        assert_eq!(ep.days, vec![parse_date_text("2021-01-10").unwrap()]);
        assert_eq!(ep.volumes, Some(vec![vol(1, vec![run(ch(1), ch(4))])]));
        assert_eq!(ep.title, "Jobless Reincarnation");
        let text = "|airdate    = * {{flags|ja|Japanese}} July 02, 2023 \n* {{flags|en-us|English}} July 16, 2023\n|adaptation = [[Light Novel Volume 7]] Prologue, Chapters 1-2\n";
        let ep = parse_novel_page("Guardian Fitz", text, &mt);
        assert_eq!(ep.days, vec![parse_date_text("2023-07-02").unwrap()]);
        // The Apothecary Diaries: "Season N Episode NN" is no title.
        let ad = NovelFields { field: "source_ln", airdate: "air_date_(jp)", pages: EpisodePages::Seasoned };
        let text = "|air_date_(jp)     = October 22, 2023 (1:05 AM)\n|air_sub_(en)      = October 21, 2023\n|source_ln         = [[Light Novel Volume 01#Chapters|Volume 1\u{FF1A}Chapters 1-5]]\n|source_manga_main = [[Manga Chapter 001|Ch.1]]\n";
        let ep = parse_novel_page("Season 1 Episode 01", text, &ad);
        assert_eq!(ep.title, "");
        assert_eq!(ep.days, vec![parse_date_text("2023-10-22").unwrap()]);
        assert_eq!(ep.volumes, Some(vec![vol(1, vec![run(ch(1), ch(5))])]));
        // 86: "(EN)" lines are not broadcasts.
        assert_eq!(parse_air_dates("April 10, 2021 (JP)<br>June 19, 2021 (EN)"), vec![parse_date_text("2021-04-10").unwrap()]);
        // Re:Zero: a premiere screening is not the broadcast.
        assert_eq!(
            parse_air_dates("November 1, 2025 (Premiere)<br>April 8, 2026"),
            vec![parse_date_text("2026-04-08").unwrap()]
        );
    }

    #[test]
    fn novel_join_prefers_the_broadcast_over_a_same_day_special() {
        let v = |id: &str, s: i64, d: &str| EpisodeRef { id: id.into(), released: Some(d.into()), title: None, season: Some(s) };
        let videos = vec![v("r:3:1", 3, "2024-10-02"), v("r:0:55", 0, "2024-10-02"), v("r:0:9", 0, "2024-12-25")];
        let aura = aura_episodes(&videos);
        let wiki = vec![
            WikiEpisode { days: vec![day("2024-10-02")], title: String::new(), chapters: None },
            WikiEpisode { days: vec![day("2024-12-25")], title: String::new(), chapters: None },
        ];
        // One join over everything drops the shared day.
        assert!(!join_by_air_date(&aura, &wiki).contains_key("r:3:1"));
        let j = join_main_run_first(&aura, &videos, &wiki);
        assert_eq!(j.get("r:3:1"), Some(&0));
        assert_eq!(j.get("r:0:55"), None);
        // A special with a page of its own still joins.
        assert_eq!(j.get("r:0:9"), Some(&1));
        // Two main-run episodes on the page's day: the main join drops the
        // page as ambiguous, and the same-day special never takes it.
        let videos = vec![v("r:3:1", 3, "2024-10-02"), v("r:3:2", 3, "2024-10-02"), v("r:0:55", 0, "2024-10-02")];
        let aura = aura_episodes(&videos);
        let wiki = vec![WikiEpisode { days: vec![day("2024-10-02")], title: String::new(), chapters: None }];
        assert!(join_main_run_first(&aura, &videos, &wiki).is_empty());
    }

    #[test]
    fn novel_page_names() {
        let v = |id: &str, s: i64| EpisodeRef { id: id.into(), released: None, title: None, season: Some(s) };
        let videos = vec![v("a:1:1", 1), v("a:1:2", 1), v("a:2:1", 2), v("a:0:1", 0)];
        let t = novel_page_titles(EpisodePages::Seasoned, &videos);
        assert_eq!(t.first().map(String::as_str), Some("Season 1 Episode 01"));
        assert_eq!(t.last().map(String::as_str), Some("Season 3 Episode 05"));
        assert_eq!(t.len(), 15);
        let t = novel_page_titles(EpisodePages::Numbered, &videos);
        assert_eq!(t.len(), 8);
        assert_eq!(t[0], "Episode 1");
    }

    #[test]
    fn lead_sections_answer_every_requested_title() {
        let ask = ["episode 1", "Episode 2", "Episode 3"].map(String::from);
        let body = r#"{"query":{
            "normalized":[{"from":"episode 1","to":"Episode 1"}],
            "redirects":[{"from":"Episode 1","to":"The First Day"}],
            "pages":[
                {"title":"Episode 3","missing":true},
                {"title":"Episode 2","revisions":[{"slots":{"main":{"content":"two"}}}]},
                {"title":"The First Day","revisions":[{"slots":{"main":{"content":"one"}}}]}
            ]}}"#;
        let got = lead_sections_from(&ask, body).unwrap();
        assert_eq!(got.len(), 3);
        assert_eq!(got["episode 1"], Some(("The First Day".into(), "one".into())));
        assert_eq!(got["Episode 2"], Some(("Episode 2".into(), "two".into())));
        assert_eq!(got["Episode 3"], None, "the wiki says there is no such page");
        // An answer with no query is a failure, never a set of misses.
        assert!(lead_sections_from(&ask, r#"{"error":{"code":"maxlag"}}"#).is_err());
    }

    // ------------------------------------------------------- live (ignored)

    /// `cargo test --lib manga_chapters::tests::live -- --ignored --nocapture`
    /// Hits MangaUpdates, Fandom, Cinemeta and TMDB. Prints what the three
    /// verification shows actually produce.
    #[tokio::test]
    #[ignore]
    async fn live_end_to_end() {
        live_series().await;
        live_wiki().await;
    }

    /// `cargo test --lib manga_chapters::tests::live_series_only -- --ignored --nocapture`
    /// MangaUpdates + Tenrai only.
    #[tokio::test]
    #[ignore]
    async fn live_series_only() {
        live_series().await;
    }

    async fn live_series() {
        for (name, year, mal) in [
            ("One Piece", 1999, 21),
            ("Bleach", 2004, 269),
            ("Jujutsu Kaisen", 2020, 40748),
            ("Hell's Paradise", 2023, 46569),
            ("That Time I Got Reincarnated as a Slime", 2018, 37430),
            ("The Apothecary Diaries", 2023, 54492),
            ("Mushoku Tensei: Jobless Reincarnation", 2021, 39535),
        ] {
            match series(&[name.to_string()], Some(year), Some(mal)).await {
                Ok(pair) => {
                    for s in [&pair.manga, &pair.novel].into_iter().flatten() {
                        println!(
                            "SERIES {name}: {:?} {} '{}' first {:?} reach {:?} open {:?} S{:?} latest {:?} seasons {}",
                            s.kind, s.series_id, s.title, s.first, s.last_reach, s.open_from, s.open_season, s.latest, s.seasons.len()
                        );
                    }
                    if pair.manga.is_none() && pair.novel.is_none() {
                        println!("SERIES {name}: nothing");
                    }
                }
                Err(e) => println!("SERIES {name}: error {e}"),
            }
        }
    }

    /// `cargo test --lib manga_chapters::tests::live_novel -- --ignored --nocapture`
    /// Fandom + Cinemeta: every light-novel wiki, joined to Cinemeta's list.
    #[tokio::test]
    #[ignore]
    async fn live_novel() {
        for (tv, imdb) in [
            (65942i64, "tt5607616"),
            (94664, "tt13293588"),
            (220542, "tt26743760"),
            (83095, "tt9529546"),
            (100565, "tt13718450"),
        ] {
            let wiki = arc_art::wiki_for(tv).unwrap();
            let fields = wiki.novel.unwrap();
            let meta: serde_json::Value = client()
                .get(format!("https://v3-cinemeta.strem.io/meta/series/{imdb}.json"))
                .send().await.unwrap().json().await.unwrap();
            let videos: Vec<EpisodeRef> = meta["meta"]["videos"].as_array().cloned().unwrap_or_default()
                .iter().map(|v| EpisodeRef {
                    id: v["id"].as_str().unwrap_or_default().to_string(),
                    released: v["released"].as_str().map(str::to_string),
                    title: v["name"].as_str().or(v["title"].as_str()).map(str::to_string),
                    season: v["season"].as_i64(),
                }).collect();
            let got = episode_novel_for(wiki, &fields, &videos).await.unwrap();
            let main = videos.iter().filter(|v| v.season.unwrap_or(1) >= 1).count();
            let mut ids: Vec<&String> = got.keys().collect();
            ids.sort_by_key(|id| {
                let p: Vec<i64> = id.split(':').skip(1).filter_map(|x| x.parse().ok()).collect();
                (p.first().copied().unwrap_or(0), p.get(1).copied().unwrap_or(0))
            });
            println!("NOVEL {}: {} of {} main-run episodes", wiki.host, got.len(), main);
            for id in &ids {
                let v = videos.iter().find(|v| &&v.id == id);
                println!("   {id:18} {:12} {:?}", v.and_then(|v| v.released.as_deref()).unwrap_or("").get(..10).unwrap_or(""), got[*id]);
            }
            let missing: Vec<&str> = videos.iter().filter(|v| v.season.unwrap_or(1) >= 1 && !got.contains_key(&v.id))
                .map(|v| v.id.as_str()).collect();
            println!("   missing: {missing:?}");
        }
    }

    async fn live_wiki() {
        let tmdb_key = env!("AURA_TMDB_KEY");
        for (tv, imdb) in [(37854i64, "tt0388629"), (30984, "tt0434665"), (95479, "tt12343534")] {
            let wiki = arc_art::wiki_for(tv).unwrap();
            // Every story-arc grouping's arc names, straight from TMDB.
            let groups: serde_json::Value = client()
                .get(format!("https://api.themoviedb.org/3/tv/{tv}/episode_groups?api_key={tmdb_key}"))
                .send().await.unwrap().json().await.unwrap();
            for g in groups["results"].as_array().cloned().unwrap_or_default() {
                if g["type"].as_i64() != Some(5) {
                    continue;
                }
                let gid = g["id"].as_str().unwrap();
                let detail: serde_json::Value = client()
                    .get(format!("https://api.themoviedb.org/3/tv/episode_group/{gid}?api_key={tmdb_key}"))
                    .send().await.unwrap().json().await.unwrap();
                let names: Vec<String> = detail["groups"].as_array().cloned().unwrap_or_default()
                    .iter().filter_map(|b| b["name"].as_str().map(str::to_string)).collect();
                let pages = arc_art::compute_pages(wiki, &names).await;
                let ranges = arc_ranges_for(wiki, &names, &pages).await.unwrap();
                println!("ARCS {} / '{}' ({} arcs): {} pages, {} ranges", wiki.host, g["name"], names.len(), pages.len(), ranges.len());
                for n in &names {
                    println!("   {n:45} page={:?} range={:?}", pages.get(&arc_art::normalize_arc_name(n)), ranges.get(n));
                }
            }
            if let Some(fields) = wiki.episodes {
                let meta: serde_json::Value = client()
                    .get(format!("https://v3-cinemeta.strem.io/meta/series/{imdb}.json"))
                    .send().await.unwrap().json().await.unwrap();
                let videos: Vec<EpisodeRef> = meta["meta"]["videos"].as_array().cloned().unwrap_or_default()
                    .iter().map(|v| EpisodeRef {
                        id: v["id"].as_str().unwrap_or_default().to_string(),
                        released: v["released"].as_str().map(str::to_string),
                        title: v["name"].as_str().or(v["title"].as_str()).map(str::to_string),
                        season: v["season"].as_i64(),
                    }).collect();
                let ch = episode_chapters_for(wiki, &fields, &videos).await.unwrap();
                let mut ids: Vec<&String> = ch.keys().collect();
                ids.sort_by_key(|id| {
                    let p: Vec<i64> = id.split(':').skip(1).filter_map(|x| x.parse().ok()).collect();
                    (p.first().copied().unwrap_or(0), p.get(1).copied().unwrap_or(0))
                });
                println!("EPISODES {}: {} of {} addon episodes have chapters", wiki.host, ch.len(), videos.len());
                for id in ids.iter().take(6).chain(ids.iter().rev().take(6)) {
                    println!("   {id}: {:?}", ch[*id]);
                }
            }
        }
    }
}
