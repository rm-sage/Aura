// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { useNotifications, type Notification } from "./NotificationsContext";
import NotificationsPanel, {
  NotifThumb,
  RailBridge,
  notifDetail,
  notifPosterUrl,
  notifTitle,
  railPopupTop,
  rowMidY,
} from "./NotificationsPanel";
import { nudgeReleasePoller } from "./releaseSearch";
import { loadAuraSettings } from "./auraSettings";
import type { LibraryItem } from "./types";
import RailRow, { RailPopup } from "./RailRow";
import { CHROME_TOP_PX, RAIL_POPUP_GAP_PX, useRailAnchor, type RailAnchor } from "./railLayout";
import { usePopPresence } from "./popPresence";
import { playRepeat } from "./AppToast";
import { reducedMotionActive } from "./glassStyle";
import { armLength, armPath, armPoint, armRadius, fuseEase, fuseSurge, starTwinkle } from "./notifFuse";

// ---------------------------------------------------------------------------
// NotificationsBell: the rail's "Notifications" row (its TOP row since round
// 12, NavSidebar), plus the two surfaces that grow out of it (round 10):
//
//   - the side sheet (NotificationsPanel), opened by the row;
//   - the ARRIVAL BUBBLE: when something new lands with the sheet closed, a
//     compact preview (poster, title, one line) grows out of the row to the
//     right (top flush with the rail's top, growing downward), holds, and
//     retracts back into it. Arrivals in quick succession
//     MERGE into it (a count and AppToast's repeat bump), never stack.
//     Clicking it opens the sheet at that item.
//
// Both seat themselves beside the rail, top flush with the rail's top
// (railLayout `useRailAnchor`, NotificationsPanel `railPopupTop`), grow
// downward from the row's middle on the rail's edge,
// and are portalled out of the rail (RailPopup) so its backdrop-filter neither
// positions nor clips them. A light bridge (RailBridge) ties the bubble to the
// row; the sheet has none (round 17, user's call).
//
// The row itself: an unread count badge, a very faint STATIC wash while a
// dismissable item is unread (nothing loops), and on each arrival one accent
// light sweep across the row with the badge popping in sync.
//
// Click-out: a global mousedown listener with `closest()` checks for the row or
// the sheet via data attributes (and spares the context menu).
// ---------------------------------------------------------------------------

/** The sheet's close transition (styles/glass-notify.css `.aura-notif-sheet`).
 *  usePopPresence keeps it mounted this long after a close. */
const PANEL_CLOSE_MS = 220;
/** Refresh-button cooldown: respects the cloud's per-IP nudge rate limit. */
const REFRESH_COOLDOWN_MS = 2000;
/** The row's arrival shimmer (styles/glass-notify.css `aura-notif-sweep`, 440 ms) and a little over. */
const SWEEP_MS = 520;

const NO_IDS: ReadonlySet<string> = new Set();

