---
paths:
  - "src/glassGlint.ts"
  - "public/aura-glass-rim.js"
  - "src/glassStyle.ts"
  - "src/GlassStyleSetting.tsx"
  - "src/reducedMotion.ts"
---

# The cursor light, the rim worklet, text light and banding

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## The cursor light (`src/glassGlint.ts`, `public/aura-glass-rim.js`, round 9)

The user's round 9 pick (the A direction of the round 8 mockup), replacing round 7's accent "rolling
hill" Gaussian on the hovered element only. Both materials, gated by Cursor glow (`glassCursorGlow`)
and never on High Contrast (`<html data-glass-glint-mode>`).

- REACH: every light surface within `--lg-rim-r` (300 px) of the pointer is lit (the distance to its
  box), not only the hovered one. With hardware acceleration off (`<html data-glass-gpu="off">`,
  stamped by glassStyle.ts from the same gpuOff fact as the Liquid fallback) only surfaces whose box
  holds the pointer light, and there is no dispersion.
- INTERIOR light (glass panels and controls; never rim-only surfaces): a WHITE radial of radius
  `--lg-rim-r` at the pointer, peak `--lg-light-peak-ctl` / `--lg-light-peak-panel` (both 3.5%), falling
  linearly to 10.7% of the peak at 0.6 R and to 0 at R. `--lg-glint-c` is `#fff` (round 7's 60% accent
  mix is gone). The pointer may be outside the element, so the light spills in from the near edge.
