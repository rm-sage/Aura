# AniList strict title match and Fix match Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Titles no id list links to AniList (Release that Witch, `tt40370555` -> AniList 137662) match automatically when
a strict title check proves it, and otherwise through a user's synced "Fix match" pick, honoured by every consumer.

**Architecture:** A pure Rust matcher (`anilist_title_match.rs`) judges AniList public-search candidates against title
hints the frontend sends on `TitleRef`; `anilist_list.rs` runs it after a real miss, bounded and paced. The user's pick
lives in a per-account synced store (`anilist-matches` namespace) and is injected as the ref's `anilistId` (the
AIOMetadata exact-id path), so existing resolvers honour it without new branches.

**Tech Stack:** Rust (reqwest via the existing AniList pacer, serde), React 19 + TypeScript, localStorage + Aura Cloud sync.

**Spec:** `docs/superpowers/specs/2026-12-08-anilist-title-match-and-fix-match-design.md` (approved 2026-12-08).

## Global Constraints

- Precedence: AIOMetadata per-season id > user pick > other exact sources (`anilist:`, yuna.moe, Fribb) > strict title match > none.
- Automatic match: exactly ONE candidate passing ALL gates (title equality after normalization, start year, format, episodes); never containment or similarity.
- Normalize = NFKD, strip combining marks, lowercase, `&` -> `and`, every non-alphanumeric run -> one space, trim.
- Formats: series `TV` | `TV_SHORT` | `ONA`; movie `MOVIE`.
- Episodes: `FINISHED` with known count -> `episodes == n`; `RELEASING` / `NOT_YET_RELEASED` -> unknown or `n <= episodes`; else no match.
- Automatic match only for a movie, or a series with exactly one season above 0, at title level or season 1, never a Fribb-split season, never season 0.
- Title-match cache: cap 512, TTL 24 h match / 6 h no-match, evict expired first then oldest quarter; a failed request is never cached.
- At most 6 title lookups per resolve call; a 60 s process-wide backoff after a failed lookup.
- Overflow / failure: Resolve answers `notReady`; PlanSync answers outcome `deferred`; never a miss.
- Store: key `${seriesRootId}:${season}` (0 = movie / title level); value `{ a, m, t (<=120 chars), at }` or `{ cleared }`; 1000 live, 2000 total, tombstone TTL 180 d.
- Namespace name `anilist-matches`; localStorage key `aura:anilist-matches:<scope>`; events `aura:anilist-matches-changed` (push) / `aura:anilist-matches-rehydrated` (no push); Settings label "AniList matches".
- Copy (exact): "Not matched", "Match on AniList", "By title", "Your pick", "Use automatic match", "No AniList titles found".
- No em-dashes or en-dashes anywhere (code, comments, copy, commits).
- Logs: `[anilist]` counts and ids only, never title text or URLs.
- Floating panel: body portal, `.aura-float-glass`, window-capture Escape with stopPropagation, `[data-aura-context-menu]` exempt from outside click; checked in Matte and Clear.
- Gates: `cd src-tauri && cargo check --message-format=short && cargo test --lib`, `pnpm exec tsc --noEmit`, `pnpm exec vite build --mode verify` (never a plain build).
- Commit each task on `main` once gates pass, message ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push or tag. Never touch `tm_*.html`, `.env.local`, `aura-updater.key`.
- Never call AniList or Simkl during development or tests (unit tests use fixtures).

## Review Focus

1. A title with no parsable year (`release_info` empty or "-") must never auto-match (Task 1 test `no_year_never_matches`).
2. Two entries with the same normalized title and year (a TV and an ONA of one franchise in one year) must abstain (Task 1 test `two_passing_candidates_abstain`).
3. An account switch must never show the previous account's picks (Task 3 test via `setAnilistMatchesScope` cases).
4. A proxy that does not know `anilist-matches` must keep picks local with no error loop (Task 3: relies on the `unsupportedNamespaces` latch; assert the name is pulled after `anilist-id-map` and before `history`).
5. AIOMetadata later sending its own id for a picked season: its id wins and the "Your pick" chip is not drawn (Task 5 step).

---

### Task 1: Pure strict matcher and its cache (Rust)

**Files:**
- Create: `src-tauri/src/anilist_title_match.rs`
- Modify: `src-tauri/src/lib.rs` (add `mod anilist_title_match;` beside the other modules)

