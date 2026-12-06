// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Module-level pieces of the skip chain (handlePlayStream in App.tsx owns
// every stamp): skip_detect wire shapes, the AniSkip cache, the chapter
// poll, the PublicMetaDB fetch and the theme-song join. Moved verbatim out
// of App.tsx; see .claude/rules/skip-detection.md.

import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { PersistentCache } from "../persistentCache";
import {
  LAYER1_SWAP_SOURCE, fitCrowdToDuration, windowsFromChapters,
  type PreparedWindow, type SkipMode,
} from "../skipWindows";
import type { AnimeTheme, AnimeThemes } from "../animeExtras";
import type { PlaybackPayload } from "./usePlayback";


/** skip_detect wire shapes (Rust skipdetect/job.rs; no serde renames, so the
 *  names are the Rust field names). */
export interface SkipDetectWindow {
  start: number;
  end: number;
  /** "animethemes" (Layer 1), "animethemes-early" (the provisional opening,
   *  prompt-only until the full match replaces it), "animethemes-swap" (the
   *  other kind's song in this kind's place, prompt-only) or "continuity"
   *  (Layer 3). */
  source: string;
  auto_eligible: boolean;
  /** A Layer 1 ending whose theme is Transition-only (its start is the
   *  song's, not the ending's). */
  transition?: boolean;
  theme?: string | null;
  /** A Layer 1 window whose edges were refined with its region's levels
   *  (final). False for a streaming acceptance, whose end is still the theme
   *  file's: it is shown as Likely, not Verified, until refined. */
  refined?: boolean;
}
export interface SkipDetectSnapshot {
  generation: number;
  state: "idle" | "running" | "done" | "cancelled" | "unavailable";
  from_cache: boolean;
  op: SkipDetectWindow | null;
  ed: SkipDetectWindow | null;
  op_note: string | null;
  ed_note: string | null;
  /** What Layer 1 concluded per kind (Rust `L1State`): "pending", "matched",
   *  "informative", "no_themes", "unavailable", "not_requested", "unknown". */
  op_l1?: string | null;
  ed_l1?: string | null;
  /** The audio Layer 1 searched per kind, media seconds (HEAD: 0 to the end
   *  it decoded; TAIL: its origin to the final media end). Absent until that
   *  region has run. */
  op_region?: [number, number] | null;
  ed_region?: [number, number] | null;
  media_end: number | null;
  media_end_final: boolean;
  /** The mapped audio track's DURATION tag from the probe (absent without
   *  one): a measured media end, usable before or without a TAIL read. */
  media_end_probe?: number | null;
}
export type SkipDetectReply =
  | { result: "detected"; snapshot: SkipDetectSnapshot; superseded: boolean }
  | { result: "cancelled"; generation: number }
  | { result: "status"; snapshot: SkipDetectSnapshot | null }
  | { result: "prefetch"; started: boolean };

export interface AniSkipResult {
  found: boolean;
  windows: {
    kind: string; start: number; end: number; source: string; skip_id?: string | null;
    /** The submitter's episode length (s), 0 when unknown. Absent in entries
     *  cached before it was carried, which are refetched. */
    episode_length?: number;
  }[];
}

// 3-day cache for AniSkip windows. Still skips the network round-trip
// on a binge / same-week re-watch (the common case), but the previous
// 30-day TTL meant a community CORRECTION to an episode's timestamps
// stayed invisible for up to a month for anyone who'd watched it once.
// 3 days is the balance: corrections surface within days, re-watches
// inside the window stay free. Negative results are still never cached
// (see the fetch site), so a freshly-contributed not-found → found
// flip is picked up on the very next watch regardless of this TTL.
export const aniskipCache = new PersistentCache<AniSkipResult>({
  storageKey: "aura:aniskip-cache:v1",
  ttlMs:      3 * 24 * 60 * 60 * 1000,
  maxEntries: 600,
});

/** Slice of BackendSettings used by the AniSkip resolver. Avoids
 *  importing the full BackendSettings interface (lives in SettingsView)
 *  which would create a circular-ish dependency. */
export interface BackendSettingsLite {
  skip_op_mode?: string;
  skip_ed_mode?: string;
  skip_recap_mode?: string;
  skip_treat_mixed_op_as_op?: boolean;
  next_up_lead_seconds?: number;
}

