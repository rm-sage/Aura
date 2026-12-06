// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// ScorePicker - the reusable "rate this" popover (AniList, and Simkl beside it).
// Spec: docs/superpowers/specs/2026-12-02-anilist-lists-ratings-favourites.md
//
// The caller owns the write: every pick reaches `onCommit(raw)` as AniList's raw
// 0..100 score (0 clears). The control matches the user's AniList score format:
//   POINT_100 / POINT_10_DECIMAL  a slider (role="slider": arrows, Shift x10,
//                                 Home / End, PageUp / PageDown). Dragging and
//                                 held keys PREVIEW (inline writes, no React
//                                 render per move); release, key up and Enter
//                                 COMMIT, once.
//   POINT_10 (and Simkl only)     a wrapping grid of chips 1 to 10
//   POINT_5                       five star chips
//   POINT_3                       three smiley chips
// A chip pick commits and closes. "Clear" (shown when a score exists) commits 0.
//
// Optional sections (2026-12-04):
//   part       a split season's Part switch, above the score: a
//              SegmentedControl for two parts, an in-panel glass list (a
//              disclosure inside the panel, never a second floating surface or
//              a native select) for more. A pick re-targets the caller's row;
//              the panel stays open on the new part, and `busy` keeps the
//              score inert until the new part's state has landed.
//   favourite  AniList's favourite toggle (moved here from the row so the
//              AniList and Simkl rows align): a menu row with role="switch",
//              heart glyph, label and a decorative ToggleSwitch. It does not
//              close the panel; the caller applies it optimistically and rolls
//              back with a toast, as before. Simkl has no favourites.
//
// Surface: `.aura-float-glass` portalled to document.body (ContextMenuHost
// renders inline at z-[200] in the app shell, and the Detail panel's own glass
// would be the Backdrop Root of anything nested in it), grown from the trigger
// (`.aura-glass-pop-in`, `--lg-origin` at the trigger side), kept mounted
// through its exit by usePopPresence. Closes on Escape (window capture,
// stopped, or App closes the whole Detail page), an outside pointerdown (except
// a context menu or the Performance Monitor), a wheel elsewhere and `closing`;
// focus goes back to the trigger. Both materials draw themselves from the
// shared classes: nothing here branches on the material.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { usePopPresence } from "./popPresence";
import { SegmentedControl, ToggleSwitch } from "./settingsControls";
import {
  formatToRaw,
  POINT3_LABELS,
  rawToFormat,
  scoreFormatRange,
  type ScoreFormat,
} from "./anilistScore";

/** Gap kept between the panel and the viewport edge. */
const EDGE = 12;
/** Gap between the trigger and the panel. */
const GAP = 8;
/** The custom title bar the panel must not cover. */
const TITLE_BAR_H = 36;
const PANEL_W = 288;
/** Long enough for `.aura-glass-pop-out` (140 ms). */
const EXIT_MS = 160;

export interface ScorePickerProps {
  open: boolean;
  /** The button that opened it: placement, outside-click exemption, focus return. */
  anchorRef: RefObject<HTMLElement | null>;
  /** Another trigger that opened it (a row's part tag): focus returns there
   *  instead of to `anchorRef`, and it is exempt from the outside click (it
   *  toggles the panel itself). Read at open. */
  returnFocusRef?: RefObject<HTMLElement | null> | null;
  /** Where focus lands when the panel closes and neither trigger is still in
   *  the page (the row re-rendered without its SCORE button, e.g. a picked
   *  part that has no entry): the row's part tag, so focus never falls to
   *  `<body>`. */
  fallbackFocusRef?: RefObject<HTMLElement | null> | null;
  /** The user's AniList score format, or null for a Simkl-only picker (1..10). */
  format: ScoreFormat | null;
  /** The current raw score, 0..100 (0 = not rated). */
  valueRaw: number;
  /** One write per pick: the raw score (0 clears). */
  onCommit: (raw: number) => void;
  onClose: () => void;
  /** Where the score is saved, in order ("AniList", "Simkl"). */
  services: readonly string[];
  /** What is being rated (the AniList entry's title, which names the season). */
  subject?: string | null;
  /** A line about a side effect of the first score, e.g. "Adds it to your list
   *  as Completed". */
  note?: string | null;
  /** The Detail page is leaving: close at once (the portal is outside its fade). */
  closing?: boolean;
  /** The target is switching (a part pick still resolving): the score and the
   *  favourite are shown but inert. */
  busy?: boolean;
  /** A split season's Part switch (null / absent: none). */
  part?: ScorePickerPart | null;
  /** Open with focus on the Part switch (the row's part tag opened it). */
  focusPart?: boolean;
  /** AniList's favourite toggle (absent: none, e.g. Simkl). */
  favourite?: ScorePickerFavourite | null;
}