export default function NotificationsBell({ library }: { library: LibraryItem[] }) {
  const {
    notifications, unreadCount, popup, popupCount, popupHold, dismissPopup, markRead, markAllRead,
  } = useNotifications();
  const [open, setOpen] = useState(false);
  /** Unread when the sheet opened (see NotificationsPanel `newIds`). */
  const [newIds, setNewIds] = useState<ReadonlySet<string>>(NO_IDS);
  /** The item the sheet should land on (from the bubble). */
  const [focusId, setFocusId] = useState<string | null>(null);
  const rowRef = useRef<HTMLButtonElement | null>(null);
  const badgeRef = useRef<HTMLSpanElement | null>(null);

  const openPanel = useCallback((at?: string) => {
    setNewIds(new Set(notifications.filter((n) => !n.read && !n.dismissed).map((n) => n.id)));
    setFocusId(at ?? null);
    setOpen(true);
  }, [notifications]);

  const requestClose = useCallback(() => {
    // Focus inside the sheet goes back to the row, not to <body>.
    const panel = document.querySelector("[data-notifications-panel]");
    if (panel && panel.contains(document.activeElement)) {
      rowRef.current?.focus({ preventScroll: true });
    }
    setOpen(false);
  }, []);

  const togglePanel = useCallback(() => {
    if (open) requestClose();
    else openPanel();
  }, [open, openPanel, requestClose]);

  // Opening the sheet is a global mark-read: whatever the user sees there counts
  // as seen for the badge (the sheet keeps its own `newIds` snapshot to mark
  // them). In an effect on the open transition, NOT inside a state updater:
  // updaters run during render, and a NotificationsProvider setstate there fired
  // React's "Cannot update NotificationsProvider while rendering" warning.
  useEffect(() => {
    if (open) markAllRead();
  }, [open, markAllRead]);
  // The user is looking: no bubble while the sheet is open, and one that was
  // pending (a coalesce timer, the suppression queue) must not float up after
  // it closes.
  useEffect(() => {
    if (open) dismissPopup({ pending: true });
  }, [open, popup, dismissPopup]);

  const popupActive = popup && !open ? popup : null;
  // While the Home search focus dim is up the bubble waits (retracted), so it
  // never floats bright over a dim that exists to focus the search.
  const searchDim = useSearchDim(!!popupActive);
  // A modal dialog over the page (a row's or Continue Watching's View all, a
  // confirm dialog, the update popup, the Settings changelog): the bubble waits
  // for it, since it would sit hidden behind the dialog. Any new overlay that
  // covers the rail must carry `aria-modal="true"` to be held the same way.
  // Watched only while nothing else holds the bubble (no page / window hold
  // and no search dim): the dim already keeps it waiting, and the observer's
  // per-frame document query would run for nothing while the search re-renders.
  const modalOpen = useModalOpen(!!popupActive && popupHold === "none" && !searchDim);
  // The bubble shows on any page while the rail is visible (NotificationsContext
  // `popupHold`: held under a Detail page, in playback, with the window hidden)
  // and no search dim or modal dialog is up; otherwise one already up waits
  // retracted.
  const suspended = searchDim || modalOpen || popupHold !== "none";
  // Where the sheet and the bubble seat themselves, measured only while one of
  // them is up (a held bubble is measured when it grows: the rail is hidden in
  // playback, and a rect read then is all zeros). Declared BEFORE
  // usePopPresence (its layout effect must batch into the same render as the
  // mount).
  const anchor = useRailAnchor(rowRef, open || (!!popupActive && !suspended));
  const sheet = usePopPresence<HTMLDivElement>(open, PANEL_CLOSE_MS);

  // A poster per item: the scanner stamps `data.poster`; older entries find it
  // in the library. The map is built only while a surface needs it.
  const needPosters = sheet.render || (!!popupActive && !suspended);
  const libPosters = useMemo(() => {
    if (!needPosters) return null;
    const m = new Map<string, string | null>();
    for (const it of library) if (it.id) m.set(it.id, it.poster);
    return m;
  }, [library, needPosters]);
  const posterOf = useCallback(
    (n: Notification) => notifPosterUrl(n, (id) => libPosters?.get(id)),
    [libPosters],
  );

  // A dismissable unread item (the always-pinned `update` kind never counts:
  // it has its own surface) leaves a very faint static wash on the row.
  const hasDismissableUnread =
    !open && notifications.some((n) => !n.read && !n.dismissed && n.kind !== "update");

  // Click-outside / Escape closes the sheet.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest?.("[data-notifications-panel]")) return;
      if (target.closest?.("[data-notifications-bell]")) return;
      if (target.closest?.("[data-aura-context-menu]")) return;
      requestClose();
    };
    // Capture phase, and stopped there: the window-level Escape handlers (App's,
    // the catalog page's) would otherwise close the page under the sheet too.
    // The search chord (searchHotkey.ts) closes the sheet and is NOT stopped:
    // the sheet can cover the search box, and the closed sheet goes
    // click-through before the hotkey's bubble listener looks for the box.
    const onKey = (e: KeyboardEvent) => {
      if (isSearchChord(e)) { requestClose(); return; }
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      requestClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, requestClose]);

  // Manual library refresh, folded into the sheet header. Same semantics as the
  // old standalone button (release-search-spec §6.2 path 3): fire
  // aura:library-changed, nudge the cloud poller per tt item, re-batch after
  // 30 s. Short cooldown guards the cloud per-IP nudge rate limit.
  const [refreshCooldown, setRefreshCooldown] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const later = useCallback((fn: () => void, ms: number) => {
    const t = setTimeout(() => { timersRef.current.delete(t); fn(); }, ms);
    timersRef.current.add(t);
  }, []);
  useEffect(() => () => {
    for (const t of timersRef.current) clearTimeout(t);
    timersRef.current.clear();
  }, []);
  useEffect(() => {
    if (!refreshCooldown) return;
    const t = setTimeout(() => setRefreshCooldown(false), REFRESH_COOLDOWN_MS);
    return () => clearTimeout(t);
  }, [refreshCooldown]);
  const handleRefresh = useCallback(() => {
    if (refreshCooldown) return;
    setRefreshCooldown(true);
    setRefreshing(true);
    later(() => setRefreshing(false), REFRESH_COOLDOWN_MS);
    window.dispatchEvent(new CustomEvent("aura:library-changed"));
    if (loadAuraSettings().releaseSearchEnabled) {
      for (const it of library) {
        if (!it.id || !it.id.startsWith("tt")) continue;
        const t = (it.media_type ?? "").toLowerCase();
        const mt: "series" | "movie" | undefined =
          t === "movie" ? "movie"
            : (t === "series" || t === "anime") ? "series"
            : undefined;
        if (!mt) continue;
        nudgeReleasePoller(it.id, mt);
      }
      // Re-batch after 30 s so the cloud's freshly-polled signals propagate
      // into the local store without waiting for the next library mutation.
      later(() => {
        window.dispatchEvent(new CustomEvent("aura:library-changed"));
      }, 30_000);
    }
  }, [refreshCooldown, library, later]);

  // ARRIVAL on the row: the badge pops and one light shimmer runs across the
  // row, the FIRST link of the chain (glass-notify.css "The chain"): it runs
  // out at the rail's edge as the bridge's spark lights, the beam crosses to
  // the bubble and the fuse ignites there (RIM_LAND_MS). Every new content
  // (an arrival, a merge, a showing after a hold) replays the chain from the
  // top, so the shimmer restarts too: the animation name alternates (`is-b`),
  // which restarts a CSS animation without a frame off.
  const [sweep, setSweep] = useState(0);
  const sweepT = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastArrival = useRef<string | null>(null);
  const arrivalKey = popupActive && !suspended ? popupContentKey(popupActive, popupCount) : null;
  useEffect(() => {
    if (!arrivalKey) { lastArrival.current = null; return; }
    if (arrivalKey === lastArrival.current) return;
    lastArrival.current = arrivalKey;
    popBadge(badgeRef.current);
    setSweep((g) => (g % 2) + 1);
    if (sweepT.current != null) clearTimeout(sweepT.current);
    sweepT.current = setTimeout(() => { sweepT.current = null; setSweep(0); }, SWEEP_MS);
  }, [arrivalKey]);
  useEffect(() => () => {
    if (sweepT.current != null) clearTimeout(sweepT.current);
  }, []);

  // Screen readers: ONE persistent live region (always mounted, so the first
  // arrival is announced too: a region inserted with its text already in it is
  // not read). Written on each arrival, merge or re-word, when the bubble shows.
  const [announce, setAnnounce] = useState("");
  const announceKey = popupActive && !suspended ? popupContentKey(popupActive, popupCount) : null;
  useEffect(() => {
    if (!announceKey || !popupActive) return;
    const more = popupCount > 1 ? ` ${popupCount} new notifications.` : "";
    setAnnounce(`New notification: ${notifTitle(popupActive)}. ${notifDetail(popupActive)}.${more}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [announceKey]);

  // Format the count badge: "9+" caps 10..999 uniformly.
  const badgeText = unreadCount > 9 ? "9+" : String(unreadCount);

  return (
    <>
      <RailPopup>
        {sheet.render && (
          <NotificationsPanel
            anchor={anchor}
            visible={sheet.visible}
            panelRef={sheet.ref}
            onClose={requestClose}
            newIds={newIds}
            focusId={focusId}
            posterOf={posterOf}
            onRefresh={handleRefresh}
            refreshing={refreshing}
            refreshDisabled={refreshCooldown}
          />
        )}
        {popupActive && (
          <ArrivalBubble
            anchor={anchor}
            notification={popupActive}
            count={popupCount}
            poster={posterOf(popupActive)}
            onOpen={() => {
              // The panel lands on this item; the snapshot in openPanel still
              // sees it unread (this markRead lands after).
              openPanel(popupActive.id);
              markRead(popupActive.id);
              dismissPopup();
            }}
            onGone={() => dismissPopup()}
            suspended={suspended}
            dropIfSeen={popupHold === "page"}
            focusRow={() => rowRef.current?.focus({ preventScroll: true })}
          />
        )}
      </RailPopup>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announce}</span>
      <RailRow
        ref={rowRef}
        label="Notifications"
        ariaLabel={unreadCount > 0
          ? `Notifications (${unreadCount} unread)`
          : "Notifications"}
        ariaExpanded={open}
        active={open}
        onClick={togglePanel}
        // data-notifications-bell is a CONTRACT: the outside-click guard finds
        // this node by selector.
        extraProps={{ "data-notifications-bell": true }}
        className={[
          hasDismissableUnread ? "aura-notif-unread" : "",
          sweep ? "aura-notif-arrive" : "",
          sweep === 2 ? "is-b" : "",
        ].filter(Boolean).join(" ") || undefined}
        icon={<BellIcon className="h-5 w-5" />}
        tail={unreadCount > 0 ? (
          <span ref={badgeRef} aria-hidden className="aura-rail-unread aura-bell-badge-pop">
            {badgeText}
          </span>
        ) : undefined}
      />
    </>
  );
}

/** The badge's arrival pop (a WAAPI scale on the bouncy spring). Skipped while
 *  its own mount pop (aura-bell-badge-pop) is still running, so a 0 -> 1 badge
 *  pops once, and under reduced motion. */
function popBadge(el: HTMLElement | null) {
  if (!el || typeof el.animate !== "function" || reducedMotionActive()) return;
  if (el.getAnimations().some((a) => a.playState === "running")) return;
  const spring = getComputedStyle(document.documentElement)
    .getPropertyValue("--aura-spring-bouncy").trim() || "cubic-bezier(0.34, 1.4, 0.64, 1)";
  const frames = (settle: string): Keyframe[] => [
    { scale: "1", easing: "cubic-bezier(0.3, 0.7, 0.4, 1)" },
    { scale: "1.3", offset: 0.22, easing: settle },
    { scale: "1" },
  ];
  try {
    el.animate(frames(spring), { duration: 520 });
  } catch {
    try { el.animate(frames("cubic-bezier(0.34, 1.4, 0.64, 1)"), { duration: 520 }); } catch { /* no WAAPI */ }
  }
}

/** What the bubble shows, as one key: the id, the merged count AND the
 *  wording. The same id re-added with new text (a scrobble alert re-worded
 *  under its fixed id, a re-raised notice) keeps the id and the count
 *  (NotificationsContext `shownIdsRef`), so an id + count key never saw it:
 *  an update during the retract was thrown away, one mid-hold got only the
 *  rest of the old hold, and the new text was never announced. Pure on the
 *  notification (no clock), so a re-render never changes it. */
function popupContentKey(n: Notification, count: number): string {
  return `${n.id}#${count}#${n.kind}\n${notifTitle(n)}\n${notifDetail(n)}`;
}

// ---------------------------------------------------------------------------
// ArrivalBubble
// ---------------------------------------------------------------------------

/** How long the bubble holds before it retracts (the user's "after about
 *  10 s, collapse the popup into the bell", halved to 5 s in round 17 as it
 *  lingered). Pointer or keyboard focus on it PAUSES the hold (the fuse stops
 *  where it is, its star keeps twinkling); letting go resumes it with exactly
 *  the time it had left (the user, 2026-12-05: never a fresh grace), but never
 *  less than BUBBLE_RESUME_MIN_MS, so a late hover does not end in the card
 *  vanishing the moment the pointer leaves. The fuse always ends as the
 *  retract starts. A merge restarts the full hold. */
const BUBBLE_HOLD_MS = 5_000;
const BUBBLE_RESUME_MIN_MS = 1_500;
/** Its retract transition (styles/glass-notify.css `.aura-notif-bubble`). */
const BUBBLE_EXIT_MS = 300;
/** Shown this long (in total, since its content last changed) the bubble
 *  counts as SEEN: a Detail page or playback then drops it instead of showing
 *  it again on the way back. Shorter, it waits retracted and grows again once
 *  the rail is visible. */
const BUBBLE_SEEN_MS = 1_500;

// The HOLD RIM: the bubble's visible timer, a lit FUSE (glass-notify.css "The
// hold rim", the geometry and curves in notifFuse.ts). One chained light: the
// arrival shimmer runs across the Notifications row, sparks on the rail's
// edge, the bridge's beam crosses the gap and lands on the middle of the
// bubble's left edge (the bubble is centred on the row), and there the fuse
// ignites: two mirrored arms burn round the top and the bottom, each with a
// twinkling star at its tip, and meet on the right edge's middle as the hold
// runs out (the retract starts that very moment). Driven by `createRimDriver`
// from the hold's own effect: every burn starts and pauses with the hold
// timeout.

/** One write of the rim about every 33 ms (30 a second: a slow drift never
 *  moves per display frame, frontend-ui.md "Home performance"), once a second
 *  under reduced motion (a stepped indicator, no star). Paced inside an
 *  animation frame, never by a timer (see createRimDriver). */
const RIM_STEP_MS = 33;
const RIM_STEP_REDUCED_MS = 1_000;
/** Taken off the step when gating on frame times, so a frame time that reads
 *  a fraction short never pushes a step one frame later (33.3 ms at 60 Hz
 *  read as 32.9 would make it three frames instead of two). */
const RIM_STEP_SLACK_MS = 2;
/** The fuse's crisp CORE behind each tip: stacked dashes ending at the tip,
 *  each shorter and brighter than the one under it, so the light ramps up to
 *  a white hot point (the taper behind the star). Roughly geometric, so no
 *  single step reads as an edge. CSS px along the outline, longest first. */
const RIM_FUSE_PX = [84, 66, 52, 41, 32, 25, 19, 14, 10, 7, 4] as const;
/** The wide, faint HALO behind each tip (blurred, NOT clipped: it bleeds past
 *  the bubble's edge). CSS px along the outline. */
const RIM_HALO_PX = 40;
/** When the chain reaches the bubble (glass-notify.css: the row's shimmer
 *  440 ms, the bridge's beam drawn 420 to 560 ms): a FULL hold keeps the fuse
 *  unlit and at zero length until then, so it ignites as the beam lands. */
const RIM_LAND_MS = 560;
/** The star's ignition fade, and the flash that rides on it. */
const RIM_IGNITE_MS = 180;
const RIM_LAND_FLASH_MS = 420;
/** A merge fades the lit fuse out over this long before the new hold's burn
 *  starts from empty (inside RIM_LAND_MS, so the new burn is still at zero). */
const RIM_RESET_MS = 150;
/** The tips MEET this long before the hold's timeout (the burn ends early by
 *  it), so the merge flare on the right edge's middle (`data-met`,
 *  glass-notify.css "The meeting") blooms and settles before the retract fades
 *  the rim with the bubble. Not under reduced motion (no flare there). */
const RIM_MEET_MS = 280;

/** The device pixel ratio's one-device-pixel hairline in CSS px (two device
 *  px from 200%), the cursor light's rim rule (frontend-ui.md "The rim is a
 *  hairline"): a 1.5 CSS px stroke read as a soft band at 125% and 150%. */
function rimStrokePx(): number {
  const dpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
  return Math.max(1, Math.floor(dpr)) / dpr;
}

/** The padding box (w x h), its inner corner radius, the top border, the
 *  border-box height (`oh`, which centres the bubble on the row) and one
 *  device pixel in CSS px (`sw`, rimStrokePx). */
type RimBox = { w: number; h: number; r: number; bt: number; oh: number; sw: number };
type RimPaths = { w: number; h: number; R: number; top: string; bottom: string; fuse: number[]; halo: number };

/** The two arms (notifFuse `armPath`) in the bubble's PADDING box, mirror
 *  images about its middle, so they are the same length and run in step. The
 *  bubble is centred on the Notifications row, so the beam lands exactly where
 *  both start: no stem (the few px of line the old top-aligned bubble needed
 *  read as a stray vertical line, 2026-12-05). Drawn with `pathLength` 100;
 *  the fuse and halo lengths are returned in those units. The CORE strokes run
 *  ON the padding box's outline two device pixels wide (`--nb-rim-w`) under a
 *  clip to the padding box's rounded rect, which cuts the outer half exactly
 *  (an SVG clip, antialiased once on the arcs): the first device pixel inside
 *  the border, the cursor light's rim recipe (frontend-ui.md "The rim is a
 *  hairline"). The halo and the stars are not clipped. */
function rimPaths({ w, h, r }: RimBox): RimPaths | null {
  if (w < 4 || h < 4) return null;
  const R = armRadius(w, h, r);
  const len = armLength(w, h, R);
  const unit = (px: number) => (len > 0 ? Math.min(50, (100 * px) / len) : 0);
  return {
    w, h, R,
    top: armPath(w, h, R, false),
    bottom: armPath(w, h, R, true),
    fuse: RIM_FUSE_PX.map(unit),
    halo: unit(RIM_HALO_PX),
  };
}

/** The bubble's padding box, inner corner radius and border-box height,
 *  re-read only when its layout size changes (ResizeObserver; the grow and the
 *  merge bump are transforms, which scale the rim with the bubble and need no
 *  re-read) or the display scale does (the stroke is one device pixel). */
function useRimBox(ref: { current: HTMLElement | null }): RimBox | null {
  const [box, setBox] = useState<RimBox | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // The last border-box size the observer reported (a scale change re-reads
    // with it: a rect would include the grow's transform).
    let size: { w: number; h: number } | null = null;
    const measure = () => {
      const cs = getComputedStyle(el);
      const bl = parseFloat(cs.borderLeftWidth) || 0;
      const br = parseFloat(cs.borderRightWidth) || 0;
      const bt = parseFloat(cs.borderTopWidth) || 0;
      const bbw = parseFloat(cs.borderBottomWidth) || 0;
      const outerW = size ? size.w : el.offsetWidth;
      const outerH = size ? size.h : el.offsetHeight;
      const q = (n: number) => Math.round(n * 4) / 4;
      const next = {
        w: q(outerW - bl - br),
        h: q(outerH - bt - bbw),
        r: q(Math.max(0, (parseFloat(cs.borderTopLeftRadius) || 0) - bl)),
        bt: q(bt),
        oh: q(outerH),
        sw: rimStrokePx(),
      };
      // flushSync: a ResizeObserver callback runs after layout and before
      // paint, but outside a React event its update would render in a later
      // task, after the frame is painted: that frame showed the new box with
      // the old paths (and, since the bubble centres on the row by its
      // height, at the old top). Only real layout size or scale changes get
      // here, never per frame. measure() is never called from an effect
      // (flushSync there no-ops and warns).
      flushSync(() => {
        setBox((prev) => (prev && prev.w === next.w && prev.h === next.h && prev.r === next.r
          && prev.bt === next.bt && prev.oh === next.oh && prev.sw === next.sw ? prev : next));
      });
    };
    const ro = new ResizeObserver((entries) => {
      const bb = entries[entries.length - 1].borderBoxSize?.[0];
      if (bb) size = { w: bb.inlineSize, h: bb.blockSize };
      measure();
    });
    ro.observe(el);
    // A display scale change (a monitor move, a zoom): re-measure, re-armed
    // for the new ratio each time.
    let mq: MediaQueryList | null = null;
    const onScale = () => { arm(); measure(); };
    const arm = () => {
      mq?.removeEventListener("change", onScale);
      mq = typeof window.matchMedia === "function"
        ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
        : null;
      mq?.addEventListener("change", onScale);
    };
    arm();
    return () => {
      ro.disconnect();
      mq?.removeEventListener("change", onScale);
    };
  }, [ref]);
  return box;
}

