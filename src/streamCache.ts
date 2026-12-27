// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// streamCache - the Detail page's stream lists: the finished ones for a few
// minutes, and the ones still being fetched.
//
// `fetch_streams` asks every stream addon at once and answers when the last
// one has. On the way it sends the rows of the leading addons (a partial list:
// always the start of the final one, in the same order), so one slow addon
// does not hold back the rest. Partial lists live here rather than in the
// component because the page re-runs its fetch while one is in flight (the
// meta landing, the episode resolving): the later run joins the same request
// and must not lose the rows already shown.
//
// Only a finished list is ever cached, or says anything about the title (no
// streams, out early, no match for the party's stream).
// ---------------------------------------------------------------------------

import { Channel, invoke } from "@tauri-apps/api/core";
import type { AddonEntry, StreamEntry, StreamFetchResult } from "./types";

// Short-lived in-memory cache for fetch_streams results, keyed by the
// page's query key (addon URL set + media_type + targetId). Survives
// DetailView remounts so the user closing and reopening the same episode
// within a couple of minutes doesn't pay another 5-30s multi-addon stream
// fan-out: that's the #1 perceived-latency hit on the Detail flow per the
// audit.
//
// In-memory only (no localStorage persistence): debrid CDN URLs
// expire on the order of hours/days, so a session restart should
// re-validate. 3 minutes is short enough that the link the user
// clicks on the second open is still valid; long enough to cover
// natural navigate-back behavior.
interface CachedStreams {
  result: StreamFetchResult;
  ts: number;
}
const STREAM_CACHE_TTL_MS = 3 * 60 * 1000;
// Soft cap on cached stream-fetch results. 12 covers rapid back-and-forth
// between a handful of titles; the 3-min TTL reclaims the rest. (Lowered from
// 32: each entry holds a full stream list, so the smaller cap trims the
// steady-state working set with no correctness impact, only eviction timing.)
const STREAM_CACHE_MAX = 12;
const streamCache = new Map<string, CachedStreams>();

export function streamCachePut(key: string, result: StreamFetchResult): void {
  // Two runs can share one fetch and both store its answer: the second must
  // not push another title out.
  streamCache.delete(key);
  // Soft cap: drop the oldest entry when full so we don't grow
  // unboundedly across a long session of clicking around.
  if (streamCache.size >= STREAM_CACHE_MAX) {
    const oldestKey = streamCache.keys().next().value;
    if (oldestKey != null) streamCache.delete(oldestKey);
  }
  streamCache.set(key, { result, ts: Date.now() });
}

export function streamCacheGet(key: string): StreamFetchResult | null {
  const hit = streamCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > STREAM_CACHE_TTL_MS) {
    streamCache.delete(key);
    return null;
  }
  return hit.result;
}

// Drop a single entry: the "Refresh streams" button forces this for
// the active query so the next read misses the cache and pays a fresh
// multi-addon fan-out instead of replaying the stale snapshot.
export function streamCacheDelete(key: string): void {
  streamCache.delete(key);
}

/** One request in flight. It leaves `running` when it settles (Rust gives each
 *  addon 35 s at most), and its partial list with it. */
interface RunningFetch {
  promise:   Promise<StreamFetchResult>;
  /** The latest partial list, empty until there is one. */
  rows:      StreamEntry[];
  listeners: Set<(rows: StreamEntry[]) => void>;
}
const running = new Map<string, RunningFetch>();
const partialLists = new WeakSet<StreamEntry[]>();

/** Whether `rows` is a partial list, as handed out by this module. */
export function isPartialStreamList(rows: StreamEntry[]): boolean {
  return partialLists.has(rows);
}

/** The rows a fetch in flight for `key` has so far. Empty when none has any. */
export function streamRowsSoFar(key: string): StreamEntry[] {
  return running.get(key)?.rows ?? [];
}

/** `next`, with every row `shown` already holds kept as the same object. The
 *  rows on screen are memoized on it, so a longer list renders only what it
 *  added. Same rows, same order. */
function reuseRows(shown: StreamEntry[], next: StreamEntry[]): StreamEntry[] {
  return next.map((s, i) =>
    i < shown.length && JSON.stringify(shown[i]) === JSON.stringify(s) ? shown[i] : s);
}

/** Fetches a stream list, or joins the fetch already in flight for `key`.
 *  `onPartial` gets each new partial list, never one after the promise has
 *  settled; read `streamRowsSoFar` for what a joined fetch already has. */
export function fetchStreamList(
  key: string,
  args: { addons: AddonEntry[]; mediaType: string; id: string },
  onPartial?: (rows: StreamEntry[]) => void,
): { promise: Promise<StreamFetchResult>; unsubscribe: () => void } {
  let entry = running.get(key);
  if (!entry) {
    const channel = new Channel<StreamEntry[]>();
    channel.onmessage = (rows) => {
      // A large message is fetched on its own and can land after the reply,
      // which is the whole list.
      if (running.get(key) !== started) return;
      started.rows = reuseRows(started.rows, rows);
      partialLists.add(started.rows);
      started.listeners.forEach((l) => l(started.rows));
    };
    const promise = invoke<StreamFetchResult>("fetch_streams", { ...args, onPartial: channel })
      .then((r) => (started.rows.length > 0 && r?.streams
        ? { ...r, streams: reuseRows(started.rows, r.streams) }
        : r))
      .finally(() => { if (running.get(key) === started) running.delete(key); });
    const started: RunningFetch = { promise, rows: [], listeners: new Set() };
    running.set(key, started);
    entry = started;
  }
  const { promise, listeners } = entry;
  if (onPartial) listeners.add(onPartial);
  return { promise, unsubscribe: () => { if (onPartial) listeners.delete(onPartial); } };
}
