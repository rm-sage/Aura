// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";

import NavSidebar, { type NavView } from "./NavSidebar";
import { loadSessionRoute, saveSessionRoute } from "./sessionRoute";
import BootSplash from "./BootSplash";
import ResizeHandles from "./ResizeHandles";
import type { IptvChannel, IptvPlaylist } from "./iptv/types";
import DetailView, { DETAIL_EXIT_MS } from "./views/DetailView";
import ThemeEngine from "./ThemeEngine";
import TitleBar from "./TitleBar";
import LandingView from "./LandingView";
import LoginView from "./LoginView";
import OnboardingView from "./views/OnboardingView";
import { isOnboardingComplete, type OnboardingMode } from "./onboarding";
import PlayerOverlay, { VOLUME_MAX } from "./PlayerOverlay";
import AmbientAura from "./AmbientAura";
import ContextMenuHost from "./ContextMenu";
import { CatalogHoverHost } from "./CatalogHoverCard";
import AppToastHost, { showAppToast } from "./AppToast";
import { type LinkRefreshPending } from "./streamFreshness";
import ScrobbleRunBar from "./ScrobbleRunBar";
import ScrobbleClosePrompt from "./ScrobbleClosePrompt";
import DownloadsClosePrompt from "./DownloadsClosePrompt";
import DownloadsPanelHost from "./DownloadsPanelHost";
import DownloadsRelinkBridge from "./DownloadsRelinkBridge";
import { startDownloadsStore } from "./downloadsStore";
import { useDownloadsPanelPhase } from "./downloadsPanel";
import { ConfirmDialogHost } from "./ConfirmDialog";
import { safeSetItem } from "./storageQuota";
import FlyUpToastHost, { showFlyUpToast } from "./FlyUpToast";
import { runtimeDepPresent, ensureRuntimeDep } from "./runtimeDeps";
import PartyToastHost, { showPartyToast } from "./PartyToast";
import SourcePopupHost from "./SourcePopup";
import DevConsole from "./DevConsole";
import PerfMonitorHost from "./PerfMonitor";
import UpdatePopup from "./UpdatePopup";
import CrashReportingConsent from "./CrashReportingConsent";
import ResumePrompt, { type PendingResume } from "./ResumePrompt";
import { isNewer } from "./updater";
import { checkForUpdatePlugin, downloadAndInstallUpdatePlugin, type UpdateInfo } from "./updaterPlugin";
import { advanceWatchedAfter } from "./autoAdvance";
import { clearAutoBumpedForVideo, setAutoBumpedScope } from "./autoBumped";
import { getTargetPick, setAnilistMatchesScope } from "./anilistMatches";
import { mirrorWatchedFromCloud, pushItemWatched } from "./watchedSync";
import { onWatchedSync } from "./manualWatched";
import { useScrobble, type ActiveScrobbleTarget } from "./useScrobble";
import { scheduleHdrOffMigration } from "./hdrMode";
import { useKeybindings } from "./useKeybindings";
import { libraryToggle, libraryRemoveAll, libraryRemoveMany, libraryWriteProgress, libraryClearProgress, seriesFinishCheck, finishedSeriesOf } from "./libraryActions";
import { libraryItemSeriesId } from "./libraryNormalize";
import { isWindowHidden, isWindowFocused, useWindowHidden, subscribeWindowVisibility } from "./windowVisibility";
import { setManualWatchedScope, getManualWatchedState, setManualWatchedState, getPlannedQueue } from "./manualWatched";
import { graduateListSync, startListSync } from "./listSync";
import { providePickSendAddons } from "./pickSend";
import { reconcileLibraryReleaseSignals, clearReleaseSignalStore, getReleaseSignal } from "./releaseSignalStore";
import { syncPullAll, installSyncTriggers, startBackgroundPull, clearSyncEtags, setSyncActiveScope } from "./sync";
import { runLegacyAudioPriorityRepair } from "./audioPriorityRepair";
import { setHistoryScope, addHistoryEntry, raiseHistoryWatched } from "./historyStore";
import { setSkipRescan } from "./skipRescan";
import { setAutoBackupScope, startAutoBackup } from "./userDataBackup";
import NextUpCta, { NextUpTailPill, StackPresence } from "./NextUpCta";
import { playerStackTop } from "./playerStack";
import {
  resetSkipMatch,
} from "./skipMatchProgress";
import EosSpotlight from "./EosSpotlight";
import EpisodePanel from "./EpisodePanel";
import SourceSwitcher, { streamKey, sameStreamSource } from "./SourceSwitcher";
import PlaybackEngineGate from "./PlaybackEngineGate";
import CastMenu from "./CastMenu";
import CastSessionBar from "./CastSessionBar";
import { useCastSession, type CastSession } from "./useCastSession";
import WatchTogetherPanel from "./WatchTogetherPanel";
import PlayerPartyHud from "./PlayerPartyHud";
import { waitingRoomShown } from "./PartyWaitingRoom";
import PartyVotesOverlay from "./PartyVotesOverlay";
import {
  setPlaybackBridge, notifyLocalControl, notifyLocalVideo, resyncToRoom, startPartyStream, setLocalStaging, getWatchState, isPartyPlaybackLive, leaveRoom, getPartyStartPosition,
  openRoomVideo, startPartyCountdown, setPendingInvite, setPreparingPartyStage,
} from "./watchTogether/store";
import { useWatchTogether } from "./watchTogether/useWatchTogether";
import { resolveNextEpisode, probeNextEpisode, pickFirstStreamForEpisode, pickPartyStreamForEpisode, findNextEpisode, findPreviousEpisode, resolveCanonSkipTarget, autoSkipApplies, formatEpisodeTag } from "./nextUp";
import { arcPositionOf, fetchStoryArcs, loadArcMode } from "./storyArcs";
import { getMetaDetailFallback, getRichestMetaDetail, peekCachedDetailById, peekRichestCachedDetailById, peekFreshestPostersByIds } from "./metaCache";
import {
  applySkipModes, handledIn, skipModeForKind, type PreparedWindow, type SkipMode,
} from "./skipWindows";
import {
  emptyNextUpTiming, eosEnd, nextUpFollowsControls, nextUpShouldHide, nextUpShouldShow, nextUpTailNote,
  nextUpTriggerAt, setDetectedMediaEnd, nextUpFadeTime, clearEndingAutoSkipSeek, type NextUpTiming,
} from "./nextUpGate";
import {
  CARD_ONLY_ED_MIN_DURATION_S, prescanCourEligible, prescanKinds, prescanLiveSettled, prescanWantsEarlyResolve,
} from "./nextPrescan";
import { nextEpisodeCour, pickNeedsList, resolveSplitCour } from "./skipCour";
import { splitCourQuery, type SplitCourQuery } from "./skipCourSplit";
import { applyReducedMotionAttribute, loadAuraSettings, streamQueryAddons } from "./auraSettings";
import { publishStatusAddons, useStatusPanelPhase } from "./serviceStatusStore";
import { electAddons } from "./addonElection";
import {
  isHashableStreamUrl, mergeSubtitleAnswers, playingFilename, streamSourceKey,
  type AddonSubtitleAnswer, type StreamHash, type SubtitleRequestExtras,
} from "./subtitleExtras";

import { normalizeLibrary } from "./libraryNormalize";
import { useLibraryArtRetry } from "./libraryArtRetry";
import { LibraryProvider } from "./LibraryContext";
import { NotificationsProvider } from "./NotificationsContext";
import { clearScannerState } from "./NotificationsScanner";
import { useAiringStreamCheck } from "./useAiringStreamCheck";
import { getTitleState, titleStateKey } from "./titleState";
import { isAnimeMeta, markAnimeId } from "./aiometadata";
import { setSkipMarksScope } from "./skipMarks";
import { markEpisodesSkipped } from "./skipActions";
import { connectedServices, useScrobbleConnections } from "./scrobbleConn";
import type {
  AddonEntry,
  ExternalSubtitle,
  LibraryItem,
  MetaDetail,
  MetaPreview,
  StreamEntry,
  StreamFetchResult,
  VideoEntry,
} from "./types";
import { ACCOUNT_HAS_NO_ADDONS, ADDON_LIST_NOT_LOADED, COLLECTION_CHANGED, accountChangedCopy } from "./types";
import { nextAiringEpisode } from "./releaseCountdown";
import type { UserSession, StremioAccount } from "./LoginView";
import { getPlaybackTime, playbackTimeRef, usePlaybackClock, PlaybackTimeView } from "./playbackClock";
import { usePlayback, qualityToHeight, heightToRung, type TrailerResolution } from "./app/usePlayback";
import {
  aniskipCache, type BackendSettingsLite, type SkipDetectReply,
} from "./app/skipChain";
import {
  activeTargetIsAnime, autoRemoveStillWanted, type CatalogTarget, isImplausiblyShortStream, MIN_PLAUSIBLE_TITLE_S, sameRows, withOrderOf, withRefreshedAddon,
} from "./app/appHelpers";
import { LIBRARY_UNCHANGED_EVENT, useLibraryReadEffect } from "./app/libraryReads";
import { APP_VERSION, UPDATE_CHECK_INTERVAL_MS, UPDATE_DISMISSED_KEY } from "./app/appVersion";
import NotificationsBridge from "./app/NotificationsBridge";
import PageColumn from "./app/PageColumn";
import { preloadPages } from "./lazyViews";
import { useNextEpisodePrescan } from "./app/useNextEpisodePrescan";
import { useThumbPrewarm } from "./app/useThumbPrewarm";
import { useCardContextMenu } from "./app/useCardContextMenu";
import { useStreamRecovery } from "./app/useStreamRecovery";
import { useDiscordPresence } from "./app/useDiscordPresence";
import { useDeepLinkRouting } from "./app/useDeepLinkRouting";
import { playStream, type PlayStreamOpts, type PlayStreamTarget } from "./app/playStream";
import "./App.css";

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

const SESSION_EXPIRED = "SESSION_EXPIRED";
/** How long the boot splash stays over a page other than Home that a reload
 *  restored: its chunk and first art load behind it. */
const RESTORED_PAGE_SPLASH_MS = 800;

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------


export default function App() {
  // ── Nav state ──
  // Restore the route from sessionStorage on a webview reload (Ctrl+R / F5)
  // so the user lands back on the page they were viewing rather than Home.
  // sessionStorage is cleared on app close, so a cold start still opens Home.
  // The lazy initializer runs once on mount; selectedMeta's does the same.
  const [activeView, setActiveView] = useState<NavView>(
    () => loadSessionRoute()?.view ?? "home",
  );
  const [homeResetKey, setHomeResetKey] = useState(0);

  // ── Auto-updater state ──
  // `pendingUpdate` is non-null only when a newer release has been
  // detected AND the user hasn't already dismissed that exact tag to the
  // notifications bell. The popup mounts on the truthy state.
  const [pendingUpdate, setPendingUpdate] = useState<UpdateInfo | null>(null);
  // Throttle ref — Date.now() of the most recent release-API hit. The
  // home-view effect short-circuits if the last check was < 5 min ago.
  const lastUpdateCheckRef = useRef<number>(0);

  // ── Auth state ──
  const [session, setSession] = useState<UserSession | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  /** True once the home view has fully settled (all catalog rows populated,
   *  HeroCarousel stable) OR once the 8-second hard timeout fires.  The boot
   *  splash stays up until this flips — prevents hero flicker on the first
   *  paint.  On the landing screen (no session, guest not yet chosen) it
   *  bypasses home and flips as soon as authChecked is true. */
  const [bootReady, setBootReady] = useState(false);
  /** Ref mirror of bootReady so the boot-ready effect can bail early on
   *  re-runs without adding bootReady to its dependency array (which would
   *  cause the listener + timeout to be re-armed on every flip). */
  const bootReadyRef = useRef(false);
  /** True once the user has either signed in OR explicitly chosen guest mode. */
  const [landingDismissed, setLandingDismissed] = useState(false);
  /** Controls the LoginView modal independently of the landing screen. */
  const [showLogin, setShowLogin] = useState(false);
  /** First-run wizard: dismisses to false once the user finishes/skips the
   *  flow OR if a completed flag was already on disk from a prior install.
   *  `onboardingMode` says which wizard to show: the first run, just the
   *  suggested addons (AddonsView's "Suggested addons") or the whole setup
   *  again (Settings' "Run setup again"). `onboardingKey` remounts the wizard
   *  when one of those opens it, so it starts fresh. */
  const [onboardingActive, setOnboardingActive] = useState<boolean>(() => !isOnboardingComplete());
  const [onboardingMode, setOnboardingMode] = useState<OnboardingMode>("first-run");
  const [onboardingKey, setOnboardingKey] = useState(0);

  // ── Addons ──
  const [addons, setAddons] = useState<AddonEntry[]>([]);
  // True once an addon load path has FINISHED (synced or local, success or
  // failure). Distinct from `addons.length > 0`: after a reload the detail
  // page mounts from sessionStorage before any load has run, and an empty
  // array then means "not loaded yet", not "none installed". DetailView's
  // write-once hero latch treated the two the same and, whenever its metaCache
  // seed had expired, permanently latched the library record's backdrop
  // instead of the meta addon's, so the same title showed a different hero
  // depending on cache age at the moment of the reload (Bleach: orange
  // fanart.tv art vs a black TMDB lineup). Monotonic: never reset.
  const [addonsSettled, setAddonsSettled] = useState(false);
  // The signed-in addon list's account bookkeeping, for the writes to the
  // Stremio collection (see handleAccountChanged and isAddonListSynced).
  // `addonsRef` is the list as last rendered, for async work that outlives
  // the render it started in. `addonsGenRef` moves on every local change to
  // the list (add, remove, reorder, refresh, an Onboarding install, a sign-in
  // or sign-out), so a sync or reload can tell that the list changed under
  // its read. `reorderInFlightRef` counts drags whose account write has not
  // settled: the drag's order is already shown but may not be in the account
  // yet, so a read taken meanwhile can hold the order it replaces.
  // `syncedAccountRef` is the auth key whose list a `get_synced_addons` has
  // loaded this session, or null.
  const addonsRef = useRef<AddonEntry[]>(addons);
  addonsRef.current = addons;
  const addonsGenRef = useRef(0);
  const reorderInFlightRef = useRef(0);
  const syncedAccountRef = useRef<string | null>(null);
  // The same answer as render-safe state, for the onboarding addon cards
  // (isAddonListSynced starts a sync, so it must not be called in render).
  // Every write to the ref goes through setSyncedAccount.
  const [syncedAccount, setSyncedAccountState] = useState<string | null>(null);
  const setSyncedAccount = useCallback((key: string | null) => {
    syncedAccountRef.current = key;
    setSyncedAccountState(key);
  }, []);
  // The title-bar service monitor probes each installed addon; it sits far
  // from this state, so the list is published to its store rather than
  // threaded through TitleBar (src/serviceStatusStore.ts).
  useEffect(() => { publishStatusAddons(addons, addonsSettled); }, [addons, addonsSettled]);

  // ── Library (Continue Watching + Calendar source) ──
  const [library, setLibrary] = useState<LibraryItem[]>([]);
  // Backfill posters for art-less Library items (often unreleased), retrying
  // ~hourly per id. In-memory only — never touches the Stremio cloud record.
  useLibraryArtRetry(library, addons, (id, poster) => {
    setLibrary((prev) => prev.map((it) => (it.id === id && !it.poster ? { ...it, poster } : it)));
  });
  // Resume-from-progress prompt: when handlePlayStream sees a saved
  // timeOffset for the target, it sets `pendingResume` to a deferred
  // pair of resolvers (onResume / onStartOver). The prompt component
  // shows the choice + a 15 s auto-resume countdown, and whichever
  // button the user picks resolves the promise → handlePlayStream
  // continues with the appropriate start_seconds for load_video.
  const [pendingResume, setPendingResume] = useState<PendingResume | null>(null);
  /** Raw, un-normalized library straight from library_get. Held alongside
   *  the normalized `library` purely so removal flows can target every
   *  contributing record (phantom episode-level rows that the normalizer
   *  has collapsed under one series-root key). Without this, removing the
   *  series root leaves the per-episode rows live on the server and the
   *  next sync re-surfaces them as ghost tiles. */
  const [rawLibrary, setRawLibrary] = useState<LibraryItem[]>([]);
  // Always-current mirror of rawLibrary, read by callbacks that would
  // otherwise have to list `rawLibrary` in their useCallback deps. Keeping
  // handleLibraryRemove out of the rawLibrary dependency makes it
  // referentially stable, so the LibraryView grid's memoized cards don't ALL
  // re-render every time the library list churns (poster-warm, focus
  // refetch). Updating a ref during render is safe — it's not observable
  // state, just the latest value for imperative reads.
  const rawLibraryRef = useRef(rawLibrary);
  rawLibraryRef.current = rawLibrary;
  // Same always-current mirror for the normalized library — lets the
  // playback stats ticker resolve an item's genres (for anime detection)
  // by series-root id without listing `library` in its effect deps (which
  // would reset the 5 s tick timer every poster-warm/refetch).
  const libraryRef = useRef(library);
  libraryRef.current = library;
  /** False until the first library_get for the current session has resolved.
   *  Drives the LibraryView skeleton state — without this we'd flash an
   *  empty-state card during the initial fetch. */
  const [libraryLoaded, setLibraryLoaded] = useState(false);
  /** The fetch failed with nothing to show for this account: not an empty library. */
  const [libraryLoadFailed, setLibraryLoadFailed] = useState(false);
  // App's own flag stays false for a guest (nothing loads), so what a view can
  // conclude from the library needs this. Not a bare `!session`: that is also
  // true before get_session resolves, while a session's library is still coming.
  const libraryKnown = libraryLoaded || (authChecked && !session);

  // ── Active scrobble / RPC / SMTC target ──
  const [activeTarget, setActiveTarget] = useState<ActiveScrobbleTarget | null>(null);
  // Always-current mirror, read by the auto-remove effect (empty deps) so it
  // can tell whether a just-"watched" id is the one CURRENTLY playing - that
  // one's removal is deferred to handleExitPlayback (post-flush) to dodge the
  // progress-write resurrection race.
  const activeTargetRef = useRef(activeTarget);
  activeTargetRef.current = activeTarget;
  // Snapshot of whether the title was ALREADY watched when the current playback
  // began. The auto-remove exit hook fires only on a genuine not-watched to
  // watched TRANSITION, so replaying a title the user chose to KEEP (declined
  // the enable-sweep) is never re-removed. Keyed by root id; { id, wasWatched }.
  const watchedAtStartRef = useRef<{ id: string; wasWatched: boolean } | null>(null);
  /** Whether the active stream's NAME labelled it as HDR/DV content.
   *  Passed to `load_video` as `contentHdrHint` so the engine can pick
   *  the per-load HDR output set (PQ for HDR content, plain SDR
   *  otherwise) while hdr_mode=passthrough. Kept in a ref so the EOS
   *  replay / stream-broken reload sites can re-send the same hint
   *  without threading it through state. */
  const lastHdrHintRef = useRef<boolean>(false);
  /** The active load's per-playlist Live TV forward proxy (mpv `http-proxy`),
   *  null for every normal stream. `http-proxy` is a PER-FILE loadfile option,
   *  so every in-place reload (live auto-retry, recovery-modal Reload, EOS
   *  Replay) has to re-send it or the reload connects direct and a proxy-gated
   *  provider rejects it, leaving the channel unrecoverable without exiting to
   *  the Live grid. Same ref pattern as lastHdrHintRef. */
  const lastProxyUrlRef = useRef<string | null>(null);
  /** The active load's external DASH audio URL (1080p+ trailers), null for
   *  every normal stream. Like `http-proxy` this is a PER-FILE loadfile option,
   *  so an in-place reload that omits it clears `audio-files` and the reloaded
   *  trailer plays silently. Same ref pattern as lastProxyUrlRef. */
  const lastAudioUrlRef = useRef<string | null>(null);
  /** The `startSeconds` the active load was issued with. The reload paths used
   *  to derive their resume offset from the live `time`, which is 0 whenever
   *  the load never produced a frame - exactly the case a reload exists for -
   *  so retrying a failed resume silently restarted the episode from the top.
   *  Used as the fallback when `time` has nothing to say. */
  const lastStartSecondsRef = useRef<number | null>(null);
  /** Per-load token for the OP/ED skip-window resolution chain. That chain is
   *  fire-and-forget and LONG (a 6 s chapter poll, then a possible ffmpeg
   *  fetch, then silence scans over up to 600 s of audio), while
   *  `set_skip_windows` is global state with no file association. Without a
   *  token, the outgoing episode's chain stamps its OP/ED onto whatever is
   *  playing by the time it finally resolves: the next episode auto-seeks at
   *  the previous one's timings. Claimed synchronously before the first await
   *  and re-checked before every stamp. */
  const skipChainSeqRef = useRef(0);
  /** The load token whose detect has SETTLED (ran to its end, or the chain
   *  exited without one); compared against skipChainSeqRef. The tick re-runs
   *  the next-episode pre-scan effect when it moves (nextPrescan.ts). */
  const skipDetectSettledSeqRef = useRef<number | null>(null);
  const [skipDetectSettledTick, setSkipDetectSettledTick] = useState(0);
  /** The running skip chain's serialised `stamp`, while that chain owns the
   *  current load (null otherwise). A mid-play skip-mode change re-stamps
   *  THROUGH it (see restampSkipModes), so it can never race the chain's own
   *  writes. Cleared with the load token (handlePlayStream) and on exit. */
  const liveSkipStampRef = useRef<((note: string) => Promise<void>) | null>(null);
  /** Live per-kind skip modes. Written by the skip chain when it reads
   *  settings at load time AND by the `aura:settings-changed` re-stamp, so a
   *  mode change made mid-load is honoured by whichever of the two writes the
   *  payload last. See the comment at the chain's `modeFor`. */
  const skipModesRef = useRef<{ op: "off" | "prompt" | "auto"; ed: "off" | "prompt" | "auto"; recap: "off" | "prompt" | "auto" }>(
    { op: "auto", ed: "prompt", recap: "prompt" },
  );
  /** The MAL cour the skip chain resolved for the playing episode (and that
   *  episode's addon season / number), for the Next-Up theme prefetch. Null
   *  until resolved, and reset by every load. */
  const skipCourRef = useRef<{
    targetId: string;
    malId: number;
    courEpisode: number | null;
    season: number | null;
    episodeNum: number | null;
    /** The season is split into several MAL entries (skipCourSplit.ts): the
     *  next episode can start the next cour, so it is asked for its own. */
    split: boolean;
  } | null>(null);
  /** The DIRECT (un-proxied) URL of the playing stream, kept for the
   *  PlayerOverlay's Copy / Download / External-player utilities. Cleared
   *  when playback exits. */
  const [activeStreamUrl, setActiveStreamUrl] = useState<string | null>(null);
  /** The currently-playing StreamEntry (not just its url) — the source switcher
   *  matches its "Now Playing" row on this by stable identity, since debrid urls
   *  re-resolve per fetch and wouldn't match a freshly-fetched switcher list. */
  const [currentStream, setCurrentStream] = useState<StreamEntry | null>(null);
  /** External subtitle tracks for the active stream — addon-supplied
   *  .srt/.vtt URLs. Merged with MPV's track-list in the subtitle dropdown. */
  const [activeExternalSubs, setActiveExternalSubs] = useState<ExternalSubtitle[]>([]);
  /** Scoring inputs for the audio auto-select algorithm — populated from
   *  AIOMetadata's `original_language` + `production_countries` at the time
   *  the user picks a stream. Cleared on exit-playback. */
  const [activeScoringMeta, setActiveScoringMeta] = useState<{
    original_language: string | null;
    production_countries: string[];
    genres?: string[];
    country?: string | null;
  } | null>(null);

  const isPlayerActive = activeTarget != null;
  /** True while the "you're closing mid-scrobble" prompt owns the screen — it
   *  renders its own progress, so the floating bar stands down. */
  const [scrobbleClosePromptOpen, setScrobbleClosePromptOpen] = useState(false);
  // The downloads panel is an App-root sibling, so it cannot reach
  // PlayerOverlay's MenuTrackerCtx. Reading the phase here and threading it
  // down as a prop is the same route `subsOpen` takes, and it is what stops a
  // dismissing click on the video from also toggling pause.
  const downloadsPanelPhase = useDownloadsPanelPhase();
  const statusPanelPhase = useStatusPanelPhase();
  // Rust owns the job list; this only subscribes the projection to it.
  useEffect(() => startDownloadsStore(), []);

  // An airing show's next episode listed within a day: ask the stream addons
  // whether it is out already (useAiringStreamCheck.ts). Never while playing.
  useAiringStreamCheck({ library, addons, playing: activeTarget != null });
  // Mirror of PlayerOverlay's auto-hide `controlsVisible` so the sibling
  // PlayerPartyHud pill can fade in lockstep with the player chrome.
  const [playerControlsVisible, setPlayerControlsVisible] = useState(true);
  /** True when the active stream is a Live TV channel (synthetic `iptv:`
   *  target / media_type "tv"). Drives the live carve-outs: no scrubber,
   *  no resume prompt, no scrobble, no history / Continue-Watching write
   *  — an infinite live stream has no meaningful position or completion. */
  const isLivePlayback =
    activeTarget != null &&
    (activeTarget.media_type === "tv" || activeTarget.id.startsWith("iptv:"));

  /** A "Watch Trailer" playback session (synthetic `trailer:<ytId>` target).
   *  Like live TV it has no library record, resume position, or completion —
   *  so it shares every VOD carve-out (no scrobble / history / Continue-
   *  Watching / resume prompt / source switcher). Kept separate from
   *  `isLivePlayback` so the player chrome can show a TRAILER badge (not LIVE)
   *  and the live-only reconnect loop never fires for it. */
  const isTrailerPlayback =
    activeTarget != null && activeTarget.id.startsWith("trailer:");

  // ── Trailer quality state ──
  // `trailerQuality` is the REQUESTED quality (drives the active menu row);
  // `trailerQualityLabel` is what was actually RESOLVED (drives the menu button
  // text — may be lower when the title has no higher rendition). The ytId of
  // the playing trailer is kept in a ref so the in-player quality swap can
  // re-resolve without a stale closure. `trailerResolvingRef` guards against
  // overlapping re-resolves (the state is for the UI loading affordance).
  const [trailerQuality, setTrailerQuality] = useState<string>("1080");
  const [trailerQualityLabel, setTrailerQualityLabel] = useState<string>("");
  // Highest rendition the current trailer offers — gates the quality menu so
  // the user can't pick a resolution that isn't actually available.
  const [trailerMaxHeight, setTrailerMaxHeight] = useState<number>(2160);
  const [isTrailerResolving, setIsTrailerResolving] = useState(false);
  const activeTrailerYtIdRef = useRef<string | null>(null);
  const trailerResolvingRef = useRef(false);
  // The height ACTUALLY playing — so a quality switch that resolves to the same
  // height (e.g. 1440p requested but only 1080p exists) skips the pointless
  // reload instead of stuttering back to the same picture.
  const currentTrailerHeightRef = useRef<number>(0);
  // Guards the "Watch Trailer" button against spam-clicks: the yt-dlp resolve
  // takes 1-3 s, during which the DetailView button is still clickable.
  const trailerLaunchingRef = useRef(false);
  // The ytId whose launch is in flight, as STATE so the clicked button can show
  // a pending affordance. A ref alone can't: it renders nothing. Holding the id
  // rather than a bool is what lets the ONE clicked tile in the anime-extras
  // Trailers grid spin instead of all of them. `setActiveTarget` is the last
  // statement of handlePlayStream's try (see the comment there), so
  // `isPlayerActive` stays false for the whole resolve + load window and the
  // player's own BufferingOverlay cannot cover it. This is the only feedback
  // the user gets between the click and the first frame.
  const [trailerLaunching, setTrailerLaunching] = useState<string | null>(null);
  // One-time yt-dlp fetch (~18 MB) progress, 0-1, or null when not downloading.
  const [trailerDepProgress, setTrailerDepProgress] = useState<number | null>(null);

  // ── Playback hook — gated on activeTarget so the polling fallback only
  //     runs while a stream is loaded.
  const {
    duration, paused, volume, speed, buffering, bufferPct, seekLoading, firstFrameSeen,
    cacheSeconds, demuxEof, seeking: playbackSeeking, cacheSampleAtRef, loadEpochRef,
    streamBroken, setStreamBroken,
    togglePause, seekRelative, seekAbsolute, commitVolume, commitSpeed,
    notifyNewLoad, logLoadEvent,
    watchedElapsedRef,
    positionOwnedRef,
    streamTruncated, streamTruncatedRef, lastSanePosRef,
    truncatedRunout, cacheEndRef,
    undecodableRef,
  } = usePlayback(isPlayerActive, isTrailerPlayback);
  /** Bumped by every handlePlayStream call and by exit, so a play that is
   *  still re-reading a stale source (below) stands down when anything newer
   *  happened meanwhile. */
  const playRequestRef = useRef(0);
  /** The play re-reading an old link right now (handlePlayStream), with the
   *  play request that owns it. The state drives the stream row's pending
   *  look (DetailView); the ref is what a repeat click is checked against.
   *  Cleared by its owner when the re-read ends, by any newer play and by
   *  exit, so it can never outlive the play it describes. */
  const linkRefreshRef = useRef<(LinkRefreshPending & { playRequest: number }) | null>(null);
  const [linkRefresh, setLinkRefresh] = useState<LinkRefreshPending | null>(null);
  const clearLinkRefresh = useCallback((owner?: number) => {
    const cur = linkRefreshRef.current;
    if (!cur || (owner != null && cur.playRequest !== owner)) return;
    linkRefreshRef.current = null;
    setLinkRefresh(null);
  }, []);

  // Live view of the playhead (playbackClock.tsx). ownedTime (below) and the
  // Watch-Together bridge read it rather than closing over a value, so their
  // identities stay stable.
  const wtTimeRef = playbackTimeRef;
  const durationLiveRef = useRef(duration); durationLiveRef.current = duration;
  /** `time`, but only when it is known to belong to the file currently loaded
   *  - null during a load, before mpv has confirmed the new file is open.
   *
   *  EVERY "where should I resume from" decision must go through this. Read
   *  raw, `time` can still be holding the PREVIOUS episode's playhead (see
   *  positionOwnedRef), which is how a retry of a failed episode advance
   *  resumed an unwatched episode at 91% and dropped the viewer on its end
   *  card. There were three independent copies of the raw read; one helper so
   *  a fourth cannot drift in.
   *
   *  It also applies the TRUNCATION rule, for the same "one place" reason. On
   *  a stream whose origin dropped the body, mpv's keep-open
   *  `seek_to_last_frame()` parks `time-pos` at `duration`, so a resume built
   *  on the live playhead restarts the title at its end. `lastSanePosRef` is
   *  the last position observed while the data was real. Keeping this inside
   *  the helper is what stops the rule from being applied at three of the four
   *  resume sites and forgotten at the fourth (the source switcher). */
  const ownedTime = useCallback(
    () => (positionOwnedRef.current
      ? (streamTruncatedRef.current ? lastSanePosRef.current : wtTimeRef.current)
      : null),
    [positionOwnedRef, streamTruncatedRef, lastSanePosRef],
  );

  // ── Watch-Together ──────────────────────────────────────────────────────
  // Refs the playback bridge reads, so the bridge is registered ONCE and never
  // captures a stale closure. The bridge drives local playback only through
  // the existing seek/pause controls (raw → no re-broadcast). See
  // src/watchTogether/. The broadcast-wrapped controls below are what the
  // on-screen controls + keybindings call (NOT programmatic/internal pauses).
  const wtPausedRef = useRef(paused); wtPausedRef.current = paused;
  const wtSpeedRef = useRef(speed); wtSpeedRef.current = speed;
  const wtFirstFrameRef = useRef(firstFrameSeen); wtFirstFrameRef.current = firstFrameSeen;
  const wtTargetRef = useRef(activeTarget); wtTargetRef.current = activeTarget;
  const wtSeekRef = useRef(seekAbsolute); wtSeekRef.current = seekAbsolute;
  /** A member's check, 1.5 s after the countdown, that the room really started. */
  const wtCountdownReconcileRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (wtCountdownReconcileRef.current) clearTimeout(wtCountdownReconcileRef.current);
  }, []);
  /** The held position this player was last sent to exactly (see apply). */
  const wtStagedSeekRef = useRef<number | null>(null);
  /** Follow the host to another episode (set below, where Next-Up lives). */
  const wtFollowRef = useRef<(t: {
    metaId: string; mediaType: string | null; videoKey: string | null;
    title: string | null; streamKey: string | null;
  }) => void>(() => openRoomVideo());
  const wtTogglePauseRef = useRef(togglePause); wtTogglePauseRef.current = togglePause;
  // RAW speed setter for the bridge's remote-apply path (sets the engine speed
  // WITHOUT broadcasting — apply() is applying, not originating).
  const wtCommitSpeedRef = useRef(commitSpeed); wtCommitSpeedRef.current = commitSpeed;
  /** The position to tell the party we are at.
   *
   *  While a load is in flight `time` is 0 (see positionOwnedRef), and 0 is a
   *  catastrophic thing to broadcast: an in-sync follower reads it as a
   *  twenty-minute backward drift and seeks the whole room to 00:00.
   *  `lastStartSecondsRef` is the right stand-in because it is the offset the
   *  IN-FLIGHT load was issued with, i.e. where this player is about to be -
   *  0 for a fresh episode (correct), the pre-swap playhead for a source swap
   *  (correct), the break point for a retry (correct).
   *
   *  Distinct from the leader TICK, which skips entirely while loading
   *  (`LocalPlayback.loading`): a tick is an unprompted "here is my playhead"
   *  and we have none, whereas a control frame is the user doing something and
   *  must carry both the action and a position the room can trust.
   *
   *  Reads REFS, never `time`, so it is stable for the lifetime of the
   *  component. Built on `ownedTime()` first, it inherited that callback's
   *  per-tick identity and made every control it is a dep of churn ~30x/sec -
   *  which re-subscribed the `smtc-event` listener (whose effect deps include
   *  wtTogglePause) at the same rate, with a listener-less gap on each pass. */
  const wtPosition = useCallback(
    () => {
      if (!positionOwnedRef.current) return lastStartSecondsRef.current ?? 0;
      // Same truncation rule as ownedTime(), and for a louder reason: this
      // value is BROADCAST. mpv's keep-open `seek_to_last_frame()` parks the
      // playhead at `duration` on a dropped stream, so a leader whose source
      // cut out would seek every in-sync member of the room to the end of the
      // episode. Refs only, so the callback identity stays stable.
      if (streamTruncatedRef.current) {
        return lastSanePosRef.current ?? wtTimeRef.current;
      }
      return wtTimeRef.current;
    },
    [positionOwnedRef, streamTruncatedRef, lastSanePosRef],
  );
  // `togglePause` is a relative, fire-and-forget command and the observed
  // `paused`/`wtPausedRef` only update on the next MPV event — so a remote
  // apply that toggles against the lagging ref can desync when two control
  // frames land inside the event round-trip. Track the INTENDED pause state,
  // updated SYNCHRONOUSLY on every command, and reconcile it from the real
  // state when that actually changes, and when a new file shows: a pause the last
  // one never got round to reporting would otherwise read as this one's.
  const wtIntendedPausedRef = useRef(paused);
  useEffect(() => { wtIntendedPausedRef.current = paused; }, [paused, firstFrameSeen]);
  // The leader's chosen stream (label + match key), stashed in handlePlayStream
  // so the bridge can broadcast it to the party.
  const wtStreamRef = useRef<{ label: string | null; key: string | null }>({ label: null, key: null });
  // Set when the leader starts a party stream — staging is armed once the
  // first frame lands (see the effect below).
  const wtPendingStageRef = useRef(false);
  // Set when a member opens the party's own stream: their start position was
  // read before the load, so the room has moved on by the first frame.
  const wtJoinLoadRef = useRef(false);
  // The title the ROOM put this player some way into (useScrobble).
  const wtPlacedRef = useRef<string | null>(null);
  // This member's own speed while the host's is on their player, else null.
  const wtOwnSpeedRef = useRef<number | null>(null);
  // What was playing here when the running cast started (null with no cast).
  const castTitleRef = useRef<string | null>(null);
  const castSessionRef = useRef<CastSession | null>(null);
  /** The party's hands are off this player: its title is going to the TV, or is
   *  on it with this player parked behind. */
  const castHoldsPlayer = () => {
    const c = castSessionRef.current;
    if (c == null) return false;
    if (c.connectingId != null) return castTitleRef.current != null && castTitleRef.current === wtTargetRef.current?.id;
    return c.activeDevice != null && c.isParked();
  };
  const wtStalledRef = useRef(buffering); wtStalledRef.current = buffering;
  // handleExitPlayback, declared far below. The bridge is registered once.
  const wtExitPlaybackRef = useRef<() => void>(() => {});
  const reactiveParty = useWatchTogether();
  // Tell Rust whether we're an in-sync party MEMBER (leader OR follower), so the
  // pause-on-minimise and minimize-to-tray paths SKIP the pause for us and we
  // keep playing while hidden — staying in sync with the party. A paused follower
  // desyncs (drift ticks can't resume it); a paused leader falls behind the
  // still-playing room and snaps everyone back on restore (and stops ticking).
  // User-chosen policy: both roles keep playing while minimized. It holds through
  // a reconnect too: a host minimising during a relay blip would pause locally,
  // and their return would then pause the whole room.
  const partyKeepAlive = isPartyPlaybackLive();
  // Wider than keep-alive: in (or joining, or reconnecting to) ANY room, in sync
  // or not. Rust keeps the page visible in the tray while this is true, because
  // the room's WebSocket keepalive, reconnect backoff and drift ticks are page
  // timers that a hidden page would have clamped (window_logic "Tray webview
  // parking"). "error" and "not-found" are terminal: no socket, no timers.
  const partyInRoom =
    reactiveParty.status === "connecting" || reactiveParty.status === "connected";
  // mpv keeps its speed across files, so off the party's title the host's would
  // stay on everything this member plays next. A member who became the host keeps
  // what the room has, from title to title, until they close the player or leave.
  const partyHosting = partyInRoom && reactiveParty.isLeader && activeTarget != null;
  useEffect(() => {
    const own = wtOwnSpeedRef.current;
    if (own == null || partyKeepAlive || partyHosting) return;
    wtOwnSpeedRef.current = null;
    wtSpeedRef.current = own;
    wtCommitSpeedRef.current(own);
  }, [partyKeepAlive, partyHosting]);
  useEffect(() => {
    invoke("set_party_keep_alive", { active: partyKeepAlive, inRoom: partyInRoom }).catch(() => {});
  }, [partyKeepAlive, partyInRoom]);
  // Leave any watch party when the signed-in identity CHANGES (sign-out or
  // account switch). Otherwise the party WebSocket + our cid survive into the
  // next account — leaking the old identity (and its leader crown) into a fresh
  // session. Fires only on a real identity change (not initial login), and is a
  // no-op when not in a party. Covers every logout path via the one `session`
  // signal rather than patching each call site.
  const prevAuthKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const key = session?.auth_key ?? null;
    const prev = prevAuthKeyRef.current;
    prevAuthKeyRef.current = key;
    if (prev !== null && prev !== key && getWatchState().status !== "idle") {
      leaveRoom();
    }
  }, [session]);
  useEffect(() => {
    setPlaybackBridge({
      getLocal: () => {
        // Live TV / trailers NEVER participate in the party: report a null
        // videoKey so the party can't sync/establish/stage on them (sync is
        // keyed on videoKey agreement, so a null key cascades through every
        // gate). A trailer is a private side-trip — it must not hijack the room.
        const t = wtTargetRef.current;
        const isLive =
          t != null &&
          (t.media_type === "tv" || t.id.startsWith("iptv:") || t.id.startsWith("trailer:"));
        return {
          paused: wtPausedRef.current,
          intendedPaused: wtIntendedPausedRef.current,
          stalled: wtStalledRef.current,
          // Safe to call here even though this bridge is registered ONCE:
          // wtPosition reads refs only, so it never freezes a stale `time`.
          position: wtPosition(),
          // Tell the store that position may be a projection, not a playhead:
          // it is where this load is about to land, which is the right thing
          // for a control frame to carry but NOT something to tick at the room
          // unprompted. The leader timer skips on this.
          // Until its first frame: an open file that has none yet still sits at 0.
          // And behind a cast of this title: the player is parked where the cast
          // began, so a reconnect must not call the room back there.
          loading: !positionOwnedRef.current || !wtFirstFrameRef.current
            || castHoldsPlayer() || castSessionRef.current?.isParked() === true,
          speed: wtSpeedRef.current,
          videoKey: isLive ? null : (t?.id ?? null),
          metaId: isLive ? null : (t?.series_id ?? t?.id ?? null),
          mediaType: isLive ? null : (t?.media_type ?? null),
          title: isLive ? null : (t?.name ?? null),
          streamLabel: isLive ? null : wtStreamRef.current.label,
          streamKey: isLive ? null : wtStreamRef.current.key,
        };
      },
      apply: (remotePaused: boolean, position: number, speed: number) => {
        // The TV is playing and this player is parked behind it: resuming it
        // here would play the sound twice. It catches up when the cast ends.
        // Only for the title on the TV: a cast left running across a title
        // change must not cut this player off from the room.
        if (castHoldsPlayer()) return;
        // A held stream lands on the host's exact frame (the film may open on
        // its first shot); a running one is close enough within 0.4 s. The
        // exact seek is made ONCE per held position: a file whose first frame
        // sits a little past it (or a playhead not yet updated after the seek)
        // would otherwise be sent back on every state frame of the wait.
        const held = remotePaused && getWatchState().staging;
        if (!held) wtStagedSeekRef.current = null;
        const off = Math.abs(wtTimeRef.current - position);
        if (held && off > 0.05 && off <= 0.4) {
          if (wtStagedSeekRef.current !== position) {
            wtStagedSeekRef.current = position;
            wtSeekRef.current(position);
          }
        } else if (off > 0.4) {
          if (held) wtStagedSeekRef.current = position;
          wtSeekRef.current(position);
        }
        // The host is replaying, or went back: the end screen would stay over it.
        // Against the MEDIA end, where the end screen came up: a container can run
        // half a minute past it, and the host's last tick then closed it for good.
        if (durationRef.current > 0 && position < eosEnd(durationRef.current) - 10) setEosActive(false);
        // Carried over a stretch nobody here watched (useScrobble `roomPlacedRef`).
        if (position > wtTimeRef.current + 30) wtPlacedRef.current = wtTargetRef.current?.id ?? null;
        if (wtIntendedPausedRef.current !== remotePaused) {
          wtTogglePauseRef.current();
          wtIntendedPausedRef.current = remotePaused;
        }
        // Match the leader's speed so we don't outpace/lag them and re-seek
        // forever. RAW setter (no re-broadcast). Guard + epsilon avoid a
        // redundant set_speed every drift tick.
        if (Number.isFinite(speed) && speed > 0 && Math.abs(wtSpeedRef.current - speed) > 0.01) {
          wtOwnSpeedRef.current ??= wtSpeedRef.current;
          wtSpeedRef.current = speed;
          wtCommitSpeedRef.current(speed);
        }
      },
      openVideo: ({ metaId, mediaType, videoKey, title }) => {
        // Land the member directly on the title's stream picker. DetailView
        // only mounts while the player is inactive, so a member who is already
        // watching something leaves that first, through the REAL exit: it alone
        // ends fullscreen, stops mpv and saves their progress.
        if (wtTargetRef.current) {
          setEosEpisodesOpen(false);
          setNextUpInfo(null);
          wtExitPlaybackRef.current();
        }
        // After the exit has read it: the exit is still awaiting stop_video, and
        // must not replace the hint below with the episode being left.
        episodeHintSeqRef.current += 1;
        // A new generation even for the title already open: its page takes
        // these hints only as it mounts.
        detailGenRef.current += 1;
        setSelectedRect(null);
        setSelectedMeta({
          id: metaId, name: title ?? "", media_type: mediaType ?? "movie",
          poster: null, background: null, fanart: null, backdrop: null,
          logo: null, release_info: null, description: null, imdb_rating: null, genres: [],
        });
        // The party's episode, not the one this member was last on.
        setIgnoreResumeOnNextOpen(true);
        if (videoKey) setLastPlayedEpisodeId(videoKey);
        setOpenInStreamsMode(true);
        setPartyAutoPlay(true);
        setWatchPanelOpen(false);
      },
      followVideo: (target) => wtFollowRef.current(target),
    });
    return () => setPlaybackBridge(null);
  }, []);
  // Pause and hold this stream for the party. Offline only the pause lands: the
  // welcome, or the effect below, tells the room once we are back.
  const wtHoldForParty = () => {
    if (!wtIntendedPausedRef.current) {
      togglePause();
      wtIntendedPausedRef.current = true;
    }
    // Every load starts playing and the hold lands on its first frame, a beat
    // past where it began: go back to that exact point (the start, or the
    // resume point), so the party starts on the film's first frame and nobody
    // loses an opening shot. An absolute seek is exact in mpv.
    const start = lastStartSecondsRef.current ?? 0;
    if (Math.abs(wtTimeRef.current - start) > 0.02) wtSeekRef.current(start);
    startPartyStream(start);
  };
  // Stage the leader's stream once it's actually showing (pause + tell the
  // party). Pausing on the first frame rather than at load avoids racing the
  // loadfile critical section.
  useEffect(() => {
    if (!firstFrameSeen) return;
    const w = getWatchState();
    // A host whose socket is reconnecting is still the host. Read as a member,
    // a held stream that reloaded in that window came back playing, and the
    // reconnect then released the hold for everyone.
    const leading = w.isLeader && (w.status === "connected" || w.status === "connecting");
    const pendingStage = wtPendingStageRef.current;
    const joined = wtJoinLoadRef.current;
    wtJoinLoadRef.current = false;
    if (!leading || w.status === "connected") wtPendingStageRef.current = false;
    if (leading && (pendingStage || ((w.amStaging || w.staging) && isPartyPlaybackLive()))) {
      // Leader establishing a NEW party stream, or reloading / swapping the source
      // of the one they are still holding (or were handed mid-hold, while it
      // loaded): pause + stage it for the party.
      wtHoldForParty();
    } else if (leading) {
      if (!wtPendingStageRef.current) setPreparingPartyStage(false);
      // The leader reloaded or swapped the source of the running party stream.
      // The room follows THEM, so tell it where they came back and which source
      // it is now, and never snap them to a room state they wrote themselves.
      // A member crowned while their join was loading is the exception: the
      // room is ahead of them, so they catch up to it first.
      if (joined) resyncToRoom(true);
      else if (w.inSync) notifyLocalControl();
    } else {
      setPreparingPartyStage(false);
      // A member who just joined the party's title — now that the stream has a
      // decodable frame, snap to the room's live state (pause if staging, or
      // seek to the current play-head). No-op unless we're in sync.
      resyncToRoom();
    }
  }, [firstFrameSeen]);
  // Leaving the player ends any load the waiting room was covering.
  useEffect(() => {
    if (!isPlayerActive) setPreparingPartyStage(false);
  }, [isPlayerActive]);
  // The first frame landed while the host was reconnecting: stage it now.
  useEffect(() => {
    if (reactiveParty.status !== "connected" || !firstFrameSeen || !wtPendingStageRef.current) return;
    wtPendingStageRef.current = false;
    if (getWatchState().isLeader && activeTarget) wtHoldForParty();
  }, [reactiveParty.status]);
  // While the party is staging AND we're on the staged title, normal
  // play/pause/seek must NOT override the "Start now" hold — only wtStartParty
  // (the host's "Start now" / the auto-start) releases it. A member off watching
  // something else (not in sync) keeps full control. Reads live module state so
  // it's always fresh (no stale-closure dep needed).
  const wtStagedHold = useCallback(() => {
    const w = getWatchState();
    return w.staging && w.inSync && !w.hostAway;
  }, []);
  // A NON-leader in sync with the party is locked out of transport entirely —
  // the leader controls playback. Suppress the LOCAL action too (not just the
  // broadcast, which notifyLocalControl already drops) so a follower can't
  // desync themselves via a button / keybinding / video click. A follower
  // watching something else (not in sync) keeps full control of their own
  // playback.
  const wtFollowerLocked = useCallback(() => {
    const w = getWatchState();
    return w.status === "connected" && !w.isLeader && w.inSync && !w.hostAway;
  }, []);
  /** True when this player may not change episode on its own: a synced follower
   *  would fall off the party's title with no way back but Join, and nobody
   *  moves on while the room is held. Says why, since the press came from a
   *  button that otherwise works. */
  const partyHoldsEpisode = useCallback(() => {
    const follower = wtFollowerLocked();
    if (!follower && !wtStagedHold()) return false;
    showPartyToast(follower ? "The host picks what plays next" : "Start the party first");
    return true;
  }, [wtStagedHold, wtFollowerLocked]);
  /** The party's title is on this member's TV, and this player is parked where
   *  that began: its own controls would start it beside the TV and take the room
   *  back there. Still so while that cast ends or moves to another TV. */
  const wtBehindCast = useCallback(
    () => castSessionRef.current?.isParked() === true && isPartyPlaybackLive(), [],
  );
  /** The cast those controls drive instead, once it is up. */
  const wtLiveCast = () => {
    const c = castSessionRef.current;
    return c?.activeDevice != null && c.connectingId == null ? c : null;
  };
  /** Start the room from a player parked behind a cast: where the TV is. */
  const startRoomFromCast = () => {
    const c = wtLiveCast();
    c?.resumeTv();
    notifyLocalControl({ paused: false, position: c?.tvPosition() ?? getPartyStartPosition() ?? wtPosition() });
  };
  const castHintAtRef = useRef(0);
  const showCastHint = useCallback(() => {
    if (!wtLiveCast()) return; // ending, or on its way to another TV: it is over in a moment
    const now = performance.now();
    if (castHintAtRef.current > 0 && now - castHintAtRef.current < 4000) return;
    castHintAtRef.current = now;
    showPartyToast("Use the cast controls while your TV is playing");
  }, []);
  const wtTogglePause = useCallback(() => {
    if (wtStagedHold() || wtFollowerLocked()) return;
    if (wtBehindCast()) {
      const w = getWatchState();
      // The room was paused before the cast began, and only its host can start it.
      if (w.status === "connected" && w.isLeader && w.roomPaused && wtLiveCast()) startRoomFromCast();
      else wtLiveCast()?.togglePlayPause();
      return;
    }
    const next = !wtIntendedPausedRef.current;
    togglePause();
    wtIntendedPausedRef.current = next;
    notifyLocalControl({ paused: next, position: wtPosition() });
  }, [togglePause, wtStagedHold, wtFollowerLocked, wtBehindCast, wtPosition]);
  const wtSeekAbsolute = useCallback((t: number) => {
    if (wtStagedHold() || wtFollowerLocked()) return;
    if (wtBehindCast()) { showCastHint(); return; }
    seekAbsolute(t);
    notifyLocalControl({ paused: wtIntendedPausedRef.current, position: t });
  }, [seekAbsolute, wtStagedHold, wtFollowerLocked, wtBehindCast, showCastHint]);
  const wtSeekRelative = useCallback((d: number) => {
    if (wtStagedHold() || wtFollowerLocked()) return;
    if (wtBehindCast()) { wtLiveCast()?.seekBy(d); return; }
    const w = getWatchState();
    const target = Math.max(0, wtPosition() + d);
    // Leading the party: an exact seek, like the one the others make. A relative
    // one lands on a keyframe, up to several seconds from the target they are told.
    if (w.status === "connected" && w.isLeader && w.inSync) seekAbsolute(target);
    else seekRelative(d);
    notifyLocalControl({ paused: wtIntendedPausedRef.current, position: target });
  }, [seekRelative, seekAbsolute, wtStagedHold, wtFollowerLocked, wtBehindCast, wtPosition]);
  // mpv pauses itself to step a frame, so the room has to hear a pause. Once:
  // the key repeats, and the resume carries the final position anyway.
  const wtFrameStep = useCallback((forward: boolean) => {
    if (wtStagedHold() || wtFollowerLocked()) return;
    if (wtBehindCast()) { showCastHint(); return; }
    invoke("frame_step", { forward }).catch(() => {});
    if (wtIntendedPausedRef.current) return;
    wtIntendedPausedRef.current = true;
    notifyLocalControl({ paused: true, position: wtPosition() });
  }, [wtStagedHold, wtFollowerLocked, wtBehindCast, showCastHint, wtPosition]);
  // Playback-speed change. A follower is locked out (the leader controls
  // playback); the leader broadcasts the new speed so everyone matches it —
  // otherwise followers stay at 1x and constantly re-seek to chase the host.
  const wtCommitSpeed = useCallback((s: number) => {
    if (wtFollowerLocked()) return;
    if (wtBehindCast()) { showCastHint(); return; }
    commitSpeed(s);
    wtOwnSpeedRef.current = null;
    wtSpeedRef.current = s;
    notifyLocalControl({ paused: wtIntendedPausedRef.current, position: wtPosition(), speed: s });
  }, [commitSpeed, wtFollowerLocked, wtBehindCast, showCastHint, wtPosition]);
  // Start the party (unpause + clear staging) — the leader's "Start now"
  // override, also called by the auto-start effect once everyone's ready.
  // Bypasses the staging gate above (we're the one releasing it): clears
  // localStaging first, then unpauses RAW + broadcasts play (broadcastControl
  // recomputes staging=false now that localStaging is off).
  const wtStartParty = useCallback(() => {
    setLocalStaging(false);
    // Behind a cast this player stays parked: it resumes when the cast ends.
    if (wtBehindCast()) { startRoomFromCast(); return; }
    if (wtIntendedPausedRef.current) {
      togglePause();
      wtIntendedPausedRef.current = false;
    }
    notifyLocalControl({ paused: false, position: wtPosition() });
  }, [togglePause, wtBehindCast, wtPosition]);
  // The host's start button: a synced countdown on a relay that has one, else
  // the start at once (as before).
  // `countdown` false is the host's "Start now" (binging a series: no show).
  const wtBeginStart = useCallback((countdown = true) => {
    if (getWatchState().countdownAt != null) return;
    if (!countdown || !startPartyCountdown()) wtStartParty();
  }, [wtStartParty]);
  // The countdown's last beat, on every client at the same moment (the relay
  // set it on its own clock). The host starts the party; a held member starts
  // its own player then too, so nobody waits a relay hop behind the host. The
  // host's start frame that follows finds them already playing in place.
  useEffect(() => {
    const at = reactiveParty.countdownAt;
    if (at == null || !reactiveParty.staging) return;
    if (!reactiveParty.amStaging && (!reactiveParty.inSync || reactiveParty.hostAway)) return;
    const timer = setTimeout(() => {
      const w = getWatchState();
      if (w.countdownAt == null || !w.staging) return;
      if (w.amStaging) { wtStartParty(); return; }
      if (!w.inSync || w.hostAway || castHoldsPlayer() || !wtFirstFrameRef.current) return;
      if (wtIntendedPausedRef.current) {
        wtTogglePauseRef.current();
        wtIntendedPausedRef.current = false;
      }
      // The host's start should follow within a relay hop. If the room is
      // still held well after (the host dropped, the start was lost, or a late
      // cancel arrived), go back to the room's state rather than play on alone.
      // Not cleared when the countdown changes: a cancel is what it is for.
      if (wtCountdownReconcileRef.current) clearTimeout(wtCountdownReconcileRef.current);
      wtCountdownReconcileRef.current = setTimeout(() => {
        wtCountdownReconcileRef.current = null;
        const r = getWatchState();
        if (r.staging && r.inSync && !r.amStaging) resyncToRoom();
      }, 1500);
    }, Math.max(0, at - performance.now()));
    return () => clearTimeout(timer);
  }, [reactiveParty.countdownAt, reactiveParty.staging, reactiveParty.amStaging, reactiveParty.inSync,
    reactiveParty.hostAway, wtStartParty]);
  // NB: NO auto-start. Even once every member is on the party's stream, playback
  // stays staged (paused) until the HOST presses "Start now" (wtStartParty, the
  // PlayerPartyHud onStart). This is deliberate — the leader controls the start.
  // Tell the room what we're watching whenever the active title changes (so
  // presence + sync-gating stay current). Fires after the ref updates.
  useEffect(() => {
    notifyLocalVideo();
  }, [activeTarget?.id]);
  // Open the room panel from PlayerOverlay's More menu.
  const [watchPanelOpen, setWatchPanelOpen] = useState(false);
  useEffect(() => {
    const open = () => setWatchPanelOpen(true);
    // An invite link (aura://party/CODE): the panel shows the code, the
    // member decides (useDeepLinkRouting).
    const invite = (e: Event) => {
      const code = (e as CustomEvent<{ code?: string }>).detail?.code;
      if (!code) return;
      setPendingInvite(code);
      setWatchPanelOpen(true);
    };
    window.addEventListener("aura:open-watch-together", open);
    window.addEventListener("aura:party-invite", invite);
    return () => {
      window.removeEventListener("aura:open-watch-together", open);
      window.removeEventListener("aura:party-invite", invite);
    };
  }, []);

  // ── Detail-view state (selected meta + click-rect for shared-element open) ──
  // Restored from the session route on reload (no rect → opens without the
  // shared-element zoom, which is correct: there's no originating card).
  const [selectedMeta, setSelectedMeta] = useState<MetaPreview | null>(
    () => loadSessionRoute()?.detail ?? null,
  );
  const [selectedRect, setSelectedRect] = useState<DOMRect | null>(null);
  // Exit fade: closeDetail nulls selectedMeta at once (the Escape chain, the
  // session route and everything else see "closed" immediately), while
  // `detailExit` keeps the SAME DetailView instance mounted for
  // DETAIL_EXIT_MS with `closing` set so it can fade over the page beneath.
  // `detailGenRef` is the open generation, part of DetailView's key: the
  // leaving copy keeps its generation (no remount through the fade), and any
  // open after a close gets a fresh one, so reopening the same title during
  // the fade mounts a NEW instance rather than reviving the leaving one.
  const selectedMetaRef = useRef(selectedMeta);
  selectedMetaRef.current = selectedMeta;
  const detailGenRef = useRef(0);
  const [detailExit, setDetailExit] = useState<{ meta: MetaPreview; gen: number } | null>(null);

  // Persist the browse route (active tab + open detail) on every change so a
  // webview reload can restore it. Cheap — a small JSON write to sessionStorage.
  useEffect(() => {
    saveSessionRoute({ view: activeView, detail: selectedMeta });
  }, [activeView, selectedMeta]);

  // ── Catalog deep-view state (clicking "View All" on Home) ──
  // Holdover from the old "View All → catalog deep view" navigation.
  // The View-All popup is local to DiscoveryRow now (no parent state),
  // so nothing currently writes a non-null value here. The state is
  // kept (always null) so the existing conditionals scattered through
  // the App body / RPC handler / Discord-scene logic don't need to
  // be untangled in one go — they all read it as null and skip.
  // (CatalogTarget lives in src/app/appHelpers.ts.)
  const [activeCatalog, setActiveCatalog] = useState<CatalogTarget | null>(null);

  /** When true, DetailView's next mount ignores the state.video_id
   *  resume hint — used by every entry point EXCEPT Continue Watching
   *  cards. Series clicks open at S01E01 (episodes panel); only CW
   *  cards jump to the resume-from-streams view, since that's their
   *  whole purpose. Inverted from earlier default at the user's
   *  request — search / catalog / library / hero / history / calendar
   *  all preferred the episodes-list-first behaviour. */
  const [ignoreResumeOnNextOpen, setIgnoreResumeOnNextOpen] = useState(true);

  /** When true, DetailView's next mount opens directly in STREAMS mode
   *  for the supplied `openOnEpisodeId`, skipping the episodes-list
   *  intermediate step. Used by the EOS Spotlight's EpisodePanel
   *  single-click flow (2026-05-20): the user picks an episode from
   *  the in-player panel, App bounces them out to DetailView, and
   *  rather than landing on the episodes list (one extra click) they
   *  land directly on the streams panel for the chosen episode. Highest
   *  precedence over openOnEpisodeId/resumeVideoId default branches in
   *  DetailView's panelMode init. One-shot — consumed via
   *  `onConsumeOpenInStreamsMode` on the next render so a stale flag
   *  doesn't bleed into a later unrelated open. */
  const [openInStreamsMode, setOpenInStreamsMode] = useState(false);
  const consumeOpenInStreamsMode = useCallback(() => setOpenInStreamsMode(false), []);
  /** A Watch Party "Join & sync" open (the party bridge's openVideo): the
   *  page plays the host's stream by itself once the member's list has it.
   *  One-shot like the hint above. */
  const [partyAutoPlay, setPartyAutoPlay] = useState(false);
  const consumePartyAutoPlay = useCallback(() => setPartyAutoPlay(false), []);

  /** Default open: ignores the resume hint. Used by every surface that
   *  isn't a CW tile (search / catalog / library / hero / history /
   *  calendar / detail card overlays). Series open on the episode
   *  list at S01E01. */
  const openDetail = useCallback((meta: MetaPreview) => {
    setIgnoreResumeOnNextOpen(true);
    const el = document.querySelector<HTMLElement>(
      `[data-meta-card="${CSS.escape(`${meta.media_type}:${meta.id}`)}"]`
    );
    setSelectedRect(el ? el.getBoundingClientRect() : null);
    setSelectedMeta(meta);
  }, []);

  /** Continue-Watching open: HONOURS the resume hint, jumping straight
   *  to the streams panel for the last-watched episode. The whole
   *  point of a CW card is "pick up where you left off." */
  const openDetailFromCW = useCallback((meta: MetaPreview) => {
    setIgnoreResumeOnNextOpen(false);
    const el = document.querySelector<HTMLElement>(
      `[data-meta-card="${CSS.escape(`${meta.media_type}:${meta.id}`)}"]`
    );
    setSelectedRect(el ? el.getBoundingClientRect() : null);
    setSelectedMeta(meta);
  }, []);

  /** Dismiss the detail page. There is no navigation trail to unwind: a Related
   *  tile searches for the title it names rather than opening it in place, so
   *  the detail page is only ever one level deep.
   *
   *  This is the ONLY place selectedMeta goes null, and the exit fade relies
   *  on it: a path that nulls it elsewhere simply gets no fade. */
  const closeDetail = useCallback(() => {
    const leaving = selectedMetaRef.current;
    if (leaving) {
      setDetailExit({ meta: leaving, gen: detailGenRef.current });
      detailGenRef.current += 1;
    }
    setSelectedMeta(null);
    setSelectedRect(null);
    setIgnoreResumeOnNextOpen(true);
  }, []);

  // Drop the leaving copy once its fade is done. A timer, not transitionend,
  // so a missed event (Play started, window hidden, reduced motion) can never
  // strand it.
  useEffect(() => {
    if (!detailExit) return;
    const t = window.setTimeout(() => setDetailExit(null), DETAIL_EXIT_MS + 80);
    return () => clearTimeout(t);
  }, [detailExit]);
  // A new open supersedes any fade still running.
  useEffect(() => {
    if (selectedMeta) setDetailExit(null);
  }, [selectedMeta]);
  // What the detail overlay renders: the open title, else the leaving copy.
  const detailShown = selectedMeta
    ? { meta: selectedMeta, gen: detailGenRef.current }
    : detailExit;

  /** Stream → MPV bridge: route the URL through the streaming bridge then
      load_video. Sets activeTarget so scrobble/RPC/SMTC light up.
      `target.id` is the EPISODE id for series/anime (e.g. `kitsu:12345:1`)
      so scrobbling and external-subtitle lookups key off the right entry.

      External subtitles are NOT auto-added here. We used to fan them out
      synchronously right after load_video, which hammered MPV with up to
      ~50 `sub-add` commands while it was still negotiating the HTTPS
      stream, so playback would silently fail to start. The
      `auto-load-external-subs` effect below only runs AFTER MPV reports a
      non-zero duration (i.e. the main file is actually playing) and is
      capped to 5 tracks with the non-blocking `auto` flag. */
  //  The body lives in src/app/playStream.ts. `ctx` is built from THIS
  //  render's closure on every call (never at creation, so nothing declared
  //  below is read before it exists), and the deps are unchanged: the moved
  //  code sees exactly the values the inline body saw.
  const handlePlayStream = useCallback(
    (requested: StreamEntry, target: PlayStreamTarget, opts?: PlayStreamOpts) =>
      playStream({
        activeTargetRef, addons, addonsRef, clearLinkRefresh, durationRef, isFullscreenRef,
        lastAudioUrlRef, lastHdrHintRef, lastProxyUrlRef, lastStartSecondsRef, library, libraryRef,
        linkRefreshRef, liveSkipStampRef, logLoadEvent, nextUpTimingRef, notifyNewLoad,
        playRequestRef, positionOwnedRef, selectedMeta, setActiveScoringMeta, setActiveStreamUrl,
        setActiveTarget, setCurrentStream, setLinkRefresh, setPendingResume,
        setSkipDetectSettledTick, skipChainSeqRef, skipCourRef, skipDetectSettledSeqRef,
        skipModesRef, watchedAtStartRef, wtJoinLoadRef, wtPendingStageRef, wtPlacedRef, wtStreamRef,
      }, requested, target, opts),
    [closeDetail, selectedMeta, library]
  );

  // ── Subtitle picker overlay ──
  // Declared ahead of the hash below, which reads it.
  const [subsOpen, setSubsOpen] = useState(false);

  // ── Playing-file hash ─────────────────────────────────────────────────
  // The OpenSubtitles hash and exact byte size of the playing file, from ONE
  // `compute_opensubtitles_hash` per stream url: two ranged GETs in a plain
  // async command on the tokio runtime, never on the mpv engine thread
  // (CLAUDE.md landmine 11). Two readers: the addon subtitle fetch below (the
  // `videoHash` / `videoSize` extras) and SubtitlePicker's OpenSubtitles
  // search (`moviehash` / `moviebytesize`), which used to compute its own copy
  // when it opened. The size is the Content-Range total rather than
  // `StreamEntry.video_size`: exact by construction, where the addon's figure
  // has never been measured.
  //
  // Computed only when something will read it: an elected subtitle addon for
  // this id, or the picker open. With neither, the two GETs (one of them a
  // seek to the end of a file that can be tens of GB) bought nothing, and the
  // picker used to compute lazily on open for exactly that reason.
  const [streamHash, setStreamHash] = useState<StreamHash | null>(null);
  // The file whose hash is computed or in flight, and the url it answers for.
  // Keyed like the subtitle session below (target plus stream SOURCE), because
  // a stream-lost re-resolve mints a fresh debrid url for the SAME file: that
  // re-stamps the hash onto the new url instead of paying two more ranged GETs
  // for bytes that have not changed. The entry's identity is also how a
  // superseded answer is recognised, rather than an effect cleanup: a cleanup
  // would also run when the picker closes mid-compute and throw the answer away.
  const hashedRef = useRef<{ key: string; url: string } | null>(null);
  const subsSourceKey = activeTarget
    ? `${activeTarget.media_type}:${activeTarget.id}::${streamSourceKey(currentStream, activeStreamUrl)}`
    : null;
  const hasSubtitleAddons = useMemo(
    () => !!activeTarget && electAddons(addons, { resource: "subtitles", id: activeTarget.id }).length > 0,
    [addons, activeTarget],
  );
  const hashWanted = hasSubtitleAddons || subsOpen;
  useEffect(() => {
    // Live TV and trailers get no subtitle fetch below, and a live stream has
    // no file to hash.
    if (!activeStreamUrl || !subsSourceKey || isLivePlayback || isTrailerPlayback) {
      hashedRef.current = null;
      setStreamHash(null);
      return;
    }
    const url = activeStreamUrl;
    if (!hashWanted) return;
    const cur = hashedRef.current;
    if (cur && cur.key === subsSourceKey) {
      if (cur.url !== url) {
        // Same file, fresh link. Only this file's own answer moves: until its
        // compute lands, the state may still hold the previous file's hash,
        // and that must not be stamped onto this url.
        const prevUrl = cur.url;
        cur.url = url;
        setStreamHash((h) => (h && h.url === prevUrl ? { ...h, url } : h));
      }
      return;
    }
    const entry = { key: subsSourceKey, url };
    hashedRef.current = entry;
    if (!isHashableStreamUrl(url)) {
      setStreamHash({ url, hash: null, bytesize: null });
      return;
    }
    invoke<{ hash: string; bytesize: number }>("compute_opensubtitles_hash", { url })
      .then((res) => {
        // `entry.url`, not `url`: a re-resolve while this was in flight moved it.
        if (hashedRef.current === entry) setStreamHash({ url: entry.url, hash: res.hash, bytesize: res.bytesize });
      })
      .catch((e) => {
        // An ERROR, never a degraded hash (Range refused, a file under 128 KB,
        // a dropped connection), so a failure is final for this file. Only the
        // lead of the message is logged: past it, a request failure carries a
        // reqwest error whose Display includes the stream url and its token.
        console.info(
          "[subtitles] OS hash compute skipped:",
          String(e).split(":").slice(0, 2).join(":"),
        );
        if (hashedRef.current === entry) setStreamHash({ url: entry.url, hash: null, bytesize: null });
      });
  }, [activeStreamUrl, subsSourceKey, isLivePlayback, isTrailerPlayback, hashWanted]);

  // ── External subtitles fetch ──────────────────────────────────────────
  // Asks the elected subtitle addons about the playing file and surfaces the
  // result to PlayerOverlay so the subtitle dropdown can merge external
  // entries with MPV's track-list.
  // We DO NOT auto-`sub-add` every track up front any more — that storm
  // crashed playback in earlier phases. The user picks one from the menu;
  // PlayerOverlay calls `add_subtitle_to_mpv` lazily for the chosen URL.
  //
  // Up to two requests per (target, source), answered into ONE list:
  //   0. bare, as soon as the stream is known: the request Aura always sent,
  //      so nothing about the extras can cost the user their list;
  //   1. with `filename` / `videoHash` / `videoSize`, once the hash for THIS
  //      stream url lands, or at once with `filename` alone when the url can
  //      never be hashed (plain http, HLS) or its hash failed (a host that
  //      refuses Range). Its answer REPLACES request 0's per addon, never
  //      appends to it (`mergeSubtitleAnswers`).
  // Stremio's "skip the fan-out while no extras are known" gate is deliberately
  // not copied: extras rank results for the addons that read them, they never
  // admit them (the addon-election spec has the evidence).
  //
  // Both answers are kept on the session and every landing re-merges them, so
  // arrival order does not matter: a request 0 that lands after request 1
  // still fills the slots of an addon request 1 came back empty for.
  const subsFetchedFor = useRef<{
    key: string;
    extrasSent: boolean;
    answers: [AddonSubtitleAnswer[] | null, AddonSubtitleAnswer[] | null];
  } | null>(null);
  // The session whose request 1 has finished (answered OR failed). With
  // `externalSubsSettled` below, this is how PlayerOverlay's external-sub
  // fallback knows whether the list can still be re-ranked under it. The
  // session OBJECT, not its key: a source switch A -> B -> A mints a fresh
  // session for A whose request 1 has not landed, and a key would read the
  // first A session's answer as this one's.
  const [subsExtrasDone, setSubsExtrasDone] = useState<typeof subsFetchedFor.current>(null);
  useEffect(() => {
    if (!activeTarget) return;
    // Live TV / trailers have no IMDb id / episode / Stremio meta to match —
    // searching subtitle addons for `tv/iptv:<id>` (or `trailer:<id>`) just
    // fans out junk lookups to every installed subtitle addon (incl. the
    // user's VPS) per tune-in. Skip it.
    if (isLivePlayback || isTrailerPlayback) {
      // Retire the VOD session too, so a late answer for it cannot land here.
      subsFetchedFor.current = null;
      setActiveExternalSubs([]);
      return;
    }
    // Keyed on the SOURCE as well as the target. A source switch for the same
    // episode brings a new filename and hash, and a target-only key swallowed
    // exactly that refetch. Not on the url: a stream-lost re-resolve mints a
    // fresh debrid url for the SAME file, and a url key emptied the menu and
    // refetched both requests for a filename and hash that had not changed.
    // The session survives it, and if request 1 had not gone out yet, the new
    // url's hash can still send it.
    const key = subsSourceKey ?? "";
    const prev = subsFetchedFor.current;
    const session: NonNullable<typeof prev> = prev && prev.key === key
      ? prev
      : { key, extrasSent: false, answers: [null, null] };
    const isNew = session !== prev;
    // Request 1's extras, once they are known and it has not gone out. The hash
    // must be for THIS url. A url that can never be hashed does not wait for
    // one, and neither does one whose hash failed: the filename goes out alone,
    // since holding it for a hash that is not coming meant a plain-http or HLS
    // stream, or a host refusing Range, never sent it at all.
    let extras: SubtitleRequestExtras | null = null;
    if (!session.extrasSent) {
      const hash = streamHash && streamHash.url === activeStreamUrl ? streamHash : null;
      const filename = playingFilename(currentStream, activeStreamUrl);
      if (hash?.hash) {
        extras = { videoHash: hash.hash, videoSize: hash.bytesize, filename };
      } else if (filename && activeStreamUrl && (!isHashableStreamUrl(activeStreamUrl) || hash?.hash === null)) {
        extras = { filename };
      }
    }
    if (!isNew && !extras) return;
    if (isNew) {
      subsFetchedFor.current = session;
      // Drop the OUTGOING episode's list before the new one lands. These are
      // per-episode subtitle files, and PlayerOverlay's external-sub fallback
      // auto-adds the first entry as soon as the new file's track list shows no
      // embedded subs. That read can win the race against this fetch, in which
      // case the fallback would sub-add the PREVIOUS episode's .srt onto the
      // current one: right language, wrong timings, and nothing on screen says
      // so. Clearing first makes the worst case "no external sub yet" instead.
      setActiveExternalSubs([]);
    }

    // Only the addons that can answer this id, in addon order: the resource
    // and id-prefix gates (an episode id like `tt0434665:1:1` matches a `tt`
    // prefix). The Rust side still checks the live manifest for the subtitles
    // resource; this stops asking addons that cannot answer at all, e.g. a
    // `tt`-only subtitle addon for a `kitsu:` id.
    //
    // No TYPE gate, deliberately. Aura types many titles `anime`, which has no
    // Stremio counterpart, and subtitle addons key on the id: OpenSubtitles PRO
    // declares only movie + series, so gating on type would silently stop
    // asking it for every anime-typed title, which it answered before.
    const subtitleAddons = electAddons(addons, {
      resource: "subtitles",
      id:       activeTarget.id,
    }).map((e) => e.addon);
    const request = (rank: 0 | 1, sent: SubtitleRequestExtras) => {
      invoke<ExternalSubtitle[][]>("fetch_external_subtitles", {
        addons:    subtitleAddons,
        mediaType: activeTarget.media_type,
        id:        activeTarget.id,
        ...sent,
      })
        .then((slots) => {
          // Ignore an answer for a session that is over (a fast double-advance,
          // a source switch, an exit): without this the loser of that race
          // overwrites the winner and the menu lists subtitles for a file the
          // user is no longer watching. No effect cleanup does this job, since
          // one would also fire on the hash landing and cancel request 0.
          if (subsFetchedFor.current !== session) return;
          // One slot per addon, in the order they were passed.
          session.answers[rank] = subtitleAddons.map((a, i) => ({ addonUrl: a.url, subs: slots?.[i] ?? [] }));
          setActiveExternalSubs(mergeSubtitleAnswers(session.answers[0], session.answers[1]));
          // Same batch as the list itself, so the fallback never sees "settled"
          // with request 1's answer still missing from the list.
          if (rank === 1) setSubsExtrasDone(session);
        })
        // A failed request leaves the list as it is: the other one may have
        // filled it, and a new session starts from empty anyway. A failed
        // request 1 still settles the list: nothing better is coming.
        .catch(() => {
          if (rank === 1 && subsFetchedFor.current === session) setSubsExtrasDone(session);
        });
    };
    if (isNew) request(0, {});
    if (extras) {
      session.extrasSent = true;
      request(1, extras);
    }
  }, [activeTarget, activeStreamUrl, currentStream, subsSourceKey, streamHash, addons, isLivePlayback, isTrailerPlayback]);

  // Whether `activeExternalSubs` is final for this (target, source), i.e. no
  // request 1 answer is still to come that would re-rank it. Read by
  // PlayerOverlay's external-sub fallback, which otherwise auto-adds from
  // request 0's UNRANKED list (addons reading `videoHash` put the exact match
  // first only in request 1). Derived from the same inputs the effect above
  // decides request 1 from, so it needs no polling:
  //   - nothing to wait for: live / trailer, no subtitle addon elected (no
  //     request 1 is ever sent: the hash is not even computed), no stream;
  //   - request 1 finished for the CURRENT session (answered or failed). The
  //     ref read is safe in render: every session change in the effect also
  //     sets the list state, so a render always follows it. On the render
  //     before a new session exists, the ref still holds the outgoing one,
  //     whose key no longer matches, so that render reads "not settled";
  //   - request 1 can never go out: no filename, and the url is not hashable
  //     or its hash already failed. Otherwise it is in flight or imminent (a
  //     hash being computed, or a filename-only request the effect sends
  //     after this render).
  const externalSubsSettled = (() => {
    if (!activeTarget || isLivePlayback || isTrailerPlayback) return true;
    if (!hasSubtitleAddons || !subsSourceKey || !activeStreamUrl) return true;
    const liveSession = subsFetchedFor.current;
    if (subsExtrasDone && subsExtrasDone === liveSession && liveSession.key === subsSourceKey) return true;
    const hash = streamHash && streamHash.url === activeStreamUrl ? streamHash : null;
    const hashPendingOrKnown = isHashableStreamUrl(activeStreamUrl) && hash?.hash !== null;
    const request1Expected = hashPendingOrKnown || !!playingFilename(currentStream, activeStreamUrl);
    return !request1Expected;
  })();

  // ── Keybindings + preferred subtitle language ──
  // Both come from the backend `AppSettings`. The preferred subs lang
  // drives the PlayerOverlay's subtitle-list ordering (selected language
  // pulled to the top). Reloaded when a backend write lands, on a rebind, on an
  // Aura-side settings event and after a scope swap (sign-in / sign-out).
  const [keybindings, setKeybindings] = useState<Record<string, string>>({});
  // We keep all four lang prefs in state; the *preferred* values passed
  // to PlayerOverlay are derived per-stream from `isAnimeMeta(activeTarget)`
  // so anime defaults (typically ja audio + en subs) only apply to anime
  // and never bleed into Western movies/series.
  // Audio defaults live entirely inside `audio_priority` (with the
  // "original" token resolving to AIOMetadata's `original_language`).
  // Subtitles use a single global preference; per-title state can
  // override when needed.
  const [subtitleLanguage,   setSubtitleLanguage]   = useState<string | null>(null);
  const [selectableSubLangs, setSelectableSubLangs] = useState<string[]>([]);
  const [audioPriority,      setAudioPriority]      = useState<string[]>([]);
  const [avoidDubs,          setAvoidDubs]          = useState(false);
  const [userRegion,         setUserRegion]         = useState("");
  const [nextUpLeadSeconds,  setNextUpLeadSeconds]  = useState(60);
  useEffect(() => {
    const loadSettings = () =>
      invoke<{
        keybindings: Record<string, string>;
        subtitle_language?: string;
        selectable_subtitle_languages?: string[];
        audio_priority?: string[];
        avoid_dubs?: boolean;
        user_region?: string;
        next_up_lead_seconds?: number;
      }>("get_settings")
        .then((s) => {
          setKeybindings(s.keybindings ?? {});
          setSubtitleLanguage(s.subtitle_language ?? null);
          setSelectableSubLangs(s.selectable_subtitle_languages ?? []);
          setAudioPriority(s.audio_priority ?? []);
          setAvoidDubs(!!s.avoid_dubs);
          setUserRegion(s.user_region ?? "");
          if (typeof s.next_up_lead_seconds === "number") {
            // Clamp here mirroring the Settings UI clamp [0, 300].
            // 0 means the user disabled the CTA entirely.
            setNextUpLeadSeconds(Math.max(0, Math.min(300, s.next_up_lead_seconds)));
          }
        })
        .catch(() => {});
    loadSettings();
    const onChange = () => loadSettings();
    // The backend keys read above: a text field patches on every keystroke, so
    // an unrelated one must not re-read and hand the player new array identities.
    const loaded = [
      "keybindings", "subtitle_language", "selectable_subtitle_languages",
      "audio_priority", "avoid_dubs", "user_region", "next_up_lead_seconds",
    ];
    const onBackendChange = (e: Event) => {
      const keys = (e as CustomEvent<{ keys?: string[] }>).detail?.keys;
      if (!Array.isArray(keys) || keys.some((k) => loaded.includes(k))) loadSettings();
    };
    window.addEventListener("aura:keybindings-changed", onChange);
    window.addEventListener("aura:settings-changed", onChange);
    window.addEventListener("aura:session-changed", onChange);
    window.addEventListener("aura:backend-settings-changed", onBackendChange);
    return () => {
      window.removeEventListener("aura:keybindings-changed", onChange);
      window.removeEventListener("aura:settings-changed", onChange);
      window.removeEventListener("aura:session-changed", onChange);
      window.removeEventListener("aura:backend-settings-changed", onBackendChange);
    };
  }, []);

  // ── Live re-stamp of AniSkip windows when skip modes change mid-play ──
  // Each window's `auto` flag is BAKED at stamp time (from the mode read
  // then), and BOTH the MPV-side Lua script AND the in-player SkipController
  // key the actual skip on that per-window flag. So flipping OP auto→prompt
  // in the in-player AniSkip menu (or Settings) was silently ignored until
  // the NEXT episode load: the OP kept auto-skipping. On any settings change
  // during playback, re-read the per-kind modes and re-map every currently
  // stamped window's `auto` by kind (dropping kinds turned off), then re-push
  // via set_skip_windows — which rewrites the Lua user-data AND emits
  // `aura:skip-windows` for the SkipController, so the change takes effect
  // live. Guarded to a real change so unrelated settings (theme, etc.) don't
  // churn the payload. NOTE: turning a kind OFF drops its window from the
  // cache, so toggling it back ON mid-episode won't restore it until the next
  // load — the common auto<->prompt flip (the reported bug) is fully live.
  // (Within one load, the chain's live re-stamp recomposes from what it
  // GATHERED, so a kind that was on at load comes back at once; what cannot
  // come back is a kind that was Off when the episode started. An ending is
  // the exception while the Next-Up card was on at load: the chain gathers it
  // even on Off, `gatherFor`.)
  useEffect(() => {
    const restampSkipModes = async () => {
      try {
        let settings: BackendSettingsLite | null = null;
        try { settings = await invoke<BackendSettingsLite>("get_settings"); } catch { return; }
        const mode = (raw: string | undefined, fb: "off" | "prompt" | "auto"): "off" | "prompt" | "auto" =>
          raw === "off" || raw === "prompt" || raw === "auto" ? raw : fb;
        const opMode    = mode(settings?.skip_op_mode,    "auto");
        const edMode    = mode(settings?.skip_ed_mode,    "prompt");
        const recapMode = mode(settings?.skip_recap_mode, "prompt");
        const prev = skipModesRef.current;
        // Publish to the ref BEFORE anything can return. A skip chain that is
        // still in flight reads its modes from here on every write, and while
        // it runs the payload is EMPTY (the load resets it and the single
        // stamp only lands at the end) - so the empty-payload short-circuit
        // below is exactly the case this has to survive. Ordering this after
        // it meant the chain's final stamp reverted the change every time.
        skipModesRef.current = { op: opMode, ed: edMode, recap: recapMode };
        // Unrelated settings (theme, ...) leave the payload alone.
        if (prev.op === opMode && prev.ed === edMode && prev.recap === recapMode) return;
        // The next-episode pre-scan re-reads the kinds it wants from the ref:
        // its own settings bump ran before this read landed.
        setPrescanTick((n) => n + 1);
        // A skip chain owns this load: re-stamp through ITS serialised queue,
        // which recomposes from the chain's own inputs with the modes above.
        // The read-modify-write below, run beside the chain, could land
        // between the chain's read and write and push back a stale list.
        const live = liveSkipStampRef.current;
        if (live) {
          await live("skip-mode change");
          return;
        }
        const cur = await invoke<{
          windows?: Array<PreparedWindow & { skip_id?: string | null }>;
          superseded?: Array<PreparedWindow & { skip_id?: string | null }>;
        } | null>(
          "get_skip_windows",
        );
        const windows = Array.isArray(cur?.windows) ? cur!.windows! : [];
        if (windows.length === 0) return; // nothing stamped yet / nothing to re-stamp
        // The SAME helper the skip chain stamps through, so the two writers
        // cannot disagree about what a mode means. The inline map this replaced
        // recomputed `auto` from the kind alone, which re-armed auto-seek on
        // every INFERRED window (chapter-heuristic, continuity,
        // aniskip-neighbour) the moment any setting changed - undoing, on the
        // live payload, the rule that a guess never yanks the playhead.
        // The SAME resolver as the chain's `modeFor`, so `preview` stays
        // hard-coded (prompt, off with the ED) here too.
        const modeForKind = (kind: string): SkipMode =>
          skipModeForKind(kind, { op: opMode, ed: edMode, recap: recapMode });
        const remapped = applySkipModes(windows, modeForKind) as
          Array<PreparedWindow & { skip_id?: string | null }>;
        // Only re-push when the flags/count actually changed, so a theme or
        // unrelated settings change during playback doesn't rewrite the payload.
        const changed = remapped.length !== windows.length
          || remapped.some((w) => {
               const prev = windows.find(
                 (c) => c.type === w.type && c.start === w.start && c.end === w.end,
               );
               return !prev || prev.auto !== w.auto;
             });
        if (!changed) return;
        // The AniSkip rows a Layer 1 window replaced ride along unchanged
        // (display-only, never auto), minus kinds now switched off.
        const superseded = (Array.isArray(cur?.superseded) ? cur!.superseded! : [])
          .filter((w) => modeForKind(w.type) !== "off");
        await invoke("set_skip_windows", { payload: { windows: remapped, superseded } });
        console.info(`[auraskip] re-stamped ${remapped.length} window(s) after skip-mode change`);
      } catch { /* best-effort — the next episode stamps fresh from settings anyway */ }
    };
    window.addEventListener("aura:settings-changed", restampSkipModes);
    return () => window.removeEventListener("aura:settings-changed", restampSkipModes);
  }, []);

  // ── AniSkip cache invalidation after a vote / submit ──
  // Positive AniSkip results are cached for 3 days on this side (and for the
  // process lifetime in Rust). A user who has just downvoted or corrected a
  // window has explicitly said the data is wrong, so continuing to serve them
  // the copy they complained about is the one outcome to avoid. The Rust side
  // invalidates its own entry inside the vote / submit commands; this drops
  // both `treatMixed` variants of the matching frontend key so the next load
  // of that episode refetches.
  useEffect(() => {
    const onInvalidate = (e: Event) => {
      const d = (e as CustomEvent<{ malId?: number | null; episode?: number | null }>).detail;
      const malId = d?.malId;
      const episode = d?.episode;
      if (malId == null || episode == null) return;
      aniskipCache.delete(`${malId}:${episode}:0`);
      aniskipCache.delete(`${malId}:${episode}:1`);
      console.info(`[aniskip] cache invalidated for mal=${malId} ep=${episode}`);
    };
    window.addEventListener("aura:aniskip-invalidate", onInvalidate);
    return () => window.removeEventListener("aura:aniskip-invalidate", onInvalidate);
  }, []);

  // ── Show-login event listener ──
  // Components without a direct callback prop to surface the LoginView
  // (e.g. Settings → Cloud Sync's guest-state Sign-In button) dispatch
  // `aura:show-login` and we surface the modal here. Cheap; one
  // listener, one setter call.
  useEffect(() => {
    const onShow = () => setShowLogin(true);
    window.addEventListener("aura:show-login", onShow);
    return () => window.removeEventListener("aura:show-login", onShow);
  }, []);

  // ── Reopen the onboarding wizard ──
  // AddonsView's "Suggested addons" button fires
  // `aura:onboarding-reopen-addons` (just the addon list), and Settings'
  // "Run setup again" fires `aura:onboarding-rerun` (every step again).
  // Either remounts the wizard in that mode.
  useEffect(() => {
    const open = (mode: OnboardingMode) => {
      setOnboardingMode(mode);
      setOnboardingKey((k) => k + 1);
      setOnboardingActive(true);
    };
    const onReopen = () => open("addons-only");
    const onRerun = () => open("rerun");
    window.addEventListener("aura:onboarding-reopen-addons", onReopen);
    window.addEventListener("aura:onboarding-rerun", onRerun);
    return () => {
      window.removeEventListener("aura:onboarding-reopen-addons", onReopen);
      window.removeEventListener("aura:onboarding-rerun", onRerun);
    };
  }, []);

  // ── Session-changed broadcast ──
  // Decoupled components (ServiceStatusChip in the title bar, profile
  // popover, etc.) need to know when the active Stremio session
  // changes so they can refresh their cloud-side state without
  // waiting for the next poll cycle. Single useEffect that fires on
  // every session transition (sign-in, sign-out, account switch).
  // Carries the auth_key prefix (or null) in detail so subscribers
  // can decide whether to clear local cached state too.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("aura:session-changed", {
      detail: { authKey: session?.auth_key ?? null },
    }));
  }, [session]);

  // ── Settings-deep-link router ──
  // Components that aren't in the NavSidebar's prop tree (TitleBar's
  // ServiceStatusChip, NotificationsPanel action items, etc.) can request
  // a jump to a specific Settings section via:
  //   window.dispatchEvent(new CustomEvent("aura:open-settings", {
  //     detail: { section: "sec-cloud-sync" }
  //   }))
  // We route the user to Settings; the section anchor is consumed by
  // SettingsView's TOC scroll-spy which will scroll the matching
  // section into view on next paint if `section` is non-empty.
  // Both handlers close an open detail page first: it covers the view, so
  // without that the page switched UNDER it and the detail page's Back
  // revealed Settings instead of the page the user came from.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ section?: string }>).detail;
      closeDetail();
      setActiveCatalog(null);
      setActiveView("settings");
      if (detail?.section && typeof detail.section === "string") {
        // Defer scroll until SettingsView has mounted (one paint is
        // enough; useEffect inside SettingsView runs on its mount).
        // Encode the requested anchor in the URL hash so SettingsView's
        // scroll-spy can pick it up regardless of whether the user is
        // already on Settings (no remount).
        window.location.hash = detail.section;
      }
    };
    // Same idea for the Addons page, which NoProvidersWarning sends the user
    // to when nothing installed can do the job (Settings cannot fix that).
    // Mirrors NavSidebar's onNavigate.
    const onOpenAddons = () => {
      closeDetail();
      setActiveCatalog(null);
      setActiveView("addons");
    };
    window.addEventListener("aura:open-settings", onOpen);
    window.addEventListener("aura:open-addons", onOpenAddons);
    return () => {
      window.removeEventListener("aura:open-settings", onOpen);
      window.removeEventListener("aura:open-addons", onOpenAddons);
    };
  }, [closeDetail]);

  // ── Reduced-motion attribute live-updater ──
  // main.tsx runs the initial application synchronously before React
  // mounts, so the first paint already carries the right attribute.
  // This effect keeps the attribute in sync with:
  //   • OS-level `prefers-reduced-motion` changes (user flips the OS
  //     toggle without restarting Aura)
  //   • Aura-level `reduceMotion` setting changes (user toggles via
  //     Settings → Appearance — dispatches `aura:settings-changed`)
  // applyReducedMotionAttribute is statically imported (line 60) so
  // this effect can run synchronously on first render — the previous
  // dynamic `import("./auraSettings")` re-resolved a chunk that was
  // already in the main bundle and introduced an unnecessary
  // microtask delay before the first attribute write.
  useEffect(() => {
    applyReducedMotionAttribute();
    const apply = () => applyReducedMotionAttribute();
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    mq.addEventListener("change", apply);
    window.addEventListener("aura:settings-changed", apply);
    return () => {
      mq.removeEventListener("change", apply);
      window.removeEventListener("aura:settings-changed", apply);
    };
  }, []);

  // ── Idle / unfocused decorative-animation suspend ──
  // The always-on spectral sweeps (AmbientAura full-viewport backdrop +
  // TitleBar strip) animate `background-position` — a PAINT property — so
  // they re-rasterise full-screen every frame. Chromium does NOT throttle
  // CSS animations on a window that's merely unfocused (only on a truly
  // hidden/minimized one), so a borderless Aura sitting behind another app
  // keeps repainting that gradient in the background — the ~11% idle GPU
  // users see in Task Manager. Toggle `data-aura-idle` whenever the window
  // loses focus or is hidden; the CSS gate (App.css) pauses the decorative
  // loops so they cost nothing while nobody's looking, then resume in place
  // on refocus. Native window focus (Tauri onFocusChanged) is the reliable
  // signal for a borderless WebView2 — DOM focus can stick when the OS
  // window loses focus — with visibilitychange covering minimize/occlude.
  // Derived from the shared windowVisibility store (single listener set for
  // the whole app). Two tiers, on two attributes:
  //   * data-aura-idle — window is hidden (minimized) OR unfocused. Safe to
  //     extend to the player's buffering/scrub paint loops (nobody's watching
  //     the window), so the CSS pause list includes those.
  //   * data-aura-user-idle — window is FOCUSED but has had no pointer/key/
  //     scroll input for IDLE_AFTER_MS. Freezes only the always-on ambient Home
  //     shimmers (full-viewport background-position PAINT loops), NOT the player
  //     UI — a user can watch for minutes without moving the mouse, so the live
  //     buffering/scrub bars must keep animating. Resumes on the next input.
  useEffect(() => {
    const root = document.documentElement;
    const IDLE_AFTER_MS = 25_000;
    let inputIdle = false;
    let idleTimer: number | undefined;

    const apply = () => {
      const away = isWindowHidden() || !isWindowFocused();
      if (away) root.setAttribute("data-aura-idle", "true");
      else root.removeAttribute("data-aura-idle");
      const userIdle = !away && inputIdle;
      if (userIdle) root.setAttribute("data-aura-user-idle", "true");
      else root.removeAttribute("data-aura-user-idle");
    };

    const armIdleTimer = () => {
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => { inputIdle = true; apply(); }, IDLE_AFTER_MS);
    };
    const onActivity = () => {
      if (inputIdle) { inputIdle = false; apply(); }
      armIdleTimer();
    };

    // Passive listeners — they never preventDefault, so they don't add input
    // latency. `scroll` is capture-phase to catch inner scroll containers too.
    const passive: AddEventListenerOptions = { passive: true };
    const passiveCapture: AddEventListenerOptions = { passive: true, capture: true };
    window.addEventListener("pointermove", onActivity, passive);
    window.addEventListener("pointerdown", onActivity, passive);
    window.addEventListener("keydown", onActivity, passive);
    window.addEventListener("wheel", onActivity, passive);
    window.addEventListener("scroll", onActivity, passiveCapture);

    apply();
    armIdleTimer();
    const unsub = subscribeWindowVisibility(apply);
    return () => {
      unsub();
      window.clearTimeout(idleTimer);
      window.removeEventListener("pointermove", onActivity, passive);
      window.removeEventListener("pointerdown", onActivity, passive);
      window.removeEventListener("keydown", onActivity, passive);
      window.removeEventListener("wheel", onActivity, passive);
      window.removeEventListener("scroll", onActivity, passiveCapture);
    };
  }, []);

  // ── Per-title saved state (volume / shader / audio_lang / sub_lang) ──
  // Loaded once per activeTarget and applied. The audio/sub language values
  // override the global / anime lang defaults when present, so a user who
  // picked Spanish audio for a specific show keeps Spanish on every replay.
  const [titleOverrides, setTitleOverrides] = useState<{
    audio_lang?: string | null;
    sub_lang?:   string | null;
  } | null>(null);
  useEffect(() => {
    if (!activeTarget) { setTitleOverrides(null); return; }
    let cancelled = false;
    getTitleState(activeTarget.media_type, titleStateKey(activeTarget)).then((st) => {
      if (cancelled || !st) { setTitleOverrides(null); return; }
      setTitleOverrides({ audio_lang: st.audio_lang, sub_lang: st.sub_lang });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeTarget]);

  // ── Next-Up CTA ───────────────────────────────────────────────────────
  // Resolves the next aired episode + its first available stream when
  // the user is in the final stretch of an episode, so a single click
  // jumps straight to the next playback. Only mounts for series / anime;
  // movies and standalone files never trigger.
  //
  // The flow is split into TWO phases so the CTA appears immediately
  // when the trigger fires (instead of waiting for the addon round-trip
  // to land first, which is what made the card "only show in the last
  // second" — by remaining=60 s the resolution kicked off, but
  // fetch_streams against multiple addons takes 5–30 s):
  //
  //   1. PRE-RESOLVE  — once playback crosses 50 % progress (or
  //      remaining < 2× leadSeconds, whichever comes first; for an anime
  //      episode the next-episode pre-scan will read, as soon as its own
  //      skip detection settled), kick off
  //      the meta + streams resolution in the background. Result is
  //      cached in state and READY by the time the display gate trips.
  //
  //   2. DISPLAY GATE — render the CTA when:
  //      • the ED chapter has ENDED (anime, if AniSkip / chapter
  //        merge surfaced an ED via `aura:ed-end-time`), OR
  //      • duration - time <= leadSeconds (universal fallback), OR
  //      • EOF (file ended early; metadata duration was wrong).
  //
  // The lead time is settable in Settings → Video & Audio (clamped
  // 0..300; 0 = disabled).
  // Scrobble target for automatic skips. Read once here rather than per call
  // site so every skip path pushes to the same place.
  const scrobbleConn = useScrobbleConnections();

  const [nextUpInfo, setNextUpInfo] = useState<{
    episode:  VideoEntry;
    stream:   StreamEntry | null;
    /** When `episode` is filler/recap and a later canon episode was
     *  pre-resolved (episode + first stream), drives the cards' "Skip to
     *  canon" primary action. null/absent otherwise. */
    canon?:   {
      episode: VideoEntry;
      stream: StreamEntry;
      /** The episodes this skip jumps OVER, so they can be marked skipped.
       *  Resolved with the canon target because that is the only point where
       *  both ends of the span are known. */
      skipped: VideoEntry[];
    } | null;
    /** The series meta the next episode was resolved from (resolveNextEpisode's
     *  `detail`): the next-episode pre-scan resolves its cour from it, the same
     *  object the live chain's getMetaDetailFallback returns. */
    detail?:  MetaDetail | null;
  } | null>(null);
  /** Per-episode dismiss flag. Keyed by the CURRENT episode's id (not
   *  the next-up id) so dismissing while watching S01E05 only suppresses
   *  the suggestion for THIS playback; opening S01E06 fresh produces a
   *  new CTA when its own end approaches. */
  const nextUpDismissedFor = useRef<string | null>(null);
  /** The advance still re-reading an embedded pick (see advanceToEpisode).
   *  That wait leaves the Next-Up card and the Spotlight mounted, so while it
   *  is held a second press, a re-fired countdown or a Skip is ignored, and a
   *  Dismiss withdraws it by clearing it. Released before handlePlayStream,
   *  which tears both surfaces down first, so a load that never settles (a
   *  resume prompt left open) cannot latch auto-advance off. */
  const advancingRef = useRef<object | null>(null);

  /** Arc context for the episode currently playing, but ONLY when finishing it
   *  crosses a story-arc boundary. The Next-Up card and the EOS Spotlight then
   *  say so ("Alabasta complete - next arc: Sky Island") instead of silently
   *  rolling into a new arc.
   *
   *  Decoration, never a gate: auto-advance behaviour is unchanged, and every
   *  failure path here (no arcs, no TMDB key, meta not cached yet) simply
   *  leaves this null. It must never delay playback, which is why it reads the
   *  CACHED meta rather than fetching one. */
  const [arcNote, setArcNote] = useState<{ ending: string; next: string | null } | null>(null);

  useEffect(() => {
    const seriesId = activeTarget?.series_id ?? activeTarget?.id ?? null;
    const episodeId = activeTarget?.id ?? null;
    const mt = activeTarget?.media_type ?? "";
    if (!seriesId || !episodeId || seriesId === episodeId || !(mt === "series" || mt === "anime")) {
      setArcNote(null);
      return;
    }
    const detail = peekRichestCachedDetailById(seriesId);
    if (!detail) {
      setArcNote(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const result = await fetchStoryArcs(detail, seriesId, loadArcMode(seriesId).groupingId);
      if (cancelled) return;
      const pos = arcPositionOf(result, episodeId);
      setArcNote(pos?.isLast ? { ending: pos.arc.name, next: pos.next?.name ?? null } : null);
    })();
    return () => { cancelled = true; };
  }, [activeTarget?.id, activeTarget?.series_id, activeTarget?.media_type]);
  /** Sticky resolution flag — when we've already resolved a candidate
   *  (or determined there isn't one) for the active target, don't keep
   *  poking the addons every tick. Reset on activeTarget change. */
  const nextUpResolvedFor = useRef<string | null>(null);
  /** The episode whose pre-resolve already ran EARLY for the next-episode
   *  pre-scan (before 50 %); a failed early lookup waits for the 50 % mark. */
  const nextUpEarlyTriedFor = useRef<string | null>(null);
  /** The Next-Up gate's inputs for the loaded FILE, announced by the skip
   *  chain inside handlePlayStream (`aura:next-up-timing`): the end of a
   *  TRUSTED ending (Layer 1 only), the detector's media end, the ending whose
   *  start raises the card and the preview window. Read by the display gate,
   *  the banner and the fade through nextUpGate.ts. Reset per load and on
   *  target change. */
  const nextUpTimingRef = useRef<NextUpTiming>(emptyNextUpTiming());
  /** The earliest trigger the visible card was raised at, or null while it is
   *  down. A later stamp can withdraw the ending that raised it (the trigger
   *  falls back to the ED end or the lead time); the hide and fade rules read
   *  this so the card is neither taken down in the middle of the credits nor
   *  treated as one raised after them. */
  const nextUpShownAtRef = useRef<number | null>(null);
  /** The PLAYHEAD when the visible card went up, or null while it is down.
   *  The fade reads this, not the trigger: a card first raised past the
   *  ending's end (a resume, a seek, the fallback) must not be born faded. */
  const nextUpRaisedTimeRef = useRef<number | null>(null);
  /** Display flag derived from the conditions above. Driving this
   *  through state (rather than computing inline at render) lets us
   *  log the transition once for debugging without spamming the
   *  per-tick render. */
  const [nextUpVisible, setNextUpVisible] = useState(false);
  /** The user skipped, by hand (the skip notice's button or the Skip Segment
   *  key), the very ending whose START raised the card, and that ending is not
   *  Risky. The notice and the card under it are one stack offering Skip
   *  ending and Play next episode: the skip uses the first, so the card stays
   *  up (no fade with the controls past the ending) and Play stays on offer
   *  until it is used, the card is closed, the end screen takes over, a seek
   *  back takes it down or a new file loads. Cleared with the card's other
   *  latches. A Risky ending is never pinned (its card keeps showing with the
   *  controls, rule 5, so Play stays reachable without sitting over what may
   *  be story), and an auto-skip never pins. */
  const nextUpPinnedRef = useRef(false);
  const nextUpVisibleRef = useRef(false);
  nextUpVisibleRef.current = nextUpVisible;
  const nextUpLeadRef = useRef(nextUpLeadSeconds);
  nextUpLeadRef.current = nextUpLeadSeconds;

  // ── EOS Spotlight (2026-05-19) ──────────────────────────────────────
  // `eosActive` is the App-owned carrier for the end-of-stream screen.
  // It is set ONLY via the `aura:eos-detected` window event dispatched
  // from usePlayback's detectors (playback-end reason="eof" OR a near-
  // end stale-heartbeat ≤5 s from duration). usePlayback deliberately
  // does NOT own this state — App clears it on every new load / target
  // change (the reset effect below) and on handleExitPlayback so a
  // re-watch or episode swap starts clean. Mounting the Spotlight
  // suppresses the small NextUpCta (mutual exclusion in the JSX gate).
  const [eosActive, setEosActive] = useState(false);
  // Mirror `paused` into a ref so the eos-detected listener can read it
  // without stale closures (the listener is registered once and lives
  // across renders).
  const pausedRef = useRef(paused);
  useEffect(() => { pausedRef.current = paused; }, [paused]);
  // Same reason as pausedRef: the eos-detected listener is registered once and
  // outlives every render, so it cannot read `duration` directly without
  // capturing the value from the render that installed it (0, at load).
  const durationRef = useRef(duration);
  useEffect(() => { durationRef.current = duration; }, [duration]);

  useEffect(() => {
    const onEos = () => {
      // Trailers don't get an end-of-stream card — they're a short side-trip,
      // not a watch session with a "what's next". Let playback sit on the last
      // frame; the user exits back to the detail page when done.
      if (isTrailerPlayback) return;
      // Live TV has no end of stream: a channel reporting EOF has DROPPED
      // (provider ended the segment list), so it belongs on the reconnect
      // path, not an end card offering "Replay". Pausing here would also wedge
      // recovery outright, because the stale-heartbeat detector early-returns
      // while paused, so streamBroken could never flip afterwards and the
      // auto-retry effect would never run.
      if (isLivePlayback) { setStreamBroken(true); return; }
      // The file is too short to be the episode it claims to be, so reaching
      // its end is not a completion. This is the debrid "REQUEST TIMED OUT"
      // clip: a healthy ~30 s MP4 that plays to EOF and would otherwise raise
      // the Spotlight offering the NEXT episode, as though this one had been
      // watched. Say what happened instead, and leave the current target
      // untouched so nothing is marked, advanced or removed.
      //
      // Checked after the live-TV branch on purpose: a live channel reporting a
      // short duration is a dropped stream, which belongs on the reconnect path.
      const eosDur = durationRef.current;
      if (isImplausiblyShortStream(eosDur)) {
        console.warn(
          `[eos] suppressed: stream is ${Math.round(eosDur)}s, under the ${MIN_PLAUSIBLE_TITLE_S}s ` +
          `floor - treating as a source error clip, not a finished title`,
        );
        showAppToast(
          `That stream was only ${Math.round(eosDur)}s long, so it was not the episode. ` +
          `The source likely returned an error clip - try a different one.`,
          { tone: "danger", duration: 7000 },
        );
        return;
      }
      setEosActive(true);
      // Pause mpv at the last frame. This silences the 1 Hz stale-
      // heartbeat detector's `if (paused) return` short-circuit, so no
      // further eos-detected can re-dispatch after the user dismisses.
      // togglePause is a CYCLE on mpv (landmine #1 — not set_property);
      // gate on pausedRef so we don't accidentally unpause an already-
      // paused stream.
      if (!pausedRef.current) togglePause();
    };
    window.addEventListener("aura:eos-detected", onEos);
    return () => window.removeEventListener("aura:eos-detected", onEos);
  }, [togglePause, isTrailerPlayback, isLivePlayback, setStreamBroken]);

  // Listen for Next-Up timing from the skip chain. The event is dispatched
  // from inside handlePlayStream's lookup IIFE after every stamp that changed it.
  useEffect(() => {
    const finite = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
    const onTiming = (e: Event) => {
      const d = (e as CustomEvent<NextUpTiming>).detail;
      nextUpTimingRef.current = {
        trustedEdEnd: finite(d?.trustedEdEnd),
        mediaEnd: finite(d?.mediaEnd),
        mediaEndMeasured: finite(d?.mediaEndMeasured),
        edStart: finite(d?.edStart),
        edEnd: finite(d?.edEnd),
        edRisky: d?.edRisky === true,
        previewStart: finite(d?.previewStart),
        previewEnd: finite(d?.previewEnd),
      };
    };
    window.addEventListener("aura:next-up-timing", onTiming);
    return () => window.removeEventListener("aura:next-up-timing", onTiming);
  }, []);

  // Reset CTA state whenever the active EPISODE changes (new playback).
  // Keyed on `activeTarget?.id`, NOT the whole object: the
  // absolute_episode_num enrichment below patches activeTarget in place
  // (same id, new object) AFTER load — for season>=2 anime — and an
  // in-player stream switch re-uses the same id too. Keying on the object
  // would re-run this reset on those, wiping the just-dispatched ED timing
  // (nextUpTimingRef) and forcing a redundant next-up re-resolve, which
  // made the Next-Up CTA fall back to the fixed lead-time instead of firing
  // at the detected ED in anime. It's still the canonical "new load"
  // boundary for the EOS Spotlight: every genuine new episode changes the id.
  useEffect(() => {
    setNextUpInfo(null);
    setNextUpVisible(false);
    setEosActive(false);
    setAutoAdvanceCancelled(false);
    nextUpResolvedFor.current = null;
    nextUpEarlyTriedFor.current = null;
    nextUpTimingRef.current = emptyNextUpTiming();
    clearEndingAutoSkipSeek();
    // Don't reset nextUpDismissedFor here — App.tsx unmounts the
    // PlayerOverlay on exit which clears activeTarget; clearing the
    // dismiss ref on EVERY target change would re-show the CTA after
    // the user dismissed it, hopped to the detail picker, and came
    // back. Instead clear it lazily when the new key differs:
    if (
      activeTarget &&
      nextUpDismissedFor.current &&
      nextUpDismissedFor.current !== activeTarget.id
    ) {
      nextUpDismissedFor.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTarget?.id]);

  // PRE-RESOLVE effect — fires at 50 % progress (or sooner if the
  // episode is short / the lead is large). The actual fetch is
  // deduped via `nextUpResolvedFor` so it only runs once per target.
  // Network round-trips can take 5–30 s depending on the addon set
  // — kicking it off mid-episode means data is ready by the time
  // the display gate trips.
  // Theme prefetch for the episode Next-Up pre-resolved: the AnimeThemes list
  // and the top-ranked theme fingerprint of each kind for ITS cour (never any
  // episode audio), so the next episode's theme match needs no theme download
  // and can prompt within seconds. The cour is the next video's own MAL pair
  // (AIOMetadata), else the playing cour when the next video is simply the
  // following episode of the same season. Skipped with detection off or
  // without ffmpeg (it never triggers the ffmpeg download). The ending is
  // warmed when its mode is on, or with Endings set to Off for the card alone
  // (this runs only while the card is on: the pre-resolve effect returns at a
  // lead time of 0) on a file of at least CARD_ONLY_ED_MIN_DURATION_S,
  // matching the chain's `wantEdFor`; the playing file's duration stands in
  // for the next episode's.
  // Typical cost: one paced AnimeThemes GET when the list is not cached and
  // about 2 MB per theme not already fingerprinted; the audio is dropped.
  const prefetchNextThemes = useCallback((nextVideo: VideoEntry, currentId: string, playingDuration: number): void => {
    if (loadAuraSettings().autoSkipDetect === false) return;
    const modes = skipModesRef.current;
    const wantOp = modes.op !== "off";
    const wantEd = modes.ed !== "off" || playingDuration >= CARD_ONLY_ED_MIN_DURATION_S;
    if (!wantOp && !wantEd) return;
    let malId: number | null = null;
    let malEpisode: number | null = null;
    let how = "";
    let splitQuery: SplitCourQuery | null = null;
    /** The playing cour, counted on to the next episode. */
    let playing: { malId: number; episode: number } | null = null;
    if (nextVideo.mal_id && nextVideo.mal_episode) {
      malId = nextVideo.mal_id;
      malEpisode = nextVideo.mal_episode;
      how = "its own MAL pair";
    } else {
      const cur = skipCourRef.current;
      if (
        cur && cur.targetId === currentId && cur.courEpisode != null && cur.episodeNum != null
        && nextVideo.season === cur.season && nextVideo.episode === cur.episodeNum + 1
      ) {
        playing = { malId: cur.malId, episode: cur.courEpisode + 1 };
        if (cur.split) {
          // A split season (Slime S2: Part 2 starts at S2E13, its own episode
          // 1): the next episode may open the next cour, so ask for its own
          // cour rather than counting on from the playing one (unless the
          // season turns out not to be split: nextEpisodeCour).
          splitQuery = splitCourQuery({
            id: nextVideo.id,
            season: nextVideo.season ?? undefined,
            episode_num: nextVideo.episode ?? undefined,
          });
          how = "its split-season cour";
        } else {
          malId = playing.malId;
          malEpisode = playing.episode;
          how = "the playing cour";
        }
      }
    }
    if (malId == null && splitQuery == null) return;
    void (async () => {
      if (splitQuery && playing) {
        const cour = await nextEpisodeCour(splitQuery, playing);
        if (!cour) return;
        malId = cour.malId;
        malEpisode = cour.episode;
        if (cour === playing) how = "the playing cour";
      }
      const present = await runtimeDepPresent("ffmpeg.exe").catch(() => false);
      if (!present) return;
      const r = await invoke<SkipDetectReply>("skip_detect", {
        action: {
          op: "prefetch",
          mal_id: malId,
          mal_episode: malEpisode,
          // Not `op` / `ed`: the action is tagged `op`.
          detect_op: wantOp,
          detect_ed: wantEd,
        },
      });
      console.info(
        `[skipdetect] next-episode theme prefetch mal=${malId} ep=${malEpisode} (${how}): `
        + `${r.result === "prefetch" && r.started ? "started" : "not started"}`,
      );
    })().catch((e) => console.warn(`[skipdetect] next-episode theme prefetch failed: ${String(e)}`));
  }, []);

  usePlaybackClock((time) => {
    if (!activeTarget) return;
    if (nextUpLeadSeconds <= 0) return; // user disabled the feature
    if (!duration || duration <= 0) return;
    // An error clip is not an episode, so do not spend an addon round-trip
    // pre-resolving "what's next" for it (see MIN_PLAUSIBLE_TITLE_S).
    if (isImplausiblyShortStream(duration)) return;
    if (!addons || addons.length === 0) return;
    const mt = (activeTarget.media_type ?? "").toLowerCase();
    if (mt !== "series" && mt !== "anime") return;
    if (nextUpDismissedFor.current === activeTarget.id) return;
    if (nextUpResolvedFor.current === activeTarget.id) return;

    const ratio = time / duration;
    const remaining = duration - time;
    // Trigger pre-resolve at 50 % ratio OR remaining ≤ leadSeconds*2,
    // whichever fires first. The lead*2 floor catches resumed-near-end
    // sessions where the user joined past the 50 % mark. When the
    // next-episode pre-scan could follow, it runs as soon as this file's
    // live detect settled instead (prescanWantsEarlyResolve), so the pre-scan
    // can start once the playing stream is healthy. The casting ref, not the
    // state: both are declared below this effect.
    if (ratio < 0.5 && remaining > nextUpLeadSeconds * 2) {
      const s = loadAuraSettings();
      const cour = skipCourRef.current;
      const early = prescanWantsEarlyResolve({
        autoSkipDetect: s.autoSkipDetect !== false,
        prescanSetting: s.prescanNextEpisode !== false,
        casting: prescanCastingRef.current,
        mediaType: activeTarget.media_type,
        playingHasMal: cour != null && cour.targetId === activeTarget.id && prescanCourEligible(cour.malId),
        liveSettled: prescanLiveSettled(skipDetectSettledSeqRef.current, skipChainSeqRef.current),
        kinds: prescanKinds(skipModesRef.current, true, duration),
      });
      // One early try per episode: a failed lookup falls back to the 50 %
      // mark rather than retrying on every playback tick.
      if (!early || nextUpEarlyTriedFor.current === activeTarget.id) return;
      nextUpEarlyTriedFor.current = activeTarget.id;
      console.info(`[next-up] pre-resolving ${activeTarget.id}'s next episode early, for the next-episode pre-scan`);
    }

    nextUpResolvedFor.current = activeTarget.id;
    const seriesId = activeTarget.series_id ?? activeTarget.id;
    const mediaType = activeTarget.media_type;
    const currentId = activeTarget.id;
    const playingDuration = duration;
    // The early (pre-scan) lookup runs minutes into the episode, when the
    // next one is least likely to be listed or indexed yet: a miss there
    // must not stick for the episode, so it hands over to the 50 % mark.
    const wasEarly = ratio < 0.5 && remaining > nextUpLeadSeconds * 2;
    const retryAtHalf = (why: string) => {
      if (nextUpResolvedFor.current === currentId) nextUpResolvedFor.current = null;
      console.info(`[next-up] early pre-resolve for ${currentId} ${why}; trying again at the 50 % mark`);
    };

    void (async () => {
      let next: Awaited<ReturnType<typeof resolveNextEpisode>> = null;
      try {
        // "none" ALWAYS. The card shows the real next episode and offers the
        // skip as a separate button, so the resolver must never quietly walk
        // past anything: that is what made "Play next episode" play something
        // else, and what hid the skip from the code that marks it.
        next = await resolveNextEpisode(addons, mediaType, seriesId, currentId, "none");
      } catch (e) {
        // A THROW is not an answer. The latch is claimed before the await so
        // the per-tick effect cannot fan out duplicate lookups, which meant one
        // transient addon failure silently killed Next-Up for the rest of the
        // episode. Release it so a later tick retries; the 50 %-progress gate
        // keeps that from becoming a hot loop.
        if (nextUpResolvedFor.current === currentId) nextUpResolvedFor.current = null;
        console.warn(`[next-up] resolve failed for ${currentId}: ${String(e)}`);
        return;
      }
      if (!next) {
        // No further aired episode — leave the CTA unmounted. The
        // resolved-for guard prevents another lookup until the user
        // navigates to a different episode.
        if (wasEarly) retryAtHalf("found no aired next episode");
        return;
      }
      if (nextUpResolvedFor.current === currentId) prefetchNextThemes(next.next, currentId, playingDuration);
      // Pre-fetch the first stream so the user's click feels instant.
      // If this returns null we still show the CTA but with a
      // "no stream found" hint rather than a play button. In parallel,
      // if the next episode is filler/recap, pre-resolve the next CANON
      // episode + its stream so the card can offer a one-tap "skip to
      // canon" (null when next isn't filler/recap or no canon lies ahead).
      const [stream, canon] = await Promise.all([
        // The caught-up probe already picked it (resolveNextEpisode).
        next.stream !== undefined ? next.stream : pickFirstStreamForEpisode(addons, mediaType, next.next.id, next.next),
        resolveCanonSkipTarget(addons, next.detail, mediaType, currentId, next.next),
      ]);
      // Judged by the stream the advance will use: the canon one when the end
      // screen auto-takes the skip, else the next episode's own.
      const toCanon = !!canon && autoSkipApplies(loadAuraSettings().nextUpSkipFillerRecap, next.next);
      if (wasEarly && !(toCanon ? canon?.stream : stream)) {
        retryAtHalf("found no stream");
        return;
      }
      // Guard against state changes during the await — only commit if
      // the active target hasn't moved on (user could have hit Next /
      // Back during the resolution).
      if (nextUpResolvedFor.current === currentId) {
        setNextUpInfo({ episode: next.next, stream, canon, detail: next.detail });
      }
    })();
  }, [activeTarget, duration, addons, nextUpLeadSeconds, prefetchNextThemes, skipDetectSettledTick]);

  // ── Next-episode pre-scan (src/app/useNextEpisodePrescan.ts) ──
  const { setPrescanTick, prescanCastingRef, setPrescanCasting } = useNextEpisodePrescan({
    activeTarget, addons, buffering, cacheSampleAtRef, cacheSeconds, demuxEof, duration,
    loadEpochRef, nextUpInfo, nextUpLeadSeconds, pausedRef, playbackSeeking, skipChainSeqRef,
    skipDetectSettledSeqRef, skipDetectSettledTick, skipModesRef, streamBroken, streamTruncated,
  });

  // ── Seek bar previews: warm-up and hold (src/app/useThumbPrewarm.ts) ──
  const previewsHeld = useThumbPrewarm({
    streamUrl: isLivePlayback || isTrailerPlayback ? null : activeStreamUrl,
    buffering, cacheSampleAtRef, cacheSeconds, castingRef: prescanCastingRef, demuxEof,
    firstFrameSeen, loadEpochRef, playbackSeeking, streamBroken, streamTruncated,
  });

  // The latch lives exactly as long as the card is up: every path that takes
  // it down (seek back, dismissal, a new load, truncation, EOS) clears it.
  // Declared BEFORE the display gate, so in a commit that both took the card
  // down and raised it again the clear runs first and the new latch stands.
  useEffect(() => {
    if (!nextUpVisible) {
      nextUpShownAtRef.current = null;
      nextUpRaisedTimeRef.current = null;
      nextUpPinnedRef.current = false;
    }
  }, [nextUpVisible]);

  // The ending that raised the card, skipped by hand while the card is up,
  // pins it (nextUpPinnedRef). Dispatched by PlayerOverlay's SkipController
  // only for a hand skip that seeked. "That raised the card": the card's
  // trigger is that ending's credible start (nextUpTriggerAt), and the skipped
  // window is the same ending (kind group and both edges within 3 s,
  // `handledIn`, so a refinement still counts), never just any ending.
  useEffect(() => {
    const onSkipUsed = (e: Event) => {
      const d = (e as CustomEvent<{ kind?: string; start?: number; end?: number }>).detail;
      if (!nextUpVisibleRef.current || !d || typeof d.kind !== "string") return;
      if (typeof d.start !== "number" || typeof d.end !== "number") return;
      const timing = nextUpTimingRef.current;
      const { edStart, edEnd } = timing;
      if (timing.edRisky || edStart == null || edEnd == null) return;
      if (nextUpTriggerAt(timing, durationRef.current, nextUpLeadRef.current) !== edStart) return;
      if (!handledIn([{ type: "ed", start: edStart, end: edEnd }], { type: d.kind, start: d.start, end: d.end })) return;
      nextUpPinnedRef.current = true;
    };
    window.addEventListener("aura:skip-segment-used", onSkipUsed);
    return () => window.removeEventListener("aura:skip-segment-used", onSkipUsed);
  }, []);

  // DISPLAY-GATE effect. ONE expression, in nextUpGate.ts: the card appears as
  // the elected ending STARTS (any source and level, Verified first; a Risky
  // one raises it together with its prompt); without one, with a TRUSTED ending (Layer 1) at max(ED end, end - lead), else at
  // end - lead. "end" is the detector's media end when known. The card has NO
  // countdown (NextUpCta.tsx), so appearing at the ED start costs nothing: an
  // unattended advance only happens at end of stream, after any after-credits
  // scene or preview. The countdown that used to start here is what skipped
  // them.
  usePlaybackClock((time) => {
    if (!activeTarget) {
      if (nextUpVisible) setNextUpVisible(false);
      return;
    }
    if (!nextUpInfo) return;
    if (nextUpDismissedFor.current === activeTarget.id) return;
    const timing = nextUpTimingRef.current;
    // A truncated stream must not offer "next episode" either: `eosActive` is
    // false precisely BECAUSE the Spotlight was suppressed, and mpv's keep-open
    // teleport parks the playhead a fraction of a second short of `duration`,
    // which satisfies the lead trigger outright.
    const shouldShow = !streamTruncatedRef.current
      && nextUpShouldShow(time, timing, duration, nextUpLeadSeconds);
    if (shouldShow) {
      const at = nextUpTriggerAt(timing, duration, nextUpLeadSeconds);
      const shownAt = nextUpShownAtRef.current;
      if (at != null) nextUpShownAtRef.current = shownAt == null ? at : Math.min(shownAt, at);
      if (nextUpRaisedTimeRef.current == null) nextUpRaisedTimeRef.current = time;
      if (!nextUpVisible) setNextUpVisible(true);
      return;
    }
    // Recoverable: seeking back out of the trigger region takes the card away
    // again, but only past a margin BEFORE the trigger point, so a card raised
    // at the ED end is never taken down by the lead-time arithmetic.
    if (
      nextUpVisible
      && (streamTruncatedRef.current
        || nextUpShouldHide(time, timing, duration, nextUpLeadSeconds, nextUpShownAtRef.current))
    ) {
      setNextUpVisible(false);
    }
  }, [activeTarget, duration, nextUpInfo, nextUpLeadSeconds, nextUpVisible,
      streamTruncated, streamTruncatedRef]);

  // Tear down a Next-Up card when a stream is proven truncated. Dispatched
  // from the verdict site in usePlayback, which cannot reach this state.
  useEffect(() => {
    const onTruncated = () => { setNextUpVisible(false); setNextUpInfo(null); };
    window.addEventListener("aura:stream-truncated", onTruncated);
    return () => window.removeEventListener("aura:stream-truncated", onTruncated);
  }, []);

  // "Hard EOF" NextUp forcer REMOVED (EOS Spotlight, 2026-05-19): it
  // was gated on the dead `eof` carrier (Rust never sets
  // PlaybackState.eof) so it never ran. End-of-stream now surfaces the
  // EOS Spotlight (App-level, gated on `eosActive`), which resolves the
  // next episode itself and supersedes the small NextUpCta — so the
  // "container reports a longer duration than the actual content" case
  // is covered by the Spotlight's own resolveNextEpisode call.

  /** Click-handler for the Next-Up CTA — flushes the current episode's
   *  resume offset, then routes the resolved stream + target through
   *  the same handlePlayStream the DetailView uses. The episode tag
   *  ("S02E01" etc.) is reconstructed from the VideoEntry's parsed
   *  fields so the OSD / SMTC titles look right. */
  // Advance playback to a SPECIFIC next episode + pre-resolved stream,
  // recording the CURRENT episode into History first (same gate as
  // handleExitPlayback). Shared by "Play next episode" and "Skip to canon"
  // so both carry the identical History/scrobble + target-build + swap path.
  const advanceToEpisode = useCallback(async (ep: VideoEntry, picked: StreamEntry) => {
    if (!activeTarget || advancingRef.current) return;
    if (partyHoldsEpisode()) return;
    const seriesId = activeTarget.series_id ?? activeTarget.id;

    // A pick from the episode's EMBEDDED streams is re-read first. It was made
    // at the pre-resolve (50 % in, or earlier), so it can be as old as the
    // rest of the episode plus any pause, and an embedded url can be an
    // expiring debrid or signed link that the stream-lost retry cannot mend
    // (it re-resolves from the fan-out only). getMetaDetailFallback refetches
    // a meta that embeds streams once it is past TTL_EMBEDDED_STREAMS_MS, so
    // the pick below is never older than that. When the re-read no longer
    // embeds any for the episode, the fan-out resolves it, as it would have
    // for a video that never embedded. A fan-out pick plays as picked: the
    // retry can re-resolve that one.
    let stream = picked;
    if (ep.streams?.includes(picked)) {
      const claim = {};
      advancingRef.current = claim;
      try {
        const live = () => advancingRef.current === claim && activeTargetRef.current?.id === activeTarget.id;
        const detail = await getMetaDetailFallback(addons, activeTarget.media_type, seriesId).catch(() => null);
        if (!live()) return;
        const fresh = detail?.videos?.find((v) => v.id === ep.id) ?? null;
        const again = await pickFirstStreamForEpisode(addons, activeTarget.media_type, ep.id, fresh);
        if (!live()) return;
        if (!again) {
          window.dispatchEvent(new CustomEvent("aura:player-toast", {
            detail: { message: "No streams found" },
          }));
          return;
        }
        stream = again;
      } finally {
        if (advancingRef.current === claim) advancingRef.current = null;
      }
    }

    // ── Record CURRENT episode into history before advancing ──
    // handlePlayStream swaps the active target without going through
    // handleExitPlayback, which is where the history-append normally
    // fires. Without this block, an episode finished via "Play next
    // episode" never lands in the History view (or in any of the
    // downstream consumers — recommendations, etc.). Mirrors the gate
    // in handleExitPlayback: meaningful = ≥ 80% AND ≥ 5 min watched.
    {
      const { time: watched, duration: dur } = playbackRef.current;
      // A truncated stream parks the playhead at `duration`, so the ratio
      // below reads 1.0 on an episode nobody finished. See streamTruncatedRef.
      const meaningfulRatio = dur > 0 && watched / dur >= 0.80 && !streamTruncatedRef.current;
      // Real summed forward-progress, NOT the raw playhead — seeking to
      // the end leaves watchedElapsedRef at ~0 so a skip-to-end episode
      // is correctly excluded from History.
      const meaningfulTime  = watchedElapsedRef.current >= 5 * 60;
      const playedEpisodeId = activeTarget.id;
      const isSeriesEpisode = activeTarget.series_id != null && activeTarget.series_id !== activeTarget.id;
      // Respect the shared per-play guard: the 90%-autocomplete (onAdvance)
      // and handleExitPlayback paths coordinate through autoHistoryWrittenId
      // so an episode is logged once. Without this check, an episode that
      // already crossed 90% (onAdvance wrote it + set the guard) gets a
      // SECOND row here when the user then clicks "Play next episode" — the
      // two writes carry different timestamps so addHistoryEntry's exact
      // (id, played_at) dedup doesn't catch them. That's the observed
      // double-add (~3-5 min apart) on binged anime.
      if (meaningfulRatio && meaningfulTime && playedEpisodeId
          && autoHistoryWrittenId.current !== playedEpisodeId) {
        // Same VideoEntry-first / id-parse-fallback shape as
        // handleExitPlayback's history append — see that block for
        // the rationale (post-AIOMetadata-patch non-tt ids would
        // otherwise mis-parse provider id as season).
        let season: number | null = activeTarget.season ?? null;
        let episode: number | null = activeTarget.episode_num ?? null;
        if (isSeriesEpisode
            && (season == null || episode == null)
            && playedEpisodeId.startsWith("tt")) {
          const parts = playedEpisodeId.split(":");
          if (parts.length >= 3) {
            const s = Number(parts[parts.length - 2]);
            const e = Number(parts[parts.length - 1]);
            if (season == null && Number.isFinite(s)) season = s;
            if (episode == null && Number.isFinite(e)) episode = e;
          }
        }
        const libRecord = library.find((i) => i.id === seriesId) ?? null;
        addHistoryEntry({
          id:            playedEpisodeId,
          parent_id:     isSeriesEpisode ? seriesId : undefined,
          name:          activeTarget.name,
          media_type:    activeTarget.media_type,
          poster:        libRecord?.poster ?? selectedMeta?.poster ?? null,
          background:    libRecord?.background ?? selectedMeta?.background ?? null,
          season,
          episode,
          episode_title: activeTarget.episode_title ?? null,
          played_at:     new Date().toISOString(),
          duration:      dur || undefined,
          watched_seconds: watched,
          // Capture the addon's AniList mapping NOW, while we still have the
          // VideoEntry. A History row scrobbled later has no way to recover it,
          // and without it AniList mis-resolves split-cour anime — see the field
          // docs in historyStore.ts. Never a Fix match pick's pair
          // (`anilist_from_pick`): a pick can be changed or cleared later, and
          // a row would keep scrobbling the entry the user rejected; without
          // a pair the History scrobble reads the CURRENT pick when it sends
          // (pickSend.ts), else resolves the title afresh.
          anilist_id:      activeTarget.anilist_from_pick ? null : activeTarget.anilist_id ?? null,
          anilist_episode: activeTarget.anilist_from_pick ? null : activeTarget.anilist_episode ?? null,
        });
        // Claim the guard so handleExitPlayback (and a same-play onAdvance)
        // won't re-log this episode. Released when another episode loads.
        // This row holds where the play stopped, so nothing raises it.
        autoHistoryWrittenId.current = playedEpisodeId;
        autoHistoryPlayedAt.current = null;
      } else if (playedEpisodeId && autoHistoryWrittenId.current === playedEpisodeId
          && autoHistoryPlayedAt.current && !streamTruncatedRef.current) {
        // The 80 % path logged this play at 80 %: record where it stopped.
        raiseHistoryWatched(playedEpisodeId, autoHistoryPlayedAt.current, watched, dur);
      }
    }

    const tag =
      ep.season != null && ep.episode != null
        ? `S${String(ep.season).padStart(2, "0")}E${String(ep.episode).padStart(2, "0")}`
        : ep.episode != null ? `Episode ${ep.episode}` : undefined;
    const target = {
      id:            ep.id,
      series_id:     seriesId,
      media_type:    activeTarget.media_type,
      name:          activeTarget.name,
      episode:       tag,
      episode_title: ep.title ?? undefined,
      season:        ep.season ?? undefined,
      episode_num:   ep.episode ?? undefined,
      // Carry the OUTGOING episode's scoring signals into the next one.
      // Same series means same original language / production countries /
      // genres, so re-nesting them is exact, not a guess.
      //
      // Without this the advance handed handlePlayStream a target with no
      // `scoring`, which nulled activeScoringMeta AND the anime-detection
      // fields on activeTarget. The audio scorer then could not resolve the
      // "original" token in the priority list, silently dropped it, and
      // auto-selected the English dub on a Japanese-original show from the
      // second episode of a binge onward. Same class of loss the
      // useScrobble is_anime comment describes for AniList.
      //
      // activeScoringMeta is preferred over the flattened activeTarget
      // fields because it also carries `country`, which ActiveScrobbleTarget
      // has no slot for and which is the scorer's last-resort tier.
      // handlePlayStream does not clear it until later in this same call, so
      // it still holds the outgoing episode's values here. Mirrors the
      // re-nest in onPickSource.
      scoring: activeScoringMeta ?? {
        original_language:    activeTarget.original_language ?? null,
        production_countries: activeTarget.production_countries ?? [],
        genres:               activeTarget.genres ?? undefined,
        country:              null,
      },
    };
    // Tear the end screen down BEFORE clearing nextUpInfo. The Spotlight
    // derives its mode from `episode`, so a still-mounted eosActive with a null
    // nextUpInfo renders the "You've finished <title>" END-CARD for the whole
    // load, which is seconds, not a flash. The id-keyed reset effect clears
    // eosActive too, but not until setActiveTarget lands at the very end of
    // handlePlayStream.
    setEosActive(false);
    setNextUpInfo(null);
    await handlePlayStream(stream, target);
    // Allow the new target's CTA to arm when its own end approaches.
    nextUpResolvedFor.current = null;
  }, [activeTarget, activeScoringMeta, addons, library, selectedMeta]);

  // Follow the host to another episode of this title (the store calls it).
  // In place when this player already knows that episode as its Next-Up and
  // the host's own stream is among its sources: the same swap Play next does,
  // so fullscreen stays. Anything else lands on the episode's stream picker.
  wtFollowRef.current = (t) => {
    const at = activeTarget;
    const ep = nextUpInfo?.episode;
    if (!at || !ep || ep.id !== t.videoKey || !t.streamKey || (at.series_id ?? at.id) !== t.metaId) {
      openRoomVideo();
      return;
    }
    // Casting the party title: the TV stays on its episode, so nothing local
    // moves either (as for a member not following the host).
    if (castHoldsPlayer()) return;
    const key = t.streamKey;
    void (async () => {
      // A fresh read of the episode's embedded streams (an old url may be
      // stale), then the host's own release from it or from the addons. Passed
      // on as a copy: advanceToEpisode re-reads an embedded pick and would
      // play the first stream instead of the host's.
      const detail = await getMetaDetailFallback(addons, at.media_type, at.series_id ?? at.id).catch(() => null);
      const fresh = detail?.videos?.find((v) => v.id === ep.id) ?? ep;
      const stream = await pickPartyStreamForEpisode(addons, at.media_type, ep.id, fresh, key);
      const w = getWatchState();
      if (w.status !== "connected" || w.roomVideoKey !== ep.id || activeTargetRef.current?.id !== at.id) return;
      if (stream) await advanceToEpisode(ep, { ...stream });
      else openRoomVideo();
    })();
  };
  const onNextUpPlay = useCallback(async () => {
    if (!nextUpInfo || !nextUpInfo.stream) return;
    // Deliberately marks NOTHING. This button plays the episode it names, so
    // if that is filler the user is watching it, not skipping it. The skip
    // button beside it is the one that jumps a run, and it is the only path
    // that writes skip marks.
    await advanceToEpisode(nextUpInfo.episode, nextUpInfo.stream);
  }, [nextUpInfo, advanceToEpisode]);

  // Skip past all upcoming filler/recap straight into the pre-resolved next
  // canon episode. Only wired when `nextUpInfo.canon` is present.
  const onNextUpSkip = useCallback(async (auto = false) => {
    if (!nextUpInfo?.canon) return;
    // Before the marks below: a refused skip must not tag the run as skipped.
    if (partyHoldsEpisode()) return;
    const skippedEps = nextUpInfo.canon.skipped;
    if (skippedEps.length > 0 && activeTarget) {
      // `userInitiated` is the scrobble gate, and an UNATTENDED countdown is
      // not user-initiated. Falling asleep through a filler run should leave
      // purple tags you can clear, not a dozen scrobbled plays you have to undo
      // on another website one at a time. The marks are written either way, so the
      // local record is the same however the skip fired.
      void markEpisodesSkipped(
        skippedEps.map((v: VideoEntry) => ({
          id: v.id,
          parentId: activeTarget.series_id ?? activeTarget.id,
          name: activeTarget.name,
          mediaType: activeTarget.media_type,
          season: v.season,
          episode: v.episode,
          episodeTitle: v.title ?? null,
          // The SERIES art, resolved the same way the natural-finish History
          // row does. These were null, so every skip row in History rendered
          // art-less next to played rows that had a poster.
          poster: library.find((i) => i.id === (activeTarget.series_id ?? activeTarget.id))?.poster
            ?? selectedMeta?.poster ?? null,
          background: library.find((i) => i.id === (activeTarget.series_id ?? activeTarget.id))?.background
            ?? selectedMeta?.background ?? null,
          anilistId: (v as { anilist_id?: number | null }).anilist_id ?? null,
          anilistEpisode: (v as { anilist_episode?: number | null }).anilist_episode ?? null,
        })),
        {
          userInitiated: !auto,
          autoScrobbleEnabled: scrobbleConn.autoScrobbleEnabled,
          scrobbleScope: scrobbleConn.scope,
          services: connectedServices(scrobbleConn),
        },
      );
    }
    await advanceToEpisode(nextUpInfo.canon.episode, nextUpInfo.canon.stream);
  }, [nextUpInfo, advanceToEpisode, activeTarget, scrobbleConn, library, selectedMeta]);

  const onNextUpDismiss = useCallback(() => {
    if (activeTarget) {
      nextUpDismissedFor.current = activeTarget.id;
    }
    // Dismissing is attendance: it resets the still-watching streak, and it
    // counts as refusing the auto-advance so the end-of-stream Spotlight does
    // not arm a fresh countdown a minute later.
    autoAdvanceStreakRef.current = 0;
    setAutoAdvanceCancelled(true);
    // A countdown that fired just before this may still be re-reading its
    // stream: the refusal withdraws it.
    advancingRef.current = null;
    setNextUpInfo(null);
  }, [activeTarget]);

  /** Play a Live TV channel. Builds a synthetic StreamEntry + an `iptv:`
   *  target with media_type "tv" so the rest of the app treats it as a
   *  live stream. The `isLivePlayback` derivation below keys off that
   *  shape to suppress the scrubber, resume prompt, scrobble, and
   *  history / Continue-Watching writes — none of which make sense for an
   *  infinite live stream. resolve_stream routes HLS (.m3u8, HTTP or HTTPS)
   *  DIRECT to MPV — a proxied manifest breaks segment-URI resolution and
   *  trips provider UA gating — and only single-file HTTP (.ts/.mp4) goes
   *  through the bridge, so no playback change is needed here. */
  const handlePlayChannel = useCallback(
    (channel: IptvChannel, playlist: IptvPlaylist) => {
      if (!channel.url) return;
      const stream: StreamEntry = {
        title:       channel.name,
        addon_name:  playlist.name,
        url:         channel.url,
        info_hash:   null,
        file_idx:    null,
        description: null,
        filename:    null,
      };
      const target = {
        id:         `iptv:${channel.id}`,
        media_type: "tv",
        name:       channel.name,
        logo:       channel.logo ?? undefined,
      };
      void handlePlayStream(stream, target, { proxyUrl: playlist.proxyUrl ?? null });
    },
    [handlePlayStream],
  );

  // ── Watch Trailer ───────────────────────────────────────────────────
  // Plays a title's YouTube trailer in Aura's own MPV player (not a webview
  // popup / the browser). MPV can't open a YouTube page, so the id is resolved
  // to a direct CDN URL via yt-dlp (an on-demand binary fetched on first use)
  // and that plain HTTPS URL is fed through the normal play path. The synthetic
  // `trailer:<ytId>` target shape drives every VOD carve-out (no scrobble /
  // history / Continue-Watching / resume) via `isTrailerPlayback`.
  const handlePlayTrailer = useCallback(
    async (ytId: string, title: string) => {
      // Spam-click guard: the yt-dlp download + resolve takes a few seconds and
      // the DetailView button stays clickable until the player opens over it.
      if (trailerLaunchingRef.current) return;
      trailerLaunchingRef.current = true;
      setTrailerLaunching(ytId);
      try {
      const center = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
      // Verify yt-dlp on EVERY launch, not only when the file is missing
      // (runtimeDepPresent is existence-only). ensure_runtime_dep accepts the
      // copy when its SHA-256 is this build's pin OR the recorded hash of a
      // signed upstream release it updated to (runtime_deps.rs "yt-dlp
      // auto-update"; the pin is only the first install), and reinstalls
      // anything else. One hash of an ~18 MB file when the copy is current,
      // which is noise next to the ~2 s yt-dlp resolve that follows.
      // Progress is only shown once bytes actually start moving, so the check
      // itself never flashes "Setting up".
      try {
        await ensureRuntimeDep("yt-dlp.exe", (p) => {
          setTrailerDepProgress(p.total > 0 ? p.downloaded / p.total : 0);
        });
      } catch (e) {
        showFlyUpToast(`Couldn't set up trailer playback: ${String(e)}`, { ...center, tone: "danger" });
        return;
      } finally {
        setTrailerDepProgress(null);
      }
      // Default quality comes from the sharable `trailer_quality` setting;
      // the in-player menu can override it per trailer afterward. 1080p+ is
      // DASH (yt-dlp returns a separate audio URL the engine mux-pairs).
      let quality = "1080";
      try {
        const s = await invoke<{ trailer_quality?: string }>("get_settings");
        if (s?.trailer_quality) quality = s.trailer_quality;
      } catch { /* fall back to 1080 */ }

      let res: TrailerResolution;
      try {
        res = await invoke<TrailerResolution>("resolve_trailer_url", {
          ytId, maxHeight: qualityToHeight(quality),
        });
      } catch (e) {
        showFlyUpToast(`Trailer unavailable: ${String(e)}`, { ...center, tone: "danger" });
        return;
      }
      activeTrailerYtIdRef.current = ytId;
      currentTrailerHeightRef.current = res.height;
      setTrailerMaxHeight(res.max_height_available);
      // Highlight the rung that's ACTUALLY playing (not the requested one).
      setTrailerQuality(heightToRung(res.height));
      setTrailerQualityLabel(res.quality_label);

      const stream: StreamEntry = {
        title:       `${title} — Trailer`,
        addon_name:  "YouTube",
        url:         res.video_url,
        info_hash:   null,
        file_idx:    null,
        description: null,
        filename:    null,
      };
      const target = {
        id:         `trailer:${ytId}`,
        media_type: "trailer",
        name:       title,
      };
      // forceStartSeconds: 0 forces a clean start (no resume prompt — a trailer
      // has no library record / saved position anyway). audioFileUrl is the
      // separate DASH audio stream (null for a muxed 720p single file).
      //
      // AWAITED, not fire-and-forget: handlePlayStream sets activeTarget as the
      // last statement of its try, so awaiting is what makes the pending state
      // (and the spam guard) cover the whole click -> first-frame window. A
      // void call released both while resolve_stream / load_video were still
      // running, which is most of the dead time the user actually sees.
      await handlePlayStream(stream, target, {
        forceStartSeconds: 0,
        audioFileUrl: res.audio_url ?? undefined,
      });
      } finally {
        trailerLaunchingRef.current = false;
        setTrailerLaunching(null);
      }
    },
    [handlePlayStream],
  );

  // In-player trailer quality switch: re-resolve at the chosen height and
  // swap in place at the current playhead (reuses handlePlayStream's
  // forceStartSeconds path, exactly like the source switcher). Persists the
  // choice as the new default. Guarded against overlapping re-resolves.
  const handleSetTrailerQuality = useCallback(
    async (quality: string) => {
      const ytId = activeTrailerYtIdRef.current;
      if (!ytId || trailerResolvingRef.current) return;
      const t = writebackTarget.current;
      if (!t || !t.id.startsWith("trailer:")) return;
      // Same rule as onPickSource, and for the same reason: a quality swap
      // replays the SAME trailer, so the live playhead is the right answer -
      // but only while it is ours. handlePlayStream resolves when load_video
      // returns, which is BEFORE mpv reports the file open, so a second
      // quality pick in that gap sees a sealed (0) position and would restart
      // the trailer from the top. lastStartSecondsRef carries the offset the
      // in-flight load was issued with, so it is scoped to this play.
      const startAt = ownedTime() ?? lastStartSecondsRef.current ?? 0;
      const center = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
      trailerResolvingRef.current = true;
      setIsTrailerResolving(true);
      try {
        const res = await invoke<TrailerResolution>("resolve_trailer_url", {
          ytId, maxHeight: qualityToHeight(quality),
        });
        // Reflect what ACTUALLY resolved (label + highlighted rung), and keep
        // the menu gated to what this title offers. Persist the user's REQUEST
        // as the default so a future trailer that does offer it honours it.
        setTrailerMaxHeight(res.max_height_available);
        setTrailerQualityLabel(res.quality_label);
        setTrailerQuality(heightToRung(res.height));
        invoke("update_settings", { patch: { trailer_quality: quality } })
          .then(() => window.dispatchEvent(new CustomEvent("aura:backend-settings-changed", {
            detail: { keys: ["trailer_quality"] },
          })))
          .catch(() => {});
        // Resolves to the SAME height already playing (e.g. re-selecting the
        // current rung) — skip the reload so the picture doesn't stutter.
        if (res.height === currentTrailerHeightRef.current) {
          return;
        }
        currentTrailerHeightRef.current = res.height;
        const stream: StreamEntry = {
          title:       `${t.name} — Trailer`,
          addon_name:  "YouTube",
          url:         res.video_url,
          info_hash:   null,
          file_idx:    null,
          description: null,
          filename:    null,
        };
        const target = { id: `trailer:${ytId}`, media_type: "trailer", name: t.name };
        await handlePlayStream(stream, target, {
          forceStartSeconds: startAt,
          audioFileUrl: res.audio_url ?? undefined,
        });
      } catch (e) {
        // Resolve failed — the highlight never changed (it's set from the
        // actual result only on success), so just surface the error.
        showFlyUpToast(`Couldn't switch quality: ${String(e)}`, { ...center, tone: "danger" });
      } finally {
        trailerResolvingRef.current = false;
        setIsTrailerResolving(false);
      }
    },
    // lastStartSecondsRef is a stable ref, so it needs no dep entry.
    [handlePlayStream, ownedTime],
  );

  // ── EOS Spotlight wiring (2026-05-19) ───────────────────────────────
  // Pure id→LibraryItem index for the spoiler gate (mirrors what
  // LibraryProvider builds; passed to EosSpotlight + EpisodePanel so the
  // blur rule is byte-identical to DetailView without re-implementing).
  const libraryById = useMemo(() => {
    const m = new Map<string, LibraryItem>();
    for (const it of library) { if (!it.removed) m.set(it.id, it); }
    return m;
  }, [library]);

  // Resolution state for the Spotlight: idle (not at EOS) → resolving →
  // ready (a next episode exists; reuse `nextUpInfo`) | none (END-CARD:
  // movie / finale / caught-up-unaired). `eosCaughtUpUnaired` only flips
  // true when a LATER episode exists but hasn't aired yet (so the
  // END-CARD wording differs from a true finale).
  const [eosResolve, setEosResolve] = useState<"idle" | "resolving" | "ready" | "none">("idle");
  const [eosCaughtUpUnaired, setEosCaughtUpUnaired] = useState(false);
  const [eosNextAirMs, setEosNextAirMs] = useState<number | null>(null);
  const [eosEpisodesOpen, setEosEpisodesOpen] = useState(false);
  /** Episode id whose EOS resolution has already been kicked off, so
   *  the resolution effect's own `setEosResolve("resolving")` re-run
   *  doesn't fire a duplicate addon round-trip. Reset when the EOS
   *  screen tears down (eosActive false / target change). */
  const eosResolveStartedFor = useRef<string | null>(null);

  // Drive the resolution when the EOS screen activates. The pre-resolve
  // effect usually populated `nextUpInfo` already (fires at 50 %), so
  // the common path is an instant "ready". When it didn't (short
  // episode, resume-near-end, container shorter than metadata), resolve
  // here. Movies skip straight to END-CARD.
  useEffect(() => {
    if (!eosActive || !activeTarget) {
      setEosResolve("idle");
      setEosCaughtUpUnaired(false);
      setEosNextAirMs(null);
      setEosEpisodesOpen(false);
      eosResolveStartedFor.current = null;
      return;
    }
    const mt = (activeTarget.media_type ?? "").toLowerCase();
    const isSeriesLike = mt === "series" || mt === "anime";
    // Entry trace — fires whenever the EOS resolver runs, so a "why is there no
    // [eos] caught-up line / why finale" report shows which path it took: a
    // non-series END-CARD, a pre-resolved NEXT-UP (no caught-up check), an
    // already-settled resolve, or the caught-up walk (which logs its own line).
    console.info(
      `[eos] resolve enter id=${activeTarget.id} series_id=${activeTarget.series_id ?? "none"} ` +
        `mt=${mt || "none"} seriesLike=${isSeriesLike} nextUp=${nextUpInfo ? "ready" : "none"} resolve=${eosResolve}`,
    );
    if (!isSeriesLike) { setEosResolve("none"); return; }
    if (nextUpInfo) { setEosResolve("ready"); return; }
    if (eosResolve === "ready" || eosResolve === "none") return;
    // Once per current episode. `eosResolve` is deliberately NOT a dep of this
    // effect: while it was, the setEosResolve("resolving") below re-ran the
    // effect, and the re-run's cleanup flipped `cancelled` on the lookup that
    // had only just started. The resolve then sat on "resolving" forever,
    // which the Spotlight renders as a permanent spinner, so the finale and
    // caught-up end cards never appeared at all. The started-for ref is the
    // only re-entry guard needed here.
    if (eosResolveStartedFor.current === activeTarget.id) return;
    eosResolveStartedFor.current = activeTarget.id;
    setEosResolve("resolving");
    const seriesId = activeTarget.series_id ?? activeTarget.id;
    const mediaType = activeTarget.media_type;
    const currentId = activeTarget.id;
    let cancelled = false;
    void (async () => {
      // "none" always, matching the Next-Up resolver above. No caught-up probe
      // here: its stream fan-out would hold the end screen on a spinner. It
      // runs after the caught-up card is up (below).
      const res = await resolveNextEpisode(addons, mediaType, seriesId, currentId, "none", { probe: false });
      if (cancelled) return;
      if (res) {
        const [stream, canon] = await Promise.all([
          res.stream !== undefined ? res.stream : pickFirstStreamForEpisode(addons, mediaType, res.next.id, res.next),
          resolveCanonSkipTarget(addons, res.detail, mediaType, currentId, res.next),
        ]);
        if (cancelled) return;
        setNextUpInfo({ episode: res.next, stream, canon, detail: res.detail });
        setEosResolve("ready");
        return;
      }
      // No AIRED next episode. Distinguish "true finale" from "caught
      // up — next season not yet aired": re-run the walk ignoring the
      // aired filter (a far-future `now`); a hit there means a later
      // episode exists but simply hasn't aired.
      // RICHEST detail (most videos) for the caught-up vs finale call: the
      // richest entry cached so far (which may be the only one, and lean), else
      // the richest across addons. peekCachedDetailById / getMetaDetailFallback
      // can return a leaner entry (freshest-by-ts, or the FIRST addon with
      // any videos) that omits future-dated episodes, making a still-airing
      // show look finished (wrong "Series finale" + a missing countdown).
      const detail =
        peekRichestCachedDetailById(seriesId) ??
        (await getRichestMetaDetail(addons, mediaType, seriesId));
      if (cancelled) return;
      const laterIgnoringAir = detail
        ? findNextEpisode(detail, currentId, Number.MAX_SAFE_INTEGER,
            loadAuraSettings().nextUpSkipFillerRecap)
        : null;
      const nextAirMs = detail ? (nextAiringEpisode(detail.videos, undefined, { mainRunOnly: true })?.targetMs ?? null) : null;
      // Series airing status (surfaced from the addon meta — Cinemeta/TMDB
      // "Ended"/"Returning Series", Kitsu/MAL "finished"/"finished_airing"/
      // "current", etc.). The video-list signals above (laterIgnoringAir /
      // nextAirMs) only catch shows whose meta already LISTS a future episode;
      // a still-airing show whose next episode hasn't been added to the meta
      // yet (Wistoria after its last AIRED episode) has neither, so without a
      // status check it wrongly reads as a finale. We flip to "caught up" only
      // on POSITIVE evidence the series is NOT over — an explicit non-ended
      // status, or (when the addon omits status) an open-ended release-info run
      // like "2024–". A missing/unknown status alone stays on the finale path,
      // so status-less addons don't suppress legitimate finale cards for shows
      // that genuinely ended. The ended-match is a substring test so MAL's
      // "finished_airing" is covered while every ongoing vocab term is not.
      const statusRaw = (detail?.status ?? "").trim();
      const endedStatus = statusRaw !== "" && /(ended|finished|cancell?ed|complete)/i.test(statusRaw);
      const ongoingStatus = statusRaw !== "" && !endedStatus;
      const openEndedRun =
        statusRaw === "" && /^\d{4}\s*[-–—]\s*$/.test((detail?.release_info ?? "").trim());
      // Cloud release signal (videos-independent; imdb-keyed). For tt-keyed
      // series — which INCLUDES AIOMetadata anime mapped to imdb ids like
      // Wistoria's tt31889371 — the cloud poller tracks the upstream schedule
      // and knows the NEXT episode even when the addon meta lists none, emits
      // no status, and carries an ambiguous closed releaseInfo ("2024-2026").
      // A populated `next_aired` is hard proof the series is still going (a
      // genuinely-ended show has next_aired=null), so it's both a reliable
      // caught-up signal AND a real countdown target. Kitsu/anidb-keyed series
      // aren't in the imdb-keyed store → getReleaseSignal returns
      // undefined/null and we fall back to the addon-meta signals above.
      const sig = getReleaseSignal(seriesId);
      // IGNORE a season-0 next_aired: specials/OVAs (e.g. tt5626028:0:24) are
      // NOT "the series is still airing" — a finished show whose only upcoming
      // cloud entry is a special must still read as a finale. Prefer the
      // `season` field; fall back to parsing the `:S:E` tail of a tt-style id
      // when the field is absent.
      const cloudNext = sig?.next_aired ?? null;
      const cloudNextIsSpecial =
        cloudNext != null &&
        (cloudNext.season === 0 || /^tt\d+:0:\d+$/.test(cloudNext.id ?? ""));
      const cloudHasNext = cloudNext != null && !cloudNextIsSpecial;
      const cloudNextMs =
        cloudHasNext && cloudNext?.aired_at ? Date.parse(cloudNext.aired_at) : NaN;
      const caughtUp =
        !!laterIgnoringAir || ongoingStatus || nextAirMs != null || openEndedRun || cloudHasNext;
      // Countdown target: prefer the meta's future-dated episode, else the
      // cloud's next_aired when it's genuinely in the future. Null leaves the
      // "next episode hasn't been scheduled yet" copy (correct when caught up
      // via status/open-ended run with no known date).
      const effectiveNextAirMs =
        nextAirMs != null
          ? nextAirMs
          : Number.isFinite(cloudNextMs) && cloudNextMs > Date.now()
            ? cloudNextMs
            : null;
      console.info(
        `[eos] caught-up check seriesId=${seriesId} ` +
          `(targetSeriesId=${activeTarget.series_id ?? "none"} targetId=${currentId}) ` +
          `videos=${detail?.videos?.length ?? 0} ` +
          `laterIgnoringAir=${laterIgnoringAir ? laterIgnoringAir.id : "none"} ` +
          `nextAirMs=${nextAirMs ?? "none"} status=${statusRaw || "none"} ended=${endedStatus} ` +
          `cloudNext=${cloudNext ? `${cloudNext.id ?? "yes"}${cloudNextIsSpecial ? "(S0,ignored)" : ""}` : "none"} ` +
          `caughtUp=${caughtUp}`,
      );
      setEosCaughtUpUnaired(caughtUp);
      setEosNextAirMs(effectiveNextAirMs);
      setEosResolve("none");
      // Caught up on an airing show: the next episode may be out under a late
      // listing (availableEarly.ts). A hit swaps the caught-up card for the
      // Next-Up one (nextUpInfo set -> "ready" above).
      // Its own catch: a failure here must not replace the caught-up card
      // with the finale one (the outer catch below).
      if (!caughtUp) return;
      try {
        const found = await probeNextEpisode(addons, mediaType, seriesId, currentId, detail);
        if (cancelled || !found) return;
        const [stream, canon] = await Promise.all([
          found.stream !== undefined ? found.stream : pickFirstStreamForEpisode(addons, mediaType, found.next.id, found.next),
          resolveCanonSkipTarget(addons, found.detail, mediaType, currentId, found.next),
        ]);
        if (cancelled) return;
        console.info(`[eos] ${found.next.id} turned out to be out already: offering it`);
        setNextUpInfo({ episode: found.next, stream, canon, detail: found.detail });
      } catch (e) {
        console.warn(`[eos] caught-up probe failed for ${currentId}: ${String(e)}`);
      }
    })().catch((e) => {
      // A THROW anywhere in the walk (addon fetch, richest-meta fetch, stream
      // pick) used to reject this IIFE silently, leaving `eosResolve` on
      // "resolving" for good with the started-for latch already claimed, so it
      // never retried either. That was survivable only because the Spotlight
      // rendered the END-CARD while resolving; now that it correctly renders a
      // spinner instead, an unhandled throw would park the user on that
      // spinner forever. Fall through to the end card - the honest answer when
      // we could not find a next episode - and release the latch so a later
      // re-entry can try again.
      if (cancelled) return;
      console.warn(`[eos] resolve failed for ${currentId}: ${String(e)}`);
      if (eosResolveStartedFor.current === currentId) eosResolveStartedFor.current = null;
      setEosCaughtUpUnaired(false);
      setEosNextAirMs(null);
      setEosResolve("none");
    });
    return () => { cancelled = true; };
  }, [eosActive, activeTarget, addons, nextUpInfo]);
  // (EOS action handlers are defined just below handleExitPlayback —
  // they depend on it, which is declared later in this component.)

  // ── Global last-used volume ──
  // Volume is a property of the user's environment (headphones loud, TV
  // quiet) — NOT a property of the content. Save on user-initiated
  // changes (via commitVolumeAndSave) and re-apply on every stream load.
  // Keyed on the target ID, not the object: the absolute_episode_num / anilist
  // enrichment patches activeTarget in place (same id, new object identity)
  // seconds after load, and an object-keyed dep re-read the PERSISTED
  // last_volume at that moment. Landing inside the 600 ms save debounce, that
  // reverted a volume the user had just set (settings ended up correct, mpv did
  // not). mpv keeps `volume` across loadfile, so a same-id source swap needs no
  // re-apply.
  useEffect(() => {
    if (!activeTarget) return;
    invoke<{ last_volume?: number }>("get_settings")
      .then((s) => {
        if (typeof s.last_volume === "number") {
          invoke("set_volume", { volume: s.last_volume }).catch(() => {});
        }
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTarget?.id]);

  // Wrap commitVolume so user-driven changes also persist (debounced).
  // CRITICAL: save only fires for USER-initiated commits, not for the
  // polling sync that reads volume back from MPV. The previous version
  // saved on every `volume` state change, which raced with the
  // apply-saved-volume effect: MPV reported 0 momentarily during
  // loadfile, that landed in React state, and the save effect wrote
  // last_volume = 0 before the apply settled. End result: slider
  // showed 0 % while audio kept playing at the saved level.
  const volSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitVolumeAndSave = useCallback((v: number) => {
    commitVolume(v);
    if (volSaveTimer.current) clearTimeout(volSaveTimer.current);
    volSaveTimer.current = setTimeout(() => {
      invoke("update_settings", { patch: { last_volume: v } }).catch(() => {});
    }, 600);
  }, [commitVolume]);

  // ── Deep-link query (set from the Tauri deep-link event below) ──
  const [deepLinkSearch, setDeepLinkSearch] = useState<string | null>(null);
  // Stable so PageColumn's memo holds (it was an inline closure in the JSX).
  const onDeepLinkConsumed = useCallback(() => setDeepLinkSearch(null), []);

  // Recently-cleared CW items. Stremio's datastore is eventually consistent
  // on `_mtime` — even after a successful libraryClearProgress, a refetch
  // within the eventual-consistency window can return the OLD state with
  // a non-zero timeOffset, undoing the user's clear. We keep a 5-minute
  // post-clear window where we forcibly re-zero matching items in any
  // library_get response. After that the server should be settled.
  const recentlyCleared = useRef<Map<string, number>>(new Map());
  const CLEAR_WINDOW_MS = 5 * 60 * 1000;
  const overlayRecentClears = useCallback((items: LibraryItem[]): LibraryItem[] => {
    const now = Date.now();
    let dropped = 0;
    for (const [id, ts] of recentlyCleared.current.entries()) {
      if (now - ts > CLEAR_WINDOW_MS) {
        recentlyCleared.current.delete(id);
        dropped++;
      }
    }
    if (dropped) console.info(`[cw-clear] expired ${dropped} entries from recent-clear set`);
    if (recentlyCleared.current.size === 0) return items;
    return items.map((i) =>
      recentlyCleared.current.has(i.id)
        ? { ...i, state: { ...i.state, timeOffset: 0 } }
        : i
    );
  }, []);

  // Latest request wins: a response whose generation moved on is dropped whole,
  // because it may be another account's (bumped before any account swap, ahead
  // of the manual-watched scope change its mirror would write into) or older than
  // one already applied. Not comparable through sessionRef: that lags the swap.
  const libraryLoadGenRef = useRef(0);
  // The account whose list is on screen, warm or fetched. The warm cache is for
  // that first paint only: on a refetch it would bring back what was just removed.
  const libraryPaintedKeyRef = useRef<string | null>(null);
  const invalidateLibraryLoads = useCallback(() => {
    libraryLoadGenRef.current += 1;
    libraryPaintedKeyRef.current = null;
    setLibraryLoadFailed(false);
  }, []);

  const loadLibrary = useCallback(async (sess: UserSession | null) => {
    const gen = ++libraryLoadGenRef.current;
    if (!sess?.auth_key) { setLibrary([]); setRawLibrary([]); setLibraryLoaded(true); return; }
    // Warm-start from the localStorage cache so the user sees their library
    // instantly on app launch — Stremio's `datastoreGet` round-trip can take
    // a second or two on cold network. Keyed by the STABLE user_id when known:
    // Stremio rotates auth_key on EVERY login, so an auth_key-prefixed key never
    // hits across logins (defeating the warm-start it exists for) and orphans a
    // blob each time. Fall back to the auth_key prefix for legacy sessions that
    // predate user_id (backfilled next launch). Replaced by the fresh fetch.
    const cacheKey = `aura:library:${
      sess.user_id && sess.user_id.trim() ? `u:${sess.user_id}` : `k:${sess.auth_key.slice(0, 12)}`
    }`;
    const paintWarm = (): boolean => {
      try {
        const raw = localStorage.getItem(cacheKey);
        const cached = raw ? JSON.parse(raw) as LibraryItem[] : null;
        if (Array.isArray(cached) && cached.length > 0) {
          // metaCache hydrates synchronously at module import, so any
          // fresh poster URLs we warmed in the previous session are
          // already in memory. Apply them to the warm-start cache so
          // tile artwork is correct on the first paint instead of
          // flickering through the stale-URL set.
          const posterMap = peekFreshestPostersByIds(cached.map((it) => it.id));
          const warmed = posterMap.size > 0
            ? cached.map((it) => {
                const fresh = posterMap.get(it.id);
                return fresh && fresh !== it.poster ? { ...it, poster: fresh } : it;
              })
            : cached;
          setLibrary(overlayRecentClears(warmed));
          setLibraryLoaded(true);
          setLibraryLoadFailed(false);
          libraryPaintedKeyRef.current = cacheKey;
          return true;
        }
      } catch { /* malformed cache: ignore */ }
      return false;
    };
    if (libraryPaintedKeyRef.current !== cacheKey) paintWarm();

    try {
      const raw = await invoke<LibraryItem[]>("library_get", { authKey: sess.auth_key });
      if (gen !== libraryLoadGenRef.current) return;
      libraryPaintedKeyRef.current = cacheKey;
      setLibraryLoadFailed(false);
      // Collapse per-episode rows into one canonical entry per series root
      // BEFORE anything else sees the list. Library, Calendar, Continue
      // Watching all read the same `library` state — normalising at the
      // boundary means none of them have to repeat the dedup logic.
      const items = normalizeLibrary(raw);
      setRawLibrary((prev) => (sameRows(prev, raw) ? prev : raw));
      // Synchronously swap in any fresh poster URLs we already have
      // cached for these ids — Stremio library records freeze the
      // poster URL at insert time, so library tiles can display
      // stale (e.g. revoked RPDB-key) URLs while Home / Discover
      // catalogs show the latest because they re-fetch from the
      // addon. The metaCache typically holds fresher entries from
      // Calendar / Notifications scanner / Detail visits; the
      // background-warm effect below handles ids we don't yet have.
      const posterMap = peekFreshestPostersByIds(items.map((it) => it.id));
      const itemsWithFreshPosters = posterMap.size > 0
        ? items.map((it) => {
            const fresh = posterMap.get(it.id);
            return fresh && fresh !== it.poster ? { ...it, poster: fresh } : it;
          })
        : items;
      // An unchanged list keeps its identity: a new array re-renders every
      // library card and re-runs every pass keyed on it, on each window focus.
      // Compared with the list on screen, never the last answer, so a refetch
      // still puts back an optimistic edit the account does not have.
      const next = overlayRecentClears(itemsWithFreshPosters);
      const shown = libraryRef.current;
      const unchanged = sameRows(shown, next);
      setLibrary((prev) => ((prev === shown ? unchanged : sameRows(prev, next)) ? prev : next));
      // Pull half of the watched-status sync — mirror cloud `aura_watched`
      // flags into the local manualWatched store. Idempotent; only
      // promotes null → "watched" so it never clobbers an explicit
      // local in-progress / planned mark mid-flight.
      mirrorWatchedFromCloud(items);
      // Seed the anime-id cache from any library item whose state
      // already carries genres. Without this seed, the Library page's
      // anime filter (and right-click menu's anime detection) only
      // catches items the user has opened DetailView for. Library
      // hydrates on every login + every aura:library-changed re-fetch,
      // so this also keeps the cache fresh as new entries arrive.
      for (const it of items) {
        const stateGenres = (it.state ?? {}).genres;
        if (Array.isArray(stateGenres)) {
          const hasAnime = stateGenres.some(
            (g) => typeof g === "string" && /^anime$/i.test(g.trim()),
          );
          const t = (it.media_type ?? "").toLowerCase();
          const hasAnimationSeries = (t === "series" || t === "anime") && stateGenres.some(
            (g) => typeof g === "string" && /^animation$/i.test(g.trim()),
          );
          if (hasAnime || hasAnimationSeries) markAnimeId(it.id);
        }
      }
      // Diagnostic — surfaces phantom situations (multiple raw rows
      // collapsed into one normalized row) in the DevConsole. The
      // libraryRemoveAll path uses the same raw array to surgically
      // delete every contributor.
      const collapsed = raw.length - items.length;
      console.info(
        `[library] library_get raw=${raw.length} normalized=${items.length}` +
          (collapsed > 0 ? ` (collapsed ${collapsed} duplicate/episode rows)` : "") +
          (unchanged ? " (unchanged)" : ""),
      );
      // Last, as the effects a new list sets off are: they read the marks
      // mirrored above.
      if (unchanged) window.dispatchEvent(new CustomEvent(LIBRARY_UNCHANGED_EVENT));
      // Drop any OTHER library warm-cache blobs (rotated-auth_key prefixes from
      // prior logins, or a different account) so they don't leak quota forever.
      try {
        const stale: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith("aura:library:") && k !== cacheKey) stale.push(k);
        }
        for (const k of stale) localStorage.removeItem(k);
      } catch { /* ignore */ }
      // Persist the patched list (via safeSetItem so a full origin evicts a
      // disposable cache rather than silently dropping the warm-start). Purely a
      // local UI cache; the Stremio cloud record itself is left untouched.
      const blob = JSON.stringify(itemsWithFreshPosters);
      if (localStorage.getItem(cacheKey) !== blob) safeSetItem(cacheKey, blob);
    } catch (err) {
      // A stale 401 is an old key's: it must not sign out the next account.
      if (gen !== libraryLoadGenRef.current) return;
      if (String(err) === SESSION_EXPIRED) {
        invalidateLibraryLoads();
        await invoke("logout").catch(() => {});
        invalidateLibraryLoads();
        setSyncedAccount(null);
        refreshedAddonsRef.current.clear();
        addonsGenRef.current += 1;
        setSession(null);
        setLibrary([]); setRawLibrary([]);
        // Back to the guest's own list, as handleSessionExpired does (declared
        // below, so not called from here): signed out while still showing the
        // account's addons, a guest's add or reorder would work from them.
        await invoke<AddonEntry[]>("list_addons").then(setAddons).catch(() => setAddons([]));
      } else if (libraryPaintedKeyRef.current !== cacheKey) {
        // With no list on screen (the warm paint above found none), say so
        // rather than "empty". Otherwise the last good list stands; a write
        // that failed rolls itself back in its own handler.
        setLibraryLoadFailed(true);
      }
    } finally {
      if (gen === libraryLoadGenRef.current) setLibraryLoaded(true);
    }
  }, [overlayRecentClears, invalidateLibraryLoads]);

  const retryLibraryLoad = useCallback(() => {
    setLibraryLoadFailed(false);
    setLibraryLoaded(false);
    void loadLibrary(session);
  }, [loadLibrary, session]);

  // ── Background library-poster warm ──
  // Stremio library records freeze the poster URL at insertion time
  // (revoked RPDB API keys leave 403'd tiles in Library / Queue
  // forever even after the addon serves new URLs in catalogs). For
  // every library id we don't yet have in the metaCache, fire a
  // best-effort `getMetaDetailFallback` and apply the fresh poster
  // back to the in-memory library — the rendered UI updates without
  // touching the Stremio cloud record. A ref-tracked set of "already
  // attempted" ids stops focus refetches / library-changed bumps
  // from re-firing the same network requests every cycle. Concurrency
  // is capped at 6 to keep AIOMetadata from getting hammered when the
  // user has a large library.
  const warmedPosterIdsRef = useRef<Set<string>>(new Set());
  useLibraryReadEffect(() => {
    if (library.length === 0 || addons.length === 0) return;
    // Cheap synchronous anime seed from details ALREADY in the metaCache (warmed
    // by Calendar / notifications / prior visits, which don't classify). The
    // network warm below only covers un-cached ids, so this closes the gap for
    // IMDb-id'd anime whose detail is cached but was never classified. markAnimeId
    // is idempotent + only bumps the reactive version on a genuinely new id.
    for (const it of library) {
      const cached = peekCachedDetailById(it.id);
      if (cached && isAnimeMeta({
        media_type: cached.media_type ?? it.media_type,
        id: it.id,
        genres: cached.genres,
        original_language: cached.original_language,
        production_countries: cached.production_countries,
      })) {
        markAnimeId(it.id);
      }
    }
    const candidates = library.filter((it) =>
      !warmedPosterIdsRef.current.has(it.id) &&
      !peekCachedDetailById(it.id),
    );
    if (candidates.length === 0) return;
    for (const it of candidates) warmedPosterIdsRef.current.add(it.id);

    let cancelled = false;
    void (async () => {
      const updates = new Map<string, string>();
      const queue = [...candidates];
      const concurrency = 6;
      const worker = async () => {
        while (queue.length > 0 && !cancelled) {
          const it = queue.shift();
          if (!it) break;
          const detail = await getMetaDetailFallback(addons, it.media_type, it.id)
            .catch(() => null);
          if (detail?.poster && detail.poster !== it.poster) {
            updates.set(it.id, detail.poster);
          }
          // Seed anime classification from the freshly-resolved detail. Library
          // records synced from Stremio carry no genres, so IMDb-id'd anime
          // (Bleach, Attack on Titan, Vinland Saga) fell into the Series bucket
          // until the user opened their detail page. This warm covers every
          // library id, so the Series/Anime split is correct after it settles.
          // markAnimeId is idempotent + only bumps the reactive version on a
          // genuinely new id, so LibraryView re-classifies without a poster diff.
          if (detail && isAnimeMeta({
            media_type: detail.media_type ?? it.media_type,
            id: it.id,
            genres: detail.genres,
            original_language: detail.original_language,
            production_countries: detail.production_countries,
          })) {
            markAnimeId(it.id);
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      if (cancelled || updates.size === 0) return;
      setLibrary((prev) => {
        let dirty = false;
        const next = prev.map((it) => {
          const fresh = updates.get(it.id);
          if (!fresh || fresh === it.poster) return it;
          dirty = true;
          return { ...it, poster: fresh };
        });
        return dirty ? next : prev;
      });
    })();

    return () => { cancelled = true; };
  }, [library, addons]);

  // ── Session expired ──
  const handleSessionExpired = useCallback(async () => {
    invalidateLibraryLoads();
    await invoke("logout").catch(() => {});
    // Again: the old session's listeners can start a refetch until setSession lands.
    invalidateLibraryLoads();
    setSyncedAccount(null);
    refreshedAddonsRef.current.clear();
    addonsGenRef.current += 1;
    setSession(null);
    setLibrary([]); setRawLibrary([]);
    // Awaited so callers resume only once the local list has LANDED.
    // loadSyncedAddons flips addonsSettled in a finally right after this
    // returns; fire-and-forget let it report "settled" with addons still [],
    // which is exactly the state DetailView reads as "none installed" and
    // latches the wrong hero on.
    await invoke<AddonEntry[]>("list_addons").then(setAddons).catch(() => setAddons([]));
  }, [invalidateLibraryLoads]);

  // ── Library refresh — fires after any context-menu library toggle ──
  useEffect(() => {
    const onChange = () => { if (session) loadLibrary(session); };
    window.addEventListener("aura:library-changed", onChange);
    return () => window.removeEventListener("aura:library-changed", onChange);
  }, [session, loadLibrary]);

  // ── Release-signal reconciliation (Phase 9) ──
  // Fires on every library read and when the session swaps.
  // Batch-fetches release signals from Aura Cloud and writes them
  // into releaseSignalStore for downstream consumers (CW banners,
  // notifications scanner, detail page episode_kinds enrichment).
  // Bails internally for guests + opted-out users — no need to gate
  // here. Errors are logged but never thrown; the existing per-user
  // addon probe paths remain the fallback. See
  // docs/release-search-spec.md §6.2.
  useLibraryReadEffect(() => {
    if (library.length === 0) return;
    void reconcileLibraryReleaseSignals(library, !session?.auth_key);
  }, [library, session?.auth_key]);

  // Reactive mirror of the Queue page's "remove series once started"
  // toggle. Synced via the settings-changed event so flipping it
  // retroactively reconciles the queue below (not just on next playback).
  const [queueRemoveSeriesInProgress, setQueueRemoveSeriesInProgress] = useState(
    () => loadAuraSettings().queueRemoveSeriesInProgress,
  );
  useEffect(() => {
    const sync = () =>
      setQueueRemoveSeriesInProgress(loadAuraSettings().queueRemoveSeriesInProgress);
    window.addEventListener("aura:settings-changed", sync);
    return () => window.removeEventListener("aura:settings-changed", sync);
  }, []);

  // ── Queue ⇄ Library reconciliation ──
  // The Queue is the local "planned" subset of manualWatched. It can drift
  // from reality two ways; both are reconciled here on every library read
  // (or when the toggle flips):
  //
  //   (a) Orphaned tombstone — "Mark as Planned" auto-adds to the library,
  //       but a later removal (past build, cross-client sync, removal while
  //       closed) can leave the planned mark behind for content the user no
  //       longer has saved. Pruned when the library record is removed:true.
  //       Keyed on removed:true SPECIFICALLY (not mere absence) because
  //       Stremio is eventually consistent: a freshly-added planned item can
  //       briefly vanish from the array during library_put → library_get,
  //       and pruning on absence would race that into deleting a valid mark.
  //
  //   (b) Graduated out of "to watch" — a planned MOVIE that's been watched
  //       (≥90%) or a planned SERIES that's in-progress (any episode started,
  //       gated by the toggle). Manual "planned" masks the WatchedBadge's
  //       auto-derived state, so without this an already-started/finished
  //       planned item would linger in the Queue forever. Movies are
  //       unconditional (a watched movie is done); series are preference.
  //
  //   (c) EPISODE-shaped ids, which can only have come from the short-lived
  //       "Mark arc as planned" option (removed 2026-08-12). Planned is a
  //       title-level mark: the Queue looks each id up as a library record and
  //       the media-key advance fetches full meta for it, so an episode id sits
  //       there as an unremovable stub forever. Pruned on sight. The shape test
  //       is deliberately strict (3+ colon-separated parts, last two numeric)
  //       so no real root id can match: series roots are `tt0903747` or
  //       `kitsu:49240`, episodes are `tt0903747:1:5` / `kitsu:49240:6`.
  useLibraryReadEffect(() => {
    if (!libraryLoaded) return;
    const planned = getPlannedQueue();
    if (planned.length === 0) return;
    const byId = new Map(library.map((it) => [it.id, it] as const));
    for (const id of planned) {
      const parts = id.split(":");
      if (parts.length >= 3
          && /^\d+$/.test(parts[parts.length - 1])
          && /^\d+$/.test(parts[parts.length - 2])) {
        setManualWatchedState(id, null);
        continue;
      }
      const item = byId.get(id);
      if (!item) continue;
      if (item.removed) { setManualWatchedState(id, null); continue; }
      const off = typeof item.state?.timeOffset === "number" ? item.state.timeOffset : 0;
      const dur = typeof item.state?.duration === "number" ? item.state.duration : 0;
      if (dur <= 0 || off <= 0) continue;
      const mt = (item.media_type ?? "").toLowerCase();
      const isSeries = mt === "series" || mt === "anime";
      if (isSeries) {
        if (queueRemoveSeriesInProgress) setManualWatchedState(id, null);
      } else if (off / dur >= 0.9) {
        setManualWatchedState(id, null);
      }
    }
  }, [library, libraryLoaded, queueRemoveSeriesInProgress]);

  // Clear the store on sign-out / account switch so signals from a
  // prior scope don't leak into the next account's surfaces.
  useEffect(() => {
    if (!session?.auth_key) clearReleaseSignalStore();
  }, [session?.auth_key]);

  // Library sync. Stremio's server is eventually-consistent on `_mtime`
  // — pulling within ~30 seconds of a local write rounds-tripped the
  // old state back (the server's diff-by-mtime hasn't seen our update
  // yet). Bumped to 5 minutes after observing the row reappear at the
  // 30-second mark; Stremio's settle time can run that long. The
  // recent-clear overlay above also catches anything that slips through.
  const lastWriteRef = useRef(0);
  useEffect(() => {
    const onWrite = () => { lastWriteRef.current = Date.now(); };
    window.addEventListener("aura:library-write", onWrite);
    return () => window.removeEventListener("aura:library-write", onWrite);
  }, []);
  useEffect(() => {
    if (!session) return;
    const onFocus = () => {
      const sinceWrite = Date.now() - lastWriteRef.current;
      if (sinceWrite < 5 * 60_000) {
        console.info(`[library-sync] skipping focus refetch (wrote ${Math.round(sinceWrite / 1000)}s ago)`);
        return;
      }
      console.info("[library-sync] focus → loadLibrary");
      loadLibrary(session);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [session, loadLibrary]);

  // ── Push half of the watched-status sync.
  //     Listens for per-id transitions emitted by manualWatched, and
  //     pushes any "watched" entry/exit on a series-root or movie id
  //     to the Stremio cloud library. Episode-level marks (ids that
  //     don't match a library entry — series ids carry no colons,
  //     episode ids do) silently no-op since there's no cloud field
  //     for them.
  useEffect(() => {
    if (!session?.auth_key) return;
    const authKey = session.auth_key;
    return onWatchedSync((diffs) => {
      for (const d of diffs) {
        const wasWatched = d.oldState === "watched";
        const isWatched  = d.newState === "watched";
        if (wasWatched === isWatched) continue;
        const item = library.find((i) => i.id === d.id);
        if (!item) continue;
        // Raw record supplies the state block verbatim so the push never
        // rewrites Stremio's millisecond progress in seconds (see the raw-item
        // note in pushItemWatched). Series roots carry the last episode's
        // position there, so this is a real cross-client resume fix, not just
        // cosmetic.
        const rawItem = rawLibraryRef.current.find((i) => i.id === d.id) ?? null;
        pushItemWatched(authKey, item, isWatched, rawItem).catch((err) => {
          console.warn(`[watched-sync] push fail id=${d.id} err=${String(err)}`);
        });
      }
    });
  }, [session, library]);

  // ── Clear the auto-bumped suppression when the user ENGAGES with a series by
  //     marking any of its episodes (or the series root) watched / in-progress.
  //     autoBumped previously only cleared on PLAY (onPlayStream pre-load hook),
  //     so a user who caught up by marking watched WITHOUT playing left the
  //     series stranded out of Continue Watching forever. Ungated (autoBumped is
  //     a local overlay, independent of sign-in) and fires for every
  //     watched-state transition; clearAutoBumpedForVideo prefix-matches an
  //     episode id back to its series root. Marking null (un-watch) is NOT an
  //     engagement, so recheckSeriesWatchedFlag's own seriesId->null write
  //     can't clear the bump it sets immediately after.
  useEffect(() => {
    return onWatchedSync((diffs) => {
      for (const d of diffs) {
        if (d.newState === "watched" || d.newState === "in-progress") {
          clearAutoBumpedForVideo(d.id);
        }
      }
    });
  }, []);

  // ── Local stats: bump streams_played on every load_video, accumulate
  //     watched-time per media_type via a 5 s tick while playing. The
  //     home_view_secs counter is bumped from the Home view directly.
  const windowHidden = useWindowHidden();
  const lastStatsTickRef = useRef<number | null>(null);
  useEffect(() => {
    // Live TV / trailers aren't a VOD "stream played" and a 24/7 channel left
    // on would pollute the watch-time stats — carve them out like
    // scrobble/history do.
    if (!activeTarget || isLivePlayback || isTrailerPlayback) {
      lastStatsTickRef.current = null;
      return;
    }
    // First-time per session — count this as a stream played.
    invoke("bump_stat", { kind: "streams_played", delta: 1 }).catch(() => {});
    lastStatsTickRef.current = Date.now();
  }, [activeTarget?.id, activeTarget?.media_type, isLivePlayback, isTrailerPlayback]);
  useEffect(() => {
    // A load or mid-play stall (`buffering`) and a lost stream are not
    // watching: the clock only runs while frames can be advancing.
    if (!activeTarget || paused || buffering || streamBroken || isLivePlayback || isTrailerPlayback) {
      lastStatsTickRef.current = null;
      return;
    }
    const flush = () => {
      const now = Date.now();
      const last = lastStatsTickRef.current;
      lastStatsTickRef.current = now;
      if (last === null) return;
      const delta = (now - last) / 1000;
      if (delta <= 0) return;
      // Pick a kind based on media type + anime detection. CRITICAL: use
      // the SERIES-ROOT id (series_id), not activeTarget.id — for series
      // the latter is the EPISODE id (tt…:S:E), which never matches the
      // anime-id cache or genre signal (both keyed at the series root), so
      // IMDb-id'd anime series (Frieren etc.) were mis-counted as Series.
      // Also feed the library item's genres so anime tagged only by genre
      // (no kitsu/mal id prefix) is caught — covers anime movies too.
      const recordId = activeTarget.series_id ?? activeTarget.id;
      const libItem = libraryRef.current.find((i) => i.id === recordId);
      const stateGenres = (libItem?.state ?? {}).genres;
      const genres = Array.isArray(stateGenres)
        ? stateGenres.filter((g): g is string => typeof g === "string")
        : undefined;
      const isAnime = isAnimeMeta({
        media_type: activeTarget.media_type,
        id:         recordId,
        genres,
      });
      const kind = isAnime
        ? "watched_anime_secs"
        : (activeTarget.media_type === "movie" ? "watched_movie_secs" : "watched_series_secs");
      invoke("bump_stat", { kind, delta }).catch(() => {});
    };
    const id = setInterval(flush, 5000);
    lastStatsTickRef.current = Date.now();
    // Flush the partial interval on the way out: a pause, a stall or a
    // re-run for a new target used to drop up to 5 s of watch time each.
    return () => { clearInterval(id); flush(); };
  }, [activeTarget, paused, buffering, streamBroken, isLivePlayback, isTrailerPlayback]);

  // ── Keep the display awake during active playback ──
  // Belt-and-suspenders alongside mpv's own stop-screensaver: assert the
  // keep-awake hold whenever the player is up AND not paused; release
  // otherwise (paused / browsing → normal sleep). The Rust side applies
  // SetThreadExecutionState from the engine's pump thread.
  useEffect(() => {
    invoke("set_keep_display_awake", { enabled: isPlayerActive && !paused })
      .catch(() => {});
  }, [isPlayerActive, paused]);

  // Home-view dwell time. The same 5 s cadence accumulates against
  // home_view_secs whenever activeView === "home" and the player isn't up.
  useEffect(() => {
    if (activeView !== "home" || isPlayerActive || windowHidden) return;
    const id = setInterval(() => {
      invoke("bump_stat", { kind: "home_view_secs", delta: 5 }).catch(() => {});
    }, 5000);
    return () => clearInterval(id);
  }, [activeView, isPlayerActive, windowHidden]);

  // ── Auto-updater poll ──
  // Every time the user lands on Home, check the GitHub Releases API for
  // a newer release tag — but no more than once per 5 minutes (so quick
  // tab-flips back to Home don't spam the API or get us rate-limited).
  //
  // If a newer release exists AND it's strictly newer than the tag the
  // user previously dismissed to the notifications bell, surface the
  // popup. Otherwise stay quiet — the bell already carries the dismissed
  // version (a separate task owns that side of the UI).
  //
  // checkForUpdate() never throws; it returns null on any failure.
  useEffect(() => {
    if (activeView !== "home") return;
    if (isPlayerActive) return;
    const now = Date.now();
    if (now - lastUpdateCheckRef.current < UPDATE_CHECK_INTERVAL_MS) return;
    lastUpdateCheckRef.current = now;

    let cancelled = false;
    (async () => {
      const release = await checkForUpdatePlugin();
      if (cancelled || !release) return;
      // Only show the popup if (a) nothing was previously dismissed, or
      // (b) the new tag is strictly newer than what was dismissed. The
      // bell handles re-surfacing for the "still pending" case via its
      // own UI; we don't re-pop a tag the user has already deferred.
      const dismissed = (() => {
        try { return localStorage.getItem(UPDATE_DISMISSED_KEY); }
        catch { return null; }
      })();
      if (!dismissed || isNewer(release.version, dismissed)) {
        setPendingUpdate(release);
      }
    })();
    return () => { cancelled = true; };
  }, [activeView, isPlayerActive]);

  // Continue-Watching ✕ button (and the card menu's "Reset Progress") → clear
  // playback state in Stremio cloud.
  // Card dispatches `aura:cw-clear` with the LibraryItem; we resolve the
  // auth_key here, re-read the account (library_get) and rewind the title's
  // FRESH raw records through library_put (libraryClearProgress). No
  // `aura:library-changed` on success (see libraryClearProgress); a failure
  // rolls back and fires one.
  //
  // Using a ref for the session keeps the listener stable — without it,
  // re-mounting the listener on every session change can race a click
  // event that fires while session is briefly null during a re-fetch.
  const sessionRef = useRef<UserSession | null>(session);
  useEffect(() => { sessionRef.current = session; }, [session]);
  // The listener below is registered once; read the current handler at call time.
  const handleSessionExpiredRef = useRef(handleSessionExpired);
  useEffect(() => { handleSessionExpiredRef.current = handleSessionExpired; }, [handleSessionExpired]);
  useEffect(() => {
    const onClear = async (e: Event) => {
      const detail = (e as CustomEvent<{ item: LibraryItem }>).detail;
      const sess = sessionRef.current;
      if (!detail?.item || !sess?.auth_key) {
        console.warn("[cw-clear] no session or item", { hasItem: !!detail?.item, hasSess: !!sess?.auth_key });
        return;
      }
      console.info("[cw-clear] clearing", detail.item.id);
      const auth = sess.auth_key;
      const id = detail.item.id;
      // The offsets the optimistic zero replaces, for the rollback on failure.
      const prevOffset = libraryRef.current.find((i) => i.id === id)?.state?.timeOffset;
      const prevRawOffsets = new Map(rawLibraryRef.current
        .filter((i) => libraryItemSeriesId(i.id) === id)
        .map((i) => [i.id, i.state?.timeOffset] as const));
      // Register the id in the recent-clear set IMMEDIATELY. Even if
      // a focus-driven refetch races our cloud write and brings back
      // the non-zero timeOffset, overlayRecentClears() will re-zero it
      // before the library state is set. Survives for CLEAR_WINDOW_MS.
      recentlyCleared.current.set(detail.item.id, Date.now());
      try {
        // Optimistic local update FIRST so the row drops out instantly.
        // Match what stremio-core's RewindLibraryItem does — only
        // `state.timeOffset = 0`, everything else preserved.
        setLibrary((curr) => curr.map((i) =>
          i.id === detail.item.id
            ? { ...i, state: { ...i.state, timeOffset: 0 } }
            : i
        ));
        // Mark the write so the focus-based sync skips the
        // immediately-after-clear refetch (which would round-trip
        // the old state back from Stremio's eventual-consistency window).
        // Mirror the zero into the RAW snapshot for every contributing record
        // (legacy per-episode rows included). Without this, rawLibraryRef keeps
        // reporting the pre-rewind offset and a later raw-sourced write
        // (libraryRemoveAll, libraryToggle) would echo it back to the cloud.
        setRawLibrary((curr) => curr.map((i) =>
          libraryItemSeriesId(i.id) === detail.item.id
            ? { ...i, state: { ...i.state, timeOffset: 0 } }
            : i
        ));
        window.dispatchEvent(new CustomEvent("aura:library-write"));
        // Then the cloud, from a FRESH read of the account, never the local
        // snapshot: that can be up to 5 minutes old, so writing it back could
        // bring back a title another device removed or put back progress
        // written since. library_get leaves removed records out, so a title
        // with no record left was removed (or dropped) elsewhere: it is dropped
        // here too and nothing is written. A failed or empty read writes
        // nothing and rolls back like a failed write (the catch below).
        const fresh = await invoke<LibraryItem[]>("library_get", { authKey: auth });
        if (sessionRef.current?.auth_key !== auth) return;
        if (!Array.isArray(fresh) || fresh.length === 0) {
          throw new Error("library read came back empty");
        }
        const group = fresh.filter((i) => i && i.id && libraryItemSeriesId(i.id) === id);
        if (group.length === 0) {
          console.info("[cw-clear] no record left on the account (removed elsewhere) - dropping it here, nothing written", id);
          recentlyCleared.current.delete(id);
          setLibrary((curr) => curr.filter((i) => i.id !== id));
          setRawLibrary((curr) => curr.filter((i) => libraryItemSeriesId(i.id) !== id));
          return;
        }
        // RAW records straight from library_get: their millisecond progress
        // and every other state key go back untouched but timeOffset.
        await libraryClearProgress(auth, detail.item, group);
        if (sessionRef.current?.auth_key !== auth) return;
        // The raw snapshot now holds what was just written (the fresh records,
        // rewound), so a later raw-sourced write echoes nothing older.
        const freshById = new Map(group.map((r) => [r.id, { ...r, state: { ...r.state, timeOffset: 0 } }] as const));
        setRawLibrary((curr) => {
          const kept = curr
            .filter((i) => libraryItemSeriesId(i.id) !== id || freshById.has(i.id))
            .map((i) => freshById.get(i.id) ?? i);
          const known = new Set(kept.map((i) => i.id));
          return [...kept, ...[...freshById.values()].filter((r) => !known.has(r.id))];
        });
      } catch (err) {
        console.warn("[cw-clear] failed", err);
        // A stale 401 is an old key's: it must not sign out the next account.
        if (String(err) === SESSION_EXPIRED) {
          if (sessionRef.current?.auth_key === auth) await handleSessionExpiredRef.current();
          return;
        }
        if (sessionRef.current?.auth_key !== auth) return;
        // Nothing reached the account: put the position back (only where it is
        // still the optimistic zero, so progress written since is kept), and
        // stop the overlay re-zeroing the cloud's unchanged copy.
        recentlyCleared.current.delete(id);
        const restore = (i: LibraryItem, prev: number | undefined) =>
          prev && i.state && i.state.timeOffset === 0
            ? { ...i, state: { ...i.state, timeOffset: prev } }
            : i;
        setLibrary((curr) => curr.map((i) => (i.id === id ? restore(i, prevOffset) : i)));
        setRawLibrary((curr) => curr.map((i) => (prevRawOffsets.has(i.id) ? restore(i, prevRawOffsets.get(i.id)) : i)));
        showAppToast(`Could not reset progress for "${detail.item.name}"`, { tone: "danger" });
        // library_put threw, so no `aura:library-changed` fired: re-read the row.
        window.dispatchEvent(new CustomEvent("aura:library-changed"));
      }
    };
    window.addEventListener("aura:cw-clear", onClear);
    return () => window.removeEventListener("aura:cw-clear", onClear);
  }, []);

  // ── Auto-advance to next episode after a watched-completion event.
  //     Dispatched from useScrobble (90 % threshold) and DetailView's
  //     manual "Mark as Watched" handler. Routes to advanceWatchedAfter
  //     which has the meta-cache lookup and series-complete logic.
  useEffect(() => {
    const onAdvance = (e: Event) => {
      const detail = (e as CustomEvent<{ seriesId?: string; episodeId?: string; mediaType?: string }>).detail;
      if (!detail || typeof detail.seriesId !== "string" || typeof detail.episodeId !== "string") return;
      const mt = detail.mediaType ?? "";
      // History parity. The 80 % auto-complete is the definitive
      // "watched" signal that already drives AniList / Simkl, but the
      // History tab is written ONLY by handleExitPlayback / onNextUpPlay,
      // and a binge / auto-advance / resume-at-end teardown can skip BOTH
      // for the just-finished episode (observed: WHA EP01 scrobbled to
      // AniList yet never appeared in History). Write it here too,
      // for the episode that's actually active. `autoHistoryWrittenId`
      // is the per-play slot handleExitPlayback consults so it skips its
      // own duplicate append (addHistoryEntry only dedups exact
      // id+played_at, and the two paths fire at different timestamps).
      const at = activeTarget;
      if (
        at &&
        at.id === detail.episodeId &&
        detail.seriesId !== detail.episodeId &&
        autoHistoryWrittenId.current !== detail.episodeId
      ) {
        const { time: watched, duration: dur } = playbackRef.current;
        let season: number | null = at.season ?? null;
        let episode: number | null = at.episode_num ?? null;
        if ((season == null || episode == null) && detail.episodeId.startsWith("tt")) {
          const parts = detail.episodeId.split(":");
          if (parts.length >= 3) {
            const s = Number(parts[parts.length - 2]);
            const ep = Number(parts[parts.length - 1]);
            if (season == null && Number.isFinite(s)) season = s;
            if (episode == null && Number.isFinite(ep)) episode = ep;
          }
        }
        const libRecord = library.find((i) => i.id === detail.seriesId) ?? null;
        const playedAt = new Date().toISOString();
        addHistoryEntry({
          id:            detail.episodeId,
          parent_id:     detail.seriesId,
          name:          at.name,
          media_type:    at.media_type,
          poster:        libRecord?.poster ?? selectedMeta?.poster ?? null,
          background:    libRecord?.background ?? selectedMeta?.background ?? null,
          season,
          episode,
          episode_title: at.episode_title ?? null,
          played_at:     playedAt,
          duration:      dur || undefined,
          watched_seconds: watched || undefined,
          // Not a pick's pair (see the 80 % path's write).
          anilist_id:      at.anilist_from_pick ? null : at.anilist_id ?? null,
          anilist_episode: at.anilist_from_pick ? null : at.anilist_episode ?? null,
        });
        autoHistoryWrittenId.current = detail.episodeId;
        autoHistoryPlayedAt.current = playedAt;
      }
      void advanceWatchedAfter(detail.seriesId, detail.episodeId, mt, addons);
    };
    window.addEventListener("aura:auto-advance-watched", onAdvance);
    return () => window.removeEventListener("aura:auto-advance-watched", onAdvance);
  }, [addons, activeTarget, library, selectedMeta]);

  // Puts back what an optimistic remove took when its write failed. A merge, so
  // a patch or a refetch that landed meanwhile stands.
  const restoreLibraryRows = useCallback((id: string, libSnap: LibraryItem[], rawSnap: LibraryItem[]) => {
    setLibrary((prev) => prev.some((i) => i.id === id)
      ? prev
      : [...prev, ...libSnap.filter((i) => i.id === id)]);
    setRawLibrary((prev) => {
      const have = new Set(prev.map((i) => i.id));
      return [...prev, ...rawSnap.filter((i) => libraryItemSeriesId(i.id) === id && !have.has(i.id))];
    });
  }, []);

  // ── Auto-remove watched (Library) ──
  // Two opt-in toggles (Library page options popover, off by default) drop a
  // title from the Library once it's fully watched. A movie counts when it
  // reaches >=90% or is marked watched; a series counts only when its root
  // "watched" flag flips (every AIRED episode watched, nothing further
  // scheduled - advanceWatchedAfter), so an ongoing show is never removed. A
  // manual mark on a series counts too, but only through seriesFinishCheck at fire
  // time: an airing show or one whose episode list cannot be had stays. Only
  // explicit Library records are removed; a temp row was never in the Library.
  //
  // Removal is triggered at two RACE-SAFE points and always DEFERRED ~3 s +
  // re-verified before it fires:
  //   1. handleExitPlayback dispatches `aura:library-autoremove-check` for the
  //      just-finished title AFTER its final progress flush, so the removeAll
  //      tombstone lands with a later mtime than that write and Stremio's
  //      last-writer-wins merge can't resurrect the row. This covers the title
  //      you actually watched to the end.
  //   2. onWatchedSync covers "watched" marks made OUTSIDE playback (right-click
  //      Mark as Watched on a poster, or a completion of some other title). It
  //      SKIPS the id that's currently playing - that one is handled at exit
  //      (1) to avoid the resurrection race.
  // The pre-existing watched backlog is NOT swept here - that's the one-time
  // opt-in prompt on enable (handleAutoRemoveSweep). Settings are read fresh at
  // fire time; empty deps + live refs mean a toggle flip never re-subscribes.
  useEffect(() => {
    const pending = new Map<string, ReturnType<typeof setTimeout>>();

    // `trusted` = the caller already confirmed completion from an authoritative
    // source (handleExitPlayback's final playhead), so the movie branch can
    // skip the library-state ratio re-check - which is otherwise unreliable
    // because library progress is written on pause / exit only, so a
    // continuously-watched movie's stored timeOffset lags the true position and
    // the post-exit refetch may not have landed within the defer window.
    const scheduleRemoval = (id: string, trusted: boolean) => {
      if (pending.has(id)) return; // already queued for this id
      // What can change during the series detail fetch, so it runs after it too.
      const eligibleItem = (): LibraryItem | null => {
        // Re-check active playback at FIRE time (not just schedule time): if the
        // id became the currently-playing title during the 3s defer window,
        // removing it now would race the ongoing progress writes and get the
        // tombstone resurrected. Leave it to the exit path (which fires after
        // the final flush) instead of removing mid-playback.
        const at = activeTargetRef.current;
        const activeId = at ? (at.series_id ?? at.id) : null;
        if (activeId && id === activeId) return null;
        const item = libraryRef.current.find((i) => i.id === id && !i.removed);
        if (!item || item.temp) return null;
        return autoRemoveStillWanted(item, trusted) ? item : null;
      };
      const timer = setTimeout(() => {
        pending.delete(id);
        void (async () => {
          const auth = sessionRef.current?.auth_key;
          if (!auth) return;
          const first = eligibleItem();
          if (!first) return;
          const mt = (first.media_type ?? "").toLowerCase();
          const isSeriesLike = mt === "series" || mt === "anime";
          if (isSeriesLike) {
            // Every provider, not one list: the one that dates the next episode
            // need not be the first or the longest.
            const verdict = await seriesFinishCheck(addonsRef.current, first).catch(() => "failed" as const);
            if (verdict !== "finished") {
              console.info(`[library] auto-remove kept series id=${id}: ${verdict === "failed" ? "a provider gave no episode list" : "airing or episode list unknown"}`);
              return;
            }
          }
          const item = eligibleItem();
          if (!item || sessionRef.current?.auth_key !== auth) return;
          // Optimistic local removal + cloud tombstone - same path as the manual X.
          const libSnap = libraryRef.current;
          const rawSnap = rawLibraryRef.current;
          const wasPlanned = getManualWatchedState(item.id) === "planned";
          setLibrary((prev) => prev.filter((i) => i.id !== item.id));
          setRawLibrary((prev) => prev.filter((i) => libraryItemSeriesId(i.id) !== item.id));
          if (wasPlanned) setManualWatchedState(item.id, null);
          const undo = () => {
            if (sessionRef.current?.auth_key !== auth) return;
            restoreLibraryRows(item.id, libSnap, rawSnap);
            if (wasPlanned) setManualWatchedState(item.id, "planned");
          };
          void libraryRemoveAll(auth, item.id, rawSnap)
            .then((res) => {
              if (res.removedCount > 0) {
                showAppToast(`Auto-removed watched ${isSeriesLike ? "series" : "movie"} · ${item.name}`);
              } else {
                undo();
              }
            })
            .catch((err) => {
              console.warn(`[library] auto-remove failed id=${item.id} err=${String(err)}`);
              undo();
            });
        })();
      }, 3000);
      pending.set(id, timer);
    };

    // (1) The just-finished title, dispatched from handleExitPlayback post-flush.
    // Trusted: the exit hook already confirmed completion from the final playhead.
    const onExitCheck = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (typeof id === "string" && id) scheduleRemoval(id, true);
    };
    window.addEventListener("aura:library-autoremove-check", onExitCheck);

    // (2) Marks made outside playback. Skip the currently-playing root - its
    // removal is owned by the exit path so a final flush can't resurrect it.
    const unsubSync = onWatchedSync((diffs) => {
      const at = activeTargetRef.current;
      const activeId = at ? (at.series_id ?? at.id) : null;
      for (const diff of diffs) {
        if (diff.newState !== "watched") continue;
        if (activeId && diff.id === activeId) continue; // handled at exit
        // diff.id may be an episode / movie / series-root id. Only a library
        // record (movie or series root) resolves; episode-level marks find no
        // record and are skipped. Re-checked at fire time in scheduleRemoval.
        const item = libraryRef.current.find((i) => i.id === diff.id && !i.removed);
        if (!item) continue;
        const mt = (item.media_type ?? "").toLowerCase();
        const isSeriesLike = mt === "series" || mt === "anime";
        const s = loadAuraSettings();
        if (isSeriesLike ? s.libraryAutoRemoveWatchedSeries : s.libraryAutoRemoveWatchedMovies) {
          // Untrusted: re-verify from state. The diff means a "watched" mark was
          // just set, so getManualWatchedState==="watched" passes; a movie whose
          // mark got cleared in the defer window is correctly skipped.
          scheduleRemoval(item.id, false);
        }
      }
    });

    return () => {
      window.removeEventListener("aura:library-autoremove-check", onExitCheck);
      unsubSync();
      for (const t of pending.values()) clearTimeout(t);
      pending.clear();
    };
  }, []);

  // ── Library toggle handler — exposed to right-click menus + DetailView.
  //
  // Optimistic: we mutate the local `library` / `rawLibrary` state BEFORE
  // the network request returns so every consumer (DetailView's
  // Add/Remove pill, Library grid X button, CW row, catalog cards'
  // checkmark overlay) flips state in the same frame as the click. The
  // server confirmation lands ~250-2000 ms later via the
  // `aura:library-changed` re-fetch, which then either confirms or
  // gently corrects the optimistic state. A failed write rolls itself back
  // first, since the re-fetch may fail the same way.
  const handleLibraryToggle = useCallback(async (meta: MetaPreview, originPoint?: { x: number; y: number }) => {
    if (!session?.auth_key) {
      // Guest: surface that this is a Stremio-account-scoped feature.
      setShowLogin(true);
      return;
    }
    const inLib = library.some((i) => i.id === meta.id && !i.removed);
    const nowIso = new Date().toISOString();
    const auth = session.auth_key;
    const libSnap = libraryRef.current;
    const rawSnap = rawLibraryRef.current;
    const wasPlanned = getManualWatchedState(meta.id) === "planned";

    if (inLib) {
      // Optimistic remove — drop from BOTH normalized and raw views so
      // the X button / pill flip immediately. rawLibrary needs every
      // record whose series-root id matches stripped (covers phantom
      // per-episode rows the normalizer collapsed).
      setLibrary((prev) => prev.filter((i) => i.id !== meta.id));
      setRawLibrary((prev) =>
        prev.filter((i) => libraryItemSeriesId(i.id) !== meta.id),
      );
      // "Planned" auto-adds to the library, so removing from the library
      // must also drop the Queue (planned) membership — otherwise an
      // orphaned Queue tile lingers for content the user no longer has
      // saved. Only "planned" is cleared; "watched"/"in-progress" are
      // independent historical marks that should survive a library remove.
      if (wasPlanned) {
        setManualWatchedState(meta.id, null);
      }
    } else {
      const newItem: LibraryItem = {
        id:         meta.id,
        media_type: meta.media_type,
        name:       meta.name,
        poster:     meta.poster,
        background: meta.background,
        logo:       meta.logo,
        year:       meta.release_info,
        removed:    false,
        temp:       false,
        ctime:      nowIso,
        mtime:      nowIso,
        state:      {},
      };
      setLibrary((prev) => [newItem, ...prev.filter((i) => i.id !== meta.id)]);
      setRawLibrary((prev) => [newItem, ...prev.filter((i) => i.id !== meta.id)]);
    }

    if (originPoint) {
      const verb = inLib ? "Removed from Library" : "Added to Library";
      showFlyUpToast(`${verb} · ${meta.name}`, {
        x: originPoint.x,
        y: originPoint.y,
        tone: inLib ? "danger" : "success",
      });
    } else {
      showAppToast(
        inLib ? `Removed "${meta.name}" from library` : `Added "${meta.name}" to library`,
        { tone: inLib ? "default" : "success" },
      );
    }

    try {
      await libraryToggle(auth, meta, library, rawSnap);
    } catch (err) {
      // A stale 401 is an old key's: it must not sign out the next account.
      if (String(err) === SESSION_EXPIRED) {
        if (sessionRef.current?.auth_key === auth) await handleSessionExpired();
        return;
      }
      if (sessionRef.current?.auth_key !== auth) return;
      if (inLib) {
        if (wasPlanned) setManualWatchedState(meta.id, "planned");
      } else {
        setLibrary((prev) => prev.filter((i) => i.id !== meta.id));
        setRawLibrary((prev) => prev.filter((i) => i.id !== meta.id));
      }
      restoreLibraryRows(meta.id, libSnap, rawSnap);
      showAppToast(
        inLib ? `Could not remove "${meta.name}" from your library` : `Could not add "${meta.name}" to your library`,
        { tone: "danger" },
      );
      // library_put threw, so no `aura:library-changed` fired: force the re-fetch.
      window.dispatchEvent(new CustomEvent("aura:library-changed"));
    }
  }, [session, library, handleSessionExpired, restoreLibraryRows]);

  // Library card "X" affordance. Uses libraryRemoveAll (not the simple
  // toggle) so phantom per-episode rows that were collapsed by the
  // normalizer are also marked removed — otherwise the next sync would
  // re-surface them as a tile with stale metadata.
  const handleLibraryRemove = useCallback(async (item: LibraryItem, originPoint?: { x: number; y: number }) => {
    if (!session?.auth_key) {
      setShowLogin(true);
      return;
    }
    // Optimistic remove — same shape as handleLibraryToggle's remove
    // path. Reads as instant feedback even though the
    // datastorePut + library_get round-trip takes a beat.
    const auth = session.auth_key;
    const libSnap = libraryRef.current;
    const rawSnap = rawLibraryRef.current;
    const wasPlanned = getManualWatchedState(item.id) === "planned";
    setLibrary((prev) => prev.filter((i) => i.id !== item.id));
    setRawLibrary((prev) =>
      prev.filter((i) => libraryItemSeriesId(i.id) !== item.id),
    );
    // Drop Queue (planned) membership too — see handleLibraryToggle's
    // remove branch for the rationale (planned ⟹ in library invariant).
    if (wasPlanned) {
      setManualWatchedState(item.id, null);
    }
    const undo = () => {
      restoreLibraryRows(item.id, libSnap, rawSnap);
      if (wasPlanned) setManualWatchedState(item.id, "planned");
    };

    if (originPoint) {
      showFlyUpToast(`Removed from Library · ${item.name}`, {
        x: originPoint.x,
        y: originPoint.y,
        tone: "danger",
      });
    }

    try {
      const result = await libraryRemoveAll(auth, item.id, rawSnap);
      if (sessionRef.current?.auth_key !== auth) return;
      if (result.removedCount === 0) {
        // Nothing matched on the server — surface to the user, then
        // force a refresh so the optimistic state is reconciled.
        undo();
        showAppToast(`Could not find "${item.name}" to remove`, { tone: "danger" });
        window.dispatchEvent(new CustomEvent("aura:library-changed"));
      } else if (!originPoint) {
        // Only fall back to the bottom-right toast when the caller
        // didn't supply a click point for the fly-up version.
        const suffix = result.removedCount > 1 ? ` (cleaned up ${result.removedCount - 1} stale record${result.removedCount > 2 ? "s" : ""})` : "";
        showAppToast(`Removed "${item.name}" from library${suffix}`);
      }
    } catch (err) {
      // A stale 401 is an old key's: it must not sign out the next account.
      if (String(err) === SESSION_EXPIRED) {
        if (sessionRef.current?.auth_key === auth) await handleSessionExpired();
        return;
      }
      if (sessionRef.current?.auth_key !== auth) return;
      undo();
      showAppToast(`Could not remove "${item.name}" from your library`, { tone: "danger" });
      window.dispatchEvent(new CustomEvent("aura:library-changed"));
    }
  }, [session, handleSessionExpired, restoreLibraryRows]);

  // One-time backlog sweep when an auto-remove toggle is first enabled and the
  // user confirms the Library prompt. Bulk version of handleLibraryRemove:
  // optimistic drop of all victims at once, then ONE cloud write against the
  // pre-optimistic raw snapshot (one refetch, not one per title), then a toast
  // worded from what was written. Planned marks go only with a landed write.
  // The prompt's series count is a peek at what happens to be cached, so each
  // series is re-checked against every provider first; the rows stay until then.
  // That wait can be long, so what it could have changed is read again after it,
  // the same checks as scheduleRemoval's eligibleItem: a title started meanwhile
  // would have its tombstone race the progress writes, a mark or toggle undone
  // meanwhile stops its removal, and a failed write restores the rows as they are
  // now rather than as the prompt saw them.
  const handleAutoRemoveSweep = useCallback(async (kind: "movie" | "series", requested: LibraryItem[]) => {
    const auth = session?.auth_key;
    if (!auth || requested.length === 0) return;
    if (kind === "series") showAppToast(`Checking ${requested.length} watched series...`);
    const confirmed = kind === "series" ? await finishedSeriesOf(addonsRef.current, requested) : requested;
    if (sessionRef.current?.auth_key !== auth) return;
    const settings = loadAuraSettings();
    if (!(kind === "series" ? settings.libraryAutoRemoveWatchedSeries : settings.libraryAutoRemoveWatchedMovies)) return;
    const kept = requested.length - confirmed.length;
    const confirmedIds = new Set(confirmed.map((v) => v.id));
    const at = activeTargetRef.current;
    const activeId = at ? (at.series_id ?? at.id) : null;
    const victims = libraryRef.current.filter((i) =>
      confirmedIds.has(i.id) && !i.removed && !i.temp && i.id !== activeId && autoRemoveStillWanted(i, false));
    if (victims.length === 0) {
      if (kept > 0) showAppToast(`Kept your ${kept} watched series: still airing, or could not be confirmed finished`);
      return;
    }
    const keptNote = kept > 0 ? ` Kept ${kept} still airing or unconfirmed.` : "";
    const ids = new Set(victims.map((v) => v.id));
    const rawSnapshot = rawLibraryRef.current;
    // Their planned marks clear only after the write, when the rows are gone:
    // list sync reads their progress now, so a started title's AniList /
    // Simkl planning entry is kept rather than deleted as never started.
    graduateListSync(victims);
    setLibrary((prev) => prev.filter((i) => !ids.has(i.id)));
    setRawLibrary((prev) => prev.filter((i) => !ids.has(libraryItemSeriesId(i.id))));
    let removedIds: string[] = [];
    try {
      ({ removedIds } = await libraryRemoveMany(auth, [...ids], rawSnapshot));
    } catch (err) {
      console.warn(`[library] auto-remove sweep failed err=${String(err)}`);
      // A stale 401 is an old key's: it must not sign out the next account.
      if (String(err) === SESSION_EXPIRED && sessionRef.current?.auth_key === auth) {
        await handleSessionExpired();
        return;
      }
    }
    // Signed out or switched during the write: nothing here is that account's.
    if (sessionRef.current?.auth_key !== auth) return;
    const plural = kind === "movie" ? "movies" : "series";
    if (removedIds.length === 0) {
      setLibrary((prev) => {
        const have = new Set(prev.map((i) => i.id));
        return [...prev, ...victims.filter((v) => !have.has(v.id))];
      });
      setRawLibrary((prev) => {
        const have = new Set(prev.map((i) => i.id));
        return [...prev, ...rawSnapshot.filter((i) => ids.has(libraryItemSeriesId(i.id)) && !have.has(i.id))];
      });
      showAppToast(`Could not remove your watched ${plural}. They stay in your Library.`, { tone: "danger" });
      window.dispatchEvent(new CustomEvent("aura:library-changed"));
      return;
    }
    for (const id of removedIds) {
      if (getManualWatchedState(id) === "planned") setManualWatchedState(id, null);
    }
    const label = kind === "movie" && victims.length === 1 ? "movie" : plural;
    showAppToast((removedIds.length === victims.length
      ? `Removed ${victims.length} watched ${label} from your Library.`
      : `Removed ${removedIds.length} of ${victims.length} watched ${label} from your Library.`) + keptNote);
  }, [session, handleSessionExpired]);

  // ── Card right-click menu (src/app/useCardContextMenu.tsx) ──
  useCardContextMenu({
    addons, handleLibraryToggle, library, session,
  });

  // ── Load synced or local addons ──
  // Defensive cache layer for the cloud addon list. Each auth_key gets
  // its own localStorage entry; on every successful sync we stash the
  // result. The bug we're guarding against: a fresh sign-in on a
  // second device occasionally returns a SHORTER addon list from the
  // /api/addonCollectionGet endpoint (suspected Stremio API race —
  // cloud_add_addon's read-modify-write has no concurrency token, so
  // a near-simultaneous write from device A while device B is
  // adding can land a partial collection in storage). Without this
  // cache, device B's view replaces a working list with the partial
  // one and the user thinks their addons vanished. With this cache,
  // we keep showing the previous list when the new one is suspiciously
  // smaller and surface a warning so the user can choose to re-sync.
  const cloudAddonCacheKey = useCallback(
    (authKey: string) => `aura:cloud-addons-cache:${authKey.slice(0, 12)}`,
    [],
  );
  /** `authKey`'s warm-start addon list, or null (none, or corrupt). */
  const readCloudAddonCache = useCallback((authKey: string): AddonEntry[] | null => {
    try {
      const raw = localStorage.getItem(cloudAddonCacheKey(authKey));
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      return Array.isArray(parsed) ? (parsed as AddonEntry[]) : null;
    } catch {
      return null;
    }
  }, [cloudAddonCacheKey]);

  /** Sync `sess`'s addon list from the Stremio account, for the sign-in /
   *  restore load (loadSyncedAddons) and for the re-sync a write starts while
   *  the list has not loaded (isAddonListSynced). `shown` is the list on
   *  screen for this account as the sync starts: its warm cache, or empty.
   *  What this adopts becomes every later write's `expectedUrls`, the only
   *  thing Rust's partial-read guard checks against, so it never lets one
   *  read shrink the list, the same rule handleAccountChanged follows:
   *
   *  - Nothing shown: the read is adopted as it is (it drops nothing).
   *  - Under half of two or more shown: the shown list stays, with a toast.
   *    A second device's sign-in has returned such a short list from
   *    addonCollectionGet (see the cache note above).
   *  - Every shown url held (the same list or more): adopted at once.
   *  - Any shown url lacking: adopted only when a second read 1.5 s later is
   *    non-empty and identical (the same urls in the same order); a partial
   *    read seldom repeats exactly, while a real removal made elsewhere
   *    does. Otherwise the shown list stays.
   *
   *  Account writes open (`syncedAccountRef`) once the account has answered
   *  and a non-empty list is shown, adopted or kept: every write sends that
   *  list as `expectedUrls`, so a kept list only makes Rust's guard
   *  stricter, and a real change made elsewhere comes back as the first
   *  write's COLLECTION_CHANGED, which handleAccountChanged then confirms.
   *  Nothing is adopted or opened if the list changed here while reading
   *  (`addonsGenRef`, which a sign-in or sign-out also moves) or a drag's
   *  write is in flight, and a failed read opens nothing; the next write
   *  pressed starts another sync. One sync per account and list runs at a
   *  time. Never rejects. */
  const addonSyncRef = useRef<{ key: string; generation: number; run: Promise<void> } | null>(null);
  /** Entries a manifest refresh rebuilt this session, keyed by url, each with
   *  the refresh sequence it landed at. A refresh changes no url and no
   *  order, so it does NOT move `addonsGenRef` (it used to, and a Refresh
   *  pressed while the list had not loaded cancelled the very sync it had
   *  started, so "refresh again" looped). Instead an adopted read re-applies
   *  them: the account may still hold the older manifest snapshot (the write
   *  can be refused, or not have been made), and adopting it would silently
   *  undo the refresh. syncAddonList re-applies every one made this session;
   *  handleAccountChanged only those since its read began, since it runs
   *  because the account changed and means to take what it holds. One entry
   *  per addon url, cleared on sign-in and sign-out. */
  const refreshedAddonsRef = useRef<Map<string, { entry: AddonEntry; seq: number }>>(new Map());
  const refreshSeqRef = useRef(0);
  const withRefreshesSince = useCallback((list: AddonEntry[], since: number): AddonEntry[] => {
    let out = list;
    for (const [url, r] of refreshedAddonsRef.current) {
      if (r.seq > since) out = withRefreshedAddon(out, url, r.entry) ?? out;
    }
    return out;
  }, []);
  const syncAddonList = useCallback((sess: UserSession, shown: AddonEntry[]): Promise<void> => {
    const generation = addonsGenRef.current;
    const inFlight = addonSyncRef.current;
    if (inFlight && inFlight.key === sess.auth_key && inFlight.generation === generation) {
      return inFlight.run;
    }
    const read = () => invoke<AddonEntry[]>("get_synced_addons", { authKey: sess.auth_key });
    // Still the account, and the list, this sync started from.
    const unchanged = () => addonsGenRef.current === generation && reorderInFlightRef.current === 0;
    const open = () => { setSyncedAccount(sess.auth_key); };
    const adopt = (read: AddonEntry[]) => {
      const synced = withRefreshesSince(read, 0);
      // The usual launch: the account holds what the warm cache painted, and a
      // new array would make Home drop its rows and request them all again.
      setAddons((prev) => (sameRows(prev, synced) ? prev : synced));
      if (synced.length > 0) open();
      // An account that answers with NO addons is not one Aura will write
      // to (every real Stremio collection keeps its built-in addons, so an
      // empty read is refused by every writer as a likely glitch). Say so,
      // rather than leaving each press to report "loading" forever.
      else showAppToast(ACCOUNT_HAS_NO_ADDONS, { duration: 8000 });
      // Persist the latest healthy fetch so future sessions on this
      // device have a fallback. JSON.stringify is cheap for the typical
      // <30 addons most users have.
      try {
        localStorage.setItem(cloudAddonCacheKey(sess.auth_key), JSON.stringify(synced));
      } catch { /* quota */ }
    };
    const run = (async () => {
      try {
        const synced = await read();
        if (!unchanged()) return;
        if (shown.length === 0) {
          adopt(synced);
          return;
        }
        if (shown.length >= 2 && synced.length < Math.floor(shown.length / 2)) {
          console.warn(
            `[addons] cloud sync returned ${synced.length} addons; cache had ${shown.length}. ` +
            `Keeping cached list to avoid a destructive wipe.`,
          );
          showAppToast(
            `Cloud sync returned ${synced.length} addons (${shown.length} cached). ` +
            `Showing cached list to be safe.`,
            { duration: 5000 },
          );
          open();
          return;
        }
        const held = new Set(synced.map((a) => a.url));
        if (shown.every((a) => held.has(a.url))) {
          adopt(synced);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const again = await read();
        if (!unchanged()) return;
        const same = synced.length > 0
          && again.length === synced.length
          && again.every((a, i) => a.url === synced[i].url);
        if (same) {
          adopt(again);
          return;
        }
        console.warn(
          `[addons] cloud sync reads disagreed and lacked addons the list shows; ` +
          `keeping the cached list (${shown.length} addons).`,
        );
        open();
      } catch (err) {
        if (String(err) === SESSION_EXPIRED) {
          await handleSessionExpired();
        } else {
          // Network failure: the list shown (the cache, when there is one)
          // stays, so the Addons tab and home rows aren't empty while the
          // user troubleshoots. Writes stay closed until a sync answers.
          console.warn(`[addons] cloud sync failed; keeping the cached list (${shown.length} addons).`);
        }
      }
    })().finally(() => {
      if (addonSyncRef.current?.run === run) addonSyncRef.current = null;
    });
    addonSyncRef.current = { key: sess.auth_key, generation, run };
    return run;
  }, [cloudAddonCacheKey, handleSessionExpired, withRefreshesSince]);

  const loadSyncedAddons = useCallback(async (sess: UserSession) => {
    const cached = readCloudAddonCache(sess.auth_key);

    // Warm-start: paint the cached list IMMEDIATELY so home / addons
    // tab populate on the first frame, then refetch in the background
    // and replace if the cloud has changed. Mirrors the loadLibrary
    // pattern (App.tsx:1456-1466). Without this, every silent session
    // restore from the keyring path paid the full Stremio
    // addonCollectionGet round-trip before any UI rendered, even
    // when nothing had changed since the previous run.
    if (cached) setAddons(cached);

    try {
      await syncAddonList(sess, cached ?? []);
    } finally {
      setAddonsSettled(true);
    }
  }, [readCloudAddonCache, syncAddonList]);

  /** Reload the signed-in addon list from the Stremio account after a write
   *  came back COLLECTION_CHANGED: the account's fresh read was empty or no
   *  longer held every addon this list shows, because another device
   *  changed it, because syncAddonList above kept the shown list over a
   *  short or unconfirmed read, or because the read itself was partial (the
   *  glitch that refusal exists for). Once a sync has answered, nothing
   *  else re-reads the account mid-session, and a relaunch syncs under the
   *  same rules, so without this every write would be refused until
   *  sign-out.
   *
   *  The list this adopts becomes every later write's `expectedUrls`, the
   *  only thing Rust's partial-read guard checks against, so it must never
   *  be shrunk by an unconfirmed read. The rule: an empty read is never
   *  adopted. A read holding every url the list shows (the same list or
   *  more) is adopted at once, since it drops nothing. A read lacking any
   *  shown url is adopted only when a second read 1.5 s later is identical
   *  (the same urls in the same order); a partial read seldom repeats
   *  exactly, while a real removal made elsewhere does. Nothing is adopted
   *  either when the list changed here while reading (`addonsGenRef`: an
   *  add, remove or drag that landed meanwhile must not be put back), when
   *  a drag's account write has not settled (`reorderInFlightRef`: the read
   *  may predate its push and hold the order it replaces), or when the
   *  session moved to another account. Adopting changes only what
   *  Aura shows and sends; nothing is pushed, every write still pushes from
   *  its own fresh read, and the refused write is never retried here.
   *  Concurrent callers share one reload. Resolves whether a list was
   *  adopted, which is what `accountChangedCopy` tells the user. */
  const accountReloadRef = useRef<Promise<boolean> | null>(null);
  const handleAccountChanged = useCallback((): Promise<boolean> => {
    if (accountReloadRef.current) return accountReloadRef.current;
    const reload = async (): Promise<boolean> => {
      const sess = sessionRef.current;
      if (!sess?.auth_key) return false;
      const generation = addonsGenRef.current;
      const refreshSeq = refreshSeqRef.current;
      const shown = addonsRef.current.map((a) => a.url);
      const read = () => invoke<AddonEntry[]>("get_synced_addons", { authKey: sess.auth_key });
      try {
        const first = await read();
        if (first.length === 0) return false;
        const held = new Set(first.map((a) => a.url));
        let synced = first;
        if (!shown.every((u) => held.has(u))) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          const again = await read();
          const same = again.length === first.length
            && again.every((a, i) => a.url === first[i].url);
          if (!same) return false;
          synced = again;
        }
        // Signed out, or into another account, while reading.
        if (sessionRef.current?.auth_key !== sess.auth_key) return false;
        if (addonsGenRef.current !== generation || reorderInFlightRef.current > 0) return false;
        const adopted = withRefreshesSince(synced, refreshSeq);
        setAddons((prev) => (sameRows(prev, adopted) ? prev : adopted));
        setSyncedAccount(sess.auth_key);
        try {
          localStorage.setItem(cloudAddonCacheKey(sess.auth_key), JSON.stringify(adopted));
        } catch { /* quota */ }
        return true;
      } catch (err) {
        if (String(err) === SESSION_EXPIRED) await handleSessionExpired();
        return false;
      }
    };
    const pending = reload().finally(() => { accountReloadRef.current = null; });
    accountReloadRef.current = pending;
    return pending;
  }, [cloudAddonCacheKey, handleSessionExpired, withRefreshesSince]);

  /** Whether `authKey`'s addon list has been loaded from the Stremio account
   *  this session (by syncAddonList or an adopting handleAccountChanged).
   *  Until it has, no signed-in collection write is issued: add, remove and
   *  reorder say ADDON_LIST_NOT_LOADED instead, and a manifest refresh runs
   *  for this session without writing the account. Every write sends the
   *  list as shown as `expectedUrls`, and a list that never loaded (an empty
   *  one after a failed first sync, or the warm cache before the sync lands)
   *  gives Rust's partial-read guard a list it cannot trust. Keyed on the
   *  auth key, so a sign-out or an account switch closes it too.
   *
   *  Only a write about to be issued asks, so a `false` also starts a sync
   *  of that account's list (joining one already running) from its warm
   *  cache: without it, a first sync that failed (offline at launch, a VPN
   *  still connecting) would keep every write closed until a relaunch, since
   *  nothing else re-reads the account. The next press then goes through
   *  once that sync has answered. */
  const isAddonListSynced = useCallback((authKey: string) => {
    if (syncedAccountRef.current === authKey) return true;
    const sess = sessionRef.current;
    if (sess?.auth_key === authKey) {
      void syncAddonList(sess, readCloudAddonCache(authKey) ?? []);
    }
    return false;
  }, [syncAddonList, readCloudAddonCache]);

  /** The session as it is now, for work that runs long after the click that
   *  started it (the Addons page's silent refresh after Configure), even
   *  once the component that scheduled it has unmounted. */
  const currentSession = useCallback(() => sessionRef.current, []);

  const loadLocalAddons = useCallback(() => {
    invoke<AddonEntry[]>("list_addons")
      .then(setAddons)
      .catch(() => {})
      .finally(() => setAddonsSettled(true));
  }, []);

  // ── Popup-browser first-open hint ──
  // SourcePopup uses an in-app modal (no separate OS window) so the
  // app-shell dim is handled by the modal's own backdrop now — no need
  // for the CSS class toggle the first-pass implementation used. We
  // still surface the orientation toast though.
  useEffect(() => {
    const onHint = (e: Event) => {
      const message = (e as CustomEvent<{ message: string }>).detail?.message;
      if (message) showAppToast(message, { duration: 5000 });
    };
    window.addEventListener("aura:popup-first-open-hint", onHint);
    return () => window.removeEventListener("aura:popup-first-open-hint", onHint);
  }, []);

  // ── Settings scope follower ──
  // The Rust settings module persists user prefs in a per-scope file
  // (account-derived hash, or "guest"). Whenever the auth state changes,
  // tell the backend to swap which file is the source of truth so the
  // user's settings don't leak across accounts and the same person on
  // the same device gets the same prefs every session. We mirror the
  // same scope swap into the manualWatched store (purely JS-side
  // localStorage) so that "I've already watched this" marks also stay
  // scoped to the user.
  // Tracks the last scope `applySettingsScope` actually applied, so a
  // cross-account switch can be distinguished from a same-account
  // restore (drives the release-signal/scanner clear below).
  const appliedScopeRef = useRef<string | null>(null);
  const applySettingsScope = useCallback(async (sess: UserSession | null) => {
    const authKey = sess?.auth_key ?? null;
    const userId  = sess?.user_id ?? null;
    // History keys on the stable user_id so a fresh login (Stremio
    // rotates auth_keys on every login) doesn't orphan the user's
    // play log. legacyAuthScope is the pre-fix scope the user's
    // history may still live under — historyStore migrates from it
    // on the first call where the new scope's storage entry is empty.
    const newHistoryScope = userId && userId.trim()
      ? `user-${userId.slice(0, 16)}`
      : (authKey && authKey.trim() ? `user-${authKey.slice(0, 12)}` : "guest");
    const legacyAuthScope = authKey && authKey.trim()
      ? `user-${authKey.slice(0, 12)}`
      : null;
    // Manual-watched and auto-backup stay on the auth_key-prefix
    // scope for now — manual-watched cloud-syncs (so a fresh local
    // scope is repopulated by the next pull), and auto-backup keeps
    // its directories addressable from the existing UI.
    const scope = authKey && authKey.trim() ? `user-${authKey.slice(0, 12)}` : "guest";
    // Cross-account isolation for the in-memory release-signal store +
    // the persisted episode-scanner seen-ledger (both per-account).
    // The sign-out-only effect elsewhere misses a DIRECT account A→B
    // switch — it routes through here but not setSession(null). Gate
    // on an ACTUAL scope change: first apply (ref===null) and a
    // same-account cached-session restore (ref===scope) must NOT wipe
    // the scanner ledger, else every launch re-seeds and a genuinely
    // new episode is swallowed by first-scan seeding.
    if (appliedScopeRef.current !== null && appliedScopeRef.current !== scope) {
      clearReleaseSignalStore();
      clearScannerState();
    }
    appliedScopeRef.current = scope;
    setManualWatchedScope(scope);
    // Skip annotations follow the watched marks they annotate; a skip whose
    // watched mark lives in another scope would be a ghost.
    setSkipMarksScope(scope);
    // The Continue Watching suppression set is per account too: one account's
    // auto-bump must not hide the show from another's Continue Watching.
    setAutoBumpedScope(scope);
    // The user's AniList "Fix match" picks are per account too.
    setAnilistMatchesScope(scope);
    setHistoryScope(newHistoryScope, { legacyScope: legacyAuthScope });
    // Backups follow the same scope so a sign-out / sign-in cycle's
    // auto-snapshots land under the right user-<hash> directory and
    // a restore from Settings lists the user's actual snapshots.
    setAutoBackupScope(scope);
    // Cloud sync (Aura Cloud) is per-account: drop ETags from any
    // previous account so the next push doesn't carry a stale ETag,
    // and trigger a pull-all to seed the new account's local state
    // from whatever is on the proxy (fresh-device restore path). We
    // also publish the active scope to sync.ts so writeLocal can pick
    // the right `aura:manual-state:user-<hex>` key on a fresh-device
    // first login (where no localStorage entry exists yet to scan
    // for). We skip the pull for guest mode (sync requires a Stremio
    // session) but still publish the scope and clear ETags so the
    // transition to guest doesn't leak prior-account state.
    clearSyncEtags();
    setSyncActiveScope(scope);
    const pulled = authKey && authKey.trim() ? syncPullAll() : Promise.resolve();
    try {
      await invoke("set_settings_scope", { authKey });
    } catch {
      // Best-effort: a failure here just means the previous scope keeps
      // serving; we don't want to block sign-in or surface an error.
    }
    // Once per account (a synced flag), after its first pull: put back the
    // "original" audio token the old setup wizard dropped.
    void runLegacyAudioPriorityRepair(scope, pulled);
    // The retired HDR "Off" moves to Convert (hdrMode.ts says why), after
    // the pull so its write cannot land over this one. Machine-local, and a
    // no-op on any other mode.
    scheduleHdrOffMigration(pulled);
  }, []);

  // ── Cloud sync orchestration (Aura Cloud) ──
  // Install push triggers once on mount and keep a 5-minute background
  // pull running so changes from another signed-in device land without
  // a sign-in cycle. Both are no-ops in guest mode (sync.rs returns
  // early when no Stremio auth_key is present), so they're safe to
  // mount unconditionally. The pull-on-login itself is wired through
  // applySettingsScope above so it fires immediately on auth-state
  // changes rather than waiting for the next 5-minute tick.
  useEffect(() => {
    installSyncTriggers();
    const teardown = startBackgroundPull();
    return teardown;
  }, []);

  // ── Queue to AniList Planning / Simkl Plan to Watch (listSync.ts) ──
  // Started once; it reads the library, the applied manual-watched scope and
  // the addons (for details a pending removal waits for) through the
  // always-current refs, so it never re-runs on a library change.
  useEffect(() => startListSync({
    getLibrary: () => libraryRef.current,
    getManualScope: () => appliedScopeRef.current,
    getAddons: () => addonsRef.current,
  }), []);

  // ── Addon list for the scrobble sends (pickSend.ts) ──
  // They start outside App (History, a bulk run, a skip), and a row with no
  // season loads its title's episode list first.
  useEffect(() => providePickSendAddons(() => addonsRef.current), []);

  // ── Auto-backup boot ──
  // Once on mount, register the scope-aware auto-snapshotter so any
  // user-data write fires a debounced create_user_backup. The backup
  // directory is bounded (10 most recent per scope by default), so
  // disk usage stays low. The scope here is "guest" until applySettingsScope
  // runs after auth resolution; setAutoBackupScope keeps the ledger
  // pointed at the right slice from then on.
  useEffect(() => {
    const stop = startAutoBackup("guest");
    return () => { stop(); };
  }, []);

  // ── Startup: restore session ──
  // Tokens live in the OS keyring (DPAPI / Keychain / Secret Service), encrypted
  // at rest. If a session exists, we bypass the LandingView entirely.
  useEffect(() => {
    invoke<UserSession | null>("get_session")
      .then(async (sess) => {
        if (sess) {
          // Don't await `backfill_user_id` on boot any more. The
          // history-store migration falls back to `legacyAuthScope`
          // (a hash of `auth_key.slice(0, 12)`) whenever `user_id`
          // is absent — that's been the legacy-session compat path
          // since 0.6.x and works fine. Awaiting the round-trip
          // here added 200–800 ms to every cold start on
          // legacy-shaped sessions for no user-visible payoff;
          // backfill still runs in the background so the NEXT
          // launch's `get_session` picks up the persisted user_id.
          if (!sess.user_id) {
            void invoke<string | null>("backfill_user_id").catch((e) => {
              console.warn(`[auth] backfill_user_id failed: ${String(e)}`);
            });
          }
          await applySettingsScope(sess);
          setSession(sess);
          setLandingDismissed(true); // bypass landing on cached credentials
          // Self-heal a stuck/empty email: /login can persist an empty
          // address and backfill_user_id short-circuits once user_id is
          // set, so the popover would show "Email pending sync"
          // forever. fetch_stremio_account re-derives it from /getUser
          // (cached 24h) and rewrites the keyring; merge the result
          // into the in-memory session so the line updates without a
          // relogin. Best-effort — failure leaves the prior behaviour.
          invoke<StremioAccount>("fetch_stremio_account")
            .then((acct) => {
              if (acct?.email) {
                setSession((s) => (s && s.email !== acct.email ? { ...s, email: acct.email } : s));
              }
            })
            .catch(() => {});
          // Library + synced-addons load is fire-and-forget. Each
          // path already paints from its localStorage warm cache
          // immediately on the synchronous setX(cached) inside its
          // own function; awaiting the cloud refetch here just
          // delayed the splash for a redundant network round-trip.
          // The setters fire mid-flight via React state updates;
          // nothing downstream of `authChecked` reads from them
          // synchronously.
          void Promise.all([loadSyncedAddons(sess), loadLibrary(sess)]);
        } else {
          await applySettingsScope(null);
          loadLocalAddons();
        }
      })
      .catch((e) => {
        // A REJECTION here means the saved session could not be READ (the OS
        // credential vault was momentarily locked / unavailable) — DISTINCT
        // from "no saved session", which resolves null and is handled above.
        // Silently booting to guest strands a logged-in user: they think they
        // were signed out and re-login over a vault that will read fine next
        // launch. Load local addons so the app works, but tell them WHY so the
        // fix (restart, or unlock the vault) is obvious instead of a mystery.
        console.warn(`[auth] could not read saved sign-in: ${String(e)}`);
        loadLocalAddons();
        showAppToast(
          "Couldn't read your saved sign-in (your Windows credential vault may be locked). Restart Aura or sign in again.",
          { tone: "danger", duration: 7000 },
        );
      })
      .finally(() => setAuthChecked(true));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Auth handlers ──
  const handleLoginSuccess = useCallback(async (sess: UserSession) => {
    invalidateLibraryLoads();
    setSyncedAccount(null);
    refreshedAddonsRef.current.clear();
    addonsGenRef.current += 1;
    await applySettingsScope(sess);
    // Nothing is known about this account's library yet, so the skeleton, not
    // "empty". Here and not in loadLibrary: a refetch must not flash it, and
    // not on sign-out: no load follows there.
    setLibraryLoaded(false);
    setLibrary([]); setRawLibrary([]);
    setSession(sess);
    setLandingDismissed(true);
    await Promise.all([loadSyncedAddons(sess), loadLibrary(sess)]);
  }, [loadSyncedAddons, loadLibrary, applySettingsScope, invalidateLibraryLoads]);

  const handleContinueGuest = useCallback(() => {
    invalidateLibraryLoads();
    applySettingsScope(null);
    setLandingDismissed(true);
  }, [applySettingsScope, invalidateLibraryLoads]);

  const handleLogout = useCallback(async () => {
    invalidateLibraryLoads();
    await invoke("logout").catch(() => {});
    setSyncedAccount(null);
    refreshedAddonsRef.current.clear();
    addonsGenRef.current += 1;
    await applySettingsScope(null);
    // Again: the old session's listeners can start a refetch until setSession lands.
    invalidateLibraryLoads();
    setSession(null);
    setLibrary([]); setRawLibrary([]);
    loadLocalAddons();
  }, [loadLocalAddons, applySettingsScope, invalidateLibraryLoads]);


  // ── Addon list handlers (passed to AddonsView) ──
  // Every local change to the list's urls or order moves `addonsGenRef`, so
  // a sync or handleAccountChanged read in flight never puts back what it
  // changed. A manifest refresh changes neither and does not move it (see
  // refreshedAddonsRef).
  //
  // Each change is also written into the signed-in account's warm cache, in
  // the cache's own terms (so two changes in flight cannot drop each
  // other's). The cache is what the next launch shows and sends as
  // `expectedUrls` until its sync lands; left stale, an addon removed here
  // came back on the next launch and made its first write refuse as
  // COLLECTION_CHANGED.
  const patchCloudAddonCache = useCallback((change: (cached: AddonEntry[]) => AddonEntry[] | null) => {
    const authKey = sessionRef.current?.auth_key;
    if (!authKey) return;
    const cached = readCloudAddonCache(authKey);
    if (!cached) return;
    const next = change(cached);
    if (!next) return;
    try {
      localStorage.setItem(cloudAddonCacheKey(authKey), JSON.stringify(next));
    } catch { /* quota */ }
  }, [readCloudAddonCache, cloudAddonCacheKey]);

  const handleAddonAdded = useCallback((entry: AddonEntry) => {
    addonsGenRef.current += 1;
    setAddons((prev) => [...prev, entry]);
    patchCloudAddonCache((cached) =>
      cached.some((a) => a.url === entry.url) ? null : [...cached, entry]);
  }, [patchCloudAddonCache]);

  const handleAddonRemoved = useCallback((url: string) => {
    addonsGenRef.current += 1;
    setAddons((prev) => prev.filter((a) => a.url !== url));
    patchCloudAddonCache((cached) =>
      cached.some((a) => a.url === url) ? cached.filter((a) => a.url !== url) : null);
  }, [patchCloudAddonCache]);

  /** A manifest refresh rebuilt one addon's entry. Swap it in by url so
   *  order is untouched. A guest's entry is already saved to addons.json
   *  by Rust. For a signed-in user Rust also writes the fresh manifest to
   *  the Stremio collection, under guards that can refuse it
   *  (`refresh_addon_manifest`). Either way the fresh fields live in state
   *  plus the warm cache below; when that write was refused or failed they
   *  last until the next launch or sign-in, when get_synced_addons returns
   *  the collection's stored manifest snapshot and overwrites both. The
   *  cache is patched in its own terms rather than from state, so two
   *  refreshes in flight cannot drop each other's update. */
  const handleAddonRefreshed = useCallback((url: string, entry: AddonEntry) => {
    refreshSeqRef.current += 1;
    refreshedAddonsRef.current.set(url, { entry, seq: refreshSeqRef.current });
    setAddons((prev) => withRefreshedAddon(prev, url, entry) ?? prev);
    patchCloudAddonCache((cached) => withRefreshedAddon(cached, url, entry));
  }, [patchCloudAddonCache]);

  /** Persist the new addon order to disk (guest) or to the Stremio cloud
   *  (logged-in). Optimistically updates local state immediately so the
   *  drag-drop feels instant; reverts on failure and surfaces a toast.
   *  Mirrors the new ordering into the warm-start cloud cache so the
   *  next launch paints the reordered list on the first frame.
   *
   *  `reordered` is rebuilt row by row, each url claiming the first row not
   *  yet claimed whose url it is EXACTLY (AddonsView sends the list's own
   *  urls), and only failing that the first whose normalized url matches.
   *  Two rows whose urls normalize alike (an entry at
   *  `.../manifest.json/manifest.json` shows as `.../manifest.json`, beside
   *  its sibling at `...`) therefore both stay: keyed by the normalized url
   *  alone, one of them vanished from the list and the cache, and with it
   *  from every later write's `expectedUrls`. */
  const handleAddonsReorder = useCallback(async (urls: string[]) => {
    // Signed in, nothing moves until the list has loaded from the account.
    if (session?.auth_key && !isAddonListSynced(session.auth_key)) {
      showAppToast(ADDON_LIST_NOT_LOADED, { duration: 5000 });
      return;
    }
    const previous = addons;
    const norm = (s: string) =>
      s.trim().replace(/\/manifest\.json$/, "").replace(/\/+$/, "").toLowerCase();
    const claimed = new Set<number>();
    const claim = (match: (a: AddonEntry) => boolean): AddonEntry | null => {
      const i = previous.findIndex((a, j) => !claimed.has(j) && match(a));
      if (i < 0) return null;
      claimed.add(i);
      return previous[i];
    };
    const reordered: AddonEntry[] = [];
    for (const u of urls) {
      const hit = claim((a) => a.url === u) ?? claim((a) => norm(a.url) === norm(u));
      if (hit) reordered.push(hit);
    }
    previous.forEach((a, j) => { if (!claimed.has(j)) reordered.push(a); });
    if (reordered.length === 0) return;

    addonsGenRef.current += 1;
    setAddons(reordered);

    try {
      if (session?.auth_key) {
        // `expectedUrls` is the list as shown before the drag: Rust refuses
        // the push when its fresh read of the account lacks any of them, or
        // when a url in `urls` matches nothing, since pushing a permutation
        // of a partial read would delete the rest from the account.
        //
        // The drag's order is shown already but reaches the account only
        // with this push, which may wait on another write's lock, so a
        // reload reading meanwhile can hold the order it replaces. Counted
        // in flight until it settles, then the generation moves, so neither
        // a reload adopting mid-flight nor one whose read predates the push
        // puts the old order back (handleAccountChanged, syncAddonList). The
        // count drops before the catch below starts this drag's own reload.
        reorderInFlightRef.current += 1;
        try {
          await invoke("cloud_reorder_addons", {
            authKey: session.auth_key,
            urls: reordered.map((a) => a.url),
            expectedUrls: previous.map((a) => a.url),
          });
        } finally {
          reorderInFlightRef.current -= 1;
          addonsGenRef.current += 1;
        }
        // The new order, applied to the cache in its own terms: writing the
        // drag-time list wholesale put back an addon a remove had taken out
        // of the cache while this push waited on the account lock.
        patchCloudAddonCache((cached) => withOrderOf(cached, reordered));
      } else {
        await invoke("reorder_addons", { urls: reordered.map((a) => a.url) });
      }
    } catch (err) {
      if (String(err) === SESSION_EXPIRED) {
        await handleSessionExpired();
        return;
      }
      // Back to the pre-drag order over the list as it is NOW, not to
      // `previous` itself: an addon removed while this reorder waited on
      // the account must not come back (every later write would then list
      // it and be refused).
      addonsGenRef.current += 1;
      setAddons((cur) => withOrderOf(cur, previous));
      if (String(err) === COLLECTION_CHANGED) {
        const reloaded = await handleAccountChanged();
        showAppToast(accountChangedCopy(reloaded, "Drag again to reorder."), { duration: 5000 });
        return;
      }
      showAppToast(`Couldn't save addon order: ${String(err)}`, { duration: 4000 });
    }
  }, [addons, session, patchCloudAddonCache, handleSessionExpired, handleAccountChanged, isAddonListSynced]);

  // ── Absolute-episode patch effect ──
  // Computes activeTarget.absolute_episode_num asynchronously after
  // activeTarget is set. handlePlayStream can't await the meta detail
  // before flipping activeTarget (would block the play flow on a cold
  // cache); this effect fetches in the background and patches the
  // target with the absolute number once detail resolves (the player's
  // episode label and the story-arc lookup read it).
  //
  // Only fires for episodes with season > 1 (S1 cour-relative ==
  // absolute, no conversion needed) AND when absolute_episode_num
  // isn't already stamped (idempotency — don't refetch on every
  // re-render).
  useEffect(() => {
    if (!activeTarget) return;
    // Live-TV channels and trailers carry no episode metadata or AniList ids —
    // never enrich them (mirrors useScrobble's carve-out; without this the
    // effect would fan out a futile getMetaDetailFallback to every meta addon
    // on each channel change / trailer start).
    if (isLivePlayback || isTrailerPlayback) return;
    const s = activeTarget.season;
    const e = activeTarget.episode_num;
    // Absolute episode: only needed for season > 1 (S1 cour-relative ==
    // absolute) and only until stamped.
    const needAbsolute =
      activeTarget.absolute_episode_num == null && s != null && s > 1 && e != null;
    // AniList id/episode, stamped once while the target has none. First the
    // embedded pair (AIOMetadata) of the video being played, for ANY anime
    // episode (incl. season 1 / single-cour); else the user's "Fix match" pick
    // for this title and season (anilistMatches.ts), with the season's episode
    // number. Movies take this path too, for a pick only (episode 1): no movie
    // video carries an embedded pair. A series target needs an episode number.
    // With neither, the scrobbler falls back to the Fribb id-map / SEQUEL-walk
    // / title search as before.
    const mediaType = activeTarget.media_type;
    const isMovie = mediaType === "movie";
    const needAnilist = activeTarget.anilist_id == null && (isMovie || e != null);
    const targetId = activeTarget.id;
    const seriesId = activeTarget.series_id ?? targetId;
    // Through the read pickSend and skipCourPick share, so Specials (season 0)
    // never take one. An episode with no season number is read again below,
    // once the episode list can say what that means (a season 1 pick or none).
    const pick = needAnilist ? getTargetPick(activeTarget) : null;
    const pickAid = pick?.a ?? null;
    const pickAep = isMovie ? 1 : e;
    // A movie can only take a pick, so with no pick there is nothing to do.
    if (!needAbsolute && !(needAnilist && (!isMovie || pick))) return;
    // Only a pick is needed (a movie: no embedded pair to look for, no
    // absolute number): stamp it without the meta fetch.
    if (!needAbsolute && isMovie && pickAid != null) {
      setActiveTarget((prev) => {
        if (!prev || prev.id !== targetId || prev.anilist_id != null) return prev;
        return { ...prev, anilist_id: pickAid, anilist_episode: pickAep, anilist_from_pick: true };
      });
      return;
    }
    // A season Fribb splits into cours never takes a pick (the Detail row
    // offers none there, and the skip chain skips it): the pick names ONE
    // AniList entry, and an episode of the other part would scrobble its
    // season episode number to it (S1E13 as progress 13 on Part 1). Asked
    // only for a series with a pick on an IMDb-keyed episode id.
    const pickSplitQ = !isMovie && pickAid != null ? splitCourQuery(activeTarget) : null;
    // An episode with no season whose season 1 pick waits for the episode list:
    // a load that failed is tried again after each of these waits, with a zero
    // age, since the meta cache keeps a miss for 90 s. The scrobbler reads the
    // pair once, at 2 minutes watched (START_WARMUP_S_DEFAULT, useScrobble.ts;
    // no setting changes it), and without it the episode goes to the automatic
    // match the pick replaced. The waits end before that at normal speed; a
    // stamp that comes later (slow loads, faster playback) no longer reaches
    // that scrobble.
    const retryWaitsMs = [10_000, 30_000, 40_000];
    let retryTimer: number | undefined;
    let cancelled = false;
    const stamp = async (tries: number) => {
      const [detail, pickSplit] = await Promise.all([
        getMetaDetailFallback(addons, mediaType, seriesId, tries > 0 ? { maxAgeMs: 0 } : undefined).catch(() => null),
        pickSplitQ ? resolveSplitCour({ ...pickSplitQ, episode: null }) : Promise.resolve(null),
      ]);
      if (cancelled) return;
      // Read again with the episode list, whatever the first read found: an
      // episode with no season takes the season 1 pick the Detail page saved
      // when the list has no season numbers, and none as an extra of a show
      // that has them. With no list (a failed fetch) never season 1's.
      const heldAid = needAnilist ? getTargetPick(activeTarget, detail?.videos)?.a ?? null : null;
      // Only a REAL split refuses the pick. The id map not being loaded (the
      // cour verb's `notReady` "no answer", after its bounded wait, or for a
      // whole session whose map download failed) is not a split: the pick
      // could only have been made on a season the Detail page saw unsplit,
      // and refusing it here would hand progress to the scrobbler's fuzzy
      // title search, the very wrong write the pick exists to prevent. (The
      // skip paths still fail closed on it: a wrong-cour AniSkip submit
      // cannot be undone.)
      const usePick = pickSplit?.split === true && !pickSplit.notReady ? null : heldAid;
      if (!detail?.videos || detail.videos.length === 0) {
        if (needAnilist && pickNeedsList(activeTarget) && tries < retryWaitsMs.length) {
          retryTimer = window.setTimeout(() => void stamp(tries + 1), retryWaitsMs[tries]);
          return;
        }
        // No videos to read a pair from: the pick read above still applies.
        if (needAnilist && usePick != null && pickAep != null) {
          setActiveTarget((prev) => {
            if (!prev || prev.id !== targetId || prev.anilist_id != null) return prev;
            return { ...prev, anilist_id: usePick, anilist_episode: pickAep, anilist_from_pick: true };
          });
        }
        return;
      }
      // Absolute episode = prior-cour episode counts + this cour-relative ep.
      let absoluteEp: number | null = null;
      if (needAbsolute && s != null && e != null) {
        const priorCourEps = detail.videos.filter(
          (v) => (v.season ?? 0) > 0 && (v.season ?? 0) < s,
        ).length;
        absoluteEp = priorCourEps + e;
      }
      // Embedded AniList pair from the VideoEntry the user is actually playing.
      // Also the episode title, when the target lacks one (History rows and the
      // player read it).
      const vid = needAnilist
        ? detail.videos.find((v) => v.id === targetId)
        : undefined;
      // The video's own pair wins (AIOMetadata's per-season id beats a pick);
      // the pick fills in only when the video carries no pair.
      const vidPair = vid?.anilist_id != null && vid.anilist_episode != null;
      const aid = needAnilist ? (vidPair ? vid!.anilist_id! : usePick) : null;
      const aep = needAnilist ? (vidPair ? vid!.anilist_episode! : pickAep) : null;
      const vidTitle = needAnilist ? (vid?.title || undefined) : undefined;
      // Patch via functional setState — if the user has already swapped to a
      // different episode by the time the meta resolves, the id check refuses
      // to overwrite the new target with stale data.
      setActiveTarget((prev) => {
        if (!prev || prev.id !== targetId) return prev;
        let next = prev;
        if (absoluteEp != null && prev.absolute_episode_num !== absoluteEp) {
          next = { ...next, absolute_episode_num: absoluteEp };
        }
        if (
          aid != null && aep != null &&
          (prev.anilist_id !== aid || prev.anilist_episode !== aep)
        ) {
          next = { ...next, anilist_id: aid, anilist_episode: aep, anilist_from_pick: vidPair ? undefined : true };
        }
        if (!prev.episode_title && vidTitle) {
          next = { ...next, episode_title: vidTitle };
        }
        return next;
      });
    };
    void stamp(0);
    return () => { cancelled = true; window.clearTimeout(retryTimer); };
  }, [activeTarget, addons]);

  // ── Scrobble lifecycle (no-ops while activeTarget is null) ──
  // `scope` keys the per-account scrobble tokens in the keyring, matching
  // the layout in scrobble_auth.rs (first 12 chars of auth_key, or
  // "guest" when signed out). scrobble.rs reads this off the session
  // it receives at scrobble_start time.
  const scrobbleScope = session?.auth_key ? session.auth_key.slice(0, 12) : "guest";
  // Hand the scrobbler the last HONEST position. A truncated origin parks
  // `time` at `duration` (mpv keep-open `seek_to_last_frame`), and
  // `scrobble_end` treats >= 80% as an unconditional "mark watched" on AniList /
  // Simkl. `positionTrusted` below stops the auto-complete branch, but every
  // TEARDOWN route into scrobble_end (exiting the player, switching episode,
  // beforeunload, unmount) reads the playback snapshot instead - so sanitizing
  // it here is what actually stops a dropped stream reporting a finished
  // episode.
  const readScrobbleTime = useCallback(
    () => (streamTruncatedRef.current ? (lastSanePosRef.current ?? 0) : getPlaybackTime()),
    [streamTruncatedRef, lastSanePosRef],
  );
  useScrobble({
    // Live TV channels / trailers never scrobble — there's no episode or
    // completion to report. Passing null keeps the hook fully inert for
    // `iptv:` and `trailer:` targets.
    active: isLivePlayback || isTrailerPlayback ? null : activeTarget,
    playback: { duration, paused },
    readTime: readScrobbleTime,
    scope: scrobbleScope,
    // Belt to the sanitized playhead's braces: this gates the auto-complete
    // branch itself, so a truncation can never satisfy the 80% ratio even if
    // a sane position was never recorded.
    positionTrusted: !streamTruncated,
    roomPlacedRef: wtPlacedRef,
  });

  // ── DevConsole `scrobble` test command bridge ──
  // The console fires `aura:devlogs-scrobble-test` with a `respond`
  // callback in the event detail; we have activeTarget + the live
  // playback snapshot in scope here, so we build the ScrobbleSession
  // shape (matching what scrobble_start would have populated) and
  // hand it to scrobble_test_fire. This bypasses the 120s warmup
  // gate that prevents session_slot from being populated for
  // genuine real-user-watching scenarios — testing should fire
  // immediately, not after 2 minutes.
  useEffect(() => {
    interface ScrobbleTestResp {
      ok: boolean;
      message: string;
      level: "info" | "warn" | "error";
    }
    interface TestEventDetail {
      respond: (r: ScrobbleTestResp) => void;
    }
    interface RustResult {
      session_active: boolean;
      anilist_fired: boolean;
      simkl_fired: boolean;
      message: string;
    }
    const handler = async (e: Event) => {
      const detail = (e as CustomEvent<TestEventDetail>).detail;
      if (!detail?.respond) return;
      if (!activeTarget) {
        detail.respond({
          ok: false,
          level: "warn",
          message: "no active stream - open a video first, then run `scrobble`",
        });
        return;
      }
      try {
        const session = {
          imdb_id:    activeTarget.id,
          media_type: activeTarget.media_type,
          episode:    activeTarget.episode ?? null,
          title:      activeTarget.name,
          is_anime:   isAnimeMeta(activeTarget),
          scope:      scrobbleScope,
          // Authoritative numeric S/E from the VideoEntry. scrobble.rs
          // prefers these over the ID-string parse so the payload
          // matches what the user actually clicked in the picker — the
          // critical disambiguation for dual-numbered anime.
          season:      activeTarget.season ?? null,
          episode_num: activeTarget.episode_num ?? null,
          // Series-root IMDb id, kept separate from imdb_id (which now
          // carries the kitsu/mal/anidb-shaped video id after the
          // AIOMetadata IMDb-anime patch). Mirrors the shape useScrobble
          // sends for the live-playback path, so a non-tt video id still
          // has a show anchor.
          series_imdb_id:
            activeTarget.series_id && activeTarget.series_id.startsWith("tt")
              ? activeTarget.series_id
              : (activeTarget.id.startsWith("tt")
                  ? activeTarget.id.split(":")[0]
                  : null),
        };
        const r = await invoke<RustResult>("scrobble_test_fire", {
          session,
          time: wtTimeRef.current,
          duration: durationLiveRef.current,
        });
        // Any provider firing is a pass; `message` carries each one's leg.
        const fired = r.anilist_fired || r.simkl_fired;
        detail.respond({
          ok: fired,
          level: fired ? "info" : "warn",
          message: r.message,
        });
      } catch (err) {
        detail.respond({
          ok: false,
          level: "error",
          message: `scrobble test failed: ${String(err)}`,
        });
      }
    };
    window.addEventListener("aura:devlogs-scrobble-test", handler);
    return () => window.removeEventListener("aura:devlogs-scrobble-test", handler);
    // The playhead is read through refs at fire time: with `time` as a dep this
    // listener was removed and re-added on every playback tick (~30x/sec).
  }, [activeTarget, scrobbleScope]);
  // Scrobble-auth bell alerts run inside NotificationsBridge — see
  // its useScrobbleAuthAlerts(authKey) call below. Mounting them here
  // would crash because useNotifications() requires being inside the
  // <NotificationsProvider> tree, which doesn't wrap App.

  // ── Custom keybindings — global keydown → action handlers ──
  // Note: `fullscreen` is now wired through the lifted toggleFullscreen so
  // the TitleBar hides/shows in lockstep with MPV taking over the screen.
  //
  // Volume bumps fire a `aura:player-toast` so the user gets the same
  // visual feedback they get from the wheel handler — but we DON'T let
  // the keydown wake the auto-hidden control bar. PlayerOverlay's
  // useAutoHide reads `silentWakeKeys` and skips its `wake()` call for
  // these codes, matching mousewheel behaviour. Step is 5 %, the same as
  // one mousewheel notch, so both inputs move the volume alike.
  const bumpVolumeFromKey = useCallback((delta: number) => {
    const next = Math.max(0, Math.min(VOLUME_MAX, volume + delta));
    commitVolumeAndSave(next);
    window.dispatchEvent(
      new CustomEvent("aura:player-toast", { detail: { message: `Volume · ${Math.round(next)}%` } }),
    );
  }, [volume, commitVolumeAndSave]);
  // Apply an Anime4K profile via chord. Only fires while a stream is
  // playing — outside playback the chord is a no-op. Failure (most
  // likely "shader file not found") surfaces in the player toast so
  // the user can see which file is missing without digging through
  // DevConsole. Profile ids 7..12 are stable in cinema.rs::PROFILES.
  // All paths to a shader switch — picker click, cycle hotkey, and
  // the Ctrl+1..6 chord shortcuts — funnel through the ShaderPicker's
  // `select()` so the throttle gate, MPV invoke, pill update, toast,
  // and per-title persistence happen in exactly one place. Here we
  // just publish the intent; the picker listens and does the work.
  // Unused `label` kept in the signature for call-site readability.
  const applyAnime4KProfile = useCallback((profileId: number, _label: string) => {
    if (!isPlayerActive) return;
    window.dispatchEvent(new CustomEvent("aura:set-shader", {
      detail: { profileId },
    }));
  }, [isPlayerActive]);

  useKeybindings({
    bindings: keybindings,
    // Every action below acts on the player. Off it the keys stay the page's:
    // arrows scroll, Space presses a focused button, the volume is not silently
    // changed and saved, and isChordBound lets Ctrl+F through to the search.
    enabled: !showLogin && isPlayerActive,
    handlers: {
      "toggle-pause":     () => wtTogglePause(),
      // Step read at PRESS time, not when the handler map was built, so a
      // change in Settings applies to the very next key press without
      // re-registering the bindings.
      "seek-back":        () => wtSeekRelative(-loadAuraSettings().seekStepSeconds),
      "seek-forward":     () => wtSeekRelative(loadAuraSettings().seekStepSeconds),
      "volume-up":        () => bumpVolumeFromKey(5),
      "volume-down":      () => bumpVolumeFromKey(-5),
      "toggle-osd":       () => window.dispatchEvent(new CustomEvent("aura:toggle-osd")),
      "cycle-shader":     () => window.dispatchEvent(new CustomEvent("aura:cycle-shader")),
      "toggle-subtitles": () => setSubsOpen((v) => !v),
      // Fullscreen toggle is a player-only action — pressing F outside
      // playback shouldn't fullscreen the chrome (catalog views etc.).
      "fullscreen":       () => { if (isPlayerActive) toggleFullscreen(); },
      // Panscan toggle — flips MPV's `panscan` between 0.0 (default,
      // letterbox/pillarbox) and 1.0 (zoom-and-crop to fill viewport).
      // The control bar button owns the on/off state; the keybind just
      // dispatches an event so both paths converge on the same handler.
      "toggle-panscan":   () => {
        if (!isPlayerActive) return;
        window.dispatchEvent(new CustomEvent("aura:toggle-panscan"));
      },
      // Frame-step: nudge one frame at a time. MPV auto-pauses on
      // frame-step / frame-back-step so no separate pause toggle is
      // required. Gated on isPlayerActive so the bindings stay free
      // outside playback (no false-pause if the user types "," on
      // the home page).
      "frame-step-back":    () => {
        if (!isPlayerActive) return;
        // Frame-step auto-pauses mpv, which would desync an in-sync follower
        // (and applyTick can't resume a follower past a self-inflicted pause).
        // The wrapped transport controls already gate on this; the keybinding
        // path must too. Also blocked during a staged hold.
        wtFrameStep(false);
      },
      "frame-step-forward": () => {
        if (isPlayerActive) wtFrameStep(true);
      },
      "screenshot": () => {
        if (!isPlayerActive) return;
        // mpv `window` mode = the rendered (HDR-tonemapped) frame. Fire-and-
        // forget; the file lands a moment after the command is queued. The
        // toast names the directory it was saved to (configurable in Settings).
        invoke<string>("save_screenshot")
          .then((path) => {
            const dir = path.replace(/[\\/][^\\/]*$/, "") || path;
            window.dispatchEvent(new CustomEvent("aura:player-toast", { detail: { message: `Screenshot saved to ${dir}` } }));
          })
          .catch(() => window.dispatchEvent(new CustomEvent("aura:player-toast", { detail: { message: "Screenshot failed" } })));
      },
      // Anime4K v4 chord shortcuts. Defaults Ctrl+1..6 + Ctrl+0;
      // user-rebindable via Settings → Keybindings.
      "anime4k-a":        () => applyAnime4KProfile(7,  "Anime4K Mode A"),
      "anime4k-b":        () => applyAnime4KProfile(8,  "Anime4K Mode B"),
      "anime4k-c":        () => applyAnime4KProfile(11, "Anime4K Mode C"),
      "anime4k-aa":       () => applyAnime4KProfile(9,  "Anime4K Mode A+A"),
      "anime4k-bb":       () => applyAnime4KProfile(10, "Anime4K Mode B+B"),
      "anime4k-cc":       () => applyAnime4KProfile(12, "Anime4K Mode C+C"),
      "anime4k-none":     () => applyAnime4KProfile(0,  "None"),
    },
  });

  // ── SMTC: forward OS media-key events to MPV ──
  // Step the active target ±1 episode and play the result. Used by
  // SMTC Next/Previous and any future "I want next episode now"
  // surface. Series/anime only — for movies the step is a no-op
  // (the OS Next button does nothing rather than e.g. jumping to a
  // planned-queue entry, which would surprise users who don't know
  // their queue is wired to media keys).
  // Queue advance fallback — when the current show has no more episodes
  // to step to, hop to the next planned-queue entry's S01E01 so the
  // user's media-key Next never dead-ends mid-binge. Only fires when
  // the current series is in the queue (otherwise casual not-queued
  // playback isn't redirected somewhere unexpected). Returns true when
  // it successfully loaded the queued show's first episode, false
  // otherwise (caller surfaces the original "No next episode" toast).
  const advanceToQueueNext = useCallback(async (currentRoot: string): Promise<boolean> => {
    const queue = getPlannedQueue();
    const idx = queue.indexOf(currentRoot);
    if (idx < 0 || idx + 1 >= queue.length) return false;
    const nextRootId = queue[idx + 1];
    if (!nextRootId) return false;

    // Queue entries don't carry their media_type — probe series/anime/
    // movie in that order. The meta cache short-circuits subsequent
    // attempts when an earlier one succeeds.
    for (const candidateType of ["series", "anime", "movie"] as const) {
      const detail = await getMetaDetailFallback(addons, candidateType, nextRootId).catch(() => null);
      if (!detail) continue;
      const videos = (detail.videos ?? []).filter((v) => v && v.id);
      // First aired episode (season > 0 to skip Specials), else first
      // entry, else the meta id itself for movies.
      const firstEp = videos.find((v) => (v.season ?? 0) > 0) ?? videos[0];
      const targetId = firstEp?.id ?? nextRootId;
      const stream = await pickFirstStreamForEpisode(addons, candidateType, targetId, firstEp ?? null);
      if (!stream) continue;
      const epTag =
        firstEp && firstEp.season != null && firstEp.episode != null
          ? `S${String(firstEp.season).padStart(2, "0")}E${String(firstEp.episode).padStart(2, "0")}`
          : undefined;
      // The outgoing play is over: its 80 % row takes where it stopped,
      // before the new load zeroes the clock.
      settleAutoHistoryRow();
      await handlePlayStream(stream, {
        id:            targetId,
        series_id:     nextRootId,
        media_type:    candidateType,
        name:          detail.name ?? "",
        episode:       epTag,
        episode_title: firstEp?.title ?? undefined,
        season:        firstEp?.season ?? undefined,
        episode_num:   firstEp?.episode ?? undefined,
        // A queue hop is a DIFFERENT show, so the outgoing episode's scoring
        // must not be inherited here. The freshly fetched `detail` carries
        // all four fields; same shape DetailView's targetForPlay builds.
        // Without this the queued title opens its first episode with the
        // "original" priority token unresolvable, i.e. on the English dub.
        scoring: {
          original_language:    detail.original_language ?? null,
          production_countries: detail.production_countries ?? [],
          genres:               detail.genres ?? [],
          country:              detail.country ?? null,
        },
      });
      return true;
    }
    return false;
  }, [addons, handlePlayStream]);

  const stepEpisode = useCallback(async (direction: 1 | -1) => {
    const target = activeTarget;
    if (!target) return;
    // A party follower must not move its own episode: changing our videoKey
    // drops us off the room title with no recovery path. Nobody steps while
    // the room is staged either. Same gate wtTogglePause uses.
    if (partyHoldsEpisode()) return;
    const isSeries = target.media_type === "series" || target.media_type === "anime";
    if (!isSeries) {
      // Movies / non-episodic: there's no "previous episode" semantic,
      // but media-key Next still meaningfully advances through a queue
      // of planned items if the current movie is in it.
      if (direction === 1) {
        const rootId = target.series_id ?? target.id;
        if (rootId) await advanceToQueueNext(rootId);
      }
      return;
    }
    const seriesId = target.series_id ?? target.id;
    if (!seriesId) return;
    try {
      const detail = await getMetaDetailFallback(addons, target.media_type, seriesId);
      if (!detail) return;
      // BOTH DIRECTIONS UNFILTERED. Next used to honour the filler / recap
      // preference, which made a media key silently jump a run with no UI to
      // show what it passed and no code path to mark it, the same defect the
      // Next-Up card had. That preference now means "which button an
      // unattended countdown aims at", and a media key is a person pressing a
      // button, not an unattended countdown. Skipping a run is an explicit
      // action with its own button on the card.
      const candidate = direction === 1
        ? findNextEpisode(detail, target.id, Date.now(), "none")
        : findPreviousEpisode(detail, target.id);
      if (!candidate) {
        // Out of episodes in the current series. On Next, fall back to
        // the planned queue — if the user explicitly queued this series
        // alongside others, advance to the next entry's S01E01.
        // Previous stays a no-op (going backward through the queue
        // doesn't match a sensible media-key semantic — "Previous"
        // means "earlier in what I'm currently watching").
        if (direction === 1 && await advanceToQueueNext(seriesId)) return;
        window.dispatchEvent(new CustomEvent("aura:player-toast", {
          detail: { message: direction === 1 ? "No next episode" : "No previous episode" },
        }));
        return;
      }
      // The Next-Up card has picked this episode's stream already: take it
      // rather than ask every addon again (playStream re-reads one gone stale).
      // Not from an episode that embeds its streams: those urls live minutes.
      const ready = direction === 1 && nextUpInfo?.episode.id === candidate.id
        && !candidate.streams?.length && !nextUpInfo.episode.streams?.length
        ? nextUpInfo.stream
        : null;
      const stream = ready
        ?? await pickFirstStreamForEpisode(addons, target.media_type, candidate.id, candidate);
      if (!stream) {
        window.dispatchEvent(new CustomEvent("aura:player-toast", {
          detail: { message: "No streams found" },
        }));
        return;
      }
      const ep = candidate.title || `Episode ${candidate.episode ?? "?"}`;
      // The outgoing play is over: its 80 % row takes where it stopped,
      // before the new load zeroes the clock.
      settleAutoHistoryRow();
      await handlePlayStream(stream, {
        id:           candidate.id,
        series_id:    seriesId,
        media_type:   target.media_type,
        name:         target.name,
        episode:      ep,
        episode_title: candidate.title ?? undefined,
        season:        candidate.season ?? undefined,
        episode_num:   candidate.episode ?? undefined,
        // Same-series step, so the outgoing episode's scoring carries over
        // verbatim. Omitting it nulled activeScoringMeta and made the audio
        // scorer drop the "original" priority token, auto-selecting the dub
        // (see the matching re-nest in advanceToEpisode). The older comment
        // here claimed handlePlayStream falls back to addon stream metadata
        // for default-track selection; it does not, it just passes
        // `target.scoring` straight through.
        scoring: activeScoringMeta ?? {
          original_language:    target.original_language ?? null,
          production_countries: target.production_countries ?? [],
          genres:               target.genres ?? undefined,
          country:              null,
        },
      });
    } catch (err) {
      console.warn("[smtc] step episode failed:", err);
    }
  }, [addons, activeTarget, activeScoringMeta, handlePlayStream, advanceToQueueNext,
      nextUpInfo, wtFrameStep]);

  // ── In-player source switcher ──────────────────────────────────────────
  // Swap the stream SOURCE for the currently-playing item without leaving the
  // player. Opened from PlayerOverlay's MoreMenu via the
  // `aura:open-source-switcher` window event; fetches the alternative sources
  // for the active target, then re-invokes the canonical handlePlayStream with
  // forceStartSeconds = the live position (a swap-in-place).
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switcherStreams, setSwitcherStreams] = useState<StreamEntry[]>([]);
  const [switcherLoading, setSwitcherLoading] = useState(false);
  const [switcherResolvingKey, setSwitcherResolvingKey] = useState<string | null>(null);
  // Bumped on every open, so an answer that lands after a later open (or a
  // re-open of the same panel) is dropped instead of overwriting its list.
  const switcherSeqRef = useRef(0);

  useEffect(() => {
    const onOpen = () => {
      if (!activeTarget) return;
      const mt = (activeTarget.media_type ?? "").toLowerCase();
      if (!["movie", "series", "anime"].includes(mt)) return; // not live channels
      const seq = ++switcherSeqRef.current;
      setSwitcherOpen(true);
      setSwitcherLoading(true);
      setSwitcherResolvingKey(null);
      setSwitcherStreams([]);
      // Embedded per-video streams (Stremio parity) are listed FIRST, then the
      // fan-out minus any row they already show. The detail page and Next-Up
      // show them INSTEAD of the fan-out, but offering alternatives is this
      // panel's whole job, so it merges; with them first its top row is still
      // the one Next-Up would have picked.
      //
      // The two lookups settle independently and each republishes the merge.
      // Fan-out rows show the moment they land; embedded rows join on top
      // whenever the meta answers. The meta lookup must never hold rows back:
      // on a metaCache miss (usual for a movie, which nothing warms during
      // playback, and for a meta that embeds streams once its 3 minute life
      // is past) it walks the elected meta addons one at a time, each on a
      // 10 s timeout, for a list that is empty for nearly every title. But an
      // EMPTY fan-out is not a verdict while it is pending, since a meta addon
      // can embed streams for a title no stream addon covers: the spinner
      // then holds until the meta settles, so "No other sources available"
      // is never shown ahead of rows that are coming. It goes through
      // metaCache, the same walk Next-Up's resolver makes, so the two agree,
      // and metaCache keeps a meta that embeds streams for minutes only, so
      // these rows are no staler.
      //
      // `seq` drops an answer a later open superseded, and `videoId` one for
      // an episode that is no longer playing (a media-key Next moves
      // activeTarget with the panel open): picking such a row would play the
      // old episode's source under the new episode's id. The effect below
      // re-opens an open panel for the new episode, which bumps `seq`; when
      // it cannot (the new target is not switchable), the panel is emptied
      // and its spinner ended here rather than left running.
      const videoId = activeTarget.id;
      let own: StreamEntry[] = [];
      let rest: StreamEntry[] = [];
      let fanoutDone = false;
      let metaDone = false;
      const publish = () => {
        if (switcherSeqRef.current !== seq) return;
        if (activeTargetRef.current?.id !== videoId) {
          setSwitcherStreams([]);
          setSwitcherLoading(false);
          return;
        }
        // A fan-out row the embed already lists goes: same stream key, or the
        // same source (addon plus release filename, else title), since an
        // addon that also serves /stream can sign or unrestrict its url per
        // response, and the two copies of one source differ only there.
        const shown = new Set(own.map(streamKey));
        setSwitcherStreams([
          ...own,
          ...rest.filter((s) => !shown.has(streamKey(s)) && !own.some((e) => sameStreamSource(s, e))),
        ]);
        if (fanoutDone && (metaDone || rest.length > 0)) setSwitcherLoading(false);
      };
      // Same stream-addon scoping DetailView uses (respects the user's
      // streamAddonUrls setting; fetch_streams gates by capability anyway).
      const queryAddons = streamQueryAddons(addons);
      invoke<StreamFetchResult>("fetch_streams", {
        addons: queryAddons,
        mediaType: activeTarget.media_type,
        id: videoId,
      })
        .then((r) => { rest = Array.isArray(r) ? (r as StreamEntry[]) : (r?.streams ?? []); })
        .catch(() => { rest = []; })
        .finally(() => {
          fanoutDone = true;
          publish();
        });
      getMetaDetailFallback(addons, activeTarget.media_type, activeTarget.series_id ?? videoId)
        .then((d) => { own = d?.videos?.find((v) => v.id === videoId)?.streams ?? []; })
        .catch(() => {})
        .finally(() => {
          metaDone = true;
          publish();
        });
    };
    window.addEventListener("aura:open-source-switcher", onOpen);
    return () => window.removeEventListener("aura:open-source-switcher", onOpen);
  }, [activeTarget, addons]);

  // A panel left open while the episode changes (media-key Next, a party
  // leader's advance) re-runs its lookup for the new one instead of listing
  // the old episode's sources. Declared after the listener above, so the
  // event reaches the one bound to the new target. `switcherOpen` is read,
  // not a dep: opening the panel must not fire a second lookup.
  useEffect(() => {
    if (switcherOpen) window.dispatchEvent(new CustomEvent("aura:open-source-switcher"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTarget?.id]);

  const onPickSource = useCallback((stream: StreamEntry) => {
    if (!activeTarget) return;
    // Picking the already-playing row is a no-op (the UI disables it too) —
    // match on stable identity, not the volatile (debrid-re-resolved) url.
    if (sameStreamSource(stream, currentStream)) { setSwitcherOpen(false); return; }
    setSwitcherResolvingKey(streamKey(stream));
    // The live position wins; but if the user switched within the first
    // seconds (e.g. the original source failed to start), fall back to the
    // library's saved offset for the SAME video so the swap doesn't lose
    // the resume point. Mirrors handlePlayStream's same-episode rule.
    const seriesKey = activeTarget.series_id ?? activeTarget.id;
    const libRow = libraryRef.current.find((i) => i.id === seriesKey);
    const st = (libRow?.state ?? {}) as { timeOffset?: number; video_id?: string };
    const sameVideo = activeTarget.media_type === "movie"
      || st.video_id == null
      || st.video_id === activeTarget.id;
    const savedOffset = sameVideo && typeof st.timeOffset === "number" ? st.timeOffset : 0;
    // A swap plays the SAME content, so the live position is the right answer
    // - but only while it is genuinely ours. If the user swaps again while the
    // FIRST pick is still resolving (the switcher stays open until the
    // .finally), the seal is closed and `time` is 0, which would drop them
    // back to the library's last WRITTEN offset (debounced, 120 s warmup) or
    // to 00:00 on a swap that should be frame-accurate.
    //
    // The fallback is lastStartSecondsRef and NOT the newest position we
    // happen to have seen, because it is scoped to the CURRENT play by
    // construction: handlePlayStream stamps it with the offset every load is
    // issued with, and the paths that mean "start this again from the top"
    // (EOS Replay) null it deliberately. A position-shaped snapshot would
    // instead survive a start-over and resume the pre-restart playhead.
    const live = ownedTime() ?? lastStartSecondsRef.current ?? 0;
    // Not on the party's title: a host holding the room at 0:00 would carry
    // everyone to wherever they once stopped watching it alone.
    const startAt = live > 5 || isPartyPlaybackLive() ? live : Math.max(live, savedOffset);
    void handlePlayStream(stream, {
      id:            activeTarget.id,
      series_id:     activeTarget.series_id,
      media_type:    activeTarget.media_type,
      name:          activeTarget.name,
      episode:       activeTarget.episode,
      episode_title: activeTarget.episode_title,
      season:        activeTarget.season,
      episode_num:   activeTarget.episode_num,
      // Re-nest the anime-detection signals ActiveScrobbleTarget carries so the
      // swapped source keeps correct audio/sub default-track scoring.
      scoring: {
        original_language:    activeTarget.original_language ?? null,
        production_countries: activeTarget.production_countries ?? [],
        genres:               activeTarget.genres ?? undefined,
        country:              null,
      },
    }, { forceStartSeconds: startAt })
      .catch(() => {
        window.dispatchEvent(new CustomEvent("aura:player-toast", {
          detail: { message: "Couldn't switch source" },
        }));
      })
      .finally(() => {
        setSwitcherResolvingKey(null);
        setSwitcherOpen(false);
      });
  }, [activeTarget, currentStream, handlePlayStream, ownedTime]);

  // ── Casting (Chromecast + DLNA) ──
  // Device picker + session state live in useCastSession; opened via the
  // `aura:open-cast-menu` event from PlayerOverlay's MoreMenu. Local MPV
  // pauses while the TV plays and resumes at the device's last position
  // on stop. See src-tauri/src/cast/ + the 2026-06-09 casting spec.
  const castTitle = activeTarget
    ? activeTarget.media_type === "movie"
      ? activeTarget.name
      : `${activeTarget.name}${
          activeTarget.season != null && activeTarget.episode_num != null
            ? ` — S${String(activeTarget.season).padStart(2, "0")}E${String(activeTarget.episode_num).padStart(2, "0")}`
            : ""
        }`
    : null;
  const cast = useCastSession({
    streamUrl: activeStreamUrl,
    itemId: activeTarget?.id ?? null,
    title: castTitle,
    getCurrentTime: getPlaybackTime,
    paused,
    isHeld: wtStagedHold,
  });
  castSessionRef.current = cast;
  // The next-episode pre-scan's cast gate (declared above, before `cast`
  // exists). Connecting counts: cast_load already pulls the source.
  const castBusy = cast.activeDevice != null || cast.connectingId != null;
  useEffect(() => {
    prescanCastingRef.current = castBusy;
    setPrescanCasting(castBusy);
  }, [castBusy]);
  // A synced member's player ignored the room for the length of the cast, so it
  // is put back where the party is: when a connect fails, and once stopCasting
  // has resumed this player ("aura:cast-resumed"), which takes a TV that has
  // gone away up to half a minute.
  useEffect(() => {
    // Per pick: the next title can go to the TV without stopping the last cast.
    if (cast.connectingId != null) castTitleRef.current = wtTargetRef.current?.id ?? null;
    if (castBusy) return;
    if (castTitleRef.current == null) return;
    castTitleRef.current = null;
    const t = setTimeout(resyncToRoom, 500);
    return () => clearTimeout(t);
  }, [castBusy, cast.connectingId]);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const onResumed = () => { clearTimeout(t); t = setTimeout(resyncToRoom, 500); };
    window.addEventListener("aura:cast-resumed", onResumed);
    return () => { clearTimeout(t); window.removeEventListener("aura:cast-resumed", onResumed); };
  }, []);

  useEffect(() => {
    const p = listen<string>("smtc-event", ({ payload }) => {
      switch (payload) {
        case "play":
        case "pause":
        case "toggle":
          // Wrapped control, NOT the raw one: an OS media key is a user
          // transport action exactly like the on-screen button, so it has to
          // honour the party staging hold and the follower lockout, and it has
          // to broadcast the leader's play/pause to the room. Using the raw
          // control meant a leader pausing with a media key stopped locally
          // while every follower played on, with no control frame sent.
          wtTogglePause();
          break;
        case "stop":
          // No explicit stop binding; pause as the closest analogue.
          if (!paused) wtTogglePause();
          break;
        case "next":
          void stepEpisode(1);
          break;
        case "previous":
          void stepEpisode(-1);
          break;
      }
    });
    return () => { p.then((fn) => fn()); };
  }, [wtTogglePause, paused, stepEpisode]);

  // ── SMTC: push now-playing metadata when activeTarget / duration changes ──
  useEffect(() => {
    if (activeTarget && duration > 0) {
      invoke("smtc_set_metadata", {
        title:    activeTarget.name,
        artist:   activeTarget.episode ?? null,
        coverUrl: null,        // wired when detail-view feeds backdrop URL
        duration,
      }).catch(() => {});
    } else {
      invoke("smtc_clear").catch(() => {});
    }
  }, [activeTarget, duration]);

  // ── SMTC: push playback state on every pause / time change at low rate ──
  // Deduped to whole-second granularity: `time` ticks many times/sec, but the
  // OS media flyout only needs second resolution, so we skip redundant IPC
  // (this was firing an invoke per time-pos event — a chunk of the live-
  // playback UI lag, where the position is meaningless anyway).
  const lastSmtcRef = useRef<string>("");
  usePlaybackClock((position) => {
    if (!activeTarget) return;
    const payload = { playing: duration > 0, paused, position };
    const sig = `${payload.playing}|${payload.paused}|${payload.position}`;
    if (sig === lastSmtcRef.current) return;
    lastSmtcRef.current = sig;
    invoke("smtc_set_playback", payload).catch(() => {});
  }, [activeTarget, paused, duration], Math.round);

  // Wheel-to-volume lives in PlayerOverlay's own window wheel listener (it adds
  // the on-screen toast and honors VOLUME_MAX = 150). A duplicate handler used
  // to live here too and clamped to 100, so it fought the overlay's 150 ceiling
  // (wheel visually stuck at ~100 while the toast read up to 105) and
  // double-fired the set_volume IPC per tick. Removed; the overlay is the sole
  // wheel-to-volume path and is mounted whenever the player is active.

  // ── Library writeback — on pause + on activeTarget change, send the
  //     current timeOffset/duration to the Stremio cloud datastore so the
  //     "Continue Watching" row picks it up next session. Debounced so a
  //     rapid play/pause sequence doesn't flood the API.
  const lastWrittenTime = useRef<number>(-1);
  const writebackTarget = useRef<ActiveScrobbleTarget | null>(null);
  const writebackTimer  = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playbackRef     = useRef({ time: 0, duration: 0 });
  /** Last position seen while a file was GENUINELY loaded, stamped with the
   *  target it belonged to.
   *
   *  handlePlayStream calls notifyNewLoad() (which zeroes time, duration and
   *  watchedElapsedRef) hundreds of lines BEFORE setActiveTarget, with an
   *  awaited resolve_stream + load_video in between, so they land in different
   *  commits. By the time the activeTarget-change cleanup flushes the OUTGOING
   *  target, the live refs already describe the INCOMING load and every gate in
   *  flushProgress rejects: watch 35 minutes, switch source, and those 35
   *  minutes were never written.
   *
   *  Two guards, both load-bearing:
   *    - only updated while a file is really loaded (duration > 0 AND time > 0),
   *      so a fresh-load reset or a stop_video reporting time 0 cannot poison
   *      it with zeroes.
   *    - stamped with the target id, so a snapshot left over from a PREVIOUS
   *      title can never be written into a different title's record. Without
   *      it: play A for 35 min, exit, open B, B never produces a duration
   *      (dead source), exit, and A's 35 minutes land on B's cloud record. */
  const lastLoadedRef   = useRef<{
    time: number; duration: number; watched: number; targetId: string | null;
  }>({ time: 0, duration: 0, watched: 0, targetId: null });
  usePlaybackClock((time) => {
    playbackRef.current = { time, duration };
    // Never stamp a position the demuxer cannot actually hold. `flushProgress`
    // exempts this snapshot from its truncation guard on the grounds that it
    // is "frozen from before the break by construction" - that is only true if
    // the producer stops refreshing it. Without this the activeTarget-change
    // cleanup writes timeOffset ~= duration straight to the cloud library on
    // exit or on the recovery reload, overwriting the viewer's real resume
    // position with the full runtime. Positions still inside the frozen cached
    // range are genuine and keep updating; only the keep-open
    // `seek_to_last_frame()` value past `cacheEnd` is rejected.
    const cachedEnd = cacheEndRef.current;
    const positionHonest =
      !streamTruncatedRef.current ||
      (cachedEnd != null && time <= cachedEnd + 1);
    if (duration > 0 && time > 0 && positionHonest) {
      lastLoadedRef.current = {
        time,
        duration,
        watched:  watchedElapsedRef.current,
        // activeTargetRef is a render-time mirror, so this is the committed
        // target for the file these ticks belong to.
        targetId: activeTargetRef.current?.id ?? null,
      };
    }
  }, [duration, watchedElapsedRef]);
  /** Episode id whose History row was already written by the 80 %
   *  auto-complete path (onAdvance) for the CURRENT play. Lets
   *  handleExitPlayback skip its duplicate append (addHistoryEntry
   *  dedups only on exact id+played_at, and the two paths fire at
   *  different timestamps). Released when another episode loads (the
   *  effect below), so a re-watch in the same session still logs a fresh
   *  row; a source switch or a retry of the same episode keeps it. */
  const autoHistoryWrittenId = useRef<string | null>(null);
  /** The `played_at` of the row the 80 % path wrote for this play. That row
   *  holds the playhead at 80 %; the exit and Play-next paths raise its
   *  `watched_seconds` to where the play really stopped (Stats' "Watched to
   *  the end" reads it), instead of leaving every such row at 80 %. */
  const autoHistoryPlayedAt = useRef<string | null>(null);
  // Another episode loading ends the play those two name: a later replay
  // (Next then Previous) must neither be suppressed nor raise the earlier
  // play's row with its own stop point.
  /** Settle the play the 80 % path logged: raise its row to the playhead
   *  (still this play's) and release the guard. For every path that ends a
   *  play without handleExitPlayback or Play next (media-key Next / Previous,
   *  the queue hop, an end-screen Replay). Hoisted: the callbacks above call it. */
  function settleAutoHistoryRow(): void {
    const id = activeTargetRef.current?.id ?? null;
    if (id && autoHistoryWrittenId.current === id && autoHistoryPlayedAt.current && !streamTruncatedRef.current) {
      raiseHistoryWatched(id, autoHistoryPlayedAt.current, wtTimeRef.current, durationLiveRef.current);
    }
    autoHistoryWrittenId.current = null;
    autoHistoryPlayedAt.current = null;
  }
  // A play that ends with no exit (a Watch Party Join drops the target) still
  // settles its row first: the playhead is still this play's.
  const activeTargetId = activeTarget?.id ?? null;
  useEffect(() => {
    const written = autoHistoryWrittenId.current;
    if (written == null || written === activeTargetId) return;
    if (activeTargetId == null && autoHistoryPlayedAt.current && !streamTruncatedRef.current) {
      raiseHistoryWatched(written, autoHistoryPlayedAt.current, wtTimeRef.current, durationLiveRef.current);
    }
    autoHistoryWrittenId.current = null;
    autoHistoryPlayedAt.current = null;
  }, [activeTargetId]);

  /** Stable, sync writer used in cleanup/pause paths so we don't capture stale
   *  state from old renders. Calls library_put best-effort.
   *
   *  Warmup gate: don't write progress until the user has watched
   *  `PROGRESS_WARMUP_S`. The previous 30 s threshold meant any wrong-stream
   *  preview that lasted half a minute landed in CW with a yellow in-progress
   *  badge — out of parity with auto-mark-watched, which requires 80 % +
   *  ≥300 s of elapsed playback. 120 s here matches the `scrobble_start`
   *  warmup (`useScrobble.ts::START_WARMUP_S_DEFAULT`), so both auto-mark
   *  surfaces fire only after the user is demonstrably committed to the
   *  stream rather than evaluating it.
   */
  const PROGRESS_WARMUP_S = 120;
  // Continue-Watching is only written after this much GENUINE forward playback
  // (2 minutes). watchedElapsedRef excludes seeks (only sub-cap forward deltas
  // count), so scrubbing / skipping around — including a watch-together sync
  // seek that lands a follower mid-show — never adds a title to Continue
  // Watching without real viewing. The `time` (playhead) gate above stays so
  // the saved resume position is still meaningful.
  const MEANINGFUL_WATCH_S = 120;
  const flushProgress = useCallback(
    (
      sess: UserSession | null,
      target: ActiveScrobbleTarget | null,
      /** Optional frozen position to write INSTEAD of live state. Passed only
       *  by the activeTarget-change cleanup, whose live state already belongs
       *  to the incoming load (see lastLoadedRef). Every other call site is
       *  flushing a file that is still loaded, so it reads live state. */
      snap?: { time: number; duration: number; watched: number },
    ) => {
      const { time, duration } = snap ?? playbackRef.current;
      const watched = snap ? snap.watched : watchedElapsedRef.current;
      if (!sess?.auth_key || !target || duration <= 0) return;
      // A truncated stream's playhead is not a playhead. mpv's keep-open
      // `seek_to_last_frame()` reports `duration`, and both gates below
      // (`time >= 120`, `watched >= 120`) pass trivially on a long episode, so
      // without this the resume position and Continue Watching would be
      // rewritten to the END of an episode the viewer was minutes into. The
      // snapshot path is exempt: it carries a position frozen from before the
      // break by construction. Defence in depth - with the EOS suppression in
      // place the auto-pause that schedules this flush no longer happens.
      if (!snap && streamTruncatedRef.current) {
        console.warn("[library] skipping progress write: stream truncated, playhead is unreliable");
        return;
      }
      // Live TV / trailers: no Continue-Watching / progress write — an `iptv:`
      // or `trailer:` target has no library record and no meaningful resume
      // position (writing one would create a garbage Stremio library entry).
      if (
        target.media_type === "tv" ||
        target.id.startsWith("iptv:") ||
        target.id.startsWith("trailer:")
      ) return;
      if (time < PROGRESS_WARMUP_S) return;
      // Require real watching, not just a playhead parked past the warmup by a
      // seek / party sync. Fixes "skipping around added a show to CW".
      if (watched < MEANINGFUL_WATCH_S) return;
      // Skip if we already wrote this exact second — prevents duplicate writes
      // when pause and unmount fire close together.
      if (Math.abs(time - lastWrittenTime.current) < 1) return;
      lastWrittenTime.current = time;
      // libraryRef (not the `library` state) so this callback stays stable:
      // taking a `library` dep would recreate it on every optimistic patch
      // below, which re-runs the pause-debounce effect on a loop.
      libraryWriteProgress(sess.auth_key, target, libraryRef.current, time, duration)
        .then(() => {
          // Optimistically patch the in-memory library so the resume prompt and
          // Continue Watching see this position WITHOUT a refetch. The only
          // refetch paths are the `aura:library-changed` event and a window
          // `focus` handler, and a single-window desktop app never blurs
          // between play, exit and play again: without this the next resume
          // prompt reads a record that predates the whole session, and a
          // first-time movie (no row at all) never offers Resume.
          //
          // SECONDS here, deliberately. `library` holds normalizeLibrary's
          // output, whose canonical unit is seconds, and the resume prompt
          // reads it as seconds. libraryWriteProgress writes MILLISECONDS to
          // the cloud (Stremio's protocol unit) and the read side converts.
          const recordId  = target.series_id ?? target.id;
          const isEpisode = target.series_id != null && target.series_id !== target.id;
          const stamp     = new Date().toISOString();
          // A position written after a Reset Progress / CW clear supersedes
          // that clear: drop the id from the post-clear overlay, or the next
          // loadLibrary inside its 5-minute window re-zeroes this new position.
          recentlyCleared.current.delete(recordId);
          setLibrary((prev) => {
            const idx = prev.findIndex((i) => i.id === recordId);
            if (idx < 0) {
              // Mirror of the auto-tracked row the server just created.
              // `temp: true` matches libraryWriteProgress and keeps it out of
              // the Library grid and the notifications scanner (both skip
              // temp), while Continue Watching (timeOffset > 0) picks it up.
              const row: LibraryItem = {
                id:         recordId,
                media_type: target.media_type,
                name:       target.name,
                poster:     null,
                background: null,
                logo:       target.logo ?? null,
                year:       null,
                removed:    false,
                temp:       true,
                ctime:      stamp,
                mtime:      stamp,
                state: {
                  timeOffset: time,
                  duration,
                  ...(isEpisode ? { video_id: target.id } : {}),
                },
              };
              return [row, ...prev];
            }
            const curr = prev[idx];
            const out  = prev.slice();
            out[idx] = {
              ...curr,
              mtime: stamp,
              state: {
                ...curr.state,
                timeOffset: time,
                duration,
                ...(isEpisode ? { video_id: target.id } : {}),
              },
            };
            return out;
          });
          // Suppress the focus refetch for 5 minutes. Stremio's datastore is
          // eventually consistent on `_mtime`, so a pull right after our write
          // round-trips the OLD state back over the patch above (same reason
          // libraryClearProgress deliberately skips aura:library-changed).
          window.dispatchEvent(new CustomEvent("aura:library-write"));
        })
        .catch((err) => {
          // Never silent: this was the only library_put caller that swallowed
          // everything, including SESSION_EXPIRED, so an expired key meant every
          // resume position for the rest of the session was lost with no trace
          // to grep. Deliberately does NOT call handleSessionExpired: that would
          // log the user out from a background playback timer, mid-episode.
          console.warn(
            `[library] progress write FAILED id=${target.series_id ?? target.id} err=${String(err)}`,
          );
        });
    },
    // Intentionally empty: reads `library` through libraryRef so the callback
    // identity is stable, which keeps the optimistic setLibrary above from
    // re-creating it and re-running the pause-debounce effect in a loop.
    [],
  );

  // Track the latest active target in a ref so unmount cleanup can flush even
  // though the cleanup callback can't easily depend on activeTarget.
  useEffect(() => { writebackTarget.current = activeTarget; }, [activeTarget]);

  // Pause → write (debounced 800 ms so seeking-then-pausing settles first).
  useEffect(() => {
    if (!paused) return;
    if (!session || !activeTarget) return;
    if (writebackTimer.current) clearTimeout(writebackTimer.current);
    writebackTimer.current = setTimeout(() => flushProgress(session, activeTarget), 800);
    return () => { if (writebackTimer.current) clearTimeout(writebackTimer.current); };
  }, [paused, session, activeTarget, flushProgress]);

  // Active target changed (or cleared) → flush the *previous* target's progress.
  useEffect(() => {
    return () => {
      // Flush the OUTGOING target from the frozen snapshot, not live state: on
      // an in-player advance or source switch the live refs already belong to
      // the incoming load (see lastLoadedRef). Only honour the snapshot when it
      // was captured for THIS target, so a snapshot left over from a previous
      // title can never be written into this one's record.
      const outgoing = writebackTarget.current;
      const snap     = lastLoadedRef.current;
      const useSnap  = outgoing != null && snap.targetId === outgoing.id && snap.duration > 0;
      flushProgress(session, outgoing, useSnap ? snap : undefined);
      // Reset the dedup guard for the NEXT target. `flushProgress` skips a
      // write when `time` is within 1 s of `lastWrittenTime` (to coalesce a
      // pause-write and an unmount-write on the same second). Left un-reset
      // across an episode boundary, that guard instead compares the new
      // episode's playhead against the *previous* episode's last write —
      // and when two back-to-back episodes end at a similar playhead
      // (routine in anime binges) it wrongly suppresses the new episode's
      // flush, freezing `state.video_id` on an earlier episode. That stale
      // video_id is what surfaces in Continue Watching as a prior episode
      // stuck "in progress". The -1 sentinel makes the next target's first
      // flush always pass.
      lastWrittenTime.current = -1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTarget]);

  // App unload — best-effort sync flush. Tauri's webview closes don't
  // guarantee `beforeunload`, but we try.
  useEffect(() => {
    const onUnload = () => flushProgress(session, writebackTarget.current);
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [session, flushProgress]);

  // ── Reload checkpoint ────────────────────────────────────────────────
  // The unload flush above is an async IPC that a reload can cut off, and a
  // reload during playback now ends playback outright (the Rust page-load
  // hook), so a lost flush lost the resume position of whatever was playing.
  // While something plays, the honest position (lastLoadedRef, the snapshot
  // the flush itself trusts) is noted in sessionStorage every 10 s and again,
  // synchronously, on unload. sessionStorage survives a reload but not an app
  // close, so only a reload ever sees it. After the reload, once the library
  // has loaded, the note is replayed once through flushProgress, for the same
  // account, within 30 minutes, and only when the library record is not newer
  // than the note and does not already hold that position.
  const PROGRESS_CHECKPOINT_KEY = "aura:progress-checkpoint";
  useEffect(() => {
    if (!session?.auth_key || !activeTarget) return;
    const scope = session.auth_key.slice(0, 12);
    const note = () => {
      const target = writebackTarget.current;
      const snap = lastLoadedRef.current;
      if (!target || snap.targetId !== target.id || snap.duration <= 0) return;
      if (
        target.media_type === "tv" ||
        target.id.startsWith("iptv:") ||
        target.id.startsWith("trailer:")
      ) return;
      if (snap.time < PROGRESS_WARMUP_S || snap.watched < MEANINGFUL_WATCH_S) return;
      try {
        sessionStorage.setItem(PROGRESS_CHECKPOINT_KEY, JSON.stringify({
          scope, target, time: snap.time, duration: snap.duration, watched: snap.watched, at: Date.now(),
        }));
      } catch { /* quota or disabled storage: the unload flush is still tried */ }
    };
    const timer = window.setInterval(note, 10_000);
    window.addEventListener("beforeunload", note);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("beforeunload", note);
    };
  }, [session, activeTarget]);

  const checkpointReplayedRef = useRef(false);
  useEffect(() => {
    if (checkpointReplayedRef.current || !libraryLoaded || !session?.auth_key) return;
    checkpointReplayedRef.current = true;
    let cp: {
      scope?: string; target?: ActiveScrobbleTarget; time?: number;
      duration?: number; watched?: number; at?: number;
    } | null = null;
    try {
      const raw = sessionStorage.getItem(PROGRESS_CHECKPOINT_KEY);
      sessionStorage.removeItem(PROGRESS_CHECKPOINT_KEY);
      cp = raw ? JSON.parse(raw) : null;
    } catch { return; }
    if (!cp || cp.scope !== session.auth_key.slice(0, 12)) return;
    const { target, time, duration, at } = cp;
    if (!target?.id || typeof time !== "number" || typeof duration !== "number" || typeof at !== "number") return;
    if (!(duration > 0) || !(time > 0) || Date.now() - at > 30 * 60_000) return;
    const record = libraryRef.current.find((i) => i.id === (target.series_id ?? target.id));
    if (record?.mtime && Date.parse(record.mtime) >= at) return;
    const offset = record?.state?.timeOffset;
    const sameVideo = !target.series_id || target.series_id === target.id
      || record?.state?.video_id === target.id;
    if (typeof offset === "number" && Math.abs(offset - time) < 2 && sameVideo) return;
    console.info(`[library] replaying the progress a reload interrupted id=${target.series_id ?? target.id}`);
    flushProgress(session, target, {
      time, duration, watched: typeof cp.watched === "number" ? cp.watched : MEANINGFUL_WATCH_S,
    });
  }, [libraryLoaded, session, flushProgress]);

  // ── Exit playback ────────────────────────────────────────────────────
  // Flushes progress, stops MPV, clears the active target. Triggered by the
  // PlayerOverlay's "Exit playback" button (and keybinding if configured).
  // Bumped by any caller that sets its own episode hint while an exit is in
  // flight (the EOS Episodes panel). The exit's trailing "just played" hint
  // lands after two awaits, in the same batch as setActiveTarget(null), so it
  // would otherwise overwrite the clicked episode before DetailView mounts.
  const episodeHintSeqRef = useRef(0);
  const handleExitPlayback = useCallback(async () => {
    const hintSeq = episodeHintSeqRef.current;
    // Read through refs rather than closed over: `time` and `duration` change
    // ~30x/sec during playback, and as deps they re-created this callback on
    // every tick, which re-subscribed the app-wide Escape listener and every
    // callback built on this one at the same rate. Each ref mirrors the latest
    // render, which is what the re-created closure used to hold.
    const time = wtTimeRef.current;
    const duration = durationLiveRef.current;
    const library = libraryRef.current;
    const selectedMeta = selectedMetaRef.current;
    playRequestRef.current += 1;
    // A link re-read in flight stands down with the play (above), so its
    // pending row clears now rather than when the fetch returns.
    clearLinkRefresh();
    liveSkipStampRef.current = null;
    autoAdvanceStreakRef.current = 0; // fresh start: reset the still-watching streak (#5)
    // Stop the skip detector with the playback: retire this load's skip chain
    // (its token) so nothing it still has in flight stamps, and cancel the
    // detect so its ffmpeg passes stop reading the stream.
    skipChainSeqRef.current += 1;
    setSkipRescan(null);
    resetSkipMatch();
    setDetectedMediaEnd(null);
    void invoke("skip_detect", { action: { op: "cancel" } }).catch(() => {});

    flushProgress(session, writebackTarget.current);
    // Capture which episode the user just played BEFORE we clear
    // activeTarget. If this was an episode of a series/anime, DetailView
    // will scroll to it on its next mount (handled below via the
    // `lastPlayedEpisodeId` state).
    const playedEpisodeId = activeTarget?.id ?? null;
    const isSeriesEpisode = activeTarget?.series_id != null && activeTarget.series_id !== activeTarget.id;

    // ── History append ──
    // Append a History entry when the user actually watched content —
    // either crossed the 85 % threshold OR played 5+ minutes. The
    // `meaningful*` gate is sufficient on its own: a user who only
    // briefly previewed and bailed never crosses either bar, while
    // a real session (binge / completion) lands above one.
    //
    // We deliberately DO NOT skip on `isManuallyWatched(...)` any more.
    // The auto-advance flow (useScrobble's 90 % autocomplete →
    // `aura:auto-advance-watched` → advanceWatchedAfter) marks the
    // current episode "watched" BEFORE the user closes the player —
    // which used to cause this branch to skip every legitimately-
    // finished episode. Right-click "Mark as Watched" on a poster
    // happens OUTSIDE the player overlay, so handleExitPlayback
    // doesn't run for those flips at all and the gate isn't needed.
    if (activeTarget && playedEpisodeId && !isLivePlayback && !isTrailerPlayback) {
      const watched = time;
      const dur     = duration;
      // Same truncation rule as the auto-advance history append above: the
      // reported playhead is `duration` on a dropped stream, so every ratio
      // gate in this block would pass on an unfinished episode.
      const posTrusted = !streamTruncatedRef.current;
      // Both conditions must hold: at least 80 % progress AND at least
      // 5 minutes of fresh playback. The previous OR was over-eager
      // — a 5-minute drive-by on a 2-hour movie (or any 80 %+ resume
      // glance regardless of fresh-content) appended a history entry.
      // AND requires both engagement AND substantive progress, which
      // matches the user's expectation of "I actually watched this."
      const meaningfulRatio = dur > 0 && watched / dur >= 0.80 && posTrusted;
      // Real summed forward-progress, NOT the raw playhead — seeking to
      // the end leaves watchedElapsedRef at ~0 so a skip-to-end episode
      // is correctly excluded from History.
      const meaningfulTime  = watchedElapsedRef.current >= 5 * 60;
      const seriesId = activeTarget.series_id ?? activeTarget.id;
      // Skip if the 80 %-autocomplete path (onAdvance) already wrote a
      // History row for THIS play — addHistoryEntry only dedups exact
      // id+played_at and the two fire at different timestamps, so without
      // this guard every normally-watched episode would double-log.
      if (meaningfulRatio && meaningfulTime && autoHistoryWrittenId.current !== playedEpisodeId) {
        // Episode info for series. Prefer the VideoEntry-authoritative
        // `activeTarget.season` / `activeTarget.episode_num` — those
        // are set by App.tsx from the clicked video's metadata and are
        // correct regardless of id shape. Falls back to id-string
        // parsing (`tt12345:1:5` → S01E05) only for tt-prefixed ids
        // where the trailing segments are guaranteed to be S/E. After
        // AIOMetadata's IMDb-anime patch, non-tt ids (`kitsu:46474:5`)
        // have a provider id in the middle slot that would otherwise
        // get mis-parsed as season=46474.
        let season: number | null = activeTarget.season ?? null;
        let episode: number | null = activeTarget.episode_num ?? null;
        if (isSeriesEpisode && playedEpisodeId
            && (season == null || episode == null)
            && playedEpisodeId.startsWith("tt")) {
          const parts = playedEpisodeId.split(":");
          if (parts.length >= 3) {
            const s = Number(parts[parts.length - 2]);
            const e = Number(parts[parts.length - 1]);
            if (season == null && Number.isFinite(s)) season = s;
            if (episode == null && Number.isFinite(e)) episode = e;
          }
        }
        const libRecord = library.find((i) => i.id === seriesId) ?? null;
        addHistoryEntry({
          id:            playedEpisodeId,
          parent_id:     isSeriesEpisode ? seriesId : undefined,
          name:          activeTarget.name,
          media_type:    activeTarget.media_type,
          poster:        libRecord?.poster ?? selectedMeta?.poster ?? null,
          background:    libRecord?.background ?? selectedMeta?.background ?? null,
          season,
          episode,
          episode_title: activeTarget.episode_title ?? null,
          played_at:     new Date().toISOString(),
          duration:      dur || undefined,
          watched_seconds: watched,
          // Not a pick's pair (see the 80 % path's write).
          anilist_id:      activeTarget.anilist_from_pick ? null : activeTarget.anilist_id ?? null,
          anilist_episode: activeTarget.anilist_from_pick ? null : activeTarget.anilist_episode ?? null,
        });
      } else if (playedEpisodeId && autoHistoryWrittenId.current === playedEpisodeId
          && autoHistoryPlayedAt.current && posTrusted) {
        // The 80 % path logged this play at 80 %: record where it stopped.
        raiseHistoryWatched(playedEpisodeId, autoHistoryPlayedAt.current, watched, dur);
      }
      // Reset the per-play guard now the History decision for this play
      // is done, so a later re-watch of the same episode in this session
      // logs a fresh row (addHistoryEntry keys on id+played_at).
      autoHistoryWrittenId.current = null;
      autoHistoryPlayedAt.current = null;
    }

    // ── Auto-remove-watched hook (the just-finished title) ──
    // Fired AFTER flushProgress above so the removeAll tombstone (deferred in
    // the auto-remove effect) out-mtimes the final progress write and can't be
    // resurrected by Stremio's last-writer-wins merge. Movies count at >=90%
    // (or a manual mark); series count only once advanceWatchedAfter has flipped
    // the root "watched" flag (all aired watched, nothing upcoming, so an
    // ongoing show is never removed). It fires ONLY on a not-watched to watched
    // TRANSITION this session (via watchedAtStartRef), so replaying a title the
    // user chose to keep is never re-removed. The effect re-verifies + gates on
    // the toggle, so dispatching a hair eagerly here is harmless.
    if (activeTarget && !isLivePlayback && !isTrailerPlayback) {
      const settings = loadAuraSettings();
      const rootId = activeTarget.series_id ?? activeTarget.id;
      const mt = (activeTarget.media_type ?? "").toLowerCase();
      const isSeriesLike = mt === "series" || mt === "anime";
      let shouldRemove = false;
      if (isSeriesLike) {
        // Series carry a PERSISTENT completion flag (advanceWatchedAfter sets it
        // only when every aired episode is watched and nothing is upcoming), so
        // removal fires on the not-watched to watched TRANSITION this session:
        // replaying an episode of an already-completed series (flag set at
        // play-start) is not a transition, so it's never re-removed.
        if (settings.libraryAutoRemoveWatchedSeries && getManualWatchedState(rootId) === "watched") {
          const snap = watchedAtStartRef.current;
          const wasWatched = snap && snap.id === rootId ? snap.wasWatched : false;
          shouldRemove = !wasWatched;
        }
      } else {
        // Movies have no persistent completion flag, so a ratio-based "was it
        // watched at start" proxy is unreliable (a peek / another client can
        // park the offset at >=90% without a real watch). Instead remove on a
        // GENUINE completion THIS session: watched most of the runtime forward
        // AND reached the end. watchedElapsedRef sums positive playback deltas
        // and ignores seeks (per-play, reset on load), so seeking to ~95% to
        // peek can't fake a finish, and a movie already parked at >=90% is still
        // removed once genuinely finished. A manual "watched" mark is explicit
        // intent. A full genuine rewatch legitimately removes it again.
        if (settings.libraryAutoRemoveWatchedMovies) {
          // Both halves of this are RATIOS of duration, so a 30 s debrid error
          // clip clears them by simply running out (0.7 * 30 s is 21 s). The
          // absolute floor is what stops a failed resolve auto-removing a film
          // from the library as "finished". See MIN_PLAUSIBLE_TITLE_S.
          const genuineFinish =
            !isImplausiblyShortStream(duration) &&
            !streamTruncatedRef.current &&
            duration > 0 && time / duration >= 0.9 && watchedElapsedRef.current >= 0.7 * duration;
          shouldRemove = genuineFinish || getManualWatchedState(rootId) === "watched";
        }
      }
      if (shouldRemove) {
        window.dispatchEvent(new CustomEvent("aura:library-autoremove-check", { detail: { id: rootId } }));
      }
      watchedAtStartRef.current = null;
    }
    // Always exit fullscreen on exit-playback — fullscreen is a
    // player-scoped concept; once the player is gone the rest of the
    // app shouldn't stay covering the monitor. Use the native Win32
    // path so the saved pre-fullscreen window bounds get restored.
    try {
      await invoke("set_native_fullscreen", { enabled: false });
    } catch {}
    setIsFullscreen(false);
    try {
      await invoke("stop_video");
    } catch {
      // Best-effort — even if MPV's stop fails the UI clears below.
    }
    setActiveTarget(null);
    setActiveStreamUrl(null);
    setCurrentStream(null);
    setActiveExternalSubs([]);
    // Re-arm the fetch memo alongside the list it guards. Leaving it stamped
    // while the list is cleared meant replaying the SAME title later in the
    // session hit the same-key early-return, so the subtitle menu stayed
    // permanently empty of addon tracks until restart. Clearing it also
    // retires the session, so an answer still in flight is dropped.
    subsFetchedFor.current = null;
    setActiveScoringMeta(null);
    // EOS Spotlight: ensure the end screen is torn down the instant the
    // player exits, independent of the activeTarget-reset effect's
    // ordering (the Spotlight's own Exit button routes here).
    setEosActive(false);
    if (isSeriesEpisode && playedEpisodeId && episodeHintSeqRef.current === hintSeq) {
      // DetailView reads this once on mount, opens the episode panel,
      // selects the right season, and scrolls the matching row to the
      // top of the list (or highlights it if the list can't scroll
      // further). It then fires the consume callback so the next
      // unrelated DetailView open doesn't inherit the hint.
      setLastPlayedEpisodeId(playedEpisodeId);
    }
  }, [session, flushProgress, activeTarget, isLivePlayback, isTrailerPlayback]);
  wtExitPlaybackRef.current = handleExitPlayback;

  // ── Live / VOD auto-retry + truncated-stream recovery (src/app/useStreamRecovery.ts) ──
  const { liveReconnecting, vodReconnecting, breakWasTruncation } = useStreamRecovery({
    activeScoringMeta, activeStreamUrl, activeTarget, activeTargetRef, addons, currentStream,
    firstFrameSeen, handlePlayStream, isLivePlayback, isPlayerActive, isTrailerPlayback,
    lastAudioUrlRef, lastHdrHintRef, lastProxyUrlRef, lastStartSecondsRef, notifyNewLoad, ownedTime,
    setStreamBroken, streamBroken, streamTruncatedRef, truncatedRunout, undecodableRef,
  });

  // ── EOS Spotlight action handlers ───────────────────────────────────
  // Defined here (not next to the resolution effect above) because they
  // depend on `handleExitPlayback`, which is block-scoped just above.

  // Spotlight / END-CARD "Replay" — reload the CURRENT stream from 0
  // (mirrors the recovery modal's Reload, minus the resume offset).
  // Clearing eosActive tears the screen down; notifyNewLoad re-arms the
  // load-state UI so the buffering overlay shows through the re-buffer.
  const onEosReplay = useCallback(async () => {
    if (wtFollowerLocked()) { showPartyToast("The host controls playback"); return; }
    if (!activeStreamUrl) { setEosActive(false); handleExitPlayback(); return; }
    setEosActive(false);
    // Drop the Next-Up card along with the end screen. activeTarget.id does not
    // change on a replay, so nextUpVisible would otherwise stay true and the
    // card would re-mount at t=0 of the replay with a freshly armed countdown,
    // yanking the user into the next episode seconds after they asked to watch
    // this one again. The normal ED / lead-time trigger re-arms it legitimately
    // when the replay reaches its own end.
    setNextUpVisible(false);
    // A replay is a fresh watch of the same file. `activeTarget.id` does not
    // change, so the per-episode reset effect never runs and a refusal from the
    // first pass would otherwise disable auto-advance for the whole replay too.
    setAutoAdvanceCancelled(false);
    autoAdvanceStreakRef.current = 0;
    // The first play is over: its 80 % row takes where it stopped, and the
    // replay is a play of its own (its own row, never a raise of this one).
    settleAutoHistoryRow();
    notifyNewLoad();
    // A replay is issued from 0, so clear the "offset this load was issued
    // with" fallback that the auto-retry and the recovery modal's Reload read.
    // Left holding the previous pass's resume offset, a replay that dies before
    // producing a frame gets retried at 01:20:00 of a film the user just asked
    // to watch again from the top, landing them back on the end card.
    lastStartSecondsRef.current = null;
    // In-place reload: activeTarget.id and activeStreamUrl are both unchanged,
    // so PlayerOverlay's per-file one-shots need an explicit re-arm signal.
    window.dispatchEvent(new Event("aura:player-reloaded"));
    try {
      await invoke("load_video", {
        path: activeStreamUrl,
        startSeconds: null,
        contentHdrHint: lastHdrHintRef.current,
        httpProxy: lastProxyUrlRef.current,
        // Per-file, like http-proxy: omitting it clears mpv's `audio-files`,
        // so replaying a 1080p+ trailer would come back silent.
        audioUrl: lastAudioUrlRef.current,
      });
    } catch (e) {
      console.error("[eos] replay failed", e);
    }
  }, [activeStreamUrl, handleExitPlayback, notifyNewLoad, wtFollowerLocked]);

  // "Play Next" reuses onNextUpPlay (carries this pass's History/
  // scrobble append + target build + handlePlayStream swap unchanged).
  // `auto` distinguishes the EOS auto-advance countdown (counts toward the
  // "Still watching?" gate, #5) from a manual click (resets the streak). The
  // streak also resets on exit (handleExitPlayback).
  const autoAdvanceStreakRef = useRef(0);
  /** "The user has EXPLICITLY refused an auto-advance for this episode." Owned
   *  here, not by the cards, because there are TWO surfaces that arm the same
   *  countdown and the small NextUpCta is unmounted the moment the end-of-stream
   *  Spotlight takes over. A refusal latched inside the card died with it, and
   *  the Spotlight then counted down and advanced anyway.
   *
   *  Set only by an explicit dismiss, never by ambient activity: a mouse move
   *  cancels that card's countdown locally, but it is attention rather than a
   *  decision, and lifting it here would let one incidental jiggle during the
   *  credits disable auto-advance for the end card too. Cleared per episode
   *  alongside the other next-up state, and on an in-place replay. */
  const [autoAdvanceCancelled, setAutoAdvanceCancelled] = useState(false);
  const onEosPlayNext = useCallback((auto: boolean) => {
    // An advance already under way (see advancingRef) owns this press: a second
    // one would count the streak twice and, for a skip, write its marks again.
    if (advancingRef.current) return;
    autoAdvanceStreakRef.current = auto ? autoAdvanceStreakRef.current + 1 : 0;
    void onNextUpPlay();
  }, [onNextUpPlay]);

  // "Skip to canon" from the Spotlight — same streak bookkeeping as Play Next,
  // routes through onNextUpSkip (History append + swap unchanged).
  const onEosSkipToCanon = useCallback((auto: boolean) => {
    if (advancingRef.current) return;
    autoAdvanceStreakRef.current = auto ? autoAdvanceStreakRef.current + 1 : 0;
    void onNextUpSkip(auto);
  }, [onNextUpSkip]);

  const onEosExit = useCallback(() => {
    setEosActive(false);
    handleExitPlayback();
  }, [handleExitPlayback]);

  // Spotlight × / Escape — hide the end screen WITHOUT tearing playback
  // down (distinct from onEosExit's handleExitPlayback teardown). mpv is
  // idle/ended at EOF; the reverted DXGI flip model retains the last
  // decoded frame, so the user is left on the paused final frame. No
  // mpv pause/set_property here — flip-model retention handles the
  // visual (CLAUDE.md landmine #1: never mpv.command set_property).
  const onEosDismiss = useCallback(() => {
    // Dismissing the end screen must not hand the decision back to the small
    // Next-Up card. That card is a fresh mount when the Spotlight goes away, so
    // its "user cancelled the countdown" latch is empty and a countdown the
    // user already declined re-arms on the frozen final frame. Latch the
    // dismiss for this episode instead. Escape is the worst case: the keydown
    // lands before the card mounts, so no cancel listener would ever see it.
    if (activeTarget) nextUpDismissedFor.current = activeTarget.id;
    // Withdraws an advance still re-reading its stream, as the card's dismiss does.
    advancingRef.current = null;
    // The end screen comes back if they rewind and reach the end again: without
    // the countdown they just declined.
    setAutoAdvanceCancelled(true);
    // Dismissing the end card is someone being present, which is the only thing
    // the still-watching streak measures. Leaving it counting meant a viewer who
    // kept clicking through end cards still got told "Auto-play paused after a
    // few episodes" as though they had fallen asleep.
    autoAdvanceStreakRef.current = 0;
    setNextUpVisible(false);
    setEosActive(false);
  }, [activeTarget]);

  // EpisodePanel play path (Spotlight "Episodes" button + Phase 4 hover
  // edge). Same target shape as onNextUpPlay; routes through
  // handlePlayStream so the History/scrobble pass + reload-survival
  // invariant hold. Picking a DIFFERENT episode mid-stream is a user-
  // initiated jump (like DetailView's in-session switching), so we don't
  // duplicate the natural-finish History append here.
  const onEosPlayEpisode = useCallback((video: VideoEntry) => {
    if (!activeTarget) return;
    // No-op on the currently-playing episode.
    if (video.id === activeTarget.id) {
      setEosEpisodesOpen(false);
      return;
    }
    const seriesId = activeTarget.series_id ?? activeTarget.id;
    // Build (or reuse) the MetaPreview the DetailView will open against.
    const libRow = library.find((i) => i.id === seriesId) ?? null;
    const meta: MetaPreview = (selectedMeta && selectedMeta.id === seriesId)
      ? selectedMeta
      : {
          id:           seriesId,
          media_type:   activeTarget.media_type,
          name:         activeTarget.name,
          poster:       libRow?.poster ?? selectedMeta?.poster ?? null,
          background:   libRow?.background ?? selectedMeta?.background ?? null,
          fanart:       null,
          backdrop:     null,
          logo:         libRow?.logo ?? selectedMeta?.logo ?? null,
          release_info: libRow?.year ?? selectedMeta?.release_info ?? null,
          description:  null,
          imdb_rating:  null,
          genres:       [],
        };
    // Drop EOS surfaces synchronously so the panel disappears instantly.
    setEosEpisodesOpen(false);
    setEosActive(false);
    setNextUpInfo(null);
    // Tear down playback (history/scrobble append already handled by
    // handleExitPlayback + the 80% autocomplete from the prior pass).
    handleExitPlayback();
    // Anchor DetailView on this episode + force streams-mode initial panel
    // so the user lands directly in the streams picker for the chosen
    // episode (one click from Spotlight's EpisodePanel → playable). The
    // openInStreamsMode hint takes precedence in DetailView's panelMode
    // init; without it the user would land on the episodes-list view
    // and have to click the episode again to reach the streams panel.
    // The bump stops the exit above (still awaiting stop_video) from
    // replacing this hint with the episode that just finished.
    episodeHintSeqRef.current += 1;
    setLastPlayedEpisodeId(video.id);
    setIgnoreResumeOnNextOpen(false);
    setOpenInStreamsMode(true);
    setSelectedRect(null);
    setSelectedMeta(meta);
  }, [
    activeTarget, library, selectedMeta, handleExitPlayback,
  ]);

  /** Set by handleExitPlayback when the user just finished an episode of
   *  a series/anime; consumed by DetailView's mount effect to anchor the
   *  episode list on the just-played row. Cleared after consumption so
   *  re-opening detail views from elsewhere doesn't re-anchor. */
  const [lastPlayedEpisodeId, setLastPlayedEpisodeId] = useState<string | null>(null);
  const consumeLastPlayedEpisode = useCallback(() => setLastPlayedEpisodeId(null), []);
  // Notification deep-link ring: set ONLY by the notifications → open-meta path,
  // so a normal post-playback return (which also uses lastPlayedEpisodeId for
  // season select + scroll) does NOT get the selection ring.
  const [deepLinkEpisodeId, setDeepLinkEpisodeId] = useState<string | null>(null);
  const consumeDeepLinkEpisode = useCallback(() => setDeepLinkEpisodeId(null), []);

  // EOF auto-exit REMOVED (EOS Spotlight, 2026-05-19): the dead `eof`
  // carrier never fired (Rust never sets PlaybackState.eof). End-of-
  // stream is now detected via the `playback-end` reason="eof" branch /
  // near-end stale-heartbeat path, both of which dispatch
  // `aura:eos-detected`; the EOS Spotlight owns the end screen and
  // routes Exit through handleExitPlayback explicitly.

  // ── MPV transparent passthrough ───────────────────────────────────────
  // When a video is loaded, NO React content can paint opaque pixels in the
  // webview — the native MPV layer beneath has to win every pixel. We add
  // `.playing-video` as soon as `activeTarget` is set (i.e., the user
  // clicked a stream and we issued `load_video`), BEFORE MPV produces a
  // first frame. The CSS in App.css forces every theme's body / #root to
  // `background: transparent`. The body div in the JSX below is also
  // `display: none`-d via the `hidden` Tailwind class for belt-and-braces.

  // ── Fullscreen state (lifted from PlayerOverlay) ──
  // The TitleBar is part of the webview content; Tauri's setFullscreen only
  // resizes the OS window and won't hide it. We track fullscreen here and
  // unmount the TitleBar when active, so MPV truly covers the whole screen.
  //
  // OWNERSHIP NOTE: this state is owned by `handleFullscreen` (the F11
  // toggle path) and by the playback-exit cleanup (`handleExitPlayback`
  // sets it back to false). We do NOT reactively sync from
  // `win.isFullscreen()` on every resize: Aura drives fullscreen via the
  // Win32 path (`set_native_fullscreen` → `win32::enter_native_fullscreen`)
  // which Tauri's API doesn't know about, so `win.isFullscreen()` always
  // returns false. A previous version of this effect listened to
  // `onResized` and called setIsFullscreen(false) on every WM_SIZE — which
  // wiped out the optimistic `setIsFullscreen(true)` from `handleFullscreen`
  // mid-toggle, leaving the TitleBar visible AND making the user's next
  // F11 press call enter_native_fullscreen a SECOND time (overwriting
  // SAVED_BOUNDS / SAVED_WAS_MAXIMIZED with already-fullscreen state).
  // We still do the one-shot mount-time query so a fullscreen state set
  // by a previous run / restored-from-tray scenario is reflected.
  const [isFullscreen, setIsFullscreen] = useState(false);
  useEffect(() => {
    let mounted = true;
    import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      const win = getCurrentWindow();
      win.isFullscreen()
        .then((fs) => { if (mounted) setIsFullscreen(fs); })
        .catch(() => {});
    });
    return () => { mounted = false; };
  }, []);

  // ── App-wide Esc handler ──────────────────────────────────────────────
  // Acts as a "back" / "dismiss" key everywhere in the app. Priority,
  // top-down — first match wins:
  //   1. fullscreen player → exit fullscreen (PlayerOverlay's own ESC
  //      handler runs first and consumes; we only fall through here when
  //      the player is windowed)
  //   2. player active     → exit playback (returns to DetailView)
  //   3. detail view open  → close DetailView (back to catalog)
  //   4. catalog view open → back to Home
  //   5. login modal open  → close modal
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isFullscreen) return; // PlayerOverlay's own ESC handler owns this
      // EOS layers own Escape when visible — their own listeners dismiss themselves.
      // Top-layer-wins: EpisodePanel (z-10400) > Spotlight (z-10300) > playback exit.
      if (eosEpisodesOpen) return;
      if (eosActive) return;
      if (isPlayerActive) {
        e.stopPropagation();
        handleExitPlayback();
        return;
      }
      if (selectedMeta) {
        e.stopPropagation();
        closeDetail();
        return;
      }
      if (activeCatalog) {
        e.stopPropagation();
        setActiveCatalog(null);
        return;
      }
      if (showLogin) {
        e.stopPropagation();
        setShowLogin(false);
        return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    isFullscreen, isPlayerActive, selectedMeta, activeCatalog, showLogin,
    handleExitPlayback, closeDetail, eosActive, eosEpisodesOpen,
  ]);

  const toggleFullscreen = useCallback(async () => {
    // We bypass Tauri's `setFullscreen` and use a native Win32 path
    // (`set_native_fullscreen`) because Tauri's implementation on
    // borderless+transparent windows lands at work-area bounds, leaving
    // a strip of taskbar reserved area uncovered. The Rust command moves
    // the parent window to the FULL monitor rcMonitor, which Windows
    // then recognises as a fullscreen window (taskbar auto-hides).
    const next = !isFullscreen;
    // Optimistic local update so the TitleBar unmounts on the same paint
    // as the OS resize fires.
    setIsFullscreen(next);
    try {
      await invoke("set_native_fullscreen", { enabled: next });
    } catch (e) {
      console.error("set_native_fullscreen failed", e);
      // Fall back to Tauri's API rather than leaving the user stuck.
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().setFullscreen(next);
      } catch {}
    }
    // Repoint MPV's child window now that the parent's bounds changed.
    // We pass our authoritative `next` value rather than letting Rust
    // re-query Tauri (which lags behind the OS during transitions).
    setTimeout(() => {
      invoke("refresh_video", { isFullscreen: next }).catch(() => {});
    }, 80);
    setTimeout(() => {
      invoke("refresh_video", { isFullscreen: next }).catch(() => {});
    }, 240);
  }, [isFullscreen]);

  // ── Force MPV redraw on every window resize during playback ──
  // Even within windowed mode, dragging to a new size leaves MPV's child
  // window stale on some libmpv builds. We listen for `onResized` and
  // poke MPV to redraw whenever a video is loaded. Capture the current
  // `isFullscreen` so the Rust side picks the right y-offset without
  // having to query Tauri (which races the OS during transitions).
  const isFullscreenRef = useRef(isFullscreen);
  useEffect(() => { isFullscreenRef.current = isFullscreen; }, [isFullscreen]);

  useEffect(() => {
    if (!isPlayerActive) return;
    let mounted = true;
    let unlistenResize:  Promise<() => void> | null = null;
    import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      if (!mounted) return;
      const win = getCurrentWindow();
      unlistenResize = win.onResized(() => {
        invoke("refresh_video", {
          isFullscreen: isFullscreenRef.current,
        }).catch(() => {});
      });
      // The focus-regain refresh used to live here as a fix for MPV's
      // child-window bounds drifting up by ~36 px during alt-tab
      // cycles. Removed — it caused a VISIBLE expand-then-shrink flicker
      // every time focus returned (the video-zoom toggle inside
      // refresh_video re-renders the frame at zoom→0 then back). The
      // duration-armed multi-fire above is enough to keep MPV at the
      // right bounds without needing reactive focus refreshes.
    });
    return () => {
      mounted = false;
      unlistenResize?.then((fn) => fn()).catch(() => {});
    };
  }, [isPlayerActive]);

  // ── Re-fire refresh_video on fullscreen transitions ──
  // The fullscreen toggle changes the y-offset MPV's child should use
  // (0 in fullscreen, 36 in windowed). `toggleFullscreen` itself fires
  // refresh_video at 80 ms and 240 ms, but the OS sometimes hasn't
  // finished the resize by then — `is_fullscreen()` returns the wrong
  // state and MPV ends up sized for the previous mode. By also firing
  // here whenever `isFullscreen` flips (and once more 600 ms later) we
  // catch the case where the OS resize lands after the initial pair.
  //
  // Safe to re-introduce now that the get_tracks crash is fixed — that
  // was the actual culprit when this effect was in place earlier.
  useEffect(() => {
    if (!isPlayerActive) return;
    invoke("refresh_video", { isFullscreen }).catch(() => {});
    const t = setTimeout(() => {
      invoke("refresh_video", { isFullscreen }).catch(() => {});
    }, 600);
    return () => clearTimeout(t);
  }, [isFullscreen, isPlayerActive]);

  // ── Duration-armed MPV resize ──
  // MPV's vo creates its child window LAZILY — not at load_video time but
  // the moment it has its first decoded frame. Until then,
  // `resize_mpv_child_to_parent` enumerates the parent's children and
  // finds nothing (or finds a stale handle) and silently no-ops.
  //
  // Symptom: video starts up rendering BEHIND the Aura title bar (top 36 px
  // covered) until the user alt-tabs out and back in — the focus-regain
  // handler re-fires refresh_video AFTER the vo is up and the bounds
  // get re-applied. Same symptom in fullscreen: child is at the previous
  // windowed bounds until something prods it.
  //
  // Fix: when `duration` flips 0 → positive (= MPV decoded a frame and
  // the child is in the tree), fire refresh_video repeatedly across the
  // first ~3 seconds. Some libmpv builds layout the vo asynchronously
  // — even after duration > 0 the actual child HWND can take a beat to
  // be enumerated correctly. The repeated firing is idempotent and
  // costs nothing past the first hit that lands.
  const durationReady = duration > 0;
  useEffect(() => {
    if (!durationReady) return;
    const fire = () => {
      invoke("refresh_video", {
        isFullscreen: isFullscreenRef.current,
      }).catch(() => {});
    };
    fire();
    const delays = [80, 200, 500, 1000, 2000];
    const timers = delays.map((d) => setTimeout(fire, d));
    return () => { timers.forEach(clearTimeout); };
  }, [durationReady]);

  // (The per-content HDR target-peak probe that used to live here is
  // deliberately GONE. Lesson from hardware: ANY runtime write into the
  // HDR option set — even a single target-peak — destabilises the live
  // gpu-next d3d11 pipeline into blown-out output. The HDR modes are
  // now fully static per mode (player::apply_hdr_options): passthrough
  // forces a PQ swapchain at init and lets MPV tone-map everything to
  // the panel's real peak, so nothing needs to change per content.)

  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById("root");
    if (isPlayerActive) {
      html.classList.add("playing-video");
      body.classList.add("playing-video");
      root?.classList.add("playing-video");
    } else {
      html.classList.remove("playing-video");
      body.classList.remove("playing-video");
      root?.classList.remove("playing-video");
    }
    return () => {
      html.classList.remove("playing-video");
      body.classList.remove("playing-video");
      root?.classList.remove("playing-video");
    };
  }, [isPlayerActive]);

  // ── Discord Rich Presence (src/app/useDiscordPresence.ts) ──
  const { homeSearchActive } = useDiscordPresence({
    activeCatalog, activeTarget, activeView, authChecked, duration, isLivePlayback,
    isTrailerPlayback, landingDismissed, paused, selectedMeta, session, windowHidden,
  });

  // ── Deep-link routing (src/app/useDeepLinkRouting.ts) ──
  useDeepLinkRouting({
    openDetail, setActiveCatalog, setActiveView, setDeepLinkSearch,
  });

  // ── Boot-ready gate ──
  // The boot splash stays up until homeView has fully settled so the hero
  // doesn't flicker through multiple catalogs before the user sees the screen.
  //
  // Three paths to bootReady = true:
  //   1. Landing path: auth resolved AND user is on the landing screen (or has
  //      no addons and therefore no HomeView catalogs to wait on) → flip
  //      immediately once authChecked.
  //   2. Normal path: HomeView dispatches `aura:home-ready` once its
  //      first row lands and the first view is drawn, 800 ms at most.
  //   3. Hard timeout: 8 s safety valve in case home never signals (no addons,
  //      slow network, error path). 800 ms when a reload restored another page,
  //      which never signals.
  useEffect(() => {
    if (!authChecked) return; // wait for keyring check first
    // If the splash already faded (e.g. the landing bypass ran, then the user
    // signed in and session/landingDismissed changed), don't re-arm anything.
    if (bootReadyRef.current) return;

    const markReady = () => {
      bootReadyRef.current = true;
      setBootReady(true);
    };

    // Landing-screen bypass: no session and guest not chosen → the home view
    // won't mount, so there's nothing to wait on.
    const onLandingScreen = !session && !landingDismissed;
    if (onLandingScreen) {
      markReady();
      return;
    }
    // The onboarding wizard replaces Home, so `aura:home-ready` would never
    // come and a restored session would wait out the whole hard timeout.
    if (onboardingActive) {
      markReady();
      return;
    }

    const onHomeReady = () => markReady();
    window.addEventListener("aura:home-ready", onHomeReady, { once: true });

    // Hard safety timeout: 8 s covers the worst-case slow-network scenario.
    // A reload that lands back on another page has no Home to signal: that
    // page gets the longest wait Home's first row gets, not the full timeout.
    const hardTimeout = setTimeout(() => markReady(), activeView === "home" ? 8000 : RESTORED_PAGE_SPLASH_MS);

    return () => {
      window.removeEventListener("aura:home-ready", onHomeReady);
      clearTimeout(hardTimeout);
    };
  }, [authChecked, session, landingDismissed, onboardingActive]); // eslint-disable-line react-hooks/exhaustive-deps

  // The other pages' chunks load once the splash is gone, never while a video
  // plays (lazyViews.ts).
  useEffect(() => {
    if (bootReady && !isPlayerActive) return preloadPages();
  }, [bootReady, isPlayerActive]);

  // A notification row click (NotificationsBridge's `aura:open-meta`). A stable
  // callback reading the library through libraryRef: as an inline closure in
  // the JSX it changed on every App render, so the bridge removed and re-added
  // its window listener on every playback tick (~30x/sec).
  const openMetaFromNotification = useCallback((metaId: string, mediaType?: string, videoId?: string) => {
    // Reconstruct a MetaPreview from the LibraryItem when available
    // (covers the scanner's episode notifications since they always
    // refer to a series the user has in their library). Falls back to
    // a minimal stub when not: DetailView's own meta-fetch will
    // still resolve poster / background once it mounts.
    const lib = libraryRef.current.find((i) => i.id === metaId);
    const stub: MetaPreview = lib
      ? {
          id:           lib.id,
          name:         lib.name,
          media_type:   lib.media_type,
          poster:       lib.poster,
          background:   lib.background,
          fanart:       null,
          backdrop:     null,
          logo:         lib.logo,
          release_info: lib.year,
          description:  null,
          imdb_rating:  null,
          genres:       [],
        }
      : {
          id:           metaId,
          name:         metaId,
          media_type:   mediaType ?? "series",
          poster:       null,
          background:   null,
          fanart:       null,
          backdrop:     null,
          logo:         null,
          release_info: null,
          description:  null,
          imdb_rating:  null,
          genres:       [],
        };
    // Force-route to Home so the detail overlay anchors over the home
    // backdrop: Library or other views also work but Home is the
    // bell's host so the user expects to land there on a click.
    setActiveCatalog(null);
    setActiveView("home");
    if (videoId) {
      setLastPlayedEpisodeId(videoId); // season select + scroll-to-row
      setDeepLinkEpisodeId(videoId);   // selection ring (notification only)
    }
    openDetail(stub);
  }, [openDetail]);

  // Show landing when no session AND user hasn't yet chosen guest mode.
  const showLanding = !session && !landingDismissed;

  return (
    <ThemeEngine>
    <LibraryProvider library={library}>
    <NotificationsProvider>
    <NotificationsBridge
      library={library}
      authKey={session?.auth_key ?? null}
      // The arrival bubble shows on any page while the rail is visible
      // (2026-12-05, the user: "any page where the menu bar is visible is
      // fine"): held under a Detail page (it covers the rail), in playback
      // (the rail is hidden), the setup wizard, the landing screen, the login
      // modal and the boot splash (the Bridge adds the window being hidden;
      // the bell, the Home search dim and any open aria-modal dialog).
      // Entries still reach the bell and its badge at once; held arrivals
      // merge into one bubble shown when the rail is visible again
      // (NotificationsContext).
      popupSuppressed={selectedMeta != null || isPlayerActive
        || onboardingActive || showLanding || showLogin || !bootReady}
      // The one-time "Send HDR?" offer: never on the landing screen or
      // under the setup wizard (a first run gets the default instead).
      hdrOfferEligible={authChecked && !showLanding && !onboardingActive}
      onOpenMeta={openMetaFromNotification}
    />
    {/* Boot splash — stays up until bootReady (all catalog rows settled +
        HeroCarousel stable) so the hero doesn't flicker on first paint.
        Falls back to an 8-second hard timeout for slow-network / no-addon
        cases.  On the landing screen it fades as soon as authChecked. */}
    <BootSplash visible={!bootReady} />
    {/* Ambient global sweep — UNMOUNTED while a video is playing so its
        6-10 % gradient never tints / hides the MPV layer. */}
    <AmbientAura hidden={isPlayerActive} />
    <div className="aura-app-shell h-screen w-screen overflow-hidden flex flex-col relative">
      {/* Invisible window-resize edges + corners. `decorations: false` means
          the OS doesn't draw the usual hidden resize borders, so without
          these handles the user can't grab any edge to resize. Hidden in
          fullscreen because the window doesn't resize there. */}
      {!isFullscreen && <ResizeHandles />}
      {/* ── Custom title bar — completely unmounted during playback so the
              native MPV window has access to pixel 0,0. We also unmount in
              true fullscreen mode for the same reason. ── */}
      {/* Title bar is HIDDEN only in true OS-level fullscreen. During
          windowed playback we keep it on so the user can still see the
          Aura wordmark, drag the window, and hit min/max/close — MPV
          renders below it. The `opaque` prop thickens the bar to fully
          black during playback so MPV's video doesn't bleed through. */}
      {!isFullscreen && <TitleBar opaque={isPlayerActive} />}

      {/* (The old "FSO gap cover" strip is gone: the engine consolidation
          moved playback to --wid embedding, where mpv's own DXGI swapchain
          opts out of Win11's Independent-Flip promotion, so the engine
          surface covers the full monitor again and there is no 1px gap.) */}

      {/* ── Body ── */}
      {showLanding ? (
        <LandingView
          onSignedIn={handleLoginSuccess}
          onContinueGuest={handleContinueGuest}
        />
      ) : onboardingActive && !isPlayerActive ? (
        <OnboardingView
          key={onboardingKey}
          mode={onboardingMode}
          session={session}
          addons={addons}
          addonListReady={!session?.auth_key || syncedAccount === session.auth_key}
          onAccountChanged={handleAccountChanged}
          isAddonListSynced={isAddonListSynced}
          onAddonInstalled={(entry) => {
            addonsGenRef.current += 1;
            setAddons((prev) =>
              prev.some((a) => a.url === entry.url) ? prev : [...prev, entry]
            );
            patchCloudAddonCache((cached) =>
              cached.some((a) => a.url === entry.url) ? null : [...cached, entry]);
          }}
          onComplete={() => setOnboardingActive(false)}
        />
      ) : (
      <div
        className={`flex-1 flex gap-3 p-3 min-h-0 ${
          // Hide the entire app body the instant a stream is selected —
          // we don't wait for MPV's first frame (the `duration > 0` flip
          // happens later) because any opaque webview paint during the
          // load delay tints / hides the native MPV layer.
          isPlayerActive ? "hidden" : ""
        }`}
      >
      {/* ── Left rail (Direction A): ONE floating glass surface holding the
          User Panel, Watch Party, the nav and Notifications. An in-flow flex
          item (204 px), so the page column starts at 12 + 204 + 12 = 228 px
          and nothing scrolls under it; it hides with the body during
          playback. Its popups portal into a host beside it (RailRow). ── */}
      <NavSidebar
        // Search results show inside Home, but they are not Home: no row
        // lit while they do (2026-11-25, the user: "disable the menu bar
        // highlight so Home doesn't appear to be selected"). Clicking Home
        // clears the search (homeResetKey below) and lights it again.
        active={activeView === "home" && homeSearchActive ? null : activeView}
        onNavigate={(view) => {
          setActiveCatalog(null);
          // Always clear search when navigating to Home — even from another
          // view — so the user lands on the catalog rows, not stale results.
          if (view === "home") setHomeResetKey((k) => k + 1);
          setActiveView(view);
        }}
        // Use auth_key (not email) as the source of truth for "signed
        // in" state. Some keyring entries from earlier builds don't
        // have email populated; auth_key is the field the API actually
        // needs and the one that's reliably persisted.
        loggedIn={!!session?.auth_key}
        userEmail={session?.email ?? null}
        onLoginRequest={() => setShowLogin(true)}
        onLogout={handleLogout}
        library={library}
        covered={!!selectedMeta && !isPlayerActive}
      />

      {/* ── Main content area ── */}
      {/* PageColumn is memoized for playback: the page stays mounted (hidden)
          under the player, and App re-renders on every playback position
          tick. See PageColumn below. */}
      <PageColumn
        activeView={activeView}
        // An open Detail page covers this view: the cursor light skips it.
        // selectedMeta, not detailShown, so the page lights again during
        // the exit fade.
        covered={!!selectedMeta && !isPlayerActive}
        playerActive={isPlayerActive}
        // Home stays mounted under a Detail page and under playback:
        // the hero holds its slide there instead of auto-advancing.
        heroPaused={selectedMeta != null || isPlayerActive}
        addons={addons}
        session={session}
        library={library}
        libraryKnown={libraryKnown}
        libraryLoadFailed={libraryLoadFailed}
        homeResetKey={homeResetKey}
        deepLinkSearch={deepLinkSearch}
        onDeepLinkConsumed={onDeepLinkConsumed}
        onSelectMeta={openDetail}
        onSelectFromCW={openDetailFromCW}
        onRetryLoad={retryLibraryLoad}
        onRemoveItem={handleLibraryRemove}
        onAutoRemoveSweep={handleAutoRemoveSweep}
        onAddonAdd={handleAddonAdded}
        onAddonRemove={handleAddonRemoved}
        onAddonRefreshed={handleAddonRefreshed}
        onAddonsReorder={handleAddonsReorder}
        onAccountChanged={handleAccountChanged}
        isAddonListSynced={isAddonListSynced}
        currentSession={currentSession}
        onLoginSuccess={handleLoginSuccess}
        onLogout={handleLogout}
        onSessionExpired={handleSessionExpired}
        onPlayChannel={handlePlayChannel}
      />

      {/* "Vote to Watch" stack — active polls + won winners + cap errors.
          Renders nothing unless in a party with something to show. Suppressed
          on detail pages / during playback so it never overlaps the
          stream/episode selector or the player chrome. */}
      <PartyVotesOverlay suppressed={!!selectedMeta || isPlayerActive} inPlayer={isPlayerActive}
        atEnd={isPlayerActive && eosActive} />

      </div>
      )}

      {/* ── PlayerOverlay — z-9999, transparent, mounts as soon as the
              user picks a stream (before MPV has a duration). The overlay
              owns the entire viewport minus the title bar; controls are
              auto-hidden after 3 s of mouse idle. */}
      {/* Stream-broken recovery. Triggered by THREE detectors in
          usePlayback: (a) stale-heartbeat — firstFrameSeen + no
          time-pos ticks for 8 s (mid-play stall, e.g. seek into a
          dead chunk); (b) playback-end with reason=error — MPV
          aborted the load (DNS / TCP / demuxer / codec failure);
          (c) load watchdog — no first frame after 45 s (silent
          network hang). All three converge on the same overlay:
          Reload re-invokes load_video with the last-known time as
          the resume offset; Exit drops out to the detail view.
          Sits ABOVE PlayerOverlay so the user can't accidentally
          interact with the dead controls underneath. */}
      {/* Subtle "Reconnecting…" indicator shown while a live channel is
          mid-auto-retry — replaces the full broken-stream modal so the popup
          doesn't flash on/off between attempts. */}
      {(liveReconnecting || vodReconnecting) && isPlayerActive && (
        <div className="fixed inset-0 z-[10500] flex items-center justify-center pointer-events-none">
          <div className="aura-glass-player flex items-center gap-2.5 px-4 py-2.5 rounded-xl text-white/85">
            <span className="w-3.5 h-3.5 rounded-full border-2 border-white/30 border-t-ln-accent animate-spin" />
            <span className="text-[13px] font-medium">
              {liveReconnecting ? "Reconnecting to channel…" : "Reconnecting to stream…"}
            </span>
          </div>
        </div>
      )}

      {/* `!switcherOpen`: the recovery modal's own "Switch source" button opens
          the in-player source switcher WITHOUT issuing a new load_video, so the
          original (dead) stream is still being watched by the stale-heartbeat
          detector — which keeps re-flipping `streamBroken` true (its
          lastTimeUpdateAtRef is already past BROKEN_STALE_MS). Without this gate
          the z-[10500] modal re-renders over the open z-[10001] switcher within
          ~1 s, which reads as "the switch-source menu closed itself". Suppress
          the modal for as long as the switcher is up; picking a source clears
          streamBroken via notifyNewLoad, and closing without a pick correctly
          re-surfaces it (the stream genuinely is still broken). */}
      {streamBroken && isPlayerActive && !liveReconnecting && !vodReconnecting && !switcherOpen && (
        <div
          // z-[10500] sits above PlayerOverlay's z-[9999] click-capture
          // layer AND its z-[10000] submenu portals. Without this,
          // clicks on the Reload / Exit buttons pass through to
          // PlayerOverlay's video-click handler (togglePause) instead
          // of landing on the modal.
          className="fixed inset-0 z-[10500] flex items-center justify-center"
          // Above any open dialog (the end-of-stream Spotlight): keeps the
          // cursor light (glassGlint.ts underModal).
          data-above-modal=""
        >
          {/* The dim is a SIBLING layer (the ConfirmDialog pattern), and the
              card is a PLAYER surface: it floats over the mpv video, which no
              backdrop pass can sample, so it takes the player material. */}
          <div aria-hidden className="aura-modal-backdrop-in absolute inset-0 bg-black/75 backdrop-blur-md" />
          <div
            className="aura-glass-player aura-glass-pop-in relative rounded-2xl max-w-[420px] w-[92%] p-6 text-white"
            style={{ "--lg-origin": "50% 50%" } as React.CSSProperties}
          >
            <h2 className="text-[16px] font-semibold tracking-tight mb-2">
              {isLivePlayback
                ? (firstFrameSeen ? "Channel connection lost" : "Channel unavailable")
                : isTrailerPlayback
                  ? (firstFrameSeen ? "Trailer stopped" : "Trailer unavailable")
                  : (breakWasTruncation
                      ? "Stream ended early"
                      : firstFrameSeen ? "Stream connection lost" : "Stream unavailable")}
            </h2>
            <p className="text-white/70 text-[13px] leading-relaxed mb-5">
              {isLivePlayback
                ? (firstFrameSeen
                    ? "This channel dropped its connection. Live streams can hiccup on the provider side — Aura already retried a couple of times. Reload to try again, or exit and pick another channel."
                    : "Aura couldn't open this channel (the provider returned an error — often a removed or temporarily-down channel). Aura already retried a couple of times. Reload to try again, or exit and pick another channel.")
                : isTrailerPlayback
                ? (firstFrameSeen
                    ? "YouTube stopped serving this trailer. Its playback links are signed and expire after a few hours, so a trailer left paused for a while has to be fetched again. Reload re-fetches it."
                    : "YouTube refused the playback link for this trailer. The usual cause is that Aura's copy of yt-dlp has gone stale: YouTube changes how it issues links every few weeks, and an out-of-date copy produces links it then rejects. Reload re-fetches the link, which fixes an expired one. If it keeps failing, turn on Show advanced settings in Settings, then update yt-dlp under Optional Components.")
                : breakWasTruncation
                    ? "The source stopped sending data partway through, so the rest of this episode never arrived. Aura already retried and re-resolved the source. Reloading resumes from where the stream cut out; switching source is usually the faster fix."
                    : (firstFrameSeen
                        ? "Aura hasn't received a playback heartbeat in 8 s and retried a couple of times. The most common cause is a transient DNS / TCP failure during a seek. Try reloading from your last position, or exit and pick another source."
                        : "Aura couldn't open the stream, and retrying a couple of times didn't help. The addon's host may be down or unreachable (DNS / TCP failure). Try reloading, or pick a different source.")}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { setStreamBroken(false); handleExitPlayback(); }}
                className="aura-glass-flat aura-glass-press px-4 py-2 rounded-lg text-[13px] font-medium tracking-wide
                           text-white/85 hover:text-white"
              >
                Exit player
              </button>
              {/* "Switch source" is meaningless for a Live TV channel (one
                  URL, no alternate-source list) or a trailer (single yt-dlp
                  URL), so it's hidden for both — the user picks a different
                  CHANNEL from the grid / exits the trailer instead. */}
              {!isLivePlayback && !isTrailerPlayback && (
                <button
                  type="button"
                  onClick={() => {
                    // Dismiss the recovery modal and open the in-player source
                    // switcher — when a stream dies, picking a different source
                    // is usually the real fix (the switcher swaps in place at
                    // the last-known position via handlePlayStream).
                    setStreamBroken(false);
                    window.dispatchEvent(new CustomEvent("aura:open-source-switcher"));
                  }}
                  className="aura-glass-flat aura-glass-press px-4 py-2 rounded-lg text-[13px] font-medium tracking-wide
                             text-white/85 hover:text-white"
                >
                  Switch source
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  if (!activeStreamUrl) {
                    setStreamBroken(false);
                    handleExitPlayback();
                    return;
                  }
                  // Snapshot the resume offset BEFORE notifyNewLoad
                  // resets `time` to 0. Sub-1s offsets aren't worth
                  // a "resume" — the seek-and-buffer dance would
                  // dominate the experience and the user wouldn't
                  // notice the position difference anyway. Falls back to the
                  // offset this load was ISSUED with: on a load that never
                  // produced a frame there is no owned position, and reloading
                  // from 0 threw away the resume position the user had just
                  // accepted. ownedTime(), never raw `time` - see the VOD
                  // auto-retry for what a cross-episode position does here.
                  const live = ownedTime();
                  const resumeAt = live != null && live > 1 ? live : lastStartSecondsRef.current;
                  // Same reason as the auto-retry: this load is now the one
                  // that was ISSUED with resumeAt, so a second press of Reload
                  // inherits it instead of falling back to null.
                  lastStartSecondsRef.current = resumeAt;
                  setStreamBroken(false);
                  notifyNewLoad();
                  // In-place reload: re-arm PlayerOverlay's per-file one-shots.
                  window.dispatchEvent(new Event("aura:player-reloaded"));
                  // A trailer needs a NEW url, not the same one again. Its
                  // googlevideo link is signed and carries an `expire` stamp,
                  // so replaying activeStreamUrl re-sends the exact request
                  // that just failed and can never succeed. Re-running yt-dlp
                  // is the only thing that can, and it also covers the common
                  // case of a trailer left paused past the link's lifetime.
                  const trailerYtId = activeTrailerYtIdRef.current;
                  if (isTrailerPlayback && trailerYtId) {
                    try {
                      const res = await invoke<TrailerResolution>("resolve_trailer_url", {
                        ytId: trailerYtId,
                        maxHeight: qualityToHeight(trailerQuality),
                      });
                      currentTrailerHeightRef.current = res.height;
                      lastAudioUrlRef.current = res.audio_url ?? null;
                      setTrailerMaxHeight(res.max_height_available);
                      setTrailerQuality(heightToRung(res.height));
                      setTrailerQualityLabel(res.quality_label);
                      await invoke("load_video", {
                        path: res.video_url,
                        startSeconds: resumeAt,
                        contentHdrHint: lastHdrHintRef.current,
                        httpProxy: lastProxyUrlRef.current,
                        audioUrl: res.audio_url ?? null,
                      });
                    } catch (e) {
                      console.error("Trailer re-resolve failed", e);
                      showFlyUpToast(`Trailer unavailable: ${String(e)}`, {
                        x: window.innerWidth / 2,
                        y: window.innerHeight / 2,
                        tone: "danger",
                      });
                      handleExitPlayback();
                    }
                    return;
                  }
                  try {
                    await invoke("load_video", {
                      path: activeStreamUrl,
                      startSeconds: resumeAt,
                      contentHdrHint: lastHdrHintRef.current,
                      httpProxy: lastProxyUrlRef.current,
                      audioUrl: lastAudioUrlRef.current,
                    });
                  } catch (e) {
                    console.error("Reload failed", e);
                  }
                }}
                className="aura-glass-flat is-primary aura-glass-press px-4 py-2 rounded-lg text-[13px]
                           font-medium tracking-wide"
              >
                {isTrailerPlayback ? "Reload trailer" : "Reload stream"}
              </button>
            </div>
          </div>
        </div>
      )}

      {isPlayerActive && (
        <PlayerOverlay
          activeTarget={activeTarget}
          isAnime={activeTarget ? activeTargetIsAnime(activeTarget, library) : false}
          isLive={isLivePlayback}
          isTrailer={isTrailerPlayback}
          trailerQuality={trailerQuality}
          trailerQualityLabel={trailerQualityLabel}
          trailerMaxHeight={trailerMaxHeight}
          isTrailerResolving={isTrailerResolving}
          onSetTrailerQuality={handleSetTrailerQuality}
          duration={duration}
          paused={paused}
          volume={volume}
          speed={speed}
          buffering={buffering}
          bufferPct={bufferPct}
          seekLoading={seekLoading}
          firstFrameSeen={firstFrameSeen}
          // True when we're a non-leader synced to the party — the transport
          // controls (play/pause/seek/skip/speed) disable with a "Leader
          // controls playback" hint; local-only controls stay live.
          partyFollower={reactiveParty.status === "connected" && !reactiveParty.isLeader
            && reactiveParty.inSync && !reactiveParty.hostAway}
          partyHeld={reactiveParty.staging && reactiveParty.inSync && !reactiveParty.hostAway}
          partyCover={waitingRoomShown(reactiveParty)}
          partyCountdown={waitingRoomShown(reactiveParty) && reactiveParty.countdownAt != null}
          // The room started (not left, closed, or a host-away step aside):
          // the player starts quiet, with no flash of the controls.
          partyLive={reactiveParty.status === "connected" && !reactiveParty.staging}
          onControlsVisibleChange={setPlayerControlsVisible}
          castActive={castBusy}
          togglePause={wtTogglePause}
          seekRelative={wtSeekRelative}
          seekAbsolute={wtSeekAbsolute}
          commitVolume={commitVolumeAndSave}
          commitSpeed={wtCommitSpeed}
          onExitPlayback={handleExitPlayback}
          subsOpen={subsOpen}
          downloadsOpen={downloadsPanelPhase !== "closed" || statusPanelPhase !== "closed"}
          setSubsOpen={setSubsOpen}
          isFullscreen={isFullscreen}
          onToggleFullscreen={toggleFullscreen}
          streamUrl={activeStreamUrl}
          previewsHeld={previewsHeld}
          streamHash={streamHash}
          externalSubs={activeExternalSubs}
          externalSubsSettled={externalSubsSettled}
          preferredAudioLang={
            // Per-title override is the ONLY thing that should pre-empt
            // the user's audio_priority list. Global / anime defaults
            // belong inside the priority list (the "original, en"
            // default token wires those up automatically), not here —
            // pre-pending them was breaking the "original" token for
            // every non-anime-prefixed series (including IMDb-id'd anime
            // like Frieren) by putting "en" at the front.
            titleOverrides?.audio_lang ?? null
          }
          preferredSubLang={
            // Per-title sub_lang override beats the global default. An empty
            // one (PlayerOverlay clears a per-title Off that way) is no override.
            titleOverrides?.sub_lang || subtitleLanguage
          }
          selectableSubLangs={selectableSubLangs}
          scoringMeta={activeScoringMeta}
          audioPriority={audioPriority}
          avoidDubs={avoidDubs}
          userRegion={userRegion}
          silentWakeCodes={[keybindings["volume-up"], keybindings["volume-down"]]}
          // Missing until settings load (Rust merges the default in): X.
          skipKeybinding={keybindings["skip-segment"] ?? "KeyX"}
          episodePanel={(() => {
            // In-playback episode drawer data (EOS Spotlight Phase 4).
            // Series/anime only — null for movies so PlayerOverlay
            // doesn't render the edge handle. seriesArt mirrors the
            // Spotlight's fallback chain.
            if (!activeTarget) return null;
            const mt = (activeTarget.media_type ?? "").toLowerCase();
            if (mt !== "series" && mt !== "anime") return null;
            const sId = activeTarget.series_id ?? activeTarget.id;
            const libRow = library.find((i) => i.id === sId);
            return {
              seriesId: sId,
              mediaType: activeTarget.media_type,
              addons,
              currentEpisodeId: activeTarget.id,
              nextEpisodeId: nextUpInfo?.episode?.id ?? null,
              isFullscreen,
              libraryById,
              seriesArt:
                selectedMeta?.background ?? selectedMeta?.poster ??
                libRow?.background ?? libRow?.poster ?? null,
              onPlayEpisode: onEosPlayEpisode,
            };
          })()}
        />
      )}

      {/* Watch-party HUD — presence cluster + the "waiting for the party"
          staging banner (host gets a Start-now override). */}
      {isPlayerActive && (
        <PlayerPartyHud
          onStart={wtBeginStart} isFullscreen={isFullscreen} controlsVisible={playerControlsVisible}
          volume={volume} target={activeTarget} loading={!firstFrameSeen || buffering}
          dialogOpen={streamBroken || switcherOpen}
        />
      )}

      {/* First-run playback-engine (libmpv) download gate. Self-hides unless a
          fresh install needs to fetch libmpv before the engine can start. */}
      <PlaybackEngineGate />

      {/* In-player source switcher — sibling to PlayerOverlay; its own root is
          fixed + z-[10001] (above PlayerOverlay's z-[9999]). */}
      {activeTarget && (
        <SourceSwitcher
          open={switcherOpen}
          onClose={() => setSwitcherOpen(false)}
          streams={switcherStreams}
          currentStream={currentStream}
          loading={switcherLoading}
          onPick={onPickSource}
          resolvingKey={switcherResolvingKey}
          isFullscreen={isFullscreen}
        />
      )}

      {/* Cast device picker + session bar — same sibling/z-layer pattern
          as the source switcher. The bar shows while a cast session is
          active (local MPV paused underneath). */}
      {activeTarget && (
        <CastMenu
          open={cast.menuOpen}
          onClose={cast.closeMenu}
          devices={cast.devices}
          scanning={cast.scanning}
          onRescan={cast.rescan}
          onPick={cast.pickDevice}
          connectingId={cast.connectingId}
          connectingStage={cast.connectingStage}
          error={cast.error}
          isFullscreen={isFullscreen}
        />
      )}

      {/* Watch-Together room panel — opened from the More menu. Available
          whenever the app is up (you can set the relay URL / create a room
          before playback), so it's not gated on activeTarget. */}
      <WatchTogetherPanel
        open={watchPanelOpen}
        onClose={() => setWatchPanelOpen(false)}
        overPlayer={isPlayerActive}
      />
      {cast.activeDevice && (
        <CastSessionBar
          deviceName={cast.activeDevice.name}
          status={cast.status}
          onTogglePlayPause={cast.togglePlayPause}
          onSeekBy={cast.seekBy}
          onStop={cast.stopCasting}
          isFullscreen={isFullscreen}
        />
      )}

      {/* Next-Up CTA — sibling to PlayerOverlay. The CTA's own root
          uses `fixed` positioning + `z-[10001]` (above PlayerOverlay's
          `z-[9999]`) so its click handlers win over the overlay's
          invisible "tap to play/pause" layer. It sits top left, under
          PlayerOverlay's skip prompt (playerStack.ts). Mounts only after the
          pre-resolve flow has populated `nextUpInfo` AND the display
          gate has tripped (ED-end for anime / lead-time fallback).
          MUTUAL EXCLUSION (EOS Spotlight): suppressed entirely while
          the EOS Spotlight is up — the Spotlight is the full-screen
          end-of-stream surface and owns the next-episode decision; a
          small corner CTA underneath it would be redundant + fight for
          the click. */}
      {/* StackPresence fades the card out instead of dropping it (a Play, a
          dismiss, the end screen taking over); not when leaving the player. */}
      {/* PlaybackTimeView: the card's notes follow the playhead, so this piece
          (not App) re-renders per tick. Refs read inside it are read per tick. */}
      <PlaybackTimeView>{(time) => (
      <StackPresence animate={isPlayerActive}>
      {!eosActive && isPlayerActive && nextUpInfo && nextUpVisible && (
        <NextUpCta
          episode={nextUpInfo.episode}
          libraryById={libraryById}
          // What follows the ending, said only as far as it is measured.
          tailNote={nextUpTailNote(nextUpTimingRef.current, duration, time)}
          // Past the ending's end the user is watching what follows it: a
          // card raised before then fades with the player controls instead of
          // covering it (one first raised after it stays up). A card raised by
          // a Risky ending shows only with the controls from the start, like
          // that ending's prompt (nextUpGate rule 5).
          // Pinned once the user skipped by hand the (not Risky) ending that
          // raised it: Play stays on offer (nextUpPinnedRef).
          fadeWithControls={!nextUpPinnedRef.current && nextUpFollowsControls(
            nextUpTimingRef.current, duration, nextUpFadeTime(nextUpTimingRef.current, time), nextUpRaisedTimeRef.current,
          )}
          controlsVisible={playerControlsVisible}
          top={playerStackTop(isFullscreen)}
          // Mounted only while the card is up, so the key is bound exactly
          // then. Missing until settings load (Rust merges the default in).
          hotkey={keybindings["play-next-episode"] ?? "Shift+KeyX"}
          holdToSkip={loadAuraSettings().nextUpHoldToSkip}
          loading={false}
          noStream={nextUpInfo.stream == null}
          skipTag={nextUpInfo.canon ? formatEpisodeTag(nextUpInfo.canon.episode) : null}
          // Routed through the EOS handlers, not the raw onNextUp* ones, so a
          // click here and a click on the Spotlight run the same path (and
          // reset the still-watching streak the same way). This card has no
          // countdown: the unattended advance is the Spotlight's, at EOS.
          onSkipToCanon={nextUpInfo.canon ? onEosSkipToCanon : undefined}
          // The canon episode itself, so the card can preview what a skip
          // would jump to on hover.
          canonEpisode={nextUpInfo.canon?.episode ?? null}
          skipCount={nextUpInfo.canon?.skipped.length ?? 0}
          onPlay={onEosPlayNext}
          onDismiss={onNextUpDismiss}
          // The same predicate the Spotlight gets, so the card's "Autoplay"
          // line agrees with whether the end screen will count down.
          autoSkipsToCanon={
            !!nextUpInfo.canon
            && autoSkipApplies(loadAuraSettings().nextUpSkipFillerRecap, nextUpInfo.episode)
          }
          arcNote={arcNote}
          autoAdvanceStreak={autoAdvanceStreakRef.current}
        />
      )}
      </StackPresence>
      )}</PlaybackTimeView>

      {/* The card's banner on its own, for an episode with no card to carry it
          (no next episode: the latest aired one, a finale; or the lookup
          failed). Same gate as the card, so it is not shown with the Next-Up
          lead time at 0 or after the card was dismissed, and it goes with the
          note once the ending is over. */}
      <PlaybackTimeView>{(time) => (
      <StackPresence animate={isPlayerActive}>
      {!eosActive && isPlayerActive && !nextUpInfo && activeTarget
        && nextUpDismissedFor.current !== activeTarget.id
        && !streamTruncatedRef.current
        && nextUpShouldShow(time, nextUpTimingRef.current, duration, nextUpLeadSeconds)
        && (() => {
          const note = nextUpTailNote(nextUpTimingRef.current, duration, time);
          // Under a Risky ending it follows the controls with the prompt above
          // it. It has no fade point of its own: it goes with the ending.
          const timing = nextUpTimingRef.current;
          const withControls = timing.edRisky && nextUpFollowsControls(timing, duration, time, null);
          return note ? (
            <NextUpTailPill
              note={note}
              top={playerStackTop(isFullscreen)}
              hidden={withControls && !playerControlsVisible}
            />
          ) : null;
        })()}
      </StackPresence>
      )}</PlaybackTimeView>

      {/* ── EOS Spotlight — full-screen end-of-stream surface (spec
          2026-05-19). App-level sibling like NextUpCta / the recovery
          modal. z-[10300] (in EosSpotlight) sits above PlayerOverlay
          (9999) + NextUpCta (10001) and below the stream-broken
          recovery modal (10500) so a genuine break still wins if both
          ever race. Gated purely on `eosActive` (set by the
          `aura:eos-detected` event from clean EOF / near-end stale);
          shows a loading primary while the next episode resolves, then
          NEXT-UP or END-CARD per `eosResolve`. */}
      {eosActive && isPlayerActive && (() => {
        const mt = (activeTarget?.media_type ?? "").toLowerCase();
        const isSeriesLike = mt === "series" || mt === "anime";
        const libRow = activeTarget
          ? library.find((i) => i.id === (activeTarget.series_id ?? activeTarget.id))
          : null;
        const seriesArt =
          selectedMeta?.background ?? selectedMeta?.poster ??
          libRow?.background ?? libRow?.poster ?? null;
        const resolving = eosResolve === "idle" || eosResolve === "resolving";
        const nextEp = eosResolve === "ready" ? (nextUpInfo?.episode ?? null) : null;
        return (
          <EosSpotlight
            title={activeTarget?.name ?? "this title"}
            episode={nextEp}
            stream={nextEp ? (nextUpInfo?.stream ?? null) : null}
            loading={resolving && isSeriesLike}
            isSeries={isSeriesLike}
            caughtUpUnaired={eosCaughtUpUnaired}
            nextAirTargetMs={eosNextAirMs}
            seriesArt={seriesArt}
            libraryById={libraryById}
            onPlayNext={onEosPlayNext}
            skipTag={nextEp && nextUpInfo?.canon ? formatEpisodeTag(nextUpInfo.canon.episode) : null}
            onSkipToCanon={onEosSkipToCanon}
            canonEpisode={nextEp ? (nextUpInfo?.canon?.episode ?? null) : null}
            skipCount={nextEp ? (nextUpInfo?.canon?.skipped.length ?? 0) : 0}
            autoSkipsToCanon={
              !!nextEp && !!nextUpInfo?.canon
              && autoSkipApplies(loadAuraSettings().nextUpSkipFillerRecap, nextEp)
            }
            arcNote={arcNote}
            autoAdvanceStreak={autoAdvanceStreakRef.current}
            autoAdvanceCancelled={autoAdvanceCancelled}
            onReplay={onEosReplay}
            onExit={onEosExit}
            onDismiss={onEosDismiss}
            onOpenEpisodes={() => setEosEpisodesOpen(true)}
            episodesOpen={eosEpisodesOpen}
          />
        );
      })()}

      {/* Shared EpisodePanel opened by the Spotlight's "Episodes"
          button (the in-player hover-edge trigger is wired in Phase 4
          inside PlayerOverlay). z-[10000] in-component; the Spotlight
          (10300) stays painted behind it so closing the drawer returns
          to the end screen. */}
      {isPlayerActive && activeTarget && eosEpisodesOpen && (() => {
        const libRow = library.find(
          (i) => i.id === (activeTarget.series_id ?? activeTarget.id),
        );
        const seriesArt =
          selectedMeta?.background ?? selectedMeta?.poster ??
          libRow?.background ?? libRow?.poster ?? null;
        return (
          <EpisodePanel
            open={eosEpisodesOpen}
            onClose={() => setEosEpisodesOpen(false)}
            seriesId={activeTarget.series_id ?? activeTarget.id}
            mediaType={activeTarget.media_type}
            addons={addons}
            currentEpisodeId={activeTarget.id}
            nextEpisodeId={nextUpInfo?.episode?.id ?? null}
            isFullscreen={isFullscreen}
            libraryById={libraryById}
            seriesArt={seriesArt}
            onPlayEpisode={onEosPlayEpisode}
          />
        );
      })()}

      {/* Standalone login modal — used when a guest clicks the profile avatar */}
      {showLogin && !showLanding && (
        <LoginView
          onSuccess={(sess) => { setShowLogin(false); handleLoginSuccess(sess); }}
          onGuest={() => setShowLogin(false)}
        />
      )}

      {/* Detail view — shared-element open from the clicked card.
          Strictly unmounted while a stream is active (Play drops it at once,
          with no exit fade over the mpv load). After a close it stays mounted
          for DETAIL_EXIT_MS as `detailExit`, inert, fading over the page. */}
      {detailShown && !isPlayerActive && (
        <DetailView
          // KEYED, and this is load-bearing rather than a micro-optimisation in
          // reverse. Swapping `selectedMeta` in place (a Related-tab click, a
          // Watch-Together openVideo, a notification deep-link onto an already
          // open page) is a PROP change, so React reuses the same DetailViewBody
          // and every mount-only initializer stays frozen on the previous
          // title: activeVideo, panelMode, revealedSynopses, the openOnEpisode
          // and highlight snapshots, plus EpisodesPanel's own season, grouping
          // and four consume-once refs. The page then rendered as a hybrid of
          // two shows, and Play on that page wrote the OLD episode id under the
          // NEW series root. Resetting those by hand is not an option: half of
          // them live in a child this component cannot reach, and the next
          // field anyone adds would silently miss the list. `media_type` is in
          // the key because isEpisodic, the meta URL and the stream fetch all
          // fork on it, so a same-id type change has to remount too. The
          // trailing open generation keeps the key steady through the exit
          // fade and gives any reopen (even of the same title, e.g. from
          // Continue Watching, which must re-read the resume hint) a fresh
          // instance instead of the leaving one.
          key={`${detailShown.meta.media_type}:${detailShown.meta.id}:${detailShown.gen}`}
          closing={!selectedMeta}
          meta={detailShown.meta}
          addons={addons}
          fromRect={selectedRect}
          partyStreamKey={reactiveParty.status === "connected" ? reactiveParty.roomStreamKey : null}
          onClose={closeDetail}
          onPlayStream={handlePlayStream}
          linkRefresh={linkRefresh}
          onSearchByName={(name) => {
            // Cast / crew / staff / related-title click: flip to Home and queue
            // the name as the search query. DetailView calls onClose() right
            // after this, so setDeepLinkSearch must be called first to ensure
            // HomeView's externalQuery effect picks it up on the next render.
            setActiveView("home");
            setActiveCatalog(null);
            setDeepLinkSearch(name);
          }}
          inLibrary={library.some((i) => i.id === detailShown.meta.id && !i.removed)}
          onLibraryToggle={(origin) => handleLibraryToggle(detailShown.meta, origin)}
          onQueueToggle={(origin) => {
            // Same behaviour as the catalog context menu's Mark as Planned, on
            // purpose: the queue has ONE rule set and two entry points, rather
            // than two implementations that can drift. Auto-add to library on
            // queue is part of that rule set, skipped when already in the
            // library so the toggle's own confirm toast does not fire twice.
            const isPlanned = getManualWatchedState(detailShown.meta.id) === "planned";
            const next = isPlanned ? null : "planned";
            setManualWatchedState(detailShown.meta.id, next);
            showFlyUpToast(
              next
                ? `Added to Queue · ${detailShown.meta.name}`
                : `Removed from Queue · ${detailShown.meta.name}`,
              {
                x: origin?.x ?? window.innerWidth / 2,
                y: origin?.y ?? window.innerHeight / 2,
                tone: next ? "success" : "default",
              },
            );
            const inLib = library.some((i) => i.id === detailShown.meta.id && !i.removed);
            if (next === "planned" && session?.auth_key && !inLib) {
              handleLibraryToggle(detailShown.meta);
            }
          }}
          onPlayTrailer={handlePlayTrailer}
          addonsSettled={addonsSettled}
          // With no session there is no library to wait for (a guest, or a
          // saved sign-in the vault could not read), so the hero's arc hold
          // must not engage. Not a bare `!session`: that is also true before
          // get_session resolves, the reload window the hold exists for. And
          // not App's own flag, whose other reader (the Queue prune) keeps its
          // guest behaviour.
          libraryLoaded={libraryKnown}
          trailerLaunchingId={trailerLaunching}
          trailerDepProgress={trailerDepProgress}
          openOnEpisodeId={lastPlayedEpisodeId}
          ignoreResumeHint={ignoreResumeOnNextOpen}
          onConsumeOpenHint={consumeLastPlayedEpisode}
          highlightEpisodeId={deepLinkEpisodeId}
          onConsumeHighlight={consumeDeepLinkEpisode}
          openInStreamsMode={openInStreamsMode}
          onConsumeOpenInStreamsMode={consumeOpenInStreamsMode}
          partyAutoPlay={partyAutoPlay}
          onConsumePartyAutoPlay={consumePartyAutoPlay}
        />
      )}

      {/* Auto-update popup — fixed inset-0, dims everything behind. Renders
          only when `pendingUpdate` is non-null (i.e. checkForUpdate found
          a newer release and it hasn't been dismissed to the bell yet). */}
      {pendingUpdate && !isPlayerActive && (
        <UpdatePopup
          key={pendingUpdate.version}
          release={pendingUpdate}
          currentVersion={APP_VERSION}
          onUpdate={async () => {
            // Signed in-app download + install via tauri-plugin-updater.
            // The plugin verifies the minisign signature on latest.json
            // BEFORE writing to disk, downloads the installer, runs it
            // silently, and relaunches the app. Success branch typically
            // never reaches setPendingUpdate(null) because the relaunch
            // tears down the React tree first; the assignment is here
            // for the rare path where the plugin returns true but
            // relaunch is suppressed (debug builds, manifest-driven
            // installMode change, etc).
            const ok = await downloadAndInstallUpdatePlugin();
            if (ok) setPendingUpdate(null);
            return ok;
          }}
          onDismiss={() => {
            // Persist the dismissed tag so the popup doesn't fire again
            // for the same release. The notifications bell (owned by a
            // separate task) listens for this event and surfaces the
            // dismissed update inside its menu.
            const tagName = `v${pendingUpdate.version}`;
            const htmlUrl = `https://github.com/rm-sage/Aura/releases/tag/${tagName}`;
            try {
              localStorage.setItem(UPDATE_DISMISSED_KEY, tagName);
            } catch { /* private mode / quota / disabled storage — best effort */ }
            window.dispatchEvent(new CustomEvent("aura:update-dismissed-to-bell", {
              detail: {
                tagName,
                htmlUrl,
                body:        pendingUpdate.body ?? "",
                publishedAt: pendingUpdate.date ?? "",
              },
            }));
            setPendingUpdate(null);
          }}
        />
      )}

      {/* Singleton context menu host — listens for openContextMenu() events. */}
      <ContextMenuHost />

      {/* Singleton Kai-style mini-meta hover panel — driven by
          catalogHoverStore, fed by every CatalogCard's hover intent. */}
      <CatalogHoverHost addons={addons} onSelectMeta={openDetail} />


      {/* Global toast surface — visible on every tab, fed by showAppToast(). */}
      <AppToastHost />

      {/* Bulk-scrobble progress. Mounted HERE, not in HistoryView: the job is a
          module-level singleton that outlives the page, so a bar owned by the
          view would vanish on navigation while the run kept firing requests
          invisibly. Renders nothing when no run is in flight.

          Suppressed (hidden, never stopped) while a stream or trailer is playing,
          where it would sit on top of the video, and while the close prompt is up,
          which renders its own copy of the progress. */}
      <ScrobbleRunBar suppressed={isPlayerActive || scrobbleClosePromptOpen} />

      {/* Answers Rust's refusal to close the window mid-scrobble. */}
      <ScrobbleClosePrompt onOpenChange={setScrobbleClosePromptOpen} />

      {/* Same shape, for downloads still running. */}
      <DownloadsClosePrompt />

      {/* Answers a job Rust parked in `relinking` after its link expired.
          Lives on this side because streamQueryAddons reads localStorage,
          which Rust cannot see: re-implementing that scoping in Rust would
          query providers the user has switched off. */}
      <DownloadsRelinkBridge addons={addons} />

      {/* Downloads panel. Mounted HERE, outside the app-body div that gets
          `hidden` during playback, and portalled to document.body from
          inside so it escapes .aura-app-shell's stacking context: the
          singleton ContextMenu renders inline at z-[200] in that context, and
          a panel above it there would bury its own rows' right-click menus. */}
      <DownloadsPanelHost isFullscreen={isFullscreen} />

      {/* Answers askConfirm() for callers that are not components (context
          menu items, event closures) and so cannot use the useConfirm hook. */}
      <ConfirmDialogHost />

      {/* Fly-up toast — spawns at the click point and floats upward.
          Fed by showFlyUpToast(); used for library add/remove feedback
          so the action visibly originates from where the user clicked. */}
      <FlyUpToastHost />

      {/* Party-activity toasts — spawn from the party icon's side and stack
          downward. Fed by showPartyToast() (joins / leaves / host changes). */}
      <PartyToastHost />

      {/* In-app source popup — renders a calendar-day-overlay-style
          modal containing a child Tauri Webview pointed at the URL.
          Dispatched from the right-click menu via openInPopupBrowser. */}
      <SourcePopupHost />

      {/* DevConsole — F12-toggled terminal-style log viewer */}
      <DevConsole />

      {/* Performance Monitor: Alt+~, above everything, on every screen */}
      <PerfMonitorHost bindings={keybindings} />

      {/* First-run crash reporting consent dialog. Renders only when the
          persisted `crash_reporting_consent` setting is `null` (the user
          has never been asked). Self-dismisses on either choice. Held off
          the landing screen and the setup wizard (the wizard's Welcome step
          asks the same question inline); a wizard closed without an answer
          leaves consent null, so the dialog shows once it is gone. */}
      {!showLanding && !onboardingActive && <CrashReportingConsent />}

      {/* Resume-from-progress prompt. Set by handlePlayStream when the
          target has a non-trivial saved timeOffset; the user picks
          Resume / Start over and the modal vanishes. Auto-resumes
          after 15 s of inaction. */}
      <ResumePrompt pending={pendingResume} />
    </div>
    </NotificationsProvider>
    </LibraryProvider>
    </ThemeEngine>
  );
}


