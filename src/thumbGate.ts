// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// When the seek bar's preview loader may use its own connection. It reads the
// same file as the player over a second connection, so on a slow stream it
// must wait until playback itself is comfortable. Pure and import-free (node
// runs scripts/check-thumbGate.mjs on it); src/app/useThumbPrewarm.ts drives
// it.

/** Readahead the player needs before the loader is warmed up. Below what the
 *  smallest "Forward buffer" setting (30 s) can hold, or the warm-up would
 *  never run there. */
export const THUMB_PREWARM_CACHE_S = 15;
/** How long the stream must have stayed that healthy, without a break. */
export const THUMB_PREWARM_HEALTHY_FOR_MS = 5_000;

/** Readahead at which a hover may ask for its frame (again). Above the 4 s mpv
 *  resumes with after a stall (`cache-pause-wait`), below what the smallest
 *  memory cap (128 MiB) holds of a 4K remux. */
export const THUMB_RELEASE_CACHE_S = 8;
/** Readahead under which hovers are held again: the next stall is close. */
export const THUMB_HOLD_CACHE_S = 4;
/** A stall this long also closes what the loader has open. A short one keeps
 *  it, or every seek would make the next hover start cold. */
export const THUMB_DROP_AFTER_MS = 3_000;

export interface ThumbHealth {
  /** The first frame of this load is on screen. */
  started: boolean;
  buffering: boolean;
  seeking: boolean;
  streamBroken: boolean;
  streamTruncated: boolean;
  /** The demuxer read the file to its end: the link is free. */
  demuxEof: boolean;
  /** Seconds buffered ahead of the playhead, null when unknown. */
  cacheSeconds: number | null;
  /** The reading above is recent (a hidden window stops updating it). */
  cacheFresh: boolean;
}

/** The player is waiting for data, whatever its last readings said. */
export function thumbStarving(h: ThumbHealth): boolean {
  return !h.started || h.buffering || h.seeking || h.streamBroken || h.streamTruncated;
}

/** Must a hover show the time only? `held` is the previous answer. */
export function thumbsHeld(held: boolean, h: ThumbHealth): boolean {
  if (thumbStarving(h)) return true;
  if (h.demuxEof) return false;
  // Unknown right after a seek or a load, until the next reading.
  if (h.cacheSeconds == null) return true;
  return h.cacheSeconds < (held ? THUMB_RELEASE_CACHE_S : THUMB_HOLD_CACHE_S);
}

export function thumbHealthy(h: ThumbHealth): boolean {
  if (thumbStarving(h) || !h.cacheFresh) return false;
  return h.demuxEof || (h.cacheSeconds != null && h.cacheSeconds >= THUMB_PREWARM_CACHE_S);
}

/** Folds one sample into the healthy streak. `since` is when the streak began
 *  (null when this sample breaks it); `msLeft` is 0 once the warm-up may run,
 *  null when there is no streak. */
export function thumbStreak(
  since: number | null, h: ThumbHealth, now: number,
): { since: number | null; msLeft: number | null } {
  if (!thumbHealthy(h)) return { since: null, msLeft: null };
  const start = since != null && since <= now ? since : now;
  return { since: start, msLeft: Math.max(0, THUMB_PREWARM_HEALTHY_FOR_MS - (now - start)) };
}
