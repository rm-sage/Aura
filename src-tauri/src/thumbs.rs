// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Hover-scrub thumbnail extractor — ffmpeg-per-hover, never-stale.
//
// Replaces the old in-process named "thumb" libmpv instance (player.rs) that
// confirmed seeks by POLLING `playback-time`, which raced on remote streams
// and surfaced stale/wrong frames + rapid-hover races. ffmpeg-per-hover is
// never-stale BY CONSTRUCTION: each invocation seeks to the target and decodes
// exactly the frame it lands on — there is no shared/persistent decoder state
// to go wrong. The cost is ~1-3 s on a cold first hover (no warm decoder),
// which is the accepted tradeoff for always-correct frames; warm re-hovers hit
// the frontend cache instantly.
//
// Reuses the already-bundled `lib/ffmpeg.exe` (no new binary) via
// `silencedetect::ffmpeg_command` (resolver + CREATE_NO_WINDOW). Same security
// posture as silencedetect: http(s) only + `-protocol_whitelist`. Passes the
// direct `streamUrl` (NOT the 127.0.0.1:11471 bridge — TLS-cert mismatch breaks
// it, per the CLAUDE.md streaming-bridge constraint). Runs entirely outside the
// main mpv render instance, so the MPV landmines (#2 WASAPI, #3 seek
// crit-section, #4 observed-property channel) do not apply.
// ---------------------------------------------------------------------------

use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::AppHandle;
use tokio::sync::Semaphore;

/// Per-extraction timeout for the cold ffmpeg fallback. A cold TLS/DNS + open +
/// keyframe seek on a remote debrid stream is NOT "a couple seconds": measured
/// against a torbox host it blew past 12 s (the old value) on the very streams
/// the FFI engine had already given up on, so the fallback timed out too and the
/// scrubber showed the loader then nothing. 20 s matches the FFI demuxer-open
/// budget and gives the cold ffmpeg a real chance before we fall back to the
/// plain timestamp tooltip. Still bounded so a dead URL can't wedge a decoder.
const THUMB_TIMEOUT: Duration = Duration::from_secs(20);

/// Unique temp-file counter so concurrent extractions never clobber each
/// other's output (the old code serialised on a mutex; we allow a little
/// parallelism instead).
static THUMB_SEQ: AtomicU64 = AtomicU64::new(0);

/// Cap concurrent ffmpeg extractions. The frontend already debounces (220 ms)
/// + supersedes rapid hovers, so this is belt-and-suspenders against a fast
/// scrub spawning a pile of decoders.
static THUMB_GATE: Semaphore = Semaphore::const_new(3);

/// Bumped by every [`release_thumbnails`]. A request remembers the value it
/// started with; a later one means nobody wants its frame any more.
static RELEASES: AtomicU64 = AtomicU64::new(0);

/// The release count now, for [`released_since`].
pub fn release_mark() -> u64 {
    RELEASES.load(Ordering::SeqCst)
}

/// Was the loader told to let go after `mark` was taken?
pub fn released_since(mark: u64) -> bool {
    release_mark() != mark
}

/// The player is stalling or moved on: close the thumb engine's connection and
/// give up on every frame still being made, the ffmpeg fallback included. The
/// engine stays up; the next request opens its stream again.
#[tauri::command]
pub async fn release_thumbnails() {
    RELEASES.fetch_add(1, Ordering::SeqCst);
    #[cfg(target_os = "windows")]
    let _ = tokio::task::spawn_blocking(crate::mpv::thumb::release).await;
}

