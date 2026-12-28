// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Keeps the seek bar's preview loader out of the player's way (rules in
// src/thumbGate.ts). Per load it warms the loader up once, so the first hover is
// quick, but only after a healthy buffer; it says when a hover must wait; and it
// closes the loader's connection on a new load or a real stall. The warm-up used
// to run 1.5 s after every load, on a second connection to a stream the player
// might still be starving on.

import { type RefObject, useEffect, useRef, useState } from "react";
import { prewarmHoverThumbs, releaseHoverThumbs } from "../hoverThumbs";
import { prescanCacheFresh } from "../nextPrescan";
import { type ThumbHealth, THUMB_DROP_AFTER_MS, thumbStarving, thumbStreak, thumbsHeld } from "../thumbGate";

export interface ThumbPrewarmCtx {
  /** The playing stream, null for live TV and trailers (they have no previews). */
  streamUrl: string | null;
  buffering: boolean;
  cacheSampleAtRef: RefObject<number>;
  cacheSeconds: number | null;
  /** The device pulls the stream while casting: the local buffer says nothing. */
  castingRef: RefObject<boolean>;
  demuxEof: boolean;
  firstFrameSeen: boolean;
  loadEpochRef: RefObject<number>;
  playbackSeeking: boolean;
  streamBroken: boolean;
  streamTruncated: boolean;
}

/** Returns whether hovers must do without a frame for now. */
export function useThumbPrewarm(ctx: ThumbPrewarmCtx): boolean {
  const {
    streamUrl, buffering, cacheSampleAtRef, cacheSeconds, castingRef, demuxEof, firstFrameSeen,
    loadEpochRef, playbackSeeking, streamBroken, streamTruncated,
  } = ctx;
  const loadRef = useRef<{ epoch: number; url: string | null; since: number | null; done: boolean }>(
    { epoch: -1, url: null, since: null, done: false },
  );
  const [tick, setTick] = useState(0);
  const [held, setHeld] = useState(true);
  useEffect(() => {
    // The url too: on a source switch it still names the previous stream for a
    // moment after the new load began, and must not use up its warm-up.
    if (loadRef.current.epoch !== loadEpochRef.current || loadRef.current.url !== streamUrl) {
      loadRef.current = { epoch: loadEpochRef.current, url: streamUrl, since: null, done: false };
      releaseHoverThumbs();
    }
    const load = loadRef.current;
    const now = Date.now();
    const sampleAt = cacheSampleAtRef.current;
    const health: ThumbHealth = {
      started: firstFrameSeen, buffering, seeking: playbackSeeking, streamBroken, streamTruncated, demuxEof,
      // A new load leaves the last file's number in place until its first reading.
      cacheSeconds: sampleAt > 0 ? cacheSeconds : null,
      cacheFresh: !castingRef.current && prescanCacheFresh(sampleAt, now),
    };
    setHeld((prev) => thumbsHeld(prev, health));
    if (!streamUrl || load.done) return;
    const { since, msLeft } = thumbStreak(load.since, health, now);
    load.since = since;
    if (msLeft == null) return;
    if (msLeft > 0) {
      // A full buffer can send samples that change no state, so look again.
      const timer = window.setTimeout(() => setTick((n) => n + 1), msLeft + 50);
      return () => window.clearTimeout(timer);
    }
    load.done = true;
    prewarmHoverThumbs(streamUrl);
  }, [
    streamUrl, buffering, cacheSeconds, demuxEof, firstFrameSeen, playbackSeeking, streamBroken,
    streamTruncated, tick,
  ]);

  const starving = thumbStarving({
    started: firstFrameSeen, buffering, seeking: playbackSeeking, streamBroken, streamTruncated,
    demuxEof, cacheSeconds, cacheFresh: true,
  });
  useEffect(() => {
    if (!starving) return;
    const timer = window.setTimeout(() => {
      releaseHoverThumbs();
      // Warm it up again once playback has recovered.
      loadRef.current.done = false;
      loadRef.current.since = null;
    }, THUMB_DROP_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [starving]);

  return held;
}
