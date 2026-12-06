// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Runtime deps - on-demand optional binaries.
//
// ffmpeg.exe (silence detection / Hybrid OP-ED inference) and ffprobe.exe
// (casting transmux) are NOT bundled in the installer (that kept ~314 MB out
// of every update). They're fetched on demand from the `runtime-deps` GitHub
// prerelease into a stable per-user dir that survives updates, verified by the
// Rust side against a baked SHA-256. This is the thin frontend wrapper over the
// `ensure_runtime_dep` / `runtime_dep_present` commands + `runtime-dep-progress`
// event. yt-dlp, once installed, updates itself from its signed upstream
// releases (`ytdlp_staleness` reads that status). See
// src-tauri/src/runtime_deps.rs.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type RuntimeDepName = "ffmpeg.exe" | "ffprobe.exe" | "libmpv-2.dll" | "yt-dlp.exe";

export interface RuntimeDepProgress {
  name: string;
  downloaded: number;
  total: number;
  /** Present + true on the final event once the file is verified + installed. */
  done?: boolean;
}

/** Whether the binary is already downloaded into the runtime dir (cheap
 *  existence check - no hashing). */
export function runtimeDepPresent(name: RuntimeDepName): Promise<boolean> {
  return invoke<boolean>("runtime_dep_present", { name });
}

/**
 * Ensure a runtime binary is downloaded + verified, resolving to its path.
 * Fast no-op when a correct copy already exists. `onProgress` (optional)
 * receives streaming updates for THIS binary only; the subscription is always
 * torn down when the call settles.
 */
export async function ensureRuntimeDep(
  name: RuntimeDepName,
  onProgress?: (p: RuntimeDepProgress) => void,
): Promise<string> {
  let unlisten: (() => void) | undefined;
  if (onProgress) {
    unlisten = await listen<RuntimeDepProgress>("runtime-dep-progress", (e) => {
      if (e.payload?.name === name) onProgress(e.payload);
    });
  }
  try {
    return await invoke<string>("ensure_runtime_dep", { name });
  } finally {
    unlisten?.();
  }
}

/** One successful ensure per binary per session. */
const ensuredThisSession = new Map<RuntimeDepName, Promise<string>>();

/**
 * `ensureRuntimeDep`, at most once per binary per app session once it has
 * succeeded. For a caller on a HOT path: ensuring re-hashes the file every
 * time (a ~97 MB SHA-256 for ffmpeg), which is fine on a click but not on
 * every episode load, while a presence check alone is too weak, since a copy
 * left over from an older pin passes it and a bumped pin then never reaches
 * anyone who already has the binary. A failure is not remembered, so the
 * next call tries again. `onProgress` only fires on the call that actually
 * does the work. Bounded: the map holds one entry per RuntimeDepName.
 */
export function ensureRuntimeDepOnce(
  name: RuntimeDepName,
  onProgress?: (p: RuntimeDepProgress) => void,
): Promise<string> {
  const known = ensuredThisSession.get(name);
  if (known) return known;
  const p = ensureRuntimeDep(name, onProgress);
  ensuredThisSession.set(name, p);
  p.catch(() => {
    if (ensuredThisSession.get(name) === p) ensuredThisSession.delete(name);
  });
  return p;
}

export interface YtdlpStatus {
  /** Version baked into this build's pin (the first-install copy). */
  pinned: string;
  /** Latest upstream release tag, or null when the check failed. */
  latest: string | null;
  /** Installed version; null when absent or not a copy Aura verified. */
  installed: string | null;
  /** "aura" = this build's pinned copy, "upstream" = auto-updated. */
  installed_from: "aura" | "upstream" | null;
  /** The installed copy is older than `latest`. */
  behind: boolean;
  /** A verified newer version waiting for yt-dlp to go idle. */
  staged: string | null;
  /** Unix ms of the last completed update check. */
  last_checked_ms: number | null;
  /** The last update check's error, cleared by the next success. */
  last_error: string | null;
  /** This call (action "update") installed a new version. */
  updated: boolean;
}

/** Emitted by Rust after the yt-dlp auto-updater swaps in a new version. */
export const RUNTIME_DEP_UPDATED_EVENT = "runtime-dep-updated";

/** yt-dlp status, or with `"update"` an immediate update pass first.
 *  An installed yt-dlp keeps itself current from yt-dlp's signed upstream
 *  releases (at most one check a day, in Rust); Rust caches the latest-tag
 *  answer, so calling this on every mount is cheap. */
export function ytdlpStatus(action: "status" | "update" = "status"): Promise<YtdlpStatus> {
  return invoke<YtdlpStatus>("ytdlp_staleness", { action });
}
