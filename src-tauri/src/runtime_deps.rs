// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! On-demand runtime binaries.
//!
//! The large optional-feature binaries (`ffmpeg.exe` for skip detection,
//! `ffprobe.exe` for casting transmux, the `libmpv-2.dll` core and `yt-dlp.exe`
//! for trailers) are NOT shipped in the installer; that keeps ~314 MB out of
//! every update download. Instead they're hosted as assets on the
//! `runtime-deps` GitHub *prerelease* (prerelease so it never becomes the
//! "Latest" release the updater's `releases/latest/...` URL resolves to) and
//! fetched on first use into a stable per-user directory that survives app
//! updates (`<app_local_data>/runtime`), each verified against a baked SHA-256.
//!
//! yt-dlp is the exception after its first install: it rots as YouTube
//! changes, so once installed it keeps itself current straight from upstream
//! (`github.com/yt-dlp/yt-dlp` releases), at most one check a day, every
//! download verified against the release's SHA2-256SUMS whose OpenPGP
//! signature is checked against yt-dlp's baked signing key. See "yt-dlp
//! auto-update" below.
//!
//! Resolution order is unchanged for users who already have the binary:
//! [`resolved_path`] (downloaded copy) is checked FIRST by
//! `silencedetect::ffmpeg_bin` and `cast::locate_tool`, then their existing
//! bundle/exe/dev candidates, then PATH, so a system ffmpeg, a hand-placed
//! `lib/ffmpeg.exe`, or an old bundled copy left over from a prior version all
//! still work and nothing regresses.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// One downloadable binary.
struct Dep {
    /// Filename on disk. Usually also the GitHub asset name, but not always:
    /// yt-dlp is published under a VERSIONED asset name (see its entry).
    name: &'static str,
    /// Direct download URL (runtime-deps prerelease asset). Independent of
    /// `name`: the file always lands on disk as `name`.
    url: &'static str,
    /// Lowercase-hex SHA-256 of the expected file. Bump this (and replace the
    /// asset) to ship a newer binary: a mismatch forces a fresh download.
    sha256: &'static str,
}

const DEPS: &[Dep] = &[
    Dep {
        name: "ffmpeg.exe",
        url: "https://github.com/rm-sage/Aura/releases/download/runtime-deps/ffmpeg.exe",
        sha256: "228d7a8556258de907fdb55f36850078ebc7680b84ec30d84ea02e99bec1d1eb",
    },
    Dep {
        name: "ffprobe.exe",
        url: "https://github.com/rm-sage/Aura/releases/download/runtime-deps/ffprobe.exe",
        sha256: "0fde260f5abd35c9cafd96f594cc76365a780c1b73a90e35b6a3409ea1db1bf0",
    },
    // The mpv core (Windows). Unlike ffmpeg/ffprobe this is REQUIRED for any
    // playback: the first-run gate (PlaybackEngineGate) downloads it before the
    // engine starts. Only fresh installs fetch it: an update keeps the prior
    // version's libmpv-2.dll in the install dir, which the engine resolver finds.
    Dep {
        name: "libmpv-2.dll",
        url: "https://github.com/rm-sage/Aura/releases/download/runtime-deps/libmpv-2.dll",
        sha256: "9826b77fb42559752cd37a19191169a986aa4e929eb37705c3345d25a5f6d034",
    },
    // yt-dlp (Windows): resolves a "Watch Trailer" YouTube id to a direct CDN
    // URL for in-player playback. Optional: absent means the trailer button
    // fetches it on first use.
    //
    // Unlike the other three, yt-dlp ROTS. It tracks YouTube's server side,
    // which changes every few weeks, so a pinned copy is guaranteed to stop
    // working on a schedule. 2026.06.09 did: it resolved through the ANDROID_VR
    // player client, whose links Google began refusing for the open-ended range
    // Lavf sends, so every trailer failed with mpv error -13 while the resolve
    // itself "succeeded". That is why an installed copy now updates itself
    // from upstream (see "yt-dlp auto-update"); this pin is only the FIRST
    // install (immutable, GPG-checked by the maintainer, no api.github.com
    // round trip on a trailer click) and the floor an upstream copy may never
    // fall below.
    //
    // Published under a VERSIONED asset name, never by overwriting yt-dlp.exe.
    // Every shipped build bakes its own URL + SHA; overwriting the asset they
    // point at would turn a fresh install of an older build into a checksum
    // failure. To bump: verify the release's SHA2-256SUMS against its .sig and
    // yt-dlp's public.key, upload as yt-dlp-<version>.exe, update both lines.
    //
    // 2026.08.19, SHA verified against yt-dlp's signed SHA2-256SUMS
    // (signing key AC0C BBE6 848D 6A87 3464 AF4E 57CF 6593 3B5A 7581).
    Dep {
        name: "yt-dlp.exe",
        url: "https://github.com/rm-sage/Aura/releases/download/runtime-deps/yt-dlp-2026.08.19.exe",
        sha256: "66674953fe251b89f4d08c5f0e35e0728679bd67ab3d7d05c0562af101dd3e7a",
    },
];

/// Resolved runtime directory, set once at startup by [`init`].
static RUNTIME_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Compute + cache `<app_local_data>/runtime` and make sure it exists. Call once
/// in setup. Idempotent. On failure the on-demand path is simply unavailable and
/// the resolvers fall back to their bundle/PATH candidates. Also starts the
/// background yt-dlp updater (it does nothing unless yt-dlp is installed).
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    if RUNTIME_DIR.get().is_some() {
        return;
    }
    let Ok(base) = app.path().app_local_data_dir() else {
        crate::devlog!(warn, "runtime", "no app_local_data_dir: on-demand binaries unavailable");
        return;
    };
    let dir = base.join("runtime");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        crate::devlog!(warn, "runtime", "could not create {}: {e}", dir.display());
        return;
    }
    let _ = RUNTIME_DIR.set(dir);
    spawn_ytdlp_auto_update(app.clone());
}

/// The runtime directory, if [`init`] has run.
pub fn dir() -> Option<PathBuf> {
    RUNTIME_DIR.get().cloned()
}

/// Path to a previously-downloaded binary in the runtime dir, if it exists.
/// Used as the first candidate by the feature resolvers. Existence-only (cheap);
/// integrity is enforced by [`ensure_runtime_dep`] before the feature runs.
pub fn resolved_path(name: &str) -> Option<PathBuf> {
    let p = dir()?.join(name);
    p.is_file().then_some(p)
}

fn dep_for(name: &str) -> Option<&'static Dep> {
    DEPS.iter().find(|d| d.name == name)
}

fn dep_index(name: &str) -> Option<usize> {
    DEPS.iter().position(|d| d.name == name)
}

/// One download lock per `DEPS` entry (same index). Two ensures of the same
/// binary (skip detection's ffmpeg fetch plus a Settings > Runtime components
/// click, or two quick trailer clicks) would otherwise share one `.part` file:
/// the second `File::create` truncates it under the first writer and both
/// fail their checksum. The second caller now waits, then finds the verified
/// file and returns without touching the network. Bounded by shape. The
/// yt-dlp updater takes yt-dlp's lock only for its final rename, so a
/// trailer's ensure never hashes a half-swapped file.
static DEP_LOCKS: [tokio::sync::Mutex<()>; DEPS.len()] =
    [const { tokio::sync::Mutex::const_new(()) }; DEPS.len()];

