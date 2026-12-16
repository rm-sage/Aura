// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { MetaDetail, MetaPreview } from "./types";
import { isAnimeMeta } from "./aiometadata";
import { usePlaybackClock } from "./playbackClock";

// ---------------------------------------------------------------------------
// useScrobble — completion-only scrobbling for the active playback session
//
// Originally a three-phase flow (start = "currently watching" check-in, then
// heartbeats, then end). The check-in feature was removed: AIOMetadata's
// AniList integration responded to /scrobble/start by bumping the user's
// `progress` to the current episode immediately, marking unwatched episodes
// as watched after a few seconds of preview playback. The user opted to drop
// check-in entirely; only the END event survives, fired exactly once per
// session when both completion thresholds are met.
//
// Backend exposes scrobble_start / scrobble_heartbeat / scrobble_end. This
// hook only invokes scrobble_end — the start/heartbeat commands remain in
// the Rust crate for a possible future opt-in but are no longer wired here.
// All calls are best-effort and never block the UI.
// ---------------------------------------------------------------------------

const COMPLETE_THRESHOLD = 0.80;
/**
 * Minimum ELAPSED playback time (seconds) of the current session
 * before we fire scrobble_start. Measured by accumulating positive
 * time-pos deltas between ticks (≤ 5s, while not paused) so seeks
 * forward / backward never inflate the counter — the user has to
 * actually watch this much fresh material before a provider sees a "start".
 *
 * Without this gate, brief misclicks ("started the wrong stream, hit
 * back after 3 s") still emit scrobble_start, polluting the user's
 * history.
 *
 * Raised to 120 s (was 30 s). AIOMetadata's AniList integration on the addon side responds to
 * the start event by bumping the user's `progress` to the current
 * episode immediately — which means a 31-second-watched episode of
 * Frieren got flipped from unwatched → watched on AniList while the
 * user was still picking a stream. 120 s gives the user a longer
 * "preview window" to verify they actually want to commit to the
 * stream before any cloud state changes hands. No setting changes it.
 */
const START_WARMUP_S_DEFAULT = 120;
/**
 * Minimum ELAPSED playback time (same delta-accumulation as start)
 * before scrobble_end's auto-complete will fire. Without this floor,
 * resuming a CW item at 95% triggered an instant "completed" within
 * 1-2 ticks: the provider then marked the episode watched while the user
 * had only seen a few seconds of fresh content. 90 s is enough to
 * filter out resume-bounce flickers without delaying genuine
 * completions (a user who legitimately watches 90 more seconds at
 * 90%+ has finished the episode for any practical purpose).
 */
const COMPLETE_WARMUP_S_DEFAULT = 300;
/** Per-tick clamp: anything above this is treated as a seek, not real
 *  playback, and isn't accumulated into elapsed playback. Tick
 *  intervals from MPV's playback-update event are sub-second; 5 s is
 *  comfortably above the longest legitimate idle-tick gap. */
const TICK_DELTA_CAP_S = 5;

interface PlaybackSnapshot {
  time: number;
  duration: number;
  paused: boolean;
}

