---
paths:
  - "src/App.css"
  - "src/styles/glass-*.css"
  - "src/styles/toast-motion.css"
  - "src/glassStyle.ts"
  - "src/glassGlint.ts"
  - "src/AuraLogo.tsx"
  - "src/styles/aura-logo.css"
  - "src/liquidGlass.ts"
  - "src/glassListDroplet.ts"
  - "src/popPresence.ts"
  - "src/GlassStyleSetting.tsx"
  - "src/AccentColorSetting.tsx"
  - "src/accentColor.ts"
  - "src/themeAccent.ts"
  - "src/useMaterialNotice.ts"
  - "src/auraSettings.ts"
  - "src/ContextMenu.tsx"
  - "src/Tooltip.tsx"
  - "src/nativeTitleTip.ts"
  - "src/GlassSelect.tsx"
  - "src/*Panel*.tsx"
  - "src/*Toast*.tsx"
  - "src/NotificationsBell.tsx"
  - "src/notifFuse.ts"
  - "src/NavSidebar.tsx"
  - "src/RailRow.tsx"
  - "src/railLayout.ts"
  - "src/HeroCarousel.tsx"
  - "src/heroSource.ts"
  - "src/HeroBleed.tsx"
  - "src/bleedTint.ts"
  - "src/heroAmbient.ts"
  - "src/cardGlow.ts"
  - "src/ImageLoader.tsx"
  - "public/aura-glass-rim.js"
  - "src/CinemaRows.tsx"
  - "src/WatchedBadge.tsx"
  - "src/glassSheet.ts"
  - "src/views/*.tsx"
  - "src/views/live/GuideView.tsx"
  - "src/LoginView.tsx"
  - "src/LandingView.tsx"
  - "src/playerMenu.tsx"
  - "src/DetailHud.tsx"
  - "src/AnimeExtrasOverlay.tsx"
  - "src/PersonGrid.tsx"
  - "src/ArcGrid.tsx"
  - "src/HeroBackdropPicker.tsx"
  - "src/SourcePopup.tsx"
  - "src/PlayerOverlay.tsx"
  - "src/SourceSwitcher.tsx"
  - "src/AniSkipMenu.tsx"
  - "src/ResumePrompt.tsx"
  - "src/EosSpotlight.tsx"
  - "src/NextUpCta.tsx"
  - "src/SubtitlePicker.tsx"
  - "src/PlayerPartyHud.tsx"
  - "src/AccountButton.tsx"
  - "src/settingsControls.tsx"
  - "src/FilterBar.tsx"
  - "src/mediaTypePills.tsx"
  - "src/app/NotificationsBridge.tsx"
  - "src/app/PageColumn.tsx"
  - "src/app/useCardContextMenu.tsx"
  - "src/SearchBar.tsx"
  - "src/ConfirmDialog.tsx"
---

# Floating surfaces and the glass system

> Path-scoped: Claude Code loads it when a file matching `paths` is read or edited; for anything
> else, read it before changing any tooltip, menu, popover, panel, dialog, pill, search box or
> Settings control.

# Summary (moved verbatim out of the root CLAUDE.md, 2026-12-14)

## Frontend rules

