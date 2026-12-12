# AniList ratings, favourites, Queue to Planning, import, privacy, Simkl parity

Date 2026-12-02. Status: approved by the user (scope below), being built.

## Scope (the user's words, condensed)

1. Ratings sent from Aura to AniList (and Simkl).
2. Favourites toggled from Aura (AniList).
3. Queue to AniList Planning, AUTOMATIC (no new button), including everything already in the Queue.
4. The user's AniList status / progress / score / favourite on the Detail page, naming the season.
5. Manual "Import from AniList": Watching to Library, Planning to Queue.
6. startedAt stamped on the first episode.
7. Privacy: entries Aura creates can be private.
8. Simkl parity: ratings 1 to 10 and the watchlist (Queue to Plan to Watch).
9. The catalog hover panel shows the user's AniList status, score, favourite (read-only).
10. Every new surface cohesive with BOTH materials (Matte = `data-glass="frosted"`, Clear = `data-glass="liquid"`).

Not in scope: Simkl favourites (PRO-only beta), AniList `hiddenFromStatusLists` (a custom-list
feature, not privacy: it would hide Planning entries from the user's own Planning list), account-wide
`UpdateUser(disabledListActivity)` (changes an AniList account setting), card context-menu entries.

## Hard rules ("things to watch")

- **Only confident matches get written.** Title-level writes (score, favourite, plan, delete) resolve
  ONLY through exact sources: an `anilist:N` id, an AIOMetadata per-video `anilist_id` (all videos of
  the chosen season agree), `kitsu:` / `mal:` / `anidb:` via yuna.moe, or a Fribb row via the STRICT
  `anime_id_map::lookup_for_season`. NEVER a loose title search, never the SEQUEL walk. No match = no
  write, and the UI says "not matched", never guesses. The UI names the AniList entry it writes to (its
  title, which carries the season: "Sousou no Frieren 2nd Season").
  **Amended 2026-12-08** (`docs/superpowers/specs/2026-12-08-anilist-title-match-and-fix-match-design.md`):
  two more sources, both still exact or proven. (1) The user's "Fix match" pick (a synced per-title
  and season store, `anilist-matches`), applied as the ref's `anilistId`; precedence is AIOMetadata's
  season id > the pick > `anilist:` / yuna.moe / Fribb > the strict title match. (2) After a REAL miss
  (never a not-ready answer), a STRICT title match (`anilist_title_match.rs`): exactly ONE AniList
  candidate whose normalized title equals the Aura title AND whose start year, format and episode
  count all agree; never containment or similarity, and only for a movie or a one-season show at
  title level or season 1 (never a Fribb-split season, never season 0). It abstains rather than
  guesses; a title it cannot prove stays "Not matched", which opens the Fix match search.
- **Null vs omitted.** An AniList variable sent as JSON `null` CLEARS the field. Every mutation is
  built declaring ONLY the variables it sends (`save_entry` builder below). Never serialize a `None`.
- **Never demote.** Queue sync writes PLANNING only when the title has NO list entry. Simkl
  add-to-list MOVES an item, so it is sent only for items absent from the user's Simkl lists.
- **Deletes are narrow.** A Queue removal deletes the AniList entry only when Aura CREATED it (its
  entry id is recorded) AND its current status is still PLANNING; Simkl removal only when Aura added
  it AND its status is still `plantowatch`. Graduation (planned to in progress / watched) is never a
  delete.
- **ToggleFavourite is a toggle.** Decide from the freshest state there is (Aura's own CONFIRMED last
  toggle result for the title beats a read, see "Favourite read lag"); send the toggle only when it
  differs from the wanted state; send it with NO retry (a retried toggle flips back); take the outcome
  from the mutation's own payload, never from a re-read; an outcome nothing confirmed blocks any toggle
  of that title until a read can be trusted. Disable the heart when `isFavouriteBlocked`.
- **Score format.** Writes use `scoreRaw` (0 to 100; 0 clears). Reads use `score(format: POINT_100)`.
  Display converts to `Viewer.mediaListOptions.scoreFormat`.
- **Rate limits.** AniList is degraded to 30 req/min (90 normally) with a burst limiter. ONE process
  pacer in `graphql_post` shared by the scrobbler and every new call. Reads are cached (snapshot).
  Simkl: 1 POST/s (existing `send_paced`), 500 calls/day on free accounts: snapshot reads are gated
  on `/sync/activities`.
- **Errors never embed a reqwest Display or a URL** in strings returned to the frontend.
- **Unauthorized** (AniList 401, a GraphQL error status 401, or an "invalid token" message) clears the
  token through `scrobble_auth::clear_token_for("anilist", scope)` (raises the existing Reconnect
  notice). A 403 never does (2026-12-12): AniList answers every request with it while its API is
  switched off, so it is a failed request.
- **Settings sharability** evaluated for both new keys (below).

## Rust

### `scrobble_anilist.rs` changes

1. `graphql_post`:
   - A process-wide PACER before every send: a `tokio::sync::Mutex<PacerState>` holding the last
     send instant and the last `X-RateLimit-Remaining`. Spacing 700 ms; 2100 ms while the last
     remaining was under 15 (degraded mode / low budget). Read `X-RateLimit-Remaining` from every
     response.
   - Non-2xx other than 401/429/5xx: read the body, try to parse it as `GraphQLResp<Value>` and
     map through the same error classifier as a 200-with-errors (404 -> NotFound, 401 ->
     Unauthorized, 403 -> HttpStatus, 400 validation -> GraphQL(message)); fall back to HttpStatus. Today a 404
     `Media(id:)` comes back as HttpStatus(404) and every `Err(AnilistError::NotFound)` fallback in
     save_progress is dead.
   - `graphql_post_once`: the same, but NO retry of any kind (for ToggleFavourite). Share the code.
   - Make `graphql_post`, `AnilistError`, `parse_show_id`, `resolve_anilist_id_for_anime_prefix`
     `pub(crate)`.
