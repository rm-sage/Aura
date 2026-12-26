// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// StreamSearchReport - the Streams header's "N found" count, which opens a
// report of how the list was built: what was filtered out and why, how each
// addon did, and the timings (src/streamReport.ts reads them from the addons'
// messages). It replaced the two to four floating notice icons beside the
// panel (2026-12-26). With no messages the count is the plain chip.
//
// Surface: the ScorePicker recipe. `.aura-float-glass` portalled to
// document.body, grown from the count, kept mounted through its exit by
// usePopPresence; closes on Escape (window capture, stopped, or App closes the
// whole Detail page), an outside pointerdown (except a context menu or the
// Performance Monitor), a wheel elsewhere and `closing`. Styles: glass-detail.css
// "Search report". Both materials draw from the shared classes.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { usePopFocusReturn, usePopPresence } from "./popPresence";
import { wrapTab } from "./ScorePicker";
import { buildSearchReport, type SearchReport } from "./streamReport";
import type { StreamEntry, StreamMetadata } from "./types";

const EDGE = 12;
const GAP = 8;
const PANEL_MAX_W = 420;
const EXIT_MS = 160;

export default function StreamSearchReport({
  metadata, streams, closing,
}: {
  metadata: StreamMetadata;
  streams: StreamEntry[];
  /** The Detail page is closing: the portalled panel goes with it. */
  closing?: boolean;
}) {
  const report = useMemo(() => buildSearchReport(metadata), [metadata]);
  const [open, setOpen] = useState(false);
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const shown = open && !closing && !report.empty;
  const pop = usePopPresence<HTMLDivElement>(shown, EXIT_MS);

  if (report.empty) return <span className="aura-detail-count font-mono">{`${streams.length} found`}</span>;
  return (
    <>
      <button
        ref={chipRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="dialog"
        aria-expanded={shown}
        title={shown ? "" : report.hasProblem ? "Search report: an addon had a problem" : "Search report"}
        className="aura-detail-count is-button font-mono"
      >
        {report.hasProblem && <span className="aura-report-dot is-problem" aria-hidden />}
        <span>{streams.length}<span className="aura-report-word"> found</span></span>
        <span className="sr-only">
          , search report{report.hasProblem ? ", an addon had a problem" : ""}
        </span>
        <Chevron />
      </button>
      {pop.render && createPortal(
        <Panel report={report} streams={streams} shown={shown} panelRef={pop.ref} anchorRef={chipRef} onClose={close} />,
        document.body,
      )}
    </>
  );
}

function Panel({
  report, streams, shown, panelRef, anchorRef, onClose,
}: {
  report: SearchReport;
  streams: StreamEntry[];
  shown: boolean;
  panelRef: RefObject<HTMLDivElement | null>;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: -9999, top: -9999, width: PANEL_MAX_W, maxHeight: 400, origin: "50% 0%" });

  // Under the header, inside the panel's own width. The top never moves while
  // it is open: a row that unfolds grows it downward, up to the window's edge,
  // and the list scrolls from there.
  const place = useCallback(() => {
    const chip = anchorRef.current;
    if (!chip) return;
    const a = chip.getBoundingClientRect();
    const head = (chip.closest(".aura-detail-head") ?? chip).getBoundingClientRect();
    const width = Math.min(PANEL_MAX_W, Math.max(280, head.width - 2 * EDGE), window.innerWidth - 2 * EDGE);
    const left = Math.max(EDGE, Math.min(head.right - EDGE - width, window.innerWidth - width - EDGE));
    const top = Math.max(head.bottom, a.bottom) + GAP;
    setPos({
      left, top, width,
      maxHeight: Math.max(160, window.innerHeight - top - 2 * EDGE),
      origin: `${Math.round(a.left + a.width / 2 - left)}px 0%`,
    });
  }, [anchorRef]);
  useLayoutEffect(() => {
    if (!shown) return;
    place();
    // The header itself can move or resize under an open panel (the page's
    // entrance settling, a column change).
    const head = anchorRef.current?.closest(".aura-detail-head");
    const ro = head ? new ResizeObserver(place) : null;
    if (ro && head) ro.observe(head);
    const settle = window.setTimeout(place, 500);
    window.addEventListener("resize", place);
    return () => {
      ro?.disconnect();
      window.clearTimeout(settle);
      window.removeEventListener("resize", place);
    };
  }, [place, shown, anchorRef]);

  useEffect(() => {
    if (!shown) return;
    const free = (t: EventTarget | null) =>
      (t instanceof Node && (!!panelRef.current?.contains(t) || !!anchorRef.current?.contains(t)))
      || (t instanceof Element && !!t.closest("[data-aura-context-menu], [data-perf-monitor]"));
    const onOutside = (e: Event) => { if (!free(e.target)) onClose(); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("wheel", onOutside, { capture: true, passive: true });
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("wheel", onOutside, { capture: true });
      window.removeEventListener("keydown", onKey, true);
    };
  }, [shown, onClose, anchorRef, panelRef]);

  // The scroller, not the panel around it: the arrows and Page keys scroll what
  // holds focus, and a report with nothing to unfold has no other stop.
  useLayoutEffect(() => {
    if (shown) scrollRef.current?.focus({ preventScroll: true });
  }, [shown]);
  usePopFocusReturn(shown, panelRef, [anchorRef]);

  // Streams kept, counted only for the addons the report speaks for: another
  // addon's streams are in the list but not in `found`.
  const kept = streams.filter((s) => report.foundSources.includes(s.addon_name)).length;
  const answered = report.addons.filter((a) => a.state !== "failed").length;
  const headline = report.found != null && report.found >= kept
    ? `${kept} of ${report.found} ${plural(report.found, "stream")} kept`
    : `${streams.length} ${plural(streams.length, "stream")} found`;
  const facts = [
    answered > 0 ? `${answered} ${plural(answered, "addon")} answered` : null,
    report.totalTime ? `${report.totalTime} in total` : null,
  ].filter(Boolean).join(" · ");

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Search report"
      tabIndex={-1}
      className={`aura-float-glass ${shown ? "aura-glass-pop-in" : "aura-glass-pop-out"}
                  fixed z-[10045] rounded-2xl flex flex-col overflow-hidden outline-none`}
      style={{
        left: pos.left, top: pos.top, width: pos.width, maxHeight: pos.maxHeight,
        "--lg-origin": pos.origin,
      } as React.CSSProperties}
      // App's window keybindings bind the arrows and Space: keep them here.
      // Tab wraps: the panel sits at the end of <body>.
      onKeyDown={(e) => {
        if (/^F\d{1,2}$/.test(e.key)) return;
        e.stopPropagation();
        if (e.key === "Tab" && panelRef.current) {
          e.preventDefault();
          wrapTab(panelRef.current, e.target, e.shiftKey);
        }
      }}
    >
      <div
        ref={scrollRef}
        tabIndex={0}
        className="aura-report min-h-0 overflow-y-auto px-4 py-3.5 outline-none"
        style={{ overscrollBehavior: "contain", scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.18) transparent" }}
      >
        <p className="text-white/95 text-[14px] font-semibold leading-snug tabular-nums">{headline}</p>
        {facts && <p className="text-white/60 text-[12px] leading-snug mt-0.5 tabular-nums">{facts}</p>}

        {report.notes.length > 0 && (
          <Section title="Notes">
            {report.notes.map((n, i) => (
              <li key={i} className="py-1">
                <p className="text-white/85 text-[12.5px] leading-snug break-words">{n.title ?? n.source}</p>
                {n.text && <p className="aura-report-text selectable">{n.text}</p>}
              </li>
            ))}
          </Section>
        )}

        {report.removed.length > 0 && (
          <Section title="Filtered out" count={report.removedTotal}>
            {report.removed.map((r) => <Reason key={r.label} row={r} />)}
          </Section>
        )}

        {report.included.length > 0 && (
          <Section title="Let through by a rule" count={report.includedTotal}>
            {report.included.map((r) => <Reason key={r.label} row={r} />)}
          </Section>
        )}

        {report.addons.length > 0 && (
          <Section title="Addons" count={report.found}>
            {report.addons.map((a, i) => (
              <li key={i} className="py-1">
                <div className="aura-report-line">
                  <span className={`aura-report-dot ${a.state === "ok" ? "is-ok" : "is-problem"}`} aria-hidden />
                  <span className="aura-report-label">{a.name}</span>
                  <span className={`aura-report-value font-mono ${a.state === "ok" ? "" : "is-problem"}`}>
                    {a.state === "failed"
                      ? (a.timedOut ? "Timed out" : "Error")
                      : [a.streams, a.time].filter((x) => x != null).join(" · ")}
                    {a.state === "partial" && <span className="sr-only">, answered with errors</span>}
                  </span>
                </div>
                {a.detail && <p className="aura-report-text is-under-dot selectable">{a.detail}</p>}
              </li>
            ))}
          </Section>
        )}

        {report.timings.length > 0 && (
          <div className="aura-report-timing">
            <Fold label="Timing details" value={null}>
              {report.timings.map((t, i) => (
                <div key={i} className="pt-1.5">
                  <p className="text-white/85 text-[12px] leading-snug pb-0.5">{t.title}</p>
                  {t.rows.map((r, j) => (
                    <div key={j} className={`aura-report-line is-small ${r.sub ? "pl-3" : ""}`}>
                      <span className="aura-report-label">{r.label}</span>
                      {r.value != null && <span className="aura-report-value font-mono">{r.value}</span>}
                    </div>
                  ))}
                </div>
              ))}
            </Fold>
          </div>
        )}
      </div>
    </div>
  );
}