- **Floating surfaces use `.aura-float-glass`** (`src/App.css` GLASS SYSTEM): menus, popovers, panels,
  dialogs; `+ .aura-glass-control` for floating controls, `+ .aura-glass-tip` for tooltips / toasts;
  `.aura-glass-flat` / `.aura-glass-field` for in-page controls; `.aura-glass-player` (material only, no
  backdrop: the rail's A face at a denser 0.86 tint, `src/styles/glass-player.css`) for ANYTHING over
  the mpv video. Two materials, Frosted (shown as "Matte", formerly "Translucent"; kept by
  installs from before the choice) and Liquid (shown as "Clear", formerly "Glass"; default for new installs; never show "Frosted"), picked
  under Settings > Theme > "Material style" with a "Cursor glow" toggle (and, under it, Edge highlights / Surface glow / Glow size: `glassGlowTune`, portable and synced, default 125% / 25% / 300 px with a `rev` migration from the old 100% / 100%) (`<html data-glass>`,
  `src/glassStyle.ts`; refraction filters `src/liquidGlass.ts`, cursor light `src/glassGlint.ts` + the `aura-rim` paint worklet `public/aura-glass-rim.js` (a crisp cool glint on the rim point nearest the pointer; every ring one 1.5 px rrect stroke so corner arcs light): every VISIBLE surface within 300 px lights while the pointer is over the window (performance rules, round 12: never light what is out of sight, hold during a user scroll, a light frame skipped when under 4.5 ms after the last (every other frame at 240 Hz), sheets lit through an overlay layer, only the bezel lit on a Continue Watching card; frontend-ui.md "The cursor light"), rim-only surfaces opt in with `data-glass-light="rim"`, text with `data-glass-light="text"` (every page title; the Home row titles also take the hero bleed's colour through `src/bleedTint.ts`; no title shimmer since round 11), and one that sets its own `background` puts `var(--lg-rim-layer)` FIRST in it, or its ring is lost). Not `.glass-panel-elevated` (tinted per theme). Drop any `bg-*` / `border-*` /
  `shadow-*` / `ring-*` utility it replaces and set the `--lg-*` hooks instead; a dialog's dim + blur is
  a SIBLING of the card, never its wrapper. The player's top-left stack (skip prompt, Next-Up card)
  is `.aura-glass-player.aura-stack-surface` (the player face at a denser 0.9 tint); over the video
  every text clears 4.5:1 on a white frame, so new player text sits on a player surface, never on the
  bare scrim. The ONE exception (user's call, 2026-11-22) is the title / SxxEyy block beside the
  icon-only back button (the old "Exit playback" pill, still `.aura-glass-player`): plain text on the
  top scrim + corner shade with a dense tight shadow (`.aura-player-title`, glass-player.css; measured
  numbers in frontend-ui.md). Lists and rows on a page are content (`.aura-content-group` /
  `.aura-content-row`), never glass. Catalog cards are content too: a rim-only bezel, `.aura-frost`
  badges on the art, never a backdrop pass on the card itself. An in-page section or card ON a page
  (Settings sections and TOC, empty / error states, Calendar cells) is a SHEET, `sheet()` from
  `src/glassSheet.ts` (`styles/glass-pages.css`): the A face with NO backdrop pass; never `.glass-panel`.
  The Detail page's two panels are menu-tier `.aura-float-glass` sheets and its episode and stream
  lists are content rows under one sliding droplet (`styles/glass-detail.css`); a list holding a
  droplet is `relative`, so landing code measures rows from rects, never `offsetTop`. Text on glass
  is white 0.55 or brighter (sheets and the Detail panels floor `text-white/30` to `/50` in CSS).
  Page titles (`.aura-row-title`) are a static near-white fill (no shimmer) lit by the cursor
  (`data-glass-light="text"`); only Home's take the bleed colour. User-visible copy says
  "Watch Party", never "Watch Together" (code identifiers keep `watchTogether`).
  Every new surface is checked in BOTH materials (Matte and Clear) before it ships: shared classes
  only, and in Clear a selected item lights its label rather than drawing an accent ring.
  Every on/off switch is `ToggleSwitch` and every segmented control `SegmentedControl`
  (`src/settingsControls.tsx`), over the video too: never hand-roll `.aura-glass-toggle` or
  `.aura-glass-seg` markup: rim-lit tracks (`data-glass-light="rim"`), a raised thumb on
  `--lg-springy`, a radiogroup with arrow keys. A switch drawn inside a row or pill that carries
  `role="switch"` is `<ToggleSwitch decorative size="sm|xs" />` (aria-hidden; the owner's focus
  rings the switch).
  Navigation is ONE floating glass rail (`.aura-rail`, `NavSidebar.tsx`, Direction A): Notifications
  (the very top), User Panel, Watch Party and the nav are rows on it under ONE hover droplet that
  slides across every hairline (the old `SidePill` pills are gone); popups
  opened from its rows portal beside it through `RailPopup`, never inside it (its backdrop-filter
  would contain and blur them). Notifications are a side sheet and an arrival bubble that both grow
  out of the Notifications row (`styles/glass-notify.css`): the sheet is DOCKED to the rail's height,
  both sit flush with its top and grow downward, arrivals MERGE into one bubble (count + bump), and nothing on that
  row loops. Small accent marks on glass (dots, badges) use `--ln-accent-mark`, never the raw accent
  (a dark custom accent vanished).
  `ContextMenuHost` renders INLINE at `z-[200]` inside `.aura-app-shell`'s stacking context, so a new
  floating panel must be portalled to `document.body` and exempt `[data-aura-context-menu]` from its
  outside-click guard (see `DownloadsPanelHost.tsx`). Why: `.claude/rules/frontend-ui.md`.

# Full rules

## Where the rest lives

This file was one 3,100-line rules file until 2026-12-14. It now holds only what every surface needs;
each area has its own file, loaded by its own `paths`. A source comment that cites `frontend-ui.md
"Some section"` means the section of that name in one of these. `src/App.css` loads only this file, so
when you edit a block of it, read the matching file first.

| File | Covers |
|------|--------|
| `.claude/rules/ui-controls.md` | Glass controls: specular rim, the A tier, selection, segmented controls and switches |
| `.claude/rules/ui-liquid-filter.md` | Liquid (Clear) internals: the solid base and the refraction filter registry |
| `.claude/rules/ui-accent.md` | Custom accent colours |
| `.claude/rules/ui-cursor-light.md` | The cursor light, the rim worklet, text light and banding |
| `.claude/rules/ui-logo.md` | The neon glass logo: light tier, bevel, splash sweep, idle motion |
| `.claude/rules/ui-home-hero.md` | The Home hero: bleed, underglow, title tint |
| `.claude/rules/ui-home-cards.md` | The Home cards: bezel, frost badges, underglow |
| `.claude/rules/ui-performance.md` | Home performance, scrolling, image fades and CSS containment |
| `.claude/rules/ui-player-glass.md` | Glass over the video: material only |
| `.claude/rules/ui-rail.md` | The left rail |
| `.claude/rules/ui-notifications.md` | Notifications: side sheet and arrival bubble |
| `.claude/rules/ui-detail.md` | The Detail page |
| `.claude/rules/ui-pages.md` | In-page sheets and pages |

## Two materials, one set of classes

Aura draws every glass surface in one of two materials, chosen in Settings > Theme > "Material style"
(and on the onboarding Look step). Both are glass, so the shown names say how they differ (round 13,
the user: "translucent & glass ... are both pretty much glass styles"): Matte diffuses what is behind
it, Clear shows through and bends the light at its edges. Settings search still finds the row by
every old name (Translucent, Frosted, Liquid, Glass, Glass style).

- **Matte** (shown name, formerly "Translucent"; stored value and code name "frosted", the default
  for installs from before the material choice, style A of the glass study): a baked dark gradient
  plus blur and saturate, a lit top hairline (the border's top side, one pixel: round 14, see "The
  rim is a hairline" under the cursor light), a dark bottom one and a drop shadow. Internally (code,
  CSS, comments) the material is still called Frosted, but the UI never shows "Frosted" (user's call).
- **Clear** (shown name, formerly "Glass"; stored value and code name "liquid", internally still called Liquid, the
  default for new installs, style B): one uniform translucent body for menus (no lit edge band, see
  "The menu body" below); on floating controls (the rail, the search bar, pills) the round 9
  "Obsidian" A face (a neutral 0.30 tint, an even 0.02 white lift, blur 20 / saturate 130%, no milky
  sheen, no dark pool, no dark ring; see "The A control tier" below) edged by the idle rim of the
  cursor light system; a thin specular rim on in-page flat controls (iOS 26 style, see "The specular
  rim" below); and an SVG `feDisplacementMap` refraction concentrated at the rim. Morphs: the rail's active pill and segmented
  indicators slide and stretch on a spring, menus grow from their trigger, search bars widen on
  focus (on a sliced, width-independent lens that stays bound while they move).

The choice is `AuraSettings.glassStyle` (`"frosted" | "liquid"`) plus `glassCursorGlow` (shown as
"Cursor glow", default on): ONE device-wide blob (`aura:settings:v1`; only the sync stamp
`aura:settings-updated-at:<scope>` is per scope), cloud-synced, and portable
(`PORTABLE_AURA_FIELDS`), like the theme. What is DRAWN is decided only in `src/glassStyle.ts`,
which stamps `<html data-glass="frosted|liquid">` and `<html data-glass-glint-mode="on|off">`
synchronously before React mounts (`main.tsx`). Under Cursor glow (Settings
only, not the wizard; the rows grey out while Cursor glow is off, in a disabled fieldset, never
unmounting, so Settings search still finds them) `glassGlowTune` (`{ edge, surface, size }`: Edge highlights 0 to 200%, Surface glow
0 to 250%, Glow size 200 to 420 px, plus Reset; `GlassStyleSetting.tsx` `GlowTuneRows`) rides the same
blob: portable (`PORTABLE_AURA_FIELDS`) and synced, `writeSettingsBlob` keeping the local value when an
incoming blob has no key, `sanitizeGlassGlowTune` clamping every read. See "The cursor light" below.

Defaults: `auraSettings.ts` `decideGlassDefaults` runs once per install at module load (marker
`aura:glass-defaults:v1`): an install whose onboarding is complete keeps `LEGACY_GLASS` (frosted, glow
off) and owes the device-local "New look options" bell notice (`useMaterialNotice.ts`, id
`notice:material-style`, in sync.ts `isDeviceLocalNotification`, deep link `sec-appearance`); a new
install gets liquid + glow on. It writes localStorage directly, never `saveAuraSettings` (that would
stamp the sync clock). A blob missing either key reads as `LEGACY_GLASS`. A cloud pull whose blob
lacks a glass key keeps the local value, or takes `LEGACY_GLASS` when this account never synced on
this machine (stamp 0) (`writeSettingsBlob`). `aura:glass-defaults:v1` and `aura:material-notice:v1`
are device-local and never synced.

What is drawn depends on:

- Hardware acceleration off (backend `gpu_acceleration: false`): Liquid falls back to Frosted
  (displacement on software rendering costs whole frames). Read once per launch, and the last
  answer is remembered in localStorage (`aura-glass-gpu-off`, machine-local) so the first frame
  already draws the right material. The Material style row says so (Clear shows as Matte).
- Zero-blur themes (`--ln-blur-elev: 0px`: midnight, contrast, contrast-azure): the attribute stays
  as chosen, glass goes OPAQUE on `--ln-panel-solid` (Liquid keeps its face shading over it) and the
  refraction binder stands down. No theme id is named in JS; the facts are read back from the
  computed root style.
- High Contrast themes set `--lg-glint-off: 1`: no cursor glint, and an `!important` 0.35 white
  edge on every glass class in every state (an accessibility floor, not a look).
- `prefers-reduced-motion` / the Settings override (`data-reduced-motion`): pops become fades, the
  spring tokens collapse (springs snap), presses do not scale, the droplet does not grow.

## Which class

All in the GLASS SYSTEM block of `src/App.css`; per-surface rules in `src/styles/glass-*.css`
(loaded after App.css by `main.tsx`).

| Class | Use | Liquid |
|-------|-----|--------|
| `.aura-float-glass` | Menus, context menus, popovers, panels, dialogs, hover cards | menu tier (densest), refracted |
| `.aura-float-glass.aura-glass-control` | Floating controls on art: the left rail (`.aura-rail`, one surface), Home search bar, hero arrows, detail floating buttons, HUD tabs | control tier (the A face), refracted, idle rim |
| `.aura-float-glass.aura-glass-tip` | Tooltips, toasts, transient bars | menu chain with lighter tokens, NEVER refracted (cheap) |
| `.aura-glass-sheet` (via `glassSheet.ts` `sheet()`) | In-page sections and cards ON a page: Settings sections and TOC, empty / error states, Calendar cells, the Live TV group rail, the Addons list and account box | the A control face with NO backdrop pass, never refracted, never lifts; idle rim + cursor light as a panel ("In-page sheets and pages" below) |
| `.aura-glass-flat` | In-page buttons, `GlassSelect` triggers (`+ .aura-glass-select`), chips (`+ .aura-filter-chip`); tones `.is-primary` / `.is-danger` / `.is-warning` (`+ .is-strong`) | luminous face + specular rim (`--lg-spec`) on a faint lit ring (`--lg-spec-ring`), no backdrop pass |
| `.aura-glass-field` | Text fields (an `<input>` or a wrapper holding one) | shallow sunken well, lit lower lip |
| `.aura-glass-player` | ANYTHING over the mpv video (player menus, bars, panels, party HUD, OSD, the stream-lost modal, the cast bar) | material only, no backdrop: the A face at a 0.86 tint with the idle rim and cursor light (`styles/glass-player.css`, "The player A face" below) |
| `.aura-glass-item` / `.aura-glass-row` | Tabs / nav-like items and rows inside menus; selected = `aria-selected` / `aria-current` / `aria-pressed` / `aria-checked` true or `.is-selected` | raised face + accent label |
| `.aura-content-group` / `.aura-content-row` | CONTENT on a page: Settings lists (sortable addon sources and Available, Keybindings, ChoiceList), any list or table inside a page card. NOT glass: no backdrop, no hooks, no glint, never in the glass reset / paint rule / `GLINT_SELECTOR` / liquidGlass discovery | identical in both materials; fill `--ln-glass-1`, hairlines `--ln-rim-subtle`; states `.is-capturing`, `.is-dragging`, `.aura-keybind-lost` |
| `SegmentedControl` (`settingsControls.tsx`) | Every segmented control (Settings, onboarding, the episode grouping toggle, Airing, Live, the playlist form's tabs via `fill`, the AuraSkip menu's skip modes over the video): never hand-roll one | rim-lit field-tier track, sliding raised thumb on `--lg-springy` ("Segmented control and switch" below) |
| `ToggleSwitch` (`settingsControls.tsx`), drawing `.aura-glass-toggle` + `.aura-glass-knob` | Every on/off switch, never hand-rolled markup: a button, or `decorative` inside a row or pill that carries `role="switch"` (filter menu, Library, Queue, Detail, player menus); sizes md 40 x 24 / sm 36 x 20 / xs 32 x 18 | rim-lit sunken track, glass-bead knob with the Liquid stretch, accent fill when on |

Tips and toasts (`.aura-glass-tip`) are LIGHTER than menus in both materials: the menu face kept
about a quarter to a third of the backdrop plus almost no lift, so a toast over the dark page read
darker than the page itself (bare-page face 17 Liquid / 22 Frosted against a page of 31; "the
settings saved toast looks a little too dark"). The tip face is about 0.25 x backdrop + 37 (Frosted:
its own `--lg-face` with a white layer under the dark one; Liquid: the menu chain and face retuned
through the `--lg-menu-*` tokens on the tip itself, never `--lg-face` / `--lg-backdrop`, so the
zero-blur rule still wins): bare-page face about 44 (Liquid) / 47 (Frosted). White 0.9 text keeps at
least 4.5:1 even over a pure white backdrop (measured 5.27 Liquid, 4.71 Frosted; about 11.5 over the
page). Re-measure that worst case before lightening a tip further.

A plain `title=` is DRAWN as this tip too: `src/nativeTitleTip.ts` (one delegated host, installed in
`main.tsx`) blanks the attribute of the hovered element, shows it as `.aura-glass-tip` after 400 ms, and
puts it back only when the pointer leaves (put back under a resting pointer, it would bring up the OS
tooltip). A press, key or blur hides the tip until the pointer leaves, a scroll only until it moves.
`title=""` suppresses it (and an ancestor's). Use `Tooltip` when the tip needs a position, keyboard
focus or rich content. SVG `<title>` children are not covered.

Dim text on glass has a CSS floor, so a component does not hand-tune it: inside `.aura-float-glass`
(glass-chrome.css) `text-white/30` to `/40` draw at 0.56 and `/45`, `/50` at 0.64; inside
`.aura-glass-player` (glass-player.css) `/30` to `/55` draw at 0.60. Disabled controls are exempt and
hover colours still win; something that must stay dim takes an arbitrary value (`text-white/[0.5]`).
Text OUTSIDE a glass surface is not covered: write 0.55 or brighter there. A field's placeholder is set
the same way (0.55, 0.60 over the player): never add a `placeholder:text-*` utility to an
`.aura-glass-field`.

Glass is the navigation and control layer. A list, table or form row on a page is content and never
takes `.aura-glass-flat` / `-item` / `-choice`; a control INSIDE a content row (a Remove button, a
select) stays glass. A toggle row inside a glass popover is an `.aura-glass-row` (`role=switch`), never
a raised `.aura-glass-flat` (glass on glass).

A card that opens with an inline CSS transition driven by React state uses `usePopPresence`
(`src/popPresence.ts`): never a double rAF started in the effect that requests the mount (React can
batch the mount and the flip into one commit and skip the transition). An anchor snapshot goes in a
layout effect declared before the hook. A popover that took focus gives it back with `usePopFocusReturn`
(same file, a passive effect), never in a layout effect's cleanup: React restores the old focus after it, to
the panel's field still mounted for the exit fade, and focus then falls to `<body>` (Fix match, the score and
the Add menus, 2026-12-12).

The player's top-left stack (skip notice, Next-Up card, tail pill) is
`.aura-glass-player.aura-stack-surface` (round 11): the player A face at a denser 0.9 tint, so the
notice's type reads over any frame (the old black 0.9 fill, white 0.3 border and 40 px backdrop
blur are gone). The skip notice is INTERACTIVE since 2026-12-02 (the control bar's Skip OP / ED /
Recap / Preview pill moved into it): drawn like the card under it (kind, confidence badge and close
X on the header line, the song as title, then one full-width Skip button in the card's
`ACTION_BUTTON` + `.aura-glass-flat.is-primary` style with the Skip Segment key cap), so both
materials draw it with shared classes. It takes the pointer only while visible (inert while faded),
stops only `click` / `dblclick` (never `mousedown`, so a player menu still closes on an outside
press; the video's click layer ignores clicks for 500 ms after one the notice took, since Skip and
Hide take it away in that commit and the rest of a double-click fell through), and Escape with focus inside it closes it (window capture listener). After a hand skip of
the (not Risky) ending that raised the Next-Up card, the card is pinned (it stays up until used,
closed, the end screen, a seek back before its trigger or a new file); a skipped notice never
reserves its slot while hidden, and a closed one only once it is offered again with the controls,
so the card never sits under a gap. When each shows, and why:
`.claude/rules/skip-detection.md` (Next-Up). DevConsole is out of scope. The title block above the stack is NOT a stack surface
since 2026-11-22 (the user's call): see "The top bar" under "The player A face" below.

**Never `.glass-panel-elevated` / `.glass-panel` for a floating surface.** They composite
`--ln-glass-3`, which is TINTED PER THEME (the warm themes push it toward orange); over a wide
element on bright key art that reads as an accent-coloured fill.

### Motion tokens

`--aura-spring-snappy` (+ `--aura-spring-snappy-dur`, 320 ms: k600/c38, 2% overshoot) and
`--aura-spring-bouncy` (+ `--aura-spring-bouncy-dur`, 480 ms: k420/c24, 10% overshoot) are `linear()`
curves sampled from real damped springs (App.css `:root`). Use them only on transform, translate,
scale and sizes, NEVER on opacity: they pass 1, and opacity would clamp or flicker. A pop is therefore
two animations, `aura-glass-pop-fade` beside the shape (`aura-glass-pop-shape` in Liquid,
`aura-glass-pop-frost-shape` in Frosted). The notifications side sheet and arrival bubble grow out of
the rail on their own transitions (see "Notifications" below).
`--lg-springy` stays on the search-bar widths (the maintainer likes it as is). Under reduced motion the
tokens collapse to `linear(0, 1)` / 1 ms; fades keep their durations. The Liquid hover droplet grows
from `scale(0.94, 0.8)` on the bouncy spring.

A pop anchored AT THE POINTER (the context menu and its submenu, `ContextMenu.tsx`) must never
translate across its anchor: it sets `--lg-pop-dy: 0px` (the pop shapes' opening lift, default -4 px
Frosted / -8 px Liquid) and only grows away from the click corner. With the lift, the Liquid menu slid
up over the stationary pointer for about 70 ms; Chromium's layout-driven hover re-test then unhovered
the card under it (`.card-grow` dropped 1.02 to 0.94, read as a "shrink") and lit the menu's first row,
and both flipped back as the spring settled. Hover droplets (`useMenuDroplet`, `useListDroplet`) are
armed by the first real `pointermove`: a `pointerover` with no move (a menu opening or clamped under a
still pointer) never lights a row. That first move lights the row under the pointer; after it,
`pointerover` drives row changes.

Never scale or translate a TEXT-bearing glass element on hover (`.aura-glass-press`, `.nav-tap`, rail
rows, the detail Back button, small chips): the compositor resamples one raster of the label for the
whole transition, so it reads soft and then snaps crisp. Hover feedback is `--lg-lift` plus the glint;
press squashes (`:active`) are fine.

NavPill (the left rail, see "The left rail" below) renders two twin `.aura-rail-pill`, shown by `.is-on`
(opacity plus delayed visibility). A pointer click on the row under the Liquid hover droplet hands
off: the spare twin snaps to the clicked row and fades in while the droplet and the old pill fade out.
Keyboard and programmatic route changes still slide; a re-layout (a breakpoint) snaps.

### Customising a glass element: set the hooks, never the properties

The paint rule sets `background`, `border`, `box-shadow` and `backdrop-filter` from custom
properties. A `bg-*` / `border-*` / `shadow-*` / `ring-*` / `backdrop-blur-*` utility on a glass
element either loses to it or overrides BOTH materials, so drop the utility and set a hook:

- `--lg-lift` (0..0.1): a white lift over the face (hover / selected; registered, animatable).
- `--lg-ring`: an extra box-shadow first in the list (tone hairlines: `.aura-glass-tone-danger`,
  `-warning`, `-success`, `-accent`).
- `--lg-deco`: one extra background layer (the select chevron, a tone wash).
- `--lg-origin`: where `.aura-glass-pop-in` grows from (the trigger side, `50% 50%` for a dialog).

An animation on a glass element that touches `box-shadow` must carry the glass list
(`var(--lg-ring), var(--lg-rimlight), var(--lg-edge), var(--lg-drop)`) in every keyframe (see
`AppToast.tsx`, `styles/glass-chrome.css`), or its fill erases the edge and meniscus. `--lg-rimlight`
is registered with no initial value, so a box-shadow that names it on an element outside the glass
`:where` reset is invalid and renders no shadow.

NO INLINE STYLE FROM SCRIPT: no `<style>` in a component and no `setAttribute("style", ...)`. Tauri adds
a nonce to the release CSP's style-src (index.html has `<style>` blocks), and a browser then ignores
`'unsafe-inline'`, so both are dropped in INSTALLED builds while `tauri dev` looks right (until v2.5.2
toasts had no motion, and the base floods, left with no colour, were opaque black over the video).
Keyframes go in a bundled stylesheet (`styles/toast-motion.css` for the three toasts); a style set from
script goes through `el.style`, which is also what React's `style` prop does.
`scripts/check-cspStyles.mjs` checks the source.

App toasts never stack a duplicate: `showAppToast` with the same message, tone and scope as a visible,
non-leaving toast restarts that toast's timer, bumps its count (a quiet `×N` badge at the right edge,
with equal padding on both sides so the centred text never moves, plus an sr-only "N times" so the
live region re-announces) and plays `playRepeat` (`AppToast.tsx`): a WAAPI 360 ms scale 1 to 1.035
settling on `--aura-spring-bouncy`, a `--lg-lift` flash to 0.08 and a faint halo carrying the
glass list. Reduced motion keeps the lift and halo only; a repeat during the entry flash skips the
scale. Toast colour is the THEME accent, never a fixed blue: the entry flash keyframes use
`rgb(var(--ln-accent-rgb) / a)` and `playRepeat` reads `--ln-accent-rgb` off the toast when the bump
starts (`haloRgb`), so a theme switch is honoured; only a `danger` toast glows red. Default and
success toasts carry NO coloured hairline (no `.aura-glass-tone-accent` / `-success`): the accent
ring read as a persistent line of theme colour round the toast ("would look better if it weren't
there"; measured on Ember, Frosted outer ring 99,62,29 over a page of 16,12,8, Liquid inset ring
91,70,51 against a 45 neutral rim), and the neutral glass edge already defines the shape. A
`danger` toast keeps its faint red `.aura-glass-tone-danger` hairline (semantic, not the accent).
The same holds for every toast-like surface (round 8): `PartyToast.tsx` and `FlyUpToast.tsx` carry no
accent or green ring on a default or success toast and play an entry flash in the theme accent
(`aura-party-toast-flash`, 560 ms, beside the slide; `aura-flyup-flash`, 960 ms, peaking with the pop
at about 290 ms), keyframes (`styles/toast-motion.css`) in `rgb(var(--ln-accent-rgb) / a)` carrying the
glass list (`GLASS_SHADOW` in `AppToast.tsx`) in every frame; a FlyUp error keeps its red hairline and flashes red, a party host
change (`leader`) keeps its faint amber `.aura-glass-tone-warning` hairline (the crown's colour) and
flashes amber. A FlyUp success keeps its `text-emerald-100` label. The in-player party pill's "stream
selected" pulse (`aura-party-attention`, `PlayerPartyHud.tsx`) swells an accent halo and 1 px ring
from a NEUTRAL rest (no accent border) and carries the glass list; it stays `.aura-glass-player`
(material only). Under reduced motion it does not pulse: the peak halo and ring are held still. `.aura-glass-tone-accent` / `-success` (`styles/glass-misc.css`) are now unused and
kept only for a surface that needs a persistent tone ring. Never a hard-coded `rgb(91 164 255)` (the
Mica accent) for a toast glow: read the token. The host keeps its list in a synchronous model (two raises in one tick still merge) and
evicts a leaving toast first, else the stalest raise, clearing its timer.
Screen readers: AppToast, PartyToast and FlyUpToast are NOT live regions themselves. Each host renders
an always-mounted sr-only `role="status"` region (plus a `role="alert"` one for danger) through
`useLiveAnnouncer` (AppToast.tsx), even with no toast showing, and writes it on every raise and bump
("message, N times"): cleared, then written 60 ms later, raises inside that beat joined so none is lost.

Box-shadow lists keep ONE shape in every state, so state changes interpolate: a bound element's
`--lg-edge` is `--lg-meniscus-clear` (the meniscus at zero alpha, App.css `:root`), never `0 0 #0000`.
A state ring must have the same inset / outer shape as its rest value (the Liquid search shell and
`.aura-glass-field` rest at `inset 0 0 0 1px rgb(255 255 255 / 0)`). An inset entry against an outer
one does not interpolate and snaps. The twin keeps the list shape, but the bind / unbind swap itself
is SNAPPED, never faded: the filter's meniscus, caustic and hairline change in one `url()` swap, so
`liquidGlass.ts` `snapEdge` (called by `clearFilter` and `bindEntry` on every swap) finishes the
box-shadow and border-color transitions the swap starts. Faded, an unbind showed a flat, too bright
face for about 100 ms and a rebind a doubled, too dark meniscus for about 150 ms (the "bottom
highlight vanishes during the animation" report: every motion unbinds on purpose).

The Liquid CSS face's 1px border ring on FLOATING glass (`.aura-float-glass`, `.aura-glass-control`) is
`--lg-face-ring` (four sides, darkest at the bottom), never transparent (flat in-page controls are never
bound and take `--lg-spec-ring` instead, see "The specular rim" below): inset box-shadows paint only inside the padding box, so a transparent ring showed the
bare face as a crisp bright line along the bottom, about +100 levels over the bound edge on a light
page, permanent on the never-bound flat pills and smeared by their press spring. A bound element
keeps `--lg-border-c: transparent` (the filter draws its own hairline); that rule sits after the
Liquid selected / choice rules so no state brings the ring back while bound. A new Liquid state
rule that sets `--lg-border-c` uses `var(--lg-face-ring)` on floating glass and `var(--lg-spec-ring)`
on a flat control, never `transparent`. The paint rule sets
`border-width` / `border-style` / `border-color` as longhands because the `border` shorthand cannot
take a four-colour var. A face with the ring takes `--lg-meniscus-ringed` (the meniscus with its 0.5px
inset hairline at zero alpha), never `--lg-meniscus`: the ring IS the filter's one outer hairline
pixel, and the inset hairline drew a second dark line one pixel inside it, about 20 levels darker
than the bound face, which snapped away at every rebind (the search bar's "sudden change at the top
half" after its shrink). `--lg-meniscus` with the hairline was only on the borderless nav pill
(`.aura-glow`), which the left rail replaced (round 9); nothing paints it now.

## Backdrop roots: the dialog trap

An element with `backdrop-filter` samples only up to its nearest Backdrop Root. ANY ancestor with
`backdrop-filter`, `filter`, `opacity < 1`, a mask or a clip-path is one. A glass card inside a
`bg-black/60 backdrop-blur-sm` scrim wrapper therefore blurs and bends a flat black image. Dialogs
render the dim + blur as a SIBLING layer (`<div aria-hidden className="aura-modal-backdrop-in
absolute inset-0 bg-black/60 backdrop-blur-sm" />`), keep the centring wrapper free of filters and
opacity animation, and fade the sibling. `ConfirmDialog.tsx` is the reference. The same applies to a
glass button nested inside a glass panel: use `.aura-glass-flat` there (no backdrop pass).
The Home search focus dim (`SearchBar.tsx`) is a 0.7 black dim with NO blur, so the bar refracts the
real page.

A FINISHED opacity animation that still fills (`both` / `forwards`) keeps its element a Backdrop Root
forever, even at opacity 1. `.aura-view-enter` (the wrapper of every view) once held `both`: every
glass surface in every page then sampled only the view's own pixels, never the opaque `--ln-bg`
behind them, and over that transparent backdrop the blur came out mostly transparent with the crisp
page showing through it. Poster titles (text on nothing) read sharp through the Home search bar while
the opaque posters blurred (measured: max luminance swing from the titles under the bar 164 levels
held, 44 with `backwards`). An enter animation on a wrapper that holds glass fills `backwards`; its
`to` frame is the base style, so nothing visible changes.

## Portals and the context menu

**`ContextMenuHost` renders its menu INLINE at `z-[200]`, not through a portal** (only its hover
SUBMENU portals, to `document.body`), and it sits inside `.aura-app-shell`, which is its own stacking
context (`position: relative; z-index: 0`). A floating panel rendered in that same context at any
z-index therefore paints OVER any right-click menu raised from its own rows, while that menu's
submenu appears from nowhere. Portal the panel to `document.body` and exempt
`[data-aura-context-menu]` from its outside-click guard (see `DownloadsPanelHost.tsx`).

A surface portalled to `document.body` from inside the detail page (HeroBackdropPicker,
StreamMetaBadges, NoticePopover) sits outside the root that fades on close, so it must react to
DetailView's `closing` flag itself (close, or fade and go click-through).
