# Codebase map (full)

> Moved verbatim out of the root CLAUDE.md (2026-11-17) to keep it under the size limit; the root keeps a short summary and links here. Read this before changing: anything: this is the per-module detail behind CLAUDE.md's short map.

# Summary (moved verbatim out of the root CLAUDE.md, 2026-12-14)

## Codebase map

Rust ~27k LOC, frontend ~40k LOC. One line per area here; the per-module detail (commands, devlog
labels, caches, provider rules) is in `docs/agents/codebase-map.md`.

**Rust (`src-tauri/src/`)**
- Engine + window: `mpv/` (engine, ffi, thumb, glass: the "Real glass over video" shader, SHELVED behind `REAL_GLASS_AVAILABLE` in `src/realGlass.ts` for dark spots / brightness / striping; code kept, one flag to restore), `win32.rs`, `window_logic.rs`, `player.rs`, `cinema.rs`.
- Stremio + streaming: `stremio.rs` (catalog / search / meta / streams; the biggest module),
  `streaming.rs` (bridge), `auth.rs`, `addon_rate.rs`, `sync.rs`, `addons.rs`, `oauth_callback.rs`
  (RFC 8252 loopback landing on the bridge, incl. Simkl's PKCE redirect).
- Metadata + ratings: `ratings.rs`, `tenrai.rs` (MyAnimeList), `theme_parse.rs`, `publicmetadb.rs`,
  `anime_id_map.rs`, `silencedetect.rs` (only the ffmpeg resolver now), `trailer.rs`, `release_dates.rs`.
- Skip / scrobble: `skipdetect/`, `aniskip.rs`, `introdb.rs`, `scrobble.rs`, `scrobble_auth.rs`,
  `scrobble_anilist.rs`, `scrobble_simkl.rs`. **Trakt was REMOVED (2026-11-15, user's call): never
  bring it back.**
- Subtitles + media: `subtitles.rs`, `subsync.rs`, `media_controls.rs`, `per_title.rs`.
- Story arcs + manga: `arcs.rs`, `arc_align.rs`, `arc_art.rs`, `manga_chapters.rs` (joins by AIR DATE,
  never by number).
- Casting + live TV: `cast/` (CASTV2, DLNA, HLS transcode, media server), `iptv.rs`.
- Downloads: `downloads/`, `download_path.rs`.
- Settings + infra: `settings.rs`, `api_keyring.rs`, `backup.rs`, `storage.rs`, `stats.rs`,
  `crash_reporting.rs`, `runtime_deps.rs`, `tray.rs`, `popup_nav.rs`, `devlog.rs`, `log_export.rs`,
  `perf_monitor.rs`, `history_store.rs` (watch history, user data, uncapped),
  `service_status.rs` (title-bar status chip probes; fixed endpoint table, addon URLs never logged
  unredacted or echoed).

**Frontend (`src/`)**
- Shell: `App.tsx` (~7.4k LOC orchestrator; pieces split out verbatim into `src/app/`: `usePlayback.ts`,
  `playStream.ts` (handlePlayStream's body, the skip chain), `skipChain.ts`, `useNextEpisodePrescan.ts`,
  `useStreamRecovery.ts`, `useCardContextMenu.tsx`, `useDiscordPresence.ts`, `useDeepLinkRouting.ts`,
  `NotificationsBridge.tsx`, `PageColumn.tsx`, `appHelpers.ts`, `appVersion.ts`; App keeps every hook
  call in its place and hands each a `ctx` of that render's values; the split lowers edit risk, not
  re-renders: state in those hooks is still App's state, see `docs/agents/codebase-map.md`), `main.tsx` (installs the contextmenu suppressor BEFORE React
  mounts), `TitleBar.tsx`, `NavSidebar.tsx` (the left rail: + `RailRow.tsx`, `railLayout.ts`, `styles/glass-rail.css`), `ThemeEngine.tsx` (+ `themeAccent.ts` / `accentColor.ts` /
  `AccentColorSetting.tsx`: the per-theme custom accent), `ErrorBoundary.tsx`, `pageLayout.ts`.
- Player: `PlayerOverlay.tsx`, `SourceSwitcher.tsx`, `SubtitlePicker.tsx`, `AniSkipMenu.tsx`,
  `EosSpotlight.tsx`, `NextUpCta.tsx`, `ResumePrompt.tsx`, `PlaybackEngineGate.tsx`, `playerMenu.tsx`.
- Views (`src/views/`): Home, Library, Queue, Discover, Live, Calendar, History, Detail, Search, Addons,
  Settings, Onboarding, CatalogPage.
- Subsystems: `iptv/`, `watchTogether/`, `cast.ts` + `useCastSession.ts`, `Notifications*.tsx`,
  `updater*.ts`, `Downloads*.tsx` + `downloads*.ts`, `ServiceStatusChip.tsx` +
  `serviceStatusStore.ts` + `nestedAddonStatus.ts`, `heroBackdrop.ts`, `heroAmbient.ts` + `HeroBleed.tsx` (the Home hero's
  dithered underglow and ambient bleed; art colours read back through the `/img` proxy's CORS),
  `cardGlow.ts` + `styles/glass-cards.css` (Home catalog / CW cards: cursor-lit bezel, real-frost poster
  badges and tracks, faux frost on CW cards since round 12 for frame rate, the hovered card's dithered underglow),
  `AuraLogo.tsx` + `brand/auraMark.ts` (the neon glass logo; the app icons and index.html's boot splash are
  generated from the mark by `scripts/logo/`, never hand-edited).
- Data: `metaCache.ts`, `persistentCache.ts`, `libraryNormalize.ts`, `auraSettings.ts`,
  `settingsTransfer.ts`, `sessionRoute.ts`, `historyStore.ts`, `streamMeta.ts`, `aiometadata.ts`,
  `mangaChapters.ts`, `addonElection.ts` (which addons answer what, in what order; the ONE place for
  that decision).

**Load splitting**: `src/lazyViews.ts` loads every rail page except Home in its own chunk (`preloadPages`
at idle after the splash, never during playback; `useShownPage` keeps the old page up until the new one
is here). Register a new rail page there: a static import of one, of `src/sentryClient.ts` or of
`MultiView.tsx` (hls.js) from the launch graph puts it back in the main chunk.

# Full rules

### Rust (`src-tauri/src/`)

- **Engine + window**: `mpv/engine.rs` (FFI engine), `mpv/ffi.rs` (raw bindings), `mpv/thumb.rs`
  (on-demand thumbnail extractor), `mpv/glass.rs` + `mpv/aura_glass.glsl` ("Real glass over video",
  SHELVED 2026-11-18 behind `REAL_GLASS_AVAILABLE` in `src/realGlass.ts`: dark spots, brightness and
  banding / striping over real video after four tuning rounds; code kept, never invoked while shelved:
  the opt-in OUTPUT-stage shader that blurs the video under the player bar and menus, its projection,
  state machine and the one `player_glass` command; driven by the engine, rules in `.claude/rules/mpv.md`;
  `mpv/glass_shader_tests.rs` is its ignored runtime test), `win32.rs` (native fullscreen, mpv-child resize, display-refresh
  query, power-throttling opt-out, windowed MPO poison, the app icon frames for the tray and the window's ICON_SMALL / ICON_BIG per DPI (icon.ico embedded), `get_display_hdr_info`: Windows HDR supported / on for the window's monitor via DisplayConfig, loaded at runtime), `window_logic.rs` (window events, native
  fullscreen toggle, Discord RPC presence), `player.rs` (HDR mode resolution, audio passthrough,
  subtitle styling defaults), `cinema.rs` (GLSL shader profiles).
- **Stremio + streaming**: `stremio.rs` (catalog / search / library / meta / stream aggregation /
  external subs; the biggest module), `streaming.rs` (axum bridge), `auth.rs` (Stremio login /
  session), `addon_rate.rs` (per-host pacing to an addon's published rate limit), `sync.rs` (cloud library sync + release-signal polling), `addons.rs`,
  `oauth_callback.rs` (RFC 8252 §7.3 loopback landing pad for system-browser OAuth, served as
  `GET /oauth/callback` on the same bridge listener; nonce-guarded, re-emits the existing
  `deep-link` event so the frontend (`src/app/useDeepLinkRouting.ts`) persists tokens through one code path. Proxy-side contract in
  `docs/oauth-loopback-contract.md`. Also serves `GET /oauth/callback/simkl`, Simkl's own PKCE
  redirect target with no proxy involved: the `state` is a nonce carrying the PKCE verifier, the
  code is exchanged there, and the result leaves through the same `deep-link` re-emit).
- **Metadata + ratings**: `ratings.rs` (MDBList + MAL + AniList aggregator, anime-aware weights),
  `tenrai.rs` (the MyAnimeList client: base URL, a bounded `/anime/{id}/full` cache shared by
  ratings and theme songs, plus the five on-demand extras commands), `theme_parse.rs` (MAL theme
  display-string parser, has `#[cfg(test)]` tests),
  `publicmetadb.rs` (OP/ED skip source + TMDB id resolution), `anime_id_map.rs`, `silencedetect.rs`
  (now only the shared ffmpeg resolver; its old detectors are retired), `trailer.rs` (YouTube
  trailer resolve).
- **Skip / scrobble**: `skipdetect/` (the layered OP/ED detector, see `.claude/rules/skip-detection.md`:
  `fingerprint`, `matcher` (Layer 1 gates), `themes`, `continuity` (Layer 3), `probe` (argv +
  stderr parsers), `audio` (ffmpeg processes), `animethemes`, `cache`, `job`; ignored corpus and
  runtime parity tests), `aniskip.rs` (OP/ED timing, vote/submit, id resolution), `introdb.rs` +
  `src/introdb.ts` (IntroDB: IMDb-keyed intro / recap / outro segments for ANY series with a `tt`
  root, not gated to anime; one `introdb` command with a tagged `fetch` / `submit` / `status`
  action. Rows are keyed by the SUBMITTER's numbering, so the frontend asks the addon's own pair
  first, then the id-string pair, then absolute-under-S1, and uses only the first answer with a
  usable segment; it never invents an offset. Trust split in Rust: `introdb` (>= 2 submissions
  at >= 0.9 confidence) ranks with AniSkip in `dedupeSkipWindows`, `introdb-single` sits between
  publicmetadb and `aniskip-neighbour` and is prompt-only. Submission is user-initiated from the
  AuraSkip menu, needs the user's own key (`api_keyring` name `introdb`), maps op/ed/recap to
  intro/outro/recap, and treats 429 as "already submitted recently". Movies are not queried:
  Aura has no movie ED slot), `scrobble.rs` +
  `scrobble_auth.rs` + `scrobble_anilist.rs` (AniList + Simkl OAuth, completion pushes). Trakt
  support was REMOVED (2026-11-15, user's call: Simkl and AniList cover it); do not bring it back.
  `scrobble_auth::RETIRED_SERVICES` deletes a leftover `trakt-<scope>` keyring token the first time a
  scope's status is read, and `scrobbledStore.ts` / the bell drop old Trakt records on load.
  `scrobble.rs` also exposes the manual `scrobble_history_anilist` command (the per-row buttons on
  the History tab in `src/views/HistoryView.tsx`), which backdates the mark to the original watch
  time (AniList is day-precision via `completedAt`).
  `scrobble_simkl.rs` is the second provider: OAuth 2.0 authorization code + PKCE as a public client
  (no proxy, no secret; lands on `/oauth/callback/simkl`), COMPLETION-ONLY
  (`POST /sync/history`, never `/scrobble/*`: one POST per finished item, plus one fallback POST
  with show-level ids when an anime episode's cour-level ids come back not_found), and it
  supplements AniList (an anime episode goes to both). Every Simkl POST is paced at least 1.1 s
  apart (Simkl's budget is 1 POST/s: overage answers `429 {"error":"rate_limit"}` and starts a
  throttling block, reported as `412 client_id_failed` while active, that repeated overage extends;
  `400 RATE_LIMIT`, spelled `rate_limit` in the sync guide, is the 20 s per-user write lock, not a
  rate limit), and `scrobble_history_simkl` takes the History rows as ONE batch (chunks of 100) and
  returns a result per row. All of it is inert while
  `SIMKL_CLIENT_ID` (in `scrobble_auth.rs`) is empty;
  `scrobble_services_available` is how the frontend tells "not in this build" from "not connected".
  Frontend: `src/scrobbleConn.ts` owns the provider list, its per-provider Records and the cached
  availability ask (an unavailable Simkl is muted in Settings and never offered in History),
  `src/scrobbleSimkl.ts` the batch call plus the id-eligibility mirror of Rust's `targets`, and
  `src/scrobbleRun.ts` sends a bulk run's Simkl rows as ONE call after the per-row loop, mapping
  the per-row results back by index.
  AniList and Simkl LISTS (spec `docs/superpowers/specs/2026-12-02-anilist-lists-ratings-favourites.md`):
  `anilist_list.rs` is the one tagged command `anilist_list(scope, action)` (resolve, snapshot, media,
  setScore, setFavourite, planSync, importLists, searchMedia). A title is matched to AniList through
  exact ids first (a per-video `anilistId`, which also carries the user's Fix match pick, `anilist:` /
  `kitsu:` / `mal:` / `anidb:` via yuna.moe, the Fribb map's strict season lookup); only after a real
  miss (never a not-ready answer) and only for a ref carrying title hints (`title`, `year`, `episodes`:
  a movie, or a one-season show at title level or season 1, never a Fribb-split season or season 0)
  does `title_fallback` run the STRICT title match of `anilist_title_match.rs` (spec
  `docs/superpowers/specs/2026-12-08-anilist-title-match-and-fix-match-design.md`): exactly ONE public
  search candidate passing every gate (normalized title equality, start year, format, episode count by
  status), never containment or similarity, never the SEQUEL walk. Its answer carries `via: "title"`.
  At most 6 lookups per call and a 60 s backoff after a failed one (never after one the pacer only
  held back past 3 s, which defers without a backoff); an overflow or a failure answers
  `notReady` (resolve) or the outcome `deferred` (planSync), never a miss. A title-level ref without
  hints (the hover card) reads the title-match cache by root id + season only, never a request.
  `searchMedia` is the Fix match search (paced, up to 10 results, nothing cached). Writes go through `scrobble_anilist::save_entry`
  (declares only the variables it sends: a JSON null clears a field), never demote a status, and
  delete only an entry Aura created that is still PLANNING. ToggleFavourite is a toggle: never retried,
  its outcome taken from its own payload (AniList's favourite reads lag a toggle), and an
  unconfirmed outcome blocks the next toggle of that title for 2 min (spec "Favourite read lag"). Every AniList call goes through one pacer that follows the server's
  `X-RateLimit-*` headers. `scrobble_simkl.rs` adds `simkl_list(scope, action)` (status, rate,
  planSync) over `/sync/ratings`, `/sync/add-to-list` and a list snapshot gated by
  `/sync/activities`; `status` with `detail: true` also reports the matched row's own Simkl id, kind
  and `watched` / `total` episode counts (parsed from the default `/sync/all-items` rows), for the
  Detail hero's Simkl row, which rates by that Simkl id alone. A status item may carry `season` /
  `episode`: for an anime series Rust scopes the match to that season's cour by its exact AniList /
  MAL ids (`season_scope`, through `anilist_list.rs` `season_cour_ids` and the Fribb map; Simkl keeps
  one row per cour), and reports `unresolved` (no exact cour) and the season's `parts`. The `seasons`
  verb returns one show's per-season watched / total / aired counts (POST
  `/sync/watched?extended=counters`, cached per account + Simkl id while the activities stamp holds,
  24 entries) for a non-anime show's per-season EP. `anilist_list` `resolve` also returns `parts`
  (`CourPart { offset, anilistId, malId }`, from `anime_id_map.rs` `split_season_parts`) for a season
  Fribb splits into parts, and candidates carry `part`. Frontend: `src/anilistStore.ts` (the AniList list snapshot, per-title resolve
  and media reads, score / favourite writes, Simkl rating), `src/anilistScore.ts` (import-free: the
  user's score format to and from AniList's 0-100 `scoreRaw`), `src/listSync.ts` (Queue -> AniList
  Planning / Simkl Plan to Watch, with a per-scope record of what Aura created so a Queue removal
  can delete only that; Simkl records carry the created Simkl id and are bound to the Simkl account
  the planSync reply names, a title started while queued is graduated (its record gives up the
  ownership a delete needs), and an
  entry this device deleted is tombstoned for 30 days against a cloud-pull resurrection; a title
  started with no answer yet is remembered (`twins`: only for a service with Queue sync on or an entry
  Aura created, and an id it can take; forgotten once Aura owns no entry there and no queued title can
  still make one, when it is queued again here, or after 30 days), and while a
  removal is pending the service is asked which entry it is, with a planSync add carrying `ask` that both Rust modules resolve as an
  add but never write (`exists` / `absent`); titles that cannot be asked without their details have
  them loaded then, and only then (`loadDetails`); checked by `scripts/check-listSyncRemovals.mjs`),
  `src/anilistImport.ts` (the manual import), `src/ScorePicker.tsx` (the
  rating popover, every score format, plus the AniList Favourite switch and the split-season Part
  switch), `src/AnilistDetailBlock.tsx` (the AniList hero dock, the second
  tier of an anime's Detail hero meta plate under the title facts, `AnilistHeroDock`, and the Simkl
  row under it for any title, `SimklHeroRow`, both on one `.aura-al-tier` subgrid; `useSeasonPart`
  holds a manual part pick in memory, 50 entries, per title + season; its "Not matched" segment and
  "By title" / "Your pick" chip open `src/FixMatchMenu.tsx`, the "Match on AniList" search popover),
  `src/anilistMatches.ts` + `src/anilistMatchWire.ts` (the user's Fix match picks: per account,
  keyed `${seriesRootId}:${season}`, synced as the `anilist-matches` namespace, backed up, and
  honoured by the Detail AniList / Simkl rows, the hover card, Queue sync, scrobbling, AniSkip and
  list import; the wire module is import-free, checked by `scripts/check-anilistMatchWire.mjs`;
  a pick never applies where AIOMetadata gives the season one shared `anilist_id`, and every
  consumer refuses it (the skip chain, AniSkip menu, Details tabs and list import through the
  import-free `src/pickOverride.ts`, checked by `scripts/check-pickOverride.mjs`);
  History rows never store a pick's pair: manual skip pushes and History sends read the current
  pick at send time through `src/pickSend.ts`, by the live stamp's rules, except that an episode
  with no season number is refused when a season 1 pick is held and no episode list can be had, where
  the live stamp, after its retries, falls back to the title-level pick if there is one),
  `src/titleMatchHints.ts` (which titles may send title-match hints, a movie only with an Animation or
  Anime genre or an anime-database id; Queue sync also needs `isAnimeMeta`;
  `scripts/check-titleMatchHints.mjs`),
  `src/simklStore.ts` (one title's
  Simkl list row for that row, keyed by season + episode: read once per Detail open, LRU 40 / TTL 3
  min, optimistic rating by the row's Simkl id, only for a title already on a Simkl list;
  `useSimklSeasons` for per-season counts, 20 entries / 3 min) and `src/styles/glass-anilist.css`. The hover card shows a one-line AniList
  summary (`AnilistHoverLine` in `CatalogHoverCard.tsx`).
  List freshness (AniList + Simkl): `src/listFreshness.ts` (the one module-level scheduler: consumer refcount,
  5 min timer, no check triggered by focus or visibility itself (a check that fell due while the window was
  hidden runs once when it shows again: user-approved, keep it), a 30 s manual gap; `useFreshnessConsumer`, `useListFreshness`,
  `checkListNow` returning `"gated"` inside the gap), `src/freshnessRules.ts` (import-free rules: `RECHECK_MS`,
  `MANUAL_GAP_MS`, `FAIL_RETRY_MS`, `nextCheckAt`, `spanStartAt`, `manualAllowedAt`, `pastStamp` for a stamp ahead
  of a stepped-back clock), `src/freshTime.ts` (import-free `formatAgo`, `formatReadAgo`, `formatCheckCountdown`,
  `formatShortWait`, `ringProgress`, `formatResetIn`; freshnessRules.ts also has the Simkl daily-limit hold's `quotaSchedule` /
  `quotaSpreadMs`), `src/simklBudget.ts` (what Rust last said about the Simkl daily-limit hold: `quotaUntil`,
  the local `budget` action after a `quota` error; in memory, never synced; no low-budget reserve; Rust's side is
  `scrobble_simkl.rs` "The daily request budget": `SimklBudget` per scope, the hold,
  `QUOTA_HOLD_MAX_MS` 25 h, `next_midnight_eastern_ms`; see conventions.md "Simkl's DAILY limit"),
  `src/FreshnessRing.tsx` + `src/styles/freshness-ring.css` (the drain is 44 timer-set inline steps, never a CSS
  animation, which would run a main frame every vsync), `src/reducedMotion.ts`. Stores expose read times
  (`anilistSnapshotFreshness`, `simklFreshness`, `forceSimklCheck`: a failed forced Simkl re-read keeps the row
  shown; a cached title error waits 2 min but is stale once a later read lands, a cached answer is stale once
  a newer snapshot's read time exists, and a per-season counts error is
  held while a status failure stands; a forced read inside Rust's 30 s floor after ANY caller's failed activities call answers `failed`, never
  the old rows as a success; the status reply's `checkedAtMs` is read under the same snapshot lock as its rows;
  a status read that overlapped a `rateSimklTitle` write never lands over it (`ratingWrites`) and the row re-reads
  once the write ends; a row Rust picked as the latest of several cours carries `latestCour` and the AniList score
  mirror never writes to it (`pick_latest_cour` compares only an id both rows carry, AniList, then MAL, then
  Simkl: a missing id never ranks lowest): a title-level anime read (no season, `{ imdb }` only, the hover card) of a title
  Fribb splits into cours takes the latest cour over every cour row, `title_latest_cour`, since the IMDb id sits
  on season 1's row only; never a season-0 row, `main_run_cour_ids`: a spin-off ONA Fribb lists under the series'
  IMDb id never speaks for it; nor an OVA, special, film or music video row, `SimklItem.is_side`, while a cour is
  listed: Simkl files those under the parent's TMDB id); `useListSyncStatus` (listSync) and
  `useListImportLastRun` (listImport, `aura:list-import-last:v1:<scope>`, stamped with the service username and
  hidden under another account by `lastRunFor`) feed the Settings well (never shown on
  the guest scope, which reads no list).
- **Subtitles + media**: `subtitles.rs` (OpenSubtitles v1: search incl. moviehash, download,
  add-to-mpv), `subsync.rs` (Live Sync cue lists: SRT / WebVTT / ASS parsing for external tracks,
  WINDOWED ffmpeg extraction for embedded ones), `media_controls.rs` (SMTC via souvlaki),
  `per_title.rs` (per-id volume / shader / track memory).
- **Story arcs**: `arcs.rs` (TMDB episode groups -> arcs, grouping selection, the command),
  `arc_align.rs` (the join, never by episode number; see `.claude/rules/story-arcs.md`), `arc_art.rs` (Fandom arc key art, curated
  TMDB-id -> wiki table). Devlog label `[arcs]`. The wiki table is a struct per show: `art` gates
  the key art (Bleach is listed `chapters_only`), `episodes` names the episode-infobox fields the
  manga-chapter feature reads (verified per wiki; `None` where unverified or unusable).
- **Manga chapters**: `manga_chapters.rs`, one tagged command `manga_chapters` (`series` / `arcs` /
  `episodes`). Series line from MangaUpdates' public API (`anime.start` / `anime.end`, parsed
  strictly: an unreadable string shows nothing, never the raw text; skip lists and "abridged" notes
  are accepted), matched through MAL's "Adaptation" relation (tenrai, `media_type` tells a light
  novel from its manga) and an EXACT normalized title with a trailing "(...)" dropped, several
  matches settled by MAL's credited author (`tenrai::manga_brief`) or first year, never "the
  earliest" (Jigokuraku). A novel-sourced anime gets the NOVEL record (volumes), never a manga's
  chapters; a manga-sourced one also gets the novel when its author matches (Slime). The series
  reply also carries MangaUpdates' seasons and `aura_seasons`, the season join through Fribb's MAL
  cours (`join_aura_seasons`, refuses on any numbering mismatch). Frontend contract for the season
  and source rows: `src/sourceLines.ts` (import-free, node-checkable) and `sourceFacts` in
  `mangaChapters.ts`. Arc ranges from the RENDERED infobox of the arc's Fandom page (`action=parse&section=0`),
  the arc reaching its page through `arc_art::resolve_arc_pages` (by page, never by episode
  number); a part ("Wano Country Part 2"), a combined name ("Water 7 & Enies Lobby Arc") or a
  one-chapter infobox never takes a range. Per-episode chapters from episode pages fetched 50 per
  request (`rvsection=0`), joined to Aura's episodes by AIR DATE with a title tie-break
  (`join_by_air_date`), never by number: wikis number episodes officially, Aura's addon may not
  (the One Piece 590 landmine again, `.claude/rules/story-arcs.md`). One Piece's episode pages carry no Japanese air date, so it
  gets arc ranges only, and an episode's hover shows its ARC's range, never an interpolated guess.
  LIGHT NOVEL per episode (2026-12-06): a wiki in `arc_art::WIKI_BY_TMDB` with `.novel(NovelFields)`
  (Re:Zero, Mushoku Tensei, Apothecary Diaries, Shield Hero, 86) gives each episode's novel volume
  and chapters; `parse_novel_field` reads only chapter numbers after "Ch"/"Chapter(s)" and a fixed set
  of named parts, keeps the VOLUME alone for anything else, and never reads a manga volume cited
  beside it; pages are "Episode N" or "Season S Episode NN" (`EpisodePages`), deduped by the page they
  land on, and joined main-run first (`join_main_run_first`: Cinemeta's same-day specials otherwise
  void the day). Same `episodes` reply (`novel_supported` / `novel`), same hover and player label
  (`episodeSourceHint`, `useEpisodeChapterLabel`); `live_novel` (ignored test) measures the join.
  Devlog label `[manga]`. Frontend: `src/mangaChapters.ts` (bounded in-memory store + hooks +
  formatting), shown as the "Manga" (and "Light novel" / "Novel") rows of the detail page's Details
  list (`src/DetailFacts.tsx`, its "Source material" group; `sourceFacts`, following the season picked
  in the episode list in Seasons view, series-level in Arcs view; "Checking" / "Not available" with
  the reason on hover rather than no row, for a manga-type source), on arc tiles and the open arc's breadcrumb
  (NOT beside the season picker since 2026-12-06: it clipped, and Source material carries it), in episode rows' HOVER text
  only, and next to the episode title in the player (read from the store, never fetched there).
- **Casting + live TV**: `cast/mod.rs` + `cast/castv2.rs` + `cast/dlna.rs` + `cast/hls.rs` +
  `cast/media_server.rs` (Chromecast via hand-rolled CASTV2 + DLNA + on-the-fly HLS transcode),
  `iptv.rs` (EPG fetch + Xtream password keyring).
- **Downloads**: `downloads/` (`manager.rs` registry + pump, `http.rs` direct
  transport, `hls.rs` the two HLS modes, `store.rs` `downloads.json`,
  `taskbar.rs` ITaskbarList3, `commands.rs` the five commands),
  `download_path.rs` (Windows path safety, standalone + tested). Devlog label
  `[downloads]`.
- **Settings + infra**: `settings.rs` (per-scope AppSettings + theme + HDR resolver; machine-local
  `gpu_acceleration` and the HDR trio live in `render.json`, read back over every scope), `api_keyring.rs`
  (user API keys in keyring), `backup.rs` (user-data export), `storage.rs`, `stats.rs` (lifetime counters `get_stats` / `bump_stat`, plus `save_stats_image`: the History Stats panel's share PNG, raw invoke body, into the screenshot folder; devlog `[stats]`),
  `crash_reporting.rs` (Sentry + minidump self-spawn), `runtime_deps.rs` (on-demand binary fetch; yt-dlp self-updates from signed upstream releases, state in `runtime/yt-dlp.state.json`),
  `tray.rs` (tray icon built per hide from the icon.ico frame for the taskbar's DPI), `popup_nav.rs` (in-app browser webview nav), `devlog.rs`, `log_export.rs`.
- **Watch history**: `history_store.rs` (one compact gzip file per scope under
  `app_data_dir()/history`, no entry cap, coalesced atomic writes, the cloud `history` blob's
  encode / decode; one tagged command `history_store`). A failed background write is retried with
  backoff. `sync.ts` keeps an `aura:sync:history-unpushed:<scope>` marker from a local edit until a
  push lands, and every completed pull republishes while it is set: only a local edit pushes
  history, so a push lost at exit or on the network had no other retry. Devlog label `[history]`.
- **Service status**: `service_status.rs`, one tagged command `service_status` (action `check`),
  behind the title-bar chip. It probes Aura's server (`/healthz`, the ONE host const), every
  installed addon's `/manifest.json`, the Watch Together relay's `/health`, and the debrid
  providers the user chose to monitor (`monitoredProviders`, a portable Aura setting) from a FIXED
  table of status endpoints in Rust, never URLs from the frontend. Provider answers are cached 60 s
  (a failed fetch 5 s); the frontend polls every 5 min. Two clients: the Aura / provider one is
  rustls `https_only(true)`; the ADDON one is deliberately not, because installed addons and the
  dev relay can be `http://` (a LAN or loopback addon, Stremio's "Local Files" on 127.0.0.1:11470,
  `ws://` relays), which matches every other addon fetch in `stremio.rs`. Addon URLs carry config
  tokens: they are logged only through `redact_sensitive_url` and never echoed back (the reply is
  index-aligned). An addon the list gains after a check read it gets one addons-only probe
  (`probeNewAddons`) that moves neither the 5 min poll nor any other addon. A full round that reads offline (Aura and
  every non-loopback addon and relay probe failed with no HTTP answer; `Probe.loopback` marks a probe to this machine)
  gets one retry 30-60 s later by rewinding the poll clock, and the retry earns no further one.
  WRAPPED addons: an addon whose LIVE manifest declares `behaviorHints.addonStatus` (read through
  `addonHints.ts` `useAddonHintsFor`, for every checkable addon, not only meta ones) is listed in the
  check's `nested` indexes, and beside its manifest probe Rust reads `<base>/api/status/addons.json`
  (12 s, 128 KiB, at most 40 rows, names and verdicts only, every URL-shaped word replaced). The rows
  render indented under the wrapper; a wrapped addon that is down only DEGRADES the chip (amber: the
  wrapper skips it and serves the rest), and a wrapped addon's failed real request in the last 30 min
  reads as degraded even when its manifest answers. Its `error` categories are worded in
  `src/nestedAddonStatus.ts` (import-free; `invalid response` gets a hover sentence), and a category Aura
  does not know is shown as it came, clamped to 40 characters, never dropped. Every age in those rows
  is read on the WRAPPER's clock (`nestedAge`: its `checkedAt` minus the timestamp, plus the time since
  the report arrived, Rust's `fetched_at`), never this machine's clock against the server's. A hint that lands after the addon's last probe
  makes it count as new once (`probeNewAddons`). Devlog label `[status]`.

### Frontend (`src/`)

- **Shell + router**: `App.tsx` (~7.4k LOC orchestrator: router, library load/normalize, auth,
  fullscreen, watch-together room state, scrobble + auto-advance, Next-Up / EOS Spotlight, addon
  sync, session-route restore), split since 2026-12 into `src/app/` (moved verbatim; App keeps
  every hook call in place and passes each piece a `ctx` of that render's values). The split
  lowers EDIT risk only, not re-renders: a custom hook's `useState` is still App's state, so
  `liveReconnecting` / `vodReconnecting` / `breakWasTruncation` (useStreamRecovery),
  `homeSearchActive` (useDiscordPresence) and `prescanTick` / `prescanCasting`
  (useNextEpisodePrescan) re-render all of App on every change, exactly as before. They flip a few
  times per stream drop, Home search or episode, so they were left there. To narrow one, publish it
  through a small external store (`useSyncExternalStore`, like `playbackClock.tsx`) read by the leaf
  that draws it, and keep the effects where they are (an effect moved into a child component runs
  before App's own, which changes their order). The pieces:
  `usePlayback.ts` (the mpv playback-update hook and stream health / EOS detectors; the playhead
  stays in `playbackClock.tsx`), `playStream.ts` (handlePlayStream's body: resolve, resume prompt,
  load_video and the whole OP/ED skip chain; App keeps the useCallback and its deps), `skipChain.ts`
  (skip_detect wire types, the AniSkip cache, the chapter poll, PublicMetaDB fetch, theme-song
  join), `useNextEpisodePrescan.ts`, `useThumbPrewarm.ts` (keeps the seek bar's preview loader off a
  starving stream; rules in `src/thumbGate.ts`, calls in `src/hoverThumbs.ts`), `useStreamRecovery.ts` (Live / VOD auto-retry, truncation
  edge), `useCardContextMenu.tsx` (the card right-click menu, incl. Reset Progress),
  `useDiscordPresence.ts`, `useDeepLinkRouting.ts` (incl. the OAuth landing), `NotificationsBridge.tsx`,
  `PageColumn.tsx` (the page router column, memoized through playback), `appHelpers.ts`,
  `appVersion.ts`. `main.tsx` (entry; installs the capture-phase contextmenu
  suppressor BEFORE React mounts), `TitleBar.tsx`, `NavSidebar.tsx` (the left rail: one glass surface
  holding, top to bottom, `NotificationsBell.tsx` (its side sheet and arrival bubble sit flush with
  the rail's top and grow downward: `NotificationsPanel.tsx` `railPopupTop` / `railOrigin`; the
  bubble is centred on the row and shows on any page while the rail is visible and the window is
  shown (not under a Detail page or in playback), held otherwise by
  `NotificationsContext` `setPopupHold`, fed by `src/app/NotificationsBridge.tsx`, and on the bell
  side by the Home search dim and any open `aria-modal` dialog; a waiting bubble is `inert`),
  `AccountButton.tsx` (User Panel + ProfilePopover), `PartyButton.tsx` and the nav, under ONE hover
  droplet for the whole rail (`useRailDroplet`); rows `RailRow.tsx`, geometry and popup anchors
  `railLayout.ts`, styles `styles/glass-rail.css`), `ThemeEngine.tsx`,
  `ErrorBoundary.tsx`, `pageLayout.ts` (shared `PAGE_CONTENT_MAX_W`), `popPresence.ts` (shared
  mount / enter / exit hook for transition-driven panels: ProfilePopover, WatchTogetherPanel).
- **Player**: `PlayerOverlay.tsx` (~4.3k LOC in-player UI), `SourceSwitcher.tsx`, `SubtitlePicker.tsx`,
  `AniSkipMenu.tsx`, `EosSpotlight.tsx` (end-of-stream next-up / end-card), `NextUpCta.tsx`,
  `ResumePrompt.tsx`, `PlaybackEngineGate.tsx`, `realGlass.ts` (measures the bar and open docked
  menus for the "Real glass over video" shader and marks the surfaces it draws under; SHELVED behind
  its `REAL_GLASS_AVAILABLE` flag, which hides the Settings row and keeps every `player_glass` call off).
- **Views (`src/views/`)**: Home, Library, Queue, Discover, Live, Calendar, History, Detail, Search,
  Addons, Settings, Onboarding, CatalogPage. Live subviews in `src/views/live/`
  (Guide, MultiView, PlaylistForm). `DetailView.tsx` takes a `closing` prop (set by App's
  `closeDetail` while the instance stays mounted, inert, fading over the page beneath) and exports
  `DETAIL_EXIT_MS` (220 ms, the fade length App waits before unmounting it).
- **History Stats panel**: `StatsPanel.tsx` (lazy, opened from the History header's "watched"
  chip; modal `.aura-float-glass`, content cards in `styles/glass-stats.css`; it holds the old
  Settings > About "Lifetime" counters), `stats/aggregate.ts` (import-free, node-checked: one
  O(n) prepare per history change, one O(n) pass per period / type pick; watched time =
  `watched_seconds` capped at `duration`, skips count as skips; classification is the History
  pills' own), `stats/format.ts` (fixed per-type colours, labels), `stats/shareImage.ts` (the
  Copy / Save PNG: posters drawn only through the `/img` proxy's CORS, else left out).
- **Onboarding**: `views/OnboardingView.tsx` (the setup wizard: welcome + import, look, playback,
  addons, tracking; modes "first-run", "addons-only" from Addons > Suggested addons, "rerun" from
  Settings > Backup & Restore > Run setup again) and `onboarding.ts` (completion flag
  `aura:onboarding-completed-v1`, never renamed; progress `aura:onboarding-progress-v2`). Every
  choice is applied live through the same helpers Settings uses. The wizard shipped until 2.3.2 saved
  its audio pick as a one-entry `audio_priority`, dropping "original"; `audioPriorityRepair.ts`
  (called from App's `applySettingsScope`) fixes that shape ONCE PER ACCOUNT after the scope's first
  pull (`settingsCloudSettled` in sync.ts): the synced backend flag `audio_priority_repaired` (written
  in the same patch as the list, never turned off by a pull in `writeSettingsBlob`, kept by
  `reset_settings`, not in export / import) says it ran; the old per-device marker
  `aura:audio-priority-repair-v1:<scope>` still stops that device from repairing. A real change parks
  a device-local "Audio order updated" bell notice (`aura:audio-order-notice:v1`, raised by
  `useAudioOrderNotice.ts`) whose Undo (`undoAudioOrderRepair`, NotificationsPanel) restores the old
  list through `patchBackendSettings`, only for the same account and only while the list is still
  the repaired one. The shape test and the notice copy are the import-free `legacyAudioPriority.ts`.
- **Glass light and Home cards**: `glassGlint.ts` + `public/aura-glass-rim.js` (the cursor light: a
  glint on the rim point nearest the pointer, visible surfaces only, paced, held during a user scroll;
  tune `glassGlowTune` defaults 125% / 25% / 300 px with a `rev: 2` migration in `auraSettings.ts`),
  `CinemaRows.tsx` (CatalogCard, ContinueWatchingCard: CW bar tinted like the detail page's progress
  bar, no latest-aired marker, faux frost and only the bezel lit on CW cards, poster track above the
  rating-chip band), `WatchedBadge.tsx` (one 26 px frost watch mark / one 22 px solid badge for every
  state), `cardGlow.ts`; the card menu's "Reset Progress" lives in `src/app/useCardContextMenu.tsx` (it dispatches `aura:cw-clear`, handled in App.tsx).
- **Brand / logo** (the neon glass A, 2026-12-10; replaced `AuraLogoA.tsx`): `brand/auraMark.ts`
  (import-free, checked by `scripts/check-auraMark.mjs`: the mark's path data, FULL and SMALL
  variants, tile, fixed neon stops, the key light, `BEVEL`, and `markSvg` for every static render),
  `AuraLogo.tsx` + `styles/aura-logo.css` (inline SVG, `data-glass-light="logo"` so the cursor is a
  second light; SMALL below 36 px, the tile at 40 px and up; `tier="bevel"` for the boot splash,
  LandingView and Settings > About (`breathe`, a bloom swell, is no longer used); used by BootSplash,
  LandingView, AccountButton (rail 22, popover 36) and Settings About). IDLE MOTION on every in-app
  logo (`idle`, default on; BootSplash passes false): the aurora tide (pre-rendered copies of the mark,
  the neon rotated, crossfaded with plus-lighter); `logoIdle.ts` is the ONE shared JS clock (10 Hz;
  stops while scrolling, away, user-idle, hidden or off screen; still under reduced motion, GPU off,
  High Contrast; never CSS keyframes; while moving it snaps each logo root onto whole device pixels,
  `snap()`, or the composited layers read soft at 125 / 150%) and `logoIdleMath.ts` the pure numbers
  (tide weights, the cursor handover `idleMix`), checked by `scripts/check-logoIdle.mjs`. Generated,
  never hand-edited:
  `scripts/logo/render.mjs` writes `src-tauri/icons/*` (through `pnpm tauri icon`, then its own
  `icon.ico`: 32 first, then the TILE-LESS small icon of `scripts/logo/small.mjs` at 16 to 48 px (the A
  filled with the neon, drawn at 16x and box-filtered) and the tile at 64 / 256; every other
  small PNG keeps the tile, re-rendered at size) and
  `src/assets/aura-icon.png` (FULL, 128) plus `aura-icon-small-26.png` / `-52.png` (SMALL, the Stats share
  card's watermark at canvas scale 1 / 2); `scripts/logo/splash.mjs` writes index.html's pre-React splash (the mark
  between the `aura-logo:begin` / `aura-logo:end` markers, check-auraMark checks it) and the boot splash's PRISM
  SWEEP: its CSS (masks from the paths) into index.html's `aura-splash:head` region and `styles/aura-logo.css`'s
  `aura-splash:css` block, the overlay (`SPLASH_FX_MARKUP`, auraMark.ts, also drawn by BootSplash.tsx) and the
  phase-lock script (`--check` fails when any of it drifts);
  `scripts/logo/overlay.mjs` compares the vector to the source artwork (stroke-mask IoU). The rules
  (logo light tier, bevel, splash hand-off, idle motion): `.claude/rules/ui-logo.md` "Logo surfaces".
- **Dropdown and title tips**: `GlassSelect.tsx` (the one single-choice dropdown, a portalled glass list),
  `nativeTitleTip.ts` (draws every plain `title=` as the glass tooltip; installed in `main.tsx`).
- **Settings shared pieces** (used by Settings and the wizard): `settingsControls.tsx` (ToggleSwitch,
  SettingDropdown, SettingToggle, SettingText, AttachedSettings, SegmentedControl (the one glass
  segmented control: rim-lit track, thumb sprung on `--lg-springy`, a radiogroup), ChoiceList (radio
  rows that can carry a chip), the Advanced tag), `backendSettings.ts` (`patchBackendSettings`: the
  one backend write path and its events), `HdrModeSetting.tsx` (the HDR mode row: Convert / Send HDR
  as radio rows, the Recommended chip and the Windows display-check chips in the upscaler's
  `PlayerMenuChip` look), `hdrMode.ts` (`setHdrMode` / `setHdrPeakNits`: the one HDR write path,
  backend patch plus `apply_hdr_settings` plus `aura:hdr-mode-changed`; the device-local first-run
  default, the Off-to-Convert migration and the offer flags), `useHdrPassthroughOffer.ts` (the
  one-time "Send HDR?" bell offer, mounted in `src/app/NotificationsBridge.tsx`; its id never syncs),
  `GlassStyleSetting.tsx` (the Material style / Cursor glow rows; the options are shown as Matte, stored "frosted", and Clear, stored "liquid"), `useMaterialNotice.ts` (the
  one-time "New look options" bell notice for installs from before the material choice, owed by
  `auraSettings.ts` `decideGlassDefaults`, mounted beside the HDR offer; device-local, as are its
  keys `aura:glass-defaults:v1` and `aura:material-notice:v1`),
  `languages.ts` (`LANGUAGE_OPTIONS`; `SUBTITLE_LANGUAGE_OPTIONS` adds Off), `ScrobbleAuthRow.tsx` (AniList / Simkl sign-in row; the
  sign-in start itself is `scrobbleSignIn.ts`, shared with the notification Reconnect),
  `applySettingsImport` in `settingsTransfer.ts`, `THEME_SWATCHES` in `ThemeEngine.tsx`.
- **Detail hero backdrop**: `heroBackdrop.ts` (the per-title override store and the synchronous,
  network-free candidate list) and `HeroBackdropPicker.tsx` (the portalled picker panel), raised by
  right-clicking bare hero area on the detail page. The override is read at every hero latch site
  (see "Hero art latch" in `DetailView.tsx`).
- **Service status**: `ServiceStatusChip.tsx` (the title-bar chip and its panel, which replaced
  `SyncStatusChip.tsx`), `serviceStatusStore.ts` (App publishes the addon list there instead of
  threading a prop through `TitleBar`).
- **Subsystem modules**: live TV in `src/iptv/*` (M3U / Xtream / XMLTV parse, EPG store + worker),
  watch-together in `src/watchTogether/*` (WebSocket to the `watch-relay/` Cloudflare Workers + DO
  relay), casting via `cast.ts` + `useCastSession.ts`, notifications in `Notifications*.tsx`
  (ring buffer + background scanner), updater in `updater*.ts` + `UpdatePopup.tsx` + `Changelog.tsx`.
- **Downloads**: `downloadsStore.ts` (projection of the Rust list),
  `downloadsPanel.ts` (open/closing/closed), `DownloadsButton.tsx`,
  `DownloadsPanelHost.tsx` (portalled to body), `DownloadRow.tsx`,
  `downloadsMenu.tsx` (the shared stream-row menu builder),
  `DownloadsClosePrompt.tsx`, `DownloadsRelinkBridge.tsx`.
- **Data / caching**: `metaCache.ts`, `persistentCache.ts`, `libraryNormalize.ts`, `auraSettings.ts`,
  `settingsTransfer.ts`, `sessionRoute.ts`, `catalogHoverStore.ts`, `releaseSignalStore.ts`,
  `historyStore.ts` (mirror of the Rust `history_store.rs` file), `streamMeta.ts`, `streamReport.ts` (addon messages
  into the search report behind the Streams count, `StreamSearchReport.tsx`), `aiometadata.ts`, `mangaChapters.ts`. See "Caching boundaries".
- **Addon election**: `addonElection.ts` owns "which addons can answer this, in what order":
  Stremio's resource / type / id-prefix gates (failing open on empty cached fields) in plain
  addon order, except meta, which is tiered (declared prefix match, then the pinned or
  first-declared provider for ids nobody declares, then prefix-less catch-alls, then stale
  entries). Also the fail-closed search election, the Settings overrides (`applyOverride`,
  which `streamQueryAddons` wraps) and the provider-picker predicates.
- **React Compiler trial (build flag, OFF by default)**: `vite.config.ts` adds
  `babel-plugin-react-compiler` (1.x, `target: "19"`) to plugin-react's Babel pass only when
  `AURA_REACT_COMPILER=1`; normal `pnpm dev` / `pnpm build` / `tauri build` are unchanged.
  `panicThreshold: "none"`, so a function the compiler cannot handle is left as written (a
  bail-out), never a broken build. A build prints `[react-compiler] compiled N, bailed M` plus the
  bail-outs grouped by category; `AURA_REACT_COMPILER_LOG=1` lists each one as `file:fnLine (at
  errorLine)`. Opt a component out with `"use no memo";`. First run (2026-12-04, 2.5.0 tree):
  495 functions compiled, 129 bailed (347 errors), main chunk 2,657 kB -> 2,875 kB (+8%, gzip
  837 -> 926 kB), build time about 2.3x. Most of the big components bail: `App` and the
  DetailView / Episodes / SkipController bodies on `eslint-disable react-hooks/exhaustive-deps`
  (75 in `src/`, any one skips its whole component), `HoverPanel` / `AnilistHeroDock` /
  `HeroCarousel` on render-time ref reads or writes (`Refs`, 32 functions), and `PlayerOverlay` / several SettingsView rows on
  compiler `Todo`s (try/finally, `as` keys in object literals). Not runtime-tested; do not turn it
  on by default without a profiled A/B in the real app.