/// Stall bounds for the asset download. No whole-request timeout: the files
/// are large (libmpv ~115 MB) and a slow but moving link must still finish.
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(60);
/// Hard ceiling on any one binary (libmpv is ~115 MB, ffmpeg ~97 MB), so a
/// misbehaving host can't fill the disk.
const DOWNLOAD_MAX_BYTES: u64 = 512 * 1024 * 1024;

/// Streamed hex SHA-256 so a 200 MB binary isn't slurped into memory.
fn sha256_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// The download client: rustls, HTTPS only (also across redirects, which
/// GitHub release downloads always take), stall-bounded per read.
fn download_client() -> Result<reqwest::Client, String> {
    download_client_builder().build().map_err(|e| format!("client: {e}"))
}

fn download_client_builder() -> reqwest::ClientBuilder {
    // A bare `Client::new()` had no timeouts, so a connection that stalled
    // mid-body (sleep / resume, Wi-Fi handover) left `chunk()` pending forever:
    // the engine gate froze at its percentage with no Retry, and every later
    // ffmpeg ensure in the session waited on the same hung promise. The read
    // timeout is per read, so it only fires when no bytes arrive for 60 s.
    reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
        .read_timeout(DOWNLOAD_READ_TIMEOUT)
        // Content-Length is the size cap's early check and the progress total.
        .no_gzip()
        .no_brotli()
        .user_agent(concat!("Aura/", env!("CARGO_PKG_VERSION"), " runtime-deps"))
}

