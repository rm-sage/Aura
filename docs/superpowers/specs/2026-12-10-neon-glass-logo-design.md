# Neon glass logo: design

Date: 2026-12-10. Status: draft, builder-checked, awaiting the user's approval.

## Intent

The user wants Aura's logo to fit the glass UI and react to light in real time. Unlike every
other glass surface, the logo has its OWN light source: it glows in the fixed purple-to-green
neon of the current static image (`Aura Logo (Custom - 1024x1024).png` in the user's
`Pictures\Avatars & Logos\App Logos\Aura` folder), and it reacts to the cursor light in its own
way rather than taking the standard rim glint. The app icon changes too, as a static render.

## Goals

- One vector source of truth for the mark, redrawn from the 1024 px neon PNG.
- An in-app `AuraLogo` component, lit by its own neon plus the cursor as a second light.
- A bevel tier for the large uses (raised strokes with a specular highlight from the pointer).
- A matching static render for places that cannot run code (pre-React boot splash, Stats share
  card, app icon set).

## Non-goals

- WebGL. Rejected: at the largest use (96 px) a normal-map shader and SVG filter lighting both
  light per pixel from a height map, so the result is not visibly better, while a WebGL context
  costs roughly 10 to 30 MB of GPU memory and 20 to 50 ms to create (estimates, not measured),
  lands on the boot splash when Aura is busiest, falls back to CPU rendering with Hardware
  acceleration off, and needs context-loss handling.
- Recolouring the logo with the theme or custom accent. The neon is fixed brand colour.
- The user-supplied mask / height / normal / glass PNGs. They do not follow the letterform
  (blobby outline, holes in the wrong places, rough normal texture). Fresh maps, if any are
  needed, are derived from the new vector so they align exactly.

## Anti-goals

- A logo that runs work every frame while nothing moves, or that is in the scroll damage path.
- A visible jump at the boot splash handover from the static render to the lit component.
- A small-size mark where the double strokes blur into mush.

## Approaches considered

1. Vector mark lit by the cursor light (CSS / SVG gradients driven by glassGlint's pointer
   vars). Cheap, crisp, both materials. CHOSEN for all sizes.
2. Vector plus bevel shading (SVG `feSpecularLighting` / `feDiffuseLighting` with an
   `fePointLight` from the pointer, over a height field built from the strokes by blur). CHOSEN
   for the large uses only.
3. WebGL shader with a normal map. Rejected (see Non-goals).

User decision (2026-12-10): 1 everywhere, 2 where the logo is large; app icon changes too.

## Design

### The mark (`src/brand/auraMark.ts` or similar: one module, path data only)

- Redrawn by hand from the 1024 PNG: the outlines are straight lines and arcs, so measured
  geometry beats a trace (no potrace / Inkscape is installed anyway). Path data in a 1024
  viewBox, strokes as stroked paths (not filled outlines) so stroke width can change per size.
