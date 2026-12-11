// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// auraMark: the ONE source of truth for Aura's logo geometry.
//
// The mark is line art: every outline of the neon A is a stroked path (not a
// filled outline), so the stroke width can change per size. Path data lives
// in a 1024 x 1024 viewBox and was measured off the 1024 px neon master
// (`Aura Logo (Custom - 1024x1024).png`): straight segments from fitted lines,
// corners rounded with a quadratic through the vertex, curves as cubics fitted
// to the stroke centre line. scripts/logo/overlay.mjs re-checks the fit
// (stroke-mask IoU against the master); scripts/check-auraMark.mjs checks the
// shape of this module.
//
// FULL draws every double outline (36 px and up). SMALL keeps the outer
// outline of each leg and the bowl and drops the inner parallels (the third
// line in the lower left leg and the doubled arc right of the bowl), so 16 to
// 32 px stays legible.
//
// The neon is FIXED brand colour: never derive it from the theme or the
// custom accent. Import-free on purpose (the check script and the static
// renders load it under plain node).
// ---------------------------------------------------------------------------

export const MARK_VIEWBOX = "0 0 1024 1024";

/** Outer outline: left leg, top, the outer bowl arc, crossbar bottom, leg foot. */
const MAIN =
  "M 431.2 164.5 L 592.1 164.5 Q 601.4 164.5 605 173.2 L 700.1 405 " +
  "C 701.7 409 714.5 447.8 714.5 490 C 714.5 540.5 692.7 724.5 440 724.5 " +
  "L 339.4 724.5 Q 332.6 724.5 330.1 730.9 L 282.8 851.4 Q 280.9 856.5 275.4 856.5 " +
  "L 143.3 856.5 Q 131.3 856.5 135.9 845.4 L 418.3 173.1 Q 421.9 164.5 431.2 164.5 Z";

/** Inner parallel: third line of the left leg, crossbar top, inner bowl arc. */
const BAND =
  "M 204 856.5 L 261.2 722 C 285.9 663.8 335.6 671.5 360 671.5 L 470 671.5 " +
  "C 609.9 671.5 693 556.2 693 445 C 693 422.4 684 365.9 682.4 362";

/** The curl off the top bar running into the counter (the bowl's hole). */
const COUNTER =
  "M 592 164.5 C 552.4 164.5 529.8 220.4 523.6 236 L 373.6 610.9 " +
  "Q 369.8 620.5 380.1 620.5 L 480 620.5 C 555.4 620.5 627.5 565.5 602 500 L 511.2 267.1";

/** The detached right leg. */
const RIGHT_LEG =
  "M 762.8 552 L 886.1 845.4 Q 890.7 856.5 878.7 856.5 L 746 856.5 " +
  "Q 740.5 856.5 738.5 851.4 L 676.9 693.5 Q 674.5 687.3 679.3 682.6 " +
  "C 739.4 624.3 731.6 623 762.8 552 Z";

export const MARK_FULL: readonly string[] = [MAIN, BAND, COUNTER, RIGHT_LEG];
export const MARK_SMALL: readonly string[] = [MAIN, COUNTER, RIGHT_LEG];

/** Stroke width in viewBox units. SMALL is heavier so 22 px keeps a real line. */
export const MARK_STROKE = { full: 10, small: 48 } as const;

/** The dark rounded square with the neon border (drawn at 40 px and up). */
export const TILE = {
  rect: { x: 10, y: 10, w: 1004, h: 1004, r: 138 },
  border: 20,
} as const;

/** Left-to-right neon, purple through lilac to mint (sampled from the master). */
export const NEON_STOPS: readonly { at: number; color: string }[] = [
  { at: 0, color: "#b77cff" },
  { at: 0.25, color: "#c78cfd" },
  { at: 0.42, color: "#b9a3fa" },
  { at: 0.55, color: "#a2a6f2" },
  { at: 0.66, color: "#8fd6e0" },
  { at: 0.8, color: "#8ce9d6" },
  { at: 1, color: "#7ff0d0" },
];

