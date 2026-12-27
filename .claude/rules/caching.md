---
paths:
  - "src/metaCache.ts"
  - "src/persistentCache.ts"
  - "src/historyStore.ts"
  - "src/sync.ts"
  - "src/watchedSync.ts"
  - "src/userDataBackup.ts"
  - "src/releaseDates.ts"
  - "src/movieEarly.ts"
  - "src/availableEarly.ts"
  - "src/airingCheck.ts"
  - "src/useAiringStreamCheck.ts"
  - "src/scrobbledStore.ts"
  - "src/heroBackdrop.ts"
  - "src/sessionRoute.ts"
  - "src/views/AddonsView.tsx"
  - "src/anilistMatches.ts"
  - "src/anilistMatchWire.ts"
  - "src/listSync.ts"
  - "src/anilistStore.ts"
  - "src/simklStore.ts"
  - "src-tauri/src/history_store.rs"
  - "src-tauri/src/sync.rs"
  - "src-tauri/src/backup.rs"
  - "src-tauri/src/release_dates.rs"
  - "src-tauri/src/addons.rs"
  - "src-tauri/src/stremio.rs"
  - "src-tauri/src/anilist_title_match.rs"
  - "src-tauri/src/anilist_list.rs"
  - "src-tauri/src/scrobble_simkl.rs"
---

# Caching boundaries (full)

> Moved verbatim out of the root CLAUDE.md (2026-11-17). Path-scoped: Claude Code loads it when a file matching `paths` is read or edited; for anything else, read it before changing: any cache, persisted store, history_store.rs / historyStore.ts, sync.ts, backup.rs, addon manifest refresh and Stremio collection writes.

# Summary (moved verbatim out of the root CLAUDE.md, 2026-12-14)

## Caching and stored data

Every cache is bounded (size cap AND eviction or TTL). The full list of caches, keys, TTLs and caps,
and the long rules below, are in `.claude/rules/caching.md`: read it before touching any cache, sync.ts,
backups, history or the Stremio collection write. Rules that cause data loss when broken:

- **Watch history is user data, not a cache, and is uncapped.** Rust owns it (`history_store.rs`, one
  gzip file per scope); an unreadable file is NEVER an empty history; anything that treats the list as
  authoritative awaits `historyReady()`, and an empty pre-hydration list is never pushed.
- **Stremio collection writes** (add, remove, reorder, manifest refresh) hold `COLLECTION_WRITE_LOCK`,
  refuse partial reads, and the shown addon list is never shrunk by an unconfirmed read. One manifest
  stremio-core cannot parse locks the user's addon list in every official app.
- Cloud sync: a push with no etag sends a null If-Match (an unconditional overwrite), so it is held
  unless the last pull answered 404.
- Machine-local settings (`download_dir`, `screenshot_dir`, and `gpu_acceleration`, `hdr_mode`,
  `hdr_enabled`, `hdr_target_peak_nits`, whose home is `render.json`) never sync. Leaving a key out of `PORTABLE_*_FIELDS` is NOT enough (those gate file
  export / import only, and `update_settings` shallow-merges whatever the cloud sends): a new
  machine-local key is deleted from the outbound blob in `readSettingsBlob`, pinned to the LOCAL value in
  `writeSettingsBlob`'s patch, and listed in `MACHINE_LOCAL_BACKEND_KEYS` (all in `sync.ts`).
- Skip detection result cache: any path that deletes `skipdetect-v1.json` must call `forget_prescanned`.
- A failed TMDB release-date lookup is never cached long. "Is it aired" reads go through `releasedMs`,
  never a bare `Date.parse(v.released)`.
- A `removeItem` under a live `PersistentCache` is written back; clear it through `clearPersistentCache`.

# Full rules

## Caching boundaries

Bound every cache (see "Performance and memory" in the root CLAUDE.md).

- **Library**: localStorage warm-start in `App.loadLibrary` (keyed by `auth_key.slice(0, 12)`), plus
  a 5-minute focus-refetch debounce, plus a 5-minute `recentlyCleared` overlay that re-zeroes
  `state.timeOffset` for ids cleared in the last window (Stremio's `datastoreGet` is eventually
  consistent on `_mtime`, so a fresh fetch within the window can return stale non-zero state).
  The library snapshot is NEVER the source of a Rewind write: `aura:cw-clear` (the CW X, Reset
  Progress) re-reads the account with `library_get` first and hands `libraryClearProgress` that
  title's fresh RAW records (milliseconds untouched). No record left (removed elsewhere; library_get
  omits removed rows) drops the title locally and writes nothing; a failed or empty read writes
  nothing and rolls back. `libraryClearProgress` itself never writes without a raw record.
- **Library reads**: a read that brings back the list on screen keeps the array's identity (`sameRows`),
  so nothing keyed on `library` runs. Work every read must start, or a fact that depends on the clock,
  uses `src/app/libraryReads.ts` (`useLibraryReadEffect`, `useLibraryPerRead`, `useAiredCount`).
- **Home rows** (`ROW_MEMO`, HomeView.tsx): per account, 100 rows, 10 min, in memory; shown at once on a
  return to Home and always fetched again. **Manifests** (`stremio.rs`): 24 h for every caller, kept to
  72 h for Home's first paint alone (`allowStale`), which refetches and emits the Tauri event
  `aura:addon-manifest-refreshed` when the rows changed. Capability hints never read an expired one.
- **metaCache.ts** writes are debounced 500 ms, then wait for idle (at most 2 s), and flush on `pagehide`;
  entries enter and leave only through `setEntry` / `refillCache`, which keep the id index. DetailView
  paints its first frame from it (`cachedMetaFor`) and always revalidates.