/// Stream `url` into `dest` (created / truncated), calling `on_progress` with
/// `(downloaded, total)` per chunk. A partial file is removed on any error, so
/// an interrupted download never looks complete. Returns the byte count.
async fn stream_to_file(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    label: &str,
    max_bytes: u64,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<u64, String> {
    let stalled = |e: &reqwest::Error| e.is_timeout() || e.is_connect();
    let mut resp = client.get(url).send().await.map_err(|e| {
        if stalled(&e) {
            format!("download {label} could not connect or stalled; check the connection and try again")
        } else {
            format!("download {label}: {}", if e.is_redirect() { "bad redirect" } else { "request failed" })
        }
    })?;
    if !resp.status().is_success() {
        return Err(format!("download {label}: HTTP {}", resp.status().as_u16()));
    }
    let total = resp.content_length().unwrap_or(0);
    if total > max_bytes {
        return Err(format!("download {label}: {total} bytes is larger than expected"));
    }
    let mut file = std::fs::File::create(dest).map_err(|e| format!("create {}: {e}", dest.display()))?;
    let result: Result<u64, String> = async {
        use std::io::Write;
        let mut downloaded: u64 = 0;
        while let Some(chunk) = resp.chunk().await.map_err(|e| {
            if e.is_timeout() {
                format!("download {label} stalled (no data for 60 s); try again")
            } else {
                format!("read {label}: connection dropped")
            }
        })? {
            downloaded += chunk.len() as u64;
            if downloaded > max_bytes {
                return Err(format!("download {label}: larger than expected"));
            }
            file.write_all(&chunk).map_err(|e| format!("write {}: {e}", dest.display()))?;
            on_progress(downloaded, total);
        }
        file.flush().map_err(|e| format!("flush {}: {e}", dest.display()))?;
        Ok(downloaded)
    }
    .await;
    drop(file);
    if result.is_err() {
        let _ = std::fs::remove_file(dest);
    }
    result
}

/// Fetch a small file (checksum list, signature) into memory, capped.
async fn fetch_small(client: &reqwest::Client, url: &str, label: &str, cap: usize) -> Result<Vec<u8>, String> {
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("{label}: {}", if e.is_timeout() { "timed out" } else { "request failed" }))?;
    if !resp.status().is_success() {
        return Err(format!("{label}: HTTP {}", resp.status().as_u16()));
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("{label}: {}", if e.is_timeout() { "stalled" } else { "connection dropped" }))?
    {
        if out.len() + chunk.len() > cap {
            return Err(format!("{label}: larger than expected"));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Cheap presence check (no hashing): true when the binary is on disk in the
/// runtime dir. The frontend uses it to decide whether to offer/trigger a
/// download before invoking an optional feature.
#[tauri::command]
pub fn runtime_dep_present(name: String) -> bool {
    resolved_path(&name).is_some()
}

/// Ensure a runtime binary is downloaded + verified, returning its absolute
/// path. No-op when a correct copy already exists. Otherwise streams the asset
/// down (emitting `runtime-dep-progress` events `{name, downloaded, total,
/// done}`), verifies the SHA-256, and atomically moves it into place. A hash
/// mismatch (stale/corrupt) forces a fresh download. For yt-dlp a copy the
/// auto-updater installed (recorded with its verified hash, at or above the
/// pin) counts as correct too, or every trailer click would roll it back.
#[tauri::command]
pub async fn ensure_runtime_dep<R: Runtime>(
    app: AppHandle<R>,
    name: String,
) -> Result<String, String> {
    let idx = dep_index(&name).ok_or_else(|| format!("unknown runtime dep: {name}"))?;
    let dep = &DEPS[idx];
    let dir = dir().ok_or_else(|| "runtime dir unavailable".to_string())?;
    let target = dir.join(dep.name);
    let is_ytdlp = dep.name == YTDLP;

    // Held for the whole check + download + install, so a concurrent ensure of
    // the same binary re-checks the target only after this one has finished.
    let _download_guard = DEP_LOCKS[idx].lock().await;

    // Already present + correct: done (no network).
    if target.is_file() {
        match sha256_file(&target) {
            Ok(h) if h.eq_ignore_ascii_case(dep.sha256) => {
                if is_ytdlp {
                    ytdlp_record_installed(&dir, ytdlp_pinned_copy());
                }
                return Ok(target.to_string_lossy().into_owned());
            }
            Ok(h) if is_ytdlp && ytdlp_upstream_hash_acceptable(&dir, &h) => {
                return Ok(target.to_string_lossy().into_owned());
            }
            Ok(_) => crate::devlog!(
                warn, "runtime", "{} present but hash mismatch: re-downloading", dep.name
            ),
            Err(e) => crate::devlog!(
                warn, "runtime", "{} present but unreadable ({e}): re-downloading", dep.name
            ),
        }
    }

    match install_pinned(&app, dep, &dir, &target).await {
        Ok(()) => {}
        // The pinned asset is yt-dlp's first-install source; when it can't be
        // had (asset gone, checksum mismatch, GitHub hiccup on that URL) the
        // signed upstream release is an equally verified second source.
        Err(e) if is_ytdlp => {
            crate::devlog!(warn, "runtime", "pinned yt-dlp install failed ({e}); trying the upstream release");
            // Reset the bars: the failed pinned attempt may have left them at
            // any percentage, and this is a second, separate download.
            let _ = app.emit("runtime-dep-progress", serde_json::json!({ "name": dep.name, "downloaded": 0, "total": 0 }));
            // The updater stages into the same `yt-dlp.exe.update` file: never
            // download over a pass that is running (it may be mid-write or
            // mid-hash). try_lock, never lock: the updater takes this dep's
            // DEP_LOCKS entry (held here) while holding YTDLP_UPDATE_LOCK.
            let _update = YTDLP_UPDATE_LOCK
                .try_lock()
                .map_err(|_| format!("{e} (a yt-dlp update is running; try again shortly)"))?;
            let tag = ytdlp_latest_tag(true).await.map_err(|e2| format!("{e} (upstream check also failed: {e2})"))?;
            let mut last_emit: u64 = 0;
            let staged = ytdlp_fetch_upstream(&tag, &dir, |downloaded, total| {
                // Same ~2 MB throttle as install_pinned.
                if downloaded - last_emit >= 2 * 1024 * 1024 {
                    last_emit = downloaded;
                    let _ = app.emit(
                        "runtime-dep-progress",
                        serde_json::json!({ "name": dep.name, "downloaded": downloaded, "total": total }),
                    );
                }
            })
            .await
            .map_err(|e2| format!("{e} (upstream install also failed: {e2})"))?;
            let copy = ytdlp_swap_in(&dir, staged).map_err(|e2| format!("install {}: {e2}", dep.name))?;
            crate::devlog!(info, "runtime", "installed yt-dlp {} from the upstream release", copy.version);
            ytdlp_record_installed(&dir, copy);
            let _ = app.emit("runtime-dep-progress", serde_json::json!({ "name": dep.name, "downloaded": 0, "total": 0, "done": true }));
            return Ok(target.to_string_lossy().into_owned());
        }
        Err(e) => return Err(e),
    }

    if is_ytdlp {
        ytdlp_record_installed(&dir, ytdlp_pinned_copy());
        // The pin may be behind upstream: look once the first trailer's resolve
        // has had time to finish, so the swap does not meet a running yt-dlp.
        let app2 = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(YTDLP_POST_INSTALL_DELAY).await;
            let _ = ytdlp_update_cycle(&app2, true).await;
        });
    }
    Ok(target.to_string_lossy().into_owned())
}

/// Download the pinned asset for `dep`, verify, and move it into place.
async fn install_pinned<R: Runtime>(app: &AppHandle<R>, dep: &Dep, dir: &Path, target: &Path) -> Result<(), String> {
    crate::devlog!(info, "runtime", "downloading {} from {}", dep.name, dep.url);
    let client = download_client().map_err(|e| format!("download {}: {e}", dep.name))?;

    // Stream to a `.part` sibling so an interrupted download never looks
    // complete; only verify + atomic-rename on success.
    let part = dir.join(format!("{}.part", dep.name));
    let mut last_emit: u64 = 0;
    let downloaded = stream_to_file(&client, dep.url, &part, dep.name, DOWNLOAD_MAX_BYTES, |downloaded, total| {
        // Throttle progress to ~every 2 MB so the event channel isn't spammed.
        if downloaded - last_emit >= 2 * 1024 * 1024 {
            last_emit = downloaded;
            let _ = app.emit(
                "runtime-dep-progress",
                serde_json::json!({ "name": dep.name, "downloaded": downloaded, "total": total }),
            );
        }
    })
    .await?;

    // Verify before trusting it: these run as native code / are exec'd.
    let got = sha256_file(&part).map_err(|e| format!("hash {}: {e}", dep.name))?;
    if !got.eq_ignore_ascii_case(dep.sha256) {
        let _ = std::fs::remove_file(&part);
        return Err(format!(
            "{} checksum mismatch (expected {}, got {})",
            dep.name, dep.sha256, got
        ));
    }

    // Replace any existing target with the freshly-verified file.
    let _ = std::fs::remove_file(target);
    std::fs::rename(&part, target).map_err(|e| format!("install {}: {e}", dep.name))?;
    let _ = app.emit(
        "runtime-dep-progress",
        serde_json::json!({ "name": dep.name, "downloaded": downloaded, "total": downloaded, "done": true }),
    );
    crate::devlog!(info, "runtime", "installed {} ({} bytes)", dep.name, downloaded);
    Ok(())
}

// ---------------------------------------------------------------------------
// yt-dlp auto-update.
//
// yt-dlp is the one dep that rots (see its `DEPS` entry), so an installed copy
// keeps itself current from github.com/yt-dlp/yt-dlp releases:
//
//   * Only when yt-dlp is ALREADY installed (it is never downloaded unasked),
//     at most one upstream check a day (6 h after a failed one), in the
//     background; Settings > Optional Components has "Update now".
//   * Trust: the release's SHA2-256SUMS must carry a valid OpenPGP signature
//     (SHA2-256SUMS.sig) by yt-dlp's signing key, whose RSA modulus is baked
//     below (fingerprint AC0C BBE6 848D 6A87 3464 AF4E 57CF 6593 3B5A 7581,
//     the key the pin above was already checked against). The exe must then
//     hash to its SHA2-256SUMS line. Anything else fails closed and the
//     current copy stays. The signature is parsed by hand (one v4 RSA
//     signature packet) and checked with `ring`, already in the graph through
//     rustls, instead of a full OpenPGP crate.
//   * Install: the new exe is staged as `yt-dlp.exe.update`, then renamed over
//     `yt-dlp.exe` (one atomic MoveFileEx) under yt-dlp's DEP_LOCKS entry.
//     Windows refuses to replace an exe that is running, so a swap that meets
//     a trailer resolve keeps the verified staged file and retries on the next
//     10 minute tick, without downloading again.
//   * State lives in `yt-dlp.state.json` beside the exe: which copy is
//     installed (version, verified hash, pinned or upstream), the staged copy,
//     and when the last check succeeded / failed. One small file, bounded.
//   * An upstream copy never counts as current once it is OLDER than this
//     build's pin (a later Aura release that bumps the pin wins).
// ---------------------------------------------------------------------------

const YTDLP: &str = "yt-dlp.exe";
const YTDLP_STAGED: &str = "yt-dlp.exe.update";
const YTDLP_STATE: &str = "yt-dlp.state.json";
const YTDLP_LATEST_URL: &str = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
const YTDLP_RELEASE_BASE: &str = "https://github.com/yt-dlp/yt-dlp/releases/download";
/// The in-memory latest-tag answer is reused for 24 h (1 h after a failure).
const YTDLP_CHECK_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const YTDLP_CHECK_FAIL_TTL: Duration = Duration::from_secs(60 * 60);
/// Persisted gates for the background check.
const YTDLP_UPDATE_OK_INTERVAL_MS: u64 = 24 * 60 * 60 * 1000;
const YTDLP_UPDATE_FAIL_INTERVAL_MS: u64 = 6 * 60 * 60 * 1000;
/// First background pass after launch (out of startup's way), then the tick.
/// A tick with nothing due reads one small file and returns.
const YTDLP_LOOP_FIRST: Duration = Duration::from_secs(2 * 60);
const YTDLP_LOOP_TICK: Duration = Duration::from_secs(10 * 60);
const YTDLP_POST_INSTALL_DELAY: Duration = Duration::from_secs(60);
/// yt-dlp.exe is ~24 MB today.
const YTDLP_MAX_BYTES: u64 = 200 * 1024 * 1024;
const YTDLP_SUMS_MAX: usize = 64 * 1024;
const YTDLP_SIG_MAX: usize = 16 * 1024;
const YTDLP_STATE_MAX: u64 = 16 * 1024;

/// One yt-dlp copy Aura verified (installed or staged).
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
struct YtdlpCopy {
    version: String,
    sha256: String,
    /// From the upstream release (true) or this build's pin (false).
    upstream: bool,
    /// File size + mtime when recorded, so a status read can skip re-hashing.
    #[serde(default)]
    size: u64,
    #[serde(default)]
    mtime_ms: u64,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default)]
