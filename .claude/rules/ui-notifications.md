---
paths:
  - "src/Notifications*.tsx"
  - "src/notifFuse.ts"
  - "src/app/NotificationsBridge.tsx"
  - "src/styles/glass-notify.css"
---

# Notifications: side sheet and arrival bubble

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## Notifications (`NotificationsBell.tsx`, `NotificationsPanel.tsx`, `styles/glass-notify.css`, round 10)

Redesigned for the rail placement (round 10): both surfaces GROW OUT of the rail's Notifications row,
portalled through `RailPopup`, left edge at rail right + 10. Round 12 moved the row to the rail's very
top, so both now sit with their TOP FLUSH with the rail's top (`railPopupTop(anchor)`: `railTop`,
unrounded so a half-pixel rail edge does not miss by one, never above `CHROME_TOP_PX`) and grow
DOWNWARD: `transform-origin` on the rail's edge level with the row's TOP, measured from the popup's
top (`railOrigin(anchor, top)`; 1600 x 900: `-10px 11.5px`). Round 12 review: from the row's middle
(`33.5px`) the 72 px bubble grew about as far up as down; from the row's top it grows 9 px up and 48
px down. The light bridge stays at the row's middle (`rowMidY`).

- SIDE SHEET (`NotificationsPanel`): plain `.aura-float-glass` (Liquid menu tier with the idle rim and
  the cursor light, `data-glass-light="panel"`; Frosted in Matte), 372 px wide, 20 px corners,
  z 10045. DOCKED: top flush with the rail's top, its height the rail's (`sheetHeight(anchor, top)`):
  1600 x 900 103.5..832.5, 900 x 600 59.5..576.5. A content-driven height missed the rail's ends by 12
  to 25 px (read as a mistake). Grown from the top row, the spring's overshoot runs DOWN past the rail's
  bottom for about 100 ms (sampled up to about 846 at 1600 x 900, 13.5 px, inside the window), never up
  into the title bar. Kept (round 12 review): it is `--lg-springy`'s own overshoot (about 3% of the
  0.36 to 1 travel), the same the bottom-anchored sheet showed upward in rounds 10 and 11; removing it
  means a different curve for the sheet.
  A short list leaves glass below; the empty state centres. Header: title, a mono
  "N new" chip (`--ln-accent-mark-text` on a mark 0.16 wash), Refresh and "Clear all" as small
  `.aura-glass-flat` pills. Body: day groups (Today, Yesterday, This week, Earlier; mono 10 px caps),
  items as CONTENT rows (`.aura-notif-item`, never glass) under the shared Liquid hover droplet
  (`useListDroplet(".aura-notif-item")`, `.aura-notif-hl` inset 6 px; Frosted rows a white 0.06 fill),
  hairlines between rows hidden next to a hovered one. A row: an accent-mark unread dot in the left
  gutter, a 34 x 51 poster thumb with the card bezel (`.aura-card-bezel`, rim-only light) or the kind's
  icon on a toned tile, the title, a mono relative time, a 2-line second line (the subtitle, else
  `notifDetail`, so a poster row is never a lone title over empty space), the inline actions
  (Reconnect, Turn on Send HDR); the dismiss X replaces the time on hover or keyboard focus
  (`:focus-visible`, so a row the sheet focused for a pointer user keeps its time). Small grey text:
  time white 0.56; Frosted lifts time to 0.62 and the second line to 0.66 (over bright page blocks
  the Liquid values measured 3.1:1 / 4.1:1 there). Scrolled, the list fades out under the header over
  12 px (`data-scrolled` mask, set only when the state flips). Day groups re-run on the 30 s tick, so
  they roll over at midnight.
- Unread in the sheet: opening is still a global mark-read (the badge clears at once), so the bell
  snapshots the ids that were unread at open (`newIds`) and the sheet marks those.
