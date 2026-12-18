// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! AniList lists, ratings and favourites: the `anilist_list` command.
//!
//! One tagged command (`kind`) covers the title resolve, the list snapshot,
//! the Detail page's Media read, score and favourite writes, the Queue to
//! Planning sync, the import read and the Fix match search (`searchMedia`). Spec:
//! `docs/superpowers/specs/2026-12-02-anilist-lists-ratings-favourites.md`.
//!
//! Rules this module keeps:
//!   * Only confident matches are written. A title resolves through an exact
//!     source first (an AIOMetadata `anilist_id`, an `anilist:` id, yuna.moe for
//!     `kitsu:` / `mal:` / `anidb:`, or a Fribb row through the STRICT season
//!     lookup); only after a real miss (never a not-ready answer), the strict
//!     title match of `anilist_title_match.rs` (`title_fallback`: exactly one
//!     candidate passing every gate, bounded and paced). Never the SEQUEL walk.
//!     Spec: `docs/superpowers/specs/2026-12-08-anilist-title-match-and-fix-match-design.md`.
//!   * Every save declares only the variables it sends (`SaveArgs`), so nothing
//!     is ever cleared by a null.
//!   * The Planning sync never demotes: it writes only to a title with NO
//!     entry (on ANY of the title's candidate entries), and deletes only an
//!     entry Aura created that is still PLANNING. Its last check and its write
//!     run under `scrobble_anilist::list_write_lock`, shared with every save.
//!   * `ToggleFavourite` is a toggle: send once with no retry. AniList serves
//!     `Media.isFavourite` (and the Viewer favourites list) from a cache that
//!     lags a toggle by 15 s or more, so neither read decides anything right
//!     after one: the toggle's own payload (the user's favourites, read by the
//!     mutation itself) is the outcome. A result the payload CONFIRMED
//!     (`fav_recent`) beats a read for the direction of the next toggle for
//!     90 s, and for what the snapshot and Media reads report for 2 min; past
//!     90 s a read that disagrees wins and drops the mark (the title was
//!     changed on another device). An outcome
//!     nothing confirmed (the payload shows the other state or nothing, or the
//!     request failed in a way that can follow a landed mutation) is reported
//!     as such, never guessed, and blocks any toggle of that title for 2 min.
//!   * Every request goes through `scrobble_anilist`'s process pacer.
//!   * Errors returned to the frontend are short codes; the detail goes to the
//!     devlog under `[anilist]`, counts and ids only.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Runtime};

use crate::anilist_title_match as tm;
use crate::scrobble_anilist::{self as al, de_null_default, de_score100, AnilistError, SaveArgs};
use crate::scrobble_auth;

const LOG: &str = "anilist";
/// MediaListCollection chunks (500 entries each) read at most.
const MAX_CHUNKS: u32 = 40;
/// Favourite pages (25 each) read at most.
const MAX_FAV_PAGES: u32 = 40;
/// A favourites page: the documented `perPage` max of a Favourites connection.
const FAV_PAGE_SIZE: u64 = 25;
/// Favourite pages the `ToggleFavourite` payload reads (aliases of one
/// connection, flat, so 200 ids), from page 1 in both directions: only pages
/// that cover the whole list can show a title is gone, and an add lands at the
/// list's end, wherever that is. AniList refuses more than 8 response keys on
/// one field ("Field \"anime\" may use at most 8 response keys in a selection
/// set", seen 2026-12-06; 12 aliases failed every snapshot and toggle), so 8
/// is the ceiling. Its query complexity cap (500, about 5 an aliased page) is
/// far off at 8.
const TOGGLE_FAV_PAGES: u32 = 8;
/// Favourite pages one snapshot request reads (aliased, as the toggle payload
/// does, at the same cost), so a list of up to 200 is one server read.
const FAV_READ_PAGES: u32 = TOGGLE_FAV_PAGES;
/// Passes over a list longer than one request when its pages moved between
/// requests; the last pass keeps what it saw (`read_favourites`).
const FAV_READ_ATTEMPTS: u32 = 3;
/// Grants whose AniList account id is kept (`viewer_ids`). At the cap, the
/// least recently used goes.
const VIEWER_IDS_CAP: usize = 8;
/// How long a toggle result the payload CONFIRMED holds the snapshot's
/// favourites and the Media read's `isFavourite` for that title. AniList's
/// read-after-write lag on favourites was seen at 25 s and is reported at 15 s
/// or more (its upper bound is not published), so this is well above it, yet
/// short enough that a change made on another device (the AniList site, the
/// phone app) shows within minutes.
const FAV_RECENT_TTL: std::time::Duration = std::time::Duration::from_secs(2 * 60);
/// How long a confirmed result decides the NEXT toggle's direction over a read
/// that disagrees. Past it the read is trusted (the lag is long over) and a
/// disagreeing mark is dropped: the title was changed somewhere else, and
/// toggling from the old mark would undo what the user asked for.
const FAV_DIRECTION_TTL: std::time::Duration = std::time::Duration::from_secs(90);
/// How long a toggle whose outcome is UNCONFIRMED blocks the next toggle of
/// that title (a read inside the lag cannot say which way it went). Well
/// above the lag seen (25 s), so a read after it is as fresh as AniList serves.
const FAV_UNKNOWN_TTL: std::time::Duration = std::time::Duration::from_secs(2 * 60);
/// Toggle results kept. At the cap, expired ones go first, then the oldest.
const FAV_RECENT_CAP: usize = 64;
/// Most adds and most removes per `planSync` call (Page perPage max is 50).
const PLAN_MAX: usize = 50;
/// Ids per `id_in` Page read (its `perPage` max).
const PAGE_IDS_MAX: usize = 50;
/// How old the Planning sync's entry read may get before a create re-reads the
/// titles still waiting: an edit from another device lands inside this window
/// at most (Aura's own writes are caught exactly, see `action_plan_sync`). It
/// is tested again at SEND time (`WriteCheck::max_age`), after the pacer wait,
/// so a long 429 park cannot stretch it.
const PLAN_READ_FRESH: std::time::Duration = std::time::Duration::from_secs(30);
/// Most title refs per `resolve` call.
const RESOLVE_MAX: usize = 300;
/// yuna.moe answers kept in memory. At the cap, expired answers go first, then
/// the oldest quarter (never the whole map at once).
const YUNA_CACHE_CAP: usize = 512;
/// How long a yuna.moe hit is trusted.
const YUNA_HIT_TTL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);
/// How long a yuna.moe miss is trusted: short, since a new title is often
/// mapped within hours. Under the frontend's 60 min resolve TTL, so its next
/// re-ask after a miss reaches yuna.moe again.
const YUNA_MISS_TTL: std::time::Duration = std::time::Duration::from_secs(30 * 60);

// ---------------------------------------------------------------------------
// The command's input
// ---------------------------------------------------------------------------

/// A title reference from the frontend. `key` is the caller's, echoed back.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TitleRef {
    pub key: String,
    pub id: String,
    #[serde(default)]
    pub media_type: Option<String>,
    /// The Detail page's selected season; None = title level.
    #[serde(default)]
    pub season: Option<u32>,
    /// The exact AniList id from AIOMetadata's videos, when every video of the
    /// season agrees, or the user's Fix match pick (`pick`).
    #[serde(default)]
    pub anilist_id: Option<u64>,
    /// `anilist_id` is the user's Fix match pick, not AIOMetadata's id. A pick
    /// never speaks for a season Fribb splits into cours (the Part switch is
    /// the only tool there): on such a season it is ignored, the exact sources
    /// answer and `cours` / `parts` go back, so the frontend learns the split
    /// and drops the pick (`pick_ignored`). Without this flag a stored pick
    /// hid a split Fribb added later in every session that started with it.
    #[serde(default)]
    pub pick: bool,
    /// The season's own episode number the answer is for (the Detail page's
    /// current / next episode). It only matters for a season Fribb splits into
    /// several entries (Slime Season 2 Part 1 / Part 2): it picks the cour by
    /// Fribb's episode offset. Without it such a season has no single answer.
    #[serde(default)]
    pub episode: Option<u32>,
    /// Title-match hints (`anilist_title_match.rs`), sent only for a title
    /// the strict title match may judge: a movie, or a series with exactly
    /// one season above 0, at title level or season 1, never a split season.
    /// Read only after every exact source missed. The title is capped by
    /// `TitleHints::new`.
    #[serde(default)]
    pub title: Option<String>,
    /// The Aura year (the first 4-digit year of the title's release info).
    #[serde(default)]
    pub year: Option<u32>,
    /// The season's video count (series only).
    #[serde(default)]
    pub episodes: Option<u32>,
    /// planSync only: name the entry this title is and create nothing. The
    /// title resolves exactly as an add, then answers `exists` with its entry,
    /// or `absent` (with the id an add would create) when none is on the list.
    #[serde(default)]
    pub ask: bool,
}

/// A Queue removal: delete `entryId` only while it is still PLANNING.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PlanRemove {
    pub key: String,
    #[serde(default)]
    pub anilist_id: Option<u64>,
    #[serde(default)]
    pub entry_id: Option<u64>,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AnilistAction {
    Resolve {
        #[serde(default)]
        refs: Vec<TitleRef>,
    },
    Snapshot,
    #[serde(rename_all = "camelCase")]
    Media { anilist_id: u64 },
    #[serde(rename_all = "camelCase")]
    SetScore { anilist_id: u64, score_raw: u32, status_if_new: String },
    #[serde(rename_all = "camelCase")]
    SetFavourite { anilist_id: u64, want: bool },
    /// The Detail hero's explicit "Add to AniList" (a user click, never the
    /// Queue sync): create the entry with `status` when the title has none.
    /// See `action_add_entry`.
    #[serde(rename_all = "camelCase")]
    AddEntry { anilist_id: u64, status: String },
    PlanSync {
        #[serde(default)]
        add: Vec<TitleRef>,
        #[serde(default)]
        remove: Vec<PlanRemove>,
    },
    ImportLists,
    /// The Fix match search (a user typing, never automatic): AniList's public
    /// search, up to 10 rows, no gates. See `action_search_media`. `kind`
    /// ("series" / "movie") only orders the rows; on the wire it is
    /// `mediaKind`, since the action's own tag already owns `kind`.
    SearchMedia {
        query: String,
        #[serde(default, rename = "mediaKind")]
        kind: Option<String>,
    },
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const E_NOT_CONNECTED: &str = "not_connected";
const E_SIGNED_OUT: &str = "signed_out";
const E_RATE_LIMITED: &str = "rate_limited";
const E_FAILED: &str = "failed";
/// searchMedia only: a newer search started first; nothing was sent.
const E_SUPERSEDED: &str = "superseded";
/// A media read AniList answered with no such title (a stale or deleted id from
/// an id map): an answer about that title, never an outage, so the frontend does
/// not count it as the service failing.
const E_NOT_FOUND: &str = "not_found";
/// A favourite toggle whose outcome AniList has not confirmed (it may have
/// landed), or a toggle refused while that is so: never a guess.
const E_UNCONFIRMED: &str = "unconfirmed";

/// A loggable description of an error with no URL in it.
fn err_text(e: &AnilistError) -> String {
    match e {
        AnilistError::Network(_) | AnilistError::NotSent(_) => "network error".to_string(),
        other => other.to_string(),
    }
}

/// The frontend's code for an error. Unauthorized clears the token (which
/// raises the existing Reconnect notice), but only while `token`, the one
/// AniList refused, is still the one stored (`clear_refused_token`).
fn err_code(e: AnilistError, token: &str, scope: &str, what: &str) -> String {
    match e {
        AnilistError::Unauthorized => match clear_refused_token(token, scope) {
            RefusedToken::Cleared => {
                crate::devlog!(warn, LOG, "{what}: AniList refused the token; signing out");
                E_SIGNED_OUT.to_string()
            }
            RefusedToken::AlreadyGone => {
                crate::devlog!(warn, LOG, "{what}: AniList refused the token; already signed out");
                E_SIGNED_OUT.to_string()
            }
            RefusedToken::Replaced => {
                crate::devlog!(
                    warn, LOG,
                    "{what}: AniList refused a token the user has since replaced; the new one is kept",
                );
                E_FAILED.to_string()
            }
        },
        AnilistError::RateLimited => {
            crate::devlog!(warn, LOG, "{what}: rate-limited");
            E_RATE_LIMITED.to_string()
        }
        other => {
            crate::devlog!(warn, LOG, "{what} failed: {}", err_text(&other));
            E_FAILED.to_string()
        }
    }
}

/// `err_code` for the media read: a NotFound (AniList's 404 or a null Media) is
/// its own code, every other error maps as `err_code` maps it.
fn media_err_code(e: AnilistError, token: &str, scope: &str) -> String {
    if matches!(e, AnilistError::NotFound) {
        crate::devlog!(warn, LOG, "media: AniList has no such title");
        return E_NOT_FOUND.to_string();
    }
    err_code(e, token, scope, "media")
}

/// What a 401 did to the stored grant.
#[derive(Debug, Clone, Copy, PartialEq)]
enum RefusedToken {
    /// The refused token was the stored one: it is gone (signed out).
    Cleared,
    /// Nothing is stored any more (an earlier 401 or a Disconnect).
    AlreadyGone,
    /// The user reconnected after this request read its token (it waited on
    /// `favourite_lock` or the pacer): the NEW token is not touched.
    Replaced,
}

/// Which way a 401 on `refused` goes, given the access token stored now.
fn refused_token_fate(refused: &str, stored: Option<&str>) -> RefusedToken {
    match stored {
        None => RefusedToken::AlreadyGone,
        Some(s) if s == refused => RefusedToken::Cleared,
        Some(_) => RefusedToken::Replaced,
    }
}

/// Clears the stored AniList token only if it is still `refused`. A request
/// reads its token once, before any wait, so its 401 can arrive after a
/// reconnect; `clear_token_for` deletes whatever is stored, which would sign
/// the fresh grant out. The keyring has no compare-and-delete, so a reconnect
/// stored between this read and the delete (two synchronous keyring calls, no
/// await between them) would still be lost: a window of microseconds, where
/// a request's own wait can last tens of seconds.
fn clear_refused_token(refused: &str, scope: &str) -> RefusedToken {
    let stored = scrobble_auth::read_token_for("anilist", scope);
    let fate = refused_token_fate(refused, stored.as_ref().map(|t| t.access_token.as_str()));
    if fate == RefusedToken::Cleared {
        scrobble_auth::clear_token_for("anilist", scope);
    }
    fate
}

// ---------------------------------------------------------------------------
// Resolution (no AniList request)
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub anilist_id: u64,
    pub season: Option<u32>,
    /// 1-based part of a season Fribb splits into several cours (Slime Season
    /// 2 Part 1 / Part 2, `anime_id_map::split_season_parts`); absent for any
    /// other row. The hover card's "S2 · P2" tag and the Planning pick read it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<u32>,
    /// `"title"` for an answer of the strict title match (`title_fallback`);
    /// absent for every exact source.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<&'static str>,
    /// The title match's MyAnimeList id, when AniList knows it; absent for
    /// every exact source.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mal_id: Option<u64>,
}

/// One cour of a split season for the Detail page's part switch: where its
/// episode 1 sits in the season (Fribb's offset) and its exact ids. Picked by
/// sending `episode = offset + 1`.
#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CourPart {
    pub offset: u32,
    pub anilist_id: Option<u64>,
    pub mal_id: Option<u64>,
}

/// The parts of season `s` of `rows` (None unless Fribb splits it).
fn season_parts(rows: &[crate::anime_id_map::AnimeIdRow], s: u32) -> Option<Vec<CourPart>> {
    crate::anime_id_map::split_season_parts(rows, s).map(|parts| {
        parts
            .iter()
            .map(|r| CourPart { offset: r.season_offset(), anilist_id: r.anilist_id, mal_id: r.mal_id })
            .collect()
    })
}

/// The 1-based part `row` is of its season, when that season is split. None
/// too when the season's first listed part starts past episode 1 (offset
/// above 0): Fribb does not list the earlier cour(s), so the part numbers are
/// unknown (the frontend names such parts by episode span, `splitPartLabel`),
/// and the hover tag falls back to the bare season.
fn part_of(rows: &[crate::anime_id_map::AnimeIdRow], row: &crate::anime_id_map::AnimeIdRow) -> Option<u32> {
    let s = row_season(row)?;
    let parts = crate::anime_id_map::split_season_parts(rows, s)?;
    if parts.first()?.season_offset() != 0 {
        return None;
    }
    parts.iter().position(|p| std::ptr::eq(*p, row)).map(|i| i as u32 + 1)
}

/// What a ref resolves to without the network, or the yuna.moe lookup it needs.
#[derive(Debug, PartialEq)]
enum Local {
    Done(Vec<Candidate>),
    Yuna(String, u64),
    /// An IMDb ref while the Fribb map is not loaded yet: no answer, NOT a miss.
    NotReady,
}

/// A ref that could not be answered yet. Neither case is a miss: the caller
/// asks again later, so a title that does match is never recorded unmatched.
#[derive(Debug, PartialEq)]
enum NotReady {
    /// The Fribb map is still loading.
    MapLoading,
    /// The yuna.moe lookup failed (offline, timeout, server error): it says
    /// nothing about the mapping.
    LookupFailed,
    /// Every exact source missed and the strict title match could not ask
    /// this pass: over `MAX_LOOKUPS_PER_CALL`, its lookup failed, or the
    /// title-lookup backoff is running. Resolve answers `notReady`, PlanSync
    /// `deferred`: never a miss.
    TitleDeferred,
}

fn resolve_local(r: &TitleRef) -> Local {
    resolve_local_with(r, || crate::anime_id_map::entry_count() > 0)
}

/// `resolve_local` with the "is the Fribb map loaded" check injected (tests).
fn resolve_local_with(r: &TitleRef, map_ready: impl Fn() -> bool) -> Local {
    // 1. AIOMetadata's exact per-season id, or the user's pick. A pick on an
    //    IMDb series season stands only once the map says Fribb does not
    //    split that season (an empty map cannot tell): on a split season it
    //    is ignored and the steps below answer, as for no id at all.
    if let Some(aid) = r.anilist_id.filter(|n| *n > 0) {
        let exact = || Local::Done(vec![Candidate { anilist_id: aid, season: r.season, part: None, via: None, mal_id: None }]);
        if !r.pick || pick_split_root(r).is_none() {
            return exact();
        }
        if !map_ready() {
            return Local::NotReady;
        }
        if !title_ref_split(r) {
            return exact();
        }
    }
    let Some(root) = al::parse_show_id(r.id.trim()) else { return Local::Done(Vec::new()) };
    // 2. An anime-database id names one entry: the meta's ROOT, which is one
    //    cour. It answers for the title or its first season only; any other
    //    season (Specials included) is a strict miss, as on the IMDb path.
    if let Some((prefix, num)) = root.split_once(':') {
        let Some(n) = num.parse::<u64>().ok().filter(|n| *n > 0) else {
            return Local::Done(Vec::new());
        };
        if !matches!(r.season, None | Some(1)) {
            return Local::Done(Vec::new());
        }
        return match prefix.to_lowercase().as_str() {
            "anilist" => Local::Done(vec![Candidate { anilist_id: n, season: None, part: None, via: None, mal_id: None }]),
            p @ ("kitsu" | "mal" | "anidb") => Local::Yuna(p.to_string(), n),
            _ => Local::Done(Vec::new()),
        };
    }
    // An empty map would read every IMDb title as unmatched.
    if !map_ready() {
        return Local::NotReady;
    }
    let is_movie = r.media_type.as_deref() == Some("movie");
    Local::Done(resolve_imdb(root, is_movie, r.season, r.episode))
}

/// The Fribb season tag of a row (TVDB, else TMDB).
fn row_season(r: &crate::anime_id_map::AnimeIdRow) -> Option<u32> {
    r.season_tvdb.or(r.season_tmdb)
}

/// The row for an exact season `s` (> 0): the ONE main-run row whose season
/// is `s` (its TVDB tag, the TMDB tag only when it has no TVDB one, as
/// `row_season` and the title-level candidates read it), or, for season 1
/// only, a lone untagged row (One Piece: one absolute-numbered entry). Zero
/// matches, several matches, or a lone row tagged with another season:
/// nothing. Never "TVDB OR TMDB": TMDB often folds a later cour into season 1
/// (Frieren's second season is TVDB 2 but TMDB 1), which made season 1 of
/// every such show ambiguous. Stricter than
/// `anime_id_map::lookup_for_season`, whose season-1 pick takes the first
/// main row whatever its tag (AniSkip keeps that behaviour).
///
/// With `episode`, a season Fribb splits into several main rows (Slime Season
/// 2: two cours under TVDB season 2) answers with the cour holding that
/// episode, by Fribb's episode offset (`anime_id_map::season_cour`); a split
/// season without one stays ambiguous. Any other season ignores the episode
/// (`anime_id_map::split_season_offsets` decides what counts as split).
fn exact_season_row(
    rows: &[crate::anime_id_map::AnimeIdRow],
    s: u32,
    episode: Option<u32>,
) -> Option<&crate::anime_id_map::AnimeIdRow> {
    if let Some(e) = episode.filter(|e| *e > 0) {
        if crate::anime_id_map::split_season_offsets(rows, s).is_some() {
            return crate::anime_id_map::season_cour(rows, s, e).flatten().map(|(r, _)| r);
        }
    }
    let mut tagged = rows
        .iter()
        .filter(|r| r.is_main && row_season(r) == Some(s));
    if let Some(pick) = tagged.next() {
        return if tagged.next().is_none() { Some(pick) } else { None };
    }
    match rows {
        [only] if s == 1 && only.season_tvdb.is_none() && only.season_tmdb.is_none() => Some(only),
        _ => None,
    }
}

/// The title-level candidates of a series: every main-run row, each with its
/// season, with Specials (season 0) never speaking for the series. With no
/// main row, a lone row that is not tagged season 0.
fn title_candidates(rows: &[crate::anime_id_map::AnimeIdRow]) -> Vec<Candidate> {
    let mut seen = HashSet::new();
    let mains: Vec<Candidate> = rows
        .iter()
        .filter(|r| r.is_main && row_season(r) != Some(0))
        .filter_map(|r| r.anilist_id.map(|a| Candidate { anilist_id: a, season: row_season(r), part: part_of(rows, r), via: None, mal_id: None }))
        .filter(|c| seen.insert(c.anilist_id))
        .collect();
    if !mains.is_empty() || rows.iter().any(|r| r.is_main) {
        return mains;
    }
    match rows {
        [only] if row_season(only) != Some(0) => only
            .anilist_id
            .map(|a| vec![Candidate { anilist_id: a, season: row_season(only), part: None, via: None, mal_id: None }])
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// Steps 3 to 5 of the resolution, over the Fribb map.
fn resolve_imdb(imdb: &str, is_movie: bool, season: Option<u32>, episode: Option<u32>) -> Vec<Candidate> {
    let rows = crate::anime_id_map::rows_for_imdb(imdb);
    if is_movie {
        // 4. A movie: exactly one Fribb row, or nothing.
        return match rows.as_slice() {
            [only] => only.anilist_id.map(|a| vec![Candidate { anilist_id: a, season: None, part: None, via: None, mal_id: None }]).unwrap_or_default(),
            _ => Vec::new(),
        };
    }
    match season {
        // Season 0 is Specials: no main-run row speaks for it.
        Some(0) => Vec::new(),
        // 3. A season: exact or nothing.
        Some(s) => exact_season_row(&rows, s, episode)
            .and_then(|r| r.anilist_id.map(|a| vec![Candidate { anilist_id: a, season: Some(s), part: part_of(&rows, r), via: None, mal_id: None }]))
            .unwrap_or_default(),
        // 5. Title level.
        None => title_candidates(&rows),
    }
}

/// yuna.moe answers by `source:id`, each with the time it was stored.
type YunaCache = HashMap<String, (Option<u64>, Instant)>;

fn yuna_cache() -> &'static Mutex<YunaCache> {
    static CACHE: OnceLock<Mutex<YunaCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Whether a cached yuna.moe answer stored at `at` is still trusted at `now`.
fn yuna_fresh(answer: Option<u64>, at: Instant, now: Instant) -> bool {
    let ttl = if answer.is_some() { YUNA_HIT_TTL } else { YUNA_MISS_TTL };
    now.saturating_duration_since(at) < ttl
}

/// The trusted answer for `key` in `map` at `now`, if any (an expired one
/// reads as absent, so it is fetched again).
fn yuna_map_get(map: &YunaCache, key: &str, now: Instant) -> Option<Option<u64>> {
    map.get(key).and_then(|&(answer, at)| yuna_fresh(answer, at, now).then_some(answer))
}

/// Stores `answer` for `key` at `now`. At the cap, drops the expired answers
/// first and, if that freed nothing, the oldest quarter.
fn yuna_map_insert(map: &mut YunaCache, key: String, answer: Option<u64>, now: Instant) {
    if map.len() >= YUNA_CACHE_CAP && !map.contains_key(&key) {
        map.retain(|_, &mut (a, at)| yuna_fresh(a, at, now));
        if map.len() >= YUNA_CACHE_CAP {
            let mut ages: Vec<(String, Instant)> = map.iter().map(|(k, &(_, at))| (k.clone(), at)).collect();
            ages.sort_by_key(|(_, at)| *at);
            for (k, _) in ages.into_iter().take(YUNA_CACHE_CAP / 4) {
                map.remove(&k);
            }
        }
    }
    map.insert(key, (answer, now));
}

/// yuna.moe lookups in flight at once within one resolve call.
const YUNA_CONCURRENCY: usize = 4;
/// yuna.moe's own budget, shorter than the shared AniList client's 10 s: a
/// host that does not answer must not hold a whole resolve batch.
const YUNA_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
/// After a failed lookup no request goes out for this long: the next batch
/// answers its uncached yuna refs not-ready at once instead of re-probing a
/// dead host. Shorter than the frontend's not-ready retry cadence would make
/// a backoff that never ends, so a skipped lookup never extends it.
const YUNA_BACKOFF: std::time::Duration = std::time::Duration::from_secs(30);

fn yuna_backoff_until() -> &'static Mutex<Option<Instant>> {
    static UNTIL: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    UNTIL.get_or_init(|| Mutex::new(None))
}

fn yuna_backing_off() -> bool {
    yuna_backoff_until()
        .lock()
        .ok()
        .and_then(|g| *g)
        .is_some_and(|t| Instant::now() < t)
}

/// yuna.moe's cached answer for `source:id`, if any is still within its TTL
/// (`YUNA_HIT_TTL` / `YUNA_MISS_TTL`).
fn yuna_cache_get(source: &str, id: u64) -> Option<Option<u64>> {
    let key = format!("{source}:{id}");
    yuna_cache().lock().ok().and_then(|g| yuna_map_get(&g, &key, Instant::now()))
}

/// One yuna.moe lookup under `YUNA_TIMEOUT`, its answer cached (bounded). A
/// failed lookup (a timeout included) is `Err` and is not cached, so it is
/// never read as a miss.
async fn yuna_lookup(source: &str, id: u64) -> Result<Option<u64>, ()> {
    let answer = match tokio::time::timeout(YUNA_TIMEOUT, al::yuna_anilist_id(source, id)).await {
        Ok(Ok(answer)) => answer,
        Ok(Err(())) => return Err(()),
        Err(_) => {
            crate::devlog!(warn, LOG, "yuna.moe lookup timed out for {source}={id}");
            return Err(());
        }
    };
    if let Ok(mut g) = yuna_cache().lock() {
        yuna_map_insert(&mut g, format!("{source}:{id}"), answer, Instant::now());
    }
    Ok(answer)
}

fn yuna_candidates(answer: Option<u64>) -> Vec<Candidate> {
    answer.map(|a| vec![Candidate { anilist_id: a, season: None, part: None, via: None, mal_id: None }]).unwrap_or_default()
}

/// Resolves every ref of one call, answers in `refs` order. Refs that need no
/// network (IMDb over the Fribb map, `anilist:` ids, cached yuna answers) are
/// answered first; the remaining yuna.moe lookups run `YUNA_CONCURRENCY` at a
/// time, deduplicated. After the first failed lookup in a call the rest are
/// answered not-ready without a request (a per-call circuit breaker), and a
/// failure starts a process-wide `YUNA_BACKOFF`.
/// One title's AniList id from the exact sources alone (an AIOMetadata or
/// anime-database id, the Fribb map), with no sign-in and no title match: the
/// Watch Party avatar picker (`anilist_characters.rs`) falls back to its own
/// title search. None for a miss, a map still loading or a failed lookup.
pub(crate) async fn resolve_public_one(id: &str, media_type: Option<&str>) -> Option<u64> {
    let r = TitleRef {
        key: String::new(),
        id: id.to_string(),
        media_type: media_type.map(str::to_string),
        season: None,
        anilist_id: None,
        pick: false,
        episode: None,
        title: None,
        year: None,
        episodes: None,
        ask: false,
    };
    let answer = resolve_refs(std::slice::from_ref(&r)).await.into_iter().next()?;
    answer.ok()?.into_iter().map(|c| c.anilist_id).find(|n| *n > 0)
}

async fn resolve_refs(refs: &[TitleRef]) -> Vec<Result<Vec<Candidate>, NotReady>> {
    use futures_util::stream::{self, StreamExt};
    use std::sync::atomic::{AtomicBool, Ordering};

    let mut out: Vec<Option<Result<Vec<Candidate>, NotReady>>> = Vec::with_capacity(refs.len());
    let mut pending: Vec<(usize, String, u64)> = Vec::new();
    for (i, r) in refs.iter().enumerate() {
        out.push(match resolve_local(r) {
            Local::Done(c) => Some(Ok(c)),
            Local::NotReady => Some(Err(NotReady::MapLoading)),
            Local::Yuna(source, n) => match yuna_cache_get(&source, n) {
                Some(answer) => Some(Ok(yuna_candidates(answer))),
                None => {
                    pending.push((i, source, n));
                    None
                }
            },
        });
    }
    if !pending.is_empty() && !yuna_backing_off() {
        let mut keys: Vec<(String, u64)> = pending.iter().map(|(_, s, n)| (s.clone(), *n)).collect();
        keys.sort_unstable();
        keys.dedup();
        let tripped = AtomicBool::new(false);
        let answers: HashMap<(String, u64), Option<u64>> = stream::iter(keys)
            .map(|(source, n)| {
                let tripped = &tripped;
                async move {
                    if tripped.load(Ordering::Relaxed) {
                        return None;
                    }
                    match yuna_lookup(&source, n).await {
                        Ok(answer) => Some(((source, n), answer)),
                        Err(()) => {
                            tripped.store(true, Ordering::Relaxed);
                            None
                        }
                    }
                }
            })
            .buffer_unordered(YUNA_CONCURRENCY)
            .filter_map(|a| async move { a })
            .collect()
            .await;
        if tripped.load(Ordering::Relaxed) {
            if let Ok(mut g) = yuna_backoff_until().lock() {
                *g = Some(Instant::now() + YUNA_BACKOFF);
            }
        }
        for (i, source, n) in &pending {
            if let Some(answer) = answers.get(&(source.clone(), *n)) {
                out[*i] = Some(Ok(yuna_candidates(*answer)));
            }
        }
    }
    out.into_iter().map(|a| a.unwrap_or(Err(NotReady::LookupFailed))).collect()
}

// ---------------------------------------------------------------------------
// The strict title match (after a real miss only)
// ---------------------------------------------------------------------------

/// Which resolve a title fallback runs for. Both answer an overflow or a
/// failure `NotReady::TitleDeferred` (Resolve sends it as `notReady`,
/// PlanSync as the outcome `deferred`); only the log line differs.
#[derive(Clone, Copy, Debug, PartialEq)]
enum FallbackMode {
    Resolve,
    PlanSync,
}

impl FallbackMode {
    fn label(self) -> &'static str {
        match self {
            FallbackMode::Resolve => "resolve",
            FallbackMode::PlanSync => "planSync",
        }
    }
}

