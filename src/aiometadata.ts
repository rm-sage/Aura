// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useSyncExternalStore } from "react";
import type { AddonEntry, MetaPreview, LibraryItem } from "./types";
import { addonHints } from "./addonHints";

// ---------------------------------------------------------------------------
// AIOMetadata helpers
//
// Stremio + AIOMetadata addons expose `type` strings that don't always read
// well in UI: "movie" → "Movies", "series" → "Series", "anime" → "Anime",
// "channels"/"tv" → "Channels", etc.
//
// `typeLabel(t)` produces the title-case suffix; `withTypeSuffix(name, t)`
// appends it to a catalog name with a space (no hyphens), e.g.
// "Trending Movies", "New Anime", "Top Rated Series".
// ---------------------------------------------------------------------------

const TYPE_LABELS: Record<string, string> = {
  movie:    "Movies",
  movies:   "Movies",
  series:   "Series",
  show:     "Series",
  tv:       "Channels",
  channel:  "Channels",
  channels: "Channels",
  anime:    "Anime",
  manga:    "Manga",
  music:    "Music",
  podcast:  "Podcasts",
  book:     "Books",
  game:     "Games",
  other:    "Other",
};

export function typeLabel(rawType: string): string {
  const key = (rawType ?? "").toLowerCase().trim();
  // Own keys only: an addon-supplied "__proto__" or "constructor" must not reach
  // Object.prototype (rendering that as a React child throws).
  if (Object.prototype.hasOwnProperty.call(TYPE_LABELS, key)) return TYPE_LABELS[key];
  // Fallback: title-case the raw type
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : "Other";
}

/**
 * Append a content-type suffix to a row title without a hyphen.
 *
 *   withTypeSuffix("Trending", "movie")          → "Trending Movies"
 *   withTypeSuffix("Top - Series", "series")     → "Top - Series" (already includes label)
 *   withTypeSuffix("Anime Catalog", "anime")     → "Anime Catalog"  (avoids dup)
 */
