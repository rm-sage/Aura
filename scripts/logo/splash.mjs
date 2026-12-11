// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Writes the boot splash's neon logo and its prism sweep.
//
//   node --experimental-strip-types scripts/logo/splash.mjs           (write)
//   node --experimental-strip-types scripts/logo/splash.mjs --check   (exit 1 when stale)
//
// Everything below is generated from src/brand/auraMark.ts, never edited by
// hand. Four regions, each between its own markers:
//
//   index.html  <!-- aura-splash:head:begin/end -->   the sweep's CSS and the
//               pre-paint script that mirrors the in-app Reduce motion
//               setting onto <html data-reduced-motion>
//   index.html  <!-- aura-splash:logo:begin/end -->   the logo box: the static
//               mark (markSvg(BOOT_SPLASH_MARK), itself between the
//               `aura-logo:begin/end` markers that scripts/check-auraMark.mjs
//               checks) plus the overlay (SPLASH_FX_MARKUP)
//   index.html  <!-- aura-splash:lock:begin/end -->   right after the splash:
//               pins every sweep animation's startTime to 0 on the document
//               timeline, so BootSplash.tsx (which does the same in a layout
//               effect) lands on the same phase
//   src/styles/aura-logo.css  /* aura-splash:css:begin/end */  the same CSS
//               for the React splash
//
// Run it after any change to the mark, its colours, the bloom, the bevel or
// the sweep below.
//
// THE SWEEP (the "prism sweep", picked 2026-12-11). Every 4 s a slanted light
// band crosses the glass tile left to right: in the glass it is a faint
// straight sheen; inside the neon tubes and the border it is refracted, 10 deg
// steeper, running a few px ahead, and split into a mint leading edge, a
// capped lilac-white core and a purple trailing edge, with a faint echo band
// behind it and a soft bloom lift (the halo) as it passes. In the second half
// of the loop, where the first one rests, a much fainter counter-sweep runs
// the other way (bottom-right to top-left), so the tile never sits still for
// long. Compositor only: each band is a pre-rendered gradient strip that only
// translates (translate3d) under a STATIC mask built here from the real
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
// Bands: a gradient strip per layer. Stops are px along the gradient line
// from the band's centre (negative trails, positive leads), so a strip only
// as wide as its band draws the same band whatever its box.
// ---------------------------------------------------------------------------

const rgb = (r, g, b, a) => `rgb(${r} ${g} ${b}/${a})`;
const T = "transparent";
const PURPLE = [183, 124, 255], MINT = [127, 240, 208];

function gradient(angle, w, h, stops) {
  const rad = (angle * Math.PI) / 180;
  const len = Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad));
  for (const [o] of stops) if (Math.abs(o) > len / 2) throw new Error(`splash: stop ${o} outside a ${w} x ${h} strip`);
  return `linear-gradient(${angle}deg,${stops.map(([o, c]) => `${c} ${+(len / 2 + o).toFixed(1)}px`).join(",")})`;
}

// The primary sweep: strips 120 x 96 (the tile's height), centred on the
// tile, moved along x.
const PW = 120, PH = 96;
// The counter-sweep: strips 80 x 144 (the tile's diagonal and the slant),
// centred on the tile, turned 225 deg so their own +x runs up and to the
// left, and moved along it.
const CW = 80, CH = 144, CROT = 225;