struct YtdlpState {
    #[serde(default)]
    installed: Option<YtdlpCopy>,
    #[serde(default)]
    staged: Option<YtdlpCopy>,
    /// Unix ms of the last check that completed (up to date or updated).
    #[serde(default)]
    last_ok_ms: u64,
    /// Unix ms of the last check that failed.
    #[serde(default)]
    last_fail_ms: u64,
    #[serde(default)]
    last_error: Option<String>,
}

/// Serialises read-modify-write of the state file (never held across await).
static YTDLP_STATE_IO: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// One update cycle at a time (background tick, post-install, "Update now").
static YTDLP_UPDATE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Last latest-tag answer. One entry, so bounded by shape.
static YTDLP_LATEST: tokio::sync::Mutex<Option<(std::time::Instant, Result<String, String>)>> =
    tokio::sync::Mutex::const_new(None);

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn file_stamp(path: &Path) -> Option<(u64, u64)> {
    let m = std::fs::metadata(path).ok()?;
    if !m.is_file() {
        return None;
    }
    let mtime = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some((m.len(), mtime))
}

fn read_state(dir: &Path) -> YtdlpState {
    let p = dir.join(YTDLP_STATE);
    match std::fs::metadata(&p) {
        Ok(m) if m.len() <= YTDLP_STATE_MAX => {}
        _ => return YtdlpState::default(),
    }
    std::fs::read(&p)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn write_state(dir: &Path, st: &YtdlpState) {
    let Ok(bytes) = serde_json::to_vec_pretty(st) else { return };
    let tmp = dir.join(format!("{YTDLP_STATE}.tmp"));
    if std::fs::write(&tmp, bytes).is_ok() && std::fs::rename(&tmp, dir.join(YTDLP_STATE)).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

fn update_state(dir: &Path, f: impl FnOnce(&mut YtdlpState)) -> YtdlpState {
    let _g = YTDLP_STATE_IO.lock().unwrap_or_else(|p| p.into_inner());
    let mut st = read_state(dir);
    f(&mut st);
    write_state(dir, &st);
    st
}

/// Record `copy` as the installed yt-dlp, stamped with the file's size/mtime.
fn ytdlp_record_installed(dir: &Path, mut copy: YtdlpCopy) {
    let (size, mtime) = file_stamp(&dir.join(YTDLP)).unwrap_or((0, 0));
    copy.size = size;
    copy.mtime_ms = mtime;
    // Every trailer click lands here: skip the write when nothing changed.
    if read_state(dir).installed.as_ref() == Some(&copy) {
        return;
    }
    update_state(dir, |st| st.installed = Some(copy));
}

/// The version encoded in the pinned yt-dlp asset name, e.g. `2026.08.19`.
fn ytdlp_pinned_version() -> Option<&'static str> {
    let dep = dep_for(YTDLP)?;
    let file = dep.url.rsplit('/').next()?;
    file.strip_prefix("yt-dlp-")?.strip_suffix(".exe")
}

fn ytdlp_pinned_copy() -> YtdlpCopy {
    YtdlpCopy {
        version: ytdlp_pinned_version().unwrap_or("").to_string(),
        sha256: dep_for(YTDLP).map(|d| d.sha256).unwrap_or("").to_string(),
        upstream: false,
        size: 0,
        mtime_ms: 0,
    }
}

/// Parse a date-shaped yt-dlp version (`2026.08.19`, hotfix `2026.08.19.1`,
/// optional leading `v`) into numeric parts, so `2026.9.2` and `2026.09.02`
/// compare equal. `None` for anything not purely dot-separated digits.
fn parse_ytdlp_version(v: &str) -> Option<Vec<u32>> {
    let v = v.trim();
    let v = v.strip_prefix('v').unwrap_or(v);
    if v.is_empty() {
        return None;
    }
    v.split('.').map(|p| p.parse::<u32>().ok()).collect()
}

/// True only when both versions parse and `latest` is strictly newer.
fn ytdlp_is_behind(current: &str, latest: &str) -> bool {
    match (parse_ytdlp_version(current), parse_ytdlp_version(latest)) {
        (Some(p), Some(l)) => l > p,
        _ => false,
    }
}

/// Classify a hash of the on-disk yt-dlp: the pin, or the upstream copy the
/// updater recorded. `None` = a copy Aura did not verify.
fn ytdlp_classify_hash(hash: &str, recorded: Option<&YtdlpCopy>) -> Option<YtdlpCopy> {
    let pinned = ytdlp_pinned_copy();
    if hash.eq_ignore_ascii_case(&pinned.sha256) {
        return Some(pinned);
    }
    recorded
        .filter(|r| r.upstream && r.sha256.eq_ignore_ascii_case(hash))
        .cloned()
}

/// ensure_runtime_dep's yt-dlp acceptance: the file is the verified upstream
/// copy the updater recorded, and not older than this build's pin.
fn ytdlp_upstream_hash_acceptable(dir: &Path, hash: &str) -> bool {
    let st = read_state(dir);
    match ytdlp_classify_hash(hash, st.installed.as_ref()) {
        Some(c) if c.upstream => {
            let pinned = ytdlp_pinned_version().unwrap_or("");
            parse_ytdlp_version(&c.version).is_some() && !ytdlp_is_behind(&c.version, pinned)
        }
        _ => false,
    }
}

/// Which yt-dlp is installed. Trusts the recorded size + mtime when they still
/// match, otherwise hashes the file once (blocking: call off the async pool).
/// `Ok(None)` = not installed; `Err(())` = installed but not a copy Aura
/// verified (hand-replaced, or the state file was cleared).
fn ytdlp_identify_installed(dir: &Path) -> Result<Option<YtdlpCopy>, ()> {
    let target = dir.join(YTDLP);
    let Some((size, mtime)) = file_stamp(&target) else { return Ok(None) };
    let st = read_state(dir);
    if let Some(c) = st.installed.as_ref() {
        if size > 0 && c.size == size && c.mtime_ms == mtime {
            return Ok(Some(c.clone()));
        }
    }
    let hash = sha256_file(&target).map_err(|_| ())?;
    let copy = ytdlp_classify_hash(&hash, st.installed.as_ref()).ok_or(())?;
    ytdlp_record_installed(dir, copy.clone());
    Ok(Some(copy))
}

async fn fetch_ytdlp_latest_tag() -> Result<String, String> {
    #[derive(serde::Deserialize)]
    struct Release {
        tag_name: String,
    }
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(10))
        .user_agent(concat!("Aura/", env!("CARGO_PKG_VERSION"), " runtime-deps"))
        .build()
        .map_err(|e| format!("client: {e}"))?;
    let resp = client
        .get(YTDLP_LATEST_URL)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("release check failed ({})", if e.is_timeout() { "timeout" } else { "network" }))?;
    if !resp.status().is_success() {
        return Err(format!("release check: HTTP {}", resp.status().as_u16()));
    }
    let rel: Release = resp.json().await.map_err(|_| "release check: bad JSON".to_string())?;
    let tag = rel.tag_name.trim().to_string();
    if parse_ytdlp_version(&tag).is_none() {
        return Err("release check: unrecognised tag shape".to_string());
    }
    Ok(tag)
}

