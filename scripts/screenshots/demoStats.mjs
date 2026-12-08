// Filler-data Watch stats panel for screenshots.
//
// The real panel draws the user's own watch history (times, totals, the
// calendar of days watched). For a screenshot this mounts a SECOND,
// standalone StatsPanel in the dev page, fed a seeded year of synthetic plays
// over well-known public titles. It imports Aura's own StatsPanel and history
// index through the Vite dev server (the same React instance the app runs),
// so every chart is drawn by the real code. Nothing is written: the synthetic
// list lives only in this root, which is unmounted and removed afterwards.
// Dev server only (`pnpm tauri dev`): a release build has no /src modules.

/** Page-side: mount the demo panel. Returns an error string, or null. */
async function mountDemo(today) {
  const urls = performance.getEntriesByType("resource").map((e) => e.name);
  const dep = (re) => urls.find((u) => re.test(new URL(u).pathname));
  const reactUrl = dep(/\/\.vite\/deps\/react\.js$/);
  const clientUrl = dep(/\/\.vite\/deps\/react-dom_client\.js$/);
  if (!reactUrl || !clientUrl) return "react / react-dom client deps not found (dev server only)";
  const mod = (p) => dep(new RegExp(`^${p.replace(/[.]/g, "\\.")}$`)) ?? p;
  const React = (await import(reactUrl)).default;
  // Vite pre-bundles react-dom/client as CommonJS: the exports sit on default.
  const client = await import(clientUrl);
  const createRoot = client.createRoot ?? client.default?.createRoot;
  if (typeof createRoot !== "function") return "createRoot not found in the react-dom client dep";
  const StatsPanel = (await import(mod("/src/StatsPanel.tsx"))).default;
  const { buildHistoryIndex } = await import(mod("/src/historyIndex.ts"));

  // Seeded generator: the same picture every run.
  let seed = 0x2b5f1d3;
  const rnd = () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return ((seed >>> 0) % 1_000_000) / 1_000_000;
  };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

  // kind: a = anime, s = series, m = movie. w = how often it is picked.
  const titles = [
    { id: "tt22248376", name: "Frieren: Beyond Journey's End", kind: "a", w: 9, len: 1440, eps: 28 },
    { id: "tt0388629", name: "One Piece", kind: "a", w: 8, len: 1440, eps: 1100 },
    { id: "tt12343534", name: "Jujutsu Kaisen", kind: "a", w: 6, len: 1440, eps: 47 },
    { id: "tt13706018", name: "Spy x Family", kind: "a", w: 5, len: 1440, eps: 37 },
    { id: "tt30217403", name: "Dan Da Dan", kind: "a", w: 4, len: 1440, eps: 24 },
    { id: "tt11280740", name: "Severance", kind: "s", w: 6, len: 3000, eps: 19 },
    { id: "tt14452776", name: "The Bear", kind: "s", w: 5, len: 1900, eps: 38 },
    { id: "tt2788316", name: "Shogun", kind: "s", w: 3, len: 3600, eps: 10 },
    { id: "tt15239678", name: "Dune: Part Two", kind: "m", w: 1, len: 9960 },
    { id: "tt15398776", name: "Oppenheimer", kind: "m", w: 1, len: 10800 },
    { id: "tt1856101", name: "Blade Runner 2049", kind: "m", w: 1, len: 9840 },
    { id: "tt6751668", name: "Parasite", kind: "m", w: 1, len: 7920 },
  ];
  const bag = titles.flatMap((t) => Array(t.w).fill(t));
  const epNo = new Map();
  const poster = (id) => `https://images.metahub.space/poster/medium/${id}/img`;

  const entries = [];
  const DAY = 86_400_000;
  const start = new Date(today); start.setHours(0, 0, 0, 0);
  for (let back = 364; back >= 0; back--) {
    const day = new Date(start.getTime() - back * DAY);
    // Busier toward the present, with quiet stretches.
    const p = 0.35 + 0.4 * (1 - back / 364);
    if (rnd() > p) continue;
    const plays = 1 + Math.floor(rnd() * (rnd() < 0.2 ? 6 : 3));
    let hour = 17 + Math.floor(rnd() * 5);
    let minute = Math.floor(rnd() * 60);
    for (let i = 0; i < plays; i++) {
      const t = pick(bag);
      const at = new Date(day); at.setHours(Math.min(23, hour), minute, 0, 0);
      if (at.getTime() > today) break;
      const duration = t.len + Math.floor(rnd() * 120);
      const watched = Math.round(duration * (0.88 + rnd() * 0.12));
      const base = { name: t.name, poster: poster(t.id), played_at: at.toISOString(),
        duration, watched_seconds: watched };
      if (t.kind === "m") {
        entries.push({ ...base, id: t.id, media_type: "movie", season: null, episode: null });
      } else {
        const n = ((epNo.get(t.id) ?? 0) % t.eps) + 1;
        epNo.set(t.id, n);
        entries.push({ ...base, id: `${t.id}:1:${n}`, parent_id: t.id, media_type: "series",
          season: 1, episode: n, episode_title: null });
      }
      minute += Math.round(watched / 60) + 2;
      hour += Math.floor(minute / 60); minute %= 60;
    }
  }
  entries.reverse(); // the store's order: newest first
  const kindOf = new Map(titles.map((t) => [t.id, t.kind]));
  const index = buildHistoryIndex(entries, (_type, id) => {
    const k = kindOf.get(id);
    return { movie: k === "m", series: k === "s", anime: k === "a" };
  });

  const host = document.createElement("div");
  host.setAttribute("data-shot-demo", "");
  document.body.appendChild(host);
  const root = createRoot(host);
  window.__auraShotDemo = () => { try { root.unmount(); } catch {} host.remove(); delete window.__auraShotDemo; };
  root.render(React.createElement(StatsPanel, {
    items: index.items, loaded: true, loadError: null, initialType: "all",
    onClose: () => window.__auraShotDemo?.(), opener: null,
  }));
  return null;
}

export async function openDemoStats(page) {
  const err = await page.evaluate(mountDemo, Date.now());
  if (err) throw new Error(err);
}

export async function closeDemoStats(page) {
  await page.evaluate(() => window.__auraShotDemo?.()).catch(() => {});
}
