# List freshness: re-checks, a countdown ring, and a Simkl line on the hover card

Date: 2026-12-07. Status: design, awaiting approval.

## Intent

A change made on the AniList or Simkl website (a status, a score, an episode count) shows up in
Aura late, and nothing tells the user how late or why. Today:

- A page left open never re-reads. The Detail page re-reads AniList only when it remounts and the
  media read is older than 3 min; the hover card reads the AniList list snapshot, which lives
  10 min. Simkl answers from a Rust snapshot gated to one `/sync/activities` call per 5 min, behind
  a 3 min frontend cache, so up to about 8 min.
- No surface says when the data was read or when it will be read again.

The user wants three things (their words in quotes):

1. Re-check when they come back to the window, AND "on a timer while a page is visible".
2. Show when data was last read and when it will next be read, with a way to refresh now.
   "Prioritize visual cohesion and fluid animations", and cover "any inbound data from
   AniList/Simkl that isn't clear about when it last updated / when it will next".
3. Settings copy that explains the delay.

Plus: "add a Simkl status row to the hover card as well."

## Goals

- Every surface that shows AniList or Simkl list data can say "read N min ago, next check in
  Xm YYs" and offers "check now".
- A page that stays open keeps AniList current within about 5 min, and both services re-check when
  the user returns to Aura.
- The hover card shows the user's Simkl status beside the AniList one.
- Settings shows, per connected service: the list read, Queue sync activity, and the last import.

## Non-goals

- Site-to-Aura sync (an AniList status change marking episodes watched in Aura). Parked by the user
  (memory: inbound-list-sync-backburner).
- Changing what the Detail rows or hover card show, apart from the ring and the new Simkl line.
- Push notifications or a live socket from either service (neither offers one to a client).

## Anti-goals (a failure even if it works)

- Burning Simkl's free quota (about 500 calls a day): Simkl is never polled on a timer.
- Anything that repaints every second at rest. The countdown ticks only while its tooltip is open.
- A re-check storm: focus flapping, several hover cards and a Detail page must not each fire their
  own request.
- A new look that does not belong: the ring must read as part of the existing `.aura-al-*` row
  vocabulary in both Matte and Clear.

## Approaches considered (user picked A)

- **A. Countdown ring at the end of each row.** A 16 px SVG ring that empties as the next check
  nears; a glass tooltip gives the read age and an m:ss countdown; click checks now. Small, sits in
  the row's own grid, animates naturally (spin while reading, check mark, spring refill). PICKED.
- B. Age text in the row ("2m ago"). Always visible, but adds text width to rows that are
  already fit-tuned, and text that ticks is noisy.
- C. One shared footer under the AniList and Simkl rows. Cheap, but detached from the data it
  describes, and does not carry to the hover card.

