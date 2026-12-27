---
paths:
  - "src/views/DetailView.tsx"
  - "src/DetailHud.tsx"
  - "src/DetailFacts.tsx"
  - "src/StreamSearchReport.tsx"
  - "src/streamReport.ts"
  - "src/EpisodePanel.tsx"
  - "src/AnilistDetailBlock.tsx"
  - "src/ScorePicker.tsx"
  - "src/ListAddMenu.tsx"
  - "src/FixMatchMenu.tsx"
  - "src/FreshnessRing.tsx"
  - "src/AnimeExtrasOverlay.tsx"
  - "src/PersonGrid.tsx"
  - "src/ArcGrid.tsx"
  - "src/HeroBackdropPicker.tsx"
  - "src/styles/glass-detail.css"
  - "src/styles/glass-anilist.css"
  - "src/styles/glass-anilist-fixmatch.css"
  - "src/styles/freshness-ring.css"
  - "src/listFreshness.ts"
  - "src/simklStore.ts"
---

# The Detail page

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## The Detail page (`styles/glass-detail.css`, round 11)

- PANELS: the info panel (`#aura-hud-panel`, DetailHud) and the episodes / streams panel (UnifiedPanel)
  are plain `.aura-float-glass.aura-detail-panel` (the notifications sheet recipe: Liquid menu tier,
  Frosted in Matte), 20 px corners, `data-liquid="off"` (both are over MAX_AREA and must match
  each other), `data-glass-light="panel"`. The old `.aura-hud-surface` 0.80 baked face is gone (and its
  App.css rules, with `.aura-hud-tab`). The HUD scrolls in an INNER `.aura-detail-scroll` (a mask on the
  glass itself would fade its face) with the sheet's 12 px `data-scrolled` fade. Dim text inside either
  panel is floored in TWO tiers by `:where` rules (so hover utilities still win): `text-white/30` to
  `/40` at white 0.56, `/45` and `/50` at 0.64 (one 0.58 value, the first build, flattened meta, tags
  and ranges into one grey). Measured with the single 0.58 floor: every text in both panels and the tab
  bar at 4.5:1 or more over a white and a bright busy poster, both materials (lowest 4.65); 0.56 stays
  above the notifications sheet's 0.55 floor. The scroll cost of the menu tone step on these panels
  measured nil (headed GPU, 40 streams and 120 episodes: mean 4.6 to 5.8 ms, p95 8.4 ms with or without
  it), so `--lg-menu-tone-step` stays.
- HUD TAB BAR: ONE `.aura-float-glass.aura-glass-control.aura-hud-tabbar` (`data-glass-light="control"`,
  `data-liquid="off"`) with transparent `.aura-hud-tabbtn` buttons (11 px mono caps, white 0.76, tight
  shadow; selected: Frosted the mark text, Liquid accent 34% into white) and ONE `.aura-hud-tabpill`
  (`data-glass-light="rim"`, the `.aura-rail-pill` recipe with `var(--lg-rim-layer)` first). It replaced
  up to seven per-tab control pills (seven backdrop passes, seven lenses). The pill is measured from the
  selected tab (`offsetLeft` / `offsetWidth`, `top` / `height` inline) and moved with `animateSpan("x")`;
  the first placement, a ResizeObserver re-layout and a change of line SNAP; `cancelSpan` on unmount.
  The bar WRAPS in a narrow column (seven anime tabs need about 630 px, the column is about 420 at 900 x
  600), never a hidden horizontal scroll. In Liquid it takes the A face at a 0.58 tint
  (`--lg-ctl-tint-top/-bottom` on the element; CSS face only, since the lens bakes the :root tokens): at
  the rail's 0.30 its labels measured 2.6 to 3.0:1 over a white poster. Never lifts on hover.
