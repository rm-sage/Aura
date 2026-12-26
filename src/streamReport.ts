// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Turns the messages an addon sends beside its streams into the search report
// (StreamSearchReport.tsx). AIOStreams writes them as text with emoji markers
// (its statistics.ts, filterer.ts and fetcher.ts):
//
//   "Removal Reasons" / "Included Reasons":  a pin line "Title Matching (148)",
//                                            then bullets "N x <detail>"
//   "[Torrentio] Scrape Summary":            Status / Streams / Details / Time
//   "[X] Torrentio":                         an error, the reason as its text
//   "Pipeline Timing", "... Breakdown":      "label: 1.2s" lines
//
// THE RULE: a message, or a line of one, that does not match is kept as it was
// written, its emoji marker aside (a note, or a plain line), never dropped. Import-free: run it under
// node (scripts/check-streamReport.mjs).
// ---------------------------------------------------------------------------

/** The fields of a `StreamMessage` (types.ts) this reads. */
export interface ReportMessage {
  title: string | null;
  description: string;
  addon_name: string;
}

export interface ReportInput {
  errors: ReportMessage[];
  warnings: ReportMessage[];
  info: ReportMessage[];
  stats: ReportMessage[];
}

/** One rule that took streams out (or let them through), with its details. */
export interface ReasonRow {
  label: string;
  count: number;
  details: { count: number | null; text: string }[];
}

export interface AddonRow {
  name: string;
  /** `partial`: answered, with errors. `failed`: an error of its own. */
  state: "ok" | "partial" | "failed";
  streams: number | null;
  time: string | null;
  /** Why it is not `ok`; empty when it said nothing. */
  detail: string;
  timedOut: boolean;
}

export interface NoteRow {
  title: string | null;
  text: string;
  /** The addon that sent it. */
  source: string;
}

export interface TimingBlock {
  title: string;
  /** `value` null: a plain line. `sub`: indented under the line above. */
  rows: { label: string; value: string | null; sub: boolean }[];
}

export interface SearchReport {
  notes: NoteRow[];
  removed: ReasonRow[];
  removedTotal: number;
  included: ReasonRow[];
  includedTotal: number;
  /** Problems first, then in the order they came. */
  addons: AddonRow[];
  /** Streams the addons returned before filtering; null when one that
   *  answered did not say. */
  found: number | null;
  /** The addons whose messages `found` is counted from: compare it only with
   *  streams of these. */
  foundSources: string[];
  /** How long the search took, as the addon wrote it ("3.2s"). */
  totalTime: string | null;
  timings: TimingBlock[];
  /** An addon failed or answered with errors. */
  hasProblem: boolean;
  empty: boolean;
}

// Pictographs, the variation selector, the joiner and spaces before the text.
const LEAD = /^(?:[\p{Extended_Pictographic}\u{FE0F}\u{200D}]|\s)+/u;
const PIN = /^\s*\u{1F4CC}\s*(.+?)\s*\((\d+)\)\s*$/u;
const BULLET = /^\s*\u2022\s*(?:(\d+)\s*[\u00D7x]\s+)?(.*)$/u;
const RULE_LINE = /^\s*[\u2500\u2501-]{3,}\s*$/u;
const DURATION = /^[~<]?\s?\d[\d.,]*\s*(?:\u00B5s|ms|s|m|h)\b.*$/u;
const FIELD = /^(Status|Streams|Details|Time)\s*:\s*(.*)$/i;
const TIMEOUT = /tim(?:ed?|ing)[\s-]?out/i;

const bare = (s: string | null | undefined) => (s ?? "").replace(LEAD, "").trim();

/** An address in a message can carry the user's config or debrid token: keep
 *  the host, drop the rest up to the next space or double quote. Brackets and
 *  apostrophes are legal in a path, so they do not end it; only punctuation
 *  closing the whole address is given back to the sentence. */
