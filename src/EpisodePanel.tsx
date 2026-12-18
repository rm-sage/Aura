// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// EpisodePanel — the in-playback / EOS-Spotlight episode list. A right-
// side slide-in glass drawer (EOS Spotlight spec 2026-05-19, Phase 3).
// SAME component opened by:
//   • the EosSpotlight "Episodes" button (App-level), and
//   • the hover-right-edge handle in PlayerOverlay (Phase 4).
//
// Self-contained: resolves its OWN MetaDetail via getMetaDetailFallback
// (already warmed by the NextUp pre-resolve / DetailView during a normal
// session, so the open is usually instant; cold opens show a skeleton).
// Header = the shared SeasonSelect + episode count; the scrollable list
// renders MetaDetail.videos for the selected season, current + next
// episodes highlighted, click → play (App injects the stream-pick path).
//
// Spoiler parity with DetailView is exact: thumbnails use the pure
// `shouldBlurThumbnail` gate (same keys), and an unwatched-blurred thumb
// shows a small lock affordance, identical rule to EpisodeRow. The glass
// is `.aura-glass-player` (App.css GLASS SYSTEM: the chosen material with no
// backdrop pass, since the video is a native window under the webview) plus
// the player text-shadow lift (glass-misc.css); the scrim is a touch stronger
// than the dropdown for legibility over a bright paused frame.
// ---------------------------------------------------------------------------

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ImageLoader from "./ImageLoader";
import { shrinkPoster } from "./posterSize";
import SeasonSelect from "./SeasonSelect";
import type { AddonEntry, LibraryItem, MetaDetail, VideoEntry } from "./types";
import { getMetaDetailFallback, peekCachedDetailById } from "./metaCache";
import { getSortedEpisodes } from "./episodeSort";
import { loadAuraSettings } from "./auraSettings";
import { shouldBlurThumbnail, isEpisodeWatched } from "./episodeSpoilers";
import { seasonScrollAnchor } from "./seasonScroll";
import { episodeKindFlags, formatEpisodeTag } from "./nextUp";
import FillerRecapTags from "./FillerRecapTags";
import { useListDroplet } from "./glassListDroplet";
import { isSkipped, useSkipMarksVersion } from "./skipMarks";
import { useReleaseSignal } from "./releaseSignalStore";
import { isVideoAired } from "./types";
import { nextAiringEpisode, formatTargetDate, useAvailableEarlyVersion } from "./releaseCountdown";
import EpisodeAirChip from "./EpisodeAirChip";
import { PlayerMenuChip } from "./playerMenu";
import ArcGrid, { ArcGridSkeleton } from "./ArcGrid";
import GroupingToggle from "./EpisodeGroupingToggle";
import {
  useStoryArcs, loadArcMode, saveArcMode, preferredGroupingId, arcResultIsInterim,
  arcPositionOf, absoluteEpisodeMap, arcsLikelyAvailable, absoluteEpisodeHint,
  type EpisodeGrouping, type StoryArc,
} from "./storyArcs";
import {
  arcChapterRange, episodeSourceHint, formatRange, isLastRealArc,
  useArcChapterRanges, useEpisodeChapters, useMangaState,
} from "./mangaChapters";

