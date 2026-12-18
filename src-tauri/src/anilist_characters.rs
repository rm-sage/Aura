// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! AniList anime characters for Watch Party avatars.
//!
//! Public reads only (no sign-in): the characters of one library title, a
//! character search, and a lookup by id (how a member sees the avatar another
//! member picked: peers send a character id, never an image address). Every
//! call goes through the shared AniList pacer without sitting out a 429 or a
//! spent window (`PaceWait::NoPark`): scrobbling shares that budget, and a
//! picker can simply say "try again". Anime only: a search drops characters
//! with no anime, and a title's characters come from its anime entry.
//!
//! A search reads two things in ONE request: characters whose NAME matches and
//! the casts of the anime whose TITLE matches ("BLEACH" names no character,
//! "Ichigo" names a few shows and many characters). Title casts come back
//! deduplicated across the shows (a sequel repeats its main cast).
//!
//! Nothing is stored here. Art is never copied or re-hosted: the frontend
//! loads AniList's own small ("medium") image straight from AniList's CDN (the
//! "large" one only for a hover preview), and
//! this module hands back only addresses on that CDN (`clean_image`).
//! Logs name the action and counts, never the search text or a URL.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::scrobble_anilist as al;

const LOG: &str = "anilist";

/// The only image addresses handed to the frontend.
const IMAGE_PREFIX: &str = "https://s4.anilist.co/file/anilistcdn/character/";
const IMAGE_MAX: usize = 300;
/// AniList's stand-in for a character with no picture.
const IMAGE_DEFAULT: &str = "/default.jpg";
const NAME_MAX: usize = 80;
const TITLE_MAX: usize = 120;
const SEARCH_MAX: usize = 80;
/// One page of AniList results (its own limit is 50).
const PAGE: u32 = 30;
/// Ids per `byIds` call.
const IDS_MAX: usize = 25;

const BY_IDS_QUERY: &str = "query ($ids: [Int], $n: Int) { Page(perPage: $n) { characters(id_in: $ids) { id name { userPreferred } image { medium large } } } }";
/// Shows a search reads the cast of, and characters per show.
const SEARCH_TITLES: u32 = 3;
const SEARCH_TITLE_CAST: u32 = 24;
const SEARCH_QUERY: &str = "query ($q: String, $n: Int, $t: Int, $tc: Int) { chars: Page(perPage: $n) { characters(search: $q, sort: [SEARCH_MATCH]) { id name { userPreferred } image { medium large } media(type: ANIME, perPage: 1, sort: [POPULARITY_DESC]) { nodes { title { userPreferred } } } } } shows: Page(perPage: $t) { media(search: $q, type: ANIME, isAdult: false, sort: [SEARCH_MATCH]) { id title { userPreferred romaji english } characters(sort: [ROLE, RELEVANCE, ID], perPage: $tc) { nodes { id name { userPreferred } image { medium large } } } } } }";
const MEDIA_FIELDS: &str = "id title { userPreferred } characters(sort: [ROLE, RELEVANCE, ID], perPage: $n) { nodes { id name { userPreferred } image { medium large } } }";

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CharacterAction {
    /// The characters of one library title: its AniList id when the caller
    /// knows it, else resolved from the Stremio id like the AniList rows do
    /// (no sign-in), else a title search.
    #[serde(rename_all = "camelCase")]
    ForTitle {
        id: String,
        #[serde(default)]
        media_type: Option<String>,
        #[serde(default)]
        anilist_id: Option<u64>,
        #[serde(default)]
        title: Option<String>,
    },
    /// Any anime character by name.
    Search { query: String },
    /// Characters by id (another member's pick).
    ByIds { ids: Vec<u64> },
}

/// One character, as the frontend reads it.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Character {
    pub id: u64,
    pub name: String,
    pub image: String,
    /// The bigger picture, for the hover preview (absent when AniList has none).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub large: Option<String>,
    /// The anime it is from (search only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anime: Option<String>,
}

/// Errors are short codes: `rate_limited`, `busy`, `failed`, `bad_request`.
#[tauri::command]
pub async fn anilist_characters(action: CharacterAction) -> Result<Value, String> {
    match action {
        CharacterAction::ForTitle { id, media_type, anilist_id, title } => {
            for_title(&id, media_type, anilist_id, title).await
        }
        CharacterAction::Search { query } => search(&query).await,
        CharacterAction::ByIds { ids } => by_ids(ids).await,
    }
}

