// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { FilterMenu, applyFilters, DEFAULT_FILTERS, type FilterState } from "./FilterBar";
import { useRowWindow } from "./useRowWindow";
import { invoke } from "@tauri-apps/api/core";
import type { MetaPreview, LibraryItem, AddonEntry, VideoEntry, MetaDetail } from "./types";
import { isVideoAired } from "./types";
import { useAiredCount } from "./app/libraryReads";
import ImageLoader from "./ImageLoader";
import { useLibraryProgress, episodeIsBeforeResume } from "./LibraryContext";
import WatchedBadge, { useWatchedVariant, WatchedBadgeStatic } from "./WatchedBadge";
import { getManualWatchedState, useManualWatchedVersion } from "./manualWatched";
import { isSkipped, useSkipMarksVersion } from "./skipMarks";
import { getMetaDetailFallback, peekMetaDetailFallback, useCanonicalReleaseYear } from "./metaCache";
import { closeHoverNow } from "./catalogHoverStore";
import { useHoverCardActivation } from "./useHoverCardActivation";
import { getReleaseSignal, useReleaseSignalsVersion } from "./releaseSignalStore";
import { formatCountdown, formatTargetDate, nextAiringEpisode, useAvailableEarlyVersion, useCountdownNow } from "./releaseCountdown";
import { cloudNextIsOut, releasedMs } from "./availableEarly";
import { isLandscapeArtPending, useLandscapeArt, LANDSCAPE_CARD_WIDTH } from "./landscapeArt";
import { findLandscapeArtAddon, isAnimeMeta } from "./aiometadata";
import { useAddonHints } from "./addonHints";
import { shrinkPoster } from "./posterSize";
import { BarTooltip, episodeTag, formatProgressPct, type BarTip } from "./progressBar";
import { loadAuraSettings } from "./auraSettings";
import { bleedTitleRef } from "./bleedTint";
import {
  arcArtFor, arcsKnownUnavailable, fetchStoryArcs, loadArcMode, storyArcsAvailable,
} from "./storyArcs";

/** Per-catalog cache for the View-all popup. Keyed by
 *  `${addonUrl}|${type}|${id}`. Persists across DiscoveryRow remounts
 *  (e.g. settings tick re-bootstrapping the home rows) so a user who
 *  has already loaded a row's full list doesn't re-trigger pagination
 *  on subsequent clicks. Module-level Map, bounded to a small LRU (~16
 *  catalogs) at the write site below — each entry holds up to ~100
 *  MetaPreview objects, so an unbounded session map was a slow heap leak. */
const catalogPaginationCache = new Map<string, MetaPreview[]>();
/** Max items the View-all popup paginates to, mirroring the user's
 *  spec ("up to 100 per catalog"). */
const VIEW_ALL_TARGET = 100;

// ---------------------------------------------------------------------------
// Cinema rows.
//
// DiscoveryRow uses a 10-column CSS Grid: exactly 10 cells per row regardless
// of viewport. `HOME_VISIBLE - 1` catalog items + 1 "View All" card = a clean
// 10-cell row. CardCount > 10 is impossible by construction.
//
// ContinueWatchingRow is ONE row of `--cw-cols` 16:9 cards (8 ultrawide, 6
// under 2400 px: 10 per row would each be tiny on 1080p); anything past that
// is reached through the row's "View all" popup, never a scroll or a second
// row. Every in-progress title is shown and counted: a title with no art at
// all (no landscape, background or poster, or an image that fails) gets the
// `.aura-cw-noart` tile (its name on a themed gradient), never dropped.
// ---------------------------------------------------------------------------

/** Discovery rows render exactly this many cells per row (9 items + ViewAll). */
export const HOME_VISIBLE = 10;
/** Continue Watching renders this many cells per row: `--cw-cols` in App.css,
 *  8 by default (ultrawide) and 6 at or under `CW_NARROW_QUERY`. The two must
 *  stay in step with the CSS. Capped at 8 because 16:9 thumbnails get
 *  illegibly small past that on 1080p. */
const CONTINUE_VISIBLE = 8;
const CONTINUE_VISIBLE_NARROW = 6;
/** The App.css breakpoint that drops `--cw-cols` to 6 (the same query). */
const CW_NARROW_QUERY = "(max-width: 2400px)";

/** True while the viewport is at or under CW_NARROW_QUERY. One MediaQueryList
 *  for the module; a change event re-renders the CW row only. */
let cwNarrowMql: MediaQueryList | null = null;
function cwNarrowList(): MediaQueryList | null {
  if (!cwNarrowMql && typeof window !== "undefined" && window.matchMedia) {
    cwNarrowMql = window.matchMedia(CW_NARROW_QUERY);
  }
  return cwNarrowMql;
}
function subscribeCwNarrow(cb: () => void): () => void {
  const mql = cwNarrowList();
  if (!mql) return () => {};
  mql.addEventListener("change", cb);
  return () => mql.removeEventListener("change", cb);
}
/** How many cards the Continue Watching row mounts at this window width. */
export function useCwColumns(): number {
  const narrow = useSyncExternalStore(subscribeCwNarrow, () => cwNarrowList()?.matches ?? false);
  return narrow ? CONTINUE_VISIBLE_NARROW : CONTINUE_VISIBLE;
}

// ---------------------------------------------------------------------------
// Continue Watching — 16:9 backdrop cards with progress bar.
// Filters out items lacking a 16:9 background.
// ---------------------------------------------------------------------------

// libraryNormalize() in App's loadLibrary already collapses episode-level
// rows into series-rooted entries — `item.id` here is canonical.
//
// Genres are pulled out of `state.genres` when present — Aura now writes
// them on every library_put (libraryActions.buildChange /
// libraryWriteProgress) so the anime gate downstream (right-click menus,
// audio language defaults) keeps working even after the meta has been
// stripped down to the Stremio library record. Historical entries
// without state.genres pick them up the next time the user plays / re-
// adds them.
function libraryItemToMeta(item: LibraryItem): MetaPreview {
  const stateGenres = (item.state ?? {}).genres;
  const genres = Array.isArray(stateGenres)
    ? stateGenres.filter((g): g is string => typeof g === "string")
    : [];
  return {
    id:           item.id,
    name:         item.name,
    media_type:   item.media_type,
    poster:       item.poster,
    background:   item.background,
    fanart:       null,
    backdrop:     null,
    logo:         item.logo,
    release_info: item.year,
    description:  null,
    imdb_rating:  null,
    genres,
  };
}

export interface ContinueWatchingCardProps {
  item: LibraryItem;
  onSelect?: (meta: MetaPreview) => void;
  /** Required for the segmented per-season progress bar — CW card
   *  fetches its meta detail via the addon list to know how many
   *  episodes the current season has. */
  addons?: AddonEntry[];
  /** Which context-menu the right-click fires (App reads `source`): "cw"
   *  offers "Remove from Continue Watching" (the CW row default); "library"
   *  falls through to the normal library menu. Reused by the Airing page,
   *  whose items aren't necessarily CW entries. */
  contextSource?: "cw" | "library";
  /** Extra badge pinned to the card's top-right, INSIDE the scaling element so
   *  it grows with the card on hover exactly like the SxxEyy badge does. The
   *  Airing page's "N behind" pill used to be a sibling of the card, which left
   *  it sitting still while the artwork lifted underneath it. */
  overlayBadge?: ReactNode;
  /** The card sits in the View-all popup (menu-tier glass): keep the year
   *  line's height when the title has no year, so every card is one height
   *  (the popup's row window measures one card for the stride of every row),
   *  and lift the year to white 0.55, the floor for text on glass. */
  inPopup?: boolean;
}

// ---------------------------------------------------------------------------
// SegmentedSeasonBar: for series / anime CW cards. Renders one segment
// per episode in the resume episode's season, in the SAME tokens as the
// detail page's Your Progress bar (DetailView.tsx SEG_CLASS):
//   • purple-400: skipped
//   • emerald: watched (manual mark OR position-implied)
//   • amber: currently watching (state.video_id resume hint)
//   • white/70: aired, not watched (available now)
//   • white/15: not yet aired
// The tints alone say what has aired (round 12, the user's call): the old
// latest-aired caret above the bar is gone (it clipped into the countdown
// pill), as on the detail bar, which never had one.
//
// The "position-implied" rule: episodes earlier in the season than the
// resume episode are treated as watched. Stremio doesn't track per-
// episode timestamps in cloud library — this is the best signal we
// have without forcing the user to manually mark every episode.
// Manual marks always win, in either direction.
// ---------------------------------------------------------------------------

/** Past this episode count the per-episode segments become slivers
 *  too thin to visually parse — at 50 eps on a typical CW tile each
 *  segment renders at ~3-4 px wide, and the gap-between-segments
 *  eats most of that. Switch to a continuous gradient bar at this
 *  threshold; everything below remains segmented since each segment
 *  is wide enough to communicate per-episode state cleanly. */
const SEGMENTED_BAR_EPISODE_CAP = 50;

function SegmentedSeasonBar({
  episodes, currentId, resumeActive,
}: {
  episodes: VideoEntry[];
  currentId: string | null;
  /** Only paint the amber "you are here" marker when the item has a genuine
   *  saved resume position (started, not finished, not advanced past). A
   *  freshly-advanced next-up episode renders as "available" instead. */
  resumeActive: boolean;
}) {
  // Subscribe to manual-watched changes so the bar repaints
  // immediately when the user toggles a per-episode mark from the
  // EpisodeRow context menu. useSyncExternalStore (via the
  // useManualWatchedVersion helper) deduplicates the subscription
  // bookkeeping vs. the previous useState+useEffect+tick combo,
  // which mattered when 50 CW cards each carried their own bar.
  void useManualWatchedVersion();
  // Skip annotations live in their own store and fire their own event, so the
  // bar subscribes to both or a skip would not repaint until something else did.
  void useSkipMarksVersion();
  const airedCount = useAiredCount(episodes);
  // Single mousemove-driven tooltip (4b) — one element per bar, not one per
  // segment, so a row of 50 CW cards doesn't mount thousands of wrappers.
  const [tip, setTip] = useState<BarTip | null>(null);

  if (episodes.length === 0) return null;

  // Beyond the segment-count cap, hand off to the continuous bar.
  // Avoids visual mush from 60+ slivers on long-runners (One Piece,
  // Naruto, Detective Conan).
  //
  // Count AIRED episodes only — a show like Frieren (38 aired,
  // 14 still on the schedule) would otherwise flip to the gradient
  // long-runner mode when the total crosses 50, even though the
  // user can only act on the 38 aired ones. The segmented bar
  // stays comfortable up to 50 segments; we want the pivot to
  // happen on a real airing show that's actually past that, not on
  // a future-content roll-up.
  if (airedCount > SEGMENTED_BAR_EPISODE_CAP) {
    return <ContinuousProgressBar episodes={episodes} currentId={currentId} resumeActive={resumeActive} />;
  }

  const currentIdx = currentId
    ? episodes.findIndex((v) => v.id === currentId)
    : -1;

  // Rightmost explicitly-watched episode. Any "in-progress" mark BEFORE
  // this index is treated as stale and rendered as implied-watched — the
  // user has clearly progressed past it. Without this heuristic, mid-
  // season episodes whose auto-bump-to-watched was skipped (app crash
  // mid-flush, out-of-order viewing where the missed episode kept the
  // "in-progress" set on it by the prior episode's advance, legacy
  // auto-advance behaviour) render as amber dots inside a green run,
  // which surprised users who consider the show fully watched up to the
  // resume point. The fix is rendering-only: localStorage state is
  // untouched, so a user who genuinely skipped an episode and wants the
  // marker back can re-mark it explicitly.
  let lastWatchedIdx = -1;
  for (let i = episodes.length - 1; i >= 0; i -= 1) {
    if (getManualWatchedState(episodes[i].id) === "watched") {
      lastWatchedIdx = i;
      break;
    }
  }
  const impliedThroughIdx = Math.max(currentIdx, lastWatchedIdx);

  // Inset the bar from each side by the card's corner radius (rounded-xl
  // = 12 px). Without this, the leftmost and rightmost segments get
  // visually swallowed by the parent's curved corner — for a season
  // with many episodes (segments only ~6-10 px wide), the first/last
  // segment ends up rendering as a sliver or disappearing entirely.
  // The 8 px inset is enough to clear the curvature on a 5 px-tall
  // bar without leaving an obvious gap.
  //
  // Aired-but-unwatched segments are tinted brighter than not-yet-aired ones,
  // so "available to watch now" reads at a glance with no marker.

  // Tooltip label for the segment under the cursor (4b). State-driven so the
  // user learns what each colour means. Mirrors the segment colour branches
  // below so the words match the colour.
  const segLabel = (ep: VideoEntry, i: number): string => {
    const sxe = episodeTag(ep.season, ep.episode);
    const manual = getManualWatchedState(ep.id);
    let state: string;
    // Skipped is checked first: it IS a watched mark plus an annotation, so
    // testing watched first would always shadow it.
    if (isSkipped(ep.id)) state = "Skipped";
    else if (manual === "watched" || i < impliedThroughIdx) state = "Watched";
    else if ((manual === "in-progress" || (i === currentIdx && resumeActive)) && i >= lastWatchedIdx) state = "In progress";
    else if (isVideoAired(ep)) state = "Available now";
    else state = "Not yet aired";
    return `${sxe} · ${state}`;
  };

  // A glass track (round 9): the segments sit in a real-frost pill, lit as a
  // rim-only light surface. The pill takes the hover (a bigger target than
  // the 5 px bar); the fraction is still read off the bar itself.
  // Round 12 performance: on a Continue Watching card only the bezel takes the
  // cursor light; the track, the SxxEyy badge and the countdown keep their idle
  // rim but opt out (`data-glass-glint="off"`). Each lit one repainted its card
  // on every light frame (Home, pointer over the CW row: 184 to 215 fps at
  // 2575 x 1038, 203 to 234 moving slowly at 1600 x 900).
  const lastIdx = episodes.length - 1;
  return (
    <div
      className="aura-frost aura-frost-track"
      data-glass-light="rim" data-glass-glint="off"
      onMouseMove={(e) => {
        const bar = e.currentTarget.firstElementChild as HTMLElement | null;
        const r = (bar ?? e.currentTarget).getBoundingClientRect();
        const frac = Math.max(0, Math.min(0.9999, (e.clientX - r.left) / r.width));
        const idx = Math.min(episodes.length - 1, Math.floor(frac * episodes.length));
        setTip({ x: e.clientX, y: e.currentTarget.getBoundingClientRect().top, text: segLabel(episodes[idx], idx) });
      }}
      onMouseLeave={() => setTip(null)}
    >
      <div className="aura-frost-bar flex gap-[1.5px]">
      {episodes.map((ep, i) => {
        const manual = getManualWatchedState(ep.id);
        let cls: string;
        if (isSkipped(ep.id)) {
          // Purple, and BEFORE the watched branch, since a skip is a watched
          // mark plus an annotation and would otherwise always read green.
          cls = "bg-purple-400";
        } else if (manual === "watched") {
          cls = "bg-emerald-400";
        } else if ((manual === "in-progress" || (i === currentIdx && resumeActive)) && i >= lastWatchedIdx) {
          // Genuine current position — there IS a saved resume on this exact
          // episode (resumeActive), and no later episode has been watched past
          // it, so the amber "you are here" marker is meaningful. A next-up
          // episode we advanced to but never started falls through to
          // "available" below instead.
          cls = "bg-amber-400";
        } else if (i < impliedThroughIdx) {
          // Implied-watched (earlier in season): the detail bar's watched
          // tint exactly, so one show reads the same on both bars.
          cls = "bg-emerald-400";
        } else if (isVideoAired(ep)) {
          cls = "bg-white/70"; // aired but unwatched: available to watch now
        } else {
          cls = "bg-white/15"; // not yet aired
        }
        // Rounded ends on the first and last segment only.
        const ends = `${i === 0 ? " rounded-l-full" : ""}${i === lastIdx ? " rounded-r-full" : ""}`;
        return <div key={ep.id} className={`flex-1 h-full ${cls}${ends}`} />;
      })}
      </div>
      <BarTooltip tip={tip} />
    </div>
  );
}

