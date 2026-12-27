// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// ambientClock: one 15 Hz clock moves the always-on spectral sweeps (the title
// bar strip, the AURA wordmark, the window-wide backdrop, the welcome title).
//
// Their keyframes stay in App.css, held PAUSED there; this writes each one's
// `currentTime`. WHY, when they already ran in `steps()`: a RUNNING animation
// makes Chromium restyle and draw on every vsync whatever its easing, so a
// focused window at 240 Hz did 240 style recalcs a second for them. Measured
// 2026-12-26 (release shell, 3440 x 1392, 240 Hz, share of one core, History at
// rest): running 14 to 46%, this clock at 30 Hz 19 to 20%, at 15 or 10 Hz 4 to
// 5%, stopped 1 to 4%. A step at 15 Hz moves the strip's gradient under half an
// 8-bit level.
//
// The clock STOPS (its timer cleared) on the states whose CSS lists used to
// pause these loops: scrolling, the window hidden or unfocused, no input for a
// while, reduced motion. The phase only advances while it runs, so everything
// resumes in place.
// ---------------------------------------------------------------------------

import { motionReduced } from "./reducedMotion";

const TICK_MS = 1000 / 15;
/** Nothing to move (playback hides every sweep): look again this often. */
const EMPTY_MS = 1000;
const NAMES = new Set(["aura-sweep-anim", "aura-sweep-x"]);
const CLASSES = ["aura-sweep", "aura-title", "aura-ambient", "aura-hero-title"];
const ATTRS = ["data-aura-scrolling", "data-aura-idle", "data-aura-user-idle", "data-reduced-motion"];

function held(): boolean {
  const h = document.documentElement;
  return document.hidden
    || h.hasAttribute("data-aura-scrolling")
    || h.getAttribute("data-aura-idle") === "true"
    || h.getAttribute("data-aura-user-idle") === "true"
    || motionReduced();
}

/** Starts the clock for the page's life; returns its cleanup. */
export function installAmbientClock(): () => void {
  // Live collections: a sweep that mounts later (the splash's, the welcome
  // screen's) is in them without a query.
  const lists = CLASSES.map((c) => document.getElementsByClassName(c));
  // Each element's sweep animations. One that is hidden and shown again
  // (playback, `display: none`) gets NEW animation objects: the old ones read
  // "idle" and are looked up again.
  const found = new WeakMap<Element, Animation[]>();
  // Where each animation stood when it was found, so a new one drifts on from
  // what is on screen instead of jumping to the shared phase. The strip and the
  // wordmark mount together, so they stay in step.
  const base = new WeakMap<Animation, number>();
  let phaseMs = 0;
  let lastNow = 0;
  let timer = 0;
  let running = false;

  const sweepsOf = (el: Element): Animation[] => {
    const known = found.get(el);
    if (known?.length && known.every((a) => a.playState !== "idle")) return known;
    const now = el.getAnimations({ subtree: true })
      .filter((a) => a instanceof CSSAnimation && NAMES.has(a.animationName));
    for (const a of now) if (!base.has(a)) base.set(a, phaseMs - Number(a.currentTime ?? 0));
    found.set(el, now);
    return now;
  };

  const tick = () => {
    timer = 0;
    if (!running) return;
    const now = performance.now();
    phaseMs += now - lastNow;
    lastNow = now;
    // Collected before any write: a lookup flushes style.
    const moving: Animation[] = [];
    for (const list of lists) for (const el of list) moving.push(...sweepsOf(el));
    for (const a of moving) a.currentTime = phaseMs - (base.get(a) ?? 0);
    timer = window.setTimeout(tick, moving.length > 0 ? TICK_MS : EMPTY_MS);
  };

  const update = () => {
    const want = !held();
    if (want === running) return;
    running = want;
    if (want) {
      lastNow = performance.now();
      if (!timer) timer = window.setTimeout(tick, 0);
    } else {
      window.clearTimeout(timer);
      timer = 0;
    }
  };

  const mo = new MutationObserver(update);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ATTRS });
  document.addEventListener("visibilitychange", update);
  update();
  return () => {
    mo.disconnect();
    document.removeEventListener("visibilitychange", update);
    window.clearTimeout(timer);
    running = false;
  };
}
