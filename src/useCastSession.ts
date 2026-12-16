// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// useCastSession — the casting state machine (per the 2026-06-09 spec's
// use-cast-session port).
//
// Owns: the device-picker open state + discovery results, the active
// session, a 2 s status poll (polls the CAST DEVICE, never libmpv —
// MPV landmines don't apply), and the local-playback handoff:
//   • cast start → pause local MPV (existing engine-gated toggle_pause)
//   • cast stop  → seek local MPV to the device's last position and
//     resume.
//
// Opened via the `aura:open-cast-menu` window event (dispatched from
// PlayerOverlay's MoreMenu — same decoupling pattern as the source
// switcher).
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  castFfmpegPresent, castLoad, castPause, castPlay, castSeek, castStatus,
  castStop, discoverCastDevices, namesContainer, needsTransmux,
  type CastDeviceInfo, type CastLoadProgress, type CastLoadStage, type CastStatus,
} from "./cast";
import { showAppToast } from "./AppToast";
import { isWindowHidden } from "./windowVisibility";

interface UseCastSessionArgs {
  /** Raw URL of the currently-playing stream (null = nothing playing). */
  streamUrl: string | null;
  /** Id of what the local player is on, episode included. */
  itemId: string | null;
  /** Display title for the receiver ("Frieren — S01E05"). */
  title: string | null;
  /** Reads the live local playback clock (seconds). Read when a cast starts,
   *  never rendered, so the caller does not re-render per tick for it. */
  getCurrentTime: () => number;
  /** Local MPV pause state — drives the pause-on-cast handoff. */
  paused: boolean;
  /** True while the watch party holds this player paused: ending a cast must
   *  not start it. Read at that moment. */
  isHeld: () => boolean;
}

export interface CastSession {
  menuOpen: boolean;
  closeMenu: () => void;
  devices: CastDeviceInfo[];
  scanning: boolean;
  rescan: () => void;
  /** Device of the ACTIVE cast session (null = not casting). */
  activeDevice: CastDeviceInfo | null;
  /** Device currently mid-connect (spinner in the picker). */
  connectingId: string | null;
  /** What that connect is waiting on, worded under the device's name. */
  connectingStage: CastLoadStage | null;
  status: CastStatus | null;
  error: string | null;
  pickDevice: (d: CastDeviceInfo) => void;
  stopCasting: () => void;
  togglePlayPause: () => void;
  seekBy: (deltaSec: number) => void;
}

/** Seconds as m:ss or h:mm:ss, for the resume toast. */
function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

