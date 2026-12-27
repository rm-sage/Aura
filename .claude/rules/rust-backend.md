---
paths:
  - "src-tauri/src/**/*.rs"
  - "src-tauri/build.rs"
  - "src-tauri/Cargo.toml"
  - "src-tauri/permissions/*.toml"
  - "src-tauri/capabilities/*.json"
---

# Rust backend

> Moved verbatim out of the root CLAUDE.md (2026-12-14); the root keeps one line of each.

## Tech constraints and invariants

| Area | Constraint |
|------|------------|
| MAL API | `api.tenrai.org/v1` via `tenrai.rs`, NOT Jikan (shut down permanently in 2026). Same response envelope and field names, but the version segment is `/v1`, not `/v4`. Public tier is 4 req/s, 120/min, 40k/day. There is exactly ONE base-URL const; do not inline a second host. |
| AnimeThemes API | GraphQL at `https://rs.animethemes.moe/graphql` (`skipdetect/animethemes.rs`). The old JSON:API (`api.animethemes.moe`) answers 503 since 2026-11-08: never go back to it. ONE endpoint const, rustls `https_only(true)`. GraphQL failures arrive as HTTP 200 and must read as Unavailable, never a cached miss. Full rules (query shape, `overlap` enum, pacing, audio host allowlist): `.claude/rules/skip-detection.md`. |
| HTTP client | `reqwest 0.12`, default-features off, `rustls-tls` backend. Auth / account clients enforce `https_only(true)`. Do not add a plaintext-HTTP fallback: every one removed was the result of a real wire-capture incident. The `gzip` and `brotli` features are on for EVERY client: one that moves bytes (media, downloads, binaries, theme audio) must build with `.no_gzip().no_brotli()` and have an `assert_raw_bytes` test (`wire_bytes_test.rs`). Range requests are not exempt. |
| TLS exception | Casting (`cast/`) uses `native-tls` (SChannel) on purpose, to accept self-signed CASTV2 device certs on the LAN. This is the only deliberate divergence from the rustls posture. |
| Credentials | Platform-native keyring (`keyring 3`, `windows-native` / `apple-native` / `linux-native-sync-persistent`). Native backends are MANDATORY (an in-memory mock silently lost OpenSubtitles keys between launches). Passwords wrapped in `Zeroizing<String>` (`zeroize 1`). Retired scrobble tokens (Trakt) are swept once per launch: on Windows under EVERY scope through `CredEnumerateW("trakt-*")` (`scrobble_auth.rs`, since keyring cannot enumerate); on other platforms only the active scope is cleared. |
| Secrets at rest | Stremio session (`auth_key` + email), user-supplied API keys (OpenSubtitles, PublicMetaDB), and Xtream passwords all live in the OS keyring (`auth.rs`, `api_keyring.rs`, `iptv.rs`). Build-time default keys (`AURA_MDBLIST_KEY`, `AURA_PUBLICMETADB_KEY`) are baked by `build.rs` from a git-ignored `.env.local` (see "Build-time secrets"). |
| File I/O | Scoped to `app_data_dir()`. Downloaded subtitles must land inside `app_data_dir()/subtitles`; `add_subtitle_to_mpv` enforces path containment before handing a local path to mpv. |
| Search safety | All poster URLs validated; text fields capped before returning to the frontend. |
| HTTP servers | `axum 0.7` (the in-process streaming bridge). Pinned at 0.7: 0.8 changed wildcard route syntax. |
| Async | `tokio 1` multi-thread runtime, shared by the bridge, addon fan-out, and cast servers. |

### Tauri command registration is three places, all required

Every new Rust `#[tauri::command]` must be:
1. Declared in `src-tauri/src/lib.rs` `tauri::generate_handler![...]`
2. Allowed in `src-tauri/permissions/player.toml` (`commands.allow = [...]`)
3. Listed in `src-tauri/capabilities/default.json`

Skip any of those and the command silently 401s at runtime. There are ~190 registered commands;
`lib.rs` is the canonical list. `cargo test --lib registration_check` (`src/registration_check.rs`)
fails on any missed site, a stale `commands.allow` entry, an unknown bare identifier or a `player:` prefix.

Two details that cause the same silent 401 and are easy to get wrong:

- **In `capabilities/default.json`, Aura's own permission sets are BARE
  identifiers** (`"allow-load-video"`, `"allow-downloads"`), matching the
  `identifier = "allow-..."` lines in `player.toml`. The `plugin:` prefix
  (`"clipboard-manager:"`, `"core:"`, `"shell:"`, `"opener:"`) is for
  third-party plugins ONLY. Writing `"player:allow-downloads"` looks right and
  resolves to nothing.
- **Prefer one command taking a tagged action enum over N near-identical ones.**
  Each command costs three registration sites, so eight control verbs would be
  24 places to get wrong. `downloads_control` is the worked example.

Related: **there is no Tauri managed state anywhere in this crate.**
`grep -rn "\.manage(\|tauri::State" src-tauri/src/` returns nothing across 57
files; the house pattern is a module-level static (`settings.rs` `CACHE`,
`scrobble.rs` `SCROBBLE_RUN_ACTIVE`, `downloads/manager.rs` `STATE`), of which
there are ~69. Follow it rather than introducing `.manage()` for one subsystem.