/// What the title fallback reads besides the search: the cache, the
/// process-wide backoff and the Fribb split test. Production wires
/// `anilist_title_match`'s statics (`live_title_env`); tests inject their own,
/// so no test shares state with another or reaches AniList.
struct TitleEnv<'a> {
    cache: &'a Mutex<tm::TitleMatchCache>,
    backing_off: &'a (dyn Fn() -> bool + Sync),
    start_backoff: &'a (dyn Fn() + Sync),
    is_split: &'a (dyn Fn(&TitleRef) -> bool + Sync),
}

fn live_title_env() -> TitleEnv<'static> {
    TitleEnv {
        cache: tm::cache(),
        backing_off: &tm::backing_off,
        start_backoff: &tm::start_backoff,
        is_split: &title_ref_split,
    }
}

/// Whether Fribb splits the season a title-match ref speaks for (season 1 at
/// title level) into several cours: such a season is never matched by title.
fn title_ref_split(r: &TitleRef) -> bool {
    if r.media_type.as_deref() == Some("movie") {
        return false;
    }
    let Some(root) = al::parse_show_id(r.id.trim()) else { return false };
    if root.contains(':') {
        return false;
    }
    let s = r.season.unwrap_or(1);
    crate::anime_id_map::split_season_offsets(&crate::anime_id_map::rows_for_imdb(root), s).is_some()
}

/// The `root:season` key a ref's title match is indexed under (season 1 for
/// title level), or None when the ref may never be title-matched: no
/// parsable id, an exact AIOMetadata id, a season other than 1, or a
/// Fribb-split season.
fn title_root_key(r: &TitleRef, env: &TitleEnv<'_>) -> Option<String> {
    if r.anilist_id.is_some_and(|n| n > 0) || !matches!(r.season, None | Some(1)) {
        return None;
    }
    let root = al::parse_show_id(r.id.trim())?;
    if (env.is_split)(r) {
        return None;
    }
    Some(format!("{root}:{}", r.season.unwrap_or(1)))
}

/// The ref's hints, or None when it sent none the judge can use (no title,
/// no year, or a series with no episode count, which no candidate can pass).
fn title_hints(r: &TitleRef) -> Option<tm::TitleHints> {
    let is_movie = r.media_type.as_deref() == Some("movie");
    if !is_movie && !r.episodes.is_some_and(|n| n > 0) {
        return None;
    }
    tm::TitleHints::new(r.title.as_deref()?, r.year, r.episodes, is_movie)
}

/// The search text for a ref's lookup: its own title, trimmed and capped (the
/// judge compares normalized forms; AniList searches the readable one).
fn title_search_text(r: &TitleRef) -> String {
    r.title.as_deref().unwrap_or("").trim().chars().take(SEARCH_QUERY_MAX).collect()
}

fn title_candidate(r: &TitleRef, hit: tm::TitleHit) -> Candidate {
    let season = if r.media_type.as_deref() == Some("movie") { None } else { r.season };
    Candidate { anilist_id: hit.anilist_id, season, part: None, via: Some("title"), mal_id: hit.mal_id }
}

/// The strict title match over the answers of `resolve_refs`, in place. Only a
/// REAL miss (`Ok([])`, never not-ready) of a ref the match may judge is
/// touched (`title_root_key`):
///   * with hints: the cached answer, else one `search` (at most
///     `MAX_LOOKUPS_PER_CALL` per call, deduplicated by hints, one at a time
///     through the AniList pacer, never waiting out a 429 timeout, a spent
///     window or a long queue) judged by `tm::accept` and cached; a ref
///     over the cap or `TITLE_CALL_BUDGET`, whose lookup failed, or met
///     during the backoff is
///     `NotReady::TitleDeferred`, never a miss. A failure starts the backoff
///     and stops the call's remaining lookups.
///   * without hints (the hover card): the cache's root index only, never a
///     request.
///
/// Logs counts and ids only, never the title text.
async fn title_fallback<F, Fut>(
    refs: &[TitleRef],
    answers: &mut [Result<Vec<Candidate>, NotReady>],
    mode: FallbackMode,
    env: &TitleEnv<'_>,
    search: F,
) where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<tm::SearchMedia>, SearchFail>>,
{
    let mut waiting: Vec<(usize, tm::TitleHints, String)> = Vec::new();
    {
        let now = Instant::now();
        let Ok(mut cache) = env.cache.lock() else { return };
        for (i, r) in refs.iter().enumerate() {
            if !matches!(answers.get(i), Some(Ok(c)) if c.is_empty()) {
                continue;
            }
            let Some(root_key) = title_root_key(r, env) else { continue };
            match title_hints(r) {
                None => {
                    if let Some(hit) = cache.by_root(&root_key, now) {
                        answers[i] = Ok(vec![title_candidate(r, hit)]);
                    }
                }
                Some(hints) => match cache.get(&hints, now) {
                    Some(answer) => {
                        // Judged under another root maybe: this one has it too.
                        cache.note_root(root_key, &hints, now);
                        if let Some(hit) = answer {
                            answers[i] = Ok(vec![title_candidate(r, hit)]);
                        }
                    }
                    None => waiting.push((i, hints, root_key)),
                },
            }
        }
    }
    if waiting.is_empty() {
        return;
    }
    let blocked = (env.backing_off)();
    let mut asked: HashMap<tm::TitleHints, Option<tm::TitleHit>> = HashMap::new();
    let (mut lookups, mut matched, mut deferred) = (0usize, 0usize, 0usize);
    let mut failed = false;
    // The pacer could not let a lookup go in time (its own queue and
    // spacing): the rest of the call is deferred, but nothing failed, so no
    // backoff starts and the next call asks again.
    let mut busy = false;
    let started = Instant::now();
    for (i, hints, root_key) in waiting {
        // Every answer of the call waits on these lookups: past the call's
        // budget the rest are deferred (no backoff: nothing failed).
        let over_budget = lookups > 0 && started.elapsed() >= TITLE_CALL_BUDGET;
        let answer = if let Some(a) = asked.get(&hints) {
            if let Ok(mut cache) = env.cache.lock() {
                cache.note_root(root_key, &hints, Instant::now());
            }
            Some(*a)
        } else if blocked || failed || busy || over_budget || lookups >= tm::MAX_LOOKUPS_PER_CALL {
            None
        } else {
            lookups += 1;
            match search(title_search_text(&refs[i])).await {
                Ok(media) => {
                    let hit = tm::accept(&hints, &media);
                    if let Ok(mut cache) = env.cache.lock() {
                        cache.insert(hints.clone(), root_key, hit, Instant::now());
                    }
                    asked.insert(hints, hit);
                    Some(hit)
                }
                Err(SearchFail::Busy | SearchFail::Superseded) => {
                    busy = true;
                    None
                }
                Err(SearchFail::RateLimited | SearchFail::Failed) => {
                    failed = true;
                    (env.start_backoff)();
                    None
                }
            }
        };
        match answer {
            Some(Some(hit)) => {
                matched += 1;
                crate::devlog!(debug, LOG, "{}: title match anilist {}", mode.label(), hit.anilist_id);
                answers[i] = Ok(vec![title_candidate(&refs[i], hit)]);
            }
            Some(None) => {}
            None => {
                deferred += 1;
                answers[i] = Err(NotReady::TitleDeferred);
            }
        }
    }
    crate::devlog!(
        info, LOG,
        "{}: title match: {lookups} lookup(s), {matched} matched, {deferred} deferred{}",
        mode.label(),
        if blocked {
            " (backing off)"
        } else if failed {
            " (a lookup failed; backing off)"
        } else if busy {
            " (the AniList queue was busy)"
        } else {
            ""
        },
    );
}

// ---------------------------------------------------------------------------
// The public AniList search (title match and Fix match)
// ---------------------------------------------------------------------------

/// Longest search text (in chars) a SearchMedia call accepts.
const SEARCH_QUERY_MAX: usize = 200;
/// Most rows a SearchMedia call returns (the query's `perPage`).
const SEARCH_RESULTS_MAX: usize = 10;
/// Longest title text (in chars) a SearchMedia row carries.
const SEARCH_TEXT_MAX: usize = 200;

/// Why a public search gave no answer.
#[derive(Clone, Debug, PartialEq)]
enum SearchFail {
    /// A live 429 park or a spent window, or AniList answered 429: nothing
    /// was read.
    RateLimited,
    /// A `PaceWait::Within` search could not leave in time for the pacer's
    /// own queue and spacing: nothing was sent and AniList refused nothing.
    Busy,
    /// Transport, HTTP, GraphQL or decode error.
    Failed,
    /// A newer Fix match search started while this one waited for the pacer:
    /// nothing was sent.
    Superseded,
}

#[derive(Deserialize)]
struct SearchResp {
    #[serde(default)]
    data: Option<SearchData>,
    #[serde(default)]
    errors: Option<Vec<Value>>,
}

#[derive(Deserialize)]
struct SearchData {
    #[serde(rename = "Page")]
    page: Option<SearchPage>,
}

#[derive(Deserialize)]
struct SearchPage {
    #[serde(default, deserialize_with = "de_null_default")]
    media: Vec<Option<tm::SearchMedia>>,
}

/// The media of a search answer. Any GraphQL error, or no `Page`, is a
/// failure (never read as "no titles"), so it is never cached as a no-match.
fn parse_search(resp: SearchResp) -> Result<Vec<tm::SearchMedia>, SearchFail> {
    if resp.errors.as_ref().is_some_and(|e| !e.is_empty()) {
        return Err(SearchFail::Failed);
    }
    let page = resp.data.and_then(|d| d.page).ok_or(SearchFail::Failed)?;
    Ok(page.media.into_iter().flatten().collect())
}

/// How long one `resolve` / `planSync` call keeps starting title lookups (one
/// at a time at the pacer's spacing): a ref left after it is deferred like
/// one over `MAX_LOOKUPS_PER_CALL`, so the call's other answers are not held
/// for six paced lookups.
const TITLE_CALL_BUDGET: std::time::Duration = std::time::Duration::from_secs(4);

/// Longest a title-match lookup inside `resolve` / `planSync` may wait on the
/// AniList pacer (its queue and spacing; one gap at the degraded 30/min is
/// 2 s): every other ref of the call waits on it, so past this it is
/// deferred instead of queued. Only the queue held it back, so no title
/// backoff starts (a 429 or a spent window does start one).
const TITLE_LOOKUP_MAX_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// One title-match search (`tm::SEARCH_QUERY`, no token) through the shared
/// AniList client and pacer, no retry. A live 429 timeout or a spent window
/// answers `RateLimited` at once, and a pacer that cannot let it go within
/// `TITLE_LOOKUP_MAX_WAIT` answers `Busy`, both with nothing sent. `what` names the caller in the
/// log; neither the search text nor the URL is logged.
async fn search_public(q: &str, what: &str) -> Result<Vec<tm::SearchMedia>, SearchFail> {
    search_public_if(q, what, None, al::PaceWait::Within(TITLE_LOOKUP_MAX_WAIT)).await
}

/// `search_public` with an optional `still_wanted` guard (see
/// `al::post_public_paced_if`): false once the pacer lets the request go
/// sends nothing and answers `Superseded`. `wait` bounds the pacer wait (a
/// 429 timeout or a spent window always answers `RateLimited` at once).
async fn search_public_if(
    q: &str,
    what: &str,
    still_wanted: Option<&(dyn Fn() -> bool + Sync)>,
    wait: al::PaceWait,
) -> Result<Vec<tm::SearchMedia>, SearchFail> {
    let body = json!({ "query": tm::SEARCH_QUERY, "variables": { "q": q } });
    let sent = al::post_public_paced_if(&body, still_wanted, wait).await;
    let resp = match sent {
        Ok(r) => r,
        Err(al::PublicPostError::Blocked) => {
            crate::devlog!(warn, LOG, "{what}: AniList rate limit, not sent");
            return Err(SearchFail::RateLimited);
        }
        Err(al::PublicPostError::Busy) => {
            crate::devlog!(debug, LOG, "{what}: AniList queue busy, not sent");
            return Err(SearchFail::Busy);
        }
        Err(al::PublicPostError::Superseded) => {
            crate::devlog!(debug, LOG, "{what}: superseded by a newer search, not sent");
            return Err(SearchFail::Superseded);
        }
        Err(al::PublicPostError::Http(e)) => {
            crate::devlog!(warn, LOG, "{what} request failed: {}", crate::stremio::reqwest_err_for_log(&e));
            return Err(SearchFail::Failed);
        }
    };
    let status = resp.status().as_u16();
    if status == 429 {
        crate::devlog!(warn, LOG, "{what}: rate-limited");
        return Err(SearchFail::RateLimited);
    }
    if !resp.status().is_success() {
        crate::devlog!(warn, LOG, "{what}: HTTP {status}");
        return Err(SearchFail::Failed);
    }
    let parsed: SearchResp = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            crate::devlog!(warn, LOG, "{what} parse error: {}", crate::stremio::reqwest_err_for_log(&e));
            return Err(SearchFail::Failed);
        }
    };
    let out = parse_search(parsed);
    if out.is_err() {
        crate::devlog!(warn, LOG, "{what}: AniList answered an error");
    }
    out
}

/// The search text of a SearchMedia call: trimmed, never empty, at most
/// `SEARCH_QUERY_MAX` chars (a longer one is refused, not cut).
fn search_query(raw: &str) -> Option<String> {
    let q = raw.trim();
    (!q.is_empty() && q.chars().count() <= SEARCH_QUERY_MAX).then(|| q.to_string())
}

fn cap_text(s: &str) -> Option<String> {
    let t: String = s.trim().chars().take(SEARCH_TEXT_MAX).collect();
    (!t.is_empty()).then_some(t)
}

/// A cover URL the frontend may load (through the `/img` proxy): https, well
/// formed, bounded; anything else is dropped.
fn safe_cover(url: &str) -> Option<String> {
    let u = url.trim();
    (u.starts_with("https://") && crate::stremio::validate_url(u).is_ok()).then(|| u.to_string())
}

/// Whether `format` fits the asked kind (`series` / `movie`).
fn format_fits_kind(kind: Option<&str>, format: Option<&str>) -> bool {
    match kind {
        Some("movie") => format == Some("MOVIE"),
        Some("series") => matches!(format, Some("TV" | "TV_SHORT" | "ONA")),
        _ => false,
    }
}

/// The SearchMedia rows: AniList's order, with the rows whose format fits
/// `kind` moved first (stable), at most `SEARCH_RESULTS_MAX`, each id once.
fn search_rows(media: Vec<tm::SearchMedia>, kind: Option<&str>) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut media: Vec<tm::SearchMedia> = media.into_iter().filter(|m| m.id > 0 && seen.insert(m.id)).collect();
    media.sort_by_key(|m| !format_fits_kind(kind, m.format.as_deref()));
    media
        .into_iter()
        .take(SEARCH_RESULTS_MAX)
        .map(|m| {
            let titles = m.title.clone().unwrap_or_default();
            let title = [&titles.english, &titles.romaji, &titles.native]
                .into_iter()
                .flatten()
                .find_map(|t| cap_text(t));
            json!({
                "anilistId": m.id,
                "malId": m.id_mal.filter(|&i| i > 0),
                "title": title,
                "native": titles.native.as_deref().and_then(cap_text),
                "format": m.format.as_deref().and_then(cap_text),
                "year": m.start_date.as_ref().and_then(|d| d.year).or(m.season_year),
                "episodes": m.episodes,
                "cover": m.cover_image.as_ref().and_then(|c| c.medium.as_deref()).and_then(safe_cover),
            })
        })
        .collect()
}

/// The one entry a Planning write targets: a single candidate, or, for a
/// title-level series with several main rows, the season-1 one (planning a
/// series is planning its first season; a split first season plans its Part
/// 1). Any other tie, or any candidate with no season tag (an untagged row
/// may be the first season), is ambiguous: no write. At title level (`asked`
/// None) a series whose candidates have no season 1 (Fribb's season-1 row
/// carries no imdb_id or no AniList id) is ambiguous too: planning its
/// lowest listed season would put a later cour on the list. A ref that names
/// a season plans the candidate its exact-season resolution gave.
fn plan_target(candidates: &[Candidate], asked: Option<u32>) -> Option<u64> {
    match candidates {
        [] => None,
        [only] => match (asked, only.season) {
            (None, Some(s)) if s != 1 => None,
            // A lone later part of a split season (its Part 1 has no AniList
            // id) is a later cour, not the series' start.
            (None, _) if only.part.is_some_and(|p| p != 1) => None,
            _ => Some(only.anilist_id),
        },
        many => {
            if many.iter().any(|c| c.season.is_none()) {
                return None;
            }
            let low = many.iter().filter_map(|c| c.season).min()?;
            if low != 1 {
                return None;
            }
            let at_low: Vec<&Candidate> = many.iter().filter(|c| c.season == Some(low)).collect();
            match at_low.as_slice() {
                // A lone later part of the first season (Part 1 has no
                // AniList id) is ambiguous, not the series' start.
                [only] if only.part.is_some_and(|p| p != 1) => None,
                [only] => Some(only.anilist_id),
                // A split first season (every row a numbered part): its Part 1
                // is the series' start. Anything else tied is ambiguous.
                tied if tied.iter().all(|c| c.part.is_some()) => {
                    let mut first = tied.iter().filter(|c| c.part == Some(1));
                    let pick = first.next()?;
                    if first.next().is_some() {
                        return None;
                    }
                    Some(pick.anilist_id)
                }
                _ => None,
            }
        }
    }
}

// ---------------------------------------------------------------------------
// GraphQL documents and shapes
// ---------------------------------------------------------------------------

const VIEWER_QUERY: &str = "query { Viewer { id name mediaListOptions { scoreFormat } } }";

/// The snapshot's `MediaListCollection` field, `$userId` and `$chunk` left to
/// the document it sits in. One text for `SNAPSHOT_COLLECTION_QUERY` and the
/// combined first read (`snapshot_first_query`), so the two never drift.
macro_rules! snapshot_collection_field {
    ($chunk:literal) => {
        concat!(
            "MediaListCollection(userId: $userId, type: ANIME, perChunk: 500, chunk: ",
            $chunk,
            ", forceSingleCompletedList: true) {
    hasNextChunk
    lists {
      isCustomList
      entries {
        id mediaId status progress private repeat
        score(format: POINT_100)
        startedAt { year }
        updatedAt
        media { episodes }
      }
    }
  }"
        )
    };
}

const SNAPSHOT_COLLECTION_QUERY: &str =
    concat!("query ($userId: Int, $chunk: Int) {\n  ", snapshot_collection_field!("$chunk"), "\n}\n");

/// The snapshot's first request: the Viewer (id, name, score format) with
/// the first `FAV_READ_PAGES` favourite pages, plus, when the account id is
/// already known (`with_collection`), the list's first chunk. AniList allows
/// about 30 requests a minute and the pacer spaces them 2 s apart, so the
/// three reads a snapshot used to send one after another (Viewer, list,
/// favourites) took 4 to 8 s; a list of up to 500 titles and 200 favourites
/// is now ONE request, and all of it comes from the same server read.
/// Checked against AniList 2026-12-09: the combined document validates (its
/// complexity is under the cap of 500; the favourite pages stay at 8 response
/// keys, AniList's limit on one field).
fn snapshot_first_query(with_collection: bool) -> String {
    let fav = fav_pages_selection(&(1..=FAV_READ_PAGES).collect::<Vec<u32>>());
    let viewer = format!("Viewer {{ id name mediaListOptions {{ scoreFormat }} favourites {{ {fav}}} }}");
    if with_collection {
        format!("query ($userId: Int) {{\n  {viewer}\n  {}\n}}\n", snapshot_collection_field!("1"))
    } else {
        format!("query {{ {viewer} }}")
    }
}

const IMPORT_COLLECTION_QUERY: &str = "
query ($userId: Int, $chunk: Int) {
  MediaListCollection(userId: $userId, type: ANIME, status_in: [CURRENT, PLANNING], perChunk: 500, chunk: $chunk) {
    hasNextChunk
    lists {
      isCustomList
      entries {
        mediaId status progress
        media { idMal format episodes seasonYear title { english romaji } coverImage { large } genres }
      }
    }
  }
}
";

const MEDIA_DETAIL_QUERY: &str = "
query ($id: Int) {
  Media(id: $id, type: ANIME) {
    id
    title { english romaji native }
    format episodes season seasonYear status isFavourite isFavouriteBlocked siteUrl
    mediaListEntry { id status progress private score(format: POINT_100) startedAt { year } }
  }
}
";

const ENTRY_QUERY: &str = "
query ($id: Int) { Media(id: $id, type: ANIME) { id mediaListEntry { id status } } }
";

const PAGE_ENTRIES_QUERY: &str = "
query ($ids: [Int]) {
  Page(page: 1, perPage: 50) {
    media(id_in: $ids, type: ANIME) {
      id
      mediaListEntry {
        id status score(format: POINT_100) progress repeat notes hiddenFromStatusLists
        customLists(asArray: true) advancedScores startedAt { year } completedAt { year }
      }
    }
  }
}
";

/// The favourite flag before a toggle (it may be served from AniList's
/// lagging cache). No `pageInfo.total`: AniList documents `total` and
/// `lastPage` as not accurate, never to be used for logic (only `hasNextPage`).
const FAVOURITE_READ_QUERY: &str = "
query ($id: Int) {
  Media(id: $id, type: ANIME) { id isFavourite isFavouriteBlocked }
}
";

/// `pages` of a `Favourites` object's anime connection, aliased `p<page>`.
/// Page numbers are ours (integers), never input.
fn fav_pages_selection(pages: &[u32]) -> String {
    pages
        .iter()
        .map(|p| {
            format!("p{p}: anime(page: {p}, perPage: {FAV_PAGE_SIZE}) {{ pageInfo {{ hasNextPage }} nodes {{ id }} }} ")
        })
        .collect()
}

/// `ToggleFavourite` reading `pages` of the user's favourite anime in its own
/// payload, aliased `p<page>`.
fn toggle_favourite_mutation(pages: &[u32]) -> String {
    let sel = fav_pages_selection(pages);
    format!("mutation ($animeId: Int) {{ ToggleFavourite(animeId: $animeId) {{ {sel}}} }}")
}

/// The Viewer's favourite anime, `pages` of them in ONE request (aliased
/// `p<page>`, as the toggle payload reads them), so every page comes from
/// the same server read.
fn favourites_read_query(pages: &[u32]) -> String {
    let sel = fav_pages_selection(pages);
    format!("query {{ Viewer {{ favourites {{ {sel}}} }} }}")
}

const DELETE_ENTRY_MUTATION: &str = "
mutation ($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }
";

#[derive(Deserialize)]
struct ViewerResp {
    #[serde(rename = "Viewer", default)]
    viewer: Option<ViewerData>,
}

#[derive(Deserialize)]
struct ViewerData {
    id: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    name: String,
    #[serde(rename = "mediaListOptions", default)]
    options: Option<ListOptions>,
}

#[derive(Deserialize)]
struct ListOptions {
    #[serde(rename = "scoreFormat", default)]
    score_format: Option<String>,
}

#[derive(Deserialize)]
struct CollectionResp<E> {
    #[serde(rename = "MediaListCollection", default = "Option::default")]
    collection: Option<Collection<E>>,
}

#[derive(Deserialize)]
struct Collection<E> {
    #[serde(rename = "hasNextChunk", default)]
    has_next_chunk: Option<bool>,
    #[serde(default = "Option::default")]
    lists: Option<Vec<Option<ListGroup<E>>>>,
}

#[derive(Deserialize)]
struct ListGroup<E> {
    #[serde(rename = "isCustomList", default)]
    is_custom_list: Option<bool>,
    #[serde(default = "Option::default")]
    entries: Option<Vec<Option<E>>>,
}

#[derive(Deserialize, Default, Clone, Copy)]
struct YearOnly {
    #[serde(default)]
    year: Option<i32>,
}

#[derive(Deserialize, Default)]
struct EpisodesOnly {
    #[serde(default)]
    episodes: Option<u32>,
}

#[derive(Deserialize)]
struct SnapEntry {
    id: u64,
    #[serde(rename = "mediaId")]
    media_id: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    status: String,
    #[serde(default, deserialize_with = "de_null_default")]
    progress: u32,
    #[serde(default, deserialize_with = "de_null_default")]
    private: bool,
    #[serde(default, deserialize_with = "de_score100")]
    score: u32,
    #[serde(rename = "startedAt", default)]
    started_at: Option<YearOnly>,
    #[serde(rename = "updatedAt", default)]
    updated_at: Option<i64>,
    #[serde(default)]
    media: Option<EpisodesOnly>,
}

#[derive(Deserialize, Default)]
struct ImportTitle {
    #[serde(default)]
    english: Option<String>,
    #[serde(default)]
    romaji: Option<String>,
}

#[derive(Deserialize, Default)]
struct CoverImage {
    #[serde(default)]
    large: Option<String>,
}

#[derive(Deserialize, Default)]
struct ImportMedia {
    #[serde(rename = "idMal", default)]
    id_mal: Option<u64>,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    episodes: Option<u32>,
    #[serde(rename = "seasonYear", default)]
    season_year: Option<i32>,
    #[serde(default)]
    title: Option<ImportTitle>,
    #[serde(rename = "coverImage", default)]
    cover_image: Option<CoverImage>,
    #[serde(default)]
    genres: Option<Vec<Option<String>>>,
}

#[derive(Deserialize)]
struct ImportEntry {
    #[serde(rename = "mediaId")]
    media_id: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    status: String,
    #[serde(default, deserialize_with = "de_null_default")]
    progress: u32,
    #[serde(default)]
    media: Option<ImportMedia>,
}

#[derive(Deserialize)]
struct FavouritesResp {
    #[serde(rename = "Viewer", default)]
    viewer: Option<FavViewer>,
}

#[derive(Deserialize)]
struct FavViewer {
    /// The aliased pages (`p<page>`) of `favourites_read_query`.
    #[serde(default)]
    favourites: Option<HashMap<String, Option<FavConnection>>>,
}

impl FavouritesResp {
    fn pages(self) -> Vec<FavPage> {
        fav_pages_from(self.viewer.and_then(|v| v.favourites).unwrap_or_default())
    }
}

/// What `snapshot_first_query` answers.
#[derive(Deserialize)]
struct SnapshotFirstResp {
    #[serde(rename = "Viewer", default)]
    viewer: Option<SnapshotViewer>,
    /// Present only when the query asked for it (`with_collection`).
    #[serde(rename = "MediaListCollection", default = "Option::default")]
    collection: Option<Collection<SnapEntry>>,
}

#[derive(Deserialize)]
struct SnapshotViewer {
    id: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    name: String,
    #[serde(rename = "mediaListOptions", default)]
    options: Option<ListOptions>,
    /// The aliased favourite pages (`p<page>`), as `FavViewer` reads them.
    #[serde(default)]
    favourites: Option<HashMap<String, Option<FavConnection>>>,
}