export function useCastSession({
  streamUrl, itemId, title, getCurrentTime, paused, isHeld,
}: UseCastSessionArgs): CastSession {
  const [menuOpen, setMenuOpen] = useState(false);
  const [devices, setDevices] = useState<CastDeviceInfo[]>([]);
  const [scanning, setScanning] = useState(false);
  const [activeDevice, setActiveDevice] = useState<CastDeviceInfo | null>(null);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [connectingStage, setConnectingStage] = useState<CastLoadStage | null>(null);
  const [status, setStatus] = useState<CastStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Refs so event handlers / intervals read live values without
  // re-subscribing on every clock tick.
  const getTimeRef = useRef(getCurrentTime);
  getTimeRef.current = getCurrentTime;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const isHeldRef = useRef(isHeld);
  isHeldRef.current = isHeld;
  const urlRef = useRef(streamUrl);
  urlRef.current = streamUrl;
  const titleRef = useRef(title);
  titleRef.current = title;
  const itemRef = useRef(itemId);
  itemRef.current = itemId;
  // What the TV is playing. The local player can have moved on to another title.
  const castItemRef = useRef<string | null>(null);
  // Generation counter: a stop/new-pick supersedes in-flight loads.
  const genRef = useRef(0);

  const rescan = useCallback(() => {
    setScanning(true);
    setError(null);
    discoverCastDevices()
      .then((list) => setDevices(list))
      .catch((e) => setError(String(e)))
      .finally(() => setScanning(false));
  }, []);

  // Open via the window event (PlayerOverlay MoreMenu / future buttons).
  useEffect(() => {
    const onOpen = () => {
      if (!urlRef.current) return;
      setMenuOpen(true);
      rescan();
    };
    window.addEventListener("aura:open-cast-menu", onOpen);
    return () => window.removeEventListener("aura:open-cast-menu", onOpen);
  }, [rescan]);

  // Rust reports each stage of a slow pick (a format probe, a transcode
  // warming up, a DLNA renderer's resume seek), so the spinner says what it
  // waits on. Only the device being connected is shown. Subscribed once on
  // mount, not per pick: a pick that calls cast_load in the same tick as
  // setConnectingId would otherwise emit its first stage before the listener
  // exists, and Tauri drops events nobody listens for.
  const connectingRef = useRef<string | null>(null);
  connectingRef.current = connectingId;
  useEffect(() => {
    let disposed = false;
    const p = listen<CastLoadProgress>("cast-load-progress", ({ payload }) => {
      if (!disposed && connectingRef.current && payload.device_id === connectingRef.current) {
        setConnectingStage(payload.stage);
      }
    });
    return () => {
      disposed = true;
      p.then((un) => un()).catch(() => {});
    };
  }, []);
  useEffect(() => {
    if (!connectingId) setConnectingStage(null);
  }, [connectingId]);

  // Actually begin a session. (pickDevice wraps this with the Chromecast
  // FFmpeg pre-flight below.)
  const startCast = useCallback((device: CastDeviceInfo, url: string) => {
    const gen = ++genRef.current;
    // Capture the pause state at INVOCATION time — castLoad can take a
    // second or two, and a user toggling local playback meanwhile must
    // not make the post-load handoff re-toggle the wrong way.
    const pausedAtPick = pausedRef.current;
    const itemAtPick = itemRef.current;
    const now = getTimeRef.current();
    const startSeconds = now > 1 ? now : 0;
    setConnectingId(device.id);
    setConnectingStage("connecting");
    setError(null);
    castLoad({
      device,
      url,
      title: titleRef.current,
      startSeconds,
    })
      .then((res) => {
        if (genRef.current !== gen) return;
        castItemRef.current = itemAtPick;
        setActiveDevice(device);
        setMenuOpen(false);
        // Hand off: quiet the local player while the TV plays.
        if (!pausedAtPick) {
          invoke("toggle_pause").catch(() => {});
        }
        if (res?.resume_failed) {
          showAppToast(
            `${device.name} would not jump to ${clock(startSeconds)}, so it is playing from the start. Seek with the cast controls.`,
            { tone: "danger", duration: 7000 },
          );
        }
      })
      .catch((e) => {
        if (genRef.current !== gen) return;
        setError(String(e));
      })
      .finally(() => {
        if (genRef.current === gen) setConnectingId(null);
      });
  }, []);

  const pickDevice = useCallback((device: CastDeviceInfo) => {
    const url = urlRef.current;
    if (!url) return;
    // Pre-flight FFmpeg gate. A Chromecast Default Media Receiver cannot
    // open MKV/AVI/... containers; Aura transmuxes them to HLS via the
    // on-demand ffmpeg component (see cast/mod.rs cast_load). If ffmpeg is
    // absent the Rust side silently direct-plays an undecodable container
    // and the bar sits on "buffering" forever — so probe first and surface
    // an actionable error, staying on local playback, instead of starting
    // a doomed session. DLNA + HLS are unaffected.
    if (device.kind === "chromecast" && needsTransmux(url)) {
      setConnectingId(device.id);
      setError(null);
      const gen = genRef.current;
      castFfmpegPresent()
        .then((present) => {
          if (genRef.current !== gen) return; // stopped, or another pick since
          if (present) {
            startCast(device, url);
          } else {
            setConnectingId(null);
            setError(
              "This file needs the FFmpeg and FFprobe components to cast to Chromecast. " +
                "Turn on Show advanced settings in Settings and install both under Optional Components, or cast to a DLNA TV.",
            );
          }
        })
        // Probe itself failed: fall through and let the backend try (it may
        // still cope, or report its own error).
        .catch(() => { if (genRef.current === gen) startCast(device, url); });
      return;
    }
    startCast(device, url);
  }, [startCast]);

  const stopCasting = useCallback(() => {
    genRef.current++;
    // A pick still connecting is superseded, and its own cleanup then skips this.
    setConnectingId(null);
    setActiveDevice(null);
    setStatus(null);
    const castItem = castItemRef.current;
    castItemRef.current = null;
    castStop()
      .then((lastPos) => {
        // Only the title that was on the TV: its position means nothing to
        // another one, and that one was never parked.
        if (castItem == null || castItem !== itemRef.current) return;
        // Resume locally where the TV left off.
        if (Number.isFinite(lastPos) && lastPos > 1) {
          invoke("seek_absolute", { time: lastPos }).catch(() => {});
        }
        if (pausedRef.current && !isHeldRef.current()) {
          invoke("toggle_pause").catch(() => {});
        }
      })
      .catch(() => {})
      .finally(() => window.dispatchEvent(new CustomEvent("aura:cast-resumed")));
  }, []);

  const togglePlayPause = useCallback(() => {
    const playing = status?.player_state === "playing";
    (playing ? castPause() : castPlay()).catch((e) => setError(String(e)));
  }, [status?.player_state]);

  const seekBy = useCallback((deltaSec: number) => {
    const pos = (status?.position_sec ?? 0) + deltaSec;
    castSeek(Math.max(0, pos)).catch((e) => setError(String(e)));
  }, [status?.position_sec]);

  // 2 s device-status poll while a session is active, with two auto-recovery
  // guards. Both route through stopCasting() — which tears down the Rust
  // session / heartbeat / media-server proxy AND resumes local playback where
  // the device left off — then surface a transient toast. Without this a
  // dropped or never-started device leaves the cast bar lingering while local
  // MPV stays paused with no controls and native resources leak (recovery used
  // to require an app restart).
  useEffect(() => {
    if (!activeDevice) return;
    const device = activeDevice;
    let failures = 0;
    let nonLivePolls = 0;
    let becameLive = false;
    let ended = false;

    // The message may still be worked out (the FFmpeg hint below); the
    // session stops at once either way.
    const recover = (msg: string | Promise<string>) => {
      if (ended) return;
      ended = true;
      stopCasting();
      void Promise.resolve(msg).then((m) => showAppToast(m, { tone: "danger", duration: 7000 }));
    };

    const id = window.setInterval(() => {
      if (ended) return;
      // Skip the device-status IPC while minimized/tray; the cast keeps running
      // on the device + Rust media server, and the UI catches up on restore.
      // Counting only polls we actually run also means a long minimize can't
      // trip the never-started timeout below.
      if (isWindowHidden()) return;
      // Loading the next pick ends this session first, so its silence is expected.
      if (connectingRef.current) return;
      castStatus()
        .then((s) => {
          if (connectingRef.current) return;
          failures = 0;
          setStatus(s);
          const live =
            s.player_state === "playing" ||
            s.player_state === "paused" ||
            s.player_state === "buffering";
          if (live) {
            becameLive = true;
          } else if (!becameLive) {
            // A receiver-side media error answers cast_status SUCCESSFULLY (so
            // `failures` never climbs) but the device never leaves idle/unknown.
            // After ~18 s of live polling, give up and return to local rather
            // than latching "connecting..." / a stale 0:00 forever.
            nonLivePolls += 1;
            if (nonLivePolls >= 9) {
              const url = urlRef.current;
              if (device.kind === "chromecast" && url && !namesContainer(url)) {
                // A url with no container in it is probed only when FFmpeg
                // and FFprobe are installed; without them an MKV behind it
                // went to the receiver as is, and that is the likely cause.
                recover(castFfmpegPresent()
                  .catch(() => true)
                  .then((present) => present
                    ? `${device.name} didn't start playing - resumed local playback`
                    : `${device.name} didn't start playing - resumed local playback. ` +
                      "If this file is MKV, installing FFmpeg and FFprobe (Settings, Optional Components, with Show advanced settings on) lets Aura convert it."));
              } else {
                recover(`${device.name} didn't start playing - resumed local playback`);
              }
            }
          }
        })
        .catch(() => {
          if (connectingRef.current) return;
          // Device powered off / dropped wifi: cast_status stops answering.
          failures += 1;
          if (failures >= 4) {
            recover(`Lost connection to ${device.name} - resumed local playback`);
          }
        });
    }, 2000);
    return () => window.clearInterval(id);
  }, [activeDevice, stopCasting]);

  return {
    menuOpen,
    closeMenu: () => setMenuOpen(false),
    devices,
    scanning,
    rescan,
    activeDevice,
    connectingId,
    connectingStage,
    status,
    error,
    pickDevice,
    stopCasting,
    togglePlayPause,
    seekBy,
  };
}
