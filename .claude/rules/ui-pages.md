---
paths:
  - "src/glassSheet.ts"
  - "src/views/{Addons,Airing,Calendar,CatalogPage,Discover,History,Library,Live,Onboarding,Queue,Search,Settings}View.tsx"
  - "src/views/live/GuideView.tsx"
  - "src/LoginView.tsx"
  - "src/LandingView.tsx"
  - "src/StatsPanel.tsx"
  - "src/styles/glass-pages.css"
  - "src/styles/glass-stats.css"
---

# In-page sheets and pages

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## In-page sheets and pages (round 11, `src/glassSheet.ts`, `styles/glass-pages.css`)

The user's ask: "ensure the new glass look (e.g. the sidebar/search bar look) ... is applied to all
other relevant areas of the app ... I want the whole app to feel cohesive and consistent." Every page
outside Home and the detail page now uses four recipes. glass-pages.css is unlayered and loads after
App.css, so it beats App.css `@layer components` (`.glass-panel`, `.cal-today`) without editing it.

- R1 PANEL over art (dense, text-bearing): plain `.aura-float-glass` (the notifications sheet recipe),
  20 px corners, `data-liquid="off"` on very large panels. Used by the detail group; dialogs and
  popovers already conform.
- R2 SHEET, an in-page section or card ON a page (not over art): `sheet(classes, { tone? })` from
  `glassSheet.ts` spreads `className="aura-float-glass aura-glass-control aura-glass-sheet ..."`,
  `data-liquid="off"` and `data-glass-light="panel"`. The A control face with `--lg-backdrop: none`
  (rule `html[data-glass] .aura-float-glass.aura-glass-sheet`, specificity over the Liquid control
  tier). WHY no backdrop: behind a page there is only Mica (already blurred by DWM) or the ambient
  sweep (already soft), so a 20 px blur changed almost nothing, while a backdrop-filter over the
  animated sweep re-filters every frame and every scroll frame (the Calendar alone had about 44
  `.glass-panel` passes). Liquid: never lifts on hover (`--lg-lift: 0`, like the rail), a softer
  three-entry drop (`0 1px 2px` 0.30, `0 12px 32px -6px` 0.45, zero third) because sheets stack.
  Frosted: a FLAT face (white 0.035 over rgb 10 12 16 / 0.22; a large unblurred vertical gradient
  bands) and a short drop. `.is-danger` adds a red 0.22 inset ring (error states; never a
  `border-red-*` utility). It inherits the idle rim, the lit rim and interior light, the zero-blur
  themes' opaque `--ln-panel-solid` rule and the High Contrast 0.35 edge for free. Glass inside a
  sheet is no Backdrop Root problem (the sheet has no filter), but rows inside stay content.
  The cursor light on a sheet is an OVERLAY (round 12 performance, glass-pages.css "PERFORMANCE"):
  while lit (and fading) the sheet's own ring, interior light and border go empty and a `::after`
  (inset -1px, radius inherited, `will-change: transform`) draws them: `paint(aura-rim)`, the
  interior image, then the sheet's `--lg-border-c` border on top, as the sheet painted them (rim
  under the border). It inherits the light's per-element tokens EXPLICITLY (`--gx: inherit` and so
  on: they are registered non-inheriting). A sheet's background repaint re-rasters everything it
  holds; on its own layer only the light does (Settings 2575 x 1038, pointer moving over the rows:
  103 to 219 fps). The overlay paints above the sheet's content (a stacking context on the sheet would
  trap the `fixed` z-[200] dialogs a Settings section renders under the next section), which only
  adds the sub-1% interior wash over the rows. That wash is CAPPED at the round 11 strength (round 12
  review): the overlay's cross-fade amount is divided by `max(1, --lg-glow-surface-k)`, so Surface glow
  acts on sheets from 0 to 100% and stops there (at 250% the uncapped wash peaked near 8.75% white,
  a film over the rows' text and controls). Every sheet is `position: relative` for it, except
  `absolute` / `fixed` / `sticky` ones; the scrolling sheets (`.aura-toc-scroll`, `.aura-live-rail`)
  keep the old in-background light (an absolute overlay would scroll with their content). Pixel
  check against the old drawing: within 5 levels inside a lit sheet; at a lit CORNER the composited
  overlay draws the blue dispersion fringe round the arc like the straight edges (up to about 50
  levels on about 50 pixels; the in-background drawing lost it on the arc), and at 125% scale
  within 12 levels.
  Measured in the harness (1600 x 900, both materials): backdrop passes outside the rail are 0 on
  Settings, Calendar (was about 44), Library, Queue, Discover, Live TV and Addons, and 1 on History
  (its sticky bar, unchanged).
- R3 ROWS inside a panel or sheet: content rows under ONE sliding droplet per list
  (`useListDroplet(".aura-sheet-row")`, `<span className="aura-glass-hl aura-sheet-hl">` as the list's
  FIRST child, the list `position: relative`; use `flex flex-col gap-*`, never `space-y-*`, on such a
  list: the absolute droplet is the first child and `space-y` pushes a margin onto row 1). The droplet
  is a faint fill of its own (white 0.035 to 0.02, no shadow: the rail's round 11 value, which the rail
  lowered in round 12 and sheets kept); Frosted rows keep a white 0.06 hover fill.
  Selected row (`.is-selected`, plus `data-glass-light="rim"` while selected, because the face puts
  `var(--lg-rim-layer)` first and that var is only defined on a light surface) = the rail pill face:
  Liquid white 0.075, `inset 0 0 12px` white 0 (0.015 until round 17), `0 2px 8px` black 0.28, idle
  0.30 / 0.04 / 0.16,
  label `color-mix(accent 34%, white)`, no accent fill, ring or glow; Frosted an accent 0.12 wash, an
  accent 0.30 inset hairline and the label in `--ln-accent-mark-text`. The sheet droplet is full width,
  so it grows in HEIGHT only (`scale: 1 0.8` while hidden, round 12): the shared grow from 0.94 on the
  bouncy spring overshot the list's width by about 1 px for a few frames, and in the Settings TOC (a
  scroller with only `overflow-y` set, so x computed to auto) that flashed a horizontal scrollbar on
  hover (reported round 12; measured 6 to 22 overflowing frames per pass over the TOC in Liquid, 0
  after). Both TOC scrollers (the aside and its inner list) also take `.aura-toc-scroll`
  (`overflow-x: hidden`, glass-pages.css): a scroller on a page that must never scroll sideways says
  so explicitly. Used by the Settings TOC (rows
  full width, leaves indented by padding, no left guide line) and the Live TV group rail (the
  Favorites row keeps its amber label and a hairline under it). Lists whose rows dnd-kit moves (Addons,
  Downloads) get NO droplet (the transforms would desync it): Addons is one sheet holding
  `.aura-content-row` rows (`.aura-sheet-list`: white 0.07 hairlines hidden next to a hovered row, a
  white 0.04 hover fill).