async fn for_title(
    id: &str,
    media_type: Option<String>,
    anilist_id: Option<u64>,
    title: Option<String>,
) -> Result<Value, String> {
    let known = match anilist_id.filter(|n| *n > 0) {
        Some(n) => Some(n),
        None => crate::anilist_list::resolve_public_one(id, media_type.as_deref()).await,
    };
    let data = match known {
        Some(n) => {
            let q = format!("query ($id: Int, $n: Int) {{ Media(id: $id, type: ANIME) {{ {MEDIA_FIELDS} }} }}");
            post(&q, json!({ "id": n, "n": PAGE }), "characters of a title").await?
        }
        None => {
            // No exact id: the best title match. A near miss (another season
            // of the same show) still has the right cast.
            let Some(t) = title.as_deref().map(str::trim).filter(|t| !t.is_empty()) else {
                return Ok(json!({ "anilistId": null, "title": null, "characters": [] }));
            };
            let t: String = t.chars().take(TITLE_MAX).collect();
            let q = format!(
                "query ($q: String, $n: Int) {{ Media(search: $q, type: ANIME, sort: [SEARCH_MATCH]) {{ {MEDIA_FIELDS} }} }}"
            );
            post(&q, json!({ "q": t, "n": PAGE }), "characters by title").await?
        }
    };
    let media = data.pointer("/data/Media").filter(|m| !m.is_null());
    let Some(media) = media else {
        return Ok(json!({ "anilistId": null, "title": null, "characters": [] }));
    };
    let chars = media
        .pointer("/characters/nodes")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|c| character(c, None)).collect::<Vec<_>>())
        .unwrap_or_default();
    Ok(json!({
        "anilistId": media.get("id").and_then(Value::as_u64),
        "title": media.pointer("/title/userPreferred").and_then(Value::as_str).map(|s| cap(s, TITLE_MAX)),
        "characters": chars,
    }))
}

async fn search(raw: &str) -> Result<Value, String> {
    let q = raw.trim();
    if q.chars().count() < 2 || q.chars().count() > SEARCH_MAX {
        return Err("bad_request".to_string());
    }
    let vars = json!({ "q": q, "n": PAGE, "t": SEARCH_TITLES, "tc": SEARCH_TITLE_CAST });
    let data = post(SEARCH_QUERY, vars, "character search").await?;
    Ok(shape_search(&data, q))
}

/// `{ characters, titles }` from a search answer. `characters`: name matches
/// with an anime. `titles`: each matching show's cast, minus anyone an earlier
/// show already listed (a show left with nobody is dropped), and `exact` when
/// one of its titles IS the query (letters and digits only, case ignored),
/// which the picker shows before the name matches.
fn shape_search(data: &Value, q: &str) -> Value {
    let chars: Vec<Character> = data
        .pointer("/data/chars/characters")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|c| {
                    // Anime only: a character from manga or novels alone has no anime node.
                    let anime = c.pointer("/media/nodes/0/title/userPreferred").and_then(Value::as_str)?;
                    character(c, Some(cap(anime, TITLE_MAX)))
                })
                .collect()
        })
        .unwrap_or_default();
    let want = squash(q);
    let is_exact = |m: &Value| {
        !want.is_empty()
            && ["userPreferred", "romaji", "english"].iter().any(|k| {
                m.pointer(&format!("/title/{k}")).and_then(Value::as_str).map(squash).as_deref() == Some(want.as_str())
            })
    };
    // The show whose title IS the query keeps its whole cast: it takes the
    // shared characters first, whatever AniList's order (a sequel ranked
    // above it would otherwise empty it).
    let mut shows: Vec<(&Value, bool)> = data
        .pointer("/data/shows/media")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|m| (m, is_exact(m)))
        .collect();
    shows.sort_by_key(|(_, exact)| !*exact);
    let mut seen = std::collections::HashSet::new();
    let mut titles = Vec::new();
    for (m, exact) in shows {
        let Some(title) = m.pointer("/title/userPreferred").and_then(Value::as_str) else { continue };
        let cast: Vec<Character> = m
            .pointer("/characters/nodes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|c| character(c, None))
            .filter(|c| seen.insert(c.id))
            .collect();
        if cast.is_empty() {
            continue;
        }
        titles.push(json!({
            "anilistId": m.get("id").and_then(Value::as_u64),
            "title": cap(title, TITLE_MAX),
            "exact": exact,
            "characters": cast,
        }));
    }
    json!({ "characters": chars, "titles": titles })
}

