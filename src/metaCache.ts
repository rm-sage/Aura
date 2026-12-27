// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AddonEntry, MetaDetail } from "./types";
import { dedupedInvoke } from "./invokeDedupe";
import { registerStorageReclaimer, isQuotaError } from "./storageQuota";
import { electMetaAddons } from "./addonElection";

// ---------------------------------------------------------------------------
// metaCache — shared module-level cache of MetaDetail responses keyed by
// (addon URL, media_type, id). Survives component remounts AND app
// restarts (persisted to localStorage) so re-opening Aura doesn't replay
// the same HTTP round-trips we just made.
//
// The TTL is generous (24 h, same as CalendarView's local cache) because
// detail data rarely changes — release dates, runtime, cast lists. The
// CW row + Calendar + DetailView can all read through this layer; each
// caller fans out to multiple addons in fallback order, but the cache
// stamps one entry per (addon, id) so subsequent callers reusing the
// same addon get instant hits.
//
// Persistence:
//   • Cache hydrates from localStorage at module import.
//   • Writes are debounced (500 ms) so a burst of catalog meta lookups
//     turns into one localStorage write, which then waits for an idle moment
//     (a write serialises the whole blob on the main thread).
//   • A soft size cap drops the oldest 25 % of entries when we cross
//     800 entries to keep the JSON blob under ~1.5 MB (well below the
//     browser's 5 MB quota and Aura's other localStorage tenants). A
//     media player rarely needs more than a few hundred distinct detail
//     records live, and the synchronous peeks stay correct at this size.
//   • A meta whose videos embed their own streams stays in memory only,
//     and for minutes rather than hours (see TTL_EMBEDDED_STREAMS_MS).
//   • Storage management UI in Settings → Storage exposes a clear
//     button keyed to `aura:meta-cache:v2` for surgical invalidation.
// ---------------------------------------------------------------------------

interface CacheEntry {
  detail: MetaDetail | null;
  ts: number;
}

/** Two-tier TTL: series and anime gain new episodes as they air, so a
 *  24-hour cache (the previous behavior) means a weekly-airing show
 *  could lag a full day behind the addon's view of "what's released".
 *  The notification scanner runs every 30 min but routes through this
 *  cache, so the TTL was the floor for "how stale can my bell be".
 *
 *  Movies are essentially immutable — title / runtime / cast almost
 *  never change post-release — so a week-long TTL keeps re-opens of
 *  the same DetailView free for the longest realistic re-engagement
 *  window without giving up correctness.
 *
 *  The chosen split: 4h for episodic, 7d for movies. */
const TTL_EPISODIC_MS = 4 * 60 * 60 * 1000;
const TTL_MOVIE_MS    = 7 * 24 * 60 * 60 * 1000;
/** Null (a fetch that returned nothing usable) is cached only briefly.
 *  The point of caching null at all is to stop a CW/hover row from
 *  re-firing the same dead fetch on every render — a sub-second storm.
 *  But a *transient* miss (addon slow, network blip, meta addon not yet
 *  warmed) must not stick for the full media TTL: a 7-day movie null
 *  meant "Wind River" showed "No extra details available" on hover for
 *  days while its DetailView (which always asks live) loaded fine.
 *  90 s is long enough to absorb a render storm, short enough that the
 *  next deliberate hover re-attempts. Null entries are also skipped at
 *  persist time so a miss never survives a restart. */
const TTL_NULL_MS     = 90 * 1000;
function ttlFor(mediaType: string): number {
  const t = mediaType.toLowerCase();
  return (t === "series" || t === "anime") ? TTL_EPISODIC_MS : TTL_MOVIE_MS;
}
/** A meta whose videos embed their own streams lives no longer than
 *  DetailView's in-memory stream cache. Those urls can be expiring debrid or
 *  signed links, and Next-Up and the source switcher read them from here, so
 *  a 4 h (series) or 7 d (movie) hit would hand a dead link to auto-advance,
 *  which the stream-lost retry cannot mend (it re-resolves from the stream
 *  addons, and an embedded url is not theirs). Such metas are rare, so the
 *  refetches this costs are too. */
