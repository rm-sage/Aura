// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

// ---------------------------------------------------------------------------
// Persistent application settings
//
// One JSON file per "scope" (= signed-in account or "guest"), stored under
//   <app_data_dir>/settings/<scope>.json
// New keys are additive and fall back to defaults via `#[serde(default)]` so
// older settings.<scope>.json files load forward-compatibly.
//
// Two robustness invariants:
//   1. Every save is atomic: write to <scope>.json.tmp, fsync, rename to
//      <scope>.json. A power-loss or crash mid-write leaves the previous
//      good file intact instead of corrupting it.
//   2. Load is non-destructive: if the file exists but FAILS to parse, the
//      bad file is backed up (<scope>.json.bad-<timestamp>) and the
//      in-memory cache is LEFT UNCHANGED. Older code re-read disk in
//      `update_settings` and silently clobbered every user-set field with
//      defaults whenever the file was momentarily unreadable.
//
// Theme is the only setting validated on write; the rest are typed and
// constrained at the wire boundary by serde.
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AppSettings {
    #[serde(default = "default_theme")]
    pub theme: String, // "mica" | "glass" | "midnight"

    // ── Playback defaults ──────────────────────────────────────────────────
    // Audio is driven entirely by `audio_priority` now (see below) — the
    // older `global_audio_lang` / `anime_audio_lang` fields were redundant
    // once the priority list could express "original, en" with a per-title
    // fallback.
    //
    // Subtitles still use a single global language preference. We don't
    // split anime vs non-anime any more — both use the same English-by-
    // default fallback, and per-title overrides cover the unusual cases.
    #[serde(default = "default_subtitle_language")]
    pub subtitle_language: String,

    /// Subset of ISO-639-1 codes the subtitle picker should surface.
    /// Empty = show every track regardless of language (the legacy behaviour).
    /// Lower-cased on save so matching is consistent.
    #[serde(default)]
    pub selectable_subtitle_languages: Vec<String>,

    /// Ordered audio language priority, evaluated per-stream by the
    /// scoring algorithm in PlayerOverlay. Tokens are lower-case ISO 639-1
    /// codes ("en", "ja") plus the literal "original", which is replaced
    /// at evaluation time with the meta's `original_language` (if any).
    /// English is always implicitly appended as a final fallback.
    ///
    /// Default: ["original", "en"] — pick the title's original audio when
    /// AIOMetadata exposes it, otherwise English. Power users can re-order.
    #[serde(default = "default_audio_priority")]
    pub audio_priority: Vec<String>,

    /// The one-time check of `audio_priority` for the single-language list
    /// the old setup wizard wrote has run for this account
    /// (`src/audioPriorityRepair.ts`). Account data, so it syncs with the
    /// list it describes: once any device has run the check, no other device
    /// runs it again and rewrites a list the user later set on purpose. Not
    /// in settings export / import (an imported `false` would re-arm it).
    #[serde(default)]
    pub audio_priority_repaired: bool,

    /// When true, dub disposition (or "Dub" in the track title) penalises
    /// the track heavily so the scorer strongly prefers original audio
    /// even when the language matches a higher-priority dub.
    #[serde(default)]
    pub avoid_dubs: bool,

    /// Optional ISO 3166-1 alpha-2 region code (e.g. "US", "GB", "MX").
    /// Used as a fall-back regional tiebreak when picking between dialect
    /// variants of the same language and the meta's productionCountries
    /// don't disambiguate. Empty = no preference.
    #[serde(default)]
    pub user_region: String,

    // ── Subtitle styling ──────────────────────────────────────────────────
    // Surfaced live via `apply_subtitle_style` — MPV honours these as
    // per-instance properties so we re-push on every settings change.
    /// Font size in MPV units (typical range 20–80, default 45).
    #[serde(default = "default_sub_font_size")]
    pub subtitle_font_size: u32,
    /// Vertical position (0 = top, 100 = bottom). Default 95 = near-bottom.
    #[serde(default = "default_sub_position")]
    pub subtitle_position: u32,
    /// Outline thickness around glyphs (0–10).
    #[serde(default = "default_sub_border_size")]
    pub subtitle_border_size: u32,
    /// Glyph fill colour. `#RRGGBB` or `#RRGGBBAA`.
    #[serde(default = "default_sub_color")]
    pub subtitle_color: String,
    /// Background-box colour behind glyphs. `#00000000` = no box.
    #[serde(default = "default_sub_back_color")]
    pub subtitle_back_color: String,
    /// Optional font family name. Empty = MPV's default sans.
    #[serde(default)]
    pub subtitle_font: String,
    /// Subtitle glyph brightness, 0-100 (%). Scales the RGB of `subtitle_color`
    /// (alpha preserved) so white subs don't sear at peak nits on HDR / OLED.
    /// 100 = the chosen colour unchanged. Applied in `apply_subtitle_style`.
    #[serde(default = "default_sub_brightness")]
    pub subtitle_brightness: u32,

    // ── Discord Rich Presence ──────────────────────────────────────────────
    #[serde(default = "default_true")]
    pub discord_rpc_enabled: bool,
    /// When false, RPC shows only "Watching something on Aura"; titles hidden.
    #[serde(default = "default_true")]
    pub discord_rpc_show_titles: bool,
    /// Per-title hide list (case-insensitive name match). Used even when
    /// show_titles is true: lets users hide *specific* titles.
    #[serde(default)]
    pub discord_rpc_blocked_titles: Vec<String>,
    /// Show RPC for non-playback screens (Home, Library, Settings, etc.).
    /// When false, RPC only lights up while a stream is playing.
    #[serde(default = "default_true")]
    pub discord_rpc_browse_states: bool,

    // ── Window behaviours ──────────────────────────────────────────────────
    /// When the user closes the window, exit cleanly (no tray persistence).
    #[serde(default = "default_true")]
    pub close_on_exit: bool,
    /// When true, the X button hides the window to a tray icon instead of
    /// exiting. Off by default — without explicit opt-in we exit cleanly.
    #[serde(default)]
    pub minimize_to_tray_on_close: bool,

    // ── Scrobbling ─────────────────────────────────────────────────────────
    /// Optional addon URL exposing /scrobble/{type}/{id}.json (AIOMetadata).
    /// When empty, scrobble events become no-ops.
    #[serde(default)]
    pub scrobble_addon_url: String,
    /// Whether Aura scrobbles AUTOMATICALLY as you finish things: the only
    /// scrobbling switch. It governs the playback-driven path (the
    /// completion push at end-of-file, and the shutdown flush). Turning it off
    /// leaves the History page's manual and bulk scrobbling fully working, for
    /// people who would rather decide what gets recorded than have it happen for
    /// them.
    ///
    /// `default_true`, NOT `#[serde(default)]`: automatic scrobbling is the
    /// shipped experience, and a plain bool default would deserialize every
    /// existing settings.json (which has no such key) to `false` and silently
    /// switch it off for everyone who already had it working.
    #[serde(default = "default_true")]
    pub auto_scrobble_enabled: bool,
    /// Entries Aura CREATES on AniList (first watched episode, a rating on an
    /// unlisted title, the Queue to Planning sync) are sent `private: true`.
    /// An existing entry's privacy is never changed. Off by default. Portable
    /// and cloud-synced (an account-behaviour preference, not machine-local).
    #[serde(default)]
    pub anilist_private_entries: bool,
    /// The Queue to AniList Planning sync (listSync.ts). `default_true` for the
    /// same reason as `auto_scrobble_enabled`: a plain bool default would read
    /// every existing settings file as off. Portable and synced.
    #[serde(default = "default_true")]
    pub anilist_queue_sync: bool,
    /// The Queue to Simkl Plan to Watch sync, independent of AniList's.
    /// `default_true`, portable and synced, like `anilist_queue_sync`.
    #[serde(default = "default_true")]
    pub simkl_queue_sync: bool,

    // ── OpenSubtitles ──────────────────────────────────────────────────────
    /// Required for api.opensubtitles.com searches & downloads. Free tier
    /// allows 20 downloads/day. Empty string = subtitle picker disabled.
    /// (Phase 6.0.5 — UI removed, the in-player OpenSubtitles search is no
    /// longer reachable; field kept for forward-compat of existing settings
    /// files.)
    #[serde(default)]
    pub opensubtitles_api_key: String,


    // ── Video quality ──────────────────────────────────────────────────────
    /// LEGACY HDR toggle. Pre-`hdr_mode`, this drove the HDR pipeline as a
    /// boolean: `true` switched on `target-colorspace-hint=yes +
    /// hdr-compute-peak=yes + tone-mapping=auto`, which on most SDR
    /// displays manifested as "everything looks 200% brighter while
    /// playing". Kept here only so older settings.json files migrate
    /// cleanly into `hdr_mode` on first read; new code paths read
    /// `hdr_mode` exclusively.
    #[serde(default = "default_true")]
    pub hdr_enabled: bool,

    /// HDR tone-mapping mode. Tri-state replacement for `hdr_enabled`.
    ///
    ///   • "off"          → no HDR pipeline at all (target-colorspace-hint=no,
    ///                      hdr-compute-peak=no, tone-mapping=clip). Best for
    ///                      SDR displays watching SDR content; identical to
    ///                      what users saw on the paused frame in the old
    ///                      "on" mode.
    ///   • "sdr"          → tone-map HDR sources DOWN to SDR (bt.709 / 1886,
    ///                      target-peak=203 cd/m², tone-mapping=mobius,
    ///                      hdr-compute-peak=yes). Best for SDR displays
    ///                      watching HDR content — preserves midtone
    ///                      brightness without the "boosted" look.
    ///   • "passthrough"  → send HDR signal to the display unchanged
    ///                      (target-colorspace-hint=yes, hdr-compute-peak=yes,
    ///                      tone-mapping=auto). Best for HDR-capable displays.
    ///
    /// Default "sdr": most users have SDR displays. The previous default
    /// of "yes/auto/yes" (now equivalent to passthrough) over-brightened
    /// HDR content on those displays — the symptom the user reported.
    #[serde(default = "default_hdr_mode")]
    pub hdr_mode: String,

    /// Display peak brightness override for HDR passthrough, in nits.
    /// 0 = auto (trust the display capabilities Windows reports through
    /// the swapchain). Non-zero pins mpv's `target-peak` so the HDR
    /// signal is tone-mapped to the panel's REAL peak — needed when the
    /// monitor's OSD mode and what Windows believes disagree (e.g. an
    /// OLED switched to DisplayHDR True Black ~400/465-nit mode while
    /// Windows still reports the 1000-nit mode), which otherwise blows
    /// out highlights. Only consulted in "passthrough" mode.
    #[serde(default)]
    pub hdr_target_peak_nits: u32,

    // ── Audio ──────────────────────────────────────────────────────────────
    /// WASAPI exclusive mode + bitstream passthrough for AVR/soundbar.
    /// Takes effect on next app restart. Default off so other audio apps
    /// keep their device access.
    #[serde(default)]
    pub audio_passthrough: bool,

    /// EBU R128 loudness normalization (the `@loudnorm` audio filter).
    /// MIRROR of the frontend `auraSettings.loudnessNormalization` flag —
    /// the frontend stays the user-facing source of truth and re-persists
    /// this on every toggle via `set_audio_loudnorm`. The backend copy
    /// exists so the engine can install the filter at mpv init (before
    /// the first loadfile), which is what makes normalized volume
    /// consistent from the first audio frame instead of only after a
    /// seek forced an audio-chain rebuild.
    #[serde(default)]
    pub loudness_normalization: bool,

    /// Last-used playback volume (0..100). Applied to every newly-loaded
    /// stream so the user's chosen level survives across titles and
    /// across app restarts. Per-title volume was never the right model —
    /// volume is a property of the user's environment, not the content.
    #[serde(default = "default_last_volume")]
    pub last_volume: f64,

    // ── Keybindings ────────────────────────────────────────────────────────
    /// Action → key code (KeyboardEvent.code, e.g. "Space", "ArrowLeft").
    /// Defaults are populated by `default_keybindings`. Users may remap any
    /// action via the Keybindings section in Settings.
    #[serde(default = "default_keybindings")]
    pub keybindings: HashMap<String, String>,

    // ── Next-up CTA ────────────────────────────────────────────────────────
    /// Seconds before episode end at which the "Next Up" CTA appears
    /// during series / anime playback. Anime episodes with detected ED
    /// chapters trigger AT the ED end as well, whichever fires first.
    /// Range clamped to [10, 300] on the frontend; 60 is the de-facto
    /// Stremio default and what the user is used to. Set to 0 to
    /// disable the CTA entirely (the user can still manually pick the
    /// next episode from the detail page).
    #[serde(default = "default_next_up_lead_seconds")]
    pub next_up_lead_seconds: u32,

    // ── Anime OP/ED skip ───────────────────────────────────────────────────
    /// "off" | "prompt" | "auto". Default "prompt".
    #[serde(default = "default_skip_op_mode")]
    pub skip_op_mode: String,
    /// "off" | "prompt" | "auto". Default "prompt" — endings often
    /// contain next-episode previews users want to watch.
    #[serde(default = "default_skip_ed_mode")]
    pub skip_ed_mode: String,
    /// "off" | "prompt" | "auto". Default "prompt" — recap segments
    /// are sometimes plot-relevant for first-time viewers.
    #[serde(default = "default_skip_recap_mode")]
    pub skip_recap_mode: String,
    /// When true, AniSkip's `mixed-op` results (recap-bundled openings)
    /// are treated as plain `op`. Default true.
    #[serde(default = "default_true")]
    pub skip_treat_mixed_op_as_op: bool,

    // ── Trailers ───────────────────────────────────────────────────────────
    /// Preferred quality for the "Watch Trailer" player: "auto" (best
    /// available), "720", "1080", "1440", or "2160". Default "1080". 1080p and
    /// above are DASH (separate video + audio, muxed by mpv); 720p is a single
    /// progressive file. Falls back to the best available rendition when the
    /// requested height isn't offered. Also adjustable in-player per trailer.
    #[serde(default = "default_trailer_quality")]
    pub trailer_quality: String,

    // ── Rendering ──────────────────────────────────────────────────────────
    /// When false, WebView2 launches with `--disable-gpu` through the
    /// webview builders' browser arguments (decided once at process startup
    /// in `lib.rs::run`, see `webview_browser_args`). Default true (GPU on). Surfaced as
    /// a user-facing toggle in Settings → Performance because some
    /// systems show better scroll perf with GPU compositing off
    /// (driver-level frame-pacing issues, transparent-window DWM
    /// interaction, etc.). Restart required to take effect: settings
    /// persistence path writes the value, but the arguments are fixed
    /// when the WebView2 environment is created.
    #[serde(default = "default_true")]
    pub gpu_acceleration: bool,

    /// "Real glass over video" (experimental, default OFF): an mpv user
    /// shader blurs and darkens the live video under the player's control
    /// bar and open menus (`mpv/glass.rs`). Depends on this machine's GPU,
    /// so it is MACHINE-LOCAL: kept in `render.json` like
    /// `gpu_acceleration`, stripped from the cloud blob in `sync.ts`
    /// (`readSettingsBlob` / `writeSettingsBlob` / `MACHINE_LOCAL_BACKEND_KEYS`),
    /// and absent from `PORTABLE_BACKEND_FIELDS`.
    #[serde(default)]
    pub real_glass: bool,

    // ── Playback buffer tuning (power-user; applied by apply_buffer_settings) ─
    /// Demuxer forward cache, seconds (mpv `cache-secs`). Larger = more buffered
    /// ahead, smoother on bursty / high-BDP links, but more RAM. Default 180.
    #[serde(default = "default_cache_secs")]
    pub cache_secs: u32,
    /// Demuxer readahead, seconds (mpv `demuxer-readahead-secs`). Usually the
    /// binding constraint for "how far ahead". Default 120.
    #[serde(default = "default_readahead_secs")]
    pub demuxer_readahead_secs: u32,
    /// Demuxer forward byte ceiling, MiB (mpv `demuxer-max-bytes`). The hard cap
    /// on buffered-ahead memory; bigger helps 4K-remux underruns at a RAM cost.
    /// Default 768.
    #[serde(default = "default_demuxer_max_mib")]
    pub demuxer_max_mib: u32,

    /// Directory screenshots are saved to. Empty = the default `Pictures/Aura`
    /// folder (with `app_data_dir()/screenshots` as the fallback when the
    /// Pictures known-folder can't be resolved; see `save_screenshot` in lib.rs).
    /// A machine-local PATH, so it is NOT in the portable field lists in
    /// `settingsTransfer.ts` (paths don't transfer across machines).
    ///
    /// CLOUD SYNC: excluded by an explicit strip in `sync.ts`. Note that being
    /// absent from the portable lists is NOT sufficient on its own — those
    /// gate file export/import only. `sync.ts` ships the whole `get_settings`
    /// object opaquely and `update_settings` below shallow-merges rather than
    /// whitelisting, so a field is excluded only when something actively
    /// removes it. This comment previously claimed an exclusion that did not
    /// exist; the strip was added alongside `download_dir`.
    #[serde(default)]
    pub screenshot_dir: String,

    // ── Downloads ──────────────────────────────────────────────────────────
    /// Root folder downloads are written to. Empty = not chosen yet, in which
    /// case the first download attempt prompts for one via `pick_folder`
    /// (`log_export.rs:92`) and writes the answer back here.
    ///
    /// A machine-local PATH, with the same two exclusions as `screenshot_dir`
    /// above: out of both portable lists, and actively stripped in `sync.ts`.
    /// Without the strip a `D:\` root would sync to a laptop that has no D
    /// drive and every download would fail on a folder the user never chose.
    /// This is the lesson `iptv_playlists` learned the expensive way.
    #[serde(default)]
    pub download_dir: String,
    /// true = organised layout (`Show (Year)/Season 01/Show - S01E07 - Title`),
    /// false = flat (the raw release filename straight into the root). A real
    /// preference rather than a machine fact, so it DOES sync and IS portable.
    #[serde(default = "default_true")]
    pub download_organise: bool,
    // NOTE: crash_reporting_consent + crash_reporting_dsn used to live
    // here but moved to a scope-independent sidecar at
    // `<app_data_dir>/crash-reporting.json` (see crash_reporting.rs).
    // Old settings.json files still containing them are tolerated —
    // serde ignores unknown fields by default — and the legacy values
    // are migrated forward once on first read via
    // `crash_reporting::migrate_from_legacy`.

    // ── Live TV (IPTV) ─────────────────────────────────────────────────────
    /// Configured Live TV playlist sources (M3U / Xtream / EPG). Round-trips
    /// through `get_settings`/`update_settings` like every other field, so
    /// playlists sync + back up with the rest of the user's settings. Xtream
    /// passwords are NOT stored here — they live in the OS keyring keyed by
    /// playlist id (see `iptv.rs`). Default empty.
    #[serde(default)]
    pub iptv_playlists: Vec<crate::iptv::IptvPlaylistSource>,
    /// Id of the playlist Live TV should auto-select on open (instead of the
    /// first one). None = no default → fall back to the first source. Syncs +
    /// backs up with the rest of settings like `iptv_playlists`.
    #[serde(default)]
    pub iptv_default_playlist_id: Option<String>,
}

