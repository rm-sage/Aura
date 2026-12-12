<h1 align="center">Aura</h1>

<p align="center">
  <strong>A cinematic desktop media player for Windows that turns the Stremio addon ecosystem into a polished, native viewing experience.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11-0a84ff" alt="Platform: Windows 10/11">
  <img src="https://img.shields.io/badge/built%20with-Tauri%202%20%2B%20React%2019%20%2B%20libmpv-5BA4FF" alt="Built with Tauri 2, React 19, libmpv">
  <img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="License: AGPL-3.0">
</p>

<!--
SCREENSHOT 1 (hero): docs/screenshots/home.webp
Capture the Home view on an ULTRAWIDE display (ideally 3440x1440) so the 21:9 hero carousel
and the wide multi-column catalog rows are both visible. Pick a colorful featured title in the
hero. This is the showcase image, so make it look its best: a populated library, a few catalog
rows beneath the hero, the glass title bar at the top. Landscape orientation, high resolution.
-->
<p align="center">
  <img src="docs/screenshots/home.webp" alt="Aura home screen on an ultrawide display" width="920">
</p>

Aura is a native Win32 application (no browser chrome, transparent webview, libmpv embedded as a
child window) that plays anything the Stremio addon ecosystem can resolve: movies, series, anime,
and live TV. It pairs a serious playback engine with a discovery layer of catalogs, ratings, and
release tracking, and it was **built with ultrawide displays in mind** from the start.

> Aura streams through community Stremio addons. It has no native torrent engine; any debrid or
> torrent resolution is provided by the addons you install.

---

## Playback engine

A single libmpv instance is embedded directly through FFI and driven by a dedicated engine thread,
giving Aura full control over the video pipeline.

- **GPU video pipeline** built on `vo=gpu-next` (libplacebo) over a Direct3D 11 context, with
  automatic hardware decoding (NVDEC, D3D11VA, DXVA) for smooth 4K HEVC and VP9.
- **HDR output** with two modes: Convert HDR to fit this screen (tone mapping) and Send HDR to my
  HDR display (passthrough), which routes HDR labelled streams to a PQ output and honors a
  configurable target peak (useful for OLED True Black panels). Aura tags the mode that suits your
  display as Recommended, and the choice is kept per computer.
- **Anime4K and custom GLSL shaders** through a cinema shader pipeline, with per title persistence
  and quick profile switching. The Upscaler menu recommends a profile for what is playing, based on
  the video's resolution, your screen, and whether it is anime or live action.
- **Loudness normalization** that levels volume between sources without crushing dynamics,
  toggleable live. It uses a realtime dynamic normalizer rather than EBU R128, so an opening skip
  or any other seek does not replay a few seconds at the wrong level.
- **GPU motion interpolation** using mpv display resampling with selectable kernels. On by default
  and applied to anime only, since it adds judder on live action.
- **Hover seek thumbnails** that preview the frame under the scrubber before you commit a seek.
- **Per track control**: audio, video, and subtitle selection, plus audio and subtitle delay nudges.
- **Subtitle styling** in player: size, position, outline, glyph color, background, and font, applied
  instantly and remembered.
- **Volume boost** up to 150 percent, a **video equalizer** (brightness, contrast, saturation,
  gamma, and hue) with a reset, and **screenshots** (C by default) that save the frame as you see
  it, subtitles included and HDR tone mapped, to Pictures\Aura or a folder you choose.
- Playback speed from 0.5x to 4x, frame stepping, pan and scan (zoom to fill), and native Win32
  fullscreen that fills the whole monitor rather than the work area.
- A **performance overlay** (backtick key) showing codec, bitrate, cache fill, dropped frames, HDR
  signal, and A/V sync, plus tuned streaming buffers and reconnect handling for flaky hosts.
- Resume from last position, per title settings persistence, and display sleep inhibition while
  playing.