2. A mutation BUILDER replacing `SAVE_MUTATION` / `SAVE_MUTATION_WITH_DATE`:
   ```rust
   #[derive(Default)]
   pub(crate) struct SaveArgs {
       pub status: Option<&'static str>,
       pub progress: Option<u32>,
       pub score_raw: Option<u32>,
       pub private: Option<bool>,
       pub started_at: Option<FuzzyDate>,
       pub completed_at: Option<FuzzyDate>,
   }
   pub(crate) async fn save_entry(token, media_id, &SaveArgs) -> Result<SavedEntry, AnilistError>
   ```
   It declares in the document and puts in `variables` only the Some fields; it returns
   `SavedEntry { id, status, progress, score100, private }` (selection
   `id status progress private score(format: POINT_100)`). Unit tests: the built document for each
   combination declares exactly the sent variables, and no variable is ever null.
3. `MEDIA_QUERY` and `SEARCH_QUERY`'s `mediaListEntry` add `startedAt { year month day }`;
   `MediaListEntry` gains `started_at: Option<FuzzyDateOut>` (a year Some means set).
4. `commit_progress`:
   - startedAt: when the entry has NO startedAt year AND (no entry or existing progress 0), send
     `startedAt` = today's UTC date on a live save (no chrono: a civil-from-days helper;
     `scrobble_simkl.rs` has `civil_from_days`, move it to a shared spot or copy it). On the History
     path (`completed_at` given) its played_at date is sent ONLY when the save is episode 1
     (`to_save == 1`, `start_date_for`): History pushes an entry's highest episode, newest first, so
     its date is the LAST watch, and a start date once set is never corrected; otherwise no
     startedAt is sent. This is "startedAt on the first episode".
   - Privacy: when the entry does not exist (`media_list_entry` None) and
     `settings::snapshot().anilist_private_entries` is true, send `private: true`. Never touch
     `private` on an existing entry.
   - Otherwise unchanged (clamp, AlreadyAhead, CURRENT / COMPLETED).

### `anime_id_map.rs` additions

- `pub fn rows_for_imdb(imdb: &str) -> Vec<AnimeIdRow>` (clone of the Vec, empty when absent).
- `AnimeIdRow` is unchanged (memory: the resident map stays small).
- `pub async fn reverse_lookup<R: Runtime>(app, anilist_ids: Vec<u64>) -> HashMap<u64, ReverseIds>`
  for the import only: reads the on-disk snapshot (`anime-id-map-v2.json`) on the BLOCKING pool,
  parses it with a reverse-row struct (`anilist_id, mal_id, kitsu_id, imdb_id, season{tvdb,tmdb},
  type`), keeps only rows whose anilist_id is requested, and drops the parse. Never resident.
  `ReverseIds { imdb: Option<String>, season: Option<u32> (tvdb, else tmdb), kitsu: Option<u64>,
  mal: Option<u64>, is_movie: bool }`. Snapshot missing -> empty map (the import then reports
  every entry with only `anilist:` / `mal:` fallbacks, see below).

### `settings.rs`

Three keys, serde defaults + the `Default` impl:
- `anilist_private_entries: bool`, default `false`.
- `anilist_queue_sync: bool`, default `true` (Queue to AniList Planning).
- `simkl_queue_sync: bool`, default `true` (Queue to Simkl Plan to Watch).
  (As built: one shared `scrobble_queue_sync` was split per service before release; no migration,
  it never shipped.)

### New module `src-tauri/src/anilist_list.rs` and ONE command

`#[tauri::command] pub async fn anilist_list(app, scope: String, action: AnilistAction) ->
Result<serde_json::Value, String>` with an internally tagged enum
(`#[serde(tag = "kind", rename_all = "camelCase")]`, fields camelCase via `rename_all` on each
variant's fields or `#[serde(rename_all = "camelCase")]`). Returns JSON shaped as below. Error
strings: `"not_connected"`, `"signed_out"` (after clearing the token), `"rate_limited"`,
`"failed"` (anything else; the detail goes to the devlog under `[anilist]`).

A title reference (frontend to Rust):
```ts
type TitleRef = {
  key: string;            // caller's opaque key, echoed back
  id: string;             // Stremio meta id: "tt123", "kitsu:46474", "mal:5114", "anilist:21", "anidb:4563"
  mediaType?: string;     // "movie" | "series" | "anime" | ... (movie disables season logic)
  season?: number | null; // the Detail page's selected season; null = title level
  anilistId?: number | null; // exact id from AIOMetadata videos (all videos of the season agree)
};
```

Resolution (`resolve_ref`, no AniList request; yuna.moe answers cached in a bounded in-memory map,
cap 512, LRU or clear-on-cap):
1. `anilistId` > 0 -> `[{ id, season }]`, exact.
2. `anilist:N` -> exact. `kitsu:` / `mal:` / `anidb:` -> yuna.moe, exact.
3. `tt...` with `season` Some(s) (series): `lookup_for_season(imdb, Some(s))`, exact or none.
4. `tt...` movie: the Fribb rows for that imdb: exactly ONE row -> it; else none.
5. `tt...` series with season None (title level, the hover card and the Queue): every MAIN row
   (is_main) of `rows_for_imdb`, each with its season (tvdb, else tmdb). One main row and no season
   tags is fine too. Zero main rows but exactly one row -> that row.
Result `Resolved { key, candidates: Vec<{ anilistId, season: Option<u32> }> }` (empty = no match).
A FAILED yuna.moe lookup (offline, timeout, non-2xx, bad body) is not a miss and is not cached: it
comes back like a Fribb map still loading (`notReady` from `resolve`, `"failed"` from `planSync`),
so it is asked again rather than recorded "not matched" (1 h) or "unmatched" (7 days).

Since 2026-12-08 (spec `2026-12-08-anilist-title-match-and-fix-match-design.md`): `anilistId` also
carries the user's Fix match pick; `TitleRef` gains optional title hints (`title`, `year`,
`episodes`), and a ref with hints whose answer is a real miss goes on to the strict title match
(`title_fallback`, one paced public search, at most 6 per call, a 60 s backoff after a failure; an
overflow or a failure is `notReady` from `resolve` and the outcome `deferred` from `planSync`, never a
miss). A title-match answer carries `via: "title"`. A new action `searchMedia { query, mediaKind }` is the
Fix match search.

Actions:

