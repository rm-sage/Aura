// Aura Watch-Together relay — Cloudflare Worker + Durable Object.
// © 2026 rm-sage. AGPL-3.0-or-later.
//
// A stateless message relay for Aura's Watch-Together rooms. Each room is a
// Durable Object instance (addressed by room code) that holds its members'
// WebSocket connections via the Hibernation API and broadcasts small JSON
// control/presence frames between them — it never sees video, only
// play/pause/seek/title state. One Worker handles unlimited independent
// rooms; the DO sleeps (hibernates) while a party is paused/idle.
//
// Deploy: see ../README.md (wrangler deploy). Aura connects to
//   wss://<your-worker-host>/room/<CODE>?name=<n>&cid=<id>&cs=<secret>&intent=<join|create>&video=<key>&t=<token>&rc=1
// A bare text "ping" is answered "pong" without waking the room. Refusals and
// removals come as close codes: 4401 token, 4403 full, 4404 nobody hosting,
// 4000 replaced by a newer connection, or no heartbeat. A client that does not
// say it reads them (rc=1) gets 401 / 503 for the first two instead.
//
// Optional access control: set an APP_TOKEN secret (wrangler secret put
// APP_TOKEN) and the same value in Aura's Relay settings (Watch Party panel); the Worker
// then rejects any socket whose `t` query param doesn't match. Room codes are
// the primary gate — you need the code to address a room — but APP_TOKEN keeps
// randoms who find the open Worker URL from opening rooms at all.

import { authorizeCid } from "./auth.js";

/** @typedef {{ paused: boolean, position: number, videoKey: string|null,
 *             title: string|null, updatedAt: number, driverId: string|null }} RoomState */

const MAX_MEMBERS = 12; // a watch party, not a broadcast — keep rooms small
// Cap the persisted join-order list so a high-churn room (many different cids
// cycling through) can't grow storage unbounded. Pruned to currently-open
// members + the explicit leader when exceeded.
const MAX_ORDER = 64;

/** Coerce + length-cap a peer-supplied string (defence against a member
 *  flooding the room state / attachment with a huge or non-string value). */
const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : null);
/** Coerce a peer-supplied playback speed to a sane multiplier (0.25x–4x).
 *  Falls back to `prev` (then 1) so a missing/garbage value never desyncs the
 *  room or strands followers at the wrong speed. */
const speedOf = (v, prev) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0.25 && n <= 4 ? n : (typeof prev === "number" ? prev : 1);
};
const MAX_VIDEOKEY = 512;
const MAX_TITLE = 300;
const MAX_NAME = 40;
const MAX_POSTER = 1024;

// What this relay understands beyond the original protocol, sent in `welcome`.
// A client sends a frame of these kinds only when its relay lists it, so an
// older relay (which drops unknown frames) never leaves a feature half on.
//   react      emoji reactions (fixed set, rate-capped per member)
//   tracks     the host's audio / subtitle languages, for "match the host"
//   countdown  a synced start countdown while the host holds the stream
//   join-page  GET /join/<code>: an invite page with an "Open in Aura" button
//   avatar     a member's avatar: an AniList character id or a small uploaded
//              picture (the `avatar` and `avatar-img` frames)
const RELAY_CAPS = ["react", "tracks", "countdown", "join-page", "avatar"];
// The only reactions the relay forwards (anything else is dropped).
const REACTIONS = new Set(["\u{1F44F}", "\u{1F602}", "\u{1F62E}", "\u{1F60D}", "\u{1F525}", "\u{1F631}", "\u{1F622}", "\u{1F389}"]);
// Reactions get their own budget, well below the frame limit (30 a second): a
// held key must not crowd out the host's control and tick frames, which share
// that bucket. Sent in `welcome.reactLimit` so the client keeps inside it.
const REACT_RATE = 6;  // per second, sustained
const REACT_BURST = 15;
// Avatars. The roster carries only a short tag: "al:<AniList character id>"
// (each client looks the picture up itself, so no member hands another an
// address to load) or "c:<8 hex>" for an uploaded picture, which travels in
// its own `avatar-img` frame (the socket attachment holds 2 KB in all). An
// uploaded picture is a small data: image, kept per member in storage while
// they are in the room so a later joiner gets it, and dropped when they leave.
const avatarOf = (v) => (typeof v === "string" && /^(al:[1-9][0-9]{0,8}|c:[0-9a-f]{8})$/.test(v) ? v : null);
const AVATAR_IMG_MAX = 16000; // characters of the data: address (about 12 KB of image)
const AVATAR_IMG_RE = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
const AVATAR_RATE = 0.2; // pictures per second, sustained: one every 5 s
const AVATAR_BURST = 3;
// How long a start countdown runs (the host's client asks; clamped here).
const COUNTDOWN_MIN_MS = 2000;
const COUNTDOWN_MAX_MS = 6000;
const COUNTDOWN_DEFAULT_MS = 3600;

// "Vote to Watch": at most MAX_VOTES concurrent polls, each living VOTE_TTL_MS.
// A poll WINS on unanimous yes (every current member has cast yes), FAILS on
// any no, and EXPIRES after the TTL with no decision. The relay is the
// authority for the tally; clients only render + cast.
const MAX_VOTES = 3;
const VOTE_TTL_MS = 60 * 1000;