<!--
SCREENSHOT 2 (player): docs/screenshots/player.png
Capture the player overlay during playback with the control bar visible. Ideally show the scrubber
with amber AniSkip/skip bands on it, the bottom transport controls, and a visible subtitle line.
A vivid, high-bitrate scene (anime or a film) reads best. The "More" menu open in a second shot is
optional but nice.
-->
<p align="center">
  <img src="docs/screenshots/player.png" alt="Aura player with skip bands and transport controls" width="920">
</p>

## Streaming and sources

- **Stremio addon ecosystem**: install, remove, reorder, and refresh addons; addon lists sync to
  your Stremio account when signed in.
- **Multi addon stream fan out** that queries every compatible addon in parallel, with manifest aware
  gating so addons are only asked for the types and id ranges they support.
- **Rich quality chips** parsed from stream metadata: resolution, rip type, codec, HDR and Dolby
  Vision, audio (Atmos, DDP) and channel layout, size, seeders, language, release group, and debrid
  cache hints (cached vs uncached) with service badges. Every chip explains its value on hover, and
  with AIOStreams' stream details a row also shows the file's running time and an exact release
  group, indexer, and seeder count.
- **Source switcher** that swaps to a different source in place from inside the player, resuming at
  your current position without leaving playback.
- **Debrid support** through addons (RealDebrid, TorBox, Premiumize, and similar), with debrid tokens
  redacted from logs and exports.
- An **in process streaming bridge** on a loopback port proxies plain HTTP byte ranges, while HTTPS
  and HLS streams go straight to the player to preserve TLS and relative segment resolution.

- **Stream recovery**: a stream link more than two hours old is refreshed from its addon before it
  plays (the row shows "Refreshing link"), a stream whose video never decodes is spotted after a few
  seconds and retried with a fresh link, and a source that cuts out mid episode reconnects from where
  you were instead of being taken for the end of the episode.
- **AIOStreams aware**: AIOMetadata running inside AIOStreams is supported as well as installed on its
  own, catalogs you hid from Home stay off Home (they are still in Discover), a wrapped addon's
  failure shows as an error rather than a fake title, and requests pace themselves to AIOStreams'
  rate limit so search and the Calendar do not come back empty.
- A **download manager**: right click any source on a title's page and pick Download (Copy stream
  link sits beside it). Downloads run two at a time from a title bar panel where you can pause,
  resume, cancel, retry, and reorder them; a paused transfer picks up exactly where it stopped, even
  after a restart, and an expired debrid link is refreshed instead of failing the download.
## Discovery and library

- **Catalog home rows** ("Cinema Flow") plus a **Discover** view that reaches catalogs hidden from
  home, and **per addon search** that fans out in parallel and fills in results as they arrive.
- **Mini meta hover panel** (Kai style) that surfaces synopsis, ratings, cast, runtime, genres, and
  release countdowns when you hover a poster, plus, for anime on your AniList, your status, episode
  progress while watching, score, and favourite, and your Simkl status, progress and score for any
  title on your Simkl lists, with hover, button, and press and hold activation modes.
- **Continue Watching** with per season segmented progress bars and a View all button that opens
  every title in progress when they do not fit on one row, plus a **Calendar** of upcoming and
  recent releases, a drag to reorder **Queue**, a day grouped **History** view, and an **Airing** page
  that gathers the shows you follow that are currently putting out episodes, with an episodes behind
  badge and grouping by air window.
- **Filter and sort** controls (year range, genre, sort order) on Library, Queue, Discover, Search,
  and the view-all catalog page, plus a Library status filter (watched, unwatched, in progress, in
  queue, new episodes), a currently airing only toggle on Library and Queue, and manual marks for
  watched, in progress, and planned.
- **Spoiler controls** that blur unwatched episode thumbnails, episode synopses, anime theme-song
  episode ranges and character portraits, plus options to hide per-actor episode counts and to opt
  into story-arc artwork on Continue Watching tiles.
- **Watch Trailer** on the Detail page plays a title's trailer in Aura's own player. yt-dlp, which
  resolves it, is fetched the first time you use it.
- Lazy loaded, virtualized poster grids that stay light on memory even on very wide layouts.

