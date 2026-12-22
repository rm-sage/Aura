// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// PartyVotesOverlay — the "Vote to Watch" chrome. A right-edge stack of:
//   • active polls (poster + title + Yes/No + a depleting 60 s countdown ring),
//   • won polls (pinned, dismissable, click → the title's details page, with a
//     theme-accent color burst on arrival),
//   • a transient error toast (3-vote cap / duplicate).
// Mounted app-level beside PartyButton; renders nothing unless in a party with
// something to show. Navigation reuses the existing `aura:open-meta` event.
// ---------------------------------------------------------------------------

import { memo, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useLiveAnnouncer } from "./AppToast";
import { useWindowHidden } from "./windowVisibility";
import { useWatchTogether } from "./watchTogether/useWatchTogether";
import { shrinkPoster } from "./posterSize";
import { peekRichestCachedDetailById } from "./metaCache";
import {
  castVote, dismissWonVote, haveVoted, voteRemainingMs, voteTitle, voteToast, VOTE_TOTAL_MS,
} from "./watchTogether/store";
import type { VotePoll } from "./watchTogether/types";

function PartyVotesOverlay({ suppressed = false, inPlayer = false, atEnd = false }: {
  suppressed?: boolean; inPlayer?: boolean; atEnd?: boolean;
}) {
  const w = useWatchTogether();
  const { announce, regions } = useLiveAnnouncer();
  const [, tick] = useReducer((n: number) => n + 1, 0);

  // The relay expires polls lazily (only on the next message), so a quiet room
  // can leave a dead poll in the list — hide any whose deadline has passed.
  const activeLive = w.activeVotes.filter((v) => voteRemainingMs(v) > 0);

  // Drive the countdown rings — only while a poll is open AND visible (no idle
  // or while-hidden churn).
  const hasActive = activeLive.length > 0;
  const hidden = useWindowHidden();
  useEffect(() => {
    if (!hasActive || suppressed || hidden) return;
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  }, [hasActive, suppressed, hidden]);

  // Each poll and each winner is told once: a toast while the stack is hidden (a
  // poll needs everyone's vote, so one nobody hears of can only run out), read
  // out to a screen reader otherwise.
  const told = useRef(new Set<string>());
  const connected = w.status === "connected";
  const news = connected ? [...activeLive.map((v) => v.id), ...w.wonVotes.map((v) => `won:${v.id}`)].join(" ") : "";
  useEffect(() => {
    if (!connected) return;
    // Kept across a reconnect, which empties the list and fills it again.
    const before = told.current;
    told.current = new Set([...[...before].slice(-40), ...news.split(" ")]);
    for (const v of activeLive) {
      if (before.has(v.id) || haveVoted(v)) continue;
      const ask = `${v.proposedByName} wants to watch ${voteTitle(v)}`;
      if (!suppressed) announce(`${ask}: vote yes or no`);
      else {
        // The end screen covers the party button and the panel.
        const how = atEnd ? "close the end screen, then open the party panel to vote"
          : inPlayer ? "open the party panel to vote" : "close this page to vote";
        voteToast(`${ask}: ${how}`, { duration: 8000 });
      }
    }
    for (const v of w.wonVotes) {
      if (before.has(`won:${v.id}`)) continue;
      if (suppressed) voteToast(`The party agreed on ${voteTitle(v)}`, { tone: "success" });
      else announce(`The party agreed on ${voteTitle(v)}`);
    }
  }, [connected, news, announce]);
  // The winner's burst plays once, not on every return from a Detail page.
  const burst = useRef(new Set<string>());

  if (!connected) return <>{regions}</>;
  // Suppressed on detail pages / during playback so the stack never overlaps
  // the stream/episode selector or the player chrome.
  if (suppressed) return <>{regions}</>;
  if (activeLive.length === 0 && w.wonVotes.length === 0 && !w.voteError) return <>{regions}</>;

  return (
    <>
    {regions}
    <div
      // right-5 keeps the stack clear of the content scrollbar.
      className="fixed right-5 top-20 z-[10000] flex flex-col items-end gap-3 w-[300px] max-w-[85vw]
                 pointer-events-none"
    >
      {/* What needs an answer first: won cards stay until closed, and a tall
          stack of them pushed an open poll below the window's edge. */}
      {activeLive.map((v) => (
        <ActiveCard key={v.id} vote={v} memberCount={w.members.length} />
      ))}
      {w.voteError && (
        <div className="aura-glass-player aura-glass-tone-danger pointer-events-auto w-full rounded-xl
                        px-3 py-2 text-rose-100 text-[12px]">
          {w.voteError}
        </div>
      )}
      {w.wonVotes.map((v) => <WonCard key={v.id} vote={v} burst={burst.current} />)}
    </div>
    </>
  );
}