Hover card: the user picked a hybrid of the two mocked options: H2's quiet "YOUR LISTS" label
**without** its hairline rule, and H1's one ring per service, so AniList and Simkl each get their
own ring at the end of their line. (Builder: this is the reading of "keep the label without the
line, then give each service its own circle"; the user can correct it on review.)

Settings: the mocked well was approved as is.

## Decided behaviour

### Re-check schedule

| Trigger | AniList | Simkl |
|---|---|---|
| Window regains focus or becomes visible (only while a consumer is mounted) | yes, if the last read is older than 60 s | yes, FORCED (skips the 5 min activities gap), if the last check is older than 3 min |
| Timer while a page showing list data is visible | every 5 min | never |
| Click on a ring / "Check now" | yes, throttled to one per 15 s per service | yes, throttled to one per 30 s, and bypasses the Rust 5 min activities gap |
| Existing triggers (own writes, `anilist-list-changed`, auth change) | unchanged | unchanged |

- "A page showing list data" means at least one mounted consumer (Detail AniList/Simkl rows, an open
  hover card, the Settings rows). Consumers register through a refcount in the store; the timer runs
  only while the count is above zero, through `useIdleGatedInterval` so it pauses while the window
  is hidden or idle (the house pattern, `src/useIdleGate.ts`).
- One in-flight read per service at a time; every trigger joins it.
- (Designer's call) Simkl quota guard: forced checks (focus and click together) are floored in Rust
  at one per 60 s and capped at 150 per local day; past the cap a forced check falls back to the
  normal 5 min gate silently, and the ring tooltip says "Next check when you come back to Aura" as
  usual. Without `force` on focus the Rust snapshot would answer for up to 5 min and the return
  re-check would do nothing, which is why focus forces.
- (Designer's call) What an AniList check re-reads: the list snapshot always, plus, on a Detail
  page, that one title's media read (`ensureAnilistMedia(id, true)`), so the ring's "read just now"
  is true for every field the row shows. One extra request per 5 min per open Detail page, well
  inside the 700 ms pacer.
- The Simkl "next check" is therefore "when you come back to Aura" (shown as such), not a time.

### What "read" means

- AniList: the later of the list snapshot read and, on Detail, that title's media read. Both get a
  wall-clock `readAt` (ms epoch) that survives invalidation (the media `ts` is zeroed today when it
  is expired, so it cannot be used).
- Simkl: Rust `status_results` returns a wall-clock `checked_at_ms` alongside its monotonic
  `Instant`; the status action takes a `force` flag that skips `ACTIVITIES_MIN_GAP` (still
  throttled in Rust, so a stuck UI cannot spam it).

### The ring (`FreshnessRing` component, shared)

- SVG circle r=7 in a 16 px box (Detail, Settings) or 13 px (hover card). Track at white 0.14,
  arc at white 0.70, round caps; the arc empties linearly from read to next check.
- The arc's depletion is ONE CSS transition on `stroke-dashoffset` whose duration is the time left,
  set when the read lands: no per-frame JS, no per-second repaint. Enters the `data-aura-scrolling`
  pause list.
- States: `fresh` (counting down), `busy` (accent spinner, 0.9 s per turn), `done` (check mark
  springs in for about 700 ms, then the ring refills on `--aura-spring-bouncy`), `warn` (amber arc
  after a failed read; tooltip says it failed and when it retries), `idle` (Simkl: full dim ring,
  no countdown). Springs drive transform only, never opacity.
- Tooltip through `Tooltip.tsx` (glass tip): "AniList · read 2 min ago / Next check in 3m 37s /
  Click to check now". The countdown is m:ss (`4m 05s`, `0m 42s`), ticks once a second ONLY while
  the tooltip is open; the read age stays coarse ("just now", "N min ago", then hours).
- A button with an aria-label carrying the same text; Enter / Space checks now.
- Reduced motion: no spin or spring; state changes are instant swaps.
- Values that change after a read briefly light in the accent (the existing `bounceGlyph`
  vocabulary); no new animation language.

### Placement

- **Detail**: the ring is the last cell of the AniList row and of the Simkl row, inside the
  `.aura-al-tier` subgrid (a new trailing column; rows stay 36 px; hairlines keep their hover fade).
- **Hover card**: a "YOUR LISTS" label (the same small caps label style as the mock, no rule) above
  the AniList line and the new Simkl line; each line ends in its own 13 px ring. The fit ladder
  (`LINE_FIT_CLASSES`, 317 px budget) is re-measured with the ring's width included.
- **Simkl line on the hover card**: same vocabulary as the AniList line (logo, status chip, EP x/y,
  score), read from `simklStore` (`useSimklTitle`), shown only when Simkl is connected and the title
  is on the user's Simkl list; hidden, not "not on list", while unresolved.
  - **Every kind** (user's call): movies, TV and anime. A movie or TV card the user tracks on Simkl
    gains the YOUR LISTS block with just the Simkl line; an untracked title's card is unchanged.
    The AniList line keeps its anime-only gate.
  - (Designer's call) Multi-cour anime, where Simkl keeps one row per cour and a title-level read
    is ambiguous: show the row of the latest cour the user has an entry on, and its EP count is
    that cour's. Never hide the line just because the title has several cours.
  - (Designer's call) The card's show gate does NOT wait for Simkl. The Simkl line (and, on a
    non-anime card, the whole block) grows in when its read lands: height on
    `--aura-spring-snappy`, content fades after. A cached read is there at first paint, so most
    cards never animate.
- **Settings** (`ScrobbleAuthRow.tsx`), per connected service, a sunken well:
  - "Your list: read 2 min ago · next check in 3m 37s" with the ring (Simkl: "next check when you
    come back to Aura").
  - "Queue sync: last ran 12 min ago · nothing waiting" or "2 waiting (rate limited, retrying in
    1m 42s)", from a new `useListSyncStatus(service)` exported by `listSync.ts`.
  - "Import: last run Dec 3 · 41 added" or "never run", from a persisted last-run stamp in
    `listImport.ts` (per scope, tiny, bounded).
  - A "Check now" button doing the same as the ring.
- **#3 copy** in the same well, one line: "Changes made on AniList or Simkl can take a few minutes
  to reach Aura. AniList is re-checked every 5 minutes while you are looking at it; Simkl when you
  come back to Aura, to stay inside its daily limit."

### Shared formatting

One `relativeTime` / `formatCountdown(ms)` module replaces the duplicated formatters listed in
codebase notes (`ServiceStatusChip`, `SettingsView`, `NotificationsPanel`,
`RuntimeComponentsSection`) where their output is identical; any whose output differs stays as is.

## Constraints

- Bounded caches: any new map (readAt per media id, consumer refcounts) rides the existing LRU 50
  or is keyed per service.
- Settings portability: the last-import stamp and sync status are machine-local runtime state, not
  settings; nothing new goes in `PORTABLE_*_FIELDS` or the sync blob.
- No em or en dashes in copy or code.
- Both materials checked; in Clear the busy state lights the arc, no accent ring around the button.
- Gates: `cargo check`, `cargo test --lib`, `tsc --noEmit`; pure helpers (formatters, the trigger
  throttle) checked under node with hand cases.

## Left to the builder

- Exact store API names, the refcount mechanism, and how the Detail media read and the snapshot
  read combine into one `readAt` per row.
- Whether the Rust force throttle is 30 s or the same constant as the frontend.
- Ring colours per theme beyond "derive from `--ln-accent-rgb` and white alphas".
