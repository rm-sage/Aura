// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FreshnessRing - the countdown ring beside the user's AniList / Simkl data
// (Detail rows, the hover card lines, Settings). It drains from `spanFrom`
// (the read, or the failure being retried) to the next scheduled check, the
// same two instants the tooltip's countdown uses; a click asks for a read now
// (checkListNow). Inside the 30 s manual gap a click does not read: the ring
// nudges and the tip's last line says when it can (it says so before the
// click too).
//
// Cost rules (styles/freshness-ring.css):
//   - No per-second repaint at rest: the drain is ONE `steps(44)` keyframe
//     animation, its duration the span and its negative delay the time already
//     spent, re-keyed when the span changes. It is NOT in the
//     `data-aura-scrolling` pause list: a paused animation resumes where it
//     stopped, so every scroll left the ring further behind the countdown
//     (2026-12-08). One 16 px repaint every ~6.8 s costs nothing.
//   - The tooltip ticks once a second only while it is open: `RingTip` owns the
//     interval and Tooltip mounts `content` only while open.
//   - The button's accessible name is rewritten in place every 5 s (an
//     attribute compare, no render), so screen-reader browse mode never reads
//     a countdown minutes old.
//
// States, from useListFreshness: busy (accent spinner), justRead (check mark,
// then the ring springs back full), failed (amber), else draining. Never read
// yet (readAt 0): full and still. Reduced motion: no spin, no spring.
//
// The ring does NOT register itself as a scheduler consumer: the surface that
// shows the list data does (useFreshnessConsumer), so a ring never arms checks
// on its own.
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useRef, useState, type AnimationEvent, type CSSProperties, type MouseEvent } from "react";
import Tooltip from "./Tooltip";
import { checkListNow, useListFreshness, type ListFreshness, type ListService } from "./listFreshness";
import { formatCheckCountdown, formatReadAgo, formatShortWait } from "./freshTime";
import { motionReduced } from "./reducedMotion";

const SERVICE_LABEL: Record<ListService, string> = {
  anilist: "AniList",
  simkl: "Simkl",
};

/** The three tip lines at `now` (also the button's accessible name). */
function tipLines(service: ListService, f: ListFreshness, now: number): [string, string, string] {
  const label = SERVICE_LABEL[service];
  const read = f.readAt > 0 ? `read ${formatReadAgo(now - f.readAt)}` : "not read yet";
  let next: string;
  if (f.busy) next = "Checking now";
  else if (f.failed) next = `Couldn't reach ${label}. Next try in ${formatCheckCountdown(f.nextAt - now)}`;
  else next = `Next check in ${formatCheckCountdown(f.nextAt - now)}`;
  const hint = !f.busy && f.manualAt > now
    ? `You can check again in ${formatShortWait(f.manualAt - now)}`
    : "Click to check now";
  return [`${label} · ${read}`, next, hint];
}

/** The button's accessible name: the tip's lines as one sentence. */
function ariaLabel(service: ListService, f: ListFreshness, now: number): string {
  const [head, next, hint] = tipLines(service, f, now);
  const lead = head.replace(" · ", ", ");
  const nextPart = f.busy || f.failed ? `. ${next}` : `, ${next.charAt(0).toLowerCase()}${next.slice(1)}`;
  return `${lead}${nextPart}. ${hint}`;
}

/** The open tooltip's body: ticks once a second while mounted (only while the
 *  tip is open). */
function RingTip({ service, f, nudged }: { service: ListService; f: ListFreshness; nudged: boolean }) {
  // The state is only a tick: the time is read at render, so a re-render from
  // the parent (the gate ending) already shows the current line and the
  // Tooltip measures the text it will keep.
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  const now = Date.now();
  const [head, next, hint] = tipLines(service, f, now);
  const dot = head.indexOf(" · ");
  return (
    <span className="aura-fresh-tip">
      <span className="aura-fresh-tip-h">{head.slice(0, dot)}</span>
      {head.slice(dot)}
      <br />
      <span className="aura-fresh-tip-n">{next}</span>
      <br />
      <span className={nudged ? "aura-fresh-tip-m is-nudged" : "aura-fresh-tip-m"}>{hint}</span>
    </span>
  );
}

/** How long a gated click stays lit (the tip line's warn tint; the shake
 *  itself is a 340 ms keyframe inside it). Long enough to be seen without the
 *  shake, under reduced motion. */
const NUDGE_HOLD_MS = 1600;

/** How often a mounted ring rewrites its accessible name in place (see the
 *  label below): a string compare, no React render, no repaint. */
const LABEL_REFRESH_MS = 5000;

