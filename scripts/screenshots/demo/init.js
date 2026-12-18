// Page-side init script (runs before the app). The demo data is spliced in below.
(() => {
  const D = __DEMO__;

  // Clock: shifted so "now" is D.now at load, and still running.
  const RealDate = Date, shift = D.now - RealDate.now();
  class DemoDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + shift); }
    static now() { return RealDate.now() + shift; }
  }
  window.Date = DemoDate;

  for (const [k, v] of Object.entries(D.storage)) localStorage.setItem(k, v);

  // No socket ever leaves the page. The relay URL gets a tiny fake room.
  window.__demoSockets = [];
  class DemoSocket extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) {
      super(); this.url = String(url); this.readyState = 0; this.sent = [];
      if (!/\/room\//.test(this.url)) return; // anything else never opens
      window.__demoSockets.push(this);
      setTimeout(() => {
        this.readyState = 1; this.onopen?.({});
        const cid = new URL(this.url).searchParams.get("cid");
        const P = D.party, now = Date.now();
        // A scenario set by the page before it opens the room (the waiting room
        // shots) replaces the roster and the hold; the relay's caps are today's.
        const sc = window.__demoScenario || null;
        // `leader` names another member as host (a member's view); `held` is
        // false for a room that is already playing.
        const held = !!sc && sc.held !== false;
        const lead = (sc && sc.leader) || cid;
        this.push({ t: "welcome", selfId: cid, serverNow: now, leaderId: lead,
          caps: ["react", "tracks", "countdown", "join-page", "avatar"],
          members: sc ? sc.members(cid) : [{ id: "guest001", name: P.guest, videoKey: P.videoKey }, { id: cid, name: P.leader, videoKey: P.videoKey }],
          state: { paused: held, position: held ? 0 : 412, speed: 1, videoKey: P.videoKey, metaId: P.metaId, mediaType: "series",
            title: P.title, streamLabel: P.streamLabel, streamKey: "demo", staging: held, updatedAt: now, driverId: lead } });
        for (const st of sc ? sc.stats : [{ from: "guest001", pct: null, seconds: P.guestBuffer, stalled: false }]) {
          this.push({ t: "stat", ...st });
        }
      }, 50);
    }
    push(o) { this.onmessage?.({ data: JSON.stringify(o) }); }
    send(d) { this.sent.push(d); }
    close() { this.readyState = 3; }
  }
  window.WebSocket = DemoSocket;

  // Tauri IPC. Unknown commands answer null and are listed in __demoUnknown.
  const cbs = new Map(); let cbId = 1, evId = 1;
  window.__demoUnknown = {};
  const probe = () => ({ ok: true, http_status: 200, latency_ms: 24, latency_kind: "ping", cold_ms: 80, rtt_ms: null, error: null });
  const H = {
    get_settings: () => D.settings,
    set_settings_scope: () => D.settings,
    get_session: () => D.session,
    fetch_stremio_account: () => ({ email: D.session.email }),
    get_crash_reporting: () => ({ consent: false, dsn: "" }),
    iptv_fetch_text: ({ url }) => (url.endsWith(".m3u") ? D.m3u : D.xmltv),
    library_get: () => [], list_addons: () => [], get_synced_addons: () => [],
    history_store: () => ({ entries: [], recovered: false, added: [], replaced: [] }),
    downloads_list: () => ({ jobs: [] }),
    sync_status: () => ({ connected: true, total_size: 1200, quota: 1e7,
      namespaces: [{ name: "settings", etag: "x", updated_at: Date.now() - 60000, size: 1200 }] }),
    sync_pull_all: () => ({}),
    service_status: ({ action }) => ({ result: "report", aura: action.aura ? probe() : null, relay: action.relay ? probe() : null,
      addons: (action.addons || []).map(probe), providers: [], checked_at: Date.now() }),
    get_all_title_state: () => ({}), list_user_backups: () => [], list_shader_profiles: () => [],
    // Filler characters with placeholder art (capture-demo serves the pictures).
    anilist_characters: ({ action }) => {
      const all = D.characters || [];
      if (action.kind === "byIds") return { characters: all.filter((c) => action.ids.includes(c.id)) };
      if (action.kind === "search") {
        const q = String(action.query).toLowerCase();
        const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
        const shows = [...new Set(all.map((c) => c.anime))].filter((a) => a.toLowerCase().includes(q)).slice(0, 3);
        return {
          characters: all.filter((c) => c.name.toLowerCase().includes(q)),
          titles: shows.map((a, i) => ({ anilistId: 900 + i, title: a, exact: squash(a) === squash(q),
            characters: all.filter((c) => c.anime === a).map(({ id, name, image, large }) => ({ id, name, image, large })) })),
        };
      }
      const cast = all.filter((c) => c.titleId === action.id);
      return { anilistId: 900000 + cast.length, title: action.title, characters: cast.map(({ id, name, image, large }) => ({ id, name, image, large })) };
    },
    playback_engine_ready: () => true, runtime_dep_present: () => true, story_arcs_available: () => false,
    is_windows_10: () => false, get_stats: () => ({}), get_api_key: () => null,
    "plugin:event|listen": () => evId++, "plugin:event|unlisten": () => null, "plugin:event|emit": () => null,
    "plugin:window|is_maximized": () => true, "plugin:window|is_visible": () => true, "plugin:window|is_focused": () => true,
    "plugin:window|is_minimized": () => false, "plugin:window|is_fullscreen": () => false, "plugin:window|scale_factor": () => 2,
    "plugin:window|inner_size": () => ({ width: 3200, height: 1800 }), "plugin:app|version": () => D.version,
    ...Object.fromEntries(Object.entries(D.answers || {}).map(([k, v]) => [k, () => v])),
  };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    plugins: { path: { sep: "\\", delimiter: ";" } },
    transformCallback(cb) { const id = cbId++; cbs.set(id, cb); return id; },
    unregisterCallback(id) { cbs.delete(id); },
    runCallback(id, d) { cbs.get(id)?.(d); },
    convertFileSrc: (p) => p,
    async invoke(cmd, args) {
      if (cmd in H) return structuredClone(H[cmd](args || {}));
      window.__demoUnknown[cmd] = (window.__demoUnknown[cmd] || 0) + 1;
      return null;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
})();