fn default_theme() -> String { "mica".into() }
fn default_subtitle_language() -> String { "en".into() }
fn default_true() -> bool { true }
fn default_last_volume() -> f64 { 50.0 }
fn default_sub_font_size() -> u32 { 45 }
fn default_sub_position() -> u32 { 95 }
fn default_sub_border_size() -> u32 { 3 }
fn default_sub_color() -> String { "#FFFFFFFF".into() }
fn default_sub_back_color() -> String { "#00000000".into() }
fn default_sub_brightness() -> u32 { 100 }
fn default_cache_secs() -> u32 { 180 }
fn default_readahead_secs() -> u32 { 120 }
fn default_demuxer_max_mib() -> u32 { 768 }
fn default_audio_priority() -> Vec<String> { vec!["original".into(), "en".into()] }
fn default_skip_op_mode() -> String { "prompt".into() }
fn default_skip_ed_mode() -> String { "prompt".into() }
fn default_skip_recap_mode() -> String { "prompt".into() }
fn default_trailer_quality() -> String { "1080".into() }
/// Default to active SDR tone-mapping. The pre-mode default ("on" with
/// target-colorspace-hint=yes + tone-mapping=auto) brightened HDR
/// sources on SDR displays; "sdr" mode performs the same compute-peak
/// detection but compresses highlights via mobius so midtones stay
/// natural. Users with HDR displays can pick "passthrough" in Settings.
fn default_hdr_mode() -> String { "sdr".into() }
/// 60 s matches Stremio's Next-Up timing — empirically this gives
/// users enough time to react during the credits without being so
/// early it covers the climax of the episode body.
fn default_next_up_lead_seconds() -> u32 { 45 }

