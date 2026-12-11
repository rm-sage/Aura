// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// The Stats panel's share image: the current period's summary (headline
// tiles, the time-over-time chart, the top titles) drawn on a canvas with an
// Aura watermark, returned as a PNG blob.
//
// TAINT: a canvas that has drawn a cross-origin image can no longer be
// exported. Posters are drawn ONLY when they are Aura's own loopback resize
// proxy (`http://127.0.0.1:11471/img`), which reflects the WebView's origin in
// Access-Control-Allow-Origin (img_proxy.rs; heroAmbient.ts reads the hero art
// the same way). They are fetched with `cache: "no-store"` (the <img>'s cached
// copy has no CORS header) and decoded by createImageBitmap; any other poster,
// or one that fails, is left out and its slot shows the type colour. The app
// icon is a bundled asset (same origin).
//
// Memory: every bitmap is closed and the canvas released (0 x 0) once the
// blob exists. Nothing is cached between shares.
// ---------------------------------------------------------------------------

import {
  STAT_TYPES, formatAxis, formatHours, niceAxisStep, deltaRatio,
  type PeriodStats, type StatType,
} from "./aggregate";
import { TYPE_COLORS, TYPE_LABELS, bucketLabel } from "./format";

const PROXY_PREFIX = "http://127.0.0.1:11471/img";
const W = 1200;
const PAD = 56;
const FONT = `"Inter", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif`;
const MONO = `"JetBrains Mono", "Cascadia Mono", Consolas, monospace`;

export interface ShareInput {
  stats: PeriodStats;
  periodLabel: string;
  typeLabel: string;
  rangeLabel: string;
  accentRgb: [number, number, number];
  iconUrl: string;
  /** The watermark's SMALL mark at 26 and 52 px (canvas scale 1 and 2): the
   *  FULL mark below 36 px runs its double strokes together. */
  watermarkIconUrls: readonly [string, string];
  /** Poster url per title key, already sized through the resize proxy. */
  posterUrl: (raw: string | null) => string | null;
}

async function loadBitmap(url: string, w: number, h: number): Promise<ImageBitmap | null> {
  try {
    const res = await fetch(url, { mode: "cors", cache: "no-store", credentials: "omit" });
    if (!res.ok) return null;
    const blob = await res.blob();
    return await createImageBitmap(blob, { resizeWidth: w, resizeHeight: h, resizeQuality: "high" });
  } catch {
    return null;
  }
}

async function loadIcon(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.roundRect(x, y, w, h, r);
}

function ellipsize(g: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (g.measureText(text).width <= maxW) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (g.measureText(text.slice(0, mid) + "...").width <= maxW) lo = mid; else hi = mid - 1;
  }
  return text.slice(0, lo).trimEnd() + "...";
}

/** The tile delta and its tone; "same" is neutral, as in the panel. */
function deltaText(
  cur: number,
  prev: number | null | undefined,
): { text: string; tone: "up" | "down" | "flat" } | null {
  const r = deltaRatio(cur, prev);
  if (r == null) return null;
  if (r === Infinity) return { text: "new", tone: "up" };
  const pct = Math.round(r * 100);
  if (pct === 0) return { text: "same", tone: "flat" };
  return { text: `${pct > 0 ? "+" : ""}${pct}%`, tone: pct > 0 ? "up" : "down" };
}

