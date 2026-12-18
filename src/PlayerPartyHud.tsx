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

import { memo, useEffect, useReducer, useRef, useState } from "react";
import { useWatchTogether } from "./watchTogether/useWatchTogether";
import { memberIsBuffering, hasRelayCap, STALL_FRESH_MS } from "./watchTogether/store";
import type { MemberStat } from "./watchTogether/types";
import { PartyAvatar } from "./PartyAvatar";
import { ReactionLayer, ReactionTray } from "./PartyReactions";
import PartyWaitingRoom, { type WaitingRoomTarget } from "./PartyWaitingRoom";
import { useTrackMatchOffer, dismissTrackMatch } from "./watchTogether/trackMatch";

interface Props {
  /** The host's start: through the countdown, or at once (`false`). */
  onStart: (countdown: boolean) => void;
  isFullscreen: boolean;
  /** Player chrome visibility — the pill fades in lockstep with it. */
  controlsVisible: boolean;
  /** Player volume (0 to 150): the waiting room's countdown sound follows it. */
  volume: number;
  /** This player has no frame yet, or is buffering (the waiting room says so). */
  loading: boolean;
  /** A player dialog is up: the waiting room's card steps aside for it. */
  dialogOpen: boolean;
  /** What is playing, for the waiting room's title and art. */
  target: WaitingRoomTarget | null;
}

// Drop-shadow on text so labels stay legible over bright video (clouds, snow).
// Tight, like every player surface (styles/glass-player.css): the dense face
// carries legibility, and a 4 px halo smudged the small line.
const TEXT_SHADOW = "[text-shadow:_0_1px_1px_rgba(0,0,0,0.35)]";