## Ratings

- A **multi source ratings aggregator** that merges MDBList (IMDb, Rotten Tomatoes audience,
  Metacritic, TMDB, Letterboxd) with MyAnimeList (via Tenrai) and AniList for anime, on top of any
  addon supplied scores.
- Rendered as branded tiles with **per source logos** and critic vs audience tooltips, ordered by
  source authority. The IMDb, RT, and Metacritic tier needs no user supplied key.
- **Accurate movie release dates** (theatrical and digital) from TMDB for the country set in Windows,
  falling back to the United States date, then the earliest country with one, then MDBList, with an
  "In Theaters" tag and next episode and digital release countdowns. Each movie countdown is tagged
  Confirmed (a TMDB date for a country), Reported (an MDBList or addon date that names no country),
  or Estimate (about 45 days after the theatrical release), and its hover shows the full day and
  where the date came from.
- An **early release check**: while a film's digital release is still ahead, Aura looks through the
  streams its Detail page already loads for copies that are out early and shows Out early (Verified
  when AIOStreams confirms it), Out early?, Theater copies, or Unlabeled copies beside the Digital
  countdown, with nothing extra fetched.

<!--
SCREENSHOT 3 (discovery + ratings): docs/screenshots/detail.webp
Capture a title Detail page for a well known movie or anime so the rating tiles (IMDb, RT, MAL,
AniList logos), the synopsis, cast row, and the streams list grouped by addon with quality chips are
all visible. Alternatively, capture a catalog poster with the mini-meta hover panel open. Choose
whichever reads as the richest single image of Aura's discovery layer.
-->
<p align="center">
  <img src="docs/screenshots/detail.webp" alt="Title detail page with multi-source ratings and stream sources" width="920">
</p>

## Anime and skip tooling

- **AuraSkip**, the in player skip system, with per window modes (off, prompt, auto) for openings,
  endings, and recaps, a Skip Preview prompt for next episode previews, and amber skip bands on the
  scrubber. A skip notice in the top left names the segment (and its song, when known) and carries
  the Skip button, or press the Skip Segment key (X by default). Every window is rated Verified,
  Likely, or Risky, and anything Risky always asks first instead of skipping by itself. In app
  submission and voting go back to the AniSkip community database that supplies its anime
  timestamps.
- **OP and ED skip for any series**, not just anime: titled chapters are honored directly, and a
  heuristic detects likely opening and ending chapters when they are untitled.
- **Automatic skip detection** that finds openings and endings in the episode's own audio. For anime
  on MyAnimeList it matches the show's theme songs from AnimeThemes, and a matched ending stops where
  the song does, so after credits scenes still play; a song heard at the other end of an episode (an
  opening played over the end credits) is offered as a prompt too. Elsewhere a loudness continuity
  pass can only guess, so a guess only prompts and is used only for a segment no other source
  supplied. It reads the first 10 and last 8 minutes of the stream, and an Automatic skip detection
  toggle in the advanced settings turns it off. It uses ffmpeg, which is fetched on demand and
  degrades cleanly when absent.
- **Next episode pre-scan** that runs the same detection on the next anime episode's stream in the
  background once the current episode's detection is done and its stream is steady, so its skips are
  ready the moment it starts. On by default, with a toggle under the advanced settings for slow or
  metered links.
- Skip windows from **IntroDB**, a crowd sourced database keyed by IMDb id (segments you mark in
  AuraSkip are submitted to it too once you add your own IntroDB key under Settings > API Keys), and
  **PublicMetaDB** for live action series, plus **filler and recap** skipping in Next Up driven by
  AIOMetadata flags.
- Cour aware MyAnimeList resolution so multi season anime map to the correct entry.
- **Manga chapters** for anime adapted from a manga: how far the anime reaches and the chapter to
  continue from on the Detail page, a chapter range on each story arc tile, and the chapters each
  episode covers in the episode list and the player. Episodes are joined to chapters by air date,
  never by number, and a show with no match simply shows none.
