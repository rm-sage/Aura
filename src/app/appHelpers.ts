// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Small pure helpers App.tsx uses (moved verbatim out of App.tsx).

import type { ActiveScrobbleTarget } from "../useScrobble";
import type { AddonEntry, LibraryItem } from "../types";
import { isAnimeMeta } from "../aiometadata";
import { loadAuraSettings } from "../auraSettings";
import { getManualWatchedState } from "../manualWatched";


/** Pick the first valid HTTPS image URL from a list - used to feed Discord
 *  RPC's `large_image` slot. Discord rejects non-HTTPS URLs (and the request
 *  fails silently in some clients), so we filter early. */
export function pickArt(...candidates: (string | null | undefined)[]): string | null {
  for (const c of candidates) {
    if (typeof c === "string" && /^https:\/\//i.test(c)) return c;
  }
  return null;
}

/** Robust anime check for the active playback target. Series episodes key
 *  their anime signals (id-prefix, genres, localStorage cache) at the SERIES
 *  ROOT - `target.id` is the EPISODE id (tt…:S:E) and never matches - so we
 *  resolve `series_id` and feed the library item's genres. Mirrors the
 *  stats-ticker detection; the single source of truth for "is the thing on
 *  screen anime", shared by the motion-interpolation gate and in-player UI. */
export function activeTargetIsAnime(
  target: ActiveScrobbleTarget,
  library: LibraryItem[],
): boolean {
  const recordId = target.series_id ?? target.id;
  const libItem = library.find((i) => i.id === recordId);
  const stateGenres = (libItem?.state ?? {}).genres;
  const genres = Array.isArray(stateGenres)
    ? stateGenres.filter((g): g is string => typeof g === "string")
    : undefined;
  return isAnimeMeta({
    media_type: target.media_type,
    id:         recordId,
    genres,
  });
}

/**
 * Shortest runtime Aura will accept as a real title.
 *
 * A debrid service or addon that fails to resolve does not always return an
 * HTTP error: TorBox and friends answer with a short MP4 that PLAYS PERFECTLY
 * and simply reads "REQUEST TIMED OUT" on screen. mpv sees an ordinary,
 * healthy ~30 s file, so nothing downstream knows anything went wrong.
 *
 * That matters because every completion gate in this file is expressed as a
 * RATIO of duration - "watched >= 80 %", "reached >= 90 %", "remaining <=
 * lead" - and a 30 s clip satisfies all of them trivially by running to its
 * own end. The observed symptom was an End-of-Season Spotlight offering the
 * next episode as though the episode that never played had been finished.
 *
 * So the floor is ABSOLUTE, not proportional. 120 s is not a new invention: it
 * is the bar PROGRESS_WARMUP_S, MEANINGFUL_WATCH_S and useScrobble's
 * START_WARMUP_S already apply, so a file whose entire duration is under it can
 * never produce a genuine WATCH by Aura's own existing definition. Letting it
 * produce a genuine COMPLETION was the inconsistency. Real episodes and films
 * are always longer; what is shorter is an error card, a sample file or a
 * placeholder, none of which the user watched.
 */
export const MIN_PLAUSIBLE_TITLE_S = 120;

/** True when the loaded file is too short to be the title it claims to be.
 *  A missing / zero duration means "not known yet", which is NOT short: never
 *  suppress on absent data, only on a positive reading below the floor. */
export function isImplausiblyShortStream(duration: number | null | undefined): boolean {
  return typeof duration === "number" && duration > 0 && duration < MIN_PLAUSIBLE_TITLE_S;
}

/** Whether two lists hold the same rows in the same order, every field
 *  counted (a library row's opaque `state` too). A refetch that brought back
 *  what is shown then keeps the old array, and nothing keyed on it re-runs. */
export function sameRows<T>(a: readonly T[], b: readonly T[]): boolean {
  return a === b || (a.length === b.length
    && a.every((row, i) => row === b[i] || JSON.stringify(row) === JSON.stringify(b[i])));
}

/** `list` with every entry at `url` replaced by `entry` (a manifest
 *  refresh's rebuild), in place and keeping `url` itself: it is the key
 *  the Settings provider lists and the Addons page rows hold. `null` when
 *  nothing changed, so a refresh that found the same manifest does not
 *  hand every `addons`-keyed effect a new array. */
export function withRefreshedAddon(
  list: readonly AddonEntry[],
  url: string,
  entry: AddonEntry,
): AddonEntry[] | null {
  let changed = false;
  const next = list.map((a) => {
    if (a.url !== url) return a;
    const fresh: AddonEntry = { ...entry, url };
    if (JSON.stringify(fresh) === JSON.stringify(a)) return a;
    changed = true;
    return fresh;
  });
  return changed ? next : null;
}

/** `current` put back in `order`'s order: an entry `order` lists takes its
 *  place from it, and one it does not (added since) trails in its own
 *  order. Undoes a failed drag without undoing what happened meanwhile, so
 *  an addon removed while the reorder waited stays removed. */
export function withOrderOf(current: readonly AddonEntry[], order: readonly AddonEntry[]): AddonEntry[] {
  const rank = new Map(order.map((a, i) => [a.url, i] as const));
  const at = (a: AddonEntry) => rank.get(a.url) ?? order.length;
  return [...current].sort((a, b) => at(a) - at(b));
}

/** Auto-remove's re-check, for after any wait: that kind's toggle is still on and
 *  the title still counts as watched. `trusted`: the caller confirmed a movie's
 *  completion from the final playhead, so its stored ratio need not agree. */
export function autoRemoveStillWanted(item: LibraryItem, trusted: boolean): boolean {
  const s = loadAuraSettings();
  const mt = (item.media_type ?? "").toLowerCase();
  if (mt === "series" || mt === "anime") {
    // Series completion is a persistent local flag either way, so this re-check
    // is reliable regardless of `trusted`.
    return s.libraryAutoRemoveWatchedSeries && getManualWatchedState(item.id) === "watched";
  }
  if (!s.libraryAutoRemoveWatchedMovies) return false;
  const off = typeof item.state?.timeOffset === "number" ? item.state.timeOffset : 0;
  const dur = typeof item.state?.duration === "number" ? item.state.duration : 0;
  return trusted || getManualWatchedState(item.id) === "watched" || (dur > 0 && off / dur >= 0.9);
}

/** The old "View All" catalog deep-view target (App's `activeCatalog`, which
 *  nothing sets any more; see the note at its state in App.tsx). */
export type CatalogTarget = {
  addonUrl:    string;
  addonName:   string;
  mediaType:   string;
  catalogId:   string;
  catalogName: string;
};
