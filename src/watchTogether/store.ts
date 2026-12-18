// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Watch-Together store — a module-level pub/sub (mirrors the other Aura
// stores) over a single WebSocket to the relay (watch-relay/). It:
//   • owns the room connection + the config (relay URL / name / token),
//   • relays LOCAL play/pause/seek to the room (notifyLocalControl),
//   • applies REMOTE play/pause/seek to local playback via a PlaybackBridge,
//   • keeps everyone drift-corrected (the relay names the leader, who emits a
//     position tick every few seconds),
//   • gates all sync on title agreement (same videoKey) — debrid URLs are
//     per-user, so each peer resolves its OWN stream for the shared title.
//
// The WebSocket lives in the webview (frontend) directly — no Rust hop. It
// drives playback only through the existing toggle_pause / seek_absolute
// commands (via the bridge), so the MPV landmines don't apply.
// ---------------------------------------------------------------------------

import type {
  WatchMember, RoomState, ServerMsg, PlaybackBridge, VotePoll, MemberStat, HostTracks, TrackRef,
} from "./types";
import { PARTY_REACTIONS } from "./types";
import { showPartyToast } from "../PartyToast";
import { PARTY_COUNTDOWN_MS } from "../partyCountdownTimeline";

const LS_URL = "aura.watch.relayUrl";
const LS_NAME = "aura.watch.displayName";
const LS_TOKEN = "aura.watch.appToken";
const LS_CLIENT_ID = "aura.watch.clientId";
const LS_CLIENT_SECRET = "aura.watch.clientSecret";
/** "0" when the member turned off following the host to the next episode
 *  (on by default). Machine-local like the rest of the party config. */
const LS_FOLLOW_HOST = "aura.watch.followHost";
/** The member's avatar, machine-local like the name: an AniList character id
 *  (`{ source: "anilist", characterId }`, never the art) or "custom". */
const LS_AVATAR = "aura.watch.avatar";
/** The uploaded picture behind a "custom" avatar: a small data: image. */
const LS_AVATAR_IMG = "aura.watch.avatarImg";

/** Stable per-install id sent as `cid`. The relay keys the member on it so a
 *  reconnect reclaims the same roster slot + leader-election ordering (instead
 *  of re-rolling a random id and making the leader crown flap). */
function getClientId(): string {
  try {
    const existing = localStorage.getItem(LS_CLIENT_ID);
    if (existing) return existing;
  } catch { /* ignore */ }
  const id = crypto.randomUUID().slice(0, 8);
  try { localStorage.setItem(LS_CLIENT_ID, id); } catch { /* ignore */ }
  return id;
}

/** Per-install secret that proves to the relay we own our cid, so nobody who
 *  knows the room code can connect claiming our cid to steal our roster slot or
 *  leader crown (the relay binds cid -> hash(secret) on first use and rejects a
 *  mismatch). Auto-generated once, stored locally, NEVER shown to the user or
 *  typed — zero friction, same UX as before (just a room code). */
function getClientSecret(): string {
  try {
    const existing = localStorage.getItem(LS_CLIENT_SECRET);
    if (existing) return existing;
  } catch { /* ignore */ }
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  // base64url, no padding (~43 chars) — URL-safe for the connect query param.
  const secret = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  try { localStorage.setItem(LS_CLIENT_SECRET, secret); } catch { /* ignore */ }
  return secret;
}

/** Re-seek a follower only when it has drifted more than this from the room
 *  clock — small enough to stay in sync, large enough to avoid micro-seek
 *  thrash from network jitter. */
const DRIFT_THRESHOLD_S = 1.5;
const TICK_MS = 4000;
const RECONNECT_MAX = 4;
/** After a long silence (this PC slept) the network itself may need a minute. */
const RECONNECT_MAX_WAKING = 12;
const RECONNECT_WAIT_MAX_MS = 6000;
/** Retries for a connect the relay has never answered with a `welcome`: a wrong
 *  address, token or full room fails the same way every time, so give up sooner. */
const FIRST_CONNECT_RETRIES = 2;
/** Dead-socket check while in a room. A paused party sends nothing, so a
 *  connection that died without a close frame (sleep, a dropped NAT mapping)
 *  would look healthy until the next play went nowhere. */
const HEARTBEAT_MS = 20_000;
/** A host who was out of touch this long, and is this far from where the room
 *  got to without them, catches up to it instead of calling it back. */
const HOST_GONE_MS = 60_000;
const HOST_GONE_DRIFT_S = 60;
/** How long such an absence counts after it ended: as long as the way back takes. */
const LONG_GAP_KEPT_MS = 120_000;
/** The room we are in and whether we host it: sessionStorage, so that it
 *  survives a reload of the page (F5) but not a restart of the app. */
const ROOM_KEY = "aura.watch.room";
/** Close codes the relay refuses a connect with (a rejected upgrade reaches a
 *  browser only as 1006, with no reason). */
const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_ROOM_FULL = 4403;
const CLOSE_NOT_FOUND = 4404;
/** Coalesce applied remote seeks so a flood of control/tick frames (a buggy or
 *  malicious peer) can't thrash the local playhead. */
const APPLY_MIN_INTERVAL_MS = 300;
/** No leader tick this soon after a control frame: the playhead we would read
 *  may predate the seek or pause that frame announced. */
const TICK_QUIET_MS = 1000;
/** Roster frames re-render and log at most this often. They are free to send,
 *  so one peer could otherwise keep every player in the room re-rendering. */
const ROSTER_EMIT_MS = 250;
/** Joins and leaves: this many are announced by name per window, the rest as
 *  one count when it closes. */
const ROSTER_TOAST_MAX = 2;
const ROSTER_TOAST_WINDOW_MS = 5000;
/** A host on another title this long is not just changing it. The crown can land
 *  on a member who is watching something else, and nothing drives the room then. */
const HOST_OFF_TITLE_MS = 10_000;

export type WatchStatus = "idle" | "connecting" | "connected" | "error" | "not-found";

export interface WatchUiState {
  status: WatchStatus;
  roomCode: string | null;
  selfId: string | null;
  members: WatchMember[];
  /** The room's current leader (host) cid, as the relay reports it — drives the
   *  crown, the transfer affordance, and the leader-only playback gate. */
  leaderId: string | null;
  /** The code that was just refused (status === "not-found") — drives the
   *  Lobby's "no one is hosting X — create it?" affordance. */
  pendingCode: string | null;
  /** What the party is watching (from the shared playback state). */
  roomVideoKey: string | null;
  roomMetaId: string | null;
  roomMediaType: string | null;
  roomTitle: string | null;
  roomStreamLabel: string | null;
  roomStreamKey: string | null;
  /** Current room play/pause (drives the waiting vs playing UI). */
  roomPaused: boolean;
  /** True while the host is holding playback, waiting for the party. */
  staging: boolean;
  /** True when WE are the member holding a staged stream (drives the host-only
   *  "Start now" affordance — derived from local truth, not leader election, so
   *  a leader crown flap mid-staging can't strand the control on the wrong peer). */
  amStaging: boolean;
  /** True when local playback is on the room's title (sync is active). */
  inSync: boolean;
  isLeader: boolean;
  /** We are on the party's title but the host is not (browsing, live TV, or
   *  settled on another title), so nobody is driving: our own controls come back
   *  until somebody does. */
  hostAway: boolean;
  error: string | null;
  /** The connection to `roomCode` was lost for good: offer the way back. */
  canRejoin: boolean;
  /** "Vote to Watch" polls currently open (relay-authoritative, ≤3). */
  activeVotes: VotePoll[];
  /** Won votes pinned on screen until manually dismissed (click → details). */
  wonVotes: VotePoll[];
  /** Transient error (e.g. 3-vote cap reached); auto-clears. */
  voteError: string | null;
  /** Per-member buffer telemetry (readahead seconds + stall %), keyed by member
   *  id, broadcast over the relay (throttled). Drives the per-member buffer
   *  readout in the party panel. Includes self. Pruned to the live roster. */
  memberStats: Record<string, MemberStat>;
  /** Uploaded avatar pictures by member id (self included), pruned to the
   *  roster. Only for members whose `avatar` is a "c:" tag. */
  memberImages: Record<string, string>;
  /** What our relay supports beyond the original protocol (`welcome.caps`);
   *  empty on an older relay, which turns the newer features off. */
  caps: string[];
  /** The host's audio / subtitle choice for the room's title, if sent. */
  hostTracks: HostTracks | null;
  /** While the host holds the stream: when their start countdown ends, as a
   *  LOCAL `performance.now()` time (null when none runs). */
  countdownAt: number | null;
  /** Follow the host to the next episode of the same title. */
  followHost: boolean;
  /** A room code from an invite link, waiting for the member to act on it in
   *  the panel. Never joined by itself. */
  inviteCode: string | null;
  /** HOST: a new party stream is loading and will be held on its first frame.
   *  The waiting room covers it from the start, so the opening is not shown
   *  (then shown again after the countdown). */
  preparingStage: boolean;
}

const BLANK_ROOM = {
  roomVideoKey: null, roomMetaId: null, roomMediaType: null, roomTitle: null,
  roomStreamLabel: null, roomStreamKey: null, roomPaused: true, staging: false,
};

const ui: WatchUiState = {
  status: "idle",
  roomCode: null,
  selfId: null,
  members: [],
  leaderId: null,
  pendingCode: null,
  ...BLANK_ROOM,
  amStaging: false,
  inSync: false,
  isLeader: false,
  hostAway: false,
  error: null,
  canRejoin: false,
  activeVotes: [],
  wonVotes: [],
  voteError: null,
  memberStats: {},
  memberImages: {},
  caps: [],
  hostTracks: null,
  countdownAt: null,
  followHost: readFollowHost(),
  inviteCode: null,
  preparingStage: false,
};

function readFollowHost(): boolean {
  try { return localStorage.getItem(LS_FOLLOW_HOST) !== "0"; } catch { return true; }
}

// ── Connection / runtime (not part of the emitted UI state) ────────────────
let ws: WebSocket | null = null;
let serverClockOffset = 0; // the relay's clock minus performance.now(), taken at welcome
/** The relay's clock as we see it. Not from Date.now(): Windows may correct the
 *  PC's clock mid-party, and every position would be off by that much. */
const relayNow = () => performance.now() + serverClockOffset;
let leaderTimer: ReturnType<typeof setInterval> | null = null;
let userLeft = false; // distinguishes a deliberate leave from a dropped socket
let roomNotFound = false; // set on a `room-not-found` frame so onclose doesn't reconnect
let reconnectAttempts = 0;
let notFoundTries = 0; // not-found answers to a reconnect, since the last welcome
let reconnecting = false; // the live connect() came from the reconnect path, not a user action
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let bridge: PlaybackBridge | null = null;
let lastHeardAt = 0; // when the relay last sent us anything, pongs included
// The last silence longer than HOST_GONE_MS, and when it ended: a frame left in
// the socket as the PC went to sleep ends it just before the reconnect does.
let longGapMs = 0;
let longGapEndedAt = 0;
/** Set while the party on offer is the one a page reload cut us off from: how to
 *  connect to it again. */