const plural = (n: number, word: string) => (n === 1 ? word : `${word}s`);

function Section({ title, count, children }: { title: string; count?: number | null; children: ReactNode }) {
  return (
    <section className="mt-3">
      <h4 className="aura-report-head">
        <span>{title}</span>
        {count != null && <span className="aura-report-value font-mono">{count}</span>}
      </h4>
      <ul>{children}</ul>
    </section>
  );
}

function Reason({ row }: { row: SearchReport["removed"][number] }) {
  if (row.details.length === 0) {
    return (
      <li className="aura-report-line py-1">
        <span className="aura-report-label">{row.label}</span>
        <span className="aura-report-value font-mono">{row.count}</span>
      </li>
    );
  }
  return (
    <li>
      <Fold label={row.label} value={row.count}>
        {row.details.map((d, i) => (
          <div key={i} className="aura-report-line is-small">
            <span className="aura-report-label selectable">{d.text}</span>
            {d.count != null && <span className="aura-report-value font-mono">{d.count}</span>}
          </div>
        ))}
      </Fold>
    </li>
  );
}

/** A line that unfolds its details under it. */
function Fold({ label, value, children }: { label: string; value: number | null; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="aura-glass-row aura-report-fold aura-report-line"
      >
        <span className="aura-report-label">
          {label}
          <Chevron />
        </span>
        {value != null && <span className="aura-report-value font-mono">{value}</span>}
      </button>
      {open && <div className="pl-3 pb-1.5">{children}</div>}
    </>
  );
}

function Chevron() {
  return (
    <svg className="aura-report-chevron" width="9" height="9" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path d="M2.5 4.5 6 8l3.5-3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