- **Story Arcs** for long running anime: a Seasons and Arcs toggle on the Detail page that regroups
  the episode list into narrative arcs, with a switcher for broader sagas or combined cuts where a
  show defines them. Each arc is a tile with Fandom key art, its episode and year range, and your
  watch progress, and the current arc carries onto the Next Up card and the End of Season Spotlight.
  Arcs come from TMDB episode groups aligned to your addon's real episodes (by sequence, not by
  episode number), so they appear only for the shows that have them. The feature needs a TMDB key
  (baked in, or your own under Settings > API Keys) and is inert without one.

<p align="center">
  <img src="docs/screenshots/story-arcs.webp" alt="Story Arcs view on the Detail page with arc tiles" width="920">
</p>

## Subtitles

- **OpenSubtitles** search accelerated by MovieHash file matching, with a "Hash match" badge on
  frame accurate results and a clean fallback to query search.
- **One click attach** of any subtitle into the running player, plus subtitle fan out from your
  installed Stremio subtitle addons merged alongside embedded tracks.
- Preferred language selection with smart auto pick, an optional language allowlist, live delay, and
  the in player styling described above.
- **Live Subtitle Sync** in the player: pick the line you just heard from a scrollable cue list and
  Aura computes and applies the delay for you, no counting seconds by hand. It works on embedded
  container tracks as well as external files (Stremio's own sync only handles external tracks), and a
  two point mode takes a second anchor further into the episode to correct framerate drift through
  mpv's subtitle speed, with a one click undo if a correction is not what you wanted.

<p align="center">
  <img src="docs/screenshots/subtitle-sync.png" alt="Live Subtitle Sync panel with a cue list in the player" width="560">
</p>

## Notifications and end of season

- **Cloud driven release notifications** that stack multiple aired episodes between sessions (not just
  the latest one) and cross check your library so watched shows do not re notify. They open as a side
  sheet beside the navigation rail, grouped into Today, Yesterday, This week, and Earlier, that
  survives reboots, and a new one grows out of the Notifications row as a small bubble, with later
  arrivals merged into it with a count.
- An **End of Season Spotlight** overlay at playback end: a Next Up card with optional auto advance
  countdown and spoiler gating, an end card for finales, or a caught up card with a live countdown
  to the next episode's air date.
- An **episode drawer** for quick season and episode navigation from inside the player, and a manual
  library refresh that nudges the release poller on demand.

<!--
SCREENSHOT 4 (end of season): docs/screenshots/eos-spotlight.png
Capture the End of Season Spotlight overlay at the end of an episode: the Next Up card with the next
episode's art, the SxxEyy tag and title, the synopsis, and the Play Next button (with its countdown
ring if you can trigger auto-advance). The dark scrim over a paused frame looks cinematic.
-->
<p align="center">
  <img src="docs/screenshots/eos-spotlight.png" alt="End of Season Spotlight with the Up Next card" width="820">
</p>

## Scrobbling

- **AniList** (anime) and **Simkl** (movies, series and anime) scrobbling, both authorized in your
  default browser, where your provider session already lives, and both returning through a loopback
  callback on Aura's local bridge. Signing in through an in app popup stays available as a fallback.
- Cour aware anime mapping, completion gates (80 percent plus real
  elapsed time) to avoid false marks, proactive token refresh, and expiry alerts.
- **Automatic scrobbling on by default**: what you finish, and episodes you mark Skipped, go to your
  connected services as you go. One toggle turns it off if you would rather decide what gets recorded
  yourself; your accounts stay connected and the History page's scrobble buttons keep working.
- **Manual scrobble from History**: every row has a Scrobble to Simkl button (and a Scrobble to
  AniList button for anime) that pushes the play backdated to when you actually watched it, so a
  session where automatic scrobbling was off, or a title one service missed, can still be recorded
  after the fact (Simkl to the exact watch time, AniList to the day).
