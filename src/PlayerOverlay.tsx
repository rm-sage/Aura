// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import Tooltip from "./Tooltip";
import SubtitlePicker from "./SubtitlePicker";
import type { StreamHash } from "./subtitleExtras";
import CinemaSuiteBase from "./CinemaSuite";
import ImageLoader from "./ImageLoader";
import type { ActiveScrobbleTarget } from "./useScrobble";
import type { AddonEntry, ExternalSubtitle, LibraryItem, TrackEntry, VideoEntry } from "./types";
import EpisodePanel from "./EpisodePanel";
import { formatAbsoluteEpisode } from "./storyArcs";
import { useEpisodeChapterLabel } from "./mangaChapters";
import { setTitleState, titleStateKey } from "./titleState";
import { pickDefaultAudio, toLang2, type ScoringMeta } from "./audioScoring";
import { bindingMatches, isTypingTarget, parseBinding, prettyBinding } from "./useKeybindings";
import { PLAYER_STACK_WIDTH, playerStackBaseTop, publishPlayerStackTop } from "./playerStack";
import { loadAuraSettings, saveAuraSettings, settingsChangeIncludes, type AuraSettings } from "./auraSettings";
import AniSkipMenu from "./AniSkipMenu";
import { skipConfidenceInfo, skipHeldReason, skipKindLabel, skipSourceLabel } from "./skipSource";
import SkipConfidenceBadge, { SKIP_CONFIDENCE_TEXT, SkipConfidenceIcon } from "./SkipConfidenceBadge";
import type { HandledWindow, SkipBasis, SkipHold, SkipMode, SkipModes } from "./skipWindows";
import { handledIn, skipKindGroup } from "./skipWindows";
import { useSkipMatchRows, type SkipMatchKind, type SkipMatchRow } from "./skipMatchProgress";
import SubtitleSyncPanel, { type SyncAnchorPair } from "./SubtitleSyncPanel";
import { MenuTrackerCtx, useMenuOpenSync, type MenuTracker } from "./menuTracker";
import {
  PlayerMenuButton, PlayerMenuChip, PlayerMenuDivider, PlayerMenuPanel, PlayerMenuRow,
  PlayerMenuSection, PlayerMenuSlider, PlayerMenuToggle, MenuCheckIcon, useMenuEscape, useMenuWheelScroll,
} from "./playerMenu";
import { recommendUpscaler } from "./upscalerRecommend";
import { noteEndingAutoSkipSeek } from "./nextUpGate";
import { ACTION_BUTTON, ACTION_ICON, KeyHint, SkipIcon } from "./NextUpCta";
import { copyTextToClipboard } from "./clipboard";
import { isSubtitlesOff } from "./languages";
import { useRealGlass } from "./realGlass";
import { subtitleLiftTarget, SUB_LIFT_FALLBACK } from "./subtitleLift";
import { PlaybackTimeView, getPlaybackTime, usePlaybackClock, usePlaybackTime } from "./playbackClock";
import { hoverThumb } from "./hoverThumbs";
import { useWatchTogether } from "./watchTogether/useWatchTogether";
import { publishLocalTracks } from "./watchTogether/store";
import { trackRef, findTrackMatch, describeTrack, setTrackMatchOffer } from "./watchTogether/trackMatch";

// Max volume the slider / wheel / keys can reach. mpv's `volume-max` init option
// (engine.rs) must match. >100 is a soft boost (~+3.5 dB at 150) for quiet
// sources; the DEFAULT stays 50 so nothing is loud until the user opts in.
export const VOLUME_MAX = 150;

// Stable empty track list. Shared identity matters: it is what the track-list
// state falls back to while the current file's list has not been read yet, and
// a fresh [] each render would re-fire every useMemo / effect keyed on it.
const EMPTY_TRACKS: TrackEntry[] = [];

/** "Host: Japanese audio · English subtitles" for the match offer. */
function getHostTracksLabel(h: { audio: { lang: string | null; title: string | null } | null;
  sub: { lang: string | null; title: string | null } | null; subOff: boolean } | null): string {
  if (!h) return "";
  const parts: string[] = [];
  if (h.audio) parts.push(`${describeTrack(h.audio)} audio`);
  parts.push(h.subOff || !h.sub ? "no subtitles" : `${describeTrack(h.sub)} subtitles`);
  return `Host: ${parts.join(" · ")}`;
}

/** Does a subtitle track's language tag satisfy the preferred language?
 *
 *  Both sides are normalized to a 2-letter code first, because the two ends
 *  disagree on shape in practice: embedded mpv tracks tag themselves 639-2
 *  ("eng"), addon-supplied externals are almost always 2-letter ("en"), and a
 *  saved per-title pick stores whichever the user happened to click. A bare
 *  prefix test matched "eng" against "en" but NOT "en" against "eng", so a
 *  per-title choice made on an embedded track silently stopped matching the
 *  external list. The prefix test is kept as a fallback so a 3-letter code
 *  missing from the ISO table behaves exactly as it did before. */
function subLangMatches(lang: string | null | undefined, pref: string): boolean {
  if (!pref) return false;
  const raw = (lang ?? "").toLowerCase();
  const prefNorm = toLang2(pref) ?? pref;
  const langNorm = toLang2(raw);
  if (langNorm && langNorm === prefNorm) return true;
  return raw.startsWith(pref);
}

/** An external subtitle's menu title before any `#N` suffix: the addon's own
 *  label, else `Addon · LANG`. */
function externalBaseTitle(s: ExternalSubtitle): string {
  return s.label ? s.label : `${s.addon_name}${s.lang ? ` · ${s.lang.toUpperCase()}` : ""}`;
}

/** A negative menu id for an external subtitle that depends on its url alone
 *  (FNV-1a over the url, 30 bits), so it survives App replacing the list. */
function externalSubId(url: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < url.length; i++) {
    h ^= url.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return -1 - ((h >>> 0) & 0x3fffffff);
}

// ---------------------------------------------------------------------------
// Menu-open tracker — child menus (TrackMenu, SpeedMenu, ShaderPicker,
// MoreMenu) call `useMenuOpenSync(open)` so the overlay can:
//   • freeze auto-hide while any menu is up (controls stay visible),
//   • swallow a click on the video region whose only effect was to close a
//     menu (so the user doesn't accidentally toggle pause on dismissal).
// ---------------------------------------------------------------------------

// The open-menu counter (MenuTrackerCtx + useMenuOpenSync) lives in
// ./menuTracker so sibling panels rendered outside this module can join the
// same coordination without importing back into PlayerOverlay.

/** openUrl wrapper — wrapped in try/catch so a missing permission can
 *  never crash the app. (Clipboard copy: ./clipboard#copyTextToClipboard.) */

async function openExternalUrl(url: string): Promise<boolean> {
  try {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(url);
    return true;
  } catch (e) {
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
      return true;
    } catch (e2) {
      console.error("open url failed", e, e2);
      return false;
    }
  }
}

/** Fire a transient toast over the player. Anyone can call this — the
 *  PlayerOverlay component subscribes via an event listener and renders
 *  the visual feedback. */
export function fireToast(message: string) {
  window.dispatchEvent(
    new CustomEvent("aura:player-toast", { detail: { message } }),
  );
}

// ---------------------------------------------------------------------------
// PlayerOverlay — z-[9999] full-screen container that renders ONLY when a
// stream is active. Background is strictly transparent so the native MPV
// window painted behind the webview is visible.
// ---------------------------------------------------------------------------

// ── Icons ────────────────────────────────────────────────────────────────
const PlayIcon = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M8 5v14l11-7z" />
  </svg>
);
const PauseIcon = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" />
  </svg>
);
const ReplayIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z" />
  </svg>
);
const ForwardIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden style={{ transform: "scaleX(-1)" }}>
    <path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z" />
  </svg>
);
const VolumeMaxIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
  </svg>
);
const VolumeMidIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M7 9v6h4l5 5V4l-5 5H7zm9.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z" />
  </svg>
);
const VolumeMuteIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z" />
  </svg>
);
const SubsIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 1.99-.9 1.99-2L22 6c0-1.1-.9-2-2-2zM4 12h4v2H4v-2zm10 6H4v-2h10v2zm6 0h-4v-2h4v2zm0-4H10v-2h10v2z" />
  </svg>
);
const ShaderIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M12 3c-4.97 0-9 4.03-9 9s4.03 9 9 9 9-4.03 9-9-4.03-9-9-9zm0 16c-3.86 0-7-3.14-7-7s3.14-7 7-7 7 3.14 7 7-3.14 7-7 7zm-1-11h2v6h-2zm0 8h2v2h-2z" />
  </svg>
);
// The same Material back arrow DetailView and CatalogPageView draw.
const BackIcon = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20z" />
  </svg>
);
const FullscreenIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" />
  </svg>
);
const PanscanIcon = () => (
  // Distinct from FullscreenIcon's corner-brackets motif: a horizontal
  // screen frame (the visible viewport) with a TALLER filled rectangle
  // overflowing top and bottom (the video, which gets cropped to fill
  // the screen's constrained axis). Reads as "video is bigger than
  // screen → fill by cropping" — exactly what panscan does — and is
  // immediately visually different from fullscreen's outward-pointing
  // corner-bracket motif.
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {/* Outer letterbox / viewport rectangle */}
    <rect x="2.5" y="7" width="19" height="10" rx="1.2" />
    {/* Inner video frame — taller than the viewport (overflows top + bottom) */}
    <rect x="6" y="3.5" width="12" height="17" rx="1" fill="currentColor"
          fillOpacity="0.42" stroke="none" />
    <rect x="6" y="3.5" width="12" height="17" rx="1" />
  </svg>
);
const ExitFullscreenIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z" />
  </svg>
);
const SpeedIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M20.38 8.57l-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83z" />
  </svg>
);
const AudioIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M12 3v9.28c-.47-.17-.97-.28-1.5-.28C8.01 12 6 14.01 6 16.5S8.01 21 10.5 21c2.31 0 4.2-1.75 4.45-4H15V6h4V3h-7z" />
  </svg>
);
const MoreIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z" />
  </svg>
);
const CopyIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z" />
  </svg>
);
const DownloadIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z" />
  </svg>
);
const LoudnormIcon = () => (
  // Compact audio-level bars — four vertical bars at varying heights
  // suggesting "evened out" levels. Visually distinct from VolumeIcon's
  // speaker glyph.
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <rect x="3"  y="10" width="3" height="8" rx="0.5" />
    <rect x="8"  y="6"  width="3" height="12" rx="0.5" />
    <rect x="13" y="8"  width="3" height="10" rx="0.5" />
    <rect x="18" y="11" width="3" height="7"  rx="0.5" />
  </svg>
);

// playback-update re-renders PlayerOverlay about 30 times a second. The bar's
// menus, the picker and the OSD are memoized so they skip those renders, which
// only works if their props keep their identity: hence the hoisted icon
// elements below and `useLatestCallback` for the inline handlers.
const AUDIO_ICON_EL = <AudioIcon />;
const SUBS_ICON_EL = <SubsIcon />;
const CinemaSuite = memo(CinemaSuiteBase);

/** A function whose identity never changes but which always runs the latest
 *  `fn` (the ref is refreshed after every commit, before any handler can
 *  fire). For event handlers handed to a memoized child. */
function useLatestCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => { ref.current = fn; });
  return useCallback((...args: A) => ref.current(...args), []);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmt(secs: number): string {
  if (!isFinite(secs) || secs < 0) return "0:00";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function useAutoHide(
  delayMs = 3000,
  forceVisible = false,
  silentWakeCodes: readonly string[] = [],
  /** While true, a (re)start of the timer does not show the chrome: only real
   *  input does, and that input clears it (`onQuietEnd`). The Watch Party
   *  start uses it, so the stream begins with no controls over it. */
  quietRef?: { current: boolean },
  onQuietEnd?: () => void,
): boolean {
  const [visible, setVisible] = useState(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Hold silentWakeCodes in a ref so changing the prop doesn't tear down
  // and re-add the window listeners every render.
  const silentRef = useRef(silentWakeCodes);
  silentRef.current = silentWakeCodes;
  const onQuietEndRef = useRef(onQuietEnd);
  onQuietEndRef.current = onQuietEnd;
  // The pointer's last screen position: Chromium sends a mousemove with an
  // unmoved pointer when the page changes under it (the waiting room going
  // away), and that must not end a quiet start.
  const pointerRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    // Toggling `cursor: ''` on the root only loses to descendants that
    // declare their own (cursor-pointer on click targets, etc.) — so the
    // mouse stayed visible even when the rest of the UI faded. The
    // `aura-cursor-hidden` class on <html> applies `cursor: none
    // !important` to every descendant via the rule in App.css; show
    // the cursor by removing the class.
    const setCursorHidden = (hidden: boolean) => {
      const root = document.documentElement;
      if (hidden) root.classList.add("aura-cursor-hidden");
      else root.classList.remove("aura-cursor-hidden");
    };
    if (forceVisible) {
      setVisible(true);
      setCursorHidden(false);
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      return () => setCursorHidden(false);
    }
    // mousemove fires every frame while the pointer moves. Each wake used to
    // call setVisible(true) and re-arm the timer; with playback-update keeping
    // the overlay's update queue busy, React could not bail out of the no-op
    // setState eagerly, so moving the mouse re-ran the whole overlay body
    // every frame. Now a wake only stamps the time; the state and cursor class
    // change on a real show, and the one timer re-arms itself for whatever is
    // left, so the bar still hides exactly `delayMs` after the last activity.
    let shown = false; // false: the first wake() below re-asserts both
    let last = 0;
    const fire = () => {
      const left = delayMs - (performance.now() - last);
      if (left > 0) {
        timer.current = setTimeout(fire, left);
        return;
      }
      timer.current = null;
      shown = false;
      setVisible(false);
      setCursorHidden(true);
    };
    const wake = () => {
      last = performance.now();
      if (!shown) {
        shown = true;
        setVisible(true);
        setCursorHidden(false);
      }
      if (!timer.current) timer.current = setTimeout(fire, delayMs);
    };
    const wakeFromKey = (e: KeyboardEvent) => {
      // Suppress wake for caller-listed codes — used so volume arrow
      // keys don't fade the controls back in (the user gets a transient
      // toast instead, matching mousewheel behaviour).
      if (silentRef.current.includes(e.code)) return;
      onInput();
    };
    const onMove = (e: MouseEvent) => {
      if (quietRef?.current) {
        // While quiet the first move only sets the anchor (the listeners were
        // not attached while the room held the pause, so the unmoved move
        // Chromium sends when the cover goes has nothing to compare with),
        // and later moves are measured from it, so a slow drift adds up.
        const at = pointerRef.current;
        if (!at) {
          pointerRef.current = { x: e.screenX, y: e.screenY };
          return;
        }
        if (Math.abs(e.screenX - at.x) + Math.abs(e.screenY - at.y) < 3) return;
      }
      onInput();
    };
    // Real input: it ends a quiet start, then shows the chrome as ever.
    const onInput = () => {
      if (quietRef?.current) {
        quietRef.current = false;
        onQuietEndRef.current?.();
      }
      wake();
    };
    if (quietRef?.current) {
      // A quiet start: hidden, cursor too, until the user does something.
      pointerRef.current = null;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      setVisible(false);
      setCursorHidden(true);
    } else {
      wake();
    }
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mousedown", onInput);
    window.addEventListener("keydown", wakeFromKey);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mousedown", onInput);
      window.removeEventListener("keydown", wakeFromKey);
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      setCursorHidden(false);
    };
    // quietRef is a ref: reading it at (re)start is the point.
  }, [delayMs, forceVisible, quietRef]);

  return visible;
}

/** True once a surface that fades out with `visible` is fully gone (`ms`: its
 *  fade plus a beat), and false again in the very render that shows it. A timer,
 *  not `transitionend`: that never fires for a bar that starts hidden. */
function useFadedOut(visible: boolean, ms: number): boolean {
  const [faded, setFaded] = useState(false);
  useEffect(() => {
    if (visible) { setFaded(false); return; }
    const t = setTimeout(() => setFaded(true), ms);
    return () => clearTimeout(t);
  }, [visible, ms]);
  return faded && !visible;
}

// ---------------------------------------------------------------------------
// ShaderPicker — talks directly to the cinema commands.
// ---------------------------------------------------------------------------

interface ShaderProfileInfo {
  id: number;
  name: string;
  requires_file: string | null;
  description: string;
}

// Anime4K profile ids in the order the user wants them shown in the
// submenu (A → B → C → A+A → B+B → C+C). Maps each id to the keybind
// action whose chord (from `settings.keybindings`) is shown next to
// the entry in small subtle font. Profile id 1 (the legacy single-
// shader "Anime4K") is INTENTIONALLY hidden from the picker — it
// produced essentially no visible improvement, and the v4 reference
// modes below replace it. The id is preserved in cinema.rs for
// back-compat with persisted per-title state that still references it.
const ANIME4K_DISPLAY_ORDER = [7, 8, 11, 9, 10, 12] as const;
const ANIME4K_ID_SET = new Set<number>(ANIME4K_DISPLAY_ORDER);
const ANIME4K_ACTION_BY_ID: Record<number, string> = {
  7: "anime4k-a",
  8: "anime4k-b",
  9: "anime4k-aa",
  10: "anime4k-bb",
  11: "anime4k-c",
  12: "anime4k-cc",
};
const HIDDEN_PROFILE_IDS = new Set<number>([1]);

// Minimum interval between shader switches. MPV's GLSL chain rebuilds
// on every change-list call; firing them faster than this can land
// concurrent rebuilds inside libmpv's renderer and cause visible
// stutter, brief frame drops, or in extreme cases the "shaders stop
// applying until next loadfile" symptom. 220 ms is well above the
// ~80 ms a chain-rebuild typically takes on the user's hardware,
// while still feeling responsive to a deliberate single keypress.
// Module-scope so all entry points (button clicks, cycle hotkey,
// Ctrl+1..6 chord keybinds) share the same gate without prop drilling.
const SHADER_SWITCH_MIN_INTERVAL_MS = 220;
let lastShaderSwitchAt = 0;

/** The `.aura-rec-trace` cycle (App.css), in ms. */
const REC_TRACE_PERIOD_MS = 4800;
/** A negative delay that puts an element's trace on the shared clock, so the
 *  pill and the menu's Rec. tags light up together. Taken when the class goes
 *  on: a CSS animation's clock starts when it is applied. */
function recTraceDelay(): React.CSSProperties {
  return { ["--aura-rec-delay" as string]: `${-(performance.now() % REC_TRACE_PERIOD_MS)}ms` };
}
const REC_HIGHLIGHT_KEYS = new Set<keyof AuraSettings>(["upscalerRecHighlight"]);

/** A "Recommended" / "Rec." tag, traced while the pill is. The delay is taken
 *  once when the trace goes on: a new one each render would jump its phase. */
function RecChip({ traced, title, children }: {
  traced: boolean; title?: string; children: React.ReactNode;
}) {
  const style = useMemo(() => (traced ? recTraceDelay() : undefined), [traced]);
  return (
    <PlayerMenuChip tone="good" title={title} className={traced ? "aura-rec-trace" : undefined} style={style}>
      {children}
    </PlayerMenuChip>
  );
}