- Two variants: FULL (every double outline, as the PNG) for 36 px and up; SMALL below 36 px, so
  22 px stays legible. SMALL keeps the OUTER outline of each leg and the bowl (the hollow ribbon
  look) and drops the inner parallels: the third line in the lower left leg and the doubled arc
  on the right of the bowl (user's call, 2026-12-10).
- The TILE is part of the mark (user's call, 2026-12-10): the dark rounded square with the
  purple-to-green border, as the current icon. Every in-app use at 40 px and up draws the tile;
  the rail button (22 / 36) draws the bare A, as it does today. One SVG serves the app and the
  icon renders.
- The neon gradient: purple (about `#b77cff`) at the left leg, through lilac, to mint green
  (about `#7ff0d0`) at the right leg, sampled from the PNG. Exact stops are measured at build.

### Its own light

- Every lit size: the stroke drawn in the neon gradient, plus a soft bloom (blurred copy of the
  stroke, low alpha) so it reads as neon on any theme. The bloom is part of the SVG, not a CSS
  `drop-shadow` on a moving element.
- Optional slow "breath" of the bloom on the boot splash only (replaces today's
  `boot-icon-pulse`), stepped at about 30 steps a second, silenced by reduced motion and listed in
  the `data-aura-scrolling` pause list.
  SUPERSEDED 2026-12-11: the boot splash takes the "prism sweep" instead (a compositor-only light
  band over the tile, refracted in the neon; both splash layers, phase-locked; its faint
  counter-sweep was removed the same day); BootSplash no longer passes `breathe`. Rules and measurements:
  `.claude/rules/frontend-ui.md` "Logo surfaces".
- ADDED 2026-12-11: idle motion on every in-app logo (not the boot splash): the "aurora tide" (the
  neon turning round the A, pre-rendered copies crossfaded) on one shared JS clock (10 Hz), handed
  over to the cursor light as it nears (a rare "spark" running the outline, with a 30 Hz clock
  path, shipped in the first cut and was removed the same day at the user's call). This amends
  "no per-frame loop while idle" under Constraints: the clock stops
  while scrolling, away, user-idle, hidden or off screen, and the logo is still under reduced motion,
  hardware acceleration off and High Contrast. Rules and measurements: `.claude/rules/frontend-ui.md`
  "Logo surfaces" (IDLE MOTION).

### The cursor as a second light (different from the rest of the UI)

- Opts into glassGlint with a new `data-glass-light="logo"` tier, so it reuses the one pointer
  pipeline (`--gx` / `--gy` / `--gnx` / `--gny` / `--lg-glint-a`) and its rules: lit only when in
  reach and visible, nothing runs for a resting pointer, fades out when the pointer leaves.
  The tier draws no rim ring and no interior light.
- Effect, all sizes: a white-hot radial mask over the stroke centred on the pointer, so the
  outline segment nearest the pointer brightens toward white and the bloom leans toward it
  (bloom offset by `--gnx/--gny` times a few px). Strength scales with `--lg-glint-a`.
- Effect, bevel tier: the bloom glows over the tile's dark fill (so it looks the same on every
  theme), and the tile's border catches the pointer highlight as well as the strokes. A height
  field from the strokes and the border (a blurred alpha of the stroke group) lit
  by `feSpecularLighting` with an `fePointLight` placed from the pointer, composited in the
  neon colour over the stroke, so the raised outline catches a highlight on the side facing
  the pointer. With no pointer the light sits at a fixed top-left key so the bevel still reads.
- With Cursor glow off, or on the High Contrast themes (where glassGlint is off), or with
  reduced motion: the logo keeps its own neon and bevel at the fixed key light, and never
  follows the pointer.

### Component and uses

`AuraLogo` (replaces `AuraLogoA.tsx`), props `size` and `tier: "lit" | "bevel"`:

| Use | Size | Tier |
|-----|------|------|
| AccountButton (rail) | 22, 36 | lit (22 uses SMALL) |
| BootSplash (React) | 96 | bevel |
| LandingView | 92 | bevel |
| Settings > About | 40 | bevel |
| index.html pre-React splash | 96 | static inline SVG (tile included), same look as bevel at the fixed key light |
| StatsPanel share card | canvas image | static PNG render |

SVG filter ids are unique per instance (`useId`), and the filter region is bounded to the logo
box so a repaint never grows.

### Static renders and the app icon

- A build script (`scripts/render-logo.mjs`) renders the SVG through headless Chromium (the
  Playwright already used for screenshots) to a 1024 px PNG: the neon mark on the dark rounded
  tile with the purple-to-green border, as the current icon.
- Small raster sizes (16 to 32 px frames in `icon.ico`, the tray icon) use the SMALL variant
  (builder's call, from the anti-goal): the script renders those sizes separately and assembles
  the multi-image `.ico` itself rather than downsampling the 1024 render.
- `pnpm tauri icon <that png>` regenerates the larger `src-tauri/icons/*` (ico, png sizes, Square*Logo).
  `src/assets/aura-icon.png` is replaced by the same render (the Stats share card keeps using it).
- The tray icon is generated from the same set.
- Superseded for the small frames (2026-12-11, after review: the taskbar / tray icon looked jagged):
  the `.ico` frames from 16 to 48 px are TILE-LESS (`scripts/logo/small.mjs`: a grid-snapped filled
  A at 16 / 20, the A in the tile's ink with neon outlines and a halo from 24), drawn at 16x and
  box-filtered; 64 / 256 and every large source keep the tile. The tray and the window icons take
  the frame for their DPI from the embedded ico (`win32.rs`), not tauri's single 32 px default icon.
  Current rules: `.claude/rules/frontend-ui.md` "Logo surfaces".

## Constraints

- No em or en dashes. Both materials (Matte, Clear) checked. Bounded work: no per-frame loop
  while idle; the filter region is the logo box only.
- The pre-React splash and the React splash must match at the handover (same size, same position,
  same static key-light look).

## Left to the builder

- Exact path coordinates and gradient stops (measured from the PNG, compared by overlay).
- Exact bloom radius, highlight radius and specular constants (tuned in the browser harness,
  shown to the user as screenshots in both materials before commit).