let reloadedFrom: "join" | "create" | null = null;
let everWelcomed = false; // has the relay admitted us since the user's own connect?
let sessionIntent: "join" | "create" = "join"; // what the user asked for
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let relayAnswersPings = false; // an older relay ignores pings: no verdict then
let awaitingPong = false;
let lastApplyAt = 0; // throttles applied remote seeks (APPLY_MIN_INTERVAL_MS)
// The newest remote target the throttle held back, applied when it opens.
let pendingApply: { paused: boolean; position: number; speed: number; videoKey: string | null } | null = null;
let pendingApplyTimer: ReturnType<typeof setTimeout> | null = null;
let lastControlAt = 0; // when we last broadcast a control frame (TICK_QUIET_MS)
let localStaging = false; // are WE currently holding a stream for the party?
let lastRoomState: RoomState | null = null; // for snap-to-room on becoming in-sync
// The title WE last drove the room on. A host who steps out of the player and
// comes back leads from where they are; one who inherited a room they were not
// watching has to catch up to it first (joinsParty).
let droveKey: string | null = null;
// When the last OTHER member on the room's title left it (server clock). Nobody
// is playing it from then on, so its position stops, until a control or tick
// newer than this says where it is: a roster entry that comes back is only a
// player that has started to load.
let watchersLeftAt: number | null = null;
let roomWatched = false;
let hostAwayAnnounced = false; // one "host left" toast per absence, reconnects included
let hostOffTitle = false; // the host has been on another title for HOST_OFF_TITLE_MS
let hostOffTitleTimer: ReturnType<typeof setTimeout> | null = null;
// We took over while nobody was led, and the old host may only have blipped: the
// leader timer tells the room where we are, unless the crown has gone back.
let owesPosition = false;
let owesFree = false; // each member had their own controls when we took over
function clearHostOffTitle() {
  if (hostOffTitleTimer) { clearTimeout(hostOffTitleTimer); hostOffTitleTimer = null; }
  hostOffTitle = false;
}
// Buffer-broadcast throttle: we send our buffer stat at most every
// BUFFER_SEND_INTERVAL_MS, plus immediately when the stall state flips so a
// member buffering shows up promptly.
const BUFFER_SEND_INTERVAL_MS = 2000;
// A stall flip sends sooner than the interval — but never faster than this, so a
// rapid stall/unstall hiccup can't spam the relay with a burst of stat frames.
const BUFFER_FLIP_MIN_GAP_MS = 600;
let lastBufferSentAt = 0;
let lastBufferStalled = false;
// Coalesce re-renders from inbound peer stats (≤ a few/sec across the party).
let statEmitTimer: ReturnType<typeof setTimeout> | null = null;
function emitStatsCoalesced() {
  if (statEmitTimer) return;
  statEmitTimer = setTimeout(() => { statEmitTimer = null; emit(); }, 400);
}
// Member ids from the last roster — diffed to fire join/leave toasts. Diffing by
// id (stable across reconnects via the cid) avoids false join/leave on reconnect.
let previousMemberIds = new Set<string>();
// Deferred "left" toasts, keyed by member id. A member's transient reconnect
// blip drops them from the roster then re-adds them; deferring the "left" toast
// (and cancelling it if they return) stops bystanders seeing "X left" → "X
// joined" for a wifi hiccup.
const pendingLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
function clearPendingLeaves() {
  for (const t of pendingLeaveTimers.values()) clearTimeout(t);
  pendingLeaveTimers.clear();
}
// Member ids we've already announced as PRESENT (a join toast fired, or they
// were in the roster at welcome). Makes join toasts idempotent — an unstable
// peer flapping across the leave-grace window can't re-toast. An id is removed
// only when its deferred "left" toast actually fires, so a genuine rejoin
// re-toasts.
let toastedMembers = new Set<string>();
// Roster emits, coalesced (ROSTER_EMIT_MS).
let lastRosterEmitAt = 0; // performance.now(), like every interval here: the PC's clock can be set back
let rosterEmitTimer: ReturnType<typeof setTimeout> | null = null;
function emitRoster() {
  if (rosterEmitTimer) return;
  const wait = ROSTER_EMIT_MS - (performance.now() - lastRosterEmitAt);
  if (wait > 0) { rosterEmitTimer = setTimeout(flushRoster, wait); return; }
  flushRoster();
}
function flushRoster() {
  if (rosterEmitTimer) { clearTimeout(rosterEmitTimer); rosterEmitTimer = null; }
  lastRosterEmitAt = performance.now();
  // Diagnostic: the staging "X of Y ready" + the follower's sync gate both
  // hinge on each member's videoKey matching the room's. A mismatch (e.g.
  // the leader and a member resolve different episode-id schemes for the
  // SAME episode) leaves the leader stuck "1 of N" and the follower never
  // in-sync. Log the comparison so a 2-device test shows exactly which key
  // diverges.
  console.info(
    `[watch] roster (${ui.members.length}) roomVideoKey=${ui.roomVideoKey ?? "none"} ` +
      `members=[${ui.members.map((m) => `${m.name}=${m.videoKey ?? "none"}${m.videoKey === ui.roomVideoKey ? "✓" : "✗"}`).join(", ")}]`,
  );
  emit();
}
// Join / leave toasts, coalesced (ROSTER_TOAST_*).
let rosterToastTimer: ReturnType<typeof setTimeout> | null = null;
let rosterToastCount = 0;
let heldJoins = 0;
let heldLeaves = 0;
function rosterToast(kind: "joined" | "left", name: string) {
  rosterToastTimer ??= setTimeout(closeRosterToastWindow, ROSTER_TOAST_WINDOW_MS);
  if (rosterToastCount < ROSTER_TOAST_MAX) {
    rosterToastCount += 1;
    showPartyToast(`${name} ${kind} the party`, { tone: kind === "joined" ? "success" : "default" });
  } else if (kind === "joined") heldJoins += 1;
  else heldLeaves += 1;
}
function closeRosterToastWindow() {
  rosterToastTimer = null;
  const parts: string[] = [];
  if (heldJoins) parts.push(`${heldJoins} more joined`);
  if (heldLeaves) parts.push(`${heldLeaves} more left`);
  heldJoins = heldLeaves = 0;
  if (parts.length === 0) { rosterToastCount = 0; return; }
  // Still busy: the next window opens already spent, so a steady churn is one
  // quiet count per window and never a stream of names.
  rosterToastTimer = setTimeout(closeRosterToastWindow, ROSTER_TOAST_WINDOW_MS);
  showPartyToast(parts.join(", "), { quiet: true });
}
function clearRosterToasts() {
  if (rosterToastTimer) { clearTimeout(rosterToastTimer); rosterToastTimer = null; }
  rosterToastCount = heldJoins = heldLeaves = 0;
}

// ── Pub/sub ────────────────────────────────────────────────────────────────
const subs = new Set<() => void>();
export function subscribeWatch(cb: () => void): () => void {
  subs.add(cb);
  return () => subs.delete(cb);
}
export function getWatchState(): WatchUiState {
  return ui;
}
function emit() {
  for (const cb of subs) cb();
}

// ── Config ─────────────────────────────────────────────────────────────────
/** Baked-in default relay (a deployed Cloudflare Worker) so users only need a
 *  room code to join a party — no relay URL to paste. Overridable per-install
 *  in the panel's "Relay settings". */
const DEFAULT_RELAY_URL = "wss://aura-watch-relay.rmsage95.workers.dev";
export function getRelayUrl(): string {
  try {
    const v = localStorage.getItem(LS_URL);
    if (v && v.trim()) return v.trim();
  } catch { /* ignore */ }
  return DEFAULT_RELAY_URL;
}
export function getDisplayName(): string {
  try {
    const n = localStorage.getItem(LS_NAME);
    if (n) return n;
  } catch { /* ignore */ }
  return "Guest";
}
export function getAppToken(): string {
  try { return localStorage.getItem(LS_TOKEN) || ""; } catch { return ""; }
}
export function setWatchConfig(cfg: { relayUrl?: string; displayName?: string; appToken?: string }): void {
  try {
    if (cfg.relayUrl !== undefined) {
      // Blank means the built-in relay; never pin the address this version ships.
      const url = cfg.relayUrl.trim();
      localStorage.setItem(LS_URL, url === DEFAULT_RELAY_URL ? "" : url);
    }
    if (cfg.displayName !== undefined) localStorage.setItem(LS_NAME, cfg.displayName.trim().slice(0, 40));
    if (cfg.appToken !== undefined) localStorage.setItem(LS_TOKEN, cfg.appToken.trim());
  } catch { /* ignore */ }
  // The failure on screen was about the settings just replaced.
  if (ui.status === "error" && (cfg.relayUrl !== undefined || cfg.appToken !== undefined)) {
    ui.status = "idle";
    ui.error = null;
  }
  emit();
}

// ── Avatar ─────────────────────────────────────────────────────────────────

export type PartyAvatarChoice = { source: "anilist"; characterId: number } | { source: "custom" };

/** The longest data: address an uploaded picture may be (the relay's cap). */
export const AVATAR_IMG_MAX = 16000;
const AVATAR_IMG_RE = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
export function isAvatarImage(v: unknown): v is string {
  return typeof v === "string" && v.length <= AVATAR_IMG_MAX && AVATAR_IMG_RE.test(v);
}

export function getPartyAvatar(): PartyAvatarChoice | null {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_AVATAR) || "null") as { source?: unknown; characterId?: unknown } | null;
    if (raw?.source === "anilist" && Number.isSafeInteger(raw.characterId) && (raw.characterId as number) > 0) {
      return { source: "anilist", characterId: raw.characterId as number };
    }
    if (raw?.source === "custom" && getPartyAvatarImage()) return { source: "custom" };
  } catch { /* ignore */ }
  return null;
}
export function getPartyAvatarImage(): string | null {
  try {
    const v = localStorage.getItem(LS_AVATAR_IMG);
    return isAvatarImage(v) ? v : null;
  } catch { return null; }
}