export const TTL_EMBEDDED_STREAMS_MS = 3 * 60 * 1000;
function embedsStreams(detail: MetaDetail | null): boolean {
  return !!detail && Array.isArray(detail.videos)
    && detail.videos.some((x) => (x.streams?.length ?? 0) > 0);
}
/** Copies of metas that embedded streams, kept over a failed refetch with
 *  those streams stripped (see getMetaDetail), each mapped to when the meta it
 *  was copied from was fetched. Keyed by object so the mark cannot leak into
 *  the MetaDetail every other surface reads. */
const strippedFrom = new WeakMap<MetaDetail, number>();
function withoutEmbeddedStreams(detail: MetaDetail, fetchedAt: number): MetaDetail {
  const kept: MetaDetail = {
    ...detail,
    videos: detail.videos.map((v) => {
      const c = { ...v };
      delete c.streams;
      return c;
    }),
  };
  strippedFrom.set(kept, fetchedAt);
  return kept;
}
/** Whether `detail` is such a stripped copy: a failed refetch, not the
 *  addon's answer. A caller that tells "the addon no longer embeds streams"
 *  from "the addon did not answer" (DetailView's re-read) checks this. */
export function keptWithoutStreams(detail: MetaDetail): boolean {
  return strippedFrom.has(detail);
}
/** The life of one cached answer: a null's, a meta's by media type, or the
 *  embedded-streams cap when its videos carry any. A stripped copy lives a
 *  null's, since it too stands for a failed fetch that should be retried
 *  soon. */
function ttlForEntry(mediaType: string, detail: MetaDetail | null): number {
  if (!detail || strippedFrom.has(detail)) return TTL_NULL_MS;
  const ttl = ttlFor(mediaType);
  return embedsStreams(detail) ? Math.min(ttl, TTL_EMBEDDED_STREAMS_MS) : ttl;
}
/** Used by the hydrate / persist pruning paths: anything older than the
 *  longest TTL is unconditionally stale regardless of media type. */
const TTL_MAX_MS = TTL_MOVIE_MS;
/** v2 since embedded per-video streams. A v1 blob was written by a build
 *  that never parsed `streams`, so a meta that embeds them was stored
 *  without them, and restoring one would serve that copy as a fresh hit for
 *  hours (days, for a movie) while the detail page showed the embed. Removed
 *  once at hydrate; the cost is one cold refetch per meta. */
const STORAGE_KEY = "aura:meta-cache:v2";
const LEGACY_STORAGE_KEY = "aura:meta-cache:v1";
const MAX_ENTRIES = 800;
const PERSIST_DEBOUNCE_MS = 500;
/** The longest a due write waits for the page to go idle. */
const PERSIST_IDLE_TIMEOUT_MS = 2000;

const cache = new Map<string, CacheEntry>();

// id → its cache keys (one per addon and media type that answered), so the
// by-id peeks below, which callers loop over a whole library, need not walk
// every entry. Keyed on the id's last `::` segment, all a stored key can give
// back. Holds keys only and is changed by setEntry and refillCache alone, the
// two ways an entry enters or leaves the cache. Each set keeps the cache's own
// order, which decides a tie between two addons.
const keysById = new Map<string, Set<string>>();
function lastSegment(s: string): string {
  const at = s.lastIndexOf("::");
  return at < 0 ? s : s.slice(at + 2);
}
function setEntry(key: string, entry: CacheEntry) {
  cache.set(key, entry);
  const id = lastSegment(key);
  const keys = keysById.get(id);
  if (keys) keys.add(key);
  else keysById.set(id, new Set([key]));
}
/** Every cached entry for `id`, whatever addon or media type, in cache order. */
function entriesById(id: string): [string, CacheEntry][] {
  const suffix = `::${id}`;
  const out: [string, CacheEntry][] = [];
  for (const k of keysById.get(lastSegment(id)) ?? []) {
    const v = cache.get(k);
    if (v && k.endsWith(suffix)) out.push([k, v]);
  }
  return out;
}

// O(1) id → canonical year index so catalog cards don't scan the whole cache
// on every meta write (catalog-scale: many cards × many writes would be the
// per-card cost CLAUDE.md warns about). Stores the freshest-ts year per id,
// mirroring what the hover/detail surfaces show (prefer release_info, else the
// year of `released`).
const idYearIndex = new Map<string, { year: string; ts: number }>();
function yearFromDetail(d: MetaDetail | null | undefined): string | null {
  if (!d) return null;
  return d.release_info || (d.released ? d.released.slice(0, 4) : null);
}
function noteYear(id: string, detail: MetaDetail | null, ts: number) {
  const year = yearFromDetail(detail);
  if (!year) return;
  const prev = idYearIndex.get(id);
  if (!prev || ts >= prev.ts) idYearIndex.set(id, { year, ts });
}
/** Replace the whole cache with `keep`, both id indexes with it so neither
 *  outgrows it. */
