---
paths:
  - "src/views/HomeView.tsx"
  - "src/views/{Library,CatalogPage,Discover,History,Detail,Settings}View.tsx"
  - "src/ImageLoader.tsx"
  - "src/CinemaRows.tsx"
  - "src/HeroBleed.tsx"
  - "src/glassGlint.ts"
  - "src/useRowWindow.ts"
  - "src/scrollPause.ts"
  - "src/wheelSmooth.ts"
  - "src/AmbientAura.tsx"
---

# Home performance, scrolling, image fades and CSS containment

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## Home performance (round 11)

The user: "FPS also seems a bit lower than before on the homepage and while scrolling it" (their
Performance Monitor: about 63 fps / 16 ms on a 240 Hz display, interface CPU 14%). Measured in a Vite
harness rendering the real Home (rail, search bar, hero with bleed and underglow, CW row with frost,
two catalog rows) in headed Chromium on the maintainer's RTX 4090 at 240 Hz, with DevTools tracing for
the per-thread breakdown. The Performance Monitor's frame figure is the rAF rate, so it reads how long
a frame takes when frames are drawn, and on an idle Home something always drew one.

Causes, largest first (each confirmed by turning it off alone):

1. The Liquid search bar's sliced lens: its feImage bitmaps (four 1536 x 42) are re-sent with EVERY
   frame (see "Sliced filters" above), about 4.5 ms of every frame across the renderer compositor and
   viz. Fixed: two 46 x 42 caps and a 1 px column, same pixels.
2. Decorative loops forcing a full redraw every display frame: the title-bar sweep and AURA wordmark
   (`background-position`, main-thread paint) and the window-wide ambient sweep (a compositor transform,
   but it damages the whole window). Every damaged frame redrew every backdrop pass (about 23: the 17
   frost elements, the rail, the search bar, the hero chip and arrows), about 4 to 5 ms of GPU-process
   time. Fixed: `steps()` at 30 updates a second (`.aura-sweep` / `.aura-title` `steps(600)` over 20 s,
   `.aura-ambient::before` `steps(1080)` over 36 s); a step moves a soft low-alpha gradient by a few
   pixels (under a third of a level), so nothing visible changed, and the 210 frames a second in between
   have no damage. RULE: a slow decorative drift runs at about 30 steps a second, never per display frame.
   SUPERSEDED for the always-on sweeps (2026-12-26): `steps()` saves the redraw, not the tick. A running
   CSS animation still restyles on every vsync (240 recalcs a second at rest), so `.aura-sweep`,
   `.aura-title`, `.aura-ambient::before` and `.aura-hero-title` are PAUSED in App.css and moved 15
   times a second by `src/ambientClock.ts`. Release shell, 3440 x 1392, 240 Hz, share of one core with
   the window focused, History at rest: running 14 to 46%, 30 Hz clock 19 to 20%, 15 or 10 Hz 4 to 5%.
   A new loop that is on screen for minutes goes on that clock (or `logoIdle.ts`), never on `infinite`.
3. Image skeletons below the fold shimmering forever (the page scroller clips them, so ImageLoader's
   observer never fires until they scroll into view): about 3 ms of GPU time per frame with two rows
   parked. Fixed: `data-skeleton-parked` holds the shimmer still until the tile is in view.
4. Pointer movement: the rim worklet's clip + fill (see "The cursor light", now stroked) and lighting
   transparent surfaces (now skipped).

Before / after (fps = the rAF rate the Performance Monitor shows, two runs each, Liquid; rest = pointer
still over the CW row, move = pointer sweeping the hero and CW row, scroll = smooth-wheel notches):

| Window | rest | pointer moving | wheel scrolling |
|--------|------|----------------|-----------------|
| 1600 x 900 | 86-91 to 168-172 | 47-49 to 66-70 | 100-101 to 142-146 |
| 2575 x 1038 | 73-79 to 178 | 56-58 to 95-97 | 80 to 130-135 |
| 3440 x 1380 | 70-73 to 163-185 | 64 to 96-101 | 67-70 to 124-129 |

Frosted (Matte), 2575 x 1038: rest 172 to 240, move 100 to 161, scroll 224 to 230.

Left as is (measured, look-changing or legitimate): the real frost passes (above); the lit hero bezel
(1450 x 620, about 12% of the pointer-move frame while the pointer is over the hero); the hero arrows
while the hero is hovered (bound Liquid controls over the art); the CW latest-aired caret bob (a small
compositor loop, about 7 passes a frame, under 1 ms; removed in round 12 with the caret). Run-to-run variance between fresh launches is 10
to 20% here: compare variants inside one page load (alternating CSS overrides), not across launches.

