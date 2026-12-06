# Screenshot tooling

Captures the REAL running dev app (signed in, your real library) for the README
(`docs/screenshots/*.png`) and for release notes (`docs/release-notes/img/<tag>/*.png`).

- `capture.mjs` attaches to the app's WebView2 over the Chrome DevTools Protocol with
  `playwright-core` (no browser download: `connectOverCDP` needs no binary), drives the UI
  through read-only navigation, waits for the page to settle, then calls the grabber.
- `grab-window.ps1` grabs Aura's native window with `PrintWindow(PW_RENDERFULLCONTENT)`, so the
  WebView2 surface AND the mpv video child window are both in the picture (a CDP page screenshot
  never contains the video). It falls back to a screen copy when the PrintWindow bitmap is blank,
  and refuses that copy (the shot fails) unless Aura really is in front and on top across its
  rectangle, so a covering window is never saved as the screenshot.
- `shots.mjs` is the shot table; `helpers.mjs` holds the navigation and playback helpers.

## Running it

Aura must NOT already be running: it is single-instance, so a second launch hands off to the
first one and the new process (the one with the debug port) exits. Close Aura fully first (Quit
from its tray icon if it is hidden to the tray), then in PowerShell:

```powershell
$env:AURA_CDP_PORT = 9333
pnpm tauri dev
```

`AURA_CDP_PORT` is read by DEBUG builds only (`lib.rs`, next to `WEBVIEW_BROWSER_ARGS`); a release
build ignores it. Ports below 1024 are refused. Then, in a second terminal:

```powershell
node scripts/screenshots/capture.mjs --list                  # the shot table
node scripts/screenshots/capture.mjs                         # every README shot except playback
node scripts/screenshots/capture.mjs --only home,detail
node scripts/screenshots/capture.mjs --playback --only player,eos-spotlight
node scripts/screenshots/capture.mjs --only hover-card,anilist-block --release v2.4.2
node scripts/screenshots/capture.mjs --only detail --set detail=movie:tt0245429
```

| Option | Meaning |
|--------|---------|
| `--port N` | CDP port (default 9333, or `AURA_CDP_PORT`) |
| `--only a,b` | Run these shots. `feature` shots run only when named |
| `--release vX.Y.Z` | Write to `docs/release-notes/img/vX.Y.Z/` and print the lines to paste |
| `--playback` | Allow the playback shots (rules below) |
| `--play-budget S` | Unpaused seconds allowed for the playback session (default 75, hard max 90; enforced as given, no floor) |
| `--set key=value` | `detail`, `arcs`, `anime`: a title id (`series:tt0388629`, opened with no write) or a name (searched); `play`: History title filter; `playKind`: `series` / `movie` / `any`; `hoverRow` / `hoverTitle`: the Home row title and card name the hover shot uses |
| `--method M` | `auto` (PrintWindow, screen copy if blank), `print`, or `screen` |
| `--pid N`, `--hwnd H` | Choose the window when the "Aura" title search is ambiguous |

