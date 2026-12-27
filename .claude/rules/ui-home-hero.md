---
paths:
  - "src/HeroCarousel.tsx"
  - "src/heroSource.ts"
  - "src/HeroBleed.tsx"
  - "src/bleedTint.ts"
  - "src/heroAmbient.ts"
  - "src/heroBackdrop.ts"
  - "src/styles/glass-hero.css"
---

# The Home hero: bleed, underglow, title tint

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## The Home hero (`HeroCarousel.tsx`, `HeroBleed.tsx`, `heroAmbient.ts`, `styles/glass-hero.css`, round 9)

Both materials (it is layout, not material). Every large soft gradient here is a dithered SVG image
(`heroAmbient.ts`, the same full-range-plus-noise-in-one-composite technique as the cursor light), held
as a blob url and revoked when dropped.

- HOME'S TOP EDGE IS THE TITLE BAR (2026-11-25; the user: "a thin bar under the window title bar
  that's persistently there"). Home's page scrolls UNDER the floating search bar, so App's
  `PageColumn` pulls Home's column up through the body's 12 px `p-3` (`marginTop: -12`) and HomeView
  adds the 12 px back inside (bar container `pt-7`, rows and results `pt-[78px]`): nothing moves at
  rest (harness: bar 64 to 106, hero top 122, as before), and the scroller's clip edge is the title
  bar's bottom (36) instead of 12 px below it, where the hero and the rows used to vanish and leave a
  band of bare background. A change to the body padding moves this margin with it.
- A row seeded from `ROW_MEMO` (marked `revalidate`) counts as pending with no items for the hero, and
  while any manifest is outstanding, all-empty rows do not mean "no hero".
