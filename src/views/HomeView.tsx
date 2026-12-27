// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  memo, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback,
  type ReactElement, type RefObject,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AddonEntry, MetaPreview, LibraryItem } from "../types";
import { getMetaDetail, subscribeMetaCache } from "../metaCache";
import { subscribeReleaseSignals } from "../releaseSignalStore";
import { subscribeAvailableEarly } from "../availableEarly";
import type { CatalogInfo } from "../CatalogPicker";
import type { UserSession } from "../LoginView";
import HeroCarousel, { HERO_MAX_WIDTH } from "../HeroCarousel";
import { HERO_SETTLE_MS, nextHeroSource, settledHeroRow, type HeroCandidate, type HeroSource } from "../heroSource";
import { isManuallyWatched, onManualWatchedChange } from "../manualWatched";
import { autoBumpClearedAt, autoBumpedScopeGen, isAutoBumped, markAutoBumped, onAutoBumpedChange } from "../autoBumped";
import {
  ContinueWatchingRow, DiscoveryRow, HOME_VISIBLE, cwResolvesInFlight, cwWaitsLong, isCwArtPending, isCwResolving, peekCwDetail,
  resolveCwDetail, subscribeCwResolved, useCwColumns,
} from "../CinemaRows";
import NoProvidersWarning from "../NoProvidersWarning";
import { isReadableArt } from "../heroAmbient";
import ErrorBoundary from "../ErrorBoundary";
import { useRowWindow } from "../useRowWindow";
import { isWindowHidden, subscribeWindowVisibility } from "../windowVisibility";

/** Continue Watching series whose list Home's long-wait sweep may be walking
 *  at once (see the sweep in HomeViewBody). */
const CW_SWEEP_RESOLVES = 3;
/** When the sweep last walked each Continue Watching series itself, so one
 *  whose answer the shared record no longer holds (it is capped below the
 *  uncapped CW list, and a no-list answer lives 90 s in the meta cache) is
 *  not walked again on every pass. Pruned on each pass to the ids in the
 *  current list, so it is bounded by the library. Tied to the addon list the
 *  walk used, like the record: a new list walks again at once. */
const cwSweepWalkedAt = new Map<string, { at: number; addons: AddonEntry[] }>();
/** How long after the sweep walked a series it does not walk it again. */
const CW_SWEEP_REWALK_MS = 60 * 60 * 1000;

/** Per-row cap on the initial home payload. Matches the home grid's
 *  visible-cell count: at ultrawide we render 10 cells per row, at
 *  1080p the CSS hides cells 9-10 so 8 are visible — but we still
 *  fetch HOME_VISIBLE because the cells exist in the React tree (CSS
 *  hides them, doesn't remove them). View-all expansion is handled by
 *  DiscoveryRow's own pagination call. */
const HOME_VISIBLE_CAP = HOME_VISIBLE;

/** Catalog requests Home keeps in flight at once. Home carries every
 *  catalog of every catalog addon, 30 to 80 rows and often 20 or more of
 *  them on one self-hosted addon, each with a 20 s timeout, so rows are
 *  fetched a few at a time in row order, window first, never all at once. */
const HOME_FETCH_CONCURRENCY = 4;

/** Rows past the end of the row window that are fetched ahead, so a row
 *  usually has its items by the time it scrolls into view. */
const HOME_FETCH_AHEAD = 2;

/** Rows mounted, and wanted by the fetch queue, before the row window has
 *  measured anything. About one 1080p viewport of catalog rows. */
const HOME_INITIAL_ROWS = 4;

/** Vertical gap between catalog rows in px (the `space-y-8` the rows used
 *  before windowing). The row window's stride arithmetic needs a number. */
const HOME_ROW_GAP = 32;

/** Row-stride fallback until the first row is measured: a 1080p row
 *  (header + poster + title block) plus the gap. */
const HOME_EST_ROW_STRIDE = 479;

/** A home source whose manifest read failed is asked once more after this, so
 *  a blip at launch does not leave its rows out until the next Home visit
 *  (a source with no manifest has no row, and so no Retry). */
const MANIFEST_RETRY_MS = 3000;

/** The longest the boot splash stays after the first row: the fixed wait it
 *  always had, now the cap. */
const BOOT_ART_CAP_MS = 800;
const BOOT_ART_POLL_MS = 25;
/** How far in the first view's art must have faded for the splash to lift
 *  before the cap. Catalog art settles at once under the splash (ImageLoader,
 *  `data-boot-cover`), so this is about the hero and its colour bleed, which
 *  keep their fades (the bleed shows in the title bar strip the splash leaves
 *  open); the rest of a fade runs under the splash's own 400 ms dissolve. */
const BOOT_ART_OPACITY = 0.7;

/** Whether everything in Home's first view is drawn and far enough through its
 *  fade: no row or card still on its skeleton, every image (hero, title logo,
 *  Continue Watching, posters) loaded, and the hero's colour bleed in. An image
 *  that keeps failing, or a view with no image at all, answers false. */
function firstViewDrawn(scroller: HTMLElement): boolean {
  const view = scroller.getBoundingClientRect();
  // The parent's visibility: it leaves out the hero's waiting slides (opacity
  // 0 around them), but not an image at the start of its own fade.
  const seen = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top < view.bottom && r.bottom > view.top
      && !!el.parentElement?.checkVisibility({ opacityProperty: true });
  };
  const fadedIn = (el: Element) => Number(getComputedStyle(el).opacity) >= BOOT_ART_OPACITY;
  // A loaded image keeps its skeleton through the fade; one with no image
  // beside it is still waiting (a pending row's cells, art not requested yet).
  for (const el of scroller.querySelectorAll(".image-loader-skeleton")) {
    if (seen(el) && !el.parentElement?.querySelector(":scope > img")) return false;
  }
  let images = 0;
  let bleeds = false;
  for (const img of scroller.querySelectorAll("img")) {
    if (!seen(img)) continue;
    if (!img.complete || img.naturalWidth === 0 || !fadedIn(img)) return false;
    images += 1;
    if (img.closest(".aura-hero-box") && isReadableArt(img.src)) bleeds = true;
  }
  if (images === 0) return false;
  return !bleeds || [...document.querySelectorAll(".aura-hero-bleed-layer")].some(fadedIn);
}

/** The last answer of each catalog row, so coming back to Home shows its rows
 *  at once instead of skeletons for an addon round trip. Never the final word:
 *  a remembered row is requested again like any other (CatalogRow.revalidate).
 *  Keyed by account and row key, so one account never reads another's; only
 *  rows that answered with items are kept, ROW_MEMO_CAP of them (oldest out)
 *  for ROW_MEMO_TTL_MS. */
const ROW_MEMO = new Map<string, { items: MetaPreview[]; at: number }>();
const ROW_MEMO_CAP = 100;
const ROW_MEMO_TTL_MS = 10 * 60 * 1000;

function rememberedRow(account: string, rowKey: string): MetaPreview[] | undefined {
  const key = `${account}|${rowKey}`;
  const hit = ROW_MEMO.get(key);
  if (hit && Date.now() - hit.at >= ROW_MEMO_TTL_MS) {
    ROW_MEMO.delete(key);
    return undefined;
  }
  return hit?.items;
}

/** An empty answer forgets the row: remembered, it would hide a row that may
 *  have items by the next visit. */
function rememberRow(account: string, rowKey: string, items: MetaPreview[]): void {
  const key = `${account}|${rowKey}`;
  ROW_MEMO.delete(key);
  if (items.length === 0) return;
  ROW_MEMO.set(key, { items, at: Date.now() });
  while (ROW_MEMO.size > ROW_MEMO_CAP) ROW_MEMO.delete(ROW_MEMO.keys().next().value as string);
}

// Module level, not in the component: Addons > Refresh fires this while Home
// is unmounted.
if (typeof window !== "undefined") {
  window.addEventListener("aura:addon-manifest-refreshed", () => ROW_MEMO.clear());
}

/** Module-level cache of resolved hero-logo URLs keyed by
 *  `${media_type}:${id}`. Survives HomeView remounts (which happen when
 *  the user navigates away to Library / Search / Settings and back) so
 *  the carousel renders with logos on first paint instead of flashing
 *  the bare h2 fallback while the meta-detail re-derivation runs. The
 *  underlying meta details are already cached in metaCache (24 h TTL,
 *  persisted to localStorage), but the per-item logo extraction was
 *  React-state-only and reset on unmount. */
const HERO_LOGO_MEMO = new Map<string, string | null>();
/** HERO_LOGO_MEMO's cap: a session that cycles hero sources keeps adding ten
 *  ids per source. The oldest go first; one evicted is re-read through
 *  metaCache (24 h cache), so nothing is fetched twice. */
const HERO_LOGO_MEMO_CAP = 120;

/** The hero source last shown (one entry, at most 10 previews), so coming
 *  back to Home puts the same hero up on the first frame instead of waiting
 *  for the rows and landing on whichever row answers first (heroSource.ts).
 *  Seeded with gen -1, which no row build matches, so the new build's own
 *  decision still replaces it (keeping it as is when it is the same row with
 *  the same titles). */