- ROWS: episode rows (`.aura-ep-row` in `.aura-ep-item` wrappers) and stream rows (`.aura-stream-row`)
  are CONTENT rows: no card, border or hover glow (the rotating `.hover-glow` is deleted), one Liquid
  droplet per list (`useListDroplet`, `.aura-glass-hl.aura-detail-hl` with inline left / right = the
  list's side padding), Frosted a white 0.06 hover fill, a white 0.06 hairline in the gap between rows
  hidden next to a hovered / focused / selected one (no `:has`). Episode lists over 120 rows are
  windowed (`src/EpisodeList.tsx`), shorter ones mount every row, and rows must keep one height.
  Lists are `relative flex flex-col gap-*` (not `space-y`: the droplet is the first child). Selected
  (the active episode, the party's stream pick) = the rail pill face (Liquid white 0.075 + rim layer,
  idle 0.30 / 0.04 / 0.16; Frosted accent wash 0.12 + inset 0.30; High Contrast inset white 0.35) with
  `data-glass-light="rim"` on that one row; the episode number takes the lit label colour. A
  notification deep link is `.is-target`: one accent-mark wash fading over 1.6 s (never a persistent
  ring). Episode thumbs: a static white 0.08 hairline overlay (`.aura-ep-thumb::after`), NOT a bezel
  (a list can hold 120 rows unwindowed; every `[data-glass-light]` is a light-registry candidate).
  Early-release streams: `.is-early-ok` (3 px emerald bar + emerald 0.06 wash) / `.is-early-maybe`
  (3 px dashed amber edge + amber 0.04). The quality box is a borderless well (`.aura-stream-quality`,
  white 0.045, 10 px). NOTHING sits before a stream's title (the user, 2026-12-25: the title must always
  start flush with the top of the box; a glyph there wrapped a long title onto the next line): a fact about
  the whole stream (debrid library, preloading, early release) is a mark in `StreamMarks`, a 21 px tinted
  strip on the quality box's top edge (`.aura-stream-marks`, colour per `data-mark`): one mark shows icon and
  word, several share the width as icons, each with its own hover. "Party pick" and the episode progress fill are the accent MARK with its ink. The
  chip lines (ChipRow / fitChipRows / measureChipRow) are untouched.
- Because the lists are `relative`, they are their rows' offsetParent: landing code measures from rects
  (`rowOffsetIn` in DetailView, ArcGrid's land), never `row.offsetTop - list.offsetTop`. Both scale the
  rect delta by `offsetHeight / rect height`: the page opens under a scale transform and the landing
  runs during it (the translation cancels in the delta).
- DETAILS GROUPS (2026-12-06, `src/DetailFacts.tsx`, glass-detail.css "Details list groups"): the HUD
  Overview's Details list in loose groups, About (genres, demographic, MAL age rating, country), Airing
  (status, premiered, aired, broadcast), Production (studios, producers: three shown, "+N" with the
  full list on hover, licensors), Source material (MAL source, then the Manga / Light novel rows of
  `sourceFacts`, a season line with the series line under it, a MangaUpdates link mark). Content, not
  glass: a 12 px / 650 heading in `--ln-accent-mark-text` (round 2: white 0.78 blended into the values)
  plus a white 0.12 hairline, no box. FIXED SLOTS (round 2, the user: Production and Source material
  swapped places): once the section is 30rem wide (container query) the groups sit on ONE grid, About
  and Airing on row 1, Production and Source material on row 2 (`SLOT` in DetailFacts.tsx, written as
  `--facts-col` / `--facts-row`; `.is-split` only when both columns have a group), so a long Airing
  pushes row 2 down on both sides and the two row-2 headings stay level. Never balance the stacks by
  estimated lines again (that is what moved them). Under 30rem (the right column at about 1500 to 1680
  px windows) the groups stack and the headings fold to the hairline (name kept for screen readers).
  One group: no heading at all (a film). It replaced `FactsBlock` / `FactList` (removed from
  AnimeExtrasOverlay.tsx). NOT runtime-checked.
- HEADER (`PanelHeader`): `.aura-detail-head` (rail hairline white 0.09, no strip fill), back =
  `.aura-glass-flat.aura-glass-press` 28 px pill radius 10, accent bar `.aura-detail-headbar`
  (`--ln-accent-mark`, no glow), counts `.aura-detail-count` (mono, white 0.06 wash; `.is-accent` = mark
  text on a mark 0.14 wash, the episode count chip), icon buttons `.aura-detail-iconbtn` (white 0.66,
  hover wash).
- ART (R4): cast / character / related / trailer tiles, arc cards and the backdrop picker's thumbs carry
  `.aura-card-bezel` as the last child of the art box (no border, no hover ring), the hovered tile's
  name (`.aura-tile` / `.aura-tile-name`) takes accent 34% into white. Badges on art inside a panel or the
  arc grid are `.aura-frost` made FAUX by `:is(.aura-detail-panel, .aura-arc-grid) .aura-frost` (no
  backdrop: inside a glass panel a real one samples only the panel, and there can be dozens). 
- SEARCH REPORT (2026-12-26; the user wanted the floating AIOStreams notice icons folded into the UI, and
  picked this over a strip under the list): the Streams header's "N found" count is a button
  (`.aura-detail-count.is-button`) that opens ONE report, `StreamSearchReport.tsx`: notes, what was
  filtered out and why, rules that let streams through, each addon's result, and the timings folded away.
  An addon that failed or answered with errors puts an amber dot on the count, so trouble shows without
  opening it. It opens on click (never hover: it scrolls), under the header at the panel's width, by the
  ScorePicker recipe (portal, Escape, outside press, wheel elsewhere, `closing`). No messages: the plain
  chip. No streams: `StreamMessagesEmptyState` as before. `suppressNoisyNotices` still leaves only the
  Digital Release Filter notice when there is one. `src/streamReport.ts` reads AIOStreams' text (its
  statistics.ts, filterer.ts, fetcher.ts): a message or line that does not match is SHOWN as a note, never
  dropped, and every address is cut to its host (it can carry a token). "X of Y kept" counts only the
  streams of the addons that sent the report, and is left out when an addon gave no count. Check:
  `node scripts/check-streamReport.mjs`.