- **metaCache.ts** (`aura:meta-cache:v2`): TTL 4 h series/anime, 7 d movies, 90 s nulls; cap ~800
  entries (~1.5 MB); 500 ms write debounce; null entries not persisted. A meta whose videos embed
  their own streams lives 3 min (`TTL_EMBEDDED_STREAMS_MS`) and is never persisted.
- **persistentCache.ts**: generic TTL + size-capped store (AniSkip uses it at 3 days / 600 entries,
  dropping the oldest 25% on overflow; negative misses are never cached).
- **IntroDB** (`aura:introdb-cache:v1`, `src/introdb.ts`): positive answers only, 3 days / 600
  entries, keyed `${imdb}:${season}:${episode}` per numbering asked. Rust (`introdb.rs`) keeps an
  in-memory map capped at 400 (oldest quarter evicted): hits 3 days, "no data" 30 minutes,
  network / 429 / 5xx never cached. A successful submit drops that key on both sides. Segments are
  cached WITHOUT the per-file duration check; `fitCrowdToDuration` (`src/skipWindows.ts`) applies it to every crowd source inside
  `mergeChapterSkipWindows` once the duration is known (and again in `finishWithChapters` when mpv
  reports the duration only after the chapter poll gave up: the crowd rows are re-fitted and the
  chapter windows re-derived against it).
- **Skip detection** (Rust, under `app_data_dir()`, atomic writes, oldest first, one process lock):
  `animethemes-v1.json` (MAL -> theme list; hits 7 d, misses 1 d, network errors never cached, cap
  300), `theme-fp/<audio_id>.bin` (fingerprint + valid mask + length + audible lead / trail, never
  the audio; 90 d, cap 400) and `skipdetect-v1.json` (the final per-file result keyed by Stremio id,
  release identity and duration to 0.1 s, a duration within 0.03 s of a bucket boundary also
  reading the ONE adjacent bucket, accepted only when that entry was keyed within the same 0.03 s
  (`cache::neighbour_duration`, `Snapshot::keyed_duration`); 30 d, an abstention 24 h; a Layer 3 window standing in for
  a theme the cour's list does not have lives no longer than that list answer: 24 h after a list miss,
  7 d when the list answered without a theme of that kind; cap 2000). An entry records the kinds and MAL id it was computed
  for and answers only a request it covers. The result cache is the only fix for a slow link. No in-memory mirror of results, so Settings > Storage's "Skip detection cache"
  clear cannot be undone by a stale copy; the one in-memory state is the pre-scan's `PRESCANNED`
  session record (what was pre-scanned, never results), which the clear empties through
  `forget_prescanned`; any new path that deletes `skipdetect-v1.json` must call it too. A result
  write from a job that started before a clear is refused (`cache::put_result_since`, the clear
  generation checked under the cache lock), so a write already in flight cannot refill it. Excluded from backups by construction.