let HERO_SOURCE_MEMO: { account: string; source: HeroSource<MetaPreview> } | null = null;

/** Catalog ids that an addon's manifest declares but its catalog
 *  handler doesn't recognise. AIOMetadata ships `calendar-videos` in
 *  its manifest yet logs `[Catalog] WARN Received request for unknown
 *  catalog prefix: calendar-videos` for every fetch, then caches an
 *  empty result. Skipping the request locally avoids the round-trip
 *  AND stops flooding the addon's logs. Set kept tight (single id) so
 *  legitimate catalog ids don't get filtered out by a heuristic match. */
const CATALOG_ID_DENYLIST = new Set<string>([
  "calendar-videos",
]);
/** AIOStreams re-serves a wrapped addon's catalogs under a 7-hex instance
 *  prefix ("2fce3b0.calendar-videos"), so the denylist is matched on the id
 *  without it. */
function isDenylistedCatalog(id: string): boolean {
  return CATALOG_ID_DENYLIST.has(id) || CATALOG_ID_DENYLIST.has(id.replace(/^[0-9a-f]{7}\./, ""));
}
import SearchBar from "../SearchBar";
import SearchView from "./SearchView";
import { withTypeSuffix } from "../aiometadata";
import {
  loadAuraSettings, HOME_RELEVANT_SETTING_KEYS, SEARCH_RELEVANT_SETTING_KEYS, settingsChangeIncludes, type AuraSettings,
} from "../auraSettings";
import { electHomeAddons, electMetaAddons, electSearchAddons } from "../addonElection";
// FilterBar moved to per-view sidebars (CatalogPageView, LibraryView,
// QueueView, DiscoverView) — Home now only emits the unfiltered row list.

/** The current values of `keys` as one string, to tell a change that names no
 *  keys from one that touched them. */
function settingsSignature(keys: Set<keyof AuraSettings>): string {
  const s = loadAuraSettings();
  return JSON.stringify([...keys].map((k) => s[k] ?? null));
}

// ---------------------------------------------------------------------------
// Cinema Flow data shape
// ---------------------------------------------------------------------------

interface ManifestCache {
  name: string;
  catalogs: CatalogInfo[];
  has_search: boolean;
}

/** Where a row's catalog request stands. `pending` is both "queued" (the
 *  window has not come near it yet) and "in flight"; both draw the
 *  skeleton. `failed` is kept apart from an `ok` row with no items: an empty
 *  catalog hides its row as it always has, a failed one keeps its place and
 *  offers Retry instead of silently vanishing. */
type RowStatus = "pending" | "ok" | "failed";

interface CatalogRow {
  /** `${addonUrl}|${type}-${id}`: the React key, and what the fetch queue
   *  tracks a row by. */
  key: string;
  /** addon URL the catalog belongs to (used for the row key + future click handlers). */
  addonUrl: string;
  /** The addon's place in the source order, which is the row order. */
  rank: number;
  /** addon display name — prefixed onto the row title to disambiguate sources. */
  addonName: string;
  catalog: CatalogInfo;
  items: MetaPreview[];
  status: RowStatus;
  /** The build generation this row belongs to. The queue starts only rows
   *  of the current generation: the build effect bumps it one render before
   *  the new list lands, and a queue pass in between must not start the OLD
   *  list's rows under the new generation (their keys would be marked
   *  started, and the same keys in the new list then never fetched). */
  gen: number;
  /** The hero walk (see the fetch queue) requested this row outside the row
   *  window and it failed. That try was speculative, so the row went back to
   *  `pending` rather than to a Retry the user would have to click: the
   *  window fetches it once, as usual, when it gets near. The walk itself
   *  skips it, which is what keeps the walk to one pass over the list. */
  walked?: boolean;
  /** Set by Retry: this row's next request passes `force`, skipping Rust's
   *  per-catalog soft-fail cooldown, because the user asked for the
   *  network. Window-driven requests leave it off, so scrolling never
   *  re-pays a 20 s timeout on a catalog that just timed out. */
  retry?: boolean;
  /** `items` are the last visit's (ROW_MEMO) and this build's own answer is
   *  still to come. The row shows them (`status` is `ok`), but the fetch queue
   *  starts it like a pending row and the hero does not count it as answered
   *  (heroSource.ts). The answer replaces the items; a failure keeps them. */
  revalidate?: boolean;
}

/** A half-open range of row indexes, `end` exclusive. */
interface RowRange {
  start: number;
  end: number;
}

const INITIAL_WANT: RowRange = { start: 0, end: HOME_INITIAL_ROWS };

interface Props {
  addons: AddonEntry[];
  session: UserSession | null;
  library: LibraryItem[];
  /** Click handler for any catalog poster — opens the DetailView in
   *  the default "ignore resume hint" mode (episodes-list-first for
   *  series, streams for movies). */
  onSelectMeta?: (meta: MetaPreview) => void;
  /** CW-specific click handler — preserves the resume hint so the
   *  user lands directly on the streams panel for their last-watched
   *  episode. CW tiles use this; everything else uses onSelectMeta. */
  onSelectFromCW?: (meta: MetaPreview) => void;
  /** Increment to clear the active search (Home re-clicked while on Home). */
  resetKey?: number;
  /** When set, immediately activates this search (from a deep-link). Cleared
   *  by calling onExternalQueryConsumed after the query is picked up. */
  externalQuery?: string | null;
  onExternalQueryConsumed?: () => void;
  /** Home is mounted but not seen (a Detail page over it, or playback): the
   *  hero holds its slide instead of auto-advancing. */
  heroPaused?: boolean;
}

// ---------------------------------------------------------------------------
// HomeView - Cinema Flow
//
// Which addons feed Home, and in what order, is electHomeAddons' call
// (addonElection.ts): every catalog addon in Addons-page order, or the
// Settings "Home Catalog Sources" override when one is set. Each elected
// addon contributes every home-eligible catalog in its manifest's order.
//
// An <ErrorBoundary> wraps the whole view, so a row that throws while
// rendering falls back to a small diagnostic card instead of a blank Home.
// ---------------------------------------------------------------------------

function HomeViewShell(props: Props) {
  return (
    <ErrorBoundary scope="Home">
      <HomeViewBody {...props} />
    </ErrorBoundary>
  );
}

/** Every prop by identity except `onExternalQueryConsumed`. Home stays
 *  mounted under a Detail page and under playback, and App re-renders on
 *  every playback position tick (usePlayback's `time`), passing that
 *  callback as a fresh inline closure each time: without this, every tick
 *  re-rendered all of Home (the Continue Watching filter and sort over the
 *  whole library, the search bar, the row list) for nothing. The callback is
 *  only called from the effect that runs when `externalQuery` changes, and a
 *  change there re-renders with the fresh callback, so skipping it otherwise
 *  can never call a stale one. Any other (future) prop is compared. */
function sameHomeProps(a: Props, b: Props): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof Props>;
  for (const k of keys) {
    if (k === "onExternalQueryConsumed") continue;
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}

const HomeView = memo(HomeViewShell, sameHomeProps);
export default HomeView;