- **Scrobble All and bulk scrobbling**: send your entire history at once, or select individual rows
  (or every play on a given date) and scrobble or remove them together. Runs are paced with backoff
  so a large history does not trip a service rate limit, keep going if you leave the History page, and
  ask before you close Aura mid run. Items a service has already refused are retired rather than
  retried, and anything already recorded is skipped.

- **Your AniList on the Detail page** for anime: the AniList entry Aura writes to, named by its own
  title so the season is clear, with its status, progress, and your score. A Rate button scores it in
  your own AniList score format (the same score goes to Simkl when it is connected), a heart adds it
  to or removes it from your AniList favourites, and the first episode you watch stamps the entry's
  start date when it has none. Titles are matched through exact ids first; a new title no id list
  links yet matches by title only when exactly one AniList entry has the same title, year and type
  and a fitting episode count (tagged "By title"), so an unclear season says "Not matched" instead of
  guessing. "Not matched" opens Fix match, a search of AniList where you pick the entry yourself
  (not on Specials or on a season split into parts, where the Part switch picks the entry). The
  catalog hover panel shows the same status, score, and favourite at a glance.
- **Queue to planning lists**: titles in your Queue go to AniList Planning (anime) and Simkl Plan to
  Watch, including everything already queued. Entries already on those lists are left as they are,
  and removing a title from the Queue removes only an entry Aura added that you have not started.
  **Import from AniList** in Settings adds your Watching list to your Library and your Planning list
  to your Queue, listing any title it cannot match, and a privacy toggle keeps the entries Aura
  creates on AniList private, with no activity posted.
<p align="center">
  <img src="docs/screenshots/history-scrobble.webp" alt="History page with multi-select and the Scrobble All action" width="920">
</p>

## Casting

- Discover and cast to **Chromecast** (Cast protocol) and **DLNA** TVs (Samsung, LG, Sony, Panasonic,
  Hisense) over the LAN, with a device picker and a floating cast control bar.
- **On the fly HLS conversion** for files a Chromecast cannot play natively (MKV, AVI, and similar),
  using ffmpeg and ffprobe with codec aware planning: the container is remuxed and only the video or
  audio the device cannot decode (such as 10 bit anime) is re encoded. Links with no file extension,
  common with debrid, are checked first, the device picker says what a slow start is waiting on, and
  the cast resumes where you left off.
- Clean handoff: local playback pauses while casting and resumes at the device position when you stop.

## Live TV

- Add **M3U playlists** and **Xtream Codes** accounts (credentials stored in the OS keyring), each
  with optional XMLTV program guides.
- A full **EPG program guide** with a sticky channel column, a live now line and LIVE pill, programme
  hover cards, and infinite scroll.
- **Multiview** of 2, 3, or 4 channels at once, cross playlist **favorites**, group filtering, search,
  now and next on every channel card, a per playlist proxy option, and live rewind with a jump back to
  live.

<!--
SCREENSHOT 5 (live TV): docs/screenshots/live-tv.webp
Capture the EPG program guide grid with the red "now" line and LIVE pill visible, channel logos down
the left, and programme blocks across the timeline. Alternatively, capture the multiview grid with
2x2 channels playing. The guide grid is the more distinctive shot.
-->
<p align="center">
  <img src="docs/screenshots/live-tv.webp" alt="Live TV program guide with now-line and channel grid" width="920">
</p>

## Watch Party

- Create or join **synced watch parties** (shareable room codes, up to a dozen members) relayed
  through Cloudflare Workers and Durable Objects.
- **Leader authoritative** playback: only the host plays, pauses, or seeks, with a crown indicator and
  the ability to hand off the host role.
- **Title gated sync** with a staging banner while the party gathers on the same title, **per member
  buffer** health, activity toasts from the party icon, and a **Vote to Watch** flow for picking the
  next title democratically.

<!--
SCREENSHOT 6 (watch together): docs/screenshots/watch-together.webp
Capture the party panel open: the room code with its copy button, the member roster with sync status
dots (and a crown on the host), the party media card, and ideally a couple of members shown. If you
can stage two clients, showing the "Make host" control on hover is a bonus.
-->
<p align="center">
  <img src="docs/screenshots/watch-together.webp" alt="Watch Party panel with member roster and room code" width="344">