/// Default action → binding-spec mapping for the player. Action names are
/// stable identifiers consumed by `useKeybindings.ts`; values follow the
/// chord grammar `[Modifier+]*Code` (e.g. "Space", "Ctrl+Digit1").
/// Modifier-less entries are plain `KeyboardEvent.code` values for full
/// back-compat with previously-saved settings.json files.
pub fn default_keybindings() -> HashMap<String, String> {
    let mut m = HashMap::new();
    m.insert("toggle-pause".into(),    "Space".into());
    m.insert("seek-back".into(),       "ArrowLeft".into());
    m.insert("seek-forward".into(),    "ArrowRight".into());
    m.insert("volume-up".into(),       "ArrowUp".into());
    m.insert("volume-down".into(),     "ArrowDown".into());
    m.insert("toggle-osd".into(),      "Backquote".into());
    // The Performance Monitor window, Alt + the ~ key. Handled in PerfMonitor.tsx
    // rather than useKeybindings, so it works while typing and on every page.
    m.insert("perf-monitor".into(),    "Alt+Backquote".into());
    m.insert("cycle-shader".into(),    "KeyS".into());
    m.insert("toggle-subtitles".into(),"KeyV".into());
    m.insert("fullscreen".into(),      "KeyF".into());
    // Panscan toggle (off ↔ 1.0). 1.0 = zoom-and-crop the video to fill
    // the viewport on its constrained axis — what ultrawide users want
    // for 16:9 content and 16:9 users want for 21:9 content. KeyZ is
    // unused by other defaults and matches the convention used by
    // standalone mpv's input.conf for "zoom-style" toggles.
    m.insert("toggle-panscan".into(),  "KeyZ".into());
    // Frame-step defaults — `,` and `.` match VLC + standalone mpv's
    // input.conf convention so the muscle-memory transfers. Anime fans
    // hit these constantly for sakuga inspection / sub-timing checks.
    m.insert("frame-step-back".into(),    "Comma".into());
    m.insert("frame-step-forward".into(), "Period".into());
    // Screenshot — 'c', the classic in-player screenshot key. PrintScreen
    // was tried as the OS-conventional default but Windows intercepts it
    // (Snipping Tool / clipboard capture) so it never reaches the WebView
    // and the bind looked dead; 'c' reliably arrives. Rebindable in
    // Settings -> Keybindings.
    m.insert("screenshot".into(),         "KeyC".into());
    // Skip the current OP / ED / recap / preview (the skip prompt's key), and
    // play the next episode from the Next Up card: Shift + the skip key.
    m.insert("skip-segment".into(),       "KeyX".into());
    m.insert("play-next-episode".into(),  "Shift+KeyX".into());
    // Anime4K v4 chord defaults — match the Stremio Community v5
    // bindings the user is migrating from. Ctrl+0 disables upscaling
    // entirely (sets profile 0 / "None").
    m.insert("anime4k-a".into(),       "Ctrl+Digit1".into());
    m.insert("anime4k-b".into(),       "Ctrl+Digit2".into());
    m.insert("anime4k-c".into(),       "Ctrl+Digit3".into());
    m.insert("anime4k-aa".into(),      "Ctrl+Digit4".into());
    m.insert("anime4k-bb".into(),      "Ctrl+Digit5".into());
    m.insert("anime4k-cc".into(),      "Ctrl+Digit6".into());
    m.insert("anime4k-none".into(),    "Ctrl+Digit0".into());
    m
}