/** FNV-1a, 8 hex: names an uploaded picture so a new one reads as a change. */
function pictureTag(img: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < img.length; i++) {
    h ^= img.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** The avatar tag the relay carries for us ("al:<id>", "c:<hash>"), or null. */
function wireAvatar(): string | null {
  const a = getPartyAvatar();
  if (a?.source === "anilist") return `al:${a.characterId}`;
  if (a?.source === "custom") {
    const img = getPartyAvatarImage();
    return img ? `c:${pictureTag(img)}` : null;
  }
  return null;
}

/** Set (or clear, with null) this install's avatar. A custom one needs its
 *  picture (`img`, a small data: image). Tells the room at once when the relay
 *  supports avatars; otherwise it applies from the next party. */
// The own avatar is read outside the party too (the User Panel row): a change
// tells those readers without waking every party subscriber.
const ownAvatarListeners = new Set<() => void>();
let ownAvatarVersion = 0;
export function subscribeOwnAvatar(fn: () => void): () => void {
  ownAvatarListeners.add(fn);
  return () => { ownAvatarListeners.delete(fn); };
}
export function getOwnAvatarVersion(): number {
  return ownAvatarVersion;
}

export function setPartyAvatar(choice: PartyAvatarChoice | null, img?: string): boolean {
  if (choice?.source === "custom" && !isAvatarImage(img)) return false;
  const hadCustom = getPartyAvatar()?.source === "custom";
  try {
    if (choice) localStorage.setItem(LS_AVATAR, JSON.stringify(choice));
    else localStorage.removeItem(LS_AVATAR);
    if (choice?.source === "custom" && img) localStorage.setItem(LS_AVATAR_IMG, img);
    else localStorage.removeItem(LS_AVATAR_IMG);
  } catch {
    return false;
  }
  const self = ui.selfId;
  const images = { ...ui.memberImages };
  if (self) {
    if (choice?.source === "custom" && img) images[self] = img;
    else delete images[self];
  }
  ui.memberImages = images;
  if (ui.status === "connected" && hasRelayCap("avatar")) {
    // The picture first, so the roster that names it finds it already here.
    if (choice?.source === "custom" && img) send({ t: "avatar-img", img });
    else if (hadCustom) send({ t: "avatar-img", img: null });
    send({ t: "hello", avatar: wireAvatar() });
  }
  ownAvatarVersion += 1;
  for (const l of ownAvatarListeners) l();
  emit();
  return true;
}

/** The host app registers how to read + drive local playback. */
export function setPlaybackBridge(b: PlaybackBridge | null): void {
  bridge = b;
}

// ── Room lifecycle ─────────────────────────────────────────────────────────

function genCode(): string {
  // Ambiguity-free alphabet (no O/0/I/1) — easy to read aloud / type. Exactly 32
  // symbols, so `byte % 32` is unbiased (256 is a multiple of 32); no rejection
  // sampling needed. 8 chars = 40 bits of entropy, well past casual enumeration
  // of live rooms (the relay leaks only a roster + title even to a lucky guess).
  const alpha = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const LEN = 8;
  let out = "";
  const buf = new Uint8Array(LEN);
  crypto.getRandomValues(buf);
  for (let i = 0; i < LEN; i++) out += alpha[buf[i] % alpha.length];
  return out;
}

/** Normalize a user-typed code to the relay's accepted shape (A-Z0-9, 4-16).
 *  Returns null + surfaces an error if it can't be made valid. */
function normalizeCode(code: string): string | null {
  const c = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (c.length < 4 || c.length > 16) {
    setError("Room codes are 4 to 16 letters or numbers.");
    return null;
  }
  return c;
}

/** Create a new room (you become the first member / host). Returns the code. */
export function createRoom(): string | null {
  const code = genCode();
  return connect(code, "create") ? code : null;
}

/** Create a room with a SPECIFIC code (the "create it instead" affordance after
 *  a join found no host). Returns the code, or null if the code is invalid. */
export function createRoomWithCode(code: string): string | null {
  const c = normalizeCode(code);
  if (!c) return null;
  return connect(c, "create") ? c : null;
}

export function joinRoom(code: string): boolean {
  const c = normalizeCode(code);
  if (!c) return false;
  return connect(c, "join");
}

/** Go back to the party whose connection was lost for good. Resumes the old
 *  session instead of joining afresh, so a host gets their title and hold back. */
export function rejoinRoom(): boolean {
  if (!ui.canRejoin || !ui.roomCode) return false;
  if (reloadedFrom) {
    // Nothing of the old session is left on this page, so this is a new one.
    const intent = reloadedFrom;
    const ok = connect(ui.roomCode, intent);
    // Still on offer if this attempt fails, and after another reload.
    reloadedFrom = intent;
    rememberRoom(intent === "create");
    return ok;
  }
  reconnectAttempts = 0;
  notFoundTries = 0;
  return connect(ui.roomCode, ui.isLeader ? "create" : "join", true);
}

function rememberRoom(host: boolean) {
  try {
    if (ui.roomCode) sessionStorage.setItem(ROOM_KEY, JSON.stringify({ code: ui.roomCode, host }));
  } catch { /* no way back after a reload, nothing worse */ }
}

function forgetRoom() {
  reloadedFrom = null;
  try { sessionStorage.removeItem(ROOM_KEY); } catch { /* nothing stored either */ }
}

// The page was reloaded in a party. Say so, with the way back.
try {
  const was = JSON.parse(sessionStorage.getItem(ROOM_KEY) ?? "null") as { code?: string; host?: boolean } | null;
  if (was?.code) {
    reloadedFrom = was.host ? "create" : "join";
    ui.status = "error";
    ui.roomCode = was.code;
    ui.canRejoin = true;
    ui.error = "Reloading Aura took you out of the watch party.";
  }
} catch { /* a normal start */ }

export function leaveRoom(): void {
  // Tell the relay we're leaving DELIBERATELY (before teardown closes the
  // socket) so the leader crown hands off permanently to the next member and
  // the room sees our departure promptly (vs. waiting for CF to reap the dead
  // socket). Best-effort — only sendable when OPEN. If we're still CONNECTING
  // (a reconnect in flight), bye is skipped, but the relay's webSocketClose
  // still resolves the next effective leader; the only thing missed is the
  // explicit permanent promotion, which is moot since a deliberate leaver sets
  // userLeft and won't reconnect to reclaim.
  if (ws && ws.readyState === WebSocket.OPEN) send({ t: "bye" });
  userLeft = true;
  teardown();
  resetSession();
  ui.status = "idle";
  ui.roomCode = null;
  ui.pendingCode = null;
  ui.error = null;
  emit();
}

/** Forget everything that belongs to one party. Run on leaving, and before a
 *  fresh connect: a session that ended in "error" or "not-found" never went
 *  through leaveRoom, and its staging hold or votes must not reach the next. */
function resetSession() {
  forgetRoom();
  localStaging = false;
  lastRoomState = null;
  droveKey = null;
  watchersLeftAt = null;
  roomWatched = false;
  lastHeardAt = 0;
  longGapEndedAt = 0;
  hostAwayAnnounced = false;
  owesPosition = false;
  ui.canRejoin = false;
  ui.selfId = null;
  ui.members = [];
  ui.leaderId = null;
  Object.assign(ui, BLANK_ROOM);
  ui.amStaging = false;
  ui.inSync = false;
  ui.isLeader = false;
  ui.hostAway = false;
  ui.activeVotes = [];
  ui.wonVotes = [];
  ui.voteError = null;
  ui.memberStats = {};
  ui.caps = [];
  ui.hostTracks = null;
  ui.countdownAt = null;
  setPreparingPartyStage(false, true);
  lastSentTracks = null;
  previousMemberIds = new Set();
  toastedMembers = new Set();
  lastBufferSentAt = 0;
  lastBufferStalled = false;
}

function connect(code: string, intent: "join" | "create", isReconnect = false): boolean {
  const base = getRelayUrl();
  if (!base) {
    setError("Set a relay URL in the Watch Party panel first.");
    return false;
  }
  teardown();
  userLeft = false;
  roomNotFound = false;
  // A fresh user-initiated connect (create / join) re-arms the retry budget; the
  // internal reconnect path passes isReconnect=true so it keeps counting down.
  // Without this a NEW party inherits an exhausted counter from a prior failed
  // session and gets zero reconnects on its first transient drop.
  if (!isReconnect) {
    reconnectAttempts = 0;
    notFoundTries = 0;
    everWelcomed = false;
    sessionIntent = intent;
    resetSession();
  }
  reconnecting = isReconnect;
  ui.status = "connecting";
  ui.roomCode = code;
  ui.pendingCode = null;
  ui.error = null;
  ui.canRejoin = false;
  emit();

  let url: string;
  try {
    url = buildUrl(base, code, intent);
  } catch {
    setError("That relay URL doesn't look valid (use wss://… or ws://…).");
    return false;
  }

  try {
    ws = new WebSocket(url);
  } catch (e) {
    setError(`Couldn't open the relay connection: ${String(e)}`);
    return false;
  }

  // No onopen: an open socket is not a room yet. `welcome` is what proves the
  // relay accepted us (a refusal also arrives on an open socket), so that is
  // where we turn "connected" and re-arm the retry budget.
  ws.onmessage = (ev) => {
    const now = Date.now();
    let goneMs = now - lastHeardAt;
    if (lastHeardAt > 0 && goneMs > HOST_GONE_MS) {
      longGapMs = goneMs;
      longGapEndedAt = now;
    } else if (now - longGapEndedAt < LONG_GAP_KEPT_MS) {
      goneMs = Math.max(goneMs, longGapMs);
    }
    lastHeardAt = now;
    if (ev.data === "pong") {
      relayAnswersPings = true;
      awaitingPong = false;
      return;
    }
    try { handleMessage(ev.data as string, goneMs); } catch { /* ignore bad frame */ }
  };
  ws.onerror = () => {
    // onclose follows; surface a hint there.
  };
  ws.onclose = (ev) => {
    if (userLeft || roomNotFound) return;
    // A join to a room nobody is hosting is closed by the relay with the app
    // code 4404: settle into not-found (don't reconnect, which would auto-
    // create). This is the reliable signal even if the room-not-found frame
    // didn't flush before the close.
    if (ev.code === CLOSE_NOT_FOUND) { handleNotFound(ui.roomCode); return; }
    const refusal =
      ev.code === CLOSE_ROOM_FULL ? "That watch party is full."
      : ev.code === CLOSE_UNAUTHORIZED ? "The relay refused the app token. Check it under Relay settings."
      : null;
    handleDrop(refusal);
  };
  return true;
}

/** The connection is gone and nobody asked for that: retry a few times, then
 *  say so. `refusal` is the relay's own reason when it gave one. */
function handleDrop(refusal: string | null) {
  stopLeaderTimer();
  stopHeartbeat();
  clearPendingApply();
  clearHostOffTitle();
  owesPosition = false;
  // Clear the SHARED staging/sync flags so the pause gate (wtStagedHold reads
  // ui.staging && ui.inSync) lifts in lock-step with the banner hiding during
  // the "connecting" window. Otherwise the host sees the banner vanish (it's
  // gated on status==="connected") while the gate stays stale-active, then it
  // snaps back on reconnect. localStaging/amStaging are KEPT (the relay
  // re-ingests staging on welcome; the leader's re-assert there reconciles it).
  ui.staging = false;
  ui.inSync = false;
  ui.hostAway = false;
  const now = Date.now();
  const silentMs = now - lastHeardAt;
  if (lastHeardAt > 0 && silentMs > HOST_GONE_MS && now - longGapEndedAt >= LONG_GAP_KEPT_MS) {
    longGapMs = silentMs;
    longGapEndedAt = now;
  }
  const waking = !refusal && now - longGapEndedAt < LONG_GAP_KEPT_MS;
  const retries = everWelcomed ? (waking ? RECONNECT_MAX_WAKING : RECONNECT_MAX) : refusal ? 0 : FIRST_CONNECT_RETRIES;
  if (reconnectAttempts < retries && ui.roomCode) {
    const room = ui.roomCode;
    reconnectAttempts += 1;
    ui.status = "connecting";
    // Reconnect with the intent appropriate to OUR role: a former leader /
    // creator re-establishes the room ("create"); a follower rejoins ("join")
    // so that if the host has since closed the room the relay's 4404 fires and
    // we settle into "no one is hosting", instead of resurrecting a dead room
    // with "create" and silently becoming its new (blank) leader. A create the
    // relay never answered is still a create: there is no role to read yet.
    const reIntent = ui.isLeader || (!everWelcomed && sessionIntent === "create") ? "create" : "join";
    reconnectTimer = setTimeout(() => connect(room, reIntent, true), Math.min(RECONNECT_WAIT_MAX_MS, 1500 * reconnectAttempts));
  } else {
    ui.status = "error";
    ui.canRejoin = everWelcomed || reloadedFrom != null;
    // The player shows no error text of its own.
    if (everWelcomed) showPartyToast("You lost the watch party");
    ui.error = refusal ?? (everWelcomed
      ? "Lost the watch party connection."
      : "Couldn't connect to the watch party. The relay may be unreachable, the party may be full, or the app token may be wrong.");
  }
  emit();
}

function startHeartbeat() {
  stopHeartbeat();
  const ping = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    awaitingPong = true;
    // A bare text frame: the relay answers it without waking the room, and an
    // older relay drops it as malformed.
    try { ws.send("ping"); } catch { /* the close handler takes it from here */ }
  };
  heartbeatTimer = setInterval(() => {
    if (!awaitingPong) { ping(); return; }
    // No answer to the very first ping means a relay that cannot answer one.
    if (!relayAnswersPings) { stopHeartbeat(); return; }
    console.warn("[watch] the relay stopped answering, reconnecting");
    dropSocket();
    handleDrop(null);
  }, HEARTBEAT_MS);
  ping();
}

function stopHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  relayAnswersPings = false;
  awaitingPong = false;
}

/** Let go of the socket without hearing from it again. */
function dropSocket() {
  if (!ws) return;
  ws.onmessage = ws.onerror = ws.onclose = null;
  try { ws.close(); } catch { /* ignore */ }
  ws = null;
}

