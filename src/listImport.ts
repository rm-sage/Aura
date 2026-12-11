// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// listImport - "Import from AniList" and "Import from Simkl": the Watching
// list to the Library, the Planning (AniList) / Plan to Watch (Simkl) list to
// the Queue, each list picked on its own.
// Spec: docs/superpowers/specs/2026-12-02-anilist-lists-ratings-favourites.md
//
// API
//   runListImport(service): Promise<void>
//       One run at a time per service (a call during that service's run is
//       ignored). Reads the lists (`anilist_list` / `simkl_list` importLists)
//       and a `library_get`, maps each entry to an Aura id (exact, never
//       guessed, or the user's AniList "Fix match" pick for it; none =
//       unmatched, listed), skips what Aura already has, then
//       asks which lists to import (the offer below, answered by the
//       ListImportDialog a mounted ListImportRow draws), and writes ONLY the
//       chosen ones: ONE `library_put` for the Library part (built from a
//       second `library_get` read after the answer, so a long-open dialog
//       never echoes stale progress back; that read keeps removed rows, so a
//       title the user once removed is re-added with its stored state), one
//       `setManualWatchedMany(..., "planned")` for the Queue part.
//   useListImport(service) / getListImportState(service): ListImportState
//       { phase: "idle"|"reading"|"confirm"|"writing"|"done"|"error",
//         counts: { library, queue, unmatched, already }, unmatched: string[],
//         chose?: { library, queue }, error?: string, libraryFailed?: boolean,
//         scope?: string }
//       A result belongs to the account scope that ran it: it reads as idle
//       under any other scope, and is dropped on an account switch or a
//       sign-in change of its service.
//       While confirming, `counts` are what each list WOULD add; once done,
//       what WAS added (0 for a list not chosen), and `chose` says which lists
//       were picked. `unmatched` holds the unmatched titles (at most 200;
//       counts.unmatched is the total). `error` is a sentence for the
//       Settings row, never raw error text.
//   useListImportOffer(service) / answerListImport(service, choice | null)
//       The pending question while phase is "confirm". `null` cancels.
//   registerListImportHost(service): () => void
//       A row that can draw the dialog registers while mounted. A question
//       with no host mounted (or the last host unmounting) is a cancel, so a
//       run never waits on a dialog nobody can see.
//
// Id rules
//   AniList: imdb tt root, else kitsu:N, else mal:N. The tt root is used only
//     when it is the entry's OWN id: a season-0 row (a special, an OVA) and a
//     MOVIE whose row is not the movie carry the parent series' tt, so they
//     fall back to kitsu / mal. "movie" is written only for a MOVIE that maps
//     to its own id.
//   Simkl: show -> tt (series); movie -> tt (movie); anime -> tt, else
//     kitsu:N, else mal:N (series). An anime OVA / special / music video
//     never uses a tt (Simkl's may be the parent series'): kitsu, else mal,
//     else unmatched. An anime FILM (movie) is kitsu, else mal, else its tt
//     only when no other Simkl entry carries that tt. A show or movie with
//     no tt is unmatched.
//   Either: a TV entry sharing an id with a MOVIE one wins; seasons collapse
//     into one id; Watching wins over Planning for the same id.
// AniList Queue ids are seeded into listSync as "exists" (they came from
// AniList Planning: no read, never deleted). Simkl Queue ids are not seeded:
// listSync's Simkl pass finds them on Plan to Watch and records them "exists"
// itself (never created, so never deleted).
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { LibraryItem } from "./types";
import { normalizeLibrary } from "./libraryNormalize";
import { getManualWatchedScope, getManualWatchedState, setManualWatchedMany } from "./manualWatched";
import { getScrobbleConnections, subscribeScrobbleConnections, summaryFor, type ScrobbleAuthStatus } from "./scrobbleConn";
import { showAppToast } from "./AppToast";
import { markAnimeIds as markAnimeIdsBulk } from "./aiometadata";
import { seedListSyncExists } from "./listSync";
import { findPickByAnilistId } from "./anilistMatches";
import { peekCachedDetailById } from "./metaCache";
import { pickOverriddenByExactId } from "./pickOverride";
import { safeSetItem } from "./storageQuota";
import { refreshSimklBudget, simklQuotaSentence, simklQuotaUntil } from "./simklBudget";

export type ListImportService = "anilist" | "simkl";

export type ListImportPhase = "idle" | "reading" | "confirm" | "writing" | "done" | "error";

export interface ListImportCounts {
  /** Titles added (or, while confirming, that could be added) to the Library. */
  library: number;
  /** Titles added (or that could be added) to the Queue. */
  queue: number;
  /** List entries with no Aura id. */
  unmatched: number;
  /** Entries skipped because Aura already has them. */
  already: number;
}

export interface ListImportChoice {
  library: boolean;
  queue: boolean;
}

export interface ListImportState {
  phase: ListImportPhase;
  counts: ListImportCounts;
  unmatched: string[];
  /** Which lists the user picked (set once the dialog is answered). */
  chose?: ListImportChoice;
  error?: string;
  /** Simkl's daily limit refused the run: when it resets (wall ms). The row
   *  renders the "Resets in" sentence from this against the present (a
   *  sentence stored at the failure would freeze its countdown); `error`
   *  keeps the sentence as it read then, for the toast. */
  quotaUntil?: number;
  /** The Library write failed (the Queue part may still have landed). */
  libraryFailed?: boolean;
  /** The account scope (scrobbleConn `scope`) the run belonged to. A result
   *  is shown only under that scope, and is dropped on an account switch or
   *  when the service is connected, disconnected or reconnected. */
  scope?: string;
}

/** The question the dialog asks while phase is "confirm". */
export interface ListImportOffer {
  service: ListImportService;
  /** New titles for the Library (the Watching list). */
  library: number;
  /** New titles for the Queue (Planning / Plan to Watch) while the Library
   *  list is also imported. */
  queue: number;
  /** New titles for the Queue when the Library list is NOT imported: adds
   *  the Planning entries that share an id with a Watching title Aura does
   *  not have yet (with the Library list on, that title goes to the Library
   *  instead). Always >= `queue`. */
  queueAlone: number;
  unmatched: number;
}

