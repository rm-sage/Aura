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
//     turn (TIDE_PERIOD_S, 18 s). Written at 10 Hz.
//   - the SPARK (36 px and up): the cursor's white-hot light runs the A's
//     outline by itself (SPARK_RUN_S, eased) with the neon bloom swelling
//     where it passes, then rests (SPARK_PERIOD_S); per-logo slot offsets so
//     two logos never run together. Written at 30 Hz during a run only.
//
// WHY A JS CLOCK, never CSS keyframes (measured in the concept round,
// scratchpad logo/concepts/idle): a RUNNING CSS animation, even one stepping
// at 10 Hz, keeps the renderer and the GPU process ticking at the display
// rate: 1100 to 1900 ms/s of CPU with the frame-rate limit off, against 34 to
// 42 ms/s for this clock (and 80 to 147 ms/s against about 40 at 60 Hz).
// Between its writes nothing runs; every write is opacity or transform on a
// pre-rasterised layer, so nothing re-rasters.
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
import {
  SPARK_LEG_T0,
  SPARK_LEG_T1,
  SPARK_PERIOD_S,
  SPARK_RUN_S,
  SPARK_SLOT_OFFSETS_S,
  sampleOutline,
  sparkAt,
  sparkLocal,
  tideAngle,
  tideWeights,
  type Pt,
} from "./logoIdleMath";
import { MARK_PARTS } from "./brand/auraMark";

const TIDE_MS = 100;
const SPARK_MS = 1000 / 30;
/** The device pixel snap's bias past the pixel, in device px (snap()). */
const SNAP_BIAS = 0.0005;
/** A run is joined only this early (inside its fade-in, 12 % of the run). */
const SPARK_JOIN_S = 0.35;

/** The spark's elements in one logo (AuraLogo's markup). */
export interface SparkParts {
  /** The bloom windows and the white-hot dots that travel: [main, leg]. */
  move: [HTMLElement[], HTMLElement[]];
  /** The bloom copies inside the windows that counter-move: [main, leg]. */
  inv: [HTMLElement[], HTMLElement[]];
  /** The spark bloom's gradients, turned to the tide at each run's start. */
  grads: SVGLinearGradientElement[];
}