/** The rim's driver (one per bubble). It owns the ONLY clock that writes the
 *  rim: `--nb-rim` (the fuse's reach, notifFuse `fuseEase` of the burn's time),
 *  `--nb-sx` / `--nb-sy` (the top tip; the bottom star is drawn mirrored),
 *  `--nb-surge` (corners, the last stretch, the landing flash), `--nb-ignite`
 *  and the star's twinkle (`--nb-tw`, `--nb-fl`). A PAUSE stops only the burn:
 *  the star keeps twinkling (the user, 2026-12-05: "do NOT freeze the
 *  star-like pulse"), and the IGNITION runs on its own clock (`landAt`, when
 *  the chain lands), so a bubble hovered before the beam lands, or a merge
 *  under the pointer, still lights as the chain arrives. Paced in an
 *  animation frame gated by time (glassGlint's SCROLL_STEP_MS pattern), never
 *  a setInterval: an interval drifts against the frame grid, so its writes
 *  landed unevenly spaced. rAF stops on its own while the document is hidden;
 *  the twinkle holds still while the page scrolls (`data-aura-scrolling`).
 *  Nothing ticks while the svg is not rendered (High Contrast). */
type RimDriver = {
  /** Burn from `fromU` (0..1 of the burn's time) to 1 over `ms` (the hold's
   *  own timeout). The burn holds at `fromU` until the chain lands: `lead`
   *  schedules that landing when none is scheduled yet (a full hold); a
   *  landing already scheduled (a merge, a pause before it landed) is kept. */
  run: (fromU: number, ms: number, lead: number) => void;
  /** Stops the burn where it is (written exactly) and keeps the star alive;
   *  `lead` schedules the landing if none is (a showing that starts held).
   *  Returns the burn's time reached (0..1). */
  pause: (lead?: number) => number;
  /** The hold time (ms) the last paused run had left, or null when no run
   *  happened since the last showing or merge (the next hold is a full one). */
  remaining: () => number | null;
  /** Nothing ticks (not shown, leaving); the next showing lands afresh. */
  idle: () => void;
  /** New content (a merge): the chain lands again at `at` (performance.now()
   *  time), or, with null, at the next showing (the bubble is collapsed).
   *  Forgets the time left. Called at once; `reset` may follow later. */
  arm: (at: number | null) => void;
  /** Back to an empty, unlit fuse on screen (a merge, after its fade-out). */
  reset: () => void;
  setGeometry: (g: { w: number; h: number; R: number } | null) => void;
  /** Live again after a dispose (StrictMode's simulated unmount in dev runs
   *  the cleanup, then the setup again, on the SAME driver: its ref survives). */
  attach: () => void;
  dispose: () => void;
};

