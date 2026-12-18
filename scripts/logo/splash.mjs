// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Writes the boot splash's neon logo and its orbiting light.
//
//   node --experimental-strip-types scripts/logo/splash.mjs           (write)
//   node --experimental-strip-types scripts/logo/splash.mjs --check   (exit 1 when stale)
//
// Everything below is generated from src/brand/auraMark.ts, never edited by
// hand. Four regions, each between its own markers:
//
//   index.html  <!-- aura-splash:head:begin/end -->   the orbit's CSS and the
//               pre-paint script that mirrors the in-app Reduce motion
//               setting onto <html data-reduced-motion>
//   index.html  <!-- aura-splash:logo:begin/end -->   the logo box: the static
//               mark (markSvg(BOOT_SPLASH_MARK), itself between the
//               `aura-logo:begin/end` markers that scripts/check-auraMark.mjs
//               checks) plus the overlay (SPLASH_FX_MARKUP)
//   index.html  <!-- aura-splash:lock:begin/end -->   right after the splash:
//               pins every orbit animation's startTime to 0 on the document
//               timeline, so BootSplash.tsx (which does the same in a layout
//               effect) lands on the same phase
//   src/styles/aura-logo.css  /* aura-splash:css:begin/end */  the same CSS
//               for the React splash
//
// Run it after any change to the mark, its colours, the bloom, the bevel or
// the orbit below.
//
// THE ORBIT (2026-12-18; it replaced the "prism sweep" of 2026-12-11, whose
// band crossed the tile once every 4 s and then rested: an installed build
// boots faster than one pass, so the band was usually cut off mid-tile). A
// soft light circles the mark at a steady pace and never stops: a lilac to
// mint lobe raking the neon tubes and the border, a faint bloom lift in the
// same direction, and a small soft reflection gliding just inside the glass
// rim. Every frame of the loop looks alike, so it has no start or end to
// miss. Compositor only: each layer is a pre-rendered gradient square that
// only rotates (one linear turn) under a STATIC mask built here from the real
// paths, so a busy main thread never holds it up.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BOOT_SPLASH_MARK, KEY_LIGHT, MARK_FULL, MARK_VIEWBOX, SPLASH_FX_MARKUP, SPLASH_FX_PERIOD_S, TILE, markSvg,
} from "../../src/brand/auraMark.ts";

export const BEGIN = "<!-- aura-logo:begin -->";
export const END = "<!-- aura-logo:end -->";

// ---------------------------------------------------------------------------
// Masks (data-URL SVGs from MARK_FULL and TILE). Only the characters a CSS
// url("...") or a data URL needs are escaped, so the copies stay small.
// ---------------------------------------------------------------------------

const svgUrl = (svg) =>
  `url("data:image/svg+xml,${svg.replace(/"/g, "'").replace(/%/g, "%25").replace(/#/g, "%23")
    .replace(/</g, "%3C").replace(/>/g, "%3E")}")`;
const pathEls = MARK_FULL.map((d) => `<path d="${d}"/>`).join("");
const { x: tx, y: ty, w: tw, h: th, r: tr } = TILE.rect;
const tileRect = (extra) => `<rect x="${tx}" y="${ty}" width="${tw}" height="${th}" rx="${tr}"${extra}/>`;
const svgOpen = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${MARK_VIEWBOX}">`;
const strokeG = (sw, extra = "") =>
  `<g fill="none" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="miter" stroke-miterlimit="8"${extra}>`;

/** The glass: the tile's face. */
const MASK_GLASS = svgUrl(`${svgOpen}${tileRect(' fill="#fff"')}</svg>`);
/** The halo: the strokes and the border, wide and blurred. */
const MASK_HALO = svgUrl(
  `${svgOpen}<filter id="b" filterUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">` +
  `<feGaussianBlur stdDeviation="16"/></filter>` +
  `${strokeG(34, ' stroke="#fff" filter="url(#b)"')}${pathEls}${tileRect("")}</g></svg>`,
);
/** The aura: a wide, blurred copy of the tile's border reaching PAD px past
 *  the logo box on every side (its own viewBox, grown by PAD), so the outer
 *  glow can orbit round the tile without a hard edge. */
const PAD = 32; // px past the 96 px box, each side
const padU = (PAD * 1024) / 96;
const MASK_AURA = svgUrl(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-padU} ${-padU} ${1024 + 2 * padU} ${1024 + 2 * padU}">` +
  `<filter id="a" filterUnits="userSpaceOnUse" x="${-padU}" y="${-padU}" width="${1024 + 2 * padU}" height="${1024 + 2 * padU}">` +
  `<feGaussianBlur stdDeviation="40"/></filter>` +
  `<rect x="${tx}" y="${ty}" width="${tw}" height="${th}" rx="${tr}" fill="none" stroke="#fff" stroke-width="90" filter="url(#a)"/></svg>`,
);
/** The tubes: the strokes and the border a little wider than drawn (so their
 *  antialiased edges catch the light too), DIMMED around the fixed key light
 *  (KEY_LIGHT, top-left), where the strokes are already near white: the core
 *  there tints them instead of whitening them. */
