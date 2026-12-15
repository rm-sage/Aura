// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! AniList strict title match: the pure judge and its bounded cache.
//!
//! Used ONLY after every exact source missed (a real miss, never a not-ready
//! answer). Spec: `docs/superpowers/specs/2026-12-08-anilist-title-match-and-fix-match-design.md`.
//!
//! Rules this module keeps:
//!   * A match needs EXACTLY ONE AniList candidate passing ALL gates: title
//!     equality after `normalize_title` (english, romaji, native or a synonym;
//!     never containment or similarity), the start year, the format, and for
//!     a series the episode count by status. Two passing candidates abstain.
//!   * No year on either side is no match (`TitleHints::new` refuses a hint
//!     with no year, so the judge is never asked).
//!   * The cache is bounded (`CACHE_CAP`, `HIT_TTL` / `MISS_TTL`, expired
//!     entries evicted first, then the oldest quarter; its root index by
//!     `ROOTS_CAP`). A failed request is
//!     never cached: the caller stores only answers it actually read.
//!   * No network and no logging here: the caller (`anilist_list.rs`) paces the
//!     request and logs counts and ids only, never title text.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Deserialize;
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

/// Title-match answers kept in memory. At the cap, expired answers go first,
/// then the oldest quarter.
pub const CACHE_CAP: usize = 512;
/// `root:season` keys the hover card's index holds: several ids can share one
/// answer, so it has its own cap.
pub const ROOTS_CAP: usize = CACHE_CAP * 2;
/// How long a title match is trusted.
pub const HIT_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// How long a title no-match is trusted: shorter, since AniList adds new
/// titles and fixes metadata often.
pub const MISS_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// After a failed lookup no title request goes out for this long.
pub const BACKOFF: Duration = Duration::from_secs(60);
/// Title lookups one resolve call may make; a further qualifying ref is
/// answered not-ready (Resolve) or deferred (PlanSync), never a miss.
pub const MAX_LOOKUPS_PER_CALL: usize = 6;

/// Longest title (in chars) a hint keeps before normalization.
const TITLE_CAP: usize = 200;

/// The public AniList search behind the title match (and the Fix match
/// search). Variables: `$q: String`.
pub const SEARCH_QUERY: &str = "
query ($q: String) {
  Page(perPage: 10) {
    media(search: $q, type: ANIME) {
      id idMal format status episodes seasonYear
      startDate { year }
      countryOfOrigin
      title { romaji english native }
      synonyms
      coverImage { medium }
    }
  }
}";

/// Folds a title for equality: NFKD, combining marks stripped, lowercase,
/// `&` read as "and", every run of non-alphanumeric characters one space,
/// trimmed.
pub fn normalize_title(s: &str) -> String {
    // Appends a word character, first the one space a pending gap asks for
    // (never a leading one; a trailing gap is simply never written).
    fn push_word_char(c: char, out: &mut String, gap: &mut bool) {
        if *gap && !out.is_empty() {
            out.push(' ');
        }
        *gap = false;
        out.push(c);
    }
    let mut out = String::with_capacity(s.len());
    let mut gap = false;
    for c in s.nfkd().filter(|c| !is_combining_mark(*c)) {
        if c == '&' {
            gap = true;
            for a in "and".chars() {
                push_word_char(a, &mut out, &mut gap);
            }
            gap = true;
            continue;
        }
        // Lowercasing can itself emit a combining mark (U+0130 gives "i" plus
        // U+0307): drop it like the decomposed ones.
        for l in c.to_lowercase().filter(|l| !is_combining_mark(*l)) {
            if l.is_alphanumeric() {
                push_word_char(l, &mut out, &mut gap);
            } else {
                gap = true;
            }
        }
    }
    out
}

/// What the frontend knows about a title, folded for the judge and the cache
/// key. Built only through `TitleHints::new`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TitleHints {
    /// `normalize_title` of the Aura title, never empty.
    pub title: String,
    /// The Aura year, never 0.
    pub year: u32,
    /// The season's video count (series only; always None for a movie).
    pub episodes: Option<u32>,
    pub is_movie: bool,
}

