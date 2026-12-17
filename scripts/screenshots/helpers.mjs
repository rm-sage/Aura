// Navigation and playback helpers for the screenshot shots (shots.mjs).
//
// Every helper is READ-ONLY with respect to the user's account: it clicks
// navigation (rail rows, cards, Back, segmented view toggles), hovers, scrolls
// and presses Escape. Nothing here rates, favourites, adds, removes, marks
// watched or scrobbles. Where a selector cannot be confirmed it tries a short
// list in order and SKIPS the shot (throws SkipShot) instead of clicking
// something else.
//
// Playback follows the safety rules in README.md ("Playback shots").

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** The user's volume while a playback session has Aura muted (mutePlayer). */
const VOLUME_FILE = path.join(tmpdir(), "aura-screenshots-volume.json");
/** The title whose upscaler the tool switched: { key, was, set }. */
const UPSCALER_FILE = path.join(tmpdir(), "aura-screenshots-upscaler.json");

export class SkipShot extends Error {
  constructor(reason) {
    super(reason);
    this.name = "SkipShot";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Real-watching budgets Aura applies (README "Playback shots"). The tool's
 *  own ceiling is 90 s of unpaused wall time per title, measured from the
 *  click on the stream (so load and buffering count against it too). */
export const PLAY_BUDGET_MAX_S = 90;

export function makeHelpers(page, { log, opts, net, playBudgetS }) {
  const h = {};

  h.log = log;
  h.opts = opts;
  h.sleep = sleep;
  h.skip = (reason) => { throw new SkipShot(reason); };

  // ---------------------------------------------------------------------
  // Waiting
  // ---------------------------------------------------------------------

  /** Network idle-ish: no request in flight for `quietMs`, capped at `maxMs`
   *  (a stream or a long poll can stay open for ever). */
  h.networkIdle = async ({ quietMs = 500, maxMs = 8000 } = {}) => {
    const end = Date.now() + maxMs;
    let quietSince = net.inflight() === 0 ? Date.now() : null;
    while (Date.now() < end) {
      if (net.inflight() === 0) {
        quietSince ??= Date.now();
        if (Date.now() - quietSince >= quietMs) return true;
      } else {
        quietSince = null;
      }
      await sleep(100);
    }
    return false;
  };

  /** Fonts loaded, visible images decoded, then `quietMs` with no DOM
   *  mutation (capped, since a live countdown never goes fully quiet). */
  h.settle = async ({ quietMs = 600, maxMs = 6000, netMaxMs = 8000 } = {}) => {
    await h.networkIdle({ maxMs: netMaxMs });
    await page.evaluate(async ({ quietMs, maxMs }) => {
      const timeout = (ms) => new Promise((r) => setTimeout(r, ms));
      try { await Promise.race([document.fonts.ready, timeout(4000)]); } catch {}
      const vw = innerWidth, vh = innerHeight;
      const visible = [...document.images].filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
      });
      await Promise.race([
        Promise.all(visible.map((img) => {
          if (img.complete) return img.naturalWidth ? img.decode().catch(() => {}) : null;
          return new Promise((r) => {
            img.addEventListener("load", r, { once: true });
            img.addEventListener("error", r, { once: true });
          });
        })),
        timeout(8000),
      ]);
      await new Promise((resolve) => {
        let last = performance.now();
        const start = last;
        const mo = new MutationObserver(() => { last = performance.now(); });
        mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
        const tick = () => {
          const now = performance.now();
          if (now - last >= quietMs || now - start >= maxMs) { mo.disconnect(); resolve(); }
          else setTimeout(tick, 50);
        };
        tick();
      });
    }, { quietMs, maxMs });
  };

  /** First selector of `selectors` with a VISIBLE match, polled until
   *  `timeout`. Returns a Locator, or null. */
  h.first = async (selectors, { timeout = 5000 } = {}) => {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const end = Date.now() + timeout;
    do {
      for (const sel of list) {
        const loc = page.locator(sel);
        const n = await loc.count().catch(() => 0);
        for (let i = 0; i < n; i++) {
          const one = loc.nth(i);
          if (await one.isVisible().catch(() => false)) return one;
        }
      }
      await sleep(150);
    } while (Date.now() < end);
    return null;
  };

  h.visible = async (selector) => !!(await h.first(selector, { timeout: 0 }));

  // ---------------------------------------------------------------------
  // Filler data (DOM only, visual only, restored after the grab)
  // ---------------------------------------------------------------------

