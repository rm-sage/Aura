---
paths:
  - "src/NavSidebar.tsx"
  - "src/RailRow.tsx"
  - "src/railLayout.ts"
  - "src/AccountButton.tsx"
  - "src/PartyButton.tsx"
  - "src/partyAnchor.ts"
  - "src/WatchTogetherPanel.tsx"
  - "src/styles/glass-rail.css"
---

# The left rail

> Split from `frontend-ui.md` (the shared rules: materials, which class, hooks, motion). Read that first.

## The left rail (`NavSidebar.tsx`, `styles/glass-rail.css`, round 9)

Direction A ("Obsidian rail") of the round 8 mockup, picked by the user. It replaced the bare centred
nav, its `.aura-glow` pill, the three `SidePill` controls (User Panel and Watch Party fixed top-left,
Notifications fixed bottom-left) and the under-800px `.aura-nav-rail` padding hack.

- ONE glass surface: `<aside class="aura-rail aura-float-glass aura-glass-control" data-aura-rail
  data-glass-light="panel">`, the shared control-tier material in both materials (Frosted draws
  Frosted), so material tokens reach it like any floating control; it never lifts on hover
  (glass-rail.css). 204 px wide, 22 px corners, padding 10. It is an IN-FLOW flex item of the app
  body (`flex gap-3 p-3`, App.tsx), `align-self: center`, `max-height: 100%`: it hugs its content,
  centres under the 36 px title bar and the page column starts at 12 + 204 + 12 = 228 px with no page
  reserving space by hand (nothing scrolls under it, so no `data-glass-base`). It hides with the body
  during playback and is absent on landing / onboarding.
