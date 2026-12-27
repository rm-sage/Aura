---
paths:
  - "src/**/*.{ts,tsx}"
  - "src/**/*.css"
  - "tailwind.config.ts"
---

# Frontend app rules

> Moved verbatim out of the root CLAUDE.md (2026-12-14); the root keeps one line of each.

### Library normalization at the loadLibrary boundary

Earlier Aura builds wrote per-episode library entries (e.g. `_id: "tt0903747:1:5"`). Stremio's
official client keys library records at the SERIES root with `state.video_id` storing the episode.
`src/libraryNormalize.ts` collapses every per-episode row into one canonical series-rooted entry at
`App.loadLibrary` so Library, Calendar, and Continue Watching all read clean data; none of them
repeat the dedup logic. New writes use `target.series_id` from `targetForPlay`; legacy data is fixed
up by the normalizer. Library state is shared through `LibraryContext`.

### Continue Watching shape

`ActiveScrobbleTarget` carries both `id` (stream-fetch target: episode id for series) and `series_id`
(library record key: series root for series, equal to `id` for movies). `libraryWriteProgress`
writes `_id = series_id ?? id` and stamps `state.video_id = id` when they differ.
`libraryClearProgress` is Stremio's "Rewind": only zeroes `state.timeOffset`, preserving `video_id`
and everything else. Two entry points, one path (`aura:cw-clear` in App.tsx): the CW card's X / "Remove
from Continue Watching", and "Reset Progress" in the card menu of any title with `timeOffset > 0`, which
asks first (`askConfirm`, Cancel focused) with copy that must match what `libraryClearProgress` keeps.
The write is built from a FRESH `library_get` of the title's raw records, never the (up to 5 min old)
snapshot; a title with no record left (removed on another device) is dropped locally and nothing is
written, and a failed or empty read writes nothing and rolls back like a failed write.

### Continue Watching: caught up with a long wait

