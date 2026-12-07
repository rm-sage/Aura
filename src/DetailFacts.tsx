// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// DetailFacts - the Detail page HUD's "Details" list (Overview tab), grouped.
//
// It was one flat label / value list (FactsBlock in AnimeExtrasOverlay.tsx):
// fine for a film's three rows, hard to scan for an anime's dozen or more
// (2026-12-06, the user: "a lot of info available ... but it's not really
// organized at all"). The same facts now sit in up to four loose groups, each
// a small sans heading with a hairline, no box of its own:
//
//   About        Genres, Demographic, Rating (MAL's age rating), Country
//   Airing       Status, Premiered, Aired, Broadcast (JST, with the user's
//                local weekday and time under it: broadcastLocal.ts), from
//                the SELECTED season's MAL entry (airingCour), not the root's
//   Production   Studio(s), Producers, Licensors
//   Source       Source (MAL), then one row per source the anime adapts:
//                "Manga" and / or "Light novel" (sourceFacts in
//                mangaChapters.ts), each following the SEASON picked in the
//                episode list when Rust's per-season join is certain, else the
//                series line; the series line rides under a season line.
//
// A title with one group shows no heading at all (a film is just its list).
// Once the section is at least 30rem wide (a container query, glass-detail.css
// `.aura-facts`) the groups sit in FIXED slots of a two by two grid: About |
// Airing on the first row, Production | Source material on the second
// (2026-12-06, the user: the two lower groups swapped places "seemingly
// randomly" while they were balanced by length, and a long Airing group pushed
// Source material out of line with Production). A missing group leaves its
// slot empty rather than moving another group into it, and the second row
// starts under the taller of the first, so both lower headings line up. When
// one whole column would be empty, it is one column in the same order.
//
// Everything is content on the HUD panel (no glass, no backdrop pass), so
// Matte and Clear draw it alike. MAL facts are the cached /anime/{id}/full
// payload (fetchExtras "facts": the series-root cour for About, Production and
// Source; the selected season's cour for Airing, one cached request more when
// it is not the root).
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { localBroadcast, nextBroadcastMs } from "./broadcastLocal";

import { fetchExtras, type AnimeFacts, type CourRef } from "./animeExtras";
import { openExternalUrl } from "./externalUrl";
import type { SourceFact } from "./mangaChapters";

/** Producers shown before "+N"; the full list is the row's hover (and a
 *  screen-reader-only copy). */
const PRODUCERS_SHOWN = 3;

interface Fact {
  k: string;
  v: ReactNode;
  /** Hover text for the value. */
  title?: string;
  /** A second, dimmer line under the value (the series line under a season
   *  source line). */
  sub?: string | null;
  /** Opens in the browser from a small link mark (MangaUpdates). */
  url?: string | null;
  /** A placeholder value ("Checking…", "Not available"): drawn dimmer. */
  muted?: boolean;
}

type GroupId = "about" | "airing" | "production" | "source";

/** Each group's slot in the two-column grid (column, row), fixed. */
const SLOT: Record<GroupId, { col: 1 | 2; row: 1 | 2 }> = {
  about: { col: 1, row: 1 },
  airing: { col: 2, row: 1 },
  production: { col: 1, row: 2 },
  source: { col: 2, row: 2 },
};

interface Group {
  id: GroupId;
  label: string;
  items: Fact[];
}

export interface DetailFactsProps {
  /** MAL cours (anime only; empty for everything else). */
  cours: CourRef[];
  genres?: string[] | null;
  country?: string | null;
  /** The season picked in the episode list (null: none, or arc view): the
   *  Airing group follows its MAL entry. */
  season?: number | null;
  /** The addon's studios: used only when MAL will not supply them. */
  studios?: string[] | null;
  /** The source rows for the selected season (null: not an anime with an
   *  episode list, so no source lookup). */
  sources?: SourceFact[] | null;
}

function fact(k: string, v: string, title?: string): Fact {
  return { k, v, title };
}

/** MAL's /full facts for one entry: null while out, then the answer (null
 *  value: none, or the lookup failed). */