</p>

## Stremio account and cloud sync

- Sign in with your **Stremio** account by email and password, or with **Facebook** or **Apple**
  through Stremio's device link code flow: Aura shows a short code and a QR, and you finish on
  Stremio's own sign in page in a browser or on your phone. The session is stored in the Windows
  Credential Manager.
- **Library normalization** collapses legacy per episode entries into clean series rooted records, so
  Library, Continue Watching, and Calendar all read consistent state.
- **Aura Cloud Sync** mirrors per account settings, manual marks (skipped episodes included), queue
  order, watch history, notifications, search history, and per title preferences across installs,
  with conditional fetches and conflict aware merging. Each signed in account is fully isolated on a
  shared machine.

## OS integration

- **Discord Rich Presence** for playback and browsing, with privacy controls (global toggle, hide
  titles, suppress browse states, and a per title blocklist).
- **Windows SMTC** media controls: play, pause, and next or previous episode from the volume flyout,
  lock screen, and media keys, with title, artwork, and position shown in the Windows overlay.
- A **service status chip** in the title bar that shows the health of Aura's server, Cloud Sync, the
  Watch Party relay, every installed addon and the debrid providers you choose to monitor, with
  response times and a Check again button.
- A **signed auto updater** (minisign verified) that fetches a signed manifest from GitHub Releases and
  installs updates in place. When you skipped versions, the update popup also shows the notes for each
  of them.
- **On demand runtime binaries**: the mpv core, ffmpeg, ffprobe, and yt-dlp (trailer playback) are
  downloaded the first time they are needed (SHA-256 verified, stored in a per user directory that
  survives updates) instead of being bundled, which keeps the installer and every update small. A
  first run gate fetches the playback engine before playback starts.
- A **five step first run setup** (Welcome, Look, Playback, Addons and Tracking): sign in or import
  settings from another install, try the themes and Material style, pick audio and subtitle languages,
  HDR and skip behaviour, install recommended addons in one click, and connect AniList or Simkl. Every
  choice saves as you make it, and Settings > Backup & Restore can run setup again. Also a **minimize
  to tray on close** option, and automatic pause when the window is minimized (skipped while casting
  or while in a synced watch party, so those keep running).

## Design and ultrawide support

- **Native frameless chrome** with a custom glass title bar, a GPU accelerated spectral gradient sweep,
  and a transparent WebView2 that lets the Windows 11 Mica or Acrylic backdrop show through.
- A **glass morphism design system** with twelve built in themes (Mica, Haze, Midnight for OLED,
  Ember, Forest, Rose, Amethyst, Ocean, Solar, Crimson, and two high contrast themes in gold and
  azure), each with its own palette and glass layers.
- **Material style**: choose how menus, panels and controls look under Settings > Theme. Matte blurs
  what is behind it under a dark tint, while Clear stays see through and bends the light at its edges
  (it needs hardware acceleration and draws as Matte without it). A **Cursor glow** option lights the
  glass edge nearest the pointer and brightens page titles, with sliders for edge highlights, surface
  glow and glow size.
- **One floating glass rail** for navigation: Notifications at the top, then your profile and Watch
  Party, then the pages. In the Clear material a highlight slides between the rows as you move over
  them.
- **Your own accent colour** for any theme, from a colour picker, a hex code or suggested colours.
  Each theme remembers its own, it syncs to your other devices, and Aura warns you when a colour is
  hard to read on that theme.
- **Built for ultrawide**: above 2400px wide the 21:9 hero carousel grows taller (up to 760px rather
  than 600px) and catalog rows widen from eight columns to ten with larger gaps, while Continue
  Watching and the View all popups scale their column counts up on very wide displays and back down
  on standard 1080p and 1440p panels so nothing ever feels stretched or cramped.

## Power user and developer tools

- **F12 DevConsole**: a ring buffer log viewer aggregating Rust, React, and app logs, with level
  filters, search, and copy or download, plus a command prompt in development builds.