interface Entry {
  root: HTMLElement;
  base: HTMLElement;
  idle: HTMLElement;
  copies: HTMLElement[];
  /** The opacity last written per copy ("" = none written). */
  op: string[];
  spark: SparkParts | null;
  slot: number;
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
  /** "idle" | "run" | "off": the spark's last written state. */
  sparkState: "idle" | "run" | "off";
  /** A run a hold or the handover interrupted stays dark until it ends. */
  sparkMuted: boolean;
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

// ---- the spark path, baked once from auraMark ------------------------------

let SPARK_PTS: { main: Pt[]; leg: Pt[] } | null = null;
function sparkPoints(): { main: Pt[]; leg: Pt[] } {
  // MAIN from the left foot up the leg, over the top, round the bowl, back
  // along the crossbar and down the inner edge: one full loop. The leg from
  // its foot up to the tip, while the main spark rounds the bowl.
  SPARK_PTS ??= {
    main: sampleOutline(MARK_PARTS.main, 240, [140, 852], false, 1),
    leg: sampleOutline(MARK_PARTS.rightLeg, 80, [884, 852], true, 0.42),
  };
  return SPARK_PTS;
}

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

function hideSpark(e: Entry): void {
  const sp = e.spark;
  if (!sp || e.sparkState === "idle") return;
  for (const list of sp.move) for (const n of list) n.style.opacity = "0";
  e.sparkState = "idle";
}

function writeSpark(e: Entry, phaseS: number): void {
  const sp = e.spark;
  if (!sp) return;
  const t = sparkLocal(phaseS, SPARK_SLOT_OFFSETS_S[e.slot % SPARK_SLOT_OFFSETS_S.length]);
  if (t >= SPARK_RUN_S) { e.sparkMuted = false; hideSpark(e); return; }
  if (e.sparkMuted) return;
  if (e.sparkState !== "run" && t > SPARK_JOIN_S) {
    // A run already under way (a logo mounted or scrolled into view, or
    // back from a hold, mid-run): never pop in mid-outline; wait for the next.
    e.sparkMuted = true;
    return;
  }
  if (e.sparkState !== "run") {
    // A new run: turn the spark bloom to the tide's angle at the middle of
    // the run (the tide moves 60 degrees over a run; one re-raster per run).
    const ang = tideAngle(phaseS - t + SPARK_RUN_S / 2).toFixed(1);
    for (const g of sp.grads) g.setAttribute("gradientTransform", `rotate(${ang} 512 512)`);
    e.sparkState = "run";
  }
  const pts = sparkPoints();
  const parts: [Pt[], number, number][] = [[pts.main, 0, SPARK_RUN_S], [pts.leg, SPARK_LEG_T0, SPARK_LEG_T1]];
  for (let p = 0; p < 2; p++) {
    const [list, t0, t1] = parts[p];
    const [x, y, o] = sparkAt(list, t, t0, t1);
    const tx = `translate(${(x / 10.24).toFixed(2)}%, ${(y / 10.24).toFixed(2)}%)`;
    const ti = `translate(${(-x / 10.24).toFixed(2)}%, ${(-y / 10.24).toFixed(2)}%)`;
    const os = o.toFixed(3);
    for (const n of sp.move[p]) { n.style.transform = tx; n.style.opacity = os; }
    for (const n of sp.inv[p]) n.style.transform = ti;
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
  writeSpark(e, phaseS);
}

// ---- the clock -------------------------------------------------------------------

function nextDelay(phaseS: number): number {
  let d = TIDE_MS;
  for (const e of ENTRIES) {
    if (!e.spark || !e.visible || e.m <= 0) continue;
    const t = sparkLocal(phaseS, SPARK_SLOT_OFFSETS_S[e.slot % SPARK_SLOT_OFFSETS_S.length]);
    if (t < SPARK_RUN_S) {
      if (!e.sparkMuted) return SPARK_MS;
      continue; // a muted run draws nothing: wait out the rest at the tide's rate
    }
    d = Math.min(d, Math.max(0, (SPARK_PERIOD_S - t) * 1000));
  }
  return d;
}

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
  timer = window.setTimeout(tick, nextDelay(phaseS));
}

/** Re-derives one logo's visibility; on screen again it is snapped and
 *  painted at the shared phase, off screen a spark mid-run goes dark until
 *  its run ends (never resumed mid-outline when it comes back). The caller
 *  runs update(). */
function refreshVisible(e: Entry): void {
  const v = e.inView && !e.covered;
  if (v === e.visible) return;
  e.visible = v;
  if (v) { snap(e); paint(e, phaseMs / 1000); }
  else if (e.sparkState === "run") { hideSpark(e); e.sparkMuted = true; }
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
  } else {
    if (timer) { window.clearTimeout(timer); timer = 0; }
    // A spark caught mid-run by a hold goes dark (a frozen white point would
    // sit there for as long as the hold) and stays dark until its run ends.
    for (const e of ENTRIES) {
      if (e.sparkState === "run") { hideSpark(e); e.sparkMuted = true; }
    }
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
    hideSpark(e);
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
  spark: SparkParts | null;
}

/** Registers a mounted logo; returns its unregister. Call from a layout
 *  effect, so the first paint already shows the shared phase. */
export function registerLogoIdle(parts: LogoIdleParts): () => void {
  if (!teardown) install();
  let slot = 0;
  if (parts.spark) {
    const taken = new Set<number>();
    for (const e of ENTRIES) if (e.spark) taken.add(e.slot);
    while (taken.has(slot)) slot++;
  }
  const covered = !!parts.root.closest("[data-glass-covered]");
  const e: Entry = {
    ...parts,
    op: parts.copies.map(() => ""),
    slot,
    m: 1,
    mText: "",
    // Assume in the viewport until the observer says otherwise (its first
    // answer comes after the first paint); a logo mounted under a covered
    // page starts off screen.
    inView: true,
    covered,
    visible: !covered,
    sparkState: "idle",
    sparkMuted: false,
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
  if (was > 0 && m <= 0 && e.sparkState === "run") { hideSpark(e); e.sparkMuted = true; }
  writeMix(e);
  // Back from a full handover: show the shared phase before the next tick.
  if (was <= 0 && m > 0) paint(e, phaseMs / 1000);
  // The handover may decide the cadence (a run only ticks at 30 Hz while seen).
  if (running && timer && (was <= 0) !== (m <= 0)) {
    window.clearTimeout(timer);
    timer = window.setTimeout(tick, 0);
  }
}

/** Read-only state for the DevConsole and the harness. */
export function logoIdleState(): { phaseS: number; running: boolean; still: boolean; logos: number } {
  return { phaseS: phaseMs / 1000, running, still, logos: ENTRIES.size };
}
