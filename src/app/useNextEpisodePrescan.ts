// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Next-episode pre-scan: drives the background skip detection of the stream
// Next-Up pre-resolved for the next episode (decisions in nextPrescan.ts).
// Returns setPrescanTick (the skip-mode re-stamp bumps it), and
// prescanCastingRef / setPrescanCasting (App mirrors the cast session into
// them, after useCastSession). See .claude/rules/skip-detection.md.
//
// The lines below were moved verbatim out of App.tsx (the App split, 2026-12).
// App calls this hook at the exact position the code used to sit, so every
// hook it declares keeps its place in App's hook order and its effects keep
// their order relative to App's own. Inputs arrive as `ctx`, App's values
// from the same render, so each effect closes over exactly what it did inline;
// the dependency arrays are unchanged. State declared here is still App's
// state (a custom hook's state lives in its caller's fiber).

import { loadAuraSettings } from "../auraSettings";
import { getMetaDetailFallback } from "../metaCache";
import {
  parsePrescanOutcome, PRESCAN_MAX_ATTEMPTS, prescanAfterOutcome, type PrescanBudget,
  prescanCanAttempt, prescanCourEligible, prescanHealthStreak, prescanHealthyLongEnough,
  prescanHealthyMsLeft, prescanKey, prescanKinds, prescanLiveSettled, prescanShouldAbort,
  prescanStaleWhilePlaying, prescanStaticBlocker,
} from "../nextPrescan";
import { autoSkipApplies } from "../nextUp";
import { runtimeDepPresent } from "../runtimeDeps";
import { resolveSkipCour } from "../skipCour";
import { type AddonEntry, type MetaDetail, type StreamEntry, type VideoEntry } from "../types";
import { type ActiveScrobbleTarget } from "../useScrobble";
import { invoke } from "@tauri-apps/api/core";
import { type RefObject, useEffect, useRef, useState } from "react";

export interface NextEpisodePrescanCtx {
  activeTarget: ActiveScrobbleTarget | null;
  addons: AddonEntry[];
  buffering: boolean;
  cacheSampleAtRef: RefObject<number>;
  cacheSeconds: number | null;
  demuxEof: boolean;
  duration: number;
  loadEpochRef: RefObject<number>;
  nextUpInfo: { episode: VideoEntry; stream: StreamEntry | null; canon?: { episode: VideoEntry; stream: StreamEntry; skipped: VideoEntry[]; } | null | undefined; detail?: MetaDetail | null | undefined; } | null;
  nextUpLeadSeconds: number;
  pausedRef: RefObject<boolean>;
  playbackSeeking: boolean;
  skipChainSeqRef: RefObject<number>;
  skipDetectSettledSeqRef: RefObject<number | null>;
  skipDetectSettledTick: number;
  skipModesRef: RefObject<{ op: "off" | "prompt" | "auto"; ed: "off" | "prompt" | "auto"; recap: "off" | "prompt" | "auto"; }>;
  streamBroken: boolean;
  streamTruncated: boolean;
}