- R4 ART: a poster or thumb gets `<span aria-hidden className="aura-card-bezel" data-glass-light="rim" />`
  as the LAST child of its `overflow-hidden rounded-*` art box (it replaces `border border-white/8`),
  the title `.aura-poster-title` (hovered card: accent 34% into white, frozen under
  `data-aura-scrolling` unless `data-hover-held`; hover hosts `.aura-lib-card`, `.aura-poster-card`,
  `.aura-content-card.is-live`). Grids: Library (`.aura-lib-grid`), Queue, Discover and Catalog
  (`.aura-poster-grid`), Airing (`.aura-airing-grid`, CSS only, CinemaRows untouched). Badges on that
  art are FAUX frost (the gpu-off recipe, no backdrop pass) through the grid scope: `WatchedBadge
  material="frost"` and the remove button `aura-frost aura-frost-btn is-remove` (a rose wash on hover).
  Real frost stays Home-only (bounded by its row virtualization). No card underglow (cardGlow) on these
  grids (scroll FPS). Live TV channel cards (up to 400 mounted) take a STATIC white 0.07 hairline, not
  a bezel: every `[data-glass-light]` is a light-registry candidate re-measured after each scroll.
- CONTENT cards (History entries, the Calendar day overlay, Live TV channels): `.aura-content-card`
  (white 0.03, hover 0.06 when `.is-live`, no border); History's selected card = the selected face
  (Liquid: white 0.075 with a white 0.10 inset hairline; Frosted: accent 0.10 + accent 0.55 hairline).
  A grouped box inside a glass card (Onboarding) is `.aura-content-panel` (the content-group look).