impl TitleHints {
    /// None when the title normalizes to nothing or there is no year: such a
    /// title can never be matched automatically. A movie's episode count is
    /// dropped (the count gate is series-only, and the cache key stays one).
    pub fn new(title: &str, year: Option<u32>, episodes: Option<u32>, is_movie: bool) -> Option<TitleHints> {
        let capped: String = title.chars().take(TITLE_CAP).collect();
        let title = normalize_title(&capped);
        let year = year.filter(|&y| y > 0)?;
        if title.is_empty() {
            return None;
        }
        Some(TitleHints { title, year, episodes: if is_movie { None } else { episodes }, is_movie })
    }
}

#[derive(Deserialize, Clone, Debug, Default)]
pub struct FuzzyYear {
    pub year: Option<u32>,
}

#[derive(Deserialize, Clone, Debug, Default)]
pub struct MediaTitles {
    pub romaji: Option<String>,
    pub english: Option<String>,
    pub native: Option<String>,
}

#[derive(Deserialize, Clone, Debug, Default)]
pub struct Cover {
    pub medium: Option<String>,
}

/// One `Page.media` row of `SEARCH_QUERY`.
#[derive(Deserialize, Clone, Debug, Default)]
pub struct SearchMedia {
    pub id: u64,
    #[serde(rename = "idMal")]
    pub id_mal: Option<u64>,
    pub format: Option<String>,
    pub status: Option<String>,
    pub episodes: Option<u32>,
    #[serde(rename = "seasonYear")]
    pub season_year: Option<u32>,
    #[serde(rename = "startDate")]
    pub start_date: Option<FuzzyYear>,
    pub title: Option<MediaTitles>,
    /// `[String]` on AniList: the list and each item may be null (a null list
    /// reads as empty, a null item is skipped by the judge), so one such
    /// candidate never fails the whole page.
    #[serde(default, deserialize_with = "crate::scrobble_anilist::de_null_default")]
    pub synonyms: Vec<Option<String>>,
    #[serde(rename = "coverImage")]
    pub cover_image: Option<Cover>,
}

/// An accepted title match.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TitleHit {
    pub anilist_id: u64,
    pub mal_id: Option<u64>,
}

/// Gate 1: the normalized title equals one of the candidate's titles.
fn title_equal(hints: &TitleHints, m: &SearchMedia) -> bool {
    let named = m.title.iter().flat_map(|t| [&t.english, &t.romaji, &t.native]).flatten();
    named.chain(m.synonyms.iter().flatten()).any(|s| normalize_title(s) == hints.title)
}

/// Gate 2: AniList's start year (else its season year) equals the Aura year.
fn year_equal(hints: &TitleHints, m: &SearchMedia) -> bool {
    let year = m.start_date.as_ref().and_then(|d| d.year).or(m.season_year);
    year == Some(hints.year)
}

/// Gate 3: the format fits the kind.
fn format_fits(hints: &TitleHints, m: &SearchMedia) -> bool {
    match (hints.is_movie, m.format.as_deref()) {
        (true, Some("MOVIE")) => true,
        (false, Some("TV" | "TV_SHORT" | "ONA")) => true,
        _ => false,
    }
}

/// Gate 4 (series only): AniList's count fits Aura's count `n > 0` by status.
fn episodes_fit(hints: &TitleHints, m: &SearchMedia) -> bool {
    if hints.is_movie {
        return true;
    }
    let Some(n) = hints.episodes.filter(|&n| n > 0) else {
        return false;
    };
    match (m.status.as_deref(), m.episodes) {
        (Some("FINISHED"), Some(e)) => e == n,
        (Some("RELEASING" | "NOT_YET_RELEASED"), None) => true,
        (Some("RELEASING" | "NOT_YET_RELEASED"), Some(e)) => n <= e,
        _ => false,
    }
}

/// The ONE candidate passing every gate, or None (no candidate, or two or
/// more distinct entries pass: abstain rather than guess).
pub fn accept(hints: &TitleHints, candidates: &[SearchMedia]) -> Option<TitleHit> {
    let mut found: Option<&SearchMedia> = None;
    for m in candidates {
        if m.id == 0 || !(title_equal(hints, m) && year_equal(hints, m) && format_fits(hints, m) && episodes_fit(hints, m)) {
            continue;
        }
        match found {
            Some(f) if f.id != m.id => return None,
            Some(_) => {}
            None => found = Some(m),
        }
    }
    found.map(|m| TitleHit { anilist_id: m.id, mal_id: m.id_mal.filter(|&i| i > 0) })
}

