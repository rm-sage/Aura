---
paths:
  - "src/CinemaRows.tsx"
  - "src/cardGlow.ts"
  - "src/WatchedBadge.tsx"
  - "src/app/useCardContextMenu.tsx"
  - "src/styles/glass-cards.css"
---

# The Home cards: bezel, frost badges, underglow

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## The Home cards (`CinemaRows.tsx`, `cardGlow.ts`, `styles/glass-cards.css`, round 9)

CatalogCard (Home rows, Search rows, the View-all popup) and ContinueWatchingCard (Home CW, its View-all
popup, the Airing page). Cards are CONTENT (the user's round 2 call): no backdrop pass on a card, ever. Both materials.

- BEZEL: `.aura-card-bezel`, a rim-only light surface (`data-glass-light="rim"`) laid over the art box
  (absolute, inset 0, radius inherited, z 25, pointer-events none). Idle rim 0.18 / 0.06 / 0.10; lit by
  the cursor light like any rim surface (nearby reach, bounce, dispersion). It REPLACES the art box's
  old 1px white/0.08 border (the box keeps its outer size: aspect-ratio applies to the border box, so
  the row stride is unchanged). No paint worklet: an inset 1px white/0.08 hairline; High Contrast: an
  inset 1px white/0.35 (its idle rim is off).
- FROST on the art (the user's pick, the mockup's `.fr` with `data-badge=real`): `.aura-frost` is a
  rgb(15 17 22 / 0.45) fill, a white 0.15 hairline, `backdrop-filter: blur(12px) saturate(140%)`, idle
  rim 0.30 / 0.04 / 0.16, and is a rim-only light surface, so its `background` starts with
  `var(--lg-rim-layer)`. Used by the SxxEyy badge (radius 7, 8 px in), the countdown pill (bottom 28),
  the CW remove button (`.aura-frost-btn`, hover only), the watch mark (below) and every progress
  track (`.aura-frost-track`: a pill 8 px in from the sides and 7 px up, 3 px padding round a rounded
  `.aura-frost-bar`, 5 px, 4 px on posters (`is-thin`); empty part white 0.12). The season bar's
  segments round only their first and last ends; the pill takes the bar's hover. Hardware acceleration off (`<html data-glass-gpu="off">`):
  FAUX frost, no backdrop (rgb(26 29 38 / 0.66), hairline 0.13, inset 8 px white 0.03). Cost: one small
  backdrop pass per badge (about 21 on a Home with 6 CW cards and a few marked posters); the badges sit in
  the card, so the art is their whole backdrop.
  CONTINUE WATCHING takes the FAUX frost since round 12 (`.aura-cw-card`, the CW card root: SxxEyy,
  countdown, tracks, remove button; the user: "get rid of the real frost on the continue watching badges
  if it will gain a lot of FPS"). Each CW frost element was a 12 px backdrop pass re-run whenever its card
  repainted (the cursor light on the bezel or on the badge itself). In-page A/B on Home at 2575 x 1038,
  Cursor glow on, with the round 12 light fixes in: pointer sweeping the CW row 96 to 107 fps, wheel
  scrolling 178 to 214, moving while scrolling 174 to 215 (all frost faux: 115 / 219 / 225, so the
  poster marks and tracks, few and small, keep the real frost the user picked). Side by side the faux
  badge is a touch denser (the art behind S01E08 shows a little less); the Airing grid already used it.
  ONE LIT SURFACE PER CW CARD (round 12 review): the bezel takes the cursor light; the progress track
  (all three bar kinds), the SxxEyy badge and the countdown pill keep their idle rim but carry
  `data-glass-glint="off"`. Each lit one repainted its whole card on every light frame, so the cost
  grew with every visible CW card. In-page A/B on Home, pointer sweeping the CW row: 184 to 215 fps
  (2575 x 1038), 184 to 214 (1600 x 900); moving slowly 201 to 224 and 203 to 234. The remove button
  stays lit (it shows only on the hovered card).
- HOVER UNDERGLOW (`cardGlow.ts`): the hovered card's art-tinted contact shadow plus halo, the hero's
  `underglowImage` at `scale` 0.6 (sigmas 15.6 / 37, pad 66 px; contact shadow = the art's raw middle x
  0.22 at 0.55, halo = its vivid centre at 0.22; neutral black shadow only when the art is not proxied),
  ONE dithered image (measured in the gaps beside the card: runs of identical pixels 4 to 6 px; with no
  palette, aH 0, the contact shadow carries the dither itself, at the same total amplitude). It
  replaces the old hover `drop-shadow(0 6px 22px)` filter on cards inside a glow host (that blur banded,
  and the filter made the card a backdrop root). Each row `<section data-card-glow-host>` renders two empty
  `.aura-card-glow` slots as its FIRST children, so the glow paints under every card of the row (it shows
  in the gaps and around the row, never over a neighbour's art); the two crossfade when the hover moves.
  One delegated `pointerover` on the document, a 90 ms hover intent, no React state; geometry is laid out
  for the hovered scale (1.02) about the card's centre whatever the transition has reached; the halo fades
  instead of being cut where the page scroller's clip box is closer than the pad (left / right). That clip box is the scroller's PADDING box (`heroAmbient.ts` `innerBox`), never its border box, for the card glow and the hero underglow alike (2026-12-01; the user: hovering the rightmost CW card showed a horizontal scrollbar). The scroller's overflow-x computes to auto, so a layer reaching under the vertical scrollbar (the card glow by its whole width, the hero underglow 2 px past an 8 px guess) widened the page. Continue Watching shows ONE row ("CONTINUE WATCHING ROW AND VIEW ALL" below). Palettes
  come from `heroPalette` (LRU 32, shared with the hero); images from an LRU of 12 blob urls, revoked on
  eviction. A card the pointer rests on while the page scrolls glows once the scroll settles (unless it is
  `data-hover-held`, which glows at once). Outside a host (Airing page, View-all popup) and on High
  Contrast the old drop-shadow stays and no glow is drawn; hidden under `html.playing-video`.
- TYPE: the hovered card's title (`.aura-card-title`) takes the chrome's selection colour, accent 34% into
  white (the rail's active label); restored while a scroll carries cards under the pointer. Sizes are
  unchanged (19 / 15.5 mono posters, 17 / 14 mono CW), so the fixed title block and stride hold.
- ROW HEADER: title (round 11, next bullet), CW's mono "N in progress", and "View all" as a small
  flat glass control (`.aura-glass-flat.aura-row-viewall`, `data-glass-light="control"`: 30 px pill, mono
  13 px, accent chevron that springs 2 px right on hover), so the cursor light reaches it. The header is
  `items-center`, 32 px in every row state (the reserved invisible button keeps the same markup).
- CONTINUE WATCHING ROW AND VIEW ALL (2026-12-02; the user: titles past the row were unreachable). NEVER
  STRAND A TITLE: every in-progress title is reachable from Home and counted in "N in progress".
  - The row MOUNTS exactly `--cw-cols` cards (8, or 6 at or under 2400 px; `useCwColumns` in
    CinemaRows.tsx reads the same media query, `CONTINUE_VISIBLE(_NARROW)` must match). Past that the
    header shows "View all", which opens the CW popup: every title as normal CW cards (hover, remove,
    context menu, bars), row-windowed by `useRowWindow` in `--cw-popup-cols` columns (4, or 3 at or under
    2400 px), so a long list mounts only the rows in view. `.aura-cw-row > :nth-child(n+7)` is only a
    guard against a 7th card wrapping; never a slice or a hide rule that drops titles.
  - NO CAP: HomeView's `continueWatching` memo has no `.slice` (a `.slice(0, 12)` made the 13th title on
    unreachable), and the row no longer filters on art: a title with no landscape, background or poster
    (or whose image fails) shows the `.aura-cw-noart` tile (App.css: its name on a theme-accent gradient
    over the skeleton base, content, the same in both materials) instead of being dropped.
  - The popup and a catalog's View all share ONE frame, `RowOverlayShell` (a modal dialog, menu-tier
    `.aura-float-glass`, the dim a sibling): Escape in a window CAPTURE listener, stopped, yielding to a
    layer above it (an open `[data-aura-context-menu]`: Esc closes only the menu first; another
    `aria-modal` dialog; a Detail page, `data-glass-covered`; the player); focus moves into the
    scrolling body on open and back to the opener (View all) on close (the opener is recorded once, in
    a ref, never from inside the card: StrictMode's second effect run in dev would record the body);
    Tab wraps inside the card; the scroll keys (PageUp / PageDown / Home / End / Space / arrows) scroll
    the body, never Home (the popup sits inside Home's scroller), except from inside a scroller of its
    own in the header (the Filter & Sort panel), which keeps them (at its end the key is stopped, never chained to Home); and the body is
    `overscroll-behavior: contain`. Focus that DROPS to `<body>` while the popup is on top (a card's
    context menu closing, its focused item unmounted; a removed card's X) is taken back by the same
    window listener on the next key: focus returns to the body, Tab lands on the card's first (Shift:
    last) stop and a scroll key scrolls the body, so nothing walks out behind the dialog. An emptied list
    closes the popup for good. Text on it is white 0.55 or brighter (the subtitle, the CW year line via
    `inPopup`).
- ROW TITLES (`.aura-row-title`, round 11; the user: they should "react to the bleeding colour around
  them and the cursor glow primarily", the animated accent gradient "should probably go"). The 20 s
  accent shimmer is GONE everywhere the class is used (Home rows and every page title), with its
  scrolling / idle / user-idle pause entries and reduced-motion entries (the hero title keeps its own).
  One static fill: a near-white base (white 238 / 240 / 244; 222 / 225 / 232 on lit-capable titles
  while Cursor glow is on, so the light has room) mixed in oklab with `--lg-bleed-tint` at
  `--lg-bleed-tint-k` x 42%, a dark 1 px contact shadow and an 8 px glow in the tint (k x 20%) instead
  of the accent halo. No accent anywhere (decision: "Continue Watching" no longer has an accent second
  word; the theme accent stays on the rail, the toggles and the card hover title). Home row titles
  (CW and DiscoveryRow, CinemaRows.tsx) carry `data-glass-light="text"` (the cursor light, above) and
  `ref={bleedTitleRef}` (`src/bleedTint.ts`): HeroBleed hands over its glows and scroll fade, and each
  title takes the glow-weighted colour of the bleed AT ITS OWN POSITION, k = fade x summed alpha / the
  bleed strength (harness: CW title 0.75, the next row 0.3, the third 0.05; after the hero scrolls away
  0.2 to 0.4 near the top glow). Both registered NON-INHERITING (`<color>`, `<number>`), written per
  title, never on an ancestor, quantised (k 0.05, channels 6) and written only on change; transitioned
  900 / 700 ms (none under reduced motion). Updates run on a slide change, a registration and a
  settled scroll: during a user-driven scroll (`data-aura-scrolling`) they wait (one observer on
  `<html>` while one is pending). No bleed (no palette, another page) writes nothing: neutral. High
  Contrast: plain white, `--lg-bleed-tint-k: 0 !important` beats the inline write. Contrast: the tinted
  fill on the teal test art measured rgb(175 206 218) on a page of about 40.
- WATCH MARK (round 12, `WatchedBadge material="frost"`, `.aura-frost.aura-watch-mark.is-<state>`): the
  user asked whether the queue icon got smaller. The disc did not (22 px since before round 9), but round
  9 swapped the SOLID disc (white glyph on an 85% accent fill) for a dark frost disc with only the glyph
  coloured, so the coloured mass shrank from a 22 px disc to an 8 x 10 px bookmark, and the in-progress
  mark was a bare 8 px dot. Now every state is ONE size: a 26 px disc, a 15 px glyph (`MarkGlyph`, shared
  with the solid badge, a 1-unit stroke in the fill colour thickens the check), drawn in a 14 px svg box
  whose viewBox centres each glyph's ink box (2026-11-25, the user: "off center by a few pixels"; a
  15 px box left a 4.5 px inset, 3.5 in the 22 px solid disc, rounded to a whole pixel: every glyph a
  pixel right and down at 100%. Keep the inset a multiple of 4 CSS px; measured at real scale within
  0.4 device px at 100 / 150 / 200%, 0.62 at 125 / 175%, scratchpad wf/marks), 8 px in (`top-2 left-2`)
  on CatalogCard, Library, Queue, Discover and the catalog page. In progress is a half-filled ring (same
  size as the check, reads "partly done" by shape). The disc carries a 0.14 wash of the state's colour
  (`--wm-rgb`: emerald, purple, amber, the accent for planned) and a 0.42 tinted hairline over a 0.72 dark
  base (0.82 with no backdrop: GPU off and the page grids' faux frost); glyphs emerald-300 / purple-300
  / amber-300 / `--ln-accent-mark`. At 0.62 the check read weak on a white sky. The SOLID badge (detail
  episode rows, the CW title suffix) is likewise one 22 px disc with a 13 px glyph for every state (in
  progress was a 14 px dot): amber with a dark glyph, planned's glyph in `text-ln-accent-ink`.
- POSTER TRACK over rating chips (round 12, `PosterProgressTrack` in CinemaRows.tsx, `.aura-frost-track.is-poster`):
  rating posters (RPDB, AIOMetadata `/poster`) bake their chips into the bottom of the image (measured on
  the user's posters: the bottom 8.1% of the art), so the 7 px-up track sat across them. On EVERY poster
  the track sits at `bottom: calc(8.5% + 4px)` (a percentage bottom is a share of the art height, so it
  scales: about 5 to 7 px clear above the chips). Not per url: any host can serve a rating poster and a
  failed RPDB url falls back to a plain one; one height keeps a row's bars in line. CatalogCard (Home,
  Search) and the catalog page's poster card (which now also carries the watch mark and the track).
- CW BAR TINTS (round 12): the latest-aired caret (a bobbing green chevron above the bar) is GONE, with
  its keyframes and its scrolling / idle / reduced-motion entries: it clipped into the countdown pill. The
  bar says what has aired by tint alone, the detail page's Your Progress tokens exactly (DetailView.tsx
  `SEG_CLASS`): skipped purple-400, watched (manual or implied) emerald-400, in progress amber-400, aired
  white/70, not aired white/15. The long-runner (continuous) bar draws white/70 up to the last aired
  episode over a white/15 track, under its fill. The countdown pill (bottom 28) clears the track (top at
  20 px) by 8 px.
- RESET PROGRESS (round 12, the card menu in `src/app/useCardContextMenu.tsx`): any card whose library record has `state.timeOffset > 0`
  (catalog, poster, Library, Queue, Discover, Airing) offers "Reset Progress" after the divider, with a
  hint that the title leaves Continue Watching. It dispatches the same `aura:cw-clear` as the CW card's X
  (optimistic zero in `library` and the raw snapshot, then a FRESH `library_get` and
  `libraryClearProgress` on that title's fresh raw records: Stremio's Rewind, timeOffset only; never the
  up-to-5-minute-old snapshot, which could bring back a title another device removed. With no record
  left on the account the title is dropped locally and nothing is written). Not on a CW card, whose "Remove from Continue Watching" is the same act.
  The menu item asks first (round 12, user's call): `askConfirm` with a `points` list (position cleared
  and the bar goes, or the watched check when the saved position was finished and no hand-set watched
  mark holds it; it leaves Continue Watching; the write reaches the Stremio account, so official apps and
  other devices follow; for a series, watched episodes and the `video_id` place are kept), `tone:
  "danger"` and `defaultFocus: "cancel"`, and dispatches only on confirm. Every line states what
  `libraryClearProgress` really does: change one and that function together. The CW X stays unprompted.
  A failed fresh read (or an empty one) or a failed `libraryClearProgress` writes nothing more and rolls back: SESSION_EXPIRED signs out when the key is still current,
  and an account change drops the result. Otherwise the id leaves `recentlyCleared`, the offset comes
  back where it is still the optimistic zero, a danger toast 'Could not reset progress for "<name>"'
  shows, and `aura:library-changed` re-reads the row.
- CONFIRM DIALOG options (`ConfirmDialog.tsx`): `points` draws a short bulleted list between `message`
  and `detail` (white 0.70; `detail` is white 0.55, the glass text floor). `defaultFocus: "cancel"`
  focuses Cancel. In BOTH modes Enter presses the FOCUSED button (with neither focused it falls back to
  `defaultFocus`: confirm, or cancel under `"cancel"`), so a stray Enter on a Cancel-first question never
  acts; Tab to the confirm button, then Enter, confirms once. Tab / Shift+Tab wrap between the two
  buttons; Escape / Enter / Tab are stopped in the capture listener, so App's Escape ladder never also
  closes the page underneath; a second `askConfirm` resolves the pending one as false. Focus is set once
  per opening, never on a re-render. Use it for any question whose confirm writes to the account or loses data.
- The CW countdown pill never wraps (`whitespace-nowrap`) and is DROPPED on a card under 150 px of art
  (`.aura-cw-countdown` is a width container; a 900 px window gives about 85 px): there it wrapped to two
  lines over the SxxEyy badge and was clipped by the card top.
- Real-frost cost: one 12 px backdrop pass per frost element, bounded by the row virtualization; the
  conventions rule "small card controls take no backdrop-blur" names this as its one exception.
  Measured round 11 (RTX 4090, 240 Hz, 2575 x 1038, 17 frost elements on the harness Home): turning
  every frost backdrop off took wheel scrolling from about 180 to 215 fps and pointer movement from
  about 153 to 190 (the progress tracks are about half of it). Round 12 pulled that lever for the CW
  cards only (above); poster marks and tracks keep it.
- `cardGlow.ts` reads High Contrast from `getGlassState().contrastFloor` (the `--lg-glint-off` fact),
  never a theme id.
- Library, Queue, Discover, Catalog and Airing have their own poster components; since round 11 they
  carry the bezel and FAUX frost badges (no backdrop pass, no card underglow): see "In-page sheets and
  pages" R4.
- CATALOG FADE (2026-11-25; the user: catalog images should "slowly fade in as they load, so switching
  to and from the home page isn't as jarring", everywhere catalogs load). Every catalog `ImageLoader`
  passes `catalog`: Home rows and Continue Watching (`CinemaRows`), Library, Search, Discover, catalog
  pages, Queue, History, Calendar, Live TV channels. It fades in over 1000 ms (500 at first; the user,
  2026-11-25: "might still be a little fast") as a Web Animation from
  opacity 0, started in a layout effect, so a CACHED image fades too (a CSS transition never ran for
  one: it was loaded before its first paint, so every poster on a page you came back to popped in);
  the skeleton crossfades out on the same clock and is removed when it ends. Measured (harness, Home
  and Library switched twice, at 500 ms): every visible poster 0 to 1 over the fade on each switch, the
  second visit too. Reduced motion skips it; a caller that sets the image's `opacity` in `imgStyle`
  keeps its own fade. Everything else (player, Next-Up card, hero, detail backdrop, episode
  thumbnails) keeps the plain 300 ms transition. A new catalog surface passes `catalog`. EXCEPTION, History
  (2026-12-06, scroll FPS over a busy day): a card whose poster already loaded during this visit of the page
  (`pinnedPosters` in HistoryView.tsx, an LRU of 300 off-DOM `Image`s holding the url, cleared when the page
  unmounts) shows it at once (`imgStyle` opacity 1, skeleton `hidden`): a windowed card scrolled out and back
  REMOUNTS, and each remount ran the 1 s fade on two promoted layers and, once a GC dropped the unreferenced
  poster, re-read it from the HTTP disk cache (Edge: 1600 of 2000 remounts from disk unpinned, 0 pinned;
  synthetic 4-column scroll, main-thread task time 7.6 s with the fade against 2.9 s without, worst frame 18
  to 21 ms against 8 to 10). The first load of a poster in a visit still fades. The loading
  tile's colours (`--ln-skeleton-base` / `-highlight`, App.css `:root`) are ONE formula, white tinted
  30% / 40% with the accent (a custom accent carries), at two strengths per theme
  (`--ln-skeleton-a` / `-h`: Haze 0.02 / 0.10, Midnight 0.02 / 0.08, the coloured themes 0.035 /
  0.11, Mica 0.05 / 0.13; High Contrast keeps its explicit 0.12 / 0.40). The old pale 0.22 to 0.32
  bands made a grey slab of every tile on a dark theme (Haze luma 60 on an 18 page, now 41).