- Calendar: cells are sheets `is-cell` (radius 14, a lighter drop, hover `--lg-lift` 0.035 only when it
  has releases: never a scale (it scaled the date text) or an accent ring); outside-month cells
  `is-dim` (opacity 0.45); today `is-today` = a brighter face (lift 0.05) with a white 0.12 inset
  hairline (Frosted: accent 0.10 wash + accent 0.35 hairline) and the day number on an accent-MARK disc
  (`.aura-cal-today-num`, mark ink). The old `.cal-today` accent ring, 16 px accent glow and 30 px
  violet bloom (a large soft unblurred glow that banded) are gone. Counts use `.aura-mark-chip` (mono,
  mark text on a mark 0.16 wash). A busy day's hidden-posters popout widens (up to ceil(n / rows))
  before it shrinks posters (60 px floor, `POPOUT_MIN_POSTER_H`), then shows a same-size '+N' tile, so it
  always fits inside the window. The DayOverlay's dim + blur is a SIBLING layer, never the wrapper.
- History: the sticky bar's selection wash `.aura-history-select-wash` is an accent-mark 0.06 wash in
  Liquid (no accent border, the Liquid selection rule); Frosted keeps the accent 0.45 border.
- Accent text on dark glass reads `--ln-accent-mark-text` (`text-[color:var(--ln-accent-mark-text)]`)
  and fills `--ln-accent-mark`; a solid accent CTA is `aura-glass-flat aura-glass-press is-cta` with
  `text-ln-accent-ink` (Login, Landing, Onboarding: white or black on a custom accent failed contrast).
  Hand-rolled accent buttons became `aura-glass-flat is-primary`.
- A small button or badge ON a card or poster is `.aura-frost` (`+ .aura-frost-btn`, tones `.is-accent` /
  `.is-remove`), with `.is-faux` (glass-cards.css) when it is repeated many times or sits inside a glass
  panel: the same face, denser, with no backdrop pass (History cards, Live TV's star, the hover card's
  loading badge). Skip `data-glass-light` where hundreds mount; any rule that then sets the background
  needs the `var(--lg-rim-layer, ...)` fallback, or the whole face drops.
- Legibility floor on these pages: secondary text at least white 0.55 (was 0.25 to 0.45 in places).
  Inside a sheet the floor is CSS (glass-pages.css, the Detail panels' two tiers: `text-white/30` to
  `/40` at 0.56, `/45` and `/50` at 0.64, `:where` so hovers win), so every Settings description is
  covered; `settingsControls.tsx` descriptions and the page subtitles (Library, Queue, Airing, Discover,
  Catalog, Calendar, History) are white 0.55 at the source (they measured 3.0:1 at 0.35). Small 10 px
  labels (FilterBar, Discover's Addon / Catalog pills, Addons' "Suggested addons") are white 0.6; a
  filter chip's count is opacity 0.85 of its label; a selected filter chip's label in Matte is
  `--ln-accent-mark-text` (the raw accent on its 0.18 wash put the count at 2.67:1).
- Guide (Live TV): the sticky header lost its `backdrop-blur-sm` (0.96 opaque already; it re-filtered
  on every grid scroll frame).
- Dead CSS removed from App.css (round 11 cleanup): `.cal-today`, `.hover-glow` (its keyframes and its
  reduced-motion, scrolling and idle list entries), `.aura-hud-surface`, `.aura-hud-tab`. `.glass-panel`
  and `.glass-panel-elevated` stay defined in `@layer components` (no markup uses them, so Tailwind
  never emits them): never reach for them.