A caught-up series stays in CW while it waits for its next episode, unless that episode is more than
four weeks off (`CW_LONG_WAIT_MS`, CinemaRows.tsx; user's call 2026-12-20, prompted by a finished
season whose next season was announced months out). Home's sweep (HomeView.tsx, after the
`continueWatching` memo) then calls `markAutoBumped`, so the series stays out until the user plays or
marks something in it; it does NOT come back by itself when the episode airs (also the user's call).
`cwWaitsLong` makes the CW card's own pick (`resolveCwProgress`, then the cloud `next_aired` fallback),
on the card's OWN list, so it parks exactly the cards that would show only a countdown. Never the
richest list: another addon's numbering or id shape (`kitsu:50023:6` read as season 50023) makes every
episode read as before the resume pointer. The card and the sweep share ONE walk, `resolveCwDetail`
(stored type, then the alternate), which records each answer in `cwResolved` (cap 300, a list 4 h, no
list 1 h, tied to the addon list it was walked with); `peekCwDetail` reads that record first, else the
meta cache the same way (`peekMetaDetailFallback`), and answers `undefined` when only a walk can tell.
The sweep then walks those itself, CW_SWEEP_RESOLVES (3) in flight and never while the window is hidden
(`isWindowHidden`, never `document.hidden` alone: minimized and the unparked tray go unreported),
because the row mounts only its first cards: a series further down never got a card to load its list.
It walks one series at most once an hour per addon list (`cwSweepWalkedAt`, pruned to the current CW ids): the record is
capped below the uncapped CW list and a no-list answer lives 90 s in the meta cache, so without it an
evicted series read unknown again and the walks never settled.
`cwWaitsLong` answers false with no list, no date, an aired episode, or a next-up that is the episode
the user is partway through (a placeholder date or an episode out earlier than the available-early
check knows must not hide what they are watching): `resolveCwProgress`'s `resuming` flag, never an id
compare (that branch maps a resume id of another shape onto the list's own episode), and a real start
only, an offset of at least 5 s (`CW_STARTED_MIN_OFFSET_S`): Stremio advances the pointer to the next
episode with a time offset of 1 (0.001 s once normalized), which is the finished-season case itself. A clear the user
made (play, mark, or a tombstone synced from another device, `autoBumpClearedAt`) holds until the
library row's `mtime` is newer than it: the row is written only 120 s into a play, and re-deciding from
the unchanged row re-parked a show the user had just started and, stamped later, beat the clear in the
cross-device merge (review 2026-12-20). The park is dated with that row `mtime` (`markAutoBumped(id, at)`),
never now, so any later clear wins the newest-wins merge on every device, whichever decided first.
Nothing is decided while a video plays (`html.playing-video`; Home stays mounted under the player and a
mid-session flush is not where the user ends up), a hand-set "in progress" on the series or any listed
episode is never parked, and nothing is decided while the library on hand arrived under another
account scope than the auto-bumped set's (`autoBumpedScopeGen`, taken into a ref by an effect keyed on the
library array, never a useMemo that does not read it, which the React Compiler trial computes once: an
account switch swaps the set first and clears the library after an await, and a park then would write
one account's rows into the other's synced set). The sweep runs off store subscriptions (meta cache,
release signals, available early, `subscribeCwResolved`, window visibility), never React state, at most once per
1.5 s. The `continueWatching` memo READS its store version in the callback (`manualVersion < 0 ? [] : library`):
under the React Compiler trial a deps-only version is dropped, and a park would stay on screen.
Never mark the series root "watched" for this: that mark writes `aura_watched` to the Stremio library,
and `recheckSeriesWatchedFlag` would undo it on the next Detail visit.

### Detail page exit fade

`closeDetail` (App.tsx) is the ONLY place `selectedMeta` goes null. It stashes the leaving meta in
`detailExit` and bumps `detailGenRef`, so the same DetailView instance stays mounted, inert and
`closing`, for `DETAIL_EXIT_MS` (220 ms, DetailView.tsx) while it fades over the page beneath.
DetailView is keyed `${media_type}:${id}:${gen}`: the gen keeps the key steady through the fade and
gives any reopen a fresh instance. Play still drops the overlay instantly through the
`!isPlayerActive` gate. Do not use the View Transitions API for this (its snapshot layer swallows
input and freezes Liquid lenses).

## Tailwind theme-scale gotchas (silent no-op classes)

`tailwind.config.ts` REPLACES the `maxWidth` scale and EXTENDS `opacity`. Two classes of utility
silently emit NO CSS (the JIT skips unrecognized scale values without warning), and both have bitten
the UI:

1. **maxWidth**: only `none` / `full` / `screen` survive. Every NAMED token (`max-w-md`, `max-w-6xl`,
   `max-w-prose`, `max-w-screen-*`, fractions, ...) emits nothing, so the element gets no cap and
   stretches to its parent. Arbitrary values (`max-w-[42rem]`, `max-w-[65ch]`, `max-w-[1800px]`) DO
   emit. For the main scrollable pages use the shared inline cap:
   `style={{ maxWidth: PAGE_CONTENT_MAX_W }}` from `src/pageLayout.ts` (Library, Queue, Discover,
   Catalog, Search all route through it so the centered column can never drift again; Library's
   row-windowing column math reads the same constant). For one-offs (modals, prose) use an arbitrary
   value.
2. **opacity**: the default scale is 5-point steps (`/5 /10 /15 ... /95 /100`). Any off-scale bare
   modifier (`/8`, `/12`, `/6`, `/97`, ...) emits nothing: `bg-white/8` renders no fill and
   `border border-white/8` falls back to the preflight gray-200 hairline instead of subtle white.
   The fix is to register every off-scale value the app uses under `theme.extend.opacity`. The
   current registered extras are `2 3 4 6 8 12 14 16 18 72 82 92 93 96 97 98`. When you introduce a
   new off-scale opacity, ADD it there (or use an arbitrary `/[0.07]`), then rebuild and confirm it
   emitted by grepping `dist/assets/index-*.css`.

## Performance and memory (build every feature memory-conscious)

RAM discipline is a standing requirement: Aura is a long-running WebView2 + libmpv app and memory
creep degrades the experience. When adding ANY feature:

- **Bound every cache.** A module-level `Map` / object cache needs a size cap AND eviction or TTL
  (mirror `metaCache.ts`). Never ship a "never cleared" Map. Persisted blobs (localStorage) need a
  cap too.
- **Images are the top consumer.** Pass server-resize width hints (like `landscapeArt`'s `w=640`)
  instead of pulling full-size masters into small tiles; keep offscreen images unmounted (the
  `ImageLoader` IntersectionObserver pattern); virtualize / cap visible card counts
  (`useRowWindow.ts`).
- **Tear down idle native resources.** Do not keep a second resident libmpv (the thumb extractor is
  on-demand create + idle teardown). Fetch runtime binaries on demand (`runtime_deps.rs`).
- **Always clean up.** `addEventListener` / `setInterval` in an effect must return a cleanup;
  `useSyncExternalStore` subscribers must unsubscribe. And never add `get_property` polling during
  MPV state transitions (landmines).
- **The playhead is not React state.** mpv's `time-pos` (~30 Hz) lives in `src/playbackClock.tsx`
  (`setPlaybackTime` is written only by `usePlayback`). A component that draws it calls
  `usePlaybackTime()` (a small one, like SkipController) or wraps just that piece in `<PlaybackTimeView>`; per-tick logic
  in App is a `usePlaybackClock(fn, deps)` subscription, and a callback reads `getPlaybackTime()`.
  Never pass the position down from App as a prop or keep it in App state: that re-renders App and
  everything under it on every tick.
- **Tune buffers consciously.** The demuxer read-ahead and any in-memory stream buffer have deliberate
  caps (see the engine init options); surface the UX tradeoff when changing them.