function refillCache(keep: [string, CacheEntry][]) {
  cache.clear();
  keysById.clear();
  idYearIndex.clear();
  for (const [k, v] of keep) {
    setEntry(k, v);
    const idPart = k.split("::")[2];
    if (idPart) noteYear(idPart, v.detail, v.ts);
  }
}

// Hydrate at import. Failure is silent — a corrupt or missing entry
// just leaves us with an empty cache, which is identical to a fresh
// install. Stale entries (past TTL) are dropped during hydration so
// they don't push live entries out under the size cap.
(function hydrate() {
  try { localStorage.removeItem(LEGACY_STORAGE_KEY); } catch { /* ignore */ }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Array<[string, CacheEntry]>;
    if (!Array.isArray(parsed)) return;
    const now = Date.now();
    for (const entry of parsed) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [k, v] = entry;
      if (typeof k !== "string" || !v || typeof v.ts !== "number") continue;
      // Skip cached nulls left by a previous build — they should never
      // have been persisted, and rehydrating one re-sticks the empty
      // hover state until its (formerly multi-day) TTL aged out.
      if (!v.detail) continue;
      // An AIOStreams error pseudo-meta ("[❌] <addon>", a wrapped addon's
      // failure) stored by a build before fetch_meta_detail refused it: it
      // is not the title, and as a fresh hit it would stand in for one until
      // its TTL (7 days for a movie).
      if (/^aiostreamserror\./i.test(v.detail.id ?? "")) continue;
      if (now - v.ts >= TTL_MAX_MS) continue;
      setEntry(k, v);
      const idPart = k.split("::")[2];
      if (idPart) noteYear(idPart, v.detail, v.ts);
    }
  } catch { /* corrupt blob — start fresh */ }
})();

/** Whether an entry may be written to disk. A meta whose videos embed their
 *  own streams never is: those can be expiring debrid or signed links (which
 *  is also why it lives only TTL_EMBEDDED_STREAMS_MS in memory), and a long
 *  anime embedding a few per episode would eat this blob's budget and push
 *  unrelated metas out. Skipped WHOLE rather than written with the streams
 *  stripped: hydrate would restore a stripped copy as a fresh hit, and after a
 *  restart Next-Up and the source switcher would then miss streams the detail
 *  page (which always asks live) still shows. Skipped, a warm start misses
 *  and fetches live like the detail page does. For the same reason the
 *  stripped copy a failed refetch keeps (getMetaDetail) never is. Both disk
 *  writes (persistNow, reclaimSpace) filter on this; nulls are never
 *  persisted either. */
function persistable([, v]: [string, CacheEntry]): boolean {
  return !!v.detail && !embedsStreams(v.detail) && !strippedFrom.has(v.detail);
}

// A pending write is in one of two stages: the debounce, then the wait for an
// idle moment.
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistIdle: number | null = null;
/** Drop the pending write. False when there was none. */
function cancelPersist(): boolean {
  const pending = persistTimer !== null || persistIdle !== null;
  if (persistTimer !== null) clearTimeout(persistTimer);
  if (persistIdle !== null) cancelIdleCallback(persistIdle);
  persistTimer = null;
  persistIdle = null;
  return pending;
}
function schedulePersist() {
  if (persistIdle !== null) return; // that write takes this entry too
  if (persistTimer !== null) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistIdle = requestIdleCallback(persistNow, { timeout: PERSIST_IDLE_TIMEOUT_MS });
  }, PERSIST_DEBOUNCE_MS);
}
// A reload must not lose the write it caught waiting.
window.addEventListener("pagehide", () => { if (cancelPersist()) persistNow(); });
function persistNow() {
  persistIdle = null;
  try {
    if (cache.size > MAX_ENTRIES) {
      // Evict oldest 25 %. Map preserves insertion order, but our
      // recency proxy is `ts`, so sort by ts desc and keep the top.
      const sorted = [...cache.entries()].sort((a, b) => b[1].ts - a[1].ts);
      refillCache(sorted.slice(0, Math.floor(MAX_ENTRIES * 0.75)));
    }
    // Persist only entries with real detail. A cached null is a
    // storm-suppression artifact with a 90 s in-memory life — it must
    // never survive a restart, or a transient miss would re-stick the
    // "No extra details available" state across sessions.
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...cache.entries()].filter(persistable)));
  } catch (e) {
    // On a quota hit, drop our oldest half and rewrite a smaller blob (the
    // in-memory cache keeps working). A serialization failure is just skipped.
    if (isQuotaError(e)) reclaimSpace();
  }
}