#[derive(Deserialize)]
struct FavConnection {
    #[serde(rename = "pageInfo", default)]
    page_info: Option<PageInfo>,
    #[serde(default)]
    nodes: Option<Vec<Option<IdOnly>>>,
}

#[derive(Deserialize)]
struct PageInfo {
    #[serde(rename = "hasNextPage", default)]
    has_next_page: Option<bool>,
}

#[derive(Deserialize)]
struct IdOnly {
    id: u64,
}

#[derive(Deserialize)]
struct DetailTitle {
    #[serde(default)]
    english: Option<String>,
    #[serde(default)]
    romaji: Option<String>,
    #[serde(default)]
    native: Option<String>,
}

#[derive(Deserialize)]
struct DetailEntry {
    id: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    status: String,
    #[serde(default, deserialize_with = "de_null_default")]
    progress: u32,
    #[serde(default, deserialize_with = "de_null_default")]
    private: bool,
    #[serde(default, deserialize_with = "de_score100")]
    score: u32,
    #[serde(rename = "startedAt", default)]
    started_at: Option<YearOnly>,
}

#[derive(Deserialize)]
struct DetailMedia {
    id: u64,
    #[serde(default)]
    title: Option<DetailTitle>,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    episodes: Option<u32>,
    #[serde(default)]
    season: Option<String>,
    #[serde(rename = "seasonYear", default)]
    season_year: Option<i32>,
    #[serde(default)]
    status: Option<String>,
    #[serde(rename = "isFavourite", default, deserialize_with = "de_null_default")]
    is_favourite: bool,
    #[serde(rename = "isFavouriteBlocked", default, deserialize_with = "de_null_default")]
    is_favourite_blocked: bool,
    #[serde(rename = "siteUrl", default)]
    site_url: Option<String>,
    #[serde(rename = "mediaListEntry", default)]
    entry: Option<DetailEntry>,
}

#[derive(Deserialize)]
struct MediaResp<M> {
    #[serde(rename = "Media", default = "Option::default")]
    media: Option<M>,
}

#[derive(Deserialize, Clone, Default)]
struct EntryRef {
    id: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    status: String,
    // The rest is read only by PAGE_ENTRIES_QUERY, for the planSync removal:
    // whatever the user put on the entry since Aura created it.
    #[serde(default, deserialize_with = "de_score100")]
    score: u32,
    #[serde(default, deserialize_with = "de_null_default")]
    progress: u32,
    #[serde(default, deserialize_with = "de_null_default")]
    repeat: u32,
    #[serde(default, deserialize_with = "de_null_default")]
    notes: String,
    #[serde(rename = "hiddenFromStatusLists", default, deserialize_with = "de_null_default")]
    hidden_from_status_lists: bool,
    /// `customLists(asArray: true)`: `[{ name, enabled }]`, or null.
    #[serde(rename = "customLists", default)]
    custom_lists: Option<Value>,
    /// `advancedScores`: `{ "<category>": <number> }`, or null.
    #[serde(rename = "advancedScores", default)]
    advanced_scores: Option<Value>,
    #[serde(rename = "startedAt", default)]
    started_at: Option<YearOnly>,
    #[serde(rename = "completedAt", default)]
    completed_at: Option<YearOnly>,
}

impl EntryRef {
    /// True when the entry carries anything Aura's PLANNING create never
    /// writes (a score, progress, rewatches, notes, custom lists, hidden
    /// from status lists, dates): the user has made it their own, on Aura
    /// or on the AniList site, so a Queue removal must not delete it.
    fn has_user_data(&self) -> bool {
        let custom = self.custom_lists.as_ref().and_then(Value::as_array).is_some_and(|lists| {
            lists.iter().any(|l| l.get("enabled").and_then(Value::as_bool) == Some(true))
        });
        let advanced = self.advanced_scores.as_ref().and_then(Value::as_object).is_some_and(|m| {
            m.values().any(|v| v.as_f64().is_some_and(|n| n.is_finite() && n > 0.0))
        });
        let dated = |d: &Option<YearOnly>| d.is_some_and(|d| d.year.is_some());
        self.score > 0
            || self.progress > 0
            || self.repeat > 0
            || !self.notes.trim().is_empty()
            || self.hidden_from_status_lists
            || custom
            || advanced
            || dated(&self.started_at)
            || dated(&self.completed_at)
    }
}

#[derive(Deserialize)]
struct MediaEntryRef {
    id: u64,
    #[serde(rename = "mediaListEntry", default)]
    entry: Option<EntryRef>,
}

#[derive(Deserialize)]
struct PageResp {
    #[serde(rename = "Page", default)]
    page: Option<PageMedia>,
}

#[derive(Deserialize)]
struct PageMedia {
    #[serde(default)]
    media: Option<Vec<Option<MediaEntryRef>>>,
}

#[derive(Deserialize)]
struct FavouriteState {
    #[serde(rename = "isFavourite", default, deserialize_with = "de_null_default")]
    is_favourite: bool,
    #[serde(rename = "isFavouriteBlocked", default, deserialize_with = "de_null_default")]
    is_favourite_blocked: bool,
}

#[derive(Deserialize)]
struct FavouriteReadResp {
    #[serde(rename = "Media", default)]
    media: Option<FavouriteState>,
}

/// `ToggleFavourite`'s payload: the aliased pages (`p<page>`).
#[derive(Deserialize)]
struct ToggleFavouriteResp {
    #[serde(rename = "ToggleFavourite", default)]
    toggle: Option<HashMap<String, Option<FavConnection>>>,
}

/// One page of the user's favourite anime as an aliased read returned it (the
/// toggle payload or `favourites_read_query`).
#[derive(Debug, Clone, PartialEq)]
struct FavPage {
    page: u32,
    has_next: Option<bool>,
    ids: Vec<u64>,
}

/// The aliased pages (`p<page>`) in page order; any other key, or a null
/// page, is skipped.
fn fav_pages_from(map: HashMap<String, Option<FavConnection>>) -> Vec<FavPage> {
    let mut out: Vec<FavPage> = map
        .into_iter()
        .filter_map(|(alias, conn)| {
            let page = alias.strip_prefix('p')?.parse::<u32>().ok()?;
            let conn = conn?;
            Some(FavPage {
                page,
                has_next: conn.page_info.and_then(|p| p.has_next_page),
                ids: conn.nodes.unwrap_or_default().into_iter().flatten().map(|n| n.id).collect(),
            })
        })
        .collect();
    out.sort_by_key(|p| p.page);
    out
}

impl ToggleFavouriteResp {
    fn pages(self) -> Vec<FavPage> {
        fav_pages_from(self.toggle.unwrap_or_default())
    }
}

#[derive(Deserialize)]
struct DeleteResp {
    #[serde(rename = "DeleteMediaListEntry", default)]
    delete: Option<DeleteFlag>,
}

#[derive(Deserialize)]
struct DeleteFlag {
    #[serde(default, deserialize_with = "de_null_default")]
    deleted: bool,
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async fn read_viewer(token: &str) -> Result<ViewerData, AnilistError> {
    let resp: ViewerResp = al::graphql_post(token, VIEWER_QUERY, json!({})).await?;
    resp.viewer.ok_or(AnilistError::MissingData)
}

/// Every entry of the user's anime list, chunk by chunk: status lists first,
/// then custom lists. Custom lists are kept because an entry flagged
/// `hiddenFromStatusLists` appears ONLY in its custom lists; an entry in both
/// comes back twice, and every caller dedupes by `mediaId` (the status-list
/// copy, read first, wins; both copies are the same MediaList anyway).
async fn read_collection<E: DeserializeOwned>(
    token: &str,
    query: &str,
    user_id: u64,
) -> Result<Vec<E>, AnilistError> {
    read_collection_after(token, query, user_id, None).await
}

/// `read_collection`, with chunk 1 already read (`first`, from the combined
/// first request): only chunks 2 onward are asked for, and only while
/// `hasNextChunk` says there are more. `None` reads from chunk 1.
async fn read_collection_after<E: DeserializeOwned>(
    token: &str,
    query: &str,
    user_id: u64,
    first: Option<Collection<E>>,
) -> Result<Vec<E>, AnilistError> {
    let mut out = Vec::new();
    let mut custom = Vec::new();
    let mut chunk = 1;
    if let Some(coll) = first {
        if !fold_collection_chunk(coll, &mut out, &mut custom) {
            out.append(&mut custom);
            return Ok(out);
        }
        chunk = 2;
    }
    while chunk <= MAX_CHUNKS {
        let resp: CollectionResp<E> =
            al::graphql_post(token, query, json!({ "userId": user_id, "chunk": chunk })).await?;
        let Some(coll) = resp.collection else { break };
        if !fold_collection_chunk(coll, &mut out, &mut custom) {
            break;
        }
        chunk += 1;
    }
    out.append(&mut custom);
    Ok(out)
}

/// One chunk's entries into `out` (status lists) and `custom` (custom lists).
/// `true`: AniList has a next chunk.
fn fold_collection_chunk<E>(coll: Collection<E>, out: &mut Vec<E>, custom: &mut Vec<E>) -> bool {
    for group in coll.lists.unwrap_or_default().into_iter().flatten() {
        let entries = group.entries.unwrap_or_default().into_iter().flatten();
        if group.is_custom_list == Some(true) {
            custom.extend(entries);
        } else {
            out.extend(entries);
        }
    }
    coll.has_next_chunk == Some(true)
}

/// What one aliased batch of favourite pages showed.
#[derive(Debug, PartialEq)]
enum FavFold {
    /// The list ended inside the batch (a page without a next one, or a page
    /// missing from the answer).
    Done,
    /// Every page had a next one: read on from the batch's last page.
    More,
    /// The batch's first page, re-read from the previous batch, came back
    /// different: the list changed before it between the two requests, so a
    /// title may have crossed into a page already read (and been dropped).
    Shifted,
}

/// Folds one batch (`pages`, answered as `got`) into `ids`. A batch after the
/// first starts by re-reading the previous batch's last page (`overlap`, as
/// the previous request saw it): any change before that page between the two
/// requests moves its ids, and a strict read reports `Shifted` rather than
/// keep a list that may have lost a title. A non-strict read keeps the
/// re-read page's ids too (duplicates are dropped by the caller), which
/// recovers a title that crossed into it.
fn fav_fold(ids: &mut Vec<u64>, overlap: Option<&FavPage>, got: &[FavPage], pages: &[u32], strict: bool) -> FavFold {
    for (i, &want) in pages.iter().enumerate() {
        let Some(p) = got.iter().find(|p| p.page == want) else { return FavFold::Done };
        match overlap {
            Some(prev) if i == 0 && prev.page == want => {
                if prev.ids != p.ids {
                    if strict {
                        return FavFold::Shifted;
                    }
                    ids.extend_from_slice(&p.ids);
                }
            }
            _ => ids.extend_from_slice(&p.ids),
        }
        if p.has_next != Some(true) {
            return FavFold::Done;
        }
    }
    FavFold::More
}

/// One pass over the favourites list, `FAV_READ_PAGES` pages a request.
/// `None`: a strict pass saw the list move between its requests.
/// `first`: pages 1 to `FAV_READ_PAGES` already read (the combined first
/// request), used in place of the pass's first request.
async fn read_favourites_pass(
    token: &str,
    strict: bool,
    mut first: Option<Vec<FavPage>>,
) -> Result<Option<Vec<u64>>, AnilistError> {
    let mut ids = Vec::new();
    let mut overlap: Option<FavPage> = None;
    let mut start = 1;
    loop {
        let end = (start + FAV_READ_PAGES - 1).min(MAX_FAV_PAGES);
        let pages: Vec<u32> = (start..=end).collect();
        let got = match first.take() {
            Some(got) if start == 1 => got,
            _ => {
                let resp: FavouritesResp =
                    al::graphql_post(token, &favourites_read_query(&pages), json!({})).await?;
                resp.pages()
            }
        };
        match fav_fold(&mut ids, overlap.as_ref(), &got, &pages, strict) {
            FavFold::Shifted => return Ok(None),
            FavFold::Done => break,
            FavFold::More if end >= MAX_FAV_PAGES => break,
            FavFold::More => {
                overlap = got.into_iter().find(|p| p.page == end);
                start = end;
            }
        }
    }
    let mut seen = HashSet::new();
    ids.retain(|id| seen.insert(*id));
    Ok(Some(ids))
}

/// The Viewer's favourite anime. A list of up to `FAV_READ_PAGES` pages (200)
/// is ONE request, so every page comes from the same server read: paged one
/// request at a time, a removal landing between two requests (Aura's own
/// toggle surfacing as AniList's cache catches up, or a change on another
/// device) shifted a title into a page already read, and the snapshot then
/// reported it as not a favourite. A longer list overlaps its requests by a
/// page and is read again when that page moved; the last pass keeps every
/// title it saw.
/// `first`: the first request's pages, already read (the combined snapshot
/// read); only the first pass uses them, a re-read asks again.
async fn read_favourites(token: &str, mut first: Option<Vec<FavPage>>) -> Result<Vec<u64>, AnilistError> {
    for attempt in 1..FAV_READ_ATTEMPTS {
        if let Some(ids) = read_favourites_pass(token, true, first.take()).await? {
            return Ok(ids);
        }
        crate::devlog!(debug, LOG, "favourites: the list changed between requests (pass {attempt}); reading it again");
    }
    let ids = read_favourites_pass(token, false, first.take()).await?;
    Ok(ids.unwrap_or_default())
}

/// `mediaListEntry` (id, status and the user-data fields `has_user_data`
/// reads) for `ids`, one request per 50 (the Page
/// `perPage` max). A media AniList does not know is absent from the map.
async fn read_entries(token: &str, ids: &[u64]) -> Result<HashMap<u64, Option<EntryRef>>, AnilistError> {
    let mut out = HashMap::new();
    for chunk in ids.chunks(PAGE_IDS_MAX) {
        let resp: PageResp = al::graphql_post(token, PAGE_ENTRIES_QUERY, json!({ "ids": chunk })).await?;
        for m in resp.page.and_then(|p| p.media).unwrap_or_default().into_iter().flatten() {
            out.insert(m.id, m.entry);
        }
    }
    Ok(out)
}

async fn read_entry(token: &str, anilist_id: u64) -> Result<Option<EntryRef>, AnilistError> {
    let resp: MediaResp<MediaEntryRef> = al::graphql_post(token, ENTRY_QUERY, json!({ "id": anilist_id })).await?;
    Ok(resp.media.ok_or(AnilistError::NotFound)?.entry)
}

/// The title's favourite flag. It may lag a recent toggle (see the module doc).
async fn read_favourite(token: &str, anilist_id: u64) -> Result<FavouriteState, AnilistError> {
    let resp: FavouriteReadResp =
        al::graphql_post(token, FAVOURITE_READ_QUERY, json!({ "id": anilist_id })).await?;
    resp.media.ok_or(AnilistError::NotFound)
}

fn private_if_enabled() -> Option<bool> {
    crate::settings::snapshot().anilist_private_entries.then_some(true)
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/// One `resolve` result row. Answered per ref: an IMDb ref that meets a Fribb
/// map still loading is `{key, notReady: true}` (NOT a miss: the caller asks
/// again later), while the kitsu / mal / anidb / anilist refs of the same
/// batch, which need no map, are answered as usual. A failed yuna.moe lookup
/// answers `notReady` too: the frontend's only per-ref "ask again" shape, so
/// it is never cached as "not matched" for the hour.
fn resolve_row(key: &str, answer: Result<Vec<Candidate>, NotReady>) -> Value {
    match answer {
        Ok(candidates) => json!({ "key": key, "candidates": candidates }),
        Err(_) => json!({ "key": key, "notReady": true }),
    }
}

/// The cour offsets of the ref's season when Fribb splits it (Slime Season 2:
/// `[0, 12]`), sent as `cours` beside the candidates so the frontend keys its
/// cache by COUR rather than by episode: an unsplit season never re-resolves
/// as episodes are watched, and a split one only when the cour changes. None
/// for anything the episode cannot change (an exact AIOMetadata id, a movie,
/// a non-IMDb id, title level, Specials).
fn split_offsets_for(r: &TitleRef) -> Option<Vec<u32>> {
    let (root, s) = split_scope(r)?;
    crate::anime_id_map::split_season_offsets(&crate::anime_id_map::rows_for_imdb(root), s)
}

/// The IMDb root of a pick ref whose season a split can concern: a series
/// (not a movie) on an IMDb id, at title level or a season above 0.
fn pick_split_root(r: &TitleRef) -> Option<&str> {
    if r.media_type.as_deref() == Some("movie") || r.season == Some(0) {
        return None;
    }
    let root = al::parse_show_id(r.id.trim())?;
    (!root.contains(':')).then_some(root)
}

/// Whether the ref's pick is ignored: Fribb splits its season into cours.
fn pick_ignored(r: &TitleRef) -> bool {
    r.pick && r.anilist_id.is_some_and(|n| n > 0) && pick_split_root(r).is_some() && title_ref_split(r)
}

/// The IMDb root and season of a ref whose season a split can concern. A
/// user's pick does not hide the split (`TitleRef::pick`).
fn split_scope(r: &TitleRef) -> Option<(&str, u32)> {
    if (!r.pick && r.anilist_id.is_some_and(|n| n > 0)) || r.media_type.as_deref() == Some("movie") {
        return None;
    }
    let s = r.season.filter(|s| *s > 0)?;
    let root = al::parse_show_id(r.id.trim())?;
    if root.contains(':') {
        return None;
    }
    Some((root, s))
}

/// The parts of the ref's split season (each cour's offset and exact ids), sent
/// as `parts` beside `cours` so the Detail page can label and switch them
/// without another lookup (a part is picked with `episode = offset + 1`).
/// None wherever `cours` is, and also for a split whose cours share an offset.
fn split_parts_for(r: &TitleRef) -> Option<Vec<CourPart>> {
    let (root, s) = split_scope(r)?;
    season_parts(&crate::anime_id_map::rows_for_imdb(root), s)
}

/// What season `s` of an IMDb-rooted anime names, for the Simkl hero row
/// (Simkl keeps one anime row per cour, so the IMDb id alone names the wrong
/// one past the first): the same exact Fribb rules as the AniList row.
#[derive(Debug, PartialEq)]
pub(crate) enum SeasonCour {
    /// Fribb has no row for the title (not a known anime, or the map is not
    /// loaded yet): nothing to narrow by.
    Unknown,
    /// Fribb lists ONE main-run entry for the whole title (untagged, or tagged
    /// with this season): Simkl has one row for the show too, so the title's
    /// own ids (its IMDb id included) name it.
    OneEntry { anilist: Option<u64>, mal: Option<u64> },
    /// The season's own cour (the episode's cour of a split season).
    Cour { anilist: Option<u64>, mal: Option<u64> },
    /// Several entries and none is exactly this season's: never a guess.
    Unresolved,
}

pub(crate) fn season_cour_ids(imdb: &str, season: u32, episode: Option<u32>) -> (SeasonCour, Option<Vec<CourPart>>) {
    season_cour_from_rows(&crate::anime_id_map::rows_for_imdb(imdb), season, episode)
}

fn season_cour_from_rows(
    rows: &[crate::anime_id_map::AnimeIdRow],
    season: u32,
    episode: Option<u32>,
) -> (SeasonCour, Option<Vec<CourPart>>) {
    if rows.is_empty() {
        return (SeasonCour::Unknown, None);
    }
    let parts = if season > 0 { season_parts(rows, season) } else { None };
    let mains: Vec<&crate::anime_id_map::AnimeIdRow> =
        rows.iter().filter(|r| r.is_main && row_season(r) != Some(0)).collect();
    if season == 0 {
        return (SeasonCour::Unresolved, None);
    }
    // One entry for the whole title: an untagged one (One Piece: one
    // absolute-numbered row, which Simkl also keeps as one) speaks for every
    // season; one tagged with THIS season is that season's. One tagged with
    // another season is another cour (Frieren season 2 before Fribb lists it):
    // never the answer.
    if let [only] = mains.as_slice() {
        return match row_season(only) {
            Some(s) if s != season => (SeasonCour::Unresolved, parts),
            _ => (SeasonCour::OneEntry { anilist: only.anilist_id, mal: only.mal_id }, parts),
        };
    }
    match exact_season_row(rows, season, episode) {
        Some(r) if r.anilist_id.is_some() || r.mal_id.is_some() => {
            (SeasonCour::Cour { anilist: r.anilist_id, mal: r.mal_id }, parts)
        }
        _ => (SeasonCour::Unresolved, parts),
    }
}

async fn action_resolve(refs: Vec<TitleRef>) -> Result<Value, String> {
    if refs.len() > RESOLVE_MAX {
        return Err("too_many".to_string());
    }
    let mut results = Vec::with_capacity(refs.len());
    let mut matched = 0usize;
    let (mut not_ready, mut lookup_failed) = (0usize, 0usize);
    let mut answers = resolve_refs(&refs).await;
    title_fallback(&refs, &mut answers, FallbackMode::Resolve, &live_title_env(), |q| async move {
        search_public(&q, "resolve title search").await
    })
    .await;
    for (r, answer) in refs.iter().zip(answers) {
        match &answer {
            Ok(c) if !c.is_empty() => matched += 1,
            Ok(_) => {}
            Err(NotReady::MapLoading) => not_ready += 1,
            Err(NotReady::LookupFailed) => lookup_failed += 1,
            // Counted and logged by `title_fallback`.
            Err(NotReady::TitleDeferred) => {}
        }
        let answered = answer.is_ok();
        let mut row = resolve_row(&r.key, answer);
        if answered {
            if let (Some(cours), Some(obj)) = (split_offsets_for(r), row.as_object_mut()) {
                obj.insert("cours".to_string(), json!(cours));
                if let Some(parts) = split_parts_for(r) {
                    obj.insert("parts".to_string(), json!(parts));
                }
            }
        }
        results.push(row);
    }
    if not_ready > 0 {
        crate::devlog!(info, LOG, "resolve: the id map is not loaded yet; {not_ready} ref(s) answered not_ready");
    }
    if lookup_failed > 0 {
        crate::devlog!(info, LOG, "resolve: yuna.moe lookup failed; {lookup_failed} ref(s) answered not_ready");
    }
    let ignored = refs.iter().filter(|r| pick_ignored(r)).count();
    if ignored > 0 {
        crate::devlog!(info, LOG, "resolve: {ignored} Fix match pick(s) ignored on a season Fribb splits into cours");
    }
    crate::devlog!(debug, LOG, "resolve: {} ref(s), {matched} matched", refs.len());
    Ok(json!({ "results": results }))
}

/// Set once AniList refuses the combined first read's document (a validation
/// or complexity error, a 400), never on a passing server fault: every later
/// snapshot in this run goes back to the separate reads instead of spending a
/// request on a refusal each time.
static SNAPSHOT_COMBINED_REFUSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// What a failed combined first read means. `Fallback`: read the snapshot the
/// old way (Viewer, list, favourites, one request each) right now; `refused`
/// also stops trying the combined read for the rest of the run. Every other
/// error (a refused token, a 429, the network) is the snapshot's error, as it
/// was for the separate reads.
#[derive(Debug, PartialEq)]
enum FirstReadFail {
    Fallback { refused: bool },
    Fail,
}

fn first_read_fail(e: &AnilistError) -> FirstReadFail {
    match e {
        AnilistError::BadRequest(_) | AnilistError::HttpStatus(400) => FirstReadFail::Fallback { refused: true },
        // Any other GraphQL error may pass (an "Internal Server Error" in a
        // 200): only this snapshot is read the separate way.
        AnilistError::GraphQL(_) => FirstReadFail::Fallback { refused: false },
        // A 404: the cached account id no longer names a user (AniList
        // answers "User not found" on the list field). The Viewer read of the
        // old path re-learns it.
        AnilistError::NotFound | AnilistError::MissingData | AnilistError::Decode(_) => {
            FirstReadFail::Fallback { refused: false }
        }
        _ => FirstReadFail::Fail,
    }
}

/// The Viewer, the whole list and the favourite ids: one request for most
/// accounts (`snapshot_first_query`), more only for a list past 500 titles or
/// past 200 favourites. The account id comes from the cache; on the first
/// snapshot of a grant it is not known yet, so that one read takes the
/// Viewer and favourites together and the list after it (two requests).
async fn snapshot_reads(token: &str, scope: &str) -> Result<(ViewerData, Vec<SnapEntry>, Vec<u64>), String> {
    use std::sync::atomic::Ordering as AtomicOrdering;
    if !SNAPSHOT_COMBINED_REFUSED.load(AtomicOrdering::Relaxed) {
        let cached = viewer_id_cached(token);
        let query = snapshot_first_query(cached.is_some());
        let vars = cached.map_or_else(|| json!({}), |id| json!({ "userId": id }));
        match al::graphql_post::<_, SnapshotFirstResp>(token, &query, vars).await {
            Ok(resp) => {
                let Some(v) = resp.viewer else {
                    return Err(err_code(AnilistError::MissingData, token, scope, "snapshot viewer"));
                };
                viewer_id_remember(token, v.id);
                // A token belongs to one account for its whole life, so the
                // cached id matches; a list read for any other id is dropped.
                let first_chunk = resp.collection.filter(|_| cached == Some(v.id));
                let first_favs = fav_pages_from(v.favourites.unwrap_or_default());
                let viewer = ViewerData { id: v.id, name: v.name, options: v.options };
                let entries: Vec<SnapEntry> =
                    read_collection_after(token, SNAPSHOT_COLLECTION_QUERY, viewer.id, first_chunk)
                        .await
                        .map_err(|e| err_code(e, token, scope, "snapshot list"))?;
                let favourites = read_favourites(token, Some(first_favs))
                    .await
                    .map_err(|e| err_code(e, token, scope, "snapshot favourites"))?;
                return Ok((viewer, entries, favourites));
            }
            Err(e) => match first_read_fail(&e) {
                FirstReadFail::Fail => return Err(err_code(e, token, scope, "snapshot")),
                FirstReadFail::Fallback { refused } => {
                    if refused {
                        SNAPSHOT_COMBINED_REFUSED.store(true, AtomicOrdering::Relaxed);
                    }
                    crate::devlog!(
                        warn, LOG,
                        "snapshot: the combined read failed ({}); reading the list the separate way{}",
                        err_text(&e),
                        if refused { " from now on" } else { "" },
                    );
                }
            },
        }
    }
    let viewer = read_viewer(token).await.map_err(|e| err_code(e, token, scope, "snapshot viewer"))?;
    let entries: Vec<SnapEntry> = read_collection(token, SNAPSHOT_COLLECTION_QUERY, viewer.id)
        .await
        .map_err(|e| err_code(e, token, scope, "snapshot list"))?;
    viewer_id_remember(token, viewer.id);
    let favourites = read_favourites(token, None).await.map_err(|e| err_code(e, token, scope, "snapshot favourites"))?;
    Ok((viewer, entries, favourites))
}

async fn action_snapshot(token: &str, scope: &str) -> Result<Value, String> {
    let (viewer, entries, mut favourites) = snapshot_reads(token, scope).await?;
    // The list's length as AniList served it (followed by `hasNextPage`):
    // where a toggle payload looks for the end of a long list.
    fav_len_set(&fav_account(viewer.id), favourites.len() as u64);
    // The list may still lag a toggle Aura made: its own result stands.
    let overridden = fav_recent_overlay_list(&fav_account(viewer.id), &mut favourites, Instant::now());
    if overridden > 0 {
        crate::devlog!(debug, LOG, "snapshot: {overridden} favourite(s) held at Aura's own recent toggle");
    }

    let mut seen = HashSet::new();
    let out: Vec<Value> = entries
        .into_iter()
        .filter(|e| seen.insert(e.media_id))
        .map(|e| {
            json!({
                "mediaId": e.media_id,
                "entryId": e.id,
                "status": e.status,
                "progress": e.progress,
                "episodes": e.media.and_then(|m| m.episodes),
                "score100": e.score,
                "private": e.private,
                "started": e.started_at.and_then(|d| d.year).is_some(),
                "updatedAt": e.updated_at.unwrap_or(0),
            })
        })
        .collect();
    crate::devlog!(
        info, LOG,
        "snapshot: {} entr(ies), {} favourite(s)",
        out.len(), favourites.len(),
    );
    Ok(json!({
        "viewer": {
            "id": viewer.id,
            "name": viewer.name,
            "scoreFormat": viewer.options.and_then(|o| o.score_format).unwrap_or_else(|| "POINT_100".to_string()),
        },
        "entries": out,
        "favourites": favourites,
    }))
}

async fn action_media(token: &str, scope: &str, anilist_id: u64) -> Result<Value, String> {
    let resp: MediaResp<DetailMedia> = al::graphql_post(token, MEDIA_DETAIL_QUERY, json!({ "id": anilist_id }))
        .await
        .map_err(|e| media_err_code(e, token, scope))?;
    let Some(m) = resp.media else {
        return Err(media_err_code(AnilistError::NotFound, token, scope));
    };
    let title = m
        .title
        .and_then(|t| {
            [t.english, t.romaji, t.native]
                .into_iter()
                .flatten()
                .map(|s| s.trim().to_string())
                .find(|s| !s.is_empty())
        })
        .unwrap_or_default();
    let entry = m.entry.map(|e| {
        json!({
            "entryId": e.id,
            "status": e.status,
            "progress": e.progress,
            "score100": e.score,
            "private": e.private,
            "started": e.started_at.and_then(|d| d.year).is_some(),
        })
    });
    // `isFavourite` may still lag a toggle Aura made: the state it reported
    // stands. The account is looked up only while a mark is live (an unknown
    // grant costs one Viewer read then, and a failed one just skips the hold).
    let now = Instant::now();
    let viewer = if fav_recent_any_live(now) { viewer_id(token).await.ok() } else { None };
    let is_favourite = viewer
        .and_then(|v| fav_recent_get(&fav_account(v), anilist_id, now))
        .and_then(FavMark::shown)
        .unwrap_or(m.is_favourite);
    Ok(json!({
        "id": m.id,
        "title": title,
        "format": m.format,
        "episodes": m.episodes,
        "season": m.season,
        "seasonYear": m.season_year,
        "status": m.status,
        "isFavourite": is_favourite,
        "isFavouriteBlocked": m.is_favourite_blocked,
        "siteUrl": m.site_url,
        "entry": entry,
    }))
}

fn status_static(s: &str) -> Option<&'static str> {
    match s {
        "COMPLETED" => Some("COMPLETED"),
        "CURRENT" => Some("CURRENT"),
        "PLANNING" => Some("PLANNING"),
        _ => None,
    }
}

async fn action_set_score(
    token: &str,
    scope: &str,
    anilist_id: u64,
    score_raw: u32,
    status_if_new: &str,
) -> Result<Value, String> {
    if score_raw > 100 || anilist_id == 0 {
        crate::devlog!(warn, LOG, "setScore: refused out-of-range input (id={anilist_id} score={score_raw})");
        return Err(E_FAILED.to_string());
    }
    let Some(status_new) = status_static(status_if_new) else {
        crate::devlog!(warn, LOG, "setScore: refused an unknown statusIfNew");
        return Err(E_FAILED.to_string());
    };
    // The read and the save run under the list write lock, and a create is
    // guarded (`WriteCheck`): "no entry, so create with statusIfNew" must not
    // land after a scrobble or a History run saved the title meanwhile (a
    // queued COMPLETED would be demoted to CURRENT). The shutdown flush does
    // not queue for the lock; the check catches it right before the send.
    let _write = al::list_write_lock().lock().await;
    let only = [anilist_id];
    // Superseded once: read again, and send the score alone if an entry is
    // there now.
    let mut retried = false;
    loop {
        let read_at = Instant::now();
        let existing = read_entry(token, anilist_id).await.map_err(|e| err_code(e, token, scope, "setScore read"))?;
        let (args, check) = match existing {
            // An entry: the score and nothing else (it never touches status).
            Some(_) => (SaveArgs { score_raw: Some(score_raw), ..Default::default() }, None),
            // No entry and nothing to clear: no write.
            None if score_raw == 0 => return Ok(json!({ "entry": Value::Null })),
            // No entry: create it, with an explicit status.
            None => (
                SaveArgs {
                    status: Some(status_new),
                    score_raw: Some(score_raw),
                    private: private_if_enabled(),
                    ..Default::default()
                },
                Some(al::WriteCheck { ids: &only, since: read_at, max_age: None }),
            ),
        };
        match al::save_entry_unlocked(token, anilist_id, &args, check).await {
            Ok(saved) => {
                crate::devlog!(
                    info, LOG,
                    "setScore: anilist_id={anilist_id} score100={} status={} created={}",
                    saved.score100, saved.status, args.status.is_some(),
                );
                return Ok(json!({ "entry": saved }));
            }
            Err(AnilistError::Superseded) if !retried => {
                retried = true;
                crate::devlog!(info, LOG, "setScore: anilist_id={anilist_id} was saved meanwhile; reading again");
            }
            Err(e) => return Err(err_code(e, token, scope, "setScore save")),
        }
    }
}

/// The list statuses an explicit add may name (AniList's `MediaListStatus`).
fn add_status(s: &str) -> Option<&'static str> {
    match s {
        "PLANNING" => Some("PLANNING"),
        "CURRENT" => Some("CURRENT"),
        "COMPLETED" => Some("COMPLETED"),
        "PAUSED" => Some("PAUSED"),
        "DROPPED" => Some("DROPPED"),
        "REPEATING" => Some("REPEATING"),
        _ => None,
    }
}