export function withTypeSuffix(name: string, rawType: string): string {
  const label = typeLabel(rawType);
  if (!label) return name;
  // Don't double-tag if the catalog name already ends with (or contains) the label.
  // The label can be an addon's raw type ("c++", "("): escape it, and use
  // lookarounds because \b cannot follow a non-word character.
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?<!\\w)${escaped}(?!\\w)`, "i").test(name)) return name;
  return `${name} ${label}`;
}

// ---------------------------------------------------------------------------
// isAnime — used to pick anime-specific defaults (audio/subs language)
// AND to gate the anime-only external-source list (AniList / MAL / Kitsu).
//
// Heuristics, in order of strength:
//   1. media_type === "anime"
//   2. id begins with "kitsu:" / "anilist:" / "mal:" / "anidb:" — common
//      AIOMetadata addon prefixes
//   3. genres includes "Anime" (case-insensitive). Many anime are
//      surfaced from catalogs that tag their media_type as "series" or
//      "movie" but stamp the "Anime" genre — without this branch we'd
//      mis-classify them as live-action and offer IMDb / RT / Letterboxd
//      menu options that have no useful results.
//   4. localStorage anime-id cache (populated once DetailView resolves
//      meta detail for an item with the Anime genre). Backfills the gap
//      for items already in the library that pre-date Aura writing
//      genres into state — without it, an IMDb-id'd Frieren entry whose
//      catalog meta has been stripped down to the Stremio library
//      record can't tell us it's anime, so the right-click menu would
//      keep offering live-action sources.
// ---------------------------------------------------------------------------

const ANIME_ID_PREFIXES = ["kitsu:", "anilist:", "mal:", "anidb:"];
const ANIME_CACHE_KEY = "aura:anime-id-cache:v1";

/** Cap on the persisted anime-id set. Only ids that are not anime by prefix
 *  (mostly IMDb tt ids) are ever stamped, so this is generous for a real
 *  library and still bounds the blob (about 15 bytes an id, ~75 KB at the
 *  cap). Eviction is oldest first: a Set keeps insertion order, the blob is
 *  stored in that order, and a hit re-inserts its id to refresh it. */
const ANIME_CACHE_MAX = 5000;

let _animeCache: Set<string> | null = null;

/** Drop the oldest ids until the set is within the cap. Returns whether any
 *  id was dropped. */
function trimAnimeCache(cache: Set<string>): boolean {
  if (cache.size <= ANIME_CACHE_MAX) return false;
  let excess = cache.size - ANIME_CACHE_MAX;
  for (const id of cache) {
    if (excess <= 0) break;
    cache.delete(id);
    excess -= 1;
  }
  return true;
}

function loadAnimeCache(): Set<string> {
  if (_animeCache) return _animeCache;
  try {
    const raw = localStorage.getItem(ANIME_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        _animeCache = new Set(parsed.filter((s): s is string => typeof s === "string"));
        // A blob written before the cap existed is trimmed once, here.
        if (trimAnimeCache(_animeCache)) saveAnimeCache();
        return _animeCache;
      }
    }
  } catch { /* corrupted: fall through to empty */ }
  _animeCache = new Set();
  return _animeCache;
}

function saveAnimeCache(): void {
  if (!_animeCache) return;
  trimAnimeCache(_animeCache);
  try {
    localStorage.setItem(ANIME_CACHE_KEY, JSON.stringify([..._animeCache]));
  } catch { /* quota exceeded: non-fatal */ }
}

// Reactive version so views classifying by the anime cache (Library's
// Series/Anime split) re-render when a background meta warm marks NEW ids.
// Mirrors manualWatched.ts's subscribe/version pattern.
let animeCacheVersion = 0;
const animeCacheListeners = new Set<() => void>();
function bumpAnimeCache(): void {
  animeCacheVersion += 1;
  for (const fn of animeCacheListeners) fn();
}
function subscribeAnimeCache(cb: () => void): () => void {
  animeCacheListeners.add(cb);
  return () => { animeCacheListeners.delete(cb); };
}
/** Subscribe a component to anime-cache mutations. Re-renders when a new id is
 *  marked anime (e.g. the Library background warm resolving IMDb-id'd anime). */
export function useAnimeCacheVersion(): number {
  return useSyncExternalStore(subscribeAnimeCache, () => animeCacheVersion);
}

/** Stamp an id as anime in the persistent cache. Called by DetailView /
 *  Calendar / anywhere meta detail resolves with the Anime genre, so
 *  the next time a CW card or library entry references this id we can
 *  classify it correctly without needing a fresh meta fetch. */
export function markAnimeId(id: string): void {
  markAnimeIds([id]);
}

/** Stamp many ids at once (an import): the set is written to storage and the
 *  subscribers are told ONCE, and only when at least one id was new. Marking
 *  ids one at a time re-serializes the whole growing set for every id. */
export function markAnimeIds(ids: Iterable<string>): void {
  const cache = loadAnimeCache();
  let added = false;
  for (const id of ids) {
    if (!id) continue;
    if (cache.has(id)) {
      // Refresh recency in memory only (no write for a hit): the new order
      // reaches storage with the next write that adds an id.
      cache.delete(id);
      cache.add(id);
      continue;
    }
    cache.add(id);
    added = true;
  }
  if (!added) return;
  saveAnimeCache();
  bumpAnimeCache();
}

/** Inverse: stamp as definitively NOT anime so we don't keep checking
 *  for live-action items the user has visited. */
export function markNotAnimeId(_id: string): void {
  // Intentional no-op: we never want to convert a true → false in the
  // cache because catalog metadata is sometimes incomplete (genres
  // missing on first response, present on a re-fetch). A false negative
  // here just means we miss the anime-only menu once; a false positive
  // from clearing the cache would leak across many sessions.
}

export function isAnimeMeta(
  meta: {
    media_type: string;
    id: string;
    genres?: string[] | null;
    /** AIOMetadata's `originalLanguage` field (ISO 639-1). Optional —
     *  callers that don't have a MetaDetail may omit. */
    original_language?: string | null;
    /** AIOMetadata's `productionCountries` (ISO 3166-1 alpha-2 codes). */
    production_countries?: string[] | null;
  }
): boolean {
  if ((meta.media_type ?? "").toLowerCase() === "anime") return true;
  const id = (meta.id ?? "").toLowerCase();
  if (ANIME_ID_PREFIXES.some((p) => id.startsWith(p))) return true;
  const genres = meta.genres;
  if (Array.isArray(genres)) {
    for (const g of genres) {
      if (typeof g !== "string") continue;
      const trimmed = g.trim();
      if (/^anime$/i.test(trimmed)) return true;
      // Many addons (AIOMetadata included) tag anime under the canonical
      // Stremio "Animation" genre, not "Anime" — that's the umbrella
      // genre the spec inherits from TMDB. We treat Animation as anime
      // ONLY when the media_type is series-shaped: Western animated
      // films (Pixar, Dreamworks, Disney) skip into this branch as
      // movies and would mis-classify, but the vast majority of
      // animated SERIES on the user's installed addons IS anime.
      // Imperfect, but the alternative is missing every IMDb-id'd
      // anime in catalogs / search / library.
      if (/^animation$/i.test(trimmed)) {
        const t = (meta.media_type ?? "").toLowerCase();
        if (t === "series" || t === "anime") return true;
      }
    }
  }
  // Localised fallback — IMDb-id'd anime films (Chainsaw Man, Jujutsu
  // Kaisen, Cosmic Princess Kaguya) routinely lack mal/kitsu/anidb
  // anchors AND the catalog response sometimes doesn't surface their
  // "Animation" genre. AIOMetadata's `originalLanguage` + `productionCountries`
  // pair (ja + JP) is a reliable proxy: virtually every Japanese-
  // language Japanese-produced theatrical title in the addon ecosystem
  // is anime in practice, because live-action JP films barely register
  // on the IMDb-id'd catalogs. False-positive risk is non-zero (some
  // live-action JP films do exist on TMDB) but the cosmetic mis-tag
  // is preferable to systematically missing every anime film.
  const ol = (meta.original_language ?? "").toLowerCase();
  const pcs = meta.production_countries ?? [];
  if (ol === "ja" && pcs.some((c) => (c ?? "").toUpperCase() === "JP")) {
    return true;
  }
  // Last-resort fallback: the localStorage cache populated by
  // DetailView whenever it resolves a meta detail with the Anime
  // genre. Covers items in the library whose catalog metadata has
  // been stripped down to the Stremio library record (no genres).
  if (meta.id && loadAnimeCache().has(meta.id)) return true;
  return false;
}

export function isAnimePreview(p: MetaPreview): boolean {
  return isAnimeMeta(p);
}

export function isAnimeLibraryItem(i: LibraryItem): boolean {
  return isAnimeMeta(i);
}

// ---------------------------------------------------------------------------
// AIOMetadata addon detection.
//
// For FIELD-SCOPED calls addressed at AIOMetadata specifically, never for
// deciding who answers meta (that is addonElection.ts, by addon order).
// AIOMetadata can be installed on its own or WRAPPED inside AIOStreams, which
// re-serves its catalogs and metas unchanged under AIOStreams' own manifest id,
// name and URL. Its data then arrives through the normal meta election; only
// AIOMetadata's non-Stremio routes need it located, and only the CW cards'
// landscape art uses one (`findLandscapeArtAddon`).
// ---------------------------------------------------------------------------

/** AIOMetadata's upstream manifest id, from its manifest.json. Current
 *  builds (upstream and the rm-sage fork alike) actually serve the package
 *  name "aio-metadata" on a configured manifest and "com.aio.metadata" on the
 *  unconfigured one, so every id goes through `AIOMETADATA_MANIFEST_IDS`. */
export const AIOMETADATA_MANIFEST_ID = "com.aiometadata";
const AIOMETADATA_MANIFEST_IDS = new Set([AIOMETADATA_MANIFEST_ID, "aio-metadata", "com.aio.metadata"]);

const AIO_NAME_RE = /aio[\s-]?metadata/i;

/** THE AIOMetadata identity test; there is no other. Either signal is
 *  enough, because each misses a real case on its own:
 *   - the manifest id survives a renamed or re-hosted instance, but a fork
 *     ships its own ("AIOMetadata (Sage's Fork)" declares "aio-metadata")
 *     and a legacy addons.json entry has none at all;
 *   - the name / URL match covers both of those, but not a renamed
 *     instance on a neutral host. */
export function isAIOMetadataAddon(a: AddonEntry): boolean {
  return AIOMETADATA_MANIFEST_IDS.has(a.manifest_id ?? "")
    || AIO_NAME_RE.test(a.name ?? "")
    || AIO_NAME_RE.test(a.url ?? "");
}

/** AIOMetadata's catalog types. No other addon in the ecosystem serves
 *  "anime.series" / "anime.movie", so a META addon whose catalogs include one
 *  is re-serving AIOMetadata (AIOStreams wrapping it, a wrapper that does not
 *  declare `wrappedAddons`). A heuristic: for wording and labels only. */
const AIOMETADATA_TYPES = ["anime.series", "anime.movie"];

function isAIOMetadataIdentity(manifestId: string, name: string): boolean {
  return AIOMETADATA_MANIFEST_IDS.has(manifestId) || AIO_NAME_RE.test(name);
}

/** The addon re-serves an AIOMetadata instance (AIOStreams wrapping it):
 *  declared in its manifest's `behaviorHints.wrappedAddons` (the live
 *  manifest's, `addonHints.ts`, else the entry's own), else inferred from
 *  AIOMetadata's own catalog types. Not for calling AIOMetadata's routes
 *  through it (see `findLandscapeArtAddon`). */
export function wrapsAIOMetadata(a: AddonEntry): boolean {
  if (isAIOMetadataAddon(a)) return false;
  const wrapped = addonHints(a.url)?.wrapped ?? a.wrapped ?? [];
  if (wrapped.some((w) => isAIOMetadataIdentity(w.manifest_id, w.name))) return true;
  return (a.resources ?? []).includes("meta")
    && (a.types ?? []).some((t) => AIOMETADATA_TYPES.includes(t.toLowerCase()));
}

/** AIOMetadata's data reaches Aura, installed on its own or wrapped. */
export function hasAIOMetadata(addons: readonly AddonEntry[]): boolean {
  return addons.some((a) => isAIOMetadataAddon(a) || wrapsAIOMetadata(a));
}

/** Who answers AIOMetadata's Continue Watching art route
 *  (`{base}/api/art/landscape/...`): an AIOMetadata installed on its own, else
 *  an addon whose manifest declares it serves the route
 *  (`behaviorHints.landscapeArt`, AIOStreams forwarding it to the AIOMetadata
 *  it wraps). Null when neither exists; the card then keeps the item's own
 *  background. */
export function findLandscapeArtAddon(addons: readonly AddonEntry[]): AddonEntry | null {
  return addons.find(isAIOMetadataAddon)
    ?? addons.find((a) => (addonHints(a.url)?.landscape_art ?? a.landscape_art) === true)
    ?? null;
}