/** Drop the oldest half of the cache and rewrite a smaller blob, freeing
 *  localStorage. Used BOTH as metaCache's own quota fallback AND, via
 *  registerStorageReclaimer, when ANOTHER tenant's important write (settings,
 *  history, a watched mark, a playlist) hits the shared origin quota — this is a
 *  disposable cache, so it yields room rather than letting that write fail
 *  silently. The data re-fetches on next use. */
function reclaimSpace() {
  const live = [...cache.entries()]
    .filter(([, v]) => v.detail)
    .sort((a, b) => b[1].ts - a[1].ts);
  refillCache(live.slice(0, Math.max(0, Math.floor(live.length / 2))));
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...cache.entries()].filter(persistable)));
  } catch {
    // Still over quota even halved — drop the on-disk cache entirely so the
    // writer that triggered us gets the most room.
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }
}
registerStorageReclaimer(reclaimSpace);

function cacheKey(addonUrl: string, mediaType: string, id: string): string {
  return `${addonUrl}::${mediaType}::${id}`;
}

/** Fetch meta detail through the cache. Returns null when the addon
 *  has nothing useful (`!detail.name`) — caller should treat null as a
 *  signal to try the next addon in its fallback list, not a hard
 *  error. Concurrent callers for the same key share a single
 *  in-flight request via `dedupedInvoke`.
 *
 *  `maxAgeMs` tightens the TTL for one caller: a hit older than it is
 *  refetched (and the fresh answer cached for everyone). For a caller whose
 *  whole point is to notice a field APPEARING, which the normal multi-day
 *  TTL would hide. */
export async function getMetaDetail(
  addon: AddonEntry,
  mediaType: string,
  id: string,
  maxAgeMs?: number,
): Promise<MetaDetail | null> {
  const key = cacheKey(addon.url, mediaType, id);
  const hit = cache.get(key);
  if (hit) {
    const ttl = ttlForEntry(mediaType, hit.detail);
    const limit = maxAgeMs !== undefined ? Math.min(ttl, maxAgeMs) : ttl;
    if (Date.now() - hit.ts < limit) return hit.detail;
  }

  const fetched = await dedupedInvoke(`meta:${key}`, () =>
    invoke<MetaDetail>("fetch_meta_detail", {
      addonUrl:  addon.url,
      mediaType,
      id,
      // Names the addon in the Rust `[meta]` log line, which otherwise
      // shows a redacted raw URL.
      addonName: addon.name,
    }).catch(() => null as MetaDetail | null),
  );
  // Store BOTH success and null — caching null prevents a CW row from
  // re-firing the same dead fetch every render. The TTL aging will
  // re-attempt eventually.
  const detail = fetched && fetched.name ? fetched : null;
  // Except over an answer still inside its normal TTL. Only a `maxAgeMs`
  // recheck (libraryArtRetry, DetailView's Refresh) refetches one of those,
  // and an empty result there (a network blip, an addon timeout) must not
  // evict it: that would hide it from every peek for TTL_NULL_MS and drop it
  // from disk. Re-read after the await so a named answer a concurrent caller
  // just wrote is kept too. Only a named answer overwrites.
  //
  // A meta that embeds streams is past its life after TTL_EMBEDDED_STREAMS_MS,
  // but only its streams are presumed dead then, not its episode list. So a
  // failed refetch of one still inside its media-type TTL keeps the meta with
  // the streams stripped, re-stamped so it no longer counts as embedding.
  // Nulling it instead hid the whole meta from every peek, and made Next-Up's
  // resolver miss the next episode for a title only that addon resolves,
  // which latches the card off for the rest of the episode. Callers fall back
  // to the stream fan-out for the stripped copy's videos. It lives a null's
  // TTL, so the addon is retried as soon as it would have been; it is never
  // persisted; and a failure past the original meta's media-type TTL nulls
  // it like any other entry.
  const cur = cache.get(key);
  if (!detail && cur?.detail) {
    const now = Date.now();
    if (now - cur.ts < ttlForEntry(mediaType, cur.detail)) return cur.detail;
    const fetchedAt = strippedFrom.get(cur.detail) ?? cur.ts;
    if (now - fetchedAt < ttlFor(mediaType)
        && (strippedFrom.has(cur.detail) || embedsStreams(cur.detail))) {
      const kept = strippedFrom.has(cur.detail) ? cur.detail : withoutEmbeddedStreams(cur.detail, fetchedAt);
      setEntry(key, { detail: kept, ts: now });
      bumpMetaCacheVersion();
      return kept;
    }
  }
  const entry: CacheEntry = { detail, ts: Date.now() };
  setEntry(key, entry);
  noteYear(id, detail, entry.ts);
  bumpMetaCacheVersion();
  // A miss or a meta that embeds streams never reaches disk, so it changes the
  // blob only by replacing an entry that is in it. The cap needs a write too.
  if (persistable([key, entry]) || (cur && persistable([key, cur])) || cache.size > MAX_ENTRIES) {
    schedulePersist();
  }
  return detail;
}

