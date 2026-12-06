// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// ListAddMenu - "Add to list" for a title on none of the user's AniList or
// Simkl lists (the Detail page hero rows, AnilistDetailBlock.tsx). A short
// status menu: pick one and the caller adds the title with it; once the row
// re-reads, it shows the new entry and its SCORE.
//
// Surface: the ScorePicker recipe (ScorePicker.tsx): `.aura-float-glass`
// portalled to document.body (ContextMenuHost renders inline at z-[200] in
// the app shell, and the plate's frost would be the Backdrop Root of a nested
// panel), grown from the trigger (`.aura-glass-pop-in`, `--lg-origin`), kept
// mounted through its exit by usePopPresence. Closes on Escape (window
// capture, stopped, or App closes the whole Detail page), an outside
// pointerdown (except a context menu or the Performance Monitor), a wheel
// elsewhere and `closing`; focus goes back to the trigger (or, once an add
// has removed it, the caller's `fallbackFocusRef`). Rows are
// `.aura-glass-row` buttons (role="menuitem"), arrow keys move between them,
// Tab wraps. Both materials draw from the shared classes.
//
// The write is the caller's (`onPick`): it resolves to null on success (the
// menu closes) or to a message, shown INLINE under the rows (the store also
// raises its danger toast), with the menu left open so another pick can be
// tried. While a pick is in flight every row is inert and the picked row says
// "Adding".
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { usePopPresence } from "./popPresence";

const EDGE = 12;
const GAP = 8;
const TITLE_BAR_H = 36;
const PANEL_W = 236;
const EXIT_MS = 160;

export interface ListAddOption {
  value: string;
  label: string;
  /** The shared status chip's `data-status` (glass-anilist-labels.css). */
  chip: string;
}

export interface ListAddMenuProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  /** "AniList" / "Simkl". */
  service: string;
  /** What is being added (the season's entry title, else the page title). */
  subject: string;
  options: ListAddOption[];
  /** Adds with the picked status: null = done (closes), a string = the error
   *  to show inline. */
  onPick: (value: string) => Promise<string | null>;
  onClose: () => void;
  /** The Detail page is closing: drop the menu with it. */
  closing?: boolean;
  /** Where focus lands when the menu closes and the trigger is gone (the row
   *  re-rendered as listed after an add): the row's link segment, so focus
   *  never falls to `<body>` before the row moves it on to SCORE. */
  fallbackFocusRef?: RefObject<HTMLElement | null> | null;
}

export default function ListAddMenu(props: ListAddMenuProps) {
  const shown = props.open && !props.closing;
  const pop = usePopPresence<HTMLDivElement>(shown, EXIT_MS);
  if (!pop.render) return null;
  return createPortal(<Panel {...props} shown={shown} panelRef={pop.ref} />, document.body);
}