  /** Installs `window.__auraShot` in the page: setText / setStyle / setAttr
   *  record each original value so `h.unmask()` can put it back. Nothing is
   *  written to storage, the backend or any account; React may also repaint
   *  over a masked node on its next render, which is harmless. */
  h.maskLib = async () => {
    await page.evaluate(() => {
      if (window.__auraShot) return;
      const undo = [];
      let orig = new Map();
      window.__auraShot = {
        setText(node, text) {
          if (!node || node.nodeValue === text) return;
          if (!orig.has(node)) {
            orig.set(node, node.nodeValue);
            undo.push(() => { node.nodeValue = orig.get(node); });
          }
          node.nodeValue = text;
        },
        /** Replace the visible text of `el` (its first non-empty text node
         *  gets `text`, the others are emptied). */
        setElText(el, text) {
          if (!el) return;
          const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let first = true;
          for (let n = w.nextNode(); n; n = w.nextNode()) {
            if (!n.nodeValue.trim()) continue;
            window.__auraShot.setText(n, first ? text : "");
            first = false;
          }
        },
        setStyle(el, prop, value) {
          if (!el) return;
          const old = el.style.getPropertyValue(prop);
          const pri = el.style.getPropertyPriority(prop);
          undo.push(() => el.style.setProperty(prop, old, pri));
          el.style.setProperty(prop, value, "important");
        },
        setAttr(el, name, value) {
          if (!el) return;
          const had = el.hasAttribute(name);
          const old = el.getAttribute(name);
          undo.push(() => (had ? el.setAttribute(name, old) : el.removeAttribute(name)));
          el.setAttribute(name, value);
        },
        /** Every text node under `root` whose value matches `re`. */
        textNodes(root, re) {
          const out = [];
          const w = document.createTreeWalker(root || document.body, NodeFilter.SHOW_TEXT);
          for (let n = w.nextNode(); n; n = w.nextNode()) if (!re || re.test(n.nodeValue)) out.push(n);
          return out;
        },
        /** A repeatable pseudo-random sequence, so filler is the same every run. */
        rng(seed) {
          let x = seed >>> 0 || 1;
          return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return ((x >>> 0) % 10000) / 10000; };
        },
        restore() {
          while (undo.length) { try { undo.pop()(); } catch {} }
          orig = new Map();
        },
      };
    });
  };

  /** Mask with a page-side function `(lib, arg) => void`. */
  h.mask = async (fn, arg) => {
    await h.maskLib();
    await page.evaluate(([src, a]) => {
      // eslint-disable-next-line no-new-func
      const f = new Function("lib", "arg", `return (${src})(lib, arg);`);
      return f(window.__auraShot, a);
    }, [fn.toString(), arg ?? null]);
  };

  /** Always applied: names that point at the user's own addon instances
   *  (a fork / nightly / personal tag in an addon's display name). */
  h.scrub = async () => {
    await h.mask((lib) => {
      const re = /\s*[([][^()[\]]*\b(fork|nightly|sage'?s)\b[^()[\]]*[)\]]/gi;
      for (const n of lib.textNodes(document.body, /\b(fork|nightly|sage'?s)\b/i)) {
        lib.setText(n, n.nodeValue.replace(re, "").replace(/\bsage'?s\b\s*/gi, ""));
      }
      // The account monogram on the rail's User Panel row (the user's initials).
      for (const el of document.querySelectorAll(".aura-rail-monogram")) lib.setElText(el, "A");
    });
  };

  h.unmask = async () => {
    await page.evaluate(() => window.__auraShot?.restore());
  };


  h.escape = async () => {
    await page.keyboard.press("Escape");
    await sleep(250);
  };

  /** Park the (CDP) pointer where it lights nothing in particular. */
  h.mouseAway = async () => {
    const { w, hh } = await page.evaluate(() => ({ w: innerWidth, hh: innerHeight }));
    await page.mouse.move(Math.round(w / 2), Math.round(hh - 4));
  };

  h.hover = async (selector, { timeout = 5000 } = {}) => {
    const loc = await h.first(selector, { timeout });
    if (!loc) h.skip(`nothing to hover for ${JSON.stringify(selector)}`);
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    await loc.hover();
    return loc;
  };

  /** Scroll the page's main scroller (the largest visible scrollable element,
   *  or the document) to `y` CSS px. */
  h.scrollPage = async (y) => {
    await page.evaluate((y) => {
      let best = document.scrollingElement;
      let bestArea = 0;
      for (const el of document.querySelectorAll("*")) {
        if (el.scrollHeight <= el.clientHeight + 4) continue;
        const oy = getComputedStyle(el).overflowY;
        if (oy !== "auto" && oy !== "scroll") continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const area = r.width * r.height;
        if (area > bestArea) { best = el; bestArea = area; }
      }
      best?.scrollTo({ top: y, behavior: "instant" });
    }, y);
    await sleep(300);
  };

  // ---------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------

  h.inPlayer = async () => h.visible(".aura-player-bar");

  /** Close an open Detail page (its Back button). */
  h.closeDetail = async () => {
    for (let i = 0; i < 3; i++) {
      const back = await h.first("button.aura-nav-back[aria-label='Back']", { timeout: 0 });
      if (!back) return;
      await back.click();
      await sleep(400); // DETAIL_EXIT_MS is 220 ms
    }
  };

  /** Click the rail row whose accessible name is `label` (or starts with
   *  "<label>,", as the Watch Party row's live name does). */
  h.rail = async (label) => {
    if (await h.inPlayer()) h.skip(`rail("${label}") while the player is up`);
    await h.closeDetail();
    const rows = page.locator("[data-aura-rail] button[aria-label]");
    const n = await rows.count();
    for (let i = 0; i < n; i++) {
      const row = rows.nth(i);
      const name = (await row.getAttribute("aria-label")) ?? "";
      if (name === label || name.startsWith(`${label},`)) {
        if (!(await row.isVisible())) continue;
        await row.click();
        await sleep(350);
        return row;
      }
    }
    h.skip(`no rail row named "${label}"`);
  };

  const SEARCH_INPUT = "input[data-aura-search][aria-label='Global search']";

  /** Home, with any committed search cleared. */
  h.home = async () => {
    await h.rail("Home");
    const input = await h.first(SEARCH_INPUT, { timeout: 4000 });
    if (input && (await input.inputValue().catch(() => ""))) {
      await input.click();
      await page.keyboard.press("Escape"); // non-empty: clears the query
      await sleep(200);
      await page.keyboard.press("Escape"); // empty: closes and blurs
      await sleep(300);
    }
    await h.scrollPage(0);
  };

  /** Search from Home's search bar and open the best result's Detail page.
   *  Note: a committed query is saved to the search recents, which Aura's
   *  cloud sync carries; that is the one write a search makes. */
  h.search = async (query) => {
    await h.home();
    const input = await h.first(SEARCH_INPUT, { timeout: 6000 });
    if (!input) h.skip("Home search box not found");
    await input.click();
    await input.fill(query);
    await page.keyboard.press("Enter");
    await sleep(800); // let the search view replace Home's rows first
    const q = query.toLowerCase();
    const end = Date.now() + 30000;
    let picked = false;
    while (Date.now() < end) {
      // Tag the chosen card in the page and click it by that tag, so the
      // click can never land on a different card than the one matched.
      picked = await page.evaluate((q) => {
        document.querySelectorAll("[data-shot-pick]").forEach((e) => e.removeAttribute("data-shot-pick"));
        const cards = [...document.querySelectorAll("button[data-meta-card]")].filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const nameOf = (b) => (b.querySelector("img[alt]")?.getAttribute("alt") || b.textContent || "").toLowerCase();
        const hit = cards.find((b) => nameOf(b).trim() === q) ?? cards.find((b) => nameOf(b).includes(q));
        if (!hit) return false;
        hit.setAttribute("data-shot-pick", "");
        return true;
      }, q);
      if (picked) break;
      await sleep(400);
    }
    if (!picked) h.skip(`no search result whose name contains "${query}"`);
    const card = page.locator("button[data-meta-card][data-shot-pick]").first();
    await card.scrollIntoViewIfNeeded().catch(() => {});
    await card.click();
    await page.evaluate(() =>
      document.querySelectorAll("[data-shot-pick]").forEach((e) => e.removeAttribute("data-shot-pick"))).catch(() => {});
    const back = await h.first("button.aura-nav-back[aria-label='Back']", { timeout: 15000 });
    if (!back) h.skip(`Detail page for "${query}" did not open`);
    await h.mouseAway();
    await sleep(800);
  };

  /** Open a title's Detail page with NO write: an id ("tt0388629",
   *  "kitsu:1234", optionally "series:" / "movie:" first) goes through the
   *  app's own `aura:open-meta` event (what a notification row fires), so
   *  nothing reaches the synced search recents. Anything else is a name and
   *  falls back to h.search (which does save the query to the recents). */
  h.open = async (ref) => {
    const m = /^(?:(series|movie|anime):)?((?:tt\d+)|(?:[a-z]+:[\w.-]+))$/i.exec(String(ref).trim());
    if (!m) return h.search(ref);
    const [, mediaType, metaId] = m;
    await h.home();
    await page.evaluate(({ metaId, mediaType }) => {
      window.dispatchEvent(new CustomEvent("aura:open-meta", { detail: { metaId, mediaType } }));
    }, { metaId, mediaType: mediaType?.toLowerCase() });
    const back = await h.first("button.aura-nav-back[aria-label='Back']", { timeout: 20000 });
    if (!back) h.skip(`Detail page for ${ref} did not open`);
    await h.mouseAway();
    await sleep(1500); // meta + ratings fill in
  };

  /** Pick a radio in a SegmentedControl by group label and visible text.
   *  Returns the previously checked option's text (to restore it). */
  h.radio = async (groupLabel, text, { timeout = 8000 } = {}) => {
    const group = await h.first(`[role='radiogroup'][aria-label='${groupLabel}']`, { timeout });
    if (!group) h.skip(`no "${groupLabel}" control`);
    const prev = (await group.locator("[role='radio'][aria-checked='true']").first().textContent().catch(() => null))?.trim() ?? null;
    const opt = group.locator("[role='radio']", { hasText: text }).first();
    if (!(await opt.count())) h.skip(`"${groupLabel}" has no "${text}" option`);
    if ((await opt.getAttribute("aria-checked")) !== "true") await opt.click();
    await sleep(400);
    return prev;
  };

  /** Wait for streams to list on an open Detail page (best effort). */
  h.waitStreams = async (timeout = 20000) =>
    !!(await h.first(".aura-stream-row:not([aria-busy='true'])", { timeout }));

  // ---------------------------------------------------------------------
  // Playback (README "Playback shots": already watched, seek only, under
  // 90 s unpaused, pause before capturing, never the end, never a write)
  // ---------------------------------------------------------------------

  // The requested budget is the one enforced (no floor): README tells the
  // user to set it under a lowered scrobble start warmup, so raising it
  // silently would break that promise. A budget too short for the load and
  // seek just trips the watchdog, which pauses and skips the playback shots.
  const budgetS = Math.min(PLAY_BUDGET_MAX_S, playBudgetS > 0 ? playBudgetS : 75);
  // accumMs + (now - runningSince) is the unpaused wall time of the whole run.
  // It is never reset: one run gets ONE budget, even across sessions.
  const play = {
    started: false, ended: false, failed: null, expect: null,
    accumMs: 0, runningSince: 0, timer: null, busy: false, warned: false,
    pauseClickAt: 0,
  };
  h.playState = play;

  const PAUSE_BTN = ".aura-player-bar button[aria-label='Pause']";
  const PLAY_BTN = ".aura-player-bar button[aria-label='Play']";

  const markRunning = () => { if (!play.runningSince) play.runningSince = Date.now(); };
  const markPaused = () => {
    if (play.runningSince) { play.accumMs += Date.now() - play.runningSince; play.runningSince = 0; }
  };

  // mpv answers a pause asynchronously (later still right after a seek) and
  // the button keeps its Pause label until that lands, so a second click
  // inside this window would toggle the player back to PLAYING.
  const PAUSE_RECLICK_MS = 1500;
  /** Click Pause unless a click (from the watchdog or pausePlayback) may
   *  still be in flight. Returns whether it clicked. */
  const clickPause = async () => {
    if (play.pauseClickAt && Date.now() - play.pauseClickAt < PAUSE_RECLICK_MS) return false;
    const at = Date.now();
    const clicked = await page.evaluate((sel) => {
      const btn = document.querySelector(sel);
      btn?.click();
      return !!btn;
    }, PAUSE_BTN).catch(() => false);
    if (clicked) play.pauseClickAt = at;
    return clicked;
  };

  /** Unpaused seconds so far (load and buffering count; paused time does not). */
  h.playedSeconds = () => (play.accumMs + (play.runningSince ? Date.now() - play.runningSince : 0)) / 1000;

  /** "S01E05..." names exactly season `s` episode `e` (numbers compared, so
   *  S01E100 never passes for S01E10). */
  const sameEpisode = (code, s, e) => {
    const m = /^S(\d+)E(\d+)/.exec(code ?? "");
    return !!m && +m[1] === s && +m[2] === e;
  };

  const readPlayer = () => page.evaluate(({ pause, playBtn }) => ({
    playing: !!document.querySelector(pause),
    paused: !!document.querySelector(playBtn),
    code: document.querySelector(".aura-player-title-code")?.textContent?.trim() || null,
  }), { pause: PAUSE_BTN, playBtn: PLAY_BTN });

  /** Watchdog, every 250 ms for the whole session (not just until the first
   *  pause): it keeps the unpaused clock from the player's own Play / Pause
   *  state, and pauses (never plays) the moment the budget is spent, playback
   *  resumes after the budget, or the player moves to a different episode
   *  (an auto-advance would be an UNWATCHED episode). */
  const watchdog = async () => {
    if (!play.started || play.busy) return;
    play.busy = true;
    try {
      const st = await readPlayer();
      if (st.playing) markRunning();
      else if (st.paused) markPaused();
      // Neither: loading, or a screen over the bar; the clock keeps its state.
      const exp = play.expect;
      const wrong = exp?.code && st.code && !sameEpisode(st.code, exp.season, exp.episode);
      const over = h.playedSeconds() >= budgetS;
      if (wrong || over) {
        // The clock stops only when the player SHOWS paused (the markPaused
        // above on a later tick), never on the click itself: an unlanded pause
        // is still unpaused watch time.
        if (st.playing) await clickPause();
        const why = wrong ? `the player moved to ${st.code} (expected ${exp.code})` : `watch budget of ${budgetS} s reached`;
        play.failed ??= why;
        if (!play.warned) { play.warned = true; log(`WATCHDOG: ${why}: pausing`); }
      }
    } catch {
      // The page is mid-navigation; the next tick retries.
    } finally {
      play.busy = false;
    }
  };

  /** The bar's "8:21 / 23:50" in seconds, and whether the loading screen is up. */
  const readTime = () => page.evaluate(() => {
    const m = /(\d+(?::\d\d){1,2})\s*\/\s*(\d+(?::\d\d){1,2})/.exec(document.querySelector(".aura-player-bar")?.textContent ?? "");
    if (!m) return null;
    const s = (t) => t.split(":").reduce((a, x) => a * 60 + Number(x), 0);
    const loading = [...document.querySelectorAll("div, span, p")].some((e) => !e.childElementCount
      && /^loading(…|\.\.\.)$/i.test(e.textContent?.trim() ?? "") && e.getClientRects().length > 0
      && (!e.checkVisibility || e.checkVisibility({ opacityProperty: true })));
    return { pos: s(m[1]), dur: s(m[2]), loading };
  }).catch(() => null);

  /** Pause if playing. Never presses Play. */
  h.pausePlayback = async () => {
    // A synthetic click straight on the Pause button (never a key: Space
    // toggles and could press Play). mpv answers the pause asynchronously
    // (and later still right after a seek), so the state is re-read for up
    // to ~3 s; a second click only after 1.5 s still showing Pause (a click
    // racing a late state update could toggle it back to playing). clickPause
    // also holds off while a watchdog click is in flight.
    let st = { playing: false, paused: false };
    for (let i = 0; i < 6; i++) {
      if (i === 0 || i === 3) await clickPause();
      await sleep(500);
      st = await readPlayer().catch(() => ({ playing: false, paused: false }));
      if (st.paused && !st.playing) { markPaused(); return true; }
    }
    log(`pause not confirmed: playing=${st.playing} paused=${st.paused}`);
    return false;
  };

  // Playback shots are ALWAYS muted (the user's rule). Aura applies the saved
  // volume on every load, so the saved one goes to 0 BEFORE the stream is
  // clicked: no sound at all, not even in the first second. The user's own
  // volume is kept in `savedVolume` AND in VOLUME_FILE, so a run that is killed
  // is put right by the next one (healVolume) instead of reading 0 as theirs.
  let savedVolume = null;
  const invoke = (cmd, a) => page.evaluate(([c, x]) => window.__TAURI_INTERNALS__.invoke(c, x), [cmd, a]);
  const readVolume = async () => (await invoke("get_settings")).last_volume;
  const keptVolume = () => {
    try {
      const v = JSON.parse(readFileSync(VOLUME_FILE, "utf8")).volume;
      return typeof v === "number" ? v : null;
    } catch { return null; }
  };
  const restoreVolume = async (v) => {
    await invoke("set_volume", { volume: v }).catch(() => {}); // no mpv yet: the next load applies the saved one
    await invoke("update_settings", { patch: { last_volume: v } });
    const now = await readVolume();
    if (now !== v) throw new Error(`the volume reads ${now}, expected ${v}: set it back to ${v} by hand`);
    rmSync(VOLUME_FILE, { force: true });
    log(`volume back to ${v}`);
  };
  /** The player's own mute button: true muted, false audible, null not there. */
  const playerMuted = () => page.evaluate(() => {
    if (document.querySelector(".aura-player-bar button[aria-label='Unmute']")) return true;
    return document.querySelector(".aura-player-bar button[aria-label='Mute']") ? false : null;
  });
  const mutePlayer = async () => {
    if (savedVolume === null) {
      const v = await readVolume();
      if (typeof v !== "number") h.skip("could not read the volume, so playback could not be muted");
      writeFileSync(VOLUME_FILE, JSON.stringify({ volume: v }));
      savedVolume = v;
    }
    await invoke("update_settings", { patch: { last_volume: 0 } });
    if ((await readVolume()) !== 0) h.skip("the volume did not go to 0, so nothing was played");
    await invoke("set_volume", { volume: 0 }).catch(() => {}); // mpv may not be up yet: the load applies the saved 0
    log(`muted for playback (volume was ${savedVolume})`);
  };
  /** Put the user's volume back. Never while something could still be heard:
   *  the player must be gone, or show paused. Idempotent. */
  h.unmutePlayer = async () => {
    if (savedVolume === null) return;
    const st = await readPlayer();
    if (st.playing || (!st.paused && (await h.inPlayer()))) {
      throw new Error(`the player is still up, so it stays muted. Close it and set the volume back to ${savedVolume} (or run the tool again)`);
    }
    await restoreVolume(savedVolume);
    savedVolume = null;
  };
  /** At the start of a run: undo the mute of an earlier run that was killed. */
  h.healVolume = async () => {
    const v = keptVolume();
    if (v === null) return;
    if (await h.inPlayer()) h.skip(`an earlier run left the player open and muted: close it, then run again (volume was ${v})`);
    if ((await readVolume()) === 0) await restoreVolume(v);
    else rmSync(VOLUME_FILE, { force: true }); // the user already changed it
  };

  // Ctrl+C: nothing new may start playing, and the steps in flight give up at
  // their next check; capture.mjs's own finally then does the one cleanup.
  let stopped = false;
  h.interrupt = () => {
    stopped = true;
    play.failed ??= "interrupted";
    if (play.started) void h.pausePlayback().catch(() => {});
  };
  const notStopped = () => { if (stopped) h.skip("interrupted"); };

  /** Leave the player (and the EOS screen if it is up). */
  h.endPlayback = async () => {
    if (!play.started) {
      if (play.timer) { clearInterval(play.timer); play.timer = null; }
      return;
    }
    // The watchdog stays armed until the player is gone.
    await h.pausePlayback().catch(() => {});
    for (let i = 0; i < 3; i++) {
      if (!(await h.visible("[role='dialog'][aria-modal='true']"))) break;
      await h.escape();
    }
    const exit = await h.first("button[aria-label='Exit playback']", { timeout: 1500 });
    if (exit) {
      await page.evaluate(() => document.querySelector("button[aria-label='Exit playback']")?.click());
    } else if (await h.inPlayer()) {
      await h.escape();
    }
    await sleep(800);
    markPaused();
    if (play.timer) { clearInterval(play.timer); play.timer = null; }
    log(`playback ended after ${h.playedSeconds().toFixed(1)} s unpaused`);
    play.started = false;
    play.ended = true;
  };

  const abort = async (why) => {
    play.failed = why;
    log(`ABORT playback: ${why}`);
    await h.endPlayback().catch(() => {});
    h.skip(why);
  };

  /** Read the History page and pick what to play: something already watched,
   *  and EPISODE 1 of it unless --set play= names an episode (a public image
   *  must not spoil anything). The card returned is only the way to the title's
   *  page: `badge` says the episode itself has no History row, so its own
   *  "Watched" tick has to be there before it is played. */
  const pickFromHistory = async () => {
    await h.rail("History");
    await sleep(600);
    const ok = await h.first(".aura-content-card", { timeout: 15000 });
    if (!ok) h.skip("History has no cards");
    const want = (opts.play ?? "").trim().toLowerCase();
    const kind = (opts.playKind ?? "series").toLowerCase(); // series | movie | any
    const named = /\bs\d+e\d+$/.test(want);
    // The list mounts only the cards near the screen, so use the page's own
    // search (local to the page, nothing is saved).
    const query = want || (kind === "series" ? "S01E01" : "");
    if (query) {
      const box = await h.first("input[aria-label='Search history by title or episode']", { timeout: 4000 });
      if (!box) h.skip("the History search box was not found");
      searched = true;
      await box.fill(query);
      await sleep(900);
    }
    const cards = await page.evaluate(() =>
      [...document.querySelectorAll(".aura-content-card")].map((c, i) => {
        const r = c.getBoundingClientRect();
        const name = c.querySelector(".aura-poster-title")?.textContent?.trim() ?? "";
        const ep = c.querySelector("p[title]")?.getAttribute("title") ?? "";
        const ps = c.querySelectorAll("p");
        const meta = ps[ps.length - 1]?.textContent ?? "";
        const skipped = [...c.querySelectorAll("span")].some((s) => s.textContent?.trim() === "Skipped");
        return { i, name, ep, meta, skipped, visible: r.width > 0 && r.height > 0 };
      }));
    const parsed = cards
      .filter((c) => c.visible && !c.skipped && c.name)
      .map((c) => {
        const m = /^S(\d+)E(\d+)/.exec(c.ep);
        const movie = !c.ep && /\bmovie\b/i.test(c.meta);
        return { ...c, season: m ? +m[1] : null, episode: m ? +m[2] : null, code: m ? m[0] : null, movie };
      })
      .filter((c) => c.code || c.movie)
      .filter((c) => !want || `${c.name} ${c.code ?? ""}`.toLowerCase().includes(want))
      .filter((c) => kind === "any" || (kind === "movie" ? c.movie : !!c.code));
    if (!parsed.length) {
      h.skip(`no watched ${kind === "any" ? "title" : kind} in the visible History${want ? ` matching "${opts.play}"` : ""}`);
    }
    const card = parsed[0];
    if (card.movie || named) return card;
    const own = parsed.filter((c) => c.name === card.name && c.code);
    const first = own.find((c) => c.season === 1 && c.episode === 1);
    if (first) return first;
    // The earliest play opens the page on the earliest season.
    const earliest = own.sort((a, b) => a.season - b.season || a.episode - b.episode)[0];
    return { ...earliest, season: 1, episode: 1, code: "S01E01", badge: true };
  };

  /** Leave the History page as it was: no search text. */
  let searched = false;
  h.clearHistorySearch = async () => {
    if (!searched || (await h.inPlayer())) return;
    await h.closeDetail();
    await h.rail("History");
    const box = await h.first("input[aria-label='Search history by title or episode']", { timeout: 4000 });
    if (box) await box.fill("");
    searched = false;
  };

  /** --set at=: seconds or m:ss into the file. Always within the first five
   *  minutes (spoilers), and past the first moments (often black). */
  const seekTarget = () => {
    const m = /^(?:(\d+):)?(\d+)$/.exec(String(opts.at ?? "2:00").trim());
    if (!m) h.skip(`--set at= wants seconds or m:ss, got "${opts.at}"`);
    return Math.min(300, Math.max(20, Number(m[1] ?? 0) * 60 + Number(m[2])));
  };

  // Player shots show the upscaler Aura recommends for the video (the user's
  // rule). It is picked in the player's own menu, which also saves it for the
  // title, so the title's own choice is put back afterwards.
  const upscalerChoices = async () => {
    const all = await invoke("get_all_title_state");
    return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.shader ?? null]));
  };
  const pickRecommendedUpscaler = async () => {
    const pill = "button.aura-player-pill[title^='Upscal']";
    const clickPill = () => page.evaluate((s) => document.querySelector(s)?.click(), pill);
    const pillName = () => page.evaluate((s) => document.querySelector(s)?.textContent?.trim() ?? "", pill);
    // Click the row tagged "Recommended" (Anime4K modes are in a submenu).
    const clickTagged = () => page.evaluate(() => {
      const rows = [...document.querySelectorAll("[data-player-menu-panel] button.aura-glass-row")];
      const row = rows.find((r) => [...r.querySelectorAll("*")].some((e) => !e.childElementCount && e.textContent?.trim() === "Recommended"));
      if (row) { row.click(); return true; }
      rows.find((r) => r.getAttribute("aria-haspopup") && /^Anime4K/.test(r.textContent ?? ""))?.click();
      return false;
    });
    const before = await upscalerChoices();
    await clickPill();
    let done = false;
    for (let i = 0; i < 20 && !done; i++) {
      await sleep(300);
      done = await clickTagged();
    }
    if (!done) {
      if (await h.visible("[data-player-menu-panel]")) await clickPill();
      log("WARNING no upscaler is tagged Recommended, so none was switched on");
      return;
    }
    // Note the old choice as soon as the new one is saved, so a killed run heals.
    for (let i = 0, noted = false; i < 20 && !noted; i++) {
      for (const [key, set] of Object.entries(await upscalerChoices())) {
        if (set === (before[key] ?? null)) continue;
        writeFileSync(UPSCALER_FILE, JSON.stringify({ key, was: before[key] ?? null, set }));
        noted = true;
      }
      if (!noted) await sleep(100);
    }
    await sleep(4000); // the new frame, and the "Upscaler" toast fading
    log(`upscaler: ${await pillName()} (recommended)`);
  };
  /** Put the title's own upscaler choice back, also the one a killed run left.
   *  "None" is what no saved choice means, and a record is only ever merged
   *  into, never removed. A choice made since then is left alone. */
  h.restoreUpscaler = async () => {
    let left;
    try { left = JSON.parse(readFileSync(UPSCALER_FILE, "utf8")); } catch { return; }
    const { key, was, set } = left;
    if ((await upscalerChoices())[key] === set) {
      const cut = key.indexOf(":");
      await invoke("set_title_state", { mediaType: key.slice(0, cut), id: key.slice(cut + 1), patch: { shader: was ?? "None" } });
      log(`upscaler for this title back to ${was ?? "None"}`);
    }
    rmSync(UPSCALER_FILE, { force: true });
  };

  /** Start ONE playback session for the playback shots (idempotent).
   *  Returns once the file is PAUSED a few minutes in (seekTarget). */
  h.ensurePaused = async () => {
    if (play.failed) h.skip(`playback unavailable: ${play.failed}`);
    // One session per run: a second one would spend a second budget on the
    // same title.
    if (play.ended) h.skip("the playback session already ended (one per run)");
    if (play.started) {
      if (!(await h.pausePlayback())) await abort("could not confirm the player is paused");
      return;
    }
    const wanted = seekTarget(); // a bad --set at= stops here, before anything plays
    const pick = await pickFromHistory();
    log(`picked an already-watched ${pick.movie ? "movie" : "episode"} from History: ${pick.name}${pick.code ? ` ${pick.code}` : ""}`);
    play.expect = pick;

    // Open its Detail page from the History card (a single click navigates).
    await page.locator(".aura-content-card").nth(pick.i).click();
    if (!(await h.first("button.aura-nav-back[aria-label='Back']", { timeout: 15000 }))) {
      h.skip("History card did not open a Detail page");
    }
    await sleep(1200);

    if (!pick.movie) {
      // The exact episode row: id ending in :<season>:<episode>, or an anime
      // id with no season part for season 1 (kitsu:123:5). Exactly one match.
      const id = await page.evaluate(({ s, e }) => {
        const rows = [...document.querySelectorAll("[data-episode-id]")];
        const hits = rows.filter((r) => {
          const id = r.getAttribute("data-episode-id") ?? "";
          if (id.endsWith(`:${s}:${e}`)) return true;
          return s === 1 && /^(kitsu|mal|anilist|anidb):\d+:(\d+)$/.test(id) && id.endsWith(`:${e}`);
        });
        return hits.length === 1 ? hits[0].getAttribute("data-episode-id") : null;
      }, { s: pick.season, e: pick.episode });
      if (!id) h.skip(`episode row ${pick.code} is not on screen (Detail opened on another season?); pass --set play=<a title> to choose another`);
      if (pick.badge && !(await h.first(`[data-episode-id="${id}"] [aria-label='Watched']`, { timeout: 4000 }))) {
        h.skip(`${pick.name} ${pick.code} is not marked watched; pass --set play="<title> SxxEyy" to choose another`);
      }
      await page.locator(`[data-episode-id="${id}"] >> nth=0`).click();
      await sleep(800);
    }

    if (!(await h.waitStreams(25000))) h.skip("no stream rows for the watched title");
    await sleep(800);

    notStopped();
    await mutePlayer();
    notStopped();
    // Play the first stream. The budget clock starts at this click and the
    // watchdog runs until the player is gone.
    play.started = true;
    markRunning();
    play.timer = setInterval(() => { void watchdog(); }, 250);
    await page.locator(".aura-stream-row:not([aria-busy='true'])").first().click();

    // A resume prompt means the title is IN PROGRESS (Continue Watching), not
    // finished: cancel it (no load happens) and give up rather than play it.
    const end = Date.now() + 45000;
    while (Date.now() < end) {
      if (await h.visible("button:has-text('Start over')")) {
        play.failed = "the title has a resume point (in progress, not watched)";
        // Escape is the prompt's Cancel; it auto-RESUMES after 15 s, so make
        // sure it is gone, and fall through to a full exit if it is not.
        for (let i = 0; i < 3 && (await h.visible("button:has-text('Start over')")); i++) await h.escape();
        if (await h.visible("button:has-text('Start over')") || (await h.inPlayer())) await abort(play.failed);
        markPaused();
        clearInterval(play.timer); play.timer = null;
        play.started = false;
        play.ended = true;
        h.skip(play.failed);
      }
      if (await h.visible(PAUSE_BTN)) break;
      if (play.failed) await abort(play.failed);
      await sleep(200);
    }
    if (!(await h.visible(PAUSE_BTN))) await abort("the player did not start within 45 s");
    // Muted for real? The slider follows mpv with a short lag.
    for (let i = 0; i < 10 && (await playerMuted()) !== true; i++) {
      if (i === 5) await invoke("set_volume", { volume: 0 }).catch(() => {});
      await sleep(200);
    }
    if ((await playerMuted()) !== true) await abort("the player is not muted");

    // Verify it is the title we picked before going any further.
    const shown = await page.evaluate(() => ({
      name: document.querySelector(".aura-player-title h1")?.textContent?.trim() ?? "",
      code: document.querySelector(".aura-player-title-code")?.textContent?.trim() ?? "",
    }));
    if (pick.code && !sameEpisode(shown.code, pick.season, pick.episode)) {
      await abort(`player shows "${shown.code}", expected ${pick.code}`);
    }
    if (pick.movie && shown.name && !shown.name.toLowerCase().includes(pick.name.toLowerCase().slice(0, 12))) {
      await abort(`player shows "${shown.name}", expected "${pick.name}"`);
    }

    // Wait for real playback (the bar, and its Pause button, show while the
    // file still loads: a seek then is lost), then SEEK (a seek adds no watch
    // time) to a moment in the first minutes, through the player's own scrubber.
    const waitPos = async (ok, ms) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
        if (play.failed) await abort(play.failed);
        const t = await readTime();
        if (t && !t.loading && ok(t)) return true;
      }
      return false;
    };
    if (!(await waitPos((t) => t.pos >= 1 && t.dur > 60, 40000))) await abort("the video did not start moving");
    const track = page.locator(".aura-player-bar .aura-scrub-fill").first().locator("xpath=..");
    const box = await track.boundingBox().catch(() => null);
    if (!box) await abort("scrubber not found");
    const dur = (await readTime())?.dur;
    if (!dur) await abort("the player shows no duration");
    const at = Math.min(wanted, dur * 0.5);
    await page.mouse.move(box.x + (box.width * at) / dur, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    // Auto-skip may carry a landing inside the opening on to its end.
    if (!(await waitPos((t) => t.pos >= at - 10 && t.pos <= at + 130, 25000))) await abort(`the seek to ${Math.round(at)} s did not land`);
    await sleep(1500);
    if (!(await h.pausePlayback())) await abort("could not confirm the player paused");
    // The watchdog may have tripped during the seek waits (budget spent, or a
    // different episode); the first shot must not go ahead on that session.
    if (play.failed) await abort(play.failed);
    log(`paused after ${h.playedSeconds().toFixed(1)} s unpaused (budget ${budgetS} s)`);
    notStopped();
    await pickRecommendedUpscaler();
    // AuraSkip goes on scanning while paused, and its card covers the picture
    // until the skip bands are there. Best effort: some files never get any.
    const scanning = () => page.evaluate(() => [...document.querySelectorAll("div, span, p")].some((e) =>
      !e.childElementCount && /^AuraSkip\b.*(Checking themes|check done)/i.test(e.textContent ?? "") && e.getClientRects().length > 0));
    let clear = 0;
    for (const end = Date.now() + 120000; Date.now() < end && clear < 8; await sleep(500)) {
      if (play.failed) await abort(play.failed);
      clear = (await scanning()) ? 0 : clear + 1;
    }
    if (clear < 8) log("AuraSkip is still scanning after 120 s, capturing anyway");
  };

  /** Wiggle the pointer over the video so the paused control bar shows. */
  h.revealControls = async () => {
    const { w, hh } = await page.evaluate(() => ({ w: innerWidth, hh: innerHeight }));
    await page.mouse.move(Math.round(w * 0.5), Math.round(hh * 0.45));
    await page.mouse.move(Math.round(w * 0.52), Math.round(hh * 0.47));
    await sleep(700);
  };

  return h;
}
