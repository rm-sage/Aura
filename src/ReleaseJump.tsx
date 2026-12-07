// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ReleaseJump.tsx: the two ways around a long changelog, shared by the
// Settings changelog (Changelog.tsx) and the update popup (UpdatePopup.tsx).
//
//   - BackToTop: a floating "Back to top" control that appears once the notes
//     are scrolled down past BACK_TO_TOP_AFTER and takes them back to the top.
//   - ReleaseJumpMenu: "Jump to version", a small menu of the versions shown,
//     for when more than one is (the changelog, or an update popup offering
//     several versions or showing earlier ones). Picking one scrolls the notes
//     to that version's heading and moves focus there.
//
// Both scroll only the notes' own scroller (jumpToHeading), never the page
// behind the dialog. The menu's Escape is owned by the dialog: it checks
// `openRef` before closing itself (its window capture listener was registered
// first, so it always runs first), and the menu closes on that same key.

import { useCallback, useEffect, useRef, useState } from "react";
import { jumpToHeading } from "./releaseNotesRender";
import { reducedMotionActive } from "./glassStyle";
import { useListDroplet } from "./glassListDroplet";
import { formatReleaseDate } from "./changelogApi";

/** Scrolled past this (CSS px), Back to top shows. */
const BACK_TO_TOP_AFTER = 240;

/** "Back to top" over a scroller. Render it inside a `relative` box that
 *  holds the scroller; give the scroller `tabIndex={-1}` so focus can land on
 *  it when the button goes away under the keyboard. */
export function BackToTop({ scrollerRef }: { scrollerRef: React.RefObject<HTMLElement | null> }) {
  const [shown, setShown] = useState(false);
  const shownRef = useRef(false);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onScroll = () => {
      const on = el.scrollTop > BACK_TO_TOP_AFTER;
      if (on !== shownRef.current) { shownRef.current = on; setShown(on); }
    };
    onScroll();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [scrollerRef]);

  const toTop = () => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTo({ top: 0, behavior: reducedMotionActive() ? "auto" : "smooth" });
    // The button hides as the notes reach the top: keep the keyboard user's
    // focus in the notes rather than letting it fall to the page.
    el.focus({ preventScroll: true });
  };

  return (
    <button
      type="button"
      onClick={toTop}
      // Hidden, it is inert (no focus, no pointer) and out of the light
      // (a transparent surface is never lit).
      inert={!shown}
      aria-hidden={!shown || undefined}
      tabIndex={shown ? 0 : -1}
      className={`aura-float-glass aura-glass-control aura-back-to-top absolute bottom-4 right-5 z-10
                  flex items-center gap-1.5 h-8 pl-2.5 pr-3.5 rounded-full
                  text-[11.5px] font-medium text-white/85 hover:text-white
                  ${shown ? "is-shown" : ""}`}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
        <path d="M12 7.6 5.3 14.3l1.4 1.4L12 10.4l5.3 5.3 1.4-1.4z" />
      </svg>
      Back to top
    </button>
  );
}

export interface JumpItem {
  version: string;
  /** DOM id of the version's heading (focusable: `tabIndex={-1}`). */
  domId: string;
  date?: string;
  badge?: string;
}

/** "Jump to version": shown by the caller only when two or more versions are
 *  on screen. `openRef` mirrors the open state for the dialog's Escape. */
export function ReleaseJumpMenu({ items, openRef }: {
  items: JumpItem[];
  openRef: React.RefObject<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const droplet = useListDroplet();

  const setOpenBoth = useCallback((v: boolean) => {
    openRef.current = v;
    setOpen(v);
  }, [openRef]);
  useEffect(() => () => { openRef.current = false; }, [openRef]);

  const close = useCallback((refocus: boolean) => {
    setOpenBoth(false);
    if (refocus) triggerRef.current?.focus();
  }, [setOpenBoth]);

  // Focus the first version when the menu opens (keyboard and pointer alike:
  // the list is the next thing to read).
  useEffect(() => {
    if (!open) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>("[role='menuitem']");
    first?.focus({ preventScroll: true });
  }, [open]);

  // Outside press closes; Escape closes (the dialog skips its own close while
  // `openRef` is set, see the header note); arrows move between versions.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (!t) return;
      if (menuRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      if (t.closest?.("[data-aura-context-menu]")) return;
      close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(true);
        return;
      }
      if (e.key === "Tab") { close(false); return; }
      const rows = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']") ?? []);
      if (rows.length === 0) return;
      const at = rows.indexOf(document.activeElement as HTMLButtonElement);
      let next = -1;
      if (e.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % rows.length;
      else if (e.key === "ArrowUp") next = at < 0 ? rows.length - 1 : (at - 1 + rows.length) % rows.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = rows.length - 1;
      if (next < 0) return;
      e.preventDefault();
      droplet.hide();
      rows[next].focus();
      rows[next].scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, close, droplet.hide]);

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpenBoth(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="aura-glass-flat aura-glass-select rounded-lg pl-3 py-1.5 text-[11.5px] font-medium text-white/75 hover:text-white"
      >
        Jump to version
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Jump to version"
          className="aura-float-glass aura-glass-pop-in absolute right-0 top-full mt-1.5 z-40
                     min-w-[220px] max-h-[min(50vh,360px)] overflow-y-auto rounded-lg py-1"
          style={{ scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.08) transparent",
                   "--lg-origin": "top right" } as React.CSSProperties}
          {...droplet.listProps}
        >
          <span ref={droplet.ref} aria-hidden className="aura-glass-hl" style={{ left: 4, right: 4, borderRadius: 8 }} />
          {items.map((it) => (
            <button
              key={it.domId}
              type="button"
              role="menuitem"
              onClick={() => {
                close(false);
                jumpToHeading(it.domId);
              }}
              className="aura-glass-row relative flex w-full items-baseline gap-2.5 text-left px-3.5 py-2 text-[12.5px]
                         text-white/85 focus-visible:outline focus-visible:outline-1 focus-visible:outline-white/40 focus-visible:-outline-offset-1"
            >
              <span className="font-medium">Aura {it.version}</span>
              {it.badge && (
                <span className="text-[9px] font-bold uppercase tracking-wider text-ln-accent-mark-text">{it.badge}</span>
              )}
              {formatReleaseDate(it.date ?? "") && (
                <span className="ml-auto pl-3 text-white/55 text-[11px] font-mono">{formatReleaseDate(it.date ?? "")}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
