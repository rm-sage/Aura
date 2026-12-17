#!/usr/bin/env node
// Screenshot capture for Aura's README and release notes.
//
// Attaches to the RUNNING dev app over the Chrome DevTools Protocol (a debug
// build started with AURA_CDP_PORT set; see README.md), drives the real,
// signed-in UI through read-only navigation, and grabs the native window with
// grab-window.ps1 (PrintWindow, so the mpv video layer under the webview is
// in the picture, which a CDP page screenshot can never show).
//
//   node scripts/screenshots/capture.mjs                      README shots (no playback)
//   node scripts/screenshots/capture.mjs --playback           ... plus the playback shots
//   node scripts/screenshots/capture.mjs --only home,detail
//   node scripts/screenshots/capture.mjs --only hover-card --release v2.4.2
//   node scripts/screenshots/capture.mjs --list
//
// Options:
//   --port N           CDP port (default 9333, or AURA_CDP_PORT)
//   --only a,b         run these shots (feature shots run only when named)
//   --release vX.Y.Z   write to docs/release-notes/img/vX.Y.Z/ instead of docs/screenshots/
//   --playback         allow playback shots (README "Playback shots" rules)
//   --play-budget S    unpaused seconds allowed for the playback session (default 75, max 90)
//   --set key=value    shot inputs: detail, arcs, anime (search queries), play (History
//                      title filter), playKind (series | movie | any)
//   --method M         auto | print | screen (grab-window.ps1 -Method)
//   --pid N / --hwnd H pick the window when the title search is ambiguous
//   --render R         auto (default): non-playback shots render through CDP at
//                      --scale x a --viewport CSS layout, playback shots grab the
//                      window (only it holds the video); cdp | window force one.
//                      A whole-window shot (no crop) is always saved at 1920x1080
//   --viewport WxH     CSS layout size for CDP renders (default 1600x900)
//   --scale N          device pixels per CSS px for CDP renders (default 2)
//   --format F         webp (default) or png for CDP renders; webp is saved at
//                      --quality (default 92): a 2x PNG of a full window is ~6 MB
//   --quality Q        WebP quality for CDP renders, 50..100 (default 92)
//   --list             print the shot table and exit

import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { shots } from "./shots.mjs";
import { makeHelpers, SkipShot, PLAY_BUDGET_MAX_S } from "./helpers.mjs";

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const GRAB = path.join(HERE, "grab-window.ps1");
const REPO_RAW = "https://raw.githubusercontent.com/rm-sage/Aura";
const RELEASE_MAX_W = 1600;
// CDP renders for release notes: Aura's changelog panel and GitHub's notes
// column are under 1000 CSS px wide, so 2000 px keeps a full 2x on any crop
// that fits them and bounds what the in-app lightbox has to decode.
const RELEASE_CDP_MAX_W = 2000;
// A shot of the whole window (no crop) is a 1920x1080 image, everywhere: on an
// ultrawide or 4K layout the text is too small to read on GitHub and in the
// changelog. CDP renders keep the 1600x900 CSS layout (16:9, so the same shape
// with slightly larger text); window grabs size the window to it first.
const FULL_W = 1920;
const FULL_H = 1080;

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const a = { port: Number(process.env.AURA_CDP_PORT) || 9333, only: null, release: null, playback: false,
    list: false, set: {}, method: "auto", pid: null, hwnd: null, playBudget: 75,
    render: "auto", vw: 1600, vh: 900, scale: 2, format: "webp", quality: 92 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => {
      const x = argv[++i];
      if (x === undefined) fail(`${k} needs a value`);
      return x;
    };
    switch (k) {
      case "--port": a.port = Number(v()); break;
      case "--only": a.only = v().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--release": a.release = v(); break;
      case "--playback": a.playback = true; break;
      case "--play-budget": a.playBudget = Number(v()); break;
      case "--list": a.list = true; break;
      case "--method": a.method = v(); break;
      case "--pid": a.pid = Number(v()); break;
      case "--hwnd": a.hwnd = v(); break;
      case "--render": a.render = v(); break;
      case "--scale": a.scale = Number(v()); break;
      case "--format": a.format = v(); break;
      case "--quality": a.quality = Number(v()); break;
      case "--viewport": {
        const m = /^(\d+)x(\d+)$/.exec(v());
        if (!m) fail("--viewport expects WxH, e.g. 1600x900");
        a.vw = Number(m[1]); a.vh = Number(m[2]);
        break;
      }
      case "--set": {
        const kv = v();
        const eq = kv.indexOf("=");
        if (eq <= 0) fail(`--set expects key=value, got "${kv}"`);
        a.set[kv.slice(0, eq)] = kv.slice(eq + 1);
        break;
      }
      case "-h": case "--help":
        console.log("See scripts/screenshots/README.md");
        process.exit(0);
      default: fail(`unknown argument ${k}`);
    }
  }
  if (!Number.isInteger(a.port) || a.port < 1024 || a.port > 65535) fail("--port must be 1024..65535");
  if (a.release && !/^v\d+\.\d+\.\d+$/.test(a.release)) fail("--release must look like v2.4.2");
  if (!["auto", "print", "screen"].includes(a.method)) fail("--method is auto, print or screen");
  if (!["auto", "cdp", "window"].includes(a.render)) fail("--render is auto, cdp or window");
  if (!(a.scale >= 1 && a.scale <= 3)) fail("--scale must be 1..3");
  if (!["webp", "png"].includes(a.format)) fail("--format is webp or png");
  if (!(Number.isInteger(a.quality) && a.quality >= 50 && a.quality <= 100)) fail("--quality must be 50..100");
  if (a.vw < 800 || a.vh < 500 || a.vw > 3840 || a.vh > 2160) fail("--viewport must be within 800x500..3840x2160");
  if (!(a.playBudget > 0) || a.playBudget > PLAY_BUDGET_MAX_S) fail(`--play-budget must be over 0 and at most ${PLAY_BUDGET_MAX_S} (used exactly as given)`);
  return a;
}