/// Lowercase letters and digits only: "BLEACH" and "Bleach!" compare equal.
fn squash(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

async fn by_ids(mut ids: Vec<u64>) -> Result<Value, String> {
    ids.retain(|n| *n > 0);
    ids.sort_unstable();
    ids.dedup();
    if ids.is_empty() || ids.len() > IDS_MAX {
        return Err("bad_request".to_string());
    }
    let n = ids.len();
    let data = post(BY_IDS_QUERY, json!({ "ids": ids, "n": n }), "characters by id").await?;
    let chars: Vec<Character> = data
        .pointer("/data/Page/characters")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|c| character(c, None)).collect())
        .unwrap_or_default();
    Ok(json!({ "characters": chars }))
}

/// A character row, or None when it has no id or no real picture.
fn character(c: &Value, anime: Option<String>) -> Option<Character> {
    let id = c.get("id").and_then(Value::as_u64).filter(|n| *n > 0)?;
    let image = clean_image(c.pointer("/image/medium").and_then(Value::as_str)?)?;
    let name = c.pointer("/name/userPreferred").and_then(Value::as_str).map(|s| cap(s, NAME_MAX)).unwrap_or_default();
    let large = c.pointer("/image/large").and_then(Value::as_str).and_then(clean_image);
    Some(Character { id, name, image, large, anime })
}

/// An address on AniList's character CDN, without a query, a fragment or
/// anything a URL could smuggle; AniList's "no picture" stand-in is none.
fn clean_image(url: &str) -> Option<String> {
    let url = url.trim();
    if url.len() > IMAGE_MAX || !url.starts_with(IMAGE_PREFIX) || url.ends_with(IMAGE_DEFAULT) {
        return None;
    }
    let rest = &url[IMAGE_PREFIX.len()..];
    let ok = !rest.is_empty()
        && !rest.contains("..")
        && rest.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '/' | '-' | '_' | '.'));
    ok.then(|| url.to_string())
}

