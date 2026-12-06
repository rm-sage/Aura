// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Import-free on purpose: checked under node with hand-written cases.

/** One cour of a split season (Rust `SplitMalPart`): where its episode 1 sits
 *  in the season (Fribb's offset) and its MAL id, null for a Fribb row with
 *  only an AniList id. */
export interface SplitMalPart {
  offset: number;
  malId: number | null;
}

/** `resolve_split_season_mal_parts`'s answer, or null when absent / malformed
 *  (fewer than two, or not in strictly rising offset order). */
export function parseSplitMalParts(raw: unknown): SplitMalPart[] | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const out: SplitMalPart[] = [];
  for (const p of raw) {
    if (!p || typeof p !== "object") return null;
    const r = p as Record<string, unknown>;
    const offset = r.offset;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) return null;
    if (out.length > 0 && offset <= out[out.length - 1].offset) return null;
    const m = r.malId;
    out.push({ offset, malId: typeof m === "number" && Number.isInteger(m) && m > 0 ? m : null });
  }
  return out;
}

/** The name of part `i` of a split season whose parts start at `offsets`
 *  (rising, Fribb's offsets). "Part k" only when the first part starts at
 *  episode 1 (offset 0): when it starts later, Fribb does not list the
 *  season's earlier cour(s), so the part numbers are unknown and the part is
 *  named by its episode span instead ("Eps 13-24", the last "Eps 25+";
 *  `long` spells "Episodes"). The ONE rule every split-season label uses
 *  (the Songs tab here, the Detail dock's tag, picker and summaries). */
export function splitPartLabel(offsets: readonly number[], i: number, long = false): string {
  if (offsets.length > 0 && offsets[0] === 0) return `Part ${i + 1}`;
  const word = long ? "Episodes" : "Eps";
  const end = i + 1 < offsets.length ? offsets[i + 1] : null;
  return end != null ? `${word} ${offsets[i] + 1}-${end}` : `${word} ${offsets[i] + 1}+`;
}

/** The MAL entries of one split season that hold at least one listed episode,
 *  in episode order, each labelled by its REAL Fribb part: a part's place in
 *  `parts`, never its place among the MAL ids found, so a part with no MAL id
 *  (skipped, there is nothing to fetch for it) never renumbers the parts after
 *  it. Part k holds the season's episodes in (offset_k, offset_k+1], the same
 *  rule as Rust's `season_cour`. When the first listed part starts past
 *  episode 1, Fribb does not list the season's earlier cour(s), so the part
 *  numbers are unknown and each is labelled by its episode span instead.
 *  A repeated MAL id is listed once. `episodes` need not be sorted or unique;
 *  non-positive numbers are ignored. */
export function splitSeasonCourLabels(
  parts: SplitMalPart[],
  episodes: number[],
  season: number,
): { malId: number; label: string }[] {
  const eps = episodes.filter((e) => Number.isFinite(e) && e > 0);
  const offsets = parts.map((p) => p.offset);
  const out: { malId: number; label: string }[] = [];
  parts.forEach((p, i) => {
    const end = i + 1 < parts.length ? parts[i + 1].offset : Infinity;
    if (p.malId === null || out.some((c) => c.malId === p.malId)) return;
    if (!eps.some((e) => e > p.offset && e <= end)) return;
    out.push({ malId: p.malId, label: `Season ${season} ${splitPartLabel(offsets, i, true)}` });
  });
  return out;
}
