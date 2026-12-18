# Screenshot tooling

Captures the REAL running dev app (signed in, your real library) for the README
(`docs/screenshots/`) and for release notes (`docs/release-notes/img/<tag>/`).

Two ways to take a shot:

- **CDP render (default for every shot except playback).** The page is re-laid out at a normal
  16:9 size (`--viewport`, default 1600x900 CSS px) and rasterised at `--scale` (default 2) device
  pixels per CSS px with `Page.captureScreenshot`, saved as WebP (`--format`, `--quality` 92). Text
  stays sharp when GitHub or Aura's lightbox shows the image at full size, and stays far
  smaller than a PNG. A shot can ask for a taller viewport (`viewportH`) when its
  crop is taller than 900 px: a crop never reaches past the viewport.
- **Window grab (playback shots).** The mpv video is a separate native window that a page render
  never contains, so playback shots grab the real window at 1 device px per CSS px (see below).
  The tool sizes the window to 1920x1080 first and puts it back at the end.
  Do not use the window grab for anything else: a 1x grab of an ultrawide window, shrunk to fit a
  page, is what made the older images blurry and unzoomable.

**A shot of the whole window is always a 1920x1080 image** (1080p), README and release notes alike,
so it can be read on GitHub and in the changelog. Never an ultrawide or 4K one. Crops keep their 2x
sharpness.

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
| `--set key=value` | `detail`, `arcs`, `anime`: a title id (`series:tt0388629`, opened with no write) or a name (searched); `play`: which watched title to play (a History search); episode 1 is played unless an episode is named (`play="Reborn as a Cat S01E05"`), which only makes sense when the user asks for it; `playKind`: `series` / `movie` / `any`; `at`: the moment to show, in seconds or `m:ss`, within the first five minutes (default `2:00`); `hoverRow` / `hoverTitle`: the Home row title and card name the hover shot uses; `listsRow` / `listsTitle`: the same for `lists-hover` (a title on both of your lists) |
| `--render R` | `auto` (CDP render, window grab for playback shots), `cdp`, or `window` |
| `--viewport WxH` | CSS layout size for CDP renders (default 1600x900) |
| `--scale N` | Device pixels per CSS px for CDP renders, 1..3 (default 2) |
| `--format F`, `--quality Q` | CDP render format, `webp` (default, quality 92) or `png` |
| `--method M` | Window grab: `auto` (PrintWindow, screen copy if blank), `print`, or `screen` |
| `--pid N`, `--hwnd H` | Choose the window when the "Aura" title search is ambiguous |

Pick the theme and material you want pictured, and keep the window open, not fullscreen (never minimized: the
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

## Live TV and Watch Party without an account (`demo/`)

`node scripts/screenshots/demo/capture-demo.mjs` renders the README's Live TV guide and Watch Party
panel from the real app code with an invented playlist, guide and room (`demo/data.mjs`,
`demo/init.js` mocks the Tauri commands and the relay socket). It needs no running Aura: it starts
its own Vite server and headless Edge, blocks every non-local request, and closes both when done.
Use it when the signed-in account has no playlist or party room.
`--only waiting-room,party-reactions,party-countdown` adds the Watch Party waiting room as the host
(an invented four-person roster in every loading state), reactions over it, and the countdown at "3",
each the whole window at 1920 x 1080.

## Filler data (privacy)

Screenshots are public. Before every grab, and undone right after it, the page is masked in the
DOM only (`helpers.mjs` `h.mask`, nothing is written anywhere):

- Always (`h.scrub`): addon names that point at your own instances (a fork / nightly / personal
  tag in brackets) lose that tag, and the rail's account monogram becomes "A".
- The End of Season Spotlight (`upNextFiller` in `shots.mjs`): the next episode's art, title and
  synopsis are placeholders, so the card spoils nothing.
- History (`historyFiller` in `shots.mjs`): clock times, per-day watched time, the item count, the
  watched total and the type chip counts are seeded filler.
- Settings AniList / Simkl rows (`accountFiller`): the connected account name, the sign-in
  expiry and the import line are filler.
- The Watch stats panel is never your own: `demoStats.mjs` mounts a SECOND StatsPanel (Aura's own
  component, imported through the Vite dev server) over a seeded year of synthetic plays of
  public titles. Dev server only.

A new shot that shows account names, watch times, totals or other history stats adds a mask
(`mask(page, h, s)` in its table entry) the same way.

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

- No spoilers: a series is always shown at EPISODE 1 (season 1) and in its first few minutes; a frame
  of the opening is fine. Without `--set play=` the tool takes the latest series whose S01E01 is in
  History.
  Whatever a picture shows of any LATER episode (its still, title, synopsis, arc) is placeholder
  data, added as a mask (see "Filler data"), never the real thing: episode 2 is a spoiler too.
- Only play something ALREADY WATCHED: the title is picked from History (an episode row with its
  SxxEyy, or a movie; skipped rows are ignored). An episode 1 that has no History row of its own must
  carry Aura's "Watched" tick on the title's page. If the title has a resume point (Continue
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
- Always muted. The tool sets the volume to 0 before it clicks the stream, checks that the player
  shows muted (otherwise it leaves playback and skips the shots), and puts your volume back once the
  player is closed. If a run is killed in between, the next one puts it back. Anything that plays a stream outside the tool must do the same.
- Always with the recommended upscaler. Once paused, the tool picks the profile the player's Upscaler
  menu tags "Recommended" and, at the end, puts the title's own choice back.
- Pause before capturing. The session plays once (load, seek to about 2 minutes in, pause) and every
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

![Catalog hover card with synopsis, ratings and cast](https://raw.githubusercontent.com/rm-sage/Aura/vX.Y.Z/docs/release-notes/img/vX.Y.Z/hover-card.webp)

More text.
```

The run prints these lines for every image it saved. Aura's in-app renderer
(`src/releaseNotesRender.tsx`) draws only images from the Aura repo or GitHub attachments, through
the on-device resize proxy (it decodes PNG, JPEG and WebP); anything else is dropped. With
`--release` a cropped CDP render is capped at 2000 px wide (a 1000 CSS px crop at 2x) and a cropped
window grab at 1600 px; a whole-window shot is 1920x1080. Keep the tag body under GitHub's 8000-character cap (an image line costs about 150
characters).

README screenshots (`docs/screenshots/`) are refreshed whenever a pictured surface changes.
