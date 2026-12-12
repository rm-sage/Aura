// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FixMatchMenu - "Match on AniList" (spec 2026-12-08, AniList strict title
// match and Fix match): the user searches AniList and picks the entry a title
// (or one of its seasons) stands for. Opened from the Detail page AniList row
// (AnilistDetailBlock.tsx): its "Not matched" segment, or the "By title" /
// "Your pick" chip in the tag column. The pick itself is the caller's
// (`onPick` saves it in the synced store, anilistMatches.ts); this menu only
// searches and lists.
//
// Surface: ListAddMenu's recipe (ListAddMenu.tsx): `.aura-float-glass`
// portalled to document.body, grown from the trigger (`.aura-glass-pop-in`,
// `--lg-origin`), kept mounted through its exit by usePopPresence. Closes on
// Escape (window capture, stopped, or App closes the whole Detail page), an
// outside pointerdown (except a context menu or the Performance Monitor) and
// a wheel elsewhere; focus goes to the search field on open and back to
// `returnFocusRef` (else the trigger) on close.
//
// The search field (a bare `.aura-glass-field` input with `data-aura-search`)
// is prefilled with the title and searched once on open, then on Enter and
// SEARCH_DEBOUNCE_MS after typing stops; the latest request wins (an older
// answer landing late is dropped). One request per search through the
// `anilist_list` command's SearchMedia action (paced in Rust, nothing
// cached). Results are a listbox in the Part list's sunken well
// (`.aura-al-partlist`, `.aura-glass-row` options): focus moves into it with
// ArrowDown from the field, the highlight moves by aria-activedescendant,
// Enter / Space / a click picks. Each row: a small cover through the `/img`
// resize proxy, the title, and "ONA · 2026 · 8 eps" (missing parts left out).
// Tab cycles inside the panel. Both materials draw from the shared classes
// (styles/glass-anilist-fixmatch.css adds only layout).
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { usePopFocusReturn, usePopPresence } from "./popPresence";
import { shrinkPoster } from "./posterSize";

const EDGE = 12;
const GAP = 8;
const TITLE_BAR_H = 36;
const PANEL_W = 340;
const EXIT_MS = 160;
/** How long after the last keystroke the field searches by itself. */
const SEARCH_DEBOUNCE_MS = 400;
/** Longest search text Rust accepts (`SEARCH_QUERY_MAX`). */
const QUERY_MAX = 200;
/** The cover's requested width: 32 CSS px at up to 3x. */
const COVER_W = 96;

export interface FixMatchPick {
  anilistId: number;
  malId: number | null;
  title: string;
}