/// Standard base64 (with padding). Tiny inline impl — avoids a crate dep for a
/// few-KB transient thumbnail. (Moved here from player.rs with the rest of the
/// thumb path.)
fn b64_encode(data: &[u8]) -> String {
    const T: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// Result shape for `extract_thumbnail`. `at` is the requested time — ffmpeg's
/// pre-input `-ss` is keyframe-snapped (off by up to a GOP), which the frontend
/// caches against the requested second exactly as before.
#[derive(serde::Serialize)]
pub struct ThumbResult {
    pub data_url: String,
    pub at: f64,
}

/// Extract a single seek-accurate JPEG thumbnail at `at_seconds` from `url`.
///
/// Primary path is the warm headless libmpv FFI engine (`mpv::thumb`): fast on
/// repeated hovers (open stream + decoder reused) and never-stale (screenshot
/// gated on mpv's `playback-restart` event). Falls back to a cold
/// ffmpeg-per-hover extraction. Best-effort throughout: any failure resolves to
/// `Ok(None)` so the scrubber falls back to the timestamp tooltip.
///
/// `prewarm` only opens the stream in the FFI engine ahead of the first hover
/// (its frame is thrown away), so it never reaches the ffmpeg fallback: that
/// opens yet another connection and leaves nothing warm.
#[tauri::command]
pub async fn extract_thumbnail(
    app: AppHandle,
    url: String,
    at_seconds: f64,
    prewarm: Option<bool>,
) -> Result<Option<ThumbResult>, String> {
    if url.is_empty() || !at_seconds.is_finite() || at_seconds < 0.0 {
        return Ok(None);
    }
    // Kill-switch for users who hit a problem with the engine.
    if std::env::var("AURA_NO_THUMBS").is_ok() {
        return Ok(None);
    }
    let mark = release_mark();
    // Direct stream URL only (same one the main player gets); never the
    // loopback bridge. Mirrors silencedetect's guard.
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Ok(None);
    }

    // Primary: warm headless libmpv FFI engine. It blocks on a worker-thread
    // round-trip, so it must run on a blocking thread, never the async runtime.
    #[cfg(target_os = "windows")]
    {
        use crate::mpv::thumb::ThumbOutcome;
        let u = url.clone();
        match tokio::task::spawn_blocking(move || crate::mpv::thumb::extract(u, at_seconds, mark)).await {
            Ok(Ok(ThumbOutcome::Frame(r))) => return Ok(Some(r)),
            // A newer hover coalesced this request away before it ran (that
            // newer request produces the frame), or it was released. Return None directly: spawning
            // a cold ffmpeg for a superseded hover would be pure waste.
            Ok(Ok(ThumbOutcome::Superseded)) => return Ok(None),
            // The FFI engine ran its real attempts and produced no frame (a
            // software-decode seek that couldn't confirm within the event
            // timeouts on a slow/flaky remote stream, most often). THIS is the
            // case the ffmpeg-per-hover fallback exists for: it re-opens the
            // stream cold with a fast input seek and a generous 12 s budget, so
            // it lands frames the warm FFI engine gives up on. Previously this
            // fell straight through to Ok(None) and the scrubber showed the
            // loader then nothing — the "hover thumbnails stopped working" bug
            // on HEVC/debrid streams.
            Ok(Ok(ThumbOutcome::NoFrame)) =>
                crate::devlog!(debug, "thumbs", "ffi thumb produced no frame, ffmpeg fallback"),
            Ok(Err(e)) => crate::devlog!(debug, "thumbs", "ffi thumb error, ffmpeg fallback: {e}"),
            Err(e) => crate::devlog!(debug, "thumbs", "ffi thumb join error, ffmpeg fallback: {e}"),
        }
    }

    if prewarm == Some(true) || released_since(mark) {
        return Ok(None);
    }

    // Fallback: cold ffmpeg-per-hover.
    extract_via_ffmpeg(&app, &url, at_seconds, mark).await
}

/// Cold ffmpeg-per-hover extraction via the bundled `lib/ffmpeg.exe`. ~1-3 s
/// (re-opens the stream each call); used only when the warm FFI engine is
/// unavailable or yields nothing. `url` is pre-validated http(s).
async fn extract_via_ffmpeg(
    app: &AppHandle,
    url: &str,
    at_seconds: f64,
    mark: u64,
) -> Result<Option<ThumbResult>, String> {
    // Bound concurrency. A closed semaphore is impossible (static + never
    // closed), so the acquire only fails on a poisoned runtime — soft miss.
    let _permit = match THUMB_GATE.acquire().await {
        Ok(p) => p,
        Err(_) => return Ok(None),
    };
    if released_since(mark) {
        return Ok(None);
    }

    let seq = THUMB_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut out_path = std::env::temp_dir();
    out_path.push(format!("aura-thumb-{seq}.jpg"));
    let out_str = out_path.to_string_lossy().to_string();
    let label = crate::stremio::redact_sensitive_url(url);
    let ss = format!("{at_seconds}");

    let mut cmd = crate::silencedetect::ffmpeg_command(app);
    cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error"]);
    cmd.args(["-protocol_whitelist", "http,https,tcp,tls,crypto"]);
    // `-ss` BEFORE `-i` = fast input seek (accurate by default via mpv/ffmpeg's
    // accurate_seek). One frame, 320 px wide, ~q4 JPEG.
    cmd.arg("-ss").arg(&ss);
    cmd.arg("-i").arg(url);
    cmd.args(["-frames:v", "1", "-vf", "scale=320:-2", "-q:v", "4", "-y"]);
    cmd.arg(&out_str);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // On timeout the status future is dropped, dropping the child → killed.
    cmd.kill_on_drop(true);

    let status = tokio::select! {
        status = tokio::time::timeout(THUMB_TIMEOUT, cmd.status()) => status,
        // Dropping the other branch kills the child, as on a timeout.
        _ = async {
            while !released_since(mark) {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        } => {
            let _ = std::fs::remove_file(&out_path);
            return Ok(None);
        }
    };

    let result: Result<Option<ThumbResult>, String> = match status {
        Ok(Ok(st)) if st.success() => match std::fs::read(&out_path) {
            Ok(bytes) if !bytes.is_empty() => Ok(Some(ThumbResult {
                data_url: format!("data:image/jpeg;base64,{}", b64_encode(&bytes)),
                at: at_seconds,
            })),
            _ => Ok(None),
        },
        Ok(Ok(_)) => {
            crate::devlog!(debug, "thumbs", "[{}] ffmpeg returned non-zero", label);
            Ok(None)
        }
        Ok(Err(e)) => {
            crate::devlog!(debug, "thumbs", "[{}] ffmpeg spawn failed: {}", label, e);
            Ok(None)
        }
        Err(_) => {
            crate::devlog!(debug, "thumbs", "[{}] ffmpeg timed out", label);
            Ok(None)
        }
    };

    let _ = std::fs::remove_file(&out_path);
    result
}
