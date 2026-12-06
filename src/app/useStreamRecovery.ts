// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Stream recovery before the broken-stream modal: the Live TV auto-retry, the
// VOD auto-retry (attempt 2 re-resolves the source for a fresh link), their
// budget refunds, and the truncated-stream edge that arms recovery. Returns
// the flags the recovery modal reads (liveReconnecting, vodReconnecting,
// breakWasTruncation). See .claude/rules/streams.md.
//
// The lines below were moved verbatim out of App.tsx (the App split, 2026-12).
// App calls this hook at the exact position the code used to sit, so every
// hook it declares keeps its place in App's hook order and its effects keep
// their order relative to App's own. Inputs arrive as `ctx`, App's values
// from the same render, so each effect closes over exactly what it did inline;
// the dependency arrays are unchanged. State declared here is still App's
// state (a custom hook's state lives in its caller's fiber).

import { streamQueryAddons } from "../auraSettings";
import { sameStreamSource } from "../SourceSwitcher";
import { pickRefreshedSource } from "../streamFreshness";
import { type AddonEntry, type StreamEntry, type StreamFetchResult } from "../types";
import { type ActiveScrobbleTarget } from "../useScrobble";
import { type PlayStreamOpts, type PlayStreamTarget } from "./playStream";
import { invoke } from "@tauri-apps/api/core";
import {
  type Dispatch, type RefObject, type SetStateAction, useEffect, useRef, useState,
} from "react";

export interface StreamRecoveryCtx {
  activeScoringMeta: { original_language: string | null; production_countries: string[]; genres?: string[] | undefined; country?: string | null | undefined; } | null;
  activeStreamUrl: string | null;
  activeTarget: ActiveScrobbleTarget | null;
  activeTargetRef: RefObject<ActiveScrobbleTarget | null>;
  addons: AddonEntry[];
  currentStream: StreamEntry | null;
  firstFrameSeen: boolean;
  handlePlayStream: (requested: StreamEntry, target: PlayStreamTarget, opts?: PlayStreamOpts | undefined) => Promise<void>;
  isLivePlayback: boolean;
  isPlayerActive: boolean;
  isTrailerPlayback: boolean;
  lastAudioUrlRef: RefObject<string | null>;
  lastHdrHintRef: RefObject<boolean>;
  lastProxyUrlRef: RefObject<string | null>;
  lastStartSecondsRef: RefObject<number | null>;
  notifyNewLoad: () => void;
  ownedTime: () => number | null;
  setStreamBroken: Dispatch<SetStateAction<boolean>>;
  streamBroken: boolean;
  streamTruncatedRef: RefObject<boolean>;
  truncatedRunout: boolean;
  undecodableRef: RefObject<boolean>;
}

