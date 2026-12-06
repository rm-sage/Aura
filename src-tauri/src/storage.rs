// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// storage.rs — disk-side cache + log inspection / clearing.
//
// Surfaces a small `get_storage_report` command that walks the
// known-set of files Aura writes to disk during normal use and reports
// their sizes back. Used by the Settings → Storage panel so the user
// can see what Aura's footprint actually is — and `clear_storage_item`
// lets them delete individual entries when they want to reclaim disk
// or bust a stale cache.
//
// Rows (Settings > Storage keeps only what is big or worth clearing, since
// the 2026-12 cleanup; small user-data stores have their own surfaces):
//   • image-cache: the /img poster proxy's disk cache (app_data_dir/img-cache,
//     capped at 256 MB) plus WebView2's HTTP disk cache. Clear deletes the
//     first and asks WebView2 to clear the second (ClearBrowsingData, disk
//     cache only: never cookies or localStorage); the frontend also bumps the
//     image epoch.
//   • mpv-log: aura-mpv.log and its .old rotation (50 MB each), one row. They
//     hold every loaded URL with its tokens, so clearing is worth having.
//   • skipdetect-cache: see skipdetect/cache.rs.
//   • runtime-tools: the on-demand ffmpeg / ffprobe / yt-dlp (runtime_deps.rs),
//     about 200 MB; each is fetched again on its next use.
// Watch history is not here: it is user data, cleared from the History page.
// localStorage is enumerated on the React side directly.
// ---------------------------------------------------------------------------

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime};

#[derive(Clone, Serialize)]
pub struct StorageEntry {
    /// Stable id consumed by `clear_storage_item` to identify which
    /// file to delete. Mirrors the variant names rather than raw paths
    /// so callers don't have to know the filesystem layout.
    pub id: String,
    /// Human-readable label shown in the Settings UI.
    pub label: String,
    /// Optional subtext — e.g. "verbose MPV log" — for tooltips.
    pub description: String,
    /// Actual disk path, surfaced so the UI can show it as a hint.
    pub path: String,
    /// File size in bytes. 0 when the file doesn't exist (the entry
    /// is still listed so the user can see what Aura WOULD write).
    pub bytes: u64,
    /// True when this file currently exists on disk.
    pub exists: bool,
}

#[derive(Clone, Serialize)]
pub struct StorageReport {
    pub entries: Vec<StorageEntry>,
    /// Sum of bytes across every present file.
    pub total_bytes: u64,
}

fn home_dir() -> Option<String> {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
}

const IMAGE_ID: &str = "image-cache";
const MPV_LOG_ID: &str = "mpv-log";
const MPV_LOG_FILES: [&str; 2] = ["aura-mpv.log", "aura-mpv.log.old"];
const SKIPDETECT_ID: &str = "skipdetect-cache";
const RUNTIME_ID: &str = "runtime-tools";

/// Bytes of every file under `dir`, recursively (a missing dir is 0).
fn dir_bytes(dir: &std::path::Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_bytes(&e.path()),
            Ok(_) => e.metadata().map(|m| m.len()).unwrap_or(0),
            Err(_) => 0,
        })
        .sum()
}

/// WebView2's HTTP disk cache for the main profile (wry's user data folder is
/// `<app_local_data>/EBWebView`, profile "Default").
fn webview_cache_dir<R: Runtime>(app: &AppHandle<R>) -> Option<std::path::PathBuf> {
    Some(app.path().app_local_data_dir().ok()?.join("EBWebView").join("Default").join("Cache"))
}

fn entry(id: &str, label: &str, description: &str, path: String, bytes: u64) -> StorageEntry {
    StorageEntry {
        id: id.to_string(),
        label: label.to_string(),
        description: description.to_string(),
        path,
        bytes,
        exists: bytes > 0,
    }
}

