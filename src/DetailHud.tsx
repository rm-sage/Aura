// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// DetailHud — the detail page's metadata surface.
//
// Replaces the single stacked column that used to run down the left side. That
// column had two problems and they pulled against each other: it grew every
// time a feature added a field, and because it was one flow the only way to
// reach the bottom of it was to scroll the ENTIRE page, artwork and all.
//
// The shape here is a tab bar over one fixed-height glass panel. Consequences
// that are the whole point:
//
//   - THE PAGE NEVER SCROLLS. The panel is height-capped and scrolls its own
//     content, so the artwork, the title and the actions are always on screen
//     and nothing below the fold exists.
//   - ADDING A FIELD COSTS A TAB, NOT HEIGHT. The previous layout got taller
//     with every addition until it stopped fitting.
//   - THE ART IS THE PAGE AGAIN. At rest only the identity block and the tab
//     bar sit over it.
//
// It also absorbs the anime extras that briefly lived behind a separate rail
// and modal. Two routes to secondary content was one too many, and the modal's
// scrim hid the artwork it was describing.
//
// LAYOUT NOTE: the panel lays out in COLUMNS, not rows. A wide short strip is
// the space actually available on a 21:9 display, and columns are what make it
// readable there; the column count steps down at narrower widths rather than
// letting any single column fall under a readable measure.
// ---------------------------------------------------------------------------

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  CharactersTab, RatingsTab, RelatedTab, SongsTab, StaffTab, TrailersTab,
} from "./AnimeExtrasOverlay";
import type { CourRef } from "./animeExtras";
import { loadAuraSettings } from "./auraSettings";
import { animateSpan, cancelSpan } from "./liquidGlass";

/** Tabs that always exist, plus the anime-only extras. */
export type HudTab =
  | "overview" | "cast"
  | "songs" | "ratings" | "staff" | "related" | "trailers";

interface Props {
  /** Rendered inside the Overview tab: synopsis, genres, per-episode text. */
  overview: React.ReactNode;
  /** The cast roster itself. Replaced wholesale by the MAL character grid on
   *  anime, which is why the crew below is a SEPARATE prop. */
  cast: React.ReactNode;
  /** Voice actors, directors, writers, producers, composers, creators. Shown on
   *  every title, under whichever cast presentation applies. Kept apart from
   *  `cast` because the anime branch swaps that node out entirely, and folding
   *  the crew into it meant anime silently lost all of these rows. */
  crew?: React.ReactNode;
  /** MAL entries, one per cour. Empty for live action, which removes every
   *  extras tab and leaves a two-tab bar. */
  cours: CourRef[];
  onPlayTrailer?: (ytId: string, title: string) => void;
  /** ytId whose launch is in flight, for the pending affordance on the one
   *  clicked tile in the Trailers grid. */
  trailerLaunchingId?: string | null;
  /** Run a search. Used by the Related tiles (searching the title they name)
   *  and by the Cast and Staff tabs (searching the person they name). One
   *  handler because it is one action: put this string in the search box. */
  onSearchTitle?: (name: string) => void;
  /** Re-seeds the active tab when the page swaps to a different title, so a
   *  user who was on Trailers does not land on Trailers for the next show. */
  resetKey: string;
}

/** The panel's base height (what it always was) and the most the Overview can
 *  grow it to (the page column may cap it lower; see fitH in DetailHud). */
const PANEL_BASE = "min(44vh, 31rem)";
const PANEL_CEIL = "min(62vh, 44rem)";

const BASE_TABS: { id: HudTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "cast",     label: "Cast" },
];
const EXTRA_TABS: { id: HudTab; label: string }[] = [
  { id: "songs",    label: "Songs" },
  { id: "ratings",  label: "Ratings" },
  { id: "staff",    label: "Staff" },
  { id: "related",  label: "Related" },
  { id: "trailers", label: "Trailers" },
];