function PlayerPartyHud({ onStart, isFullscreen, controlsVisible, volume, loading, dialogOpen, target }: Props) {
  const w = useWatchTogether();
  const trackOffer = useTrackMatchOffer();
  // Transient "wake": a party toast briefly reveals the pill even when the
  // chrome is hidden, so a join/leave/host-change notification is seen, then it
  // fades back with the chrome.
  const [wake, setWake] = useState(false);
  const wakeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The reaction tray (beside the button under the pill).
  const [trayOpen, setTrayOpen] = useState(false);
  const canReact = w.status === "connected" && hasRelayCap("react");
  const chromeShown = controlsVisible || wake;
  // A buffering mark lasts STALL_FRESH_MS past its last readout. A member who
  // stops sending (they closed the player) sends nothing that would redraw
  // this, so redraw when the freshest one runs out.
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const staleAt = bufferingEndsAt(w.memberStats, w.selfId);
  useEffect(() => {
    if (staleAt == null) return;
    const t = setTimeout(redraw, Math.max(0, staleAt - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [staleAt]);
  useEffect(() => {
    if (!trayOpen) return;
    // A layer above the player: Escape closes it here and goes no further
    // (it would leave fullscreen or exit playback), and a press elsewhere closes it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setTrayOpen(false);
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest?.("[data-party-react]") || t?.closest?.("[data-aura-context-menu]")) return;
      setTrayOpen(false);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown, true);
    };
  }, [trayOpen]);
  // The chrome hid (or reactions went away): the tray goes with it.
  useEffect(() => {
    if (!chromeShown || !canReact) setTrayOpen(false);
  }, [chromeShown, canReact]);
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
  const total = w.members.length;
  // What is wrong with whom, for the notice icon: everyone but us, hidden
  // behind the "+N" chip or not. Buffering first, then off the party's title.
  const notices: Notice[] = [];
  for (const m of w.members) {
    if (m.id === w.selfId) continue;
    const stat = w.memberStats[m.id];
    if (memberIsBuffering(stat)) {
      notices.push({ id: m.id, name: m.name, kind: "buffering", detail: bufferDetail(stat) });
    }
  }
  if (w.roomVideoKey != null) {
    for (const m of w.members) {
      if (m.id === w.selfId || onTitle(m.videoKey)) continue;
      notices.push(m.videoKey == null
        ? { id: m.id, name: m.name, kind: "away", detail: "Hasn't opened the stream" }
        : { id: m.id, name: m.name, kind: "away", detail: "On another title" });
    }
  }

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
      {/* The pill and, to its left, the notice icon: one positioned row, so the
          icon steps aside with the pill (aura-party-pill) for the Episodes
          drawer and the Stats OSD. */}
      <div
        // One above the emoji tray and the track offer, so the notice list
        // opens over them.
        className="aura-party-pill fixed right-4 z-[10001] flex items-center gap-2"
        style={{
          top: isFullscreen ? 60 : 96,
          opacity: pillVisible ? 1 : 0,
          pointerEvents: pillVisible ? "auto" : "none",
          transition: "opacity 320ms ease",
        }}
      >
        {notices.length > 0 && <PartyNotice notices={notices} open={pillVisible} />}
        <button
          type="button"
          data-party-anchor
          data-party-pill
          onClick={openPanel}
          title={needsAttention ? "Stream selected: open to watch" : "Watch Party: open"}
          className={[
            // Over the mpv video: the player material (no backdrop pass).
            "aura-glass-player flex items-center gap-1.5 px-2.5 h-9 rounded-full",
            needsAttention ? "aura-party-attention" : "",
          ].join(" ")}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-ln-accent" aria-hidden>
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" />
            <path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
          </svg>
          {/* Five avatars side by side, each whole (an overlap hid all but a
              sliver of the middle ones), then a "+N" chip for the rest. A
              picture shows the member's state as a thin ring instead of a tint. */}
          <div className="flex items-center gap-2">
            {w.members.slice(0, 5).map((m) => {
              const isLeader = m.id === w.leaderId;
              const buffering = memberIsBuffering(w.memberStats[m.id]);
              const on = onTitle(m.videoKey);
              return (
                <PartyAvatar
                  key={m.id}
                  member={m}
                  images={w.memberImages}
                  title={`${m.name}${m.id === w.selfId ? " (you)" : ""}${isLeader ? " · host" : ""}${!w.roomVideoKey || on ? "" : " · different title"}${buffering ? " · buffering" : ""}`}
                  // Another member's picture grows on hover (over the video: the player material).
                  // Not while the pill is faded: the card is portalled, so it
                  // would stay up under a pointer that never moved.
                  preview={m.id === w.selfId || !pillVisible ? undefined : {
                    glass: "player",
                    caption: `${m.name}${isLeader ? " · host" : ""}${buffering ? " · buffering" : ""}`,
                  }}
                  className="relative w-[28px] h-[28px] rounded-full flex items-center justify-center text-[11.5px] font-semibold uppercase"
                  initialsClassName={on ? "bg-emerald-500/40 text-emerald-50"
                    : w.roomVideoKey ? "bg-amber-500/40 text-amber-50" : "bg-white/20 text-white/90"}
                  pictureClassName={on ? PICTURE_RING_ON : w.roomVideoKey ? PICTURE_RING_OFF : PICTURE_RING_IDLE}
                >
                  {buffering && (
                    // A still amber ring: buffering, so the host can pause if they like.
                    <span aria-hidden className="aura-party-buffering absolute inset-[-3px] rounded-full pointer-events-none" />
                  )}
                  {isLeader && (
                    <span
                      aria-hidden
                      className="absolute -top-2.5 left-1/2 -translate-x-1/2 text-[10px] leading-none text-amber-300
                                 [text-shadow:_0_1px_2px_rgba(0,0,0,0.9)]"
                    >
                      ♛
                    </span>
                  )}
                </PartyAvatar>
              );
            })}
            {total > 5 && (
              <span
                title={w.members.slice(5).map((m) => m.name).join(", ")}
                className="h-[28px] min-w-[28px] px-1.5 rounded-full flex items-center justify-center bg-white/10
                           text-white/80 text-[11.5px] font-semibold tabular-nums"
              >
                +{total - 5}
              </span>
            )}
          </div>
        </button>
      </div>

      {/* Match the host's tracks: under the pill, only while this member's
          audio or subtitles differ from the host's (and they have the host's
          language). One click picks them; the X hides this offer until the
          host changes tracks. Steps aside with the pill (aura-party-pill). */}
      {/* Reactions: a button under the pill opens the emoji tray to its left;
          what anyone sends floats up over the right of the frame. */}
      {canReact && (
        <>
          <ReactionLayer bottom={isFullscreen ? 120 : 150} />
          <div
            data-party-react
            className="aura-party-pill fixed right-4 z-[10000] flex flex-row-reverse items-center gap-2"
            style={{
              top: (isFullscreen ? 60 : 96) + 44,
              opacity: pillVisible ? 1 : 0,
              pointerEvents: pillVisible ? "auto" : "none",
              transition: "opacity 320ms ease",
            }}
          >
            <button
              type="button"
              onClick={() => setTrayOpen((v) => !v)}
              aria-expanded={trayOpen}
              aria-label="React"
              title="React"
              className="aura-glass-player w-9 h-9 rounded-full flex items-center justify-center text-white/85 hover:text-white"
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                   strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <circle cx="12" cy="12" r="9" /><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0" />
                <path d="M9 9.5h.01M15 9.5h.01" strokeWidth="2.6" />
              </svg>
            </button>
            {trayOpen && (
              <div className="aura-glass-player rounded-full px-1 h-11 flex items-center">
                <ReactionTray />
              </div>
            )}
          </div>
        </>
      )}

      {trackOffer && !needsAttention && (
        <div
          className="aura-glass-player aura-party-pill fixed right-4 z-[10000] flex items-center gap-2 pl-3 pr-1.5 h-9 rounded-full"
          style={{
            // Under the emoji row with a gap even while its tray is open (the
            // tray is 44 px tall, the button 36).
            top: (isFullscreen ? 60 : 96) + (canReact ? 96 : 44),
            opacity: pillVisible ? 1 : 0,
            pointerEvents: pillVisible ? "auto" : "none",
            transition: "opacity 320ms ease",
          }}
        >
          <span className={`text-white/85 text-[12px] whitespace-nowrap max-w-[18rem] truncate ${TEXT_SHADOW}`}>
            {trackOffer.label}
          </span>
          <button
            type="button"
            onClick={() => trackOffer.apply()}
            className="aura-glass-flat is-primary h-7 px-2.5 rounded-full text-[12px] font-semibold whitespace-nowrap"
          >
            Match
          </button>
          <button
            type="button"
            onClick={dismissTrackMatch}
            aria-label="Keep my tracks"
            title="Keep my tracks"
            className="w-7 h-7 rounded-full flex items-center justify-center text-white/65 hover:text-white"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"
                 strokeLinecap="round" aria-hidden><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>
      )}

      {/* The waiting room: what a held party stream shows (host and synced
          members), with the host's Start and the countdown. */}
      <PartyWaitingRoom onStart={onStart} aside={dialogOpen} loading={loading} volume={volume} target={target} />

    </>
  );
}

