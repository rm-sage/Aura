// Live TV guide and Watch Party screenshots from Aura's real React components
// with filler data. Starts its own Vite server (own port, own cache, no file
// watching) and its own headless Edge with a fresh profile; both end with this
// process. Nothing in the repo is written; all non-local traffic is blocked.
//
//   node scripts/screenshots/demo/capture-demo.mjs [--out <dir>] [--only live-tv,watch-together] [--port N]
//   Also: --only waiting-room,party-reactions,party-countdown (the Watch Party waiting room as the host,
//   reactions over it, and the countdown at "3", each the whole window at 1920x1080).
//   And --only party-member,party-pill: the panel as a member (follow the host, a member
//   buffering) and the in-player party pill with the emoji tray open and the track-match offer.
//   party-states (with party-pill): the same pill with the tray closed, seven members in every state.
// WebP (and a PNG copy for viewing) land in <temp>/aura-demo-shots unless --out
// names a folder; copy the WebP into docs/screenshots/ after looking at it.
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { buildM3u, buildXmltv, favorites, POSTER, BACKDROP } from "./data.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const REPO = path.resolve(HERE, "../../..");
const OUT = path.resolve(arg("out", path.join(tmpdir(), "aura-demo-shots")));
const ONLY = arg("only", "live-tv,watch-together").split(",");
const PORT = Number(arg("port", 5317));
mkdirSync(OUT, { recursive: true });
process.chdir(REPO); // Tailwind content globs and PostCSS resolve from cwd

const req = createRequire(path.join(REPO, "package.json"));
const imp = (id) => import(pathToFileURL(req.resolve(id)).href);
const vite = await import(pathToFileURL(path.join(REPO, "node_modules/vite/dist/node/index.js")).href);
const react = (await imp("@vitejs/plugin-react")).default;
const { chromium } = await import(pathToFileURL(path.join(REPO, "node_modules/playwright-core/index.mjs")).href);

const pkg = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"));
const server = await vite.createServer({
  root: REPO, configFile: false, envDir: HERE, cacheDir: path.join(tmpdir(), "aura-demo-shots-vite"), clearScreen: false, logLevel: "warn",
  plugins: [react()],
  define: { "import.meta.env.VITE_APP_VERSION": JSON.stringify(pkg.version), "import.meta.env.VITE_APP_BUILD_TAG": '""' },
  server: { port: PORT, strictPort: true, host: "127.0.0.1", hmr: false, ws: false, watch: null },
});
await server.listen();
const ORIGIN = `http://127.0.0.1:${PORT}`;
console.log(`vite ${ORIGIN} (pid ${process.pid})`);

// Today, 8:25 PM local: prime-time programs, the now line clear of the column.
const now = new Date().setHours(20, 25, 0, 0);
const SRC = "demo", SRC_NAME = "Demo playlist";
const PARTY = { guest: "Guest", leader: "Leader", title: "The Lantern Coast", metaId: "demo:lantern-coast",
  videoKey: "demo:lantern-coast:1:3", streamLabel: "Demo Addon · 1080p", guestBuffer: 164, selfBuffer: 180, code: "HKQ7M4XP" };
const detail = { id: PARTY.metaId, name: PARTY.title, media_type: "series", poster: POSTER, background: BACKDROP, logo: null,
  description: null, release_info: "2026-", released: null, runtime: null, imdb_rating: null, genres: [], cast: [], cast_detailed: [],
  director: [], writer: [], producer: [], producer_detailed: [], composer: [], creator: [], voice_actors: [], studios: [], videos: [] };
const DEMO = {
  now, party: PARTY, m3u: buildM3u("https://demo.invalid/guide.xml"), xmltv: buildXmltv(now),
  version: pkg.version,
  settings: { theme: "glass", minimize_to_tray_on_close: false },
  session: { email: "a@example.invalid", auth_key: "demo-session-not-real", user_id: "demo" }, // "A" monogram
  storage: {
    "aura:theme": "glass",
    "aura:onboarding-completed-v1": "true",
    "aura:glass-defaults:v1": "1",
    "aura:settings:v1": JSON.stringify({ glassStyle: "liquid", glassCursorGlow: true }),
    "aura.iptv.sources.v1": JSON.stringify([{ id: SRC, name: SRC_NAME, url: "https://demo.invalid/list.m3u", epgUrl: null, kind: "m3u" }]),
    "aura.iptv.migratedToLocalV1": "1",
    "aura.iptv.favorites": JSON.stringify(favorites(SRC, SRC_NAME, ["Cinder Cinema", "Orbit Nine", "Copperline Music"])),
    "aura.watch.displayName": PARTY.leader,
    "aura:meta-cache:v2": JSON.stringify([[`https://demo.invalid::series::${PARTY.metaId}`, { detail, ts: now }]]),
  },
};

