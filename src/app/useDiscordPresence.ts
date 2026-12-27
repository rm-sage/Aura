// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Discord Rich Presence: the scene precedence, its debounced
// discord_set_presence call, and the Home search flag the scene reads
// (returned as homeSearchActive, which App's render also reads).
//
// The lines below were moved verbatim out of App.tsx (the App split, 2026-12).
// App calls this hook at the exact position the code used to sit, so every
// hook it declares keeps its place in App's hook order and its effects keep
// their order relative to App's own. Inputs arrive as `ctx`, App's values
// from the same render, so each effect closes over exactly what it did inline;
// the dependency arrays are unchanged. State declared here is still App's
// state (a custom hook's state lives in its caller's fiber).

import { type UserSession } from "../LoginView";
import { type NavView } from "../NavSidebar";
import { getPlaybackTime } from "../playbackClock";
import { type MetaPreview } from "../types";
import { type ActiveScrobbleTarget } from "../useScrobble";
import { type CatalogTarget, pickArt } from "./appHelpers";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";

export interface DiscordPresenceCtx {
  activeCatalog: CatalogTarget | null;
  activeTarget: ActiveScrobbleTarget | null;
  activeView: NavView;
  authChecked: boolean;
  duration: number;
  isLivePlayback: boolean;
  isTrailerPlayback: boolean;
  landingDismissed: boolean;
  paused: boolean;
  selectedMeta: MetaPreview | null;
  session: UserSession | null;
  windowHidden: boolean;
}

