// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Multi-source ratings aggregator.
//
// Folds MDBList (IMDb / RT & Metacritic audience / TMDB /
// Letterboxd) and the anime pair Tenrai (MyAnimeList score, weighted
// score, popularity rank) + AniList (averageScore) into a single
// normalized list the DetailView renders. The MDBList key is baked at
// build time, so the IMDb / RT / Metacritic tier always lights up;
// Tenrai + AniList add the anime scores, and addon-supplied ratings
// still render alongside.
//
// Why no Rotten Tomatoes audience score? RT's "audience" score sits
// behind Fandango's paid Audience Insights API and isn't exposed by any
// free public endpoint. Same story for Metacritic's user score (the
// public site embeds it but neither RT nor Metacritic publish a stable
// JSON endpoint outside of their own front-end). When a free provider
// for either becomes available we slot it in here — every additional
// source is a single async fn that pushes Rating rows.
//
// Sources supported here:
//   • MDBList (mdblist.com/api)      — IMDb + Rotten Tomatoes & Metacritic
//                                       AUDIENCE + TMDB + Letterboxd,
//                                       one call by IMDb id. Key baked at
//                                       build time (build.rs, git-ignored
//                                       file → cargo:rustc-env). Replaced
//                                       OMDb (critic-only, redundant now).
//   • Tenrai (api.tenrai.org v1)     - MyAnimeList score (anime only),
//                                       no key needed, 4 req/sec ceiling.
//                                       Replaced Jikan, which shut down.
//   • AniList (graphql.anilist.co)   — averageScore by idMal (anime
//                                       only), no key needed.
//
// Output shape: `AggregateRating { source, value, weight, kind, badge_color }`
// — the frontend doesn't need to know how each value was sourced; it
// just renders whatever lands in the array.
// ---------------------------------------------------------------------------

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::single_flight::SingleFlight;

const TIMEOUT: Duration = Duration::from_secs(10);

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn client() -> &'static reqwest::Client {
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .https_only(true)
            .timeout(TIMEOUT)
            .tcp_nodelay(true)
            .tcp_keepalive(Duration::from_secs(60))
            .pool_max_idle_per_host(1)
            .pool_idle_timeout(Duration::from_secs(30))
            .user_agent(concat!("Aura/", env!("CARGO_PKG_VERSION"), " ratings-aggregator"))
            .build()
            .expect("Ratings HTTP client init failed")
    })
}

#[derive(Clone, Debug, Serialize)]
pub struct AggregateRating {
    /// Display label, e.g. "IMDb", "Rotten Tomatoes", "Metacritic", "MAL".
    pub source: String,
    /// Pre-formatted display value, e.g. "8.1/10", "94%", "85/100".
    pub value: String,
    /// "critic" | "audience" | "aggregate". Lets the UI separate critic
    /// vs audience tiles when both are present (RT critic + RT
    /// audience would render as a paired group).
    pub kind: String,
    /// Optional sort hint (higher = render first). Useful when the
    /// frontend wants to surface IMDb / MAL ahead of niche scores.
    pub weight: i32,
}

// ---------------------------------------------------------------------------
// MDBList branch — one call by IMDb id returns every mainstream score
// (replaces OMDb, which only had IMDb + RT/Metacritic CRITIC). Key is
// baked at build time by build.rs (cargo:rustc-env) from a git-ignored
// file — never in the repo; empty key → branch no-ops cleanly.
//
// We surface the AUDIENCE score per brand (one chip each): RT audience
// (not the Tomatometer), Metacritic user (not the Metascore), TMDB
// user score, IMDb, Letterboxd. Pure-critic rows
// (tomatoes/metacritic critic, rogerebert) and myanimelist are skipped
// - MAL is owned by the richer Tenrai branch below (score + rank +
// popularity, and it works for kitsu/mal-id anime MDBList can't key);
// AniList rides alongside Tenrai from the same resolved MAL id.
// ---------------------------------------------------------------------------

const MDBLIST_KEY: &str = env!("AURA_MDBLIST_KEY");

#[derive(Deserialize)]
struct MdbRating {
    source: String,
    value:  Option<f64>,
    score:  Option<f64>,
}
#[derive(Deserialize)]
struct MdbResponse {
    #[serde(default)]
    ratings: Vec<MdbRating>,
    /// Theatrical / primary release date (`YYYY-MM-DD`). Present on
    /// movies; we capture it for the accurate "In Theaters" signal and
    /// as the cinematic-countdown anchor. The struct historically
    /// discarded every non-`ratings` key, so this is purely additive.
    #[serde(default)]
    released: Option<String>,
    /// Digital / streaming (PVOD/EST) release date (`YYYY-MM-DD`). This
    /// is the authoritative value that replaces Aura's old "theatrical
    /// + 45 days" estimate for the Digital countdown. Empty / absent for
    /// very recent theatrical titles whose digital window isn't announced
    /// yet — callers fall back to the estimate in that case.
    #[serde(default)]
    released_digital: Option<String>,
}

