// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The tile-less small app icon (taskbar, tray, window small icon, Explorer's
// small views) and the exact rasterizer every icon frame under 96 px goes
// through. Used by scripts/logo/render.mjs; nothing here touches the network.
//
// Why tile-less: at 16 to 48 px the tile's 1 px neon border and the 1 px
// outlines on the A's diagonals inside it turn into a staircase, and the tile
// is a dark box on a light taskbar. Two designs, picked by size:
//
//   - SOLID (below SOLID_BELOW: 16 and 20 px, the tray at 100 / 125 % and the
//     window small icon): the ribbon legs FILLED with the neon, drawn for the
//     pixel grid. The top bar, counter floor, crossbar underside and baseline
//     land on whole pixel rows and the outer feet on whole columns, so the
//     straight edges cover whole pixels instead of shimmering between two
//     half-lit ones. Two 1 px outlines cannot hold a 16 px A; mass can.
//   - INK BED (SOLID_BELOW and up, to the largest tile-less frame): the tile
//     shrunk to the letter. The A's silhouette, a little dilated, in the
//     tile's dark ink; the neon outlines ride on it exactly as they ride on
//     the tile (with the key light), and a soft neon halo glows outside it.
//     On a dark taskbar the ink melts into the bar and it reads as a glowing
//     transparent A; on a light one the ink gives the pale neon a body.
//
// Geometry comes from src/brand/auraMark.ts (MARK_PARTS, MARK_FOLD,
// MARK_COUNTER_HOLE): the glyph bounds and the rows to snap are measured off
// the paths here, never copied.
//
// Rasterizing: every frame is drawn at SS (16) times its size through a
// canvas and reduced by an exact box filter (alpha-weighted, an area
// average). Never a 1x screenshot: Chromium's 1x coverage gives a diagonal
// 1 px line only a few grey levels, which is the staircase.

import zlib from "node:zlib";
import {
  MARK_PARTS, MARK_FOLD, MARK_COUNTER_HOLE, NEON_STOPS, TILE_FILL, KEY_LIGHT,
} from "../../src/brand/auraMark.ts";

/** Supersampling factor of every small frame. */
export const SS = 16;

/** Below this the SOLID glyph draws, from it the INK BED. */
export const SOLID_BELOW = 24;

/** The tile-less icon.ico frames (render.mjs). 64 and 256 keep the tile. */
export const TILELESS_SIZES = [16, 20, 24, 28, 30, 32, 36, 40, 48];

// ---- path data -------------------------------------------------------------

const ARITY = { M: 2, L: 2, Q: 4, C: 6, Z: 0 };

/** Absolute M L Q C Z path data to [[cmd, [numbers]], ...]. */
export function parsePath(d) {
  const t = d.match(/[MLQCZ]|-?\d*\.?\d+/g) ?? [];
  const out = [];
  let i = 0;
  while (i < t.length) {
    const c = t[i++];
    if (!(c in ARITY)) throw new Error(`small: unexpected ${c} in ${d}`);
    const a = [];
    for (let k = 0; k < ARITY[c]; k++) a.push(+t[i++]);
    if (a.some((v) => !Number.isFinite(v))) throw new Error(`small: bad number in ${d}`);
    out.push([c, a]);
  }
  return out;
}

/** Every point of a path through fn(x, y) -> [x, y], serialized again. */
export function mapPath(d, fn) {
  return parsePath(d)
    .map(([c, a]) => {
      const p = [];
      for (let k = 0; k < a.length; k += 2) {
        const [x, y] = fn(a[k], a[k + 1]);
        p.push(+x.toFixed(4), +y.toFixed(4));
      }
      return `${c} ${p.join(" ")}`.trim();
    })
    .join(" ");
}

