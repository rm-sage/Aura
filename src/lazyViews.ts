// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The rail's pages other than Home, each in its own chunk: launch only parses
// Home. `preloadPages` fetches the rest while the app is idle after the splash,
// and `useShownPage` keeps the current page up for a click that comes sooner.
//
// Not React.lazy: once a Suspense fallback has shown, React holds the reveal
// back for up to 300 ms, and even a loaded chunk can cost one empty frame.

import {
  createElement, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactElement,
} from "react";
import ErrorBoundary from "./ErrorBoundary";
import type { NavView } from "./NavSidebar";
import { loadSessionRoute } from "./sessionRoute";

function lazyPage<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<void> | null = null;
  const ready = () => loaded !== null;
  const preload = (): Promise<void> => {
    if (loaded) return Promise.resolve();
    // A failed load is forgotten, so the next call tries again.
    pending ??= load()
      .then((m) => { loaded = m.default; })
      .finally(() => { pending = null; });
    return pending;
  };

  // The component is picked once per mount, so a chunk that lands later never
  // remounts a page.
  function Loaded(props: P) {
    const [View, setView] = useState(() => loaded);
    useEffect(() => {
      if (View) return;
      let cancelled = false;
      preload().then(
        () => { if (!cancelled) setView(() => loaded); },
        // Thrown in render, so the boundary below shows it.
        (e) => { if (!cancelled) setView(() => { throw e; }); },
      );
      return () => { cancelled = true; };
    }, [View]);
    return View ? createElement(View, props) : null;
  }
  function Page(props: P): ReactElement {
    return createElement(ErrorBoundary, { scope: "Page", children: createElement(Loaded, props) });
  }
  return { Page, ready, preload };
}

const library = lazyPage(() => import("./views/LibraryView"));
const settings = lazyPage(() => import("./views/SettingsView"));
const discover = lazyPage(() => import("./views/DiscoverView"));
const queue = lazyPage(() => import("./views/QueueView"));
const calendar = lazyPage(() => import("./views/CalendarView"));
const airing = lazyPage(() => import("./views/AiringView"));
const history = lazyPage(() => import("./views/HistoryView"));
const addons = lazyPage(() => import("./views/AddonsView"));
const live = lazyPage(() => import("./views/LiveView"));

export const LibraryView = library.Page;
export const SettingsView = settings.Page;
export const DiscoverView = discover.Page;
export const QueueView = queue.Page;
export const CalendarView = calendar.Page;
export const AiringView = airing.Page;
export const HistoryView = history.Page;
export const AddonsView = addons.Page;
export const LiveView = live.Page;

/** In preload order. */
const PAGES: Record<Exclude<NavView, "home">, { ready: () => boolean; preload: () => Promise<void> }> = {
  library, settings, discover, queue, calendar, airing, history, addons, live,
};

const pageReady = (view: NavView) => view === "home" || PAGES[view].ready();
const preloadPage = (view: NavView) => (view === "home" ? Promise.resolve() : PAGES[view].preload());

// A reload lands back on the page it left: fetch that one now, so it is there
// by the time App first renders or soon after, behind the splash.
preloadPage(loadSessionRoute()?.view ?? "home").catch(() => {});

/** Fetches every page not loaded yet, one per idle callback. Returns the
 *  cleanup, which stops after the one in flight. */
export function preloadPages(): () => void {
  const left = Object.values(PAGES).filter((p) => !p.ready());
  let idle = 0;
  let stopped = false;
  const next = () => {
    if (stopped || left.length === 0) return;
    // The timeout: Home's own animations can keep the page from ever idling.
    idle = requestIdleCallback(() => {
      // A failure is reported by the click that needs the page.
      left.shift()?.preload().catch(() => {}).then(next);
    }, { timeout: 1000 });
  };
  next();
  return () => { stopped = true; cancelIdleCallback(idle); };
}

/** The page to draw for `view`: `view` itself once its chunk is here, until
 *  then the page that was up (null on the first render after a reload). A
 *  failed load moves on too: the page then shows the error and a retry. */
export function useShownPage(view: NavView): NavView | null {
  const [settled, setSettled] = useState<NavView | null>(null);
  const last = useRef<NavView | null>(null);
  const shown = settled === view || pageReady(view) ? view : last.current;
  useLayoutEffect(() => { last.current = shown; }, [shown]);
  useEffect(() => {
    // What was drawn, not whether the chunk is here now: it can land between
    // the render and this effect, and nothing else would draw it.
    if (last.current === view) return;
    let cancelled = false;
    const settle = () => { if (!cancelled) setSettled(view); };
    preloadPage(view).then(settle, settle);
    return () => { cancelled = true; };
  }, [view]);
  return shown;
}
