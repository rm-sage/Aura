// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Watch Party reactions: a tray of eight emoji (ReactionTray) and the layer
// they float up on over the video (ReactionLayer). A reaction is not UI state
// (it is gone in under three seconds): the store hands them to listeners
// (`subscribeReactions`), the relay limits each member (6 a second with a
// burst of 15 on a current relay, 2 and 5 on the first one) and the store
// keeps the sender inside that, so a held key shows nothing the room will not
// see. Over the video: player material only, no backdrop pass.

import { memo, useEffect, useRef, useState } from "react";
import { PARTY_REACTIONS } from "./watchTogether/types";
import { sendReaction, subscribeReactions, type PartyReactionEvent } from "./watchTogether/store";

/** At most this many on screen; the oldest goes first. A whole party
 *  spamming at the relay's limit still stays a few dozen compositor layers. */
const MAX_FLOATING = 32;
/** Matches `aura-party-react-rise` in glass-player.css. */
const FLOAT_MS = 2800;

interface Floating { id: number; emoji: string; name: string; x: number; drift: number }

/** The floating reactions. Click-through: it never takes the pointer. */
export const ReactionLayer = memo(function ReactionLayer({ bottom }: { bottom: number }) {
  const [items, setItems] = useState<Floating[]>([]);
  const seq = useRef(0);
  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const off = subscribeReactions((e: PartyReactionEvent) => {
      const id = ++seq.current;
      // A lane on the right third of the frame, away from the subtitles.
      const x = 62 + ((id * 37) % 30);
      const drift = ((id * 53) % 41) - 20;
      setItems((list) => [...list.slice(-(MAX_FLOATING - 1)), { id, emoji: e.emoji, name: e.self ? "You" : e.name, x, drift }]);
      const t = setTimeout(() => {
        timers.delete(t);
        setItems((list) => list.filter((f) => f.id !== id));
      }, FLOAT_MS + 100);
      timers.add(t);
    });
    return () => {
      off();
      for (const t of timers) clearTimeout(t);
    };
  }, []);
  if (items.length === 0) return null;
  return (
    <div aria-hidden className="fixed inset-x-0 top-0 z-[10000] pointer-events-none overflow-hidden" style={{ bottom }}>
      {items.map((f) => (
        <div
          key={f.id}
          className="aura-party-react absolute bottom-0 flex flex-col items-center gap-1"
          style={{ left: `${f.x}%`, ["--react-drift" as string]: `${f.drift}px` }}
        >
          <span className="text-[34px] leading-none [text-shadow:_0_2px_4px_rgba(0,0,0,0.45)]">{f.emoji}</span>
          <span className="aura-glass-player rounded-full px-2 h-5 flex items-center text-[11px] font-medium text-white/90
                           max-w-[9rem] truncate">
            {f.name}
          </span>
        </div>
      ))}
    </div>
  );
});

/** The eight emoji, in a row. `onSent` lets a popover close after a pick. */
export function ReactionTray({ onSent, className = "" }: { onSent?: () => void; className?: string }) {
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    if (!refused) return;
    const t = setTimeout(() => setRefused(false), 600);
    return () => clearTimeout(t);
  }, [refused]);
  return (
    <div role="group" aria-label="React" className={`flex items-center gap-0.5 ${className}`}>
      {PARTY_REACTIONS.map((e) => (
        <button
          key={e}
          type="button"
          onClick={() => {
            if (sendReaction(e)) onSent?.();
            else setRefused(true);
          }}
          className={`aura-party-react-btn w-9 h-9 rounded-full flex items-center justify-center text-[20px] leading-none
                      ${refused ? "opacity-60" : ""}`}
        >
          {e}
        </button>
      ))}
    </div>
  );
}