function createRimDriver(getEl: () => SVGSVGElement | null): RimDriver {
  let mode: "idle" | "run" | "paused" = "idle";
  let u = 0;
  let fromU = 0;
  let start = 0;
  let wait = 0;
  let span = 1;
  // When the chain lands and the fuse ignites (performance.now() time):
  // Infinity = not scheduled (unlit), -Infinity = lit long ago.
  let landAt = Infinity;
  // When the running hold's timeout fires, and what a pause left of it.
  let endAt = 0;
  let left: number | null = null;
  let geom: { w: number; h: number; R: number } | null = null;
  let raf = 0;
  let lastT = -1;
  // Whether `data-met` (the tips have met) is on the svg.
  let metOn = false;
  // Set by dispose(): nothing may start the loop again (a hold cleanup calls
  // pause() after the unmount disposed the driver); cleared by attach().
  let disposed = false;
  const cache = new Map<string, string>();
  const reduced = () => reducedMotionActive();
  // The svg is not rendered (High Contrast hides it): nothing to tick. Read
  // only when a run or pause starts, never per frame.
  const hidden = () => {
    const el = getEl();
    return !!el && el.getClientRects().length === 0;
  };
  const schedule = (now: number, lead: number) => {
    if (landAt !== Infinity) return;
    landAt = reduced() || lead <= 0 ? -Infinity : now + lead;
  };

  const set = (el: SVGSVGElement, name: string, v: string) => {
    if (cache.get(name) === v) return;
    cache.set(name, v);
    el.style.setProperty(name, v);
  };
  // The burn's time at `now`, the ignition and the landing flash. Under
  // reduced motion `ahead` samples the END of the current one-second step,
  // so the arms close the outline during the final step and hold there until
  // the retract (sampling the step's start left the last second about a fifth
  // of the outline short).
  const sample = (now: number, ahead: boolean) => {
    const since = now - landAt;
    const ignite = Math.min(1, Math.max(0, since / RIM_IGNITE_MS));
    const flash = since < 0 ? 0 : Math.max(0, 1 - since / RIM_LAND_FLASH_MS);
    if (mode !== "run") return { u, ignite, flash };
    const el = now - start;
    const t = ahead ? (Math.round(el / RIM_STEP_REDUCED_MS) + 1) * RIM_STEP_REDUCED_MS : el;
    const k = Math.min(1, Math.max(0, (t - wait) / span));
    return { u: fromU + (1 - fromU) * k, ignite, flash };
  };
  const write = (now: number) => {
    const el = getEl();
    if (!el) return;
    const r = reduced();
    const s = sample(now, r);
    if (!el.hasAttribute("data-resetting")) {
      const p = fuseEase(s.u);
      set(el, "--nb-rim", (Math.round(p * 1000) / 1000).toString());
      set(el, "--nb-ignite", s.ignite.toFixed(2));
      if (geom) {
        const pt = armPoint(geom.w, geom.h, geom.R, p);
        set(el, "--nb-sx", pt.x.toFixed(2));
        set(el, "--nb-sy", pt.y.toFixed(2));
        set(el, "--nb-surge", Math.max(fuseSurge(pt.corner, p), s.flash).toFixed(2));
      }
      // The two tips have met on the right edge: the merge flare plays (a
      // CSS animation, once per meeting) and the stars give way to it. Only
      // at the end of a RUNNING burn: a pause (a hover in the last
      // RIM_MEET_MS) brings the stars back, twinkling at the meeting point,
      // and the resumed burn (from 1) meets again at its own end, replaying
      // the flare just before the retract.
      const met = !r && mode === "run" && now - start >= wait + span;
      if (met !== metOn) { metOn = met; el.toggleAttribute("data-met", met); }
    }
    if (!r && !document.documentElement.hasAttribute("data-aura-scrolling")) {
      const tw = starTwinkle(now);
      set(el, "--nb-tw", tw.tw.toFixed(2));
      set(el, "--nb-fl", tw.fl.toFixed(2));
    }
  };
  const tick = (t: number) => {
    if (disposed) { raf = 0; return; }
    raf = requestAnimationFrame(tick);
    // The first frame only sets the grid: the write that started the run
    // stands for it.
    if (lastT < 0) { lastT = t; return; }
    if (t - lastT < (reduced() ? RIM_STEP_REDUCED_MS : RIM_STEP_MS) - RIM_STEP_SLACK_MS) return;
    lastT = t;
    write(performance.now());
  };
  const loop = (on: boolean) => {
    if (on && disposed) return;
    if (on && !raf) { lastT = -1; raf = requestAnimationFrame(tick); }
    if (!on && raf) { cancelAnimationFrame(raf); raf = 0; }
  };
  return {
    run: (from, ms, lead) => {
      if (disposed) return;
      const now = performance.now();
      const r = reduced();
      schedule(now, lead);
      if (r) landAt = -Infinity;
      fromU = Math.min(1, Math.max(0, from));
      // The burn ends RIM_MEET_MS before the timeout (the meeting's flare
      // plays in that time) and waits for the landing (none once landed).
      const burn = r ? ms : Math.max(1, ms - RIM_MEET_MS);
      wait = Math.min(Math.max(0, landAt - now), Math.max(0, burn - 1));
      span = Math.max(1, burn - wait);
      start = now;
      endAt = now + ms;
      left = null;
      mode = "run";
      if (hidden()) { loop(false); return; }
      write(now);
      loop(true);
    },
    pause: (lead = 0) => {
      if (disposed) return u;
      const now = performance.now();
      schedule(now, lead);
      if (mode === "run") {
        u = sample(now, false).u;
        left = Math.max(0, endAt - now);
        mode = "paused";
        // Written exactly, except under reduced motion: its stepped value is
        // ahead of the exact one, and writing it would pull the arms back.
        if (!reduced() && !hidden()) write(now);
      } else if (mode === "idle") {
        mode = "paused";
      }
      // The twinkle and a pending ignition run on (no star under reduced
      // motion, nothing drawn on High Contrast: nothing to tick).
      loop(!reduced() && !hidden());
      return u;
    },
    remaining: () => left,
    idle: () => {
      if (mode === "run") u = sample(performance.now(), false).u;
      mode = "idle";
      left = null;
      landAt = Infinity;
      loop(false);
    },
    arm: (at) => {
      landAt = at == null || reduced() ? (at == null ? Infinity : -Infinity) : at;
      left = null;
    },
    reset: () => {
      u = 0;
      left = null;
      const el = getEl();
      cache.clear();
      metOn = false;
      if (!el) return;
      el.removeAttribute("data-met");
      for (const name of ["--nb-rim", "--nb-ignite", "--nb-surge"]) el.style.setProperty(name, "0");
    },
    setGeometry: (g) => { geom = g; },
    attach: () => { disposed = false; },
    dispose: () => { disposed = true; mode = "idle"; loop(false); },
  };
}

