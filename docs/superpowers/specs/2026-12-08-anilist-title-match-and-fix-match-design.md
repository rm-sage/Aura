# AniList: strict title match and Fix match

Date: 2026-12-08. Status: design, awaiting approval.
Amends: `docs/superpowers/specs/2026-12-02-anilist-lists-ratings-favourites.md` (its "exact sources only, never a guess" rule).

## Why

Release that Witch (`tt40370555`, AIOMetadata, 8 episodes, 2026, Chinese) shows "Not matched" on the Detail page
although AniList has it (137662, ONA, 8 episodes, 2026). Every exact source misses:

- Fribb's row for 137662 carries no IMDb / TVDB / TMDB id, so the IMDb lookup finds nothing.
- AIOMetadata reports AniDB 19716, a different AniDB entry with no AniList link (AniList's is AniDB 15583).
- AIOMetadata sends no MAL or Kitsu id.

New titles (donghua especially) often wait weeks or months for the id lists to catch up. Meanwhile the scrobbler
already falls back to a loose title search, so the Detail row and the scrobble target can disagree.

## Goals

1. An automatic STRICT title match, used only when every exact source misses, that matches titles like this one
   without user action and never matches a title it cannot prove.
2. A manual "Fix match": the user searches AniList and picks the entry, for any title the automatic match cannot
   decide. The pick is stored per title and season, synced across devices, backed up, and revertible.
3. One answer everywhere: the Detail AniList and Simkl rows, the hover card, the Queue's AniList sync, scrobbling
   (AniList and Simkl), AniSkip, and list import all follow a manual pick.

## Non-goals

- Changing a title whose EXACT match already exists (AIOMetadata id, `anilist:` / yuna.moe id, strict Fribb row).
  Fix match is offered only where the row is "Not matched" or matched by title / by the user.
- Split seasons (Fribb lists several cours under one season): never matched by title, never by a manual pick. The
  Part switch stays the only tool there.
- Season 0 (Specials) and later seasons for the AUTOMATIC match: title search cannot tell seasons apart. (A manual
  pick may target any non-split season above 0: the user is deciding.)
- Rewriting the scrobbler's own fuzzy fallback (`search_and_pick`). It keeps working as before, behind the manual pick.

## Anti-goals (a failure even if it works)

- A wrong automatic match. Writes (status, score, favourite, progress) would land on someone else's title. Every
  gate below exists so that the automatic match abstains rather than guesses; abstaining leaves Fix match.
- A user's pick silently lost: by a sync conflict, an older Aura on another device, a cache eviction, or a restore.
- Extra AniList traffic that trips the rate limit for list reads and writes.

## Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| Strict automatic title match only | No clicks; cannot fix what it abstains on | Part of the pick |
| Manual Fix match only | Never wrong; one click per title | Part of the pick |
| **Both** (user's pick, 2026-12-08) | Automatic for the clear cases, manual for the rest | **Chosen** |

## Design

### 1. The automatic strict title match (Rust, `anilist_list.rs`)

**When it runs.** In `action_resolve` (and the PlanSync resolve), after `resolve_refs`, only for a ref whose answer
is `Ok([])` (a real miss, never `NotReady`) and which carries match hints. The frontend sends hints only when the
title qualifies:

- a movie with an Animation or Anime genre (or an anime-database id), or a series whose videos have exactly ONE
  season above 0 (a live-action film can share title, year and format with an anime film: Love Me, Love Me Not,
  2020); Queue sync, which sees every kind of title, also needs `isAnimeMeta`;
- the ref is at title level or season 1;
- the season is not Fribb-split (no `parts` known for it).

**New `TitleRef` fields** (all `#[serde(default)]`, mirrored in `AnilistTitleRef`):
`title: Option<String>` (capped 200 chars), `year: Option<u32>`, `episodes: Option<u32>` (the season's video count,
series only).

**The query.** One public, paced AniList request per uncached ref through `post_public_paced_if` with
`PaceWait::Within(3 s)` (no token needed; a live 429 park or a spent window sends nothing and counts as a failed
lookup; a pacer that cannot let it go within 3 s for its own queue sends nothing and defers the rest of the call
without a backoff; a call stops starting lookups after 4 s, deferring the rest):
`Page(perPage: 10) { media(search: $q, type: ANIME) { id idMal format status episodes seasonYear startDate { year }
countryOfOrigin title { romaji english native } synonyms } }`.

**Acceptance: exactly ONE candidate passes ALL gates, else no match.**

1. Title: the normalized Aura title equals the normalized english, romaji, native title, or a synonym. Normalize =
   NFKD, strip combining marks, lowercase, `&` to `and`, every non-alphanumeric run to one space, trim. Equality
   only, never containment or similarity.
2. Year: `startDate.year` (else `seasonYear`) equals the Aura year. Aura year = the first 4-digit year of
   `release_info`, else of the earliest video `released`. Unknown on either side: no match.
3. Format: a series needs `TV`, `TV_SHORT` or `ONA`; a movie needs `MOVIE`.
4. Episodes (series only), with Aura's count `n > 0`:
   - AniList `FINISHED` with a known count: `episodes == n`.
   - AniList `RELEASING` / `NOT_YET_RELEASED`: `episodes` unknown, or `n <= episodes`.
   - Any other combination: no match.

**Answer.** The candidate is `{ anilistId, season, part: none, via: "title" }` (`via` is new and omitted for exact
matches). `malId` rides along for consumers that need it.

**Cost and failure rules.**

- A bounded memory cache keyed by the normalized `(title, year, episodes, kind)`: cap 512, TTL 24 h for a match,
  6 h for a no-match, evicting expired entries first, then the oldest quarter (the yuna.moe cache's shape). A failed
  request is never cached.
- At most 6 title lookups per resolve call. A further qualifying ref, or one whose lookup failed (network, 429, a
  live 429 park), is never answered as a miss:
  - Resolve (Detail page): `notReady`, so the frontend's not-ready retry asks again. After a failed lookup a
    process-wide 60 s title-lookup backoff answers `notReady` with no request (the yuna.moe backoff's shape), so a
    mounted page cannot hammer AniList while it is down.
  - PlanSync (Queue): a new row outcome `deferred`, which listSync treats as "not attempted this pass": no miss
    record, no failed hold, no per-id backoff; the next pass asks again. (Today a not-ready PlanSync ref becomes
    `failed`, which stops the pass and holds the service for 10 minutes: that must not happen for an overflow.)
- A title-level ref that carries NO hints (the hover card) is answered from the cache only, through a second index
  of the same cache by `root id + season` filled when a title match is made: never a request.
- Logs: `[anilist]` counts and ids only, never the title text.

### 2. Fix match (the user's pick)

**Store: `src/anilistMatchWire.ts` (import-free, node-checked) and `src/anilistMatches.ts`.**

- Key `${seriesRootId}:${season}` (season 0 = a movie or title level), root normalized from any episode id.
- Value `{ a: anilistId, m: idMal | null, t: title (capped 120), at: ms }`, or a tombstone `{ cleared: ms }` written
  by "Use automatic match".
- Merge: newest wins per key (`at` vs `cleared`); on a tie a clear wins; two picks with the same time take the higher
  anilist id (deterministic). An empty or unreadable local map can never erase cloud entries.
- Caps: 1000 live picks, 2000 entries in all, tombstones expire after 180 d; evict tombstones first, then the oldest
  picks. Rows are validated on read (positive integer ids, string title).
- Per account: `aura:anilist-matches:<scope>` in localStorage with an in-memory mirror. `setAnilistMatchesScope` is
  called in `applySettingsScope` beside `setAutoBumpedScope`. Events: `aura:anilist-matches-changed` (push) and
  `aura:anilist-matches-rehydrated` (no push).
- Sync: a new namespace `anilist-matches` (`sync.rs` `NAMESPACES`, `sync.ts` `SYNC_NAMESPACES` / `MERGERS` /
  readLocal / writeLocal / triggers, Settings `NAMESPACE_LABEL` "AniList matches"). An etag-less push is held unless
  the last pull answered 404 (as settings and history are). **The Aura Cloud proxy must add `anilist-matches` to its
  allowlist** (`docs/AURA_PROXY_V2_SPEC.md` section 5; deployed 2026-12-09); until it is redeployed the client keeps the namespace local
  and resumes on its own (the existing `unsupportedNamespaces` latch).
- Backups: `userDataBackup.ts` collects and restores it. A restore MERGES the snapshot's picks into the live map
  (newest entry per key wins, `mergeAnilistMatchesFromBackup`), never replaces it: a replace would drop picks made
  after the snapshot, and with the cloud etag still valid the next pull would answer 304 and the next push would
  publish that loss. A snapshot without picks (no field, or null) leaves live data alone. A merge that changed the
  map fires the change event, which pushes the merged map and starts an auto backup.
- Not in `settingsTransfer.ts` (user data, not a shareable setting) and not in Settings > Storage.

**Search: a new `AnilistAction::SearchMedia { query, kind }`** on the existing `anilist_list` command (no new
registration). Paced, up to 10 results: `{ anilistId, malId, title (english, else romaji), native, format, year,
episodes, cover (medium, through the `/img` proxy at a small width) }`. Errors use the existing short codes.

**UI (Detail page AniList row, `AnilistDetailBlock.tsx`).**

- "Not matched" becomes a button (same segment, capsule hover) that opens the Fix match popover.
- A title or user match shows a small tag chip in the tag column, "By title" or "Your pick" (the
  `.is-tag[data-manual]` treatment the Part pick uses), that opens the same popover.
- The popover follows `ListAddMenu`'s recipe (body portal, `.aura-float-glass`, Escape and outside-click in window
  capture, `[data-aura-context-menu]` exempt, focus returned to the anchor). Header "Match on AniList", subject line =
  the title and season; a search field prefilled with the title (searches on Enter and after a short pause); a
  results listbox in the `PartList` well (cover, title, "ONA · 2026 · 8 eps"); picking saves and closes. Footer for a
  user pick: "Use automatic match" (writes the tombstone). Empty: "No AniList titles found". Failure: the short error
  inline.
- After a pick, focus lands on the row's link segment (as after an add).
- Both materials checked (Matte and Clear); no em-dashes in copy.

### 3. One answer everywhere

Precedence: AIOMetadata's per-season id > the user's pick > the other exact sources (`anilist:`, yuna.moe, Fribb) >
the strict title match > none. The pick beats Fribb and yuna.moe on purpose: it is a deliberate choice, it is only
offered where those sources had nothing, and "Use automatic match" clears it. It is applied as the ref's
`anilistId` (the AIOMetadata path), so every resolver already honours it. When AIOMetadata later sends its own id
for that season, that id wins and the "Your pick" chip is not drawn.

| Consumer | How the pick is honoured |
|---|---|
| Detail AniList row | `seasonAnilistId ??= pick` before the ref is built (the AIOMetadata exact-id path) |
| Detail Simkl row | the same `seasonAnilistId`, plus `ids.mal = pick.m` |
| Hover card (title level) | a season-1 pick of a one-season show answers the `season: null` ref; an automatic title match reaches it only from Rust's cache (section 1), never by a request per hover |
| Queue AniList sync (`listSync.ts`) | planSync refs carry `anilistId` from the pick, and title hints from the cached detail only (`peekCachedDetailById`, no meta fetch); a new pick clears that title's 7-day `miss` and nudges a pass; the first run on this build clears every recorded `miss` once (a version bump on the records), so titles missed under the old rules are asked again |
| Scrobbling (AniList and Simkl) | the App enrichment stamps `activeTarget.anilist_id` / `anilist_episode` (= the season's episode number; 1 for a movie, whose enrichment runs too) when the video carries none; History rows inherit it |
| AniSkip (`skipCour.ts`, `AniSkipMenu.tsx`, `animeExtras.ts`) | a new step right after step 0: the pick's `m` with the season episode, `malSource: "user-match"`; `m` null falls back to `resolve_mal_id("anilist")`. It runs before step 2, so a wrong AniDB id from the addon never wins. |
| List import (AniList to Aura) | a reverse index `anilistId -> root id + season` from the picks fills an unmatched entry |

The automatic title match feeds the AniList row, Simkl row, hover card and Queue sync through resolve. It does not
feed scrobbling or AniSkip: the scrobbler keeps its own fallback, and AniSkip keeps its own title step.

### 4. Docs to amend

The "never a title search" invariants in `anilist_list.rs` (module doc), `AnilistDetailBlock.tsx` (header),
`docs/agents/codebase-map.md`, the 2026-12-02 spec; `.claude/rules/caching.md` (the new store and the title-match
cache, plus `paths`); `docs/AURA_PROXY_V2_SPEC.md` section 5.

## Left to the builder

- Exact component split (a `FixMatchMenu.tsx` beside `ListAddMenu.tsx` is the expected shape).
- Debounce length, result-row layout details, and the cover width within the perf rules.
- The `deferred` row's exact wire shape on both sides.

## Verification

- Rust unit tests: normalization; each acceptance gate (title, year, format, episodes by status); exactly-one rule;
  per-call cap and `notReady` on failure; cache TTL and eviction; `via` serialization.
- Node cases for `anilistMatchWire.ts`: merge (newest, tie-clear, tie-id), caps and eviction order, tombstone expiry,
  validation.
- Gates: `cargo check`, `cargo test --lib`, `tsc --noEmit`, `vite build --mode verify`.
- Runtime (the user): Release that Witch matches automatically (137662, "By title"); Fix match on a title the
  automatic match abstains on; the pick shows on a second device after the proxy update.
