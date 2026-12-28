// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The mpv playback state hook: the playback-update listener, the stream
// health detectors (truncation, stalls, EOS) and the transport callbacks.
// Moved verbatim out of App.tsx. The playhead is NOT state here: it lives in
// playbackClock.tsx (setPlaybackTime is written only by this hook).

import { useState, useEffect, useRef, useCallback } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { notifyLocalBuffer, isPartyPlaybackLive } from "../watchTogether/store";
import { eosEnd } from "../nextUpGate";
import { setPlaybackTime, usePlaybackClock } from "../playbackClock";
import { useWindowHidden } from "../windowVisibility";


// ---------------------------------------------------------------------------
// usePlayback
// ---------------------------------------------------------------------------

/** Aggregated playback snapshot emitted by the Rust observer bridge
 *  after folding the latest pause / time-pos / duration / volume / speed
 *  events from MPV. The `buffering` and `eof` fields are not driven by
 *  events (those properties can't be observed safely on this libmpv
 *  build) - they're updated by polling get_property. */
export interface PlaybackPayload {
  time: number;
  duration: number;
  paused: boolean;
  volume: number;
  speed: number;
  buffering: boolean;
  eof: boolean;
  /** Buffering % (cache-buffering-state) - only present while stalled. */
  cache_pct?: number;
  /** Demuxer readahead buffered ahead of the playhead, seconds. */
  cache_seconds?: number;
  /** The demuxer's reader thread has hit end-of-stream. NOT a fault on its
   *  own (it is also how a healthy file ends) - only meaningful against
   *  `cache_end` vs `duration`. See `streamTruncatedRef`. */
  demux_eof?: boolean;
  /** Absolute timestamp of the last cached packet (mpv `demuxer-cache-time`,
   *  the same value as `demuxer-cache-state/cache-end`). */
  cache_end?: number;
  /** Seek lifecycle (SEEK → PLAYBACK_RESTART) - drives the loading overlay on seeks. */
  seeking?: boolean;
}

// ── Truncated-stream detection ──────────────────────────────────────────
// An origin that drops the response body mid-transfer is reported by mpv as
// a clean EOF: `stream.c` collapses every I/O error into `s->eof = 1`, and
// the demuxer then latches the cached range `eof=1`. After that latch
// `find_cache_seek_range()` accepts any pts, every seek resolves in-cache,
// and mpv NEVER issues another HTTP request for that load - so the stream is
// unrecoverable even once the origin comes back, and a forward seek past the
// cached data makes `keep-open=yes` run `seek_to_last_frame()`, teleporting
// `time-pos` to `duration` and looking exactly like a finished episode.
//
// The discriminator is demuxer EOF while the cached range ends far short of
// the container duration. A real EOF has `cache_end ~= duration`.
//
// The floor absorbs container-duration slop (an MKV header duration can be a
// second or two off the last packet); the ratio scales it for long files. In
// the incident that motivated this the shortfall was 1210 s of a 1419 s file,
// so neither value is delicate.
const EOF_SHORTFALL_MIN_S = 20;
const EOF_SHORTFALL_RATIO = 0.02;
// Consecutive qualifying samples before the condition latches. The engine
// polls at CACHE_POLL_INTERVAL (500 ms), so this debounces a single odd read
// without adding meaningful latency to recovery.
const TRUNCATED_CONFIRM_SAMPLES = 2;
// How close the playhead must get to the END of the cached data before a
// truncated stream actually triggers a reload.
//
// Detection and recovery are deliberately DECOUPLED. The demuxer EOFs the
// instant the origin drops, but mpv keeps playing out of a cache holding up
// to `cache-secs=180`. Reloading immediately would therefore interrupt up to
// three minutes of perfectly good playback to fix a problem the viewer cannot
// see yet. So the verdict latches at once (it has to: it is what stops the
// false end card and the poisoned progress writes) while the reload waits
// until the runway is nearly gone. The lead time is what lets the reload
// re-open and re-buffer while the last seconds drain, instead of stalling
// first and reloading after.
const TRUNCATED_RECOVERY_LEAD_S = 12;

// Tail window (seconds before metadata duration) considered "near end"
// for EOS detection. Shared between the in-listener paused-transition
// fast-path and the 1 Hz stale-heartbeat near-end short-circuit below.
// 5 s is generous enough that a last reported `time-pos` a frame or two
// behind duration still trips, but tight enough that an intentional
// user pause earlier in the file cannot satisfy it.
const EOS_TAIL_SECONDS = 5;

// Minimum forward jump in demuxer readahead (s) that counts as real buffer
// progress - filters jitter so only a genuine fill resets the stall timers.
const BUFFER_PROGRESS_MIN_S = 2;
// How long the buffer may make NO progress before a stalled load / mid-play
// cache wait is treated as wedged (and the recovery modal allowed). While the
// buffer keeps filling within this window, the modal is suppressed so a slow-
// but-alive source can finish buffering.
const BUFFER_STALL_MS = 25000;
// Minimum buffering-% rate (cache-buffering-state, %/second) that still counts
// as a healthily filling buffer. `cache_seconds` (readahead) fills the resume
// threshold in sub-BUFFER_PROGRESS_MIN_S steps on high-bitrate sources, so the
// cache-buffering PERCENTAGE - what the loading overlay shows - is the reliable
// "still alive" signal. While the % climbs at least this fast the recovery modal
// stays suppressed; only a % that's stopped or crawling slower than this (for
// BUFFER_STALL_MS) is treated as wedged.
const BUFFER_PCT_MIN_RATE = 2;
// How long a `paused` transition may lag an explicit toggle_pause and still be
// attributed to the user rather than to mpv's keep-open auto-pause at EOF. The
// round trip is a Tauri invoke plus one observed-property event, so it lands in
// tens of milliseconds; this is generous on purpose, because the cost of being
// wrong the other way is the end card ambushing someone who pressed space.
const USER_PAUSE_GRACE_MS = 800;

// Grace after an `end-file reason=error` before the recovery modal is allowed.
// mpv's own reconnect gives up on a transient range-request failure and fires
// this while the NEXT episode is still opening; the old code flipped the modal
// instantly (0 s), surfacing it "too soon" on streams that then played fine.
// 20 s is long enough for mpv to re-open / the source to recover; if playback
// comes alive in that window (a time-pos update lands after the error) or a new
// load supersedes it, the modal never shows. Only a genuinely dead stream (no
// life for the full grace) surfaces recovery, ~20 s later instead of instantly.
const STREAM_ERROR_GRACE_MS = 20000;
// The same grace for a load that has produced NO frame yet. Short, because the
// long window buys nothing here: with no first frame there is no playback to
// "come alive", mpv has already ended the file, and nothing re-issues a
// loadfile on its own. What the long grace actually absorbs is an error stamped
// around a LOAD TRANSITION, which clears the moment the new load's first
// time-pos lands - and that case has a first frame by definition. Keeping the
// full 20 s here just meant staring at a dead loader before anything happened.
// Sized so the auto-retries below still fit inside the old time-to-modal.
const STREAM_ERROR_COLD_GRACE_MS = 6000;

// Cold-load grace for a TRAILER. Short because there is nothing to wait for: a
// trailer is excluded from the VOD auto-retry (its googlevideo link is signed
// and static, so a refusal reproduces exactly), which is what the 6 s above is
// sized to accommodate. This only needs to outlast an error stamped around a
// load transition. The recovery modal then explains the real cause instead of
// showing a loader for a verdict already reached.
const TRAILER_ERROR_COLD_GRACE_MS = 1500;

// Per-tick forward-progress cap (s) for the History watched accumulator.
// A `time` delta larger than this is a seek, not playback - discarded so
// skipping to the end never inflates summed watched time. Matches
// useScrobble's TICK_DELTA_CAP_S.
const HISTORY_TICK_DELTA_CAP_S = 5;

/** Requested Watch-Trailer quality. "auto" = best available. */
export type TrailerQuality = "auto" | "720" | "1080" | "1440" | "2160";

/** Shape returned by the Rust `resolve_trailer_url` command. `audio_url` is
 *  set only for DASH (1080p+); `quality_label` reflects the ACTUAL resolved
 *  height (may be lower than requested when the title has no higher rendition). */
export interface TrailerResolution {
  video_url: string;
  audio_url: string | null;
  height: number;
  quality_label: string;
  /** Highest rendition this title offers - gates the quality menu. */
  max_height_available: number;
}

/** Map a requested quality to a max pixel height (0 = Auto/best). */
export function qualityToHeight(q: string): number {
  switch (q) {
    case "720":  return 720;
    case "1080": return 1080;
    case "1440": return 1440;
    case "2160": return 2160;
    default:     return 0; // "auto"
  }
}

/** Map an ACTUAL resolved height to the menu rung that should be highlighted
 *  (so the selector always shows the resolution that's really playing). Sub-720
 *  heights have no rung, so "auto" is highlighted. */
export function heightToRung(height: number): string {
  if (height >= 2160) return "2160";
  if (height >= 1440) return "1440";
  if (height >= 1080) return "1080";
  if (height >= 720)  return "720";
  return "auto";
}