function ArrivalBubble({
  anchor, notification, count, poster, onOpen, onGone, suspended, dropIfSeen, focusRow,
}: {
  /** Beside the rail, top flush with the rail's top. */
  anchor: RailAnchor;
  notification: Notification;
  /** Arrivals merged into it (NotificationsContext `popupCount`). */
  count: number;
  poster: string | null;
  onOpen: () => void;
  /** Called once its retract has played: the parent clears the popup. */
  onGone: () => void;
  /** Held retracted (the Home search focus dim, a modal dialog, a Detail
   *  page, playback, the window hidden); grows back, with a fresh hold, when
   *  it clears. */
  suspended: boolean;
  /** Held for the page (a Detail page, playback) on a VISIBLE window: a bubble already
   *  seen (BUBBLE_SEEN_MS) retracts for good instead of waiting. A hold for
   *  the tray never drops it (it shows again on return). */
  dropIfSeen: boolean;
  /** Moves focus to the rail row (a retract with focus inside the bubble). */
  focusRow: () => void;
}) {
  const [leaving, setLeaving] = useState(false);
  // Open while not leaving: the grow-out is an inline-style transition, so the
  // flip goes through usePopPresence (no pop-in race). A merge while leaving
  // reverses the retract from wherever it is.
  const { ref, visible } = usePopPresence<HTMLDivElement>(!leaving && !suspended, BUBBLE_EXIT_MS);
  // Pointer and focus hold it separately: a blur under the pointer (or the
  // pointer leaving while focus stays inside) must not start the retract.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = hovered || focused;
  const wasHeld = useRef(false);
  const onGoneRef = useRef(onGone);
  onGoneRef.current = onGone;
  const focusRowRef = useRef(focusRow);
  focusRowRef.current = focusRow;
  // How long the current content has been on screen: the closed spans in
  // seenMsRef, the open one from shownAtRef (performance.now()).
  const seenMsRef = useRef(0);
  const shownAtRef = useRef<number | null>(null);
  // The hold rim (see createRimDriver): its svg, its driver, and the burn's
  // time (0..1) its last run reached (paused while the pointer or focus holds
  // the bubble, resumed from there).
  const rimRef = useRef<SVGSVGElement | null>(null);
  const rimU = useRef(0);
  const rimBox = useRimBox(ref);
  const driverRef = useRef<RimDriver | null>(null);
  if (driverRef.current === null) driverRef.current = createRimDriver(() => rimRef.current);
  const driver = driverRef.current;
  // A merge's fade-out of the lit fuse (see the merge effect).
  const rimResetT = useRef<number | null>(null);
  // Declared before the hold effect: on unmount this cleanup runs first, so
  // the hold cleanup's pause() finds the driver disposed and starts nothing;
  // a remount (StrictMode in dev) attaches it again before the hold runs.
  useEffect(() => {
    driver.attach();
    return () => {
      if (rimResetT.current != null) window.clearTimeout(rimResetT.current);
      rimResetT.current = null;
      driver.dispose();
    };
  }, [driver]);

  // Retract, handing focus back to the row first if it is inside (an
  // unmounting bubble would drop it on <body>). Stable, so a parent re-render
  // never restarts the hold timer below.
  const retract = useCallback(() => {
    const el = ref.current;
    if (el && el.contains(document.activeElement)) focusRowRef.current();
    setLeaving(true);
  }, [ref]);
  // Unmounted from outside (the popup cleared under it: dismissNotification,
  // the dev-test clear) with focus inside: the same hand-back. A LAYOUT
  // cleanup runs before React removes the node, so the focused button is
  // still in it here.
  useLayoutEffect(() => () => {
    const el = ref.current;
    if (el && el.contains(document.activeElement)) focusRowRef.current();
  }, [ref]);

  // A merge: come back if retracting, and bump (AppToast's repeat bump: scale
  // on the bouncy spring, a lift flash, a faint accent halo). Declared BEFORE
  // the hold below: React runs a commit's effect setups in order, so the hold
  // that restarts on this merge already sees `wasHeld` cleared (the full 5 s,
  // as this says; declared after it, a merge after a hover got only the 3 s).
  // The id, the count and the wording (popupContentKey): a same-id re-word is
  // a merge too, so it reverses a retract and restarts the full hold and rim.
  const mergeKey = popupContentKey(notification, count);
  const lastKey = useRef(mergeKey);
  // `suspended` as of the last commit (written by the effect after this one).
  const wasSuspended = useRef(suspended);
  useEffect(() => {
    if (lastKey.current === mergeKey) return;
    lastKey.current = mergeKey;
    // Fresh content: the full hold again, whatever an earlier hover left,
    // and not seen yet. The fuse restarts from empty and re-ignites as the
    // replayed chain lands (`driver.arm`, on its own clock: under the
    // pointer too, where the burn waits for the pointer to leave and then runs
    // a full hold, already lit): the lit fuse FADES out first (RIM_RESET_MS,
    // inside the new burn's RIM_LAND_MS at zero, which writes nothing
    // meanwhile), so the restart reads as one rather than the arms vanishing
    // in a frame.
    wasHeld.current = false;
    rimU.current = 0;
    // Held retracted in the last commit (a hold ending lands its queued
    // arrivals in the very commit `suspended` goes false: NotificationsContext
    // setPopupHold), or held now: the bubble is collapsed and about to grow
    // (or stays collapsed), so the grow is the arrival cue. No bump and no rim
    // fade on it: both would play while it fades in. A merge during a retract
    // (`leaving`) is not this and keeps its bump.
    const collapsed = wasSuspended.current || suspended;
    // The chain replays now (the bridge is keyed by mergeKey, the row
    // shimmer restarts), so the fuse lands with it; a collapsed bubble lands
    // when it grows (its next full hold schedules it).
    driver.arm(collapsed ? null : performance.now() + RIM_LAND_MS);
    const svg = rimRef.current;
    if (svg) {
      if (rimResetT.current != null) window.clearTimeout(rimResetT.current);
      rimResetT.current = null;
      const lit = parseFloat(svg.style.getPropertyValue("--nb-rim")) || 0;
      if (lit > 0 && !collapsed && !reducedMotionActive()) {
        svg.setAttribute("data-resetting", "");
        rimResetT.current = window.setTimeout(() => {
          rimResetT.current = null;
          driver.reset();
          svg.removeAttribute("data-resetting");
        }, RIM_RESET_MS);
      } else {
        svg.removeAttribute("data-resetting");
        driver.reset();
      }
    }
    seenMsRef.current = 0;
    if (shownAtRef.current != null) shownAtRef.current = performance.now();
    setLeaving(false);
    if (ref.current && !collapsed) playRepeat(ref.current, "default");
  }, [mergeKey, ref, driver]);
  // Records the last committed `suspended` for the merge effect above. Declared
  // AFTER it: React runs a commit's effect setups in order, so the merge effect
  // still sees the previous commit's value.
  useEffect(() => {
    wasSuspended.current = suspended;
  });

  // Hold, then retract. Restarted by a merge (`mergeKey`: the id, the count or
  // the wording changes).
  // The fuse burns in lockstep: started and paused by this very effect with
  // the timeout's own duration. A FULL hold (the first showing, after a merge,
  // after a suspension) burns from empty, unlit until the chain lands
  // (RIM_LAND_MS). Pointer or keyboard focus PAUSES it (the cleanup below):
  // the burn stops where it is, the star keeps twinkling, and the ignition
  // keeps its own clock (a bubble that shows already held still lights as
  // the chain lands). Letting go RESUMES from that exact point with the wall
  // time the hold had left (`driver.remaining`), never less than
  // BUBBLE_RESUME_MIN_MS (then a little slower, so the tips still meet as the
  // retract starts), never a fresh fixed grace. A hold that never ran since
  // its showing or merge (held from the start) is a full one.
  useEffect(() => {
    if (!visible || leaving) { driver.idle(); return; }
    const left = driver.remaining();
    const full = !wasHeld.current || left == null;
    if (held) { driver.pause(full ? RIM_LAND_MS : 0); return; }
    const from = full ? 0 : rimU.current;
    const ms = full || left == null ? BUBBLE_HOLD_MS : Math.max(BUBBLE_RESUME_MIN_MS, Math.round(left));
    driver.run(from, ms, full ? RIM_LAND_MS : 0);
    const t = setTimeout(retract, ms);
    return () => {
      clearTimeout(t);
      rimU.current = driver.pause();
    };
  }, [visible, leaving, held, mergeKey, retract, driver]);
  // Suspended (search dim, a modal dialog, another page, the window hidden):
  // nothing holds it any more, and the next showing gets the full hold. Focus
  // inside it goes back to the row first, in a LAYOUT effect: the bubble turns
  // `inert` in this very commit (below), and the browser's focus fixup would
  // drop focus on <body> before a passive effect ran.
  useLayoutEffect(() => {
    if (!suspended) return;
    const el = ref.current;
    if (el && el.contains(document.activeElement)) focusRowRef.current();
  }, [suspended, ref]);
  useEffect(() => {
    if (!suspended) return;
    wasHeld.current = false;
    setHovered(false);
    setFocused(false);
  }, [suspended]);

  // Retracted: hand the slot back, but only the content it retracted. The
  // timer just records that content's key; the hand-back runs in the commit
  // that sees it, and only if the bubble still shows it. An arrival merging in
  // meanwhile (showPopup sets the popup at once, the merge's setLeaving(false)
  // lands a commit later) can share that commit: dismissing straight from the
  // timer threw it away. On a mismatch the merge effect reverses the retract.
  const [goneKey, setGoneKey] = useState<string | null>(null);
  useEffect(() => {
    if (!leaving) return;
    const key = mergeKey;
    const t = setTimeout(() => setGoneKey(key), BUBBLE_EXIT_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaving]);
  useLayoutEffect(() => {
    if (goneKey === null) return;
    if (goneKey === mergeKey) onGoneRef.current();
    else setGoneKey(null);
  }, [goneKey, mergeKey]);

  // Escape while focus is in the bubble retracts it (capture, stopped, so the
  // page under it keeps its own Escape).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const el = ref.current;
      if (!el || !el.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      retract();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [ref, retract]);

  const hover = (on: boolean) => {
    if (on) wasHeld.current = true;
    setHovered(on);
  };
  const focus = (on: boolean) => {
    if (on) wasHeld.current = true;
    setFocused(on);
  };
  const detail = notifDetail(notification);
  const title = notifTitle(notification);
  const shown = visible && !leaving && !suspended;
  // Time on screen (see seenMsRef). React runs every effect cleanup of a
  // commit before its setups, so the drop check below sees this span closed.
  useEffect(() => {
    if (!shown) return;
    shownAtRef.current = performance.now();
    return () => {
      if (shownAtRef.current != null) seenMsRef.current += performance.now() - shownAtRef.current;
      shownAtRef.current = null;
    };
  }, [shown]);
  // Opened a Detail page or started playback with the window visible: a
  // bubble the user has already seen goes back into the row for good (the
  // badge still counts it); one barely seen waits for the rail.
  useEffect(() => {
    if (!dropIfSeen || leaving) return;
    const open = shownAtRef.current != null ? performance.now() - shownAtRef.current : 0;
    if (seenMsRef.current + open >= BUBBLE_SEEN_MS) retract();
  }, [dropIfSeen, leaving, retract]);
  // CENTRED on the Notifications row (the user, 2026-12-05: the beam from the
  // row must hit the exact middle of the bubble's left side), by its measured
  // height; never closer to the title bar than CHROME_TOP_PX. Until its first
  // measure (the same frame, before paint: useRimBox), flush with the rail.
  const midY = rowMidY(anchor);
  const top = rimBox ? Math.max(CHROME_TOP_PX, midY - rimBox.oh / 2) : railPopupTop(anchor);
  const rim = useMemo(() => (rimBox ? rimPaths(rimBox) : null), [rimBox]);
  useLayoutEffect(() => {
    driver.setGeometry(rim ? { w: rim.w, h: rim.h, R: rim.R } : null);
  }, [driver, rim]);

  return (
    <>
      <div
        ref={ref}
        data-notifications-popup
        data-lg-pop=""
        // A plain group: the announcement goes through the bell's persistent
        // live region (a status region inserted already filled is not read).
        role="group"
        aria-label="New notification"
        // Out of the Tab order and the accessibility tree whenever it is not
        // shown (growing in, retracting, or waiting under a hold): a waiting
        // bubble can stay mounted at opacity 0 for as long as the hold lasts.
        inert={!shown}
        className={["aura-notif-bubble aura-float-glass", shown ? "is-open" : ""].join(" ")}
        style={{
          left: anchor.left,
          top,
          width: `min(304px, calc(100vw - ${anchor.left + 16}px))`,
          // Grows out of the beam's landing point: the rail's edge, level with
          // the row's middle (the bubble's own, unless clamped).
          transformOrigin: `${-RAIL_POPUP_GAP_PX}px ${(midY - top).toFixed(1)}px`,
        }}
        onPointerEnter={() => hover(true)}
        onPointerLeave={() => hover(false)}
        // Only KEYBOARD focus holds it: a mouse press on a button focuses it too
        // (a right-click, or a press released off it, with no click to follow),
        // and that focus would hold the bubble, timer rim frozen, until the
        // user clicked elsewhere. A later Tab inside matches and holds.
        onFocus={(e) => focus((e.target as Element).matches(":focus-visible"))}
        // The WINDOW losing focus (Alt+Tab) blurs the button with no
        // relatedTarget and the document no longer focused: keep the hold, as a
        // resting pointer keeps it (no pointerleave on a switch). Focus comes
        // back to the same button with the window, same :focus-visible.
        onBlur={(e) => {
          if (e.relatedTarget == null && !document.hasFocus()) return;
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) focus(false);
        }}
      >
        <button
          type="button"
          className="aura-notif-bubble-main"
          onClick={onOpen}
          aria-label={`${title}. ${detail}. Open notifications`}
        >
          <NotifThumb notification={notification} poster={poster} size="bubble" />
          <span className="aura-notif-bubble-text">
            <span className="aura-notif-bubble-line">
              <span className="aura-notif-bubble-title">{title}</span>
              {count > 1 && (
                <span className="aura-notif-newchip font-mono tabular-nums">{count} new</span>
              )}
            </span>
            <span className="aura-notif-bubble-sub">{detail}</span>
          </span>
        </button>
        <button
          type="button"
          aria-label="Dismiss"
          className="aura-notif-bubble-x"
          onClick={(e) => { e.stopPropagation(); retract(); }}
        >
          <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
          </svg>
        </button>
        {/* The hold rim: decorative (the timer is visual only; the live
            region already announced the arrival). NOT clipped to the bubble
            (overflow visible on both): the halo and the stars bleed past its
            edge; only the crisp core is clipped, to the padding box. */}
        <svg
          ref={rimRef}
          className="aura-notif-rim"
          aria-hidden
          focusable="false"
          // React sets only this key: the driver's custom properties on the
          // same style stay. Two device pixels centred on the outline: the
          // clip cuts the outer one (rimPaths).
          style={rimBox ? ({ "--nb-rim-w": `${(2 * rimBox.sw).toFixed(4)}px` } as CSSProperties) : undefined}
        >
          {rim && (
            <>
              <defs>
                {/* One bubble at a time, so fixed ids are unique. */}
                <clipPath id="aura-notif-rim-clip">
                  <rect x="0" y="0" width={rim.w} height={rim.h} rx={rim.R} ry={rim.R} />
                </clipPath>
                <filter
                  id="aura-notif-rim-halo-blur"
                  filterUnits="userSpaceOnUse"
                  x={-16} y={-16} width={rim.w + 32} height={rim.h + 32}
                >
                  <feGaussianBlur stdDeviation="2.6" />
                </filter>
                <radialGradient id="aura-notif-star-bloom">
                  <stop offset="0" className="aura-notif-star-stop-core" />
                  <stop offset="0.3" className="aura-notif-star-stop-mid" />
                  <stop offset="1" className="aura-notif-star-stop-edge" />
                </radialGradient>
              </defs>
              {/* The crisp CORE: the dim lit trail (both arms under ONE group
                  opacity) and the fuse's taper up to the white tip. */}
              <g clipPath="url(#aura-notif-rim-clip)">
                <g className="aura-notif-rim-trail">
                  <path className="aura-notif-rim-arm" d={rim.top} pathLength={100} />
                  <path className="aura-notif-rim-arm" d={rim.bottom} pathLength={100} />
                </g>
                {[rim.top, rim.bottom].map((d, side) => (
                  <g key={side}>
                    {rim.fuse.map((len, i) => (
                      <path
                        key={i}
                        className="aura-notif-rim-head"
                        data-fuse={i}
                        d={d}
                        pathLength={100}
                        style={{ "--nb-head": `${len.toFixed(3)}px` } as CSSProperties}
                      />
                    ))}
                  </g>
                ))}
              </g>
              {/* The wide, faint HALO behind each tip, blurred and unclipped. */}
              <g className="aura-notif-rim-halo" filter="url(#aura-notif-rim-halo-blur)">
                {[rim.top, rim.bottom].map((d, side) => (
                  <path
                    key={side}
                    className="aura-notif-rim-head"
                    d={d}
                    pathLength={100}
                    style={{ "--nb-head": `${rim.halo.toFixed(3)}px` } as CSSProperties}
                  />
                ))}
              </g>
              {/* The STARS on the tips: the top one at the driver's tip, the
                  bottom one the same star mirrored about the middle. */}
              <RimStar />
              <g transform={`matrix(1 0 0 -1 0 ${rim.h})`}>
                <RimStar />
              </g>
              {/* The MEETING: where the two tips converge (the right edge's
                  middle), a brief, subtle merge flare (`data-met`). */}
              <g transform={`translate(${rim.w} ${rim.h / 2})`}>
                <g className="aura-notif-meet">
                  <circle className="aura-notif-meet-bloom" r="11" fill="url(#aura-notif-star-bloom)" />
                  <g className="aura-notif-meet-flare">
                    <path d="M-7 0L0 -0.7L7 0L0 0.7Z" />
                    <path d="M0 -8L0.7 0L0 8L-0.7 0Z" />
                  </g>
                  <circle className="aura-notif-meet-core" r="1.6" />
                </g>
              </g>
            </>
          )}
        </svg>
      </div>
      {/* Keyed by the content: a merge replays the chain's beam. */}
      <RailBridge key={mergeKey} anchor={anchor} on={shown} layer="bubble" />
    </>
  );
}