function useFacts(malId: number | null): { answered: boolean; value: AnimeFacts | null } {
  const [facts, setFacts] = useState<{ malId: number; value: AnimeFacts | null } | null>(null);
  useEffect(() => {
    if (malId == null) return;
    let cancelled = false;
    void fetchExtras<AnimeFacts>("facts", malId).then((value) => {
      if (!cancelled) setFacts({ malId, value });
    });
    return () => { cancelled = true; };
  }, [malId]);
  const answered = malId == null || (facts != null && facts.malId === malId);
  return { answered, value: facts && facts.malId === malId ? facts.value : null };
}

/** The entry whose airing facts the Details list shows: the selected season's
 *  own (the last of its cours when MAL splits it, which is the latest one
 *  with listed episodes), the latest entry with no season selected, and the
 *  series root for a one-entry show. Null when the selected season maps to no
 *  entry: the root's slot and dates would be another season's. */
function airingCour(cours: CourRef[], season: number | null | undefined): CourRef | null {
  if (cours.length <= 1) {
    // One entry: the root, unless it is known NOT to cover the selected
    // season (a newly airing season with no MAL row yet).
    const c = cours[0] ?? null;
    return c && season != null && season >= 1 && c.seasons?.length && !c.seasons.includes(season) ? null : c;
  }
  if (season == null || season < 1) return cours[cours.length - 1];
  const own = cours.filter((c) => c.seasons?.includes(season));
  return own.length ? own[own.length - 1] : null;
}

export default function DetailFacts({ cours, season, genres, country, studios, sources }: DetailFactsProps) {
  // About and Production: the SERIES-root entry only (a per-cour list would
  // repeat "Manga", "Shounen" and the studio once per season).
  const malId = cours[0]?.malId ?? null;
  const root = useFacts(malId);
  const f = root.value;
  // MAL has answered for this id (with facts, with none, or the lookup
  // failed): only then may the addon's studios stand in.
  const malAnswered = root.answered;
  // Airing: the selected season's entry (2026-12-07, the user: The Apothecary
  // Diaries S03 read Season 1's "Sundays at 01:05 (JST)", Saturday morning in
  // New York, where Season 3 airs Fridays at 23:00 JST).
  const airCour = airingCour(cours, season);
  const airingOwn = useFacts(airCour && airCour.malId !== malId ? airCour.malId : null);
  const fa = airCour == null ? null : airCour.malId === malId ? f : airingOwn.value;
  // Which entry the Airing group speaks for, when the show has several.
  const airingLabel = cours.length > 1 && airCour ? airCour.label : null;

  const groups = useMemo<Group[]>(() => {
    const about: Fact[] = [];
    const airing: Fact[] = [];
    const production: Fact[] = [];
    const source: Fact[] = [];

    if (genres?.length) about.push(fact("Genres", genres.join(", ")));
    if (f?.demographics.length) about.push(fact("Demographic", f.demographics.join(", ")));
    if (f?.rating) about.push(fact("Rating", f.rating));
    if (country) about.push(fact("Country", country));

    if (fa?.status) airing.push(fact("Status", fa.status));
    if (fa?.premiered) airing.push(fact("Premiered", fa.premiered));
    if (fa?.aired) airing.push(fact("Aired", fa.aired));
    if (fa?.broadcast) {
      // MAL's slot is in JST; the line under it is the same slot in the
      // user's own zone (weekday and time), plus the next date while the
      // show is airing (a weekly slot: a skipped week is MAL's to know).
      const now = Date.now();
      const local = localBroadcast(fa.broadcast, now);
      const nextAt = local && /currently airing/i.test(fa.status ?? "") ? nextBroadcastMs(fa.broadcast, now) : null;
      const nextDate = nextAt != null
        ? new Date(nextAt).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
        : null;
      airing.push({
        ...fact("Broadcast", fa.broadcast),
        sub: local ? `${local}${nextDate ? `, next ${nextDate}` : ""}` : null,
      });
    }

    // Studios: MAL's for an anime (richer), the addon's otherwise, and the
    // addon's for an anime too once MAL answers with no studios or the lookup
    // fails. While MAL's answer is out for an anime, nothing.
    const malStudios = f?.studios ?? [];
    const studioList = cours.length > 0
      ? (malStudios.length > 0 || !malAnswered ? malStudios : (studios ?? []))
      : (studios ?? []);
    if (studioList.length) {
      production.push(fact(studioList.length > 1 ? "Studios" : "Studio", studioList.join(", ")));
    }
    if (f?.producers.length) {
      const all = f.producers;
      const shown = all.slice(0, PRODUCERS_SHOWN).join(", ");
      const more = all.length - PRODUCERS_SHOWN;
      production.push({
        k: "Producers",
        // The full list for assistive technology (the title is mouse-only).
        v: more > 0
          ? <>
              <span aria-hidden>{shown} <span className="text-white/55">+{more}</span></span>
              <span className="sr-only">{all.join(", ")}</span>
            </>
          : shown,
        title: more > 0 ? all.join(", ") : undefined,
      });
    }
    if (f?.licensors.length) production.push(fact("Licensors", f.licensors.join(", ")));

    if (f?.source) source.push(fact("Source", f.source));
    const mangaSourced = /manga|manhwa|manhua/i.test(f?.source ?? "");
    for (const s of sources ?? []) {
      // A real figure always shows; "Checking" / "Not available" only once MAL
      // names a manga-type source, so a light novel or an original never reads
      // as missing data it could not have had.
      if (s.kind === "manga" && !s.available && !mangaSourced) continue;
      source.push({
        k: s.label,
        v: s.value,
        title: s.title,
        sub: s.detail,
        url: s.available ? s.url : null,
        muted: !s.available,
      });
    }

    const out: Group[] = [
      { id: "about", label: "About", items: about },
      { id: "airing", label: airingLabel ? `Airing (${airingLabel})` : "Airing", items: airing },
      { id: "production", label: "Production", items: production },
      { id: "source", label: "Source material", items: source },
    ];
    return out.filter((g) => g.items.length > 0);
  }, [f, fa, airingLabel, malAnswered, genres, country, studios, cours.length, sources]);

  if (!groups.length) return null;
  const labelled = groups.length > 1;
  // Two columns only when each holds a group; otherwise one, in slot order.
  const split = groups.some((g) => SLOT[g.id].col === 1) && groups.some((g) => SLOT[g.id].col === 2);
  return (
    <div className="aura-facts">
      <div className={`aura-facts-grid${split ? " is-split" : ""}`}>
        {groups.map((g) => (
          <FactGroup key={g.id} group={g} labelled={labelled} split={split} />
        ))}
      </div>
    </div>
  );
}