impl MdbResponse {
    /// MDBList answers an error (its daily limit, an unknown id) as a 200
    /// with none of these fields.
    fn is_empty(&self) -> bool {
        self.ratings.is_empty() && self.released.is_none() && self.released_digital.is_none()
    }
}

/// One MDBList reply serves both the ratings and the release dates, and a
/// detail page asks for it up to three times while it opens (before and after
/// the addon's meta lands, and for a movie's dates). Kept just long enough to
/// cover that: every request counts against the shared daily limit.
static MDB_CACHE: OnceLock<Mutex<HashMap<String, (Instant, Arc<MdbResponse>)>>> = OnceLock::new();
static MDB_FLIGHTS: SingleFlight<Option<Arc<MdbResponse>>> = SingleFlight::new();
const MDB_TTL: Duration = Duration::from_secs(10 * 60);
const MDB_CACHE_CAP: usize = 64;

fn mdb_cache() -> &'static Mutex<HashMap<String, (Instant, Arc<MdbResponse>)>> {
    MDB_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn mdb_cached(imdb_id: &str) -> Option<Arc<MdbResponse>> {
    let cache = mdb_cache().lock().unwrap();
    let (at, data) = cache.get(imdb_id)?;
    (at.elapsed() < MDB_TTL).then(|| data.clone())
}

/// Drops what has expired, then the oldest entry when still full.
fn mdb_remember(imdb_id: &str, data: Arc<MdbResponse>) {
    let mut cache = mdb_cache().lock().unwrap();
    cache.retain(|_, (at, _)| at.elapsed() < MDB_TTL);
    if cache.len() >= MDB_CACHE_CAP {
        if let Some(oldest) = cache.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) {
            cache.remove(&oldest);
        }
    }
    cache.insert(imdb_id.to_string(), (Instant::now(), data));
}

/// The MDBList record for an IMDb id: cached, shared with a request already in
/// flight, or fetched. `None` on any failure, which is never cached.
async fn mdblist(imdb_id: &str) -> Option<Arc<MdbResponse>> {
    if MDBLIST_KEY.is_empty() {
        return None;
    }
    if let Some(hit) = mdb_cached(imdb_id) {
        return Some(hit);
    }
    let id = imdb_id.to_string();
    let key = id.clone();
    MDB_FLIGHTS
        .run(
            imdb_id,
            async move { mdblist_fetch(&id).await.map(Arc::new) },
            move |answer| {
                if let Some(data) = answer.as_ref().filter(|d| !d.is_empty()) {
                    mdb_remember(&key, data.clone());
                }
            },
        )
        .await
        .flatten()
}

async fn mdblist_fetch(imdb_id: &str) -> Option<MdbResponse> {
    // Build the query via reqwest so the key + id are percent-encoded
    // and never string-interpolated into a URL we might log. `imdb_id`
    // is already `tt`-shape-filtered upstream; this is defence-in-depth.
    let resp = client()
        .get("https://mdblist.com/api/")
        .query(&[("apikey", MDBLIST_KEY), ("i", imdb_id)])
        .send()
        .await
        .ok()
        .filter(|r| r.status().is_success())?;
    resp.json().await.ok()
}

async fn mdblist_to_aggregate(imdb_id: &str) -> Vec<AggregateRating> {
    let Some(data) = mdblist(imdb_id).await else {
        return Vec::new();
    };

    let pct = |s: Option<f64>| s.map(|v| format!("{}%", v.round() as i64));
    let ten = |v: Option<f64>| v.map(|x| format!("{x:.1}"));

    let mut out = Vec::new();
    for r in &data.ratings {
        // (label, formatted value, weight, kind)
        let mapped: Option<(&str, Option<String>, i32, &str)> = match r.source.as_str() {
            "imdb"             => Some(("IMDb",            ten(r.value), 100, "audience")),
            "tomatoesaudience" => Some(("Rotten Tomatoes", pct(r.score),  92, "audience")),
            "metacriticuser"   => Some(("Metacritic",      pct(r.score),  80, "audience")),
            "tmdb"             => Some(("TMDB",            pct(r.score),  70, "audience")),
            "letterboxd"       => Some(("Letterboxd",      ten(r.value),  60, "audience")),
            _ => None,
        };
        if let Some((source, Some(value), weight, kind)) = mapped {
            out.push(AggregateRating {
                source: source.into(),
                value,
                kind: kind.into(),
                weight,
            });
        }
    }
    out
}

