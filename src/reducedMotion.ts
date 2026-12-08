// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Reduced motion as Settings decides it, and the glyph bounce that honours it.
// An import-free leaf: AnilistDetailBlock.tsx and FreshnessRing.tsx both read
// it (it lived in AnilistDetailBlock, which now imports FreshnessRing, so a
// shared home avoids an import cycle).

/** Reduced motion as Settings decides it: `<html data-reduced-motion>` already
 *  folds in the OS preference under "auto" and overrides it for "always" /
 *  "never", so the media query is read only when the attribute is absent (the
 *  glassGlint.ts pattern). */
export function motionReduced(): boolean {
  const a = document.documentElement.getAttribute("data-reduced-motion");
  if (a === "true") return true;
  if (a === "false") return false;
  return typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** The glyph's bouncy-spring scale (WAAPI, the glyph alone: a text-bearing
 *  button never scales). Skipped under reduced motion. */
export function bounceGlyph(el: Element | null): void {
  if (!el || typeof (el as HTMLElement).animate !== "function") return;
  if (motionReduced()) return;
  const fallback = "cubic-bezier(0.34, 1.4, 0.64, 1)";
  const spring = getComputedStyle(document.documentElement)
    .getPropertyValue("--aura-spring-bouncy").trim() || fallback;
  const frames = (settle: string): Keyframe[] => [
    { scale: "1", easing: "cubic-bezier(0.3, 0.7, 0.4, 1)" },
    { scale: "1.32", offset: 0.22, easing: settle },
    { scale: "1" },
  ];
  try {
    (el as HTMLElement).animate(frames(spring), { duration: 480 });
  } catch {
    try { (el as HTMLElement).animate(frames(fallback), { duration: 480 }); } catch { /* no WAAPI */ }
  }
}