const SHEEN = gradient(100, PW, PH, [
  [-27, T], [-15, rgb(255, 255, 255, 0.035)], [-3, rgb(255, 255, 255, 0.1)], [0, rgb(255, 255, 255, 0.12)],
  [3, rgb(255, 255, 255, 0.1)], [15, rgb(255, 255, 255, 0.035)], [27, T],
]);
const HALO = gradient(110, PW, PH, [
  [-30, T], [-24, rgb(...PURPLE, 0)], [-9, rgb(199, 160, 255, 0.4)], [0, rgb(255, 255, 255, 0.45)],
  [9, rgb(150, 245, 215, 0.4)], [24, rgb(...MINT, 0)], [30, T],
]);
// The refracted band: the echo (-36 to -16), then purple trailing, the core,
// mint leading. The core is capped (0.7, lilac-white, not 1 and #fff) and the
// tube mask dims it near the key light: at full white it briefly bleached the
// pale top-left strokes.
const TUBE = gradient(110, PW, PH, [
  [-36, T], [-33, rgb(255, 255, 255, 0)], [-29, rgb(220, 200, 255, 0.35)], [-26, rgb(200, 250, 235, 0.35)],
  [-22, rgb(255, 255, 255, 0)], [-16, T], [-15, rgb(...PURPLE, 0)], [-7, rgb(...PURPLE, 0.95)],
  [-2.4, rgb(238, 224, 255, 0.78)], [0, rgb(248, 244, 255, 0.7)], [2.4, rgb(224, 255, 244, 0.78)],
  [7, rgb(...MINT, 0.95)], [15, rgb(...MINT, 0)], [16, T],
]);
// The counter-sweep: about a third of the primary, no echo and no halo.
const SHEEN2 = gradient(90, CW, CH, [
  [-20, T], [-9, rgb(255, 255, 255, 0.015)], [-2, rgb(255, 255, 255, 0.04)], [0, rgb(255, 255, 255, 0.045)],
  [2, rgb(255, 255, 255, 0.04)], [9, rgb(255, 255, 255, 0.015)], [20, T],
]);
const TUBE2 = gradient(100, CW, CH, [
  [-14, T], [-13, rgb(...PURPLE, 0)], [-6, rgb(...PURPLE, 0.4)], [0, rgb(244, 238, 255, 0.3)],
  [6, rgb(...MINT, 0.4)], [13, rgb(...MINT, 0)], [14, T],
]);

// ---------------------------------------------------------------------------
// Motion. The primary eases across in the first 66% of the loop (it rests,
// off the tile, for the rest); the counter-sweep crosses in the last 38%,
// entering as the primary's tail leaves the bottom-right corner. Every strip
// is off the tile at 0% and 100%, so the loop's wrap is invisible. The tube
// strips travel a little further than the glass ones: they run ahead.
// ---------------------------------------------------------------------------

const P = SPLASH_FX_PERIOD_S;
const EASE_A = "cubic-bezier(.33,.2,.6,.8)";
const EASE_C = "cubic-bezier(.36,.18,.64,.82)";
const kfA = (name, from, to) =>
  `@keyframes ${name}{0%{transform:translate3d(${from}px,0,0);animation-timing-function:${EASE_A}}` +
  `66%,100%{transform:translate3d(${to}px,0,0)}}`;
const kfC = (name, from, to, start) =>
  `@keyframes ${name}{0%,${start}%{transform:rotate(${CROT}deg) translate3d(${from}px,0,0);animation-timing-function:${EASE_C}}` +
  `100%{transform:rotate(${CROT}deg) translate3d(${to}px,0,0)}}`;
const C_START = 58;

const CSS = [
  // The logo box: the mark, then the overlay over it.
  `.aura-splash-logo{position:relative;display:block;flex:none;width:96px;height:96px;line-height:0}`,
  `.aura-splash-logo>.aura-logo{display:block}`,
  `.aura-splash-fx{position:absolute;inset:0;display:block;pointer-events:none;contain:strict}`,
  `.aura-splash-m{position:absolute;inset:0;display:block}`,
  `.aura-splash-band{position:absolute;display:block;will-change:transform;animation:aura-splash-a ${P}s linear infinite}`,
  `.aura-splash-m-glass{mask:${MASK_GLASS} 0 0/100% 100% no-repeat}`,
  `.aura-splash-m-halo{mask:${MASK_HALO} 0 0/100% 100% no-repeat}`,
  `.aura-splash-m-tube{mask:${MASK_TUBE} 0 0/100% 100% no-repeat}`,
  `.aura-splash-sheen,.aura-splash-halo,.aura-splash-tube{left:${48 - PW / 2}px;top:${48 - PH / 2}px;width:${PW}px;height:${PH}px}`,
  `.aura-splash-sheen2,.aura-splash-tube2{left:${48 - CW / 2}px;top:${48 - CH / 2}px;width:${CW}px;height:${CH}px}`,
  `.aura-splash-sheen{background:${SHEEN}}`,
  `.aura-splash-halo{background:${HALO};animation-name:aura-splash-b}`,
  `.aura-splash-tube{background:${TUBE};animation-name:aura-splash-b}`,
  `.aura-splash-sheen2{background:${SHEEN2};animation-name:aura-splash-c}`,
  `.aura-splash-tube2{background:${TUBE2};animation-name:aura-splash-d}`,
  kfA("aura-splash-a", -80, 92),
  kfA("aura-splash-b", -83, 102),
  kfC("aura-splash-c", -82, 82, C_START),
  kfC("aura-splash-d", -90, 92, C_START),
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

// Phase lock: every sweep animation starts at document time 0.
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