export const LIST_IMPORT_SERVICE_LABEL: Record<ListImportService, string> = {
  anilist: "AniList",
  simkl: "Simkl",
};

/** The source list names, as each service calls them. */
export const LIST_IMPORT_LIST_LABEL: Record<ListImportService, { library: string; queue: string }> = {
  anilist: { library: "Watching", queue: "Planning" },
  simkl: { library: "Watching", queue: "Plan to Watch" },
};

const ZERO: ListImportCounts = { library: 0, queue: 0, unmatched: 0, already: 0 };
const IDLE: ListImportState = { phase: "idle", counts: ZERO, unmatched: [] };
const UNMATCHED_KEEP = 200;

// ---------------------------------------------------------------------------
// Store (per service)
// ---------------------------------------------------------------------------

const states: Record<ListImportService, ListImportState> = { anilist: IDLE, simkl: IDLE };
const offers: Record<ListImportService, ListImportOffer | null> = { anilist: null, simkl: null };
const resolvers: Record<ListImportService, ((c: ListImportChoice | null) => void) | null> = {
  anilist: null,
  simkl: null,
};
const hosts: Record<ListImportService, number> = { anilist: 0, simkl: 0 };
const running: Record<ListImportService, boolean> = { anilist: false, simkl: false };
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function set(service: ListImportService, next: ListImportState): void {
  states[service] = next;
  emit();
  syncAccountWatch();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

const SERVICES: readonly ListImportService[] = ["anilist", "simkl"];

/** A finished result (counts and the list's own titles) belongs to the
 *  account that ran it: drop it when the account scope moves, or when the
 *  service's own sign-in changes (connect, disconnect, reconnect, signed
 *  out), so another person never sees it under their account. A run in
 *  progress is left alone: its own scope checks handle a switch. */
function dropStale(only: ListImportService | null, scopeMoved: boolean): void {
  const scope = getScrobbleConnections().scope;
  let changed = false;
  for (const s of SERVICES) {
    if (running[s] || states[s].phase === "idle") continue;
    if (only !== null && only !== s) continue;
    if (scopeMoved && states[s].scope === scope) continue;
    states[s] = IDLE;
    changed = true;
  }
  if (changed) {
    emit();
    syncAccountWatch();
  }
}

/** Watchers held only while some service has a non-idle state, released
 *  when both are idle again. */
let accountWatch: (() => void) | null = null;
/** Bumped on each sign-in change the watcher sees, so a run that was out
 *  across a reconnect drops its result when it ends. */
const authGen: Record<ListImportService, number> = { anilist: 0, simkl: 0 };

function syncAccountWatch(): void {
  const need = SERVICES.some((s) => states[s].phase !== "idle");
  if (need && !accountWatch) {
    const onConn = () => dropStale(null, true);
    const onAuth = (ev: Event) => {
      // Every dispatcher names its service; one with no detail may be either.
      const detail = (ev as CustomEvent<unknown>).detail;
      const svc = detail && typeof detail === "object"
        ? (detail as Record<string, unknown>).service
        : undefined;
      if (svc === "anilist" || svc === "simkl") {
        authGen[svc] += 1;
        dropStale(svc, false);
      } else if (typeof svc !== "string") {
        for (const s of SERVICES) authGen[s] += 1;
        dropStale(null, false);
      }
    };
    const unsubscribe = subscribeScrobbleConnections(onConn);
    window.addEventListener("aura:scrobble-auth-changed", onAuth);
    accountWatch = () => {
      unsubscribe();
      window.removeEventListener("aura:scrobble-auth-changed", onAuth);
    };
  } else if (!need && accountWatch) {
    const release = accountWatch;
    accountWatch = null;
    release();
  }
}

/** The state to show: a finished result from another account scope reads as
 *  idle. The watcher above and the end of a run drop such a result; this is
 *  the belt to their braces. */
function visibleState(service: ListImportService): ListImportState {
  const s = states[service];
  if (
    (s.phase === "done" || s.phase === "error")
    && s.scope !== undefined
    && s.scope !== getScrobbleConnections().scope
  ) return IDLE;
  return s;
}

export function getListImportState(service: ListImportService): ListImportState {
  return visibleState(service);
}

export function useListImport(service: ListImportService): ListImportState {
  const get = () => visibleState(service);
  return useSyncExternalStore(subscribe, get, get);
}

export function useListImportOffer(service: ListImportService): ListImportOffer | null {
  const get = () => offers[service];
  return useSyncExternalStore(subscribe, get, get);
}

// ---------------------------------------------------------------------------
// Last run (persisted per account scope, read by Settings)
// ---------------------------------------------------------------------------

export interface ListImportLastRun {
  /** When the run finished (epoch ms). */
  at: number;
  /** Titles it added (Library + Queue); 0 for "nothing to import". */
  added: number;
  /** The service account that ran it (its username, lower-cased), when known.
   *  The stamp is kept per Stremio scope, so a different AniList / Simkl
   *  account connected under the same scope must not show it as its own
   *  (`lastRunFor`); a reconnect of the SAME account keeps it. */
  account?: string;
}

/** A username as stamped and compared (trimmed, lower-cased, capped). */
export function importAccountKey(name: string | null | undefined): string | undefined {
  if (typeof name !== "string") return undefined;
  const k = name.trim().toLowerCase();
  return k && k.length <= 200 ? k : undefined;
}

/** The stamp to show for the account connected now (`account`, its username):
 *  hidden when both are known and differ. An unknown side (an older stamp, a
 *  summary with no username) shows it, as before. */
export function lastRunFor(run: ListImportLastRun | null, account: string | null | undefined): ListImportLastRun | null {
  if (!run) return null;
  const now = importAccountKey(account);
  return run.account && now && run.account !== now ? null : run;
}

type LastRuns = Partial<Record<ListImportService, ListImportLastRun>>;

const LAST_RUN_PREFIX = "aura:list-import-last:v1:";
const LAST_RUN_SCOPES_KEY = "aura:list-import-scopes:v1";
/** Only the newest scopes keep a stamp (a sign-in rotates the scope). */
const LAST_RUN_MAX_SCOPES = 2;

/** The stamps of one scope, read once and kept until the scope moves or a
 *  run lands. Objects are replaced only on a change (stable identity). */
let lastRunCache: { scope: string; runs: LastRuns } | null = null;

function readLastRunEntry(v: unknown): ListImportLastRun | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.at !== "number" || !Number.isFinite(o.at) || o.at <= 0) return undefined;
  const added = typeof o.added === "number" && Number.isFinite(o.added) && o.added >= 0 ? Math.floor(o.added) : 0;
  const account = importAccountKey(typeof o.account === "string" ? o.account : null);
  return account ? { at: o.at, added, account } : { at: o.at, added };
}

