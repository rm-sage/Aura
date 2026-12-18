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

/** The thinnest stroke in screen px. The viewBox widths are for 96 px and up
 *  (FULL's 10 units would be a 0.35 px hairline at 36 px), so smaller sizes
 *  raise the width to this floor. At 96 px and up the floor is below the base
 *  width, so the boot splash string is unchanged by it. */
export const MIN_STROKE_PX = 0.9;

/** The stroke width in viewBox units for a variant at a size (px): shared by
 *  markSvg and AuraLogo, so a static render and the in-app mark agree. */
export function markStrokeUnits(variant: "full" | "small", size: number, minPx = MIN_STROKE_PX): number {
  const base = variant === "small" ? MARK_STROKE.small : MARK_STROKE.full;
  return Math.max(base, (minPx * 1024) / size);
}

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

/** Fixed top-left key light used by every static render (and the in-app
 *  mark): a white radial over the strokes. */
export const KEY_LIGHT = { cx: 300, cy: 220, r: 760 } as const;

/**
 * The bevel (the large uses: boot splash, landing, About, and the static
 * renders with a tile). A height field (the blurred alpha of the strokes and
 * the tile border) lit by a point light: diffuse shading darkens the side of
 * each outline facing away, a specular highlight lands on the side facing the
 * light, tinted by the neon and lifted toward white. Shared by markSvg and
 * AuraLogo's bevel tier so the boot splash handover is exact.
 *
 * The light rests at `key` (top-left, viewBox units); AuraLogo moves it to the
 * pointer (at `pointerZ`) while the cursor light is on the logo.
 */
export const BEVEL = {
  /** Height-field blur, as a fraction of the stroke width. */
  blur: 0.55,
  /** surfaceScale at 96 px. Normals are taken per filter pixel, so the scale
   *  follows the size (bevelSurfaceScale) to keep the same slope. */
  surfaceScale96: 2.2,
  diffuseConstant: 1,
  specularConstant: 1.15,
  specularExponent: 14,
  /** shaded = neon * (shadeBase + shadeK * diffuse). */
  shadeBase: 0.62,
  shadeK: 0.5,
  /** out = shaded + tintK * shaded * spec + whiteK * spec. */
  tintK: 0.9,
  whiteK: 0.35,
  key: { x: 140, y: 80, z: 520 },
  /** The pointer light: its height, how far from the centre it may go
   *  (viewBox units), and the px over which it hands back to the key as the
   *  pointer moves away (max(fallMinPx, size x fallK)). */
  pointerZ: 260,
  pointerReach: 640,
  fallMinPx: 96,
  fallK: 2,
} as const;

/** The bevel's surfaceScale at a size (px). */
export function bevelSurfaceScale(size: number): number {
  return +(BEVEL.surfaceScale96 * (size / 96)).toFixed(3);
}

/** The index.html pre-React splash: the inline copy between its
 *  `aura-logo:begin` / `aura-logo:end` markers is markSvg(BOOT_SPLASH_MARK),
 *  written by scripts/logo/splash.mjs and checked by check-auraMark.mjs.
 *  The size is BootSplash.tsx's, so the React splash lands on it. */
export const BOOT_SPLASH_MARK = { variant: "full", tile: true, size: 96, idPrefix: "boot" } as const;

const ID_PREFIX = /^[A-Za-z_][\w-]*$/;

/**
 * A static SVG string of the mark: the neon strokes, a soft bloom, a fixed
 * top-left key light and (by default with the tile) the bevel lit from the
 * fixed key. Used by the static renders (app icon, index.html splash).
 * Every id is `${idPrefix}-...`, so two copies on one page never collide.
 */
