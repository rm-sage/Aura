// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Compares the vector mark (src/brand/auraMark.ts) with the 1024 px neon
// master it was measured from.
//
//   node --experimental-strip-types scripts/logo/overlay.mjs <master.png> [outDir]
//
// Renders markSvg({ variant: "full", tile: true, size: 1024, bevel: false }) in headless
// Chromium (playwright-core with the installed Edge; set AURA_BROWSER to a
// Chrome / Edge executable path to use another), thresholds both images to a
// stroke mask (max channel >= 170: the bright neon cores, not the glow) and
// prints the IoU. Pass bar: IoU >= 0.80. Writes overlay.png to outDir (default:
// the OS temp dir): master | render | diff (white both, magenta master only,
// green render only). Nothing here touches the network.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { markSvg } from "../../src/brand/auraMark.ts";

const PASS_IOU = 0.8;
const THRESHOLD = 170;

const [master, outArg] = process.argv.slice(2);
if (!master || !fs.existsSync(master)) {
  console.error("usage: node --experimental-strip-types scripts/logo/overlay.mjs <master.png> [outDir]");
  process.exit(2);
}
const outDir = outArg ?? path.join(os.tmpdir(), "aura-logo");
fs.mkdirSync(outDir, { recursive: true });

// The geometry check: no bevel (its shading moves the stroke-mask threshold,
// not the outline).
const svg = markSvg({ variant: "full", tile: true, size: 1024, idPrefix: "ov", bevel: false });
const masterB64 = fs.readFileSync(master).toString("base64");

const browser = await chromium.launch(
  process.env.AURA_BROWSER ? { executablePath: process.env.AURA_BROWSER } : { channel: "msedge" },
);
try {
  const page = await browser.newPage();
  const res = await page.evaluate(async ({ masterB64, svg, threshold }) => {
    const load = async (src) => { const im = new Image(); im.src = src; await im.decode(); return im; };
    const pixels = (im) => {
      const c = document.createElement("canvas");
      c.width = 1024; c.height = 1024;
      const x = c.getContext("2d");
      x.drawImage(im, 0, 0, 1024, 1024);
      return x.getImageData(0, 0, 1024, 1024).data;
    };
    const a = pixels(await load(`data:image/png;base64,${masterB64}`));
    const svgIm = await load(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
    const b = pixels(svgIm);
    const on = (d, i) => Math.max(d[i], d[i + 1], d[i + 2]) >= threshold && d[i + 3] > 0;

    const N = 1024 * 1024;
    let inter = 0, uni = 0;
    const out = document.createElement("canvas");
    out.width = 3072; out.height = 1024;
    const ox = out.getContext("2d");
    ox.drawImage(await load(`data:image/png;base64,${masterB64}`), 0, 0, 1024, 1024);
    ox.drawImage(svgIm, 1024, 0, 1024, 1024);
    const diff = ox.createImageData(1024, 1024);
    for (let p = 0; p < N; p++) {
      const i = p * 4;
      const ma = on(a, i), mb = on(b, i);
      if (ma && mb) inter++;
      if (ma || mb) uni++;
      const [r, g, bl] = ma && mb ? [255, 255, 255] : ma ? [255, 0, 200] : mb ? [0, 230, 90] : [0, 0, 0];
      diff.data[i] = r; diff.data[i + 1] = g; diff.data[i + 2] = bl; diff.data[i + 3] = 255;
    }
    ox.putImageData(diff, 2048, 0);
    return { inter, uni, png: out.toDataURL("image/png") };
  }, { masterB64, svg, threshold: THRESHOLD });

  const iou = res.uni ? res.inter / res.uni : 0;
  const file = path.join(outDir, "overlay.png");
  fs.writeFileSync(file, Buffer.from(res.png.split(",")[1], "base64"));
  console.log(`stroke-mask IoU ${iou.toFixed(4)} (pass >= ${PASS_IOU}); overlay: ${file}`);
  if (iou < PASS_IOU) process.exitCode = 1;
} finally {
  await browser.close();
}
