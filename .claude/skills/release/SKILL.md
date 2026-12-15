---
name: release
description: Cut an Aura release (version bump, notes, tag, signed build, GitHub release). Run only when the user types /release.
disable-model-invocation: true
argument-hint: "[version, or what to prepare]"
---

# Cut an Aura release

Request: $ARGUMENTS

Pushing, tagging and publishing are the user's call. Being asked to "prepare" a release covers steps 1 to
4 only. Before step 5, show the version, the commit and the notes, and wait for a clear yes.

## 1. Version

Read `docs/agents/versioning.md`. Default to a PATCH; decide from the content since the last tag
(`git log $(git describe --tags --abbrev=0)..HEAD --oneline`), not from the wording of the request.
Bump all three, they must match: `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`
(then `cargo check` so `Cargo.lock` follows).

## 2. Notes: `docs/release-notes/vX.Y.Z.md`

Follow the newest file there. Rules:

- One short summary sentence, then a contents list with one `- [Section](#user-content-section)` per `##`
  heading, in order. Put `<a id="section"></a>` and a blank line right above every `##` heading.
- One short plain line per change: what is new, not how, why, limits or numbers. Merge small related ones.
- "Fixes" lists only regressions in features that shipped in a PRIOR version. Fixes to something debuting
  now belong to that feature.
- Features and fixes only: no tooling, refactors, docs or internal cleanup.
- Security fixes: describe the user-visible symptom without hinting at the weakness, or say nothing. No
  "security hardening" line.
- Never mention the new logo, icon or splash (an easter egg). No em-dashes or en-dashes.
- The tag body is capped at 8000 characters, images included (about 150 each). If the full notes are
  longer, condense the tag body and keep the full text in the file.

## 3. Images

Every visible feature gets one: use the `screenshots` skill. Image URLs are pinned to the NEW tag, so they
resolve only after the tag is pushed. Refresh README images whose surface changed.

## 4. Gates

From `src-tauri/`: `cargo check --message-format=short`, then `cargo test --lib`. From the root:
`pnpm exec tsc --noEmit`, `pnpm exec vite build --mode verify`, and the `scripts/check-*.mjs` scripts.
Commit `chore(release): vX.Y.Z` on `main`. Never commit `.env.local` or `aura-updater.key`.

## 5. Tag, then build (after the yes)

1. Push `main`.
2. Write the tag message to a UTF-8 file: line 1 a throwaway subject (`Aura X.Y.Z`; it is dropped), a blank
   line, then the notes. `git tag -a vX.Y.Z --cleanup=verbatim -F <file>`: without `--cleanup=verbatim`
   git deletes every `#` heading. Check with
   `git for-each-ref refs/tags/vX.Y.Z --format='%(contents:body)'`, then push the tag.
3. Aura and `pnpm tauri dev` must be closed (they lock the target folder). Ask the user to close them;
   never kill them.
4. `pwsh -File scripts/release.ps1`, in the background. It reads the signing password from
   `AURA_UPDATER_KEY_PASSWORD` (environment or `.env.local`). Never print it, or write it in a file, a
   command line or a commit. It writes the installers, `.sig` files and `latest.json` under
   `src-tauri/target/release/bundle/`.

## 6. Publish

`gh release create vX.Y.Z --notes-from-tag --title "Aura vX.Y.Z"`, then upload five files:
`nsis/Aura_X.Y.Z_x64-setup.exe` and its `.sig`, `msi/Aura_X.Y.Z_x64_en-US.msi` and its `.sig`, and
`latest.json`. The updater reads `releases/latest/download/latest.json`: download it once and check its
version and notes. Open the release page and check that the images and contents links work.

Finish by updating the project memory: what was released, and what is still not runtime-tested.