/// Canonical form of a binding spec, mirroring `parseBinding` +
/// `formatBinding` in `useKeybindings.ts`: modifiers in Ctrl, Alt, Shift,
/// Meta order, then the code. `None` for an empty or unparseable spec.
fn canonical_binding(spec: &str) -> Option<String> {
    let mut parts: Vec<&str> = spec.split('+').map(str::trim).filter(|p| !p.is_empty()).collect();
    let code = parts.pop()?;
    let (mut ctrl, mut alt, mut shift, mut meta) = (false, false, false, false);
    for p in parts {
        match p {
            "Ctrl" => ctrl = true,
            "Alt" => alt = true,
            "Shift" => shift = true,
            "Meta" => meta = true,
            _ => return None,
        }
    }
    let mut out = String::new();
    for (on, name) in [(ctrl, "Ctrl+"), (alt, "Alt+"), (shift, "Shift+"), (meta, "Meta+")] {
        if on {
            out.push_str(name);
        }
    }
    out.push_str(code);
    Some(out)
}

/// Add every default action the map lacks. Only MISSING keys are filled, so
/// an explicit "" (the user unbound it) stays unbound. A default whose key
/// another action already holds goes in as "" instead: the user's binding
/// wins and the new row shows Unbound, so one key never runs two actions.
/// Returns true when anything was inserted.
fn fill_missing_default_keybindings(map: &mut HashMap<String, String>) -> bool {
    let mut defaults: Vec<(String, String)> = default_keybindings().into_iter().collect();
    defaults.sort();
    let mut inserted = false;
    for (action, default_spec) in defaults {
        if map.contains_key(&action) {
            continue;
        }
        let canon = canonical_binding(&default_spec);
        let taken = canon.is_some()
            && map.values().any(|v| canonical_binding(v) == canon);
        map.insert(action, if taken { String::new() } else { default_spec });
        inserted = true;
    }
    inserted
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme:                       default_theme(),
            subtitle_language:           default_subtitle_language(),
            selectable_subtitle_languages: Vec::new(),
            discord_rpc_enabled:         true,
            discord_rpc_show_titles:     true,
            discord_rpc_blocked_titles:  Vec::new(),
            discord_rpc_browse_states:   true,
            close_on_exit:               true,
            minimize_to_tray_on_close:   false,
            scrobble_addon_url:          String::new(),
            auto_scrobble_enabled:       true,
            anilist_private_entries:     false,
            anilist_queue_sync:          true,
            simkl_queue_sync:            true,
            opensubtitles_api_key:       String::new(),
            hdr_enabled:                 true,
            hdr_mode:                    default_hdr_mode(),
            hdr_target_peak_nits:        0,
            next_up_lead_seconds:        default_next_up_lead_seconds(),
            audio_passthrough:           false,
            loudness_normalization:      false,
            last_volume:                 default_last_volume(),
            subtitle_font_size:          default_sub_font_size(),
            subtitle_position:           default_sub_position(),
            subtitle_border_size:        default_sub_border_size(),
            subtitle_color:              default_sub_color(),
            subtitle_back_color:         default_sub_back_color(),
            subtitle_font:               String::new(),
            subtitle_brightness:         default_sub_brightness(),
            audio_priority:              default_audio_priority(),
            audio_priority_repaired:     false,
            avoid_dubs:                  false,
            user_region:                 String::new(),
            keybindings:                 default_keybindings(),
            skip_op_mode:                default_skip_op_mode(),
            skip_ed_mode:                default_skip_ed_mode(),
            skip_recap_mode:             default_skip_recap_mode(),
            trailer_quality:             default_trailer_quality(),
            skip_treat_mixed_op_as_op:   true,
            gpu_acceleration:            true,
            real_glass:                  false,
            cache_secs:                  default_cache_secs(),
            demuxer_readahead_secs:      default_readahead_secs(),
            demuxer_max_mib:             default_demuxer_max_mib(),
            screenshot_dir:              String::new(),
            download_dir:                String::new(),
            download_organise:           true,
            iptv_playlists:              Vec::new(),
            iptv_default_playlist_id:    None,
        }
    }
}

