# Neon Glass Logo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Aura's logo everywhere (in-app and app icon) with a vector neon mark that glows with its own fixed purple-to-green light and takes the cursor as a second light, with bevel shading on the large uses.

**Architecture:** One path-data module (`src/brand/auraMark.ts`) is the single source of truth. A React `AuraLogo` component draws it as inline SVG in two tiers (`lit`, `bevel`) and opts into the existing cursor-light pipeline (`src/glassGlint.ts`) through a new `data-glass-light="logo"` tier that writes the pointer vars but draws no ring or interior light. A node script renders the same SVG through headless Chromium (Playwright) for every static use: the index.html pre-React splash (inline SVG string), `src/assets/aura-icon.png`, and `src-tauri/icons/*`.

**Tech Stack:** React 19, inline SVG + SVG filters (`feGaussianBlur`, `feSpecularLighting`, `fePointLight`), CSS custom properties, Playwright (already a dev dependency for `scripts/screenshots/`), `pnpm tauri icon`.

**Spec:** `docs/superpowers/specs/2026-12-10-neon-glass-logo-design.md`

## Global Constraints

- No em or en dashes anywhere (code, comments, commits, docs).
- No WebGL. No per-frame loop while nothing moves; the logo is never in the scroll damage path; any repainting decorative loop is in the `data-aura-scrolling` pause list in App.css and runs at about 30 `steps()` a second.
- The neon is FIXED brand colour: never derived from the theme or `--ln-accent-*`.
- FULL variant at 36 px and up; SMALL (outer outline of each leg and the bowl, no inner parallels: no third line in the lower left leg, no doubled arc right of the bowl) below 36 px and for the 16 to 32 px raster icons.
- The tile (dark rounded square, purple-to-green border) is drawn at 40 px and up; the rail button (22 / 36) draws the bare A.
- SVG filter ids unique per instance (`useId`); filter region bounded to the logo box.
- Cursor glow off, High Contrast themes, reduced motion: own neon + bevel at a fixed top-left key light, never following the pointer.
- Pre-React splash and React BootSplash must match at the handover (size 96, same position relative to the content area, same key-light look).
- Both materials (Matte, Clear) checked by screenshot.
- Gates: `cargo check` (zero warnings) and `cargo test --lib` from src-tauri if any Rust or icon file changed; `pnpm exec tsc --noEmit`; every `scripts/check-*.mjs` via `node --experimental-strip-types`; `pnpm exec vite build --mode verify` (never a default vite build).
- Commit on main, never push. Do not commit `tm_*.html`, `.env.local`, `settings.local.json`. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Visual work (Tasks 2 to 4) is committed only AFTER the user has seen the both-materials screenshots (the spec's promise); until then it stays in the working tree.

## Review Focus

1. Hardware acceleration OFF (Settings): SVG filters must still render and stay cheap; the bevel must not stall the boot splash. Task 3 measures one boot splash frame with acceleration off in the harness, or documents why it cannot.
2. Two logos lit at once (rail A + About) with the pointer between them: both light, neither steals the other's vars. Task 2 checks two instances.
3. Window scaled at 125% / 150% DPI: the SMALL mark at 22 px stays crisp (no half-pixel blur of the 1 px outline). Task 2 renders at deviceScaleFactor 1, 1.25, 1.5.
4. A light or colourful theme: the tile keeps the bloom readable (it glows on the tile fill, not the theme). Task 3 screenshots one light theme.
5. Icon set completeness: `icon.ico` holds 16, 24, 32, 48, 64, 256 frames and the 16 to 32 ones are SMALL renders. Task 4 asserts the frame list.

---

### Task 1: The mark geometry

**Files:**
- Create: `src/brand/auraMark.ts` (import-free)
- Create: `scripts/check-auraMark.mjs`
- Create: `scripts/logo/overlay.mjs` (Playwright: renders the mark at 1024 and compares to the source PNG)

**Interfaces:**
- Produces: `export const MARK_VIEWBOX = "0 0 1024 1024"`; `export const MARK_FULL: readonly string[]` and `MARK_SMALL: readonly string[]` (SVG path `d` strings, drawn as strokes); `export const MARK_STROKE = { full: number, small: number }` (stroke width in viewBox units); `export const TILE: { rect: { x, y, w, h, r }, border: number }`; `export const NEON_STOPS: readonly { at: number, color: string }[]` (left-to-right purple to mint, about `#b77cff` to `#7ff0d0`, measured); `export const TILE_FILL: string`; `export function markSvg(opts: { variant: "full" | "small"; tile: boolean; size: number; idPrefix: string }): string` (a static SVG string with the neon and a fixed key-light bloom, used by the static renders and the index.html splash).

- [ ] **Step 1:** `scripts/check-auraMark.mjs` asserts: every path in MARK_FULL / MARK_SMALL parses (only M L A C Q Z commands, finite numbers, inside the viewBox); MARK_SMALL has fewer paths than MARK_FULL; NEON_STOPS are sorted by `at` in 0..1; `markSvg` output contains no `NaN`, has unique ids prefixed by `idPrefix`, and includes the tile rect only when `tile: true`. Run with node `--experimental-strip-types`: FAIL (module missing).
- [ ] **Step 2:** Measure the strokes of `C:/Users/Smcgr/Pictures/Avatars & Logos/App Logos/Aura/Aura Logo (Custom - 1024x1024).png` (it is line art of straight segments and arcs) and write the path data, tile and stops.
- [ ] **Step 3:** `scripts/logo/overlay.mjs` renders `markSvg({variant:"full", tile:true, size:1024})` with Playwright, thresholds both images to a stroke mask (bright pixels), and prints IoU. Pass bar: IoU >= 0.80 for the stroke mask; also writes a side-by-side PNG to the scratchpad for a human look. Iterate the geometry until it passes.
- [ ] **Step 4:** check script and overlay both pass; tsc clean. Commit (geometry only, no visible change yet).

### Task 2: `AuraLogo` component, lit tier, the `logo` light tier

**Files:**
- Create: `src/AuraLogo.tsx`; Create: `src/styles/aura-logo.css` (imported where App.css imports style sheets)
- Modify: `src/glassGlint.ts` (Tier union + `"logo"`: imageless, no rim ring, still writes `--gx/--gy/--gnx/--gny/--lg-glint-a`; it must not count against `MAX_LIT_GLASS`)
- Modify: `src/AccountButton.tsx` (both uses), delete `src/AuraLogoA.tsx` and its `.aura-logo-a` CSS + reduced-motion rule in App.css
- Modify: `.claude/rules/frontend-ui.md` (cursor light section: the logo tier and its contract)

**Interfaces:**
- Consumes: Task 1 exports.
- Produces: `export default function AuraLogo(props: { size: number; tier?: "lit" | "bevel"; className?: string; title?: string })`. Variant = SMALL below 36, else FULL. Tile drawn when `size >= 40`. Root carries `data-glass-light="logo"`.

- [ ] **Step 1:** Lit look: the stroke in the neon gradient (`linearGradient` from NEON_STOPS), a bloom (blurred copy, low alpha) inside the SVG, and a pointer highlight: a radial mask centred on `var(--gx) var(--gy)` that brightens the stroke toward white, strength `var(--lg-glint-a)`; the bloom group offset by `--gnx/--gny` times a few px. With no vars set (glint off / HC / reduced motion) it renders the plain neon.
- [ ] **Step 2:** Harness check (the mock harness under `scripts/screenshots/`, or a minimal Vite page if the harness cannot mount it): screenshots at 22, 36 and 40 px, pointer far / near the left leg / near the right leg, deviceScaleFactor 1, 1.25, 1.5, both materials; two instances on screen with the pointer between them both light. Save to the scratchpad.
- [ ] **Step 3:** Gates. Do NOT commit (visual).

### Task 3: Bevel tier and the large uses

**Files:**
- Modify: `src/AuraLogo.tsx` (bevel), `src/styles/aura-logo.css`
- Modify: `src/BootSplash.tsx` (96, bevel; replaces `boot-splash-icon` img and its pulse with the bloom "breath", stepped, reduced-motion off, in the `data-aura-scrolling` pause list), `src/LandingView.tsx` (92, bevel; drop the blue radial ring and drop-shadow), `src/views/SettingsView.tsx` About (40, bevel; drop the drop-shadow)
- Modify: `index.html` (pre-React splash: inline the static `markSvg({variant:"full", tile:true, size:96})` string in place of the img; keep the same box and position so the React splash lands on it)
- Modify: `src/App.css` (pause list entry for the breath)

**Interfaces:**
- Consumes: Task 2's component, Task 1's `markSvg`.

- [ ] **Step 1:** Bevel: height field = blurred alpha of the stroke group plus the tile border; `feSpecularLighting` with an `fePointLight` at the pointer (from `--gx/--gy`, set through a small effect that reads the vars only when `data-glint-lit` changes or on the glint's own write; never a per-frame loop of its own) or at a fixed top-left key when unlit; composited in the neon colour over strokes and border. Bloom glows over the tile fill.
- [ ] **Step 2:** index.html static string is generated, not hand-copied: a step in `scripts/logo/render.mjs` (Task 4) or a tiny `scripts/logo/splash.mjs` writes it between marker comments, and the check script asserts the inline copy equals `markSvg(...)` output.
- [ ] **Step 3:** Screenshots: boot splash handover (pre-React frame vs React frame, overlaid, offset < 1 px), landing, About, both materials, one light theme, pointer far / near; one boot frame with hardware acceleration off or a written reason it cannot be measured.
- [ ] **Step 4:** Gates. Do NOT commit (visual).

### Task 4: Static renders and the app icon

**Files:**
- Create: `scripts/logo/render.mjs` (Playwright render of `markSvg` to PNGs; assembles a multi-image `icon.ico` with SMALL renders at 16, 24, 32 and FULL at 48, 64, 256; writes `src/assets/aura-icon.png` (128, FULL, tile) and a 1024 master; then runs `pnpm tauri icon` on the master for the larger PNG / Square*Logo / icns set and overwrites `icon.ico` with the assembled one)
- Modify: `src-tauri/icons/*`, `src/assets/aura-icon.png`
- Modify: tray icon source if it is not taken from `src-tauri/icons` (check `tray.rs`)

- [ ] **Step 1:** Render; assert (in the script) the ico directory lists exactly 16, 24, 32, 48, 64, 256 and that the 16 to 32 frames came from the SMALL variant.
- [ ] **Step 2:** `cargo check` (zero warnings) and `cargo test --lib` (icons are embedded at build); tsc; vite build --mode verify. Show a contact sheet of every icon size in the scratchpad.
- [ ] **Step 3:** Do NOT commit (visual).

### Task 5: Docs, notes, user review, commit

- [ ] **Step 1:** `docs/agents/codebase-map.md` (brand module, AuraLogo, scripts/logo), `.claude/rules/conventions.md` if a convention changed, CLAUDE.md codebase-map line (`AuraLogoA` mention, if any), and one line in `docs/release-notes/v2.5.2.md` under the most fitting section: the new logo and app icon, glowing with its own neon and catching the cursor light.
- [ ] **Step 2:** Controller sends the user the both-materials screenshots and the icon contact sheet. Commit Tasks 2 to 5 only after the user's OK (tuning changes from their feedback first).