/** Long-runner alternative to SegmentedSeasonBar. Renders one continuous
 *  bar with a green-to-amber gradient ending at the in-progress
 *  episode's position. Watched-only ranges (no current in-progress) get
 *  a solid green fill; the gradient is only painted when there's a real
 *  "you are here" position to mark. The unwatched remainder takes the
 *  segmented version's tints: white/70 up to the last aired episode,
 *  white/15 past it, so the visual language stays consistent.
 *
 *  Position math walks the episode list once to find the rightmost
 *  "engaged" episode (watched / in-progress / implied-watched). The
 *  gradient's amber tip sits at the in-progress episode's right edge
 *  when one exists — that's the "yellow at the end of the green bar"
 *  the user asked for. */
function ContinuousProgressBar({
  episodes, currentId, resumeActive,
}: {
  episodes: VideoEntry[];
  currentId: string | null;
  /** Gate the amber "in-progress" gradient tip on a genuine saved resume
   *  position (see SegmentedSeasonBar). */
  resumeActive: boolean;
}) {
  void useManualWatchedVersion();
  // Skip annotations live in their own store and fire their own event, so the
  // bar subscribes to both or a skip would not repaint until something else did.
  void useSkipMarksVersion();
  // This bar has no segments to point at, so its hover answers the question the
  // shape itself raises ("how much is left?") rather than naming one episode.
  // The wording mirrors the detail page's Your Progress line, but the SCOPE
  // does not: this bar covers the resume episode's SEASON, while the detail
  // page counts the whole series. Same sentence, different denominator.
  const [tip, setTip] = useState<BarTip | null>(null);
  if (episodes.length === 0) return null;
  const total = episodes.length;
  const currentIdx = currentId
    ? episodes.findIndex((v) => v.id === currentId)
    : -1;

  // Rightmost explicitly-watched episode. Drives the "stuck in-progress"
  // suppression below — see SegmentedSeasonBar for the full rationale.
  let lastWatchedIdx = -1;
  for (let i = total - 1; i >= 0; i -= 1) {
    if (getManualWatchedState(episodes[i].id) === "watched") {
      lastWatchedIdx = i;
      break;
    }
  }

  // Walk forward — for each episode, count it as "engaged" when it's
  // manually watched, manually in-progress, OR earlier than the
  // current-resume index (implied watched, mirrors the segmented
  // bar's tinted-emerald slot). engagedThroughIdx tracks the
  // rightmost engaged episode; the bar fills up to (idx + 1) / total.
  let engagedThroughIdx = -1;
  for (let i = 0; i < total; i += 1) {
    const manual = getManualWatchedState(episodes[i].id);
    const engaged =
      manual === "watched"
      || manual === "in-progress"
      || (currentIdx >= 0 && i <= currentIdx);
    if (engaged) engagedThroughIdx = i;
  }
  // The aired range, as a tint (round 12; the latest-aired caret is gone): the
  // track is the not-yet-aired white/15, the part up to the last aired episode
  // the detail bar's "available" white/70, and the fill paints over both. One
  // reverse walk, stopping at the first aired episode from the end.
  let lastAiredIdx = -1;
  for (let i = total - 1; i >= 0; i -= 1) {
    if (isVideoAired(episodes[i])) { lastAiredIdx = i; break; }
  }
  const airedPct = ((lastAiredIdx + 1) / total) * 100;
  const airedLayer = airedPct > 0
    ? <div aria-hidden className="absolute inset-y-0 left-0 bg-white/70" style={{ width: `${airedPct}%` }} />
    : null;

  if (engagedThroughIdx < 0) {
    // Nothing engaged yet: the tinted track only, so the bar height stays
    // consistent with the segmented version.
    return (
      <div className="aura-frost aura-frost-track" data-glass-light="rim" data-glass-glint="off">
        <div className="aura-frost-bar">
          <div className="absolute inset-0 rounded-full overflow-hidden bg-white/15">{airedLayer}</div>
        </div>
      </div>
    );
  }

  // Fill width in percent — round to one decimal to avoid sub-pixel
  // jitter on resize while still tracking per-episode granularity on
  // shows up to ~1000 eps.
  const fillPct = Math.min(100, ((engagedThroughIdx + 1) / total) * 100);
  // Gradient stop where amber begins. The amber band represents
  // "in-progress" and sits at the rightmost ~12% of the green fill —
  // enough to read as a distinct yellow tip without looking like a
  // separate segment. When there's no in-progress (every engaged
  // episode is manually watched, no resume position), use a flat
  // green so the bar reads "fully consumed" rather than "still
  // watching".
  // Only consider an in-progress mark "active" when it sits at or past
  // the rightmost watched episode — a mid-show in-progress with later
  // watched episodes is stale (the user moved past it) and shouldn't
  // paint the gradient's amber tip on an otherwise-completed run.
  const hasInProgress =
    (resumeActive && currentIdx >= 0)
    || episodes.some((ep, i) =>
      getManualWatchedState(ep.id) === "in-progress" && i >= lastWatchedIdx);
  const fillStyle: React.CSSProperties = hasInProgress
    ? {
        width: `${fillPct}%`,
        background:
          "linear-gradient(to right, rgb(52,211,153) 0%, rgb(52,211,153) 88%, rgb(251,191,36) 100%)",
      }
    : {
        width: `${fillPct}%`,
        background: "rgb(52,211,153)",
      };

  // Counted by the SEGMENTED bar's rule, not by `engagedThroughIdx`.
  //
  // The distinction matters: `engaged` folds in "in-progress" marks, so a
  // single in-progress mark on a late episode would have reported every
  // episode before it as watched. The segmented sibling implies watched only
  // through `max(currentIdx, lastWatchedIdx)`, which is Aura's documented
  // position-implied rule, and using the same one here keeps the words and the
  // two bars in agreement. Skipped is tested first because a skip is a watched
  // mark plus an annotation, so testing watched first would swallow it. The
  // episode AT the implied frontier is the amber "you are here" tip and counts
  // as remaining, not as finished.
  const impliedThroughIdx = Math.max(currentIdx, lastWatchedIdx);
  let watchedCount = 0;
  let skippedCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (isSkipped(episodes[i].id)) { skippedCount += 1; continue; }
    if (getManualWatchedState(episodes[i].id) === "watched" || i < impliedThroughIdx) {
      watchedCount += 1;
    }
  }
  const remaining = total - watchedCount - skippedCount;
  const tipText = [
    remaining <= 0
      ? "Completed"
      : `${remaining} episode${remaining === 1 ? "" : "s"} left`,
    `${formatProgressPct(watchedCount / total)} watched`,
    ...(skippedCount > 0 ? [`${formatProgressPct(skippedCount / total)} skipped`] : []),
  ].join(" · ");

  return (
    <div
      className="aura-frost aura-frost-track"
      data-glass-light="rim" data-glass-glint="off"
      // The label does not vary along this bar, so the pill is anchored to the
      // bar's CENTRE and the state is only written when it would actually
      // differ; returning `prev` lets React bail out of the render entirely.
      // That matters here specifically: this component is the branch taken when
      // a season exceeds the segmented bar's 50-aired cap, so its episode list
      // is long by construction and four figures on a long-runner, and its
      // whole derivation lives in the render body (seven O(n) passes, one of
      // them a Date.parse per episode via isVideoAired). A pointer-following
      // tooltip would re-run all of that on every pixel of travel.
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        const x = r.left + r.width / 2;
        setTip((prev) =>
          prev && prev.x === x && prev.y === r.top && prev.text === tipText
            ? prev
            : { x, y: r.top, text: tipText });
      }}
      onMouseLeave={() => setTip(null)}
    >
      <div className="aura-frost-bar">
        <div className="absolute inset-0 rounded-full overflow-hidden bg-white/15">
          {airedLayer}
          <div aria-hidden className="relative h-full" style={fillStyle} />
        </div>
      </div>
      <BarTooltip tip={tip} />
    </div>
  );
}

/** What each Continue Watching series' card list resolved to, for Home's
 *  long-wait sweep (HomeView.tsx) to decide on exactly the list the card
 *  shows. Written by every walk (`resolveCwDetail`: the card's, and the
 *  sweep's own for series whose card is not mounted, past the row's first
 *  cards). Keyed by stored type + id and tied to the addon list it was walked
 *  with. Bounded: CW_RESOLVED_CAP entries, oldest written first out; a list
 *  is trusted for the series meta TTL, an answer with no list for an hour. */
const CW_RESOLVED_CAP = 300;
const CW_RESOLVED_TTL_MS = 4 * 60 * 60 * 1000;
const CW_RESOLVED_NONE_TTL_MS = 60 * 60 * 1000;
type CwResolved = { detail: MetaDetail | null; at: number; addons: AddonEntry[] };
const cwResolved = new Map<string, CwResolved>();
const cwResolving = new Map<string, { addons: AddonEntry[]; p: Promise<MetaDetail | null> }>();
const cwResolvedSubs = new Set<() => void>();

function cwResolvedKey(item: LibraryItem): string {
  return `${(item.media_type ?? "").toLowerCase()}|${item.id}`;
}

/** Subscribe to new entries in the resolved-list record (the sweep). */
export function subscribeCwResolved(cb: () => void): () => void {
  cwResolvedSubs.add(cb);
  return () => { cwResolvedSubs.delete(cb); };
}

/** How many sweep or card walks are in flight right now. */
export function cwResolvesInFlight(): number {
  return cwResolving.size;
}

/** True while a walk for `item` with this addon list is in flight. */
export function isCwResolving(item: LibraryItem, addons: AddonEntry[]): boolean {
  return cwResolving.get(cwResolvedKey(item))?.addons === addons;
}

/** Story-arc art lookups in flight, by card id (useCwArcArt). */
const cwArcLookups = new Map<string, number>();

/** True while a card's artwork may still be swapped: its landscape art or its
 *  story-arc art has not answered yet. */
export function isCwArtPending(item: LibraryItem, addons: AddonEntry[]): boolean {
  return cwArcLookups.has(item.id)
    || (!!findLandscapeArtAddon(addons) && isLandscapeArtPending(item, LANDSCAPE_CARD_WIDTH));
}

/** The FULL meta detail (all seasons) a CW/Airing card resolves against: the
 *  elected providers for the stored type, then for the alternate type when
 *  that gave no videos (the dual-indexed anime case: an IMDb-id'd anime saved
 *  under media_type=series via Cinemeta, but its episode list lives on a
 *  Kitsu/AniList addon that only answers to type=anime). Null for a
 *  non-episodic item or when nothing lists videos. The one walk for the card
 *  and the sweep; it records what it found (`cwResolved`). */
