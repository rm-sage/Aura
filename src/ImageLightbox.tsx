// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ImageLightbox.tsx ----------------------------------------------------------
//
// A generic in-app image viewer: the image fitted to the window, zoom (wheel
// toward the cursor, +/- buttons and keys, double-click toggles fit / 100%,
// 0 fits), drag to pan when zoomed, Escape or a click outside the image to
// close. First user: release-notes screenshots (releaseNotesRender.tsx), which
// used to open in the browser.
//
// Layering: portalled to document.body at z-[300], above the Changelog and the
// update popup (both z-[60]) and above ContextMenuHost (z-[200], inside the
// app shell's stacking context). The dim + blur is a SIBLING layer of the
// stage and the toolbar, never their wrapper (an ancestor backdrop-filter
// would blind the toolbar's glass).
//
// Escape: a window CAPTURE listener with stopImmediatePropagation. Capture
// listeners on window are siblings that run in registration order, so a host
// that was open first (the Changelog, the update popup) yields explicitly
// through `isImageLightboxOpen()` and `defaultPrevented` (conventions.md
// "Esc layering"); one registered after the viewer never sees the press.
//
// Memory: the full-size image lives only while the viewer is mounted; callers
// mount <ImageLightbox> only while it is open, so closing drops the bitmap.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { openUrl } from "@tauri-apps/plugin-opener";
import { reducedMotionActive } from "./glassStyle";
import "./styles/image-lightbox.css";

/** Open viewers (a counter, not a flag: a reopen can mount before the last
 *  unmount's cleanup in StrictMode). */
let openCount = 0;

/** True while any ImageLightbox is open. A layer that was open BEFORE the
 *  viewer (its window capture Escape listener runs first) returns early on
 *  Escape when this is true, so one press closes only the viewer. */
export function isImageLightboxOpen(): boolean {
  return openCount > 0;
}

export interface ImageLightboxProps {
  /** What to load: the full-resolution image (a remote https URL, a local dev
   *  file, a blob: or data: URL). */
  src: string;
  /** Caption and accessible name. */
  alt: string;
  /** The public URL, for "Open in browser". Omitted: no such action. */
  remoteUrl?: string;
  onClose: () => void;
}

const MAX_SCALE = 8;
const STEP = 1.25;
/** Room the fitted image leaves around itself: sides, top, and the toolbar
 *  strip at the bottom. */
const PAD_X = 40;
const PAD_TOP = 40;
const PAD_BOTTOM = 96;
/** A press that moves less than this is a click, not a drag. */
const DRAG_SLOP = 4;
const ANIM_MS = 160;