// Open drawers, counted (the end-of-stream one and the player's own can
// overlap for a frame). While any is open `<html data-aura-episode-drawer>`
// is set and the party pill (PlayerPartyHud, App level at z 10000, above
// PlayerOverlay's z 9999 stacking context this drawer renders in) steps
// aside instead of sitting on the drawer's header (glass-player.css).
let openDrawers = 0;
function markDrawerOpen(delta: 1 | -1) {
  openDrawers = Math.max(0, openDrawers + delta);
  const root = document.documentElement;
  if (openDrawers > 0) root.dataset.auraEpisodeDrawer = "";
  else delete root.dataset.auraEpisodeDrawer;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** Series root id (library-record key). */
  seriesId: string;
  /** "series" / "anime" — drives the meta-cache URL path. */
  mediaType: string;
  addons: AddonEntry[];
  /** The episode currently playing (highlighted + initial season). */
  currentEpisodeId: string | null;
  /** The resolved next episode id (highlighted as "Next"), if any. */
  nextEpisodeId: string | null;
  /** True in OS fullscreen — the Win32 title bar is hidden, so the
   *  drawer can start at top:0; in windowed mode offset 36px below the
   *  always-visible 36px Win32 title bar (CLAUDE.md landmine #6). */
  isFullscreen: boolean;
  /** id→LibraryItem index for the pure spoiler gate. */
  libraryById: Map<string, LibraryItem>;
  /** Series art fallback. NO LONGER used for panel rows (those now
   *  always show the blurred episode still, mirroring DetailView's
   *  EpisodeRow); retained only so EosSpotlight's large preview can
   *  pass it through unchanged. */
  seriesArt: string | null;
  /** App injects the play path (resolves a stream, swaps the active
   *  target through handlePlayStream — carries History/scrobble). May
   *  be sync (Option-A EOS-bounce handler) or async (legacy direct-play
   *  path); the single-flight wrapper below treats both uniformly. */
  onPlayEpisode: (video: VideoEntry) => void | Promise<void>;
}