export function resolveCwDetail(item: LibraryItem, addons: AddonEntry[]): Promise<MetaDetail | null> {
  const mediaType = (item.media_type ?? "").toLowerCase();
  if ((mediaType !== "series" && mediaType !== "anime") || addons.length === 0) return Promise.resolve(null);
  const key = cwResolvedKey(item);
  const flight = cwResolving.get(key);
  if (flight && flight.addons === addons) return flight.p;
  const p = (async () => {
    let detail: MetaDetail | null = null;
    try {
      detail = await getMetaDetailFallback(addons, item.media_type, item.id);
      if (!detail || !detail.videos || detail.videos.length === 0) {
        detail = await getMetaDetailFallback(addons, mediaType === "series" ? "anime" : "series", item.id);
      }
    } catch {
      detail = null;
    }
    const out = detail && detail.videos && detail.videos.length > 0 ? detail : null;
    cwResolved.delete(key);
    cwResolved.set(key, { detail: out, at: Date.now(), addons });
    while (cwResolved.size > CW_RESOLVED_CAP) {
      cwResolved.delete(cwResolved.keys().next().value as string);
    }
    return out;
  })();
  cwResolving.set(key, { addons, p });
  void p.finally(() => {
    if (cwResolving.get(key)?.p === p) cwResolving.delete(key);
    for (const cb of cwResolvedSubs) cb();
  });
  return p;
}

/** Fetch the FULL meta detail (all seasons) for a CW/Airing card. The season
 *  slice + next-up are derived reactively in the component via resolveCwProgress
 *  so they follow manual watched marks, not just the resume pointer. */