// Close codes a refused connect ends with. A rejected upgrade (401 / 503)
// reaches a browser only as a bare 1006, so the socket is accepted just long
// enough to say why. Mirrored in src/watchTogether/store.ts.
const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_ROOM_FULL = 4403;

// A member whose client pings (every 20 s) and then goes quiet this long is
// gone, whatever the socket says. Generous: a sleeping laptop's timers stall.
const STALE_MEMBER_MS = 150 * 1000;
const STALE_SWEEP_MS = 30 * 1000;
// How far the stored position may be from the leader's tick before it is put
// right, and how long a stored pause stands against a playing one.
const TICK_DRIFT_S = 2;
const TICK_OVER_PAUSE_MS = 3000;

/** Answer an upgrade with a socket that only carries a close code. It never
 *  joins a room's hibernation roster, so it has no other effect. */
function refuse(code, reason, frame) {
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  // Belt: the frame, for clients that read it. Suspenders: the close CODE
  // always reaches the browser's onclose even when the frame does not flush.
  if (frame) { try { server.send(JSON.stringify(frame)); } catch { /* closing */ } }
  try { server.close(code, reason); } catch { /* already closing */ }
  return new Response(null, { status: 101, webSocket: client });
}

/** Clients up to 2.5.1 read an accepted socket as "connected" and then retry, so
 *  a close code makes them flicker. They keep the rejected upgrade. */
const readsCloseCodes = (url) => url.searchParams.get("rc") === "1";

export default {
  /** @param {Request} request @param {{ ROOM: DurableObjectNamespace, APP_TOKEN?: string }} env */
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response("aura-watch-relay ok", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    }

    // /join/<code>: the invite page. Plain HTML with a button that opens
    // aura://party/<code>. Never an automatic redirect: browsers drop an
    // unprompted jump to a custom scheme, and a click is what they allow.
    const j = url.pathname.match(/^\/join\/([A-Za-z0-9]{4,16})\/?$/);
    if (j && request.method === "GET") return joinPage(j[1].toUpperCase());

    // /room/<code> — tight match on the generated code shape (4-16 alnum).
    const m = url.pathname.match(/^\/room\/([A-Za-z0-9]{4,16})$/);
    if (!m) return new Response("not found", { status: 404 });

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }

    // Optional shared-token gate (only Aura clients that know APP_TOKEN connect).
    if (env.APP_TOKEN && url.searchParams.get("t") !== env.APP_TOKEN) {
      return readsCloseCodes(url)
        ? refuse(CLOSE_UNAUTHORIZED, "unauthorized")
        : new Response("unauthorized", { status: 401 });
    }

    const code = m[1].toUpperCase();
    const id = env.ROOM.idFromName(code);
    const stub = env.ROOM.get(id);
    return stub.fetch(request);
  },
};

/** The invite page for `code` (already checked to be 4-16 letters and digits,
 *  so it needs no escaping). No script, no outside resources. */