- RIM light: the `aura-rim` CSS paint worklet (`public/aura-glass-rim.js`, plain JS in `public/`
  because the CSP allows worklet modules from `'self'` only; glassGlint.ts registers it). Round 12 (the
  user, 39.png: passing over nav items or the search bar "can feel slightly like a bright hover
  highlight ... keep the interior fill very restrained and let the thin outer rim catch a crisp,
  directional specular glint while internal glass remains cool, dark, and refractive"): three lights,
  everything x `--lg-rim-peak` (0.46; 0.36 until 2026-11-24) x `--lg-glow-edge-k` (Edge highlights, default 1.25) x the fade.
  - The GLINT: a tight radial (`CORE_R` 0.2 R, 36 to 84 px; `CORE_PROFILE` 1, 0.78 at 18%, 0.32 at 45%,
    0.08 at 75%, 0) centred on the rim point NEAREST the pointer (projected onto the rounded outline,
    arcs included), so it slides along the edge facing the pointer and stays crisp at any distance;
    strength (1 - d / R)^2 with the pointer's distance d to that point. With the pointer INSIDE the box
    it is centred on the pointer, radius grown by d: every edge equally near catches it (both long edges
    of the search bar, not whichever side won a tie) and it fades deep inside a big panel (both agree at
    d = 0). Cool white (232 241 255). Its soft inner side is a HALO at 12% (`HALO`, none on a box under
    12 px) on the one device pixel right inside the hairline (round 14; it was a 1 px ring 2 px in, beside
    the 1.5 px band, see "The rim is a hairline" below).
  - The TAIL: round 11's radial at the pointer (radius R, `TAIL` 0.34 of the peak, `TAIL_PROFILE` 1, 0.5
    at 0.3 R, 0.2 at 0.6 R, 0 at R; 240 245 255), and the BOUNCE at the mirrored point (0.7 R, `BOUNCE`
    0.24, 0 at 70%).
  - Chromatic dispersion (`--lg-disp`, inherited, 0 with the GPU off): a red (255 70 90) and a blue
    (70 150 255) copy of the GLINT only, at `DISP` 0.805 (0.7 until 2026-11-24), offset one device pixel (round 14; was 1.6 px,
    which put the fringe 2 and 3 px in) either way along the pointer
    direction (`--gnx` / `--gny`), under the white one: BLUE inward on the lit side, red outward. A
    background cannot paint outside the border box, so only the inward copy shows on each side (the
    mockup's drop-shadow also fringed outward); with red inward the lit edge read magenta-white where the
    mockup's reads blue (review round 9).
  BUMP (2026-11-24; the user: "the edge glow got toned down a bit during one of the last couple passes
  and the chromatic lensing isn't as visible / at all visible anymore", without the light band back).
  No strength had changed since round 12: the loss was geometric (round 12's 60 px glint, round 14's
  one-pixel hairline, which halved the summed light at 150%) and the blue copy sitting under the white
  on the outer pixel. Peak 0.36 to 0.46 and DISP 0.7 to 0.805, LIT terms only. Measured (harness,
  search bar, rail, a Settings sheet, the bar with the pointer inside; mica and a light page; 100 and
  125%; scratchpad `h/rimtune.cjs` + `rimtune.py`, tables in `h/rimtune/`): glint +20 on mica (+89..104
  to +111..125), +9 on light; blue B-R about 1.8x (mica) and 2.1x (light); still 2 device px, nothing
  2+ px in; px1 (blue + halo) +38 on straight edges, +41 on the mica sheet at 100%, under half of px0;
  idle identical on every shot. Rejected, measured: dispersion at 1.4x (px1 +44 to +48, over round 14's
  +40 band level), the copies drawn OVER the white (strongest colour, but the light-page glint fell from
  +40 to +15..28) and a 2 device px offset (a third lit pixel: round 12's fringe back). Blue on px1
  always brightens it (the blue's luma is about 140), so peak x DISP-share of about 0.53 is the ceiling
  within two pixels. "Chromatic lensing" here is this fringe: the lens refraction displaces every
  channel by one map (no colour split), and the coloured caustic pickup WAS the light band (round 16).
  Measured (harness, dark Mica stand-in, before = round 11 at its 1 / 1 tune, after = round 12 at the new
  defaults, luma): the rail's right edge with the pointer on the Library row 109 to 99, and 89 to 69 at
  120 px along (the light concentrates where the pointer is); the search bar with the pointer inside it
  top / bottom rim 144 / 147 to 145 / 150 near the pointer (both long edges now) and a darker rim
  elsewhere; the rail pill shows a crisp glint on its edge nearest the pointer instead of a lit outline.
  CORNERS (round 12, the user: "the bottom corners of some panels are missing the edge highlight", the
  Settings sheets and the hero, 33.png / 37.png): a 1 px stroke along a corner arc is split by
  antialiasing over two pixels and stippled by the raster, and the background's own rounded clip cuts
  the outer pixel, so every arc drew at about a third of a straight edge's light (Settings sheet,
  pointer 18 px left of its bottom-left corner: 22 levels over the face at the arc's 45 degree point,
  65 on the left edge). The top corners hid it under the idle rim's top-left radial; the bottom ones
  showed a lit edge stopping dead at each arc. Every surface kind was affected (it is the worklet), so
  the fix is there: the rings that carry the rim (idle, tail, glint) are 1.5 px wide (band 0 to 1.5 px
  in; the straight edge keeps its crisp outer pixel, the next one gets half). After: 60 levels at that
  arc (Frosted 7 to 37), all four corners lit on sheets, the hero bezel, the rail and cards; test boxes
  at 10, 18 and 28 px radii read even with the straight edges (2 px read heavier). The faint rings
  (halo, dispersion, bounce) stay 1 px. Before reading a corner, check it is not a harness artefact: an
  HMR reload mid-capture (other agents editing the tree) gave false "notched" corners in round 12, so
  run the harness with `hmr: false`.
  THE RIM IS A HAIRLINE (round 14; the user: "a faint, thick translucent light band ... along the
  inside of the top and left rounded edges rather than a crisp 1px edge highlight", the Settings
  CONTENTS card and the Home Catalog Sources card, "across all themes"). The 1.5 px band above WAS that
  band: on a straight edge it lit the outer pixel and the next one at about 60%, and the top-left idle
  radial put it on exactly the top and left edges near the corner. Measured (harness, Settings, luma
  over the face, top-left region, pointer out of the window): Haze Clear +24 +13 before, +24 +1 after;
  at 150% display scale (1.5 CSS px = 2.25 device px) +23 +23 +6 before, +23 -1 after; lit (pointer
  30 px left of the card) the left edge was three pixels, +67 +40 +11 at 100% and +66 +67 +22 +16 at
  150%, now +74 +16 and +74 +15 (the second pixel is the blue fringe and the halo). Same on Mica, Ember,
  Midnight (within 2 levels of Haze), High Contrast unchanged (no idle rim, its 0.35 border). Every
  ring that carries the rim (idle, tail, glint, bounce, the dispersion copies) is now the band from ONE
  DEVICE PIXEL OUTSIDE the border box to one inside it (`rim` in the worklet: one `roundRect` stroke
  centred ON the outline, width 2 x H). Outside the box the stroke is cut by the canvas on a straight
  edge (so the edge lights its outer device pixel and nothing else) and by the rounded background
  clip on an arc, so an arc loses only to the clip's antialiasing, not the stroke's as well: the lit
  bottom-left arc reads 70 levels at 45 degrees against 90 on the left edge (round 12's plain 1 px
  stroke: a third). The halo and the blue copy sit on the device pixel right inside, so a lit rim is
  at most two pixels. H = max(1, floor(dpr)) / dpr CSS px (one device pixel up to 200%, two from
  there); the worklet reads the ratio from `--lg-dpr`, which glassGlint.ts `trackDevicePixelRatio`
  writes inline on `<html>` (only when it is not 1, and again only when a `(resolution)` media query
  says it changed): a worklet's own `devicePixelRatio` reads 1 in Chromium at any scale (measured at
  150%), though its canvas IS device resolution. Known trade-off: a box at a FRACTIONAL device position
  (common at 125%, where only multiples of 4 CSS px land on a device pixel) has every edge
  antialiased over two pixels, its 1 px border included; the hairline there reads as one soft line at
  about half strength (sticky Settings TOC at 125%: +24 +12 before, +12 +0 after), never a band. The
  Home card bezels (scaled 0.94) read crisper and their lit outer pixel brighter (+90 / +139 against
  +73 / +116 at the bottom-left, one pixel instead of two or three). Matte (Frosted) had its own
  two-row top: a 0.12 border plus an `inset 0 1px 0` white 0.14 row under it (+27 +30, the second row
  the brighter). Its lit top is now the BORDER's top side, white 0.20 (sides 0.12), one pixel (+44
  then the face); the inset entry stays at zero alpha so the two-entry `--lg-edge` keeps its shape
  (App.css Frosted float recipe; the Frosted player face in glass-player.css the same, 0.19). A
  Frosted state rule that sets one `--lg-border-c` colour (hover, tones) now lights all four sides
  evenly, as before minus the extra top row. The A tier's `inset 0 0 22px` white 0.012 inner glow
  stayed here (it moved the edge by 1 level over 10 px, then judged not a visible band); round 17 found
  that very step was the band the user still saw and zeroed it ("The A control tier"). Audit (harness, every
  glass surface of 80 x 36 or more on Settings, Home, Calendar, Addons and Library with the
  notifications sheet open, five themes, both materials, 215 each): surfaces whose lit edge was 2 px
  wide, Clear 157 to 8, Matte 210 to 5; the rest are deliberate 1 px INSET rings (the Calendar's today
  cell, the field well), crisp themselves. Scripts: scratchpad `r15/halo` (`prof.cjs`, `corner.cjs`,
  `audit.cjs`, `frac.cjs`, `card.cjs`, `table.py`).
  THICKER GLINT (2026-11-24; the user: the lit edge "has been pretty thin since the clear light band fix",
  asked for it "a few pixels thicker ... without reintroducing the same issue"). Only the GLINT widens, to four
  device pixels, outside in: white (the hairline), white at `BODY` 0.6 of the glint, the blue dispersion copy
  (now shifted 2 device px inward, so it sits on the third pixel instead of under the second), and the `HALO`
  on the fourth. The idle rim and the tail stay one device pixel: they run along whole edges, and round 14's
  band was the IDLE rim's second pixel (pointer out of the window). The glint is the tight 36 to 84 px radial
  at the rim point nearest the pointer, so the wider light never lies along a whole edge. Not yet measured in
  the harness: re-measure (scratchpad `h/rimtune`) before raising `BODY` or widening further. Surfaces the
  pointer can never be over opt out of the light with `data-glass-glint="off"` (the player scrubber's hover
  popover: frame preview, time chip, skip-segment card; the user found the lit edge there distracting).
  HOW it draws (round 11, performance): every ring is ONE `roundRect` STROKE centred lw / 2 inside
  (the rim rings, round 14: centred on the outline, half of it outside and cut),
  which covers exactly the band between the outer rounded rect and the one lw inside it: the raster's
  rrect fast path. It used to clip to that ring (two rounded rects, evenodd) and fill the whole box, ten
  times per lit surface; GPU raster has no fast path for such a clip, so each was a box-sized coverage
  mask (in-page A/B, pointer moving over Home at 2575 x 1038: 100 fps with the clip, 122 stroked). Never
  go back to clip + fill, and never add subpaths to a ring: round 12 first stroked the corner arcs as an
  extra path per ring and lost 13% of the pointer-move frames on Home (97 against 111 fps headless); the
  1.5 px rrect stroke costs nothing measurable (108 against round 11's 107). A lit surface strokes six
  rings (dispersion 2, bounce, tail, glint, halo; round 11 eight) plus its idle ones.
- IDLE rim (same worklet): two corner-anchored radials, top-left `--lg-idle-tl` fading to `--lg-idle-mid`
  and bottom-right `--lg-idle-br` fading to 0, each over --rc = clamp(0.9 x the short side, 24 px, 96 px),
  times `--lg-idle-k` (inherited; 1 idle, 0.62 while `<html data-glass-light-live>`, 0 on High Contrast).
  Liquid floating glass except tips: 0.18 / 0.03 / 0.11 (the A face's only edge); the hero bezel 0.15 /
  0.06 / 0.12. Frosted glass and flat controls have none (their own hairline / spec rim). It is static
  edge definition, so it stays with Cursor glow off (decision, round 9).
- IDLE MID per theme darkness (round 13; the user: "On the darker themes like haze when using the
  Glass style, I notice a thin lighter band of color around the edges of most panels"). Measured in
  the harness (transparent window over a #202020 Mica stand-in, glow off and on with the pointer far,
  100 / 125 / 150%; scratchpad `r13/surfaces`, `edge.cjs`): the band was the floating-glass idle
  rim's MID term, the (then 1.5 px, now hairline) white 0.03 ring along every side beyond the corner radials, +6 to +10
  levels on a face of 15 to 22 (Haze sheet 20 to 30; `--lg-idle-k: 0` took it to +0 / +1). Ruled out
  by ablation, each under 1 level at the edge: the `#aura-glass-base` flood, the 22 px inner glow,
  the lens edge (bound vs unbound alike). So the panel rule's mid is
  `calc(0.03 * var(--lg-idle-mid-k, 1))` and `:root[data-theme]:not([data-theme="mica"])` sets
  `--lg-idle-mid-k: 0.34` (the dark-page themes, page luma 0 to 17): +2 / +3 now, Haze sides +2 to
  +5 at 100 to 150%. Mica keeps 1: its face sits level with the page (32 vs 32) and that ring is the
  only thing that draws a sheet's sides there. The corner glints (tl / br), every other surface's idle
  values (rail pill, selected rows, bezels, frost badges, the player face) and the lit rim are untouched.
- LIVE vs idle: the pointer is live while it is over the window, moving OR resting (the mockup the user
  tuned keeps the light under a resting pointer; a 1 s still timeout, as first built, faded it there).
  Out of the window (`pointerleave` on `<html>`) or with the window blurred for `IDLE_MS` (1 s), it goes
  idle: every light fades out and the idle rim returns to full. A resting pointer runs nothing (the rAF
  sleeps once the light settles). The 0.62 / 1 switch is a snap on an INHERITED root token, so it
  restyles the document and repaints every rim surface once: that is why it flips only on leave / enter,
  never on a pointer pause.
- The ring is the TOP background layer (`--lg-rim-layer`, `paint(aura-rim) border-box`, set by the
  `@supports (background-image: paint(aura-rim))` rule on lit surfaces and idle-rim surfaces; elsewhere
  an empty layer). The paint rule's list is now rim, glint, deco, lift, `--lg-bleed`, face.
  `--lg-rimlight` (the old box-shadow catch-light) is a constant zero-alpha inset kept only so every
  box-shadow list and keyframe that names it keeps its shape.

- USER TUNING (round 11, `AuraSettings.glassGlowTune`, Settings > Theme under Cursor glow):
  glassGlint.ts `applyGlowTune` writes `--lg-glow-edge-k` (Edge highlights, the ring and halo),
  `--lg-glow-surface-k` (Surface glow: both interior peaks, baked into the light image, and the text
  light) and `--lg-rim-r` (Glow size: radius AND reach) INLINE on `<html>`, each only when it differs
  from its default (`DEFAULT_GLASS_GLOW_TUNE`; App.css `:root` holds the same 1.25 / 0.25 / 300px, keep
  them equal), and only on a settings change naming
  `glassGlowTune` or a slider preview. A root write restyles the document once; never per frame.
  The sliders PREVIEW through `previewGlassGlow` (at most one write per frame, no React re-render per
  move; `null` restores the stored tune) and COMMIT on pointer up, key up or blur. A change re-reads
  the tunables and rewrites the image of every surface lit right now. The image cache keys on R and
  the peak, so it follows the tune (IMG_CAP 8, an evicted url revoked once nothing shows it); a zero
  peak builds no image.
- DEFAULTS (round 12, the user's pick): Edge highlights 125%, Surface glow 25%, Glow size 300 px, for
  both materials (one setting, and the same brief applies to Matte: a restrained interior with
  the rim carrying the light; its corners and rim measured the same way, see above). Was 1 / 1 / 300. MIGRATION: the tune carries `rev: 2`; `sanitizeGlassGlowTune` reads a tune
  with no `rev` that equals the old defaults exactly (an untouched install, an old cloud blob, an old
  export: those builds always stored the default object) as the new defaults, keeps any other value,
  and stamps `rev: 2` on everything it returns, so every tune this build writes is trusted as is and a
  deliberate later pick of 100% / 100% survives. No marker key, idempotent, and it rides storage, cloud
  sync and import alike (all three go through `readFromStorage`). Older builds drop `rev` (they pick
  the three fields) and clamp nothing (1.25 and 0.25 are in range). Reset goes to the new defaults (the
  Settings rows compare against `DEFAULT_GLASS_GLOW_TUNE`).
- HOVER FILLS (round 12, same feedback): the interior light is the 25% default; the Liquid rail's hover
  droplet is white 0.028 to 0.016 (was 0.035 to 0.02) and Frosted's per-row rail hover fill 0.06 (was
  0.08). The search bar and the rail never lift on hover in Liquid (round 9), so the rim carries the
  hover there.

**Contract for other surfaces** (the Home cards, badges): put `data-glass-light="rim"` on an element
whose background can carry the ring, typically an overlay (`position: absolute; inset: 0;
border-radius: inherit; pointer-events: none`) above the art. A non-glass `[data-glass-light]` gets
`background: var(--lg-rim-layer)` at zero specificity; an element that sets its OWN background must
put `var(--lg-rim-layer)` first in it (`background: var(--lg-rim-layer), <its fill>`), or the ring is
lost. Optional idle strengths per element: `--lg-idle-tl` / `-mid` / `-br` (registered numbers, default
0). `data-glass-light="panel" | "control"` on a glass element picks its interior tier; without it the
menu tier and boxes at least 150 x 300 are panels. Any `[data-glass-light]` is measured and lit by the
same registry; nothing else to wire.

**Text surfaces** (round 11): `data-glass-light="text"` on a text element gets the same position writes
(`--gx` / `--gy` / `--gnx` / `--gny`) and fade (`--lg-glint-a`) and NO image; like a rim surface it does
not count against the 12 full glass surfaces. It is on every Home row title AND every page title (the
`.aura-row-title` h1 of Library, Queue, Airing and its section heads, Discover, Catalog, Search,
Calendar, History, Live TV, Addons; review round 11: only Home's reacted, which broke the cohesion the
user asked for). Only Home's take the bleed tint (no bleed elsewhere). Its own CSS draws the light: today only `.aura-row-title`
(App.css "Row and page titles"), a white radial of 0.62 x `--lg-rim-r` at the pointer (1, 0.5 at 38%,
0.14 at 70%, x the fade x min(1, 4 x Surface glow)) over the title's fill, `background-clip: text`, so
the glyphs near the pointer brighten to white (harness: +41 levels under the pointer, +12 on the far
word). The text factor is its own (`--lg-title-light-k`, round 12 review): the new 25% Surface glow
default would otherwise have cut the titles' light to a quarter; at 25% and above they read as in
round 11, and 0% still turns them off. Use
`background-image` / `-color` LONGHANDS on such an element: a `background` shorthand resets the clip
(the whole title box painted white in the first build). Glyph-masked, so no dither is needed.

**Banding: every large soft light is a dithered IMAGE, never a CSS gradient.** The webview composites
at 8 bits with no dither, so a 3.5% light over a dark surface is a staircase of 1-code rings, and a
grain on its OWN layer cannot fix it (each layer rounds on its own; measured in round 7). `lightImage`
builds an SVG with the profile at FULL range (a radial gradient, 20 stops) and a near-white
`feTurbulence` (fractalNoise 0.7, sd 0.108) summed in ONE arithmetic `feComposite` (`k2` = peak, `k3` =
`--lg-glint-dither` 0.014, `k4` = -dither / 2), so the one 8-bit rounding is dithered. ONE 2R x 2R image
serves every surface, as a SHORT `blob:` url (`svgImageUrl`): the glass `background` is a
var()-substituted shorthand re-tokenised on every style recalc, and a multi-KB `data:` url in it made
each lit element's recalc dearer. Blob urls are revoked once nothing shows them (`releaseSvgImage`).
Measured (harness, round 9): the lit rail's interior row has no run of identical pixels longer than 6
px. A 1 px ring needs no dither.

Mechanics and cost:

- ONE passive `pointermove` listener and ONE rAF callback (`tick`: the light, then the fades), reads
  first and writes after, so a frame does one style recalc. Never two callbacks per frame: a fade
  started inside the tick reuses the scheduled one (a duplicate once multiplied the work per frame).
- A registry of candidates (`LIGHT_SELECTOR`: the glass classes plus `[data-glass-light]`), re-queried at
  most every 100 ms after a DOM change that can change it (one MutationObserver on `<body>` that only sets
  a flag, and only for a node added or removed that is or holds a candidate, a class change on an element
  that is or becomes a candidate, or a `data-glass-light` / `data-glass-glint` change: the rail droplet's
  and pill's `is-on`, toasts and hovers flip classes constantly, and a full re-query plus a rect per
  candidate on each ran at 10 Hz during ordinary movement); their
  rects re-read only after a scroll, a resize, a lit element resizing (ResizeObserver, real size changes
  only) or every 500 ms while the pointer moves. A frame is then a distance test per candidate plus up
  to four writes per lit element, skipped when unchanged (whole pixels for `--gx` / `--gy`).
- At most 64 surfaces lit, of them at most 12 full glass surfaces (the nearest): a glass element's
  recalc re-resolves its var()-built background, box-shadow and backdrop-filter, about 0.2 ms each per
  frame (headless measurement), a rim-only card overlay about 0.03 ms. Measured per pointer move over
  Home with 80 rim cards (26 lit): script 0.5 ms, style 3 ms; glow off 0 / 0; idle (still pointer)
  nothing runs.
- During a user-driven scroll (`<html data-aura-scrolling>`) the lights hold still and catch up when it
  settles; any other scroll re-measures and re-lights (lights follow the content). The hold covers a
  pointer moving DURING the scroll too (round 12): `onMove` only stores the point and `tick` skips the
  light while the attribute is set. Before, a moving pointer kept the light running, and since every
  scroll step dirties the rects it re-read about 50 rects a frame and repainted every lit surface:
  moving while scrolling ran at 64 fps on Home at 2575 x 1038 against 141 for scrolling alone.
- SCROLL FADE (round 18; the user, Settings: "the cursor light is paused until the scroll is done.
  Maybe it should fade out when a scroll starts and come back when it's done?"). A held light rides
  the content away from the pointer (its `--gx` / `--gy` are relative to the surface) and jumped back
  at the settle. Now `data-aura-scrolling` appearing runs `scrollOut` (glassGlint.ts): every lit or
  fading surface fades `--lg-glint-a` to 0 over `SCROLL_OUT_MS` (140 ms, x the remaining level), and
  the lit ones are HELD at 0 (`Fade.hold`: still `data-glint-lit`, so no sheet flips its overlay and
  repaints its whole content mid-scroll). Its removal sets `snap` (the position jumps to the pointer
  while invisible), re-measures and fades in over `SETTLE_IN_MS` (200 ms) through the ordinary light
  step, which relights a held surface still in reach (its fade is `to: 0`) and drops one that is not.
  An interrupted fade turns round from its current level, so nothing stays at 0. Reduced motion:
  both instant. COST: no compositor-only path exists for this light (it is the surface's own
  background, the worklet ring and the interior image; the sheet overlay also carries the border and
  the idle rim, so fading its opacity would fade those too), so the fade-out writes `--lg-glint-a`
  in `SCROLL_STEP_MS` (33 ms) steps while scrolling: 4 or 5 repaints of the lit set at the start of
  a scroll (each about one paced pointer-move light frame minus the distance test and rect reads),
  the rAF frames between write nothing, and nothing at all runs for the rest of the scroll (before:
  nothing during the scroll, one catch-up at the settle; the settle cost is unchanged, plus the
  200 ms fade-in at the normal pacing). Not yet measured in the harness: re-measure Home's wheel
  scroll (`cost.cjs`) before lengthening the fade or the step rate.
- PERFORMANCE RULES (round 12, the user: keep a high frame rate while scrolling and moving the pointer
  with Cursor glow on). Every light frame repaints each lit surface, and a repaint re-rasters every
  tile under it (the card art, a sheet's text) plus every other paint-worklet image in those tiles,
  and re-runs the backdrop pass of a lit or underlying frost badge. So the light touches as few
  surfaces as it can, as rarely as it can, without a visible change:
  - VISIBLE only: an IntersectionObserver (implicit root, so clipped by every scroller) marks each
    candidate in or out of sight; one out of sight is never lit, and one scrolled out while lit (or
    fading) is dropped at once. The reach is a distance to the BOX, so the poster row under the fold
    was lit and repainted on every pointer frame while the pointer crossed the CW row (Home, 2575:
    pointer sweep 59 to 98 fps, moving slowly 76 to 137, from this alone). The observer ignores
    OCCLUSION, so a candidate under a `[data-glass-covered]` ancestor is never lit: App.tsx marks the
    view wrapper (`PageColumn`, `src/app/PageColumn.tsx`) and the rail's aside (NavSidebar `covered`) while a Detail page is open
    (`selectedMeta && !isPlayerActive`, so the page lights again during the exit fade). The
    `[data-rail-popups]` host is NOT marked (the notifications sheet sits above the Detail page). The
    body MutationObserver watches the attribute. Likewise, while any `aria-modal="true"` dialog is open, a candidate
    inside `.aura-app-shell` and outside every such dialog (and outside `[data-aura-context-menu]`,
    `[data-rail-popups]`, `.aura-glass-tip` (the toasts and the scrobble run bar render inline in the
    shell above the dialogs) and `[data-above-modal]` (a non-modal layer over a dialog: the episode
    drawer over the EOS Spotlight, the stream-lost card); a new in-shell layer drawn over a dialog
    takes that attribute) is never lit (`underModal`, 2026-12-07: the changelog over Settings ran at
    about half the frame rate over the Settings controls under its blur). A new dialog must carry
    `aria-modal="true"` to stop the page under it from being lit.
  - LEVEL OF DETAIL: positions are whole pixels within `LOD_NEAR` (0.25) of the reach, then coarser
    steps up to `LOD_MAX_STEP` (10 px) at its edge, where the glint is 6% of its peak or less (a slow
    pointer repaints far surfaces a few times less often; moving slowly 159 to 176).
  - PACING: the light (and its fades) skips a frame that comes under `LIGHT_MIN_MS` (4.5 ms) after the
    last light frame: every frame up to about 220 Hz, every other frame at 240 Hz (120 light frames a
    second). The frames between do nothing. The floor sits away from every common refresh interval
    (round 12 review: a 5.5 ms floor sat on the 170 to 180 Hz intervals, 5.56 to 5.88 ms, so rAF
    jitter flipped between running and skipping).
    The position is smoothed over 70 ms anyway, so a step sits inside the light's own trail; this is
    the one deliberate trade (the light's cadence, not its look). Home 2575 at 240 Hz: pointer sweep
    102 to 134, moving slowly 158 to 179, over the rail 124 to 139.
  - The worklet skips a ring whose brightest point on the rim stays under `VIS` (0.003 alpha, under one
    8-bit level): pixel-identical in three captures, pointer sweep 106 to 113.
  - SHEETS draw the light on an overlay layer (see "In-page sheets and pages", R2): Settings 103 to 219.
  - Measured and rejected: promoting lit card bezels to their own layer (`will-change` while lit). It
    doubled the 1600 x 900 slow-pointer rate, but cards sit at `scale(0.94)` and a composited bezel is
    resampled: the lit edge spread over two pixels and the corner arc read about 16 levels dimmer
    (pixel diff up to 34). An integer-positioned, unscaled surface (the hero bezel) composited
    pixel-identically, so the cause is the scale, not the layer. Promoting frost badges also
    re-rendered their text (grayscale AA). Splitting the idle rim into its own worklet image was
    slower (more worklet images per tile). A `Path2D` reused across rings changed nothing.
- Fades: 260 ms ease-out cubic in, 600 ms in-out sine out, written inline as `--lg-glint-a` (never WAAPI
  or a CSS transition: a box-shadow transition's base style cannot see an animated value). A hidden
  document drops every light at once.
- `--gx`, `--gy`, `--gr`, `--gw`, `--gh`, `--gnx`, `--gny`, `--lg-glint-a`, `--lg-glint`, `--lg-glint-img`,
  `--lg-rimlight`, `--lg-rim-layer`, `--lg-bleed` and `--lg-idle-tl` / `-mid` / `-br` are
  `@property`-registered NON-INHERITING: a write restyles the element alone. `--lg-idle-k` and
  `--lg-disp` inherit (set on the root, changed rarely).
- A TRANSPARENT surface is never lit (round 11): the registry keeps each candidate's own computed
  opacity / visibility (`shown`, reset with the rects and on every `pointerover`, since a reveal is
  usually a `:hover` rule) and skips one at opacity 0 or `visibility: hidden`. It is read LAZILY, only
  for a candidate already within reach: read for every candidate on every pointerover, a dense page
  (Settings' controls and sheets, Library's 80 poster bezels, the Calendar's cells) paid a computed-style
  read per candidate several times a second while the pointer crossed elements. The Home hero arrows and
  the CW remove buttons are `opacity-0` until hovered, and lit anyway they were repainted and
  re-rastered on every pointer frame for nothing.
- `<html>` must never match a light selector (a write there restyles the whole document);
  `data-glass-glint="off"` opts one element out; a real-glass player surface is skipped.