function useCwDetail(
  item: LibraryItem,
  addons: AddonEntry[] | undefined,
): MetaDetail | null {
  const [detailState, setDetailState] = useState<MetaDetail | null>(null);
  const mediaType = (item.media_type ?? "").toLowerCase();
  const isEpisodic = mediaType === "series" || mediaType === "anime";

  useEffect(() => {
    if (!isEpisodic || !addons || addons.length === 0) {
      setDetailState(null);
      return;
    }
    let cancelled = false;
    void resolveCwDetail(item, addons).then((detail) => {
      if (!cancelled) setDetailState(detail);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, item.media_type, isEpisodic, addons]);

  return detailState;
}

/** Synchronous twin of useCwDetail for Home's sweep: the list the CW card for
 *  `item` resolves against, with no fetch. Null when it is known that no
 *  list exists (or the item is not episodic); `undefined` when it cannot be
 *  told without a walk (`resolveCwDetail`). The record of the last walk wins
 *  while it is fresh and was made with this addon list; else the meta cache
 *  is walked the same way. Keep the walks in step. */
export function peekCwDetail(item: LibraryItem, addons: AddonEntry[] | undefined): MetaDetail | null | undefined {
  const mediaType = (item.media_type ?? "").toLowerCase();
  if ((mediaType !== "series" && mediaType !== "anime") || !addons || addons.length === 0) return null;
  const rec = cwResolved.get(cwResolvedKey(item));
  if (rec && rec.addons === addons
      && Date.now() - rec.at < (rec.detail ? CW_RESOLVED_TTL_MS : CW_RESOLVED_NONE_TTL_MS)) {
    return rec.detail;
  }
  const hasVideos = (d: MetaDetail | null | undefined): d is MetaDetail =>
    !!d && !!d.videos && d.videos.length > 0;
  const first = peekMetaDetailFallback(addons, item.media_type, item.id);
  if (first === undefined) return undefined;
  if (hasVideos(first)) return first;
  const altType = mediaType === "series" ? "anime" : "series";
  const alt = peekMetaDetailFallback(addons, altType, item.id);
  if (alt === undefined) return undefined;
  return hasVideos(alt) ? alt : null;
}

/**
 * Story-arc key art for a Continue Watching tile, matching the arc the item's
 * resume pointer sits in. Null unless every gate passes.
 *
 * Unlike the detail hero, this CAN fetch: a CW tile has no reveal to hold up
 * and no write-once latch, so art arriving a moment late is a fade-in rather
 * than a glitch. The card's own `useCwDetail` has already fetched the
 * MetaDetail with videos and tmdb_id that `fetchStoryArcs` needs, and it is
 * passed in rather than re-fetched here, so the marginal cost is the arcs call
 * alone and that is cached for 24 hours.
 *
 * The gates, in cheapest-first order:
 *   1. the user opted in (this ADDS spoiler exposure, so it is off by default),
 *   2. the item is anime, and arcs are plausibly available for it,
 *   3. there is a resume pointer to locate within an arc,
 *   4. `storyArcsAvailable()` (a TMDB key is actually configured),
 *   5. the arc has real Fandom key art.
 *
 * Gates 2 and 4 matter because `useStoryArcs` applies them but `fetchStoryArcs`
 * does NOT, so calling the fetch directly means re-applying them here or
 * spraying pointless TMDB lookups across every tile in the row.
 */
function useCwArcArt(
  item: LibraryItem,
  detail: MetaDetail | null,
): string | null {
  const [arcArt, setArcArt] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(() => loadAuraSettings().arcAwareArt);
  useEffect(() => {
    const sync = () => setEnabled(loadAuraSettings().arcAwareArt);
    window.addEventListener("aura:settings-changed", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("aura:settings-changed", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const rawResume = (item.state ?? {}).video_id;
  const resumeId = typeof rawResume === "string" && rawResume.length > 0 ? rawResume : null;
  const eligible =
    enabled &&
    resumeId !== null &&
    (isAnimeMeta(item) || (item.media_type ?? "").toLowerCase() === "anime") &&
    // NOT `arcsLikelyAvailable`. That returns true only for a series whose
    // arcs have already been fetched, and this hook is one of only two callers
    // that could do the fetching, so gating on it meant a series nobody had
    // opened the episodes panel for could never qualify and never would. The
    // feature was unreachable rather than lazy. Skipping only the PROVEN-empty
    // case keeps the useful half of the hint: once a show is known to have no
    // arcs, no tile asks again for 90 days.
    !arcsKnownUnavailable(item.id);

  useEffect(() => {
    if (!eligible || !detail) { setArcArt(null); return; }
    let cancelled = false;
    const id = item.id;
    cwArcLookups.set(id, (cwArcLookups.get(id) ?? 0) + 1);
    (async () => {
      if (!(await storyArcsAvailable())) return;
      const result = await fetchStoryArcs(detail, id, loadArcMode(id).groupingId);
      if (cancelled) return;
      setArcArt(arcArtFor(result, resumeId));
    })().finally(() => {
      const left = (cwArcLookups.get(id) ?? 1) - 1;
      if (left > 0) cwArcLookups.set(id, left);
      else cwArcLookups.delete(id);
    });
    return () => { cancelled = true; };
  }, [eligible, detail, item.id, resumeId]);

  return arcArt;
}

/** Inline title-suffix indicator for CW cards. Renders a small green
 *  check (watched) or yellow dot (in-progress) next to the card title
 *  when the meta has a manual mark or library-derived progress state.
 *  The full poster overlay would be visually noisy on a 16:9 CW card,
 *  so we use this slimmer text-aligned variant instead. */
function CWTitleIndicator({ metaId, mediaType }: { metaId: string; mediaType: string }) {
  const variant = useWatchedVariant(metaId, mediaType);
  if (!variant) return null;
  return (
    <span className="inline-flex items-center align-middle ml-1.5">
      <WatchedBadgeStatic variant={variant} />
    </span>
  );
}

/** Format an episode id as the SxxEyy / EPxx badge text. Pure
 *  function over the wire-format id strings used by Stremio's library
 *  state.video_id (tt-style, kitsu-style, mal-style). */
const ANIME_ID_PREFIXES = new Set(["kitsu", "mal", "anidb", "anilist"]);
function badgeForVideoId(vid: string | null | undefined): string | null {
  if (typeof vid !== "string" || vid.length === 0) return null;
  const parts = vid.split(":");
  if (parts.length < 2) return null;
  const first  = parts[0];
  const last   = parts[parts.length - 1];
  const second = parts[parts.length - 2];
  // Anime-provider prefix style: parts = [provider, seriesNum, ep].
  // CHECK THIS FIRST — without the prefix gate, the IMDb branch's
  // "both-segments-numeric" test would catch `kitsu:50023:6` and render
  // "S50023E06" (provider show id mis-treated as a season).
  if (parts.length >= 3 && ANIME_ID_PREFIXES.has(first.toLowerCase()) && /^\d+$/.test(last)) {
    return `EP${String(Number(last)).padStart(2, "0")}`;
  }
  // IMDb style: parts = [tt0903747, season, episode]; gated on the
  // tt-prefix so that the all-numeric check doesn't capture anime
  // ids whose first segment isn't a recognised provider name.
  if (first.startsWith("tt") && parts.length >= 3 && /^\d+$/.test(second) && /^\d+$/.test(last)) {
    const season = Number(second);
    const ep = Number(last);
    if (Number.isFinite(season) && Number.isFinite(ep)) {
      return `S${String(season).padStart(2, "0")}E${String(ep).padStart(2, "0")}`;
    }
  }
  return null;
}

/** Compute the effective "resume" episode id for a library item,
 *  accounting for manual watched marks. Stremio's library
 *  state.video_id only updates on real playback, so when the user
 *  manually marks the resume episode watched the CW tile would
 *  otherwise remain stuck pointing at the just-watched episode.
 *  Walks forward through the season's episode list to the next
 *  non-watched entry; falls back to state.video_id when no
 *  unwatched ep can be found OR the episode list isn't loaded yet.
 *  Subscribes to manual-watched changes so the calling card
 *  repaints the moment the user toggles a mark. */
/** Parse `<provider>:<a>:<b>` ids into (a, b) when both segments are
 *  numeric. For tt-prefixed IMDb episode ids that's (season, episode);
 *  for kitsu/mal/anidb-prefixed ids it's (showId, episode) — but for
 *  the CW segmented bar's tuple-match path we only care about the
 *  episode component, so the caller decides what to do with the pair. */
function parseLastTwoNumericSegments(id: string): { mid: number; last: number } | null {
  const parts = id.split(":");
  if (parts.length < 3) return null;
  const mid  = Number(parts[parts.length - 2]);
  const last = Number(parts[parts.length - 1]);
  if (!Number.isFinite(mid) || !Number.isFinite(last)) return null;
  return { mid, last };
}

/** Resolve a (possibly stale-shape) baseId to the matching episode in
 *  the current `episodes` list. Prefers direct id equality (the
 *  common path); falls back to (season, episode) tuple match for
 *  legacy library entries whose `state.video_id` shape no longer
 *  matches the current `videos[].id` shape — covers the
 *  AIOMetadata IMDb-anime transition where state was written under
 *  `tt22248376:1:5` but the new videos[] entries use
 *  `kitsu:46474:5`. Tuple match assumes `v.season === parsedSeason`
 *  and `v.episode === parsedEpisode` for tt-style ids; for non-tt
 *  ids the tuple may be (showId, episode), in which case the season
 *  filter falls through and we match purely by episode number
 *  within the current season list. */
function resolveCurrentEpisode(
  baseId: string,
  episodes: VideoEntry[],
): VideoEntry | null {
  if (episodes.length === 0) return null;
  const direct = episodes.find((v) => v.id === baseId);
  if (direct) return direct;
  const pair = parseLastTwoNumericSegments(baseId);
  if (!pair) return null;
  if (baseId.startsWith("tt")) {
    const found = episodes.find((v) => (v.season ?? 0) === pair.mid && (v.episode ?? 0) === pair.last);
    if (found) return found;
  }
  // Episode-only fallback (prefix-style ids whose middle slot is the
  // provider show id rather than a season). The episodes list is
  // already filtered to the current season by useSeasonEpisodes so
  // this is unambiguous in practice.
  return episodes.find((v) => (v.episode ?? 0) === pair.last) ?? null;
}

/** Resolve the season the CW bar should show AND the next episode to watch,
 *  from the FULL episode list + the item's watched state. Crucially this works
 *  off MANUAL watched marks as well as the resume pointer (state.video_id): a
 *  series the user marks episode-by-episode (no in-app playback, so no resume
 *  pointer) still advances the bar + badge to the right season, and it reacts
 *  to mark/unmark. Main-run only (specials are a separate track).
 *
 *  - In-progress resume (saved episode started, < 95%, not marked watched): that
 *    IS the current episode; show its season and badge it.
 *  - Otherwise: the next-up is the first UNWATCHED episode after the rightmost
 *    watched one, across seasons. Its season is the current season. Once a
 *    season is fully watched this naturally rolls onto the next season (Silo:
 *    S01+S02 watched -> bar + badge move to S03E01).
 *  - Everything watched: caught up; show the last season and leave next-up null
 *    so the caller's cloud fallback can pre-empt the upcoming premiere. */
function resolveCwProgress(
  detail: MetaDetail | null,
  item: LibraryItem,
): { currentSeason: number | null; nextUpId: string | null; resuming: boolean } {
  const mains = (detail?.videos ?? []).filter((v) => v.season != null && v.season !== 0);
  if (mains.length === 0) return { currentSeason: null, nextUpId: null, resuming: false };
  const sorted = [...mains].sort(
    (a, b) => (a.season! - b.season!) || ((a.episode ?? 0) - (b.episode ?? 0)),
  );
  const rawResume = (item.state ?? {}).video_id;
  const resumeId = typeof rawResume === "string" && rawResume.length > 0 ? rawResume : null;
  const offset = typeof item.state?.timeOffset === "number" ? item.state.timeOffset : 0;
  const duration = typeof item.state?.duration === "number" ? item.state.duration : 0;
  const resumeProgress = duration > 0 ? offset / duration : 0;
  const resumeFinished =
    resumeId != null &&
    (getManualWatchedState(resumeId) === "watched" || resumeProgress >= 0.95);

  const isWatched = (ep: VideoEntry): boolean => {
    if (getManualWatchedState(ep.id) === "watched") return true;
    if (resumeId) {
      if (ep.id === resumeId) return resumeFinished;
      if (episodeIsBeforeResume(ep.id, resumeId)) return true;
    }
    return false;
  };

  // In-progress resume wins: the saved episode isn't finished, so that's where
  // the user continues. resolveCurrentEpisode absorbs legacy id-shape drift.
  // BUT only when it isn't stale: if a LATER episode has been manually marked
  // watched, the user moved past this paused episode, so fall through to the
  // frontier walk (mirrors the segmented bar's stale-in-progress heuristic).
  if (resumeId && !resumeFinished) {
    const cur = resolveCurrentEpisode(resumeId, sorted);
    if (cur?.season != null) {
      const curIdx = sorted.findIndex((v) => v.id === cur.id);
      const laterWatched = sorted
        .slice(curIdx + 1)
        .some((v) => getManualWatchedState(v.id) === "watched");
      if (!laterWatched) return { currentSeason: cur.season, nextUpId: cur.id, resuming: true };
    }
  }

  // First unwatched episode after the rightmost watched one.
  let frontierIdx = -1;
  for (let i = 0; i < sorted.length; i += 1) {
    if (isWatched(sorted[i])) frontierIdx = i;
  }
  const nextUp = sorted[frontierIdx + 1] ?? null;
  if (nextUp?.season != null) return { currentSeason: nextUp.season, nextUpId: nextUp.id, resuming: false };

  // Everything in the meta is watched.
  const last = sorted[sorted.length - 1];
  return { currentSeason: last.season ?? null, nextUpId: null, resuming: false };
}

/** How far off the next episode may be for a caught-up series to stay in
 *  Continue Watching: more than four weeks reads as a season break (user's
 *  call, 2026-12-20). */
export const CW_LONG_WAIT_MS = 28 * 24 * 60 * 60 * 1000;

/** A resume offset (seconds, as libraryNormalize leaves it) at or above this
 *  is a real start of that episode; below it, Stremio's advanced pointer. */
const CW_STARTED_MIN_OFFSET_S = 5;

/** True when the CW card for `item` would offer nothing to watch: the episode
 *  it badges (the same pick as the card: resolveCwProgress, then the cloud
 *  `next_aired` fallback when every listed episode is watched) has not aired
 *  and airs more than CW_LONG_WAIT_MS from `now`. Undated, already aired or
 *  unknown (no list, no signal) all answer false, so the series stays. */
export function cwWaitsLong(detail: MetaDetail | null, item: LibraryItem, now: number): boolean {
  if (!detail) return false;
  // A hand-set "in progress" (the series, or any listed episode) is the user
  // saying they are watching it: never park that.
  if (getManualWatchedState(item.id) === "in-progress") return false;
  if (detail.videos?.some((v) => getManualWatchedState(v.id) === "in-progress")) return false;
  const { currentSeason, nextUpId, resuming } = resolveCwProgress(detail, item);
  // The next-up is the episode the user is partway through (resolveCwProgress
  // took the unfinished-resume branch, which maps a resume id of another shape
  // onto the list's own episode, so never compare ids here): they are
  // watching it, whatever date the list gives it (a placeholder, or out
  // earlier than the available-early check records). A real start only:
  // Stremio advances the pointer to the next episode with a time offset of 1
  // (0.001 s once a ms record is normalized), which is no watch at all.
  const offset = typeof item.state?.timeOffset === "number" ? item.state.timeOffset : 0;
  if (resuming && offset >= CW_STARTED_MIN_OFFSET_S) return false;
  let targetMs: number | null = null;
  if (nextUpId) {
    const ep = detail.videos?.find((v) => v.id === nextUpId);
    targetMs = ep ? releasedMs(ep) : null;
  } else if (currentSeason != null) {
    // Every listed main-run episode is watched: the card badges the cloud's
    // next episode instead (main run only, not one already out early).
    const sigNext = getReleaseSignal(item.id)?.next_aired;
    const sigMs = sigNext?.aired_at ? Date.parse(sigNext.aired_at) : NaN;
    if (sigNext && sigNext.season !== 0 && Number.isFinite(sigMs)
        && !cloudNextIsOut(sigNext, detail.videos)) {
      targetMs = sigMs;
    }
  }
  return targetMs != null && targetMs - now > CW_LONG_WAIT_MS;
}

// Centered "next episode" countdown pill, overlaid on the CW tile art just
// above the progress bar. Series only (movies/finished series → nothing). Owns
// its own 1 s tick + subscribes to the signal-store version so it appears the
// moment data lands and advances live. The opaque dark pill + blur + text-shadow
// keep it legible on light AND dark cover art.
//
// SOURCE PRIORITY: the authoritative meta videos (detail.videos[].released — the
// SAME source the calendar + DetailView use) come FIRST; the cloud release
// signal's `next_aired` is only a fallback. The cloud field can be stale/wrong —
// it once showed 12d for a show whose next episode aired in 6d, because it
// pointed at a LATER episode than the meta list. Falling back to it only when
// the meta episode list isn't loaded yet, or has no future ep (e.g. resuming a
// season older than the one currently airing), keeps the CW countdown in lock-
// step with the calendar for every show.
function CWReleaseCountdown({ seriesId, episodes }: { seriesId: string; episodes: VideoEntry[] | null }) {
  useReleaseSignalsVersion(); // re-read getReleaseSignal when signals update
  // Resolve the target FIRST (a one-shot Date.now() is fine for picking the
  // next future episode; the live `now` below still drives the display + aired
  // guard). SOURCE PRIORITY unchanged: authoritative meta videos first, the
  // cloud release signal only as a fallback (it can point at a later episode).
  //
  // NOTE: this pill deliberately passes NO opts to formatCountdown below, so it
  // renders a full seconds field and useCountdownNow therefore holds a 1 s tick
  // for its whole visible life. Do not "optimise" that back to a coarse tick
  // without also dropping the seconds from the string: the two must agree, or
  // the seconds digit freezes and jumps (releaseCountdown.ts::showsSeconds).
  const probe = Date.now();
  const metaNextMs = episodes ? (nextAiringEpisode(episodes, probe, { mainRunOnly: true })?.targetMs ?? null) : null;
  // Cloud fallback ignores specials (season 0): a finished show with only an
  // upcoming special must not show a "next episode" countdown.
  const cloudNext = getReleaseSignal(seriesId)?.next_aired;
  // Nor one whose streams already came back (availableEarly.ts).
  const cloudMs = cloudNext && cloudNext.season !== 0 && cloudNext.aired_at && !cloudNextIsOut(cloudNext, episodes)
    ? Date.parse(cloudNext.aired_at)
    : NaN;
  const targetMs = metaNextMs ?? cloudMs;
  const now = useCountdownNow(Number.isFinite(targetMs) ? targetMs : undefined);
  if (!Number.isFinite(targetMs) || targetMs <= now) return null;
  return (
    // aura-cw-countdown: a width container, so a card too narrow for the
    // one-line pill (about 150 px of art, a 900 px window) drops it instead
    // of wrapping it onto the SxxEyy badge (glass-cards.css).
    <div className="aura-cw-countdown absolute inset-x-0 bottom-[28px] flex justify-center pointer-events-none z-10">
      <span
        title={`Next episode airs ${formatTargetDate(targetMs)}`}
        // Real frost, a rim-only light surface (round 9, the mockup's .cd).
        data-glass-light="rim" data-glass-glint="off"
        className="aura-frost pointer-events-auto inline-flex items-center gap-1.5 px-2.5 py-[5px] rounded-full whitespace-nowrap
                   text-white/92 text-[12.5px] leading-none font-semibold tabular-nums"
        style={{ textShadow: "0 1px 2px rgba(0,0,0,0.5)" }}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             strokeWidth="2.2" className="text-ln-accent" aria-hidden>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {formatCountdown(targetMs, now)}
      </span>
    </div>
  );
}

/** The art box of a CW title with no art at all (no landscape, background or
 *  poster, or an image that failed): its name on a themed gradient
 *  (App.css `.aura-cw-noart`), so the title stays in the row and the popup
 *  instead of being dropped or showing an empty box. Content, not glass: the
 *  same in both materials. */
function CwNoArtTile({ name }: { name: string }) {
  return (
    <div className="aura-cw-noart" aria-hidden>
      <span>{name}</span>
    </div>
  );
}

export const ContinueWatchingCard = memo(function ContinueWatchingCard(
  { item, onSelect, addons, contextSource = "cw", overlayBadge, inPopup }: ContinueWatchingCardProps
) {
  // Landscape (16:9) art via AIOMeta (the art source-of-truth). We prefer
  // AIOMeta's resolved `landscape` over the item's own `background` because
  // only AIOMeta tells us whether the chosen image already has a baked-in
  // title — which drives the logo overlay below. The box is already 16:9, so
  // a proper landscape fills it cleanly; the heavy crop only happened when
  // an item had no landscape at all and a portrait poster got cover-fit.
  // The route exists only in the rm-sage AIOMetadata fork (since 2026-06);
  // elsewhere `art` is null and the card keeps the `background ?? poster`
  // chain. AIOMetadata
  // wrapped inside AIOStreams answers the route only when AIOStreams declares
  // it forwards it (`landscape_art`); without that the chain falls back too.
  // The wrapper's live manifest says whether it forwards the route
  // (addonHints.ts); the memo re-derives when that read lands.
  const hintsVersion = useAddonHints(addons);
  const aioAddon = useMemo(() => findLandscapeArtAddon(addons ?? []), [addons, hintsVersion]);
  const art = useLandscapeArt(item, aioAddon, LANDSCAPE_CARD_WIDTH);
  // Hoisted above the art chain because useCwArcArt needs it. Same single
  // fetch the card already made further down; the declaration just moved.
  const cwDetail = useCwDetail(item, addons);
  // Story-arc key art for the arc this item's resume pointer sits in. Opt-in,
  // anime only, and Fandom-only (see useCwArcArt). It takes precedence over
  // the landscape chain when present because matching the arc you are
  // actually watching is the entire point; null the rest of the time, which
  // leaves the chain below exactly as it was.
  const arcArt = useCwArcArt(item, cwDetail);
  const rawSrc = arcArt ?? art?.landscape ?? item.background ?? item.poster;
  // Shrink to the tile. Fandom arc art is a 1920x1080 master, and decoded
  // poster memory is what degrades scrolling on big libraries, so handing a
  // full-size image to a ~360px tile is the expensive mistake. This also
  // shrinks the pre-existing background/poster fallbacks, which were never
  // resized here.
  const src = rawSrc ? shrinkPoster(rawSrc, LANDSCAPE_CARD_WIDTH) : rawSrc;
  // Logo overlay: REMOVED. Two rounds of heuristics (deny-list, then a
  // textless-by-platform-rule allowlist) still produced double-title
  // cards, because hasBakedTitle under-reports in ways no client-side
  // source heuristic can see — e.g. anime TMDB backdrops with burned-in
  // title cards despite TMDB's textless rule. The card prints the title
  // beneath the art regardless, so the overlay's only payoff was
  // cosmetic while its failure mode looked broken. The render block
  // below is kept inert — re-enable only once AIOMeta's hasBakedTitle
  // is image-derived (server-side text detection) rather than
  // source-class-derived, by restoring:
  //   const logoOverlay = art && !art.has_baked_title ? art.logo : null;
  const logoOverlay: string | null = null;

  const offset = typeof item.state?.timeOffset === "number" ? item.state.timeOffset : 0;
  const duration = typeof item.state?.duration === "number" ? item.state.duration : 0;
  const progress = duration > 0 ? Math.min(1, offset / duration) : 0;
  const savedVideoId = (item.state ?? {}).video_id;

  // Subscribe to release-signal + manual-watched changes so the season slice,
  // badge, and bar all re-derive when a signal lands OR the user marks/unmarks
  // an episode. The old resume-pointer-only resolution never reacted to manual
  // marks, so the badge stayed stuck until an automatic progress write.
  const signalsVersion = useReleaseSignalsVersion();
  const manualVersion = useManualWatchedVersion();
  // An episode found available ahead of its listed date re-reads as aired
  // (the bar's segments, the badge and the countdown).
  const availableVersion = useAvailableEarlyVersion();

  // The season the bar should show + the next episode to watch, resolved from
  // the watched state (manual marks OR the resume pointer) across ALL seasons.
  // This is what makes a manually-tracked show (no resume pointer) advance the
  // bar + badge onto the right season instead of dumping every season on one bar.
  const { currentSeason, nextUpId } = useMemo(
    () => resolveCwProgress(cwDetail, item),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cwDetail, item.state?.video_id, item.state?.timeOffset, item.state?.duration, manualVersion],
  );

  // Main-run episodes of the resolved current season, sorted by episode. Specials
  // (season 0) are always stripped: they air out-of-band and would misrepresent
  // the main watch arc (the detail page still lists them via its dropdown).
  const seasonEpisodes = useMemo(() => {
    const vids = cwDetail?.videos;
    if (!vids || vids.length === 0) return null;
    const eps = vids
      .filter((v) => (v.season ?? 0) !== 0 && (currentSeason == null || v.season === currentSeason))
      .sort((a, b) => (a.episode ?? 0) - (b.episode ?? 0));
    return eps.length > 0 ? eps : null;
  }, [cwDetail, currentSeason]);

  // The amber "resume here" marker only when the next-up IS a genuine in-progress
  // saved resume (started, < 95%, not finished). A freshly-advanced next-up the
  // user never started renders as "available" instead.
  const resumeActive =
    offset > 0 &&
    progress < 0.95 &&
    typeof savedVideoId === "string" &&
    savedVideoId.length > 0 &&
    savedVideoId === nextUpId;

  // Badge = the next episode to watch. resolveCwProgress already rolled across
  // seasons off the watched frontier, so nextUpId is it (the next aired episode,
  // or a pre-empted next-season premiere the meta lists). When every listed
  // episode is watched (nextUpId null), pre-empt the upcoming episode from the
  // cloud signal (main-run only); otherwise leave the badge blank rather than
  // mislabel a finished episode.
  const badgeVideoId = useMemo(() => {
    if (nextUpId) return nextUpId;
    const sigNext = getReleaseSignal(item.id)?.next_aired;
    const sigMs = sigNext?.aired_at ? Date.parse(sigNext.aired_at) : NaN;
    if (sigNext && sigNext.season !== 0 && Number.isFinite(sigMs) && sigMs > Date.now()
        && !cloudNextIsOut(sigNext, cwDetail?.videos)) {
      return sigNext.id ?? null;
    }
    return null;
    // signalsVersion in deps so the badge fills in the instant cloud signals land.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextUpId, item.id, signalsVersion, availableVersion, cwDetail]);
  // Prefer the VideoEntry's (season, episode) for a uniform `S01E06` badge
  // regardless of whether the id is IMDb-shape (`tt…:1:6`) or anime-prefix-
  // shape (`kitsu:50023:6`). badgeVideoId may live in a different season than
  // the bar, so fall back to the full videos list before the id-string parse.
  const currentEp = badgeVideoId
    ? (seasonEpisodes?.find((v) => v.id === badgeVideoId)
       ?? cwDetail?.videos?.find((v) => v.id === badgeVideoId))
    : null;
  const badge = (currentEp && currentEp.season != null && currentEp.episode != null)
    ? `S${String(currentEp.season).padStart(2, "0")}E${String(currentEp.episode).padStart(2, "0")}`
    : badgeForVideoId(badgeVideoId);
  const useSegmented = seasonEpisodes != null && seasonEpisodes.length > 1;
  // Canonical release year - same helper the catalog cards use, so a series
  // shows its full range ("2019-2021" / "2019-") and a movie a single year,
  // resolved from the meta cache that useSeasonEpisodes above already warms.
  // Falls back to the library record's own `year`, which is null for most
  // auto-tracked CW entries (libraryWriteProgress never sets it) - that null
  // is exactly why the raw `item.year` render was blank on so many tiles.
  const displayYear = useCanonicalReleaseYear(item.id, item.year);

  return (
    <div
      className="aura-cw-card card-grow group relative cursor-pointer card-contain text-left
                 focus-within:ring-2 focus-within:ring-ln-accent/60 rounded-xl"
      data-meta-card={`${item.media_type}:${item.id}`}
      data-card-glow
    >
      <button
        type="button"
        onClick={() => onSelect?.(libraryItemToMeta(item))}
        onContextMenu={(e) => {
          e.preventDefault();
          // `source: "cw"` lets App.tsx tailor the menu — CW cards
          // show "Remove from Continue Watching" instead of "Remove
          // from Library" since the user typically just wants to drop
          // the row from their CW lineup.
          window.dispatchEvent(new CustomEvent("aura:card-context", {
            detail: { meta: libraryItemToMeta(item), x: e.clientX, y: e.clientY, source: contextSource, item },
          }));
        }}
        className="block w-full text-left rounded-xl focus:outline-none"
      >
        <div
          className="relative overflow-hidden rounded-xl bg-white/5"
          style={{ aspectRatio: "16 / 9" }}
          data-card-art
        >
          {src ? (
            <ImageLoader catalog
              src={src}
              alt={item.name}
              draggable={false}
              className="absolute inset-0 w-full h-full"
              imgClassName="w-full h-full object-cover"
              fallback={<CwNoArtTile name={item.name} />}
            />
          ) : (
            <CwNoArtTile name={item.name} />
          )}

          {/* SxxEyy badge — top-left, denotes the episode that will
              actually be brought up when the card is clicked. Same
              style as the calendar but scaled +25 % (10.5 → 13 px font,
              padding bumped proportionally) so the SxxEyy reads
              cleanly at sofa distance. */}
          {badge && (
            <span
              data-glass-light="rim" data-glass-glint="off"
              className="aura-frost absolute top-2 left-2 z-10 px-2 py-[5px] rounded-[7px]
                         text-white/90 text-[13px] leading-none font-mono font-semibold
                         tracking-wider tabular-nums"
              aria-label={`Resume at ${badge}`}
            >
              {badge}
            </span>
          )}

          {/* Caller-supplied badge (the Airing page's "N behind"). Rendered HERE,
              inside the scaling element, so it lifts with the card on hover
              instead of hanging motionless over it. */}
          {overlayBadge}

          <div className="absolute inset-x-0 bottom-0 h-1/3 bg-gradient-to-t from-black/70 to-transparent" />
          {/* On-art logo (hasBakedTitle=false). Bottom-left, above the
              gradient scrim for legibility, capped in size and kept below the
              countdown pill's z-10 so an airing-series pill stays readable
              where they meet. */}
          {logoOverlay && (
            <img
              src={logoOverlay}
              alt=""
              draggable={false}
              loading="lazy"
              className="absolute bottom-2 left-2 max-h-[32%] max-w-[55%] object-contain object-left-bottom
                         drop-shadow-[0_2px_4px_rgba(0,0,0,0.9)] pointer-events-none z-[5]"
            />
          )}
          {useSegmented ? (
            // Per-episode segmented bar for series/anime — each segment
            // is one episode in the current season. Falls back to the
            // smooth bar below for movies and for series whose meta
            // hasn't resolved yet (lazy fetch via metaCache).
            <SegmentedSeasonBar
              episodes={seasonEpisodes!}
              currentId={nextUpId}
              resumeActive={resumeActive}
            />
          ) : progress > 0 && (
            <div className="aura-frost aura-frost-track" data-glass-light="rim" data-glass-glint="off">
              <div className="aura-frost-bar is-empty">
                <div className="h-full rounded-full bg-ln-accent" style={{ width: `${progress * 100}%` }} />
              </div>
            </div>
          )}
          <CWReleaseCountdown seriesId={item.id} episodes={seasonEpisodes} />
          {/* The bezel: the cursor light's rim (glass-cards.css). */}
          <span aria-hidden className="aura-card-bezel" data-glass-light="rim" />
        </div>
        <p
          className="aura-card-title text-white/90 text-[17px] font-medium mt-2 leading-tight line-clamp-1 text-center"
          title={item.name}
        >
          {item.name}
          <CWTitleIndicator metaId={item.id} mediaType={item.media_type} />
        </p>
        {(displayYear || inPopup) && (
          <p className={`${inPopup ? "text-white/55" : "text-white/35"} text-[14px] mt-0.5 text-center font-mono`}>
            {displayYear || " "}
          </p>
        )}
      </button>

      {/* Clear-from-Continue-Watching button. Only on the CW row (contextSource
          "cw") — it fires aura:cw-clear which zeroes the item's saved progress,
          which is meaningless / destructive on the Airing page (contextSource
          "library"), where tiles are selected by airing status, not progress.
          Visible on hover only. */}
      {contextSource === "cw" && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            window.dispatchEvent(new CustomEvent("aura:cw-clear", { detail: { item } }));
          }}
          title="Remove from Continue Watching"
          aria-label="Remove from Continue Watching"
          data-glass-light="rim"
          className="aura-frost aura-frost-btn absolute top-2 right-2 w-7 h-7 rounded-full
                     text-white/90 hover:text-white
                     opacity-0 group-hover:opacity-100
                     flex items-center justify-center
                     focus:outline-none focus-visible:opacity-100"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
          </svg>
        </button>
      )}
    </div>
  );
});

interface ContinueWatchingRowProps {
  items: LibraryItem[];
  onSelectMeta?: (meta: MetaPreview) => void;
  /** Forwarded to each card — needed for the segmented per-season
   *  progress bar's lazy meta fetch. */
  addons?: AddonEntry[];
}

export const ContinueWatchingRow = memo(function ContinueWatchingRow(
  { items, onSelectMeta, addons }: ContinueWatchingRowProps
) {
  // EVERY in-progress title, art or not (a title with none gets the
  // `.aura-cw-noart` tile): the old `background ?? poster` filter dropped a
  // title with no art from the row, the popup and the count alike.
  const cols = useCwColumns();
  const [allOpen, setAllOpen] = useState(false);
  const closeAll = useCallback(() => setAllOpen(false), []);
  // A dismiss (Escape, Close, a click outside) owes focus back to the row.
  // RowOverlayShell hands it to the opener (View all), which stays mounted
  // while the popup is open; but when removals inside the popup brought the
  // list down to `cols` or fewer, the same commit that closes the popup
  // unmounts View all right after the shell focused it, and focus fell to
  // <body> (the next Tab started at the title bar). The layout effect below
  // runs after that commit's DOM changes and puts focus on the row's heading
  // instead. A picked title closes through `closeAll` (no flag): focus then
  // belongs to the Detail page that opens.
  const dismissedRef = useRef(false);
  const dismissAll = useCallback(() => {
    dismissedRef.current = true;
    setAllOpen(false);
  }, []);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const titleRef = useCallback((el: HTMLHeadingElement | null) => {
    headingRef.current = el;
    const off = bleedTitleRef(el);
    return () => { headingRef.current = null; off?.(); };
  }, []);
  useLayoutEffect(() => {
    if (allOpen || !dismissedRef.current) return;
    dismissedRef.current = false;
    const now = document.activeElement;
    if (!now || now === document.body) headingRef.current?.focus({ preventScroll: true });
  }, [allOpen]);
  // An emptied list closes the popup for good, so it never reopens by
  // itself when a title enters Continue Watching later.
  useEffect(() => {
    if (items.length === 0) setAllOpen(false);
  }, [items.length]);
  if (items.length === 0) return null;

  // ONE row of `cols` cards (`--cw-cols`, App.css). Everything past it is
  // reached through "View all", the popup every Home row uses for more than
  // fits: before (2026-12-02) the slice simply dropped the rest, so a 9th
  // title on an 8-column ultrawide pushed the oldest one out of reach while
  // the header still counted it. Cards past `cols` are not mounted (the
  // App.css `:nth-child(n+7)` rule on `.aura-cw-row` stays as a guard).
  const visible = items.slice(0, cols);
  const hasOverflow = items.length > cols;

  // The popup renders OUTSIDE the row's glow host: a card inside a host
  // draws its hover glow into that host's slots (cardGlow.ts), which would
  // put the glow under the popup, on the row.
  return (
    <>
    <section className="relative px-6" data-card-glow-host>
      <CardGlowSlots />
      <div className="flex items-center justify-between gap-3 mb-3 px-1">
        <div className="flex items-baseline gap-3 min-w-0">
          {/* Row titles (round 11, App.css .aura-row-title): a soft tint from the
              hero bleed around them (bleedTint.ts) and the cursor light on the
              glyphs (glassGlint.ts "text" kind). */}
          <h3 ref={titleRef} tabIndex={-1} data-glass-light="text" className="aura-row-title text-2xl font-semibold tracking-tight focus:outline-none">
            Continue Watching
          </h3>
          <p className="text-white/65 text-[13px] font-mono tabular-nums tracking-wide">
            <span className="text-white/85 font-semibold">{items.length}</span>
            <span className="ml-1 text-white/40">in progress</span>
          </p>
        </div>
        {/* Kept mounted while the popup is open even once removals inside it
            bring the list down to `cols` or fewer: it is the popup's recorded
            opener, so the row keeps one stable node to hand focus back to.
            If it then unmounts with the popup, `dismissAll`'s effect above
            moves focus to the heading. */}
        {(hasOverflow || allOpen) && (
          <button
            type="button"
            onClick={() => setAllOpen(true)}
            aria-haspopup="dialog"
            data-glass-light="control"
            className="aura-glass-flat aura-row-viewall shrink-0 font-mono tabular-nums focus:outline-none"
          >
            <span>View all</span>
            <ViewAllChevron />
          </button>
        )}
      </div>
      <div
        className="aura-cw-row grid gap-3.5"
        style={{ gridTemplateColumns: "repeat(var(--cw-cols, 8), minmax(0, 1fr))" }}
      >
        {visible.map((item) => (
          <ContinueWatchingCard key={item.id} item={item} onSelect={onSelectMeta} addons={addons} />
        ))}
      </div>
    </section>
    {allOpen && (
      <ContinueWatchingOverlay
        items={items}
        addons={addons}
        onClose={closeAll}
        onDismiss={dismissAll}
        onSelectMeta={onSelectMeta}
      />
    )}
    </>
  );
});

// Row window for the Continue Watching popup: 16:9 cards in
// `--cw-popup-cols` columns (App.css: 4 ultrawide, 3 under 2400 px).
const CW_POPUP_ROW_WINDOW_OPTS = {
  gap: 16, // gap-4
  estRowStride: 300,
  initialItems: 12,
  resolveCols: (_w: number, grid: HTMLElement | null) => {
    const raw = grid ? getComputedStyle(grid).getPropertyValue("--cw-popup-cols").trim() : "";
    return parseInt(raw, 10) || 3;
  },
};

/** Continue Watching's "View all": every in-progress title as CW cards (hover,
 *  remove button, context menu and progress bars intact), row-windowed so a
 *  long list mounts only the rows in view. Same popup shell as a catalog's
 *  View all. */
function ContinueWatchingOverlay({
  items, addons, onClose, onDismiss, onSelectMeta,
}: {
  items: LibraryItem[];
  addons?: AddonEntry[];
  /** Closes the popup for a picked title (focus belongs to what opens next). */
  onClose: () => void;
  /** Closes it for a dismiss (Escape, Close, a click outside the card). */
  onDismiss: () => void;
  onSelectMeta?: (meta: MetaPreview) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridWrapperRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const win = useRowWindow(scrollRef, gridWrapperRef, gridRef, items.length, CW_POPUP_ROW_WINDOW_OPTS);
  const windowed = items.slice(win.start, win.end);
  const onSelect = useMemo(
    () => (onSelectMeta ? (m: MetaPreview) => { onClose(); onSelectMeta(m); } : undefined),
    [onClose, onSelectMeta],
  );
  return (
    <RowOverlayShell
      title="Continue Watching"
      subtitle={items.length === 1 ? "1 in progress" : `${items.length} in progress`}
      onClose={onDismiss}
      scrollRef={scrollRef}
    >
      <div ref={gridWrapperRef} style={{ position: "relative", height: win.totalHeight }}>
        <div
          ref={gridRef}
          className="grid gap-4"
          style={{
            position: "absolute",
            top: win.offsetY,
            left: 0,
            right: 0,
            gridTemplateColumns: "repeat(var(--cw-popup-cols, 3), minmax(0, 1fr))",
          }}
        >
          {windowed.map((item) => (
            <ContinueWatchingCard key={item.id} item={item} onSelect={onSelect} addons={addons} inPopup />
          ))}
        </div>
      </div>
    </RowOverlayShell>
  );
}

// ---------------------------------------------------------------------------
// Discovery row — 10-column CSS Grid. 9 catalog items + 1 "View All" cell.
// ---------------------------------------------------------------------------

/** A poster's watch-progress track (round 12). Rating posters (RPDB,
 *  AIOMetadata's `/poster`) bake their rating chips into the bottom of the
 *  IMAGE, about the bottom 8.5% of its height, so a track pinned 7 px from the
 *  bottom sat across the chips. `.is-poster` (glass-cards.css) lifts it above
 *  that band on EVERY poster: the band cannot be detected from the url (any
 *  host can serve a rating poster, and a failed RPDB url falls back to a
 *  plain metahub one), and one fixed height keeps a row's bars in line.
 *  Shared by CatalogCard (Home and Search rows) and the catalog page's poster
 *  grid. `ratio` null renders nothing. */
export function PosterProgressTrack({ ratio }: { ratio: number | null }) {
  if (ratio == null) return null;
  return (
    <div className="aura-frost aura-frost-track is-poster" data-glass-light="rim">
      <div className="aura-frost-bar is-thin is-empty">
        <div
          className="h-full rounded-full bg-ln-accent"
          style={{ width: `${Math.max(0, Math.min(1, ratio)) * 100}%` }}
        />
      </div>
    </div>
  );
}

interface CatalogCardProps {
  meta: MetaPreview;
  onSelect?: (meta: MetaPreview) => void;
  /** Constrain the title/year block to a fixed height so cards are uniform —
   *  required by the View-all popup's row-virtualization (which derives row
   *  stride from one measured card), and by Home's row window for the same
   *  reason (via DiscoveryRow's `uniformHeight`). Search rows leave it off. */
  fixedTitle?: boolean;
}

export const CatalogCard = memo(function CatalogCard({ meta, onSelect, fixedTitle }: CatalogCardProps) {
  // Pull progress from the library context — drives the bottom progress
  // bar (partial) and the corner check (watched). Both are rendered as
  // unobtrusive overlays so they don't compete with the poster art.
  const progress = useLibraryProgress(meta.id);

  // Hover-vs-bind activation for the central mini-meta panel. Hover
  // mode is byte-equivalent to the previous inline handlers; bind mode
  // is opt-in via Settings. The card keeps its own click/context menu.
  const hover = useHoverCardActivation(meta);

  // Prefer the canonical cached meta-detail year over the catalog addon's
  // releaseInfo (which is wrong for some titles, e.g. Cinderella II shows
  // "2020" from the catalog vs "2002" in the meta). O(1) id→year index +
  // per-id snapshot: the card corrects itself once a hover/visit warms the
  // detail, and only re-renders when ITS year changes — no eager per-card
  // fetch, no cache-wide scan per write.
  const displayYear = useCanonicalReleaseYear(meta.id, meta.release_info ?? null);

  return (
    <button
      type="button"
      onClick={() => { closeHoverNow(); onSelect?.(meta); }}
      onContextMenu={(e) => {
        e.preventDefault();
        closeHoverNow();
        window.dispatchEvent(new CustomEvent("aura:card-context", {
          detail: { meta, x: e.clientX, y: e.clientY },
        }));
      }}
      {...hover}
      className="card-grow group flex flex-col gap-2 cursor-pointer card-contain text-left
                 focus:outline-none focus-visible:ring-2 focus-visible:ring-ln-accent/60 rounded-xl"
      data-meta-card={`${meta.media_type}:${meta.id}`}
      data-card-glow
    >
      <div
        className="relative overflow-hidden rounded-xl bg-white/5"
        style={{ aspectRatio: "2 / 3" }}
        data-card-art
      >
        {meta.poster ? (
          <ImageLoader catalog
            src={shrinkPoster(meta.poster)}
            alt={meta.name}
            draggable={false}
            className="absolute inset-0 w-full h-full"
            // `image-rendering: -webkit-optimize-contrast` nudges
            // Chromium / WebView2 to use a sharper resampling kernel
            // when downscaling. AIOMetadata's poster bitmaps bake the
            // % rating circles + IMDb tag onto the poster, so the
            // visible aliasing on those badges at 1080p is purely a
            // downscale artifact — this hint mitigates it without
            // changing the poster URL or asking for a higher-res
            // variant. No effect on hi-DPR / ultrawide where the
            // poster is rendered at or above its native resolution.
            imgClassName="w-full h-full object-cover [image-rendering:-webkit-optimize-contrast]"
            fallback={
              <div className="absolute inset-0 flex items-center justify-center text-white/20">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                  <path d="M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z" />
                </svg>
              </div>
            }
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-white/20">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z" />
            </svg>
          </div>
        )}

        {/* Watched / in-progress indicator — top-LEFT to avoid colliding
            with the quality badge (4K / HDR / 1080p) the addon stamps
            top-right and the rating tiles anchored bottom. Combines
            manual marks with library-derived progress (manualWatched
            wins when set). */}
        <WatchedBadge
          metaId={meta.id}
          mediaType={meta.media_type}
          material="frost"
          className="absolute top-2 left-2 z-10"
        />

        {/* In-progress bar, only when partially watched via library state.
            The badge above gives the AT-A-GLANCE signal; this bar adds
            fine-grained position info. Lifted above the rating chips. */}
        <PosterProgressTrack ratio={progress?.partial ? progress.ratio : null} />
        {/* The bezel: the cursor light's rim (glass-cards.css). */}
        <span aria-hidden className="aura-card-bezel" data-glass-light="rim" />
      </div>
      {/* Native browser tooltip surfaces the full title when the
          rendered text gets clipped by line-clamp-2 — common for
          sequel-heavy anime ("Demon Slayer: Kimetsu no Yaiba — Infinity
          Castle (Movie 2)") and long localized show names. Cheap
          universal solution; no extra components / no per-cell event
          handlers. Same pattern wired into CW + Library tiles below. */}
      {/* The fixed block is the tightest fit for its content: two title
          lines (19px x leading-tight 1.25 = 23.75px each, 47.5px), the
          year's mt-0.5 (2px) and one year line (15.5px x the inherited
          preflight 1.5 = 23.25px) make 72.75px, and 4.55rem is 72.8px.
          Measured in Chromium at 100 to 200% display scaling: layout is
          exact and nothing clips. PlaceholderCell and RowFailedNotice
          reserve the same block, and must change with it. */}
      {fixedTitle ? (
        <div className="h-[4.55rem] overflow-hidden">
          <p
            className="aura-card-title text-white/90 text-[19px] font-medium leading-tight line-clamp-2 text-center"
            title={meta.name}
          >
            {meta.name}
          </p>
          {displayYear && (
            <p className="text-white/55 text-[15.5px] mt-0.5 text-center font-mono">{displayYear}</p>
          )}
        </div>
      ) : (
        <>
          <p
            className="aura-card-title text-white/90 text-[19px] font-medium leading-tight line-clamp-2 text-center"
            title={meta.name}
          >
            {meta.name}
          </p>
          {displayYear && (
            <p className="text-white/55 text-[15.5px] mt-0.5 text-center font-mono">{displayYear}</p>
          )}
        </>
      )}
    </button>
  );
});

interface DiscoveryRowProps {
  title: string;
  items: MetaPreview[];
  loading?: boolean;
  onSelectMeta?: (meta: MetaPreview) => void;
  /** Catalog identifiers — when set, View-all click triggers a
   *  paginated fetch up to VIEW_ALL_TARGET (=100) items for the popup.
   *  Search-result rows (which paginate via search-specific extras)
   *  omit these and render only the items they were given. */
  addonUrl?:    string;
  catalogType?: string;
  catalogId?:   string;
  /** Search-result rows: enables a "View all" that re-fetches the
   *  SAME search catalog with a `skip` param present, which flips a
   *  skip-aware addon (AI Search) out of its fast 10-item preview into
   *  the full result set. Distinct from the catalog (addonUrl/…)
   *  pagination path — search uses a search-specific extra. */
  searchExpand?: {
    addonUrl:  string;
    mediaType: string;
    catalogId: string;
    query:     string;
  };
  /** The catalog request FAILED, as opposed to answering with an empty
   *  catalog (which still hides the row). The row keeps its place and says
   *  so, with a Retry button when `onRetry` is set, instead of vanishing. */
  failed?: boolean;
  /** Refetch just this row. Home's Retry passes `fetch_catalog` its `force`,
   *  so the request goes out even while Rust's per-catalog cooldown from the
   *  failure is still running. */
  onRetry?: () => void;
  /** Every state is exactly as tall as every other: cards get the fixed
   *  title block, and the skeleton and failed states reserve it too, as
   *  every state reserves the loaded row's "View all" in its header. Home
   *  sets this because its row window derives one stride from one measured
   *  row, so a row of any other height would shift every row below it (and
   *  a successful Retry would reflow the page). Search rows leave it off. */
  uniformHeight?: boolean;
  /** Told when this row's View-all popup opens and closes, with `rowKey`.
   *  The popup lives in the row, so a windowed parent (Home) keeps the row
   *  mounted while it is open. Must be stable to keep this row memoized. */
  onOverflowChange?: (rowKey: string, open: boolean) => void;
  rowKey?: string;
}

export const DiscoveryRow = memo(function DiscoveryRow(
  {
    title, items, loading, onSelectMeta, addonUrl, catalogType, catalogId, searchExpand,
    failed, onRetry, uniformHeight, onOverflowChange, rowKey,
  }: DiscoveryRowProps
) {
  const [overflowOpen, setOverflowOpen]   = useState(false);
  const [overflowItems, setOverflowItems] = useState<MetaPreview[] | null>(null);
  const [overflowLoading, setOverflowLoading] = useState(false);

  // Reported from an effect rather than the open/close handlers so the
  // close also fires when the row unmounts with its popup open (a rebuilt
  // list), and the parent is never left holding a pin for a dead row.
  useEffect(() => {
    if (!overflowOpen || rowKey === undefined || !onOverflowChange) return;
    onOverflowChange(rowKey, true);
    return () => onOverflowChange(rowKey, false);
  }, [overflowOpen, rowKey, onOverflowChange]);

  // Defensive dedupe by `${media_type}:${id}`. Some addons (notably AI
  // Search) occasionally return the same series twice in one catalog
  // response, observed in production for "jjk" (series:tt12343534 x2),
  // which crashed React with "Encountered two children with the same
  // key". First occurrence wins, preserving native order. Memoized on
  // `items` (and declared above the early returns, as hooks must be): the
  // row re-renders for its popup state and the parent's window steps, and
  // the walk and the visible slice only change with the items.
  const dedupedItems = useMemo(() => {
    const seen = new Set<string>();
    const out: MetaPreview[] = [];
    for (const m of items) {
      const k = `${m.media_type}:${m.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(m);
    }
    return out;
  }, [items]);

  // The home row renders up to HOME_VISIBLE = 10 items. At 1080p only
  // the first 8 are actually visible (CSS hides 9-10 via :nth-child),
  // so we offer the View-all popup whenever the catalog has at least
  // one item (the popup paginates up to 100 lazily on click).
  const visible = useMemo(() => dedupedItems.slice(0, HOME_VISIBLE), [dedupedItems]);

  // Skeleton — render exactly 10 placeholder cells.
  if (loading && items.length === 0) {
    return (
      <RowFrame title={title} reserveSubtitle={uniformHeight}>
        {Array.from({ length: HOME_VISIBLE }).map((_, i) => (
          <PlaceholderCell key={i} withTitle={uniformHeight} />
        ))}
      </RowFrame>
    );
  }

  if (failed && items.length === 0) {
    return (
      <RowFrame
        title={title}
        overlay={<RowFailedNotice onRetry={onRetry} withTitle={uniformHeight} />}
        reserveSubtitle={uniformHeight}
      >
        {Array.from({ length: HOME_VISIBLE }).map((_, i) => (
          <PlaceholderCell key={i} failed withTitle={uniformHeight} />
        ))}
      </RowFrame>
    );
  }

  if (items.length === 0) return null;

  const canPaginate = !!(addonUrl && catalogType && catalogId);
  // A catalog row can still expand beyond what's loaded if it's wired
  // to fetch_catalog_paginated. If it isn't (search rows), only show
  // View all when the loaded items already exceed the visible cells.
  // Catalog rows expand via fetch_catalog_paginated. Search rows
  // expand via the skip-param re-fetch (searchExpand). Either way the
  // preview is only ~10 and the expanded set is larger, so offer
  // "View all" whenever there are items; a plain search row with no
  // expand path only offers it once the loaded items overflow the
  // visible cells.
  const hasOverflow = canPaginate
    ? dedupedItems.length > 0
    : searchExpand
      ? dedupedItems.length >= HOME_VISIBLE
      : dedupedItems.length > 8;

  const cacheKey = canPaginate
    ? `${addonUrl}|${catalogType}|${catalogId}`
    : searchExpand
      ? `search:${searchExpand.addonUrl}|${searchExpand.mediaType}|${searchExpand.catalogId}|${searchExpand.query}`
      : null;

  const handleViewAll = async () => {
    setOverflowOpen(true);

    // Cached (either path) → render immediately.
    if (cacheKey) {
      const cached = catalogPaginationCache.get(cacheKey);
      if (cached) {
        // LRU touch so the actively-used catalogs survive the 16-entry cap.
        catalogPaginationCache.delete(cacheKey);
        catalogPaginationCache.set(cacheKey, cached);
        setOverflowItems(cached);
        return;
      }
    }

    // Plain search row with no expand path — show what's in hand.
    if (!canPaginate && !searchExpand) {
      setOverflowItems(dedupedItems);
      return;
    }

    const dedupe = (more: MetaPreview[]): MetaPreview[] => {
      const popupSeen = new Set<string>();
      const out: MetaPreview[] = [];
      for (const m of more) {
        const k = `${m.media_type}:${m.id}`;
        if (popupSeen.has(k)) continue;
        popupSeen.add(k);
        out.push(m);
      }
      return out;
    };

    setOverflowLoading(true);
    try {
      let merged: MetaPreview[];
      if (canPaginate) {
        const more = await invoke<MetaPreview[]>("fetch_catalog_paginated", {
          addonUrl,
          catalogType,
          catalogId,
          target: VIEW_ALL_TARGET,
        });
        // Rust already de-dupes, but a cross-page collision can slip
        // through if items shifted upstream during pagination.
        merged = dedupe(more);
      } else {
        // Search "View all" — re-fetch the SAME catalog WITH a skip
        // param present (Rust appends &skip=0). Per the addon
        // contract the skip value is irrelevant; its presence flips a
        // skip-aware addon out of the fast 10-item preview into the
        // full result set. Falls back to the preview if the addon
        // returns nothing.
        const more = await invoke<MetaPreview[]>("fetch_search_catalog_expanded", {
          addonUrl:  searchExpand!.addonUrl,
          mediaType: searchExpand!.mediaType,
          catalogId: searchExpand!.catalogId,
          query:     searchExpand!.query,
        });
        const deduped = dedupe(more);
        merged = deduped.length > 0 ? deduped : dedupedItems;
      }
      if (cacheKey) {
        // Bounded LRU (~16 catalogs): each entry holds up to 100 MetaPreview
        // objects, so an unbounded session map of View-all results was a slow
        // heap leak. The result re-paginates cheaply, so eviction is invisible.
        if (catalogPaginationCache.size >= 16 && !catalogPaginationCache.has(cacheKey)) {
          const oldest = catalogPaginationCache.keys().next().value;
          if (oldest !== undefined) catalogPaginationCache.delete(oldest);
        }
        catalogPaginationCache.set(cacheKey, merged);
      }
      setOverflowItems(merged);
    } catch {
      // Fall back to the items we already have so the popup isn't
      // blank on a transient network error.
      setOverflowItems(dedupedItems);
    } finally {
      setOverflowLoading(false);
    }
  };

  const closeOverflow = () => {
    setOverflowOpen(false);
    setOverflowItems(null);
    setOverflowLoading(false);
  };

  return (
    <>
      <RowFrame
        title={title}
        subtitle={hasOverflow ? "View all" : undefined}
        onSubtitleClick={hasOverflow ? handleViewAll : undefined}
        reserveSubtitle={uniformHeight}
      >
        {visible.map((meta) => (
          <CatalogCard
            key={`${meta.media_type}:${meta.id}`}
            meta={meta}
            onSelect={onSelectMeta}
            fixedTitle={uniformHeight}
          />
        ))}
      </RowFrame>
      {overflowOpen && (
        <CatalogOverlay
          title={title}
          items={overflowItems ?? dedupedItems}
          loading={overflowLoading}
          onClose={closeOverflow}
          onSelectMeta={onSelectMeta}
        />
      )}
    </>
  );
});

/** One empty poster cell, the same box as a CatalogCard's poster: the
 *  shimmering skeleton while its row loads, a faint static outline once the
 *  row has failed. `withTitle` also reserves the card's fixed title block
 *  (CatalogCard's `fixedTitle`: h-[4.55rem] under a gap-2), so an empty
 *  row is exactly as tall as a loaded one. */
function PlaceholderCell({ failed, withTitle }: { failed?: boolean; withTitle?: boolean }) {
  const poster = (
    <div
      className={failed
        ? "rounded-xl border border-white/6 bg-white/2"
        : "rounded-xl bg-white/5 image-loader-skeleton"}
      style={{ aspectRatio: "2 / 3" }}
    />
  );
  if (!withTitle) return poster;
  return (
    <div className="flex flex-col gap-2">
      {poster}
      <div className="h-[4.55rem]" />
    </div>
  );
}

/** A failed row's message, centered over its empty poster cells. */
function RowFailedNotice({ onRetry, withTitle }: { onRetry?: () => void; withTitle?: boolean }) {
  return (
    <div
      // With the title block reserved, pad it off (4.55rem block + the
      // 0.5rem gap) so the message sits on the posters, not below them.
      className={`absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center
                  ${withTitle ? "pb-[5.05rem]" : ""}`}
    >
      <p className="text-white/55 text-sm">Couldn't load this catalog.</p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          // 1 px less padding a side: the glass draws a 1 px border.
          className="aura-glass-flat aura-glass-press px-[11px] py-[5px] rounded-full text-xs font-medium
                     text-white/80 hover:text-white"
        >
          Retry
        </button>
      )}
    </div>
  );
}

/** The accent chevron of a row's "View all" control (glass-cards.css
 *  `.aura-row-viewall svg`): DiscoveryRow's and Continue Watching's. */
function ViewAllChevron() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

/** The hover underglow's two slots (cardGlow.ts), the FIRST children of a
 *  row's <section data-card-glow-host> so they paint under every card in it.
 *  Empty and transparent until a card in the row is hovered. */
function CardGlowSlots() {
  return (
    <>
      <div aria-hidden className="aura-card-glow" />
      <div aria-hidden className="aura-card-glow" />
    </>
  );
}

// ---------------------------------------------------------------------------
// RowFrame — header + grid body. Subtitle becomes a clickable
// "View all N →" affordance when an onSubtitleClick is provided.
// ---------------------------------------------------------------------------

function RowFrame({
  title, subtitle, onSubtitleClick, overlay, reserveSubtitle, children,
}: {
  title: string;
  subtitle?: string;
  onSubtitleClick?: () => void;
  /** Laid over the grid body (a failed row's message). Kept OUT of the
   *  grid: a grid child would count toward the `:nth-child(n+9)` rule
   *  that hides cells 9 and 10 below 2400 px. */
  overlay?: ReactNode;
  /** With no subtitle, still lay out the "View all" button, invisible and
   *  inert, so the header is the height a loaded row's is. The button's
   *  line box, baseline-aligned against the title's, reaches 0.5 px below
   *  it, and DiscoveryRow's `uniformHeight` promises every state one height.
   *  The SAME markup rather than a fixed header height, so the two can
   *  never disagree whatever the fonts' metrics. */
  reserveSubtitle?: boolean;
  children: React.ReactNode;
}) {
  const reserved = !subtitle && !!reserveSubtitle;
  const shownSubtitle = reserved ? "View all" : subtitle;
  const asButton = !!onSubtitleClick || reserved;
  // Pull the digits out of the subtitle ("View all 24" → "24") so we
  // can render the count in a brighter colour while keeping the
  // surrounding label muted — same emphasis pattern the previous
  // "<N> total" subtitle used.
  const m = shownSubtitle ? /^(.*?)(\d[\d,]*)(.*)$/.exec(shownSubtitle) : null;
  // The button is a small flat glass control (round 9, glass-cards.css
  // .aura-row-viewall): mono label, accent chevron.
  const chevron = asButton ? <ViewAllChevron /> : null;
  const subtitleContent = m ? (
    <>
      <span>{m[1]}<span className="text-white/95 font-semibold">{m[2]}</span>{m[3]}</span>
      {chevron}
    </>
  ) : (
    <>
      <span>{shownSubtitle}</span>
      {chevron}
    </>
  );

  const grid = (
    <div
      className="grid aura-catalog-row"
      // Column template + gap come from CSS vars in App.css. Ultrawide:
      // 10 equal columns / 14 px gap. < 2400 px: 8 equal columns / 8 px
      // gap with a :nth-child rule hiding items 9-10. Items beyond 8
      // still mount in the React tree so the View-all popup has access
      // to the full loaded list.
      style={{
        gridTemplateColumns: "var(--catalog-grid-template)",
        gap: "var(--catalog-gap)",
      }}
    >
      {children}
    </div>
  );

  return (
    <section className="relative px-6" data-card-glow-host>
      <CardGlowSlots />
      <div className="flex items-center justify-between gap-3 mb-3 px-1">
        <h3 ref={bleedTitleRef} data-glass-light="text" className="aura-row-title text-2xl font-semibold tracking-tight">{title}</h3>
        {shownSubtitle && (
          asButton ? (
            <button
              type="button"
              onClick={onSubtitleClick}
              // Reserved: `invisible` (visibility: hidden) also takes it out
              // of the tab order and the accessibility tree.
              aria-hidden={reserved || undefined}
              tabIndex={reserved ? -1 : undefined}
              data-glass-light="control"
              className={`aura-glass-flat aura-row-viewall shrink-0 font-mono tabular-nums
                         focus:outline-none${reserved ? " invisible" : ""}`}
            >
              {subtitleContent}
            </button>
          ) : (
            <p className="text-[13px] font-mono tabular-nums tracking-wide text-white/55">
              {subtitleContent}
            </p>
          )
        )}
      </div>
      {overlay ? <div className="relative">{grid}{overlay}</div> : grid}
    </section>
  );
}

// ---------------------------------------------------------------------------
// CatalogOverlay — Stremio-style "View all" popup. Triggered from the
// clickable subtitle on a DiscoveryRow; shows every item currently
// loaded for that catalog in a multi-row poster grid. Sized larger on
// ultrawide via CSS vars (--catalog-popup-w / -h / -cols) so the user
// can see ~6 columns × 4-5 rows at once on a wide display, with a
// tighter 4-column layout at 1080p.
//
// Animation + backdrop pattern mirrors CalendarView's DayOverlay so
// the two surfaces feel consistent. ESC + click-outside both close.
// ---------------------------------------------------------------------------

// Stable options for the popup's row-window hook. Module-level so the hook's
// layout effect (which deps on resolveCols) doesn't recreate its ResizeObserver
// every render. Column count is CSS-var-driven (--catalog-popup-cols).
const POPUP_ROW_WINDOW_OPTS = {
  gap: 16, // gap-4
  estRowStride: 470,
  resolveCols: (_w: number, grid: HTMLElement | null) => {
    const raw = grid ? getComputedStyle(grid).getPropertyValue("--catalog-popup-cols").trim() : "";
    return parseInt(raw, 10) || 4;
  },
};

function CatalogOverlay({
  title, items, loading, onClose, onSelectMeta,
}: {
  title: string;
  items: MetaPreview[];
  /** When true the overlay shows a skeleton grid + "Loading…" subtitle.
   *  Caller flips this on while the View-all paginated fetch is in
   *  flight; the items prop is the placeholder list shown if pagination
   *  fails. */
  loading?: boolean;
  onClose: () => void;
  onSelectMeta?: (meta: MetaPreview) => void;
}) {
  // Shared filter / sort state for the overlay grid. Mirrors the
  // pattern used by Library / Queue / Discover so the affordance feels
  // identical across browseable surfaces.
  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);
  const filteredItems = useMemo(
    () => applyFilters(items, filters),
    [items, filters],
  );

  // Row-virtualization for the (up to 100-item) popup grid. Column count is
  // CSS-var-driven (--catalog-popup-cols), so resolveCols reads it off the grid.
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridWrapperRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const win = useRowWindow(scrollRef, gridWrapperRef, gridRef, filteredItems.length, POPUP_ROW_WINDOW_OPTS);
  const windowed = filteredItems.slice(win.start, win.end);
  // A shrinking filter can leave the window pointing past the new end → reset.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [filters]);

  return (
    <RowOverlayShell
      title={title}
      subtitle={loading
        ? "Loading…"
        : filteredItems.length === items.length
          ? (items.length === 1 ? "1 item" : `${items.length} items`)
          : `${filteredItems.length} of ${items.length} items`}
      headerExtra={items.length > 0
        ? <FilterMenu items={items} state={filters} onChange={setFilters} />
        : undefined}
      onClose={onClose}
      scrollRef={scrollRef}
    >
      {loading && items.length === 0 ? (
        <div
          className="grid gap-4"
          style={{ gridTemplateColumns: "repeat(var(--catalog-popup-cols), minmax(0, 1fr))" }}
        >
          {Array.from({ length: 12 }).map((_, i) => (
            <div
              key={`skeleton-${i}`}
              className="rounded-xl bg-white/5 image-loader-skeleton"
              style={{ aspectRatio: "2 / 3" }}
            />
          ))}
        </div>
      ) : (
        // Spacer reflects the full list height; only viewport rows mount.
        <div ref={gridWrapperRef} style={{ position: "relative", height: win.totalHeight }}>
          <div
            ref={gridRef}
            className="grid gap-4"
            style={{
              position: "absolute",
              top: win.offsetY,
              left: 0,
              right: 0,
              gridTemplateColumns: "repeat(var(--catalog-popup-cols), minmax(0, 1fr))",
            }}
          >
            {windowed.map((meta) => (
              <CatalogCard
                key={`${meta.media_type}:${meta.id}`}
                meta={meta}
                fixedTitle
                onSelect={onSelectMeta ? (m) => { onClose(); onSelectMeta(m); } : undefined}
              />
            ))}
          </div>
        </div>
      )}
      {!loading && filteredItems.length === 0 && items.length > 0 && (
        <div className="text-center py-10 text-white/55 text-sm">
          No items match the current filter.
        </div>
      )}
    </RowOverlayShell>
  );
}

/** Panels that float above a View all popup and close on Escape themselves. */
const TOP_PANEL_SELECTOR =
  "[data-downloads-panel], [data-service-status-panel], [data-notifications-panel]";

/** Whether the View all popup whose card is `card` is the top layer, so a
 *  key with no better owner is its own: no card context menu, no other
 *  modal dialog, no Detail page or player over it, no title-bar panel. */
function rowOverlayOnTop(card: HTMLElement): boolean {
  if (document.querySelector("[data-aura-context-menu]")) return false;
  for (const m of document.querySelectorAll('[aria-modal="true"]')) {
    if (m !== card) return false;
  }
  if (card.closest("[data-glass-covered]")) return false;
  if (document.documentElement.classList.contains("playing-video")) return false;
  return !document.querySelector(TOP_PANEL_SELECTOR);
}

/** The scroll position a scroll key moves `body` to, or null for any other
 *  key. `onButton`: Space presses a button rather than paging. */
function rowOverlayScrollTop(key: string, shift: boolean, body: HTMLElement, onButton: boolean): number | null {
  const page = Math.max(40, body.clientHeight * 0.875);
  switch (key) {
    case "PageDown": return body.scrollTop + page;
    case "PageUp": return body.scrollTop - page;
    case "End": return body.scrollHeight;
    case "Home": return 0;
    case "ArrowDown": return body.scrollTop + 40;
    case "ArrowUp": return body.scrollTop - 40;
    case " ": return onButton ? null : body.scrollTop + (shift ? -page : page);
    default: return null;
  }
}

/** The card's tab stops, in document order, visible ones only. */
function rowOverlayFocusables(card: HTMLElement): HTMLElement[] {
  return Array.from(card.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((el) => el.getClientRects().length > 0);
}

/** The "View all" popup's frame, shared by a catalog row's popup and
 *  Continue Watching's: the dim as a sibling layer, the menu-tier glass card
 *  (`--catalog-popup-w` / `-h`), a header (title, subtitle, `headerExtra`,
 *  Close) and the scrolling body the caller's row window reads through
 *  `scrollRef`. A modal dialog: a click outside the card closes it, Escape
 *  closes it from a window CAPTURE listener (stopped, so App's Escape ladder
 *  never also closes the page under it) unless a layer above it owns the key
 *  (a card's context menu, a confirm dialog, a Detail page, the player or a
 *  title-bar panel), focus moves into the body on open and back to the opener
 *  (the row's View all) on a dismiss, never when a title is picked, Tab wraps
 *  inside the card (also after focus dropped to <body>), and the scroll keys
 *  scroll the body, never Home behind it. */
function RowOverlayShell({
  title, subtitle, headerExtra, onClose, scrollRef, children,
}: {
  title: string;
  subtitle: string;
  headerExtra?: ReactNode;
  onClose: () => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const [opening, setOpening] = useState(true);
  const cardRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Set by the dismiss paths only (Escape, Close, a click outside the card).
  // Picking a title also unmounts the popup, but focus then belongs to what
  // opens next (a Detail page), never back on the row's View all.
  const dismissedRef = useRef(false);
  const dismiss = useCallback(() => {
    dismissedRef.current = true;
    onClose();
  }, [onClose]);

  // Two rAF ticks = one painted frame; lets the initial opacity/scale
  // commit before we transition to the entered state.
  useEffect(() => {
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setOpening(false));
    });
    return () => { cancelAnimationFrame(outer); cancelAnimationFrame(inner); };
  }, []);

  // Focus: into the scrolling body on open (so PageDown / End / Space scroll
  // the popup at once), back to the opener on a dismiss. The opener is whatever
  // held focus when the popup mounted: the row's "View all" (a click focuses
  // a button). Restored only when focus is still ours to give back (inside
  // the card, or dropped to <body> by the unmount), never taken from
  // something the user moved to. A layout cleanup, so it runs before the
  // card leaves the DOM. The opener lives in a ref and is never taken from
  // inside the card: StrictMode (dev) runs this effect twice on mount, and
  // the second run would otherwise record the popup's own body, which is
  // gone by the time focus is handed back.
  const openerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const card = cardRef.current;
    const a = document.activeElement;
    if (a instanceof HTMLElement && !(card && card.contains(a))) openerRef.current = a;
    scrollRef.current?.focus({ preventScroll: true });
    return () => {
      const opener = openerRef.current;
      const now = document.activeElement;
      const ours = !now || now === document.body || (card != null && card.contains(now));
      if (dismissedRef.current && ours && opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [scrollRef]);

  // Escape: a window CAPTURE listener, stopped, so App's Escape ladder (a
  // bubble listener) never also closes the page under the popup. It yields to
  // a layer above it: a card's context menu (its own capture listener runs
  // next, closes only the menu and stops the key), a confirm dialog (same),
  // a Detail page opened over Home (the view wrapper is `data-glass-covered`
  // then; App's ladder closes the Detail page first) and the player.
  // A title-bar or rail panel opened over the popup (Downloads, Service
  // status, the Notifications sheet) has its own capture listener,
  // registered after this one: `rowOverlayOnTop` leaves it the key.
  //
  // The same listener takes a key that arrives with focus DROPPED to <body>
  // while the popup is on top: a card's context menu (rendered in the app
  // shell, outside the card) unmounts its focused item, and removing a card
  // (its X, the last one in the list included) removes the focused button.
  // The key then never reaches the card's own handler, so Tab walked out to
  // the controls behind the dialog and the scroll keys went elsewhere. Focus
  // goes back to the body, Tab lands on the card's first (Shift: last) stop,
  // and a scroll key scrolls the body.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const card = cardRef.current;
      if (!card || !rowOverlayOnTop(card)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
        return;
      }
      const a = document.activeElement;
      if (a && a !== document.body) return;
      const body = scrollRef.current;
      if (!body) return;
      body.focus({ preventScroll: true });
      if (e.key === "Tab") {
        const focusables = rowOverlayFocusables(card);
        e.preventDefault();
        (e.shiftKey ? focusables[focusables.length - 1] : focusables[0])?.focus();
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const top = rowOverlayScrollTop(e.key, e.shiftKey, body, false);
      if (top == null) return;
      e.preventDefault();
      body.scrollTo({ top });
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [dismiss, scrollRef]);

  // Keys that reach the card from outside its body (the header, or the card
  // itself after a click on the header): Tab wraps inside the card, and the
  // scroll keys scroll the body. Without this a scroll key scrolled Home
  // behind the popup (the popup lives inside Home's scroller). Keys from
  // inside the body scroll it natively; form fields, composite widgets (the
  // filter menu's inputs) and keys inside a header scroller (the filter
  // menu's panel) keep their keys.
  const onCardKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const card = cardRef.current;
    const body = scrollRef.current;
    if (!card || !body) return;
    const t = e.target as HTMLElement;
    if (e.key === "Tab") {
      const focusables = rowOverlayFocusables(card);
      if (focusables.length === 0) { e.preventDefault(); return; }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const follows = (el: HTMLElement) => !!(t.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (e.shiftKey) {
        if (t === first || !focusables.some((el) => !follows(el) && el !== t)) {
          e.preventDefault();
          last.focus();
        }
      } else if (t === last || !focusables.some(follows)) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (body.contains(t)) return;
    if (t.closest('input, textarea, select, [contenteditable="true"], [role="slider"], [role="radiogroup"], [role="listbox"], [role="spinbutton"], [role="menu"]')) return;
    // Space on a button presses it; on the card itself it pages.
    const onButton = !!t.closest("button, a, [role='button'], [role='switch']");
    const top = rowOverlayScrollTop(e.key, e.shiftKey, body, onButton);
    if (top == null) return;
    // A key from inside a scroller of its own in the header (the Filter &
    // Sort dropdown's chip panel, `max-h-[70vh] overflow-y-auto`) scrolls
    // that scroller natively, its nearest one, never the grid behind it.
    // Read only for a key that would be taken, from the target up to the card.
    // At its end the native key would chain past it to Home's scroller (the
    // card itself is overflow hidden), so there the key is only stopped.
    for (let el: HTMLElement | null = t; el && el !== card; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 1) {
        const oy = getComputedStyle(el).overflowY;
        if (oy === "auto" || oy === "scroll") {
          const up = e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home" || (e.key === " " && e.shiftKey);
          const canMove = up ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
          if (!canMove) e.preventDefault();
          return;
        }
      }
    }
    e.preventDefault();
    body.scrollTo({ top });
  }, [scrollRef]);

  return (
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center p-6"
      onClick={dismiss}
    >
      {/* The dim + blur is a SIBLING layer, not the wrapper: a backdrop-filter
          on an ancestor would blind the card's own glass. */}
      <div
        aria-hidden
        className="absolute inset-0"
        style={{
          backgroundColor: opening ? "transparent" : "rgba(0,0,0,0.80)",
          backdropFilter: opening ? "blur(0px)" : "blur(8px)",
          transition: "background-color 200ms ease, backdrop-filter 200ms ease",
        }}
      />
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        // Focusable (not in the tab order) so a click on the header keeps the
        // keys here: with focus dropped to <body>, the scroll keys went to the
        // scroller last clicked, Home's.
        tabIndex={-1}
        onKeyDown={onCardKeyDown}
        // The shared floating glass (menu tier). Too large for a Liquid lens,
        // so it keeps the CSS face (liquidGlass.ts MAX_AREA).
        className="aura-float-glass relative rounded-2xl flex flex-col overflow-hidden focus:outline-none"
        style={{
          width:    "var(--catalog-popup-w)",
          maxHeight: "var(--catalog-popup-h)",
          opacity: opening ? 0 : 1,
          transform: opening ? "scale(0.92)" : "scale(1)",
          transition: "opacity 280ms 60ms cubic-bezier(0.2, 0.8, 0.2, 1), transform 280ms 60ms cubic-bezier(0.2, 0.8, 0.2, 1)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 px-6 py-5 shrink-0
                        border-b border-white/8">
          <div>
            <h2 id={titleId} className="text-white/90 text-lg font-semibold tracking-tight">{title}</h2>
            {/* White 0.55: the floor for text on glass. */}
            <p className="text-white/55 text-sm mt-0.5">{subtitle}</p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {headerExtra}
            <button
              onClick={dismiss}
              aria-label="Close"
              className="aura-glass-flat aura-glass-press w-8 h-8 rounded-full flex items-center justify-center
                         text-white/50 hover:text-white"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
              </svg>
            </button>
          </div>
        </div>

        {/* Body. A catalog's poster grid takes its column count from
            --catalog-popup-cols (6 ultrawide, 4 at 1080p). Filter &
            sort now lives as a hover/pin dropdown in the header (see
            <FilterMenu/>) and floats ABOVE this grid, so the grid uses
            the popup's full width instead of reserving a sidebar. */}
        {/* flex-1 + min-h-0 + overflow-y-auto = robust column scroll.
            Do NOT use h-full here: a % height resolved against a flex
            item whose size comes only from the popup's max-height (no
            explicit height) is unreliable in WebView2 — it collapses to
            auto and the popup just clips. That broke the search
            View-all (mounts tall in one synchronous render, unlike
            paginated catalogs that re-render tall after a fetch). */}
        {/* tabIndex -1: focused on open, so the scroll keys scroll it.
            overscroll-behavior contain: a wheel or key at either end never
            chains to Home behind (wheelSmooth.ts honours it too). */}
        <div
          ref={scrollRef}
          tabIndex={-1}
          className="flex-1 min-h-0 overflow-y-auto p-6 focus:outline-none"
          style={{
            scrollbarWidth: "thin",
            scrollbarColor: "rgba(255,255,255,0.08) transparent",
            overscrollBehavior: "contain",
          }}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
