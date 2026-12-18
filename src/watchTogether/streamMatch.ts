// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { StreamEntry } from "../types";

/** A stable-ish identity for a stream that survives across different members'
 *  freshly-fetched lists (debrid URLs differ per user, so the URL is useless).
 *  info_hash is best (content identity); filename / first title line are the
 *  fallbacks. Used to broadcast the leader's pick + highlight the matching row
 *  in each member's own stream list. */
export function streamMatchKey(s: StreamEntry): string | null {
  const firstLine = s.title ? s.title.split("\n")[0].trim() : "";
  return s.info_hash || s.filename || firstLine || null;
}

/** Is `s` the leader's pick (`key`, from `streamMatchKey` on their side)?
 *  The key itself, or the same info hash or file name: a member's addon can
 *  carry a hash the leader's row lacked (or the reverse), so its own key
 *  would be the other field. */
export function streamMatchesParty(s: StreamEntry, key: string | null | undefined): boolean {
  if (!key) return false;
  return streamMatchKey(s) === key || s.info_hash === key || s.filename === key;
}

/** The row a member's "Join & sync" plays by itself: the first one in list
 *  (addon) order carrying the leader's pick by CONTENT, its info hash or file
 *  name. Never by the first title line alone (the third fallback of
 *  `streamMatchKey`), which is a formatter's summary ("4K HDR 12 GB") many
 *  releases share: that row is only highlighted, for a manual pick. */
export function partyAutoPlayMatch(streams: StreamEntry[], key: string | null | undefined): StreamEntry | null {
  if (!key) return null;
  return streams.find((s) => s.info_hash === key || s.filename === key) ?? null;
}

/** Human-readable label for the leader's chosen stream
 *  ("Comet · Frieren.S01E03.1080p.BluRay"). */
export function streamLabel(s: StreamEntry): string {
  const name = s.filename || (s.title ? s.title.split("\n")[0].trim() : "") || "stream";
  return ((s.addon_name ? `${s.addon_name} · ` : "") + name).slice(0, 120);
}