/** Walk the elected meta providers in priority order, returning the first
 *  detail with usable data. Mirrors DetailView's fallback chain so CW cards
 *  behave consistently when the primary addon's response is thin
 *  (no videos array etc).
 *
 *  Who is asked, and in what order, is `electMetaAddons` (addonElection.ts):
 *  the same call DetailView makes, so a stub catch-all such as "AI Search"
 *  is only reached for ids nothing better can resolve. Addons whose recorded
 *  `resources` omit `meta` are never probed, and neither is a meta addon
 *  whose id prefixes miss this id, with two exceptions: the primary (the
 *  pinned provider, else the first declared one) is still asked when no
 *  addon declares the id at all, and an entry with no recorded `resources`
 *  (a stale addons.json) is tried last, fail-open.
 *
 *  `keepThin`: for an episodic id that no provider returns videos for,
 *  resolve to the first NAMED answer instead of null. For surfaces that also
 *  read the meta-level fields (name, poster, released) and would lose them
 *  on a null. Off by default, which keeps the first-usable walk exactly as
 *  it was for every other caller.
 *
 *  `maxAgeMs`: getMetaDetail's, for every provider the walk reaches. */
export async function getMetaDetailFallback(
  addons: AddonEntry[],
  mediaType: string,
  id: string,
  opts?: { keepThin?: boolean; maxAgeMs?: number },
): Promise<MetaDetail | null> {
  const isEpisodic = mediaType === "series" || mediaType === "anime";
  let thin: MetaDetail | null = null;
  for (const a of electMetaAddons(addons, mediaType, id)) {
    const d = await getMetaDetail(a, mediaType, id, opts?.maxAgeMs);
    if (!d) continue;
    // For series, prefer a response with videos populated — otherwise
    // the segmented-bar caller has nothing to render.
    if (!isEpisodic) return d;
    if (d.videos && d.videos.length > 0) return d;
    if (opts?.keepThin && !thin) thin = d;
  }
  return thin;
}

/** Synchronous mirror of getMetaDetailFallback over the cache, no network:
 *  the detail that walk would return right now, or `undefined` when it would
 *  have to fetch first (an elected provider before the answer has no fresh
 *  entry). For a caller that must decide on exactly the list a card shows
 *  (Home's Continue Watching long-wait sweep), not the richest one. */
export function peekMetaDetailFallback(
  addons: AddonEntry[],
  mediaType: string,
  id: string,
): MetaDetail | null | undefined {
  const isEpisodic = mediaType === "series" || mediaType === "anime";
  const now = Date.now();
  for (const a of electMetaAddons(addons, mediaType, id)) {
    const hit = cache.get(cacheKey(a.url, mediaType, id));
    if (!hit || now - hit.ts >= ttlForEntry(mediaType, hit.detail)) return undefined;
    const d = hit.detail;
    if (!d) continue;
    if (!isEpisodic) return d;
    if (d.videos && d.videos.length > 0) return d;
  }
  return null;
}

/** Synchronous read of ONE addon's own fresh answer: what getMetaDetail would
 *  return from the cache right now, with when it was fetched, or null when it
 *  would have to ask (or has only a recent miss). No network, no write. Can be
 *  a stripped copy (`keptWithoutStreams`), whose `ts` is the failed refetch's. */