/** Image hosts a vote's own poster may come from. The address is chosen by
 *  another member, and loading it from a server of theirs would tell them
 *  everyone's IP address. */
const POSTER_HOSTS = new Set([
  "image.tmdb.org", "images.metahub.space", "artworks.thetvdb.com",
  "media.kitsu.app", "media.kitsu.io", "s4.anilist.co", "cdn.myanimelist.net",
]);

function votePoster(vote: VotePoll): string | null {
  const own = peekRichestCachedDetailById(vote.metaId)?.poster;
  if (own) return own;
  try {
    const u = new URL(vote.poster ?? "");
    if (u.protocol === "https:" && !u.port && POSTER_HOSTS.has(u.hostname)) return u.href;
  } catch { /* none, or not an address */ }
  const tt = /^tt\d+/.exec(vote.metaId)?.[0];
  return tt ? `https://images.metahub.space/poster/medium/${tt}/img` : null;
}

function Poster({ vote }: { vote: VotePoll }) {
  // Fixed for the card: it re-renders four times a second for the countdown.
  const src = useMemo(() => votePoster(vote), [vote.metaId, vote.poster]);
  return (
    <div className="w-10 h-[60px] flex-shrink-0 rounded-lg overflow-hidden bg-white/8 border border-white/10">
      {src
        ? <img src={shrinkPoster(src, 120) ?? src} alt="" className="w-full h-full object-cover" loading="lazy" decoding="async" />
        : <div className="w-full h-full flex items-center justify-center text-white/25 text-[18px]">🎬</div>}
    </div>
  );
}

function ActiveCard({ vote, memberCount }: { vote: VotePoll; memberCount: number }) {
  const remaining = voteRemainingMs(vote);
  const secs = Math.ceil(remaining / 1000);
  const frac = Math.max(0, Math.min(1, remaining / VOTE_TOTAL_MS));
  const voted = haveVoted(vote);
  const urgent = secs <= 10;

  // Countdown ring geometry (r=15 in a 36-box).
  const R = 15;
  const C = 2 * Math.PI * R;

  return (
    // Over the mpv video: the player material (no backdrop pass).
    <div className="aura-glass-player pointer-events-auto w-full rounded-2xl p-3 flex gap-3 items-start
                    aura-vote-won-pop">
      <Poster vote={vote} />
      <div className="flex-1 min-w-0">
        <p className="text-white/60 text-[9.5px] uppercase tracking-[0.12em] font-semibold">Vote to watch</p>
        <p className="text-white text-[13px] font-semibold leading-tight line-clamp-2 mt-0.5">{vote.title}</p>
        <p className="text-white/60 text-[11px] mt-0.5 truncate">
          {vote.proposedByName} · <span className="text-ln-accent/90 tabular-nums">{Math.min(vote.yes, memberCount)}/{memberCount}</span> yes
        </p>
        {!voted ? (
          <div className="flex gap-2 mt-2">
            <button
              type="button"
              onClick={() => castVote(vote.id, "yes")}
              className="aura-glass-flat aura-glass-press is-cta px-3 h-7 rounded-lg text-[12px] font-semibold
                         text-ln-accent-ink"
            >
              Yes
            </button>
            <button
              type="button"
              onClick={() => castVote(vote.id, "no")}
              className="aura-glass-flat aura-glass-press px-3 h-7 rounded-lg text-[12px] font-semibold
                         text-white/75 hover:text-white"
            >
              No
            </button>
          </div>
        ) : (
          <p className="text-ln-accent text-[11px] mt-2 font-medium">You voted · waiting…</p>
        )}
      </div>
      {/* Depleting countdown ring */}
      <div className="relative w-9 h-9 flex-shrink-0">
        <svg width="36" height="36" viewBox="0 0 36 36" className={urgent ? "text-amber-400" : "text-ln-accent"}>
          <circle cx="18" cy="18" r={R} fill="none" stroke="currentColor" strokeOpacity="0.15" strokeWidth="3" />
          <circle
            cx="18" cy="18" r={R} fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"
            strokeDasharray={C} strokeDashoffset={C * (1 - frac)}
            transform="rotate(-90 18 18)" style={{ transition: "stroke-dashoffset 250ms linear" }}
          />
        </svg>
        <span className="absolute inset-0 flex items-center justify-center text-white text-[11px] font-semibold tabular-nums">
          {secs}
        </span>
      </div>
    </div>
  );
}

