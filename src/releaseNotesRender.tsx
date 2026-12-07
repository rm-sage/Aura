// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// releaseNotesRender.tsx ─────────────────────────────────────────────────────
//
// Shared renderer for Aura's lightweight changelog format (the `## Section` /
// `- bullet` / `**bold**` / `═══` rule prose our release tags use). Used by the
// UpdatePopup AND the Settings changelog so notes look identical everywhere.
//
// Extracted from UpdatePopup.tsx — the CP437 mojibake recovery (for pre-v0.6.22
// manifests) is a no-op on clean text, so it's safe to run on GitHub-API note
// bodies too.

import { useId, useMemo, useState, type ReactNode } from "react";
import { shrinkPoster } from "./posterSize";
import { reducedMotionActive } from "./glassStyle";
import { devLocalNoteImage } from "./changelogApi";
import ImageLightbox from "./ImageLightbox";

/** CP437 → byte map for the upper-half (0x80–0xEF) range — covers the
 *  characters that show up when UTF-8 box-drawing / accented Latin text was
 *  decoded as CP437 by mistake (a pre-v0.6.22 release-script bug). */
const CP437_TO_BYTE: Record<string, number> = {
  "Ç":0x80,"ü":0x81,"é":0x82,"â":0x83,"ä":0x84,"à":0x85,"å":0x86,"ç":0x87,
  "ê":0x88,"ë":0x89,"è":0x8A,"ï":0x8B,"î":0x8C,"ì":0x8D,"Ä":0x8E,"Å":0x8F,
  "É":0x90,"æ":0x91,"Æ":0x92,"ô":0x93,"ö":0x94,"ò":0x95,"û":0x96,"ù":0x97,
  "ÿ":0x98,"Ö":0x99,"Ü":0x9A,"¢":0x9B,"£":0x9C,"¥":0x9D,"₧":0x9E,"ƒ":0x9F,
  "á":0xA0,"í":0xA1,"ó":0xA2,"ú":0xA3,"ñ":0xA4,"Ñ":0xA5,"ª":0xA6,"º":0xA7,
  "¿":0xA8,"⌐":0xA9,"¬":0xAA,"½":0xAB,"¼":0xAC,"¡":0xAD,"«":0xAE,"»":0xAF,
  "░":0xB0,"▒":0xB1,"▓":0xB2,"│":0xB3,"┤":0xB4,"╡":0xB5,"╢":0xB6,"╖":0xB7,
  "╕":0xB8,"╣":0xB9,"║":0xBA,"╗":0xBB,"╝":0xBC,"╜":0xBD,"╛":0xBE,"┐":0xBF,
  "└":0xC0,"┴":0xC1,"┬":0xC2,"├":0xC3,"─":0xC4,"┼":0xC5,"╞":0xC6,"╟":0xC7,
  "╚":0xC8,"╔":0xC9,"╩":0xCA,"╦":0xCB,"╠":0xCC,"═":0xCD,"╬":0xCE,"╧":0xCF,
  "╨":0xD0,"╤":0xD1,"╥":0xD2,"╙":0xD3,"╘":0xD4,"╒":0xD5,"╓":0xD6,"╫":0xD7,
  "╪":0xD8,"┘":0xD9,"┌":0xDA,"█":0xDB,"▄":0xDC,"▌":0xDD,"▐":0xDE,"▀":0xDF,
  "α":0xE0,"ß":0xE1,"Γ":0xE2,"π":0xE3,"Σ":0xE4,"σ":0xE5,"µ":0xE6,"τ":0xE7,
  "Φ":0xE8,"Θ":0xE9,"Ω":0xEA,"δ":0xEB,"∞":0xEC,"φ":0xED,"ε":0xEE,"∩":0xEF,
};

/** Detect & reverse the CP437-mojibake chain that v0.6.21's release script
 *  applied to UTF-8 tag bodies. No-op on clean strings. */
export function recoverFromCp437Mojibake(text: string): string {
  if (!/Γ[-∀]{2}/.test(text)) return text;
  const bytes: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) { bytes.push(cp); continue; }
    const mapped = CP437_TO_BYTE[ch];
    if (mapped === undefined) return text;
    bytes.push(mapped);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return text;
  }
}