### Frontend <-> Rust serialization quirk

`#[serde(rename = "...")]` applies to BOTH directions. Tauri sends struct fields back to the frontend
using the renamed key. For structs that flow Rust -> React, use
`#[serde(rename(deserialize = "..."))]` (deserialize-only) so wire-format names map into snake_case
Rust on read, but Tauri's outgoing JSON uses the Rust field names that match the TS interfaces.
`LibraryItem` was the canonical hit: bidirectional renames left React reading `undefined` for `id`
and `media_type`, breaking Library / Continue Watching / Calendar simultaneously.

### Build-time secrets

`build.rs` parses `../.env.local` (git-ignored) or real environment variables and bakes three keys
via `cargo:rustc-env`: `AURA_MDBLIST_KEY` (used by `ratings.rs`), `AURA_PUBLICMETADB_KEY` (used by
`publicmetadb.rs`), and `AURA_TMDB_KEY` (used by `arcs.rs`). An empty/missing key makes that feature
cleanly no-op (no error, just empty ratings, no skip windows, or no Arcs toggle). A user-supplied key
in the OS keyring overrides the baked one where supported (`api_keyring::SUPPORTED_KEYS` is
`opensubtitles` + `tmdb` + `introdb`; `introdb` is the user's own IntroDB key, used only to SUBMIT a
segment, never to read). Per-account cloud sync scopes by a SHA-256 hash of the Stremio `auth_key`
(`sync.rs`); each account's blob is isolated.

### Native dependencies and runtime binaries

- `src-tauri/lib/` is git-ignored (>100 MB). `libmpv-2.dll` is REQUIRED there for dev (download from
  `github.com/zhongfly/mpv-winbuild`). `libmpv-wrapper.dll` is no longer used and is actively cleaned
  up as an orphan.
**ffmpeg landmine: with `-copyts`, NEVER bound the slice with `-t`.** `-t` is documented as a
duration, but under `-copyts` ffmpeg measures it against the COPIED (absolute) timestamps, so it
silently behaves like `-to`. `-ss 330 -copyts -t 300` therefore means "stop once the timestamp
reaches 300", which is already in the past at the seek point: ffmpeg writes ZERO bytes and the
feature fails silently. Use `-to (start + window)`. This was measured against the bundled
`ffmpeg.exe`, and it had silently broken TWO features: `subsync.rs` (Live Sync on embedded tracks was
dead for any playhead past ~7m30s) and the old `silencedetect.rs` detectors, since retired (every
chunk past the first decoded nothing, so only the head of a file was ever scanned, and the `-sseof`
outro scan decoded nothing at all on a real episode). `-sseof` already bounds a read to the tail, so
it needs no output limit; `skipdetect` does not use it at all (both `-sseof` forms count back from
the CONTAINER duration, and plain `-sseof` restarts timestamps at 0).

- `ffmpeg` (skip detection + subsync + cast HLS transcode), `ffprobe` (subsync + cast), and `yt-dlp`
  (trailers) are NOT bundled. They are fetched on demand from a GitHub `runtime-deps` prerelease, SHA-verified
  (`runtime_deps.rs`). Absent -> the dependent feature ships inert rather than crashing. An INSTALLED yt-dlp
  updates itself from upstream yt-dlp releases (at most daily, never installs unasked): SHA2-256SUMS must carry
  yt-dlp's OpenPGP signature (key baked, checked with `ring`), staged then renamed in; the pin is first install only.

## Log files and sensitive data

- `%USERPROFILE%\aura-mpv.log` (verbose libmpv) records every loaded URL verbatim, including
  `?token=` / `auth=` query params (debrid, signed CDN). Treat it like your debrid auth; redact URLs
  before sharing. The DevConsole "Export logs" button is safer: it captures Aura's own labelled
  lines plus libmpv's info-level messages (forwarded under `[mpv]`), not libmpv's verbose log, and
  every URL in those lines goes through `redact_sensitive_url` (`stremio.rs`: opaque path segments,
  userinfo, secret-named query values, nested URLs) or `redact_urls_in_text` for libmpv's prose.
  Keep it that way: log a request by addon label plus `{type}/{id}`, a reqwest error through
  `reqwest_err_for_log` (its Display appends the URL), and never feed a log label into data. An error
  string RETURNED to the frontend never embeds a reqwest error's Display either (the catalog / meta /
  search errors are "Catalog fetch <kind>", "Meta HTTP error: <status>" and the like): pages show it.
- `%USERPROFILE%\aura-panic.log` (Rust panic backtraces) is smaller surface (no URL leakage in normal
  operation).
- Both inherit the `%USERPROFILE%` DACL, which on a default install grants only the owning user (plus
  Administrators / SYSTEM). Aura does not tighten the DACL beyond inheritance (admin-level threats
  cannot be defended from user space). On an unusual `%USERPROFILE%` ACL, redirect the data dir via
  `LOCALAPPDATA` or run
  `icacls "%USERPROFILE%\aura-*.log" /inheritance:r /grant:r "%USERNAME%:F"` after first launch.
