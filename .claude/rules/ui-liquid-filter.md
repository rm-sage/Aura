---
paths:
  - "src/liquidGlass.ts"
  - "src/glassStyle.ts"
  - "src/glassListDroplet.ts"
  - "src/SearchBar.tsx"
  - "src/ConfirmDialog.tsx"
---

# Liquid (Clear) internals: the solid base and the refraction filter registry

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## The solid base under the blur (Liquid, over page content only)

The window is transparent, and Chromium draws a backdrop-filter's filtered result OVER the
unfiltered content behind the element. Wherever the page behind a glass surface is see-through
(Mica: `--ln-bg` transparent; Haze: alpha 0.45), a see-through blur let the CRISP page show through
it: poster titles read sharp through the Home search bar while the opaque posters blurred. Measured
with `omitBackground` (max per-pixel gradient of the titles' contribution under the bar): Mica 130,
Haze 29, against about 15 over an opaque page. So Liquid glass that page content can move under
stacks an OPAQUE base INSIDE its backdrop filter: `url(#aura-glass-base)` right after the tier blur
in its `--lg-backdrop` chain (App.css), and the same two floods baked into its `liquidGlass.ts`
filter at the same point (after the body blur, before displacement, saturate and brightness), so
bound and unbound match (measured within 2.2 levels top / bottom on the search bar). The filter
(`glassStyle.ts` `installGlassBaseFilter` / `glassBaseNodes`, installed before React mounts whatever
the material) floods `--lg-base-under` (the window estimate `--lg-window-est`, dark Mica `#202020`),
then `--lg-base-page` (`--ln-bg`) over it, then merges the blurred backdrop on top. After it: Mica
15, Haze 18, posters still blur through (mean change under the bar 46 levels, soft), opaque themes
pixel-identical.

WHICH surfaces take it (an explicit opt-in; App.css chains and `liquidGlass.ts` `BASE_SELECTOR`,
part of the filter key, must match exactly):

- The Liquid menu tier, always: every `.aura-float-glass` that is not a control (menus, context
  menus, popovers, dropdowns, panels, dialogs, tips and toasts all open over page content).
- A Liquid control ONLY with `data-glass-base` (`.aura-glass-control[data-glass-base]`): today the
  Home search bar (`SearchBar.tsx`), the detail page's floating Back / Close (`DetailView.tsx`) and
  SourcePopup's fixed restore pill. A new control that page content scrolls under (sticky or fixed
  over a scroller) adds the attribute; `liquidGlass.ts` watches it (MutationObserver filter).
- NOT the left rail (`.aura-rail`: page content never scrolls under it), hero
  arrows, HUD tabs, detail toggles or any other chrome or control on static art: nothing moves under
  them, and the base only swapped the real Mica for the estimate (reported "a bit dark especially on
  lighter themes"; measured on a lighter Mica stand-in: pill 44.9 against 45.6 around it with the
  base, 58.6 without, so it now follows the backdrop).