/** Points along a path (curves sampled), for its bounds. */
function samplePath(d, n = 64) {
  const pts = [];
  let cx = 0, cy = 0, sx = 0, sy = 0;
  for (const [c, a] of parsePath(d)) {
    if (c === "M") { cx = sx = a[0]; cy = sy = a[1]; pts.push([cx, cy]); continue; }
    if (c === "Z") { cx = sx; cy = sy; continue; }
    if (c === "L") { cx = a[0]; cy = a[1]; pts.push([cx, cy]); continue; }
    for (let k = 1; k <= n; k++) {
      const t = k / n, u = 1 - t;
      if (c === "Q") {
        pts.push([u * u * cx + 2 * u * t * a[0] + t * t * a[2], u * u * cy + 2 * u * t * a[1] + t * t * a[3]]);
      } else {
        pts.push([
          u * u * u * cx + 3 * u * u * t * a[0] + 3 * u * t * t * a[2] + t * t * t * a[4],
          u * u * u * cy + 3 * u * u * t * a[1] + 3 * u * t * t * a[3] + t * t * t * a[5],
        ]);
      }
    }
    cx = a[a.length - 2]; cy = a[a.length - 1];
  }
  return pts;
}

/** The y of every horizontal straight segment of a path. */
function horizontalRows(d) {
  const rows = [];
  let cy = null;
  for (const [c, a] of parsePath(d)) {
    if (c === "L" && cy !== null && a[1] === cy) rows.push(cy);
    if (c !== "Z") cy = a[a.length - 1];
  }
  return rows;
}

/** The filled silhouette: the outer outline with the counter cut out, and
 *  the detached right leg. */
const SIL = [MARK_PARTS.main, MARK_COUNTER_HOLE, MARK_PARTS.rightLeg];

/** Glyph bounds in mark units (the silhouette's outer edges). */
export const GLYPH = (() => {
  const pts = [MARK_PARTS.main, MARK_PARTS.rightLeg].flatMap((d) => samplePath(d));
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
})();

/** The rows the SOLID glyph snaps to the pixel grid: every horizontal edge of
 *  the silhouette (top bar, counter floor, crossbar underside, baseline). */
export const SNAP_ROWS = [...new Set(SIL.flatMap(horizontalRows))].sort((a, b) => a - b);

/** Piecewise-linear map through sorted knots [[from, to], ...] (extrapolates). */
function pwl(knots) {
  return (v) => {
    let i = 0;
    while (i < knots.length - 2 && v > knots[i + 1][0]) i++;
    const [a0, b0] = knots[i], [a1, b1] = knots[i + 1];
    return b0 + ((v - a0) * (b1 - b0)) / (a1 - a0);
  };
}

/**
 * Fit the glyph into a `size` px box with `margin` px each side (room for the
 * glow), centred. With snap the outer feet land on whole px columns (x,
 * affine) and SNAP_ROWS on whole px rows (y, piecewise linear).
 */
export function fit(size, margin, snap = false) {
  const k = (size - 2 * margin) / (GLYPH.x1 - GLYPH.x0);
  const ox = margin - GLYPH.x0 * k;
  const oy = (size - (GLYPH.y1 - GLYPH.y0) * k) / 2 - GLYPH.y0 * k;
  let fx = (x) => ox + x * k, fy = (y) => oy + y * k;
  if (snap) {
    const L = Math.round(fx(GLYPH.x0)), R = Math.round(fx(GLYPH.x1));
    const ax = (R - L) / (GLYPH.x1 - GLYPH.x0);
    fx = (x) => L + (x - GLYPH.x0) * ax;
    const ty = SNAP_ROWS.map((y) => Math.round(oy + y * k));
    for (let i = 1; i < ty.length; i++) if (ty[i] <= ty[i - 1]) ty[i] = ty[i - 1] + 1;
    fy = pwl(SNAP_ROWS.map((y, i) => [y, ty[i]]));
  }
  return {
    fn: (x, y) => [fx(x), fy(y)],
    px: (u) => u * k,
    x0: fx(GLYPH.x0), x1: fx(GLYPH.x1), y0: fy(GLYPH.y0), y1: fy(GLYPH.y1),
  };
}

// ---- the two designs -------------------------------------------------------

const r3 = (v) => +v.toFixed(3);
const head = (s) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}" width="${s}" height="${s}">`;