export interface ScorePickerPart {
  /** "Part 1", "Part 2", ... in episode order. */
  labels: string[];
  /** The part shown. */
  index: number;
  /** The part the current / next episode is in (null: unknown). */
  autoIndex: number | null;
  /** Show a part; null goes back to following progress. */
  onPick: (i: number | null) => void;
}

export interface ScorePickerFavourite {
  on: boolean;
  /** AniList refuses this entry as a favourite. */
  blocked: boolean;
  /** Why it is blocked, shown under the row. */
  blockedNote?: string | null;
  onToggle: () => void;
  /** The toggle button (the caller bounces its `.aura-al-heart-glyph`). */
  buttonRef?: RefObject<HTMLButtonElement | null>;
}

function joinServices(services: readonly string[]): string {
  if (services.length <= 1) return services[0] ?? "";
  return `${services.slice(0, -1).join(", ")} and ${services[services.length - 1]}`;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** Move focus to the panel's next (or previous) tabbable control, wrapping at
 *  either end. Done by hand rather than letting the browser go on: the part
 *  list unmounts on Tab, and a focused node that leaves the DOM drops focus
 *  to <body>. A start that is not itself tabbable (the part list, tabIndex
 *  -1) goes to the nearest control after (or before) it in document order. */
function wrapTab(panel: HTMLElement, from: EventTarget | null, back: boolean): void {
  const items = Array.from(panel.querySelectorAll<HTMLElement>(
    "button, [href], input, select, textarea, [tabindex]",
  )).filter((el) => el.tabIndex >= 0
    && !(el as HTMLButtonElement).disabled
    && !el.closest("[inert]")
    && el.getClientRects().length > 0);
  if (items.length === 0) return;
  const start = from instanceof Node ? from : null;
  let next: HTMLElement | undefined;
  const i = start ? items.indexOf(start as HTMLElement) : -1;
  if (i >= 0) {
    next = items[(i + (back ? -1 : 1) + items.length) % items.length];
  } else if (start) {
    const after = (el: HTMLElement) => !!(start.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    next = back
      ? [...items].reverse().find((el) => !after(el) && !el.contains(start)) ?? items[items.length - 1]
      : items.find(after) ?? items[0];
  } else {
    next = back ? items[items.length - 1] : items[0];
  }
  next?.focus({ preventScroll: true });
}

/** A slider value in its format, as text ("85", "8.5"). */
function sliderText(value: number, fmt: ScoreFormat): string {
  return fmt === "POINT_10_DECIMAL" ? value.toFixed(1) : String(Math.round(value));
}

export default function ScorePicker(props: ScorePickerProps) {
  const shown = props.open && !props.closing;
  const pop = usePopPresence<HTMLDivElement>(shown, EXIT_MS);
  if (!pop.render) return null;
  return createPortal(<PickerPanel {...props} shown={shown} panelRef={pop.ref} />, document.body);
}

function PickerPanel({
  anchorRef, format, valueRaw, onCommit, onClose, services, subject, note, shown, panelRef,
  busy = false, part = null, focusPart = false, favourite = null, returnFocusRef = null,
  fallbackFocusRef = null,
}: ScorePickerProps & { shown: boolean; panelRef: React.MutableRefObject<HTMLDivElement | null> }) {
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({
    left: -9999, top: -9999, origin: "50% 0%",
  });

  // ── Placement: under the trigger, right-aligned to it; above it when there
  // is no room below. Measured before paint, again on resize.
  const place = useCallback(() => {
    const a = anchorRef.current?.getBoundingClientRect();
    const panel = panelRef.current;
    if (!a || !panel) return;
    const h = panel.offsetHeight;
    const w = Math.min(PANEL_W, window.innerWidth - 2 * EDGE);
    const left = Math.max(EDGE, Math.min(a.right - w, window.innerWidth - w - EDGE));
    let top = a.bottom + GAP;
    let above = false;
    if (top + h > window.innerHeight - EDGE && a.top - GAP - h >= TITLE_BAR_H + EDGE) {
      top = a.top - GAP - h;
      above = true;
    }
    top = Math.max(TITLE_BAR_H + EDGE, Math.min(top, window.innerHeight - h - EDGE));
    const ox = Math.round(a.left + a.width / 2 - left);
    setPos((p) => (p.left === left && p.top === top ? p : { left, top, origin: `${ox}px ${above ? "100%" : "0%"}` }));
  }, [anchorRef, panelRef]);
  useLayoutEffect(() => {
    if (!shown) return;
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [place, shown]);

  // ── Dismissal while open. Escape returns focus to the trigger; so does any
  // close that leaves focus inside the panel (cleanup below).
  useEffect(() => {
    if (!shown) return;
    const inside = (t: EventTarget | null) =>
      t instanceof Node && (!!panelRef.current?.contains(t) || !!anchorRef.current?.contains(t)
        || !!returnFocusRef?.current?.contains(t));
    const exempt = (t: EventTarget | null) =>
      t instanceof Element && !!t.closest("[data-aura-context-menu], [data-perf-monitor]");
    const onDown = (e: PointerEvent) => {
      if (inside(e.target) || exempt(e.target)) return;
      onClose();
    };
    const onWheel = (e: WheelEvent) => {
      if (!inside(e.target) && !exempt(e.target)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("wheel", onWheel, { capture: true });
      window.removeEventListener("keydown", onKey, true);
    };
  }, [shown, onClose, anchorRef, panelRef, returnFocusRef]);

  // ── Focus: the control on open; back to the trigger when the panel closes
  // with focus inside it (also on an unmount mid-exit).
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!shown || !panel) return;
    // In priority order (one selector list would answer in DOM order). The
    // part switch first when the row's part tag opened the panel.
    const partTarget = focusPart
      ? panel.querySelector<HTMLElement>("[data-part-control] [aria-checked='true'], [data-part-control] [aria-haspopup='listbox']")
      : null;
    const target = partTarget
      ?? panel.querySelector<HTMLElement>("[data-score-initial]")
      ?? panel.querySelector<HTMLElement>("[role='slider']")
      ?? panel.querySelector<HTMLElement>("[data-score-chip]");
    target?.focus({ preventScroll: true });
    // The trigger that opened it (read now: the caller drops it as it closes).
    const back = returnFocusRef ?? anchorRef;
    return () => {
      const active = document.activeElement;
      // Also when focus fell to <body> while open (a focused Clear disabled
      // by a part switch): the user's place is the trigger, not the top.
      if (active && (panel.contains(active) || active === document.body)) {
        // The opener, else the SCORE button, else the caller's fallback: the
        // first one still in the page.
        const anchor = [back.current, anchorRef.current, fallbackFocusRef?.current]
          .find((el) => el?.isConnected);
        if (anchor) anchor.focus({ preventScroll: true });
        else (active as HTMLElement).blur();
      }
    };
    // `focusPart` is read at open only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, anchorRef, panelRef]);

  // The panel's height changes with a part switch (a note appears, the
  // favourite's blocked line): place it again so it stays clear of the edges.
  useLayoutEffect(() => {
    if (shown) place();
  }, [shown, place, part?.index, part?.autoIndex, favourite?.blocked, busy]);

  const commitAndClose = useCallback((raw: number) => {
    onCommit(raw);
    onClose();
  }, [onCommit, onClose]);

  const isSlider = format === "POINT_100" || format === "POINT_10_DECIMAL";
  const target = joinServices(services);

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={subject ? `Your score for ${subject}` : "Your score"}
      // Focusable by script and click only: a click on the panel's text keeps
      // focus here (not <body>), so the Tab wrap below still holds.
      tabIndex={-1}
      className={`aura-float-glass ${shown ? "aura-glass-pop-in" : "aura-glass-pop-out"}
                  fixed z-[10045] rounded-2xl p-3.5 flex flex-col gap-3 select-none outline-none`}
      style={{
        left: pos.left,
        top: pos.top,
        width: PANEL_W,
        maxWidth: `calc(100vw - ${EDGE * 2}px)`,
        "--lg-origin": pos.origin,
      } as React.CSSProperties}
      // App's window keybindings do not check defaultPrevented and bind the
      // arrows (volume, seek) and Space: keep them here. Function keys still go
      // through (F12: DevConsole). Escape is taken by the capture listener.
      // Tab wraps inside the panel: it is portalled to the end of <body>, so
      // Tab past its last control left it drawn with focus somewhere else.
      onKeyDown={(e) => {
        if (/^F\d{1,2}$/.test(e.key)) return;
        e.stopPropagation();
        if (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          wrapTab(e.currentTarget, e.target, e.shiftKey);
        }
      }}
    >
      <div className="min-w-0">
        <h2 className="text-[13px] font-semibold text-white/90">Your score</h2>
        {subject && <p className="text-[11.5px] text-white/60 truncate" title={subject}>{subject}</p>}
      </div>

      {part && part.labels.length >= 2 && <PartSwitch part={part} />}

      <div className={`flex flex-col gap-3 ${busy ? "aura-score-busy" : ""}`}
           aria-busy={busy || undefined}
           // Inert while the target switches: a pick now would land on the
           // part the row is leaving.
           inert={busy || undefined}>
        {isSlider ? (
          <ScoreSlider
            format={format}
            valueRaw={valueRaw}
            onCommit={onCommit}
            onDone={onClose}
          />
        ) : (
          <ScoreChips format={format} valueRaw={valueRaw} onPick={commitAndClose} />
        )}

        {favourite && <FavouriteRow fav={favourite} />}
      </div>

      {note && <p className="text-[11.5px] text-white/70">{note}</p>}

      <div className="flex items-center gap-2 min-h-[28px]">
        <p className="flex-1 min-w-0 text-[11px] text-white/60 truncate">
          {target ? `Saved to ${target}` : ""}
        </p>
        {valueRaw > 0 && (
          <button
            type="button"
            // Disabled while the target switches, like the score controls
            // above: the callers drop a write while a part is resolving, so a
            // Clear now would close the panel and silently write nothing.
            disabled={busy}
            onClick={() => { if (!busy) commitAndClose(0); }}
            className={`aura-glass-flat aura-glass-press aura-al-btn h-7 px-3 rounded-[10px] text-[12px] text-white/85 enabled:hover:text-white ${busy ? "aura-score-busy" : ""}`}
          >
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Slider (POINT_100, POINT_10_DECIMAL)
// ---------------------------------------------------------------------------

const SLIDER_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"];

function ScoreSlider({
  format, valueRaw, onCommit, onDone,
}: {
  format: ScoreFormat;
  valueRaw: number;
  onCommit: (raw: number) => void;
  /** Enter: the value is committed, close. */
  onDone: () => void;
}) {
  const { min, max, step } = scoreFormatRange(format);
  const sliderRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  /** The value shown, in the format's units; null = not rated yet. */
  const valueRef = useRef<number | null>(null);
  /** The raw score last handed to onCommit (or the stored one). */
  const committedRef = useRef(valueRaw);
  const dragRef = useRef<DOMRect | null>(null);
  const keyChangedRef = useRef(false);

  /** Draw a value straight into the DOM: no React render per move. */
  const paint = useCallback((v: number | null) => {
    valueRef.current = v;
    const el = sliderRef.current;
    const txt = textRef.current;
    if (!el) return;
    const frac = v == null ? 0.5 : (v - min) / (max - min);
    el.style.setProperty("--val", String(clamp(frac, 0, 1)));
    el.classList.toggle("is-unset", v == null);
    const text = v == null ? "Not rated" : sliderText(v, format);
    // ARIA wants valuenow inside [min, max]; the exact value is in valuetext.
    el.setAttribute("aria-valuenow", String(clamp(v ?? min, min, max)));
    el.setAttribute("aria-valuetext", v == null ? "Not rated" : `${text} out of ${sliderText(max, format)}`);
    if (txt) {
      txt.textContent = text;
      txt.classList.toggle("is-unset", v == null);
    }
  }, [format, min, max]);

  // The stored score, whenever it changes from outside (a write landing, a
  // rollback) and no drag is in progress. Painted UNCLAMPED (only the thumb
  // and fill clamp, in `paint`): a 0.3 set on AniList's site sits below this
  // slider's 0.5 floor, and showing it as 0.5 would make a plain Enter write
  // 0.5 over it.
  useLayoutEffect(() => {
    committedRef.current = valueRaw;
    if (dragRef.current) return;
    const v = rawToFormat(valueRaw, format);
    paint(v > 0 ? v : null);
  }, [valueRaw, format, paint]);

  const commit = useCallback((): void => {
    const v = valueRef.current;
    if (v == null) return;
    const raw = formatToRaw(v, format);
    if (raw !== committedRef.current) {
      committedRef.current = raw;
      onCommit(raw);
    }
  }, [format, onCommit]);

  const snap = (v: number) => clamp(Math.round((v - min) / step) * step + min, min, max);
  const fromPointer = (x: number) => {
    const r = dragRef.current;
    if (!r || r.width <= 0) return;
    paint(snap(min + clamp((x - r.left) / r.width, 0, 1) * (max - min)));
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    // The track, not the padded box: the thumb's centre runs over the track.
    const track = e.currentTarget.querySelector(".aura-score-track");
    dragRef.current = (track ?? e.currentTarget).getBoundingClientRect();
    fromPointer(e.clientX);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) fromPointer(e.clientX);
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    commit();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
      if (valueRef.current != null) onDone();
      return;
    }
    if (!SLIDER_KEYS.includes(e.key)) return;
    e.preventDefault();
    const big = e.shiftKey || e.key === "PageUp" || e.key === "PageDown";
    const d = big ? step * 10 : step;
    const cur = valueRef.current;
    let next: number;
    if (e.key === "Home") next = min;
    else if (e.key === "End") next = max;
    else if (cur == null) {
      // The first key on an unrated title starts from the middle of the scale.
      next = snap((min + max) / 2);
    } else if (e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "PageUp") {
      // The next step above, so an off-grid score (8.3 set elsewhere) moves to
      // 8.5, not 9.
      next = Math.floor((cur - min) / step + 1e-9) * step + min + d;
    } else {
      next = Math.ceil((cur - min) / step - 1e-9) * step + min - d;
    }
    keyChangedRef.current = true;
    paint(clamp(next, min, max));
  };
  const onKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!SLIDER_KEYS.includes(e.key) || !keyChangedRef.current) return;
    keyChangedRef.current = false;
    commit();
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline gap-1.5">
        <span ref={textRef} className="aura-score-value font-mono tabular-nums" aria-hidden />
        <span className="text-[11.5px] text-white/60 font-mono tabular-nums">/ {sliderText(max, format)}</span>
      </div>
      <div
        ref={sliderRef}
        role="slider"
        tabIndex={0}
        aria-label="Score"
        aria-valuemin={min}
        aria-valuemax={max}
        className="aura-score-slider"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
      >
        <span aria-hidden className="aura-score-track">
          <span className="aura-score-fill" />
        </span>
        <span aria-hidden className="aura-score-thumb" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chips (POINT_10 and Simkl only, POINT_5 stars, POINT_3 smileys)
// ---------------------------------------------------------------------------

function StarGlyph({ filled }: { filled: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden
         fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M12 3.2l2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 17l-5.4 2.9 1.1-6.1-4.5-4.2 6.1-.8z" />
    </svg>
  );
}

/** POINT_3's smileys: 1 Disliked, 2 Neutral, 3 Liked. */
export function SmileyGlyph({ value, size = 15 }: { value: 1 | 2 | 3; size?: number }) {
  const mouth = value === 3 ? "M8.5 14.2c1.9 2.2 5.1 2.2 7 0"
    : value === 1 ? "M8.5 16.2c1.9-2.2 5.1-2.2 7 0"
    : "M8.7 15h6.6";
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden fill="none"
         stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <circle cx="12" cy="12" r="8.6" />
      <path d="M9.3 9.8h.01M14.7 9.8h.01" strokeWidth="2.6" />
      <path d={mouth} />
    </svg>
  );
}

function ScoreChips({
  format, valueRaw, onPick,
}: {
  format: ScoreFormat | null;
  valueRaw: number;
  onPick: (raw: number) => void;
}) {
  // Simkl only: 1..10, stored here as raw tens.
  const fmt: ScoreFormat = format ?? "POINT_10";
  const current = rawToFormat(valueRaw, fmt);
  const count = fmt === "POINT_5" ? 5 : fmt === "POINT_3" ? 3 : 10;
  const values = Array.from({ length: count }, (_, i) => i + 1);
  const [hover, setHover] = useState<number | null>(null);
  const groupRef = useRef<HTMLDivElement>(null);

  // Arrow keys move between chips (Tab still leaves the group).
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(e.key)) return;
    const chips = Array.from(groupRef.current?.querySelectorAll<HTMLButtonElement>("[data-score-chip]") ?? []);
    const i = chips.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    // The vertical step follows the layout: the POINT_10 grid is 5 wide; the
    // POINT_3 column and the POINT_5 row move one chip at a time.
    const vStep = fmt === "POINT_10" ? 5 : 1;
    let n = i;
    if (e.key === "ArrowRight") n = Math.min(chips.length - 1, i + 1);
    else if (e.key === "ArrowLeft") n = Math.max(0, i - 1);
    else if (e.key === "ArrowDown") n = Math.min(chips.length - 1, i + vStep);
    else if (e.key === "ArrowUp") n = Math.max(0, i - vStep);
    else if (e.key === "Home") n = 0;
    else n = chips.length - 1;
    chips[n]?.focus({ preventScroll: true });
  };

  const label = (v: number): string =>
    fmt === "POINT_5" ? (v === 1 ? "1 star" : `${v} stars`)
      : fmt === "POINT_3" ? POINT3_LABELS[v] ?? String(v)
      : `${v} out of 10`;

  return (
    <div
      ref={groupRef}
      role="group"
      aria-label="Score"
      onKeyDown={onKeyDown}
      onPointerLeave={() => setHover(null)}
      className={fmt === "POINT_3" ? "flex flex-col gap-1.5"
        : fmt === "POINT_5" ? "flex gap-1.5"
        : "grid grid-cols-5 gap-1.5"}
    >
      {values.map((v) => {
        const pressed = v === current;
        // Stars fill up to the hovered one (a preview), else up to the score.
        const lit = fmt === "POINT_5" && v <= (hover ?? current);
        return (
          <button
            key={v}
            type="button"
            data-score-chip
            {...(pressed || (current === 0 && v === 1) ? { "data-score-initial": "" } : {})}
            aria-pressed={pressed}
            aria-label={label(v)}
            onPointerEnter={() => setHover(v)}
            onClick={() => onPick(formatToRaw(v, fmt))}
            className={`aura-glass-flat aura-glass-press aura-filter-chip aura-al-btn h-8 rounded-[10px]
                        flex items-center gap-1.5 text-[12.5px]
                        ${pressed ? "" : "text-white/80 hover:text-white"}
                        ${fmt === "POINT_5" ? "flex-1 justify-center"
                          : fmt === "POINT_3" ? "justify-start px-3"
                          : "justify-center font-mono tabular-nums"}
                        ${lit ? "aura-score-star-lit" : ""}`}
          >
            {fmt === "POINT_5" ? <StarGlyph filled={lit} />
              : fmt === "POINT_3" ? (
                <>
                  <SmileyGlyph value={v as 1 | 2 | 3} />
                  <span>{POINT3_LABELS[v]}</span>
                </>
              )
              : v}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Favourite (AniList only)
// ---------------------------------------------------------------------------

/** The favourite heart (the row's old segment glyph; the caller's bounce
 *  finds it by `.aura-al-heart-glyph`). */
function HeartGlyph({ filled }: { filled: boolean }) {
  return (
    <svg className="aura-al-heart-glyph" width="15" height="15" viewBox="0 0 24 24" aria-hidden
         fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round">
      <path d="M12 20.3s-7.6-4.6-7.6-10.2A4.3 4.3 0 0 1 12 7.4a4.3 4.3 0 0 1 7.6 2.7c0 5.6-7.6 10.2-7.6 10.2z" />
    </svg>
  );
}

/** A menu row with role="switch": heart, "Favourite", what it does, and a
 *  decorative ToggleSwitch (the row's focus rings it). Never closes the panel. */
function FavouriteRow({ fav }: { fav: ScorePickerFavourite }) {
  const noteId = useId();
  const label = fav.on ? "In your AniList favourites" : "Add to AniList favourites";
  return (
    <div className="flex flex-col gap-1">
      <button
        ref={fav.buttonRef}
        type="button"
        role="switch"
        aria-checked={fav.on}
        aria-disabled={fav.blocked || undefined}
        aria-label="Favourite on AniList"
        aria-describedby={fav.blocked && fav.blockedNote ? noteId : undefined}
        onClick={() => { if (!fav.blocked) fav.onToggle(); }}
        className={`aura-glass-row aura-al-btn aura-al-favrow ${fav.on ? "is-on" : ""} ${fav.blocked ? "is-blocked" : ""}
                    h-9 px-3 rounded-[10px] flex items-center gap-2.5 text-left`}
      >
        <span className="aura-al-favrow-heart flex-none inline-flex"><HeartGlyph filled={fav.on} /></span>
        <span className="flex-1 min-w-0 flex flex-col">
          <span className="text-[12.5px] font-medium text-white/90 leading-tight">Favourite</span>
          <span className="text-[11px] text-white/60 leading-tight truncate">{label}</span>
        </span>
        <ToggleSwitch decorative size="sm" value={fav.on} />
      </button>
      {fav.blocked && fav.blockedNote && (
        <p id={noteId} className="text-[11px] text-white/60">{fav.blockedNote}</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Part switch (a split season)
// ---------------------------------------------------------------------------

function PartSwitch({ part }: { part: ScorePickerPart }) {
  const { labels, index, autoIndex, onPick } = part;
  const following = autoIndex == null || autoIndex === index;
  return (
    <div className="flex flex-col gap-1.5" data-part-control="">
      {labels.length === 2 ? (
        <SegmentedControl
          value={String(index)}
          options={labels.map((l, i) => ({ value: String(i), label: l }))}
          onChange={(v) => onPick(Number(v))}
          ariaLabel="Part of this season"
          size="sm"
          fill
        />
      ) : (
        <PartList labels={labels} index={index} onPick={onPick} />
      )}
      <div className="flex items-center gap-2 min-h-[20px]">
        {following ? (
          <p className="text-[11px] text-white/60">
            {autoIndex == null ? "Pick the part to rate" : "Follows your progress"}
          </p>
        ) : (
          <>
            <p className="flex-1 min-w-0 text-[11px] text-white/60 truncate">
              You are on {labels[autoIndex]}
            </p>
            <button
              type="button"
              onClick={() => onPick(null)}
              className="aura-glass-flat aura-glass-press aura-al-btn h-6 px-2.5 rounded-[8px] text-[11px] text-white/85 hover:text-white"
            >
              Back to {labels[autoIndex]}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** More than two parts: a glass select whose list opens INSIDE the panel (an
 *  in-flow disclosure: a second floating surface over the panel's glass would
 *  sample only the panel). Arrow keys move, Enter / Space pick, Escape closes
 *  the whole panel (its capture listener). */
function PartList({ labels, index, onPick }: {
  labels: string[];
  index: number;
  onPick: (i: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(index);
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The highlight moves by aria-activedescendant while focus stays on the
  // list, which never scrolls it: keep the active option inside the clipped
  // list on open and on every key move. Only the list's own scrollTop moves
  // (scrollIntoView would also scroll the panel and the page). A pointer
  // highlight never scrolls: the row is already under the pointer.
  const scrollByKeyRef = useRef(true);
  useEffect(() => {
    if (!open) return;
    scrollByKeyRef.current = true;
    setHi(index);
    listRef.current?.focus({ preventScroll: true });
  }, [open, index]);
  useEffect(() => {
    if (!open || !scrollByKeyRef.current) return;
    const list = listRef.current;
    const row = list?.children[hi] as HTMLElement | undefined;
    if (!list || !row) return;
    // Measured from rects (the list is not positioned, so offsetTop would be
    // relative to some ancestor), in the list's scroll coordinates.
    const lr = list.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    const top = rr.top - lr.top - list.clientTop + list.scrollTop;
    const bottom = top + rr.height;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [open, hi]);
  const choose = (i: number) => {
    setOpen(false);
    onPick(i);
    triggerRef.current?.focus({ preventScroll: true });
  };
  const onListKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      scrollByKeyRef.current = true;
      const d = e.key === "ArrowDown" ? 1 : -1;
      setHi((h) => (h + d + labels.length) % labels.length);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      scrollByKeyRef.current = true;
      setHi(e.key === "Home" ? 0 : labels.length - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      choose(hi);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`Part of this season: ${labels[index]}`}
        onClick={() => setOpen((o) => !o)}
        className="aura-glass-flat aura-glass-select aura-al-btn h-8 rounded-[10px] pl-3 text-left text-[12.5px] text-white/90"
      >
        {labels[index]}
      </button>
      {open && (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          tabIndex={-1}
          aria-label="Part of this season"
          aria-activedescendant={`${listId}-${hi}`}
          onKeyDown={onListKey}
          className="aura-al-partlist flex flex-col py-1 rounded-[10px] outline-none max-h-[180px] overflow-y-auto"
        >
          {labels.map((l, i) => (
            <div
              key={i}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === index}
              onPointerEnter={() => { scrollByKeyRef.current = false; setHi(i); }}
              onClick={() => choose(i)}
              className={`aura-glass-row relative px-3 py-1.5 text-[12.5px] cursor-pointer
                          ${i === index ? "" : "text-white/85"} ${i === hi ? "is-match" : ""}`}
            >
              {l}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