export interface FixMatchMenuProps {
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  /** The AniList account scope the search runs under. */
  scope: string;
  /** The search text the field starts with (the page title). */
  initialQuery: string;
  /** What is being matched: the title and season ("Release that Witch ·
   *  Season 1"). */
  subject: string;
  /** Movies first for a movie, series formats first otherwise (Rust orders). */
  isMovie: boolean;
  /** A user pick applies now: offer "Use automatic match". */
  hasPick: boolean;
  onPick: (r: FixMatchPick) => void;
  onUseAutomatic: () => void;
  /** Where focus lands when the menu closes (else the trigger). */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

interface SearchRow {
  anilistId: number;
  malId: number | null;
  title: string;
  format: string | null;
  year: number | null;
  episodes: number | null;
  cover: string | null;
}

type SearchState =
  | { kind: "idle" }
  | { kind: "loading"; rows: SearchRow[] }
  | { kind: "done"; rows: SearchRow[] }
  | { kind: "error"; message: string };

function posInt(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** The rows of a SearchMedia answer, each validated (a bad row is dropped). */
function parseRows(raw: unknown): SearchRow[] {
  if (!Array.isArray(raw)) return [];
  const out: SearchRow[] = [];
  const seen = new Set<number>();
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const anilistId = posInt(o.anilistId);
    if (anilistId == null || seen.has(anilistId)) continue;
    seen.add(anilistId);
    const cover = text(o.cover);
    out.push({
      anilistId,
      malId: posInt(o.malId),
      title: text(o.title) ?? text(o.native) ?? `AniList ${anilistId}`,
      format: text(o.format),
      year: posInt(o.year),
      episodes: posInt(o.episodes),
      cover: cover && /^https:\/\//i.test(cover) ? (shrinkPoster(cover, COVER_W) ?? null) : null,
    });
  }
  return out;
}

const FORMAT_LABEL: Record<string, string> = {
  TV: "TV",
  TV_SHORT: "TV Short",
  ONA: "ONA",
  OVA: "OVA",
  MOVIE: "Movie",
  SPECIAL: "Special",
  MUSIC: "Music",
};

/** "ONA · 2026 · 8 eps", with the parts AniList does not know left out. */
function rowFacts(r: SearchRow): string {
  return [
    r.format ? FORMAT_LABEL[r.format] ?? r.format : null,
    r.year != null ? String(r.year) : null,
    r.episodes != null ? `${r.episodes} ${r.episodes === 1 ? "ep" : "eps"}` : null,
  ].filter(Boolean).join(" · ");
}

/** The short error a failed search shows inline. */
function errorCode(e: unknown): string {
  return (typeof e === "string" ? e : e instanceof Error ? e.message : String(e)).trim();
}

function errorText(e: unknown): string {
  const code = errorCode(e);
  if (code === "rate_limited") return "AniList is busy. Try again in a moment.";
  if (code === "signed_out" || code === "not_connected") return "Reconnect AniList in Settings.";
  return "Could not search AniList. Try again.";
}

export default function FixMatchMenu(props: FixMatchMenuProps) {
  const pop = usePopPresence<HTMLDivElement>(props.open, EXIT_MS);
  if (!pop.render) return null;
  return createPortal(<Panel {...props} panelRef={pop.ref} />, document.body);
}

function Panel({
  anchorRef, open: shown, onClose, scope, initialQuery, subject, isMovie, hasPick, onPick, onUseAutomatic,
  returnFocusRef, panelRef,
}: FixMatchMenuProps & { panelRef: React.MutableRefObject<HTMLDivElement | null> }) {
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({
    left: -9999, top: -9999, origin: "50% 0%",
  });
  const [query, setQuery] = useState(() => initialQuery.slice(0, QUERY_MAX));
  const [search, setSearch] = useState<SearchState>({ kind: "idle" });
  const [hi, setHi] = useState(0);
  const headerId = useId();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Re-armed on every mount (StrictMode's dev mount, cleanup, mount).
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // The latest request wins: each search takes a number, and an answer for
  // an older one is dropped.
  const seq = useRef(0);
  const timer = useRef<number | null>(null);
  // The query of the newest search while it runs, and the query whose rows
  // are shown: asking either again (a held Enter, Enter after the debounce
  // already ran it) sends nothing, since every search spends the AniList
  // budget the scrobbler and the list commands share.
  const inflightQ = useRef<string | null>(null);
  const shownQ = useRef<string | null>(null);
  const clearTimer = () => {
    if (timer.current != null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };
  const run = useCallback((raw: string) => {
    clearTimer();
    const q = raw.trim();
    if (q && (q === inflightQ.current || (inflightQ.current == null && q === shownQ.current))) return;
    const my = ++seq.current;
    shownQ.current = null;
    if (!q) {
      inflightQ.current = null;
      setSearch({ kind: "idle" });
      return;
    }
    inflightQ.current = q;
    setSearch((s) => ({ kind: "loading", rows: s.kind === "done" || s.kind === "loading" ? s.rows : [] }));
    invoke<{ results?: unknown }>("anilist_list", {
      scope,
      action: { kind: "searchMedia", query: q, mediaKind: isMovie ? "movie" : "series" },
    })
      .then((res) => {
        if (!alive.current || my !== seq.current) return;
        inflightQ.current = null;
        shownQ.current = q;
        // A new answer starts at its best match, wherever the pointer left
        // the list scrolled.
        scrollByKeyRef.current = true;
        setHi(0);
        setSearch({ kind: "done", rows: parseRows(res?.results) });
      })
      .catch((e) => {
        if (!alive.current || my !== seq.current) return;
        inflightQ.current = null;
        // Rust refuses a search a newer one replaced before it was sent; the
        // newer one (another panel's, if not this one's) answers instead.
        if (errorCode(e) === "superseded") {
          setSearch({ kind: "idle" });
          return;
        }
        setSearch({ kind: "error", message: errorText(e) });
      });
  }, [scope, isMovie]);
  useEffect(() => () => clearTimer(), []);
  // Closing (the panel stays mounted through its exit fade): a pending
  // debounce never fires, and an answer still on its way is dropped.
  useEffect(() => {
    if (shown) return;
    clearTimer();
    seq.current++;
    inflightQ.current = null;
  }, [shown]);

  // The prefilled title is searched once when the panel mounts (opens).
  const ranInitial = useRef(false);
  useEffect(() => {
    if (ranInitial.current) return;
    ranInitial.current = true;
    run(query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Reopened during the exit fade: usePopPresence keeps this instance mounted,
  // so the open search above does not run again, and the close dropped any
  // answer still on its way (the panel would sit on "Searching..." with
  // nothing out). Search again as a fresh open would; `run` sends nothing
  // when the rows shown already answer the field.
  const wasShown = useRef(shown);
  useEffect(() => {
    if (!shown) {
      wasShown.current = false;
      return;
    }
    if (wasShown.current) return;
    wasShown.current = true;
    if (ranInitial.current && inflightQ.current == null) run(query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  const onQueryChange = (v: string) => {
    setQuery(v);
    clearTimer();
    timer.current = window.setTimeout(() => {
      timer.current = null;
      run(v);
    }, SEARCH_DEBOUNCE_MS);
  };

  const rows = search.kind === "done" || search.kind === "loading" ? search.rows : [];
  // The list unmounts when an answer leaves no rows (none found, an error):
  // focus on it would fall to <body>, outside the panel's Tab cycle. It goes
  // back to the field instead.
  const hadRows = useRef(rows.length > 0);
  useLayoutEffect(() => {
    const has = rows.length > 0;
    const lost = hadRows.current && !has;
    hadRows.current = has;
    if (!lost || !shown) return;
    const active = document.activeElement;
    if (!active || active === document.body) inputRef.current?.focus({ preventScroll: true });
  }, [rows.length, shown, inputRef]);

  const place = useCallback(() => {
    const a = anchorRef.current?.getBoundingClientRect();
    const panel = panelRef.current;
    if (!a || !panel) return;
    const h = panel.offsetHeight;
    const w = Math.min(PANEL_W, window.innerWidth - 2 * EDGE);
    const left = Math.max(EDGE, Math.min(a.left + a.width / 2 - w / 2, window.innerWidth - w - EDGE));
    let top = a.bottom + GAP;
    let above = false;
    if (top + h > window.innerHeight - EDGE && a.top - GAP - h >= TITLE_BAR_H + EDGE) {
      top = a.top - GAP - h;
      above = true;
    }
    top = Math.max(TITLE_BAR_H + EDGE, Math.min(top, window.innerHeight - h - EDGE));
    const ox = Math.round(a.left + a.width / 2 - left);
    setPos((p) => (p.left === left && p.top === top ? p : { left, top, origin: `${ox}px ${above ? "100%" : "0%"}` }));
  }, [anchorRef, panelRef]);
  // Re-placed when the panel's height changes (results landing, an error).
  useLayoutEffect(() => {
    if (!shown) return;
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [place, shown, search]);

  useEffect(() => {
    if (!shown) return;
    const inside = (t: EventTarget | null) =>
      t instanceof Node && (!!panelRef.current?.contains(t) || !!anchorRef.current?.contains(t));
    const exempt = (t: EventTarget | null) =>
      t instanceof Element && !!t.closest("[data-aura-context-menu], [data-perf-monitor]");
    const onDown = (e: PointerEvent) => {
      if (inside(e.target) || exempt(e.target)) return;
      onClose();
    };
    const onWheel = (e: WheelEvent) => {
      if (!inside(e.target) && !exempt(e.target)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("wheel", onWheel, { capture: true });
      window.removeEventListener("keydown", onKey, true);
    };
  }, [shown, onClose, anchorRef, panelRef]);

  // Focus the search field on open; back to `returnFocusRef` (else the
  // trigger) when the menu closes with focus inside it.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!shown || !input) return;
    input.focus({ preventScroll: true });
    input.select();
  }, [shown]);
  usePopFocusReturn(shown, panelRef, [returnFocusRef, anchorRef]);

  // Keep the highlighted row inside the clipped list (only the list's own
  // scrollTop moves: scrollIntoView would also scroll the page). A pointer
  // highlight never scrolls: the row is already under the pointer.
  const scrollByKeyRef = useRef(true);
  useEffect(() => {
    if (!scrollByKeyRef.current) return;
    const list = listRef.current;
    const row = list?.children[hi] as HTMLElement | undefined;
    if (!list || !row) return;
    const lr = list.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    const top = rr.top - lr.top - list.clientTop + list.scrollTop;
    const bottom = top + rr.height;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [hi, rows]);

  const choose = (r: SearchRow | undefined) => {
    if (!r || !shown) return;
    onPick({ anilistId: r.anilistId, malId: r.malId, title: r.title });
    onClose();
  };

  const pickAutomatic = () => {
    if (!shown) return;
    onUseAutomatic();
    onClose();
  };

  /** Tab cycles through the panel's stops: field, list (with rows), footer. */
  const cycleFocus = (back: boolean) => {
    const panel = panelRef.current;
    if (!panel) return;
    const stops = Array.from(panel.querySelectorAll<HTMLElement>("[data-fm-stop]"))
      .filter((el) => el.isConnected && !el.matches(":disabled"));
    if (!stops.length) return;
    const i = stops.indexOf(document.activeElement as HTMLElement);
    const next = i < 0 ? 0 : (i + (back ? -1 : 1) + stops.length) % stops.length;
    stops[next]?.focus({ preventScroll: true });
  };

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.repeat) return;
      run(query);
    } else if (e.key === "ArrowDown" && rows.length > 0) {
      e.preventDefault();
      scrollByKeyRef.current = true;
      setHi(0);
      // The highlight may be on row 0 already (no render, no scroll effect).
      if (listRef.current) listRef.current.scrollTop = 0;
      listRef.current?.focus({ preventScroll: true });
    }
  };

  const onListKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const n = rows.length;
    if (!n) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      scrollByKeyRef.current = true;
      setHi((h) => (h + 1) % n);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      scrollByKeyRef.current = true;
      if (hi === 0) inputRef.current?.focus({ preventScroll: true });
      else setHi((h) => h - 1);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      scrollByKeyRef.current = true;
      setHi(e.key === "Home" ? 0 : n - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      choose(rows[Math.min(hi, n - 1)]);
    }
  };

  const loading = search.kind === "loading";
  const activeHi = Math.min(hi, Math.max(0, rows.length - 1));

  return (
    <div
      ref={panelRef}
      role="dialog"
      data-fix-match-menu=""
      aria-labelledby={headerId}
      tabIndex={-1}
      className={`aura-float-glass ${shown ? "aura-glass-pop-in" : "aura-glass-pop-out"}
                  aura-al-fm fixed z-[10045] rounded-2xl p-1.5 flex flex-col outline-none`}
      style={{
        left: pos.left,
        top: pos.top,
        width: PANEL_W,
        maxWidth: `calc(100vw - ${EDGE * 2}px)`,
        "--lg-origin": pos.origin,
      } as React.CSSProperties}
      // App's window keybindings bind the arrows and Space: keep them here.
      onKeyDown={(e) => {
        if (/^F\d{1,2}$/.test(e.key)) return;
        e.stopPropagation();
        if (e.key === "Tab") {
          e.preventDefault();
          cycleFocus(e.shiftKey);
        }
      }}
    >
      <div className="px-2.5 pt-1.5 pb-2 flex flex-col gap-0.5 select-none">
        <p id={headerId} className="text-[10.5px] font-mono uppercase tracking-[0.16em] text-white/60">
          Match on AniList
        </p>
        <p className="text-[12.5px] text-white/90 truncate" title={subject}>{subject}</p>
      </div>
      <input
        ref={inputRef}
        data-fm-stop=""
        type="text"
        value={query}
        maxLength={QUERY_MAX}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={onInputKey}
        data-aura-search
        spellCheck={false}
        autoComplete="off"
        aria-label="Search AniList"
        aria-controls={rows.length > 0 ? listId : undefined}
        placeholder="Search AniList"
        className="aura-glass-field aura-al-fm-field mx-1 h-8 rounded-[10px] px-3 text-[12.5px] text-white/90
                   placeholder:text-white/55 outline-none"
      />
      <div className="aura-al-fm-body mt-1.5 mx-1 mb-1" aria-busy={loading || undefined}>
        {rows.length > 0 ? (
          <div
            ref={listRef}
            id={listId}
            data-fm-stop=""
            role="listbox"
            tabIndex={0}
            aria-label="AniList titles"
            aria-activedescendant={`${listId}-${activeHi}`}
            onKeyDown={onListKey}
            className={`aura-al-partlist aura-al-fm-list flex flex-col py-1 rounded-[10px] outline-none overflow-y-auto
                        ${loading ? "is-loading" : ""}`}
          >
            {rows.map((r, i) => (
              <div
                key={r.anilistId}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === activeHi}
                // Move, never enter: a key press that scrolls the list slides rows under
                // a resting pointer, and that must not take the highlight.
                onPointerMove={() => { scrollByKeyRef.current = false; setHi(i); }}
                onClick={() => choose(r)}
                className={`aura-glass-row aura-al-fm-row relative flex items-center gap-2.5 px-2 py-1.5 cursor-pointer
                            ${i === activeHi ? "is-match" : ""}`}
              >
                <span className="aura-al-fm-cover" aria-hidden>
                  {r.cover && <img src={r.cover} alt="" loading="lazy" decoding="async" draggable={false} />}
                </span>
                <span className="flex flex-col min-w-0 gap-0.5">
                  {/* Two lines: "Season 2 Part 2" sits at the end of the name. */}
                  <span className="text-[12.5px] leading-snug text-white/90 line-clamp-2 break-words" title={r.title}>{r.title}</span>
                  {rowFacts(r) && <span className="text-[11px] text-white/70 truncate">{rowFacts(r)}</span>}
                </span>
              </div>
            ))}
          </div>
        ) : search.kind === "loading" ? (
          <p className="px-2 py-2 text-[11.5px] text-white/60" role="status">Searching…</p>
        ) : search.kind === "done" ? (
          <p className="px-2 py-2 text-[11.5px] text-white/60" role="status">No AniList titles found</p>
        ) : search.kind === "error" ? (
          <p role="alert" className="px-2 py-2 text-[11.5px] leading-snug text-rose-200">{search.message}</p>
        ) : null}
      </div>
      {hasPick && (
        <>
          <div className="aura-al-fm-sep mx-2 my-1" aria-hidden />
          <button
            type="button"
            data-fm-stop=""
            onClick={pickAutomatic}
            className="aura-glass-row aura-al-btn px-2.5 py-1.5 rounded-[10px] text-left text-[12.5px] text-white/85"
          >
            Use automatic match
          </button>
        </>
      )}
    </div>
  );
}