function loadLastRuns(scope: string): LastRuns {
  const runs: LastRuns = {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(LAST_RUN_PREFIX + scope) ?? "null");
    if (typeof parsed === "object" && parsed !== null) {
      for (const s of SERVICES) {
        const e = readLastRunEntry((parsed as Record<string, unknown>)[s]);
        if (e) runs[s] = e;
      }
    }
  } catch { /* unreadable: no stamp */ }
  return runs;
}

/** Keep the stamps of the newest LAST_RUN_MAX_SCOPES scopes only. */
function touchLastRunScope(scope: string): void {
  let recent: string[] = [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(LAST_RUN_SCOPES_KEY) ?? "[]");
    if (Array.isArray(parsed)) recent = parsed.filter((s): s is string => typeof s === "string");
  } catch { /* unreadable: rebuilt from this scope */ }
  recent = [scope, ...recent.filter((s) => s !== scope)].slice(0, LAST_RUN_MAX_SCOPES);
  safeSetItem(LAST_RUN_SCOPES_KEY, JSON.stringify(recent));
  const keep = new Set(recent.map((s) => LAST_RUN_PREFIX + s));
  try {
    const drop: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LAST_RUN_PREFIX) && !keep.has(k)) drop.push(k);
    }
    for (const k of drop) localStorage.removeItem(k);
  } catch { /* storage unavailable: nothing to drop */ }
}

/** A run finished (a cancel is not a run): stamp it for `scope`. */
function stampLastRun(service: ListImportService, scope: string, added: number, account: string | undefined): void {
  if (!scope || scope === "guest") return;
  const entry: ListImportLastRun = account ? { at: Date.now(), added, account } : { at: Date.now(), added };
  const runs: LastRuns = { ...loadLastRuns(scope), [service]: entry };
  touchLastRunScope(scope);
  safeSetItem(LAST_RUN_PREFIX + scope, JSON.stringify(runs));
  lastRunCache = { scope, runs };
  emit();
}

function getLastRun(service: ListImportService): ListImportLastRun | null {
  const scope = getScrobbleConnections().scope;
  if (!scope || scope === "guest") return null;
  if (!lastRunCache || lastRunCache.scope !== scope) lastRunCache = { scope, runs: loadLastRuns(scope) };
  return lastRunCache.runs[service] ?? null;
}

function subscribeLastRun(cb: () => void): () => void {
  const off = subscribe(cb);
  // The stamp shown follows the current account scope.
  const offConn = subscribeScrobbleConnections(cb);
  return () => { off(); offConn(); };
}

/** When the last import of `service` ran under the current account, and how
 *  many titles it added. null with none, or as a guest. */
export function useListImportLastRun(service: ListImportService): ListImportLastRun | null {
  const get = () => getLastRun(service);
  return useSyncExternalStore(subscribeLastRun, get, get);
}

/** Answer the pending question (`null` cancels). No question: a no-op. */
export function answerListImport(service: ListImportService, choice: ListImportChoice | null): void {
  const resolve = resolvers[service];
  resolvers[service] = null;
  offers[service] = null;
  emit();
  resolve?.(choice);
}

/** Register a row that can draw the dialog. The cleanup cancels a pending
 *  question when the last host goes. */
export function registerListImportHost(service: ListImportService): () => void {
  hosts[service] += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    hosts[service] = Math.max(0, hosts[service] - 1);
    if (hosts[service] === 0 && resolvers[service]) answerListImport(service, null);
  };
}

function ask(offer: ListImportOffer): Promise<ListImportChoice | null> {
  const service = offer.service;
  if (hosts[service] === 0) return Promise.resolve(null);
  // A stale resolver (never expected: one run per service) is cancelled first.
  resolvers[service]?.(null);
  return new Promise((resolve) => {
    resolvers[service] = resolve;
    offers[service] = offer;
    emit();
  });
}

// ---------------------------------------------------------------------------
// One mapped list entry (either service)
// ---------------------------------------------------------------------------

interface MappedEntry {
  list: "library" | "queue";
  title: string;
  year: number | null;
  poster: string | null;
  /** The Aura id it imports as, or null (unmatched). */
  id: string | null;
  /** The Stremio type written for a NEW record. */
  type: "movie" | "series";
  /** Every id Aura could already hold this title under. */
  candidates: string[];
  anime: boolean;
  /** `state.genres` to write: an array replaces it (AniList), `"anime"` adds
   *  "Anime" to what is there (Simkl anime), null leaves it alone. */
  genres: string[] | "anime" | null;
  /** The AniList media id, for the listSync seed (AniList source only). */
  anilistId?: number;
}

/** Keep the TV entry when a TV and a MOVIE entry map to one id. */
function putPreferTv(map: Map<string, MappedEntry>, id: string, e: MappedEntry): void {
  const cur = map.get(id);
  if (!cur || (cur.type === "movie" && e.type !== "movie")) map.set(id, e);
}

function cleanTitle(v: unknown, fallback: string): string {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : fallback;
}

function httpsOrNull(v: unknown): string | null {
  return typeof v === "string" && /^https:\/\//i.test(v) ? v : null;
}

function posInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

function ttRoot(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^(tt\d+)/.exec(v.trim());
  return m ? m[1] : undefined;
}

// ---------------------------------------------------------------------------
// AniList wire shape (importLists)
// ---------------------------------------------------------------------------

