// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// availableEarly - episodes whose streams arrived before their listed air date.
//
// A metadata addon's `released` can be late: AIOMetadata dated Bleach: Thousand-
// Year Blood War S4E10 2026-10-27 11:00 UTC while Cinemeta had it 2026-10-26
// 00:00 and the stream addons already served it, so Continue Watching counted
// down 13 h to an episode the user could play. A stream addon answering for an
// episode is evidence from the release itself, so the stream fetches record it
// here and every "has it aired" read (`releasedMs`) treats the episode as aired
// from that moment.
//
// Only a listed date at most EARLY_WINDOW_MS ahead counts: a late date is off
// by a timezone or an air time, while streams for an episode listed weeks out
// are more likely another episode's (an absolute-number mix-up). Only rows that
// can be THIS episode count (`countEpisodeEvidence`): a season pack is not, nor
// is a status row an addon sends instead of an empty list. And one release is
// not enough: it takes MIN_EARLY_RELEASES DISTINCT releases (mirrors of one
// release count once). A single Debridio Scraper row for The Apothecary
// Diaries S03E10, a day before its 2026-12-04 14:00 UTC air time, marked the
// episode aired on its own; a genuine early drop shows up from several groups.
// Device-local, bounded (CAP, oldest first), and an entry is dropped once both
// its listed date and EARLY_WINDOW_MS after the sighting have passed: another
// addon can list the same episode later than the one the recorder read.
//
// Import-free: types.ts reads it.
// ---------------------------------------------------------------------------

// v2: v1 records were made on a single row of evidence, so they are dropped
// (a real early drop is found again by the next fetch).
const KEY = "aura:available-early:v2";
const OLD_KEYS = ["aura:available-early:v1"];
const CAP = 200;
const DAY_MS = 86_400_000;
/** How far ahead of now a listed air date may be for streams to override it. */
export const EARLY_WINDOW_MS = 4 * DAY_MS;
/** Distinct releases a stream answer must show before an episode listed as
 *  not yet aired counts as out. One can be a mislabeled or fake upload. */
export const MIN_EARLY_RELEASES = 2;

interface EarlyRecord {
  /** When the streams were seen (ms). */
  at: number;
  /** The listed air date the recorder read (ms). */
  listed: number;
}

/** A record stops mattering once both its listed date and EARLY_WINDOW_MS
 *  after the sighting have passed (any listing it could correct by then has). */
function expired(r: EarlyRecord, nowMs: number): boolean {
  return Math.max(r.listed, r.at + EARLY_WINDOW_MS) <= nowMs;
}

/** The stream-row fields countEpisodeEvidence reads (StreamEntry's). */
export interface EvidenceRow {
  url?: string | null;
  info_hash?: string | null;
  filename?: string | null;
  video_size?: number | null;
  episode_pack?: boolean | null;
  /** AIOStreams' parsed release group (`streamData.parsedFile.releaseGroup`). */
  facts?: { release_group?: string | null } | null;
}

/** A file name as one release: case, extension and separators dropped, so
 *  "Show.S01E10.1080p.mkv" from one debrid service and "show s01e10 1080p"
 *  from another are the same file. Empty when there is no name. */
function releaseName(filename: string | null | undefined): string {
  if (typeof filename !== "string") return "";
  return filename
    .trim()
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,4}$/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** How many DISTINCT releases a stream answer shows of the episode itself.
 *  A row counts only when it is not a season or multi-episode pack
 *  (`episode_pack`: matched by title, it can be any earlier episode) and names
 *  a release: a torrent hash, or a url with a filename or a file size (an
 *  addon's status row, "Invalid config" or a debrid error, carries a url and
 *  neither). Rows that share a torrent hash, a file name (releaseName), a byte
 *  size or a release group are ONE release: the same file through two debrid
 *  services or two addons, or one uploader's 1080p and 720p, counts once.
 *  Releases with no release group (AIOStreams' `streamData.parsedFile`) count
 *  as ONE between them, however many there are: a fake or mislabeled upload
 *  rarely carries a group and often comes in several resolutions, so it takes
 *  at least one tagged group to reach MIN_EARLY_RELEASES. Counted after the
 *  merge, so an untagged row never joins two groups into one. */
export function countEpisodeEvidence(rows: EvidenceRow[] | null | undefined): number {
  // Each release is the set of identity keys its rows carry; a row joining
  // two releases merges them.
  let releases: Set<string>[] = [];
  for (const s of rows ?? []) {
    if (!s || s.episode_pack === true) continue;
    const hash = typeof s.info_hash === "string" ? s.info_hash.trim().toLowerCase() : "";
    const name = releaseName(s.filename);
    const size = typeof s.video_size === "number" && s.video_size > 0 ? s.video_size : 0;
    const named = typeof s.url === "string" && s.url.length > 0 && (name.length > 0 || size > 0);
    if (!hash && !named) continue;
    const group = typeof s.facts?.release_group === "string" ? s.facts.release_group.trim().toLowerCase() : "";
    const keys = [
      hash && `h:${hash}`,
      name && `f:${name}`,
      size > 0 && `s:${size}`,
      group && `g:${group}`,
    ].filter((k): k is string => typeof k === "string" && k.length > 0);
    const joined = new Set(keys);
    const rest: Set<string>[] = [];
    for (const r of releases) {
      if (keys.some((k) => r.has(k))) for (const k of r) joined.add(k);
      else rest.push(r);
    }
    rest.push(joined);
    releases = rest;
  }
  const tagged = releases.filter((r) => [...r].some((k) => k.startsWith("g:"))).length;
  return tagged + (tagged < releases.length ? 1 : 0);
}

let records: Map<string, EarlyRecord> | null = null;
let version = 0;
const listeners = new Set<() => void>();

function load(): Map<string, EarlyRecord> {
  if (records) return records;
  records = new Map();
  try {
    if (typeof localStorage !== "undefined") for (const k of OLD_KEYS) localStorage.removeItem(k);
  } catch { /* storage off */ }
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) {
      for (const e of parsed) {
        if (!Array.isArray(e) || typeof e[0] !== "string") continue;
        const at = Number(e[1]);
        const listed = Number(e[2]);
        if (Number.isFinite(at) && Number.isFinite(listed) && !expired({ at, listed }, Date.now())) {
          records.set(e[0], { at, listed });
        }
      }
    }
  } catch { /* unreadable: start empty */ }
  return records;
}