- HERO META PLATE (2026-12-03; the user wanted the black strip under the logo redesigned): ONE real
  frost plate, `.aura-frost.aura-hero-head` (glass-detail.css, `HeroMetaPlate` in DetailView.tsx), a
  COLUMN: the wrapping facts row `.aura-hero-meta` (role=list) and an optional second tier (`tier` prop,
  the AniList dock below). It replaces the old inline black gradient strip and the per-chip
  `.aura-hero-chip` frost (gone). The row: kind tags first (`.aura-hero-tag`, no backdrop of their own:
  `.is-anime` pink, `.is-theaters` amber with the ticket glyph), then facts (`.aura-hero-fact`: a mono
  caps key BESIDE a larger sans value, `.is-alert` for "N episodes behind"). The tint is 0.70 so the text
  holds over a white frame (values about 6.3:1, keys at white 0.74 about 4.9:1; raise the tint, never
  lower the text). A film's countdowns share ONE `.is-sub` plate below (one backdrop pass, not one per
  countdown; items `.aura-hero-meta-item`). Hairlines sit only BETWEEN items: each is the following
  fact's or countdown's own absolutely positioned `::before` in the 12 px gap, never a flex item, and the
  item that starts a wrapped line (`data-line-start`, set after layout by `markHeroLineStarts` on the
  row) draws none, so no line begins or ends with a tick. Year ranges go through `dashSafe` (an addon's
  en / em dash shown as a hyphen).