interface AnilistEntry {
  anilistId: number;
  status: "CURRENT" | "PLANNING";
  title: string;
  year: number | null;
  format: string | null;
  poster: string | null;
  genres: string[];
  /** `movie`: the Fribb row the imdb id came from is a MOVIE row (true), is
   *  not (false), or the backend did not say (undefined). */
  ids: { imdb?: string; season?: number; kitsu?: number; mal?: number; movie?: boolean };
}

function parseAnilist(raw: unknown): AnilistEntry[] {
  if (!raw || typeof raw !== "object") return [];
  const list = (raw as Record<string, unknown>).entries;
  if (!Array.isArray(list)) return [];
  const out: AnilistEntry[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    if (r.status !== "CURRENT" && r.status !== "PLANNING") continue;
    const anilistId = posInt(r.anilistId) ?? 0;
    if (anilistId <= 0) continue;
    const idsRaw = (r.ids && typeof r.ids === "object" ? r.ids : {}) as Record<string, unknown>;
    const ids: AnilistEntry["ids"] = {};
    const imdb = ttRoot(idsRaw.imdb);
    if (imdb) ids.imdb = imdb;
    if (typeof idsRaw.season === "number") ids.season = idsRaw.season;
    // The Fribb row type, under whichever name the backend sends it.
    if (typeof idsRaw.type === "string" && idsRaw.type.trim()) {
      ids.movie = idsRaw.type.trim().toLowerCase() === "movie";
    } else if (typeof idsRaw.isMovie === "boolean") {
      ids.movie = idsRaw.isMovie;
    } else if (typeof idsRaw.movie === "boolean") {
      ids.movie = idsRaw.movie;
    }
    const kitsu = posInt(idsRaw.kitsu);
    if (kitsu) ids.kitsu = kitsu;
    const mal = posInt(idsRaw.mal);
    if (mal) ids.mal = mal;
    out.push({
      anilistId,
      status: r.status,
      title: cleanTitle(r.title, `AniList ${anilistId}`),
      year: typeof r.year === "number" && r.year > 0 ? r.year : null,
      format: typeof r.format === "string" ? r.format : null,
      poster: httpsOrNull(r.poster),
      genres: Array.isArray(r.genres) ? r.genres.filter((g): g is string => typeof g === "string").slice(0, 20) : [],
      ids,
    });
  }
  return out;
}

/** The entry's IMDb root, when it names THIS title. A season-0 row carries the
 *  parent series' tt (a special, an OVA, some films), and so does a MOVIE
 *  whose Fribb row is not a movie row; using it would write the series under
 *  the wrong id (or as a "movie" no addon can open). With no row type from the
 *  backend, a MOVIE with a season tag is treated as the parent's tt too. */
function anilistOwnImdb(e: AnilistEntry): string | null {
  const imdb = e.ids.imdb;
  if (!imdb) return null;
  if (e.ids.season === 0) return null;
  if (e.format === "MOVIE") {
    if (e.ids.movie !== undefined) return e.ids.movie ? imdb : null;
    return e.ids.season === undefined ? imdb : null;
  }
  return imdb;
}

function mapAnilist(e: AnilistEntry): MappedEntry {
  const imdb = anilistOwnImdb(e);
  const exact = imdb ?? (e.ids.kitsu ? `kitsu:${e.ids.kitsu}` : e.ids.mal ? `mal:${e.ids.mal}` : null);
  // The user's "Fix match" pick naming this AniList entry beats every other
  // id (spec precedence: pick > Fribb / yuna), whether or not the entry has
  // one: Fribb or AniList's own idMal nearly always give it a kitsu / mal id,
  // and a pick read only without one wrote the picked title a second time
  // under that id. The title's root id; the Library and Queue records are
  // keyed at the root, so the pick's season has nowhere to ride and only
  // decides the type. It leads the candidates, so "already have it" sees the
  // user's own title first. Not a pick AIOMetadata's exact season id now
  // overrides (pickOverride.ts): the rest of the app ignores it, and the
  // Detail row offers no Fix match to clear it. Nor a series' title-level
  // pick once the series lists a numeric season (as Queue sync and the hover
  // card read it): the Detail row then reads and writes only the selected
  // season, so that pick is out of sight there and cannot be cleared.
  const rawReverse = findPickByAnilistId(e.anilistId);
  const pickedDetail = rawReverse ? peekCachedDetailById(rawReverse.rootId) : null;
  const staleTitlePick = rawReverse != null && rawReverse.season === 0
    && pickedDetail != null
    && (pickedDetail.media_type ?? "").toLowerCase() !== "movie"
    && (pickedDetail.videos ?? []).some((v) => typeof v.season === "number");
  const reverse = rawReverse && !staleTitlePick && !pickOverriddenByExactId(pickedDetail, rawReverse.season) ? rawReverse : null;
  const id = reverse?.rootId ?? exact ?? null;
  // A pick's type is the picked TITLE's, not AniList's format (a film AniList
  // files as ONA, or a MOVIE entry picked for a series with no season
  // numbers): a season above 0 is a series; a title-level pick takes the
  // cached detail's type, else the format rule below. Otherwise "movie" only
  // for a MOVIE that maps to its own id (its own tt from a movie row, its own
  // kitsu / mal id); everything else is "series".
  const pickedType = (pickedDetail?.media_type ?? "").toLowerCase();
  const type: "movie" | "series" = reverse && reverse.season > 0
    ? "series"
    : reverse && (pickedType === "movie" || pickedType === "series")
      ? pickedType
      : e.format === "MOVIE" && id !== null ? "movie" : "series";
  const candidates: string[] = [];
  if (reverse) candidates.push(reverse.rootId);
  if (imdb && imdb !== reverse?.rootId) candidates.push(imdb);
  if (e.ids.kitsu) candidates.push(`kitsu:${e.ids.kitsu}`);
  if (e.ids.mal) candidates.push(`mal:${e.ids.mal}`);
  candidates.push(`anilist:${e.anilistId}`);
  return {
    list: e.status === "CURRENT" ? "library" : "queue",
    title: e.title,
    year: e.year,
    poster: e.poster,
    id,
    type,
    candidates,
    anime: true,
    genres: ["Anime", ...e.genres.filter((g) => !/^anime$/i.test(g.trim()))],
    anilistId: e.anilistId,
  };
}

