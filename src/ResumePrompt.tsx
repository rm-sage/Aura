// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect } from "react";

// ---------------------------------------------------------------------------
// ResumePrompt — small modal shown right before a stream loads when the
// library carries a non-trivial timeOffset for the target. Three exit
// paths now:
//   • Resume from saved position (button)
//   • Start over from the beginning (button)
//   • Cancel — dismiss without playing (Esc OR click outside the panel)
//
// The Enter / Esc keyboard shortcuts for Resume / Start-over have been
// removed; both keys would routinely fire as a side effect of typing
// elsewhere on the page right before a click landed, leading to silent
// "wrong choice" outcomes. Cancel is the only key-bound action now, and
// it just dismisses the prompt — no playback ensues.
// ---------------------------------------------------------------------------

export interface PendingResume {
  /** Saved offset in seconds (always > 0 when this prompt is shown). */
  resumeSeconds: number;
  /** Stream duration in seconds, when known. Renders the "X% in" hint. */
  durationSeconds?: number | null;
  /** Title to display so the user knows which stream they're resuming. */
  title: string;
  /** Optional episode tag (S01E05) shown next to the title. */
  episodeTag?: string | null;
  /** Called when the user picks Resume. */
  onResume: () => void;
  /** Called when the user picks Start over. */
  onStartOver: () => void;
  /** Called when the user dismisses the prompt (Esc / click outside).
   *  Caller is expected to abort the in-progress play flow — no stream
   *  is started in this branch. */
  onCancel: () => void;
}

function formatTime(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

export default function ResumePrompt({ pending }: { pending: PendingResume | null }) {
  // Esc → cancel (dismiss without starting playback). Enter no longer
  // bound — accidental Enter from typing-elsewhere would silently auto-
  // resume otherwise. Both buttons remain click-only for the
  // resume/start-over choice.
  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        pending.onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [pending]);

  if (!pending) return null;

  const pct = pending.durationSeconds && pending.durationSeconds > 0
    ? Math.min(100, Math.max(0, (pending.resumeSeconds / pending.durationSeconds) * 100))
    : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="resume-prompt-title"
      // Backdrop click → cancel. We compare e.target to e.currentTarget
      // so a click inside the panel doesn't propagate as "outside" by
      // accident.
      onClick={(e) => { if (e.target === e.currentTarget) pending.onCancel(); }}
      // z-[10550]: this prompt BLOCKS a play the user has already asked for,
      // so nothing that is merely on screen may cover it. At its old z-[1500]
      // every in-player surface won - PlayerOverlay (9999), NextUpCta (10001),
      // the EOS Spotlight (10300), the episode drawer (10400) - and the
      // concrete failure was pressing Skip to canon on an episode with a saved
      // position: the prompt rendered underneath the player and neither Resume
      // nor Start over could be clicked, with no way forward except Esc.
      // Above the stream-broken recovery modal (10500) too, because a break
      // detected on the OUTGOING stream must not swallow the decision that
      // starts the incoming one. Below PlaybackEngineGate (10600), which is a
      // genuine "you cannot play anything yet" wall.
      className="fixed inset-0 z-[10550] flex items-center justify-center"
    >
      {/* The dim + blur is a SIBLING layer, not the wrapper: a backdrop-filter
          (or a fading opacity) on an ancestor would blind the card's own glass.
          pointer-events-none keeps the wrapper the target of an outside click. */}
      <div
        aria-hidden
        className="absolute inset-0 pointer-events-none bg-black/70 backdrop-blur-md
                   animate-[fade-in_120ms_ease-out]"
      />
      <div className="relative aura-glass-player rounded-[20px] max-w-[420px] w-[92%] p-6 text-white
                      animate-[fade-in_120ms_ease-out]">
        <h2
          id="resume-prompt-title"
          className="text-[16px] font-semibold tracking-tight mb-1"
        >
          Resume where you left off?
        </h2>
        <p className="text-white/70 text-[13px] leading-relaxed mb-4">
          <span className="text-white/95">{pending.title}</span>
          {pending.episodeTag && (
            <span className="text-white/60 font-mono text-[12px] ml-2">
              {pending.episodeTag}
            </span>
          )}
        </p>

        <div className="rounded-xl border border-white/12 bg-white/[0.03] p-3 mb-4">
          <p className="text-white/60 text-[10.5px] font-mono uppercase tracking-[0.2em] mb-1.5">
            Saved Position
          </p>
          <div className="flex items-baseline gap-3">
            <span className="text-white text-[20px] font-mono tabular-nums">
              {formatTime(pending.resumeSeconds)}
            </span>
            {pending.durationSeconds && (
              <span className="text-white/60 text-[11.5px] tabular-nums">
                / {formatTime(pending.durationSeconds)}
                {pct != null && ` · ${pct.toFixed(0)}% in`}
              </span>
            )}
          </div>
          {pct != null && (
            <div className="mt-2 h-1 rounded-full bg-white/8 overflow-hidden">
              <div
                className="h-full bg-ln-accent"
                style={{ width: `${pct}%` }}
              />
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={pending.onStartOver}
            className="aura-glass-flat px-4 py-2 rounded-lg text-[13px] font-medium tracking-wide
                       text-white/85 hover:text-white"
          >
            Start over
          </button>
          <button
            type="button"
            onClick={pending.onResume}
            className="aura-glass-flat is-primary px-4 py-2 rounded-lg text-[13px] font-medium tracking-wide"
          >
            Resume from {formatTime(pending.resumeSeconds)}
          </button>
        </div>
        <p className="text-white/60 text-[11px] mt-3 text-center">
          Esc or click outside to cancel
        </p>
      </div>
    </div>
  );
}