let browser, page, code = 0;
const errs = [], blocked = new Set();
const report = async () => {
  console.log("unanswered commands", await page.evaluate(() => window.__demoUnknown).catch(() => null));
  console.log("blocked hosts", [...blocked]);
  console.log("page errors", [...new Set(errs)].slice(0, 15));
};
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2, locale: "en-US", colorScheme: "dark" });
  await ctx.route(/.*/, (r) => {
    const u = r.request().url();
    if (u.startsWith(ORIGIN) || /^(data|blob):/.test(u)) return r.continue();
    blocked.add(new URL(u).host); return r.abort();
  });
  await ctx.addInitScript(readFileSync(path.join(HERE, "init.js"), "utf8").replace("__DEMO__", () => JSON.stringify(DEMO)));
  page = await ctx.newPage();
  page.on("pageerror", (e) => errs.push(`pageerror ${e.message}`));
  page.on("console", (m) => m.type() === "error" && errs.push(m.text().slice(0, 220)));
  const cdp = await ctx.newCDPSession(page);
  // Same base colour as scripts/screenshots/capture.mjs: the shell is transparent.
  await cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 8, g: 8, b: 12, a: 1 } });
  // And the same metrics call: without it the clip capture comes out at 1x.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 2, mobile: false, screenWidth: 1600, screenHeight: 900 });
  const grab = async (name, clip) => {
    for (const format of ["webp", "png"]) {
      const { data } = await cdp.send("Page.captureScreenshot", { format, ...(format === "webp" ? { quality: 92 } : {}),
        fromSurface: true, captureBeyondViewport: false, clip: { scale: 1, ...clip } });
      writeFileSync(path.join(OUT, `${name}.${format}`), Buffer.from(data, "base64"));
    }
    console.log(`saved ${name}`);
  };

  await page.goto(ORIGIN, { waitUntil: "load", timeout: 120000 });
  await page.locator(".aura-rail").waitFor({ timeout: 60000 });
  await page.waitForTimeout(9500); // boot splash: Home has no catalogs, so its 8 s valve

  // ── Live TV ──
  await page.locator(".aura-rail button", { hasText: "Live TV" }).click();
  await page.getByRole("radiogroup", { name: "Live TV view" }).getByRole("radio", { name: "Guide" }).click();
  await page.mouse.move(800, 896);
  await page.getByText("LIVE", { exact: true }).first().waitFor();
  await page.waitForTimeout(2500);
  const facts = await page.evaluate(() => ({ glass: document.documentElement.dataset.glass, theme: document.documentElement.dataset.theme }));
  console.log("state", facts);
  if (facts.glass !== "liquid") throw new Error("not in the Clear material");
  if (ONLY.includes("live-tv")) await grab("live-tv", { x: 0, y: 0, width: 1600, height: 900, scale: 0.6 }); // whole window: 1920x1080

  // ── Watch Party: the real store and panel, in its over-the-player form ──
  if (ONLY.includes("watch-together")) {
    await page.evaluate(async ({ P, code }) => {
      const urls = performance.getEntriesByType("resource").map((e) => e.name);
      const dep = (re) => urls.find((u) => re.test(new URL(u).pathname));
      const at = (p) => dep(new RegExp(`^${p.replace(/\./g, "\\.")}$`)) ?? p;
      const react = await import(dep(/deps\/react\.js$/)); const React = react.default ?? react;
      const client = await import(dep(/deps\/react-dom_client\.js$/));
      const createRoot = client.createRoot ?? client.default.createRoot;
      const store = await import(at("/src/watchTogether/store.ts"));
      const Panel = (await import(at("/src/WatchTogetherPanel.tsx"))).default;
      store.setPlaybackBridge({ apply() {}, openVideo() {}, getLocal: () => ({ paused: false, position: 412, loading: false, speed: 1,
        videoKey: P.videoKey, metaId: P.metaId, mediaType: "series", title: P.title, streamLabel: P.streamLabel, streamKey: "demo" }) });
      store.createRoomWithCode(code);
      await new Promise((r) => setTimeout(r, 400));
      store.notifyLocalBuffer({ pct: null, seconds: P.selfBuffer, stalled: false });
      // Stand-in for the video behind the panel (a page render has no mpv).
      const bg = document.createElement("div");
      bg.style.cssText = "position:fixed;inset:0;z-index:10040;background:linear-gradient(160deg,#1a1f2e,#0c0e15 70%)";
      const host = document.createElement("div");
      document.body.append(bg, host);
      document.documentElement.classList.add("playing-video");
      createRoot(host).render(React.createElement(Panel, { open: true, onClose() {}, overPlayer: true }));
    }, { P: PARTY, code: PARTY.code });
    const dlg = page.locator("[role='dialog'][aria-label='Watch Party']");
    await dlg.waitFor();
    await page.waitForTimeout(2000);
    const b = await dlg.boundingBox(); const pad = 16;
    await grab("watch-together", { x: b.x - pad, y: b.y - pad, width: b.width + 2 * pad, height: b.height + 2 * pad });
  }

  // ── Watch Party waiting room, reactions and countdown: the real store, room and reaction layer ──
  // A fresh page (a new store), a roster in every loading state, the host holding the stream.
  const ROOM_SHOTS = ["waiting-room", "party-reactions", "party-countdown"];
  if (ROOM_SHOTS.some((n) => ONLY.includes(n))) {
    await page.goto(ORIGIN, { waitUntil: "load", timeout: 120000 });
    await page.locator(".aura-rail").waitFor({ timeout: 60000 });
    await page.waitForTimeout(9500);
    await page.evaluate(async ({ P, code }) => {
      const urls = performance.getEntriesByType("resource").map((e) => e.name);
      const dep = (re) => urls.find((u) => re.test(new URL(u).pathname));
      const at = (p) => dep(new RegExp(`^${p.replace(/\./g, "\\.")}$`)) ?? p;
      const react = await import(dep(/deps\/react\.js$/)); const React = react.default ?? react;
      const client = await import(dep(/deps\/react-dom_client\.js$/));
      const createRoot = client.createRoot ?? client.default.createRoot;
      const store = await import(at("/src/watchTogether/store.ts"));
      const Room = (await import(at("/src/PartyWaitingRoom.tsx"))).default;
      const { ReactionLayer } = await import(at("/src/PartyReactions.tsx"));
      window.__demoScenario = {
        members: (cid) => [
          { id: cid, name: "Rin", videoKey: P.videoKey },
          { id: "m-maya", name: "Maya", videoKey: P.videoKey },
          { id: "m-jun", name: "Jun", videoKey: P.videoKey },
          { id: "m-ana", name: "Ana", videoKey: null },
        ],
        stats: [
          { from: "m-maya", pct: null, seconds: 12, stalled: false },
          { from: "m-jun", pct: 40, seconds: 2, stalled: true },
        ],
      };
      store.setPlaybackBridge({ apply() {}, openVideo() {}, getLocal: () => ({ paused: true, position: 0, loading: false, speed: 1,
        videoKey: P.videoKey, metaId: P.metaId, mediaType: "series", title: P.title, streamLabel: P.streamLabel, streamKey: "demo" }) });
      store.createRoomWithCode(code);
      await new Promise((r) => setTimeout(r, 400));
      store.startPartyStream(0); // the host holds the stream, as after its load
      store.notifyLocalBuffer({ pct: null, seconds: 45, stalled: false });
      const host = document.createElement("div");
      document.body.append(host);
      document.documentElement.classList.add("playing-video");
      const target = { id: P.videoKey, series_id: P.metaId, name: P.title, episode: "S01E03", episode_title: "The Night Ferry" };
      createRoot(host).render(React.createElement(React.Fragment, null,
        React.createElement(Room, { onStart() {}, aside: false, loading: false, volume: 0, target }),
        React.createElement(ReactionLayer, { bottom: 0 })));
    }, { P: PARTY, code: PARTY.code });
    await page.locator(".aura-wr-card").waitFor();
    await page.mouse.move(1590, 890);
    await page.waitForTimeout(1800);
    const whole = { x: 0, y: 0, width: 1600, height: 900, scale: 0.6 }; // 1920x1080
    if (ONLY.includes("waiting-room")) await grab("waiting-room", whole);
    if (ONLY.includes("party-reactions")) {
      // Members reacting, staggered so they climb at different heights.
      await page.evaluate(async () => {
        const sock = window.__demoSockets.at(-1);
        const seq = [["m-maya", "\u{1F525}"], ["m-jun", "\u{1F602}"], ["m-maya", "\u{1F389}"], ["m-ana", "\u{1F60D}"],
          ["m-jun", "\u{1F631}"], ["m-maya", "\u{1F44F}"], ["m-jun", "\u{1F525}"]];
        for (const [from, emoji] of seq) {
          sock.push({ t: "react", from, emoji });
          await new Promise((r) => setTimeout(r, 230));
        }
      });
      await page.waitForTimeout(500);
      await grab("party-reactions", whole);
      await page.waitForTimeout(3200); // all gone before the countdown
    }
    if (ONLY.includes("party-countdown")) {
      // The relay's countdown frame, placed so "3" is on screen and the art is half dimmed.
      await page.evaluate(() => window.__demoSockets.at(-1).push({ t: "countdown", at: Date.now() + 6000 - 2800 }));
      await page.locator(".aura-wr-leader").waitFor();
      await page.waitForTimeout(80);
      await grab("party-countdown", whole);
    }
  }

  // ── Watch Party as a member: the panel, then the in-player pill (a fresh page and store) ──
  const MEMBER_SHOTS = ["party-member", "party-pill"];
  if (MEMBER_SHOTS.some((n) => ONLY.includes(n))) {
    await page.goto(ORIGIN, { waitUntil: "load", timeout: 120000 });
    await page.locator(".aura-rail").waitFor({ timeout: 60000 });
    await page.waitForTimeout(9500);
    await page.evaluate(async ({ P, code, art }) => {
      const urls = performance.getEntriesByType("resource").map((e) => e.name);
      const dep = (re) => urls.find((u) => re.test(new URL(u).pathname));
      const at = (p) => dep(new RegExp(`^${p.replace(/\./g, "\\.")}$`)) ?? p;
      const react = await import(dep(/deps\/react\.js$/)); const React = react.default ?? react;
      const client = await import(dep(/deps\/react-dom_client\.js$/));
      const createRoot = client.createRoot ?? client.default.createRoot;
      const store = await import(at("/src/watchTogether/store.ts"));
      const track = await import(at("/src/watchTogether/trackMatch.ts"));
      window.__demoParts = {
        React, createRoot, store, track,
        Panel: (await import(at("/src/WatchTogetherPanel.tsx"))).default,
        Hud: (await import(at("/src/PlayerPartyHud.tsx"))).default,
      };
      // Maya hosts; this member (Rin) is in sync; Jun is buffering, Ana is still joining.
      window.__demoScenario = {
        held: false, leader: "m-maya",
        members: (cid) => [
          { id: "m-maya", name: "Maya", videoKey: P.videoKey },
          { id: cid, name: "Rin", videoKey: P.videoKey },
          { id: "m-jun", name: "Jun", videoKey: P.videoKey },
          { id: "m-ana", name: "Ana", videoKey: null },
        ],
        stats: [
          { from: "m-maya", pct: null, seconds: 150, stalled: false },
          { from: "m-jun", pct: 40, seconds: 2, stalled: true },
        ],
      };
      store.setPlaybackBridge({ apply() {}, openVideo() {}, getLocal: () => ({ paused: false, position: 412, loading: false, speed: 1,
        videoKey: P.videoKey, metaId: P.metaId, mediaType: "series", title: P.title, streamLabel: P.streamLabel, streamKey: "demo" }) });
      store.joinRoom(code);
      await new Promise((r) => setTimeout(r, 400));
      store.notifyLocalBuffer({ pct: null, seconds: 96, stalled: false });
      // Stand-ins for the video (a page render has no mpv): a plain gradient
      // behind the panel, as in the watch-together shot, and the title's sky
      // behind the pill (the art scaled from its bottom left corner).
      const plain = document.createElement("div");
      plain.id = "demo-plain";
      plain.style.cssText = "position:fixed;inset:0;z-index:9991;background:linear-gradient(160deg,#1a1f2e,#0c0e15 70%)";
      const bg = document.createElement("img");
      bg.src = art;
      bg.style.cssText = "position:fixed;inset:0;width:100%;height:100%;object-fit:cover;z-index:9990;transform:scale(1.8);transform-origin:0 100%";
      document.body.append(bg, plain);
      document.documentElement.classList.add("playing-video");
    }, { P: PARTY, code: PARTY.code, art: BACKDROP });
    await page.waitForTimeout(600);

    if (ONLY.includes("party-member")) {
      await page.evaluate(() => {
        const { React, createRoot, Panel } = window.__demoParts;
        const host = document.createElement("div");
        host.id = "demo-panel";
        document.body.append(host);
        window.__demoPanelRoot = createRoot(host);
        window.__demoPanelRoot.render(React.createElement(Panel, { open: true, onClose() {}, overPlayer: true }));
      });
      const dlg = page.locator("[role='dialog'][aria-label='Watch Party']");
      await dlg.waitFor();
      await page.mouse.move(1590, 890);
      await page.waitForTimeout(2000);
      const b = await dlg.boundingBox(); const pad = 16;
      await grab("party-member", { x: b.x - pad, y: b.y - pad, width: b.width + 2 * pad, height: b.height + 2 * pad });
      await page.evaluate(() => { window.__demoPanelRoot.unmount(); document.getElementById("demo-panel").remove(); });
    }
    await page.evaluate(() => document.getElementById("demo-plain")?.remove());
    {
    }

    if (ONLY.includes("party-pill")) {
      // Seven in the party: every state on the pill (host, you, buffering, not on
      // the stream yet, on another title) and two more behind the "+2" chip.
      // Sent before the pill mounts, so its first frame already has them.
      await page.evaluate(({ P }) => {
        const { store } = window.__demoParts;
        const self = store.getWatchState().selfId;
        window.__demoSockets.at(-1).push({ t: "members", leaderId: "m-maya", members: [
          { id: "m-maya", name: "Maya", videoKey: P.videoKey },
          { id: self, name: "Rin", videoKey: P.videoKey },
          { id: "m-jun", name: "Jun", videoKey: P.videoKey },
          { id: "m-ana", name: "Ana", videoKey: null },
          { id: "m-leo", name: "Leo", videoKey: "demo:other-title" },
          { id: "m-mia", name: "Mia", videoKey: P.videoKey },
          { id: "m-sam", name: "Sam", videoKey: P.videoKey },
        ] });
      }, { P: PARTY });
      await page.waitForFunction(() => window.__demoParts.store.getWatchState().members.length === 7);
      await page.evaluate(() => {
        const { React, createRoot, Hud, track } = window.__demoParts;
        // The member's audio differs from the host's: the offer under the pill.
        track.setTrackMatchOffer({ key: "demo", label: "Host: Japanese audio \u00b7 English subtitles", apply() {} });
        const host = document.createElement("div");
        document.body.append(host);
        createRoot(host).render(React.createElement(Hud, {
          onStart() {}, isFullscreen: true, controlsVisible: true, volume: 0, loading: false, dialogOpen: false,
          target: { id: "demo:lantern-coast:1:3", series_id: "demo:lantern-coast", name: "The Lantern Coast" },
        }));
      });
      await page.locator("button.aura-party-pill", { hasText: "+2" }).waitFor();
      await page.mouse.move(1000, 600);
      await page.waitForTimeout(1500); // the join toasts' wake has passed; the chrome is up anyway
      // The top-right corner of a 1600 x 900 window: the pill, the emoji button, the match offer.
      if (ONLY.includes("party-states")) await grab("party-states", { x: 1150, y: 40, width: 450, height: 180 });
      await page.getByRole("button", { name: "React" }).click();
      await page.mouse.move(1000, 600);
      await page.waitForTimeout(1200);
      // The same corner with the emoji tray open.
      await grab("party-pill", { x: 1150, y: 40, width: 450, height: 180 });
    }
  }
  await report();
} catch (e) {
  console.error(e); code = 1;
  if (page) { await page.screenshot({ path: path.join(OUT, "fail.png"), scale: "css" }).catch(() => {}); await report(); }
}
finally { await browser?.close(); await server.close(); }
process.exit(code);