export default function FreshnessRing(props: {
  service: ListService;
  size: "row" | "line";
  className?: string;
}) {
  const { service, size, className } = props;
  const f = useListFreshness(service);

  // The drain's timing, fixed per span: the render that sees a new span takes
  // "now" once, and the animation runs on from there with no further render.
  // That first delay is only a starting guess: see `syncDrain`.
  const draining = f.spanFrom > 0 && f.nextAt > f.spanFrom;
  const drain = useMemo(() => {
    if (!draining) return null;
    const now = Date.now();
    return {
      key: `${f.spanFrom}:${f.nextAt}`,
      d: f.nextAt - f.spanFrom,
      delay: -Math.max(0, now - f.spanFrom),
    };
  }, [draining, f.spanFrom, f.nextAt]);

  // A CSS animation's clock starts when it STARTS, not when its delay was
  // worked out: a drain restarted after busy (`animation: none` while
  // checking), shown again after a display:none ancestor (the app body during
  // playback), or first rendered after the window was hidden would run behind
  // the countdown by that gap. Every (re)start fires animationstart, so the
  // drain is seeked to the true elapsed time there. One seek per start.
  const spanFromRef = useRef(f.spanFrom);
  spanFromRef.current = f.spanFrom;
  const syncDrain = (e: AnimationEvent<SVGCircleElement>) => {
    if (e.animationName !== "aura-fresh-drain") return;
    const from = spanFromRef.current;
    if (from <= 0) return;
    for (const a of e.currentTarget.getAnimations()) {
      if ((a as CSSAnimation).animationName !== "aura-fresh-drain") continue;
      // currentTime counts from the start of the (negative) delay: active
      // time = currentTime - delay, so the target is elapsed + delay.
      const delay = a.effect?.getTiming().delay;
      a.currentTime = Date.now() - from + (typeof delay === "number" ? delay : 0);
    }
  };

  // A click inside the manual gap: a short sideways nudge (none under reduced
  // motion), the tip's last line lit, and the wait announced to assistive
  // tech, so the click visibly (and audibly) registered.
  const [nudge, setNudge] = useState(0);
  useEffect(() => {
    if (nudge === 0) return;
    const id = window.setTimeout(() => setNudge(0), NUDGE_HOLD_MS);
    return () => window.clearTimeout(id);
  }, [nudge]);

  // While the gap is open the tip's last line reads "You can check again in";
  // when it ends the line shortens, so the ring re-renders once then (a new
  // `content`) and the open tip re-measures and stays centred.
  // The nudge belongs to the gate: it ends with it.
  const [, bumpGate] = useState(0);
  const gateLeft = f.busy ? 0 : f.manualAt - Date.now();
  useEffect(() => {
    if (gateLeft <= 0) return;
    const id = window.setTimeout(() => {
      setNudge(0);
      bumpGate((n) => n + 1);
    }, gateLeft + 30);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f.manualAt, f.busy]);

  // Only while the gate is really open: a backstop for any render between the
  // gate ending and the timer above.
  const nudged = nudge > 0 && !f.busy && f.manualAt > Date.now();
  const state = f.busy ? "is-busy" : f.justRead ? "is-done" : f.failed ? "is-warn" : "";
  // The attribute covers Settings' choice; motionReduced() also reads the OS
  // preference when the attribute is absent.
  const still = motionReduced();
  const cls = [
    "aura-fresh-ring",
    `is-${size}`,
    state,
    drain ? "is-draining" : "",
    still ? "is-still" : "",
    // Two class names for one keyframe, so a second click restarts it.
    nudge > 0 ? `is-nudge is-nudge-${nudge}` : "",
  ].filter(Boolean).join(" ");

  // The ring does not re-render at rest, so a name taken at the last store
  // emit would go stale (a countdown minutes old). Focus and pointer entry
  // re-render it (exact to the second), but a screen reader's browse mode
  // reads the name with neither, so the attribute is also rewritten in place
  // every LABEL_REFRESH_MS (no render, no paint; skipped while the window is
  // hidden), keeping a browsed name within a few seconds of the truth.
  const [, refreshLabel] = useState(0);
  const freshenLabel = () => refreshLabel((n) => n + 1);
  const label = ariaLabel(service, f, Date.now());
  const buttonRef = useRef<HTMLButtonElement>(null);
  const fRef = useRef(f);
  fRef.current = f;
  useEffect(() => {
    const id = window.setInterval(() => {
      const b = buttonRef.current;
      if (!b || document.hidden) return;
      const next = ariaLabel(service, fRef.current, Date.now());
      if (b.getAttribute("aria-label") !== next) b.setAttribute("aria-label", next);
    }, LABEL_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [service]);

  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    // A ring can sit inside a clickable row or card: the click is the ring's.
    e.stopPropagation();
    // A gated click re-keys the nudge (a second click restarts it); any other
    // click went through (or joined a check), so the nudge ends.
    if (checkListNow(service) === "gated") setNudge((n) => (n % 2) + 1);
    else setNudge(0);
    freshenLabel();
  };

  return (
    <Tooltip
      text={`${SERVICE_LABEL[service]} freshness`}
      content={<RingTip service={service} f={f} nudged={nudged} />}
      pos="top"
      className={className}
    >
      <button ref={buttonRef} type="button" className={cls} aria-label={label}
        onClick={onClick}
        onFocus={freshenLabel}
        onPointerEnter={freshenLabel}
      >
        <svg viewBox="0 0 16 16" aria-hidden focusable="false">
          <circle className="aura-fresh-track" cx="8" cy="8" r="7" />
          <circle
            key={drain?.key ?? "still"}
            onAnimationStart={syncDrain}
            className="aura-fresh-arc"
            cx="8"
            cy="8"
            r="7"
            style={drain ? ({
              "--d": `${drain.d}ms`,
              "--delay": `${drain.delay}ms`,
            } as CSSProperties) : undefined}
          />
        </svg>
        <span className="aura-fresh-ok" aria-hidden>
          <svg viewBox="0 0 12 12" focusable="false">
            <path d="M2.5 6.4 5 8.8 9.6 3.6" />
          </svg>
        </span>
      </button>
      <span className="sr-only" aria-live="polite">
        {nudged ? `${SERVICE_LABEL[service]}: you can check again in ${formatShortWait(f.manualAt - Date.now())}` : ""}
      </span>
    </Tooltip>
  );
}
