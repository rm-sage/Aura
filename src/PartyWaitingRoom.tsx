// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The Watch Party waiting room: while the host holds a new party stream (the
// store's `staging`), the held player shows this instead of a paused frame.
// The title's art, blurred and dimmed under letterbox bars, every member with
// how much of the stream they have buffered (or that they are still joining),
// and the reaction tray to pass the time. The host starts it: at once, or,
// with a relay that has it, through a synced film-leader countdown (5 to 1)
// with 808 hits at the player's volume, while the art dims to black; the black
// then fades up onto the held first frame just before playback starts, so
// nothing of the film's opening is hidden (partyCountdownTimeline.ts).
//
// It is a VIEW of the existing hold, not a state of its own: it shows exactly
// while the hold does (staging, and this player is on the party's stream or
// is the host's), and goes with it (a start, the stream cleared, the host
// leaving, a disconnect).
//
// Layers: both sit UNDER PlayerOverlay (backdrop z 9997, stage 9998, against
// its 9999), so every player menu, panel and dialog opens OVER the room and
// stays usable. PlayerOverlay drops its click-to-pause layer while the room is
// up (`partyCover`), which is what lets the stage's panel take the pointer
// from underneath it. No backdrop-filter anywhere (over the video it samples
// nothing): the art's blur is a plain `filter` on one image, drawn once.
// Motion is transform and opacity only, on one-off animations; nothing loops
// but the countdown's sweep, which runs five turns and stops.

import { memo, useEffect, useMemo, useState } from "react";
import { useWatchTogether } from "./watchTogether/useWatchTogether";
import { PartyAvatar } from "./PartyAvatar";
import { memberIsBuffering, cancelPartyCountdown, hasRelayCap, PARTY_COUNTDOWN_MS } from "./watchTogether/store";
import type { MemberStat } from "./watchTogether/types";
import { peekRichestCachedDetailById } from "./metaCache";
import { shrinkPoster, sizedLogo } from "./posterSize";
import { playPartyCountdown } from "./partyCountdownSound";
import { ReactionTray } from "./PartyReactions";
import { BufferingGlyph } from "./WatchTogetherPanel";

export interface WaitingRoomTarget {
  id: string;
  series_id?: string;
  name: string;
  episode?: string;
  episode_title?: string;
  logo?: string | null;
}

/** Is the waiting room up for this party state? Exported so the player can
 *  keep its own loading art from drawing under it. */
export function waitingRoomShown(w: {
  status: string; staging: boolean; inSync: boolean; amStaging: boolean; preparingStage: boolean; isLeader: boolean;
  hostAway: boolean;
}): boolean {
  // A member whose host stepped away has their own controls back (the toast
  // says so): the room steps aside rather than cover a stream they may play.
  return w.status === "connected"
    && ((w.staging && (w.amStaging || (w.inSync && !w.hostAway))) || (w.preparingStage && w.isLeader));
}

interface Props {
  /** The host's start: with the countdown, or at once (`false`). */
  onStart: (countdown: boolean) => void;
  /** A player dialog (stream lost, Switch source) is up: the card steps aside
   *  so it never covers one. The backdrop stays (it sits under them). */
  aside: boolean;
  /** This player has no frame yet (or is buffering). */
  loading: boolean;
  /** Player volume, 0 to 150 (0 is muted): the countdown's sound follows it. */
  volume: number;
  target: WaitingRoomTarget | null;
}

/** The last stretch in which the host can still call the countdown off: it
 *  closes before "1" (and its big hit), with time for the cancel to reach
 *  every client before its own start. */
const CANCEL_UNTIL_MS = 1600;
/** Buffered this far ahead, a member is ready: the ring is full. */
const READY_SECONDS = 30;
/** A readout older than this is a member who went quiet: shown as loading. */
const STAT_FRESH_MS = 12_000;

/** The ring's radius in the 44 x 44 box round a 40 px avatar. */
const RING_R = 21;
const RING_C = 2 * Math.PI * RING_R;

type MemberState =
  | { kind: "joining" }
  | { kind: "loading" }
  | { kind: "buffering"; pct: number | null }
  | { kind: "buffered"; seconds: number };

/** What a member's cell says: not on the stream yet (joining), on it with no
 *  readout yet (loading), stalled (buffering, with mpv's fill percent), or
 *  playing-ready with so many seconds buffered ahead. */