function buildUrl(base: string, code: string, intent: "join" | "create"): string {
  let b = base.trim();
  // Tolerate http(s):// by upgrading to ws(s):// — a common copy-paste slip.
  if (b.startsWith("https://")) b = "wss://" + b.slice(8);
  else if (b.startsWith("http://")) b = "ws://" + b.slice(7);
  if (!b.startsWith("ws://") && !b.startsWith("wss://")) {
    b = "wss://" + b; // bare host → assume secure
  }
  b = b.replace(/\/+$/, "");
  const params = new URLSearchParams();
  params.set("name", getDisplayName());
  params.set("cid", getClientId());
  params.set("cs", getClientSecret()); // per-install ownership proof (see relay auth.js)
  // join → the relay refuses to auto-create if nobody's hosting (so we can
  // offer "create it"). create/reconnect → auto-create / re-establish.
  params.set("intent", intent);
  params.set("rc", "1"); // we read refusals from the close code (an older relay ignores this)
  const v = bridge?.getLocal().videoKey ?? "";
  if (v) params.set("video", v);
  const av = wireAvatar();
  if (av) params.set("av", av); // an older relay ignores it
  const token = getAppToken();
  if (token) params.set("t", token);
  // `new URL` validates the result and throws on garbage.
  return new URL(`${b}/room/${code}?${params.toString()}`).toString();
}

function teardown() {
  stopLeaderTimer();
  stopHeartbeat();
  clearPendingApply();
  clearHostOffTitle();
  clearPendingLeaves(); // stale deferred-leave toasts must not fire across a (re)connect
  ui.memberStats = {}; // transient buffer stats don't survive a (re)connect — they repopulate
  ui.memberImages = {}; // the relay re-sends everyone's pictures after the welcome
  if (statEmitTimer) { clearTimeout(statEmitTimer); statEmitTimer = null; }
  if (rosterEmitTimer) { clearTimeout(rosterEmitTimer); rosterEmitTimer = null; }
  clearRosterToasts();
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  // A pending vote-error timeout would otherwise fire into a torn-down / re-
  // connected room, emitting a stale error. Clear it with the rest.
  if (voteErrorTimer) { clearTimeout(voteErrorTimer); voteErrorTimer = null; ui.voteError = null; }
  if (voteExpiryTimer) { clearTimeout(voteExpiryTimer); voteExpiryTimer = null; }
  dropSocket();
}

function setError(msg: string) {
  ui.status = "error";
  ui.error = msg;
  emit();
}

/** The relay found nobody hosting. A user's join settles at once. A RECONNECT
 *  may just have beaten the host back: a relay redeploy / DO recycle drops every
 *  socket together and every member retries on the same 1.5 s step, so a
 *  follower reaching the empty DO first would strand on "no one is hosting"
 *  while the host re-creates the room a moment later. Retry (still as a join,
 *  never resurrecting the room) as often as after a drop before settling. Counted
 *  apart: a network that was slow to return has used up tries of its own. */
function handleNotFound(code: string | null) {
  if (reconnecting && notFoundTries < RECONNECT_MAX && ui.roomCode) {
    const room = ui.roomCode;
    teardown(); // nulls the handlers, so the trailing 4404 close is not handled twice
    notFoundTries += 1;
    ui.status = "connecting";
    emit();
    reconnectTimer = setTimeout(() => connect(room, "join", true), 1500 * notFoundTries);
    return;
  }
  enterNotFound(code);
}

/** Settle into the "no one is hosting this code" state (the Lobby then offers
 *  "create it instead"). Sets roomNotFound so onclose won't reconnect, tears the
 *  socket down, and stashes the code for the create affordance. Driven by BOTH a
 *  `room-not-found` frame and a 4404 close code (whichever arrives). */
function enterNotFound(code: string | null) {
  forgetRoom();
  roomNotFound = true;
  teardown();
  if (everWelcomed) showPartyToast("The watch party has ended");
  ui.status = "not-found";
  ui.pendingCode = code;
  ui.roomCode = null;
  ui.selfId = null;
  ui.members = [];
  ui.leaderId = null;
  ui.error = null;
  emit();
}

function send(obj: unknown) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch { /* dropped */ }
  }
}

// ── Inbound protocol ────────────────────────────────────────────────────────

