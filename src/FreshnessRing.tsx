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
//   - Nothing runs per frame at rest: the drain is 44 discrete steps of the
//     arc's inline `stroke-dashoffset`, each set by a timer at its step
//     boundary (~6.8 s apart over 5 min), worked out from `spanFrom` and
//     `nextAt` every time, so it never falls behind the countdown (scrolling,
//     a display:none ancestor and busy cannot leave it late). Never a CSS
//     animation or transition: a running main-thread animation (and
//     stroke-dashoffset on an SVG circle is one) makes Blink run a main frame
//     (animation update, style recalc, prepaint) on EVERY vsync for its whole
//     active phase, `steps()` included: measured 2026-12-08, 720 style recalcs
//     in 3 s for one 16 px ring, 0 with the timer. No timer while the window is
//     hidden; showing it again repaints the step at once.
//   - The tooltip ticks once a second only while it is open: `RingTip` owns the
//     interval and Tooltip mounts `content` only while open.
//   - The button's accessible name is rewritten in place every 5 s (an
//     attribute compare, no render), so screen-reader browse mode never reads
//     a countdown minutes old. Never while the ring has focus: a name change on
//     the focused element is spoken again (NVDA, Narrator), so a resting focus
//     heard the whole sentence every 5 s; focus re-renders it exactly instead.
//     A re-render while focused keeps the name's time too, unless what the
//     name says changed (busy, failed, a new read or schedule, the gate
//     opening or closing): a gated press, the nudge ending and the check
//     mark clearing re-render with nothing new, and only moved the seconds.
//
// States, from useListFreshness: busy (accent spinner), justRead (check mark,
// then the ring springs back full), failed (amber), held (Simkl's daily limit
// is used up: a dimmer arc draining toward the reset, and the tip's last line,
// the one a gated click lights, says when it resets), else draining. Never
// read yet (readAt 0): full and still. Reduced motion: no spin, no spring.
//
// The ring does NOT register itself as a scheduler consumer: the surface that
// shows the list data does (useFreshnessConsumer), so a ring never arms checks
// on its own.
// ---------------------------------------------------------------------------

import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import Tooltip from "./Tooltip";
import { checkListNow, useListFreshness, type ListFreshness, type ListService } from "./listFreshness";
import { formatCheckCountdown, formatReadAgo, formatResetIn, formatShortWait } from "./freshTime";
import { motionReduced } from "./reducedMotion";
import { isWindowHidden, subscribeWindowVisibility } from "./windowVisibility";

const SERVICE_LABEL: Record<ListService, string> = {
  anilist: "AniList",
  simkl: "Simkl",
};

/** The three tip lines at `now` (also the button's accessible name). */
function tipLines(service: ListService, f: ListFreshness, now: number): [string, string, string] {
  const label = SERVICE_LABEL[service];
  const read = f.readAt > 0 ? `read ${formatReadAgo(now - f.readAt)}` : "not read yet";
  const held = !f.busy && f.holdUntil > now;
  let next: string;
  if (f.busy) next = "Checking now";
  else if (held) next = "Checks paused until the reset";
  else if (f.failed) next = `Couldn't reach ${label}. Next try in ${formatCheckCountdown(f.nextAt - now)}`;
  else next = `Next check in ${formatCheckCountdown(f.nextAt - now)}`;
  const hint = held
    ? `${label}'s daily limit is used up. Resets in ${formatResetIn(f.holdUntil - now)}.`
    : !f.busy && f.manualAt > now
      ? `You can check again in ${formatShortWait(f.manualAt - now)}`
      : "Click to check now";
  return [`${label} · ${read}`, next, hint];
}

