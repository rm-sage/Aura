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

- Spending Simkl's free quota (about 500 calls a day) without the user being able to see it: the
  daily call count is logged (see the schedule) so the 5 min timer can be scaled down later.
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

### Re-check schedule (one rule set for both services)

The user's call: AniList and Simkl follow the SAME rules everywhere (on return, on the timer, on
click, on the hover card). No per-service exceptions.

| Trigger | AniList and Simkl alike |
|---|---|
| Window regains focus or becomes visible (only while a consumer is mounted) | re-check if the last read is older than 60 s |
| Timer while a page showing list data is visible | every 5 min |
| Click on a ring / "Check now" | re-check now, throttled to one per 15 s per service |
| Existing triggers (own writes, `anilist-list-changed`, auth change) | unchanged |

- "A page showing list data" means at least one mounted consumer (Detail AniList/Simkl rows, an open
  hover card, the Settings rows). Consumers register through a refcount in the store; the timer runs
  only while the count is above zero, through `useIdleGatedInterval` so it pauses while the window
  is hidden or idle (the house pattern, `src/useIdleGate.ts`).
- One in-flight read per service at a time; every trigger joins it. One shared scheduler drives
  both services, so the two rings count down in step after a return.
- Simkl: every one of these re-checks passes a `force` flag that skips the Rust 5 min
  `ACTIVITIES_MIN_GAP`; otherwise the Rust snapshot would answer and the re-check would do nothing.
  Rust keeps a 15 s floor on forced checks as a backstop against a stuck UI.
- Simkl quota (about 500 calls a day): the user accepts the 5 min timer and will scale it down or
  turn it off later if the limit is hit. To make that visible, Rust counts `/sync/activities` calls
  per local day and logs the running total under `[simkl]` (devlog), with one warning line when it
  passes 400. No automatic cap.
- (Designer's call) What an AniList check re-reads: the list snapshot always, plus, on a Detail
  page, that one title's media read (`ensureAnilistMedia(id, true)`), so the ring's "read just now"
  is true for every field the row shows. One extra request per 5 min per open Detail page, well
  inside the 700 ms pacer. A Simkl check re-reads activities and, when they moved, the snapshot,
  which already carries everything the Simkl row shows.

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
  after a failed read; tooltip says it failed and when it retries). Both services use the same
  states; there is no Simkl-only idle ring. Springs drive transform only, never opacity.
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
  - Hover card parity (user's call): the Simkl line follows the AniList line's existing rules
    exactly. It counts toward the card's show gate the same way (the card waits for it within the
    same grace window as the AniList read and the ratings, `graceOver` in `CatalogHoverCard.tsx`);
    a read that lands after the grace grows the line in (height on `--aura-spring-snappy`, content
    fades after), and the AniList line, when late, now does the same. A brief re-read of the same
    title keeps the previous line instead of blinking it out, as the AniList line does today. Both
    read only cached state on hover (no request per hover); the shared scheduler refreshes them.
    The one difference left is data, not rules: AniList only lists anime, so its line stays on
    anime cards.
- **Settings** (`ScrobbleAuthRow.tsx`), per connected service, a sunken well:
  - "Your list: read 2 min ago · next check in 3m 37s" with the ring (same for both services).
  - "Queue sync: last ran 12 min ago · nothing waiting" or "2 waiting (rate limited, retrying in
    1m 42s)", from a new `useListSyncStatus(service)` exported by `listSync.ts`.
  - "Import: last run Dec 3 · 41 added" or "never run", from a persisted last-run stamp in
    `listImport.ts` (per scope, tiny, bounded).
  - A "Check now" button doing the same as the ring.
- **#3 copy** in the same well, one line: "Changes made on AniList or Simkl can take a few minutes
  to reach Aura. Aura re-checks both every 5 minutes while you are looking at them, and again
  when you come back to Aura."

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

## Amendment (2026-12-08, the user's call after first use)

- No re-check on a return to the window (visible or focused): it fired too often. The 5 min timer and
  manual checks are the only triggers; a check that fell due while the window was hidden runs when it
  shows again.