function handleMessage(data: string, goneMs: number) {
  const msg = JSON.parse(data) as ServerMsg;
  switch (msg.t) {
    case "welcome": {
      // A transport that opens then drops at once (a DO recycle, a proxy that
      // 101s then resets) never gets here, so it cannot retry forever.
      reconnectAttempts = 0;
      notFoundTries = 0;
      const returning = everWelcomed;
      const reloaded = reloadedFrom != null;
      const heldKey = ui.roomVideoKey; // the room's title as we last knew it
      everWelcomed = true;
      reloadedFrom = null;
      ui.status = "connected";
      ui.error = null;
      startHeartbeat();
      // A poll decided or expired while we were away is not re-sent. The relay
      // follows this frame with the open ones, when there are any.
      ui.activeVotes = [];
      ui.selfId = msg.selfId;
      ui.leaderId = msg.leaderId ?? null;
      serverClockOffset = msg.serverNow - performance.now();
      ui.caps = Array.isArray(msg.caps) ? msg.caps.filter((c): c is string => typeof c === "string") : [];
      setReactLimit(msg.reactLimit);
      ui.hostTracks = cleanTracks(msg.tracks);
      // The host's tracks are re-sent to a relay that may have forgotten them.
      lastSentTracks = null;
      ui.members = msg.members;
      // Pictures: the relay sends everyone else's next; ours is local.
      ui.memberImages = {};
      if (ui.caps.includes("avatar")) {
        const mine = getPartyAvatar()?.source === "custom" ? getPartyAvatarImage() : null;
        if (mine) {
          ui.memberImages[msg.selfId] = mine;
          send({ t: "avatar-img", img: mine });
        }
        // Changed while this socket was being opened.
        const me = msg.members.find((m) => m.id === msg.selfId);
        if (me && (me.avatar ?? null) !== wireAvatar()) send({ t: "hello", avatar: wireAvatar() });
      }
      previousMemberIds = new Set(msg.members.map((m) => m.id)); // seed (no join toasts on welcome)
      toastedMembers = new Set(msg.members.map((m) => m.id)); // everyone present is already "announced"
      recomputeLeader(); // needs members + selfId + leaderId — before ingest so we know ownership
      // A reconnecting LEADER already on the room's ESTABLISHED title re-asserts
      // its CURRENT local playback over the relay's persisted state, which can be
      // stale (e.g. we started playing during the drop — a control that never
      // broadcast). For that case we ingest labels WITHOUT driving local playback
      // (`drive=false`), so the leader isn't snapped to the relay's stale paused
      // snapshot, then re-broadcast our true local state. Guarded on already
      // owning the title, so a fresh room isn't auto-seeded with whatever we're
      // watching. If we're now playing, staging is over — clear it.
      const local = bridge?.getLocal();
      // The relay forgets a room once its last socket closes, so a host who was
      // alone in it, or whose whole party dropped together, comes back to a
      // blank one. It is still their title: put it back.
      const roomForgot = returning && heldKey != null && msg.state.videoKey == null;
      const ownerReconnect =
        ui.isLeader && local != null && local.videoKey != null
        && local.videoKey === (roomForgot ? heldKey : msg.state.videoKey);
      // Somebody else moved the room while we were gone. A host who was out of
      // the player then catches up to it like anyone else (joinsParty).
      if (!ownerReconnect && msg.state.driverId !== msg.selfId) droveKey = null;
      // The title may have changed since the address of this socket was built.
      const selfEntry = msg.members.find((m) => m.id === msg.selfId);
      if (local && selfEntry && (selfEntry.videoKey ?? null) !== local.videoKey) {
        send({ t: "video", videoKey: local.videoKey, title: local.title });
        selfEntry.videoKey = local.videoKey;
      }
      // The room was watched by the host too, so the moment nobody ELSE was on the
      // title says nothing about where a stand-in has taken it since.
      if (ownerReconnect) watchersLeftAt = null;
      if (roomForgot && ownerReconnect) {
        // Keep the labels: a blank state is not news, and the re-assert below
        // reads the room's last place from here when our own player has none.
        ui.staging = localStaging;
        recomputeSync();
      } else {
        ingestRoomState(msg.state, !ownerReconnect);
      }
      // Gone long enough for a stand-in to have taken the party elsewhere (this PC
      // slept, the network was out): the room is right, not where this player
      // stopped. Close by, our own state still wins, as after any short drop.
      const roomWentOn = (returning || reloaded) && ownerReconnect && !roomForgot && local != null
        && goneMs > HOST_GONE_MS
        && msg.members.some((m) => m.id !== msg.selfId && m.videoKey === msg.state.videoKey)
        && Math.abs(expectedPosition(msg.state) - local.position) > HOST_GONE_DRIFT_S;
      if (roomWentOn && local) {
        localStaging = ui.amStaging = !!msg.state.staging;
        if (!local.loading) {
          resyncToRoom(true);
          showPartyToast("Caught up with the party");
        }
      } else if (ownerReconnect && local) {
        // What they asked for, not what mpv has reported: a pause or a hold made
        // as the socket came back would otherwise go out as "playing".
        const paused = local.intendedPaused ?? local.paused;
        // Opening a file resets the pause state, so a hold outlasts a load.
        if (!paused && !local.loading) { localStaging = false; ui.amStaging = false; }
        // Same rule as the leader tick: while a load is in flight our position
        // is a projection, not a playhead, and this is the OTHER unprompted
        // broadcast - nobody pressed anything, so a wrong position here is
        // silent. Worse than a tick, in fact: a full control frame is not
        // something a follower can shrug off, so a socket blip during an
        // episode advance would re-assert 0 and seek every in-sync member to
        // the top of an episode they were twenty minutes into.
        //
        // Skipping is safe. `ingestRoomState(…, drive=false)` above already
        // ran, so we are not snapped to the relay's stale snapshot locally,
        // and the leader tick re-asserts the truth within TICK_MS of the seal
        // opening. The staging reconciliation above stays OUTSIDE this guard:
        // it is local bookkeeping, not a broadcast.
        if (!local.loading) broadcastControl(paused, local.position);
        // Behind a cast there is no first frame to wait for, and ticks do not name
        // the title: give the relay back the room as it last was. The TV has played
        // on since, whether or not anybody else was there to watch.
        else if (roomForgot && lastRoomState) {
          const { paused: held, position, speed, updatedAt } = lastRoomState;
          const onS = held ? 0 : Math.max(0, relayNow() - updatedAt) / 1000;
          broadcastControl(held, position + onS * (speed || 1), speed);
        }
      }
      emit();
      break;
    }
    case "members": {
      const prevLeader = ui.leaderId;
      // Nothing changed: a peer re-sent its name or title.
      if ((msg.leaderId ?? null) === prevLeader && sameRoster(msg.members, ui.members)) break;
      ui.leaderId = msg.leaderId ?? null;
      // Diff against the last roster (by stable id) to toast true joins/leaves —
      // never for self, never on the initial welcome (seeded there).
      const newIds = new Set(msg.members.map((m) => m.id));
      // Joins — but a member RETURNING within the leave grace window is a
      // reconnect blip, not a join: cancel the pending "left", emit nothing.
      // toastedMembers makes the announcement idempotent (no re-toast on a
      // flapping peer or a duplicate frame).
      for (const m of msg.members) {
        if (m.id === ui.selfId || previousMemberIds.has(m.id)) continue;
        const pending = pendingLeaveTimers.get(m.id);
        if (pending) {
          clearTimeout(pending);
          pendingLeaveTimers.delete(m.id);
          toastedMembers.add(m.id); // returned within grace — still present
        } else if (!toastedMembers.has(m.id)) {
          toastedMembers.add(m.id);
          rosterToast("joined", m.name);
        }
      }
      // Leaves — DEFERRED so a transient reconnect (the member reappears within
      // the window) doesn't flash "left" then "joined" on every bystander.
      for (const m of ui.members) {
        if (m.id === ui.selfId || newIds.has(m.id) || pendingLeaveTimers.has(m.id)) continue;
        const { id, name } = m;
        const timer = setTimeout(() => {
          pendingLeaveTimers.delete(id);
          toastedMembers.delete(id); // truly gone — a later rejoin re-toasts
          delete ui.memberStats[id]; // drop their buffer readout too
          if (ui.status === "connected") rosterToast("left", name);
        }, 6000);
        pendingLeaveTimers.set(id, timer);
      }
      // A buffer readout belongs to what they were playing: nothing more is sent
      // once the player closes, and the last one would stand for good.
      for (const m of ui.members) {
        const now = msg.members.find((x) => x.id === m.id);
        if (now && (now.videoKey ?? null) !== (m.videoKey ?? null)) delete ui.memberStats[m.id];
      }
      previousMemberIds = newIds;
      ui.members = msg.members;
      // A leaver's picture goes. One whose tag is not "c:" right now stays: its
      // picture can land a frame before the roster that names it.
      if (Object.keys(ui.memberImages).some((id) => !newIds.has(id))) {
        ui.memberImages = Object.fromEntries(Object.entries(ui.memberImages).filter(([id]) => newIds.has(id)));
      }
      // Drop buffer stats for members who left.
      for (const id of Object.keys(ui.memberStats)) {
        if (!newIds.has(id)) delete ui.memberStats[id];
      }
      // Announce a leadership change (transfer or handoff) — but not the initial
      // assignment (prevLeader null) or a no-op repeat.
      if (ui.leaderId && prevLeader && ui.leaderId !== prevLeader) {
        const ldr = msg.members.find((m) => m.id === ui.leaderId);
        if (ui.leaderId === ui.selfId) showPartyToast("You're the host now", { tone: "leader" });
        else if (ldr) showPartyToast(`${ldr.name} is the host now`, { tone: "leader" });
      }
      // A crown handed over still lists the host it came from. One that fell here
      // because they dropped does not, and they may be back in a moment.
      recomputeLeader(prevLeader == null || newIds.has(prevLeader));
      recomputeSync();
      emitRoster();
      break;
    }
    case "control": {
      // Our own frames never come back, so one in our name is the relay lifting
      // the last host's hold on our behalf. We have written the room since.
      if (msg.driverId != null && msg.driverId === ui.selfId && lastRoomState?.driverId === ui.selfId) break;
      const prevKey = ui.roomVideoKey;
      // The relay lifting a hold whose host is gone: the same state, only no
      // longer staged. Anyone still held is already paused right there, and
      // anyone who went on without the host must not be thrown back to it.
      const was = lastRoomState;
      const release = !!was?.staging && !msg.staging && msg.paused
        && msg.videoKey === was.videoKey && msg.position === was.position;
      if (!release) droveKey = null;
      ingestRoomState(msg, !release);
      // We never hear our own frames, so one that lifts the hold means the relay
      // released it (the host who held it left or handed the crown over).
      if (!msg.staging) { localStaging = false; ui.amStaging = false; }
      // The host just selected / changed the party stream — call attention to
      // it for followers who aren't on it yet (a once-per-change toast; the pill
      // also animates while roomVideoKey is set but we're not in sync).
      if (!ui.isLeader && ui.roomVideoKey != null && ui.roomVideoKey !== prevKey && !ui.inSync) {
        if (followsHostTo(was, msg)) {
          showPartyToast("Following the host", { tone: "leader" });
          const target = {
            metaId: ui.roomMetaId as string, mediaType: ui.roomMediaType, videoKey: ui.roomVideoKey,
            title: ui.roomTitle, streamKey: ui.roomStreamKey,
          };
          // After this frame's emit: the bridge sets React state.
          queueMicrotask(() => {
            if (bridge && ui.status === "connected" && ui.roomVideoKey === target.videoKey) {
              (bridge.followVideo ?? bridge.openVideo)(target);
            }
          });
        } else {
          showPartyToast("Stream selected", { tone: "leader" });
        }
      }
      emit();
      break;
    }
    case "tracks": {
      ui.hostTracks = cleanTracks(msg);
      emit();
      break;
    }
    case "react": {
      if (msg.from === ui.selfId || !isPartyReaction(msg.emoji)) break;
      const who = ui.members.find((m) => m.id === msg.from);
      if (!who) break;
      fireReaction({ from: msg.from, name: who.name, emoji: msg.emoji });
      break;
    }
    case "countdown": {
      // Only for the hold it was started on (a late frame after the start, or
      // after the host left, is old news).
      const local = msg.at == null || !ui.staging ? null : msg.at - serverClockOffset;
      ui.countdownAt = local != null && local > performance.now() - 1000 ? local : null;
      emit();
      break;
    }
    case "tick":
      applyTick(msg.position, msg.paused, msg.speed, msg.driverId);
      break;
    case "video":
      // Presence-only; the following `members` frame carries the roster.
      break;
    case "stat": {
      // A peer's buffer telemetry — store it for the per-member readout. Never
      // our own echo (we set self locally in notifyLocalBuffer).
      if (msg.from && msg.from !== ui.selfId) {
        ui.memberStats[msg.from] = {
          pct: typeof msg.pct === "number" ? msg.pct : null,
          seconds: typeof msg.seconds === "number" ? msg.seconds : null,
          stalled: !!msg.stalled,
          ts: Date.now(),
        };
        emitStatsCoalesced();
      }
      break;
    }
    case "votes": {
      // A winner left the list with its own frame, so whatever else is gone was
      // voted down or ran out. The slack is the welcome's travel time.
      const open = new Set(msg.votes.map((v) => v.id));
      for (const v of ui.activeVotes) if (!open.has(v.id)) toastLostVote(v, voteRemainingMs(v) < 2000);
      ui.activeVotes = msg.votes;
      armVoteExpiry();
      emit();
      break;
    }
    case "vote-won": {
      // Pin EVERY distinct winner — two near-simultaneous wins must not clobber
      // each other (an earlier agreed title would silently vanish). Newest first,
      // deduped, capped so a long session can't grow the pinned list unbounded.
      // Drop it from the active list immediately (the trailing `votes` frame
      // confirms, but don't wait for it).
      if (!ui.wonVotes.some((v) => v.id === msg.vote.id)) {
        ui.wonVotes = [msg.vote, ...ui.wonVotes].slice(0, 5);
      }
      ui.activeVotes = ui.activeVotes.filter((v) => v.id !== msg.vote.id);
      emit();
      break;
    }
    case "avatar-img": {
      if (typeof msg.id !== "string" || msg.id === ui.selfId) break;
      if (msg.img === null) {
        if (!(msg.id in ui.memberImages)) break;
        const { [msg.id]: _gone, ...rest } = ui.memberImages;
        ui.memberImages = rest;
      } else if (isAvatarImage(msg.img)) {
        ui.memberImages = { ...ui.memberImages, [msg.id]: msg.img };
      } else break;
      emit();
      break;
    }
    case "vote-error":
      setVoteError(msg.reason);
      break;
    case "room-not-found":
      // A join found no host — surface the "create it instead" affordance. (The
      // 4404 close code in onclose is the fallback if this frame doesn't land.)
      handleNotFound(msg.code || ui.roomCode);
      break;
    default:
      break;
  }
}

/** Adopt a new shared room state — update the "what we're watching" labels and,
 *  if we're on that title, snap local playback to it. `drive=false` updates the
 *  labels but does NOT touch local playback — used when a reconnecting
 *  owner-leader re-asserts (its own local state is authoritative; snapping it to
 *  the relay's possibly-stale paused snapshot would pause a leader who started
 *  playing during the drop). */
function ingestRoomState(state: RoomState, drive = true) {
  lastRoomState = state;
  ui.roomVideoKey = state.videoKey;
  ui.roomMetaId = state.metaId ?? null;
  ui.roomMediaType = state.mediaType ?? null;
  ui.roomTitle = state.title;
  ui.roomStreamLabel = state.streamLabel ?? null;
  ui.roomStreamKey = state.streamKey ?? null;
  ui.roomPaused = state.paused;
  ui.staging = !!state.staging;
  // A countdown that ended over a second ago never started (its host went
  // before the start): never act on it (the hold stands until the relay lifts it).
  const cdLocal = ui.staging && typeof state.countdownAt === "number" ? state.countdownAt - serverClockOffset : null;
  ui.countdownAt = cdLocal != null && cdLocal > performance.now() - 1000 ? cdLocal : null;
  if (ui.hostTracks && ui.hostTracks.videoKey !== state.videoKey) ui.hostTracks = null;
  recomputeSync();
  // With the host away nobody is driving: what is stored is where they left it,
  // and this member has had their own controls since.
  if (!drive || !ui.inSync || ui.hostAway || !bridge) return;
  // A file still opening takes neither a seek nor a clean pause (paused at 0:00
  // it never reports a first frame). App resyncs it on that frame.
  if (bridge.getLocal().loading) return;
  const target = expectedPosition(state);
  applyRemote(state.paused, target, state.speed ?? 1);
}

/** Drift correction from the leader's tick. Only nudge when we're in sync and
 *  the room is playing, and only past the threshold. Ticks are honored ONLY
 *  from the current leader — this rejects a stale ex-leader's in-flight tick
 *  during a membership change and a non-leader peer spamming forged ticks. */
function applyTick(position: number, paused: boolean, speed: number | undefined, driverId: string | null) {
  if (paused || !Number.isFinite(position)) return;
  if (!driverId || driverId !== effectiveLeaderId()) return;
  droveKey = null;
  const tickSpeed = Number.isFinite(speed) && (speed as number) > 0 ? (speed as number) : null;
  // The freshest word on where the room is. The last control frame alone drifts
  // by every stall the leader has had since, and a member who joins or reloads
  // now starts from this.
  if (lastRoomState) {
    lastRoomState = {
      ...lastRoomState, paused: false, position,
      speed: tickSpeed ?? lastRoomState.speed,
      updatedAt: relayNow(),
    };
  }
  if (!ui.inSync || !bridge) return;
  const local = bridge.getLocal();
  const spd = tickSpeed ?? local.speed;
  // Self-heal a locally-paused follower while the room is PLAYING (we passed the
  // `paused` guard above, and the leader only ticks when it is itself playing).
  // A pause that did not come from a leader control frame (a minimize-edge, a
  // buffering stall, a missed resume) is otherwise never corrected by ticks and
  // sticks until the host next acts — a silent, sticky desync. The driverId
  // guard above means a forged tick can't trigger this resume.
  if (local.paused) {
    applyRemote(false, position, spd);
    return;
  }
  // Waiting for data already. Another seek throws away what has arrived and
  // starts the request over, so a source that needs longer than a tick to
  // refill would never play again. The tick after it recovers catches it up.
  if (local.loading || local.stalled) return;
  if (Math.abs(local.position - position) > DRIFT_THRESHOLD_S) {
    applyRemote(false, position, spd);
  } else if (Math.abs(spd - local.speed) > 0.01) {
    // Position is fine but the leader's speed drifted (e.g. a missed control
    // frame) — match it WITHOUT a seek (position === local.position so apply's
    // seek check is a no-op). Keeps followers locked to the leader's speed.
    applyRemote(false, local.position, spd);
  }
}

/** Extrapolate the room's current position from a state stamped at updatedAt
 *  (server clock). */
