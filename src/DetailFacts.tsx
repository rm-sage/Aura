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
//   Airing       Status, Premiered, Aired, Broadcast
//   Production   Studio(s), Producers, Licensors
//   Source       Source (MAL), then one row per source the anime adapts:
//                "Manga" and / or "Light novel" (sourceFacts in
//                mangaChapters.ts), each following the SEASON picked in the
//                episode list when Rust's per-season join is certain, else the
//                series line; the series line rides under a season line.
//
// A title with one group shows no heading at all (a film is just its list).
// Groups fill TWO stacks once the section is at least 30rem wide (a container
// query, glass-detail.css `.aura-facts`), so grouping costs no height: the
// headings are paid for by the second stack, and the list is shorter than the
// flat one was. Stacks are balanced by an estimate of each group's lines.
//
// Everything is content on the HUD panel (no glass, no backdrop pass), so
// Matte and Clear draw it alike. MAL facts are the cached /anime/{id}/full
// payload (fetchExtras "facts", the SERIES-root cour only), so this costs no
// request the old list did not already make.
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useState, type ReactNode } from "react";

import { fetchExtras, type AnimeFacts, type CourRef } from "./animeExtras";
import { openExternalUrl } from "./externalUrl";
import type { SourceFact } from "./mangaChapters";

/** Producers shown before "+N"; the full list is the row's hover. */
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
  /** Rough rendered lines, for balancing the two stacks. */
  weight: number;
}

interface Group {
  id: "about" | "airing" | "production" | "source";
  label: string;
  items: Fact[];
}

export interface DetailFactsProps {
  /** MAL cours (anime only; empty for everything else). */
  cours: CourRef[];
  genres?: string[] | null;
  country?: string | null;
  /** The addon's studios: used only when MAL will not supply them. */
  studios?: string[] | null;
  /** The source rows for the selected season (null: not an anime with an
   *  episode list, so no source lookup). */
  sources?: SourceFact[] | null;
}

/** Long values wrap in a half-width stack: about 30 characters a line. */
function lines(text: string): number {
  return Math.max(1, Math.ceil(text.length / 30));
}

function fact(k: string, v: string, title?: string): Fact {
  return { k, v, title, weight: lines(v) };
}

export default function DetailFacts({ cours, genres, country, studios, sources }: DetailFactsProps) {
  // The SERIES-root entry only: a per-cour list would repeat "Manga",
  // "Shounen" and the studio once per season.
  const malId = cours[0]?.malId ?? null;
  const [facts, setFacts] = useState<{ malId: number; value: AnimeFacts | null } | null>(null);
  useEffect(() => {
    if (malId == null) return;
    let cancelled = false;
    void fetchExtras<AnimeFacts>("facts", malId).then((value) => {
      if (!cancelled) setFacts({ malId, value });
    });
    return () => { cancelled = true; };
  }, [malId]);
  const f = facts && facts.malId === malId ? facts.value : null;

  const groups = useMemo<Group[]>(() => {
    const about: Fact[] = [];
    const airing: Fact[] = [];
    const production: Fact[] = [];
    const source: Fact[] = [];

    if (genres?.length) about.push(fact("Genres", genres.join(", ")));
    if (f?.demographics.length) about.push(fact("Demographic", f.demographics.join(", ")));
    if (f?.rating) about.push(fact("Rating", f.rating));
    if (country) about.push(fact("Country", country));

    if (f?.status) airing.push(fact("Status", f.status));
    if (f?.premiered) airing.push(fact("Premiered", f.premiered));
    if (f?.aired) airing.push(fact("Aired", f.aired));
    if (f?.broadcast) airing.push(fact("Broadcast", f.broadcast));

    // Studios: MAL's for an anime (richer), the addon's otherwise. While MAL's
    // answer is out for an anime, nothing (the old list did the same).
    const studioList = cours.length > 0 ? (f?.studios ?? []) : (studios ?? []);
    if (studioList.length) {
      production.push(fact(studioList.length > 1 ? "Studios" : "Studio", studioList.join(", ")));
    }
    if (f?.producers.length) {
      const all = f.producers;
      const shown = all.slice(0, PRODUCERS_SHOWN).join(", ");
      const more = all.length - PRODUCERS_SHOWN;
      production.push({
        k: "Producers",
        v: more > 0 ? <>{shown} <span className="text-white/55">+{more}</span></> : shown,
        title: more > 0 ? all.join(", ") : undefined,
        weight: lines(shown) + (more > 0 ? 0.2 : 0),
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
        weight: lines(s.value) + (s.detail ? lines(s.detail) * 0.85 : 0),
      });
    }

    const out: Group[] = [
      { id: "about", label: "About", items: about },
      { id: "airing", label: "Airing", items: airing },
      { id: "production", label: "Production", items: production },
      { id: "source", label: "Source material", items: source },
    ];
    return out.filter((g) => g.items.length > 0);
  }, [f, genres, country, studios, cours.length, sources]);

  // Two stacks, balanced greedily in reading order (a group's heading counts
  // as a line). One stack when there is only one group.
  const stacks = useMemo(() => {
    const a: Group[] = [];
    const b: Group[] = [];
    let wa = 0;
    let wb = 0;
    for (const g of groups) {
      const w = 1 + g.items.reduce((n, i) => n + i.weight, 0);
      if (wa <= wb) { a.push(g); wa += w; } else { b.push(g); wb += w; }
    }
    return b.length ? [a, b] : [a];
  }, [groups]);

  if (!groups.length) return null;
  const labelled = groups.length > 1;
  return (
    <div className="aura-facts">
      <div className={`aura-facts-grid${stacks.length > 1 ? " is-split" : ""}`}>
        {stacks.map((stack, i) => (
          <div key={i} className="aura-facts-stack">
            {stack.map((g) => <FactGroup key={g.id} group={g} labelled={labelled} />)}
          </div>
        ))}
      </div>
    </div>
  );
}

function FactGroup({ group, labelled }: { group: Group; labelled: boolean }) {
  const headId = `aura-facts-${group.id}`;
  return (
    <section className="aura-facts-group" aria-labelledby={labelled ? headId : undefined}>
      {labelled && (
        <h4 id={headId} className="aura-facts-head">
          <span>{group.label}</span>
          <i aria-hidden />
        </h4>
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