function WonCard({ vote, burst }: { vote: VotePoll; burst: Set<string> }) {
  const [fresh] = useState(() => !burst.has(vote.id));
  useEffect(() => { burst.add(vote.id); }, [burst, vote.id]);
  const open = () =>
    window.dispatchEvent(new CustomEvent("aura:open-meta", {
      detail: { metaId: vote.metaId, mediaType: vote.mediaType ?? undefined },
    }));
  return (
    // The poll card's surface; the accent is on the label only. The hover lift
    // goes through the glass hook (this one card is clickable).
    <div
      className={`${fresh ? "aura-vote-won-pop" : ""} aura-glass-player pointer-events-auto relative w-full overflow-hidden
                 rounded-2xl cursor-pointer p-3 flex gap-3 items-start
                 hover:[--lg-lift:0.04] [transition:160ms_ease_--lg-lift]`}
      onClick={open}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        // The card's own keys only: Enter on the Dismiss button bubbles here.
        if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        open();
      }}
      title="Open details"
    >
      {fresh && <VoteBurst />}
      <Poster vote={vote} />
      <div className="flex-1 min-w-0">
        <p className="text-[color:var(--ln-accent-mark-text)] text-[9.5px] uppercase tracking-[0.12em] font-bold flex items-center gap-1">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
          </svg>
          Party agreed!
        </p>
        <p className="text-white text-[13px] font-semibold leading-tight line-clamp-2 mt-0.5">{vote.title}</p>
        <p className="text-white/55 text-[11px] mt-0.5">Tap to open details</p>
      </div>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); dismissWonVote(vote.id); }}
        aria-label="Dismiss"
        className="flex-shrink-0 w-6 h-6 rounded-lg flex items-center justify-center text-white/50
                   hover:text-white hover:bg-white/12 transition-colors text-[12px]"
      >
        ✕
      </button>
    </div>
  );
}

// Theme-accent color burst — a flash + radial particles, plays once on mount.
function VoteBurst() {
  const N = 14;
  return (
    <div className="aura-vote-burst" aria-hidden>
      <span className="flash" />
      {Array.from({ length: N }).map((_, i) => (
        <span key={i} className="p" style={{ "--a": `${(360 / N) * i}deg` } as React.CSSProperties} />
      ))}
    </div>
  );
}

// Memoized: App renders this host with no props (or only primitives / its own
// stable state) and re-renders on every playback-update tick. The host is
// driven by its own state and store subscriptions, so skipping those renders
// changes nothing on screen.
export default memo(PartyVotesOverlay);