export function useStreamRecovery(ctx: StreamRecoveryCtx) {
  const {
    activeScoringMeta, activeStreamUrl, activeTarget, activeTargetRef, addons, currentStream,
    firstFrameSeen, handlePlayStream, isLivePlayback, isPlayerActive, isTrailerPlayback,
    lastAudioUrlRef, lastHdrHintRef, lastProxyUrlRef, lastStartSecondsRef, notifyNewLoad, ownedTime,
    setStreamBroken, streamBroken, streamTruncatedRef, truncatedRunout, undecodableRef,
  } = ctx;
  // ── Live channel auto-retry (leeway before the broken-stream modal) ──
  // IPTV channels hiccup constantly on the provider side (transient 5xx,
  // brief 404s while the edge re-resolves, max-connection bumps). For a LIVE
  // target, when a load/heartbeat failure flips `streamBroken`, silently
  // reload the channel a couple of times on a short backoff BEFORE surfacing
  // the recovery modal - a momentary blip shouldn't throw the whole "Channel
  // unavailable" popup. A genuinely dead channel exhausts the retries and the
  // modal then shows (with live-specific copy, no "Switch source"). Counter
  // resets per channel; VOD streams keep the immediate-modal behaviour.
  const LIVE_MAX_RETRIES = 2;
  const liveRetryRef = useRef(0);
  // True while a live channel is mid-auto-retry: suppresses the broken-stream
  // modal (we show a subtle "Reconnecting…" indicator instead) so the user
  // doesn't see the popup flash on/off between attempts.
  const [liveReconnecting, setLiveReconnecting] = useState(false);
  useEffect(() => { liveRetryRef.current = 0; setLiveReconnecting(false); }, [activeTarget?.id]);
  useEffect(() => {
    // Not the auto-retry case (resolved / not live / no url / exhausted) →
    // clear the reconnecting flag; if streamBroken is still set + exhausted,
    // the modal shows.
    if (!streamBroken || !isLivePlayback || !activeStreamUrl) { setLiveReconnecting(false); return; }
    if (liveRetryRef.current >= LIVE_MAX_RETRIES) { setLiveReconnecting(false); return; }
    const attempt = liveRetryRef.current + 1;
    liveRetryRef.current = attempt;
    console.info(`[live] channel error - auto-retry ${attempt}/${LIVE_MAX_RETRIES}`);
    // Show "Reconnecting…" instead of the modal for the duration of the wait.
    // NOTE: we deliberately do NOT clear streamBroken here - doing so would
    // change this effect's deps and cancel the timeout via cleanup. The modal
    // is hidden purely via `liveReconnecting`; notifyNewLoad (on fire) clears
    // streamBroken.
    setLiveReconnecting(true);
    const t = window.setTimeout(() => {
      notifyNewLoad();
      // In-place reload: re-arm PlayerOverlay's per-file one-shots (the URL and
      // the target are unchanged, but mpv has re-run loadfile).
      window.dispatchEvent(new Event("aura:player-reloaded"));
      invoke("load_video", {
        path: activeStreamUrl,
        startSeconds: null,
        // Per-file options: without these the retry connects direct and a
        // proxy-gated provider rejects it (see lastProxyUrlRef).
        httpProxy: lastProxyUrlRef.current,
        audioUrl: lastAudioUrlRef.current,
      }).catch((e) => {
        console.error("[live] auto-retry reload failed", e);
      });
    }, 2500);
    return () => window.clearTimeout(t);
    // notifyNewLoad is stable from usePlayback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamBroken, isLivePlayback, activeStreamUrl]);

  // Restore the retry budget once a reconnect HOLDS. Without this the budget
  // is per tune-in, so a channel left on all evening spends its two retries on
  // unrelated hiccups hours apart and then goes modal-first on the third. The
  // hold window (not the first frame alone) is what stops a flapping channel
  // retrying forever: frame-drop-frame-drop never reaches 30 s of stable
  // playback, so it still exhausts and surfaces the modal.
  const LIVE_RETRY_RESET_MS = 30000;
  useEffect(() => {
    if (!isLivePlayback || !firstFrameSeen || streamBroken) return;
    if (liveRetryRef.current === 0) return;
    const t = window.setTimeout(() => { liveRetryRef.current = 0; }, LIVE_RETRY_RESET_MS);
    return () => window.clearTimeout(t);
  }, [isLivePlayback, firstFrameSeen, streamBroken]);

  // ── VOD auto-retry (leeway before the broken-stream modal) ──
  // The twin of the live retry above, for everything that is NOT a live
  // channel. Live got this treatment first and VOD was deliberately left on
  // modal-first, which turned out to be wrong for the commonest failure in a
  // binge: advancing from the Next-Up card or the end-of-stream Spotlight
  // surfaced "Stream connection lost" on an episode that then played fine from
  // the modal's own Reload button, every single time. A freshly minted debrid
  // URL is often still being assembled when mpv issues its first range
  // request, so attempt one is both the likeliest to fail and the cheapest to
  // repeat - and the user was being made to press a button to do exactly what
  // Aura could have done itself.
  //
  // Both detectors feed this: a load that never produced a frame AND a
  // mid-play heartbeat stall. The second is why the budget is restored after a
  // stable hold below, so a three-hour film cannot spend both attempts on a
  // blip in minute two and go modal-first at minute ninety.
  //
  // Trailers are included (a yt-dlp URL expires the same way). Live is
  // excluded here because it has its own loop with its own timings.
  // ── Truncated stream → arm recovery ───────────────────────────────────
  // The recovery machinery below (auto-retry + modal) is correct and was
  // always reachable in principle; the problem was that NOTHING could set
  // `streamBroken` for a dropped origin. mpv reports the drop as a clean EOF
  // and `keep-open-pause=yes` auto-pauses on the last frame, so:
  //   * the 1 Hz stale-heartbeat detector early-returns on `if (paused)`,
  //   * `end-file reason=error` never fires, so the error-grace path never
  //     arms either,
  //   * and the near-end EOS branches cannot fire because the playhead is
  //     nowhere near `duration` (until a forward seek teleports it there,
  //     which is the false end card `fireEos` now suppresses).
  // So this is the missing edge.
  //
  // It is keyed on `truncatedRunout`, NOT on the verdict itself. The verdict
  // lands the moment the origin drops, but mpv keeps playing out of a cache
  // holding up to `cache-secs=180` - reloading then would interrupt minutes of
  // good playback to fix something the viewer cannot see yet. Runout is
  // reached either by the playhead eating the remaining cached runway, or by
  // the heartbeat stopping outright (the 1 Hz detector's truncation branch);
  // whichever comes first.
  //
  // Live TV is excluded for free: the truncation test requires `duration > 0`
  // and a live stream has none, so `streamTruncated` cannot latch there.
  // Why the CURRENT recovery modal is up. `streamTruncated` cannot answer that:
  // every retry calls notifyNewLoad, which clears the verdict, so by the time
  // the attempts are exhausted and the modal actually renders the flag is
  // usually false again and the copy falls back to the generic
  // "connection lost" text. Latched here and released only when the target
  // changes, so the modal explains the failure the viewer actually hit.
  const [breakWasTruncation, setBreakWasTruncation] = useState(false);
  useEffect(() => { setBreakWasTruncation(false); }, [activeTarget?.id]);
  useEffect(() => {
    if (!truncatedRunout || !isPlayerActive) return;
    setBreakWasTruncation(true);
    setStreamBroken(true);
  }, [truncatedRunout, isPlayerActive, setStreamBroken]);

  const VOD_MAX_RETRIES = 2;
  const vodRetryRef = useRef(0);
  // Suppresses the recovery modal while a retry is pending, exactly as
  // liveReconnecting does, so the popup never flashes between attempts.
  const [vodReconnecting, setVodReconnecting] = useState(false);
  useEffect(() => { vodRetryRef.current = 0; setVodReconnecting(false); }, [activeTarget?.id]);
  useEffect(() => {
    if (!streamBroken || isLivePlayback || !activeStreamUrl) { setVodReconnecting(false); return; }
    // Trailers are excluded, not just partially carved out. The retry loop
    // exists for an addon URL that went stale mid-play, where re-issuing
    // load_video can win because the host mints a fresh token. A googlevideo
    // URL is neither: it is signed and static, so a 403 on it is deterministic
    // and every attempt reproduces it exactly. Retrying twice only bought ~15 s
    // of "Reconnecting to stream…" on a failure that could never recover, and
    // it delayed the one action that CAN work (re-resolving through yt-dlp,
    // which the recovery modal now does for trailer targets).
    if (isTrailerPlayback) { setVodReconnecting(false); return; }
    if (vodRetryRef.current >= VOD_MAX_RETRIES) { setVodReconnecting(false); return; }
    const attempt = vodRetryRef.current + 1;
    vodRetryRef.current = attempt;
    // A stream that opened but does not decode is not a transient: re-sending
    // the same url gets the same bytes. Go straight to re-reading the source.
    const undecodable = undecodableRef.current;
    // Resume where the break happened. `ownedTime()` is null when no frame
    // ever arrived for THIS file, which is precisely when the ORIGINAL
    // requested offset is the right answer - without the fallback, retrying a
    // failed resume restarted the episode from the beginning and looked like
    // Aura had lost the position. Sub-1s offsets aren't worth a
    // seek-and-buffer.
    //
    // It MUST be ownedTime() and not `time`: on an episode advance whose
    // stream failed to open, raw `time` still holds the PREVIOUS episode's
    // playhead, and this line then retried the new episode 91% of the way in.
    // ownedTime() already substitutes the last sane position on a truncated
    // stream, so this is safe against the keep-open playhead lie.
    const live = ownedTime();
    const resumeAt = live != null && live > 1 ? live : lastStartSecondsRef.current;
    // Record the offset THIS retry is issued with. notifyNewLoad zeroes `time`,
    // so without it a second attempt (and the modal's Reload after it) reads a
    // ref still holding whatever the ORIGINAL load used - null for anything
    // started from the beginning - and restarts a 40-minutes-in film at 00:00.
    lastStartSecondsRef.current = resumeAt;
    console.info(
      `[playback] stream error - auto-retry ${attempt}/${VOD_MAX_RETRIES}`
      + ` (resume ${resumeAt != null ? `${resumeAt.toFixed(0)}s` : "start"})`,
    );
    setVodReconnecting(true);
    // Short: the detector that got us here already waited out its own grace
    // (20 s for an mpv error, 8 s for a stall), so the transient has had its
    // chance. The second attempt backs off a little further.
    const delay = attempt === 1 ? 800 : 2500;
    // Attempt 1 re-loads the SAME url: cheap, and it is the right answer for a
    // transient (a dropped keep-alive, a 502 while the origin restarts).
    // Attempt 2 RE-RESOLVES from the addon instead, because the failure that
    // motivated this batch cannot be fixed by re-sending the url: an addon
    // proxy token that answers 404 answers 404 forever, and re-issuing it just
    // burns the second attempt. Re-resolving mints a fresh token (and, for
    // debrid, a fresh upstream link), which is the ONLY client-side move with
    // a real chance. Falls back to the plain reload whenever it cannot find
    // the same source again - a wrong source is worse than a retry that fails.
    const reResolve = (attempt >= 2 || undecodable) && !isTrailerPlayback && !!activeTarget && !!currentStream;
    // Everything below the timeout is fire-and-forget, and `fetch_streams` can
    // run for tens of seconds while the UI stays interactive (the reconnect
    // pill is pointer-events-none; Escape still exits the player). Without a
    // guard, a re-resolve that lands after the viewer exited or moved to
    // another title yanks them back into the abandoned episode, and a
    // plainReload restarts mpv on a dead url with no player mounted. The
    // effect's cleanup runs on exit / target change, so this flag closes both.
    let cancelled = false;
    const t = window.setTimeout(() => {
      // Deliberately NOT clearing streamBroken here - it is a dep of this
      // effect and clearing it would re-run the cleanup and cancel this very
      // timeout. notifyNewLoad clears it on fire, same as the live path.
      const plainReload = () => {
        if (cancelled) return;
        notifyNewLoad();
        // In-place reload: same URL and target, but mpv has re-run loadfile, so
        // PlayerOverlay's per-file one-shots need the re-arm signal.
        window.dispatchEvent(new Event("aura:player-reloaded"));
        invoke("load_video", {
          path: activeStreamUrl,
          startSeconds: resumeAt,
          contentHdrHint: lastHdrHintRef.current,
          httpProxy: lastProxyUrlRef.current,
          audioUrl: lastAudioUrlRef.current,
        }).catch((e) => {
          console.error("[playback] auto-retry reload failed", e);
        });
      };
      if (cancelled) return;
      if (!reResolve) { plainReload(); return; }
      const tgt = activeTarget!;
      const queryAddons = streamQueryAddons(addons);
      // Always the addon fan-out, even for a video whose meta embeds its own
      // streams (the detail page and Next-Up short-circuit on those; this must
      // NOT). An embedded url is static, baked into the meta response, so it
      // cannot mint the fresh link this attempt exists for: serving it here
      // re-sends the url that just died and burns the last retry. An embedded
      // source the fan-out does not offer finds no match below and takes the
      // plain reload, which is the most it could have had anyway.
      console.info(`[playback] auto-retry ${attempt} - re-resolving the source for a fresh link${undecodable ? " (the stream did not decode)" : ""}`);
      invoke<StreamFetchResult>("fetch_streams", {
        addons: queryAddons,
        mediaType: tgt.media_type,
        id: tgt.id,
      })
        .then((r) => {
          // Re-check liveness AND identity: the closure's `activeTarget` is
          // itself the stale copy, so compare against the render-time mirror.
          if (cancelled || activeTargetRef.current?.id !== tgt.id) {
            console.info("[playback] re-resolve landed after the target changed - discarding");
            return;
          }
          const rows = Array.isArray(r) ? (r as StreamEntry[]) : (r?.streams ?? []);
          // Same identity test the source switcher uses (info_hash, else
          // addon + filename). Matching on url would defeat the point: the
          // whole reason for re-resolving is that the url has changed.
          const match = pickRefreshedSource(rows, currentStream!, sameStreamSource);
          if (!match) {
            console.warn("[playback] re-resolve found no matching source - falling back to a plain reload");
            plainReload();
            return;
          }
          // handlePlayStream calls notifyNewLoad itself, but it does NOT fire
          // `aura:player-reloaded` (a normal source switch re-arms
          // PlayerOverlay's per-file one-shots via the changed url in its
          // loadKey). A re-resolve usually yields a fresh url too, but it is
          // not guaranteed to, so fire it explicitly: the nonce is the only
          // thing that re-arms those one-shots when the url comes back
          // identical.
          window.dispatchEvent(new Event("aura:player-reloaded"));
          return handlePlayStream(match, {
            id:         tgt.id,
            series_id:  tgt.series_id,
            media_type: tgt.media_type,
            name:       tgt.name,
            episode:       tgt.episode,
            episode_title: tgt.episode_title,
            season:        tgt.season,
            episode_num:   tgt.episode_num,
            // Same item, same load, so the scoring signals must carry over
            // verbatim. Omitting them nulls activeScoringMeta and the audio
            // scorer drops the "original" priority token, silently resuming
            // the episode on the English dub. Mirrors advanceToEpisode and
            // onPickSource, which re-nest for exactly this reason.
            scoring: activeScoringMeta ?? {
              original_language:    tgt.original_language ?? null,
              production_countries: tgt.production_countries ?? [],
              genres:               tgt.genres ?? undefined,
              country:              null,
            },
          }, { forceStartSeconds: resumeAt ?? 0 });
        })
        .catch((e) => {
          console.error("[playback] re-resolve failed, falling back to a plain reload", e);
          plainReload();
        });
    }, delay);
    // Cancels the pending timer AND disarms anything already in flight.
    return () => { cancelled = true; window.clearTimeout(t); };
    // `time` is read as a snapshot on purpose: the value when the break was
    // detected is the position to resume from, and adding it as a dep would
    // restart this effect (and its timer) on every heartbeat.
    // notifyNewLoad is stable from usePlayback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamBroken, isLivePlayback, activeStreamUrl]);

  // Restore the VOD retry budget once playback HOLDS, mirroring the live rule
  // above and for the same reason: per-load budget on a long film is spent by
  // unrelated hiccups hours apart. A stream that flaps never reaches 30 s of
  // stable playback, so it still exhausts its attempts and surfaces the modal.
  useEffect(() => {
    if (isLivePlayback || !firstFrameSeen || streamBroken) return;
    if (vodRetryRef.current === 0) return;
    const t = window.setTimeout(() => {
      // Checked at FIRE time, not effect time: a stream can truncate part-way
      // through this 30 s window. Thirty seconds of playback out of a frozen
      // cache is not "playback holding" - refunding the budget for it means a
      // repeatedly-truncating source relives attempt 1 (reload the same url)
      // forever and never escalates to attempt 2's re-resolve, which is the
      // only attempt that can actually fix a dead link.
      if (streamTruncatedRef.current) return;
      vodRetryRef.current = 0;
    }, LIVE_RETRY_RESET_MS);
    return () => window.clearTimeout(t);
  }, [isLivePlayback, firstFrameSeen, streamBroken, streamTruncatedRef]);
  return { liveReconnecting, vodReconnecting, breakWasTruncation };
}