const MASK_TUBE = svgUrl(
  `${svgOpen}<radialGradient id="k" gradientUnits="userSpaceOnUse" cx="${KEY_LIGHT.cx}" cy="${KEY_LIGHT.cy}" r="${KEY_LIGHT.r}">` +
  `<stop offset="0" stop-color="#fff" stop-opacity=".5"/><stop offset=".45" stop-color="#fff" stop-opacity=".78"/>` +
  `<stop offset=".8" stop-color="#fff"/></radialGradient>` +
  `${strokeG(13, ' stroke="url(#k)"')}${pathEls}${tileRect(' stroke-width="22"')}</g></svg>`,
);

// ---------------------------------------------------------------------------
// Lights: one square per layer, centred on the tile and big enough to cover
// it at every angle (96 x sqrt 2 < 144), turned about the tile's centre. The
// lobes are conic (an angle from the centre), so a lobe is a wedge that is
// widest at the rim; the glass reflection is a radial spot near the top edge.
// Each lobe sits at 180 deg in its square, well clear of the conic's 0 / 360
// seam (transparent on both sides of it).
// ---------------------------------------------------------------------------

const rgb = (r, g, b, a) => `rgb(${r} ${g} ${b}/${a})`;
const T = "transparent";
const PURPLE = [183, 124, 255], MINT = [127, 240, 208];
const SQ = 144;
/** The aura's square: it covers the grown box (96 + 2 PAD) at every angle. */
const SQ_A = Math.ceil((96 + 2 * PAD) * Math.SQRT2) + 4;

/** A conic lobe centred at 180 deg: stops are [offset deg from the centre,
 *  colour], negative trailing (the turn is clockwise), positive leading. */
function lobe(stops) {
  for (const [o] of stops) if (Math.abs(o) >= 180) throw new Error(`splash: lobe stop ${o} crosses the seam`);
  return `conic-gradient(from 0deg at 50% 50%,${T} 0deg,${stops.map(([o, c]) => `${c} ${180 + o}deg`).join(",")},${T} 360deg)`;
}

// The tubes: purple trailing, a capped lilac-white core (0.9, never #fff at
// 1: full white bleached the pale top-left strokes, and the tube mask also
// dims it near the key light), mint leading. Wide and bright (2026-12-18
// round 2, the user: the first orbit was "too subtle"): it lights a third of
// the outline at a time.
const TUBE = lobe([
  [-84, T], [-54, rgb(...PURPLE, 0.78)], [-20, rgb(226, 206, 255, 0.88)], [0, rgb(248, 244, 255, 0.9)],
  [20, rgb(214, 255, 240, 0.88)], [54, rgb(...MINT, 0.78)], [84, T],
]);
// The bloom lift: the halo mask round the strokes, lit in the same direction.
const HALO = lobe([
  [-90, T], [-44, rgb(199, 160, 255, 0.46)], [0, rgb(255, 255, 255, 0.52)], [44, rgb(150, 245, 215, 0.46)], [90, T],
]);
// The aura: the neon glow outside the tile, following the same light round
// it (purple trailing, mint leading), so the light reads from across the room.
const AURA = lobe([
  [-112, T], [-72, rgb(...PURPLE, 0.34)], [-30, rgb(205, 165, 255, 0.62)], [0, rgb(236, 228, 255, 0.7)],
  [30, rgb(160, 245, 220, 0.62)], [72, rgb(...MINT, 0.34)], [112, T],
]);
// The glass: a reflection gliding just inside the rim (the tile's top edge is
// 24 px down the square).
const SHEEN = `radial-gradient(34px 24px at 50% 38px,${rgb(255, 255, 255, 0.16)},${rgb(255, 255, 255, 0.06)} 55%,${T})`;

// ---------------------------------------------------------------------------
// Motion: one linear turn per period, from an upper-right start so the first
// frames light the mark's open top corner. Linear, so no phase is special.
// ---------------------------------------------------------------------------

const P = SPLASH_FX_PERIOD_S;
const START = -135; // the lobe (at 180 deg in its square) points up-right