- Copy: the scanner writes `title` = the name and `subtitle` = "Now available" (release) or the SxxEyy
  label (episode, else "New episode"), no dash. `notifTitle` / `notifDetail` split a LEGACY combined
  title (a release / episode with no subtitle) on its em-dash separator at render time (sheet row,
  bubble, the bell's live region).
- Posters: the scanner stamps `data.poster` on release / episode notifications; older entries look up
  `data.metaId` in the library (a Map built only while a surface is up). Only http(s) urls of at most
  2048 chars (`safeNotifPoster`, NotificationsContext.tsx, applied at WRITE time too, so nothing else
  reaches the persisted, cloud-synced list), through `shrinkPoster(url, 96)`.
- Motion: `usePopPresence` (inline-style flip, so no pop-in race; a reopen mid-close reverses).
  Collapsed: the bubble `translateX(-8px) scale(0.42, 0.2)`, the sheet `scale(0.6, 0.36)` with no
  offset (at 0.42 x 0.2 its text was squashed 1.7x sideways mid-grow and the card overlapped the rail);
  open `transform 460ms var(--lg-springy)` + a 150 ms fade, close 200 ms accelerate. Each surface's
  content fades in about 100 ms after its shape (`.aura-notif-fadein` on the sheet's header and list).
  Reduced motion: fades only. Both surfaces carry `data-lg-pop` (liquidGlass holds the lens until the
  pop settles).
- Keyboard and focus: the sheet focuses itself on open (or the landed item) and wraps Tab inside
  itself (Tab from the last tabbable goes to the first, Shift+Tab from the first or the sheet to the
  last); arrows / Home / End move between items, Enter / Space act, Delete dismisses (never an `update`), focus lands on the next row
  after a dismiss; Escape (window capture, stopped) closes and returns focus to the row; the search
  chord (Ctrl+F) closes it and is NOT stopped (the closed sheet is click-through before searchHotkey's
  bubble listener looks for the box it may cover); outside mousedown closes except on the row, the
  sheet or `[data-aura-context-menu]`. The landing re-arms on every close, so a reopen during the close
  transition (same instance) still focuses the sheet or the bubble's item.
- Toasts: while the sheet is mounted `.aura-app-toast-host` lifts to z 10050
  (`:root:has(.aura-notif-sheet)`, glass-notify.css): the sheet's own actions raise app toasts, and at
  900 x 600 the toast lane (56..96) lay under the sheet.
- THE CHAIN (2026-12-05; the user: the row's shimmer and the bubble's fuse must "read as one
  continuous, chained animation"): ONE light runs from the Notifications row into the bubble, timed
  from the arrival. 0 to 440 ms the row's SHIMMER crosses the row, speeding up (`aura-notif-sweep`,
  cubic-bezier(0.45, 0, 0.8, 0.6)), a crisp white-hot core on a wide faint halo that tapers off
  BEHIND it, and runs out at the rail's edge; 380 to 900 ms a SPARK lights there (the bridge's
  `::before`, an 8 px radial point: flares, settles to a faint point); 420 to 560 ms the BEAM draws
  across the 10 px gap, accelerating (a 1 px core with a soft halo, keyframes, not a transition);
  at 560 ms (`RIM_LAND_MS`) it lands on the middle of the bubble's left edge and the FUSE ignites
  there with a flash. Every new content (an arrival, a merge, a showing after a hold) replays the
  whole chain: the shimmer restarts (its animation name alternates, `.is-b`) and `RailBridge` is
  keyed by the bubble's `mergeKey`. No end post on the bubble's side any more: with the bubble
  centred the old 1 px post and the old stem (below) read as a stray vertical line; the star is the
  landing. Reduced motion: no shimmer, a static beam and spark, no star. Hidden on High Contrast.
- LIGHT BRIDGE (`RailBridge`, the ARRIVAL BUBBLE only: the side sheet's bridge was dropped in round 17,
  user's call): a 12 px wide element over the 10 px gap at the row's middle holding the spark and
  the beam above. Closing, it fades first. Nothing else in the gap: a full-height seam (haze, scan
  lines, long edge lines) was tried and dropped as clutter (user's call, 2026-11-22). Too small to
  band.
- ARRIVAL BUBBLE (`ArrivalBubble`): when a popup arrives with the sheet closed, a 304 px menu-tier
  card (16 px corners, z 31: over the Home search focus dim z 30, under the detail page z 60) grows out
  of the row to the right, CENTRED on the row (2026-12-05, the user: the beam must hit "the exact
  vertical center of the left side"): `top = rowMidY - height / 2` from its measured border-box
  height (`useRimBox` `oh`, applied before paint), never above `CHROME_TOP_PX`; growing out of the
  rail's edge at the row's middle. NOT `overflow: hidden` since 2026-12-05 (the fuse's halo and stars
  bleed past the edge; the glass layers are backgrounds, cut by the radius anyway). On a narrow window
  (900 px) it
  overlaps the left part of the Home search box for its 5 s hold (the box's right part stays
  clickable; focusing it raises the dim, which retracts the bubble): poster thumb, title, one
  detail line (`notifDetail`: the subtitle, else the kind), a dismiss X. Holds 5 s (10 s until round 17), PAUSED while
  hovered OR keyboard-focused (`:focus-visible` on the focus event; a mouse press focuses a button
  too, and a press with no click held it with the fuse paused), tracked separately so a blur under the pointer does not start the retract;
  a blur from the WINDOW losing focus (Alt+Tab: no `relatedTarget`, `document.hasFocus()` false) keeps
  the focus hold, as a resting pointer keeps its hover. Letting go RESUMES with the time it had
  left (never less than `BUBBLE_RESUME_MIN_MS`, 1.5 s); a merge restarts the full 5 s. Then it
  retracts into the row and clears the popup (only if it
  still shows what it retracted: an arrival merging in during the retract reverses it, never lost). Clicking
  opens the sheet AT that item (scrolled to the middle, focused, one accent wash fades over 1.6 s).
  Escape with focus in it, or its X, retracts it and hands focus to the row first (an unmounting
  bubble dropped it on `<body>`); so does a popup cleared under it from outside (`dismissNotification`,
  a layout cleanup on unmount). While the sheet is open no bubble shows and every pending one is
  dropped (`dismissPopup({ pending: true })`). While the Home search focus dim is up
  (`data-aura-search-dim="on"`, change signal `aura:search-dim`, SearchBar.tsx; `useSearchDim` also reads the attribute synchronously at render, so a popup arriving
  under the dim never shows a first frame) the bubble waits
  retracted (`suspended`) and grows, with a fresh hold and the chain, when it clears.
  Screen readers: the bubble is a plain `role="group"`; the arrival is written into ONE persistent
  `sr-only` live region the bell always renders (a status region inserted already filled is not
  read), on every arrival or merge, when the bubble shows (not while it waits).
- HOLD RIM, the bubble's timer, a lit FUSE (2026-12-04, reworked 2026-12-05; the user: a timer that
  runs round the top and bottom "until it meets at the right edge just before the popup disappears",
  then "reads like a lit fuse", a star-like twinkling tip, an unclipped glow, symmetric arms).
  Geometry and curves are pure in `src/notifFuse.ts` (node-checked); the svg is `.aura-notif-rim`
  (glass-notify.css "The hold rim"), absolute over the padding box, overflow visible.
  - ARMS: two MIRRORED arms (`armPath`) from the LEFT EDGE'S MIDDLE (`h / 2`, exactly where the beam
    lands now the bubble is centred) round the top and the bottom to the right edge's middle, the
    same length, in step; the bottom STAR is the top one drawn mirrored (`matrix(1 0 0 -1 0 h)`), so
    the two can never drift. No stem. (The arms once started at the row's middle, a few px above the
    bubble's: the bottom arm was longer and ran ahead, "lopsided". Later a stem bridged the gap and
    read as a stray vertical line. Keep the bubble centred and the arms on the middle.)
  - THREE LAYERS (the user: "a crisp, high-intensity inner core with a wider, low-opacity outer
    halo"): the CORE, under an SVG `clipPath` to the padding box's rounded rect, the dim lit trail
    (both arms in ONE group at 0.36, so any overlap merges instead of doubling) and the fuse's taper
    (`RIM_FUSE_PX`, eleven stacked dashes 84 px down to 4 px, 11% each, two hot steps, a white
    point); the HALO, a 5 px blurred stroke on the last 40 px (`RIM_HALO_PX`), unclipped and faint
    (0.2 plus a little twinkle and surge) so text and the X stay clean; the STAR on each tip (white
    core, radial bloom, a thin four-point glint, its arms EQUAL, 7.5 px each way: the horizontal one
    was 11 and, lying along the top and bottom edges, read as a streak across the border; the user,
    2026-12-05: "a crisp, concentrated star"). The core is ONE DEVICE PIXEL (`rimStrokePx`,
    max(1, floor(dpr)) / dpr CSS px; re-read on a scale change) on the first device pixel inside the
    border: the paths run ON the padding box's outline two device pixels wide (`--nb-rim-w`) and the
    clipPath cuts the outer half exactly, antialiased once on the arcs (a stroke inset half its width
    antialiased the arcs twice and dimmed every corner: 0.57 of the straight edge at 100% against 0.75
    centred, headless Edge 304 x 72 / 16 px). The hairline rule ("The rim is a hairline": raise the
    alpha, never the width). Paths from `rimPaths`, re-read only when the LAYOUT size changes
    (`useRimBox`, a ResizeObserver, applied with `flushSync` so paths and the centred top change in
    the same frame as the layout).
  - ONE DRIVER, ONE CLOCK (`createRimDriver`, one per bubble): about 30 writes a second
    (`RIM_STEP_MS` 33, frame-gated like glassGlint's `SCROLL_STEP_MS`, minus `RIM_STEP_SLACK_MS`;
    rAF stops while the document is hidden) of `--nb-rim` (reach = `fuseEase` of the burn's time:
    catches slowly, burns fastest mid-run, eases into the meeting point, always 0 to exactly 1),
    `--nb-sx` / `--nb-sy` (`armPoint`, the top tip), `--nb-surge` (`fuseSurge`: rounding a corner,
    the last 14%, and the landing flash), `--nb-ignite` (0 until the chain lands, then a 180 ms
    ignition) and the twinkle `--nb-tw` / `--nb-fl` (`starTwinkle`: a 1.5 s pulse plus a 530 ms
    shimmer that never line up; the glint only round the pulse's peak). All the CSS reads those, so
    there is no CSS animation loop. The twinkle holds still while the page scrolls
    (`data-aura-scrolling`); the burn does not (it is a timer).
  - THE MEETING (2026-12-05; the user: the tips should "converge cleanly with a brief, subtle merge
    flare before smoothly fading out as the toast finishes its cycle"). Every burn ends `RIM_MEET_MS`
    (280) before the hold's timeout, the two tips (one mirrored star) on the right edge's middle. The
    driver then sets `data-met` (cleared by a new burn, a merge's reset): the stars and the halo give
    way (160 ms) to ONE flare there (`.aura-notif-meet`, a bloom, a compact glint, 7 by 8 px, and a
    white core; a 420 ms CSS animation, once per meeting: up to about 0.9 at 120 ms, settling to a
    faint 0.4 glow), and the retract fades the whole rim with the bubble (the rim's fade out is 240 ms
    now, was 120). Met only at the end of a RUNNING burn: a hover in those last 280 ms brings the
    stars back at the meeting point (twinkling), and the resumed hold (at least 1.5 s, from u = 1)
    meets again at its own end, replaying the flare just before the retract.
    None under reduced motion; nothing on High Contrast (no rim). Static preview checked (scratchpad
    `meet.html`); not yet watched in the app.
  - HOLD SYNC: the HOLD EFFECT runs the driver with the timeout's own duration. A FULL hold (first
    showing, after a merge, after any suspension) burns from empty over 5 s (to the meeting, 280 ms
    early), unlit and at zero for the first `RIM_LAND_MS` (560). Pointer or keyboard focus PAUSES only the burn (`driver.pause()`,
    written exactly; the star keeps twinkling, "do NOT freeze the star-like pulse"); letting go
    RESUMES from that exact point over the WALL TIME the hold had left (`driver.remaining()`,
    taken at the pause; a pause before the landing keeps the rest of the lead too), never under
    `BUBBLE_RESUME_MIN_MS` (then a little slower, so the tips still meet as the retract starts).
    The old fixed 3 s grace and its slide are gone (the user: never reset to a full timer). The
    IGNITION has its own clock (`landAt`, when the chain lands): a pause never delays it, so a
    bubble that shows under the pointer, or is hovered before the beam lands, still lights as the
    beam arrives (`driver.pause(RIM_LAND_MS)` schedules the landing when none is). A hold that
    never ran since its showing or merge is a full one on release. A merge ARMS the landing at
    once (`driver.arm`: now + `RIM_LAND_MS`, in step with the replayed chain; null while the
    bubble is collapsed, so it lands when it grows), FADES the lit fuse, halo and stars
    (`data-resetting`, 150 ms), then `driver.reset()` and the burn starts from empty; under the
    pointer it ignites with the chain and burns nothing until the pointer leaves, then a full,
    already lit hold. Leaving or a suspension (`driver.idle()`) forgets the landing, so the next
    showing replays it. The merge effect is declared BEFORE the hold effect so a merge's hold sees
    `wasHeld` cleared. The driver is disposed on unmount and never restarts its loop after.
  - COST: each write restyles the svg (about 30 small paths and two stars) and repaints the bubble's
    layer, so for the 5 s hold (and while hovered) the page's backdrop passes redraw at 30 Hz. The
    halo's blur is one small filter. Not yet measured in the harness.
  - Reduced motion: no taper, halo or star; the arms advance in 1 s steps (`RIM_STEP_REDUCED_MS`),
    each step showing the value at its END (so they close during the final second), no landing
    wait, no merge fade; a pause writes nothing (the stepped value stays). `aria-hidden`; no
    live-region change. Both materials (the strokes sit on the menu-tier face).
  - High Contrast (`contrast`, `contrast-azure`): NO rim, like the bridge (`display: none`). Drawn
    it doubled the forced 0.35 white border. The driver does not tick while the svg is not
    rendered (`getClientRects()` read when a run or pause starts, never per frame); the timer
    runs on. A theme switch INTO High Contrast mid-hold leaves the loop running until the next
    pause or run (a restyle of a hidden svg, no paint); out of it, the rim shows from the next one.
- THE GATE: A BUBBLE SHOWS WHERE THE RAIL IS VISIBLE (2026-12-04, widened 2026-12-05; the user first:
  "Fix the notifications hidden windows bug, and gate pop-ups from appearing until the home page is
  visible", then: "They don't need to wait on the home page; any page where the menu bar is visible
  is fine, it should just wait to display until then (e.g. during playback/looking at an item's
  detail page)"). An episode found with Aura in the tray or minimized played its bubble there and
  retracted unseen. `NotificationsContext`
  `setPopupHold(hold)`, fed by `NotificationsBridge` (`src/app/NotificationsBridge.tsx`, one effect): `"window"` while the
  window is hidden (`useWindowHidden`, read in the memoized bridge so App does not re-render on it),
  else `"page"` while the rail is not visible (a Detail page open: it covers the rail; the player:
  the rail is hidden; onboarding, the landing screen, the login modal (`showLogin`), the boot
  splash), else `"none"`: Home, Library, Settings and every other page show it. Two more holds live on the bell side: the Home search dim (above) and ANY open
  `aria-modal="true"` dialog outside the notifications surfaces (`useModalOpen`: a row's or Continue
  Watching's View all, a confirm dialog, the update popup; one MutationObserver on `<body>`,
  childList + the `aria-modal` attribute only, its check coalesced to one query a frame, connected
  only while a bubble exists and no other hold is up). A new dialog over a page needs nothing more than
  `aria-modal="true"` (since the bubble shows on every page, the Calendar day overlay, the Live TV
  playlist form and Multiview channel picker, and SourcePopup while not minimized carry it). Both wait without dropping (like `"window"`). The entry reaches the list and
  the badge at once on every page; only the bubble waits.
  - A bubble that is not shown (growing in, retracting, or waiting under any hold) is `inert`, so
    its two buttons leave the Tab order and its group the accessibility tree; when a hold starts
    with focus inside it, a LAYOUT effect hands focus to the rail row first (a passive effect runs
    after the inert commit, when the browser has already dropped focus on `<body>`).
  - While held, arrivals QUEUE and merge: the newest is the candidate, their count adds up, and a
    coalesce timer already armed moves into the queue. When the hold ends the queue arms through
    the live path's wait (`livePopupWait`: the 150 ms coalesce or the rest of the 5 s boot grace, so
    a bubble queued at startup shows once the rail is visible AND the grace is over), or, when a
    bubble is already up waiting, merges into it in the same render (it grows once, with the
    newest item and the whole count). Anything read or removed during the hold (another device, a
    cloud rehydrate) is dropped first (`unreadIdsRef`, which `addNotification` also fills at once).
  - A bubble ON SCREEN when a hold starts retracts and waits (`suspended`), then grows with a fresh
    hold when the hold ends. Under a `"page"` hold (`dropIfSeen`) one already SEEN, shown
    for `BUBBLE_SEEN_MS` (1.5 s) since its content last changed, retracts for good instead (the
    badge still counts it): opening a Detail page or playing and coming back never replays it. Under `"window"` it
    always waits (it was not seen; it shows on return). Its rail anchor is measured only while it
    shows (the rail is `hidden` in playback, and a rect read there was all zeros).
  - Opening the sheet on any page still drops the queue (`dismissPopup({ pending: true })`).
- MERGE, never stack: `NotificationsContext` counts the DISTINCT arrivals (by id) behind the current
  popup (`popupCount`: a coalesced batch, a held backlog, an arrival while the bubble is up; the
  same id added again updates the bubble without raising the count). The bubble's merge key is the
  id, the count AND the wording (`popupContentKey`, NotificationsBell.tsx; the row's arrival and the
  live region use it too), so a same-id re-word (a scrobble alert re-raised under its fixed id) is a
  merge like any other and is announced; an id + count key threw one landing during the retract away.
  The bubble shows the latest item, a mono "N new" chip, restarts its hold, revives if retracting and plays
  AppToast's `playRepeat` (exported) for the bump. `dismissPopup()` (the retract's end) clears ONLY
  the popup on screen: an arrival pending behind it (the 150 ms coalesce timer, the boot grace, the
  hold's queue) and its count survive, so one landing in the retract's last 150 ms still shows.
- The row: on each arrival (a new popup id, count or wording) ONE light shimmer crosses it (`::after`,
  the first link of THE CHAIN above: a crisp core on a faint halo tapering behind it, 84% to 25% of a
  300% background in 440 ms, speeding up; every new content restarts it; none under reduced motion) and the badge pops (WAAPI scale on the
  bouncy spring, skipped while its mount pop runs and under reduced motion). While a dismissable item
  is unread the row keeps a STATIC accent 0.04 wash (`.aura-notif-unread`). The round 9 breathing wash,
  the 5 s bell ring and badge bounce, the icon double-pop and the old bubble breathe are gone (and out
  of the scrolling / idle / reduced-motion lists).
- Accent: only through the mark tokens (`--ln-accent-mark` for the dot, badge, sweep, washes and
  bridge tint; `--ln-accent-mark-text` for the chip and the notice icon; the badge text
  `--ln-accent-mark-ink-rgb`), so a dark custom accent still reads. Measured with #22d3a6 and
  #1a2050 (dot `oklch(0.66 ...)`, badge visible).