function HomeViewBody({
  addons, session, library, onSelectMeta, onSelectFromCW, resetKey,
  externalQuery, onExternalQueryConsumed, heroPaused,
}: Props) {
  /** Active committed search query — set on Enter, cleared when input empties. */
  const [activeQuery, setActiveQuery] = useState<string | null>(null);

  // Force a re-render when the user marks/unmarks any item as watched
  // — the CW filter below reads through `isManuallyWatched(...)` and
  // we want the row to reflect the toggle without waiting for an
  // unrelated state change. The version counter is opaque; each change
  // bumps it and React reconciles. Same pattern for the auto-bumped
  // tracker so the CW row drops a series the moment its watched flag
  // gets recheck-flipped.
  const [manualVersion, setManualVersion] = useState(0);
  useEffect(
    () => onManualWatchedChange(() => setManualVersion((v) => v + 1)),
    [],
  );
  useEffect(
    () => onAutoBumpedChange(() => setManualVersion((v) => v + 1)),
    [],
  );
  void manualVersion; // used purely as a re-render trigger

  // Clear search whenever the parent signals a "Home" re-click.
  useEffect(() => { setActiveQuery(null); }, [resetKey]);

  // Consume an externally-pushed query (e.g. from a deep-link).
  useEffect(() => {
    if (!externalQuery) return;
    setActiveQuery(externalQuery);
    onExternalQueryConsumed?.();
  }, [externalQuery]); // eslint-disable-line react-hooks/exhaustive-deps

  // Broadcast search activity so src/app/useDiscordPresence.ts can drive
  // Discord RPC. Sent as a
  // custom event rather than a callback prop because the only consumer is the
  // top-level RPC hook — no need to thread state through every parent. The
  // cleanup intentionally does NOT clear: when the user navigates away from
  // Home, App's `activeView` change is what dictates the next RPC, not Home's
  // unmount; firing `null` here would race with that path.
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent("aura:home-search-changed", {
        detail: { query: activeQuery ?? null },
      }),
    );
  }, [activeQuery]);
  /** Every home-eligible catalog of every elected source, in row order,
   *  including rows whose catalog came back empty. `shownRows` below is
   *  what renders. */
  const [rows, setRows] = useState<CatalogRow[]>([]);
  /** `rows` holds the current build's list (false from the start of a
   *  rebuild until the first source with rows has laid them out). The
   *  hero keeps what it shows until then (heroSource.ts). */
  const [rowsBuilt, setRowsBuilt] = useState(false);
  /** Every source's manifest has answered or failed. Until then `rows` may
   *  hold only the first sources' rows, so an empty list is not yet "no rows"
   *  and rows that all came back empty are not yet "no hero". */
  const [manifestsIn, setManifestsIn] = useState(false);
  /** HERO_SETTLE_MS have passed since this build's first row with items:
   *  an earlier row still in flight no longer holds the hero back. */
  const [heroGraceOver, setHeroGraceOver] = useState(false);
  const [bootstrapped, setBootstrapped] = useState(false);
  /** The row window (the rows in or near the viewport), as indexes into
   *  `shownRows`. The fetch queue works through these (plus
   *  HOME_FETCH_AHEAD) first. A row pinned by its open View-all popup can
   *  be mounted outside the window; it is not part of this range. */
  const [want, setWant] = useState<RowRange>(INITIAL_WANT);
  /** Bumped whenever the row list is rebuilt, so a catalog answer that
   *  arrives for a superseded list is dropped instead of written into
   *  whichever row now sits at its key. */
  const fetchGenRef = useRef(0);
  /** Row keys requested in this generation and not failed: queued rows are
   *  never requested twice, and a row that scrolled away keeps its answer,
   *  so scrolling back never refetches. A failure leaves the set, so the
   *  row's Retry is the one way back into the queue (or, for a walked row,
   *  the window reaching it; see CatalogRow.walked). */
  const fetchStartedRef = useRef<Set<string>>(new Set());
  /** Requests of this generation still in flight. */
  const fetchInflightRef = useRef(0);
  /** Whose rows and hero these are: the library cache's short auth-key prefix,
   *  memory only. The ref holds the one the current row list was built under,
   *  which is the one its answers are remembered for (ROW_MEMO). */
  const accountTag = session?.auth_key?.slice(0, 12) ?? "";
  const rowsAccountRef = useRef(accountTag);
  /** Fires `aura:home-ready` exactly once per HomeView mount, after the first
   *  `bootstrapped` transition, so App.tsx can lower the boot splash only when
   *  catalog data has actually settled. */
  const homeReadyFiredRef = useRef(false);
  /** Whether the data behind the first view has settled, as of the last commit
   *  (assigned below), for the splash wait. */
  const firstViewSettledRef = useRef<() => boolean>(() => false);
  /** Lets us re-derive the active source list when settings change in another tab. */
  const [settingsTick, setSettingsTick] = useState(0);
  /** Bumped only by a Search Providers change; see the listener below. */
  const [searchTick, setSearchTick] = useState(0);
  // Per-row filtering moved off the home grid; see FilterBar comment above.

  // Signal App.tsx that the home view has fully settled so the boot splash
  // can fade.  Fires only on the FIRST bootstrapped transition per mount;
  // subsequent re-bootstraps (e.g. settings changes) are silent so navigating
  // away and back doesn't re-trigger the splash.
  useEffect(() => {
    if (!bootstrapped || homeReadyFiredRef.current) return;
    homeReadyFiredRef.current = true;
    // The splash hides the hero mounting and the posters fading in: lifted
    // 200 ms after the first row it faded WHILE images were still popping in,
    // a flicker behind the cross-dissolve. So it lifts when the first view is
    // really drawn, and after BOOT_ART_CAP_MS at the latest. Watched only
    // while the splash is up; a later Home mount just sends the signal.
    const t0 = performance.now();
    let poll: number | undefined;
    const lift = (why: string) => {
      window.clearInterval(poll);
      window.clearTimeout(cap);
      if (poll !== undefined) {
        console.debug(`[home] splash lifts ${Math.round(performance.now() - t0)} ms after the first row (${why})`);
      }
      window.dispatchEvent(new CustomEvent("aura:home-ready"));
    };
    const cap = window.setTimeout(() => lift("cap"), BOOT_ART_CAP_MS);
    if (document.querySelector(".aura-splash-logo")) {
      poll = window.setInterval(() => {
        const scroller = leadRef.current?.closest<HTMLElement>(".aura-page-scroller");
        if (scroller && firstViewSettledRef.current() && firstViewDrawn(scroller)) {
          lift("first view drawn");
        }
      }, BOOT_ART_POLL_MS);
    }
    return () => {
      window.clearInterval(poll);
      window.clearTimeout(cap);
    };
  }, [bootstrapped]);

  // Listen for cross-component settings changes. Only home-relevant
  // setting keys (default-home-addon, additional-home-addons, hero
  // catalog override, stream addon list) bump settingsTick — flips
  // like subtitle styling, loudness normalization, reduce motion,
  // theme, etc. all dispatch `aura:settings-changed` too, and without
  // this filter every unrelated flip caused a full re-fetch of the
  // entire home grid (visible as the AIOMetadata "AI Recommendations"
  // catalog re-firing on subtitle-style saves and similar idle
  // events). An event with no detail.keys (the player's subtitle and
  // AuraSkip menus, a settings reset, a backup restore, a storage event)
  // counts only when the values really differ: Home stays mounted under the
  // player, and every step of a subtitle slider rebuilt it and re-requested
  // its catalogs.
  // Search Providers bumps its own searchTick instead, so a cloud pull
  // that changes only the search list leaves the grid and hero alone.
  useEffect(() => {
    let homeSig = settingsSignature(HOME_RELEVANT_SETTING_KEYS);
    let searchSig = settingsSignature(SEARCH_RELEVANT_SETTING_KEYS);
    const onChange = (e: Event) => {
      const home = settingsSignature(HOME_RELEVANT_SETTING_KEYS);
      const search = settingsSignature(SEARCH_RELEVANT_SETTING_KEYS);
      const keyed = Array.isArray((e as CustomEvent<{ keys?: string[] } | null>).detail?.keys);
      if (keyed ? settingsChangeIncludes(e, SEARCH_RELEVANT_SETTING_KEYS) : search !== searchSig) {
        setSearchTick((t) => t + 1);
      }
      if (keyed ? settingsChangeIncludes(e, HOME_RELEVANT_SETTING_KEYS) : home !== homeSig) {
        setSettingsTick((t) => t + 1);
      }
      homeSig = home;
      searchSig = search;
    };
    // Same path as a settings change, but triggered when an addon's
    // manifest is refreshed (post-configure auto-refresh, or the user
    // clicking the Refresh icon) so home rows reflect newly-enabled
    // catalogs without waiting for an unrelated setting flip.
    const onManifestRefresh = () => setSettingsTick((t) => t + 1);
    window.addEventListener("aura:settings-changed", onChange);
    window.addEventListener("storage", onChange);
    window.addEventListener("aura:addon-manifest-refreshed", onManifestRefresh);
    // Rust's event of the same name: a day-old manifest was laid out at once
    // (`allowStale`) and the fresh copy lists other rows. Not re-sent as the
    // window event, which forgets the remembered rows.
    const unlisten = listen("aura:addon-manifest-refreshed", onManifestRefresh);
    return () => {
      void unlisten.then((off) => off()).catch(() => {});
      window.removeEventListener("aura:settings-changed", onChange);
      window.removeEventListener("storage", onChange);
      window.removeEventListener("aura:addon-manifest-refreshed", onManifestRefresh);
    };
  }, []);

  // `bootstrapped` flips as soon as the FIRST row resolves (or 1.5 s
  // elapses, whichever comes first). Earlier this awaited every catalog,
  // which let one slow addon (debrid mirror under load → 10 s reqwest
  // timeout) hold the splash for the full timeout. The 8 s safety valve in
  // App.tsx::aura:home-ready still catches the absolute worst case but is
  // no longer the primary gate. Setting it again is a no-op.
  const markBootstrapped = () => setBootstrapped(true);

  // Build the row list from the elected sources' manifests. Only the
  // manifests are fetched here (24 h cached on the Rust side), all at once;
  // each source's rows are laid out as soon as its manifest and those of the
  // sources before it are in, so one slow addon holds back only the rows
  // after its own. The catalogs themselves go through the queue below.
  useEffect(() => {
    // A new list: drop whatever the previous one still has in flight.
    fetchGenRef.current += 1;
    const gen = fetchGenRef.current;
    fetchStartedRef.current = new Set();
    fetchInflightRef.current = 0;
    rowsAccountRef.current = accountTag;
    setWant(INITIAL_WANT);
    setHeroGraceOver(false);
    if (addons.length === 0) {
      setRows([]);
      setRowsBuilt(true);
      setManifestsIn(true);
      setBootstrapped(true);
      return;
    }
    let cancelled = false;
    let bootstrapFallback: number | undefined;
    let retryTimer: number | undefined;
    const sources = electHomeAddons(addons);
    if (sources.length === 0) {
      setRows([]);
      setRowsBuilt(true);
      setManifestsIn(true);
      setBootstrapped(true);
      return;
    }
    setRowsBuilt(false);
    setManifestsIn(false);

    setRows([]); // reset for the new source list

    const readManifest = (a: AddonEntry) =>
      invoke<ManifestCache>("get_addon_manifest", { addonUrl: a.url, allowStale: true }).catch(() => null);
    // First occurrence wins: the same catalog declared twice in one
    // manifest (or one addon URL listed twice) would otherwise mint two
    // rows with one key.
    const seen = new Set<string>();

    // Lay out one source's rows, in source order. Rows already there keep
    // what they hold. Search-only catalogs (Stremio extras: { name: "search",
    // isRequired: true }) can't be browsed without a query, so Home skips
    // them entirely.
    // Also skip catalogs whose ids are in CATALOG_ID_DENYLIST above:
    // these are entries declared in the addon's manifest that the
    // addon's catalog handler doesn't actually serve. Fetching them
    // floods the addon's logs with `[Catalog] WARN Received request
    // for unknown catalog prefix` warnings while always returning
    // empty. AIOMetadata's `calendar-videos` is the canonical case;
    // extend this list as more addon manifest bugs are observed.
    const layOut = (rank: number, manifest: ManifestCache): boolean => {
      const addon = sources[rank];
      const added: CatalogRow[] = [];
      for (const c of manifest.catalogs) {
        if (c.is_search_only) continue;
        // AIOMetadata's "enabled but hidden from home" toggle, plus
        // every Stremio Discover-only catalog convention, surfaces
        // as a required-without-default extra. The Rust manifest
        // parser computes is_hidden_from_home; we just skip those
        // rows here. The Discover tab still picks them up.
        if (c.is_hidden_from_home) continue;
        if (isDenylistedCatalog(c.id)) continue;
        const key = `${addon.url}|${c.media_type}-${c.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const remembered = rememberedRow(accountTag, key);
        added.push({
          key,
          addonUrl:   addon.url,
          rank,
          addonName:  manifest.name || addon.name,
          catalog:    c,
          items:      remembered ?? [],
          status:     remembered ? "ok" : "pending",
          revalidate: remembered !== undefined,
          gen,
        });
      }
      if (added.length === 0) return false;
      setRows((prev) => {
        const at = prev.findIndex((r) => r.rank > rank);
        return at < 0 ? [...prev, ...added] : [...prev.slice(0, at), ...added, ...prev.slice(at)];
      });
      return true;
    };

    (async () => {
      const reads = sources.map(readManifest);
      const failed: number[] = [];
      let laidOut = false;
      for (let i = 0; i < reads.length; i++) {
        const manifest = await reads[i];
        if (cancelled) return;
        if (!manifest) {
          failed.push(i);
        } else if (layOut(i, manifest) && !laidOut) {
          laidOut = true;
          setRowsBuilt(true);
          bootstrapFallback = window.setTimeout(markBootstrapped, 1500);
        }
      }
      setManifestsIn(true);
      if (!laidOut) {
        // No catalog rows at all: nothing will ever settle, so the
        // splash must not wait for one.
        setRowsBuilt(true);
        setBootstrapped(true);
      }
      if (failed.length === 0) return;
      // One more try, once per build (see MANIFEST_RETRY_MS).
      await new Promise<void>((resolve) => { retryTimer = window.setTimeout(resolve, MANIFEST_RETRY_MS); });
      if (cancelled) return;
      const again = failed.map((i) => readManifest(sources[i]));
      for (let k = 0; k < again.length; k++) {
        const manifest = await again[k];
        if (cancelled) return;
        if (manifest) layOut(failed[k], manifest);
      }
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(bootstrapFallback);
      window.clearTimeout(retryTimer);
    };
  }, [addons, settingsTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // User-chosen hero catalog override. When set, the hero band fetches
  // its OWN copy of the catalog (independent of the home grid's row
  // pipeline) so the user can pin a Discover-only / hidden-from-home
  // catalog as the hero source without surfacing it in the grid below.
  // `null` means "fall back to first row" (the default since 0.6.x).
  // Declared ahead of the fetch queue, which reads both: the default hero
  // is what makes it look past the row window.
  const heroCatalogPref = useMemo(
    () => loadAuraSettings().heroCatalog,
    [settingsTick],
  );
  // Hero entirely disabled by the user (the "Disable" picker item). When true
  // the banner is hidden AND none of its catalog / logo fetches run.
  const heroDisabled = useMemo(
    () => loadAuraSettings().heroDisabled,
    [settingsTick],
  );

  // The rows that render: an `ok` row whose catalog came back empty hides
  // itself, as it always has. A failed row stays, with its Retry.
  const shownRows = useMemo(
    () => rows.filter((r) => r.status !== "ok" || r.items.length > 0),
    [rows],
  );

  const handleWindowChange = useCallback((start: number, end: number) => {
    setWant((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);

  // Answer one row. A superseded generation's answer is dropped, and does
  // not free a slot: the counter was reset along with the list. The write
  // matches the generation as well as the key, so it lands on the row it
  // was requested for or nowhere. Settling ends a Retry's `force`. Anything
  // but `ok` (a failure, or a walked row sent back to pending) leaves the
  // started set, so the row can be requested again. A remembered row
  // (CatalogRow.revalidate) whose request failed keeps what it shows, and its
  // memo entry keeps its age; one whose answer matches keeps its items array,
  // so nothing re-renders.
  const settleRow = (
    key: string,
    gen: number,
    patch: Pick<CatalogRow, "items" | "status" | "walked">,
  ) => {
    if (gen !== fetchGenRef.current) return;
    fetchInflightRef.current -= 1;
    if (patch.status === "ok") rememberRow(rowsAccountRef.current, key, patch.items);
    else fetchStartedRef.current.delete(key);
    setRows((prev) => prev.map((r) => {
      if (r.key !== key || r.gen !== gen) return r;
      if (!r.revalidate) return { ...r, ...patch, retry: false };
      const keep = patch.status !== "ok" || JSON.stringify(patch.items) === JSON.stringify(r.items);
      return { ...r, items: keep ? r.items : patch.items, revalidate: false };
    }));
    markBootstrapped();
  };

  // The fetch queue. Walks the wanted rows (the row window, plus
  // HOME_FETCH_AHEAD past its end) in row order and starts pending ones (and
  // remembered ones, which show the last visit's items meanwhile) until
  // HOME_FETCH_CONCURRENCY are in flight. It re-runs whenever a row settles or
  // the window moves, which is what keeps it draining. Only rows of the
  // current generation start (see CatalogRow.gen).
  //
  // The default hero is the one reason to look past the window. With no
  // hero catalog pinned, the hero is the first row with items, and that must
  // not depend on where the window sits: if the rows near it produce nothing
  // (the first addon's catalogs all failing, say), the hero would never
  // appear. So while no row has answered with items, a slot the rows near the
  // window do not need goes to the next pending row past it, in row order, at
  // the same concurrency, until one has items or every row has been tried. After
  // that, a row the window never reaches is never requested. A walked row
  // that fails is not failed for good: the user never asked for it, and its
  // addon may well be back by the time they scroll there. It returns to
  // `pending` as `walked`, the walk passes over it from then on, and the
  // window fetches it the ordinary way when it comes near.
  //
  // Each catalog is fetched with `limit = HOME_VISIBLE_CAP` so the home
  // payload only carries enough items for the visible row cells. Wire
  // bytes are unchanged (Stremio addons return one page = up to 100 items
  // regardless), but Rust's per-meta sanitisation runs only on the kept
  // slice, and the React tree holds 10 items per row instead of 100. The
  // remaining items come in lazily via `fetch_catalog_paginated` when the
  // user opens View all on a specific row.
  useEffect(() => {
    const gen = fetchGenRef.current;
    const near = shownRows.slice(want.start, want.end + HOME_FETCH_AHEAD);
    const heroWaiting = !heroDisabled && !heroCatalogPref
      && !shownRows.some((r) => r.items.length > 0 && !r.revalidate);
    const candidates = near.map((row) => ({ row, walk: false }));
    if (heroWaiting) {
      for (const row of shownRows) {
        if (!row.walked) candidates.push({ row, walk: true });
      }
    }
    const starting: typeof candidates = [];
    for (const c of candidates) {
      if (fetchInflightRef.current + starting.length >= HOME_FETCH_CONCURRENCY) break;
      const { row } = c;
      const wanted = row.status === "pending" || row.revalidate === true;
      if (row.gen !== gen || !wanted || fetchStartedRef.current.has(row.key)) {
        continue;
      }
      // Recorded before any request goes out, so a second pass of this
      // effect before the answers land (StrictMode, or a window change)
      // cannot start the same row again, and the hero walk, which meets
      // the rows near the window twice, starts each once (as `walk: false`,
      // since the near rows come first).
      fetchStartedRef.current.add(row.key);
      starting.push(c);
    }
    fetchInflightRef.current += starting.length;
    for (const { row, walk } of starting) {
      invoke<MetaPreview[]>("fetch_catalog", {
        addonUrl:    row.addonUrl,
        catalogType: row.catalog.media_type,
        catalogId:   row.catalog.id,
        limit:       HOME_VISIBLE_CAP,
        // A walked row the window now reaches skips Rust's per-catalog
        // soft-fail cooldown once: its walk request may have failed moments
        // ago, and without this the cooldown refuses it unsent and it lands
        // on Retry although the addon may be back. The user scrolling to it
        // is as deliberate as pressing Retry, and it happens once per row
        // (it settles ok or failed, never back to pending, from here).
        force:       row.retry === true || (!walk && row.walked === true),
      })
        .then((items) => settleRow(row.key, gen, { items, status: "ok" }))
        .catch(() => settleRow(row.key, gen, walk
          ? { items: [], status: "pending", walked: true }
          : { items: [], status: "failed" }));
    }
  }, [shownRows, want, heroCatalogPref, heroDisabled]); // eslint-disable-line react-hooks/exhaustive-deps

  // Retry one failed row: back to pending, so the queue picks it up on its
  // next pass (it is in the window, since its Retry button was just
  // clicked), flagged `retry` so that request really goes to the network:
  // a timeout or connect failure arms Rust's 30 s per-catalog cooldown, and
  // without `force` the retry would be refused by that cooldown unsent.
  // Only a FAILED row moves, so a repeat call while the retry is in flight
  // cannot queue it twice.
  const retryRow = useCallback((key: string) => {
    setRows((prev) => prev.map((r) => (
      r.key === key && r.status === "failed" ? { ...r, status: "pending", retry: true } : r
    )));
  }, []);

  // Memoize search-addon resolution. electSearchAddons() builds a fresh
  // array every call, and these were previously inlined into the JSX
  // (passed straight to SearchBar / SearchView). Each parent render produced
  // a new array reference, which retriggered SearchView's
  // `useEffect(..., [addons, query])` → setState → re-render → loop. In
  // production this manifested as `global_search_grouped` firing in a tight
  // loop AFTER a stream was already playing (HomeView stayed mounted under
  // the player overlay), eventually crashing with React's
  // "Maximum update depth exceeded". Recompute only when the addon list
  // actually changes or the user mutates search-provider settings
  // (searchTick; settingsTick covers a manifest refresh).
  const submitSearchAddons = useMemo(
    () => electSearchAddons(addons),
    [addons, settingsTick, searchTick],
  );

  /** The carousel key of the pinned hero catalog, when one is pinned. */
  const heroPinKey = heroCatalogPref
    ? `pinned:${heroCatalogPref.addonUrl}|${heroCatalogPref.mediaType}-${heroCatalogPref.catalogId}`
    : null;
  /** The pinned catalog's answer, tagged with the catalog it answers, so a
   *  newly pinned catalog never shows the previous pin's slides. */
  const [heroOverride, setHeroOverride] = useState<{ forKey: string; items: MetaPreview[] } | null>(null);
  /** The pinned catalog's display name, tagged like heroOverride: a pin
   *  change must never put the new catalog's name over the old one's slides
   *  (its manifest is cached and usually answers before its catalog). Not
   *  cleared on a re-run for the SAME pin (every settings tick re-runs the
   *  effect), so the chip does not blink. */
  const [heroOverrideLabel, setHeroOverrideLabel] = useState<{ forKey: string; label: string } | null>(null);
  useEffect(() => {
    // Hero off, or no override catalog pinned → nothing to fetch.
    if (heroDisabled || !heroCatalogPref) {
      setHeroOverride(null);
      setHeroOverrideLabel(null);
      return;
    }
    let cancelled = false;
    const forKey = `pinned:${heroCatalogPref.addonUrl}|${heroCatalogPref.mediaType}-${heroCatalogPref.catalogId}`;
    invoke<MetaPreview[]>("fetch_catalog", {
      addonUrl:    heroCatalogPref.addonUrl,
      catalogType: heroCatalogPref.mediaType,
      catalogId:   heroCatalogPref.catalogId,
    })
      .then((items) => { if (!cancelled) setHeroOverride({ forKey, items }); })
      .catch(() => { if (!cancelled) setHeroOverride({ forKey, items: [] }); });
    invoke<{ name: string; catalogs: { id: string; media_type: string; name: string }[] }>(
      "get_addon_manifest",
      { addonUrl: heroCatalogPref.addonUrl },
    )
      .then((m) => {
        if (cancelled) return;
        const cat = m.catalogs.find((c) =>
          c.id === heroCatalogPref.catalogId && c.media_type === heroCatalogPref.mediaType,
        );
        if (cat) setHeroOverrideLabel({ forKey, label: withTypeSuffix(cat.name, cat.media_type) });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [heroCatalogPref, heroDisabled]);

  // ---- The hero's source (heroSource.ts) ----------------------------------
  // The default source is the first row with items, but only once every row
  // before it has answered (or HERO_SETTLE_MS after this build's first row
  // with items): rows answer in completion order, and taking "the first row
  // with items" on every render put row 2's first slide up, then row 0's,
  // each a fresh mount with its own art and bleed (the "hero cycles through
  // slides on load" report). The fetch queue walks past the row window until
  // a row has items, so the hero does not wait on the window's rows. A row on
  // its remembered items has not answered yet: the last hero stays up
  // (HERO_SOURCE_MEMO) until a live answer decides.
  const anyRowFilled = rows.some((r) => r.items.length > 0 && !r.revalidate);
  useEffect(() => {
    if (!anyRowFilled || heroGraceOver) return;
    const t = setTimeout(() => setHeroGraceOver(true), HERO_SETTLE_MS);
    return () => clearTimeout(t);
  }, [anyRowFilled, heroGraceOver]);

  // What the hero SHOWS: latched, one source per row build. A rebuild (a new
  // `addons` array at warm start and again after the account sync, a
  // manifest refresh, a settings tick) keeps the hero up instead of
  // unmounting it, and its decision keeps the very same object when it is
  // the same row with the same titles, so the carousel neither remounts nor
  // re-renders. Coming back to Home starts from the last source shown
  // (HERO_SOURCE_MEMO), when it is still the same kind of source and the
  // same account: the next account's Home must not open on the previous
  // account's (possibly personalised) catalog while its own rows load.
  const [heroSource, setHeroSource] = useState<HeroSource<MetaPreview> | null>(() => {
    const m = HERO_SOURCE_MEMO;
    if (!m || heroDisabled || m.account !== accountTag) return null;
    if (m.source.pinned ? m.source.key !== heroPinKey : heroPinKey !== null) return null;
    return { ...m.source, gen: -1 };
  });

  // What this render's data says the hero should be: `undefined` while it
  // is not decided (a pinned catalog not answered yet, a rebuild in flight,
  // an earlier row still loading), `null` for no hero (disabled, or a build
  // with no row items). A pinned catalog never falls back to the first row
  // while it loads.
  let heroCandidate: HeroCandidate<MetaPreview>;
  if (heroDisabled) {
    heroCandidate = null;
  } else if (heroPinKey) {
    // A source shown for another key (the previous pin, or the first row
    // before a pin) is dropped at once rather than latched while this pin
    // loads: a pinned catalog shows nothing until its own answer.
    heroCandidate = heroOverride && heroOverride.forKey === heroPinKey
      ? { key: heroPinKey, gen: -1, pinned: true, label: null, items: heroOverride.items }
      : heroSource && heroSource.key !== heroPinKey ? null : undefined;
  } else if (!rowsBuilt) {
    heroCandidate = undefined;
  } else {
    const row = settledHeroRow(rows, heroGraceOver);
    heroCandidate = row
      ? {
          key: row.key, gen: row.gen, pinned: false, items: row.items,
          label: withTypeSuffix(row.catalog.name, row.catalog.media_type),
        }
      // Every row so far came back empty, but a later source may still fill.
      : row === null && !manifestsIn ? undefined : row;
  }

  const shownHeroSource = nextHeroSource(heroSource, heroCandidate);
  // Adjusting state during render (React re-runs this render before it
  // commits, so nothing shows the old value); nextHeroSource returns its
  // input unchanged once it holds, so this converges in one pass.
  if (shownHeroSource !== heroSource) setHeroSource(shownHeroSource);
  // Keyed on the source alone: tagged with the account it was latched
  // under, so a source still up after a switch is never re-tagged as the
  // new account's.
  useEffect(() => {
    HERO_SOURCE_MEMO = heroSource ? { account: accountTag, source: heroSource } : null;
  }, [heroSource]); // eslint-disable-line react-hooks/exhaustive-deps

  // The hero's slides: the source's first ten art-bearing items. Empty when
  // there is no source (the hero is disabled or not decided yet), which
  // both hides the banner and skips the per-item logo fetches below.
  const heroSourceItems = shownHeroSource?.items;
  const heroItemsRaw: MetaPreview[] = useMemo(
    () => (heroSourceItems ?? [])
      .filter((it) => it.background ?? it.fanart ?? it.backdrop ?? it.poster)
      .slice(0, 10),
    [heroSourceItems],
  );

  /** Identity of the hero's source, for keying the carousel. */
  const heroSourceKey = shownHeroSource?.key ?? "no-hero-source";

  /** Display name of the catalog the hero is pulled from: a subtle top-left
   *  chip on the hero card. Empty when there is no resolved source. */
  const heroSourceLabel: string | null = shownHeroSource?.pinned
    ? (heroOverrideLabel && heroOverrideLabel.forKey === shownHeroSource.key ? heroOverrideLabel.label : null)
    : (shownHeroSource?.label ?? null);

  // Catalog responses don't carry the `logo` field — only meta-detail does.
  // Without this, the hero falls back to plain `<h2>{name}</h2>` instead of
  // the stylized text-logo art for the title. Fetch detail per hero item
  // (capped at 5) and stash the resolved logo in a per-component cache.
  //
  // We route through `metaCache.getMetaDetail` rather than calling
  // `invoke("fetch_meta_detail")` directly — that gives us a 24 h
  // module-level cache (survives HomeView remounts) AND `dedupedInvoke`
  // dedupe for concurrent requests with the same key. Production logs
  // showed the OLD direct-invoke version firing 5 IDs × 8 times in
  // 700 ms because `heroLogoCache` was in the effect's deps and every
  // cache update re-ran the effect, re-firing every still-in-flight
  // fetch. Routing through metaCache short-circuits all of that — even
  // if our local effect somehow re-fires, the module cache returns the
  // already-resolved value with zero round-trips.
  // Hydrate the React-state mirror from the module-level cache so a
  // remount renders with logos on the very first paint instead of
  // waiting for the effect to refetch + setState. The state mirror
  // exists (rather than reading HERO_LOGO_MEMO directly in the
  // useMemo) because Maps don't trigger React re-renders on mutation;
  // we need a setState-driven dependency for the heroItems useMemo.
  const [heroLogoCache, setHeroLogoCache] = useState<Record<string, string | null>>(
    () => Object.fromEntries(HERO_LOGO_MEMO.entries()),
  );
  useEffect(() => {
    let cancelled = false;
    const fetchOne = async (item: MetaPreview) => {
      const key = `${item.media_type}:${item.id}`;
      if (HERO_LOGO_MEMO.has(key)) return; // already resolved this session
      // Ask the title's own meta providers (the ONE election, pin applied),
      // not a separately installed AIOMetadata: wrapped inside AIOStreams it
      // is not one, and a Cinemeta-only user has a logo to show too. The
      // first two providers at most; metaCache answers repeats.
      let logo: string | null = null;
      for (const a of electMetaAddons(addons, item.media_type, item.id).slice(0, 2)) {
        const d = await getMetaDetail(a, item.media_type, item.id);
        if (cancelled) return;
        if (d?.logo) { logo = d.logo; break; }
      }
      HERO_LOGO_MEMO.set(key, logo);
      while (HERO_LOGO_MEMO.size > HERO_LOGO_MEMO_CAP) {
        HERO_LOGO_MEMO.delete(HERO_LOGO_MEMO.keys().next().value as string);
      }
      setHeroLogoCache((prev) => (key in prev ? prev : { ...prev, [key]: logo }));
    };
    for (const item of heroItemsRaw) {
      if (item.logo) continue; // already has one
      void fetchOne(item);
    }
    return () => { cancelled = true; };
  }, [heroItemsRaw, addons]);

  // Final hero items with cached logos merged in.
  const heroItems: MetaPreview[] = useMemo(
    () => heroItemsRaw.map((item) => {
      if (item.logo) return item;
      const key = `${item.media_type}:${item.id}`;
      const cached = heroLogoCache[key];
      return cached ? { ...item, logo: cached } : item;
    }),
    [heroItemsRaw, heroLogoCache],
  );

  // Filtered rows used to derive from the home FilterBar's state; that
  // bar moved to per-view sidebars, so Home applies no user filter. The
  // grid renders `shownRows` (`rows` minus catalogs that answered empty)
  // through the windowed HomeRowList, so the row window's indexes, and the
  // fetch queue's `want`, refer to `shownRows`, not `rows`.

  // Continue Watching — match stremio-core's `is_in_continue_watching`
  // filter exactly: `time_offset > 0` is the ONLY required signal. The
  // earlier "also require duration > 0 && video_id set" rule was too
  // strict — movies without a populated video_id get filtered out, so
  // optimistically clearing one item visually wiped neighbours that
  // happened to have empty video_id while React re-rendered.
  //
  // The "new episode out" notifications stremio-core pushes have
  // `time_offset === 0`, so they fall out of this filter naturally.
  // Stremio also excludes `type === "other"` (custom non-meta items).
  //
  // Memoized on the library and the manual-watched / auto-bumped version (the
  // two stores the filter reads, whose change events also fire on an account
  // switch): it walks and sorts the whole library, and a fresh array every
  // render also defeated ContinueWatchingRow's memo, so every Home render (a
  // row-window step while scrolling, a row answering) rebuilt the CW row.
  // The version is READ in the callback (as a value: `void` would be dropped):
  // the React Compiler trial keys a memo on what its callback reads, and the
  // filter reads the two stores directly, so a deps-only version was dropped
  // and a park or a mark left the list stale until the library changed.
  const continueWatching: LibraryItem[] = useMemo(() => (manualVersion < 0 ? [] : library)
    .filter((i) => {
      if (i.removed) return false;
      if ((i.media_type ?? "").toLowerCase() === "other") return false;
      // User-marked-watched items are excluded from CW per the
      // manualWatched contract (the user said "I've already seen
      // this, never want it in CW"). The mark is local + per-account.
      if (isManuallyWatched(i.id)) return false;
      // Series the recheck flow auto-bumped from "watched" to
      // "in-progress" because new aired episodes appeared — these
      // shouldn't suddenly re-enter CW just because the library
      // still has a stale state.timeOffset from the user's last
      // pre-watched-mark session. The flag clears as soon as the
      // user actually engages with the show again.
      if (isAutoBumped(i.id)) return false;
      const off = typeof i.state?.timeOffset === "number" ? i.state.timeOffset : 0;
      return off > 0;
    })
    .sort((a, b) => (b.mtime ?? "").localeCompare(a.mtime ?? "")),
  // NOT capped (2026-12-02): a `.slice(0, 12)` here made the 13th title and
  // on unreachable from Home (and the "N in progress" count stopped at 12).
  // The row mounts one row of cards and its View-all popup is row-windowed
  // (CinemaRows.tsx ContinueWatchingRow), so the whole list costs only the
  // array, which the library already holds.
  [library, manualVersion]);

  // What `firstViewDrawn` cannot see in the DOM: the rows are all laid out, a
  // row has answered with items, the hero is decided, its first slide's title
  // art is known (it replaces a text title), and the Continue Watching cards
  // know their episode (its badge and progress bar appear with it) and their
  // final art. Only the cards the row mounts: the rest never ask for theirs.
  const cwCols = useCwColumns();
  const heroFirst = heroItemsRaw[0];
  const homeSettled = manifestsIn && anyRowFilled && heroCandidate !== undefined
    && (!heroFirst || !!heroFirst.logo || `${heroFirst.media_type}:${heroFirst.id}` in heroLogoCache);
  useEffect(() => {
    firstViewSettledRef.current = () => homeSettled
      && !continueWatching.slice(0, cwCols)
        .some((i) => isCwResolving(i, addons) || isCwArtPending(i, addons));
  }, [homeSettled, continueWatching, cwCols, addons]);

  // Caught up with the next episode more than four weeks off (a season break,
  // a long hiatus): the card would only show a countdown, so the series is
  // parked in the auto-bumped set, which holds it out of CW until the user
  // plays or marks something in it (user's call, 2026-12-20: no automatic
  // return when the episode airs). `cwWaitsLong` makes the card's own next-up
  // pick on the card's own list (`peekCwDetail`, never the richest list: a
  // list with other numbering or id shapes can read "all watched").
  // A series whose list is not known yet (its card is not mounted: the row
  // mounts only its first cards; or the cached copy aged out) is walked here
  // the card's way (`resolveCwDetail`), a few at a time (CW_SWEEP_RESOLVES in
  // flight), never while the window is hidden (`isWindowHidden`: minimized
  // too, which a borderless WebView2 does not always report); each walk's answer is recorded
  // for 4 h (an hour when it found no list), so a series is walked once, not
  // on every pass.
  // A clear the user made (play or mark, here or synced from another device)
  // holds until the library row changes after it: the row is not written
  // until 120 s into a play, so re-deciding from the unchanged row would undo
  // the clear at once. The park is dated with the row's mtime, not now, so a
  // clear made on any device after that row write wins the newest-wins sync
  // merge, even when this device decided before it pulled the clear.
  // Nothing is decided while a video plays (Home stays mounted under the
  // player, and a row flushed mid-session, at 95 % or on a switch, is not
  // where the user ends up): it waits for playback to end.
  // Nothing is decided either while the library on hand arrived under another
  // account scope than the set's (an account switch swaps the set first and
  // clears the library after an await): parking then would write one
  // account's rows into another account's synced set.
  // Runs off store subscriptions, never React state (a meta-cache write must
  // not re-render Home), at most once per 1.5 s.
  // The gen is taken when the library array changes, in an effect keyed on it
  // (declared before the sweep, so it runs first in a commit), never a
  // useMemo whose callback does not read the library: the React Compiler
  // trial drops such a dependency and would compute the gen once.
  const libraryScopeGenRef = useRef(autoBumpedScopeGen());
  useEffect(() => {
    libraryScopeGenRef.current = autoBumpedScopeGen();
  }, [library]);
  useEffect(() => {
    let timer: number | null = null;
    const run = () => {
      timer = null;
      if (autoBumpedScopeGen() !== libraryScopeGenRef.current) return;
      if (document.documentElement.classList.contains("playing-video")) {
        timer = window.setTimeout(run, 10_000);
        return;
      }
      const now = Date.now();
      let slots = isWindowHidden() ? 0 : CW_SWEEP_RESOLVES - cwResolvesInFlight();
      const listed = new Set(continueWatching.map((i) => i.id));
      for (const id of [...cwSweepWalkedAt.keys()]) {
        if (!listed.has(id)) cwSweepWalkedAt.delete(id);
      }
      for (const i of continueWatching) {
        const mt = (i.media_type ?? "").toLowerCase();
        if (mt !== "series" && mt !== "anime") continue;
        if (isAutoBumped(i.id)) continue;
        const rowMs = i.mtime ? Date.parse(i.mtime) : NaN;
        const clearedAt = autoBumpClearedAt(i.id);
        if (clearedAt != null && (!Number.isFinite(rowMs) || rowMs <= clearedAt)) continue;
        const detail = peekCwDetail(i, addons);
        if (detail === undefined) {
          const walked = cwSweepWalkedAt.get(i.id);
          if (slots > 0 && !isCwResolving(i, addons)
              && (walked == null || walked.addons !== addons || now - walked.at >= CW_SWEEP_REWALK_MS)) {
            slots -= 1;
            cwSweepWalkedAt.set(i.id, { at: now, addons });
            void resolveCwDetail(i, addons);
          }
          continue;
        }
        if (cwWaitsLong(detail, i, now)) {
          console.debug(`[cw] long wait, held out of Continue Watching: ${i.id}`);
          markAutoBumped(i.id, Number.isFinite(rowMs) ? rowMs : undefined);
        }
      }
    };
    const schedule = () => {
      if (timer == null) timer = window.setTimeout(run, 1500);
    };
    schedule();
    const offs = [
      subscribeMetaCache(schedule),
      subscribeReleaseSignals(schedule),
      subscribeAvailableEarly(schedule),
      subscribeCwResolved(schedule),
      subscribeWindowVisibility(() => { if (!isWindowHidden()) schedule(); }),
    ];
    return () => {
      if (timer != null) window.clearTimeout(timer);
      for (const off of offs) off();
    };
  }, [continueWatching, addons]);

  // Search commit / clear handlers — feed the Stremio-style SearchView.
  // Stable, and the bar's element is memoized on them and the query: the bar
  // is not memo()'d itself, so every Home render (each row-window step while
  // scrolling) re-rendered it although nothing it shows had changed.
  const handleSubmitSearch = useCallback((q: string) => setActiveQuery(q), []);
  const handleClearSearch  = useCallback(() => setActiveQuery(null), []);
  const searchBar = useMemo(() => (
    <SearchBar
      committedQuery={activeQuery}
      onSubmit={handleSubmitSearch}
      onClear={handleClearSearch}
    />
  ), [activeQuery, handleSubmitSearch, handleClearSearch]);

  // The scroll container is held as state, not a plain ref: it unmounts
  // while a search is showing, and the row window's effects must re-run
  // against the new element when it comes back. The hook lists its refs as
  // dependencies, so a fresh ref object per element is what re-runs them.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const scrollRef = useMemo(() => ({ current: scrollEl }), [scrollEl]);
  /** Everything above the catalog rows (hero + Continue Watching). */
  const leadRef = useRef<HTMLDivElement>(null);
  /** The scroller's scrollbar. The floating search bar sits outside the scroller,
   *  so it has to leave the same room to centre over what is inside it. */
  const [scrollbarW, setScrollbarW] = useState(0);
  useEffect(() => {
    // Not reset when the scroller unmounts for search results, whose own
    // scrollbar would otherwise walk the bar sideways on every search.
    if (!scrollEl) return;
    const measure = () => setScrollbarW(scrollEl.offsetWidth - scrollEl.clientWidth);
    measure();
    // A scrollbar appearing shrinks the content box, which this does observe.
    const ro = new ResizeObserver(measure);
    ro.observe(scrollEl);
    return () => ro.disconnect();
  }, [scrollEl]);

  return (
    <div className="relative flex-1 flex flex-col min-w-0 overflow-hidden">
      {/* Centered search bar. The filter & sort button used to live in
          this bar; it's now scoped to the surfaces where filtering a
          finite list actually makes sense — view-all catalog page,
          Library, Queue, Discover. The home grid is a curated mix of
          catalogs the user already chose to surface, so layering a
          global filter on top blurred the distinction between
          "browsing what an addon offers" and "narrowing my own list". */}
      {/* FLOATING, not a header band. The strip used to reserve its own row
          above the scroller, so the bar had nothing behind it but the app
          background and there was nothing to refract. Overlaying it on the
          catalog is what makes the glass mean something: the art moves under
          it as the page scrolls.
          The scroller below compensates with matching top padding, so no
          content is permanently parked underneath. Home's column starts at
          the title bar (App's PageColumn pulls it up through the body's
          12 px padding), so every top inset here carries those 12 px: the
          bar's 16 + 12, the content's 66 + 12. */}
      <div
        // 36 px each side: the scroller's px-3 plus the hero row's px-6. It was
        // px-6 alone over the full width, so the hero sat half a scrollbar left
        // of the bar's centre, and on a window narrow enough not to reach the
        // hero's maximum width the bar was also wider than the hero.
        className="absolute inset-x-0 top-0 z-30 pt-7 pb-2 pl-9 pointer-events-none"
        style={{ paddingRight: 36 + scrollbarW }}
      >
        <div
          className="mx-auto relative w-full pointer-events-auto"
          style={{ maxWidth: HERO_MAX_WIDTH }}
        >
          {searchBar}
        </div>
      </div>

      {activeQuery ? (
        // Same top inset as the scroller: the floating bar overlays this
        // branch too, and results starting underneath it would be unreachable
        // at the top of the list.
        <div className="flex-1 min-h-0 flex flex-col pt-[78px]">
          <SearchView
            addons={submitSearchAddons}
            installedAddons={addons}
            query={activeQuery}
            onSelectMeta={onSelectMeta}
          />
        </div>
      ) : (
        <div
          ref={setScrollEl}
          // `px-3` is NOT cosmetic padding: this scroll container is the
          // horizontal clip box (overflow-y-auto makes overflow-x compute
          // to auto, so anything past its padding box, the vertical
          // scrollbar included, shows a horizontal scrollbar: soft layers
          // end at `innerBox`, heroAmbient.ts). Without inner padding, the leftmost catalog
          // card's hover `drop-shadow` (~24px reach) is sliced into a hard
          // vertical line at the column edge adjacent to the sidebar. The
          // 12px inset lets the shadow fade naturally inside the clip box;
          // rows already self-pad (px-6) so net layout shift is minor and
          // uniform, and the symmetrical right inset softens the (latent)
          // identical clip on the rightmost card.
          className="aura-page-scroller flex-1 min-h-0 overflow-y-auto px-3 pt-[78px]"
          style={{ scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.08) transparent" }}
        >
          {/* Empty state when no addons */}
          {addons.length === 0 && bootstrapped && (
            <div className="h-full flex flex-col items-center justify-center gap-3 text-white/55">
              <p className="text-sm">No addons installed yet.</p>
              <p className="text-xs text-white/55">Open the Addons tab to add one.</p>
            </div>
          )}

          {/* Everything above the catalog rows, in ONE element so the row
              window can watch its height: the hero lands after the first
              row does and pushes every row down by its own height. */}
          <div ref={leadRef}>
            {/* Hero carousel */}
            {heroItems.length > 0 && (
              <div className="px-6 pt-2 pb-4">
                <HeroCarousel
                  // Keyed on the SOURCE so a real change of source (a pinned
                  // hero catalog, or a rebuild that settles on another row)
                  // mounts fresh rather than keeping a slide index that
                  // belongs to the old list. The source is latched per row
                  // build (heroSource.ts), so loading never changes the key.
                  key={heroSourceKey}
                  sourceKey={heroSourceKey}
                  paused={heroPaused}
                  items={heroItems}
                  onSelect={onSelectMeta}
                  sourceLabel={heroSourceLabel ?? undefined}
                />
              </div>
            )}

            {/* Continue Watching: 16:9 row */}
            {continueWatching.length > 0 && (
              <div className="pt-2 pb-2">
                <ContinueWatchingRow items={continueWatching} onSelectMeta={onSelectFromCW ?? onSelectMeta} addons={addons} />
              </div>
            )}
          </div>

          {/* Discovery rows — preserve native Stremio manifest order. We
              deliberately don't prefix rows with the addon name; the catalog's
              own name is sufficient and the prefix added visual noise on
              multi-source setups. */}
          {shownRows.length > 0 && (
            <HomeRowList
              rows={shownRows}
              scrollRef={scrollRef}
              leadRef={leadRef}
              onWindowChange={handleWindowChange}
              onSelectMeta={onSelectMeta}
              onRetry={retryRow}
            />
          )}

          {/* Manifests still loading */}
          {rows.length === 0 && addons.length > 0 && !(bootstrapped && manifestsIn) && (
            <div className="px-6 pt-6">
              <div className="h-px bg-gradient-to-r from-transparent via-ln-accent/60 to-transparent animate-pulse" />
            </div>
          )}

          {/* No catalog provider feeds Home — addons are installed but none
              produce catalog rows. (Rows are created per-catalog before items
              load, so an empty rows list once every manifest is in means no
              catalog provider, not a slow fetch.) The warning points at the
              Addons page, or at Catalog Providers when the Home override is why. */}
          {rows.length === 0 && addons.length > 0 && bootstrapped && manifestsIn && (
            <div className="px-6 pt-10">
              <NoProvidersWarning job="home" addons={addons} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// HomeRowList: the catalog rows, windowed.
//
// Only the rows in or near the viewport mount (and, while its View-all popup
// is open, the row that owns it; see below). That is what frees posters:
// ImageLoader disconnects its observer on first intersect and never unmounts
// its <img>, so with every row mounted, one scroll to the bottom of 40 rows
// kept ~400 decoded posters alive for as long as Home was, the same GPU and
// decode cost Library already hit. One catalog row per window row (cols: 1),
// and every row state is exactly one stride tall (DiscoveryRow's
// `uniformHeight`), which is what lets the hook place them all from a single
// measured row.
// ---------------------------------------------------------------------------

/** One catalog row per window row. Module-level because the hook's layout
 *  effect lists it as a dependency, like the View-all popup's options. */
const ONE_ROW_PER_WINDOW_ROW = () => 1;

// memo(): every prop is stable between row changes (`rows` is HomeView's
// memoized `shownRows`, the callbacks are useCallback'd), so a Home render
// for anything else (the hero source settling, a logo landing, the
// scrollbar width) no longer walks the mounted rows a second time.
const HomeRowList = memo(function HomeRowList({
  rows, scrollRef, leadRef, onWindowChange, onSelectMeta, onRetry,
}: {
  rows: CatalogRow[];
  scrollRef: RefObject<HTMLDivElement | null>;
  leadRef: RefObject<HTMLDivElement | null>;
  /** The row window (the rows in or near the viewport), which is the fetch
   *  queue's priority. A row pinned by its open View-all popup can mount
   *  outside it and is not reported. */
  onWindowChange: (start: number, end: number) => void;
  onSelectMeta?: (meta: MetaPreview) => void;
  onRetry: (key: string) => void;
}) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const win = useRowWindow(scrollRef, wrapperRef, gridRef, rows.length, {
    gap:          HOME_ROW_GAP,
    estRowStride: HOME_EST_ROW_STRIDE,
    resolveCols:  ONE_ROW_PER_WINDOW_ROW,
    initialItems: HOME_INITIAL_ROWS,
    leadRef,
  });

  useEffect(() => {
    onWindowChange(win.start, win.end);
  }, [win.start, win.end, onWindowChange]);

  // A row whose View-all popup is open stays mounted wherever the window
  // goes. The popup, with its loaded page and filters, lives in the row, and
  // Home can move underneath it: the View-all button keeps focus, so End or
  // PageDown scroll Home, and a resize re-measures the stride. Either would
  // unmount the row mid-use. Only that ONE row is added: stretching the
  // mounted range to reach it would mount every row in between, which after
  // an End is most of Home, posters and all, for as long as the popup is
  // open. The pinned row goes in the same keyed list as the window's rows
  // (so React keeps its state as it leaves the window), with one spacer
  // standing in for the rows it skips: `k * rowStride - gap` tall, since the
  // flex gap on either side of the spacer supplies the rest, which puts the
  // pinned row at exactly its own `index * rowStride`. The spacer only ever
  // sits between the pin and the window's rows, so the grid's first child,
  // which the hook measures the stride from, is always a row. The fetch
  // queue follows the window alone (`onWindowChange` above).
  const [popupKey, setPopupKey] = useState<string | null>(null);
  const handleOverflowChange = useCallback((key: string, open: boolean) => {
    setPopupKey((prev) => (open ? key : prev === key ? null : prev));
  }, []);
  const popupIdx = popupKey == null ? -1 : rows.findIndex((r) => r.key === popupKey);
  const pinnedAbove = popupIdx >= 0 && popupIdx < win.start;
  const pinnedBelow = popupIdx >= win.end;

  // Scroll offset before the current commit. The listener sees every frame's
  // offset before any later task can commit, and the effect below refreshes
  // it after each commit of its own.
  const scrollTopRef = useRef(0);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const note = () => { scrollTopRef.current = scroll.scrollTop; };
    note();
    scroll.addEventListener("scroll", note, { passive: true });
    return () => scroll.removeEventListener("scroll", note);
  }, [scrollRef]);

  // Keep the viewport still when rows above it leave the list. A row whose
  // catalog comes back empty hides itself, and one above the viewport (the
  // window's overscan, or rows met again after a jump down the scrollbar)
  // would otherwise shift everything on screen up by a stride. The offset is
  // restored from the pre-commit value, not nudged from the current one:
  // near the bottom the shorter spacer has already clamped scrollTop, and a
  // relative nudge would then move the page twice.
  const keysRef = useRef<string[]>([]);
  useLayoutEffect(() => {
    const prev = keysRef.current;
    const keys = rows.map((r) => r.key);
    keysRef.current = keys;
    const scroll = scrollRef.current;
    const wrapper = wrapperRef.current;
    if (!scroll || !wrapper) return;
    const kept = new Set(keys);
    const prevSet = new Set(prev);
    // Only a pure removal; a rebuilt list has nothing to keep still.
    if (keys.length < prev.length && keys.every((k) => prevSet.has(k))) {
      const gridTop = wrapper.getBoundingClientRect().top
        - scroll.getBoundingClientRect().top + scroll.scrollTop;
      const within = scrollTopRef.current - gridTop;
      let removedAbove = 0;
      prev.forEach((k, i) => {
        if (!kept.has(k) && i * win.rowStride < within) removedAbove += 1;
      });
      if (removedAbove > 0) {
        scroll.scrollTop = Math.max(0, scrollTopRef.current - removedAbove * win.rowStride);
      }
    }
    scrollTopRef.current = scroll.scrollTop;
  }, [rows, scrollRef, win.rowStride]);

  const renderRow = (row: CatalogRow) => (
    <DiscoveryRow
      key={row.key}
      title={withTypeSuffix(row.catalog.name, row.catalog.media_type)}
      items={row.items}
      loading={row.status === "pending"}
      failed={row.status === "failed"}
      onRetry={row.status === "failed" ? () => onRetry(row.key) : undefined}
      onSelectMeta={onSelectMeta}
      addonUrl={row.addonUrl}
      catalogType={row.catalog.media_type}
      catalogId={row.catalog.id}
      uniformHeight
      rowKey={row.key}
      onOverflowChange={handleOverflowChange}
    />
  );
  const mounted: ReactElement[] = rows.slice(win.start, win.end).map(renderRow);
  if (pinnedAbove || pinnedBelow) {
    const skipped = pinnedAbove ? win.start - popupIdx - 1 : popupIdx - win.end;
    const pin: ReactElement[] = [renderRow(rows[popupIdx])];
    const spacer = skipped > 0 ? [
      <div
        // One key per SIDE. A shared key survives a jump from pinned-above
        // to pinned-below, and React then MOVES the pinned row's DOM past
        // it, which resets the open View-all popup's scroll and blanks its
        // virtualized grid. Distinct keys leave the pin as the only matched
        // node, so React inserts around it instead.
        key={pinnedAbove ? "pinned-spacer-above" : "pinned-spacer-below"}
        aria-hidden
        style={{ height: skipped * win.rowStride - HOME_ROW_GAP }}
      />,
    ] : [];
    if (pinnedAbove) mounted.unshift(...pin, ...spacer);
    else mounted.push(...spacer, ...pin);
  }

  return (
    <div className="pt-2 pb-10">
      <div ref={wrapperRef} style={{ position: "relative", height: win.totalHeight }}>
        <div
          ref={gridRef}
          className="flex flex-col"
          style={{
            position: "absolute",
            // One row per window row, so row i sits at i * rowStride; with
            // no popup pinned above the window this is exactly `win.offsetY`.
            top: (pinnedAbove ? popupIdx : win.start) * win.rowStride,
            left: 0,
            right: 0,
            gap: HOME_ROW_GAP,
            // Out of the browser's own scroll anchoring. The effect above is
            // the one adjustment for a row leaving; a second one from the
            // browser would move the page twice.
            overflowAnchor: "none",
          }}
        >
          {mounted}
        </div>
      </div>
    </div>
  );
});