/// One stored answer: what the judge said and when.
#[derive(Clone, Debug)]
struct Entry {
    answer: Option<TitleHit>,
    at: Instant,
}

fn fresh(answer: &Option<TitleHit>, at: Instant, now: Instant) -> bool {
    let ttl = if answer.is_some() { HIT_TTL } else { MISS_TTL };
    now.saturating_duration_since(at) < ttl
}

/// Title-match answers by hints, plus a second index by `root:season` so a
/// ref with no hints (the hover card) can read a match without a request. The
/// index points at the LATEST hints judged for a root, hit or miss, so a newer
/// no-match (say the season grew a video) is never shadowed by an older match.
/// Several roots may point at one answer (the same title under an IMDb and a
/// Kitsu id). It only points into the main map and is capped by `ROOTS_CAP`.
#[derive(Default)]
pub struct TitleMatchCache {
    by_hints: HashMap<TitleHints, Entry>,
    /// The hints last judged for a root, and when they were.
    roots: HashMap<String, (TitleHints, Instant)>,
}

impl TitleMatchCache {
    /// The trusted answer for `hints` at `now`: `Some(None)` is a cached
    /// no-match, `None` means ask AniList (absent or expired).
    pub fn get(&self, hints: &TitleHints, now: Instant) -> Option<Option<TitleHit>> {
        self.by_hints.get(hints).filter(|e| fresh(&e.answer, e.at, now)).map(|e| e.answer)
    }

    /// Stores `answer` (a read AniList actually gave; never a failure) for
    /// `hints` at `now`. At the cap, drops the expired answers first and, if
    /// that freed nothing, the oldest quarter.
    pub fn insert(&mut self, hints: TitleHints, root_key: String, answer: Option<TitleHit>, now: Instant) {
        if self.by_hints.len() >= CACHE_CAP && !self.by_hints.contains_key(&hints) {
            self.by_hints.retain(|_, e| fresh(&e.answer, e.at, now));
            if self.by_hints.len() >= CACHE_CAP {
                let mut ages: Vec<(TitleHints, Instant)> =
                    self.by_hints.iter().map(|(k, e)| (k.clone(), e.at)).collect();
                ages.sort_by_key(|(_, at)| *at);
                for (k, _) in ages.into_iter().take(CACHE_CAP / 4) {
                    self.by_hints.remove(&k);
                }
            }
            let by_hints = &self.by_hints;
            self.roots.retain(|_, (h, _)| by_hints.contains_key(h));
        }
        self.by_hints.insert(hints.clone(), Entry { answer, at: now });
        self.note_root(root_key, &hints, now);
    }

    /// Records that `root_key` was judged with `hints` at `now`: its answer,
    /// hit or miss, is the stored one. Called on every reuse of a stored answer
    /// too, whichever root it was stored for; the answer keeps its own age. At
    /// `ROOTS_CAP` the roots with no fresh answer go first, then the oldest
    /// quarter.
    pub fn note_root(&mut self, root_key: String, hints: &TitleHints, now: Instant) {
        if self.roots.len() >= ROOTS_CAP && !self.roots.contains_key(&root_key) {
            let by_hints = &self.by_hints;
            self.roots.retain(|_, (h, _)| by_hints.get(h).is_some_and(|e| fresh(&e.answer, e.at, now)));
            if self.roots.len() >= ROOTS_CAP {
                let mut ages: Vec<(String, Instant)> = self.roots.iter().map(|(k, (_, at))| (k.clone(), *at)).collect();
                ages.sort_by_key(|(_, at)| *at);
                for (k, _) in ages.into_iter().take(ROOTS_CAP / 4) {
                    self.roots.remove(&k);
                }
            }
        }
        self.roots.insert(root_key, (hints.clone(), now));
    }