// ---------------------------------------------------------------------------
// Simkl wire shape (importLists, scrobble_simkl.rs `ImportRow`)
// ---------------------------------------------------------------------------

interface SimklEntry {
  status: "watching" | "plantowatch";
  kind: "show" | "anime" | "movie";
  title: string;
  year: number | null;
  poster: string | null;
  animeType: string | null;
  ids: { simkl: number; imdb?: string; kitsu?: number; mal?: number; anilist?: number };
}

function parseSimkl(raw: unknown): SimklEntry[] {
  if (!raw || typeof raw !== "object") return [];
  const list = (raw as Record<string, unknown>).entries;
  if (!Array.isArray(list)) return [];
  const out: SimklEntry[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    if (r.status !== "watching" && r.status !== "plantowatch") continue;
    if (r.kind !== "show" && r.kind !== "anime" && r.kind !== "movie") continue;
    const idsRaw = (r.ids && typeof r.ids === "object" ? r.ids : {}) as Record<string, unknown>;
    const simkl = posInt(idsRaw.simkl);
    if (!simkl) continue;
    const ids: SimklEntry["ids"] = { simkl };
    const imdb = ttRoot(idsRaw.imdb);
    if (imdb) ids.imdb = imdb;
    const kitsu = posInt(idsRaw.kitsu);
    if (kitsu) ids.kitsu = kitsu;
    const mal = posInt(idsRaw.mal);
    if (mal) ids.mal = mal;
    const anilist = posInt(idsRaw.anilist);
    if (anilist) ids.anilist = anilist;
    out.push({
      status: r.status,
      kind: r.kind,
      title: cleanTitle(r.title, `Simkl ${simkl}`),
      year: typeof r.year === "number" && r.year > 0 ? r.year : null,
      poster: httpsOrNull(r.poster),
      animeType: typeof r.animeType === "string" ? r.animeType.toLowerCase() : null,
      ids,
    });
  }
  return out;
}

/** Anime subtypes whose Simkl tt may be the parent series'. */
const SIMKL_SIDE_STORY = new Set(["ova", "special", "music video", "music", "pv", "cm"]);

function mapSimklAll(entries: SimklEntry[]): MappedEntry[] {
  const shared = simklSharedTts(entries);
  return entries.map((e) => mapSimkl(e, shared));
}

/** The tt roots more than one Simkl title carries (any kind, either list;
 *  the same Simkl id twice is one title). */
function simklSharedTts(entries: SimklEntry[]): Set<string> {
  const owner = new Map<string, number>();
  const shared = new Set<string>();
  for (const e of entries) {
    const tt = e.ids.imdb;
    if (!tt) continue;
    const prev = owner.get(tt);
    if (prev === undefined) owner.set(tt, e.ids.simkl);
    else if (prev !== e.ids.simkl) shared.add(tt);
  }
  return shared;
}

function mapSimkl(e: SimklEntry, sharedTts: Set<string>): MappedEntry {
  const list = e.status === "watching" ? "library" : "queue";
  const base = { list, title: e.title, year: e.year, poster: e.poster } as const;
  if (e.kind !== "anime") {
    const id = e.ids.imdb ?? null;
    return {
      ...base,
      id,
      type: e.kind === "movie" ? "movie" : "series",
      candidates: id ? [id] : [],
      anime: false,
      genres: null,
    };
  }
  const film = e.animeType === "movie";
  const sideStory = e.animeType !== null && SIMKL_SIDE_STORY.has(e.animeType);
  const kitsu = e.ids.kitsu ? `kitsu:${e.ids.kitsu}` : null;
  const mal = e.ids.mal ? `mal:${e.ids.mal}` : null;
  // An anime film's Simkl tt may be the parent series' (a recap or
  // compilation film), and written as "movie" it would open nothing: kitsu,
  // else mal, first; the tt only when no other entry carries it.
  const filmTt = e.ids.imdb && !sharedTts.has(e.ids.imdb) ? e.ids.imdb : undefined;
  const imdb = sideStory ? undefined : film ? filmTt : e.ids.imdb;
  const id = film ? (kitsu ?? mal ?? imdb ?? null) : (imdb ?? kitsu ?? mal);
  const candidates: string[] = [];
  if (imdb) candidates.push(imdb);
  if (kitsu) candidates.push(kitsu);
  if (mal) candidates.push(mal);
  if (e.ids.anilist) candidates.push(`anilist:${e.ids.anilist}`);
  return {
    ...base,
    id,
    type: film ? "movie" : "series",
    candidates,
    anime: true,
    genres: "anime",
  };
}

// ---------------------------------------------------------------------------
// Library helpers
// ---------------------------------------------------------------------------

function hasProgress(item: LibraryItem): boolean {
  const st = (item.state ?? {}) as Record<string, unknown>;
  const n = (k: string) => (typeof st[k] === "number" ? st[k] as number : 0);
  return n("timeOffset") > 0
    || n("timesWatched") > 0
    || n("flaggedWatched") > 0
    || (typeof st.video_id === "string" && st.video_id.length > 0);
}

function nowIso(): string {
  return new Date().toISOString();
}

/** A Stremio library change for an imported title. The same shape and the
 *  same state rules as libraryActions.ts `buildChange` (which is module
 *  private): the RAW record's state is echoed back verbatim (millisecond
 *  progress untouched), and with only a normalized record the two progress
 *  fields are dropped rather than written rescaled. A record that already
 *  exists (a `temp` Continue Watching row, or a `removed` row the user took
 *  out of the Library earlier) keeps its own name, art and state, which
 *  came from the user's addons. For an anime title `state.genres` carries
 *  "Anime" so the library's anime detection (App.loadLibrary) classifies it. */
