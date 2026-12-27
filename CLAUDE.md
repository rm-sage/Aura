# CLAUDE.md

Root of the project context for Claude Code. It holds what every task needs; detail lives in the files
under "Subsystem docs" (the end of this file). READ THE MATCHING ONE BEFORE CHANGING THAT SUBSYSTEM.
`.claude/rules/` files load by themselves when a matching file is read or edited; `docs/agents/` files
never do. Keep this file short: a new rule goes in the matching rules file, with at most one line here.

## What Aura is

Tauri 2 + React 19 + libmpv desktop media player on Windows that consumes the Stremio addon
ecosystem. Native Win32 chrome (no decorations), transparent WebView2, MPV embedded as a child
window beneath the webview. Aura is Stremio-addon-only (used with Debrid for streams): there is no
native torrent engine and none is planned. Playback, account sync, ratings, scrobbling, casting,
live TV, and synced "watch together" rooms are all built on top of that addon model.

## Commands

```bash
# Frontend
pnpm dev                          # Vite dev server (HMR)
pnpm build                        # tsc + vite production build (uploads source maps: not for checks)
pnpm exec tsc --noEmit            # type-check only (no emit)
pnpm exec vite build --mode verify   # bundle check; never a default `vite build` for verification
# React Compiler trial: OFF unless AURA_REACT_COMPILER=1 (+ AURA_REACT_COMPILER_LOG=1 lists bail-outs); see codebase-map.md

# Tauri
pnpm tauri dev                    # full app with hot reload (Rust restarts on .rs change)
pnpm tauri build                  # bundled installer

# Rust (run FROM src-tauri/)
cargo check --message-format=short    # fast Rust check
cargo test --lib                      # unit tests (corpus / runtime / e2e tests are #[ignore]d)
cargo build --release

# Verification cycle (run after every meaningful edit)
cd src-tauri && cargo check --message-format=short && cd .. && pnpm exec tsc --noEmit
```

No ESLint, no Prettier, no frontend test runner. The gates are `cargo check`, `cargo test --lib` and
`tsc --noEmit`; for a TS-only change `tsc --noEmit` is enough. Pure TS modules that are import-free
(`src/skipWindows.ts`, `src/nextUpGate.ts`, `src/nestedAddonStatus.ts`, `src/streamMeta.ts`, ...) are
checked by running them under node with hand-written cases.

To confirm a CSS rule or Tailwind class really emitted, build and grep `dist/assets/index-*.css`
(git-ignored).

## Rules for every change

- **No em-dashes (or en-dashes) anywhere**: code comments, commit messages, UI copy, release notes,
  prose. Use a hyphen, colon, parentheses, or a sentence break.