// ---------------------------------------------------------------------------
// Chapter-driven skip windows (OP/ED from embedded chapters). Many releases
// ship chapter markers titled "Opening", "OP", "Ending", "ED", "Recap",
// "Preview", etc. We complement AniSkip / IntroDB / PublicMetaDB / the layered
// detector by reading MPV's chapter-list a few seconds after load and merging
// any matching chapters as additional skip windows.
//
// The pure half (what a title means, ranking, modes, the media-end clamp)
// lives in skipWindows.ts so a node check can exercise it. This function only
// polls mpv and DERIVES windows: it does not stamp. The skip chain in
// handlePlayStream owns every stamp of the load (see `stamp` there).
//
// `modeFor(kind)` returns the user's "off"/"prompt"/"auto" preference per
// window kind, so a chapter OP picks up the OP mode the user configured.
// Chapter titles are matched case-insensitively. A chapter's end is the next
// chapter's start (or the duration): MPV chapters store start only.
// ---------------------------------------------------------------------------

export interface MpvChapter {
  title?: string | null;
  time?:  number | null;
}

export interface ChapterMerge {
  /** Raw list (existing fitted to the file + chapter-derived), UNDEDUPED and
   *  NOT mode-applied: every stamp elects over all sources at once. */
  windows:  PreparedWindow[];
  /** mpv's container duration as read by the poll (0 when it never came). */
  duration: number;
  note:     string;
  /** The crowd rows as fetched (NOT fitted to the file) and the chapters the
   *  poll read: kept so a duration that arrives only after the poll can
   *  rebuild `windows` against the real duration (the other-cut and
   *  past-the-end checks, the last chapter's span, the preview region). */
  crowd:    PreparedWindow[];
  chapters: MpvChapter[] | null;
}

/**
 * Name the song playing in each OP/ED window, from the MAL theme list.
 *
 * THE JOIN. MAL theme episode ranges are expressed in MAL-LOCAL, per-cour
 * numbering, and so is the episode number this chain already computes for
 * AniSkip (see the `episodeNum` note further down: cour 1's MAL id with an
 * absolute episode 404s, cour 2's with a local one is correct). So the pair
 * needed here is the pair AniSkip already had to get right, and this is NOT
 * the numbering-mismatch problem `arc_align.rs` exists to solve.
 *
 * WHAT MAKES IT SAFE is the refusal to guess. A song is attached only when
 * exactly ONE theme of that kind covers the episode. Three cases deliberately
 * yield nothing, and each falls back to the existing generic label:
 *
 *   - the theme carried no parseable episode range, so `covers` is false for
 *     every episode (an empty span list means UNKNOWN, never "all"),
 *   - no theme covers this episode (common: MAL lists songs for a cour the
 *     addon numbers differently, or the range data is simply incomplete),
 *   - more than one covers it (One Piece reuses OP1 for episode 1000, so an
 *     episode can genuinely sit inside two ranges).
 *
 * A window holding the OTHER kind's song (`LAYER1_SWAP_SOURCE`: the opening
 * song in the ending's place) is outside that song's listed episodes by
 * definition, so it is named only when the cour lists exactly ONE theme of
 * that kind.
 *
 * Naming the wrong song is worse than naming none, which is the same rule
 * `streamMeta.ts` follows for stream chips.
 */
export function stampThemeSongs(
  windows: PreparedWindow[],
  themes: AnimeThemes | null,
  episodeNum: number | null,
): PreparedWindow[] {
  if (!themes || episodeNum === null || !Number.isFinite(episodeNum)) return windows;

  const pick = (list: AnimeTheme[]): AnimeTheme | null => {
    const hits = list.filter((t) =>
      t.episodes.some((s) => episodeNum >= s.start && episodeNum <= s.end));
    return hits.length === 1 ? hits[0] : null;
  };
  const opening = pick(themes.openings);
  const ending  = pick(themes.endings);
  const only = (list: AnimeTheme[]): AnimeTheme | null => (list.length === 1 ? list[0] : null);

  return windows.map((w) => {
    const swapped = w.source === LAYER1_SWAP_SOURCE;
    // `mixed-op` is an opening with content mixed in; it is still the OP song.
    const t = w.type === "op" || w.type === "mixed-op" ? (swapped ? only(themes.endings) : opening)
            : w.type === "ed" ? (swapped ? only(themes.openings) : ending)
            : null;
    if (!t || (!t.title && !t.artist)) return w;
    return { ...w, song_title: t.title, song_artist: t.artist };
  });
}