/** Cap rendered notes so a runaway body can't scroll forever. Cuts on a clean
 *  sentence/paragraph boundary when possible. Pass `Infinity` to disable. */
export function truncateNotes(body: string, max = 2200): string {
  const trimmed = (body ?? "").trim();
  if (trimmed.length <= max) return trimmed;
  const slice = trimmed.slice(0, max);
  const lastBreak = Math.max(
    slice.lastIndexOf("\n\n"),
    slice.lastIndexOf(". "),
    slice.lastIndexOf(".\n"),
  );
  let cut = lastBreak > max * 0.6 ? slice.slice(0, lastBreak + 1) : slice;
  // Never leave half an image line behind: it would render as raw markdown.
  const lastLineAt = cut.lastIndexOf("\n") + 1;
  if (/^\s*!\[/.test(cut.slice(lastLineAt)) && !IMAGE_RE.test(cut.slice(lastLineAt).trim())) {
    cut = cut.slice(0, lastLineAt);
  }
  return cut.trimEnd() + "…";
}

/** A line that is ONLY a markdown image: `![alt](url)`, the form release notes
 *  use for screenshots (GitHub renders the same line natively). */
const IMAGE_RE = /^!\[([^\]]*)\]\((\S+?)(?:\s+"[^"]*")?\)$/;

/** Screenshots are drawn only from Aura's own repository (committed under
 *  `docs/release-notes/img/<tag>/`, linked by tag) or GitHub's attachment
 *  host, so a release body can never make the app fetch an arbitrary URL. */
export function isAllowedNoteImage(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "https:") return false;
  if (u.hostname === "raw.githubusercontent.com") return u.pathname.startsWith("/rm-sage/Aura/");
  if (u.hostname === "github.com") {
    return u.pathname.startsWith("/rm-sage/Aura/raw/") || u.pathname.startsWith("/user-attachments/assets/");
  }
  return false;
}

/** Width the notes column asks the resize proxy for: the widest notes surface
 *  (the update popup, ~620 px of text) at the display's pixel ratio, capped so
 *  a long changelog never holds full-size screenshot bitmaps. */
function noteImageTargetW(): number {
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  return Math.min(1600, Math.round(640 * Math.min(dpr, 2.5)));
}

function NoteImage({ url, alt }: { url: string; alt: string }) {
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [viewing, setViewing] = useState(false);
  const captionId = useId();
  if (state === "failed") return null;
  // A github.com/.../raw/ link redirects; the proxy follows it like any poster.
  // Dev server: an unpublished release's screenshot comes from the working tree.
  const local = devLocalNoteImage(url);
  const src = local ?? shrinkPoster(url, noteImageTargetW()) ?? url;
  // The button carries a generic name and points at the caption for its
  // description, so a screen reader hears the alt text once (from the
  // caption), not again inside the button's name. The img inside the button
  // is presentational (alt=""): the button's name already covers it.
  return (
    <figure className="my-1">
      <button
        type="button"
        className="block w-full overflow-hidden rounded-xl border border-white/10 bg-black/20 cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ln-accent/60"
        onClick={() => setViewing(true)}
        title="View full size"
        aria-label="View screenshot full size"
        aria-haspopup="dialog"
        aria-describedby={alt ? captionId : undefined}
      >
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setState("ready")}
          onError={() => setState("failed")}
          className="block w-full h-auto transition-opacity duration-300"
          style={{ opacity: state === "ready" ? 1 : 0, minHeight: state === "ready" ? undefined : 120 }}
        />
      </button>
      {alt && <figcaption id={captionId} className="mt-1.5 text-[11.5px] text-white/55">{alt}</figcaption>}
      {/* The viewer loads the ORIGINAL (not the resized proxy copy): the
          repository URL directly (CSP img-src allows https), or the working
          tree file on the dev server. Mounted only while open, so closing
          drops the full-size bitmap. "Open in browser" keeps the public URL. */}
      {viewing && (
        <ImageLightbox
          src={local ?? url}
          alt={alt}
          remoteUrl={url}
          onClose={() => setViewing(false)}
        />
      )}
    </figure>
  );
}