function expectedPosition(state: RoomState): number {
  if (state.paused) return state.position;
  // Only while somebody is playing it. A room left at 10:00 is still at 10:00
  // forty minutes later, not past the end of the episode.
  const until = watchersLeftAt != null && state.updatedAt <= watchersLeftAt ? watchersLeftAt
    : roomWatched ? relayNow() : state.updatedAt;
  const elapsed = Math.max(0, (until - state.updatedAt) / 1000);
  // The room playhead advances at the leader's SPEED, so a non-1x leader moved
  // `elapsed * speed` seconds since updatedAt. Extrapolating raw wall-seconds
  // would land a joiner / resyncer `elapsed*(speed-1)` behind on the first snap.
  const spd = state.speed && state.speed > 0 ? state.speed : 1;
  return state.position + elapsed * spd;
}

function applyRemote(paused: boolean, target: number, speed = 1) {
  if (!bridge) return;
  if (!Number.isFinite(target)) return; // reject NaN/Inf: it would yank to 0
  // mpv counts a negative absolute seek back from the END of the file.
  const position = Math.max(0, target);
  // Throttle a flood of applied seeks (a buggy/malicious peer), but NEVER drop
  // a genuine pause-state change OR a speed change — both must always land (a
  // stale speed is exactly what makes a follower drift and re-seek forever).
  const local = bridge.getLocal();
  const spd = Number.isFinite(speed) && speed > 0 ? speed : local.speed;
  const speedChanged = Math.abs(spd - local.speed) > 0.01;
  const now = performance.now();
  const wait = APPLY_MIN_INTERVAL_MS - (now - lastApplyAt);
  if (paused === local.paused && !speedChanged && wait > 0) {
    // Hold the newest target and apply it when the throttle opens. Dropping it
    // left a PAUSED follower on the wrong frame until the next play: nothing
    // ticks while the leader is paused.
    pendingApply = { paused, position, speed: spd, videoKey: ui.roomVideoKey };
    pendingApplyTimer ??= setTimeout(flushPendingApply, wait);
    return;
  }
  clearPendingApply();
  lastApplyAt = now;
  bridge.apply(paused, position, spd);
}

function flushPendingApply() {
  const p = pendingApply;
  clearPendingApply();
  if (!p || !bridge || !ui.inSync || p.videoKey !== ui.roomVideoKey) return;
  lastApplyAt = performance.now();
  bridge.apply(p.paused, p.position, p.speed);
}

function clearPendingApply() {
  if (pendingApplyTimer) { clearTimeout(pendingApplyTimer); pendingApplyTimer = null; }
  pendingApply = null;
}

function recomputeSync() {
  const local = bridge?.getLocal().videoKey ?? null;
  ui.inSync = ui.roomVideoKey != null && local != null && local === ui.roomVideoKey;
  const watched = ui.roomVideoKey != null
    && ui.members.some((m) => m.id !== ui.selfId && m.videoKey === ui.roomVideoKey);
  if (watchersLeftAt == null || (lastRoomState?.updatedAt ?? 0) > watchersLeftAt) {
    if (watched) watchersLeftAt = null;
    else if (roomWatched) watchersLeftAt = relayNow();
  }
  roomWatched = watched;
  const host = ui.inSync && !ui.isLeader ? ui.members.find((m) => m.id === effectiveLeaderId()) : undefined;
  const offTitle = host?.videoKey != null && host.videoKey !== ui.roomVideoKey;
  if (!offTitle) clearHostOffTitle();
  // Out of the player before, or away since before our own reconnect: still away.
  else if (ui.hostAway || hostAwayAnnounced) hostOffTitle = true;
  else if (!hostOffTitle) {
    hostOffTitleTimer ??= setTimeout(() => {
      hostOffTitleTimer = null;
      hostOffTitle = true;
      recomputeSync();
      emit();
    }, HOST_OFF_TITLE_MS);
  }
  ui.hostAway = host != null && (host.videoKey == null || hostOffTitle);
  if (!ui.hostAway) {
    if (!offTitle) hostAwayAnnounced = false;
  } else if (!hostAwayAnnounced) {
    hostAwayAnnounced = true;
    showPartyToast(
      offTitle ? "The host is on another title. Your controls are back"
        : "The host left the player. Your controls are back",
      { tone: "leader" },
    );
  }
}

function sameRoster(a: WatchMember[], b: WatchMember[]): boolean {
  return a.length === b.length && a.every((m, i) =>
    m.id === b[i].id && m.name === b[i].name && (m.videoKey ?? null) === (b[i].videoKey ?? null)
    && (m.avatar ?? null) === (b[i].avatar ?? null));
}

/** Fallback leader = lowest member id (deterministic across clients). Used only
 *  before the first leader-bearing frame arrives, or against an un-redeployed
 *  relay; normally the relay-provided ui.leaderId wins. */
function leaderId(): string | null {
  if (ui.members.length === 0) return null;
  return ui.members.reduce((a, m) => (m.id < a ? m.id : a), ui.members[0].id);
}

/** The effective leader cid this client believes in (relay value, else fallback). */
function effectiveLeaderId(): string | null {
  return ui.leaderId ?? leaderId();
}

function recomputeLeader(handedOver = true) {
  if (!ui.selfId || ui.members.length === 0) {
    ui.isLeader = false;
    stopLeaderTimer();
    return;
  }
  const isLeader = ui.selfId === effectiveLeaderId();
  const wasLeader = ui.isLeader;
  ui.isLeader = isLeader;
  // The relay holds the tracks of whoever led last: a host who gets the crown
  // back sends theirs again, even unchanged.
  if (isLeader !== wasLeader) lastSentTracks = null;
  rememberRoom(isLeader);
  // The staging hold belongs to whoever wears the crown. A host who hands it
  // over mid-hold gives up "Start now" with it, and the new host takes it over:
  // otherwise one has a button that does nothing and the other no button at all.
  if (wasLeader && !isLeader) {
    localStaging = false;
    ui.amStaging = false;
  } else if (!wasLeader && isLeader && ui.roomVideoKey != null) {
    const local = bridge?.getLocal();
    if (local?.videoKey === ui.roomVideoKey) {
      const paused = local.intendedPaused ?? local.paused;
      // While the host was away everyone had their own controls, so nobody is
      // where the room says. The room follows the new host from here: a paused
      // one sends nothing else, and the others are locked again.
      const free = ui.hostAway;
      if (ui.staging && (!free || paused)) {
        localStaging = true;
        ui.amStaging = true;
      }
      // After a drop the relay still holds the old host's last play or seek, and a
      // host who comes back later catches up to that: tell it where we are.
      if (!handedOver && (free || !ui.staging)) { owesPosition = true; owesFree = free; }
      else if (free && !local.loading) broadcastControl(paused, local.position);
    }
  }
  if (!isLeader) owesPosition = false;
  if (isLeader) startLeaderTimer();
  else stopLeaderTimer();
}

function startLeaderTimer() {
  if (leaderTimer) return;
  let lastRunAt = Date.now();
  let lastRunPosition = bridge?.getLocal().position ?? 0;
  leaderTimer = setInterval(() => {
    const sleptMs = Date.now() - lastRunAt;
    lastRunAt = Date.now();
    if (!bridge || ui.status !== "connected") return;
    const local = bridge.getLocal();
    const playedS = local.position - lastRunPosition;
    lastRunPosition = local.position;
    const pausedNow = local.intendedPaused ?? local.paused;
    // Someone locked to the host until now has not paused on purpose: their stream
    // ran out, or their cast just ended. That must not stop everyone else, so it
    // waits until they are doing what the room does.
    if (owesPosition && (owesFree || pausedNow === lastRoomState?.paused)
      && !local.loading && local.videoKey != null && local.videoKey === ui.roomVideoKey) {
      broadcastControl(pausedNow, local.position);
      return;
    }
    // Only drive drift while WE are watching the room title and playing.
    // `loading` is checked for the same reason as `paused`: our position is
    // not a real playhead, so we have nothing to drive the room with. The
    // videoKey guard does NOT cover this - activeTarget still names the
    // OUTGOING episode for the whole load, so an in-place source swap (which
    // never changes it at all) would otherwise tick a 0 at the room.
    if (local.paused || local.intendedPaused || local.loading) return;
    if (performance.now() - lastControlAt < TICK_QUIET_MS) return;
    if (local.videoKey == null || local.videoKey !== ui.roomVideoKey) return;
    // This PC slept, and the film with it. The socket may have outlived that or be
    // long dead, and who leads by now, and from where, only the relay can say:
    // connect again and let the welcome decide. (A window whose timers run late
    // has played on meanwhile. A host who only stalls keeps ticking.)
    if (sleptMs > HOST_GONE_MS && sleptMs / 1000 - playedS / (local.speed || 1) > HOST_GONE_DRIFT_S) {
      longGapMs = sleptMs;
      longGapEndedAt = Date.now();
      dropSocket();
      handleDrop(null);
      return;
    }
    send({ t: "tick", position: local.position, paused: false, speed: local.speed });
    droveKey = local.videoKey;
    // Our own ticks never come back to us. See applyTick.
    if (lastRoomState) {
      lastRoomState = {
        ...lastRoomState, paused: false, position: local.position, speed: local.speed,
        updatedAt: relayNow(),
      };
    }
  }, TICK_MS);
}

function stopLeaderTimer() {
  if (leaderTimer) { clearInterval(leaderTimer); leaderTimer = null; }
}

// ── Outbound (called by the host app on LOCAL user actions) ─────────────────

/** The local user played / paused / seeked. Broadcast it to the room — but
 *  only if we're establishing the room's title (none yet) or already in sync,
 *  so a member off watching something else can't hijack the party. Suppressed
 *  briefly right after applying a remote action (belt-and-suspenders against
 *  echo). The echo guard is the raw-vs-wrapped control split (apply() uses the
 *  RAW controls, which never call this), so no time-window suppression is
 *  needed — and a blanket window would wrongly swallow a real user action that
 *  happens to land just after a remote frame.
 *
 *  `next` carries the INTENDED post-action paused/position because React state
 *  (and the refs the bridge reads) haven't updated yet at the call site. */
export function notifyLocalControl(next?: { paused: boolean; position: number; speed?: number }): void {
  if (ui.status !== "connected" || !bridge) return;
  const local = bridge.getLocal();
  // No syncable title locally (e.g. LIVE TV reports a null videoKey) — never
  // broadcast. Critical for a LEADER on live: a null-identity control frame
  // would otherwise hit the relay's `?? prev` fallback and RESURRECT the old
  // VOD party stream, yanking every follower to the leader's live playhead.
  if (local.videoKey == null) return;
  // ONLY the party LEADER drives the party's playback (play/pause/seek) and the
  // stream identity. A follower never broadcasts — the relay drops their control
  // frames too, and the player UI disables their transport controls. (This
  // supersedes the old "in-sync follower may also drive" behaviour.)
  if (!ui.isLeader) return;
  broadcastControl(next?.paused ?? local.intendedPaused ?? local.paused, next?.position ?? local.position, next?.speed);
}

/** LEADER ONLY — hand the host crown to another connected member. The relay
 *  validates (current leader + target present) and broadcasts the new leaderId. */
export function transferLeader(targetId: string): void {
  if (ui.status !== "connected" || !ui.isLeader || !targetId || targetId === ui.selfId) return;
  send({ t: "set-leader", target: targetId });
}

/** Send a full control frame AND mirror it into the local room state — we
 *  never receive our own frames, so without this our own inSync / room labels
 *  would lag what we just told everyone else. */