export function peekMetaDetail(
  addon: AddonEntry,
  mediaType: string,
  id: string,
): { detail: MetaDetail; ts: number } | null {
  const hit = cache.get(cacheKey(addon.url, mediaType, id));
  if (!hit?.detail || Date.now() - hit.ts >= ttlForEntry(mediaType, hit.detail)) return null;
  return { detail: hit.detail, ts: hit.ts };
}

/** Synchronous best-effort peek — the freshest non-stale cached detail
 *  for an id across any addon / media type. No network and no fetch:
 *  for call sites that must stay synchronous and can only use what's
 *  already in memory (the card context menu's anime check — the hover
 *  panel / CW / Calendar usually warmed this entry first). Returns
 *  null on miss. */
export function peekCachedDetailById(id: string): MetaDetail | null {
  if (!id) return null;
  let best: CacheEntry | null = null;
  for (const [k, v] of entriesById(id)) {
    if (!v.detail) continue;
    const mt = k.split("::")[1] ?? "";
    if (Date.now() - v.ts >= ttlFor(mt)) continue;
    if (!best || v.ts > best.ts) best = v;
  }
  return best ? best.detail : null;
}

// ── Reactive version store ────────────────────────────────────────────
// peekCachedDetailById is synchronous; a card that prefers the cached
// canonical year needs to re-render when a later meta fetch lands. We
// expose a useSyncExternalStore version that bumps on every cache write.
let metaCacheVersion = 0;
const metaCacheSubs = new Set<() => void>();
function bumpMetaCacheVersion() {
  metaCacheVersion += 1;
  for (const cb of metaCacheSubs) cb();
}
export function subscribeMetaCache(cb: () => void): () => void {
  metaCacheSubs.add(cb);
  return () => { metaCacheSubs.delete(cb); };
}
export function getMetaCacheVersion(): number { return metaCacheVersion; }

/** Subscribe a component to meta-cache writes so synchronous peeks
 *  (canonicalReleaseYear, peekCachedDetailById) re-read when meta lands. */
export function useMetaCacheVersion(): number {
  return useSyncExternalStore(subscribeMetaCache, getMetaCacheVersion, getMetaCacheVersion);
}

/** Canonical release year for a meta id — O(1) index lookup, mirroring what
 *  the hover panel / DetailView show (prefer release_info, else the year of
 *  `released`). Returns null when no detail has been cached for the id yet. */
export function canonicalReleaseYear(id: string): string | null {
  return idYearIndex.get(id)?.year ?? null;
}

/** Reactive canonical year for a catalog card. Subscribes to meta-cache writes
 *  but its snapshot is the per-id year string, so the card only re-renders when
 *  ITS year actually changes — not on every cache write. Returns `fallback`
 *  (the catalog addon's releaseInfo) until a meta detail lands. */
export function useCanonicalReleaseYear(id: string, fallback: string | null): string | null {
  const snap = () => canonicalReleaseYear(id) ?? fallback;
  return useSyncExternalStore(subscribeMetaCache, snap, snap);
}

/** Like getMetaDetailFallback, but returns the detail with the MOST
 *  videos rather than the FIRST videos-populated one. Series-completion +
 *  next-air detection (the EOS caught-up card, and watched-completion → CW
 *  removal) need the richest episode list: an addon that lists only AIRED
 *  episodes would otherwise make a still-airing show look finished (no
 *  later episode found → wrong "Series finale", and the series wrongly
 *  marked complete + dropped from Continue Watching). DetailView reaches
 *  the rich addon because it probes every addon and prefers videos; this
 *  mirrors that for the detection paths. Low-frequency only (once per
 *  episode finish); per-addon cache hits keep repeat calls cheap.
 *
 *  Same candidates as getMetaDetailFallback, including its id-prefix gate:
 *  without it this walk probed every meta addon for every id, which is the
 *  404 spam the gate exists to stop. */
export async function getRichestMetaDetail(
  addons: AddonEntry[],
  mediaType: string,
  id: string,
): Promise<MetaDetail | null> {
  let best: MetaDetail | null = null;
  let bestCount = -1;
  for (const a of electMetaAddons(addons, mediaType, id)) {
    const d = await getMetaDetail(a, mediaType, id);
    if (!d) continue;
    const count = Array.isArray(d.videos) ? d.videos.length : 0;
    if (count > bestCount) { best = d; bestCount = count; }
  }
  return best;
}

