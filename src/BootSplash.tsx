// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import AuraLogo from "./AuraLogo";
import { SPLASH_FX_MARKUP } from "./brand/auraMark";

// ONE object for the life of the app, never an inline `{ __html }`: React 19
// diffs this prop by object identity, and a new object on a re-render makes it
// write innerHTML again even when the string is the same. That replaced every
// orbit layer, and their animations restarted from the first angle: the light
// snapped back each time App re-rendered near the end of loading (about ten
// times per boot), and the phase lock below runs only on mount.
const SPLASH_FX_HTML = { __html: SPLASH_FX_MARKUP };

// ---------------------------------------------------------------------------
// BootSplash — Layer B of the two-layer branded loading screen
//
// Layer A is the static #aura-boot-splash div in index.html, visible from
// the very first DOM paint before the JS bundle runs. This component is
// Layer B: it takes over as soon as React mounts, removes the static div,
// and provides a React-controlled overlay that can animate out cleanly when
// authChecked flips true.
//
// Render contract (from App.tsx):
//   <BootSplash visible={!authChecked} />
//
// The component always stays mounted while visible=true. When visible flips
// false it plays a 400 ms opacity fade, then calls its own internal
// "done" gate and renders nothing. This means the underlying UI is already
// painted before the fade completes, giving a natural cross-dissolve.
// ---------------------------------------------------------------------------

interface Props {
  /** True while App.tsx's authChecked is false. Triggers fade-out when it
   *  flips to false. */
  visible: boolean;
}

// Memoised: its one prop changes once per boot, so App's re-renders while
// loading skip the splash subtree entirely.
export default memo(BootSplash);

function BootSplash({ visible }: Props) {
  // Track whether we've entered the fade-out phase.
  const [fading, setFading] = useState(false);
  // Track whether the fade is fully complete (unmount gate).
  const [gone, setGone] = useState(false);

  // The orbiting light over the logo (generated CSS in styles/aura-logo.css,
  // markup from auraMark.ts; index.html draws the same overlay). Before the
  // first paint, pin every orbit animation to the document timeline's 0, as
  // index.html's inline script does for the static copy, so the orbit is on
  // the same phase in both layers and the hand-off shows no jump. A running
  // animation takes startTime 0. A paused one (App.css's scroll / idle lists)
  // takes the same phase as a currentTime instead: setting its startTime
  // would set it running, and Chromium then ignores the CSS play state, so
  // the pause lists would stop holding it.
  const fxRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const fx = fxRef.current;
    if (!fx?.getAnimations) return;
    const now = document.timeline.currentTime;
    for (const a of fx.getAnimations({ subtree: true })) {
      try {
        if (a.playState === "running") a.startTime = 0;
        else if (a.playState === "paused" && now != null) a.currentTime = now;
      } catch {
        // A decorative phase lock: never let it break the boot.
      }
    }
  }, []);

  // Remove the static Layer A element as soon as this component mounts —
  // the hand-off is invisible because we render the same visual.
  useEffect(() => {
    document.getElementById("aura-boot-splash")?.remove();
  }, []);

  // When visible goes false, start the fade-out sequence.
  useEffect(() => {
    if (visible) return;
    setFading(true);
    const t = setTimeout(() => setGone(true), 420); // 400 ms fade + 20 ms buffer
    return () => clearTimeout(t);
  }, [visible]);

  if (gone) return null;

  return (
    <div
      aria-hidden
      // Set while the splash hides everything under it: catalog art that loads
      // now settles without its own fade (ImageLoader).
      data-boot-cover={fading ? undefined : ""}
      style={{
        position: "fixed",
        // Skip the top 36px so the TitleBar (rendered as a flex child of
        // aura-app-shell) stays visible and interactable through boot.
        // Without this top offset the splash sat at the same stacking
        // level as the title bar and visually erased it; the previous
        // "z 10000 keeps controls on top" comment relied on a stacking
        // context the title bar's `position: relative` parent never
        // actually established. Leaving the top strip uncovered also
        // means the user sees the real title bar's glass material
        // immediately rather than a "starting up" placeholder.
        top: 36,
        left: 0,
        right: 0,
        bottom: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 20,
        // FULLY opaque, theme-coordinated backdrop. The CSS variable
        // is defined per :root[data-theme=...] block in App.css so the
        // splash matches the surface the user is about to land in.
        // Solid (alpha = 1) is non-negotiable: even 3 % bleed-through
        // lights up bright LandingView gradients on OLED + HDR before
        // the splash fades. Fallback `rgb(8, 10, 14)` covers the
        // pre-CSS frame on a hard reload. The animated `.aura-ambient`
        // overlay layered on top (see below) gives Mica + the rest of
        // the themes the same gentle moving gradient the active app
        // body has, so the visual transition into the post-boot UI is
        // continuous instead of "solid-color → suddenly-animated".
        // No backdrop-filter: behind an opaque colour it is never seen, and
        // it ran over the whole window on every frame of the boot.
        background: "var(--aura-splash-bg, rgb(8, 10, 14))",
        // Z-band: above ResizeHandles (z 9000) and the app shell, below
        // the TitleBar's stacking-context line so the title bar shows
        // through the `top: 36` cutout above. Pure-opaque background
        // (PLUS the cutout) combined with this z value means nothing
        // else in the React tree shows through during the splash window.
        zIndex: 9500,
        // Block click-through while the splash is over the React tree.
        // The previous `none` value let the user click LandingView /
        // login fields through the opaque backdrop because they were
        // already painted underneath; now the splash captures input
        // for its full visible lifetime. Switches to `none` only once
        // the fade has started so the underlying UI is interactive
        // the instant it appears (no 400 ms dead window).
        pointerEvents: fading ? "none" : "auto",
        userSelect: "none",
        opacity: fading ? 0 : 1,
        transition: fading ? "opacity 400ms ease" : "none",
        willChange: "opacity",
      }}
    >
      {/* Animated ambient gradient layered on top of the solid theme
          base. Mirrors the `.aura-ambient` element the post-boot app
          body uses so the splash visually matches the destination
          theme — Mica's gentle violet/teal sweep, Ember's warm amber
          drift, etc. `position: absolute; inset: 0;` overrides the
          fixed-positioned `.aura-ambient` selector so the gradient is
          contained within the splash's cutout (top: 36 onwards) and
          doesn't paint over the title bar slot. */}
      <div
        className="aura-ambient"
        style={{ position: "absolute", inset: 0, zIndex: -1 }}
        aria-hidden
      />

      {/* The neon logo, bevel tier, under the orbiting light that signals
          loading. Layer A (index.html) draws the same box: the mark as a
          static string (markSvg, at the key light) under the same overlay,
          phase-locked, so the hand-off shows no jump. No bloom breath: it
          was an SVG opacity repaint on the main thread (it stalled on a busy
          boot while the sweep kept moving) and its 3.2 s beat against the
          4 s sweep; the sweep's halo is the bloom lift now. No idle tide
          either (`idle={false}`): the static mark has none. */}
      <span className="aura-splash-logo">
        <AuraLogo size={96} tier="bevel" idle={false} />
        <span
          ref={fxRef}
          className="aura-splash-fx"
          aria-hidden
          dangerouslySetInnerHTML={SPLASH_FX_HTML}
        />
      </span>

      {/* AURA wordmark — matches .aura-title spectral gradient */}
      <span className="aura-title" style={{ fontSize: 18 }}>AURA</span>
    </div>
  );
}