type NoteBlock =
  | { kind: "rule" }
  | { kind: "heading"; text: string; level: 1 | 2; md?: boolean; alias?: string }
  | { kind: "lead"; text: string }
  | { kind: "bullets"; items: string[] }
  | { kind: "toc"; items: { label: string; key: string }[] }
  | { kind: "paragraph"; text: string }
  | { kind: "image"; url: string; alt: string };

const RULE_RE = /^[─━═\-_=]{6,}$/;
/** A line that is ONLY an empty HTML anchor, `<a id="fixes"></a>`: release
 *  notes put one above each `##` heading because GitHub gives a RELEASE body's
 *  headings no ids at all (a repository file's it does), so a contents link to
 *  `#fixes` went nowhere there. GitHub keeps the anchor as
 *  `id="user-content-fixes"`, and the notes link to `#user-content-fixes`,
 *  which the browser follows natively. Aura draws nothing for the line and
 *  takes its id as an alias of the heading under it. */
const ANCHOR_RE = /^<a\s+(?:id|name)\s*=\s*"([^"<>]+)"\s*>\s*<\/a>$/i;
/** GitHub's prefix on every id it keeps from user HTML. */
const GH_ID_PREFIX = "user-content-";
const HEADING_RE = /^(#{1,3})\s+(.+?)\s*#*$/;
/** A markdown link, `[label](target)`, never an inline image (`![alt](src)`); the
 *  target may hold one level of balanced parentheses (a Wikipedia url). */
const LINK_SRC = String.raw`(?<!!)\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)`;
const BOLD_SRC = String.raw`\*\*([^*]+?)\*\*`;
/** One inline token, links first at a position: `[**Fixes**](#fixes)` is a link
 *  with a bold label, `**See [Fixes](#fixes)**` a bold run holding a link. */
const INLINE_RE = new RegExp(`${LINK_SRC}|${BOLD_SRC}`);
/** A bullet that is ONLY a link to a heading in the same notes: `[Fixes](#fixes)`. */
const TOC_ITEM_RE = new RegExp(`^${LINK_SRC}$`);

/** A heading's text as GitHub renders it: link targets, emphasis markers and
 *  code ticks dropped (an underscore inside a word, as in snake_case, stays). */
function renderedHeadingText(text: string): string {
  return text
    .replace(new RegExp(LINK_SRC, "g"), "$1")
    .replace(/\*\*|__/g, "")
    .replace(/(^|[^\p{L}\p{N}])[*_](?=\S)|(?<=\S)[*_](?=[^\p{L}\p{N}]|$)/gu, "$1")
    .replace(/`/g, "");
}

/** The anchor GitHub gives a heading, so one `[Section](#section)` link works
 *  on GitHub and in Aura alike: the rendered text, lower case, every character
 *  that is not a letter, mark, decimal digit, connector punctuation, space or
 *  hyphen removed, spaces turned into hyphens. A repeated heading takes `-1`,
 *  `-2`, ... (see `headingSlugs`). */
export function headingSlug(text: string): string {
  return renderedHeadingText(text)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{Nd}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** A link's `#fragment` as a slug key: percent-decoded (GitHub's copied link to
 *  a non-ASCII heading is encoded), lower case, and without GitHub's
 *  `user-content-` prefix (the form the notes' contents links take, see
 *  ANCHOR_RE), so `#user-content-fixes` and `#fixes` both name "fixes". */
export function fragmentKey(fragment: string): string {
  let f = fragment;
  try { f = decodeURIComponent(f); } catch { /* keep it as written */ }
  f = f.toLowerCase();
  return f.startsWith(GH_ID_PREFIX) ? f.slice(GH_ID_PREFIX.length) : f;
}

/** One anchor per MARKDOWN heading block (null for every other block,
 *  including the headings Aura infers from plain-text notes, which GitHub
 *  does not treat as headings), deduplicated the way GitHub does it. */
function headingSlugs(blocks: NoteBlock[]): (string | null)[] {
  const seen = new Map<string, number>();
  return blocks.map((b) => {
    if (b.kind !== "heading" || !b.md) return null;
    const base = headingSlug(b.text);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}-${n}`;
  });
}

/** Jump to a heading of the same notes: scrolls only the nearest scrolling
 *  ancestor (the changelog or update popup body), never the page or app shell
 *  behind it (`scrollIntoView` would scroll every ancestor, overflow-hidden ones
 *  included), then moves focus to the heading for keyboard and screen reader
 *  users. */
export function jumpToHeading(domId: string) {
  const target = document.getElementById(domId);
  if (!target) return;
  let scroller: HTMLElement | null = target.parentElement;
  while (scroller) {
    const oy = getComputedStyle(scroller).overflowY;
    if ((oy === "auto" || oy === "scroll") && scroller.scrollHeight > scroller.clientHeight) break;
    scroller = scroller.parentElement;
  }
  if (scroller) {
    const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 12;
    scroller.scrollTo({ top: Math.max(0, top), behavior: reducedMotionActive() ? "auto" : "smooth" });
  }
  target.focus({ preventScroll: true });
}

/** Inline context: heading anchors of this notes body -> their DOM ids. */
type InlineCtx = { anchors: Map<string, string> };

/** Render `**bold**` and `[label](#heading)` links inline; everything else
 *  passes through. A link to a heading of the same notes is a button that
 *  jumps there; any other link (or one whose heading was cut by truncation)
 *  shows its label only, so a body can never make the app open a URL. */
function renderInline(text: string, ctx?: InlineCtx, keyBase = ""): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  let k = 0;
  for (let m = INLINE_RE.exec(rest); m; m = INLINE_RE.exec(rest)) {
    if (m.index > 0) out.push(<span key={`${keyBase}${k++}`}>{rest.slice(0, m.index)}</span>);
    const key = `${keyBase}${k++}`;
    if (m[3] !== undefined) {
      out.push(<strong key={key} className="text-white font-semibold">{renderInline(m[3], ctx, `${key}.`)}</strong>);
    } else {
      const label = renderInline(m[1], undefined, `${key}.`);
      const domId = m[2].startsWith("#") ? ctx?.anchors.get(fragmentKey(m[2].slice(1))) : undefined;
      out.push(
        domId ? (
          <button
            key={key}
            type="button"
            onClick={() => jumpToHeading(domId)}
            className="text-[color:var(--ln-accent-mark-text)] underline decoration-ln-accent/40 underline-offset-2 hover:decoration-ln-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ln-accent/60 rounded-sm"
          >
            {label}
          </button>
        ) : (
          <span key={key}>{label}</span>
        ),
      );
    }
    rest = rest.slice(m.index + m[0].length);
  }
  if (rest || out.length === 0) out.push(<span key={`${keyBase}${k}`}>{rest}</span>);
  return out;
}

export function parseNoteBlocks(notes: string): NoteBlock[] {
  const lines = notes.split(/\r?\n/);
  const blocks: NoteBlock[] = [];
  // An anchor line's id, waiting for the heading it sits above.
  let pendingAlias: string | undefined;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { i += 1; continue; }
    const anchor = ANCHOR_RE.exec(trimmed);
    if (anchor) {
      pendingAlias = fragmentKey(anchor[1]);
      i += 1;
      continue;
    }
    // Only the very next block may take the alias: an anchor above anything
    // but a markdown heading names nothing in Aura.
    const alias = pendingAlias;
    pendingAlias = undefined;
    const img = IMAGE_RE.exec(trimmed);
    if (img) {
      // A disallowed host is dropped outright, never shown as raw markdown.
      if (isAllowedNoteImage(img[2])) blocks.push({ kind: "image", url: img[2], alt: img[1].trim() });
      i += 1;
      continue;
    }
    const h = HEADING_RE.exec(trimmed);
    if (h) {
      blocks.push({ kind: "heading", text: h[2].trim(), level: h[1].length <= 1 ? 1 : 2, md: true, alias });
      i += 1;
      continue;
    }
    if (RULE_RE.test(trimmed)) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;
      const candidate = j < lines.length ? lines[j].trim() : "";
      const isHeading =
        candidate.length > 0 && candidate.length <= 60 &&
        candidate === candidate.toUpperCase() && !RULE_RE.test(candidate);
      if (isHeading) {
        blocks.push({ kind: "heading", text: candidate, level: 2 });
        i = j + 1;
        while (i < lines.length && !lines[i].trim()) i += 1;
        if (i < lines.length && RULE_RE.test(lines[i].trim())) i += 1;
        continue;
      }
      blocks.push({ kind: "rule" });
      i += 1;
      continue;
    }
    if (/^\s*[•·●▪■▶►*-]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i];
        const curTrim = cur.trim();
        if (!curTrim) {
          i += 1;
          if (i < lines.length && /^\s*[•·●▪■▶►*-]\s+/.test(lines[i])) continue;
          break;
        }
        if (IMAGE_RE.test(curTrim)) break;
        const bullet = cur.match(/^\s*[•·●▪■▶►*-]\s+(.*)$/);
        if (bullet) { items.push(bullet[1]); i += 1; continue; }
        if (items.length > 0 && /^\s+/.test(cur)) {
          items[items.length - 1] = items[items.length - 1] + " " + curTrim;
          i += 1;
          continue;
        }
        break;
      }
      // A list made only of links to headings is the notes' contents list.
      const toc = items.map((it) => TOC_ITEM_RE.exec(it.trim()));
      if (toc.length > 0 && toc.every((t) => t && t[2].startsWith("#"))) {
        blocks.push({ kind: "toc", items: toc.map((t) => ({ label: t![1], key: t![2].startsWith("#") ? fragmentKey(t![2].slice(1)) : "" })) });
      } else {
        blocks.push({ kind: "bullets", items });
      }
      continue;
    }
    // Plain (non-markdown) section header: a short title that immediately
    // precedes a bullet list and isn't prose. Lets notes authored as
    // "Watch Trailer\n- …" get the SAME accent-bar heading treatment as the
    // `## Section` and ALL-CAPS-with-rule forms — so plain-format release notes
    // render consistently without re-authoring. Trailing sentence punctuation
    // (`.`/`:` …) excludes a real lead-in sentence (e.g. the 1.0.6 lead).
    if (trimmed.length <= 60 && !/[.:,;!?]$/.test(trimmed)) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;
      if (j < lines.length && /^\s*[•·●▪■▶►*-]\s+/.test(lines[j])) {
        blocks.push({ kind: "heading", text: trimmed, level: 2 });
        i += 1;
        continue;
      }
    }
    const para: string[] = [trimmed];
    i += 1;
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (!curTrim) break;
      if (RULE_RE.test(curTrim)) break;
      if (/^\s*[•·●▪■▶►*-]\s+/.test(cur)) break;
      if (IMAGE_RE.test(curTrim)) break;
      para.push(curTrim);
      i += 1;
    }
    blocks.push(
      blocks.length === 0
        ? { kind: "lead", text: para.join(" ") }
        : { kind: "paragraph", text: para.join(" ") },
    );
  }
  return blocks;
}

