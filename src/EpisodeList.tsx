// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// EpisodeList: the Detail page's episode scroller. A long list is windowed.
//
// One Piece in Seasons view is one list of about 1200 rows. All mounted, every
// layout was O(rows) and the list scrolled at 44 fps on a 240 Hz display. Past
// WINDOW_OVER rows only the ones near the view are mounted, between two spacers
// that hold the height of the rest. A shorter list mounts every row, as it
// always did.
//
//   - Rows are ONE height (a 90 px thumb plus padding; the text column is
//     shorter), so a row's place is `top + index * pitch`. The pitch is measured
//     from a mounted row.
//   - The window is state of THIS component, so a scroll re-renders neither the
//     panel nor a row that stays mounted.
//   - The focused row stays mounted with a neighbour on each side, wherever the
//     list is scrolled: Tab, Shift+Tab and a menu handing focus back still work.
//   - Children go in ONE keyed array in list order, so a row that changes from
//     "in the window" to "kept for focus" keeps its element (and the focus).
//   - No `content-visibility` here: measured worse (ui-performance.md).

import {
  useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type HTMLAttributes, type ReactElement, type ReactNode, type Ref,
} from "react";
import { flushSync } from "react-dom";

const WINDOW_OVER = 120;
/** Rows mounted past each edge of the view. */
const OVERSCAN = 10;
/** The row pitch, the gap inside it and the list's top padding, in px, until a
 *  real row has been measured. */
const ESTIMATE = { pitch: 124, gap: 6, top: 12 };

/** Row indexes, `end` exclusive. */
interface Range { start: number; end: number }

export interface EpisodeListControl {
  /** Put the row of `id` at the top of the list (null: the top of the list
   *  itself). False when the list has no such row. `paint`: the caller is not
   *  inside a React commit (a timer, a frame callback), so the rows have to be
   *  mounted here to be there in this frame. */
  land(id: string | null, paint?: boolean): boolean;
}

/** A row's offset inside a scroll list, from the top of its scrolled content.
 *  Measured from the rects, so it holds whether or not the list is the row's
 *  offsetParent (the list is `relative` since round 11, for its droplet). */
function rowOffsetIn(list: HTMLElement, row: HTMLElement): number {
  // Rects include ancestor transforms, and the page opens under a scale (the
  // card-to-page grow, or 0.96): the landing runs during it, so the rect delta
  // is the layout offset times that scale. offsetHeight / rect height undoes
  // it (translation cancels in the delta).
  const lr = list.getBoundingClientRect();
  const k = lr.height > 0 ? list.offsetHeight / lr.height : 1;
  return (row.getBoundingClientRect().top - lr.top) * k + list.scrollTop;
}