/// What an explicit add saves: the status, and `private` only when "Keep new
/// AniList entries private" is on (never a `private: false`, never a score,
/// progress or date: AniList fills what it fills for a new entry).
fn add_entry_args(status: &'static str, private: Option<bool>) -> SaveArgs {
    SaveArgs { status: Some(status), private, ..Default::default() }
}

/// The Detail hero's "Add to AniList": create `anilist_id`'s entry with
/// `status` (PLANNING / CURRENT / COMPLETED / PAUSED / DROPPED / REPEATING),
/// by the user's click. Never touches an entry that exists: the read and the
/// create run under the list write lock and the create is guarded
/// (`WriteCheck`), so a title saved meanwhile (a scrobble, a History run, the
/// Queue sync) answers `exists` with its entry instead of being overwritten.
///
/// This is NOT the Queue sync: no ownership is recorded anywhere, so a later
/// Queue removal never deletes it (the Queue sync deletes only the entry id
/// its own create returned, still PLANNING, carrying no user data).
///
/// Answer: `{ outcome: "added", entry: { id, status, progress, score100,
/// private } }` (the saved entry), or `{ outcome: "exists", entry: { id,
/// status } }` (the read; the caller re-reads for the rest). Errors: the
/// command's codes (`failed` also for an unknown status or id).
async fn action_add_entry(token: &str, scope: &str, anilist_id: u64, status: &str) -> Result<Value, String> {
    let Some(status) = add_status(status).filter(|_| anilist_id > 0) else {
        crate::devlog!(warn, LOG, "addEntry: refused an unknown status or id (id={anilist_id})");
        return Err(E_FAILED.to_string());
    };
    let _write = al::list_write_lock().lock().await;
    let only = [anilist_id];
    let mut retried = false;
    loop {
        let read_at = Instant::now();
        let existing = read_entry(token, anilist_id).await.map_err(|e| err_code(e, token, scope, "addEntry read"))?;
        if let Some(e) = existing {
            crate::devlog!(info, LOG, "addEntry: anilist_id={anilist_id} already has an entry ({}); nothing sent", e.status);
            return Ok(json!({
                "outcome": "exists",
                "entry": { "id": e.id, "status": e.status },
            }));
        }
        let args = add_entry_args(status, private_if_enabled());
        let check = Some(al::WriteCheck { ids: &only, since: read_at, max_age: None });
        match al::save_entry_unlocked(token, anilist_id, &args, check).await {
            Ok(saved) => {
                crate::devlog!(info, LOG, "addEntry: anilist_id={anilist_id} added as {} (private={})", saved.status, saved.private);
                return Ok(json!({ "outcome": "added", "entry": saved }));
            }
            // Another Aura writer saved it meanwhile: read again (it now
            // answers `exists`).
            Err(AnilistError::Superseded) if !retried => retried = true,
            Err(e) => return Err(err_code(e, token, scope, "addEntry save")),
        }
    }
}

fn favourite_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

// ---------------------------------------------------------------------------
// Aura's own recent favourite toggles
// ---------------------------------------------------------------------------
//
// AniList answers `Media.isFavourite` (and, as far as can be told, the Viewer
// favourites list) from a cache that lags a `ToggleFavourite` by 15 s or more.
// Two failures followed from trusting those reads: the re-read after a toggle
// reported the OLD state, so the switch flipped back although AniList had
// changed; and a second click inside the lag read the old state again and sent
// the toggle the WRONG way (undoing the first). So the outcome of a toggle
// comes from its own payload and is kept here as a `FavMark`, keyed by the
// AniList account (the Viewer id, `fav_account`), never by the grant: another
// AniList account never sees it, while a reconnect to the same account (a new
// token) or a second Stremio scope signed in to it still does, since the lag
// is AniList's and outlives the token:
//   * `Known`: the payload showed the state asked for. For `FAV_DIRECTION_TTL`
//     it decides the next toggle's direction (ahead of any read); past that a
//     read that disagrees wins and the mark is dropped (the lag is over, so
//     the title was changed elsewhere). For `FAV_RECENT_TTL` it holds the
//     snapshot's favourites and the Media read's `isFavourite`.
//   * `Unknown`: the toggle may have landed but nothing confirmed which way it
//     went (the payload showed the other state or could not be read, or the
//     request failed in a way that can follow a landed mutation: a timeout, a
//     lost body, a 5xx). For `FAV_UNKNOWN_TTL` NO toggle of that title is sent
//     (a read inside the lag cannot pick the direction, and a guess can undo
//     the user's change), and the state Aura last reported, if any, holds the
//     reads. Never decides a direction.

/// What Aura knows of one title after its own toggle.
#[derive(Clone, Copy, Debug, PartialEq)]
enum FavMark {
    /// The toggle's payload confirmed this state.
    Known(bool),
    /// Unconfirmed. The state Aura reported to the frontend, if it reported one.
    Unknown(Option<bool>),
}

impl FavMark {
    fn ttl(self) -> std::time::Duration {
        match self {
            FavMark::Known(_) => FAV_RECENT_TTL,
            FavMark::Unknown(_) => FAV_UNKNOWN_TTL,
        }
    }

    /// The state the snapshot and Media reads are held at, if any.
    fn shown(self) -> Option<bool> {
        match self {
            FavMark::Known(s) | FavMark::Unknown(Some(s)) => Some(s),
            FavMark::Unknown(None) => None,
        }
    }

    fn live(self, at: Instant, now: Instant) -> bool {
        now.saturating_duration_since(at) < self.ttl()
    }
}

/// (`fav_account`, anilist id) -> (what Aura's last toggle left, when).
type FavRecent = HashMap<(String, u64), (FavMark, Instant)>;

fn fav_recent() -> &'static Mutex<FavRecent> {
    static MAP: OnceLock<Mutex<FavRecent>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The `fav_recent` key of an AniList account.
fn fav_account(viewer_id: u64) -> String {
    format!("viewer:{viewer_id}")
}

/// Grant hash (`plan_account`) -> (AniList Viewer id, last used). A token
/// belongs to one account for its whole life, so an entry never goes stale;
/// it is bounded by `VIEWER_IDS_CAP`.
///
/// Kept on disk too (`VIEWER_IDS_FILE`, loaded by `init_viewer_ids` at
/// startup): without it the first snapshot of every launch did not know the
/// account and was TWO requests (the Viewer, then the list), paced 2 s apart
/// at AniList's 30/min, and every 5 min re-check, timed from its own read,
/// kept that 2 s offset behind Simkl for the whole session. The file holds
/// only the 16-hex grant hash and the account's public numeric id.
type ViewerIds = HashMap<String, (u64, Instant)>;

const VIEWER_IDS_FILE: &str = "anilist-viewer-ids.json";

fn viewer_ids() -> &'static Mutex<ViewerIds> {
    static MAP: OnceLock<Mutex<ViewerIds>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn viewer_ids_path() -> &'static OnceLock<std::path::PathBuf> {
    static PATH: OnceLock<std::path::PathBuf> = OnceLock::new();
    &PATH
}

/// Load the persisted grant -> account ids. Silent on a missing or unreadable
/// file (the next snapshot reads the Viewer, as before).
pub fn init_viewer_ids<R: Runtime>(app: &AppHandle<R>) {
    use tauri::Manager;
    let Ok(dir) = app.path().app_data_dir() else { return };
    let path = dir.join(VIEWER_IDS_FILE);
    let loaded: HashMap<String, u64> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    let _ = viewer_ids_path().set(path);
    if let Ok(mut m) = viewer_ids().lock() {
        let now = Instant::now();
        for (grant, id) in viewer_ids_on_disk(loaded) {
            if !m.contains_key(&grant) {
                viewer_ids_insert(&mut m, grant, id, now);
            }
        }
    }
}

/// The entries of a loaded file worth keeping: a 16-hex grant hash and a
/// nonzero id, at most `VIEWER_IDS_CAP` of them.
fn viewer_ids_on_disk(loaded: HashMap<String, u64>) -> Vec<(String, u64)> {
    let mut out: Vec<(String, u64)> = loaded
        .into_iter()
        .filter(|(g, id)| *id > 0 && g.len() == 16 && g.chars().all(|c| c.is_ascii_hexdigit()))
        .collect();
    out.sort();
    out.truncate(VIEWER_IDS_CAP);
    out
}

/// Write the map through (temp file, then rename). Called only when an entry
/// is new or changed, so at most once per grant.
fn viewer_ids_save(map: &ViewerIds) {
    let Some(path) = viewer_ids_path().get() else { return };
    let plain: HashMap<&String, u64> = map.iter().map(|(k, (id, _))| (k, *id)).collect();
    let Ok(json) = serde_json::to_string(&plain) else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, json).is_ok() && std::fs::rename(&tmp, path).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

fn viewer_ids_insert(map: &mut ViewerIds, grant: String, id: u64, now: Instant) {
    map.insert(grant, (id, now));
    while map.len() > VIEWER_IDS_CAP {
        let Some(oldest) = map.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone()) else { break };
        map.remove(&oldest);
    }
}

fn viewer_id_remember(token: &str, id: u64) {
    if let Ok(mut m) = viewer_ids().lock() {
        let grant = plan_account(token);
        let changed = m.get(&grant).map_or(true, |(known, _)| *known != id);
        viewer_ids_insert(&mut m, grant, id, Instant::now());
        if changed {
            viewer_ids_save(&m);
        }
    }
}

fn viewer_id_cached(token: &str) -> Option<u64> {
    let mut m = viewer_ids().lock().ok()?;
    let entry = m.get_mut(&plan_account(token))?;
    entry.1 = Instant::now();
    Some(entry.0)
}

/// The AniList account a token belongs to: the cache, else one Viewer read.
async fn viewer_id(token: &str) -> Result<u64, AnilistError> {
    if let Some(id) = viewer_id_cached(token) {
        return Ok(id);
    }
    let id = read_viewer(token).await?.id;
    viewer_id_remember(token, id);
    Ok(id)
}

/// `fav_account` -> (favourite anime counted by the last snapshot, when). The
/// count follows `hasNextPage` (`read_favourites`), never `pageInfo.total`.
/// Only `toggle_pages` reads it, to find the end of a list too long for its
/// first pages. Bounded by `VIEWER_IDS_CAP`, least recently written first.
type FavLens = HashMap<String, (u64, Instant)>;

fn fav_lens() -> &'static Mutex<FavLens> {
    static MAP: OnceLock<Mutex<FavLens>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn fav_lens_insert(map: &mut FavLens, account: &str, len: u64, now: Instant) {
    map.insert(account.to_string(), (len, now));
    while map.len() > VIEWER_IDS_CAP {
        let Some(oldest) = map.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone()) else { break };
        map.remove(&oldest);
    }
}

fn fav_len_set(account: &str, len: u64) {
    if let Ok(mut m) = fav_lens().lock() {
        fav_lens_insert(&mut m, account, len, Instant::now());
    }
}

fn fav_len_get(account: &str) -> Option<u64> {
    fav_lens().lock().ok().and_then(|m| m.get(account).map(|(len, _)| *len))
}

/// Whether any mark (of any account) is live: the Media read looks the
/// account up only then.
fn fav_recent_any_live(now: Instant) -> bool {
    fav_recent().lock().is_ok_and(|m| m.values().any(|(mark, at)| mark.live(*at, now)))
}

/// The live mark for one title, if any, with its age.
fn fav_recent_lookup_aged(
    map: &FavRecent,
    account: &str,
    anilist_id: u64,
    now: Instant,
) -> Option<(FavMark, std::time::Duration)> {
    map.get(&(account.to_string(), anilist_id))
        .filter(|(mark, at)| mark.live(*at, now))
        .map(|(mark, at)| (*mark, now.saturating_duration_since(*at)))
}

/// The live mark for one title, if any.
fn fav_recent_lookup(map: &FavRecent, account: &str, anilist_id: u64, now: Instant) -> Option<FavMark> {
    fav_recent_lookup_aged(map, account, anilist_id, now).map(|(mark, _)| mark)
}

/// Keep one mark (replacing the title's last). At the cap, expired marks go
/// first, then the oldest.
fn fav_recent_insert(map: &mut FavRecent, account: &str, anilist_id: u64, mark: FavMark, now: Instant) {
    map.insert((account.to_string(), anilist_id), (mark, now));
    if map.len() > FAV_RECENT_CAP {
        map.retain(|_, (mark, at)| mark.live(*at, now));
    }
    while map.len() > FAV_RECENT_CAP {
        let Some(oldest) = map.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone()) else { break };
        map.remove(&oldest);
    }
}

/// Hold `favourites` (a read of the list) at every live mark of this account
/// that has a state to show. Returns how many ids it changed.
fn fav_recent_apply(map: &FavRecent, account: &str, favourites: &mut Vec<u64>, now: Instant) -> usize {
    let mut changed = 0;
    for ((acc, id), (mark, at)) in map {
        if acc != account || !mark.live(*at, now) {
            continue;
        }
        let Some(state) = mark.shown() else { continue };
        let has = favourites.contains(id);
        if state && !has {
            favourites.push(*id);
            changed += 1;
        } else if !state && has {
            favourites.retain(|f| f != id);
            changed += 1;
        }
    }
    changed
}

fn fav_recent_get(account: &str, anilist_id: u64, now: Instant) -> Option<FavMark> {
    fav_recent().lock().ok().and_then(|m| fav_recent_lookup(&m, account, anilist_id, now))
}

fn fav_recent_get_aged(account: &str, anilist_id: u64, now: Instant) -> Option<(FavMark, std::time::Duration)> {
    fav_recent().lock().ok().and_then(|m| fav_recent_lookup_aged(&m, account, anilist_id, now))
}

fn fav_recent_set(account: &str, anilist_id: u64, mark: FavMark) {
    if let Ok(mut m) = fav_recent().lock() {
        fav_recent_insert(&mut m, account, anilist_id, mark, Instant::now());
    }
}

/// Forget a title's mark (a fresh read showed it was changed elsewhere).
fn fav_recent_drop(account: &str, anilist_id: u64) {
    if let Ok(mut m) = fav_recent().lock() {
        m.remove(&(account.to_string(), anilist_id));
    }
}

fn fav_recent_overlay_list(account: &str, favourites: &mut Vec<u64>, now: Instant) -> usize {
    fav_recent().lock().map(|m| fav_recent_apply(&m, account, favourites, now)).unwrap_or(0)
}

/// What a `setFavourite(want)` does before any read, from the title's live mark.
#[derive(Debug, PartialEq)]
enum FavStart {
    /// Already in the state asked for (as far as Aura knows): answer it and
    /// send nothing. `confirmed` is false for an unconfirmed mark.
    Done { state: bool, confirmed: bool },
    /// An unconfirmed toggle is inside its window and the user asks for the
    /// other state: refuse, send nothing (the direction cannot be known).
    Refuse,
    /// Read the title, then toggle unless it is already `want`. `from` is the
    /// confirmed state to start from (it beats the read, which may lag), or
    /// None to start from the read. `aged` is a confirmed state past
    /// `FAV_DIRECTION_TTL`: the read decides, and a read that disagrees with
    /// it drops the mark.
    Toggle { from: Option<bool>, aged: Option<bool> },
}

/// `mark` is the title's live mark and its age.
fn fav_start(mark: Option<(FavMark, std::time::Duration)>, want: bool) -> FavStart {
    match mark {
        // Past the lag: the read is as fresh as AniList serves, so it decides
        // (the title may have been changed on another device since).
        Some((FavMark::Known(k), age)) if age >= FAV_DIRECTION_TTL => {
            FavStart::Toggle { from: None, aged: Some(k) }
        }
        Some((FavMark::Known(k), _)) if k == want => FavStart::Done { state: k, confirmed: true },
        Some((FavMark::Known(k), _)) => FavStart::Toggle { from: Some(k), aged: None },
        Some((FavMark::Unknown(Some(s)), _)) if s == want => FavStart::Done { state: s, confirmed: false },
        Some((FavMark::Unknown(_), _)) => FavStart::Refuse,
        None => FavStart::Toggle { from: None, aged: None },
    }
}

/// Whether a failed toggle request may still have run on AniList. Only an
/// answer that refuses the request before it executes says "no": a refused
/// token, a 429 (or the pacer's block, which sends nothing), a 4xx body (a
/// validation error, a missing media), a superseded send, or a connection that
/// never opened (`NotSent`). A timeout or a reset (`Network`), a lost or
/// unreadable body, a 5xx and an empty answer may all follow a mutation that
/// landed.
fn toggle_error_may_have_landed(e: &AnilistError) -> bool {
    match e {
        AnilistError::Network(_) | AnilistError::Decode(_) | AnilistError::MissingData => true,
        AnilistError::HttpStatus(code) => (500..=599).contains(code),
        AnilistError::Unauthorized
        | AnilistError::NotFound
        | AnilistError::RateLimited
        | AnilistError::GraphQL(_)
        | AnilistError::BadRequest(_)
        | AnilistError::NotSent(_)
        | AnilistError::Superseded => false,
    }
}

/// What one `ToggleFavourite` request did.
#[derive(Debug, PartialEq)]
enum ToggleOutcome {
    /// The payload shows the state asked for.
    Confirmed,
    /// The mutation ran, but its payload shows the OTHER state (`Some`: the
    /// state Aura started from was stale, or the payload lags; the two cannot
    /// be told apart) or cannot confirm either (`None`: a list past the pages
    /// read, a page that failed, an unreadable payload).
    Unconfirmed(Option<bool>),
    /// Refused before any change.
    Refused(AnilistError),
    /// Failed in a way that can follow a landed mutation.
    MayHaveLanded(AnilistError),
}

fn toggle_outcome(res: Result<al::RawAnswer, AnilistError>, anilist_id: u64, want: bool) -> ToggleOutcome {
    let al::RawAnswer { data, error } = match res {
        Ok(raw) => raw,
        Err(e) if toggle_error_may_have_landed(&e) => return ToggleOutcome::MayHaveLanded(e),
        Err(e) => return ToggleOutcome::Refused(e),
    };
    let ran = data.as_ref().and_then(|d| d.get("ToggleFavourite")).is_some_and(|t| !t.is_null());
    if !ran {
        // A 200 with no payload. Only an answer that refused the request
        // outright says nothing changed; any other error, or none at all, may
        // follow a mutation that ran and then failed.
        return match error {
            Some(
                e @ (AnilistError::Unauthorized
                | AnilistError::NotFound
                | AnilistError::RateLimited
                | AnilistError::HttpStatus(403)),
            ) => ToggleOutcome::Refused(e),
            Some(e) => ToggleOutcome::MayHaveLanded(e),
            None => ToggleOutcome::MayHaveLanded(AnilistError::MissingData),
        };
    }
    // The payload is the user's favourites as the mutation left them (a page
    // that failed beside it is null, which `payload_membership` treats as not
    // covered).
    let pages = data
        .and_then(|d| serde_json::from_value::<ToggleFavouriteResp>(d).ok())
        .map(ToggleFavouriteResp::pages);
    match pages.as_deref().and_then(|p| payload_membership(p, anilist_id)) {
        Some(now) if now == want => ToggleOutcome::Confirmed,
        other => ToggleOutcome::Unconfirmed(other),
    }
}

/// Which pages of the favourites list the toggle payload reads: pages 1 to
/// `TOGGLE_FAV_PAGES` in both directions (one request either way). A removal
/// is confirmed only by pages that cover the WHOLE list from page 1
/// (`payload_membership`, which follows `hasNextPage`), and an add lands at
/// the list's END, which those pages hold for any list up to 200.
/// `known_len` is the list's length as the last snapshot counted it by
/// following `hasNextPage` (`fav_len_get`); never `pageInfo.total`, which
/// AniList documents as inaccurate. Only a list KNOWN to run past those pages
/// gets its tail instead: `TOGGLE_FAV_PAGES` pages through the one past the
/// page an add lands on (one page of margin for a list that grew since the
/// snapshot, seven for one that shrank). There an add is still seen; a
/// removal stays unknown, but a stale start that ADDED the title still shows.
fn toggle_pages(known_len: Option<u64>, want: bool) -> Vec<u32> {
    let head: Vec<u32> = (1..=TOGGLE_FAV_PAGES).collect();
    let Some(len) = known_len else { return head };
    let len = len.min(u64::from(u32::MAX / 2));
    // The page an add lands on, plus one page of margin.
    let need = (len + 1).div_ceil(FAV_PAGE_SIZE) as u32 + 1;
    let fits = if want { need <= TOGGLE_FAV_PAGES } else { len <= u64::from(TOGGLE_FAV_PAGES) * FAV_PAGE_SIZE };
    if fits {
        head
    } else {
        (need + 1 - TOGGLE_FAV_PAGES..=need).collect()
    }
}

/// Whether `anilist_id` is a favourite, from the pages a toggle payload read:
/// `Some(true)` when it is on any of them, `Some(false)` only when the pages
/// cover the WHOLE list (page 1 onward with no gap, through a page with no
/// next page), else `None` (unknown).
fn payload_membership(pages: &[FavPage], anilist_id: u64) -> Option<bool> {
    if pages.iter().any(|p| p.ids.contains(&anilist_id)) {
        return Some(true);
    }
    let mut n = 1u32;
    loop {
        let page = pages.iter().find(|p| p.page == n)?;
        match page.has_next {
            Some(false) => return Some(false),
            Some(true) => n += 1,
            None => return None,
        }
    }
}

/// The AniList account of `stored`, the grant read after `favourite_lock`,
/// when it is the account the click was made for (`entry`, the grant the
/// command read on arrival). A reconnect while the click waited is fine when
/// it is the same AniList account (a new token); another account is refused
/// with `not_connected` and nothing is sent: the click was never theirs.
async fn favourite_viewer(entry: &str, stored: &str, scope: &str) -> Result<u64, String> {
    let viewer = viewer_id(stored).await.map_err(|e| err_code(e, stored, scope, "setFavourite viewer"))?;
    if entry == stored {
        return Ok(viewer);
    }
    // `err_code` clears only a token that is still stored, so a refused
    // `entry` (already replaced) reads `failed` and signs nobody out.
    let clicked = viewer_id(entry).await.map_err(|e| err_code(e, entry, scope, "setFavourite click viewer"))?;
    if clicked != viewer {
        crate::devlog!(
            info, LOG,
            "setFavourite: the scope was reconnected to another AniList account while the click waited; nothing sent",
        );
        return Err(E_NOT_CONNECTED.to_string());
    }
    Ok(viewer)
}

async fn action_set_favourite(entry: &str, scope: &str, anilist_id: u64, want: bool) -> Result<Value, String> {
    // One favourite write at a time: two toggles racing each other would
    // cancel out.
    let _guard = favourite_lock().lock().await;
    // The token is read again now: another toggle can hold the lock for tens
    // of seconds (a pacer park), and the user may have reconnected meanwhile.
    // It is used only while it is still the AniList account the click was made
    // for (`favourite_viewer`). `err_code` still clears only the token that
    // was refused.
    let Some(stored) = scrobble_auth::read_token_for("anilist", scope) else {
        return Err(E_NOT_CONNECTED.to_string());
    };
    let token = stored.access_token.as_str();
    // Marks are the AniList account's, not the grant's: a reconnect (a new
    // token) inside the read lag must still start from Aura's own result.
    let viewer = favourite_viewer(entry, token, scope).await?;
    let account = fav_account(viewer);
    let (from, aged) = match fav_start(fav_recent_get_aged(&account, anilist_id, Instant::now()), want) {
        FavStart::Done { state, confirmed: true } => return Ok(json!({ "isFavourite": state })),
        FavStart::Done { state, confirmed: false } => {
            return Ok(json!({ "isFavourite": state, "warning": "uncertain" }));
        }
        FavStart::Refuse => {
            crate::devlog!(
                info, LOG,
                "setFavourite: anilist_id={anilist_id} has an unconfirmed toggle; no toggle sent for up to {} s",
                FAV_UNKNOWN_TTL.as_secs(),
            );
            return Err(E_UNCONFIRMED.to_string());
        }
        FavStart::Toggle { from, aged } => (from, aged),
    };
    let state = read_favourite(token, anilist_id).await.map_err(|e| err_code(e, token, scope, "setFavourite read"))?;
    if state.is_favourite_blocked {
        return Err("blocked".to_string());
    }
    if aged.is_some_and(|k| k != state.is_favourite) {
        // The lag is long over, so the title was changed elsewhere since
        // Aura's own toggle: the read stands, here and in later reads.
        fav_recent_drop(&account, anilist_id);
        crate::devlog!(
            info, LOG,
            "setFavourite: anilist_id={anilist_id} read {} after Aura's own toggle left {} over {} s ago; the read stands",
            state.is_favourite, !state.is_favourite, FAV_DIRECTION_TTL.as_secs(),
        );
    }
    if from.is_some_and(|k| k != state.is_favourite) {
        crate::devlog!(
            info, LOG,
            "setFavourite: anilist_id={anilist_id} read {} but Aura's own confirmed toggle left {}; the read lags, using the toggle's",
            state.is_favourite, !state.is_favourite,
        );
    }
    let current = from.unwrap_or(state.is_favourite);
    if current == want {
        return Ok(json!({ "isFavourite": current }));
    }
    // NO retry: a retried toggle whose first copy landed flips it back.
    let pages = toggle_pages(fav_len_get(&account), want);
    let mutation = toggle_favourite_mutation(&pages);
    let res = al::graphql_post_once(token, &mutation, json!({ "animeId": anilist_id })).await;
    match toggle_outcome(res, anilist_id, want) {
        ToggleOutcome::Confirmed => {
            fav_recent_set(&account, anilist_id, FavMark::Known(want));
            crate::devlog!(info, LOG, "setFavourite: anilist_id={anilist_id} now {want}");
            Ok(json!({ "isFavourite": want }))
        }
        ToggleOutcome::Unconfirmed(shown) => {
            // The toggle ran, so AniList flipped SOME state; which one is not
            // confirmed. Report what the payload showed (or the state asked
            // for when it showed nothing), and send no toggle of this title
            // until a read can be trusted again.
            let report = shown.unwrap_or(want);
            fav_recent_set(&account, anilist_id, FavMark::Unknown(Some(report)));
            crate::devlog!(
                warn, LOG,
                "setFavourite: toggled anilist_id={anilist_id} from {current}; the payload ({} page(s) asked) shows {}; reporting {report} as uncertain",
                pages.len(),
                shown.map_or("nothing conclusive".to_string(), |s| s.to_string()),
            );
            Ok(json!({ "isFavourite": report, "warning": "uncertain" }))
        }
        ToggleOutcome::Refused(e) => Err(err_code(e, token, scope, "setFavourite toggle")),
        ToggleOutcome::MayHaveLanded(e) => {
            // With no mark of Aura's own in play, a read is as fresh as
            // AniList serves it: one that already shows the state asked for
            // means the toggle most likely landed (a mark past
            // `FAV_DIRECTION_TTL` counts as none: the lag behind it is over).
            // With a younger mark, a read could be the cached state from
            // before Aura's last toggle: no read.
            if from.is_none() {
                if let Ok(after) = read_favourite(token, anilist_id).await {
                    if after.is_favourite == want {
                        fav_recent_set(&account, anilist_id, FavMark::Unknown(Some(want)));
                        crate::devlog!(
                            warn, LOG,
                            "setFavourite: toggle reported {} but a read shows anilist_id={anilist_id} as wanted; reporting it as uncertain",
                            err_text(&e),
                        );
                        return Ok(json!({ "isFavourite": want, "warning": "uncertain" }));
                    }
                }
            }
            // A read inside the lag would show the old state even if the
            // toggle landed, so a second click must not toggle from it. A
            // younger confirmed mark (`from`) is the state Aura last reported
            // and the frontend rolls back to: it keeps holding the reads,
            // which still lag behind that earlier toggle (Unknown(None) would
            // let one flip the heart to the state from before it).
            fav_recent_set(&account, anilist_id, FavMark::Unknown(from));
            crate::devlog!(
                warn, LOG,
                "setFavourite: toggle of anilist_id={anilist_id} failed ({}) and may have landed; no toggle of it is sent for {} s",
                err_text(&e), FAV_UNKNOWN_TTL.as_secs(),
            );
            Err(E_UNCONFIRMED.to_string())
        }
    }
}

