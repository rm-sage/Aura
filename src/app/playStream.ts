// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// handlePlayStream's body, moved verbatim out of App.tsx: resolve the stream,
// the resume prompt, load_video, and the whole OP/ED skip chain (the ONE place
// every skip stamp of a load happens). App keeps the useCallback and its deps
// ([closeDetail, selectedMeta, library]) and builds `ctx` from that render's
// closure on every call, so what this reads is exactly what the inline body
// read: the same captured state values, the same refs, the same setters.
// Read .claude/rules/skip-detection.md before changing anything here.

import { isAnimeMeta, markAnimeId } from "../aiometadata";
import { type AnimeThemes } from "../animeExtras";
import { showAppToast } from "../AppToast";
import { loadAuraSettings, streamQueryAddons } from "../auraSettings";
import { clearAutoBumped } from "../autoBumped";
import { fetchIntroDbWindows, introDbImdbRoot, introDbNumberings } from "../introdb";
import { getManualWatchedState } from "../manualWatched";
import { getMetaDetailFallback, peekRichestCachedDetailById } from "../metaCache";
import { CARD_ONLY_ED_MIN_DURATION_S } from "../nextPrescan";
import {
  clearEndingAutoSkipSeek, emptyNextUpTiming, type NextUpTiming, setDetectedMediaEnd,
} from "../nextUpGate";
import { type PendingResume } from "../ResumePrompt";
import { ensureRuntimeDepOnce, runtimeDepPresent } from "../runtimeDeps";
import { resolveSkipCour } from "../skipCour";
import {
  beginSkipMatch, endSkipMatch, resetSkipMatch, type SkipDetectProgress, skipMatchProgress,
  skipMatchVerdicts,
} from "../skipMatchProgress";
import {
  applySkipModes, composeSkipWindows, CONTINUITY_SOURCE, fitCrowdToDuration, LAYER1_PROMPT_SOURCE,
  LAYER1_SOURCE, LAYER1_SWAP_SOURCE, LAYER1_TRANSITION_SOURCE, layer1StateFrom, type Layer1Status,
  nextUpEnding, type PreparedWindow, releasePendingLayer1, skipConfidence, skipKindGroup,
  type SkipMode, skipModeForKind, trustedEndingEnd, windowsFromChapters,
} from "../skipWindows";
import { sameStreamSource } from "../SourceSwitcher";
import {
  isStaleStreamUrl, linkRefreshKey, type LinkRefreshPending, pickRefreshedSource,
  repeatsLinkRefresh,
} from "../streamFreshness";
import { parseStream } from "../streamMeta";
import {
  type AddonEntry, type LibraryItem, type MetaPreview, type StreamEntry, type StreamFetchResult,
} from "../types";
import { type ActiveScrobbleTarget } from "../useScrobble";
import { getPartyStartPosition, getWatchState, joinsParty, setPreparingPartyStage } from "../watchTogether/store";
import { streamLabel, streamMatchKey } from "../watchTogether/streamMatch";
import { activeTargetIsAnime } from "./appHelpers";
import {
  aniskipCache, type AniSkipResult, type BackendSettingsLite, fetchPublicmetadbWindows,
  INTRODB_WAIT_MS, mergeChapterSkipWindows, type SkipDetectReply, type SkipDetectSnapshot,
  type SkipDetectWindow, stampThemeSongs, watchLoadDuration, withDeadline,
} from "./skipChain";
import { setSkipRescan } from "../skipRescan";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { type Dispatch, type RefObject, type SetStateAction } from "react";

export interface PlayStreamTarget {
  id: string;
  series_id?: string;
  media_type: string;
  name: string;
  /** Explicit art (Live TV passes the channel logo); preferred over the
   *  selectedMeta / library lookup below. */
  logo?: string | null;
  episode?: string;
  episode_title?: string;
  season?: number;
  episode_num?: number;
  scoring?: {
    original_language: string | null;
    production_countries: string[];
    genres?: string[];
    country?: string | null;
  };
}

/** In-player source switcher: when `forceStartSeconds` is set, bypass the
 *  resume prompt and (re-)load the picked stream at this live position (a
 *  swap-in-place). Everything else (resolve, preheat, post-load setup) runs
 *  unchanged. See src/SourceSwitcher.tsx.
 *  `proxyUrl`: per-playlist Live TV forward proxy (mpv http-proxy); null /
 *  undefined plays direct (and clears any proxy left by a prior stream). */
export interface PlayStreamOpts {
  forceStartSeconds?: number;
  proxyUrl?: string | null;
  audioFileUrl?: string | null;
}

/** The App() bindings the body reads (see the note at the top). */
export interface PlayStreamCtx {
  activeTargetRef: RefObject<ActiveScrobbleTarget | null>;
  addons: AddonEntry[];
  addonsRef: RefObject<AddonEntry[]>;
  clearLinkRefresh: (owner?: number | undefined) => void;
  durationRef: RefObject<number>;
  isFullscreenRef: RefObject<boolean>;
  lastAudioUrlRef: RefObject<string | null>;
  lastHdrHintRef: RefObject<boolean>;
  lastProxyUrlRef: RefObject<string | null>;
  lastStartSecondsRef: RefObject<number | null>;
  library: LibraryItem[];
  libraryRef: RefObject<LibraryItem[]>;
  linkRefreshRef: RefObject<(LinkRefreshPending & { playRequest: number; }) | null>;
  liveSkipStampRef: RefObject<((note: string) => Promise<void>) | null>;
  logLoadEvent: (name: string, data?: Record<string, unknown> | undefined) => void;
  nextUpTimingRef: RefObject<NextUpTiming>;
  notifyNewLoad: () => void;
  playRequestRef: RefObject<number>;
  positionOwnedRef: RefObject<boolean>;
  selectedMeta: MetaPreview | null;
  setActiveScoringMeta: Dispatch<SetStateAction<{ original_language: string | null; production_countries: string[]; genres?: string[] | undefined; country?: string | null | undefined; } | null>>;
  setActiveStreamUrl: Dispatch<SetStateAction<string | null>>;
  setActiveTarget: Dispatch<SetStateAction<ActiveScrobbleTarget | null>>;
  setCurrentStream: Dispatch<SetStateAction<StreamEntry | null>>;
  setLinkRefresh: Dispatch<SetStateAction<LinkRefreshPending | null>>;
  setPendingResume: Dispatch<SetStateAction<PendingResume | null>>;
  setSkipDetectSettledTick: Dispatch<SetStateAction<number>>;
  skipChainSeqRef: RefObject<number>;
  skipCourRef: RefObject<{ targetId: string; malId: number; courEpisode: number | null; season: number | null; episodeNum: number | null; split: boolean; } | null>;
  skipDetectSettledSeqRef: RefObject<number | null>;
  skipModesRef: RefObject<{ op: "off" | "prompt" | "auto"; ed: "off" | "prompt" | "auto"; recap: "off" | "prompt" | "auto"; }>;
  watchedAtStartRef: RefObject<{ id: string; wasWatched: boolean; } | null>;
  wtJoinLoadRef: RefObject<boolean>;
  wtPendingStageRef: RefObject<boolean>;
  wtPlacedRef: RefObject<string | null>;
  wtStreamRef: RefObject<{ label: string | null; key: string | null; }>;
}