- Top to bottom (round 12, the user moved Notifications to the very top): `.aura-rail-sec` with
  Notifications (`NotificationsBell`), a hairline, `.aura-rail-sec` (User Panel = `AccountButton`,
  Watch Party = `PartyButton`), a hairline, and `<nav class="aura-rail-nav">` with ONE
  `.aura-rail-list` (Home, Library, Queue and Airing sub-rows, Discover, Live TV, Calendar, History, a
  divider, Addons, Settings). Rows (`RailRow` for the section rows,
  `NavRow` for the nav) are LIST ROWS on the one surface, never glass pills: transparent, `.aura-nav-row
  .nav-tap` (press squash, Liquid's droplet rule), label colours in glass-rail.css.
- TREE CONNECTOR and its click light (2026-11-25; the user: "redesign the click animation to be more
  cohesive with the physics based light theme of the app"). Library's trunk, the ticks and the last
  row's rounded L are ONE svg over the list (`NavTree`, `.aura-rail-tree`, z 1: over the pill, under
  the rows), NOT the sub-rows' ::before / ::after: as pseudo-elements they took every transform the
  row got, and the 280 ms `scale(0.92)` click pulse (`SUB_PULSE`, a Material curve, the one
  off-vocabulary motion in the rail) threw the trunk about 6 px right and back. The pulse is gone; the
  lines never move. A click into Queue / Airing runs LIGHT along them: a cool-white glint (core
  232,241,255, a 22 px tail at 0.34, a 3 px halo at 0.12, the blue 70,150,255 fringe 1 px behind: the
  cursor light's colours) from Library's bottom edge down the trunk into the clicked row, the head on
  `--aura-spring-snappy` (k600/c38, close to the pill's leading spring) as WAAPI on
  `stroke-dashoffset`, faded in and out on the cursor light's curves (260 ms ease-out cubic in, 600 ms
  in-out sine out from the landing). It leaves the branch to the active child LIT (white 0.38 in Clear,
  the accent mark at 60% in Matte; the lines never showed which child was active). Sibling to sibling,
  only the new stretch runs and only the old stretch fades; leaving Library's family fades the branch
  (220 ms). Reduced motion: no run, a crossfade. High Contrast: no glint, branch white 0.6. GPU off: no
  blue fringe. Dashes are written so a spring's overshoot cannot unlight anything (a dash ENDING at the
  head and longer than 2L; a dash starting at 0 lost the trunk's root at the 1.02 peak). PIXELS: the
  svg is painted at its origin ROUNDED to the device grid and a border edge lands on round(v), so
  every line is centred on the device pixel the old border painted, counted from the rounded origin.
  Measured at REAL display scale (`--force-device-scale-factor`, not Playwright's deviceScaleFactor):
  the trunk lands on the old column at the old strength at 100 / 125 / 150 / 175% with the rail on
  whole and half pixels; only the elbow's antialiasing and the old double-drawn tick junction differ
  (scratchpad tree/abr). Flooring, or counting from the unrounded origin, moved the trunk a column and
  split the ticks over two rows.
- NO lit row while Home shows SEARCH RESULTS (2026-11-25, the user: "disable the menu bar highlight so
  Home doesn't appear to be selected"): App passes `active={null}` while `homeSearchActive` (Home's
  `aura:home-search-changed`); the pill fades out, no `aria-current`, no lit tree branch. Clicking Home
  clears the search (`homeResetKey`) and lights it again.
- Lit state: nav row `aria-current="page"`, Library `data-parent-lit` while Queue / Airing is the page,
  a section row `.is-active` (its panel open, in a party). Frosted: the accent. Liquid:
  `color-mix(accent 34%, white)`. A section row also takes a faint wash (it has no pill).
- The active pill `.aura-rail-pill` (`data-glass-light="rim"`) is a NESTED inner pill with no backdrop
  pass (inside the rail it would sample only the rail: Backdrop Root). Liquid: white 0.075, `inset 0 0
  12px` white 0 (0.015 until round 17: a +1 to +2 band inside the pill, "The A control tier"), `0 1px
  5px` black 0.28 (the mockup's `0 2px 8px` reached about 10 px down and the nav scroller's 6 px
  padding cut it 1 sigma out, a 2 to 3 level line under Settings; 5 px blur is 2 sigma at the cut, under
  one level; the pill-face copies elsewhere sit in no such clip and keep `0 2px 8px`), 13 px corners,
  no accent; the cursor-light system draws its
  rim, so both pill rules put `var(--lg-rim-layer)` FIRST in their `background` (a pill face set alone
  replaced the ring: no lit or idle rim); Liquid idle strengths 0.30 / 0.04 / 0.16 (the mockup's pill).
  Frosted: the old style A accent wash and inset hairline, glow `0 0 6px` (sigma 3: 2 sigma at the nav
  scroller's 6 px clip; the old 12 px glow was 1 sigma there and drew a hard line). The rail's count badges (`.aura-rail-count`, `.aura-rail-unread`) fill with the accent MARK
  (`--ln-accent-mark`, see "Custom accent colour") and take `--ln-accent-mark-ink-rgb` (dark: a mark is
  always light); a raw dark custom accent fill vanished on the rail (review round 10). The User Panel
  monogram (`.aura-rail-monogram`, the account initials) is coloured with the same `--ln-accent-mark`
  (round 11; built-in accents draw exactly as before, #1a2050 went from 1.3:1 to 3.7:1 on the Liquid
  rail face). The profile popover's 48 px identity circle shows the SAME initials
  (`.aura-rail-monogram.aura-profile-monogram`, one `monogramFor` helper in AccountButton.tsx, reading the
  same prop email first) instead of the Aura "A" (kept for guests), and its glow reads
  `--ln-accent-rgb`, not the Mica literal. The pill is NOT in `BIND_SELECTOR`, the glass reset or `GLINT_SELECTOR`.
- Pill geometry is MEASURED (`offsetTop` / `offsetHeight` of `[data-nav-id]`), never derived from row
  constants: a ResizeObserver on the list and its scroller bumps a layout generation and the pill
  snaps. A route change slides (animateSpan), a click on the droplet's row hands off (above).
- A SLIDE NEVER LEAVES THE LIST (2026-12-05; the user, Matte: the pill "clips a bit at the top and
  bottom when it's furthest/fastest animation plays, causing a scroll bar to appear momentarily").
  Matte's curve, `cubic-bezier(0.34, 1.56, 0.64, 1)` over 380 ms, overshoots by 9.78% of the distance
  at about 218 ms: 48 px past Home on Settings to Home (489 px at full size), 33 px at 900 x 560. The
  nav scroller (`overflow-y: auto`, 6 px of padding) cut the pill flat at its top, and at its bottom
  the pill's translate grew the scrollable overflow (harness, Settings / Home at 900 x 560: scrollHeight
  minus clientHeight 17 at rest, up to 44 mid-slide): a scrollbar flashed, and at full size that
  scrollbar's own width re-laid the list out, so the layout ResizeObserver SNAPPED the pill to Settings
  mid-slide (its timeline jumped from 7 px past the end to the target at 195 ms). Clear's leading
  spring (k520 / c34) overshoots about 0.2% at 60 Hz and 2.2% at 240 Hz (about 11 px, past the 6 px
  padding). Rule: NavPill passes `bounds` (the first row's top, the last row's bottom) to animateSpan,
  and an edge that would cross one stops ON it while the overshoot SQUASHES the pill (`squashSpan`,
  liquidGlass.ts: the give is 0.25 x the row height x (1 - exp(-over / (3 x that))), so the far edge
  carries on by the give and comes back; at most a quarter of the row, about 9 px of 48 on Settings to
  Home). A move that never reaches a wall is drawn exactly as before (Settings to Library still
  overshoots 42.5 px, height 48 throughout). Matte keeps its CSS transition as the CURVE: animateSpan
  reads the `translate` entry's easing and length from the computed style, and the curve's own
  overshoot and undershoot (`bezierRange`: 0 and 1.0978 for this curve) decide the path. A move that
  stays inside the walls at both is the PLAIN CSS transition, as before (compositor-driven
  `translate`, so it keeps sliding through a route change's main-thread work: never run every move
  through a script). A move that can reach a wall (every slide TO Home or Settings, the most common
  targets) runs the squashed path, sampled from the curve every 5 ms, as TWO Web Animations
  (`wallSlides`): `translate` alone, which stays on the compositor (trace: `compositeFailed` 0), and
  the height, main thread (a CSS transition cannot be clamped mid-flight, and one animation holding
  both would not composite). The inline values are the target, with the pill's translate and height
  transitions off inline (a transition outranks an animation) and every other transition (the fade)
  on its own timing; the animations' start time is the frame they start on, so a slow first frame
  (the new view mounting) does not skip the start of the curve. A blocked main thread only delays
  the squash, never the slide: at the top wall a stale height is the full row or less (inside the
  list); at the bottom wall the pill can draw up to the give past the last row for the blocked frames
  only, and the scroller's overflow is laid out only on main-thread frames, where both agree, so no
  scrollbar. (Round 1 of this fix ran the whole wall slide as a rAF tween writing both inline: every
  slide to Home or Settings froze under the new view's mount work.) `cancelSpan` keeps a wall slide
  where it is DRAWN (computed style) before dropping it. Keep the curve a
  cubic-bezier with the height transition the same as translate's (anything else falls back to the
  sampled path for every move, or with no bezier to the plain transition and the old overshoot). Clear: the
  springs run free and only the drawn span is squashed. The Liquid hover droplet takes the same
  `bounds`, the rail's padding box (0 to `clientHeight`): its long slides were cut flat by
  `.aura-rail-hlclip` at the rail's ends, and now squash there (the clip stays for the corners: the
  droplet fits the rail's 22 px corner down to the padding box edge). Never fix this with more scroller
  padding: 48 px of padding (and the negative margin) would lay the nav's box over Watch Party and take
  its pointer events, and the pill would still fly past Home over the hairline. Measured (harness, real
  NavSidebar, every frame of a Settings to Home and Home to Settings click, scratchpad `railfix`
  `rail.cjs`): 1600 x 900 scrollHeight minus clientHeight 0 in every frame (before: 1, the flash and
  the snap), 900 x 560 a constant 17 (before: up to 44 Matte, 25 Clear), the pill inside the list in
  every frame in both materials (before: 39.8 px above Home and 7.4 px below Settings Matte, 2.1 px
  below Settings Clear at 60 Hz), scroll positions unchanged; reduced motion still snaps.
- Hover: ONE droplet for the whole rail (`.aura-glass-hl.aura-rail-hl`, Liquid only, NavSidebar
  `useRailDroplet`), so it slides between ANY two rows across both hairlines and the divider, both
  ways. Round 11 had one per list (`useNavDroplet` for the nav, `useListDroplet` per section): crossing
  a hairline left one list (its droplet faded out) and entered another (its droplet snapped in), so
  History <-> Addons slid while Settings <-> Notifications did not. The droplet is the rail's first
  child inside `.aura-rail-hlclip` (absolute, inset 0, `border-radius: inherit`, `overflow: hidden`:
  a long slide on the hover spring overshoots its row by up to about 26 px, which poked out past the
  rail's top; since 2026-12-05 it squashes against the padding box instead, animateSpan `bounds`,
  above). `translate` + `height` through animateSpan, `left` + `width` inline from the row's rect
  (a nav row narrows while the nav shows a scrollbar); a nav row's span is CLAMPED to the nav
  scroller's box and follows its row while the nav scrolls (a row scrolled fully out hides it).
  Native listeners on the rail (pointermove, pointerleave, click; scroll on the nav), never React
  handlers: the rows' popups are React children portalled out of the rail, and React bubbles their
  events and computes pointerleave through the React tree (the pointer on the sheet would still be
  "in the rail"). Pointermove only, so a re-layout under a still pointer never lights a row. Over
  the active nav row it slides there and fades out under the pill, then slides out to the next row;
  a click fades it in place (on its own nav row: the pill hand-off) and the next row slides from
  there; leaving the rail fades it where it is and the next entry snaps. In the rail it is a faint
  fill (white 0.028 to 0.016 since round 12, see "HOVER FILLS"), no rim, no meniscus. Frosted rows
  keep a white 0.06 hover fill.
  Measured (harness, 1600 x 900): Settings to Notifications passes through every row between in
  about 160 ms and settles by about 450 ms; 900 x 500 with the nav scrolled, the droplet on a half
  hidden Settings row is cut at the scroller's bottom (462..487).
- Short windows: row tokens step down at `max-height: 800px` (40 / 34 / 38) and `680px` (36 / 30 / 34,
  padding 6), so 900 x 600 fits (rail 517 px of 540). Below that only `.aura-rail-nav` scrolls
  (`min-height: 0`, 6 px padding cancelled by a negative margin so the pill's drop is not clipped) and
  the pill keeps the active row scrolled into view; the section rows above it stay put.
- Popups opened from rows never render INSIDE the rail (its backdrop-filter makes it the containing
  block of a fixed descendant and its Backdrop Root). `RailPopup` (RailRow.tsx) portals them into
  `[data-rail-popups]`, a `display: contents` host NavSidebar renders beside the rail INSIDE the body:
  so they keep the body's stacking (the notification bubble is `z-[31]`, under the detail page; the host sits
  BEFORE the main content, so at z-30 it lost the tie to the Home search focus dim) and its `hidden` during playback. Not `document.body`: none of these hosts a context menu,
  and a body portal would float the bubble over the detail page.
- Anchors: popups open BESIDE the rail (`railLayout.ts` `railAnchorFor`: left = rail right + 10).
  The profile popover, the Watch Party panel (`WatchTogetherPanel.tsx`; every user-visible string says
  "Watch Party" since round 11, while code identifiers, events, storage keys and relay fields keep
  `watchTogether` / `watch-together`) and the party toasts hang level with their row's top
  (`partyAnchor.ts` `anchorFromElement`, used by `readPartyAnchor`, measured at open, so the rows
  that moved down in round 12 still get their popups beside them); the notifications side sheet
  and arrival bubble sit flush with the RAIL's top (`railTop` through `railPopupTop`; the sheet
  down to the rail's bottom, `railBottom`) and grow DOWNWARD out of the Notifications row's top
  (`useRailAnchor`, measured only while one is up, re-measured on resize; see "Notifications"). The `data-profile-trigger`, `data-party-anchor` and
  `data-notifications-bell` attributes are still the contracts the guards and anchors find.
- Attention states: the Notifications row's arrival sweep, static unread wash and badge pop are in
  `styles/glass-notify.css` (see "Notifications" below; nothing on that row loops since round 10);
  `.aura-pill-live-dot` breathes the party status dot (App.css "Left rail row states").
- `railLayout.ts` also holds `CHROME_TOP_PX` / `CHROME_LEFT_PX` (44 / 20), the top-left seat of the
  Downloads panel and the service status popover (they were `SIDE_PILL_*`).