// ---------------------------------------------------------------------------
// In-memory cache so high-traffic readers (window event handlers) don't have
// to hit disk. The cache is the source of truth during a session; disk is
// only used to persist on writes.
// ---------------------------------------------------------------------------

static CACHE: OnceLock<Arc<Mutex<AppSettings>>> = OnceLock::new();

fn cache() -> &'static Arc<Mutex<AppSettings>> {
    CACHE.get_or_init(|| Arc::new(Mutex::new(initial_cache(read_render_file()))))
}

/// The cache's first value: defaults, with the machine-local fields
/// (`gpu_acceleration`, the HDR trio) from `render.json`. The launch read
/// render.json for the WebView2 arguments (`load_pre_init`), so the cold cache
/// must say the same: `load()` returns the cache unchanged when the active
/// scope has no settings file (or an empty or unreadable one), and a cache
/// left at the default `true` there showed the switch ON for a launch that
/// ran with it OFF, and the next unrelated `save` rewrote render.json to
/// `true`. Read once, here, never in `snapshot()` (a hot path).
fn initial_cache(render_pref: Option<RenderPref>) -> AppSettings {
    let mut s = AppSettings::default();
    if let Some(p) = render_pref {
        p.apply_to(&mut s);
    }
    s
}

pub fn snapshot() -> AppSettings {
    cache().lock().unwrap().clone()
}

// ---------------------------------------------------------------------------
// Active scope ("guest" or a per-account identifier).
//
// The scope decides which `<scope>.json` file is the source of truth at any
// given time. It changes on login / logout / guest-mode entry — the
// frontend invokes `set_settings_scope` after auth state changes; the
// backend startup hook also seeds it from the persisted session so MPV
// init doesn't pick up the wrong config on first paint.
// ---------------------------------------------------------------------------

const GUEST_SCOPE: &str = "guest";

static ACTIVE_SCOPE: OnceLock<Mutex<String>> = OnceLock::new();

fn scope_lock() -> &'static Mutex<String> {
    ACTIVE_SCOPE.get_or_init(|| Mutex::new(GUEST_SCOPE.to_string()))
}

fn current_scope() -> String {
    scope_lock().lock().unwrap().clone()
}

/// Derive a stable per-account scope id from a Stremio auth_key. We hash
/// the prefix so the resulting filename never leaks the credential into
/// the user's filesystem; 12 hex chars is plenty to collision-proof
/// realistic install bases.
pub fn scope_from_auth_key(auth_key: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    auth_key.hash(&mut hasher);
    format!("user-{:016x}", hasher.finish())
}

// ---------------------------------------------------------------------------
// Pre-init load — reads settings WITHOUT an AppHandle. Used by `lib.rs::run`
// before the Tauri builder runs, to pick up the `gpu_acceleration` flag for
// the WebView2 browser arguments (`lib.rs::webview_browser_args`). Falls
// back to defaults on any error since we're running before our normal
// logging is up: losing a pre-init read here just means the app starts with
// default settings, which is the same as a fresh install.
//
// GPU acceleration is a per-machine GPU workaround, not an account
// preference, so it has ONE machine-local home: `render.json` beside the
// settings dir (`%APPDATA%\com.aura.app\render.json`). Every settings save
// writes it, every scope load reads it back over the scope file's value, and
// the launch reads only it, so the switch the user sees is always what the
// next launch does. It is also kept out of the cloud blob and settings
// export (sync.ts, settingsTransfer.ts).
//
// The HDR settings (`hdr_mode`, `hdr_enabled`, `hdr_target_peak_nits`) share
// that home: they describe the display this machine is plugged into, not the
// account, so a sign-in on the same machine must not swap them for whatever
// that account's scope file held. They are optional in render.json: a file
// written before they moved there (or by the legacy scan below) has none, and
// the scope file's values then stand until the next save writes them.
//
// Only when `render.json` is absent (the first launch after an upgrade) does
// the launch fall back, once, to the legacy scan: walk every scope file
// under `%APPDATA%\com.aura.app\settings\*.json` and treat the launch as off
// when ANY scope has the flag off. That answer is written to `render.json`
// straight away.
// ---------------------------------------------------------------------------