function FactGroup({ group, labelled, split }: { group: Group; labelled: boolean; split: boolean }) {
  const headId = `aura-facts-${group.id}`;
  const slot = SLOT[group.id];
  return (
    <section
      className="aura-facts-group"
      aria-labelledby={labelled ? headId : undefined}
      // The fixed slot (read only by the two-column container query).
      style={split ? ({ "--facts-col": slot.col, "--facts-row": slot.row } as CSSProperties) : undefined}
    >
      {labelled && (
        <h2 id={headId} className="aura-facts-head">
          <span>{group.label}</span>
          <i aria-hidden />
        </h2>
      )}
      <dl className="aura-facts-list">
        {group.items.map((it) => (
          <div key={it.k} className="contents">
            <dt className="text-white/35 text-[10px] font-mono uppercase tracking-[0.16em] pt-0.5">
              {it.k}
            </dt>
            <dd className="min-w-0">
              <span className="flex items-start gap-1.5 min-w-0">
                <span
                  className={`text-[12.5px] leading-snug min-w-0 ${it.muted ? "text-white/55" : "text-white/80"}${it.title ? " cursor-help" : ""}`}
                  title={it.title}
                >
                  {it.v}
                </span>
                {it.url && (
                  <button
                    type="button"
                    className="aura-facts-link"
                    onClick={() => openExternalUrl(it.url!)}
                    aria-label={`Open the ${it.k.toLowerCase()} on MangaUpdates`}
                    title="Open on MangaUpdates"
                  >
                    <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden>
                      <path d="M4 1.5H1.5v7h7V6M6 1.5h2.5V4M8.5 1.5 4.5 5.5" stroke="currentColor"
                            strokeWidth="1.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                )}
              </span>
              {it.sub && (
                <span className="block text-white/55 text-[11px] leading-snug mt-0.5">{it.sub}</span>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
