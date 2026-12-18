// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Match the host's tracks: the host's player says which audio and subtitle
// language it picked (TrackRef: language and title only, never a url), and a
// member whose own pick differs is offered one click to match it. The member's
// player (PlayerOverlay) works the offer out from its own track list, since
// track ids differ per release; the party pill (PlayerPartyHud) shows it.

import { useSyncExternalStore } from "react";
import type { TrackEntry } from "../types";
import type { TrackRef } from "./types";
import { toLang2 } from "../audioScoring";

/** What travels for a track: its language (normalised to two letters where
 *  known) and its title. Never `codec` (an addon subtitle keeps its url there)
 *  nor `external_filename`. */
export function trackRef(t: TrackEntry | null | undefined): TrackRef | null {
  if (!t) return null;
  const lang = toLang2(t.lang);
  const title = t.title?.trim() || null;
  return lang || title ? { lang: lang ? lang.slice(0, 16) : null, title: title ? title.slice(0, 120) : null } : null;
}

/** This member's track for the host's `ref`: the same language and title,
 *  else the first of the same language. Null when nothing here carries it. */
export function findTrackMatch(list: TrackEntry[], ref: TrackRef | null): TrackEntry | null {
  if (!ref) return null;
  const lang = toLang2(ref.lang);
  if (lang) {
    const same = list.filter((t) => toLang2(t.lang) === lang);
    return same.find((t) => (t.title?.trim() || null) === ref.title) ?? same[0] ?? null;
  }
  return ref.title ? list.find((t) => (t.title?.trim() || null) === ref.title) ?? null : null;
}

let names: Intl.DisplayNames | null = null;
/** "Japanese", else the title, else the code. */
export function describeTrack(ref: TrackRef | null): string {
  if (!ref) return "default";
  if (ref.lang) {
    try {
      names ??= new Intl.DisplayNames(["en"], { type: "language" });
      const n = names.of(ref.lang);
      if (n && n.toLowerCase() !== ref.lang) return n;
    } catch { /* not a code Intl knows */ }
  }
  return ref.title ?? ref.lang?.toUpperCase() ?? "default";
}

export interface TrackMatchOffer {
  /** Changes whenever what is offered changes (a dismissal is per key). */
  key: string;
  label: string;
  apply: () => void;
}

let offer: TrackMatchOffer | null = null;
let dismissedKey: string | null = null;
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };

/** PlayerOverlay: the offer for this member right now (null for none). */
export function setTrackMatchOffer(next: TrackMatchOffer | null): void {
  if (offer?.key === next?.key && offer?.label === next?.label) {
    // Same offer: keep the newest apply (it closes over fresh ids) quietly.
    if (offer && next) offer.apply = next.apply;
    return;
  }
  offer = next;
  notify();
}

/** The member said no to this exact offer: it stays hidden until the host
 *  changes tracks (or the title changes). */
export function dismissTrackMatch(): void {
  if (!offer) return;
  dismissedKey = offer.key;
  notify();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
const snapshot = () => (offer && offer.key !== dismissedKey ? offer : null);

export function useTrackMatchOffer(): TrackMatchOffer | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