### Round 12: Glass with Cursor glow on

The user: "prioritizing keeping a high framerate during actions like scrolling and mouse movement with
cursor glow on, without compromising the overall look". Same harness (headed Chromium, RTX 4090, 240 Hz)
plus Settings and the Detail page, a time-based pointer path (a brisk sweep peaking near 1900 px/s, a
slow one near 400 px/s), and every variant A/B'd inside one page load: the light's JS behaviours behind
flags in a harness copy of glassGlint.ts, the CSS as overrides, the worklet served from a copy with
draw modes. With Cursor glow OFF Home already held 220 to 240 fps in every scenario: the light was
the whole cost, and of it the GPU raster (each lit surface re-rasters the tiles under it and every
paint-worklet image in them, about 0.5 to 1.5 ms of GPU-process time per raster task).

Causes, largest first:

1. Lighting surfaces nobody can see (the row under the fold, within 300 px of the CW row). Fixed:
   IntersectionObserver visibility ("The cursor light", PERFORMANCE RULES).
2. The light running during a scroll whenever the pointer also moved (it only held for scroll-only
   frames). Fixed: the hold covers pointer moves and the tick.
3. Settings sheets repainting all their content with their light. Fixed: the overlay layer (R2).
4. Real frost on the CW badges re-blurred on every light frame. Fixed: faux frost on CW cards.
5. 240 light frames a second. Fixed: pacing to at most about 166 (every other frame at 240 Hz).
6. Faint far surfaces repainting per pixel of motion and invisible rings being stroked. Fixed: level of
   detail and the worklet's `VIS` skip.
7. (review) Several lit surfaces per CW card (bezel, track, SxxEyy badge, countdown), so a full CW row
   cost far more than the 6-card harness row. Fixed: only the bezel lights on a CW card ("The Home
   cards"). The poster watch marks and poster tracks keep real frost (the user's round 9 pick; the
   round 12 brief named only the CW badges): a review A/B measured about +15% on the pointer sweep with
   their backdrop off too, which is the next lever if the user wants it.

Before / after (fps = the rAF rate, median of 3 to 4 alternating runs in one page load; before = round
12 as the other agents left it, after = this round; Cursor glow off for reference):

| Page, window | rest | pointer sweep | pointer slow | over rail | over hero | wheel scroll | move + scroll |
|---|---|---|---|---|---|---|---|
| Home 2575 x 1038 | 232 to 239 | 61 to 134 | 63 to 177 | 99 to 147 | 105 to 187 | 141 to 221 | 64 to 212 |
| (glow off) | 240 | 237 | 236 | 234 | 239 | 226 | 220 |
| Home 1600 x 900 | 238 to 240 | 61 to 70 | 68 to 78 | 86 to 107 | | 158 to 215 | 62 to 220 |
| Settings 2575 x 1038 | | 103 to 219 | 133 to 234 | | | 232 to 235 | 89 to 236 |

FINAL, after the review fixes (CW single lit surface, pacing floor 4.5 ms), the reviewer's harness (8
CW cards, poster marks), headed, one session, median of 3 (glow off in brackets; this session's machine
ran faster than the perf pass's, so compare within a row only): Home 2575 x 1038 pointer sweep 199
(239), slow 212 (238), over the rail 203 (239), over the hero 232 (239), wheel scroll 232 (233), move +
scroll 229 (231); Home 1600 x 900 sweep 202 (239), slow 229 (240), scroll 233 (232), move + scroll 232
(234); Settings 2575 x 1038 sweep 238, slow 240, move + scroll 240 (240 each).

The Detail page (episodes panel, overview) already ran at 225 to 240 with the light on and did not
change. Still open, measured (before the review's CW fix, which took the 1600 x 900 sweep over the
cards to about 200): Home at 1600 x 900 with the pointer moving over the cards. The CW and
poster card bezels (rim-only worklet surfaces at `scale(0.94)`) are the cost: with their rim off the
slow sweep goes 73 to 183, and with the worklet drawing nothing at all 66 to 110. Each lit bezel
re-rasters its row's tile, with every other bezel's and badge's worklet image in it. The fix that
worked (a layer per lit bezel) resamples the scaled bezel (see "Measured and rejected" in "The cursor
light"); a next attempt would need the bezel off the scaled card or a cheaper idle rim than a
worklet image.

### The catalog fade during a scroll (2026-12-09)

The user: Home "scrolling ... dropping a considerable amount of FPS (~100-150)" (their recording:
240 at rest, 118 to 160 while wheel scrolling, GPU about 19%). Measured in the REAL dev app over
CDP (3440 x 1392, 240 Hz, Liquid, Cursor glow on, a scripted smooth-wheel scroll of about 6000 px
in 4 s; scratchpad `perf/trace.mjs`, `ab*.mjs`, `an*.mjs`): 166 to 194 fps, a quarter to a third of
frames at 8.3 ms. The renderer MAIN thread was the limit (83% busy; GPU process idle), and its
largest item was Layerize (`PaintArtifactCompositor::Update`), about 2.3 ms on EVERY frame, with a
style recalc every frame whose invalidations were "Animation" on catalog `<img>` and skeleton
elements: ImageLoader's catalog fade (a 1 s WAAPI opacity animation per image and its skeleton,
which runs for cached images too). Rows load their art as they enter view (580 of 580 fades
started on visible images: prefetching further ahead would not hide them), so a scroll keeps about
16 running; each is restyled every frame and joins and leaves the layer list. A/B in one page load,
three runs each: 1 s 185 to 186 fps, 400 ms 206 to 224, 200 ms 210 to 230, none 232. FIX: a fade
that STARTS during a user-driven scroll (`<html data-aura-scrolling>`) runs 200 ms
(`CATALOG_FADE_SCROLL_MS`, ImageLoader.tsx); page switches keep 1 s. After: 225 to 229 fps, 4 to 6%
of frames missed. Never lengthen a per-image animation that rows start while scrolling without
re-measuring this. Smaller items left as they are: HeroBleed's scroll handler (`offsetHeight` and
rect reads, about 0.2 ms a scroll event), `useRowWindow` compute and its React commits.