fn cap(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

/// One paced public POST. Never sits out a 429 or a spent window.
async fn post(query: &str, variables: Value, what: &str) -> Result<Value, String> {
    let body = json!({ "query": query, "variables": variables });
    let resp = match al::post_public_paced_if(&body, None, al::PaceWait::NoPark).await {
        Ok(r) => r,
        Err(al::PublicPostError::Blocked) => {
            crate::devlog!(info, LOG, "{what}: AniList rate limit, not sent");
            return Err("rate_limited".to_string());
        }
        Err(al::PublicPostError::Busy) | Err(al::PublicPostError::Superseded) => {
            return Err("busy".to_string());
        }
        Err(al::PublicPostError::Http(e)) => {
            crate::devlog!(warn, LOG, "{what} request failed: {}", crate::stremio::reqwest_err_for_log(&e));
            return Err("failed".to_string());
        }
    };
    let status = resp.status().as_u16();
    if status == 429 {
        crate::devlog!(warn, LOG, "{what}: rate-limited");
        return Err("rate_limited".to_string());
    }
    // AniList answers a missing Media with 404 and a body naming the error.
    if status == 404 {
        return Ok(json!({ "data": null }));
    }
    if !resp.status().is_success() {
        crate::devlog!(warn, LOG, "{what}: HTTP {status}");
        return Err("failed".to_string());
    }
    match resp.json::<Value>().await {
        Ok(v) => {
            if v.get("errors").map(|e| !e.is_null()).unwrap_or(false) && v.pointer("/data").map(Value::is_null).unwrap_or(true) {
                crate::devlog!(warn, LOG, "{what}: AniList answered an error");
                return Err("failed".to_string());
            }
            Ok(v)
        }
        Err(e) => {
            crate::devlog!(warn, LOG, "{what} parse error: {}", crate::stremio::reqwest_err_for_log(&e));
            Err("failed".to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_must_be_anilist_character_cdn() {
        let ok = "https://s4.anilist.co/file/anilistcdn/character/medium/b40-abc123.png";
        assert_eq!(clean_image(ok).as_deref(), Some(ok));
        assert!(clean_image("https://s4.anilist.co/file/anilistcdn/character/medium/default.jpg").is_none());
        assert!(clean_image("https://evil.example/file/anilistcdn/character/medium/x.png").is_none());
        assert!(clean_image("https://s4.anilist.co/file/anilistcdn/character/medium/x.png?t=1").is_none());
        assert!(clean_image("https://s4.anilist.co/file/anilistcdn/character/../media/x.png").is_none());
        assert!(clean_image("https://s4.anilist.co/file/anilistcdn/media/anime/cover/x.png").is_none());
        assert!(clean_image("http://s4.anilist.co/file/anilistcdn/character/medium/x.png").is_none());
    }

    #[test]
    fn search_reads_title_casts_deduplicated() {
        let img = |n: u64| format!("https://s4.anilist.co/file/anilistcdn/character/medium/b{n}-x.png");
        let ch = |n: u64, name: &str| json!({ "id": n, "name": { "userPreferred": name }, "image": { "medium": img(n) } });
        let data = json!({ "data": {
            "chars": { "characters": [
                { "id": 9, "name": { "userPreferred": "Bleach Girl" }, "image": { "medium": img(9) },
                  "media": { "nodes": [{ "title": { "userPreferred": "Other Show" } }] } },
                { "id": 8, "name": { "userPreferred": "Manga Only" }, "image": { "medium": img(8) }, "media": { "nodes": [] } },
            ] },
            "shows": { "media": [
                { "id": 269, "title": { "userPreferred": "BLEACH", "romaji": "BLEACH", "english": "Bleach" },
                  "characters": { "nodes": [ch(1, "Ichigo"), ch(2, "Rukia")] } },
                { "id": 116674, "title": { "userPreferred": "BLEACH: Sennen Kessen-hen", "romaji": null, "english": null },
                  "characters": { "nodes": [ch(1, "Ichigo"), ch(3, "Yhwach")] } },
                { "id": 5, "title": { "userPreferred": "Recap", "romaji": null, "english": null },
                  "characters": { "nodes": [ch(2, "Rukia")] } },
            ] },
        } });
        let v = shape_search(&data, "bleach!");
        // A sequel ranked first still leaves the exact show its whole cast.
        let mut flipped = data.clone();
        flipped["data"]["shows"]["media"].as_array_mut().unwrap().swap(0, 1);
        let f = shape_search(&flipped, "bleach");
        assert_eq!(f["titles"][0]["anilistId"], json!(269));
        assert_eq!(f["titles"][0]["characters"].as_array().unwrap().len(), 2);
        let ids = |p: &str| v.pointer(p).and_then(Value::as_array).unwrap().iter().map(|c| c["id"].as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!(ids("/characters"), vec![9]);
        let titles = v["titles"].as_array().unwrap();
        assert_eq!(titles.len(), 2, "a show with only repeats is dropped");
        assert_eq!(titles[0]["exact"], json!(true));
        assert_eq!(titles[1]["exact"], json!(false));
        assert_eq!(ids("/titles/0/characters"), vec![1, 2]);
        assert_eq!(ids("/titles/1/characters"), vec![3]);
    }

    #[test]
    fn search_rows_need_an_anime() {
        let with = json!({ "id": 5, "name": { "userPreferred": "Frieren" },
            "image": { "medium": "https://s4.anilist.co/file/anilistcdn/character/medium/b5-x.png" } });
        assert_eq!(character(&with, None).map(|c| c.id), Some(5));
        let no_pic = json!({ "id": 6, "name": { "userPreferred": "X" }, "image": { "medium": null } });
        assert!(character(&no_pic, None).is_none());
    }

    #[test]
    fn large_picture_is_optional_and_checked() {
        let ok = json!({ "id": 7, "name": { "userPreferred": "A" }, "image": {
            "medium": "https://s4.anilist.co/file/anilistcdn/character/medium/b7.png",
            "large": "https://s4.anilist.co/file/anilistcdn/character/large/b7.png" } });
        assert_eq!(character(&ok, None).and_then(|c| c.large).as_deref(),
            Some("https://s4.anilist.co/file/anilistcdn/character/large/b7.png"));
        // Off the CDN: dropped, but the small picture still makes a row.
        let off = json!({ "id": 8, "name": { "userPreferred": "B" }, "image": {
            "medium": "https://s4.anilist.co/file/anilistcdn/character/medium/b8.png",
            "large": "https://example.com/b8.png" } });
        let c = character(&off, None).expect("row");
        assert!(c.large.is_none());
    }
}