export default function DetailHud({
  overview, cast, crew, cours, onPlayTrailer, trailerLaunchingId, onSearchTitle, resetKey,
}: Props) {
  const tabs = useMemo(
    () => (cours.length > 0 ? [...BASE_TABS, ...EXTRA_TABS] : BASE_TABS),
    [cours.length],
  );
  const [tab, setTab] = useState<HudTab>("overview");
  const listRef = useRef<HTMLDivElement | null>(null);

  const [blurChars, setBlurChars] = useState(() => loadAuraSettings().blurCharacterArt);
  useEffect(() => {
    const sync = () => setBlurChars(loadAuraSettings().blurCharacterArt);
    window.addEventListener("aura:settings-changed", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("aura:settings-changed", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  // Back to Overview on a title change. Also covers the case where the new
  // title is live action and the tab we were on no longer exists.
  useEffect(() => { setTab("overview"); }, [resetKey]);
  useEffect(() => {
    if (!tabs.some((t) => t.id === tab)) setTab("overview");
  }, [tabs, tab]);

  // Roving arrow-key navigation, the expected behaviour for a tablist and the
  // reason the buttons carry an explicit tabIndex.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === tab);
    if (i < 0) return;
    let next = i;
    if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    else return;
    e.preventDefault();
    setTab(tabs[next].id);
    const btns = listRef.current?.querySelectorAll<HTMLButtonElement>("[role='tab']");
    btns?.[next]?.focus();
  };

  // The sliding inner pill (the rail's active pill, one per bar): measured
  // from the selected tab's offsetLeft / offsetWidth, never derived. A tab
  // change slides it on the liquidGlass springs; the first placement and any
  // re-layout (the bar resizing, a font swap, the extras tabs arriving) snap.
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const placedRef = useRef(false);
  const [layoutGen, setLayoutGen] = useState(0);
  const lastGenRef = useRef(0);
  useLayoutEffect(() => {
    const bar = listRef.current;
    const pill = pillRef.current;
    if (!bar || !pill) return;
    const btn = bar.querySelector<HTMLElement>("[role='tab'][aria-selected='true']");
    if (!btn) { pill.classList.remove("is-on"); return; }
    // A narrow column wraps the bar onto two lines: the pill takes the
    // selected tab's line at once (top / height inline) and slides only
    // along it; a change of line snaps rather than sliding diagonally.
    const top = `${btn.offsetTop}px`;
    const lineChanged = pill.style.top !== top;
    pill.style.top = top;
    pill.style.height = `${btn.offsetHeight}px`;
    const snap = !placedRef.current || lastGenRef.current !== layoutGen || lineChanged;
    lastGenRef.current = layoutGen;
    animateSpan(pill, "x", { a: btn.offsetLeft, b: btn.offsetLeft + btn.offsetWidth }, { snap });
    pill.classList.add("is-on");
    placedRef.current = true;
  }, [tab, tabs, layoutGen]);
  useEffect(() => {
    const bar = listRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    let first = true;
    const ro = new ResizeObserver(() => {
      // The first callback reports the size the layout effect already used.
      if (first) { first = false; return; }
      setLayoutGen((g) => g + 1);
    });
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const pill = pillRef.current;
    return () => { if (pill) cancelSpan(pill); };
  }, []);

  // The panel's own scroller: once scrolled, its content fades out under the
  // top edge (`data-scrolled`, written only when the state flips).
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const onPanelScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const on = el.scrollTop > 2;
    if (on !== el.hasAttribute("data-scrolled")) el.toggleAttribute("data-scrolled", on);
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = 0;
    el.removeAttribute("data-scrolled");
  }, [tab, resetKey]);

  // The panel GROWS to fit the Overview, so a Details list a little too long
  // for the base height shows whole instead of behind a scrollbar (the user's
  // call, 2026-12-06). The height is the Overview's, and every tab keeps it: a
  // tab switch never moves the layout (why the panel was fixed to begin with),
  // and the long tabs (Cast, Staff) scroll in it as before. So the Overview
  // stays MOUNTED on every tab (in a zero-height, hidden box) and is measured
  // all along: facts that land or a resize while Cast shows are sized then,
  // never on the switch back. Within one width it only GROWS (per title): the
  // synopsis swaps for each picked episode's, and a panel following every swap
  // moved the logo and Play buttons on each episode click. A new width (a
  // window resize re-wraps everything) takes the measured height as is. Never under the old fixed height, never over PANEL_CEIL, and
  // the page column caps it again: the identity block above is `shrink-0` and
  // this panel shrinks first (overflow-hidden, `min-h-0` up the chain), so the
  // logo can never be pushed off the top.
  const overviewRef = useRef<HTMLDivElement | null>(null);
  const [fitH, setFitH] = useState(0);
  const fitWRef = useRef(0);
  useEffect(() => { setFitH(0); fitWRef.current = 0; }, [resetKey]);
  useEffect(() => {
    const el = overviewRef.current;
    const scroller = scrollRef.current;
    if (!el || !scroller || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const cs = getComputedStyle(scroller);
      const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      // The panel's own border too (border-box height): without it a grown
      // panel came out 2 px short and still showed the scrollbar.
      const panel = scroller.parentElement;
      const border = panel ? panel.offsetHeight - panel.clientHeight : 0;
      const h = Math.ceil(el.offsetHeight + pad + border);
      const w = el.offsetWidth;
      const newWidth = w !== fitWRef.current;
      fitWRef.current = w;
      setFitH((prev) => {
        if (newWidth) return Math.abs(prev - h) > 1 ? h : prev;
        return h > prev + 1 ? h : prev;
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [resetKey]);

  return (
    // WIDTH IS CAPPED, and this is the fix for the panel reading as dead
    // space on an ultrawide. Spanning the full column meant a ~2900px glass
    // bar holding two blocks of text: the measure inside it stayed narrow, the
    // surplus columns came up empty, and the bar cut straight across the
    // artwork's subject. Capping it hands that width back to the art, which is
    // the point of a cinematic layout, and leaves the content at a width it
    // can actually fill. It stays left-aligned with the identity block above
    // so the two read as one column of page furniture.
    // `data-hero-menu-exempt`: a right-click anywhere on the info panel is not
    // a right-click on the hero's backdrop (DetailView's HERO_MENU_EXEMPT).
    <div data-hero-menu-exempt className="flex flex-col gap-3 min-h-0" style={{ width: "min(100%, 74rem)" }}>
      {/* ONE glass control (the rail pattern, round 11): transparent tab
          buttons over a sliding inner pill, instead of a glass pill per tab
          (seven backdrop passes and seven lenses). glass-detail.css. */}
      <div
        ref={listRef}
        role="tablist"
        aria-label="Title information"
        onKeyDown={onKeyDown}
        data-glass-light="control"
        data-liquid="off"
        className="aura-float-glass aura-glass-control aura-hud-tabbar"
      >
        <span ref={pillRef} aria-hidden data-glass-light="rim" className="aura-hud-tabpill" />
        {tabs.map((t) => {
          const on = t.id === tab;
          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={on}
              aria-controls="aura-hud-panel"
              tabIndex={on ? 0 : -1}
              onClick={() => setTab(t.id)}
              // A plain button on the bar: the pill behind it marks the
              // selection; the label takes the rail's lit colour.
              className="aura-hud-tabbtn"
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {/* The panel. Height is CAPPED and the overflow is its own, which is the
          mechanism that keeps the page itself unscrollable. `min-h-0` on both
          this and the flex parent is load-bearing: without it a flex child
          refuses to shrink below its content and the cap silently does
          nothing. */}
      {/* Round 11: the notifications sheet's material (the Liquid menu tier,
          Frosted in Matte), CSS face only (`data-liquid="off"`: far
          over the lens size cap, and it must match the episodes panel). The
          scroller is an inner box so its scrolled fade never masks the glass
          itself. */}
      <div
        id="aura-hud-panel"
        role="tabpanel"
        data-liquid="off"
        data-glass-light="panel"
        className="aura-float-glass aura-detail-panel aura-hud-fit flex flex-col overflow-hidden"
        style={{
          // The base height (roughly 50% taller than the first cut), grown to
          // the Overview's measured height up to the ceiling (see fitH above).
          // Never sized by the CURRENT tab's content: a panel that resized per
          // tab made every switch jump the layout.
          height: fitH > 0
            ? `max(${PANEL_BASE}, min(${fitH}px, ${PANEL_CEIL}))`
            : PANEL_BASE,
        }}
      >
      <div
        ref={scrollRef}
        onScroll={onPanelScroll}
        className="aura-detail-scroll flex-1 min-h-0 px-6 py-5 overflow-y-auto"
        style={{
          scrollbarWidth: "thin",
          scrollbarColor: "rgba(255,255,255,0.12) transparent",
          // The content width never changes with the scrollbar: the hidden
          // Overview is measured on every tab, and a classic scrollbar
          // appearing for Cast or Staff re-wrapped it, so the fitted height
          // (and the layout) moved on the switch.
          scrollbarGutter: "stable",
        }}
      >
        {/* Mounted on every tab (see fitH): off the Overview tab it sits in a
            zero-height, hidden box, so it is measured but takes no space,
            no focus and no scroll height. */}
        <div
          aria-hidden={tab !== "overview" || undefined}
          inert={tab !== "overview" || undefined}
          style={tab === "overview" ? undefined : { height: 0, overflow: "hidden", visibility: "hidden" }}
        >
          <div ref={overviewRef}>{overview}</div>
        </div>
        {/* Anime get the MAL character grid, whose tiles carry both the
            character's art and the actor's. Everything else gets the same
            grid with one face per tile (PersonGrid, assembled in DetailView),
            built from the addon's own cast photos plus the TMDB
            Main / Recurring / Guest tier. The fork is about the DATA: only
            anime have character art to put on a second face. */}
        {tab === "cast"     && (
          <div className="space-y-5">
            {cours.length > 0
              ? <CharactersTab cours={cours} blurNames={blurChars} onSearchName={onSearchTitle} />
              : cast}
            {crew}
          </div>
        )}
        {tab === "songs"    && <SongsTab cours={cours} />}
        {tab === "ratings"  && <RatingsTab cours={cours} />}
        {tab === "staff"    && <StaffTab cours={cours} compact onSearchName={onSearchTitle} />}
        {tab === "related"  && (
          <RelatedTab cours={cours} onSearchTitle={onSearchTitle} />
        )}
        {tab === "trailers" && (
          <TrailersTab cours={cours} onPlay={onPlayTrailer} launchingId={trailerLaunchingId} />
        )}
      </div>
      </div>
    </div>
  );
}