Every page, cache CLEARED too (the user's ask: test with the poster cache cleared, since loads from
outside the cache behave differently; scratchpad `perf/cold.mjs` clears it the way Settings > Storage
does, `clear_storage_item("image-cache")` plus `bumpImageEpoch`, then scrolls or rests). Warm, every
page scrolls at 205 to 240 fps. Cold, a page holds about 30 visible loading skeletons for seconds, and
the cost was the SHIMMER, not the scroll: a background-position animation repaints each skeleton and
re-rasters its tiles on every move. At rest while posters loaded: Home 151, Library 168, Queue 85 fps
(about 30 shimmering); no shimmer 203 to 217. Queue's cold "scroll" looked slow only because the page
is short: the scroll hit the bottom, `data-aura-scrolling` cleared and the shimmer restarted under a
still-turning wheel. FIX: `steps(48)` over the 1.6 s (30 moves a second, App.css `.image-loader-skeleton`):
at rest 174 to 187 (Queue 85 to 174). The scroll PAUSE stays (the user asked whether it is intended: yes):
running, even stepped, a cold Home scroll fell from 207 to 215 fps to 144 to 161. Rejected, measured: a
transform-driven shimmer (a 400% `::after` translated, compositor only): fine on Queue, but on Home 86 to
90 fps while scrolling, since moving layers under the frost badges and glass force their backdrop passes
every frame.

## The long episode list (2026-12-26)

One Piece in Seasons view mounted 1180 rows and scrolled at 44 fps on a 240 Hz display (real app, release
shell). Lists over 120 rows are now windowed (`src/EpisodeList.tsx`), and ImageLoader's `memory` prop
keeps thumbnails scrolled back to from fading in again. This closes the open issue noted below.

## Containment (CSS `contain` / `content-visibility`, 2026-12-04)

A containment pass for layout and paint work. NOT A RASTER FIX: `contain: paint` is a clip and a
stacking context, never a compositor layer, so it does not change which tiles a lit surface
re-rasters (the round 12 cost above). Only a layer does that, and a layer on a scaled bezel was
measured and rejected. Not yet A/B measured in the harness: measure before building on it.

The rules (every one carries a comment saying what it contains and why overflow is untouched):

| Rule | Where | Contains | Why it is safe |
|------|-------|----------|----------------|
| `.card-contain` (older) | App.css; Home CW and poster cards, Library, Queue, Catalog page, Search grid, History cards | `layout paint style` | Everything that bleeds out of a card (the hover underglow, `cardGlow.ts`) is drawn in the ROW's slots, outside the card. The hover scale and drop shadow are the card's own (not clipped by its own containment). Never put a `fixed` child (a dialog, an inline menu) inside a card: it would be confined to the card. |
| `.cv-auto-hero` (older) | App.css; the Home hero box | `content-visibility: auto`, `auto 480px` | Always at the top of the page; the hero bleed and underglow are siblings, not children. |
| `.aura-window-spacer` | App.css; the row-window spacer (`position: relative; height: totalHeight`) of Library, Catalog page and Discover, and History's windowed list (`VirtualHistoryList`) | `size layout style` | A relayout boundary in Chromium (it needs layout AND size containment on a positioned box that is not a flex or grid item): a row crossing's mount / unmount no longer lays out the page scroller, header and shell. Height is the inline `totalHeight`, width comes from the block parent, so size containment changes no size. No `paint`: edge cards scale, ring and light past the spacer. The grid holds only cards (no `fixed` child possible). |