export default function EpisodeList<T extends { id: string }>({
  items, renderRow, control, children, style, ...rest
}: {
  items: readonly T[];
  /** One row: keyed by the item's id, with that id as `data-episode-id` on its
   *  root. `windowed`: the row can unmount and mount again as the list scrolls. */
  renderRow: (item: T, windowed: boolean) => ReactElement;
  control: Ref<EpisodeListControl>;
  /** Drawn before the rows and scrolled with them (the hover droplet). */
  children?: ReactNode;
} & HTMLAttributes<HTMLDivElement>) {
  const listRef = useRef<HTMLDivElement>(null);
  const windowed = items.length > WINDOW_OVER;
  const [geo, setGeo] = useState(ESTIMATE);
  const [range, setRange] = useState<Range>({ start: 0, end: 2 * OVERSCAN });
  const [focusId, setFocusId] = useState<string | null>(null);

  // What is on screen, for the handlers below. First, so the effects after it
  // read this commit.
  const shown = useRef({ items, windowed, geo, range });
  useLayoutEffect(() => { shown.current = { items, windowed, geo, range }; });

  const measure = useCallback(() => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(":scope > [data-episode-id]");
    if (!list || !row) return;
    const cs = getComputedStyle(list);
    // The laid-out height, unrounded and without the page's opening scale.
    const height = parseFloat(getComputedStyle(row).height);
    if (!(height > 0)) return;
    const gap = parseFloat(cs.rowGap) || 0;
    const next = { pitch: height + gap, gap, top: parseFloat(cs.paddingTop) || 0 };
    const cur = shown.current.geo;
    if (Math.abs(next.pitch - cur.pitch) < 0.01 && next.gap === cur.gap && next.top === cur.top) return;
    shown.current = { ...shown.current, geo: next };
    setGeo(next);
  }, []);

  /** Mount the rows around where the list is scrolled. With `paint`, rows in
   *  view that are not mounted yet are in this frame, never a blank one. */
  const place = useCallback((paint = false) => {
    const list = listRef.current;
    const { items: rows, windowed: on, geo: g, range: mounted } = shown.current;
    if (!list || !on) return;
    const at = (list.scrollTop - g.top) / g.pitch;
    const first = Math.min(rows.length, Math.max(0, Math.floor(at)));
    const last = Math.min(rows.length, Math.max(first, Math.ceil(at + list.clientHeight / g.pitch)));
    const next = { start: Math.max(0, first - OVERSCAN), end: Math.min(rows.length, last + OVERSCAN) };
    const move = () => setRange((r) => (r.start === next.start && r.end === next.end ? r : next));
    if (paint && (first < mounted.start || last > mounted.end)) flushSync(move);
    else move();
  }, []);

  useLayoutEffect(() => {
    if (!windowed) return;
    measure();
    place();
  }, [windowed, items, geo, measure, place]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!windowed || !list) return;
    const onScroll = () => place(true);
    list.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(() => { measure(); place(true); });
    ro.observe(list);
    return () => {
      list.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [windowed, measure, place]);

  useImperativeHandle(control, () => ({
    land(id, paint = false) {
      const list = listRef.current;
      if (!list) return false;
      const { items: rows, windowed: on, geo: g } = shown.current;
      if (id === null) {
        list.scrollTop = 0;
      } else if (on) {
        const index = rows.findIndex((v) => v.id === id);
        if (index < 0) return false;
        list.scrollTop = g.top + index * g.pitch;
      } else {
        const row = list.querySelector<HTMLElement>(`[data-episode-id="${CSS.escape(id)}"]`);
        if (!row) return false;
        list.scrollTop = rowOffsetIn(list, row);
      }
      place(paint);
      return true;
    },
  }), [place]);

  // Scrolling re-renders this component alone, so `renderRow` is the same one:
  // a row's element is built once and React skips every row that stays mounted.
  const built = useMemo(() => new Map<T, ReactElement>(), [renderRow, windowed]);
  const rowOf = (item: T): ReactElement => {
    let el = built.get(item);
    if (!el) built.set(item, el = renderRow(item, windowed));
    return el;
  };

  const focusIndex = useMemo(
    () => (windowed && focusId ? items.findIndex((v) => v.id === focusId) : -1),
    [items, windowed, focusId],
  );

  const rows: ReactElement[] = [];
  if (!windowed) {
    for (const item of items) rows.push(rowOf(item));
  } else {
    const count = items.length;
    let drawn = 0;
    // A spacer sits between two flex gaps, or a gap and the list's padding, so
    // it is one gap short of the rows it stands for. `shrink-0`: an empty flex
    // item would give its height up.
    const spaceTo = (index: number, key: string) => {
      if (index <= drawn) return;
      const height = (index - drawn) * geo.pitch - geo.gap;
      rows.push(<div key={key} aria-hidden className="shrink-0" style={{ height }} />);
      drawn = index;
    };
    const draw = (r: Range, gapKey: string) => {
      spaceTo(r.start, gapKey);
      for (; drawn < r.end; drawn += 1) rows.push(rowOf(items[drawn]));
    };
    // Clamped: the list may have just swapped to a shorter one.
    let main = { start: Math.min(range.start, count), end: Math.min(range.end, count) };
    let above: Range | null = null;
    let below: Range | null = null;
    if (focusIndex >= 0) {
      const kept = { start: Math.max(0, focusIndex - 1), end: Math.min(count, focusIndex + 2) };
      if (kept.end < main.start) above = kept;
      else if (kept.start > main.end) below = kept;
      else main = { start: Math.min(kept.start, main.start), end: Math.max(kept.end, main.end) };
    }
    if (above) draw(above, "space-top");
    draw(main, above ? "space-above" : "space-top");
    if (below) draw(below, "space-below");
    spaceTo(count, "space-end");
  }

  return (
    <div
      {...rest}
      ref={listRef}
      onFocus={windowed ? (e) => {
        const id = e.target.closest("[data-episode-id]")?.getAttribute("data-episode-id");
        if (id) setFocusId(id);
      } : undefined}
      // The spacers keep every row where it was: anchoring would move it twice.
      style={windowed ? { ...style, overflowAnchor: "none" } : style}
    >
      {children}
      {rows}
    </div>
  );
}