function Panel({
  anchorRef, service, subject, options, onPick, onClose, shown, panelRef, fallbackFocusRef = null,
}: ListAddMenuProps & { shown: boolean; panelRef: React.MutableRefObject<HTMLDivElement | null> }) {
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({
    left: -9999, top: -9999, origin: "50% 0%",
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const headerId = useId();
  // A pick still in flight when the menu closes must not set state on an
  // unmounted panel (its result is the store's to show).
  const alive = useRef(true);
  // Re-armed on every mount: StrictMode's dev mount, cleanup, mount would
  // otherwise leave it false and every pick stuck on "Adding".
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const place = useCallback(() => {
    const a = anchorRef.current?.getBoundingClientRect();
    const panel = panelRef.current;
    if (!a || !panel) return;
    const h = panel.offsetHeight;
    const w = Math.min(PANEL_W, window.innerWidth - 2 * EDGE);
    const left = Math.max(EDGE, Math.min(a.left + a.width / 2 - w / 2, window.innerWidth - w - EDGE));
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
  }, [place, shown, error]);

  useEffect(() => {
    if (!shown) return;
    const inside = (t: EventTarget | null) =>
      t instanceof Node && (!!panelRef.current?.contains(t) || !!anchorRef.current?.contains(t));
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
  }, [shown, onClose, anchorRef, panelRef]);

  // Focus the first row on open; back to the trigger when the menu closes
  // with focus inside it.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!shown || !panel) return;
    panel.querySelector<HTMLElement>("[role='menuitem']")?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (active && (panel.contains(active) || active === document.body)) {
        // The trigger, else the caller's fallback: the first one still in the
        // page that can take focus.
        const anchor = [anchorRef.current, fallbackFocusRef?.current]
          .find((el) => el?.isConnected && !el.matches(":disabled"));
        if (anchor) anchor.focus({ preventScroll: true });
        else (active as HTMLElement).blur();
      }
    };
  }, [shown, anchorRef, panelRef, fallbackFocusRef]);

  const pick = useCallback(async (value: string) => {
    if (busy) return;
    setBusy(value);
    setError(null);
    const err = await onPick(value);
    if (!alive.current) return;
    setBusy(null);
    if (err == null) onClose();
    else setError(err);
  }, [busy, onPick, onClose]);

  const moveFocus = (dir: 1 | -1 | "first" | "last") => {
    const items = Array.from(panelRef.current?.querySelectorAll<HTMLElement>("[role='menuitem']") ?? []);
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = dir === "first" ? 0 : dir === "last" ? items.length - 1
      : i < 0 ? 0 : (i + dir + items.length) % items.length;
    items[next]?.focus({ preventScroll: true });
  };

  return (
    <div
      ref={panelRef}
      // A dialog holding the menu: the header and the error are not menu
      // items, so they sit outside the inner role="menu".
      role="dialog"
      data-list-add-menu=""
      aria-label={`Add ${subject} to your ${service} list`}
      tabIndex={-1}
      className={`aura-float-glass ${shown ? "aura-glass-pop-in" : "aura-glass-pop-out"}
                  fixed z-[10045] rounded-2xl p-1.5 flex flex-col select-none outline-none`}
      style={{
        left: pos.left,
        top: pos.top,
        width: PANEL_W,
        maxWidth: `calc(100vw - ${EDGE * 2}px)`,
        "--lg-origin": pos.origin,
      } as React.CSSProperties}
      // App's window keybindings bind the arrows and Space: keep them here.
      onKeyDown={(e) => {
        if (/^F\d{1,2}$/.test(e.key)) return;
        e.stopPropagation();
        if (e.key === "ArrowDown") { e.preventDefault(); moveFocus(1); }
        else if (e.key === "ArrowUp") { e.preventDefault(); moveFocus(-1); }
        else if (e.key === "Home") { e.preventDefault(); moveFocus("first"); }
        else if (e.key === "End") { e.preventDefault(); moveFocus("last"); }
        else if (e.key === "Tab") { e.preventDefault(); moveFocus(e.shiftKey ? -1 : 1); }
      }}
    >
      <p id={headerId} className="px-2.5 pt-1.5 pb-1 text-[10.5px] font-mono uppercase tracking-[0.16em] text-white/60">
        Add to {service} as
      </p>
      <div role="menu" aria-labelledby={headerId} aria-busy={busy != null || undefined} className="flex flex-col">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="menuitem"
          aria-disabled={busy != null || undefined}
          onClick={() => { void pick(o.value); }}
          className={`aura-glass-row aura-al-btn flex items-center justify-between gap-3 px-2.5 py-1.5 rounded-[10px]
                      text-left text-[12.5px] ${busy != null && busy !== o.value ? "opacity-50" : ""}`}
        >
          <span className="aura-al-status is-sm" data-status={o.chip}>{o.label}</span>
          {busy === o.value && <span className="text-white/60 text-[11px]">Adding…</span>}
        </button>
      ))}
      </div>
      {error && (
        <p role="alert" className="px-2.5 pt-1.5 pb-1 text-[11.5px] leading-snug text-rose-200">
          {error}
        </p>
      )}
    </div>
  );
}