/// One `planSync` result row.
#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct PlanResult {
    key: String,
    outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    anilist_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    entry_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
}

fn plan_row(key: &str, outcome: &'static str, anilist_id: Option<u64>) -> PlanResult {
    PlanResult { key: key.to_string(), outcome, anilist_id, ..Default::default() }
}

/// What one Planning add resolved to.
enum AddPlan {
    /// The Fribb map is still loading, or the yuna.moe lookup failed:
    /// reported `failed` (listSync's per-id backoff), never `unmatched`.
    NotReady,
    /// Every exact source missed and the title match could not ask this pass
    /// (`NotReady::TitleDeferred`: over the per-call cap, a failed lookup, the
    /// backoff): reported `deferred`, which listSync treats as not attempted
    /// (no miss, no failed hold, no per-id backoff).
    Deferred,
    /// Every candidate id (the target first), and the one a create writes to
    /// (None: ambiguous, so only an existing entry can answer for it).
    Ids { all: Vec<u64>, target: Option<u64> },
}

impl AddPlan {
    fn ids(&self) -> &[u64] {
        match self {
            AddPlan::NotReady | AddPlan::Deferred => &[],
            AddPlan::Ids { all, .. } => all,
        }
    }
}

/// What one resolve answer plans for a Planning add.
fn add_plan(r: &TitleRef, answer: Result<Vec<Candidate>, NotReady>) -> AddPlan {
    match answer {
        Err(NotReady::TitleDeferred) => AddPlan::Deferred,
        Err(_) => AddPlan::NotReady,
        Ok(candidates) => {
            let target = plan_target(&candidates, r.season);
            let mut all: Vec<u64> = target.into_iter().collect();
            for c in &candidates {
                if !all.contains(&c.anilist_id) {
                    all.push(c.anilist_id);
                }
            }
            AddPlan::Ids { all, target }
        }
    }
}

/// The row of an add that was not resolved this pass (`failed` or
/// `deferred`), or None for one that was.
fn unresolved_plan_row(key: &str, plan: &AddPlan) -> Option<PlanResult> {
    match plan {
        AddPlan::NotReady => Some(plan_row(key, "failed", None)),
        AddPlan::Deferred => Some(plan_row(key, "deferred", None)),
        AddPlan::Ids { .. } => None,
    }
}

/// The first of `ids` with an entry on the user's list.
fn first_existing<'a>(map: &'a HashMap<u64, Option<EntryRef>>, ids: &[u64]) -> Option<(u64, &'a EntryRef)> {
    ids.iter().find_map(|id| map.get(id).and_then(|e| e.as_ref()).map(|e| (*id, e)))
}

/// The row of a resolved add that the entry read (`map`) answers by itself,
/// or None when an entry has to be created on `target`. Never None for an
/// `ask`: it has no way to the write.
fn read_answer(r: &TitleRef, all: &[u64], target: Option<u64>, map: &HashMap<u64, Option<EntryRef>>) -> Option<PlanResult> {
    // Already on the list (any candidate, whatever the status): never touched.
    if let Some((aid, entry)) = first_existing(map, all) {
        return Some(exists_row(&r.key, aid, entry));
    }
    if r.ask {
        return Some(plan_row(&r.key, "absent", target));
    }
    match target {
        // Ambiguous candidates and no entry on any: nothing to write.
        None => Some(plan_row(&r.key, "unmatched", None)),
        // AniList does not know this id.
        Some(aid) if !map.contains_key(&aid) => Some(plan_row(&r.key, "unmatched", Some(aid))),
        Some(_) => None,
    }
}

fn exists_row(key: &str, aid: u64, entry: &EntryRef) -> PlanResult {
    PlanResult { entry_id: Some(entry.id), status: Some(entry.status.clone()), ..plan_row(key, "exists", Some(aid)) }
}