const scrub = (s: string) =>
  s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@]*@)?([^\s/?#"'<>)]+)([^\s"]*)/gi,
    (_, scheme: string, host: string, rest: string) => scheme + host + (/[)\]>'.,:;!]*$/.exec(rest)?.[0] ?? ""));

/** "Title Matching" reads as a label: "Title matching". A word that is not
 *  plain Title Case (SEL, HDR10) stays. */
const sentence = (s: string) =>
  s.split(/\s+/).map((w, i) => (i > 0 && /^[A-Z][a-z]+$/.test(w) ? w.toLowerCase() : w)).join(" ");

/** The pin groups of a filter statistic, plus any line outside of one. */
function parseReasons(text: string): { rows: ReasonRow[]; rest: string[] } {
  const rows: ReasonRow[] = [];
  const rest: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const pin = PIN.exec(line);
    if (pin) {
      rows.push({ label: sentence(pin[1]), count: Number(pin[2]), details: [] });
      continue;
    }
    const row = rows[rows.length - 1];
    if (!row) {
      rest.push(line.trim());
      continue;
    }
    const b = BULLET.exec(line);
    if (b) row.details.push({ count: b[1] ? Number(b[1]) : null, text: b[2].trim() });
    // A detail that wrapped onto a second line.
    else if (row.details.length) row.details[row.details.length - 1].text += ` ${line.trim()}`;
    else row.details.push({ count: null, text: line.trim() });
  }
  return { rows, rest };
}

/** "[Torrentio] Scrape Summary" with its fields; null when it is not one, or
 *  its text is not in the known shape. */
function parseSummary(m: ReportMessage): AddonRow | null {
  const name = /^\[(.+)\]\s*Scrape Summary$/i.exec(bare(m.title))?.[1]?.trim();
  if (!name) return null;
  const f: Record<string, string> = {};
  let last: string | null = null;
  for (const line of m.description.split(/\r?\n/)) {
    const hit = FIELD.exec(bare(line));
    if (hit && !(hit[1].toLowerCase() in f)) {
      last = hit[1].toLowerCase();
      f[last] = hit[2].trim();
    } else if (last && line.trim()) {
      f[last] += `\n${line.trim().replace(/^\u2022\s*/u, "")}`;
    }
  }
  if (!("status" in f) && !("streams" in f)) return null;
  // The title's marker, else the status: green circle = clean.
  const ok = /^\s*\u{1F7E2}/u.test(m.title ?? "") || /^success\b/i.test(f.status ?? "");
  // "Streams" counts the error entries too, one bullet each: not streams.
  const errs = ok ? 0 : (m.description.match(/^\s*\u2022/gmu) ?? []).length;
  const detail = ok ? "" : (f.details ?? "").replace(/^Fetched streams with errors:\s*/i, "").trim();
  return {
    name,
    state: ok ? "ok" : "partial",
    streams: /^\d+$/.test(f.streams ?? "") ? Math.max(0, Number(f.streams) - errs) : null,
    time: f.time || null,
    detail,
    timedOut: false,
  };
}

/** A timing statistic as label / value lines; null when no line has a time. */
function parseTiming(m: ReportMessage): TimingBlock | null {
  const rows: TimingBlock["rows"] = [];
  for (const line of m.description.split(/\r?\n/)) {
    if (!line.trim() || RULE_LINE.test(line)) continue;
    const sub = /^\s{2,}/.test(line);
    const text = bare(line).replace(/^\u2022\s*/u, "").trim();
    const at = text.lastIndexOf(": ");
    const value = at > 0 ? text.slice(at + 2).trim() : "";
    rows.push(DURATION.test(value)
      ? { label: text.slice(0, at).trim(), value: value.replace(/^~/, ""), sub }
      : { label: text, value: null, sub });
  }
  return rows.some((r) => r.value != null) ? { title: sentence(bare(m.title) || m.addon_name), rows } : null;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export function buildSearchReport(raw: ReportInput): SearchReport {
  const clean = (list: ReportMessage[] | null | undefined) => (list ?? []).map((m) => ({
    ...m, title: m.title == null ? null : scrub(m.title), description: scrub(m.description ?? ""),
  }));
  const errors = clean(raw.errors), warnings = clean(raw.warnings), info = clean(raw.info), stats = clean(raw.stats);

  const notes: NoteRow[] = [];
  const removed: ReasonRow[] = [];
  const included: ReasonRow[] = [];
  const answered: (AddonRow & { source: string })[] = [];
  const failed: (AddonRow & { source: string })[] = [];
  const timings: TimingBlock[] = [];
  let totalTime: string | null = null;
  const note = (m: ReportMessage, text = m.description) => notes.push({
    title: bare(m.title) || null,
    text: text.trim().split(/\r?\n/).map(bare).join("\n"),
    source: m.addon_name,
  });
  const summary = (m: ReportMessage) => {
    const row = parseSummary(m);
    if (row) answered.push({ ...row, source: m.addon_name });
    return !!row;
  };

  // Errors, with the partial summaries among them read first: a partial
  // summary lists the same errors AIOStreams also sends one by one.
  const loose = errors.filter((m) => !summary(m));
  for (const m of loose) {
    const name = bare((m.title ?? "").replace(/^\s*\[\s*\u274C\s*\]\s*/u, "")) || m.addon_name;
    const detail = m.description.trim();
    // The summary's own bullet for it, "<title>: <text>" ("Unknown error" for
    // an untitled one, which is sent under the addon's name). Never the text
    // alone: another addon can fail with the same words, and has no summary.
    const told = detail !== "" && answered.some((a) => a.state === "partial" && a.source === m.addon_name
      && (norm(a.detail).includes(norm(`${name}: ${detail}`))
        || (a.name === name && norm(a.detail).includes(norm(`Unknown error: ${detail}`)))));
    if (told) continue;
    failed.push({
      name, state: "failed", streams: null, time: null, detail, source: m.addon_name,
      timedOut: TIMEOUT.test(`${m.title ?? ""} ${detail}`),
    });
  }

  for (const m of warnings) {
    if (summary(m)) continue;
    const title = bare(m.title);
    const into = /^Removal Reasons$/i.test(title) ? removed : /^Included Reasons$/i.test(title) ? included : null;
    const { rows, rest } = into ? parseReasons(m.description) : { rows: [], rest: [] };
    if (!into || rows.length === 0) {
      note(m);
      continue;
    }
    // Two sources (or two passes) with the same rule are one row.
    for (const r of rows) {
      const same = into.find((x) => x.label === r.label);
      if (same) {
        same.count += r.count;
        same.details.push(...r.details);
      } else into.push(r);
    }
    if (rest.length) note(m, rest.join("\n"));
  }

  for (const m of info) note(m);

  for (const m of stats) {
    if (summary(m)) continue;
    const t = parseTiming(m);
    if (!t) {
      note(m);
      continue;
    }
    timings.push(t);
    if (/^Pipeline Timing$/i.test(bare(m.title))) {
      const total = t.rows.find((r) => /^total$/i.test(r.label))?.value ?? null;
      // Two sources searched side by side: neither one's total is the search's.
      totalTime = timings.filter((x) => /^Pipeline timing$/i.test(x.title)).length > 1 ? null : total;
    }
  }

  const sum = (rows: ReasonRow[]) => rows.reduce((n, r) => n + r.count, 0);
  const byCount = (a: ReasonRow, b: ReasonRow) => b.count - a.count;
  removed.sort(byCount);
  included.sort(byCount);
  const strip = ({ source: _source, ...row }: AddonRow & { source: string }): AddonRow => row;
  const partial = answered.filter((a) => a.state !== "ok");
  const addons = [...failed, ...partial, ...answered.filter((a) => a.state === "ok")].map(strip);
  const known = answered.length > 0 && answered.every((a) => a.streams != null);
  return {
    notes,
    removed, removedTotal: sum(removed),
    included, includedTotal: sum(included),
    addons,
    found: known ? answered.reduce((n, a) => n + (a.streams ?? 0), 0) : null,
    foundSources: [...new Set(answered.map((a) => a.source))],
    totalTime,
    timings,
    hasProblem: failed.length + partial.length > 0,
    empty: notes.length + removed.length + included.length + addons.length + timings.length === 0,
  };
}
