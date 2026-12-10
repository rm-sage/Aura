// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// pickOverride: when AIOMetadata's exact season id beats the user's AniList
// "Fix match" pick (spec 2026-12-08: AIOMetadata's per-season id > the pick).
//
// The Detail row (useSeasonMatch, AnilistDetailBlock.tsx) applies no pick on a
// season whose videos all carry the same `anilist_id`, and offers no Fix match
// there, so the user can neither see nor clear such a pick. Every other pick
// consumer (Queue sync, the Details tabs, the skip chain, the AniSkip menu,
// list import) must refuse it the same way, or it follows an entry the rest
// of the app ignores.
//
// Pure and import-free (a type import only), so a node check can load it.
// ---------------------------------------------------------------------------

import type { VideoEntry } from "./types";

/** Whether every video of `season` carries the same AniList id (AIOMetadata's
 *  exact season id): the Detail row's `sharedSeasonAnilistId` rule, which
 *  lets no pick apply there. A split cour has two ids, so no exact id. */
export function seasonHasSharedAnilistId(
  videos: readonly Pick<VideoEntry, "season" | "anilist_id">[] | null | undefined,
  season: number,
): boolean {
  let id: number | null = null;
  for (const v of videos ?? []) {
    if ((v.season ?? 0) !== season) continue;
    const a = v.anilist_id;
    if (typeof a !== "number" || !(a > 0)) return false;
    if (id === null) id = a;
    else if (id !== a) return false;
  }
  return id !== null;
}

/** Whether a pick keyed at `season` (0 = title level) is overridden by the
 *  title's exact AIOMetadata season id. A title-level pick on a series is its
 *  first season (as Queue sync reads it); a movie has no season id, so its
 *  pick always stands. Unknown videos (nothing cached) leave the pick alone. */
export function pickOverriddenByExactId(
  detail: { media_type?: string | null; videos?: readonly Pick<VideoEntry, "season" | "anilist_id">[] | null } | null | undefined,
  season: number,
): boolean {
  if (!detail) return false;
  if ((detail.media_type ?? "").toLowerCase() === "movie") return false;
  return seasonHasSharedAnilistId(detail.videos, season > 0 ? season : 1);
}