/// Who a planSync reply was made for (`account`): a short hash of the AniList
/// grant, never the token. listSync binds its AniList records to it, so a
/// reconnect to another account (or a fresh grant) never leaves the old
/// account's "exists" / "created" records holding back this one's adds. An
/// empty planSync (no add, no remove) makes no AniList request at all, so
/// listSync can ask it just to learn the account.
fn plan_account(token: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(token.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

async fn action_plan_sync(
    token: &str,
    scope: &str,
    add: Vec<TitleRef>,
    remove: Vec<PlanRemove>,
) -> Result<Value, String> {
    if add.len() > PLAN_MAX || remove.len() > PLAN_MAX {
        return Err("too_many".to_string());
    }
    let mut results: Vec<PlanResult> = Vec::with_capacity(add.len() + remove.len());
    let mut rate_limited = false;
    let private = private_if_enabled();

    // ── Adds ──
    // Every candidate of a ref is read (a series the user tracks only under a
    // later season already has an entry: nothing is created for it), the
    // target first so an entry on it is the one reported.
    let mut answers = resolve_refs(&add).await;
    title_fallback(&add, &mut answers, FallbackMode::PlanSync, &live_title_env(), |q| async move {
        search_public(&q, "planSync title search").await
    })
    .await;
    let plans: Vec<AddPlan> = add.iter().zip(answers).map(|(r, answer)| add_plan(r, answer)).collect();
    let mut ids: Vec<u64> = plans.iter().flat_map(AddPlan::ids).copied().collect();
    ids.sort_unstable();
    ids.dedup();
    let mut state: Option<HashMap<u64, Option<EntryRef>>> = None;
    let mut read_at = Instant::now();
    if !ids.is_empty() {
        match read_entries(token, &ids).await {
            Ok(m) => state = Some(m),
            Err(AnilistError::Unauthorized) => {
                return Err(err_code(AnilistError::Unauthorized, token, scope, "planSync read"));
            }
            Err(AnilistError::RateLimited) => {
                rate_limited = true;
                crate::devlog!(warn, LOG, "planSync: rate-limited on the entry read");
            }
            Err(e) => {
                crate::devlog!(warn, LOG, "planSync entry read failed: {}", err_text(&e));
            }
        }
    }
    let (mut created, mut exists, mut unmatched, mut failed, mut deferred) = (0u32, 0u32, 0u32, 0u32, 0u32);
    let mut absent = 0u32;
    for (i, (r, plan)) in add.iter().zip(&plans).enumerate() {
        // Not a miss: listSync asks again on its next pass.
        if let Some(row) = unresolved_plan_row(&r.key, plan) {
            if matches!(plan, AddPlan::Deferred) {
                deferred += 1;
            } else {
                failed += 1;
            }
            results.push(row);
            continue;
        }
        let AddPlan::Ids { all, target } = plan else { continue };
        let target = *target;
        if all.is_empty() {
            unmatched += 1;
            results.push(plan_row(&r.key, "unmatched", None));
            continue;
        }
        if rate_limited {
            failed += 1;
            results.push(plan_row(&r.key, "failed", target));
            continue;
        }
        let Some(map) = state.as_mut() else {
            failed += 1;
            results.push(plan_row(&r.key, "failed", target));
            continue;
        };
        // An ask always ends here: nothing below this runs for one.
        if let Some(row) = read_answer(r, all, target, map) {
            match row.outcome {
                "exists" => exists += 1,
                "absent" => absent += 1,
                _ => unmatched += 1,
            }
            results.push(row);
            continue;
        }
        let Some(aid) = target else { continue };
        // No entry on any candidate: create PLANNING. The write lock is held
        // across the last check and the save, so no other Aura writer (the
        // scrobbler, a rating) slips in between; an id Aura saved since the
        // read, or a read older than PLAN_READ_FRESH, is read again first.
        // The same check runs once more right before the save leaves (after
        // its pacer wait), so a shutdown flush, which does not queue for this
        // lock, is never overwritten by a PLANNING decided before it.
        let _write = al::list_write_lock().lock().await;
        let stale = read_at.elapsed() >= PLAN_READ_FRESH;
        let mut checked_at = read_at;
        if stale || all.iter().any(|id| al::list_written_since(*id, read_at)) {
            let mut again: Vec<u64> = if stale {
                plans[i..].iter().flat_map(AddPlan::ids).copied().collect()
            } else {
                all.clone()
            };
            again.sort_unstable();
            again.dedup();
            let again_at = Instant::now();
            match read_entries(token, &again).await {
                Ok(m) => {
                    for id in &again {
                        map.remove(id);
                    }
                    map.extend(m);
                    if stale {
                        read_at = again_at;
                    }
                    checked_at = again_at;
                }
                Err(AnilistError::Unauthorized) => {
                    return Err(err_code(AnilistError::Unauthorized, token, scope, "planSync re-read"));
                }
                Err(e) => {
                    if e == AnilistError::RateLimited {
                        rate_limited = true;
                    } else {
                        crate::devlog!(warn, LOG, "planSync re-read failed: {}", err_text(&e));
                    }
                    failed += 1;
                    results.push(plan_row(&r.key, "failed", Some(aid)));
                    continue;
                }
            }
            if let Some((eaid, entry)) = first_existing(map, all) {
                exists += 1;
                results.push(exists_row(&r.key, eaid, entry));
                continue;
            }
            if !map.contains_key(&aid) {
                unmatched += 1;
                results.push(plan_row(&r.key, "unmatched", Some(aid)));
                continue;
            }
        }
        let args = SaveArgs { status: Some("PLANNING"), private, ..Default::default() };
        // One retry after a refusal: a read that merely aged out while the
        // save queued is read again and, still showing no entry, sent once
        // more against that fresh read.
        let mut retried = false;
        loop {
            let check = al::WriteCheck { ids: all, since: checked_at, max_age: Some(PLAN_READ_FRESH) };
            match al::save_entry_unlocked(token, aid, &args, Some(check)).await {
                Ok(saved) => {
                    created += 1;
                    map.insert(
                        aid,
                        Some(EntryRef { id: saved.id, status: saved.status.clone(), ..Default::default() }),
                    );
                    results.push(PlanResult {
                        entry_id: Some(saved.id),
                        status: Some(saved.status),
                        ..plan_row(&r.key, "created", Some(aid))
                    });
                }
                Err(AnilistError::Unauthorized) => {
                    return Err(err_code(AnilistError::Unauthorized, token, scope, "planSync save"));
                }
                // Another Aura writer (the shutdown flush) saved a candidate
                // while this save waited, or the read aged past PLAN_READ_FRESH
                // in the pacer: nothing was sent. Read the candidates again.
                Err(AnilistError::Superseded) => {
                    let again_at = Instant::now();
                    match read_entries(token, all).await {
                        Ok(m) => {
                            for id in all {
                                map.remove(id);
                            }
                            map.extend(m);
                            if let Some((eaid, entry)) = first_existing(map, all) {
                                exists += 1;
                                results.push(exists_row(&r.key, eaid, entry));
                            } else if !retried && map.contains_key(&aid) {
                                retried = true;
                                checked_at = again_at;
                                continue;
                            } else {
                                failed += 1;
                                results.push(plan_row(&r.key, "failed", Some(aid)));
                            }
                        }
                        Err(AnilistError::Unauthorized) => {
                            return Err(err_code(AnilistError::Unauthorized, token, scope, "planSync re-read"));
                        }
                        Err(e) => {
                            if e == AnilistError::RateLimited {
                                rate_limited = true;
                            }
                            failed += 1;
                            results.push(plan_row(&r.key, "failed", Some(aid)));
                        }
                    }
                }
                Err(AnilistError::RateLimited) => {
                    rate_limited = true;
                    failed += 1;
                    results.push(plan_row(&r.key, "failed", Some(aid)));
                }
                Err(e) => {
                    crate::devlog!(warn, LOG, "planSync save failed for anilist_id={aid}: {}", err_text(&e));
                    failed += 1;
                    results.push(plan_row(&r.key, "failed", Some(aid)));
                }
            }
            break;
        }
    }

    // ── Removes ──
    let (mut deleted, mut kept) = (0u32, 0u32);
    let wanted: Vec<(&PlanRemove, u64, u64)> = remove
        .iter()
        .filter_map(|r| match (r.anilist_id.filter(|n| *n > 0), r.entry_id.filter(|n| *n > 0)) {
            (Some(a), Some(e)) => Some((r, a, e)),
            _ => None,
        })
        .collect();
    let mut remove_state: Option<HashMap<u64, Option<EntryRef>>> = None;
    let mut remove_read_at = Instant::now();
    if !wanted.is_empty() && !rate_limited {
        let mut rids: Vec<u64> = wanted.iter().map(|w| w.1).collect();
        rids.sort_unstable();
        rids.dedup();
        match read_entries(token, &rids).await {
            Ok(m) => remove_state = Some(m),
            Err(AnilistError::Unauthorized) => {
                return Err(err_code(AnilistError::Unauthorized, token, scope, "planSync remove read"));
            }
            Err(AnilistError::RateLimited) => rate_limited = true,
            Err(e) => crate::devlog!(warn, LOG, "planSync remove read failed: {}", err_text(&e)),
        }
    }
    let pair = |r: &PlanRemove| match (r.anilist_id.filter(|n| *n > 0), r.entry_id.filter(|n| *n > 0)) {
        (Some(a), Some(e)) => Some((a, e)),
        _ => None,
    };
    for (i, r) in remove.iter().enumerate() {
        let ids = match pair(r) {
            Some(ids) => ids,
            // Nothing Aura created to delete.
            None => {
                kept += 1;
                results.push(plan_row(&r.key, "kept", r.anilist_id));
                continue;
            }
        };
        let (aid, eid) = ids;
        let row = |outcome| PlanResult { entry_id: Some(eid), ..plan_row(&r.key, outcome, Some(aid)) };
        if rate_limited {
            failed += 1;
            results.push(row("failed"));
            continue;
        }
        let Some(map) = remove_state.as_mut() else {
            failed += 1;
            results.push(row("failed"));
            continue;
        };
        // Held across the last check and the delete, so the scrobbler cannot
        // promote the entry in between; an id Aura saved since the read, or a
        // read older than PLAN_READ_FRESH, is read again first.
        let _write = al::list_write_lock().lock().await;
        let stale = remove_read_at.elapsed() >= PLAN_READ_FRESH;
        let mut checked_at = remove_read_at;
        if stale || al::list_written_since(aid, remove_read_at) {
            let mut again: Vec<u64> = if stale {
                remove[i..].iter().filter_map(pair).map(|(a, _)| a).collect()
            } else {
                vec![aid]
            };
            again.sort_unstable();
            again.dedup();
            let again_at = Instant::now();
            match read_entries(token, &again).await {
                Ok(m) => {
                    for id in &again {
                        map.remove(id);
                    }
                    map.extend(m);
                    if stale {
                        remove_read_at = again_at;
                    }
                    checked_at = again_at;
                }
                Err(AnilistError::Unauthorized) => {
                    return Err(err_code(AnilistError::Unauthorized, token, scope, "planSync remove re-read"));
                }
                Err(e) => {
                    if e == AnilistError::RateLimited {
                        rate_limited = true;
                    } else {
                        crate::devlog!(warn, LOG, "planSync remove re-read failed: {}", err_text(&e));
                    }
                    failed += 1;
                    results.push(row("failed"));
                    continue;
                }
            }
        }
        // Only the entry Aura created, only while it is still PLANNING, and
        // only while it carries nothing of the user's: a score set in Aura
        // (setScore leaves the status alone) or progress, notes, custom
        // lists or dates added on the AniList site make it theirs, so it is
        // kept (listSync then forgets its record).
        let deletable = matches!(
            map.get(&aid),
            Some(Some(e)) if e.id == eid && e.status == "PLANNING" && !e.has_user_data()
        );
        if !deletable {
            kept += 1;
            results.push(row("kept"));
            continue;
        }
        // Re-checked right before it leaves, like the PLANNING save: a
        // shutdown flush that promoted the entry meanwhile keeps it, and a
        // read that aged past PLAN_READ_FRESH in the pacer sends nothing.
        let only = [aid];
        let check = al::WriteCheck { ids: &only, since: checked_at, max_age: Some(PLAN_READ_FRESH) };
        let res: Result<DeleteResp, AnilistError> =
            al::graphql_post_write(token, DELETE_ENTRY_MUTATION, json!({ "id": eid }), aid, Some(check)).await;
        match res {
            Ok(d) if d.delete.as_ref().is_some_and(|f| f.deleted) => {
                deleted += 1;
                results.push(row("deleted"));
            }
            // Refused only because the read aged out: the entry may still be
            // Aura's PLANNING one, so it is asked again (listSync drops its
            // record on "kept").
            Err(AnilistError::Superseded) if checked_at.elapsed() >= PLAN_READ_FRESH => {
                failed += 1;
                results.push(row("failed"));
            }
            Ok(_) | Err(AnilistError::Superseded) => {
                kept += 1;
                results.push(row("kept"));
            }
            Err(AnilistError::Unauthorized) => {
                return Err(err_code(AnilistError::Unauthorized, token, scope, "planSync delete"));
            }
            Err(AnilistError::RateLimited) => {
                rate_limited = true;
                failed += 1;
                results.push(row("failed"));
            }
            Err(e) => {
                crate::devlog!(warn, LOG, "planSync delete failed for entry {eid}: {}", err_text(&e));
                failed += 1;
                results.push(row("failed"));
            }
        }
    }

    crate::devlog!(
        info, LOG,
        "planSync: created={created} exists={exists} absent={absent} unmatched={unmatched} deleted={deleted} kept={kept} failed={failed} deferred={deferred}{}",
        if rate_limited { " (rate-limited)" } else { "" },
    );
    let mut out = json!({ "results": results, "account": plan_account(token) });
    if rate_limited {
        out["rateLimited"] = Value::Bool(true);
    }
    Ok(out)
}

async fn action_import<R: Runtime>(app: &AppHandle<R>, token: &str, scope: &str) -> Result<Value, String> {
    let viewer = read_viewer(token).await.map_err(|e| err_code(e, token, scope, "import viewer"))?;
    let entries: Vec<ImportEntry> = read_collection(token, IMPORT_COLLECTION_QUERY, viewer.id)
        .await
        .map_err(|e| err_code(e, token, scope, "import list"))?;
    let mut seen = HashSet::new();
    let entries: Vec<ImportEntry> = entries.into_iter().filter(|e| seen.insert(e.media_id)).collect();
    let reverse = crate::anime_id_map::reverse_lookup(app, entries.iter().map(|e| e.media_id).collect()).await;

    let mut with_imdb = 0usize;
    let out: Vec<Value> = entries
        .into_iter()
        .map(|e| {
            let media = e.media.unwrap_or_default();
            let rev = reverse.get(&e.media_id);
            let title = media
                .title
                .and_then(|t| {
                    [t.english, t.romaji]
                        .into_iter()
                        .flatten()
                        .map(|s| s.trim().to_string())
                        .find(|s| !s.is_empty())
                })
                .unwrap_or_default();
            let mut ids = serde_json::Map::new();
            if let Some(r) = rev {
                if let Some(imdb) = &r.imdb {
                    with_imdb += 1;
                    ids.insert("imdb".into(), json!(imdb));
                    if let Some(s) = r.season {
                        ids.insert("season".into(), json!(s));
                    }
                    // The Fribb row type: a MOVIE-format entry whose row is not
                    // a movie row carries its parent series' tt, which the
                    // import must not write as a "movie" (anilistImport.ts
                    // `ownImdb`).
                    ids.insert("movie".into(), json!(r.is_movie));
                }
                if let Some(k) = r.kitsu {
                    ids.insert("kitsu".into(), json!(k));
                }
            }
            if let Some(mal) = rev.and_then(|r| r.mal).or(media.id_mal) {
                ids.insert("mal".into(), json!(mal));
            }
            let genres: Vec<String> = media.genres.unwrap_or_default().into_iter().flatten().collect();
            json!({
                "anilistId": e.media_id,
                "status": e.status,
                "progress": e.progress,
                "title": title,
                "year": media.season_year,
                "format": media.format,
                "episodes": media.episodes,
                "poster": media.cover_image.and_then(|c| c.large),
                "genres": genres,
                "ids": Value::Object(ids),
            })
        })
        .collect();
    crate::devlog!(
        info, LOG,
        "importLists: {} entr(ies), {with_imdb} with an IMDb id, id map rows found for {}",
        out.len(), reverse.len(),
    );
    Ok(json!({ "entries": out }))
}

/// The Fix match search: AniList's public search for `query` (trimmed; empty
/// or over `SEARCH_QUERY_MAX` chars is `failed`), up to `SEARCH_RESULTS_MAX`
/// rows `{ anilistId, malId, title, native, format, year, episodes, cover }`
/// (`title` english, else romaji). No gates: the user picks. Nothing is cached
/// and a failure starts no title-match backoff (the user asked).
async fn action_search_media(query: &str, kind: Option<&str>) -> Result<Value, String> {
    let Some(q) = search_query(query) else {
        return Err(E_FAILED.to_string());
    };
    // Only the newest search may leave: one still waiting for the pacer when
    // a newer one starts (the user typing) sends nothing and answers
    // `superseded`, which the menu drops (its own latest-wins check already
    // ignores an older answer).
    let mine = SEARCH_MEDIA_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let still_wanted = move || SEARCH_MEDIA_GEN.load(Ordering::SeqCst) == mine;
    // A live 429 timeout answers `rate_limited` at once instead of a spinner
    // for up to a minute; a busy pacer is waited on (the user asked).
    match search_public_if(&q, "searchMedia", Some(&still_wanted), al::PaceWait::NoPark).await {
        Ok(media) => {
            let rows = search_rows(media, kind);
            crate::devlog!(debug, LOG, "searchMedia: {} result(s)", rows.len());
            Ok(json!({ "results": rows }))
        }
        // `Busy` needs a `Within` bound; a NoPark search never answers it.
        Err(SearchFail::RateLimited | SearchFail::Busy) => Err(E_RATE_LIMITED.to_string()),
        Err(SearchFail::Failed) => Err(E_FAILED.to_string()),
        Err(SearchFail::Superseded) => Err(E_SUPERSEDED.to_string()),
    }
}

/// Bumped by every Fix match search (process-wide: one menu is open at a time).
static SEARCH_MEDIA_GEN: AtomicU64 = AtomicU64::new(0);

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/// AniList lists, ratings and favourites. Errors are short codes:
/// `not_connected`, `signed_out` (the token was cleared), `rate_limited`,
/// `failed`, plus `blocked` (setFavourite) and `too_many` (resolve, planSync).
#[tauri::command]
pub async fn anilist_list<R: Runtime>(
    app: AppHandle<R>,
    scope: String,
    action: AnilistAction,
) -> Result<Value, String> {
    let Some(token) = scrobble_auth::read_token_for("anilist", &scope) else {
        return Err(E_NOT_CONNECTED.to_string());
    };
    let token = token.access_token;
    match action {
        AnilistAction::Resolve { refs } => action_resolve(refs).await,
        AnilistAction::Snapshot => action_snapshot(&token, &scope).await,
        AnilistAction::Media { anilist_id } => action_media(&token, &scope, anilist_id).await,
        AnilistAction::SetScore { anilist_id, score_raw, status_if_new } => {
            action_set_score(&token, &scope, anilist_id, score_raw, &status_if_new).await
        }
        AnilistAction::SetFavourite { anilist_id, want } => {
            action_set_favourite(&token, &scope, anilist_id, want).await
        }
        AnilistAction::AddEntry { anilist_id, status } => action_add_entry(&token, &scope, anilist_id, &status).await,
        AnilistAction::PlanSync { add, remove } => action_plan_sync(&token, &scope, add, remove).await,
        AnilistAction::ImportLists => action_import(&app, &token, &scope).await,
        AnilistAction::SearchMedia { query, kind } => action_search_media(&query, kind.as_deref()).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fav_page(page: u32, has_next: Option<bool>, ids: &[u64]) -> FavPage {
        FavPage { page, has_next, ids: ids.to_vec() }
    }

    use FavMark::{Known, Unknown};

    #[test]
    fn the_snapshot_first_read_asks_for_the_list_only_with_a_known_account() {
        let with = snapshot_first_query(true);
        assert!(with.starts_with("query ($userId: Int)"));
        assert!(with.contains("MediaListCollection(userId: $userId, type: ANIME, perChunk: 500, chunk: 1, forceSingleCompletedList: true)"));
        assert!(with.contains("Viewer { id name mediaListOptions { scoreFormat } favourites {"));
        let without = snapshot_first_query(false);
        assert!(!without.contains("MediaListCollection"));
        assert!(!without.contains("$userId"), "an unused variable fails validation");
        for q in [&with, &without] {
            // Exactly FAV_READ_PAGES aliased pages: AniList refuses a 9th key.
            for p in 1..=FAV_READ_PAGES {
                assert!(q.contains(&format!("p{p}: anime(page: {p}, perPage: {FAV_PAGE_SIZE})")));
            }
            assert!(!q.contains(&format!("p{}:", FAV_READ_PAGES + 1)));
        }
        // The chunked read keeps the same field with its chunk variable.
        assert!(SNAPSHOT_COLLECTION_QUERY.starts_with("query ($userId: Int, $chunk: Int)"));
        assert!(SNAPSHOT_COLLECTION_QUERY.contains("perChunk: 500, chunk: $chunk, forceSingleCompletedList: true"));
        assert!(SNAPSHOT_COLLECTION_QUERY.contains("score(format: POINT_100)"));
    }

    #[test]
    fn a_refused_combined_read_falls_back_and_a_real_failure_does_not() {
        use FirstReadFail::{Fail, Fallback};
        assert_eq!(first_read_fail(&AnilistError::BadRequest("Max query complexity".into())), Fallback { refused: true });
        assert_eq!(first_read_fail(&AnilistError::HttpStatus(400)), Fallback { refused: true });
        // A passing fault falls back once and never turns the combined read off.
        assert_eq!(first_read_fail(&AnilistError::GraphQL("Internal Server Error".into())), Fallback { refused: false });
        assert_eq!(first_read_fail(&AnilistError::NotFound), Fallback { refused: false });
        assert_eq!(first_read_fail(&AnilistError::MissingData), Fallback { refused: false });
        assert_eq!(first_read_fail(&AnilistError::Decode("x".into())), Fallback { refused: false });
        // These would fail the separate reads too: the snapshot fails as before.
        assert_eq!(first_read_fail(&AnilistError::Unauthorized), Fail);
        assert_eq!(first_read_fail(&AnilistError::RateLimited), Fail);
        assert_eq!(first_read_fail(&AnilistError::Network("t".into())), Fail);
        assert_eq!(first_read_fail(&AnilistError::NotSent("t".into())), Fail);
        assert_eq!(first_read_fail(&AnilistError::HttpStatus(500)), Fail);
        assert_eq!(first_read_fail(&AnilistError::HttpStatus(403)), Fail);
    }

    #[test]
    fn the_combined_answer_reads_into_viewer_list_and_favourites() {
        let body = json!({
            "Viewer": {
                "id": 42, "name": null, "mediaListOptions": { "scoreFormat": "POINT_10" },
                "favourites": {
                    "p2": { "pageInfo": { "hasNextPage": false }, "nodes": [{ "id": 9 }] },
                    "p1": { "pageInfo": { "hasNextPage": true }, "nodes": [{ "id": 7 }, null, { "id": 8 }] },
                    "p3": null
                }
            },
            "MediaListCollection": {
                "hasNextChunk": false,
                "lists": [
                    { "isCustomList": true, "entries": [{ "id": 3, "mediaId": 30, "status": "CURRENT" }] },
                    { "isCustomList": false, "entries": [
                        { "id": 1, "mediaId": 10, "status": "COMPLETED", "progress": 12, "score": 80 },
                        null
                    ] },
                    null
                ]
            }
        });
        let resp: SnapshotFirstResp = serde_json::from_value(body).unwrap();
        let v = resp.viewer.unwrap();
        assert_eq!(v.id, 42);
        assert_eq!(v.name, "");
        assert_eq!(v.options.and_then(|o| o.score_format).as_deref(), Some("POINT_10"));
        let favs = fav_pages_from(v.favourites.unwrap_or_default());
        assert_eq!(favs, vec![fav_page(1, Some(true), &[7, 8]), fav_page(2, Some(false), &[9])]);
        let mut out = Vec::new();
        let mut custom = Vec::new();
        let more = fold_collection_chunk(resp.collection.unwrap(), &mut out, &mut custom);
        assert!(!more);
        assert_eq!(out.iter().map(|e| e.media_id).collect::<Vec<_>>(), vec![10]);
        assert_eq!(custom.iter().map(|e| e.media_id).collect::<Vec<_>>(), vec![30]);

        // Without the list field (the account id was not known yet).
        let resp: SnapshotFirstResp =
            serde_json::from_value(json!({ "Viewer": { "id": 5, "name": "a", "favourites": {} } })).unwrap();
        assert!(resp.collection.is_none());
        assert_eq!(resp.viewer.unwrap().id, 5);
    }

    #[tokio::test]
    async fn prefetched_favourites_that_end_in_the_batch_send_nothing() {
        // `has_next` false inside the first batch: the pass is done without a
        // request (an empty token would fail any send).
        let first = vec![fav_page(1, Some(true), &[1, 2]), fav_page(2, Some(false), &[3])];
        let ids = read_favourites("", Some(first)).await.unwrap();
        assert_eq!(ids, vec![1, 2, 3]);
        // An empty list (page 1 with no next page) is also complete.
        let ids = read_favourites("", Some(vec![fav_page(1, Some(false), &[])])).await.unwrap();
        assert!(ids.is_empty());
    }

    #[test]
    fn a_media_read_of_no_such_title_is_not_found_not_failed() {
        // A stale mapped id: AniList answered, so it must not read as an outage.
        assert_eq!(media_err_code(AnilistError::NotFound, "", "s"), E_NOT_FOUND);
        assert_eq!(media_err_code(AnilistError::RateLimited, "", "s"), E_RATE_LIMITED);
    }

    #[test]
    fn a_toggle_starts_from_a_confirmed_result_over_a_lagging_read() {
        let young = std::time::Duration::from_secs(25);
        // No mark: read, then decide from the read.
        assert_eq!(fav_start(None, true), FavStart::Toggle { from: None, aged: None });
        // Aura's toggle confirmed `true` 25 s ago and the read may still serve
        // the old `false`: a click to turn it on sends nothing (the 19:09
        // double toggle), a click to turn it off toggles from `true`.
        assert_eq!(fav_start(Some((Known(true), young)), true), FavStart::Done { state: true, confirmed: true });
        assert_eq!(fav_start(Some((Known(true), young)), false), FavStart::Toggle { from: Some(true), aged: None });
        assert_eq!(fav_start(Some((Known(false), young)), true), FavStart::Toggle { from: Some(false), aged: None });
    }

    #[test]
    fn past_the_lag_a_read_decides_over_a_confirmed_result() {
        // The user favourited X in Aura, then removed it on anilist.co two
        // minutes later. A click to remove it in Aura must start from the read
        // (false: nothing to send), never from the old mark (which would send
        // a toggle that ADDS it back).
        let old = FAV_DIRECTION_TTL;
        assert_eq!(fav_start(Some((Known(true), old)), false), FavStart::Toggle { from: None, aged: Some(true) });
        assert_eq!(fav_start(Some((Known(true), old)), true), FavStart::Toggle { from: None, aged: Some(true) });
        let just_under = FAV_DIRECTION_TTL - std::time::Duration::from_millis(1);
        assert_eq!(
            fav_start(Some((Known(true), just_under)), false),
            FavStart::Toggle { from: Some(true), aged: None },
        );
        // The direction window sits above the lag seen (25 s) and inside the
        // read overlay, which itself lets another device's change show within
        // minutes.
        assert!(FAV_DIRECTION_TTL > std::time::Duration::from_secs(25));
        assert!(FAV_DIRECTION_TTL <= FAV_RECENT_TTL);
        assert!(FAV_RECENT_TTL <= std::time::Duration::from_secs(3 * 60));
        // An unconfirmed mark still refuses at any age inside its window.
        let late = FAV_UNKNOWN_TTL - std::time::Duration::from_millis(1);
        assert_eq!(fav_start(Some((Unknown(None), late)), true), FavStart::Refuse);
    }

    #[test]
    fn a_lookup_reports_the_marks_age() {
        let mut m = FavRecent::new();
        let t0 = Instant::now();
        fav_recent_insert(&mut m, "a", 7, Known(true), t0);
        let at = t0 + std::time::Duration::from_secs(100);
        assert_eq!(fav_recent_lookup_aged(&m, "a", 7, at), Some((Known(true), std::time::Duration::from_secs(100))));
        assert_eq!(fav_recent_lookup_aged(&m, "a", 7, t0 + FAV_RECENT_TTL), None);
    }

    #[test]
    fn an_unconfirmed_toggle_never_decides_a_direction() {
        // Asked for the state already reported: answered, nothing sent, still
        // flagged as unconfirmed.
        let age = std::time::Duration::from_secs(5);
        assert_eq!(fav_start(Some((Unknown(Some(true)), age)), true), FavStart::Done { state: true, confirmed: false });
        // Asked for the other state, or nothing was reported: refused.
        assert_eq!(fav_start(Some((Unknown(Some(true)), age)), false), FavStart::Refuse);
        assert_eq!(fav_start(Some((Unknown(None), age)), true), FavStart::Refuse);
        assert_eq!(fav_start(Some((Unknown(None), age)), false), FavStart::Refuse);
    }

    #[test]
    fn marks_expire_by_kind_and_stay_per_account() {
        let mut m = FavRecent::new();
        let t0 = Instant::now();
        fav_recent_insert(&mut m, "acct-a", 7, Known(true), t0);
        assert_eq!(fav_recent_lookup(&m, "acct-a", 7, t0), Some(Known(true)));
        assert_eq!(fav_recent_lookup(&m, "acct-b", 7, t0), None);
        assert_eq!(fav_recent_lookup(&m, "acct-a", 8, t0), None);
        assert_eq!(fav_recent_lookup(&m, "acct-a", 7, t0 + FAV_RECENT_TTL), None);
        // A newer toggle replaces the older one, and an unconfirmed mark lives
        // for its own window.
        fav_recent_insert(&mut m, "acct-a", 7, Unknown(None), t0);
        assert_eq!(fav_recent_lookup(&m, "acct-a", 7, t0), Some(Unknown(None)));
        let mid = t0 + FAV_UNKNOWN_TTL - std::time::Duration::from_millis(1);
        assert_eq!(fav_recent_lookup(&m, "acct-a", 7, mid), Some(Unknown(None)));
        assert_eq!(fav_recent_lookup(&m, "acct-a", 7, t0 + FAV_UNKNOWN_TTL), None);
    }

    #[test]
    fn marks_are_capped_expired_then_oldest_first() {
        let mut m = FavRecent::new();
        let t0 = Instant::now();
        for i in 0..(FAV_RECENT_CAP as u64 + 10) {
            fav_recent_insert(&mut m, "a", i, Known(true), t0 + std::time::Duration::from_millis(i));
        }
        assert_eq!(m.len(), FAV_RECENT_CAP);
        let now = t0 + std::time::Duration::from_secs(1);
        assert_eq!(fav_recent_lookup(&m, "a", 0, now), None);
        assert_eq!(fav_recent_lookup(&m, "a", 9, now), None);
        assert_eq!(fav_recent_lookup(&m, "a", 10, now), Some(Known(true)));
        // Expired marks go before live ones, even when the live one is older
        // than the newest marks.
        let mut m = FavRecent::new();
        fav_recent_insert(&mut m, "a", 1, Unknown(Some(true)), t0);
        let later = t0 + FAV_UNKNOWN_TTL + std::time::Duration::from_secs(1);
        let live_at = later - std::time::Duration::from_secs(1);
        fav_recent_insert(&mut m, "a", 2, Known(true), live_at);
        for i in 3..(FAV_RECENT_CAP as u64 + 2) {
            fav_recent_insert(&mut m, "a", i, Known(true), later);
        }
        assert_eq!(m.len(), FAV_RECENT_CAP);
        assert!(!m.contains_key(&("a".to_string(), 1)));
        assert!(m.contains_key(&("a".to_string(), 2)));
    }

    #[test]
    fn a_lagging_favourites_list_is_held_at_the_state_aura_reported() {
        let mut m = FavRecent::new();
        let t0 = Instant::now();
        fav_recent_insert(&mut m, "a", 166873, Known(true), t0);
        fav_recent_insert(&mut m, "a", 5, Known(false), t0);
        fav_recent_insert(&mut m, "a", 6, Unknown(Some(true)), t0);
        // Nothing reported: the read stands.
        fav_recent_insert(&mut m, "a", 3, Unknown(None), t0);
        fav_recent_insert(&mut m, "b", 9, Known(true), t0);
        let mut list = vec![1, 5, 3];
        assert_eq!(fav_recent_apply(&m, "a", &mut list, t0), 3);
        list.sort_unstable();
        assert_eq!(list, vec![1, 3, 6, 166873]);
        // Already in agreement: nothing changes.
        assert_eq!(fav_recent_apply(&m, "a", &mut list, t0), 0);
        // Expired: the read stands.
        let mut list = vec![5];
        assert_eq!(fav_recent_apply(&m, "a", &mut list, t0 + FAV_RECENT_TTL), 0);
        assert_eq!(list, vec![5]);
    }

    #[test]
    fn only_a_refused_request_is_known_to_have_changed_nothing() {
        for e in [
            AnilistError::Network("timeout".into()),
            AnilistError::Decode("eof".into()),
            AnilistError::MissingData,
            AnilistError::HttpStatus(502),
            AnilistError::HttpStatus(500),
        ] {
            assert!(toggle_error_may_have_landed(&e), "{e}");
        }
        for e in [
            AnilistError::Unauthorized,
            AnilistError::NotFound,
            AnilistError::RateLimited,
            AnilistError::GraphQL("boom".into()),
            AnilistError::BadRequest("Max query complexity".into()),
            AnilistError::HttpStatus(400),
            // AniList's API switched off: nothing ran.
            AnilistError::HttpStatus(403),
            AnilistError::Superseded,
            // The connection never opened: nothing left the machine.
            AnilistError::NotSent("dns error".into()),
        ] {
            assert!(!toggle_error_may_have_landed(&e), "{e}");
        }
    }

    fn raw(data: Option<Value>, error: Option<AnilistError>) -> Result<al::RawAnswer, AnilistError> {
        Ok(al::RawAnswer { data, error })
    }

    #[test]
    fn a_toggle_is_confirmed_only_by_a_payload_showing_the_state_asked_for() {
        let whole_with = json!({ "ToggleFavourite": {
            "p1": { "pageInfo": { "hasNextPage": false }, "nodes": [{ "id": 166873 }] } } });
        let whole_without = json!({ "ToggleFavourite": {
            "p1": { "pageInfo": { "hasNextPage": false }, "nodes": [{ "id": 1 }] } } });
        let past_pages = json!({ "ToggleFavourite": {
            "p1": { "pageInfo": { "hasNextPage": true }, "nodes": [{ "id": 1 }] } } });
        assert_eq!(toggle_outcome(raw(Some(whole_with.clone()), None), 166873, true), ToggleOutcome::Confirmed);
        assert_eq!(toggle_outcome(raw(Some(whole_without.clone()), None), 166873, false), ToggleOutcome::Confirmed);
        // The other state: a stale start or a lagging payload, which cannot be
        // told apart, so never confirmed.
        assert_eq!(
            toggle_outcome(raw(Some(whole_with), None), 166873, false),
            ToggleOutcome::Unconfirmed(Some(true)),
        );
        assert_eq!(
            toggle_outcome(raw(Some(whole_without), None), 166873, true),
            ToggleOutcome::Unconfirmed(Some(false)),
        );
        assert_eq!(toggle_outcome(raw(Some(past_pages), None), 166873, false), ToggleOutcome::Unconfirmed(None));
        // Ran, but a page failed beside it (a 200 with data AND errors[]).
        let partial = json!({ "ToggleFavourite": { "p1": null } });
        assert_eq!(
            toggle_outcome(raw(Some(partial), Some(AnilistError::GraphQL("boom".into()))), 166873, true),
            ToggleOutcome::Unconfirmed(None),
        );
    }

    #[test]
    fn a_failed_toggle_is_refused_or_may_have_landed() {
        let t = |r| toggle_outcome(r, 7, true);
        assert_eq!(t(Err(AnilistError::RateLimited)), ToggleOutcome::Refused(AnilistError::RateLimited));
        assert_eq!(t(Err(AnilistError::Unauthorized)), ToggleOutcome::Refused(AnilistError::Unauthorized));
        assert_eq!(
            t(Err(AnilistError::BadRequest("validation".into()))),
            ToggleOutcome::Refused(AnilistError::BadRequest("validation".into())),
        );
        assert_eq!(
            t(Err(AnilistError::Network("body read failed".into()))),
            ToggleOutcome::MayHaveLanded(AnilistError::Network("body read failed".into())),
        );
        assert_eq!(t(Err(AnilistError::HttpStatus(504))), ToggleOutcome::MayHaveLanded(AnilistError::HttpStatus(504)));
        // A 200 with no payload: refused only when the answer says so outright.
        assert_eq!(
            t(raw(None, Some(AnilistError::NotFound))),
            ToggleOutcome::Refused(AnilistError::NotFound),
        );
        assert_eq!(
            t(raw(Some(json!({ "ToggleFavourite": null })), Some(AnilistError::GraphQL("Internal".into())))),
            ToggleOutcome::MayHaveLanded(AnilistError::GraphQL("Internal".into())),
        );
        assert_eq!(t(raw(None, None)), ToggleOutcome::MayHaveLanded(AnilistError::MissingData));
    }

    #[test]
    fn toggle_pages_read_from_page_1_unless_the_list_is_known_long() {
        let head: Vec<u32> = (1..=TOGGLE_FAV_PAGES).collect();
        for want in [true, false] {
            // No count (no snapshot yet), or any list that fits: page 1 on.
            // No `pageInfo.total` decides it, so a wrong one cannot shrink it.
            for len in [None, Some(0), Some(1), Some(24), Some(60), Some(150), Some(174)] {
                assert_eq!(toggle_pages(len, want), head, "{len:?} {want}");
            }
            assert_eq!(toggle_pages(Some(u64::MAX), want).len(), TOGGLE_FAV_PAGES as usize);
        }
        // An add on a list whose end (plus a page of margin) is past page 8:
        // the tail, where it lands.
        assert_eq!(toggle_pages(Some(175), true), (2..=9).collect::<Vec<u32>>());
        assert_eq!(toggle_pages(Some(199), true), (2..=9).collect::<Vec<u32>>());
        assert_eq!(toggle_pages(Some(500), true), (15..=22).collect::<Vec<u32>>());
        // A removal keeps page 1 while the pages can cover the whole list.
        assert_eq!(toggle_pages(Some(175), false), head);
        assert_eq!(toggle_pages(Some(200), false), head);
        // Past that it cannot be confirmed anyway: the tail, like an add.
        assert_eq!(toggle_pages(Some(201), false), (3..=10).collect::<Vec<u32>>());
        // The mutation stays far under AniList's complexity cap of 500
        // (about 5 per aliased page).
        assert!(TOGGLE_FAV_PAGES * 5 + 10 < 500);
        // AniList refuses more than 8 response keys on one field.
        assert!(TOGGLE_FAV_PAGES <= 8);
    }

    /// A toggle payload of `pages` over a favourites list of `ids`.
    fn payload_over(ids: &[u64], pages: &[u32]) -> Value {
        let mut toggle = serde_json::Map::new();
        for &p in pages {
            let from = ((p - 1) as usize * FAV_PAGE_SIZE as usize).min(ids.len());
            let to = (p as usize * FAV_PAGE_SIZE as usize).min(ids.len());
            let nodes: Vec<Value> = ids[from..to].iter().map(|id| json!({ "id": id })).collect();
            toggle.insert(format!("p{p}"), json!({ "pageInfo": { "hasNextPage": to < ids.len() }, "nodes": nodes }));
        }
        json!({ "ToggleFavourite": Value::Object(toggle) })
    }

    #[test]
    fn toggles_on_a_list_of_60_are_confirmed_whatever_its_total_said() {
        // 60 favourites, no count known (or AniList's `total` said 1): the
        // payload reads pages 1..=8, so both directions are confirmed.
        let pages = toggle_pages(None, false);
        let removed: Vec<u64> = (1..=59).collect();
        assert_eq!(
            toggle_outcome(raw(Some(payload_over(&removed, &pages)), None), 166873, false),
            ToggleOutcome::Confirmed,
        );
        let mut added: Vec<u64> = (1..=60).collect();
        added.push(166873);
        let pages = toggle_pages(None, true);
        assert_eq!(
            toggle_outcome(raw(Some(payload_over(&added, &pages)), None), 166873, true),
            ToggleOutcome::Confirmed,
        );
        // An add on a known list of 500 lands on page 21, inside the tail.
        let mut long: Vec<u64> = (1..=500).collect();
        long.push(166873);
        let pages = toggle_pages(Some(500), true);
        assert_eq!(
            toggle_outcome(raw(Some(payload_over(&long, &pages)), None), 166873, true),
            ToggleOutcome::Confirmed,
        );
    }

    #[test]
    fn fav_lens_are_capped_least_recently_written_first() {
        let mut m = FavLens::new();
        let t0 = Instant::now();
        for i in 0..(VIEWER_IDS_CAP as u64 + 2) {
            fav_lens_insert(&mut m, &fav_account(i), i * 10, t0 + std::time::Duration::from_millis(i));
        }
        assert_eq!(m.len(), VIEWER_IDS_CAP);
        assert!(!m.contains_key(&fav_account(0)) && !m.contains_key(&fav_account(1)));
        fav_lens_insert(&mut m, &fav_account(2), 7, t0 + std::time::Duration::from_secs(1));
        assert_eq!(m.len(), VIEWER_IDS_CAP);
        assert_eq!(m.get(&fav_account(2)).map(|e| e.0), Some(7));
    }

    #[test]
    fn a_removal_on_a_list_of_80_is_confirmed() {
        // 80 favourites, the title removed: the payload reads pages 1..=8 and
        // the list (79 now) ends on page 4.
        let pages = toggle_pages(Some(80), false);
        let ids: Vec<u64> = (1..=79).collect();
        let payload = payload_over(&ids, &pages);
        assert_eq!(toggle_outcome(raw(Some(payload.clone()), None), 166873, false), ToggleOutcome::Confirmed);
        // The same pages showing it still there: the other state, never confirmed.
        assert_eq!(toggle_outcome(raw(Some(payload), None), 40, false), ToggleOutcome::Unconfirmed(Some(true)));
        // The old tail-only read could not have confirmed it.
        let tail: Vec<FavPage> = [2u32, 3, 4]
            .iter()
            .map(|&p| fav_page(p, Some(p < 4), &[]))
            .collect();
        assert_eq!(payload_membership(&tail, 166873), None);
    }

    #[test]
    fn marks_follow_the_anilist_account_across_grants() {
        // Two grants (a reconnect) of one account share its marks; another
        // account does not.
        assert_eq!(fav_account(42), fav_account(42));
        assert_ne!(fav_account(42), fav_account(43));
        let mut m = FavRecent::new();
        let t0 = Instant::now();
        fav_recent_insert(&mut m, &fav_account(42), 7, Known(true), t0);
        assert_eq!(fav_recent_lookup(&m, &fav_account(42), 7, t0), Some(Known(true)));
        assert_eq!(fav_recent_lookup(&m, &fav_account(43), 7, t0), None);
    }

    #[test]
    fn viewer_ids_are_capped_least_recently_used_first() {
        let mut m = ViewerIds::new();
        let t0 = Instant::now();
        for i in 0..(VIEWER_IDS_CAP as u64 + 3) {
            viewer_ids_insert(&mut m, format!("g{i}"), 100 + i, t0 + std::time::Duration::from_millis(i));
        }
        assert_eq!(m.len(), VIEWER_IDS_CAP);
        assert!(!m.contains_key("g0") && !m.contains_key("g2"));
        assert_eq!(m.get("g3").map(|e| e.0), Some(103));
        // A grant's id is replaced, never duplicated.
        viewer_ids_insert(&mut m, "g3".to_string(), 999, t0 + std::time::Duration::from_secs(1));
        assert_eq!(m.len(), VIEWER_IDS_CAP);
        assert_eq!(m.get("g3").map(|e| e.0), Some(999));
    }

    #[tokio::test]
    async fn a_queued_favourite_is_sent_only_for_the_account_it_was_clicked_for() {
        // Cached viewer ids only: no request leaves, no keyring is touched.
        viewer_id_remember("fav-test-grant-a1", 9_100_001);
        viewer_id_remember("fav-test-grant-a2", 9_100_001);
        viewer_id_remember("fav-test-grant-b", 9_100_002);
        // No reconnect while the click waited.
        assert_eq!(favourite_viewer("fav-test-grant-a1", "fav-test-grant-a1", "s").await, Ok(9_100_001));
        // Reconnected to the same AniList account (a new token): sent.
        assert_eq!(favourite_viewer("fav-test-grant-a1", "fav-test-grant-a2", "s").await, Ok(9_100_001));
        // Reconnected to another AniList account: refused, nothing sent.
        assert_eq!(
            favourite_viewer("fav-test-grant-a1", "fav-test-grant-b", "s").await,
            Err(E_NOT_CONNECTED.to_string()),
        );
    }

    #[test]
    fn toggle_mutation_aliases_each_page() {
        let q = toggle_favourite_mutation(&[1, 2]);
        assert!(q.starts_with("mutation ($animeId: Int) { ToggleFavourite(animeId: $animeId) {"));
        assert!(q.contains("p1: anime(page: 1, perPage: 25) { pageInfo { hasNextPage } nodes { id } }"));
        assert!(q.contains("p2: anime(page: 2, perPage: 25)"));
        assert_eq!(q.matches('{').count(), q.matches('}').count());
    }

    #[test]
    fn toggle_payload_parses_its_aliased_pages() {
        let raw = json!({ "ToggleFavourite": {
            "p2": { "pageInfo": { "hasNextPage": false }, "nodes": [{ "id": 30 }, null] },
            "p1": { "pageInfo": { "hasNextPage": true }, "nodes": [{ "id": 10 }, { "id": 20 }] },
            "bogus": null,
        }});
        let pages = serde_json::from_value::<ToggleFavouriteResp>(raw).unwrap().pages();
        assert_eq!(pages, vec![fav_page(1, Some(true), &[10, 20]), fav_page(2, Some(false), &[30])]);
        assert!(serde_json::from_value::<ToggleFavouriteResp>(json!({ "ToggleFavourite": null }))
            .unwrap()
            .pages()
            .is_empty());
    }

    #[test]
    fn the_favourites_read_aliases_every_page_in_one_query() {
        let pages: Vec<u32> = (1..=FAV_READ_PAGES).collect();
        let q = favourites_read_query(&pages);
        assert!(q.starts_with("query { Viewer { favourites { p1: anime(page: 1, perPage: 25)"));
        assert!(q.contains(&format!("p{FAV_READ_PAGES}: anime(page: {FAV_READ_PAGES}, perPage: 25)")));
        assert_eq!(q.matches(": anime(").count(), FAV_READ_PAGES as usize);
        assert_eq!(q.matches('{').count(), q.matches('}').count());
        let raw = json!({ "Viewer": { "favourites": {
            "p2": { "pageInfo": { "hasNextPage": false }, "nodes": [{ "id": 3 }] },
            "p1": { "pageInfo": { "hasNextPage": true }, "nodes": [{ "id": 1 }, null, { "id": 2 }] },
        }}});
        let got = serde_json::from_value::<FavouritesResp>(raw).unwrap().pages();
        assert_eq!(got, vec![fav_page(1, Some(true), &[1, 2]), fav_page(2, Some(false), &[3])]);
        assert!(serde_json::from_value::<FavouritesResp>(json!({ "Viewer": null })).unwrap().pages().is_empty());
    }

    #[test]
    fn a_favourites_batch_folds_until_the_list_ends() {
        let mut ids = Vec::new();
        let got = [fav_page(1, Some(true), &[1, 2]), fav_page(2, Some(false), &[3]), fav_page(3, Some(false), &[])];
        assert_eq!(fav_fold(&mut ids, None, &got, &[1, 2, 3], true), FavFold::Done);
        assert_eq!(ids, vec![1, 2, 3]);
        // Every page has a next one: read on.
        let mut ids = Vec::new();
        let got = [fav_page(1, Some(true), &[1]), fav_page(2, Some(true), &[2])];
        assert_eq!(fav_fold(&mut ids, None, &got, &[1, 2], true), FavFold::More);
        assert_eq!(ids, vec![1, 2]);
        // A page missing from the answer ends the list, as a null page did.
        let mut ids = Vec::new();
        let got = [fav_page(1, Some(true), &[1])];
        assert_eq!(fav_fold(&mut ids, None, &got, &[1, 2], true), FavFold::Done);
        assert_eq!(ids, vec![1]);
    }

    #[test]
    fn a_removal_between_two_favourites_requests_is_caught_at_the_overlap() {
        // The first request ended on page 12 as [300, 301]; a title before
        // it was removed before the second request, so page 12 now starts
        // one place later and 300 slid into page 11, already read.
        let prev = fav_page(12, Some(true), &[300, 301]);
        let moved = [fav_page(12, Some(true), &[301, 302]), fav_page(13, Some(false), &[303])];
        let mut ids = vec![1, 300, 301];
        assert_eq!(fav_fold(&mut ids, Some(&prev), &moved, &[12, 13], true), FavFold::Shifted);
        // Not strict (the last pass): the re-read page's ids are kept too.
        let mut ids = vec![1, 300, 301];
        assert_eq!(fav_fold(&mut ids, Some(&prev), &moved, &[12, 13], false), FavFold::Done);
        assert_eq!(ids, vec![1, 300, 301, 301, 302, 303]);
        // Unchanged: the overlap page is not added twice.
        let same = [fav_page(12, Some(true), &[300, 301]), fav_page(13, Some(false), &[302])];
        let mut ids = vec![1, 300, 301];
        assert_eq!(fav_fold(&mut ids, Some(&prev), &same, &[12, 13], true), FavFold::Done);
        assert_eq!(ids, vec![1, 300, 301, 302]);
    }

    #[test]
    fn a_401_clears_only_the_token_that_was_refused() {
        assert_eq!(refused_token_fate("t1", Some("t1")), RefusedToken::Cleared);
        // The user reconnected while this request waited: keep the new grant.
        assert_eq!(refused_token_fate("t1", Some("t2")), RefusedToken::Replaced);
        assert_eq!(refused_token_fate("t1", None), RefusedToken::AlreadyGone);
    }

    #[test]
    fn the_payload_decides_membership_only_when_it_can() {
        let whole = [fav_page(1, Some(true), &[1, 2]), fav_page(2, Some(false), &[3]), fav_page(3, Some(false), &[])];
        assert_eq!(payload_membership(&whole, 3), Some(true));
        assert_eq!(payload_membership(&whole, 99), Some(false));
        // A gap, no page 1, or an unknown hasNextPage: absence proves nothing.
        let gap = [fav_page(1, Some(true), &[1]), fav_page(3, Some(false), &[])];
        assert_eq!(payload_membership(&gap, 99), None);
        let tail = [fav_page(7, Some(true), &[]), fav_page(8, Some(false), &[166873])];
        assert_eq!(payload_membership(&tail, 166873), Some(true));
        assert_eq!(payload_membership(&tail, 5), None);
        let unknown = [fav_page(1, None, &[1])];
        assert_eq!(payload_membership(&unknown, 2), None);
        // Every page read still has a next one: the list runs past them.
        let short = [fav_page(1, Some(true), &[1]), fav_page(2, Some(true), &[2])];
        assert_eq!(payload_membership(&short, 3), None);
        assert_eq!(payload_membership(&[], 1), None);
    }

    #[test]
    fn the_persisted_viewer_ids_keep_only_well_formed_entries() {
        let mut loaded = HashMap::new();
        loaded.insert("0123456789abcdef".to_string(), 42u64);
        loaded.insert("not-a-grant-hash".to_string(), 7);
        loaded.insert("fedcba9876543210".to_string(), 0);
        loaded.insert("0123456789ABCDEF".to_string(), 9);
        let kept = viewer_ids_on_disk(loaded);
        assert_eq!(kept, vec![("0123456789ABCDEF".to_string(), 9), ("0123456789abcdef".to_string(), 42)]);
        let many: HashMap<String, u64> = (0..20u64).map(|i| (format!("{i:016x}"), i + 1)).collect();
        assert_eq!(viewer_ids_on_disk(many).len(), VIEWER_IDS_CAP);
    }

    #[test]
    fn plan_account_is_a_short_hash_of_the_grant() {
        let a = plan_account("token-a");
        assert_eq!(a.len(), 16);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(a, plan_account("token-a"));
        assert_ne!(a, plan_account("token-b"));
        assert!(!a.contains("token"));
    }

    fn tref(id: &str, media_type: Option<&str>, season: Option<u32>, anilist_id: Option<u64>) -> TitleRef {
        TitleRef {
            key: id.to_string(),
            id: id.to_string(),
            media_type: media_type.map(String::from),
            season,
            anilist_id,
            pick: false,
            episode: None,
            title: None,
            year: None,
            episodes: None,
            ask: false,
        }
    }

    fn c(anilist_id: u64, season: Option<u32>) -> Candidate {
        Candidate { anilist_id, season, part: None, via: None, mal_id: None }
    }

    #[test]
    fn resolve_ref_against_a_test_snapshot() {
        // tt9000001: a two-cour show plus an OVA. tt9000002: a movie with one
        // row. tt9000003: an untagged absolute-numbered single row (One Piece
        // shape). tt9000004: a movie id Fribb lists twice. tt9000005: one
        // non-main row only.
        let snap = r#"[
            {"type":"TV","anilist_id":101,"mal_id":1,"imdb_id":"tt9000001","season":{"tvdb":1}},
            {"type":"OVA","anilist_id":102,"mal_id":2,"imdb_id":"tt9000001","season":{"tvdb":0}},
            {"type":"TV","anilist_id":103,"mal_id":3,"imdb_id":"tt9000001","season":{"tvdb":2}},
            {"type":"MOVIE","anilist_id":201,"mal_id":21,"imdb_id":"tt9000002"},
            {"type":"TV","anilist_id":301,"mal_id":31,"imdb_id":"tt9000003"},
            {"type":"MOVIE","anilist_id":401,"mal_id":41,"imdb_id":"tt9000004"},
            {"type":"MOVIE","anilist_id":402,"mal_id":42,"imdb_id":"tt9000004"},
            {"type":"SPECIAL","anilist_id":501,"mal_id":51,"imdb_id":"tt9000005","season":{"tmdb":0}},
            {"type":"TV","anilist_id":601,"mal_id":61,"imdb_id":["tt9000006"],"season":{"tvdb":2,"tmdb":2}},
            {"type":"TV","anilist_id":602,"mal_id":62,"imdb_id":["tt9000006"],"season":{"tvdb":2,"tmdb":2},"episode_offset":{"tvdb":12,"tmdb":12}}
        ]"#;
        assert!(crate::anime_id_map::install_snapshot_for_test(snap) >= 5);

        let done = |r: TitleRef| match resolve_local(&r) {
            Local::Done(v) => v,
            other => panic!("expected a local answer, got {other:?}"),
        };

        // An exact AIOMetadata id wins over everything.
        assert_eq!(done(tref("tt9000001", Some("series"), Some(2), Some(999))), vec![c(999, Some(2))]);
        // anilist: is exact; kitsu / mal / anidb go to yuna.moe.
        assert_eq!(done(tref("anilist:21", Some("series"), None, None)), vec![c(21, None)]);
        assert_eq!(resolve_local(&tref("kitsu:46474", Some("series"), None, None)), Local::Yuna("kitsu".into(), 46474));
        assert_eq!(resolve_local(&tref("mal:5114", Some("anime"), Some(1), Some(0))), Local::Yuna("mal".into(), 5114));
        // A prefix id is the meta's root cour: no answer for another season.
        assert!(done(tref("mal:5114", Some("anime"), Some(2), Some(0))).is_empty(), "root id, season 2");
        assert!(done(tref("anilist:21", Some("series"), Some(2), None)).is_empty(), "root id, season 2");
        assert!(done(tref("kitsu:46474", Some("series"), Some(0), None)).is_empty(), "root id, specials");
        assert_eq!(done(tref("anilist:21", Some("series"), Some(1), None)), vec![c(21, None)]);
        assert_eq!(done(tref("anilist:21", Some("series"), Some(2), Some(77))), vec![c(77, Some(2))], "exact id wins");

        // Season strict.
        assert_eq!(done(tref("tt9000001", Some("series"), Some(2), None)), vec![c(103, Some(2))]);
        assert_eq!(done(tref("tt9000001", Some("series"), Some(1), None)), vec![c(101, Some(1))]);
        assert!(done(tref("tt9000001", Some("series"), Some(3), None)).is_empty(), "no such cour");
        assert!(done(tref("tt9000003", Some("series"), Some(2), None)).is_empty(), "untagged single row, later season");
        assert!(done(tref("tt9000001", Some("series"), Some(0), None)).is_empty(), "specials");

        // A split season (Slime S2 shape): the episode picks the cour.
        let ep = |e: Option<u32>| TitleRef { episode: e, ..tref("tt9000006", Some("series"), Some(2), None) };
        assert!(done(ep(None)).is_empty(), "split season, no episode");
        // Each answer names its part (the hover card's "S2 · P2").
        let part = |id: u64, p: u32| Candidate { part: Some(p), ..c(id, Some(2)) };
        assert_eq!(done(ep(Some(3))), vec![part(601, 1)]);
        assert_eq!(done(ep(Some(13))), vec![part(602, 2)]);
        let wire: TitleRef = serde_json::from_value(json!({
            "key": "k", "id": "tt9000006", "mediaType": "series", "season": 2, "episode": 14
        }))
        .unwrap();
        assert_eq!(done(wire), vec![part(602, 2)]);
        // The cour offsets go back only for the split season (the frontend's
        // per-cour cache key); an unsplit season with an episode ignores it.
        assert_eq!(split_offsets_for(&ep(Some(3))), Some(vec![0, 12]));
        // So do the parts, with each cour's exact ids, whatever the episode
        // (the Detail page's part switch picks one with offset + 1).
        let want = Some(vec![
            CourPart { offset: 0, anilist_id: Some(601), mal_id: Some(61) },
            CourPart { offset: 12, anilist_id: Some(602), mal_id: Some(62) },
        ]);
        assert_eq!(split_parts_for(&ep(Some(3))), want);
        assert_eq!(split_parts_for(&ep(None)), want);
        assert_eq!(
            serde_json::to_value(split_parts_for(&ep(Some(20))).unwrap()).unwrap(),
            json!([{ "offset": 0, "anilistId": 601, "malId": 61 }, { "offset": 12, "anilistId": 602, "malId": 62 }]),
        );
        assert_eq!(split_parts_for(&tref("tt9000001", Some("series"), Some(2), None)), None, "unsplit");
        assert_eq!(split_parts_for(&tref("tt9000006", Some("series"), Some(2), Some(5))), None, "exact id");
        // Picking Part 1 explicitly (offset 0 + 1) and Part 2 (offset 12 + 1).
        assert_eq!(done(ep(Some(1))), vec![part(601, 1)]);
        assert_eq!(done(ep(Some(13))), vec![part(602, 2)]);
        // Title level names both parts.
        assert_eq!(done(tref("tt9000006", Some("series"), None, None)), vec![part(601, 1), part(602, 2)]);
        // The Simkl row's season scope over the same rows.
        let (cour, parts) = season_cour_ids("tt9000006", 2, Some(14));
        assert_eq!(cour, SeasonCour::Cour { anilist: Some(602), mal: Some(62) });
        assert_eq!(parts, want);
        assert_eq!(season_cour_ids("tt9000006", 2, None).0, SeasonCour::Unresolved, "split, no episode");
        assert_eq!(season_cour_ids("tt9000001", 2, None), (SeasonCour::Cour { anilist: Some(103), mal: Some(3) }, None));
        assert_eq!(season_cour_ids("tt9000001", 3, None).0, SeasonCour::Unresolved, "no such cour");
        assert_eq!(season_cour_ids("tt9000001", 0, None).0, SeasonCour::Unresolved, "specials");
        assert_eq!(season_cour_ids("tt9000003", 4, None).0, SeasonCour::OneEntry { anilist: Some(301), mal: Some(31) }, "one untagged entry");
        assert_eq!(season_cour_ids("tt9999999", 2, None).0, SeasonCour::Unknown);
        assert_eq!(split_offsets_for(&tref("tt9000001", Some("series"), Some(2), None)), None);
        assert_eq!(split_offsets_for(&tref("tt9000006", Some("series"), Some(2), Some(5))), None, "exact id");
        assert_eq!(split_offsets_for(&tref("tt9000006", Some("series"), None, None)), None, "title level");

        // A user's pick (`pick: true`) stands on an unsplit season and on
        // anything a split cannot concern, but never on a split season: there
        // the exact sources answer and the split still goes back, so the
        // frontend learns it and drops the pick.
        let picked = |id: &str, mt: &str, s: Option<u32>, e: Option<u32>| TitleRef {
            pick: true,
            episode: e,
            ..tref(id, Some(mt), s, Some(777))
        };
        assert_eq!(done(picked("tt9000001", "series", Some(2), None)), vec![c(777, Some(2))], "unsplit season");
        assert_eq!(done(picked("tt9000002", "movie", None, None)), vec![c(777, None)], "movie");
        assert_eq!(done(picked("kitsu:46474", "series", Some(1), None)), vec![c(777, Some(1))], "prefix id");
        assert_eq!(done(picked("tt9000006", "series", Some(2), Some(13))), vec![part(602, 2)], "split season: ignored");
        assert!(done(picked("tt9000006", "series", Some(2), None)).is_empty(), "split season, no episode: ignored");
        assert!(pick_ignored(&picked("tt9000006", "series", Some(2), Some(3))));
        assert!(!pick_ignored(&picked("tt9000001", "series", Some(2), None)));
        assert!(!pick_ignored(&tref("tt9000006", Some("series"), Some(2), Some(5))), "an exact AIOMetadata id is never a pick");
        assert_eq!(split_offsets_for(&picked("tt9000006", "series", Some(2), Some(3))), Some(vec![0, 12]));
        assert_eq!(split_parts_for(&picked("tt9000006", "series", Some(2), None)), want);
        assert_eq!(split_offsets_for(&picked("tt9000001", "series", Some(2), None)), None, "unsplit pick");
        let wire_pick: TitleRef = serde_json::from_value(json!({
            "key": "k", "id": "tt9000006", "mediaType": "series", "season": 2, "anilistId": 777, "pick": true, "episode": 2
        }))
        .unwrap();
        assert_eq!(done(wire_pick), vec![part(601, 1)]);
        // With no map a pick on an IMDb series waits for it (a split cannot
        // be told yet); an exact AIOMetadata id never waits.
        assert_eq!(resolve_local_with(&picked("tt9000001", "series", Some(2), None), || false), Local::NotReady);
        assert_eq!(
            resolve_local_with(&tref("tt9000001", Some("series"), Some(2), Some(5)), || false),
            Local::Done(vec![c(5, Some(2))]),
        );
        let unsplit_ep = TitleRef { episode: Some(7), ..tref("tt9000001", Some("series"), Some(2), None) };
        assert_eq!(done(unsplit_ep), vec![c(103, Some(2))]);

        // Movie: exactly one row.
        assert_eq!(done(tref("tt9000002", Some("movie"), None, None)), vec![c(201, None)]);
        assert!(done(tref("tt9000004", Some("movie"), None, None)).is_empty(), "two rows: ambiguous");

        // Title level: every main row, each with its season.
        assert_eq!(done(tref("tt9000001", Some("series"), None, None)), vec![c(101, Some(1)), c(103, Some(2))]);
        assert_eq!(done(tref("tt9000003", None, None, None)), vec![c(301, None)]);
        assert!(done(tref("tt9000005", Some("series"), None, None)).is_empty(), "a lone season-0 special never speaks for a series");
        assert_eq!(done(tref("tt9000003", Some("series"), Some(1), None)), vec![c(301, Some(1))], "untagged single row, season 1");

        // Unmatched.
        assert!(done(tref("tt9999999", Some("series"), None, None)).is_empty());
        assert!(done(tref("tmdb:123", Some("series"), None, None)).is_empty());
        assert!(done(tref("garbage", None, None, None)).is_empty());
        assert!(done(tref("kitsu:0", None, None, None)).is_empty());
    }

    #[test]
    fn plan_target_takes_the_lowest_unique_season() {
        let t = |cands: &[Candidate]| plan_target(cands, None);
        assert_eq!(t(&[]), None);
        assert_eq!(t(&[c(5, None)]), Some(5));
        assert_eq!(t(&[c(103, Some(2)), c(101, Some(1))]), Some(101));
        assert_eq!(t(&[c(1, None), c(2, None)]), None, "no season tags");
        assert_eq!(t(&[c(1, Some(1)), c(2, Some(1))]), None, "tie");
        // An untagged row may be the first season: never skipped for a tagged S2.
        assert_eq!(t(&[c(1, None), c(2, Some(2))]), None, "mixed tags");
        assert_eq!(t(&[c(2, Some(2)), c(1, None), c(3, Some(3))]), None, "mixed tags");
        // A split first season plans its Part 1; parts never break other ties.
        let p = |id: u64, season: u32, part: u32| Candidate { anilist_id: id, season: Some(season), part: Some(part), via: None, mal_id: None };
        assert_eq!(t(&[p(12, 1, 2), p(11, 1, 1), c(20, Some(2))]), Some(11));
        assert_eq!(t(&[p(12, 1, 2), c(11, Some(1))]), None, "a part tied with an unsplit row");
        assert_eq!(t(&[c(10, Some(1)), p(21, 2, 1), p(22, 2, 2)]), Some(10));
    }

    #[test]
    fn plan_target_never_plans_a_later_cour_for_a_series() {
        let t = |cands: &[Candidate]| plan_target(cands, None);
        // Fribb lists seasons 2 and 3 only (the S1 row has no imdb_id): no
        // first season among them, so nothing is planned.
        assert_eq!(t(&[c(202, Some(2)), c(203, Some(3))]), None);
        assert_eq!(t(&[c(203, Some(3)), c(202, Some(2))]), None);
        // A split second season with no season 1: still nothing.
        let p = |id: u64, season: u32, part: u32| Candidate { anilist_id: id, season: Some(season), part: Some(part), via: None, mal_id: None };
        assert_eq!(t(&[p(21, 2, 1), p(22, 2, 2)]), None);
        // A lone main row tagged season 2 at title level: nothing.
        assert_eq!(t(&[c(202, Some(2))]), None);
        assert_eq!(t(&[c(201, Some(1))]), Some(201));
        // The S1 row exists but has no AniList id: title_candidates drops it,
        // leaving S2 and S3, so nothing is planned.
        let mut s1 = row(1, Some(1), true);
        s1.anilist_id = None;
        let rows = [s1, row(202, Some(2), true), row(203, Some(3), true)];
        assert_eq!(title_candidates(&rows), vec![c(202, Some(2)), c(203, Some(3))]);
        assert_eq!(t(&title_candidates(&rows)), None);
        // A ref that names a season plans the exact-season candidate.
        assert_eq!(plan_target(&[c(202, Some(2))], Some(2)), Some(202));
        // A split first season whose Part 1 has no AniList id: the lone
        // Part 2 left is a later cour, never the series' start.
        assert_eq!(t(&[p(12, 1, 2), c(20, Some(2))]), None);
        assert_eq!(t(&[p(12, 1, 2)]), None);
        assert_eq!(t(&[p(11, 1, 1)]), Some(11));
        assert_eq!(t(&[p(11, 1, 1), c(20, Some(2))]), Some(11));
        // A ref that names the season still plans its exact candidate.
        assert_eq!(plan_target(&[p(12, 1, 2)], Some(1)), Some(12));
    }

    #[test]
    fn a_lone_entry_tagged_with_another_season_is_not_this_season() {
        // Frieren before Fribb lists season 2 under the IMDb id: one entry,
        // tagged season 1. Season 2 is another cour on Simkl: no answer.
        let only = [row(500, Some(1), true)];
        assert_eq!(season_cour_from_rows(&only, 2, None).0, SeasonCour::Unresolved);
        assert_eq!(season_cour_from_rows(&only, 1, None).0, SeasonCour::OneEntry { anilist: Some(500), mal: None });
        // A lone main row beside Specials still counts as one entry.
        let with_ova = [row(500, Some(1), true), row(501, Some(0), false)];
        assert_eq!(season_cour_from_rows(&with_ova, 1, Some(4)).0, SeasonCour::OneEntry { anilist: Some(500), mal: None });
        assert_eq!(season_cour_from_rows(&[], 1, None).0, SeasonCour::Unknown);
    }

    fn row(anilist: u64, season: Option<u32>, main: bool) -> crate::anime_id_map::AnimeIdRow {
        crate::anime_id_map::AnimeIdRow {
            anilist_id: Some(anilist),
            mal_id: None,
            season_tvdb: season,
            season_tmdb: None,
            is_main: main,
            ..Default::default()
        }
    }

    fn exact(rows: &[crate::anime_id_map::AnimeIdRow], s: u32) -> Option<u64> {
        exact_season_row(rows, s, None).and_then(|r| r.anilist_id)
    }

    #[test]
    fn a_split_season_answers_with_the_cour_of_the_episode() {
        // Slime Season 2 (real Fribb shape): Part 1 and Part 2 are both TVDB
        // season 2; Part 2 starts at episode 13 (`episode_offset.tvdb` 12).
        let p1 = row(108511, Some(2), true);
        let mut p2 = row(116742, Some(2), true);
        p2.offset_tvdb = Some(12);
        let rows = [row(101280, Some(1), true), p1, p2];
        let at = |e: Option<u32>| exact_season_row(&rows, 2, e).and_then(|r| r.anilist_id);
        assert_eq!(at(None), None, "no episode: still ambiguous");
        assert_eq!(at(Some(1)), Some(108511));
        assert_eq!(at(Some(12)), Some(108511));
        assert_eq!(at(Some(13)), Some(116742));
        assert_eq!(at(Some(24)), Some(116742));
        // An unsplit season ignores the episode.
        assert_eq!(exact_season_row(&rows, 1, Some(7)).and_then(|r| r.anilist_id), Some(101280));
    }

    #[test]
    fn part_numbers_only_when_the_first_part_starts_at_episode_one() {
        // Numbered: offsets [0, 12] are Part 1 and Part 2.
        let p1 = row(108511, Some(2), true);
        let mut p2 = row(116742, Some(2), true);
        p2.offset_tvdb = Some(12);
        let rows = [row(101280, Some(1), true), p1, p2];
        assert_eq!(part_of(&rows, &rows[1]), Some(1));
        assert_eq!(part_of(&rows, &rows[2]), Some(2));
        assert_eq!(part_of(&rows, &rows[0]), None, "unsplit season");
        // Fribb lists only later cours (offsets [12, 24], no row for 1-12):
        // the part numbers are unknown, so no part (the tag shows "S2").
        let mut a = row(700, Some(2), true);
        a.offset_tvdb = Some(12);
        let mut b = row(701, Some(2), true);
        b.offset_tvdb = Some(24);
        let later = [row(699, Some(1), true), a, b];
        assert_eq!(part_of(&later, &later[1]), None);
        assert_eq!(part_of(&later, &later[2]), None);
    }

    #[test]
    fn exact_season_is_strict_for_season_one_too() {
        // The S1 cour has no imdb_id in Fribb: only S2 is listed. Season 1 is no match.
        assert_eq!(exact(&[row(600, Some(2), true)], 1), None);
        // Misordered cour rows: the season-1 row, not the first one.
        assert_eq!(exact(&[row(3, Some(2), true), row(1, Some(1), true)], 1), Some(1));
        assert_eq!(exact(&[row(3, Some(2), true), row(1, Some(1), true)], 2), Some(3));
        // One Piece shape: a lone untagged row answers season 1 only.
        assert_eq!(exact(&[row(21, None, true)], 1), Some(21));
        assert_eq!(exact(&[row(21, None, true)], 2), None);
        // A lone row tagged with another season is another cour.
        assert_eq!(exact(&[row(500, Some(1), true)], 2), None);
        // Two main rows tagged with the season (a split cour): ambiguous.
        assert_eq!(exact(&[row(1, Some(1), true), row(2, Some(1), true)], 1), None);
        // Non-main rows never answer; an untagged row among several never does.
        assert_eq!(exact(&[row(9, Some(1), false), row(3, Some(2), true)], 1), None);
        assert_eq!(exact(&[row(9, None, true), row(3, Some(2), true)], 1), None);
        // TMDB tag counts too.
        let mut t = row(44, None, true);
        t.season_tmdb = Some(2);
        assert_eq!(exact(&[row(43, Some(1), true), t], 2), Some(44));
        assert_eq!(exact(&[], 1), None);
        // Frieren (real Fribb rows): S2 is TVDB 2 but TMDB 1, S3 TVDB 3. The
        // TVDB tag decides, so season 1 is not made ambiguous by S2's TMDB 1.
        let tv = |a: u64, tvdb: u32, tmdb: u32| {
            let mut r = row(a, Some(tvdb), true);
            r.season_tmdb = Some(tmdb);
            r
        };
        let frieren = [tv(154587, 1, 1), tv(182255, 2, 1), tv(209939, 3, 1)];
        assert_eq!(exact(&frieren, 1), Some(154587));
        assert_eq!(exact(&frieren, 2), Some(182255));
        assert_eq!(exact(&frieren, 3), Some(209939));
    }

    #[test]
    fn title_candidates_never_offer_a_season_zero_entry() {
        // A season-0 ONA short under the series: dropped, S1 is planned.
        let rows = [row(1, Some(1), true), row(2, Some(0), true)];
        assert_eq!(title_candidates(&rows), vec![c(1, Some(1))]);
        assert_eq!(plan_target(&title_candidates(&rows), None), Some(1));
        // Untagged S1 beside a tagged S2: both offered, no Planning target.
        let rows = [row(1, None, true), row(2, Some(2), true)];
        assert_eq!(title_candidates(&rows), vec![c(1, None), c(2, Some(2))]);
        assert_eq!(plan_target(&title_candidates(&rows), None), None);
        // A lone OVA tagged season 0: nothing. A lone untagged movie row: itself.
        assert!(title_candidates(&[row(7, Some(0), false)]).is_empty());
        assert_eq!(title_candidates(&[row(8, None, false)]), vec![c(8, None)]);
        // Only season-0 main rows: nothing, and no fallback to a lone row.
        assert!(title_candidates(&[row(9, Some(0), true)]).is_empty());
    }

    #[test]
    fn imdb_refs_wait_for_the_id_map() {
        let r = tref("tt9000001", Some("series"), None, None);
        assert_eq!(resolve_local_with(&r, || false), Local::NotReady);
        let r = tref("tt9000001", Some("movie"), Some(1), None);
        assert_eq!(resolve_local_with(&r, || false), Local::NotReady);
        // Refs that need no map answer as before.
        let r = tref("tt9000001", Some("series"), Some(2), Some(999));
        assert_eq!(resolve_local_with(&r, || false), Local::Done(vec![c(999, Some(2))]));
        let r = tref("anilist:21", None, None, None);
        assert_eq!(resolve_local_with(&r, || false), Local::Done(vec![c(21, None)]));
        let r = tref("kitsu:1", None, None, None);
        assert_eq!(resolve_local_with(&r, || false), Local::Yuna("kitsu".into(), 1));
        let r = tref("garbage", None, None, None);
        assert_eq!(resolve_local_with(&r, || false), Local::Done(Vec::new()));
    }

    #[test]
    fn resolve_answers_not_ready_per_ref() {
        // A ref waiting on the map is flagged on its own row; a ref of the same
        // batch that needs no map keeps its candidates.
        assert_eq!(
            resolve_row("a", Err(NotReady::MapLoading)),
            json!({ "key": "a", "notReady": true })
        );
        // A failed yuna.moe lookup is not a miss either: never `candidates: []`.
        assert_eq!(
            resolve_row("k", Err(NotReady::LookupFailed)),
            json!({ "key": "k", "notReady": true })
        );
        assert_eq!(
            resolve_row("b", Ok(vec![c(21, None)])),
            json!({ "key": "b", "candidates": [{ "anilistId": 21, "season": null }] })
        );
        assert_eq!(resolve_row("c", Ok(Vec::new())), json!({ "key": "c", "candidates": [] }));
    }

    #[tokio::test]
    async fn yuna_backoff_answers_without_a_request_and_keeps_order() {
        // While backing off, an uncached yuna ref is not-ready at once (no
        // request leaves), a cached one and a local `anilist:` ref still answer,
        // each in its own slot.
        *yuna_backoff_until().lock().unwrap() = Some(Instant::now() + std::time::Duration::from_secs(60));
        yuna_cache().lock().unwrap().insert("mal:987654321".into(), (Some(4242), Instant::now()));
        let refs = [
            tref("kitsu:987654321", Some("series"), None, None),
            tref("anilist:77", Some("series"), None, None),
            tref("mal:987654321", Some("series"), None, None),
        ];
        let started = Instant::now();
        let out = resolve_refs(&refs).await;
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        assert_eq!(out[0], Err(NotReady::LookupFailed));
        assert_eq!(out[1], Ok(vec![c(77, None)]));
        assert_eq!(out[2], Ok(vec![c(4242, None)]));
        *yuna_backoff_until().lock().unwrap() = None;
    }

    #[test]
    fn yuna_cache_ages_out_misses_and_evicts_partially() {
        use std::time::Duration;
        let t0 = Instant::now();
        let mut m: YunaCache = HashMap::new();
        yuna_map_insert(&mut m, "kitsu:1".into(), None, t0);
        yuna_map_insert(&mut m, "kitsu:2".into(), Some(22), t0);
        // A miss is trusted only briefly, a hit for a day.
        assert_eq!(yuna_map_get(&m, "kitsu:1", t0 + Duration::from_secs(60)), Some(None));
        let later = t0 + YUNA_MISS_TTL + Duration::from_secs(1);
        assert_eq!(yuna_map_get(&m, "kitsu:1", later), None, "a stale miss must be fetched again");
        assert_eq!(yuna_map_get(&m, "kitsu:2", later), Some(Some(22)));
        assert_eq!(yuna_map_get(&m, "kitsu:2", t0 + YUNA_HIT_TTL + Duration::from_secs(1)), None);

        // Fill to the cap with fresh hits, oldest first.
        let mut m: YunaCache = HashMap::new();
        for i in 0..YUNA_CACHE_CAP as u64 {
            yuna_map_insert(&mut m, format!("mal:{i}"), Some(i), t0 + Duration::from_millis(i));
        }
        assert_eq!(m.len(), YUNA_CACHE_CAP);
        // Past the cap: the oldest quarter goes, never the whole map.
        let now = t0 + Duration::from_secs(10);
        yuna_map_insert(&mut m, "mal:new".into(), Some(1), now);
        assert_eq!(m.len(), YUNA_CACHE_CAP - YUNA_CACHE_CAP / 4 + 1);
        assert_eq!(yuna_map_get(&m, "mal:0", now), None);
        assert_eq!(yuna_map_get(&m, &format!("mal:{}", YUNA_CACHE_CAP - 1), now), Some(Some(YUNA_CACHE_CAP as u64 - 1)));

        // At the cap with expired misses present: only those go.
        let mut m: YunaCache = HashMap::new();
        for i in 0..YUNA_CACHE_CAP as u64 {
            let answer = if i < 10 { None } else { Some(i) };
            yuna_map_insert(&mut m, format!("anidb:{i}"), answer, t0);
        }
        let now = t0 + YUNA_MISS_TTL + Duration::from_secs(1);
        yuna_map_insert(&mut m, "anidb:new".into(), None, now);
        assert_eq!(m.len(), YUNA_CACHE_CAP - 10 + 1);
        assert_eq!(yuna_map_get(&m, "anidb:100", now), Some(Some(100)));
        assert_eq!(yuna_map_get(&m, "anidb:new", now), Some(None));
    }

    #[test]
    fn first_existing_prefers_the_listed_order() {
        let mut m: HashMap<u64, Option<EntryRef>> = HashMap::new();
        m.insert(1, None);
        m.insert(2, Some(EntryRef { id: 20, status: "PLANNING".into(), ..Default::default() }));
        m.insert(3, Some(EntryRef { id: 30, status: "CURRENT".into(), ..Default::default() }));
        assert_eq!(first_existing(&m, &[1, 3, 2]).map(|(a, e)| (a, e.id)), Some((3, 30)));
        assert_eq!(first_existing(&m, &[1]).map(|(a, _)| a), None);
        assert_eq!(first_existing(&m, &[4, 1]).map(|(a, _)| a), None);
    }

    #[test]
    fn a_planning_entry_the_user_touched_is_their_own() {
        let parse = |entry: Value| -> EntryRef { serde_json::from_value(entry).unwrap() };
        // Exactly what Aura's PLANNING create leaves (nulls included).
        let bare = parse(json!({
            "id": 9, "status": "PLANNING", "score": 0, "progress": 0, "repeat": 0, "notes": null,
            "hiddenFromStatusLists": false,
            "customLists": [{ "name": "Later", "enabled": false }],
            "advancedScores": { "Story": 0, "Art": 0 },
            "startedAt": { "year": null }, "completedAt": { "year": null }
        }));
        assert!(!bare.has_user_data());
        // The id / status-only shape (ENTRY_QUERY) reads as untouched too.
        assert!(!parse(json!({ "id": 9, "status": "PLANNING" })).has_user_data());
        for touched in [
            json!({ "score": 80 }),
            json!({ "score": 0.6 }),
            json!({ "progress": 3 }),
            json!({ "repeat": 1 }),
            json!({ "notes": "watch with friends" }),
            json!({ "hiddenFromStatusLists": true }),
            json!({ "customLists": [{ "name": "Later", "enabled": true }] }),
            json!({ "advancedScores": { "Story": 7.5 } }),
            json!({ "startedAt": { "year": 2026 } }),
            json!({ "completedAt": { "year": 2026 } }),
        ] {
            let mut v = json!({ "id": 9, "status": "PLANNING" });
            v.as_object_mut().unwrap().extend(touched.as_object().unwrap().clone());
            assert!(parse(v.clone()).has_user_data(), "{v}");
        }
        // Whitespace-only notes are not user data.
        assert!(!parse(json!({ "id": 9, "status": "PLANNING", "notes": "  \n" })).has_user_data());
    }

    #[test]
    fn actions_deserialize_from_the_frontend_shape() {
        let a: AnilistAction = serde_json::from_value(json!({
            "kind": "setScore", "anilistId": 21, "scoreRaw": 85, "statusIfNew": "COMPLETED"
        }))
        .unwrap();
        assert!(matches!(a, AnilistAction::SetScore { anilist_id: 21, score_raw: 85, .. }));
        let a: AnilistAction = serde_json::from_value(json!({ "kind": "snapshot" })).unwrap();
        assert!(matches!(a, AnilistAction::Snapshot));
        let a: AnilistAction = serde_json::from_value(json!({
            "kind": "planSync",
            "add": [
                { "key": "tt1", "id": "tt1", "mediaType": "series", "season": null },
                { "key": "tt3", "id": "tt3", "season": null, "ask": true }
            ],
            "remove": [{ "key": "tt2", "anilistId": 5, "entryId": 9 }]
        }))
        .unwrap();
        match a {
            AnilistAction::PlanSync { add, remove } => {
                assert_eq!(add[0].media_type.as_deref(), Some("series"));
                assert_eq!(add[0].season, None);
                assert_eq!((add[0].ask, add[1].ask), (false, true));
                assert_eq!((remove[0].anilist_id, remove[0].entry_id), (Some(5), Some(9)));
            }
            _ => panic!("planSync"),
        }
        let a: AnilistAction = serde_json::from_value(json!({ "kind": "importLists" })).unwrap();
        assert!(matches!(a, AnilistAction::ImportLists));
        let a: AnilistAction =
            serde_json::from_value(json!({ "kind": "addEntry", "anilistId": 21, "status": "PAUSED" })).unwrap();
        assert!(matches!(a, AnilistAction::AddEntry { anilist_id: 21, ref status } if status == "PAUSED"));
    }

    #[test]
    fn an_explicit_add_sends_its_status_and_private_only_when_asked() {
        for s in ["PLANNING", "CURRENT", "COMPLETED", "PAUSED", "DROPPED", "REPEATING"] {
            assert_eq!(add_status(s), Some(s));
        }
        assert_eq!(add_status("planning"), None);
        assert_eq!(add_status(""), None);
        let (doc, vars) = al::build_save(21, &add_entry_args("PAUSED", None));
        assert_eq!(vars.get("status"), Some(&json!("PAUSED")));
        assert_eq!(vars.get("mediaId"), Some(&json!(21)));
        // Nothing else is declared, so nothing else is touched or cleared.
        assert_eq!(vars.len(), 2, "{vars:?}");
        assert!(!doc.contains("$private") && !doc.contains("$scoreRaw") && !doc.contains("$progress"), "{doc}");
        let (doc, vars) = al::build_save(21, &add_entry_args("PLANNING", Some(true)));
        assert_eq!(vars.get("private"), Some(&json!(true)));
        assert!(doc.contains("$private: Boolean"), "{doc}");
    }

    // -- The strict title match (`title_fallback`) and SearchMedia --

    /// A title-match bench: its own cache, backoff flag and split ids, so no
    /// test shares state with another, and a fake search (never AniList).
    struct Bench {
        cache: Mutex<tm::TitleMatchCache>,
        backoff: std::sync::atomic::AtomicBool,
        split_ids: Vec<&'static str>,
    }

    fn bench() -> Bench {
        Bench { cache: Mutex::new(tm::TitleMatchCache::default()), backoff: Default::default(), split_ids: Vec::new() }
    }

    /// Runs `title_fallback` over `answers` with a fake search answering
    /// `reply` every time; returns how many searches it made and their texts.
    async fn run_fallback(
        b: &Bench,
        refs: &[TitleRef],
        answers: &mut [Result<Vec<Candidate>, NotReady>],
        mode: FallbackMode,
        reply: Result<Vec<tm::SearchMedia>, SearchFail>,
    ) -> Vec<String> {
        use std::sync::atomic::Ordering;
        let backing_off = || b.backoff.load(Ordering::SeqCst);
        let start_backoff = || b.backoff.store(true, Ordering::SeqCst);
        let is_split = |r: &TitleRef| b.split_ids.contains(&r.id.as_str());
        let env = TitleEnv { cache: &b.cache, backing_off: &backing_off, start_backoff: &start_backoff, is_split: &is_split };
        let asked: Mutex<Vec<String>> = Mutex::new(Vec::new());
        title_fallback(refs, answers, mode, &env, |q| {
            asked.lock().unwrap().push(q);
            let reply = reply.clone();
            async move { reply }
        })
        .await;
        asked.into_inner().unwrap()
    }

    fn hinted(id: &str, season: Option<u32>, title: &str, year: u32, episodes: u32) -> TitleRef {
        TitleRef {
            title: Some(title.to_string()),
            year: Some(year),
            episodes: Some(episodes),
            ..tref(id, Some("series"), season, None)
        }
    }

    fn found(id: u64, mal: Option<u64>, format: &str, status: &str, episodes: Option<u32>, year: u32, english: &str) -> tm::SearchMedia {
        tm::SearchMedia {
            id,
            id_mal: mal,
            format: Some(format.to_string()),
            status: Some(status.to_string()),
            episodes,
            start_date: Some(tm::FuzzyYear { year: Some(year) }),
            title: Some(tm::MediaTitles { english: Some(english.to_string()), ..Default::default() }),
            ..Default::default()
        }
    }

    fn misses(n: usize) -> Vec<Result<Vec<Candidate>, NotReady>> {
        (0..n).map(|_| Ok(Vec::new())).collect()
    }

    #[tokio::test]
    async fn title_fallback_only_after_a_real_miss() {
        let b = bench();
        let refs = [
            hinted("tt9100001", Some(1), "Alpha Title", 2026, 8),
            hinted("tt9100002", Some(1), "Beta Title", 2026, 8),
            hinted("tt9100003", Some(1), "Gamma Title", 2026, 8),
            hinted("tt9100004", Some(1), "Delta Title", 2026, 8),
        ];
        let mut answers = vec![
            Ok(vec![c(5, Some(1))]),
            Err(NotReady::MapLoading),
            Err(NotReady::LookupFailed),
            Ok(Vec::new()),
        ];
        let asked = run_fallback(&b, &refs, &mut answers, FallbackMode::Resolve, Ok(Vec::new())).await;
        // Only the real miss asked, with its own readable title.
        assert_eq!(asked, vec!["Delta Title".to_string()]);
        assert_eq!(answers[0], Ok(vec![c(5, Some(1))]));
        assert_eq!(answers[1], Err(NotReady::MapLoading));
        assert_eq!(answers[2], Err(NotReady::LookupFailed));
        assert_eq!(answers[3], Ok(Vec::new()));
    }

    #[tokio::test]
    async fn title_fallback_needs_hints_and_season_one() {
        let mut b = bench();
        b.split_ids = vec!["tt9100015"];
        let refs = [
            TitleRef { title: None, ..hinted("tt9100011", Some(1), "No Title", 2026, 8) },
            TitleRef { year: None, ..hinted("tt9100012", Some(1), "No Year", 2026, 8) },
            hinted("tt9100013", Some(2), "Season Two", 2026, 8),
            hinted("tt9100014", Some(0), "Specials", 2026, 8),
            hinted("tt9100015", Some(1), "Split Season", 2026, 8),
            hinted("tt9100016", None, "Split At Title Level", 2026, 8),
            TitleRef { episodes: None, ..hinted("tt9100017", Some(1), "No Count", 2026, 8) },
            TitleRef { anilist_id: Some(42), ..hinted("tt9100018", Some(1), "Exact Id", 2026, 8) },
            TitleRef { title: Some("  ".to_string()), ..hinted("tt9100019", Some(1), "x", 2026, 8) },
        ];
        // tt9100016 is split at season 1 too (title level reads season 1).
        b.split_ids.push("tt9100016");
        let mut answers = misses(refs.len());
        let asked = run_fallback(&b, &refs, &mut answers, FallbackMode::Resolve, Ok(Vec::new())).await;
        assert!(asked.is_empty(), "{asked:?}");
        assert!(answers.iter().all(|a| a == &Ok(Vec::new())), "{answers:?}");
    }

    #[tokio::test]
    async fn lookup_cap_answers_not_ready() {
        let b = bench();
        let refs: Vec<TitleRef> = (0..8).map(|i| hinted(&format!("tt92000{i:02}"), None, &format!("Title {i}"), 2026, 8)).collect();
        let mut answers = misses(refs.len());
        let asked = run_fallback(&b, &refs, &mut answers, FallbackMode::Resolve, Ok(Vec::new())).await;
        assert_eq!(asked.len(), tm::MAX_LOOKUPS_PER_CALL);
        assert_eq!(tm::MAX_LOOKUPS_PER_CALL, 6);
        for a in &answers[..6] {
            assert_eq!(a, &Ok(Vec::new()), "a lookup that found nothing is a miss");
        }
        for a in &answers[6..] {
            assert_eq!(a, &Err(NotReady::TitleDeferred), "an overflow is never a miss");
        }
        let row = resolve_row(&refs[7].key, answers.pop().unwrap());
        assert_eq!(row, json!({ "key": "tt9200007", "notReady": true }));
        // The six no-matches were cached: the next call asks only the two left.
        let mut again = misses(refs.len());
        let asked = run_fallback(&b, &refs, &mut again, FallbackMode::Resolve, Ok(Vec::new())).await;
        assert_eq!(asked, vec!["Title 6".to_string(), "Title 7".to_string()]);
        assert!(again.iter().all(|a| a == &Ok(Vec::new())));
    }

    #[tokio::test]
    async fn same_hints_share_one_lookup() {
        let b = bench();
        let refs = [hinted("tt9300001", Some(1), "Twin", 2026, 8), hinted("tt9300001", None, "Twin", 2026, 8)];
        let mut answers = misses(2);
        let reply = Ok(vec![found(555, None, "TV", "FINISHED", Some(8), 2026, "Twin")]);
        let asked = run_fallback(&b, &refs, &mut answers, FallbackMode::Resolve, reply).await;
        assert_eq!(asked.len(), 1);
        assert_eq!(answers[0].as_ref().unwrap()[0].anilist_id, 555);
        assert_eq!(answers[1].as_ref().unwrap()[0].anilist_id, 555);
    }

    #[tokio::test]
    async fn failed_lookup_is_not_ready_and_backs_off() {
        use std::sync::atomic::Ordering;
        let b = bench();
        let refs = [hinted("tt9400001", Some(1), "Down One", 2026, 8), hinted("tt9400002", Some(1), "Down Two", 2026, 8)];
        let mut answers = misses(2);
        let asked = run_fallback(&b, &refs, &mut answers, FallbackMode::Resolve, Err(SearchFail::Failed)).await;
        // The first failure stops the call: one request, both not ready.
        assert_eq!(asked.len(), 1);
        assert_eq!(answers, vec![Err(NotReady::TitleDeferred), Err(NotReady::TitleDeferred)]);
        assert!(b.backoff.load(Ordering::SeqCst), "a failed lookup starts the backoff");
        assert_eq!(resolve_row("k", Err(NotReady::TitleDeferred)), json!({ "key": "k", "notReady": true }));
        // A failure is never cached: nothing was stored.
        let h = title_hints(&refs[0]).unwrap();
        assert_eq!(b.cache.lock().unwrap().get(&h, Instant::now()), None);

        // Within the backoff: no request at all, still not ready, while a
        // cached answer keeps answering.
        let cached = hinted("tt9400003", Some(1), "Cached Title", 2026, 8);
        b.cache.lock().unwrap().insert(
            title_hints(&cached).unwrap(),
            "tt9400003:1".to_string(),
            Some(tm::TitleHit { anilist_id: 777, mal_id: None }),
            Instant::now(),
        );
        let refs = [hinted("tt9400001", Some(1), "Down One", 2026, 8), cached];
        let mut answers = misses(2);
        let asked = run_fallback(&b, &refs, &mut answers, FallbackMode::Resolve, Ok(Vec::new())).await;
        assert!(asked.is_empty());
        assert_eq!(answers[0], Err(NotReady::TitleDeferred));
        assert_eq!(answers[1].as_ref().unwrap()[0].anilist_id, 777);
        // The production backoff is 60 s.
        assert_eq!(tm::BACKOFF, std::time::Duration::from_secs(60));
    }

    #[tokio::test]
    async fn busy_pacer_defers_without_backoff() {
        use std::sync::atomic::Ordering;
        let b = bench();
        let refs = [hinted("tt9450001", Some(1), "Queued One", 2026, 8), hinted("tt9450002", Some(1), "Queued Two", 2026, 8)];
        let mut answers = misses(2);
        let asked = run_fallback(&b, &refs, &mut answers, FallbackMode::Resolve, Err(SearchFail::Busy)).await;
        // Nothing was sent: the call stops starting lookups and defers both.
        assert_eq!(asked.len(), 1);
        assert_eq!(answers, vec![Err(NotReady::TitleDeferred), Err(NotReady::TitleDeferred)]);
        // AniList refused nothing: no backoff, nothing cached.
        assert!(!b.backoff.load(Ordering::SeqCst), "a busy pacer starts no backoff");
        assert_eq!(b.cache.lock().unwrap().get(&title_hints(&refs[0]).unwrap(), Instant::now()), None);
        // The next call asks again at once.
        let witch = found(137662, None, "TV", "FINISHED", Some(8), 2026, "Queued One");
        let mut answers = misses(2);
        let asked = run_fallback(&b, &refs[..1], &mut answers[..1], FallbackMode::Resolve, Ok(vec![witch])).await;
        assert_eq!(asked, vec!["Queued One".to_string()]);
        assert_eq!(answers[0].as_ref().unwrap()[0].anilist_id, 137662);
    }

    #[tokio::test]
    async fn plan_sync_overflow_is_deferred_not_failed() {
        let b = bench();
        let refs: Vec<TitleRef> = (0..8).map(|i| hinted(&format!("tt95000{i:02}"), None, &format!("Plan {i}"), 2026, 8)).collect();
        let mut answers = misses(refs.len());
        run_fallback(&b, &refs, &mut answers, FallbackMode::PlanSync, Ok(Vec::new())).await;
        let rows: Vec<Option<Value>> = refs
            .iter()
            .zip(answers)
            .map(|(r, a)| unresolved_plan_row(&r.key, &add_plan(r, a)).map(|row| serde_json::to_value(row).unwrap()))
            .collect();
        // The six asked are plain misses (planned as such, no row here); the
        // two over the cap are deferred, never failed or unmatched.
        assert!(rows[..6].iter().all(Option::is_none), "{rows:?}");
        assert_eq!(rows[6], Some(json!({ "key": "tt9500006", "outcome": "deferred" })));
        assert_eq!(rows[7], Some(json!({ "key": "tt9500007", "outcome": "deferred" })));

        // A failed lookup is deferred too.
        let b = bench();
        let refs = [hinted("tt9500100", Some(1), "Plan Down", 2026, 8)];
        let mut answers = misses(1);
        run_fallback(&b, &refs, &mut answers, FallbackMode::PlanSync, Err(SearchFail::Failed)).await;
        let plan = add_plan(&refs[0], answers.pop().unwrap());
        assert_eq!(unresolved_plan_row("p", &plan).map(|r| r.outcome), Some("deferred"));
        // A map still loading stays `failed` (listSync's per-id backoff).
        let plan = add_plan(&refs[0], Err(NotReady::MapLoading));
        assert_eq!(unresolved_plan_row("p", &plan).map(|r| r.outcome), Some("failed"));
        // A title match plans its id like any candidate.
        let hit = title_candidate(&refs[0], tm::TitleHit { anilist_id: 137662, mal_id: None });
        match add_plan(&refs[0], Ok(vec![hit])) {
            AddPlan::Ids { all, target } => assert_eq!((all, target), (vec![137662], Some(137662))),
            _ => panic!("a title match is planned"),
        }
    }

    #[test]
    fn an_ask_names_the_entry_and_never_creates_one() {
        let entry = |id: u64, status: &str| Some(EntryRef { id, status: status.into(), ..Default::default() });
        // On the list: 5 (Planning) and 6 (Watching). Known and not listed: 7.
        let map: HashMap<u64, Option<EntryRef>> =
            [(5, entry(50, "PLANNING")), (6, entry(60, "CURRENT")), (7, None)].into_iter().collect();
        let add = tref("tt1", Some("series"), None, None);
        let ask = TitleRef { ask: true, ..add.clone() };
        let row = |r: &TitleRef, all: &[u64], target: Option<u64>| {
            read_answer(r, all, target, &map).map(|row| serde_json::to_value(row).unwrap())
        };
        // Listed: the same answer as an add's, whichever candidate holds it.
        let listed = json!({ "key": "tt1", "outcome": "exists", "anilistId": 5, "entryId": 50, "status": "PLANNING" });
        assert_eq!(row(&ask, &[5], Some(5)), Some(listed.clone()));
        assert_eq!(row(&add, &[5], Some(5)), Some(listed));
        assert_eq!(row(&ask, &[7, 6], Some(7)).unwrap()["anilistId"], json!(6));
        // Not listed: an add goes on to create its target, an ask names it.
        assert_eq!(row(&add, &[7], Some(7)), None);
        assert_eq!(row(&ask, &[7], Some(7)), Some(json!({ "key": "tt1", "outcome": "absent", "anilistId": 7 })));
        // Whatever it resolved to (ambiguous, an id AniList does not know), an
        // ask has its answer here and never reaches the write.
        for (all, target) in [(&[7u64, 8][..], None), (&[8][..], Some(8)), (&[8, 7][..], Some(8))] {
            assert_eq!(row(&ask, all, target).unwrap()["outcome"], json!("absent"));
        }
        // It picks the target an add would (the first season, never a later one).
        let seasons = || Ok(vec![c(6, Some(2)), c(7, Some(1))]);
        for r in [&add, &ask] {
            assert!(matches!(add_plan(r, seasons()), AddPlan::Ids { target: Some(7), .. }));
        }
        // Unresolved, it reads like an add: never an answer about the list.
        assert_eq!(unresolved_plan_row("tt1", &add_plan(&ask, Err(NotReady::TitleDeferred))).unwrap().outcome, "deferred");
    }

    #[tokio::test]
    async fn hintless_title_ref_reads_cache_only() {
        let b = bench();
        let witch = found(137662, Some(62927), "ONA", "FINISHED", Some(8), 2026, "Release that Witch");
        let refs = [hinted("tt40370555", Some(1), "Release that Witch", 2026, 8)];
        let mut answers = misses(1);
        let asked = run_fallback(&b, &refs, &mut answers, FallbackMode::Resolve, Ok(vec![witch])).await;
        assert_eq!(asked.len(), 1);
        assert_eq!(
            resolve_row("w", answers.pop().unwrap()),
            json!({ "key": "w", "candidates": [{ "anilistId": 137662, "season": 1, "via": "title", "malId": 62927 }] })
        );
        // The hover card's title-level ref carries no hints: the cache's root
        // index answers it, and a search that would fail is never made.
        let hover = [tref("tt40370555", Some("series"), None, None)];
        let mut answers = misses(1);
        let asked = run_fallback(&b, &hover, &mut answers, FallbackMode::Resolve, Err(SearchFail::Failed)).await;
        assert!(asked.is_empty());
        assert_eq!(
            resolve_row("tt40370555", answers.pop().unwrap()),
            json!({ "key": "tt40370555", "candidates": [{ "anilistId": 137662, "season": null, "via": "title", "malId": 62927 }] })
        );
        // A hintless ref for a root never judged stays a miss, with no request.
        let other = [tref("tt40370556", Some("series"), None, None)];
        let mut answers = misses(1);
        let asked = run_fallback(&b, &other, &mut answers, FallbackMode::Resolve, Err(SearchFail::Failed)).await;
        assert!(asked.is_empty());
        assert_eq!(answers[0], Ok(Vec::new()));
    }

    #[tokio::test]
    async fn a_second_id_with_the_same_hints_answers_the_hover_card_too() {
        let hover_id = |answers: &[Result<Vec<Candidate>, NotReady>], i: usize| {
            answers[i].as_ref().unwrap().first().map(|c| c.anilist_id)
        };
        let witch = || Ok(vec![found(137662, None, "ONA", "FINISHED", Some(8), 2026, "Release that Witch")]);
        let by_imdb = hinted("tt9700001", Some(1), "Release that Witch", 2026, 8);
        let by_kitsu = hinted("kitsu:970001", Some(1), "Release that Witch", 2026, 8);
        let hover = [tref("tt9700001", Some("series"), None, None), tref("kitsu:970001", Some("series"), None, None)];

        // In a later call the cached answer is read under the second id.
        let b = bench();
        run_fallback(&b, &[by_imdb.clone()], &mut misses(1), FallbackMode::Resolve, witch()).await;
        let mut answers = misses(1);
        let asked = run_fallback(&b, &[by_kitsu.clone()], &mut answers, FallbackMode::Resolve, Err(SearchFail::Failed)).await;
        assert!(asked.is_empty());
        assert_eq!(hover_id(&answers, 0), Some(137662));
        let mut answers = misses(2);
        run_fallback(&b, &hover, &mut answers, FallbackMode::Resolve, Err(SearchFail::Failed)).await;
        assert_eq!((hover_id(&answers, 0), hover_id(&answers, 1)), (Some(137662), Some(137662)));

        // In one call the second id reuses the first one's lookup.
        let b = bench();
        let asked = run_fallback(&b, &[by_imdb, by_kitsu], &mut misses(2), FallbackMode::Resolve, witch()).await;
        assert_eq!(asked.len(), 1);
        let mut answers = misses(2);
        run_fallback(&b, &hover, &mut answers, FallbackMode::Resolve, Err(SearchFail::Failed)).await;
        assert_eq!((hover_id(&answers, 0), hover_id(&answers, 1)), (Some(137662), Some(137662)));
    }

    #[test]
    fn via_and_mal_serialize_only_for_title_hits() {
        assert_eq!(serde_json::to_value(c(21, None)).unwrap(), json!({ "anilistId": 21, "season": null }));
        let r = tref("tt9600001", Some("movie"), Some(1), None);
        let hit = title_candidate(&r, tm::TitleHit { anilist_id: 9, mal_id: Some(3) });
        // A movie's title match is title level, whatever season the ref named.
        assert_eq!(
            serde_json::to_value(hit).unwrap(),
            json!({ "anilistId": 9, "season": null, "via": "title", "malId": 3 })
        );
        let hit = title_candidate(&r, tm::TitleHit { anilist_id: 9, mal_id: None });
        assert_eq!(serde_json::to_value(hit).unwrap(), json!({ "anilistId": 9, "season": null, "via": "title" }));
    }

    #[test]
    fn title_refs_read_their_hints() {
        let r: TitleRef = serde_json::from_value(json!({
            "key": "k", "id": "tt40370555", "mediaType": "series", "season": 1,
            "title": "Release that Witch", "year": 2026, "episodes": 8,
        }))
        .unwrap();
        assert_eq!((r.title.as_deref(), r.year, r.episodes), (Some("Release that Witch"), Some(2026), Some(8)));
        // Hints are optional: an older frontend's ref reads as before.
        let r: TitleRef = serde_json::from_value(json!({ "key": "k", "id": "tt1" })).unwrap();
        assert_eq!((r.title, r.year, r.episodes), (None, None, None));
    }

    #[test]
    fn search_media_action_reads_query_and_kind() {
        let a: AnilistAction =
            serde_json::from_value(json!({ "kind": "searchMedia", "query": "witch", "mediaKind": "series" })).unwrap();
        assert!(matches!(a, AnilistAction::SearchMedia { ref query, kind: Some(ref k) } if query == "witch" && k == "series"));
        let a: AnilistAction = serde_json::from_value(json!({ "kind": "searchMedia", "query": "witch" })).unwrap();
        assert!(matches!(a, AnilistAction::SearchMedia { kind: None, .. }));
        // The query is trimmed; empty or over 200 chars is refused.
        assert_eq!(search_query("  Release that Witch "), Some("Release that Witch".to_string()));
        assert_eq!(search_query("   "), None);
        assert_eq!(search_query(&"a".repeat(200)), Some("a".repeat(200)));
        assert_eq!(search_query(&"a".repeat(201)), None);
    }

    #[test]
    fn search_rows_shape_cap_and_order() {
        let mut romaji_only = found(2, None, "MOVIE", "FINISHED", Some(1), 2020, "x");
        romaji_only.title = Some(tm::MediaTitles {
            romaji: Some("Romaji Name".into()),
            native: Some("Native".into()),
            english: Some("   ".into()),
        });
        romaji_only.cover_image = Some(tm::Cover { medium: Some("http://img.example/c.jpg".into()) });
        let mut witch = found(137662, Some(62927), "ONA", "FINISHED", Some(8), 2026, "Release that Witch");
        witch.cover_image = Some(tm::Cover { medium: Some("https://img.example/c.jpg".into()) });
        let long = found(3, Some(0), "TV", "RELEASING", None, 2026, &"L".repeat(300));
        let rows = search_rows(vec![romaji_only.clone(), witch.clone(), long, witch.clone()], Some("series"));
        // Series formats first (stable), each id once.
        let ids: Vec<u64> = rows.iter().map(|r| r["anilistId"].as_u64().unwrap()).collect();
        assert_eq!(ids, vec![137662, 3, 2]);
        assert_eq!(
            rows[0],
            json!({
                "anilistId": 137662, "malId": 62927, "title": "Release that Witch", "native": null,
                "format": "ONA", "year": 2026, "episodes": 8, "cover": "https://img.example/c.jpg",
            })
        );
        // Capped text, a zero MAL id dropped, an unknown count kept null.
        assert_eq!(rows[1]["title"].as_str().unwrap().chars().count(), SEARCH_TEXT_MAX);
        assert_eq!(rows[1]["malId"], Value::Null);
        assert_eq!(rows[1]["episodes"], Value::Null);
        // English blank: romaji. A plain-http cover is dropped.
        assert_eq!(rows[2]["title"], json!("Romaji Name"));
        assert_eq!(rows[2]["native"], json!("Native"));
        assert_eq!(rows[2]["cover"], Value::Null);
        // A movie search puts the movie first; no kind keeps AniList's order.
        let ids: Vec<u64> = search_rows(vec![witch.clone(), romaji_only.clone()], Some("movie"))
            .iter()
            .map(|r| r["anilistId"].as_u64().unwrap())
            .collect();
        assert_eq!(ids, vec![2, 137662]);
        let ids: Vec<u64> =
            search_rows(vec![romaji_only, witch], None).iter().map(|r| r["anilistId"].as_u64().unwrap()).collect();
        assert_eq!(ids, vec![2, 137662]);
        // At most ten rows.
        let many: Vec<tm::SearchMedia> =
            (1..=15).map(|i| found(i, None, "TV", "FINISHED", Some(12), 2020, &format!("T{i}"))).collect();
        assert_eq!(search_rows(many, None).len(), SEARCH_RESULTS_MAX);
    }

    #[test]
    fn a_search_answer_with_errors_is_a_failure_not_no_titles() {
        let parse = |v: Value| parse_search(serde_json::from_value(v).unwrap());
        let ok = parse(json!({ "data": { "Page": { "media": [
            null,
            { "id": 137662, "idMal": 62927, "format": "ONA", "status": "FINISHED", "episodes": 8,
              "seasonYear": 2026, "startDate": { "year": 2026 }, "countryOfOrigin": "CN",
              "title": { "romaji": "Fangkai Nage Nuwu", "english": "Release that Witch", "native": null },
              "synonyms": null, "coverImage": { "medium": null } }
        ] } } }))
        .unwrap();
        assert_eq!(ok.len(), 1);
        assert_eq!(ok[0].id, 137662);
        assert_eq!(parse(json!({ "data": { "Page": { "media": [] } } })).unwrap().len(), 0);
        assert_eq!(parse(json!({ "data": { "Page": { "media": null } } })).unwrap().len(), 0);
        assert_eq!(parse(json!({ "data": null, "errors": [{ "message": "x" }] })).unwrap_err(), SearchFail::Failed);
        assert_eq!(
            parse(json!({ "data": { "Page": { "media": [] } }, "errors": [{ "message": "x" }] })).unwrap_err(),
            SearchFail::Failed
        );
        assert_eq!(parse(json!({ "data": { "Page": null } })).unwrap_err(), SearchFail::Failed);
        assert_eq!(parse(json!({})).unwrap_err(), SearchFail::Failed);
    }
}