#[cfg(target_os = "windows")]
fn pre_init_settings_root() -> Option<PathBuf> {
    let appdata = std::env::var("APPDATA").ok()?;
    Some(PathBuf::from(appdata).join("com.aura.app").join("settings"))
}

#[cfg(not(target_os = "windows"))]
fn pre_init_settings_root() -> Option<PathBuf> {
    // Best-effort cross-platform fallback. dirs crate would be nicer
    // but we don't depend on it; the gpu-acceleration toggle is
    // primarily for Windows where the WebView2 / DWM compositor
    // interaction is the main culprit.
    if cfg!(target_os = "macos") {
        let home = std::env::var("HOME").ok()?;
        Some(PathBuf::from(home).join("Library").join("Application Support").join("com.aura.app").join("settings"))
    } else {
        let home = std::env::var("HOME").ok()?;
        Some(PathBuf::from(home).join(".config").join("com.aura.app").join("settings"))
    }
}

/// The machine-local `render.json` (see the block comment above).
fn render_pref_path() -> Option<PathBuf> {
    Some(pre_init_settings_root()?.parent()?.join("render.json"))
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct RenderPref {
    gpu_acceleration: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hdr_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hdr_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hdr_target_peak_nits: Option<u32>,
    /// "Real glass over video" (optional like the HDR fields: absent in a
    /// render.json written before it existed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    real_glass: Option<bool>,
}

impl RenderPref {
    /// Every machine-local field of `s`, as the next save writes them.
    fn from_settings(s: &AppSettings) -> Self {
        RenderPref {
            gpu_acceleration: s.gpu_acceleration,
            hdr_mode: Some(s.hdr_mode.clone()),
            hdr_enabled: Some(s.hdr_enabled),
            hdr_target_peak_nits: Some(s.hdr_target_peak_nits),
            real_glass: Some(s.real_glass),
        }
    }

    /// Lay the machine-local values over a scope's settings. An HDR field
    /// render.json does not hold yet leaves the scope's value in place.
    fn apply_to(&self, s: &mut AppSettings) {
        s.gpu_acceleration = self.gpu_acceleration;
        if let Some(m) = &self.hdr_mode {
            s.hdr_mode = m.clone();
        }
        if let Some(e) = self.hdr_enabled {
            s.hdr_enabled = e;
        }
        if let Some(n) = self.hdr_target_peak_nits {
            s.hdr_target_peak_nits = n;
        }
        if let Some(g) = self.real_glass {
            s.real_glass = g;
        }
    }
}

/// The machine-local `render.json`; None when it is absent or unreadable.
fn read_render_file() -> Option<RenderPref> {
    let text = std::fs::read_to_string(render_pref_path()?).ok()?;
    serde_json::from_str::<RenderPref>(&text).ok()
}

/// The machine-local `gpu_acceleration`; None when `render.json` is absent or
/// unreadable.
fn read_render_pref() -> Option<bool> {
    read_render_file().map(|p| p.gpu_acceleration)
}

/// Atomic write of `render.json` (tmp, fsync, rename), like `save`.
fn write_render_pref(pref: &RenderPref) -> Result<(), String> {
    let path = render_pref_path().ok_or("render.json path unresolvable")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string(pref).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// The launch's settings without an AppHandle: defaults, with
/// `gpu_acceleration` from `render.json`, else (absent: an upgrade) from the
/// legacy any-scope-off scan, whose answer is then written to `render.json`.
/// Used for the pre-WebView browser arguments only; runtime reads still go
/// through the AppHandle-aware `load()`.
pub fn load_pre_init() -> Result<AppSettings, String> {
    let mut s = AppSettings::default();
    if let Some(gpu) = read_render_pref() {
        s.gpu_acceleration = gpu;
        return Ok(s);
    }
    let root = pre_init_settings_root().ok_or("settings dir unresolvable")?;
    if !root.exists() {
        return Ok(s);
    }
    let mut any_gpu_off = false;
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            if let Ok(text) = std::fs::read_to_string(&path) {
                if let Ok(parsed) = serde_json::from_str::<AppSettings>(&text) {
                    if !parsed.gpu_acceleration {
                        any_gpu_off = true;
                        break;
                    }
                }
            }
        }
    }
    if any_gpu_off {
        s.gpu_acceleration = false;
    }
    let _ = write_render_pref(&RenderPref {
        gpu_acceleration: s.gpu_acceleration,
        hdr_mode: None,
        hdr_enabled: None,
        hdr_target_peak_nits: None,
        real_glass: None,
    });
    Ok(s)
}

// ---------------------------------------------------------------------------
// Filesystem layout
// ---------------------------------------------------------------------------

fn settings_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("settings");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let scope = current_scope();
    Ok(settings_dir(app)?.join(format!("{scope}.json")))
}

fn legacy_settings_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    // The pre-scope layout: a single settings.json at the app_data root.
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

// ---------------------------------------------------------------------------
// Load / save
// ---------------------------------------------------------------------------

