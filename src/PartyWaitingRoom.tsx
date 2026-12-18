// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The Watch Party waiting room: while the host holds a new party stream (the
// store's `staging`), the held player shows this instead of a paused frame.
// The title's art, blurred and dimmed under letterbox bars, who is here and
// who is still joining (and who is buffering), and the reaction tray to pass
// the time. The host starts it; with a relay that has it, that runs a synced
// film-leader countdown (3, 2, 1) with a quiet sound, and the backdrop clears
// during the last beat, so the held first frame is on screen, uncovered, the
// moment playback starts: nothing of the film's opening is hidden.
//
// It is a VIEW of the existing hold, not a state of its own: it shows exactly
// while the hold does (staging, and this player is on the party's stream or
// is the host's), and goes with it (a start, the stream cleared, the host
// leaving, a disconnect).
//
// Layers: the backdrop sits UNDER PlayerOverlay (z 9998 against its 9999), so
// the player's own chrome (back, volume, fullscreen) stays usable over it;
// the stage (title, members, Start, reactions) is at the party HUD's 10000,
// click-through but for its panel. No backdrop-filter anywhere (over the
// video it samples nothing): the art's blur is a plain `filter` on one image,
// drawn once. Motion is transform and opacity only, on one-off animations;
// nothing loops but the countdown's sweep, which runs three turns and stops.

import { memo, useEffect, useMemo, useState } from "react";
import { useWatchTogether } from "./watchTogether/useWatchTogether";
import { memberIsBuffering, cancelPartyCountdown, hasRelayCap, PARTY_COUNTDOWN_MS } from "./watchTogether/store";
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
  onStart: () => void;
  /** A player dialog (stream lost, Switch source) is up: the card steps aside
   *  so it never covers one. The backdrop stays (it sits under them). */
  aside: boolean;
  /** This player has no frame yet (or is buffering). */
  loading: boolean;
  /** Player volume, 0 to 150 (0 is muted): the countdown's sound follows it. */
  volume: number;
  target: WaitingRoomTarget | null;
}

/** The last stretch in which the host can still call the countdown off. */
const CANCEL_UNTIL_MS = 1200;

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
  // joins mid-countdown sees the rest of it, in step.
  const delay = useMemo(
    () => (at == null ? 0 : Math.min(PARTY_COUNTDOWN_MS, Math.max(0, performance.now() - (at - PARTY_COUNTDOWN_MS)))),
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
    // null too, and the chord rings out (the sound closes itself after it).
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
  const timeline = { ["--wr-delay" as string]: `${-delay}ms` };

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
                  const ready = onTitle(m.videoKey);
                  const buffering = memberIsBuffering(w.memberStats[m.id]);
                  return (
                    <li key={m.id} className={`aura-wr-member${ready ? " is-here" : ""}`}>
                      <span className="aura-wr-avatar">
                        {Array.from(m.name || "?").slice(0, 2).join("")}
                        {isHost && <span aria-hidden className="aura-wr-crown">♛</span>}
                      </span>
                      <span className="aura-wr-name">{m.name}{m.id === w.selfId ? " (you)" : ""}</span>
                      <span className={`aura-wr-state${buffering ? " is-buffering" : ""}`}>
                        {buffering ? <><BufferingGlyph size={10} /> Buffering</>
                          : ready ? "Here" : "Joining"}
                      </span>
                    </li>
                  );
                })}
                {total > shown.length && <li className="aura-wr-more">+{total - shown.length}</li>}
              </ul>

              {hasRelayCap("react") && <ReactionTray className="aura-wr-tray" />}

              {loading && !preparing && <p className="aura-wr-wait">Your stream is loading…</p>}
              {w.amStaging ? (
                <button type="button" onClick={onStart} className="aura-wr-start">
                  {canCount ? "Start the countdown" : "Start now"}
                </button>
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