function joinPage(code) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Join the Watch Party ${code}</title>
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(1200px 600px at 50% -10%,#2a2140,#0b0c12 60%);color:#eceaf6;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(92vw,420px);padding:36px 32px;border-radius:24px;background:rgb(20 20 30/.72);box-shadow:inset 0 1px 0 rgb(255 255 255/.08),0 24px 64px rgb(0 0 0/.5);text-align:center}
h1{margin:0 0 6px;font-size:22px;font-weight:650}
p{margin:0;color:rgb(236 234 246/.72)}
.code{margin:22px 0 26px;font:600 30px/1 ui-monospace,"Cascadia Mono",Consolas,monospace;letter-spacing:.18em;color:#fff}
a.open{display:inline-block;padding:12px 26px;border-radius:999px;background:linear-gradient(90deg,#b77cff,#7ff0d0);color:#0b0c12;font-weight:650;text-decoration:none}
a.open:focus-visible{outline:2px solid #fff;outline-offset:3px}
.small{margin-top:22px;font-size:13px}
.small a{color:#c9b6ff}
</style></head>
<body><main>
<h1>You're invited to a Watch Party</h1>
<p>Open it in Aura to join the room.</p>
<div class="code" aria-label="Room code">${code}</div>
<a class="open" href="aura://party/${code}">Open in Aura</a>
<p class="small">Aura not opening? Start it, open Watch Party and enter the code above.<br>
Don't have it yet? <a href="https://github.com/rm-sage/Aura/releases/latest" rel="noopener">Get Aura</a></p>
</main></body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

/** A peer-supplied track description: language and title only, capped. */
function trackOf(v) {
  if (!v || typeof v !== "object") return null;
  const lang = str(v.lang, 16);
  const title = str(v.title, 120);
  return lang || title ? { lang, title } : null;
}

export class Room {
  /** @param {DurableObjectState} state */
  constructor(state, env) {
    this.state = state;
    this.env = env;
    // Leader bookkeeping, lazily loaded from storage (survives hibernation).
    //   order    — cids in join order (append-only); the auto-handoff fallback.
    //   leaderId — the explicit current-leader cid (creator → transfer → bye-handoff).
    /** @type {{ order: string[], leaderId: string|null } | null} */
    this.meta = null;
    // Per-socket frame rate limiter (token bucket per ws). Transient — lost when
    // the DO hibernates, which is fine: a flood keeps the DO awake so the bucket
    // persists for the flood's duration, and legit traffic (ticks ~0.25/s, stats
    // ~0.5/s, controls on user action) never approaches the budget.
    /** @type {Map<WebSocket, { tokens: number, last: number }>} */
    this.rates = new Map();
    /** Reactions' own bucket per socket (REACT_RATE / REACT_BURST). */
    this.reactRates = new Map();
    /** Uploaded avatar pictures' own bucket per socket (AVATAR_RATE / AVATAR_BURST). */
    this.avatarRates = new Map();
    this.lastSweep = 0;
    // Answer a client's heartbeat without waking the room. The runtime also
    // stamps each socket with its last ping, which sweepStale() reads.
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** @param {Request} request */
  async fetch(request) {
    const url = new URL(request.url);
    await this.ensureMeta();

    await this.sweepStale(true);

    // A `join`-intent connect to a room NObody is currently hosting must NOT
    // auto-create: tell the client so it can offer "create it instead". The
    // refusal has zero side effects (no roster slot, no webSocketClose, no
    // state/meta mutation). A missing intent (old client) keeps the legacy
    // auto-create behaviour.
    const openCount = this.state.getWebSockets().filter((s) => s.readyState === 1).length;
    if (url.searchParams.get("intent") === "join" && openCount === 0) {
      const codeMatch = url.pathname.match(/\/room\/([A-Za-z0-9]{4,16})/);
      return refuse(4404, "room not found", { t: "room-not-found", code: codeMatch ? codeMatch[1].toUpperCase() : "" });
    }

    // Stable per-install id (cid) so a reconnect reclaims the same roster slot +
    // leader-election ordering. The cid is VERIFIED against a per-install secret
    // (a seamless, password-free TOFU bearer capability — see auth.js): a cid
    // presented WITHOUT the secret that originally bound it gets a FRESH random
    // identity instead of inheriting the claimed one, so a peer who knows the
    // room code can't connect as someone else's cid to steal their roster slot
    // or leader crown. A legacy client (sends no `cs`) still works: its cid is
    // granted but never bound, so it keeps reconnect identity without protection.
    const rawCid = (url.searchParams.get("cid") || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 16);
    let memberId = rawCid || crypto.randomUUID().slice(0, 8);
    let provenHash = null; // set when the cid is proven by its secret; bound after the room-full check
    const storedHash = rawCid ? this.meta.secrets[rawCid] ?? null : null;
    if (rawCid) {
      const { grant, hash } = await authorizeCid(
        storedHash,
        url.searchParams.get("cs") || "",
      );
      if (!grant) {
        memberId = crypto.randomUUID().slice(0, 8); // failed proof of ownership → new identity
      } else if (hash) {
        provenHash = hash;
      }
    }
    // A client whose transport half-died (no close frame reached us) reconnects
    // with the same cid while its old socket is still OPEN here: without this
    // the roster lists the member twice until the stale socket times out. The
    // client holds one socket at a time, so a same-cid socket is always stale.
    // Only a cid proven against a secret bound BEFORE this request may evict: a
    // first-use bind proves nothing, so an unbound cid could be claimed with any
    // secret to kick its owner.
    if (provenHash && storedHash) {
      for (const s of this.state.getWebSockets()) {
        if (s.readyState !== 1 || (s.deserializeAttachment() || {}).id !== memberId) continue;
        this.rates.delete(s);
        this.reactRates.delete(s);
        this.avatarRates.delete(s);
        try { s.close(4000, "replaced by a newer connection"); } catch { /* already closing */ }
      }
    }

    // Count OPEN sockets only: a just-departed member's socket can linger in
    // CLOSING (see roster()) and would otherwise lock a rejoin out of a full room.
    if (this.state.getWebSockets().filter((s) => s.readyState === 1).length >= MAX_MEMBERS) {
      return readsCloseCodes(url)
        ? refuse(CLOSE_ROOM_FULL, "room full")
        : new Response("room full", { status: 503 });
    }
    // Bind on first use (persisted by saveMeta below). Only once admitted: a
    // refused connect never joins `order`, so its secret would escape the GC.
    if (provenHash) this.meta.secrets[rawCid] = provenHash;
    const member = {
      id: memberId,
      name: str(url.searchParams.get("name"), MAX_NAME) || "Guest",
      videoKey: str(url.searchParams.get("video"), MAX_VIDEOKEY),
      avatar: avatarOf(url.searchParams.get("av")),
    };
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // Attachment survives hibernation: the roster is rebuilt from live sockets.
    server.serializeAttachment(member);

    this.state.acceptWebSocket(server);

    // Track join order (append-only) and seed the creator as the first leader.
    if (!this.meta.order.includes(member.id)) {
      this.meta.order.push(member.id);
      // GC only ever needs ONE pass: the filtered set is (open members + the
      // leader), and MAX_MEMBERS=12 caps concurrent open sockets — so the result
      // is ≤13 entries, always well under MAX_ORDER. No re-check loop needed.
      if (this.meta.order.length > MAX_ORDER) {
        const open = new Set(this.roster().map((m) => m.id));
        this.meta.order = this.meta.order.filter((c) => open.has(c) || c === this.meta.leaderId);
        // Prune bound secrets to the surviving cids so the map can't grow
        // unbounded in a high-churn room. A pruned cid that returns simply
        // re-binds (TOFU) on its next connect.
        const keep = new Set(this.meta.order);
        for (const c of Object.keys(this.meta.secrets)) if (!keep.has(c)) delete this.meta.secrets[c];
      }
    }
    if (!this.meta.leaderId) this.meta.leaderId = member.id; // first member into an empty room = host
    await this.saveMeta();

    // Hand the joiner the current playback state + roster, then tell the room.
    const stateNow = await this.loadState();
    const tracksNow = await this.state.storage.get("tracks");
    server.send(JSON.stringify({
      t: "welcome",
      selfId: member.id,
      serverNow: Date.now(),
      state: stateNow,
      members: this.roster(),
      leaderId: this.effectiveLeader(),
      caps: RELAY_CAPS,
      reactLimit: { rate: REACT_RATE, burst: REACT_BURST },
      // The host's tracks for the title the room is on (older ones are stale).
      tracks: tracksNow && tracksNow.videoKey != null && tracksNow.videoKey === stateNow.videoKey ? tracksNow : null,
    }));
    // Seed the joiner with any open votes — without this they can't see or cast,
    // and (since unanimity counts the whole roster) their silent presence would
    // deadlock every pending poll until the 60 s TTL.
    const votesNow = await this.getVotes();
    if (votesNow.length > 0) {
      server.send(JSON.stringify({ t: "votes", votes: votesNow }));
    }
    // The uploaded pictures of everyone here (their own comes back from the
    // client, which sends it after the welcome).
    try {
      const here = new Set(this.roster().map((m) => m.id));
      const imgs = await this.state.storage.list({ prefix: "avimg:" });
      for (const [key, img] of imgs) {
        const id = key.slice(6);
        if (id !== member.id && here.has(id)) server.send(JSON.stringify({ t: "avatar-img", id, img }));
      }
    } catch { /* pictures are decoration */ }
    this.broadcastMembers();

    return new Response(null, { status: 101, webSocket: client });
  }

  /** @param {WebSocket} ws @param {string|ArrayBuffer} raw */
  async webSocketMessage(ws, raw) {
    // Rate-limit BEFORE any work: a peer flooding control/tick/stat/vote frames
    // would otherwise amplify N-fold to the whole room. Legit traffic never
    // trips this; a flood degrades to silently-dropped frames.
    if (!this.allow(ws)) return;
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return; // ignore malformed frames
    }
    const me = ws.deserializeAttachment() || {};
    await this.ensureMeta(); // leader gating + transfer need the meta loaded
    await this.sweepStale();

    // All peer input is length-capped/coerced; a malformed or oversized frame
    // degrades to a no-op instead of bloating storage or throwing in this
    // hibernatable handler.
    try {
      switch (msg.t) {
        case "hello": {
          // Update name / current video, then refresh the roster for everyone.
          const was = `${me.name}\n${me.videoKey}\n${me.avatar}`;
          if (typeof msg.name === "string") me.name = str(msg.name, MAX_NAME) || me.name;
          if ("videoKey" in msg) me.videoKey = str(msg.videoKey, MAX_VIDEOKEY);
          // An avatar change shares the picture frame's slow bucket: every
          // change makes each member look the new character up on AniList.
          if ("avatar" in msg) {
            const next = avatarOf(msg.avatar);
            if (next !== me.avatar && this.allowAvatar(ws)) me.avatar = next;
          }
          if (`${me.name}\n${me.videoKey}\n${me.avatar}` === was) break; // nothing to tell anyone
          ws.serializeAttachment(me);
          this.broadcastMembers();
          break;
        }
        case "control": {
          // ONLY the leader drives the party's playback (play/pause/seek and
          // the stream identity). A non-leader control frame is dropped — the
          // server-authoritative half of "leader controls playback".
          if (!this.isLeader(me.id)) break;
          // A user play/pause/seek. Drop frames with a non-finite position
          // (a garbage position would yank every viewer to 0).
          const pos = Math.max(0, Number(msg.position)); // NaN stays NaN
          if (!Number.isFinite(pos)) break;
          // The stream IDENTITY (which title + which stream pick) belongs to
          // whoever established the party stream. The client already re-sends it
          // verbatim from non-owners, but fall back to the stored state here too
          // so a frame that omits identity (an old/minimal client) can't null
          // out the party's stream pick for everyone.
          const prev = await this.loadState();
          const next = {
            paused: !!msg.paused,
            position: pos,
            speed: speedOf(msg.speed, prev.speed),
            videoKey: str(msg.videoKey, MAX_VIDEOKEY) ?? me.videoKey ?? prev.videoKey ?? null,
            metaId: str(msg.metaId, MAX_VIDEOKEY) ?? prev.metaId ?? null,
            mediaType: str(msg.mediaType, 32) ?? prev.mediaType ?? null,
            title: str(msg.title, MAX_TITLE) ?? prev.title ?? null,
            streamLabel: str(msg.streamLabel, MAX_TITLE) ?? prev.streamLabel ?? null,
            streamKey: str(msg.streamKey, MAX_VIDEOKEY) ?? prev.streamKey ?? null,
            staging: !!msg.staging,
            updatedAt: Date.now(),
            driverId: me.id ?? null,
          };
          // A running countdown outlives a re-stage of the same stream (a host
          // who reconnects, or swaps the source while held, sends one): only a
          // start, another stream or the end of the hold calls it off.
          if (next.staging && prev.staging && next.videoKey === prev.videoKey && typeof prev.countdownAt === "number") {
            next.countdownAt = prev.countdownAt;
          }
          await this.saveState(next);
          this.broadcast({ t: "control", ...next }, ws);
          break;
        }
        case "tick": {
          if (!this.isLeader(me.id)) break; // drift ticks come from the leader only
          const pos = Math.max(0, Number(msg.position)); // NaN stays NaN
          if (!Number.isFinite(pos)) break;
          // The stored state is what a member who joins or comes back starts from.
          // The last control alone runs ahead of the room by every stall since, so
          // correct it once it is off. A pause just stored wins over a tick that
          // crossed it.
          const st = await this.loadState();
          if (!msg.paused && !st.staging && st.videoKey != null && me.videoKey === st.videoKey) {
            const age = Date.now() - st.updatedAt;
            const off = st.paused
              ? age > TICK_OVER_PAUSE_MS
              : Math.abs(st.position + (age / 1000) * (st.speed || 1) - pos) > TICK_DRIFT_S;
            if (off) {
              await this.saveState({
                ...st, paused: false, position: pos, speed: speedOf(msg.speed, st.speed),
                updatedAt: Date.now(), driverId: me.id ?? null,
              });
            }
          }
          this.broadcast({ t: "tick", position: pos, paused: !!msg.paused, speed: speedOf(msg.speed, 1), driverId: me.id }, ws);
          break;
        }
        case "clear-stream": {
          // Leader-only, server-enforced (a destructive room-wide reset).
          if (!this.isLeader(me.id)) break;
          // Leader resets the party stream to blank so the next leader play
          // re-establishes it. Written EXPLICITLY (not via the control case,
          // whose `?? prev` fallback would resurrect the old identity).
          const blank = {
            paused: true, position: 0, speed: 1, videoKey: null, metaId: null, mediaType: null,
            title: null, streamLabel: null, streamKey: null, staging: false,
            updatedAt: Date.now(), driverId: me.id ?? null,
          };
          await this.saveState(blank);
          try { await this.state.storage.delete("tracks"); } catch { /* ignore */ }
          this.broadcast({ t: "control", ...blank }, ws);
          break;
        }
        case "set-leader": {
          // Manual transfer — only the current leader may hand the crown to
          // another CONNECTED member.
          if (!this.isLeader(me.id)) break;
          const target = (str(msg.target, 16) || "").replace(/[^A-Za-z0-9]/g, "");
          const targetMember = this.roster().find((m) => m.id === target);
          if (!target || !targetMember) break;
          // Refuse to crown a member who isn't on the party title: their very
          // first play/pause would run broadcastControl as owner and overwrite
          // the party's stream IDENTITY with their own, yanking everyone to a
          // title nobody picked (a one-click hijack). No established stream yet
          // (videoKey null) ⇒ any target is fine. Mirrors the client's canTransfer
          // gate, but enforced here so a crafted set-leader frame can't bypass it.
          const stForXfer = await this.loadState();
          if (stForXfer.videoKey != null && targetMember.videoKey !== stForXfer.videoKey) break;
          this.meta.leaderId = target;
          await this.saveMeta();
          // A hold belongs to the host who placed it, and "Start now" renders on
          // their client only. Release it with the crown, or nobody can start.
          // Before the roster, so a client that inherits a hold sees none left.
          if (stForXfer.staging) await this.releaseStaging(stForXfer);
          this.broadcastMembers(); // carries the new leaderId to everyone
          break;
        }
        case "bye": {
          // Graceful leave: if the leader is leaving, hand off PERMANENTLY to the
          // longest-present remaining member before their socket drops (so a
          // deliberate Leave is a one-way handoff, unlike a transient drop). The
          // socket close follows and re-broadcasts the roster.
          if (this.isLeader(me.id)) {
            // A member on the party's title first: one who is on something else
            // drives nothing, and everyone watching is locked to them.
            const others = this.roster().filter((m) => m.id !== me.id);
            const { videoKey } = await this.loadState();
            const onTitle = videoKey == null ? [] : others.filter((m) => m.videoKey === videoKey);
            const open = (onTitle.length > 0 ? onTitle : others).map((m) => m.id);
            const next = this.meta.order.find((c) => open.includes(c)) ?? open[0] ?? null;
            this.meta.leaderId = next;
            await this.saveMeta();
            this.broadcastMembers();
          }
          break;
        }
        case "video": {
          // A member switched what they're watching.
          const key = str(msg.videoKey, MAX_VIDEOKEY);
          if (key === (me.videoKey ?? null)) break; // nothing to tell anyone
          me.videoKey = key;
          ws.serializeAttachment(me);
          this.broadcast(
            { t: "video", from: me.id, videoKey: me.videoKey, title: str(msg.title, MAX_TITLE) },
            ws,
          );
          this.broadcastMembers();
          break;
        }
        case "stat": {
          // A member's buffer telemetry — validated/capped then forwarded to the
          // OTHER peers (no persistence, no roster rebuild) for the per-member
          // buffer readout. Numeric caps guard against a garbage/malicious payload.
          if (!me.id) break;
          const pct = (typeof msg.pct === "number" && Number.isFinite(msg.pct))
            ? Math.max(0, Math.min(100, msg.pct)) : null;
          const seconds = (typeof msg.seconds === "number" && Number.isFinite(msg.seconds))
            ? Math.max(0, Math.min(86_400, msg.seconds)) : null;
          this.broadcast({ t: "stat", from: me.id, pct, seconds, stalled: !!msg.stalled }, ws);
          break;
        }
        case "tracks": {
          // The host's audio and subtitle choice, so a member can match it.
          // Language and title only. Only for the title the room is on.
          if (!this.isLeader(me.id)) break;
          const st = await this.loadState();
          const videoKey = str(msg.videoKey, MAX_VIDEOKEY);
          if (videoKey == null || videoKey !== st.videoKey) break;
          const tracks = { videoKey, audio: trackOf(msg.audio), sub: trackOf(msg.sub), subOff: !!msg.subOff };
          await this.state.storage.put("tracks", tracks);
          this.broadcast({ t: "tracks", ...tracks }, ws);
          break;
        }
        case "react": {
          // An emoji from the fixed set, to everyone else. Its own budget.
          if (!me.id || typeof msg.emoji !== "string" || !REACTIONS.has(msg.emoji)) break;
          if (!this.allowReact(ws)) break;
          this.broadcast({ t: "react", from: me.id, emoji: msg.emoji }, ws);
          break;
        }
        case "avatar-img": {
          // A member's uploaded picture (null clears it), to everyone else and
          // to later joiners. Only a small data: image; its own slow budget.
          if (!me.id || !this.allowAvatar(ws)) break;
          if (msg.img === null) {
            await this.state.storage.delete(`avimg:${me.id}`);
            this.broadcast({ t: "avatar-img", id: me.id, img: null }, ws);
            break;
          }
          if (typeof msg.img !== "string" || msg.img.length > AVATAR_IMG_MAX || !AVATAR_IMG_RE.test(msg.img)) break;
          await this.state.storage.put(`avimg:${me.id}`, msg.img);
          this.broadcast({ t: "avatar-img", id: me.id, img: msg.img }, ws);
          break;
        }
        case "countdown": {
          // The host starts (or cancels) a countdown on a held stream. The relay
          // sets the moment on its own clock and tells EVERYONE, the host too,
          // so every client counts to the same instant. Decoration only: the
          // stream starts with the host's control frame, as without it.
          if (!this.isLeader(me.id)) break;
          const st = await this.loadState();
          if (!st.staging || st.videoKey == null) break;
          // A countdown already running stands: a second start (a double press)
          // would move the moment every client is counting to.
          if (!msg.cancel && typeof st.countdownAt === "number" && st.countdownAt > Date.now()) break;
          let at = null;
          if (!msg.cancel) {
            const asked = Number(msg.ms);
            const lead = Number.isFinite(asked)
              ? Math.max(COUNTDOWN_MIN_MS, Math.min(COUNTDOWN_MAX_MS, asked)) : COUNTDOWN_DEFAULT_MS;
            at = Date.now() + lead;
          }
          await this.saveState({ ...st, countdownAt: at });
          this.broadcast({ t: "countdown", at, serverNow: Date.now(), driverId: me.id });
          break;
        }
        case "vote-start": {
          // Any member proposes a title; the proposer auto-casts yes.
          if (!me.id) break; // no stable id ⇒ can't dedup a voter; reject
          const metaId = str(msg.metaId, MAX_VIDEOKEY);
          if (!metaId) break;
          const votes = await this.getVotes();
          if (votes.length >= MAX_VOTES) {
            ws.send(JSON.stringify({ t: "vote-error", reason: `Only ${MAX_VOTES} votes can run at once.` }));
            break;
          }
          if (votes.some((v) => v.metaId === metaId)) {
            ws.send(JSON.stringify({ t: "vote-error", reason: "There's already a vote for that title." }));
            break;
          }
          const now = Date.now();
          const vote = {
            id: `${me.id || "?"}-${now}-${Math.floor(Math.random() * 1e6)}`,
            metaId,
            mediaType: str(msg.mediaType, 32),
            title: str(msg.title, MAX_TITLE) || "Untitled",
            poster: str(msg.poster, MAX_POSTER),
            proposedBy: me.id || "?",
            proposedByName: me.name || "Someone",
            startedAt: now,
            expiresAt: now + VOTE_TTL_MS,
            yes: 1,
            no: 0,
            voters: [me.id || "?"], // proposer auto-yes
          };
          votes.push(vote);
          await this.resolveAndBroadcast(votes, vote); // solo party → instant win
          break;
        }
        case "vote-cast": {
          if (!me.id) break;
          const voteId = str(msg.voteId, 128);
          const choice = msg.choice === "no" ? "no" : "yes";
          const votes = await this.getVotes();
          const vote = votes.find((v) => v.id === voteId);
          if (!vote) break;
          if (vote.voters.includes(me.id)) break; // one vote per member
          vote.voters.push(me.id);
          if (choice === "yes") vote.yes += 1; else vote.no += 1;
          await this.resolveAndBroadcast(votes, vote);
          break;
        }
        default:
          break;
      }
    } catch {
      /* malformed/oversized frame — ignore, keep the room alive */
    }
  }

  async webSocketClose(ws) {
    await this.ensureMeta();
    this.rates.delete(ws); // drop the leaver's rate-limit bucket
    this.reactRates.delete(ws);
    this.avatarRates.delete(ws);
    try { ws.close(); } catch { /* already closing */ }
    // effectiveLeader() recomputes here: a departed leader (graceful bye already
    // moved leaderId; an ungraceful drop falls through to the longest-present
    // remaining member) is reflected in the leaderId this carries.
    this.broadcastMembers();
    // Their uploaded picture goes with them, unless they are still here on a
    // newer connection (a reconnect closes the old socket after the new one).
    try {
      const gone = (ws.deserializeAttachment() || {}).id;
      if (gone && !this.roster().some((m) => m.id === gone)) await this.state.storage.delete(`avimg:${gone}`);
    } catch { /* keep the room alive */ }
    // A departure can complete a pending vote (the lone hold-out left). Await it
    // so the read-modify-write finishes inside this event's input gate.
    try { await this.reevaluateVotes(); } catch { /* keep the room alive */ }
    // Staging-strand recovery: if the member HOLDING a staged stream dropped
    // (graceful or not) without clearing it, the persisted staging=true strands
    // the room — the inherited leader has no local staging flag, so its "Start
    // now" affordance never renders and every follower's transport stays blocked
    // on "waiting for the host". When the staging driver is no longer connected,
    // clear staging, reassign the driver to the new effective leader, and
    // broadcast the corrected state so the new leader can drive and followers
    // unblock. (Runs only while members remain; the empty-room cleanup is below.)
    try {
      const roster = this.roster();
      if (roster.length > 0) {
        const st = await this.loadState();
        if (st.staging && (!st.driverId || !roster.some((m) => m.id === st.driverId))) {
          await this.releaseStaging(st);
        }
      }
    } catch { /* keep the room alive */ }
    // Last member out — drop the room's persisted blobs so an abandoned code
    // doesn't leave storage resident forever.
    if (this.roster().length === 0) {
      try { await this.state.storage.delete(["state", "votes", "meta", "tracks"]); } catch { /* ignore */ }
      try {
        const imgs = await this.state.storage.list({ prefix: "avimg:" });
        if (imgs.size > 0) await this.state.storage.delete([...imgs.keys()]);
      } catch { /* ignore */ }
      this.meta = { order: [], leaderId: null, secrets: {} };
      this.rates.clear();
      this.reactRates.clear();
      this.avatarRates.clear();
    }
  }

  async webSocketError(ws) {
    // webSocketClose is not guaranteed to follow an error, so run the same
    // departure cleanup (rate bucket, votes, staging strand, last-member-out).
    // Every step is idempotent, so a close that does follow is harmless.
    await this.webSocketClose(ws);
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  /** Per-socket token-bucket rate limit. Returns false once the socket has
   *  exhausted its frame budget (a flood). BURST tolerates a legit burst (a
   *  scrubber drag, a reconnect catch-up); RATE is the sustained refill. Both
   *  are far above any real client's frame rate, so this only ever drops abuse. */
  allow(ws) {
    const RATE = 30;   // sustained frames/sec refilled into the bucket
    const BURST = 60;  // bucket capacity (max instantaneous burst)
    const now = Date.now();
    let r = this.rates.get(ws);
    if (!r) { r = { tokens: BURST, last: now }; this.rates.set(ws, r); }
    r.tokens = Math.min(BURST, r.tokens + ((now - r.last) / 1000) * RATE);
    r.last = now;
    if (r.tokens < 1) return false;
    r.tokens -= 1;
    return true;
  }

  /** The reactions bucket (REACT_RATE sustained, REACT_BURST at once). */
  allowReact(ws) {
    const now = Date.now();
    let r = this.reactRates.get(ws);
    if (!r) { r = { tokens: REACT_BURST, last: now }; this.reactRates.set(ws, r); }
    r.tokens = Math.min(REACT_BURST, r.tokens + ((now - r.last) / 1000) * REACT_RATE);
    r.last = now;
    if (r.tokens < 1) return false;
    r.tokens -= 1;
    return true;
  }

  /** The uploaded-picture bucket (AVATAR_RATE sustained, AVATAR_BURST at once). */
  allowAvatar(ws) {
    const now = Date.now();
    let r = this.avatarRates.get(ws);
    if (!r) { r = { tokens: AVATAR_BURST, last: now }; this.avatarRates.set(ws, r); }
    r.tokens = Math.min(AVATAR_BURST, r.tokens + ((now - r.last) / 1000) * AVATAR_RATE);
    r.last = now;
    if (r.tokens < 1) return false;
    r.tokens -= 1;
    return true;
  }

  /** Drop members whose client used to ping and has stopped. Their socket can
   *  stay OPEN here long after the machine is gone, and a ghost host keeps the
   *  crown while everyone else is locked out. Clients that never ping (older
   *  versions) have no timestamp and are left alone. */
  async sweepStale(force = false) {
    const now = Date.now();
    if (!force && now - this.lastSweep < STALE_SWEEP_MS) return;
    this.lastSweep = now;
    for (const s of this.state.getWebSockets()) {
      if (s.readyState !== 1) continue;
      const at = this.state.getWebSocketAutoResponseTimestamp(s);
      if (!at || now - at.getTime() < STALE_MEMBER_MS) continue;
      try { s.close(4000, "no heartbeat"); } catch { /* already closing */ }
      // A dead peer answers no close handshake, so run the departure here.
      await this.webSocketClose(s);
    }
  }

  /** Clear the staging hold, hand the state to the current leader and tell
   *  everyone. @param {RoomState} st */
  async releaseStaging(st) {
    const fixed = { ...st, staging: false, countdownAt: null, driverId: this.effectiveLeader(), updatedAt: Date.now() };
    await this.saveState(fixed);
    this.broadcast({ t: "control", ...fixed });
  }

  roster() {
    // getWebSockets() can still include a socket in the CLOSING state (even
    // after ws.close()), so a member that just left would otherwise linger as
    // a ghost in everyone's roster — and could keep being elected leader,
    // silently stalling drift correction. Filter to OPEN (readyState === 1).
    return this.state.getWebSockets()
      .filter((s) => s.readyState === 1)
      .map((s) => {
        const a = s.deserializeAttachment() || {};
        return { id: a.id, name: a.name, videoKey: a.videoKey ?? null, avatar: a.avatar ?? null };
      });
  }

  broadcast(obj, except) {
    const data = JSON.stringify(obj);
    for (const s of this.state.getWebSockets()) {
      if (s === except) continue;
      try { s.send(data); } catch { /* socket gone — close handler cleans up */ }
    }
  }

  broadcastMembers() {
    this.broadcast({ t: "members", members: this.roster(), leaderId: this.effectiveLeader() });
  }

  /** Lazy-load the leader bookkeeping (survives hibernation; a fresh DO
   *  instance after wake has this.meta === null until first touched). */
  async ensureMeta() {
    if (!this.meta) {
      this.meta = (await this.state.storage.get("meta")) || { order: [], leaderId: null, secrets: {} };
      if (!this.meta.secrets) this.meta.secrets = {}; // backfill meta persisted before cid-binding
    }
    return this.meta;
  }

  async saveMeta() {
    if (this.meta) await this.state.storage.put("meta", this.meta);
  }

  /** The room's current leader. The explicit leaderId (creator → manual
   *  transfer → graceful-leave handoff) wins while that member is connected;
   *  otherwise the longest-present remaining member (first open cid in join
   *  order) — which preserves reconnect behaviour (a cid is stable, so a
   *  blipped leader reclaims the crown on return). Assumes ensureMeta() ran. */
  effectiveLeader() {
    const meta = this.meta || { order: [], leaderId: null };
    const open = new Set(this.roster().map((m) => m.id));
    if (meta.leaderId && open.has(meta.leaderId)) return meta.leaderId;
    for (const cid of meta.order) if (open.has(cid)) return cid;
    const first = this.roster()[0];
    return first ? first.id : null;
  }

  isLeader(id) {
    return typeof id === "string" && id === this.effectiveLeader();
  }

  /** @returns {Promise<RoomState>} */
  async loadState() {
    const s = await this.state.storage.get("state");
    return s || {
      paused: true, position: 0, speed: 1, videoKey: null, metaId: null, mediaType: null,
      title: null, streamLabel: null, streamKey: null, staging: false,
      updatedAt: Date.now(), driverId: null,
    };
  }

  /** @param {RoomState} s */
  async saveState(s) {
    await this.state.storage.put("state", s);
  }

  // ── Vote to Watch ──────────────────────────────────────────────────────────

  /** Load active votes, sweeping any past their deadline (lazy expiry — the
   *  client also hides them visually at the deadline, so a quiet room doesn't
   *  need a DO alarm; the next message reconciles storage). */
  async getVotes() {
    const votes = (await this.state.storage.get("votes")) || [];
    const now = Date.now();
    const live = votes.filter((v) => v.expiresAt > now);
    if (live.length !== votes.length) await this.state.storage.put("votes", live);
    return live;
  }

  async saveVotes(votes) {
    await this.state.storage.put("votes", votes);
  }

  /** Persist + broadcast the active-vote list after a cast. If the vote is now
   *  decided — unanimous yes (every CURRENT member has cast) wins, any no fails
   *  — drop it from the active list and (on a win) fire vote-won so every
   *  client persists a dismissable winner card. Evaluating by roster membership
   *  (not a raw yes count) keeps "unanimous" correct when a member leaves. */
  async resolveAndBroadcast(votes, vote) {
    const roster = this.roster();
    const failed = vote.no > 0;
    const won = !failed && roster.length > 0 && roster.every((m) => vote.voters.includes(m.id));
    if (failed || won) {
      const next = votes.filter((v) => v.id !== vote.id);
      await this.saveVotes(next);
      if (won) this.broadcast({ t: "vote-won", vote });
      this.broadcast({ t: "votes", votes: next });
    } else {
      await this.saveVotes(votes);
      this.broadcast({ t: "votes", votes });
    }
  }

  /** A member leaving can make a pending vote unanimous (the only non-yes
   *  member is gone). Re-check on disconnect. */
  async reevaluateVotes() {
    const votes = await this.getVotes();
    if (votes.length === 0) return;
    const roster = this.roster();
    const won = [];
    const remaining = [];
    for (const v of votes) {
      if (v.no === 0 && roster.length > 0 && roster.every((m) => v.voters.includes(m.id))) won.push(v);
      else remaining.push(v);
    }
    if (won.length === 0) return;
    await this.saveVotes(remaining);
    for (const v of won) this.broadcast({ t: "vote-won", vote: v });
    this.broadcast({ t: "votes", votes: remaining });
  }
}