- ANILIST HERO DOCK (`.aura-al-dock`, glass-anilist.css, `AnilistHeroDock` in AnilistDetailBlock.tsx):
  the user's AniList entry for the selected season. Since 2026-12-04 (the user: move it under the meta
  strip, above the ratings, "connected to the meta strip's capsule") it is the hero meta plate's SECOND
  TIER, not an action-row capsule: no glass of its own (it shares the plate's one backdrop pass; the old
  `.aura-float-glass.aura-glass-control` capsule was a pass of its own, so an anime hero went from two
  passes to one), `align-self: stretch` with its own 1 px white 0.10 top border as the full-bleed hairline
  between the tiers (0.30 in High Contrast), segments centred. When AniList is not connected the dock
  returns null, so there is no tier and no hairline; the action row no longer counts it. Transparent
  segments inside (status, EP, score, the AniList link), never glass on glass; 9 px segment
  padding so the hairline between segments matches the 8 px gaps inside them. The link segment's
  "opens in the browser" mark (`.aura-al-ext`, 7 px) is ABSOLUTE in the link segment's 10 px right
  padding, vertically centred (where the 30 px pill's edge is straight, so it stays inside the hover
  wash, 1 px clear of the last item and of the -2 px focus outline): as a
  hidden flex item it reserved about 16 px after the status chip, which with the old 12 px paddings was
  the wide gap before SCORE the user flagged. Keys at white 0.76 on the plate's 0.70 tint (about 5.1:1
  over white). It shows a skeleton only while the meta probe can still answer: once it ends with no
  detail (`metaProbeGaveUp`), DetailView does not mount it. Once the tier has drawn for a title it
  keeps its height: a skeleton that resolves to the store's "off" (AniList could not be read) draws a
  static "Unavailable" segment (`data-state="unavailable"`), never null, so the hero and the HUD below
  do not jump up under the pointer. The ScorePicker portals to the body,
  anchored to the score button.
  SEGMENT HOVER (2026-12-04; the user: "something about the round hovers being so close to the straight
  vertical lines looks off"): the rail's rule, one droplet and no hairline beside it. A hovered, focused
  or open (`aria-expanded`) segment is a capsule (white 0.07 wash, 0.10 open, plus a 1 px white 0.06 /
  0.08 inner ring so it reads as a shape), and the `.aura-al-dock-sep` hairline on EITHER side of it fades
  out (150 ms; `:has(+ ...)` for the one before, `+` for the one after); each hairline keeps 3 px of air
  both sides at rest. The same on every interactive segment (link + status chip, the season tag, SCORE)
  in both rows; nothing material-specific, so Matte and Clear match; the focus outline stays over the
  capsule.
  FAVOURITE IN THE SCORE MENU (2026-12-04; the user: move the heart into the score menu). The dock has no
  heart segment any more: the ScorePicker's AniList mode carries a "Favourite" row (`FavouriteRow` in
  ScorePicker.tsx: a `role="switch"` button with the heart glyph, the state text and a decorative
  `ToggleSwitch` sm), with the same optimistic toggle and rollback as the old segment (`onHeart`) and the
  same block reasons. Keyboard: it is in the picker's Tab order after the score chips. A favourited entry
  shows a small filled heart badge (`.aura-al-fav-badge`) beside the score, and the score button's
  aria-label says "in your favourites".
  FAVOURITE READ LAG (2026-12-04; the user: the switch "gets auto-set back to false after a few
  seconds"). AniList serves `Media.isFavourite` (and the Viewer favourites list) from a cache that lags a
  `ToggleFavourite` by 15 s or more, so the old re-read after the toggle reported the OLD state and the
  switch flipped back, and a second click inside the lag read the old state again and toggled the WRONG
  way. Rule: a favourite outcome never comes from a read right after a toggle. Rust (`anilist_list.rs`)
  takes it from the mutation's own payload (aliased pages of the user's favourites, `payload_membership`).
  Only a payload showing the state ASKED FOR confirms it: that result is kept per (grant, title) for
  2 min (`fav_recent`, `FavMark::Known`, capped at 64), decides the next toggle's direction before any
  read for its first 90 s (`FAV_DIRECTION_TTL`; past it a read that disagrees wins and drops the mark,
  since the title was changed on another device and toggling from the mark would undo the user's ask),
  and holds the snapshot's favourites and the Media read's `isFavourite`, so no surface (score
  menu, dock badge, hover card) flips back from a stale read. Anything else that may have landed (the
  payload shows the other state or nothing conclusive, a timeout, a lost body, a 5xx, a 200 with
  `errors[]`) is `FavMark::Unknown` for 2 min: it NEVER picks a direction, no toggle of that title is
  sent meanwhile (Err("unconfirmed"), its own toast pointing at AniList), and the state Aura reported
  (if any) holds the reads. The frontend never claims a change "made elsewhere", drops a click queued
  behind an unconfirmed write, and never retries a toggle. Spec: "Favourite read lag".
  ONE GRID FOR BOTH ROWS (`.aura-al-tier`, DetailView wraps the AniList dock and the Simkl row in it). The
  tier is a grid `minmax(0, 1fr) repeat(8, auto) minmax(0, 1fr)` (gutter | mark | status | EP | tag |
  add | sep | score | ring | gutter; the add column since 2026-12-06, see "Add to list" below; the ring
  column since 2026-12-08: the list freshness ring, `.aura-al-c-ring`, appended LAST in every row but the
  loading skeleton, so SCORE stays next to its hairline for the hover fade) and each row is a `subgrid` spanning it, so the logo, status, EP, tag and SCORE
  columns line up across AniList and Simkl in both materials; the link segment is itself a subgrid over
  columns 2 to 5 (mark + status), so its hover capsule still wraps both. A row places its cells by column
  class (`.aura-al-c-mark`, `-status`, `-ep`, `-tag`, `-add`, `-score`, `-ring`); a missing cell leaves its column empty
  and `auto` collapses it to 0, so a lone row centres as before. `.aura-al-tier:empty` is `display:
  none` (no hairline when neither row draws). Every content column is `auto`, so nothing shrinks by itself:
  two media queries on the window width tighten the tier (1100 px: the EP and SCORE keys go, less padding;
  960 px: the match chip reads "Title" / "Pick", narrower status chips) to keep the ring inside the plate at
  the 900 px minimum. Never `container-type` here (the plate sizes to its content); measure a new column at
  900 px with Rewatching 100/1000, private, a favourite and "By title". NOT yet
  verified in the running app (subgrid inside a button and a link): check both materials and both one-row and two-row cases before changing it.
  LIST FRESHNESS RING (`FreshnessRing.tsx`, `styles/freshness-ring.css`, 2026-12-08). A r=7 ring (16 px Detail and
  Settings, 13 px hover card) drains toward the next re-check from `src/listFreshness.ts` (the ONE scheduler for
  AniList and Simkl: 5 min timer, 2 min retry, a 30 s manual gap, NO check triggered by focus or visibility
  itself: user's call 2026-12-08; showing the window again only re-arms the timer, so a check that fell due while
  it was hidden runs once then: user-approved, KEEP it, it is not a bug). The drain runs from `spanFrom` to `nextAt`, the SAME two instants the tooltip countdown uses: never
  mix another read time in (a Detail title's own media read restarted the ring with a shorter span than the
  countdown, the 2026-12-08 mismatch). The drain is 44 discrete steps of the arc's INLINE `stroke-dashoffset`,
  each set by a timer at its step boundary (~6.8 s apart over 5 min) and worked out from `spanFrom` / `nextAt`
  every time, so scrolling, busy or a display:none ancestor can never leave it behind the countdown; no timer
  while the window is hidden, and showing it repaints the step at once. NEVER a CSS animation or transition for
  it (audit round 5, 2026-12-08): stroke-dashoffset animates on the main thread only, and Blink runs a main frame
  (animation update, style recalc, prepaint, layerize) on EVERY vsync for a running main-thread animation's whole
  active phase, `steps()` included. Measured in headless Edge on a bare 16 px ring over 3 s: `steps(44)` 720
  style recalcs (one per frame, like `linear`), none without the animation; so the old keyframe drain kept the
  renderer awake at rest on every Detail page and Settings well (the only main-frame driver under reduced
  motion, where the title-bar sweeps stop). The manual gap counts from the latest read, failed or stalled check, or manual
  check (a failure counts so a click never lands in Rust's forced Simkl floor; a failure the frontend never saw,
  another caller's activities call, is answered `failed` by that floor rather than as a check that found nothing).
  The Settings well is not mounted on the guest scope (no list is read there). A click inside it reads nothing:
  the ring nudges sideways (`is-nudge-1` / `-2`, translate only, off under reduced motion), the tip's last line
  ("You can check again in 18s", shown before the click too) holds the warn tone for 1.6 s, and a polite live
  region announces the wait (the nudge ends with the gate, or on a click that goes through); Settings' "Check now"
  reads "Check in 18s" and is `aria-disabled`, never natively disabled (a focused button that turns disabled drops
  focus to the body); its accessible name is an `aria-label` that changes only with the state ("Check now", "Checking",
  "Check now, available again in a few seconds") with the ticking text aria-hidden, since a focused button whose
  name changes every second is re-spoken every second. The read age on the tip and in Settings is `formatReadAgo` (whole minutes rounded DOWN, so it
  never reads "5 min ago" beside a countdown that still runs). Busy is an accent spinner, done a check then a refill on `--aura-spring-bouncy`
  (transform only), a failed read draws the arc in `rgb(var(--aura-warn-rgb))`. The tooltip ticks once a second
  only while open (`RingTip`). The button's accessible name carries the same countdown; screen-reader browse mode
  reads it with no focus or pointer event, so a mounted ring rewrites the `aria-label` attribute in place every 5 s
  (no React render, skipped while the window is hidden and while the ring HAS FOCUS: a name change on the focused
  element is spoken again, so a resting focus heard the whole countdown every 5 s; focus already re-renders the
  exact name). A re-render while the ring has focus keeps the name's time too (audit round 6): only a field the
  name reads (read, schedule, busy, failed, the gate opening or closing) moves it, so a gated press, the nudge
  ending and the check mark clearing are not re-spoken; the press itself never refreshes the name. On the Detail
  rows the ring is KEYED and LAST in every branch, so a check that changes the row's branch (Not on list to
  listed, Unavailable to a row) keeps the one node, its focus and its open tip. An AniList check counts a
  failed forced media read of a title on screen as its failure (`forcedMediaFailAt`, folded into
  `anilistSnapshotFreshness`) until a read of THAT id lands or it leaves the screen, even past a later list
  read: the Detail row shows that read, so the list read alone never reads fresh. A media read AniList answers
  with no such title (Rust's `not_found`, a stale mapped id) is not counted. A consumer is registered only by a surface that DRAWS
  that service's line: the hover card arms AniList only on an anime card and Simkl only with a Simkl ref (a movie
  hover once pulled the AniList snapshot every 5 min with no AniList ring on screen). Reduced motion comes from
  `src/reducedMotion.ts`.
  SPLIT SEASONS (2026-12-04). A season Fribb splits into parts (Slime S2: Part 1 and Part 2, each its own
  AniList entry) still AUTO-ADAPTS: the part follows the episode in focus (`partIndexFor`, offsets from
  Rust). The tag reads "S2 · Part 2" and is a quick switch (`SeasonTag`: a button that toggles between
  2 parts, or toggles the picker on its part switch for more, with `aria-expanded`, exempt from the
  picker's outside click and given focus back on close through ScorePicker's `returnFocusRef`);
  `data-manual` lights its label in `--ln-accent-mark-text` while a manual pick holds, plus the
  accent-mark ring in Matte only (Clear never draws a selection ring). The picker shows a "Part"
  control above the score (a `SegmentedControl` for 2 parts, an in-panel listbox of `.aura-glass-row`
  options for more, never a native select; the selected option takes the glass row's own selected
  colour, never the raw accent) with "Follows your progress" or "You are on Part N" plus "Back to Part
  N". A pick re-targets BOTH rows (the AniList entry by the part's exact AniList id, the Simkl row
  through the part's first episode, offset + 1). The pick is held in memory only (`useSeasonPart`,
  AnilistDetailBlock.tsx: 50 entries, LRU, keyed title + season), cleared when the season changes,
  when the user picks the auto part, or when progress reaches the picked part (it then follows
  progress again). While a re-targeted read is pending the picker's score section is `inert`
  (`.aura-score-busy`) and writes are blocked, so a rating never lands on the previous part's entry:
  the AniList store flags its held answer `pending` across a re-key (this covers a part whose Fribb row
  has only a MAL id), and the id comparison against the shown part covers the rest. A score is never
  copied to Simkl for a split season (Simkl keeps a row per part and the IMDb id names Part 1's), nor
  for an IMDb-rooted season before either row has said whether it is split (`partsKnown`).
- SIMKL HERO ROW (2026-12-04, `SimklHeroRow` in AnilistDetailBlock.tsx, data `src/simklStore.ts`): the
  plate's THIRD tier (under the AniList dock, or the second when the title is not anime or AniList is
  not connected), for ANY title Simkl can match by exact id (movies and shows too). Same markup family:
  `.aura-al-dock[data-service="simkl"]` with its own hairline, the Simkl mark (logo.dev `simkl.com`,
  14 px box, text fallback), the shared status chip (Simkl's watching / plantowatch / completed / hold /
  dropped mapped to the AniList chip colours: CURRENT / PLANNING / COMPLETED / PAUSED / DROPPED), EP
  `watched/total` when Simkl reports a count, and SCORE `N/10` opening the ScorePicker in its Simkl-only
  mode (chips 1 to 10, Clear removes the rating only). No heart (Simkl has no favourites). States:
  disconnected or a guest scope: null (no tier, no hairline); loading: the skeleton; a read failure:
  "Unavailable"; no row on any of the user's Simkl lists: "Not on list" and NO score (Simkl's
  `/sync/ratings` auto-files an unlisted title: completed for a released movie, watching for a series),
  so a rating is only ever written to a row already on a list, by that row's own Simkl id and kind
  (it never moves a listed row).
  LINKS AND "ADD TO LIST" (2026-12-06; the user: link the Simkl row like AniList's, and offer an add
  for a title on no list so it can be rated). Every Simkl link segment is a button now: a listed row
  opens its own page (`row.url`, else `/movies|tv|anime/{id}`), "Not on list" opens the page or Simkl's
  redirect Rust named (`simklLinkFor`), "Not matched" a Simkl search by name (`simklSearchUrl`), all
  through `openExternalUrl`. A row on no list shows a "+ Add" segment (`.aura-al-seg.is-add`, column
  `.aura-al-c-add`) in both rows: the AniList dock while the entry is writable and has no list entry
  (the add names the status; LIST BEFORE SCORE since 2026-12-06, the user's call: an AniList entry on no list
  has no score segment and no picker (`rateable` in AnilistDetailBlock.tsx), as on Simkl, so a score never
  files a title as Completed by itself; add it to a list first), the Simkl row only when the
  state is `unmatched` and not `unresolved` (Simkl's add is the only way to make it rateable). It opens
  `ListAddMenu.tsx` (the ScorePicker surface recipe: `.aura-float-glass` portalled to `document.body`,
  `.aura-glass-pop-in` from the trigger, Escape in a window capture listener, outside press except
  `[data-aura-context-menu]` / `[data-perf-monitor]`, a wheel elsewhere, `closing`; `role="menu"` of
  `.aura-glass-row` items with the shared status chips, arrows / Home / End / Tab wrap). A pick calls
  `addAnilistEntry` / `addSimklTitle`; the row is inert ("Adding…") until it answers, a failure shows
  INLINE in the menu (`role="alert"`) beside the store's toast and leaves the menu open; success closes
  it and the row re-reads into the listed state with its SCORE. The menu is keyed on the row's slot, so
  a season or part switch closes it. NOT runtime-checked in the app or against the live services.
  FOLLOWS THE SEASON (2026-12-04; the user: it did not). Root cause: Simkl keeps ONE anime row per cour
  and the IMDb id usually sits on the first cour only, so a match on the series `tt` found the same row
  (or none) for every season. Now the read sends the selected season and episode (`SimklSeasonScope`),
  and Rust (`scrobble_simkl.rs` `season_scope`, through `anilist_list.rs` `season_cour_ids` and the Fribb
  map) matches an anime season by its cour's EXACT AniList / MAL ids: the frontend's exact AniList id
  (AIOMetadata's, or the picked part's) wins; a show Fribb maps as one entry keeps the title-row match;
  a season Fribb cannot place is "Not matched" (`unresolved`), never the S1 row. Never a title search.
  While the Fribb map is not loaded at all (`entry_count() == 0`), a season past the first with no
  exact id answers `notReady` (never the IMDb id's row): the row shows its skeleton, the answer is
  never cached as fresh, and a retry tick re-reads it (15 s, 60 s after 2 min) only while a row shows
  it. The read is cached by season and COUR (`SimklSeasonScope.cour`, the shown part's offset once the
  season is known split), never by episode, so watching an episode or learning a season is unsplit
  costs no second read; a first read that reports parts is also filed under its episode's cour key.
  The row holds its last answer while a re-keyed read loads (`pending`), so it does not flash a
  skeleton on a season switch. NON-ANIME shows keep the show's status and score (Simkl has one row per
  show) and show the SELECTED season's progress: EP = that season's watched / total and an `S{n}` tag
  (while those counts load, a fixed-width EP placeholder holds the column so the row does not widen),
  from `simkl_list { kind: "seasons" }` (POST `/sync/watched?extended=counters` for that one item, the
  cheapest documented per-season source; `/sync/all-items` has whole-show counts only and its
  `extended=full` episode arrays are far heavier), cached in Rust per account and Simkl id while the
  activities stamp is unchanged (24 entries) and in `simklStore.ts` (20 entries, 3 min).
  With neither service connected the plate is the facts row alone.
- LIBRARY / QUEUE TOGGLES AND THE ACTION ROW (`styles/swap-label.css`, 2026-12-04). Selected ("In
  Library" / "In Queue", `.aura-swap-host`) the button is COMPACT at rest (the resting label's width)
  and GROWS into "Remove from Library" / "Remove from Queue" on hover and on `:focus-visible`, then
  shrinks back: the two labels are one flex item (`.aura-swap-labels`, so the collapsed one adds no
  phantom gap-2), A `width: auto` to 0 and B 0 to `auto` over 260 ms through `interpolate-size:
  allow-keywords`, the text cross-faded (the incoming one 70 ms late), the check / X icon turned. All
  three action-row buttons are CSS glass in Clear (`data-liquid="off"`, no `.aura-glass-morph-w`)
  with their own denser tint (0.58, glass-misc.css): they are text labels straight on the
  backdrop art, and the refracted control tier left "In Library" at 1.99:1 over bright art (6.1 now, its
  label the mark 34% into white in Clear, `--ln-accent-mark-text` in Matte). The host's width is `auto`
  and never transitions. Rose remove cues (wash via the registered
  `--aura-remove-a`, label, Matte hairline) on hover AND keyboard focus, never on a mouse click.
  HELD AFTER A PRESS: a pointer press, or a keyboard press on a hovered button, sets `data-swap-hold`
  (cleared when a mouse or pen leaves, never a
  touch pointer, whose leave fires before its click; or on blur), every press sets the row's other
  toggles to `data-swap-hold="row"` (cleared on their first real pointermove or leave; a keyboard
  focus that opens a selected toggle's swap, and the blur that closes it, set it too, since that grow
  re-centres the row the same way: DetailView `releaseSwapFocus` / `releaseSwapHolds`; so does a mouse
  or pen leaving a selected toggle that hover had opened, whose shrink slides a neighbour under the
  still pointer: `releaseSwapHover`), every click
  after the first of a multi-click (`detail >= 2`) on the row is dropped (DetailView `isMultiClick`;
  never a time window, which swallowed a deliberate click or tap on a neighbour), and every press sets `data-swap-focus-hold` (cleared
  on blur or a fresh focus) on the button (DetailView `holdSwapLabel`), and the hover / focus halves
  of every swap and rose selector (swap-label.css and glass-misc.css's selected `:hover` rules) are
  gated on them inside `:where()` (specificity unchanged, so the faded wash still wins). Without it an
  add left the hovered or keyboard-focused button already in the rose "Remove from ..." state, "In
  Library" / "In Queue" never showed and a second Enter removed the title; a tapped button stayed rose
  under Chromium's sticky touch `:hover`; and a mouse-focused button matched `:focus-visible` on any
  later key press (measured, headless Chromium: a press of "a" after a click) and grew into the remove
  label with the pointer elsewhere. Not selected ("Add to ...") is unchanged. Reduced motion: an instant swap. A first audit fix stacked the
  labels in one grid cell so the button ALWAYS took the wide label's width (two ~190 px pills with the
  short label lost in the middle); the user rejected it: never reserve the wide width at rest.
  THE ROW IS ONE CENTRED LINE THAT NEVER WRAPS (`flex items-center justify-center gap-3`, no
  `flex-wrap`, exactly v2.4.1's row), at every window width and in every state. In such a line a grow
  moves the hovered button's two edges OUTWARD by half the grow each, so it stays under the pointer
  while its neighbours slide aside. NEVER add `flex-wrap`: an audit after v2.4.1 (never released) did,
  and a grow past the wrap point pushed Watch Trailer to a new line and re-centred the first one,
  moving the hovered button out from under a still pointer, so Chromium's hover re-test un-hovered it
  and the grow and shrink looped (harness, a 426 px column, pointer 2 px inside In Library's left
  edge: over one second its left edge kept jumping between about 22 and 90 px and the hover flipped
  on and off about ten times). Its first fix (a 560 px container query stacking Watch Trailer under
  the pair) was also rejected: it moved Watch Trailer to a second line AT REST below about a 1130 px
  window, the "Add to ..." state included, and took about 44 px from the height-capped HUD. Overflow
  instead: the identity stack centres an overflowing line on both sides, into the section's 48 px
  side padding (`overflow-hidden` clips at the padding box). At the 900 px minimum window (column
  about 426 px, measured in the app's font): "Add to" at rest 437 px (5 px a side, as in v2.4.1), one
  grow 446 px (10 px a side), and only the rare worst case (both Remove labels open, one hovered and
  the other keyboard-focused, 178 + 176, plus "Setting up... 100%" 160 + 24 of gaps = 538 px, 56 px a
  side) clips about 8 px of the two outer buttons while it lasts. Harness (scratchpad `swap/h.html`):
  rest 110 / 108 px, grow to 178 / 176 over about 250 ms.
- ArcGrid's grouping switcher is `.aura-glass-flat.aura-filter-chip` buttons with `aria-pressed` (a
  wrapping group cannot be a SegmentedControl).
- The in-player Episodes drawer (EpisodePanel) keeps `.aura-glass-item` rows so the player's
  selected-row face applies (glass-player.css), plus `useListDroplet` with `.aura-player-hl` (12 px in)
  like Switch source; rows `flex-none` in the flex list; no backdrop blur on the pending overlay.
- Copy: no dashes in UI strings (the synopsis subline is `SxxEyy · title`, a season's air range is
  `Aug 2026 to Nov 2026`).