- `{ kind: "resolve", refs: TitleRef[] }` -> `{ results: [{ key, candidates }] }`.
- `{ kind: "snapshot" }` -> one call set per invocation, NOT cached in Rust (the frontend caches):
  1. `Viewer { id name mediaListOptions { scoreFormat } }`.
  2. `MediaListCollection(userId, type: ANIME, perChunk: 500, chunk: n, forceSingleCompletedList: true)`
     `{ hasNextChunk lists { isCustomList entries { id mediaId status progress private repeat
     score(format: POINT_100) startedAt { year } updatedAt media { episodes } } } }`, chunk 1, 2, ...
     while `hasNextChunk`, at most 40 chunks. Skip custom lists, dedupe by mediaId.
  3. `Viewer { favourites { anime(page: p, perPage: 25) { pageInfo { hasNextPage } nodes { id } } } }`,
     at most 40 pages.
  -> `{ viewer: { id, name, scoreFormat }, entries: [{ mediaId, entryId, status, progress, episodes,
     score100, private, started, updatedAt }], favourites: number[] }`.
- `{ kind: "media", anilistId }` -> one `Media(id, type: ANIME)` read for the Detail block:
  `{ id, title: string (english, else romaji, else native), format, episodes, season, seasonYear,
  status, isFavourite, isFavouriteBlocked, siteUrl, entry: null | { entryId, status, progress,
  score100, private, started } }`.
- `{ kind: "setScore", anilistId, scoreRaw (0..=100), statusIfNew: "COMPLETED" | "CURRENT" |
  "PLANNING" }`: read the entry (Media query); with an entry send `save_entry(score_raw)` only;
  with none send `status: statusIfNew, score_raw` plus `private: true` when the setting is on.
  `scoreRaw` 0 with no entry is a no-op. -> `{ entry: SavedEntry }` (or `{ entry: null }`).
  The read and the save run under `list_write_lock`, and the create is guarded (`WriteCheck`
  since the read), so a scrobble or History save that lands first is never demoted by
  `statusIfNew`; on `Superseded` it reads once more and sends the score alone if an entry is there.
- `{ kind: "setFavourite", anilistId, want: bool }`: a per-process async Mutex serializes favourite
  writes. First the title's live mark in `fav_recent` (`fav_start`): `Known(want)` -> `{ isFavourite:
  want }`, nothing sent; `Unknown(Some(want))` -> `{ isFavourite: want, warning: "uncertain" }`,
  nothing sent; any other `Unknown` -> Err("unconfirmed"), nothing sent. Then read `isFavourite,
  isFavouriteBlocked` (one request; no `pageInfo.total`, which AniList documents as inaccurate,
  never for logic); blocked ->
  Err("blocked"). The current state is the `Known` mark's state when there is one younger than
  90 s, else the read (an older mark the read disagrees with is dropped);
  equal to `want` -> return it; else `ToggleFavourite(animeId)` through `graphql_post_once` (one
  send, no retry, the 2xx body answered whole as `RawAnswer` so `data` beside `errors[]` is kept),
  its payload selecting aliased pages
  `p<n>: anime(page: n, perPage: 25) { pageInfo { hasNextPage } nodes { id } }` (`toggle_pages`:
  pages 1 to 12 in both directions, 300 ids, one request either way; a removal can only be
  confirmed by pages covering the whole list from page 1, and an add lands at the list's end. Only
  a list KNOWN to run past them, by the last snapshot's count, which follows `hasNextPage`
  (`fav_lens`, one per account, capped at 8), gets 12 pages through the one past the page an add
  lands on; review 2026-12-04: a `total` under 25 on a list of 60 had every toggle come back
  uncertain and locked the heart for 2 min). `toggle_outcome` decides, with `payload_membership` (on any page
  -> true; absent from pages that cover the whole list -> false; else unknown):
  - the payload shows `want` -> `Known(want)`, `{ isFavourite: want }`;
  - the mutation ran but the payload shows the OTHER state, or nothing conclusive (a list past the
    pages read, a page that failed beside it, an unreadable payload) -> `Unknown(Some(shown or
    want))`, `{ isFavourite: shown or want, warning: "uncertain" }`. Never "confirmed the other
    way": a stale starting state and a lagging payload give the same answer;
  - refused before any change (`toggle_error_may_have_landed` false: Unauthorized, NotFound,
    RateLimited incl. the pacer's block, a 4xx body, Superseded; or a 200 with no payload whose
    error is Unauthorized / NotFound / RateLimited) -> the mark is left alone, the usual error code;
  - may have landed (a timeout or reset, a lost or unreadable body, a 5xx, a 200 with no payload
    and any other error or none) -> without a live mark, one read: it already shows `want` ->
    `Unknown(Some(want))`, `{ isFavourite: want, warning: "uncertain" }`; otherwise (or with a
    mark, where a read could be the cache from before Aura's last toggle) -> `Unknown(from)`, the
    confirmed state Aura last reported when there is one (the frontend rolls back to it, and the
    reads, still inside the lag behind that earlier toggle, stay held at it), else `Unknown(None)`;
    Err("unconfirmed").
- `{ kind: "planSync", add: TitleRef[], remove: [{ key, anilistId, entryId }] }`:
  - add: resolve each ref; candidates other than exactly one -> `"unmatched"` (for a title-level tt
    series with several main rows, take the row with the LOWEST season: planning a series is its
    first season). Batch-read with `Page(perPage: 50) { media(id_in: $ids, type: ANIME) { id
    mediaListEntry { id status } } }`. No entry -> `save_entry(status PLANNING, private when the
    setting is on)` -> `"created"` with `entryId`; existing entry -> `"exists"` with its status.
  - remove: re-read `Media(id) { mediaListEntry { id status } }`; only when the entry id equals
    `entryId` AND status is PLANNING -> `DeleteMediaListEntry(id: entryId)` -> `"deleted"`; else
    `"kept"`.
  - Freshness: a create or delete decided on a read older than `PLAN_READ_FRESH` (30 s) re-reads
    first, and the age is tested AGAIN at send time (`WriteCheck::max_age`, after the pacer wait),
    so a 429 park cannot stretch the window. An aged-out create re-reads and retries once; an
    aged-out delete answers `"failed"` (never `"kept"`, which drops listSync's record).
  - Returns `{ results: [{ key, outcome: "created"|"exists"|"unmatched"|"deleted"|"kept"|"failed",
    anilistId?, entryId?, status? }] }`. A rate limit after the pacer's own retries stops the batch:
    the rest come back `"failed"` and the call's result carries `rateLimited: true`. Unauthorized
    aborts with Err("signed_out").
  - At most 50 add + 50 remove per call (Err("too_many") beyond).
- `{ kind: "importLists" }`: Viewer id, then MediaListCollection with `status_in: [CURRENT,
  PLANNING]`, entries `{ mediaId status progress media { idMal format episodes seasonYear title {
  english romaji } coverImage { large } genres } }` (chunked as above). Then
  `anime_id_map::reverse_lookup` for every mediaId. -> `{ entries: [{ anilistId, status, progress,
  title, year, format, poster, genres, ids: { imdb?, season?, movie?, kitsu?, mal? } }] }`
  (`movie` is the Fribb row's `is_movie`, sent with `imdb`, so the import's movie-row guard can
  refuse a parent series' tt on a MOVIE entry). Rust does NOT write anything.

Every action: `scrobble_auth::read_token_for("anilist", &scope)` None -> Err("not_connected").
Logs under the devlog label `anilist` (add it to `.claude/rules/conventions.md`'s label list):
counts and ids only.

### Simkl (`scrobble_simkl.rs`) and ONE command `simkl_list`

`#[tauri::command] pub async fn simkl_list(scope: String, action: SimklAction) -> Result<Value,
String>`, tagged like `anilist_list`. Errors: `"not_configured"`, `"not_connected"`,
`"signed_out"`, `"quota"`, `"failed"`.

- Generalize the write path: `post_history` / `post_history_retrying` / `write_authed` take a
  `path: &'static str` (HISTORY_PATH today; add `RATINGS_PATH = "/sync/ratings"`,
  `RATINGS_REMOVE_PATH = "/sync/ratings/remove"`, `ADD_TO_LIST_PATH = "/sync/add-to-list"`,
  `HISTORY_REMOVE_PATH = "/sync/history/remove"`). `HistoryReply` parsing stays for history; the new
  paths return the raw JSON `Value` for their own checks (add a variant or return the raw body).
  Log lines name the path constant, never a URL.