export const TILE_FILL = "#221f31";

/** Fixed top-left key light used by every static render. */
const KEY_LIGHT = { cx: 300, cy: 220, r: 760 } as const;

const ID_PREFIX = /^[A-Za-z_][\w-]*$/;

/**
 * A static SVG string of the mark: the neon strokes, a soft bloom and a fixed
 * top-left key light. Used by the static renders (app icon, index.html splash).
 * Every id is `${idPrefix}-...`, so two copies on one page never collide.
 */
export function markSvg(opts: {
  variant: "full" | "small";
  tile: boolean;
  size: number;
  idPrefix: string;
}): string {
  const { variant, tile, size, idPrefix: p } = opts;
  if (!ID_PREFIX.test(p)) throw new Error(`markSvg: bad idPrefix ${JSON.stringify(p)}`);
  if (!Number.isFinite(size) || size <= 0) throw new Error(`markSvg: bad size ${size}`);
  const paths = variant === "small" ? MARK_SMALL : MARK_FULL;
  const sw = variant === "small" ? MARK_STROKE.small : MARK_STROKE.full;
  const neon = `${p}-neon`;
  const bloom = `${p}-bloom`;
  const key = `${p}-key`;
  const clip = `${p}-clip`;

  const stops = NEON_STOPS.map((s) => `<stop offset="${s.at}" stop-color="${s.color}"/>`).join("");
  const pathEls = paths.map((d) => `<path d="${d}"/>`).join("");
  const { x, y, w, h, r } = TILE.rect;
  const rectAttrs = `x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"`;

  const defs =
    `<defs>` +
    `<linearGradient id="${neon}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="1024" y2="0">${stops}</linearGradient>` +
    `<radialGradient id="${key}" gradientUnits="userSpaceOnUse" cx="${KEY_LIGHT.cx}" cy="${KEY_LIGHT.cy}" r="${KEY_LIGHT.r}">` +
    `<stop offset="0" stop-color="#ffffff" stop-opacity="0.7"/>` +
    `<stop offset="0.55" stop-color="#ffffff" stop-opacity="0.18"/>` +
    `<stop offset="1" stop-color="#ffffff" stop-opacity="0"/>` +
    `</radialGradient>` +
    `<filter id="${bloom}" filterUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">` +
    `<feGaussianBlur stdDeviation="${sw * 2.6}"/>` +
    `</filter>` +
    (tile
      ? `<clipPath id="${clip}"><rect x="${x - TILE.border / 2}" y="${y - TILE.border / 2}" ` +
        `width="${w + TILE.border}" height="${h + TILE.border}" rx="${r + TILE.border / 2}"/></clipPath>`
      : "") +
    `</defs>`;

  const tileEl = tile
    ? `<rect data-part="tile" ${rectAttrs} fill="${TILE_FILL}" stroke="url(#${neon})" stroke-width="${TILE.border}"/>`
    : "";
  const bloomEl =
    (tile ? `<g clip-path="url(#${clip})">` : "") +
    `<g filter="url(#${bloom})" opacity="0.5" stroke="url(#${neon})" stroke-width="${sw * 3}">` +
    pathEls +
    (tile ? `<rect ${rectAttrs} stroke-width="${TILE.border}"/>` : "") +
    `</g>` +
    (tile ? `</g>` : "");
  const strokeEl = `<g stroke="url(#${neon})" stroke-width="${sw}">${pathEls}</g>`;
  const keyEl = `<g stroke="url(#${key})" stroke-width="${sw * 0.5}">${pathEls}</g>`;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${MARK_VIEWBOX}" width="${size}" height="${size}">` +
    defs +
    tileEl +
    `<g fill="none" stroke-linecap="round" stroke-linejoin="miter" stroke-miterlimit="8">` +
    bloomEl +
    strokeEl +
    keyEl +
    `</g>` +
    `</svg>`
  );
}
