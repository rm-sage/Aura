// The shot table for capture.mjs.
//
// Each shot:
//   name       id used by --only
//   out        file name, written to docs/screenshots/ (or the --release dir)
//   desc       what the image shows (also the alt text capture.mjs prints)
//   kind       "readme" (part of a default run) or "feature" (only by --only)
//   playback   true: needs --playback, and follows the playback safety rules
//   steps      async (page, h, s) => navigation; read-only; h.skip(reason) to skip
//   beforeGrab optional async (page, h, s) => last-moment touch (reveal controls)
//   crop       optional CSS selector, or a list whose union is cropped
//   pad        crop padding in CSS px (default 16)
//   maxWidth   downscale wider window-grab crops to this many px (a shot with no
//              crop is the whole window, always saved at 1920x1080)
//   cleanup    optional async (page, h, s) => undo view state the steps changed
//
// `s` is a per-shot scratch object shared by steps / beforeGrab / cleanup.
// Titles are overridable with --set key=value (detail, arcs, anime, play,
// playKind). An id value (tt..., kitsu:..., optionally series: / movie:
// first) opens the Detail page with no write; a name goes through the search
// box, which saves it to the synced search recents.

import { openDemoStats, closeDemoStats } from "./demoStats.mjs";

// ---------------------------------------------------------------------------
// Filler masks (page side, `(lib) => void`, see helpers.mjs h.mask). Visual
// only, restored right after the grab; nothing is written anywhere.
// ---------------------------------------------------------------------------

