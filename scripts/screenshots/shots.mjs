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
//   maxWidth   downscale wider images to this many px
//   cleanup    optional async (page, h, s) => undo view state the steps changed
//
// `s` is a per-shot scratch object shared by steps / beforeGrab / cleanup.
// Titles are overridable with --set key=value (detail, arcs, anime, play,
// playKind). An id value (tt..., kitsu:..., optionally series: / movie:
// first) opens the Detail page with no write; a name goes through the search
// box, which saves it to the synced search recents.

const README_W = 1840; // README shows full-window shots at 920 px: 2x for HiDPI

export const shots = [
  // -------------------------------------------------------------------------
  // README (docs/screenshots/*.png, referenced by README.md)
  // -------------------------------------------------------------------------
  {
    name: "home",
    out: "home.png",
    desc: "Aura home screen on an ultrawide display",
    kind: "readme",
    maxWidth: README_W,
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
    maxWidth: README_W,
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
    maxWidth: README_W,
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
    desc: "History page with multi-select and the Scrobble All action",
    kind: "readme",
    maxWidth: README_W,
    async steps(page, h) {
      await h.rail("History");
      if (!(await h.first(".aura-content-card", { timeout: 15000 }))) h.skip("History is empty");
      await h.mouseAway();
    },
  },
  {
    name: "live-tv",
    out: "live-tv.png",
    desc: "Live TV program guide with now-line and channel grid",
    kind: "readme",
    maxWidth: README_W,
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
  // starts it, paused at ~35%); capture.mjs ends it after the last one.
  {
    name: "player",
    out: "player.png",
    desc: "Aura player with skip bands and transport controls",
    kind: "readme",
    playback: true,
    maxWidth: README_W,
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
    maxWidth: README_W,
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
    pad: 20,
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
    async steps(page, h, s) {
      await h.rail("History");
      const btn = await h.first("button[aria-haspopup='dialog']:has-text('watched')", { timeout: 15000 });
      if (!btn) h.skip("no watched total on History (empty history)");
      await btn.click(); // opens a read-only panel
      s.open = true;
      if (!(await h.first("[role='dialog'] .aura-stats-card", { timeout: 8000 }))) h.skip("the Stats panel did not open");
      await h.sleep(1800); // charts + posters
      await h.mouseAway();
    },
    async cleanup(page, h, s) {
      if (s.open && (await h.visible("[role='dialog'] .aura-stats-card"))) await h.escape();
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
      await h.home();
      if (!(await h.first("button[data-meta-card]", { timeout: 20000 }))) h.skip("no catalog cards on Home");
      // Bring the row fully on screen (a scroll, no write): the row titled
      // `--set hoverRow=...` when given, else the first catalog row.
      const rowFound = await page.evaluate((row) => {
        const sec = row
          ? [...document.querySelectorAll("h2, h3")].find((e) => e.textContent?.trim() === row)?.closest("section")
          : null;
        if (row && !sec) return false;
        (sec ?? document).querySelector("button[data-meta-card]")?.scrollIntoView({ block: "center" });
        sec?.setAttribute("data-shot-row", "");
        return true;
      }, h.opts.hoverRow ?? null);
      if (!rowFound) h.skip(`no Home row titled "${h.opts.hoverRow}"`);
      s.row = !!h.opts.hoverRow;
      await h.sleep(900);
      // The second fully visible catalog card of that row (the first can sit
      // under the rail's shadow).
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
          // `--set hoverTitle=...`: that card, scrolled into the row's view.
          const w = want.toLowerCase();
          const i = cards.findIndex((c) =>
            c && (c.querySelector("img[alt]")?.getAttribute("alt") || c.textContent || "").toLowerCase().includes(w));
          if (i < 0) return -1;
          cards[i].scrollIntoView({ block: "center", inline: "center" });
          return i;
        }
        return (ok[1] ?? ok[0])?.i ?? -1;
      }, h.opts.hoverTitle ?? null);
      await h.sleep(600);
      if (idx < 0) h.skip("no fully visible catalog card");
      // Tag it for the crop union (a DOM attribute on Aura's own page, gone
      // with the next render of that card; nothing is persisted).
      await page.evaluate((i) => {
        document.querySelectorAll("[data-shot-hover-card]").forEach((e) => e.removeAttribute("data-shot-hover-card"));
        document.querySelectorAll("button[data-meta-card]")[i]?.setAttribute("data-shot-hover-card", "");
      }, idx);
      s.tagged = true;
      await page.locator("button[data-meta-card]").nth(idx).hover();
      if (!(await h.first("[data-hover-panel='true']", { timeout: 6000 }))) {
        h.skip("the hover card did not open (Settings may use the button or press-and-hold mode)");
      }
      await h.sleep(900); // open animation
    },
    async cleanup(page, h, s) {
      await h.mouseAway();
      if (s.tagged || s.row) {
        await page.evaluate(() =>
          document.querySelectorAll("[data-shot-hover-card], [data-shot-row]").forEach((e) => {
            e.removeAttribute("data-shot-hover-card");
            e.removeAttribute("data-shot-row");
          }));
      }
    },
  },
];