/** The star on a fuse's tip (glass-notify.css `.aura-notif-star`): a crisp
 *  white core, a soft bloom and a four-point glint lit only at the twinkle's
 *  peak, drawn round (0, 0) and moved to the tip by the driver's custom
 *  properties. */
function RimStar() {
  return (
    <g className="aura-notif-star">
      <circle className="aura-notif-star-bloom" r="9" fill="url(#aura-notif-star-bloom)" />
      <g className="aura-notif-star-flare">
        {/* Horizontal 7.5 against a 7.5 vertical (was 11): it lies along the
            border, so a longer arm read as a streak across it. */}
        <path d="M-7.5 0L0 -0.7L7.5 0L0 0.7Z" />
        <path d="M0 -7.5L0.75 0L0 7.5L-0.75 0Z" />
      </g>
      <circle className="aura-notif-star-core" r="1.5" />
    </g>
  );
}

/** The chord searchHotkey.ts focuses the search box on (HistoryDateJump keeps
 *  the same test): keyCode as well as key, so a non-Latin layout matches. */
function isSearchChord(e: KeyboardEvent): boolean {
  return e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !e.repeat
    && (e.key.toLowerCase() === "f" || e.keyCode === 70);
}

/** Whether the Home search focus dim is up (SearchBar.tsx marks it
 *  `data-aura-search-dim="on"` and fires `aura:search-dim` on each change).
 *  Listens only while `active`. */
