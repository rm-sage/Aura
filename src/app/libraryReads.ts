// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// App.loadLibrary keeps the identity of a list a read brought back unchanged
// (every window focus reads it), so nothing keyed on the array runs. These hooks
// are for what a read must still set off: work that also depends on time or on
// another store (a meta past its TTL, a new release signal, a pulled mark).

import {
  useEffect, useMemo, useReducer, useSyncExternalStore, type DependencyList, type EffectCallback,
} from "react";
import { isVideoAired, type LibraryItem } from "../types";

/** Window event: a library read came back as exactly the list already shown. */
export const LIBRARY_UNCHANGED_EVENT = "aura:library-unchanged";

/** `useEffect` keyed on the library, run again (its cleanup first) after a read
 *  that changed nothing: once per read either way. Never re-renders the caller. */
export function useLibraryReadEffect(effect: EffectCallback, deps: DependencyList): void {
  useEffect(() => {
    let cleanup = effect();
    const again = () => {
      cleanup?.();
      cleanup = effect();
    };
    window.addEventListener(LIBRARY_UNCHANGED_EVENT, again);
    return () => {
      window.removeEventListener(LIBRARY_UNCHANGED_EVENT, again);
      cleanup?.();
    };
    // The caller's deps ARE the dependency list (as for useEffect).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** `library` as a new array after every read, for a page that derives
 *  time-dependent facts from it. The rows keep their identity, so a memoized
 *  card of an unchanged row does not re-render. */
export function useLibraryPerRead(library: LibraryItem[]): LibraryItem[] {
  const [reads, noteRead] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    window.addEventListener(LIBRARY_UNCHANGED_EVENT, noteRead);
    return () => window.removeEventListener(LIBRARY_UNCHANGED_EVENT, noteRead);
  }, []);
  return useMemo(() => (reads === 0 ? library : [...library]), [library, reads]);
}

const subscribeReads = (cb: () => void) => {
  window.addEventListener(LIBRARY_UNCHANGED_EVENT, cb);
  return () => window.removeEventListener(LIBRARY_UNCHANGED_EVENT, cb);
};

/** How many of `videos` have aired, asked again after every library read: an
 *  air time can pass with nothing in the library changed. Re-renders the caller
 *  only when the count moved. */
export function useAiredCount(videos: { id?: string | null; released?: string | null }[]): number {
  return useSyncExternalStore(subscribeReads, () => {
    let n = 0;
    for (const v of videos) if (isVideoAired(v)) n += 1;
    return n;
  });
}

/** `isVideoAired`, asked again after every library read (see useAiredCount). */
export function useVideoAired(video: { id?: string | null; released?: string | null }): boolean {
  return useSyncExternalStore(subscribeReads, () => isVideoAired(video));
}
