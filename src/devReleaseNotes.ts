// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// devReleaseNotes - DEV SERVER ONLY. Loaded through a dynamic import behind
// `import.meta.env.DEV` (changelogApi.ts), so a build never contains it.
//
// Lets the in-app Changelog preview release notes that are written but not
// published yet: every `docs/release-notes/vX.Y.Z.md` newer than the newest
// GitHub release is listed first, marked as a local preview. The body is what
// the tag will carry (the file minus its "Aura X.Y.Z" subject line, the part
// `git for-each-ref --format=%(contents:body)` drops), and its screenshots,
// linked at the tag that does not exist yet, are drawn from the files in the
// working tree (`localNoteImage`), served by the Vite dev server.

import type { ReleaseNote } from "./changelogApi";

const FILES = import.meta.glob("/docs/release-notes/v*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

/** Tags listed as local previews, so only THEIR image links go local. */
const previewTags = new Set<string>();

/** Every local notes file, newest first. */
export function localReleaseNotes(): ReleaseNote[] {
  const out: ReleaseNote[] = [];
  for (const [path, raw] of Object.entries(FILES)) {
    const m = /\/v(\d+\.\d+\.\d+)\.md$/.exec(path);
    if (!m) continue;
    // Drop the subject line and the blank line after it, as the tag body does.
    const body = raw.replace(/\r\n/g, "\n").replace(/^[^\n]*\n\n?/, "");
    out.push({ version: m[1], tag: `v${m[1]}`, date: "", notes: body, preview: true });
  }
  return out;
}

export function markPreviewTag(tag: string): void {
  previewTags.add(tag);
}

/** A repo screenshot link at a previewed tag, mapped to the working tree's
 *  copy (`/docs/release-notes/img/...` on the dev server); null otherwise. */
export function localNoteImage(url: string): string | null {
  const m = /^https:\/\/raw\.githubusercontent\.com\/rm-sage\/Aura\/(v[\d.]+)\/(docs\/release-notes\/img\/[^?#]+)$/.exec(url);
  if (!m || !previewTags.has(m[1])) return null;
  return `/${m[2]}`;
}