export function markSvg(opts: {
  variant: "full" | "small";
  tile: boolean;
  size: number;
  idPrefix: string;
  /** Bevel shading; defaults to `tile`. */
  bevel?: boolean;
  /** The bloom's opacity (default 0.5). The small icon frames turn it down:
   *  at 16 to 32 px a full bloom floods the outline. */
  bloom?: number;
  /** Floors (screen px) for the stroke and the tile border, for the small
   *  icon frames. Defaults: MIN_STROKE_PX, and the border's own width. */
  minStrokePx?: number;
  minBorderPx?: number;
}): string {
  const { variant, tile, size, idPrefix: p } = opts;
  const bloomA = opts.bloom ?? 0.5;
  const bevel = opts.bevel ?? tile;
  if (!ID_PREFIX.test(p)) throw new Error(`markSvg: bad idPrefix ${JSON.stringify(p)}`);
  if (!Number.isFinite(size) || size <= 0) throw new Error(`markSvg: bad size ${size}`);
  const paths = variant === "small" ? MARK_SMALL : MARK_FULL;
  const sw = markStrokeUnits(variant, size, opts.minStrokePx);
  const bw = Math.max(TILE.border, ((opts.minBorderPx ?? 0) * 1024) / size);
  const neon = `${p}-neon`;
  const bloom = `${p}-bloom`;
  const key = `${p}-key`;
  const clip = `${p}-clip`;
  const bev = `${p}-bevel`;

  const stops = NEON_STOPS.map((s) => `<stop offset="${s.at}" stop-color="${s.color}"/>`).join("");
  const pathEls = paths.map((d) => `<path d="${d}"/>`).join("");
  // A floored border grows inward: the tile's outer edge and corner stay put.
  const grow = (bw - TILE.border) / 2;
  const x = TILE.rect.x + grow, y = TILE.rect.y + grow;
  const w = TILE.rect.w - 2 * grow, h = TILE.rect.h - 2 * grow, r = TILE.rect.r - grow;
  const rectAttrs = `x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}"`;

  const k = BEVEL.key;
  const light = `<fePointLight x="${k.x}" y="${k.y}" z="${k.z}"/>`;
  const ss = bevelSurfaceScale(size);
  const bevelFilter = bevel
    ? `<filter id="${bev}" filterUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024" color-interpolation-filters="sRGB">` +
      `<feGaussianBlur in="SourceAlpha" stdDeviation="${+(sw * BEVEL.blur).toFixed(2)}" result="h"/>` +
      `<feDiffuseLighting in="h" surfaceScale="${ss}" diffuseConstant="${BEVEL.diffuseConstant}" lighting-color="#ffffff" result="d">${light}</feDiffuseLighting>` +
      `<feSpecularLighting in="h" surfaceScale="${ss}" specularConstant="${BEVEL.specularConstant}" specularExponent="${BEVEL.specularExponent}" lighting-color="#ffffff" result="s">${light}</feSpecularLighting>` +
      `<feComposite in="SourceGraphic" in2="d" operator="arithmetic" k1="${BEVEL.shadeK}" k2="${BEVEL.shadeBase}" k3="0" k4="0" result="sh"/>` +
      `<feComposite in="s" in2="SourceAlpha" operator="in" result="si"/>` +
      `<feComposite in="sh" in2="si" operator="arithmetic" k1="${BEVEL.tintK}" k2="1" k3="${BEVEL.whiteK}" k4="0"/>` +
      `</filter>`
    : "";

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
    bevelFilter +
    (tile
      ? `<clipPath id="${clip}"><rect x="${x - bw / 2}" y="${y - bw / 2}" ` +
        `width="${w + bw}" height="${h + bw}" rx="${r + bw / 2}"/></clipPath>`
      : "") +
    `</defs>`;

  // With the bevel the tile border is lit with the strokes, so the tile rect
  // draws its fill only and the border joins the bevelled group.
  const tileEl = tile
    ? bevel
      ? `<rect data-part="tile" ${rectAttrs} fill="${TILE_FILL}"/>`
      : `<rect data-part="tile" ${rectAttrs} fill="${TILE_FILL}" stroke="url(#${neon})" stroke-width="${bw}"/>`
    : "";
  const bloomEl =
    (tile ? `<g clip-path="url(#${clip})">` : "") +
    `<g filter="url(#${bloom})" opacity="${bloomA}" stroke="url(#${neon})" stroke-width="${sw * 3}">` +
    pathEls +
    (tile ? `<rect ${rectAttrs} stroke-width="${bw}"/>` : "") +
    `</g>` +
    (tile ? `</g>` : "");
  const strokeEl = bevel
    ? `<g filter="url(#${bev})" stroke="url(#${neon})" stroke-width="${sw}">${pathEls}` +
      (tile ? `<rect ${rectAttrs} stroke-width="${bw}"/>` : "") +
      `</g>`
    : `<g stroke="url(#${neon})" stroke-width="${sw}">${pathEls}</g>`;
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

// ---------------------------------------------------------------------------
// Small icon (scripts/logo/small.mjs): the tile-less app icon frames at 16 to
// 48 px (taskbar, tray, window small icon). Derived from the paths above, so
// the small frames can never drift from the mark.
// ---------------------------------------------------------------------------

/** The outlines by name (MARK_FULL is [main, band, counter, rightLeg]). */
export const MARK_PARTS = { main: MAIN, band: BAND, counter: COUNTER, rightLeg: RIGHT_LEG } as const;

const FOLD_END = COUNTER.indexOf(" L ");

/** The fold curl: COUNTER's opening cubic, off the top bar into the
 *  counter's apex. */
export const MARK_FOLD = COUNTER.slice(0, FOLD_END);

/** The counter as a closed hole: COUNTER from the end of its fold curl,
 *  closed. Cut out of the filled silhouette (MAIN) by the small icons. */
export const MARK_COUNTER_HOLE = `M ${MARK_FOLD.trim().split(/\s+/).slice(-2).join(" ")}${COUNTER.slice(FOLD_END)} Z`;

// ---------------------------------------------------------------------------
// Splash (scripts/logo/splash.mjs, BootSplash.tsx): the boot splash's orbit,
// a light that circles the mark without a pause (one turn every 5 s), so
// a short boot never cuts it off mid-pass. Its CSS (the masks are built from MARK_FULL and TILE) is
// generated by splash.mjs into index.html and styles/aura-logo.css; this is
// the overlay markup both splash layers draw over the mark, so the static
// index.html copy and the React copy can never differ. Every element is
// static except the `aura-splash-band` squares, which only rotate.
// ---------------------------------------------------------------------------

/** The orbit's turn, in seconds (splash.mjs's keyframes). */
export const SPLASH_FX_PERIOD_S = 5;

/** The inner markup of `<span class="aura-splash-fx">`: four static masks
 *  (a glow outside the tile, the glass, a soft halo round the strokes, the
 *  strokes themselves), each holding the turning light it shows. */
export const SPLASH_FX_MARKUP =
  `<i class="aura-splash-m aura-splash-m-aura"><b class="aura-splash-band aura-splash-aura"></b></i>` +
  `<i class="aura-splash-m aura-splash-m-glass">` +
  `<b class="aura-splash-band aura-splash-sheen"></b></i>` +
  `<i class="aura-splash-m aura-splash-m-halo"><b class="aura-splash-band aura-splash-halo"></b></i>` +
  `<i class="aura-splash-m aura-splash-m-tube">` +
  `<b class="aura-splash-band aura-splash-tube"></b></i>`;