- A per-scope list SNAPSHOT (one entry per scope, at most 2 scopes, oldest evicted):
  `GET /sync/activities` (read `all`), and only when `all` moved since the cached snapshot,
  `GET /sync/all-items/?extended=ids_only` (verify the extended value against the Simkl docs in
  the session scratchpad `simkl/`; it must return each item's status, user_rating and external ids)
  -> `Vec<SimklItem { kind: movie|show|anime, status, user_rating: Option<u8>, ids: Map<String,
  Value> } >`. Ids normalised to strings for comparison. GETs go through a GET helper that applies
  the same auth / refresh handling and the 10 GET/s limit (a simple 120 ms spacing is enough).
- Actions:
  - `{ kind: "status", items: [{ key, ids }] }` -> `{ results: [{ key, status?, rating? }] }` from
    the snapshot (matching ANY shared id key/value: imdb, anilist, mal, kitsu, anidb, tmdb).
  - `{ kind: "rate", item: { kind: "movie"|"show"|"anime", ids }, rating: 0..=10 }`: 0 ->
    `/sync/ratings/remove`; 1..=10 -> `/sync/ratings` with `rated_at` now (UTC ISO). Validate the
    range client side; after the 201 check `not_found` (a not_found or an out-of-range is an Err
    `"not_found"`). Anime goes in `shows` for remove (per the docs) and `anime` for add. Invalidate
    the snapshot (force the next read past the activities gate).
  - `{ kind: "planSync", add: [{ key, kind, title?, year?, ids }], remove: [{ key, kind, ids }] }`:
    add only items NOT in the snapshot (any status) in ONE `/sync/add-to-list` POST (chunks of 50)
    with `to: "plantowatch"` per item; check `added` (and that `to` came back plantowatch) and
    `not_found` per item -> `"created" | "exists" | "unmatched" | "failed"`. remove only items whose
    snapshot status is `plantowatch`, via `/sync/history/remove` with ids only (no seasons) ->
    `"deleted" | "kept"`. Invalidate the snapshot after any write. As built: `remove` rows may carry
    `simkl` (the created Simkl id, matched alone) and the action an `account`; removals run only when
    it equals the connected account's `account_key`, which every reply returns as `account`; result
    rows carry `simkl`. An add with no answer (a timeout) or a give-up after a 5xx is re-checked once
    (never re-sent), so one that landed comes back "created".

### Simkl links and explicit adds (2026-12-06)

- **Links.** Simkl's API rules ("Link back to Simkl", api.simkl.org/api-rules) give an item's page
  as `https://simkl.com/{movies|tv|anime}/{simkl_id}/{slug}` (slug optional: a bare id 301s to the
  slugged URL, and the URL then ends in `/`). The snapshot rows now keep `slug` (out of `ids`, which
  rows are matched on), and a `detail: true` status row carries `url`: the matched row's page; for a
  title on no list, its page when the `/search/id` cache already named exactly one Simkl id, else
  `https://api.simkl.com/redirect?to=simkl&<one id>&client_id&app-name&app-version`
  (api.simkl.org/api-reference/redirect: a passive 301 to the item's page, no token; the id is the
  one a lookup would send, anime ids first for an anime, the season-scoped ids for a split season).
  Aura never fetches it (Simkl blocks clients that resolve ids in bulk through `/redirect`): the
  user's click opens it. No `url` for an unresolved or not-ready season; the frontend falls back to
  a simkl.com search for the title (`simklLinkFor`).
- **Explicit add.** `{ kind: "add", item: { kind, ids, season?, episode? }, status }` (status one of
  plantowatch / watching / completed / hold / dropped; a movie refuses watching and hold, per
  Simkl's list statuses). Resolved like the Detail row (`season_scope`), the ONE id a lookup would
  send (or the Simkl id), checked against a snapshot within `WRITE_FRESH`: a title on a list answers
  `{ outcome: "exists", status }` and nothing is sent (add-to-list MOVES). Otherwise one
  `/sync/add-to-list` with `to` per item; the echo patches the snapshot. Errors `invalid_status`,
  `unmatched` (incl. Simkl's not_found), `not_ready`.
- **AniList explicit add.** `{ kind: "addEntry", anilistId, status }` (any of the six
  `MediaListStatus`). Read and guarded create under the list write lock; an existing entry answers
  `{ outcome: "exists" }` and is never touched. Sends `status` and, when "Keep new AniList entries
  private" is on, `private: true`; nothing else.
- **Ownership.** Neither add is Queue-owned: no listSync record is written, and the
  `aura:list-entry-added` event (`LIST_ENTRY_ADDED_EVENT`) makes listSync strip `created` from any
  record naming the same AniList media id / Simkl id.
- **Rating an unlisted title (as built).** AniList: `setScore` creates the entry with `statusIfNew`
  (COMPLETED / CURRENT / PLANNING) when there is none, so rating needs no add. Simkl: the Detail
  row rates only a listed row (`rateSimklTitle` needs `row.status`), because a rating of a title on
  no list is filed by Simkl on a list of its own choosing; the add comes first.

### Registration

`lib.rs` `generate_handler!` gains `anilist_list::anilist_list` and `scrobble_simkl::simkl_list`;
`permissions/player.toml` adds both names to the existing `allow-scrobble-auth` set (already in
`capabilities/default.json`, so nothing there). Declare `mod anilist_list;` in lib.rs.

### Rust tests (`cargo test --lib`)

- `save_entry` document builder: declared variables == sent keys, no nulls, each combination.
- `graphql_post` error classification from a body (404 / 401 / 400 validation / garbage).
- `resolve_ref` against an installed test Fribb snapshot (the existing `#[cfg(test)]` installer):
  season strict, movie single row, title-level main rows, unmatched.
- Simkl snapshot matching (`status`): id equality across string/number forms.
- civil date helper.

## Frontend

### Settings (TS types + sync)

- Add `anilist_private_entries`, `anilist_queue_sync` and `simkl_queue_sync` to the TS `BackendSettings` interface
  (SettingsView).
- Both PORTABLE (`PORTABLE_BACKEND_FIELDS`, settingsTransfer.ts) and cloud-synced (they are
  account-behaviour preferences, not machine-local: do NOT add them to `MACHINE_LOCAL_BACKEND_KEYS`).
- `backendSettings.ts` (line ~70) and `sync.ts` `applyBackendSettings` (~703): dispatch
  `aura:scrobble-settings-changed` for these keys too.
- `scrobbleConn.ts` snapshot gains `anilistQueueSync`, `simklQueueSync` and `privateEntries` (booleans, (read from
  `get_settings` with the defaults above when absent), compared in `commit`. Export a non-React getter
  `getScrobbleConnections()` and `subscribeScrobbleConnections(cb)` if not already there.

### `src/anilistStore.ts` (new, data only)

- `type ScoreFormat = "POINT_100" | "POINT_10_DECIMAL" | "POINT_10" | "POINT_5" | "POINT_3"`.
- Snapshot cache: ONE entry (the current scope), TTL 10 min, refetched on demand
  (`ensureAnilistSnapshot()`), single in-flight promise, dropped on scope change or sign-out
  (`aura:scrobble-auth-changed`, `scrobble-signed-out`). Indexed as `Map<mediaId, Entry>` +
  `Set<favouriteId>`. A failed fetch keeps the previous snapshot and backs off 2 min.
- Resolve cache: `Map<refKey, candidates>` capped at 600 (evict oldest), TTL 1 h; batched: calls
  within 50 ms are joined into one `resolve` action.
- `useAnilistTitle(ref | null)`: a `useSyncExternalStore`-based hook returning
  `{ state: "off"|"loading"|"unmatched"|"ready", entry, favourite, candidates, scoreFormat }`
  where, for several candidates (title-level series), the shown entry is the candidate with the most
  recent `updatedAt` present in the list, plus its season for a label.
- `useAnilistMedia(anilistId | null)`: the Detail block's `media` read, cached per id (LRU 50, TTL
  3 min).
- Writes: `setAnilistScore(anilistId, scoreRaw, statusIfNew)` and `setAnilistFavourite(anilistId,
  want)`: optimistic update of the snapshot + media caches, rollback on error, `showAppToast` danger
  on failure naming the title (`Could not save your score for "<title>"`), never the error text.
  `signed_out` -> no extra toast (the Reconnect notice handles it).
- Score helpers (pure, node-checked with hand-written cases):
  `rawToFormat(raw, fmt)`, `formatToRaw(value, fmt)`, `formatScore(raw, fmt): string`
  (POINT_100 "85", DECIMAL "8.5", POINT_10 "9", POINT_5 "4 stars" shown as stars in UI, POINT_3
  smiley names), `simklFromRaw(raw)` = clamp(round(raw / 10), 1, 10), 0 -> 0.
  POINT_5 n -> 20n; POINT_3 1/2/3 -> 35/60/85; POINT_10 n -> 10n; DECIMAL v -> round(10v); reading
  back: POINT_5 round(raw/20), POINT_3 raw>=61 ? 3 : raw>=36 ? 2 : raw>0 ? 1 : 0, POINT_10
  round(raw/10), DECIMAL round(raw)/10.

### `src/listSync.ts` (new): Queue to AniList Planning and Simkl Plan to Watch

- Started once from App.tsx (`startListSync()`, returns a cleanup), like the other module-level
  stores.
- Runs per service: AniList when connected and `anilistQueueSync` on, Simkl when connected and
  `simklQueueSync` on (a service whose switch is off is neither added to nor removed from), the scope known, and the manual-watched
  store hydrated for that scope. Triggers: `onManualWatchedChange`, connection / settings changes,
  start-up (after 8 s), and a retry timer. Debounced 4 s. One run at a time; a trigger during a run
  schedules one more pass.
- Persisted per scope and per service: `aura:list-sync:v1:<scope>` =
  `{ anilist: { [auraId]: { aid?: number, eid?: number, created?: true, t: number, miss?: true } },
     simkl: { [auraId]: { created?: true, t: number, miss?: true, k?, s?: string } },
     sa?: string, gone?: { [auraId]: t } }`, capped at 3000 ids per service (oldest `t` evicted).
  Device-local, never synced (each device re-derives it; a second device finds the entries "exists"
  and records them as not created, so only the creating device deletes). Only the two most recently
  used scopes keep a record (the scope rotates with every Stremio sign-in).
  - Simkl ownership: `s` is the Simkl id the add created or found (each planSync row reports
    `simkl`); a removal sends only `{ key, simkl: s }` and Rust matches the snapshot by that id
    (absent = gone). `sa` is the Simkl account the records were made under (`account` in every
    planSync reply, an opaque hash of the grant); the request carries it, Rust answers removals made
    for another account "kept" without a write, and a reply naming another account wipes the Simkl
    records. After a Simkl reconnect while running, the next pass makes one planSync call even with
    nothing to send, so a new account's reply wipes the old records before they hold back its adds. Two adds that resolve to one Simkl id are sent once (the other is "exists"); a removal
    whose Simkl id another queued title still holds hands `created` to that title instead.
  - `gone`: an entry this device deleted is not re-created for 30 days when its title reappears
    through a cloud pull (the manual-state merge is a union); a local re-queue clears it.
- Each pass: `planned = getPlannedQueue()`.
  - adds = planned ids not in the record (and `miss` ones older than 7 days, retried).
  - removes = record ids no longer planned. For each: if `getManualWatchedState(id)` is non-null
    (watched / in progress) or the library shows progress for it -> just forget it (graduation).
    Library progress is read while the row is still there (a Library removal drops it): each pass
    for queued titles, the moment a title leaves the Queue (`onWatchedSync`), and just before the
    bulk auto-remove sweep drops its rows (`graduateListSync`, since its marks clear only after the
    write); any of them strips `created`.
    Otherwise, when `created`, ask the service to delete (AniList needs `aid` + `eid`), then forget.
  - AniList: batches of 25 through `anilist_list` `planSync`; title refs `{ key: id, id, mediaType
    from peekCachedDetailById when known, season: null }`. `unmatched` -> record `miss` (non-anime tt
    ids land here, quietly). `created` -> record created + aid + eid. `exists` -> record aid.
  - Simkl: needs each item's kind: from `peekCachedDetailById(id)` (`movie` -> movie; an anime id
    prefix or an anime meta -> anime; else show). Items with no cached meta and a `tt` id wait for a
    later pass (do not fetch metas from here). ids: `imdb` for tt, `kitsu` / `mal` / `anilist` /
    `anidb` from the prefix.
  - `rate_limited` -> stop, retry in 2 min. `signed_out` / `not_connected` -> stop for that service.
  - Never toasts on success; logs through `console.debug` sparingly. A pass that created entries
    calls the store's snapshot invalidation so the Detail block reflects it.
- Planned items imported from AniList are recorded as `exists` on the next pass (no write).

### `src/anilistImport.ts` (new)

`runAnilistImport()`, module-level job with a `useSyncExternalStore` store (`useAnilistImport()`:
`{ phase: "idle"|"reading"|"confirm"|"writing"|"done"|"error", counts, unmatched: string[],
error?: string }`), one run at a time:
1. `anilist_list` `importLists`.
2. Map each entry to an Aura id: `ids.imdb` (series: the tt root; seasons collapse into one) else
   `kitsu:N` else `mal:N`; none -> unmatched (listed by title).
3. Skip what Aura already has: for Watching, any of the entry's candidate ids (tt, `kitsu:N`,
   `mal:N`, `anilist:N`) present in the Library (non-removed, non-temp); for Planning, present in the
   Queue, watched / in progress (manual state), or in the Library with progress.
4. Ask with `askConfirm` (accent tone): title "Import from AniList?", points that state exactly what
   happens: "Adds N titles from Watching to your Library", "Adds M titles from Planning to your
   Queue", "K titles have no match in Aura and are skipped" (only when K > 0), "Library additions
   are saved to your Stremio account, so other Stremio apps show them too". Nothing to add -> a
   toast "Your AniList lists are already in Aura" and stop.
5. Library: ONE `library_put` with every change built like `libraryActions.ts` `buildChange`
   (`removed: false, temp: false`, `type`: MOVIE format -> "movie" else "series", name = the
   AniList English title else romaji, poster = AniList cover, year, `state.genres` from AniList so
   anime detection works), then dispatch `aura:library-changed`. Queue: `setManualWatchedMany`
   with state `"planned"` for the planning ids.
6. Result: toast success "Imported N to Library and M to Queue" (danger when the library write
   failed), and the store keeps the counts and unmatched titles for the Settings row to show inline.

### UI

All of it in BOTH materials through the shared classes. Never a material branch in TSX.

**Settings > Scrobbling** (SettingsView, below the two ScrobbleAuthRows and the auto-scrobble
toggle, each row with `data-settings-row` / `-label` / `-description`):
- As built: each service's rows are nested under its ScrobbleAuthRow (`AttachedSettings`); "Scrobble
  automatically" stays at section level.
- `SettingToggle` "Send Queue to AniList Planning" (`anilist_queue_sync`, under AniList) and "Send
  Queue to Simkl Plan to Watch" (`simkl_queue_sync`, under Simkl): "Titles you add to your Queue go
  to your AniList Planning list (anime only) / your Simkl Plan to Watch list. Entries already on that
  list are left as they are, and removing a title from the Queue removes only an entry Aura added
  that you have not started." Each disabled (not hidden) when its service is not connected.
- `SettingToggle` "Keep new AniList entries private" (`anilist_private_entries`): "Entries Aura
  creates on AniList (from watching, rating or your Queue) are private: only you can see them and
  they post no activity. Existing entries are not changed." Disabled when AniList is not connected.
- Action row "Import from AniList": `.aura-glass-flat.aura-glass-press` button "Import" (disabled
  while running, `aria-busy`), description "Adds your AniList Watching list to your Library and
  your Planning list to your Queue. Titles Aura cannot match are listed, never guessed." Inline
  result under the row as content text (white 0.55 or brighter, mono tabular counts; the unmatched
  titles in a short wrapped list, at most 12 then "and N more"). Disabled when AniList is not
  connected.
- Write through `patchBackendSettings`.

**Detail page "Your AniList" block** (`src/AnilistDetailBlock.tsx`). SUPERSEDED placement
(2026-12-03, the user's call): it is now `AnilistHeroDock`, one glass capsule in the hero ACTION ROW
beside In Library / Add to Queue / Watch Trailer (`.aura-al-dock`, glass-anilist.css; see
`.claude/rules/frontend-ui.md` "ANILIST HERO DOCK"), no longer in the HUD Overview's right column.
Superseded again on 2026-12-04: the dock is the hero meta plate's SECOND TIER (under the title facts,
no glass of its own), and a Simkl row (`SimklHeroRow`, `src/simklStore.ts`) is the third for ANY
title when Simkl is connected: status chip, EP when Simkl reports a count, SCORE 1 to 10 through the
ScorePicker's Simkl-only mode, no heart; a title on no Simkl list shows "Not on list" and no score
(Simkl's `/sync/ratings` would auto-file it), and a rating names the listed row's own Simkl id. Each
row is absent while its service is disconnected (see frontend-ui.md "SIMKL HERO ROW"). The
ref, states, score and favourite rules below still hold; the "CONTENT inside the Detail panel" layout
does not. Original placement, for history: mounted in DetailView's
Overview right column after ProgressBlock, only when AniList is connected and `isAnimeDetail`:
- CONTENT inside the existing Detail panel: a `HudSectionLabel`-style label "Your AniList", plain
  rows, never a nested glass card. Text white 0.55 or brighter.
- Ref: the meta id, `mediaType`, `season: selectedSeason` (series), `anilistId` = the shared
  `anilist_id` of the selected season's videos when they all agree.
- States: loading (a one-line skeleton, the panel's own skeleton style), unmatched ("This season is
  not matched to an AniList entry", muted, no controls), ready.
- Ready shows: the AniList entry title (names the season) as a small link-styled line (opens
  `siteUrl` through the existing external-open helper), a status chip (`.aura-detail-count`, the
  accented one `.is-accent` for Watching) with progress `5 / 12`, the score in the user's format
  (or "Not rated"), a "Rate" button (`.aura-glass-flat.aura-glass-press`, small) opening the score
  picker, and a favourite heart button (`.aura-glass-flat.aura-glass-press`, `aria-pressed`,
  `aria-label` "Favourite on AniList" / "Remove from AniList favourites"), the heart filled in
  `--ln-accent-mark` when on; the glyph alone does a bouncy-spring scale on toggle (WAAPI, skipped
  under reduced motion); disabled with a title tooltip when `isFavouriteBlocked`. "Private" shown as
  a small muted lock + word when the entry is private.
- When no entry exists yet: "Not on your list" and the Rate button still works (the picker says
  "Adds it to your list as Completed" / "Watching" / "Planning", whichever `statusIfNew` is:
  Completed when Aura shows the title fully watched, Watching with any progress, else Completed).

**Score picker** (`src/ScorePicker.tsx`, reusable): `.aura-float-glass` popover portalled to
`document.body`, grown from the trigger (`.aura-glass-pop-in`, `--lg-origin` at the trigger side,
`usePopPresence`), closes on Escape (window capture listener, stopPropagation), outside pointerdown
(except `[data-aura-context-menu]`, `[data-perf-monitor]`), wheel elsewhere, and the Detail page's
`closing`; focus returns to the trigger. Controls by format:
- POINT_100 / POINT_10_DECIMAL: a slider (`role="slider"`, `aria-valuenow`, arrows, Shift x10, Home
  / End, PageUp / PageDown; DECIMAL step 0.5) with the value shown large in mono, previewing while
  dragging without a React render per move where practical, committing on release / key up / Enter.
- POINT_10 and Simkl-only: a wrapping grid of `.aura-glass-flat.aura-filter-chip` buttons 1 to 10,
  `aria-pressed`.
- POINT_5: five star buttons (chips with a star glyph), POINT_3: three smiley chips.
- A neutral "Clear" `.aura-glass-flat` button when a score exists; a line naming the target(s):
  "Saved to AniList" + " and Simkl" when Simkl is connected AND the entry stands for the whole Simkl
  item (a movie; an `anilist:` / `kitsu:` / `mal:` / `anidb:` root at title level or season 1; any
  other series root, `tt` or `tmdb:`, only with one main season naming at most one AniList id:
  `scoreMirrorsWholeTitle`). Simkl keeps one
  rating per title, so a per-season score (or its Clear) never touches it, and the Simkl write is sent
  only after the AniList one succeeds.
- Selection in Liquid follows the rule: brighter raised face, accent on label and icon only (the
  existing `.aura-filter-chip[aria-pressed=true]` styles already do this; do not add rings).

**2026-12-04 revision (favourite, alignment, seasons, parts).** Supersedes the heart button and the
`S2` tag above where they differ:
- The favourite moved INTO the score picker (AniList mode only): a "Favourite" row, a `role="switch"`
  button (heart glyph, state text, decorative `ToggleSwitch`), same optimistic write and rollback,
  same `isFavouriteBlocked` note, reachable by Tab after the score controls. The dock has no heart
  segment; a favourited entry shows a small filled heart badge beside its score.
- The AniList and Simkl rows share one grid (`.aura-al-tier`, CSS subgrid): logo, status, EP, tag and
  SCORE columns line up; a missing cell collapses its column, so one row alone centres.
- `simkl_list { kind: "status" }` items take optional `season` / `episode`. For an anime series Rust
  matches the season's cour by its exact AniList / MAL ids (Fribb), because Simkl keeps one anime row
  per cour with the IMDb id on one of them; an exact AniList id from the frontend wins; a show Fribb
  maps as one entry keeps the title-row match; otherwise the result is `unresolved` ("Not matched").
  Detail results also carry `parts`. New verb `{ kind: "seasons", simkl }` returns
  `[{ number, watched, total, aired }]` from POST `/sync/watched?extended=counters` (cached per account
  + Simkl id while the activities `all` stamp holds, 24 entries): a non-anime show keeps its show-level
  status and score and shows the SELECTED season's EP.
- Split seasons: `anilist_list { kind: "resolve" }` returns `parts: [{ offset, anilistId, malId }]`
  (sorted by offset, at least 2) for a season Fribb splits into parts, and every candidate a `part`
  number. The part auto-follows the episode in focus; the tag reads "S2 · Part 2" and toggles (2 parts)
  or opens the picker's Part switch (more); the picker's Part switch is a `SegmentedControl` for 2
  parts and an in-panel listbox for more. A pick re-targets both rows (AniList by the part's exact id,
  Simkl with episode = offset + 1), is held in memory only (50 entries, per title + season) and is
  cleared on a season change. `planTarget` picks Part 1 when every lowest-season candidate is a part.
  The hover panel's tag reads "S2 · P2" for a part.

**Hover panel** (`CatalogHoverCard.tsx` PanelContent, after the ratings chips, before Tags):
read-only, one line, only when AniList is connected and the title is anime: a small mono label
"AniList" then the status word (Watching / Planning / Completed / Paused / Dropped / Rewatching),
`progress / total` when watching, the score in the user's format when set, a filled heart when
favourite, a season tag ("S2") when the shown entry is one of several seasons. Text white 0.55 or
brighter (the hover card has no CSS floor). Nothing when the title is not on the list (no "Not on
list" noise) or unmatched. Data: `useAnilistTitle` with season null; the snapshot is fetched once and
the resolve is local, so a hover costs no AniList request. Gate on `detailReady` and include it in
the card's `settled` / ShownContent accounting so the card does not grow late (follow the ratings
pattern: answered key ref, grace).

## Docs to update after the build

- `.claude/rules/conventions.md`: the `anilist` devlog label; the two Settings rows.
- `docs/agents/codebase-map.md`: `anilist_list.rs`, `anilistStore.ts`, `listSync.ts`,
  `anilistImport.ts`, `ScorePicker.tsx`, `AnilistDetailBlock.tsx`.
- `.claude/rules/caching.md`: the AniList snapshot (frontend, 10 min, one scope), the resolve cache
  (600, 1 h), the Simkl list snapshot (Rust, 2 scopes, activities-gated), `aura:list-sync:v1:<scope>`
  (device-local, 3000 per service).
- CLAUDE.md "Frontend rules": one line that every new surface is checked in both materials.

### Favourite read lag (2026-12-04)

Symptom: the favourite switch turned itself back off a few seconds after it was turned on. The
devlog showed `setFavourite: anilist_id=... now false` on every attempt, i.e. the read before the
toggle said "not a favourite", `ToggleFavourite` answered 200 with no `errors`, and the re-read
right after still said `isFavourite: false`. Cause: AniList serves `Media.isFavourite` from a cache
that lags a toggle (reported at 15 s or more by a third-party client; one attempt here was retried
25 s later and the pre-read still showed the old state). It is origin-side: the HTTP response is
`cache-control: no-cache, private`, `cf-cache-status: DYNAMIC`. Consequences of trusting the reads:

1. The re-read reported the OLD state, so Aura showed "off" although AniList now had it on.
2. A second click inside the lag read the old state again and sent the toggle the WRONG way,
   undoing the first (the user's 19:09:11 / 19:09:36 attempts on 166873).
3. A later snapshot or Media read inside the lag could re-apply the old state.

Rules:

- The toggle's own payload is the outcome (the mutation reads the user's favourites after the
  change). A read inside the lag window decides nothing.
- Only a payload that shows the state ASKED FOR confirms a toggle. That outcome per (AniList Viewer
  id, AniList id) is kept (by the account, not the grant, so a reconnect to the same account or a
  second scope signed in to it keeps the marks; a grant hash maps to its Viewer id in a cache of 8) as `FavMark::Known` for `FAV_RECENT_TTL` (2 min) and beats a read for the
  snapshot's `favourites` and for the Media read's `isFavourite`. It decides the next toggle's
  direction only for `FAV_DIRECTION_TTL` (90 s, well above the 25 s lag seen); past that a read
  that disagrees wins and drops the mark (review 2026-12-04: with a 10 min mark, a title removed on
  the AniList site and then removed again in Aura was toggled from the stale mark and ADDED back).
  The remaining cost: a change made on the AniList site to the SAME title within 2 minutes of an
  Aura toggle shows only once the window ends.
- Unknown stays unknown, and never picks a direction. A toggle that may have landed but that
  nothing confirmed (review 2026-12-04: a payload showing the other state is the exact signature
  of a lagging payload too; a timeout, a lost body or a 5xx can follow a landed mutation; a 200
  can carry `errors[]` beside the payload) is kept as `FavMark::Unknown` for `FAV_UNKNOWN_TTL`
  (2 min, well past the 25 s lag seen) and NO toggle of that title is sent meanwhile
  (Err("unconfirmed"); the frontend toasts "AniList has not confirmed ... Check it on AniList, or
  try again in a couple of minutes"). The state Aura reported, if it reported one, holds the reads
  for that window; `Unknown(None)` lets reads through. Only an error that refuses the request
  before it runs (a refused token, a 429 or the pacer's block, a 4xx, a superseded send) leaves
  the mark as it was. Never a retried toggle. Every mark shares the cap of 64 (expired first,
  then oldest).
- The frontend never claims a change "made elsewhere" (the old toast did): an unconfirmed answer
  says AniList did not confirm it and what AniList reports, and a click waiting behind an
  unconfirmed write is dropped, not sent.
- Not verified against the live API from Aura (no test account):
  - THE LOAD-BEARING CLAIM: that the `ToggleFavourite` payload reflects the state after the toggle
    while `Media.isFavourite` lags. The only source is a third-party client's docs (an AniList MCP
    server's `toggle_favourite`, which calls the lag "confirmed" and 15 s or more). If the payload
    lagged too, a toggle would report the opposite of what was asked, which is now unconfirmed and
    blocks the next toggle, so it cannot flip the favourite back and forth; but the double-stale
    case (a stale starting read AND a lagging payload both showing the state asked for) would be
    taken as confirmed.
  - Manual check (test account, never the user's): favourite a title in Aura with F12 open, note
    the `setFavourite: ... now true` line, and compare with the title's page on anilist.co right
    away and 1 min later; then unfavourite and repeat. Also check that a re-read of
    `Media.isFavourite` right after shows the old state (the lag itself).
  - The query complexity of 12 aliased pages of 25 ids is estimated at about 62 of the 500 cap
    (one aliased page about 5, from a public query). If it did not pass, AniList refuses the
    request with a 4xx before anything changes and the user sees "Could not update".
  - The lag's upper bound is not published: a lag past 2 min after an unconfirmed toggle could
    still let the next toggle start from a stale read.