- Manual checks (ring, "Check now") are gated to one per 30 s per service, counted from the later of the
  last read, the last failed or stalled check, and the last manual check (a failure counts so a click never
  lands inside Rust's forced Simkl floor, which counts from the last attempt). A gated click shows it: the
  ring nudges and the tooltip's last line says when a check is possible; Settings' button is unavailable
  (aria-disabled, so it keeps keyboard focus) and counts down. Rust's forced Simkl floor is the same 30 s.
  Inside it, after a failed activities call by ANY caller (Queue sync, an add, the seasons read, whose
  failures the frontend never sees), a forced read answers `failed` rather than the old rows, so the ring
  turns amber instead of showing a check mark for a check that never ran. The floor applies to a stale
  snapshot too (it never serves the rows, so the exemption only cost a call per forced read in an outage),
  and a failed attempt is stamped again when it ends, so a slow failure cannot leave the next forced read
  outside the floor.
- The Settings well is not shown on the guest scope: no list is read there, so its countdown would sit at 0.
- A failed check keeps what is shown (AniList's snapshot, the Simkl rows) and only turns the ring amber;
  the 2 min retry is the next try. The failure that retry counts from is the FIRST one since the last read
  (a forced read moves it, a row's own unforced re-read does not), and a Simkl row showing an error re-reads
  on the same 2 min (joining the scheduler's forced read), never every 30 s: a stamp moved by each row
  re-read pushed the retry back forever and shut the manual gate. A row's error is stale at once when a
  later read lands (Rust checked Simkl since it failed: any row's read can end the failure, and then no
  forced retry comes to clear it). A row's ANSWER is stale the same way once a newer snapshot exists (another
  title's unforced read past Rust's 5 min activities gap checks Simkl and moves the read time with no forced
  check): the row re-reads locally, so it never shows older rows under a ring that says "read just now". Detail's per-season counts read is not asked again while a status
  failure stands (each one is an unforced, unfloored activities call); the read that ends the failure
  makes it stale. A check that reads nothing new and records no failure of its own waits
  the 2 min from when it landed (never a tight loop). A stamp ahead of the present (the clock stepped back)
  counts as unknown, so a check is due at once rather than held off for the length of the step.
- The ring and the countdown use ONE read time per service (the list read): the Detail media read is no
  longer mixed in, since it restarted the ring with a shorter span than the countdown. The drain is no
  longer paused while scrolling (it fell behind the countdown).
- The drain is NOT a CSS animation or transition (this replaces "ONE CSS transition" in "The ring" above):
  a running main-thread animation makes Chromium run a main frame on every vsync for as long as it runs,
  `steps()` included, which broke "nothing repaints every second at rest" while any ring was mounted. It is
  44 inline `stroke-dashoffset` steps, each set by a timer at its boundary (about 6.8 s apart over 5 min),
  none while the window is hidden.
- An AniList check whose list read landed but whose forced media read of a title on screen failed is a
  failed check (amber, the 2 min retry): the Detail row shows that media read, so it would otherwise keep old
  values under a ring that says "read just now". The failure stands until that title reads again or leaves
  the screen; a later list read does not end it (it counts as still failing at that read, and the 2 min
  retry runs from there). AniList answering that it has no such title (a stale or deleted mapped id, Rust's
  `not_found`) is an answer, not an outage, and never counts.
- With no last-run stamp on this device, Settings' Import line reads "none recorded on this device", never
  "never run": the stamp is new in this version and device-local, so an import from an earlier version or
  another device has none.
- The ring's accessible name is not rewritten while the ring has focus (nor moved by a re-render that changes
  nothing it says), and Settings' "Check now" keeps an
  accessible name that changes only with its state (the "Check in Ns" countdown is visual only): a focused
  control whose name changes is spoken again by screen readers.
- Settings' "Import: last run" belongs to the service account that ran it (its username is stamped with it):
  another AniList / Simkl account connected under the same Stremio account does not show it; a reconnect of
  the same account keeps it.