/// Latest upstream tag. Reuses the last answer for 24 h (1 h after a failure)
/// unless `force`; the mutex is held across the fetch so concurrent callers
/// share one request.
async fn ytdlp_latest_tag(force: bool) -> Result<String, String> {
    let mut slot = YTDLP_LATEST.lock().await;
    if !force {
        if let Some((at, res)) = slot.as_ref() {
            let ttl = if res.is_ok() { YTDLP_CHECK_TTL } else { YTDLP_CHECK_FAIL_TTL };
            if at.elapsed() < ttl {
                return res.clone();
            }
        }
    }
    let res = fetch_ytdlp_latest_tag().await;
    if let Err(e) = &res {
        crate::devlog!(warn, "runtime", "yt-dlp latest-release check (api.github.com) failed: {e}");
    }
    *slot = Some((std::time::Instant::now(), res.clone()));
    res
}

/// Find `name`'s hash in a `sha256sum`-format list (`<hex>  <file>`, or
/// `<hex> *<file>` in binary mode). Errors when it is missing, malformed, or
/// listed twice with different hashes.
fn sums_lookup(text: &str, name: &str) -> Result<String, String> {
    let mut found: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        let Some((hash, rest)) = line.split_once(char::is_whitespace) else { continue };
        let file = rest.trim_start();
        let file = file.strip_prefix('*').unwrap_or(file);
        if file != name {
            continue;
        }
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("malformed SHA2-256SUMS line for {name}"));
        }
        let h = hash.to_ascii_lowercase();
        match &found {
            Some(prev) if *prev != h => return Err(format!("{name} listed twice in SHA2-256SUMS")),
            _ => found = Some(h),
        }
    }
    found.ok_or_else(|| format!("{name} is not listed in SHA2-256SUMS"))
}

/// Download `tag`'s yt-dlp.exe from the upstream release into the staged
/// name, verified against the signed SHA2-256SUMS. Returns the staged copy.
/// `on_progress` gets `(downloaded, total)` per chunk of the binary.
async fn ytdlp_fetch_upstream(
    tag: &str,
    dir: &Path,
    on_progress: impl FnMut(u64, u64),
) -> Result<YtdlpCopy, String> {
    // The tag is spliced into URLs: only the date shape gets through.
    if parse_ytdlp_version(tag).is_none() {
        return Err("unrecognised yt-dlp tag".to_string());
    }
    let client = download_client()?;
    let base = format!("{YTDLP_RELEASE_BASE}/{tag}");
    let sums = fetch_small(&client, &format!("{base}/SHA2-256SUMS"), "SHA2-256SUMS", YTDLP_SUMS_MAX).await?;
    let sig = fetch_small(&client, &format!("{base}/SHA2-256SUMS.sig"), "SHA2-256SUMS.sig", YTDLP_SIG_MAX).await?;
    openpgp::verify_detached(&sums, &sig)
        .map_err(|e| format!("SHA2-256SUMS signature did not verify ({e})"))?;
    let sums_text = std::str::from_utf8(&sums).map_err(|_| "SHA2-256SUMS is not text".to_string())?;
    let want = sums_lookup(sums_text, YTDLP)?;

    let staged = dir.join(YTDLP_STAGED);
    crate::devlog!(info, "runtime", "downloading yt-dlp {tag} from the upstream release");
    stream_to_file(&client, &format!("{base}/{YTDLP}"), &staged, YTDLP, YTDLP_MAX_BYTES, on_progress).await?;
    let path = staged.clone();
    let got = tauri::async_runtime::spawn_blocking(move || sha256_file(&path))
        .await
        .map_err(|_| "hash task failed".to_string())?
        .map_err(|e| format!("hash yt-dlp: {e}"))?;
    if !got.eq_ignore_ascii_case(&want) {
        let _ = std::fs::remove_file(&staged);
        return Err(format!("yt-dlp {tag} checksum mismatch (expected {want}, got {got})"));
    }
    Ok(YtdlpCopy {
        version: tag.trim_start_matches('v').to_string(),
        sha256: want,
        upstream: true,
        size: 0,
        mtime_ms: 0,
    })
}

