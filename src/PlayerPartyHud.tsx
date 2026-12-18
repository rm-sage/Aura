// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// PlayerPartyHud — in-player watch-party chrome: a presence cluster (top
// right) showing who's in the party + their sync state, and the "waiting for
// the party" staging banner (host gets a Start-now override). Rendered by App
// alongside PlayerOverlay while a stream is up.
//
// z-index: PlayerOverlay's root is z-[9999] with a full-screen click-to-pause
// surface (pointer-events-auto). This HUD MUST sit above it (z-[10000], below
// the SourceSwitcher's z-[10001]) so (a) the chrome isn't washed out under the
// overlay's gradient scrims, and (b) the Start-now button receives clicks
// instead of the overlay's pause surface eating them. The HUD's own elements
// carry pointer-events so clicking them never falls through to play/pause.
// ---------------------------------------------------------------------------

import { memo, useEffect, useRef, useState } from "react";
import { useWatchTogether } from "./watchTogether/useWatchTogether";

interface Props {
  /** Host override: start the party now (stop waiting). */
  onStart: () => void;
  isFullscreen: boolean;
  /** Player chrome visibility — the pill fades in lockstep with it. */
  controlsVisible: boolean;
}

// Drop-shadow on text so labels stay legible over bright video (clouds, snow).
// Tight, like every player surface (styles/glass-player.css): the dense face
// carries legibility, and a 4 px halo smudged the small line.
const TEXT_SHADOW = "[text-shadow:_0_1px_1px_rgba(0,0,0,0.35)]";

