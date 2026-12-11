// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// logoIdle: the in-app logo's idle motion (AuraLogo.tsx; never the boot
// splash). ONE module-level JS clock drives every mounted logo:
//
//   - the AURORA TIDE: K pre-rendered copies of the mark (tide layers, the
//     neon gradient rotated 360 / K degrees apart) crossfaded by opacity
//     under plus-lighter inside the logo's isolated face, so purple and mint
//     travel round the A (and the tile border) and trade places every half
//     turn (TIDE_PERIOD_S, 18 s). Written at 10 Hz, the clock's only rate.
//
// WHY A JS CLOCK, never CSS keyframes (measured in the concept round,
// scratchpad logo/concepts/idle): a RUNNING CSS animation, even one stepping
// at 10 Hz, keeps the renderer and the GPU process ticking at the display
// rate: 1100 to 1900 ms/s of CPU with the frame-rate limit off, against 34 to
// 42 ms/s for this clock (and 80 to 147 ms/s against about 40 at 60 Hz).
// Between its writes nothing runs; every write is an opacity on a
// pre-rasterised layer (or the snap's translate below), so nothing re-rasters.
//
// DEVICE PIXEL SNAP (review round 1): those layers sit in render surfaces
// (the face's isolation, the plus-lighter blend), and a render surface at a
// fractional device origin (most positions at 125 / 150 / 175 %) is drawn
// resampled: the 22 to 40 px marks lost their outline and bevel crispness
// (up to about 100 levels against the still). So while it moves, each logo's
// root is translated by under one device pixel onto the device grid (snap()),
// read and written only on a tick, only when it changed. The moving mark is
// then as crisp as the still, offset from it by at most half a device pixel;
// the still drops the translate (and the promotion) and is the idle={false}
// mark pixel for pixel.
//
// One shared PHASE: it advances only while the clock runs, so a hold resumes
// exactly in place and every logo shows the same phase. The clock STOPS
// (the timer cleared, not skipped) while <html> carries data-aura-scrolling,
// data-aura-idle or data-aura-user-idle, while the document is hidden, and
// when no registered logo is on screen (in the viewport per an
// IntersectionObserver AND not under a `[data-glass-covered]` ancestor: the
// observer ignores occlusion, and an open Detail page covers the rail's A and
// the page column; review round 2 measured about 27 ms/s and 9 frames/s spent
// on the covered rail A); it is STILL (the idle layers hidden,
// today's mark) under reduced motion (Settings or the OS query), with
// hardware acceleration off (data-glass-gpu="off"), in Windows High Contrast
// (forced-colors) and on the High Contrast themes. Restarted from one
// MutationObserver on <html>'s attributes, visibilitychange and the media
// queries' change events.
//
// The HANDOVER to the cursor light is per logo (AuraLogo's observer on the
// glint's own writes calls setLogoMix): the idle layers fade out as the
// pointer comes near and the shipped lit mark fades in; skipped while fully
// handed over, and repainted at the shared phase the moment it fades back.
// ---------------------------------------------------------------------------

import { getGlassState, subscribeGlass } from "./glassStyle";
import { tideWeights } from "./logoIdleMath";

const TIDE_MS = 100;
/** The device pixel snap's bias past the pixel, in device px (snap()). */
const SNAP_BIAS = 0.0005;

interface Entry {
  root: HTMLElement;
  base: HTMLElement;
  idle: HTMLElement;
  copies: HTMLElement[];
  /** The opacity last written per copy ("" = none written). */
  op: string[];
  /** The idle share (1 far from the pointer, 0 handed over). */
  m: number;
  mText: string;
  /** In the viewport (the IntersectionObserver's last answer). */
  inView: boolean;
  /** Under a `[data-glass-covered]` ancestor (a page beneath the Detail
   *  overlay, or the rail it covers). */
  covered: boolean;
  /** On screen: inView and not covered. Only a visible logo is painted or
   *  keeps the clock running. */
  visible: boolean;
  /** The device pixel snap written on the root (CSS px; 0 = none). */
  sx: number;
  sy: number;
}

const ENTRIES = new Set<Entry>();
const BY_ROOT = new Map<Element, Entry>();

let phaseMs = 0;
let lastNow = 0;
let timer = 0;
let running = false;
let still = false;

// ---- conditions --------------------------------------------------------------