// ---------------------------------------------------------------------------
// MDBList release dates — accurate Digital / Theatrical dates for movies.
//
// The SAME MDBList response that powers the ratings branch already carries
// `released` (theatrical) and `released_digital` (digital/PVOD). Aura used
// to estimate the digital date as "theatrical + 45 days", which routinely
// drifted 20–40+ days off the real date (Oppenheimer: estimate 2023-09-02
// vs actual 2023-11-09). This reads the authoritative value instead, by
// IMDb id, using the key Aura already bakes — no new credential.
//
// Its own path (rather than folding into the ratings command's response) so
// the dates flow on a clean, independently-cached path that doesn't perturb
// the ratings contract or its hover-card cache. The two share the reply
// itself (`mdblist`).
// ---------------------------------------------------------------------------

/// Normalise an MDBList date string: trim, and treat empty as absent so
/// callers don't have to distinguish `Some("")` from a real date.
fn norm_date(d: Option<&str>) -> Option<String> {
    d.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

/// Fetch (theatrical, digital) release dates for a movie by IMDb id from
/// MDBList. Best-effort: any failure (no key, network, parse, no record)
/// yields `(None, None)` and the caller falls back to its estimate.
/// The FALLBACK source now: `release_dates.rs` prefers TMDB's per-country
/// rows, because MDBList's dates proved wrong (The Odyssey's digital date
/// was 10 days early) and carry no region.
pub(crate) async fn mdblist_release_dates(imdb_id: &str) -> (Option<String>, Option<String>) {
    let Some(data) = mdblist(imdb_id).await else {
        return (None, None);
    };
    (norm_date(data.released.as_deref()), norm_date(data.released_digital.as_deref()))
}

// ---------------------------------------------------------------------------
// MyAnimeList branch
//
// Reads through `tenrai::anime_full`, which caches the `/anime/{id}/full`
// payload. That payload also carries the opening and ending theme songs the
// extras overlay renders, so the two features share one request instead of
// issuing one each.
// ---------------------------------------------------------------------------

async fn mal_for_mal_id(mal_id: u32) -> Vec<AggregateRating> {
    let Some(data) = crate::tenrai::anime_full(mal_id).await else {
        return Vec::new();
    };

    let mut out = Vec::new();
    if let Some(score) = data.score.filter(|v| *v > 0.0) {
        out.push(AggregateRating {
            source: "MyAnimeList".into(),
            value: format!("{score:.2}/10"),
            kind: "aggregate".into(),
            // > IMDb's 100 so anime always surfaces MAL/AniList first
            // within the chip cap (the user's "prioritise" ask).
            weight: 110,
        });
    }
    if let Some(rank) = data.rank.filter(|v| *v > 0) {
        out.push(AggregateRating {
            source: "MAL Rank".into(),
            value: format!("#{rank}"),
            kind: "aggregate".into(),
            weight: 60,
        });
    }
    if let Some(pop) = data.popularity.filter(|v| *v > 0) {
        out.push(AggregateRating {
            source: "MAL Popularity".into(),
            value: format!("#{pop}"),
            kind: "aggregate".into(),
            weight: 55,
        });
    }
    let _ = data.members;
    out
}

// ---------------------------------------------------------------------------
// AniList branch — public GraphQL, no key, generous rate limit. AniList
// indexes by MAL id directly (`idMal`), so we reuse whatever MAL id the
// MAL branch resolved. `averageScore` is AniList's weighted 0-100
// mean — the score users actually recognise on anilist.co.
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct AlMedia {
    #[serde(rename = "averageScore")]
    average_score: Option<i64>,
}
#[derive(Deserialize)]
struct AlData {
    #[serde(rename = "Media")]
    media: Option<AlMedia>,
}
#[derive(Deserialize)]
struct AlResp {
    data: Option<AlData>,
}

async fn anilist_for_mal(mal_id: u32) -> Vec<AggregateRating> {
    let body = serde_json::json!({
        "query": "query($m:Int){Media(idMal:$m,type:ANIME){averageScore}}",
        "variables": { "m": mal_id },
    });
    let resp = match client().post("https://graphql.anilist.co").json(&body).send().await {
        Ok(r) => r,
        Err(e) => {
            crate::devlog!(warn, "ratings", "anilist request failed: {e}");
            return Vec::new();
        }
    };
    let parsed: AlResp = match resp.json().await {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let Some(score) = parsed
        .data
        .and_then(|d| d.media)
        .and_then(|m| m.average_score)
        .filter(|s| *s > 0)
    else {
        return Vec::new();
    };
    vec![AggregateRating {
        source: "AniList".into(),
        value:  format!("{score}%"),
        kind:   "audience".into(),
        weight: 108, // just below MAL, above IMDb (anime priority)
    }]
}

// ---------------------------------------------------------------------------
// Public command
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct AggregateInput {
    /// IMDb id when known (`tt0903747`). Populates the MDBList branch.
    pub imdb_id: Option<String>,
    /// Numeric MAL id, when the caller already knows it (e.g. from
    /// AIOMetadata). Populates the MAL + AniList branches directly.
    pub mal_id: Option<u32>,
    /// Numeric Kitsu id; resolved -> MAL -> Tenrai.
    pub kitsu_id: Option<u32>,
    /// Numeric AniList id; resolved -> MAL -> Tenrai.
    pub anilist_id: Option<u32>,
    /// Numeric AniDB id; resolved -> MAL -> Tenrai.
    pub anidb_id: Option<u32>,
    /// Title fallback for resolution by name when no numeric id
    /// resolved. Optional release year tightens the match.
    pub title: Option<String>,
    pub year: Option<u32>,
    /// True when the meta type is "anime" or genres include the anime
    /// signal. Gate for the MAL branch: non-anime IMDb ids skip the
    /// resolution attempt to avoid useless calls.
    pub is_anime: bool,
}

/// Aggregate ratings from every available source for a given title.
/// Best-effort: any branch that fails or isn't applicable contributes
/// nothing rather than erroring the call. Returned newest-source-first
/// after stable-sorting by `weight` descending.
#[tauri::command]
pub async fn fetch_aggregate_ratings(
    input: AggregateInput,
) -> Result<Vec<AggregateRating>, String> {
    // ── MDBList branch (IMDb / RT+Metacritic AUDIENCE / TMDB /
    //    Letterboxd) — by IMDb id ─────────────────────────────────────────
    let mdblist = async {
        match input.imdb_id.as_deref().filter(|s| s.starts_with("tt")) {
            Some(imdb) => mdblist_to_aggregate(imdb).await,
            None => Vec::new(),
        }
    };

    // ── Anime branch (MAL + AniList, anime only) ────────────────────────
    // Resolve a MAL id ONCE (it keys both Tenrai and AniList), then fetch
    // both ratings in parallel. Title resolution is the last resort —
    // its sequel/dub/movie-of-series heuristics occasionally mispick on
    // very generic names; worst case is a slightly-off score the user
    // can ignore.
    let anime = async {
        if !input.is_anime {
            return Vec::new();
        }
        let mal: Option<u32> = if let Some(m) = input.mal_id {
            Some(m)
        } else if let Some(id) = input.kitsu_id {
            crate::aniskip::resolve_mal_id("kitsu".into(), id).await.ok().flatten()
        } else if let Some(id) = input.anilist_id {
            crate::aniskip::resolve_mal_id("anilist".into(), id).await.ok().flatten()
        } else if let Some(id) = input.anidb_id {
            crate::aniskip::resolve_mal_id("anidb".into(), id).await.ok().flatten()
        } else if let Some(title) = input.title.as_deref().filter(|s| !s.trim().is_empty()) {
            crate::aniskip::resolve_mal_id_by_title(title.to_string(), input.year)
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        let Some(mal) = mal else {
            return Vec::new();
        };
        let (mut out, anilist) = tokio::join!(mal_for_mal_id(mal), anilist_for_mal(mal));
        out.extend(anilist);
        out
    };

    // Neither branch needs the other. MDBList's rows stay first: the sort
    // below is stable, so that is what breaks a tie in weight.
    let (mut out, anime) = tokio::join!(mdblist, anime);
    out.extend(anime);

    // Stable sort by weight DESCENDING — highest-weighted source first
    // so DetailView's slice(0, N) renders the most valuable ratings.
    out.sort_by_key(|r| std::cmp::Reverse(r.weight));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(json: &str) -> Arc<MdbResponse> {
        Arc::new(serde_json::from_str(json).unwrap())
    }

    #[test]
    fn an_error_sent_as_a_200_is_no_answer() {
        assert!(reply(r#"{"response":false,"error":"API Limit Reached!"}"#).is_empty());
        assert!(!reply(r#"{"ratings":[{"source":"imdb","value":8.1,"score":81}]}"#).is_empty());
        assert!(!reply(r#"{"ratings":[],"released":"2026-07-17"}"#).is_empty());
    }

    #[test]
    fn the_reply_cache_is_bounded() {
        for i in 0..MDB_CACHE_CAP * 2 {
            mdb_remember(&format!("test{i}"), reply(r#"{"released":"2026-07-17"}"#));
        }
        assert_eq!(mdb_cache().lock().unwrap().len(), MDB_CACHE_CAP);
        assert!(mdb_cached("test0").is_none());
        assert!(mdb_cached(&format!("test{}", MDB_CACHE_CAP * 2 - 1)).is_some());
    }
}
