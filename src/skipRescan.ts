// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// skipRescan.ts
//
// The AuraSkip menu's "Scan again": the skip chain of the playing load
// (src/app/playStream.ts) registers a handle that forgets this file's stored
// skip-detection result (Rust `skip_detect` `forget`) and runs the detector
// on it again. Why: a stored result is keyed by the file's Stremio id, release
// name and duration, so it answers every later play of that file for 30 days,
// and nothing else drops it short of clearing the whole skip-detection cache
// (Settings > Storage). The AniSkip clear never touched it.
//
// One handle at a time: a new load replaces it (or clears it, when it runs no
// detector), exit playback clears it. The handle itself checks that its load
// is still current and answers false when it is not.

import { useSyncExternalStore } from "react";

export type SkipRescan = () => Promise<boolean>;

let current: SkipRescan | null = null;
const listeners = new Set<() => void>();

export function setSkipRescan(fn: SkipRescan | null): void {
  if (current === fn) return;
  current = fn;
  for (const l of listeners) l();
}

/** Clear the handle only when it is still `fn` (a later load's stays). */
export function clearSkipRescan(fn: SkipRescan): void {
  if (current === fn) setSkipRescan(null);
}

export function getSkipRescan(): SkipRescan | null {
  return current;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** The playing load's handle, or null (no detector on this load). */
export function useSkipRescan(): SkipRescan | null {
  return useSyncExternalStore(subscribe, getSkipRescan, getSkipRescan);
}