function importChange(
  e: MappedEntry,
  id: string,
  existing: LibraryItem | null,
  rawExisting: LibraryItem | null,
): Record<string, unknown> {
  let baseState: Record<string, unknown>;
  if (rawExisting) {
    baseState = { ...((rawExisting.state ?? {}) as Record<string, unknown>) };
  } else {
    baseState = { ...((existing?.state ?? {}) as Record<string, unknown>) };
    delete baseState.timeOffset;
    delete baseState.duration;
  }
  const nextState: Record<string, unknown> = { ...baseState };
  if (Array.isArray(e.genres)) {
    nextState.genres = e.genres;
  } else if (e.genres === "anime") {
    const cur = Array.isArray(baseState.genres)
      ? (baseState.genres as unknown[]).filter((g): g is string => typeof g === "string")
      : [];
    nextState.genres = cur.some((g) => /^anime$/i.test(g.trim())) ? cur : ["Anime", ...cur];
  }
  return {
    _id:        id,
    type:       existing?.media_type || e.type,
    name:       existing?.name || e.title,
    poster:     existing?.poster ?? e.poster ?? null,
    background: existing?.background ?? null,
    logo:       existing?.logo ?? null,
    year:       existing?.year ?? (e.year ? String(e.year) : null),
    removed:    false,
    temp:       false,
    _ctime:     existing?.ctime ?? nowIso(),
    _mtime:     nowIso(),
    state:      nextState,
  };
}

/** Mark imported anime ids as anime. A kitsu / mal id is anime by its prefix
 *  already, so only tt ids are stamped, in ONE write of the anime-id set (and
 *  one subscriber notice) per list, however many titles it holds. */
