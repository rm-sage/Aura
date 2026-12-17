---
name: screenshots
description: Capture Aura screenshots for release notes or the README from the running dev app. Use when asked to take, refresh or update release-note or README images.
argument-hint: "[shots or surfaces, and the release version]"
---

# Aura screenshots

Request: $ARGUMENTS

Read `scripts/screenshots/README.md` first: it has the commands, the shot table, the options and the
full safety rules. What gets forgotten:

- The app must be launched with `$env:AURA_CDP_PORT=9333; pnpm tauri dev`, with Aura fully closed first.
  If it is already running without the port, ask the user to relaunch it. Never kill it.
- It is signed in to the user's real account. Navigation only: nothing that rates, favourites, adds,
  removes, marks watched or scrobbles.
- Open titles by id (`--set detail=movie:tt...`), never by name: a name is saved to the synced searches.
- Playback shots only on a title ALREADY WATCHED.
- ALWAYS use the RECOMMENDED UPSCALER for player shots: the profile the player's Upscaler menu tags
  "Recommended". The tool picks it and puts the title's own choice back; check the log names it.
- NO SPOILERS: for a series always use EPISODE 1, and a moment in its first few minutes (a still from the
  opening is fine). The tool does both by default; name a later episode only when the user asks for it.
  Pick the moment with `--set at=m:ss`. Anything pictured about a LATER episode (its still, title, synopsis
  or arc; the Up Next card, a Next-Up or episode card) must be PLACEHOLDER data, even for episode 2: the
  End of Season shot does this by itself (`upNextFiller` in `shots.mjs`); add a mask like it to any new shot.
  Look at every image for anything that gives the story away before using it.
- ALWAYS MUTE the player for any player shot, before it starts playing, and put the volume back afterwards.
  `capture.mjs --playback` does both by itself and refuses to go on unmuted; check the log says "volume back
  to N". For any playback outside the tool, do it by hand.
- Any fullscreen / whole-window shot is saved in 1080p (1920 x 1080), playback included, so it is easy to
  read on GitHub and in the changelog. Never an ultrawide or 4K image. `capture.mjs` does this by itself;
  check the saved size of any shot taken another way.
- Everything except playback is a CDP render (1600 x 900 layout, WebP; crops at 2x). Never a 1x window grab.
- Filler data in anything public: no addon instance names, watch stats, account names or expiry. A new shot
  that shows any of these adds a mask in `shots.mjs`. Never put the user's name in a script.
- Live TV and Watch Party come from `scripts/screenshots/demo/capture-demo.mjs`.

Release images go in `docs/release-notes/img/vX.Y.Z/` (`--release vX.Y.Z`), one per line in the notes with
a blank line before and after. Look at every image before using it, then send them to the user. Say what
was played, if anything, and which shots were skipped.
