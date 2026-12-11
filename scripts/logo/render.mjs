// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Renders the static logo (src/brand/auraMark.ts markSvg) and the tile-less
// small icon (scripts/logo/small.mjs) into the app icon set and the in-app
// raster copy.
//
//   node --experimental-strip-types scripts/logo/render.mjs [scratchDir]
//
// What it writes:
//   - a 1024 px master (FULL, tile, bevel at the fixed key) into scratchDir
//     (default: the OS temp dir), then `pnpm tauri icon <master>` regenerates
//     src-tauri/icons/* (png sizes, Square*Logo, StoreLogo, icns, android, ios):
//     the large brand, always with the tile
//   - src-tauri/icons/icon.ico, assembled here and written over the one tauri
//     made: the TILE-LESS small icon (small.mjs: SOLID at 16 and 20, INK BED
//     from 24) at every frame from 16 to 48 px, and the tile (FULL) at 64 and
//     256. 32 comes FIRST: tauri-codegen takes the ico's first entry as the
//     default window icon, as `tauri icon` itself orders it. The frames cover
//     the sizes Windows asks for at 100 to 200 % (tray / small icon 16 20 24
//     28 32, taskbar 24 30 36 48, icon 32 40 48), so nothing is rescaled by
//     the shell; src-tauri/src/win32.rs embeds this file and hands the tray
//     and the window the frame for the current DPI.
//   - every top-level src-tauri/icons PNG under 96 px, re-rendered at its own
//     size (SMALL below 36, with the tile, a 1x render as the tile was tuned)
//     instead of tauri's downsample of the master
//   - src/assets/aura-icon.png: 128 px, FULL, tile (the Stats share card's
//     56 px header mark)
//   - src/assets/aura-icon-small-26.png and -52.png: SMALL, tile, as the
//     in-app mark draws it (the share card's 26 px watermark at canvas scale 1
//     and 2: a FULL raster shrunk to 26 px runs its double strokes together)
//   - contact.png in scratchDir: every icon size at 1:1 and magnified, on a
//     dark and a light ground
//
// Every tile-less frame is drawn at 16x and box-filtered (small.mjs
// rasterize), never a 1x screenshot (a staircase on every diagonal). The
// script asserts the ico's frame list and order, that each tile-less frame is
// byte-for-byte the small.mjs render with clear corners, and that 64 and 256
// keep the tile. Headless Chromium through playwright-core with the installed
// Edge (AURA_BROWSER = a Chrome / Edge executable path to use another).
// Nothing here touches the network.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { chromium } from "playwright-core";
import { markSvg } from "../../src/brand/auraMark.ts";
import { TILELESS_SIZES, rasterize, smallIconKind, smallIconSvg } from "./small.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const iconsDir = path.join(root, "src-tauri", "icons");
const outDir = process.argv[2] ?? path.join(os.tmpdir(), "aura-logo");
fs.mkdirSync(outDir, { recursive: true });

/** Below this the SMALL variant draws (AuraLogo's FULL_MIN). */
const FULL_MIN = 36;
const variantAt = (size) => (size < FULL_MIN ? "small" : "full");

/** The Stats share card's watermark (26 css px) at canvas scale 1 and 2. */
const WATERMARK_SIZES = [26, 52];

/** The ico frames, in directory order (32 first: see the header). Tile-less
 *  up to 48 (small.mjs), the tile at 64 and 256. */
const TILE_ICO_SIZES = [64, 256];
const ICO_SIZES = [32, ...TILELESS_SIZES.filter((s) => s !== 32), ...TILE_ICO_SIZES];

const browser = await chromium.launch(
  process.env.AURA_BROWSER ? { executablePath: process.env.AURA_BROWSER } : { channel: "msedge" },
);
const page = await browser.newPage({ deviceScaleFactor: 1 });

/** Below this an icon frame is tuned for its size: a 1 px floor on the
 *  outline and the tile border (the 20 unit border is 0.3 px at 16), and a
 *  fainter bloom (a full one floods the outline at 16 to 32 px and greys the
 *  48 / 64 ones). Picked off a side-by-side of five tunings at 16 to 64 px. */
const TUNED_BELOW = 96;
const tuning = (size) =>
  size < TUNED_BELOW ? { bloom: 0.2, minStrokePx: 1, minBorderPx: 1 } : {};

/** markSvg with the tile at `size` px, tuned for its size. */
const tileSvg = (size, variant = variantAt(size)) =>
  markSvg({ variant, tile: true, size, idPrefix: "ic", ...tuning(size) });

/** One PNG of the tile mark at `size` px, transparent outside the tile: an
 *  element screenshot, as the tile renders were tuned (a 16x box filter
 *  dims the bevel's highlight on the 1 px tile border, and these are the
 *  large brand, not the small icon). */
const render = (size, variant = variantAt(size)) => screenshot(tileSvg(size, variant), size);

/** The tile-less small icon at `size` px (small.mjs). */
const renderSmall = async (size) => checked(await rasterize(page, smallIconSvg(size), size), size);