Size and pose the window yourself first (an ultrawide, maximized window for the hero shot), pick
the theme and material you want pictured, and keep the window restored (never minimized: the
grabber refuses a minimized window rather than restoring it behind Aura's back). `PrintWindow`
does not see the Mica / Acrylic backdrop, so a transparent theme can come out black where the
backdrop would show; use `--method screen` for those (it needs the window unobscured on screen: when Windows will not
bring Aura to the front, or something stays on top of it, the grab fails rather than saving the
covering window).

A shot whose target cannot be found (a selector that is not on screen, a title without arcs, a
hover card in a different hover mode) is SKIPPED with a log line, never replaced by a click on
something else. The run ends with a table of what was saved and what was skipped.

`grab-window.ps1` also works on its own:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/screenshots/grab-window.ps1 -Out shot.png
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/screenshots/grab-window.ps1 -InfoOnly
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/screenshots/grab-window.ps1 -ProcessId 1234 -Out x.png -Crop "100,80,800,500" -MaxWidth 400
```

It makes itself per-monitor DPI aware (V2), so every rect and `-Crop` is in physical pixels of the
window bitmap. The last stdout line is a JSON geometry record (window rect, client origin and size
inside the bitmap, DPI); `capture.mjs` maps an element's `getBoundingClientRect()` to the bitmap as
`client origin + css * devicePixelRatio`, checking `innerWidth * devicePixelRatio` against the real
client width (and logging the scale it used when they differ). Full-window shots are cropped to the
client area, which drops the invisible border a maximized window has.

## Safety rules (read before running)

The app is signed in to YOUR account. Every step is navigation only: rail rows, cards, Back, view
toggles (Seasons / Arcs, the Live TV view), hovering, scrolling, Escape.

- Never click anything that writes: rate, favourite, add / remove (library, queue, history),
  mark watched, scrobble, Scrobble All, create / join a Watch Party room. New shots must keep to
  this; when a selector cannot be confirmed, try candidates in order and `h.skip()`.
- Two small view preferences are touched and put back: the per-series Seasons / Arcs choice and
  the Live TV view mode. Titles are opened by id (`--set detail=movie:tt15239678`) through the
  app's own `aura:open-meta` event, which writes nothing; a NAME instead goes through Home's search
  box and is saved to the search recents (synced).

### Playback shots

Playback writes the most, so the playback shots are opt-in (`--playback`) and follow these rules:

- Only play something ALREADY WATCHED: the title is picked from History (an episode row with its
  SxxEyy, or a movie; skipped rows are ignored). If the title has a resume point (Continue
  Watching shows it as in progress) the resume prompt is cancelled and the shots are skipped.
  Before anything else the player's title and SxxEyy are checked against the History row; a
  mismatch exits playback at once.
- Move through the file only with the player's seek (the scrubber). Seeks add no watch time.
- Keep real, unpaused playback under 90 s per title (the tool's budget clock runs from the click
  on the stream, so loading counts too). A watchdog polls the player every 250 ms for the whole
  session: it counts only unpaused time, pauses the player when the budget is spent (and again if
  anything resumes it afterwards), and pauses at once if the player's SxxEyy stops matching the
  History row. One run plays one session; the budget is never reset within a run. Aura's own
  thresholds: Continue Watching progress is written after 120 s of real watching, History after
  5 min, AniList / Simkl scrobble at 80% plus 5 min. The scrobble start warmup is 120 s by default
  but can be lowered under Settings > Scrobbling: if you lowered it, set `--play-budget` below it.
  The budget is used exactly as given; one shorter than the load plus the seek (roughly 10 s)
  trips the watchdog before the pause, so the playback shots are skipped.
- Pause before capturing. The session plays once (load, seek to about 35%, pause) and every
  playback shot works on the paused frame; nothing ever presses Play.
- Never let the stream reach its end. The End of Season Spotlight is raised with the same window
  event its detectors fire (`aura:eos-detected`) while paused mid-file, and its auto-advance
  countdown is cancelled at once with a pointer move: left alone it would play the NEXT, unwatched
  episode. If the player's SxxEyy ever changes, playback is ended.
- The Watch Party shot never creates or joins a room. Set one up yourself first if you want the
  roster in the picture.
- Playback is always exited at the end of the run, on errors and on Ctrl+C.

## Images in release notes

Release notes show the release's VISIBLE features as images. Capture with `--release vX.Y.Z`
(files land in `docs/release-notes/img/vX.Y.Z/`, committed with the release), then reference each
image on a line of its own with a blank line before and after:

```markdown
Some text about the feature.

![Catalog hover card with synopsis, ratings and cast](https://raw.githubusercontent.com/rm-sage/Aura/vX.Y.Z/docs/release-notes/img/vX.Y.Z/hover-card.png)

More text.
```

The run prints these lines for every image it saved. Aura's in-app renderer
(`src/releaseNotesRender.tsx`) draws only images from the Aura repo or GitHub attachments, through
the on-device resize proxy; anything else is dropped. Keep images at most 1600 px wide (`--release`
caps every shot's `maxWidth` at 1600), and keep the tag body under GitHub's 8000-character cap (an image line costs
about 150 characters).

README screenshots (`docs/screenshots/`) are refreshed whenever a pictured surface changes.