Considered and REJECTED (do not add containment here without solving the reason):

- Settings sections and sheets (`Section` in SettingsView.tsx, `sheet()`): sections render `fixed`
  z-[200] dialogs INLINE (under the next section), and `contain: layout` / `paint` /
  `content-visibility` make the contained box their containing block (the dialog would cover only
  the section and scroll with it). `content-visibility: auto` would also put placeholder heights
  above a target, so the TOC jump and the settings search scroll (`fastScrollToSettingsEl`, a
  spring writing `scrollTop`) would land off by the estimate error. The sheets' cursor light is
  already an overlay layer (R2).
- Home row sections (`<section data-card-glow-host>`) and Home's row-window spacer: the hover
  underglow is the section's own child and reaches about 66 px past the cards and the section, a
  catalog's View-all popup (`fixed inset-0`) renders INSIDE Home's row-window spacer, and the rows
  are already windowed (no offscreen rows to skip). Home rows and Library once had
  `content-visibility: auto` and lost it: WebView2 left `loading="lazy"` images unfetched in rows
  it treated as offscreen (App.css "GPU layer promotion", "aura-lib-card").
- Library, Catalog and Discover grids and cards beyond the spacer: windowed already, cards contained
  already (Discover's poster card has no `card-contain`; adding it is possible but unmeasured).
- Detail episode TITLES (`content-visibility: auto` on the `line-clamp-2` title, tried 2026-12-04, scoped to
  lists over 200 rows, then REMOVED): measured in the dev app on One Piece's Seasons view (1180 rows,
  30 wheel notches, 3 alternating pairs in one page load), scrolling ran 31.6 fps / 20.9 ms median frame
  with it against 55.4 fps / 12.6 ms without, layout 2439 ms vs 1158 ms per run, and 1.8 vs 6.4 fps at
  4x CPU throttle: every contained title is a relevance target re-checked on each scroll frame. Even
  without it this list relayouts on almost every scroll frame (about 450 layouts per run), a separate
  open issue.
- Detail episode ROWS / items and the thumbs: the hairline between rows sits 3.5 px above the row
  (its `::before`), the Liquid selected row drops a shadow, and a narrow column's date line can
  overflow; the thumbs hold lazy images. Stream rows: few (about 40) and their chip lines measure
  themselves (`fitChipRows`, a ResizeObserver), which skipped content would starve.

DANGERS to check for every new rule (read the real DOM and CSS first):

- `contain: paint` and `content-visibility` CLIP overflowing children: hover cards (portalled, fine),
  card lift / scale, the cursor light's rim and the card underglow, the hero bleed, the Detail
  droplet, focus rings and outlines, dropdowns rendered inline, sticky headers.
- `contain: layout` or `paint` (and `content-visibility`) make the element the containing block for
  `position: fixed` descendants and create a stacking context. Inline `fixed` dialogs live in
  Settings sections, Home's row window (the View-all popup) and modals inside page scrollers.
- Layout containment turns a child's overflow into ink overflow: it no longer extends the
  scroller's scroll area.
- Size containment collapses a box whose size comes from its content (shrink to fit parents, flex
  `items-center`, an auto height). Only with an explicit height and a block width.
- A containment boundary between a backdrop-filter element and what it samples can change the
  backdrop (a Backdrop Root); keep it off frost / glass ancestors.
- `content-visibility: auto` needs `contain-intrinsic-size: auto <size>` near the real size, or the
  scrollbar jumps and rect-based landing (season landing, settings search, TOC) misses; and it
  must never hold lazy images in WebView2 (above).

How to A/B (the old `cost.cjs` is gone from disk; the Vite harness in scratchpad
`8da75c30-.../scratchpad/h/` (`common.cjs`: `open(b, { page, view })`, views `library`, `discover`)
renders the real views): alternate an override inside ONE page load, never across launches
(`.aura-window-spacer{contain:none!important}`).
The harness has no Detail view: a Detail rule needs the real dev app
(`$env:AURA_CDP_PORT=9333; pnpm tauri dev`, Playwright `connectOverCDP`, `scripts/screenshots/README.md`).
Spacer: Library with 500+ items, wheel scroll through many row crossings, DevTools trace: the
`Layout` events' root should be the spacer and their total time per crossing drop.