/** The button's accessible name: the tip's lines as one sentence. */
function ariaLabel(service: ListService, f: ListFreshness, now: number): string {
  const [head, next, hint] = tipLines(service, f, now);
  const lead = head.replace(" · ", ", ");
  const nextPart = f.busy || f.failed || f.holdUntil > now
    ? `. ${next}`
    : `, ${next.charAt(0).toLowerCase()}${next.slice(1)}`;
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

/** The drain's steps: the arc's dash (circumference 2 pi 7 = 43.98). */
const DRAIN_STEPS = 44;

export default function FreshnessRing(props: {
  service: ListService;
  size: "row" | "line";
  className?: string;
}) {
  const { service, size, className } = props;
  const f = useListFreshness(service);

  // The drain: from full at `spanFrom` to empty at `nextAt`, one dash unit per
  // step, painted by a timer at each step boundary (see the header). Busy and
  // never-read leave the arc to the stylesheet (the spinner's short arc, or
  // full). Laid out before paint, so a new span never shows the old step.
  const draining = f.spanFrom > 0 && f.nextAt > f.spanFrom;
  const arcRef = useRef<SVGCircleElement>(null);
  useLayoutEffect(() => {
    const el = arcRef.current;
    if (!el) return;
    if (!draining || f.busy) {
      el.style.removeProperty("stroke-dashoffset");
      return;
    }
    const from = f.spanFrom;
    const span = f.nextAt - f.spanFrom;
    let timer = 0;
    const paint = () => {
      timer = 0;
      const now = Date.now();
      const step = Math.min(DRAIN_STEPS, Math.max(0, Math.floor(((now - from) / span) * DRAIN_STEPS)));
      el.style.setProperty("stroke-dashoffset", String(step));
      // Empty: nothing left to paint until the next span. Hidden: nothing is
      // seen, and showing the window repaints (below).
      if (step >= DRAIN_STEPS || isWindowHidden()) return;
      const due = from + ((step + 1) * span) / DRAIN_STEPS;
      // A little past the boundary, so the paint it causes lands on the new step.
      timer = window.setTimeout(paint, Math.max(0, due - now) + 20);
    };
    paint();
    const off = subscribeWindowVisibility(() => {
      if (!isWindowHidden() && timer === 0) paint();
    });
    return () => {
      off();
      if (timer) window.clearTimeout(timer);
    };
  }, [draining, f.busy, f.spanFrom, f.nextAt]);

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
  const state = f.busy ? "is-busy"
    : f.justRead ? "is-done"
      : f.holdUntil > Date.now() ? "is-held"
        : f.failed ? "is-warn" : "";
  // The attribute covers Settings' choice; motionReduced() also reads the OS
  // preference when the attribute is absent.
  const still = motionReduced();
  const cls = [
    "aura-fresh-ring",
    `is-${size}`,
    state,
    still ? "is-still" : "",
    // Two class names for one keyframe, so a second click restarts it.
    nudge > 0 ? `is-nudge is-nudge-${nudge}` : "",
  ].filter(Boolean).join(" ");

  // The ring does not re-render at rest, so a name taken at the last store
  // emit would go stale (a countdown minutes old). Focus and pointer entry
  // re-render it (exact to the second), but a screen reader's browse mode
  // reads the name with neither, so the attribute is also rewritten in place
  // every LABEL_REFRESH_MS (no render, no paint; skipped while the window is
  // hidden), keeping a browsed name within a few seconds of the truth. Not
  // while the button has focus: changing the focused element's name makes a
  // screen reader speak it again, so a resting focus heard the countdown every
  // 5 s, and focus already took an exact name (`onFocus`).
  const [, refreshLabel] = useState(0);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // The instant the name is worked out at. Unfocused: every render. Focused:
  // only when focus arrives or a field the name reads changed, so a render
  // that changes nothing the listener needs (a gated press, the nudge ending,
  // the check mark clearing) leaves the name, and its seconds, as they were.
  const labelAtRef = useRef(0);
  const labelKeyRef = useRef("");
  const gateOpen = !f.busy && f.manualAt > Date.now();
  const labelKey = `${f.readAt}|${f.spanFrom}|${f.nextAt}|${f.manualAt}|${f.busy}|${f.failed}|${f.holdUntil}|${gateOpen}`;
  const hasFocus = buttonRef.current !== null && document.activeElement === buttonRef.current;
  if (!hasFocus || labelKey !== labelKeyRef.current || labelAtRef.current === 0) {
    labelAtRef.current = Date.now();
  }
  labelKeyRef.current = labelKey;
  const label = ariaLabel(service, f, labelAtRef.current);
  /** Focus and pointer entry take an exact name (pointer entry only when the
   *  button is not focused: a focused name change is spoken again). */
  const freshenLabel = (force: boolean) => {
    const b = buttonRef.current;
    if (!force && b && document.activeElement === b) return;
    labelAtRef.current = Date.now();
    refreshLabel((n) => n + 1);
  };
  const fRef = useRef(f);
  fRef.current = f;
  useEffect(() => {
    const id = window.setInterval(() => {
      const b = buttonRef.current;
      if (!b || document.hidden || document.activeElement === b) return;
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
    // No name refresh here: a press that starts or joins a check changes the
    // name through its state (busy), and a gated one is announced by the live
    // region below, so moving the name's seconds would only repeat it.
    if (checkListNow(service) === "gated") setNudge((n) => (n % 2) + 1);
    else setNudge(0);
  };

  return (
    <Tooltip
      text={`${SERVICE_LABEL[service]} freshness`}
      content={<RingTip service={service} f={f} nudged={nudged} />}
      pos="top"
      className={className}
    >
      <button ref={buttonRef} type="button" className={cls} aria-label={label}
        // A mouse press never focuses the ring (Tab still does). The click
        // stops before the Tooltip that would blur it, and a ring left focused
        // reopens its tip by itself when the window regains focus.
        onMouseDown={(e) => e.preventDefault()}
        onClick={onClick}
        onFocus={() => freshenLabel(true)}
        onPointerEnter={() => freshenLabel(false)}
      >
        <svg viewBox="0 0 16 16" aria-hidden focusable="false">
          <circle className="aura-fresh-track" cx="8" cy="8" r="7" />
          <circle ref={arcRef} className="aura-fresh-arc" cx="8" cy="8" r="7" />
        </svg>
        <span className="aura-fresh-ok" aria-hidden>
          <svg viewBox="0 0 12 12" focusable="false">
            <path d="M2.5 6.4 5 8.8 9.6 3.6" />
          </svg>
        </span>
      </button>
      <span className="sr-only" aria-live="polite">
        {nudged
          ? f.holdUntil > Date.now()
            ? `${SERVICE_LABEL[service]}'s daily limit is used up. Resets in ${formatResetIn(f.holdUntil - Date.now())}.`
            : `${SERVICE_LABEL[service]}: you can check again in ${formatShortWait(f.manualAt - Date.now())}`
          : ""}
      </span>
    </Tooltip>
  );
}