export async function renderShareImage(input: ShareInput): Promise<Blob> {
  const { stats, accentRgb } = input;
  const [ar, ag, ab] = accentRgb;
  const top = stats.top.slice(0, 5);
  const TOP_ROW = 76;
  // Header 160, two tile rows 224, gap 8, chart 320 + 40, top titles (heading
  // 40 + rows), then the watermark band.
  const H = 160 + 224 + 8 + 320 + 40 + (top.length > 0 ? 40 + top.length * TOP_ROW : 0) + 96;
  const scale = Math.min(2, Math.max(1, Math.round(window.devicePixelRatio || 1)));
  const canvas = document.createElement("canvas");
  canvas.width = W * scale;
  canvas.height = H * scale;
  const g = canvas.getContext("2d");
  if (!g) throw new Error("Canvas unavailable");
  g.scale(scale, scale);

  // Posters and icon first (in parallel), so drawing is one synchronous pass.
  const posterW = 44, posterH = 66;
  const [icon, mark, ...posters] = await Promise.all([
    loadIcon(input.iconUrl),
    loadIcon(input.watermarkIconUrls[scale >= 2 ? 1 : 0]),
    ...top.map((t) => {
      const u = input.posterUrl(t.poster);
      return u && u.startsWith(PROXY_PREFIX) ? loadBitmap(u, posterW * scale, posterH * scale) : Promise.resolve(null);
    }),
  ]);

  try {
    // Background: near-black with an accent glow top-left and a faint one
    // bottom-right.
    g.fillStyle = "#0b0d12";
    g.fillRect(0, 0, W, H);
    const glow = g.createRadialGradient(140, 40, 0, 140, 40, 820);
    glow.addColorStop(0, `rgba(${ar},${ag},${ab},0.30)`);
    glow.addColorStop(1, `rgba(${ar},${ag},${ab},0)`);
    g.fillStyle = glow;
    g.fillRect(0, 0, W, H);
    const glow2 = g.createRadialGradient(W, H, 0, W, H, 700);
    glow2.addColorStop(0, `rgba(${ar},${ag},${ab},0.12)`);
    glow2.addColorStop(1, `rgba(${ar},${ag},${ab},0)`);
    g.fillStyle = glow2;
    g.fillRect(0, 0, W, H);

    // Header.
    let y = PAD;
    if (icon) g.drawImage(icon, PAD, y, 56, 56);
    g.fillStyle = "#fff";
    g.font = `600 34px ${FONT}`;
    g.textBaseline = "top";
    g.fillText("My watch stats", PAD + (icon ? 76 : 0), y + 1);
    g.fillStyle = "rgba(255,255,255,0.65)";
    g.font = `400 18px ${FONT}`;
    const sub = [input.periodLabel, input.typeLabel !== "All" ? input.typeLabel : null, input.rangeLabel]
      .filter(Boolean).join("  |  ");
    g.fillText(sub, PAD + (icon ? 76 : 0), y + 40);
    y += 56 + 48;

    // Headline tiles: 4 + 3.
    const s = stats.summary, p = stats.prevSummary;
    const tiles: { label: string; value: string; cur: number; prev: number | null | undefined }[] = [
      { label: "Time watched", value: formatHours(s.secs), cur: s.secs, prev: p?.secs },
      { label: "Episodes", value: s.episodes.toLocaleString(), cur: s.episodes, prev: p?.episodes },
      { label: "Movies", value: s.movies.toLocaleString(), cur: s.movies, prev: p?.movies },
      { label: "Titles", value: s.titles.toLocaleString(), cur: s.titles, prev: p?.titles },
      { label: "Active days", value: s.activeDays.toLocaleString(), cur: s.activeDays, prev: p?.activeDays },
      { label: "Longest streak", value: `${s.longestStreak} day${s.longestStreak === 1 ? "" : "s"}`, cur: s.longestStreak, prev: p?.longestStreak },
      { label: "Per active day", value: formatHours(s.avgPerActiveDay), cur: s.avgPerActiveDay, prev: p?.avgPerActiveDay },
    ];
    const gap = 16;
    for (let row = 0; row < 2; row++) {
      const rowTiles = row === 0 ? tiles.slice(0, 4) : tiles.slice(4);
      const tw = (W - PAD * 2 - gap * 3) / 4;
      rowTiles.forEach((t, i) => {
        const x = PAD + i * (tw + gap);
        roundRect(g, x, y, tw, 96, 16);
        g.fillStyle = "rgba(255,255,255,0.05)";
        g.fill();
        g.strokeStyle = "rgba(255,255,255,0.09)";
        g.lineWidth = 1;
        g.stroke();
        g.fillStyle = "rgba(255,255,255,0.62)";
        g.font = `500 15px ${FONT}`;
        g.fillText(t.label, x + 18, y + 16);
        g.fillStyle = "#fff";
        g.font = `600 30px ${FONT}`;
        g.fillText(t.value, x + 18, y + 42);
        const d = deltaText(t.cur, t.prev);
        if (d) {
          g.font = `500 14px ${FONT}`;
          g.fillStyle = d.tone === "flat" ? "rgba(255,255,255,0.55)"
            : d.tone === "up" ? "rgb(134 239 172)" : "rgb(253 164 175)";
          const tw2 = g.measureText(d.text).width;
          g.fillText(d.text, x + tw - 18 - tw2, y + 20);
        }
      });
      y += 96 + gap;
    }
    y += 8;

    // Chart card.
    const chartH = 320;
    roundRect(g, PAD, y, W - PAD * 2, chartH, 18);
    g.fillStyle = "rgba(255,255,255,0.04)";
    g.fill();
    g.strokeStyle = "rgba(255,255,255,0.08)";
    g.stroke();
    g.fillStyle = "rgba(255,255,255,0.85)";
    g.font = `600 17px ${FONT}`;
    g.fillText("Time watched", PAD + 22, y + 18);
    // Legend.
    let lx = W - PAD - 22;
    g.font = `500 14px ${FONT}`;
    for (const t of [...STAT_TYPES].reverse()) {
      if (stats.byType[t] <= 0) continue;
      const label = TYPE_LABELS[t];
      const w = g.measureText(label).width;
      lx -= w;
      g.fillStyle = "rgba(255,255,255,0.7)";
      g.fillText(label, lx, y + 20);
      lx -= 16;
      g.fillStyle = TYPE_COLORS[t];
      roundRect(g, lx, y + 22, 10, 10, 3);
      g.fill();
      lx -= 18;
    }
    const plotX = PAD + 64, plotY = y + 58, plotW = W - PAD * 2 - 64 - 22, plotH = chartH - 58 - 48;
    const buckets = stats.buckets;
    const max = Math.max(1, ...buckets.map((b) => b.total));
    const step = niceAxisStep(max);
    const top2 = Math.max(step, Math.ceil(max / step) * step);
    g.font = `400 13px ${MONO}`;
    for (let v = 0; v <= top2 + 1; v += step) {
      const gy = plotY + plotH - (v / top2) * plotH;
      g.strokeStyle = "rgba(255,255,255,0.08)";
      g.beginPath();
      g.moveTo(plotX, Math.round(gy) + 0.5);
      g.lineTo(plotX + plotW, Math.round(gy) + 0.5);
      g.stroke();
      g.fillStyle = "rgba(255,255,255,0.55)";
      const t = formatAxis(v);
      g.fillText(t, plotX - 12 - g.measureText(t).width, gy - 8);
    }
    const n = Math.max(1, buckets.length);
    const slot = plotW / n;
    const bw = Math.max(2, Math.min(48, slot * 0.68));
    const labelEvery = Math.max(1, Math.ceil((n * 64) / plotW));
    buckets.forEach((b, i) => {
      const bx = plotX + i * slot + (slot - bw) / 2;
      let base = plotY + plotH;
      const types: StatType[] = ["anime", "series", "movie", "other"];
      const parts = types.filter((t) => b.secs[t] > 0);
      parts.forEach((t, k) => {
        const h = (b.secs[t] / top2) * plotH;
        g.fillStyle = TYPE_COLORS[t];
        const r = k === parts.length - 1 ? Math.min(4, bw / 2, h) : 0;
        g.beginPath();
        g.roundRect(bx, base - h, bw, h, [r, r, 0, 0]);
        g.fill();
        base -= h;
      });
      if (i % labelEvery === 0 || i === n - 1) {
        if (i !== n - 1 && n - 1 - i < labelEvery) return;
        g.fillStyle = "rgba(255,255,255,0.55)";
        g.font = `400 13px ${FONT}`;
        const l = bucketLabel(b, stats.range.granularity, buckets.length);
        const lw = g.measureText(l).width;
        g.fillText(l, Math.max(plotX, Math.min(plotX + plotW - lw, bx + bw / 2 - lw / 2)), plotY + plotH + 12);
      }
    });
    y += chartH + 40;

    // Top titles.
    if (top.length > 0) {
      g.fillStyle = "rgba(255,255,255,0.85)";
      g.font = `600 17px ${FONT}`;
      g.fillText("Top titles", PAD, y);
      y += 40;
      const maxSecs = Math.max(1, top[0].secs);
      top.forEach((t, i) => {
        const ry = y + i * TOP_ROW;
        g.fillStyle = "rgba(255,255,255,0.45)";
        g.font = `600 18px ${MONO}`;
        g.fillText(String(i + 1), PAD, ry + 22);
        const px = PAD + 34;
        roundRect(g, px, ry, posterW, posterH, 6);
        const bmp = posters[i] as ImageBitmap | null;
        if (bmp) {
          g.save();
          g.clip();
          g.drawImage(bmp, px, ry, posterW, posterH);
          g.restore();
        } else {
          g.fillStyle = TYPE_COLORS[t.type];
          g.globalAlpha = 0.35;
          g.fill();
          g.globalAlpha = 1;
        }
        const tx = px + posterW + 18;
        const right = W - PAD;
        g.font = `600 17px ${FONT}`;
        const timeText = formatHours(t.secs);
        const timeW = g.measureText(timeText).width;
        g.fillStyle = "#fff";
        g.fillText(ellipsize(g, t.name, right - tx - timeW - 24), tx, ry + 6);
        g.fillText(timeText, right - timeW, ry + 6);
        g.fillStyle = "rgba(255,255,255,0.58)";
        g.font = `400 14px ${FONT}`;
        const meta = t.episodes > 0
          ? `${t.episodes} episode${t.episodes === 1 ? "" : "s"}`
          : `${t.plays} play${t.plays === 1 ? "" : "s"}`;
        g.fillText(`${TYPE_LABELS[t.type]}  |  ${meta}`, tx, ry + 30);
        const barW = right - tx;
        roundRect(g, tx, ry + 54, barW, 5, 3);
        g.fillStyle = "rgba(255,255,255,0.07)";
        g.fill();
        roundRect(g, tx, ry + 54, Math.max(5, barW * (t.secs / maxSecs)), 5, 3);
        g.fillStyle = TYPE_COLORS[t.type];
        g.fill();
      });
      y += top.length * TOP_ROW;
    }

    // Watermark.
    const wy = H - 56;
    g.strokeStyle = "rgba(255,255,255,0.08)";
    g.beginPath();
    g.moveTo(PAD, wy - 16.5);
    g.lineTo(W - PAD, wy - 16.5);
    g.stroke();
    g.font = `600 18px ${FONT}`;
    const brand = "Aura";
    const bw2 = g.measureText(brand).width;
    const bx = W - PAD - bw2;
    if (mark) {
      g.globalAlpha = 0.9;
      g.drawImage(mark, bx - 34, wy - 3, 26, 26);
      g.globalAlpha = 1;
    }
    g.fillStyle = "rgba(255,255,255,0.88)";
    g.fillText(brand, bx, wy);
    g.fillStyle = "rgba(255,255,255,0.5)";
    g.font = `400 14px ${FONT}`;
    g.fillText("Tracked with Aura", PAD, wy + 3);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Encoding failed"))), "image/png");
    });
  } finally {
    for (const b of posters) (b as ImageBitmap | null)?.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}