/** What the caller knows about the *current* item being watched. */
export interface ActiveScrobbleTarget {
  /** Stream-fetch target id. For movies = movie id; for series = the
   *  EPISODE id (e.g. `tt0903747:1:5`) — what fetch_streams keys off. */
  id: string;
  /** Library record id. For movies = movie id; for series = the SERIES
   *  ROOT id (e.g. `tt0903747`). When omitted, callers should treat it
   *  as equal to `id` (movie / non-episodic content). Stremio's library
   *  is keyed at the series root, NOT per episode — `state.video_id`
   *  inside the library record carries the resume episode id. */
  series_id?: string;
  media_type: string;
  name: string;
  /** Compact season/episode tag, e.g. "S01E05". */
  episode?: string;
  /** The episode's own title (separate field so the OSD can render
   *  S01E05 — "The Big Heist" cleanly). */
  episode_title?: string;
  /** Authoritative numeric season from the VideoEntry the user clicked.
   *  Passed through to scrobble.rs so the providers receive the
   *  picker's numbering directly instead of relying on the ID
   *  string-parse. Needed because AIOMetadata can produce dual-
   *  numbering inconsistencies (id says `:2:3` while video.season=1,
   *  video.episode=31 for the same physical episode). When omitted,
   *  the Rust side falls back to ID parsing (current behavior).
   *  Movies leave both fields undefined. */
  season?: number;
  episode_num?: number;
  /** Absolute episode across the entire show, computed by
   *  handlePlayStream from detail.videos by summing earlier main-run
   *  cours' episode counts. After AIOMetadata's cour-aggregation
   *  patch, `episode_num` is cour-relative; the player's episode label and
   *  the story-arc lookup read this. Not sent to the scrobblers.
   *  Optional; only stamped for season ≥ 2 of cour-aggregated anime. */
  absolute_episode_num?: number;
  /** Stylized logo URL — used by the buffering overlay. */
  logo?: string | null;
  /** Anime-detection signals — passed to `isAnimeMeta` so the AniList
   *  scrobble path correctly fires for IMDB-id'd anime served by
   *  Cinemeta (Frieren, Demon Slayer, etc.). Without these the
   *  detector only saw `media_type=series` + `id=tt...`, neither of
   *  which signal anime, and AniList scrobbling silently no-op'd for
   *  most anime in practice. Sourced from the `scoring` object that
   *  handlePlayStream already builds for the audio-track scorer. */
  genres?: string[] | null;
  original_language?: string | null;
  production_countries?: string[] | null;
  /** AIOMetadata-embedded AniList media id for this episode's cour + the
   *  episode local to it (1-indexed). Threaded to scrobble.rs so the AniList
   *  fast-path saves directly to the exact entry, skipping all id-mapping
   *  heuristics. Stamped by App's target-enrichment effect from the matching
   *  VideoEntry, else from the user's AniList "Fix match" pick for the title
   *  and season (the season's episode number; 1 for a movie); absent
   *  otherwise. */
  anilist_id?: number | null;
  anilist_episode?: number | null;
  /** True when `anilist_id` / `anilist_episode` came from the user's Fix match
   *  pick rather than the video's own pair. App keeps a pick even while the id
   *  map is not loaded (for scrobbling); the skip paths must not read it as an
   *  exact per-episode pair (the AniSkip menu runs its split check first). */
  anilist_from_pick?: boolean;
}

export function activeTargetFromMeta(
  meta: MetaDetail | MetaPreview,
  episode?: string
): ActiveScrobbleTarget {
  return {
    id: meta.id,
    media_type: meta.media_type,
    name: meta.name,
    episode,
    // Carry every anime-detection signal the meta has so AniList
    // scrobbling fires for IMDB-id'd anime.
    genres: (meta as Partial<MetaDetail>).genres ?? null,
    original_language: (meta as Partial<MetaDetail>).original_language ?? null,
    production_countries: (meta as Partial<MetaDetail>).production_countries ?? null,
  };
}

interface Options {
  /** The current item, or null when nothing is playing / loaded. */
  active: ActiveScrobbleTarget | null;
  /** Latest duration and pause state from the playback-update event stream. */
  playback: Omit<PlaybackSnapshot, "time">;
  /** Reads the position to report, live (playbackClock.tsx). The per-tick
   *  logic runs as a playhead subscription, so the caller (App) does not
   *  re-render per tick. Must be stable. */
  readTime: () => number;
  /** Stremio auth_key prefix (first 12 chars) or "guest" — keys the
   *  per-account AniList / Simkl tokens in the OS keyring. scrobble.rs
   *  needs this to fire /scrobble/stop with the right token. App.tsx
   *  derives it from the active session before mounting the hook. */
  scope: string;
  /** Optional override for the start warmup, in seconds. Defaults to
   *  START_WARMUP_S_DEFAULT (120). Not a setting: App, the only caller,
   *  passes none, so the default always applies. Clamped to [0, 600]. */
  startWarmupSecs?: number;
  /** Optional override for the auto-complete warmup. Defaults to
   *  COMPLETE_WARMUP_S_DEFAULT (300). */
  completeWarmupSecs?: number;
  /** False while the reported playhead cannot be trusted, i.e. the stream was
   *  truncated by its origin and mpv's `keep-open` handling has parked
   *  `time-pos` at `duration`. Auto-complete MUST NOT fire then: the ratio
   *  gate reads 1.0 and the warmup is long since satisfied on any real
   *  episode, so a dropped connection would otherwise scrobble a "watched" to
   *  AniList / Simkl and auto-advance past an episode nobody finished.
   *  Defaults to true (trusted) when omitted. */
  positionTrusted?: boolean;
  /** The target id a watch party put this player some way into (a late join, a
   *  host seek), else null. The session of such a play opens only after
   *  `completeWarmupSecs` of real playback: every teardown, the Rust window-close
   *  flush included, marks an open session past 80 % as watched, so joining a
   *  film at 85 % and leaving two minutes later recorded it. */
  roomPlacedRef?: { readonly current: string | null };
}