/// Rename the staged exe over yt-dlp.exe. The CALLER holds yt-dlp's DEP_LOCKS
/// entry. Fails (leaving both files as they were) when yt-dlp is running.
fn ytdlp_swap_in(dir: &Path, staged: YtdlpCopy) -> std::io::Result<YtdlpCopy> {
    let target = dir.join(YTDLP);
    std::fs::rename(dir.join(YTDLP_STAGED), &target)?;
    let (size, mtime) = file_stamp(&target).unwrap_or((0, 0));
    Ok(YtdlpCopy { size, mtime_ms: mtime, ..staged })
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum UpdateOutcome {
    NotInstalled,
    Busy,
    NotDue,
    UpToDate,
    Updated,
    /// A verified newer copy is staged; yt-dlp was running, retried next tick.
    InUse,
}

/// Try to move a verified staged copy into place. `None` = nothing staged.
async fn ytdlp_try_staged<R: Runtime>(app: &AppHandle<R>, dir: &Path) -> Option<UpdateOutcome> {
    let st = read_state(dir);
    let staged = st.staged.clone()?;
    let staged_path = dir.join(YTDLP_STAGED);
    let p = staged_path.clone();
    let hash_ok = tauri::async_runtime::spawn_blocking(move || sha256_file(&p))
        .await
        .ok()
        .and_then(|r| r.ok())
        .is_some_and(|h| h.eq_ignore_ascii_case(&staged.sha256));
    let still_newer = match st.installed.as_ref() {
        Some(i) => ytdlp_is_behind(&i.version, &staged.version),
        None => true,
    };
    if !hash_ok || !still_newer || !dir.join(YTDLP).is_file() {
        let _ = std::fs::remove_file(&staged_path);
        update_state(dir, |s| s.staged = None);
        return None;
    }
    Some(ytdlp_install_staged(app, dir, staged).await)
}

/// Swap a verified staged copy in under yt-dlp's lock and record the result.
async fn ytdlp_install_staged<R: Runtime>(app: &AppHandle<R>, dir: &Path, staged: YtdlpCopy) -> UpdateOutcome {
    let idx = dep_index(YTDLP).unwrap_or(0);
    let swapped = {
        let _g = DEP_LOCKS[idx].lock().await;
        // Removed meanwhile (Storage > Clear): never reinstall unasked.
        if !dir.join(YTDLP).is_file() {
            let _ = std::fs::remove_file(dir.join(YTDLP_STAGED));
            update_state(dir, |s| s.staged = None);
            return UpdateOutcome::NotInstalled;
        }
        ytdlp_swap_in(dir, staged.clone())
    };
    match swapped {
        Ok(copy) => {
            crate::devlog!(info, "runtime", "yt-dlp updated to {} (signed upstream release)", copy.version);
            let version = copy.version.clone();
            update_state(dir, |s| {
                s.installed = Some(copy);
                s.staged = None;
                s.last_ok_ms = now_ms();
                s.last_error = None;
            });
            let _ = app.emit("runtime-dep-updated", serde_json::json!({ "name": YTDLP, "version": version }));
            UpdateOutcome::Updated
        }
        Err(e) => {
            crate::devlog!(
                info, "runtime",
                "yt-dlp {} is verified and staged; yt-dlp is in use ({e}), retrying shortly",
                staged.version
            );
            update_state(dir, |s| s.staged = Some(staged));
            UpdateOutcome::InUse
        }
    }
}

/// One update pass. `force` (Update now, post-install) skips the daily gate
/// and the cached latest tag and waits for a running pass; the background tick
/// does neither.
async fn ytdlp_update_cycle<R: Runtime>(app: &AppHandle<R>, force: bool) -> Result<UpdateOutcome, String> {
    let _g = if force {
        YTDLP_UPDATE_LOCK.lock().await
    } else {
        match YTDLP_UPDATE_LOCK.try_lock() {
            Ok(g) => g,
            Err(_) => return Ok(UpdateOutcome::Busy),
        }
    };
    let dir = dir().ok_or_else(|| "runtime dir unavailable".to_string())?;
    if !dir.join(YTDLP).is_file() {
        return Ok(UpdateOutcome::NotInstalled);
    }

    // A verified copy waiting for yt-dlp to go idle: no network needed.
    if let Some(outcome) = ytdlp_try_staged(app, &dir).await {
        return Ok(outcome);
    }

    if !force {
        let st = read_state(&dir);
        let now = now_ms();
        let ok_due = now.saturating_sub(st.last_ok_ms) >= YTDLP_UPDATE_OK_INTERVAL_MS;
        let fail_due = now.saturating_sub(st.last_fail_ms) >= YTDLP_UPDATE_FAIL_INTERVAL_MS;
        if !(ok_due && fail_due) {
            return Ok(UpdateOutcome::NotDue);
        }
    }

    let result = ytdlp_check_and_fetch(app, &dir, force).await;
    if let Err(e) = &result {
        crate::devlog!(warn, "runtime", "yt-dlp auto-update failed: {e}");
        let e = e.clone();
        update_state(&dir, |s| {
            s.last_fail_ms = now_ms();
            s.last_error = Some(e);
        });
    }
    result
}

async fn ytdlp_check_and_fetch<R: Runtime>(app: &AppHandle<R>, dir: &Path, force: bool) -> Result<UpdateOutcome, String> {
    let latest = ytdlp_latest_tag(force).await?;
    let d = dir.to_path_buf();
    let installed = tauri::async_runtime::spawn_blocking(move || ytdlp_identify_installed(&d))
        .await
        .map_err(|_| "identify task failed".to_string())?;
    let current = match &installed {
        Ok(Some(c)) => Some(c.version.clone()),
        Ok(None) => return Ok(UpdateOutcome::NotInstalled),
        // A copy Aura can't vouch for: replace it with the verified latest.
        Err(()) => None,
    };
    if let Some(cur) = current.as_deref() {
        if !ytdlp_is_behind(cur, &latest) {
            update_state(dir, |s| {
                s.last_ok_ms = now_ms();
                s.last_error = None;
            });
            return Ok(UpdateOutcome::UpToDate);
        }
    }
    crate::devlog!(
        info, "runtime",
        "yt-dlp {} is behind the latest release {latest}; updating",
        current.as_deref().unwrap_or("(unverified copy)")
    );
    let staged = ytdlp_fetch_upstream(&latest, dir, |_, _| {}).await?;
    Ok(ytdlp_install_staged(app, dir, staged).await)
}

fn spawn_ytdlp_auto_update<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(YTDLP_LOOP_FIRST).await;
        loop {
            // Errors are logged + recorded inside; nothing else to do here.
            let _ = ytdlp_update_cycle(&app, false).await;
            tokio::time::sleep(YTDLP_LOOP_TICK).await;
        }
    });
}

/// `ytdlp_staleness` action: read the status (default) or update now.
#[derive(serde::Deserialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum YtdlpAction {
    #[default]
    Status,
    Update,
}

/// Flows Rust -> React (field names match `YtdlpStatus` in runtimeDeps.ts).
#[derive(serde::Serialize)]
pub struct YtdlpStatus {
    /// Version baked into this build's pin (the first-install copy).
    pinned: String,
    /// Latest upstream release tag, or `None` when the check failed.
    latest: Option<String>,
    /// Installed version, `None` when absent or not a copy Aura verified.
    installed: Option<String>,
    /// "aura" (this build's pin) or "upstream" (auto-updated), with `installed`.
    installed_from: Option<&'static str>,
    /// `installed` is older than `latest`.
    behind: bool,
    /// A verified newer version waiting for yt-dlp to go idle.
    staged: Option<String>,
    /// Unix ms of the last completed check.
    last_checked_ms: Option<u64>,
    /// The last check's error, cleared by the next success.
    last_error: Option<String>,
    /// This call (action "update") installed a new version.
    updated: bool,
}

/// yt-dlp status for Settings, or (`action: "update"`) an immediate update
/// pass first. The status read hashes the exe only when it changed since it
/// was recorded, and reuses the latest-tag answer for 24 h.
#[tauri::command]
pub async fn ytdlp_staleness<R: Runtime>(
    app: AppHandle<R>,
    action: Option<YtdlpAction>,
) -> Result<YtdlpStatus, String> {
    let pinned = ytdlp_pinned_version()
        .ok_or_else(|| "yt-dlp pin has no version in its asset name".to_string())?;
    let mut updated = false;
    if action.unwrap_or_default() == YtdlpAction::Update {
        match ytdlp_update_cycle(&app, true).await? {
            UpdateOutcome::NotInstalled => return Err("yt-dlp isn't installed yet".to_string()),
            UpdateOutcome::Updated => updated = true,
            _ => {}
        }
    }

    let dir = dir();
    let installed = match dir.clone() {
        Some(d) => tauri::async_runtime::spawn_blocking(move || ytdlp_identify_installed(&d))
            .await
            .ok()
            .and_then(|r| r.ok())
            .flatten(),
        None => None,
    };
    let latest = ytdlp_latest_tag(false).await.ok();
    let st = dir.as_deref().map(read_state).unwrap_or_default();
    let behind = match (&installed, &latest) {
        (Some(i), Some(l)) => ytdlp_is_behind(&i.version, l),
        _ => false,
    };
    Ok(YtdlpStatus {
        pinned: pinned.to_string(),
        latest,
        installed_from: installed.as_ref().map(|c| if c.upstream { "upstream" } else { "aura" }),
        installed: installed.map(|c| c.version),
        behind,
        staged: st.staged.map(|c| c.version),
        last_checked_ms: (st.last_ok_ms > 0).then_some(st.last_ok_ms),
        last_error: st.last_error,
        updated,
    })
}

/// Minimal OpenPGP detached-signature check for yt-dlp's SHA2-256SUMS: one v4
/// RSA signature packet over a binary document, verified against the baked
/// signing key. Anything else (other key, algorithm, packet shape) fails.
mod openpgp {
    use ring::signature;