/// Load the active scope's settings into the cache. Returns the resolved
/// settings.
///
/// Failure modes:
///   • file missing            → use defaults (first-run, no migration).
///   • file empty              → use defaults (treat zero-byte as missing).
///   • file present, bad JSON  → BACKUP the bad file with a timestamped
///                                suffix, KEEP the existing cache. Returning
///                                defaults here would let the next save
///                                overwrite the (recoverable) file with
///                                defaults — exactly the bug that caused
///                                user-set fields to reset under the old
///                                layout.
pub fn load<R: Runtime>(app: &AppHandle<R>) -> AppSettings {
    let Ok(path) = settings_path(app) else {
        return snapshot();
    };

    // ── One-time migration from legacy single-file layout. ──
    // If the per-scope file doesn't exist BUT the legacy settings.json
    // does, copy it forward into the current scope so the user keeps
    // their settings on first run after this refactor.
    if !path.exists() {
        if let Ok(legacy) = legacy_settings_path(app) {
            if legacy.exists() {
                if let Ok(text) = std::fs::read_to_string(&legacy) {
                    let _ = std::fs::write(&path, &text);
                }
            }
        }
    }

    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => {
            // No file (first run for this scope) — keep cache at defaults
            // unless something else is already loaded for it.
            return snapshot();
        }
    };

    if raw.trim().is_empty() {
        return snapshot();
    }

    match serde_json::from_str::<AppSettings>(&raw) {
        Ok(mut parsed) => {
            // Machine-local: render.json wins over the scope file's values
            // (see the "Pre-init load" block comment).
            if let Some(p) = read_render_file() {
                p.apply_to(&mut parsed);
            }
            // Merge any newly-added default keybinding actions into
            // the user's saved map. `#[serde(default = ...)]` only
            // applies when the field is MISSING from JSON; if the
            // user's settings.json predates a new action (e.g. the
            // anime4k-a..cc / anime4k-none entries we added later),
            // the field exists but is missing those keys. Without
            // this merge, users had to manually rebind every new
            // action — the symptom that surfaced "Anime4K shader
            // binds don't have a default set."
            //
            // Only ADDS missing keys; never overwrites a user's
            // existing binding. If we filled any in, persist the
            // settings so subsequent loads see the merged map and
            // the user's settings.json reflects what they're using.
            let mut merged_any = fill_missing_default_keybindings(&mut parsed.keybindings);

            // One-time keybinding fix: the screenshot action briefly
            // defaulted to "PrintScreen", which Windows intercepts (Snipping
            // Tool / clipboard) so it never reached the WebView — the bind
            // looked dead. The merge loop above only ADDS missing defaults,
            // so a stale "PrintScreen" an earlier launch already persisted
            // would survive forever. Rewrite exactly that stale value to the
            // new "KeyC" default; a user who deliberately picked another key
            // is left untouched.
            if parsed.keybindings.get("screenshot").map(|s| s.as_str()) == Some("PrintScreen") {
                parsed.keybindings.insert("screenshot".into(), "KeyC".into());
                merged_any = true;
            }

            // The retired `scrobble_enabled` master switch: automatic
            // scrobbling used to need it AND `auto_scrobble_enabled`, so a file
            // that still carries it as false keeps scrobbling off by turning
            // the remaining switch off. Saving drops the key (the field is
            // gone), so this runs once per file. A key arriving later from an
            // older build's cloud blob or export gets the same fold in
            // update_settings (`fold_retired_scrobble_master`).
            let raw_value: serde_json::Value =
                serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
            if let Some(master) = raw_value.get("scrobble_enabled") {
                if master.as_bool() == Some(false) && parsed.auto_scrobble_enabled {
                    parsed.auto_scrobble_enabled = false;
                }
                merged_any = true;
            }

            *cache().lock().unwrap() = parsed.clone();
            if merged_any {
                let _ = save(app, &parsed);
            }
            parsed
        }
        Err(e) => {
            crate::devlog!(
                warn, "settings",
                "failed to parse {} ({e}); preserving in-memory cache",
                path.display()
            );
            // Backup the bad file so the user / a later session can recover
            // by hand. The destination filename is stamped by the system
            // clock so concurrent failures don't overwrite each other.
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let backup = path.with_extension(format!("json.bad-{stamp}"));
            let _ = std::fs::rename(&path, &backup);
            snapshot()
        }
    }
}

