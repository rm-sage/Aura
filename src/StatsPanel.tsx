// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// StatsPanel - the History page's watch statistics (opened from the "watched"
// chip in the History header). It replaced the "Lifetime" block that used to
// sit in Settings > About; those counters are its last section.
//
// DATA: the History index the page already built (one pass, classified by the
// same `classifyMediaKinds` the type pills use, so a number here is what the
// page shows), prepared ONCE per history change (`preparePlays`) and then one
// O(n) aggregate per (period, type) pick, memoized (src/stats/aggregate.ts,
// node-checked). The lifetime counters come from `get_stats` (stats.rs).
//
// CHARTS: hand-rolled SVG, no library. Per-type colours are fixed hues
// (src/stats/format.ts) so four types stay apart on every theme; single-series
// marks (heat map, weekday and hour bars, the completion bar) use the theme
// accent MARK, `--ln-accent-mark` (lightness floored, so a dark custom accent
// still shows on the panel); the headline tile wash keeps the raw accent. Each chart's accessible name
// (or, for the calendar, an sr-only text readout beside it) carries its values;
// the marks' <title>s are hover tooltips only (inside a role="img" SVG,
// assistive tech never reaches them). The time chart is keyboard-walkable
// (arrow keys) with a live readout.
//
// SURFACE: a modal dialog on the menu-tier `.aura-float-glass` (too large for a
// Liquid lens: CSS face), portalled to document.body (ContextMenuHost renders
// inline in the shell), its dim a SIBLING layer. Sections inside are CONTENT
// (`.aura-stats-card`, glass-stats.css), never glass on glass. Escape is a
// window CAPTURE listener, stopped, yielding to an open context menu; Tab wraps
// inside; focus goes back to the opener on close.
//
// SHARE: "Copy image" / "Save image" draw the period's summary on a canvas
// (src/stats/shareImage.ts) with the Aura watermark. Copy goes through the
// clipboard plugin's writeImage (capability `clipboard-manager:allow-write-image`),
// Save through `save_stats_image` (stats.rs) into the screenshot folder.
// ---------------------------------------------------------------------------

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { writeImage } from "@tauri-apps/plugin-clipboard-manager";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { SegmentedControl, type SegmentOption } from "./settingsControls";
import Tooltip from "./Tooltip";
import { shrinkPoster } from "./posterSize";
import type { IndexedEntry } from "./historyIndex";
import auraIconAsset from "./assets/aura-icon.png";
import auraMarkSmall26 from "./assets/aura-icon-small-26.png";
import auraMarkSmall52 from "./assets/aura-icon-small-52.png";
import {
  HEAT_STEPS, STAT_TYPES, buildHeatmap, computeStats, dateOfDay, dayNumOf, deltaRatio, formatAxis,
  formatHours, heatLevelOf, niceAxisStep, preparePlays,
  type Bucket, type Heatmap, type PeriodId, type PeriodStats, type StatPlay, type StatType, type TypeFilter,
} from "./stats/aggregate";
import {
  FILTER_LABELS, PERIOD_LABELS, PERIOD_SHORT, TYPE_COLORS, TYPE_LABELS,
  bucketLabel, bucketTitle, fmtDay, fmtLongDay, fmtMonthShort, rangeLabel,
} from "./stats/format";
import "./styles/glass-stats.css";

interface AuraStats {
  watched_movie_secs: number;
  watched_series_secs: number;
  watched_anime_secs: number;
  streams_played: number;
  home_view_secs: number;
}

const PERIODS: PeriodId[] = ["7d", "21d", "30d", "90d", "12m", "all"];
const PERIOD_OPTIONS: SegmentOption<PeriodId>[] = PERIODS.map((p) => ({
  value: p, label: PERIOD_SHORT[p], title: PERIOD_LABELS[p],
}));
const FILTER_OPTIONS: SegmentOption<TypeFilter>[] = (["all", "anime", "series", "movie"] as TypeFilter[])
  .map((f) => ({ value: f, label: FILTER_LABELS[f] }));

const NUM = new Intl.NumberFormat();
const HEAT_ALPHA = [0, 0.22, 0.4, 0.62, 0.88] as const;
const EMPTY_FILL = "rgb(255 255 255 / 0.06)";
/** The accent MARK (lightness floored) at a share: a dark custom accent
 *  vanished on the panel as the raw accent. */
const accentMark = (pct: number) => `color-mix(in srgb, var(--ln-accent-mark) ${pct}%, transparent)`;
const heatFill = (level: number) =>
  level <= 0 ? EMPTY_FILL : accentMark(Math.round(HEAT_ALPHA[Math.min(level, HEAT_STEPS)] * 100));
const ACCENT_BAR = accentMark(72);
const ACCENT_BAR_PEAK = accentMark(95);

/** First day of the week for the user's locale, 0 = Sunday (the History
 *  calendar's probe). */
const WEEK_START: number = (() => {
  try {
    const loc = new Intl.Locale(navigator.language || "en-US") as Intl.Locale & {
      weekInfo?: { firstDay?: number };
      getWeekInfo?: () => { firstDay?: number };
    };
    const fd = (loc.getWeekInfo?.() ?? loc.weekInfo)?.firstDay;
    if (typeof fd === "number" && fd >= 1 && fd <= 7) return fd % 7;
  } catch { /* fall through */ }
  return 0;
})();
const WEEKDAY_SHORT = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });
const WEEKDAY_LONG = new Intl.DateTimeFormat(undefined, { weekday: "long", timeZone: "UTC" });
/** 1970-01-04 was a Sunday: day number 3. */
const weekdayName = (dow: number, long = false) =>
  (long ? WEEKDAY_LONG : WEEKDAY_SHORT).format(dateOfDay(3 + dow));

const MONTH_YEAR_LONG = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" });

const HOUR_FMT = new Intl.DateTimeFormat(undefined, { hour: "numeric" });
const hourLabel = (h: number) => HOUR_FMT.format(new Date(2000, 0, 1, h));

function readAccentRgb(): [number, number, number] {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--ln-accent-rgb");
    const p = raw.trim().split(/[\s,/]+/).map(Number);
    if (p.length >= 3 && p.slice(0, 3).every((v) => Number.isFinite(v))) return [p[0], p[1], p[2]];
  } catch { /* fall through */ }
  return [91, 164, 255];
}