/** The neon (left to right across the glyph), the key light and a blur. */
function defs(p, f, s, blur) {
  const [kx, ky] = f.fn(KEY_LIGHT.cx, KEY_LIGHT.cy);
  const stops = NEON_STOPS.map((st) => `<stop offset="${st.at}" stop-color="${st.color}"/>`).join("");
  return (
    `<linearGradient id="${p}n" gradientUnits="userSpaceOnUse" x1="${r3(f.x0)}" y1="0" x2="${r3(f.x1)}" y2="0">${stops}</linearGradient>` +
    `<radialGradient id="${p}k" gradientUnits="userSpaceOnUse" cx="${r3(kx)}" cy="${r3(ky)}" r="${r3(f.px(KEY_LIGHT.r))}">` +
    `<stop offset="0" stop-color="#fff" stop-opacity="0.75"/><stop offset="0.55" stop-color="#fff" stop-opacity="0.2"/>` +
    `<stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
    `<filter id="${p}g" filterUnits="userSpaceOnUse" x="0" y="0" width="${s}" height="${s}"><feGaussianBlur stdDeviation="${r3(blur)}"/></filter>`
  );
}

/**
 * SOLID: the silhouette filled with the neon, grid-snapped per size. A thin
 * dark keyline under the fill (separation on a light or grey bar: 0.85 lifts
 * the edge there by about 3 L* per px over 0.7, with no change on a dark
 * one, where 1.0 already reads as an outline), the key light and
 * a faint bottom shade over it, a tight neon glow outside. The fold curl is
 * cut in as a hairline from 20 px (it is the one inner line that survives).
 */
export function solidSvg(s) {
  const m = Math.max(1, Math.round(s * 0.06));
  const f = fit(s, m, true);
  const glow = 0.35 + 0.02 * s, kl = 0.5 + 0.009 * s, cut = Math.max(0.7, s * 0.028);
  const shapes = `<path d="${mapPath(MARK_PARTS.main, f.fn)} ${mapPath(MARK_COUNTER_HOLE, f.fn)}"/>` +
    `<path d="${mapPath(MARK_PARTS.rightLeg, f.fn)}"/>`;
  const cuts = s >= 20 ? `<path d="${mapPath(MARK_FOLD, f.fn)}"/>` : "";
  return (
    head(s) +
    `<defs>${defs("b", f, s, glow)}` +
    `<linearGradient id="bshade" gradientUnits="userSpaceOnUse" x1="0" y1="${r3(f.y0)}" x2="0" y2="${r3(f.y1)}">` +
    `<stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#1a1030" stop-opacity="0.12"/></linearGradient>` +
    `<mask id="bm" maskUnits="userSpaceOnUse" x="0" y="0" width="${s}" height="${s}"><rect width="${s}" height="${s}" fill="#fff"/>` +
    `<g fill="none" stroke="#000" stroke-width="${r3(cut)}" stroke-linecap="butt">${cuts}</g></mask></defs>` +
    `<g fill-rule="evenodd">` +
    `<g filter="url(#bg)" opacity="0.55" fill="url(#bn)" stroke="url(#bn)" stroke-width="${r3(kl * 2)}">${shapes}</g>` +
    `<g mask="url(#bm)">` +
    `<g fill="none" stroke="${TILE_FILL}" stroke-opacity="0.85" stroke-width="${r3(kl * 2)}" stroke-linejoin="round">${shapes}</g>` +
    `<g fill="url(#bn)">${shapes}</g>` +
    `<g fill="url(#bk)" opacity="0.7">${shapes}</g>` +
    `<g fill="url(#bshade)">${shapes}</g>` +
    `</g></g></svg>`
  );
}

/**
 * INK BED: the tile shrunk to the letter. The silhouette dilated by `dil` px
 * in the tile's ink (a touch lighter at the top, as the tile's bevel reads),
 * the SMALL outlines (outer outline, counter with its fold, right leg) in the
 * neon with the key light over them, a neon halo outside the ink.
 */