function fail(msg) {
  console.error(`capture: ${msg}`);
  process.exit(2);
}

const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

// ---------------------------------------------------------------------------
// Window grab (grab-window.ps1)
// ---------------------------------------------------------------------------

async function grab(args, extra) {
  const ps = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", GRAB];
  if (args.hwnd) ps.push("-Hwnd", String(args.hwnd));
  else if (args.pid) ps.push("-ProcessId", String(args.pid));
  ps.push(...extra);
  const { stdout, stderr } = await run("powershell.exe", ps, { windowsHide: true, maxBuffer: 1 << 20 });
  if (stderr.trim()) log(`grab-window: ${stderr.trim()}`);
  const line = stdout.trim().split(/\r?\n/).pop();
  return JSON.parse(line);
}

/** Map a CSS-px rect (or the whole viewport) to a crop in window-bitmap
 *  pixels. The webview fills the client area of Aura's undecorated window, so
 *  bitmap = client origin + css * devicePixelRatio; the scale is checked
 *  against the real client width rather than trusted. */
async function cropFor(page, args, selectors, padCss) {
  const geo = await grab(args, ["-InfoOnly"]);
  const m = await page.evaluate((sels) => {
    const out = { iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, rect: null, missing: null };
    if (!sels) return out;
    let u = null;
    for (const s of sels) {
      const el = [...document.querySelectorAll(s)].find((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (!el) { out.missing = s; return out; }
      const r = el.getBoundingClientRect();
      u = u
        ? { l: Math.min(u.l, r.left), t: Math.min(u.t, r.top), r: Math.max(u.r, r.right), b: Math.max(u.b, r.bottom) }
        : { l: r.left, t: r.top, r: r.right, b: r.bottom };
    }
    out.rect = u;
    return out;
  }, selectors);
  if (m.missing) throw new SkipShot(`crop target not on screen: ${m.missing}`);

  let scale = m.dpr;
  if (Math.abs(m.iw * m.dpr - geo.clientW) > 2) {
    scale = geo.clientW / m.iw;
    log(`note: innerWidth*dpr (${(m.iw * m.dpr).toFixed(0)}) != client width ${geo.clientW}; using scale ${scale.toFixed(3)}`);
  }
  if (Math.abs(m.ih * scale - geo.clientH) > 2) {
    log(`note: the webview is ${(m.ih * scale).toFixed(0)} px tall in a ${geo.clientH} px client area; assuming top-aligned`);
  }
  const cl = geo.clientX, ct = geo.clientY, cr = geo.clientX + geo.clientW, cb = geo.clientY + geo.clientH;
  if (!m.rect) return { crop: [cl, ct, geo.clientW, geo.clientH], geo };
  const x0 = Math.max(cl, Math.floor(cl + (m.rect.l - padCss) * scale));
  const y0 = Math.max(ct, Math.floor(ct + (m.rect.t - padCss) * scale));
  const x1 = Math.min(cr, Math.ceil(cl + (m.rect.r + padCss) * scale));
  const y1 = Math.min(cb, Math.ceil(ct + (m.rect.b + padCss) * scale));
  if (x1 - x0 < 8 || y1 - y0 < 8) throw new SkipShot("crop target lies outside the visible client area");
  return { crop: [x0, y0, x1 - x0, y1 - y0], geo };
}

// ---------------------------------------------------------------------------
// CDP render (sharp, HiDPI): the page re-laid out at --viewport CSS px and
// rasterised at --scale device px per CSS px, so text stays crisp when GitHub
// or Aura's lightbox shows the image at full size. A full-window grab of the
// real window cannot do that: it is 1 device px per CSS px on a 100% display,
// and an ultrawide window then has to be shrunk to fit a page. The video layer
// is a separate native window, so playback shots still grab the window.
// ---------------------------------------------------------------------------

function useCdp(args, shot) {
  if (args.render === "cdp") return true;
  if (args.render === "window") return false;
  return !shot.playback;
}

async function emulate(cdp, args) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: args.vw, height: args.vh, deviceScaleFactor: args.scale, mobile: false,
    screenWidth: args.vw, screenHeight: args.vh,
  });
  // Aura's webview is transparent (the shell never paints a backdrop); an
  // opaque near-black base keeps an unpainted pixel from coming out clear.
  await cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 8, g: 8, b: 12, a: 1 } });
  // WebView2 keeps its own transparent base and ignores that override (the
  // 2026-12-08 shots came out 85 to 90 % opaque), so paint the root too.
  await cdp.send("Runtime.evaluate", { expression: 'document.documentElement.style.setProperty("background", "rgb(8, 8, 12)", "important")' });
}