- **Trakt was REMOVED (user's call): never bring it back.** No torrent engine, ever.
- **Every cache is bounded** (size cap AND eviction or TTL), persisted blobs included. Images are the
  top memory consumer: ask for a resized width, keep offscreen images unmounted, window long lists.
- **Always clean up**: an effect's listener, timer or store subscription returns its cleanup. Tear down
  idle native resources; never keep a second resident libmpv.
- **The playhead is not React state**: `src/playbackClock.tsx` (`usePlaybackTime`, `usePlaybackClock`,
  `getPlaybackTime`). Never pass the position down from App or keep it in App state.
- **Never log or show a URL that can carry a token**: log a request by addon label plus `{type}/{id}`,
  reqwest errors through `reqwest_err_for_log`, and never return a reqwest error's Display to the
  frontend. Treat `%USERPROFILE%\aura-mpv.log` like the debrid auth it contains.
- Rust logs go through `crate::devlog!` with a `[label]`; F12 opens the DevConsole.

## Backend (full rules: `.claude/rules/rust-backend.md`)

- **HTTP is rustls and `https_only(true)`.** Never add a plaintext-HTTP fallback. Casting's `native-tls`
  is the one deliberate exception.
- Secrets live in the OS keyring with NATIVE backends; build-time keys come from the git-ignored
  `.env.local` through `build.rs`. An absent key makes its feature a clean no-op.
- MAL is `api.tenrai.org/v1` (Jikan is gone); AnimeThemes is GraphQL at `rs.animethemes.moe/graphql`
  (the JSON:API is dead). ONE base-URL const each.
- `axum` stays at 0.7. File I/O stays inside `app_data_dir()`.
- No Tauri managed state: the house pattern is a module-level static.
- `#[serde(rename)]` also renames what React receives: for Rust -> React structs use
  `#[serde(rename(deserialize = "..."))]`.
- ffmpeg: with `-copyts`, NEVER bound a slice with `-t` (it reads as an absolute time and writes
  nothing); use `-to (start + window)`. `ffmpeg`, `ffprobe` and `yt-dlp` are fetched on demand.

### Tauri command registration is three places, all required

1. `src-tauri/src/lib.rs` `tauri::generate_handler![...]`
2. `src-tauri/permissions/player.toml` (`commands.allow = [...]`)
3. `src-tauri/capabilities/default.json` (BARE identifiers, `"allow-load-video"`: never a `player:` prefix)

Miss one and the command silently 401s at runtime. `cargo test --lib registration_check` catches it.
Prefer one command taking a tagged action enum over N near-identical ones.

## Architecture

### Two-process model with a transparent overlay

- **Rust host** owns: the MPV engine, an in-process axum streaming bridge on `127.0.0.1:11471`, the
  Stremio account + sync API, addon fan-out, ratings aggregation, scrobbling, casting, live-TV /
  EPG, and OS integrations (SMTC, Discord RPC, keyring, system tray, Win32 fullscreen).
- **WebView2 webview** is the React UI. Configured `decorations: false`, `transparent: true`,
  `shadow: false` in `tauri.conf.json`. The webview's transparency is what lets the MPV layer show
  through; NEVER paint a non-transparent background on the app shell (`.aura-app-shell` must stay
  transparent at all times).
- **One mpv engine** (`src-tauri/src/mpv/`), direct FFI, embedded with `--wid` below the WebView2,
  `vo=gpu-next`. `tauri-plugin-libmpv` and the render-context path are gone for good.

### MPV stability landmines (DO NOT re-introduce)

Source comments cite these by number: never renumber. The full stories are in `.claude/rules/mpv.md`.

1. Property writes use `EngineCommand::SetProperty`, never `command("set_property", ...)` (silent no-op).
2. Never enable `audio-exclusive=yes` or `audio-spdif` by default (locks WASAPI system-wide).
3. No `get_property` during libmpv state transitions: gate on `duration > 0`, never poll during a seek.
4. Do not extend `observed_properties`: `track-list`, `aid`, `sid`, `core-idle` and `paused-for-cache`
   each kill the ENTIRE event channel.
5. Do not reapply Mica on every pause.
6. Do not unmount `<TitleBar>` during windowed playback.
7. No `data-tauri-drag-region`, never start a drag on `pointerdown`; keep both the Win10 and Win11 paths.
8. Never set `glsl-shaders` (or any option list) via `set_property`: `change-list`.
9. Tear mpv down synchronously in `CloseRequested`.
10. Never reparent the mpv child to a top-level window.
11. Never hand mpv a remote URL for `sub-add`, and never block the engine thread (it is the sole
    producer of `playback-update` and `cache-state`).

### Invariants by area

- **Streaming bridge** (`streaming.rs`): the HTTPS and HLS bypasses (DIRECT to mpv) are intentional, never
  undo either. `magnet:` is permanently 501.
- **Stream lists**: every `StreamEntry` reaching the frontend is playable, in ADDON order;
  `pickFirstStreamForEpisode` takes `streams[0]`, never filtered or re-ranked.
- **AIOStreams**: errors arrive as HTTP 200 pseudo-items, not titles; capability hints come from the LIVE
  manifest; rate limits are read from headers, never hard-coded.
- **Story arcs**: never join TMDB arcs to episodes by number; `arc_align.rs` is the answer.
- **Skip detection**: never loosen a Layer 1 gate to make an episode match; an ED end is never EOF; Risky
  is ALWAYS prompt-only; `composeSkipWindows` is the ONE stamp function. Read the rules first, including
  for the frontend files.
- **Downloads**: no download ffmpeg job may pass `-ss`, `-copyts`, `-t` or `-to`; a body that ends early
  looks exactly like success, so completion requires the promised byte count.
- **Library**: records are keyed at the SERIES root with `state.video_id` for the episode. Cloud writes
  build from a FRESH raw `library_get`, never the normalized array.
- **Detail**: `closeDetail` (App.tsx) is the ONLY place `selectedMeta` goes null. No View Transitions API.

### Data that must never be lost (full rules: `.claude/rules/caching.md`)

- Watch history is user data, uncapped, owned by Rust: an unreadable file is NEVER an empty history, and
  an empty pre-hydration list is never pushed.
- Stremio collection writes hold `COLLECTION_WRITE_LOCK` and refuse partial reads. One manifest
  stremio-core cannot parse locks the user's addon list in every official app.
- A cloud push with no etag is an unconditional overwrite: held unless the last pull answered 404.
- Machine-local settings never sync: a new one is handled in `readSettingsBlob`, `writeSettingsBlob` and
  `MACHINE_LOCAL_BACKEND_KEYS` (`sync.ts`), not only left out of `PORTABLE_*_FIELDS`.
- A `removeItem` under a live `PersistentCache` is written back: use `clearPersistentCache`.

### Windowing (full rules: `.claude/rules/windowing.md`)

- Every path that shows the main window calls `window_logic::unpark_main_webview` BEFORE `show()` /
  `unminimize()` (in that order), on the main thread.
- A feature that must run while hidden in the tray adds itself to `park_blocker`.
- Every webview is built in Rust with `lib.rs::webview_browser_args()`: never the JS `new Webview()` API.
- A thread that owns a child of the main window never sleeps without a message wait.
- Off-focus frame drops are an NVIDIA driver setting. Do not re-run the refuted experiments.

## Frontend (full rules: `frontend-ui.md`, `frontend-app.md`, `conventions.md`)

- **Glass is shared classes only**: `.aura-float-glass` for floating surfaces, `sheet()` for in-page
  sections, `.aura-content-group` / `-row` for lists, `.aura-glass-player` for ANYTHING over the video (no
  backdrop pass there). Customise through the `--lg-*` hooks, never `bg-*` / `border-*` / `shadow-*`.
  Never `.glass-panel` / `.glass-panel-elevated`.
- Every new surface is checked in BOTH materials, shown to users as "Matte" and "Clear" (never "Frosted").
- Every switch is `ToggleSwitch`, every segmented control `SegmentedControl` (`src/settingsControls.tsx`).
- Accent colour comes from `--ln-accent*` tokens, never a literal; text on an accent fill is
  `text-ln-accent-ink`. Text on glass is white 0.55 or brighter.
- No `<style>` in a component and no `setAttribute("style", ...)`: the release CSP drops them.
- A decorative loop that repaints goes in App.css's `data-aura-scrolling` pause list, at about 30 steps
  a second, never per display frame. One that is always on screen moves from `src/ambientClock.ts`.
- A floating panel is portalled to `document.body` and exempts `[data-aura-context-menu]`.
- A layer above a page or the player takes Escape in a window CAPTURE listener with stopPropagation.
- User-visible copy says "Watch Party", never "Watch Together".
- **Tailwind silently drops off-scale classes**: named `max-w-*` tokens emit nothing (use
  `max-w-[42rem]`, or `PAGE_CONTENT_MAX_W` for pages), and an opacity that is not a 5-point step must be
  registered in `tailwind.config.ts`.
- **Settings**: every change is checked against `PORTABLE_AURA_FIELDS` / `PORTABLE_BACKEND_FIELDS` and
  cloud sync. Write through `patchBackendSettings`; any new `update_settings` or `set_theme` caller
  dispatches `aura:backend-settings-changed` with only the keys that changed. Searchable rows keep
  their `data-settings-*` attributes; power-user knobs go in `<AdvancedOnly>`.

## Versioning: default to a PATCH bump

Decide from what the release CONTAINS, never from the adjective in the request ("a minor release"
usually means a modest one, a patch). Bump the minor only when the notes' lead sentence names something
the user could not do at all before. Never pick a major autonomously. Borderline: ask. The examples and
the never-list are in `docs/agents/versioning.md`.

## Subagents: set effort and model per task

Standing instruction from the user: pass `effort` on every Agent call and workflow `agent()` stage
without being asked. Judge the task itself; when torn between two levels, take the higher.

| Effort | Task | Model |
|---|---|---|
| `low` | Mechanical: find files, list usages, run a command | `sonnet` |
| `medium` | Summarize code or docs, routine checks, small well-defined edits | `sonnet` |
| `high` | Find and verify bugs, ordinary features and fixes | `sonnet` to find or verify, session model to write code |
| `xhigh` | Hard debugging, design, disputed findings, and anything touching mpv, watch history, sync, collection writes or downloads | session model |

`max` only when the user asks for it. A fork always runs at the session's own effort.

## Subsystem docs

Read the matching file before changing that area. `App.tsx` is in almost no `paths` list though it
drives the Next-Up card, playback and sync, and a rules file does not reload after a compaction until a
matching file is read again: name it explicitly when a change crosses into its area. When a rule grows
a new file, add the file to its `paths`.
A comment citing a CLAUDE.md section that is not here means the section of that name in one of these files.

| `.claude/rules/` file | Covers |
|------|--------|
| `rust-backend.md` | Tech constraints table, command registration, serde quirk, build-time keys, runtime binaries, logs |
| `mpv.md` | mpv engine internals, init options, and the full landmine stories |
| `streams.md` | The streaming bridge, stream-list invariants, stale urls, stream chip parsing |
| `aiostreams.md` | AIOMetadata inside AIOStreams, rate limits, nested addon status |
| `skip-detection.md` | Skip detection end to end, Next-Up timing, ffmpeg passes, pre-scan, AnimeThemes API |
| `story-arcs.md` | TMDB arc alignment and filler labels |
| `downloads.md` | Download manager: HLS modes, resume validation, path safety |
| `caching.md` | Every cache and store: history, sync, backups, collection writes, release dates |
| `windowing.md` | Fullscreen, minimize and tray restore investigation |
| `frontend-app.md` | Library and Continue Watching records, Detail exit fade, Tailwind scale, performance and memory |
| `conventions.md` | UI / settings / input conventions and the devlog label list |
| `frontend-ui.md` | The glass system shared by every surface, and the index of the `ui-*.md` files |
| `ui-controls.md`, `ui-liquid-filter.md`, `ui-accent.md`, `ui-cursor-light.md`, `ui-logo.md` | Glass internals by topic |
| `ui-home-hero.md`, `ui-home-cards.md`, `ui-rail.md`, `ui-notifications.md`, `ui-detail.md`, `ui-pages.md`, `ui-player-glass.md` | Glass by surface |
| `ui-performance.md` | Frame rate, scrolling, image fades, CSS containment |

| `docs/agents/` file (never loads by itself) | Covers |
|------|--------|
| `codebase-map.md` | What every Rust and frontend module does: read it to find where something lives |
| `symptoms.md` | Where to look first by symptom |
| `versioning.md` | The full version-bump rules |
| `network-tuning.md` | Host-level network advice for power users |

Also: `ROADMAP.md` (stops around 5.8; trust the code over it), `src-tauri/permissions/player.toml` +
`src-tauri/capabilities/default.json` (the permission ledger), `docs/research/` (forensic deep-dives),
`docs/superpowers/specs/` (design specs), `scripts/screenshots/README.md` (release and README images).