const mq = (q: string) => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(q) : null);
const MQ_REDUCE = mq("(prefers-reduced-motion: reduce)");
const MQ_FORCED = mq("(forced-colors: active)");

function computeStill(): boolean {
  const h = document.documentElement;
  const rm = h.getAttribute("data-reduced-motion");
  if (rm === "true" || (rm !== "false" && MQ_REDUCE?.matches)) return true;
  if (h.getAttribute("data-glass-gpu") === "off") return true;
  if (MQ_FORCED?.matches) return true;
  return getGlassState().contrastFloor;
}

function held(): boolean {
  const h = document.documentElement;
  return document.hidden
    || h.hasAttribute("data-aura-scrolling")
    || h.getAttribute("data-aura-idle") === "true"
    || h.getAttribute("data-aura-user-idle") === "true";
}

// ---- painting ------------------------------------------------------------------

function writeTide(e: Entry, phaseS: number): void {
  const K = e.copies.length;
  const { k, w } = tideWeights(phaseS, K);
  const k2 = (k + 1) % K;
  for (let i = 0; i < K; i++) {
    const v = i === k ? 1 - w : i === k2 ? w : 0;
    const s = v.toFixed(3);
    if (e.op[i] !== s) { e.op[i] = s; e.copies[i].style.opacity = s; }
  }
}

/** Puts the root on whole device pixels (see DEVICE PIXEL SNAP above). Its
 *  own translate is taken back out of the rect, so the read is stable. */
function snap(e: Entry): void {
  if (still || !e.visible) return;
  const d = window.devicePixelRatio || 1;
  const r = e.root.getBoundingClientRect();
  const x = (r.left - e.sx) * d;
  const y = (r.top - e.sy) * d;
  // SNAP_BIAS lands a hair PAST the device pixel, never a hair short: a
  // layer at 70.99995 (1/3 px at 150% is not exact) was drawn a whole
  // device pixel off its content (measured), one at 70.00005 is not.
  const sx = (Math.round(x) - x + SNAP_BIAS) / d;
  const sy = (Math.round(y) - y + SNAP_BIAS) / d;
  if (Math.abs(sx - e.sx) < 0.002 && Math.abs(sy - e.sy) < 0.002) return;
  e.sx = sx;
  e.sy = sy;
  e.root.style.translate = sx || sy ? `${sx.toFixed(5)}px ${sy.toFixed(5)}px` : "";
}

function unsnap(e: Entry): void {
  if (!e.sx && !e.sy) return;
  e.sx = 0;
  e.sy = 0;
  e.root.style.translate = "";
}

function paint(e: Entry, phaseS: number): void {
  if (still || !e.visible || e.m <= 0) return;
  writeTide(e, phaseS);
}

// ---- the clock -------------------------------------------------------------------

function tick(): void {
  timer = 0;
  if (!running) return;
  const now = performance.now();
  phaseMs += now - lastNow;
  lastNow = now;
  const phaseS = phaseMs / 1000;
  // Every rect read before any write: one layout at most per tick.
  for (const e of ENTRIES) snap(e);
  for (const e of ENTRIES) paint(e, phaseS);
  timer = window.setTimeout(tick, TIDE_MS);
}

/** Re-derives one logo's visibility; on screen again it is snapped and
 *  painted at the shared phase. The caller runs update(). */
function refreshVisible(e: Entry): void {
  const v = e.inView && !e.covered;
  if (v === e.visible) return;
  e.visible = v;
  if (v) { snap(e); paint(e, phaseMs / 1000); }
}

const isCovered = (e: Entry): boolean => !!e.root.closest("[data-glass-covered]");

function anyVisible(): boolean {
  for (const e of ENTRIES) if (e.visible) return true;
  return false;
}

/** Decides whether the clock runs; called on every condition change. */
function update(): void {
  if (typeof document === "undefined") return;
  const s = computeStill();
  if (s !== still) {
    still = s;
    for (const e of ENTRIES) applyStill(e);
  }
  const want = !still && ENTRIES.size > 0 && anyVisible() && !held();
  if (want === running) return;
  running = want;
  if (want) {
    lastNow = performance.now();
    if (!timer) timer = window.setTimeout(tick, 0);
  } else if (timer) {
    window.clearTimeout(timer);
    timer = 0;
  }
}

/** Still: drop every inline idle write so the CSS default (the base at full,
 *  the idle layers hidden) shows today's mark; moving again: repaint. */