/** Render parsed release notes as styled blocks (headings / bullets / rules /
 *  paragraphs). `max` truncates (default 2200; pass Infinity for full text). */
export function ReleaseNotesBody({ notes, max = 2200 }: { notes: string; max?: number }) {
  const blocks = useMemo(() => {
    const recovered = recoverFromCp437Mojibake(notes ?? "");
    // The GitHub release `.body` (from `gh release create --notes-from-tag`)
    // begins with the tag's "Aura vX.Y.Z" subject line. The version is already
    // shown as the entry header, so strip that leading duplicate before
    // parsing. (latest.json notes use the tag BODY only and have no such line,
    // so the regex is a no-op there — both surfaces stay correct.)
    const deduped = recovered.replace(/^\s*Aura\s+v?\d+(?:\.\d+)*\s*(?:\r?\n|$)/, "");
    return parseNoteBlocks(truncateNotes(deduped, max));
  }, [notes, max]);
  // Heading ids are scoped to this body (the changelog shows many releases,
  // each with its own "Fixes"), and a link resolves only to a heading that
  // survived truncation.
  const uid = useId();
  const slugs = useMemo(() => headingSlugs(blocks), [blocks]);
  const ctx = useMemo<InlineCtx>(() => {
    const anchors = new Map<string, string>();
    slugs.forEach((slug) => { if (slug) anchors.set(slug, `${uid}-${slug}`); });
    // An anchor line's id names the heading under it too (the GitHub-safe
    // contents links), unless it already names another heading.
    blocks.forEach((b, idx) => {
      const slug = slugs[idx];
      if (b.kind === "heading" && b.alias && slug && !anchors.has(b.alias)) {
        anchors.set(b.alias, `${uid}-${slug}`);
      }
    });
    return { anchors };
  }, [blocks, slugs, uid]);

  return (
    <div className="text-white/75 text-[13px] leading-relaxed space-y-3">
      {blocks.map((block, idx) => {
        switch (block.kind) {
          case "rule":
            return <hr key={idx} className="border-0 border-t border-white/10 my-1" />;
          case "heading":
            return block.level === 1 ? (
              <h3 key={idx} id={ctx.anchors.get(slugs[idx] ?? "")} tabIndex={-1} className="flex items-center gap-2.5 text-white text-[15px] font-semibold tracking-tight pt-1 outline-none">
                <span className="w-1.5 h-1.5 rounded-full bg-ln-accent shadow-accent-glow" />
                {block.text}
              </h3>
            ) : (
              <h4 key={idx} id={ctx.anchors.get(slugs[idx] ?? "")} tabIndex={-1} className="flex items-center gap-2 pt-2 outline-none">
                <span className="w-[3px] h-[13px] rounded-full bg-ln-accent/70 shrink-0" />
                <span className="text-ln-accent text-[11px] font-bold tracking-[0.16em] uppercase">
                  {block.text}
                </span>
              </h4>
            );
          case "lead":
            return <p key={idx} className="text-white/90 text-[13.5px] leading-relaxed">{renderInline(block.text, ctx)}</p>;
          case "toc":
            return (
              <nav key={idx} aria-label="In this release">
                <ul className="flex flex-wrap gap-1.5">
                  {block.items.map((item, j) => {
                    const domId = item.key ? ctx.anchors.get(item.key) : undefined;
                    return (
                      <li key={j}>
                        {domId ? (
                          // CONTENT, not glass (a plain pill): each glass chip was a
                          // cursor-light surface with a var()-built background and a
                          // shadow list, and a changelog holds dozens of them, so the
                          // light and every scroll frame repainted them all.
                          <button
                            type="button"
                            onClick={() => jumpToHeading(domId)}
                            className="bg-white/6 hover:bg-white/12 border border-white/10 hover:border-white/20 transition-colors rounded-full px-2.5 py-1 text-[11.5px] leading-none text-white/80 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ln-accent/60"
                          >
                            {renderInline(item.label, undefined, `t${j}.`)}
                          </button>
                        ) : (
                          <span className="inline-block rounded-full px-2.5 py-1 text-[11.5px] leading-none text-white/55">{renderInline(item.label, undefined, `t${j}.`)}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </nav>
            );
          case "bullets":
            return (
              <ul key={idx} className="space-y-1.5 pl-1">
                {block.items.map((item, j) => (
                  <li key={j} className="flex gap-2.5 text-white/75">
                    <span className="text-ln-accent/70 mt-[2px] shrink-0">•</span>
                    <span className="flex-1">{renderInline(item, ctx)}</span>
                  </li>
                ))}
              </ul>
            );
          case "paragraph":
            return <p key={idx} className="text-white/75">{renderInline(block.text, ctx)}</p>;
          case "image":
            return <NoteImage key={idx} url={block.url} alt={block.alt} />;
        }
      })}
    </div>
  );
}
