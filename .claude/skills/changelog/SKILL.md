---
name: changelog
description: Bring the current version's release notes up to date with what has changed, screenshots included, without releasing anything. Use when asked to update, refresh or write the changelog or release notes.
argument-hint: "[version] [text-only] [anything to focus on]"
---

# Update the current changelog

Request: $ARGUMENTS

This touches `docs/release-notes/` (and README images, below) and nothing else. Never bump a version, tag,
push, build, or edit a published GitHub release. `text-only` skips step 3.

## 1. Which version, and what is missing

- The version is the one in the request, else the one in `package.json`. The file is
  `docs/release-notes/vX.Y.Z.md`.
- If `vX.Y.Z` already has a tag (`git tag -l vX.Y.Z`), those notes are published: do not edit them. Pick the
  next version with `docs/agents/versioning.md`, say which, and ask before starting its file.
- Read everything since the last tag: `git log $(git describe --tags --abbrev=0)..HEAD`, plus uncommitted
  changes. Open the diff when a commit message does not say what the user would notice.
- Compare that with the file: add what is missing, correct what is no longer true, and remove what was
  reverted. Leave lines that are still right as they are: the user may have worded them.

## 2. Rules for the text

Follow the newest file in `docs/release-notes/`.

- Line 1 is `Aura X.Y.Z`. Then one short summary sentence, then a contents list with one
  `- [Section](#user-content-section)` per `##` heading, in order. Put `<a id="section"></a>` and a blank
  line right above every `##` heading.
- One short plain line per change: what is new, not how, why, limits or numbers. Merge small related ones.
- "Fixes" lists only regressions in features that shipped in a PRIOR version. Fixes to something debuting
  now belong to that feature, or are left out.
- Features and fixes only: no tooling, refactors, docs or internal cleanup.
- Security fixes: describe the user-visible symptom without hinting at the weakness, or say nothing. No
  "security hardening" line.
- Never mention the new logo, icon or splash (an easter egg). No em-dashes or en-dashes.
- The tag body is capped at 8000 characters, images included (about 150 each). Report the length; if it is
  over, keep the full text here and say that the tag body will need condensing.

## 3. Screenshots

Use the `screenshots` skill, with `--release vX.Y.Z`.

- Every visible new feature has one. Retake any whose surface changed after the image was last committed
  (`git log -1 -- <image>` against the commits that touched that surface). Leave the rest alone.
- README images (`docs/screenshots/`) are refreshed only when a surface they show has changed.
- If Aura is not running with the capture port, finish the text first, then list the shots that are needed
  and ask the user to relaunch it. Do not add a link to an image that does not exist.
- Image URLs are pinned to the version's tag, so they show on GitHub only after that tag is pushed.

## 4. Check, commit, show

- Every contents link has its anchor, and every image link has its file in `docs/release-notes/img/vX.Y.Z/`.
- Commit only the notes and images, by explicit path, as `docs(release): ...` on `main`. Do not push.
- Show the user the full updated notes and the new images, then a short list of what was added, changed,
  removed, and left out on purpose. If nothing was missing, say so and commit nothing.