const CSS = [
  // The logo box: the mark, then the overlay over it.
  `.aura-splash-logo{position:relative;display:block;flex:none;width:96px;height:96px;line-height:0}`,
  `.aura-splash-logo>.aura-logo{display:block}`,
  // The overlay reaches PAD px past the box for the aura; the other layers
  // sit on the box itself.
  `.aura-splash-fx{position:absolute;inset:-${PAD}px;display:block;pointer-events:none;contain:strict}`,
  `.aura-splash-m{position:absolute;inset:${PAD}px;display:block}`,
  `.aura-splash-band{position:absolute;display:block;left:${48 - SQ / 2}px;top:${48 - SQ / 2}px;width:${SQ}px;height:${SQ}px;will-change:transform;animation:aura-splash-orbit ${P}s linear infinite}`,
  `.aura-splash-m.aura-splash-m-aura{inset:0}`,
  `.aura-splash-band.aura-splash-aura{left:${48 + PAD - SQ_A / 2}px;top:${48 + PAD - SQ_A / 2}px;width:${SQ_A}px;height:${SQ_A}px}`,
  `.aura-splash-m-aura{mask:${MASK_AURA} 0 0/100% 100% no-repeat}`,
  `.aura-splash-aura{background:${AURA}}`,
  `.aura-splash-m-glass{mask:${MASK_GLASS} 0 0/100% 100% no-repeat}`,
  `.aura-splash-m-halo{mask:${MASK_HALO} 0 0/100% 100% no-repeat}`,
  `.aura-splash-m-tube{mask:${MASK_TUBE} 0 0/100% 100% no-repeat}`,
  `.aura-splash-sheen{background:${SHEEN}}`,
  `.aura-splash-halo{background:${HALO}}`,
  `.aura-splash-tube{background:${TUBE}}`,
  `@keyframes aura-splash-orbit{0%{transform:rotate(${START}deg)}100%{transform:rotate(${START + 360}deg)}}`,
  // Reduced motion: no overlay at all, the still mark (today's splash). The
  // in-app setting wins; the OS query covers a page whose attribute is not
  // set (the head script below sets it before the first paint).
  `html[data-reduced-motion="true"] .aura-splash-fx{display:none}`,
  `@media (prefers-reduced-motion:reduce){html:not([data-reduced-motion="false"]) .aura-splash-fx{display:none}}`,
].join("\n");

// Mirrors auraSettings.ts effectiveReducedMotion() before the bundle runs:
// "always" / "never" from the stored settings, else the OS query. Never
// throws; main.tsx applies the same policy again when it loads.
const HEAD_SCRIPT =
  `(function(){var r=false;try{r=matchMedia("(prefers-reduced-motion: reduce)").matches}catch(e){}` +
  `try{var s=JSON.parse(localStorage.getItem("aura:settings:v1")||"null"),p=s&&s.reduceMotion;` +
  `if(p==="always")r=true;else if(p==="never")r=false}catch(e){}` +
  `try{document.documentElement.setAttribute("data-reduced-motion",r?"true":"false")}catch(e){}})();`;

// Phase lock: every orbit animation starts at document time 0.
const LOCK_SCRIPT =
  `(function(){try{var f=document.querySelector("#aura-boot-splash .aura-splash-fx");` +
  `if(f&&f.getAnimations)f.getAnimations({subtree:true}).forEach(function(a){a.startTime=0})}catch(e){}})();`;

// ---------------------------------------------------------------------------
// Regions
// ---------------------------------------------------------------------------

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const htmlFile = path.join(root, "index.html");
const cssFile = path.join(root, "src/styles/aura-logo.css");

const svg = markSvg({ ...BOOT_SPLASH_MARK });
const fxSpan = `<span class="aura-splash-fx" aria-hidden="true">${SPLASH_FX_MARKUP}</span>`;

export const REGIONS = {
  head: `<style>\n${CSS}\n</style><script>${HEAD_SCRIPT}</script>`,
  logo: `<span class="aura-splash-logo">${BEGIN}${svg}${END}${fxSpan}</span>`,
  lock: `<script>${LOCK_SCRIPT}</script>`,
  css: `\n${CSS}\n`,
};

/** Replaces the text between `begin` and `end` in `text`; null when the
 *  markers are missing or not in order. */
function splice(text, begin, end, body) {
  const a = text.indexOf(begin);
  const b = text.indexOf(end, a + 1);
  if (a < 0 || b < 0 || text.indexOf(begin, a + 1) >= 0) return null;
  return { current: text.slice(a + begin.length, b), next: text.slice(0, a + begin.length) + body + text.slice(b) };
}

const htmlMarker = (k) => [`<!-- aura-splash:${k}:begin -->`, `<!-- aura-splash:${k}:end -->`];
const files = [
  { file: htmlFile, parts: ["head", "logo", "lock"].map((k) => [...htmlMarker(k), k]) },
  { file: cssFile, parts: [["/* aura-splash:css:begin */", "/* aura-splash:css:end */", "css"]] },
];

const check = process.argv.includes("--check");
let stale = 0;
for (const { file, parts } of files) {
  const orig = fs.readFileSync(file, "utf8");
  const eol = orig.includes("\r\n") ? "\r\n" : "\n";
  let text = orig;
  for (const [begin, end, key] of parts) {
    const body = REGIONS[key].replace(/\n/g, eol);
    const r = splice(text, begin, end, body);
    if (!r) {
      console.error(`splash: ${path.relative(root, file)} has no single ${begin} ... ${end} block`);
      process.exit(2);
    }
    if (r.current !== body) stale++;
    text = r.next;
  }
  if (!check && text !== orig) {
    fs.writeFileSync(file, text);
    console.log(`splash: wrote ${path.relative(root, file)}`);
  }
}
if (check) {
  if (stale) {
    console.error(`splash: ${stale} generated block(s) stale; run scripts/logo/splash.mjs`);
    process.exit(1);
  }
  console.log("splash: index.html's splash and aura-logo.css's splash block are current");
} else if (!stale) {
  console.log("splash: already current");
}