export function useDiscordPresence(ctx: DiscordPresenceCtx) {
  const {
    activeCatalog, activeTarget, activeView, authChecked, duration, isLivePlayback,
    isTrailerPlayback, landingDismissed, paused, selectedMeta, session, windowHidden,
  } = ctx;
  // ── Discord Rich Presence ──
  //
  // Mirrors stremio-community-v5 (https://github.com/Zaarrg/stremio-community-v5,
  // src/utils/discord.cpp): every navigable scene gets its own activity card.
  // Browse states have NO timestamp (matches v5 - keeps the elapsed counter
  // from growing stale on a parked screen). Playback uses a fresh started_at
  // on each new title; pausing zeros the timestamp so Discord stops counting.
  //
  // State precedence (high → low):
  //   1. Active playback (paused or playing) - title + episode
  //   2. Detail page open (selectedMeta, no playback)
  //   3. Catalog deep-view (activeCatalog under Home)
  //   4. Search active on Home
  //   5. Top-level activeView (home / library / calendar / addons / settings)
  //
  // Backend gates: discord_rpc_enabled (master), discord_rpc_browse_states
  // (browse-only suppression), discord_rpc_show_titles + blocked_titles
  // (playback only - those keys are content-specific).
  const [homeSearchActive, setHomeSearchActive] = useState(false);
  useEffect(() => {
    const onSearch = (e: Event) => {
      const ce = e as CustomEvent<{ query: string | null }>;
      setHomeSearchActive(!!ce.detail?.query);
    };
    window.addEventListener("aura:home-search-changed", onSearch);
    return () => window.removeEventListener("aura:home-search-changed", onSearch);
  }, []);

  const presenceStartedAt = useRef<number | null>(null);
  const lastSceneRef = useRef<string>("");
  // Debounce timer for the RPC `invoke`. MPV's `pause` property can
  // flap rapidly while the cache fills (resume → small underflow →
  // re-pause within tens of ms), and that was producing dozens of
  // Playing/Paused round-trips per second on Discord - visibly
  // burning the rate limit and spamming the dev log. We hold a 400 ms
  // settle window: if the deps change again before the timer fires,
  // we cancel and re-arm. The user pays a one-shot 400 ms latency on
  // a clean toggle, which is well below the human pause→update
  // threshold for Rich Presence.
  const rpcInvokeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastInvokedPresenceRef = useRef<string>("");
  useEffect(() => {
    // Don't broadcast presence while the user is on the landing/login screen
    // or before we've finished checking session - nothing meaningful to show
    // and "Resuming Favorites" while the user is signing in is misleading.
    const onLanding = !session && !landingDismissed;
    // Suppress presence while the window is hidden (minimized / tray): nobody is
    // looking at the app, so skip the RPC churn + reconnect attempts. The effect
    // re-runs on restore (windowHidden is in the deps) and re-asserts presence.
    if (!authChecked || onLanding || windowHidden) {
      lastSceneRef.current = "";
      presenceStartedAt.current = null;
      // A set still waiting must not follow the clear, and the same presence
      // has to go out again on restore, not be skipped as already sent.
      if (rpcInvokeTimer.current) clearTimeout(rpcInvokeTimer.current);
      rpcInvokeTimer.current = null;
      lastInvokedPresenceRef.current = "";
      invoke("discord_clear_presence").catch(() => {});
      return;
    }

    let sceneKey = "";
    let isPlayback = false;
    let title = "";
    let subtitle: string | null = null;
    let useTimestamp = false;
    // Per-scene art - Discord RPC (v9+) accepts raw HTTPS URLs in the
    // `large_image` slot in addition to uploaded asset names. We pass
    // the meta poster / background through when watching or viewing
    // a specific title; the backend falls back to "aura_logo" otherwise.
    // Hover text mirrors the show / movie name when known.
    let largeImage: string | null = null;
    let largeText: string | null = null;

    if (isLivePlayback && activeTarget) {
      // Live TV - duration is 0, so it never reaches the VOD branch below.
      // Show the channel + an elapsed-since-tune-in timer; the backend's
      // show_titles / blocklist gates apply because is_playback is true.
      isPlayback = true;
      title = activeTarget.name;
      subtitle = paused ? "Live TV · Paused" : "Watching Live TV";
      sceneKey = `live:${activeTarget.id}`;
      useTimestamp = !paused;
      // Channel logo only when HTTPS - Discord rejects raw http image URLs;
      // otherwise the backend falls back to the Aura logo.
      const logo = activeTarget.logo ?? null;
      largeImage = logo && logo.startsWith("https://") ? logo : null;
      largeText = activeTarget.name;
    } else if (isTrailerPlayback && activeTarget) {
      // Trailer - a short clip, not a watch session. Advertise it distinctly
      // (and BEFORE the VOD branch) so it doesn't read as "watching the movie".
      isPlayback = true;
      title = activeTarget.name;
      subtitle = paused ? "Trailer · Paused" : "Watching a trailer";
      sceneKey = `trailer:${activeTarget.id}`;
      useTimestamp = !paused;
    } else if (activeTarget && duration > 0) {
      isPlayback = true;
      title = activeTarget.name;
      subtitle = paused
        ? `Paused${activeTarget.episode ? ` · ${activeTarget.episode}` : ""}`
        : (activeTarget.episode ?? null);
      // Pause keeps the same scene key - we don't want to reset the elapsed
      // counter every time the user pauses. Discord just hides the timer
      // while paused (started_at = 0) and on resume we re-anchor it to the
      // real video position so Discord matches what the user is watching,
      // not how long the app has been open.
      sceneKey = `play:${activeTarget.media_type}:${activeTarget.id}`;
      useTimestamp = !paused;
      // Prefer the stylized logo (transparent PNG) for playback art -
      // Discord renders it as the rich square so a clean logo reads
      // better than a 16:9 backdrop. Fall back through poster if no logo.
      largeImage = pickArt(
        activeTarget.logo ?? null,
        selectedMeta?.poster ?? null,
        selectedMeta?.background ?? null,
      );
      largeText = activeTarget.name;
    } else if (selectedMeta) {
      const isSeries = (selectedMeta.media_type ?? "").toLowerCase() === "series";
      title = selectedMeta.name;
      subtitle = isSeries ? "Exploring a Series" : "Exploring a Movie";
      sceneKey = `meta:${selectedMeta.media_type}:${selectedMeta.id}`;
      largeImage = pickArt(
        selectedMeta.poster,
        selectedMeta.background,
        selectedMeta.fanart,
        selectedMeta.backdrop,
      );
      largeText = selectedMeta.name;
    } else if (activeCatalog) {
      title = activeCatalog.catalogName || "Browsing Catalog";
      subtitle = "On Discover";
      sceneKey = `cat:${activeCatalog.addonUrl}:${activeCatalog.catalogId}:${activeCatalog.mediaType}`;
    } else if (activeView === "home" && homeSearchActive) {
      title = "Searching for Shows & Movies";
      subtitle = "In Search";
      sceneKey = "search";
    } else {
      switch (activeView) {
        case "home":     title = "Browsing the Home Screen";  subtitle = "On Home";      sceneKey = "home";     break;
        case "discover": title = "Browsing Add-on Catalogs";  subtitle = "On Discover";  sceneKey = "discover"; break;
        case "library":  title = "Revisiting Old Favorites";  subtitle = "In Library";   sceneKey = "library";  break;
        case "queue":    title = "Lining Up What's Next";     subtitle = "In Queue";     sceneKey = "queue";    break;
        case "airing":   title = "Catching Up on Airing Shows"; subtitle = "On Airing";  sceneKey = "airing";   break;
        case "live":     title = "Browsing Live TV";          subtitle = "On Live TV";   sceneKey = "live";     break;
        case "calendar": title = "Planning My Next Binge";    subtitle = "On Calendar";  sceneKey = "calendar"; break;
        case "history":  title = "Looking Through History";   subtitle = "In History";   sceneKey = "history";  break;
        case "addons":   title = "Exploring Add-ons";         subtitle = "In Add-ons";   sceneKey = "addons";   break;
        case "settings": title = "Tuning Preferences";        subtitle = "In Settings";  sceneKey = "settings"; break;
      }
    }

    // New scene → fresh timer (only matters for playback; browse states pass 0).
    if (sceneKey !== lastSceneRef.current) {
      presenceStartedAt.current = Math.floor(Date.now() / 1000);
      lastSceneRef.current = sceneKey;
    }

    // Playback-specific: anchor started_at to the real video position so
    // Discord's elapsed counter matches the timeline (not "minutes since
    // app launch"). Recomputed only on play→pause→play transitions; the
    // dep array deliberately doesn't include `time`, otherwise Discord
    // would get spammed every second.
    let startedAt = presenceStartedAt.current ?? 0;
    const time = getPlaybackTime();
    if (isPlayback && useTimestamp && time > 0 && !isLivePlayback) {
      startedAt = Math.floor(Date.now() / 1000) - Math.floor(time);
    }

    const presence = {
      title,
      subtitle,
      started_at: useTimestamp ? startedAt : 0,
      is_playback: isPlayback,
      large_image_url: largeImage,
      large_image_text: largeText,
    };

    // Cancel any in-flight schedule and reschedule. The previous
    // timer never gets to call `invoke` if the deps change again
    // within 400 ms, which is exactly the pause-flap window MPV
    // produces during cache settle.
    if (rpcInvokeTimer.current) {
      clearTimeout(rpcInvokeTimer.current);
    }
    // Skip the started_at field for the dedupe signature - it ticks
    // by ~1 s per re-render via the `time` recompute, which would
    // otherwise defeat the dedupe even when nothing user-visible has
    // changed.
    const sig = JSON.stringify({ ...presence, started_at: useTimestamp ? "ts" : 0 });
    rpcInvokeTimer.current = setTimeout(() => {
      if (sig === lastInvokedPresenceRef.current) return;
      lastInvokedPresenceRef.current = sig;
      invoke("discord_set_presence", { presence }).catch(() => {});
    }, 400);
  }, [
    authChecked, session, landingDismissed, windowHidden,
    activeTarget, duration, paused, isLivePlayback, isTrailerPlayback,
    selectedMeta, activeCatalog,
    activeView, homeSearchActive,
  ]);
  return { homeSearchActive };
}