function applyStill(e: Entry): void {
  if (still) {
    e.root.setAttribute("data-logo-still", "");
    unsnap(e);
    e.base.style.opacity = "";
    e.idle.style.opacity = "";
  } else {
    e.root.removeAttribute("data-logo-still");
    snap(e);
    e.mText = "";
    writeMix(e);
    paint(e, phaseMs / 1000);
  }
}

function writeMix(e: Entry): void {
  if (still) return;
  const s = e.m.toFixed(3);
  if (s === e.mText) return;
  e.mText = s;
  e.base.style.opacity = (1 - e.m).toFixed(3);
  e.idle.style.opacity = s;
}

// ---- global listeners (installed with the first logo) ---------------------------

let teardown: (() => void) | null = null;
let io: IntersectionObserver | null = null;

function install(): void {
  const mo = new MutationObserver(update);
  mo.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-aura-scrolling", "data-aura-idle", "data-aura-user-idle", "data-reduced-motion", "data-glass-gpu"],
  });
  document.addEventListener("visibilitychange", update);
  MQ_REDUCE?.addEventListener("change", update);
  MQ_FORCED?.addEventListener("change", update);
  const unGlass = subscribeGlass(update);
  // `[data-glass-covered]` comes and goes on the rail and the page column
  // (App.tsx, while a Detail page is open); glassGlint.ts watches the same.
  const coverMo = new MutationObserver(() => {
    for (const e of ENTRIES) {
      e.covered = isCovered(e);
      refreshVisible(e);
    }
    update();
  });
  if (document.body) {
    coverMo.observe(document.body, { attributes: true, subtree: true, attributeFilter: ["data-glass-covered"] });
  }
  io = typeof IntersectionObserver !== "undefined"
    ? new IntersectionObserver((list) => {
        for (const r of list) {
          const e = BY_ROOT.get(r.target);
          if (!e) continue;
          e.inView = r.isIntersecting;
          refreshVisible(e);
        }
        update();
      })
    : null;
  teardown = () => {
    mo.disconnect();
    coverMo.disconnect();
    document.removeEventListener("visibilitychange", update);
    MQ_REDUCE?.removeEventListener("change", update);
    MQ_FORCED?.removeEventListener("change", update);
    unGlass();
    io?.disconnect();
    io = null;
  };
}

// ---- the API AuraLogo uses ----------------------------------------------------------

export interface LogoIdleParts {
  root: HTMLElement;
  base: HTMLElement;
  idle: HTMLElement;
  copies: HTMLElement[];
}

/** Registers a mounted logo; returns its unregister. Call from a layout
 *  effect, so the first paint already shows the shared phase. */
export function registerLogoIdle(parts: LogoIdleParts): () => void {
  if (!teardown) install();
  const covered = !!parts.root.closest("[data-glass-covered]");
  const e: Entry = {
    ...parts,
    op: parts.copies.map(() => ""),
    m: 1,
    mText: "",
    // Assume in the viewport until the observer says otherwise (its first
    // answer comes after the first paint); a logo mounted under a covered
    // page starts off screen.
    inView: true,
    covered,
    visible: !covered,
    sx: 0,
    sy: 0,
  };
  ENTRIES.add(e);
  BY_ROOT.set(e.root, e);
  io?.observe(e.root);
  const s = computeStill();
  if (s !== still) {
    still = s;
    for (const x of ENTRIES) applyStill(x);
  } else {
    applyStill(e);
  }
  update();
  return () => {
    io?.unobserve(e.root);
    unsnap(e);
    ENTRIES.delete(e);
    BY_ROOT.delete(e.root);
    update();
    if (!ENTRIES.size && teardown) { teardown(); teardown = null; }
  };
}

/** The idle share of one logo (idleMix of the glint's writes). */
export function setLogoMix(root: Element, m: number): void {
  const e = BY_ROOT.get(root);
  if (!e) return;
  const was = e.m;
  e.m = m;
  writeMix(e);
  // Back from a full handover: show the shared phase before the next tick.
  if (was <= 0 && m > 0) paint(e, phaseMs / 1000);
}

/** Read-only state for the DevConsole and the harness. */
export function logoIdleState(): { phaseS: number; running: boolean; still: boolean; logos: number } {
  return { phaseS: phaseMs / 1000, running, still, logos: ENTRIES.size };
}