- SOURCE AND SLIDES (`src/heroSource.ts`, HomeView, 2026-11-22; the user: on loading or returning to
  Home "the hero banner rapidly cycles/flickers through multiple slides in quick succession before
  settling", art and bleed jumping). The carousel never stepped its index on load: it was REMOUNTED,
  each time at a new slide 0 with its own palette, bleed and underglow, because HomeView took "the
  first row with items" on every render and keyed the carousel on it. Rows answer in completion order
  (four requests in flight), so row 2 then row 1 then row 0 each took the hero in turn; every row
  rebuild (`addons` is a new array at warm start and again after the account sync, a manifest
  refresh, a settings tick) set the rows to `[]`, unmounting the hero and its bleed, then mounted it
  again; and a pinned hero catalog showed the first row's items until its own answer came. The rules
  now (node-checked, `settledHeroRow` / `nextHeroSource`):
  - The default source is the first row with items, decided only once every row BEFORE it has
    answered (a walked row counts), or `HERO_SETTLE_MS` (1.2 s) after the build's first row with
    items, whichever is first. Most loads decide at once (row 0 answers first).
  - One build, one hero: a later answer in the same build never replaces the latched source (a slow
    row 0 that answers after the grace does NOT take the hero over).
  - A rebuild keeps the hero up (and its bleed) until the new build decides; the same row with the same
    title ids keeps the very same object, so the carousel neither remounts nor re-renders. Only a
    build that settles on ANOTHER source (a Home Catalog Sources change) remounts it, once.
  - A pinned catalog shows nothing until its own answer (tagged with the catalog it answers, so a newly
    pinned catalog never shows the previous pin's slides); the first row never stands in for it.
  - Returning to Home: `HERO_SOURCE_MEMO` (the last source, one entry) puts the hero up on the first
    frame, and HeroCarousel's `lastSlide` (one entry, by source) starts on the slide it was on.
  - The first slide is the carousel's INITIAL state, so it mounts at full opacity with no cross-fade
    (`prevIndexRef` starts on it); only a later index change fades. The bleed and underglow follow the
    shown slide only.
  - Auto-advance (22 s) runs only while Home is seen: not hovered, window not hidden, and not
    `paused` (App passes `heroPaused` while a Detail page is open or playback is active; HomeView
    stays mounted under both).
- 18 px corners (`rounded-[18px]`) and a BEZEL instead of the old 1px white border: `.aura-hero-bezel`, a
  rim-only light surface over the art (idle 0.15 / 0.06 / 0.12, lit by the cursor light).
- ONE CLIP FOR THE GROUP (`.aura-hero-box`, `clip-path: inset(0 round 18px)`, round 19; the user: "the
  corner of the hero item also appears to have a feint black outline", 48.png). The box's rounded
  overflow clip rounds each child on its own, and the art, the slide vignette (0.78 at the edge), the
  bottom gradient (0.7) and the legibility ramp (0.55) each cover an antialiased corner pixel by the
  same fraction, so the page under that pixel was multiplied down once per layer: a ring darker than
  both the page and the rim. The clip-path composites the group first and clips it once. Measured
  (outer antialiasing band, 0 to 1 device px outside the 18 px arc, minus the page with the hero
  hidden, mean / worst): -3.7 to -10.6 / -18 to -40 before at every corner, both scales, pointer out
  or near; -0.2 to -1.3 / -1 to -10 after. Nothing more than 1.5 device px inside the edge changes (0
  levels: art, scrims, bezel, rim); the straight edges are identical at 100% and only the partly
  covered edge row lightens at 125% (-2.6 to -1.0 on the transparent window); the arrows (their own
  backdrop pass inside the clip) are unchanged. Keep any new dark layer inside the hero under this
  one clip.
- Dominant colours (`heroPalette`): the current slide's art read back through the loopback resize proxy.
  The art is cross-origin, so it is read from `http://127.0.0.1:11471/img`, which now reflects the
  WebView's own origin in `Access-Control-Allow-Origin` on the image bytes (`img_proxy.rs` through
  `streaming::add_cors`; the degrade redirect never carries it). Fetched at the SAME url the hero shows
  (the proxy's disk cache answers; nothing goes upstream twice) with `cache: "no-store"` (the `<img>`'s
  cached copy has no CORS header), shrunk by `createImageBitmap` off the main thread to 60 x 24 and
  averaged on the mockup's 15 x 6 grid: left, centre, right, top (made vivid: saturation at least 0.55)
  and the raw middle. LRU of 32 urls. A url that is not the proxy's (or a read that fails) gives no palette:
  no bleed, a neutral contact shadow. The carousel keeps the previous slide's palette only while the new
  read is pending, then clears it on a null (never the last slide's colours on an unreadable one).
- UNDERGLOW (`useUnderglow` in HeroCarousel.tsx): a contact shadow (raw middle x 0.22, alpha 0.55, a box
  inset 14 px at the sides, 24 px from the top, 20 px past the bottom, sigma 26) plus a coloured halo (the
  vivid centre, alpha min(0.3, bleed x 1.4) = 0.28, the hero box at sigma 62), one image, behind the hero
  at `z-index: -1` (so it is under the rows below too), reaching 110 px past each edge, less where the
  page scroller's clip box is closer. EVERY side fades to 0 at the image edge (round 11): a side with
  the full pad over its outer 0.6 x pad (`FADE_K`, smoothstep, the look within 44 px of the hero
  unchanged), a side short of the pad over all of its room. The halo (sigma 62) is still about 4% of its
  peak at 110 px (1.8 sigma), so a plain image edge there drew a hard 1 to 2 level line in the soft
  light: vertical in the gap between the rail and the hero, horizontal between the row cards under it
  (the round 11 "slight bit of banding just next to the hero" report; measured on the user's screenshot
  and in the harness at 2575 x 1038 DPR 1, 2060 x 830 DPR 1.25 and 3456 x 1393: a 1 level red step
  across the whole hero height before, none after). The dither was never the problem there (noise at
  device resolution at both DPRs, median identical-pixel run 4 px). A soft image that ends inside the
  page must reach 0 at its own edge, never stop at a fixed pad. The same function draws the Home cards'
  hover glow, so it got the fade too (accepted: on a card the fade starts 26 px out, where the halo is
  already under a quarter of its peak; before it, the card glow ended in the same hard 66 px line).
  If a per-caller fade is ever wanted, pass a fraction instead of the shared `FADE_K`. Two
  layers crossfade on a slide change (CSS animations on mount, no state flip).
- AMBIENT BLEED (`HeroBleed.tsx`, the user's 20%): up to six large soft glows (centre, left under the
  rail, top, right, and a flank glow each side when the hero leaves more than 200 px: the mockup's
  `bleedGlows`), ONE viewport-sized image (the glows are SUMMED, `mix-blend-mode:
  plus-lighter` inside the filtered group, as the mockup's straight sum; over-compositing read 10 to 15%
  weak where they overlap), in a fixed layer portalled into `.aura-app-shell` as its LOWEST layer
  (`z-index: -2` in the shell's stacking context: under the title bar, the rail, the page and the hero
  underglow at -1; the shell itself stays transparent). VISIBLE ON EVERY THEME since 2026-11-22 (the
  user's call): it used to be portalled to `<body>` at -40, where the opaque `--ln-bg` that html,
  body and #root paint covered it on every theme but Mica (Haze showed about 30% of it through its
  0.45 page), while the rail and search bar crops and the row-title tint still showed it: the rail
  read teal on a brown Ember page. Measured (harness, 1600 x 900, Liquid, gap between the rail and
  the hero, luma shown minus hidden): Mica +27 (unchanged), Haze +9 to +31, Midnight 0 to +35, every
  tinted theme 0 to +31 to +32; above the hero +16 (Mica) / +19 to +21; no banding (identical-pixel
  runs 3 to 4 px, Midnight included); Home pixel-identical otherwise. One strength for every theme:
  Aura has no light theme, and on the darker pages the result stays below Mica's absolute level
  (gap rgb 30,54,57 Ember, 18,46,52 Midnight, against 43,71,81 Mica). Two layers crossfade (900 ms, the `ease` curve) on a slide change,
  each layer's opacity written by HeroBleed from ONE clock that also drives the corner patch (round 19:
  a CSS transition here against a script-timed patch differed by up to 4.5 levels mid-fade); the
  layers' opacity also carries the scroll fade, which falls to 30% as the hero scrolls away (0.02 steps, about 35 writes per long
  scroll). Hidden under `html.playing-video` and on High Contrast; exists only while the Home hero
  does. While a bleed image shows, the app-wide spectral sweep (`.aura-ambient`, AmbientAura) is dimmed
  to 30% (`.is-under-bleed`, a class on the one sweep element, 900 ms fade): at full strength it turned
  the A rail violet-grey (measured, review round 9); the bleed is Home's ambient colour.
  LEAVING HOME (2026-11-24; the user: the switch back to the theme colour was jarring): the bleed no
  longer vanishes with the page. HeroBleed's layout-effect cleanup copies its root into the shell beside
  the original BEFORE React removes it (so a passive cleanup flushed after a paint shows no gap), and the
  passive cleanup fades the copy out over `LEAVE_MS` (900 ms, `ease`, the sweep's own return curve) by
  scaling only the scroll-fade factor, so the page layers, the rail's face crop and its patch move
  together; holes are re-cut for the rail alone. A StrictMode re-run (original still connected), reduced
  motion and the player drop it at once. A new HeroBleed (back to Home mid-fade, or the carousel
  remounted on a new source in the same commit, counted by `mounted`) takes the shared state over BEFORE
  its first build (`handOver`: the old teardown runs then, never later), and the copy keeps fading only
  its own two layers under the new bleed. Never let an old instance's teardown run after a new one
  painted: it clears the rail's face, every patch, the tint and the sweep dim (review 2026-11-24).
  OVER THE HERO ART (2026-11-24; the user: the search bar "looks off now when on top of the hero
  item"): the bleed lies under the hero, so a marked element the page scrolls the hero up under has
  no bleed around it to continue, and its face crop and corner patch drew a flat slab of the bleed's
  colour over the art. Scaling them by the share over the art failed across the hero's top and
  bottom edges (part of the bar over the bleed, part over the art: one background layer cannot
  follow that line; the user's video showed a flat dark bar half over the bleed). So an element that
  overlaps the hero takes NO hole, face crop or patch at all (`measureOverHero`): its glass reads the
  real page, as any glass does. The area (since 2026-11-25; the user still saw "very faintly the
  sharp corners next to the search bar when scrolling slowly near the hero item") is the hero, its
  underglow's reach (`UNDERGLOW_PAD` past each side, up to the top of the page content where that
  is nearer) and EVERYTHING BELOW, down to the scroller's bottom. The corner patch is exact only
  where nothing but the bleed lies under the element: it paints the bleed OVER what the page draws
  there, where the page draws it UNDER (the underglow at -1, the rows). At rest the search bar
  already sits in the underglow, so its box corners showed the underglow's shadow painted over: a
  sharp-edged corner off by about 1 level, up to 4, growing as the hero came up (scratchpad
  `sbv/r3`). With the area running on below, there is no switch back over the rows either (an area
  ending with the underglow switched back over the first row's posters, an 8 level one-frame step,
  `sbv/r2`). In practice the Home search bar is now ALWAYS real glass (every scroll, 1100 x 700 to
  2400 x 1300); only the rail, outside the scroller, keeps its hole. The price, measured at rest:
  the bar's face shows 1-level contours where the face crop showed dither (row-averaged residual
  rms 0.05 against 0.2), against the corners' 4. With the hero GONE (the leave fade) a marked element
  is over content too: a search swaps Home's rows for its results and the bar STAYS, so the fade had cut
  it a hole at its focused width and painted its patch, and as the bar narrowed to its rest width the
  hole showed as a dark box either side for 900 ms (2026-11-25, the user: "the search bar leaves behind
  rectangles when something is actually searched"). Each switch re-cuts the holes
  and repaints the face in the same call, and finishes the element's box-shadow transition
  (`snapShadow`: the drop shadow moves between the element and its patch child in one frame, and the
  200 ms transition showed it missing, then doubled, for about 100 ms). Measured (scratchpad `sbv`,
  Liquid, mica / ember, 100 / 125%, 2 px scroll steps): the straddle follows the real backdrop (a
  smooth vertical blur, no slab); the switch is a 2 to 4 level tint step in one frame, the size of the
  ordinary scroll steps there; no seam outside the ends.
- Banding under fixed glass: a glass surface over the bleed blurs its dither away and rounds the smooth
  result again (measured with no cut: runs of identical pixels 180 px inside the rail, 120 to 250 px in
  the search bar). So, as the mockup: the bleed is CUT OUT (holes in the bleed layer's mask, one per
  element: rectangular since round 18, see the corner patch below) under every fixed glass surface marked `[data-glass-bleed]` (the Home search bar) and the rail
  (`[data-aura-rail]`), and the same image is drawn in that surface's face instead: its `--lg-bleed`
  background layer (`background-attachment: fixed`, so it lines up with the bleed around it),
  cross-faded to `--lg-bleed-face` (Liquid 0.7, Frosted 0.33: about 1 - tint) x the scroll fade x 0.3
  while a `[data-glass-bleed]` surface holds focus (the search bar rises over the search dim, so the
  bleed around it is dimmed). The RAIL never takes the 0.3: it sits under that dim. Keyed on
  `:focus-within` alone, a click on a rail row (it focuses the row) dropped the rail's crop to 0.3 until a
  click elsewhere blurred it: the rail went darker and lost the hero tint (interior 66,53,53 to 47,44,50
  Liquid; the round 11 report). Through a slide change the crop is TWO layers, the new image over the
  old (new at a x m, old at a (1 - m) / (1 - a m): exactly the cross-fade's mix), NEVER one
  `-webkit-cross-fade(old, new)` (2026-11-24; the user: the menu and search bars "flash occasionally,
  quite consistently, when the hero item is being switched"). Chromium paints a cross-fade as NOTHING
  while either image is not ready, and every bleed image is a fresh blob url, not ready on its first
  frame (a minimal page: 0 against 140, ten of ten; decoding it first through an `Image` fixed that
  test but the async swap it needs reproduced the flash in the harness, two of six). So the rail and the
  search bar lost the whole bleed for a frame or two and showed the bare face over their hole (both at
  the same luma, 41 / 43 against 57 to 65, in the user's 3440 x 1392 video). As layers, an image that is
  not ready empties only its own layer, near 0 at the start of a fade (scratchpad `h/flash.cjs` +
  `flashana.py`, `h/xf2.cjs`, `h/xf3.cjs`). The page layers and the corner patch were always layers.
  A NEW IMAGE WHILE A FADE RUNS WAITS for the fade to end (only the newest one is kept, the others
  released), never replaces a layer mid-fade (2026-11-24; the user: "a sudden shift in color instead of
  a gradual fade-in", every time on Avengers: Endgame, whose palette landed a moment after the slide:
  its logo arrived late too). With two layers the new image went on the back one, which early in a fade
  is the OUTGOING image, still mostly shown, so it was swapped in place: in the user's video 26 to 29
  levels in one frame about 0.75 s after the slide changed; harness, two changes 150 ms apart, one frame
  carried 24.7 of a 32.8 level shift (rail 18.6), 300 ms 13.7; after, the largest step at any gap is 5
  (rail 3.5), an ordinary fade frame (scratchpad `h/jump.cjs` + `jumpana.py`). While an image waits,
  the running fade FINISHES WITHIN `HURRY_MS` (200 ms, linear from where it is): waiting out the whole
  fade made the bleed trail the slides by up to 0.9 s each when clicking through them (the user: "the
  delay seems to still be happening, somewhat inconsistently"). Harness: two clicks 150 / 300 ms apart
  and five 400 ms apart settle 0.89 to 1.02 s after the LAST click (one fade), largest frame step 6 to
  8.6 at the screencast's rate (scratchpad `h/rapid.cjs` + `rapidana.py`).
  THE NEIGHBOURS' PALETTES AND LOGOS ARE READ AHEAD (HeroCarousel.tsx, on every slide change, both
  neighbours; 2026-11-24, the user: on Endgame the bleed "seems to be pausing to wait for the logo to load
  before applying"). The palette was read only once a slide was current, from its art fetched again then
  (`no-store`), so a slide whose art was slow kept the LAST slide's bleed until it arrived (the video:
  about 0.5 s, released with the art and the logo, which was also fetched only then). Harness, art
  delayed 800 ms: Next to a warmed neighbour starts the bleed in 9 to 29 ms, a dot jump to a slide never
  next to the current one 830 ms (scratchpad `h/lat.cjs`, `ART_DELAY` in `h/common.cjs`). A dot jump
  still waits for its art.
  HERO LOGOS ARE LOADED AT THEIR SHOWN SIZE (`sizedLogo`, posterSize.ts: the TMDB `wNNN` rung covering
  440 CSS px x the display scale, w500 up to 1.5x that, `original` only past it; never the resize proxy,
  which re-encodes to JPEG and would lose the alpha). That, not the palette, was the rest of the Endgame
  lag: its TMDB `original` logo is a 7795 x 2877 PNG (10.7 MB, 22.4 Mpx) shown 96 px tall, and decoding
  it held the first frame after its slide change 327 to 344 ms with the main thread IDLE (long animation
  frame: `blocking 0`, about 30 ms of script; every other slide 9 to 46 ms), worst from two slides away
  (its decode had been dropped). Its w500 is 500 x 185 RGBA, 159 KB; the user confirmed the lag gone.
  Diagnosis notes for next time: timing logs printed straight to the DevConsole made IT re-render and
  scroll inside the measured task (buffer them and print later), and a DevTools recording missed the
  stall entirely (switching to DevTools also fires the focus library reload, about 277 ms of whole-app
  render in dev, a separate cost). Measured with the cut: rail 12 px, search 9 to 15 px, the open
  bleed 6 px, the underglow 4 to 5 px. Holes follow the elements (ResizeObserver, resize); a menu that
  opens over the bleed is not cut (accepted).
  HOLES FOLLOW POSITION, NOT ONLY SIZE (round 17; the user: "this weird black section of the search bar
  that appears sometimes ... it disappears when the hero item switches, and going back to the item it
  occured on does not make it appear again", 45.png: a dark crescent past the bar's rounded right end).
  A hole is cut from the element's rect and re-cut only on a window resize, a marked element resizing,
  the marked set changing or a slide build. The Home search bar can MOVE at the same size: its column is
  capped at `--hero-max-w` and centred (`mx-auto`) inside a container whose right padding is 36 + the page
  scrollbar's width (HomeView), so when the rows fill the page and the 10 px scrollbar appears, the bar
  slides 5 px left. The hole stayed where it was cut, and the strip between the bar's real end and the
  hole's end showed the window behind (no bleed there, and no glass either: it is OUTSIDE the bar's
  border box, so the sliced lens was never involved). Any slide change re-cut it, so going back to the
  same slide showed nothing. The order that leaves the right-end crescent is the common one: the first
  palette arrives (hole cut) before the rows make the page scroll. Fix (`HeroBleed.tsx`): the
  ResizeObserver also observes every ANCESTOR of each marked element up to the bleed's host
  (`.aura-app-shell`), content box, so a padding change fires: whatever moves a marked element without
  resizing it resizes one of them. Measured (scratchpad `r17/hole`: `repro2.cjs` cuts the holes with
  the scrollbar hidden, then lets it appear; Playwright's `--hide-scrollbars` default dropped, or the
  scrollbar is 0 px; 1600 x 900, 100% and 125%): hole minus bar 5 px on both sides and a 5 px dark strip
  (luma 31 to 35 against a page of 57 to 58, on black as the transparent window shows it) before; 0 px
  and no strip after. Cost: nothing new (`cost.cjs`, clip-path changes: idle 0, wheel scroll 0, pointer
  sweep 0, focus morph and blur 94 against 97 before, the bar's own per-frame resize). A new surface
  marked `[data-glass-bleed]` that can move by a TRANSFORM (which no ResizeObserver sees) must re-cut
  the holes itself.
  THE CORNER PATCH (round 18, reworked in round 19; the user, after round 17: "I still notice the clear
  light band in the app on some surfaces, primarily the menu bar, settings panels, and the search bar. Is
  it not possible to get rid of it entirely without compromising some of the glass effect?"). The last of
  the band on Home was the HOLE's shape: rounded like the element, while backdrop-filter reads the
  element's whole rectangular border box, so the bleed in the four box corners outside the radius (+16
  to +17 there) was in the backdrop and the 20 px blur pulled it into the ends (removing the page bleed
  or the bar's backdrop-filter made it flat; removing its face copy of the bleed or the refraction did
  not). A plain rectangular hole would show the transparent window in those corners. So
  (`HeroBleed.tsx` cutHoles, `glass-hero.css` "The corner patch"):
  - The hole is rectangular, and the element paints the bleed back itself where its face does not cover
    the hole (an element's own painting is never in its backdrop): two empty CHILDREN HeroBleed puts
    first in the element, z-index -1, `.aura-bleed-patch` (the same fixed image at the page's strength,
    its box the hole, masked to the four corners outside the radius, with the edge's own one device px
    antialiasing ramp, and a band per side out to the hole's edge) and over it `.aura-bleed-drop`, the
    element's drop shadow, so it still lies OVER the bleed there (the element's own `box-shadow` keeps
    its insets and `--lg-ring`). Their values are their own inline styles, written only on change.
    Shown only while HeroBleed marks the element (`data-bleed-patch`: ANY page layer still showing, so
    through a fade OUT to no bleed too; clearing it on that fade's first frame left the box corners and
    band black for 0.8 s, -27 levels; a fade in from no bleed runs the same eased clock, never at once) and not on
    High Contrast or over the video, where the element paints exactly as before, shadow included.
  - The patch image is the page bleed's two layers, stacked as the page stacks them, each at the very
    opacity the page layer has (crossfade times scroll fade), from the one clock above. The search
    bar's patch follows the search dim with `filter: brightness(0.3)` on `.is-open` (same 220 / 340 ms
    ease-out as the dim): brightness keeps the alpha, so patch over the dimmed page equals the dim over
    the bleed (opacity left the page's share undimmed: +8 to +10).
  - THE PAGE BLEED'S MASK IS A UNION OF PLAIN RECTANGLES (mask layers add as source-over): the layer
    minus each hole, as bands between the holes' edges. Never a hole EXCLUDED from a full-layer image
    (round 18): Chromium composites that mask soft and a fraction of a pixel wide at 125%, 26% of the
    bleed missing from the device column just outside the rail's hole (-6.3 levels on the transparent
    window, -3.8 mica, +3.9 light, the round 19 audit) and 3% from the row outside every top and left
    edge. A clip-path is softer still (75 / 25% edge rows, a quarter pixel off). Rectangles on whole
    device pixels come out exact.
  - Its hard part runs from the painted box out to at least 1 CSS px past it (the blur also reads a
    partly covered edge pixel and, at 125%, one more: +1.4 to +2 levels with the hole on the box's outer
    pixel), on a grid whole in CSS and device px (`pixelGrid`); each band runs from the hole's edge to
    the INNER of the CSS px and device px snap of the box. (The first round 18 cut ended on the box's
    outer pixel with no band: the rail's top is at 103.5 px and painted from 104, so row 103 was painted
    by no one, a BLACK LINE along the rail's top on the transparent window, -26 to -30, the user's 47.png.)
  - At 100% and 200% the page bleed and the patch meet on a HARD edge: both land on the same device
    pixels (measured with both painted white: they never overlap and never leave a gap) and nothing
    outside the shape changes. At 125%, 150% and 175% the element's composited layer has a fractional
    origin (its drop shadow's reach decides it, a whole number of CSS px) and is drawn resampled a
    fraction of a pixel off: a hard edge there left a -7 to -15 level row (the patch's first row).
    So there the two cross-fade over 4 px (`FEATHER`), one ramp per axis across the whole hole box
    (the patch's two intersected, fx x fy; the page's two added, 1 - fx x fy, exactly its complement):
    two pieces of the patch meeting inside the ramp left a -4 row where they met. Moving the layer onto
    whole pixels would sharpen the element's own face and border too, which it has always been drawn
    without, so it stays.
  - Cost: CHILDREN, NOT ::before / ::after. Round 18's pseudo pair cost +54 ms of style per focus and
    blur cycle and +25 to +35% at idle, on a pointer sweep and on a slide change: a pseudo-element is
    styled again whenever its element is (the cursor light writes the rail's and the bar's inline style
    about 24 times a second; the bar's width morph every frame), and every pseudo-element here is costly
    (the `*, ::before, ::after` base rules); even with `content: none` the cost stayed. Children are
    restyled only when the element's INHERITED style changes. And NOTHING in them may say `inherit`
    (the drop shadow's radius is written as a value): one child inheriting a non-inherited property makes
    Blink restyle every child of the element whenever the element restyles (+30% per focus and blur;
    the input's inner editor restyled every frame). The geometry is written only when a value changes,
    and not while only the width moves FAST (the focus morph: the patch keeps its reach and the hole
    follows it, on whole device px; an exact cut 150 ms after the last frame); the page mask is written
    only when its string changes. Two rules from the user's "black line at the left side of the search
    field when unfocused" (2026-11-24, a video: -7 levels in the column beside the left rim for about
    170 ms after the bar came to rest, -25 on its first frame): (1) the cheap cut's hole is rounded to
    whole device px (a fractional hole edge left a column the page's rectangles only partly cover: a
    seam beside the end, -3.8 mean at a 1366 px window, 125%); (2) once the left edge moves under 1 CSS
    px between frames (the spring's tail, about 100 ms that reads as still) each frame takes the exact
    cut, or the patch keeps the corner arcs cut for the open bar (the line at a 1280 px window). After:
    outside the bar within 0.5 of rest, two frames after `transitionend` (1280 / 1366 / 1440 / 1500,
    mica / transparent / light). It shows only when the open and closed bar sit on different 4 px grid
    phases at 125%: at 1600 the column is such that they match and nothing differs (scratchpad
    `h/tend.cjs` + `tcmp.py` / `tout.py`, `h/tl.cjs` for the per-frame timeline).
  Measured (round 19, scratchpad `r20`: `cap.cjs` + `ana.py`, `cov2.cjs`, `abl.cjs`, `ext.cjs`, `ext2.cjs`
  + `slideana.py` / `blurana.py`, `hc.cjs` + `hcana.py`, `heroring2.cjs`, `costq.cjs` / `focabl.cjs` /
  `trace.cjs`; Home, contents hidden; mica on a transparent window, mica, red-brown, bright, light; 100%
  and 125%; pointer out, far, near the bar, near the rail, bar focused; Liquid and Matte; against the
  pre-round-18 code and the round 18 tree):
  - Leak (shot minus the page bleed hidden, inside): 0 on the rail and the bar's ends and corners at both
    scales in every pointer state, Liquid and Matte (before round 18 up to +5.6 R); the bar's top and
    bottom sides keep their pre-existing +0.6 to +1.6 (the same before round 18).
  - Outside the shape (shot minus no hole and no patch): at 100% the straight sides 1 to 14 px out are 0
    (round 18's feather: -0.5 to -2.3); the corners and the first row past the bar's box single pixels of
    +-2 to 3 (+-1 to 2 along a side); the rail's top edge row -1.2 (pre-round-18 -13.3, the half row). At
    125%: the round 18 column at the rail hole's right edge gone (-6.3 to -1.2 or better on every page);
    the feather a smooth -2 at most on the transparent window, -1.5 on opaque pages; the first row past
    the rail's top -5.2 (pre-round-18 -13.4); the first row past the bar's top -8.0 (-7.1, pre-existing
    pixel snapping); Matte the same within 1.
  - High Contrast at 125% (round 18: the rail's top rows 16 / 77 / 30 -> 0 / 93 / 30): identical to the
    pre-round-18 rows and top corners on Home and Settings, Liquid and Matte; Settings identical (2 at
    most) on every page; the rail's top corners on Home differ by +0.6 to +1.6 mean, the dark fringe the
    old rounded hole left there (the patch fills the half row).
  - Slide change (the patch's corner minus the page, each frame against its settled value): within
    +-1.3 at both scales (pre-round-18 +-1.2; round 18 -4.8 on the first frame, +-3.5 mid-fade).
  - Focus morph: hole and patch within 0.016 px of each other in every frame; against pre-round-18
    outside the bar at most +-3.6 at 100%, -5.7 / +5.5 at 125% from t0 to t80 (round 18 the same),
    settled by 250 ms; blur morph (dim timer held) within 0.4 of pre-round-18 in every frame. The
    round 17 crescent (5 px slide) and window resizes: holes and patch follow, mismatch 0.
  Interleaved cost (`costq.cjs`, 4 rounds, style ms, pre-round-18 / round 18 / round 19): idle 3 s 92 /
  126 / 91, wheel 266 / 282 / 274, pointer sweep 245 / 321 / 254, focus and blur x3 177 / 369 / 198
  (task 1096 / 1224 / 1180), two slide changes 277 / 474 / 236 (task 939 / 1177 / 784: the crossfade now
  writes the patch once per frame on two small children instead of restyling the elements twice).