const ShaderPicker = memo(function ShaderPicker({ activeTarget, loadKey, isAnime, readGate, controlsVisible }: {
  activeTarget: ActiveScrobbleTarget | null;
  /** The overlay's per-load key (title, stream url, reload nonce): a source
   *  switch or a recovery reload keeps the title but can change the size. */
  loadKey: string;
  /** Anime or live action, for the "Recommended" tag. */
  isAnime: boolean;
  /** Safe to read the video's size: duration known, first frame shown, not
   *  buffering or seeking (the same gate as the stats OSD, landmine 3). */
  readGate: boolean;
  /** The bar hides with opacity only, so the trace would otherwise animate
   *  every frame for the whole of playback. */
  controlsVisible: boolean;
}) {
  const [open, setOpen] = useState(false);
  useMenuEscape(open, setOpen);
  // The playing video's display size (never polled), for the "Recommended"
  // tag: read once per title as soon as it is safe, so the pill can show a
  // recommendation before the menu was ever opened, and again on each open,
  // since a source switch can change it. 0 while unknown.
  const [videoSize, setVideoSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const sizeKnownRef = useRef(false);
  // The rainbow trace on a recommendation nobody has taken up yet.
  const [recHighlightOn, setRecHighlightOn] = useState(() => loadAuraSettings().upscalerRecHighlight);
  useEffect(() => {
    const sync = (e: Event) => {
      if (settingsChangeIncludes(e, REC_HIGHLIGHT_KEYS)) {
        setRecHighlightOn(loadAuraSettings().upscalerRecHighlight);
      }
    };
    window.addEventListener("aura:settings-changed", sync);
    return () => window.removeEventListener("aura:settings-changed", sync);
  }, []);
  const [profiles, setProfiles] = useState<ShaderProfileInfo[]>([]);
  const [active, setActive] = useState(0);
  const [keybindings, setKeybindings] = useState<Record<string, string>>({});
  const [anime4kSubOpen, setAnime4kSubOpen] = useState(false);
  const [submenuPos, setSubmenuPos] = useState<{ left: number; bottom: number; maxBody: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const anime4kRowRef = useRef<HTMLButtonElement>(null);
  // Refs to the portal-rendered Anime4K submenu so the click-outside
  // detector can recognise it as part of the picker even though
  // createPortal places it under document.body, outside `ref.current`.
  // Without this, a mousedown on a submenu button triggers the outside
  // handler, unmounts the picker, and the button's click event never
  // reaches `select()` — clicking Anime4K modes silently no-op'd.
  const anime4kPortalRef = useRef<HTMLDivElement>(null);
  // Timer that delays the submenu close so the cursor can cross the
  // small gap between the parent row and the portal-rendered submenu
  // without triggering mouseleave-driven dismissal.
  const closeTimerRef = useRef<number | null>(null);
  // True when the submenu opened to the LEFT of the picker: the cursor then
  // crosses the whole picker to reach it, so the close delay is longer.
  const submenuLeftRef = useRef(false);
  useMenuOpenSync(open);

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current != null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => {
      setAnime4kSubOpen(false);
      closeTimerRef.current = null;
    }, submenuLeftRef.current ? 700 : 220);
  }, [cancelClose]);

  const openSubmenu = useCallback(() => {
    cancelClose();
    const row = anime4kRowRef.current;
    if (row) {
      // Beside the Upscaler panel: to its right when the window has room
      // (matching the row's chevron), else to its left, since the pill sits
      // near the right end of the bar and a 320 px panel ran off-screen at
      // 1280 px. Bottom-anchored to the panel so it grows upward like every
      // docked menu and never runs past the bottom of the window.
      const panel = row.closest("[data-player-menu-panel]") ?? row;
      const pr = panel.getBoundingClientRect();
      const W = 320;
      const GAP = 8;
      const fitsRight = pr.right + GAP + W <= window.innerWidth - GAP;
      submenuLeftRef.current = !fitsRight;
      const left = fitsRight ? pr.right + GAP : Math.max(GAP, pr.left - GAP - W);
      const bottomEdge = Math.min(pr.bottom, window.innerHeight - GAP);
      setSubmenuPos({
        left,
        bottom: window.innerHeight - bottomEdge,
        // The title row is about 46 px; the body takes what is left above.
        maxBody: Math.max(140, bottomEdge - GAP - 46),
      });
    }
    setAnime4kSubOpen(true);
  }, [cancelClose]);

  // Close the submenu and clear any pending timer when the parent
  // picker itself closes.
  useEffect(() => {
    if (!open) {
      cancelClose();
      setAnime4kSubOpen(false);
    }
  }, [open, cancelClose]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  // A new title, stream or reload: the old size says nothing about the next
  // one. Declared before the read so it runs first in the same commit; the
  // read then waits for readGate to come back for the new load.
  useEffect(() => {
    sizeKnownRef.current = false;
    setVideoSize({ w: 0, h: 0 });
  }, [loadKey]);

  useEffect(() => {
    if (!readGate || (!open && sizeKnownRef.current)) return;
    let cancelled = false;
    const num = (name: string) =>
      invoke<number>("get_property", { name, format: "int64" }).catch(() => 0);
    Promise.all([num("dwidth"), num("dheight")]).then(([w, h]) => {
      if (cancelled) return;
      const size = { w: Number(w) || 0, h: Number(h) || 0 };
      sizeKnownRef.current = size.w > 0 && size.h > 0;
      setVideoSize(size);
    });
    return () => { cancelled = true; };
  }, [open, readGate]);

  useEffect(() => {
    invoke<ShaderProfileInfo[]>("list_shader_profiles").then(setProfiles).catch(() => {});
    invoke<number>("get_shader_profile").then(setActive).catch(() => {});
  }, []);

  // Pull current keybindings so the submenu can show each Anime4K
  // mode's chord. Refresh on `aura:keybindings-changed` so a Settings
  // remap reflects immediately without a player restart, and on
  // `aura:settings-changed` for a rebind that arrives by cloud pull.
  useEffect(() => {
    const refresh = () => {
      invoke<{ keybindings?: Record<string, string> }>("get_settings")
        .then((s) => setKeybindings(s?.keybindings ?? {}))
        .catch(() => {});
    };
    refresh();
    window.addEventListener("aura:keybindings-changed", refresh);
    window.addEventListener("aura:settings-changed", refresh);
    return () => {
      window.removeEventListener("aura:keybindings-changed", refresh);
      window.removeEventListener("aura:settings-changed", refresh);
    };
  }, []);

  // Apply persisted shader for this title (if any) once the profile list
  // is known. The saved value is the profile NAME so it's stable across
  // renumbering — we look it up against the current profile list and
  // call set_shader_profile with the matching id.
  useEffect(() => {
    if (!activeTarget || profiles.length === 0) return;
    let cancelled = false;
    import("./titleState").then(({ getTitleState }) => {
      getTitleState(activeTarget.media_type, titleStateKey(activeTarget)).then((st) => {
        if (cancelled) return;
        const match = st?.shader ? profiles.find((p) => p.name === st.shader) : null;
        if (!match) {
          // No saved profile for this title: clear whatever the PREVIOUS title
          // left applied. `glsl-shaders` is a global mpv option and survives
          // loadfile, and this effect only ever applied, never un-applied, so
          // an Anime4K chain picked on an anime stayed active on the next
          // live-action film. Profile 0 is the empty chain, so this resolves
          // to a `change-list glsl-shaders clr` and never hands a path to
          // set_property (landmine 8).
          invoke<number>("get_shader_profile")
            .then((cur) => {
              if (cancelled || cur === 0) return;
              invoke("set_shader_profile", { profile: 0 })
                .then(() => setActive(0))
                .catch(() => {});
            })
            .catch(() => {});
          return;
        }
        invoke("set_shader_profile", { profile: match.id })
          .then(() => setActive(match.id))
          .catch(() => {});
      });
    });
    return () => { cancelled = true; };
  }, [activeTarget, profiles]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      // The Anime4K submenu lives in a portal under document.body so
      // a click on one of its rows isn't inside ref.current. Without
      // this second check the mousedown closes the picker before the
      // submenu button's click event fires, and the row appears dead.
      const insidePicker = ref.current?.contains(target);
      const insidePortal = anime4kPortalRef.current?.contains(target);
      if (!insidePicker && !insidePortal) setOpen(false);
    };
    window.addEventListener("mousedown", handler);
    return () => window.removeEventListener("mousedown", handler);
  }, [open]);

  const select = useCallback(async (id: number) => {
    // Single throttle gate for every shader-switch entry point: row
    // clicks, the cycle hotkey, and the Ctrl+1..6 chords (which
    // dispatch `aura:set-shader` and re-enter this same function).
    // Module-scoped timestamp so the gate spans component remounts
    // and multiple call sites without state plumbing.
    const now = Date.now();
    if (now - lastShaderSwitchAt < SHADER_SWITCH_MIN_INTERVAL_MS) {
      return;
    }
    lastShaderSwitchAt = now;
    try {
      await invoke("set_shader_profile", { profile: id });
      setActive(id);
      const name = profiles.find((p) => p.id === id)?.name ?? "None";
      fireToast(id === 0 ? "Upscaler off" : `Upscaler · ${name}`);
      if (activeTarget && name) {
        setTitleState(activeTarget.media_type, titleStateKey(activeTarget), { shader: name });
      }
    } catch (e) {
      console.error("Shader switch failed", e);
      // Surface the actual reason (first line, capped) so a failure is
      // actionable instead of a generic toast — e.g. "Shader file not found …".
      const reason = String(e).replace(/^Error:\s*/i, "").split("\n")[0].trim().slice(0, 90);
      fireToast(reason ? `Upscaler failed: ${reason}` : "Upscaler failed");
    }
    setOpen(false);
  }, [profiles, activeTarget]);

  useEffect(() => {
    const onCycle = () => {
      // The legacy "Anime4K" profile (id 1) is hidden from the picker
      // because its v4 replacements (ids 7-12) supersede it. The cycle
      // hotkey was iterating the raw profile list, so pressing S could
      // still land on the hidden id with no UI representation. Filter
      // to the same set the picker actually shows.
      const cyclable = profiles.filter((p) => !HIDDEN_PROFILE_IDS.has(p.id));
      if (cyclable.length === 0) return;
      const i = cyclable.findIndex((p) => p.id === active);
      const next = cyclable[(i + 1) % cyclable.length];
      select(next.id);
    };
    window.addEventListener("aura:cycle-shader", onCycle);
    return () => window.removeEventListener("aura:cycle-shader", onCycle);
  }, [profiles, active, select]);

  // Keybind shortcuts (Ctrl+1..6 / Ctrl+0) dispatch `aura:set-shader`
  // with a profile id and let this listener route through `select()`,
  // so the throttle gate, MPV invoke, pill update, toast, and per-
  // title persistence all happen in exactly one place. Without this
  // funnel the pill's `active` state would drift on chord switches
  // and a fast double-tap could land two concurrent change-list
  // rebuilds in libmpv.
  useEffect(() => {
    const onSetShader = (e: Event) => {
      const detail = (e as CustomEvent<{ profileId?: number }>).detail;
      if (!detail || typeof detail.profileId !== "number") return;
      void select(detail.profileId);
    };
    window.addEventListener("aura:set-shader", onSetShader);
    return () => window.removeEventListener("aura:set-shader", onSetShader);
  }, [select]);

  // The profile the menu tags "Recommended" for what is playing
  // (upscalerRecommend.ts). The screen height is in physical pixels, since
  // that is what the video is scaled to in fullscreen.
  const recommended = useMemo(() => {
    const rec = recommendUpscaler({
      anime: isAnime,
      videoWidth: videoSize.w,
      videoHeight: videoSize.h,
      screenHeight: window.screen.height * (window.devicePixelRatio || 1),
    });
    // Only a profile this build lists (a missing id would tag nothing).
    return rec && profiles.some((p) => p.id === rec.profileId) ? rec : null;
  }, [isAnime, videoSize, profiles]);

  // A recommendation the user has not taken up: no upscaler is on and one is
  // recommended. The pill and every Rec. tag then carry the trace, so the
  // tags read as the reason the pill lit up.
  const highlightRec = recHighlightOn && active === 0
    && recommended != null && recommended.profileId !== 0;
  // The pill animates only while it can be seen (the menu's tags mount only
  // while it is open). Taken when the trace goes on (see recTraceDelay), so a
  // pill brought back with the controls rejoins the shared clock; the menu's
  // tags mount later and take their own from the same clock.
  const traceOn = highlightRec && (controlsVisible || open);
  const pillTraceStyle = useMemo(() => (traceOn ? recTraceDelay() : undefined), [traceOn]);
  const recChip = (label: React.ReactNode) => (
    <RecChip traced={highlightRec} title={recommended?.reason}>{label}</RecChip>
  );
  const toggleRecHighlight = () => {
    saveAuraSettings({ ...loadAuraSettings(), upscalerRecHighlight: !recHighlightOn });
  };

  const recommendedTrailing = (id: number) =>
    id === recommended?.profileId ? (
      <span className="flex-shrink-0 flex items-center gap-2">
        {recChip("Recommended")}
        {id === active && <MenuCheckIcon />}
      </span>
    ) : undefined;

  // Compact label for the upscaler pill on the control bar. For
  // Anime4K profiles (ids 7–12) the pill collapses "Anime4K Mode A+A"
  // → "Anime4K (A+A)" to fit in the limited space without losing the
  // mode identifier the user just selected. Other profiles render
  // their full name.
  const activeName = (() => {
    const p = profiles.find((q) => q.id === active);
    if (!p) return "None";
    if (ANIME4K_ID_SET.has(p.id)) {
      const tag = p.name.replace(/^Anime4K\s+(?:Mode\s+)?/, "");
      return `Anime4K (${tag})`;
    }
    return p.name;
  })();

  return (
    // mx-2.5: every other control is a 40 px circle whose glyph sits 10 px
    // inside its edge, so the bar's 6 px gap reads as 26 px between glyphs.
    // This pill's border IS its visible edge; without the margin it sat
    // 10 px closer to its neighbours than anything else on the bar.
    <div ref={ref} className="relative flex-shrink-0 mx-2.5">
      <button
        onClick={() => setOpen((v) => !v)}
        title={highlightRec ? `Upscaler: ${recommended.reason}` : "Upscaling / Shader Profile"}
        style={pillTraceStyle}
        // A glass item (glass-misc.css .aura-player-pill gives it its resting
        // rim): open or on is marked with is-selected, which the GLASS SYSTEM
        // draws as an accent wash in Frosted and a raised face in Liquid.
        className={`aura-glass-item aura-player-pill flex items-center gap-1.5 px-2.5 py-1.5 rounded-full
                    text-xs font-medium ${traceOn ? "aura-rec-trace" : ""}
                    ${open || active !== 0 ? "is-selected" : "text-white/60 hover:text-white/85"}`}
      >
        <ShaderIcon />
        <span className="font-mono tracking-wider">{activeName}</span>
      </button>

      {open && profiles.length > 0 && (() => {
        const visibleProfiles = profiles.filter(
          (p) => !HIDDEN_PROFILE_IDS.has(p.id) && !ANIME4K_ID_SET.has(p.id),
        );
        const noneEntry = visibleProfiles.find((p) => p.id === 0);
        const otherEntries = visibleProfiles.filter((p) => p.id !== 0);
        const anime4kProfiles = ANIME4K_DISPLAY_ORDER
          .map((id) => profiles.find((p) => p.id === id))
          .filter((p): p is ShaderProfileInfo => Boolean(p));
        const anime4kActive = ANIME4K_ID_SET.has(active);
        const activeAnime4k = anime4kProfiles.find((p) => p.id === active);
        const recAnime4k = recommended != null && ANIME4K_ID_SET.has(recommended.profileId)
          ? anime4kProfiles.find((p) => p.id === recommended.profileId)
          : undefined;

        const renderRow = (p: ShaderProfileInfo) => (
          <PlayerMenuRow
            key={p.id}
            label={p.name}
            description={p.description}
            selected={p.id === active}
            onClick={() => select(p.id)}
            trailing={recommendedTrailing(p.id)}
          />
        );

        return (
          <PlayerMenuPanel
            title="Upscaler"
            meta={activeName}
            width="w-[340px]"
            footer={recommended?.reason}
          >
            {noneEntry && renderRow(noneEntry)}

            {/* Anime4K parent: hovering (or clicking) opens the modes submenu,
                which pops out to the right through a portal so the body's
                overflow-y-auto cannot clip it. A short close delay lets the
                cursor cross the gap between parent and submenu. */}
            {anime4kProfiles.length > 0 && (
              <PlayerMenuRow
                rowRef={anime4kRowRef}
                onMouseEnter={openSubmenu}
                onMouseLeave={scheduleClose}
                onClick={openSubmenu}
                ariaHasPopup
                ariaExpanded={anime4kSubOpen}
                selected={anime4kActive}
                label="Anime4K"
                description="For anime and cartoons. Match the mode to the video: A for 1080p, B for 720p, C for 480p or DVD."
                trailing={
                  <span className="flex-shrink-0 flex items-center gap-2">
                    {recAnime4k && recAnime4k.id !== active
                      && recChip(recAnime4k.name.replace(/^Anime4K\s+(?:Mode\s+)?/, "Rec. "))}
                    {anime4kActive && (
                      <PlayerMenuChip tone="accent">
                        {activeAnime4k?.name.replace("Anime4K ", "") ?? "Active"}
                      </PlayerMenuChip>
                    )}
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                         strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden
                         className={anime4kActive ? "" : "text-white/60"}>
                      <path d="M9 6l6 6-6 6" />
                    </svg>
                  </span>
                }
              />
            )}

            {otherEntries.map(renderRow)}

            <PlayerMenuDivider />
            <PlayerMenuToggle
              label="Highlight the recommendation"
              title="While a profile is recommended and no upscaler is on, a light traces the Upscaler button and the Rec. tags. It stays still when reduced motion is on."
              on={recHighlightOn}
              onToggle={toggleRecHighlight}
            />
          </PlayerMenuPanel>
        );
      })()}

      {anime4kSubOpen && submenuPos && createPortal(
        <PlayerMenuPanel
          panelRef={anime4kPortalRef}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
          position="fixed z-[10000]"
          style={{ bottom: submenuPos.bottom, left: submenuPos.left }}
          width="w-[320px]"
          title="Anime4K modes"
          maxBodyHeight={`${submenuPos.maxBody}px`}
        >
          {(() => {
            const anime4kProfiles = ANIME4K_DISPLAY_ORDER
              .map((id) => profiles.find((p) => p.id === id))
              .filter((p): p is ShaderProfileInfo => Boolean(p));
            return anime4kProfiles.map((p) => {
              const action = ANIME4K_ACTION_BY_ID[p.id];
              const chord = action ? keybindings[action] : "";
              const chordLabel = chord ? prettyBinding(chord) : "";
              const modeLabel = p.name.replace(/^Anime4K\s+/, "");
              return (
                <PlayerMenuRow
                  key={p.id}
                  label={modeLabel}
                  description={p.description}
                  selected={p.id === active}
                  onClick={() => { select(p.id); setAnime4kSubOpen(false); }}
                  trailing={chordLabel || p.id === active || p.id === recommended?.profileId ? (
                    <span className="flex-shrink-0 flex items-center gap-2">
                      {p.id === recommended?.profileId && recChip("Recommended")}
                      {chordLabel && <PlayerMenuChip>{chordLabel}</PlayerMenuChip>}
                      {p.id === active && <MenuCheckIcon />}
                    </span>
                  ) : undefined}
                />
              );
            });
          })()}
        </PlayerMenuPanel>,
        document.body,
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// PanscanButton — toggles MPV's `panscan` between 0.0 (default; letterbox /
// pillarbox) and 1.0 (zoom-and-crop the video to fill the viewport on its
// constrained axis). The on-screen button + the `toggle-panscan` keybind
// converge here via the `aura:toggle-panscan` event so the same flip happens
// either way and the active highlight stays in sync.
//
// Reset to off on stream change — MPV persists `panscan` across loadfile,
// so without this the previous stream's setting bleeds into the next one
// (e.g. a 21:9 movie's fill setting would re-apply to a 16:9 episode).
// ---------------------------------------------------------------------------

const PanscanButton = memo(function PanscanButton({ activeTarget }: { activeTarget: ActiveScrobbleTarget | null }) {
  const [on, setOn] = useState(false);

  useEffect(() => {
    setOn(false);
    invoke("set_panscan", { value: 0.0 }).catch(() => {});
  }, [activeTarget?.id]);

  const toggle = useCallback(() => {
    setOn((prev) => {
      const next = !prev;
      invoke("set_panscan", { value: next ? 1.0 : 0.0 })
        .then(() => fireToast(next ? "Fill screen on" : "Fill screen off"))
        .catch(() => fireToast("Panscan failed"));
      return next;
    });
  }, []);

  useEffect(() => {
    const onEvent = () => toggle();
    window.addEventListener("aura:toggle-panscan", onEvent);
    return () => window.removeEventListener("aura:toggle-panscan", onEvent);
  }, [toggle]);

  return (
    <Tooltip
      text="Fill Screen: zoom and crop to remove letterbox / pillarbox bars"
      pos="top"
      shortcut="Z"
    >
      <button
        onClick={toggle}
        aria-label={on ? "Disable fill screen" : "Enable fill screen"}
        aria-pressed={on}
        data-on={on}
        className="aura-bar-btn flex items-center justify-center w-10 h-10 rounded-full flex-shrink-0"
      >
        <PanscanIcon />
      </button>
    </Tooltip>
  );
});

// ---------------------------------------------------------------------------
// SubtitleStyleMenu — expose all six subtitle style settings inline from
// the player control bar, in addition to the deeper Settings page. Reuses
// the same backend round-trip (`update_settings` + `apply_subtitle_style`)
// so every change is reflected in MPV instantly.
// ---------------------------------------------------------------------------

interface SubStyle {
  subtitle_font_size: number;
  subtitle_position: number;
  subtitle_border_size: number;
  subtitle_color: string;
  subtitle_back_color: string;
  subtitle_font: string;
}

const SubtitleStyleMenu = memo(function SubtitleStyleMenu({ onOpenChange }: {
  /** Reports the menu's open state: while it is open the subtitle lift
   *  follows the Vertical position slider instead of the bar clamp. */
  onOpenChange?: (open: boolean) => void;
} = {}) {
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<SubStyle | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useMenuOpenSync(open);
  useMenuEscape(open, setOpen);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);
  useEffect(() => () => onOpenChangeRef.current?.(false), []);

  useEffect(() => {
    invoke<SubStyle>("get_settings").then(setStyle).catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const patch = useCallback(async (p: Partial<SubStyle>) => {
    if (!style) return;
    const next = { ...style, ...p };
    setStyle(next); // optimistic
    try {
      await invoke("update_settings", { patch: p });
      invoke("apply_subtitle_style").catch(() => {});
      // Fire the change event so PlayerOverlay's lift effect refreshes
      // its cached baseline. Without this the lift would clobber the
      // user's slider adjustment on the next controls-hide cycle.
      window.dispatchEvent(new CustomEvent("aura:settings-changed"));
    } catch { /* keep optimistic state */ }
  }, [style]);

  return (
    <div ref={ref} className="relative flex-shrink-0">
      <button
        onClick={() => setOpen((v) => !v)}
        title="Subtitle styling"
        data-on={open}
        className="aura-bar-btn flex items-center justify-center w-10 h-10 rounded-full flex-shrink-0"
      >
        <span className="font-bold text-[14px] tracking-tight">Aa</span>
      </button>

      {open && style && (
        <PlayerMenuPanel title="Subtitle style" width="w-[320px]" maxBodyHeight="70vh"
                         footer="Changes apply instantly and are saved to Settings">
          {/* Range goes 0..150 because MPV's sub-pos accepts up to 150;
              values >100 push subs below the natural frame baseline,
              useful when ASS scripts add their own margin and even
              with `ass-style-override=force` the subs land slightly
              above the true bottom edge. */}
          <PlayerMenuSlider
            label="Vertical position" value={style.subtitle_position} min={0} max={150}
            display={`${style.subtitle_position}%`}
            onChange={(v) => patch({ subtitle_position: v })}
          />
          <PlayerMenuSlider
            label="Font size" value={style.subtitle_font_size} min={20} max={100}
            onChange={(v) => patch({ subtitle_font_size: v })}
          />
          <PlayerMenuSlider
            label="Outline" value={style.subtitle_border_size} min={0} max={10}
            onChange={(v) => patch({ subtitle_border_size: v })}
          />
          <PlayerMenuDivider />
          <InlineHexInput
            label="Text colour"
            value={style.subtitle_color}
            onChange={(v) => patch({ subtitle_color: v })}
          />
          <InlineHexInput
            label="Background"
            value={style.subtitle_back_color}
            onChange={(v) => patch({ subtitle_back_color: v })}
          />
          <InlineTextInput
            label="Font family"
            value={style.subtitle_font}
            placeholder="default"
            onChange={(v) => patch({ subtitle_font: v })}
          />
        </PlayerMenuPanel>
      )}
    </div>
  );
});

function InlineHexInput({
  label, value, onChange,
}: { label: string; value: string; onChange: (v: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  const valid = /^#[0-9a-fA-F]{6,8}$/.test(draft);
  return (
    <div className="px-3 py-1.5">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="text-white/85 text-[13px]">{label}</span>
        <span
          aria-hidden
          className="w-5 h-5 rounded-md border border-white/20"
          style={{ background: valid ? draft : "transparent" }}
        />
      </div>
      <input
        type="text"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => valid && onChange(draft.trim())}
        onKeyDown={(e) => { if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur(); }}
        spellCheck={false}
        aria-label={label}
        className={`aura-glass-field w-full h-8 rounded-lg px-2.5 text-[13px] font-mono outline-none
                    ${draft !== value && !valid ? "is-invalid" : ""}`}
        style={{ color: "var(--text-primary)" }}
      />
    </div>
  );
}

function InlineTextInput({
  label, value, placeholder, onChange,
}: { label: string; value: string; placeholder?: string; onChange: (v: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  return (
    <div className="px-3 py-1.5">
      <span className="block text-white/85 text-[13px] mb-1.5">{label}</span>
      <input
        type="text"
        value={draft}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => onChange(draft)}
        onKeyDown={(e) => { if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur(); }}
        spellCheck={false}
        aria-label={label}
        className="aura-glass-field w-full h-8 rounded-lg px-2.5 text-[13px] font-mono outline-none"
        style={{ color: "var(--text-primary)" }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// IconButton — uniform 40 px round button used across the bar.
// ---------------------------------------------------------------------------

function IconButton({
  onClick, label, children, tooltip, active,
}: {
  onClick: () => void;
  label: string;
  children: React.ReactNode;
  tooltip?: string;
  active?: boolean;
}) {
  const btn = (
    <button
      onClick={onClick}
      aria-label={label}
      data-on={!!active}
      className="aura-bar-btn flex items-center justify-center w-10 h-10 rounded-full flex-shrink-0"
    >
      {children}
    </button>
  );
  return tooltip ? <Tooltip text={tooltip} pos="top">{btn}</Tooltip> : btn;
}

// ---------------------------------------------------------------------------
// PlayerOverlay
// ---------------------------------------------------------------------------

interface Props {
  activeTarget: ActiveScrobbleTarget | null;

  /** True when the active target is anime (isAnimeMeta). Gates the
   *  motion-interpolation toggle — interpolation is anime-only. */
  isAnime: boolean;

  /** True for Live TV channels (synthetic `iptv:` target). Replaces the
   *  seek scrubber with a LIVE indicator — an infinite live stream has no
   *  duration to scrub, and resume/skip controls are meaningless. */
  isLive?: boolean;
  /** True for a "Watch Trailer" session (synthetic `trailer:<id>` target).
   *  Keeps the VOD scrubber (a trailer is finite) but disables hover
   *  thumbnails (the googlevideo CDN URL isn't reliably range-probeable) and
   *  the OP/ED skip-window button, and shows a TRAILER badge instead of LIVE. */
  isTrailer?: boolean;
  /** Requested trailer quality ("auto"|"720"|"1080"|"1440"|"2160") — drives the
   *  active row in the quality menu. */
  trailerQuality?: string;
  /** Actually-resolved trailer quality label (e.g. "1080p") — the menu button
   *  text; may be lower than requested when the title has no higher rendition. */
  trailerQualityLabel?: string;
  /** Highest rendition the current trailer offers — gates the quality menu so
   *  unavailable resolutions never appear. */
  trailerMaxHeight?: number;
  /** True while a trailer quality swap is re-resolving (yt-dlp). Disables the
   *  quality menu + shows a loading affordance. */
  isTrailerResolving?: boolean;
  /** Change the trailer quality (re-resolves + swaps in place at the playhead). */
  onSetTrailerQuality?: (quality: string) => void;

  // Playback state (the playhead itself is read from playbackClock, so App
  // does not re-render on every tick)
  duration: number;
  paused: boolean;
  volume: number;
  speed: number;
  buffering: boolean;
  /** Cache fill percent (0..100) reported by MPV during a buffer underflow.
   *  Null when not buffering or not yet readable. Surfaced under the
   *  buffering overlay so the user knows whether MPV is making progress. */
  bufferPct: number | null;
  /** True during a slow/buffering seek (debounced) — surfaces the loading
   *  overlay so the user sees WHY playback paused after a seek. */
  seekLoading?: boolean;
  /** True once MPV has produced a first frame in the current playback
   *  session (time-pos > 0). Used to gate the loading overlay so it
   *  stays up across the gap between MPV's loadfile completing and
   *  paused-for-cache settling — i.e. until the user is genuinely
   *  about to see something. */
  firstFrameSeen: boolean;

  /** True when we're a NON-leader synced to a watch party — the leader controls
   *  playback, so the transport controls (play/pause / seek / skip / speed) are
   *  disabled with a hint. Local-only controls (volume, subs, fullscreen) stay
   *  live. The handlers are also no-ops in this state (gated in App), so this is
   *  purely the visual/affordance half. */
  partyFollower?: boolean;
  /** The party's stream is held until the host starts it: nothing can seek yet. */
  partyHeld?: boolean;
  /** The Watch Party waiting room covers the player: its own loading art
   *  (logo, title, status) would draw between the room's layers, and the
   *  click-to-pause layer would sit over the room's panel (which is under
   *  this overlay, so every menu opens over it): both stand down. */
  partyCover?: boolean;
  /** The party's start countdown is running: the held pause no longer keeps
   *  the chrome up, so it can hide for the show like during playback. */
  partyCountdown?: boolean;
  /** Connected to a party that is past its start (no longer staged). When the
   *  room lifts with this true the party has started (not left, closed, or
   *  the host stepping away): playback begins with the chrome hidden. */
  partyLive?: boolean;

  /** Mirrors the overlay's auto-hide `controlsVisible` to the parent, so the
   *  sibling PlayerPartyHud pill can fade in lockstep with the player chrome. */
  onControlsVisibleChange?: (visible: boolean) => void;

  /** A cast session is active or connecting: the local video is not what the
   *  user watches, so "Real glass over video" stands down (realGlass.ts). */
  castActive?: boolean;

  // Handlers
  togglePause: () => void;
  seekRelative: (s: number) => void;
  seekAbsolute: (t: number) => void;
  commitVolume: (v: number) => void;
  commitSpeed: (s: number) => void;
  onExitPlayback: () => void;

  // Subtitle picker (the EXTERNAL OpenSubtitles search)
  subsOpen: boolean;
  /** True while the title-bar Downloads panel is open (including its exit
   *  animation). Threaded exactly like `subsOpen`, and for the same reason:
   *  `useMenuOpenSync` is a silent no-op outside MenuTrackerCtx.Provider,
   *  which is mounted inside THIS component, so an App-root panel can never
   *  reach it. Feeding `anyMenuOpen` is what stops a dismissing click on the
   *  video from also toggling pause. */
  downloadsOpen?: boolean;
  setSubsOpen: (open: boolean) => void;

  // Lifted fullscreen state
  isFullscreen: boolean;
  onToggleFullscreen: () => void;

  /** Direct (un-proxied) stream URL — used for Copy / Download / External. */
  streamUrl: string | null;
  /** The player is short of data: the seek bar's hovers show the time only. */
  previewsHeld: boolean;
  /** App's OpenSubtitles hash of the playing file, keyed by url. Read by
   *  SubtitlePicker for its hash-matched search; computed once in App so the
   *  addon subtitle fetch and the picker share one pair of ranged GETs. */
  streamHash?: StreamHash | null;
  /** Stream-addon-derived external subtitles (.srt/.vtt) — merged with
   *  MPV's track-list in the subtitle dropdown. Already sorted by addon
   *  order with the preferred-language priority applied. */
  externalSubs: ExternalSubtitle[];
  /** False while App still expects the extras-carrying subtitle request to
   *  re-rank `externalSubs` for this file (its hash is computing, or the
   *  request is in flight). The external-sub fallback waits on it, capped. */
  externalSubsSettled?: boolean;
  /** 2-letter ISO language code for the user's preferred subtitle
   *  language — drives the "selected lang first" ordering. */
  preferredSubLang?: string | null;
  /** 2-letter ISO language code for the user's preferred audio
   *  language — used to auto-switch audio when MPV picked the wrong
   *  default (e.g. anime files where EN dub was picked over JP). */
  preferredAudioLang?: string | null;
  /** Allow-list of 2-letter ISO codes the subtitle picker should
   *  surface. Empty = surface every track regardless of language. */
  selectableSubLangs?: string[];
  /** AIOMetadata-sourced scoring inputs (originalLanguage / productionCountries).
   *  null when DetailView didn't supply them (e.g. CW row that didn't fully
   *  resolve meta detail before the user clicked play). */
  scoringMeta?: ScoringMeta | null;
  /** Ordered audio language priority. "original" token resolves to
   *  meta.original_language at evaluation time. */
  audioPriority?: string[];
  /** Heavy penalty against tracks whose title contains "dub" or "dubbed". */
  avoidDubs?: boolean;
  /** Optional ISO 3166-1 region for regional dialect tiebreak (es-MX vs es-ES). */
  userRegion?: string;
  /** Keyboard codes that should NOT wake the auto-hidden control bar.
   *  App passes the user's volume-up / volume-down bindings here so
   *  arrow-key volume bumps stay silent (toast-only) like mousewheel. */
  silentWakeCodes?: readonly string[];
  /** The user's Skip Segment binding (a useKeybindings spec, "KeyX" by
   *  default): skips the OP / ED / recap / preview playing now, and is the key
   *  the skip prompt names. */
  skipKeybinding?: string;

  /** In-playback episode drawer (EOS Spotlight spec 2026-05-19, Phase
   *  4). When supplied (series/anime only), PlayerOverlay renders an
   *  always-present thin right-edge handle that hover/click-expands the
   *  shared EpisodePanel. Omitted for movies. seriesId / mediaType /
   *  currentEpisodeId derive from activeTarget on the App side; the
   *  panel resolves its own (cached) MetaDetail. */
  episodePanel?: {
    seriesId: string;
    mediaType: string;
    addons: AddonEntry[];
    currentEpisodeId: string;
    nextEpisodeId: string | null;
    isFullscreen: boolean;
    libraryById: Map<string, LibraryItem>;
    seriesArt: string | null;
    onPlayEpisode: (video: VideoEntry) => void;
  } | null;
}

// ---------------------------------------------------------------------------
// EpisodeEdgeTrigger — the in-playback episode drawer affordance (EOS
// Spotlight spec 2026-05-19, Phase 4). A thin always-present handle on
// the right edge; hovering it (with a ~150 ms open-intent delay so a
// cursor merely crossing the edge doesn't fire) or clicking it expands
// the shared EpisodePanel. Leaving the handle + panel for ~300 ms closes
// it (grace so a brief overshoot toward the season dropdown doesn't
// dismiss). `useMenuOpenSync(open)` freezes the control-bar auto-hide
// while it's open AND makes the overlay swallow the dismiss click — the
// exact same coordination AniSkipMenu / SubtitlePicker use.
// ---------------------------------------------------------------------------

const EpisodeEdgeTrigger = memo(function EpisodeEdgeTrigger({
  seriesId, mediaType, addons, currentEpisodeId, nextEpisodeId,
  isFullscreen, libraryById, seriesArt, onPlayEpisode, controlsVisible,
}: NonNullable<Props["episodePanel"]> & { controlsVisible: boolean }) {
  const [open, setOpen] = useState(false);
  useMenuOpenSync(open);

  // Two timers: open-intent (hover dwell before expanding) and leave-
  // grace (delay before collapsing). Refs so re-renders don't drop a
  // pending timer.
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimers = useCallback(() => {
    if (openTimer.current) { clearTimeout(openTimer.current); openTimer.current = null; }
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
  }, []);
  useEffect(() => clearTimers, [clearTimers]);

  const armOpen = useCallback(() => {
    if (open) return;
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
    if (openTimer.current) return;
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      setOpen(true);
    }, 150);
  }, [open]);

  const cancelOpen = useCallback(() => {
    if (openTimer.current) { clearTimeout(openTimer.current); openTimer.current = null; }
  }, []);

  const armClose = useCallback(() => {
    if (closeTimer.current) return;
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, 300);
  }, []);

  const cancelClose = useCallback(() => {
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
  }, []);

  const closeNow = useCallback(() => {
    clearTimers();
    setOpen(false);
  }, [clearTimers]);

  // Capture phase, and stopped there: EpisodePanel's own listener shares the
  // window with App's, so Esc would close the drawer AND exit playback. An open
  // season dropdown takes the key first.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector("[data-season-select-popover]")) return;
      e.preventDefault();
      e.stopPropagation();
      closeNow();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, closeNow]);

  return (
    <>
      {/* Thin edge handle. z-[9998] keeps it just under PlayerOverlay's
          click-capture (9999) but it has its own pointer-events so
          hover/click register. Fades in lockstep with the control-bar
          auto-hide (opacity/pointer-events below) — when the chrome
          hides, the handle goes with it; any pointer move wakes both, so
          the drawer is still one gesture away. Hidden entirely once the
          panel is open (the panel covers this strip). */}
      {!open && (
        <button
          type="button"
          aria-label="Show episodes"
          onClick={() => { cancelOpen(); setOpen(true); }}
          onPointerEnter={armOpen}
          onPointerLeave={cancelOpen}
          style={{
            opacity: controlsVisible ? 1 : 0,
            pointerEvents: controlsVisible ? "auto" : "none",
          }}
          className="aura-glass-player aura-player-handle fixed top-1/2 -translate-y-1/2 right-0 z-[9998]
                     h-28 w-[10px] hover:w-[16px] rounded-l-lg
                     flex items-center justify-center
                     group"
        >
          <svg
            width="12" height="12" viewBox="0 0 24 24" fill="currentColor"
            className="text-white/55 group-hover:text-white/85 -ml-0.5"
            aria-hidden
          >
            <path d="M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z" />
          </svg>
        </button>
      )}

      {/* Shared drawer. Wrapped so a pointer dwelling on the panel
          cancels the leave-grace, and leaving it (toward the video)
          re-arms the close. EpisodePanel paints its own scrim + slides
          in from the right; clicking the scrim / Escape / a row closes
          it via onClose. */}
      <div
        className="pointer-events-auto"
        onPointerEnter={cancelClose}
        onPointerLeave={armClose}
      >
        <EpisodePanel
          open={open}
          onClose={closeNow}
          seriesId={seriesId}
          mediaType={mediaType}
          addons={addons}
          currentEpisodeId={currentEpisodeId}
          nextEpisodeId={nextEpisodeId}
          isFullscreen={isFullscreen}
          libraryById={libraryById}
          seriesArt={seriesArt}
          onPlayEpisode={(v) => { closeNow(); onPlayEpisode(v); }}
        />
      </div>
    </>
  );
});

// 5× was removed: at 5× a 4K HEVC stream can't keep up — the VO drops
// hundreds of frames/sec and audio/video desyncs. 4× is the smooth
// ceiling on current hardware, so it's the top stop.
const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

export default function PlayerOverlay({
  activeTarget,
  isAnime,
  isLive = false,
  isTrailer = false,
  trailerQuality = "1080",
  trailerQualityLabel = "",
  trailerMaxHeight = 2160,
  isTrailerResolving = false,
  onSetTrailerQuality,
  duration, paused, volume, speed, buffering, bufferPct, seekLoading = false, firstFrameSeen,
  partyFollower = false,
  partyHeld = false,
  partyCover = false,
  partyCountdown = false,
  partyLive = false,
  onControlsVisibleChange,
  castActive = false,
  togglePause, seekRelative, seekAbsolute, commitVolume, commitSpeed,
  onExitPlayback,
  subsOpen, setSubsOpen, downloadsOpen = false,
  isFullscreen, onToggleFullscreen,
  streamUrl, previewsHeld, streamHash = null, externalSubs, externalSubsSettled = true, preferredSubLang, preferredAudioLang,
  selectableSubLangs,
  scoringMeta, audioPriority, avoidDubs, userRegion,
  silentWakeCodes,
  skipKeybinding = "KeyX",
  episodePanel,
}: Props) {
  // The playhead is NOT read here: a `usePlaybackTime()` in this body re-rendered
  // the whole overlay about 30 times a second, controls hidden or not. Only the
  // pieces that need it subscribe (playbackClock.tsx): the scrubber and the
  // clock text through PlaybackTimeView, SkipController, useLiveDvr.
  // Manga chapters ("Ch. 590") or light-novel volume ("Vol. 1 ch. 1-4") for
  // the playing episode, read from what the
  // detail page or the episode drawer already fetched (mangaChapters.ts). The
  // player never fetches it: no data, no label.
  const chapterLabel = useEpisodeChapterLabel(activeTarget?.series_id ?? activeTarget?.id, activeTarget?.id);
  // ── Open-menu tracker ──────────────────────────────────────────────
  // Each child menu (TrackMenu, SpeedMenu, ShaderPicker, MoreMenu,
  // VolumeControl) calls `useMenuOpenSync(open)` which adjusts this
  // counter via the MenuTrackerCtx provided below. The OpenSubtitles
  // modal is also folded into the count so its presence freezes
  // auto-hide and suppresses stray play/pause toggles.
  const [openMenuCount, setOpenMenuCount] = useState(0);
  const openMenuCountRef = useRef(0);
  const menuTracker = useMemo<MenuTracker>(() => ({
    notify: (delta) => setOpenMenuCount((n) => Math.max(0, n + delta)),
  }), []);
  useEffect(() => {
    openMenuCountRef.current = openMenuCount;
  }, [openMenuCount]);

  const anyMenuOpen = openMenuCount > 0 || subsOpen || downloadsOpen;
  const anyMenuOpenRef = useRef(false);
  useEffect(() => { anyMenuOpenRef.current = anyMenuOpen; }, [anyMenuOpen]);

  // While the pointer rests on the scrubber, hold the chrome visible — hover
  // thumbnails can take a moment to load, and the 3 s idle auto-hide would
  // otherwise pull the whole bar (and the preview) out from under the cursor.
  const [scrubberHovered, setScrubberHovered] = useState(false);

  // Auto-hide is bypassed (controls + cursor stay visible) whenever a
  // menu is open, playback is paused, OR the scrubber is hovered. Fading
  // should only happen during active playback — a paused frame doesn't need
  // its UI to disappear; the user is likely about to re-engage.
  // The Watch Party start: when the waiting room lifts because the party
  // began, the stream starts with the chrome hidden (the held pause, then
  // the resume, each restarted the auto-hide and showed the controls for
  // 3 s). It stays hidden until the user moves the mouse or presses a key,
  // and ends by itself 4 s into playback (or 20 s after the lift, if the
  // stream never plays), so a later pause shows the controls as ever.
  const [partyQuiet, setPartyQuiet] = useState(false);
  const partyQuietRef = useRef(false);
  const coverWasRef = useRef(partyCover);
  useLayoutEffect(() => {
    if (coverWasRef.current && !partyCover && partyLive) {
      partyQuietRef.current = true;
      setPartyQuiet(true);
    }
    coverWasRef.current = partyCover;
  }, [partyCover, partyLive]);
  const endPartyQuiet = useCallback(() => {
    partyQuietRef.current = false;
    setPartyQuiet(false);
  }, []);
  useEffect(() => {
    if (!partyQuiet) return;
    const t = setTimeout(endPartyQuiet, paused ? 20_000 : 4_000);
    return () => clearTimeout(t);
  }, [partyQuiet, paused, endPartyQuiet]);
  const controlsVisible = useAutoHide(
    3000,
    anyMenuOpen || (paused && !partyCountdown && !partyQuiet) || scrubberHovered,
    silentWakeCodes,
    partyQuietRef,
    endPartyQuiet,
  );
  // Publish controls-visibility to the parent so the sibling PlayerPartyHud pill
  // can fade with the chrome (it lives outside this overlay).
  useEffect(() => { onControlsVisibleChange?.(controlsVisible); }, [controlsVisible, onControlsVisibleChange]);

  // "Real glass over video" (opt-in, realGlass.ts): an mpv shader blurs the
  // live video under the control bar and open docked menus. Only with a
  // first frame up and nothing being cast; the hook clears it otherwise.
  // Shelved (realGlass.ts REAL_GLASS_AVAILABLE false): the hook is inert.
  const overlayRootRef = useRef<HTMLDivElement | null>(null);
  const glassBarRef = useRef<HTMLDivElement | null>(null);
  useRealGlass({
    rootRef: overlayRootRef,
    barRef: glassBarRef,
    active: firstFrameSeen && !castActive,
    controlsVisible,
  });

  // Scrub state — `scrubValue` is set while the user drags the slider; we
  // commit on pointer-up so we don't seek-storm.
  const [scrubValue, setScrubValue] = useState<number | null>(null);
  // Only once the bar's 500 ms fade-out is over does its scrubber drop to one
  // update a second and its spectrum stop (glass-player.css).
  const barFaded = useFadedOut(controlsVisible, 600);

  // Live DVR — for Live TV, instead of hiding the scrubber entirely we let
  // the user rewind through mpv's demuxer back-buffer (the 128 MiB the
  // engine already keeps — RAM-only, freed on stop, nothing on the VPS).
  // The estimator rides the playhead + wallclock; no new mpv property reads, so
  // none of the get_property-race landmines apply. See `useLiveDvr`. The
  // target id keys the estimator so switching channels (isLive stays true,
  // the playhead resets to ~0) re-anchors to the new edge instead of showing the
  // fresh channel as "behind live".
  const dvr = useLiveDvr(isLive, activeTarget?.id ?? null);
  // Go Live: jump a few seconds behind the live edge, but debounced + a no-op
  // when already live, so spam-clicking can't seek-storm mpv (which stalled
  // forward buffering until the clicking stopped).
  const lastGoLiveRef = useRef(0);
  const goLive = () => {
    const t = Date.now();
    if (t - lastGoLiveRef.current < 800) return;
    lastGoLiveRef.current = t;
    if (dvr.atLive) return;
    seekAbsolute(Math.max(dvr.windowStart, dvr.edge - 3));
  };

  // How far the two skip buttons either side of Play move the playhead. The
  // SAME setting the Seek Back / Seek Forward keys use: they are one action,
  // and two different step sizes for it would be incoherent. Mirrored through
  // the auraSettings event bus (like loudness / interpolation below) so a
  // change in Settings reaches an open player without a remount, and the
  // labels below interpolate it so a button never names a number it does not
  // actually seek.
  const [seekStep, setSeekStep] = useState(() => loadAuraSettings().seekStepSeconds);
  useEffect(() => {
    const sync = () => setSeekStep(loadAuraSettings().seekStepSeconds);
    window.addEventListener("aura:settings-changed", sync);
    return () => window.removeEventListener("aura:settings-changed", sync);
  }, []);

  // AniSkip OP/ED/recap windows for the current episode. Surfaced as
  // amber bands on the scrubber so the user can see where skip
  // boundaries land before crossing them. Same hook the SkipController
  // (auto-skip, the skip notice and its Skip button) uses.
  const skipWindowsForScrub = useSkipWindows();
  // The per-kind skip modes, so the scrubber's hover card and the skip prompt
  // can say when a window only prompts although its kind is on Auto. Re-read
  // whenever the stamped windows change (a mode change re-stamps them).
  const skipModes = useSkipModes(skipWindowsForScrub);

  // Track lists: read on demand because we trimmed `track-list / aid / sid`
  // out of the property-observer set in Phase 6.0.2 (those formats broke the
  // entire observation channel on this libmpv build). The 500 ms poll this
  // comment used to describe is GONE and must not come back: it raced the
  // AniSkip seek and crashed the FFI. See the read-once + `aura:tracks-refresh`
  // pattern in the effect below.
  //
  // The list is KEYED to the file it was read from. An episode advance or a
  // source switch swaps the file without unmounting PlayerOverlay, and the
  // one-shot auto-selects below re-arm the instant `activeTarget.id` /
  // `streamUrl` changes, which is in the SAME commit, ~10 ms after
  // `loadfile`, long before the new file's track list has been read. Holding
  // the list in plain state let those effects run against the PREVIOUS
  // file's tracks and burn their one-shot guard on a stale answer (observed
  // as the audio auto-select firing 12 ms after loadfile). Deriving `tracks`
  // from a load key during RENDER, rather than clearing it from the reset
  // effect, is what makes the staleness visible synchronously: a state
  // update scheduled inside the reset effect would not be serviced until
  // after every other passive effect in the same commit had already run.
  // In-place reloads (recovery-modal "Reload stream", EOS "Replay", live
  // auto-reconnect) re-issue load_video with the SAME activeTarget.id and the
  // SAME streamUrl, so neither half of this key changes even though mpv has
  // re-run loadfile and reverted aid / sid to the file's defaults. App.tsx
  // fires `aura:player-reloaded` on those three paths; folding the nonce into
  // the key makes them re-arm exactly like any other load.
  const [reloadNonce, setReloadNonce] = useState(0);
  useEffect(() => {
    const onReloaded = () => setReloadNonce((n) => n + 1);
    window.addEventListener("aura:player-reloaded", onReloaded);
    return () => window.removeEventListener("aura:player-reloaded", onReloaded);
  }, []);
  const loadKey = `${activeTarget?.id ?? ""}::${streamUrl ?? ""}::${reloadNonce}`;
  const [trackList, setTrackList] = useState<{ key: string; list: TrackEntry[] }>(
    { key: "", list: EMPTY_TRACKS },
  );
  const tracks = trackList.key === loadKey ? trackList.list : EMPTY_TRACKS;
  /** Local "subtitles muted" flag tracked separately because MPV's
   *  `sub-visibility=no` doesn't surface as a track-list change. */
  const [subsMuted, setSubsMuted] = useState(false);

  // ── A/V sync nudges ──
  // Lifted into PlayerOverlay scope so both the audio and sub track
  // menus can host their respective delay row inline.
  //
  // `sub-delay`, `audio-delay` and `sub-speed` are all mpv OPTIONS, and a
  // runtime change to an option PERSISTS across `loadfile`. mpv does not zero
  // them for us. Resetting only the React state (which is what this used to do)
  // left the UI reading 0.00s while mpv was still applying the previous
  // episode's correction: a 30s Live Sync fix silently poisoned the next
  // episode, and the user had no value on screen to explain it. Every reset
  // below therefore has to be WRITTEN THROUGH to mpv, not just to React.
  const [audioDelay, setAudioDelay] = useState(0);
  const [subDelay,   setSubDelay]   = useState(0);
  // ── Live Subtitle Sync ──
  // `subSpeed` is mpv's `sub-speed` (the framerate-drift multiplier a two-point
  // solve produces). `syncFirstAnchor` is the first (playback clock, cue end)
  // pair of that solve: it lives HERE, not in the panel, because the two-point
  // flow is "pick a line, close, play on, reopen, pick a second line" and the
  // panel unmounts in between.
  const [subSpeed, setSubSpeed] = useState(1);
  const [syncFirstAnchor, setSyncFirstAnchor] = useState<SyncAnchorPair | null>(null);
  const [syncOpen, setSyncOpen] = useState(false);
  useEffect(() => {
    setAudioDelay(0);
    setSubDelay(0);
    setSubSpeed(1);
    setSyncFirstAnchor(null);
    setSyncOpen(false);
    // Write every reset THROUGH to mpv. These are options, not per-file state:
    // mpv carries them across `loadfile`, so React-only resets would leave the
    // engine applying the last episode's correction behind a UI reading 0.00s.
    invoke("set_subtitle_delay", { seconds: 0 }).catch(() => {});
    invoke("set_audio_delay", { seconds: 0 }).catch(() => {});
    invoke("set_subtitle_speed", { speed: 1 }).catch(() => {});
    // `sub-visibility` is in the same family: an option, so it survives
    // loadfile, and React's mirror (`subsMuted`) does NOT survive an unmount.
    // Turning subs off on one title therefore left mpv hiding them on the NEXT
    // title played, while a freshly-mounted overlay showed subsMuted=false and
    // the menu showed a track selected. Symptom: "subtitles just stopped
    // working" with nothing in the UI to explain it. The per-file write is the
    // subtitles Off effect's job (below, after the guard re-arm): it runs in
    // the same commit on every target or stream change and writes ONE value,
    // visible or hidden by the preference. A second write here would be two
    // concurrent invokes landing in either order, and a default-flagged track
    // (mpv still picks one when `slang` matches nothing) could show behind a
    // menu reading Off.
    // Keyed on the STREAM as well as the target. A source switch keeps the same
    // activeTarget.id but is a different release, and a subtitle correction
    // belongs to the release: carrying it over would silently mistime the new
    // source. Nothing is persisted to disk for the same reason (same reasoning
    // as playback speed and the video EQ, which are also session-only).
  }, [activeTarget?.id, streamUrl]);
  const nudgeAudioDelay = useCallback((delta: number) => {
    setAudioDelay((prev) => {
      const next = Math.max(-10, Math.min(10, +(prev + delta).toFixed(3)));
      invoke("set_audio_delay", { seconds: next }).catch(() => {});
      return next;
    });
  }, []);
  // Clamped to mpv's own +/-120 s range (lib.rs `set_subtitle_delay`), NOT the
  // old +/-10: Live Sync can legitimately land a 30 s correction on a
  // badly-muxed release, and a ±10 clamp here would snap it back the moment the
  // user tapped +0.1.
  const nudgeSubDelay = useCallback((delta: number) => {
    setSubDelay((prev) => {
      const next = Math.max(-120, Math.min(120, +(prev + delta).toFixed(3)));
      invoke("set_subtitle_delay", { seconds: next }).catch(() => {});
      return next;
    });
  }, []);
  const resetAudioDelay = useCallback(() => {
    setAudioDelay(0);
    invoke("set_audio_delay", { seconds: 0 }).catch(() => {});
  }, []);
  // Full reset of the subtitle timing: delay AND the drift multiplier. Zeroing
  // the delay while leaving a 1.043x speed applied would leave the track just as
  // wrong, in a way the user has no visible control for from this row.
  const resetSubDelay = useCallback(() => {
    setSubDelay(0);
    setSubSpeed(1);
    setSyncFirstAnchor(null);
    invoke("set_subtitle_delay", { seconds: 0 }).catch(() => {});
    invoke("set_subtitle_speed", { speed: 1 }).catch(() => {});
  }, []);

  // ── Toast (transient feedback over the player) ──
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const onToast = (e: Event) => {
      const detail = (e as CustomEvent<{ message: string; durationMs?: number }>).detail;
      if (!detail?.message) return;
      setToast(detail.message);
      if (toastTimer.current) clearTimeout(toastTimer.current);
      // 1700 ms suits the volume / speed nudges this was built for. A message
      // that EXPLAINS something (a stream anomaly) has to outlast a glance, so
      // callers can ask for longer. Clamped so a bad caller cannot pin a toast
      // over the video indefinitely.
      const ms = Math.min(12_000, Math.max(1_000, detail.durationMs ?? 1700));
      toastTimer.current = setTimeout(() => setToast(null), ms);
    };
    window.addEventListener("aura:player-toast", onToast);
    return () => window.removeEventListener("aura:player-toast", onToast);
  }, []);
  // Phase 6.0.5 — gate the track-list polling on `duration > 0` so we
  // never read MPV properties while libmpv is still inside its loadfile
  // critical section. The earlier "as soon as overlay mounts" version
  // raced the wrapper and crashed on this libmpv build (concurrent reads
  // of pre-load properties returned non-null garbage that the FFI free
  // path then tried to release as if it were a heap pointer).
  //
  // CRITICAL: duration > 0 fires DURING loadfile, not safely after. Pair
  // with App.tsx — delay the first read 1.5 s past the 0→positive
  // transition and stabilize the dep on a derived boolean so duration
  // refinements don't re-arm.
  //
  // CRITICAL #2 — NO PERIODIC POLLING. The earlier `setInterval(refresh,
  // 500)` raced AniSkip's Lua-issued OP/ED seek: each `get_tracks` does
  // ~7 `get_property` calls in succession (count + 6 fields × N tracks),
  // and any one of them landing inside libmpv's seek critical section
  // crashes the wrapper at `mpv_wrapper_get_property+0xa71` (movsxd
  // rax, [rcx+rax*4] dereferencing -1). The previous mitigation removed
  // the 500 ms `sub-visibility` poll but left this loop, which fires the
  // same crash whenever the OP-skip seek and a poll tick coincide.
  //
  // Replacement: one read 1.5 s after duration goes positive (covers
  // the resume-seek window for Continue Watching), then refresh ONLY in
  // response to an `aura:tracks-refresh` window event. Track-mutating
  // actions (set_audio_track / set_subtitle_track / add_subtitle_to_mpv)
  // dispatch the event after their invoke resolves — see the picker
  // handlers below. AniSkip's seek never races this because it doesn't
  // mutate the track list.
  const tracksReady = duration > 0;
  useEffect(() => {
    if (!tracksReady) return;
    let cancelled = false;
    // ONE read at a time. Each get_tracks costs 1 + 8*T blocking engine
    // round-trips (lib.rs), so overlapping reads bury the engine thread -
    // which is also the sole producer of playback-update, so the clock and
    // scrubber stall while it works through them. An in-flight guard plus a
    // single trailing re-read collapses a burst of track changes into two
    // reads total instead of two PER change.
    let inFlight = false;
    let queued = false;
    const refresh = async () => {
      if (inFlight) { queued = true; return; }
      inFlight = true;
      try {
        const t = await invoke<TrackEntry[]>("get_tracks");
        if (!cancelled) setTrackList({ key: loadKey, list: t });
      } catch {
        if (!cancelled) setTrackList({ key: loadKey, list: EMPTY_TRACKS });
      } finally {
        inFlight = false;
        if (queued && !cancelled) { queued = false; void refresh(); }
      }
    };
    const startTimer = setTimeout(() => {
      if (!cancelled) refresh();
    }, 1500);
    // Trailing debounce, replacing the old immediate + 150 ms double-fire.
    // mpv needs a moment to commit the new sid anyway, and `selectedSubId` is
    // set optimistically by the picker, so nothing needs the instant read.
    let settle: ReturnType<typeof setTimeout> | undefined;
    const onRefresh = () => {
      if (cancelled) return;
      clearTimeout(settle);
      settle = setTimeout(() => { if (!cancelled) refresh(); }, 250);
    };
    window.addEventListener("aura:tracks-refresh", onRefresh);
    return () => {
      cancelled = true;
      clearTimeout(startTimer);
      clearTimeout(settle);
      window.removeEventListener("aura:tracks-refresh", onRefresh);
    };
    // `loadKey` is a dep so the read (and the refresh listener) re-arm for
    // the new file even in the case where `duration` never dips back to 0
    // between two loads.
  }, [tracksReady, loadKey]);

  // ── Subtitle dynamic lift while controls are visible ──────────────────
  //
  // The control bar sits at the bottom of the player, in the same vertical
  // band where MPV draws subtitles by default (sub-pos ≈ 95). Without
  // intervention, the bar covers dialogue every time the user moves the
  // mouse. Solution: when the bar appears, push subs UP only as far as they
  // need to clear the bar's measured top (not at all when they already sit
  // above it); when it has faded out, restore the user's chosen baseline.
  //
  // Implementation notes:
  //   • Tracks the persisted baseline in state so a mid-playback slider
  //     change (via SubtitleStyleMenu) re-triggers the lift effect with
  //     the new baseline — otherwise the user's adjustment would be
  //     overridden by the next controls-toggle cycle.
  //   • `aura:settings-changed` is dispatched by SubtitleStyleMenu after
  //     `update_settings` succeeds, keeping baseline in sync without a
  //     polling loop.
  //   • Uses the dedicated runtime command — does NOT persist; never
  //     overrides the user's saved value.
  //   • Gated on `tracksReady` so we don't poke MPV during loadfile.
  const [subBaseline, setSubBaseline] = useState<number>(95);
  useEffect(() => {
    if (!tracksReady) return;
    let cancelled = false;
    const refresh = () => {
      invoke<{ subtitle_position: number }>("get_settings")
        .then((s) => { if (!cancelled) setSubBaseline(s.subtitle_position ?? 95); })
        .catch(() => {});
    };
    refresh();
    window.addEventListener("aura:settings-changed", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("aura:settings-changed", refresh);
    };
  }, [tracksReady]);

  // The sub-pos value last SENT to mpv (the one on screen). Held in a ref so
  // the re-assert effect below can re-apply it without re-subscribing; it is
  // written at the moment the invoke fires, so a seek during the delayed drop
  // re-asserts the lift that is still showing, not the pending baseline.
  //
  // The lift is MEASURED (`subtitleLiftTarget`, src/subtitleLift.ts): a fixed
  // 12 points fell short of the bar in short windows and moved subtitles that
  // already sat high for nothing, so the target is the baseline when its
  // bottom clears the bar's real top edge plus LIFT_GAP_PX, else exactly the
  // percent that clears it (the bar stays laid out at opacity 0, so its rect
  // is valid the moment it shows).
  // sub-pos is a percent of the mpv host's height (sub-ass-force-margins yes,
  // sub-margin-y 0), and the host starts 36 PHYSICAL px down in windowed mode
  // (36 / dpr CSS px). The drop back to the baseline waits for the bar's 500 ms fade-out
  // (and the real-glass shader's 0.47 s fade), so dialogue never slides under
  // the still-visible bar; controls coming back inside that window cancel it.
  // DOM rects only: no get_property polling (mpv landmine 3).
  const liftTargetRef = useRef(subBaseline);
  // While the Subtitle style menu is open, the lift skips the bar clamp and
  // uses the old fixed 12 points: each Vertical position step must visibly
  // move the subtitles (with the clamp, every value whose lift reaches the bar
  // landed on the same height). Closing the menu re-runs the effect, which
  // re-applies the clamp.
  const [subStyleOpen, setSubStyleOpen] = useState(false);
  useEffect(() => {
    if (!tracksReady) return;
    const LIFT_GAP_PX = 12;       // clearance between the sub's bottom and the bar
    const DROP_DELAY_MS = 520;    // the bar wrapper's duration-500 fade, plus a beat
    const TITLE_BAR_PX = 36;
    let sent: number | null = null;
    const send = (target: number) => {
      if (target === sent) return;
      sent = target;
      liftTargetRef.current = target;
      invoke("set_subtitle_position_runtime", { percent: target }).catch(() => {});
    };
    if (!controlsVisible) {
      // Nothing lifted (a fresh load, or already at baseline): no wait.
      if (liftTargetRef.current >= subBaseline) {
        send(subBaseline);
        return;
      }
      const id = window.setTimeout(() => send(subBaseline), DROP_DELAY_MS);
      return () => window.clearTimeout(id);
    }
    const measure = () => {
      if (subStyleOpen) { send(Math.max(0, subBaseline - SUB_LIFT_FALLBACK)); return; }
      const bar = glassBarRef.current;
      // The engine's inset is 36 PHYSICAL px (applied to GetClientRect), so
      // in CSS px it is 36 / dpr. A DPI change fires `resize`, re-measuring.
      const hostTop = isFullscreen ? 0 : TITLE_BAR_PX / (window.devicePixelRatio || 1);
      const hostH = window.innerHeight - hostTop;
      send(subtitleLiftTarget({
        baseline: subBaseline,
        barTop: bar ? bar.getBoundingClientRect().top : null,
        hostTop,
        hostH,
        gapPx: LIFT_GAP_PX,
      }));
    };
    measure();
    // Re-measure when the window or the bar changes size (a taller bar, a
    // resize, a fullscreen switch), coalesced to one read per frame.
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; measure(); });
    };
    window.addEventListener("resize", schedule);
    const bar = glassBarRef.current;
    const ro = bar && typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (bar && ro) ro.observe(bar);
    return () => {
      window.removeEventListener("resize", schedule);
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [controlsVisible, tracksReady, subBaseline, isFullscreen, subStyleOpen]);

  // Re-assert the lift after events that silently clobber the runtime sub-pos:
  //   • a SEEK — mpv re-renders subtitles at the new position and the ASS
  //     force-margins path drops the runtime sub-pos, so the lifted dialogue
  //     snaps back down behind the control bar. The main lift effect does NOT
  //     re-run (controlsVisible has not changed), so nothing restores it. Two
  //     delayed re-asserts: one once mpv has processed a cached seek, one a beat
  //     later to cover a debrid re-buffer that renders the new frame late.
  //   • apply_subtitle_style at load — it re-applies the saved sub-pos baseline,
  //     undoing a lift that fired first. Re-assert immediately.
  useEffect(() => {
    if (!tracksReady) return;
    const reassert = () =>
      invoke("set_subtitle_position_runtime", { percent: liftTargetRef.current }).catch(() => {});
    const timers = new Set<number>();
    const later = (ms: number) => {
      const id = window.setTimeout(() => { timers.delete(id); reassert(); }, ms);
      timers.add(id);
    };
    const onSeek = () => { later(140); later(700); };
    window.addEventListener("aura:player-seek", onSeek);
    window.addEventListener("aura:subtitle-style-applied", reassert);
    return () => {
      window.removeEventListener("aura:player-seek", onSeek);
      window.removeEventListener("aura:subtitle-style-applied", reassert);
      timers.forEach((id) => clearTimeout(id));
    };
  }, [tracksReady]);

  const audioTracks = useMemo(() => tracks.filter((t) => t.type === "audio"), [tracks]);
  // Optimistic subtitle selection. mpv's track-list `selected` flag lags a
  // switch by a beat, so the menu highlight drifted from reality right after
  // a pick. We record the user's intent here for instant feedback; the
  // delayed get_tracks reconcile (below) is authoritative. Reset per file so
  // a stale id can't match a different track after an episode change.
  const [selectedSubId, setSelectedSubId] = useState<number | null>(null);
  /** True while a subtitle pick is still landing. Adding an external subtitle
   *  occupies the single mpv engine thread, and that thread is also the only
   *  producer of playback-update / cache-state - so a run of impatient clicks
   *  queued a run of blocking loads and stalled the clock, the scrubber and
   *  every other playback command behind them. One pick at a time. */
  const subPickBusyRef = useRef(false);
  // One-shot guards for the audio + subtitle auto-select effects further down.
  // Declared here (above the reset effect) so they re-arm per file.
  const subAutoSelectedRef = useRef(false);
  // The title key a menu Off was persisted for in this session: the
  // preferredSubLang prop is read at load, so it does not show an Off pressed
  // during this file.
  const subOffWrittenKeyRef = useRef<string | null>(null);
  // A manual pick that turns subtitles back on with a track that carries no
  // language tag (an untagged embedded track, an OpenSubtitles download)
  // cannot write its language, so it clears a per-title Off instead: else the
  // next episode would start hidden again. "" reads as "no override" (App
  // falls back to the global preference); a tagged pick already overwrites it.
  const clearTitleSubOff = () => {
    if (!activeTarget) return;
    const key = titleStateKey(activeTarget);
    if (!isSubtitlesOff(preferredSubLang) && subOffWrittenKeyRef.current !== key) return;
    subOffWrittenKeyRef.current = null;
    setTitleState(activeTarget.media_type, key, { sub_lang: "" });
  };
  const audioAutoSelectedRef = useRef(false);
  // Same for the external-sub fallback. An mpv `sub-add` does NOT survive a
  // loadfile, so a guard that armed once per MOUNT meant only the first
  // sub-less episode of a binge got an external subtitle: every later one
  // played bare while the menu still listed the addon's tracks as available.
  const extSubFallbackRef = useRef(false);
  // The title each external subtitle was sub-added under, by its url, for the
  // current file. mpv reports a sub-added track under the title we passed, and
  // the menu matches that track back to its row BY TITLE, so a url's title must
  // not move while its track is live. It would: App replaces the external list
  // mid-file (the second addon request, with extras, can reorder an addon's
  // entries), and the `#N` titles are positional. Unpinned, the live track then
  // lit up another url's row, that url could never be added, and the real row
  // added the same file a second time.
  const extTitleByUrlRef = useRef(new Map<string, string>());
  // The fallback's capped wait for `externalSubsSettled`: when the wait began
  // for this file (so re-running its timer effect never restarts the 3 s),
  // and which file's wait has run out. The expiry is stamped with a per-file
  // generation rather than a boolean reset per file: a reset through state
  // would still read "expired" in the effects of the very commit that
  // switched files, and let the fallback skip the wait for the new one.
  const extSubFileGenRef = useRef(0);
  const extSubWaitStartRef = useRef<number | null>(null);
  const [extSubWaitExpiredGen, setExtSubWaitExpiredGen] = useState(-1);
  // Reset per file: on episode change AND on a source switch (streamUrl change).
  // A source switch swaps the stream WITHOUT unmounting PlayerOverlay, so
  // without re-arming these one-shot pickers they keep the PREVIOUS source's
  // tracks and never re-apply the language defaults to the new file — observed
  // as switching sources selecting the file's default (e.g. Russian) audio
  // instead of the preferred English. selectedSubId is cleared for the same
  // reason (a stale id must not match a different track after the swap).
  useEffect(() => {
    setSelectedSubId(null);
    subAutoSelectedRef.current = false;
    audioAutoSelectedRef.current = false;
    extSubFallbackRef.current = false;
    // A loadfile drops every sub-added track, so nothing holds a title any more.
    extTitleByUrlRef.current = new Map();
    extSubFileGenRef.current += 1;
    extSubWaitStartRef.current = null;
    // `reloadNonce`: an in-place reload re-runs loadfile, which drops the
    // sub-add'd external track and reverts aid / sid to the file's defaults.
    // These guards have to re-arm for it too, or the user's language picks are
    // silently lost for the rest of the episode. Note the delay / sub-speed
    // reset effect above deliberately does NOT take this dep: those are mpv
    // options that survive loadfile, and a Live Sync correction made for THIS
    // release should survive a reload of the same release.
  }, [activeTarget?.id, streamUrl, reloadNonce]);

  // Embedded MPV subtitle tracks (in-file + any sub-add'd via the
  // OpenSubtitles picker). The external addon list is merged in below.
  const embeddedSubTracks = useMemo(
    () => tracks.filter((t) => t.type === "sub"),
    [tracks],
  );

  // Subtitles Off (the global `subtitle_language` or a per-title `sub_lang`).
  // Visibility follows the preference from the moment the file changes, not
  // only after the track read, so a default-flagged or forced track that mpv
  // selects on its own (`slang` "off" matches nothing, and mpv then falls back
  // to the default / forced flags) is never on screen. Hiding through
  // `sub-visibility` rather than `sid=no` covers forced tracks as well, which
  // is the decision: Off means off, forced subtitles included. It mirrors the
  // preference only until the file is decided (`subAutoSelectedRef`), because
  // App loads the per-title override asynchronously: for a moment after a
  // switch `preferredSubLang` can still be the previous title's value, and a
  // per-title "en" over a global Off must win once it arrives. The decision is
  // made by the auto-select effect below, or by any manual pick or Off in the
  // Subtitles menu, which then holds for the rest of the file.
  // No `reloadNonce` dep: `sub-visibility` is an option that survives
  // loadfile, so an in-place reload (Replay, Reload stream, live reconnect)
  // keeps whatever the user last chose. With it, a menu Off was turned back on
  // by the reload while `preferredSubLang` still held the earlier value. A
  // global Off still holds after a reload: the auto-select effect re-arms and
  // marks the file decided without touching visibility.
  useEffect(() => {
    if (subAutoSelectedRef.current) return;
    const off = isSubtitlesOff(preferredSubLang);
    setSubsMuted(off);
    invoke("set_subtitle_visibility", { visible: !off }).catch(() => {});
  }, [preferredSubLang, activeTarget?.id, streamUrl]);

  // ── Subtitle auto-select: prefer Full over Signs & Songs ─────────
  // MPV's automatic track selection uses `slang` (set by us via
  // `apply_lang_defaults`) plus the file's default/forced flags. For
  // anime, that frequently picks the "Signs & Songs" forced track —
  // a partial subtitle covering only on-screen text, NOT the dialogue.
  // Once tracks are populated for a session we walk them and switch
  // to the best match: matching `slang`, with a title that doesn't
  // suggest a partial / forced / signs-only track. Runs once per file
  // (subAutoSelectedRef is declared + re-armed above on episode change /
  // source switch / unmount).
  useEffect(() => {
    if (subAutoSelectedRef.current) return;
    // Off: the effect above already hid them; once the track list is in, the
    // preference has settled, so the file is decided and nothing is selected.
    if (isSubtitlesOff(preferredSubLang)) {
      if (embeddedSubTracks.length > 0) subAutoSelectedRef.current = true;
      return;
    }
    if (embeddedSubTracks.length === 0) return;

    const isPartialTitle = (title: string | null | undefined) => {
      if (!title) return false;
      const lower = title.toLowerCase();
      return /\b(sign|song|forced|partial)/i.test(lower);
    };
    const pref = (preferredSubLang ?? "en").toLowerCase();

    const scored = embeddedSubTracks.map((t) => {
      let score = 0;
      if (subLangMatches(t.lang, pref)) score += 100;
      if (!isPartialTitle(t.title)) score += 10;
      // Tiebreaker: keep MPV's natural ordering (lower id = earlier track).
      score -= t.id * 0.001;
      return { track: t, score };
    });
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0]?.track;
    if (!best) return;

    // If MPV already chose this track (or a better one we'd score
    // identically), don't fight it — just mark done.
    if (best.selected) {
      subAutoSelectedRef.current = true;
      return;
    }
    invoke("set_subtitle_track", { track: best.id })
      .then(() => {
        // Refresh tracks so `selected` reflects the new active sub.
        // No periodic polling runs anymore — see the read-once pattern
        // wired up in the tracks effect above.
        window.dispatchEvent(new Event("aura:tracks-refresh"));
      })
      .catch(() => {})
      .finally(() => { subAutoSelectedRef.current = true; });
  }, [embeddedSubTracks, preferredSubLang]);

  // ── External-sub fallback ────────────────────────────────────────
  // When the file has NO embedded subs at all but the user has
  // externals available (addon-supplied .srt/.vtt), automatically
  // sub-add the first preferred-language external — or the first one
  // outright if none match. Without this the user has to manually pop
  // open the menu every time they play a release that ships sub-less.
  //
  // Trigger: only after the initial track-list fetch has produced a
  // result (`tracks.length > 0` — any video has at least one track) AND
  // there are zero embedded sub rows. Runs once per FILE
  // (`extSubFallbackRef`, re-armed by the per-file reset effect above).
  //
  // It also waits for `externalSubsSettled`: App's second addon request (with
  // filename / videoHash / videoSize) re-ranks the list, and an addon that
  // matches on the hash puts the exact-match file first only in that answer.
  // Picking from the first, unranked list could sub-add a subtitle timed for
  // another release. The wait is capped at EXT_SUB_SETTLE_CAP_MS from the
  // moment the track list shows no embedded subs, so a slow addon costs at
  // most that much, after which whatever list exists is used. Settled first
  // (no subtitle addon, no extras possible, request 1 already answered) means
  // no wait at all. Pure timers on props: no mpv reads (landmine 3).
  const EXT_SUB_SETTLE_CAP_MS = 3000;
  const extSubWaiting =
    !isLive && !isTrailer && tracks.length > 0 && embeddedSubTracks.length === 0 && !externalSubsSettled;
  useEffect(() => {
    if (!extSubWaiting || extSubFallbackRef.current) return;
    const gen = extSubFileGenRef.current;
    if (extSubWaitExpiredGen === gen) return;
    const now = Date.now();
    if (extSubWaitStartRef.current === null) extSubWaitStartRef.current = now;
    const remaining = Math.max(0, EXT_SUB_SETTLE_CAP_MS - (now - extSubWaitStartRef.current));
    const timer = window.setTimeout(() => {
      // A file switch since arming makes this expiry some other file's.
      if (extSubFileGenRef.current === gen) setExtSubWaitExpiredGen(gen);
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [extSubWaiting, extSubWaitExpiredGen, activeTarget?.id, streamUrl, reloadNonce]);
  useEffect(() => {
    if (extSubFallbackRef.current) return;
    // Live TV / trailers have no persistent subtitles — never auto-load one
    // (the upstream external-sub fetch is already skipped for both; this is
    // belt-and-braces).
    if (isLive || isTrailer) return;
    // Need the initial fetch to have produced data so an empty embedded
    // list is a real "no subs" answer rather than "we haven't fetched yet".
    if (tracks.length === 0) return;
    if (embeddedSubTracks.length > 0) return;
    // The ranked answer may still be coming (see above); the timer effect
    // re-runs this through `extSubWaitExpiredGen` once the cap is hit.
    if (!externalSubsSettled && extSubWaitExpiredGen !== extSubFileGenRef.current) return;
    if (externalSubs.length === 0) return;
    // Subtitles Off: never auto-load one (the list stays in the menu for a
    // manual pick). A manual pick or Off in the menu also ends the fallback.
    if (isSubtitlesOff(preferredSubLang) || subAutoSelectedRef.current) return;

    const pref = (preferredSubLang ?? "").toLowerCase();
    const match = pref
      ? externalSubs.find((s) => subLangMatches(s.lang, pref))
      : null;
    const target = match ?? externalSubs[0];
    if (!target) return;

    const title = externalTitleFor(target);
    extSubFallbackRef.current = true;
    const pins = extTitleByUrlRef.current;
    pins.set(target.url, title);
    invoke("add_subtitle_to_mpv", {
      path: target.url,
      flag: "select",
      title,
      lang: target.lang ?? null,
    })
      .then(() => window.dispatchEvent(new Event("aura:tracks-refresh")))
      .catch(() => { if (pins.get(target.url) === title) pins.delete(target.url); });
  }, [tracks.length, embeddedSubTracks.length, externalSubs, externalSubsSettled, extSubWaitExpiredGen, preferredSubLang, isLive, isTrailer]);

  // ── Audio auto-select ─────────────────────────────────────────────
  // Replaces the old simple lang-prefix match with the full scoring
  // algorithm in audioScoring.ts. The scorer:
  //   • hard-excludes commentary / audio-description / karaoke
  //   • normalises 3-letter / BCP-47 / language-name lang tags
  //   • expands the user's audio_priority list, swapping the literal
  //     "original" token for meta.original_language
  //   • scores each track on language match + dub disposition + region
  //     tiebreak + the file's default-flag, picks the highest
  //   • falls back gracefully when no language matches
  //
  // The `preferredAudioLang` prop (per-title override / global default)
  // is folded into the audioPriority list so per-title overrides still
  // beat the priority tokens.
  //
  // Runs once per file (audioAutoSelectedRef is declared + re-armed above on
  // episode change / source switch / unmount).
  useEffect(() => {
    if (audioAutoSelectedRef.current) return;
    if (audioTracks.length === 0) return;

    // Fold `preferredAudioLang` (per-title override or global default)
    // to the front of the priority list so explicit user picks for this
    // title beat the generic "original / en" heuristic.
    const priority: string[] = [];
    if (preferredAudioLang) priority.push(preferredAudioLang.toLowerCase());
    for (const tok of (audioPriority ?? [])) priority.push(tok);

    const meta: ScoringMeta = {
      original_language:    scoringMeta?.original_language ?? null,
      production_countries: scoringMeta?.production_countries ?? [],
      genres:               scoringMeta?.genres ?? [],
      country:              scoringMeta?.country ?? null,
    };

    const pick = pickDefaultAudio(audioTracks, meta, {
      audio_priority: priority,
      avoid_dubs:     !!avoidDubs,
      user_region:    userRegion ?? "",
    });

    // Single diagnostic log so we can see exactly what the scorer saw
    // and what it chose. Prints once per playback session.
    // eslint-disable-next-line no-console
    console.info(
      "[audio-pick] tracks=", audioTracks.map((t) => ({
        id: t.id, lang: t.lang, title: t.title, selected: t.selected,
      })),
      " priority=", priority,
      " orig_lang=", meta.original_language,
      " production=", meta.production_countries,
      " pick=", pick && { id: pick.id, lang: pick.lang, title: pick.title },
    );

    if (!pick) {
      audioAutoSelectedRef.current = true;
      return;
    }
    if (pick.selected) {
      audioAutoSelectedRef.current = true;
      return;
    }
    invoke("set_audio_track", { track: pick.id })
      .then(() => window.dispatchEvent(new Event("aura:tracks-refresh")))
      .catch(() => {})
      .finally(() => { audioAutoSelectedRef.current = true; });
  }, [audioTracks, preferredAudioLang, audioPriority, avoidDubs, userRegion, scoringMeta]);

  // Merged subtitle list — embedded tracks ++ external addon tracks.
  //
  // External entries get synthetic negative IDs and stash their URL in
  // the `codec` field. Clicking an external entry calls
  // `add_subtitle_to_mpv` first; subsequent clicks see the entry as
  // embedded and just switch the `sid`.
  //
  // Ordering (per Phase 6.1.x spec):
  //   1. embedded tracks first, in MPV's natural order
  //   2. external entries sorted by their addon's installed order
  //      (already done upstream in App.tsx) with the user's preferred
  //      subtitle language pulled to the top
  //   3. when sub-visibility=no, NOTHING is "selected" — the dropdown
  //      shows Off as the active row.
  // Friendly title used as both the dropdown label AND the title we pass
  // to MPV's `sub-add`. Keeping these in sync is what powers the dedupe
  // below: once an external entry has been sub-added, MPV reports the
  // resulting embedded track with this same title, and we filter the
  // duplicate out of the externals list.
  // Build a unique-per-row title for each external sub. The naive
  // `${addon} · ${lang}` form collides whenever an addon ships multiple
  // candidates in the same language (OpenSubtitles + SubDL frequently
  // do); the menu would then show several rows with identical titles
  // AND every row would highlight as "selected" once one of them was
  // sub-added because the title-keyed match finds the same live entry.
  // Adding a "#N" suffix to duplicates keeps the visible label concise
  // while making the matching key unique.
  //
  // A url that has been sub-added keeps the title it was added under
  // (`extTitleByUrlRef`), and the rest are numbered around it: no other row
  // may take a title a live track holds. Pinning only records the title the
  // url already had, so it changes no row's title by itself; only a later
  // list replacement renumbers, and then only the unpinned rows.
  const externalTitleFor = useCallback((s: ExternalSubtitle): string => {
    if (s.label) return s.label;
    const pins = extTitleByUrlRef.current;
    const pinned = pins.get(s.url);
    if (pinned) return pinned;
    const base = externalBaseTitle(s);
    const taken = new Set(pins.values());
    // Count duplicates of `base` and append #N to anything past the first,
    // skipping every #N a sub-added track already holds.
    let n = 0;
    let held = 0;
    let myIdx = 0;
    for (const other of externalSubs) {
      if (externalBaseTitle(other) !== base) continue;
      if (pins.has(other.url)) { held += 1; continue; }
      n += 1;
      if (other === s) myIdx = n;
    }
    if (n + held <= 1 && !taken.has(base)) return base;
    let k = 0;
    for (let free = 0; free < myIdx; ) {
      k += 1;
      if (!taken.has(`${base} #${k}`)) free += 1;
    }
    return `${base} #${k}`;
  }, [externalSubs]);

  const subDropdownItems: TrackEntry[] = useMemo(() => {
    // ── Stable ordering ────────────────────────────────────────────
    // Without this, picking an external promotes it to MPV's
    // track-list (sub-add), which moves it from the EXT section to
    // the embedded section — and the visible order shuffles every
    // time the user changes tracks.
    //
    // We keep two stable groups:
    //   1. File-embedded subs (external=false on TrackEntry) — these
    //      came from the file itself; preserve MPV's natural order.
    //   2. External addon subs — preserve the order App.tsx passed in
    //      (already addon-installed order). Sub-added externals are
    //      MATCHED back to their slot in `externalSubs` by title and
    //      replaced with the embedded TrackEntry so the row is
    //      "live" (correct id, selected state, etc.).
    //
    // The preferred-language priority sort is applied to the EXT
    // group only and uses a stable sort (Array.prototype.sort is
    // stable in modern V8), so within each preference bucket the
    // addon order is preserved.

    const fileEmbedded: TrackEntry[] = embeddedSubTracks
      .filter((t) => !t.external)
      .map((t) => ({ ...t, selected: t.selected && !subsMuted }));

    // Map sub-added (external=true on MPV side) embedded tracks by title
    // so we can swap them back into the EXT slot they originated from.
    const subAddedByTitle = new Map<string, TrackEntry>();
    for (const t of embeddedSubTracks) {
      if (t.external && t.title) {
        subAddedByTitle.set(t.title, { ...t, selected: t.selected && !subsMuted });
      }
    }
    const usedTitles = new Set<string>();
    const usedIds = new Set<number>();

    // Externals ordering: OpenSubtitles bucket → preferred-language →
    // addon-installed order. Array.sort is stable in V8, so equal-key pairs
    // keep the addon order the Rust fan-out now guarantees. OpenSubtitles is
    // self-gating: the bucket only has members when an OpenSubtitles addon is
    // installed (the API key is unrelated — it's only for MovieHash matching).
    const isOpenSubs = (s: ExternalSubtitle) => /opensubtitles/i.test(s.addon_name);
    const prefLang = preferredSubLang && !isSubtitlesOff(preferredSubLang)
      ? preferredSubLang.toLowerCase()
      : null;
    const sortedSource = [...externalSubs].sort((a, b) => {
      const aOs = isOpenSubs(a) ? 0 : 1;
      const bOs = isOpenSubs(b) ? 0 : 1;
      if (aOs !== bOs) return aOs - bOs;
      if (prefLang) {
        const aPref = (a.lang ?? "").toLowerCase().startsWith(prefLang) ? 0 : 1;
        const bPref = (b.lang ?? "").toLowerCase().startsWith(prefLang) ? 0 : 1;
        if (aPref !== bPref) return aPref - bPref;
      }
      return 0; // preserve addon order (stable sort)
    });

    const externals: TrackEntry[] = sortedSource.map((s) => {
      const title = externalTitleFor(s);
      const live = subAddedByTitle.get(title);
      // Only the FIRST external row matching a live (sub-added) title
      // gets the live entry — protects against the "click one, all four
      // light up" bug when the title mapper collides across entries.
      if (live && !usedTitles.has(title)) {
        usedTitles.add(title);
        return live;
      }
      // Synthetic id keyed on the url, NOT on any position. A sorted index
      // remaps on a re-sort (e.g. preferredSubLang change), and so does the
      // position in `externalSubs`, which App replaces mid-file: either would
      // make the optimistic selectedSubId highlight point at the wrong row, and
      // after the replace keep it there even once the pick went live.
      let id = externalSubId(s.url);
      while (usedIds.has(id)) id -= 1; // a hash collision: stay unique
      usedIds.add(id);
      return {
        id,
        type: "sub",
        title,
        lang: s.lang || null,
        selected: false,
        external: true,
        codec: s.url,
      };
    });

    // Any sub-added tracks we couldn't match to an external slot
    // (e.g. user-side sub-add we don't track) get appended so they
    // remain reachable from the menu.
    const orphans: TrackEntry[] = [];
    for (const [title, t] of subAddedByTitle) {
      if (!usedTitles.has(title)) orphans.push(t);
    }

    let merged = [...fileEmbedded, ...externals, ...orphans];

    // Optional language allow-list — when the user has narrowed which
    // subtitle languages they want surfaced, drop anything outside that
    // set. Tracks with no `lang` are kept (they may be the only English
    // option that wasn't tagged) so we don't accidentally hide valid
    // subs for a poorly-tagged release.
    if (selectableSubLangs && selectableSubLangs.length > 0) {
      const allow = new Set(selectableSubLangs.map((s) => s.toLowerCase()));
      merged = merged.filter((t) => {
        if (!t.lang) return true;
        const lang = t.lang.toLowerCase();
        return [...allow].some((a) => lang.startsWith(a));
      });
    }

    // Optimistic override: when the user just picked a track, force its row
    // selected immediately. Guarded on the id still matching a visible row —
    // once an external is sub-added and swapped to its live (positive) id, the
    // negative selectedSubId no longer matches and we fall back to the
    // authoritative track-list `selected` flag. subsMuted = nothing selected.
    if (selectedSubId != null && !subsMuted && merged.some((t) => t.id === selectedSubId)) {
      merged = merged.map((t) => ({ ...t, selected: t.id === selectedSubId }));
    }

    return merged;
  }, [embeddedSubTracks, externalSubs, preferredSubLang, subsMuted, selectableSubLangs, selectedSubId]);

  // Volume scroll wheel — wired locally since the rest of the app is hidden.
  // Skipped when the wheel is over a scroll-capable child (track-menu lists,
  // the more-menu, etc.) so those can scroll their content normally.
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      // The wheel smoother already moved a list with this notch.
      if (e.defaultPrevented) return;
      // Walk up the target chain — if any ancestor has overflow-y auto/scroll
      // AND content larger than its container, defer to the browser. Element, not
      // HTMLElement: the wheel can land on an icon's SVG inside a list.
      let el: Element | null = e.target instanceof Element ? e.target : null;
      while (el && el !== document.body) {
        const cs = window.getComputedStyle(el);
        const oy = cs.overflowY;
        if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight) {
          return;
        }
        el = el.parentElement;
      }
      e.preventDefault();
      const step = e.deltaY < 0 ? 5 : -5;
      const next = Math.max(0, Math.min(VOLUME_MAX, volume + step));
      commitVolume(next);
      fireToast(`Volume · ${Math.round(next)}%`);
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [volume, commitVolume]);

  // Esc exits fullscreen; windowed, App's handler exits playback. An open menu
  // or panel takes the key before either (capture phase, useMenuEscape).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isFullscreen) {
        onToggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isFullscreen, onToggleFullscreen]);

  // Mute toggle — keeps the device-side state in MPV land.
  const previousVolumeRef = useRef<number>(volume);
  const isMuted = volume === 0;
  const toggleMute = useCallback(() => {
    if (isMuted) {
      commitVolume(previousVolumeRef.current || 80);
    } else {
      previousVolumeRef.current = volume;
      commitVolume(0);
    }
  }, [isMuted, volume, commitVolume]);

  const VolumeIconForLevel = isMuted
    ? VolumeMuteIcon
    : volume < 50 ? VolumeMidIcon : VolumeMaxIcon;

  // Logo for buffering animation — App threads the meta's logo through
  // ActiveScrobbleTarget so we can show the same stylized art the hero
  // carousel and detail page use. Title text falls back when no logo.
  const logoForBuffer  = activeTarget?.logo ?? null;
  const titleForBuffer = activeTarget?.name ?? "";

  // ── Watch Party: match the host's tracks ──
  // The host's player tells the room its audio and subtitle languages; a
  // member whose pick differs is offered one click to match (the party pill
  // shows it). Language and title only: an addon subtitle's url never leaves.
  const party = useWatchTogether();
  const partyVideoKey = activeTarget?.id ?? null;
  const curAudio = audioTracks.find((t) => t.selected) ?? null;
  const curSub = subsMuted ? null
    // A picked addon subtitle keeps its negative menu id after the live track
    // replaces its row: then the row mpv marks selected is the pick.
    : selectedSubId != null
      ? (subDropdownItems.find((t) => t.id === selectedSubId) ?? subDropdownItems.find((t) => t.selected) ?? null)
      : (tracks.find((t) => t.type === "sub" && t.selected) ?? null);
  const partyOnTitle = party.status === "connected" && party.inSync && partyVideoKey != null
    && partyVideoKey === party.roomVideoKey && tracksReady && tracks.length > 0;
  const audioRefKey = JSON.stringify(trackRef(curAudio));
  const subRefKey = JSON.stringify(trackRef(curSub));
  useEffect(() => {
    if (!partyOnTitle || !party.isLeader || !partyVideoKey) return;
    publishLocalTracks({
      videoKey: partyVideoKey,
      audio: trackRef(curAudio),
      sub: trackRef(curSub),
      subOff: curSub == null,
    });
  }, [partyOnTitle, party.isLeader, partyVideoKey, audioRefKey, subRefKey]);
  const host = party.hostTracks;
  const matchAudio = partyOnTitle && !party.isLeader && host?.videoKey === partyVideoKey && host.audio
    ? findTrackMatch(audioTracks, host.audio) : null;
  const wantAudioId = matchAudio && !matchAudio.selected ? matchAudio.id : null;
  const matchSub = partyOnTitle && !party.isLeader && host?.videoKey === partyVideoKey && !host.subOff && host.sub
    ? findTrackMatch(subDropdownItems, host.sub) : null;
  const wantSub: number | "off" | null =
    !partyOnTitle || party.isLeader || host?.videoKey !== partyVideoKey ? null
    : host.subOff ? (curSub ? "off" : null)
    : matchSub && matchSub.id !== curSub?.id ? matchSub.id : null;
  useEffect(() => {
    if (wantAudioId == null && wantSub == null) { setTrackMatchOffer(null); return; }
    const h = getHostTracksLabel(host);
    setTrackMatchOffer({
      key: `${partyVideoKey}|${JSON.stringify(host)}`,
      label: h,
      apply: () => {
        if (wantAudioId != null) void onAudioPick(wantAudioId);
        if (wantSub === "off") void onSubOff();
        else if (wantSub != null) void onSubPick(wantSub);
      },
    });
  }, [wantAudioId, wantSub, partyVideoKey, host]);
  useEffect(() => () => setTrackMatchOffer(null), []);

  // The two track menus are memoized (see useLatestCallback), so their
  // handlers keep one identity across this component's renders.
  const onAudioPick = useLatestCallback(async (id: number | null) => {
    if (id == null) return;
    try {
      await invoke("set_audio_track", { track: id });
      window.dispatchEvent(new Event("aura:tracks-refresh"));
      const t = audioTracks.find((x) => x.id === id);
      fireToast(`Audio · ${t?.title ?? t?.lang?.toUpperCase() ?? `#${id}`}`);
      // Persist the picked LANGUAGE (not the numeric id:
      // ids change between releases) so a sibling episode
      // or a re-watch picks the same language automatically.
      if (activeTarget && t?.lang) {
        setTitleState(activeTarget.media_type, titleStateKey(activeTarget), {
          audio_lang: t.lang.toLowerCase(),
        });
      }
    } catch {}
  });
  const onSubOff = useLatestCallback(async () => {
    // True off: hide subtitles entirely. We use sub-visibility
    // because some libmpv builds reject `sid=no` after a sub-add.
    // A manual choice decides this file: no later auto-select,
    // external fallback or Off-preference mirror overrides it.
    subAutoSelectedRef.current = true;
    try {
      await invoke("set_subtitle_visibility", { visible: false });
      setSubsMuted(true);
      setSelectedSubId(null);
      fireToast("Subtitles off");
      if (activeTarget) {
        subOffWrittenKeyRef.current = titleStateKey(activeTarget);
        setTitleState(activeTarget.media_type, titleStateKey(activeTarget), {
          sub_lang: "off",
        });
      }
    } catch {}
  });
  const onSubPick = useLatestCallback(async (id: number | null) => {
    // Ignore picks while one is still landing. Adding an external
    // subtitle occupies the engine thread, so before this guard a
    // run of impatient clicks queued a run of blocking loads and
    // stalled every other playback command behind them. The
    // optimistic `setSelectedSubId` calls below are what make the
    // wait visible, so the user has no reason to click again.
    if (subPickBusyRef.current) return;
    subPickBusyRef.current = true;
    // A manual pick decides this file (see onOff above).
    subAutoSelectedRef.current = true;
    const prevSubId = selectedSubId;
    try {
    // Picking any track also re-enables visibility.
    try {
      await invoke("set_subtitle_visibility", { visible: true });
      setSubsMuted(false);
    } catch {}

    if (id == null) {
      setSelectedSubId(null);
      invoke("set_subtitle_track", { track: "no" })
        .then(() => window.dispatchEvent(new Event("aura:tracks-refresh")))
        .catch(() => {});
      return;
    }
    // Negative IDs are external addon entries (synthetic
    // negative IDs we mint in `subDropdownItems`).
    if (id < 0) {
      const ext = subDropdownItems.find((t) => t.id === id);
      const url = ext?.codec;
      if (!url) return;
      // If this URL has already been sub-added in this
      // session, MPV has an embedded track for it. Find that
      // track by matching title and just switch to it
      // instead of re-adding (which would create a duplicate).
      // The dedupe in `subDropdownItems` hides the external
      // entry once a track-refresh picks up the new embedded
      // track, but there's a brief window before that fires.
      const matching = embeddedSubTracks.find(
        (e) => e.title && e.title === ext?.title,
      );
      if (matching) {
        try {
          await invoke("set_subtitle_track", { track: matching.id });
          setSelectedSubId(matching.id);
          window.dispatchEvent(new Event("aura:tracks-refresh"));
          fireToast(
            `Subtitles · ${matching.title ?? matching.lang?.toUpperCase() ?? `#${matching.id}`}`,
          );
          if (activeTarget && matching.lang) {
            setTitleState(activeTarget.media_type, titleStateKey(activeTarget), {
              sub_lang: matching.lang.toLowerCase(),
            });
          } else {
            clearTitleSubOff();
          }
        } catch {}
        return;
      }
      try {
        // Optimistic. Adding an external subtitle is not instant,
        // and leaving the row on the OLD selection while it lands
        // is precisely what reads as "the pick did nothing".
        setSelectedSubId(id); // negative menu id until the refresh swaps in the live track
        // Pass title + lang so MPV labels the new track
        // sensibly (otherwise it auto-titles from the URL,
        // which surfaces as e.g. "1958307247" in the
        // dropdown). The title is also what powers the
        // dedupe above on the next refresh, so it is pinned to
        // this url for the rest of the file.
        if (ext?.title) extTitleByUrlRef.current.set(url, ext.title);
        await invoke("add_subtitle_to_mpv", {
          path: url,
          flag: "select",
          title: ext?.title,
          lang: ext?.lang ?? null,
        });
        window.dispatchEvent(new Event("aura:tracks-refresh"));
        fireToast(`Subtitles · ${ext?.lang?.toUpperCase() ?? "external"}`);
        if (activeTarget && ext?.lang) {
          setTitleState(activeTarget.media_type, titleStateKey(activeTarget), {
            sub_lang: ext.lang.toLowerCase(),
          });
        } else {
          clearTitleSubOff();
        }
      } catch (e) {
        setSelectedSubId(prevSubId);
        if (ext?.title && extTitleByUrlRef.current.get(url) === ext.title) {
          extTitleByUrlRef.current.delete(url);
        }
        console.error("sub-add failed", e);
      }
      return;
    }
    try {
      setSelectedSubId(id);
      await invoke("set_subtitle_track", { track: id });
      window.dispatchEvent(new Event("aura:tracks-refresh"));
      const t = subDropdownItems.find((x) => x.id === id);
      fireToast(`Subtitles · ${t?.title ?? t?.lang?.toUpperCase() ?? `#${id}`}`);
      if (activeTarget && t?.lang) {
        setTitleState(activeTarget.media_type, titleStateKey(activeTarget), {
          sub_lang: t.lang.toLowerCase(),
        });
      } else {
        clearTitleSubOff();
      }
    } catch { setSelectedSubId(prevSubId); }
    } finally {
      subPickBusyRef.current = false;
    }
  });
  const audioDelayRow = useMemo(() => ({
    label: "Audio sync",
    value: audioDelay,
    onMinus: () => nudgeAudioDelay(-0.1),
    onPlus:  () => nudgeAudioDelay(+0.1),
    onReset: resetAudioDelay,
  }), [audioDelay, nudgeAudioDelay, resetAudioDelay]);
  const openSyncPanel = useCallback(() => setSyncOpen(true), []);
  const closeSubsPicker = useCallback(() => setSubsOpen(false), [setSubsOpen]);
  const onSubsLoaded = useLatestCallback(() => {
    // A manual load decides this file and must be visible, also when
    // subtitles were Off (sub-visibility is independent of the track).
    subAutoSelectedRef.current = true;
    setSelectedSubId(null);
    setSubsMuted(false);
    invoke("set_subtitle_visibility", { visible: true }).catch(() => {});
    clearTitleSubOff();
    window.dispatchEvent(new Event("aura:tracks-refresh"));
  });
  const closeSyncPanel = useCallback(() => setSyncOpen(false), []);
  // The sync panel reads the playhead only when it opens (its anchor), so it
  // gets the live position of the render that opens it, held until it closes.
  const syncOpenTime = useMemo(() => (syncOpen ? getPlaybackTime() : 0), [syncOpen]);
  const subDelayRow = useMemo(() => ({
    label: "Subtitle sync",
    value: subDelay,
    onMinus: () => nudgeSubDelay(-0.1),
    onPlus:  () => nudgeSubDelay(+0.1),
    onReset: resetSubDelay,
    onLiveSync: openSyncPanel,
  }), [subDelay, nudgeSubDelay, resetSubDelay, openSyncPanel]);

  // ── Click interaction layer ────────────────────────────────────────
  // An invisible absolute layer behind the controls (z-0 within the
  // overlay) that captures click events on the video region. Single click
  // toggles play/pause; double click toggles fullscreen. We use a simple
  // single/double click discriminator with a 220 ms hold so dblclick wins
  // when both events fire together.
  //
  // When ANY child menu (audio/subs/speed/shader/more) or the OpenSubtitles
  // modal is open at mousedown time, we mark the upcoming click as
  // "menu-dismiss" and suppress the togglePause inside the click handler.
  // The menu's own outside-click handler closes it during the same
  // mousedown, so the user gets a single intuitive dismiss without an
  // accidental pause. A ref captures the snapshot SYNCHRONOUSLY at
  // mousedown so we don't race React's state batching for the close
  // notification.
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissNextClickRef = useRef(false);
  const handleVideoMouseDown = useCallback((e: React.MouseEvent) => {
    // LEFT BUTTON ONLY. React's onMouseDown fires for the secondary button but
    // onClick does not, and main.tsx suppresses `contextmenu`. So without this
    // guard a right-click while a menu is open arms the flag, no `click` ever
    // arrives to consume it, and the user's NEXT left-click on the video is
    // silently eaten. Latent while only `subsOpen` fed anyMenuOpen; reachable
    // every session once right-clicking over an open panel is a real gesture.
    if (e.button !== 0) return;
    // ASSIGNED on every press, never only set: a flag armed by a press whose
    // click never reached handleVideoClick (eaten by the Watch Party panel's
    // dismiss while a title-bar panel was also closing, or a press dragged
    // off the video) would otherwise eat the user's next deliberate click.
    dismissNextClickRef.current = anyMenuOpenRef.current;
  }, []);
  const handleVideoClick = useCallback(() => {
    // The rest of a double-click whose first click was the skip notice's Skip
    // or Hide (the notice went in that commit): not a pause.
    if (withinSkipNoticeClickGrace()) {
      dismissNextClickRef.current = false;
      return;
    }
    if (dismissNextClickRef.current) {
      dismissNextClickRef.current = false;
      // Cancel any pending single-click timer so a residual togglePause
      // from a previous click can't fire either.
      if (clickTimerRef.current) {
        clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
      return;
    }
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
      return; // swallowed by upcoming dblclick
    }
    clickTimerRef.current = setTimeout(() => {
      clickTimerRef.current = null;
      togglePause();
    }, 220);
  }, [togglePause]);
  const handleVideoDoubleClick = useCallback(() => {
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    // A double-click begun on the skip notice: not a fullscreen toggle.
    if (withinSkipNoticeClickGrace()) {
      dismissNextClickRef.current = false;
      return;
    }
    // If a menu was just dismissed by the first click of a double-tap,
    // don't enter fullscreen as a side-effect.
    if (dismissNextClickRef.current) {
      dismissNextClickRef.current = false;
      return;
    }
    onToggleFullscreen();
  }, [onToggleFullscreen]);

  return (
    <MenuTrackerCtx.Provider value={menuTracker}>
    <div
      ref={overlayRootRef}
      className="fixed inset-0 z-[9999] pointer-events-none"
      style={{ background: "transparent" }}
    >
      {/* ── Invisible click layer — captures clicks on the video region.
              Single click → play/pause, double click → fullscreen. Sits
              BELOW the buffering overlay and the control bar in DOM order
              so children intercept before reaching this layer. ── */}
      <div
        aria-hidden
        data-player-click-layer
        onMouseDown={handleVideoMouseDown}
        onClick={handleVideoClick}
        onDoubleClick={handleVideoDoubleClick}
        className={`absolute inset-0 cursor-pointer ${partyCover ? "pointer-events-none" : "pointer-events-auto"}`}
        style={{ background: "transparent" }}
      />

      {/* ── Status overlay — covers the player whenever it isn't
              actively progressing through the file:
                • before MPV emits a duration (still demuxing / negotiating
                  the stream): "Loading"
                • before the first frame has actually rendered (loadfile is
                  done, but cache-pause-initial / paused-for-cache is still
                  filling): "Loading"
                • cache stall mid-playback (`paused-for-cache`): "Buffering"
              Manual user pause is NOT covered (intentional pause shouldn't
              hide the frame the user is looking at). ── */}
      <BufferingOverlay
        show={!partyCover && (!firstFrameSeen || buffering || seekLoading || isTrailerResolving)}
        statusText={isTrailerResolving ? "Switching quality" : !firstFrameSeen ? "Loading" : buffering ? "Buffering" : "Seeking"}
        bufferPct={bufferPct}
        title={titleForBuffer}
        logo={logoForBuffer}
      />

      {/* ── Transient toast — fires for control changes via `fireToast()` ── */}
      {toast && (
        <div
          className="absolute left-1/2 -translate-x-1/2 z-30 pointer-events-none
                     px-5 py-2.5 rounded-full
                     aura-glass-player
                     text-white text-[14px] font-medium tracking-wide"
          style={{
            top: isFullscreen ? "10%" : "calc(10% + 36px)",
            animation: "aura-toast-pop 220ms cubic-bezier(0.34, 1.56, 0.64, 1)",
          }}
        >
          {toast}
        </div>
      )}

      {/* ── Skip-window controller — owns auto-skip, prompt toast, and
              the Skip Segment key. Renders nothing when no
              skip window is active or when the active window is in
              auto mode. Mounted at the player root (not in the bottom
              control bar) so its keybinds stay alive even when the
              control bar fades out. ── */}
      <SkipController
        duration={duration}
        seekAbsolute={seekAbsolute}
        isFullscreen={isFullscreen}
        loadKey={loadKey}
        skipKey={skipKeybinding}
        controlsVisible={controlsVisible}
        ready={tracksReady}
        skipModes={skipModes}
        partyLocked={partyFollower || partyHeld}
        offersSkip={!isLive && !isTrailer}
      />

      {/* ── Top scrim: a gradient fade from black to transparent so the
              title + episode info stay readable over bright backgrounds
              (e.g. anime opening sky shots). Sits BEHIND the title bar
              (z-0) and fades with the controls. Windowed it starts under
              the 36 px TitleBar (which is opaque there), so its densest
              part lies behind the title instead of behind the bar. ── */}
      <div
        className="aura-player-top-scrim absolute inset-x-0 pointer-events-none transition-opacity duration-500 ease-in-out"
        style={{
          top: isFullscreen ? 0 : 36,
          opacity: controlsVisible ? 1 : 0,
        }}
      />

      {/* ── Top bar: back (exit playback) + prominent title + (optional)
              episode. In windowed mode the Aura TitleBar (36 px) sits
              above this overlay, so the row starts at 16 + 36 = 52 px; in
              fullscreen the TitleBar is unmounted and it is a clean 16 px
              inset. `left-6` is the top-left stack's own inset
              (PlayerStackSlot, NextUpCta), so the back button's edge and
              the skip card's edge line up. ── */}
      <div
        className={`absolute left-6 right-6 flex items-center gap-3
                    pointer-events-auto transition-opacity duration-300`}
        style={{
          opacity: controlsVisible ? 1 : 0,
          top: isFullscreen ? 16 : 16 + 36,
          // Faded out, the row takes no clicks: a blind click at the top left
          // would otherwise exit playback through the invisible back button,
          // and the title band would swallow the video layer's pause /
          // fullscreen clicks. The first move wakes the row (EpisodeEdgeTrigger
          // does the same).
          pointerEvents: controlsVisible ? "auto" : "none",
        }}
      >
        {/* Icon only, still the player material (no backdrop over the
            video). Esc exits playback only while windowed: in fullscreen
            it leaves fullscreen first, so the hint follows. */}
        <Tooltip text="Exit playback" shortcut={isFullscreen ? undefined : "Esc"} pos="bottom" className="flex-shrink-0">
          <button
            type="button"
            onClick={onExitPlayback}
            aria-label="Exit playback"
            className="aura-glass-player aura-player-btn aura-player-back aura-glass-press flex items-center justify-center w-10 h-10 rounded-full
                       text-white/85 hover:text-white"
          >
            <BackIcon />
          </button>
        </Tooltip>
        {activeTarget && (
          // The title block is plain text over the video, no surface (the
          // user's call, 2026-11-22: the glass box around it read as one
          // box too many). Legibility comes from the dense, tight text
          // shadow (`.aura-player-title`, styles/glass-player.css), the top
          // scrim above and its corner shade; the accent code is the mark
          // text with a higher lightness floor (`.aura-player-title-code`).
          <div className="aura-player-title flex-1 min-w-0 flex flex-col gap-0.5 select-none">
            <h1 className="text-white text-2xl font-semibold tracking-tight leading-[1.1] truncate">
              {activeTarget.name}
            </h1>
            {(activeTarget.episode || activeTarget.episode_title) && (
              <p className="text-white/90 text-[13.5px] font-medium tracking-[0.02em] truncate">
                {activeTarget.episode && (
                  <span className="aura-player-title-code font-mono mr-2">
                    {activeTarget.episode}
                    {/* Absolute-episode annotation on a saga show that uses
                        per-season numbering (empty otherwise). absolute_episode_num
                        is stamped by App's target enrichment for season > 1. */}
                    {(() => {
                      const tag = formatAbsoluteEpisode(
                        activeTarget.series_id ?? activeTarget.id,
                        activeTarget.episode_num,
                        activeTarget.absolute_episode_num,
                      );
                      return tag ? <span className="text-white/75 ml-1.5">{tag}</span> : null;
                    })()}
                  </span>
                )}
                {activeTarget.episode_title && (
                  <span className="text-white/90">{activeTarget.episode_title}</span>
                )}
                {chapterLabel && (
                  <span className="font-mono text-white/75 text-[12px] ml-2.5" title={chapterLabel.title}>
                    {chapterLabel.text}
                  </span>
                )}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Bottom gradient vignette: darkens bright video behind the control bar.
          Its gradient and fade live in glass-misc.css (.aura-player-vignette),
          which lightens it while the bar below is marked real glass; that rule
          needs this div to stay a PRECEDING SIBLING of the bar's wrapper. */}
      <div
        className="aura-player-vignette absolute inset-x-0 bottom-0 h-56 pointer-events-none"
        style={{ opacity: controlsVisible ? 1 : 0 }}
      />

      {/* ── Bottom: control bar ── */}
      <div
        className="absolute inset-x-0 bottom-6 flex justify-center px-6
                   pointer-events-none transition-opacity duration-500 ease-in-out"
        data-bar-faded={barFaded ? "" : undefined}
        style={{ opacity: controlsVisible ? 1 : 0 }}
      >
        <div
          ref={glassBarRef}
          className="aura-glass-player aura-player-bar rounded-[22px] px-4 pt-2 pb-3 w-full max-w-[1100px]
                     pointer-events-auto"
        >
          {/* ── Scrubber (full-width row). VOD gets the full thumbnail
              scrubber; Live TV gets the DVR scrubber (rewind within the
              demuxer back-buffer, "Go Live" to snap back to the edge). ── */}
          {!isLive && (
            <div
              className={`px-1.5 pt-0.5 ${partyFollower ? "pointer-events-none opacity-60" : ""}`}
              onMouseEnter={() => setScrubberHovered(true)}
              onMouseLeave={() => setScrubberHovered(false)}
            >
              <PlaybackTimeView coarse={barFaded}>
                {(time) => (
                  <Scrubber
                    value={scrubValue ?? time}
                    max={duration || 1}
                    onScrubStart={() => setScrubValue(getPlaybackTime())}
                    onScrub={(v) => setScrubValue(v)}
                    onScrubEnd={(v) => {
                      seekAbsolute(v);
                      setScrubValue(null);
                    }}
                    progressPct={duration > 0 ? ((scrubValue ?? time) / duration) * 100 : 0}
                    segments={skipWindowsForScrub}
                    skipModes={skipModes}
                    thumbnailAt={
                      // Trailers play off a googlevideo CDN URL that ffmpeg can't
                      // reliably seek/range-probe for hover frames, so skip thumbs.
                      streamUrl && !isTrailer
                        ? (sec) => hoverThumb(streamUrl, sec)
                        : undefined
                    }
                    thumbStream={streamUrl}
                    thumbsHeld={previewsHeld}
                  />
                )}
              </PlaybackTimeView>
            </div>
          )}
          {isLive && (
            // Defensive: a party follower is never on Live TV (live reports a
            // null videoKey ⇒ never in sync ⇒ partyFollower stays false), but
            // disable the DVR scrubber under the flag anyway for consistency.
            <div
              className={partyFollower ? "pointer-events-none opacity-60" : ""}
              onMouseEnter={() => setScrubberHovered(true)}
              onMouseLeave={() => setScrubberHovered(false)}
            >
              <LiveScrubber
                windowStart={dvr.windowStart}
                edge={dvr.edge}
                position={dvr.position}
                atLive={dvr.atLive}
                onSeek={(t) => seekAbsolute(t)}
                onGoLive={goLive}
              />
            </div>
          )}

          {/* ── Button row — order: Rewind ▶ Play/Pause ▶ Forward ── */}
          {/* gap-1.5 (6 px) keeps the row tight; pill buttons (Speed,
              Shader) carry less horizontal padding (px-2.5 vs px-3)
              so they don't visually bloat against the round neighbours
              and the rhythm stays even across the bar. */}
          <div className="flex items-center gap-1.5 mt-1">
            {/* Back-10 is available for Live TV too — it rewinds within the
                demuxer back-buffer (the DVR window). Forward-10 only shows
                when behind live (catching up toward the edge); at the live
                edge there's nothing ahead to seek into. */}
            <div className={`flex items-center gap-1.5 ${partyFollower ? "opacity-[0.45] pointer-events-none" : ""}`}>
              <IconButton
                onClick={() => seekRelative(-seekStep)}
                label={`Skip back ${seekStep} seconds`}
                tooltip={`Back ${seekStep} s`}
              >
                <ReplayIcon />
              </IconButton>

              <Tooltip text={paused ? "Play (Space)" : "Pause (Space)"} pos="top">
                <button
                  onClick={togglePause}
                  aria-label={paused ? "Play" : "Pause"}
                  className="aura-glass-flat is-primary aura-glass-press flex items-center justify-center
                             w-11 h-11 rounded-full flex-shrink-0"
                >
                  {paused ? <PlayIcon /> : <PauseIcon />}
                </button>
              </Tooltip>

              {(!isLive || !dvr.atLive) && (
                <IconButton
                  onClick={() => seekRelative(seekStep)}
                  label={`Skip forward ${seekStep} seconds`}
                  tooltip={`Forward ${seekStep} s`}
                >
                  <ForwardIcon />
                </IconButton>
              )}
            </div>

            {partyFollower && (
              <span className="ml-2 flex items-center gap-1 text-amber-200/85 text-[11.5px] whitespace-nowrap
                               [text-shadow:_0_1px_3px_rgba(0,0,0,0.8)]">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                     strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <rect x="4" y="11" width="16" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" />
                </svg>
                Leader controls playback
              </span>
            )}

            {/* Time display — current / total. For Live TV: a LIVE badge at
                the edge, or how far behind live when rewound into the DVR
                buffer. */}
            {isLive ? (
              dvr.atLive ? (
                <div className="ml-2 flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-red-500" style={{ boxShadow: "0 0 8px rgba(239,68,68,0.7)" }} />
                  <span className="text-red-300/90 font-semibold text-[12px] tracking-wide">LIVE</span>
                </div>
              ) : (
                <div className="aura-player-time-dim ml-2 flex items-center gap-1.5 text-white/70 font-mono text-[12px] tabular-nums">
                  <span className="w-1.5 h-1.5 rounded-full bg-white/40" />
                  <span>−{fmtBehind(Math.max(0, dvr.edge - dvr.position))} behind</span>
                </div>
              )
            ) : (
              <div className="ml-2 flex items-center gap-2 text-white/85 font-mono text-[12.5px] tabular-nums">
                {/* coarse: the text only shows whole seconds. */}
                <span><PlaybackTimeView coarse>{(time) => fmt(scrubValue ?? time)}</PlaybackTimeView></span>
                {/* Arbitrary value: the player's dim-text floor would lift /50 to the duration's 0.6. */}
                <span className="text-white/[0.5]">/</span>
                <span className="aura-player-time-dim text-white/60">{fmt(duration)}</span>
              </div>
            )}

            {/* TRAILER badge — distinguishes a trailer session from a normal
                watch (and from LIVE). Sits right after the time display. */}
            {isTrailer && (
              <div className="ml-2 flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-violet-400" style={{ boxShadow: "0 0 8px rgba(167,139,250,0.7)" }} />
                <span className="text-violet-200/90 font-semibold text-[12px] tracking-wide">TRAILER</span>
              </div>
            )}

            {/* The Skip OP / ED / Recap / Preview pill that used to sit here
                moved into the skip notice at the top left (SkipController), as
                an action button laid out like the Next Up card's. */}

            {/* Spacer */}
            <div className="flex-1" />

            {/* Volume with hover-expanding slider */}
            <VolumeControl
              volume={volume}
              isMuted={isMuted}
              onMute={toggleMute}
              onChange={commitVolume}
              Icon={VolumeIconForLevel}
            />

            {/* Speed — disabled for a party follower (rate isn't synced, so a
                follower at a different speed would constantly drift + re-seek). */}
            <div className={partyFollower ? "pointer-events-none opacity-[0.45]" : ""}>
              <SpeedMenu speed={speed} onChange={commitSpeed} />
            </div>

            {/* Audio tracks — always render the dropdown so the dedicated
                voice-track button is present even before MPV resolves
                (it's empty-state-friendly via `emptyHint`). */}
            <TrackMenu
              label="Audio (Language)"
              tooltip="Audio language / track"
              icon={AUDIO_ICON_EL}
              tracks={audioTracks}
              allowOff={false}
              onPick={onAudioPick}
              emptyHint="No audio tracks reported yet"
              delay={audioDelayRow}
            />

            {/* Subtitle tracks — embedded MPV tracks merged with external
                addon-supplied .srt/.vtt URLs. Clicking an external entry
                first sub-adds it (so MPV picks up the file) then activates. */}
            <TrackMenu
              label="Subtitles"
              tooltip="Subtitle track"
              icon={SUBS_ICON_EL}
              tracks={subDropdownItems}
              isOff={subsMuted}
              onOff={onSubOff}
              onPick={onSubPick}
              emptyHint="No subtitle tracks"
              delay={subDelayRow}
            />

            {/* Subtitle styling — same six controls as Settings, inline. */}
            <SubtitleStyleMenu onOpenChange={setSubStyleOpen} />

            {/* Shader / upscaler */}
            <ShaderPicker
              activeTarget={activeTarget}
              loadKey={loadKey}
              isAnime={isAnime}
              readGate={duration > 0 && firstFrameSeen && !buffering && !seekLoading}
              controlsVisible={controlsVisible}
            />

            {/* Panscan / fill-screen toggle — for ultrawide vs 16:9 mismatches.
                Sits just left of Fullscreen so the two screen-shape controls
                are spatially grouped. */}
            <PanscanButton activeTarget={activeTarget} />

            {/* Fullscreen */}
            <Tooltip text={isFullscreen ? "Exit fullscreen (F / Esc)" : "Fullscreen (F)"} pos="top">
              <button
                onClick={onToggleFullscreen}
                aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
                data-on={isFullscreen}
                className="aura-bar-btn flex items-center justify-center w-10 h-10 rounded-full flex-shrink-0"
              >
                {isFullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
              </button>
            </Tooltip>

            {/* Trailer quality — only during trailer playback. Sits left of
                the "more" menu, grouped with the other stream-shaping pills. */}
            {isTrailer && onSetTrailerQuality && (
              <TrailerQualityMenu
                quality={trailerQuality}
                label={trailerQualityLabel}
                maxHeight={trailerMaxHeight}
                resolving={isTrailerResolving}
                onSelect={onSetTrailerQuality}
              />
            )}

            {/* Three-dots / gear menu — AniSkip, Switch source, Copy link,
                Download, External player. Anchored to the far right so it reads
                as the bar's catch-all "more" affordance. */}
            <MoreMenu
              streamUrl={streamUrl}
              activeTarget={activeTarget}
              isAnime={isAnime}
              getTime={getPlaybackTime}
              duration={duration}
              skipWindows={skipWindowsForScrub}
              isFullscreen={isFullscreen}
            />
          </div>
        </div>
      </div>

      {/* In-playback episode drawer — hover-right-edge trigger + the
          shared EpisodePanel (EOS Spotlight spec, Phase 4). Only mounts
          for series/anime (App passes `episodePanel` null for movies).
          Lives inside MenuTrackerCtx so its open state freezes the
          control-bar auto-hide and the overlay swallows the dismiss
          click — same as the other submenus. */}
      {episodePanel && <EpisodeEdgeTrigger {...episodePanel} controlsVisible={controlsVisible} />}

      {/* SubtitlePicker (OpenSubtitles search overlay) */}
      <SubtitlePicker
        open={subsOpen}
        initialQuery={activeTarget?.name}
        initialImdbId={
          activeTarget?.media_type === "movie" || activeTarget?.media_type === "series"
            ? activeTarget.id
            : undefined
        }
        streamUrl={streamUrl}
        streamHash={streamHash}
        onClose={closeSubsPicker}
        onLoaded={onSubsLoaded}
      />

      {/* Live Subtitle Sync: cue picker. Sibling of SubtitlePicker, inside
          MenuTrackerCtx so its own `useMenuOpenSync(open)` freezes the
          control-bar auto-hide while it is up. Owns nothing: the delay, the
          drift multiplier and the first two-point anchor all live in this
          component's state so they survive the panel closing and reopening. */}
      <SubtitleSyncPanel
        open={syncOpen}
        onClose={closeSyncPanel}
        currentTime={syncOpenTime}
        paused={paused}
        togglePause={togglePause}
        tracks={tracks}
        streamUrl={streamUrl}
        subDelay={subDelay}
        setSubDelay={setSubDelay}
        subSpeed={subSpeed}
        setSubSpeed={setSubSpeed}
        firstAnchor={syncFirstAnchor}
        setFirstAnchor={setSyncFirstAnchor}
      />

      {/* Performance OSD */}
      <CinemaSuite
        isFullscreen={isFullscreen}
        pollGate={duration > 0 && firstFrameSeen && !buffering && !seekLoading}
      />
    </div>
    </MenuTrackerCtx.Provider>
  );
}

// ---------------------------------------------------------------------------
// Live DVR — rewind a live stream within mpv's demuxer back-buffer.
//
// We never read mpv's cache-state node property (that's the documented
// get_property-race crash path). Instead we estimate the live edge purely
// from the `time` the engine already streams plus wallclock: while we're
// riding the edge, edge==time and advances 1 s/s; once the user rewinds,
// `time` falls behind the estimate and the edge keeps growing on wallclock
// alone. A large backward jump (channel switch / stream restart) re-anchors.
//
// The window is a conservative fixed span (the engine keeps 128 MiB of back-
// buffer ≈ a few minutes; seeks past the real floor are clamped by mpv, so a
// slightly-generous window is harmless). RAM-only, freed on stop — nothing is
// persisted and nothing is stored server-side.
// ---------------------------------------------------------------------------

/** Conservative rewind window (s). The 128 MiB back-buffer holds ~2–5 min
 *  depending on bitrate; mpv clamps over-seeks, so this only bounds the UI. */
const DVR_WINDOW_S = 150;
/** Within this many seconds of the estimated edge counts as "at live". */
const DVR_EDGE_TOL_S = 6;

interface LiveDvrState {
  atLive: boolean;
  /** Estimated live-edge position, in `time` units. */
  edge: number;
  /** Earliest seekable position shown in the UI. */
  windowStart: number;
  /** Current playback position clamped to the window. */
  position: number;
}

function useLiveDvr(isLive: boolean, streamKey: string | null): LiveDvrState {
  const anchor = useRef<{ t: number; wall: number; init: boolean; key: string | null }>({
    t: 0, wall: 0, init: false, key: null,
  });
  const [state, setState] = useState<LiveDvrState>({ atLive: true, edge: 0, windowStart: 0, position: 0 });
  const lastEmit = useRef<LiveDvrState | null>(null);

  // mpv fires time-pos events many times per second; the DVR scrubber only
  // moves sub-pixel between them, so committing a fresh state object each
  // event re-rendered the whole PlayerOverlay on every tick (the live-lag
  // cause). Dedupe to whole-second granularity: re-emit only when a
  // visible value changes.
  const commit = (next: LiveDvrState) => {
    const prev = lastEmit.current;
    if (
      prev &&
      prev.atLive === next.atLive &&
      Math.round(prev.edge) === Math.round(next.edge) &&
      Math.round(prev.windowStart) === Math.round(next.windowStart) &&
      Math.round(prev.position) === Math.round(next.position)
    ) {
      return;
    }
    lastEmit.current = next;
    setState(next);
  };

  usePlaybackClock((time) => {
    if (!isLive) {
      anchor.current.init = false;
      anchor.current.key = streamKey;
      return;
    }
    const now = Date.now() / 1000;

    // First sample, a CHANNEL SWITCH (streamKey changed — isLive stays true so
    // the !isLive reset above never fires, and a fresh channel's `time` resets
    // to ~0 which the est-relative test below can miss), or an in-channel
    // stream restart where `time` drops well below the window floor → discard
    // the prior anchor and re-anchor to the new live edge on this sample.
    const est = anchor.current.t + (now - anchor.current.wall);
    if (!anchor.current.init || anchor.current.key !== streamKey || time < est - DVR_WINDOW_S - 60) {
      anchor.current = { t: time, wall: now, init: true, key: streamKey };
      commit({
        atLive: true,
        edge: time,
        windowStart: Math.max(0, time - DVR_WINDOW_S),
        position: time,
      });
      return;
    }

    const atLive = time >= est - DVR_EDGE_TOL_S;
    // Advance the edge anchor ONLY for a genuinely NEWER live frame (time
    // beyond the wallclock estimate), never just because we're near the edge.
    // Re-anchoring on "near" collapsed the estimate backward after a Go-Live
    // seek to (edge − 3): that seeked position is within tolerance, so it used
    // to reset edge = edge − 3, and each repeated click walked the edge (and
    // the seek target) backward toward the start of the stream. Keeping the
    // edge monotonic means Go Live always targets the true live frontier.
    if (time > est) {
      anchor.current = { t: time, wall: now, init: true, key: streamKey };
    }
    const edge = anchor.current.t + (now - anchor.current.wall);
    commit({
      atLive,
      edge,
      windowStart: Math.max(0, edge - DVR_WINDOW_S),
      position: Math.min(Math.max(time, 0), edge),
    });
  }, [isLive, streamKey]);

  return state;
}

/** Live DVR scrub bar: a red fill from the window start to the current
 *  position, a draggable thumb, and a Live pill that snaps back to the edge.
 *  Seeks are committed on pointer-up (no seek-storm). */
function LiveScrubber({
  windowStart,
  edge,
  position,
  atLive,
  onSeek,
  onGoLive,
}: {
  windowStart: number;
  edge: number;
  position: number;
  atLive: boolean;
  onSeek: (t: number) => void;
  onGoLive: () => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const span = Math.max(1, edge - windowStart);
  const shown = drag ?? position;
  const pct = Math.max(0, Math.min(100, ((shown - windowStart) / span) * 100));

  const timeAt = (clientX: number): number => {
    const el = trackRef.current;
    if (!el) return position;
    const r = el.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    return windowStart + f * span;
  };

  return (
    <div className="flex items-center gap-2.5 px-1.5 pt-0.5">
      <div
        ref={trackRef}
        className="group relative flex-1 h-1.5 rounded-full bg-white/15 cursor-pointer"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag(timeAt(e.clientX));
        }}
        onPointerMove={(e) => {
          if (drag != null) setDrag(timeAt(e.clientX));
        }}
        onPointerUp={(e) => {
          const t = drag ?? timeAt(e.clientX);
          setDrag(null);
          onSeek(t);
        }}
      >
        <span
          className="absolute inset-y-0 left-0 rounded-full bg-red-500/80"
          style={{ width: `${pct}%` }}
        />
        <span
          className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full
                     bg-white shadow opacity-0 group-hover:opacity-100 transition-opacity"
          style={{ left: `${pct}%` }}
        />
      </div>
      <button
        type="button"
        onClick={onGoLive}
        aria-label="Go to live edge"
        title={atLive ? "Live" : "Go to live"}
        className={[
          "flex items-center gap-1.5 px-2.5 h-6 rounded-full text-[11px] font-semibold tracking-wide transition-colors flex-shrink-0",
          atLive
            ? "bg-red-500/15 text-red-300/90 cursor-default"
            : "bg-white/8 text-white/70 hover:bg-white/15 hover:text-white",
        ].join(" ")}
      >
        <span
          className={["w-2 h-2 rounded-full", atLive ? "bg-red-500" : "bg-white/40"].join(" ")}
          style={atLive ? { boxShadow: "0 0 8px rgba(239,68,68,0.7)" } : undefined}
        />
        {atLive ? "LIVE" : "GO LIVE"}
      </button>
    </div>
  );
}

/** Compact "behind live" offset — "8s", "1:23", "12:05". */
function fmtBehind(seconds: number): string {
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Scrubber — animated gradient progress + draggable thumb.
// ---------------------------------------------------------------------------

/** A scrub-bar preview frame. Either a standalone image (`src` only)
 *  or a crop from a BIF / WebVTT sprite sheet (`src` + sprite rect, in
 *  device px). This is the stable contract the thumbnail-source layer
 *  (ROADMAP / task #11) resolves into; the Scrubber renders it with a
 *  loading animation until the underlying image actually loads. */
function Scrubber({
  value, max, progressPct, onScrubStart, onScrub, onScrubEnd, segments,
  skipModes, thumbnailAt, thumbStream, thumbsHeld,
}: {
  value: number;
  max: number;
  progressPct: number;
  onScrubStart: () => void;
  onScrub: (v: number) => void;
  onScrubEnd: (v: number) => void;
  /** AniSkip OP/ED/recap windows for the current episode. Rendered as
   *  amber bands overlaid on the scrub fill so the user can see where
   *  skip boundaries land. Hovering shows the kind + timestamps. */
  segments?: AuraSkipWindow[];
  /** The user's per-kind skip modes (null until read). Only used to mark a
   *  window that prompts although its kind is on Auto. */
  skipModes?: SkipModes | null;
  /** Async resolver: returns the data URL + the ACTUAL `playback-time`
   *  at which mpv produced the frame, or null when none is available
   *  (extraction failed / no engine). Optional — when absent the
   *  scrubber still shows the timestamp tooltip on hover, just no
   *  image. Wired by PlayerOverlay to the native `extract_thumbnail`
   *  libmpv engine. Reporting `at` lets us cache at the frame's real
   *  second so an immediate re-hover at the same second hits the cache
   *  instead of re-paying the seek+screenshot cost. */
  thumbnailAt?: (seconds: number) => Promise<{ data_url: string; at: number } | null>;
  /** The stream the frames come from: another one makes a shown frame stale. */
  thumbStream: string | null;
  /** Ask for no frame now (src/thumbGate.ts). One already shown stays; a hover
   *  without one gets it when the hold ends. */
  thumbsHeld: boolean;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [hoverPct, setHoverPct] = useState<number | null>(null);
  // Hovered segment + cursor x in track-relative px so the tooltip
  // can anchor near the pointer instead of jumping band-to-band on
  // wide windows. Updated on segment-band pointer move; cleared on
  // band leave AND on full-track leave.
  const [hoveredSegment, setHoveredSegment] = useState<{
    seg: AuraSkipWindow;
    leftPct: number;
  } | null>(null);

  // Hover thumbnails are always on (the toggle was removed — low
  // resource cost, good UX). The frame box still only renders when an
  // engine is wired AND a frame resolves/loads.
  // Seconds at the cursor (null when not hovering). Drives the always-
  // on timestamp tooltip and the debounced frame lookup.
  const hoverSec = hoverPct != null ? (hoverPct / 100) * max : null;
  // Integer-second bucket. The fetch debounce keys on THIS, not the
  // float `hoverSec`, so sub-second mouse moves WITHIN the same integer
  // second don't reset the 220 ms timer. Earlier code keyed the effect
  // dep on `hoverSec` directly, which meant every pointermove (every
  // ~8-16 ms) re-ran the effect, the cleanup cancelled the pending
  // 220 ms timer, and a fresh timer was scheduled — so as long as the
  // user kept moving (even slowly) the timer NEVER fired and no fetch
  // was issued. The visible symptom was "the displayed thumb only
  // updates when the mouse leaves and re-enters the bar": leaving
  // cleared `hoverSec` (separate effect below), re-entering populated
  // a fresh `hoverSec` once → effect ran → timer fired → fetch
  // succeeded → new thumb displayed. Bucketing the dep on `Math.floor`
  // is the minimal correct fix: continuous hovering WITHIN an integer
  // second leaves the timer alone (it fires after 220 ms), and only
  // CROSSING an integer-second boundary cancels and re-schedules.
  const hoverIntSec = hoverSec != null ? Math.max(0, Math.floor(hoverSec)) : null;

  // Async hover-thumbnail resolution. The engine (native libmpv
  // screenshot) is slow + serialised, so we DEBOUNCE on hover-settle,
  // single-flight via a request id, and cache per integer-second. The
  // stale frame is cleared the instant the target second changes, so
  // the loading animation shows — never the previous frame.
  const thumbnailAtRef = useRef(thumbnailAt);
  useEffect(() => { thumbnailAtRef.current = thumbnailAt; }, [thumbnailAt]);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  // The integer-second the current `thumbUrl` corresponds to (the sec
  // for which the cached/fetched thumb was set). The render gates the
  // <img> on `thumbUrlSec === hoverIntSec` so a stale URL — left over
  // while the new fetch is in flight, OR carried briefly because React
  // hasn't committed the setThumbUrl(null) yet, OR re-set by a late-
  // arriving superseded .then — can never paint on top of a different
  // hover position. Symptom this fixes: "after a thumb generates, the
  // OLD thumb is shown for 1-2 s when moving to a new second before
  // the new one resolves" (the user-reported regression after 837f850
  // switched the effect dep to hoverIntSec). With this gate the user
  // sees the loader during fetch latency, never a stale frame.
  const [thumbUrlSec, setThumbUrlSec] = useState<number | null>(null);
  const [thumbBusy, setThumbBusy] = useState(false);
  const thumbReqRef = useRef(0);
  // What `thumbUrl` shows, so the end of a hold does not fetch it again.
  const shownThumbRef = useRef<{ stream: string | null; sec: number } | null>(null);
  // Escalating loader copy. A cold extraction can take several seconds — the
  // warm FFI engine burns its seek/restart timeouts BEFORE the ffmpeg-per-hover
  // fallback even starts — so a bare spinner reads as frozen. Staged off the
  // same hoverIntSec lifecycle as the fetch: 0 = spinner only (fast hovers stay
  // clean), then a label steps up as the wait grows so the user sees it's still
  // working rather than stuck.
  const [thumbLoaderStage, setThumbLoaderStage] = useState(0);

  useEffect(() => {
    // Bump reqId FIRST so any in-flight `.then` from a prior effect run sees a
    // mismatch and discards — the supersession guard that stops a late fetch
    // painting over a newer hover.
    const reqId = ++thumbReqRef.current;
    if (!thumbnailAtRef.current || hoverIntSec == null) return;
    const sec = hoverIntSec;
    const shown = shownThumbRef.current;
    if (shown && shown.sec === sec && shown.stream === thumbStream) return;
    shownThumbRef.current = null;
    // Always extract a FRESH frame for this second — no cache, no recycled or
    // approximate frames (those showed a far-off "wrong" frame). Drop the prior
    // frame immediately (+ thumbUrlSec=null) so the loader shows during fetch
    // latency, never the previous second's image.
    setThumbUrl(null);
    setThumbUrlSec(null);
    setThumbBusy(!thumbsHeld);
    if (thumbsHeld) return;
    const timer = setTimeout(() => {
      const fn = thumbnailAtRef.current;
      if (!fn) { setThumbBusy(false); return; }
      fn(sec)
        .then((res) => {
          if (reqId !== thumbReqRef.current) return; // superseded
          if (res) {
            setThumbUrl(res.data_url);
            setThumbUrlSec(sec);
            shownThumbRef.current = { stream: thumbStream, sec };
          } else {
            setThumbUrl(null);
            setThumbUrlSec(null);
          }
          setThumbBusy(false);
        })
        .catch(() => {
          if (reqId !== thumbReqRef.current) return;
          setThumbUrl(null);
          setThumbUrlSec(null);
          setThumbBusy(false);
        });
    }, 220);
    return () => clearTimeout(timer);
  }, [hoverIntSec, thumbsHeld, thumbStream]);

  // Drive the escalating loader copy off the same per-second lifecycle as the
  // fetch: reset on each new hovered second, then step the label up as the wait
  // grows (2.5 s → "Generating preview", 9 s → "Slow stream, still working").
  useEffect(() => {
    setThumbLoaderStage(0);
    if (hoverIntSec == null || thumbsHeld) return;
    const t1 = window.setTimeout(() => setThumbLoaderStage(1), 2500);
    const t2 = window.setTimeout(() => setThumbLoaderStage(2), 9000);
    return () => { window.clearTimeout(t1); window.clearTimeout(t2); };
  }, [hoverIntSec, thumbsHeld]);

  // Leaving the track: invalidate any in-flight request and clear.
  useEffect(() => {
    if (hoverSec == null) {
      thumbReqRef.current += 1;
      shownThumbRef.current = null;
      setThumbUrl(null);
      setThumbUrlSec(null);
      setThumbBusy(false);
    }
  }, [hoverSec]);

  const pctFromEvent = useCallback((clientX: number): number => {
    const el = trackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  }, []);

  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDragging(true);
    onScrubStart();
    onScrub(pctFromEvent(e.clientX) * max);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const pct = pctFromEvent(e.clientX) * 100;
    setHoverPct(pct);
    // OP/ED segment hover is driven from the cursor's X across the
    // FULL track height — the same vertical leeway the thumbnail
    // already gets — rather than the 4px band's own pointer events
    // (which demanded pixel-perfect aim on the bar). `drawableSegments`
    // is initialised by render time; this only runs on pointer events.
    const hit = drawableSegments.find(
      (s) => pct >= s.leftPct && pct <= s.leftPct + s.widthPct,
    );
    setHoveredSegment(
      hit ? { seg: hit, leftPct: hit.leftPct + hit.widthPct / 2 } : null,
    );
    if (!dragging) return;
    onScrub(pctFromEvent(e.clientX) * max);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!dragging) return;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    setDragging(false);
    onScrubEnd(pctFromEvent(e.clientX) * max);
  };

  // Format mm:ss / h:mm:ss for the tooltip timestamps.
  const fmtTime = (sec: number): string => {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
    return `${m}:${String(r).padStart(2, "0")}`;
  };

  // Filter segments to those that are within-duration AND have a
  // sane width — guards against malformed AniSkip rows (start > end,
  // negative timestamps, end past duration) that would otherwise
  // render as garbled bands extending off the track. Important:
  // bail entirely when max ≤ 1 — that's the duration=0 fallback in
  // the parent's `max || 1`, and any segment computed against it
  // would render at thousands-of-percent left offsets that escape
  // the scrub track horizontally.
  const drawableSegments = useMemo(() => {
    if (!segments || max <= 1) return [];
    return segments
      .filter((s) => s.end > s.start && s.end > 0 && s.start < max)
      .map((s) => {
        // Clamp end to the track's right edge so windows that extend
        // past `max` (rare but real — AniSkip submitters sometimes
        // record an `endTime` slightly past the actual runtime) stop
        // at 100% instead of continuing into the void.
        const clampedStart = Math.max(0, s.start);
        const clampedEnd   = Math.min(max, s.end);
        const leftPct  = Math.max(0, Math.min(100, (clampedStart / max) * 100));
        const widthPct = Math.max(0, Math.min(100 - leftPct, ((clampedEnd - clampedStart) / max) * 100));
        return { ...s, leftPct, widthPct };
      })
      .filter((s) => s.widthPct > 0.05);
  }, [segments, max]);

  // Band colours — amber regardless of mode (the user wants a
  // single recognisable colour); slightly higher opacity when auto-
  // skip is armed so the user knows the bar will fire automatically
  // there. Mounted ABOVE the gradient scrub fill so the band stays
  // visible while the fill animates underneath.
  const bandClassFor = (auto: boolean) =>
    auto
      ? "bg-amber-400/85 shadow-[0_0_6px_rgba(251,191,36,0.55)]"
      : "bg-amber-400/65";

  return (
    <div
      ref={trackRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={() => { setHoverPct(null); setHoveredSegment(null); }}
      className="relative h-6 flex items-center group cursor-pointer select-none"
    >
      {/* Track (background) */}
      <div className="absolute inset-x-0 h-1 rounded-full bg-white/15 group-hover:h-1.5 transition-all duration-150" />

      {/* Hover preview — a dim segment from 0 → cursor position */}
      {hoverPct != null && (
        <div
          aria-hidden
          className="absolute h-1 rounded-full bg-white/25 group-hover:h-1.5 transition-all duration-150"
          style={{ left: 0, width: `${hoverPct}%` }}
        />
      )}

      {/* Filled portion — animated gradient */}
      <div
        aria-hidden
        className="aura-scrub-fill absolute h-1 rounded-full group-hover:h-1.5 transition-[height] duration-150"
        style={{ left: 0, width: `${progressPct}%` }}
      />

      {/* AniSkip segment bands — rendered above the fill so the amber
          stands out against the green gradient. Purely visual now
          (aria-hidden, pointer-events handled by the track): hover
          detection is driven by the track's onPointerMove against the
          cursor X, so the OP/ED tooltip triggers anywhere in the full
          24px track height — same leeway as the frame thumbnail —
          instead of demanding pixel-perfect aim on this 4px sliver. */}
      {drawableSegments.map((s, i) => (
        <div
          key={`${s.type}:${s.start}:${i}`}
          aria-hidden
          className={`absolute h-1 rounded-full group-hover:h-1.5 transition-all duration-150 pointer-events-none ${bandClassFor(s.auto)}`}
          style={{ left: `${s.leftPct}%`, width: `${s.widthPct}%` }}
        />
      ))}

      {/* Thumb */}
      <div
        aria-hidden
        className="absolute w-3.5 h-3.5 rounded-full bg-white shadow-[0_0_0_1px_rgba(0,0,0,0.5),0_2px_8px_rgba(0,0,0,0.5)]
                   transition-transform duration-150
                   group-hover:scale-110"
        style={{
          left: `calc(${progressPct}% - 7px)`,
          opacity: dragging || progressPct > 0 ? 1 : 0,
        }}
      />

      {/* Unified hover popover — one cursor-anchored column that grows
          UPWARD (bottom-full + flex-col, so the first child sits
          highest). Order: skip-segment details (when hovering a band)
          ABOVE the frame preview ABOVE the always-visible timestamp —
          so the segment info never covers the thumbnail, it stacks on
          top of it (the requested behaviour). The stale frame is
          cleared the instant the target second changes (debounce effect
          above) so the loading animation shows, never the prior frame. */}
      {hoverSec != null && (
        <div
          className="absolute bottom-full mb-3 pointer-events-none z-10
                     flex flex-col items-center gap-1.5"
          // Clamped away from the track ends. The popover is centred on the
          // cursor, so at 0% or 100% half of it sat off-screen; a song title
          // widens it enough to make that obvious. The clamp shifts the
          // anchor rather than the element so the box stays fully visible
          // while the cursor keeps its position on the track.
          style={{
            left: `${Math.min(92, Math.max(8, hoverPct ?? 0))}%`,
            transform: "translateX(-50%)",
          }}
        >
          {/* data-glass-glint="off" on all three: the pointer can never be
              over this popover (pointer-events-none, it follows the cursor
              along the track), so a cursor-lit edge here only distracts. */}
          {hoveredSegment && (
            <div data-glass-glint="off" className="aura-glass-player rounded-[10px] px-3 py-2 text-[11.5px] min-w-[160px]">
              <div className="text-white font-semibold tracking-wide">
                {skipKindLabel(hoveredSegment.seg.type)}
                {hoveredSegment.seg.type === "mixed-op" && (
                  <span className="text-white/60 font-normal ml-1.5">(mixed)</span>
                )}
              </div>
              {/* The song, when identified. Reads above the timings because
                  "which opening is this" is the more useful answer once it
                  is available; absent for live action and ambiguous joins. */}
              {songLine(hoveredSegment.seg) && (
                <div className="text-white/70 mt-0.5 truncate max-w-[240px]">
                  {songLine(hoveredSegment.seg)}
                </div>
              )}
              <div className="text-white/75 font-mono tabular-nums mt-0.5">
                {fmtTime(hoveredSegment.seg.start)} - {fmtTime(hoveredSegment.seg.end)}
              </div>
              <div className="text-white/60 text-[10px] mt-0.5">
                {(hoveredSegment.seg.end - hoveredSegment.seg.start).toFixed(1)}s
                {hoveredSegment.seg.source && (
                  <span className="ml-2">· {skipSourceLabel(hoveredSegment.seg.source)}</span>
                )}
                {hoveredSegment.seg.auto && (
                  <span className="ml-2 text-white/65">· auto-skip</span>
                )}
                {/* On Auto, but this window may only prompt. No tooltip here:
                    the card is pointer-events-none. The AuraSkip menu and the
                    prompt itself say why. */}
                {!hoveredSegment.seg.auto && skipModes
                  && skipHeldReason(hoveredSegment.seg, skipModes) && (
                  <span className="ml-2 text-white/60">· prompt only</span>
                )}
              </div>
              {/* Confidence: the level, then the note in full (no tooltip
                  possible on this pointer-events-none card). */}
              {(() => {
                const conf = skipConfidenceInfo(hoveredSegment.seg);
                if (!conf) return null;
                return (
                  <div className="mt-1.5 max-w-[260px]">
                    <SkipConfidenceBadge level={conf.level} />
                    <div className="text-white/60 text-[10.5px] leading-snug mt-1">{conf.note}</div>
                  </div>
                );
              })()}
            </div>
          )}
          {thumbnailAt && (thumbUrl || thumbBusy) && (
            <div data-glass-glint="off" className="relative w-40 aspect-video rounded-[10px] overflow-hidden aura-glass-player">
              {/* Gate the <img> on thumbUrlSec === hoverIntSec so a stale URL
                  (a prior sec's fetch resolving after the user moved) NEVER
                  paints over a new hover — the loader fills that gap. Each
                  hover extracts a fresh frame; no cached/approximate frames. */}
              {thumbUrl && thumbUrlSec === hoverIntSec ? (
                <img
                  src={thumbUrl}
                  alt=""
                  draggable={false}
                  className="absolute inset-0 w-full h-full object-cover"
                />
              ) : (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5">
                  <div className="absolute inset-0 bg-white/5 animate-pulse" />
                  <svg
                    className="relative w-5 h-5 animate-spin text-white/70"
                    viewBox="0 0 24 24" fill="none" aria-hidden
                  >
                    <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
                    <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                  </svg>
                  {thumbLoaderStage > 0 && (
                    <span className="relative text-white/60 text-[9px] leading-tight tracking-wide px-2 text-center">
                      {thumbLoaderStage === 1 ? "Generating preview…" : "Slow stream, still working…"}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
          <div data-glass-glint="off" className="aura-glass-player rounded-[7px] px-2 py-0.5 text-[11px]
                          font-mono tabular-nums text-white/90">
            {fmtTime(hoverSec)}
          </div>
        </div>
      )}

      <span className="sr-only">{Math.round(value)} of {Math.round(max)} seconds</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// VolumeControl — icon button + slider that expands on hover/focus.
// ---------------------------------------------------------------------------

const VolumeControl = memo(function VolumeControl({
  volume, isMuted, onMute, onChange, Icon,
}: {
  volume: number;
  isMuted: boolean;
  onMute: () => void;
  onChange: (v: number) => void;
  Icon: React.FC;
}) {
  const [open, setOpen] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // While the thumb is being dragged the slider stays out even if the
  // pointer wanders off it; it tucks away on release instead.
  const draggingRef = useRef(false);
  const hoveredRef = useRef(false);
  useMenuOpenSync(open);

  const pctFromEvent = useCallback((clientX: number): number => {
    const el = trackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  }, []);

  // Hover grows the slider out with a small grace period on leave, so a
  // brief exit (or a slightly low cursor while dragging) does not snap it
  // shut.
  const cancelClose = () => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimerRef.current = setTimeout(() => {
      if (!draggingRef.current) setOpen(false);
    }, 350);
  };
  useEffect(() => () => cancelClose(), []);
  // A tucked-away slider must not keep keyboard focus: its arrow keys would
  // keep changing the volume instead of reaching the seek keybindings.
  useEffect(() => {
    if (!open && trackRef.current && trackRef.current === document.activeElement) {
      trackRef.current.blur();
    }
  }, [open]);
  const onEnter = () => { hoveredRef.current = true; cancelClose(); setOpen(true); };
  const onLeave = () => { hoveredRef.current = false; scheduleClose(); };

  const shown = isMuted ? 0 : volume;
  const pct = Math.max(0, Math.min(1, shown / VOLUME_MAX));
  const unityPct = (100 / VOLUME_MAX) * 100;
  const set = (v: number) => onChange(Math.max(0, Math.min(VOLUME_MAX, Math.round(v))));

  // In the control bar: the button stays put and the slider grows out to its
  // LEFT on its own pill, floating over the spacer between the two clusters
  // (absolute, so it takes no width: on a narrow bar the spacer can be under
  // 150 px and an in-flow slider pushed the right cluster off the bar).
  // Click on the button still mutes.
  return (
    <div
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      className="relative flex items-center flex-shrink-0"
    >
      <div
        className="absolute right-full top-1/2 -translate-y-1/2 mr-0.5 overflow-hidden rounded-full
                   aura-glass-player transition-[width,opacity] duration-200 ease-out"
        style={{ width: open ? 160 : 0, opacity: open ? 1 : 0, pointerEvents: open ? "auto" : "none" }}
        aria-hidden={!open}
      >
        <div className="w-[160px] h-9 flex items-center gap-2.5 pl-3 pr-3">
          <span className="w-10 text-right text-[12px] font-mono tabular-nums text-white/85 flex-shrink-0">
            {isMuted ? "Muted" : `${Math.round(volume)}%`}
          </span>
          <div
            ref={trackRef}
            role="slider"
            tabIndex={open ? 0 : -1}
            aria-label="Volume"
            aria-valuemin={0}
            aria-valuemax={VOLUME_MAX}
            aria-valuenow={Math.round(shown)}
            aria-valuetext={isMuted ? "Muted" : `${Math.round(volume)}%`}
            onPointerDown={(e) => {
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              draggingRef.current = true;
              set(pctFromEvent(e.clientX) * VOLUME_MAX);
            }}
            onPointerMove={(e) => {
              if (e.buttons & 1) set(pctFromEvent(e.clientX) * VOLUME_MAX);
            }}
            // Fires after pointerup AND after a cancelled or lost drag, so the
            // slider always tucks away (and releases the open-menu counter)
            // once the pointer is gone.
            onLostPointerCapture={() => {
              draggingRef.current = false;
              if (!hoveredRef.current) scheduleClose();
            }}
            onKeyDown={(e) => {
              if (!open) return;
              const step = e.shiftKey ? 10 : 5;
              if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); set(volume + step); }
              else if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); set(volume - step); }
            }}
            className="group/vol relative h-6 flex-1 flex items-center cursor-pointer
                       focus:outline-none focus-visible:ring-1 focus-visible:ring-white/40 rounded"
          >
            <div className="absolute inset-x-0 h-1 group-hover/vol:h-1.5 transition-[height] rounded-full bg-white/20" />
            {/* Tick at the 100% (unity-gain) point so the boost zone is obvious. */}
            <div
              aria-hidden
              className="absolute top-1/2 -translate-y-1/2 w-px h-3 bg-white/45"
              style={{ left: `${unityPct}%` }}
            />
            <div
              aria-hidden
              className={`absolute left-0 h-1 group-hover/vol:h-1.5 transition-[height] rounded-full
                          ${shown > 100 ? "bg-ln-accent" : "bg-white/90"}`}
              style={{ width: `${pct * 100}%` }}
            />
            <div
              aria-hidden
              className="absolute w-3 h-3 rounded-full bg-white shadow-[0_2px_4px_rgba(0,0,0,0.5)]
                         transition-transform group-hover/vol:scale-110"
              style={{ left: `calc(${pct * 100}% - 6px)` }}
            />
          </div>
        </div>
      </div>

      <Tooltip text={isMuted ? "Unmute (M)" : "Mute (M)"} pos="top">
        <button
          onClick={onMute}
          aria-label={isMuted ? "Unmute" : "Mute"}
          className="aura-bar-btn flex items-center justify-center w-10 h-10 rounded-full flex-shrink-0"
        >
          <Icon />
        </button>
      </Tooltip>
    </div>
  );
});

// ---------------------------------------------------------------------------
// SpeedMenu — discrete-stop dropdown 0.5x → 5x with 0.25 increments.
// ---------------------------------------------------------------------------

const SpeedMenu = memo(function SpeedMenu({
  speed, onChange,
}: {
  speed: number;
  onChange: (v: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useMenuOpenSync(open);
  useMenuEscape(open, setOpen);
  useMenuWheelScroll(open, bodyRef);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", handler);
    return () => window.removeEventListener("mousedown", handler);
  }, [open]);

  const label = speed === 1 ? "1×" : `${speed}×`;
  const isCustom = !SPEED_OPTIONS.includes(speed);

  return (
    <div ref={ref} className="relative flex-shrink-0">
      <Tooltip text="Playback speed" pos="top">
        <button
          onClick={() => setOpen((v) => !v)}
          aria-label="Playback speed"
          data-on={open || speed !== 1}
          className="aura-bar-btn flex items-center gap-1.5 px-2.5 h-10 rounded-full"
        >
          <SpeedIcon />
          <span className="font-mono text-[12px] tabular-nums tracking-wider">
            {label}
          </span>
        </button>
      </Tooltip>

      {open && (
        <PlayerMenuPanel
          title="Speed"
          meta={label}
          width="w-[190px]"
          maxBodyHeight="340px"
          bodyRef={bodyRef}
          footer={isCustom ? `Custom speed: ${speed}×` : undefined}
        >
          {SPEED_OPTIONS.map((s) => (
            <PlayerMenuRow
              key={s}
              mono
              label={`${s}×`}
              selected={s === speed}
              trailing={s === 1 && s !== speed
                ? <span className="flex-shrink-0 text-white/60 text-[12px]">Normal</span>
                : undefined}
              onClick={() => {
                onChange(s);
                fireToast(`Speed · ${s}×`);
              }}
            />
          ))}
        </PlayerMenuPanel>
      )}
    </div>
  );
});

// Sliders / "tune" glyph for the trailer quality pill.
const QualityIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z" />
  </svg>
);

const TRAILER_QUALITY_OPTIONS: { value: string; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "2160", label: "4K" },
  { value: "1440", label: "1440p" },
  { value: "1080", label: "1080p" },
  { value: "720",  label: "720p" },
];

// ---------------------------------------------------------------------------
// TrailerQualityMenu — pill (mirrors SpeedMenu) shown ONLY during trailer
// playback. The button shows the resolved quality (e.g. "1080p"); picking a
// rung re-resolves via yt-dlp and swaps in place at the current playhead.
// ---------------------------------------------------------------------------
const TrailerQualityMenu = memo(function TrailerQualityMenu({
  quality, label, maxHeight, resolving, onSelect,
}: {
  quality: string;
  label: string;
  maxHeight: number;
  resolving: boolean;
  onSelect: (q: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useMenuOpenSync(open);
  useMenuEscape(open, setOpen);

  // Only show rungs this title actually offers (+ Auto, which always maps to
  // the best available) so the user can't pick a resolution that doesn't exist.
  const options = TRAILER_QUALITY_OPTIONS.filter(
    (o) => o.value === "auto" || Number(o.value) <= maxHeight,
  );

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", handler);
    return () => window.removeEventListener("mousedown", handler);
  }, [open]);

  // Button text = the RESOLVED label ("1080p"); "…" while re-resolving. Accent
  // when the menu is open or a non-default quality is active.
  const btnText = resolving ? "…" : (label || "Quality");
  const active = open || (quality !== "1080" && quality !== "auto");

  return (
    <div ref={ref} className="relative flex-shrink-0">
      <Tooltip text="Trailer quality" pos="top">
        <button
          onClick={() => setOpen((v) => !v)}
          aria-label="Trailer quality"
          data-on={!!active}
          className="aura-bar-btn flex items-center gap-1.5 px-2.5 h-10 rounded-full"
        >
          <QualityIcon />
          <span className="font-mono text-[12px] tabular-nums tracking-wider">{btnText}</span>
        </button>
      </Tooltip>

      {open && (
        <PlayerMenuPanel
          title="Trailer quality"
          width="w-[200px]"
          className={resolving ? "opacity-50 pointer-events-none" : ""}
        >
          {options.map((o) => (
            <PlayerMenuRow
              key={o.value}
              mono
              label={o.label}
              selected={o.value === quality}
              trailing={o.value === "auto" && o.value !== quality
                ? <span className="flex-shrink-0 text-white/60 text-[12px]">Best</span>
                : undefined}
              onClick={() => { onSelect(o.value); setOpen(false); }}
            />
          ))}
        </PlayerMenuPanel>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// TrackMenu — generic dropdown for audio + subtitle tracks.
// ---------------------------------------------------------------------------

interface TrackMenuExtra {
  label: string;
  onClick: () => void;
  accent?: boolean;
}

const TrackMenu = memo(function TrackMenu({
  label, tooltip, icon, tracks, onPick, extraItems, emptyHint,
  isOff, onOff, allowOff = true, delay,
}: {
  label: string;
  tooltip: string;
  icon: React.ReactNode;
  tracks: TrackEntry[];
  onPick: (id: number | null) => void;
  extraItems?: TrackMenuExtra[];
  emptyHint?: string;
  /** When provided, signals the dropdown should treat the menu as "Off"
   *  and lets the caller intercept the Off click (used for sub-visibility). */
  isOff?: boolean;
  onOff?: () => void;
  /** Set to false to hide the Off option (e.g. audio tracks). Defaults true. */
  allowOff?: boolean;
  /** Optional inline sync-nudge row. When set, renders ±0.1 s / Reset
   *  controls at the bottom of the dropdown — used to merge the
   *  audio-delay and sub-delay calibration into the corresponding
   *  track menu (saves a dedicated button in the control bar and
   *  groups conceptually-paired controls). */
  delay?: {
    label: string;
    value: number;
    onMinus: () => void;
    onPlus:  () => void;
    onReset: () => void;
    /** When set, adds a "Live sync" button to the delay row. This is the row a
     *  user already comes to when the subtitles are off, so it is where the
     *  cue-picker panel belongs. Clicking closes this menu and opens the panel. */
    onLiveSync?: () => void;
  };
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useMenuOpenSync(open);
  useMenuEscape(open, setOpen);
  // Mousewheel-over-dropdown: scroll the menu instead of letting the
  // overlay's volume-wheel handler steal the event.
  useMenuWheelScroll(open, scrollRef);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", handler);
    return () => window.removeEventListener("mousedown", handler);
  }, [open]);

  const offIsActive = isOff ?? !tracks.some((t) => t.selected);

  return (
    <div ref={ref} className="relative flex-shrink-0">
      <Tooltip text={tooltip} pos="top">
        <button
          onClick={() => setOpen((v) => !v)}
          aria-label={tooltip}
          data-on={open}
          className="aura-bar-btn flex items-center justify-center w-10 h-10 rounded-full flex-shrink-0"
        >
          {icon}
        </button>
      </Tooltip>

      {open && (
        <PlayerMenuPanel
          title={label}
          meta={tracks.length > 0 ? `${tracks.length} track${tracks.length === 1 ? "" : "s"}` : undefined}
          width="w-[360px]"
          bodyRef={scrollRef}
        >
          {/* Track-selection menus stay open after a click so the user
              can audit / re-pick without reopening every time. The
              outside-click handler above still closes them, and the
              dedicated dismiss-on-second-trigger-click still works
              because the menu trigger itself is a toggle. */}
          {allowOff && (
            <PlayerMenuRow
              label="Off"
              selected={offIsActive}
              onClick={() => {
                if (onOff) onOff(); else onPick(null);
              }}
            />
          )}

          {tracks.length === 0 ? (
            <div className="px-3 py-3 text-white/60 text-[12.5px]">
              {emptyHint ?? "No tracks available"}
            </div>
          ) : (
            tracks.map((t) => (
              <PlayerMenuRow
                key={t.id}
                label={t.title || t.lang?.toUpperCase() || `Track ${t.id}`}
                selected={t.selected}
                onClick={() => { onPick(t.id); }}
                trailing={(t.lang || t.external || t.selected) ? (
                  <span className="flex-shrink-0 flex items-center gap-1.5">
                    {t.lang && <PlayerMenuChip>{t.lang.toUpperCase()}</PlayerMenuChip>}
                    {t.external && (
                      <PlayerMenuChip title="Loaded from an external subtitle file">External</PlayerMenuChip>
                    )}
                    {t.selected && <MenuCheckIcon />}
                  </span>
                ) : undefined}
              />
            ))
          )}

          {extraItems && extraItems.length > 0 && (
            <>
              <PlayerMenuDivider />
              {extraItems.map((it, idx) => (
                <PlayerMenuRow
                  key={idx}
                  label={it.accent ? <span className="text-ln-accent">{it.label}</span> : it.label}
                  onClick={() => { it.onClick(); setOpen(false); }}
                />
              ))}
            </>
          )}

          {delay && (
            <>
              <PlayerMenuDivider />
              <div className="flex items-baseline justify-between pr-3">
                <PlayerMenuSection>{delay.label}</PlayerMenuSection>
                <span className="text-white/85 text-[12.5px] font-mono tabular-nums">
                  {delay.value === 0
                    ? "0.0 s"
                    : `${delay.value > 0 ? "+" : "−"}${Math.abs(delay.value).toFixed(1)} s`}
                </span>
              </div>
              <div className="px-3 pb-2 space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <PlayerMenuButton onClick={delay.onMinus} className="flex-1 font-mono tabular-nums">
                    −0.1 s
                  </PlayerMenuButton>
                  <PlayerMenuButton onClick={delay.onPlus} className="flex-1 font-mono tabular-nums">
                    +0.1 s
                  </PlayerMenuButton>
                  <PlayerMenuButton onClick={delay.onReset} disabled={delay.value === 0}>
                    Reset
                  </PlayerMenuButton>
                </div>
                {delay.onLiveSync && (
                  <PlayerMenuButton
                    accent
                    className="w-full"
                    onClick={() => { setOpen(false); delay.onLiveSync?.(); }}
                  >
                    Live sync · pick the line you heard
                  </PlayerMenuButton>
                )}
              </div>
            </>
          )}
        </PlayerMenuPanel>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// MoreMenu — Copy link / Download / External / Restart …
// ---------------------------------------------------------------------------

const MoreMenu = memo(function MoreMenu({
  streamUrl, activeTarget, isAnime, getTime, duration, skipWindows, isFullscreen,
}: {
  isFullscreen: boolean;
  streamUrl: string | null;
  activeTarget: ActiveScrobbleTarget | null;
  isAnime: boolean;
  /** The live playhead, read on demand (a click), never per render. */
  getTime: () => number;
  duration: number;
  skipWindows: AuraSkipWindow[];
}) {
  const [open, setOpen] = useState(false);
  useMenuEscape(open, setOpen);
  const [aniskipOpen, setAniskipOpen] = useState(false);
  // AniSkip rows a theme match replaced: listed (with vote arrows) by the
  // AuraSkip menu only, never handed to the scrubber or the SkipController.
  const supersededSkipWindows = useSupersededSkipWindows();
  const [flash, setFlash] = useState<string | null>(null);
  // Mirror loudnessNormalization from auraSettings. Read fresh on mount
  // + every aura:settings-changed so flipping in Settings updates the
  // in-menu state without a remount. Toggling here writes back through
  // saveAuraSettings (which busts the module-level cache and re-fires
  // the event), so Settings and the player stay in lock-step.
  const [loudness, setLoudness] = useState(() => loadAuraSettings().loudnessNormalization);
  useEffect(() => {
    const sync = () => setLoudness(loadAuraSettings().loudnessNormalization);
    window.addEventListener("aura:settings-changed", sync);
    return () => window.removeEventListener("aura:settings-changed", sync);
  }, []);
  // SVP Tier 1 motion interpolation — same auraSettings-event-bus
  // mirror pattern as loudness above.
  const [interp, setInterp] = useState(() => !!loadAuraSettings().motionInterpolation);
  useEffect(() => {
    const sync = () => setInterp(!!loadAuraSettings().motionInterpolation);
    window.addEventListener("aura:settings-changed", sync);
    return () => window.removeEventListener("aura:settings-changed", sync);
  }, []);
  // Video equalizer — display-space VO controls. Live + session-scoped (mpv
  // keeps brightness/contrast/etc across files), with a Reset. Not persisted, so
  // a per-title fix doesn't silently bleed into the next title beyond a reset.
  const EQ_PROPS = [
    ["brightness", "Brightness"], ["contrast", "Contrast"], ["saturation", "Saturation"],
    ["gamma", "Gamma"], ["hue", "Hue"],
  ] as const;
  const [eqOpen, setEqOpen] = useState(false);
  const [eq, setEq] = useState<Record<string, number>>(
    { brightness: 0, contrast: 0, saturation: 0, gamma: 0, hue: 0 },
  );
  const setEqProp = (prop: string, value: number) => {
    setEq((m) => ({ ...m, [prop]: value }));
    invoke("set_video_eq", { prop, value }).catch(() => {});
  };
  const resetEq = () => {
    setEq({ brightness: 0, contrast: 0, saturation: 0, gamma: 0, hue: 0 });
    for (const [p] of EQ_PROPS) invoke("set_video_eq", { prop: p, value: 0 }).catch(() => {});
  };
  const ref = useRef<HTMLDivElement>(null);
  useMenuOpenSync(open);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", handler);
    return () => window.removeEventListener("mousedown", handler);
  }, [open]);

  const toggleLoudness = () => {
    const next = !loudness;
    setLoudness(next);
    const current = loadAuraSettings();
    saveAuraSettings({ ...current, loudnessNormalization: next });
    invoke("set_audio_loudnorm", { enabled: next }).catch(() => {});
    showFlash(next ? "Loudness normalization on" : "Loudness normalization off");
  };

  const toggleInterp = () => {
    if (!isAnime) return; // anime-only — interpolation hurts live-action
    const next = !interp;
    setInterp(next);
    const current = loadAuraSettings();
    saveAuraSettings({ ...current, motionInterpolation: next });
    // Applies to the CURRENT video immediately; App.tsx re-applies on
    // each subsequent load. mpv GPU interpolation — the tscale kernel
    // (the smoothness dial) lives in Settings.
    invoke("set_motion_interpolation", {
      enabled: next,
      tscale: loadAuraSettings().interpolationTscale ?? "mitchell",
    }).catch(() => {});
    showFlash(next ? "Motion interpolation on" : "Motion interpolation off");
  };

  const showFlash = (msg: string) => {
    setFlash(msg);
    setTimeout(() => setFlash(null), 1400);
  };

  const copy = useCallback(async () => {
    if (!streamUrl) { showFlash("No stream URL"); return; }
    const ok = await copyTextToClipboard(streamUrl);
    showFlash(ok ? "Copied!" : "Copy failed");
  }, [streamUrl]);

  const openExternal = useCallback(async () => {
    if (!streamUrl) { showFlash("No stream URL"); return; }
    const ok = await openExternalUrl(streamUrl);
    if (!ok) showFlash("Failed to open");
  }, [streamUrl]);

  return (
    <div ref={ref} className="relative flex-shrink-0">
      <Tooltip text="More options" pos="top">
        <button
          onClick={() => setOpen((v) => !v)}
          aria-label="More options"
          data-on={open}
          className="aura-bar-btn flex items-center justify-center w-10 h-10 rounded-full flex-shrink-0"
        >
          <MoreIcon />
        </button>
      </Tooltip>

      {/* AniSkip submit / vote / mode-toggle popover. Rendered as a
          sibling of the MoreMenu list so it can stay open even when the
          parent menu collapses (and so its own click handlers don't
          collide with MoreMenu's outside-click handler). */}
      <AniSkipMenu
        open={aniskipOpen}
        onClose={() => setAniskipOpen(false)}
        activeTarget={activeTarget}
        getTime={getTime}
        duration={duration}
        windows={skipWindows}
        superseded={supersededSkipWindows}
        isFullscreen={isFullscreen}
      />

      {open && (
        <PlayerMenuPanel
          title="More"
          width="w-[300px]"
          maxBodyHeight="70vh"
          footer={flash ? <span className="text-ln-accent">{flash}</span> : undefined}
        >
          <MoreItem
            icon={<MoreIcon />}
            label="AuraSkip"
            onClick={() => { setAniskipOpen(true); setOpen(false); }}
          />
          <PlayerMenuDivider />
          <MoreItem
            icon={
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M7 16V4M7 4 3 8M7 4l4 4" />
                <path d="M17 8v12M17 20l4-4M17 20l-4-4" />
              </svg>
            }
            label="Switch source"
            disabled={!streamUrl}
            onClick={() => {
              window.dispatchEvent(new CustomEvent("aura:open-source-switcher"));
              setOpen(false);
            }}
          />
          <MoreItem
            icon={
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M2 16.1A5 5 0 0 1 5.9 20M2 12.05A9 9 0 0 1 9.95 20M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6" />
                <circle cx="2" cy="20" r="0.5" fill="currentColor" />
              </svg>
            }
            label="Cast to device"
            disabled={!streamUrl}
            onClick={() => {
              window.dispatchEvent(new CustomEvent("aura:open-cast-menu"));
              setOpen(false);
            }}
          />
          {/* Watch Together entry REMOVED: the in-player party pill (presence
              cluster) is the sole entry point during playback. */}
          <PlayerMenuDivider />
          <MoreItem
            icon={<CopyIcon />}
            label="Copy stream link"
            disabled={!streamUrl}
            onClick={() => { copy(); }}
          />
          <MoreItem
            icon={<DownloadIcon />}
            label="Download (open in browser)"
            disabled={!streamUrl}
            onClick={() => { openExternal(); setOpen(false); }}
          />
          {/* No "Open in external player": it ran the exact same call as
              Download above (the stream URL handed to the OS), and Copy
              stream link is the way into another player. */}
          <PlayerMenuDivider />
          {/* Audio loudness normalization: in-player mirror of the
              Settings > Video & Audio > "Loudness normalization"
              toggle. Stays in sync with the Settings UI via the
              auraSettings event bus. */}
          <PlayerMenuToggle
            icon={<LoudnormIcon />}
            label="Normalize loudness"
            on={loudness}
            onToggle={toggleLoudness}
          />
          {/* SVP Tier 1 motion interpolation: in-player mirror of the
              Settings > Video & Audio toggle. Same auraSettings event
              bus keeps the two surfaces in lock-step. */}
          <PlayerMenuToggle
            icon={
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                <path d="M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 3v2h2V7H5zm0 4v2h2v-2H5zm0 4v2h2v-2H5zm12-8v2h2V7h-2zm0 4v2h2v-2h-2zm0 4v2h2v-2h-2zM9 8.5v7l5-3.5-5-3.5z" />
              </svg>
            }
            label={isAnime ? "Motion interpolation" : "Motion interpolation (anime only)"}
            on={interp}
            onToggle={toggleInterp}
            disabled={!isAnime}
            title={isAnime ? undefined : "Anime only: interpolation adds judder/drops on live-action"}
          />
          {/* Video equalizer: brightness / contrast / saturation / gamma / hue
              (display-space VO controls, live, session-scoped). Collapsible. */}
          <PlayerMenuDivider />
          <PlayerMenuRow
            icon={
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   strokeWidth="2" strokeLinecap="round" aria-hidden>
                <line x1="4" y1="21" x2="4" y2="14" /><line x1="4" y1="10" x2="4" y2="3" />
                <line x1="12" y1="21" x2="12" y2="12" /><line x1="12" y1="8" x2="12" y2="3" />
                <line x1="20" y1="21" x2="20" y2="16" /><line x1="20" y1="12" x2="20" y2="3" />
                <line x1="1" y1="14" x2="7" y2="14" /><line x1="9" y1="8" x2="15" y2="8" /><line x1="17" y1="16" x2="23" y2="16" />
              </svg>
            }
            label="Video equalizer"
            ariaExpanded={eqOpen}
            onClick={() => setEqOpen((v) => !v)}
            trailing={
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                   strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden
                   className={`flex-shrink-0 text-white/60 transition-transform ${eqOpen ? "rotate-90" : ""}`}>
                <path d="M9 6l6 6-6 6" />
              </svg>
            }
          />
          {eqOpen && (
            <div className="pb-1.5">
              {EQ_PROPS.map(([prop, label]) => (
                <PlayerMenuSlider
                  key={prop}
                  label={label}
                  value={eq[prop]}
                  min={-100}
                  max={100}
                  onChange={(v) => setEqProp(prop, v)}
                />
              ))}
              <div className="px-3 pt-1">
                <PlayerMenuButton className="w-full" onClick={resetEq}>
                  Reset to neutral
                </PlayerMenuButton>
              </div>
            </div>
          )}
        </PlayerMenuPanel>
      )}
    </div>
  );
});

function MoreItem({
  icon, label, onClick, disabled,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return <PlayerMenuRow icon={icon} label={label} onClick={onClick} disabled={disabled} />;
}

// ---------------------------------------------------------------------------
// BufferingOverlay — center-screen logo / title that pulses for any state
// where MPV isn't actively progressing through the file. Used for:
//   • cache stalls (MPV's `paused-for-cache` is true) — "Buffering"
//   • the initial loadfile window before MPV reports a duration —
//     "Loading"
// Manual user pause is intentionally NOT covered — the user knows
// they paused, the overlay would be intrusive over the frame they're
// looking at. Same Aura gradient as the title-bar wordmark.
// ---------------------------------------------------------------------------

const BufferingOverlay = memo(function BufferingOverlay({
  show, statusText, bufferPct, title, logo,
}: {
  show: boolean;
  /** Replaces "Buffering" — caller decides ("Loading", "Buffering", …). */
  statusText: string;
  /** MPV cache-buffering-state (0..100) — the REAL progress toward the
   *  stream becoming playable (how full the cache is toward the point
   *  playback (re)starts and this overlay drops). Rendered as the primary
   *  progress readout + bar. Null when not in a cache wait. */
  bufferPct: number | null;
  title: string;
  logo: string | null;
}) {
  // The logo's natural aspect ratio, read when it loads. The box is sized from
  // it (App.css "BufferingOverlay size") rather than from the image's natural
  // pixels: the old `max-h-32 w-auto` only CAPPED the height, so a logo served
  // small (a 420 x 72 wordmark) rendered at its natural 72 px. A logo that
  // fails every retry falls back to the text title instead of an empty gap.
  const [logoAr, setLogoAr] = useState<number | null>(null);
  const [logoFailed, setLogoFailed] = useState(false);
  useEffect(() => { setLogoAr(null); setLogoFailed(false); }, [logo]);
  if (!title && !logo) return null;
  const showLogo = !!logo && !(logoFailed && title);
  // Clamped so a sliver or a tall emblem cannot blow the box up; 2.5 (a
  // typical fanart wordmark) until the real ratio is known.
  const ar = Math.min(8, Math.max(0.5, logoAr ?? 2.5));
  return (
    <div
      className="aura-buffering-root absolute inset-0 flex items-center justify-center pointer-events-none overflow-hidden"
      data-show={show ? "true" : "false"}
      style={{
        opacity: show ? 1 : 0,
        transition: "opacity 320ms ease-out",
      }}
    >
      {/* No scrim and no glow behind this block: a large dark ramp bands over
          a dark frame (8-bit composite over mpv), and a coloured halo hugging
          the silhouette read as a blob. Legibility is a tight dark edge on
          each piece (App.css "BufferingOverlay legibility"). */}
      <div className="flex flex-col items-center gap-6">
        {showLogo ? (
          <div
            className="aura-buffering-pulse aura-buffering-logo"
            style={{
              "--aura-logo-ar": ar,
              "--aura-logo-k": Math.pow(ar, -0.2),
            } as React.CSSProperties}
          >
            <ImageLoader
              src={logo}
              alt={title}
              loading="eager"
              className="block w-full h-full"
              imgClassName="block w-full h-full object-contain"
              // No shimmer box over the video while the logo loads.
              skeletonClassName="hidden"
              onLoad={(img) => {
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setLogoAr(img.naturalWidth / img.naturalHeight);
                }
              }}
              onError={() => setLogoFailed(true)}
            />
          </div>
        ) : (
          <h2 className="aura-buffering-text font-light tracking-tight">
            {title}
          </h2>
        )}
        <p className="aura-buffering-label aura-buffering-status text-white/70 font-mono uppercase tracking-[0.3em]">
          {statusText}…
        </p>
        {/* Progress toward playable: MPV's cache-buffering-state (%), i.e. how
            full the cache is toward the point playback (re)starts and this
            overlay drops. Replaces the old "Ns buffered" readahead — that was a
            demuxer readahead figure, not load progress, and read as a false
            "already buffered" number on a stalled load. */}
        {typeof bufferPct === "number" && (
          <div className="aura-buffering-progress flex flex-col items-center gap-2 -mt-2">
            <span className="aura-buffering-label aura-buffering-pct text-white/65 font-mono tabular-nums tracking-[0.35em]">
              {Math.round(bufferPct)}%
            </span>
            <span className="aura-buffering-track block w-full rounded-full bg-white/12 overflow-hidden">
              <span
                className="block h-full bg-ln-accent rounded-full transition-[width] duration-300"
                style={{ width: `${Math.max(0, Math.min(100, bufferPct))}%` }}
              />
            </span>
          </div>
        )}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Skip windows — React-side controller.
//
// Owns ALL skip behaviour (auto-skip, prompt toast, the Skip Segment key)
// so the feature works whether or not the Lua script ever loads
// (which on this libmpv build is unreliable — see player.rs comment block
// above the post-init `load-script` call).
//
// Polling on a 250 ms interval is the source of truth for window-active
// state. We deliberately don't observe `user-data/aura/skip-windows` as a
// new MPV property — changing the observed-property set on this libmpv
// build can break the entire event channel (CLAUDE.md landmine #4).
//
// Components:
//   • SkipPromptToast: the skip NOTICE, the first slot of the top-left
//     stack (playerStack.ts): the window's kind, song, confidence and, laid
//     out like the Next Up card's actions under it, a Skip button that names
//     the Skip Segment key. It is the ONE place a skip is offered with the
//     pointer: the control bar's Skip OP / ED / Recap pill moved here.
//   • SkipController: owns the auto-skip, the Skip Segment key (X by
//     default, rebindable), which skips whatever window is playing:
//     prompted, already auto-skipped once and sought back into, or demoted,
//     and decides when the notice shows. Mounted once at PlayerOverlay's
//     root so its key stays alive even when the bottom control bar is
//     hidden. (The old always-on Shift+X "force skip" existed only because X
//     answered prompts alone; Shift+X is now the Next Up card's Play Next
//     Episode default.)
//
// When the notice shows (SkipController's render):
//   • a prompt window (prompt mode, or an auto window demoted past its
//     midpoint) not yet skipped: pops up as before, fades after 10 s unless
//     the controls show or the pointer rests on it; a Risky ending's shows
//     only with the controls;
//   • a window already skipped this load (auto-skipped, or skipped with the
//     key or the button) that the playhead is back inside: shows only with
//     the controls, which is exactly when the control bar's pill used to
//     offer that skip;
//   • a window whose notice was closed (its X, or Escape with focus inside
//     it): no more pop-up; shows only with the controls, once they have
//     hidden since the close, until the playhead leaves that window;
//   • never while a skip's seek is still landing: held until the playhead
//     leaves the window (or the load changes), bounded by
//     SKIP_SEEK_HOLD_MAX_MS, so neither an auto-skip nor a press flashes it,
//     and a second press of that skip meanwhile is ignored.
// Only a Risky ending's own prompt reserves its slot while hidden (its card is
// hidden with it). A skipped window never does; a closed one does not until
// it is offered again with the controls (the controls hid since the close).
//
// Two actions, one stack: an ending's notice sits over the Next Up card, so
// the stack offers Skip ending AND Play next episode. Using one never takes
// the other away while it still means something: a Skip press ends only the
// notice (its window is behind the playhead), and when the window skipped by
// hand is the ending that raised the card and it is not Risky, App pins the
// card (`aura:skip-segment-used`), so it stays up instead of fading with the
// controls past the ending, until it is used, closed, the end screen takes
// over, the playhead goes back before its trigger or a new file loads. A
// Risky ending's card is never pinned: it keeps showing with the controls.
// Play Next replaces the episode, and with it the notice.
// ---------------------------------------------------------------------------

interface AuraSkipWindow {
  type:   string;
  start:  number;
  end:    number;
  source: string;
  auto:   boolean;
  /** AniSkip per-row identifier — present only when source ===
   *  "aniskip". Threaded through so the AniSkipMenu can call
   *  vote_skip_time without re-fetching. */
  skip_id?: string | null;
  /** `"{malId}:{episode}"` the AniSkip window was fetched for (see Rust
   *  PreparedWindow::skip_ref). The menu votes only when it matches. */
  skip_ref?: string | null;
  /** Opening / ending song for this window, when it was identified with
   *  certainty. Absent is the normal case for non-anime and for any
   *  ambiguous match, and the UI falls back to its generic label. */
  song_title?:  string | null;
  song_artist?: string | null;
  /** Why this window may only prompt (skipWindows.ts SkipHold). */
  hold?: SkipHold | null;
  /** What the window's position rests on (skipWindows.ts SkipBasis): the
   *  confidence level and note shown on the prompt derive from it. */
  basis?: SkipBasis | null;
}

/** Reactive skip-windows store. The Rust side owns the canonical
 *  payload (it computes it from AniSkip + per-type user settings, then
 *  writes both the Aura cache AND mpv's user-data property). React
 *  fetches the cache once on mount and listens for `aura:skip-windows`
 *  for further updates.
 *
 *  This used to poll `get_property("user-data/aura/skip-windows")` at
 *  250 ms — that read raced libmpv's seek critical section the moment
 *  the Lua skip-windows.lua script issued its OP-skip seek, crashing
 *  the wrapper at `mpv_wrapper_get_property+0xa71` (movsxd dereference
 *  of -1 / unmapped pointer). See CLAUDE.md landmine #3. */
function useSkipWindows(): AuraSkipWindow[] {
  const [windows, setWindows] = useState<AuraSkipWindow[]>([]);
  useEffect(() => {
    let cancelled = false;
    invoke<{ windows?: AuraSkipWindow[] } | null>("get_skip_windows")
      .then((p) => {
        if (cancelled) return;
        const arr = Array.isArray(p?.windows) ? p!.windows! : [];
        setWindows(arr);
      })
      .catch(() => {});
    const unlistenP = listen<{ windows?: AuraSkipWindow[] }>(
      "aura:skip-windows",
      (e) => {
        if (cancelled) return;
        const arr = Array.isArray(e.payload?.windows) ? e.payload.windows! : [];
        setWindows(arr);
      },
    );
    return () => {
      cancelled = true;
      unlistenP.then((un) => un()).catch(() => {});
    };
  }, []);
  return windows;
}

/** The payload's `superseded` list: AniSkip rows a Layer 1 (theme match)
 *  window replaced for their kind. Display-only, for the AuraSkip menu's vote
 *  arrows; kept out of `useSkipWindows` so nothing that seeks or prompts can
 *  ever see them. */
function useSupersededSkipWindows(): AuraSkipWindow[] {
  const [rows, setRows] = useState<AuraSkipWindow[]>([]);
  useEffect(() => {
    let cancelled = false;
    invoke<{ superseded?: AuraSkipWindow[] } | null>("get_skip_windows")
      .then((p) => {
        if (cancelled) return;
        setRows(Array.isArray(p?.superseded) ? p!.superseded! : []);
      })
      .catch(() => {});
    const unlistenP = listen<{ superseded?: AuraSkipWindow[] }>(
      "aura:skip-windows",
      (e) => {
        if (cancelled) return;
        setRows(Array.isArray(e.payload?.superseded) ? e.payload.superseded! : []);
      },
    );
    return () => {
      cancelled = true;
      unlistenP.then((un) => un()).catch(() => {});
    };
  }, []);
  return rows;
}

function normalizeSkipMode(raw: string | undefined, fallback: SkipMode): SkipMode {
  return raw === "off" || raw === "prompt" || raw === "auto" ? raw : fallback;
}

/** The user's per-kind skip modes from the backend settings, re-read whenever
 *  `refreshKey` changes (pass the stamped windows: a mode change re-stamps
 *  them) and on `aura:settings-changed`. Null until the first read lands, so
 *  nothing claims a window is held back before the modes are known. */
function useSkipModes(refreshKey: unknown): SkipModes | null {
  const [modes, setModes] = useState<SkipModes | null>(null);
  useEffect(() => {
    let cancelled = false;
    const read = () => {
      invoke<{ skip_op_mode?: string; skip_ed_mode?: string; skip_recap_mode?: string }>("get_settings")
        .then((st) => {
          if (cancelled) return;
          const next: SkipModes = {
            op: normalizeSkipMode(st?.skip_op_mode, "auto"),
            ed: normalizeSkipMode(st?.skip_ed_mode, "prompt"),
            recap: normalizeSkipMode(st?.skip_recap_mode, "prompt"),
          };
          setModes((prev) => (prev && prev.op === next.op && prev.ed === next.ed
            && prev.recap === next.recap ? prev : next));
        })
        .catch(() => {});
    };
    read();
    window.addEventListener("aura:settings-changed", read);
    return () => {
      cancelled = true;
      window.removeEventListener("aura:settings-changed", read);
    };
  }, [refreshKey]);
  return modes;
}

/** Seconds of headroom kept between a skip target and the end of the file. */
const SKIP_EOS_MARGIN_SECONDS = 1;
/** Where a skip actually seeks to. A window that ends AT the duration seeks
 *  onto the last frame, which lands inside the end-of-stream tail and hands
 *  the episode straight to auto-advance instead of skipping. AniSkip's ED
 *  rows routinely do this (ed 1376-1465 against a 1465.1 s file), so land
 *  just short and let playback finish on its own. */
function skipSeekTarget(w: AuraSkipWindow, duration: number): number {
  if (!(duration > 0)) return w.end;
  return Math.min(w.end, duration - SKIP_EOS_MARGIN_SECONDS);
}

/** Run a user-initiated skip, or decline it when the clamped target is at or
 *  behind the playhead (a window that runs to EOF, entered inside the margin -
 *  seeking there would go BACKWARDS). Returns whether it actually seeked so
 *  the caller only reports what happened: a "Skipped Ending" toast over a
 *  playhead that did not move is worse than no feedback. */
function performSkip(
  w: AuraSkipWindow,
  duration: number,
  time: number,
  seek: (t: number) => void,
): boolean {
  const target = skipSeekTarget(w, duration);
  if (target <= time) {
    console.info(
      `[auraskip] skip declined, nothing left to skip: ${w.type} `
      + `${Math.round(w.start)}-${Math.round(w.end)}s at ${time.toFixed(1)}s`,
    );
    return false;
  }
  seek(target);
  return true;
}

/** When the skip notice last took a click (`performance.now()`), and how long
 *  after it the video's click layer ignores clicks. A Skip or Hide press takes
 *  the notice away in that same commit (Skip unmounts it, Hide makes it inert
 *  and pointer-events-none), so nothing is left under the pointer to stop the
 *  second click of a double-click: it fell through to the play / pause layer
 *  and paused the video or, as a dblclick, toggled fullscreen. 500 ms covers
 *  the Windows double-click time and the notice's 400 ms fade. One value for
 *  the one notice, so a module-level stamp (no state, nothing to clean up). */
let skipNoticeClickAt = -Infinity;
const SKIP_NOTICE_CLICK_GRACE_MS = 500;
function stampSkipNoticeClick(): void {
  skipNoticeClickAt = performance.now();
}
function withinSkipNoticeClickGrace(): boolean {
  return performance.now() - skipNoticeClickAt < SKIP_NOTICE_CLICK_GRACE_MS;
}

/** The first slot of the player's top-left stack (playerStack.ts): the skip
 *  prompt, or the theme match's readout when no prompt is up. The Next Up card
 *  and its tail note stack under it, so it publishes where it ends while it
 *  holds the slot and withdraws that when it fades or goes, so they move up
 *  into its place. One that follows the controls (`reserveSlot`) keeps its
 *  slot while hidden, so showing both again does not slide the card down. */
function PlayerStackSlot({
  isFullscreen,
  visible,
  reserveSlot = false,
  interactive = false,
  onHoverChange,
  onFocusChange,
  onEscape,
  ariaLabel,
  children,
}: {
  isFullscreen: boolean;
  visible: boolean;
  reserveSlot?: boolean;
  /** Holds buttons (the skip notice): takes the pointer while visible and is
   *  inert while faded, so a hidden button can be neither clicked nor tabbed
   *  to. It is not inside the video's play / pause layer (a sibling of it at
   *  the overlay root), so its clicks never reach that layer; only `click` /
   *  `dblclick` are stopped here, never `mousedown` / `pointerdown`, so an
   *  open player menu still closes on its outside-press listener. */
  interactive?: boolean;
  onHoverChange?: (hovered: boolean) => void;
  /** Keyboard focus entering (true) or leaving (false) the slot: the
   *  keyboard's twin of `onHoverChange`, so a notice holding a focused button
   *  stays up (and so never turns inert under it, which would drop the focus
   *  to <body>). Only a `:focus-visible` focus counts: a mouse click on Skip
   *  also focuses the button, and that must not pin the notice once the
   *  pointer leaves. */
  onFocusChange?: (focused: boolean) => void;
  /** Escape while focus is inside the slot (a window CAPTURE listener that
   *  stops the key, so the player's own Escape does not run as well). */
  onEscape?: () => void;
  ariaLabel?: string;
  children: React.ReactNode;
}) {
  // Top offset has to clear the back button / title header above. That
  // header sits at top: 16 (fs) / 52 (windowed) and is ~51 px tall; 84 / 120
  // keeps the prompt 16 px below it (playerStack.ts).
  const top = playerStackBaseTop(isFullscreen);
  const ref = useRef<HTMLDivElement>(null);
  const holdsSlot = visible || reserveSlot;
  // One that mounts hidden skips the rise, whose keyframes end at full
  // opacity and would flash it on screen for 220 ms.
  const [mountedHidden] = useState(!visible);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !holdsSlot) {
      publishPlayerStackTop(null);
      return;
    }
    const publish = () => publishPlayerStackTop(top + el.offsetHeight);
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => {
      ro.disconnect();
      publishPlayerStackTop(null);
    };
  }, [holdsSlot, top]);
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;
  useEffect(() => {
    if (!interactive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !escapeRef.current) return;
      const el = ref.current;
      const focused = document.activeElement;
      if (!el || !focused || !el.contains(focused)) return;
      e.preventDefault();
      e.stopPropagation();
      escapeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [interactive]);
  const live = interactive && visible;
  // Stamped too: the click may take the notice away (Skip, Hide), and the
  // click layer then lets the rest of a double-click go (stampSkipNoticeClick).
  const stop = (e: React.SyntheticEvent) => {
    e.stopPropagation();
    stampSkipNoticeClick();
  };
  // React's onFocus / onBlur bubble (focusin / focusout), so these see every
  // control in the slot. Focus moving between two of them keeps the latch;
  // the window losing focus keeps it too (focus comes back to the same
  // button), anything else that takes focus out of the slot drops it.
  const onFocusIn = (e: React.FocusEvent<HTMLDivElement>) => {
    const t = e.target;
    if (t instanceof HTMLElement && t.matches(":focus-visible")) onFocusChange?.(true);
  };
  const onFocusOut = (e: React.FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget;
    if (next instanceof Node && e.currentTarget.contains(next)) return;
    if (!next && !document.hasFocus()) return;
    onFocusChange?.(false);
  };
  return (
    <div
      ref={ref}
      role={interactive ? "region" : undefined}
      aria-label={interactive ? ariaLabel : undefined}
      data-skip-notice={interactive ? "" : undefined}
      inert={interactive && !visible}
      onClick={live ? stop : undefined}
      onDoubleClick={live ? stop : undefined}
      onMouseEnter={live && onHoverChange ? () => onHoverChange(true) : undefined}
      onMouseLeave={interactive && onHoverChange ? () => onHoverChange(false) : undefined}
      onFocus={interactive && onFocusChange ? onFocusIn : undefined}
      onBlur={interactive && onFocusChange ? onFocusOut : undefined}
      // `.aura-glass-player.aura-stack-surface` (styles/glass-player.css: the
      // player's A face, denser) / `.aura-stack-enter` (App.css): the surface
      // and entry the Next Up card under it shares. The entry is a dedicated
      // keyframe, NOT the shared `aura-toast-pop`: that one bakes in a
      // translate(-50%) meant for the centre toast, and this element is
      // left-anchored with no base transform, so it snapped sideways for the
      // whole 220 ms.
      className={`aura-glass-player aura-stack-surface ${mountedHidden ? "" : "aura-stack-enter"} fixed left-6 z-[9000]
                  ${live ? "pointer-events-auto" : "pointer-events-none"} px-6 py-4 rounded-[20px] text-white`}
      style={{
        top,
        opacity: visible ? 1 : 0,
        transition: "opacity 400ms ease",
        // The stack's shared width (playerStack.ts), so the Next Up card
        // under it lines up edge for edge. Inline on purpose: tailwind.config
        // REPLACES the maxWidth scale, so max-w-md and friends emit no CSS.
        width: PLAYER_STACK_WIDTH,
      }}
    >
      {children}
    </div>
  );
}

const SKIP_MATCH_LABEL: Record<SkipMatchKind, string> = { op: "Opening", ed: "Ending" };

/** One line per kind the theme match is deciding: a bar for how far its
 *  region has been read, then where it stands. A region read to its end that
 *  is still deciding (the remaining candidates) shows a full bar. */
function SkipMatchRows({ rows }: { rows: readonly SkipMatchRow[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r) => {
        const pct = Math.round(r.fraction * 100);
        const status = r.state === "waiting" ? "Queued"
          : r.state === "running" ? (pct >= 100 ? "Deciding" : `${pct}%`)
          : r.state === "found" ? "Found"
          : r.state === "none" ? "No match"
          : "Unavailable";
        const done = r.state !== "waiting" && r.state !== "running";
        return (
          <div key={r.kind} className="flex items-center gap-3 text-[13px]">
            <span className="w-[4.5rem] flex-shrink-0 text-white/70">{SKIP_MATCH_LABEL[r.kind]}</span>
            <span className="relative h-1 flex-1 rounded-full bg-white/15 overflow-hidden">
              <span
                className={`absolute inset-y-0 left-0 rounded-full ${
                  r.state === "found" ? "bg-emerald-400/80" : done ? "bg-white/30" : "bg-white/75"}`}
                style={{
                  width: `${done ? 100 : pct}%`,
                  transition: "width 400ms ease, background-color 300ms ease",
                }}
              />
            </span>
            <span className={`w-[5rem] flex-shrink-0 text-right tabular-nums text-[12px] ${
              r.state === "found" ? "text-emerald-300" : "text-white/55"}`}>
              {status}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The theme match's readout in the stack's first slot, when no skip prompt
 *  is up to carry it. Only with the player controls: a match reads the first
 *  minute or two of an episode, and a box over the cold open for all of that
 *  would be the very clutter the shared slot avoids. It keeps the slot while
 *  hidden, so a Next Up card under it does not slide on every controls wake. */
const SkipMatchStatus = memo(function SkipMatchStatus({
  rows, isFullscreen, visible,
}: {
  rows: readonly SkipMatchRow[];
  isFullscreen: boolean;
  visible: boolean;
}) {
  const busy = rows.some((r) => r.state === "waiting" || r.state === "running");
  return (
    <PlayerStackSlot isFullscreen={isFullscreen} visible={visible} reserveSlot>
      <div className="text-[12px] uppercase tracking-[0.22em] text-white/55 mb-2.5">
        {busy ? "AuraSkip · Checking themes" : "AuraSkip · Theme check done"}
      </div>
      <SkipMatchRows rows={rows} />
    </PlayerStackSlot>
  );
});

/** The skip notice: the first slot of the player's top-left stack, over the
 *  Next Up card, and drawn like it (the same surface, header line, close
 *  button and action button), so the two read as one group. Header: the
 *  window's kind, its confidence badge and a close button. Body: the song,
 *  the confidence note, why it asked instead of auto-skipping. Then the Skip
 *  button, the card's primary action style, naming the Skip Segment key the
 *  way the card names its own. A theme match under way closes it, under a
 *  divider. */
const SkipPromptToast = memo(function SkipPromptToast({
  window: w,
  isFullscreen,
  visible,
  heldLine,
  skipKey,
  reserveSlot = false,
  matchRows,
  onSkip,
  skipDisabled = false,
  onDismiss,
}: {
  window: AuraSkipWindow;
  isFullscreen: boolean;
  visible: boolean;
  /** The theme match under way, shown under a divider at the bottom so the
   *  stack carries one box, not two. Empty when none is. */
  matchRows: readonly SkipMatchRow[];
  /** A Risky ending's prompt, shown only with the player controls: the slot
   *  stays reserved while it is hidden, since the Next Up card under it is
   *  hidden with it, and showing both again must not slide the card down.
   *  Never for a window already skipped or closed: the card under one of
   *  those can be up on its own, and a reserved slot left a gap above it. */
  reserveSlot?: boolean;
  /** Set when the kind is on Auto but this window may only prompt: completes
   *  "Auto-skip is on, but ...", so a prompt here does not look like Auto is
   *  broken. */
  heldLine?: string | null;
  /** The Skip Segment binding the button names. */
  skipKey: string;
  /** Skips the window. null: nothing left to skip (a window that runs to the
   *  end of the file, entered inside the end-of-stream margin), or no skip
   *  offered at all (live TV, a trailer): no button. */
  onSkip: (() => void) | null;
  /** A Watch Party follower: the host drives playback (the control bar's
   *  pill was greyed out the same way). */
  skipDisabled?: boolean;
  /** Closes the notice (its X, or Escape with focus inside it): it no longer
   *  pops up for this window and shows again only with the player controls,
   *  until the playhead leaves the window. The key still skips it. */
  onDismiss: () => void;
}) {
  const kindLabel = skipKindLabel(w.type);
  const song = songLine(w);
  // How far this window can be trusted, and why (skipSource.ts). Absent for a
  // payload written before bases existed: the notice then reads as it did.
  const confidence = skipConfidenceInfo(w);
  const keyLabel = parseBinding(skipKey) ? prettyBinding(skipKey) : null;
  // A pointer resting on the notice keeps it up (the Next Up card's rule):
  // the 10 s fade and the controls' auto-hide must not take the button out
  // from under a cursor about to press it. The latch names the window it was
  // set on, so it lapses the moment another window is shown (back-to-back
  // windows keep this instance mounted): a Risky or already skipped window
  // must not inherit a hover it never had.
  const windowId = `${w.type}:${w.start}:${w.end}`;
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const hovered = hoveredId === windowId;
  const onHoverChange = useCallback(
    (on: boolean) => setHoveredId(on ? windowId : null),
    [windowId],
  );
  // Keyboard focus inside the notice holds it the same way (its own latch, so
  // a pointer leaving does not drop a keyboard user's hold, or the reverse):
  // the slot would otherwise turn inert under the focused Skip or Hide button
  // and Chromium would move focus to <body>, taking Enter and Escape with it.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const focused = focusedId === windowId;
  const onFocusChange = useCallback(
    (on: boolean) => setFocusedId(on ? windowId : null),
    [windowId],
  );
  const dismiss = useCallback(() => {
    setHoveredId(null);
    setFocusedId(null);
    // Focus leaves with the notice, so the next Escape is the player's again.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest("[data-skip-notice]")) focused.blur();
    onDismiss();
  }, [onDismiss]);
  const shown = visible || hovered || focused;
  return (
    <PlayerStackSlot
      isFullscreen={isFullscreen}
      visible={shown}
      reserveSlot={reserveSlot}
      interactive
      onHoverChange={onHoverChange}
      onFocusChange={onFocusChange}
      onEscape={dismiss}
      ariaLabel={`${kindLabel} skip`}
    >
      {/* ── Header ── The Next Up card's header line: the kind on the left,
          the confidence chip and the close button on the right. */}
      <div className="-mt-1 flex items-center justify-between gap-3">
        <span className="text-[12px] uppercase tracking-[0.22em] text-white/55 truncate">
          {kindLabel}
        </span>
        <div className="flex items-center gap-2 flex-shrink-0">
          {confidence && <SkipConfidenceBadge level={confidence.level} size="md" />}
          <Tooltip pos="top" text="Hide">
            <button
              type="button"
              onClick={dismiss}
              aria-label="Hide"
              className="-mr-2 w-7 h-7 flex-shrink-0 rounded-full text-white/55 hover:text-white
                         hover:bg-white/12 transition-colors flex items-center justify-center"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
              </svg>
            </button>
          </Tooltip>
        </div>
      </div>
      {/* The song, when it was identified with certainty: the notice's title,
          as the episode title is the card's. Absent for live action and for
          any ambiguous match, which is the common case. */}
      {song && (
        <div className="mt-1.5 text-[16px] font-medium leading-snug truncate">{song}</div>
      )}
      {/* What the position rests on and, below the top level, what could go
          wrong: the reason a Risky prompt is worth a second look. */}
      {confidence && (
        <div className="text-[13px] mt-1.5 flex items-start gap-1.5">
          <span className={`mt-[3px] flex-shrink-0 ${SKIP_CONFIDENCE_TEXT[confidence.level]}`}>
            <SkipConfidenceIcon level={confidence.level} size={12} />
          </span>
          <span className="text-white/70">{confidence.note}</span>
        </div>
      )}
      {heldLine && (
        <div className="text-[13px] text-white/60 mt-1.5">Auto-skip is on, but {heldLine}.</div>
      )}
      {/* ── Action ── The Next Up card's primary action (ACTION_BUTTON on the
          flat glass's primary tone), the key cap at its right end. No
          tooltip, as on the card: the button names what it does. */}
      {onSkip && (
        <div className="mt-3.5 flex flex-col gap-2">
          <button
            type="button"
            onClick={onSkip}
            disabled={skipDisabled}
            className={`${ACTION_BUTTON} aura-glass-flat is-primary disabled:opacity-[0.45]
                        disabled:cursor-not-allowed`}
          >
            <span className="relative flex flex-1 items-center gap-2.5 min-w-0">
              <span className={ACTION_ICON}><SkipIcon /></span>
              <span className="truncate">{`Skip ${kindLabel.toLowerCase()}`}</span>
              {keyLabel && <KeyHint>{keyLabel}</KeyHint>}
            </span>
          </button>
        </div>
      )}
      {matchRows.length > 0 && (
        <div className="mt-3 pt-3 border-t border-white/10">
          <div className="text-[11px] uppercase tracking-[0.22em] text-white/60 mb-2">Theme check</div>
          <SkipMatchRows rows={matchRows} />
        </div>
      )}
    </PlayerStackSlot>
  );
});

/** "Kaikai Kitan by Eve", or just the title when the artist is unknown.
 *  Null when nothing was identified, which is what makes every caller fall
 *  back to its generic label. */
function songLine(w: AuraSkipWindow): string | null {
  const title  = w.song_title?.trim();
  const artist = w.song_artist?.trim();
  if (!title && !artist) return null;
  if (!title)  return artist!;
  if (!artist) return title;
  return `${title} by ${artist}`;
}

/** A SAFETY bound on a skip's seek hold. The hold itself ends when the
 *  playhead leaves the window it skipped (or the load changes): until then the
 *  seek is still landing (a debrid seek can buffer for many seconds) and the
 *  playhead still reads inside the window, so the notice stays away and a
 *  second press of the same skip is ignored. Only a seek that never lands (mpv
 *  refused it) reaches this bound, after which the window is offered again. */
const SKIP_SEEK_HOLD_MAX_MS = 20_000;

/** Headless controller: auto-skips, the Skip Segment key, and the skip
 *  notice. Returns the notice (or the theme match's readout) as its only DOM
 *  child. Mounted once at the top of PlayerOverlay so its `keydown` listener
 *  stays alive even when the bottom control bar is hidden by the auto-fade
 *  timer. */
function SkipController({
  duration, seekAbsolute, isFullscreen, loadKey, skipKey, controlsVisible, ready, skipModes,
  partyLocked = false, offersSkip = true,
}: {
  /** A Watch Party follower, or anyone while the stream is held for the party:
   *  no seek lands, so the notice's Skip button is greyed out. */
  partyLocked?: boolean;
  /** False for live TV and trailers, which never offered a skip button. */
  offersSkip?: boolean;
  /** The Skip Segment binding (useKeybindings spec). */
  skipKey: string;
  /** Only used to keep a skip from seeking onto the last frame - see
   *  `skipSeekTarget`. 0 while the file is still loading. */
  duration: number;
  seekAbsolute: (t: number) => void;
  isFullscreen: boolean;
  /** `${target.id}::${streamUrl}::${reloadNonce}` - the same key the rest of
   *  the overlay re-arms on. NOT the bare stream url: EOS "Replay", the
   *  recovery-modal reload and the live auto-retry all re-run `loadfile` on
   *  the SAME url and restart at 0, so keying the fired set on the url left
   *  the opening marked as already-skipped and it never fired again. */
  loadKey: string;
  controlsVisible: boolean;
  /** The file is genuinely loaded (duration > 0). Everything below is gated
   *  on it: skip windows for the NEW episode get stamped within ~1 s of
   *  `loadfile`, seconds before libmpv finishes parsing headers, while
   *  `time` is still 0 (or a leftover tick from the file being replaced).
   *  Ungated, a window starting at ~0 matched instantly and fired its seek
   *  into libmpv's loadfile critical section: on a cold open mpv rejected it
   *  (`seek ... failed: -12`) and the window was burned unskipped, and on an
   *  episode advance (previous file still loaded) it landed, which is the
   *  "opening skipped the moment it started" symptom. Gating the match
   *  itself also suppresses the premature toast and prompt. Deliberately
   *  NOT keyed on first-frame-seen: that flag is set by the cross-boundary
   *  tick this guard exists to ignore. */
  ready: boolean;
  /** Per-kind skip modes (null until read), for the prompt's "Auto-skip is
   *  on, but ..." line. */
  skipModes: SkipModes | null;
}) {
  // Every tick, controls hidden or not: a window must be entered on time.
  const time = usePlaybackTime();
  const windows = useSkipWindows();
  const active   = ready ? (windows.find((w) => time >= w.start && time < w.end) ?? null) : null;
  const allMatchRows = useSkipMatchRows();
  // A kind switched Off mid-load is no longer the user's concern.
  const matchRows = useMemo(
    () => allMatchRows.filter((r) => skipModes?.[r.kind] !== "off"),
    [allMatchRows, skipModes],
  );

  // Per-window "we already handled this one" list, scoped to the current
  // LOAD. Matched by kind with both edges within LAYER1_CONFLICT_SECONDS
  // (`handledIn`), not by exact edges: the detector refines a Layer 1 window
  // while it decodes, and an exact-edge key made each refinement a new
  // window, so a skipped opening was re-prompted, or auto-skipped again
  // after the user sought back into it on purpose.
  const firedRef = useRef<HandledWindow[]>([]);
  const firedKeyRef = useRef<string>("");
  // The window a skip (auto or pressed) just seeked out of, and when. While its
  // seek lands the playhead still reads inside it: the notice stays away and a
  // second press of that skip is ignored, until the playhead leaves the window
  // (the effect below), the load changes or SKIP_SEEK_HOLD_MAX_MS passes.
  const skipSeekRef = useRef<{ w: HandledWindow; at: number } | null>(null);
  // The window whose notice was closed (its X or Escape), until the playhead
  // leaves it. It no longer pops up; it shows again with the player controls,
  // but only once they have been hidden since the close (`reshow`): a close
  // made with the mouse leaves the controls up, and the notice must go.
  const dismissedRef = useRef<{ w: HandledWindow; reshow: boolean } | null>(null);
  const controlsVisibleRef = useRef(controlsVisible);
  controlsVisibleRef.current = controlsVisible;
  useEffect(() => {
    if (!controlsVisible && dismissedRef.current) dismissedRef.current.reshow = true;
  }, [controlsVisible]);
  // Re-renders after a press or a dismissal, so the notice goes in that frame
  // rather than on the next time update.
  const [, setNoticeTick] = useState(0);
  // Auto windows entered past their midpoint: not seeked, offered as a PROMPT
  // instead (a theme match confirmed late, a resume into the middle of an
  // opening). Same matching and lifetime as `firedRef`; the state copy only
  // exists to re-render when a window is demoted.
  const demotedRef = useRef<HandledWindow[]>([]);
  const [demotedTick, setDemotedTick] = useState(0);
  useEffect(() => {
    // Guarded rather than reset-on-every-run so React StrictMode's double
    // effect invocation cannot wipe a window this mount has already fired
    // (which would seek a second time).
    if (firedKeyRef.current === loadKey) return;
    firedKeyRef.current = loadKey;
    firedRef.current = [];
    demotedRef.current = [];
    skipSeekRef.current = null;
    dismissedRef.current = null;
  }, [loadKey]);
  const activeKey = active ? `${active.start}-${active.end}` : null;
  // Leaving a window (or entering another) ends its seek hold and its
  // dismissal. A refinement of the same window keeps both (`handledIn`).
  useEffect(() => {
    const a = active;
    if (skipSeekRef.current && (!a || !handledIn([skipSeekRef.current.w], a))) skipSeekRef.current = null;
    if (dismissedRef.current && (!a || !handledIn([dismissedRef.current.w], a))) dismissedRef.current = null;
    // Keyed on the window's edges only: `active` is a fresh find per tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey]);
  const mark = (list: HandledWindow[], w: HandledWindow): void => {
    if (!handledIn(list, w)) list.push({ type: w.type, start: w.start, end: w.end });
  };
  // `demotedTick` is read so a demotion re-renders this value.
  const demoted = demotedTick >= 0 && active != null && handledIn(demotedRef.current, active);
  /** The active window asks rather than seeks: a prompt window, or an auto
   *  window that was demoted past its midpoint. */
  const promptMode = !!active && (!active.auto || demoted);

  // Refs that the skip-key listener reads. The listener is installed per
  // binding and never re-bound per tick: capturing `active` / `seekAbsolute`
  // directly would freeze them at install time.
  const activeRef    = useRef(active);
  const seekRef      = useRef(seekAbsolute);
  const timeRef      = useRef(time);
  const durationRef  = useRef(duration);
  useEffect(() => { activeRef.current   = active; },   [active]);
  useEffect(() => { seekRef.current     = seekAbsolute; }, [seekAbsolute]);
  useEffect(() => { timeRef.current     = time; },     [time]);
  useEffect(() => { durationRef.current = duration; }, [duration]);
  // Read by skipNow, which is created once (see there).
  const partyLockedRef = useRef(partyLocked);
  partyLockedRef.current = partyLocked;

  // Auto-skip: when entering a window with auto=true, fire seek to end.
  // Midpoint grace mirrors the Lua script — if the user resumed past
  // the midpoint they're presumably engaged with the OP and yanking
  // forward would be jarring.
  useEffect(() => {
    if (!active || !active.auto) return;
    // A demoted window stays a prompt for the rest of the load: seeking back
    // into its first half must not turn it into an auto-skip after all. The
    // same holds for a refinement of a window already handled.
    if (handledIn(firedRef.current, active) || handledIn(demotedRef.current, active)) return;
    // A Watch Party follower cannot seek (the host's player drives theirs):
    // an auto-skip here moved nothing yet toasted "Skipped", held the notice
    // for SKIP_SEEK_HOLD_MAX_MS and marked the window fired. Not marked, so
    // the window still behaves normally if they become the host inside it. The
    // host's own hold before "Start now" refuses seeks the same way.
    if (partyLockedRef.current) return;
    const span = active.end - active.start;
    // One line per decision: the auto-skip used to leave no trace anywhere
    // but a transient toast, so a wrong seek could only be reconstructed
    // from surrounding timestamps.
    const desc = `${active.type} ${Math.round(active.start)}-${Math.round(active.end)}s `
               + `(source: ${active.source}) at ${time.toFixed(1)}s`;
    if (time - active.start > span * 0.5) {
      // Don't yank: past the midpoint the user is watching it, or the window
      // only arrived now (a theme match confirmed late). It used to be marked
      // fired and offered NOTHING; it becomes a prompt instead, so X still
      // skips it.
      if (!handledIn(demotedRef.current, active)) {
        mark(demotedRef.current, active);
        setDemotedTick((n) => n + 1);
      }
      console.info(`[auraskip] auto-skip past midpoint, offered as a prompt: ${desc}`);
      return;
    }
    mark(firedRef.current, active);
    const target = skipSeekTarget(active, duration);
    if (target <= time) {
      // The window runs to the end of the file and we are already inside the
      // end-of-stream margin. Seeking would go backwards; let it play out.
      console.info(`[auraskip] auto-skip declined, nothing left to skip: ${desc}`);
      return;
    }
    console.info(`[auraskip] auto-skip ${desc} → ${target.toFixed(1)}s`);
    if (active.type === "ed" || active.type === "mixed-ed") noteEndingAutoSkipSeek(active.start, target);
    skipSeekRef.current = { w: { type: active.type, start: active.start, end: active.end }, at: Date.now() };
    seekAbsolute(target);
    // The level rides along so an automatic skip says how sure it was.
    const conf = skipConfidenceInfo(active);
    fireToast(`Skipped ${skipKindLabel(active.type)}${conf ? ` · ${conf.label}` : ""}`);
    // Only the start/end+auto matter for the gate; `time` is
    // intentionally excluded so a single firing isn't re-evaluated on
    // every poll tick. The midpoint check above runs once per entry.
    // `duration` is settled before `ready` opens the gate above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.start, active?.end, active?.auto, loadKey, partyLocked]);

  // The Skip Segment key: skips the window playing NOW, whatever its mode.
  // It used to answer only a visible prompt, so inside an auto window the
  // user had sought back into (handled, so no prompt) the key did nothing and
  // only the control bar's button or a separate Shift+X "force skip" worked.
  // Outside a window the key is not consumed, so a binding shared with
  // another action still reaches it.
  // ONE skip path for the key and the notice's button. Refs and setters only,
  // so it is created once: the key listener (installed per binding) and the
  // notice's memoized button both hold it.
  // A press for a window whose skip seek is still landing is ignored: on a slow
  // stream the playhead still reads inside it, and a second seek would follow.
  // A skip that seeked tells App (`aura:skip-segment-used`): the ending that
  // raised the Next Up card, skipped by hand, pins the card, so its Play stays
  // on offer.
  // A Watch Party follower in sync does nothing here (the notice's button is
  // disabled for them, and this gates the key the same way): App's seek
  // returns without seeking for a locked follower, but performSkip cannot see
  // that, so the window was marked handled, the notice held for the full
  // SKIP_SEEK_HOLD_MAX_MS, a "Skipped" toast shown over a playhead that never
  // moved, and the Next Up card pinned over the host's after-credits scene.
  const skipNow = useCallback((a: AuraSkipWindow): void => {
    if (partyLockedRef.current) return;
    const pending = skipSeekRef.current;
    if (pending && handledIn([pending.w], a) && Date.now() - pending.at < SKIP_SEEK_HOLD_MAX_MS) return;
    if (!handledIn(firedRef.current, a)) firedRef.current.push({ type: a.type, start: a.start, end: a.end });
    if (performSkip(a, durationRef.current, timeRef.current, seekRef.current)) {
      skipSeekRef.current = { w: { type: a.type, start: a.start, end: a.end }, at: Date.now() };
      fireToast(`Skipped ${skipKindLabel(a.type)}`);
      window.dispatchEvent(new CustomEvent("aura:skip-segment-used", {
        detail: { kind: a.type, start: a.start, end: a.end },
      }));
    }
    setNoticeTick((n) => n + 1);
  }, []);
  // The notice's handlers, stable for the memoized SkipPromptToast (this
  // controller re-renders on every playhead tick; the notice must not). They
  // act on the window the notice shows, read through a ref.
  const shownWindowRef = useRef<AuraSkipWindow | null>(null);
  const onNoticeSkip = useCallback(() => {
    const w = shownWindowRef.current;
    if (w) skipNow(w);
  }, [skipNow]);
  const onNoticeDismiss = useCallback(() => {
    const w = shownWindowRef.current;
    if (!w) return;
    dismissedRef.current = {
      w: { type: w.type, start: w.start, end: w.end },
      reshow: !controlsVisibleRef.current,
    };
    setNoticeTick((n) => n + 1);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!bindingMatches(skipKey, e)) return;
      if (isTypingTarget(e.target)) return;
      const a = activeRef.current;
      if (!a) return;
      e.preventDefault();
      e.stopPropagation();
      // Held down: one skip, not one per auto-repeat.
      if (e.repeat) return;
      skipNow(a);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [skipKey, skipNow]);

  // After 10 s in the same prompt window, fade the notice out, but
  // unhide it again whenever the player chrome reappears. The skip key
  // above is bound to `active`, not the toast's visibility,
  // so the skip still works while the prompt is hidden. A Risky ending's
  // prompt does not pop up at all: it shows only with the player chrome, as
  // does the Next Up card it raises (nextUpGate rule 5), since the ending may
  // be wrong and sit over story. X still skips it.
  const promptKey = promptMode ? activeKey : null;
  const [autoHidden, setAutoHidden] = useState(false);
  useEffect(() => {
    setAutoHidden(false);
    if (!promptKey) return;
    const t = setTimeout(() => setAutoHidden(true), 10_000);
    return () => clearTimeout(t);
  }, [promptKey]);

  // No prompt to carry it: the theme match's readout takes the prompt's slot.
  const matchStatus = ready && matchRows.length > 0
    ? <SkipMatchStatus rows={matchRows} isFullscreen={isFullscreen} visible={controlsVisible} />
    : null;
  if (!active) { shownWindowRef.current = null; return matchStatus; }
  const handled = handledIn(firedRef.current, active);
  // An auto window the effect above has not reached yet (it fires in this
  // commit): the seek, not a notice, answers it.
  if (!promptMode && !handled) { shownWindowRef.current = null; return matchStatus; }
  // A skip's seek still landing: held until the playhead leaves this window
  // (the effect above clears it then), bounded by SKIP_SEEK_HOLD_MAX_MS.
  const pending = skipSeekRef.current;
  if (pending && handledIn([pending.w], active) && Date.now() - pending.at < SKIP_SEEK_HOLD_MAX_MS) {
    shownWindowRef.current = null;
    return matchStatus;
  }
  // Nothing left to seek to (a window that runs to the end, entered inside the
  // end-of-stream margin): no button. A window already skipped is offered
  // again only for its button, so it then has nothing to show.
  const canSkip = skipSeekTarget(active, duration) > time;
  if (handled && !canSkip) { shownWindowRef.current = null; return matchStatus; }
  const dismissed = dismissedRef.current && handledIn([dismissedRef.current.w], active)
    ? dismissedRef.current : null;
  const riskyEnding = skipKindGroup(active.type) === "ed"
    && skipConfidenceInfo(active)?.level === "risky";
  // Shown only with the player controls, never popping up on its own:
  //   - a window skipped once (auto or by hand) that the playhead is back
  //     inside (the skip the control bar's pill used to offer);
  //   - a window whose notice was closed, once the controls have hidden since;
  //   - a Risky ending's prompt (nextUpGate rule 5).
  const withControls = handled || dismissed != null || riskyEnding;
  const visible = dismissed && !dismissed.reshow ? false
    : withControls ? controlsVisible : !autoHidden || controlsVisible;
  // The slot stays reserved while hidden ONLY for a Risky ending's own prompt,
  // whose Next Up card is hidden with it: a skipped or closed window's card
  // can be up on its own (a pinned card, a card raised by a trusted ending),
  // and a reserved slot left an empty gap above it.
  const reserveSlot = riskyEnding && !handled && (!dismissed || dismissed.reshow);
  // A Risky window's note already says what could go wrong; the held line
  // then only says why it asked instead of skipping. Not on a window offered
  // again: it did not ask, it was skipped.
  const held = handled ? null : demoted
    ? { line: "you are already past the halfway point" }
    : skipModes ? skipHeldReason(active, skipModes) : null;
  const heldLine = held && !demoted && skipConfidenceInfo(active)?.level === "risky"
    ? "Risky segments always ask first"
    : held?.line ?? null;
  shownWindowRef.current = active;
  return (
    <SkipPromptToast
      window={active}
      isFullscreen={isFullscreen}
      visible={visible}
      heldLine={heldLine}
      skipKey={skipKey}
      reserveSlot={reserveSlot}
      matchRows={matchRows}
      onSkip={offersSkip && canSkip ? onNoticeSkip : null}
      skipDisabled={partyLocked}
      onDismiss={onNoticeDismiss}
    />
  );
}
