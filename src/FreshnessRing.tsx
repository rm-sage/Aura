// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FreshnessRing - the countdown ring beside the user's AniList / Simkl data
// (Detail rows, the hover card lines, Settings). It drains from the last read
// to the next scheduled check; a click asks for a read now (checkListNow,
// throttled there).
//
// Cost rules (styles/freshness-ring.css):
//   - No per-second repaint at rest: the drain is ONE `steps(44)` keyframe
//     animation, its duration the read-to-check span and its negative delay the
//     time already spent, re-keyed when the span changes. It is in the
//     `data-aura-scrolling` pause list (App.css).
//   - The tooltip ticks once a second only while it is open: `RingTip` owns the
//     interval and Tooltip mounts `content` only while open.
//
// States, from useListFreshness: busy (accent spinner), justRead (check mark,
// then the ring springs back full), failed (amber), else draining. Never read
// yet (readAt 0): full and still. Reduced motion: no spin, no spring.
//
// The ring does NOT register itself as a scheduler consumer: the surface that
// shows the list data does (useFreshnessConsumer), so a ring never arms checks
// on its own.
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useState, type CSSProperties, type MouseEvent } from "react";
import Tooltip from "./Tooltip";
import { checkListNow, useListFreshness, type ListFreshness, type ListService } from "./listFreshness";
import { formatAgo, formatCheckCountdown } from "./freshTime";
import { motionReduced } from "./AnilistDetailBlock";

const SERVICE_LABEL: Record<ListService, string> = {
  anilist: "AniList",
  simkl: "Simkl",
};

/** The three tip lines at `now` (also the button's accessible name). */
function tipLines(service: ListService, f: ListFreshness, now: number): [string, string, string] {
  const label = SERVICE_LABEL[service];
  const read = f.readAt > 0 ? `read ${formatAgo(now - f.readAt)}` : "not read yet";
  let next: string;
  if (f.busy) next = "Checking now";
  else if (f.failed) next = `Couldn't reach ${label}. Next try in ${formatCheckCountdown(f.nextAt - now)}`;
  else next = `Next check in ${formatCheckCountdown(f.nextAt - now)}`;
  return [`${label} · ${read}`, next, "Click to check now"];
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
function RingTip({ service, f }: { service: ListService; f: ListFreshness }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const [head, next, hint] = tipLines(service, f, now);
  const dot = head.indexOf(" · ");
  return (
    <span className="aura-fresh-tip">
      <span className="aura-fresh-tip-h">{head.slice(0, dot)}</span>
      {head.slice(dot)}
      <br />
      <span className="aura-fresh-tip-n">{next}</span>
      <br />
      <span className="aura-fresh-tip-m">{hint}</span>
    </span>
  );
}

export default function FreshnessRing(props: {
  service: ListService;
  anilistMediaId?: number | null;
  size: "row" | "line";
  className?: string;
}) {
  const { service, anilistMediaId, size, className } = props;
  const f = useListFreshness(service, anilistMediaId);

  // The drain's timing, fixed per span: the render that sees a new span takes
  // "now" once, and the animation runs on from there with no further render.
  const draining = f.readAt > 0 && f.nextAt > f.readAt;
  const drain = useMemo(() => {
    if (!draining) return null;
    const now = Date.now();
    return {
      key: `${f.readAt}:${f.nextAt}`,
      d: f.nextAt - f.readAt,
      delay: -Math.max(0, now - f.readAt),
    };
  }, [draining, f.readAt, f.nextAt]);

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
  ].filter(Boolean).join(" ");

  // The ring does not re-render at rest, so a name taken at the last store
  // emit would go stale (a countdown minutes old). Focus and pointer entry
  // re-render it, so the name is fresh whenever it can be announced.
  const [, refreshLabel] = useState(0);
  const freshenLabel = () => refreshLabel((n) => n + 1);
  const label = ariaLabel(service, f, Date.now());

  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    // A ring can sit inside a clickable row or card: the click is the ring's.
    e.stopPropagation();
    checkListNow(service);
  };

  return (
    <Tooltip
      text={`${SERVICE_LABEL[service]} freshness`}
      content={<RingTip service={service} f={f} />}
      pos="top"
      className={className}
    >
      <button type="button" className={cls} aria-label={label}
        onClick={onClick}
        onFocus={freshenLabel}
        onPointerEnter={freshenLabel}
      >
        <svg viewBox="0 0 16 16" aria-hidden focusable="false">
          <circle className="aura-fresh-track" cx="8" cy="8" r="7" />
          <circle
            key={drain?.key ?? "still"}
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
    </Tooltip>
  );
}