function PlayerPartyHud({ onStart, isFullscreen, controlsVisible }: Props) {
  const w = useWatchTogether();
  // Transient "wake": a party toast briefly reveals the pill even when the
  // chrome is hidden, so a join/leave/host-change notification is seen, then it
  // fades back with the chrome.
  const [wake, setWake] = useState(false);
  const wakeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const onToast = (e: Event) => {
      if ((e as CustomEvent<{ quiet?: boolean }>).detail?.quiet) return;
      setWake(true);
      if (wakeTimer.current) clearTimeout(wakeTimer.current);
      wakeTimer.current = setTimeout(() => setWake(false), 4200);
    };
    window.addEventListener("aura:party-toast", onToast);
    return () => {
      window.removeEventListener("aura:party-toast", onToast);
      if (wakeTimer.current) clearTimeout(wakeTimer.current);
    };
  }, []);

  // Nothing to go back to: a mistyped code, or a party that has ended, would
  // otherwise mark every later playback.
  if (w.status !== "connected" && w.status !== "connecting" && !w.canRejoin) return null;
  const openPanel = () => window.dispatchEvent(new CustomEvent("aura:open-watch-together"));

  // Off the party, but this pill is the player's only way to the panel: say so
  // and keep it there.
  if (w.status !== "connected") {
    const connecting = w.status === "connecting";
    const label = connecting ? "Connecting…" : "Party disconnected";
    const shown = controlsVisible || wake;
    return (
      <button
        type="button"
        data-party-anchor
        onClick={openPanel}
        title="Watch Party: open"
        className="aura-glass-player aura-party-pill fixed right-4 z-[10000] flex items-center gap-2 px-3 h-9 rounded-full
                   text-white/85 text-[12px] font-medium"
        style={{
          top: isFullscreen ? 60 : 96,
          opacity: shown ? 1 : 0,
          pointerEvents: shown ? "auto" : "none",
          transition: "opacity 320ms ease",
        }}
      >
        <span aria-hidden className={`w-[7px] h-[7px] rounded-full ${connecting ? "bg-amber-400" : "bg-rose-400"}`} />
        {label}
      </button>
    );
  }

  const onTitle = (vk: string | null) => w.roomVideoKey != null && vk === w.roomVideoKey;
  const readyHere = w.members.filter((m) => onTitle(m.videoKey)).length;
  const total = w.members.length;

  // A follower with a party stream they haven't joined yet → call attention to
  // the pill (animate) and KEEP it visible until they join, regardless of the
  // chrome auto-hide.
  const needsAttention = !w.isLeader && w.roomVideoKey != null && !w.inSync;
  // Visible when the chrome is up, during a transient notification, or while a
  // stream is waiting to be joined.
  const pillVisible = controlsVisible || wake || needsAttention;

  return (
    <>
      {/* Presence cluster — top right, dropped BELOW the overlay's top action
          bar (back button + title span left-6 to right-6) so it never covers a
          long title; above the overlay so it's never washed out; click to open
          the party panel. Fades with the player chrome (Request B); pulses while
          a stream is waiting to be joined (Request C). */}
      <button
        type="button"
        data-party-anchor
        onClick={openPanel}
        title={needsAttention ? "Stream selected: open to watch" : "Watch Party: open"}
        className={[
          // Over the mpv video: the player material (no backdrop pass).
          "aura-glass-player aura-party-pill fixed right-4 z-[10000] flex items-center gap-1.5 px-2.5 h-9",
          "rounded-full",
          needsAttention ? "aura-party-attention" : "",
        ].join(" ")}
        style={{
          top: isFullscreen ? 60 : 96,
          opacity: pillVisible ? 1 : 0,
          pointerEvents: pillVisible ? "auto" : "none",
          transition: "opacity 320ms ease",
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-ln-accent" aria-hidden>
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" />
          <path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
        <div className="flex -space-x-1.5">
          {w.members.slice(0, 5).map((m) => {
            const isLeader = m.id === w.leaderId;
            return (
              <span
                key={m.id}
                title={`${m.name}${m.id === w.selfId ? " (you)" : ""}${isLeader ? " · host" : ""}${!w.roomVideoKey || onTitle(m.videoKey) ? "" : " · different title"}`}
                className={[
                  "relative w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-semibold uppercase",
                  "ring-2 ring-black/60",
                  isLeader ? "z-10" : "",
                  onTitle(m.videoKey) ? "bg-emerald-500/40 text-emerald-50"
                    : w.roomVideoKey ? "bg-amber-500/40 text-amber-50" : "bg-white/20 text-white/90",
                ].join(" ")}
              >
                {Array.from(m.name || "?").slice(0, 2).join("")}
                {isLeader && (
                  <span
                    aria-hidden
                    className="absolute -top-2 left-1/2 -translate-x-1/2 text-[9px] leading-none text-amber-300
                               [text-shadow:_0_1px_2px_rgba(0,0,0,0.9)]"
                  >
                    ♛
                  </span>
                )}
              </span>
            );
          })}
        </div>
        {total > 5 && <span className="text-white/75 text-[11px] tabular-nums">+{total - 5}</span>}
      </button>

      {/* Staging banner — playback is held until the party joins. Solid dark
          player face (0.86, styles/glass-player.css) so it reads over any
          video. Only for those it holds: a member on another title keeps
          playing, and the pulsing pill already calls them over. */}
      {w.staging && (w.inSync || w.amStaging) && (
        <div
          className="aura-glass-player fixed left-1/2 -translate-x-1/2 z-[10000] pointer-events-auto rounded-[20px]
                     px-5 py-3 flex items-center gap-4"
          // Raised to clear the player control bar (scrubber + buttons sit ~36px
          // up from the bottom; fullscreen's bar sits a touch lower).
          style={{ bottom: isFullscreen ? 124 : 156 }}
          role="status"
        >
          <div>
            <p className={`text-white text-[13px] font-semibold leading-tight ${TEXT_SHADOW}`}>
              {w.amStaging ? "Waiting for the party to join…"
                : w.hostAway ? "The host is away" : "Waiting for the host to start…"}
            </p>
            <p className={`text-white/70 text-[11.5px] leading-tight tabular-nums ${TEXT_SHADOW}`}>
              {readyHere} of {total} here{w.roomTitle ? ` · ${w.roomTitle}` : ""}
            </p>
          </div>
          {w.amStaging && (
            <button
              type="button"
              onClick={onStart}
              className="pointer-events-auto px-3.5 h-9 rounded-xl text-[13px] font-semibold
                         bg-ln-accent text-ln-accent-ink border border-ln-accent
                         hover:brightness-110 active:brightness-95 transition-[filter] whitespace-nowrap
                         shadow-[0_2px_10px_rgba(0,0,0,0.4)]"
            >
              Start now
            </button>
          )}
        </div>
      )}

    </>
  );
}

// Memoized: App renders it on every playback tick, and its props rarely change.
export default memo(PlayerPartyHud);
