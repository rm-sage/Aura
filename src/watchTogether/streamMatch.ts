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

// ── "Likely in sync": the closest release when the host's own is missing ──

const RES_RE = /\b(2160p|4k|uhd|1440p|1080p|720p|576p|480p)\b/i;
const SOURCE_RE = /\b(blu-?ray|bdrip|bdremux|remux|web-?dl|webrip|web|hdtv|dvdrip)\b/i;

function normRes(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.toLowerCase();
  return s === "4k" || s === "uhd" ? "2160p" : s;
}
function normSource(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.toLowerCase().replace(/-/g, "");
  if (s === "bluray" || s === "bdrip" || s === "bdremux" || s === "remux") return "bluray";
  if (s === "webdl" || s === "webrip" || s === "web") return "web";
  return s;
}
/** The release group: "[Group] Title ..." (anime) or "... -GROUP.mkv". */
function releaseGroup(name: string): string | null {
  const lead = /^\s*\[([^\]]{2,40})\]/.exec(name);
  if (lead) return lead[1].trim().toLowerCase();
  const tail = /-([A-Za-z0-9][A-Za-z0-9_.]{1,30}?)(?:\.(?:mkv|mp4|avi|m2ts|ts|webm))?\s*$/.exec(name.trim());
  if (!tail) return null;
  const g = tail[1].toLowerCase();
  // The last dash of a groupless name is often inside a tag ("WEB-DL.x264",
  // "Blu-ray"): that is no group.
  if (/^(dl|ray|rip)(\.|$)/.test(g) || /\./.test(g)) return null;
  return g;
}
interface ReleaseFacts { group: string | null; res: string | null; source: string | null }
function releaseFacts(name: string): ReleaseFacts {
  return {
    group: releaseGroup(name),
    res: normRes(RES_RE.exec(name)?.[1]),
    source: normSource(SOURCE_RE.exec(name)?.[1]),
  };
}

/** When nobody here has the host's exact stream: the row most likely to be
 *  the same release (the same group, resolution and source, read from the
 *  host's stream label against each row's file name), so its timing matches.
 *  Highlight only, never played by itself: a guess must be the member's pick.
 *  Null without a convincing match (the same group, or the same resolution
 *  AND source with no group to go by). First in addon order on a tie. */
export function likelyPartyMatch(streams: StreamEntry[], hostLabel: string | null | undefined): StreamEntry | null {
  if (!hostLabel) return null;
  // streamLabel is "Addon · name": the addon's name is not the release.
  const dot = hostLabel.indexOf(" · ");
  const host = releaseFacts(dot >= 0 ? hostLabel.slice(dot + 3) : hostLabel);
  if (!host.group && !(host.res && host.source)) return null;
  let best: StreamEntry | null = null;
  let bestScore = 0;
  for (const s of streams) {
    const name = s.filename || (s.title ? s.title.split("\n")[0] : "");
    if (!name) continue;
    const f = releaseFacts(name);
    const groupHit = host.group != null && f.group === host.group;
    // A different group is a different encode: never "likely in sync".
    if (host.group && f.group && !groupHit) continue;
    let score = 0;
    if (groupHit) score += 4;
    if (host.res && f.res === host.res) score += 2;
    if (host.source && f.source === host.source) score += 1;
    const convincing = groupHit || (host.res != null && f.res === host.res && host.source != null && f.source === host.source);
    if (convincing && score > bestScore) { best = s; bestScore = score; }
  }
  return best;
}