    /// The fresh title MATCH last judged for `root_key` (`root:season`), if
    /// any. A no-match (including one newer than an earlier match) answers None.
    pub fn by_root(&self, root_key: &str, now: Instant) -> Option<TitleHit> {
        let (hints, _) = self.roots.get(root_key)?;
        self.get(hints, now).flatten()
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.by_hints.len()
    }

    #[cfg(test)]
    fn root_index_len(&self) -> usize {
        self.roots.len()
    }
}

/// The process-wide title-match cache.
pub fn cache() -> &'static Mutex<TitleMatchCache> {
    static CACHE: OnceLock<Mutex<TitleMatchCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(TitleMatchCache::default()))
}

fn backoff_until() -> &'static Mutex<Option<Instant>> {
    static UNTIL: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    UNTIL.get_or_init(|| Mutex::new(None))
}

/// Whether a failed title lookup is still holding every title request back.
pub fn backing_off() -> bool {
    backoff_until().lock().ok().and_then(|g| *g).is_some_and(|t| Instant::now() < t)
}

/// Starts (or restarts) the `BACKOFF` after a failed title lookup.
pub fn start_backoff() {
    if let Ok(mut g) = backoff_until().lock() {
        *g = Some(Instant::now() + BACKOFF);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn media(id: u64, format: &str, status: &str, episodes: Option<u32>, year: u32, english: &str) -> SearchMedia {
        SearchMedia {
            id,
            id_mal: None,
            format: Some(format.to_string()),
            status: Some(status.to_string()),
            episodes,
            season_year: None,
            start_date: Some(FuzzyYear { year: Some(year) }),
            title: Some(MediaTitles { romaji: None, english: Some(english.to_string()), native: None }),
            synonyms: Vec::new(),
            cover_image: None,
        }
    }

    fn series(title: &str, year: u32, n: u32) -> TitleHints {
        TitleHints::new(title, Some(year), Some(n), false).expect("hints")
    }

    #[test]
    fn normalize_folds_case_punctuation_and_marks() {
        assert_eq!(normalize_title("Release that Witch"), normalize_title("RELEASE THAT WITCH!"));
        assert_eq!(normalize_title("Fangkai Nage N\u{fc}wu"), "fangkai nage nuwu");
        assert_eq!(normalize_title("Kaguya-sama: Love Is War"), "kaguya sama love is war");
        assert_eq!(normalize_title("Rock & Roll"), "rock and roll");
    }

    #[test]
    fn release_that_witch_matches() {
        let hints = TitleHints::new("Release that Witch", Some(2026), Some(8), false).expect("hints");
        let mut m = media(137662, "ONA", "FINISHED", Some(8), 2026, "Release that Witch");
        m.id_mal = Some(62927);
        assert_eq!(accept(&hints, &[m]), Some(TitleHit { anilist_id: 137662, mal_id: Some(62927) }));
    }

    #[test]
    fn matches_romaji_native_or_synonym() {
        let hints = series("Fangkai Nage Nuwu", 2026, 8);
        let base = || {
            let mut m = media(1, "ONA", "FINISHED", Some(8), 2026, "Something Else");
            m.title = Some(MediaTitles { romaji: None, english: Some("Something Else".into()), native: None });
            m
        };
        let mut romaji = base();
        romaji.title.as_mut().unwrap().romaji = Some("Fangkai Nage N\u{fc}wu".into());
        assert_eq!(accept(&hints, &[romaji]).map(|h| h.anilist_id), Some(1));

        let native_hints = series("\u{653e}\u{5f00}\u{90a3}\u{4e2a}\u{5973}\u{5deb}", 2026, 8);
        let mut native = base();
        native.title.as_mut().unwrap().native = Some("\u{653e}\u{5f00}\u{90a3}\u{4e2a}\u{5973}\u{5deb}".into());
        assert_eq!(accept(&native_hints, &[native]).map(|h| h.anilist_id), Some(1));

        let mut synonym = base();
        synonym.synonyms = vec![None, Some("Other".into()), Some("Fangkai Nage Nuwu".into())];
        assert_eq!(accept(&hints, &[synonym]).map(|h| h.anilist_id), Some(1));
    }

    #[test]
    fn no_year_never_matches() {
        assert_eq!(TitleHints::new("Release that Witch", None, Some(8), false), None);
        assert_eq!(TitleHints::new("Release that Witch", Some(0), Some(8), false), None);
        assert_eq!(TitleHints::new(" !? ", Some(2026), Some(8), false), None);
        // A candidate with no year on AniList's side abstains as well.
        let hints = series("Release that Witch", 2026, 8);
        let mut m = media(137662, "ONA", "FINISHED", Some(8), 2026, "Release that Witch");
        m.start_date = None;
        m.season_year = None;
        assert_eq!(accept(&hints, &[m]), None);
    }

    #[test]
    fn wrong_year_format_or_count_abstains() {
        let hints = series("Release that Witch", 2026, 8);
        let wrong_year = media(1, "ONA", "FINISHED", Some(8), 2025, "Release that Witch");
        assert_eq!(accept(&hints, &[wrong_year]), None);
        let movie_format = media(1, "MOVIE", "FINISHED", Some(8), 2026, "Release that Witch");
        assert_eq!(accept(&hints, &[movie_format]), None);
        let wrong_count = media(1, "ONA", "FINISHED", Some(12), 2026, "Release that Witch");
        assert_eq!(accept(&hints, &[wrong_count]), None);
        let unknown_count = media(1, "ONA", "FINISHED", None, 2026, "Release that Witch");
        assert_eq!(accept(&hints, &[unknown_count]), None);
        let cancelled = media(1, "ONA", "CANCELLED", Some(8), 2026, "Release that Witch");
        assert_eq!(accept(&hints, &[cancelled]), None);
        // A series with no Aura episode count cannot pass the count gate.
        let no_n = TitleHints::new("Release that Witch", Some(2026), None, false).expect("hints");
        let ok = media(1, "ONA", "FINISHED", Some(8), 2026, "Release that Witch");
        assert_eq!(accept(&no_n, &[ok]), None);
    }

    #[test]
    fn airing_allows_fewer_aired() {
        let hints = series("Release that Witch", 2026, 5);
        let more = media(1, "TV", "RELEASING", Some(12), 2026, "Release that Witch");
        assert_eq!(accept(&hints, &[more]).map(|h| h.anilist_id), Some(1));
        let unknown = media(1, "TV_SHORT", "RELEASING", None, 2026, "Release that Witch");
        assert_eq!(accept(&hints, &[unknown]).map(|h| h.anilist_id), Some(1));
        let fewer = media(1, "TV", "RELEASING", Some(4), 2026, "Release that Witch");
        assert_eq!(accept(&hints, &[fewer]), None);
        let upcoming = media(1, "ONA", "NOT_YET_RELEASED", None, 2026, "Release that Witch");
        assert_eq!(accept(&hints, &[upcoming]).map(|h| h.anilist_id), Some(1));
    }

    #[test]
    fn two_passing_candidates_abstain() {
        let hints = series("Release that Witch", 2026, 8);
        let tv = media(1, "TV", "FINISHED", Some(8), 2026, "Release that Witch");
        let ona = media(2, "ONA", "FINISHED", Some(8), 2026, "Release that Witch");
        assert_eq!(accept(&hints, &[tv, ona]), None);
    }

    #[test]
    fn containment_is_not_equality() {
        let hints = series("Release that Witch", 2026, 8);
        let sequel = media(1, "ONA", "FINISHED", Some(8), 2026, "Release that Witch 2");
        assert_eq!(accept(&hints, &[sequel]), None);
    }

    #[test]
    fn movie_needs_movie_format_and_ignores_episodes() {
        let hints = TitleHints::new("Some Film", Some(2024), Some(3), true).expect("hints");
        assert_eq!(hints.episodes, None);
        let film = media(5, "MOVIE", "FINISHED", Some(1), 2024, "Some Film");
        assert_eq!(accept(&hints, &[film]).map(|h| h.anilist_id), Some(5));
        let film_no_count = media(5, "MOVIE", "FINISHED", None, 2024, "Some Film");
        assert_eq!(accept(&hints, &[film_no_count]).map(|h| h.anilist_id), Some(5));
        let tv = media(6, "TV", "FINISHED", Some(1), 2024, "Some Film");
        assert_eq!(accept(&hints, &[tv]), None);
    }

    #[test]
    fn cache_ttls_and_eviction() {
        let t0 = Instant::now();
        let h = |i: u32| series(&format!("Title {i}"), 2026, 8);
        let hit = |i: u64| Some(TitleHit { anilist_id: i, mal_id: None });

        let mut c = TitleMatchCache::default();
        c.insert(h(1), "tt1:1".into(), hit(1), t0);
        c.insert(h(2), "tt2:1".into(), None, t0);
        assert_eq!(c.get(&h(1), t0 + Duration::from_secs(23 * 3600)), Some(hit(1)));
        assert_eq!(c.get(&h(1), t0 + Duration::from_secs(25 * 3600)), None);
        assert_eq!(c.get(&h(2), t0 + Duration::from_secs(5 * 3600)), Some(None));
        assert_eq!(c.get(&h(2), t0 + Duration::from_secs(7 * 3600)), None);

        // `by_root` answers only hits, and only fresh ones.
        assert_eq!(c.by_root("tt1:1", t0), hit(1));
        assert_eq!(c.by_root("tt2:1", t0), None);
        assert_eq!(c.by_root("tt1:1", t0 + Duration::from_secs(25 * 3600)), None);
        assert_eq!(c.by_root("tt9:1", t0), None);

        // At the cap the expired entries go first.
        let mut c = TitleMatchCache::default();
        for i in 0..CACHE_CAP as u32 {
            let answer = if i < 10 { None } else { hit(i as u64) };
            c.insert(h(i), format!("tt{i}:1"), answer, t0);
        }
        let later = t0 + Duration::from_secs(7 * 3600);
        c.insert(h(9999), "tt9999:1".into(), hit(9999), later);
        assert_eq!(c.len(), CACHE_CAP - 10 + 1);
        assert_eq!(c.get(&h(10), later), Some(hit(10)));

        // With nothing expired, the oldest quarter goes.
        let mut c = TitleMatchCache::default();
        for i in 0..CACHE_CAP as u32 {
            c.insert(h(i), format!("tt{i}:1"), hit(i as u64), t0 + Duration::from_secs(i as u64));
        }
        let now = t0 + Duration::from_secs(CACHE_CAP as u64);
        c.insert(h(9999), "tt9999:1".into(), hit(9999), now);
        assert_eq!(c.len(), CACHE_CAP - CACHE_CAP / 4 + 1);
        assert_eq!(c.get(&h(0), now), None);
        assert_eq!(c.by_root("tt0:1", now), None);
        let first_kept = (CACHE_CAP / 4) as u32;
        assert_eq!(c.get(&h(first_kept), now), Some(hit(first_kept as u64)));
        assert_eq!(c.by_root(&format!("tt{first_kept}:1"), now), hit(first_kept as u64));
        assert_eq!(c.by_root("tt9999:1", now), hit(9999));
        assert!(c.root_index_len() <= c.len());
    }

    #[test]
    fn newer_miss_for_a_root_hides_older_hit() {
        let t0 = Instant::now();
        let mut c = TitleMatchCache::default();
        let n8 = series("Release that Witch", 2026, 8);
        let n9 = series("Release that Witch", 2026, 9);
        c.insert(n8.clone(), "tt1:1".into(), Some(TitleHit { anilist_id: 1, mal_id: None }), t0);
        assert_eq!(c.by_root("tt1:1", t0).map(|h| h.anilist_id), Some(1));
        c.insert(n9, "tt1:1".into(), None, t0 + Duration::from_secs(60));
        assert_eq!(c.by_root("tt1:1", t0 + Duration::from_secs(60)), None);
        // The older hit itself is still cached under its own hints.
        assert_eq!(c.get(&n8, t0 + Duration::from_secs(60)).flatten().map(|h| h.anilist_id), Some(1));
    }

    #[test]
    fn one_answer_serves_several_roots() {
        let t0 = Instant::now();
        let at = |h: u64| t0 + Duration::from_secs(h * 3600);
        let hit = |i: u64| Some(TitleHit { anilist_id: i, mal_id: None });
        let witch = series("Release that Witch", 2026, 8);
        let mut c = TitleMatchCache::default();
        c.insert(witch.clone(), "tt1:1".into(), hit(1), t0);
        c.note_root("kitsu:5:1".into(), &witch, at(23));
        assert_eq!(c.by_root("tt1:1", at(23)), hit(1));
        assert_eq!(c.by_root("kitsu:5:1", at(23)), hit(1));
        // A reuse never extends the answer's own age.
        assert_eq!(c.by_root("kitsu:5:1", at(25)), None);
        // Judged again for one root: both read the new answer.
        c.insert(witch.clone(), "kitsu:5:1".into(), hit(2), at(26));
        assert_eq!(c.by_root("tt1:1", at(26)), hit(2));
        assert_eq!(c.by_root("kitsu:5:1", at(26)), hit(2));
        // A reused no-match hides the root's older match, for that root only.
        let grown = series("Release that Witch", 2026, 9);
        c.insert(grown.clone(), "tt3:1".into(), None, at(26));
        c.note_root("tt1:1".into(), &grown, at(26));
        assert_eq!(c.by_root("tt1:1", at(26)), None);
        assert_eq!(c.by_root("kitsu:5:1", at(26)), hit(2));
    }

    #[test]
    fn the_root_index_is_bounded_and_follows_eviction() {
        let t0 = Instant::now();
        let at = |s: usize| t0 + Duration::from_secs(s as u64);
        let hit = Some(TitleHit { anilist_id: 1, mal_id: None });
        // Any number of roots on one answer stays under the cap, newest kept.
        let one = series("Title", 2026, 8);
        let mut c = TitleMatchCache::default();
        c.insert(one.clone(), "tt0:1".into(), hit, t0);
        for i in 1..=ROOTS_CAP * 3 {
            c.note_root(format!("tt{i}:1"), &one, at(i));
            assert!(c.root_index_len() <= ROOTS_CAP);
        }
        assert_eq!(c.by_root(&format!("tt{}:1", ROOTS_CAP * 3), at(ROOTS_CAP * 3)), hit);
        assert_eq!(c.by_root("tt0:1", at(ROOTS_CAP * 3)), None);

        // An evicted answer takes every root that pointed at it.
        let h = |i: usize| series(&format!("Title {i}"), 2026, 8);
        let mut c = TitleMatchCache::default();
        for i in 0..CACHE_CAP {
            c.insert(h(i), format!("tt{i}:1"), hit, at(i));
        }
        c.note_root("kitsu:1:1".into(), &h(0), at(CACHE_CAP));
        c.insert(h(9999), "tt9999:1".into(), hit, at(CACHE_CAP));
        assert_eq!(c.by_root("tt0:1", at(CACHE_CAP)), None);
        assert_eq!(c.by_root("kitsu:1:1", at(CACHE_CAP)), None);
        assert_eq!(c.root_index_len(), c.len());
    }

    #[test]
    fn null_synonyms_parse() {
        let page = r#"[
            {"id": 1, "idMal": null, "format": "ONA", "status": "FINISHED", "episodes": 8,
             "seasonYear": 2026, "startDate": {"year": 2026}, "countryOfOrigin": "CN",
             "title": {"romaji": null, "english": "Something Else", "native": null},
             "synonyms": null, "coverImage": null},
            {"id": 2, "idMal": 5, "format": "TV", "status": "FINISHED", "episodes": 8,
             "seasonYear": 2026, "startDate": {"year": 2026}, "countryOfOrigin": "CN",
             "title": {"romaji": null, "english": "Other", "native": null},
             "synonyms": [null, "Release that Witch"], "coverImage": {"medium": null}}
        ]"#;
        let media: Vec<SearchMedia> = serde_json::from_str(page).expect("page parses");
        assert!(media[0].synonyms.is_empty());
        assert_eq!(media[1].synonyms, vec![None, Some("Release that Witch".to_string())]);
        let hints = series("Release that Witch", 2026, 8);
        assert_eq!(accept(&hints, &media), Some(TitleHit { anilist_id: 2, mal_id: Some(5) }));
    }
}