function useSearchDim(active: boolean): boolean {
  const [dim, setDim] = useState(false);
  useEffect(() => {
    if (!active) { setDim(false); return; }
    const check = () => setDim(!!document.querySelector('[data-aura-search-dim="on"]'));
    check();
    window.addEventListener("aura:search-dim", check);
    return () => window.removeEventListener("aura:search-dim", check);
  }, [active]);
  // Read synchronously as well: the state only catches up in a passive effect,
  // so the first render with a popup already under the dim would otherwise
  // pop the badge and start the sweep there, then play both again when the
  // dim clears. The event still drives the off transition through state.
  return dim || (active && !!document.querySelector('[data-aura-search-dim="on"]'));
}

/** The notifications surfaces themselves never hold the bubble. */
const NOTIF_SURFACES = "[data-notifications-panel], [data-notifications-popup]";

function anyModalOpen(): boolean {
  for (const m of document.querySelectorAll('[aria-modal="true"]')) {
    if (!m.closest(NOTIF_SURFACES)) return true;
  }
  return false;
}

/** Whether a modal dialog (`aria-modal="true"`, outside the notifications
 *  surfaces) is open. Listens only while `active`: one MutationObserver on
 *  <body> (nodes added or removed, and `aria-modal` flips only), its check
 *  coalesced to at most one query per frame. */
function useModalOpen(active: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!active) { setOpen(false); return; }
    let raf = 0;
    const check = () => { raf = 0; setOpen(anyModalOpen()); };
    check();
    const mo = new MutationObserver(() => {
      if (!raf) raf = requestAnimationFrame(check);
    });
    mo.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal"],
    });
    return () => {
      mo.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [active]);
  // Read synchronously too (as useSearchDim): a popup that arrives with a
  // dialog already open must not grow for the one render before the state
  // catches up.
  return open || (active && anyModalOpen());
}

function BellIcon({ className }: { className?: string }) {
  // Simple bell glyph: stroke-based so it inherits text colour.
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}