function broadcastControl(paused: boolean, position: number, speed?: number) {
  if (!bridge) return;
  const local = bridge.getLocal();
  // Leader's playback speed — the explicit value when this broadcast IS the
  // speed change, else the current local speed (so play/pause/seek frames carry
  // the leader's current speed for late-applying followers).
  const spd = Number.isFinite(speed) && (speed as number) > 0 ? (speed as number) : (local.speed ?? 1);
  // Belt-and-suspenders: an OWNER must never emit an identity-null control frame
  // (live TV) — the relay would reconstitute the prior identity from `?? prev`.
  if ((ui.isLeader || ui.roomVideoKey == null) && local.videoKey == null) return;
  // Stream/meta IDENTITY (which title + which stream pick + staging) belongs to
  // whoever established the party stream — the leader, or the very first control
  // when the room has no title yet. An in-sync FOLLOWER pausing/seeking only
  // moves the play-head; it must NOT overwrite the host's stream pick with its
  // own per-user debrid resolution, nor clear the host's staging flag. So a
  // non-owner preserves the room identity and re-sends it verbatim.
  const owns = ui.isLeader || ui.roomVideoKey == null;
  const videoKey = owns ? local.videoKey : ui.roomVideoKey;
  const metaId = owns ? local.metaId : ui.roomMetaId;
  const mediaType = owns ? local.mediaType : ui.roomMediaType;
  const title = owns ? local.title : ui.roomTitle;
  const streamLabel = owns ? local.streamLabel : ui.roomStreamLabel;
  const streamKey = owns ? local.streamKey : ui.roomStreamKey;
  const staging = owns ? localStaging : ui.staging;
  ui.roomVideoKey = videoKey;
  ui.roomMetaId = metaId;
  ui.roomMediaType = mediaType;
  ui.roomTitle = title;
  ui.roomStreamLabel = streamLabel;
  ui.roomStreamKey = streamKey;
  ui.roomPaused = paused;
  ui.staging = staging;
  ui.amStaging = localStaging;
  if (!staging) ui.countdownAt = null;
  // Mirrored too: it is what a later hand-over or reload reads, and we never
  // hear our own frames back.
  lastRoomState = {
    paused, position, speed: spd, videoKey, metaId, mediaType, title, streamLabel, streamKey,
    staging, updatedAt: relayNow(), driverId: ui.selfId,
  };
  recomputeSync();
  lastControlAt = performance.now();
  owesPosition = false;
  droveKey = videoKey;
  send({
    t: "control", paused, position, speed: spd,
    videoKey, metaId, mediaType, title, streamLabel, streamKey, staging,
  });
  emit();
}

/** Start (or switch) the party's stream and HOLD it (staging) for the party to
 *  join. Bypasses the in-sync gate — this IS the new party content. LEADER ONLY
 *  (only the leader delegates a stream); called by the host right after their
 *  stream loads (paused). */
export function startPartyStream(at?: number): void {
  if (ui.status !== "connected" || !bridge || !ui.isLeader) return;
  if (bridge.getLocal().videoKey == null) return;
  localStaging = true;
  setPreparingPartyStage(false, true);
  // Where the host really is: a resumed episode is held at its resume point, so
  // members who join during the hold buffer there and not at the start. `at`
  // is the exact point the host's player was just sent back to (its reported
  // position still lags that seek).
  const position = at != null && Number.isFinite(at) ? Math.max(0, at) : bridge.getLocal().position;
  broadcastControl(true, position);
}

/** LEADER ONLY — clear the party's selected stream so the NEXT stream the
 *  leader plays (re-)establishes it (even the same title). Resets the room to
 *  blank (the relay's `clear-stream` handler writes the blank state explicitly,
 *  bypassing its identity-preserving `?? prev` fallback). */
export function clearPartyStream(): void {
  if (ui.status !== "connected" || !ui.isLeader) return;
  localStaging = false;
  send({ t: "clear-stream" });
  // We never receive our own frames — blank the local room state optimistically.
  Object.assign(ui, BLANK_ROOM);
  lastRoomState = null;
  ui.amStaging = false;
  ui.hostTracks = null;
  ui.countdownAt = null;
  lastSentTracks = null;
  recomputeSync();
  emit();
}

/** Is there a party stream currently delegated? (drives the leader's "Clear
 *  stream" affordance.) */
export function hasPartyStream(): boolean {
  return ui.roomVideoKey != null;
}

/** Whether WE are the one holding a staged stream (drives the host's
 *  "waiting for party / Start now" UI + the auto-start effect). */
export function amStagingHost(): boolean {
  return localStaging && ui.status === "connected";
}

/** Clear our staging flag (host pressed "Start now" / auto-started). The
 *  caller then unpauses local playback, whose broadcast carries staging=false. */
export function setLocalStaging(v: boolean): void {
  localStaging = v;
  ui.amStaging = v;
  if (!v) ui.countdownAt = null;
  emit();
}

/** Members (besides us) currently on the party's title — the "ready" count. */
export function readyCount(): number {
  if (!ui.roomVideoKey) return 0;
  return ui.members.filter((m) => m.id !== ui.selfId && m.videoKey === ui.roomVideoKey).length;
}

/** True once every OTHER member is on the party's title — the auto-start
 *  trigger. Excludes self (and reads self-readiness from local truth, not the
 *  relay roster which lags) AND requires at least one other member, so a solo
 *  host keeps waiting on the staging banner (with the Start-now override)
 *  instead of blowing straight through it. */
export function everyoneReady(): boolean {
  if (!ui.roomVideoKey) return false;
  const selfReady = (bridge?.getLocal().videoKey ?? null) === ui.roomVideoKey;
  const others = ui.members.filter((m) => m.id !== ui.selfId);
  return selfReady && others.length > 0 && others.every((m) => m.videoKey === ui.roomVideoKey);
}

/** Open the party's title locally, landing on the stream picker. */
export function openRoomVideo(): void {
  if (!bridge || !ui.roomMetaId) return;
  bridge.openVideo({
    metaId: ui.roomMetaId, mediaType: ui.roomMediaType, videoKey: ui.roomVideoKey,
    title: ui.roomTitle, streamKey: ui.roomStreamKey,
  });
}

/** The local user switched what they're watching (active target changed).
 *  Updates presence + the sync gate. The actual snap-to-room is DEFERRED to
 *  resyncToRoom() on first decoded frame — seeking/pausing a stream that hasn't
 *  loaded yet is a no-op on this libmpv build, so a member who Joins would land
 *  un-synced (playing from 0 while the party is paused mid-film). */
export function notifyLocalVideo(): void {
  if (ui.status !== "connected" || !bridge) return;
  const local = bridge.getLocal();
  send({ t: "video", videoKey: local.videoKey, title: local.title });
  if (ui.selfId) delete ui.memberStats[ui.selfId];
  console.info(
    `[watch] local video → videoKey=${local.videoKey ?? "none"} (roomVideoKey=${ui.roomVideoKey ?? "none"}, inSync=${ui.inSync})`,
  );
  recomputeSync();
  emit();
}

/** Snap local playback to the current room state — call once the local stream
 *  has its first frame (so the seek/pause actually lands). Safe no-op unless we
 *  are in sync on the room's title with a known room state. Never for the
 *  leader (the room follows them, not the other way round), except `asHeir`: a
 *  member handed the crown while their join was still loading, whose playhead is
 *  behind the room by the whole load. */
export function resyncToRoom(asHeir = false): void {
  if (!bridge || !ui.inSync || ui.hostAway || (ui.isLeader && !asHeir) || !lastRoomState) return;
  const { paused, speed = 1 } = lastRoomState;
  const position = expectedPosition(lastRoomState);
  applyRemote(paused, position, speed);
  // The new host leads from here: whoever went on alone before has to hear it.
  if (ui.isLeader && Number.isFinite(position)) broadcastControl(paused, position, speed);
}

/** Would playing `videoKey` now be joining the party, so that it starts where the
 *  room is? Always for a follower. For the leader only when they have never
 *  driven it: the crown can pass to a member who was browsing, and their own
 *  resume point would otherwise become everyone's position. */
export function joinsParty(videoKey: string): boolean {
  if (ui.status !== "connected" || ui.roomVideoKey == null || ui.roomVideoKey !== videoKey) return false;
  return !ui.isLeader || (droveKey !== videoKey && bridge?.getLocal().videoKey !== videoKey);
}

/** Is our player showing the party's title right now, reconnects included? The
 *  keep-playing-while-minimised policy reads this: `inSync` alone drops during a
 *  relay blip, and a host minimising in that window would pause for everyone. */
export function isPartyPlaybackLive(): boolean {
  if (ui.status === "connected") return ui.inSync;
  if (ui.status !== "connecting" || ui.roomVideoKey == null) return false;
  return bridge?.getLocal().videoKey === ui.roomVideoKey;
}

/** The party's current synced position (extrapolated from the last room state),
 *  so a follower opening the party stream can BYPASS the resume prompt and land
 *  in sync. Null when there's no established room stream yet (caller falls back
 *  to 0; resyncToRoom fine-tunes on the first decoded frame). */
export function getPartyStartPosition(): number | null {
  if (ui.roomVideoKey == null || !lastRoomState) return null;
  const p = expectedPosition(lastRoomState);
  return Number.isFinite(p) ? Math.max(0, p) : null;
}

/** Feed local buffer telemetry (from the engine's cache poll) to the party.
 *  Throttled: sent at most every BUFFER_SEND_INTERVAL_MS, plus immediately when
 *  the stall state flips. Also stamps our own entry for the local readout. */
export function notifyLocalBuffer(info: { pct: number | null; seconds: number | null; stalled: boolean }): void {
  if (ui.status !== "connected" || ui.selfId == null) return;
  const now = performance.now();
  // Send every BUFFER_SEND_INTERVAL_MS, or sooner on a stall flip — but never
  // faster than BUFFER_FLIP_MIN_GAP_MS, so a flapping stall can't burst-spam.
  const minGap = info.stalled !== lastBufferStalled ? BUFFER_FLIP_MIN_GAP_MS : BUFFER_SEND_INTERVAL_MS;
  if (now - lastBufferSentAt < minGap) return;
  lastBufferSentAt = now;
  lastBufferStalled = info.stalled;
  ui.memberStats[ui.selfId] = { pct: info.pct, seconds: info.seconds, stalled: info.stalled, ts: Date.now() };
  send({ t: "stat", pct: info.pct, seconds: info.seconds, stalled: info.stalled });
  emit();
}

// ── Vote to Watch ────────────────────────────────────────────────────────────

/** Total lifetime of a poll (mirrors the relay's VOTE_TTL_MS) — the denominator
 *  for the countdown ring. */
export const VOTE_TOTAL_MS = 60 * 1000;
export const VOTE_MAX_ACTIVE = 3;

/** Vote toasts in any 10 s: a peer opening and refusing polls in a loop must not
 *  fill everyone's screen. */
const VOTE_TOAST_MAX = 4;
let voteToastTimes: number[] = [];
export function voteToast(message: string, opts?: { tone?: "success"; quiet?: boolean; duration?: number }): void {
  const now = Date.now();
  voteToastTimes = voteToastTimes.filter((t) => now - t < 10_000);
  if (voteToastTimes.length >= VOTE_TOAST_MAX) return;
  voteToastTimes.push(now);
  showPartyToast(message, opts);
}
export function voteTitle(vote: VotePoll): string {
  const chars = Array.from(vote.title);
  return chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : vote.title;
}
function toastLostVote(vote: VotePoll, ranOut: boolean) {
  voteToast(ranOut ? `The vote on ${voteTitle(vote)} ran out of time` : `The party voted no on ${voteTitle(vote)}`,
    { quiet: true });
}

