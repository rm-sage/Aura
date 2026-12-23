---
paths:
  - "src/PlayerOverlay.tsx"
  - "src/SourceSwitcher.tsx"
  - "src/AniSkipMenu.tsx"
  - "src/ResumePrompt.tsx"
  - "src/EosSpotlight.tsx"
  - "src/NextUpCta.tsx"
  - "src/SubtitlePicker.tsx"
  - "src/SubtitleSyncPanel.tsx"
  - "src/PlayerPartyHud.tsx"
  - "src/CastSessionBar.tsx"
  - "src/playerMenu.tsx"
  - "src/styles/glass-player.css"
---

# Glass over the video: material only

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## Over the video: material only

The video is a native mpv child window UNDER the WebView2, so `backdrop-filter` samples nothing
there. Every surface over playback uses `.aura-glass-player` (baked dark base, the material's
shading, the glint, no backdrop pass) and is never refracted. A panel that can open both in the app
and over the player switches class or sets `data-liquid="off"` while a player is active (see
`WatchTogetherPanel.tsx` and `SeasonSelect`'s `overPlayer` prop).

### The player A face (round 11, `styles/glass-player.css`)

The user asked whether the player could use the rail's look. What is NOT possible without the
shelved shader: any live blur of the video (a backdrop-filter over the player samples only the
transparent webview, and still costs a GPU pass, so none is ever added). What IS possible, and is
built: everything in the A language that is not the blur.

- Face: Liquid the rail's neutral tint (rgb 14 16 22) plus the even 0.02 white lift, but at 0.86
  instead of 0.30 because nothing behind is blurred; no border ring (the idle rim is the edge), the A
  inner glow at zero alpha since round 17 (`inset 0 0 22px` white 0.012 before, the band of "The A
  control tier"; still four inset entries so state changes interpolate) and the A drop (`0 1px 2px` 0.3, `0 18px 48px` 0.55, a zero third entry). Frosted: the Frosted float
  recipe (rgb 12 14 19 at 0.86 plus a 0.025 lift, white 0.12 ring, lit top / dark bottom hairlines).
  FLAT faces in both (a vertical ramp across the 1100 px bar would step at 8 bits).
- 0.86 is measured: the lightest tint that keeps white 0.55 at 4.5:1 over a pure white frame (face
  about 52 over white, 4.9:1; white 0.6 about 5.5:1). The top-left stack is 0.9; High Contrast 0.95
  plus the 0.35 white edge floor (App.css's floor lists only the page classes).
- Idle rim (Liquid, 0.18 / 0.03 / 0.11, the rail's) on every player surface, ring layer always on;
  the cursor light already lit `.aura-glass-player` (glassGlint's selector), so the rim light,
  dispersion and the 3.5% interior light reach the bar, menus and dialogs.
- Text: one tight shadow (`0 1px 1px` black 0.35) instead of the 2 px + 1 px pair; the stack, toast and
  party HUD inline shadows were tightened to match. Small grey text is white 0.6 or more in every
  player file (was 0.35 to 0.5 in places; a CSS floor in glass-player.css now draws `/30` to `/55` at
  0.60), the time separator 0.5 (`text-white/[0.5]`, which the floor does not match). Accent TEXT inside a player surface
  is `--ln-accent-mark-text` (a CSS remap of `.text-ln-accent` and its /80 /85 /90 inside
  `.aura-glass-player`, so Cast and the subtitle sync panel follow); the raw Mica accent measured 2.1 to
  2.6:1 on a menu over a white frame.
- Selected rows (`.is-selected`, `aria-current`, `aria-selected`; never an on switch): the rail's lit
  label (Liquid accent 34% into white, Frosted the mark text) and, in Liquid, the rail's active-pill
  face (white 0.075, `var(--lg-rim-layer)` first, idle 0.30 / 0.04 / 0.16, inset glow, `0 2px 8px`
  drop). `PlayerMenuRow` puts `data-glass-light="rim"` on its selected row so the cursor light draws
  that rim. Segmented labels inside the player: idle white 0.62, Liquid selected in the lit colour.
- Hover: one sliding droplet per list in Liquid (`useListDroplet`, `.aura-glass-hl.aura-player-hl`: 6 px
  in, 12 px corners, the rail's faint fill white 0.05 to 0.035, no rim): every `PlayerMenuPanel` body,
  Switch source (`.aura-glass-item` rows, 8 px in) and the subtitle search list. Direct row children
  of a droplet list inside a player surface sit at `z-index: 1` over the droplet.
- Radii: docked menus 18 px (12 px rows 6 px in: concentric), the bar 22 px (the rail's), dialogs and
  the stack 20 px, End of stream 24 px, the scrubber tooltip and thumbnail 10 px, the time chip 7 px.
- Measured (round 11 harness: the overlay and every player surface rendered over a pure white and a
  bright busy image where the video sits, text hidden, 5th-percentile contrast of each text box): every
  enabled text in the bar, speed, audio, subtitles, subtitle style, upscaler, More, Switch source,
  AuraSkip, Resume, Next-Up stack and End of stream at 4.5:1 or more in both materials, both frames
  (lowest about 4.7, the selected upscaler row). Only disabled controls (opacity 0.4) stay under.
- The top bar (PlayerOverlay, 2026-11-22, the user: "getting rid of the glass around the
  title/SxxEyy info will help, as well as changing the exit playback button to simply contain a back
  arrow icon with no text, keeping the glass style"):
  - Back button: icon only (the Material back arrow DetailView uses), a 40 px `.aura-glass-player`
    disc (`.aura-player-back`, the material, no backdrop), `aria-label` "Exit playback", the app
    Tooltip "Exit playback" with the `Esc` hint only while windowed (in fullscreen Esc leaves
    fullscreen first), a 2 px white 0.8 `outline` focus ring (an outline, so the material's
    box-shadow stack cannot hide it).
  - Title block (series title, SxxEyy, episode title, chapter range): NO surface. The 4.5:1
    surface rule above is waived for this block ONLY (the user's explicit override); every other
    player text still sits on a player surface. It is plain text vertically centred on the button,
    and the row's `left-6` is the stack's own inset, so the button's edge and the skip card's edge
    line up (it was `left-4`, 8 px off). `playerStackBaseTop` is 84 / 120 (fs / windowed): the
    51 px header plus a 16 px gap. The faded top row takes no pointer events (`pointerEvents` follows
    `controlsVisible`), so a blind click while hidden reaches the video, and an open tooltip hides
    with the controls (`html.aura-cursor-hidden [role="tooltip"]`, App.css).
  - Legibility (`glass-player.css` "The top bar"): the top scrim (`.aura-player-top-scrim`, 0.68 /
    0.55 at 40% / 0.2 at 72% / 0, 10rem; windowed it starts under the 36 px TitleBar), a soft corner
    shade behind the title only (its `::after`, radial 0.22 to 0 over about 760 x 130 px, no edge),
    and a dense tight shadow (two 1 px black rings, a 2 px 0.9 ring, a `0 1px 3px` 0.6 drop; never a
    wide halo). The SxxEyy code is the accent on-glass colour floored at oklch l 0.88 (not 0.8: it
    sits on the bare video), so a dark custom accent stays readable.
  - Measured (r13 harness, both materials, windowed and fullscreen; white text against the
    95th-percentile pixel 1 to 3 px outside the glyphs, then against the bare background with no
    shadow): pure white frame title 7.9 / 7.0, episode title 5.3 / 4.7, SxxEyy 4.8 to 4.9 / 4.1 to
    4.3; bright busy frame title 9.0 / 8.0, episode title 6.0 / 5.3, SxxEyy 5.5 to 5.7 / 4.8 to 5.1;
    a dark navy custom accent SxxEyy 4.7 / 4.0 on white. Before (the old scrim, the one-ring shadow,
    no surface) the episode line measured 2.0 to 2.7 on white, so the scrim and shade are needed, not
    only the shadow. Re-measure before thinning any of the three.
- Unchanged: every behaviour, shortcut, auto-hide timing, the 36 px windowed top-bar offset, the
  vignette and its preceding-sibling rule, and the shelved real-glass rules (they sit at higher
  specificity and still win when the flag returns).

**Real glass is SHELVED** (2026-11-18): `REAL_GLASS_AVAILABLE = false` in `src/realGlass.ts` hides
its Settings row, keeps it out of the "New look options" notice, and never sets `data-real-glass="on"`
(nor sends `player_glass`), so every rule below is dormant: each one is scoped to that attribute (the
vignette through `:has(~ * .aura-player-bar[data-real-glass="on"])`), and the `glassGlint.ts` guard
never matches. Over the video every surface keeps its normal baked fill. Why it was shelved and how
to bring it back: `.claude/rules/mpv.md` "Real glass over video". The notes below describe it as it
would be with the flag on.

Under real glass (`data-real-glass="on"`, `mpv/glass.rs`) the player face is a flat faint tint in
Frosted and only a flat white sheen with a lit rim in Liquid (`glass-misc.css`; a vertical ramp
banded over the smooth blur) with a TIGHT text / icon shadow (one `0 1px 2px` text shadow, no wide
halo: a wide dark halo or drop shadow reads as a dark pill or disc on the lifted glass), NO cursor
glint on the surface or anything inside it (`glassGlint.ts` `usable()` skips `[data-real-glass="on"]`
and the CSS blanks `--lg-glint` / `--lg-rimlight` there: an 8-bit light over the blur banded into
rings), lighter nested Liquid controls (flat buttons get a white sheen with no dark tint or drop and
a transparent border instead of the dark `--lg-face-ring`, which only stands in for the page filter, the
upscaler pill a lit top with no dark pool, `.aura-glass-field` and `.aura-glass-seg` shallower wells;
the Liquid toggle is untouched), the bar's dim time text (`.aura-player-time-dim`) brightened to
white 0.8, and PlayerOverlay's
bottom vignette (`.aura-player-vignette`, an eased smoothstep ramp scaled by `--aura-vignette-a`) drops
to 0 while the bar (`.aura-player-bar`) is marked; the vignette must stay a preceding sibling of the
bar's wrapper. Tuned together with `glass::look` (`.claude/rules/mpv.md`).

Nothing in CSS can soften what sits UNDER a player surface: subtitles are mpv overlays drawn after the
real-glass OUTPUT hook (`blend-subtitles` is never set), so under real glass subtitles beneath an open
player menu stay near full contrast. The only lever is the face's own opacity (a partial dark veil on
docked menus under `[data-real-glass="on"]`, retuned jointly with `glass::look`).

### The buffering overlay (`PlayerOverlay.tsx` BufferingOverlay, App.css "BufferingOverlay legibility" / "size")

Not glass, but it sits on the video, so the 8-bit no-dither rule governs it: no scrim, NO GLOW. A
coloured or dark `drop-shadow` wider than about 3 px is the silhouette blurred, so it hugs the letter
or logo shape and reads as a blob outline (user report 2026-11-19; the old 10 px / 6 px dark halos and
14 px / 16 px accent glows measured a 19 to 29 px coloured band, now 3 to 7 px and no colour), and a
shape-independent ambient light would be a large slow gradient over video, which bands. Legibility is
a tight dark edge only (title: 1 px + 1.5 px outline + 2.5 px contact shadow, same edge darkness on a
white frame as before; logo: 1 px + 2 px). The pulse is opacity-only and the title keeps its 16 s sweep.

Size is about 30% over the old `max-h-32` / `text-5xl` / 12.5 px and scales with the window. The
logo box is sized from the logo's ASPECT RATIO (read on load, `--aura-logo-ar`, `--aura-logo-k` =
ar^-0.2), never from its natural pixels: `max-h-32 w-auto` only capped the height, so a logo served at
420 x 72 rendered 72 px tall. A logo that fails every retry falls back to the text title.

The logo comes from the play target, in the detail page's own order: DetailView's `targetForPlay`
passes the hero's LATCHED logo (`heroArtLatch.logo`, else `detail.logo`, else the preview's), and
`handlePlayStream` falls back to the active target's logo for the same title (Next-Up, retry, source
switch, party sync), then the richest cached meta detail, then the catalog preview (same title only)
and the library row. Never resolve it from the catalog preview first: a catalog row often has no
`logo` while the meta detail does (The Odyssey through AIOMetadata showed its text title).