/** Placeholder art for a later episode: a plain night landscape, no text. */
const EPISODE_ART = "data:image/svg+xml;base64," + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
<defs>
<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b1f4b"/><stop offset="0.55" stop-color="#5a4a8f"/><stop offset="1" stop-color="#f0a58f"/></linearGradient>
<radialGradient id="glow"><stop offset="0" stop-color="#fff6dc" stop-opacity="0.55"/><stop offset="1" stop-color="#fff6dc" stop-opacity="0"/></radialGradient>
</defs>
<rect width="960" height="540" fill="url(#sky)"/>
<g fill="#fff">${[[90, 70], [210, 130], [300, 50], [400, 110], [520, 60], [610, 150], [840, 50], [900, 160], [150, 210], [460, 190]]
  .map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${1.6 + (i % 3) * 0.7}" opacity="${0.5 + (i % 4) * 0.12}"/>`).join("")}</g>
<circle cx="720" cy="170" r="150" fill="url(#glow)"/><circle cx="720" cy="170" r="52" fill="#fff3d6"/>
<path d="M0 360 L140 270 L260 340 L400 235 L560 350 L690 280 L830 350 L960 290 V540 H0Z" fill="#4b3f7c"/>
<path d="M0 420 C160 350 300 440 470 395 S800 350 960 420 V540 H0Z" fill="#2f2b5e"/>
<path d="M0 480 C200 430 420 510 620 465 S880 450 960 480 V540 H0Z" fill="#1a1a3c"/>
</svg>`).toString("base64");

/** The Up Next card shows the NEXT episode: its still, title and synopsis are
 *  spoilers however early the episode is, so all three are placeholders. Throws
 *  (no picture) when the card is not laid out as expected. */
function upNextFiller(lib, art) {
  // Only the card for a next episode: the "Playback finished" one has no data to replace.
  const card = document.querySelector("[role='dialog'][aria-modal='true'][aria-label='Next episode'] .aura-glass-player");
  const title = card?.querySelector("h2");
  if (!title) throw new Error("the Up Next card has no title to replace");
  const code = /S\d+E(\d+)/.exec(card.textContent);
  lib.setElText(title, code ? `Episode ${Number(code[1])}` : "Next episode");
  for (const img of card.querySelectorAll("img")) {
    lib.setAttr(img, "src", art);
    lib.setStyle(img, "filter", "none"); // the Spoilers blur
    lib.setStyle(img, "transform", "none");
  }
  const body = title.parentElement;
  for (const p of body.querySelectorAll("p")) {
    if (/line-clamp-4/.test(p.className)) {
      lib.setElText(p, "A short summary of the next episode goes here, so you can decide whether to keep watching.");
      lib.setStyle(p, "filter", "none");
    } else if (/ complete$|^Next arc|^Final arc/.test(p.textContent)) {
      lib.setStyle(p, "display", "none");
    }
  }
}

/** History: clock times, per-day watched time, the item count, the watched
 *  total and the type chip counts become seeded filler. */
function historyFiller(lib) {
  const r = lib.rng(0x5eed);
  const main = document.querySelector("main") ?? document.body;
  const dur = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);
  let plays = 0;
  // Each day lists newest first: count down from a seeded evening start.
  let clock = 22 * 60;
  const hhmm = (m) => {
    const h24 = Math.floor(m / 60) % 24, mm = m % 60;
    return `${((h24 + 11) % 12) + 1}:${String(mm).padStart(2, "0")} ${h24 < 12 ? "AM" : "PM"}`;
  };
  for (const n of lib.textNodes(main, /\S/)) {
    const v = n.nodeValue;
    const t = v.trim();
    if (/^[\d,]+ items? from playback and skips$/.test(t)) lib.setText(n, v.replace(/[\d,]+/, "1,284"));
    else if (/^\d+h \d+m$/.test(t) && n.parentElement?.closest("button[aria-haspopup='dialog']")) lib.setText(n, v.replace(t, "312h 40m"));
    else if (/^\d{1,2}:\d{2} [AP]M$/.test(t)) {
      lib.setText(n, v.replace(t, hhmm(clock)));
      clock = Math.max(9 * 60, clock - (24 + Math.floor(r() * 30)));
    } else if (/^\d+ plays?$/.test(t)) {
      plays = Number(t.split(" ")[0]);
      clock = (19 + Math.floor(r() * 4)) * 60 + Math.floor(r() * 60);
    }
    else if (/^(\d+h )?\d+m$/.test(t) && plays) {
      lib.setText(n, v.replace(t, dur(plays * (21 + Math.floor(r() * 4)))));
      plays = 0;
    }
  }
  const chips = [...main.querySelectorAll(".aura-filter-chip span.tabular-nums")];
  const fake = { All: "1284", Movies: "96", Series: "402", Anime: "786" };
  for (const c of chips) {
    const label = c.parentElement?.textContent?.replace(c.textContent ?? "", "").trim();
    if (label && fake[label]) lib.setElText(c, fake[label]);
  }
}

/** Settings AniList / Simkl rows: the connected account name, the sign-in
 *  expiry, and a sample import line. */
function accountFiller(lib) {
  const names = { AniList: "aura_viewer", Simkl: "Aura Viewer" };
  for (const row of document.querySelectorAll("[data-settings-row][data-settings-label]")) {
    const label = row.getAttribute("data-settings-label");
    if (!names[label]) continue;
    // The smallest element reading "Connected · <name>".
    const all = [...row.querySelectorAll("*")].filter((e) => /^Connected\s*·\s*\S/i.test(e.textContent?.trim() ?? ""));
    const tight = all.filter((e) => !all.some((o) => o !== e && e.contains(o)));
    for (const e of tight) lib.setElText(e, `Connected · ${names[label]}`);
    // "Expires" and the date can be separate text nodes: replace the element.
    // (Filler dates that agree with the "in N months" line under them.)
    const exp = { AniList: "Expires Aug 12, 2027, 9:20 PM", Simkl: "Expires Jun 18, 2027, 6:05 PM" }[label];
    for (const n of lib.textNodes(row, /^\s*Expires\b/)) lib.setElText(n.parentElement, exp);
    for (const n of lib.textNodes(row, /none recorded on this device/)) {
      lib.setText(n, n.nodeValue.replace("none recorded on this device", label === "AniList" ? "last run Dec 3 · 14 added" : "last run Dec 3 · 9 added"));
    }
  }
}

/** Search report: the addons are the user's own, and a note or an error can
 *  quote anything, so names and messages are invented. Counts stay. */
function searchReportFiller(lib) {
  const names = ["Stream Finder", "Movie Index", "Cinema Hub", "Open Reel", "Film Shelf", "Night Owl", "Reel Search", "Picture House"];
  const panel = document.querySelector("[role='dialog'][aria-label='Search report']");
  if (!panel) throw new Error("the search report is not open");
  for (const sec of panel.querySelectorAll("section")) {
    const title = sec.querySelector("h4 span")?.textContent?.trim();
    if (title === "Notes") lib.setStyle(sec, "display", "none");
    if (title !== "Addons") continue;
    [...sec.querySelectorAll("li")].forEach((li, i) => {
      lib.setElText(li.querySelector(".aura-report-label"), names[i] ?? `Addon ${i + 1}`);
      const why = li.querySelector(".aura-report-text");
      if (why) lib.setElText(why, "The addon did not answer in time.");
    });
  }
}

/** Hover a catalog card on Home: the row titled `row` (else the first catalog
 *  row) and the card whose name contains `title` (else the second fully
 *  visible card). Tags the card `data-shot-hover-card` for the crop. */
async function hoverHomeCard(page, h, s, { row, title }) {
  await h.home();
  if (!(await h.first("button[data-meta-card]", { timeout: 20000 }))) h.skip("no catalog cards on Home");
  const rowFound = await page.evaluate((row) => {
    const sec = row
      ? [...document.querySelectorAll("h2, h3")].find((e) => e.textContent?.trim() === row)?.closest("section")
      : null;
    if (row && !sec) return false;
    (sec ?? document).querySelector("button[data-meta-card]")?.scrollIntoView({ block: "center" });
    sec?.setAttribute("data-shot-row", "");
    return true;
  }, row ?? null);
  if (!rowFound) h.skip(`no Home row titled "${row}"`);
  s.row = !!row;
  await h.sleep(900);
  const idx = await page.evaluate((want) => {
    const vw = innerWidth, vh = innerHeight;
    const scope = document.querySelector("[data-shot-row]");
    const all = [...document.querySelectorAll("button[data-meta-card]")];
    const cards = all.map((c) => (scope && !scope.contains(c) ? null : c));
    const ok = cards
      .map((c, i) => ({ i, c }))
      .filter(({ c }) => c)
      .map(({ c, i }) => ({ i, r: c.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.left >= 0 && r.right <= vw && r.top >= 60 && r.bottom <= vh - 40);
    if (want) {
      const w = want.toLowerCase();
      const i = cards.findIndex((c) =>
        c && (c.querySelector("img[alt]")?.getAttribute("alt") || c.getAttribute("aria-label") || c.textContent || "").toLowerCase().includes(w));
      if (i < 0) return -1;
      cards[i].scrollIntoView({ block: "center", inline: "center" });
      return i;
    }
    return (ok[1] ?? ok[0])?.i ?? -1;
  }, title ?? null);
  await h.sleep(600);
  if (idx < 0) h.skip(title ? `no card named "${title}" in that row` : "no fully visible catalog card");
  await page.evaluate((i) => {
    document.querySelectorAll("[data-shot-hover-card]").forEach((e) => e.removeAttribute("data-shot-hover-card"));
    document.querySelectorAll("button[data-meta-card]")[i]?.setAttribute("data-shot-hover-card", "");
  }, idx);
  s.tagged = true;
  await pointAt(page, await page.$("[data-shot-hover-card]"));
  if (!(await h.first("[data-hover-panel='true']", { timeout: 6000 }))) {
    h.skip("the hover card did not open (Settings may use the button or press-and-hold mode)");
  }
  await h.sleep(900); // open animation
}

/** Move the pointer onto the centre of `el` (an ElementHandle) where it sits
 *  now, without the scroll a locator hover does first (that scroll can leave
 *  a card under its row's header). A hover only: nothing is clicked. */
async function pointAt(page, el) {
  const c = await el.evaluate((e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse.move(c.x - 30, c.y - 20);
  await page.mouse.move(c.x, c.y, { steps: 6 });
}

async function unhoverHomeCard(page, h, s) {
  await h.mouseAway();
  if (s.tagged || s.row) {
    await page.evaluate(() =>
      document.querySelectorAll("[data-shot-hover-card], [data-shot-row]").forEach((e) => {
        e.removeAttribute("data-shot-hover-card");
        e.removeAttribute("data-shot-row");
      }));
  }
}

export const shots = [
  // -------------------------------------------------------------------------
  // README (docs/screenshots/*.png, referenced by README.md)
  // -------------------------------------------------------------------------
  {
    name: "home",
    out: "home.png",
    desc: "Aura home screen",
    kind: "readme",
    async steps(page, h) {
      await h.home();
      await h.first("button[data-meta-card]", { timeout: 20000 });
      await h.mouseAway();
    },
  },
  {
    name: "detail",
    out: "detail.png",
    desc: "Title detail page with multi-source ratings and stream sources",
    kind: "readme",
    async steps(page, h) {
      await h.open(h.opts.detail ?? "movie:tt15239678"); // Dune: Part Two
      if (!(await h.waitStreams(20000))) h.log("detail: streams did not list in 20 s, capturing anyway");
      await h.mouseAway();
    },
    async cleanup(page, h) { await h.closeDetail(); },
  },
  {
    name: "story-arcs",
    out: "story-arcs.png",
    desc: "Story Arcs view on the Detail page with arc tiles",
    kind: "readme",
    async steps(page, h, s) {
      await h.open(h.opts.arcs ?? "series:tt0388629"); // One Piece
      // The Seasons | Arcs toggle renders only once arcs resolve (TMDB key needed).
      s.prev = await h.radio("Episode grouping", "Arcs", { timeout: 30000 });
      await h.sleep(1500);
      await h.mouseAway();
    },
    async cleanup(page, h, s) {
      // The grouping is remembered per series: put the user's choice back.
      if (s.prev && s.prev !== "Arcs") await h.radio("Episode grouping", s.prev, { timeout: 2000 }).catch(() => {});
      await h.closeDetail();
    },
  },
  {
    name: "history-scrobble",
    out: "history-scrobble.png",
    desc: "History page grouped by day, with the Scrobble All action",
    kind: "readme",
    async steps(page, h) {
      await h.rail("History");
      if (!(await h.first(".aura-content-card", { timeout: 15000 }))) h.skip("History is empty");
      await h.mouseAway();
    },
    async mask(page, h) { await h.mask(historyFiller); },
  },
  {
    name: "live-tv",
    out: "live-tv.png",
    desc: "Live TV program guide with now-line and channel grid",
    kind: "readme",
    async steps(page, h, s) {
      await h.rail("Live TV");
      s.prev = await h.radio("Live TV view", "Guide", { timeout: 10000 });
      await h.sleep(2000); // the guide lays out after the EPG parse
      await h.mouseAway();
    },
    async cleanup(page, h, s) {
      if (s.prev && s.prev !== "Guide") await h.radio("Live TV view", s.prev, { timeout: 2000 }).catch(() => {});
    },
  },

  // Playback shots: --playback only. One session serves all four (the first
  // starts it, paused in the first minutes); capture.mjs ends it after the last one.
  {
    name: "player",
    out: "player.png",
    desc: "Aura player with subtitles, the Anime4K upscaler and transport controls",
    kind: "readme",
    playback: true,
    async steps(page, h) { await h.ensurePaused(); },
    async beforeGrab(page, h) { await h.revealControls(); },
  },
  {
    name: "subtitle-sync",
    out: "subtitle-sync.png",
    desc: "Live Subtitle Sync panel with a cue list in the player",
    kind: "readme",
    playback: true,
    crop: "[data-subtitle-sync-panel]",
    pad: 20,
    maxWidth: 1120,
    async steps(page, h, s) {
      await h.ensurePaused();
      await h.revealControls();
      const subs = await h.first(".aura-player-bar button[aria-label='Subtitle track']", { timeout: 4000 });
      if (!subs) h.skip("no Subtitle track button in the player bar");
      await subs.click();
      s.menuOpen = true;
      const live = await h.first("button:has-text('Live sync')", { timeout: 4000 });
      if (!live) h.skip("no Live sync entry (no subtitle track on this file?)");
      await live.click();
      s.menuOpen = false;
      if (!(await h.first("[data-subtitle-sync-panel]", { timeout: 8000 }))) {
        h.skip("the Live Subtitle Sync panel did not open");
      }
      s.panelOpen = true;
      // The cue list (and its search box) shows once the track's lines load;
      // an embedded track is extracted first, which can take a while.
      if (!(await h.first("[data-subtitle-sync-panel] [data-aura-search]", { timeout: 30000 }))) {
        h.log("subtitle-sync: cues still loading after 30 s, capturing anyway");
      }
      await h.sleep(1000);
    },
    async cleanup(page, h, s) {
      if (s.menuOpen) {
        // Toggle the track menu shut with its own button (Escape here would
        // reach the player and exit playback).
        await page.evaluate(() => document.querySelector(".aura-player-bar button[aria-label='Subtitle track']")?.click());
      }
      if (s.panelOpen) {
        await page.evaluate(() =>
          document.querySelector("[data-subtitle-sync-panel] button[aria-label='Close']")?.click());
      }
      await h.sleep(300);
    },
  },
  {
    name: "watch-together",
    out: "watch-together.png",
    desc: "Watch Party panel with member roster and room code",
    kind: "readme",
    playback: true,
    crop: "[role='dialog'][aria-label='Watch Party']",
    pad: 16,
    maxWidth: 688,
    async steps(page, h) {
      // The tool never creates or joins a room: set one up yourself first
      // (README "Watch Party") or the panel shows its Create / Join face.
      await h.ensurePaused();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("aura:open-watch-together")));
      if (!(await h.first("[role='dialog'][aria-label='Watch Party']", { timeout: 5000 }))) {
        h.skip("the Watch Party panel did not open");
      }
      await h.sleep(600);
    },
    async cleanup(page, h) {
      if (await h.visible("[role='dialog'][aria-label='Watch Party']")) await h.escape();
    },
  },
  {
    name: "eos-spotlight",
    out: "eos-spotlight.png",
    desc: "End of Season Spotlight with next-up card",
    kind: "readme",
    playback: true,
    async steps(page, h, s) {
      await h.ensurePaused();
      s.code = await page.evaluate(() => document.querySelector(".aura-player-title-code")?.textContent?.trim() ?? "");
      // The end screen without reaching the end: the same window event the
      // end-of-stream detectors raise. mpv is already paused, so nothing plays.
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("aura:eos-detected")));
      const dlg = await h.first("[role='dialog'][aria-modal='true']", { timeout: 4000 });
      if (!dlg) h.skip("the End of Season Spotlight did not open");
      s.open = true;
      // CANCEL the auto-advance countdown at once (any pointer move or key
      // does): left alone it would play the NEXT, unwatched episode. Its
      // shortest delay is 5 s.
      await page.mouse.move(200, 200);
      await page.mouse.move(230, 220);
      await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointermove")));
      // Wait out "Finding the next episode" (a read-only lookup).
      const end = Date.now() + 20000;
      while (Date.now() < end) {
        const label = await dlg.getAttribute("aria-label").catch(() => null);
        if (label && label !== "Finding the next episode") break;
        await h.sleep(300);
      }
      await page.mouse.move(240, 230);
    },
    async mask(page, h) {
      await h.mask(upNextFiller, EPISODE_ART);
      await h.sleep(400); // the placeholder image decodes
    },
    async beforeGrab(page) {
      // One more cancel signal right before the grab (the latch is per mount;
      // this costs nothing if it already holds).
      await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointermove")));
    },
    async cleanup(page, h, s) {
      if (s.open &&(await h.visible("[role='dialog'][aria-modal='true']"))) await h.escape();
      const code = await page.evaluate(() => document.querySelector(".aura-player-title-code")?.textContent?.trim() ?? "");
      if (s.code && code && code !== s.code) {
        h.log(`WARNING: the player moved from ${s.code} to ${code}; ending playback now`);
        await h.endPlayback();
      }
    },
  },

  // -------------------------------------------------------------------------
  // Feature crops (release notes; run with --only <name> --release vX.Y.Z)
  // -------------------------------------------------------------------------
  {
    name: "anilist-block",
    out: "anilist-block.png",
    desc: "Detail hero with the meta strip and Your AniList dock on an anime",
    kind: "feature",
    crop: "[data-shot-hero]",
    pad: 18,
    maxWidth: 1400,
    async steps(page, h) {
      await h.open(h.opts.anime ?? "series:tt22248376"); // Frieren
      const dock = await h.first("[role='group'][aria-label^='Your AniList']:not([aria-busy='true'])", { timeout: 20000 });
      if (!dock) h.skip("no Your AniList dock (not anime, or AniList not connected)");
      // Crop the hero identity column: logo, meta strip, ratings, actions.
      await page.evaluate(() => {
        const d = document.querySelector("[role='group'][aria-label^='Your AniList']");
        const col = d?.closest(".text-center");
        if (col) col.setAttribute("data-shot-hero", "");
      });
      await h.sleep(1200);
      await h.mouseAway();
    },
    async cleanup(page, h) {
      await page.evaluate(() => document.querySelectorAll("[data-shot-hero]").forEach((e) => e.removeAttribute("data-shot-hero"))).catch(() => {});
      await h.closeDetail();
    },
  },
  {
    name: "search-report",
    out: "search-report.png",
    desc: "The search report open from the streams count: what was filtered out and how each addon did",
    kind: "feature",
    crop: ["[data-shot-streams-head]", "[role='dialog'][aria-label='Search report']"],
    pad: 14,
    async steps(page, h, s) {
      await h.open(h.opts.detail ?? "movie:tt15239678"); // Dune: Part Two
      const count = await h.first("button.aura-detail-count.is-button", { timeout: 60000 });
      if (!count) h.skip("no search report (no addon sent any messages)");
      await page.evaluate(() => document.querySelector("button.aura-detail-count.is-button")
        ?.closest(".aura-detail-head")?.setAttribute("data-shot-streams-head", ""));
      await h.sleep(1200);
      await count.click(); // opens the report only
      s.open = true;
      if (!(await h.first("[role='dialog'][aria-label='Search report']", { timeout: 5000 }))) h.skip("the report did not open");
      await h.sleep(900);
      await h.mouseAway();
    },
    async mask(page, h) { await h.mask(searchReportFiller); },
    async cleanup(page, h, s) {
      if (s.open && (await h.visible("[role='dialog'][aria-label='Search report']"))) await h.escape();
      await page.evaluate(() => document.querySelectorAll("[data-shot-streams-head]").forEach((e) => e.removeAttribute("data-shot-streams-head"))).catch(() => {});
      await h.closeDetail();
    },
  },
  {
    name: "stream-marks",
    out: "stream-marks.png",
    desc: "Streams with their marks in a strip across the top of the quality box",
    kind: "feature",
    crop: ["[data-shot-marked='0']", "[data-shot-marked='1']"],
    pad: 0,
    async steps(page, h) {
      await h.open(h.opts.detail ?? "movie:tt15239678"); // Dune: Part Two
      if (!(await h.first(".aura-stream-row .aura-stream-marks", { timeout: 60000 }))) h.skip("no stream on this title has a mark");
      await h.sleep(2500); // late addons can still push rows
      // The first marked row and the one after it, whole and in view.
      await page.evaluate(() => {
        const rows = [...document.querySelectorAll(".aura-stream-row")];
        const i = rows.findIndex((r) => r.querySelector(".aura-stream-marks"));
        rows[i]?.scrollIntoView({ block: "center" });
        rows.slice(i, i + 2).forEach((r, n) => r.setAttribute("data-shot-marked", String(n)));
      });
      await h.sleep(600);
      await h.mouseAway();
    },
    async cleanup(page, h) {
      await page.evaluate(() => document.querySelectorAll("[data-shot-marked]").forEach((e) => e.removeAttribute("data-shot-marked"))).catch(() => {});
      await h.closeDetail();
    },
  },
  {
    name: "score-menu",
    out: "score-menu.png",
    desc: "AniList score menu with the current score marked",
    kind: "feature",
    crop: ["[data-shot-hero]", "[role='dialog'][aria-label^='Your score']"],
    pad: 18,
    maxWidth: 1400,
    async steps(page, h, s) {
      await h.open(h.opts.anime ?? "series:tt22248376"); // Frieren
      const btn = await h.first("[role='group'][aria-label^='Your AniList'] button[aria-label^='Your score']", { timeout: 20000 });
      if (!btn) h.skip("no rated AniList entry on this title (the menu would show no selection)");
      await page.evaluate(() => {
        const d = document.querySelector("[role='group'][aria-label^='Your AniList']");
        d?.closest(".text-center")?.setAttribute("data-shot-hero", "");
      });
      await btn.click(); // opens the menu only; nothing is written until a score is picked
      s.open = true;
      if (!(await h.first("[role='dialog'][aria-label^='Your score']", { timeout: 5000 }))) h.skip("the score menu did not open");
      await h.sleep(900);
      await h.mouseAway();
    },
    async cleanup(page, h, s) {
      if (s.open && (await h.visible("[role='dialog'][aria-label^='Your score']"))) await h.escape();
      await page.evaluate(() => document.querySelectorAll("[data-shot-hero]").forEach((e) => e.removeAttribute("data-shot-hero"))).catch(() => {});
      await h.closeDetail();
    },
  },
  {
    name: "detail-facts",
    out: "detail-facts.png",
    desc: "Details list grouped into About, Airing, Production and Source material",
    kind: "feature",
    crop: ".aura-facts",
    pad: 12, // more reaches into the Details heading above the list
    viewportH: 1500, // the grouped list is taller than a 900 px window
    maxWidth: 1400,
    async steps(page, h) {
      await h.open(h.opts.anime ?? "series:tt22248376"); // Frieren
      const facts = await h.first(".aura-facts .aura-facts-grid.is-split", { timeout: 20000 });
      if (!facts) h.skip("no grouped Details list in two columns (window too narrow, or no data)");
      await page.evaluate(() => document.querySelector(".aura-facts")?.scrollIntoView({ block: "center" }));
      await h.sleep(2500); // the Source material rows load after the meta
      await h.mouseAway();
    },
    async cleanup(page, h) { await h.closeDetail(); },
  },
  {
    name: "stats-panel",
    out: "stats-panel.png",
    desc: "History Stats panel with time watched, calendar and top titles",
    kind: "feature",
    crop: "[role='dialog'][aria-labelledby]:has(.aura-stats-card)",
    pad: 24,
    maxWidth: 1600,
    // Filler data: a standalone panel over a seeded year of synthetic plays
    // (demoStats.mjs), never the user's own history.
    async steps(page, h, s) {
      await h.rail("History");
      await h.mask(historyFiller); // the page under the dim
      await openDemoStats(page);
      s.open = true;
      if (!(await h.first("[role='dialog'] .aura-stats-card", { timeout: 8000 }))) h.skip("the Stats panel did not open");
      await h.sleep(1800); // charts + posters
      await h.mouseAway();
    },
    async cleanup(page, h, s) {
      if (s.open) await closeDemoStats(page);
    },
  },
  {
    name: "cw-view-all",
    out: "cw-view-all.png",
    desc: "Continue Watching View all popup with every title in progress",
    kind: "feature",
    crop: "[role='dialog'][aria-modal='true']:has(.aura-cw-row, [data-meta-card], img)",
    pad: 24,
    maxWidth: 1600,
    async steps(page, h, s) {
      await h.home();
      const btn = await h.first("section:has(.aura-cw-row) button.aura-row-viewall", { timeout: 15000 });
      if (!btn) h.skip("no Continue Watching View all (the row fits on one line)");
      await btn.click(); // opens a read-only popup
      s.open = true;
      if (!(await h.first("[role='dialog'][aria-modal='true']", { timeout: 5000 }))) h.skip("the popup did not open");
      await h.sleep(1500); // open animation + art
      await h.mouseAway();
    },
    async cleanup(page, h, s) {
      if (s.open && (await h.visible("[role='dialog'][aria-modal='true']"))) await h.escape();
    },
  },
  {
    name: "hover-card",
    out: "hover-card.png",
    desc: "Catalog hover card with synopsis, ratings and cast",
    kind: "feature",
    crop: ["[data-shot-hover-card]", "[data-hover-panel='true']"],
    pad: 24,
    maxWidth: 1600,
    async steps(page, h, s) {
      await hoverHomeCard(page, h, s, { row: h.opts.hoverRow, title: h.opts.hoverTitle });
    },
    async cleanup(page, h, s) { await unhoverHomeCard(page, h, s); },
  },

  // v2.5.2: list freshness (the ring, its tip, the Settings status well)
  {
    name: "lists-hover",
    out: "lists-hover.png",
    desc: "Hover card Your lists block with the AniList and Simkl lines and the freshness ring tip",
    kind: "feature",
    crop: ["[data-hover-panel='true']", "[role='tooltip']"],
    pad: 24,
    async steps(page, h, s) {
      // A title on both lists (`--set listsRow=... listsTitle=...`).
      await hoverHomeCard(page, h, s, {
        row: h.opts.listsRow ?? "AniList Trending Series",
        title: h.opts.listsTitle ?? "Apothecary",
      });
      const sel = "[data-hover-panel='true'] .aura-al-lists .aura-al-ring button";
      if (!(await h.first(sel, { timeout: 8000 }))) h.skip("no Your lists block on that card");
      await h.sleep(1200); // the Simkl line grows in
      // The panel lets the pointer through to the page (unless Alt is held),
      // so the ring's tip opens by focus, with the pointer still on the card.
      // Focus only: a click would check.
      await page.evaluate((sel) => document.querySelector(sel)?.focus({ preventScroll: true }), sel);
      if (!(await h.first("[role='tooltip']", { timeout: 3000 }))) h.skip("the ring tip did not open");
      await h.sleep(400);
    },
    async cleanup(page, h, s) {
      await page.evaluate(() => document.activeElement?.blur?.()).catch(() => {});
      await unhoverHomeCard(page, h, s);
    },
  },
  {
    name: "lists-detail",
    out: "lists-detail.png",
    desc: "Detail page AniList and Simkl rows, each with its freshness ring, and the ring tip",
    kind: "feature",
    crop: ["[data-shot-strip]", "[role='tooltip']"],
    pad: 22,
    async steps(page, h) {
      await h.open(h.opts.anime ?? "series:tt22248376"); // Frieren
      const ok = await page.waitForFunction(() => document.querySelectorAll(".aura-al-c-ring button").length >= 2,
        null, { timeout: 20000 }).then(() => true, () => false);
      if (!ok) h.skip("no AniList and Simkl rows with rings (a service not connected?)");
      // Tag the meta strip: the closest box holding both rings.
      await page.evaluate(() => {
        const rings = [...document.querySelectorAll(".aura-al-c-ring")];
        let box = rings[0];
        while (box && !rings.every((r) => box.contains(r))) box = box.parentElement;
        // Crop the hero identity column (logo, strip, ratings), as anilist-block does.
        (box?.closest(".text-center") ?? box)?.setAttribute("data-shot-strip", "");
      });
      await h.sleep(1200);
      await pointAt(page, await page.$(".aura-al-c-ring button")); // tooltip only
      if (!(await h.first("[role='tooltip']", { timeout: 3000 }))) h.skip("the ring tip did not open");
      await h.sleep(400);
    },
    async cleanup(page, h) {
      await h.mouseAway();
      await page.evaluate(() => document.querySelectorAll("[data-shot-strip]").forEach((e) => e.removeAttribute("data-shot-strip"))).catch(() => {});
      await h.closeDetail();
    },
  },
  {
    name: "fix-match",
    out: "fix-match.png",
    desc: "Detail AniList row's \"By title\" chip (or \"Not matched\") with the Fix match search open",
    kind: "feature",
    crop: ["[data-shot-strip]", "[data-fix-match-menu]"],
    pad: 22,
    viewportH: 1100,
    async steps(page, h) {
      await h.open(h.opts.anime ?? "series:tt40370555"); // Release that Witch
      // The trigger: the "By title" / "Your pick" chip or the "Not matched"
      // segment (the chip's words are joined by a no-break space, hence \s).
      // Opening it only searches; a result is NEVER clicked (that
      // writes a synced pick).
      const ok = await page.waitForFunction(() => [...document.querySelectorAll("button[aria-haspopup='dialog']")]
        .some((b) => /^(By\stitle|Your\spick|Not\smatched)$/.test(b.textContent?.trim() ?? "")), null, { timeout: 20000 })
        .then(() => true, () => false);
      if (!ok) h.skip("no Fix match trigger on the AniList row");
      await page.evaluate(() => {
        const t = [...document.querySelectorAll("button[aria-haspopup='dialog']")]
          .find((b) => /^(By\stitle|Your\spick|Not\smatched)$/.test(b.textContent?.trim() ?? ""));
        t.setAttribute("data-shot-trigger", "");
        let box = t;
        for (let i = 0; i < 6 && box.parentElement; i++) box = box.parentElement;
        (t.closest(".text-center") ?? box).setAttribute("data-shot-strip", "");
      });
      await h.sleep(800);
      await page.click("[data-shot-trigger]");
      const rows = await page.waitForFunction(() => document.querySelectorAll("[data-fix-match-menu] [role='option']").length >= 1,
        null, { timeout: 20000 }).then(() => true, () => false);
      if (!rows) {
        const said = await page.evaluate(() => document.querySelector("[data-fix-match-menu]")?.innerText.replace(/\s+/g, " ").slice(0, 200) ?? "(menu not open)");
        h.skip(`the Fix match search showed no rows: ${said}`);
      }
      await h.mouseAway();
      await h.sleep(1500); // covers load
    },
    async cleanup(page, h) {
      await page.keyboard.press("Escape").catch(() => {});
      await h.sleep(300);
      await page.evaluate(() => document.querySelectorAll("[data-shot-strip],[data-shot-trigger]").forEach((e) => {
        e.removeAttribute("data-shot-strip"); e.removeAttribute("data-shot-trigger");
      })).catch(() => {});
      await h.closeDetail();
    },
  },
  {
    name: "settings-lists",
    out: "settings-lists.png",
    desc: "Settings AniList row with Your list, Queue sync and Import status",
    kind: "feature",
    crop: "[data-settings-row][data-settings-label='AniList']",
    pad: 20,
    async steps(page, h) {
      await h.rail("Settings");
      const row = await h.first("[data-settings-row][data-settings-label='AniList']", { timeout: 10000 });
      if (!row) h.skip("no AniList row in Settings");
      await page.evaluate(() =>
        document.querySelector("[data-settings-row][data-settings-label='AniList']")?.scrollIntoView({ block: "start" }));
      await page.mouse.wheel(0, -80); // a little air above the row
      await h.sleep(1500);
      await h.mouseAway();
    },
    async mask(page, h) { await h.mask(accountFiller); },
  },
];