/** Synchronous peek for the richest cached detail (most videos) for an id
 *  across any addon — no network. The detection paths prefer this so they
 *  reuse the full episode list DetailView already loaded (which includes
 *  future-dated episodes) instead of a leaner cache entry. Returns null on
 *  miss. */
export function peekRichestCachedDetailById(id: string): MetaDetail | null {
  if (!id) return null;
  let best: MetaDetail | null = null;
  let bestCount = -1;
  for (const [k, v] of entriesById(id)) {
    if (!v.detail) continue;
    const mt = k.split("::")[1] ?? "";
    if (Date.now() - v.ts >= ttlFor(mt)) continue;
    const count = Array.isArray(v.detail.videos) ? v.detail.videos.length : 0;
    if (count > bestCount) { best = v.detail; bestCount = count; }
  }
  return best;
}

/** Every fresh cached detail for an id, one per addon (and media type) that
 *  answered. No network, the same freshness rule as the peeks above. For the
 *  airing check (useAiringStreamCheck.ts), which must see every addon's air
 *  dates: the addon whose date is late is the one that matters, and it need
 *  not be the richest answer. Bounded by the cache. */
export function peekCachedDetailsById(id: string): MetaDetail[] {
  if (!id) return [];
  const now = Date.now();
  const out: MetaDetail[] = [];
  for (const [k, v] of entriesById(id)) {
    if (!v.detail) continue;
    if (now - v.ts >= ttlFor(k.split("::")[1] ?? "")) continue;
    out.push(v.detail);
  }
  return out;
}

/** Every fresh cached `background` for an id, one row per cache entry that
 *  carries one: so one per addon that answered, or two when an addon answered
 *  under two media types. No network, and the same freshness rule as the
 *  peeks above. For the detail hero's backdrop picker, which offers each
 *  addon's art rather than only the richest answer's.
 *  Unordered; the caller sorts by its own addon order. Bounded by the cache
 *  itself (MAX_ENTRIES), so it needs no cap of its own. */
export function peekCachedBackgroundsById(id: string): { addonUrl: string; background: string }[] {
  if (!id) return [];
  const now = Date.now();
  const out: { addonUrl: string; background: string }[] = [];
  for (const [k, v] of entriesById(id)) {
    if (!v.detail?.background) continue;
    const parts = k.split("::");
    if (now - v.ts >= ttlFor(parts[1] ?? "")) continue;
    out.push({ addonUrl: parts[0] ?? "", background: v.detail.background });
  }
  return out;
}

/** Batch-peek the freshest non-stale poster for each id in `ids`. One
 *  pass over the cache regardless of how many ids are queried, so it's
 *  safe to call against a full library (~hundreds of items) per render
 *  without quadratic blowup. Returns a Map keyed by id; ids with no
 *  cached poster are simply absent. Used by App.tsx to swap in fresh
 *  RPDB-rewritten poster URLs for library items whose stored Stremio
 *  record carries a stale (revoked-key) URL — Stremio library records
 *  freeze the poster URL at insertion time; the cache layer has the
 *  current addon view. */
export function peekFreshestPostersByIds(ids: Iterable<string>): Map<string, string> {
  const wanted = ids instanceof Set ? ids : new Set(ids);
  if (wanted.size === 0) return new Map();
  const best = new Map<string, { ts: number; poster: string }>();
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (!entry.detail?.poster) continue;
    const parts = key.split("::");
    const mt = parts[1] ?? "";
    const id = parts[2] ?? "";
    if (!wanted.has(id)) continue;
    if (now - entry.ts >= ttlFor(mt)) continue;
    const prior = best.get(id);
    if (!prior || entry.ts > prior.ts) {
      best.set(id, { ts: entry.ts, poster: entry.detail.poster });
    }
  }
  const out = new Map<string, string>();
  for (const [id, v] of best) out.set(id, v.poster);
  return out;
}

/** Drop everything — useful as a last-resort cache buster. Wired to
 *  the Storage section in Settings via the `aura:meta-cache:v2`
 *  localStorage key, but also exposed here for "refresh metadata"
 *  actions that want to invalidate without touching localStorage. */
export function clearMetaCache(): void {
  cancelPersist(); // or the pending write puts back what is cleared here
  refillCache([]);
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
}