    /// RSA-4096 modulus of yt-dlp's signing key (public.key in the yt-dlp
    /// repo), fingerprint AC0C BBE6 848D 6A87 3464 AF4E 57CF 6593 3B5A 7581,
    /// created 2023-02-26. A key rotation upstream makes every check fail
    /// closed (the installed copy stays) until this is bumped.
    const YTDLP_KEY_N_HEX: &str = concat!(
        "f4ac5f738c63c0b74b6196de42d5e6f371c0155fb35bd6ff9ea908e4f9611975",
        "31135428375803399e002b947766fdf66acd480efa9018ac1eb418a7a0edf7d4",
        "0dff92d1714a11975e44b61e01aaaa2a14a26d56a50e3bce04ecedbb75bad3b1",
        "cb113400a80ef04cfb88b765aa9a92fad0d21ccabdbb2f1aa681d37798dbd9da",
        "22cef9b3f49ca47f0be3e013d1f8cadcb00dad76cccc7a3e66429d538e3aee97",
        "644166754c71750f5f143a9df4b701298d8b0ce712628d6c698d185a26561edc",
        "d5a19bb590ece39d2e458eaff204724b2260c7ee93711e6eecfcf9dababa6640",
        "5b4316bba4b7eda58439e9294986aff23fdc81ea1ff5fef673e84b8ba2a90e47",
        "a5b941f012bee167e96a2120ef92e7bee38f7d920f298c976bfd00ed0a233308",
        "0eac3f3ca334fe54290a92427e8a35d9ee01cd8e670169474a2bb7c320439823",
        "adcbc9ce905a41904e28057df4945d61c308ef5a5cd84fdde8ea15680632d094",
        "b2b6e4709916b9663bab9011cbfd391db48cdcae0353d7aab67c66895d5643c9",
        "d7b88f49809411be1e4f4e49f2e4bb71ab3726aaf58ef538c705baecd7804f10",
        "ef5f717c4a2ff08505bcd70d2bef02002b76aaa53289dc43fca271395f2faab3",
        "27c10a162a96d7840c4dd027e92bae653a1d5c24e2227c284fb5a38ee14f28a7",
        "6f7c7d463f86e7a9dcd39f32f10920c812d7f27cfb085fef4623b26493fcd98d",
    );
    const YTDLP_KEY_E: [u8; 3] = [0x01, 0x00, 0x01];

    const TAG_SIGNATURE: u8 = 2;

    fn be(bytes: &[u8]) -> usize {
        bytes.iter().fold(0usize, |acc, b| (acc << 8) | *b as usize)
    }

    /// Split one packet off `buf`: `(tag, body, rest)`. Old and new header
    /// formats; partial / indeterminate lengths are refused.
    fn next_packet(buf: &[u8]) -> Result<(u8, &[u8], &[u8]), String> {
        let short = || "truncated packet".to_string();
        let c = *buf.first().ok_or_else(short)?;
        if c & 0x80 == 0 {
            return Err("not an OpenPGP packet (armored or corrupt)".to_string());
        }
        let (tag, len, hdr): (u8, usize, usize) = if c & 0x40 != 0 {
            let tag = c & 0x3f;
            let o = *buf.get(1).ok_or_else(short)? as usize;
            match o {
                0..=191 => (tag, o, 2),
                192..=223 => (tag, ((o - 192) << 8) + *buf.get(2).ok_or_else(short)? as usize + 192, 3),
                255 => (tag, be(buf.get(2..6).ok_or_else(short)?), 6),
                _ => return Err("partial-length packets are not supported".to_string()),
            }
        } else {
            let tag = (c >> 2) & 0x0f;
            match c & 3 {
                0 => (tag, be(buf.get(1..2).ok_or_else(short)?), 2),
                1 => (tag, be(buf.get(1..3).ok_or_else(short)?), 3),
                2 => (tag, be(buf.get(1..5).ok_or_else(short)?), 5),
                _ => return Err("indeterminate-length packets are not supported".to_string()),
            }
        };
        let end = hdr.checked_add(len).ok_or_else(short)?;
        let body = buf.get(hdr..end).ok_or_else(short)?;
        Ok((tag, body, &buf[end..]))
    }

    fn verify_v4(data: &[u8], body: &[u8], n: &[u8]) -> Result<(), String> {
        let short = || "truncated signature packet".to_string();
        let get = |a: usize, b: usize| body.get(a..b).ok_or_else(short);
        let head = get(0, 6)?;
        if head[0] != 4 {
            return Err(format!("signature version {} is not supported", head[0]));
        }
        if head[1] != 0x00 {
            return Err(format!("signature type {:#04x} is not a binary-document signature", head[1]));
        }
        if head[2] != 1 {
            return Err(format!("public-key algorithm {} is not RSA", head[2]));
        }
        let alg: &signature::RsaParameters = match head[3] {
            8 => &signature::RSA_PKCS1_2048_8192_SHA256,
            10 => &signature::RSA_PKCS1_2048_8192_SHA512,
            h => return Err(format!("hash algorithm {h} is not supported")),
        };
        let hashed_end = 6 + be(&head[4..6]);
        get(6, hashed_end)?;
        let unhashed_len = be(get(hashed_end, hashed_end + 2)?);
        // Skip the unhashed subpackets and the 2-byte digest prefix.
        let mut p = hashed_end + 2 + unhashed_len + 2;
        let bits = be(get(p, p + 2)?);
        p += 2;
        let mpi = get(p, p + bits.div_ceil(8))?;
        if p + mpi.len() != body.len() {
            return Err("unexpected bytes after the signature".to_string());
        }
        if mpi.len() > n.len() {
            return Err("signature longer than the key".to_string());
        }
        let mut sig = vec![0u8; n.len()];
        sig[n.len() - mpi.len()..].copy_from_slice(mpi);

        // RFC 4880 5.2.4: the document, then the hashed part of the packet,
        // then the v4 trailer (0x04 0xFF + that part's length).
        let mut msg = Vec::with_capacity(data.len() + hashed_end + 6);
        msg.extend_from_slice(data);
        msg.extend_from_slice(&body[..hashed_end]);
        msg.extend_from_slice(&[0x04, 0xFF]);
        msg.extend_from_slice(&(hashed_end as u32).to_be_bytes());
        signature::RsaPublicKeyComponents { n, e: &YTDLP_KEY_E[..] }
            .verify(alg, &msg, &sig)
            .map_err(|_| "RSA signature check failed".to_string())
    }