export function useNextEpisodePrescan(ctx: NextEpisodePrescanCtx) {
  const {
    activeTarget, addons, buffering, cacheSampleAtRef, cacheSeconds, demuxEof, duration,
    loadEpochRef, nextUpInfo, nextUpLeadSeconds, pausedRef, playbackSeeking, skipChainSeqRef,
    skipDetectSettledSeqRef, skipDetectSettledTick, skipModesRef, streamBroken, streamTruncated,
  } = ctx;
  // ── Next-episode pre-scan ──
  // While an anime episode plays, the REAL skip detector runs on the stream
  // Next-Up pre-resolved for the next episode (`skip_detect` action
  // `prescan`), in the background, so its result lands in the detector's
  // per-file result cache and that episode's load is a cache hit: windows,
  // theme-match states and the media end there at once, no HEAD / TAIL
  // decode. Decisions live in nextPrescan.ts; this effect only drives them.
  // Once per (playing episode, next episode, stream url), with at most
  // PRESCAN_MAX_ATTEMPTS starts: a preempted or cancelled run (a live Detect,
  // a load's prescan_cancel, the health abort below) is retried once the
  // playing stream is healthy and its own detect has settled; busy (a live
  // detect running) waits for that detect to settle; done, cached and
  // unavailable end it. Rust preempts it for any live Detect and lowers its
  // ffmpeg priority; a new load sends prescan_cancel (handlePlayStream), exit
  // playback does not (the user may watch the next episode later). It aims at
  // the episode the unattended advance will play (the canon one when the end
  // screen skips filler / recap), and is cancelled when the playing stream
  // turns unhealthy, its readings stop, a cast starts, the setting (or what it
  // needs) is switched off, or the next episode changes.
  const prescanRef = useRef<{
    key: string;
    currentId: string;
    nextId: string;
    budget: PrescanBudget;
    phase: "idle" | "starting" | "running" | "waiting-settle" | "ended";
    /** The settled tick a busy reply waits to see move. */
    busyAtTick: number;
    /** The running attempt was cancelled by the health abort. */
    healthAborted: boolean;
    /** The cour, resolved once per key (resolveSkipCour, as the live chain
     *  will resolve it at load). */
    cour: Awaited<ReturnType<typeof resolveSkipCour>> | null;
  } | null>(null);
  // Re-runs the effect after a reply (or a busy wait's fallback timer).
  const [prescanTick, setPrescanTick] = useState(0);
  // A cast session (active or connecting), mirrored from useCastSession below
  // (declared after this effect): the device pulls the stream the user
  // watches and no health signal here measures it, so no pre-scan starts or
  // keeps running while casting. The ref serves the re-check after the awaits.
  const [prescanCasting, setPrescanCasting] = useState(false);
  const prescanCastingRef = useRef(false);
  // The latest health, for the re-check after the async steps.
  const prescanHealthRef = useRef({
    buffering: true, streamBroken: false, streamTruncated: false, demuxEof: false, cacheSeconds: null as number | null,
    seeking: false,
  });
  // The healthy streak (prescanHealthStreak): when the playing stream became
  // continuously healthy, for which load. A start needs PRESCAN_HEALTHY_FOR_MS
  // of it; any unhealthy sample, a seek, stale cache data or a new load ends it.
  const prescanStreakRef = useRef<{ since: number | null; epoch: number }>({ since: null, epoch: -1 });
  const prescanWatching = activeTarget != null;
  useEffect(() => {
    if (!prescanWatching) return;
    // A settings change (the pre-scan or Automatic skip detection switched
    // off, every kind to Off) re-runs the effect at once, so a running
    // pre-scan stops even when no playback state moves.
    const bump = () => setPrescanTick((n) => n + 1);
    window.addEventListener("aura:settings-changed", bump);
    // Frozen cache readings re-run nothing: while a pre-scan runs, look once a
    // second for readings that stopped and re-run the effect, which cancels it.
    const watch = window.setInterval(() => {
      const st = prescanRef.current;
      if (!st || st.phase !== "running" || st.healthAborted) return;
      const h = prescanHealthRef.current;
      if (prescanStaleWhilePlaying(cacheSampleAtRef.current, pausedRef.current, h.seeking, h.demuxEof, Date.now())) bump();
    }, 1000);
    return () => {
      window.removeEventListener("aura:settings-changed", bump);
      window.clearInterval(watch);
    };
  }, [prescanWatching]);
  useEffect(() => {
    const health = { buffering, streamBroken, streamTruncated, demuxEof, cacheSeconds, seeking: playbackSeeking };
    prescanHealthRef.current = health;
    // Folds the latest sample into the streak and answers whether it is long
    // enough. Run on every pass (before any early return, so an unhealthy
    // sample always breaks it) and again after the async steps below.
    const streakNow = (): { ok: boolean; msLeft: number | null } => {
      const now = Date.now();
      const epoch = loadEpochRef.current;
      const prev = prescanStreakRef.current.epoch === epoch ? prescanStreakRef.current.since : null;
      // Casting breaks it: the paused local player's full cache says nothing
      // about the stream the device pulls.
      const since = activeTarget && !prescanCastingRef.current
        ? prescanHealthStreak(prev, { ...prescanHealthRef.current, cacheAt: cacheSampleAtRef.current }, now)
        : null;
      prescanStreakRef.current = { since, epoch };
      return { ok: prescanHealthyLongEnough(since, now), msLeft: prescanHealthyMsLeft(since, now) };
    };
    const streak = streakNow();
    const cur = activeTarget;
    const info = nextUpInfo;
    if (!cur) return;
    let st = prescanRef.current;
    // Health abort: the playing stream comes first. Only while that episode is
    // still the one playing (a new load already cancelled it), and whether or
    // not the Next-Up card is up: truncation and a dismissal clear nextUpInfo
    // while a run goes on.
    if (st && st.phase === "running" && !st.healthAborted && st.currentId === cur.id) {
      const stale = prescanStaleWhilePlaying(
        cacheSampleAtRef.current, pausedRef.current, health.seeking, health.demuxEof, Date.now(),
      );
      // A switch turned off counts here too (the Next-Up card, or every kind
      // Off): with nextUpInfo cleared the blocker check below never runs.
      const s0 = loadAuraSettings();
      const switchedOff = s0.autoSkipDetect === false || s0.prescanNextEpisode === false
        || nextUpLeadSeconds <= 0
        || prescanKinds(skipModesRef.current, nextUpLeadSeconds > 0, duration) == null;
      if (switchedOff || prescanCasting || stale || prescanShouldAbort(health)) {
        st.healthAborted = true;
        const why = switchedOff ? "no longer wanted (switched off)"
          : prescanCasting ? "being cast"
          : stale ? "unmonitored (no fresh cache reading)"
          : health.buffering ? "buffering"
          : health.streamBroken ? "lost" : health.streamTruncated ? "truncated"
          : `low on readahead (${(health.cacheSeconds ?? 0).toFixed(0)}s)`;
        console.info(`[skipdetect] next-episode prescan ${st.nextId}: cancelling, the playing stream is ${why}`);
        void invoke("skip_detect", { action: { op: "prescan_cancel" } }).catch(() => {});
        return;
      }
    }
    if (!info) return;
    const settings = loadAuraSettings();
    const kinds = prescanKinds(skipModesRef.current, nextUpLeadSeconds > 0, duration);
    // The episode the unattended advance will play: the canon one when the
    // end screen's countdown presses Skip (the predicate the card is given).
    const toCanon = !!info.canon && autoSkipApplies(settings.nextUpSkipFillerRecap, info.episode);
    const preEp = toCanon && info.canon ? info.canon.episode : info.episode;
    const preStream = toCanon && info.canon ? info.canon.stream : info.stream;
    const url = preStream?.url ?? null;
    const blocker = prescanStaticBlocker({
      autoSkipDetect: settings.autoSkipDetect !== false,
      prescanSetting: settings.prescanNextEpisode !== false,
      nextUpOn: nextUpLeadSeconds > 0,
      mediaType: cur.media_type,
      streamUrl: url,
      kinds,
      casting: prescanCasting,
    });
    if (blocker || !kinds || !url || !preStream) {
      // Switched off mid-play (the setting, Automatic skip detection, every
      // kind Off) or a cast began: end a claim that is starting or running.
      // Dropping it makes live() false, so a starting attempt stops at its
      // next await and a running one's reply is logged as no longer current.
      if (blocker && st && st.currentId === cur.id && (st.phase === "starting" || st.phase === "running")) {
        const cancelRun = st.phase === "running" && !st.healthAborted;
        console.info(`[skipdetect] next-episode prescan ${st.nextId}: cancelling, ${blocker}`);
        prescanRef.current = null;
        if (cancelRun) void invoke("skip_detect", { action: { op: "prescan_cancel" } }).catch(() => {});
      }
      return;
    }
    const key = prescanKey(cur.id, preEp.id, url);
    if (!st || st.key !== key) {
      // A run for the old key would go unwatched until a new start superseded
      // it in Rust, which the streak or the budget may hold back: cancel it.
      // Its reply no longer matches and is dropped.
      if (st && st.phase === "running" && !st.healthAborted) {
        console.info(`[skipdetect] next-episode prescan ${st.nextId}: cancelling, superseded by ${preEp.id}`);
        void invoke("skip_detect", { action: { op: "prescan_cancel" } }).catch(() => {});
      }
      st = {
        key, currentId: cur.id, nextId: preEp.id, budget: { attempts: 0, busy: 0 },
        phase: "idle", busyAtTick: -1, healthAborted: false, cour: null,
      };
      prescanRef.current = st;
    }
    if (st.phase === "waiting-settle") {
      if (skipDetectSettledTick === st.busyAtTick) return;
      st.phase = "idle";
    }
    if (st.phase !== "idle") return;
    if (!prescanCanAttempt(st.budget)) { st.phase = "ended"; return; }
    if (!prescanLiveSettled(skipDetectSettledSeqRef.current, skipChainSeqRef.current)) return;
    if (!streak.ok) {
      // A streak that is running but short: re-check when it would be long
      // enough, because a paused, fully buffered file can send samples that
      // move no state (and so re-run nothing). The re-check folds in the
      // cache reading's age, so a hidden window's stale numbers end it.
      if (streak.msLeft == null) return;
      const timer = window.setTimeout(() => setPrescanTick((n) => n + 1), streak.msLeft + 50);
      return () => window.clearTimeout(timer);
    }

    // Claimed before the first await, so the per-poll re-runs cannot fan out.
    const claim = st;
    claim.phase = "starting";
    claim.budget = { ...claim.budget, attempts: claim.budget.attempts + 1 };
    const tickAtStart = skipDetectSettledTick;
    const nextEp = preEp;
    const nextStream = preStream;
    const seriesId = cur.series_id ?? cur.id;
    // Built the way advanceToEpisode builds the next load's target.
    const target = {
      id:          nextEp.id,
      series_id:   seriesId,
      media_type:  cur.media_type,
      season:      nextEp.season ?? undefined,
      episode_num: nextEp.episode ?? undefined,
    };
    const live = () => prescanRef.current === claim;
    const settle = (phase: "idle" | "ended", giveBack: boolean): void => {
      if (!live()) return;
      if (giveBack) claim.budget = { ...claim.budget, attempts: Math.max(0, claim.budget.attempts - 1) };
      claim.phase = phase;
    };
    void (async () => {
      if (!claim.cour) {
        // The same detail the live chain will read at load (resolveNextEpisode's,
        // from the same cache), so both resolve the same cour.
        const detail = info.detail ?? await getMetaDetailFallback(addons, cur.media_type, seriesId).catch(() => null);
        if (!live()) return;
        claim.cour = await resolveSkipCour(target, detail ?? null, { log: false });
        if (!live()) return;
      }
      const cour = claim.cour;
      if (!prescanCourEligible(cour.malId)) {
        console.info(`[skipdetect] next-episode prescan ${target.media_type}/${target.id}: no MAL id, not pre-scanned`);
        settle("ended", true);
        return;
      }
      // Never downloads ffmpeg: the playing episode's detect already did when
      // it needed it.
      const present = await runtimeDepPresent("ffmpeg.exe").catch(() => false);
      if (!live()) return;
      if (!present) {
        console.info(`[skipdetect] next-episode prescan ${target.media_type}/${target.id}: no ffmpeg, not pre-scanned`);
        settle("ended", true);
        return;
      }
      // The awaits above can outlast a switch: with nextUpInfo cleared no
      // blocker check drops this claim, so read the switches again.
      const s1 = loadAuraSettings();
      if (
        s1.autoSkipDetect === false || s1.prescanNextEpisode === false
        || prescanKinds(skipModesRef.current, nextUpLeadSeconds > 0, duration) == null
      ) {
        settle("idle", true);
        return;
      }
      // The awaits above can outlast the health that started this: check
      // again (the streak, with the cache reading's age as of now), and give
      // the attempt back when it no longer holds.
      if (
        !streakNow().ok
        || !prescanLiveSettled(skipDetectSettledSeqRef.current, skipChainSeqRef.current)
      ) {
        settle("idle", true);
        setPrescanTick((n) => n + 1);
        return;
      }
      claim.phase = "running";
      claim.healthAborted = false;
      const startedAt = Date.now();
      const malEpisode = Number.isFinite(cour.episodeNum) ? cour.episodeNum : null;
      console.info(
        `[skipdetect] next-episode prescan ${target.media_type}/${target.id} op=${kinds.op} ed=${kinds.ed} `
        + `mal=${cour.malId} (${cour.malSource ?? "aniskip"}) ep=${malEpisode ?? "?"} `
        + `addon=${nextStream.addon_name || "?"} attempt ${claim.budget.attempts}/${PRESCAN_MAX_ATTEMPTS}: starting`,
      );
      let outcome: ReturnType<typeof parsePrescanOutcome> = null;
      let note: string | null = null;
      try {
        const r = await invoke<{ result?: string; outcome?: unknown; note?: string | null }>("skip_detect", {
          action: {
            op: "prescan",
            url,
            stremio_id: target.id,
            media_type: target.media_type ?? null,
            addon: nextStream.addon_name || null,
            release: nextStream.filename ?? null,
            mal_id: cour.malId,
            mal_source: cour.malSource ?? "aniskip",
            mal_episode: malEpisode,
            anime: true,
            // Not `op` / `ed`: the action is tagged `op`.
            detect_op: kinds.op,
            detect_ed: kinds.ed,
          },
        });
        if (r?.result === "prescan") {
          outcome = parsePrescanOutcome(r.outcome);
          note = typeof r.note === "string" && r.note ? r.note : null;
        }
      } catch (e) {
        console.warn(`[skipdetect] next-episode prescan ${target.id} failed: ${String(e)}`);
      }
      const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (!live()) {
        console.info(`[skipdetect] next-episode prescan ${target.id}: ${outcome ?? "failed"} after ${secs}s (no longer current)`);
        return;
      }
      const healthAborted = claim.healthAborted;
      const decided = prescanAfterOutcome(outcome, claim.budget);
      claim.budget = decided.budget;
      claim.phase = decided.next === "end" ? "ended" : decided.next === "retry" ? "idle" : "waiting-settle";
      if (decided.next === "retry-after-settle") {
        claim.busyAtTick = tickAtStart;
        // Fallback: a live detect that settles without this file's chain
        // noticing (an older load's detect finishing in Rust) moves no tick.
        window.setTimeout(() => {
          if (live() && claim.phase === "waiting-settle") {
            claim.phase = "idle";
            setPrescanTick((n) => n + 1);
          }
        }, 20_000);
      }
      console.info(
        `[skipdetect] next-episode prescan ${target.media_type}/${target.id}: ${outcome ?? "failed"}`
        + `${healthAborted ? " (cancelled for the playing stream)" : ""}${note ? ` (${note})` : ""} after ${secs}s; `
        + (decided.next === "end" ? "done for this episode"
          : decided.next === "retry" ? `will retry (${decided.budget.attempts}/${PRESCAN_MAX_ATTEMPTS} used)`
          : "will retry once the live detect settles"),
      );
      setPrescanTick((n) => n + 1);
    })().catch((e) => {
      console.warn(`[skipdetect] next-episode prescan failed: ${String(e)}`);
      settle("ended", false);
    });
  }, [activeTarget, nextUpInfo, buffering, cacheSeconds, demuxEof, streamBroken, streamTruncated, playbackSeeking,
      duration, nextUpLeadSeconds, skipDetectSettledTick, prescanTick, prescanCasting, addons]);
  return { setPrescanTick, prescanCastingRef, setPrescanCasting };
}