- A **performance overlay** for live playback diagnostics, fully **rebindable keyboard shortcuts**
  (including chords), **settings export and import**, manual **user data snapshots**, and a **storage
  report** with clearable caches.
- A **Performance Monitor** (Alt+~, anywhere in the app, including during playback) with live graphs
  of CPU, memory, GPU, video memory, decoding, network, buffer and I/O plus frame timing, with CPU and
  memory split into player and app, interface and helpers. It can be dragged and resized, and costs
  nothing while closed.
- **Watch history with no limit**, kept in a small compressed file on your computer rather than browser
  storage, with a Watch history row under Settings > Storage. An unreadable file is reported and
  retried, never shown as an empty history.
- **Opt in crash reporting** (Sentry) for uncaught errors and native crashes, disabled by default and
  asked for once on first launch.

---

## Building from source

Prerequisites:

- Rust (stable, edition 2021)
- Node.js with pnpm
- Windows 10 or 11 (the primary and only fully supported target)

The mpv core is not committed to the repo (it is over 100 MB). For development, drop the libmpv DLL
into `src-tauri/lib/`:

- `libmpv-2.dll` from <https://github.com/zhongfly/mpv-winbuild>

End user installs download `libmpv-2.dll` automatically on first run, so it is not shipped in the
installer. The optional `ffmpeg.exe` (skip detection, Live Subtitle Sync, cast transmux, and HLS
downloads), `ffprobe.exe` (Live Subtitle Sync and cast transmux), and `yt-dlp.exe` (trailers) are
likewise fetched on demand at runtime; for development you can drop them into `src-tauri/lib/` as
well, and the app will use those copies if present. Without them, the features that need them
degrade cleanly rather than failing.

Then:

```
pnpm install
pnpm tauri dev
```

Optional build time keys go in a `.env.local` file at the repo root (or in real environment
variables): `AURA_MDBLIST_KEY` (ratings), `AURA_PUBLICMETADB_KEY` (PublicMetaDB skip times) and
`AURA_TMDB_KEY` (Story Arcs). They are baked in at build time; a missing key simply leaves that
feature empty rather than failing the build.

Useful checks (the only correctness gates in this project):

```
pnpm exec tsc --noEmit             # type-check the frontend
cd src-tauri && cargo check        # check the Rust host
cd src-tauri && cargo test --lib   # Rust unit tests
```

### Streaming bridge (built in)

Aura runs a small loopback server on `127.0.0.1:11471`. It forwards plain HTTP stream byte ranges,
resizes and caches posters on device, and hosts the page that a browser sign in redirects back to. It
is in process (part of the main executable, nothing to install or run separately). HTTPS streams and
HLS manifests bypass it entirely and go straight to the player. If the port is already in use, the
server disables itself gracefully (a warning is logged to the F12 DevConsole): HTTPS and HLS playback
is unaffected, and browser sign in falls back to signing in inside Aura.

## License

This project uses split licensing.

- **Code** is licensed under the **GNU Affero General Public License, version 3 or any later version
  (AGPL-3.0-or-later)**, see [`LICENSE`](LICENSE) for the full text. In short: you may redistribute
  and modify the code, but any network deployed modification (or distributed binary) must publish its
  source under the same license.

- **Branding** (the Aura name, the Aura "A" logo in `src/AuraLogo.tsx`, `src/brand/auraMark.ts` and `src-tauri/icons/*`, and
  any associated wordmark or logotype) is licensed separately under **Creative Commons
  Attribution-NonCommercial 4.0 International (CC-BY-NC-4.0)**, see [`LICENSE-ASSETS`](LICENSE-ASSETS)
  for the full text and the exact list of covered paths. Forks intending to ship a commercial product
  must replace these branding assets with their own.

## Contact

For licensing questions, security reports, or anything else relating to this project:

- **Electronic mail:** [contact@animasec.dev](mailto:contact@animasec.dev)
- **Postal mail:** *intentionally omitted*