function markAnimeIds(entries: Iterable<readonly [string, MappedEntry]>): void {
  const tt: string[] = [];
  for (const [id, e] of entries) if (e.anime && /^tt\d+/.test(id)) tt.push(id);
  if (tt.length > 0) markAnimeIdsBulk(tt);
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `quotaUntil`: when Simkl's daily limit resets (0: unknown). */
function errorSentence(service: ListImportService, code: string, quotaUntil = 0): string {
  const name = LIST_IMPORT_SERVICE_LABEL[service];
  if (code === "quota" && service === "simkl" && quotaUntil > Date.now()) return simklQuotaSentence(quotaUntil);
  switch (code) {
    case "not_connected": return `${name} is not connected.`;
    case "signed_out": return `${name} signed you out. Reconnect it, then try again.`;
    case "rate_limited": return `${name} is busy right now. Try again in a few minutes.`;
    case "quota": return `${name} has had too many requests from this account today. Try again tomorrow.`;
    case "not_configured": return `${name} is not available in this build.`;
    default: return `Could not read your ${name} lists. Try again later.`;
  }
}

function errCode(e: unknown): string {
  return (typeof e === "string" ? e : e instanceof Error ? e.message : String(e)).trim();
}

/** The import needs a Stremio account (it writes the Library and Queue). */
const SIGN_IN_FIRST = "Sign in to your Stremio account first.";

/** The account moved after the user picked what to import, before anything
 *  was written. Said out loud, never a silent drop back to idle (the result
 *  itself is dropped with the scope, so only the toast reaches the user). */
const CANCELLED_ACCOUNT_CHANGED = "Import cancelled: your account changed.";

const COMMAND: Record<ListImportService, string> = { anilist: "anilist_list", simkl: "simkl_list" };

/** Run the import (see the header). Never throws. */
export async function runListImport(service: ListImportService): Promise<void> {
  if (running[service]) return;
  running[service] = true;
  const startScope = getScrobbleConnections().scope;
  const startGen = authGen[service];
  try {
    await runInner(service);
  } catch (e) {
    console.warn(`[list-import] ${service} failed:`, errCode(e));
    const error = "The import stopped unexpectedly. Try again.";
    set(service, { phase: "error", counts: ZERO, unmatched: [], error, scope: startScope });
    showAppToast(error, { tone: "danger" });
  } finally {
    // A question left open by a throw must not outlive the run.
    if (resolvers[service]) answerListImport(service, null);
    running[service] = false;
    // The account moved, or the service signed in again, while the run was
    // out (the watcher skips a running service): its result is not this
    // account's to show.
    dropStale(service, authGen[service] === startGen);
  }
}

async function runInner(service: ListImportService): Promise<void> {
  const name = LIST_IMPORT_SERVICE_LABEL[service];
  const conn = getScrobbleConnections();
  // The row's error line is a live region mounted WITH its text, which screen
  // readers often skip; the toast host's always-mounted alert region speaks it.
  const fail = (error: string, quotaUntil?: number) => {
    set(service, { phase: "error", counts: ZERO, unmatched: [], error, quotaUntil, scope: conn.scope });
    showAppToast(error, { tone: "danger" });
  };
  if (!conn[service]) {
    fail(errorSentence(service, "not_connected"));
    return;
  }
  // A guest can connect the service (scrobbling works), but the import writes
  // the Stremio Library and Queue, which need an account: say that, not "not
  // connected" under a row that shows the service connected.
  if (conn.scope === "guest") {
    fail(SIGN_IN_FIRST);
    return;
  }
  set(service, { phase: "reading", counts: ZERO, unmatched: [], scope: conn.scope });

  const sess = await invoke<{ auth_key?: string } | null>("get_session").catch(() => null);
  const authKey = sess?.auth_key ?? "";
  if (!authKey || authKey.slice(0, 12) !== conn.scope) {
    fail(SIGN_IN_FIRST);
    return;
  }

  let mapped: MappedEntry[];
  let raw: LibraryItem[];
  // Which service account this run reads (its username), for the last-run
  // stamp. A local keyring read; a failure only leaves the stamp unowned.
  let account: string | undefined;
  try {
    const [lists, lib, auth] = await Promise.all([
      invoke<unknown>(COMMAND[service], { scope: conn.scope, action: { kind: "importLists" } })
        .catch((e) => { throw new Error(`list:${errCode(e)}`); }),
      invoke<LibraryItem[]>("library_get", { authKey })
        .catch((e) => { throw new Error(`library:${errCode(e)}`); }),
      invoke<ScrobbleAuthStatus>("get_scrobble_auth_status", { scope: conn.scope }).catch(() => null),
    ]);
    account = importAccountKey(summaryFor(auth, service)?.username);
    mapped = service === "anilist" ? parseAnilist(lists).map(mapAnilist) : mapSimklAll(parseSimkl(lists));
    raw = Array.isArray(lib) ? lib.filter((i) => i && typeof i.id === "string") : [];
  } catch (e) {
    const msg = errCode(e);
    let quotaUntil = 0;
    if (service === "simkl" && msg === "list:quota") {
      await refreshSimklBudget(conn.scope);
      quotaUntil = simklQuotaUntil(conn.scope);
    }
    fail(msg.startsWith("library:")
      ? (msg === "library:SESSION_EXPIRED"
        ? "Your Stremio session expired. Sign in again, then try again."
        : "Could not read your Stremio library. Try again later.")
      : errorSentence(service, msg.replace(/^list:/, ""), quotaUntil),
      quotaUntil > Date.now() ? quotaUntil : undefined);
    return;
  }

  // The account may have changed while the reads were out.
  if (getScrobbleConnections().scope !== conn.scope) {
    set(service, IDLE);
    return;
  }

  const library = normalizeLibrary(raw);
  const libById = new Map(library.map((i) => [i.id, i] as const));
  const inLibrary = (id: string) => {
    const it = libById.get(id);
    return !!it && !it.removed && !it.temp;
  };
  const libraryProgress = (id: string) => {
    const it = libById.get(id);
    return !!it && !it.removed && hasProgress(it);
  };

  // Map, dedupe (seasons collapse into one Aura id; Watching wins over
  // Planning for the same id), and skip what Aura already has.
  const watching = new Map<string, MappedEntry>();
  const planning = new Map<string, MappedEntry>();
  const unmatchedTitles: string[] = [];
  const unmatchedSeen = new Set<string>();
  let unmatchedCount = 0;
  let already = 0;
  // Planning entries that share an id with a Watching title Aura does not
  // have yet: with the Library list imported that title goes to the Library
  // (so these are not queued); with it off they are queued like any other.
  const onWatching = new Map<string, MappedEntry>();
  const noteUnmatched = (e: MappedEntry) => {
    unmatchedCount += 1;
    if (!unmatchedSeen.has(e.title) && unmatchedTitles.length < UNMATCHED_KEEP) {
      unmatchedSeen.add(e.title);
      unmatchedTitles.push(e.title);
    }
  };
  // Every id some season of which is being watched: none of them goes to the
  // Queue while the Library list is imported; one already in the Library
  // never does.
  const currentIds = new Set<string>();
  for (const e of mapped) {
    if (e.list === "library" && e.id) currentIds.add(e.id);
  }
  // Watching first, so `watching` is complete when Planning is sorted.
  for (const e of mapped) {
    if (e.list !== "library") continue;
    const id = e.id;
    if (!id) { noteUnmatched(e); continue; }
    if (e.candidates.some(inLibrary)) { already += 1; continue; }
    putPreferTv(watching, id, e);
  }
  for (const e of mapped) {
    if (e.list === "library") continue;
    const id = e.id;
    if (!id) { noteUnmatched(e); continue; }
    if (e.candidates.some((c) => getManualWatchedState(c) !== null || libraryProgress(c))) {
      already += 1;
      continue;
    }
    if (currentIds.has(id)) {
      if (watching.has(id)) putPreferTv(onWatching, id, e);
      else already += 1; // its Watching title is already in the Library
      continue;
    }
    putPreferTv(planning, id, e);
  }

  const counts: ListImportCounts = {
    library: watching.size,
    queue: planning.size,
    unmatched: unmatchedCount,
    already,
  };

  if (watching.size === 0 && planning.size === 0) {
    // Only "already in Aura" when something was; a run where nothing matched
    // (or the lists are empty) says so instead.
    showAppToast(
      already > 0 ? `Your ${name} lists are already in Aura`
        : unmatchedCount > 0 ? `No ${name} titles could be matched in Aura`
        : `Your ${name} lists have nothing to import`,
    );
    set(service, { phase: "done", counts, unmatched: unmatchedTitles, scope: conn.scope });
    stampLastRun(service, conn.scope, 0, account);
    return;
  }

  set(service, { phase: "confirm", counts, unmatched: unmatchedTitles, scope: conn.scope });
  const choice = await ask({
    service,
    library: watching.size,
    queue: planning.size,
    queueAlone: planning.size + onWatching.size,
    unmatched: unmatchedCount,
  });
  const doLibrary = !!choice?.library && watching.size > 0;
  // Library off: the Planning entries held back for it are queued after all.
  if (choice && !doLibrary) {
    for (const [id, e] of onWatching) putPreferTv(planning, id, e);
  }
  const doQueue = !!choice?.queue && planning.size > 0;
  if (!doLibrary && !doQueue) {
    set(service, IDLE);
    return;
  }
  if (getScrobbleConnections().scope !== conn.scope) {
    fail(CANCELLED_ACCOUNT_CHANGED);
    return;
  }
  const chose: ListImportChoice = { library: doLibrary, queue: doQueue };

  const writingCounts: ListImportCounts = { ...counts, queue: planning.size };
  set(service, { phase: "writing", counts: writingCounts, unmatched: unmatchedTitles, chose, scope: conn.scope });

  // Library: ONE library_put, built from a library_get read AFTER the answer
  // (the dialog can stay open a long time, and a record's progress echoed
  // from the first read would rewind a newer one).
  let libraryAdded = 0;
  let libraryFailed = false;
  let libraryWanted = watching.size;
  if (doLibrary) {
    let fresh: LibraryItem[] | null = null;
    // Rows the user removed earlier. Stremio never deletes a library record:
    // a removed one keeps its state (timesWatched, the watched bitfield,
    // video_id, lastWatched) under `removed: true`, and datastorePut replaces
    // the whole record, so re-adding one from scratch would wipe that state.
    // Its raw record is echoed back instead (only removed / temp / _mtime /
    // genres change), as the official clients do on a re-add. Never used for
    // the "already in Library" test, which reads live rows only.
    let removedRawById = new Map<string, LibraryItem>();
    try {
      const lib = await invoke<LibraryItem[]>("library_get", { authKey, includeRemoved: true });
      const all = Array.isArray(lib) ? lib.filter((i) => i && typeof i.id === "string") : [];
      fresh = all.filter((i) => !i.removed);
      removedRawById = new Map(all.filter((i) => i.removed).map((i) => [i.id, i] as const));
    } catch (e) {
      libraryFailed = true;
      console.warn(`[list-import] ${service} library re-read failed:`, errCode(e));
    }
    if (fresh && getScrobbleConnections().scope !== conn.scope) {
      // Nothing written yet (the Queue part comes after this, so it is
      // cancelled with it).
      fail(CANCELLED_ACCOUNT_CHANGED);
      return;
    }
    if (fresh) {
      const freshLib = normalizeLibrary(fresh);
      const freshById = new Map(freshLib.map((i) => [i.id, i] as const));
      const freshRawById = new Map(fresh.map((i) => [i.id, i] as const));
      const nowInLibrary = (id: string) => {
        const it = freshById.get(id);
        return !!it && !it.removed && !it.temp;
      };
      const changes: Record<string, unknown>[] = [];
      const written = new Map<string, MappedEntry>();
      for (const [id, e] of watching) {
        // Added on another client while the dialog was open.
        if (e.candidates.some(nowInLibrary)) { already += 1; continue; }
        const removedRaw = removedRawById.get(id) ?? null;
        changes.push(importChange(
          e,
          id,
          freshById.get(id) ?? removedRaw,
          freshRawById.get(id) ?? removedRaw,
        ));
        written.set(id, e);
      }
      libraryWanted = changes.length;
      if (changes.length > 0) {
        try {
          await invoke("library_put", { authKey, changes });
          libraryAdded = changes.length;
          markAnimeIds(written);
        } catch (e) {
          libraryFailed = true;
          console.warn(`[list-import] ${service} library_put failed:`, errCode(e));
        }
      }
    }
    // A failed write re-reads too (App's listener), as libraryToggle's callers do.
    window.dispatchEvent(new CustomEvent("aura:library-changed"));
  }

  // The Queue store follows the account at once on a switch (App moves the
  // manual-watched scope before the scrobbleConn snapshot catches up), so the
  // checks above can pass while the marks would land in ANOTHER account's
  // Queue, and its list sync would then send them to that account's
  // AniList / Simkl. Re-read the session and check the store's scope right
  // before the write (nothing is awaited between this and the write). A
  // mismatch, or a session read that fails, skips the Queue part and its
  // seeds; the Library part (if any) went to the account that read the lists,
  // and its outcome is still reported below (toast and done state), never
  // dropped in silence: the user would think nothing was written.
  let queueSkip: "changed" | "unchecked" | null = null;
  if (doQueue) {
    const now = await invoke<{ auth_key?: string } | null>("get_session").catch(() => null);
    const nowKey = now?.auth_key ?? "";
    const moved = (!!nowKey && nowKey.slice(0, 12) !== conn.scope)
      || getManualWatchedScope() !== `user-${conn.scope}`
      || getScrobbleConnections().scope !== conn.scope;
    if (moved || !nowKey) {
      // No key and nothing else moved: the session read failed (or the
      // session is gone), so the account could not be confirmed.
      queueSkip = moved ? "changed" : "unchecked";
      console.warn(`[list-import] ${service} account ${moved ? "changed" : "unconfirmed"} before the Queue write; Queue part skipped`);
    }
  }
  if (queueSkip && !doLibrary) {
    // Queue only, and nothing was written.
    fail(queueSkip === "changed"
      ? CANCELLED_ACCOUNT_CHANGED
      : "Import cancelled: your Stremio account could not be checked. Try the import again.");
    return;
  }

  // Queue: only ids that still have no manual state (a mark made while the
  // dialog was open is never overwritten).
  const queueIds = doQueue && !queueSkip
    ? [...planning.keys()].filter((id) => getManualWatchedState(id) === null)
    : [];
  if (queueIds.length > 0) {
    if (service === "anilist") {
      // Seed BEFORE the marks land: the Queue change schedules a list-sync
      // pass, which then finds these recorded as "exists" (no AniList read,
      // no write, and a later removal from the Queue only forgets them).
      const seeds: (readonly [string, number])[] = [];
      for (const id of queueIds) {
        const aid = planning.get(id)?.anilistId;
        if (aid) seeds.push([id, aid] as const);
      }
      seedListSyncExists(conn.scope, seeds);
    }
    setManualWatchedMany(queueIds, "planned");
    markAnimeIds(queueIds.map((id) => [id, planning.get(id) as MappedEntry] as const));
  }

  const done: ListImportCounts = { ...counts, library: libraryAdded, queue: queueIds.length, already };
  // The Queue part was picked but skipped (see above): the Library part's
  // outcome is reported with why the Queue part did not run.
  const skipNote = queueSkip === "changed"
    ? ". The Queue part was skipped because your account changed"
    : queueSkip === "unchecked"
      ? ". The Queue part was skipped because your Stremio account could not be checked. Try the import again"
      : "";
  if (libraryFailed) {
    showAppToast(
      `Could not add ${plural(libraryWanted, "title", "titles")} to your Library`
        + (queueIds.length > 0 ? `. Added ${queueIds.length} to Queue` : "")
        + skipNote,
      { tone: "danger" },
    );
  } else if (queueSkip) {
    showAppToast(`Added ${libraryAdded} to your Library${skipNote}`);
  } else {
    const parts: string[] = [];
    if (doLibrary) parts.push(`${libraryAdded} to Library`);
    if (doQueue) parts.push(`${queueIds.length} to Queue`);
    showAppToast(`Imported ${parts.join(" and ")}`, { tone: "success" });
  }
  set(service, {
    phase: "done",
    counts: done,
    unmatched: unmatchedTitles,
    // A skipped Queue part reads as not chosen, so the row reports only the
    // Library part (with its libraryFailed line when that failed too).
    chose: queueSkip ? { library: chose.library, queue: false } : chose,
    ...(libraryFailed ? { libraryFailed } : {}),
    scope: conn.scope,
  });
  // A run that added nothing because every write failed is not a run to show
  // as "last run, 0 added".
  if (done.library + done.queue > 0 || !libraryFailed) {
    stampLastRun(service, conn.scope, done.library + done.queue, account);
  }
}