export async function mergeChapterSkipWindows(
  /** The crowd / authored windows (AniSkip, IntroDB, PublicMetaDB). May still
   *  be in flight: the poll below runs CONCURRENTLY with those fetches and
   *  awaits them only once it has read the chapters, so the first stamp waits
   *  for the slower of the two instead of their sum. */
  existingIn: PreparedWindow[] | Promise<PreparedWindow[]>,
  /** The load's first positive duration, from the `playback-update` events
   *  (`watchLoadDuration`, never a get_property poll). Resolves 0 when none
   *  arrives in time. */
  durationIn: Promise<number>,
  modeFor: (kind: string) => SkipMode,
  /** Per-load token check from handlePlayStream. The wait and poll below run
   *  for seconds, which is long enough for the file to have been replaced.
   *  Without it the chapters read belong to the NEW file and get merged with
   *  the OLD file's windows. A stale merge resolves to null. */
  isStale?: () => boolean,
  /** Called once, when the duration is first known. The skip chain starts the
   *  layered detector from here too (it also watches `durationIn` itself), so
   *  the detector does not wait for the rest of the chapter poll. */
  onDuration?: (duration: number) => void,
): Promise<ChapterMerge | null> {
  // Wait for chapter-list to land. Demuxer parse can be slightly behind
  // duration; bail early once we see chapters, or after CONFIRM_EMPTY_READS
  // consecutive well-formed EMPTY lists once duration is known, or after ~6 s
  // of attempts. The empty-list exit matters because this poll gates the
  // first stamp of the load: a file with no chapters used to burn all ten
  // ticks. An empty read is only trusted once `duration > 0` (mpv has parsed
  // headers, which is when chapters appear too) and only after a confirmation
  // tick, so a container whose Chapters element trails duration slightly is
  // still caught.
  //
  // CRITICAL: only read with `string` format. The earlier `node`-format
  // attempt crashes the wrapper at `mpv_wrapper_get_property+0xa71`, the
  // same dispatch-table fault as the original `track-list/node` crash
  // (CLAUDE.md landmine #3 family). The try/catch here can't recover because
  // the fault is a STATUS_ACCESS_VIOLATION inside the FFI call, not a JS
  // exception. The string format goes through a different code path that's
  // safe to call even while libmpv is still processing loadfile.
  //
  // Landmine 3(a): the poll does not touch mpv before `duration > 0`. The
  // duration comes from the playback-update events (`durationIn`), awaited up
  // to DURATION_WAIT_MS before the first tick, and the loop only reads
  // `chapter-list` once it is known. The one exception is the LAST tick of a
  // load whose duration never arrived: a single read there keeps a
  // duration-less container's chapters (accepted on that tick, as before)
  // instead of dropping them, where the old poll read mpv on every tick from
  // the start of the load.
  const CONFIRM_EMPTY_READS = 3;
  const POLL_TICKS = 10;
  const DURATION_WAIT_MS = 6000;
  let chapters: MpvChapter[] | null = null;
  let duration = 0;
  let emptyReads = 0;
  let durationAnnounced = false;
  // A duration that lands after the deadline below (during the poll) is
  // still picked up on the next tick.
  let eventDuration = 0;
  void durationIn.then((d) => { eventDuration = d; });
  const announce = (d: number): void => {
    if (durationAnnounced || !(d > 0)) return;
    durationAnnounced = true;
    duration = d;
    try { onDuration?.(d); } catch { /* the detector start is best-effort */ }
  };
  announce(await withDeadline(durationIn, DURATION_WAIT_MS, 0, () => {}));
  if (isStale?.()) return null;
  for (let i = 0; i < POLL_TICKS; i += 1) {
    await new Promise((r) => setTimeout(r, 600));
    if (isStale?.()) return null;
    announce(eventDuration);
    if (!(duration > 0) && i < POLL_TICKS - 1) continue;
    try {
      const raw = await invoke<string | null>("get_property", { name: "chapter-list", format: "string" });
      if (typeof raw === "string" && raw.trim().length > 0) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          chapters = parsed as MpvChapter[];
          // Chapters WITHOUT a duration are worse than waiting one more tick:
          // the span derivation below ends the last chapter at `duration || start`,
          // so a duration of 0 collapses the final span to zero length. Keep
          // polling for the duration, but accept chapters regardless on the
          // last tick so a duration-less container is no worse off than before.
          if (chapters.length > 0 && (duration > 0 || i === POLL_TICKS - 1)) break;
          // Counted ONLY here, so a thrown invoke, a null / blank string or a
          // parse failure never passes for "this file has no chapters", and
          // reset on anything else so the reads have to be CONSECUTIVE.
          if (chapters.length === 0 && duration > 0) {
            if ((emptyReads += 1) >= CONFIRM_EMPTY_READS) break;
          } else {
            emptyReads = 0;
          }
        } else {
          emptyReads = 0;
        }
      } else {
        emptyReads = 0;
      }
    } catch {
      emptyReads = 0;
    }
  }
  if (isStale?.()) return null;
  const existing = await existingIn;
  if (isStale?.()) return null;
  // Crowd rows are fetched before the file's duration is known: a row recorded
  // against a different cut must not land on this one (or count as supplying
  // its kind).
  const fit = fitCrowdToDuration(existing, duration);
  for (const n of fit.notes) console.info(`[auraskip] ${n}`);
  const merged = windowsFromChapters(fit.windows, chapters, duration, modeFor);
  return { windows: merged.windows, duration, note: merged.note, crowd: existing, chapters };
}