/// Atomic save: write to <path>.tmp, fsync, rename onto <path>. A crash
/// or power loss between any two steps leaves the previous good file
/// intact instead of corrupting it.
pub fn save<R: Runtime>(app: &AppHandle<R>, settings: &AppSettings) -> Result<(), String> {
    let path = settings_path(app)?;
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    *cache().lock().unwrap() = settings.clone();
    // The machine-local fields: the render switch (read by the next launch)
    // and the HDR settings (read back over every scope's file).
    let pref = RenderPref::from_settings(settings);
    if read_render_file().as_ref() != Some(&pref) {
        if let Err(e) = write_render_pref(&pref) {
            crate::devlog!(warn, "settings", "render.json write failed: {e}");
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Scope switching
// ---------------------------------------------------------------------------

/// Switch the active scope. Flushes the current cache to the OLD scope's
/// file (so any unsaved changes survive) before swapping `ACTIVE_SCOPE`
/// and loading the new scope's settings into the cache.
///
/// Idempotent: if the requested scope is already active, returns a fresh
/// snapshot without re-touching disk.
pub fn set_active_scope<R: Runtime>(
    app: &AppHandle<R>,
    new_scope: &str,
) -> Result<AppSettings, String> {
    let new_scope = if new_scope.trim().is_empty() {
        GUEST_SCOPE.to_string()
    } else {
        new_scope.to_string()
    };

    {
        let mut active = scope_lock().lock().unwrap();
        if *active == new_scope {
            return Ok(snapshot());
        }

        // Persist the cache under the OLD scope so the user's last edits
        // survive the swap. Best-effort: a failure here means the OLD
        // scope keeps whatever the previous save wrote, which is still
        // safer than losing what's in memory silently.
        let old_path = settings_dir(app)?.join(format!("{}.json", *active));
        let cache_snapshot = cache().lock().unwrap().clone();
        if let Ok(text) = serde_json::to_string_pretty(&cache_snapshot) {
            let tmp = old_path.with_extension("json.tmp");
            if let Ok(mut f) = std::fs::File::create(&tmp) {
                use std::io::Write;
                if f.write_all(text.as_bytes()).is_ok() && f.sync_all().is_ok() {
                    let _ = std::fs::rename(&tmp, &old_path);
                }
            }
        }

        *active = new_scope.clone();
    }

    Ok(load(app))
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_settings<R: Runtime>(app: AppHandle<R>) -> AppSettings {
    load(&app)
}

/// Canonical theme ids the CSS can render — keep in sync with the frontend
/// ThemeEngine `VALID_THEME_IDS`, `ThemeId` in types.ts, and the
/// `:root[data-theme=...]` blocks in App.css. (Previously this list was just
/// mica/glass/midnight, so the six tinted themes were silently rejected on
/// write and never persisted across restarts.)
const VALID_THEMES: &[&str] = &[
    "mica", "glass", "midnight",
    "ember", "forest", "rose", "amethyst", "ocean", "solar",
    "crimson", "contrast", "contrast-azure",
];

/// Validates and persists the theme. Unknown themes are rejected so the
/// frontend can't drift the stored value to something the CSS won't render.
#[tauri::command]
pub async fn set_theme<R: Runtime>(app: AppHandle<R>, theme: String) -> Result<(), String> {
    if !VALID_THEMES.contains(&theme.as_str()) {
        return Err(format!("Unknown theme: {theme}"));
    }
    let mut s = snapshot();
    s.theme = theme;
    save(&app, &s)
}

/// Patch any subset of settings — used by the Settings page.
///
/// CRITICAL: the base for the merge is the in-memory CACHE, never a fresh
/// disk re-read. The legacy implementation re-loaded from disk for every
/// patch and silently fell back to `AppSettings::default()` when the file
/// was momentarily unreadable (post-crash, mid-rename, etc.) — so the
/// next save would clobber every user-set field with defaults except for
/// the keys in the current patch. The cache is always coherent because
/// every successful save writes through it.
#[tauri::command]
pub async fn update_settings<R: Runtime>(
    app: AppHandle<R>,
    patch: serde_json::Value,
) -> Result<AppSettings, String> {
    let mut current =
        serde_json::to_value(snapshot()).map_err(|e| e.to_string())?;

    if let (Some(target), Some(updates)) = (current.as_object_mut(), patch.as_object()) {
        for (k, v) in updates {
            target.insert(k.clone(), v.clone());
        }
        fold_retired_scrobble_master(target, updates);
    }

    let mut next: AppSettings =
        serde_json::from_value(current).map_err(|e| format!("Invalid settings patch: {e}"))?;
    // A patch REPLACES the whole keybindings map, and a blob or export from an
    // older build lacks the newer actions: fill them as load() does.
    fill_missing_default_keybindings(&mut next.keybindings);

    if !VALID_THEMES.contains(&next.theme.as_str()) {
        return Err(format!("Unknown theme: {}", next.theme));
    }

    save(&app, &next)?;
    Ok(next)
}

/// A patch from an older build (a settings export it wrote) may still carry
/// the retired `scrobble_enabled` master switch, which deserialize would drop
/// while keeping the `auto_scrobble_enabled: true` it arrived with. Under that
/// build the pair meant "nothing is sent automatically", so the master's false
/// turns the remaining switch off, as load() does for a file. Cloud pulls strip
/// the key before they get here (sync.ts applyBackendSettings): an older
/// device pushes its untouched default with every blob, which is not a choice.
fn fold_retired_scrobble_master(
    target: &mut serde_json::Map<String, serde_json::Value>,
    patch: &serde_json::Map<String, serde_json::Value>,
) {
    if patch.get("scrobble_enabled").and_then(|v| v.as_bool()) == Some(false) {
        target.insert("auto_scrobble_enabled".into(), serde_json::Value::Bool(false));
    }
}

/// Reset every backend setting to its defaults — wipes theme, audio /
/// subtitle prefs, keybindings, Discord toggles, skip-mode toggles,
/// scrobble URL, etc. Persists the cleared `AppSettings` to disk and
/// returns the new (default) snapshot. Frontend should also clear its
/// own localStorage-backed AuraSettings to fully reset; the backend
/// can't reach that side from here.
#[tauri::command]
pub async fn reset_settings<R: Runtime>(
    app: AppHandle<R>,
) -> Result<AppSettings, String> {
    let mut next = AppSettings::default();
    // Bookkeeping, not a preference: a reset must not re-arm the one-time
    // audio order check, which would then rewrite a single-language list the
    // user picks after the reset.
    next.audio_priority_repaired = snapshot().audio_priority_repaired;
    save(&app, &next)?;
    Ok(next)
}

/// Switch which "scope" the settings file is stored under. Called by the
/// frontend after any auth state change — login (scope = derived from
/// auth_key), logout (scope = "guest"), guest-mode entry from the
/// landing screen (scope = "guest").
#[tauri::command]
pub async fn set_settings_scope<R: Runtime>(
    app: AppHandle<R>,
    auth_key: Option<String>,
) -> Result<AppSettings, String> {
    let scope = match auth_key {
        Some(k) if !k.trim().is_empty() => scope_from_auth_key(&k),
        _ => GUEST_SCOPE.to_string(),
    };
    crate::devlog!(info, "settings", "switching scope → {scope}");
    set_active_scope(&app, &scope)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_older_patch_with_the_master_off_keeps_auto_scrobbling_off() {
        let fold = |patch: serde_json::Value| {
            let mut target = serde_json::Map::new();
            target.insert("auto_scrobble_enabled".into(), serde_json::Value::Bool(true));
            for (k, v) in patch.as_object().unwrap() {
                target.insert(k.clone(), v.clone());
            }
            fold_retired_scrobble_master(&mut target, patch.as_object().unwrap());
            target["auto_scrobble_enabled"].as_bool().unwrap()
        };
        // A v2.2.3 blob at its defaults: nothing was sent automatically.
        assert!(!fold(serde_json::json!({ "scrobble_enabled": false, "auto_scrobble_enabled": true })));
        // Master on: the auto switch meant what it said.
        assert!(fold(serde_json::json!({ "scrobble_enabled": true, "auto_scrobble_enabled": true })));
        // A current patch never carries the key.
        assert!(fold(serde_json::json!({ "auto_scrobble_enabled": true })));
    }

    #[test]
    fn cold_cache_follows_render_json() {
        // The launch ran with Hardware acceleration off: a scope with no
        // settings file must still show (and later save) it off.
        let gpu_only = |gpu: bool| RenderPref {
            gpu_acceleration: gpu,
            hdr_mode: None,
            hdr_enabled: None,
            hdr_target_peak_nits: None,
            real_glass: None,
        };
        assert!(!initial_cache(Some(gpu_only(false))).gpu_acceleration);
        assert!(initial_cache(Some(gpu_only(true))).gpu_acceleration);
        // No render.json: the default.
        assert_eq!(initial_cache(None).gpu_acceleration, AppSettings::default().gpu_acceleration);
    }

    #[test]
    fn render_json_carries_hdr_when_present() {
        // A render.json written before the HDR fields moved there leaves the
        // scope's values alone.
        let old: RenderPref = serde_json::from_str(r#"{"gpu_acceleration":true}"#).unwrap();
        let s = initial_cache(Some(old));
        assert_eq!(s.hdr_mode, AppSettings::default().hdr_mode);
        assert_eq!(s.hdr_target_peak_nits, AppSettings::default().hdr_target_peak_nits);
        // A current one wins over them.
        let mut src = AppSettings::default();
        src.hdr_mode = "passthrough".into();
        src.hdr_target_peak_nits = 465;
        let pref = RenderPref::from_settings(&src);
        let text = serde_json::to_string(&pref).unwrap();
        let back: RenderPref = serde_json::from_str(&text).unwrap();
        assert_eq!(back, pref);
        let s = initial_cache(Some(back));
        assert_eq!(s.hdr_mode, "passthrough");
        assert_eq!(s.hdr_target_peak_nits, 465);
        assert!(s.hdr_enabled);
    }
}