- **Episodes available early** (`aura:available-early:v2`, `src/availableEarly.ts`, cap 200, device-local):
  an episode whose stream fetch (detail page, Next-Up pre-resolve) returned at least `MIN_EARLY_RELEASES` (2)
  DISTINCT releases while its listed `released` was still ahead, by at most 4 days. `countEpisodeEvidence`
  skips season packs and status rows and merges rows sharing a torrent hash, a normalized file name, a byte
  size or an AIOStreams release group into one release; releases with no group count as one between them. Never back to "any one row": a single Debridio
  Scraper row marked The Apothecary Diaries S03E10 aired a day before it aired (2026-12-03). v1 records
  (made on one row) are dropped on load. `releasedMs` (the date every aired / next-to-air read
  goes through: `isVideoAired`, `nextAiringEpisode`, `airingInfo`, Next-Up, the CW countdown) then
  counts it aired from that moment; an entry is dropped once its listed date passes. Why: AIOMetadata
  dated TYBW S4E10 1.5 days after Cinemeta, and CW counted down to an episode the user could play.
  Read new aired checks through `releasedMs`, never a bare `Date.parse(v.released)`.
  The airing check (`src/airingCheck.ts` pass, `src/useAiringStreamCheck.ts` hook in App.tsx) feeds it
  without the user opening anything: every 10 min while visible, never while playing or hidden, a library
  series whose next main-run episode is LISTED within 24 h gets one `fetch_streams` for it, at most once
  an hour per episode, 6 queries and 10 meta fetches per pass (a show without a cached detail is fetched
  only when it is in Continue Watching or the cloud's next_aired is in the window). Each query is a full
  stream-addon fan-out (debrid checks included): keep those caps. DevConsole `[airing-check]`.
  During playback (a binge, when the check is paused) `resolveNextEpisode` covers it: caught up, it probes
  the next episode listed within 24 h (`probeListedNext`, at most every 5 min per episode, so the early
  pre-scan lookup, the 50 % retry and the end screen each get one) and hands the stream it picked on, so a
  hit costs one fan-out, not two. The end screen never waits on it: it shows its caught-up card from the
  cached meta (`{ probe: false }`), then runs `probeNextEpisode` and swaps in the Next-Up card on a hit.
  The cloud's `next_aired` ids follow the cloud's own source's numbering, not the local meta addon's, so "is the cloud's next episode already out" goes through `cloudNextIsOut`
  (by id, else by date against a recorded local episode), never a bare `availableEarlyAt(sig.id)`.
- **Calendar meta**: 24-hour module-level `Map` keyed by `${addonUrl}::${type}::${id}`.
- **Movie release dates** (`src-tauri/src/release_dates.rs`, `src/releaseDates.ts`, `src/movieRelease.ts`): the
  frontend caches per IMDb id (cap 500): 5 min for an all-null answer or one whose TMDB lookup FAILED (`tmdb:
  "failed"`), 6 h otherwise. Rust has no cache. The source order is TMDB's per-country release_dates for the
  Windows "Country or region" (`GetUserGeoID` + `GetGeoInfoW`, else the locale's country, else US; NEVER
  `GetUserDefaultGeoName`, a Win10 1709+ load-time import that stops aura.exe starting on older Win10), then US, then the
  earliest country, then MDBList, then the +45-day estimate. MDBList is the LAST source on purpose: it gave Nolan's
  The Odyssey a digital date of 2026-11-07 against TMDB's and Universal's 2026-11-17, and Aura then showed the film
  as already digital. Never let a failed TMDB answer be cached long: it is answered from MDBList alone. The film is
  found by `/find` on the IMDb id only, never the addon meta's `tmdb_id` (it can be a SERIES id). Re-release rows
  and rows over 730 days after the first of their kind are not the release; another country's digital date before
  the user's OWN theatrical run is dropped. Dates are local calendar days (local midnight), not UTC instants. Every
  date shows its basis: Confirmed (a TMDB row), Reported (MDBList or the addon), Estimate. "In Theaters" lasts
  until a known digital date (365 days at most), else 120 days; no source publishes a run's end, and its hover
  says so. Devlog label `[release-dates]`.
- **Movies out early** (`aura:movie-early:v1`, `src/movieEarly.ts`, cap 100, device-local): a film whose copies are
  out before its official digital date (Nolan's The Odyssey leaked 2026-11-07, ten days before its US digital day).
  A leak never moves the official date; the Digital countdown shows "Out early" beside it. The check is the DETAIL
  PAGE's own movie stream fetch (user's call: no background fan-out); the Digital countdown says "Checking for early
  copies" while it runs, and the hover panel only reads what it left. Evidence, strongest first: AIOStreams' "Early
  Release" notice (`streamData.code: "earlyRelease"` + `data`) or a stream it flagged (`streamData.earlyRelease =
  { source, evidence }`, Rust `StreamEntry.early_release`) is Verified with source leakDetected / leakRecord or a
  proof file (`evidence: true`, a runtime match), else (source "bypass") Unverified; without AIOStreams, home-release
  rows (WEB-DL, BluRay, REMUX, ...) are Unverified (a same-name film's files or another country's real release look
  the same, so the bare scene tag WEB counts), theater rows (CAM, TS, TC) and unlabelled rows are notes. Only an
  AIOStreams-backed record (Verified, Unverified-by-bypass) holds against a weaker answer; a guessed one is replaced
  by the next real answer. An answer missing an addon that was asked (`StreamMetadata.failed_addons`: send error,
  non-2xx, bad JSON, a panic; such failures leave no message) records only an early release. The check runs once the
  dates have landed, against the Digital countdown day; on the +45-day Estimate (no digital date announced) the record
  carries `estimate` and a find reads "Streams available", never "Out early" (nothing official to be early against).
  Readers show a record only for the same day AND basis it was checked against (`earlyRecordFor`), and a hold applies
  only within one. The hover panel shows a quiet "Not checked for early copies yet" ("... for streams yet" on the Estimate) line under the
  Digital countdown for a film it could show a check for and has none; each countdown has its own line there and on the
  detail page (under the facts row), so a countdown never shares a wrapped line with another. The stream-list note describes the list shown, not the stored record. The dedup in
  `fetch_streams` carries a dropped duplicate's `early_release` onto the kept row. An early release lasts until the
  official day (at most 120 days); anything else 6 h. AIOStreams
  sends `streamData` only with PROVIDE_STREAM_DATA on (or to an "AIO" User-Agent). Notices are matched by
  `StreamMessage.code` ("digitalReleaseFilter", "earlyRelease"), never by wording, except an older AIOStreams with
  no code (`isDigitalReleaseFilterNotice`). A pseudo-stream with a code and no address is a notice whatever its
  `type`; one with an address stays a stream.
- **sessionRoute.ts** (`sessionStorage`): active nav tab + open detail target so Ctrl+R/F5 restores
  the page you were on; cleared on app close (cold start opens Home).
- **Notifications** (`aura:notifications:v1`): ring buffer capped at 200 entries. Device-local entries
  (update notices, the HDR offer, the material and audio order notices, DevConsole `notifysend` tests
  under `devtest:`) never leave the device: `isDeviceLocalNotification` in sync.ts.
- **Watch history** (`history_store.rs` + `src/historyStore.ts`): user data, NOT a cache, and
  deliberately UNCAPPED. One gzip file per scope, `app_data_dir()/history/<scope>.history.gz`:
  a versioned compact form (every string interned once, field names and kinds stored once per
  row shape, an ISO timestamp kept as a ms delta ONLY when it round-trips byte-exactly through
  JS `toISOString`, else as a string, since `played_at` is half of the removal key), measured
  25.8 KB for the real 650-row history (380 KB as JSON), 229 KB at 10k rows, 2.2 MB at 100k.
  Rust owns the file and holds ONE scope resident; writes are coalesced (1.5 s) and atomic, with
  a synchronous flush on exit (`flush_blocking`, CloseRequested) and before an updater install.
  "Durable" means LANDED, not snapshotted: the exit flush, a scope swap and the migration go
  through `make_durable` (holds WRITES, so it waits out a write in flight, then compares the
  resident generation with the one on disk), a swap whose old scope cannot be written is
  REFUSED rather than dropping its rows, and after `flush_blocking` every call writes before
  returning. A file that EXISTS but cannot be read (AV / backup / OneDrive holding it, an I/O
  error) is never an empty history: the scope is resident as unreadable, nothing is written
  for it, `load` and every op but `append` fail (the frontend retries forever, 30 s apart after
  three quick tries, and the History view says so), and appends are kept and also written on
  every append to a sidecar, `<scope>.history.pending.gz` (a crash or updater relaunch has no exit
  path), merged where the scope next becomes resident and removed only by a landed write holding
  its rows. A play whose scope swap was refused is parked in Rust (`PARKED`, cap 500) until the
  swap or the exit flush. A file that does not decode is set aside as `.gz.bad` only if that rename
  works (else unreadable), and the load reports `recovered`: sync.ts then pulls history with no
  If-None-Match and nothing is pushed until a cloud merge (or a 404) lands. That latch is persisted
  (`<scope>.history.recovering` beside the file, written before the rename, none for a guest): a
  restart or scope swap reports it again, even once a play has written a new file, and it goes only
  when the merged rows are on disk or the pull found no cloud copy (`cloud_absent`). A signed-in
  scope with NO file takes the same latch at discovery, on whichever op reads first, because a
  persisted etag vouches for a file that is gone (`latch_missing_file`). MergeCloud writes
  synchronously when rows changed, so an etag never gets ahead of its rows. Each set-aside records
  its time in `<scope>.history.setaside` (guests too, up to 3), and backup.rs `prune_dir` keeps the
  newest auto snapshot older than each time, so snapshots of a near-empty history cannot roll out
  the last good one. A history Clear PUBLISHES the empty list and takes a snapshot first
  (`clearHistoryChecked`, which aborts without one); Settings > Storage no longer clears history, manual-state, skip-marks
  or notifications (2026-12 trim).
  The frontend keeps the synchronous API over an array hydrated by `load` and sends only small
  mutations, all through ONE promise chain; while a load / carry-over / cloud merge is in flight
  later writes are logged and replayed onto its result (do not "simplify" that away: it is what
  keeps a play made during startup or a pull). Anything that treats the list as authoritative
  (cloud push or merge, backups) awaits `historyReady()`; an empty pre-hydration list must never
  be pushed. Migration: the first load sends the scope's old localStorage copy
  (`aura:history:<scope>`), Rust unions it in, writes, reads back, and only on `verified` is the
  key removed (idempotent, so a crash just repeats it); if that write did not verify, a scoped
  `flush` is retried (and right after every remove / clear) and the key goes once it verifies,
  because a key left for the next launch would union back every row removed meanwhile. Cloud
  `history` blob: a JSON ARRAY of the newest rows in plain form (<= 500 / 256 KiB) followed by
  ONE element `{"v":2,"enc":"gzip-b64","n":N,"data":...}` holding the rest, built and read in
  Rust (history_store.rs "WIRE SHAPE"); legacy plain arrays and a bare envelope still read. The
  plain head is load-bearing: v2.2.4 pushes its whole list on its first local edit and merges
  only arrays, so a bare envelope let a fresh old install replace the cloud copy with its next
  play alone. That needs it to take a 200, so the history etag is stored under its own field
  (`history:v2` in `aura:sync:etags:<scope>`, read from nowhere else; a `history` there is v2.2.4's
  and is stripped on load, never adopted), at the cost of one full pull after upgrading. A push with
  a null If-Match overwrites unconditionally, so history sends one only when the last pull answered
  404 (`historyCloudAbsent`): an etag-less device whose pull failed or whose merge threw holds the
  push with the unpushed marker set, and a double 412 keeps the etag of the copy it merged, so the
  next attempt merges again. A guest never encodes. When
  the blob would pass the 1 MiB limit the CLOUD copy keeps the newest rows that fit (~24k of
  real rows) and the local file keeps all (Settings > Cloud Sync says so, from
  `aura:sync:history-trim:<scope>`, written when a push lands); a newer client that
  pulls an old client's plain array unions it and re-publishes (sync.ts "MIXED VERSIONS"). A
  pull merges history only into the history scope captured BEFORE its fetch, and every pull or
  push drops what it fetched once the account changed (`accountGen`, bumped by
  `clearSyncEtags`). Change events carry a `reason`; only `"mutation"` pushes or snapshots.
  The envelope and the file parse through `PlainValue` (`parse_capped`), never `Value`'s own
  `Deserialize`: tauri and axum force serde_json's `raw_value` on, which makes `Value` re-parse the
  string under the key `$serde_json::private::RawValue`, past the budget the text was charged.
  Backups get history from the store in Rust (`historyFromStore`, same JSON-array string under
  `values.history`; with the file unreadable an automatic snapshot is skipped rather than roll good
  ones out, and a user-initiated one is written without history and flagged `historyUnavailable`,
  so restoring it leaves history untouched). A Restore reads its target first, then takes the
  pre-restore snapshot with `protect` naming the target (still counted in the bucket's cap so its
  own prune cannot delete it), and stops if that snapshot fails. Snapshot writes remove their tmp on
  failure, and a prune sweeps tmp files older than an hour (younger ones may be in flight), and
  backup bodies are now gzipped under their OWN suffix `.aura-backup.json.gz` (readers accept
  both suffixes and both bodies): an older Aura's prune reads a gzipped body as text, finds no
  reason and would delete manual snapshots as auto, and its suffix filter skips `.gz`. `serde_json`'s `float_roundtrip` feature is
  on so floats survive the Rust round trip exactly; the migration's read-back depends on it.
  `scrobbledStore.ts`'s mark cap follows the history size (floor 4500, ceiling 30k, orphans
  evicted first).
- **AniList and Simkl lists**: the AniList list snapshot is frontend memory (`src/anilistStore.ts`,
  ONE scope, 10 min, refetched after a write and dropped on an account change; an invalidation, from a
  listSync pass or Rust's `anilist-list-changed` after a scrobble saved progress, debounced 3 s, also
  expires the media reads, re-reading the ones on screen, because the Detail block shows the media
  read's entry over the snapshot's); the per-title
  resolve cache holds 600 entries for 1 h, and a resolve that failed because the Fribb map was not
  loaded yet (`not_ready`) is never cached as a miss; neither is a failed yuna.moe lookup, which
  Rust answers `notReady` too (and `"failed"` in planSync). Rust keeps a yuna.moe id cache (512 entries, answers only),
  Aura's own favourite toggle results (`fav_recent` in `anilist_list.rs`: 64 entries, keyed by a grant hash
  and the AniList id; a confirmed result lives 2 min and beats AniList's lagging favourite reads (the
  next toggle's direction only for 90 s, then a disagreeing read wins and drops it), an
  unconfirmed one lives 2 min and blocks any toggle of that title; spec "Favourite read lag")
  and a Simkl list snapshot for at most 2 scopes, re-pulled only when `/sync/activities` moves. For
  2 min after a FAILED activities call (`FAILED_ROWS_GAP`) an unforced read that decides no write asks
  nothing: it answers from the snapshot with its old check time, or `failed` with none (every hovered
  card reads its own title, so an outage would spend the day's budget). The read that meets the daily
  limit answers from the snapshot the same way; a write decision never does. A 2xx whose body was cut off is
  `NoAnswer` (`classify_body`), never an empty string: that parses as an empty library, which would blank the
  snapshot and let Queue sync move a Watching title to Plan to Watch.
  When only the `extended=ids_only` half of a pull fails, or the daily limit refuses it, the rows are kept and
  marked (`ids_short`): the next check asks for those ids again, then backs off to 30 min, and `simkl_add`
  answers `failed` (`quota` while the limit holds) for a title only those ids could find (`default_row_names`: a `kitsu:` root, an anime known by its IMDb id alone): add-to-list would move a listed one.
  `aura:list-sync:v1:<scope>` (`src/listSync.ts`, localStorage, device-local, capped at 10000 ids per service, oldest evicted
  (far above a real Queue: a queued title with no record is re-sent on every pass),
  plus at most 1000 deletion tombstones of 30 days and, per service, at most 500 `twins` of 30 days) records which planning entries Aura CREATED, which is
  what makes a Queue removal safe to mirror: a local clear or a backup restore resets it, so neither can
  count as a removal. A pass sends every add before its first removal, never both in one call: an add
  can find ("exists") the very entry a removal names, and only its stored record makes the title the
  entry's heir. The ENTRY graduates, not the id: once any id of it is started (library progress) or marked
  watched / in progress, every record naming it (`aid` / `s`) loses `created` (`graduate`), so the order ids are
  looked at never matters. ONE gate holds that for every deletion, `releaseStarted`: it runs right before each
  call that could carry a removal, with no await in between, and reads live what is started or marked among the
  titles queued now, gone from the Queue while Aura owns any entry (`queuedBefore`) and
  recorded. `onQueueChange` fills that set on every change of the Queue or the connections, and graduates (on disk)
  a title that left started or marked right there, not in passes alone: none runs while the services are held, a
  cloud pull takes a title out with no per-id diff, and the app can close before the next pass. It also ends the
  `missingSince` clock of a title back in the Queue, so one queued again and taken out between two passes gets its
  minute of grace anew. Never decide
  "started" earlier in a pass: a call takes minutes, and the other service's counts too. A
  second id merely taken out of the Queue protects nothing, but its record stays while Aura owns the entry: it
  can be started later. A title started or marked with NO answer names no entry: it is kept in `twins`, and while
  a removal is pending the service is asked which entry it is, with a planSync add carrying `ask: true`, which
  Rust resolves as an add and which must never reach a write (`read_answer` in `anilist_list.rs`, the two `ask`
  branches of `simkl_plan_sync`): `exists` / `absent` plus the id. Only the same entry's removal is called off.
  Asks go before the adds (a long first sync would spend their lookups) and never create or record an add.
  A twin is a fact, not a guess from what is still visible: a library row or Queue mark that goes later (the
  auto-remove sweep drops rows first and marks after) takes nothing back, and a title that a cloud pull alone
  brings back stays one. It goes when the title is queued again HERE (`pendingMarks` keeps every mark, in
  order, and writes them to disk at once), when Aura owns no entry on that service and no queued title can still
  make one (`dropTwins`, only after a pass that was not cut short), or by cap and age; until then the title is not
  added either (`recheckAdds`). Known limits: a title forgotten that way does not protect an entry Aura makes later,
  and one that left the Queue unanswered AND unstarted is known in memory only (`queuedBefore`, the newest 500 while
  Aura owns any entry, `trimQueuedBefore`), so it protects nothing when it is started after a restart. Never forget it
  merely because no removal is pending: it can leave minutes before the title whose removal it must stop. About 60 or
  more started titles with no cached details AND slow addons (5 s a load) outlast the wait for details, so the last
  ones are not asked. A row with progress that another device removes before any pass here saw it protects nothing.
  A Fix match pick set or cleared drops the twin's AniList answer (`askTwinAnew`): it was given without the pick.
  More than 20 such titles Simkl never answered use up its lookups, so a removal then waits the full 10 minutes.
  A title that has a RECORD and left the Queue started is not asked again, so a pick made after that protects nothing.
  What such a removal can delete is an entry
  Aura made that is still Planning / Plan to Watch with no user data (Rust checks).
  Simkl gets no twin for an id it cannot take (`takesId`: a `yt_id:` or `tvdb:` root): it could never be asked, and
  its open question would hold every removal. At the cap, a started title still queued (every pass finds it again)
  never pushes out one that has left the Queue.
  On both services a due removal also waits while the service owes an answer (`owesAnswer`, read live: any queued
  title with none, whatever kept it, except one under a tombstone, which a pull alone brought back; or a failed
  ask, retried after 90 s, doubling), and the last-queued titles are
  asked first while one is due. A miss asked with the detail cached is an answer, even when that detail gives no
  hints. Titles that cannot be asked without details (an AniList miss sent without hints, `nh`; a `tmdb:` id whose
  type neither the cache nor the library row names; a tt id needs none, Rust finds it by that id alone) have them
  LOADED while a removal is pending, and only then (`loadDetails`: no pass waits for it, 40 at a time, 3 at once, 6 s
  each, addons from `startListSync`'s `getAddons`); a pass then asks them and records the answer, so each is loaded
  once. Started titles load first, then the newest-queued, and that order is live: titles join a running load, and
  it is called after EACH service's half of a pass. A started title waiting behind 40 slow loads, or for Simkl's
  calls to end, was left out when the wait was over. A load that gave nothing is remembered in memory for an hour (`detailTried`) and
  holds no removal; with no addon list yet, or offline at ANY moment of the load (`offlineCount`, not only the state
  at its end), nothing counts as tried, and the load asks with `maxAgeMs: 0`, since metaCache keeps an offline miss
  for 90 s. Each such title holds a removal for `DETAIL_HOLD_MS` (100 s) at most, from when it turned up without
  them (`detailWait`, per service and title) or was started, never from when the first one did: a second id queued
  a minute into the wait, behind slow calls, would be left out. One whose load ended holds nothing, so a removal goes
  out within about 2 min of leaving the Queue, later only when more such titles turn up meanwhile. A
  hold of the service starts that wait anew (`clearHold`), since the titles can only be asked after it: a hold can
  outlast `REMOVE_HOLD_MAX_MS` by hours (Simkl's daily limit), and the first pass after it must load and ask before
  it deletes. Past the bound it is waited ONCE per removal (`late` in `missingSince`), so holds that repeat or
  titles that keep coming cannot stretch it. A removal whose heir is already answered never waits. The wait for the
  service's own answers (`holdRemovals`) MUST stay bounded (`REMOVE_HOLD_MAX_MS`, 10 min from that service's first pass that saw
  the title gone; a service hold comes first), on a clock per service (`missingSince`: shared, one service's
  finished removal restarted the other's wait, for hours): Simkl's lookup budget (20 per 10 min, 100 a day)
  leaves a large first sync's adds unanswered for days, and an AniList title search that always fails defers
  for good. At its end a started title whose ask failed is asked once more whatever its backoff (`lastCall`), in the
  same pass, before the removal. Past it the removals go out in a call of their own even after a half-answered add batch
  (`removalsOnly`); an entry deleted too early is created again once its title is answered. Only the
  services' own limits stop both (`scripts/check-listSyncRemovals.mjs`).
  Only the two most recently used scopes keep a record (`aura:list-sync-scopes:v1`;
  the scope is the auth key's prefix, which every Stremio sign-in rotates). Simkl ownership is bound to
  the Simkl account (`sa`, an opaque `account_key` hash from Rust): a reply from another account wipes
  the Simkl records (after a Simkl reconnect one call goes out even with nothing to send, to learn the
  account), and Rust refuses removals sent under another account's records. An entry the user adds
  from the Detail hero's explicit "Add to AniList / Simkl" (`addAnilistEntry` / `addSimklTitle`,
  Rust `addEntry` / `add`) is the user's, never Queue-owned: it writes no record, and its
  `aura:list-entry-added` event makes listSync strip `created` from any record naming the same
  AniList media id or Simkl id (a Simkl removal names only the Simkl id, so a user re-add of an entry
  an earlier Queue add created would otherwise be deleted by a later Queue removal). Both adds
  never move an entry that exists (`exists`, nothing sent). The Simkl snapshot rows keep Simkl's
  `slug` apart from their ids, for the row's simkl.com link.
- **AniList Fix match picks** (`src/anilistMatches.ts` + the import-free `src/anilistMatchWire.ts`,
  spec `docs/superpowers/specs/2026-12-08-anilist-title-match-and-fix-match-design.md`): USER DATA,
  not a cache. Per account, `aura:anilist-matches:<scope>` in localStorage with an in-memory mirror,
  swapped by `setAnilistMatchesScope` in App's `applySettingsScope` (an account switch never shows the
  previous account's picks). Key `${seriesRootId}:${season}` (0 = a movie or the title level); an episode
  with no season reads season 1 ONLY when its episode list is in hand and has no season numbers (with no
  list the title level only, with numbers none: `getTargetPick`; a send loads the list first, and with a
  season 1 pick held and no list to be had it is refused, even when a title-level pick exists:
  `pickNeedsList`); value a
  pick `{ a, m, t (capped 120 chars), at }` or a tombstone `{ cleared }` written by "Use automatic
  match", so a clear syncs. Merge: newest entry per key wins, a clear wins a tie, two picks of the same
  ms take the higher AniList id; a missing key never removes anything, so an empty or unreadable side
  never erases the other's picks. Caps: 1000 live picks, 2000 entries in all, tombstones expire after
  180 days and are evicted first, then the oldest picks; rows are validated on read. Synced as the
  `anilist-matches` namespace (pulled after `anilist-id-map`, before `history`); an etag-less push is
  held unless the last pull answered 404, and a proxy that does not know the namespace keeps it local
  through the `unsupportedNamespaces` latch (the proxy allowlist needs it: `docs/AURA_PROXY_V2_SPEC.md`
  section 5). `aura:sync:anilist-matches-unpushed:<scope>` marks a change the cloud has not taken
  (set on every change event from launch on, cleared by a landed push with no later edit or a 200
  whose merge held nothing the cloud lacks; a 304 publishes while it is set), as settings' marker. A
  pick write that fails even after `safeSetItem` reclaims space fires `aura:anilist-matches-persist`
  (`{ scope, ok: false }`) and sync.ts keeps that scope's anilist-matches etag out of the stored
  etags until a write lands, so the next launch pulls in full instead of a 304 past the lost picks.
  Events: `aura:anilist-matches-changed` (pushes, schedules a backup) and
  `aura:anilist-matches-rehydrated` (scope swap or pull, no push). Backups collect it, and a restore
  MERGES the snapshot into the live map (`mergeAnilistMatchesFromBackup`), never replaces it: a
  replace would drop picks made after the snapshot and the next push would publish that loss. Not in
  `settingsTransfer.ts` and not in Settings > Storage.
- **AniList strict title match** (Rust, `anilist_title_match.rs`, memory only): the answers of the
  title match `anilist_list.rs` runs after a real miss, keyed by the normalized (title, year, episodes,
  kind): cap 512, a match trusted 24 h, a no-match 6 h; at the cap expired answers go first, then the
  oldest quarter. Several `root:season` keys can share one answer (index cap 1024). A failed request is NEVER cached (it starts a process-wide 60 s backoff instead,
  answered `notReady` / `deferred`, never a miss). A lookup the local pacer could not let go within
  3 s (its own queue and spacing, nothing sent, nothing refused) is deferred the same way but starts
  NO backoff: only a 429, a spent window or a real error does. A second index by root id + season (`by_root`)
  answers a hint-less title-level ref (the hover card) from fresh MATCHES only, never a request.
  listSync's records carry a miss revision (`MISS_REV`): a record from before the title match drops its
  AniList misses once on load, so those titles are asked again.
- **EPG** (`src/iptv/epgStore.ts`): localStorage, ~4-week retention, parsed off-thread in a worker.
- **Story arcs**: `aura:story-arcs:v9` (24 h TTL, cap 60) holds the joined arcs per series; the TTL is
  short deliberately because an ongoing show gains an episode weekly and a stale arc would be missing
  it. `aura:arc-mode:v1` (cap 200) remembers the Seasons/Arcs choice per series. Rust side:
  `arcs-cache-v1.json` (TMDB payloads, 24 h, cap 60) and `arc-art-v3.json` (Fandom art, cap 60, keyed
  per show AND arc-name set so each grouping gets its own map; a hit lives 30 d, an empty map is a
  cached MISS honoured for only 24 h, because it is ambiguous between "this wiki has no arc art" and
  "Fandom was down when we asked"; so is a hit whose arc-title probe went unanswered, since that
  falls back to the similarity match the probe replaces). A show in the curated wiki table is not
  proof it HAS arc art.
  Bleach was taken off the art path for that reason (it is back in the table as `chapters_only`,
  for its episode pages): it never produced any art (no arc category, and 9 of 21 arc names
  redirect to one generic Episodes page), and the names that do reach a real page land on event
  pages whose lead images are episode screenshots, some of them spoilers. `arc-art-v3.json` entries
  also carry each arc's resolved PAGE (`pages`, for manga chapter ranges); an entry written before
  that field existed is recomputed on the first page lookup.
- **Manga chapters**: `manga-chapters-v1.json` (Rust, one file, per-entry TTL, cap 5000, oldest
  first): MangaUpdates series matches 7 d (misses 1 d), arc-page infobox ranges and episode pages
  30 d (misses 1 d; an episode that aired in the last 60 days is kept only a day, because new pages
  are created before their chapter field is filled). The series entry holds the manga AND the novel
  (`SeriesPair`) under the `mus2:` key (2026-12: novels, MangaUpdates seasons, the open reach; the
  old `mu:` entries simply age out). The per-season join to Aura's seasons (`aura_seasons`) depends
  on the episode list and the Fribb map, so it is computed per request and never stored. Frontend
  `mangaChapters.ts` holds at most 24 series in memory for the session and nothing on disk.
- **Hero backdrop choice**: `aura:hero-backdrop:v1` (365 d TTL, cap 300) holds the backdrop URL the
  user picked for a title's detail hero (`heroBackdrop.ts`), validated on read, and forgets one whose
  image failed to load on two opens in a row (the count is stored with it). Device-local like
  `aura:arc-mode:v1`: not cloud-synced, not in settings export/import. Not in Settings > Storage since
  the 2026-12 trim; any clear of a `PersistentCache` key goes through `clearPersistentCache` (every
  `PersistentCache` registers by storage key), because a bare `removeItem` under a live `PersistentCache` is written
  back, cleared entries included, by the cache's next save.
- **Settings > Storage** (`storage.rs` + `src/StorageReport.tsx`, trimmed 2026-12, user's call): only what
  is big or worth clearing for stale data or testing. Disk: poster cache (`img-cache`, cap 256 MB, plus
  WebView2's HTTP disk cache, cleared with `ClearBrowsingData` DISK_CACHE only, never cookies or
  localStorage, and the image epoch bumped), the MPV log pair (the live one is emptied, mpv holds it
  open), the skip detection cache, the downloaded tools. localStorage: title details, ratings, anime
  extras, story arcs, AniSkip, scrobbled and refused-scrobble records. No user data (history, marks,
  Queue, notifications) and no preference store: those clear from their own surfaces.
- **Addon manifest fields**: `AddonEntry`'s capability fields (`resources`, `types`, `id_prefixes`,
  `stream_types`, `stream_id_prefixes`, `has_search`) are populated at install/sync time and REBUILT
  by a manifest refresh (`refresh_addon_manifest`: the Refresh button, or the silent refresh after
  Configure), with the same builder `add_addon` uses. The rebuild is persisted to `addons.json` for
  guests. For a signed-in user (AddonsView passes `authKey`) the refresh also writes the manifest,
  VERBATIM as the addon served it (never an Aura struct), into that addon's entry of the Stremio
  collection, the snapshot the official apps and `get_synced_addons` read. The maintainer's condition
  is "definitely accurate and not potentially harmful", so a guard in doubt refuses (harmless: the
  rebuild then lasts the session only, and the stored snapshot wins again at the next launch). The
  guards (`write_refreshed_manifest`, `apply_refreshed_manifest`): the collection is re-read under the
  lock and must hold every url the addon list shows, exactly one entry must match, not `protected` and
  at the literal url fetched, and the manifest must parse in stremio-core within 32 levels of nesting
  and 1 MiB (`check_collection_manifest`; ONE unparseable entry locks the user's list in every
  official app), keep the stored `id`, not declare `configurationRequired`, differ from the stored
  one, and take nothing away (`manifest_reduction`: no resource, type, catalog, addon catalog or
  manifest-level idPrefix dropped, no resource serving fewer types or ids, no catalog or addon
  catalog kept by id and type that loses an extra name, gains a required extra or empties a required
  extra's options, no manifest-level ids narrowed from every id to a list, no lower semver), with
  both of those last compares made in stremio-core terms on BOTH sides (`stremio_core_manifest`),
  because the official apps store entries re-serialized and AIOMetadata stamps a per-request
  `_timestamp` into every manifest. A resource is read as stremio-core's `is_resource_supported`
  reads it: short form takes the manifest's `types` / `idPrefixes`, full form only its own (no
  `types` is none; null or [] ids is every id), and only the FIRST resource of a name counts. A
  catalog's extras are read as `ManifestExtra::iter` yields them (short form: the `extraSupported`
  names, required when `extraRequired` also names them, no options), because `is_extra_supported`
  stops sending a request whose extra is gone or whose required extra is missing, and a required
  extra with no options leaves `default_required_extra` nothing to send, so the Board drops the
  catalog. The no-reduction rule exists because an addon that wraps others (AIOStreams) answers 200
  with the same id while an upstream is down, and it declares types and ids per resource only, so
  the loss often shows up nowhere but a stream resource's `idPrefixes` (or, for an addon deriving
  its extras from an upstream, a catalog's extras); reinstalling the addon is how a user makes a
  reduction stick. Only that entry's `manifest` changes, and the silent post-Configure refresh
  passes `report: false` so it never waits for the write. All four collection writers (add, remove,
  reorder, this one) hold one `COLLECTION_WRITE_LOCK` from read to push and refuse with "Your
  Stremio account changed; reload the addon list and try again" when the read lacks a url the
  frontend shows (`check_collection_read`: a partial read pushed back deletes the rest on every
  device, and `addonCollectionGet` has returned one); add, remove and reorder also refuse an EMPTY
  read whatever the list says (a real collection keeps Stremio's protected defaults). An expected
  url is compared exactly as Rust handed it to the frontend, never normalized a second time, and an
  addon Aura itself removed in the last 60 s (`RECENT_REMOVALS`) is excused, so a write queued
  behind Aura's own remove is not refused. Remove and reorder likewise match a url EXACTLY before
  normalizing it (an entry at `.../manifest.json/manifest.json` reaches the frontend as
  `.../manifest.json`, its sibling's address), and so does the frontend's reorder, so neither
  entry of such a pair is removed, merged or dropped in the other's place; remove never tries the
  normalized form for an entry Aura itself just removed (a second remove of that row writes
  nothing, where the fallback would have reached the sibling). The partial-read guard
  is only as good as the list the frontend sends, so THAT LIST IS NEVER SHRUNK BY AN UNCONFIRMED
  READ: no signed-in collection write is issued until a `get_synced_addons` has answered this
  session and left a non-empty list shown (`App.isAddonListSynced`; before that add, remove and
  reorder say so and do nothing, a refresh writes no account, and the check itself starts a
  re-sync so a later press goes through), and both paths that replace the list from a read, the
  sign-in / restore sync (`App.syncAddonList`) and the reload that answers a refusal
  (`App.handleAccountChanged`), follow one rule: never adopt an empty read over a shown list,
  adopt a read holding every shown url at once, adopt one lacking any only when a second read
  1.5 s later is non-empty and identical, and adopt nothing if the list changed locally meanwhile
  (`addonsGenRef`, which sign-in and sign-out also move) or a drag's write has not settled
  (`reorderInFlightRef`); otherwise the shown list stays, which only makes the guard stricter. The
  reload exists because nothing else re-reads the account mid-session. Add also runs the parse guard and refuses
  `configurationRequired`, remove refuses a `protected` entry, and reorder is a pure permutation
  that refuses a url matching nothing.
  `account_api_error` reads the API's object-shaped `{ error: { message, code } }` as well as a bare
  string, so "Session does not exist" signs out instead of reading as a failed write.
  One cap differs between the builders: the live one keeps the first 16 manifest-level
  `id_prefixes` (`GUEST_ID_PREFIXES_CAP`), the cloud ones keep all of them. The entry a refresh
  hands back keeps all of them, so a refresh never SHORTENS a signed-in user's list (the prefix gates
  treat a non-empty list as complete, so a cut list rejects real ids); only what it saves for a guest
  keeps the cap. `has_search` follows ONE rule on every path (`manifest_declares_search` in `stremio.rs`:
  a catalog `search` extra OR a `search` resource); the cloud paths used to check the extra only.
  `fetch_streams` and `src/addonElection.ts` read these fields directly and never re-fetch
  manifests per request (a transient failure during that re-probe used to kill all stream lookups).
