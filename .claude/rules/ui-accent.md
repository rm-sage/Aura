---
paths:
  - "src/accentColor.ts"
  - "src/themeAccent.ts"
  - "src/AccentColorSetting.tsx"
  - "src/ThemeEngine.tsx"
---

# Custom accent colours

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## Custom accent colour (`src/accentColor.ts`, `src/themeAccent.ts`, `src/AccentColorSetting.tsx`)

Any theme can take a user-picked accent: `AuraSettings.themeAccents` (theme id -> `"#rrggbb"`, default
empty), edited by Settings > Theme > "Accent colour" for the CURRENT theme. It rides the AuraSettings
blob, so it is portable (`PORTABLE_AURA_FIELDS`) and cloud-synced; `sync.ts` `writeSettingsBlob` keeps
the local map when an incoming blob has no `themeAccents` key (a build from before it). Every read
validates it (`sanitizeThemeAccents`: plain object, theme-id-shaped keys, hex values normalized to
lower-case 6 digits, at most `MAX_THEME_ACCENTS` 32 entries). An id this build does not know is KEPT
(a newer build's theme, so this build does not delete it on its next push) and never applied.

- What is drawn: ONLY `src/themeAccent.ts` writes it, as three INLINE custom properties on `<html>`
  (`--ln-accent`, `--ln-accent-rgb`, `--ln-accent-ink-rgb`), which beat every `:root[data-theme]`
  block; no override, no inline properties. A very light override (luminance 0.6 and up) also sets
  `<html data-accent-light>` (the Matte switch knob's dark edge, "Toggle switch" above); the pre-paint
  cache carries it as `l: 1`. `applyThemeAccent` runs from ThemeEngine's `applyTheme`
  (before it caches the splash accent), from `installThemeAccent` (main.tsx, before React mounts) and on
  every `aura:settings-changed` naming `themeAccents` (a pick, a reset, an import, a cloud pull).
- Cold start: `themeAccent.ts` caches the token set as `aura:accent-vars` (`{ t, v }`, one entry,
  device-local, derived, never synced) and index.html's pre-paint script applies it when `t` matches
  `aura:theme`, so the first frame already has the custom accent; `aura:accent-rgb` (splash glow) is
  refreshed from the computed triplet after every apply.
- Every OTHER accent token is DERIVED from the triplet once, on `:root` in App.css (`--ln-accent-glow`,
  `--ln-accent-hover` 84% + white, `--ln-accent-press` 80% + black, `--ln-accent-on-glass` 60% + white),
  never restated per theme with a literal: a literal would ignore the override.
- MARKS (round 10): a small accent mark on dark glass (an unread dot, the rail's count badges, the
  notification sweep, chip and washes) uses `--ln-accent-mark`, the accent with its OKLCH lightness
  floored at 0.66 (relative colour syntax, `@supports`-guarded, falling back to on-glass); accent TEXT
  on glass (a chip label) uses `--ln-accent-mark-text` (on-glass floored at 0.8, 4.5:1 on menu glass);
  text on a mark is `--ln-accent-mark-ink-rgb` (dark). Every built-in accent is lighter than both
  floors (0.676 and up), so only a dark custom accent changes: #1a2050's raw dot measured 1.04:1 on the
  sheet. They live in their own `:root` block AFTER the first one, whose `:root[data-theme="mica"]`
  half would outrank a plain `:root` override (a token added there never took the `@supports` value). Tailwind
  `ln-accent-hover` / `-press` / `-dim` read those (`-dim` was a fixed `#3D7FCC`).
  Selected and checked LABEL text on dark glass (a selected `.aura-glass-item` / `-row`, a selected
  Liquid control, checked choice labels, `.aura-glass-flat.is-selected`, the Matte rail's lit row, and
  `.is-primary` at 78% into white in Matte, 60% in Liquid) uses `--ln-accent-mark`, never the raw accent; so do ChoiceList's
  selected ring and dot (`settingsControls.tsx`). Washes, hairlines and backgrounds keep the raw
  accent. Built-ins are unchanged (all above the floor).
- Text on a SOLID accent fill is `text-ln-accent-ink` (`--ln-accent-ink-rgb`), never `text-black`: black
  for every built-in accent (all light, so nothing changed for them), and for a custom accent black or
  white by WCAG contrast (`inkFor`). A colour literal that means "the accent" (a `rgba(91,164,255,...)`
  shadow) is a bug: use `rgb(var(--ln-accent-rgb) / a)`. Brand marks (the Aura logo glows, the
  spectral `aura-bar-glow`) stay literal on purpose.
- The picker: `.aura-float-glass` popover portalled to `document.body`, Escape in a window capture
  listener (stopped), outside press closes except on `[data-aura-context-menu]` / `[data-perf-monitor]`,
  a wheel elsewhere closes. Saturation / brightness square and hue slider (`role="slider"`, arrows,
  Shift x10, Home / End, PageUp / PageDown), hex field (Enter or blur commits), the theme default plus
  every other theme's accent as swatches. Dragging PREVIEWS (`previewAccent`: inline variables at most
  once per frame, React state only inside the popover); release, key-up, a swatch, Enter COMMIT (one
  save, one sync push). Closing with an uncommitted preview re-applies the stored value; committing
  the theme's own default stores nothing (the entry is removed). The SV square and hue gradients are
  full-range colour fields (about one code per pixel), so they need no dither.
- Contrast: against the theme's base (`THEME_SWATCHES.base`). Below 3:1 the row and the picker WARN
  (never block); on the High Contrast themes (`useGlassState().contrastFloor`, the `--lg-glint-off`
  fact, no theme id named) the floor is 4.5:1, because their accent also colours small labels, and
  only swatches that clear it are suggested. The picker's own Done / Reset are neutral, so a bad pick
  never makes the way out unreadable.
- Accent-keyed caches follow by themselves (the cursor light is white since round 9 and reads no
  accent), toasts read `--ln-accent-rgb` when a bump starts, the History heat map when it opens.
  `aura:accent-changed` (`detail.preview`) fires after every apply and preview frame for anything that
  must re-read sooner.