export function useScrobble({
  active,
  playback,
  readTime,
  scope,
  startWarmupSecs,
  completeWarmupSecs,
  positionTrusted = true,
  roomPlacedRef,
}: Options) {
  const startedFor = useRef<string | null>(null);   // session id we already started
  const completed = useRef<boolean>(false);         // suppress duplicate ends
  /** Session keys that have already auto-completed in THIS hook
   *  lifetime. After a scrobble_end fires from the completion branch,
   *  `startedFor` resets to null so a subsequent tick would normally
   *  re-enter the start-warmup branch (elapsed time is still high) and
   *  immediately re-complete. That's how one episode ended up with 6× entries
   *  for one episode. This set holds the keys we've already completed,
   *  and the start branch refuses to re-arm for any key in it. Cleared
   *  on hook unmount (the wrapping useRef survives across renders but
   *  not full unmount). */
  const completedFor = useRef<Set<string>>(new Set());
  /** Elapsed playback time accumulated for the CURRENT session, in
   *  seconds. Reset on session change / unmount. Drives both the
   *  scrobble_start warmup and the auto-complete floor — a seek (or
   *  resume from a saved position) increments absolute time but does
   *  NOT increment elapsed, so a provider can't be fooled into thinking a
   *  resumed-near-end CW item finished after one tick. */
  const elapsedThisSession = useRef<number>(0);
  /** Previous tick's `playback.time` — used to compute per-tick delta. */
  const lastTickTime = useRef<number>(0);
  /** Tracks which session key we're currently accumulating against,
   *  so changing items resets the elapsed counter cleanly. */
  const elapsedSessionKey = useRef<string | null>(null);
  /** `roomPlacedRef` named this session. Latched: the ref moves on to the next
   *  title while this one is still ending. */
  const placedThisSession = useRef<boolean>(false);
  /** Latest playback snapshot mirrored to a ref so the unmount handler
   *  and the beforeunload listener can read CURRENT values without
   *  closing over stale `playback` from the mount-time render. The
   *  earlier unmount path captured `{time: 0, duration: 0}` from the
   *  initial render, which meant a session ended via component
   *  teardown told the addon "ended at 0/0" — useless for /scrobble/end
   *  progress fidelity. */
  const playbackRef = useRef(playback);
  playbackRef.current = playback;
  const readTimeRef = useRef(readTime);
  readTimeRef.current = readTime;
  /** Last position seen while a file was genuinely loaded (duration > 0 AND
   *  time > 0), stamped with the session key it belongs to. handlePlayStream
   *  zeroes time and duration (notifyNewLoad) well BEFORE it flips the active
   *  target, so the render that switches items already carries 0/0 for the
   *  OUTGOING session. scrobble_end treats an unknown duration as "complete",
   *  so ending with those zeroes marked a half-watched episode watched on
   *  every provider. Mirrors App's `lastLoadedRef`. */
  const lastLoaded = useRef<{ time: number; duration: number; key: string | null }>({
    time: 0, duration: 0, key: null,
  });
  /** The position to report for the open session: its last genuine snapshot
   *  when there is one, else the values given. */
  const endValues = (time: number, duration: number) => {
    const snap = lastLoaded.current;
    return snap.key !== null && snap.key === startedFor.current
      ? { time: snap.time, duration: snap.duration }
      : { time, duration };
  };

  const startWarmup = Math.max(
    0,
    Math.min(600, typeof startWarmupSecs === "number" ? startWarmupSecs : START_WARMUP_S_DEFAULT),
  );
  const completeWarmup = Math.max(
    0,
    Math.min(600, typeof completeWarmupSecs === "number" ? completeWarmupSecs : COMPLETE_WARMUP_S_DEFAULT),
  );

  // Helper: signal session end if one is in flight, then forget it.
  const endSession = (time: number, duration: number) => {
    if (!startedFor.current) return;
    invoke("scrobble_end", endValues(time, duration)).catch(() => {});
    startedFor.current = null;
    completed.current = false;
  };

  // ── Switching items / leaving playback ──
  useEffect(() => {
    // Best-effort backstop: if the user closes the WHOLE WINDOW (X
    // button on the title bar, alt+f4, etc.) instead of exiting the
    // player overlay first, neither React's component teardown nor the
    // useScrobble effect cleanup runs — the process exits before
    // either gets a chance. The Rust side has its own synchronous
    // shutdown_blocking() in window_logic's CloseRequested handler;
    // this beforeunload is the JS-side belt-and-braces for any path
    // where Rust didn't get there first (deep-link triggered
    // navigation, IDE-driven hot-reload, etc.). Both ends are cheap
    // to call and the Rust session lock makes them idempotent.
    const onBeforeUnload = () => {
      if (startedFor.current) {
        // Fire-and-forget — the page may not stay alive long enough to
        // see the response, but the Tauri IPC bridge dispatches the
        // command synchronously enough that the Rust side records the
        // intent and the post_event lands via the runtime executor.
        invoke("scrobble_end", endValues(
          readTimeRef.current(),
          playbackRef.current.duration,
        )).catch(() => {});
        startedFor.current = null;
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      // Component unmount: end any in-flight session using the LIVE
      // playback values (via ref), not the stale closure-captured ones.
      if (startedFor.current) {
        invoke("scrobble_end", endValues(
          readTimeRef.current(),
          playbackRef.current.duration,
        )).catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Per-frame logic ──
  // A playhead subscription (playbackClock.tsx), not an effect on a `time`
  // value: it runs on mount, when the deps change and on every tick whose
  // reported position changed, without re-rendering the caller.
  const { duration, paused } = playback;
  usePlaybackClock((time) => {
    const playback = { time, duration, paused };
    // No active target → end any open session and reset elapsed counter.
    if (!active) {
      endSession(playback.time, playback.duration);
      elapsedThisSession.current = 0;
      elapsedSessionKey.current = null;
      lastTickTime.current = 0;
      return;
    }

    const sessionKey = `${active.media_type}:${active.id}:${active.episode ?? ""}`;

    // Different item than what we started with → close prior, open new.
    if (startedFor.current && startedFor.current !== sessionKey) {
      endSession(playback.time, playback.duration);
    }
    if (playback.duration > 0 && playback.time > 0) {
      lastLoaded.current = { time: playback.time, duration: playback.duration, key: sessionKey };
    }

    // Reset the elapsed counter on session change so a switch to a
    // different episode starts the warmup over from zero — without
    // this, hopping between episodes within ~30 s would chain into a
    // single 30-s warmup that scrobble_starts the SECOND episode
    // immediately on first tick.
    if (elapsedSessionKey.current !== sessionKey) {
      elapsedSessionKey.current = sessionKey;
      elapsedThisSession.current = 0;
      placedThisSession.current = false;
      lastTickTime.current = playback.time;
    } else {
      // Accumulate per-tick deltas, ignoring seeks (delta > cap) and
      // backward jumps (delta < 0) and pauses. This is the source of
      // truth for "how long has the user actually been watching".
      const dt = playback.time - lastTickTime.current;
      if (!playback.paused && dt > 0 && dt < TICK_DELTA_CAP_S) {
        elapsedThisSession.current += dt;
      }
      lastTickTime.current = playback.time;
    }

    if (roomPlacedRef?.current === active.id) placedThisSession.current = true;

    // Mark this session as "active" so the unmount / beforeunload
    // handlers know to flush /scrobble/end. We need this gate even
    // without firing /scrobble/start (which used to set it) because
    // the Rust session_slot is what /scrobble/end pulls from. Calling
    // scrobble_start once on first tick keeps the wire-format invariant
    // that /end follows /start, while the Rust-side /start no longer
    // fans HTTP traffic to the addon (it just sets local state).
    if (
      startedFor.current !== sessionKey &&
      !completedFor.current.has(sessionKey) &&
      playback.duration > 0 &&
      elapsedThisSession.current >=
        (placedThisSession.current ? Math.max(startWarmup, completeWarmup) : startWarmup)
    ) {
      startedFor.current = sessionKey;
      completed.current = false;
      void invoke("scrobble_start", {
        session: {
          imdb_id: active.id,
          media_type: active.media_type,
          episode: active.episode ?? null,
          title: active.name,
          // `isAnimeMeta(active)` reads genre/lang/country off `active`,
          // but only the first-play path (DetailView → targetForPlay)
          // carries those via `scoring`. Autoplay-next / SMTC-step /
          // queue-advance build the target WITHOUT scoring, so those
          // signals are null and this returns false — observed live as
          // ep6 anime=true (played from DetailView) then ep7 anime=false
          // on auto-advance, which silently skipped the AniList scrobble
          // for ep7. The localStorage anime cache (isAnimeMeta branch 5)
          // is the intended fallback, but every markAnimeId() writer
          // stamps the SERIES-ROOT id while `active.id` here is the
          // per-EPISODE id, so `cache.has(active.id)` never matched for
          // series. Re-check with the series root so the cache fallback
          // actually fires and AniList scrobbling survives auto-advance.
          is_anime:
            isAnimeMeta(active) ||
            isAnimeMeta({
              media_type: active.media_type,
              id: active.series_id ?? active.id,
              genres: active.genres,
              original_language: active.original_language,
              production_countries: active.production_countries,
            }),
          scope,
          // Authoritative numbers from the VideoEntry the user clicked.
          // scrobble.rs prefers these over the ID-string parse when
          // building the payloads, which fixes dual-numbering anime
          // where the stream id and the displayed S/E disagree.
          season:      active.season ?? null,
          episode_num: active.episode_num ?? null,
          // Series-root IMDb id, kept separate from `imdb_id` (which
          // carries the video id for the episode). After AIOMetadata's
          // IMDb-anime patch, the video id may be kitsu/mal/anidb-
          // shaped (e.g. `kitsu:46474:5`) while the series root stays
          // tt-prefixed. Falls back to a tt extracted from `imdb_id`
          // when not supplied.
          series_imdb_id: active.series_id && active.series_id.startsWith("tt")
            ? active.series_id
            : (active.id.startsWith("tt") ? active.id.split(":")[0] : null),
          // Addon-embedded AniList entry + cour-local episode. When present,
          // scrobble_anilist saves straight to this id and skips all mapping
          // heuristics (Aura<->AIOMetadata contract).
          anilist_id:      active.anilist_id ?? null,
          anilist_episode: active.anilist_episode ?? null,
        },
        duration: playback.duration,
      }).catch(() => {});
      return;
    }

    // Auto-complete when BOTH conditions hold: progress past the
    // 80 % threshold AND at least N seconds of fresh content actually
    // watched in THIS session (excludes pause time and seek jumps).
    // Logic switched from OR (over-eager) to AND on user feedback —
    // a drive-by 5 s preview that happened to land near the end no
    // longer pollutes scrobble history.
    if (
      startedFor.current === sessionKey &&
      !completed.current &&
      playback.duration > 0 &&
      playback.time / playback.duration >= COMPLETE_THRESHOLD &&
      elapsedThisSession.current >= completeWarmup &&
      // A truncated stream reports time == duration, which satisfies the
      // ratio gate outright. See `positionTrusted`.
      positionTrusted
    ) {
      completed.current = true;
      // Remember this key — endSession resets startedFor + completed to
      // null/false, which without the completedFor gate above would let
      // the start branch immediately re-arm and re-complete on the next
      // tick.
      completedFor.current.add(sessionKey);
      endSession(playback.time, playback.duration);
      // Auto-advance: dispatch an event the App listens for and routes
      // to advanceWatchedAfter (which needs addon list access — we
      // don't carry that in this hook). Episode/series ids come from
      // the active target. For movies, series_id is undefined and the
      // event is harmless (advanceWatchedAfter ignores non-episodic).
      window.dispatchEvent(new CustomEvent("aura:auto-advance-watched", {
        detail: {
          seriesId:  active.series_id ?? active.id,
          episodeId: active.id,
          mediaType: active.media_type,
        },
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  // Every value the body reads goes here: the old effect re-ran on every tick
  // and so always saw a fresh closure; a subscription refreshes only on these.
  }, [active, duration, paused, positionTrusted, scope, startWarmup, completeWarmup], readTime);
}