export async function playStream(
  ctx: PlayStreamCtx,
  requested: StreamEntry,
  target: PlayStreamTarget,
  opts?: PlayStreamOpts,
) {
  const {
    activeTargetRef, addons, addonsRef, clearLinkRefresh, durationRef, isFullscreenRef,
    lastAudioUrlRef, lastHdrHintRef, lastProxyUrlRef, lastStartSecondsRef, library, libraryRef,
    linkRefreshRef, liveSkipStampRef, logLoadEvent, nextUpTimingRef, notifyNewLoad, playRequestRef,
    positionOwnedRef, selectedMeta, setActiveScoringMeta, setActiveStreamUrl, setActiveTarget,
    setCurrentStream, setLinkRefresh, setPendingResume, setSkipDetectSettledTick, skipChainSeqRef,
    skipCourRef, skipDetectSettledSeqRef, skipModesRef, watchedAtStartRef, wtJoinLoadRef,
    wtPendingStageRef, wtPlacedRef, wtStreamRef,
  } = ctx;
  // The same play is already re-reading its old link (a second click on
  // the row while every addon is asked again): let that one finish. Any
  // other play goes on and supersedes it below.
  if (repeatsLinkRefresh(linkRefreshRef.current, target.id, requested)) {
    console.info("[playback] this play is already refreshing its link - ignoring the repeat");
    return;
  }
  const playRequest = ++playRequestRef.current;
  clearLinkRefresh();
  // Reassigned once, below, when the url is too old to trust.
  let stream = requested;
  // What the party was told is playing, and what this play tells it instead.
  let wtStreamBefore: typeof wtStreamRef.current | null = null;
  let wtStreamNow: typeof wtStreamRef.current | null = null;
  try {
    if (!stream.url && !stream.info_hash) return;
    // Live TV (and trailer) carve-out, computed from `target`
    // (isLivePlayback derives from activeTarget, which isn't set yet
    // mid-load). A live channel has no byte-range CDN edge to preheat and
    // no useful scrubber thumbnails, and both open an EXTRA upstream
    // connection - wasteful, and costly against a provider's simultaneous-
    // stream cap. A trailer is short and its scrubber is suppressed, so it
    // needs neither preheat nor the thumbnail extractor (which can't
    // range-probe a googlevideo CDN URL reliably).
    const isLiveTarget =
      target.media_type === "tv" ||
      target.id.startsWith("iptv:") ||
      target.id.startsWith("trailer:");
    // User actually engaged with this series → clear the
    // auto-bumped CW-suppression flag (recheck-watched flow).
    // The series can now re-enter CW as normal once the player
    // updates state.timeOffset, with no further suppression.
    const targetSeriesId = target.series_id ?? target.id;
    if (targetSeriesId) clearAutoBumped(targetSeriesId);

    // ── Resume-from-progress prompt ──────────────────────────────
    // Look up the library record for the SERIES root (movies key
    // on `id` directly). When the addon has a saved timeOffset
    // for this exact episode (or movie), and that offset is
    // non-trivial, ask the user whether to resume or start over.
    // Movies / standalone files: target.id IS the library key.
    // Series: state.video_id stores the resume episode and we
    //         only show the prompt when the user is loading that
    //         exact episode - picking a different episode means
    //         "I want to play this one fresh".
    const RESUME_MIN_OFFSET_SECONDS = 60;
    const RESUME_NEAR_END_RATIO     = 0.95;
    let resumeSeconds: number | null = null;
    let resumeDuration: number | null = null;
    const libRow = library.find((i) => i.id === targetSeriesId);
    // A party member (or a host who inherited a room they were not in) opening the party's own stream skips the
    // "Resume where you left off" prompt entirely and lands at the party's
    // synced position (resyncToRoom fine-tunes on the first decoded frame).
    // It's treated exactly like a forced start, so the resume computation
    // below is skipped. `getPartyStartPosition()` is the extrapolated room
    // position; 0 if not known yet (resyncToRoom corrects post-load).
    const isPartyJoin = joinsParty(target.id);
    const forceStart: number | null =
      opts?.forceStartSeconds ?? (isPartyJoin ? (getPartyStartPosition() ?? 0) : null);
    // A source swap / party-follower-join forces resume at a specific
    // position (below), so skip the resume-prompt computation entirely -
    // leaving resumeSeconds null means the prompt never shows.
    if (libRow && forceStart == null) {
      const st = libRow.state ?? {};
      const off = typeof st.timeOffset === "number" ? st.timeOffset : 0;
      const dur = typeof st.duration === "number" ? st.duration : 0;
      // Series resume only counts when the user is opening the
      // SAME video that was last played; opening a different
      // episode in the same series should start at 0.
      const sameEpisode =
        target.media_type === "movie"
          ? true
          : (typeof st.video_id === "string" && st.video_id === target.id);
      if (sameEpisode && off >= RESUME_MIN_OFFSET_SECONDS) {
        // If the user finished the file (>= 95 % through), don't
        // re-prompt them to "resume" the last 30 seconds - they
        // just want to rewatch from the start.
        if (dur === 0 || off / dur < RESUME_NEAR_END_RATIO) {
          resumeSeconds  = off;
          resumeDuration = dur > 0 ? dur : null;
        }
      }
    }

    // Sentinel value the prompt's Cancel path resolves with. Caller
    // (below) checks the awaited value against this to short-circuit
    // the entire play flow - no resolve_stream, no load_video, no
    // history entry. Esc + outside-click on the modal route here.
    const RESUME_CANCELLED = Symbol("resume-cancelled");
    let resumeAt: number | null | typeof RESUME_CANCELLED = null;
    if (resumeSeconds != null) {
      resumeAt = await new Promise<number | null | typeof RESUME_CANCELLED>((resolve) => {
        setPendingResume({
          resumeSeconds:   resumeSeconds!,
          durationSeconds: resumeDuration,
          title:           target.name,
          episodeTag:      target.episode ?? null,
          onResume:    () => { setPendingResume(null); resolve(resumeSeconds); },
          onStartOver: () => { setPendingResume(null); resolve(null); },
          onCancel:    () => { setPendingResume(null); resolve(RESUME_CANCELLED); },
        });
      });
      if (resumeAt === RESUME_CANCELLED) {
        // User dismissed the prompt - abort cleanly. No notifyNewLoad,
        // no resolve_stream, no MPV load_video. The UI returns to
        // whatever it was showing before the click.
        return;
      }
    }

    // In-player source swap OR party-follower-join: force resume at the
    // chosen position (the resume-prompt computation was skipped above).
    if (forceStart != null) {
      resumeAt = forceStart;
    }

    // ── A url too old to trust ──
    // Checked AFTER the resume prompt, which can sit unanswered. Every
    // place that holds a pick (a Next-Up / end-screen pick made halfway
    // through the previous episode, a detail page's list, this prompt) can
    // hold it across a day in the tray, and an old addon url can serve two
    // files (see streamFreshness.ts). Read the source again and play the
    // SAME source (sameStreamSource: info hash, else addon + filename) at
    // its fresh url; with no match, the old one plays as before.
    if (!isLiveTarget && isStaleStreamUrl(stream, Date.now())) {
      const ageMin = Math.round((Date.now() - (stream.resolved_at_ms ?? 0)) / 60000);
      console.info(`[playback] the picked stream's link is ${ageMin} min old - reading the source again`);
      showAppToast("Refreshing the stream link");
      // Pending until the re-read settles: the row that started it shows
      // it is working, and a repeat click is ignored (top of this call).
      const pending: LinkRefreshPending = { targetId: target.id, key: linkRefreshKey(requested) };
      linkRefreshRef.current = { ...pending, playRequest };
      setLinkRefresh(pending);
      try {
        const r = await invoke<StreamFetchResult>("fetch_streams", {
          // The ref: this callback's deps do not include `addons`.
          addons:    streamQueryAddons(addonsRef.current),
          mediaType: target.media_type,
          id:        target.id,
        });
        if (playRequestRef.current !== playRequest) {
          console.info("[playback] a newer play or an exit superseded the link refresh - standing down");
          return;
        }
        const rows = Array.isArray(r) ? (r as StreamEntry[]) : (r?.streams ?? []);
        const match = pickRefreshedSource(rows, stream, sameStreamSource);
        if (match) {
          stream = match;
        } else {
          console.warn("[playback] the refreshed list no longer has this source - playing the old link");
        }
      } catch (e) {
        if (playRequestRef.current !== playRequest) return;
        console.warn("[playback] link refresh failed - playing the old link", e);
      } finally {
        // Only this play's own entry: a newer play already cleared it, or
        // set its own.
        clearLinkRefresh(playRequest);
      }
    }

    // ── Watch-Together: remember which stream this is (for broadcasting to
    // the party), and if the leader is starting a NEW party stream, arm
    // staging so it holds for the rest of the party once it's playing.
    //
    // Deliberately AFTER the resume-prompt abort above. Arming before it
    // left the flag (and the stream label) set for a stream that was never
    // loaded, so the next reload that bypasses handlePlayStream (EOS
    // Replay, live auto-retry) consumed the stale arming on its first frame
    // and re-staged the entire party at position 0 on the wrong stream.
    // Re-reading the room state here is also strictly more correct: the
    // room may have moved while the prompt was up.
    wtStreamBefore = wtStreamRef.current;
    wtStreamNow = { label: streamLabel(stream), key: streamMatchKey(stream) };
    wtStreamRef.current = wtStreamNow;
    {
      const party = getWatchState();
      // Live TV and trailers are excluded from the party entirely: never
      // stage on them. A trailer is a private side-trip; it must not hijack
      // the room (mirrors the null videoKey in the party bridge's getLocal).
      const isLive =
        target.media_type === "tv" ||
        target.id.startsWith("iptv:") ||
        target.id.startsWith("trailer:");
      // A host mid-reconnect is still the host: the stage goes out when they
      // are back (App's effects).
      const establishingParty =
        !isLive && (party.status === "connected" || party.status === "connecting") &&
        party.isLeader && target.id !== party.roomVideoKey;
      wtPendingStageRef.current = establishingParty;
      setPreparingPartyStage(establishingParty);
      // A join stays one until a frame has used it: the second source of a title
      // whose first never opened is still catching up to the room.
      wtJoinLoadRef.current =
        isPartyJoin || (wtJoinLoadRef.current && activeTargetRef.current?.id === target.id);
      // A join that lands well past where this member had got to themselves. A
      // source swap keeps the answer: it is the same viewing.
      if (opts?.forceStartSeconds == null) {
        const st = libRow?.state ?? {};
        const sameVideo = target.media_type === "movie" || st.video_id === target.id;
        const own = sameVideo && typeof st.timeOffset === "number" ? st.timeOffset : 0;
        wtPlacedRef.current = isPartyJoin && (forceStart ?? 0) > own + 120 ? target.id : null;
      }
    }

    const raw = stream.url ?? `magnet:?xt=urn:btih:${stream.info_hash}`;
    // Reset playback state BEFORE load_video so the loading overlay
    // covers the entire window between user click and first frame.
    // notifyNewLoad ALSO arms the load-timing log; subsequent
    // logLoadEvent calls emit `[load] +Xms` lines so the user can
    // see exactly which phase is slow when a stream hangs at
    // "Loading… N%".
    //
    // Stamped BEFORE notifyNewLoad, not next to the load_video call below.
    // notifyNewLoad closes the position seal, and for as long as it is
    // closed this ref IS the answer to "where is the local player" for the
    // resume paths and the party. Stamping it after the awaited
    // resolve_stream left it describing the PREVIOUS load for that whole
    // window. `resumeAt` is final from the forceStart branch above and
    // nothing between here and load_video touches it.
    lastStartSecondsRef.current = resumeAt ?? null;
    notifyNewLoad();
    const t0resolve = Date.now();
    // Per-playlist Live TV proxy: viaProxy bypasses the local bridge so mpv
    // reaches the origin directly, then load_video applies the proxy as a
    // PER-FILE http-proxy option (auto-scoped to this load).
    const resolved = await invoke<string>("resolve_stream", {
      rawUrl: raw,
      viaProxy: !!opts?.proxyUrl,
    });
    logLoadEvent("resolve_stream returned", {
      dt: Date.now() - t0resolve,
      scheme: resolved.startsWith("https://") ? "https" :
              resolved.startsWith("http://127.0.0.1:") ? "bridge" :
              resolved.startsWith("http://") ? "http" : "other",
    });

    // CDN preheat - fire-and-forget Range: bytes=0-65535 GET to
    // warm the upstream debrid edge before MPV connects. Goal:
    // first byte-range MPV requests hits a hot CDN cache instead
    // of cold-fetching at 2-50 Mbps. Cuts perceived startup lag
    // by 100-500 ms on cold origins. Capped at 2 s - if the
    // preheat doesn't finish in time the worst case is "MPV
    // connects normally" (which it would have anyway). Skip for
    // magnet URLs (no HTTP edge to preheat) and for `http://127.
    // 0.0.1:` bridge URLs (the bridge sits on the loopback).
    if (!isLiveTarget && (resolved.startsWith("https://") || (resolved.startsWith("http://") && !resolved.startsWith("http://127.0.0.1:")))) {
      const preheatStart = Date.now();
      void fetch(resolved, {
        method: "GET",
        headers: { Range: "bytes=0-65535" },
        signal: AbortSignal.timeout(2000),
      })
        .then((r) => {
          logLoadEvent("preheat done", {
            dt: Date.now() - preheatStart,
            status: r.status,
          });
          // Drain the body so the connection can be reused / closed
          // cleanly without leaving an in-flight response object.
          r.body?.cancel().catch(() => {});
        })
        .catch(() => {
          // Preheat is best-effort. CORS / network errors are
          // expected for some hosts and don't surface to the user.
        });
    }

    // HDR-content hint from the stream NAME (addon-supplied labels -
    // "HDR", "DV", "DV+HDR"). Drives the engine's per-load output
    // routing under hdr_mode=passthrough: only HDR-labelled content
    // gets the PQ swapchain path; SDR streams render exactly as
    // passthrough-off. parseStream never throws in practice but the
    // guard keeps a malformed entry from killing playback.
    const contentHdrHint = (() => {
      try { return parseStream(stream).hdr != null; } catch { return false; }
    })();
    lastHdrHintRef.current = contentHdrHint;
    lastProxyUrlRef.current = opts?.proxyUrl ?? null;
    lastAudioUrlRef.current = opts?.audioFileUrl ?? null;

    const t0load = Date.now();
    await invoke("load_video", {
      path:           resolved,
      // resumeAt is null when the user picked "Start over" or the
      // saved offset didn't meet the prompt threshold. mpv treats
      // a missing start_seconds as 0 (play from the beginning).
      startSeconds:   resumeAt ?? null,
      httpProxy:      opts?.proxyUrl ?? null,
      contentHdrHint,
      // External DASH audio for 1080p+ trailers; null for every normal
      // stream (which clears any stale `audio-files` value in the engine).
      audioUrl:       opts?.audioFileUrl ?? null,
    });
    logLoadEvent("load_video returned (MPV accepted loadfile)", {
      dt: Date.now() - t0load,
      resumeAt,
    });
    // Position MPV viewport immediately (offset below the 36 px title bar
    // in windowed mode). At this point MPV's vo hasn't created its
    // child window yet so this is mostly a no-op, but it doesn't hurt
    // and the duration-armed effect catches the real window when it
    // appears. Pass the current fullscreen state explicitly.
    setTimeout(() => {
      invoke("refresh_video", {
        isFullscreen: isFullscreenRef.current,
      }).catch(() => {});
    }, 150);
    // Apply preferred language tracks after MPV has had time to detect
    // the available audio/subtitle streams.
    //
    // Robust anime detection: series episodes key their signals at the
    // SERIES ROOT (id-prefix / genres / cache), and `target.id` is the
    // EPISODE id, so we resolve series_id + feed the library item's
    // genres. Drives both the Japanese-first audio/sub defaults AND the
    // motion-interpolation gate (interp is anime-only), so they stay
    // consistent with the in-player toggle's `isAnime`.
    const animeFlag = activeTargetIsAnime(target, libraryRef.current);
    setTimeout(() => {
      invoke("apply_lang_defaults", { isAnime: animeFlag }).catch(() => {});
      // Re-push the user's subtitle styling so a freshly-loaded
      // file inherits the saved size / colour / position / etc. This
      // re-applies the SAVED sub-pos baseline, which clobbers any
      // control-bar lift PlayerOverlay applied first; the event lets the
      // overlay re-assert the lift right after.
      invoke("apply_subtitle_style")
        .catch(() => {})
        .finally(() => window.dispatchEvent(new Event("aura:subtitle-style-applied")));
      // Loudness normalization is NOT re-applied per load anymore:
      // the `af` property persists across loadfiles, the engine
      // installs the filter at mpv init from the persisted setting,
      // and the toggles (Settings / three-dots menu) handle live
      // changes. The old per-load remove+add raced slow stream
      // opens - the filter sat in the property without rebuilding
      // the already-initialised audio chain until a seek forced it,
      // i.e. "volume is wrong until I seek once".
      const { motionInterpolation, interpolationTscale } = loadAuraSettings();
      // Re-apply the persisted motion-interpolation setting on every
      // load - unlike loudnorm this one IS load-dependent (the
      // anime-only gate means it must flip per title). Issued inside
      // this +1500 ms post-load gate so it never touches libmpv
      // during the loadfile critical section (landmine #3).
      invoke("set_motion_interpolation", {
        enabled: !!motionInterpolation && animeFlag,
        tscale: interpolationTscale ?? "mitchell",
      }).catch(() => {});
      // Hover-thumbnail pre-warm. `extract_thumbnail` lazily spins
      // up a SEPARATE "thumb" libmpv instance (audio=false, vo=null,
      // no observed properties) and loadfiles the URL on the FIRST
      // scrubber hover, so the first ~4 user hovers were spent just
      // warming it. Prime it once here, off the user's path, with
      // the SAME URL the Scrubber later passes as `streamUrl`
      // (== activeStreamUrl == stream.url). Fire-and-forget; runs
      // inside this same +1500 ms post-load gate so it is well
      // clear of the loadfile critical section (landmine #3) and
      // touches a different instance entirely (never the "main"
      // mpv). No-op for magnet streams (no stream.url).
      if (stream.url && !isLiveTarget) {
        void invoke("extract_thumbnail", {
          url: stream.url,
          atSeconds: 1,
        }).catch(() => {});
      }
    }, 1500);

    // ── Anime OP/ED skip windows ──
    // Fire-and-forget AniSkip lookup + payload stamp. The Lua
    // script on MPV's side will react to user-data/aura/skip-
    // windows changes. We always clear the property first so a
    // previously-played anime episode's windows don't leak into a
    // non-anime title's playback.
    //
    // Gate is mal-id resolvability, NOT the upfront `animeFlag`.
    // animeFlag relies on media_type === "anime" / id-prefix /
    // localStorage cache - it returns FALSE on a fresh play of
    // IMDb-id'd anime (e.g. tt0988824 Naruto Shippuden coming from
    // a stremio anime catalog whose meta_type is "series" and id
    // is `tt…`). meta detail from AIOMetadata stamps `mal_id` /
    // `kitsu_id` / `anilist_id` regardless of the surface id, so
    // attempting resolution unconditionally is the reliable path.
    // Anything that doesn't resolve to a mal_id (movies, live-
    // action series) bails cleanly without a network round-trip
    // beyond the meta-detail cache hit.
    // Episode number is parsed from target.id's last segment.
    {
      // Claim this load's token BEFORE the first await. Every stamp below
      // is gated on still owning it, so a chain whose file has already
      // been replaced resolves into a no-op instead of writing the
      // previous episode's OP/ED windows onto the current one.
      skipChainSeqRef.current += 1;
      liveSkipStampRef.current = null;
      setSkipRescan(null);
      // The previous file's theme-match verdicts may still be lingering.
      resetSkipMatch();
      const skipSeq = skipChainSeqRef.current;
      const stale = () => skipChainSeqRef.current !== skipSeq;
      skipCourRef.current = null;
      // The ED end and the media end belong to the FILE, not to the target
      // id. The next-up reset effect is keyed on `activeTarget?.id` on
      // purpose (see its comment), so an EOS Replay, a recovery reload or an
      // in-player source switch all re-run loadfile without clearing them
      // and the previous release's credits position would keep timing the
      // card. The load token is the right lifetime, so clear them here.
      nextUpTimingRef.current = emptyNextUpTiming();
      clearEndingAutoSkipSeek();
      setDetectedMediaEnd(null);
      // A detector still reading the PREVIOUS file must stop now (its
      // ffmpeg is killed and anything it would still publish is dropped).
      // Every load, including a movie or a channel, which run no detector.
      void invoke("skip_detect", { action: { op: "cancel" } }).catch(() => {});
      // A next-episode pre-scan must not compete with the stream about to
      // load (when this IS the pre-scanned episode, the live Detect would
      // preempt it anyway). Exit playback, by contrast, lets it finish.
      void invoke("skip_detect", { action: { op: "prescan_cancel" } }).catch(() => {});
      // This file's detect has settled (it ran to its end, or the chain
      // exited without one): the next-episode pre-scan waits for it
      // (nextPrescan.ts), so it never shares the link with this file's
      // own HEAD / TAIL read. A stale chain never marks.
      let finishEntered = false;
      const markDetectSettled = (): void => {
        if (stale()) return;
        skipDetectSettledSeqRef.current = skipSeq;
        setSkipDetectSettledTick((n) => n + 1);
      };
      (async () => {
        // Reset first so non-anime / no-data cases don't leave
        // stale windows from the previous load.
        try { await invoke("set_skip_windows", { payload: { windows: [] } }); } catch {}

        // Skip windows are a SERIES concept (anime via AniSkip +
        // chapters; live-action via chapters / the positional
        // heuristic). Movies and live-TV have no OP/ED structure.
        // IntroDB also serves movie outro / post-credits rows, but Aura
        // has no movie ED slot (Next-Up and the ED trigger are episode
        // concepts), so movies are deliberately not queried.
        const mtLower = (target.media_type ?? "").toLowerCase();
        // Live TV has no duration and a trailer needs no end card: nothing
        // to do. A MOVIE gets no windows either, but it still reads the
        // media end (the probe-only detect below), or a movie whose
        // container runs past its media never reaches the end card.
        if (mtLower === "channel" || mtLower === "channels" || mtLower === "tv" || mtLower === "trailer") {
          return;
        }
        const isMovie = mtLower === "movie";

        // Settings → per-kind mode. HOISTED above the MAL cascade
        // (was below it) so (a) the chapter path is reachable for
        // live-action, which never resolves a MAL id, and (b) an
        // all-off config short-circuits before any network round
        // trip (the old order paid the MAL/Jikan cascade first).
        let settings: BackendSettingsLite | null = null;
        try { settings = await invoke<BackendSettingsLite>("get_settings"); } catch {}
        const normalizeMode = (raw: string | undefined, fallback: "off" | "prompt" | "auto"): "off" | "prompt" | "auto" =>
          raw === "off" || raw === "prompt" || raw === "auto" ? raw : fallback;
        const opMode    = normalizeMode(settings?.skip_op_mode,    "auto");
        const edMode    = normalizeMode(settings?.skip_ed_mode,    "prompt");
        const recapMode = normalizeMode(settings?.skip_recap_mode, "prompt");
        const treatMixed = settings?.skip_treat_mixed_op_as_op ?? true;
        // The Next-Up card is on (a lead time above 0). It times itself
        // from the ENDING (nextUpGate.ts), so while it is on, endings and
        // previews are gathered even with Endings set to Off (`gatherFor`
        // below); the payload still honours Off. Read here, from the
        // chain's own settings read, because the React state lives below
        // this callback.
        const nextUpOn = (settings?.next_up_lead_seconds ?? 45) > 0;
        // Every kind off with the card off too: no lookups and no
        // windows, but the probe-only detect still runs
        // (finishWithChapters with `probeOnly`, below): the end-of-stream
        // detectors need the media end whatever the skip modes say, or a
        // container that runs past its media misses the end card for
        // exactly these users.
        const allModesOff = opMode === "off" && edMode === "off" && recapMode === "off";
        if (allModesOff && !isMovie) {
          console.info(`[auraskip] skip - all modes off; ${nextUpOn
            ? "gathering endings for the Next-Up card only" : "reading the media end only"}`);
        }
        // The file's duration, the moment mpv reports it. Watched from HERE
        // (not from the chapter poll) so the detector can start as soon as
        // the MAL id and the duration are both known, instead of after the
        // AniSkip / PublicMetaDB / IntroDB fetches and the first 600 ms
        // poll tick. Bounded and self-cleaning (see watchLoadDuration).
        const LATE_DURATION_WAIT_MS = 90_000;
        const loadDuration = watchLoadDuration(() => durationRef.current, stale, LATE_DURATION_WAIT_MS);
        // Modes are read through a REF, not captured. This chain now spans
        // the whole chapter poll (and the layered detector after it), and
        // the AniSkip menu's mode pills are reachable that entire time. A
        // snapshot meant `restampSkipModes` applied the user's change to
        // the cached payload and the chain's own stamp then silently
        // reverted it. Both writers read the same ref, so the last write
        // wins with the CURRENT settings either way.
        skipModesRef.current = { op: opMode, ed: edMode, recap: recapMode };
        // `preview` is hard-coded inside skipModeForKind (prompt, or off
        // when the ED mode is off); the re-stamp effect uses the same one.
        const modeFor = (kind: string): SkipMode =>
          skipModeForKind(kind, skipModesRef.current);
        // What to GATHER (fetch, derive, detect), as opposed to what to
        // publish: the user's mode, except that an ending or preview on
        // Off is still gathered while the Next-Up card is on, because the
        // card rises as the ending starts and its banner reads the
        // preview. Publishing stays on `modeFor` (applySkipModes, the
        // payload's own compose in `stamp`), so an Off ending is never
        // prompted, skipped, drawn or listed. Never used for `auto`.
        const gatherFor = (kind: string): SkipMode => {
          const m = modeFor(kind);
          if (m !== "off" || !nextUpOn) return m;
          const g = skipKindGroup(kind);
          return g === "ed" || g === "preview" ? "prompt" : "off";
        };
        // The ending is gathered for the card alone (its mode is Off).
        const edCardOnly = (): boolean => modeFor("ed") === "off";
        // Whether the detector reads the ending. For the card alone, only
        // on a file of at least CARD_ONLY_ED_MIN_DURATION_S (see there).
        const wantEdFor = (duration: number): boolean =>
          modeFor("ed") !== "off"
          || (gatherFor("ed") !== "off" && duration >= CARD_ONLY_ED_MIN_DURATION_S);

        // Tail used by EVERY exit below: merge the crowd / authored windows
        // (AniSkip, IntroDB, PublicMetaDB; empty for a miss) with the
        // file's chapters, run the layered detector (skip_detect), and own
        // every stamp of the load. This is what extends skip from
        // anime-only to any series.
        const finishWithChapters = async (
          /** The crowd / authored windows; may still be in flight (the
           *  chapter poll runs beside those fetches, see
           *  mergeChapterSkipWindows). */
          preparedIn: PreparedWindow[] | Promise<PreparedWindow[]>,
          opts: {
            streamUrl: string | null;
            /** The title is anime (drives the detector's "no MAL id"
             *  counter and nothing else). */
            isAnime: boolean;
            /** Set on the anime path only: the cour's MAL id. With it the
             *  detector runs on EVERY episode (Layer 1, the AnimeThemes
             *  match), not only when another source left a gap, so its
             *  3 s conflict drop can remove a wrong crowd window. */
            malId?: number | null;
            /** Where the MAL id came from, for the detector's log. */
            malSource?: string | null;
            episodeNum?: number | null;
            treatMixed?: boolean;
            /** A movie, or every skip mode off with the Next-Up card off
             *  too: no chapter poll and no window, only the probe-only
             *  detect for the media end. */
            probeOnly?: boolean;
          },
        ): Promise<void> => {
          finishEntered = true;
          // Declared outside the try so the finally below can tell when
          // this file's detect has settled.
          let detectRun: Promise<void> | null = null;
          // A "Scan again" (rescan below) is running: it marks the detect
          // settled itself when it ends.
          let rescanBusy = false;
          // A duration mpv reports only AFTER the chapter poll gave up (a
          // slow debrid open can outlast its ~6 s) still starts the
          // detector: `loadDuration` is the chain's one watch of the
          // playback-update events, registered when the chain started, so
          // a value landing at any point of this load is kept. Bounded by
          // LATE_DURATION_WAIT_MS and self-cleaning.
          try {
            // Theme songs for this cour, fetched at most once per load and
            // only for anime (`opts.malId` is set on the anime path only,
            // so live action never pays for it). It rides the cached
            // /anime/{id}/full the ratings aggregator already fetches, so
            // it is usually free. This runs on the async chain, never on
            // the mpv engine thread.
            let themes: AnimeThemes | null = null;
            let themesFetched = false;
            const ensureThemes = async (): Promise<AnimeThemes | null> => {
              if (themesFetched) return themes;
              themesFetched = true;
              if (!opts.malId) return null;
              try {
                themes = await invoke<AnimeThemes | null>(
                  "fetch_anime_themes", { malId: opts.malId },
                );
              } catch {
                themes = null;
              }
              return themes;
            };
            const nameSongs = async (
              windows: PreparedWindow[],
            ): Promise<PreparedWindow[]> => {
              if (!opts.malId) return windows;
              return stampThemeSongs(
                windows, await ensureThemes(), opts.episodeNum ?? null,
              );
            };
            // Warm it NOW, concurrently with the chapter poll: the first
            // stamp awaits it, and that stamp is what arms auto-skip.
            void ensureThemes();

            // ── State for this load ──
            // `base` is the crowd / authored / chapter list (null until the
            // chapter poll settles); `det` holds the detector's current
            // windows and media end. Every stamp is computed from both, so
            // a detector refinement replaces its own window instead of
            // stacking a second one, and a window Layer 1 dropped is not
            // lost for good if Layer 1 changes its mind.
            let base: PreparedWindow[] | null = null;
            const det: {
              op: PreparedWindow | null;
              ed: PreparedWindow | null;
              mediaEnd: number | null;
              /** The media end as measured (TAIL EOF, else the probe's
               *  DURATION tag), for the Next-Up banner's tail length. */
              mediaEndMeasured: number | null;
            } = { op: null, ed: null, mediaEnd: null, mediaEndMeasured: null };
            // The last stamped list BEFORE skip modes, for the Next-Up
            // gate: the card's timing must not change with whether the
            // ending is set to skip (an ending on Off is not stamped).
            let composed: PreparedWindow[] = [];
            let lastTiming = "";
            // What Layer 1 concluded per kind, from the detector's
            // snapshots. "pending" from the start of the load for every
            // kind the detector will decide (set below, once it is known
            // whether it runs): crowd windows of that kind only prompt
            // until it settles (composeSkipWindows).
            let layer1: Layer1Status = { op: "off", ed: "off" };
            // The Next-Up gate's inputs: a TRUSTED ending's end (Layer 1
            // only; never a crowd, chapter or Layer 3 window), the media
            // end, the ending whose START raises the card (best level
            // first, `nextUpEnding`) and the preview window. Announced
            // after every stamp, only when they changed. The trusted end
            // rule (a Transition-only or partially Over match's end
            // counts) is `trustedEndingEnd`, shared with the e2e harness.
            const announceTiming = (): void => {
              const timing: NextUpTiming = {
                trustedEdEnd: trustedEndingEnd(composed, det.ed),
                mediaEnd: det.mediaEnd,
                mediaEndMeasured: det.mediaEndMeasured,
                ...nextUpEnding(composed),
              };
              const key = JSON.stringify(timing);
              if (key === lastTiming) return;
              lastTiming = key;
              // The card's inputs, logged because an ending gathered for
              // the card alone (Endings Off) never shows in the stamp line.
              const fmt = (v: number | null) => (v == null ? "-" : v.toFixed(1));
              const elected = composed.find((w) => skipKindGroup(w.type) === "ed"
                && w.start === timing.edStart && w.end === timing.edEnd);
              const span = (a: number | null, b: number | null) =>
                (a == null && b == null ? "none" : `${fmt(a)}-${fmt(b)}`);
              console.info(
                `[next-up] timing: ending ${span(timing.edStart, timing.edEnd)}`
                + (elected ? ` ${elected.source} [${elected.basis ?? "?"}: ${skipConfidence(elected)}]` : "")
                + ` | trusted end ${fmt(timing.trustedEdEnd)}`
                + ` | preview ${span(timing.previewStart, timing.previewEnd)}`
                + ` | media end ${fmt(timing.mediaEnd)}, measured ${fmt(timing.mediaEndMeasured)}`,
              );
              window.dispatchEvent(new CustomEvent<NextUpTiming>("aura:next-up-timing", {
                detail: timing,
              }));
            };
            // THE stamp. Serialised, so two detector updates landing
            // together cannot interleave their writes, and gated on the
            // load token: the one thing this chain must never do is stamp
            // the previous episode's windows onto the current file. Modes
            // are re-applied HERE (through the ref), so a mode change made
            // while the chain was running lands instead of being reverted.
            //
            // Nothing is stamped before the chapter poll settles. A
            // pre-merge stamp was once live for the seconds the poll takes,
            // long enough to auto-seek against a window a higher-trust
            // source was about to discard (Hell's Paradise S02E06: AniSkip's
            // op 0-158 s yanked the user past a 59 s cold open).
            let stampQueue: Promise<void> = Promise.resolve();
            const stamp = (note: string): Promise<void> => {
              stampQueue = stampQueue.then(async () => {
                if (stale() || base == null) return;
                // Every rule that weighs one source against another lives
                // in composeSkipWindows (shared with the e2e harness):
                // Layer 3 only for a kind nothing else supplied, crowd
                // rows held while Layer 1 decides or after it found the
                // theme elsewhere, a lone live-action crowd opening held,
                // the Layer 1 conflict drop, one opening, no ending over
                // the opening, then the media end clamp.
                const input = {
                  base,
                  detected: [det.op, det.ed].filter((w): w is PreparedWindow => w != null),
                  mediaEnd: det.mediaEnd,
                  layer1,
                  hasMal: opts.malId != null,
                };
                // Everything gathered, for the Next-Up card (`composed`).
                const full = composeSkipWindows(input);
                // The PAYLOAD is composed from what the user's modes show
                // only. Not `full` with the Off kinds filtered out after:
                // an ending gathered for the card alone would still take
                // part in the cross-kind rule ("no ending over the
                // opening"), and a Layer 1 ending outranks an opening
                // there, so it could cost the user the opening they skip.
                // With every gathered kind shown (the usual case) the two
                // are the same compose.
                // Left out up front: an Off ending or preview while the
                // card is on (gathered for the card, or turned Off
                // mid-episode: the result is then what a load with Endings
                // Off gives). Any other kind the user switched off (an
                // opening or recap turned Off mid-episode) is composed and
                // then dropped by applySkipModes, exactly as before: it
                // still counts as the file's evidence there (a matched
                // opening corroborates a recap).
                const shown = (w: PreparedWindow): boolean =>
                  modeFor(w.type) !== "off" || gatherFor(w.type) === "off";
                const deduped = input.base.every(shown) && input.detected.every(shown)
                  ? full
                  : composeSkipWindows({
                    ...input,
                    base: input.base.filter(shown),
                    detected: input.detected.filter(shown),
                  });
                const windows = await nameSongs(applySkipModes(deduped.kept, modeFor));
                // AniSkip rows a Layer 1 window replaced: shown in the AuraSkip
                // menu for voting only. They travel in `superseded`, which the
                // Lua script and the SkipController never read, so they can
                // never seek or prompt.
                const superseded = deduped.superseded
                  .filter((w) => modeFor(w.type) !== "off")
                  .map((w) => ({ ...w, auto: false }));
                if (stale()) return;
                try {
                  await invoke("set_skip_windows", { payload: { windows, superseded } });
                } catch (err) {
                  console.warn(`[auraskip] stamp failed (${note}): ${String(err)}`);
                  return;
                }
                // A new load during the await has reset the Next-Up timing:
                // announcing now would time ITS card by this file's ending.
                if (stale()) return;
                composed = full.kept;
                // Report what is now STAMPED, not what was handed in: dedupe
                // can drop the very window the note is announcing.
                console.info(
                  `[auraskip] ${note} | now: ` + (windows.length === 0
                    ? "no windows"
                    : windows.map((w) =>
                        `${w.type} ${Math.round(w.start)}-${Math.round(w.end)}s `
                        + `${w.source}${w.auto ? " auto" : " prompt"}${w.hold ? ` (${w.hold})` : ""}`
                        + `${w.basis ? ` [${w.basis}: ${skipConfidence(w)}]` : ""}`).join(", "))
                  + (layer1.op !== "off" || layer1.ed !== "off"
                    ? ` | theme match op ${layer1.op}, ed ${layer1.ed}`
                      + `${layer1.ed !== "off" && edCardOnly() && nextUpOn ? " (next-up only)" : ""}` : ""),
                );
                announceTiming();
              });
              return stampQueue;
            };
            // A mid-play skip-mode change re-stamps through this chain's
            // queue (restampSkipModes): a read-modify-write of the payload
            // beside it could write back a list the chain had already
            // replaced (a Layer 1 window lost, a withdrawn early window
            // or a released hold back). Kept until the next load or exit:
            // after the chain ends, `base` and `det` are final, and a
            // stale chain's stamp is a no-op.
            if (!stale()) liveSkipStampRef.current = stamp;

            // ── The layered detector (Rust skipdetect/) ──
            // Probe, then ONE sequential HEAD pass (0-600 s), then TAIL (the
            // last 480 s of media), one detector ffmpeg at a time, all off
            // the engine thread. Layer 1 (AnimeThemes theme match, high
            // trust) publishes an OP the moment it is accepted, usually
            // while HEAD is still decoding; Layer 3 (loudness continuity)
            // is prompt-only. A per-file result cache makes a repeat play
            // instant. Gated by the autoSkipDetect setting (default on).
            const url = opts.streamUrl;
            const autoDetect = loadAuraSettings().autoSkipDetect !== false;
            // Layer 1 decides a kind on this load when the cour's MAL id is
            // known, detection is on, there is a stream and the kind is
            // gathered (the same conditions runDetect asks it under; an
            // ending on Off is still gathered for the Next-Up card, so its
            // crowd rows are held for the card the same way). The hold
            // this sets is released when the detect settles the kind or
            // ends without deciding it (below, and at the chain's end); an
            // ending not asked for after all (a file under 19 minutes, see
            // wantEdFor) comes back not_requested, which releases it.
            if (opts.malId != null && autoDetect && url && !opts.probeOnly) {
              layer1 = {
                op: gatherFor("op") !== "off" ? "pending" : "off",
                ed: gatherFor("ed") !== "off" ? "pending" : "off",
              };
            }
            const releaseLayer1 = (why: string): void => {
              if (layer1.op !== "pending" && layer1.ed !== "pending") return;
              layer1 = releasePendingLayer1(layer1);
              void stamp(`theme match released (${why})`);
            };
            const toWindow = (
              kind: "op" | "ed",
              w: SkipDetectWindow,
              fromCache: boolean,
            ): PreparedWindow => ({
              type: kind,
              start: w.start,
              end: w.end,
              // A Layer 1 match that is not auto-eligible (an opening whose
              // theme overlaps the scene) keeps its location trust but is
              // stamped under a prompt-only source, so the mid-play
              // re-stamp cannot re-arm it either.
              // A Transition-only ending is stamped under its own source:
              // its start is the song's (see LAYER1_TRANSITION_SOURCE).
              source: w.source === LAYER1_SOURCE
                ? (w.transition ? LAYER1_TRANSITION_SOURCE
                  : w.auto_eligible ? LAYER1_SOURCE : LAYER1_PROMPT_SOURCE)
                : w.source === CONTINUITY_SOURCE ? CONTINUITY_SOURCE : w.source,
              auto: modeFor(kind) === "auto",
              // Read by the confidence basis only (a cached result is a
              // final one; Rust also marks it).
              ...(w.source === LAYER1_SOURCE ? { edges_final: w.refined === true || fromCache } : {}),
            });
            const applySnapshot = (s: SkipDetectSnapshot, note: string): void => {
              if (stale()) return;
              det.op = s.op ? toWindow("op", s.op, s.from_cache) : null;
              det.ed = s.ed ? toWindow("ed", s.ed, s.from_cache) : null;
              layer1 = {
                op: layer1StateFrom(s.op_l1, layer1.op),
                ed: layer1StateFrom(s.ed_l1, layer1.ed),
                opRegion: s.op_region ?? layer1.opRegion ?? null,
                edRegion: s.ed_region ?? layer1.edRegion ?? null,
              };
              if (s.media_end != null && Number.isFinite(s.media_end) && s.media_end > 0) {
                det.mediaEnd = s.media_end;
              }
              // The end-of-stream detectors take the value read at TAIL EOF,
              // else the probe's mapped-track DURATION tag; never the
              // container duration (a container can run ~29 s past its
              // media, and keep-open then stops outside the EOS tail).
              if (s.media_end_final && s.media_end != null) {
                setDetectedMediaEnd(s.media_end);
                det.mediaEndMeasured = s.media_end;
              } else if (s.media_end_probe != null) {
                setDetectedMediaEnd(s.media_end_probe);
                det.mediaEndMeasured = s.media_end_probe;
              }
              // A swap (the other kind's song in a kind's place) leaves the
              // kind informative for its OWN themes, but the readout found
              // a song there.
              const shown = (w: SkipDetectWindow | null | undefined, l1: string | null | undefined) =>
                (w?.source === LAYER1_SWAP_SOURCE ? "matched" : l1);
              skipMatchVerdicts(s.generation, shown(s.op, s.op_l1), shown(s.ed, s.ed_l1));
              void stamp(note);
            };
            // Every exit of a detect releases a kind it left undecided (no
            // ffmpeg, a failed cancel, a superseded or failed detect): a
            // crowd window must never stay held for the rest of the load.
            // The last detect's arguments, for the AuraSkip menu's "Scan
            // again" (src/skipRescan.ts): only a detect that looks for a
            // kind with the cour's MAL id is worth re-running.
            let lastDetect: [number, boolean, boolean, boolean] | null = null;
            // Each runDetect takes a number; only the newest releases the
            // Layer 1 hold when it ends, so a detect a "Scan again" replaced
            // cannot release the hold the new scan set.
            let detectToken = 0;
            let detectsRunning = 0;
            // Detects numbered at or below this were cut short by a "Scan
            // again": one still on its way to Rust (an ffmpeg check, its own
            // cancel) stands down instead of running a whole detect that the
            // rescan would wait for and then throw away.
            let abandonedToken = 0;
            const rescan = async (): Promise<boolean> => {
              const args = lastDetect;
              if (stale() || !args || !url || rescanBusy) return false;
              rescanBusy = true;
              // The next-episode pre-scan waits for this load's detect to
              // settle: it is running again now.
              skipDetectSettledSeqRef.current = null;
              try {
                return await rescanInner(args);
              } finally {
                rescanBusy = false;
                markDetectSettled();
              }
            };
            const rescanInner = async (args: [number, boolean, boolean, boolean]): Promise<boolean> => {
              // Stop a detect still running for this load first and let it
              // end, so its reply and release land before the forget (Rust
              // also refuses its late result write for the forgotten key).
              const previous = detectRun;
              const cutShort = detectsRunning > 0;
              if (previous && cutShort) {
                abandonedToken = detectToken;
                await invoke("skip_detect", { action: { op: "cancel" } }).catch(() => {});
                await previous.catch(() => {});
              }
              if (stale() || !url) return false;
              try {
                await invoke("skip_detect", {
                  action: {
                    op: "forget", stremio_id: target.id, release: stream.filename ?? null,
                    url, duration: args[0],
                  },
                });
              } catch (e) {
                console.warn(`[skipdetect] forget failed: ${String(e)}`);
                // The detect this cut short runs again, as it was.
                if (cutShort && !stale()) {
                  detectRun = runDetect(...args);
                  await detectRun;
                }
                return false;
              }
              if (stale()) return false;
              // The stored windows go now; the fresh match publishes its own.
              // Crowd rows of a kind it decides are held meanwhile, exactly
              // as at the start of a load.
              det.op = null;
              det.ed = null;
              layer1 = {
                ...layer1,
                op: args[1] && gatherFor("op") !== "off" ? "pending" : layer1.op,
                ed: args[2] && gatherFor("ed") !== "off" ? "pending" : layer1.ed,
              };
              await stamp("scan again: the stored theme match was forgotten");
              if (stale()) return false;
              console.info(`[skipdetect] scan again ${target.media_type ?? "?"}/${target.id}`);
              detectRun = runDetect(...args);
              await detectRun;
              return !stale();
            };
            const runDetect = async (
              duration: number, wantOpIn: boolean, wantEdIn: boolean,
              /** The ending is read for the Next-Up card alone (its mode
               *  is Off): never a reason to download ffmpeg. */
              edCardOnlyIn: boolean,
            ): Promise<void> => {
              const token = ++detectToken;
              if (opts.malId != null && autoDetect && (wantOpIn || wantEdIn) && !stale()) {
                lastDetect = [duration, wantOpIn, wantEdIn, edCardOnlyIn];
                setSkipRescan(rescan);
              }
              detectsRunning += 1;
              try {
                await runDetectInner(duration, wantOpIn, wantEdIn, edCardOnlyIn, token);
              } finally {
                detectsRunning -= 1;
                // A detect a "Scan again" cut short keeps the hold: the rescan
                // holds the same kinds for its own detect, and releasing here
                // would publish a crowd window as automatic until it does.
                if (!stale() && token === detectToken && token > abandonedToken) releaseLayer1("detect ended");
              }
            };
            const runDetectInner = async (
              duration: number, wantOpIn: boolean, wantEdIn: boolean, edCardOnlyIn: boolean,
              token: number,
            ): Promise<void> => {
              if (!url || !(duration > 0)) return;
              const dropped = (): boolean => stale() || token <= abandonedToken;
              // With detection switched off, or no kind left to detect, the
              // detect still runs PROBE-ONLY: one bounded ffmpeg probe (no
              // HEAD, no TAIL) for the mapped track's DURATION tag, which the
              // end-of-stream detectors need when the container runs past the
              // media (otherwise auto-advance stops on the last frame). It
              // never downloads ffmpeg for that.
              const wantOp = autoDetect && wantOpIn;
              const wantEd = autoDetect && wantEdIn;
              const probeOnly = !wantOp && !wantEd;
              const present = await runtimeDepPresent("ffmpeg.exe").catch(() => false);
              if (stale()) return;
              // An ending read for the Next-Up card alone is no reason to
              // download ffmpeg or announce "skip detection" to a user who
              // switched those skips off: like the probe, it runs only
              // with ffmpeg already there.
              const forCardOnly = !wantOp && wantEd && edCardOnlyIn;
              if (probeOnly || forCardOnly) {
                if (!present) return;
              } else {
                // ffmpeg is an on-demand dep: ensure it ONCE (a one-time
                // ~97 MB download with a toast) before the detector runs, or
                // it would no-op for anyone who never fetched ffmpeg. Ensured,
                // not just checked for, so a bumped pin reaches everyone.
                const toast = (message: string) => window.dispatchEvent(
                  new CustomEvent("aura:player-toast", { detail: { message } }),
                );
                if (!present) toast("Setting up automatic skip detection (one-time FFmpeg download)");
                let announced = !present;
                try {
                  await ensureRuntimeDepOnce("ffmpeg.exe", () => {
                    if (announced) return;
                    announced = true;
                    toast("Updating FFmpeg for automatic skip detection");
                  });
                } catch {
                  // Couldn't fetch it: skip_detect reports "unavailable".
                  // Say so, since the setup toast above promised it: with
                  // no ffmpeg there is no theme match, no cross-check of
                  // crowd timings, no guess and no media-end read. Not
                  // remembered (ensureRuntimeDepOnce retries), so this
                  // can repeat once per episode while the problem lasts,
                  // which "for this episode" keeps true.
                  if (!present && !stale()) {
                    toast("Couldn't download FFmpeg, so automatic skip detection is off for this episode");
                  }
                }
                if (stale()) return;
              }
              // Which generation is ours: a Cancel answers with the current
              // generation G and our Detect becomes G + 1. Intermediate
              // events are applied only for exactly that generation; the
              // Detect reply itself is authoritative either way (unless
              // superseded), so a raced generation only costs the early
              // publishes, never correctness.
              let expected = -1;
              try {
                const c = await invoke<SkipDetectReply>("skip_detect", { action: { op: "cancel" } });
                if (c.result === "cancelled") expected = c.generation + 1;
              } catch (e) {
                console.warn(`[skipdetect] cancel failed: ${String(e)}`);
                return;
              }
              if (dropped()) return;
              // The theme match's live readout (skipMatchProgress.ts): not for
              // probe-only runs, nor for an ending read only for the card.
              beginSkipMatch(expected, { op: wantOp, ed: wantEd && !edCardOnlyIn });
              const unlisten = await listen<SkipDetectSnapshot>("skipdetect-update", (ev) => {
                if (ev.payload?.generation !== expected) return;
                applySnapshot(ev.payload, "skip_detect update");
              });
              const unlistenProgress = await listen<SkipDetectProgress>("skipdetect-progress", (ev) => {
                if (ev.payload?.generation !== expected || stale()) return;
                skipMatchProgress(ev.payload);
              });
              try {
                if (dropped()) return;
                console.info(
                  `[skipdetect] detect ${target.media_type ?? "?"}/${target.id} `
                  + `op=${wantOp} ed=${wantEd}${wantEd && edCardOnlyIn ? " (next-up only)" : ""}`
                  + `${probeOnly ? " (probe only: media end for end of stream)" : ""} `
                  + `mal=${opts.malId ?? "none"}`
                  + `${opts.malSource ? ` (${opts.malSource})` : ""} dur=${duration.toFixed(1)}`,
                );
                const reply = await invoke<SkipDetectReply>("skip_detect", {
                  action: {
                    op: "detect",
                    url,
                    stremio_id: target.id,
                    media_type: target.media_type ?? null,
                    addon: stream.addon_name || null,
                    release: stream.filename ?? null,
                    duration,
                    mal_id: opts.malId ?? null,
                    mal_source: opts.malSource ?? null,
                    mal_episode: opts.episodeNum != null && Number.isFinite(opts.episodeNum)
                      ? opts.episodeNum : null,
                    anime: opts.isAnime,
                    // Not `op` / `ed`: the action is tagged `op`.
                    detect_op: wantOp,
                    detect_ed: wantEd,
                  },
                });
                if (reply.result !== "detected" || reply.superseded) return;
                const s = reply.snapshot;
                console.info(
                  `[skipdetect] ${s.state}${s.from_cache ? " (cached)" : ""}: `
                  + `op ${s.op ? `${s.op.start.toFixed(2)}-${s.op.end.toFixed(2)} ${s.op.source}` : `none (${s.op_note ?? "-"})`}, `
                  + `ed ${s.ed ? `${s.ed.start.toFixed(2)}-${s.ed.end.toFixed(2)} ${s.ed.source}` : `none (${s.ed_note ?? "-"})`}, `
                  + `media end ${s.media_end != null ? s.media_end.toFixed(2) : "?"}`
                  + `${s.media_end_final ? "" : " (estimate)"}`,
                );
                applySnapshot(s, "skip_detect final");
              } catch (e) {
                console.warn(`[skipdetect] detect failed: ${String(e)}`);
              } finally {
                unlisten();
                unlistenProgress();
                endSkipMatch(expected, stale());
              }
            };

            // Anime with a MAL id: start the detector the moment the
            // duration is known, for every kind the user has not switched
            // off (and the ending for the Next-Up card, `wantEdFor`),
            // regardless of what AniSkip or the chapters supplied. It
            // does not wait for those: nothing is STAMPED before the chapter
            // poll settles (`base`), but the detector's probe and HEAD read
            // start now. The chapter poll's `onDuration` (fed by the same
            // event-sourced duration) stays as a fallback trigger.
            if (opts.malId != null) {
              void loadDuration.then((d) => {
                if (!(d > 0) || stale() || detectRun) return;
                console.info(`[skipdetect] duration ${d.toFixed(1)}s known: starting the detector now`);
                detectRun = runDetect(d, modeFor("op") !== "off", wantEdFor(d), edCardOnly());
              });
            }
            const merge = opts.probeOnly
              ? {
                windows: [] as PreparedWindow[], duration: await loadDuration,
                note: "all skip modes off", crowd: [] as PreparedWindow[], chapters: null,
              }
              : await mergeChapterSkipWindows(
                preparedIn, loadDuration, gatherFor, stale,
                (duration) => {
                  if (opts.malId == null || detectRun) return;
                  detectRun = runDetect(
                    duration, modeFor("op") !== "off", wantEdFor(duration), edCardOnly(),
                  );
                },
              );
            if (!merge || stale()) return;
            base = merge.windows;
            let fileDuration = merge.duration;
            await stamp(merge.note);
            if (stale()) return;
            // mpv had no duration for the whole chapter poll: wait (bounded)
            // for the first playback-update that carries one, then fit the
            // crowd rows to it and start the detector exactly as the poll
            // would have. Not gated on the detector: on the anime path the
            // duration watch above may already have started it (the same
            // late value), and the crowd rows still need fitting then.
            if (!(fileDuration > 0)) {
              const late = await loadDuration;
              if (stale()) return;
              if (late > 0) {
                fileDuration = late;
                console.info(`[skipdetect] container duration ${late.toFixed(1)}s arrived after the chapter poll`);
                // The poll fitted nothing (no duration): fit the crowd rows
                // now (a row timed on another cut is held, one past the end
                // dropped) and re-derive the chapter windows, whose last
                // span and preview region need the real duration.
                if (merge.crowd.length > 0 || (merge.chapters?.length ?? 0) > 0) {
                  const fit = fitCrowdToDuration(merge.crowd, late);
                  for (const n of fit.notes) console.info(`[auraskip] ${n}`);
                  base = windowsFromChapters(fit.windows, merge.chapters, late, gatherFor).windows;
                  await stamp(`crowd rows and chapters fitted to the late duration ${late.toFixed(1)}s`);
                  if (stale()) return;
                }
                if (opts.malId != null && !detectRun) {
                  detectRun = runDetect(late, modeFor("op") !== "off", wantEdFor(late), edCardOnly());
                }
              } else {
                console.info(
                  `[skipdetect] skipped: no container duration within ${LATE_DURATION_WAIT_MS / 1000}s`,
                );
              }
            }

            // ── Gap fill: this series' OTHER episodes, OPENING only ──
            // AniSkip coverage is per-episode and patchy, but an opening
            // does not move much between episodes of one cour. Prompt-only
            // (`aniskip-neighbour` is a guess source) and drawn on the
            // scrubber. The ENDING borrow is retired: it created the phantom
            // 1325-1414 ED inside TYBW 3:10's after-credits scene.
            const hasKind = (g: string) =>
              (base ?? []).some((w) => skipKindGroup(w.type) === g);
            if (
              opts.malId != null && opts.episodeNum != null && Number.isFinite(opts.episodeNum)
              && fileDuration > 0 && !hasKind("op") && modeFor("op") !== "off"
            ) {
              try {
                const profile = await invoke<{
                  found: boolean;
                  windows: { kind: string; start: number; end: number; source: string }[];
                  note: string;
                }>("fetch_neighbour_skip_profile", {
                  malId: opts.malId,
                  episode: opts.episodeNum,
                  duration: fileDuration,
                  treatMixedOpAsOp: opts.treatMixed ?? true,
                });
                if (stale()) return;
                const fill = profile.windows
                  .filter((w) => skipKindGroup(w.kind) === "op" && modeFor(w.kind) !== "off")
                  .map((w): PreparedWindow => ({
                    type: w.kind, start: w.start, end: Math.min(w.end, fileDuration),
                    source: w.source, auto: false,
                  }));
                if (fill.length > 0 && !hasKind("op")) {
                  base = [...(base ?? []), ...fill];
                  await stamp(
                    `neighbour profile: ${fill.map((w) => `${w.type} ${Math.round(w.start)}-${Math.round(w.end)}s`).join(", ")} (${profile.note})`,
                  );
                } else {
                  console.info(`[auraskip] neighbour profile: nothing usable (${profile.note})`);
                }
              } catch (e) {
                console.warn(`[auraskip] neighbour profile failed: ${String(e)}`);
              }
            }
            if (stale()) return;

            // Everything else (live action, or anime with no MAL id): the
            // detector runs only for a kind NOTHING else supplied, and what
            // it finds there is Layer 3 (prompt-only), since Layer 1 needs
            // the cour's MAL id.
            if (opts.malId == null && !detectRun) {
              const wantOp = !hasKind("op") && modeFor("op") !== "off";
              const wantEd = !hasKind("ed") && modeFor("ed") !== "off";
              if ((wantOp || wantEd) && fileDuration > 0) {
                detectRun = runDetect(fileDuration, wantOp, wantEd, false);
              }
            }
            // Nothing to detect (no MAL id with ED off, every kind already
            // supplied, or detection switched off): still read the media
            // end with a probe-only detect, for the end-of-stream
            // detectors. Without a MAL id an ending on Off is not read for
            // the card: it could only be Layer 3, which is Risky and never
            // raises it.
            if (!detectRun && fileDuration > 0) {
              detectRun = runDetect(fileDuration, false, false, false);
            }
            const awaited = detectToken;
            if (detectRun) await detectRun;
            // No detect ever ran for a kind it was holding (no duration).
            // Never while a "Scan again" holds the kinds for its own detect
            // (that detect releases them when it ends).
            if (!stale() && !rescanBusy && detectToken === awaited) releaseLayer1("no detect ran");
          } catch (err) {
            console.warn(`[auraskip] finish/chapter merge failed: ${String(err)}`);
          } finally {
            // Every exit, the early ones included: a detect still running
            // (started from the duration watch) settles when it ends.
            const running = detectRun as Promise<void> | null;
            const settle = (): void => { if (!rescanBusy) markDetectSettled(); };
            if (running) void running.then(settle, settle);
            else settle();
          }
        };

        if (isMovie || (allModesOff && !nextUpOn)) {
          // No lookups and nothing stamped beyond the empty list: only the
          // probe-only detect (runDetect with no kind) for the media end.
          // A movie always takes this path (no OP / ED slot), whatever the
          // skip modes say; so does a series with every kind off while the
          // Next-Up card is off too (with the card on, its ending is still
          // gathered: `gatherFor`).
          if (isMovie) console.info(`[auraskip] movie: no skip windows; reading the media end only`);
          await finishWithChapters([], { streamUrl: stream.url ?? null, isAnime: false, probeOnly: true });
          return;
        }

        // Resolve mal_id via the meta-detail cache. The detail
        // fetch is shared with the buffering-overlay path so it's
        // already warm by the time we get here.
        const seriesId = target.series_id ?? target.id;
        const detail = await getMetaDetailFallback(addons, target.media_type, seriesId);
        // IntroDB is IMDb-keyed, not MAL-keyed, so unlike AniSkip it is not
        // gated to anime: any series episode with an IMDb root asks it.
        // Started HERE so it runs concurrently with the MAL cascade below,
        // and merged into whichever list each exit hands finishWithChapters.
        // Trust ("introdb" vs "introdb-single") is decided in Rust; ranking
        // against every other source is dedupeSkipWindows' job.
        const introDbImdb = introDbImdbRoot(target);
        const introDbPromise: Promise<PreparedWindow[]> = introDbImdb == null
          ? Promise.resolve([])
          : withDeadline(
              fetchIntroDbWindows(introDbImdb, introDbNumberings(target, detail ?? null))
                .then(({ windows }) => windows
                  .filter((w) => gatherFor(w.kind) !== "off")
                  .map((w): PreparedWindow => ({
                    type:   w.kind,
                    start:  w.start,
                    end:    w.end,
                    source: w.source,
                    // Final value comes from applySkipModes at publish,
                    // which keeps "introdb-single" prompt-only.
                    auto:   modeFor(w.kind) === "auto",
                  }))),
              INTRODB_WAIT_MS,
              [],
              () => console.info(`[introdb] no answer within ${INTRODB_WAIT_MS} ms; stamping without it`),
            );
        // Undeduped: the stamp elects over every source at once, and a
        // second provider agreeing with the first is evidence it reads.
        const withIntroDb = async (base: PreparedWindow[]): Promise<PreparedWindow[]> => {
          const idb = await introDbPromise;
          return idb.length === 0 ? base : [...base, ...idb];
        };
        // TMDB id for PublicMetaDB on an anime: the detail's own, else
        // resolved through yuna.moe from whichever anime id the detail
        // has (AIOMetadata's anime `_tmdbId` is unreliable). Shared by the
        // no-MAL branch and the anime gap-fill below.
        const resolveAnimeTmdb = async (): Promise<number | null> => {
          let tmdb: number | null = detail?.tmdb_id ?? null;
          const tmdbSources: ["kitsu" | "anidb" | "anilist", number | null | undefined][] = [
            ["kitsu",   detail?.kitsu_id],
            ["anidb",   detail?.anidb_id],
            ["anilist", (detail as { anilist_id?: number | null } | null)?.anilist_id],
          ];
          for (const [src, sid] of tmdbSources) {
            if (tmdb != null) break;
            if (sid == null) continue;
            try {
              tmdb = await invoke<number | null>(
                "resolve_anime_tmdb_id", { source: src, id: sid },
              );
            } catch { /* best-effort, leave null */ }
          }
          return tmdb;
        };
        // Resolve the COUR-SPECIFIC MAL id (resolveSkipCour, skipCour.ts: the
        // cascade from the addon's per-video pair down to the title search,
        // with its rules for a tt-keyed later season, and the episode list
        // it loads when the user's pick waits for one). The next-episode
        // pre-scan runs the same function, so both name the same cour and the
        // detector's result cache serves this load. The cascade logs; the
        // load's side effects (markAnimeId, skipCourRef) stay below.
        const cour = await resolveSkipCour(target, detail ?? null);
        const { malId, malSource, laterSeasonTt } = cour;
        if (!malId) {
          // Live-action, or anime we couldn't resolve to a MAL id.
          // publicmetadb is the PRIMARY skip source here - keyed by
          // the show's TMDB id + season/episode. It feeds
          // finishWithChapters as `prepared`, so chapters and the
          // skip detector (Layer 3 here) only fill kinds it did not
          // supply. No publicmetadb data → empty list, and the
          // chapter path still runs so chaptered live-action keeps
          // producing windows.
          let laTmdb = detail?.tmdb_id ?? null;
          // A tt-keyed later season of an ANIME lands here when no cour-
          // specific MAL id was found (the series-level ids are skipped on
          // purpose, see laterSeasonTt). It is still an anime: mark it,
          // and resolve its TMDB id the way the anime gap-fill does, so
          // PublicMetaDB can still answer for it.
          const animeIds = !!(detail?.mal_id || detail?.kitsu_id || detail?.anidb_id
            || (detail as { anilist_id?: number | null } | null)?.anilist_id);
          // Also Aura's general anime check: a Cinemeta-only detail often
          // carries no anime ids at all, and the title search that used to
          // mark it from here is skipped for later seasons.
          const isAnime = animeIds || (!!detail && isAnimeMeta({
            media_type: detail.media_type,
            id: detail.id,
            genres: detail.genres,
            original_language: detail.original_language,
            production_countries: detail.production_countries,
          }));
          if (laterSeasonTt && isAnime) markAnimeId(seriesId);
          const laSegs = target.id.split(":");
          // The segment fallback is for IMDb-style episode ids
          // (tt…:S:E). An anime-prefix id (kitsu:N:M, mal:N:M, …)
          // also splits into 3 segments, but segment 1 is a show
          // id, not a season - trust the fallback only when segment
          // 0 is a tt-prefixed IMDb id; otherwise yield NaN so the
          // Number.isFinite guard below cleanly skips publicmetadb.
          const laImdbId = laSegs.length === 3 && /^tt\d/i.test(laSegs[0]);
          const laSeason = Number.isFinite(target.season as number)
            ? (target.season as number)
            : laImdbId ? Number(laSegs[1]) : NaN;
          const laEpisode = Number.isFinite(target.episode_num as number)
            ? (target.episode_num as number)
            : laImdbId ? Number(laSegs[2]) : NaN;
          // In flight while the chapter poll runs (see mergeChapterSkipWindows).
          const pmdbPrepared = (async (): Promise<PreparedWindow[]> => {
            if (laterSeasonTt && isAnime && animeIds && laTmdb == null) laTmdb = await resolveAnimeTmdb();
            let pmdbWindows: PreparedWindow[] = [];
            if (laTmdb != null && Number.isFinite(laSeason) && Number.isFinite(laEpisode)) {
              pmdbWindows = await fetchPublicmetadbWindows(
                laTmdb, "tv", laSeason, laEpisode, gatherFor,
              );
              console.info(
                `[publicmetadb] no mal_id for ${seriesId}: ` +
                `tmdb=${laTmdb} s${laSeason}e${laEpisode} → ${pmdbWindows.length} window(s)`,
              );
            } else {
              console.info(
                `[publicmetadb] no mal_id for ${seriesId}: skipped ` +
                `(tmdb=${laTmdb} season=${laSeason} episode=${laEpisode}); chapter-only`,
              );
            }
            return withIntroDb(pmdbWindows);
          })().catch((e): PreparedWindow[] => {
            console.warn(`[publicmetadb] lookup failed: ${String(e)}`);
            return [];
          });
          await finishWithChapters(pmdbPrepared, {
            streamUrl: stream.url ?? null,
            isAnime,
          });
          return;
        }
        // Mal-id was resolved → this is an anime; mark for future
        // sessions so isAnimeMeta-dependent surfaces (right-click
        // menus, audio-language defaults) classify it correctly
        // before DetailView is ever opened.
        markAnimeId(seriesId);
        // Episode number for AniSkip lookup. AniSkip indexes by
        // MAL anime id + LOCAL episode (1-based within that MAL
        // entry, NOT show-wide absolute). MAL splits multi-cour
        // shows into separate entries - Frieren cour 2 is MAL
        // 59978 with episodes 1-10 LOCAL (= global 29-38).
        // Querying cour 1's MAL id with absolute 37 → 404; cour 2's
        // MAL id with local 9 → correct timings.
        //
        // The malId resolution above already picked the cour-
        // specific entry by parsing the cour-specific show id
        // from target.id, so the matching episode here is
        // VideoEntry's `episode_num` (which is cour-relative for
        // cour-aggregated shows). Falls back to id-derived
        // trailing segment for shows whose VideoEntry lacks the
        // field.
        const idParts = target.id.split(":");
        // Two numbers, never mixed (skipCourEpisodes, skipCour.ts):
        // `seasonEpisodeNum` is the addon's own, within its season, and
        // keys PublicMetaDB; `episodeNum` is LOCAL to the MAL entry and
        // keys AniSkip, skip_ref, the neighbour profile, theme songs and
        // the detector's mal_episode.
        const { idEpisode, seasonEpisodeNum, episodeNum } = cour;
        skipCourRef.current = {
          targetId: target.id,
          malId,
          courEpisode: Number.isFinite(episodeNum) ? episodeNum : null,
          season: Number.isFinite(target.season as number) ? (target.season as number) : null,
          episodeNum: Number.isFinite(seasonEpisodeNum) ? seasonEpisodeNum : null,
          split: cour.splitSeason,
        };
        if (!Number.isFinite(episodeNum)) {
          // Can't index AniSkip without an episode number, but a
          // chaptered file can still yield skip windows.
          // The MAL id still drives the detector's theme match (the episode
          // number only ORDERS themes there, it is never a gate).
          console.info(`[aniskip] couldn't parse episode from ${target.id}; no AniSkip lookup`);
          await finishWithChapters(withIntroDb([]), {
            streamUrl: stream.url ?? null,
            isAnime: true,
            malId,
            malSource: malSource ?? "aniskip",
            episodeNum: null,
            treatMixed,
          });
          return;
        }
        console.info(
          `[aniskip] episode resolution: id-derived=${idEpisode}, ` +
          `cour-relative=${target.episode_num}, using=${episodeNum} ` +
          `(against mal=${malId})`,
        );
        // AniSkip fetch (settings / modeFor / all-off were handled
        // up top). On found → build prepared windows; on
        // not-found / network failure → prepared stays empty and
        // we still fall through to the chapter augment.
        // AniSkip, then PublicMetaDB for a kind it left open, then IntroDB:
        // in flight while finishWithChapters starts the detector and the
        // chapter poll.
        const crowdPrepared = (async (): Promise<PreparedWindow[]> => {
          let prepared: PreparedWindow[] = [];
          try {
            const cacheKey = `${malId}:${episodeNum}:${treatMixed ? 1 : 0}`;
            let result = aniskipCache.get(cacheKey);
            // Cached before rows carried the submitter's episode length:
            // refetch, or the other-cut check could never run on it.
            if (result && result.windows.some((w) => w.episode_length === undefined)) result = undefined;
            if (!result) {
              result = await invoke<AniSkipResult>(
                "fetch_skip_windows",
                {
                  malId,
                  episode: episodeNum,
                  episodeLength: 0,
                  treatMixedOpAsOp: treatMixed,
                },
              );
              // Cache only successful resolutions: not-found can flip
              // to found after community contribution lands.
              if (result.found && result.windows.length > 0) {
                aniskipCache.set(cacheKey, result);
              }
            } else {
              console.info(`[aniskip] cache hit mal=${malId} ep=${episodeNum}`);
            }
            if (result.found && result.windows.length > 0) {
              prepared = result.windows
                .filter((w) => gatherFor(w.kind) !== "off")
                .map((w) => ({
                  type:    w.kind,
                  start:   w.start,
                  end:     w.end,
                  source:  w.source,
                  auto:    modeFor(w.kind) === "auto",
                  skip_id: w.skip_id ?? null,
                  skip_ref: `${malId}:${episodeNum}`,
                  episode_length: w.episode_length ?? 0,
                }));
            }
          } catch (err) {
            // AniSkip network/parse failure is non-fatal: chapter +
            // heuristic windows still run via finishWithChapters.
            console.warn(`[aniskip] lookup failed: ${String(err)}`);
          }
          // publicmetadb anime fallback: best-effort SECONDARY source.
          // Fires only when AniSkip left an OP or ED gap. Fills ONLY the
          // kinds AniSkip didn't supply. Keyed by TMDB season + episode, so
          // it is asked with the addon's season-relative number
          // (seasonEpisodeNum), never the MAL-local one.
          try {
            const haveOp = prepared.some((w) => w.type === "op" || w.type === "mixed-op");
            const haveEd = prepared.some((w) => w.type === "ed");
            if ((!haveOp || !haveEd) && Number.isFinite(seasonEpisodeNum)) {
              const animeTmdb = await resolveAnimeTmdb();
              // An id with no season of its own (kitsu:N:E, mal:N:E) names
              // only the cour and its LOCAL episode: Rust maps that onto
              // TMDB's numbering through the cour's Fribb row, and skips an
              // OVA / special / movie, whose TMDB id is the parent show's
              // (the Mob Psycho 100 OVA was stamped with TV episode 1's
              // opening, 90 s of story on auto).
              const idHasSeason = /^tt\d/i.test(idParts[0]) && idParts.length === 3;
              if (animeTmdb != null) {
                const pmdb = idHasSeason
                  ? await fetchPublicmetadbWindows(
                    animeTmdb, "tv", target.season ?? 1, seasonEpisodeNum, gatherFor,
                  )
                  : await fetchPublicmetadbWindows(
                    animeTmdb, "tv", 1, episodeNum, gatherFor, malId,
                  );
                for (const w of pmdb) {
                  if (w.type === "op" && !haveOp) prepared.push(w);
                  if (w.type === "ed" && !haveEd) prepared.push(w);
                }
                if (pmdb.length > 0) {
                  console.info(
                    `[publicmetadb] anime fallback: tmdb=${animeTmdb} → ${pmdb.length} window(s)`,
                  );
                }
              }
            }
          } catch (e) {
            console.warn(`[publicmetadb] anime fallback failed: ${String(e)}`);
          }
          return withIntroDb(prepared);
        })().catch((e): PreparedWindow[] => {
          console.warn(`[aniskip] crowd lookups failed: ${String(e)}`);
          return [];
        });
        // ALWAYS augment with chapters (even on an empty AniSkip
        // result): anime with no AniSkip data gets the same chapter /
        // heuristic treatment as live-action. With the MAL id, the layered
        // detector runs on this episode whatever AniSkip supplied, and it
        // starts as soon as the duration is known: the crowd lookups above
        // ride `crowdPrepared` and are awaited by the chapter merge only.
        await finishWithChapters(crowdPrepared, {
          streamUrl: stream.url ?? null,
          isAnime: true,
          malId,
          malSource: malSource ?? "aniskip",
          episodeNum,
          treatMixed,
        });
      })().finally(() => {
        // An exit that never reached finishWithChapters (live TV, a
        // trailer, a throw before it) has no detect to wait for.
        if (!finishEntered) markDetectSettled();
      });
    }
    // Stash the DIRECT raw URL (not the bridge-proxied form) so Copy /
    // Download / External-player open the genuine source - proxying
    // through 127.0.0.1 makes no sense for those utilities.
    setActiveStreamUrl(stream.url ?? null);
    setCurrentStream(stream); // drives the source switcher's "Now Playing" match
    // Look up the logo for the buffering overlay, in the order the detail
    // page resolves its own hero logo (DetailView heroArtFrom: the META
    // DETAIL's logo before the catalog preview's):
    //   1. the caller's explicit logo (DetailView passes the hero's
    //      latched logo; Live TV the channel logo),
    //   2. the logo already showing for this title (a Next-Up advance, a
    //      retry, a source switch and a party sync rebuild the target
    //      from activeTarget without one),
    //   3. the richest cached meta detail (a play from Continue Watching
    //      or the Next-Up card, where no detail page is open),
    //   4. the selected catalog preview and the library row.
    // Before 2026-11-19 it started at 4: a catalog row often carries no
    // `logo` while the meta addon's detail does (The Odyssey through
    // AIOMetadata), so the overlay showed the text title for a film whose
    // detail page showed a logo. selectedMeta now counts only for the
    // same title, so a party sync onto another title cannot borrow the
    // open page's logo.
    //
    // The lookups key on the SERIES ROOT, not `target.id`.
    // libraryNormalize collapses every per-episode row into one
    // series-rooted record, so an episode id (`tt123:1:5`) can never match
    // a library row and this fallback silently never fired for series.
    const logoRoot = target.series_id ?? target.id;
    const prevTarget = activeTargetRef.current;
    const logo =
      target.logo ??
      (prevTarget && (prevTarget.series_id ?? prevTarget.id) === logoRoot ? prevTarget.logo ?? null : null) ??
      peekRichestCachedDetailById(logoRoot)?.logo ??
      (selectedMeta && (selectedMeta.id === logoRoot || selectedMeta.id === target.id) ? selectedMeta.logo : null) ??
      library.find((i) => i.id === logoRoot)?.logo ??
      null;
    // absolute_episode_num is patched in by the async effect
    // below - computing it inline would require awaiting the meta
    // detail BEFORE we can flip activeTarget, which would block
    // the play flow on a potentially slow (cold-cache) fetch.
    // The effect resolves it within milliseconds when the cache
    // is warm.
    setActiveTarget({
      id:            target.id,
      series_id:     target.series_id,
      media_type:    target.media_type,
      name:          target.name,
      episode:       target.episode,
      episode_title: target.episode_title,
      // Authoritative numeric S/E from the picker - thread through
      // so the scrobble payloads use the same numbers the user
      // clicked on, sidestepping ID-string parse mismatches.
      season:        target.season,
      episode_num:   target.episode_num,
      logo,
      // Carry the scoring signals through to scrobble's anime
      // detector. Without these the AniList path saw
      // `genres=undefined` for every Cinemeta IMDB session and
      // short-circuited at `if !sess.is_anime` in scrobble.rs.
      genres:               target.scoring?.genres ?? null,
      original_language:    target.scoring?.original_language ?? null,
      production_countries: target.scoring?.production_countries ?? null,
    });
    setActiveScoringMeta(target.scoring ?? null);
    // Snapshot pre-play watched state so the auto-remove exit hook can fire
    // only on a genuine not-watched to watched transition (see
    // watchedAtStartRef). A movie counts by library ratio; a series by its
    // persistent "watched" flag.
    {
      const rootId = target.series_id ?? target.id;
      const mt = (target.media_type ?? "").toLowerCase();
      const isSeriesLike = mt === "series" || mt === "anime";
      let wasWatched = getManualWatchedState(rootId) === "watched";
      if (!wasWatched && !isSeriesLike) {
        const rec = library.find((i) => i.id === rootId);
        const off = typeof rec?.state?.timeOffset === "number" ? rec.state.timeOffset : 0;
        const dur = typeof rec?.state?.duration === "number" ? rec.state.duration : 0;
        wasWatched = dur > 0 && off / dur >= 0.9;
      }
      watchedAtStartRef.current = { id: rootId, wasWatched };
    }
    // Intentionally NOT closing the DetailView here. Keeping
    // `selectedMeta` populated means that when the user exits
    // playback (or hits Esc), they're returned to the stream /
    // episode picker they came from instead of the home grid.
    // DetailView is unmounted while `isPlayerActive` so it doesn't
    // paint behind the player - see the conditional render below.
  } catch (e) {
    console.error("Stream load failed", e);
    // Never leave party staging armed for a load that failed.
    wtPendingStageRef.current = false;
    setPreparingPartyStage(false);
    wtJoinLoadRef.current = false;
    // Nor name it to the party: the stream before it is still the one playing.
    if (wtStreamBefore && wtStreamRef.current === wtStreamNow) wtStreamRef.current = wtStreamBefore;
    // Nor the position seal. notifyNewLoad closed it on the assumption a
    // loadfile would follow; if the throw happened before mpv got one, no
    // `playback-file-loaded` is coming and whatever is still on screen
    // would otherwise sit with a frozen 00:00 scrubber. Re-opening is
    // right rather than merely safe: any file still loaded here is the one
    // these positions belong to.
    positionOwnedRef.current = true;
    // setActiveTarget is the LAST statement of the try, so a resolve_stream
    // or load_video failure leaves isPlayerActive false: PlayerOverlay never
    // mounts, and with it neither the `aura:player-toast` host nor the
    // recovery modal (both gated on isPlayerActive). The click was being
    // swallowed in total silence. showAppToast's host lives outside the
    // block hidden during playback, so it covers both the "player never
    // opened" case and a failed in-player source swap.
    showAppToast("Couldn't start playback. The source may be dead - try another.", {
      tone: "danger",
    });
  }
}
