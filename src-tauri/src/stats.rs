// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! Local-only "fun stats": total seconds watched (split by media type),
//! total seconds spent on the home screen, etc. Persisted to a small
//! JSON file in app_data_dir, surfaced in the History page's Stats panel
//! (`src/StatsPanel.tsx`, "Lifetime"; it used to be Settings > About).
//!
//! Never sent to a remote service. Best-effort: a corrupt or missing
//! file is treated as a fresh slate so a partial loss never blocks the
//! main flow.

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct AuraStats {
    /// Total seconds spent watching movies.
    #[serde(default)]
    pub watched_movie_secs: f64,
    /// Total seconds spent watching series episodes (live-action).
    #[serde(default)]
    pub watched_series_secs: f64,
    /// Total seconds spent watching anime (any subtype).
    #[serde(default)]
    pub watched_anime_secs: f64,
    /// Distinct stream-loads (one bump per `load_video` call from a fresh
    /// activeTarget). Approximates "things played".
    #[serde(default)]
    pub streams_played: u64,
    /// Total seconds the user has spent on the Home view. Cosmic but
    /// makes for funny stats.
    #[serde(default)]
    pub home_view_secs: f64,
}

static CACHE: OnceLock<Mutex<AuraStats>> = OnceLock::new();
static FILE_LOCK: Mutex<()> = Mutex::new(());

fn cache() -> &'static Mutex<AuraStats> {
    CACHE.get_or_init(|| Mutex::new(AuraStats::default()))
}

fn path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    if std::fs::create_dir_all(&dir).is_err() { return None; }
    Some(dir.join("aura_stats.json"))
}

fn ensure_loaded<R: Runtime>(app: &AppHandle<R>) {
    let _g = FILE_LOCK.lock().ok();
    let mut guard = match cache().lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    // Re-loading is cheap; we just check the "default" fingerprint. If
    // every counter is zero we may legitimately need to re-pull from
    // disk (a freshly-launched session before any bump).
    if *guard != AuraStats::default() { return; }
    if let Some(p) = path(app) {
        if let Ok(text) = std::fs::read_to_string(&p) {
            if let Ok(s) = serde_json::from_str::<AuraStats>(&text) {
                *guard = s;
            }
        }
    }
}

fn save_to_disk<R: Runtime>(app: &AppHandle<R>, s: &AuraStats) {
    let _g = FILE_LOCK.lock().ok();
    let Some(p) = path(app) else { return };
    if let Ok(text) = serde_json::to_string_pretty(s) {
        let _ = std::fs::write(p, text);
    }
}

impl PartialEq for AuraStats {
    fn eq(&self, other: &Self) -> bool {
        self.watched_movie_secs == other.watched_movie_secs
            && self.watched_series_secs == other.watched_series_secs
            && self.watched_anime_secs == other.watched_anime_secs
            && self.streams_played == other.streams_played
            && self.home_view_secs == other.home_view_secs
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_stats<R: Runtime>(app: AppHandle<R>) -> AuraStats {
    ensure_loaded(&app);
    cache().lock().map(|g| g.clone()).unwrap_or_default()
}

/// Bump a stat by an arbitrary delta (in the unit native to that stat:
/// seconds for time fields, count for counters). Persists to disk best-
/// effort. Negative deltas are accepted (rarely useful).
#[tauri::command]
pub async fn bump_stat<R: Runtime>(
    app: AppHandle<R>,
    kind: String,
    delta: f64,
) -> Result<(), String> {
    ensure_loaded(&app);
    let snapshot = {
        let mut g = cache().lock().map_err(|e| e.to_string())?;
        match kind.as_str() {
            "watched_movie_secs"  => g.watched_movie_secs  += delta,
            "watched_series_secs" => g.watched_series_secs += delta,
            "watched_anime_secs"  => g.watched_anime_secs  += delta,
            "streams_played"      => g.streams_played      = g.streams_played.saturating_add(delta as u64),
            "home_view_secs"      => g.home_view_secs      += delta,
            _ => return Err(format!("unknown stat kind: {kind}")),
        }
        g.clone()
    };
    save_to_disk(&app, &snapshot);
    Ok(())
}

// ---------------------------------------------------------------------------
// Share image (the History Stats panel's "Save image")
// ---------------------------------------------------------------------------

/// Largest PNG the panel may hand over. Its canvas is about 1200 x 1350 CSS px
/// at up to 2x, which encodes well under this; anything bigger is refused.
const MAX_SHARE_PNG_BYTES: usize = 16 * 1024 * 1024;
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Where a share image lands: the user's screenshot folder (Settings), else
/// Pictures/Aura, else app_data_dir/screenshots, the same order as a player
/// screenshot (`save_screenshot` in lib.rs), so both end up side by side.
fn share_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let configured = crate::settings::snapshot().screenshot_dir.trim().to_string();
    if !configured.is_empty() && std::fs::create_dir_all(&configured).is_ok() {
        return Ok(PathBuf::from(configured));
    }
    if let Some(p) = app
        .path()
        .picture_dir()
        .ok()
        .map(|p| p.join("Aura"))
        .filter(|p| std::fs::create_dir_all(p).is_ok())
    {
        return Ok(p);
    }
    let fallback = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("screenshots");
    std::fs::create_dir_all(&fallback).map_err(|e| e.to_string())?;
    Ok(fallback)
}

/// The share image's bytes must be a PNG of a sane size. Pure, so it is tested.
fn validate_share_png(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_SHARE_PNG_BYTES {
        return Err("Image too large".into());
    }
    if bytes.len() < PNG_MAGIC.len() || bytes[..PNG_MAGIC.len()] != PNG_MAGIC {
        return Err("Not a PNG image".into());
    }
    Ok(())
}

/// Write the Stats panel's share PNG and return the saved path. The file name
/// is generated here (`aura-stats-<ms>.png`); the frontend never names a path.
/// The PNG arrives as the RAW invoke body (`invoke("save_stats_image", bytes)`
/// with a Uint8Array), not a JSON number array four times its size.
#[tauri::command]
pub async fn save_stats_image<R: Runtime>(
    app: AppHandle<R>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        _ => return Err("Expected the image bytes".into()),
    };
    validate_share_png(&bytes)?;
    let dir = share_dir(&app)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("aura-stats-{stamp}.png"));
    tokio::task::spawn_blocking({
        let path = path.clone();
        move || std::fs::write(&path, &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    crate::devlog!(info, "stats", "share image saved ({} bytes)", path.metadata().map(|m| m.len()).unwrap_or(0));
    Ok(path.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_png_validation() {
        let mut ok = PNG_MAGIC.to_vec();
        ok.extend_from_slice(&[0, 0, 0, 13]);
        assert!(validate_share_png(&ok).is_ok());
        assert!(validate_share_png(b"GIF89a").is_err());
        assert!(validate_share_png(&[]).is_err());
        assert!(validate_share_png(&PNG_MAGIC[..4]).is_err());
        let mut big = PNG_MAGIC.to_vec();
        big.resize(MAX_SHARE_PNG_BYTES + 1, 0);
        assert!(validate_share_png(&big).is_err());
    }
}
