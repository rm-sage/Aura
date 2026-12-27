---
paths:
  - "src/AuraLogo.tsx"
  - "src/BootSplash.tsx"
  - "src/brand/auraMark.ts"
  - "src/logoIdle.ts"
  - "src/logoIdleMath.ts"
  - "src/styles/aura-logo.css"
  - "scripts/logo/**"
  - "scripts/check-auraMark.mjs"
  - "scripts/check-logoIdle.mjs"
  - "index.html"
---

# The neon glass logo: light tier, bevel, splash orbit, idle motion

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

**Logo surfaces** (2026-12-10, the neon glass logo): `data-glass-light="logo"` is on the root of every
`AuraLogo` (`src/AuraLogo.tsx`, `styles/aura-logo.css`; the mark is `src/brand/auraMark.ts`). Same
position writes and fade as text, NO image, NO ring, and it does not count against the 12 full glass
surfaces (glassGlint.ts `lightOnly`). The contract: the logo has its OWN light (the fixed neon, a bloom
inside the SVG, the fixed top-left key light of the static renders) and takes the cursor as a SECOND
light. Its CSS sets `background: none` (that is what drops the `[data-glass-light]` ring layer: never
remove it), copies the non-inheriting `--gx` / `--gy` / `--gnx` / `--gny` / `--lg-glint-a` into plain
inheriting `--logo-*` vars on the root while `data-glint-lit` is set (the subtree is a dozen nodes),
and draws (a) a white-hot radial at the pointer (core max(9 px, size / 2), a faint lift max(28 px, 2 x
size)) on `.aura-logo-hot`, masked to the strokes and the tile border by a data-URL copy of the paths,
so the outline nearest the pointer goes toward white, and (b) the bloom group leaning about 2.5 px
toward the pointer and swelling to 0.65 from 0.5. Nothing paints outside the logo box: the bloom's
filter region is the viewBox and the lean translates the copy INSIDE the filtered group (a translated
filter region showed a hard cut on the far side), the tile clips the bloom to its outline, the bare
22 / 36 px mark masks it with a 4 px smoothstep edge fade, and the SVG is `overflow: hidden`. The tier
lights every logo within the reach at a full fade, so whatever reads FAR must stay faint (round 1: a 0.8 swell bloated a logo 150 px away).
Cursor glow off and High Contrast write nothing; reduced motion pins the `--logo-*` vars at rest (the
logo never follows the pointer). Neon is brand colour: never the theme or the accent. Harness
(scratchpad `logo/t2`): two logos with the pointer between both lit with their own vars; 22 px SMALL
legible at 1 / 1.25 / 1.5 device px per CSS px.
BEVEL tier (`tier="bevel"`: BootSplash 96, LandingView 92, Settings About 40): the strokes and the tile
border are raised by `BEVEL` (auraMark.ts, shared with `markSvg`, so the static renders and the
index.html splash draw the same filter): a height field (blurred stroke alpha) lit by an `fePointLight`
through `feDiffuseLighting` (shade the far side) and `feSpecularLighting` (a neon-tinted, white-lifted
highlight on the near side), filter region the viewBox. The light rests at the fixed top-left key and
moves toward the pointer only on the glint's own writes (a MutationObserver on the root's style and
`data-glint-lit`, never a loop of its own), blended by the fade and handed back to the key over
max(96 px, 2 x size) from the box, clamped to 640 units from the centre so the far side never goes
dark; reduced motion, Cursor glow off and High Contrast keep the key. The index.html splash inlines
`markSvg(BOOT_SPLASH_MARK)` between `aura-logo:begin` / `aura-logo:end` markers, written by
`scripts/logo/splash.mjs` and checked by `scripts/check-auraMark.mjs` (never hand-edit it); its box
centres below the 36 px title strip and its wordmark takes line-height 1.5, so the React splash lands
on it (harness `logo/t3`: offset 0, inside-tile diff mean under 0.5 at 1 / 1.25 / 1.5). A moved
bevel light costs about 5 ms over two frames with hardware acceleration off.
THE SPLASH ORBIT (2026-12-18; it REPLACED the prism sweep below, the user: the installed app "loads
too quickly so the new shine on the splash screen doesn't ever fully play", asked for something "not
too flashy but also 'persistent' in the sense that it doesn't matter where it starts/ends"). A soft
light circles the mark without a pause, one linear turn every 9 s (`SPLASH_FX_PERIOD_S`): a conic
lobe (purple trailing, a lilac-white core capped at 0.68, mint leading, about 124 deg wide) in the
tube mask, a fainter one (0.26) in the halo mask as the bloom lift, and a small radial reflection
(0.075) gliding just inside the glass rim. Same three STATIC masks and markup as before; each layer
is a 144 x 144 gradient square centred on the tile (covers it at every angle) that ONLY rotates
(`aura-splash-orbit`, compositor only). Every frame looks alike, so there is no rest phase and no
pass to cut off: NEVER go back to a loop with a rest or a one-way pass for the splash. The lobe sits
at 180 deg in its conic, clear of the 0 / 360 seam, and the turn starts up-right (-135 deg) so the
first frames light the open top corner. Phase lock, reduced motion, pause lists and generation are
unchanged (the notes below still apply; read "sweep" as the orbit). Not checked in the installed
app; checked in a static render of index.html (stills at several phases: a visible but quiet
highlight, at most about 30 levels over the still mark at 3x).
ROUND 2 (2026-12-18, the user: "too subtle at the moment", after "not too flashy" for round 1): one
turn every 5 s; the tube lobe about 168 deg wide with flanks at 0.78 and the core capped at 0.9 (still
never #fff at 1, still dimmed by the tube mask near the key light); the halo lift at 0.52; the glass
reflection REMOVED (the user: a "bright white circle that opposes the glow": it sat at the top of its
square, opposite the lobes at 180 deg; never bring it back); and a new layer, the AURA, a neon glow OUTSIDE the tile that follows the same
light round it (a wide blurred copy of the tile border, its own grown viewBox). For it
`.aura-splash-fx` reaches 32 px past the 96 px box on every side (`inset: -32px`, still
`contain: strict`) and the other masks sit back on the box (`inset: 32px`); the aura square is 232 px.
Same rules: rotate only, no rest, phase lock unchanged, paused through the same `.aura-splash-band`
lists. Checked only in a static render of index.html.
The splash has no backdrop-filter (removed 2026-12-26: never visible behind its own colour), so every
theme's `--aura-splash-bg` must stay fully opaque; catalog art under it settles with no fade
(`data-boot-cover`).
THE RESTART BUG (2026-12-18; the user: the splash "will lag quite a bit during loading", "always near
the end of the load time, when the background shifts to the correct theme color", on F5 and on
startup). Not dropped frames (frame pacing was fine): the orbit SNAPPED BACK. BootSplash passed an
inline `dangerouslySetInnerHTML={{ __html }}`, and React 19 diffs that prop by OBJECT IDENTITY, so
every App re-render rewrote the fx innerHTML, replaced every band and restarted its animation at 0
(about ten times per boot in dev; the mount-only phase lock never saw them). Now the prop is one
module-level object (`SPLASH_FX_HTML`) and BootSplash is `memo`. NEVER pass an inline `{ __html }` to
anything that animates. Measured in the dev app (scratchpad `splash/animlog.mjs`, CDP reload): before,
33 animation objects per boot; after, the static set and one React set, phase-locked (startTime 0).
The same bug was in v2.5.2's prism sweep.

History, THE SPLASH PRISM SWEEP (2026-12-11, replaced 2026-12-18; the user: the splash logo was "a bit too static", asked for "a
clean animation loop involving light refraction"; the maintainer picked concept 1 of three). A 4 s
loop over the boot splash logo, both layers: in the first 66% a slanted band crosses the tile left to
right (an eased translate), a faint straight sheen in the glass; inside the strokes and the border it
is refracted (10 deg steeper, a few px ahead) and split into mint leading / a CAPPED lilac-white core
(0.7, never #fff at 1: it bleached the pale top-left strokes; the tube mask is also dimmed to 0.5 to
0.78 around the key light) / purple trailing, with a faint echo band and a halo (blurred strokes) as
the bloom lift. For the rest of the loop the tile is at rest, the still mark (about 1.5 s with no
pixel over 4 levels from the still; top-left stroke pixels pushed to near white: 43 in the prototype,
0). A much fainter counter-sweep that ran bottom-right to top-left in that rest was REMOVED the same
day (the user's call): never add a second band back. HOW: `.aura-splash-fx` over the mark
(markup `SPLASH_FX_MARKUP` in auraMark.ts), three STATIC masks (the tile, the blurred strokes, the
strokes: data-URL SVGs built from `MARK_FULL` / `TILE`) each holding gradient strips
(`.aura-splash-band`, 120 x 96) that ONLY
translate (translate3d keyframes): compositor only, nothing on the main thread. Its CSS is GENERATED
by `scripts/logo/splash.mjs` into index.html (`aura-splash:head` / `:logo` / `:lock` regions) and into
`styles/aura-logo.css` (the `aura-splash:css` block); `--check` covers all four; never hand-edit
them. PHASE LOCK: index.html's inline script right after `#aura-boot-splash` pins every sweep
animation's `startTime` to 0 on the document timeline; BootSplash.tsx does the same in a layout
effect before its first paint, but a PAUSED animation (scroll / idle lists) takes the phase as
`currentTime` instead: setting its startTime sets it running, and Chromium then ignores the CSS play
state for good. Measured (scratchpad `logo/build/splash`, with the counter-sweep still in): phase
delta 0.0 ms on every sweep animation at the hand-off (mounted mid-sweep and in the rest, after a
250 ms long task); same-phase diff
static vs React mean 0.23 to 0.29 against 0.24 with the overlay hidden (the rest is the logo's own
pre-existing bevel / background difference, max 12 in both). REDUCED MOTION: the overlay is
`display: none` (today's still mark) under `html[data-reduced-motion="true"]`, and under the OS query
unless the attribute is "false" (the in-app setting wins); index.html's head script mirrors
`aura:settings:v1` `reduceMotion` (always / never / auto = the OS query) onto the attribute before the
first paint, never throwing. PAUSES: `.aura-splash-band` is in App.css's data-aura-scrolling,
data-aura-idle and data-aura-user-idle lists (a hidden document draws no frames at all). The bloom
BREATH (`breathe`, still in AuraLogo / aura-logo.css) is no longer used by BootSplash: it was an SVG
opacity repaint on the main thread (it stalled on a busy boot while the sweep kept moving) and its
3.2 s beat against the 4 s loop; the sweep's halo is the bloom lift. COST: frame pacing on the
static page held display rate idle and with a saturated main thread (back-to-back 50 to 200 ms tasks),
GPU (D3D11) and `--disable-gpu --disable-gpu-compositing` (SwiftShader 240 Hz: p50 4.1 ms, max 6 ms
on the page without the splash's own backdrop-filter, max 9.9 ms with it), never a frame over 50 ms;
by contrast the splash wordmark's background-position sweep (a main-thread paint, not part of this)
drew 91 frames in 5 s on the busy SwiftShader page without the overlay, 37 of them over 50 ms apart
(measured with the counter-sweep's two strips still in). Layers: three 120 x 96 strips and three
100 x 100 masks, about 1.0 MB at 2x (1.4 MB with the counter-sweep, the prototype's 288 px strips
1.7 MB). index.html grew 6.1 KB (masks escaped minimally, unprefixed `mask`).
IDLE MOTION (2026-12-11; the user: "improve the glow when the cursor isn't nearby ... have the
colors of the icon move around a bit", the maintainer's pick of the concept round, scratchpad
`logo/concepts/idle`). Every in-app `AuraLogo` (rail 22, popover 36, About 40, Landing 92), NEVER the
boot splash (`idle={false}`: the static index.html mark has none, so the hand-off stays exact). One
layer group inside an isolated `.aura-logo-face` over the base mark: the AURORA TIDE, `tideCopies(size)`
pre-rendered copies of the whole mark (4 below 40 px, 6 at 40, 8 from 64) with the neon gradient
rotated 360 / K degrees apart (tile border included), crossfaded by opacity under `plus-lighter`: the
weights sum to 1, so the sum IS the mix (alpha too: the bloom never doubles, the tile fill never
brightens), and purple and mint travel round the A and trade places every half of the 18 s turn.
A SPARK (a white-hot point running the outline every 27 s, with its own 30 Hz clock path) shipped
in the first cut and was removed the same day at the user's call: do not bring it back unasked.
THE CLOCK IS JS, NEVER CSS KEYFRAMES (measured in the concept round): a RUNNING CSS animation, even
one stepping at 10 Hz, keeps the renderer and the GPU process ticking at the display rate (1100 to
1900 ms/s of CPU with the frame-rate limit off, against 34 to 42 for a JS clock; 80 to 147 against
about 40 at 60 Hz). So `src/logoIdle.ts` runs ONE module-level `setTimeout` chain for every logo,
pinned to one shared phase at 10 Hz, its only rate; every write is an inline opacity on a
pre-rasterised layer (`will-change`), only when its value changed,
so nothing re-rasters and three logos on a page draw one frame per tick, not three. DEVICE PIXEL SNAP
(review round 1): those layers sit in render surfaces (the face's isolation, the plus-lighter
blend), and a render surface at a FRACTIONAL device origin (most positions at 125 / 150 / 175%) is
drawn resampled, the mechanism rejected for the card bezels below: the 22 / 36 / 40 px marks lost
their outline and bevel crispness (moving vs the shipped mark at 1.25: mean 4 to 10, max 56 to 103,
221 to 920 px over 8 levels; at 1.5 up to 1322 px; 92 happened to sit on whole device px). So while
it moves the clock reads each logo's root rect on a tick (reads before writes) and translates the
root by under one device pixel onto the device grid (`snap()`, an inline `translate`, written only
when it changes; its own translate is taken back out of the rect), landing a hair PAST the pixel
(`SNAP_BIAS` 0.0005 device px: at 150% a third of a CSS px is not exact, and a layer at 70.99995
was drawn a whole device pixel off its content). Measured (scratchpad `logo/build/fix1`, `verify.mjs`
+ `vdiff.py`, 1 / 1.25 / 1.5 / 1.75 / 2, both materials): moving equals the idle={false} mark given
the same translate within 3 levels, bar one or two edge pixels per logo (up to 60) where the
painted reference quantizes a near-integer edge differently; cost unchanged (no extra raster, one
rect read per logo per tick). The price: a moving logo sits up to HALF a device pixel off the
still, a sub-pixel step seen only when the still rule flips. Dropping `will-change` instead was
measured and rejected: every write re-rasters the copies (tide 41 to 50 ms/s on the rail, 47 to
69 with four logos). The clock STOPS
(the timer cleared) while `<html>` has `data-aura-scrolling`, `data-aura-idle` or
`data-aura-user-idle`, while the document is hidden, and when no registered logo is on screen:
in the viewport (IntersectionObserver) AND not under a `[data-glass-covered]` ancestor (watched by a
body MutationObserver, as glassGlint.ts does). The observer ignores occlusion, and an open Detail page
covers the rail's A and the page column: before that gate the covered rail A still cost about
27 ms/s at 9 frames/s (review round 2). The phase advances only while it runs, so it resumes exactly
in place.
STILL (`data-logo-still` plus CSS fallbacks: base at full, idle layers `display: none`, the base's
`will-change` and plus-lighter and the face's isolation dropped, the snap removed: the idle={false}
mark pixel for pixel, measured at 1 to 2 device px per CSS px: 0 to 3 levels, none over 8 bar one
nondeterministic raster pixel) under reduced motion (the Settings attribute, or the OS query unless it says
"false"), with hardware acceleration off (`data-glass-gpu="off"`), in Windows High Contrast
(`forced-colors`) and on the High Contrast themes (`getGlassState().contrastFloor`). One
MutationObserver on `<html>` attributes, `visibilitychange`, the two media queries' change events
and `subscribeGlass` restart or still it. HANDOVER: AuraLogo's ONE observer on the glint's own
writes (it also moves the bevel light) computes `idleMix` = 1 - smoothstep(1.25 x fade x
proximity), proximity falling over max(96 px, 2 x size) from the box, and `setLogoMix` writes base
`1 - m`, idle group `m` (compositor only): the logo eases to the shipped lit look under the cursor
and back, at the shared phase (a logo at m = 0 skips its writes and repaints the current phase the
moment m rises). With Cursor glow off nothing is written and m stays 1 (idle stays on). Only the
base takes the cursor's bloom lean and swell (the copies are static rasters), so a far-lit logo
(within the reach, outside the fall) shows the plain idle mark. The crossfade's colour dip (two neon
colours averaged at a step's midpoint) is a CHROMA dip, not a lightness one (OKLab L within 1.2%):
worst case 17.6 / 10.6 / 7.3% for 4 / 6 / 8 copies, so the large sizes take more copies, and the
step curve takes smoothstep (all of it at 4 copies, half from 6) to shorten the time spent near the
midpoint (time-averaged dip 10.6 to 7.7% at 4). Measured (scratchpad `logo/build/idle`, the real
component): at a copy's phase the idle face equals the shipped mark (given the same snap) within 3
levels (8-bit rounding of the sum) at 22 / 36 / 40 / 92, both materials, at 1 to 2 device px per
CSS px (round 1 had measured DPR 2 only, where no snap is needed); COST (Edge, 1600 x 900 at 1.25,
the Clear / Matte rail over 20 frost tiles, renderer + GPU process CPU, median of 3): no logo motion
0.3 ms/s and 0 frames; the tide alone on the rail A 39 / 32 ms/s (Clear / Matte) at 9.2 frames/s; the
same page with the 36, 40 and 92 px logos added 46 / 39 ms/s at 9.3 frames/s (four logos, one frame
per tick: the shared clock never multiplies frames); frame-rate limit off 32 / 25 (rail), 39 / 32
(four logos). With hardware acceleration off the logo is still (0.4 ms/s); forced on there the tide
would cost 61 to 92 ms/s, the reason for the still rule. These figures were measured with the
spark's (then idle, promoted) layers still mounted. Handover video
frame steps under the cursor stay within the tide's own (scratchpad `logo/build/idle/idle-final.webm`).
App icon frames (2026-12-11; generated by `scripts/logo/render.mjs`, never hand-edited): the taskbar,
tray and window small icon are TILE-LESS (`scripts/logo/small.mjs`): SOLID at every size (the
silhouette filled with the neon, top bar / counter floor / crossbar underside / baseline snapped to
whole pixel rows and the outer feet to whole columns, a 0.85 ink keyline). An INK BED
design (neon outlines over dark ink) drew 24 to 48 px until 2026-12-17: on the taskbar it read as a
see-through A beside the filled tray icon, so the user asked for the filled one there too. Geometry is `MARK_PARTS` / `MARK_FOLD` / `MARK_COUNTER_HOLE` from auraMark.ts (bounds
and snap rows measured off the paths). Every tile-less frame is drawn at 16x and box-filtered, NEVER a
1x screenshot (a 1 px diagonal gets a few grey levels: the staircase). The tile (the large brand) stays
on 64 / 256, every Square*Logo / StoreLogo / icns / android / ios / 128 and up, and on the Stats
watermark (`aura-icon-small-26/52.png`, which sits on the share card's own dark ground); those keep the
1x element screenshot they were tuned with (16x dims the bevel highlight on the 1 px tile border).
icon.ico is 32 FIRST (tauri-codegen's default window icon is the first entry), then 16 20 24 28 30 36
40 48 tile-less, 64 and 256 tile, so no small-icon surface is rescaled at 100 to 200 % (ICON_BIG at
175 % and up wants 56+ px: the window and tray icons pick from the tile-less frames ONLY,
`app_icon_png_tileless`, so it scales the 48 up a little rather than show the boxed tile). The default window icon
alone was the jaggy: tao sets it as ICON_SMALL only and the tray reused its 32 px RGBA, which user32
scaled to 16 / 20 / 24 nearest-neighbour (dL* 29.5 at 16). So `win32.rs` embeds icon.ico and picks the
frame per DPI (exact, else the next larger tile-less one): `tray_icon_px` (SM_CXSMICON at the TASKBAR's DPI) for the
tray, built per hide in tray.rs; `set_window_icons` for ICON_SMALL / ICON_BIG at startup (from
`install_iconic_frame_guard`), on WM_DPICHANGED (the same subclass) and on a tray restore. The taskbar
button is the exe's icon resource (the same ico; the shell picks the frame). Measurements and the
taskbar mocks: scratchpad `logo/build/small`.