// ---------------------------------------------------------------------------
// publicmetadb skip windows - crowd-sourced OP/ED timestamps from the
// publicmetadb skip database (TMDB-keyed). Aura's PRIMARY skip source
// for live-action series; a best-effort fallback for anime. Maps the
// Rust `PublicmetadbSkips` payload into `PreparedWindow`s, dropping any
// kind the user has switched off. Network / parse failure → empty list
// (the caller falls through to chapters / the skip detector).
// ---------------------------------------------------------------------------
export async function fetchPublicmetadbWindows(
  tmdbId:    number,
  mediaType: "tv" | "movie",
  season:    number,
  episode:   number,
  modeFor:   (kind: string) => "off" | "prompt" | "auto",
  /** The anime fallback for an id with NO season of its own (kitsu:N:E):
   *  `season` / `episode` are then the cour's local numbering, and Rust maps
   *  them to TMDB's through Fribb, or does not ask at all for an entry that is
   *  not a mapped TV / ONA cour (an OVA inherits its parent show's TMDB id). */
  courMalId?: number | null,
): Promise<PreparedWindow[]> {
  try {
    const res = await invoke<{
      found:   boolean;
      windows: { kind: string; start: number; end: number; source: string }[];
    }>("fetch_publicmetadb_skips", {
      tmdbId,
      mediaType,
      season,
      episode,
      courMalId: courMalId ?? null,
    });
    if (!res.found || res.windows.length === 0) return [];
    return res.windows
      .filter((w) => modeFor(w.kind) !== "off")
      .map((w) => ({
        type:   w.kind,
        start:  w.start,
        end:    w.end,
        source: w.source, // "publicmetadb"
        auto:   modeFor(w.kind) === "auto",
      }));
  } catch (e) {
    console.warn(`[publicmetadb] lookup failed: ${String(e)}`);
    return [];
  }
}

// Longest the skip chain waits for IntroDB before stamping without it. The
// fetch starts alongside the MAL cascade, so on a warm cache or a first-try hit
// it is long done by the time it is awaited; this only bounds the worst case
// (up to three sequential 8 s lookups), because the one stamp per load is what
// arms auto-skip and must not sit behind a slow host. A late answer still lands
// in the caches for the next load.
export const INTRODB_WAIT_MS = 5000;

// CARD_ONLY_ED_MIN_DURATION_S (nextPrescan.ts): the shortest file the
// detector reads the ending of for the Next-Up card alone. The skip chain's
// `wantEdFor`, the next-episode theme prefetch and the pre-scan read it.

/** The first positive mpv `duration` of the CURRENT load, read from the
 *  `playback-update` events (never a get_property poll: landmine 3). `known`
 *  is consulted once the listener is live, for a duration that landed before
 *  it (the caller passes a value reset at every load, so it never belongs to
 *  the previous file). Resolves 0 on `maxMs` or once `stale()` turns true, and
 *  always unlistens: no caller has to clean it up on any of its exits. */
export function watchLoadDuration(known: () => number, stale: () => boolean, maxMs: number): Promise<number> {
  return new Promise((resolve) => {
    let done = false;
    let unlisten: (() => void) | null = null;
    let timer = 0;
    let tick = 0;
    const finish = (d: number): void => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      window.clearInterval(tick);
      unlisten?.();
      resolve(d);
    };
    timer = window.setTimeout(() => finish(0), maxMs);
    tick = window.setInterval(() => { if (stale()) finish(0); }, 1000);
    listen<PlaybackPayload>("playback-update", ({ payload }) => {
      const d = payload?.duration;
      if (typeof d === "number" && Number.isFinite(d) && d > 0) finish(d);
    })
      .then((fn) => {
        if (done) { fn(); return; }
        unlisten = fn;
        const k = known();
        if (Number.isFinite(k) && k > 0) finish(k);
      })
      .catch(() => { /* no events: the timeout or the stale check ends it */ });
  });
}

/** Resolve with `fallback` if `p` has not settled within `ms` of the call. */
export function withDeadline<T>(p: Promise<T>, ms: number, fallback: T, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => { onTimeout(); resolve(fallback); }, ms);
  });
  return Promise.race([p.finally(() => clearTimeout(timer)), deadline]);
}
