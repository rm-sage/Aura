---
paths:
  - "src/settingsControls.tsx"
  - "src/FilterBar.tsx"
  - "src/mediaTypePills.tsx"
  - "src/SearchBar.tsx"
  - "src/ListSearchInput.tsx"
  - "src/EpisodeGroupingToggle.tsx"
  - "src/SeasonSelect.tsx"
  - "src/GlassSelect.tsx"
  - "src/styles/glass-search.css"
  - "src/styles/glass-chrome.css"
  - "src/styles/glass-misc.css"
---

# Glass controls: specular rim, the A tier, selection, segmented controls and switches

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

### The specular rim (Liquid controls, the iOS 26 look)

Liquid in-page controls once read as dark rubber slabs ("buttons like this still don't quite hit the
mark", 2026-11-19, the Settings "Default Metadata Provider" select): a dark face ring and meniscus gave
them a dark bottom OUTLINE (19 against a face of 40 on a Haze Settings card) and no light at the edge,
and over a lighter page the face sat below its surroundings (69 vs 71, bottom edge 38). iOS 26 Liquid
Glass is the opposite: a luminous, low-tint face, a crisp specular rim brightest on the top-left and
bottom-right arcs, a soft inner glow, a soft wide drop. So, Liquid only (Matte is pixel-identical,
measured):

- `--lg-spec` (`html[data-glass="liquid"]`, App.css) is TWO inset entries offset in opposite diagonals
  (`0.6px 1.1px` white 0.36, `-0.6px -1px` white 0.20, blur 0.5, spread -0.25). A band offset (dx, dy)
  is `dx*|cos| + dy*|sin|` thick around a curve, so the light peaks on the top-left / bottom-right arcs,
  runs along the top and the bottom, is dimmer on the sides and fades to nothing on the top-right /
  bottom-left arcs. Keep it two entries: every list that holds it keeps one shape in every state.
- Flat (`.aura-glass-flat`, pill dropdowns, chips, the select): `--lg-edge` = `--lg-spec` + a soft
  inner glow (`inset 0 0 8px -2px` white 0.07) + a faint low pool (black 0.10): four entries, like the
  meniscus it replaced. Face: sheen `--lg-flat-sheen-top` / `-bottom` over tint 0.26 to 0.34, so it
  rises over a dark page (round 6: sheen 0.125 to 0.105, Haze card: face 47 vs 22 around, top rim 94;
  light stand-in: 78 vs 71). Round 13 (the user: the Theme dropdown and accent chip greys are "just
  slightly too light") darkened the sheen to 0.083 to 0.069 (App.css `html[data-glass="liquid"]`, also
  read by a checked `.aura-glass-choice`): the dropdown face L* 19.6 to 15.5 on Haze (-21%), 24.7 to
  21.0 on Mica (-15%), 18.2 to 13.9 on Ember (-24%); hover still lifts it about 2.3 L*, white 0.55
  text keeps 5.0:1 or more. Matte unchanged (scratchpad `r13/surfaces`, `flat.cjs`). Every flat
  control shares the tokens (buttons, selects, chips, tone variants), so it stays one tier; the field
  well and segmented track were already darker than the sheet and are untouched.
  Border `--lg-spec-ring`: a faint lit ring, a touch dark at the bottom. Drop `0 1px 2px` 0.16 +
  `0 6px 18px -6px` 0.30 (two entries). A checked `.aura-glass-choice` restates the same face and ring.
- Floating controls (`.aura-glass-control`) no longer take `--lg-spec` (round 9): their face is the A
  control tier (next section) and their edge the idle rim. Menus get no spec rim either.
- Tinted tones: an even wash and a faint pool (`--lg-ring` pool 0.30, hairline 0.14-0.16, was 0.7-0.8
  and 0.18-0.2) for `.is-primary`, `.is-danger`, `.is-warning`, `.aura-chrome-warn`; their labels are
  lifted toward white in Liquid (primary `--ln-accent-mark` 60% + white, danger `rgb(254 194 201)`, a
  selected chip the mark 70% + white; never the raw accent, which a dark custom colour makes unreadable), because the lighter face dropped an accent label's contrast on a light page.
  An idle chip's `text-white/55` is white 0.70 in Liquid (a `:where` rule, so a hover utility wins).
- `.is-cta` / `.is-cta-danger` take the rim but KEEP the old meniscus's two dark insets: white on a
  light accent is already under 4.5:1 (Haze about 3.2, a pre-existing gap) and the lighter flat edge
  lowered it further (3.24 to 2.92). Every `.is-cta` label is `text-ln-accent-ink` (ConfirmDialog,
  DownloadsClosePrompt, ScrobbleClosePrompt, LinkLoginModal, UpdatePopup, AddonsView), never white or
  `text-black`; `.is-cta-danger` keeps white.
- `.aura-glass-field` stays a sunken well, shallower (black 0.18 to 0.12, top inset 0.30) with the
  bottom-right half of the rim on its lower lip.
- Contrast, measured at the face beside the label (probe in the session scratchpad: Haze, Amethyst,
  Ember and a light lavender stand-in page of about 71): every label at or above its old value except
  neutral text, which stays at 6.1:1 or more (the select 11.7 to 10.6 on Haze, 7.0 to 6.3 on the light
  page). Re-measure on a light page before lightening the flat face further; accent labels are the
  first to fall.
- High Contrast keeps its `!important` 0.35 edge over `--lg-spec-ring`.

### The A control tier (round 9, the user's "Obsidian" pick)

The user compared the round 8 mockup's directions and dialed Direction A with "your iOS 26" tokens:
tint 0.30 (neutral rgb 14 16 22), blur 20 px, saturate 130%, an EVEN white lift of 0.02, shadows
`inset 0 0 22px` white 0.012, `0 1px 2px` black 0.3, `0 18px 48px` black 0.55, no milky vertical sheen,
no dark bottom pool. In Aura that is the Liquid CONTROL tier (`.aura-glass-control`: the rail, the Home
search bar, hero arrows, detail floating buttons, HUD tabs), in the tokens liquidGlass.ts bakes, so bound
and unbound match:

- `--lg-ctl-blur` 20px, `--lg-ctl-sat` 1.3, `--lg-ctl-bright` 1, `--lg-ctl-sheen-top` / `-bottom` 0.02,
  `--lg-ctl-tint-rgb` 14 16 22 at `--lg-ctl-tint-top` / `-bottom` 0.30.
- `--lg-ctl-meniscus-k` 0 (no baked meniscus) and `--lg-ctl-hairline-k` 0 (no baked dark outer hairline;
  liquidGlass.ts reads the hairline strength per tier now, falling back to `--lg-meniscus-k`).
- NO lensed rim band since round 16 (the caustic pickup; "The A face is flat to the hairline" below):
  `--lg-ctl-rim` 0 (round 9: 0.3, an even band all round with `--lg-ctl-rim-pool` 0; round 5: 0.55 pooled
  low) and `--lg-ctl-pickup-blur` 20px, the tier blur (round 9: 12px, 0.6 x the tier blur, the mockup's
  rim blur), so the whole 20 px blur runs in the CSS chain and the filter adds no blur pass.
  `--lg-ctl-rim-pool` stays (1 pools a band along the bottom, 0 keeps it even; it shapes only a band a
  nonzero rim would draw).
- CSS face: `--lg-face-ring: transparent` on controls (no meniscus left for a bare border pixel to
  contradict), `--lg-edge` = the one inner glow entry bound AND unbound, at ZERO alpha since round 17 (was
  white 0.012: "The A face is flat to the hairline" below), `--lg-drop` the A pair plus a zero
  third entry (the three-entry shape).
- Edge definition is the idle rim (the cursor light, below), which stays with Cursor glow off.
- Menus keep the round 8 uniform body (it does not fight A); tips keep their own tokens; flat in-page
  controls keep the round 6 specular rim.

Overrides of earlier approvals, all the user's round 9 pick: round 5/6 control tokens (blur 10, sat 1.6,
bright 0.9, sheen 0.125 to 0.06 over tint 0.10 to 0.26, pickup 7px, the 0.55 pooled caustic), the round 6
`--lg-spec` rim and meniscus on floating controls, the dark `--lg-face-ring` on controls, and the softer
control drop. The search bar keeps its solid base (`data-glass-base`) and its sliced lens; text behind it
now blurs at 20px. It takes NO hover or focus lift in Liquid (`--lg-lift: 0`, glass-search.css): the
generic control hover lift brightened its whole face evenly, even 300 px from the pointer, and the
mockup's A face never lifts; the cursor light and the focus hairline are the feedback. Its placeholder
is white 0.75 (Layout A; 0.40 measured about 3.2:1 against the face).
Its contact shadow is pulled in from the ends (2026-11-23; the user: "a feint black line on the left
side of the bar", seen after unfocus but present at rest too): the tier's `0 1px 2px` black 0.30
lay just outside the whole outline, so beside the rounded ends it was a thin dark line, up to 15
levels under the page, two device px on whichever end a 125% layer offset favoured (ablated: the
entry alone; the bleed hole and corner patch changed nothing). glass-search.css sets
`0 3px 2px -2px` black 0.30 (same three-entry list): the straight bottom is pixel for pixel the old
underline at 100 / 125 / 150% on a mica and a light page, the ends match no contact shadow within
0.5. The bottom arcs keep a lighter crescent and the rail, arrows and other controls keep the tier
shadow; the user left the curved sections as they are (zeroing the entry, or capping the hero
vignette at 0.45 past 70%, would clear them, at a cost to the look). Scripts: session scratchpad
`h/` (`abl.cjs`, `bot.py`, `blur2.cjs`, `prof.py`). That was only the line at rest at a 1600 px
window; the brief one right after unfocus at other window widths was HeroBleed's cut during the
width morph (see "The corner patch" under the hero bleed, 2026-11-24).

THE A FACE IS FLAT TO THE HAIRLINE (round 16; the user, Clear only: "the same light band in most of the
glass elements on the clear style specifically, especially against lighter background colors, like in
this arrow of the hero item and around the menu bar"). The band was the control tier's caustic pickup:
a raw sample of the backdrop at the 12 px pickup blur, saturated 1.6, lifted 1.25 and softclipped, laid
at 0.3 over the face in a band from the edge to about 29 px in (full from about 10 px). The body under
it is tinted and blurred further, so the band was lighter and more saturated than the face exactly
where the face meets the hairline, and the lighter the page, the brighter it read. Measured (scratchpad
`r16/band`: Home with the warm hero art and its bleed, pointer out of the window, surface contents
hidden, luma per device pixel inward from the left and right edges; RISE = the peak 3 to 28 px in minus
the first pixel inside the hairline; pages Mica, Ember, a bright stand-in (Ember with `--ln-bg` rgb 150
112 96) and a light one (Mica with rgb 196 184 178), at 100% and 125%), before / after:
  - Rail: rise +5 to +6 Mica, +13 bright, +9 to +10 light, 0 Ember (its page is too dark to show it) /
    0.4 or less everywhere. Bound minus its CSS face (unbound, `data-liquid="off"`): +1.6 to +3.5 /
    within 0.7.
  - Home search bar: +4 to +6 Mica, +12 bright, +9 to +10 light / 1.7 or less. The band covered the
    whole 42 px bar, so its bound face sat +4 to +10 over its CSS face / within 1.0 (the old bind /
    unbind lower-half shift went with it).
  - Hero arrows (44 px circles over the art): +4 to +6 and a saturated ring (chroma |R-Y| + |B-Y| +20
    to +26) / no rise, chroma +3 or less.
  - Notifications sheet (menu tier, no pickup since round 8): no light band before or after, unchanged.
Ablated one at a time (bright page, bound): `--lg-ctl-rim: 0` alone removed the whole band (rail right
side 96 at 1 px, 108 at 8 px, 95 at 27 px became 95 to 96 flat; equal to the unbound face).
`data-liquid="rim"` (no displacement) and `--lg-refract` near 0 changed nothing, nor did removing the
bleed cut-out under the rail (the blur sampling the lighter page past the edge is not a visible term).
The `--lg-bleed` face layer moves the whole face evenly (-4 without it), the 22 px inner glow under 1
level, the idle rim only its hairline pixel; the drop shadow darkens only the page OUTSIDE (the dark
line beside the hairline). Refraction, the blur, the bleed face, the idle rim and the cursor light are
untouched. Overrides the user's round 9 A pick for exactly two tokens (App.css): `--lg-ctl-rim` 0.3 to
0 and `--lg-ctl-pickup-blur` 12px to 20px. (Round 16's metric called anything under 2 levels "no band";
round 17 below found the rest.) Never give the control tier a pickup back, as for menus: any
raw backdrop sample along the edge reads as a light band over a light page. Performance: each control
filter falls from 13 primitives to 6 (the sliced search bar 30 to 23: no pickup branch, no in-filter
blur; the same images, so the per-frame image cost is unchanged); interleaved A/B on Home with the
pointer sweeping the hero, 76 / 90 / 89 fps against 68 / 77 / 85 with the old tokens (`perf.cjs`).

ROUND 17: NO INNER GLOW EITHER (the user, Clear, after round 16: "I still notice the clear light band in
the app on some surfaces, primarily the menu bar, settings panels, and the search bar. Is it not
possible to get rid of it entirely without compromising some of the glass effect?"). The strict metric
now: any monotonic edge-to-interior ramp of 0.5 level or more, in luma OR any one channel, over 3 or
more device pixels, from the first pixel inside the hairline to the centre (round 16 counted only rises
over 2 levels). Ground truth, the user's screenshot of the Home search bar (45.png, 100%, after round
16; profiles averaged over 26 rows / 800 columns): every side's face falls from the hairline to the
centre, left cap 52.9 to 51.0 over 16 px, right cap 53.3 to 51.4 over about 30 px (B 83.2 to 79.8),
bottom 52.0 to 50.5 over 15 px, top 50.8 to 50.3, all three channels at once (a white lift, not a hue
shift). The band was the A tier's `inset 0 0 22px` white 0.012 inner glow (round 9's A pick): it lifts
the face by 0.006 x (255 - face) at the hairline (about 0.009 on a pill's rounded cap, where more of
the blur lies outside) and fades over about 20 px, and the 8-bit composite turns it into a +1 level step
(+2 where two sides add, in the corners) about 10 CSS px inside every edge of every control-tier face:
the rail, the Home search bar, the hero arrows, the Detail floating buttons, the HUD tabs, every SHEET
(they are the A face with no backdrop pass, so the Settings sections had it too) and the player face.
The rail's active pill and every copy of its face (the selected sheet, History, Detail, HUD tab and
player rows) had the same in small: `inset 0 0 12px` white 0.015, +1 to +2 over the first 5 px.
Measured (scratchpad `r17/band`: `cap.cjs` captures, `ana.py` / `band.py` / `dsum.py` per side and per
channel averaged over every row or column clear of the corners, surface contents hidden; headless
Chromium on the real D3D11 GPU (ANGLE, hardware compositing: the WebView2 path); Mica, Ember-like
red-brown rgb 62 40 42 (the user's rail page), bright rgb 150 112 96 and light rgb 196 184 178 pages;
100% and 125%; pointer out of the window, in the window about 400 px away, and near), before / after:
  - Settings rail and pill on a uniform page: +1.0 over 10 px (100%) / 12 to 13 px (125%) on all four
    sides, all channels / 0.0 from the first pixel inside the hairline.
  - Settings sheets: +1 (G, B) over 12 to 13 px / no ramp (a +-0.3 to 0.8 alternation that runs the
    whole depth is the 8-bit rounding of the translucent face, not an edge term).
  - Hero arrows: 1.4 to 1.6 over 3 (100%) to 12 px (125%) / 0.2 to 0.4, none past the hairline.
  - Home rail and search bar on a uniform page (the hero bleed off): rail 0.0 / 0.0 except the
    hairline's antialiased second pixel at 125%; the bar's residual +-1 code above and below its
    centre is the hero art under its lower half and the title-bar region, through the blur (it is
    there unbound and with no displacement, and it is not symmetric).
  - Pointer in the window but out of reach: identical to out (the idle rim's 0.62 dimming touches only
    the hairline). Pointer near: the cursor light (the interior radial spilling in from the near edge,
    the lit rim, its halo and blue fringe), unchanged and by design.
Ablated one at a time (Home, red-brown, 125%; then cumulatively on Settings): the glow is the ONLY term
whose interior shape depends on the distance to the edge. The rest, each under 0.5 inside the hairline:
refraction (`data-liquid="rim"`: 0.0 on the rail), bound vs unbound (a constant under 0.6, no edge
shape past the hairline pixel), the bleed cut-out on straight sides (`clip-path: none`: a constant shift, no edge shape; NOT on rounded ends, below), the `--lg-bleed` face
layer (the bleed image's own large-scale gradient, the same 60 to 90 px deep inside and outside the
glass), saturate 1.3 vs 1, the drop shadow (outside only; it touches the antialiased hairline pixel at
125%), the base flood, the idle rim (the hairline pixel and, at 125%, the next one). The BLUR'S EDGE is
not a term: a white block 2 px outside the rail's right edge changed no pixel inside it, bound or
unbound, so Chromium's backdrop blur never samples past the border box. But it DOES sample the whole
rectangular border box, and the bleed's cut-out is rounded like the element, so on a rounded surface
over the Home hero bleed the box corners outside the round still hold the page bleed, and the blur
pulls it into the ends. Left open by round 17 (its review, scratchpad `r17/verify`): the Home search
bar's rounded ends lifted +1.2 to +1.5 luma at 100% (+0.6 to +1.0 at 125%) over about 20 px, +2.5 to
+4 in blue, and the rail's corners up to +3.7 (R) / -2.9 (B) along the diagonal. FIXED in round 18
(the bleed's hole is the box, the element paints the corners back: "Banding under fixed glass", the
corner patch, below). Away
from the bleed (Settings, every sheet, the hero arrows, the rail's straight sides) the face is flat to
the hairline now, and nothing of the glass is given up: the blur,
saturation, tint, lift, refraction, base, bleed, drop shadow, idle rim hairline and cursor light are
untouched; what goes is a sub-2-level brightening inside the edge, which read only as the band. Both
entries keep their place at zero alpha (`inset 0 0 22px rgb(255 255 255 / 0)` in App.css, bound and
unbound; `inset 0 0 22px 0 ... / 0` as the first of the player face's four; `inset 0 0 12px ... / 0` in
the pill rules), so every list and keyframe that holds them keeps its shape. Overrides the user's
round 9 A pick for exactly these values: the control tier's `--lg-edge` white 0.012 to 0, the player
face's first `--lg-edge` entry white 0.012 to 0, and the mockup pill's inner glow white 0.015 to 0
(glass-rail.css, glass-pages.css x2, glass-detail.css x2, glass-player.css). Matte is pixel-identical
inside every glass surface (old vs new CSS through the harness's `?old=1` switch, 24 frames, Home and
Settings, three pages, 100% and 125%, pointer out and near: 0 pixels differ). Not changed (deliberate,
their own approved recipes, not A faces): the flat controls' `inset 0 0 8px -2px` white 0.07 glow of the
specular rim, the segmented thumb's `inset 0 0 10px` white 0.02, the faux frost badges'
`inset 0 0 8px` white 0.03 (both materials), and the menu tier's 0.35 meniscus.

### SELECTION in Liquid

Never an underglow, an accent ring, an accent border, an outer glow or a pulse. A slightly brighter
raised glass face (the hover material, a touch stronger) with the accent on the icon and label only.
Toggles that are on: a near-even theme-accent tint in the track (accent 0.34 to 0.44 under a faint
sheen, scaled by the registered `--lg-toggle-on` so it fades over 200 ms while the knob springs) and a
brighter neutral knob; never a full accent fill, an underglow or an outer glow. The toggle is not a
paint-rule element: its box-shadow is its own three-inset list in both states (never name
`--lg-rimlight` on it). Keyboard focus on a toggle is the `.aura-glass-toggle:focus-visible` outline
(a ring utility loses to the toggle box-shadow). Frosted keeps its accent ring / wash. Keyboard
focus on a Liquid row or item is an OUTLINE (the selection box-shadow would beat a
`focus-visible:ring` utility). The segmented thumb is the one exception to "accent on the label": its
label is WHITE and its accent is a faint accent-mark rim (next section).

### Segmented control and switch (round 12, `settingsControls.tsx`, App.css "Segmented control" / "Toggle switch")

The user's ask (screenshot of the Translucent | Glass toggle, now Matte | Clear): "Redesign toggles like these so that
they're more cohesive with the style of the glass style and interact with the cursor glow etc."

- SEGMENTED CONTROL: ONE shared component, `SegmentedControl`. Track `.aura-glass-seg` = the field
  tier's sunken well in Liquid (black 0.20 to 0.13, `inset 0 2px 5px` black 0.32, the lower-lip half of
  the specular rim, a 0.5 px white 0.05 hairline) with an idle rim 0.08 / 0.02 / 0.14 (lower right, a
  lit lip); Frosted a white 0.05 face and a white 0.10 inset hairline. Thumb `.aura-glass-seg-ind
  .aura-seg-thumb` = a raised droplet: Liquid white 0.13 to 0.095, the rail pill's idle rim 0.30 / 0.04
  / 0.16, a two-entry soft drop and a faint `--ln-accent-mark` 22% inset rim (the ONLY accent);
  Frosted the rail pill's accent wash (0.22 to 0.10) and accent 0.32 hairline. Labels: selected white,
  the rest white 0.62 (0.88 on hover). Concentric A radii from the markup: md track 12 / padding 3 /
  thumb 9 (buttons 26 px), sm 10 / 2 / 8 (24 px buttons); `--seg-pad` / `--seg-thumb-r` carry them to
  the thumb (their defaults, a 2 px pill, are a fallback only: every copy is `SegmentedControl`).
- Both track and thumb carry `data-glass-light="rim"`, so the cursor light rings them like any glass
  edge (rim only, no interior image). EVERY `var(--lg-rim-layer)` in these rules has a transparent
  fallback (`var(--lg-rim-layer, linear-gradient(transparent, transparent))`): the property is
  registered with no initial value and defined only on a light surface; every copy carries the
  attribute now, but without the fallback a copy that lost it would drop its whole background. Use
  the `background` SHORTHAND for a layer list holding it (its value carries `border-box`, invalid in
  `background-image`).
- MOTION: the thumb is CSS-sprung, translate + width on `380ms var(--lg-springy)` in both materials
  (measured: about 3% overshoot, 95% at about 150 to 180 ms), `SegmentedControl` writing inline
  `translate` / `width` from the selected button's `offsetLeft` / `offsetWidth`. The first placement,
  a ResizeObserver re-layout and a re-show SNAP (transition off for one style flush). Liquid adds a
  squash-and-settle keyframe (`.is-stretching`, scale 1.05 x 0.84 at 34%, 380 ms, restarted per
  move). Reduced motion: the existing `.aura-glass-seg-ind` entry in the reduced-motion list snaps it
  and drops the squash. Every thumb is a `.aura-seg-thumb` (AniSkipMenu's old `animateSpan` copy is
  gone); the bare `.aura-glass-seg-ind` rules are fallbacks only.
- KEYBOARD: `role="radiogroup"` with `role="radio"` / `aria-checked` buttons and a roving tab stop
  (the selected option, else the first enabled one); Arrow keys, Home and End move AND select,
  skipping disabled options. Focus is an inset outline (2 px, `--ln-accent-mark` 75%, offset -2 px,
  inside the track so nothing clips it); white on High Contrast. `fill` stretches the group to its
  parent with equal segments (the playlist form's M3U URL | Xtream Login tabs, which were hand-rolled
  `.aura-glass-item` buttons).
- SWITCH: `.aura-glass-toggle` keeps its approved look and state colours (Liquid accent tint scaled by
  `--lg-toggle-on`; Frosted white 0.15 off / accent 0.8 on, now with a white 0.06 hairline) with the
  ring layer first and, in Liquid, the well's idle rim 0.08 / 0.02 / 0.14. The Liquid knob is a glass bead: a small specular highlight
  up and left (radial 60% x 48% at 36% 24%) over the milky body, its four-entry shadow list in both
  states, and when on the lower inner shade takes the accent (0.34: light through the tinted track),
  fading with a 200 ms box-shadow transition. Frosted knob unchanged.
- ONE SWITCH COMPONENT (round 12 follow-up; the user: "Ensure the glass toggles and switches ... also
  apply to the rest of the app"). Every switch is `ToggleSwitch`; no file hand-rolls
  `.aura-glass-toggle` markup (the copies had drifted: no knob stretch, no focus ring, one with no
  light). `size`: md 40 x 24 (Settings), sm 36 x 20 (menu rows: the player menus' `PlayerMenuToggle`,
  the Detail stream formatting popover), xs 32 x 18 with a 14 px knob travel (`.aura-toggle-xs`,
  glass-misc.css: the filter menu's "Currently airing only", Library's auto-remove rows, Queue's
  "Remove started series" pill; the filter menu's was a 32 x 16 one-off). `decorative`: an
  aria-hidden span for a switch drawn inside a row or pill that already carries `role="switch"` and
  `aria-checked` (the owner keeps the click, Space / Enter and its row look; roles never nest). Every
  copy carries `data-glass-light="rim"`, over the video too (the player is material only: the track
  has no backdrop pass, the light is a ring). Keyboard focus on the owner rings the SWITCH
  (`[role="switch"]:focus-visible > .aura-toggle-deco`, the Settings outline) and drops the owner's
  own outline and ring utility (`:root [role="switch"]:has(> .aura-toggle-deco):focus-visible`), so a
  switch row shows one focus mark, the same as a Settings switch. AniSkipMenu's skip modes are
  `SegmentedControl` (md) inside the player face: glass-player.css already gives its labels the
  player colours. Verified in the harness (scratchpad `r12f/switches`), both materials, pointer near
  (every track lit) and keyboard focus; Space / Enter flip the owner and restart the knob stretch,
  Arrow / Home move the AuraSkip thumb. Review pass (scratchpad `r12f/review`) over a WHITE frame:
  player switch row labels about 10:1, AuraSkip row labels about 10:1 and its idle segment labels
  5.2 to 6.8:1 in both materials (a disabled row's segments sit near 3:1 at the disabled 0.6
  opacity, as before); no element nests an interactive role inside a `role="switch"`.
- NOT switches (left as they are, swept 2026-11-22): the checkboxes (History's `SelectBox`, the
  service status provider rows, Settings > Backup's native "Include my API keys"), the `aria-pressed`
  chip sets (`.aura-filter-chip`: FilterBar status / sort / year, `MediaTypePills`, ArcGrid's
  wrapping grouping switcher, the hero backdrop picker, the accent swatches, the Perf Monitor's line
  chips, AniSkipMenu's vote arrows), CatalogPicker's scrolling catalog pills, the player bar's Fill
  Screen button, the onboarding theme grid and stepper, the Detail HUD tab bar (`role="tablist"`).
- High Contrast: track and switch keep the 0.35 white inset; the thumb takes a 1.5 px white 0.70 inset
  so it stands out of its track; idle rims are 0 there by `--lg-idle-k`. The Matte (Frosted) ON knob
  takes an inset 1.5 px black 0.75 edge (a white knob on the yellow / cyan track measured 1.5 to 2:1);
  the Liquid knob is unchanged (its on-track is a dim tint, and a three-entry list would snap its 200 ms
  box-shadow transition).
- A very light CUSTOM accent (WCAG luminance 0.6 and up, `isLightAccent` in `accentColor.ts`;
  `themeAccent.ts` sets `<html data-accent-light>`, index.html's pre-paint script too from the cache's
  `l` flag): the Matte ON knob takes an inset 1 px black 0.65 edge (App.css, beside the Frosted switch
  rules). Measured (scratchpad `r14/knob`): a white knob on the Matte track was 1.64 to 1.99:1 for
  #f5f5f0, #fff3a0, #ffff00, #e0e0e0, #fde68a, #a7f3d0 (the lightest built-in, Ocean, is 2.65:1); the
  edge is 3.3 to 4.1:1 against the track at 100% and 150% scale. 0.6 sits above every built-in accent
  outside High Contrast (Ocean 0.53) and below the two High Contrast accents (0.61, 0.75), which already
  had their edge. The attribute is never set for a theme's own accent: every built-in, both
  materials, stayed byte-identical in the harness. On High Contrast the stronger 1.5 px 0.75 rule wins
  (same specificity, later). Liquid needs nothing: its on-track is a dim tint over a dark well, so the
  knob measured 4.1 to 4.6:1 there with the same accents, and it is unchanged.
- Cost: each switch and each segmented track and thumb is a rim-only light candidate (about 0.03 ms of
  recalc each when lit). Settings mounts about 60 switches; only those within reach of the pointer are
  lit (at most 64 surfaces), and the transparent-skip keeps a hidden thumb (opacity 0) out.

### Dropdown (`src/GlassSelect.tsx`)

Every single-choice dropdown is `GlassSelect`, never a native `<select>`: Windows draws a native list
itself (square, opaque, its own blue), so it matched neither material. The trigger is
`.aura-glass-flat.aura-glass-select` (`role="combobox"`), the list is portalled to `document.body` at
z 10650 on `.aura-float-glass`, or `.aura-glass-player` with `overPlayer` (there with a solid base,
glass-player.css, because it opens over the dialog's own text). Arrows, Home / End, Page keys,
type-ahead, Enter, Escape and Tab work as in a native list. `SeasonSelect` stays separate (two-line rows).

- The list carries `data-aura-context-menu`, so a host's outside-press check must exempt that, and a
  host with its own window CAPTURE Escape listener must return early while one is open
  (`SubtitlePicker.tsx`, `AniSkipMenu.tsx`), or Escape closes the host along with the list.
- Focus stays on the trigger while the list is open, and `isTypingTarget` (`useKeybindings.ts`) counts
  the trigger as a typing target. Any new window key listener must ask it, or a type-ahead letter also
  fires a shortcut (X skipped the segment).
- A value no option carries (options still loading) shows the first option, and re-picking that writes
  nothing, as in a native select, so it cannot replace the saved value.
- A Settings search match in Clear (`.settings-row-matched`) is the raised selected-row face with the
  row's label (`.settings-row-title`, marked by SettingsView's search effect) in
  `--ln-accent-mark-text`: no accent ring or glow. Matte keeps its accent wash and ring.