// The relay drops an expired poll only when its next vote message comes in, so a
// quiet room never hears of it: the deadline is ours to keep.
let voteExpiryTimer: ReturnType<typeof setTimeout> | null = null;
function armVoteExpiry() {
  if (voteExpiryTimer) { clearTimeout(voteExpiryTimer); voteExpiryTimer = null; }
  if (ui.activeVotes.length === 0) return;
  voteExpiryTimer = setTimeout(() => {
    voteExpiryTimer = null;
    const lost = ui.activeVotes.filter((v) => voteRemainingMs(v) <= 0);
    ui.activeVotes = ui.activeVotes.filter((v) => !lost.includes(v));
    for (const v of lost) toastLostVote(v, true);
    armVoteExpiry();
    emit();
  }, Math.min(...ui.activeVotes.map(voteRemainingMs)) + 50);
}

let voteErrorTimer: ReturnType<typeof setTimeout> | null = null;
function setVoteError(reason: string) {
  ui.voteError = reason;
  emit();
  if (voteErrorTimer) clearTimeout(voteErrorTimer);
  voteErrorTimer = setTimeout(() => { ui.voteError = null; emit(); }, 4000);
}
export function clearVoteError(): void {
  if (voteErrorTimer) { clearTimeout(voteErrorTimer); voteErrorTimer = null; }
  ui.voteError = null;
  emit();
}

/** Propose a "Vote to Watch" poll for a catalog item. Returns false (with a
 *  surfaced error) if not in a party or the 3-vote cap is already reached. */
export function startVote(item: {
  metaId: string; mediaType: string | null; title: string; poster: string | null;
}): boolean {
  if (ui.status !== "connected") {
    setVoteError("Join a watch party first.");
    return false;
  }
  // Guard against the LIVE polls only — a client-expired-but-not-yet-swept poll
  // (quiet room, no relay traffic since its deadline) must not falsely block a
  // new proposal that the relay would actually accept.
  const live = ui.activeVotes.filter((v) => voteRemainingMs(v) > 0);
  if (live.length >= VOTE_MAX_ACTIVE) {
    setVoteError(`Only ${VOTE_MAX_ACTIVE} votes can run at once.`);
    return false;
  }
  if (live.some((v) => v.metaId === item.metaId)) {
    setVoteError("There's already a vote for that title.");
    return false;
  }
  send({
    t: "vote-start",
    metaId: item.metaId, mediaType: item.mediaType,
    title: item.title, poster: item.poster,
  });
  return true;
}

/** Cast (or change is not allowed — one vote per member) on an active poll. */
export function castVote(voteId: string, choice: "yes" | "no"): void {
  if (ui.status !== "connected") return;
  send({ t: "vote-cast", voteId, choice });
}

/** Whether WE have already cast on a poll (drives button state). */
export function haveVoted(vote: VotePoll): boolean {
  return ui.selfId != null && vote.voters.includes(ui.selfId);
}

/** Remaining ms on a poll, on our calibrated view of the server clock. */
export function voteRemainingMs(vote: VotePoll): number {
  return Math.max(0, vote.expiresAt - relayNow());
}

export function dismissWonVote(id: string): void {
  ui.wonVotes = ui.wonVotes.filter((v) => v.id !== id);
  emit();
}

// ── Relay features (caps), follow the host, tracks, reactions, countdown ──────

/** Does our relay support `cap` (`welcome.caps`)? False on an older relay. */
export function hasRelayCap(cap: string): boolean {
  return ui.status === "connected" && ui.caps.includes(cap);
}

export function setFollowHost(on: boolean): void {
  ui.followHost = on;
  try { localStorage.setItem(LS_FOLLOW_HOST, on ? "1" : "0"); } catch { /* private mode */ }
  emit();
}

/** Should a member follow the host from the room state `was` to `next`? Only
 *  to another episode of the SAME title, only if they were watching the one
 *  the host left (a member browsing, or on something else, is not moved), and
 *  only when they asked for it. A different title stays a "Stream selected"
 *  toast: nobody is pulled into a film they did not pick. */
function followsHostTo(was: RoomState | null, next: RoomState): boolean {
  if (!ui.followHost || ui.isLeader || !bridge || !was) return false;
  if (was.videoKey == null || next.videoKey == null || was.videoKey === next.videoKey) return false;
  if (was.metaId == null || was.metaId !== next.metaId) return false;
  return bridge.getLocal().videoKey === was.videoKey;
}

function cleanTrack(v: unknown): TrackRef | null {
  if (!v || typeof v !== "object") return null;
  const o = v as { lang?: unknown; title?: unknown };
  const lang = typeof o.lang === "string" && o.lang ? o.lang.slice(0, 16) : null;
  const title = typeof o.title === "string" && o.title ? o.title.slice(0, 120) : null;
  return lang || title ? { lang, title } : null;
}
function cleanTracks(v: unknown): HostTracks | null {
  if (!v || typeof v !== "object") return null;
  const o = v as { videoKey?: unknown; audio?: unknown; sub?: unknown; subOff?: unknown };
  if (typeof o.videoKey !== "string" || !o.videoKey) return null;
  return { videoKey: o.videoKey, audio: cleanTrack(o.audio), sub: cleanTrack(o.sub), subOff: !!o.subOff };
}

let lastSentTracks: string | null = null;
/** LEADER: tell the room which audio and subtitles we picked for the title the
 *  room is on, so a member can match them. Language and title only, never a
 *  url (an addon subtitle keeps its url in the player's track list). Sent only
 *  when it changed, and only to a relay that forwards it. */
export function publishLocalTracks(t: { videoKey: string; audio: TrackRef | null; sub: TrackRef | null; subOff: boolean }): void {
  if (!ui.isLeader || !hasRelayCap("tracks") || t.videoKey !== ui.roomVideoKey) return;
  const frame = {
    videoKey: t.videoKey, audio: cleanTrack(t.audio), sub: t.subOff ? null : cleanTrack(t.sub), subOff: t.subOff,
  };
  const key = JSON.stringify(frame);
  if (key === lastSentTracks) return;
  lastSentTracks = key;
  send({ t: "tracks", ...frame });
}

// Reactions: not UI state (they come and go in a second), a listener list.
export interface PartyReactionEvent { from: string; name: string; emoji: string; self?: boolean }
const reactionListeners = new Set<(e: PartyReactionEvent) => void>();
export function subscribeReactions(cb: (e: PartyReactionEvent) => void): () => void {
  reactionListeners.add(cb);
  return () => { reactionListeners.delete(cb); };
}
function fireReaction(e: PartyReactionEvent) {
  for (const cb of reactionListeners) {
    try { cb(e); } catch { /* a listener must not break the socket handler */ }
  }
}
function isPartyReaction(v: unknown): v is string {
  return typeof v === "string" && (PARTY_REACTIONS as readonly string[]).includes(v);
}
// The relay's own limit (`welcome.reactLimit`), else the first relay's 2 a
// second with a burst of 5. The sender stays inside it (at 90% of its rate,
// for network jitter), so a held key shows nothing the room will not see.
const REACT_DEFAULT = { rate: 2, burst: 5 };
let reactLimit = REACT_DEFAULT;
let reactTokens = REACT_DEFAULT.burst;
let reactRefilledAt = 0;
function setReactLimit(v: unknown): void {
  const o = (v && typeof v === "object" ? v : {}) as { rate?: unknown; burst?: unknown };
  const rate = typeof o.rate === "number" && Number.isFinite(o.rate) ? Math.max(0.5, Math.min(20, o.rate)) : null;
  const burst = typeof o.burst === "number" && Number.isFinite(o.burst) ? Math.max(1, Math.min(40, Math.floor(o.burst))) : null;
  reactLimit = rate != null && burst != null ? { rate, burst } : REACT_DEFAULT;
  reactTokens = Math.min(reactTokens, reactLimit.burst);
}
/** Send a reaction and show it locally. False when it was not sent (not in a
 *  party, an older relay, or faster than the room allows). */
export function sendReaction(emoji: string): boolean {
  if (!isPartyReaction(emoji) || !hasRelayCap("react") || ui.selfId == null) return false;
  const now = performance.now();
  reactTokens = Math.min(reactLimit.burst, reactTokens + ((now - reactRefilledAt) / 1000) * reactLimit.rate * 0.9);
  reactRefilledAt = now;
  if (reactTokens < 1) return false;
  reactTokens -= 1;
  send({ t: "react", emoji });
  const me = ui.members.find((m) => m.id === ui.selfId);
  fireReaction({ from: ui.selfId, name: me?.name ?? getDisplayName(), emoji, self: true });
  return true;
}

/** How long the start countdown runs (partyCountdownTimeline.ts). The relay
 *  clamps it to 2 to 6 s. */
export { PARTY_COUNTDOWN_MS };
/** HOST, holding a stream: start the countdown on every client. False when it
 *  cannot run (an older relay), so the caller starts at once as before. */
let countdownAskedAt = -Infinity;
export function startPartyCountdown(): boolean {
  if (!localStaging || !ui.isLeader || !hasRelayCap("countdown")) return false;
  // A second press before the relay's answer is back would move the start.
  if (performance.now() - countdownAskedAt < 2000) return true;
  countdownAskedAt = performance.now();
  send({ t: "countdown", ms: PARTY_COUNTDOWN_MS });
  return true;
}
/** HOST: call the countdown off (the stream stays held). */
export function cancelPartyCountdown(): void {
  if (!ui.isLeader || ui.countdownAt == null) return;
  ui.countdownAt = null;
  countdownAskedAt = -Infinity;
  if (hasRelayCap("countdown")) send({ t: "countdown", cancel: true });
  emit();
}

/** The invite link for the room we are in: our relay's join page, which opens
 *  aura://party/CODE. Null on a relay without that page. Never carries the
 *  relay's access token: a member who needs one sets it in their own app. */
export function partyInviteLink(): string | null {
  if (!ui.roomCode || !hasRelayCap("join-page")) return null;
  try {
    const u = new URL(getRelayUrl());
    const scheme = u.protocol === "ws:" ? "http:" : "https:";
    return `${scheme}//${u.host}/join/${encodeURIComponent(ui.roomCode)}`;
  } catch {
    return null;
  }
}

/** Normalised room code from a deep link (`aura://party/CODE`), or null. */
export function partyCodeFromLink(raw: string): string | null {
  let v = raw;
  try { v = decodeURIComponent(raw); } catch { /* keep it as is */ }
  const c = v.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return c.length >= 4 && c.length <= 16 ? c : null;
}

/** A member's readout says they are buffering right now. A stalled player
 *  keeps reporting about every 2 s, so a report older than STALL_FRESH_MS is
 *  a member who went quiet, not one still buffering. Display only: the party
 *  is never paused for it (the host decides). */
export const STALL_FRESH_MS = 12_000;
export function memberIsBuffering(stat: MemberStat | undefined): boolean {
  return !!stat?.stalled && Date.now() - stat.ts < STALL_FRESH_MS;
}

/** An invite link arrived: hold its code for the panel (App opens it). */
export function setPendingInvite(code: string): void {
  ui.inviteCode = code;
  emit();
}
export function clearPendingInvite(): void {
  if (ui.inviteCode == null) return;
  ui.inviteCode = null;
  emit();
}
/** The invite was for another room than ours: leave this one, join that. */
export function acceptInviteFromRoom(): void {
  const code = ui.inviteCode;
  if (!code) return;
  ui.inviteCode = null;
  leaveRoom();
  joinRoom(code);
}

let preparingTimer: ReturnType<typeof setTimeout> | null = null;
/** HOST: a load that will be held for the party started (true) or is over
 *  (false). Bounded: a load that never reaches a frame drops the cover after a
 *  minute, so it can never stay up by itself. */
export function setPreparingPartyStage(on: boolean, quiet = false): void {
  if (preparingTimer) { clearTimeout(preparingTimer); preparingTimer = null; }
  if (on) preparingTimer = setTimeout(() => setPreparingPartyStage(false), 60_000);
  if (ui.preparingStage === on) return;
  ui.preparingStage = on;
  if (!quiet) emit();
}