**Interfaces:**
- Produces:
  - `pub fn normalize_title(s: &str) -> String`
  - `#[derive(Clone, Debug, PartialEq, Eq, Hash)] pub struct TitleHints { pub title: String, pub year: u32, pub episodes: Option<u32>, pub is_movie: bool }`
  - `#[derive(Deserialize, Clone, Debug)] pub struct SearchMedia { pub id: u64, #[serde(rename = "idMal")] pub id_mal: Option<u64>, pub format: Option<String>, pub status: Option<String>, pub episodes: Option<u32>, #[serde(rename = "seasonYear")] pub season_year: Option<u32>, #[serde(rename = "startDate")] pub start_date: Option<FuzzyYear>, pub title: Option<MediaTitles>, #[serde(default)] pub synonyms: Vec<String> }` with `FuzzyYear { year: Option<u32> }`, `MediaTitles { romaji, english, native: Option<String> }`, plus `#[serde(rename = "coverImage")] cover_image: Option<Cover { medium: Option<String> }>` (used by Task 2's search).
  - `#[derive(Clone, Copy, Debug, PartialEq)] pub struct TitleHit { pub anilist_id: u64, pub mal_id: Option<u64> }`
  - `pub fn accept(hints: &TitleHints, candidates: &[SearchMedia]) -> Option<TitleHit>`
  - `pub const SEARCH_QUERY: &str` (the spec's query plus `coverImage { medium }`, `perPage: 10`, variables `$q: String`)
  - `pub struct TitleMatchCache` with `fn get(&self, hints: &TitleHints, now: Instant) -> Option<Option<TitleHit>>`, `fn insert(&mut self, hints: TitleHints, root_key: String, answer: Option<TitleHit>, now: Instant)`, `fn by_root(&self, root_key: &str, now: Instant) -> Option<TitleHit>`; `pub fn cache() -> &'static Mutex<TitleMatchCache>`
  - `pub fn backing_off() -> bool`, `pub fn start_backoff()` (60 s), consts `CACHE_CAP = 512`, `HIT_TTL = 24 h`, `MISS_TTL = 6 h`, `BACKOFF = 60 s`, `MAX_LOOKUPS_PER_CALL = 6`

- [ ] **Step 1: Write the failing tests** (in `#[cfg(test)] mod tests`, fixtures built in code):
  - `normalize_folds_case_punctuation_and_marks`: `normalize_title("Release that Witch") == normalize_title("RELEASE THAT WITCH!")`; `normalize_title("Fangkai Nage Nüwu") == "fangkai nage nuwu"`; `normalize_title("Kaguya-sama: Love Is War") == "kaguya sama love is war"`; `normalize_title("Rock & Roll") == "rock and roll"`.
  - `release_that_witch_matches`: hints `{title:"Release that Witch", year:2026, episodes:Some(8), is_movie:false}` vs one candidate `{id:137662, idMal:62927, format:"ONA", status:"FINISHED", episodes:8, startDate.year:2026, english:"Release that Witch"}` -> `Some(TitleHit{anilist_id:137662, mal_id:Some(62927)})`.
  - `matches_romaji_native_or_synonym` (one assertion each field).
  - `no_year_never_matches`: `accept` is never called without a year; assert a `TitleHints` builder `TitleHints::new(title, None, ..)` returns `None`.
  - `wrong_year_format_or_count_abstains`: year 2025, format "MOVIE" for a series, `FINISHED` with 12 vs n=8 -> `None` each.
  - `airing_allows_fewer_aired`: `RELEASING`, episodes 12, n=5 -> match; `RELEASING`, episodes null -> match; `RELEASING`, episodes 4, n=5 -> `None`.
  - `two_passing_candidates_abstain`: two candidates both passing -> `None`.
  - `containment_is_not_equality`: candidate "Release that Witch 2" -> `None`.
  - `movie_needs_movie_format_and_ignores_episodes`.
  - `cache_ttls_and_eviction`: hit alive at 23 h, gone at 25 h; miss gone at 7 h; at cap expired go first then oldest quarter; `by_root` answers only hits.
- [ ] **Step 2: Run** `cd src-tauri && cargo test --lib anilist_title_match` and expect compile failure / FAIL.
- [ ] **Step 3: Implement** the module. Normalization uses the `unicode-normalization` crate's `nfkd()` and `is_combining_mark` (add `unicode-normalization = "0.1"` to `Cargo.toml` if it is not already a dependency; no hand-made fold table). `TitleHints::new(title: &str, year: Option<u32>, episodes: Option<u32>, is_movie: bool) -> Option<TitleHints>` returns None for an empty normalized title or no year.
- [ ] **Step 4: Run** the tests; expect PASS. Run `cargo check --message-format=short`.
- [ ] **Step 5: Commit** `feat(anilist): strict title matcher and bounded cache`.

### Task 2: Wire the matcher and SearchMedia into `anilist_list.rs` (Rust)

**Files:**
- Modify: `src-tauri/src/anilist_list.rs` (`TitleRef` :118-140, `Candidate` :289-300, `resolve_refs` :574, `resolve_row` :1310, `action_resolve` :1405, PlanSync around :2268-2400, `AnilistAction` :153-181, dispatch :2725, module doc :11-15)
- Modify: `src-tauri/src/scrobble_anilist.rs` only if `post_public_paced` (:539) needs `pub(crate)` widening (it is `pub(crate)` already)

**Interfaces:**
- Consumes: Task 1's `TitleHints`, `accept`, `SEARCH_QUERY`, `SearchMedia`, `cache()`, `backing_off()`, `start_backoff()`, `MAX_LOOKUPS_PER_CALL`.
- Produces (wire, camelCase):
  - `TitleRef` gains `#[serde(default)] title: Option<String>`, `year: Option<u32>`, `episodes: Option<u32>`.
  - `Candidate` gains `#[serde(skip_serializing_if = "Option::is_none")] via: Option<&'static str>` (`"title"`) and `#[serde(skip_serializing_if = "Option::is_none")] mal_id: Option<u64>`.
  - PlanSync row outcome `"deferred"` (no `anilistId`).
  - `AnilistAction::SearchMedia { query: String, kind: Option<String> }` -> `{ "results": [{ anilistId, malId, title, native, format, year, episodes, cover }] }`, at most 10, `title` = english else romaji, capped 200 chars; `query` trimmed, empty or > 200 chars -> `failed`.

- [ ] **Step 1: Failing tests** in `anilist_list.rs` tests (inject the network with a closure / trait so tests never call AniList):
  - `title_fallback_only_after_a_real_miss`: a ref answered `Ok([candidate])` or `Err(NotReady)` never triggers a lookup; `Ok([])` with hints does.
  - `title_fallback_needs_hints_and_season_one`: no `title` / no `year` / `season: Some(2)` / season with known split parts -> no lookup, stays `[]`.
  - `lookup_cap_answers_not_ready`: 8 qualifying refs, fake search -> 6 lookups, 2 answered `notReady` (Resolve).
  - `failed_lookup_is_not_ready_and_backs_off`: fake failure -> `notReady`; a second call within 60 s makes no request.
  - `plan_sync_overflow_is_deferred_not_failed`: the PlanSync path maps the same overflow / failure to outcome `"deferred"`.
  - `hintless_title_ref_reads_cache_only`: after a hit for root `tt40370555` season 1, a `season: None` ref with no hints answers `[{anilistId:137662, via:"title"}]` and makes no request.
  - `via_and_mal_serialize_only_for_title_hits`: exact candidates serialize without `via` / `malId`.
- [ ] **Step 2: Run** `cargo test --lib anilist_list`; expect FAIL.
- [ ] **Step 3: Implement.** Add `async fn title_fallback(refs: &[TitleRef], answers: &mut [Result<Vec<Candidate>, NotReady>], mode: FallbackMode, search: impl Fn(String) -> Fut)` called by both `action_resolve` and the PlanSync resolve; the real `search` posts `{query: SEARCH_QUERY, variables: {q}}` through `al::post_public_paced`, parses `data.Page.media` into `Vec<SearchMedia>`; `Err(None)` (live 429) and any error -> failure. Root key for the cache = `format!("{root}:{season.unwrap_or(1)}")` with `root` from `al::parse_show_id`. PlanSync: a `deferred` answer becomes `plan_row(&r.key, "deferred", None)`. `action_search_media` uses the same public path with a search-only query (no gates). Amend the module doc invariant (:11-15) to: exact sources first; only after a real miss, the strict title match of `anilist_title_match.rs`; never the SEQUEL walk.
- [ ] **Step 4: Run** `cargo test --lib` (all) and `cargo check`; expect PASS. `registration_check` must still pass (no new command).
- [ ] **Step 5: Commit** `feat(anilist): strict title match after a real miss, SearchMedia action`.

### Task 3: The user-pick store and its sync (frontend + `sync.rs`)

**Files:**
- Create: `src/anilistMatchWire.ts` (import-free), `src/anilistMatches.ts`
- Modify: `src-tauri/src/sync.rs` (`NAMESPACES` :79-89 and header doc :29-38), `src/sync.ts` (`SYNC_NAMESPACES` :97-111 after `anilist-id-map`, header table :30-43, `MERGERS` :564, `readLocal` :890, `writeLocal` :934, `installSyncTriggers` :1738, the held etag-less push like `settings` / `history`), `src/views/SettingsView.tsx` `NAMESPACE_LABEL` :2143, `src/App.tsx` `applySettingsScope` (beside `setAutoBumpedScope` :4327), `src/userDataBackup.ts` (`collectBackupPayload` :145, `applyBackupPayload` :182, `startAutoBackup` :389, header list), `src-tauri/src/backup.rs` header list, `docs/AURA_PROXY_V2_SPEC.md` section 5

**Interfaces:**
- Produces (`anilistMatchWire.ts`):
  - `export type MatchPick = { a: number; m: number | null; t: string; at: number }`, `export type MatchEntry = MatchPick | { cleared: number }`, `export type MatchWire = { v: 1; e: Record<string, MatchEntry> }`
  - `export function matchKey(rootId: string, season: number | null): string` (root = id before the first `:` for `tt` ids, the `prefix:num` pair for anime-db ids; season null/0 -> 0)
  - `export function mergeEntries(a: Record<string, MatchEntry>, b: Record<string, MatchEntry>): Record<string, MatchEntry>`
  - `export function pruneEntries(e: Record<string, MatchEntry>, now: number): Record<string, MatchEntry>`
  - `export function fromWire(v: unknown): Record<string, MatchEntry>` (validates, drops bad rows), `export function toWire(e): MatchWire`
- Produces (`anilistMatches.ts`):
  - `setAnilistMatchesScope(scope: string): void`, `getAnilistPick(rootId: string, season: number | null): MatchPick | null`, `setAnilistPick(rootId, season, pick: { anilistId: number; malId: number | null; title: string }): void`, `clearAnilistPick(rootId, season): void`, `findPickByAnilistId(anilistId: number): { rootId: string; season: number } | null`, `subscribeAnilistMatches(fn: () => void): () => void`, `getAnilistMatchesVersion(): number`, `useAnilistPick(rootId: string | null, season: number | null): MatchPick | null`, `getAnilistMatchesWire(): MatchWire`, `replaceAnilistMatchesFromWire(v: unknown, opts: { push: boolean }): void`, `mergeAnilistMatchesFromBackup(v: unknown, scope: string): void` (a backup restore merges, never replaces); constants `ANILIST_MATCHES_CHANGED_EVENT = "aura:anilist-matches-changed"`, `ANILIST_MATCHES_REHYDRATED_EVENT = "aura:anilist-matches-rehydrated"`.

- [ ] **Step 1: Write node cases** `scripts/check-anilistMatchWire.mjs` (imports the TS through `node --experimental-strip-types`, as the other pure modules are checked): newest wins; tie clear wins; tie picks take the higher `a`; tombstone older than 180 d pruned; at 2001 entries tombstones go first, then oldest picks; 1001 live picks -> oldest dropped; `fromWire` drops `{a:-1}`, `{a:1.5}`, `{a:1,t:5}`, non-object rows; `matchKey("tt40370555:1:3", 1) === "tt40370555:1"`, `matchKey("kitsu:50563", null) === "kitsu:50563:0"`.
- [ ] **Step 2: Run** `node --experimental-strip-types scripts/check-anilistMatchWire.mjs`; expect FAIL.
- [ ] **Step 3: Implement** both modules mirroring `src/autoBumpedWire.ts` / `src/autoBumped.ts`, then the sync, backup, scope and label wiring. The merger uses a `...MergeDiffers` flag like auto-bumped's so a pull's write does not push. Add `anilist-matches` to `sync.rs` `NAMESPACES` and the proxy spec's allowlist (with a note that the deployed proxy must be updated).
- [ ] **Step 4: Run** the node check, `pnpm exec tsc --noEmit`, `cd src-tauri && cargo test --lib` (sync namespace tests); expect PASS.
- [ ] **Step 5: Commit** `feat(anilist): synced per-account store for AniList match picks`.

### Task 4: Feed hints and picks through resolve (frontend)

**Files:**
- Modify: `src/anilistStore.ts` (`AnilistTitleRef` :111-127, `AnilistCandidate` :132, `anilistBaseKey` :970, `computeTitle` :1254-1273, `AnilistTitleState` :1209, `localCandidates` :1041), `src/AnilistDetailBlock.tsx` (`Props` :319-335, `useAnilistDetailEntry` :557-602, `SimklHeroRow` :1329-1369), `src/views/DetailView.tsx` :2820-2841 (pass `detail`), `src/CatalogHoverCard.tsx` :1144-1152, `src/listSync.ts` (:116, :123, :875, :928-931, :980, :1026-1037, :1126, `settleBatch` :829)

**Interfaces:**
- Consumes: Task 2 wire (`title`, `year`, `episodes` on refs; `via`, `malId` on candidates; `deferred` outcome); Task 3 `useAnilistPick`, `getAnilistPick`, `subscribeAnilistMatches`.
- Produces:
  - `AnilistTitleRef` gains `title?: string | null; year?: number | null; episodes?: number | null` (NOT part of `anilistBaseKey`: hints never split the cache).
  - `AnilistCandidate` gains `via?: "title"; malId?: number | null`; `AnilistTitleState` gains `matchVia: "exact" | "title" | "pick"`.
  - `export function titleMatchHints(detail: MetaDetail | null, videos: VideoEntry[] | undefined, season: number | null, isMovie: boolean): { title: string; year: number; episodes: number | null } | null` in `src/anilistStore.ts`: null unless a movie, or a series whose videos have exactly one season > 0 and `season` is null or 1; year = first 4-digit year of `release_info`, else of the earliest video `released`; episodes = count of videos in that season.

- [ ] **Step 1: Node cases** `scripts/check-titleMatchHints.mjs` for `titleMatchHints` if it can be made import-free (put it in a new import-free `src/titleMatchHints.ts` re-exported by `anilistStore.ts`): two seasons -> null; season 2 -> null; `release_info: "-"` and no video dates -> null; "2026-" -> 2026; movie -> episodes null.
- [ ] **Step 2: Run** it; expect FAIL.
- [ ] **Step 3: Implement.** Detail rows: `seasonAnilistId = sharedSeasonAnilistId(videos, season) ?? pick?.a ?? null` in BOTH rows (one shared helper), `matchVia = sharedSeasonAnilistId(...) != null ? "exact" : pick ? "pick" : candidate.via === "title" ? "title" : "exact"`; Simkl ids gain `mal: pick.m` when a pick applies; refs carry hints from `titleMatchHints`. Hover card: a season-1 pick of a one-season show sets `anilistId` on its `season: null` ref; no hints are sent from the hover card. listSync: refs carry `anilistId` from `getAnilistPick(id, null) ?? getAnilistPick(id, 1)` and hints from `peekCachedDetailById`; a `deferred` row records nothing, sets no hold, no per-id backoff; bump `STORAGE_PREFIX` handling so the first run on this build drops every `miss: true` record once (a `missRev: 2` marker in the per-scope blob, not a new prefix); `subscribeAnilistMatches` clears the `miss` of a newly picked id and nudges a pass.
- [ ] **Step 4: Run** the node check and `pnpm exec tsc --noEmit`; expect PASS.
- [ ] **Step 5: Commit** `feat(anilist): send title hints, honour picks in rows, hover card and Queue sync`.

### Task 5: Fix match UI

**Files:**
- Create: `src/FixMatchMenu.tsx`, `src/styles/glass-anilist-fixmatch.css` (imported where `glass-anilist.css` is)
- Modify: `src/AnilistDetailBlock.tsx` (the "Not matched" branch :1119-1134, the tag column, focus landing like `landFocusAfterAdd` :1016)

**Interfaces:**
- Consumes: Task 2 `SearchMedia` action (`invoke("anilist_list", { scope, action: { kind: "searchMedia", query, kind } })`), Task 3 `setAnilistPick` / `clearAnilistPick`, Task 4 `matchVia`.
- Produces: `export default function FixMatchMenu(props: { anchorRef: RefObject<HTMLElement>; open: boolean; onClose: () => void; scope: string; initialQuery: string; subject: string; isMovie: boolean; hasPick: boolean; onPick: (r: { anilistId: number; malId: number | null; title: string }) => void; onUseAutomatic: () => void; returnFocusRef?: RefObject<HTMLElement> })`.

- [ ] **Step 1: Build the menu** on `ListAddMenu.tsx`'s recipe (portal, `usePopPresence`, placement, window-capture Escape + outside click with `[data-aura-context-menu]` exempt, focus first field on open, return focus on close). Header "Match on AniList", subject line = title and season ("Release that Witch · Season 1"). Search field = bare `aura-glass-field` input with `data-aura-search`, prefilled, searches on Enter and 400 ms after typing stops, the latest request wins. Results: a `PartList`-style listbox (`.aura-al-partlist` well, `aura-glass-row` options, `aria-activedescendant`, arrow keys, Enter picks) with a 32x46 cover through the `/img` proxy (`w=96`), title, and "ONA · 2026 · 8 eps" (missing parts omitted). Empty: "No AniList titles found". Error: the short code text inline `role="alert"`. Footer when `hasPick`: a row "Use automatic match".
- [ ] **Step 2: Wire it into the dock.** "Not matched" becomes `button.aura-al-seg.is-link` (drop `is-static`) with `aria-haspopup="dialog"` and `aria-expanded`; a pick or title match draws a tag-column chip `button.aura-al-seg.is-tag[data-manual]` reading "Your pick" or "By title" that opens the same menu; no chip for `matchVia === "exact"`. Offered only where the season is not split. After a pick, focus lands on the link segment. The fresh ring stays last and keyed.
- [ ] **Step 3: Run** `pnpm exec tsc --noEmit` and `pnpm exec vite build --mode verify`; expect PASS. Grep the built CSS for the new selectors.
- [ ] **Step 4: Commit** `feat(anilist): Fix match popover on the Detail AniList row`.

### Task 6: Picks in scrobbling, AniSkip and list import

**Files:**
- Modify: `src/App.tsx` enrichment effect (:4675-4730), `src/skipCour.ts` (`resolveSkipCour` :95, new step after step 0 ~:135), `src/AniSkipMenu.tsx` (:213-225), `src/animeExtras.ts` (:277), `src/listImport.ts` (`mapAnilist` :531)

**Interfaces:**
- Consumes: Task 3 `getAnilistPick`, `findPickByAnilistId`.

- [ ] **Step 1: Enrichment.** `needAnilist = activeTarget.anilist_id == null` (movies included); when the video carries no pair, `pick = getAnilistPick(seriesId, mediaType === "movie" ? null : s)` gives `aid = pick.a`, `aep = mediaType === "movie" ? 1 : e`. Skip the meta fetch when only a pick is needed. Update the comment that says movies never take this path.
- [ ] **Step 2: AniSkip.** In `resolveSkipCour`, after step 0: a pick for (series root, season) with season <= 1 or a one-season show gives `malId = pick.m` (else `invoke("resolve_mal_id", { source: "anilist", id: pick.a })`), `courEpisode = target.episode_num`, `malSource: "user-match"`; it runs before step 2. Same step in `AniSkipMenu.tsx` and `animeExtras.ts`.
- [ ] **Step 3: List import.** In `mapAnilist`, `id ??= reverse pick` via `findPickByAnilistId(e.anilistId)` (series root id; the season rides along where the mapper supports one).
- [ ] **Step 4: Run** `pnpm exec tsc --noEmit`; expect PASS.
- [ ] **Step 5: Commit** `feat(anilist): user picks feed scrobbling, AniSkip and list import`.

### Task 7: Docs and notes

**Files:**
- Modify: `src/AnilistDetailBlock.tsx` header (:19-26), `docs/agents/codebase-map.md` (:73-75), `docs/superpowers/specs/2026-12-02-anilist-lists-ratings-favourites.md`, `.claude/rules/caching.md` (store + title-match cache, and add the new files to `paths`), `docs/release-notes/v2.5.2.md` (a new contents entry and `## AniList matching` section before Fixes, with its `<a id>` anchor; copy names the user-visible behaviour: titles AniList's id lists have not linked yet now match when their title, year, type and episode count agree exactly; "Not matched" opens a search to pick the entry; picks sync between your devices)

- [ ] **Step 1: Write the doc changes.**
- [ ] **Step 2: Run** `grep -nP "\x{2014}|\x{2013}"` over every changed file; expect no output.
- [ ] **Step 3: Commit** `docs(anilist): title match and Fix match rules, v2.5.2 notes`.