export function usePlayback(playerActive: boolean, isTrailer: boolean) {
  // The playhead lives in playbackClock.tsx, not here: as state it re-rendered
  // App on every ~30 Hz tick. setPlaybackTime below is its only writer.
  const [duration, setDuration]   = useState(0);
  const [paused, setPaused]       = useState(true);
  const [volume, setVolume]       = useState(50);
  const [speed, setSpeed]         = useState(1);
  // Stream-broken detector. MPV silently uninits its video output
  // when a seek hits a network outage and the demuxer flips to EOF
  // (canonical aura-mpv.log signature: "EOF code: 1" → "vo/...win32
  // uninit"). The webview is still alive but every player command
  // is a no-op - user sees Aura's background under transparent
  // controls that don't respond. We detect the dead state by
  // tracking the last `time-pos` heartbeat: if playback was active,
  // not paused, and we haven't received an update in
  // BROKEN_STALE_MS, surface a recovery prompt.
  const [streamBroken, setStreamBroken] = useState(false);
  // Initial buffering=true so the loading overlay is visible from the
  // very first paint after the user clicks play, all the way through
  // the gap between MPV's loadfile completing (duration > 0) and our
  // first paused-for-cache poll resolving 1.5 s later. Without this,
  // there was a window where the overlay would briefly disappear even
  // though MPV was still filling its initial cache.
  const [buffering, setBuffering] = useState(true);
  const [eof, setEof]             = useState(false);
  // Cache fill level (cache-buffering-state, 0-100) reported during a stall.
  // Null when not stalled / not yet readable. Surfaced to the BufferingOverlay.
  // Fed by the engine's gated, crash-safe cache poll (see mpv/engine.rs) via the
  // `playback-update` channel - NOT the old JS get_property polling that raced
  // the libmpv-wrapper (that wrapper is gone; the read now runs on the engine
  // thread, gated against load/seek critical sections).
  const [bufferPct, setBufferPct] = useState<number | null>(null);
  // Demuxer readahead buffered ahead of the playhead, seconds ("amount cached
  // in the demuxer"). Shown on the loading overlay + broadcast per-member.
  const [cacheSeconds, setCacheSeconds] = useState<number | null>(null);
  // The demuxer has read the playing stream to its end (`demux_eof` from the
  // same cache poll). Read by the next-episode pre-scan's health gate only
  // (nextPrescan.ts): a fully read file leaves the link free.
  const [demuxEof, setDemuxEof] = useState(false);
  // Wall clock of the last cache reading (a playback-update carrying
  // cache_seconds or demux_eof); 0 after a seek starts and on a new load. A
  // ref, not state: the pre-scan's healthy streak reads it to tell a fresh
  // reading from one that stopped updating (a hidden window), and a state
  // would re-render App on every poll even when the numbers did not move.
  const cacheSampleAtRef = useRef(0);
  // Bumped by every notifyNewLoad, so the pre-scan's healthy streak can never
  // span two loads (an advance, EOS Replay, the VOD auto-retry, a Reload).
  const loadEpochRef = useRef(0);
  // Once-per-playback latch: flips true the first time MPV reports
  // time-pos > 0 (i.e. real frames are flowing). The loading overlay
  // stays up until this flips, regardless of `duration` / `buffering`,
  // so the user never sees the overlay vanish while they're still
  // staring at a blank video region. Reset by `notifyNewLoad()` on
  // every new load_video so per-episode swaps go back through the
  // loading state cleanly.
  const [firstFrameSeen, setFirstFrameSeen] = useState(false);
  // Raw seek lifecycle from the engine (SEEK → PLAYBACK_RESTART). Debounced into
  // `seekLoading` below so an instant seek doesn't flash the loading overlay, but
  // a slow/buffering seek surfaces it (with the buffering stats) for transparency.
  const [seeking, setSeeking] = useState(false);
  const [seekLoading, setSeekLoading] = useState(false);
  useEffect(() => {
    if (!seeking) { setSeekLoading(false); return; }
    const t = window.setTimeout(() => setSeekLoading(true), 250);
    return () => window.clearTimeout(t);
  }, [seeking]);

  // ── Buffering / EOF polling ──
  // `paused-for-cache`, `eof-reached`, and `cache-buffering-state` USED to be
  // polled here - but every `get_property` IPC during playback is a roulette
  // bet against the libmpv-wrapper's mid-seek-state race. Whenever AniSkip's
  // Lua `skip-windows.lua` seeks past an OP/ED, the wrapper's internal
  // property-name lookup table is briefly inconsistent; a JS-driven
  // `get_property` landing in that window crashes at
  // `mpv_wrapper_get_property+0xa71` (movsxd dereference of -1).
  //
  // CLAUDE.md landmines #3 and #4 cover the underlying race. The first round
  // of fixes removed the highest-frequency callers (250 ms skip-windows poll,
  // 500 ms sub-visibility poll) and trimmed this poll from 800 → 1500 ms.
  // The crash kept reproducing because every poll tick still rolls the dice.
  //
  // The pragmatic exit: drop the poll entirely. We lose:
  //   • Cache-pause indicator (`paused-for-cache`) - purely cosmetic.
  //   • Cache fill percentage UI (`cache-buffering-state`) - cosmetic.
  //   • EOF detection (`eof-reached`) - accepted regression; the proper fix
  //     is an `MPV_EVENT_END_FILE` listener on the Rust side emitting a
  //     dedicated event. Tracked separately.
  //
  // Initial buffering (set true at loadfile, cleared on first time-pos > 0
  // via the `playback-update` channel) still works because that path uses
  // observed properties only.

  // ── Event-driven sync ──
  // The Rust observer bridge folds MPV property events into a single
  // PlaybackState and broadcasts `playback-update`. We consume the
  // aggregated snapshot here and update React state.
  /** Wall-clock timestamp of the last `notifyNewLoad`. Drives
   *  the load-timing log: every load-phase transition is emitted
   *  with a `+Xms` delta so the user can see exactly which step
   *  is slow when a stream feels stuck loading. Reset each time
   *  a new stream starts loading. */
  const loadStartedAtRef = useRef<number>(0);
  /** Guards the 45 s load watchdog so it fires ONCE per load instead of
   *  re-warning + re-flipping streamBroken every 2 s forever. Reset on each
   *  fresh load (notifyNewLoad). */
  const loadWatchdogFiredRef = useRef(false);
  /** The engine reported THIS load as undecodable (`playback-undecodable`):
   *  the file opened but every frame failed to decode. Read by the VOD
   *  auto-retry, which then re-reads the source at once instead of re-sending
   *  the same url first. Reset on each fresh load (notifyNewLoad). */
  const undecodableRef = useRef(false);
  /** Wall-clock of an unrecovered `end-file reason=error`. mpv fires that when
   *  its own reconnect (reconnect_on_network_error=1) gives up on a range
   *  request; on a flaky debrid stream that happens TRANSIENTLY while the next
   *  episode is still opening. Rather than flip the recovery modal instantly
   *  (the old zero-grace behaviour that surfaced it "too soon" on streams that
   *  then loaded fine), we stamp this and let the error-grace watchdog wait
   *  STREAM_ERROR_GRACE_MS - cleared if playback comes alive or a new load
   *  supersedes it. 0 = no pending error. Reset per load (notifyNewLoad). */
  const loadErrorAtRef = useRef<number>(0);
  /** Set of load-event names already emitted for the current
   *  load. Stops the same milestone from spamming the log on
   *  every poll tick (e.g. "duration appeared"). */
  const loadEventsSeenRef = useRef<Set<string>>(new Set());
  /** True once mpv has confirmed the CURRENT load's file is open, i.e. the
   *  positions arriving on `playback-update` are known to belong to the file
   *  we asked for.
   *
   *  This exists because the property channel is anonymous. `playback-update`
   *  carries no file identity, and the load window opens HERE - at
   *  notifyNewLoad, which runs before the awaited `resolve_stream` and before
   *  `load_video` is even invoked - while the OUTGOING file is still loaded
   *  and still emitting a perfectly valid `time-pos` at ~30 Hz. Every one of
   *  those ticks used to be applied to the incoming load.
   *
   *  Mostly that self-healed one tick after the new file opened. It did not
   *  when the new file NEVER opened: an episode advance onto a stream that
   *  404'd left `time` holding the previous episode's playhead, and the VOD
   *  auto-retry read it as "where this load broke" and re-issued the episode
   *  at 1341 s of 1476 s - the end card of something the user had not watched.
   *  The same tick also latched `firstFrameSeen` on a file with no frames,
   *  which armed the 8 s mid-play stall detector (it gates on firstFrameSeen)
   *  and upgraded the error grace from the 6 s cold-load value to the 20 s
   *  warm one, so the failure was even diagnosed down the wrong path.
   *
   *  Cleared by notifyNewLoad, set by mpv's FILE_LOADED (`playback-file-loaded`).
   *  `duration > 0` is a second, independent unseal: mpv cannot report a
   *  runtime for a file it has not opened, so a missed FILE_LOADED can never
   *  strand the UI. Which path unsealed is logged, so a build where the event
   *  stops arriving is diagnosable rather than silently degraded. */
  const positionOwnedRef = useRef(false);
  /** Last cache-buffering-state percentage we logged, so we only
   *  emit on meaningful changes (≥5 % delta or boundary crossings). */
  const lastCacheBufferLogRef = useRef<number | null>(null);

  /** Append a milestone to the load log (DevConsole). Called on
   *  every load-phase transition so the user can see the timing
   *  breakdown of what's happening between "click stream" and
   *  "first frame visible". */
  const logLoadEvent = useCallback((name: string, data?: Record<string, unknown>) => {
    const start = loadStartedAtRef.current;
    if (start === 0) return; // not currently loading
    const dt = Date.now() - start;
    const dataStr = data ? ` ${JSON.stringify(data)}` : "";
    console.info(`[load] +${dt}ms ${name}${dataStr}`);
  }, []);

  // Last received `time-pos` event timestamp - drives the broken-
  // stream detector below. Updated on every `time` payload that
  // contains a numeric value (NOT just non-zero ones, so a paused
  // file that's still receiving heartbeats counts as alive).
  const lastTimeUpdateAtRef = useRef<number>(0);
  // Buffer forward-progress tracker: last seen demuxer readahead (s) and the
  // wall-clock of the last genuine +BUFFER_PROGRESS_MIN_S jump. The stall /
  // load watchdogs use this to keep a slow-but-filling stream out of the
  // recovery modal. Reset per load in notifyNewLoad.
  const lastCacheSecondsRef = useRef<number>(0);
  const lastBufferProgressAtRef = useRef<number>(0);
  // Buffering-% (cache-buffering-state) rate tracker - last seen % and its
  // wall-clock. A climb of >= BUFFER_PCT_MIN_RATE %/s also refreshes
  // lastBufferProgressAtRef, so a slow-but-filling source (readahead moving in
  // sub-BUFFER_PROGRESS_MIN_S steps) is kept out of the recovery modal. Reset
  // per load in notifyNewLoad.
  const lastCachePctRef = useRef<number>(0);
  const lastCachePctAtRef = useRef<number>(0);
  // Wall-clock of the last user seek. A seek (e.g. fast-forwarding a live
  // stream toward the edge) makes mpv cache-pause while it refills, halting
  // time-pos - that's a buffer, NOT a broken stream, so the stale-heartbeat
  // detector gives a grace window after any seek before flagging a break.
  const lastSeekAtRef = useRef<number>(0);
  // ── Truncated-stream state (see EOF_SHORTFALL_MIN_S) ──
  // `streamTruncated` is the latched verdict: mpv's demuxer is at EOF but the
  // cached range ends far short of the container duration, i.e. the origin
  // dropped the body and this load can never fetch another byte. The ref is
  // what the once-registered listeners read (they outlive every render); the
  // state exists so effects can react to the transition.
  const [streamTruncated, setStreamTruncated] = useState(false);
  const streamTruncatedRef = useRef(false);
  const truncatedSamplesRef = useRef(0);
  /** Mirror of truncatedSamplesRef for the un-latch direction, and the cached
   *  range end at the moment the verdict landed. Together they let the verdict
   *  be released ONLY on proof that the demuxer fetched new data, which is the
   *  one thing a false positive cannot fake. */
  const truncatedRecoverSamplesRef = useRef(0);
  const truncatedAtEndRef = useRef<number | null>(null);
  /** True once a truncated stream's remaining cached runway is nearly spent.
   *  This, not `streamTruncated`, is what arms recovery. See
   *  TRUNCATED_RECOVERY_LEAD_S. */
  const [truncatedRunout, setTruncatedRunout] = useState(false);
  const truncatedRunoutRef = useRef(false);
  /** Absolute timestamp of the last cached packet. Frozen once the demuxer
   *  EOFs (nothing more is ever fetched), so `cacheEnd - time` is exactly the
   *  playable runway left. */
  const cacheEndRef = useRef<number | null>(null);
  // Last position observed while the stream was NOT truncated. Once mpv's
  // keep-open handling teleports `time-pos` to `duration`, every reload path
  // (`ownedTime()` included) would otherwise "resume" at the end of the
  // episode. This is the position recovery must actually use.
  const lastSanePosRef = useRef<number | null>(null);

  // One-shot guard so the fast near-end EOS short-circuit dispatches
  // `aura:eos-detected` exactly once per stream. Reset per load inside
  // notifyNewLoad (alongside the other fresh-load state resets).
  const nearEndEosFiredRef = useRef(false);
  /** Where the playhead was when that fuse burned. Going back more than 10 s
   *  before it re-arms the fuse, so reaching the end a second time (a seek back
   *  out of the end screen, the host's replay) ends like the first. */
  const eosFiredAtRef = useRef(0);

  /** Release the ENTIRE truncation state group, including the EOS fuse.
   *
   *  There are two exits from a truncation and both must land in the same
   *  place: a fresh load (notifyNewLoad) and an un-latch, which fires when the
   *  demuxer proves it is fetching again after a FALSE POSITIVE. Clearing only
   *  the verdict on the second path left `truncatedRunout` armed, which
   *  permanently disables the heartbeat's `setStreamBroken(false)` self-heal
   *  and strands the recovery modal over a stream that is demonstrably fine,
   *  and left `nearEndEosFiredRef` burned by the suppression path so the real
   *  end card could never fire for that episode. One helper so the two exits
   *  cannot drift apart again.
   *
   *  `cacheEndRef` is deliberately NOT reset here: on the un-latch path it
   *  holds the live cached range and is still wanted. notifyNewLoad clears it
   *  separately. */
  const clearTruncationState = useCallback(() => {
    streamTruncatedRef.current = false;
    truncatedSamplesRef.current = 0;
    truncatedRecoverSamplesRef.current = 0;
    truncatedAtEndRef.current = null;
    truncatedRunoutRef.current = false;
    nearEndEosFiredRef.current = false;
    setStreamTruncated(false);
    setTruncatedRunout(false);
  }, []);
  /** Single gate + fuse for every end-of-stream trigger.
   *
   *  There are five detectors (immediate near-end tick, keep-open paused
   *  transition, 1.5 s near-end stale heartbeat, 8 s stale near-end, and
   *  `playback-end` reason=eof) and before this they each dispatched
   *  `aura:eos-detected` inline. Two problems that fixes:
   *
   *  1. A TRUNCATED stream reaches four of the five. When an origin drops the
   *     body, a forward seek past the cached data makes mpv's keep-open run
   *     `seek_to_last_frame()`, which reports `time-pos == duration` and
   *     auto-pauses - satisfying every near-end predicate at once, on an
   *     episode the viewer is 15% into. Suppressing here is what stops the
   *     false end card, and (because the end card pauses mpv, and the break
   *     detector early-returns while paused) it is also what keeps recovery
   *     reachable at all.
   *  2. None of them logged, so after the fact there was no way to tell WHICH
   *     detector raised a card. `reason` is recorded for exactly that.
   *
   *  Deliberately NOT gated on accumulated watch time: a viewer who scrubs
   *  straight into the last few seconds has almost none, and must still get
   *  the end card. Suppression requires positive evidence of truncation. */
  const fireEos = useCallback((reason: string) => {
    if (nearEndEosFiredRef.current) return;
    if (streamTruncatedRef.current) {
      // Burn the fuse on this path too. The 1.5 s and 8 s near-end detectors
      // live in a 1 Hz setInterval that re-evaluates from scratch every tick,
      // so without this a truncated-and-teleported playhead re-enters here
      // once a second for as long as the recovery modal is up. Safe: a
      // truncated load can never reach a genuine end of stream (mpv issues no
      // further requests for it), and notifyNewLoad clears this fuse and the
      // truncation latch together, so the recovery reload re-arms both.
      nearEndEosFiredRef.current = true;
      console.warn(`[eos] suppressed (${reason}): stream is truncated, not finished`);
      return;
    }
    nearEndEosFiredRef.current = true;
    eosFiredAtRef.current = lastPosRef.current.time;
    console.info(`[eos] fired by ${reason}`);
    window.dispatchEvent(new CustomEvent("aura:eos-detected"));
  }, []);

  useEffect(() => {
    // Previous tick's `payload.paused` for the keep-open EOS branch
    // below. With `keep-open=yes` + `keep-open-pause=yes` (player.rs
    // init_mpv), mpv at true EOF does NOT emit END_FILE - it auto-
    // pauses internally and holds the last frame. That breaks the
    // existing EOS-trigger paths:
    //   • The immediate-fire branch below has a `!_isPaused` guard
    //     that fails the moment mpv auto-pauses.
    //   • The 1 Hz stale-heartbeat detector early-returns on `paused`.
    //   • `playback-end {reason:"eof"}` never fires under keep-open.
    // The unambiguous EOS signal under keep-open is the false→true
    // transition of `paused` while time is near duration. (A manual
    // user-pause can happen at any time, not specifically near the
    // end - so the near-duration gate keeps it unambiguous.) Live in
    // the listener effect so it's per-mount (re-created on dep change
    // matches the natural fresh-listener lifetime).
    let prevPayloadPaused = false;
    const p = listen<PlaybackPayload>("playback-update", ({ payload }) => {
      // Backup unseal (see positionOwnedRef). mpv cannot report a runtime for
      // a file it has not opened, so a duration for THIS load is independent
      // proof the new file is up - and it means a missed `playback-file-loaded`
      // degrades to today's behaviour instead of stranding the scrubber at
      // 00:00 for the whole episode. Checked before the position block so a
      // payload that somehow carries both is not discarded.
      if (
        !positionOwnedRef.current &&
        typeof payload.duration === "number" && payload.duration > 0
      ) {
        positionOwnedRef.current = true;
        logLoadEvent("position unsealed via duration (no file-loaded event)", {
          duration: payload.duration,
        });
      }
      // Scoped rather than an early `return`: a payload carries one changed
      // property today, but dropping the whole tick would silently swallow
      // `paused` / `volume` / cache telemetry the day that stops being true.
      if (typeof payload.time === "number" && positionOwnedRef.current) {
        // Drop positions that belong to the OUTGOING file. Not an edge case:
        // between notifyNewLoad and mpv opening the new file the previous one
        // is still decoding and still emitting at ~30 Hz, so WITHOUT this every
        // episode advance re-poisons `time`, `firstFrameSeen` and the stall
        // detector's heartbeat with the previous episode's playhead. `duration`
        // is deliberately NOT gated: it arrives once per file and this handler
        // is its only writer, so swallowing it would kill the scrubber for the
        // whole episode, whereas `time` self-corrects on the very next tick.
        lastTimeUpdateAtRef.current = Date.now();
        if (
          nearEndEosFiredRef.current && !streamTruncatedRef.current &&
          payload.time > 0 && payload.time < eosFiredAtRef.current - 10
        ) {
          nearEndEosFiredRef.current = false;
        }
        // Accumulate real forward-progress for the History gate. Only
        // positive sub-cap deltas count, so a seek-to-end never inflates
        // watchedElapsedRef (see HISTORY_TICK_DELTA_CAP_S).
        const _dt = payload.time - watchedElapsedLastTimeRef.current;
        if (_dt > 0 && _dt < HISTORY_TICK_DELTA_CAP_S) {
          watchedElapsedRef.current += _dt;
        }
        watchedElapsedLastTimeRef.current = payload.time;
        // Snapshot the last position from BEFORE the stream went bad. Once
        // mpv's keep-open handling runs seek_to_last_frame() the reported
        // playhead is `duration`, and every resume path (`ownedTime()`
        // included) would otherwise restart the episode at its end.
        // A position is honest when the stream is healthy, OR when it is
        // truncated but still inside the frozen cached range - those frames
        // are real, the viewer is watching them, and that is where a reload
        // must resume. Only the keep-open `seek_to_last_frame()` lie lands
        // PAST `cacheEnd`, and the truncation test guarantees
        // `duration > cacheEnd + EOF_SHORTFALL_MIN_S`, so the lie can never
        // pass this test. Without the second case the resume point froze at
        // the instant the demuxer EOF'd, which is a whole readahead
        // (`demuxer-readahead-secs=120`) behind where the viewer actually got
        // to, and every recovery rewound them by up to two minutes.
        const _cachedEnd = cacheEndRef.current;
        if (
          !streamTruncatedRef.current ||
          (_cachedEnd != null && payload.time <= _cachedEnd + 1)
        ) {
          lastSanePosRef.current = payload.time;
        }
        if (streamTruncatedRef.current && !truncatedRunoutRef.current) {
          // Truncated: count down the cached runway. `cacheEnd` is frozen (the
          // demuxer will never fetch again), so this shrinks purely as
          // playback consumes what is left. Arms recovery once the lead time
          // is reached - or immediately if the cache was already spent when
          // the verdict landed.
          const end = cacheEndRef.current;
          const runway = end != null ? end - payload.time : 0;
          if (runway <= TRUNCATED_RECOVERY_LEAD_S) {
            truncatedRunoutRef.current = true;
            setTruncatedRunout(true);
            console.warn(
              `[playback] truncated stream: ${runway > 0 ? `${runway.toFixed(0)}s` : "no"} `
              + `cached runway left - arming recovery`,
            );
          }
        }
        // First-frame latch: any time > 0 reading means MPV has
        // started producing frames for the current file. Once
        // flipped, stays true until notifyNewLoad() resets it.
        if (payload.time > 0) {
          if (!loadEventsSeenRef.current.has("first-frame")) {
            loadEventsSeenRef.current.add("first-frame");
            logLoadEvent("first frame visible", { time: payload.time });
          }
          setFirstFrameSeen(true);
          setBuffering(false);
          // Any heartbeat clears the broken-stream flag - playback
          // self-recovered (mpv reconnected, or the user successfully
          // reloaded). The recovery overlay's listener uses the same
          // ref so the latch resets symmetrically.
          //
          // EXCEPT once truncation has armed recovery. Every other detector
          // triggers ON the heartbeat stopping, so no tick can arrive to undo
          // them; truncation is the only one that arms while `time-pos` is
          // still ticking at ~30 Hz (TRUNCATED_RECOVERY_LEAD_S deliberately
          // fires ~12 s BEFORE the cached runway ends, so the reload can
          // re-buffer while it drains). `streamBroken` is a dep of the VOD
          // auto-retry effect, so clearing it here runs that effect's cleanup
          // and cancels the pending reload roughly one tick after it was
          // scheduled - leaving the player to coast to a frozen stop with no
          // modal, no retry, and one retry attempt silently burned. The frames
          // still arriving are the cache draining, NOT recovery: mpv cannot
          // un-latch the demuxer's cached-range eof. notifyNewLoad clears both
          // flags together, so a successful reload still un-latches normally.
          if (!truncatedRunoutRef.current) setStreamBroken(false);
        }
        // Published LAST, after every ref above (lastSanePosRef, the
        // truncation runway, the first-frame latch) took this tick: the
        // per-tick subscribers (usePlaybackClock) run synchronously in here,
        // where the old `time` effects ran after the whole handler.
        setPlaybackTime(payload.time);
      }
      if (typeof payload.duration === "number") {
        if (payload.duration > 0 && !loadEventsSeenRef.current.has("duration-known")) {
          loadEventsSeenRef.current.add("duration-known");
          logLoadEvent("duration emitted (demuxer parsed headers)", { duration: payload.duration });
        }
        setDuration(payload.duration);
      }
      if (typeof payload.paused === "boolean")  setPaused(payload.paused);
      if (typeof payload.volume === "number")   setVolume(payload.volume);
      if (typeof payload.speed === "number" && payload.speed > 0) setSpeed(payload.speed);
      if (typeof payload.buffering === "boolean") {
        setBuffering(payload.buffering);
        if (!payload.buffering) setBufferPct(null); // stall cleared → drop the %
      }
      if (typeof payload.eof === "boolean")     setEof(payload.eof);
      if (typeof payload.seeking === "boolean") {
        setSeeking(payload.seeking);
        // On seek start, the pre-seek cache stats are stale for the new position -
        // clear them so the overlay shows "Seeking…" until the post-seek poll
        // reports fresh numbers for where we landed.
        if (payload.seeking) {
          setBufferPct(null); setCacheSeconds(null); setDemuxEof(false);
          cacheSampleAtRef.current = 0;
        }
      }
      // Real cache telemetry from the engine's gated poll: drive the loading
      // overlay's % + readahead, and broadcast our buffer to the party.
      if (typeof payload.cache_pct === "number") {
        setBufferPct(payload.cache_pct);
        // Buffering-% forward progress: a cache-buffering-state climbing at
        // >= BUFFER_PCT_MIN_RATE %/s is a healthily filling buffer, so refresh
        // the progress timestamp to keep the recovery modal deferred - the user
        // sees the % climbing on the loading overlay and it must not be yanked
        // up mid-fill. A DROP is a new fill cycle / cache consumed: re-baseline
        // without counting it as progress.
        const pct = payload.cache_pct;
        const now = Date.now();
        const prevPct = lastCachePctRef.current;
        const prevAt = lastCachePctAtRef.current;
        if (prevAt > 0 && pct >= prevPct) {
          const dtSec = (now - prevAt) / 1000;
          if (dtSec > 0 && (pct - prevPct) / dtSec >= BUFFER_PCT_MIN_RATE) {
            lastBufferProgressAtRef.current = now;
          }
        }
        lastCachePctRef.current = pct;
        lastCachePctAtRef.current = now;
      }
      if (typeof payload.cache_seconds === "number") {
        setCacheSeconds(payload.cache_seconds);
        // Track buffer FORWARD progress so the stall / load watchdogs can tell
        // a slow-but-alive fill from a wedged stream. A >= BUFFER_PROGRESS_MIN_S
        // jump in demuxer readahead is real progress; a drop is playback
        // consuming the buffer (or a seek), so re-baseline down without
        // counting it as progress.
        const cs = payload.cache_seconds;
        const prev = lastCacheSecondsRef.current;
        if (cs > prev + BUFFER_PROGRESS_MIN_S) {
          lastBufferProgressAtRef.current = Date.now();
          lastCacheSecondsRef.current = cs;
        } else if (cs < prev) {
          lastCacheSecondsRef.current = cs;
        }
      }
      // Like the position above: one more reading of the OUTGOING file can land
      // after notifyNewLoad, and must not vouch for the new one's buffer.
      if (
        positionOwnedRef.current &&
        (typeof payload.cache_seconds === "number" || typeof payload.demux_eof === "boolean")
      ) {
        cacheSampleAtRef.current = Date.now();
      }
      if (typeof payload.cache_pct === "number" || typeof payload.cache_seconds === "number") {
        notifyLocalBuffer({
          pct: typeof payload.cache_pct === "number" ? payload.cache_pct : null,
          seconds: typeof payload.cache_seconds === "number" ? payload.cache_seconds : null,
          stalled: payload.buffering === true,
        });
      }

      // ── Truncated-stream verdict ──
      // `demux_eof` and `cache_end` arrive together on the engine's cache
      // poll, so this is evaluated on that combined payload only. `duration`
      // never rides along (it is an observed property on its own partial
      // payload), hence lastPosRef.
      if (typeof payload.demux_eof === "boolean") {
        if (positionOwnedRef.current) setDemuxEof(payload.demux_eof);
        const dur = lastPosRef.current.duration;
        const end = typeof payload.cache_end === "number"
          ? payload.cache_end
          : null;
        // Require a real duration and a real cache end. Without both there is
        // nothing to compare, and guessing here would mean declaring a
        // healthy stream dead - strictly worse than missing a broken one.
        const shortfall = (dur > 0 && end != null && end > 0) ? dur - end : null;
        const qualifies =
          payload.demux_eof &&
          shortfall != null &&
          shortfall > Math.max(EOF_SHORTFALL_MIN_S, dur * EOF_SHORTFALL_RATIO);

        if (end != null) cacheEndRef.current = end;

        if (qualifies) {
          truncatedSamplesRef.current += 1;
          if (
            truncatedSamplesRef.current >= TRUNCATED_CONFIRM_SAMPLES &&
            !streamTruncatedRef.current
          ) {
            streamTruncatedRef.current = true;
            truncatedAtEndRef.current = end;
            truncatedRecoverSamplesRef.current = 0;
            setStreamTruncated(true);
            // Take down any Next-Up card already on screen. Its visibility
            // effect is gated on the verdict from here on, but a card raised
            // just before the teleport would otherwise sit there counting down
            // through the recovery reload (its per-target reset is keyed on
            // activeTarget.id, which an in-place reload does not change).
            window.dispatchEvent(new CustomEvent("aura:stream-truncated"));
            console.warn(
              `[playback] stream truncated: demuxer EOF at ${end!.toFixed(0)}s of `
              + `${dur.toFixed(0)}s (${shortfall!.toFixed(0)}s missing) - the origin dropped `
              + `the body and mpv will not request more data for this load`,
            );
          }
        } else {
          truncatedSamplesRef.current = 0;
          // Un-latch, but only on POSITIVE evidence that the demuxer fetched
          // fresh data for this load - never on `demux_eof === false` alone.
          // The latch is what suppresses the false end card and the poisoned
          // writes, so releasing it cheaply would re-arm every failure this
          // batch fixes. Two things must both hold: the demuxer is no longer
          // at EOF, AND the cached range now extends past where it was frozen.
          // In the real failure mpv issues no further requests at all, so
          // neither can happen; this exists so a detector FALSE POSITIVE
          // cannot poison progress, History and scrobbling for the whole
          // remaining episode. Debounced through the same sample counter for
          // symmetry with the latch.
          if (streamTruncatedRef.current && payload.demux_eof === false) {
            const frozenEnd = truncatedAtEndRef.current;
            if (end != null && frozenEnd != null && end > frozenEnd + 1) {
              truncatedRecoverSamplesRef.current += 1;
              if (truncatedRecoverSamplesRef.current >= TRUNCATED_CONFIRM_SAMPLES) {
                console.info(
                  `[playback] stream recovered: demuxer is fetching again `
                  + `(cache end ${frozenEnd.toFixed(0)}s -> ${end.toFixed(0)}s)`,
                );
                clearTruncationState();
              }
            }
          }
        }
      }

      // EOS Spotlight - immediate-fire on the live tick. mpv's time-pos halts
      // within ~0.5 s of duration at true EOF on this libmpv build; without
      // this, the stale-heartbeat path adds a 1.5 s floor. Shares the one-shot
      // nearEndEosFiredRef so the 1.5 s / 8 s / playback-end {eof} fallbacks
      // all latch through one fuse. Window widened from 0.25 → 0.5 s
      // (2026-05-20): the 0.25 s threshold was tighter than the actual last
      // tick before mpv entered keep-open state (now `keep-open=yes`), so
      // many true-EOF flushes fell through to the 1.5 s stale-heartbeat path
      // - visible as a ~1.5 s delay before the Spotlight appeared. 0.5 s
      // catches the genuine last tick while still being narrow enough that
      // mid-playback ticks don't trip it (a forward seek would have to land
      // within half a second of duration, which only happens at true EOF).
      const _t = typeof payload.time     === "number" ? payload.time     : null;
      const _d = typeof payload.duration === "number" ? payload.duration : null;
      const _isPaused = typeof payload.paused === "boolean" ? payload.paused : false;
      if (
        !nearEndEosFiredRef.current &&
        _t != null && _d != null &&
        _t > 0 && _d > 0 &&
        _d - _t <= 0.5 &&
        !_isPaused
      ) {
        fireEos("near-end-tick");
      }

      // EOS Spotlight - keep-open paused-transition branch (2026-05-20).
      // With `keep-open=yes` + `keep-open-pause=yes` (player.rs), mpv
      // at true EOF auto-pauses on the last frame instead of emitting
      // MPV_EVENT_END_FILE. The immediate-fire branch above can't catch
      // it because `!_isPaused` is false in that exact tick, and the
      // playback-end {eof} / stale-heartbeat fallbacks ALSO fail (the
      // event never fires; the stale detector early-returns on paused).
      // Solution: the unambiguous EOS signal under keep-open is the
      // false→true transition of `paused` WHILE time is near duration.
      //
      // CRITICAL (2026-05-20 v2): the Rust bridge in lib.rs emits one
      // `playback-update` PER observed-property change carrying ONLY
      // the field that changed (lib.rs:1786 "PARTIAL update carrying
      // ONLY the field that changed"). So the very payload that flips
      // `paused=true` typically has NO `time` / `duration` field, and
      // an `_t != null && _d != null` gate on the SAME payload is
      // unsatisfiable. We must read the LAST-KNOWN time/duration from
      // `lastPosRef.current` (set on every time/duration update
      // below) instead. Widened tail to EOS_TAIL_SECONDS (5 s) - under
      // keep-open the false→true pause transition is itself the
      // unambiguous EOS signal; the tail just bounds the "user
      // manually paused at the very end" misfire window, which a
      // generous 5 s value still keeps tight (any intentional pause
      // ≥5 s from end is filtered out).
      const lastKnownT =
        _t != null ? _t : lastPosRef.current.time;
      const lastKnownD =
        _d != null ? _d : lastPosRef.current.duration;
      //
      // The transition is only mpv's OWN auto-pause when nobody asked for one.
      // Every deliberate pause in the app routes through `togglePause`, which
      // stamps `pauseRequestedAtRef`, so a pause we requested inside the grace
      // is the user's and must not summon the end card - otherwise the first
      // time you pause during the credits the episode ends on you, and there is
      // no way to pause in the last EOS_TAIL_SECONDS at all.
      const userAskedToPause =
        Date.now() - pauseRequestedAtRef.current < USER_PAUSE_GRACE_MS;
      // Against the MEDIA end when the detector read one (nextUpGate.ts
      // `eosEnd`): a container can run ~29 s past its media (Spy x Family E2),
      // and keep-open then stops far outside this tail of `duration`. Only
      // here and in the stale / eof detectors, which need playback to have
      // STOPPED; the live near-end tick above keeps the container duration.
      const pausedNearEnd =
        _isPaused && !prevPayloadPaused &&
        lastKnownT > 0 && lastKnownD > 0 &&
        eosEnd(lastKnownD) - lastKnownT <= EOS_TAIL_SECONDS;
      if (pausedNearEnd && userAskedToPause) {
        // Hand the decision to the latch: the stale-time detector in the 1 s
        // poll fires ~1.5 s later, long after this timestamp grace expires.
        userPausedNearEndRef.current = true;
      } else if (!nearEndEosFiredRef.current && pausedNearEnd) {
        fireEos("keep-open-pause");
      }

      // Update prev-paused tracker AT THE END so the next tick
      // compares against THIS tick's paused state. Only update when
      // payload actually carried a paused field - otherwise we'd
      // collapse to false on every payload that lacks it.
      if (typeof payload.paused === "boolean") {
        prevPayloadPaused = payload.paused;
      }
    });
    return () => { p.then((fn) => fn()).catch(() => {}); };
  }, [logLoadEvent, fireEos]);

  // Pause → unpause transition: reset the heartbeat baseline so the
  // stale-heartbeat detector measures from "just resumed", not "last
  // time-pos before pause". Without this, a long pause (tray-close
  // for several minutes, then restore + resume) makes the detector
  // fire immediately on resume because `last` is stale by however
  // long the user was paused - visible as a spurious "Stream
  // connection lost" prompt on a perfectly healthy resume.
  const prevPausedRef = useRef(paused);
  useEffect(() => {
    if (prevPausedRef.current && !paused) {
      lastTimeUpdateAtRef.current = Date.now();
      // Resuming ends the user's pause, so the end-of-stream detectors go back
      // on duty for whatever happens next.
      userPausedNearEndRef.current = false;
    }
    prevPausedRef.current = paused;
  }, [paused]);

  // Tray-restore handler. Rust emits `aura:window-restored-from-tray`
  // after `win.show()` in the tray-icon click path. We poke MPV's vo
  // (refresh_video toggles video-zoom to force a redraw) - the
  // off-screen render period during the hide can leave the vo stuck
  // on a stale frame. We also stamp the heartbeat to "now" so the
  // stale-heartbeat detector measures from the restore moment; if
  // the user resumes playback and the stream is dead (debrid URL
  // expired during the tray dwell), the detector then fires the
  // reload prompt after the normal 8 s grace window instead of
  // waiting indefinitely on an unrecoverable stream.
  useEffect(() => {
    if (!playerActive) return;
    const p = listen("aura:window-restored-from-tray", () => {
      invoke("refresh_video").catch(() => {});
      lastTimeUpdateAtRef.current = Date.now();
    });
    return () => { p.then((fn) => fn()).catch(() => {}); };
  }, [playerActive]);

  // ── Stream anomaly notice ──
  //
  // The engine reports a playhead move it cannot attribute to any seek, which
  // in practice means the demuxer hit damage, resynced to the next intact
  // point, and adopted that point's timestamp. A real report: a broken MKV
  // jumped 5 minutes 37 seconds with no indication anywhere, and it read as an
  // Aura bug rather than a bad source. The whole value here is telling the
  // user WHICH it was, so the message names the jump and blames the stream.
  //
  // Deliberately a toast and not the recovery modal: playback is still
  // running and the user has lost nothing they can get back by reloading, so
  // interrupting them would be worse than the silence it replaces. Rust
  // already reports at most once per load, so there is no throttle here.
  useEffect(() => {
    if (!playerActive) return;
    const p = listen<{ kind: string; from: number; to: number; delta: number }>(
      "stream-anomaly",
      ({ payload }) => {
        const secs = Math.abs(payload.delta);
        const mins = Math.floor(secs / 60);
        const rem = Math.round(secs % 60);
        const span = mins > 0 ? `${mins}m ${rem}s` : `${rem}s`;
        const backwards = payload.delta < 0;
        const cause = payload.kind === "corrupt-container"
          ? "This file is damaged"
          : "This stream's timestamps are broken";
        window.dispatchEvent(new CustomEvent("aura:player-toast", {
          detail: {
            message: `${cause} · playback ${backwards ? "rewound" : "skipped"} ${span}. Try a different source.`,
            durationMs: 7000,
          },
        }));
        console.warn(
          `[player] stream anomaly (${payload.kind}): ${payload.from.toFixed(1)}s -> `
          + `${payload.to.toFixed(1)}s (${payload.delta >= 0 ? "+" : ""}${payload.delta.toFixed(1)}s) with no seek`,
        );
      },
    );
    return () => { p.then((fn) => fn()).catch(() => {}); };
  }, [playerActive]);

  // Stale-heartbeat detector. Wakes once a second; flags the stream
  // broken when time-pos hasn't ticked in BROKEN_STALE_MS while we
  // were genuinely playing (firstFrameSeen + !paused). The recovery
  // overlay shown by PlayerOverlay reads this and offers a Reload
  // button that re-invokes handlePlayStream with the current target
  // and the last-known time as the resume offset.
  //
  // EOS DISAMBIGUATION (EOS Spotlight, 2026-05-19): on this libmpv
  // build mpv stops emitting `time-pos` at true end-of-stream, so the
  // 8 s stale detector would otherwise fire a FALSE "Stream connection
  // lost" modal on every clean episode/movie finish. Before flagging
  // the stream broken we check the last-known position: if playback
  // halted within ~5 s of the metadata duration (≈ the last 1 %), this
  // is end-of-stream, not a network break - dispatch `aura:eos-detected`
  // and let App's EOS Spotlight own the screen instead. Genuine breaks
  // (>5 s from the end) still flip `streamBroken` and surface the
  // unchanged recovery / Reload modal.
  const lastPosRef = useRef({ time: 0, duration: 0 });
  usePlaybackClock((t) => {
    lastPosRef.current = { time: t, duration };
  }, [duration]);
  /** Summed forward playback progress (s) for the CURRENT load. Mirrors
   *  useScrobble's elapsedThisSession: per-tick time deltas accumulate
   *  only when positive and below the seek cap, so seeking never inflates
   *  it. Gates History writes so skip-to-end doesn't log a watched entry.
   *  Reset per load in notifyNewLoad. */
  const watchedElapsedRef = useRef<number>(0);
  const watchedElapsedLastTimeRef = useRef<number>(0);
  /** Latched when a paused transition inside the end-of-stream tail was
   *  attributed to the user rather than to mpv's keep-open auto-pause. There
   *  are TWO near-end EOS detectors and a timestamp grace can only cover the
   *  one that fires immediately: the 1 s poll's ~1.5 s stale-time branch runs
   *  regardless of `paused` and would summon the end card a moment after the
   *  grace expired. Cleared on resume and on every new load, so it only ever
   *  suppresses the pause the user is currently sitting in. */
  const userPausedNearEndRef = useRef(false);
  // True while the window is minimized / in the tray. Shared across the
  // playback-poll effects + the Discord presence effect so none of them do
  // work nobody can see. Playback is paused while hidden (pause-on-minimize
  // default), so these polls have nothing to do anyway; gating the EOS poll
  // also stops the near-end stale-time check from false-firing on paused time.
  const windowHidden = useWindowHidden();
  useEffect(() => {
    // A kept-alive party member (leader OR follower) keeps PLAYING while hidden
    // (window_logic.rs exempts an in-sync member from pause-on-minimise), so the
    // stream-broken detector must keep running for them - otherwise a minimized-
    // but-playing member whose debrid stream breaks never surfaces recovery and
    // sits frozen. Snapshot is fine: the effect re-arms on the windowHidden flip
    // (the minimise transition), which is exactly when this matters.
    if (windowHidden && !isPartyPlaybackLive()) return;
    const BROKEN_STALE_MS = 8000;
    // Fast path: when playback was already within the last few seconds
    // of the metadata duration, a stale heartbeat is end-of-stream, not
    // a network break - on this libmpv-wrapper build `time-pos` simply
    // stops at true EOF and `end-file` is unreliable, so the 8 s broken
    // detector would otherwise make the EOS Spotlight appear ~8 s late.
    // Surface it after ~1.5 s instead. Genuine mid-stream halts (>5 s
    // from the end) still wait the full 8 s and flip `streamBroken`.
    const EOS_NEAR_END_STALE_MS = 1500;
    const id = window.setInterval(() => {
      const last = lastTimeUpdateAtRef.current;
      if (last === 0) return;
      if (!firstFrameSeen) return;
      const staleFor = Date.now() - last;
      const { time: t, duration: d } = lastPosRef.current;
      // The detected media end when known (see the keep-open branch): with a
      // container longer than its media the heartbeat stops ~29 s short of
      // `duration`, which used to read as a broken stream.
      const nearEnd = t > 0 && d > 0 && eosEnd(d) - t <= EOS_TAIL_SECONDS;
      // Truncated stream whose heartbeat has stopped: the cached runway is
      // spent. This is the TERMINAL state of the failure - mpv played out
      // everything it had, hit its latched EOF, and `keep-open-pause=yes`
      // auto-paused on the last frame, so `time-pos` will never tick again and
      // the runway countdown in the playback-update listener can never
      // complete on its own.
      //
      // It MUST sit above the `if (paused) return` guard below, for exactly
      // the reason the near-end EOS branch does: from here, mpv's auto-pause
      // and a person pressing space are the same signal. Unlike that branch
      // there is no ambiguity to resolve, because a user pause on a stream we
      // have already PROVEN truncated still ends in the same place - the
      // stream is dead either way, and recovery is what the viewer wants.
      if (streamTruncatedRef.current) {
        // A stopped heartbeat is only runout if the cached runway is actually
        // gone. A deliberate user pause halts `time-pos` identically, and
        // arming on that would throw away the buffer the viewer could still
        // watch - the exact thing decoupling detection from recovery exists to
        // protect (up to `cache-secs=180` of it). So test the runway directly
        // rather than trying to tell the two pauses apart: mpv's own keep-open
        // auto-pause can only happen once the cache is exhausted, so it always
        // satisfies this, while a mid-buffer user pause never does. When they
        // resume, the countdown in the playback-update listener takes over.
        //
        // A null `cacheEnd` (never sampled) counts as spent: if we cannot tell
        // how much is left, recovering is the safe default.
        const _end = cacheEndRef.current;
        const _runwaySpent =
          _end == null || _end - lastPosRef.current.time <= TRUNCATED_RECOVERY_LEAD_S;
        if (
          !truncatedRunoutRef.current &&
          staleFor >= EOS_NEAR_END_STALE_MS &&
          _runwaySpent
        ) {
          truncatedRunoutRef.current = true;
          setTruncatedRunout(true);
          console.warn("[playback] truncated stream: playback stopped, cached data exhausted - arming recovery");
        }
        if (truncatedRunoutRef.current) {
          // Re-assert every tick rather than relying on the one-shot effect.
          // The modal's "Switch source" button clears `streamBroken` WITHOUT
          // issuing a load, so if the user closes the switcher without picking
          // anything the stream is still dead and the modal has to come back -
          // which is the behaviour the stale-heartbeat detector already
          // provides for every other break. Idempotent: setting a state to the
          // value it already holds does not re-render, so this cannot re-enter
          // the auto-retry effect. It stops on its own when the recovery reload
          // calls notifyNewLoad and clears the truncation latch.
          setStreamBroken(true);
        }
        return;
      }
      // Near-end EOS short-circuit (~1.5 s): runs REGARDLESS of the
      // paused flag. Under `keep-open=yes` + `keep-open-pause=yes`
      // (player.rs init_mpv), mpv at true EOF auto-pauses on the last
      // frame and stops emitting `time-pos`. The original
      // `if (paused) return;` guard up here would have gated this out
      // - the in-listener paused-transition detector can't compensate
      // because the Rust bridge emits partial `playback-update`
      // payloads (lib.rs:1786 "PARTIAL update carrying ONLY the field
      // that changed"), so the very payload that flips `paused=true`
      // typically has NO `time`/`duration` field. The single reliable
      // signal under keep-open is "time-pos was static at near-end for
      // ≥EOS_NEAR_END_STALE_MS"; that is exactly what this branch
      // checks. Defense-in-depth with the in-listener path: whichever
      // trips first wins via `nearEndEosFiredRef`.
      //
      // ...unless the user is the one who paused. mpv's auto-pause at EOF and a
      // person pressing space are the same two signals from here (paused, and
      // time-pos static near the duration), so the listener above latches which
      // it was. Without that, the FIRST pause inside the last EOS_TAIL_SECONDS
      // always summoned the end card 1.5 s later and there was no way to pause
      // during the credits.
      if (
        nearEnd &&
        !nearEndEosFiredRef.current &&
        !userPausedNearEndRef.current &&
        staleFor >= EOS_NEAR_END_STALE_MS
      ) {
        fireEos("near-end-stale-1.5s");
        return;
      }
      // Genuine-break path below: only meaningful while playback was
      // actually rolling. A deliberate user pause must not trigger the
      // recovery modal. (paused-for-cache buffering is its own state
      // with its own UI.) IMPORTANT: this early-return MUST come AFTER
      // the near-end EOS check above - moving it back up would re-
      // introduce the keep-open EOS regression.
      if (paused) return;
      // Post-seek grace: a seek (e.g. fast-forwarding a live stream toward the
      // edge) makes mpv cache-pause while it refills, halting time-pos. That's
      // a buffer, not a break - don't flag broken for a while after a seek.
      // (Live has no `duration`, so `nearEnd` can't disambiguate it as EOS;
      // this grace is what keeps FF-to-the-edge from tripping the modal.)
      const SEEK_GRACE_MS = 15000;
      if (Date.now() - lastSeekAtRef.current < SEEK_GRACE_MS) return;
      if (staleFor >= BROKEN_STALE_MS) {
        if (nearEnd) {
          // Near-end stall → end-of-stream, not a break. App owns the
          // Spotlight; one dispatch is enough (the listener latches).
          fireEos("near-end-stale-8s");
          return;
        }
        // Buffer-aware: a cache stall legitimately halts time-pos. If the
        // demuxer buffer is still FILLING (progress within BUFFER_STALL_MS),
        // the stream is alive but slow - keep waiting so buffering can finish
        // instead of yanking up the recovery modal mid-fill. Only a buffer
        // that has made NO progress for BUFFER_STALL_MS is treated as wedged.
        if (Date.now() - lastBufferProgressAtRef.current < BUFFER_STALL_MS) return;
        setStreamBroken(true);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [paused, firstFrameSeen, windowHidden, fireEos]);

  // ── Load-failure detector ──
  // The stale-heartbeat detector above only catches mid-play stalls
  // (firstFrameSeen=true + heartbeat went silent). A DNS / TCP /
  // demuxer failure during the INITIAL load never reaches that path
  // because no first frame ever arrives. MPV signals this via the
  // `end-file` event with reason="error"; the Rust bridge forwards
  // it as `playback-end` so we can flip streamBroken regardless of
  // whether playback ever actually started.
  //
  // The aura-mpv.log signature is the comet.animasec.dev DNS-fail
  // case: ffmpeg "Failed to open ...", ytdl_hook fallback also
  // fails, "finished playback, loading failed (reason 4)", then
  // vo/gpu-next/win32 uninit. Without this listener, MPV's video
  // output is gone but Aura has no way to know.
  useEffect(() => {
    const p = listen<{ reason?: string; error?: number }>("playback-end", ({ payload }) => {
      const reason = payload?.reason ?? "";
      // "error" is the only failure mode worth surfacing as a BREAK -
      // "stop" and "quit" are user-initiated; "redirect" is internal to
      // MPV's playlist handling and never reaches the user.
      if (reason === "error") {
        // Interpolate the mpv error code into the message string - passing
        // `payload` as a second arg made Sentry's console capture log a useless
        // "[object Object]". The code distinguishes failure modes (e.g. loading
        // failed vs. unsupported format); the stream URL is deliberately NOT
        // logged (debrid URLs carry auth tokens).
        console.warn(`[playback] end-file reason=error code=${payload?.error ?? "?"} - arming ${STREAM_ERROR_GRACE_MS / 1000}s recovery grace`);
        // Do NOT flip streamBroken here. This was the ONLY recovery path with
        // zero grace, and on a flaky debrid stream a transient error at the
        // START of the next episode (mpv's reconnect gave up on the first range
        // request, then a retry / the source recovers) surfaced the modal "too
        // soon" on streams that then played fine. Stamp the error; the
        // error-grace watchdog below waits STREAM_ERROR_GRACE_MS and only flags
        // broken if playback never comes alive (no time-pos update after the
        // error) and no new load supersedes it.
        loadErrorAtRef.current = Date.now();
        return;
      }
      // "eof" = the file played to completion. This is the clean
      // end-of-stream signal (EOS Spotlight, 2026-05-19). App owns the
      // Spotlight UI; we just notify via a window event so usePlayback
      // stays free of the eosActive state (App clears it on new load /
      // exit). The near-end stale-heartbeat path above is the fallback
      // for containers whose `eof` event never arrives.
      if (reason === "eof") {
        // Position-gated like every other trigger. Near-unreachable while
        // `keep-open=yes` holds (mpv converts AT_END_OF_FILE into KEEP_PLAYING
        // rather than emitting END_FILE), but it becomes live the moment
        // keep-open changes or the playlist gains a second entry - and an
        // ungated one is exactly how a premature EOF would fake an end card.
        const { time: eofT, duration: eofD } = lastPosRef.current;
        if (eofD > 0 && eosEnd(eofD) - eofT > EOS_TAIL_SECONDS) {
          console.warn(
            `[eos] ignoring end-file eof at ${eofT.toFixed(0)}s of ${eofD.toFixed(0)}s `
            + `- too far from the end to be a completion`,
          );
        } else {
          fireEos("playback-end-eof");
        }
      }
    });
    return () => { p.then((fn) => fn()).catch(() => {}); };
  }, [fireEos]);

  // mpv opened the file the current load asked for → positions on
  // `playback-update` now belong to it. Mounted unconditionally (NOT behind
  // `playerActive`) and with an empty dep list, so the listener is live before
  // the session's first load rather than racing it.
  useEffect(() => {
    const p = listen("playback-file-loaded", () => {
      if (positionOwnedRef.current) return;
      positionOwnedRef.current = true;
      logLoadEvent("file opened (positions now owned by this load)");
    });
    return () => { p.then((fn) => fn()).catch(() => {}); };
  }, [logLoadEvent]);

  // The engine saw the file open and then dozens of frames fail to decode with
  // none produced (mpv/engine.rs UNDECODABLE_ERRORS). Nothing else fires for
  // that load: no first frame, no end-file, and the buffer keeps "progressing"
  // because the demuxer keeps reading the packets the decoder rejects, so the
  // load watchdog defers forever. A report that lands before this load's file
  // opened belongs to the previous file and is ignored.
  useEffect(() => {
    const p = listen("playback-undecodable", () => {
      if (!positionOwnedRef.current || undecodableRef.current) return;
      undecodableRef.current = true;
      console.warn("[playback] the stream opened but does not decode - treating it as broken");
      setStreamBroken(true);
    });
    return () => { p.then((fn) => fn()).catch(() => {}); };
  }, []);

  // Belt-and-suspenders watchdog: if loadStartedAtRef has been non-
  // zero for >LOAD_TIMEOUT_MS and firstFrameSeen is still false, the
  // load is wedged (e.g. silent network hang where no end-file event
  // ever fires). Surface the recovery overlay anyway. The 45 s
  // window is long enough that slow CDNs handing over the first 4K
  // frame don't false-positive.
  useEffect(() => {
    // A party member keeps playing while hidden, so their retries must be able to
    // fail too: with this off, recovery stopped after the first reload.
    if (firstFrameSeen || (windowHidden && !isPartyPlaybackLive())) return;
    const LOAD_TIMEOUT_MS = 45000;
    const id = window.setInterval(() => {
      const start = loadStartedAtRef.current;
      if (start === 0 || loadWatchdogFiredRef.current) return;
      if (Date.now() - start >= LOAD_TIMEOUT_MS) {
        // Buffer-aware: if the initial cache is still FILLING (progress within
        // BUFFER_STALL_MS), the source is just slow - don't declare the load
        // wedged; keep waiting so the buffer can reach the play threshold.
        if (Date.now() - lastBufferProgressAtRef.current < BUFFER_STALL_MS) return;
        // Fire ONCE per load - the guard (reset in notifyNewLoad) stops this
        // from re-warning + re-flipping streamBroken every 2 s indefinitely
        // when a load stays wedged.
        loadWatchdogFiredRef.current = true;
        console.warn("[playback] load watchdog: no first frame in 45 s");
        setStreamBroken(true);
      }
    }, 2000);
    return () => window.clearInterval(id);
  }, [firstFrameSeen, windowHidden]);

  // ── Error-grace watchdog ──
  // Deferred companion to the immediate `end-file reason=error` flip that used
  // to be here. When mpv reports a load/playback error we stamp loadErrorAtRef
  // (in the playback-end listener) rather than flag broken; this poll decides
  // the outcome once the grace elapses. It's the "more accurate" half: if a
  // time-pos update lands AFTER the error the stream came alive (mpv re-opened
  // it / the transient cleared) and we clear the pending error silently; a new
  // load resets loadErrorAtRef via notifyNewLoad, so an error from the previous
  // episode never leaks onto the next one. Only an error that stays dead for the
  // whole grace surfaces the recovery modal.
  useEffect(() => {
    if (windowHidden && !isPartyPlaybackLive()) return;
    const id = window.setInterval(() => {
      const errAt = loadErrorAtRef.current;
      if (errAt === 0) return;
      // Came alive after the error → recovered, no modal. (notifyNewLoad zeroes
      // lastTimeUpdateAtRef on a new load, so this can't false-clear across
      // loads; a stale pending error is cleared by notifyNewLoad directly.)
      if (lastTimeUpdateAtRef.current > errAt) { loadErrorAtRef.current = 0; return; }
      // Cold load (no frame ever seen) gets the short grace: see the constant.
      // A cold TRAILER failure is shorter still. The cold grace is sized to fit
      // the VOD auto-retries, and trailers are excluded from those, so the
      // window would otherwise be spent showing a loader for a verdict already
      // reached. YouTube refusing a signed link is deterministic, not a hiccup;
      // the only value left in waiting is absorbing an error stamped around a
      // load transition, which resolves in well under a second.
      const grace = firstFrameSeen
        ? STREAM_ERROR_GRACE_MS
        : isTrailer ? TRAILER_ERROR_COLD_GRACE_MS : STREAM_ERROR_COLD_GRACE_MS;
      if (Date.now() - errAt >= grace) {
        loadErrorAtRef.current = 0;
        console.warn(`[playback] end-file error unrecovered after ${grace / 1000}s, surfacing recovery`);
        setStreamBroken(true);
      }
    }, 1000);
    return () => window.clearInterval(id);
    // firstFrameSeen and isTrailer pick the grace, so both must be deps. Read
    // from a stale closure they would have pinned whichever value held when the
    // interval was created, and a cold load would have waited the full 20 s.
  }, [windowHidden, firstFrameSeen, isTrailer]);

  /** Reset playback state for a new load_video call. Called from the
   *  parent right before invoking load_video so every fresh playback
   *  session - first or Nth - starts in the "loading" state and the
   *  overlay only hides once MPV is genuinely ready to play. */
  const notifyNewLoad = useCallback(() => {
    loadStartedAtRef.current = Date.now();
    loadWatchdogFiredRef.current = false;
    undecodableRef.current = false;
    // A fresh load supersedes any pending error grace from the previous file,
    // so an error stamped just before the episode advance can't flag the NEW
    // stream broken 20 s in.
    loadErrorAtRef.current = 0;
    loadEventsSeenRef.current = new Set();
    // Nothing about the OUTGOING file survives this point. Re-opened only by
    // mpv confirming the new file is up (see positionOwnedRef) - until then
    // `time` stays 0 and the resume paths correctly fall back to the offset
    // this load was ISSUED with.
    positionOwnedRef.current = false;
    lastTimeUpdateAtRef.current = 0;
    lastCacheBufferLogRef.current = null;
    lastCacheSecondsRef.current = 0;
    lastBufferProgressAtRef.current = 0;
    lastCachePctRef.current = 0;
    lastCachePctAtRef.current = 0;
    cacheSampleAtRef.current = 0;
    loadEpochRef.current += 1;
    nearEndEosFiredRef.current = false;
    userPausedNearEndRef.current = false;
    // The detected media end is NOT cleared here. It belongs to the FILE,
    // and every path that changes the file clears it (handlePlayStream's
    // load token block, handleExitPlayback). The paths that call this and
    // then re-run loadfile on the SAME url (EOS Replay, the VOD auto-retry,
    // the recovery modal's Reload) never re-run the skip chain, so a clear
    // here left the end-of-stream detectors on the container duration for
    // the rest of the load: a release whose container runs past its media
    // (Spy x Family E2, 29 s) raised "stream connection lost" at its end.
    watchedElapsedRef.current = 0;
    watchedElapsedLastTimeRef.current = 0;
    // A fresh loadfile is the ONLY thing that can clear a truncation: mpv
    // cannot un-latch a cached range's eof flag, so the verdict is sticky for
    // the life of the load. `lastSanePosRef` is deliberately NOT cleared here
    // - the recovery reload is issued from it, and this runs immediately
    // BEFORE that reload.
    clearTruncationState();
    cacheEndRef.current = null;
    console.info("[load] +0ms notifyNewLoad - fresh load sequence begins");
    setBuffering(true);
    setFirstFrameSeen(false);
    setPlaybackTime(0);
    setDuration(0);
    setEof(false);
    setDemuxEof(false);
    // Reset paused to false at load time. MPV's default behaviour on
    // loadfile is "play immediately"; on this libmpv build the initial
    // pause property fires `paused=true` during loadfile then no follow-
    // up event because pause never actually flips (MPV stayed in
    // "playing" the whole time). Without this reset the play/pause
    // icon stays stuck on Play until the user manually toggles. We
    // assume "playing" here; if the user has the stream set to start
    // paused (rare) the next property-change event will correct us.
    setPaused(false);
    // Reset the broken-stream latch so a stale flag from the
    // previous load doesn't keep the recovery overlay visible
    // while the new stream is still loading. Both manual paths
    // (Reload button, Exit button) clear it explicitly too - this
    // is the catch-all for the "user picked a different stream"
    // path through handlePlayStream.
    setStreamBroken(false);
  }, []);

  /** When a pause was last REQUESTED through this callback. The keep-open EOS
   *  detector reads it to tell mpv's own auto-pause on the last frame from a
   *  person hitting space: both look identical on the wire (a false->true
   *  `paused` transition near the duration), so without it the first pause
   *  inside the final EOS_TAIL_SECONDS always summoned the end card.
   *
   *  Covers the pauses the React layer originates - the keybindings, the video
   *  click layer, the control bar, the party bridge - which is every pause the
   *  user can make from inside Aura. A pause originated OUTSIDE the webview (an
   *  SMTC / media-key path handled in Rust, say) would not stamp it and would
   *  still read as end-of-stream; if one is added, stamp it there too. */
  const pauseRequestedAtRef = useRef(0);
  const togglePause   = useCallback(() => {
    pauseRequestedAtRef.current = Date.now();
    return invoke("toggle_pause").catch(() => {});
  }, []);
  // Fired on every seek so surfaces that MUST survive a seek can re-assert.
  // Right now it drives the subtitle control-bar lift: mpv drops the runtime
  // `sub-pos` override when it re-renders subtitles at the new position, so the
  // lifted dialogue snaps back behind the control bar (most visible while the
  // Live Sync panel holds the bar open). PlayerOverlay re-applies the lift on
  // this event. A plain window event avoids threading a nonce through the tree.
  const signalSeek = useCallback(() => {
    window.dispatchEvent(new Event("aura:player-seek"));
  }, []);
  const seekRelative  = useCallback(
    (s: number) => {
      lastSeekAtRef.current = Date.now();
      signalSeek();
      return invoke("seek_relative", { seconds: s }).catch(() => {});
    },
    [signalSeek],
  );
  const seekAbsolute  = useCallback(
    (t: number) => {
      lastSeekAtRef.current = Date.now();
      signalSeek();
      return invoke("seek_absolute",  { time: t }).catch(() => {});
    },
    [signalSeek],
  );
  /** Optimistic volume - set local state immediately so the slider stays
   *  responsive; the polling reconciles within ≤ 250 ms. */
  const commitVolume = useCallback((v: number) => {
    setVolume(v);
    invoke("set_volume", { volume: v }).catch(() => {});
  }, []);
  const commitSpeed = useCallback((s: number) => {
    setSpeed(s);
    invoke("set_speed", { speed: s }).catch(() => {});
  }, []);

  return {
    duration, paused, volume, speed, buffering, bufferPct, cacheSeconds, seekLoading, eof, firstFrameSeen,
    demuxEof, seeking, cacheSampleAtRef, loadEpochRef,
    streamBroken, setStreamBroken,
    togglePause, seekRelative, seekAbsolute, commitVolume, commitSpeed,
    notifyNewLoad, logLoadEvent,
    watchedElapsedRef,
    positionOwnedRef,
    // Truncated-stream verdict + the last position from before it latched.
    // App owns recovery (the auto-retry and the modal both live there), so it
    // needs the state to react to and the ref to resume from.
    streamTruncated, streamTruncatedRef, lastSanePosRef,
    truncatedRunout, cacheEndRef,
    undecodableRef,
  };
}