- NEVER Frosted (Matte): its chain is the plain `blur(--ln-blur-elev) saturate(1.6)` again,
  measured identical to the pre-base run (so titles show through the Frosted search bar on Mica
  again, crisp metric 63 as before: the user's call, the base is a Clear-only look).
- Not `.aura-glass-player` (no backdrop).

Rules:

- NEVER a CSS background for this: it paints ABOVE the filter output and would hide the blurred
  posters as well. The base must be a filter step.
- The colours are CSS `flood-color: var(...)` on the in-DOM filter, and Chromium repaints every
  referencing backdrop when the tokens change (measured, bound and unbound), so the filter registry
  is not keyed by theme. A missing filter element degrades to the old see-through blur.
- The estimate: lib.rs applies DARK Mica on every theme, and dark Mica's luminosity layer pins its
  brightness near its `#202020` tint whatever the wallpaper (only the hue follows the wallpaper), so
  `--lg-window-est` stays one value. It only shows on Mica and Haze: every other theme's `--ln-bg` is
  opaque and covers it (measured pixel identical with and without the base). A theme with a
  see-through `--ln-bg` over some other backdrop sets its own `--lg-window-est`.
- Accepted cost: the wallpaper / Mica hue no longer shows inside those surfaces.
- `html.playing-video` sets both `--lg-base-*` tokens transparent: the page is hidden then and every
  surface left (toasts, tooltips, menus) floats over the mpv video, which the base would cover with a
  grey slab. A new state where glass floats over something that must show through does the same.
- A new Liquid surface over page content that sets its own `backdrop-filter` (not through
  `--lg-backdrop`) needs the `url(#aura-glass-base)` step after its blur, or titles read through it on
  Mica.

## Liquid refraction: the filter registry (`src/liquidGlass.ts`)

Runs ONLY while Liquid is drawn on a blurring theme; switching to Frosted disconnects everything,
unbinds every element and drops every filter.

- Discovery: one MutationObserver on `<body>` (childList + `class` / `data-liquid` /
  `data-glass-base`) finds
  `.aura-float-glass` (not tips, not player) and `.aura-glass-control` (`.aura-glow` in
  `BIND_SELECTOR` is a dead entry since the rail; the rail pill is never bound); one
  ResizeObserver sizes them (`borderBoxSize`, no layout reads). `data-liquid="off"` (large panels, sheets, the Detail action row) opts an element
  out (it keeps the CSS face, just no lens: CatalogHoverCard, a page-wide History bar, the Watch Party
  panel over the player), `data-liquid="rim"` keeps the face (plus a pickup on a tier whose rim is above 0: none today) without displacement, any other
  `data-liquid` opts an element in.
- One SVG filter per (tier, lens, base, size rounded up to 2 px, radius), shared by every same-size
  element. Each bakes the body (blur to the tier blur, displace, saturate, brightness), the face
  (tint, sheen, meniscus) and, on a tier whose `--lg-<tier>-rim` is above 0, the caustic pickup (the raw
  sample at the tier's pickup blur; saturate 1.6, softclip, masked by the rim band). NEITHER tier has one
  today: the menu tier since round 8 ("The menu body"), the control tier since round 16 ("The A
  control tier"; it had 12 px since round 9, 7 px before). All of it goes into the element's one `backdrop-filter`, because a second backdrop layer inside the
  element would only sample the element. The caustic rim band fades on a rounded distance
  (`sdRRSoft`): on the plain rounded-rect distance it has a cusp on the centre line of any element
  thinner than band * 3.2, which read as a faint dark line through the search bar and nav pill. The
  body blurs on from the pickup blur to the tier blur in quadrature (ctl 20 px: 12 + 16 in round 9, round 5 10 px: 7 + 7.1; since round 16 the control tier's pickup blur is its tier blur too; the menu
  tier's `--lg-menu-pickup-blur` IS its tier blur, 22 px, so its filter adds no blur pass), and that
  blur is used as is: NEVER composite it `over` SourceGraphic. An over adds the
  alpha of two copies of the backdrop, so over Haze's see-through page (`--ln-bg` alpha 0.45) a bound
  surface came out more opaque than its CSS face (menu alpha 0.934 vs 0.879, search bar 0.893 vs
  0.789): every menu read clearly darker once its pop settled and bound. Over an opaque backdrop it
  changed no pixel, even at the viewport edge (Chromium feeds the filter the backdrop beyond the box,
  so the blur never fades out at the border). Test a filter change over a SEMI-TRANSPARENT backdrop
  (screenshot with `omitBackground`), not only an opaque one. HISTORY (round 5; the current control tier is
  20 px, the user's round 9 A pick, with no pickup since round 16, see "The A control tier"): the control tier was 10 px, MEASURED (word-shape band energy of poster titles under the
  Home search bar, relative to the bar's own placeholder): at 5 px / 4 px pickup it was 0.23 to 0.30,
  so known titles stayed readable by word shape; at 10 / 7 it is 0.07 to 0.10 (soft coloured blobs)
  and the rim still bends colour; 16 px smeared the bend away (do not go there; 12 / 8 is the
  fallback). A sharper pickup brings the detail back (it sits under the placeholder's lower half), and
  a darker veil, a stronger sheen or `--lg-refract` 3 measured no gain. GPU frame cost was flat from
  5 to 16 px (Skia downsamples large blurs); menus stay dense at 22 px. Matte (frosted 64/96
  px) is unchanged.
- Cache: hard cap `CACHE_CAP` (40), LRU, only unreferenced filters evicted, at most `KEEP_BIG` idle
  large ones kept. Elements over `MAX_AREA` (360k px) or `MAX_SIDE` are never bound (CSS face), except
  a width-morphing box that takes a sliced filter (next bullets): its canvas is only 2E + 1 wide, so
  its width is bounded by `SLICE_MAX_W` (4096) and `MAX_AREA` instead.
- Builds never run in a ResizeObserver callback: a new size is queued and built in idle callbacks
  (one per callback minimum, then while idle time remains); maps over `RES_AREA` are built at half
  resolution. A job nobody waits for is dropped. Until bound, App.css draws the same face in CSS (with
  the `--lg-face-ring` border standing in for the filter's outer pixel), so binding is an upgrade,
  never a pop from nothing. The caustic band has NO CSS stand-in and cannot have one: it is a sample
  of the backdrop (a CSS background cannot sample it, and a CSS-chain step would sit under the face),
  so a swap between the CSS face and the lens on a VISIBLE, still surface shows as its lower half
  shifting (measured over a bright page: search bar lower half 8 to 12 levels mean; the old menu lower
  half 6, its last 30 rows 14; top halves within 1.5). Menus have no caustic any more, so their swap is
  within 1 level (0.7 to 0.8 mean, last 30 rows 0.7, outer pixel within 1.8 per side); nor have controls
  since round 16 (bound minus CSS face within 1.0 on the rail, search bar and hero arrows). Visible surfaces
  therefore avoid the swap rather than hide it: a width morph keeps a sliced filter bound (next bullet), a pop binds an already-built
  filter from its first frame (`holdLensDuringPop` below).
- Sliced filters (width-morphing glass only, `MORPH_SELECTOR` = `.aura-glass-morph-w`, today the Home
  search bar): ONE filter per (tier, lens, base, height, radius) that covers every width from
  `sliceMinW` (2 x (E + `CAP_PAD`) + 2, so the caps never overlap) up to `SLICE_MAX_W`, so the bar
  stays bound through its width spring and `holdLensForMorph` is a no-op on
  it. Built from a 2E + 1 wide map (`sliceSpan`: past E from either end every map and shade pixel
  depends on the row only) cut into THREE pieces per image (round 11, `slicePieces`): the left cap
  (columns 0..E, then the middle column `CAP_PAD` 4 more times) pinned to the box's left edge with
  `xMinYMin meet`, the right cap pinned right with `xMaxYMin meet` (never scaled: the explicit height is
  the image's own; the filter region's x / width are the border box, `objectBoundingBox` 0 / 1, and an
  feImage with no x / width takes them), and the 1 px middle column stretched across (`none`). They are
  summed with disjoint weights that add to 1: the map caps' ALPHA is the weight (1 over the cap, then
  1, 1, 0.5, 0 over the pad; the map is opaque, so its alpha was free), each cap is taken `in` it, the
  middle `out` of both, and the shade uses the same map-cap alphas. The hand-over happens only inside
  pixels that are the same column in every piece, and a cap's inner image edge sits where its weight is
  already 0, so it draws nothing on a fractional device pixel. That is the edge rule: NEVER an image
  edge inside the box WHERE THE IMAGE STILL HAS WEIGHT (a cap pinned on its own at width - E, any cap
  under a scale transform or a 125% display, drew a bright line along the caustic, about 6 levels at
  fractional widths). In a backdrop-filter a percent subregion draws nothing and `objectBoundingBox`
  primitive units scale the blurs with the width (both measured), so edge pinning is the only way.
  Measured against the old two-piece slice (search bar crops at rest, focused and at a forced
  fractional width; 1600 x 900, 2575 x 1038, 3440 x 1380 and 2060 x 830 at 125%): within the 2-level
  run-to-run noise everywhere. WHY (round 11, performance): a backdrop-filter's reference filter is
  re-sent to the GPU process with EVERY frame the page draws, its feImage bitmaps included, so its cost
  is per image pixel per frame (microbenchmark: about 0.37 ms of renderer compositor time and 0.43 ms
  in viz per 100k image pixels per frame). The old slice was four 1536 x 42 images (258k px) for the
  Home search bar: about 3 ms + 1.5 ms of every frame, which alone held an otherwise idle Home at 120
  fps on a 240 Hz display. The caps are 46 x 42. Keep every bound filter's images small; the same
  per-frame cost applies to each visible bound element (the rail's half-resolution maps are 2 x 102 x
  365, about 1.2 ms). NEVER cap a slice (or the box it
  serves) at `MAX_SIDE`: the bar's focus width is `--hero-max-w`, up to 1773 px, so on a large window
  (2560 x 1380: rest 1206, focus 1773) a `MAX_SIDE` cap unbound it for the whole focus and rebound it
  at the end of the shrink, the very bottom-half shift the slice removes (measured: 206 of 212 focus
  frames unbound before the fix, 0 after; seams at 1206 to 1880 px as clean as at 800).
- Tunables are CSS custom properties on `:root` (`--lg-ctl-*`, `--lg-menu-*`, `--lg-refract`,
  `--lg-rim`, `--lg-rim-lift`, `--lg-meniscus-k`, `--lg-ctl-pickup-blur`, `--lg-menu-pickup-blur`).
  After editing them live, run `window.__auraLiquidRetune()` in the DevConsole to rebuild the
  filters.
- The caustic pickup's opacity is per tier: `--lg-<tier>-rim`, falling back to `--lg-rim` (0.55). Both
  tiers set 0: the menu tier's `--lg-menu-rim` since round 8, the control tier's `--lg-ctl-rim` since
  round 16 (0.3 in round 9), and at 0 `makeFilter` leaves the pickup branch out. Never give either a
  pickup back ("The menu body" below, "The A face is flat to the hairline" above).
- Per tier also: `--lg-<tier>-tone` (a tone map after the brightness, `none` for none) and
  `--lg-<tier>-meniscus-k` (the baked meniscus strength, falling back to `--lg-meniscus-k`; the outer
  hairline keeps the global strength).
- `animateSpan` (two springs, leading edge fast, trailing slow) moves sliding indicators. It writes
  the individual `translate` property plus width / height inline, never `transform`, so any CSS
  transition on a span target names `translate`. In Liquid a span target transitions NO translate,
  width or height (the springs write every frame): a flight leaves the inline `transition` alone,
  because blanking it would cancel the target's running opacity / scale transitions (the droplet's
  grow) and jump them to their end. Options: `snap`, and `spring: "hover"` (the
  snappier, bouncier pair for hover droplets: lead k900/c36, trail k560/c32), and `bounds` (walls the
  span squashes against instead of overshooting past, in both materials: "A SLIDE NEVER LEAVES THE
  LIST" under the left rail). The rail pill and segmented thumbs keep the default pair. A MOVING bound element is UNBOUND (CSS face) for the flight
  and rebinds the exact size at rest. Never hold a lens on a larger map: the map and shade sit at the
  element's top-left at the map's size, so the far edge loses its rim, meniscus and pooled colour and
  they pop back in one `url()` swap. `holdLensForMorph` (a CSS width transition, 380 ms; a no-op on a
  sliced filter) and `holdLensDuringPop` (an opening panel, 500 ms) share that one unbound hold.
  `holdLensDuringPop` is called from `bind()` for `.aura-glass-pop-in`, `[data-lg-pop]` and the chrome
  panels' entrance classes (`POP_SELECTOR`: `.aura-dl-panel-in`; the notifications sheet and bubble
  are `[data-lg-pop]` since round 10; a new keyframe-popped panel class is added there):
  nothing is BUILT mid-pop. When a filter for the panel's size is already built (a menu reopened at
  the same size), the first ResizeObserver callback (before the first frame) binds it and it stays
  bound through the pop (a per-size filter under the pop's scale draws cleanly); otherwise the panel
  stays on its CSS face (also if it resizes mid-pop to a size with no built filter) and binds at the
  settled size when the hold ends. A panel animated by an inline transition sets `data-lg-pop`. `useListDroplet` (`glassListDroplet.ts`) is the shared hover droplet
  for a row list (`data-glass-droplet` on the list); a droplet's hide cancels its spring first so the
  fade runs. Every span is cancelled on unmount.

### The menu body: one uniform material (Liquid menu tier)

"There is still a quite noticeable area around the outer edge of the menu that is noticeably more
translucent than the inner area" (Notifications and Watch Together panels, 2026-11-19; the user leaned
to the translucent look for the whole menu). The cause was the caustic pickup: a raw, saturated,
lifted sample of the backdrop along the sides and bottom (`--lg-menu-rim`, 0.55 then 0.28) over a body
darkened to about 0.26 x backdrop + 5. Even at 0.28, measured with the panel's own CSS face (no
meniscus, no lens) as the reference so backdrop variation cancels out: bottom band +20 and sides +6
over the interior on a cream block, +19 / +3 over the Home posters (raw: interior 27, bottom band 72),
mid lavender page +16 / +5. The displacement, the base and the bezel width were not involved (the
bezel samples inward, and the base floods the whole filter region). So, for every menu-tier surface
(panels, popovers, menus, context menus, dropdowns, dialogs, hover cards; tips pin their old values):

- No pickup (`--lg-menu-rim: 0`), so no edge band at all; the refraction bezel and the outer hairline
  are the only edge cues left.
- The body IS the translucent look: `saturate(--lg-menu-sat)` then a tone map on LUMINANCE that keeps
  the hue (`--lg-menu-tone: <slope> <cap>`, `glassStyle.ts` `readToneTable` / `glassToneNodes`): RGB
  times a gain of luma (up to `TONE_GAIN_K` 2, stored halved in the table), T(y) = cap (1 - exp(-slope
  y / cap)). The CSS face applies it through `--lg-menu-tone-step` (`url(#aura-glass-menu-tone)`, an
  in-DOM filter `glassStyle.ts` installs next to the base and fills from the token; `liquidGlass.ts`
  re-syncs it on every activation, so `__auraLiquidRetune()` reaches it) and the lens bakes the same
  primitives at the same point, so bound and unbound match. A per-channel curve is wrong here: near
  its cap it greys out every bright colour. The arithmetic multiply scales ALPHA by `TONE_GAIN_K` too,
  so it runs on an opaque copy of the input and the input's alpha is put back with `in`: multiplied
  directly, every half-clear layer behind a menu over the mpv video (`html.playing-video`, base
  transparent) came out twice as opaque (a black 0.4 layer: panel alpha 0.95 vs 0.85 with no tone).
- Legibility is the cap: white 0.55 text (row subtitles, "No notifications", the party helper text)
  keeps 4.5:1 over a cream block (face 56, 4.77; was 68, 3.97) and a light lavender one (4.91; was
  4.46 to 4.84); white 0.9 at 9.8 or more. Over dark and mid backdrops the gain lifts the body (mid
  lavender page 31 to 41, Home posters interior 27 to 37) so their colour shows the way it once did
  only in the edge band. Re-measure on a white poster before raising the cap.
- The tint stays dense (0.58 flat, the old mid value): under `html.playing-video` the base is
  transparent, the body samples nothing over the mpv video, and the tint is the whole veil (measured:
  interior over a white frame 113.9, was 114.9). A lighter tint with a stronger gain would turn every
  menu clear over the video.
- Flat face (no top-to-bottom tint or sheen gradient) and `--lg-menu-meniscus-k` 0.35 (the CSS face's
  menu meniscus scales its alphas by the same token): every edge band within 1 level of the interior
  over a uniform backdrop (was 10 to 21). The menu CSS face ring is its own
  (`rgb(0 0 0 / 0.15 0.16 0.24 0.16)` per side), matched to the lighter bound edge pixel (the shared
  ring's 0.55 bottom was 18 levels too dark).
- The darker variant is a token flip (App.css comment above `--lg-menu-sat`): `--lg-menu-sat: 1.4;
  --lg-menu-bright: 0.62; --lg-menu-tone: none; --lg-menu-tint-top / -bottom: 0.62`: the old body,
  uniform, the same contrast over a white poster (4.55) and darker over dark and mid backdrops (mid
  lavender 28).
- Tips and toasts (`.aura-glass-tip`) set `--lg-menu-tone-step: brightness(1)`, `--lg-menu-sat: 1.4`
  and `--lg-menu-meniscus-k: 1` on themselves, so they keep their own look.
