// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useRef, useState } from "react";
import { readPartyAnchor } from "./partyAnchor";
import { useLiveAnnouncer } from "./AppToast";

// ---------------------------------------------------------------------------
// PartyToast — a SEPARATE toast surface for Watch-Together activity (joins,
// leaves, leadership changes). Unlike AppToast (top-centre) these spawn from
// the party icon's side and stack downward, so party chatter reads as coming
// "from the party" rather than as a generic app notification.
//
// The anchor is whichever party affordance is currently on screen — the
// home/browse PartyButton (left) or the in-player presence cluster (right).
// Both carry `data-party-anchor`; exactly one is visible at a time. Toasts
// emerge horizontally OUT of that icon toward the screen interior (icon on the
// left half → slide in from the left; right half → from the right), which also
// keeps the right-side stack clear of the top-right PartyVotesOverlay column.
//
// Trigger from anywhere via `showPartyToast("…")`.
// ---------------------------------------------------------------------------

const EVENT = "aura:party-toast";
const MAX_VISIBLE = 4;
const DEFAULT_DURATION_MS = 4200;

export type PartyToastTone = "default" | "success" | "leader";

interface ShowOptions {
  duration?: number;
  tone?: PartyToastTone;
  /** Do not bring the in-player pill up for this one. */
  quiet?: boolean;
}

interface ToastEntry {
  id: number;
  message: string;
  tone: PartyToastTone;
  duration: number;
  quiet: boolean;
}

let nextId = 1;

/** Fire a party-activity toast from anywhere. Dropped silently if no host is
 *  mounted yet (only during the app shell's first render). */
export function showPartyToast(message: string, opts?: ShowOptions) {
  if (!message) return;
  window.dispatchEvent(
    new CustomEvent<ToastEntry>(EVENT, {
      detail: {
        id: nextId++,
        message,
        tone: opts?.tone ?? "default",
        quiet: opts?.quiet ?? false,
        duration: Math.max(800, opts?.duration ?? DEFAULT_DURATION_MS),
      },
    }),
  );
}

export default function PartyToastHost() {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const { announce, regions } = useLiveAnnouncer();
  const timers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    const onShow = (e: Event) => {
      const detail = (e as CustomEvent<ToastEntry>).detail;
      if (!detail) return;
      setToasts((prev) => {
        const next = [...prev, detail];
        return next.length > MAX_VISIBLE ? next.slice(next.length - MAX_VISIBLE) : next;
      });
      announce(detail.message);
      const t = window.setTimeout(() => {
        timers.current.delete(t);
        setToasts((prev) => prev.filter((x) => x.id !== detail.id));
      }, detail.duration);
      timers.current.add(t);
    };
    window.addEventListener(EVENT, onShow);
    const pending = timers.current;
    return () => {
      window.removeEventListener(EVENT, onShow);
      for (const t of pending) clearTimeout(t);
      pending.clear();
    };
  }, [announce]);

  if (toasts.length === 0) return <>{regions}</>;

  const anchor = readPartyAnchor();
  const positioning: { top: number; left?: number; right?: number } =
    anchor.side === "left"
      ? { top: anchor.top, left: anchor.left }
      : { top: anchor.top, right: anchor.right };
  // The open party panel hangs from the same icon: stack beside it, or a "joined"
  // toast covers the very roster it is about.
  const panel = document.querySelector("[data-party-panel]")?.getBoundingClientRect();
  if (panel && panel.width > 0) {
    if (anchor.side === "left" && window.innerWidth - panel.right > 240) positioning.left = panel.right + 12;
    else if (anchor.side === "right" && panel.left > 240) positioning.right = window.innerWidth - panel.left + 12;
  }

  return (
    <>
    {regions}
    <div
      className={[
        // Over the end screen (10300), under the stream-lost modal (10500).
        "fixed z-[10350] flex flex-col gap-2 pointer-events-none max-w-[78vw]",
        anchor.side === "left" ? "items-start" : "items-end",
      ].join(" ")}
      style={positioning}
    >
      {toasts.map((t) => (
        <PartyToastItem key={t.id} toast={t} side={anchor.side} />
      ))}
    </div>
    </>
  );
}

function PartyToastItem({ toast, side }: { toast: ToastEntry; side: "left" | "right" }) {
  // No persistent coloured hairline on a default or success toast (the same
  // call as AppToast): the accent / green ring read as a line of colour round
  // the edge for the whole dwell, and the neutral glass edge already defines
  // the shape. The colour lives only in the entry flash, in the THEME accent.
  // A host change keeps its faint amber hairline (the crown's colour, a
  // semantic tone like an error's red, src/styles/glass-settings.css).
  const leader = toast.tone === "leader";
  const toneRing = leader ? "aura-glass-tone-warning" : "";
  const flash = leader ? "aura-party-toast-flash-leader" : "aura-party-toast-flash";
  const glyph = leader ? "♛" : toast.tone === "success" ? "›" : "·";
  return (
    <div
      // Not a live region: the host announces through useLiveAnnouncer.
      // The tooltip tier of the shared glass: cheap, never refracted.
      className={`aura-float-glass aura-glass-tip ${toneRing} pointer-events-none flex items-center gap-2
                  px-3.5 py-2 rounded-xl text-white/90 text-[12.5px] tracking-wide leading-snug
                  max-w-[320px]`}
      style={{
        // The slide (opacity + transform) and the flash (box-shadow) run
        // side by side; the fill modes live IN the shorthand, so React never
        // resets them to "none".
        animation: `aura-party-toast-in-${side} 360ms cubic-bezier(0.22, 1, 0.36, 1) both, `
          + `${flash} 560ms cubic-bezier(0.22, 1, 0.36, 1) both`,
      }}
    >
      <span aria-hidden className="text-ln-accent/80 text-[13px] leading-none">{glyph}</span>
      {/* Wraps: the end of the line is often what to do about it. */}
      <span className="min-w-0 line-clamp-3 [overflow-wrap:anywhere]">{toast.message}</span>
    </div>
  );
}