async function unemulate(cdp) {
  await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  await cdp.send("Emulation.setDefaultBackgroundColorOverride", {}).catch(() => {});
  await cdp.send("Runtime.evaluate", { expression: 'document.documentElement.style.removeProperty("background")' }).catch(() => {});
}

async function cdpShot(page, cdp, args, selectors, padCss, maxW, file) {
  const m = await page.evaluate((sels) => {
    const out = { iw: innerWidth, ih: innerHeight, rect: null, missing: null };
    if (!sels) return out;
    let u = null;
    for (const s of sels) {
      const el = [...document.querySelectorAll(s)].find((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (!el) { out.missing = s; return out; }
      const r = el.getBoundingClientRect();
      u = u
        ? { l: Math.min(u.l, r.left), t: Math.min(u.t, r.top), r: Math.max(u.r, r.right), b: Math.max(u.b, r.bottom) }
        : { l: r.left, t: r.top, r: r.right, b: r.bottom };
    }
    out.rect = u;
    return out;
  }, selectors);
  if (m.missing) throw new SkipShot(`crop target not on screen: ${m.missing}`);
  let clip = { x: 0, y: 0, width: m.iw, height: m.ih };
  if (m.rect) {
    const x0 = Math.max(0, Math.floor(m.rect.l - padCss));
    const y0 = Math.max(0, Math.floor(m.rect.t - padCss));
    const x1 = Math.min(m.iw, Math.ceil(m.rect.r + padCss));
    const y1 = Math.min(m.ih, Math.ceil(m.rect.b + padCss));
    if (x1 - x0 < 8 || y1 - y0 < 8) throw new SkipShot("crop target lies outside the viewport");
    clip = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }
  const k = maxW ? Math.min(1, maxW / (clip.width * args.scale)) : 1;
  const { data } = await cdp.send("Page.captureScreenshot", {
    format: args.format, ...(args.format === "webp" ? { quality: args.quality } : {}),
    fromSurface: true, captureBeyondViewport: false, clip: { ...clip, scale: k },
  });
  await writeFile(file, Buffer.from(data, "base64"));
  return { w: Math.round(clip.width * args.scale * k), h: Math.round(clip.height * args.scale * k) };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const args = parseArgs(process.argv.slice(2));

if (args.list) {
  for (const s of shots) {
    const tags = [s.kind, s.playback ? "playback" : null, s.crop ? "crop" : "window"].filter(Boolean).join(", ");
    console.log(`${s.name.padEnd(18)} ${s.out.padEnd(22)} [${tags}]  ${s.desc}`);
  }
  process.exit(0);
}

const byName = new Map(shots.map((s) => [s.name, s]));
let selected;
if (args.only) {
  const unknown = args.only.filter((n) => !byName.has(n));
  if (unknown.length) fail(`unknown shot(s): ${unknown.join(", ")} (see --list)`);
  selected = args.only.map((n) => byName.get(n));
} else {
  selected = shots.filter((s) => s.kind === "readme" && (!s.playback || args.playback));
}
const blocked = selected.filter((s) => s.playback && !args.playback);
if (blocked.length) log(`skipping playback shot(s) without --playback: ${blocked.map((s) => s.name).join(", ")}`);
selected = selected.filter((s) => !s.playback || args.playback);
// Playback shots run last, together, in table order (one paused session).
selected = [...selected.filter((s) => !s.playback), ...selected.filter((s) => s.playback)];
if (!selected.length) fail("nothing to capture");

const outDir = args.release
  ? path.join(ROOT, "docs", "release-notes", "img", args.release)
  : path.join(ROOT, "docs", "screenshots");
await mkdir(outDir, { recursive: true });

const { chromium } = await import("playwright-core");
let browser;
try {
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${args.port}`, { timeout: 10000 });
} catch (e) {
  fail(`could not attach on port ${args.port}. Start Aura with $env:AURA_CDP_PORT=${args.port}; pnpm tauri dev ` +
    `(a debug build; no other Aura instance running). ${String(e.message ?? e).split("\n")[0]}`);
}

// The main Aura page: not DevTools, not blank, and carrying the rail.
let page = null;
for (const ctx of browser.contexts()) {
  for (const p of ctx.pages()) {
    const url = p.url();
    if (!url || url === "about:blank" || url.startsWith("devtools://") || url.startsWith("chrome-extension://")) continue;
    const isMain = await p.evaluate(() => !!document.querySelector("[data-aura-rail]")).catch(() => false);
    if (isMain) { page = p; break; }
  }
  if (page) break;
}
if (!page) fail("attached, but found no Aura page with the navigation rail (is onboarding still open?)");
log(`attached to ${page.url()}`);

// In-flight request tracking for the settle step.
const inflight = new Set();
page.on("request", (r) => {
  const t = r.resourceType();
  if (t === "media" || t === "eventsource" || t === "websocket" || r.url().startsWith("data:")) return;
  inflight.add(r);
});
page.on("requestfinished", (r) => inflight.delete(r));
page.on("requestfailed", (r) => inflight.delete(r));

const h = makeHelpers(page, { log, opts: args.set, net: { inflight: () => inflight.size }, playBudgetS: args.playBudget });
const cdp = await page.context().newCDPSession(page);
let emulating = false;
// `on` is false, or the CSS viewport { vw, vh } to render at (a shot may ask
// for a taller one than --viewport: a crop never reaches past the viewport).
const setEmulation = async (on) => {
  const key = on ? `${on.vw}x${on.vh}` : false;
  if (key === emulating) return;
  if (on) {
    try {
      await emulate(cdp, { ...args, vw: on.vw, vh: on.vh });
    } catch (e) {
      // Partway through, some overrides are applied: undo them and say so, so
      // neither a later setEmulation(false) nor a resize trusts a stale key.
      await unemulate(cdp); // never rejects
      emulating = false;
      throw e;
    }
    log(`CDP render: ${on.vw}x${on.vh} CSS px at ${args.scale}x`);
    await h.sleep(800); // the resize re-lays out every page and row window
  } else {
    await unemulate(cdp);
    await h.sleep(500);
  }
  emulating = key;
};

// Ctrl+C (or the terminal closing) never cleans up beside the running shot: it
// tells the helpers to stop, the loop ends, and the one `finally` below leaves
// playback, restores the volume, the page and the window. A second Ctrl+C, or a
// shot that hangs, exits at once; the next run then puts the volume back.
let interrupted = false;
for (const sig of ["SIGINT", "SIGHUP", "SIGBREAK"]) {
  process.on(sig, () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    log("interrupted: finishing up (again to quit at once)");
    h.interrupt();
    setTimeout(() => process.exit(130), 60000).unref();
  });
}

// Window grabs of the whole window need a 16:9 window. Sized once, before the
// first of them, and put back at the end.
let placement = null;
let sized = false;
const sizeWindow = async () => {
  if (sized) return;
  const geo = await grab(args, ["-ClientSize", `${FULL_W}x${FULL_H}`]);
  placement ??= geo.placement; // the first one: a retry must not record our own size
  log(`window sized to ${geo.clientW}x${geo.clientH} for the full-window shots`);
  if (geo.clientW !== FULL_W || geo.clientH !== FULL_H) throw new Error(`the window came out ${geo.clientW}x${geo.clientH}, not ${FULL_W}x${FULL_H}`);
  sized = true;
  await h.sleep(800);
};
const restoreWindow = async () => {
  if (!placement) return;
  const p = placement;
  placement = null;
  await grab(args, ["-Placement", p]).catch((e) => log(`window size not put back: ${e.message ?? e}`));
};

const results = [];
try {
  await h.healVolume();
  await h.restoreUpscaler();
  for (const shot of selected) {
    if (interrupted) break;
    const s = {};
    log(`--- ${shot.name}: ${shot.desc}`);
    const viaCdp = useCdp(args, shot);
    // A CDP render is saved in --format (webp by default); a window grab is PNG.
    const file = path.join(outDir, viaCdp ? shot.out.replace(/\.png$/i, `.${args.format}`) : shot.out);
    try {
      await setEmulation(viaCdp && { vw: args.vw, vh: shot.viewportH ?? args.vh });
      if (!viaCdp && !shot.crop) await sizeWindow(); // before steps: never resize mid-playback
      await shot.steps(page, h, s);
      await h.settle();
      if (shot.beforeGrab) await shot.beforeGrab(page, h, s);
      // Filler data over anything personal (addon instance names always,
      // plus the shot's own mask), restored right after the grab.
      await h.scrub();
      if (shot.mask) await shot.mask(page, h, s);
      const sels = shot.crop ? (Array.isArray(shot.crop) ? shot.crop : [shot.crop]) : null;
      if (viaCdp) {
        const maxW = sels ? (shot.cdpMaxWidth ?? (args.release ? RELEASE_CDP_MAX_W : null)) : FULL_W;
        const res = await cdpShot(page, cdp, args, sels, shot.pad ?? 16, maxW, file);
        log(`saved ${path.relative(ROOT, file)} (${res.w}x${res.h}, cdp ${args.scale}x)`);
        results.push({ shot, ok: true, file });
      } else {
        const { crop } = await cropFor(page, args, sels, shot.pad ?? 16);
        const extra = ["-Out", file, "-Crop", crop.join(","), "-Method", args.method];
        // Crops for release notes stay at most 1600 px wide (README.md); README
        // crops keep their own (2x) width; the whole window is 1080p.
        const maxW = !sels ? FULL_W : args.release ? Math.min(shot.maxWidth || RELEASE_MAX_W, RELEASE_MAX_W) : shot.maxWidth;
        if (maxW) extra.push("-MaxWidth", String(maxW));
        const res = await grab(args, extra);
        log(`saved ${path.relative(ROOT, res.out)} (${res.outW}x${res.outH}, ${res.method})`);
        results.push({ shot, ok: true, file: res.out });
      }
    } catch (e) {
      if (e instanceof SkipShot) {
        log(`SKIP ${shot.name}: ${e.message}`);
        results.push({ shot, ok: false, why: `skipped: ${e.message}` });
      } else {
        log(`FAIL ${shot.name}: ${String(e.stack ?? e)}`);
        results.push({ shot, ok: false, why: `failed: ${String(e.message ?? e).split("\n")[0]}` });
      }
    } finally {
      await h.unmask().catch((e) => log(`unmask ${shot.name}: ${e.message ?? e}`));
      if (shot.cleanup) await shot.cleanup(page, h, s).catch((e) => log(`cleanup ${shot.name}: ${e.message ?? e}`));
    }
  }
} finally {
  await h.endPlayback().catch((e) => log(`endPlayback: ${e.message ?? e}`));
  await h.unmutePlayer().catch((e) => log(`WARNING unmute: ${e.message ?? e}`));
  await h.restoreUpscaler().catch((e) => log(`WARNING upscaler: ${e.message ?? e}`));
  await h.clearHistorySearch().catch((e) => log(`History search left as it is: ${e.message ?? e}`));
  // Straight to unemulate, not setEmulation: a throw partway through emulate()
  // leaves `emulating` false while the viewport and background are already set.
  // unemulate undoes each step on its own and never rejects.
  await unemulate(cdp).catch((e) => log(`unemulate: ${e.message ?? e}`));
  await restoreWindow();
}

console.log("");
for (const r of results) {
  console.log(`${r.ok ? "ok  " : "--  "} ${r.shot.name.padEnd(18)} ${r.ok ? path.relative(ROOT, r.file) : r.why}`);
}
if (args.release) {
  const done = results.filter((r) => r.ok);
  if (done.length) {
    console.log("\nRelease-note lines (one per image, blank lines around each):\n");
    for (const r of done) {
      console.log(`![${r.shot.desc}](${REPO_RAW}/${args.release}/docs/release-notes/img/${args.release}/${path.basename(r.file)})\n`);
    }
  }
}
// Exit without browser.close(): over CDP that could close the app's own
// browser. Dropping the socket just detaches.
process.exit(interrupted ? 130 : results.every((r) => r.ok) ? 0 : 1);