    /// Ok when any signature packet in `sig` is a valid signature of `data` by
    /// yt-dlp's signing key.
    pub(super) fn verify_detached(data: &[u8], sig: &[u8]) -> Result<(), String> {
        let n = hex::decode(YTDLP_KEY_N_HEX).map_err(|_| "bad baked key".to_string())?;
        let mut rest = sig;
        let mut last_err = "no signature packet".to_string();
        while !rest.is_empty() {
            let (tag, body, tail) = next_packet(rest)?;
            rest = tail;
            if tag != TAG_SIGNATURE {
                continue;
            }
            match verify_v4(data, body, &n) {
                Ok(()) => return Ok(()),
                Err(e) => last_err = e,
            }
        }
        Err(last_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn binaries_are_never_asked_for_compressed() {
        let client = download_client_builder().https_only(false).build().unwrap();
        crate::wire_bytes_test::assert_raw_bytes(&client).await;
    }

    const SUMS_2026_12_06: &[u8] = include_bytes!("runtime_deps_testdata/yt-dlp-2026.12.06.SHA2-256SUMS");
    const SIG_2026_12_06: &[u8] = include_bytes!("runtime_deps_testdata/yt-dlp-2026.12.06.SHA2-256SUMS.sig");

    #[test]
    fn ytdlp_pinned_version_comes_from_asset_name() {
        let v = ytdlp_pinned_version().expect("pinned version");
        assert!(parse_ytdlp_version(v).is_some(), "unparseable pin {v}");
        assert_eq!(ytdlp_pinned_copy().version, v);
    }

    #[test]
    fn ytdlp_version_compare_is_numeric() {
        assert!(ytdlp_is_behind("2026.08.19", "2026.09.20"));
        assert!(ytdlp_is_behind("2026.08.19", "2026.8.20"));
        assert!(ytdlp_is_behind("2026.09.02", "2026.9.10"));
        assert!(!ytdlp_is_behind("2026.9.2", "2026.09.02"));
        assert!(!ytdlp_is_behind("2026.08.19", "2026.08.19"));
        assert!(!ytdlp_is_behind("2026.09.20", "2026.08.19"));
        // Hotfix suffix is newer than the base date, older than the next date.
        assert!(ytdlp_is_behind("2026.08.19", "2026.08.19.1"));
        assert!(!ytdlp_is_behind("2026.08.19.1", "2026.08.19"));
        assert!(ytdlp_is_behind("2026.08.19.1", "2026.08.20"));
        assert!(ytdlp_is_behind("2026.08.19", "v2026.09.01"));
        // Unparseable never claims "behind".
        assert!(!ytdlp_is_behind("2026.08.19", "nightly"));
        assert!(!ytdlp_is_behind("2026.08.19", ""));
        assert!(!ytdlp_is_behind("2026.08.19", "2026..01"));
        assert!(!ytdlp_is_behind("", "2026.08.19"));
    }

    #[test]
    fn sums_lookup_finds_the_exact_windows_exe() {
        let text = std::str::from_utf8(SUMS_2026_12_06).unwrap();
        assert_eq!(
            sums_lookup(text, "yt-dlp.exe").unwrap(),
            "ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5"
        );
        // Neighbours with a shared prefix are not confused for it.
        assert_eq!(
            sums_lookup(text, "yt-dlp").unwrap(),
            "72dc239eb5d7706361f166198753981d5353ef2d44672d0a5034a57ce595b26d"
        );
    }

    #[test]
    fn sums_lookup_shapes() {
        let h = "AB".repeat(32);
        // Binary-mode marker, CRLF, upper-case hex.
        assert_eq!(sums_lookup(&format!("{h} *yt-dlp.exe\r\n"), "yt-dlp.exe").unwrap(), h.to_lowercase());
        assert!(sums_lookup(&format!("{h}  yt-dlp_x86.exe\n"), "yt-dlp.exe").is_err());
        assert!(sums_lookup("", "yt-dlp.exe").is_err());
        assert!(sums_lookup("abc  yt-dlp.exe\n", "yt-dlp.exe").is_err());
        assert!(sums_lookup(&format!("{}  yt-dlp.exe\n", "zz".repeat(32)), "yt-dlp.exe").is_err());
        let other = "cd".repeat(32);
        assert!(sums_lookup(&format!("{h}  yt-dlp.exe\n{other}  yt-dlp.exe\n"), "yt-dlp.exe").is_err());
        // The same line twice is harmless.
        assert!(sums_lookup(&format!("{h}  yt-dlp.exe\n{h}  yt-dlp.exe\n"), "yt-dlp.exe").is_ok());
    }

    #[test]
    fn signature_verifies_for_the_real_release() {
        openpgp::verify_detached(SUMS_2026_12_06, SIG_2026_12_06).expect("2026.12.06 signature");
    }

    #[test]
    fn signature_rejects_tampering() {
        let mut data = SUMS_2026_12_06.to_vec();
        data[0] ^= 0x01;
        assert!(openpgp::verify_detached(&data, SIG_2026_12_06).is_err());

        let mut sig = SIG_2026_12_06.to_vec();
        let last = sig.len() - 1;
        sig[last] ^= 0x01;
        assert!(openpgp::verify_detached(SUMS_2026_12_06, &sig).is_err());

        // Truncated, empty and armored inputs fail cleanly.
        assert!(openpgp::verify_detached(SUMS_2026_12_06, &SIG_2026_12_06[..100]).is_err());
        assert!(openpgp::verify_detached(SUMS_2026_12_06, b"").is_err());
        assert!(openpgp::verify_detached(SUMS_2026_12_06, b"-----BEGIN PGP SIGNATURE-----").is_err());
    }

    /// Live: the latest upstream release's SHA2-256SUMS verifies and lists
    /// yt-dlp.exe. `cargo test --lib runtime_deps -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn live_latest_release_sums_verify() {
        let tag = fetch_ytdlp_latest_tag().await.expect("latest tag");
        let client = download_client().unwrap();
        let base = format!("{YTDLP_RELEASE_BASE}/{tag}");
        let sums = fetch_small(&client, &format!("{base}/SHA2-256SUMS"), "sums", YTDLP_SUMS_MAX).await.unwrap();
        let sig = fetch_small(&client, &format!("{base}/SHA2-256SUMS.sig"), "sig", YTDLP_SIG_MAX).await.unwrap();
        openpgp::verify_detached(&sums, &sig).expect("signature");
        sums_lookup(std::str::from_utf8(&sums).unwrap(), YTDLP).expect("yt-dlp.exe line");
    }

    #[test]
    fn classify_accepts_pin_and_recorded_upstream_only() {
        let pinned = ytdlp_pinned_copy();
        assert_eq!(ytdlp_classify_hash(&pinned.sha256.to_uppercase(), None), Some(pinned.clone()));
        let up = YtdlpCopy {
            version: "2099.01.01".into(),
            sha256: "ab".repeat(32),
            upstream: true,
            size: 1,
            mtime_ms: 1,
        };
        assert_eq!(ytdlp_classify_hash(&up.sha256, Some(&up)), Some(up.clone()));
        assert_eq!(ytdlp_classify_hash(&"cd".repeat(32), Some(&up)), None);
        // A recorded PINNED copy never vouches for an unknown hash.
        let fake_pin = YtdlpCopy { upstream: false, ..up.clone() };
        assert_eq!(ytdlp_classify_hash(&up.sha256, Some(&fake_pin)), None);
    }

    #[test]
    fn state_round_trips_and_tolerates_junk() {
        let dir = std::env::temp_dir().join(format!("aura-ytdlp-state-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        assert!(read_state(&dir).installed.is_none());
        std::fs::write(dir.join(YTDLP_STATE), b"not json").unwrap();
        assert!(read_state(&dir).installed.is_none());
        let st = update_state(&dir, |s| {
            s.installed = Some(ytdlp_pinned_copy());
            s.last_ok_ms = 42;
        });
        let back = read_state(&dir);
        assert_eq!(back.installed, st.installed);
        assert_eq!(back.last_ok_ms, 42);

        // An upstream copy older than the pin is not acceptable to ensure.
        let old = YtdlpCopy {
            version: "2020.01.01".into(),
            sha256: "ef".repeat(32),
            upstream: true,
            size: 0,
            mtime_ms: 0,
        };
        update_state(&dir, |s| s.installed = Some(old.clone()));
        assert!(!ytdlp_upstream_hash_acceptable(&dir, &old.sha256));
        let new = YtdlpCopy { version: "2099.01.01".into(), ..old };
        update_state(&dir, |s| s.installed = Some(new.clone()));
        assert!(ytdlp_upstream_hash_acceptable(&dir, &new.sha256));
        assert!(!ytdlp_upstream_hash_acceptable(&dir, &"01".repeat(32)));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