interface View { s: number; x: number; y: number }

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export default function ImageLightbox({ src, alt, remoteUrl, onClose }: ImageLightboxProps) {
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [vp, setVp] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  // s is device-pixel scale: 1 means one image pixel per screen pixel ("100%").
  const [view, setView] = useState<View>({ s: 1, x: 0, y: 0 });
  // Animate only discrete zooms (buttons, keys, double-click), never a wheel
  // tick or a drag, and never with reduced motion on.
  const [animate, setAnimate] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [retry, setRetry] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const dpr = window.devicePixelRatio || 1;

  // ── open bookkeeping, focus restore ─────────────────────────────────────
  useEffect(() => {
    openCount += 1;
    const prev = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus({ preventScroll: true });
    return () => {
      openCount = Math.max(0, openCount - 1);
      if (prev && prev.isConnected) prev.focus({ preventScroll: true });
    };
  }, []);

  // A new src starts over (reset during render, so a cached image's load
  // event can never land before the reset).
  const [shownSrc, setShownSrc] = useState(src);
  if (shownSrc !== src) {
    setShownSrc(src);
    setPhase("loading");
    setNat(null);
  }

  // ── viewport size ───────────────────────────────────────────────────────
  useEffect(() => {
    const onResize = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  /** Scale that fits the image in the padded window, never above 100%. */
  const fitScale = nat
    ? Math.min(1, ((vp.w - PAD_X * 2) * dpr) / nat.w, ((vp.h - PAD_TOP - PAD_BOTTOM) * dpr) / nat.h)
    : 1;
  const minScale = Math.max(0.05, Math.min(fitScale, 1) * 0.5);

  const fitRef = useRef(fitScale);
  fitRef.current = fitScale;
  const viewRef = useRef(view);
  viewRef.current = view;

  /** Keep the image covering what it can: centred on an axis where it is
   *  smaller than the window, never panned past its own edge otherwise. */
  const clampView = useCallback((v: View): View => {
    if (!nat) return v;
    const s = clamp(v.s, minScale, MAX_SCALE);
    const w = (nat.w * s) / dpr;
    const h = (nat.h * s) / dpr;
    // The fitted image sits centred in the padded box, whose centre is a bit
    // above the window's (the toolbar strip): offsets are from that centre.
    const boxH = vp.h - PAD_TOP - PAD_BOTTOM;
    const spanX = Math.max(0, (w - vp.w) / 2);
    const x = w <= vp.w - PAD_X * 2 ? 0 : clamp(v.x, -spanX, spanX);
    let y = 0;
    if (h > boxH) {
      // Allow panning until the image edge meets the window edge.
      const cy = PAD_TOP + boxH / 2; // stage origin (window px)
      const top = cy - h / 2; // image top at y = 0
      const maxY = -top; // image top reaches window top
      const minY = vp.h - (top + h); // image bottom reaches window bottom
      y = clamp(v.y, Math.min(minY, maxY), Math.max(minY, maxY));
    }
    return { s, x, y };
  }, [nat, dpr, vp.w, vp.h, minScale]);

  // Fit on load and whenever the window changes size while fitted.
  const fittedRef = useRef(true);
  useLayoutEffect(() => {
    if (!nat) return;
    if (fittedRef.current) setView({ s: fitRef.current, x: 0, y: 0 });
    else setView((v) => clampView(v));
  }, [nat, vp.w, vp.h, clampView]);

  /** Zoom to `s`, keeping the image point under (px, py) (window coords) in
   *  place; no point means the stage centre. */
  const zoomTo = useCallback((s: number, px?: number, py?: number, anim = false) => {
    const v = viewRef.current;
    const ns = clamp(s, minScale, MAX_SCALE);
    const cx = vp.w / 2;
    const cy = PAD_TOP + (vp.h - PAD_TOP - PAD_BOTTOM) / 2;
    const ax = (px ?? cx) - cx;
    const ay = (py ?? cy) - cy;
    const k = ns / v.s;
    const next = clampView({ s: ns, x: ax - (ax - v.x) * k, y: ay - (ay - v.y) * k });
    fittedRef.current = Math.abs(ns - fitRef.current) < 1e-3;
    if (fittedRef.current) { next.x = 0; next.y = 0; }
    setAnimate(anim && !reducedMotionActive());
    setView(next);
  }, [minScale, vp.w, vp.h, clampView]);

  const fit = useCallback((anim = true) => zoomTo(fitRef.current, undefined, undefined, anim), [zoomTo]);
  const zoomIn = useCallback(() => zoomTo(viewRef.current.s * STEP, undefined, undefined, true), [zoomTo]);
  const zoomOut = useCallback(() => zoomTo(viewRef.current.s / STEP, undefined, undefined, true), [zoomTo]);

  // Drop the animate flag once a discrete zoom has played.
  useEffect(() => {
    if (!animate) return;
    const t = window.setTimeout(() => setAnimate(false), ANIM_MS + 40);
    return () => window.clearTimeout(t);
  }, [animate, view]);

  // ── wheel: non-passive so the page under the viewer never scrolls ───────
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (phase !== "ready") return;
      // deltaMode 1 (lines) from some mice: scale to pixels.
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const factor = Math.exp(-clamp(dy, -200, 200) * 0.0025);
      zoomTo(viewRef.current.s * factor, e.clientX, e.clientY, false);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [phase, zoomTo]);

  // ── keys: Escape, zoom keys, arrow pan, focus trap ──────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A context menu opened over the viewer owns its own Escape.
      if (document.querySelector("[data-aura-context-menu]")) return;
      if (e.key === "Escape") {
        // stopImmediatePropagation too: a host's window capture listener added
        // AFTER this one (a re-render re-adds it) must never see this press,
        // because React can unmount the viewer between the two listeners.
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab") {
        const root = rootRef.current;
        if (!root) return;
        const items = Array.from(root.querySelectorAll<HTMLElement>(
          "button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])",
        ));
        if (items.length === 0) { e.preventDefault(); return; }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        // The focused root itself (after a press on the stage) is neither
        // first nor last: count it as outside so Tab and Shift+Tab wrap.
        const inside = !!active && active !== root && root.contains(active);
        if (e.shiftKey && (active === first || !inside)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (active === last || !inside)) { e.preventDefault(); first.focus(); }
        e.stopPropagation();
        return;
      }
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      let handled = true;
      if (e.key === "+" || e.key === "=") zoomIn();
      else if (e.key === "-" || e.key === "_") zoomOut();
      else if (e.key === "0") fit(true);
      else if (e.key.startsWith("Arrow") && !fittedRef.current) {
        const d = e.shiftKey ? 240 : 80;
        const v = viewRef.current;
        const dx = e.key === "ArrowLeft" ? d : e.key === "ArrowRight" ? -d : 0;
        const dy = e.key === "ArrowUp" ? d : e.key === "ArrowDown" ? -d : 0;
        setAnimate(!reducedMotionActive());
        setView(clampView({ s: v.s, x: v.x + dx, y: v.y + dy }));
      } else handled = false;
      if (handled) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [zoomIn, zoomOut, fit, clampView]);

  // ── pointer: drag to pan, click outside the image to close ──────────────
  const press = useRef<{ id: number; x: number; y: number; vx: number; vy: number; moved: boolean; onImage: boolean } | null>(null);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const onImage = phase === "ready" && (e.target as HTMLElement).tagName === "IMG";
    press.current = { id: e.pointerId, x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false, onImage };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    // A mouse move with no button held: the release was missed, so the press
    // is over (never pan under a hovering pointer).
    if (e.pointerType === "mouse" && e.buttons === 0) {
      press.current = null;
      if (dragging) setDragging(false);
      return;
    }
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    if (!p.moved) {
      if (Math.hypot(dx, dy) < DRAG_SLOP) return;
      p.moved = true;
      if (!fittedRef.current) {
        stageRef.current?.setPointerCapture(e.pointerId);
        setDragging(true);
      }
    }
    if (fittedRef.current) return;
    setAnimate(false);
    setView(clampView({ s: viewRef.current.s, x: p.vx + dx, y: p.vy + dy }));
  };
  const endPress = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    press.current = null;
    if (dragging) setDragging(false);
    if (stageRef.current?.hasPointerCapture(e.pointerId)) stageRef.current.releasePointerCapture(e.pointerId);
    // A plain click on the dimmed area (not the image) closes.
    if (!cancelled && !p.moved && !p.onImage) onCloseRef.current();
  };

  // A press released off the stage (on the toolbar, a sibling) never reaches
  // endPress: end it here, with no "click on the dim closes". The stage's own
  // handler runs first and clears the press, so this sees only the misses.
  useEffect(() => {
    const onUp = (e: PointerEvent) => {
      const p = press.current;
      if (!p || p.id !== e.pointerId) return;
      press.current = null;
      setDragging(false);
      const stage = stageRef.current;
      if (stage?.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
    };
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  // A toolbar button that its own press takes to a limit is disabled by the
  // next render, which drops its focus to <body>, outside the modal: hand
  // focus to the percent button first.
  const pctBtnRef = useRef<HTMLButtonElement>(null);
  const keepFocus = (e: ReactMouseEvent<HTMLButtonElement>, hitsLimit: boolean) => {
    if (hitsLimit && document.activeElement === e.currentTarget) pctBtnRef.current?.focus({ preventScroll: true });
  };

  // From fit go to 100% (or 2x when the image already fits at 100%); from
  // anywhere else, back to fit. Shared by double-click and the percent button.
  const fitToggleTarget = (f: number) => (f < 0.999 ? 1 : Math.min(MAX_SCALE, f * 2));
  const toggleFit = (cx?: number, cy?: number) => {
    const f = fitRef.current;
    if (Math.abs(viewRef.current.s - f) < 1e-3) zoomTo(fitToggleTarget(f), cx, cy, true);
    else fit(true);
  };

  const onDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (phase !== "ready" || (e.target as HTMLElement).tagName !== "IMG") return;
    toggleFit(e.clientX, e.clientY);
  };

  // ── geometry ────────────────────────────────────────────────────────────
  const w = nat ? (nat.w * view.s) / dpr : 0;
  const h = nat ? (nat.h * view.s) / dpr : 0;
  const cx = vp.w / 2;
  const cy = PAD_TOP + (vp.h - PAD_TOP - PAD_BOTTOM) / 2;
  const left = cx + view.x - w / 2;
  const top = cy + view.y - h / 2;
  const zoomedIn = nat ? view.s > fitScale + 1e-3 : false;
  const atFit = Math.abs(view.s - fitScale) < 1e-3;
  const pct = Math.round(view.s * 100);
  const reduced = reducedMotionActive();

  const node = (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label={alt || "Image viewer"}
      data-aura-lightbox=""
      // Focusable (not tabbable) so a click on the stage keeps focus inside.
      tabIndex={-1}
      className={`aura-lightbox fixed inset-0 z-[300] select-none outline-none${reduced ? "" : " aura-lightbox-enter"}`}
    >
      {/* Dim + blur: a sibling of the stage and toolbar, never their wrapper. */}
      <div aria-hidden className="aura-lightbox-backdrop absolute inset-0" />

      <div
        ref={stageRef}
        className={`absolute inset-0 overflow-hidden touch-none ${
          dragging ? "cursor-grabbing" : zoomedIn ? "cursor-grab" : ""
        }`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => endPress(e, false)}
        onPointerCancel={(e) => endPress(e, true)}
        onDoubleClick={onDoubleClick}
      >
        {phase !== "error" && (
          <img
            key={`${src}#${retry}`}
            src={src}
            alt={alt}
            draggable={false}
            decoding="async"
            onLoad={(e) => {
              const el = e.currentTarget;
              fittedRef.current = true;
              setNat({ w: el.naturalWidth || 1, h: el.naturalHeight || 1 });
              setPhase("ready");
            }}
            onError={() => setPhase("error")}
            className={`aura-lightbox-img absolute max-w-none${
              animate ? " aura-lightbox-anim" : ""
            }${phase === "ready" && !zoomedIn ? " cursor-zoom-in" : ""}`}
            // Out of hit-testing until ready: a loading image laid out at its
            // natural size would otherwise swallow a click on the dim.
            style={nat
              ? { left, top, width: w, height: h, opacity: phase === "ready" ? 1 : 0, pointerEvents: phase === "ready" ? undefined : "none" }
              : { left: 0, top: 0, opacity: 0, pointerEvents: "none" }}
          />
        )}

        {phase === "loading" && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none" style={{ paddingBottom: PAD_BOTTOM - PAD_TOP }}>
            <div role="status" className="aura-float-glass aura-glass-tip flex items-center gap-2.5 rounded-full px-4 py-2 text-[12.5px] text-white/80">
              <svg className={`${reduced ? "" : "animate-spin "}text-white/80`} width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
                <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
                <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
              </svg>
              Loading full-size image
            </div>
          </div>
        )}

        {phase === "error" && (
          <div className="absolute inset-0 flex items-center justify-center" style={{ paddingBottom: PAD_BOTTOM - PAD_TOP }}>
            <div
              role="alert"
              className="aura-float-glass rounded-2xl px-6 py-5 flex flex-col items-center gap-3 text-center max-w-[360px]"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div className="text-[14px] font-semibold text-white/90">Could not load the image</div>
              <div className="text-[12.5px] text-white/60">
                {remoteUrl ? "Check the connection and try again, or open it in the browser." : "Check the connection and try again."}
              </div>
              <button
                type="button"
                className="aura-glass-flat aura-glass-press rounded-full px-4 py-1.5 text-[12.5px] font-medium text-white/85"
                onClick={() => {
                  // This button unmounts with the error card: move focus first
                  // so it never falls to <body> outside the modal.
                  closeBtnRef.current?.focus({ preventScroll: true });
                  setPhase("loading");
                  setNat(null);
                  setRetry((r) => r + 1);
                }}
              >
                Try again
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Toolbar: caption, zoom controls, open in browser, close. */}
      <div className="absolute inset-x-0 bottom-5 flex justify-center px-6 pointer-events-none">
        <div
          data-glass-light="control"
          className="aura-float-glass aura-glass-control pointer-events-auto flex items-center gap-1 rounded-full pl-4 pr-1.5 py-1.5 max-w-full"
        >
          {alt && (
            <span className="text-[12.5px] text-white/75 truncate max-w-[42vw] mr-2" title={alt}>
              {alt}
            </span>
          )}
          <ToolButton
            label="Zoom out (-)"
            onClick={(e) => { keepFocus(e, viewRef.current.s / STEP <= minScale + 1e-3); zoomOut(); }}
            disabled={phase !== "ready" || view.s <= minScale + 1e-3}
          >
            <path d="M5 12h14" />
          </ToolButton>
          <button
            ref={pctBtnRef}
            type="button"
            onClick={() => toggleFit()}
            disabled={phase !== "ready"}
            title={atFit
              ? fitScale < 0.999 ? "Actual size (double-click the image)" : `Zoom to ${Math.round(fitToggleTarget(fitScale) * 100)}% (double-click the image)`
              : "Fit to window (0)"}
            aria-label={`Zoom ${pct} percent. ${atFit
              ? fitScale < 0.999 ? "Show actual size" : `Zoom to ${Math.round(fitToggleTarget(fitScale) * 100)} percent`
              : "Fit to window"}`}
            className="aura-lightbox-btn min-w-[52px] h-8 px-2 rounded-full text-[12px] tabular-nums text-white/80 hover:text-white disabled:opacity-40"
          >
            {phase === "ready" ? `${pct}%` : "--"}
          </button>
          <ToolButton
            label="Zoom in (+)"
            onClick={(e) => { keepFocus(e, viewRef.current.s * STEP >= MAX_SCALE - 1e-3); zoomIn(); }}
            disabled={phase !== "ready" || view.s >= MAX_SCALE - 1e-3}
          >
            <path d="M5 12h14M12 5v14" />
          </ToolButton>
          <ToolButton label="Fit to window (0)" onClick={(e) => { keepFocus(e, true); fit(true); }} disabled={phase !== "ready" || atFit}>
            <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
          </ToolButton>
          {remoteUrl && (
            <ToolButton label="Open in browser" onClick={() => { openUrl(remoteUrl).catch(() => {}); }}>
              <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
            </ToolButton>
          )}
          <span aria-hidden className="w-px h-5 bg-white/15 mx-1" />
          <ToolButton label="Close (Esc)" onClick={() => onCloseRef.current()} buttonRef={closeBtnRef}>
            <path d="M6 6l12 12M18 6L6 18" />
          </ToolButton>
        </div>
      </div>
    </div>
  );

  return createPortal(node, document.body);
}

function ToolButton({
  label, onClick, disabled, children, buttonRef,
}: {
  label: string;
  onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  children: ReactNode;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className="aura-lightbox-btn w-8 h-8 rounded-full flex items-center justify-center text-white/80 hover:text-white disabled:opacity-40"
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {children}
      </svg>
    </button>
  );
}