function save(map: Map<string, EarlyRecord>): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(KEY, JSON.stringify([...map].map(([id, r]) => [id, r.at, r.listed])));
  } catch { /* quota or storage off: the session map still holds it */ }
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** A stream fetch for `video` came back with `count` distinct releases
 *  (countEpisodeEvidence, never a bare list length). Records it when there
 *  are at least MIN_EARLY_RELEASES and its listed air date is still ahead,
 *  within EARLY_WINDOW_MS. True when the episode counts as out early after
 *  this call (recorded now or before). */
export function noteStreamsFound(
  video: { id: string; released?: string | null } | null | undefined,
  count: number,
  nowMs: number = Date.now(),
): boolean {
  if (!video?.id || count < MIN_EARLY_RELEASES) return false;
  const listed = parseMs(video.released);
  if (listed == null || listed <= nowMs || listed - nowMs > EARLY_WINDOW_MS) return false;
  const map = load();
  // An expired record (kept until the next prune) never blocks a new sighting.
  const prev = map.get(video.id);
  if (prev && !expired(prev, nowMs)) return true;
  for (const [id, r] of map) if (expired(r, nowMs)) map.delete(id);
  while (map.size >= CAP) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(video.id, { at: nowMs, listed });
  save(map);
  console.info(`[streams] ${video.id}: ${count} releases found before its listed air date (${new Date(listed).toISOString()}), treated as aired`);
  version += 1;
  for (const l of listeners) l();
  return true;
}

/** When streams for `id` were first seen ahead of its listed date, else null. */
export function availableEarlyAt(id: string | null | undefined): number | null {
  if (!id) return null;
  const r = load().get(id);
  // A session can outlive a record (days in the tray): expire on read too.
  return r && !expired(r, Date.now()) ? r.at : null;
}

/** The episode's effective release (ms): its listed date, or the moment its
 *  streams were seen when that came first. Null when undated or unparseable,
 *  so each caller keeps its own rule for those. */
export function releasedMs(v: { id?: string | null; released?: string | null }): number | null {
  const listed = parseMs(v.released);
  if (listed == null) return null;
  const early = availableEarlyAt(v.id);
  return early != null && early < listed ? early : listed;
}

/** Whether the cloud's next_aired episode is one already found out early.
 *  By id first; else by date against the local episode list, because the
 *  cloud's ids follow its own source's numbering (AIOMetadata, else Cinemeta)
 *  and a record is keyed by the local meta addon's id: a recorded main-run
 *  episode listed up to EARLY_WINDOW_MS after the cloud's date (or a day
 *  before it) is that episode. */
export function cloudNextIsOut(
  sig: { id?: string | null; aired_at?: string | null } | null | undefined,
  videos?: { id?: string | null; season?: number | null; released?: string | null }[] | null,
): boolean {
  if (!sig) return false;
  if (availableEarlyAt(sig.id) != null) return true;
  const cloud = parseMs(sig.aired_at);
  if (cloud == null || !videos) return false;
  return videos.some((v) => {
    if (v.season === 0 || availableEarlyAt(v.id) == null) return false;
    const listed = parseMs(v.released);
    // One-sided: the record exists because the local listing is LATE, so the
    // same episode's cloud date sits on or before it (an air-time drift of up
    // to a day allowed). A cloud date further after it is the NEXT episode
    // (a twice-weekly show, a double drop) and keeps its countdown.
    return listed != null && cloud >= listed - EARLY_WINDOW_MS && cloud <= listed + DAY_MS;
  });
}

export function subscribeAvailableEarly(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function getAvailableEarlyVersion(): number {
  return version;
}