function memberState(onStream: boolean, stat: MemberStat | undefined): MemberState {
  if (!onStream) return { kind: "joining" };
  if (memberIsBuffering(stat)) return { kind: "buffering", pct: stat?.pct ?? null };
  if (!stat || stat.seconds == null || Date.now() - stat.ts > STAT_FRESH_MS) return { kind: "loading" };
  return { kind: "buffered", seconds: stat.seconds };
}
function ringFill(st: MemberState): number {
  switch (st.kind) {
    case "joining": case "loading": return 0;
    case "buffering": return st.pct == null ? 0 : Math.max(0, Math.min(1, st.pct / 100));
    case "buffered": return Math.max(0, Math.min(1, st.seconds / READY_SECONDS));
  }
}
function stateLabel(st: MemberState): string {
  switch (st.kind) {
    case "joining": return "Joining";
    case "loading": return "Loading";
    case "buffering": return st.pct == null ? "Buffering" : `Buffering ${Math.round(st.pct)}%`;
    case "buffered": return st.seconds >= READY_SECONDS ? "Ready" : `${Math.floor(st.seconds)} s buffered`;
  }
}

function PartyWaitingRoom({ onStart, aside, loading, volume, target }: Props) {
  const w = useWatchTogether();
  const holding = waitingRoomShown(w);
  // HOST: the new stream is still loading; the room has not been told yet.
  const preparing = w.isLeader && !w.staging;
  const at = holding && w.staging ? w.countdownAt : null;

  // Past the countdown's end the room is gone even before the start frame
  // lands (a relay hop for a member): nothing may sit over the opening.
  const [endedAt, setEndedAt] = useState<number | null>(null);
  useEffect(() => {
    if (at == null) return;
    const t = setTimeout(() => setEndedAt(at), Math.max(0, at - performance.now()));
    return () => clearTimeout(t);
  }, [at]);
  // The countdown's place in its timeline when it (re)mounts: a member who
  // joins mid-countdown sees the rest of it, in step. Negative (a wait) when
  // the relay gave more lead than this client's countdown runs: the timeline
  // still ends on the start.
  const elapsed = useMemo(
    () => (at == null ? 0 : Math.min(PARTY_COUNTDOWN_MS, performance.now() - (at - PARTY_COUNTDOWN_MS))),
    [at],
  );
  // The host may call it off until its last stretch (then it is too late to
  // be sure every client hears the cancel before its own start).
  const [canCancel, setCanCancel] = useState(false);
  useEffect(() => {
    if (at == null) { setCanCancel(false); return; }
    const left = at - CANCEL_UNTIL_MS - performance.now();
    setCanCancel(left > 0);
    if (left <= 0) return;
    const t = setTimeout(() => setCanCancel(false), left);
    return () => clearTimeout(t);
  }, [at]);
  // Sound: once per countdown, scheduled on the relay's moment.
  const volRef = useLatest(volume);
  useEffect(() => {
    if (at == null) return;
    const stop = playPartyCountdown(at, volRef.current);
    // Called off before the start: silence it. At the start itself `at` goes
    // null too, and the big hit rings out (the sound closes itself after it).
    return () => { if (performance.now() < at - 50) stop(); };
  }, [at]); // eslint-disable-line react-hooks/exhaustive-deps

  const art = useMemo(() => {
    if (!target) return null;
    const d = peekRichestCachedDetailById(target.series_id ?? target.id);
    const raw = d?.background ?? null;
    // Blurred to a wash, so a small copy is plenty.
    return raw ? shrinkPoster(raw, 960) ?? null : null;
  }, [target?.id, target?.series_id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!holding || (at != null && endedAt === at)) return null;

  const counting = at != null;
  const onTitle = (vk: string | null) => w.roomVideoKey != null && vk === w.roomVideoKey;
  const here = w.members.filter((m) => onTitle(m.videoKey)).length;
  const total = w.members.length;
  const shown = w.members.slice(0, 10);
  const logo = sizedLogo(target?.logo ?? null, 520);
  const sub = [target?.episode, target?.episode_title].filter(Boolean).join(" · ");
  const canCount = hasRelayCap("countdown");
  const timeline = { ["--wr-delay" as string]: `${-elapsed}ms` };

  return (
    <>
      <div aria-hidden className={`aura-wr-backdrop${counting ? " is-counting" : ""}`} style={timeline}>
        {art && <img className="aura-wr-art" src={art} alt="" draggable={false} />}
        <div className="aura-wr-shade" />
        <div className="aura-wr-bar is-top" />
        <div className="aura-wr-bar is-bottom" />
      </div>

      <div className={`aura-wr-stage${aside ? " is-aside" : ""}`} style={timeline} role="status" aria-live="polite">
        {counting ? (
          <div className="aura-wr-leader" aria-label="Starting">
            <span className="aura-wr-leader-ring" />
            <span className="aura-wr-leader-ring is-inner" />
            <span className="aura-wr-leader-cross is-h" />
            <span className="aura-wr-leader-cross is-v" />
            <span className="aura-wr-leader-sweep" />
            <span className="aura-wr-num is-5">5</span>
            <span className="aura-wr-num is-4">4</span>
            <span className="aura-wr-num is-3">3</span>
            <span className="aura-wr-num is-2">2</span>
            <span className="aura-wr-num is-1">1</span>
            {w.amStaging && canCancel && (
              <button type="button" className="aura-wr-cancel aura-glass-player" onClick={cancelPartyCountdown}>
                Cancel
              </button>
            )}
          </div>
        ) : (
          <div className="aura-wr-card">
            <p className="aura-wr-eyebrow">Watch Party · Waiting room</p>
            {logo ? (
              <img className="aura-wr-logo" src={logo} alt={target?.name ?? ""} draggable={false} />
            ) : (
              <p className="aura-wr-title">{target?.name ?? w.roomTitle ?? ""}</p>
            )}
            {sub && <p className="aura-wr-sub">{sub}</p>}

            <div className="aura-glass-player aura-wr-panel">
              {/* Until the new stream is held, "here" would count the last one. */}
              {!preparing && (
                <p className="aura-wr-count">
                  <span className="tabular-nums">{here} of {total}</span> here
                </p>
              )}
              <ul className="aura-wr-members">
                {shown.map((m) => {
                  const isHost = m.id === w.leaderId;
                  // Until the new stream is held, every readout is the last one's.
                  const st = preparing ? { kind: "loading" } as const : memberState(onTitle(m.videoKey), w.memberStats[m.id]);
                  const fill = ringFill(st);
                  const ready = st.kind === "buffered" && st.seconds >= READY_SECONDS;
                  const label = stateLabel(st);
                  return (
                    <li
                      key={m.id}
                      className={`aura-wr-member is-${st.kind}${ready ? " is-ready" : ""}`}
                      title={st.kind === "buffered" ? `${m.name}: ${Math.floor(st.seconds)} s buffered` : `${m.name}: ${label}`}
                    >
                      <PartyAvatar
                        member={m}
                        images={w.memberImages}
                        className="aura-wr-avatar"
                        // Another member's picture grows on hover.
                        preview={m.id === w.selfId ? undefined : { glass: "player", caption: m.name }}
                      >
                        <svg aria-hidden className="aura-wr-ring" viewBox="0 0 44 44">
                          <circle className="aura-wr-ring-track" cx="22" cy="22" r={RING_R} />
                          <circle
                            className="aura-wr-ring-fill"
                            cx="22" cy="22" r={RING_R}
                            strokeDasharray={RING_C}
                            strokeDashoffset={RING_C * (1 - fill)}
                          />
                        </svg>
                        {isHost && <span aria-hidden className="aura-wr-crown">♛</span>}
                      </PartyAvatar>
                      <span className="aura-wr-name">{m.name}{m.id === w.selfId ? " (you)" : ""}</span>
                      <span className="aura-wr-state">
                        {st.kind === "buffering" && <BufferingGlyph size={10} />}
                        {label}
                      </span>
                    </li>
                  );
                })}
                {total > shown.length && <li className="aura-wr-more">+{total - shown.length}</li>}
              </ul>

              {hasRelayCap("react") && <ReactionTray className="aura-wr-tray" />}

              {loading && !preparing && <p className="aura-wr-wait">Your stream is loading…</p>}
              {w.amStaging ? (
                <div className="aura-wr-actions">
                  {canCount && (
                    <button type="button" onClick={() => onStart(true)} className="aura-wr-start">
                      Start the countdown
                    </button>
                  )}
                  {/* Binging a series: skip the show and start at once. */}
                  <button
                    type="button"
                    onClick={() => onStart(false)}
                    className={canCount ? "aura-glass-flat aura-wr-start-now" : "aura-wr-start"}
                  >
                    Start now
                  </button>
                </div>
              ) : preparing ? (
                <p className="aura-wr-wait">Getting the stream ready for the party.</p>
              ) : (
                <p className="aura-wr-wait">
                  {w.hostAway ? "The host is away. The party waits for them." : "The host starts when everyone is here."}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
}

/** The latest value, for an effect that must not re-run when it changes. */
function useLatest<T>(v: T) {
  const [ref] = useState(() => ({ current: v }));
  ref.current = v;
  return ref;
}

export default memo(PartyWaitingRoom);