/** Lifetime counters: "-" under a minute, as Settings showed them. */
function lifetimeHours(secs: number | undefined): string {
  if (!secs || secs < 60) return "-";
  return formatHours(secs);
}

/** Element width, tracked by a ResizeObserver (disconnected on unmount). */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(Math.floor(el.clientWidth));
    const ro = new ResizeObserver((entries) => {
      const cw = Math.floor(entries[0]?.contentRect.width ?? 0);
      setW((prev) => (prev === cw ? prev : cw));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const InfoIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
       strokeLinecap="round" aria-hidden>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 7.5v.01" />
  </svg>
);

const RULES = (
  <span className="block max-w-[340px] whitespace-normal text-[12px] leading-relaxed">
    Watched time is each play&rsquo;s watched seconds, capped at the runtime (a play with no
    watched time counts its runtime). Skipped episodes count as skips, not time. A play
    belongs to the day it ended, like the History list. Anime movies count under both
    Anime and Movies, as on the page, and are coloured Anime in the charts. Watched to
    the end means the play stopped within the last 4 minutes or 10% of the runtime,
    whichever is longer, and past half of it, so leaving as the ending starts counts. A session is plays less than 30 minutes apart.
    Daily average is per active day (a day with at least one play).
    The Lifetime counters are kept by Aura since install, separately from History.
  </span>
);

// ---------------------------------------------------------------------------

export default function StatsPanel({
  items, loaded, loadError, initialType, onClose, opener,
}: {
  items: readonly IndexedEntry[];
  loaded: boolean;
  /** Set while the history file cannot be read (the store keeps retrying). */
  loadError?: string | null;
  initialType: TypeFilter;
  onClose: () => void;
  /** Focus goes back here on close. */
  opener: HTMLElement | null;
}) {
  const titleId = useId();
  const rulesId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  /** The current press started on the dim (outside the card). */
  const pressOnDim = useRef(false);
  /** The current press was released on the dim (outside the card). */
  const releaseOnDim = useRef(false);
  const [period, setPeriod] = useState<PeriodId>("30d");
  const [type, setType] = useState<TypeFilter>(initialType);
  // Fixed for the visit: a panel left open over midnight keeps its window.
  const [today] = useState(() => dayNumOf(Date.now()));
  const [lifetime, setLifetime] = useState<AuraStats | null>(null);

  useEffect(() => {
    let alive = true;
    invoke<AuraStats>("get_stats").then((s) => { if (alive) setLifetime(s); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const plays = useMemo(() => preparePlays(items.map((it): StatPlay => ({
    ts: it.ts,
    titleKey: it.titleKey,
    name: it.entry.name,
    poster: it.entry.poster ?? null,
    kinds: it.kinds,
    parentId: it.entry.parent_id ?? null,
    episode: it.entry.episode ?? null,
    duration: it.entry.duration ?? null,
    watchedSeconds: it.entry.watched_seconds ?? null,
    skipped: !!it.entry.skipped,
  }))), [items]);

  const stats = useMemo(() => computeStats(plays, period, type, today), [plays, period, type, today]);
  const heat = useMemo(() => buildHeatmap(plays, type, today, WEEK_START), [plays, type, today]);

  // ---- Focus, Escape, Tab ---------------------------------------------------
  const close = useCallback(() => {
    onClose();
    if (opener && opener.isConnected) opener.focus({ preventScroll: true });
  }, [onClose, opener]);

  // Focus goes to the scrolling BODY on open, not the card: Chromium scrolls
  // from the focused element up through its ancestors, and the body is the
  // card's child, so with the card focused PageDown / Space / End / the
  // arrows moved nothing (RowOverlayShell does the same).
  useEffect(() => {
    (bodyRef.current ?? cardRef.current)?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // A context menu raised over the panel takes its own Escape first.
      if (document.querySelector("[data-aura-context-menu]")) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close]);

  const onCardKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const card = cardRef.current;
    if (!card) return;
    if (e.key !== "Tab") {
      // A scroll key on the card itself (focus lands there after a click on
      // the header's plain text) scrolls the body: the card is not a
      // scroller and nothing above it is. Keys on the body scroll it
      // natively; controls (the radios, buttons, the time chart) keep theirs.
      const body = bodyRef.current;
      if (!body || e.target !== card || e.altKey || e.ctrlKey || e.metaKey) return;
      const page = Math.max(40, body.clientHeight - 48);
      let top: number | null = null;
      switch (e.key) {
        case "PageDown": top = body.scrollTop + page; break;
        case "PageUp": top = body.scrollTop - page; break;
        case "End": top = body.scrollHeight; break;
        case "Home": top = 0; break;
        case "ArrowDown": top = body.scrollTop + 40; break;
        case "ArrowUp": top = body.scrollTop - 40; break;
        case " ": top = body.scrollTop + (e.shiftKey ? -page : page); break;
      }
      if (top == null) return;
      e.preventDefault();
      body.scrollTo({ top });
      return;
    }
    const list = [...card.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    )].filter((el) =>
      // tabIndex >= 0 drops a roving radiogroup's unselected radios (-1), which
      // are buttons but not tab stops.
      el.tabIndex >= 0 && (el.offsetParent !== null || el === document.activeElement));
    if (list.length === 0) { e.preventDefault(); return; }
    const first = list[0], last = list[list.length - 1];
    const a = document.activeElement instanceof HTMLElement ? document.activeElement : card;
    // By document position, so focus on the card or the body (both
    // tabIndex -1, not in the list) wraps too: Tab from the body with no
    // stop after it (history still loading) must not leave the dialog.
    const follows = (el: HTMLElement) => !!(a.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (e.shiftKey) {
      if (a === first || !list.some((el) => el !== a && !follows(el))) { e.preventDefault(); last.focus(); }
    } else if (a === last || !list.some(follows)) {
      e.preventDefault();
      first.focus();
    }
  }, []);

  // ---- Share ---------------------------------------------------------------
  const [shareBusy, setShareBusy] = useState<"copy" | "save" | null>(null);
  const [shareMsg, setShareMsg] = useState<{ text: string; tone: "ok" | "err"; path?: string } | null>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const saveBtnRef = useRef<HTMLButtonElement>(null);
  /** The message's time ran out while focus was on its "Show in folder":
   *  it goes once focus leaves the status. */
  const msgExpired = useRef(false);
  const dropShareMsg = useCallback(() => {
    msgExpired.current = false;
    // Never leave focus on a removed control (it would fall to <body>,
    // outside the dialog's Tab trap): back to Save image, else the card.
    const a = document.activeElement;
    if (a && statusRef.current?.contains(a)) {
      const save = saveBtnRef.current;
      (save && !save.disabled ? save : cardRef.current)?.focus({ preventScroll: true });
    }
    setShareMsg(null);
  }, []);
  useEffect(() => {
    if (!shareMsg) return;
    msgExpired.current = false;
    const t = window.setTimeout(() => {
      // Never pull the button out from under keyboard focus: hold the
      // message until focus leaves it (the span's onBlur).
      if (statusRef.current?.contains(document.activeElement)) { msgExpired.current = true; return; }
      setShareMsg(null);
    }, shareMsg.path ? 8000 : 3500);
    return () => window.clearTimeout(t);
  }, [shareMsg]);

  const render = useCallback(async () => {
    const { renderShareImage } = await import("./stats/shareImage");
    return renderShareImage({
      stats,
      periodLabel: PERIOD_LABELS[period],
      typeLabel: FILTER_LABELS[type],
      rangeLabel: rangeLabel(stats.range.start, stats.range.end),
      accentRgb: readAccentRgb(),
      iconUrl: auraIconAsset,
      watermarkIconUrls: [auraMarkSmall26, auraMarkSmall52],
      posterUrl: (raw) => (raw ? shrinkPoster(raw, 92) ?? null : null),
    });
  }, [stats, period, type]);

  const copyImage = useCallback(async () => {
    // Never share an image built from a partial history (still loading, or
    // the file unreadable and only this session's plays listed).
    if (shareBusy || !loaded) return;
    setShareBusy("copy");
    try {
      const blob = await render();
      await writeImage(new Uint8Array(await blob.arrayBuffer()));
      setShareMsg({ text: "Image copied to the clipboard", tone: "ok" });
    } catch {
      setShareMsg({ text: "Could not copy the image", tone: "err" });
    } finally {
      setShareBusy(null);
    }
  }, [render, shareBusy, loaded]);

  const saveImage = useCallback(async () => {
    if (shareBusy || !loaded) return;
    setShareBusy("save");
    try {
      const blob = await render();
      const path = await invoke<string>("save_stats_image", new Uint8Array(await blob.arrayBuffer()));
      const name = path.split(/[\\/]/).pop() ?? path;
      setShareMsg({ text: `Saved ${name}`, tone: "ok", path });
    } catch {
      setShareMsg({ text: "Could not save the image", tone: "err" });
    } finally {
      setShareBusy(null);
    }
  }, [render, shareBusy, loaded]);

  const empty = loaded && plays.length === 0;
  const s = stats.summary;
  const periodDays = stats.range.end - stats.range.start + 1;

  return createPortal(
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center px-6 pb-6 pt-[52px]"
      // Close only on a press that both started and ended outside the card: a
      // drag from inside it (a text selection) released over the dim clicks
      // this common ancestor and must not close the panel.
      // A press from the dim released over the card clicks this ancestor
      // too, so where the press ENDED is recorded on pointerup (its target
      // is the element under the pointer: no pointer capture here).
      onPointerDown={(e) => { pressOnDim.current = !cardRef.current?.contains(e.target as Node); }}
      onPointerUp={(e) => { releaseOnDim.current = !cardRef.current?.contains(e.target as Node); }}
      onClick={(e) => {
        const ok = pressOnDim.current && releaseOnDim.current && !cardRef.current?.contains(e.target as Node);
        pressOnDim.current = false;
        releaseOnDim.current = false;
        if (ok) close();
      }}
    >
      {/* The dim + blur is a SIBLING layer, never the wrapper: a filter on an
          ancestor would blind the card's own glass. */}
      <div aria-hidden className="aura-modal-backdrop-in absolute inset-0 bg-black/60 backdrop-blur-sm" />
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onCardKeyDown}
        onClick={(e) => e.stopPropagation()}
        data-liquid="off"
        className="aura-stats-panel aura-float-glass aura-modal-card-in relative rounded-3xl flex flex-col overflow-hidden focus:outline-none"
      >
        {/* Header */}
        <div className="shrink-0 px-6 pt-5 pb-4 flex flex-wrap items-start gap-x-6 gap-y-3 border-b border-white/8">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 id={titleId} className="text-white text-xl font-semibold tracking-tight">Watch stats</h2>
              <Tooltip text="How these numbers are counted" content={RULES} pos="bottom">
                <span
                  tabIndex={0}
                  role="note"
                  aria-label="How these numbers are counted"
                  aria-describedby={rulesId}
                  className="inline-flex text-white/55 hover:text-white/85 focus-visible:text-white/85 outline-none cursor-help"
                >
                  <InfoIcon />
                </span>
              </Tooltip>
              {/* The rules for assistive tech: the tooltip mounts only while
                  shown and nothing references it. */}
              <span id={rulesId} className="sr-only">{RULES}</span>
            </div>
            <p className="text-white/60 text-[13px] mt-0.5 tabular-nums">
              {PERIOD_LABELS[period]}{type !== "all" ? ` · ${FILTER_LABELS[type]}` : ""} · {rangeLabel(stats.range.start, stats.range.end)}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={copyImage}
              // Busy is aria-disabled, never disabled: disabling the focused
              // button drops focus to <body>, outside the dialog's Tab trap.
              disabled={!loaded || empty}
              aria-disabled={!!shareBusy || undefined}
              className="aura-glass-flat aura-glass-press px-3.5 py-1.5 rounded-full text-xs font-medium text-white/80 hover:text-white disabled:opacity-40 aria-disabled:opacity-40"
            >
              {shareBusy === "copy" ? "Copying..." : "Copy image"}
            </button>
            <button
              ref={saveBtnRef}
              type="button"
              onClick={saveImage}
              disabled={!loaded || empty}
              aria-disabled={!!shareBusy || undefined}
              className="aura-glass-flat aura-glass-press px-3.5 py-1.5 rounded-full text-xs font-medium text-white/80 hover:text-white disabled:opacity-40 aria-disabled:opacity-40"
            >
              {shareBusy === "save" ? "Saving..." : "Save image"}
            </button>
            <button
              type="button"
              onClick={close}
              aria-label="Close stats"
              className="aura-glass-flat aura-glass-press w-8 h-8 rounded-full flex items-center justify-center text-white/70 hover:text-white"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"
                   strokeLinecap="round" aria-hidden>
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
          <div className="basis-full flex flex-wrap items-center gap-3">
            <SegmentedControl size="sm" ariaLabel="Period" value={period} options={PERIOD_OPTIONS} onChange={setPeriod} />
            <SegmentedControl size="sm" ariaLabel="Type" value={type} options={FILTER_OPTIONS} onChange={setType} />
            <span
              ref={statusRef}
              role="status"
              aria-live="polite"
              className="ml-auto text-[12px] min-h-[1em]"
              onBlur={(e) => {
                // A window switch keeps focus on the button: hold until the
                // user really moves on inside the app.
                if (!msgExpired.current || !document.hasFocus()) return;
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                dropShareMsg();
              }}
            >
              {shareMsg && (
                <span className={shareMsg.tone === "err" ? "text-rose-300" : "text-white/70"}>
                  {shareMsg.text}
                  {shareMsg.path && (
                    <button
                      type="button"
                      onClick={() => { revealItemInDir(shareMsg.path!).catch(() => {}); }}
                      className="ml-2 underline underline-offset-2 text-white/80 hover:text-white"
                    >
                      Show in folder
                    </button>
                  )}
                </span>
              )}
            </span>
          </div>
        </div>

        {/* Body */}
        <div
          ref={bodyRef}
          tabIndex={-1}
          className="aura-stats-body flex-1 min-h-0 overflow-y-auto px-6 py-5 focus:outline-none"
        >
          {!loaded ? (
            <p className="text-white/60 text-sm py-10 text-center">
              {loadError
                ? "Aura can't read your history file right now (another program may have it open). Retrying..."
                : "Loading your history..."}
            </p>
          ) : empty ? (
            <p className="text-white/60 text-sm py-10 text-center">
              Nothing to count yet. Plays you finish, or episodes you skip, show up here.
            </p>
          ) : (
            <div className="flex flex-col gap-4">
              {/* Headline tiles */}
              <div className="aura-stats-tiles">
                <Tile label="Time watched" value={formatHours(s.secs)} cur={s.secs} prev={stats.prevSummary?.secs}
                      prevText={stats.prevSummary ? formatHours(stats.prevSummary.secs) : null} period={period} strong />
                <Tile label="Episodes" value={NUM.format(s.episodes)} cur={s.episodes} prev={stats.prevSummary?.episodes}
                      prevText={stats.prevSummary ? NUM.format(stats.prevSummary.episodes) : null} period={period} />
                <Tile label="Movies" value={NUM.format(s.movies)} cur={s.movies} prev={stats.prevSummary?.movies}
                      prevText={stats.prevSummary ? NUM.format(stats.prevSummary.movies) : null} period={period} />
                <Tile label="Titles" value={NUM.format(s.titles)} cur={s.titles} prev={stats.prevSummary?.titles}
                      prevText={stats.prevSummary ? NUM.format(stats.prevSummary.titles) : null} period={period} />
                <Tile label="Active days" value={NUM.format(s.activeDays)} sub={`of ${NUM.format(periodDays)}`}
                      cur={s.activeDays} prev={stats.prevSummary?.activeDays}
                      prevText={stats.prevSummary ? NUM.format(stats.prevSummary.activeDays) : null} period={period} />
                <Tile label="Best streak" value={`${s.longestStreak}`} sub={s.longestStreak === 1 ? "day" : "days"}
                      cur={s.longestStreak} prev={stats.prevSummary?.longestStreak}
                      prevText={stats.prevSummary
                        ? `${stats.prevSummary.longestStreak} day${stats.prevSummary.longestStreak === 1 ? "" : "s"}`
                        : null} period={period} />
                <Tile label="Daily average" value={formatHours(s.avgPerActiveDay)} cur={s.avgPerActiveDay}
                      prev={stats.prevSummary?.avgPerActiveDay}
                      prevText={stats.prevSummary ? formatHours(stats.prevSummary.avgPerActiveDay) : null} period={period} />
              </div>

              {/* Time chart + type breakdown */}
              <div className="aura-stats-split">
                <section className="aura-stats-card min-w-0" aria-label="Time watched over the period">
                  <CardHead title="Time watched" right={<TypeLegend byType={stats.byType} />} />
                  <TimeChart stats={stats} />
                </section>
                <section className="aura-stats-card" aria-label="Breakdown by type">
                  <CardHead title="By type" />
                  <TypeBreakdown byType={stats.byType} total={s.secs} />
                </section>
              </div>

              {/* Heat map */}
              <section className="aura-stats-card" aria-label="Daily watch time, last 12 months">
                <CardHead
                  title="Calendar"
                  right={<span className="text-white/55 text-[12px]">Last 12 months{type !== "all" ? `, ${FILTER_LABELS[type]}` : ""}</span>}
                />
                <HeatmapView heat={heat} periodStart={stats.range.start} dimOutside={period !== "all"} />
              </section>

              {/* Top titles + rhythm + binges */}
              <div className="aura-stats-split">
                <section className="aura-stats-card min-w-0" aria-label="Top titles">
                  <CardHead title="Top titles" />
                  <TopTitles stats={stats} />
                </section>
                <div className="flex flex-col gap-4 min-w-0">
                  <section className="aura-stats-card" aria-label="When you watch">
                    <CardHead title="When you watch" />
                    <WeekdayBars values={stats.dow} />
                    <HourBars values={stats.hours} />
                  </section>
                  <section className="aura-stats-card" aria-label="Binges and completion">
                    <CardHead title="Binges and completion" />
                    <BingeFacts stats={stats} />
                  </section>
                </div>
              </div>
            </div>
          )}

          {/* Lifetime (moved here from Settings > About) */}
          <section className="aura-stats-card mt-4" aria-label="Lifetime">
            <CardHead
              title="Lifetime"
              right={<span className="text-white/55 text-[12px]">Counted by Aura since install</span>}
            />
            <div className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-x-6 gap-y-2 text-[13px]">
              <LifetimeRow label="Movies watched" value={lifetimeHours(lifetime?.watched_movie_secs)} />
              <LifetimeRow label="Series watched" value={lifetimeHours(lifetime?.watched_series_secs)} />
              <LifetimeRow label="Anime watched" value={lifetimeHours(lifetime?.watched_anime_secs)} />
              <LifetimeRow label="Streams played" value={NUM.format(lifetime?.streams_played ?? 0)} />
              <LifetimeRow
                label="Hovered Home"
                value={lifetimeHours(lifetime?.home_view_secs)}
                tooltip="Time spent staring at the home screen, instead of pressing play."
              />
            </div>
          </section>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function CardHead({ title, right }: { title: string; right?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 mb-3 min-h-[20px]">
      <h3 className="text-white/90 text-[13.5px] font-semibold tracking-tight">{title}</h3>
      {right}
    </div>
  );
}

function LifetimeRow({ label, value, tooltip }: { label: string; value: string; tooltip?: string }) {
  const row = (
    <div className="flex-1 min-w-0 flex items-baseline justify-between gap-2">
      <span className="text-white/60 truncate">{label}</span>
      <span className="text-white/90 font-mono tabular-nums">{value}</span>
      {/* The hover text, for assistive tech (the tooltip is mouse-only). */}
      {tooltip && <span className="sr-only">{tooltip}</span>}
    </div>
  );
  return tooltip ? <Tooltip text={tooltip} pos="top" className="w-full">{row}</Tooltip> : row;
}

function Tile({
  label, value, sub, cur, prev, prevText, period, strong = false,
}: {
  label: string;
  value: string;
  sub?: string;
  cur: number;
  prev: number | null | undefined;
  prevText: string | null;
  period: PeriodId;
  strong?: boolean;
}) {
  const r = deltaRatio(cur, prev);
  let delta: React.ReactNode = null;
  if (r != null && prevText != null) {
    const pct = r === Infinity ? null : Math.round(r * 100);
    const up = r === Infinity || (pct ?? 0) > 0;
    const flat = pct === 0;
    const text = r === Infinity ? "new" : flat ? "same" : `${up ? "+" : ""}${pct}%`;
    delta = (
      <Tooltip text={`Previous ${PERIOD_SHORT[period]}: ${prevText}`} pos="top" className="shrink-0">
        <span
          className={`text-[11px] font-medium tabular-nums ${flat ? "text-white/55" : up ? "text-emerald-300" : "text-rose-300"}`}
        >
          <span aria-hidden>
            {!flat && r !== Infinity && (up ? "▲ " : "▼ ")}
            {text}
          </span>
          {/* Read without focus: a generic span's aria-label is not. */}
          <span className="sr-only">{`${text} against the previous ${PERIOD_SHORT[period]} (${prevText})`}</span>
        </span>
      </Tooltip>
    );
  }
  return (
    <div className={`aura-stats-tile${strong ? " is-strong" : ""}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-white/60 text-[12px] truncate">{label}</span>
        {delta}
      </div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="text-white text-[22px] font-semibold tabular-nums leading-tight">{value}</span>
        {sub && <span className="text-white/55 text-[12px]">{sub}</span>}
      </div>
    </div>
  );
}

function TypeLegend({ byType }: { byType: Record<StatType, number> }) {
  const shown = STAT_TYPES.filter((t) => byType[t] > 0);
  if (shown.length === 0) return null;
  return (
    <div className="flex items-center gap-3 text-[12px] text-white/70">
      {shown.map((t) => (
        <span key={t} className="inline-flex items-center gap-1.5">
          <span aria-hidden className="w-2.5 h-2.5 rounded-[3px]" style={{ background: TYPE_COLORS[t] }} />
          {TYPE_LABELS[t]}
        </span>
      ))}
    </div>
  );
}

// ---- Time chart --------------------------------------------------------------

const CHART_H = 200;
const CHART_L = 40;
const CHART_B = 22;
const CHART_T = 8;

const TimeChart = memo(function TimeChart({ stats }: { stats: PeriodStats }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  // The pointer's bucket and the keyboard's, kept apart: the slider's value
  // follows the keyboard only, so a mouse crossing the focused chart never
  // changes (and announces) it. The picture follows the pointer first.
  const [hover, setHover] = useState<number | null>(null);
  const [kbIndex, setKbIndex] = useState<number | null>(null);
  const buckets = stats.buckets;
  const g = stats.range.granularity;
  const n = Math.max(1, buckets.length);
  useEffect(() => { setHover(null); setKbIndex(null); }, [stats]);

  const plotW = Math.max(0, width - CHART_L - 4);
  const plotH = CHART_H - CHART_B - CHART_T;
  const max = buckets.reduce((m, b) => Math.max(m, b.total), 0);
  const step = niceAxisStep(max);
  const top = Math.max(step, Math.ceil(max / step) * step);
  const slot = plotW / n;
  const bw = Math.max(1.5, Math.min(36, slot * 0.7));
  const labelEvery = Math.max(1, Math.ceil((n * 56) / Math.max(1, plotW)));
  const ticks: number[] = [];
  for (let v = 0; v <= top + 1; v += step) ticks.push(v);

  const clamp = (i: number) => Math.max(0, Math.min(n - 1, i));
  const shown = hover ?? (kbIndex != null ? clamp(kbIndex) : null);
  const hb = shown != null ? buckets[shown] : null;
  // The chart is a slider over its buckets: an interactive role, so NVDA and
  // JAWS switch to focus mode and pass the arrow keys through (role="img"
  // kept them for the virtual cursor, and the walk was its only readout).
  const now = clamp(kbIndex ?? n - 1);
  const nowBucket = buckets[now];
  const onKey = (e: React.KeyboardEvent) => {
    if (
      e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "ArrowDown"
      || e.key === "Home" || e.key === "End"
    ) {
      e.preventDefault();
      setKbIndex((k) => {
        const cur = k ?? n - 1;
        if (e.key === "Home") return 0;
        if (e.key === "End") return n - 1;
        const fwd = e.key === "ArrowRight" || e.key === "ArrowUp";
        return Math.max(0, Math.min(n - 1, cur + (fwd ? 1 : -1)));
      });
    }
  };

  return (
    <div ref={ref} className="relative">
      {width > 0 && (
        <svg
          width={width}
          height={CHART_H}
          role="slider"
          tabIndex={0}
          aria-label={`Time watched per ${g}, ${rangeLabel(stats.range.start, stats.range.end)}. Use the arrow keys to read each ${g}.`}
          aria-valuemin={0}
          aria-valuemax={n - 1}
          aria-valuenow={now}
          aria-valuetext={nowBucket ? `${bucketTitle(nowBucket, g)}: ${formatHours(nowBucket.total)}` : undefined}
          className="block outline-none rounded-md aura-stats-focus"
          onPointerLeave={() => setHover(null)}
          onKeyDown={onKey}
          // Arm the keyboard index on KEYBOARD focus only: a click focuses the
          // chart too, and the tooltip must still leave with the pointer.
          onFocus={(e) => { if (e.currentTarget.matches(":focus-visible")) setKbIndex((k) => k ?? n - 1); }}
          onBlur={() => setKbIndex(null)}
        >
          {ticks.map((v) => {
            const y = Math.round(CHART_T + plotH - (v / top) * plotH) + 0.5;
            return (
              <g key={v}>
                <line x1={CHART_L} x2={CHART_L + plotW} y1={y} y2={y} stroke="rgb(255 255 255 / 0.08)" />
                <text x={CHART_L - 8} y={y + 4} textAnchor="end" className="aura-stats-axis">{formatAxis(v)}</text>
              </g>
            );
          })}
          {buckets.map((b, i) => {
            const x = CHART_L + i * slot + (slot - bw) / 2;
            let base = CHART_T + plotH;
            const parts = STAT_TYPES.filter((t) => b.secs[t] > 0);
            const dim = shown != null && shown !== i;
            return (
              <g key={b.start} opacity={dim ? 0.55 : 1}>
                {parts.map((t, k) => {
                  const h = (b.secs[t] / top) * plotH;
                  const y = base - h;
                  base = y;
                  const r = k === parts.length - 1 ? Math.min(3, bw / 2, h) : 0;
                  return <path key={t} d={barPath(x, y, bw, h, r)} fill={TYPE_COLORS[t]} />;
                })}
                <rect
                  x={CHART_L + i * slot}
                  y={CHART_T}
                  width={Math.max(1, slot)}
                  height={plotH}
                  fill="transparent"
                  onPointerEnter={() => setHover(i)}
                />
              </g>
            );
          })}
          {buckets.map((b, i) => {
            if (!(i % labelEvery === 0 || i === n - 1)) return null;
            if (i !== n - 1 && n - 1 - i < labelEvery) return null;
            const cx = CHART_L + i * slot + slot / 2;
            return (
              <text
                key={`l${b.start}`}
                x={Math.max(CHART_L + 14, Math.min(CHART_L + plotW - 14, cx))}
                y={CHART_H - 6}
                textAnchor="middle"
                className="aura-stats-axis"
              >
                {bucketLabel(b, g, n)}
              </text>
            );
          })}
        </svg>
      )}
      {hb && shown != null && (
        <ChartTip
          left={CHART_L + shown * slot + slot / 2}
          width={width}
          bucket={hb}
          title={bucketTitle(hb, g)}
        />
      )}
    </div>
  );
});

function barPath(x: number, y: number, w: number, h: number, r: number): string {
  if (h <= 0) return "";
  if (r <= 0) return `M${x},${y}h${w}v${h}h${-w}z`;
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}z`;
}

function ChartTip({ left, width, bucket, title }: { left: number; width: number; bucket: Bucket; title: string }) {
  // Beside the hovered bar, inside the plot (above it the body scroller would
  // clip it): to the right when it fits, else to the left. CONTENT, not glass
  // (`.aura-stats-tip`): a backdrop pass inside the panel's glass would sample
  // only the panel.
  const TIP_W = 180;
  const right = left + 14;
  const x = right + TIP_W <= width ? right : Math.max(0, left - 14 - TIP_W);
  return (
    <div
      aria-hidden
      className="aura-stats-tip absolute pointer-events-none rounded-xl px-3 py-2 text-[12px]"
      style={{ left: x, top: CHART_T, width: TIP_W }}
    >
      <div className="text-white/90 font-medium">{title}</div>
      <div className="text-white text-[14px] font-semibold tabular-nums mt-0.5">{formatHours(bucket.total)}</div>
      {STAT_TYPES.filter((t) => bucket.secs[t] > 0).map((t) => (
        <div key={t} className="flex items-center justify-between gap-2 text-white/75 tabular-nums">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-[2px]" style={{ background: TYPE_COLORS[t] }} />
            {TYPE_LABELS[t]}
          </span>
          {formatHours(bucket.secs[t])}
        </div>
      ))}
      <div className="text-white/60 mt-0.5">{bucket.plays} play{bucket.plays === 1 ? "" : "s"}</div>
    </div>
  );
}

// ---- Type breakdown (donut) ----------------------------------------------------

function TypeBreakdown({ byType, total }: { byType: Record<StatType, number>; total: number }) {
  const R = 46, SW = 14, C = 2 * Math.PI * R;
  const parts = STAT_TYPES.filter((t) => byType[t] > 0);
  const sum = parts.reduce((a, t) => a + byType[t], 0);
  let acc = 0;
  return (
    <div className="flex items-center gap-5 flex-wrap">
      <svg width={120} height={120} viewBox="0 0 120 120" role="img"
           aria-label={parts.map((t) => `${TYPE_LABELS[t]} ${Math.round((byType[t] / Math.max(1, sum)) * 100)}%`).join(", ") || "No watch time"}>
        <circle cx={60} cy={60} r={R} fill="none" stroke="rgb(255 255 255 / 0.07)" strokeWidth={SW} />
        {sum > 0 && parts.map((t) => {
          const len = (byType[t] / sum) * C;
          const gap = parts.length > 1 ? Math.min(2, len / 3) : 0;
          const el = (
            <circle
              key={t}
              cx={60} cy={60} r={R} fill="none"
              stroke={TYPE_COLORS[t]}
              strokeWidth={SW}
              strokeDasharray={`${Math.max(0, len - gap)} ${C}`}
              strokeDashoffset={-acc}
              transform="rotate(-90 60 60)"
            >
              <title>{`${TYPE_LABELS[t]}: ${formatHours(byType[t])}`}</title>
            </circle>
          );
          acc += len;
          return el;
        })}
        <text x={60} y={58} textAnchor="middle" className="aura-stats-donut-value">{formatHours(total)}</text>
        <text x={60} y={74} textAnchor="middle" className="aura-stats-axis">total</text>
      </svg>
      <ul className="flex-1 min-w-[140px] flex flex-col gap-1.5 text-[12.5px]">
        {STAT_TYPES.filter((t) => t !== "other" || byType.other > 0).map((t) => (
          <li key={t} className="flex items-center gap-2">
            <span aria-hidden className="w-2.5 h-2.5 rounded-[3px] shrink-0" style={{ background: TYPE_COLORS[t] }} />
            <span className="text-white/75 flex-1">{TYPE_LABELS[t]}</span>
            <span className="text-white/90 tabular-nums">{formatHours(byType[t])}</span>
            <span className="text-white/55 tabular-nums w-10 text-right">
              {sum > 0 ? `${Math.round((byType[t] / sum) * 100)}%` : "-"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- Heat map -------------------------------------------------------------------

const HeatmapView = memo(function HeatmapView({
  heat, periodStart, dimOutside,
}: {
  heat: Heatmap;
  periodStart: number;
  dimOutside: boolean;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const LABEL_W = 30, TOP = 16;
  const step = Math.max(6, Math.min(21, (width - LABEL_W) / heat.weeks));
  const cell = Math.max(4, step - (step > 10 ? 3 : 2));
  const svgW = LABEL_W + heat.weeks * step;
  const svgH = TOP + 7 * step;

  const content = useMemo(() => {
    if (width <= 0) return null;
    const cells: React.ReactNode[] = [];
    const months: React.ReactNode[] = [];
    let lastMonth = -1;
    for (let w = 0; w < heat.weeks; w++) {
      const colDay = heat.first + w * 7;
      const m = dateOfDay(colDay).getUTCMonth();
      if (m !== lastMonth) {
        // Skip a label crammed against the next one at the very start.
        if (!(w === 0 && dateOfDay(colDay + 7).getUTCMonth() !== m) && w < heat.weeks - 1) {
          months.push(
            <text key={`m${w}`} x={LABEL_W + w * step} y={10} className="aura-stats-axis">{fmtMonthShort(colDay)}</text>,
          );
        }
        lastMonth = m;
      }
      for (let r = 0; r < 7; r++) {
        const day = colDay + r;
        if (day > heat.today) break;
        const secs = heat.secs[day - heat.first];
        const level = heatLevelOf(secs, heat.thresholds);
        const outside = dimOutside && day < periodStart;
        cells.push(
          <rect
            key={day}
            x={LABEL_W + w * step}
            y={TOP + r * step}
            width={cell}
            height={cell}
            rx={Math.min(3, cell / 4)}
            fill={heatFill(level)}
            opacity={outside ? 0.4 : 1}
          >
            <title>{`${fmtLongDay(day)}: ${secs > 0 ? formatHours(secs) : "nothing"}`}</title>
          </rect>,
        );
      }
    }
    return { cells, months };
  }, [heat, width, step, cell, periodStart, dimOutside]);

  // The cells' <title>s are inside a role="img" SVG, so assistive tech never
  // reaches them: a text readout per month (active days, total) and the
  // busiest day's date stands in.
  const summary = useMemo(() => {
    const parts: string[] = [];
    let key = -1, label = "", days = 0, total = 0;
    let busiest = -1;
    const flush = () => {
      if (key >= 0) {
        parts.push(days > 0
          ? `${label}: ${days} day${days === 1 ? "" : "s"}, ${formatHours(total)}`
          : `${label}: nothing`);
      }
    };
    for (let day = heat.first; day <= heat.today; day++) {
      const d = dateOfDay(day);
      const k = d.getUTCFullYear() * 12 + d.getUTCMonth();
      if (k !== key) {
        flush();
        key = k; label = MONTH_YEAR_LONG.format(d); days = 0; total = 0;
      }
      const secs = heat.secs[day - heat.first];
      if (secs > 0) {
        days++;
        total += secs;
        if (busiest < 0 || secs > heat.secs[busiest - heat.first]) busiest = day;
      }
    }
    flush();
    const top = busiest >= 0 ? `Busiest day ${fmtLongDay(busiest)}, ${formatHours(heat.max)}. ` : "";
    return `${top}${parts.join("; ")}.`;
  }, [heat]);

  return (
    <div ref={ref}>
      {content && (
        <svg width={svgW} height={svgH} role="img"
             aria-label={`Calendar of daily watch time, ${fmtDay(heat.first)} to ${fmtDay(heat.today)}.${heat.max > 0 ? ` Busiest day ${formatHours(heat.max)}.` : " No watch time."}`}
             className="block">
          {content.months}
          {[1, 3, 5].map((r) => (
            <text key={r} x={0} y={TOP + r * step + cell - 1} className="aura-stats-axis">
              {weekdayName((WEEK_START + r) % 7)}
            </text>
          ))}
          {content.cells}
        </svg>
      )}
      {heat.max > 0 && <p className="sr-only">{summary}</p>}
      <div className="flex items-center justify-end gap-1.5 mt-2 text-[11.5px] text-white/60">
        {heat.max > 0 && <span className="mr-auto">Busiest day {formatHours(heat.max)}</span>}
        <span>Less</span>
        {[0, 1, 2, 3, 4].map((l) => (
          <span key={l} aria-hidden className="w-3 h-3 rounded-[3px]" style={{ background: heatFill(l) }} />
        ))}
        <span>More</span>
      </div>
    </div>
  );
});

// ---- Top titles -----------------------------------------------------------------

function TopTitles({ stats }: { stats: PeriodStats }) {
  if (stats.top.length === 0) {
    return <p className="text-white/60 text-[13px]">Nothing watched in this period.</p>;
  }
  const max = Math.max(1, stats.top[0].secs);
  return (
    <ol className="flex flex-col gap-2.5">
      {stats.top.map((t, i) => {
        const poster = t.poster ? shrinkPoster(t.poster, 92) : null;
        return (
          <li key={t.titleKey} className="flex items-center gap-3 min-w-0">
            <span className="w-4 text-right text-white/55 text-[12px] font-mono tabular-nums shrink-0">{i + 1}</span>
            <div className="w-[30px] h-[45px] rounded-md overflow-hidden shrink-0 bg-white/6">
              {poster && (
                <img src={poster} alt="" loading="lazy" decoding="async" draggable={false}
                     className="w-full h-full object-cover" />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-white/90 text-[13px] font-medium truncate">{t.name}</span>
                <span className="text-white/90 text-[12.5px] tabular-nums shrink-0">{formatHours(t.secs)}</span>
              </div>
              <div className="flex items-center gap-2 mt-1">
                <div className="flex-1 h-[4px] rounded-full bg-white/6 overflow-hidden">
                  <div className="h-full rounded-full" style={{ width: `${Math.max(3, (t.secs / max) * 100)}%`, background: TYPE_COLORS[t.type] }} />
                </div>
                <span className="text-white/55 text-[11.5px] tabular-nums shrink-0">
                  {t.episodes > 0 ? `${t.episodes} ep${t.episodes === 1 ? "" : "s"}` : `${t.plays} play${t.plays === 1 ? "" : "s"}`}
                </span>
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

// ---- Weekday / hour bars ---------------------------------------------------------

function MiniBars({
  values, labels, titles, ariaLabel, height = 64, labelEvery = 1,
}: {
  values: number[];
  labels: string[];
  titles: string[];
  ariaLabel: string;
  height?: number;
  labelEvery?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const max = Math.max(1, ...values);
  const peak = values.indexOf(Math.max(...values));
  const n = values.length;
  const slot = width / n;
  const bw = Math.max(2, slot * 0.66);
  const plotH = height - 16;
  return (
    <div ref={ref}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={ariaLabel} className="block">
          {values.map((v, i) => {
            const h = Math.max(v > 0 ? 2 : 0, (v / max) * plotH);
            const x = i * slot + (slot - bw) / 2;
            return (
              <g key={i}>
                <rect x={x} y={0} width={bw} height={plotH} rx={Math.min(3, bw / 2)} fill="rgb(255 255 255 / 0.04)" />
                {h > 0 && (
                  <path d={barPath(x, plotH - h, bw, h, Math.min(3, bw / 2, h))}
                        fill={i === peak && v > 0 ? ACCENT_BAR_PEAK : ACCENT_BAR} />
                )}
                <rect x={i * slot} y={0} width={slot} height={height} fill="transparent">
                  <title>{titles[i]}</title>
                </rect>
                {i % labelEvery === 0 && (
                  <text x={Math.max(18, Math.min(width - 18, x + bw / 2))} y={height - 2} textAnchor="middle" className="aura-stats-axis">{labels[i]}</text>
                )}
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}

function WeekdayBars({ values }: { values: number[] }) {
  const order = Array.from({ length: 7 }, (_, i) => (WEEK_START + i) % 7);
  const v = order.map((d) => values[d]);
  const peak = order[v.indexOf(Math.max(...v))];
  return (
    <div className="mb-3">
      <div className="flex items-baseline justify-between text-[12px] mb-1.5">
        <span className="text-white/60">By weekday</span>
        {Math.max(...v) > 0 && <span className="text-white/75">Busiest day: {weekdayName(peak, true)}</span>}
      </div>
      <MiniBars
        values={v}
        labels={order.map((d) => weekdayName(d))}
        titles={order.map((d, i) => `${weekdayName(d, true)}: ${formatHours(v[i])}`)}
        ariaLabel={`Watch time by weekday. ${order.map((d, i) => `${weekdayName(d, true)} ${formatHours(v[i])}`).join(", ")}`}
      />
    </div>
  );
}

function HourBars({ values }: { values: number[] }) {
  const peak = values.indexOf(Math.max(...values));
  return (
    <div>
      <div className="flex items-baseline justify-between text-[12px] mb-1.5">
        <span className="text-white/60">By hour (when plays ended)</span>
        {Math.max(...values) > 0 && <span className="text-white/75">Peak {hourLabel(peak)}</span>}
      </div>
      <MiniBars
        values={values}
        labels={values.map((_, h) => hourLabel(h))}
        titles={values.map((v, h) => `${hourLabel(h)}: ${formatHours(v)}`)}
        labelEvery={6}
        ariaLabel={Math.max(...values) > 0
          ? `Watch time by hour of day, peak at ${hourLabel(peak)}. ${values
              .map((v, h) => (v > 0 ? `${hourLabel(h)} ${formatHours(v)}` : null))
              .filter((s): s is string => s != null)
              .join(", ")}`
          : "Watch time by hour of day, no watch time"}
      />
    </div>
  );
}

// ---- Binges and completion ----------------------------------------------------------

function BingeFacts({ stats }: { stats: PeriodStats }) {
  const done = stats.finished + stats.partial;
  const finishedPct = done > 0 ? Math.round((stats.finished / done) * 100) : null;
  const total = stats.finished + stats.partial + stats.unknown;
  return (
    <div className="flex flex-col gap-2.5 text-[13px]">
      <Fact
        label="Most episodes in a day"
        value={stats.bestDay ? `${stats.bestDay.episodes}` : "-"}
        sub={stats.bestDay ? fmtDay(stats.bestDay.day) : undefined}
      />
      <Fact
        label="Longest session"
        value={stats.longestSession ? formatHours(stats.longestSession.secs) : "-"}
        sub={stats.longestSession
          ? `${stats.longestSession.plays} play${stats.longestSession.plays === 1 ? "" : "s"}, ${fmtDay(stats.longestSession.day)}`
          : undefined}
      />
      <Fact
        label="Watched to the end"
        value={finishedPct != null ? `${finishedPct}%` : "-"}
        sub={done > 0 ? `${NUM.format(stats.finished)} of ${NUM.format(done)}` : undefined}
      />
      {total > 0 && (
        <div className="flex h-[6px] rounded-full overflow-hidden bg-white/6" aria-hidden>
          <div style={{ width: `${(stats.finished / total) * 100}%`, background: ACCENT_BAR_PEAK }} />
          <div style={{ width: `${(stats.partial / total) * 100}%`, background: accentMark(35) }} />
        </div>
      )}
      {stats.unknown > 0 && (
        <div className="text-white/55 text-[12px] -mt-1">
          {NUM.format(stats.unknown)} play{stats.unknown === 1 ? "" : "s"} with no recorded stop point, left out
        </div>
      )}
      <Fact label="Episodes skipped" value={NUM.format(stats.summary.skips)} />
    </div>
  );
}

function Fact({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-white/60">{label}</span>
      <span className="text-right">
        <span className="text-white/90 font-semibold tabular-nums">{value}</span>
        {sub && <span className="text-white/55 text-[12px] ml-1.5">{sub}</span>}
      </span>
    </div>
  );
}
