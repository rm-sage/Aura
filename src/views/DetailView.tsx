// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { episodeDayMs, titleDayMs } from "../calendarDay";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import { createPortal, flushSync } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import type {
  AddonEntry,
  MetaPreview,
  MetaDetail,
  StreamEntry,
  StreamFetchResult,
  StreamMessage,
  StreamMetadata,
  VideoEntry,
} from "../types";
import { isVideoAired } from "../types";
import { computeReleaseCountdowns, describeReleaseBasis, formatCountdown, inTheatersHover, isInTheaters, nextAiringEpisode, releaseDayWhere, useAvailableEarlyVersion, useCountdownNow, useMovieEarly, type ReleaseBasis } from "../releaseCountdown";
import ReleaseBasisTag, { EarlyReleaseTag } from "../ReleaseBasisTag";
import {
  classifyMovieStreams,
  describeMovieEarly,
  earlyRecordFor,
  earlyTag,
  isDigitalReleaseFilterNotice,
  isOutEarly,
  isVerifiedFlag,
  noteMovieCheck,
  EARLY_CHECKING_HOVER,
  EARLY_CHECKING_HOVER_ESTIMATE,
  type MovieEarlyEvidence,
  type MovieEarlyRecord,
} from "../movieEarly";
import { countEpisodeEvidence, noteStreamsFound } from "../availableEarly";
import { useMovieReleaseDates } from "../releaseDates";
import EpisodeAirChip from "../EpisodeAirChip";
import { loadAuraSettings, saveAuraSettings, streamQueryAddons } from "../auraSettings";
import { useReleaseSignal } from "../releaseSignalStore";
import { fetchReleaseSignal } from "../releaseSearch";
import { electMetaAddons, isStreamProvider } from "../addonElection";
import { isAnimeMeta, markAnimeId, typeLabel } from "../aiometadata";
import { dedupedInvoke } from "../invokeDedupe";
import { buildStreamMenu, type StreamMenuContext } from "../downloadsMenu";
import { getMetaDetail, keptWithoutStreams, peekRichestCachedDetailById, TTL_EMBEDDED_STREAMS_MS } from "../metaCache";
import DetailHud from "../DetailHud";
import DetailFacts from "../DetailFacts";
import { resolveCourMalIds, type CourRef } from "../animeExtras";
import { getAnilistMatchesVersion, getAnilistPick, subscribeAnilistMatches } from "../anilistMatches";
import { PersistentCache } from "../persistentCache";
import { BarTooltip, episodeTag, formatProgressPct, type BarTip } from "../progressBar";
import PersonGrid from "../PersonGrid";
import SeasonSelect from "../SeasonSelect";
import FillerRecapTags from "../FillerRecapTags";

// 7-day cache for the aggregate ratings. RT/Metacritic values shift on
// the order of weeks for theatrical releases and never for older
// titles, so a week between refreshes is safe and saves ~1 invoke per
// detail open across re-uses of the same library.
const ratingsCache = new PersistentCache<{ source: string; value: string }[]>({
  storageKey: "aura:ratings-cache:v1",
  ttlMs:      7 * 24 * 60 * 60 * 1000,
  maxEntries: 800,
});

// Short-lived in-memory cache for fetch_streams results, keyed by the
// same composite that drives the dedupedInvoke key (addon URL set +
// media_type + targetId). Survives DetailView remounts so the user
// closing and reopening the same episode within a couple of minutes
// doesn't pay another 5-30s multi-addon stream fan-out — that's the
// #1 perceived-latency hit on the Detail flow per the audit.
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
// 32 — each entry holds a full stream list, so the smaller cap trims the
// steady-state working set with no correctness impact, only eviction timing.)
const STREAM_CACHE_MAX = 12;
const streamCache = new Map<string, CachedStreams>();
function streamCachePut(key: string, result: StreamFetchResult): void {
  // Soft cap: drop the oldest entry when full so we don't grow
  // unboundedly across a long session of clicking around.
  if (streamCache.size >= STREAM_CACHE_MAX) {
    const oldestKey = streamCache.keys().next().value;
    if (oldestKey != null) streamCache.delete(oldestKey);
  }
  streamCache.set(key, { result, ts: Date.now() });
}
function streamCacheGet(key: string): StreamFetchResult | null {
  const hit = streamCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > STREAM_CACHE_TTL_MS) {
    streamCache.delete(key);
    return null;
  }
  return hit.result;
}
// Drop a single entry — the "Refresh streams" button forces this for
// the active query so the next read misses the cache and pays a fresh
// multi-addon fan-out instead of replaying the stale snapshot.
function streamCacheDelete(key: string): void {
  streamCache.delete(key);
}

// Library / Queue toggles: hold the "Remove from ..." swap off after a press
// (styles/swap-label.css). The press leaves the button hovered (and, from
// the keyboard, :focus-visible), so without a hold an add flipped it straight
// into the rose remove state: "In Library" / "In Queue" never showed and a
// second press removed the title. The hover hold ends when the pointer
// leaves (not a touch pointer: a tap's leave comes before its click, and the
// tap's sticky :hover would show the remove label) or on blur, but a blur
// keeps it while a mouse or pen still rests on the button (Alt+Tab, a toast
// taking focus: the pointer never left, so no fresh hover). The focus hold
// ends on blur or a fresh focus, so a mouse-focused button never grows into
// the remove label on a later keypress. Plain DOM attributes React does not
// own, so a re-render keeps them. The hover hold is set only for a pointer
// press (detail > 0) or a keyboard press on a button the pointer is over: a
// keyboard press with the pointer elsewhere would otherwise keep it until a
// leave, so the next real hover showed "In Library" while a click removed it.
// A press also holds every OTHER toggle in the row (`data-swap-hold="row"`):
// the pressed button's label changes with no width transition, the centred
// row re-centres at once and Chromium's layout-driven hover re-test can put a
// still pointer on a neighbour, which must not grow into "Remove from ..."
// with no fresh hover. That hold ends on the neighbour's first real
// pointermove (a layout-driven hover update sends none) or its leave.
// Every click after the first of a multi-click (detail >= 2) on any button in
// the row is dropped (isMultiClick): a double-click is one intent, and its
// second click either landed on the same button (the label narrows evenly on
// both sides, so its centre stays put) and undid the add, or landed on
// whatever the re-centre put under the pointer. A single click or tap is never
// dropped, however soon it follows a press, and a keyboard click (detail 0)
// never is.
const swapLastPointer = new WeakMap<Element, string>();
function holdSwapLabel(e: { currentTarget: Element; detail: number }): void {
  const el = e.currentTarget;
  if (e.detail > 0 || el.matches(":hover")) el.setAttribute("data-swap-hold", "");
  else el.removeAttribute("data-swap-hold");
  el.setAttribute("data-swap-focus-hold", "");
  const row = el.parentElement;
  if (row) holdRowToggles(row, el);
}
// The row hold on every toggle in the action row but `except`. Also set with
// no press, whenever the row changes width on its own (useActionRowHold): the
// Watch Trailer button mounting once a slow meta detail lands, its label
// turning into "Loading trailer..." and each "Setting up... N%" step, an
// add or remove made elsewhere. Each re-centres the row under a still pointer.
// The hold only stops a re-centre from OPENING a toggle that was not open; it
// never closes one that already is: a toggle showing "Remove from ..." for a
// real, fresh hover is left alone (each "Setting up... N%" step shrank it back
// under the pointer, and the next pointermove grew it again: a flicker).
// `wasHost` says whether a toggle was already a swap host before this change
// (default: it is one now, right for a press, which runs before its commit);
// one that only just became selected under a still pointer was not open.
function holdRowToggles(
  row: Element,
  except?: Element,
  wasHost: (t: Element) => boolean = (t) => t.classList.contains("aura-swap-host"),
): void {
  for (const t of Array.from(row.children)) {
    if (t === except || !t.classList.contains("aura-detail-toggle")) continue;
    // A toggle still under its own press hold keeps it (released on leave).
    if (t.getAttribute("data-swap-hold") === "") continue;
    // Open under a fresh hover: `:hover` here is still the last hit test's
    // answer (Chromium re-tests hover after the re-centre, not before).
    if (
      !t.hasAttribute("data-swap-hold") &&
      t.classList.contains("aura-swap-host") &&
      wasHost(t) &&
      t.matches(":hover")
    ) continue;
    t.setAttribute("data-swap-hold", "row");
  }
}
// Holds the action row's toggles (holdRowToggles) when `widthKey`, a string
// of everything that changes the row's width without a press, changes. Not
// on the first render: only a change re-centres the row. A layout effect, so
// the hold is on before the frame that shows the re-centred row. It runs
// after every commit (no deps; the key is compared by hand) to record which
// toggles are swap hosts, so a change can tell a toggle that was already open
// from one that only just turned selected (a few class reads per commit).
function useActionRowHold(widthKey: string) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const lastKey = useRef<string | null>(null);
  const hosts = useRef<WeakSet<Element>>(new WeakSet());
  useLayoutEffect(() => {
    const prev = lastKey.current;
    lastKey.current = widthKey;
    const row = rowRef.current;
    const wereHosts = hosts.current;
    const nowHosts = new WeakSet<Element>();
    if (row) {
      for (const t of Array.from(row.children)) {
        if (t.classList.contains("aura-swap-host")) nowHosts.add(t);
      }
    }
    hosts.current = nowHosts;
    if (prev === null || prev === widthKey || !row) return;
    holdRowToggles(row, undefined, (t) => wereHosts.has(t));
  });
  return rowRef;
}
// The FlyUp toast origin for a Library / Queue press. A keyboard click
// (Enter / Space, detail 0) has clientX = clientY = 0, which flew the toast
// from the window's top-left corner: use the button's own top centre then.
function toggleOrigin(e: {
  detail: number;
  clientX: number;
  clientY: number;
  currentTarget: Element;
}): { x: number; y: number } {
  if (e.detail > 0) return { x: e.clientX, y: e.clientY };
  const r = e.currentTarget.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top };
}
// Holding Enter on a focused toggle fires a click on every key auto-repeat
// (each with detail 0, so isMultiClick lets it through): add, remove, add...
// about 30 times a second, each a library write and a toast. Cancelling the
// repeated keydown cancels its keypress, and with it the click; the first
// keydown still activates. Space activates on keyup, which never repeats.
function blockKeyRepeatClick(e: { repeat: boolean; key: string; preventDefault: () => void }): void {
  if (e.repeat && e.key === "Enter") e.preventDefault();
}
function isMultiClick(e: { detail: number }): boolean {
  return e.detail >= 2;
}
function noteSwapPointer(e: { currentTarget: Element; pointerType: string }): void {
  swapLastPointer.set(e.currentTarget, e.pointerType);
}
function releaseSwapRowHold(e: { currentTarget: Element; pointerType: string }): void {
  swapLastPointer.set(e.currentTarget, e.pointerType);
  if (e.currentTarget.getAttribute("data-swap-hold") === "row") {
    e.currentTarget.removeAttribute("data-swap-hold");
  }
}
// A selected toggle that hover had opened shrinks back when the pointer leaves
// it, and that re-centres the row too: leaving an open "In Library" into the
// gap slides "In Queue" about 35 px toward the resting pointer, and Chromium's
// layout-driven hover re-test opened it into "Remove from Queue" with no fresh
// hover. So that leave holds the row's other toggles like a press does. "Open"
// is read from the hold attributes and the class, never `:hover`, which may
// already be false while pointerleave is dispatched; a toggle still open
// through keyboard focus (swap-label.css) does not shrink, so it holds nothing.
function releaseSwapHover(e: { currentTarget: Element; pointerType: string }): void {
  if (e.pointerType === "touch") return;
  const el = e.currentTarget;
  const row = el.parentElement;
  if (
    row &&
    el.classList.contains("aura-swap-host") &&
    !el.hasAttribute("data-swap-hold") &&
    !(el.matches(":focus-visible") && !el.hasAttribute("data-swap-focus-hold"))
  ) {
    holdRowToggles(row, el);
  }
  el.removeAttribute("data-swap-hold");
}
// Keyboard focus opens a selected toggle's swap as hover does, so it re-centres
// the row too: Tab onto "In Queue" grows it into "Remove from Queue" and slides
// "In Library" aside, under a pointer resting near the row, where Chromium's
// layout-driven hover re-test opened it into the rose remove state with no
// fresh hover (both Remove labels open, the outer buttons clipped), and Tab
// away shrank the row and closed it again. So a focus that opens the swap, and
// the blur that closes it, hold the row's other toggles like a press does.
// `swapFocusVisible` remembers a keyboard focus for the blur, where the button
// no longer matches :focus-visible.
const swapFocusVisible = new WeakSet<Element>();
function swapOpenByHover(el: Element): boolean {
  return !el.hasAttribute("data-swap-hold") && el.matches(":hover");
}
function releaseSwapFocus(e: { currentTarget: Element }): void {
  const el = e.currentTarget;
  el.removeAttribute("data-swap-focus-hold");
  if (!el.matches(":focus-visible")) {
    swapFocusVisible.delete(el);
    return;
  }
  swapFocusVisible.add(el);
  const row = el.parentElement;
  if (row && el.classList.contains("aura-swap-host") && !swapOpenByHover(el)) {
    holdRowToggles(row, el);
  }
}
function releaseSwapHolds(e: { currentTarget: Element }): void {
  const el = e.currentTarget;
  const row = el.parentElement;
  if (
    swapFocusVisible.delete(el) &&
    row &&
    el.classList.contains("aura-swap-host") &&
    !el.hasAttribute("data-swap-focus-hold") &&
    !swapOpenByHover(el)
  ) {
    holdRowToggles(row, el);
  }
  el.removeAttribute("data-swap-focus-hold");
  // The hover hold is the pointer's: a mouse or pen still on the button keeps
  // it until pointerleave. Touch has no leave after its click, so it drops here.
  if (swapLastPointer.get(el) !== "touch" && el.matches(":hover")) return;
  el.removeAttribute("data-swap-hold");
}
import { useEpisodeProgress, useLibraryMap, useResumeVideoId, useEpisodesBehind } from "../LibraryContext";
import { isEpisodeWatched } from "../episodeSpoilers";
import { seasonScrollAnchor } from "../seasonScroll";
import { isSkipped, useSkipMarksVersion } from "../skipMarks";
import { connectedServices, useScrobbleConnections } from "../scrobbleConn";
import { mergedKindFlags } from "../nextUp";
import { clearEpisodesSkipped, isSkipMarkable, markEpisodesSkipped, type SkipTarget } from "../skipActions";
import SymbolTracer from "../SymbolTracer";
import WatchedBadge, { useWatchedVariant } from "../WatchedBadge";
import { openContextMenu } from "../ContextMenu";
import {
  getManualWatchedState,
  setManualWatchedState,
  setManualWatchedMany,
  useManualWatchedVersion,
} from "../manualWatched";
import { recheckSeriesWatchedFlag } from "../autoAdvance";
import { getSortedEpisodes } from "../episodeSort";
import { showFlyUpToast } from "../FlyUpToast";
import { showAppToast } from "../AppToast";
import ImageLoader from "../ImageLoader";
import { closeDownloadsPanel } from "../downloadsPanel";
import HeroBackdropPicker from "../HeroBackdropPicker";
import {
  collectBackdropCandidates,
  loadHeroBackdrop,
  noteHeroBackdropFailed,
  noteHeroBackdropLoaded,
  saveHeroBackdrop,
  type BackdropCandidate,
} from "../heroBackdrop";
import { shrinkPoster, screenWidthHint } from "../posterSize";
import ErrorBoundary from "../ErrorBoundary";
import { parseStream, chipStyleFor, indexerNames, looksLikeTamTaro, type ChipKind } from "../streamMeta";
import NoProvidersWarning from "../NoProvidersWarning";
import { partyAutoPlayMatch, streamMatchesParty, likelyPartyMatch } from "../watchTogether/streamMatch";
import { getWatchState } from "../watchTogether/store";
import { useWatchTogether } from "../watchTogether/useWatchTogether";
import Tooltip from "../Tooltip";
import { BrandLogo, ratingDomain, groupRatingsByBrand } from "../logodev";
import { hasUsableRating } from "../ratingValue";
import ArcGrid, { ArcGridSkeleton } from "../ArcGrid";
import { useListDroplet } from "../glassListDroplet";
import {
  arcChapterRange, episodeSourceHint, formatRange, hasMangaData, isLastRealArc,
  mangaEligible, sourceFacts, useArcChapterRanges, useEpisodeChapters, useMangaSeries, useMangaState,
} from "../mangaChapters";
import GroupingToggle from "../EpisodeGroupingToggle";
import { ToggleSwitch } from "../settingsControls";
import { useWindowHidden } from "../windowVisibility";
import AnilistHeroDock, { SimklHeroRow } from "../AnilistDetailBlock";
import { isStaleStreamUrl, linkRefreshKey, type LinkRefreshPending } from "../streamFreshness";
import {
  absoluteEpisodeMap, arcArtFor, arcPositionOf, arcResultIsInterim, arcsLikelyAvailable, arcYearRange, absoluteEpisodeHint, formatAbsoluteEpisode, loadArcMode, peekCachedArcs, preferredGroupingId, saveArcMode, stripArcKindSuffix, useStoryArcs,
  type EpisodeGrouping, type StoryArc,
} from "../storyArcs";

/** Exit fade length (ms). Shorter than the 320 ms enter on purpose: leaving
 *  should feel quicker than arriving. App keeps the closing instance mounted
 *  for this long (plus a small margin) so it can fade over the page beneath. */
export const DETAIL_EXIT_MS = 220;

/** A stable empty list for AnilistHeroDock's `videos` (its memos key on it). */
const NO_VIDEOS: VideoEntry[] = [];

/** True when the user asked for reduced motion (OS or the Settings override):
 *  `<html data-reduced-motion>` is stamped by `applyReducedMotionAttribute`.
 *  House rule: keep the fade, drop travel and scale. */
function reducedMotionOn(): boolean {
  return document.documentElement.dataset.reducedMotion === "true";
}

// ---------------------------------------------------------------------------
// DetailView — full-bleed cinematic detail page with a "Command Center" feel.
//
// Layout:
//   • Background  — backdrop image at `absolute inset-0` (object-cover,
//                   center-top). No scaling. Heavy gradient overlays carry
//                   the legibility weight.
//   • LEFT (flex-1)  — ALL metadata: logo, dense meta strip, ratings, cast,
//                       crew, country, genre chips, synopsis. Typography
//                       ~30% larger than 5.6 for "Command Center" presence.
//   • RIGHT (max-w-md compact column) — single Unified Panel that swaps
//                       between Episodes and Streams modes.
//                         Movies: starts in Streams mode.
//                         Series/Anime: starts in Episodes; clicking an episode
//                         transitions to Streams (with Back button).
// ---------------------------------------------------------------------------

interface Props {
  meta: MetaPreview;
  addons: AddonEntry[];
  fromRect?: DOMRect | null;
  /** Dismiss the detail page. Both the Back button and the X, which do the same
   *  thing again now that a Related tile searches instead of opening a title in
   *  place: there is no trail left to step back through. */
  onClose: () => void;
  onPlayStream: (
    stream: StreamEntry,
    target: {
      id: string;
      media_type: string;
      name: string;
      /** The title logo the hero shows (the latched hero art), so the
       *  player's buffering overlay uses the SAME logo. */
      logo?: string | null;
      episode?: string;
      episode_title?: string;
      /** AIOMetadata-sourced inputs for the audio scoring algorithm.
       *  All four fields are optional — the resolver in audioScoring
       *  falls through them in priority order. */
      scoring?: {
        original_language: string | null;
        production_countries: string[];
        genres?: string[];
        country?: string | null;
      };
    },
  ) => void;
  /** The play re-reading an old stream link right now (App's handlePlayStream),
   *  or null. The matching stream row shows it is working and takes no clicks
   *  until the re-read ends. */
  linkRefresh?: LinkRefreshPending | null;
  /** Watch-party: the leader's chosen stream match-key — highlights the
   *  matching row so a member can one-tap the same stream. */
  partyStreamKey?: string | null;
  /** Cast / crew name click handler. Wired by App to flip to Home + queue
   *  the name as the search query. DetailView calls this BEFORE onClose so
   *  the deep-link state is set before the unmount runs. */
  onSearchByName?: (name: string) => void;
  /** True if the user already has this title in their Stremio library. Drives
   *  the Add/Remove button label + tone. */
  inLibrary?: boolean;
  /** Toggle library membership. App.tsx wires this through libraryToggle /
   *  libraryRemoveAll, syncs the change to Stremio cloud, fires a fly-up
   *  toast originating at `originPoint`, and re-fetches the library so
   *  this view's `inLibrary` flips. */
  onLibraryToggle?: (originPoint?: { x: number; y: number }) => void;
  /** Queue add/remove. Wired by App to the same "planned" toggle the catalog
   *  context menu uses, so both routes share one rule set. */
  onQueueToggle?: (originPoint?: { x: number; y: number }) => void;
  /** Play the title's trailer in Aura's MPV player. `ytId` comes from
   *  `detail.trailer_yt_id`; `title` is the display name. App.tsx resolves the
   *  id to a direct CDN URL via yt-dlp and plays it as a `trailer:<id>` target
   *  (no scrobble / history / Continue-Watching). Absent ⇒ button hidden. */
  onPlayTrailer?: (ytId: string, title: string) => void;
  /** The ytId whose launch is currently in flight, or null. The resolve takes
   *  2-3 s and the player does not mount until it finishes, so without this
   *  the click has no visible effect at all. An id rather than a boolean so
   *  the one clicked tile in the Trailers grid shows the spinner. */
  trailerLaunchingId?: string | null;
  /** 0-1 while the one-time ~18 MB yt-dlp fetch is running, else null. */
  trailerDepProgress?: number | null;
  /** True once App has finished an addon load (synced or local, success or
   *  failure). While false, an empty `addons` means "not loaded yet" rather
   *  than "none installed", so the hero must not settle on the preview's art.
   *  Defaults to true so a caller that doesn't pass it keeps the old rule. */
  addonsSettled?: boolean;
  /** True once App's library has loaded (warm start or fetch), or once auth
   *  has resolved with no session, since a guest has no library to wait for.
   *  While false the resume episode is unknown, so the hero cannot yet
   *  tell which arc's key art to use; it holds its latch briefly instead of
   *  settling on non-arc art (see heroAwaitsLibrary). Defaults to true so a
   *  caller that doesn't pass it never waits. */
  libraryLoaded?: boolean;
  /** When set, DetailView opens in episodes mode (instead of streams),
   *  selects the season containing this episode id, and scrolls the
   *  matching row to the top of the list. Used after exiting playback
   *  for series/anime so the user lands back on the next-episode row. */
  openOnEpisodeId?: string | null;
  /** Called once after `openOnEpisodeId` has been consumed (after the
   *  initial mount effect runs). Lets the parent clear the hint so a
   *  later open from an unrelated card doesn't inherit it. */
  onConsumeOpenHint?: () => void;
  /** When set, the episode row matching this id gets a persistent selection
   *  ring (notification deep-link). Distinct from openOnEpisodeId, which only
   *  selects the season + scrolls. */
  highlightEpisodeId?: string | null;
  onConsumeHighlight?: () => void;
  /** When true, suppress the "resume from CW" auto-route to streams
   *  mode. Used by the Library tab's series-click path: clicking a
   *  series in the Library should drop the user on the episode list
   *  starting at the first episode regardless of any state.video_id
   *  resume hint stamped from previous CW interactions. */
  ignoreResumeHint?: boolean;
  /** When true, force the initial panelMode to "streams" for the
   *  episode pointed to by `openOnEpisodeId`, skipping the episodes-
   *  list intermediate step. Highest precedence over the
   *  openOnEpisodeId / resumeVideoId branches. Used by the EOS
   *  Spotlight's EpisodePanel single-click flow (2026-05-20) so a user
   *  who picks an episode from the in-player panel lands directly on
   *  the streams picker for that episode. Consumed once via
   *  `onConsumeOpenInStreamsMode` so the hint can't bleed into a
   *  later unrelated open. */
  openInStreamsMode?: boolean;
  /** Called once after `openInStreamsMode` has been consumed (after
   *  the initial mount effect runs). Lets the parent clear the hint
   *  so a later open from an unrelated card doesn't inherit it. */
  onConsumeOpenInStreamsMode?: () => void;
  /** A Watch Party "Join & sync" opened this page: play the host's stream by
   *  itself once this member's list has it (`partyAutoPlayMatch`). Consumed
   *  once on mount through `onConsumePartyAutoPlay`, like the hints above. */
  partyAutoPlay?: boolean;
  onConsumePartyAutoPlay?: () => void;
  /** True while the page is leaving: App keeps this same instance mounted for
   *  DETAIL_EXIT_MS so it can fade out over the page it returns to. Inert and
   *  click-through for that time. */
  closing?: boolean;
}

const CloseIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
  </svg>
);
const ArrowBackIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20z" />
  </svg>
);
const ArrowBackSm = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20z" />
  </svg>
);
const BackdropIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z" />
  </svg>
);

/** Right-clicks landing in any of these never raise the hero's backdrop menu:
 *  anything interactive (episode, stream and arc rows are all buttons, with
 *  menus of their own), the HUD's tab bar and panel, and regions marked
 *  `data-hero-menu-exempt` (the HUD root and the episode / stream panel).
 *  Everything else on the page is drawn over the backdrop, title and chips
 *  included, and counts as the hero. */
const HERO_MENU_EXEMPT =
  'button, a, input, textarea, select, [role="button"], [role="tab"], [role="tablist"], '
  + '[role="tabpanel"], [role="menu"], [role="dialog"], [data-hero-menu-exempt]';

type PanelMode = "episodes" | "streams";

/** Resolve a (possibly stale-shape) episode id to the matching VideoEntry
 *  in the current `videos` array. Three layers of matching cover the
 *  shapes Aura library state may carry after addon migrations:
 *
 *    1. Direct id equality — the current path.
 *    2. (season, episode) tuple match for tt-prefixed ids whose shape
 *       still matches AIOMetadata's emitted ids (`tt…:S:E`) but whose
 *       VALUES no longer match because cour-aggregation changed the
 *       canonical id. Example: pre-cour-split `tt…:2:6` against a new
 *       `kitsu:49240:6` with `v.season=2`, `v.episode=6` — direct
 *       match fails, tuple match succeeds.
 *    3. Absolute-episode fallback for pre-cour-split merged ids
 *       (`tt…:1:34` where 34 is the absolute episode count, not
 *       cour-relative). Walks the main-run videos in `(season,
 *       episode)` order and returns the Nth entry. Imperfect — for
 *       users with shape-2 state-ids whose tuple match fails, this
 *       returns a different episode — but the next playback writes
 *       a current-shape id so the heuristic only matters during the
 *       single migration window per library entry.
 *
 *  Returns null when nothing plausible matches. Callers should treat
 *  that as "no resume hint" and fall through to the first-episode
 *  default. */
function resolveResumeEpisode(
  targetId: string | null | undefined,
  videos: VideoEntry[] | null | undefined,
): VideoEntry | null {
  if (!targetId || !videos || videos.length === 0) return null;
  // Direct.
  const direct = videos.find((v) => v.id === targetId);
  if (direct) return direct;
  // Tuple — tt-prefixed only since anime-prefix ids have a provider
  // show id in their middle slot, not a season number.
  const parts = targetId.split(":");
  if (parts.length >= 3 && targetId.startsWith("tt")) {
    const season = Number(parts[parts.length - 2]);
    const episode = Number(parts[parts.length - 1]);
    if (Number.isFinite(season) && Number.isFinite(episode)) {
      const tuple = videos.find(
        (v) => (v.season ?? 0) === season && (v.episode ?? 0) === episode,
      );
      if (tuple) return tuple;
      // Absolute fallback — pre-cour-split shape where season is the
      // collapsed "1" and episode is the absolute count. Walk the
      // main-run list in canonical (season, episode) order and pick
      // the Nth entry (1-indexed).
      const mainRun = videos
        .filter((v) => (v.season ?? 0) > 0)
        .slice()
        .sort((a, b) => {
          const sa = a.season ?? 0;
          const sb = b.season ?? 0;
          if (sa !== sb) return sa - sb;
          return (a.episode ?? 0) - (b.episode ?? 0);
        });
      const absolute = mainRun[episode - 1];
      if (absolute) return absolute;
    }
  }
  return null;
}

export default function DetailView(props: Props) {
  return (
    <ErrorBoundary scope="DetailView">
      <DetailViewBody {...props} />
    </ErrorBoundary>
  );
}

// ---------------------------------------------------------------------------
// Hero art latch
//
// INVARIANT: the hero's backdrop + logo are resolved EXACTLY ONCE per detail
// open and are immutable for the rest of it. Everything else on the page —
// title text, chips, synopsis, cast, episodes — keeps filling in progressively
// as sources land, but the ART does not, because a backdrop that changes
// under the user reads as a glitch rather than as progress.
//
// It used to change from three independent directions, and patching them one
// at a time would have left the fourth:
//   1. the pre-meta catalog `meta.background` being replaced by the addon's
//      `detail.background` (the reported Bleach swap),
//   2. the first-answering addon's setDetail being replaced by the later
//      with-videos one further down the probe loop,
//   3. a metaCache write landing after mount.
// One write-once latch closes all of them.
//
// The ONE exception is an explicit user pick. Choosing a backdrop in the
// picker (a stored per-title choice, or Automatic) re-latches the background
// at once, through the same reveal machinery, because the user asked for that
// change and is watching for it. Nothing automatic may do the same. The stored
// choice is read synchronously at every latch site (the seed and both
// meta-effect sites), so the FIRST frame of a revisit already shows it, never
// automatic art followed by a swap. A stored choice whose image will not load
// falls back to automatic art once per open, silently; that is the only
// re-latch the user did not ask for, and it replaces an image that never
// appeared.
//
// The latch may also be HELD (left unset) for a moment after a reload, while
// the library that names the resume episode is still loading; see
// heroAwaitsLibrary. Held is not latched: the ambient base shows, exactly as
// it does while the meta probe runs.
// ---------------------------------------------------------------------------

/** Length of the single hero reveal beat. The backdrop fade, the
 *  title→logo crossfade and the title slot's height travel all run on this
 *  so the hero settles once instead of popping a piece at a time. */
const HERO_REVEAL_MS = 400;

interface HeroArt {
  background: string | null;
  logo:       string | null;
  /** The meta detail this art was resolved from. Kept so a later re-latch (a
   *  picker choice, or the dead-override fallback) resolves "automatic"
   *  against the SAME source, and so leaves the logo exactly as it was. */
  source:     MetaDetail | null;
  /** True when `background` is the user's stored per-title choice rather
   *  than the automatic chain. The load-error fallback keys on it. */
  overridden: boolean;
}

/** Resolve hero art from a meta detail, falling back through the catalog
 *  preview's landscape fields. Always returns an object: `{ background: null,
 *  logo: null }` is the legitimate "this item has no art anywhere" answer and
 *  still counts as settled, so the reveal isn't left waiting forever. */
function heroArtFrom(
  d: MetaDetail | null,
  preview: MetaPreview,
  /** Story-arc key art for the arc the user has progress in. Takes precedence
   *  over every backdrop below it when present, which is the whole point of
   *  the feature; null (the overwhelmingly common case) leaves the chain
   *  exactly as it was. */
  arcArt?: string | null,
  /** The user's stored backdrop for this title (heroBackdrop.ts). Beats
   *  EVERYTHING, arc art included, because it is an explicit choice. The
   *  background only: the logo is never overridden. */
  override?: string | null,
): HeroArt {
  return {
    background:
      override ?? arcArt ?? d?.background ?? preview.background ?? preview.fanart ?? preview.backdrop ?? preview.poster ?? null,
    logo: d?.logo ?? preview.logo ?? null,
    source: d,
    overridden: !!override,
  };
}

/** What every latch site latches: the stored choice when there is one, else
 *  the automatic chain with the resume arc's art. Reading the override HERE,
 *  synchronously, is what makes the first frame of a revisit show it. */
function resolveHeroArt(d: MetaDetail | null, preview: MetaPreview, resumeVideoId: string | null): HeroArt {
  return heroArtFrom(d, preview, arcHeroArt(preview.id, resumeVideoId), loadHeroBackdrop(preview.id));
}

/** How long the hero waits for the library after mount before latching with
 *  what it has (see heroAwaitsLibrary). */
const HERO_LIBRARY_WAIT_MS = 1500;

/** Should the latch be HELD until the library loads?
 *
 *  Arc art is chosen from the resume episode, which comes from the library.
 *  After a reload the page is restored before App's library has loaded, so
 *  the resume id reads null on the first render, the seed latches non-arc
 *  art, and the write-once latch then refuses the arc art for the whole open.
 *  So the hero waits, but only when arc art could actually apply: the setting
 *  is on and the arcs cache holds key art for this show. Everything else
 *  (the overwhelmingly common case) latches exactly as before, with no delay.
 *  A stored backdrop wins regardless of arcs, so it never waits either, and
 *  nor does a guest: with no library there is no resume id, so App reports a
 *  sessionless user as loaded. The wait is bounded by HERO_LIBRARY_WAIT_MS at
 *  the call site. */
function heroAwaitsLibrary(seriesId: string, libraryLoaded: boolean): boolean {
  if (libraryLoaded) return false;
  if (loadHeroBackdrop(seriesId)) return false;
  if (!loadAuraSettings().arcAwareArt) return false;
  const arcs = peekCachedArcs(seriesId);
  return !!arcs && arcs.arcs.some((a) => a.image_source === "fandom" && !!a.image);
}

/** Arc key art for the hero, from the CACHE ONLY.
 *
 *  See peekCachedArcs for why this cannot fetch: the hero latch is write-once
 *  and arcs resolve far later than the meta probe, so a live fetch would
 *  either delay the reveal for every anime or break the invariant. The warm
 *  path is the deal: first open shows normal art, and arc art appears from the
 *  next visit once the arcs view has populated the cache.
 *
 *  Returns null unless the user opted in, since this ADDS spoiler exposure. */
function arcHeroArt(seriesId: string, resumeVideoId: string | null): string | null {
  if (!resumeVideoId) return null;
  if (!loadAuraSettings().arcAwareArt) return null;
  return arcArtFor(peekCachedArcs(seriesId), resumeVideoId);
}

/** Hero title slot — the text title and the logo stacked in a single grid
 *  cell, crossfading on the SAME beat as the backdrop so the hero settles
 *  once instead of popping twice (words, then logo a moment later).
 *
 *  The slot's height is animated rather than left to `auto`. A grid cell
 *  sizes to its tallest child, so the instant a logo faded in the slot would
 *  snap from one line of 64px text to as much as 176px of artwork. The left
 *  column is `justify-end`, so that snap travels UPWARD — the title lurches
 *  away from the chips instead of pushing them down — which is exactly the
 *  kind of unexplained jump the reveal is supposed to remove. Measuring both
 *  children lets the container travel that distance on the reveal curve.
 *
 *  Height stays `auto` until the relevant child has actually been measured;
 *  animating toward an unmeasured 0 would collapse the slot. */
function HeroTitle({
  name, logo, revealed, onLogoSettled,
}: {
  name:  string;
  logo:  string | null;
  revealed: boolean;
  /** Fired once the logo has decoded OR failed — the parent's reveal gate
   *  waits on this, so a broken logo URL must still resolve it. */
  onLogoSettled: () => void;
}) {
  const textRef = useRef<HTMLHeadingElement>(null);
  const logoRef = useRef<HTMLImageElement>(null);
  const [textH, setTextH] = useState(0);
  const [logoH, setLogoH] = useState(0);
  // A logo that fails to load still has to release the parent's reveal gate,
  // but it must not then be crossfaded IN over the text — that would trade a
  // readable title for a broken-image glyph. Tracked separately from the gate
  // for exactly that reason.
  const [logoBroken, setLogoBroken] = useState(false);
  useEffect(() => { setLogoBroken(false); }, [logo]);

  // Title height changes with wrapping, which changes with window width, so
  // observe rather than measure once.
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const measure = () => setTextH(el.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [name]);

  // Logo height is driven by its intrinsic aspect ratio against the max-w /
  // max-h caps, so it too moves with the window.
  useLayoutEffect(() => {
    const el = logoRef.current;
    if (!el) { setLogoH(0); return; }
    // Cache-hit guard. An image already in the browser cache can reach
    // `complete` before React attaches onLoad, so the event never fires — and
    // since the parent's reveal gate waits on it, that would strand the whole
    // hero on the ambient base. ImageLoader carries the same guard for the
    // same reason (see its src-reset effect). `onLogoSettled` is deliberately
    // out of the dep list: it's an inline arrow, so including it would re-run
    // this on every parent render.
    if (el.complete && el.naturalWidth > 0) onLogoSettled();
    const measure = () => setLogoH(el.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logo]);

  // `logoH > 0` is load-bearing. The parent's reveal gate is BOUNDED (a timeout
  // releases it even if the logo never loads), so `revealed` can flip while the
  // image is still in flight. Without this the words faded out with nothing to
  // replace them, and `target` fell back to `auto`, which cannot be
  // transitioned, so the logo then hard-snapped in. Holding the text until
  // there is a logo to put in its place is what that bound always meant.
  const showLogo = !!logo && !logoBroken && revealed && logoH > 0;
  const target   = showLogo ? logoH : textH;

  return (
    <div
      className="grid aura-detail-title-slot"
      style={{
        // Both children occupy the one cell; bottom-aligned so the crossfade
        // is anchored where the words already were and any growth happens
        // upward, matching the column's justify-end flow.
        alignItems:   "end",
        // THE COLD-LOAD OVERLAP FIX. The single row is auto-sized, so it takes
        // the height of the TALLER child, and the logo is mounted and laid out
        // (up to max-h-44 = 176px) as soon as it decodes, which is well before
        // the much larger backdrop releases the reveal. Until then `height`
        // below is still pinned to the TEXT's ~63px. A track taller than its
        // container gets START alignment under the default `normal` (stretch
        // only distributes POSITIVE free space), so the row was laid out from
        // the slot's top and overflowed the bottom by the difference, and
        // `alignItems: end` then placed both children at the bottom of THAT
        // track: the visible words rendered ~113px below the slot, painting
        // over the meta chips, the rating tiles and the action buttons. The
        // slot's own box never moved, which is why nothing was pushed aside and
        // it read as the title clipping into everything.
        //
        // `end` pins the surplus to the TOP instead, where it overflows into
        // empty artwork at opacity 0. It is a no-op the moment the slot is at
        // least as tall as its content, so the reveal choreography is
        // unchanged: the height still animates 63 -> 176 on the shared beat.
        alignContent: "end",
        // Centred, matching the identity column around it. The logo and the
        // text title share this one grid cell, so they crossfade over the same
        // centre point rather than pivoting around a left edge.
        justifyItems: "center",
        height:       target > 0 ? target : undefined,
        transition:   `height ${HERO_REVEAL_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)`,
      }}
    >
      <h1
        ref={textRef}
        className="text-white text-[64px] font-light tracking-tight leading-[0.98] text-center text-balance"
        style={{
          gridArea:   "1 / 1",
          // Capped so a long live-action name (the case with no logo to swap
          // in) wraps to a centred block instead of running the full width of
          // the info box. `text-balance` then evens the lines rather than
          // leaving one orphaned word centred under a full one.
          maxWidth:   "min(900px, 100%)",
          textShadow: "0 4px 16px rgba(0,0,0,0.95), 0 0 30px rgba(0,0,0,0.55)",
          opacity:    showLogo ? 0 : 1,
          transition: `opacity ${HERO_REVEAL_MS}ms ease-out`,
        }}
      >
        {name}
      </h1>
      {logo && (
        <img
          ref={logoRef}
          src={logo}
          alt={name}
          draggable={false}
          className="max-h-44 object-contain object-center"
          onLoad={(e) => {
            // Measure HERE, not just from the ResizeObserver. The observer
            // delivers a frame late, and that frame would render with
            // showLogo already true but logoH still 0 — i.e. height:auto,
            // the grid cell snapping straight to the logo. React batches
            // this with the parent's gate update, so the reveal commit
            // already knows the target height and the travel animates.
            setLogoH(e.currentTarget.offsetHeight);
            onLogoSettled();
          }}
          onError={() => {
            setLogoBroken(true);
            onLogoSettled();
          }}
          style={{
            gridArea: "1 / 1",
            maxWidth: "min(580px, 100%)",
            // Decorative. An opacity-0 image that overflows its slot still
            // swallows clicks, and during the cold window this one overflows
            // across the chips strip and the action buttons underneath it.
            pointerEvents: "none",
            filter:
              "drop-shadow(0 6px 18px rgba(0,0,0,0.85)) drop-shadow(0 0 28px rgba(0,0,0,0.5))",
            opacity:    showLogo ? 1 : 0,
            transition: `opacity ${HERO_REVEAL_MS}ms ease-out`,
          }}
        />
      )}
    </div>
  );
}

/** Synchronous warm-start. CatalogHoverCard already fetches full meta into the
 *  shared cache on hover, so hover → click can paint the FINAL art on the
 *  first frame with no wait at all.
 *
 *  A cached entry carrying NEITHER a backdrop nor a logo is deliberately
 *  treated as a miss: latching it would lock the hero to the catalog preview
 *  and then, per the invariant above, refuse the real art when the live probe
 *  returns it. Better to wait.
 *
 *  A stored backdrop does not change that rule. It covers the background but
 *  not the logo, which still has to come from a real detail, so a miss waits
 *  for the probe with a stored choice too (showing the ambient base, never
 *  the automatic art). */
function seedHeroArt(preview: MetaPreview, resumeVideoId: string | null): HeroArt | null {
  const seed = peekRichestCachedDetailById(preview.id);
  if (!seed || !(seed.background || seed.logo)) return null;
  return resolveHeroArt(seed, preview, resumeVideoId);
}

/** Segment colours. Module scope because they are constant: rebuilt inside the
 *  component they reallocated on every render, including the tooltip's. Same
 *  tokens as the Continue Watching bar, deliberately: two bars meaning the same
 *  thing in two colour schemes would be worse than no second bar. */
const SEG_CLASS: Record<string, string> = {
  skipped:     "bg-purple-400",
  watched:     "bg-emerald-400",
  "in-progress": "bg-amber-400",
  available:   "bg-white/70",
  unaired:     "bg-white/15",
};

/** The words the hover label uses. Byte-identical to the Continue Watching
 *  bar's, so the same episode never reads "Available now" on one surface and
 *  something else on the other. */
const STATE_WORD: Record<string, string> = {
  skipped:       "Skipped",
  watched:       "Watched",
  "in-progress": "In progress",
  available:     "Available now",
  unaired:       "Not yet aired",
};

/** Section label inside the HUD. Every Overview block gets one: without them
 *  the tab was several paragraphs of different things running together with no
 *  indication of where one ended and the next began. Matches the mono-caps
 *  label convention used throughout the app. */
/** "Your progress" — the only thing in Overview that is about the VIEWER
 *  rather than the title. Everything here comes from the library Aura already
 *  holds, so it costs nothing and works for live action too.
 *
 *  Renders nothing at all when the user has watched none of it: a row of
 *  zeroes on a show you have not started is noise, not information. */
function ProgressBlock({
  videos, seriesId,
}: {
  videos: VideoEntry[];
  seriesId: string;
}) {
  const byId = useLibraryMap();
  // Both stores, because a skip is a watched mark plus an annotation and each
  // fires its own event.
  const manualVersion = useManualWatchedVersion();
  const skipVersion = useSkipMarksVersion();
  const availableVersion = useAvailableEarlyVersion();
  // One mousemove-driven label for the whole bar rather than a `title` per
  // segment: a 1000-episode show would otherwise mount 1000 tooltip owners, and
  // the native tooltip cannot be styled to match the Continue Watching bar.
  const [tip, setTip] = useState<BarTip | null>(null);

  const stats = useMemo(() => {
    // Season 0 is specials, which are not part of "have I finished this".
    const main = videos.filter((v) => (v.season ?? 1) > 0);
    if (main.length === 0) return null;
    // The saved resume episode reads "In progress" here too, as on the
    // Continue Watching bar (CinemaRows `resumeActive`: offset > 0 and under
    // 95%; with no duration the ratio is unknown and it counts as started).
    // The ratio cancels the unit, as long as both fields share one.
    const root = byId.get(seriesId)?.state;
    const off = Number(root?.timeOffset) || 0;
    const dur = Number(root?.duration) || 0;
    const resumeId = off > 0 && (dur <= 0 || off / dur < 0.95)
      && typeof root?.video_id === "string" && root.video_id.length > 0
      ? root.video_id : null;
    // Per-episode states, in order, so the bar can be drawn as SEGMENTS rather
    // than a single fill. That is what makes it match the Continue Watching
    // tile: the same show reads the same way in both places, and a skipped run
    // is visible as a band rather than hidden inside one aggregate number.
    // The episode rides along with its state: the hover label needs SxxEyy, and
    // re-deriving it from an index would go wrong the moment the list has a gap.
    const segments = main.map((v) => {
      // Skipped is tested FIRST because a skip is a watched mark plus an
      // annotation, so testing watched first would always shadow it. The
      // in-progress branch exists so this bar and the Continue Watching bar
      // describe the same episode with the same word.
      const kind = isSkipped(v.id) ? ("skipped" as const)
        : isEpisodeWatched(byId, v.id) ? ("watched" as const)
        : getManualWatchedState(v.id) === "in-progress" || v.id === resumeId ? ("in-progress" as const)
        : isVideoAired(v) ? ("available" as const)
        : ("unaired" as const);
      return { kind, video: v };
    });
    const watched = segments.filter((x) => x.kind === "watched").length;
    const skipped = segments.filter((x) => x.kind === "skipped").length;
    return { segments, watched, skipped, total: main.length };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videos, byId, seriesId, manualVersion, skipVersion, availableVersion]);

  // ELEMENT IDENTITY is the point, and this must stay above the early return
  // below or the hook count changes between renders. React skips reconciling a
  // child whose element object is unchanged, so the segments (up to a thousand
  // divs on a long-runner) are not rebuilt every time the tooltip's own state
  // churns under the pointer.
  const segmentEls = useMemo(
    () => stats?.segments.map((seg, i) => (
      <div key={i} className={`flex-1 h-full ${SEG_CLASS[seg.kind]}`} />
    )) ?? null,
    [stats],
  );

  // Nothing seen and nothing skipped is not progress; a row of zeroes on an
  // unstarted show is noise.
  if (!stats || (stats.watched === 0 && stats.skipped === 0)) return null;
  const done = stats.watched + stats.skipped;
  const remaining = stats.total - done;

  // Segments stay legible down to a couple of pixels each, but past a few
  // hundred episodes (One Piece) the gaps cost more than they convey, so the
  // bar closes up rather than dissolving into stripes.
  const dense = stats.total > 120;

  return (
    <section>
      <HudSectionLabel>Your Progress</HudSectionLabel>
      <div className="flex items-center gap-3">
        <div
          className={`flex-1 h-[6px] rounded-full overflow-hidden min-w-0 flex ${dense ? "" : "gap-[1.5px]"}`}
          // Hover only in the SEGMENTED rendering. Past the density threshold
          // the gaps close up and the bar reads as one continuous gradient, at
          // which point a per-episode label is answering a question the shape
          // did not ask: the pointer is nowhere near a segment boundary the eye
          // can see, so "S01E20 · Watched" looks like a claim about the 20%
          // mark. The summary line below already covers the dense case.
          onMouseMove={dense ? undefined : (e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const frac = Math.max(0, Math.min(0.9999, (e.clientX - r.left) / r.width));
            const i = Math.min(stats.segments.length - 1, Math.floor(frac * stats.segments.length));
            const seg = stats.segments[i];
            setTip({
              x: e.clientX,
              y: r.top,
              text: `${episodeTag(seg.video.season, seg.video.episode)} · ${STATE_WORD[seg.kind]}`,
            });
          }}
          onMouseLeave={dense ? undefined : () => setTip(null)}
        >
          {segmentEls}
          <BarTooltip tip={dense ? null : tip} />
        </div>
        <span className="shrink-0 text-white/80 text-[12.5px] font-mono tabular-nums">
          {done}/{stats.total}
        </span>
      </div>
      <p className="text-white/40 text-[11.5px] mt-1.5">
        {remaining === 0 ? "Completed" : `${remaining} episode${remaining === 1 ? "" : "s"} left`}
        {" · "}{formatProgressPct(stats.watched / stats.total)} watched
        {stats.skipped > 0 && (
          <span className="text-purple-300/70">
            {" "}· {formatProgressPct(stats.skipped / stats.total)} skipped
          </span>
        )}
      </p>
    </section>
  );
}

function HudSectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 mb-3">
      <span className="h-px flex-1 bg-white/10" aria-hidden />
      <span className="text-white/55 text-[10.5px] font-mono uppercase tracking-[0.22em] whitespace-nowrap">
        {children}
      </span>
      <span className="h-px flex-1 bg-white/10" aria-hidden />
    </div>
  );
}

/** How long a Watch Party join waits for the page's meta before it plays the
 *  host's stream anyway (DetailViewBody `partyMetaReady`). */
const PARTY_META_WAIT_MS = 8000;

function DetailViewBody({ meta, addons, fromRect, partyStreamKey, onClose, onPlayStream, linkRefresh, onSearchByName, inLibrary, onLibraryToggle, onQueueToggle, onPlayTrailer, trailerLaunchingId, trailerDepProgress, addonsSettled = true, libraryLoaded = true, openOnEpisodeId, onConsumeOpenHint, highlightEpisodeId, onConsumeHighlight, ignoreResumeHint, openInStreamsMode, onConsumeOpenInStreamsMode, partyAutoPlay, onConsumePartyAutoPlay, closing = false }: Props) {
  const [detail, setDetail]                 = useState<MetaDetail | null>(null);
  // True once the meta probe has ENDED with no addon answering (or no addon
  // will ever run). Tells "still loading" apart from "gave up" for surfaces
  // that show a skeleton while `detail` is null (the AniList hero dock).
  const [metaProbeGaveUp, setMetaProbeGaveUp] = useState(false);
  // The probe has settled, with or without a detail (a Watch Party join waits
  // on it: `partyMetaReady`).
  const [metaProbeDone, setMetaProbeDone] = useState(false);
  // Resume pointer, read BEFORE the latch below because the latch's seed
  // needs it synchronously on the first render to pick the right arc's art.
  // This is a pure context read, and useResumeVideoId is called again further
  // down for the resume behaviour itself; two calls are free and keep that
  // logic where it belongs.
  const heroResumeVideoId = useResumeVideoId(meta.id);
  // The same value for the latch sites that run LATER than the render that
  // armed them (the meta probe's tail, the hold release, a picker choice).
  // Their closures were created before the library may have loaded, and a
  // stale null there picks non-arc art.
  const heroResumeRef = useRef(heroResumeVideoId);
  heroResumeRef.current = heroResumeVideoId;
  // Library hold (see heroAwaitsLibrary). Memoised because the page re-renders
  // constantly and the inputs that matter only change with these three.
  const [libraryWaitOver, setLibraryWaitOver] = useState(false);
  const heroHold = useMemo(
    () => !libraryWaitOver && heroAwaitsLibrary(meta.id, libraryLoaded),
    [meta.id, libraryLoaded, libraryWaitOver],
  );
  const heroHoldRef = useRef(heroHold);
  heroHoldRef.current = heroHold;
  // Queue membership IS the manual "planned" mark. Read live rather than
  // mirrored into state, and re-derived on the manual-watched version so the
  // button stays correct when the context menu toggles it from elsewhere.
  const manualWatchedVersion = useManualWatchedVersion();
  const inQueue = useMemo(
    () => getManualWatchedState(meta.id) === "planned",
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [meta.id, manualWatchedVersion],
  );
  // Write-once hero art (see the latch notes above the component). `null`
  // means "not settled yet": the hero shows its ambient base and waits. A
  // held latch (heroHold) starts unset for the same reason.
  const [heroArtLatch, setHeroArtLatch]     = useState<HeroArt | null>(
    () => (heroHold ? null : seedHeroArt(meta, heroResumeVideoId)),
  );
  // Decode gates for the two latched assets. The reveal waits for BOTH so the
  // backdrop and the logo land on the same frame; an asset that errors counts
  // as ready (its layer just never appears) so one dead URL can't strand the
  // hero on the ambient base forever.
  const [bgReady, setBgReady]               = useState(false);
  const [logoReady, setLogoReady]           = useState(false);
  // True once the first reveal has played. A picker choice re-latches the
  // background, which resets bgReady for the new image's decode; this keeps
  // that from also fading the logo back to the text title and the page back
  // to the ambient base.
  const [heroShown, setHeroShown]           = useState(false);
  // The backdrop that was on screen when a picker choice replaced it. It stays
  // mounted UNDER the new one until that has decoded and faded in, so a swap
  // is a crossfade rather than a trip through the ambient base.
  const [bgUnderlay, setBgUnderlay]         = useState<string | null>(null);
  // The backdrop URL whose load FAILED for good. A failure counts as ready
  // (see above), so bgReady alone cannot say whether an image is actually
  // covering the ambient base; this can. Reads only as "this src", so a later
  // latch of a different image needs no reset.
  const [bgFailedSrc, setBgFailedSrc]       = useState<string | null>(null);
  // Where the meta probe settled, for a latch that was held past it.
  const heroSettledRef = useRef<{ id: string; detail: MetaDetail | null } | null>(null);
  // The dead-override fallback runs at most once per open, so an image that
  // keeps failing can never bounce the hero between two sources.
  const overrideFallbackUsedRef = useRef(false);
  // True once a picker choice has been made this open. From then on the
  // override on screen is that pick, not the one the open latched from
  // storage, so a failure of it is not counted as a failed open.
  const backdropPickedRef = useRef(false);
  // Backdrop picker: open at the right-click, or closed.
  const [backdropPicker, setBackdropPicker] = useState<{
    x: number;
    y: number;
    automatic: string | null;
    automaticSource: string | null;
    candidates: BackdropCandidate[];
    current: string | null;
    returnFocus: HTMLElement | null;
  } | null>(null);
  const closeBackdropPicker = useCallback(() => setBackdropPicker(null), []);
  // The picker portals to document.body, outside the root that fades on
  // close, so drop it the moment the page starts leaving.
  useEffect(() => { if (closing) setBackdropPicker(null); }, [closing]);
  const [streams, setStreams]              = useState<StreamEntry[]>([]);
  const [streamMeta, setStreamMeta]         = useState<StreamMetadata>({
    errors: [], warnings: [], info: [], stats: [],
  });
  const [streamsLoading, setStreamsLoading] = useState(false);
  const [opening, setOpening]               = useState(true);
  // Flips true once the entrance transform has finished settling.
  // StreamMetaBadges must NOT measure its anchor while the root is
  // still mid-transform — getBoundingClientRect() returns the animating
  // (scaled-toward-center) rect. On a cached re-entry the streams render
  // synchronously, so the badges mount DURING the 380 ms open
  // transition; without this gate the cluster froze near screen centre
  // because no resize/scroll/ResizeObserver event re-fires once the
  // transform lands (an ancestor transform doesn't resize the aside).
  // The root's onTransitionEnd flips this the instant the transform
  // settles; this timeout is the belt-and-braces fallback for the
  // cases where that event never fires — prefers-reduced-motion
  // stripping the transition, or openTransform equalling the resting
  // transform so no transition runs at all.
  const [entered, setEntered]               = useState(false);
  useEffect(() => {
    if (entered) return;
    const t = setTimeout(() => setEntered(true), 480);
    return () => clearTimeout(t);
  }, [entered]);

  // Re-arm the hero latch when the page swaps to a different id WITHOUT
  // remounting (App renders <DetailView> unkeyed, so `selectedMeta` changing
  // reuses this instance — the same reason every fetch effect below is keyed
  // on meta.id). The ref guard skips the first run so the synchronous warm
  // seed above survives mount.
  const heroKeyRef = useRef(meta.id);
  useEffect(() => {
    if (heroKeyRef.current === meta.id) return;
    heroKeyRef.current = meta.id;
    heroSettledRef.current = null;
    overrideFallbackUsedRef.current = false;
    backdropPickedRef.current = false;
    setHeroArtLatch(heroHoldRef.current ? null : seedHeroArt(meta, heroResumeRef.current));
    setBgReady(false);
    setLogoReady(false);
    setHeroShown(false);
    setBgUnderlay(null);
    setBackdropPicker(null);
  }, [meta]);

  // Bound the library hold: a hung library fetch must not strand the hero on
  // the ambient base. Past the bound it latches with what is known.
  useEffect(() => {
    if (!heroHold) return;
    const t = setTimeout(() => setLibraryWaitOver(true), HERO_LIBRARY_WAIT_MS);
    return () => clearTimeout(t);
  }, [heroHold]);

  // Latch once a hold ends (the library loaded, or the bound ran out). The
  // meta probe may have finished while held, in which case its result is
  // waiting in heroSettledRef; if it has not, the seed gets its chance now and
  // the probe's own latch site takes over when it lands.
  const heroWasHeldRef = useRef(heroHold);
  useEffect(() => {
    if (heroHold) { heroWasHeldRef.current = true; return; }
    if (!heroWasHeldRef.current) return;
    heroWasHeldRef.current = false;
    const settled = heroSettledRef.current?.id === meta.id ? heroSettledRef.current : null;
    setHeroArtLatch((prev) => {
      if (prev) return prev;
      // A probe that settled WITH a detail is the freshest answer. One that
      // settled with none (every addon failed) must not beat the warm seed,
      // which a normal open would have latched at mount: that would make a
      // reload show different art from an ordinary open.
      if (settled?.detail) return resolveHeroArt(settled.detail, meta, heroResumeRef.current);
      return seedHeroArt(meta, heroResumeRef.current)
        ?? (settled ? resolveHeroArt(null, meta, heroResumeRef.current) : null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heroHold]);

  const [activeVideo, setActiveVideo]       = useState<VideoEntry | null>(null);
  // Per-episode "user has clicked through the spoiler blur" set. Keyed
  // by VideoEntry.id; non-persisted (resets when DetailView unmounts).
  // Cleared when activeVideo changes so each newly-selected episode
  // starts blurred again on a fresh selection — matches the user's
  // minimum-friction spoiler contract (protect by default, easy to
  // bypass per-episode for the current session).
  const [revealedSynopses, setRevealedSynopses] = useState<Set<string>>(new Set());
  useEffect(() => {
    setRevealedSynopses(new Set());
  }, [activeVideo?.id]);
  // Ref to the streams-panel aside — used by StreamMetaBadges to anchor
  // its portal-rendered badge cluster in the gutter outside the panel.
  const asideRef = useRef<HTMLElement>(null);

  // Re-evaluate the series-level "watched" flag whenever a fresh meta
  // detail lands. Addons can add new aired episodes to the videos
  // array between visits — if the series was previously fully watched
  // and a new episode has now aired, recheckSeriesWatchedFlag flips
  // the series back to in-progress and bumps the new ep into CW.
  // Cheap (synchronous, idempotent on subsequent renders).
  useEffect(() => {
    if (!detail) return;
    recheckSeriesWatchedFlag(meta.id, detail);
  }, [detail, meta.id]);

  // Currently-selected season — synchronized from EpisodesPanel via a
  // custom event so the cast block can swap to the season-specific
  // roster without prop-drilling through UnifiedPanel. Seeded null
  // until EpisodesPanel mounts and emits its initial pick (or, in
  // streams mode, from the active episode: the seeding effect below).
  const [selectedSeason, setSelectedSeason] = useState<number | null>(null);
  // Whether the episode panel shows ARCS (its Seasons / Arcs toggle), from the
  // same event. The Details list's manga / light novel line follows the
  // selected season only in Seasons view.
  const [episodeArcMode, setEpisodeArcMode] = useState(false);
  // A LAYOUT effect on purpose: EpisodesPanel announces its first pick from a
  // passive effect, and a child's passive effects run before its parent's.
  // When the Detail page mounts with its meta already cached, the panel mounts
  // in the same commit, so a passive listener here was added after that first
  // announcement and the season stayed null (no AniList block, series-level
  // cast) until the user picked a season. Layout effects all run first.
  useLayoutEffect(() => {
    const onChange = (e: Event) => {
      const detail = (e as CustomEvent<{ season: number; arcs?: boolean }>).detail;
      if (typeof detail?.season === "number") setSelectedSeason(detail.season);
      setEpisodeArcMode(detail?.arcs === true);
    };
    window.addEventListener("aura:detail-season-changed", onChange);
    return () => window.removeEventListener("aura:detail-season-changed", onChange);
  }, []);

  const isEpisodic = useMemo(
    () => ["series", "anime"].includes((meta.media_type ?? "").toLowerCase()),
    [meta.media_type],
  );

  // Auto-resume: if the user has watched an episode of this series before,
  // Stremio stamps the LibraryItem's state.video_id with the last episode
  // they touched. We surface that here so we can:
  //   1. Pre-select activeVideo (no manual episode pick required)
  //   2. Open straight to the streams panel
  //   3. Use it as the stream-fetch target even if the metadata addon
  //      doesn't ship a videos array — that's what was causing the
  //      "Continue Watching opens a blank page" complaint.
  const rawResumeVideoId = useResumeVideoId(meta.id);
  // "N episodes behind" for an airing series (red, meta strip below). null
  // when not airing or fully caught up.
  const episodesBehind = useEpisodesBehind(detail?.videos, meta.id);

  // ── Anime extras ──
  // The MAL entries backing the HUD's anime-only tabs, one per cour. Resolved lazily and
  // ONLY for anime, because the resolver costs a round-trip per season and
  // there is nothing to show for live action. An empty result means the
  // trigger never renders, so the button is absent rather than dead.
  const [extrasCours, setExtrasCours] = useState<CourRef[]>([]);
  // Set once the MAL resolution below has SETTLED (found or not), so the
  // manga-chapter lookup can wait for MAL's "Adaptation" relation, the
  // safest name for the source manga, instead of racing it.
  const [coursReady, setCoursReady] = useState(false);
  // The FULL heuristic, over the resolved detail as well as the preview.
  //
  // The previous form was `isAnimeMeta(meta) || detail.media_type === "anime"`,
  // and both halves fail on a title reached by a stub: a Related-tab click, a
  // notification deep-link and an `aura://detail` link all build a MetaPreview
  // carrying only an id, a name and a type. `openableIdForMal` prefers IMDb, so
  // the common related-anime case is `{ tt..., "series" }` with no genres, and
  // Cinemeta / AIOMetadata report anime as `type: "series"` too. Both halves
  // therefore said "not anime" and Songs, Ratings, Staff, Related and Trailers
  // silently vanished on exactly the page the user had just navigated to.
  //
  // The detail response has what the stub lacks (genres, originalLanguage,
  // productionCountries), and this is the same call the "Anime" badge below
  // already makes, so hoisting it also stops the badge and the tabs from
  // disagreeing about the same title.
  const isAnimeDetail = useMemo(
    () => isAnimeMeta({
      media_type:           detail?.media_type ?? meta.media_type,
      id:                   meta.id,
      genres:               detail?.genres ?? meta.genres ?? null,
      original_language:    detail?.original_language ?? null,
      production_countries: detail?.production_countries ?? null,
    }),
    [meta, detail],
  );
  // The user's Fix match picks for this title (resolveCourMalIds puts them
  // first): a pick or a "Use automatic match" made on this page, or pulled
  // from another device, re-resolves the cours, so the tabs follow the
  // AniList row. A signature string, so a pick of another title (the store
  // version moves for any) re-runs nothing.
  const matchesVersion = useSyncExternalStore(subscribeAnilistMatches, getAnilistMatchesVersion);
  const pickSig = useMemo(() => {
    void matchesVersion;
    if (!isAnimeDetail || !detail) return "";
    const seasons = new Set<number>();
    for (const v of detail.videos ?? []) if (typeof v.season === "number" && v.season > 0) seasons.add(v.season);
    // A series that lists no numeric season keeps its pick under season 1
    // (the season EpisodesPanel falls back to), which resolveCourMalIds reads.
    if ((detail.media_type ?? "").toLowerCase() !== "movie"
      && !(detail.videos ?? []).some((v) => typeof v.season === "number")) seasons.add(1);
    const parts: string[] = [];
    for (const s of [null, ...Array.from(seasons).sort((a, b) => a - b)]) {
      const p = getAnilistPick(detail.id, s);
      if (p) parts.push(`${s ?? "t"}:${p.a}:${p.m ?? ""}`);
    }
    return parts.join(",");
  }, [matchesVersion, isAnimeDetail, detail]);
  useEffect(() => {
    if (!isAnimeDetail || !detail) { setExtrasCours([]); setCoursReady(false); return; }
    let cancelled = false;
    (async () => {
      const cours = await resolveCourMalIds(
        detail, detail.videos ?? [], detail.name ?? meta.name,
      ).catch(() => [] as CourRef[]);
      if (!cancelled) {
        setExtrasCours(cours);
        setCoursReady(true);
      }
    })();
    return () => { cancelled = true; };
  }, [isAnimeDetail, detail, meta.name, pickSig]);
  // "Continue in the manga", from MangaUpdates (mangaChapters.ts). Anime
  // series only (the hook re-checks isAnimeMeta), and only once MAL has
  // settled so the lookup can name the source manga.
  useMangaSeries(detail, meta.id, extrasCours[0]?.malId ?? null, coursReady);
  // The wiki's per-episode chapters are the fallback when MangaUpdates has no
  // usable figure (Bleach), so they are asked for here as well as by the
  // episode list; the store dedupes the two.
  useEpisodeChapters(detail ?? null, meta.id);
  const mangaState = useMangaState(meta.id);
  // The Details list's source rows (Manga, and Light novel / Novel when one
  // was found): a figure, "Checking", or "Not available" with the reason on
  // hover (sourceFacts). They follow the season picked in the episode list
  // (Seasons view only: in Arcs view each arc tile shows its own chapters, so
  // the rows stay series-level); a season Rust could not tie to the source's
  // own seasons falls back to the series line. Nothing for a title that gets
  // no lookup at all (not an anime series). Memoized: the season and the
  // store's snapshot are the only inputs, so a playback tick never rebuilds it.
  const sourceSeason = episodeArcMode ? null : selectedSeason;
  const sourceRows = useMemo(
    () => (mangaEligible(detail) ? sourceFacts(mangaState, detail.videos, sourceSeason) : null),
    [detail, mangaState, sourceSeason],
  );
  // Library-tab clicks pass `ignoreResumeHint`, which suppresses the
  // CW resume behaviour: from Library, opening a series should drop
  // the user on the episode list at S01E01 regardless of where they
  // last paused. CW tile clicks (and other surfaces) still get the
  // resume jump.
  //
  // Effective walk: if state.video_id points at an episode the user
  // has manually marked watched (or that auto-advance just marked
  // watched on 90 % completion), skip forward through the sorted
  // videos list to the first non-watched aired episode. The CW card
  // badge already does this via CinemaRows.useEffectiveResumeVideoId;
  // without the matching walk here, the CW tile said "S01E13" but
  // clicking the same tile opened E12 because the cloud library's
  // state.video_id hadn't moved yet.
  const effectiveResumeVideoId = useMemo(() => {
    if (!rawResumeVideoId) return null;
    if (!isEpisodic) return rawResumeVideoId;
    if (!detail || !detail.videos || detail.videos.length === 0) return rawResumeVideoId;
    if (getManualWatchedState(rawResumeVideoId) !== "watched") return rawResumeVideoId;
    const sorted = getSortedEpisodes(detail);
    const idx = sorted.findIndex((v) => v.id === rawResumeVideoId);
    if (idx < 0) return rawResumeVideoId;
    for (let i = idx + 1; i < sorted.length; i += 1) {
      if (getManualWatchedState(sorted[i].id) === "watched") continue;
      return sorted[i].id;
    }
    return rawResumeVideoId;
  }, [rawResumeVideoId, isEpisodic, detail]);
  // A NEVER-cleared mount snapshot of the open-episode hint. `scrollOnceTo`
  // gets nulled once the scroll lands, and the `openOnEpisodeId` PROP is
  // consumed on mount (onConsumeOpenHint → parent sets it null next tick), so
  // neither survives long enough to drive the stream fetch / activeVideo
  // resolution for a watch-party "Join & sync" (where the episode comes only
  // from this hint). This snapshot does.
  const [openEpisodeSnapshot] = useState<string | null>(openOnEpisodeId ?? null);
  // Same for the streams-mode hint, also consumed on mount.
  const [openedInStreams] = useState(!!openInStreamsMode);
  // An open that named its episode has no resume target: the library still names
  // the one just left, and its streams would show until the episode list lands.
  const resumeVideoId =
    ignoreResumeHint || (openedInStreams && openEpisodeSnapshot) ? null : effectiveResumeVideoId;

  // For movies, the unified panel starts in "streams" mode (no episode picker).
  // For series/anime, "episodes" first; activating one flips to "streams".
  // For a CW resume, jump straight to streams even on series.
  // EXCEPTION: when `openOnEpisodeId` is set (i.e. we're remounting right
  // after the user exited playback), force episodes mode so they land on
  // the list with the just-played episode anchored at the top.
  //
  // HIGHEST-PRECEDENCE EXCEPTION: when `openInStreamsMode` is set (the EOS
  // Spotlight's EpisodePanel single-click path, 2026-05-20), force STREAMS
  // mode for the chosen `openOnEpisodeId` — skips the episodes-list
  // intermediate step so the user lands one click from playable.
  const [panelMode, setPanelMode] = useState<PanelMode>(
    openInStreamsMode
      ? "streams"
      : isEpisodic && (openOnEpisodeId || !resumeVideoId) ? "episodes" : "streams"
  );

  // One-shot consume of the streams-mode hint. Runs once on mount (deps
  // intentionally minimal); the parent clears its state on the next
  // render so a later open from an unrelated surface starts clean.
  useEffect(() => {
    if (openInStreamsMode) onConsumeOpenInStreamsMode?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Snapshot the open hint into a local state at mount so we can clear
  // the parent's prop immediately (next renders pass null) without
  // losing track of WHICH episode to scroll to. Earlier code consumed
  // the prop on mount and then used the now-null prop for scrolling —
  // by the time the addon's videos array resolved, scrollToVideoId was
  // null and the EpisodesPanel landed on the top of the list instead
  // of the just-played episode.
  const [scrollOnceTo, setScrollOnceTo] = useState<string | null>(openOnEpisodeId ?? null);
  useEffect(() => {
    if (openOnEpisodeId) onConsumeOpenHint?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Seed the selected season while EpisodesPanel is not mounted to report
  // one: a page that opens in streams mode (a resume point, the EOS panel's
  // single click) never mounts it, so the season-scoped blocks (Your AniList,
  // the cast roster, the season air stat) would wait on null forever. The
  // season is that of the episode the streams panel shows, read through the
  // ONE chain the stream fetch and the relink menu use (`activeVideo`, else
  // `resumeVideoId`, else `openEpisodeSnapshot`), so a Rate pick in the block
  // lands on the season whose streams are listed. An open that named its episode
  // (the EOS panel, a Watch Party join) puts that one before the resume target,
  // as the snapshot-driven activeVideo effect below does. Falls back
  // to the first main season, else 1 for a show with no season numbers (what
  // EpisodesPanel would land on, and where a Fix match pick is kept). Episodes mode
  // keeps waiting for EpisodesPanel's own pick, so nothing flashes another
  // season first.
  useEffect(() => {
    if (selectedSeason != null) return;
    if (!isEpisodic || panelMode !== "streams") return;
    const vids = detail?.videos;
    if (!vids || vids.length === 0) return;
    const v = activeVideo
      ?? resolveResumeEpisode((openedInStreams ? openEpisodeSnapshot : null) ?? resumeVideoId ?? openEpisodeSnapshot, vids);
    let s: number | null = typeof v?.season === "number" ? v.season : null;
    if (s == null) {
      let main: number | null = null;
      let any: number | null = null;
      for (const x of vids) {
        if (typeof x.season !== "number") continue;
        if (any == null || x.season < any) any = x.season;
        if (x.season > 0 && (main == null || x.season < main)) main = x.season;
      }
      s = main ?? any ?? 1;
    }
    setSelectedSeason(s);
  }, [selectedSeason, isEpisodic, panelMode, detail?.videos, activeVideo, openEpisodeSnapshot, openedInStreams, resumeVideoId]);
  // Notification deep-link selection ring — snapshot at mount + consume the
  // parent hint (mirrors scrollOnceTo) so a later unrelated open doesn't
  // inherit it. Persists for this mount; only the matching row in its season
  // lights up.
  const [ringEpisodeId] = useState<string | null>(highlightEpisodeId ?? null);
  useEffect(() => {
    if (highlightEpisodeId) onConsumeHighlight?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Clear the local hint AFTER the EpisodesPanel has had a chance to
  // honour it — the panel calls back via onScrollHandled when its
  // scroll routine finds the row and scrolls to it. Until then,
  // changing seasons or videos arriving doesn't lose the target.
  const handleScrollHandled = useCallback(() => setScrollOnceTo(null), []);

  // Open animation
  useEffect(() => {
    const id = requestAnimationFrame(() =>
      requestAnimationFrame(() => setOpening(false)),
    );
    return () => cancelAnimationFrame(id);
  }, []);

  // NO local Escape handler. App owns Escape app-wide with an explicit
  // top-down priority (fullscreen, then the EOS layers, then playback, then
  // this page), and it already only reaches the detail branch while this
  // component is mounted. A second window listener here fired IN ADDITION to
  // that one -- `stopPropagation` does not stop a sibling listener on the same
  // target -- which was harmless only because both did the same thing. Now
  // that Escape steps back through the related-title trail instead of
  // discarding it, a duplicate handler calling the full close would race it
  // and win about half the time.
  //
  // The backdrop picker is the one layer above this page that takes Escape
  // for itself: while open it consumes the key in the capture phase, so
  // Escape closes the picker and leaves the page alone.

  // Release-search single-fetch on detail open — pulls the cloud
  // signal for this series so EpisodeRow's filler/recap banner
  // render (consumed via useReleaseSignal) gets the freshest data
  // even if the library-level batch reconciler hasn't run for this
  // session yet. Fire-and-forget; releaseSearch.ts handles the cache
  // + If-None-Match revalidation internally. Errors are logged in
  // the module, not surfaced here — the existing per-episode
  // VideoEntry flags from extract_videos remain the fallback. See
  // docs/release-search-spec.md §6.2 path 2.
  useEffect(() => {
    if (!meta.id) return;
    if (!meta.id.startsWith("tt")) return;
    if (!loadAuraSettings().releaseSearchEnabled) return;
    fetchReleaseSignal(meta.id).catch(() => {
      // Already logged inside releaseSearch.ts; swallow here so the
      // detail page doesn't spawn an error toast for a soft-fail
      // enrichment path.
    });
  }, [meta.id]);

  // ── Metadata addon resolution ─────────────────────────────────────
  // `electMetaAddons` (addonElection.ts) is the one meta election, shared
  // with the hover card, Calendar, Airing and the metaCache walks. It drops
  // addons that declare resources without `meta`, and meta addons whose id
  // prefixes miss THIS id (the primary provider excepted, and only for an id
  // no addon declares), so an id the lead provider returns empty for (e.g. a
  // `kitsu:` id it doesn't resolve) no longer sprays /meta/<id> 404s at
  // subtitle / stream-only addons that expose no /meta endpoint at all. An
  // entry with no recorded resources is tried last, fail-open. The order is
  // the user's addon order, with declared providers above prefix-less
  // catch-alls and the "Default Metadata Provider" pin hoisted to the front.
  // The first entry is the lead (`metaAddon`); the rest are the fallback
  // chain the effect below walks.
  const metaCandidates = useMemo(
    () => electMetaAddons(addons, meta.media_type, meta.id),
    [addons, meta.id, meta.media_type],
  );
  const metaAddon = metaCandidates[0] ?? null;

  // Fetch full meta detail. If the chosen addon errors or returns a
  // truly empty response, fall back through the remaining addons.
  //
  // Acceptance rule: a response counts as "real" the moment it has a
  // name. We do NOT require `videos.length > 0` — many addons return
  // valid series meta with an empty videos array on the first tier
  // (the next request fills them in), and rejecting those was leaving
  // anime / Cinemeta-resolved CW items stuck on a blank detail page.
  // Pending only while the list is EMPTY and no load has finished. Deliberately
  // not `addonsSettled` itself: once a cached list is showing, the flag can
  // still flip later (sync failed, suspicious shrink, session expired, all of
  // which re-set the same array), and depending on it restarted the whole meta
  // probe for nothing. This flips at most once, only in the case it guards.
  const addonsPending = addons.length === 0 && !addonsSettled;
  // Which addon produced `detail`, and when. Its embedded per-video streams
  // are re-read from that same addon once they are older than
  // TTL_EMBEDDED_STREAMS_MS (see runStreamFetch). Written with every
  // setDetail below, so it always describes the detail on screen.
  const detailOriginRef = useRef<{ addon: AddonEntry; at: number } | null>(null);
  useEffect(() => {
    if (!metaAddon || addons.length === 0) {
      // Addons not loaded YET is not the same as none installed. After a
      // reload this page mounts from sessionStorage on App's first render,
      // before any addon load has run, so `addons` is [] for a moment even
      // for a user with a dozen installed. Latching here then was permanent
      // (the latch is write-once), and it picked the library record's
      // backdrop over the meta addon's whenever the metaCache seed above had
      // expired, so a reload could show a different hero than a normal open.
      // Wait instead: this effect re-runs when addons land (or when App
      // reports the load finished empty) and takes the normal path.
      if (addonsPending) return;
      // No addon will ever answer — settle on the catalog preview's art
      // immediately rather than leaving the hero waiting on a probe that
      // is never going to run. Unless the latch is held for the library, in
      // which case the hold's release latches from this.
      heroSettledRef.current = { id: meta.id, detail: null };
      setMetaProbeGaveUp(true);
      setMetaProbeDone(true);
      if (heroHoldRef.current) return;
      setHeroArtLatch((prev) => prev ?? resolveHeroArt(null, meta, heroResumeRef.current));
      return;
    }
    let cancelled = false;
    // Resolves to the detail the page ACTUALLY ended up on (or null when no
    // addon answered). The hero art latch below settles off that resolution
    // rather than off the first setDetail — see the note at the tail.
    void (async () => {
      let bestSoFar: MetaDetail | null = null;
      // The lead first, then the fallbacks, exactly as elected above.
      for (const a of metaCandidates) {
        try {
          // Single-flight via the addon URL + meta type/id triplet so
          // StrictMode's double-mount doesn't fire twice for the same
          // call. Dedupe key MUST match across mount cycles — using
          // primitive values directly keeps it stable.
          const d = await dedupedInvoke(
            `meta:${a.url}:${meta.media_type}:${meta.id}`,
            () => invoke<MetaDetail>("fetch_meta_detail", {
              addonUrl:  a.url,
              mediaType: meta.media_type,
              id:        meta.id,
              addonName: a.name,
            }),
          );
          if (cancelled) return;
          if (!d || !d.name) continue;
          // Surface what we got immediately so the page isn't blank
          // while we keep looking for a better source.
          if (!bestSoFar) {
            bestSoFar = d;
            detailOriginRef.current = { addon: a, at: Date.now() };
            setDetail(d);
          }
          // Diagnostic — surfaces what the addon returned for cast /
          // crew so a "no cast showing" report can be triaged from the
          // DevConsole without instrumenting further.
          console.info(
            `[meta] resolved id=${d.id} cast=${d.cast?.length ?? 0} ` +
              `director=${d.director?.length ?? 0} writer=${d.writer?.length ?? 0} ` +
              `producer=${d.producer?.length ?? 0} composer=${d.composer?.length ?? 0} ` +
              `voice_actors=${d.voice_actors?.length ?? 0} studios=${d.studios?.length ?? 0}`,
          );
          // Stamp the anime cache when the addon's genres list flags
          // this title as anime. Two qualifying signals:
          //   • literal "Anime" genre (precise — addon explicitly
          //     classified it)
          //   • "Animation" genre + media_type is series/anime —
          //     covers the AIOMetadata / TMDB-source path that emits
          //     "Animation" instead of "Anime" for anime series.
          // Future right-clicks on this id (CW cards, library grid,
          // catalog cards, search results) will route to the anime-
          // only source list even after the genres get stripped.
          if (Array.isArray(d.genres)) {
            const hasAnime = d.genres.some(
              (g) => typeof g === "string" && /^anime$/i.test(g.trim()),
            );
            const t = (d.media_type ?? "").toLowerCase();
            const hasAnimationSeries = (t === "series" || t === "anime") && d.genres.some(
              (g) => typeof g === "string" && /^animation$/i.test(g.trim()),
            );
            if (hasAnime || hasAnimationSeries) markAnimeId(d.id);
          }
          // For series, prefer a response with a populated videos
          // array — otherwise the episode list stays empty. Keep
          // probing addons until one delivers episodes.
          const isEpisodicMeta = ["series", "anime"].includes(
            (meta.media_type ?? "").toLowerCase(),
          );
          const hasVideos = !!(d.videos && d.videos.length);
          if (!isEpisodicMeta || hasVideos) {
            detailOriginRef.current = { addon: a, at: Date.now() };
            setDetail(d);
            return d;
          }
        } catch { /* try next addon */ }
      }
      return bestSoFar;
    })()
      .catch(() => null)
      .then((finalDetail) => {
        // ── Hero art settles HERE, and only here ──
        // Keyed on the probe loop TERMINATING, not on the first addon
        // answering. `finalDetail` is whichever detail the page actually ended
        // up on — including the with-videos one further down the list that
        // used to replace the first answer's backdrop a beat later (swap
        // source 2 in the latch notes). `prev ??` keeps the write once-only,
        // which is what makes a StrictMode double mount harmless.
        //
        // The resume id and the hold are read through refs: this runs seconds
        // after the effect that created it, and the library may have loaded
        // in between. A held latch is left for the hold's release, which
        // picks up `finalDetail` from heroSettledRef.
        if (cancelled) return;
        heroSettledRef.current = { id: meta.id, detail: finalDetail ?? null };
        setMetaProbeGaveUp(finalDetail == null);
        setMetaProbeDone(true);
        if (heroHoldRef.current) return;
        setHeroArtLatch((prev) => prev ?? resolveHeroArt(
          finalDetail ?? null, meta, heroResumeRef.current,
        ));
      });
    return () => { cancelled = true; };
  }, [metaAddon, metaCandidates, addons, addonsPending, meta, meta.id, meta.media_type]);

  // ── Multi-source ratings enrichment ──
  // Hits a Rust aggregator (fetch_aggregate_ratings) that fans out to
  // every available source — MDBList (IMDb / RT / Metacritic / TMDB /
  // Letterboxd by IMDb id) plus Jikan (MyAnimeList score / rank
  // / popularity) and AniList (averageScore) for anime.
  // Empty array on failure / no record — never throws.
  //
  // Anime detection: the meta detail's anime IDs (mal_id / kitsu_id /
  // anilist_id / anidb_id) are passed through to let Jikan resolve
  // even when the surface id is an IMDb tt-prefix (Frieren via
  // Stremio's tt22248376 still resolves to MAL #52991 via the
  // resolver chain).
  type AggregateRating = {
    source: string;
    value: string;
    kind: string;
    weight: number;
  };
  // Anime if the meta says so or the resolved detail carries an
  // anime-native id (mal/kitsu/anidb). detail ids land async after the
  // meta-detail fetch, so this re-derives each render as they resolve.
  const isAnime =
    (meta.media_type ?? "").toLowerCase() === "anime" ||
    detail?.mal_id != null ||
    detail?.kitsu_id != null ||
    detail?.anidb_id != null;
  // Theatrical + Digital dates for the user's region (TMDB per-country rows,
  // then MDBList): drives the movie countdowns with their basis tag and the
  // "In Theaters" tag. null for non-movies / before the fetch lands, in which
  // case the countdowns fall back to the addon date and the tagged Estimate,
  // and the "In Theaters" tag hides.
  const releaseDates = useMovieReleaseDates(meta.id, detail?.media_type ?? meta.media_type);
  // Early-release check (movieEarly.ts): a film's own stream fetch, read
  // against its Digital date while that is still ahead. The fetch reports its
  // classified answer here; the effect records it once the Digital date is
  // known (the dates can land after the streams), and the countdown reads the
  // record back. No fetch of its own: the page fetches streams anyway.
  const [movieCheck, setMovieCheck] = useState<{ id: string; evidence: MovieEarlyEvidence | null } | null>(null);
  // Checked against the Digital countdown's day once the dates have landed
  // (the countdown shows the Estimate until then, so a check before it would
  // be against a guess that is about to change). A KNOWN date (TMDB or
  // MDBList) makes a find "Out early"; the +45-day Estimate means no date has
  // been announced, so a find there is "Streams available" (the record's
  // `estimate`), never "early".
  const movieDigital = !isEpisodic && detail && releaseDates
    ? computeReleaseCountdowns(detail, Date.now(), releaseDates)
        .find((c) => c.kind === "digital") ?? null
    : null;
  const movieDigitalMs = movieDigital?.targetMs ?? null;
  const movieDigitalEstimate = movieDigital?.basis === "estimated";
  useEffect(() => {
    if (!movieCheck || movieCheck.id !== meta.id) return;
    noteMovieCheck(meta.id, movieDigitalMs, movieCheck.evidence, Date.now(), movieDigitalEstimate);
  }, [movieCheck, movieDigitalMs, movieDigitalEstimate, meta.id]);
  const movieEarly = useMovieEarly(!isEpisodic ? meta.id : null);
  // The stream list's note describes THAT list (this page's current answer),
  // not the stored record, which can be a stronger earlier one.
  const earlyNote = movieDigital && movieCheck?.id === meta.id && movieCheck.evidence
    ? earlyBannerFor(
        {
          ...movieCheck.evidence, checkedAt: Date.now(), digitalMs: movieDigital.targetMs,
          ...(movieDigitalEstimate ? { estimate: true } : {}),
        },
        releaseDayWhere(movieDigital),
      )
    : null;
  const [aggregateRatings, setAggregateRatings] = useState<AggregateRating[]>([]);
  useEffect(() => {
    setAggregateRatings([]);
    if (!meta.id) return;
    const cached = ratingsCache.get(meta.id);
    if (cached && cached.length > 0) {
      // Re-shape legacy cache entries (pre-aggregator) into the new
      // format so existing cached values still render. Once the cache
      // refills with aggregator results these will be overwritten.
      setAggregateRatings(
        cached.map((r) => ({
          source: r.source,
          value: r.value,
          kind: "critic",
          weight: 50,
        })),
      );
    }
    let cancelled = false;
    const input = {
      imdb_id:    meta.id.startsWith("tt") ? meta.id : null,
      mal_id:     detail?.mal_id     ?? null,
      kitsu_id:   detail?.kitsu_id   ?? null,
      anilist_id: null,                       // not in current MetaDetail
      anidb_id:   detail?.anidb_id   ?? null,
      title:      meta.name,
      year:       meta.release_info ? Number(meta.release_info.slice(0, 4)) || null : null,
      is_anime:   isAnime,
    };
    dedupedInvoke(
      // Keyed on the IDS THE ANSWER IS COMPUTED FROM, not just the meta id.
      // This effect runs twice: once before the meta probe resolves (mal /
      // kitsu / anidb all null) and again once it has. Keyed on meta.id alone
      // those two runs collided, the second was handed the first's in-flight
      // promise, and the id-less answer -- which falls through to a title
      // search and can elect the wrong MAL entry -- was what got rendered AND
      // written into the 7-day ratings cache. Same hazard CLAUDE.md documents
      // for the hover card, and the same fix.
      `ratings:${meta.id}:${isAnime ? "anime" : "std"}`
        + `:${detail?.mal_id ?? ""}:${detail?.kitsu_id ?? ""}:${detail?.anidb_id ?? ""}`,
      () => invoke<AggregateRating[]>("fetch_aggregate_ratings", { input }),
    )
      .then((r) => {
        if (cancelled) return;
        const list = Array.isArray(r) ? r : [];
        setAggregateRatings(list);
        // Persist as the legacy { source, value }[] shape so existing
        // cache infrastructure keeps working without a schema bump.
        ratingsCache.set(
          meta.id,
          list.map((row) => ({ source: row.source, value: row.value })),
        );
      })
      .catch(() => {});
    return () => { cancelled = true; };
    // detail's anime ids land async after the meta-detail fetch, so we
    // re-fire when those resolve. Same id space ⇒ dedup key keeps the
    // network call to one per (id, anime?) tuple per session.
  }, [meta.id, meta.media_type, detail?.mal_id, detail?.kitsu_id, detail?.anidb_id]);

  /** Merged rating list — `detail.ratings` (addon-supplied) deduplicated
   *  by source and overlaid with the aggregator's results. Aggregator
   *  values win on collision because they go through the explicit
   *  source-label normalization in ratings.rs. */
  const mergedRatings = useMemo(() => {
    type RatingRow = { source: string; value: string; kind?: string; weight?: number };
    // Drop sources with no usable value (empty / "0.0" — the MDBList
    // Letterboxd row for series/anime is the canonical junk), and drop
    // Letterboxd entirely for anime since it's movie-only on MDBList.
    const accept = (r: { source: string; value: string }) =>
      hasUsableRating(r.value) &&
      !(isAnime && r.source.toLowerCase() === "letterboxd");
    const map = new Map<string, RatingRow>();
    for (const r of detail?.ratings ?? []) {
      if (accept(r)) map.set(r.source.toLowerCase(), { source: r.source, value: r.value });
    }
    for (const r of aggregateRatings) {
      if (accept(r)) map.set(r.source.toLowerCase(), r);
    }
    // For anime, surface the anime-native sources first — MAL score,
    // AniList, then MAL rank & popularity — so the detail page shows the
    // same MAL trio the hover card does instead of letting IMDb/RT/MC
    // crowd them past the six-tile cap. Otherwise sort by aggregator
    // weight DESC (IMDb 100, MAL 95, RT 90, …; addon-only sources 50).
    const ANIME_FIRST = ["myanimelist", "anilist", "mal rank", "mal popularity"];
    const sorted = [...map.values()].sort((a, b) => {
      if (isAnime) {
        const ai = ANIME_FIRST.indexOf(a.source.toLowerCase());
        const bi = ANIME_FIRST.indexOf(b.source.toLowerCase());
        if (ai !== bi) {
          if (ai === -1) return 1;
          if (bi === -1) return -1;
          return ai - bi;
        }
      }
      return (b.weight ?? 50) - (a.weight ?? 50);
    });
    return groupRatingsByBrand(sorted);
  }, [detail?.ratings, aggregateRatings, isAnime]);

  // Fetch streams: movies use parent id; series/anime use the picked video
  // id, falling back to the resume video id from the library if the user
  // hasn't picked an episode yet (Continue Watching path).
  //
  // The user's Stream Providers setting filters which addons are queried.
  // While streamAddonUrls is null (default), every addon is forwarded to
  // fetch_streams; an explicit array limits the query to just those URLs
  // (preserving the user's chosen order). Non-stream addons (subtitles,
  // catalog-only, etc.) are gated by the manifest check on the Rust side
  // anyway, so leaving them in the list when null is harmless.
  // Extracted so the "Refresh streams" button can re-invoke it with
  // `force` to bypass the in-memory cache. The wrapper effect below
  // drives the automatic fetch on target / addon change exactly as
  // before; `force` only matters for the manual refresh path.
  //
  // `detailVideos` is a dep for the embedded-streams check alone: a movie's
  // target never becomes `activeVideo`, so without it a fan-out started
  // before the meta landed would stand. The re-run is cheap either way (an
  // in-flight fan-out is shared through dedupedInvoke, a finished one is a
  // cache hit).
  const detailVideos = detail?.videos;
  // The latest re-read of the addon that produced `detail`, with when it
  // answered. `detail` is only as fresh as the page, and an embedded url can
  // be a signed or debrid link that has since expired, so a Refresh, or a run
  // over an embed older than TTL_EMBEDDED_STREAMS_MS, re-reads the meta. The
  // answer is parked here rather than swapped into `detail`, which would
  // re-run every effect keyed on it (arcs, anime extras, credits) for the
  // videos' streams. Valid only over the `detail.videos` it was read against:
  // a newer meta load supersedes it.
  const [refreshedEmbedded, setRefreshedEmbedded] = useState<{
    of: VideoEntry[] | undefined;
    videos: VideoEntry[];
    at: number;
  } | null>(null);
  // Bumped by every run, so a re-read that fails after a later run took over
  // does not end that run's spinner.
  const streamRunRef = useRef(0);
  // `keepShown` (the stale re-read on window restore): a fresh fan-out that
  // leaves the rows on screen (the header spins, as over an embedded list's
  // Refresh) and swaps them only for an answer that has streams. Cleared
  // first, an offline restore (Wi-Fi not back yet) turned a usable list into
  // an empty "no streams" panel.
  const runStreamFetch = useCallback((force = false, keepShown = false): (() => void) | void => {
    let cancelled = false;
    const run = ++streamRunRef.current;
    // `openEpisodeSnapshot` is the explicitly-requested episode (e.g. a
    // watch-party "Join & sync" lands here with the room's videoKey). Use the
    // mount-stable SNAPSHOT (not the live prop, which is consumed/nulled on
    // mount) as the final fallback so streams fetch for the RIGHT episode even
    // before the meta detail's `videos` array resolves (activeVideo null) and
    // when Stremio's library state.video_id (resumeVideoId) is stale/absent.
    const episodicId = activeVideo?.id ?? resumeVideoId ?? openEpisodeSnapshot;
    if (isEpisodic && !episodicId) {
      setStreams([]);
      setStreamsLoading(false);
      return;
    }
    const targetId = isEpisodic ? episodicId! : meta.id;
    const queryAddons = streamQueryAddons(addons);
    // A film's answer is its early-release check only when a stream provider
    // was really asked (after a reload the addon list starts empty, and that
    // empty answer is not "nothing out yet").
    const asksProviders = queryAddons.some(isStreamProvider);
    // Dedupe key: addon-url set + media_type + targetId. The set is
    // hashed via JSON to keep it stable; addon order doesn't change
    // within a render batch so JSON.stringify is sufficient.
    const queryKey = `streams:${meta.media_type}:${targetId}:${queryAddons.map((a) => a.url).join("|")}`;

    // Embedded per-video streams (Stremio parity): a meta addon may put a
    // `streams` list on the Video object itself, and Stremio then shows those
    // INSTEAD of the addon fan-out for that video. Checked before the stream
    // cache so a fan-out cached for this target cannot shadow them. The
    // lookup by id covers every target that is not `activeVideo` (a movie's
    // own id, and the resume / party ids, which are bare strings). Never
    // written to the stream cache, which holds fan-out results under the
    // fan-out key: parked there, an embedded list would be served as a
    // fan-out by any later run that does not see it, until a Refresh cleared
    // it. It is rebuilt from the meta on every run instead.
    //
    // The page's own `detail` decides WHETHER this video embeds, and the
    // latest re-read of its addon decides WHAT it embeds now. A re-read with
    // no streams for it means the fan-out, but not for good: every Refresh
    // re-reads again for as long as the page's own detail embeds.
    const pageEmbedded = activeVideo?.id === targetId && activeVideo.streams?.length
      ? activeVideo.streams
      : detailVideos?.find((v) => v.id === targetId)?.streams;
    if (pageEmbedded && pageEmbedded.length > 0) {
      // The early-release note describes the list shown; an embedded list is
      // not the fan-out an earlier run may have checked.
      if (!isEpisodic) setMovieCheck(null);
      const origin = detailOriginRef.current;
      const reread = refreshedEmbedded && refreshedEmbedded.of === detailVideos ? refreshedEmbedded : null;
      const embedded = reread ? reread.videos.find((v) => v.id === targetId)?.streams ?? [] : pageEmbedded;
      const readAt = reread?.at ?? origin?.at ?? Date.now();
      const stale = embedded.length > 0 && Date.now() - readAt >= TTL_EMBEDDED_STREAMS_MS;
      if (origin && (force || stale)) {
        // Re-read the SAME addon the list came from, not the elected walk: a
        // later provider answering without an embed says nothing about this
        // one. Through metaCache with no age allowance, which also hands
        // Next-Up and the source switcher the fresh links. The answer lands
        // in `refreshedEmbedded`, whose change re-runs this fetch for the
        // current target and ends the spinner. Only a real answer counts:
        // when the addon fails (null, the stripped copy metaCache keeps over
        // a failed refetch, or a series answer with no episode list), the
        // list already shown stays. With the fan-out standing in, that
        // fan-out owns the spinner, so a failure here leaves it alone.
        const of = detailVideos;
        void getMetaDetail(origin.addon, meta.media_type, meta.id, 0)
          .catch(() => null)
          .then((d) => {
            if (!d || keptWithoutStreams(d) || (isEpisodic && !d.videos?.length)) {
              if (force && embedded.length > 0 && streamRunRef.current === run) setStreamsLoading(false);
              return;
            }
            const videos = d.videos ?? [];
            // A Refresh that finds the embed gone falls back to the fan-out,
            // and that must be a fresh one too, not the stream cache's.
            if (force && embedded.length > 0 && !videos.find((v) => v.id === targetId)?.streams?.length) {
              streamCacheDelete(queryKey);
            }
            setRefreshedEmbedded({ of, videos, at: Date.now() });
          });
        if (embedded.length > 0) {
          // Refresh spins over the rows until the answer lands. An aged list
          // shows at once instead, with no spinner, and the re-read's rows
          // replace it.
          if (force) {
            setStreamsLoading(true);
          } else {
            setStreams(embedded);
            setStreamMeta({ errors: [], warnings: [], info: [], stats: [] });
            setStreamsLoading(false);
          }
          return;
        }
        // A Refresh while the fan-out stands in: refresh that below as well,
        // and let the re-read swap the embedded rows back in if they return.
        // The run that swap starts supersedes this one, so the fan-out's
        // late answer cannot overwrite them (see `run` below).
      } else if (embedded.length > 0) {
        setStreams(embedded);
        setStreamMeta({ errors: [], warnings: [], info: [], stats: [] });
        setStreamsLoading(false);
        return;
      }
    }

    setStreamsLoading(true);
    if (!keepShown) {
      setStreams([]);
      setStreamMeta({ errors: [], warnings: [], info: [], stats: [] });
      // The previous run's answer must not be recorded once this one started.
      if (!isEpisodic) setMovieCheck(null);
    }

    // 3-minute in-memory cache — closing and reopening the same
    // episode shouldn't refetch from every addon. Skips both the
    // network fanout and the spinner. A manual refresh (`force`)
    // drops the cached snapshot so the next read misses and we pay a
    // fresh fan-out; the button is disabled while loading so there's
    // never a concurrent in-flight call to dedupe into.
    if (force) {
      streamCacheDelete(queryKey);
    } else {
      const cached = streamCacheGet(queryKey);
      if (cached) {
        if (Array.isArray(cached)) {
          setStreams(cached as unknown as StreamEntry[]);
          setStreamMeta({ errors: [], warnings: [], info: [], stats: [] });
        } else {
          setStreams(cached.streams ?? []);
          setStreamMeta(cached.metadata ?? { errors: [], warnings: [], info: [], stats: [] });
          if (!isEpisodic && asksProviders) setMovieCheck({ id: targetId, evidence: classifyStreamAnswer(cached) });
        }
        setStreamsLoading(false);
        return () => { cancelled = true; };
      }
    }

    // `run` as well as `cancelled`: a Refresh's run is never cancelled (the
    // event handler has nowhere to keep the cleanup), so without it a force
    // fan-out that lands after a later run would overwrite that run's list.
    const superseded = () => cancelled || streamRunRef.current !== run;
    dedupedInvoke(queryKey, () => invoke<StreamFetchResult>("fetch_streams", {
      addons:    queryAddons,
      mediaType: meta.media_type,
      id:        targetId,
    }))
      .then((r) => {
        if (superseded()) return;
        // A background re-read that found nothing (offline, every addon
        // failing) keeps the rows it was meant to refresh; a click re-reads a
        // stale pick on its own anyway.
        if (keepShown && !(Array.isArray(r) ? r : r.streams ?? []).length) return;
        streamCachePut(queryKey, r);
        // Streams for an episode listed as not yet aired: it has (availableEarly.ts).
        if (isEpisodic) {
          const list = Array.isArray(r) ? r : r.streams ?? [];
          noteStreamsFound(detailVideos?.find((v) => v.id === targetId) ?? null, countEpisodeEvidence(list));
        } else if (!Array.isArray(r) && asksProviders) {
          // A film's answer is its early-release check (movieEarly.ts).
          setMovieCheck({ id: targetId, evidence: classifyStreamAnswer(r) });
        }
        // Tauri may emit either the new `{ streams, metadata }` envelope or
        // (for the brief moment a stale dev build is running) the legacy
        // `StreamEntry[]` array. Defensive-decode either shape so a hot
        // reload mid-edit doesn't strand the panel with `undefined`.
        if (Array.isArray(r)) {
          setStreams(r as unknown as StreamEntry[]);
          setStreamMeta({ errors: [], warnings: [], info: [], stats: [] });
        } else {
          setStreams(r.streams ?? []);
          setStreamMeta(r.metadata ?? { errors: [], warnings: [], info: [], stats: [] });
        }
      })
      .catch(() => {})
      .finally(() => { if (!superseded()) setStreamsLoading(false); });
    return () => { cancelled = true; };
  }, [addons, meta.id, meta.media_type, activeVideo, detailVideos, refreshedEmbedded, resumeVideoId, isEpisodic, openEpisodeSnapshot]);

  useEffect(() => runStreamFetch(), [runStreamFetch]);

  // Manual "Refresh streams" — StreamsPanel's header button dispatches
  // this window event (decoupled the same way as
  // aura:detail-season-changed rather than threading a callback through
  // UnifiedPanel's prop list). Re-bound whenever runStreamFetch's
  // identity changes so it always refetches the CURRENT target, and
  // `force` skips the in-memory cache.
  useEffect(() => {
    const onRefresh = () => runStreamFetch(true);
    window.addEventListener("aura:streams-refresh", onRefresh);
    return () => window.removeEventListener("aura:streams-refresh", onRefresh);
  }, [runStreamFetch]);

  // A list shown across a long hide (the tray, a minimize) is read again when
  // the window comes back, if its links are past STREAM_URL_MAX_AGE_MS: nothing
  // else re-runs the fetch while the page stays mounted, and an old addon url
  // can serve two different files (streamFreshness.ts). Playback re-reads a
  // stale pick on its own too; this only spares the click that wait, so the
  // re-read keeps the shown rows until fresh ones land. Refs, so the effect
  // runs on the visibility edge alone.
  const windowHidden = useWindowHidden();
  const staleCheckRef = useRef({ streams, streamsLoading, runStreamFetch });
  staleCheckRef.current = { streams, streamsLoading, runStreamFetch };
  useEffect(() => {
    if (windowHidden) return;
    const { streams: shown, streamsLoading: loading, runStreamFetch: run } = staleCheckRef.current;
    if (loading) return;
    const now = Date.now();
    if (shown.some((s) => isStaleStreamUrl(s, now))) {
      console.info("[streams] the stream list is past its link age - reading it again");
      run(true, true);
    }
  }, [windowHidden]);

  // When `detail.videos` arrives AND the user has a resume target AND no
  // active episode yet, snap the active episode to the resume one. This
  // makes the streams panel "Now playing: S01E05" caption render properly
  // and the metadata-display logic light up downstream.
  //
  // Routed through resolveResumeEpisode so a stale-shape id from the
  // library state (e.g. `tt22248376:1:34` written before cour
  // aggregation) still anchors to the right VideoEntry in the new
  // multi-cour shape. Without this fallback the streams pane caption
  // stayed blank for users whose CW entries pre-date the AIOMetadata
  // patch.
  useEffect(() => {
    if (activeVideo) return;
    if (!isEpisodic) return;
    if (!resumeVideoId) return;
    const v = resolveResumeEpisode(resumeVideoId, detail?.videos);
    if (v) setActiveVideo(v);
  }, [detail?.videos, resumeVideoId, isEpisodic, activeVideo]);

  // An open that named its episode and went straight to its streams (the EOS
  // Spotlight's EpisodePanel, a Watch Party join): snap `activeVideo` to THAT
  // episode once the videos arrive. Declared after the resume effect, so when
  // both fire in one pass this one wins. Without it the play target carried no
  // season, episode number or title (no Fix match pick, no player subtitle).
  // Exact id only: a party's episode may be missing from this member's list,
  // and the nearest guess would be a different episode. Unmatched, the streams
  // and the play target keep using the snapshot id itself.
  useEffect(() => {
    if (activeVideo) return;
    if (!isEpisodic || !openedInStreams || !openEpisodeSnapshot) return;
    const v = detail?.videos?.find((x) => x.id === openEpisodeSnapshot);
    if (v) setActiveVideo(v);
  }, [detail?.videos, openedInStreams, openEpisodeSnapshot, isEpisodic, activeVideo]);

  // Notification deep-link: populate the episode synopsis by selecting the
  // ringed episode — WITHOUT switching to streams mode (stay on the list so the
  // user sees the ring + scroll + synopsis together). Guarded on panelMode so it
  // never fights a real episode click (which routes to streams).
  useEffect(() => {
    if (!ringEpisodeId) return;
    if (activeVideo) return;
    if (panelMode === "streams") return;
    if (!isEpisodic) return;
    const v = resolveResumeEpisode(ringEpisodeId, detail?.videos);
    if (v) setActiveVideo(v);
  }, [ringEpisodeId, detail?.videos, panelMode, isEpisodic, activeVideo]);

  const groupedStreams = useMemo(() => {
    const map = new Map<string, StreamEntry[]>();
    for (const s of streams) {
      const list = map.get(s.addon_name) ?? [];
      list.push(s);
      map.set(s.addon_name, list);
    }
    return [...map.entries()];
  }, [streams]);

  // Hero art: read from the LATCH, never from `detail`. These two are null
  // while the art is still resolving (or held, see heroAwaitsLibrary) and then
  // take a value once. The logo never changes after that; the background
  // changes again only for an explicit picker choice or the one-shot
  // dead-override fallback (see the INVARIANT). Even then no <img> sees a
  // second src, because the backdrop layer is KEYED by URL: a new background
  // mounts a new element rather than changing the old one's src (a src change
  // is what tripped ImageLoader's reset back to a skeleton mid-view).
  const heroArt = heroArtLatch?.background ?? null;
  const logoArt = heroArtLatch?.logo ?? null;

  // The single reveal beat: every latched asset has decoded. Both gates are
  // vacuously true when the corresponding art is absent, so an item with no
  // logo reveals as soon as its backdrop is ready, and an item with no art at
  // all reveals the moment it settles.
  const firstReveal =
    heroArtLatch !== null &&
    (!heroArt   || bgReady) &&
    (!logoArt   || logoReady);
  // Revealed stays revealed for the rest of the open. A picker choice swaps
  // the backdrop under a page that is already showing; it does not replay the
  // entrance (the backdrop layer gates its own fade on bgReady instead).
  const revealed = heroShown || firstReveal;
  // An opaque image fills the hero: the backdrop has decoded and is revealed
  // (not merely "ready" because it failed), or a crossfade's outgoing image,
  // which is fully opaque unless it is the image that failed, is still
  // mounted. The ambient base under it is then invisible. `.is-covered` is
  // inert now: the base is static (App.css .detail-backdrop-skeleton), so
  // there is no drift to freeze. The class stays as a hook for any future
  // paint-heavy layer under the hero.
  const heroCovered =
    (bgUnderlay !== null && bgUnderlay !== bgFailedSrc) ||
    (heroArt !== null && revealed && bgReady && bgFailedSrc !== heroArt);
  useEffect(() => {
    if (firstReveal) setHeroShown(true);
  }, [firstReveal]);

  // The crossfade's outgoing image is dropped once the incoming one has
  // decoded AND finished fading in over it.
  useEffect(() => {
    if (!bgUnderlay || !bgReady) return;
    const t = setTimeout(() => setBgUnderlay(null), HERO_REVEAL_MS);
    return () => clearTimeout(t);
  }, [bgUnderlay, bgReady]);

  // What "Automatic" resolves to right now: the hero's art with no stored
  // choice. Resolved against the latch's own source detail, so with no choice
  // stored the Automatic tile is exactly what the hero is showing. Before the
  // latch settles, against the best detail on hand.
  const automaticHeroArt = (): HeroArt => heroArtFrom(
    heroArtLatch ? heroArtLatch.source : (detail ?? peekRichestCachedDetailById(meta.id)),
    meta,
    arcHeroArt(meta.id, heroResumeRef.current),
  );

  // Re-latch the BACKGROUND (never the logo) for an explicit choice or the
  // dead-override fallback. Whatever is on screen right now stays underneath
  // as bgUnderlay until the new image has decoded, so the swap never shows the
  // ambient base. While a crossfade is still in flight the underlay is the
  // one that stays: it is fully opaque, where the incoming image may be half
  // faded in, and dropping the underlay then let the ambient base show
  // through (a dark dip on every quick second pick). Going back to an image
  // that is still MOUNTED (the underlay, or the image on screen) reuses that
  // element, which is kept by key: its onLoad will not fire again, so it
  // must count as ready now or its layer would sit at opacity 0 for good.
  const swapHeroBackground = (nextBg: string | null, overridden: boolean) => {
    const onScreen = bgUnderlay ?? (heroShown && bgReady ? heroArt : null);
    const reused = nextBg !== null && (nextBg === onScreen || nextBg === bgUnderlay);
    setHeroArtLatch((prev) => prev
      ? { ...prev, background: nextBg, overridden }
      // A choice made before the latch settled latches now. The logo comes
      // from the best detail on hand, since an explicit pick should not wait.
      : { ...heroArtFrom(detail ?? peekRichestCachedDetailById(meta.id), meta), background: nextBg, overridden });
    setBgUnderlay(onScreen && onScreen !== nextBg ? onScreen : null);
    setBgReady(nextBg === null || reused);
  };

  // A picker tile was chosen (null = the Automatic tile).
  const applyBackdropChoice = (chosen: string | null) => {
    const auto = automaticHeroArt().background;
    // Choosing what Automatic already shows stores NOTHING, so a later change
    // to the addon's art still flows through instead of being frozen by a
    // choice that changed nothing.
    const stored = chosen && chosen !== auto ? chosen : null;
    backdropPickedRef.current = true;
    saveHeroBackdrop(meta.id, stored);
    setBackdropPicker((p) => (p ? { ...p, current: stored } : p));
    const nextBg = stored ?? auto;
    if (heroArtLatch && nextBg === heroArt) {
      if (heroArtLatch.overridden !== !!stored) {
        setHeroArtLatch({ ...heroArtLatch, overridden: !!stored });
      }
      return;
    }
    swapHeroBackground(nextBg, !!stored);
  };

  // ImageLoader has already spent its retries when this fires. A stored
  // choice that will not load falls back to automatic art for THIS open,
  // silently and at most once (a second failure is an ordinary dead backdrop),
  // and the stored choice is KEPT for one more try: the failure may be
  // transient. The second open in a row on which it fails forgets it
  // (noteHeroBackdropFailed); a load in between clears the count. If
  // automatic resolves to the same URL there is nothing to fall back to.
  //
  // A pick that fails MID-CROSSFADE (its predecessor still mounted underneath)
  // goes back to that predecessor instead, whatever the fallback budget: the
  // alternative was to mark the dead image ready, drop the underlay 400 ms
  // later and leave the hero on the ambient base for the rest of the open.
  // A choice that has just failed in front of the user is not kept either:
  // the stored choice follows what is back on screen.
  const onHeroBackdropError = () => {
    if (bgUnderlay && bgUnderlay !== heroArt) {
      const back = bgUnderlay;
      const stored = loadHeroBackdrop(meta.id);
      if (heroArt && stored === heroArt) {
        const keep = back === automaticHeroArt().background ? null : back;
        saveHeroBackdrop(meta.id, keep);
        setBackdropPicker((p) => (p ? { ...p, current: keep } : p));
      }
      console.info("[meta] picked hero backdrop did not load; kept the previous one");
      setHeroArtLatch((prev) => (prev
        ? { ...prev, background: back, overridden: loadHeroBackdrop(meta.id) === back }
        : prev));
      setBgUnderlay(null);
      setBgReady(true);
      return;
    }
    if (heroArtLatch?.overridden && !overrideFallbackUsedRef.current) {
      overrideFallbackUsedRef.current = true;
      const failed = heroArtLatch.background;
      const forgotten = !backdropPickedRef.current && !!failed && noteHeroBackdropFailed(meta.id, failed);
      if (forgotten) {
        console.info("[meta] stored hero backdrop did not load on two opens in a row; forgot it");
        setBackdropPicker((p) => (p ? { ...p, current: null } : p));
      }
      const auto = automaticHeroArt().background;
      if (auto !== failed) {
        if (!forgotten) console.info("[meta] stored hero backdrop did not load; using automatic art for this open");
        swapHeroBackground(auto, false);
        return;
      }
    }
    setBgFailedSrc(heroArt);
    setBgReady(true);
  };

  // A stored choice that loads clears any failed opens counted against it.
  const onHeroBackdropLoad = () => {
    if (heroArtLatch?.overridden && heroArt) noteHeroBackdropLoaded(meta.id, heroArt);
    setBgReady(true);
  };

  // Right-click on bare hero area offers the backdrop picker. Which clicks
  // count is decided by TARGET (see HERO_MENU_EXEMPT): main.tsx's suppressor
  // preventDefault()s every contextmenu event, so `defaultPrevented` cannot
  // say whether an episode row or stream row already raised its own menu. A
  // portalled child (a stream badge popover, the picker itself) bubbles here
  // through React without being a DOM descendant, hence the `contains`.
  const libraryById = useLibraryMap();
  const onHeroContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const t = e.target;
    if (!(t instanceof Element) || !e.currentTarget.contains(t)) return;
    if (t.closest(HERO_MENU_EXEMPT)) return;
    e.preventDefault();
    const x = e.clientX;
    const y = e.clientY;
    const active = document.activeElement;
    const returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
    const current = loadHeroBackdrop(meta.id);
    const origin = detailOriginRef.current;
    const candidates = collectBackdropCandidates({
      preview: meta,
      addons,
      live: detail && origin ? { detail, addonUrl: origin.addon.url } : null,
      libraryBackground: libraryById.get(meta.id)?.background ?? null,
      resumeVideoId: heroResumeRef.current,
      override: current,
    });
    const automatic = automaticHeroArt().background;
    // A choice needs two different images, counting what Automatic shows.
    const distinct = new Set(candidates.map((c) => c.url));
    if (automatic) distinct.add(automatic);
    // Not before the hero has settled either: a pick then latched from
    // whatever detail was on hand, freezing the logo and what Automatic means
    // for the rest of the open, and the probe's answer was thrown away.
    const settled = heroArtLatch !== null;
    const choosable = settled && distinct.size >= 2;
    openContextMenu(x, y, [{
      label: "Change backdrop…",
      icon: <BackdropIcon />,
      disabled: !choosable,
      hint: choosable
        ? undefined
        : settled ? "Aura only knows one backdrop for this title." : "Available once the artwork has loaded.",
      // The Downloads panel sits above the picker's layer and both close on
      // Escape, so one press would close both; it goes first.
      onClick: () => { closeDownloadsPanel(); setBackdropPicker({
        x,
        y,
        automatic,
        automaticSource: candidates.find((c) => c.url === automatic)?.label ?? null,
        candidates,
        current,
        returnFocus,
      }); },
    }]);
  };

  // Bounded wait on the logo only. Coupling the two assets is the point — it's
  // what makes the hero settle once — but an <img> whose request stalls fires
  // neither load nor error, and without a bound one hung logo would hold a
  // perfectly good backdrop off screen indefinitely. After this grace period
  // we let the reveal go; a logo that lands later simply fades in then. The
  // BACKDROP has no equivalent bound on purpose: if it never arrives there is
  // nothing to reveal, and the ambient base is already the correct resting
  // state.
  useEffect(() => {
    if (!logoArt || logoReady) return;
    const t = setTimeout(() => setLogoReady(true), 1200);
    return () => clearTimeout(t);
  }, [logoArt, logoReady]);
  // Series poster used as the thumbnail for UNAIRED episodes (instead of a
  // blurred frame) — portrait poster cropped to the 16:9 thumb.
  const episodeFallbackArt = detail?.poster ?? detail?.background ?? meta.poster ?? null;

  const openTransform = fromRect
    ? (() => {
        const w = window.innerWidth, h = window.innerHeight;
        const sx = fromRect.width / w;
        const sy = fromRect.height / h;
        const tx = fromRect.left + fromRect.width  / 2 - w / 2;
        const ty = fromRect.top  + fromRect.height / 2 - h / 2;
        return `translate3d(${tx}px, ${ty}px, 0) scale(${sx}, ${sy})`;
      })()
    : "scale(0.96)";

  const targetForPlay = (video?: VideoEntry | null) => ({
    // EPISODE id mirrors the streams-fetch `episodicId` resolution: when
    // `video` hasn't resolved yet — a Watch-Together member joining the party's
    // episode (openVideo → streams mode, before detail.videos load), or an EOS
    // streams-mode open — fall back to the REQUESTED episode (resumeVideoId /
    // openEpisodeSnapshot) BEFORE meta.id. Without this the target was keyed at
    // the SERIES ROOT, so the played target didn't match the streams we fetched
    // (for the episode) and a joining party member's videoKey was the root and
    // never matched the leader's episode (party "stuck 1 of N", follower never
    // in-sync).
    id:         isEpisodic
                  ? (video?.id ?? resumeVideoId ?? openEpisodeSnapshot ?? meta.id)
                  : (video?.id ?? meta.id),
    // For series we ALWAYS want the library record keyed at the series
    // root, regardless of which episode is playing — that matches
    // Stremio's official client (state.video_id stores the episode).
    // Movies and other non-episodic content use the same id for both.
    series_id:  isEpisodic ? meta.id : (video?.id ?? meta.id),
    media_type: meta.media_type,
    name:       detail?.name ?? meta.name,
    // The logo the hero is showing. Without it App fell back to the CATALOG
    // preview's `logo` (selectedMeta), which many catalog rows do not carry
    // even when the meta detail does, so the buffering overlay showed the
    // text title for a film whose detail page showed a logo (The Odyssey).
    logo:       heroArtLatch?.logo ?? detail?.logo ?? meta.logo ?? null,
    // AIOMetadata-supplied scoring inputs — drives the Original Language
    // Audio algorithm in PlayerOverlay. Falls back through genres /
    // country when the structured fields aren't populated (e.g. when
    // AIOMetadata's Redis cache still holds a pre-update blob).
    scoring: {
      original_language:    detail?.original_language ?? null,
      production_countries: detail?.production_countries ?? [],
      genres:               detail?.genres ?? [],
      country:              detail?.country ?? null,
    },
    episode:    video
      ? (video.season != null && video.episode != null
        ? `S${String(video.season).padStart(2, "0")}E${String(video.episode).padStart(2, "0")}`
        : undefined)
      : undefined,
    episode_title: video?.title ?? undefined,
    // Numeric pass-through for scrobble.rs's dual-numbering
    // payloads. The picker's VideoEntry numbers are authoritative:
    // they're what the user selected and what the toast displays.
    season:      video?.season ?? undefined,
    episode_num: video?.episode ?? undefined,
  });

  // When user picks an episode → flip the panel to streams.
  const handlePickEpisode = (v: VideoEntry) => {
    // Another episode is the member's own choice, not the party's.
    partyAutoRef.current = false;
    setActiveVideo(v);
    setPanelMode("streams");
  };

  // Watch Party "Join & sync": play the host's stream as soon as this
  // member's own list carries it by content (info hash or file name,
  // `partyAutoPlayMatch`), so joining is the one click. The same path as a
  // click on that row, so the join sync (playStream.ts `isPartyJoin`) is
  // unchanged, and the row stays highlighted for anyone who goes back to
  // pick by hand. Armed only by that open and fires once. It waits while
  // the room is on another title or episode (a season pack shares one info
  // hash across episodes) and stands down when the member leaves the list
  // (the episodes view, another episode) or the page closes. A settled,
  // non-empty list with no such row says so once and stays armed, so the
  // host switching to a source this member has still joins them.
  const [partyJoinArmed] = useState(!!partyAutoPlay);
  const partyAutoRef = useRef(partyJoinArmed);
  const partyMissToldRef = useRef(false);
  useEffect(() => {
    if (partyAutoPlay) onConsumePartyAutoPlay?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The play target is only whole once the page has its meta: before it, a
  // play carries no season, episode number or title, logo or audio scoring
  // (the scrobble, skip cour, player subtitle and original-language audio all
  // read them), and the streams can easily land first (stream cache, a fast
  // addon). So it waits for the room's episode to resolve, or for the probe to
  // settle (a series whose meta has no episode list included). A probe that
  // never settles stops holding the join after PARTY_META_WAIT_MS.
  const [partyMetaWaitOver, setPartyMetaWaitOver] = useState(false);
  useEffect(() => {
    if (!partyJoinArmed) return;
    const t = setTimeout(() => setPartyMetaWaitOver(true), PARTY_META_WAIT_MS);
    return () => clearTimeout(t);
  }, [partyJoinArmed]);
  // A series whose list HAS the episode waits for the snap effect to make it
  // `activeVideo`, even once the probe is done: that lands a render later.
  const partyEpisodeListed = !!detail?.videos?.some((v) => v.id === openEpisodeSnapshot);
  const partyMetaReady = partyMetaWaitOver || (isEpisodic
    ? activeVideo?.id === openEpisodeSnapshot
      || (!partyEpisodeListed && (metaProbeDone || !!detail?.videos?.length))
    : detail != null || metaProbeDone);
  useEffect(() => {
    if (!partyAutoRef.current) return;
    if (closing || panelMode !== "streams") { partyAutoRef.current = false; return; }
    if (streamsLoading || !partyStreamKey || streams.length === 0 || !partyMetaReady) return;
    const target = targetForPlay(activeVideo);
    if (isEpisodic && target.id !== openEpisodeSnapshot) return;
    const w = getWatchState();
    if (w.status !== "connected" || w.roomVideoKey !== target.id) return;
    const match = partyAutoPlayMatch(streams, partyStreamKey);
    if (match) {
      partyAutoRef.current = false;
      onPlayStream(match, target);
      return;
    }
    if (addonsPending || !addonsSettled || partyMissToldRef.current) return;
    partyMissToldRef.current = true;
    // A row matched only by its title line is highlighted, not played.
    showAppToast(streams.some((s) => streamMatchesParty(s, partyStreamKey))
      ? "Pick the highlighted stream to join the party."
      : likelyPartyMatch(streams, w.roomStreamLabel)
        ? "The host's stream isn't in your sources. The closest release is marked \"Likely in sync\"."
        : "The host's stream isn't in your sources. Pick one to join the party.");
    // targetForPlay is rebuilt every render; everything it reads that can
    // change the target is a dep here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closing, panelMode, streamsLoading, partyStreamKey, streams, activeVideo, isEpisodic, openEpisodeSnapshot, addonsPending, addonsSettled, partyMetaReady]);

  // The action row's Watch Trailer button and its label, worked out once here
  // so the row hold below keys on exactly what the button shows.
  // `||`: an empty id shows no button, as the old `detail?.trailer_yt_id &&` test.
  const trailerYtId = onPlayTrailer ? detail?.trailer_yt_id || null : null;
  const trailerLaunching = trailerYtId != null && trailerLaunchingId === trailerYtId;
  const trailerPct = trailerDepProgress == null ? null : Math.round(trailerDepProgress * 100);
  const trailerLabel = trailerYtId == null
    ? ""
    : !trailerLaunching
      ? "Watch Trailer"
      : trailerPct != null
        ? `Setting up… ${trailerPct}%`
        : "Loading trailer…";
  // Every change that resizes the centred action row without a press holds
  // its toggles' remove swap (holdRowToggles): the trailer button appearing,
  // its label, and the Library / Queue labels flipping from elsewhere.
  const actionRowRef = useActionRowHold(
    `${trailerLabel}|${inLibrary ? 1 : 0}|${inQueue ? 1 : 0}`,
  );

  // Reduced motion keeps both fades and drops the card zoom and the exit
  // scale (house rule: fades stay, travel and scale go).
  const reduceMotion = reducedMotionOn();
  const restTransform = "translate3d(0,0,0) scale(1)";

  return (
    <div
      className="fixed left-0 right-0 bottom-0 z-[60] overflow-hidden"
      inert={closing || undefined}
      aria-hidden={closing || undefined}
      onContextMenu={onHeroContextMenu}
      onTransitionEnd={(e) => {
        // Only the transform settle matters for badge anchoring (the
        // opacity transition finishes earlier, at a different time).
        // `e.target === e.currentTarget` rejects bubbled transitionend
        // events from descendants (e.g. a badge's hover-scale, which
        // also has propertyName "transform").
        if (e.propertyName === "transform" && e.target === e.currentTarget) {
          setEntered(true);
        }
      }}
      style={{
        // top: 36 px — leave the custom Tauri title bar uncovered so the user
        // can still drag / minimise / close the window while a detail page
        // is open. The title bar is `h-9` (36 px).
        top: 36,
        opacity:        opening || closing ? 0 : 1,
        // The exit never zooms back into the card rect: that card may have
        // been scrolled away or windowed out by useRowWindow by now.
        transform:      opening
                          ? (reduceMotion ? restTransform : openTransform)
                          : closing && !reduceMotion
                            ? "translate3d(0,0,0) scale(0.985)"
                            : restTransform,
        pointerEvents:  closing ? "none" : undefined,
        transition:     closing
                          ? `opacity ${DETAIL_EXIT_MS}ms cubic-bezier(0.4, 0, 1, 1), transform ${DETAIL_EXIT_MS}ms cubic-bezier(0.4, 0, 1, 1)`
                          : "opacity 320ms ease-out, transform 380ms cubic-bezier(0.2, 0.8, 0.2, 1)",
        transformOrigin: "center center",
      }}
    >
      {/* Ambient base — ALWAYS mounted and fully opaque. Three jobs:
            1. it's what the user looks at while the art resolves,
            2. it stops the page underneath (Home) bleeding through the
               semi-transparent overlay gradients below during the open
               animation — the overlays never had an opaque layer beneath
               them, which is why Aura flashed into view on a cold open,
            3. it's the resting state when an item has no art, or when the
               backdrop 404s after exhausting its retries.
          Two elements, not one: the ambient layer is `filter: blur(28px)`,
          and a blur has nothing beyond the element's own box to sample, so it
          fades its outermost ~28 px toward transparent — on its own it would
          still let a rim of Home through at the frame edge. The flat fill
          underneath makes the base opaque edge to edge. */}
      <div aria-hidden className="absolute inset-0" style={{ background: "rgb(8 10 14)" }} />
      <div aria-hidden className={heroCovered ? "detail-backdrop-skeleton is-covered" : "detail-backdrop-skeleton"} />
      {/* Full-bleed backdrop. Mounted only once the art has latched, and
          KEYED by its URL, so each element's `src` is fixed for its whole
          life. `loading="eager"` skips the IntersectionObserver round-trip:
          this fills the viewport by definition, there is nothing to defer.
          One array, so a picker choice can crossfade: the outgoing image
          (bgUnderlay) keeps its mounted, decoded element under the incoming
          one, and React keeps that element across the swap by key. */}
      {[bgUnderlay, heroArt].map((src, i) => {
        if (!src || (i === 0 && src === heroArt)) return null;
        const top = i === 1;
        return (
          <ImageLoader
            key={src}
            src={shrinkPoster(src, screenWidthHint())}
            alt=""
            loading="eager"
            decoding="async"
            draggable={false}
            className="absolute inset-0 w-full h-full"
            imgClassName="w-full h-full object-cover"
            imgStyle={{
              objectPosition: "center top",
              // Overrides ImageLoader's own 300 ms `loaded` fade (imgStyle
              // spreads last) so the backdrop rides the SHARED reveal beat
              // with the title→logo crossfade instead of running on its own
              // clock. The underlay is already on screen and stays put.
              opacity:    !top || (revealed && bgReady) ? 1 : 0,
              transition: `opacity ${HERO_REVEAL_MS}ms ease-out`,
            }}
            // The ambient base above already covers the box; a second opaque
            // skeleton stacked on top of it was the "blank screen" flash.
            skeletonClassName="detail-backdrop-idle"
            onLoad={top ? onHeroBackdropLoad : undefined}
            onError={top ? onHeroBackdropError : undefined}
          />
        );
      })}
      {/* Layered overlays — heaviest on the right where the panel sits */}
      <div aria-hidden className="absolute inset-0 pointer-events-none"
           style={{ background: "radial-gradient(ellipse at 25% 50%, rgba(0,0,0,0.20) 0%, rgba(0,0,0,0.55) 70%, rgba(0,0,0,0.92) 100%)" }} />
      <div aria-hidden className="absolute inset-y-0 right-0 w-3/5 pointer-events-none"
           style={{ background: "linear-gradient(to right, rgba(0,0,0,0) 0%, rgba(0,0,0,0.55) 45%, rgba(0,0,0,0.85) 100%)" }} />
      <div aria-hidden className="absolute inset-x-0 bottom-0 h-2/3 pointer-events-none"
           style={{ background: "linear-gradient(to top, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0.5) 50%, rgba(0,0,0,0) 100%)" }} />

      {/* Backdrop picker, raised from the hero's right-click menu. Portalled
          to document.body by the component itself. */}
      {backdropPicker && (
        <HeroBackdropPicker
          x={backdropPicker.x}
          y={backdropPicker.y}
          automatic={backdropPicker.automatic}
          automaticSource={backdropPicker.automaticSource}
          candidates={backdropPicker.candidates}
          current={backdropPicker.current}
          returnFocus={backdropPicker.returnFocus}
          onPick={applyBackdropChoice}
          onClose={closeBackdropPicker}
        />
      )}

      {/* Top action bar — sits inside the detail-view zone, below the
          window title bar. */}
      <div className="absolute top-4 left-4 right-4 z-30 flex items-center justify-between pointer-events-none">
        <button
          onClick={onClose}
          aria-label="Back"
          // The page scrolls under Back / Close: Liquid's solid base (App.css).
          data-glass-base=""
          className="aura-float-glass aura-glass-control aura-nav-back pointer-events-auto flex items-center
                     gap-2 px-3 h-9 rounded-full
                     text-white/85 hover:text-white text-xs font-medium tracking-wide"
        >
          <span className="aura-nav-back-glyph flex"><ArrowBackIcon /></span> Back
        </button>
        <button
          onClick={onClose}
          aria-label="Close"
          data-glass-base=""
          className="aura-float-glass aura-glass-control aura-nav-close pointer-events-auto w-9 h-9 rounded-full
                     flex items-center justify-center text-white/85 hover:text-white"
        >
          <span className="aura-nav-close-glyph flex"><CloseIcon /></span>
        </button>
      </div>



      {/* ── Layout: LEFT (all metadata) + RIGHT (compact unified panel) ──
          Using CSS Grid with explicit columns: a flexible left column plus a
          fixed 28-rem right column. Grid sidesteps the flex-shrink-0 +
          w-full + max-w-md interaction that previously made the right panel
          stretch to the full viewport width. */}
      <div
        className="absolute inset-0 grid"
        style={{ gridTemplateColumns: "minmax(0, 1fr) min(32rem, 42%)" }}
      >
        {/* LEFT — scrollable inner if it overflows */}
        {/* `overflow-hidden`, NOT `overflow-y-auto`. The column used to scroll,
            which meant reaching the cast list scrolled the artwork off screen
            too. The HUD below owns its own overflow now, so nothing here needs
            to move and the hero is always on screen. `min-h-0` lets the HUD
            actually honour its height cap: a flex child refuses to shrink below
            its content without it, and the cap would silently do nothing. */}
        <section className="min-w-0 h-full px-12 pt-24 pb-10 flex flex-col justify-end
                            overflow-hidden gap-7 min-h-0">
          {/* Identity is CENTRED OVER THE INFO BOX, which is why its width is
              the HUD's `min(100%, 74rem)` and not a reading-width cap of its
              own. It used to be capped at 720px and left-aligned; centring
              inside that cap would have centred the stack over an invisible box
              rather than over the panel it belongs to, and the two would only
              have agreed at one window width.
              The tab row inside the HUD deliberately stays LEFT: it is the one
              thing here that controls the panel below it, so it anchors to that
              panel's edge. On a live-action title with only two tabs, centring
              them stranded a pair of pills in the middle of a wide column. */}
          <div
            className="flex flex-col items-center text-center space-y-7 shrink-0"
            style={{ width: "min(100%, 74rem)" }}
          >
            {/* Logo or title — bumped ~30% bigger. Crossfades on the shared
                hero reveal beat; see HeroTitle. */}
            <HeroTitle
              name={detail?.name ?? meta.name}
              logo={logoArt}
              revealed={revealed}
              onLogoSettled={() => setLogoReady(true)}
            />

            {/* Meta plate: one row of title facts on ONE real-frost plate
                (glass-detail.css `.aura-hero-head`, built on `.aura-frost`, so
                it draws the same in Matte and Clear and takes the rim-only
                cursor light). Kind tags (Anime, type, In Theaters) lead, then
                the facts, each a small mono caps KEY beside a larger sans VALUE so the
                two read apart by face, case, size and brightness. Hairlines sit
                only BETWEEN facts that exist, and never at the start of a
                wrapped line (HeroMetaPlate). A film's countdowns share one
                sub plate under it (one backdrop pass, not one per countdown).
                The plate's own dark tint carries legibility over bright art;
                nothing inside it takes a backdrop pass of its own (the AniList
                tier included). */}
            {(() => {
              const mediaTypeNow = detail?.media_type ?? meta.media_type;
              const facts: ReactElement[] = [];
              const year = detail?.release_info ?? meta.release_info;
              if (year) facts.push(<HeroFact key="year" k="Year" v={dashSafe(year)} />);
              // Release date display:
              //   - Movies / non-episodic: detail.released (full date),
              //     formatted as "Mar 12, 2024".
              //   - Series / anime: a range over the SELECTED season's
              //     episodes (min and max `released`), following
              //     selectedSeason. Hidden when no dates parse.
              const isEpisodicNow = ["series", "anime"].includes((mediaTypeNow ?? "").toLowerCase());
              if (!isEpisodicNow) {
                // A movie date is a day (calendarDay.ts): as an instant, a
                // UTC-midnight date read one day early west of UTC.
                const ts = titleDayMs(detail?.released) ?? NaN;
                if (Number.isFinite(ts)) {
                  const formatted = new Date(ts).toLocaleDateString(undefined, {
                    month: "short", day: "numeric", year: "numeric",
                  });
                  facts.push(<HeroFact key="released" k="Released" v={formatted} />);
                }
              } else if (selectedSeason != null && detail?.videos) {
                const ts: number[] = [];
                for (const v of detail.videos) {
                  if ((v.season ?? 0) !== selectedSeason || !v.released) continue;
                  const t = episodeDayMs(v.released);
                  if (t != null) ts.push(t);
                }
                if (ts.length > 0) {
                  ts.sort((a, b) => a - b);
                  const fmt = (t: number) =>
                    new Date(t).toLocaleDateString(undefined, { month: "short", year: "numeric" });
                  const fmtFull = (t: number) =>
                    new Date(t).toLocaleDateString(undefined, {
                      month: "short", day: "numeric", year: "numeric",
                    });
                  const first = ts[0];
                  const last = ts[ts.length - 1];
                  const key = `S${String(selectedSeason).padStart(2, "0")}`;
                  // Single-date season (one episode aired so far, or all
                  // dated identically): the full date.
                  facts.push(first === last ? (
                    <HeroFact key="season" k={key} v={fmtFull(first)}
                              title={`Season ${selectedSeason} aired ${fmtFull(first)}`} />
                  ) : (
                    <HeroFact
                      key="season"
                      k={key}
                      v={<>{fmt(first)} <span className="aura-hero-fact-to">to</span> {fmt(last)}</>}
                      title={`Season ${selectedSeason} aired ${fmtFull(first)} to ${fmtFull(last)}`}
                    />
                  ));
                }
              }
              if (detail?.runtime) {
                facts.push(<HeroFact key="runtime" k="Runtime" v={fmtRuntime(detail.runtime)} />);
              }
              if (episodesBehind != null) {
                facts.push(
                  <span key="behind" role="listitem" className="aura-hero-fact is-alert">
                    <span className="aura-hero-dot" aria-hidden />
                    {episodesBehind} episode{episodesBehind === 1 ? "" : "s"} behind
                  </span>,
                );
              }
              // Persistent "In Theaters" tag: shown while a film's theatrical
              // run is active per the regional dates (theatrical date passed,
              // not yet digital, within the freshness window). A static badge,
              // not a ticking value; its hover says no run has a published end
              // date. Movies only; hidden until the dates resolve.
              const inTheaters = !!detail && isInTheaters(mediaTypeNow, releaseDates);
              // Live release countdown(s): MOVIES ONLY here. Series / anime
              // next-episode countdowns live on the episode list. Each is
              // tagged Confirmed / Reported / Estimate with a hover naming the
              // country and source. Only upcoming dates come back, so nothing
              // renders for released content.
              const countdowns = detail
                ? computeReleaseCountdowns(detail, Date.now(), releaseDates)
                  .filter((c) => c.kind === "cinematic" || c.kind === "digital")
                : [];
              return (
                <div className="flex flex-col items-center gap-2 max-w-full">
                  <HeroMetaPlate
                    label="Title facts"
                    // The user's AniList entry for the selected season (status,
                    // EP, score, favourite) as the plate's second TIER: same
                    // plate, same backdrop pass, a hairline between, so the two
                    // read as one header unit whatever their widths. Anime
                    // only; the dock renders nothing while AniList is not
                    // connected (no tier, no hairline: the hairline is the
                    // dock's own top border), nor once the meta probe gave up
                    // with no detail (its skeleton would never resolve).
                    // Under it, the user's Simkl row for ANY title (third
                    // tier, same rules: nothing at all while Simkl is not
                    // connected). With neither service connected the plate
                    // is the facts row alone. Both rows sit in ONE grid
                    // (`.aura-al-tier`, glass-anilist.css): logo, status, EP,
                    // tag and SCORE are shared columns, so the two rows line
                    // up; an empty tier draws nothing (`:empty`).
                    tier={detail != null || !metaProbeGaveUp ? (
                      <div className="aura-al-tier">
                        {isAnimeDetail && (
                          <AnilistHeroDock
                            metaId={meta.id}
                            mediaType={detail?.media_type ?? meta.media_type}
                            season={selectedSeason}
                            videos={detail?.videos ?? NO_VIDEOS}
                            detailReady={detail != null}
                            detail={detail ?? null}
                            titleName={detail?.name ?? meta.name}
                            closing={closing}
                          />
                        )}
                        <SimklHeroRow
                          metaId={meta.id}
                          mediaType={detail?.media_type ?? meta.media_type}
                          detail={detail ?? null}
                          season={selectedSeason}
                          videos={detail?.videos ?? NO_VIDEOS}
                          titleName={detail?.name ?? meta.name}
                          closing={closing}
                        />
                      </div>
                    ) : null}
                  >
                    {isAnimeDetail && <span role="listitem" className="aura-hero-tag is-anime">Anime</span>}
                    <span role="listitem" className="aura-hero-tag">{typeLabel(mediaTypeNow)}</span>
                    {inTheaters && (
                      <span role="listitem" className="aura-hero-tag is-theaters"
                            title={inTheatersHover(releaseDates)}>
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                          <path d="M22 10V6c0-1.1-.9-2-2-2H4c-1.1 0-1.99.9-1.99 2v4c1.1 0 1.99.9 1.99 2s-.89 2-2 2v4c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2v-4c-1.1 0-2-.9-2-2s.9-2 2-2z" />
                        </svg>
                        In Theaters
                      </span>
                    )}
                    {facts}
                  </HeroMetaPlate>
                  {countdowns.length > 0 && (
                    <HeroMetaPlate label="Release dates" sub>
                      {countdowns.map((c) => (
                        <span key={c.kind} role="listitem" className="aura-hero-meta-item">
                          <CountdownStat
                            label={c.label}
                            targetMs={c.targetMs}
                            basis={c.basis}
                            title={describeReleaseBasis(c, releaseDates?.region)?.hover}
                            // The Digital date carries the early-release check:
                            // "Checking" while this page's stream fetch is out,
                            // then its answer. On the +45-day Estimate it reads
                            // as "Streams available".
                            early={c.kind === "digital" && !isEpisodic && releaseDates
                              ? {
                                  record: earlyRecordFor(movieEarly, c.targetMs, c.basis === "estimated"),
                                  checking: streamsLoading,
                                  official: releaseDayWhere(c),
                                  estimate: c.basis === "estimated",
                                }
                              : undefined}
                          />
                        </span>
                      ))}
                    </HeroMetaPlate>
                  )}
                </div>
              );
            })()}

            {/* Ratings row — surfaced as its own tile band below the
                metadata strip so source + value have room to read at
                a glance instead of being squeezed inline next to year
                / runtime. Each tile is brand-coloured (IMDb yellow,
                Rotten Tomatoes red, Metacritic teal, MyAnimeList
                indigo, etc.); see ratingPalette below. The Rust
                aggregator (`fetch_aggregate_ratings`) returns the
                MDBList-sourced rows plus MAL/AniList rows for anime,
                merged with whatever the addon shipped. We render at
                most six. */}
            {mergedRatings.length > 0 && (
              <div
                className="flex items-center justify-center gap-2.5 flex-wrap -mt-1"
                style={{ textShadow: "0 1px 3px rgba(0,0,0,0.85)" }}
              >
                {mergedRatings.slice(0, 6).map((r) => (
                  <RatingTile
                    key={r.source}
                    source={r.source}
                    value={r.value}
                    kind={r.kind}
                  />
                ))}
              </div>
            )}

            {/* Action row — Library add/remove + Watch Trailer (when the addon
                emits one). Sits below the meta strip so it never moves around
                when ratings or runtime fields appear/disappear. */}
            {(onLibraryToggle || onQueueToggle || (detail?.trailer_yt_id && onPlayTrailer)) && (
              // ONE centred line that never wraps (no flex-wrap): a hover grow
              // ("In Library" into "Remove from Library") then moves the
              // hovered button's two edges OUTWARD and slides its neighbours
              // aside, so it stays under the pointer. A wrapping row re-centred
              // on the grow and looped hover on / off (styles/swap-label.css).
              // Every button is `shrink-0 whitespace-nowrap`, so an over-full
              // line spills evenly into the section's side padding instead of
              // shrinking a neighbour until its label wraps (a taller row
              // mid-grow, which lifted the hovered button and looped too).
              // Its ref holds the toggles when it re-centres with no press
              // (useActionRowHold).
              <div ref={actionRowRef} className="flex items-center justify-center gap-3 -mt-2">
                {onLibraryToggle && (
                <button
                  type="button"
                  onClick={(e) => {
                    if (isMultiClick(e)) return;
                    holdSwapLabel(e);
                    onLibraryToggle(toggleOrigin(e));
                  }}
                  // Holding Enter must not toggle on every key repeat.
                  onKeyDown={blockKeyRepeatClick}
                  // A press holds the remove swap off until a fresh hover or
                  // focus, here and on the row's other toggles (holdSwapLabel,
                  // top of file).
                  onPointerEnter={noteSwapPointer}
                  onPointerDown={noteSwapPointer}
                  onPointerMove={releaseSwapRowHold}
                  onPointerLeave={releaseSwapHover}
                  onFocus={releaseSwapFocus}
                  onBlur={releaseSwapHolds}
                  // Selected, the visible label swaps to "Remove from Library"
                  // on hover / focus (the B label is aria-hidden), so the name
                  // carries both and matches what pressing it does.
                  aria-label={inLibrary ? "In Library, remove from Library" : undefined}
                  // Floating glass controls (App.css GLASS SYSTEM). In the
                  // library = SELECTED (is-selected); the hover-to-remove rose
                  // wash and the hover states are .aura-detail-toggle in
                  // glass-misc.css, through the glass hooks, and so is the
                  // selected label's colour: no accent utility here.
                  // data-liquid="off" on every button of this row: over the
                  // art they take a denser per-element tint in Clear, which
                  // the shared lens cannot carry. No lens, so no
                  // .aura-glass-morph-w either (it only keeps one bound
                  // through the hover grow; the grow itself is
                  // swap-label.css).
                  data-liquid="off"
                  className={`group/lib aura-float-glass aura-glass-control aura-detail-toggle
                              ${inLibrary ? "aura-swap-host" : ""}
                              flex shrink-0 whitespace-nowrap items-center gap-2 px-4 py-2 rounded-full text-[13px] font-medium
                              ${inLibrary ? "is-selected" : "text-white/85 hover:text-ln-accent"}`}
                >
                  {inLibrary ? (
                    <>
                      {/* Hover / focus grows the button into the remove
                          action (styles/swap-label.css): compact at rest, the
                          width animated, the label and icon cross-faded. */}
                      <span className="aura-swap-icon" aria-hidden>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                          <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
                        </svg>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                          <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
                        </svg>
                      </span>
                      {/* ONE flex item for both labels: the collapsed one is
                          still in flow (width 0), so as two items the
                          button's gap-2 would apply twice. */}
                      <span className="aura-swap-labels">
                        <span className="aura-swap-a">In Library</span>
                        <span className="aura-swap-b" aria-hidden>Remove from Library</span>
                      </span>
                    </>
                  ) : (
                    <>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                        <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6z" />
                      </svg>
                      <span>Add to Library</span>
                    </>
                  )}
                </button>
                )}
                {/* Queue — the same "planned" state the catalog context menu
                    sets, so both routes obey one rule set: marking planned
                    auto-adds to the library, and removing from the library
                    clears the planned mark. Reads through
                    getManualWatchedState rather than holding its own copy, and
                    re-renders on the manual-watched version so the two stay in
                    step when the other route is used. */}
                {onQueueToggle && (
                  <button
                    type="button"
                    onClick={(e) => {
                      if (isMultiClick(e)) return;
                      holdSwapLabel(e);
                      onQueueToggle(toggleOrigin(e));
                    }}
                    onKeyDown={blockKeyRepeatClick}
                    onPointerEnter={noteSwapPointer}
                    onPointerDown={noteSwapPointer}
                    onPointerMove={releaseSwapRowHold}
                    onPointerLeave={releaseSwapHover}
                    onFocus={releaseSwapFocus}
                    onBlur={releaseSwapHolds}
                    aria-label={inQueue ? "In Queue, remove from Queue" : undefined}
                    data-liquid="off"
                    className={`group/queue aura-float-glass aura-glass-control aura-detail-toggle
                                ${inQueue ? "aura-swap-host" : ""}
                                flex shrink-0 whitespace-nowrap items-center gap-2 px-4 py-2 rounded-full text-[13px] font-medium
                                ${inQueue ? "is-selected" : "text-white/85 hover:text-ln-accent"}`}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                      <path d="M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z" />
                    </svg>
                    {inQueue ? (
                      // One flex item for both labels (see the Library button).
                      <span className="aura-swap-labels">
                        <span className="aura-swap-a">In Queue</span>
                        <span className="aura-swap-b" aria-hidden>Remove from Queue</span>
                      </span>
                    ) : (
                      <span>Add to Queue</span>
                    )}
                  </button>
                )}
                {/* Watch Trailer — plays the title's YouTube trailer in Aura's
                    own MPV player (yt-dlp resolves a direct CDN URL). Sits to
                    the RIGHT of the library button; only shown when the addon
                    meta carried a trailer id. */}
                {trailerYtId != null && onPlayTrailer && (() => {
                  // The resolve is 2-3 s and the player does not mount until it
                  // lands, so without a pending state the click looks ignored.
                  // Matches NextUpCta's "clicked a play button, resolving" shape
                  // (same spinner geometry as SourceSwitcher / CastMenu). The
                  // state and label are worked out above (trailerLabel), where
                  // the row hold keys on them.
                  const launching = trailerLaunching;
                  return (
                  <button
                    type="button"
                    disabled={launching}
                    // A double-click's second click (one shifted onto it by a
                    // Library / Queue press included) is dropped (isMultiClick).
                    onClick={(e) => {
                      if (isMultiClick(e)) return;
                      onPlayTrailer(trailerYtId, detail?.name ?? meta.name);
                    }}
                    onPointerMove={releaseSwapRowHold}
                    onPointerLeave={releaseSwapHover}
                    data-liquid="off"
                    className={`aura-float-glass aura-glass-control aura-detail-toggle
                               flex shrink-0 whitespace-nowrap items-center gap-2 px-4 py-2 rounded-full text-[13px] font-medium text-white/85
                               ${launching ? "cursor-progress" : "hover:text-ln-accent"}`}
                  >
                    {launching ? (
                      <svg className="animate-spin" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
                        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5"
                                strokeLinecap="round" strokeDasharray="32 16" />
                      </svg>
                    ) : (
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                        <path d="M8 5v14l11-7z" />
                      </svg>
                    )}
                    <span>{trailerLabel}</span>
                  </button>
                  );
                })()}
              </div>
            )}


          </div>

          {/* ── Metadata HUD ──
                Everything that used to stack below the actions now lives in one
                height-capped panel behind a tab bar. That is what keeps the PAGE
                unscrollable: the panel scrolls its own content instead, so the
                artwork and the resume action never leave the screen, and a new
                field costs a tab rather than another 80px of column. */}
          <DetailHud
            resetKey={meta.id}
              cours={extrasCours}
              onPlayTrailer={onPlayTrailer}
              onSearchTitle={onSearchByName ? (n) => { onSearchByName(n); onClose(); } : undefined}
              overview={(
                // Two EXPLICIT columns rather than a flat grid of sections.
                // Auto-flow put one section per cell in source order, which
                // left the short blocks stranded beside the very tall Details
                // list. Assigning them by hand keeps the prose on the left and
                // stacks the fact-shaped blocks on the right, so the tall one
                // is balanced by two rather than by whitespace. Collapses to a
                // single flow below the breakpoint, where the source order is
                // the reading order.
                <div className="grid gap-x-8 gap-y-5 items-start
                                grid-cols-1 min-[1500px]:grid-cols-2
                                [&>*]:min-w-0">

                  {/* Synopsis — larger size + weight for "Command Center" presence.
                      Season-aware: when a season is selected and that season has
                      its own overview (season_credits[s].overview), show it
                      instead of the show-level description, falling back to the
                      show description when absent. Populated for TMDB/TVDB
                      live-action seasons; empty for MAL/Kitsu anime (it then
                      falls through to the show description until AIOMetadata
                      surfaces per-season overviews). */}
            {/* ── Synopsis ──
                ONE slot, not two. The show synopsis and the selected episode's
                synopsis were stacked, so picking an episode grew the column and
                left two blocks of prose competing. They now REPLACE each other:
                selecting an episode swaps this section to that episode, and
                deselecting swaps it back.

                The swap is animated because of where it happens. Episodes are
                picked at the far RIGHT of the page and this sits at the far
                LEFT, so a silent substitution is easy to miss entirely; the
                slide makes the cause and effect legible across that distance.
                Keyed on the source id so React remounts and replays it. */}
            <SynopsisSection
              showText={(() => {
                const seasonOverview =
                  selectedSeason != null && detail?.season_credits
                    ? detail.season_credits[String(selectedSeason)]?.overview
                    : null;
                return typeof seasonOverview === "string" && seasonOverview.trim()
                  ? seasonOverview
                  : (detail?.description ?? meta.description) ?? null;
              })()}
              activeVideo={activeVideo}
              isWatched={
                activeVideo ? getManualWatchedState(activeVideo.id) === "watched" : false
              }
              revealed={activeVideo ? revealedSynopses.has(activeVideo.id) : false}
              onReveal={(id) => {
                setRevealedSynopses((prev) => {
                  const next = new Set(prev);
                  next.add(id);
                  return next;
                });
              }}
            />

            {/* Details: see DetailFacts.tsx. Genres come from the addon and the
                rest from MAL's cached /full payload, rendered as up to four
                headed groups (About, Airing, Production, Source material) in
                fixed slots of a two-by-two grid; a missing group leaves its
                slot empty. */}
            {/* RIGHT column: the fact-shaped blocks, stacked. Progress sits
                UNDER Details rather than beside the synopsis, which is what
                fills the space the tall fact list leaves below itself. */}
            <div className="flex flex-col gap-5 min-w-0">
            {/* Grouped since 2026-12-06 (DetailFacts.tsx): About, Airing,
                Production and Source material, each in its own fixed grid
                slot once the section is wide enough. */}
            {(detail?.genres?.length || detail?.country || detail?.studios?.length
              || extrasCours.length > 0) ? (
              <section>
                <HudSectionLabel>Details</HudSectionLabel>
                <DetailFacts
                  cours={extrasCours}
                  season={sourceSeason}
                  genres={detail?.genres}
                  country={detail?.country}
                  studios={detail?.studios}
                  sources={sourceRows}
                />
              </section>
            ) : null}
            {/* SORTED, not the addon's raw array. The bar is drawn left to
                right in whatever order it is handed, and the episode list on
                this same page sorts before rendering, so an addon that returns
                videos out of order drew a bar whose bands did not correspond to
                the show's own order. That was tolerable while the hover text
                was a bare ordinal; now that it names an episode, the bar reads
                as a timeline and has to be one. getSortedEpisodes is
                WeakMap-memoized, so this costs nothing. */}
            <ProgressBlock
              videos={detail ? getSortedEpisodes(detail) : []}
              seriesId={meta.id}
            />
            </div>


                </div>
              )}
              cast={hasAnyCredits(detail) ? (
                <div className="space-y-3 pt-1">
                  <SeasonAwareCastBlock
                    detail={detail}
                    meta={meta}
                    selectedSeason={selectedSeason}
                    onClickName={onSearchByName ? (n) => { onSearchByName(n); onClose(); } : undefined}
                  />
                </div>
              ) : detail === null ? (
                // STILL LOADING is not the same as EMPTY. The HUD mounts
                // immediately while the meta probe runs (10-30 s on a cold
                // anime), so a bare empty state here flashed "No cast listed"
                // on every single open before the credits arrived. The anime
                // tabs avoid this the same way, via their own Loading state.
                <p className="text-white/35 text-[12.5px] py-6 text-center">
                  Loading credits...
                </p>
              ) : (
                // Never a blank panel. A tab that opens on nothing at all reads
                // as broken rather than as "this addon shipped no credits",
                // which is the common case for a Cinemeta-only movie. Wording
                // matches the anime tabs' own empty state.
                <p className="text-white/35 text-[12.5px] py-6 text-center">
                  No cast listed for this title.
                </p>
              )}
              // CREW IS SEPARATE FROM CAST, and that split is the fix for a
              // parity gap running the other way: the HUD swaps the whole
              // `cast` node out for the MAL character grid on anime, so an
              // anime lost its Voice Actors, Directors, Writers, Producers,
              // Composers and Creators rows entirely. The Staff tab does not
              // cover them (it carries MAL staff, not the addon's crew). Passed
              // apart, the grid replaces only the cast and the crew survives on
              // both kinds of title.
              crew={(
                // No `pt-1` here: the HUD's own `space-y-5` already separates
                // this from the cast block above it.
                <div className="space-y-3">
                  {/* Names are clickable: they fire onSearchByName to flip to
                      Home and queue the name as the deep-link query. Order:
                      Voice Actors, Directors, Writers, Producers, Composers,
                      Creators. */}
                    {detail?.voice_actors && detail.voice_actors.length > 0 && !voiceActorsDuplicateCast(detail) &&
                      <CreditRow label={detail.voice_actors.length > 1 ? "Voice Actors" : "Voice Actor"}
                        values={plainCredits(detail.voice_actors)}
                        onClickName={onSearchByName ? (n) => { onSearchByName(n); onClose(); } : undefined} />}
                    {detail?.director && detail.director.length > 0 &&
                      <CreditRow label={detail.director.length > 1 ? "Directors" : "Director"}
                        values={plainCredits(detail.director)}
                        onClickName={onSearchByName ? (n) => { onSearchByName(n); onClose(); } : undefined} />}
                    {detail?.writer && detail.writer.length > 0 &&
                      <CreditRow label={detail.writer.length > 1 ? "Writers" : "Writer"}
                        values={plainCredits(detail.writer)}
                        onClickName={onSearchByName ? (n) => { onSearchByName(n); onClose(); } : undefined} />}
                    {(() => {
                      const click = onSearchByName
                        ? (n: string) => { onSearchByName(n); onClose(); }
                        : undefined;
                      // Detailed producers carry photos and roles, so they get
                      // the same grid the cast does. This was the only OTHER
                      // route to the deleted hover card, and therefore the only
                      // other place a photo could go missing with it.
                      const detailed = detail?.producer_detailed ?? [];
                      if (detailed.length > 0) {
                        return (
                          <section>
                            <HudSectionLabel>
                              {detailed.length > 1 ? "Producers" : "Producer"}
                            </HudSectionLabel>
                            <PersonGrid entries={detailed} onClickName={click} />
                          </section>
                        );
                      }
                      const plain = plainCredits(detail?.producer ?? []);
                      return plain.length > 0
                        ? (
                          <CreditRow label={plain.length > 1 ? "Producers" : "Producer"}
                            values={plain} onClickName={click} />
                        )
                        : null;
                    })()}
                    {detail?.composer && detail.composer.length > 0 &&
                      <CreditRow label={detail.composer.length > 1 ? "Composers" : "Composer"}
                        values={plainCredits(detail.composer)}
                        onClickName={onSearchByName ? (n) => { onSearchByName(n); onClose(); } : undefined} />}
                    {detail?.creator && detail.creator.length > 0 &&
                      <CreditRow label={detail.creator.length > 1 ? "Creators" : "Creator"}
                        values={plainCredits(detail.creator)}
                        onClickName={onSearchByName ? (n) => { onSearchByName(n); onClose(); } : undefined} />}
                </div>
              )}
            />
          </section>

        {/* RIGHT — fixed grid column. Width is controlled entirely by the
            grid template above; the aside just fills its assigned cell.
            X-overflow is `visible` (instead of `hidden`) so the
            StreamMetaBadges cluster — anchored at -left-12 to sit in
            the gutter between the left column and the streams panel —
            isn't clipped at the aside's edge. Y-stays-hidden so vertical
            scroll containment still works the same as before. */}
        <aside
          ref={asideRef}
          className="h-full flex flex-col pt-20 pb-6 pr-5 pl-3 min-w-0 relative"
          style={{ overflowY: "hidden", overflowX: "visible" }}
        >
          <UnifiedPanel
            mode={panelMode}
            partyStreamKey={partyStreamKey}
            isEpisodic={isEpisodic}
            seriesId={meta.id}
            seriesMediaType={meta.media_type}
            detail={detail}
            videos={detail?.videos ?? []}
            activeVideo={activeVideo}
            streams={streams}
            streamMeta={streamMeta}
            streamsLoading={streamsLoading}
            earlyNote={earlyNote}
            groupedStreams={groupedStreams}
            // Cour-specific catalog entries carry the season in their
            // title ("Dorohedoro Season 2", "… 2nd Season", "… Part 2",
            // "… Cour 2", "… Season II"). Parse an EXPLICIT ordinal only
            // — bare trailing numbers are skipped so "Mob Psycho 100" /
            // "86" / "Steins;Gate 0" never misfire. EpisodesPanel
            // ignores this unless that season exists in the aggregated
            // videos, and a resume / just-played target still wins.
            seasonHint={isEpisodic
              ? (() => {
                  const t = (meta.name ?? "").trim();
                  if (!t) return null;
                  const ROMAN: Record<string, number> = {
                    i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8,
                  };
                  let m =
                    t.match(/\b(?:season|cour|part)\s+(\d{1,2})\b/i) ??
                    t.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+(?:season|cour)\b/i);
                  if (m) {
                    const s = parseInt(m[1], 10);
                    return s >= 1 && s <= 50 ? s : null;
                  }
                  m = t.match(/\b(?:season|cour|part)\s+([ivx]{1,5})\b/i);
                  if (m) return ROMAN[m[1].toLowerCase()] ?? null;
                  return null;
                })()
              : null}
            // detail===null is the only signal Aura has for "meta
            // fetch still in flight". As soon as ANY addon returns,
            // detail flips to a value and the shimmer collapses;
            // even an empty videos[] then reads as "addon genuinely
            // returned no episodes" (the existing message) rather
            // than "still loading".
            metaLoading={detail === null}
            onPickEpisode={handlePickEpisode}
            onBackToEpisodes={() => {
              // Re-arm the same scroll target the EpisodesPanel uses when
              // the user is returning from playback — going back from
              // streams via the back arrow should also anchor the list
              // on whichever episode they had selected. activeVideo is
              // the row that drove the streams view; falling back to
              // the prop hint covers the rare case where streams was
              // entered via a CW resume rather than an episode pick.
              const target = activeVideo?.id ?? openOnEpisodeId ?? null;
              if (target) setScrollOnceTo(target);
              setPanelMode("episodes");
            }}
            onPlay={(s) => onPlayStream(s, targetForPlay(activeVideo))}
            // The source key of the row whose old link App is re-reading, when
            // that re-read is for the episode (or film) these streams are for.
            refreshingKey={linkRefresh && linkRefresh.targetId === targetForPlay(activeVideo).id
              ? linkRefresh.key
              : null}
            addons={addons}
            addonsPending={addonsPending}
            onLeave={onClose}
            menuCtx={{
              // The id the streams were actually fetched for, so a relink
              // re-queries the same episode rather than the series root.
              streamId: (isEpisodic
                ? (activeVideo?.id ?? resumeVideoId ?? openEpisodeSnapshot ?? meta.id)
                : (activeVideo?.id ?? meta.id)),
              naming: {
                media_type: meta.media_type,
                title: detail?.name ?? meta.name,
                // Same derivation the HUD uses, so the folder name and the
                // page agree about which year this is.
                year: meta.release_info
                  ? Number(meta.release_info.slice(0, 4)) || null
                  : null,
                season: activeVideo?.season ?? null,
                episode: activeVideo?.episode ?? null,
                episode_title: activeVideo?.title ?? null,
              },
              onCopy: (text: string) => navigator.clipboard.writeText(text).catch(() => {}),
            }}
            scrollToVideoId={scrollOnceTo}
            highlightVideoId={ringEpisodeId}
            seriesArt={episodeFallbackArt}
            onScrollHandled={handleScrollHandled}
            // Per-season display names (e.g. anime cour titles like "Stone
            // Wars") keyed by season number, for the label under the season
            // dropdown. Populated for TMDB/TVDB live-action seasons; EMPTY
            // for MAL/Kitsu anime today (so nothing renders until
            // AIOMetadata surfaces season_credits[n].name for anime). Only
            // non-empty names are forwarded.
            seasonNames={(() => {
              const sc = detail?.season_credits;
              if (!sc) return undefined;
              const out: Record<string, string> = {};
              for (const [k, v] of Object.entries(sc)) {
                if (typeof v?.name === "string" && v.name.trim()) out[k] = v.name;
              }
              return Object.keys(out).length ? out : undefined;
            })()}
          />
          {/* AIOStreams notice badges — portal-rendered into the document
              body and anchored to the aside's left edge via getBoundingClientRect.
              The aside has `overflowY:hidden`, which (per CSS spec) silently
              forces overflowX to `auto` even when it's set to `visible`,
              clipping badges that sit in the gutter. Portaling sidesteps
              that whole overflow chain — the cluster lives in viewport
              coordinates, immune to any ancestor's overflow rules. */}
          {panelMode === "streams" && streams.length > 0 && (
            <StreamMetaBadges metadata={streamMeta} anchorRef={asideRef} entered={entered} closing={closing} />
          )}
        </aside>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// LEFT-column helpers
// ---------------------------------------------------------------------------

/** One fact on the hero meta plate: a small mono caps KEY and a larger sans
 *  VALUE (glass-detail.css `.aura-hero-fact`). */
/** Marks each child of a wrapping flex row that starts a line: one whose top
 *  is at or below the bottom of every item on the line before it (items on one
 *  line are centred, so their tops differ, but each starts above the line's
 *  bottom). */
function markHeroLineStarts(el: HTMLElement | null): void {
  if (!el) return;
  let lineBottom = -Infinity;
  for (const child of Array.from(el.children) as HTMLElement[]) {
    const top = child.offsetTop;
    const bottom = top + child.offsetHeight;
    const starts = top >= lineBottom;
    if (starts) {
      lineBottom = bottom;
      if (!child.hasAttribute("data-line-start")) child.setAttribute("data-line-start", "");
    } else {
      lineBottom = Math.max(lineBottom, bottom);
      if (child.hasAttribute("data-line-start")) child.removeAttribute("data-line-start");
    }
  }
}

/** One frost plate of hero facts (`.aura-hero-head`, the row inside it
 *  `.aura-hero-meta`). The hairline between items is each fact's own
 *  `::before`, drawn in the gap before it, so it is never a flex item of its
 *  own and can never end a line. When the row wraps, the item that starts a
 *  new line is marked `data-line-start` and drops its hairline
 *  (glass-detail.css). The mark is read back after layout and changes nothing
 *  about the layout itself (the hairline is absolutely positioned), so it
 *  cannot feed back into the wrap. `tier` is a second row on the SAME plate
 *  (the AniList dock): outside the list, under a hairline it draws itself. */
function HeroMetaPlate({ label, sub, tier, children }: {
  label: string;
  sub?: boolean;
  tier?: React.ReactNode;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Every render (the facts can change without a resize; a handful of
  // offset reads), and on every resize of the plate.
  useLayoutEffect(() => { markHeroLineStarts(ref.current); });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => markHeroLineStarts(el));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div className={`aura-frost aura-hero-head${sub ? " is-sub" : ""}`} data-glass-light="rim">
      <div ref={ref} className="aura-hero-meta" role="list" aria-label={label}>
        {children}
      </div>
      {tier}
    </div>
  );
}

function HeroFact({ k, v, title }: { k: string; v: React.ReactNode; title?: string }) {
  return (
    <span role="listitem" className="aura-hero-fact" title={title}>
      <span className="aura-hero-fact-key">{k}</span>
      <span className="aura-hero-fact-val">{v}</span>
    </span>
  );
}

/** Addons often send a year range joined by an en or em dash, which Aura's
 *  copy never shows: a plain hyphen instead ("2018-2026"). */
function dashSafe(s: string): string {
  return s.replace(/\s*[\u2013\u2014]\s*/g, "-");
}

/** "23min" / "23 min" reads as "23 min"; anything else passes through. */
function fmtRuntime(s: string): string {
  const m = /^(\d+)\s*min$/i.exec(s.trim());
  return m ? `${m[1]} min` : s;
}

// Accent-coloured sibling of HeroFact for the live release countdown: one
// segment of the hero's countdown sub plate (`.aura-hero-countdown`), tinted
// with the accent mark + a clock glyph to read as a "time until" element
// rather than a static fact. `basis` adds the Confirmed / Reported / Estimate tag (ReleaseBasisTag, shared with the hover
// panel) and `title` the matching hover text (describeReleaseBasis).
//
// Owns its OWN 1 s tick via useCountdownNow so only this leaf re-renders
// every second: DetailViewBody (cast grid, episode list, ratings) must NOT
// tick. The parent computes the countdown SET once and passes targetMs.
function CountdownStat({ label, targetMs, title, basis, early }: {
  label: string;
  targetMs: number;
  title?: string;
  basis?: ReleaseBasis;
  /** A film's Digital date: its early-release record (movieEarly.ts), whether
   *  the page's stream fetch (the check) is still out, and the official
   *  release named for the hover ("Tue, Nov 17, 2026 in the United States"). */
  early?: { record: MovieEarlyRecord | null; checking: boolean; official: string; estimate?: boolean };
}) {
  const now = useCountdownNow();
  const wording = early?.record ? describeMovieEarly(early.record, early.official) : null;
  const tag = early ? earlyTag(early.record, early.checking, early.estimate) : null;
  const out = isOutEarly(early?.record?.kind);
  // Out early: the value says so and the official date's basis tag steps
  // aside (it describes a date the copies beat); the hover keeps both.
  const checkingHover = early?.estimate ? EARLY_CHECKING_HOVER_ESTIMATE : EARLY_CHECKING_HOVER;
  const hover = [title, wording?.hover ?? (tag?.tone === "checking" ? checkingHover : null)]
    .filter(Boolean).join(" ");
  return (
    <span className="aura-hero-countdown" title={hover || undefined}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
           strokeWidth="2" className="aura-hero-countdown-glyph" aria-hidden>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="aura-hero-fact-key is-accent">{label}</span>
      <span className={`aura-hero-countdown-val ${out ? "is-out" : ""}`}>
        {out && wording?.value ? wording.value : formatCountdown(targetMs, now)}
      </span>
      {basis && !out && <ReleaseBasisTag basis={basis} size="md" />}
      {tag && <EarlyReleaseTag tone={tag.tone} label={tag.label} size="md" />}
    </span>
  );
}

/** The stream list's one-line early-release note. */
interface EarlyNote {
  tone: "verified" | "unverified" | "note";
  text: string;
  /** Checked against the +45-day Estimate: no digital date is announced, so
   *  the rows' own hover must not speak of an official release. */
  estimate?: boolean;
}

function earlyBannerFor(r: MovieEarlyRecord, official: string): EarlyNote | null {
  const text = describeMovieEarly(r, official).banner;
  if (!text) return null;
  return {
    tone: r.kind === "verified" ? "verified" : isOutEarly(r.kind) ? "unverified" : "note",
    text,
    ...(r.estimate ? { estimate: true } : {}),
  };
}

function EarlyReleaseNote({ note }: { note: EarlyNote }) {
  const tone = note.tone === "verified"
    ? "bg-emerald-500/10 border-emerald-400/30 text-emerald-100/90"
    : note.tone === "unverified"
      ? "bg-amber-500/10 border-dashed border-amber-400/40 text-amber-100/90"
      : "bg-white/5 border-white/15 text-white/70";
  return (
    <div role="note" className={`mx-1 px-3 py-2 rounded-lg border text-[12.5px] leading-snug ${tone}`}>
      {note.text}
    </div>
  );
}

/** A film's stream answer as early-release evidence (movieEarly.ts). */
function classifyStreamAnswer(r: StreamFetchResult): MovieEarlyEvidence | null {
  const md = r.metadata ?? { errors: [], warnings: [], info: [], stats: [] };
  const notices = [...md.errors, ...md.warnings, ...md.info, ...md.stats];
  return classifyMovieStreams(r.streams ?? [], notices, {
    hadErrors: md.errors.length > 0,
    failedAddons: md.failed_addons ?? 0,
  });
}

// ---------------------------------------------------------------------------
// RatingTile — brand-coloured pill for one source's rating.
//
// Source label format: "ROTTEN TOMATOES · CRITIC" / "IMDB" / "MYANIMELIST".
// The kind suffix only appears when it adds information (a MAL "aggregate"
// score doesn't need a tag, RT "critic" does because the audience score is
// distinct enough that the user benefits from the disambiguation even when
// audience isn't shown).
//
// Colour palette is loosely brand-faithful but desaturated so a row of
// six tiles doesn't read as a circus — IMDb yellow stays yellow, RT
// stays red, Metacritic shifts to teal so it doesn't clash with the
// anime chip, MAL takes Aura's accent blue / indigo. Anything we don't
// recognise (addon-supplied "TheMovieDB" et al.) gets a neutral white-
// glass tile.
// ---------------------------------------------------------------------------

interface RatingPaletteEntry {
  /** Background tint. Soft enough to layer over the hero blur without
   *  blowing out, strong enough that the brand colour reads. */
  bg: string;
  /** Border / outline. Same hue, slightly stronger. */
  border: string;
  /** Source-label colour. */
  label: string;
  /** Value colour. Slightly brighter than the label so the number
   *  catches the eye first. */
  value: string;
}

const RATING_PALETTE: Record<string, RatingPaletteEntry> = {
  imdb: {
    bg:     "bg-amber-400/15",
    border: "border-amber-300/40",
    label:  "text-amber-200/85",
    value:  "text-amber-100",
  },
  "rotten tomatoes": {
    bg:     "bg-red-500/15",
    border: "border-red-400/40",
    label:  "text-red-200/85",
    value:  "text-red-100",
  },
  metacritic: {
    bg:     "bg-teal-500/15",
    border: "border-teal-300/40",
    label:  "text-teal-200/85",
    value:  "text-teal-100",
  },
  myanimelist: {
    bg:     "bg-indigo-500/18",
    border: "border-indigo-300/40",
    label:  "text-indigo-200/85",
    value:  "text-indigo-50",
  },
  "mal rank": {
    bg:     "bg-indigo-500/10",
    border: "border-indigo-300/25",
    label:  "text-indigo-200/65",
    value:  "text-indigo-100",
  },
  "mal popularity": {
    bg:     "bg-indigo-500/10",
    border: "border-indigo-300/25",
    label:  "text-indigo-200/65",
    value:  "text-indigo-100",
  },
};

const NEUTRAL_RATING_PALETTE: RatingPaletteEntry = {
  bg:     "bg-white/8",
  border: "border-white/15",
  label:  "text-white/55",
  value:  "text-white/95",
};

/** Drop a "Critic" / "Audience" tag onto sources where the
 *  distinction matters. RT is the canonical case — even when only
 *  the critic score is present, the user benefits from knowing
 *  which axis they're reading. MAL / IMDb scores are aggregate by
 *  nature, so the suffix would be noise. */
function ratingLabelFor(source: string, kind?: string): string {
  const upper = source.toUpperCase();
  const suffix =
    kind === "critic"   ? " · CRITIC"
  : kind === "audience" ? " · AUDIENCE"
  : "";
  // Only RT gets the suffix today; expand the allowlist as more
  // sources start surfacing both axes.
  if (suffix && /rotten tomatoes/i.test(source)) return upper + suffix;
  if (suffix && /metacritic/i.test(source))      return upper + suffix;
  return upper;
}

function RatingTile({
  source, value, kind,
}: { source: string; value: string; kind?: string }) {
  const key = source.toLowerCase();
  const palette = RATING_PALETTE[key] ?? NEUTRAL_RATING_PALETTE;
  return (
    <span
      title={ratingLabelFor(source, kind)}
      className={`inline-flex items-center gap-2 px-2.5 py-1.5 rounded-md border
                  ${palette.bg} ${palette.border}`}
    >
      <BrandLogo
        domain={ratingDomain(source)}
        alt={ratingLabelFor(source, kind)}
        size={64}
        className="h-4 w-auto max-w-[72px] object-contain"
        fallback={
          <span className={`text-[10.5px] font-semibold tracking-[0.16em] ${palette.label}`}>
            {ratingLabelFor(source, kind)}
          </span>
        }
      />
      <span className={`text-[13px] font-semibold tabular-nums ${palette.value}`}>
        {value}
      </span>
    </span>
  );
}

/** One enriched credit. `character` and `photo` are populated when the
 *  meta source supplied them (AIOMetadata's `app_extras.cast`/
 *  `app_extras.producers`); otherwise null and we render just the
 *  name. The trailing `episode_count` / `total_show_episodes` /
 *  `tier` fields are TMDB-only. They classify a credit Main / Recurring /
 *  Guest, gated by the `hideCastSpoilers` setting; only "Main" is rendered
 *  (the tile is ~63px wide, so the longer two clipped). The cast HOVER CARD
 *  they used to feed is gone: credits render as PersonGrid tiles now.
 *  Optional everywhere, and the badge is simply absent when unset. */
interface CreditEntry {
  name: string;
  character: string | null;
  photo: string | null;
  episode_count?: number;
  total_show_episodes?: number;
}

type CastTier = "main" | "recurring" | "guest";

/** Tier classifier per the spec. Ratio of an actor's episodes to the
 *  show's total — ≥50 % = main, ≥5 % or 3+ episodes = recurring,
 *  everything else = guest. Edge case for short prestige series
 *  (≤6 episodes): guest tier won't surface, which is fine.  */
function classifyCastTier(episodeCount: number, totalShowEpisodes: number): CastTier {
  if (totalShowEpisodes <= 0) return "guest";
  const ratio = episodeCount / totalShowEpisodes;
  if (ratio >= 0.5) return "main";
  if (ratio >= 0.05 || episodeCount >= 3) return "recurring";
  return "guest";
}

/** Tier as a corner badge, or nothing.
 *
 *  ONLY the main tier gets one, for two reasons. The badge sits on a tile that
 *  is ~63px wide at the app's minimum window size, so "Recurring" clipped
 *  mid-word and "Main cast" wrapped to two lines over the face; and the anime
 *  character grid this matches badges exactly one thing, "Main". Who the leads
 *  are is the signal worth a badge, and a grid where nearly every tile carries
 *  a label is a grid where none of them read. The full tier is still available
 *  from the episode counts if it is ever wanted elsewhere. */
function castTierBadge(tier: CastTier): string | null {
  return tier === "main" ? "Main" : null;
}

/** Does this title have ANY credit worth opening the Cast tab for? Every block
 *  in that tab self-hides when its own source is empty, so without this check a
 *  title with no credits at all rendered an empty panel, which reads as a
 *  failure rather than as an absence. */
function hasAnyCredits(detail: MetaDetail | null): boolean {
  if (!detail) return false;
  const lists: (unknown[] | null | undefined)[] = [
    detail.cast, detail.cast_detailed, detail.voice_actors, detail.director,
    detail.writer, detail.producer, detail.producer_detailed, detail.composer,
    detail.creator,
  ];
  if (lists.some((l) => Array.isArray(l) && l.length > 0)) return true;
  // season_credits is checked LAST but matters MOST: it is the FIRST source
  // SeasonAwareCastBlock reads, so an addon that ships only per-season rosters
  // has a full cast to render while every show-level list above is empty.
  // Omitting it made this gate claim "No cast listed" over a populated roster.
  return Object.values(detail.season_credits ?? {})
    .some((roster) => (roster?.cast?.length ?? 0) > 0);
}

/** Renders the per-episode synopsis section that lives below the show
 *  synopsis on the detail page. Surfaces only when the user has
 *  selected an episode in EpisodePane AND that episode has a non-empty
 *  `overview`. Optionally blurred behind a "Click to reveal" gate
 *  (per `auraSettings.blurEpisodeSynopsis`). Watched episodes bypass
 *  the blur — the content's no longer a spoiler by definition. */
/**
 * The Overview synopsis slot. Shows the series description, or the SELECTED
 * episode's description when one is picked, never both.
 *
 * Stacking them was the previous shape and it had two problems: the column
 * grew whenever an episode was chosen, and two blocks of prose sat competing
 * for the same attention. Replacement solves both, but replacement alone is
 * easy to MISS: episodes are selected at the far right of the page and this
 * lives at the far left, so the eye is nowhere near the thing that changed.
 * Hence the slide, which is loud enough to catch peripherally and short
 * enough not to be a nuisance on every episode click.
 */
function SynopsisSection({
  showText, activeVideo, isWatched, revealed, onReveal, footer,
}: {
  showText: string | null;
  /** Show-level extra under the synopsis (the manga-chapter line). Only in
   *  show mode: a selected episode's synopsis replaces the whole slot. */
  footer?: React.ReactNode;
  activeVideo: VideoEntry | null;
  isWatched: boolean;
  revealed: boolean;
  onReveal: (id: string) => void;
}) {
  const [blurOn, setBlurOn] = useState(() => loadAuraSettings().blurEpisodeSynopsis);
  useEffect(() => {
    const sync = () => setBlurOn(loadAuraSettings().blurEpisodeSynopsis);
    window.addEventListener("aura:settings-changed", sync);
    return () => window.removeEventListener("aura:settings-changed", sync);
  }, []);

  const epText = (activeVideo?.overview ?? "").trim();
  // An episode with no overview of its own falls back to the show, rather than
  // blanking the slot for the sake of consistency.
  const isEpisode = !!activeVideo && !!epText;
  const body = isEpisode ? epText : (showText ?? "");
  if (!body) return null;

  const s = activeVideo?.season;
  const e = activeVideo?.episode;
  const seCode =
    isEpisode && s != null && e != null
      ? `S${String(s).padStart(2, "0")}E${String(e).padStart(2, "0")}`
      : null;
  const title = (activeVideo?.title ?? "").trim();
  const subLine = isEpisode ? (seCode && title ? `${seCode} · ${title}` : seCode ?? title) : null;

  const shouldBlur = isEpisode && blurOn && !isWatched && !revealed;

  return (
    <section aria-label={isEpisode ? "Selected episode synopsis" : "Synopsis"}>
      <HudSectionLabel>{isEpisode ? "Episode Synopsis" : "Synopsis"}</HudSectionLabel>
      {/* `key` is the whole mechanism: changing it remounts the subtree, which
          replays the entrance animation. Without it React would reconcile the
          same node and silently swap the text with no transition at all. */}
      <div key={isEpisode ? activeVideo!.id : "__show__"} className="aura-synopsis-swap">
        {subLine && (
          <p className="text-white/55 text-[11.5px] mb-1.5 font-mono">{subLine}</p>
        )}
        <div className="relative max-w-[68ch]">
          <p
            className={[
              "text-white/90 text-[14px] leading-[1.62] tracking-[0.005em]",
              "transition-[filter] duration-200",
              shouldBlur ? "select-none" : "selectable",
            ].join(" ")}
            style={{
              filter: shouldBlur ? "blur(8px) saturate(120%)" : "none",
              userSelect: shouldBlur ? "none" : "text",
            }}
          >
            {body}
          </p>
          {shouldBlur && activeVideo && (
            <button
              type="button"
              onClick={() => onReveal(activeVideo.id)}
              aria-label="Reveal episode synopsis"
              className="absolute inset-0 cursor-pointer"
            />
          )}
        </div>
        {!isEpisode && footer}
      </div>
    </section>
  );
}

/** Promote a string-only credit list to enriched entries (no character /
 *  photo). Used when the addon doesn't ship the rich shape. */
function plainCredits(values: string[]): CreditEntry[] {
  return values
    .filter((v): v is string => !!v && v.trim().length > 0)
    .map((name) => ({ name, character: null, photo: null }));
}

/** Collapse duplicate credit entries by (name, character). A voice actor
 *  legitimately voicing two characters ("Name as A" / "Name as B") is kept
 *  because the character differs; an exact repeat (a richer addon listing the
 *  same person+role twice, seen on some AIOMetadata anime rosters) is dropped.
 *  Applied inside CreditRow so every row (cast, voice actors, producers,
 *  studios, ...) is deduped uniformly. */
function dedupeCredits(entries: CreditEntry[]): CreditEntry[] {
  const byKey = new Map<string, CreditEntry>();
  const order: string[] = [];
  for (const e of entries) {
    const key = `${e.name.trim().toLowerCase()}|${(e.character ?? "").trim().toLowerCase()}`;
    const existing = byKey.get(key);
    if (!existing) { byKey.set(key, e); order.push(key); continue; }
    // Same person+role listed twice: keep one, but backfill the richer fields
    // (portrait, episode tier) from whichever copy has them so a null-photo
    // first copy doesn't blank a headshot the second copy carried.
    if ((!existing.photo && e.photo) || (existing.episode_count == null && e.episode_count != null)) {
      byKey.set(key, {
        ...existing,
        photo: existing.photo ?? e.photo,
        episode_count: existing.episode_count ?? e.episode_count,
        total_show_episodes: existing.total_show_episodes ?? e.total_show_episodes,
      });
    }
  }
  return order.map((k) => byKey.get(k)!);
}

/** Every person name that the (season-aware) Cast row could show, across all
 *  cast sources. Used to detect a redundant Voice Actors row. */
function collectCastNames(detail: MetaDetail | null): Set<string> {
  const set = new Set<string>();
  if (!detail) return set;
  const add = (n: unknown) => {
    if (typeof n === "string") { const t = n.trim().toLowerCase(); if (t) set.add(t); }
  };
  for (const c of detail.cast_detailed ?? []) add(c.name);
  for (const n of detail.cast ?? []) add(n);
  for (const c of detail.aggregate_credits?.cast ?? []) add(c.name);
  for (const roster of Object.values(detail.season_credits ?? {})) {
    for (const c of roster?.cast ?? []) add(c.name);
  }
  return set;
}

/** Anime / animation report their voice ensemble twice: once as the richer
 *  Cast (voice actor paired to character, with portraits) and again as a bare
 *  Voice Actors name list. When the Voice Actors are substantially the same
 *  people we already show as Cast, the row is pure duplication, so suppress it
 *  and keep the richer Cast. Live-action + genuinely-separate dub casts overlap
 *  little and are unaffected (the row stays). Threshold: >= 60% of the voice
 *  actors already appear in the cast. */
function voiceActorsDuplicateCast(detail: MetaDetail | null): boolean {
  const rawVas = detail?.voice_actors ?? [];
  if (rawVas.length === 0) return false;
  const castNames = collectCastNames(detail);
  if (castNames.size === 0) return false;
  // Measure overlap on UNIQUE voice-actor names (the same list the row renders
  // after dedupeCredits). Anime rosters sometimes repeat a name; dividing by the
  // raw length would let those repeats inflate the ratio and hide a row that
  // still carries unique voice actors.
  const vaNames = new Set<string>();
  for (const v of rawVas) {
    if (typeof v === "string") { const t = v.trim().toLowerCase(); if (t) vaNames.add(t); }
  }
  if (vaNames.size === 0) return false;
  let dup = 0;
  for (const v of vaNames) if (castNames.has(v)) dup += 1;
  return dup / vaNames.size >= 0.6;
}

/** Default visible-entry cap per credit row. Anything beyond this hides
 *  behind a "View all" toggle so dense TMDB / TVDB titles don't dump
 *  20+ names into a single row by default — keeps the page scannable
 *  while leaving the long-tail accessible to anyone curious about the
 *  full ensemble. The Rust extractor's hard cap of 20 still applies,
 *  so the toggle reveals up to 10 more entries. */
const CREDIT_ROW_VISIBLE_CAP = 10;

function CreditRow({
  label,
  values,
  onClickName,
}: {
  label: string;
  values: CreditEntry[];
  /** When provided, each name renders as an inline button that invokes this
   *  callback. Falls back to plain comma-joined text otherwise (used for the
   *  Country row, which is not a person). */
  onClickName?: (name: string) => void;
}) {
  const cleaned = dedupeCredits(values.filter((v) => !!v.name && v.name.trim().length > 0));
  const [expanded, setExpanded] = useState(false);
  if (cleaned.length === 0) return null;

  // If any entry carries a character, switch the row to a flex-wrap
  // grid so each cast member can render as `Name` over `as Character`.
  // Pure-name rows (Director / Writer / Country / etc.) keep the
  // compact inline `·`-separated layout.
  const hasAnyCharacter = cleaned.some((e) => !!e.character);

  // Slice down to the visible cap unless the user has expanded the
  // row. The toggle button is rendered as the LAST item in the same
  // flow so it reads as part of the row rather than a separate
  // control. When expanded, we render every entry and the toggle
  // flips to "Show less".
  const overflowCount = cleaned.length - CREDIT_ROW_VISIBLE_CAP;
  const visible = expanded || overflowCount <= 0
    ? cleaned
    : cleaned.slice(0, CREDIT_ROW_VISIBLE_CAP);

  const toggleButton = overflowCount > 0 ? (
    <button
      type="button"
      onClick={() => setExpanded((e) => !e)}
      className="text-ln-accent/85 hover:text-ln-accent transition-colors cursor-pointer
                 bg-transparent p-0 border-0 text-[12.5px] leading-snug font-inherit
                 focus:outline-none focus-visible:underline whitespace-nowrap"
    >
      {expanded ? "Show less" : `View all (${cleaned.length})`}
    </button>
  ) : null;

  return (
    <div className="flex items-baseline gap-3">
      <span className="text-white/45 text-[11px] font-mono font-semibold tracking-[0.18em] uppercase
                       w-20 flex-shrink-0">
        {label}
      </span>
      {hasAnyCharacter ? (
        <div
          className="flex-1 flex flex-wrap gap-x-5 gap-y-2 selectable"
          style={{ textShadow: "0 1px 4px rgba(0,0,0,0.85)" }}
        >
          {visible.map((entry, i) => (
            <CreditName
              key={`${entry.name}-${i}`}
              entry={entry}
              showCharacterBelow
              onClick={onClickName ? () => onClickName(entry.name) : undefined}
            />
          ))}
          {toggleButton && (
            <span className="inline-flex items-center self-center">{toggleButton}</span>
          )}
        </div>
      ) : (
        <p className="text-white/90 text-[14.5px] leading-snug selectable"
           style={{ textShadow: "0 1px 4px rgba(0,0,0,0.85)" }}>
          {visible.map((entry, i) => (
            <span key={`${entry.name}-${i}`}>
              <CreditName
                entry={entry}
                onClick={onClickName ? () => onClickName(entry.name) : undefined}
              />
              {i < visible.length - 1 && <span className="text-white/50"> · </span>}
            </span>
          ))}
          {toggleButton && (
            <>
              <span className="text-white/50"> · </span>
              {toggleButton}
            </>
          )}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// CreditName: one credit entry's name, as either a clickable "search for this
// person" button or static text. That is all it is now.
//
// It used to own a hover card carrying the photo, the character and the TMDB
// tier. That card was absolutely positioned inside the HUD panel, which is a
// scroll container, so it was clipped on both axes and the clipped remnant was
// a verbatim copy of the line it floated over. Everything it showed lives on a
// PersonGrid tile instead; see the note at the top of PersonGrid.tsx.
// ---------------------------------------------------------------------------

function CreditName({
  entry, onClick, showCharacterBelow,
}: {
  entry: CreditEntry;
  onClick?: () => void;
  /** When true, the character pairing renders as a small line BELOW the
   *  person's name. False (the inline `·`-separated rows like Director /
   *  Writer) keeps those rows compact, and the character is simply not shown:
   *  it does not apply to crew credits. */
  showCharacterBelow?: boolean;
}) {
  const nameEl = onClick ? (
    <button
      type="button"
      onClick={onClick}
      className="text-white/95 hover:text-ln-accent transition-colors cursor-pointer
                 bg-transparent p-0 border-0 text-[14.5px] leading-snug font-inherit text-left
                 focus:outline-none focus-visible:underline"
      // Always the search hint, never "Name as Character". The character is
      // already printed directly beneath the name in stacked mode, so the
      // native tooltip was a THIRD copy of the same pair (the row, the deleted
      // hover card, and this) and it is the one that survives an overflow
      // ancestor, so it would have outlived the card's removal.
      title={`Search for "${entry.name}"`}
    >
      {entry.name}
    </button>
  ) : (
    <span className="text-white/95 text-[14.5px] leading-snug">{entry.name}</span>
  );

  // Inline mode (no character below): crew credits, where character pairing
  // does not apply.
  if (!showCharacterBelow) return nameEl;

  // Stacked mode: name on top, "as Character" beneath in a smaller, dimmer
  // line. Each entry is a self-contained inline-flex column so the parent can
  // flex-wrap them across the row without inline-text alignment artifacts.
  return (
    <span className="inline-flex flex-col items-start min-w-0">
      {nameEl}
      {entry.character && (
        <span className="text-white/45 text-[11.5px] leading-tight italic mt-0.5">
          as {entry.character}
        </span>
      )}
    </span>
  );
}


// ---------------------------------------------------------------------------
// SeasonAwareCastBlock — renders the detail-page cast row, swapping
// to the currently-selected season's roster when the meta carries
// `app_extras.seasonCredits`. Cross-fades on season change via a
// key + CSS opacity transition (no framer-motion dep). Each cast
// entry is enriched with `episode_count` + `total_show_episodes`
// when `aggregate_credits` is available, driving the Main / Recurring /
// Guest classifier behind each tile's "Main" badge - gated by the
// `hideCastSpoilers` setting because some shows treat regular vs.
// guest billing as a plot beat.
// ---------------------------------------------------------------------------

function SeasonAwareCastBlock({
  detail, meta, selectedSeason, onClickName,
}: {
  detail: MetaDetail | null;
  meta: MetaPreview;
  selectedSeason: number | null;
  onClickName?: (name: string) => void;
}) {
  // Subscribe to settings changes so the spoiler toggle takes effect
  // immediately without remounting the detail page.
  const [hideTier, setHideTier] = useState(() => loadAuraSettings().hideCastSpoilers);
  useEffect(() => {
    const sync = () => setHideTier(loadAuraSettings().hideCastSpoilers);
    window.addEventListener("aura:settings-changed", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("aura:settings-changed", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  // Same full heuristic the page's own isAnimeDetail uses. The narrow form
  // (media_type only) said "not anime" for every IMDb-id'd anime, so the
  // roster was labelled "Cast" on a show whose credits are voice actors.
  const animeLike = isAnimeMeta({
    media_type:           detail?.media_type ?? meta.media_type,
    id:                   meta.id,
    genres:               detail?.genres ?? meta.genres ?? null,
    original_language:    detail?.original_language ?? null,
    production_countries: detail?.production_countries ?? null,
  });
  const castLabel = animeLike && (detail?.voice_actors?.length ?? 0) === 0 ? "Voice Cast" : "Cast";

  // Diagnostic — surfaces what the React side actually got, so a
  // "cast doesn't swap on season change" report can be triaged from
  // the DevConsole. Logs once per detail change. If the addon
  // shipped seasonCredits and Rust parsed it, we'll see N keys
  // here; if N=0 the swap will be a no-op (fallback chain takes
  // over) and the bug is upstream.
  useEffect(() => {
    if (!detail) return;
    const keys = detail.season_credits ? Object.keys(detail.season_credits) : [];
    const aggCount = detail.aggregate_credits?.cast?.length ?? 0;
    console.info(
      `[meta] season_credits keys=${JSON.stringify(keys)} ` +
      `aggregate_credits cast_count=${aggCount} ` +
      `cast_detailed=${detail.cast_detailed?.length ?? 0}`,
    );
  }, [detail]);

  // Per-season fallback chain:
  //   1. seasonCredits[selectedSeason]?.cast (TMDB / TVDB)
  //   2. cast_detailed (show-level rich cast)
  //   3. plain cast names
  // Empty seasonCredits collapses straight to step 2 so the season
  // dropdown still controls episodes only.
  const seasonKey = selectedSeason != null ? String(selectedSeason) : null;
  const seasonCast =
    seasonKey != null && detail?.season_credits
      ? detail.season_credits[seasonKey]?.cast
      : undefined;
  const hasSeasonCredits = !!detail?.season_credits
    && Object.keys(detail.season_credits).length > 0;
  const baseCast: CreditEntry[] =
    (seasonCast && seasonCast.length > 0)
      ? seasonCast.map((c) => ({ name: c.name, character: c.character, photo: c.photo }))
      : (detail?.cast_detailed && detail.cast_detailed.length > 0)
        ? detail.cast_detailed.map((c) => ({ name: c.name, character: c.character, photo: c.photo }))
        : plainCredits(detail?.cast ?? []);

  // Build the aggregate-credit lookup for tier overlay. Only
  // populated when the addon shipped aggregateCredits AND the user
  // hasn't enabled hideCastSpoilers.
  const aggIndex = useMemo(() => {
    if (hideTier) return null;
    const aggCast = detail?.aggregate_credits?.cast;
    if (!aggCast || aggCast.length === 0) return null;
    const m = new Map<string, number>();
    for (const c of aggCast) m.set(c.name, c.total_episode_count);
    return m;
  }, [detail?.aggregate_credits, hideTier]);

  // Total show episodes excluding season 0 (specials). aggregate
  // credits is keyed at the show level so this is the right
  // denominator for the Main / Recurring / Guest classifier.
  const totalShowEpisodes = useMemo(() => {
    return (detail?.videos ?? [])
      .filter((v) => (v.season ?? 0) > 0)
      .length;
  }, [detail?.videos]);

  const enrichedCast: CreditEntry[] = useMemo(() => {
    if (!aggIndex || totalShowEpisodes <= 0) return baseCast;
    return baseCast.map((entry) => {
      const ep = aggIndex.get(entry.name);
      if (typeof ep !== "number" || ep <= 0) return entry;
      return { ...entry, episode_count: ep, total_show_episodes: totalShowEpisodes };
    });
  }, [baseCast, aggIndex, totalShowEpisodes]);

  if (enrichedCast.length === 0) return null;

  // Key the inner div on the season so a season change triggers a
  // remount → re-runs the CSS keyframe for the cross-fade. When
  // there are no seasonCredits we don't key by season (the cast
  // never changes — keying would still trigger spurious fades).
  const fadeKey = hasSeasonCredits ? (seasonKey ?? "default") : "static";
  // The same cleaning CreditRow does internally, hoisted so BOTH branches get
  // it. Skipping it sent AIOMetadata's documented exact-repeat rows straight
  // into the grid as two identical tiles, and lost the photo / episode_count
  // backfill dedupeCredits performs while merging them.
  const cleanedCast = dedupeCredits(
    enrichedCast.filter((v) => !!v.name && v.name.trim().length > 0),
  );
  // A grid needs PHOTOS. Gating on "photo or character" let a roster that has
  // roles but no headshots through, and a grid of initials placeholders is
  // exactly the wall of empty boxes the gate exists to prevent; those read
  // better as the text row, which still pairs each name with its character.
  const photoCount = cleanedCast.filter((e) => !!e.photo).length;
  const rich = photoCount > 0 && photoCount >= cleanedCast.length / 2;
  if (cleanedCast.length === 0) return null;
  return (
    <div key={fadeKey} className="aura-cast-fade">
      {rich ? (
        <>
          <HudSectionLabel>{castLabel}</HudSectionLabel>
          <PersonGrid
            entries={cleanedCast}
            onClickName={onClickName}
            // The same tier the deleted hover card showed, moved onto the tile.
            // `hideCastSpoilers` still gates it for free: aggIndex is null when
            // that setting is on, so episode_count is never stamped.
            badgeFor={(e) =>
              typeof e.episode_count === "number"
              && typeof e.total_show_episodes === "number"
              && e.total_show_episodes > 0
                ? castTierBadge(classifyCastTier(e.episode_count, e.total_show_episodes))
                : null}
          />
        </>
      ) : (
        <CreditRow
          label={castLabel}
          values={enrichedCast}
          onClickName={onClickName}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// SeasonSelect — EXTRACTED to ../SeasonSelect (EOS Spotlight spec
// 2026-05-19, Phase 3). The implementation moved VERBATIM so the EOS
// in-player EpisodePanel and this DetailView share one byte-identical
// dropdown; behaviour is unchanged. Imported at the top of this file.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// UnifiedPanel — the compact RIGHT column. Swaps between Episodes and Streams.
// ---------------------------------------------------------------------------

interface PanelProps {
  mode: PanelMode;
  partyStreamKey?: string | null;
  isEpisodic: boolean;
  seriesId: string;
  /** "series" / "anime" — drives the meta-cache URL lookup that
   *  EpisodeRow's auto-advance uses to find the next episode. */
  seriesMediaType: string;
  /** Full meta. Only the episodes panel uses it, to resolve story arcs (which
   *  need the anime signals + the TMDB id, not just the video list). */
  detail?: MetaDetail | null;
  videos: VideoEntry[];
  activeVideo: VideoEntry | null;
  streams: StreamEntry[];
  streamMeta: StreamMetadata;
  streamsLoading: boolean;
  /** A film's early-release line for the top of the stream list. */
  earlyNote?: EarlyNote | null;
  groupedStreams: [string, StreamEntry[]][];
  /** True while the parent's meta-detail fetch is still in flight
   *  with no addon having returned yet. Lets the EpisodesPanel
   *  render a shimmer skeleton instead of the "No episode list
   *  returned" message — cold-cache anime with 1000+ episodes can
   *  take 10-30 s to resolve on the first open and the previous
   *  empty-state read as "broken". */
  metaLoading: boolean;
  onPickEpisode: (v: VideoEntry) => void;
  onBackToEpisodes: () => void;
  onPlay: (s: StreamEntry) => void;
  /** `linkRefreshKey` of the row whose old link is being re-read before it
   *  plays, or null. That row shows it is working and takes no clicks. */
  refreshingKey?: string | null;
  /** Installed addons, for the streams panel's no-providers warning. */
  addons: AddonEntry[];
  /** `addons` is empty only because no load has finished yet (after a
   *  reload), which the no-providers warning must not read as none. */
  addonsPending: boolean;
  /** Closes the detail page. The no-providers warning runs it before it
   *  navigates, since the page it opens would otherwise sit behind this one. */
  onLeave: () => void;
  /** Identity + naming for the stream row's right-click menu, including the
   *  copy and play-externally handlers it used to take separately. */
  menuCtx: StreamMenuContext;
  /** When provided, the EpisodesPanel scrolls this id to the top of the
   *  list on mount and pre-selects the matching season. */
  scrollToVideoId?: string | null;
  /** Fires once the EpisodesPanel actually anchored the requested row.
   *  Lets the parent clear `scrollToVideoId` so a later season change
   *  (or videos arriving asynchronously) doesn't keep re-scrolling. */
  onScrollHandled?: () => void;
  /** Season parsed from the catalog entry's title — forwarded to
   *  EpisodesPanel so e.g. "Dorohedoro Season 2" opens on season 2. */
  seasonHint?: number | null;
  /** Per-season display names keyed by season number (string), for the
   *  label under the season dropdown. Undefined when no named seasons. */
  seasonNames?: Record<string, string>;
  /** Notification deep-link: row matching this id gets a selection ring. */
  highlightVideoId?: string | null;
  /** Series poster shown as the thumbnail for unaired episodes. */
  seriesArt?: string | null;
}

function UnifiedPanel({
  mode, partyStreamKey, isEpisodic, seriesId, seriesMediaType, videos, activeVideo, streams, streamMeta, streamsLoading, earlyNote,
  groupedStreams, metaLoading, onPickEpisode, onBackToEpisodes, onPlay, refreshingKey, addons, addonsPending, onLeave, menuCtx,
  scrollToVideoId, onScrollHandled, seasonHint, seasonNames, highlightVideoId, seriesArt, detail,
}: PanelProps) {
  // Absolute-episode annotation for the streams header (e.g. "(E88)" next to
  // S04E30 on a saga show). Memoised on the episode list so a One-Piece-sized
  // list is not re-walked on every stream-panel re-render.
  const streamAbsoluteTag = useMemo(() => {
    if (!activeVideo) return "";
    const abs = absoluteEpisodeMap(videos).get(activeVideo.id);
    return formatAbsoluteEpisode(seriesId, activeVideo.episode, abs);
  }, [videos, activeVideo, seriesId]);

  // The streams panel needs `position: relative` so the floating AIOStreams
  // status icons (rendered with `absolute -top-3 -left-3`) anchor to its
  // top-left edge instead of escaping the entire detail view.
  return (
    // Round 11: the notifications sheet's material (the Liquid menu tier,
    // Frosted in Matte), CSS face only (`data-liquid="off"`: far over the
    // lens size cap, and it must match the info panel beside it). Its edge is
    // the glass system's (idle rim, cursor light), never a border utility.
    // overflow stays visible so floating status icons can anchor just outside
    // the corner.
    <div
      // Not hero: a right-click in here is never the backdrop menu, even on
      // the panel's own chrome between rows (see HERO_MENU_EXEMPT).
      data-hero-menu-exempt
      data-liquid="off"
      data-glass-light="panel"
      className="aura-float-glass aura-detail-panel relative flex flex-col h-full
                 [overflow:visible]"
    >
      {mode === "episodes" ? (
        <div className="flex flex-col h-full overflow-hidden rounded-[20px]">
          <EpisodesPanel
            seriesId={seriesId}
            seriesMediaType={seriesMediaType}
            videos={videos}
            activeVideo={activeVideo}
            onPick={onPickEpisode}
            scrollToVideoId={scrollToVideoId}
            onScrollHandled={onScrollHandled}
            metaLoading={metaLoading}
            seasonHint={seasonHint}
            seasonNames={seasonNames}
            highlightVideoId={highlightVideoId}
            seriesArt={seriesArt}
            detail={detail}
          />
        </div>
      ) : (
        <>
          <div className="flex flex-col h-full overflow-hidden rounded-[20px]">
            <StreamsPanel
              isEpisodic={isEpisodic}
              activeVideo={activeVideo}
              streams={streams}
              streamMeta={streamMeta}
              loading={streamsLoading}
              earlyNote={earlyNote}
              groups={groupedStreams}
              partyStreamKey={partyStreamKey}
              onBack={isEpisodic ? onBackToEpisodes : undefined}
              onPlay={onPlay}
              refreshingKey={refreshingKey ?? null}
              addons={addons}
              addonsPending={addonsPending}
              onLeave={onLeave}
              menuCtx={menuCtx}
              absoluteTag={streamAbsoluteTag}
            />
          </div>
          {/* Notice badges have moved OUT of UnifiedPanel — they're
              rendered at the aside level by the parent (DetailViewBody)
              because UnifiedPanel's CSS mask gradient was making
              negatively-positioned children invisible. See the
              corresponding render block in DetailViewBody. */}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// EpisodeRow — single episode card. Shows thumbnail with optional progress
// overlay, episode number (no S## prefix per the redesign), release date,
// title, overview, and a watched check on the bottom-right of the thumb.
// ---------------------------------------------------------------------------

// Memoized: a season can hold 100+ rows, each running several store hooks and
// an ImageLoader, and every DetailView re-render (ratings, art reveal, library
// ticks) re-rendered them all. Every prop is a primitive, a stable list or a
// stable callback (EpisodesPanel's `pickEpisode`); the per-row store hooks
// still re-render a row on their own changes.
const EpisodeRow = memo(({
  video, seriesId, seriesMediaType, isActive, onPick, seasonVideos, isNextAiring, isDeepLinked, seriesArt, seriesName, groupLabel = "season", absoluteNumber = null, absoluteTag = "", chapterHint = "",
}: {
  video: VideoEntry;
  seriesId: string;
  /** "series" / "anime" — forwarded into the auto-advance event so the
   *  meta-cache lookup hits the right URL path. */
  seriesMediaType: string;
  isActive: boolean;
  onPick: (v: VideoEntry) => void;
  /** All episodes in the currently-displayed season, in episode order.
   *  Drives the "this & above / below / all" right-click bulk options. */
  seasonVideos: VideoEntry[];
  /** Whole-series absolute episode number, shown INSTEAD of the addon's
   *  per-season `video.episode` when in Arcs mode. A cross-season arc otherwise
   *  labels its rows with per-season numbers that jump around (E49, E03, ...) and
   *  contradict the arc card's absolute `E101-E208` range. Null in season mode,
   *  where the per-season number is the right thing to show. */
  absoluteNumber?: number | null;
  /** Absolute-episode annotation ("(E88)") shown AFTER the per-season number in
   *  season mode on a saga show; empty otherwise. In arc mode the row already
   *  shows the absolute number itself, so this is ignored there. */
  absoluteTag?: string;
  /** Manga chapters this episode adapts, for the HOVER text of the episode
   *  number only (never a visible column: rows must not widen). Empty when
   *  the show has no chapter data. */
  chapterHint?: string;
  /** What `seasonVideos` actually IS, for the confirmation toast. In Arcs mode
   *  the visible list is a story arc, not a season, and "Marked watched · all in
   *  season" would be a lie about what the user just did. */
  groupLabel?: string;
  /** True for the single earliest-future-dated episode across the series
   *  (computed once by the panel). Drives the live "Airs in …" chip. */
  isNextAiring?: boolean;
  /** True for the notification deep-linked episode — adds a selection ring. */
  isDeepLinked?: boolean;
  /** Series poster — thumbnail fallback for unaired episodes. */
  seriesArt?: string | null;
  /** Series display name. Only used to label a skip's history row, which needs
   *  the show name rather than the episode's. */
  seriesName?: string | null;
}) => {
  const progress = useEpisodeProgress(seriesId, video.id);
  // One hover for the episode number: the absolute-episode note (season mode
  // only; arc mode already shows the absolute number) and the manga chapters.
  const numberHover = [absoluteNumber == null ? absoluteTag : "", chapterHint].filter(Boolean).join("\n\n");
  // Scrobble target for skips fired from this row's menu.
  const scrobbleConn = useScrobbleConnections();
  const watchedVariant = useWatchedVariant(video.id);
  // Release-search signal for this series — used to surface fresher
  // filler/recap flags than VideoEntry alone carries. Same hook
  // call shape across every EpisodeRow sibling; useSyncExternalStore
  // dedupes the subscription bookkeeping.
  const cloudSignal = useReleaseSignal(seriesId);

  // Anti-spoiler thumbnail blur. Subscribe to settings changes so the
  // toggle applies immediately without remounting the detail page.
  const [blurEnabled, setBlurEnabled] = useState(() => loadAuraSettings().blurUnwatchedThumbnails);
  useEffect(() => {
    const sync = () => setBlurEnabled(loadAuraSettings().blurUnwatchedThumbnails);
    window.addEventListener("aura:settings-changed", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("aura:settings-changed", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const isWatched = watchedVariant === "watched";
  // Blur lifts on watched (manual mark OR auto-derived from progress >= 0.9 via
  // useWatchedVariant) AND on skipped. The transition makes the un-blur feel
  // intentional when the user marks an episode.
  //
  // Skipped has to be named explicitly: a skip IS a watched mark plus an
  // annotation, and useWatchedVariant reports the annotation, returning
  // "skipped" instead of "watched". Testing `isWatched` alone therefore left
  // every skipped episode blurred, which is backwards. A skip is a statement
  // that the episode is finished with, so there is no spoiler left to hide.
  const isFinished = isWatched || watchedVariant === "skipped";
  const shouldBlur = blurEnabled && !isFinished;

  // Unaired = a parseable FUTURE air date. isVideoAired treats missing /
  // unparseable dates as aired, so undated specials stay untouched. The
  // next-airing row (flagged by the panel) shows the live countdown chip;
  // later unaired rows show a static "Airs <date>" + the same dim veil.
  useAvailableEarlyVersion(); // streams found ahead of the listed date: aired
  const unaired = !isVideoAired(video);
  const airMs = unaired && video.released ? Date.parse(video.released) : null;

  return (
    <button
      onClick={() => onPick(video)}
      onContextMenu={(e) => {
        // Right-click an episode → mark/unmark menu. The mark stores
        // against the EPISODE id, so a series can have a mix of
        // watched + in-progress + unmarked episodes.
        //
        // Bulk options ("this & below", "this & above", "all") are
        // surfaced only when they would actually change the state of
        // at least one OTHER episode beyond the selected one — so
        // there's no redundant "Unmark this & below" sitting next to
        // a plain "Unmark watched" when no episodes below are watched.
        e.preventDefault();
        const x = e.clientX;
        const y = e.clientY;
        const manual = getManualWatchedState(video.id);
        const isWatched  = manual === "watched";
        const isProgress = manual === "in-progress";
        // A skip IS a watched mark plus an annotation, so this is read from the
        // skip store rather than from `manual`.
        const isSkippedEp = isSkipped(video.id);
        const epLabel = video.episode != null
          ? `Episode ${video.episode}`
          : video.title || "Episode";

        // Everything the history row and a later manual scrobble need. Built
        // here because this is the only scope holding both the VideoEntry and
        // the series identity.
        // Manual skips DO scrobble, unlike manual mark-as-watched. A skip is a
        // statement that the episode is finished with, and the services have no
        // way to represent it other than as watched, so leaving it unsent would
        // desync the library the user actually cares about. Still gated on
        // auto-scrobble being on and a live token.
        const skipOpts = () => ({
          userInitiated: true,
          autoScrobbleEnabled: scrobbleConn.autoScrobbleEnabled,
          scrobbleScope: scrobbleConn.scope,
          services: connectedServices(scrobbleConn),
        });

        const skipTargetFor = (v: VideoEntry): SkipTarget => ({
          id: v.id,
          parentId: seriesId,
          name: seriesName ?? seriesId,
          mediaType: seriesMediaType,
          season: v.season,
          episode: v.episode,
          episodeTitle: v.title ?? null,
          poster: seriesArt ?? null,
          background: null,
          anilistId: (v as { anilist_id?: number | null }).anilist_id ?? null,
          anilistEpisode: (v as { anilist_episode?: number | null }).anilist_episode ?? null,
        });

        const idx       = seasonVideos.findIndex((v) => v.id === video.id);
        const aboveSet  = idx > 0
          ? seasonVideos.slice(0, idx + 1)              // includes selected
          : [];                                          // empty → no "above" options
        const belowSet  = idx >= 0 && idx < seasonVideos.length - 1
          ? seasonVideos.slice(idx)                     // includes selected
          : [];                                          // empty → no "below" options
        const allSet    = seasonVideos;
        const otherIds  = (set: VideoEntry[]) =>
          set.filter((v) => v.id !== video.id).map((v) => v.id);
        const anyOtherUnwatched = (set: VideoEntry[]) =>
          otherIds(set).some((id) => getManualWatchedState(id) !== "watched");
        const anyOtherWatched   = (set: VideoEntry[]) =>
          otherIds(set).some((id) => getManualWatchedState(id) === "watched");

        const skipIcon = (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z" />
          </svg>
        );

        const checkIcon = (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
          </svg>
        );

        const bulkAction = (
          set: VideoEntry[],
          state: "watched" | null,
          rangeLabel: string,
        ) => () => {
          // When marking watched, exclude episodes that haven't
          // aired yet — same rule as the catalog-level fan-out in
          // App.tsx. Un-marking passes the full set through so it
          // can reach any future-episode marks a previous build
          // wrote before this guard existed.
          const targets = state === "watched" ? set.filter(isVideoAired) : set;
          const ids = targets.map((v) => v.id);
          setManualWatchedMany(ids, state);
          showFlyUpToast(
            state ? `Marked watched · ${rangeLabel}` : `Unmarked · ${rangeLabel}`,
            { x, y, tone: state ? "success" : "default" },
          );
        };

        // ── The skip run ──
        //
        // A skip is about a CONTIGUOUS stretch of filler or recap, so the run
        // walks outward from the clicked episode and stops the moment it meets
        // a canon one. That is what makes this different from the watched bulk
        // options, which take everything in the direction regardless: marking
        // canon episodes skipped would claim the user passed over story they
        // may not have.
        //
        // Direction adapts to what was clicked. Whichever side has more
        // non-canon episodes is offered first, because that is almost always
        // the run the user is pointing at.
        // MERGED kinds, matching the pill on the row itself. Testing the
        // VideoEntry alone meant an episode the cloud signal (and the visible
        // rose tag) called filler read as canon here: it offered no skip-run
        // options, and it BROKE a run scan mid-way, so "continues until the
        // next canon episode" stopped on an episode this screen was badging
        // filler.
        const menuCloudKinds = cloudSignal?.episode_kinds ?? [];
        const isSkipWorthy = (v: VideoEntry) => {
          const f = mergedKindFlags(v, menuCloudKinds);
          return f.filler || f.recap;
        };
        const runFrom = (dir: -1 | 1): VideoEntry[] => {
          if (idx < 0 || !isSkipWorthy(video)) return [];
          const out: VideoEntry[] = [video];
          for (let i = idx + dir; i >= 0 && i < seasonVideos.length; i += dir) {
            const v = seasonVideos[i];
            if (!isSkipWorthy(v)) break;
            out.push(v);
          }
          return out;
        };
        const runBelow = runFrom(1);
        const runAbove = runFrom(-1);

        type Item = Parameters<typeof openContextMenu>[2][number];

        // Bulk "watched" variants — collected as a sub-list so they can
        // hang off "Mark as Watched" as a hover-submenu instead of
        // cluttering the parent menu. Each entry is gated on "does this
        // bulk operation actually change anything" so a fully-watched
        // season doesn't show "Mark all as watched" with no effect.
        const bulkItems: Item[] = [];
        if (belowSet.length > 0 && anyOtherUnwatched(belowSet)) {
          bulkItems.push({
            kind: "action",
            label: "Mark this & all below as watched",
            tone: "success",
            icon: checkIcon,
            onClick: bulkAction(belowSet, "watched", "this & all below"),
          });
        }
        if (belowSet.length > 0 && anyOtherWatched(belowSet)) {
          bulkItems.push({
            kind: "action",
            label: "Unmark this & all below as watched",
            icon: checkIcon,
            onClick: bulkAction(belowSet, null, "this & all below"),
          });
        }
        if (aboveSet.length > 0 && anyOtherUnwatched(aboveSet)) {
          bulkItems.push({
            kind: "action",
            label: "Mark this & all above as watched",
            tone: "success",
            icon: checkIcon,
            onClick: bulkAction(aboveSet, "watched", "this & all above"),
          });
        }
        if (aboveSet.length > 0 && anyOtherWatched(aboveSet)) {
          bulkItems.push({
            kind: "action",
            label: "Unmark this & all above as watched",
            icon: checkIcon,
            onClick: bulkAction(aboveSet, null, "this & all above"),
          });
        }
        if (allSet.length > 1 && allSet.some((v) => getManualWatchedState(v.id) !== "watched")) {
          bulkItems.push({
            kind: "action",
            label: `Mark all in this ${groupLabel} as watched`,
            tone: "success",
            icon: checkIcon,
            onClick: bulkAction(allSet, "watched", `all in ${groupLabel}`),
          });
        }
        if (allSet.length > 1 && allSet.some((v) => getManualWatchedState(v.id) === "watched")) {
          bulkItems.push({
            kind: "action",
            label: `Unmark all in this ${groupLabel} as watched`,
            icon: checkIcon,
            onClick: bulkAction(allSet, null, `all in ${groupLabel}`),
          });
        }

        // Bulk skip variants, hung off "Mark as Skipped" the same way the
        // watched ones hang off "Mark as Watched". Only offered when the run
        // actually extends past the clicked episode, so a lone filler episode
        // shows the single action and no submenu.
        const skipBulkItems: Item[] = [];
        const skipRunAction = (
          run: VideoEntry[], mark: boolean, rangeLabel: string,
        ) => () => {
          // Narrowed to what the write will ACTUALLY touch, so the toast's
          // count is not a lie: the option is offered as soon as one episode in
          // the run qualifies, and the stores now no-op on the rest.
          const targets = mark
            ? run.filter(isVideoAired).filter((v) => isSkipMarkable(v.id))
            : run.filter((v) => isSkipped(v.id));
          if (targets.length === 0) return;
          if (mark) {
            void markEpisodesSkipped(targets.map(skipTargetFor), skipOpts());
          } else {
            clearEpisodesSkipped(targets.map((v) => v.id));
          }
          showFlyUpToast(
            mark
              ? `Skipped ${targets.length} · ${rangeLabel}`
              : `Unmarked ${targets.length} · ${rangeLabel}`,
            { x, y, tone: mark ? "success" : "default" },
          );
        };
        // Tooltip is the same on every entry: the stopping rule is the whole
        // point of these options and is not obvious from the label alone.
        const runHint = "Continues until the next canon episode.";
        const kindWord = (run: VideoEntry[]) => {
          // Merged too, or a cloud-only recap run gets labelled "filler".
          const flags = run.map((v) => mergedKindFlags(v, menuCloudKinds));
          const anyFiller = flags.some((f) => f.filler);
          const anyRecap  = flags.some((f) => f.recap);
          if (anyFiller && anyRecap) return "filler/recaps";
          return anyRecap ? "recaps" : "filler";
        };
        for (const [run, dirLabel] of [
          [runBelow, "below"] as const,
          [runAbove, "above"] as const,
        ]) {
          if (run.length <= 1) continue;
          const word = kindWord(run);
          const range = `this & all ${dirLabel} ${word}`;
          if (run.some((v) => !isSkipped(v.id))) {
            skipBulkItems.push({
              kind: "action",
              label: `Mark this & all ${dirLabel} ${word} as skipped`,
              tone: "skip",
              hint: runHint,
              icon: skipIcon,
              onClick: skipRunAction(run, true, range),
            });
          }
          if (run.some((v) => isSkipped(v.id))) {
            skipBulkItems.push({
              kind: "action",
              // No tone, matching the watched family: a top-level toggle row
              // keeps its colour in both directions, but a bulk UNMARK row is
              // neutral. Colouring this one purple would put two rows that do
              // opposite things in the same colour.
              label: `Unmark this & all ${dirLabel} ${word} as skipped`,
              hint: runHint,
              icon: skipIcon,
              onClick: skipRunAction(run, false, range),
            });
          }
        }

        const items: Item[] = [
          {
            kind: "action",
            label: isWatched ? "Unmark Watched" : "Mark as Watched",
            tone: "success",
            icon: checkIcon,
            onClick: () => {
              const next = isWatched ? null : "watched";
              setManualWatchedState(video.id, next);
              showFlyUpToast(
                next ? `Marked watched · ${epLabel}` : `Unmarked · ${epLabel}`,
                { x, y, tone: next ? "success" : "default" },
              );
              // Transition into "watched" → auto-advance to the next
              // episode (or mark series complete if this was the last).
              // Reverse direction (unmark) doesn't trigger advance.
              if (next === "watched") {
                window.dispatchEvent(new CustomEvent("aura:auto-advance-watched", {
                  detail: { seriesId, episodeId: video.id, mediaType: seriesMediaType },
                }));
              }
            },
            // Hover-submenu carries the bulk variants — click the parent
            // for the single-episode action, hover for the season-wide
            // operations. Omitted when no bulk operation would have an
            // effect (already-handled inside bulkItems gating).
            submenu: bulkItems.length > 0 ? bulkItems : undefined,
          },
          {
            kind: "action",
            label: isSkippedEp ? "Unmark Skipped" : "Mark as Skipped",
            tone: "skip",
            submenu: skipBulkItems.length > 0 ? skipBulkItems : undefined,
            icon: (
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                <path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z" />
              </svg>
            ),
            onClick: () => {
              if (isSkippedEp) {
                clearEpisodesSkipped([video.id]);
                showFlyUpToast(`Unmarked · ${epLabel}`, { x, y });
                return;
              }
              void markEpisodesSkipped([skipTargetFor(video)], skipOpts());
              showFlyUpToast(`Skipped · ${epLabel}`, { x, y, tone: "success" });
              window.dispatchEvent(new CustomEvent("aura:auto-advance-watched", {
                detail: { seriesId, episodeId: video.id, mediaType: seriesMediaType },
              }));
            },
          },
          {
            kind: "action",
            label: isProgress ? "Unmark In Progress" : "Mark as In Progress",
            tone: "warning",
            icon: <span className="inline-block w-[10px] h-[10px] rounded-full bg-current" />,
            onClick: () => {
              const next = isProgress ? null : "in-progress";
              setManualWatchedState(video.id, next);
              showFlyUpToast(
                next ? `Marked in progress · ${epLabel}` : `Unmarked · ${epLabel}`,
                { x, y, tone: next ? "success" : "default" },
              );
            },
            // No bulk in-progress semantic exists today — keep the row
            // a flat action. If users start asking for "mark this & below
            // as in-progress" (rare for binge planning), add a submenu
            // shape here mirroring the Watched parent.
          },
        ];

        openContextMenu(x, y, items);
      }}
      // A content row (round 11): no card, no border, no hover loop. The
      // list's one droplet is the Liquid hover; the active episode wears the
      // rail pill's face (its rim lit by the cursor light while selected); a
      // deep link lands with one accent wash that fades. glass-detail.css.
      data-glass-light={isActive ? "rim" : undefined}
      className={`aura-ep-row w-full text-left flex items-stretch gap-4 px-3 py-3.5${
        isActive ? " is-selected" : ""}${isDeepLinked ? " is-target" : ""}`}
    >
      <div
        className="aura-ep-thumb relative flex-shrink-0 w-40 rounded-md overflow-hidden bg-white/5"
        style={{ aspectRatio: "16 / 9" }}
      >
        {unaired && seriesArt ? (
          <ImageLoader
            src={seriesArt}
            alt=""
            className="absolute inset-0 w-full h-full"
            imgClassName="w-full h-full object-cover"
          />
        ) : video.thumbnail ? (
          <ImageLoader
            src={shrinkPoster(video.thumbnail, 360)}
            alt=""
            className="absolute inset-0 w-full h-full"
            imgClassName={`w-full h-full object-cover transition-[filter] duration-300
                           ${shouldBlur ? "blur-md scale-110" : ""}`}
          />
        ) : null}
        {/* Anti-spoiler veil — slight darken under the blur so the rest
            of the row's text reads cleanly against bright thumbnails.
            Fades alongside the blur. */}
        {shouldBlur && video.thumbnail && (
          <div
            aria-hidden
            className="absolute inset-0 bg-black/30 transition-opacity duration-300"
          />
        )}

        {/* Unaired veil — dims upcoming episodes so they read as "not yet
            available" at a glance. Above the image, below the badges /
            progress bar so those stay legible. */}
        {unaired && (
          <div aria-hidden className="absolute inset-0 bg-black/45" />
        )}

        {/* Watched / in-progress badge — top-LEFT, matches catalog
            card placement. Combines manual marks for THIS episode id
            with library-derived progress (state.timeOffset for the
            currently-tracked episode). */}
        <WatchedBadge
          metaId={video.id}
          className="absolute top-1.5 left-1.5"
        />

        {/* Filler / recap banners — top-RIGHT of the thumbnail. Two
            independent flags (an episode can be BOTH filler AND
            recap, per release-search-spec §6.3). Render up to two
            stacked badges. Sources merged in priority order so the
            freshest data wins:
              1. Aura Cloud release signal's `episode_kinds` for this
                 video id (the cloud's poll cadence is faster than the
                 user's library refresh, so it sees AIOMetadata
                 updates first).
              2. VideoEntry's `is_filler` / `is_recap` booleans
                 (canonical AIOMetadata wire shape).
              3. Legacy `episode_kind` single-string field (older
                 AIOMetadata responses pre-spec).
            Filler = rose (skip-worthy), recap = amber (informational).
            Canon / normal / mixed render nothing. */}
        {(() => {
          // Shared predicate, so this pill and the right-click skip menu can
          // never disagree about whether an episode is filler.
          const { filler, recap } = mergedKindFlags(video, cloudSignal?.episode_kinds ?? []);
          return (
            <FillerRecapTags
              filler={filler}
              recap={recap}
              className="absolute top-1.5 right-1.5"
            />
          );
        })()}

        {/* Progress overlay — bottom of the thumbnail when partially watched. */}
        {progress?.partial && (
          <div className="absolute inset-x-0 bottom-0 h-[3px] bg-black/55">
            <div
              className="h-full bg-[var(--ln-accent-mark)]"
              style={{ width: `${progress.ratio * 100}%` }}
            />
          </div>
        )}

        {/* Next-to-air countdown — CW-tile-style pill overlaid on the art.
            Only the single next-airing episode renders it (one live tick). */}
        {isNextAiring && airMs != null && (
          <EpisodeAirChip targetMs={airMs} />
        )}
      </div>
      <div className="flex-1 min-w-0 flex flex-col py-1 justify-center gap-1.5">
        <p className="flex items-baseline gap-3 font-mono text-[14px] tracking-[0.16em] uppercase">
          <span
            className={`aura-ep-num text-white/65${
              numberHover
                ? " underline decoration-dotted decoration-white/30 underline-offset-4 cursor-help"
                : ""}`}
            title={numberHover || undefined}
          >
            {absoluteNumber != null
              ? `E${String(absoluteNumber).padStart(2, "0")}`
              : video.episode != null
              ? `E${String(video.episode).padStart(2, "0")}`
              : "EP"}
          </span>
          {unaired && airMs != null ? (
            <span className="text-white/45 tracking-wide whitespace-nowrap">
              {/* The INSTANT, not the listed day (calendarDay.ts): the countdown
                  chip and the aired gate count to it, and a day-shifted label
                  read "Airs Dec 8" beside a 4 h chip on Dec 7. */}
              Airs {new Date(airMs).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
            </span>
          ) : video.released ? (
            <span className="text-white/45 tracking-wide whitespace-nowrap">
              {new Date(episodeDayMs(video.released) ?? video.released).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
            </span>
          ) : null}
        </p>
        <p className={`text-[19px] leading-snug font-medium line-clamp-2
                       ${isActive ? "text-white" : "text-white/95"}`}>
          {video.title}
        </p>
      </div>
    </button>
  );
});


/** A row's offset inside a scroll list, from the top of its scrolled content.
 *  Measured from the rects, so it holds whether or not the list is the row's
 *  offsetParent (the list is `relative` since round 11, for its droplet). */
function rowOffsetIn(list: HTMLElement, row: HTMLElement): number {
  // Rects include ancestor transforms, and the page opens under a scale (the
  // card-to-page grow, or 0.96): the landing runs during it, so the rect delta
  // is the layout offset times that scale. offsetHeight / rect height undoes
  // it (translation cancels in the delta).
  const lr = list.getBoundingClientRect();
  const k = lr.height > 0 ? list.offsetHeight / lr.height : 1;
  return (row.getBoundingClientRect().top - lr.top) * k + list.scrollTop;
}

// ---------------------------------------------------------------------------
// EpisodesPanel — season dropdown + scrollable episode list.
// ---------------------------------------------------------------------------

/** Count filler / recap / canon episodes in a video list, using the SAME
 *  priority each EpisodeRow uses for its tags: cloud `episode_kinds` for this
 *  id, then the VideoEntry `is_filler`/`is_recap` booleans, then the legacy
 *  `episode_kind` string. Keeping this in lockstep is why the header +
 *  per-season counts always match the badges rendered on the rows.
 *
 *  `canon` = episodes that are NEITHER filler nor recap. Counted directly (not
 *  `total - filler - recap`) so an episode flagged as BOTH filler and recap is
 *  removed from canon exactly once, not twice. */
function countFillerRecap(
  list: VideoEntry[],
  kinds: { id: string; kind: string }[],
): { filler: number; recap: number; canon: number } {
  let filler = 0;
  let recap = 0;
  let canon = 0;
  for (const v of list) {
    const isFiller = kinds.some((k) => k.id === v.id && k.kind === "filler")
      || !!v.is_filler || v.episode_kind === "filler";
    const isRecap = kinds.some((k) => k.id === v.id && k.kind === "recap")
      || !!v.is_recap || v.episode_kind === "recap";
    if (isFiller) filler += 1;
    if (isRecap) recap += 1;
    if (!isFiller && !isRecap) canon += 1;
  }
  return { filler, recap, canon };
}

/** Accent episode-count chip with a hover breakdown. Shared by the header
 *  (absolute total) and the per-season chip so both behave identically: the
 *  count reads prominently; when the show has filler/recap, colour-matched
 *  presence dots (rose = filler, amber = recap) + a help cursor hint at a
 *  breakdown, and hovering reveals the canon / filler / recap counts (canon
 *  green, filler rose, recap amber). No filler/recap anywhere → plain chip. */
function EpisodeCountChip({
  label, showBreakdown, canon, filler, recap, scope,
}: {
  label: string;
  /** Wrap in the hover breakdown (true when the SHOW has any filler/recap). */
  showBreakdown: boolean;
  canon: number;
  filler: number;
  recap: number;
  /** Tooltip suffix, e.g. "this season". */
  scope?: string;
}) {
  // The header's mono count chip (glass-detail.css), in the accent mark's
  // colours: a dark custom accent still reads on the glass.
  const chip = (
    <span className="aura-detail-count is-accent gap-1.5 font-mono font-semibold tabular-nums">
      <span>{label}</span>
      {(filler > 0 || recap > 0) && (
        <span className="inline-flex items-center gap-1" aria-hidden>
          {filler > 0 && <span className="w-1.5 h-1.5 rounded-full bg-rose-400" />}
          {recap > 0 && <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />}
        </span>
      )}
    </span>
  );
  if (!showBreakdown) return chip;

  const suffix = scope ? ` ${scope}` : "";
  const plain = [`${canon} canon`];
  if (filler > 0) plain.push(`${filler} filler`);
  if (recap > 0) plain.push(`${recap} recap`);
  return (
    <Tooltip
      pos="bottom"
      className="shrink-0 cursor-help"
      text={plain.join(", ") + suffix}
      content={(
        <span className="inline-flex items-center gap-2">
          <span className="text-emerald-300 font-semibold">{canon} canon</span>
          {filler > 0 && <span className="text-rose-300 font-semibold">{filler} filler</span>}
          {recap > 0 && <span className="text-amber-300 font-semibold">{recap} recap</span>}
          {scope && <span className="text-white/45">{scope}</span>}
        </span>
      )}
    >
      {chip}
    </Tooltip>
  );
}

function EpisodesPanel({
  seriesId, seriesMediaType, videos, activeVideo, onPick, scrollToVideoId, onScrollHandled,
  metaLoading, seasonHint, seasonNames, highlightVideoId, seriesArt, detail,
}: {
  seriesId: string;
  seriesMediaType: string;
  videos: VideoEntry[];
  metaLoading?: boolean;
  activeVideo: VideoEntry | null;
  onPick: (v: VideoEntry) => void;
  scrollToVideoId?: string | null;
  onScrollHandled?: () => void;
  /** The full meta, needed to resolve story arcs (anime detection + the TMDB
   *  id). Arcs are a progressive enhancement: no meta, no key, or no arc
   *  grouping simply means the Seasons/Arcs toggle never renders. */
  detail?: MetaDetail | null;
  /** Season parsed from the catalog entry's title (e.g. "Dorohedoro
   *  Season 2" → 2). Selected on open when that season actually exists
   *  in the cour-aggregated videos, UNLESS a resume / just-played
   *  target (scrollToVideoId) already pins a season — that wins. */
  seasonHint?: number | null;
  /** Per-season display names keyed by season number — shown under the
   *  dropdown (e.g. anime cour titles). Empty/undefined → nothing renders. */
  seasonNames?: Record<string, string>;
  /** Notification deep-link: the row matching this id gets a selection ring. */
  highlightVideoId?: string | null;
  /** Series poster shown as the thumbnail for unaired episodes. */
  seriesArt?: string | null;
}) {
  const seasons = useMemo(() => {
    const set = new Set<number>();
    for (const v of videos) if (v.season != null) set.add(v.season);
    return [...set].sort((a, b) => a - b);
  }, [videos]);

  // Filler / recap totals across the whole show, computed the SAME way each
  // EpisodeRow derives its tags (see countFillerRecap) so the header counts
  // always match the per-row badges. Zero for shows with none (the chips just
  // don't render), so live-action series show only the plain total.
  const cloudSignal = useReleaseSignal(seriesId);
  const { filler: fillerCount, recap: recapCount, canon: canonCount } = useMemo(
    () => countFillerRecap(videos, cloudSignal?.episode_kinds ?? []),
    [videos, cloudSignal],
  );

  // When the parent hands us a `scrollToVideoId`, prefer the season of
  // THAT video over the default "first non-special season" pick — the
  // user just exited playback on it; landing on a different season
  // would defeat the whole point.
  //
  // Routed through resolveResumeEpisode so stale-shape ids (legacy
  // library entries written before cour aggregation) still anchor to
  // the right cour. The resolved id is what the scroll DOM query
  // actually looks up below, so this matches the row in the rendered
  // list too.
  const resolvedScrollTarget = useMemo(
    () => resolveResumeEpisode(scrollToVideoId, videos),
    [videos, scrollToVideoId],
  );
  const targetSeason = resolvedScrollTarget?.season ?? null;
  const resolvedScrollId = resolvedScrollTarget?.id ?? null;
  // Resolve the deep-link ring target to the current videos shape (same path
  // as the scroll target) so the right row lights up across legacy/cour ids.
  const highlightId = useMemo(
    () => resolveResumeEpisode(highlightVideoId, videos)?.id ?? highlightVideoId ?? null,
    [videos, highlightVideoId],
  );

  // Priority: resume / just-played season (targetSeason) > catalog
  // title season (seasonHint, only if that cour actually exists in the
  // aggregated videos) > first non-special season.
  const [season, setSeason] = useState<number>(() => {
    if (targetSeason != null) return targetSeason;
    if (seasonHint != null && seasons.includes(seasonHint)) return seasonHint;
    const main = seasons.find((s) => s > 0);
    return main ?? seasons[0] ?? 1;
  });

  // Retarget when targetSeason becomes available AFTER mount. The
  // useState initializer above only sees what's available at the
  // moment EpisodesPanel mounts — if the parent's meta-detail fetch
  // is still in flight when we mount, `videos` is empty and
  // `targetSeason` evaluates to null. Without this effect we'd land
  // on S1 by default and stay there even when the just-played
  // episode belongs to S2 (visible with cour-aggregated anime like
  // Frieren returning from S2E09).
  //
  // The ref gates "consume once" so a later user-driven season pick
  // doesn't get clobbered by a stale targetSeason value when
  // scrollToVideoId hasn't been cleared yet.
  const hasAppliedTargetSeasonRef = useRef(false);
  useEffect(() => {
    if (hasAppliedTargetSeasonRef.current) return;
    if (targetSeason == null) return;
    hasAppliedTargetSeasonRef.current = true;
    if (season !== targetSeason) setSeason(targetSeason);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetSeason]);

  // Same late-arrival retarget for the catalog-title season. Cold-cache
  // anime resolve `videos` 10-30 s after mount, so the initializer
  // above saw an empty `seasons` and couldn't honour the hint yet.
  // Yields to a resume / just-played target (those flow through
  // targetSeason) so "open Dorohedoro Season 2" still defers to "you
  // were watching S1E5" when both are present. Consume-once via the
  // ref so a later user season pick isn't clobbered.
  const hasAppliedSeasonHintRef = useRef(false);
  useEffect(() => {
    if (hasAppliedSeasonHintRef.current) return;
    if (hasAppliedTargetSeasonRef.current) return;
    if (targetSeason != null) return;
    if (seasonHint == null) return;
    if (!seasons.includes(seasonHint)) return;
    hasAppliedSeasonHintRef.current = true;
    setSeason((cur) => (cur === seasonHint ? cur : seasonHint));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seasonHint, seasons, targetSeason]);

  useEffect(() => {
    if (seasons.length === 0) return;
    if (!seasons.includes(season)) {
      const main = seasons.find((s) => s > 0);
      setSeason(main ?? seasons[0]);
    }
  }, [seasons, season]);

  // Notify the detail-page cast block of the active season so it can
  // swap to seasonCredits[season].cast. Decoupled via a CustomEvent
  // (rather than prop-drilled callback) because the cast block lives
  // in DetailView's left column while the season state lives down
  // here in EpisodesPanel — wiring a callback through UnifiedPanel's
  // many props for a single boolean dispatch is more churn than it's
  // worth.
  // (Dispatched below, after `arcMode`: the event also says whether the list
  // shows arcs, which the Details list's source line follows.)

  // ── Story arcs ────────────────────────────────────────────────────────────
  // An orthogonal axis to `season`: the panel shows EITHER the season list OR
  // the arc list. Arcs resolve async and are absent for most shows, so nothing
  // below may assume they exist.
  const [grouping, setGrouping] = useState<EpisodeGrouping>(() => loadArcMode(seriesId).mode);
  const [groupingId, setGroupingId] = useState<string | undefined>(
    () => loadArcMode(seriesId).groupingId,
  );
  const [openArcId, setOpenArcId] = useState<string | null>(null);
  const arcScrobbleConn = useScrobbleConnections();

  /**
   * Right-click on an arc tile: mark the WHOLE arc.
   *
   * An arc is 8 to 60 episodes, so every action here is a bulk one and the
   * gating matters: an option that would change nothing is omitted rather than
   * shown inert, the same rule the per-episode menu follows. Unaired episodes
   * are excluded from every positive mark, so marking a currently-airing arc
   * watched does not claim episodes that do not exist yet.
   */
  const openArcMenu = useCallback((arc: StoryArc, x: number, y: number) => {
    const inArc = videos.filter((v) => arc.episode_ids.includes(v.id));
    if (inArc.length === 0) return;
    const aired = inArc.filter(isVideoAired);
    const ids = inArc.map((v) => v.id);
    const airedIds = aired.map((v) => v.id);

    const targetFor = (v: VideoEntry): SkipTarget => ({
      id: v.id,
      parentId: seriesId,
      name: detail?.name ?? seriesId,
      mediaType: seriesMediaType,
      season: v.season,
      episode: v.episode,
      episodeTitle: v.title ?? null,
      poster: detail?.poster ?? null,
      background: detail?.background ?? null,
      anilistId: (v as { anilist_id?: number | null }).anilist_id ?? null,
      anilistEpisode: (v as { anilist_episode?: number | null }).anilist_episode ?? null,
    });

    const toast = (msg: string, tone?: "success" | "default") =>
      showFlyUpToast(`${msg} · ${arc.name}`, { x, y, tone: tone ?? "default" });

    type Item = Parameters<typeof openContextMenu>[2][number];
    const items: Item[] = [];

    if (airedIds.some((id) => getManualWatchedState(id) !== "watched")) {
      items.push({
        kind: "action", label: "Mark arc as watched", tone: "success",
        onClick: () => {
          setManualWatchedMany(airedIds, "watched");
          toast(`Marked ${airedIds.length} watched`, "success");
        },
      });
    }
    if (ids.some((id) => getManualWatchedState(id) === "watched")) {
      items.push({
        kind: "action", label: "Unmark arc as watched",
        onClick: () => {
          // Clears the skip annotation too, or an unmarked arc would keep
          // purple tags on episodes that are no longer marked at all.
          clearEpisodesSkipped(ids);
          setManualWatchedMany(ids, null);
          toast("Unmarked");
        },
      });
    }
    // Skipping an arc is almost always "skip the junk", so the DEFAULT action
    // is filler-only whenever the arc has any. Marking a whole arc skipped
    // stamps CANON episodes as deliberately-not-watched, which is destructive
    // and rarely what was meant: Bleach's Gotei 13 Invading Army is filler
    // except for its last episode, and TMDB's own arc title calls the fully
    // canon "The Past" arc filler, so an arc-wide skip taken on the strength of
    // that label would bury real episodes.
    //
    // The whole-arc action is kept, on the hover submenu, because a canon arc
    // someone genuinely wants to skip is a real case and a show with no filler
    // data at all has no other option. The house pattern is the same one the
    // episode row uses: click the parent for the safe action, hover it for the
    // wider variants.
    //
    // `mergedKindFlags` is the ONE predicate every filler-aware surface reads
    // (cloud signal first, then the VideoEntry flags), so this can never
    // disagree with the tags on the rows or with the arc tile's own label.
    const arcKinds = cloudSignal?.episode_kinds ?? [];
    const markable = aired.filter((v) => isSkipMarkable(v.id));
    // Recaps ride along with filler: both are the "skip to canon" set
    // everywhere else in Aura (`isFillerOrRecap`). They are counted separately
    // only so the label can name what it is actually about to mark, rather
    // than saying "filler" over a set that includes recaps.
    let recapsIncluded = false;
    const fillerMarkable = markable.filter((v) => {
      const { filler, recap } = mergedKindFlags(v, arcKinds);
      if (recap && !filler) recapsIncluded = true;
      return filler || recap;
    });
    const junkNoun = recapsIncluded ? "filler and recaps" : "filler";

    const runSkip = (list: VideoEntry[], noun: string) => {
      if (list.length === 0) return;
      void markEpisodesSkipped(list.map(targetFor), {
        userInitiated: true,
        autoScrobbleEnabled: arcScrobbleConn.autoScrobbleEnabled,
        scrobbleScope: arcScrobbleConn.scope,
        services: connectedServices(arcScrobbleConn),
      });
      toast(`Skipped ${list.length} ${noun}`, "success");
    };

    if (markable.length > 0) {
      // `isSkipMarkable`, not a local `!isSkipped`: it is the same predicate
      // `markEpisodesSkipped` writes with, so the count in the toast cannot
      // claim episodes the write skipped over. It also leaves hand-marked-
      // watched episodes alone, which is what keeps a later "Unmark arc as
      // skipped" from unwatching them.
      const wholeArcItem: Item = {
        kind: "action",
        label: `Skip the whole arc (${markable.length})`,
        tone: "skip",
        hint: "Marks every episode in this arc you have not already watched or skipped, canon included.",
        onClick: () => runSkip(markable, markable.length === 1 ? "episode" : "episodes"),
      };

      if (fillerMarkable.length > 0 && fillerMarkable.length < markable.length) {
        // Mixed arc: filler-only by default, whole arc one hover away.
        items.push({
          kind: "action",
          label: `Skip the ${junkNoun} (${fillerMarkable.length} of ${markable.length})`,
          tone: "skip",
          hint: "Marks only the skippable episodes in this arc, leaving the canon ones alone.",
          onClick: () => runSkip(fillerMarkable, junkNoun),
          submenu: [wholeArcItem],
        });
      } else {
        // Either the arc is entirely filler (both actions are the same set) or
        // it has none (nothing to narrow to), so one honest row is enough.
        items.push(
          fillerMarkable.length === markable.length
            ? {
                kind: "action",
                label: `Skip the ${junkNoun} (${markable.length})`,
                tone: "skip",
                hint: "Every episode in this arc is filler or recap, so this is the whole arc.",
                onClick: () => runSkip(markable, junkNoun),
              }
            : wholeArcItem,
        );
      }
    }
    if (ids.some((id) => isSkipped(id))) {
      items.push({
        // Neutral, exactly like "Unmark arc as watched" two rows up. All four
        // arc rows sit in one flat menu, so a purple unmark beside a purple
        // mark would read as the same action twice.
        kind: "action", label: "Unmark arc as skipped",
        onClick: () => { clearEpisodesSkipped(ids); toast("Unmarked"); },
      });
    }
    // NO "mark arc as planned". "Planned" is a TITLE-level concept everywhere
    // else in Aura: it IS queue membership, the Queue tab looks each planned id
    // up as a library record, and the media-key queue-advance fetches full meta
    // for it. Stamping an arc's EPISODE ids planned put 20 to 60 ids that can
    // never resolve into that queue, and because the states are exclusive it
    // also silently overwrote the watched marks on an arc the user had already
    // finished. The series-level equivalent the user actually wants is the
    // In Queue button in the actions row.
    if (items.length === 0) return;
    openContextMenu(x, y, items);
  }, [videos, seriesId, seriesMediaType, detail, arcScrobbleConn, cloudSignal]);
  const { arcs: arcResult, loading: arcsLoading } = useStoryArcs(detail ?? null, seriesId, groupingId);

  // Manga chapters (mangaChapters.ts). Per-episode data is fetched here
  // because this is where the episode list is on screen; arc ranges for the
  // grouping the arcs view holds. Both are no-ops for a show with no data.
  useEpisodeChapters(detail ?? null, seriesId);
  useArcChapterRanges(detail ?? null, seriesId, arcResult);
  const mangaState = useMangaState(seriesId);
  const mangaKnown = hasMangaData(mangaState);
  const arcChapterLabel = useCallback(
    (arc: StoryArc): string | null => {
      const r = arcResult ? arcChapterRange(arc, mangaState, isLastRealArc(arcResult, arc)) : null;
      return r ? `Ch. ${formatRange(r)}` : null;
    },
    [arcResult, mangaState],
  );
  /** An episode row's source hover text: the wiki's per-episode light-novel
   *  volume or manga chapters, else "anime original" for a filler, else the
   *  ARC's range (One Piece has no per-episode chapters, and an interpolated
   *  guess is never shown). */
  const chapterHintFor = useCallback(
    (v: VideoEntry): string => {
      const filler = mergedKindFlags(v, cloudSignal?.episode_kinds ?? []).filler;
      const own = episodeSourceHint(mangaState, v.id, filler);
      if (own) return own;
      if (!mangaKnown) return "";
      const pos = arcResult ? arcPositionOf(arcResult, v.id) : null;
      const r = pos && arcResult ? arcChapterRange(pos.arc, mangaState, isLastRealArc(arcResult, pos.arc)) : null;
      return pos && r ? `${stripArcKindSuffix(pos.arc.name)}: manga chapters ${formatRange(r)}.` : "";
    },
    [mangaKnown, mangaState, cloudSignal, arcResult],
  );

  // A remembered grouping always wins. Captured once at mount so the auto-default
  // below cannot fight a choice the user made in this same session.
  const storedGroupingIdRef = useRef(loadArcMode(seriesId).groupingId);

  // Default the grouping to Sagas (the first in display order) rather than to
  // whatever the backend scored highest. Only when the user has no remembered
  // choice, and only once they are actually in Arcs mode: a seasons-mode visitor
  // should not pay for a second TMDB round-trip they will never look at. The
  // refetch is skeletoned like any other grouping switch, and it settles after
  // one pass (the refetched result's grouping_id IS the preferred one).
  useEffect(() => {
    if (grouping !== "arcs") return;
    if (storedGroupingIdRef.current) return;
    if (!arcResult || arcResult.groupings.length < 2) return;
    const preferred = preferredGroupingId(arcResult.groupings);
    if (!preferred || preferred === arcResult.grouping_id) return;
    setGroupingId(preferred);
  }, [grouping, arcResult]);

  const arcAvailable = !!arcResult && arcResult.arcs.length > 0;
  // Guard every render path on availability, not just on the toggle: a user who
  // last left One Piece in Arcs mode must not get an empty panel when the TMDB
  // fetch fails or the key is missing.
  const arcMode = grouping === "arcs" && arcAvailable;
  // A revisit in SEASONS mode where a prior fetch knew this show has arcs, but
  // the 24 h result cache has since expired. Show the toggle right away in a
  // loading state so a long show like One Piece does not pop it in a few seconds
  // later. Distinct from `arcPending`, which only covers a remembered Arcs mode.
  const arcsLikelyPending =
    grouping === "seasons" && !arcAvailable && arcsLoading && arcsLikelyAvailable(seriesId);
  // First open (or a remembered Arcs mode) with nothing resolved yet: the TMDB
  // join is genuinely slow, so the panel owes the user a skeleton instead of
  // silently showing the season list.
  const arcPending = grouping === "arcs" && !arcAvailable && arcsLoading;
  // `arcs`: the list shows arcs (or their skeleton while they load), not this
  // season (the Details list's manga / light novel line then stays
  // series-level: arc tiles carry their own chapter ranges). Counting the
  // skeleton keeps a remembered Arcs open from flashing the season's line.
  const listShowsArcs = arcMode || arcPending;
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("aura:detail-season-changed", {
      detail: { season, arcs: listShowsArcs },
    }));
  }, [season, listShowsArcs]);
  const openArc = useMemo(
    () => (arcMode ? arcResult!.arcs.find((a) => a.id === openArcId) ?? null : null),
    [arcMode, arcResult, openArcId],
  );

  // Armed by a season pick, or by leaving Arcs for the season list, which reuses the
  // open arc's scroller. Consumed by the landing effect below the scroll effect.
  const seasonPickedRef = useRef(false);

  const switchGrouping = useCallback(
    (next: EpisodeGrouping) => {
      if (next === "seasons" && grouping === "arcs") seasonPickedRef.current = true;
      setGrouping(next);
      saveArcMode(seriesId, next, groupingId);
      // Entering Arcs mode: land the user on the arc holding the episode they
      // were about to resume, rather than dumping them at arc 1 of 55.
      if (next === "arcs" && arcResult) {
        const anchor = resolvedScrollId ?? activeVideo?.id ?? null;
        setOpenArcId(anchor ? arcPositionOf(arcResult, anchor)?.arc.id ?? null : null);
      }
    },
    [seriesId, grouping, groupingId, arcResult, resolvedScrollId, activeVideo?.id],
  );

  const switchArcGrouping = useCallback(
    (id: string) => {
      setGroupingId(id);
      setOpenArcId(null);
      saveArcMode(seriesId, "arcs", id);
      // An explicit pick becomes the remembered choice immediately, so the
      // Sagas-default effect above stops considering this series (it must not
      // yank the user back off a grouping they just chose).
      storedGroupingIdRef.current = id;
    },
    [seriesId],
  );

  // Seasons mode auto-selects the season holding the resume / deep-linked
  // episode. Arcs mode has to do the same, or a user whose remembered mode is
  // Arcs lands on the arc GRID and their resume row is nowhere on screen (the
  // scroll-to-episode effect below then hunts a row that is not rendered, and
  // a notification deep-link silently goes nowhere).
  //
  // Consume-once, like the season hint: it must not yank the user back to the
  // resume arc every time they navigate back out to the arc list.
  const hasAppliedArcAnchorRef = useRef(false);
  useEffect(() => {
    if (!arcMode || !arcResult || hasAppliedArcAnchorRef.current) return;
    if (arcResultIsInterim(arcResult, groupingId)) return;
    const anchorId = highlightVideoId ?? resolvedScrollId ?? activeVideo?.id ?? null;
    if (!anchorId) return;
    const pos = arcPositionOf(arcResult, anchorId);
    if (!pos) return;
    hasAppliedArcAnchorRef.current = true;
    setOpenArcId(pos.arc.id);
  }, [arcMode, arcResult, groupingId, highlightVideoId, resolvedScrollId, activeVideo?.id]);

  const inSeason = useMemo(() => {
    const list = seasons.length === 0
      ? [...videos]
      : videos.filter((v) => (v.season ?? 0) === season);
    list.sort((a, b) => (a.episode ?? 0) - (b.episode ?? 0));
    return list;
  }, [videos, season, seasons.length]);

  /** The episodes of the open arc, in ARC order (not season order): a
   *  cross-season arc renders as one flat list and the season boundary is
   *  invisible. Ids the addon no longer lists are dropped rather than rendered
   *  as holes. */
  const inArc = useMemo(() => {
    if (!openArc) return [];
    const byId = new Map(videos.map((v) => [v.id, v]));
    return openArc.episode_ids
      .map((id) => byId.get(id))
      .filter((v): v is VideoEntry => !!v);
  }, [openArc, videos]);

  /** Whole-series absolute episode numbers, so an arc's rows label with the same
   *  absolute count as the arc card's `E101-E208` range (a cross-season arc's
   *  per-season numbers would otherwise jump around and contradict it). Only used
   *  in arc mode; cheap enough to always compute. */
  const absoluteById = useMemo(() => absoluteEpisodeMap(videos), [videos]);

  /** Whichever list is actually on screen. Used for the row context menu's
   *  bulk "mark this and above/below" actions, which operate on the visible
   *  list. */
  const visibleEpisodes = arcMode ? (openArc ? inArc : []) : inSeason;

  // Filler / recap counts for the SELECTED season only (shown on hover of the
  // season episode-count chip), same source as the show-wide header totals.
  const { filler: seasonFiller, recap: seasonRecap, canon: seasonCanon } = useMemo(
    () => countFillerRecap(inSeason, cloudSignal?.episode_kinds ?? []),
    [inSeason, cloudSignal],
  );
  // Same breakdown, scoped to the open arc. Routed through the SAME helper so
  // the arc chip can never disagree with the badges on its own rows.
  const { filler: arcFiller, recap: arcRecap, canon: arcCanon } = useMemo(
    () => countFillerRecap(inArc, cloudSignal?.episode_kinds ?? []),
    [inArc, cloudSignal],
  );
  // The selected season's chapters are shown in Details > Source material
  // (DetailFacts); the old "Ch. N-M" chip beside the season picker clipped the
  // header on a long season name and is gone (2026-12-06).
  const openArcChapters = openArc ? arcChapterLabel(openArc) : null;
  // Only anime with any filler/recap get the hover breakdown; live-action shows
  // (zero of both show-wide) render the plain chip with no tooltip.
  const showHasFillerRecap = fillerCount > 0 || recapCount > 0;

  // The single next-to-air episode across ALL seasons (not just the one
  // displayed) — its row gets the live countdown chip. Recomputed only
  // when the video list changes; no per-second tick here (the chip owns
  // its own tick) so the list never re-renders on the clock.
  const availableVersion = useAvailableEarlyVersion();
  const nextAiringId = useMemo(
    () => nextAiringEpisode(videos)?.id ?? null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [videos, availableVersion],
  );

  // Scroll the requested video to the top of the list once it's
  // present in the DOM. We retry on a short tick because `videos` may
  // be empty on first mount (meta hasn't resolved yet) and the row
  // appears a moment later.
  const listRef = useRef<HTMLDivElement>(null);
  const epDroplet = useListDroplet<HTMLDivElement>(".aura-ep-row");
  // One stable pick handler for every (memoized) EpisodeRow: the parent's
  // `onPick` is a fresh closure each render, which would defeat the memo.
  // The click always reaches the latest one through the ref.
  const onPickRef = useRef(onPick);
  useLayoutEffect(() => { onPickRef.current = onPick; });
  const pickEpisode = useCallback((v: VideoEntry) => onPickRef.current(v), []);
  useEffect(() => {
    // Prefer the resolved id (handles stale-shape library entries via
    // the tuple / absolute fallback in resolveResumeEpisode). Falls
    // back to scrollToVideoId when no resolution is available — that
    // path is unlikely to find a row, but it preserves the original
    // behavior for current-shape ids the helper hasn't yet resolved
    // (e.g. before `videos` arrived).
    const targetId = resolvedScrollId ?? scrollToVideoId;
    if (!targetId) return;
    const list = listRef.current;
    if (!list) return;
    let done = false;
    const tryScroll = () => {
      if (done) return true;
      const row = list.querySelector<HTMLElement>(
        `[data-episode-id="${CSS.escape(targetId)}"]`,
      );
      if (!row) return false;
      // scrollTop math: anchor the row to the top of the scroll viewport.
      // If the row is past the natural bottom (last episode), the
      // scroll value clamps and the row stays highlighted — exactly the
      // "if can't scroll any further, keep highlighted" fallback the
      // user asked for.
      list.scrollTop = rowOffsetIn(list, row);
      done = true;
      // Tell the parent we honoured the hint so it can clear it. We
      // schedule the callback in a microtask to avoid setting parent
      // state synchronously inside our own effect (React would warn).
      Promise.resolve().then(() => onScrollHandled?.());
      return true;
    };
    // Allow one paint cycle for the rows to mount, then start polling
    // every 80 ms in case meta is still streaming. Bounded at 3 s so a
    // missing-episode case doesn't leak the timer.
    const raf = requestAnimationFrame(() => { tryScroll(); });
    const interval = setInterval(() => {
      if (tryScroll()) clearInterval(interval);
    }, 80);
    const stop = setTimeout(() => clearInterval(interval), 3000);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(interval);
      clearTimeout(stop);
    };
    // `visibleEpisodes.length` + `openArcId`, not `inSeason.length`: in Arcs mode
    // the rendered list is the open arc, so the retry has to re-arm when the arc
    // changes or the row it is hunting is never in the DOM. `arcPending` for the same
    // reason: arcs that resolve to nothing mount the season list with no other dep moved.
  }, [scrollToVideoId, resolvedScrollId, season, openArcId, visibleEpisodes.length, arcPending, onScrollHandled]);

  // Seasons and an open arc swap their rows inside the same scroller, which would
  // otherwise keep its scrollTop. Layout effects, so the old offset never paints.
  // A resume target still wins: the effect above scrolls in a rAF, after these.
  const libraryById = useLibraryMap();
  const landList = (episodes: VideoEntry[], pinnedId?: string | null) => {
    const list = listRef.current;
    if (!list) return;
    const target = pinnedId && episodes.some((v) => v.id === pinnedId)
      ? pinnedId
      // A skipped episode is stored as a watched mark, but it is not where the
    // user got to: "Skip the filler" at E110 marks every filler through E220.
      : seasonScrollAnchor(episodes, (id) => isEpisodeWatched(libraryById, id) && !isSkipped(id));
    const row = target
      ? list.querySelector<HTMLElement>(`[data-episode-id="${CSS.escape(target)}"]`)
      : null;
    list.scrollTop = row ? rowOffsetIn(list, row) : 0;
  };

  // A season lands only on a pick or on leaving Arcs: the ones Aura selects itself come
  // with a resume target or open at the top already.
  const pickSeason = (next: number) => {
    if (next !== season) seasonPickedRef.current = true;
    setSeason(next);
  };
  useLayoutEffect(() => {
    if (!seasonPickedRef.current || arcMode) return;
    seasonPickedRef.current = false;
    // A notification's ringed row outranks the latest watched one here too.
    landList(inSeason, highlightId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [season, inSeason, grouping, arcMode, libraryById]);

  // Once per opening of an arc, so a refreshed library or arc result does not move a
  // list the user is reading. A notification's ringed row outranks the latest watched:
  // it is why this arc opened.
  const landedArcRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!openArc) { landedArcRef.current = null; return; }
    if (inArc.length === 0 || landedArcRef.current === openArc.id) return;
    landedArcRef.current = openArc.id;
    landList(inArc, highlightId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openArc, inArc, highlightId, libraryById]);

  return (
    <>
      <PanelHeader
        title="Episodes"
        right={(
          <div className="flex items-center gap-2.5">
            {/* Only offered when the show genuinely has arcs. Most of the
                library will never see this control. While arcs are still
                resolving (a remembered Arcs mode, or a known-arcs revisit whose
                cache expired) it shows in a loading state rather than popping in. */}
            {(arcAvailable || arcPending || arcsLikelyPending) && (
              <GroupingToggle
                mode={grouping}
                onChange={switchGrouping}
                loading={!arcAvailable}
              />
            )}
            <EpisodeCountChip
              label={`${videos.length} total`}
              showBreakdown={showHasFillerRecap}
              canon={canonCount}
              filler={fillerCount}
              recap={recapCount}
            />
          </div>
        )}
      />
      <div className="pl-5 pr-4 py-3 flex-1 min-h-0 flex flex-col">
        {videos.length === 0 && metaLoading ? (
          // Cold-cache meta fetch in flight. AIOMetadata's cour-
          // aggregated walker can take 10-30 s on 1000+ ep shows
          // (One Piece, Naruto, Detective Conan) because it has to
          // hit each cour's kitsu-anime-* cache and merge. Surface
          // an animated skeleton so the user knows the page is
          // still loading instead of being broken — previously
          // this rendered "No episode list returned by the addon"
          // which was misleading.
          <div className="space-y-3" aria-label="Loading episodes" role="status">
            <div className="h-px bg-gradient-to-r from-transparent via-ln-accent/55 to-transparent animate-pulse" />
            <p className="text-white/55 text-[12px] italic">
              Loading episodes: this can take a moment for long-running anime.
            </p>
            {/* Row-shaped skeleton placeholders. 5 rows is enough to
                signal "list is coming" without dominating the panel,
                and the pulse keeps the eye engaged so the wait
                doesn't feel hung. */}
            {[0, 1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="flex items-stretch gap-4 px-3 py-3.5 rounded-xl"
              >
                <div
                  className="w-40 rounded-md bg-white/8 animate-pulse"
                  style={{ aspectRatio: "16 / 9" }}
                />
                <div className="flex-1 min-w-0 flex flex-col justify-center gap-2">
                  <div className="h-3 w-20 rounded bg-white/8 animate-pulse" />
                  <div className="h-4 w-3/4 rounded bg-white/8 animate-pulse" />
                </div>
              </div>
            ))}
          </div>
        ) : videos.length === 0 ? (
          <p className="text-white/50 text-[13px] italic">
            No episode list returned by the addon.
          </p>
        ) : arcPending ? (
          // Arcs asked for, none resolved yet. The TMDB episode-group fetch plus
          // the sequence-alignment join takes a visible beat on a 1000-episode
          // show, and an empty panel read as "nothing happened".
          <div className="flex-1 min-h-0 overflow-y-auto px-1 pt-1 pb-4 space-y-3">
            <div className="h-px bg-gradient-to-r from-transparent via-ln-accent/55 to-transparent animate-pulse" />
            <p className="text-white/55 text-[12px] italic">Loading story arcs…</p>
            <ArcGridSkeleton />
          </div>
        ) : arcMode && !openArc ? (
          // Arc picker. Scrolls on its own so a 55-arc show (One Piece) behaves
          // like the episode list does. `loading` covers a grouping SWITCH: the
          // grid keeps its header (so the newly selected segment lights up at
          // once) and swaps its tiles for skeletons while the refetch runs.
          <div
            className="flex-1 min-h-0 overflow-y-auto px-1 pt-1 pb-4"
            style={{ scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.08) transparent" }}
          >
            <ArcGrid
              result={arcResult!}
              seriesId={seriesId}
              videos={videos}
              cloudKinds={cloudSignal?.episode_kinds ?? []}
              loading={arcsLoading}
              activeGroupingId={groupingId ?? arcResult!.grouping_id}
              onSelect={(arc) => setOpenArcId(arc.id)}
              onGroupingChange={switchArcGrouping}
              onArcContextMenu={openArcMenu}
              chapterLabelFor={arcChapterLabel}
            />
          </div>
        ) : (
          <>
            {/* Arc breadcrumb, replacing the season dropdown while an arc is
                open. The arc's years and manga chapters sit on their own
                centred line under the name and count, always (a long arc name
                pushed them past the panel's edge when they shared the row);
                the name truncates before the count chip gives way. */}
            {arcMode && openArc && (() => {
              const years = arcYearRange(openArc);
              return (
                <div className="flex flex-col items-center gap-1.5 mb-4 px-3 min-w-0">
                  <div className="flex items-center justify-center gap-3.5 max-w-full min-w-0">
                    <button
                      type="button"
                      onClick={() => setOpenArcId(null)}
                      title={openArc.name}
                      className="aura-glass-flat aura-glass-press flex items-center gap-1.5 px-3 h-7 min-w-0 rounded-[10px]
                                 text-[12px] font-medium text-white/80 hover:text-white"
                    >
                      <span aria-hidden>&larr;</span>
                      <span className="truncate min-w-0 max-w-[22rem]">{openArc.name}</span>
                    </button>
                    <div className="shrink-0">
                      <EpisodeCountChip
                        label={`${inArc.length} ${inArc.length === 1 ? "ep" : "eps"}`}
                        showBreakdown={showHasFillerRecap}
                        canon={arcCanon}
                        filler={arcFiller}
                        recap={arcRecap}
                        scope="this arc"
                      />
                    </div>
                  </div>
                  {(years || openArcChapters) && (
                    <div className="flex items-center gap-2 text-[12px] text-white/40 whitespace-nowrap">
                      {years && <span>{years}</span>}
                      {years && openArcChapters && <span aria-hidden className="text-white/20">&middot;</span>}
                      {openArcChapters && (
                        <span className="font-mono tabular-nums" title="Manga chapters this arc adapts">
                          {openArcChapters}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Season dropdown + per-season episode count, centred as a
                group with a clear gap between them. The count is a standout
                accent chip (matching the absolute-total chip in the header)
                so the selected season's length reads at a glance. The
                dropdown truncates (min-w-0 in SeasonSelect) rather than
                shoving the chip on a narrow panel. */}
            {!arcMode && seasons.length > 1 && (
              <div className="flex items-center justify-center gap-3.5 mb-4">
                <SeasonSelect
                  seasons={seasons}
                  value={season}
                  onChange={pickSeason}
                  names={seasonNames}
                />
                <EpisodeCountChip
                  label={`${inSeason.length} ${inSeason.length === 1 ? "ep" : "eps"}`}
                  showBreakdown={showHasFillerRecap}
                  canon={seasonCanon}
                  filler={seasonFiller}
                  recap={seasonRecap}
                  scope="this season"
                />
              </div>
            )}

            {/* Episode list: content rows under ONE shared hover droplet
                (Liquid; Frosted rows keep their own fill). A flex column,
                not space-y: the droplet is the first child, and space-y
                would push a margin onto the first row. `relative` so the
                droplet scrolls with the rows. No title containment here:
                measured 2026-12-04 (frontend-ui.md "Containment"). */}
            <div
              ref={listRef}
              {...epDroplet.listProps}
              className={`relative flex-1 min-h-0 overflow-y-auto px-3 pt-3 pb-4 flex flex-col gap-1.5`}
              style={{ scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.12) transparent" }}
            >
              <span ref={epDroplet.ref} aria-hidden className="aura-glass-hl aura-detail-hl" style={{ left: 12, right: 12 }} />
              {visibleEpisodes.map((v) => (
                <div key={v.id} data-episode-id={v.id}
                     className={`aura-ep-item${activeVideo?.id === v.id ? " is-sel" : ""}`}>
                  <EpisodeRow
                    video={v}
                    seriesId={seriesId}
                    seriesMediaType={seriesMediaType}
                    isActive={activeVideo?.id === v.id}
                    onPick={pickEpisode}
                    seasonVideos={visibleEpisodes}
                    groupLabel={arcMode ? "arc" : "season"}
                    absoluteNumber={arcMode ? absoluteById.get(v.id) ?? null : null}
                    absoluteTag={arcMode ? "" : absoluteEpisodeHint(seriesId, v.episode, absoluteById.get(v.id)) ?? ""}
                    chapterHint={chapterHintFor(v)}
                    isNextAiring={v.id === nextAiringId}
                    isDeepLinked={v.id === highlightId}
                    seriesArt={seriesArt}
                    seriesName={detail?.name ?? null}
                  />
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// StreamsPanel — full-info stream list with parsed chips. ~30% bigger than 5.6.
// ---------------------------------------------------------------------------

// AIOStreams' internal cap before it returns whatever it has accumulated:
//   • movies / anime movies   →  7 s
//   • series / anime series   → 12 s
// We mirror those so the loader's brightness ramp finishes right when
// streams should land, regardless of media type.
const CAP_MOVIE_SECONDS  = 7;
const CAP_SERIES_SECONDS = 12;

// ---------------------------------------------------------------------------
// AIOStreams metadata UI — floating status icons + empty-state message list.
//
// AIOStreams returns four optional arrays alongside `streams` (errors,
// warnings, info, statistics). When streams DO exist we render up to four
// small floating icons anchored at the panel's outside top-left edge —
// hovering one reveals the relevant messages in a glass tooltip. When
// streams.length === 0 the messages take over the panel's empty-state body
// so the user sees WHY the list is empty.
// ---------------------------------------------------------------------------

type MessageKind = "error" | "warning" | "info" | "stats";

interface MessageKindStyle {
  /** Tailwind classes for the floating icon button. */
  iconBtn: string;
  /** Tailwind classes for the inline empty-state badge. */
  inlineBg: string;
  inlineFg: string;
  inlineBorder: string;
  /** Human label for accessibility / tooltip header. */
  label: string;
}

const KIND_STYLES: Record<MessageKind, MessageKindStyle> = {
  error: {
    iconBtn:      "bg-red-500/25 border-red-400/55 text-red-200 shadow-[0_0_12px_rgba(248,113,113,0.35)]",
    inlineBg:     "bg-red-500/12",
    inlineFg:     "text-red-200",
    inlineBorder: "border-red-400/35",
    label:        "Error",
  },
  // The "warning" bucket on AIOStreams is overwhelmingly used for
  // filter / hidden-stream notices ("X streams hidden by your filter
  // settings"), not actual warnings — render it as a filter affordance
  // (magnifying glass + indigo) so users read it as informational
  // filtering metadata rather than as something needing attention.
  warning: {
    iconBtn:      "bg-indigo-500/25 border-indigo-300/55 text-indigo-100 shadow-[0_0_12px_rgba(129,140,248,0.35)]",
    inlineBg:     "bg-indigo-500/12",
    inlineFg:     "text-indigo-200",
    inlineBorder: "border-indigo-400/35",
    label:        "Filter",
  },
  info: {
    iconBtn:      "bg-sky-500/25 border-sky-300/55 text-sky-100 shadow-[0_0_12px_rgba(56,189,248,0.30)]",
    inlineBg:     "bg-sky-500/12",
    inlineFg:     "text-sky-200",
    inlineBorder: "border-sky-400/35",
    label:        "Info",
  },
  stats: {
    iconBtn:      "bg-white/12 border-white/30 text-white/85",
    inlineBg:     "bg-white/8",
    inlineFg:     "text-white/80",
    inlineBorder: "border-white/20",
    label:        "Stats",
  },
};

/** Heroicons-ish set, drawn inline so we don't pull a new dep. All sized
 *  16×16, currentColor — colour comes from the parent button. */
const ICONS: Record<MessageKind, ReactElement> = {
  error: (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
      <path d="M10 2a8 8 0 100 16 8 8 0 000-16zm.75 4.25a.75.75 0 00-1.5 0v4.5a.75.75 0 001.5 0v-4.5zM10 15a1 1 0 100-2 1 1 0 000 2z" />
    </svg>
  ),
  warning: (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
      <path fillRule="evenodd" clipRule="evenodd" d="M9 3.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM2 9a7 7 0 1112.452 4.391l3.328 3.329a.75.75 0 11-1.06 1.06l-3.329-3.328A7 7 0 012 9z" />
    </svg>
  ),
  info: (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
      <path d="M10 2a8 8 0 100 16 8 8 0 000-16zm0 5a1 1 0 110-2 1 1 0 010 2zm.75 2.5a.75.75 0 00-1.5 0v4.5a.75.75 0 001.5 0V9.5z" />
    </svg>
  ),
  stats: (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
      <path d="M3 3.5A1.5 1.5 0 014.5 2h11A1.5 1.5 0 0117 3.5v13a1.5 1.5 0 01-1.5 1.5h-11A1.5 1.5 0 013 16.5v-13zM6 14a.75.75 0 001.5 0V9a.75.75 0 00-1.5 0v5zm3.25.75A.75.75 0 0010 14V6a.75.75 0 00-1.5 0v8a.75.75 0 00.75.75zM12 14a.75.75 0 001.5 0v-3a.75.75 0 00-1.5 0v3z" />
    </svg>
  ),
};

const KIND_ORDER: MessageKind[] = ["error", "warning", "info", "stats"];

/** Floating cluster of 1–4 status icons anchored OUTSIDE the panel's top-left
 *  corner. Each icon corresponds to a non-empty message kind and reveals the
 *  relevant rows in a hover tooltip. */
/** When AIOStreams returns a "Digital Release Filter" notice (no digital
 *  release available yet), the other notices (errors / stats / etc.) are just
 *  noise — keep ONLY the Digital-Release-Filter message(s). */
function suppressNoisyNotices(metadata: StreamMetadata): StreamMetadata {
  // By AIOStreams' code; an older AIOStreams without one, by its wording.
  const isDrf = (m: StreamMessage) => isDigitalReleaseFilterNotice(m);
  const all = [...metadata.errors, ...metadata.warnings, ...metadata.info, ...metadata.stats];
  if (!all.some(isDrf)) return metadata;
  const keep = (rows: StreamMessage[]) => rows.filter(isDrf);
  return {
    ...metadata,
    errors:   keep(metadata.errors),
    warnings: keep(metadata.warnings),
    info:     keep(metadata.info),
    stats:    keep(metadata.stats),
  };
}

function StreamMetaBadges({
  metadata,
  anchorRef,
  entered,
  closing,
}: {
  metadata: StreamMetadata;
  anchorRef: React.RefObject<HTMLElement | null>;
  /** True once DetailView's entrance transform has settled. Measuring
   *  the anchor before that captures the mid-animation (scaled toward
   *  centre) rect; on a cached re-entry the badges mount DURING that
   *  transition, so without this gate the cluster freezes near screen
   *  centre and never recovers (a parent transform doesn't resize the
   *  aside, so the ResizeObserver below never re-fires). */
  entered: boolean;
  /** True while the detail page fades out. The cluster is portalled to
   *  document.body, outside the fading root, so it fades on its own. */
  closing: boolean;
}) {
  // Position relative to the streams-panel aside. Recomputed on resize
  // and on scroll bubbling (capture phase, so any ancestor scroll counts).
  // Bottom-left anchored in the GUTTER between the two panels: the gutter is
  // the left section's 48 px right padding plus the aside's 12 px left
  // padding, so 38 px left of the aside's edge centres a 40 px badge in it,
  // about 10 px clear of each glass panel (round 11: at 48 px it sat on the
  // info panel's rounded corner and rim). Floating 16 px above the panel's
  // bottom edge so the cluster grows upward without colliding with the
  // title/header band.
  const [pos, setPos] = useState<{ left: number; bottom: number; ready: boolean }>({
    left: 0, bottom: 0, ready: false,
  });

  const reposition = useCallback(() => {
    const el = anchorRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      left:   r.left - 38,
      bottom: window.innerHeight - r.bottom + 16,
      ready:  true,
    });
  }, [anchorRef]);

  useLayoutEffect(() => {
    // Don't anchor while the entrance transform is still running — the
    // measured rect would be the animating (centre-scaled) one, and
    // nothing re-fires once it settles (a parent transform doesn't
    // change the aside's border-box, so the ResizeObserver below stays
    // silent). `entered` flips after the root transform's transitionend
    // (or the fallback timeout in DetailViewBody).
    if (!entered) return;
    reposition();
    // The entrance transform can still be settling when `entered` flips via the
    // 480 ms fallback timeout (no transitionend fired) — the aside's rect is then
    // the centre-scaled one, and nothing re-measures afterward (a ResizeObserver
    // doesn't fire on an ancestor transform). Re-measure on a short cascade so the
    // FINAL position lands post-settle and the cluster can't freeze mid-screen.
    const raf = requestAnimationFrame(reposition);
    const t1 = setTimeout(reposition, 220);
    const t2 = setTimeout(reposition, 520);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    // ResizeObserver — covers panel resizes that don't fire window resize
    // (e.g. layout shifts as detail content loads).
    const el = anchorRef.current;
    const ro = el ? new ResizeObserver(reposition) : null;
    if (ro && el) ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t1);
      clearTimeout(t2);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      ro?.disconnect();
    };
  }, [entered, reposition, anchorRef]);

  const md = suppressNoisyNotices(metadata);
  const allBuckets: { kind: MessageKind; rows: StreamMessage[] }[] = [
    { kind: "error",   rows: md.errors   },
    { kind: "warning", rows: md.warnings },
    { kind: "info",    rows: md.info     },
    { kind: "stats",   rows: md.stats    },
  ];
  const buckets = allBuckets.filter((b) => b.rows.length > 0);

  if (buckets.length === 0) return null;

  return createPortal(
    <div
      className="fixed z-[290] pointer-events-auto flex flex-col gap-1.5"
      role="status"
      aria-label="Addon status messages"
      style={{
        left:    pos.left,
        bottom:  pos.bottom,
        opacity: pos.ready && !closing ? 1 : 0,
        transition: "opacity 180ms ease-in",
        // The class keeps pointer-events-auto; this wins while leaving.
        pointerEvents: closing ? "none" : undefined,
      }}
    >
      {buckets.map(({ kind, rows }) => (
        <StreamMetaBadge key={kind} kind={kind} rows={rows} closing={closing} />
      ))}
    </div>,
    document.body,
  );
}

function StreamMetaBadge({ kind, rows, closing }: { kind: MessageKind; rows: StreamMessage[]; closing: boolean }) {
  const style = KIND_STYLES[kind];
  const btnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = () => {
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
  };
  const scheduleClose = () => {
    cancelClose();
    // Small delay so the cursor can travel from the badge across the
    // gap into the popover without dismissing it.
    closeTimer.current = setTimeout(() => setOpen(false), 140);
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label={`${rows.length} ${style.label.toLowerCase()}${rows.length === 1 ? "" : "s"} from addons`}
        aria-expanded={open}
        onMouseEnter={() => { cancelClose(); setOpen(true); }}
        onMouseLeave={scheduleClose}
        onFocus={() => { cancelClose(); setOpen(true); }}
        onBlur={scheduleClose}
        // Disable the parent <button> click — we don't want the badge to
        // bubble up as a "play stream" trigger if it's ever nested.
        onClick={(e) => e.stopPropagation()}
        // Real frost on the key art (0 to 4 of them, bounded); the kind's
        // colour rides the glyph and the count only. glass-detail.css.
        data-glass-light="rim"
        className={`aura-frost aura-notice-badge is-${kind} flex items-center gap-1 px-1.5 py-1 rounded-full
                    focus:outline-none`}
      >
        {ICONS[kind]}
        <span className="text-[10px] font-mono font-bold leading-none pr-0.5 tabular-nums">
          {rows.length}
        </span>
      </button>
      {/* The popover portals to document.body on its own (not inside the
          badge cluster), so it would outlive the page's exit fade: drop it
          as soon as the page starts leaving. */}
      {open && !closing && (
        <NoticePopover
          anchorRef={btnRef}
          kind={kind}
          rows={rows}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// NoticePopover — portal-based, fixed-position popover for an AIOStreams
// notice icon. Anchors to the LEFT of the trigger by default (stays in the
// gutter, doesn't intersect the streams list). Falls back to RIGHT if there
// isn't room on the left. Position is recomputed on scroll/resize.
//
// Why portal: the trigger lives inside an <aside> with overflowY:hidden and
// inside parents with CSS mask gradients (UnifiedPanel) that historically
// clipped the inline popover. Rendering into document.body escapes ALL of
// that — the popover is laid out in viewport coordinates and can't be cut
// off by ancestor overflow.
//
// Why pointer-events-auto + onWheel.stopPropagation: the user wanted scroll
// inside the popover to take priority when they're hovering it, rather than
// the underlying streams list scrolling under it. `overscroll-behavior:
// contain` keeps the inner scroll from chaining out once the inner content
// reaches its bounds.
// ---------------------------------------------------------------------------

interface NoticePopoverProps {
  anchorRef: React.RefObject<HTMLElement | null>;
  kind: MessageKind;
  rows: StreamMessage[];
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}

function NoticePopover({ anchorRef, kind, rows, onMouseEnter, onMouseLeave }: NoticePopoverProps) {
  const popRef = useRef<HTMLDivElement>(null);
  const style = KIND_STYLES[kind];
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0, top: 0, ready: false,
  });

  const reposition = useCallback(() => {
    const anchor = anchorRef.current;
    const pop = popRef.current;
    if (!anchor || !pop) return;
    const a  = anchor.getBoundingClientRect();
    const r  = pop.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const GAP = 8;
    const PAD = 8;

    // Prefer LEFT of the anchor.
    let left = a.left - r.width - GAP;
    // Flip to RIGHT if there isn't room on the left.
    if (left < PAD) left = a.right + GAP;
    // Clamp horizontally if even the right side overflows.
    if (left + r.width + PAD > vw) left = Math.max(PAD, vw - r.width - PAD);

    // Vertically: align top with the anchor; clamp to viewport.
    let top = a.top;
    if (top + r.height + PAD > vh) top = vh - r.height - PAD;
    if (top < PAD) top = PAD;

    setPos({ left, top, ready: true });
  }, [anchorRef]);

  useLayoutEffect(() => { reposition(); }, [reposition, rows.length]);

  useEffect(() => {
    const onResize = () => reposition();
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
    };
  }, [reposition]);

  return createPortal(
    <div
      ref={popRef}
      role="tooltip"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      // Stop wheel events from chaining to the streams panel beneath.
      onWheel={(e) => e.stopPropagation()}
      className="aura-float-glass fixed z-[300] pointer-events-auto
                 w-[340px] max-w-[80vw] max-h-[60vh] overflow-y-auto
                 p-3 rounded-lg
                 transition-opacity duration-150 ease-out"
      style={{
        left: pos.left,
        top:  pos.top,
        opacity: pos.ready ? 1 : 0,
        // overscroll-behavior keeps inner-scroll bounce from chaining to
        // the parent scroll container when the user's wheel hits a bound.
        overscrollBehavior: "contain",
        scrollbarWidth: "thin",
        scrollbarColor: "rgba(255,255,255,0.18) transparent",
      }}
    >
      <p className="text-white/55 text-[10px] font-mono font-semibold uppercase tracking-[0.18em] mb-2">
        {style.label} · {rows.length}
      </p>
      <div className="flex flex-col gap-2">
        {rows.map((m, i) => (
          <StreamMessageRow key={`${kind}-${i}`} message={m} kind={kind} />
        ))}
      </div>
    </div>,
    document.body,
  );
}

/** Single message row — used in BOTH the floating tooltip and the panel
 *  empty state. Renders title (bold) + description with addon attribution. */
function StreamMessageRow({ message, kind }: { message: StreamMessage; kind: MessageKind }) {
  const style = KIND_STYLES[kind];
  return (
    <div
      className={`px-2.5 py-2 rounded-md border ${style.inlineBg} ${style.inlineBorder} ${style.inlineFg}`}
    >
      {message.title && (
        <p className="text-[12px] font-semibold leading-tight mb-0.5 break-words">
          {message.title}
        </p>
      )}
      {message.description && (
        <p className="text-[11.5px] leading-snug break-words selectable opacity-95">
          {message.description}
        </p>
      )}
      {message.addon_name && (
        <p className="text-white/45 text-[10px] font-mono uppercase tracking-[0.15em] mt-1">
          {message.addon_name}
        </p>
      )}
    </div>
  );
}

/** Empty-state body for the streams panel. Renders every message grouped by
 *  kind with a section header per group. Used when streams.length === 0 but
 *  AIOStreams returned status messages — replaces the "No streams found"
 *  fallback. */
function StreamMessagesEmptyState({ metadata }: { metadata: StreamMetadata }) {
  const md = suppressNoisyNotices(metadata);
  const allGroups: { kind: MessageKind; rows: StreamMessage[] }[] = [
    { kind: "error",   rows: md.errors   },
    { kind: "warning", rows: md.warnings },
    { kind: "info",    rows: md.info     },
    { kind: "stats",   rows: md.stats    },
  ];
  const groups = allGroups.filter((g) => g.rows.length > 0);

  // Stable order: errors first (most actionable) → warnings → info → stats.
  groups.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));

  return (
    <div className="px-2 py-3 flex flex-col gap-3" role="region" aria-label="Addon status messages">
      <p className="text-white/60 text-[13px] italic px-2">
        No streams found, but your addons returned messages:
      </p>
      {groups.map(({ kind, rows }) => (
        <div key={kind} className="flex flex-col gap-1.5 px-1">
          <div className="flex items-center gap-2 px-1">
            <span className={`flex items-center justify-center w-5 h-5 rounded-full
                              ${KIND_STYLES[kind].iconBtn} border`}>
              {ICONS[kind]}
            </span>
            <p className="text-white/55 text-[11px] font-mono font-semibold tracking-[0.18em] uppercase">
              {KIND_STYLES[kind].label}
            </p>
            <span className="text-white/35 text-[11px] font-mono">{rows.length}</span>
          </div>
          <div className="flex flex-col gap-1.5">
            {rows.map((m, i) => (
              <StreamMessageRow key={`${kind}-${i}`} message={m} kind={kind} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** localStorage flag — the non-TamTaro format hint shows once, then is
 *  dismissed for good (the cog stays available for toggling either way). */
const STREAM_FORMAT_HINT_KEY = "aura:stream-format-hint-dismissed";

function StreamsPanel({
  isEpisodic, activeVideo, streams, streamMeta, loading, earlyNote, groups, partyStreamKey, onBack, onPlay, refreshingKey, addons, addonsPending, onLeave, menuCtx, absoluteTag,
}: {
  isEpisodic: boolean;
  activeVideo: VideoEntry | null;
  streams: StreamEntry[];
  streamMeta: StreamMetadata;
  loading: boolean;
  earlyNote?: EarlyNote | null;
  groups: [string, StreamEntry[]][];
  partyStreamKey?: string | null;
  onBack?: () => void;
  onPlay: (s: StreamEntry) => void;
  /** See PanelProps.refreshingKey. */
  refreshingKey: string | null;
  /** Installed addons, for the no-providers warning. */
  addons: AddonEntry[];
  /** No addon load has finished yet, so an empty `addons` proves nothing. */
  addonsPending: boolean;
  /** Closes the detail page before the warning navigates away. */
  onLeave: () => void;
  /** Identity + naming for the right-click menu's Download entry. Built by the
   *  parent because a stream row has none of it: the show, year, season,
   *  episode and episode title all live up there. */
  menuCtx: StreamMenuContext;
  /** Absolute-episode annotation ("(E88)") when this show uses per-season
   *  numbering but has arcs; empty otherwise. Computed by the parent, which has
   *  the full episode list. Sits between the SxxEyy tag and the title so the
   *  saga-relative number is easy to follow. */
  absoluteTag?: string;
}) {
  // No row carries the host's stream: mark the closest release instead
  // ("Likely in sync"). Highlight only, never reordered or played by itself.
  const party = useWatchTogether();
  const likelyPick = useMemo(() => {
    if (!partyStreamKey || party.status !== "connected" || streams.some((s) => streamMatchesParty(s, partyStreamKey))) return null;
    return likelyPartyMatch(streams, party.roomStreamLabel);
  }, [partyStreamKey, party.status, party.roomStreamLabel, streams]);
  const subtitle = isEpisodic && activeVideo
    ? (activeVideo.season != null && activeVideo.episode != null
        ? `S${String(activeVideo.season).padStart(2, "0")} · E${String(activeVideo.episode).padStart(2, "0")}${absoluteTag ? ` ${absoluteTag}` : ""} · ${activeVideo.title}`
        : activeVideo.title)
    : null;

  const totalMessages =
    streamMeta.errors.length +
    streamMeta.warnings.length +
    streamMeta.info.length +
    streamMeta.stats.length;

  // Aura stream formatter toggle (live). When OFF, rows show the addon's raw
  // title/description (like base Stremio) instead of parsed chips — the escape
  // hatch for addons that don't emit the TamTaro format the parser expects.
  const [formatterOn, setFormatterOn] = useState(() => loadAuraSettings().useAuraStreamFormatter);
  useEffect(() => {
    const sync = () => setFormatterOn(loadAuraSettings().useAuraStreamFormatter);
    window.addEventListener("aura:settings-changed", sync);
    return () => window.removeEventListener("aura:settings-changed", sync);
  }, []);
  const setFormatter = useCallback((v: boolean) => {
    saveAuraSettings({ ...loadAuraSettings(), useAuraStreamFormatter: v });
    setFormatterOn(v);
  }, []);

  // Auto-detect a non-TamTaro list (sample the first few rows). Drives the
  // one-time hint banner; only meaningful while the parser is ON.
  const nonTamTaro = useMemo(
    () => streams.length > 0 && !streams.slice(0, 8).some(looksLikeTamTaro),
    [streams],
  );
  const [hintDismissed, setHintDismissed] = useState(() => {
    try { return localStorage.getItem(STREAM_FORMAT_HINT_KEY) === "1"; } catch { return false; }
  });
  const dismissHint = useCallback(() => {
    setHintDismissed(true);
    try { localStorage.setItem(STREAM_FORMAT_HINT_KEY, "1"); } catch { /* ignore */ }
  }, []);
  const showHint = formatterOn && nonTamTaro && !hintDismissed;

  // No active stream providers: not one addon the stream query goes to can
  // serve streams (the Rust gate's rule, isStreamProvider), either because
  // none is installed or because the Stream Providers override leaves them
  // all out. Not while the addon list is still loading after a reload: the
  // fetch ran against [] and came back empty, but that is not "none
  // installed" (see addonsPending in DetailViewBody). (Re-read each render;
  // the formatter-state subscription above re-renders on
  // aura:settings-changed.)
  const streamProvidersEmpty = !addonsPending
    && !streamQueryAddons(addons).some(isStreamProvider);

  const streamDroplet = useListDroplet<HTMLDivElement>(".aura-stream-row");

  // Stable handlers for the memoized rows. `onPlay` and `menuCtx` are rebuilt
  // by the parent on every render, so passing them straight down re-rendered
  // every row (dozens of tooltips and chip lines each) on any DetailView
  // update. Both are only read at event time, through these refs, so a click
  // or right-click still sees the latest values.
  const onPlayRef = useRef(onPlay);
  const menuCtxRef = useRef(menuCtx);
  useLayoutEffect(() => {
    onPlayRef.current = onPlay;
    menuCtxRef.current = menuCtx;
  });
  const playStream = useCallback((s: StreamEntry) => onPlayRef.current(s), []);
  const getMenuCtx = useCallback(() => menuCtxRef.current, []);

  return (
    <>
      <PanelHeader
        title="Streams"
        right={loading ? "Searching…" : `${streams.length} found`}
        backLabel={onBack ? "Episodes" : undefined}
        onBack={onBack}
        action={(
          <>
          <StreamFormatCog on={formatterOn} onToggle={setFormatter} />
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent("aura:streams-refresh"))}
            disabled={loading}
            aria-label="Refresh streams"
            title="Refresh streams"
            className="aura-detail-iconbtn -my-1"
          >
            <svg
              width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden
              className={loading ? "animate-spin" : undefined}
            >
              <path d="M17.65 6.35A7.958 7.958 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A5.99 5.99 0 0 1 12 18a6 6 0 1 1 0-12c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" />
            </svg>
          </button>
          </>
        )}
      />
      {subtitle && (
        <div className="aura-detail-head px-4 py-3">
          <p className="text-white/90 text-[16px] font-medium tracking-tight text-center break-words">
            {subtitle}
          </p>
        </div>
      )}
      <div
        {...streamDroplet.listProps}
        className="aura-page-scroller relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-2 py-3"
        style={{ scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.12) transparent" }}
      >
        {/* ONE hover droplet for every stream row (Liquid; Frosted rows keep
            their own fill). The rows paint over it (positioned, later). */}
        <span ref={streamDroplet.ref} aria-hidden className="aura-glass-hl aura-detail-hl" style={{ left: 8, right: 8 }} />
        {loading && streams.length === 0 ? (
          // Particles racing a path and leaving neon trails, resolving into a
          // symbol picked fresh on every play. The cap (7 s movies, 12 s
          // series) paces the draw so the shape is legible well before a
          // typical fetch returns.
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <SymbolTracer
              capSeconds={isEpisodic ? CAP_SERIES_SECONDS : CAP_MOVIE_SECONDS}
            />
          </div>
        ) : streams.length === 0 ? (
          // Empty state. No active stream providers gets the no-providers
          // warning first (Addons page, or Settings when the override is
          // why); otherwise surface any addon errors/warnings/info, then the
          // legacy "nothing found" fallback.
          streamProvidersEmpty ? (
            <div className="px-2 pt-4">
              <NoProvidersWarning job="streams" addons={addons} onNavigate={onLeave} />
            </div>
          ) : totalMessages > 0 ? (
            <StreamMessagesEmptyState metadata={streamMeta} />
          ) : (
            <p className="text-white/50 text-[13px] italic px-2 py-3">
              No streams found from your installed addons.
            </p>
          )
        ) : (
          <div className="space-y-3">
            {earlyNote && <EarlyReleaseNote note={earlyNote} />}
            {showHint && (
              <StreamFormatHint
                onTurnOff={() => { setFormatter(false); dismissHint(); }}
                onDismiss={dismissHint}
              />
            )}
            {/* No inline loader here. `runStreamFetch` clears the list at the
                start of every fetch, so `streams.length > 0 && loading` cannot
                both hold: this branch was unreachable and the compact variant
                it rendered existed only to serve it. The header already
                carries two live signals while a fetch runs (the spinning
                refresh glyph and the "Searching..." chip). */}
            {groups.map(([provider, list]) => (
              <div key={provider} className="space-y-1.5">
                {/* Provider group: mono caps like the notifications sheet's
                    day groups, the count beside it. */}
                <div className="aura-stream-group flex items-center gap-2 px-3 pt-1 font-mono font-semibold">
                  <p>{provider}</p>
                  <span className="font-normal tabular-nums">{list.length}</span>
                </div>
                <div className="flex flex-col gap-1">
                  {list.map((s, idx) => {
                    const key = `${s.url ?? s.info_hash ?? "x"}:${idx}`;
                    const partyMatch = streamMatchesParty(s, partyStreamKey);
                    const refreshing = refreshingKey != null && linkRefreshKey(s) === refreshingKey;
                    const rowProps = {
                      stream: s,
                      partyMatch,
                      partyLikely: !partyMatch && s === likelyPick,
                      refreshing,
                      onPlay: playStream,
                      getMenuCtx,
                    };
                    return formatterOn
                      ? <StreamRow key={key} {...rowProps} earlyEstimate={!!earlyNote?.estimate} />
                      : <RawStreamRow key={key} {...rowProps} />;
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// PanelHeader — shared header bar for either mode of UnifiedPanel.
// ---------------------------------------------------------------------------

function PanelHeader({
  title, right, backLabel, onBack, action,
}: {
  title: string;
  /** Right-aligned status. A plain string renders inside the dim count badge
   *  (streams "N found"); a ReactNode renders raw so the caller can supply its
   *  own styled chips (the episodes total + filler/recap counts). */
  right?: React.ReactNode;
  backLabel?: string;
  onBack?: () => void;
  /** Optional trailing control (e.g. the Streams "Refresh" button),
   *  rendered after the right-aligned status text. */
  action?: React.ReactNode;
}) {
  return (
    // The rail's hairline under the header (white 0.09), no strip fill. The
    // back action is a small flat glass pill; the accent bar is the accent
    // MARK with no glow. glass-detail.css.
    <div className="aura-detail-head flex items-center gap-2.5 px-4 py-2.5">
      {/* Left zone: back action as a flat glass pill, fenced off from the title. */}
      {onBack && (
        <>
          <button
            onClick={onBack}
            className="aura-glass-flat aura-glass-press flex items-center gap-1.5 pl-1.5 pr-2.5 h-7 rounded-[10px] shrink-0
                       text-white/80 hover:text-white
                       text-[11px] font-mono tracking-[0.1em] uppercase"
          >
            <ArrowBackSm />
            <span>{backLabel}</span>
          </button>
          <span className="w-px h-5 bg-white/10 shrink-0" aria-hidden />
        </>
      )}
      {/* Title zone. */}
      <div className="flex items-center gap-2 min-w-0">
        <span className="aura-detail-headbar w-1 h-4 rounded-full shrink-0" aria-hidden />
        <h3 className="text-white/95 text-[12.5px] font-mono font-semibold tracking-[0.22em] uppercase truncate">
          {title}
        </h3>
      </div>
      <div className="flex-1" />
      {/* Right zone — count badge + controls, grouped. */}
      {right && (
        typeof right === "string" ? (
          <span className="aura-detail-count font-mono">
            {right}
          </span>
        ) : (
          right
        )
      )}
      {action && <div className="flex items-center gap-0.5 shrink-0">{action}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stream-formatter controls — the cog popover, the auto-detect hint banner,
// and the raw (formatter-off) row.
// ---------------------------------------------------------------------------

/** Cog in the streams header → popover with the Aura stream-formatter toggle.
 *  Also reachable from main Settings; both write the same AuraSettings flag. */
function StreamFormatCog({ on, onToggle }: { on: boolean; onToggle: (v: boolean) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label="Stream formatting"
        title="Stream formatting"
        aria-expanded={open}
        className="aura-detail-iconbtn -my-1"
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <path d="M19.14 12.94c.04-.31.06-.62.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.62l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.62-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.59.24-1.13.56-1.62.94l-2.39-.96a.5.5 0 0 0-.6.22L2.27 8.86a.5.5 0 0 0 .12.62l2.03 1.58c-.04.31-.06.62-.06.94s.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.62l1.92 3.32c.14.24.42.32.66.22l2.39-.96c.49.38 1.03.7 1.62.94l.36 2.54c.04.24.25.42.5.42h3.84c.25 0 .46-.18.5-.42l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.24.1.52.02.66-.22l1.92-3.32a.5.5 0 0 0-.12-.62l-2.03-1.58zM12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z" />
        </svg>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="aura-float-glass aura-glass-pop-in absolute right-0 mt-1.5 w-[262px] z-50 rounded-xl p-3 space-y-2"
               style={{ ["--lg-origin" as never]: "top right" }}>
            <button
              type="button"
              role="switch"
              aria-checked={on}
              onClick={() => onToggle(!on)}
              // Keyboard focus rings the switch (App.css .aura-toggle-deco),
              // as on a Settings switch, not the whole row.
              className="w-full flex items-center justify-between gap-3"
            >
              <span className="text-[12.5px] text-white/90 font-medium font-sans normal-case tracking-normal">
                Aura stream formatting
              </span>
              {/* The shared glass switch, decorative: the row carries the
                  switch role, the click and the keyboard. */}
              <ToggleSwitch decorative size="sm" value={on} />
            </button>
            <p className="text-[11px] text-white/60 leading-snug font-sans normal-case tracking-normal">
              On: parse stream details into chips (built for AIOStreams' TamTaro format).
              Off: show the addon's raw output, like Stremio.
            </p>
          </div>
        </>
      )}
    </div>
  );
}

/** One-time banner above the stream list when the parser is on but the addon
 *  isn't emitting the TamTaro format Aura parses. */
function StreamFormatHint({ onTurnOff, onDismiss }: { onTurnOff: () => void; onDismiss: () => void }) {
  return (
    <div className="mx-1 rounded-lg border border-amber-400/25 bg-amber-500/[0.08] px-3 py-2.5">
      <p className="text-[12px] text-amber-100/85 leading-snug">
        These stream details aren't in Aura's expected format. Switch your AIOStreams output to
        the <span className="font-semibold">TamTaro</span> formatter, or turn off Aura's stream
        formatting to show the addon's raw text (also available under the cog above).
      </p>
      <div className="flex items-center gap-2 mt-2">
        <button
          type="button"
          onClick={onTurnOff}
          className="aura-glass-flat aura-glass-press is-warning px-2.5 h-7 rounded-md text-[11.5px] font-medium"
        >
          Turn off formatting
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="aura-glass-flat aura-glass-press px-2.5 h-7 rounded-md text-[11.5px] font-medium
                     text-white/70 hover:text-white"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

/** On a stream row whose link is older than STREAM_URL_MAX_AGE_MS while App
 *  re-reads it before playing (streamFreshness.ts): the "Party pick" pill's
 *  accent mark on the row's top edge, opposite that pill, with the spinner
 *  the trailer button and Next-Up card use. A live region, so the wait is
 *  announced as well as drawn. */
function LinkRefreshingPill() {
  return (
    <span
      role="status"
      className="aura-party-pick absolute -top-2 right-3 pl-1 pr-1.5 h-[15px] rounded-full gap-1
                 text-[9px] font-bold uppercase tracking-wider flex items-center leading-none"
    >
      <svg className="animate-spin" width="9" height="9" viewBox="0 0 24 24" fill="none" aria-hidden>
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3.5"
                strokeLinecap="round" strokeDasharray="32 16" />
      </svg>
      Refreshing link
    </span>
  );
}

/** Raw stream row — shown when the Aura formatter is OFF. Renders the addon's
 *  title + description verbatim (line breaks preserved), like base Stremio, so
 *  no detail is lost when the parser can't read the format. Play + right-click
 *  actions mirror StreamRow. */
const RawStreamRow = memo(function RawStreamRow({
  stream, partyMatch, partyLikely, refreshing, onPlay, getMenuCtx,
}: {
  partyLikely?: boolean;
  stream: StreamEntry;
  partyMatch?: boolean;
  /** Its old link is being re-read before it plays (LinkRefreshingPill). */
  refreshing?: boolean;
  /** Stable (StreamsPanel's `playStream`), so the memo holds. */
  onPlay: (s: StreamEntry) => void;
  /** Read at right-click time, so the menu sees the parent's latest context. */
  getMenuCtx: () => StreamMenuContext;
}) {
  return (
    <button
      type="button"
      // A click while its old link is re-read would only be ignored by App:
      // say so by doing nothing here too.
      onClick={() => { if (!refreshing) onPlay(stream); }}
      aria-busy={refreshing || undefined}
      onContextMenu={(e) => {
        e.preventDefault();
        openContextMenu(
          e.clientX, e.clientY,
          buildStreamMenu(stream, getMenuCtx()),
        );
      }}
      title={stream.filename ?? undefined}
      // A content row (round 11, glass-detail.css): the party's pick wears
      // the selected face, never an accent ring.
      data-glass-light={partyMatch ? "rim" : undefined}
      className={`aura-stream-row w-full text-left px-4 py-3 flex flex-col gap-1${partyMatch ? " is-selected" : ""}${refreshing ? " cursor-progress" : ""}`}
    >
      {partyMatch && (
        <span className="aura-party-pick absolute -top-2 left-3 px-1.5 h-[15px] rounded-full
                         text-[9px] font-bold uppercase tracking-wider flex items-center leading-none">
          Party pick
        </span>
      )}
      {partyLikely && (
        <span
          className="aura-party-pick is-likely absolute -top-2 left-3 px-1.5 h-[15px] rounded-full
                     text-[9px] font-bold uppercase tracking-wider flex items-center leading-none"
          title="The host's exact stream isn't in your sources. This looks like the same release, so it should play in step."
        >
          Likely in sync
        </span>
      )}
      {refreshing && <LinkRefreshingPill />}
      {stream.title && (
        <p className="text-white/90 text-[13.5px] font-medium leading-snug break-words selectable whitespace-pre-wrap">
          {stream.title}
        </p>
      )}
      {stream.description && (
        <p className="text-white/55 text-[12px] leading-snug break-words selectable whitespace-pre-wrap">
          {stream.description}
        </p>
      )}
      {!stream.title && !stream.description && (
        <p className="text-white/40 text-[12px] italic">{stream.addon_name || "Stream"}</p>
      )}
    </button>
  );
});

// ---------------------------------------------------------------------------
// StreamRow v2 layout:
//
//   ┌────────────────────────────────────────────────────────────────────┐
//   │ ┌─────────┐  Frieren — S01E03 BluRay Remux 1080p [9volt]           │
//   │ │ 1080p   │  HEVC · DTS-HD MA · 5.1 · 4.2 GB · 👥 1.2K · ENG       │
//   │ │ Remux   │                                                        │
//   │ │ ★★★★☆   │                                                        │
//   │ │ Direct  │                                                        │
//   │ └─────────┘                                                        │
//   │ ─────────────────────────────────── faint divider ───────────────── │
//   │ [HEVC] [HDR] [DTS-HD MA] [4.2 GB] [ENG]                             │
//   └────────────────────────────────────────────────────────────────────┘
//
// LEFT  — quality summary box: resolution + rip type + cached/Direct-Magnet
//          + (optional) star bar.
// RIGHT — full title + AIOStreams release-note line.
// BOTTOM (under faint hr) — rectangular tag pills for the parsed meta.
// ---------------------------------------------------------------------------

/** A fact about the stream as a whole, shown at the top of the quality box. */
interface StreamMark {
  kind: "library" | "preload" | "early-ok" | "early-maybe";
  /** One short word: the box is 100 px wide. */
  label: string;
  tip: string;
  /** Its accessible name when the tip is too long to lead the row's name (the
   *  row carries the full text as its description). Defaults to the tip. */
  name?: string;
}

const CLOUD_PATH = "M7 18.5a4.5 4.5 0 0 1-.6-8.96 6 6 0 0 1 11.6 1.2A3.9 3.9 0 0 1 17.6 18.5z";

function StreamMarkIcon({ kind }: { kind: StreamMark["kind"] }) {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"
         strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0" aria-hidden>
      {kind === "library" ? (
        <path d={CLOUD_PATH} fill="currentColor" />
      ) : kind === "preload" ? (
        <path d="M12 3.5v11M7.5 10.5L12 15l4.5-4.5M4.5 20h15" />
      ) : (
        <>
          <rect x="3.5" y="5" width="17" height="15.5" rx="2.5" />
          <path d="M3.5 10h17M8 3v4M16 3v4" />
          {kind === "early-ok" && <path d="M9 15.2l2 2 4-4" />}
        </>
      )}
    </svg>
  );
}

/** The strip across the top of a stream's quality box (`.aura-stream-marks`,
 *  glass-detail.css). One mark has its word beside the icon; several share the
 *  width as icons alone, each with its own hover. */
function StreamMarks({ marks }: { marks: StreamMark[] }) {
  return (
    <div className="aura-stream-marks">
      {marks.map((m) => (
        <Tooltip key={m.kind} text={m.tip} pos="top" className="flex-1 min-w-0">
          <span className="aura-stream-mark font-mono" data-mark={m.kind} role="img" aria-label={m.name ?? m.tip}>
            <StreamMarkIcon kind={m.kind} />
            {marks.length === 1 && <span aria-hidden>{m.label}</span>}
          </span>
        </Tooltip>
      ))}
    </div>
  );
}

// Memoized with stable handlers from StreamsPanel: a row is the heaviest
// subtree on the page (a parse, chip lines, a tooltip per chip) and it only
// changes with its own props.
const StreamRow = memo(function StreamRow({
  stream, partyMatch, partyLikely, refreshing, onPlay, getMenuCtx, earlyEstimate,
}: {
  partyLikely?: boolean;
  stream: StreamEntry;
  partyMatch?: boolean;
  /** Its old link is being re-read before it plays (LinkRefreshingPill). */
  refreshing?: boolean;
  /** The film has no announced digital date (its check ran against the
   *  +45-day Estimate), so an early flag is not "before the official date". */
  earlyEstimate?: boolean;
  /** Stable (StreamsPanel's `playStream`), so the memo holds. */
  onPlay: (s: StreamEntry) => void;
  /** Read at right-click time, so the menu sees the parent's latest context. */
  getMenuCtx: () => StreamMenuContext;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const parsed = useMemo(() => parseStream(stream), [stream]);

  // The LEFT quality column prefers the AIOStreams `〈〉` quality string
  // (canonical) and falls back to the regex-extracted `ripType` for
  // legacy addons.
  const leftQuality = parsed.quality ?? parsed.ripType ?? null;
  // Direct vs Magnet — cosmetic on the box.
  const direct = !!stream.url;

  // Title-line content. Display title is preferred; fall back to the
  // legacy `primary` string if AIOStreams parsing didn't produce one.
  const headline = parsed.displayTitle ?? parsed.primary ?? "";
  // A scraper joins every indexer that had the file; the footer chip names
  // the first and counts the rest, its hover lists them all.
  const indexers = indexerNames(parsed.indexer);
  const chips = useMemo(() => streamRowChips(parsed), [parsed]);
  const { videoChips, audioChips, sizeChips, swarmChips, langChips, nzbChips, flagChips } = chips;
  // Whether this row's badge slot is taken by Best/Alt Best — the stars
  // anchor below the badge in that case, otherwise to the top-right.
  const hasBadge = parsed.seadexBest || parsed.seadexAlt;
  // AIOStreams flagged this as a multi-episode / season pack whose played
  // episode can't be verified for a single-episode request. Exactly `true`
  // only — `false`/undefined render the stars as normal. When set, a red
  // "Unreliable" badge takes the stars' top-right slot for this row.
  const unreliable = stream.episode_pack === true;
  // AIOStreams let this stream through its Digital Release Filter as an early
  // release of the film (streamData.earlyRelease).
  const early = stream.early_release ?? null;
  // Same rule as the countdown's Verified / Unverified (movieEarly.ts).
  const earlyVerified = isVerifiedFlag(early);
  const earlyWhen = earlyEstimate
    ? "no digital release date has been announced for this film"
    : "out before the official digital release";
  const earlyHover = early
    ? early.evidence
      ? `Early release (verified): ${earlyWhen}. This file's length matches the film's runtime, which is how AIOStreams verified it.`
      : earlyVerified
        ? `Early release (verified): ${earlyWhen}. AIOStreams verified the leak from other files.`
        : `Early release (unverified): ${earlyWhen}. AIOStreams let it through as an early release; no leak check is behind it.`
    : "";
  const marks: StreamMark[] = [];
  if (parsed.library) {
    marks.push({ kind: "library", label: "Library", tip: "Already in your debrid library" });
  }
  if (parsed.preloading) {
    marks.push({ kind: "preload", label: "Preload", tip: "Being preloaded to your debrid service" });
  }
  if (early) {
    marks.push({
      kind: earlyVerified ? "early-ok" : "early-maybe",
      label: "Early",
      tip: earlyHover,
      name: `Early release (${earlyVerified ? "verified" : "unverified"})`,
    });
  }
  // The headline is clamped to two lines; its hover gives all of it, then
  // the release filename when that says something more.
  const headlineHover = [headline, stream.filename]
    .filter((t, i, a): t is string => !!t && a.indexOf(t) === i)
    .join("\n") || undefined;
  const hasFooter = !!parsed.releaseGroup || indexers.length > 0 || parsed.private || parsed.proxyState != null || parsed.seScore != null;

  return (
    <button
      ref={ref}
      // A click while its old link is re-read would only be ignored by App:
      // say so by doing nothing here too.
      onClick={() => { if (!refreshing) onPlay(stream); }}
      onContextMenu={(e) => {
        e.preventDefault();
        openContextMenu(
          e.clientX, e.clientY,
          buildStreamMenu(stream, getMenuCtx()),
        );
      }}
      // A content row (round 11, glass-detail.css): no card, one droplet for
      // the list. The party's pick wears the selected face. An early release
      // takes the colour of the note above the list: an emerald bar and wash
      // when AIOStreams verified the leak, a dashed amber edge when it only
      // let the stream through.
      data-glass-light={partyMatch ? "rim" : undefined}
      aria-busy={refreshing || undefined}
      className={[
        "aura-stream-row w-full text-left px-4 py-3",
        "flex flex-col gap-2.5",
        refreshing ? "cursor-progress" : "",
        partyMatch
          ? "is-selected"
          : early && earlyVerified
            ? "is-early-ok"
            : early
              ? "is-early-maybe"
              : "",
      ].join(" ")}
      aria-description={early ? earlyHover : undefined}
    >
      {partyMatch && (
        <span className="aura-party-pick absolute -top-2 left-3 px-1.5 h-[15px] rounded-full
                         text-[9px] font-bold uppercase tracking-wider flex items-center leading-none">
          Party pick
        </span>
      )}
      {partyLikely && (
        <span
          className="aura-party-pick is-likely absolute -top-2 left-3 px-1.5 h-[15px] rounded-full
                     text-[9px] font-bold uppercase tracking-wider flex items-center leading-none"
          title="The host's exact stream isn't in your sources. This looks like the same release, so it should play in step."
        >
          Likely in sync
        </span>
      )}
      {refreshing && <LinkRefreshingPill />}
      {/* TOP — quality summary on left, title/details on right. */}
      <div className="flex items-stretch gap-3">
        {/* Quality summary box. Four slots:
              • StreamMarks (debrid library, preloading, early release) is a
                tinted strip across the top edge, only when there is one
              • main content (resolution / ripType / direct / cached) is
                centered vertically via the inner flex-1 + justify-center
              • service ([TB]) and scraper (Comet) anchor to the bottom,
                stacked with scraper underneath service
              • stars live at the top-right of the OUTER row (rendered
                further down) — no longer inside this box.
              Fixed width keeps the box visually consistent across all
              streams; long scraper names (e.g. "TorBox Search") shrink
              their font via addonFontClass instead of stretching the box. */}
        <div className="aura-stream-quality flex-shrink-0 flex flex-col items-center
                        px-3 py-2 w-[100px]">
          {marks.length > 0 && <StreamMarks marks={marks} />}
          {/* Centered main content. flex-1 absorbs whatever extra height
              the row gives the box (when the vertical chip stack stretches
              the row tall) so resolution / ripType / direct / cached stay
              centered relative to the box's interior, not the right column. */}
          <div className="flex-1 flex flex-col items-center justify-center gap-1 w-full">
            {parsed.resolution && (
              <span className="text-white text-[18px] font-bold tracking-tight font-mono">
                {parsed.resolution.toUpperCase()}
              </span>
            )}
            {leftQuality && (
              <span className="max-w-full text-emerald-300/95 text-[10.5px] font-mono font-semibold tracking-wider uppercase text-center [overflow-wrap:anywhere]">
                {leftQuality}
              </span>
            )}
            <span
              className={`text-[9.5px] font-mono font-bold tracking-[0.18em] uppercase
                          ${direct ? "text-ln-accent/90" : "text-amber-300/85"}`}
            >
              {direct ? "Direct" : "Magnet"}
            </span>
            {parsed.cachedStatus === "cached" && (
              <span className="text-[9.5px] font-mono font-bold tracking-[0.18em] uppercase
                               text-orange-300/95">Cached</span>
            )}
            {parsed.cachedStatus === "uncached" && (
              <span className="text-[9.5px] font-mono font-bold tracking-[0.18em] uppercase
                               text-white/40">Uncached</span>
            )}
          </div>

          {/* Service tag ([TB] / [RD]) on top, scraper tag (Comet, TorBox
              Search) below. Both anchored to the bottom of the box. The
              scraper chip's font size scales down as its label grows so
              long names (e.g. "TorBox Search", "MediaFusion") still fit
              inside the fixed-width box. */}
          {(parsed.serviceShort || parsed.addonName) && (
            <div className="flex flex-col items-center gap-1 mt-2 font-mono">
              {parsed.serviceShort && (
                <div className="text-[10.5px]">
                  <ChipPill kind="service" label={`[${parsed.serviceShort}]`} />
                </div>
              )}
              {parsed.addonName && (
                <div className={addonFontClass(parsed.addonName)}>
                  <ChipPill kind="addon" label={parsed.addonName} tight />
                </div>
              )}
            </div>
          )}
        </div>

        {/* RIGHT — title at the top, then chip rows. Release group / indexer /
            private flag have moved out of here into the absolute bottom-right
            cluster (next to the seScore / VPS chips), so the right column
            now starts straight with the title. */}
        <div className="flex-1 min-w-0 flex flex-col gap-1.5 py-0.5">
          {/* HEADER - the title block, then the Best / Alt Best badge and the
              stars (or Unreliable) in their own column on the right. Nothing
              ever sits before the title, so it starts at the same height on
              every row (a mark goes in the quality box: StreamMarks). In the
              flow, not absolute: an absolute corner rode over the first chip
              row and needed a guessed clearance on the title. */}
          {(headline || parsed.episode || parsed.year || parsed.date ||
            hasBadge || unreliable || parsed.stars > 0) && (
          <div className="flex items-start gap-3">
            <div className="flex-1 min-w-0 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              {headline && (
                <p
                  className="min-w-0 text-white/95 text-[15px] leading-snug font-semibold [overflow-wrap:anywhere] selectable line-clamp-2"
                  title={headlineHover}
                >
                  {headline}
                </p>
              )}
              {/* Newer AIOStreams sends a full air date in place of the bare
                  year, so prefer it: for an episode row the date is the more
                  useful of the two. Falls back to the year for addons (and
                  older formats) that only send that. */}
              {parsed.date
                ? <span className="text-white/55 text-[12px] font-mono">{parsed.date}</span>
                : parsed.year && (
                    <span className="text-white/55 text-[12px] font-mono">({parsed.year})</span>
                  )}
              {parsed.episode && (
                <span className="text-emerald-300/90 text-[11px] font-mono font-semibold tracking-wider">
                  {parsed.episode}
                </span>
              )}
              {/* The file's running time (AIOStreams' streamData only). */}
              {parsed.duration && (
                <Tooltip text={`Running time of this file: ${parsed.duration}`} pos="top">
                  <span className="inline-flex items-center gap-1 text-white/50 text-[11px] font-mono">
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
                      <circle cx="12" cy="12" r="9" />
                      <path d="M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    {parsed.duration}
                  </span>
                </Tooltip>
              )}
            </div>
            {(hasBadge || unreliable || parsed.stars > 0) && (
              <div className="flex-shrink-0 flex flex-col items-end gap-1.5 -mr-2 -mt-1">
                {parsed.seadexBest ? (
                  <span
                    className="text-[11px] font-semibold uppercase tracking-wider px-2 py-1 rounded
                               bg-amber-400/20 text-amber-200 border border-amber-300/40
                               shadow-[0_0_12px_rgba(251,191,36,0.3)]"
                    aria-label="Best Release"
                  >
                    ★ Best Release
                  </span>
                ) : parsed.seadexAlt ? (
                  <span
                    className="text-[11px] font-semibold uppercase tracking-wider px-2 py-1 rounded
                               bg-amber-500/15 text-amber-300/90 border border-amber-400/30"
                    aria-label="Alt Best Release"
                  >
                    ★ ALT BEST
                  </span>
                ) : null}
                {/* For a stream AIOStreams flagged as an unverifiable season
                    pack the stars give way to a red "Unreliable" badge. */}
                {unreliable ? (
                  <Tooltip
                    text="Season pack: the played episode can't be verified and may not be the one you requested."
                    pos="left"
                  >
                    <span
                      className="text-[11px] font-semibold uppercase tracking-wider px-2 py-1 rounded
                                 bg-red-500/90 text-white border border-red-300/50
                                 shadow-[0_0_10px_rgba(239,68,68,0.45)]"
                      aria-label="Unreliable: season pack; the played episode can't be verified"
                    >
                      Unreliable
                    </span>
                  </Tooltip>
                ) : parsed.stars > 0 ? (
                  <Stars value={parsed.stars} />
                ) : null}
              </div>
            )}
          </div>
          )}

          {/* CHIPS - one line per AIOStreams category, its icon as a rail.
              A line NEVER wraps (user's call): what does not fit hides behind
              a "+N" chip that lists it on hover (ChipRow), and a chip longer
              than its line truncates. Every chip's hover gives its full value. */}
          {hasAnyChip(parsed) && (
            <div className="flex flex-col gap-1 text-[11.5px] font-mono mt-1.5">
              {videoChips.length > 0 && <ChipRow rail="▣" chips={videoChips} />}
              {audioChips.length > 0 && (
                <ChipRow rail={parsed.audioTags.length > 0 || parsed.audio ? "♬" : "♯"} chips={audioChips} />
              )}
              {sizeChips.length > 0 && <ChipRow rail="◈" chips={sizeChips} />}
              {swarmChips.length > 0 && <ChipRow rail="⇄" chips={swarmChips} />}
              {langChips.length > 0 && <ChipRow rail="⛿" chips={langChips} />}
              {nzbChips.length > 0 && <ChipRow rail="" chips={nzbChips} />}
              {/* » is the separator AIOStreams itself puts in front of these. */}
              {flagChips.length > 0 && <ChipRow rail="»" chips={flagChips} />}
            </div>
          )}

          {/* RESIDUE — anything the parser couldn't classify gets shown
              dim so we never silently drop addon content. */}
          {parsed.extra.length > 0 && (
            <div className="flex flex-col gap-0.5">
              {parsed.extra.map((line, i) => (
                <p key={i} className="text-white/55 text-[12.5px] leading-snug [overflow-wrap:anywhere] selectable">
                  {line}
                </p>
              ))}
            </div>
          )}

          {/* FOOTER - release group, indexer(s), private flag, the expression
              score, then the VPS chip (rightmost). ONE line, in the flow at
              the bottom of the right column (mt-auto): group and indexer
              truncate before anything wraps, the rest never shrinks. */}
          {hasFooter && (
            <div className="mt-auto flex flex-nowrap items-center justify-end gap-1.5 min-w-0 text-[11.5px] font-mono">
              {parsed.releaseGroup && (
                <Tooltip text={`Release group: ${parsed.releaseGroup}`} pos="top" className="min-w-0 max-w-[50%]">
                  <ChipPill kind="group" label={parsed.releaseGroup} />
                </Tooltip>
              )}
              {indexers.length > 0 && (
                <Tooltip
                  text={indexers.length > 1 ? `Found on ${indexers.length} indexers: ${indexers.join(", ")}` : `Indexer: ${indexers[0]}`}
                  pos="top"
                  className="min-w-0 max-w-[50%]"
                >
                  <ChipPill kind="indexer" label={indexers[0]} sub={indexers.length > 1 ? `+${indexers.length - 1}` : undefined} />
                </Tooltip>
              )}
              {parsed.private && (
                <Tooltip text="From a private tracker" pos="top" className="flex-shrink-0">
                  <ChipPill kind="private" label="⚿ Private" />
                </Tooltip>
              )}
              {parsed.seScore != null && (
                <Tooltip
                  text={`Stream expression score: ${parsed.seScore}. The sum of the AIOStreams ranked expressions this stream matched; it is what AIOStreams sorts by.`}
                  pos="top"
                  className="flex-shrink-0"
                >
                  <ChipPill
                    kind="score"
                    label={parsed.seScore >= 0 ? `S+${parsed.seScore}` : `S${parsed.seScore}`}
                  />
                </Tooltip>
              )}
              {parsed.proxyState === "on" && (
                <Tooltip text="Routed through the addon's proxy" pos="top" className="flex-shrink-0">
                  <ChipPill kind="proxy" label="⛊" />
                </Tooltip>
              )}
              {parsed.proxyState === "self" && (
                <Tooltip text="Served by the addon host itself (AIOStreams' built-in usenet engine), so the connection stays on its IP. Not proxied." pos="top" className="flex-shrink-0">
                  <ChipPill kind="proxy-self" label="⛊" />
                </Tooltip>
              )}
              {parsed.proxyState === "off" && (
                <Tooltip text="Direct delivery; the addon's proxy is off for this stream" pos="top" className="flex-shrink-0">
                  <ChipPill kind="proxy-off" label="⛉" />
                </Tooltip>
              )}
            </div>
          )}
        </div>
      </div>

    </button>
  );
});

/** True when the parsed result has at least one chip to show in the chip
 *  stack. Best / Alt Best, the score, indexer, release group, private flag
 *  and proxy render in the header and footer instead. */
function hasAnyChip(p: ReturnType<typeof parseStream>): boolean {
  return !!(
    p.encode || p.codec || p.hdr || p.bitDepth ||
    p.visualTagsPrimary.length > 0 || p.visualTagsSecondary.length > 0 ||
    p.audio || p.audioTags.length > 0 || p.audioChannels.length > 0 ||
    p.size || p.folderSize || p.bitrate ||
    p.seeders != null || p.age ||
    p.language || p.languages.length > 0 || p.subbed || p.subtitles.length > 0 ||
    p.nzbHealth || p.releaseFlags.length > 0 || p.expressions.length > 0
  );
}

/** One chip of a ChipRow: `tip` is its hover (and its line in a "+N"
 *  chip's list), so it always carries the full value. */
interface RowChip { key: string; tip: string; kind: ChipKind; label: string; sub?: string }

function rowChip(key: string, kind: ChipKind, label: string, tip: string, sub?: string): RowChip {
  return { key, kind, label, tip, sub };
}

/** The stream row's chip lines, built once per parse. */
function streamRowChips(p: ReturnType<typeof parseStream>) {
  const video: RowChip[] = [];
  if (p.encode) video.push(rowChip("enc", "encode", p.encode, `Video codec: ${p.encode}`));
  else if (p.codec) video.push(rowChip("enc", "codec", p.codec, `Video codec: ${p.codec}`));
  if (p.bitDepth) video.push(rowChip("bd", "encode", p.bitDepth, `Bit depth: ${p.bitDepth}`));
  p.visualTagsPrimary.forEach((t, i) => video.push(rowChip(`vp${i}`, "visual-pri", t, `HDR / Dolby Vision: ${t}`)));
  if (p.visualTagsPrimary.length === 0 && p.hdr) video.push(rowChip("hdr", "hdr", p.hdr, `HDR / Dolby Vision: ${p.hdr}`));
  p.visualTagsSecondary.forEach((t, i) => video.push(rowChip(`vs${i}`, "visual-sec", t, `Visual tag: ${t}`)));

  const audio: RowChip[] = [];
  if (p.audioTags.length > 0) p.audioTags.forEach((t, i) => audio.push(rowChip(`a${i}`, "audio", t, `Audio codec: ${t}`)));
  else if (p.audio) audio.push(rowChip("a", "audio", p.audio, `Audio codec: ${p.audio}`));
  p.audioChannels.forEach((c, i) => audio.push(rowChip(`ch${i}`, "channels", c, `Audio channels: ${c}`)));

  // Size: the file, then (dimmer, in the same chip) the pack or folder it
  // comes from. Two chips ("6.45 GB", "/ 159 GB") read as two sizes.
  const size: RowChip[] = [];
  if (p.size) {
    const tip = p.folderSize
      ? p.seasonPack
        ? `This episode's file is ${p.size}, from a ${p.folderSize} season pack.`
        : `This file is ${p.size}, from a ${p.folderSize} torrent.`
      : p.seasonPack ? `Season pack size: ${p.size}` : `File size: ${p.size}`;
    size.push(rowChip("size", "size", p.size, tip, p.folderSize ? `of ${p.folderSize}` : undefined));
  } else if (p.folderSize) {
    size.push(rowChip("folder", "folder", p.folderSize, `Torrent size: ${p.folderSize}`));
  }
  if (p.bitrate) size.push(rowChip("br", "bitrate", p.bitrate, `Average bit rate: ${p.bitrate}`));

  const swarm: RowChip[] = [];
  if (p.seeders != null) {
    swarm.push(rowChip("seed", "seeders", formatSeeders(p.seeders), `Seeders: ${p.seeders.toLocaleString()}`));
  }
  if (p.age) swarm.push(rowChip("age", "age", p.age, `Uploaded ${p.age} ago`));

  // Languages, then the subtitles as ONE chip ("SUB EN · EN forced"): a
  // chip per subtitle track crowded the audio languages off the line.
  const lang: RowChip[] = [];
  if (p.languages.length > 0) p.languages.forEach((l, i) => lang.push(rowChip(`l${i}`, "lang", l, `Audio language: ${l}`)));
  else if (p.language) lang.push(rowChip("l", "lang", p.language, `Audio language: ${p.language}`));
  if (p.subtitles.length > 0) {
    lang.push(rowChip("sub", "sub", `SUB ${p.subtitles.join(" · ")}`, `Subtitles: ${p.subtitles.join(", ")}`));
  } else if (p.subbed) {
    lang.push(rowChip("sub", "sub", "SUB", "Has subtitles"));
  }

  const nzb: RowChip[] = [];
  if (p.nzbHealth === "verified") nzb.push(rowChip("nzb", "nzb-verified", "☑ NZB", "NZB health: verified"));
  if (p.nzbHealth === "elf") nzb.push(rowChip("nzb", "nzb-elf", "ELF NZB", "NZB health: elf"));
  if (p.nzbHealth === "unverified") nzb.push(rowChip("nzb", "nzb-unverified", "Unverified NZB", "NZB health: unverified"));
  if (p.nzbHealth === "broken") nzb.push(rowChip("nzb", "nzb-broken", "✘ NZB", "NZB health: broken"));

  const flags: RowChip[] = [];
  p.expressions.forEach((e, i) => flags.push(rowChip(`x${i}`, "default", e, `Ranked expression this stream matched in AIOStreams: ${e}`)));
  p.releaseFlags.forEach((f, i) => flags.push(rowChip(`f${i}`, "default", f, `Release tag from the addon: ${f}`)));

  return {
    videoChips: video, audioChips: audio, sizeChips: size, swarmChips: swarm,
    langChips: lang, nzbChips: nzb, flagChips: flags,
  };
}

/** Width kept free for the "+N" chip, and the row's gap (gap-1.5). */
const MORE_CHIP_W = 40;
const CHIP_GAP = 6;
/** A chip that would be left narrower than this is hidden, not truncated. */
const MIN_TRUNCATED_CHIP_W = 56;

/** What one ChipRow fit decided: the chip to truncate (and to what width),
 *  the first chip to hide, and where the "+N" chip goes. */
interface ChipFit { truncate: number; truncW: number; more: { from: number; left: number } | null }

interface ChipRowHandle {
  items: () => HTMLElement[];
  apply: (fit: ChipFit) => void;
}

/** Read one row's layout (no writes): which chips fit. */
function measureChipRow(box: HTMLElement, items: HTMLElement[]): ChipFit {
  const width = box.clientWidth;
  const right = (i: number) => items[i].offsetLeft + items[i].offsetWidth;
  const over = items.findIndex((_, i) => right(i) > width + 0.5);
  if (over < 0) return { truncate: -1, truncW: 0, more: null };
  const last = over === items.length - 1;
  const room = width - items[over].offsetLeft - (last ? 0 : CHIP_GAP + MORE_CHIP_W);
  if (room >= MIN_TRUNCATED_CHIP_W || over === 0) {
    // Truncate the chip that reached the edge; hide what follows it.
    const w = Math.max(24, room);
    return {
      truncate: over, truncW: w,
      more: last ? null : { from: over + 1, left: items[over].offsetLeft + w + CHIP_GAP },
    };
  }
  // Hide from the first chip that leaves no room for the "+N".
  let k = over;
  while (k > 1 && right(k - 1) + CHIP_GAP + MORE_CHIP_W > width) k--;
  if (k === 1 && right(0) + CHIP_GAP + MORE_CHIP_W > width) {
    // The first chip alone leaves no room: it truncates to make some, so the
    // "+N" is always inside the row (a chip as wide as the row hid the rest
    // with the "+N" painted past the edge).
    const w = Math.max(24, width - CHIP_GAP - MORE_CHIP_W);
    return { truncate: 0, truncW: w, more: { from: 1, left: w + CHIP_GAP } };
  }
  return { truncate: -1, truncW: 0, more: { from: k, left: right(k - 1) + CHIP_GAP } };
}

/** A chip the row has no room for: invisible and out of the pointer's way,
 *  but still in the accessibility tree, so the stream button's name keeps
 *  every chip (visibility: hidden would drop them). */
function setChipHidden(el: HTMLElement, hidden: boolean): void {
  el.style.opacity = hidden ? "0" : "";
  el.style.pointerEvents = hidden ? "none" : "";
}

// One ResizeObserver for every ChipRow on the page. It fits every row it is
// handed in three passes (reset all, read all, write all), so a list of
// streams costs one layout, not one per row: a row fitting itself in turn
// would interleave a read after every other row's write. An element's first
// observation is reported too, so observing (again, when the chips change)
// is what fits a row; it runs after layout and before paint.
const chipRows = new Map<Element, ChipRowHandle>();
let chipRowObserver: ResizeObserver | null = null;
function fitChipRows(boxes: Element[]): void {
  const rows = boxes.flatMap((b) => {
    const h = chipRows.get(b);
    return h ? [{ box: b as HTMLElement, h, items: h.items() }] : [];
  });
  for (const r of rows) for (const it of r.items) { setChipHidden(it, false); it.style.maxWidth = ""; }
  const fits = rows.map((r) => measureChipRow(r.box, r.items));
  // Synchronously, so the "+N" chips paint in the same frame as the chips
  // they stand for (a ResizeObserver update is otherwise flushed later).
  flushSync(() => rows.forEach((r, i) => r.h.apply(fits[i])));
}
function observeChipRow(el: Element, h: ChipRowHandle): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  chipRowObserver ??= new ResizeObserver((entries) => fitChipRows(entries.map((e) => e.target)));
  chipRows.set(el, h);
  chipRowObserver.observe(el);
  return () => {
    chipRows.delete(el);
    chipRowObserver?.unobserve(el);
  };
}

/**
 * One line of chips that never wraps. Chips that do not fit are hidden
 * behind a "+N" chip whose hover lists them; the first chip that does not
 * fit truncates instead when a useful width of it is left. Laid out once,
 * then measured: hidden chips keep their place (opacity only), so a
 * measurement never moves anything, and the only React state is the "+N"
 * chip (count and position), set when it changes. Re-fit when the row is
 * resized or its chips change.
 */
function ChipRow({ rail, chips }: { rail: string; chips: RowChip[] }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState<{ from: number; left: number } | null>(null);
  const sig = chips.map((c) => `${c.key}=${c.label}${c.sub ?? ""}`).join("|");
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const items = () => Array.from(box.querySelectorAll<HTMLElement>(":scope > [data-chip]"));
    return observeChipRow(box, {
      items,
      apply: (fit) => {
        const its = items();
        if (fit.truncate >= 0 && its[fit.truncate]) its[fit.truncate].style.maxWidth = `${fit.truncW}px`;
        if (fit.more) for (let i = fit.more.from; i < its.length; i++) setChipHidden(its[i], true);
        const next = fit.more;
        setMore((prev) => (prev?.from === next?.from && prev?.left === next?.left ? prev : next));
      },
    });
  }, [sig]);
  const hidden = more ? chips.slice(more.from) : [];
  return (
    <div className="flex items-center gap-1.5 min-w-0">
      <span className="text-white/35 text-[11px] font-mono w-4 shrink-0" aria-hidden>{rail}</span>
      <div ref={boxRef} className="relative flex-1 min-w-0 flex flex-nowrap items-center gap-1.5 overflow-hidden">
        {chips.map((c) => (
          <span key={c.key} data-chip="" className="flex-shrink-0 inline-flex min-w-0 max-w-full">
            <Tooltip text={c.tip} pos="top" className={CHIP_TIP}>
              <ChipPill kind={c.kind} label={c.label} sub={c.sub} subShrinks={c.kind === "size"} />
            </Tooltip>
          </span>
        ))}
        {more && hidden.length > 0 && (
          <span className="absolute top-1/2 -translate-y-1/2 inline-flex" style={{ left: more.left }}>
            <Tooltip
              pos="top"
              text={hidden.map((c) => c.tip).join(" / ")}
              content={
                <span className="flex flex-col gap-0.5 text-left">
                  {hidden.map((c) => <span key={c.key}>{c.tip}</span>)}
                </span>
              }
            >
              <ChipPill kind="default" label={`+${hidden.length}`} />
            </Tooltip>
          </span>
        )}
      </div>
    </div>
  );
}

/** Single rectangular tag pill, coloured per kind via `chipStyleFor`.
 *  - tight (the scraper chip in the fixed-width quality box) is
 *    width:min-content and wraps onto a second line, as designed.
 *  - every other chip is ONE line that truncates with an ellipsis (its
 *    Tooltip carries the full value). `sub` is a dimmer tail that never
 *    truncates ("of 159 GB", "+7"). */
function ChipPill({ kind, label, tight, sub, subShrinks }: {
  kind: ChipKind; label: string; tight?: boolean; sub?: string;
  /** The tail truncates first and the label keeps its width (the size chip:
   *  the file size matters more than the pack's). Otherwise the label
   *  truncates and the tail stays ("stremthru-corpus +7"). */
  subShrinks?: boolean;
}) {
  // Never render a blank chip: a label that's empty or only whitespace /
  // zero-width / bidi characters would otherwise paint an empty box next to
  // its category icon (the "blank spot" symptom).
  if (!label || label.replace(/[\s\u00A0\u200B-\u200F\u202A-\u202E\u2060\uFEFF]+/gu, "").length === 0) {
    return null;
  }
  const s = chipStyleFor(kind);
  if (tight) {
    return (
      <span className={`inline-block w-min max-w-full px-2 py-0.5 rounded border ${s.bg} ${s.fg} ${s.border} font-medium tracking-wide text-center`}>
        {label}
      </span>
    );
  }
  return (
    <span className={`inline-flex items-baseline gap-1 min-w-0 max-w-full px-2 py-0.5 rounded border ${s.bg} ${s.fg} ${s.border} font-medium tracking-wide whitespace-nowrap`}>
      <span className={subShrinks ? "flex-shrink-0" : "min-w-0 truncate"}>{label}</span>
      {sub && <span className={`opacity-75 ${subShrinks ? "min-w-0 truncate" : "flex-shrink-0"}`}>{sub}</span>}
    </span>
  );
}

/** A chip's Tooltip wrapper may shrink, so the chip inside can truncate. */
const CHIP_TIP = "min-w-0 max-w-full";

/** 5-star rating bar with half-star granularity. */
function Stars({ value }: { value: number }) {
  return (
    <div className="flex items-center gap-[1px]" aria-label={`${value} of 5 stars`}>
      {[1, 2, 3, 4, 5].map((i) => {
        const filled = value >= i;
        const half   = !filled && value >= i - 0.5;
        return (
          <span
            key={i}
            className={`text-[14px] leading-none ${
              filled ? "text-amber-300/95" : half ? "text-amber-300/55" : "text-white/15"
            }`}
            style={{ textShadow: filled ? "0 0 4px rgba(252, 211, 77, 0.45)" : undefined }}
            aria-hidden
          >
            {filled || half ? "★" : "★"}
          </span>
        );
      })}
    </div>
  );
}

function formatSeeders(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

/** Pick a font-size class for the scraper / addon chip based on label
 *  length so long names (e.g. "TorBox Search", "MediaFusion") fit inside
 *  the fixed-width quality box without expanding it. The chip's `font-mono`
 *  parent gives ~0.6 ratio between font-size and char width; the box has
 *  ~58 px of usable inner width after accounting for box + chip padding. */
function addonFontClass(name: string): string {
  if (name.length > 10) return "text-[7.5px]";
  if (name.length > 6)  return "text-[10px]";
  return "text-[10.5px]";
}