/** An SVG string as a 1x element screenshot (omitBackground). */
async function screenshot(svg, size) {
  await page.setViewportSize({ width: Math.max(size, 64), height: Math.max(size, 64) });
  await page.setContent(
    `<!doctype html><html><body style="margin:0;background:transparent">` +
      `<div id="m" style="width:${size}px;height:${size}px;line-height:0">${svg}</div></body></html>`,
  );
  return checked(await page.locator("#m").screenshot({ omitBackground: true }), size);
}

function checked(buf, size) {
  assert.equal(pngSize(buf), size, `render at ${size} came back ${pngSize(buf)} px`);
  return buf;
}

/** Alpha of the pixel (x, y) of an RGBA8 PNG (small.mjs encodePng's shape:
 *  filter 0 on every row, so the inflated rows are the pixels). */
function alphaAt(png, x, y) {
  const w = pngSize(png);
  assert.equal(png[24], 8, "8-bit PNG");
  assert.equal(png[25], 6, "RGBA PNG");
  const idat = [];
  for (let o = 8; o < png.length; ) {
    const len = png.readUInt32BE(o), type = png.toString("ascii", o + 4, o + 8);
    if (type === "IDAT") idat.push(png.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const row = y * (w * 4 + 1);
  assert.equal(raw[row], 0, "unfiltered row");
  return raw[row + 1 + x * 4 + 3];
}

/** Width of a PNG (IHDR), checked square. */
function pngSize(buf) {
  assert.equal(buf.subarray(0, 4).toString("hex"), "89504e47", "not a PNG");
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  assert.equal(w, h, "PNG not square");
  return w;
}

/** A multi-image .ico of PNG entries (Vista and up read PNG frames at any size). */
function buildIco(frames) {
  const head = Buffer.alloc(6 + 16 * frames.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(frames.length, 4);
  let off = head.length;
  frames.forEach(({ size, png }, i) => {
    const o = 6 + 16 * i;
    head[o] = size >= 256 ? 0 : size;
    head[o + 1] = size >= 256 ? 0 : size;
    head[o + 2] = 0; // palette
    head[o + 3] = 0;
    head.writeUInt16LE(1, o + 4); // planes
    head.writeUInt16LE(32, o + 6); // bpp
    head.writeUInt32LE(png.length, o + 8);
    head.writeUInt32LE(off, o + 12);
    off += png.length;
  });
  return Buffer.concat([head, ...frames.map((f) => f.png)]);
}

/** An icns file's entries (type + bytes), sorted, as one comparable string. */
function icnsChunks(buf) {
  const out = [];
  for (let o = 8; o + 8 <= buf.length; ) {
    const n = buf.readUInt32BE(o + 4);
    if (n < 8) break;
    out.push(buf.toString("ascii", o, o + 4) + buf.subarray(o + 8, o + n).toString("base64"));
    o += n;
  }
  return out.sort().join("|");
}

/** The ico directory: [{ size, png }] in file order. */
function readIco(buf) {
  assert.equal(buf.readUInt16LE(2), 1, "not an icon file");
  const n = buf.readUInt16LE(4);
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = 6 + 16 * i;
    const size = buf[o] || 256;
    assert.equal(buf[o + 1] || 256, size, "ico frame not square");
    const len = buf.readUInt32LE(o + 8), at = buf.readUInt32LE(o + 12);
    const png = buf.subarray(at, at + len);
    assert.equal(pngSize(png), size, `ico frame ${size} holds a ${pngSize(png)} px image`);
    out.push({ size, png });
  }
  return out;
}

try {
  // ---- master + tauri's set ------------------------------------------------
  const master = path.join(outDir, "aura-master-1024.png");
  fs.writeFileSync(master, await render(1024, "full"));
  console.log(`render: master ${master}`);
  // The tauri CLI's own entry under this node (no shell: the paths are passed
  // as arguments, never concatenated into a command line).
  const icnsFile = path.join(iconsDir, "icon.icns");
  const icnsBefore = fs.existsSync(icnsFile) ? fs.readFileSync(icnsFile) : null;
  execFileSync(
    process.execPath,
    [path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"), "icon", master, "--output", iconsDir],
    { cwd: root, stdio: "inherit" },
  );
  // `tauri icon` writes the icns entries in hash-map order, so an unchanged
  // master still rewrites the file. Same entries: keep the old bytes.
  if (icnsBefore && icnsChunks(icnsBefore) === icnsChunks(fs.readFileSync(icnsFile))) {
    fs.writeFileSync(icnsFile, icnsBefore);
  }

  // ---- the assembled ico ---------------------------------------------------
  const frames = [];
  for (const size of ICO_SIZES) {
    frames.push({ size, png: TILE_ICO_SIZES.includes(size) ? await render(size, "full") : await renderSmall(size) });
  }
  const ico = buildIco(frames);
  fs.writeFileSync(path.join(iconsDir, "icon.ico"), ico);

  const back = readIco(fs.readFileSync(path.join(iconsDir, "icon.ico")));
  assert.deepEqual(back.map((f) => f.size), ICO_SIZES, "ico frame list and order");
  assert.equal(back[0].size, 32, "the 32 px frame must be first (tauri's default window icon)");
  for (const size of TILELESS_SIZES) {
    const got = back.find((f) => f.size === size).png;
    assert.ok(Buffer.compare(got, await renderSmall(size)) === 0, `ico ${size} px is not the small.mjs render`);
    // A tile's border runs down both sides; the A is clear of them at
    // mid-height (only the glow's faint tail may reach).
    for (const x of [0, size - 1]) {
      assert.ok(alphaAt(got, x, size >> 1) < 32, `ico ${size} px has ink at its side (a tile?)`);
    }
  }
  for (const size of TILE_ICO_SIZES) {
    const got = back.find((f) => f.size === size).png;
    assert.ok(Buffer.compare(got, await render(size, "full")) === 0, `ico ${size} px is not the tile render`);
  }
  console.log(`render: icon.ico frames ${back.map((f) => `${f.size}${TILE_ICO_SIZES.includes(f.size) ? "t" : smallIconKind(f.size)[0]}`).join(" ")} (${ico.length} bytes)`);

  // ---- small pngs tauri downsampled from the master --------------------------
  // Every top-level PNG under TUNED_BELOW (32x32, 64x64, Square30/44/71/89,
  // StoreLogo) is re-rendered at its own size: a downsampled 1024 master
  // thins the outline to a grey wash there. SMALL below FULL_MIN, as the ico.
  const rerendered = [];
  for (const name of fs.readdirSync(iconsDir).filter((n) => n.endsWith(".png"))) {
    const file = path.join(iconsDir, name);
    const size = pngSize(fs.readFileSync(file));
    if (size >= TUNED_BELOW) continue;
    fs.writeFileSync(file, await render(size));
    rerendered.push(`${name} (${variantAt(size)})`);
  }
  console.log(`render: re-rendered ${rerendered.join(", ")}`);

  // ---- in-app raster -------------------------------------------------------
  fs.writeFileSync(path.join(root, "src", "assets", "aura-icon.png"), await render(128, "full"));
  console.log("render: src/assets/aura-icon.png (128, full)");
  // The watermark keeps the in-app SMALL mark with its tile: it sits on the
  // share card's own dark ground beside in-app marks, never on a taskbar.
  for (const size of WATERMARK_SIZES) {
    fs.writeFileSync(path.join(root, "src", "assets", `aura-icon-small-${size}.png`), await render(size, "small"));
  }
  console.log(`render: src/assets/aura-icon-small-{${WATERMARK_SIZES.join(",")}}.png (small)`);

  // ---- contact sheet -------------------------------------------------------
  const sheet = [
    ...back.map((f) => ({ label: `ico ${f.size} ${TILE_ICO_SIZES.includes(f.size) ? "tile" : smallIconKind(f.size)}`, png: f.png, size: f.size })),
    ...["32x32.png", "64x64.png", "128x128.png", "128x128@2x.png", "Square30x30Logo.png", "Square44x44Logo.png", "StoreLogo.png", "icon.png"]
      .map((n) => ({ label: n, png: fs.readFileSync(path.join(iconsDir, n)) }))
      .map((f) => ({ ...f, size: pngSize(f.png) })),
    { label: "aura-icon.png", png: fs.readFileSync(path.join(root, "src", "assets", "aura-icon.png")), size: 128 },
    ...WATERMARK_SIZES.map((size) => ({
      label: `aura-icon-small-${size}.png`,
      png: fs.readFileSync(path.join(root, "src", "assets", `aura-icon-small-${size}.png`)),
      size,
    })),
  ];
  const cell = (f, bg) => {
    const src = `data:image/png;base64,${f.png.toString("base64")}`;
    const zoom = f.size <= 64 ? Math.floor(128 / f.size) : 0;
    return (
      `<div class="c" style="background:${bg}"><div class="l">${f.label}</div>` +
      `<img src="${src}" width="${Math.min(f.size, 256)}" height="${Math.min(f.size, 256)}">` +
      (zoom > 1
        ? `<img src="${src}" width="${f.size * zoom}" height="${f.size * zoom}" style="image-rendering:pixelated;margin-left:12px">`
        : "") +
      `</div>`
    );
  };
  const html =
    `<!doctype html><html><head><style>body{margin:0;font:12px system-ui;background:#111}` +
    `.row{display:flex;flex-wrap:wrap;gap:8px;padding:8px}.c{padding:10px;border-radius:6px;display:flex;align-items:flex-end;gap:4px;flex-direction:row;position:relative;padding-top:26px}` +
    `.l{position:absolute;top:6px;left:10px;color:#888}</style></head><body>` +
    `<div class="row">${sheet.map((f) => cell(f, "#1b1b1f")).join("")}</div>` +
    `<div class="row">${sheet.map((f) => cell(f, "#f2f2f5")).join("")}</div>` +
    `</body></html>`;
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.setContent(html);
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  const contact = path.join(outDir, "contact.png");
  await page.screenshot({ path: contact, fullPage: true });
  console.log(`render: contact sheet ${contact}`);
} finally {
  await browser.close();
}