const PICTURE_RING_ON = "shadow-[0_0_0_1.5px_rgb(52_211_153_/_0.9)]";
const PICTURE_RING_OFF = "shadow-[0_0_0_1.5px_rgb(251_191_36_/_0.9)]";
const PICTURE_RING_IDLE = "shadow-[0_0_0_1.5px_rgb(255_255_255_/_0.35)]";

interface Notice { id: string; name: string; kind: "buffering" | "away"; detail: string }

/** When the last fresh buffering mark (not ours) runs out, or null. */
function bufferingEndsAt(stats: Record<string, MemberStat>, selfId: string | null): number | null {
  let end: number | null = null;
  for (const [id, st] of Object.entries(stats)) {
    if (id === selfId || !memberIsBuffering(st)) continue;
    const at = st.ts + STALL_FRESH_MS;
    if (end == null || at > end) end = at;
  }
  return end;
}

function bufferDetail(st: MemberStat | undefined): string {
  if (st && typeof st.seconds === "number" && st.seconds > 0) return `Buffering, ${Math.floor(st.seconds)} s ready`;
  if (st && typeof st.pct === "number" && st.pct > 0) return `Buffering, ${Math.round(st.pct)}%`;
  return "Buffering";
}

/** The notice icon left of the pill: shown while anyone in the party has a
 *  problem; its list opens on hover or keyboard focus (and on a click, for
 *  touch). Over the video, so the player material. */
function PartyNotice({ notices, open }: { notices: Notice[]; open: boolean }) {
  const [shown, setShown] = useState(false);
  const pinned = useRef(false);
  // The chrome hid: the list goes with it.
  useEffect(() => {
    if (!open) { pinned.current = false; setShown(false); }
  }, [open]);
  const buffering = notices.some((n) => n.kind === "buffering");
  const label = notices.length === 1 ? `${notices[0].name}: ${notices[0].detail}` : `${notices.length} party notices`;
  return (
    <div
      className="relative"
      onPointerEnter={() => setShown(true)}
      onPointerLeave={() => { if (!pinned.current) setShown(false); }}
      onFocus={() => setShown(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) { pinned.current = false; setShown(false); }
      }}
    >
      <button
        type="button"
        aria-label={label}
        aria-expanded={shown}
        onClick={() => { pinned.current = !pinned.current; setShown(pinned.current); }}
        className={`aura-glass-player relative w-9 h-9 rounded-full flex items-center justify-center ${
          buffering ? "text-amber-300" : "text-white/80"}`}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
             strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
          <path d="M12 9v4M12 17h.01" />
        </svg>
        {notices.length > 1 && (
          <span aria-hidden className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-amber-400
                                      text-black/85 text-[10px] font-bold leading-4 text-center tabular-nums">
            {notices.length}
          </span>
        )}
      </button>
      {shown && (
        <div
          role="status"
          className="aura-glass-player absolute right-0 top-full mt-2 w-[15rem] rounded-2xl px-3 py-2.5"
        >
          <ul className="space-y-1.5">
            {notices.slice(0, 8).map((n) => (
              <li key={`${n.kind}:${n.id}`} className="flex items-center gap-2 min-w-0">
                <span aria-hidden className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                  n.kind === "buffering" ? "bg-amber-300" : "bg-white/45"}`} />
                <span className={`text-[12.5px] text-white/90 font-medium truncate ${TEXT_SHADOW}`}>{n.name}</span>
                <span className={`ml-auto text-[12px] text-white/65 whitespace-nowrap ${TEXT_SHADOW}`}>{n.detail}</span>
              </li>
            ))}
          </ul>
          {notices.length > 8 && (
            <p className="mt-1.5 text-[11.5px] text-white/60">and {notices.length - 8} more</p>
          )}
        </div>
      )}
    </div>
  );
}

// Memoized: App renders it on every playback tick, and its props rarely change.
export default memo(PlayerPartyHud);