function EpisodePanel({
  open, onClose, seriesId, mediaType, addons,
  currentEpisodeId, nextEpisodeId, isFullscreen, libraryById,
  seriesArt: _seriesArt, onPlayEpisode,
}: Props) {
  // Seed synchronously from the meta cache so a warm open paints
  // immediately (no skeleton flash); fall back to the async fetch.
  const [detail, setDetail] = useState<MetaDetail | null>(
    () => peekCachedDetailById(seriesId),
  );
  const [loading, setLoading] = useState(false);

  // While open, the in-player party pill steps aside (glass-player.css).
  useEffect(() => {
    if (!open) return;
    markDrawerOpen(1);
    return () => markDrawerOpen(-1);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const warm = peekCachedDetailById(seriesId);
    if (warm) setDetail(warm);
    if (!warm) setLoading(true);
    void (async () => {
      const d = await getMetaDetailFallback(addons, mediaType, seriesId);
      if (cancelled) return;
      if (d) setDetail(d);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [open, seriesId, mediaType, addons]);

  const sorted = useMemo(
    () => (detail ? getSortedEpisodes(detail) : []),
    [detail],
  );
  const seasons = useMemo(() => {
    const set = new Set<number>();
    for (const v of sorted) set.add(v.season ?? 0);
    return [...set].sort((a, b) => a - b);
  }, [sorted]);

  // Initial season = the current episode's season (fallback: first).
  const currentSeason = useMemo(() => {
    const cur = sorted.find((v) => v.id === currentEpisodeId);
    return cur?.season ?? seasons[0] ?? 1;
  }, [sorted, currentEpisodeId, seasons]);

  const [season, setSeason] = useState<number>(currentSeason);
  // Re-anchor on the current season whenever the panel (re)opens or the
  // playing episode changes — but don't fight the user's manual pick
  // while it stays open.
  const reopenKey = `${open ? "o" : "c"}:${currentEpisodeId ?? ""}`;
  const lastReopenRef = useRef("");
  useEffect(() => {
    if (lastReopenRef.current === reopenKey) return;
    lastReopenRef.current = reopenKey;
    if (open) setSeason(currentSeason);
  }, [reopenKey, open, currentSeason]);

  const inSeason = useMemo(
    () => sorted.filter((v) => (v.season ?? 0) === season),
    [sorted, season],
  );

  // ── Story arcs (parity with DetailView) ──────────────────────────────
  // The in-player panel offers the same Seasons/Arcs split as the Detail page:
  // for a long-running anime, browse by arc instead of by season. All the arc
  // logic mirrors DetailView's EpisodesPanel; only the chrome differs (a narrow
  // player drawer vs. the full page).
  const [grouping, setGrouping] = useState<EpisodeGrouping>("seasons");
  const [groupingId, setGroupingId] = useState<string | undefined>(undefined);
  const [openArcId, setOpenArcId] = useState<string | null>(null);
  const { arcs: arcResult, loading: arcsLoading } = useStoryArcs(detail, seriesId, groupingId);

  // Manga chapters / light-novel volumes, same data as the Detail page
  // (mangaChapters.ts), fetched only while this drawer is open, i.e. while its
  // episode list is on screen.
  useEpisodeChapters(open ? detail : null, seriesId);
  useArcChapterRanges(open ? detail : null, seriesId, arcResult);
  const mangaState = useMangaState(seriesId);
  const arcChapterLabel = useCallback(
    (arc: StoryArc): string | null => {
      const r = arcResult ? arcChapterRange(arc, mangaState, isLastRealArc(arcResult, arc)) : null;
      return r ? `Ch. ${formatRange(r)}` : null;
    },
    [arcResult, mangaState],
  );

  // Restore the remembered Seasons/Arcs choice + grouping whenever the panel
  // (re)opens or the series changes.
  useEffect(() => {
    if (!open) return;
    const saved = loadArcMode(seriesId);
    setGrouping(saved.mode);
    setGroupingId(saved.groupingId);
    setOpenArcId(null);
  }, [open, seriesId]);

  // Adopt the finest sensible grouping once arcs resolve, unless the user has
  // one pinned (same precedence as DetailView).
  useEffect(() => {
    if (groupingId || !arcResult || arcResult.groupings.length < 2) return;
    const preferred = preferredGroupingId(arcResult.groupings);
    if (preferred && preferred !== arcResult.grouping_id) setGroupingId(preferred);
  }, [groupingId, arcResult]);

  const arcAvailable = !!arcResult && arcResult.arcs.length > 0;
  const arcMode = grouping === "arcs" && arcAvailable;
  // Remembered Arcs mode, arcs not resolved yet: show the arc skeleton rather
  // than flashing the season list before switching.
  const arcPending = grouping === "arcs" && !arcAvailable && arcsLoading;
  // Seasons mode, but a prior visit knew this show has arcs and the result cache
  // has since expired: pre-show the toggle (loading) so it does not pop in.
  const arcsLikelyPending =
    grouping === "seasons" && !arcAvailable && arcsLoading && arcsLikelyAvailable(seriesId);
  const showToggle = arcAvailable || arcPending || arcsLikelyPending;

  const openArc = useMemo<StoryArc | null>(
    () => (arcMode ? arcResult!.arcs.find((a) => a.id === openArcId) ?? null : null),
    [arcMode, arcResult, openArcId],
  );

  // Absolute episode numbers, so an arc's rows read E101, E158, ... instead of
  // the addon's per-season numbers (which reset each season and would jump
  // around in a cross-season arc). Same map DetailView + the arc cards use.
  const absoluteById = useMemo(() => absoluteEpisodeMap(sorted), [sorted]);

  // The arc's episodes, in arc (broadcast) order; ids the addon no longer lists
  // are dropped rather than rendered as gaps.
  const inArc = useMemo(() => {
    if (!openArc) return [];
    const byId = new Map(sorted.map((v) => [v.id, v]));
    return openArc.episode_ids.map((id) => byId.get(id)).filter((v): v is VideoEntry => !!v);
  }, [openArc, sorted]);

  // Whichever list is actually on screen: a season, or an open arc.
  const visibleEpisodes = arcMode ? (openArc ? inArc : []) : inSeason;

  // Armed by a season pick, or by leaving Arcs for the season list, which reuses the
  // scroller the grid or open arc left an offset in. Consumed by the landing effect.
  const seasonPickedRef = useRef(false);

  const switchGrouping = useCallback((next: EpisodeGrouping) => {
    if (next === "seasons" && grouping === "arcs") seasonPickedRef.current = true;
    setGrouping(next);
    saveArcMode(seriesId, next, groupingId);
    // Entering Arcs: open the arc that holds the episode currently playing, so
    // the user lands where they are rather than at the top of the arc list.
    if (next === "arcs" && arcResult) {
      const anchor = currentEpisodeId;
      setOpenArcId(anchor ? arcPositionOf(arcResult, anchor)?.arc.id ?? null : null);
    }
  }, [seriesId, grouping, groupingId, arcResult, currentEpisodeId]);

  const switchGroupingId = useCallback((id: string) => {
    setGroupingId(id);
    setOpenArcId(null);
    saveArcMode(seriesId, "arcs", id);
  }, [seriesId]);

  // On first entry into Arcs mode (or when arcs resolve while already in Arcs
  // mode) with nothing open, anchor to the playing episode's arc.
  const arcAnchoredRef = useRef(false);
  useEffect(() => { arcAnchoredRef.current = false; }, [open, seriesId]);
  useEffect(() => {
    if (!arcMode || !arcResult || arcAnchoredRef.current) return;
    if (arcResultIsInterim(arcResult, groupingId)) return;
    // The resolved arc, not the id: an id left over from the interim grouping opens nothing.
    if (openArc) { arcAnchoredRef.current = true; return; }
    if (!currentEpisodeId) return;
    const pos = arcPositionOf(arcResult, currentEpisodeId);
    if (!pos) return;
    arcAnchoredRef.current = true;
    setOpenArcId(pos.arc.id);
  }, [arcMode, arcResult, groupingId, openArc, currentEpisodeId]);

  // Next-to-air episode across ALL seasons — its row shows the live
  // countdown chip. No per-second tick here; the chip owns its own.
  // An episode whose streams came back ahead of its listed date reads as aired.
  const availableVersion = useAvailableEarlyVersion();
  const nextAiringId = useMemo(
    () => nextAiringEpisode(sorted)?.id ?? null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sorted, availableVersion],
  );

  const blurThumbs = loadAuraSettings().blurUnwatchedThumbnails;
  // Skip annotations live in their own store and fire their own event, so this
  // panel has to subscribe or a skip made from the Next Up card would not
  // repaint the rows behind it.
  void useSkipMarksVersion();
  // Same merge order the detail page's episode rows use: the cloud signal
  // polls faster than a library refresh, so it sees AIOMetadata's filler and
  // recap flags first, and the VideoEntry booleans are the fallback.
  const cloudSignal = useReleaseSignal(seriesId);

  // Auto-scroll the playing episode into view on open. Re-runs when the visible
  // list changes (season pick, or the open arc), so the current row is centred
  // in whichever grouping is showing.
  const listRef = useRef<HTMLDivElement>(null);
  // One hover droplet for the rows (Liquid; Frosted rows keep their own
  // fill), as Switch source does: the player's faint droplet, 12 px in.
  const droplet = useListDroplet<HTMLDivElement>(".aura-glass-item");
  useEffect(() => {
    if (!open || !currentEpisodeId) return;
    const id = window.setTimeout(() => {
      const el = listRef.current?.querySelector(
        `[data-ep-id="${CSS.escape(currentEpisodeId)}"]`,
      );
      el?.scrollIntoView({ block: "center" });
    }, 60);
    return () => window.clearTimeout(id);
    // The pending flags: season rows mounting after the arc skeleton move nothing else.
  }, [open, currentEpisodeId, season, openArcId, arcMode, arcPending, arcsLikelyPending]);

  // Seasons, an open arc and the arc grid all swap their contents inside this one
  // scroller, which would otherwise keep its scrollTop. Layout effects, so the old
  // offset never paints. A list holding the playing episode lands on that row, as the
  // effect above does on open; otherwise on the latest watched.
  const landList = (episodes: VideoEntry[]) => {
    const list = listRef.current;
    if (!list) return;
    const target = episodes.some((v) => v.id === currentEpisodeId)
      ? currentEpisodeId
      // A skipped episode is stored as a watched mark, but it is not where the
    // user got to: "Skip the filler" at E110 marks every filler through E220.
      : seasonScrollAnchor(episodes, (id) => isEpisodeWatched(libraryById, id) && !isSkipped(id));
    const row = target ? list.querySelector(`[data-ep-id="${CSS.escape(target)}"]`) : null;
    if (row) row.scrollIntoView({ block: "center" });
    else list.scrollTop = 0;
  };

  const pickSeason = (next: number) => {
    if (next !== season) seasonPickedRef.current = true;
    setSeason(next);
  };
  useLayoutEffect(() => {
    if (!seasonPickedRef.current) return;
    // The header's picker stays live over the arc skeleton: hold the pick until the
    // rows it is about have mounted.
    if (arcPending || arcsLikelyPending) return;
    seasonPickedRef.current = false;
    // Arcs resolved over the pick, so the season list never appeared.
    if (arcMode) return;
    landList(inSeason);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [season, inSeason, currentEpisodeId, libraryById, arcPending, arcsLikelyPending, arcMode]);

  // Once per opening of an arc, so a refreshed library or arc result does not move a
  // list the user is reading.
  const landedArcRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!open || !openArc) { landedArcRef.current = null; return; }
    if (inArc.length === 0 || landedArcRef.current === openArc.id) return;
    landedArcRef.current = openArc.id;
    landList(inArc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, openArc, inArc, currentEpisodeId, libraryById]);

  // Escape closes (matches the other player submenus).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); onClose(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Single-flight guard for episode-row clicks. Without this, a rapid
  // double-click (or impatient repeated clicks while the EOS-bounce
  // tears playback down) can queue parallel play paths through the
  // App-level handler — each one mutating activeTarget / DetailView
  // state out from under the previous. The ref short-circuits the
  // second click before any state work; the state flag drives a small
  // spinner overlay + `disabled` on every row so the user sees the
  // click landed. Reset on panel close (open === false).
  const [pendingPlayId, setPendingPlayId] = useState<string | null>(null);
  const pendingPlayRef = useRef<string | null>(null);

  const handleRowClick = (v: VideoEntry) => {
    if (v.id === currentEpisodeId) return; // currently playing — no-op
    if (pendingPlayRef.current) return;    // already a play in flight
    pendingPlayRef.current = v.id;
    setPendingPlayId(v.id);
    // Fire-and-release. onPlayEpisode may be sync (Option-A handler is
    // sync void) or async; treat uniformly.
    Promise.resolve(onPlayEpisode(v)).finally(() => {
      pendingPlayRef.current = null;
      setPendingPlayId(null);
    });
  };

  useEffect(() => {
    if (!open) {
      pendingPlayRef.current = null;
      setPendingPlayId(null);
    }
  }, [open]);

  if (!open) return null;

  return (
    <>
      {/* Scrim — a touch stronger than the season dropdown for
          legibility over a bright paused frame. Click to dismiss; the
          click is swallowed here so it never reaches the video region's
          play/pause toggle underneath. */}
      <div
        className="fixed inset-0 z-[10400] pointer-events-auto bg-black/45 animate-[fade-in_140ms_ease-out]"
        onClick={(e) => { e.stopPropagation(); onClose(); }}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      />
      <div
        className="fixed right-0 bottom-0 z-[10400] pointer-events-auto w-[420px] max-w-[88vw]
                   aura-glass-player
                   flex flex-col text-white
                   animate-[ep-panel-slide_220ms_cubic-bezier(0.16,1,0.3,1)]"
        style={{ top: isFullscreen ? 0 : 36 }}
        role="dialog"
        aria-label="Episodes"
        // Opened from the end-of-stream Spotlight (an aria-modal dialog) it
        // sits ABOVE it: keeps the cursor light (glassGlint.ts underModal).
        data-above-modal=""
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {/* Header. The player menus' title row (playerMenu.tsx): 16 px title
            at full white, 55% meta, a hairline under it. */}
        <div className="flex items-center justify-between gap-3 pl-5 pr-3 pt-5 pb-3 border-b border-white/8 flex-shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {arcMode && openArc ? (
              // An arc is open: a back affordance to the arc list, labelled with
              // the arc name (mirrors DetailView's "← Various Filler").
              <button
                type="button"
                onClick={() => setOpenArcId(null)}
                className="flex items-center gap-1.5 min-w-0 text-white/90 hover:text-white
                           text-[14px] font-semibold tracking-tight transition-colors"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden className="flex-shrink-0">
                  <path d="M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z" />
                </svg>
                <span className="truncate">{openArc.name}</span>
              </button>
            ) : arcMode ? (
              <span className="text-[16px] font-semibold tracking-tight text-white">Arcs</span>
            ) : seasons.length > 1 ? (
              <SeasonSelect seasons={seasons} value={season} onChange={pickSeason} overPlayer />
            ) : (
              <span className="text-[16px] font-semibold tracking-tight text-white">Episodes</span>
            )}
          </div>
          <div className="flex items-center gap-2.5 flex-shrink-0">
            {showToggle && (
              <GroupingToggle mode={grouping} onChange={switchGrouping} loading={!arcAvailable} />
            )}
            {/* Count reflects the visible list; hidden on the arc GRID (its own
                cards carry per-arc counts) and while arcs are still resolving. */}
            {!(arcMode && !openArc) && !arcPending && !arcsLikelyPending && (
              <span className="text-white/55 text-[12px] font-mono tabular-nums whitespace-nowrap">
                {visibleEpisodes.length} {visibleEpisodes.length === 1 ? "ep" : "eps"}
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close episode list"
              className="w-7 h-7 rounded-lg text-white/55 hover:text-white
                         hover:bg-white/12 transition-colors flex items-center justify-center"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
              </svg>
            </button>
          </div>
        </div>

        {/* List */}
        {/* A flex column, not space-y: the droplet is the first child and
            space-y would push a margin onto the first row. `relative` so the
            droplet scrolls with the rows (ArcGrid measures its landing from
            rects, so it does not mind being the offsetParent). */}
        <div
          ref={listRef}
          {...droplet.listProps}
          className="relative flex-1 min-h-0 overflow-y-auto px-3 pt-3 pb-4 flex flex-col gap-1.5"
          style={{ scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.10) transparent" }}
        >
          <span ref={droplet.ref} aria-hidden className="aura-glass-hl aura-player-hl" style={{ left: 12, right: 12 }} />
          {arcMode && !openArc ? (
            // Arc GRID: pick an arc to drill into its episodes. ArcGrid owns the
            // grouping switcher (Sagas / Story Arcs), the tiles, and the loading
            // skeleton — the same component the Detail page uses.
            arcResult && (
              <ArcGrid
                result={arcResult}
                seriesId={seriesId}
                videos={sorted}
                loading={arcsLoading}
                activeGroupingId={groupingId}
                onSelect={(arc) => setOpenArcId(arc.id)}
                onGroupingChange={switchGroupingId}
                chapterLabelFor={arcChapterLabel}
                pinnedEpisodeId={currentEpisodeId}
              />
            )
          ) : arcPending || arcsLikelyPending ? (
            // Arcs requested (or known to exist) but not resolved yet: show the
            // grid skeleton so the panel does not flash the season list first.
            <ArcGridSkeleton />
          ) : loading && visibleEpisodes.length === 0 ? (
            Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex-none h-[84px] rounded-xl bg-white/[0.04] animate-pulse" />
            ))
          ) : visibleEpisodes.length === 0 ? (
            <p className="text-white/55 text-[13px] px-3 py-8 text-center">
              No episode list available.
            </p>
          ) : (
            visibleEpisodes.map((v) => {
              const isCurrent = v.id === currentEpisodeId;
              const isNext = v.id === nextEpisodeId;
              const watched = isEpisodeWatched(libraryById, v.id);
              // A SKIP is a watched mark plus an annotation, so testing
              // watched alone drew a green tick on skipped episodes and the
              // panel could not tell the two apart. That is exactly what
              // "it marked the filler as watched instead of skipped" was:
              // the mark was right, this panel just had no way to say so.
              const skipped = isSkipped(v.id);
              const cloudForThis = (cloudSignal?.episode_kinds ?? []).filter((k) => k.id === v.id);
              const kinds = episodeKindFlags(v);
              const showFiller = kinds.filler || cloudForThis.some((k) => k.kind === "filler");
              const showRecap  = kinds.recap  || cloudForThis.some((k) => k.kind === "recap");
              const blurThumb = shouldBlurThumbnail(libraryById, v.id, blurThumbs);
              const isPending = pendingPlayId === v.id;
              // Season-mode absolute annotation ("(E88)") on a saga show; empty
              // otherwise. Arc mode shows the absolute number itself, so skip.
              const absHint = arcMode ? null : absoluteEpisodeHint(seriesId, v.episode, absoluteById.get(v.id));
              // Manga chapters or light-novel volume in the same hover, never a
              // visible column.
              const chapterHint = episodeSourceHint(mangaState, v.id, showFiller);
              const numberHover = [absHint, chapterHint].filter(Boolean).join("\n\n");
              // Unaired = parseable FUTURE air date (undated specials count
              // as aired). The next-to-air row gets the live chip; later
              // unaired rows a static date. Both dim the thumbnail.
              const unaired = !isVideoAired(v);
              const airMs = unaired && v.released ? Date.parse(v.released) : null;
              const isNextAiring = v.id === nextAiringId;
              return (
                <button
                  key={v.id}
                  data-ep-id={v.id}
                  type="button"
                  onClick={() => handleRowClick(v)}
                  disabled={pendingPlayId !== null}
                  aria-busy={isPending || undefined}
                  // The playing episode is SELECTED (GLASS SYSTEM): an accent
                  // wash in Frosted, a raised face in Liquid, never an accent
                  // ring there. The transparent border keeps the row box.
                  // The playing episode is SELECTED: the player's selected row
                  // (glass-player.css), the rail pill's face in Liquid with its
                  // rim lit by the cursor light. The list's droplet is the hover.
                  data-glass-light={isCurrent ? "rim" : undefined}
                  className={`aura-glass-item relative overflow-hidden w-full flex flex-none gap-3 p-2 rounded-xl text-left
                              border border-transparent disabled:cursor-default
                              ${isCurrent ? "is-selected" : ""}`}
                >
                  <div
                    className="aura-ep-thumb relative flex-shrink-0 w-[120px] rounded-lg overflow-hidden bg-white/5"
                    style={{ aspectRatio: "16 / 9" }}
                  >
                    {v.thumbnail ? (
                      <ImageLoader
                        src={shrinkPoster(v.thumbnail, 360)}
                        alt=""
                        className="absolute inset-0 w-full h-full"
                        imgClassName={`w-full h-full object-cover transition-[filter] duration-300
                                       ${blurThumb ? "blur-md scale-110" : ""}`}
                      />
                    ) : (
                      <div className="absolute inset-0 flex items-center justify-center text-white/25">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                          <path d="M8 5v14l11-7z" />
                        </svg>
                      </div>
                    )}
                    {/* Anti-spoiler veil — slight darken under the blur so
                        the row text reads cleanly; mirrors DetailView's
                        EpisodeRow exactly. */}
                    {blurThumb && v.thumbnail && (
                      <div
                        aria-hidden
                        className="absolute inset-0 bg-black/30 transition-opacity duration-300 flex items-center justify-center"
                      >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" className="text-white/55" aria-hidden>
                          <path d="M12 17a2 2 0 0 0 2-2 2 2 0 0 0-2-2 2 2 0 0 0-2 2 2 2 0 0 0 2 2m6-9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2h1V6a5 5 0 0 1 5-5 5 5 0 0 1 5 5v2h1M12 3a3 3 0 0 0-3 3v2h6V6a3 3 0 0 0-3-3z" />
                        </svg>
                      </div>
                    )}
                    {/* Unaired veil — dims upcoming episodes (mirrors
                        DetailView's EpisodeRow). */}
                    {unaired && (
                      <div aria-hidden className="absolute inset-0 bg-black/45" />
                    )}
                    {watched && (
                      <span className={`absolute bottom-1 right-1 w-4 h-4 rounded-full
                                       flex items-center justify-center border ${skipped
                                         ? "bg-purple-500/90 border-purple-200/40"
                                         : "bg-emerald-500/90 border-emerald-200/40"}`}>
                        {skipped ? (
                          // The same double-chevron the skip menu and the
                          // History skip tag use, so one glyph means one thing.
                          <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                            <path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z" />
                          </svg>
                        ) : (
                          <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                            <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
                          </svg>
                        )}
                      </span>
                    )}
                    <FillerRecapTags
                      filler={showFiller}
                      recap={showRecap}
                      className="absolute top-1.5 right-1.5 z-10"
                    />
                    {/* Next-to-air countdown pill — CW-tile style overlay. */}
                    {isNextAiring && airMs != null && (
                      <EpisodeAirChip targetMs={airMs} />
                    )}
                  </div>
                  <div className="flex-1 min-w-0 py-0.5">
                    <div className="flex items-center gap-2">
                      <span
                        className={`text-white/60 text-[11px] font-mono uppercase tracking-[0.14em]${
                          numberHover ? " underline decoration-dotted decoration-white/40 underline-offset-2 cursor-help" : ""}`}
                        title={numberHover || undefined}
                      >
                        {/* Arc mode: absolute whole-series number, so a
                            cross-season arc's rows agree with the arc's range.
                            Season mode: the addon's per-season tag; on a saga
                            show the absolute number is in the hover text. */}
                        {arcMode
                          ? `E${String(absoluteById.get(v.id) ?? "").padStart(2, "0")}`
                          : formatEpisodeTag(v)}
                      </span>
                      {/* The menus' chips (playerMenu.tsx), the size of the
                          stream-quality chips, rather than 9.5 px loose text. */}
                      {isCurrent && <PlayerMenuChip tone="accent">Now playing</PlayerMenuChip>}
                      {isNext && !isCurrent && <PlayerMenuChip>Next</PlayerMenuChip>}
                    </div>
                    <p className="text-white/90 text-[13.5px] font-medium leading-snug mt-1 line-clamp-2">
                      {(v.title ?? "").trim() || "Untitled episode"}
                    </p>
                    {unaired && airMs != null && (
                      <p className="text-white/60 text-[12px] mt-1 whitespace-nowrap">
                        Airs {formatTargetDate(airMs)}
                      </p>
                    )}
                  </div>
                  {isPending && (
                    <span
                      aria-hidden
                      // No backdrop blur: over the video it samples nothing.
                      className="absolute inset-0 flex items-center justify-center
                                 bg-black/55 pointer-events-none"
                    >
                      <svg
                        width="22"
                        height="22"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        className="animate-spin text-white/85"
                      >
                        <path d="M21 12a9 9 0 1 1-9-9" />
                      </svg>
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </>
  );
}

export default memo(EpisodePanel);