export function inkbedSvg(s) {
  const m = Math.max(1.2, s * 0.085);
  const f = fit(s, m);
  const dil = 0.55 + 0.02 * s, sw = 0.85 + 0.01 * s, glow = 0.5 + 0.02 * s;
  const sil = `<path d="${mapPath(MARK_PARTS.main, f.fn)} ${mapPath(MARK_COUNTER_HOLE, f.fn)}"/>` +
    `<path d="${mapPath(MARK_PARTS.rightLeg, f.fn)}"/>`;
  const lines = [MARK_PARTS.main, MARK_PARTS.counter, MARK_PARTS.rightLeg]
    .map((d) => `<path d="${mapPath(d, f.fn)}"/>`).join("");
  return (
    head(s) +
    `<defs>${defs("c", f, s, glow)}` +
    `<linearGradient id="cink" gradientUnits="userSpaceOnUse" x1="0" y1="${r3(f.y0)}" x2="0" y2="${r3(f.y1)}">` +
    `<stop offset="0" stop-color="#2c2742"/><stop offset="1" stop-color="${TILE_FILL}"/></linearGradient></defs>` +
    `<g filter="url(#cg)" opacity="0.7" fill="none" stroke="url(#cn)" stroke-width="${r3(sw * 2.4)}" stroke-linejoin="round">${lines}</g>` +
    `<g fill-rule="evenodd" fill="url(#cink)" stroke="url(#cink)" stroke-width="${r3(dil * 2)}" stroke-linejoin="round" opacity="0.96">${sil}</g>` +
    `<g fill="none" stroke-linejoin="round" stroke-linecap="round">` +
    `<g stroke="url(#cn)" stroke-width="${r3(sw)}">${lines}</g>` +
    `<g stroke="url(#ck)" stroke-width="${r3(sw * 0.55)}">${lines}</g></g></svg>`
  );
}

/** The tile-less small icon at `s` px: SOLID below SOLID_BELOW, else INK BED. */
export function smallIconSvg(s) {
  return s < SOLID_BELOW ? solidSvg(s) : inkbedSvg(s);
}
export const smallIconKind = (s) => (s < SOLID_BELOW ? "solid" : "inkbed");

// ---- rasterizing -----------------------------------------------------------

/** An SVG string with its root width / height set to n (viewBox units are
 *  unchanged, so it draws n px wide). No lighting filters: their normals are
 *  taken per device pixel and would change with the factor. */
function scaledSvg(svg, n) {
  const root = /^<svg([^>]*?) width="[^"]*" height="[^"]*"/;
  if (!root.test(svg)) throw new Error("small: svg root has no width / height");
  if (svg.includes("Lighting")) throw new Error("small: a lighting filter does not supersample");
  return svg.replace(root, `<svg$1 width="${n}" height="${n}"`);
}

/** Straight RGBA of an SVG drawn at n x n device px through a canvas. */
async function svgRgba(page, svg, n) {
  const b64 = await page.evaluate(async ({ svg, n }) => {
    const im = new Image();
    im.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    await im.decode();
    const c = document.createElement("canvas");
    c.width = n; c.height = n;
    const x = c.getContext("2d");
    x.drawImage(im, 0, 0, n, n);
    const d = x.getImageData(0, 0, n, n).data;
    let bin = "";
    for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode.apply(null, d.subarray(i, i + 0x8000));
    return btoa(bin);
  }, { svg, n });
  return { w: n, h: n, data: new Uint8Array(Buffer.from(b64, "base64")) };
}

/** Exact area average by an integer factor, alpha-weighted (premultiplied,
 *  the space DWM composites in); straight RGBA out. */
export function boxDown(img, f) {
  const W = img.w / f, H = img.h / f, out = new Uint8Array(W * H * 4), d = img.data;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) {
      const k = ((y * f + j) * img.w + x * f + i) * 4, al = d[k + 3];
      r += d[k] * al; g += d[k + 1] * al; b += d[k + 2] * al; a += al;
    }
    const o = (y * W + x) * 4;
    out[o + 3] = Math.round(a / (f * f));
    if (a) { out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a); }
  }
  return { w: W, h: H, data: out };
}

/**
 * An SVG string (root width = height = size) rasterized at `size` px: drawn
 * at size x SS, box-filtered down. Returns a PNG buffer.
 */
export async function rasterize(page, svg, size) {
  const big = await svgRgba(page, scaledSvg(svg, size * SS), size * SS);
  return encodePng(boxDown(big, SS));
}

// ---- PNG -------------------------------------------------------------------

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** RGBA8 straight-alpha PNG, no filter per row, deflate level 9. */
export function encodePng({ w, h, data }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    Buffer.from(data.buffer, data.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