#[tauri::command]
pub async fn get_storage_report(app: tauri::AppHandle) -> Result<StorageReport, String> {
    let home = home_dir().ok_or("no HOME / USERPROFILE")?;
    let app2 = app.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        let app = app2;
        let mut out = Vec::new();
        let (img_dir, img_bytes) = crate::img_proxy::storage_usage();
        let web_bytes = webview_cache_dir(&app).map(|d| dir_bytes(&d)).unwrap_or(0);
        out.push(entry(
            IMAGE_ID,
            "Cached posters & images",
            "Resized posters and artwork, plus the webview's own download cache. If artwork looks stale or the wrong size, clearing re-downloads every image from source. Uses bandwidth.",
            img_dir,
            img_bytes + web_bytes,
        ));
        let log_bytes: u64 = MPV_LOG_FILES
            .iter()
            .map(|f| std::fs::metadata(format!("{home}\\{f}")).map(|m| m.len()).unwrap_or(0))
            .sum();
        out.push(entry(
            MPV_LOG_ID,
            "MPV log",
            "The player's detailed log, current and previous (50 MB each at most). It records every stream address, with any token in it: clear it before sharing this PC's files.",
            format!("{home}\\aura-mpv.log"),
            log_bytes,
        ));
        let (sd_dir, sd_bytes) = crate::skipdetect::storage_usage(&app);
        out.push(entry(
            SKIPDETECT_ID,
            "Skip detection cache",
            "Theme song lists, their fingerprints (never the audio) and the opening / ending found in each file. Clearing makes the next play of each episode scan again.",
            sd_dir,
            sd_bytes,
        ));
        let rt_dir = crate::runtime_deps::dir();
        out.push(entry(
            RUNTIME_ID,
            "Downloaded tools",
            "ffmpeg, ffprobe and yt-dlp, fetched for skip detection, subtitle sync, casting and trailers. Clearing frees the space; each is downloaded again the next time it is needed.",
            rt_dir.as_ref().map(|d| d.display().to_string()).unwrap_or_default(),
            rt_dir.as_deref().map(dir_bytes).unwrap_or(0),
        ));
        out
    })
    .await
    .map_err(|e| e.to_string())?;
    let total_bytes = out.iter().map(|e| e.bytes).sum();
    Ok(StorageReport { entries: out, total_bytes })
}

/// Ask WebView2 to drop the main profile's disk cache (cookies, localStorage
/// and the rest stay). Fire and forget: the next report shows the result.
fn clear_webview_disk_cache<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "windows")]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Profile2, ICoreWebView2_13, COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE,
        };
        use windows::core::Interface;
        let Some(webview) = app.get_webview("main") else { return };
        let _ = webview.with_webview(|pw| {
            // SAFETY: COM calls on the controller wry owns, on the thread wry
            // runs webview messages on.
            let r = unsafe {
                (|| -> windows::core::Result<()> {
                    let core = pw.controller().CoreWebView2()?;
                    let profile = core.cast::<ICoreWebView2_13>()?.Profile()?.cast::<ICoreWebView2Profile2>()?;
                    let done = webview2_com::ClearBrowsingDataCompletedHandler::create(Box::new(|_| Ok(())));
                    profile.ClearBrowsingData(COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE, &done)
                })()
            };
            if let Err(e) = r {
                crate::devlog!(warn, "storage", "webview cache clear failed: {e}");
            }
        });
    }
    #[cfg(not(target_os = "windows"))]
    let _ = app;
}

#[tauri::command]
pub async fn clear_storage_item(app: tauri::AppHandle, id: String) -> Result<(), String> {
    match id.as_str() {
        SKIPDETECT_ID => tauri::async_runtime::spawn_blocking(move || crate::skipdetect::storage_clear(&app))
            .await
            .map_err(|e| e.to_string())?,
        IMAGE_ID => {
            clear_webview_disk_cache(&app);
            tauri::async_runtime::spawn_blocking(crate::img_proxy::storage_clear)
                .await
                .map_err(|e| e.to_string())?
        }
        MPV_LOG_ID => {
            let home = home_dir().ok_or("no HOME / USERPROFILE")?;
            for f in MPV_LOG_FILES {
                // NotFound is success (the file is gone either way). mpv holds
                // the current log open for the app's life (`log-file` is set
                // at engine init), so a delete fails there: empty it instead.
                let path = format!("{home}\\{f}");
                match std::fs::remove_file(&path) {
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => {
                        std::fs::OpenOptions::new()
                            .write(true)
                            .open(&path)
                            .and_then(|file| file.set_len(0))
                            .map_err(|e| format!("Could not clear the log: {e}"))?;
                    }
                }
            }
            Ok(())
        }
        RUNTIME_ID => {
            let Some(dir) = crate::runtime_deps::dir() else { return Ok(()) };
            let mut busy = false;
            if let Ok(rd) = std::fs::read_dir(&dir) {
                for e in rd.flatten() {
                    if e.file_type().map(|t| t.is_file()).unwrap_or(false) && std::fs::remove_file(e.path()).is_err() {
                        busy = true;
                    }
                }
            }
            if busy {
                Err("A tool is running right now (skip detection, subtitle sync, a cast or a trailer). Try again once it finishes.".into())
            } else {
                Ok(())
            }
        }
        _ => Err(format!("unknown storage id: {id}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dir_bytes_counts_nested_files_and_a_missing_dir_is_zero() {
        let dir = std::env::temp_dir().join(format!("aura-storage-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a"), [0u8; 10]).unwrap();
        std::fs::write(dir.join("sub").join("b"), [0u8; 5]).unwrap();
        assert_eq!(dir_bytes(&dir), 15);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(dir_bytes(&dir), 0);
    }
}
