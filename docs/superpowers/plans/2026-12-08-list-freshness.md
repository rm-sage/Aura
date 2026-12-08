# List Freshness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** AniList and Simkl list data re-check on return and every 5 min while shown, every surface shows a countdown ring (read age + m:ss to next check + check now), the hover card gains a Simkl line, and Settings shows list / Queue sync / import status.

**Architecture:** One module-level scheduler (`src/listFreshness.ts`) owns a consumer refcount, the 5 min timer, the focus rule and the click throttle for BOTH services, and drives the existing stores (`anilistStore.ts`, `simklStore.ts`) through force reads. Pure rules and formatters live in import-free modules checked under node. One `FreshnessRing` component renders everywhere. Rust Simkl gains a `force` flag, a wall-clock read time, a per-day activities counter and a latest-cour tie-break.

**Tech Stack:** React 19 + TS (no test runner: pure modules checked with `node` on a scratch file), Rust (`cargo test --lib`), CSS in `src/styles/`.

**Spec:** `docs/superpowers/specs/2026-12-07-list-freshness-design.md`

## Global Constraints

- One rule set for both services; no per-service exception in the scheduler.
- Focus/visible re-check if last read older than **60 s**; timer every **5 min** while a consumer is mounted and the window is not hidden; click throttle **15 s** per service; failed read retried after **2 min**.
- Simkl forced checks skip `ACTIVITIES_MIN_GAP`; Rust floor: a forced check within **15 s** of the last activities check answers from the snapshot.
- Simkl activities calls counted per LOCAL day, logged under Rust devlog label `simkl`; one `warn` line when the count passes **400**. No cap.
- Countdown copy m:ss: `4m 05s`, `0m 42s`. Read age: `just now` (< 45 s), `N min ago`, `Nh ago`, `Nd ago` (the existing `formatAgo` semantics).
- Ring: r=7 in a 16 px box (Detail, Settings) or 13 px (hover). Track white 0.14, arc white 0.70, round caps. Busy: accent spinner 0.9 s/turn. Done: check mark ~700 ms then refill on `--aura-spring-bouncy`. Warn: amber `rgb(var(--aura-warn-rgb))` with `--aura-warn-rgb: 252 211 77`. Springs move transform only, never opacity.
- No per-second repaint at rest: the drain is a `steps(44)` keyframe animation (not a transition), listed in the `data-aura-scrolling` pause list; the tooltip ticks once a second only while open.
- Settings copy (exact): "Changes made on AniList or Simkl can take a few minutes to reach Aura. Aura re-checks both every 5 minutes while you are looking at them, and again when you come back to Aura."
- No em or en dashes anywhere. Every new surface checked in Matte AND Clear. Nothing new in `PORTABLE_*_FIELDS` or the sync blob. Every new cache bounded.
- Gates: `cd src-tauri && cargo check --message-format=short && cargo test --lib`, then `pnpm exec tsc --noEmit`. Commit each task on main once its gates pass; never push.

## Designer's calls made while planning (recon contradicted the spec)

1. The ring drain is a keyframe `steps(44)` animation with inline `animation-duration` and a negative `animation-delay`, because the pause list only pauses animations and a 5 min transition would repaint every frame.
2. `useIdleGatedInterval` is per component and focus-blind, so the scheduler is module-level on `subscribeWindowVisibility` / `isWindowHidden` / `isWindowFocused` (`src/windowVisibility.ts`).
3. The tooltip ticks through a child `RingTip` component that owns a 1 s interval and mounts only while `Tooltip` is open. No Tooltip API change. A click closes the tip (existing Tooltip behaviour).
4. The new m:ss formatter is `formatCheckCountdown` (the name `formatCountdown` is taken by `releaseCountdown.ts`). Only the two identical `formatAgo` copies (ServiceStatusChip, SettingsView) merge; `relativeTime` and `fmtAgo` stay.
5. Latest cour on Simkl: rows carry no date or season, so when an anime status query has NO season and a match group holds several rows, pick by status rank `watching > hold > plantowatch > completed > dropped`, tie broken by the greatest numeric `anilist` (else `mal`) id. Applies only where today the answer is "no row".
6. The Settings well is gated by a new `showFreshness` prop so onboarding (which reuses `ScrobbleAuthRow`) does not show it. "Import: last run" reads a persisted stamp; `ListImportRow` stays as is. A cancel is not a run; "nothing to import" is a run with 0 added.
7. Detail rows: no ring in the loading skeleton; a ring in unmatched, unlisted, listed, and a warn ring in "unavailable". The tier grid goes from 9 to 10 columns.
8. Rust devlog gets a new `simkl` label for the counter only (the rest of the module keeps `scrobble`); added to `.claude/rules/conventions.md`'s label list.

## Review Focus

1. Account switch / sign-out mid-countdown: the ring must vanish or reset, never show the old account's read time. (Test in Task 4: `resetForScope` clears state.)
2. Window hidden for an hour then shown: exactly ONE re-check per service, not a burst of missed timer ticks. (Task 4 rule test.)
3. Several consumers (Detail + hover card + Settings) mounted at once: one in-flight read per service; the second trigger joins. (Task 4 test with a counted fake runner.)
4. A Simkl title with no cached entry opened while a forced check is in flight: the hover line must not be stuck in loading forever. (Task 3 manual check plus the `inFlight` join.)
5. Clicking the ring repeatedly: one read, then the throttle; the ring shows busy once, not a flicker. (Task 4 throttle test.)

---

### Task 1: Import-free formatters and ring maths

**Files:**
- Create: `src/freshTime.ts` (no imports)
- Modify: `src/ServiceStatusChip.tsx:1374` and `src/views/SettingsView.tsx:2453` (delete local `formatAgo`, import the shared one)
- Test: scratch file `C:\Users\Smcgr\AppData\Local\Temp\claude\s\914831601513\scratchpad\freshTime.check.ts`

**Interfaces:**
- Produces:
  - `formatAgo(diffMs: number): string` (behaviour copied byte for byte from ServiceStatusChip's)
  - `formatCheckCountdown(ms: number): string` (`Math.ceil` to whole seconds, floor at 0: `"${m}m ${ss}s"` with ss padded to 2; hours never occur but `>= 60 min` prints `"${h}h ${mm}m"`)
  - `ringProgress(readAt: number, nextAt: number, now: number): number` (fraction REMAINING, clamped 0..1; 0 when `nextAt <= readAt`)

- [ ] **Step 1: Write the check** asserting: `formatCheckCountdown(245_000) === "4m 05s"`, `formatCheckCountdown(42_000) === "0m 42s"`, `formatCheckCountdown(41_200) === "0m 42s"`, `formatCheckCountdown(-5) === "0m 00s"`, `formatCheckCountdown(3_900_000) === "1h 05m"`; `formatAgo(10_000) === "just now"`, `formatAgo(120_000) === "2 min ago"`, `formatAgo(7_200_000) === "2h ago"`; `ringProgress(0, 300_000, 150_000) === 0.5`, `ringProgress(0, 300_000, 400_000) === 0`, `ringProgress(5, 5, 9) === 0`.
- [ ] **Step 2: Run** `node C:\Users\Smcgr\AppData\Local\Temp\claude\s\914831601513\scratchpad\freshTime.check.ts`; expected: fails (module missing).
- [ ] **Step 3: Implement** `src/freshTime.ts`; swap both `formatAgo` copies to the import.
- [ ] **Step 4: Run** the check (all pass) and `pnpm exec tsc --noEmit` (clean).
- [ ] **Step 5: Commit** `feat(freshness): shared ago / countdown formatters`.

### Task 2: Rust Simkl: force, wall-clock read time, daily counter, latest cour

**Files:**
- Modify: `src-tauri/src/scrobble_simkl.rs` (`SimklAction::Status` :2710, `ListSnapshot` :2220, `refresh_snapshot` :2443-2499, Status arm :4222, `find_list_item` :1995, test at :5206)
- Modify: `.claude/rules/conventions.md:158-165` (add the `simkl` label)
- Test: `scrobble_simkl.rs` `mod tests`

**Interfaces:**
- Produces (wire): status action `{ kind: "status", items, detail, force?: bool }`; reply `{ results: [...], checkedAtMs: number }` (ms epoch of the snapshot's last activities check; 0 if none).
- Produces (Rust): `const FORCED_MIN_GAP: Duration = 15 s`; `fn bump_activities_day(state: &mut (i64, u32), today: i64) -> (u32, bool)` (returns new count and whether this call crossed 400); `fn pick_latest_cour<'a>(items: &'a [SimklItem], rows: &[usize]) -> Option<&'a SimklItem>`.

- [ ] **Step 1: Write failing tests:**
  - `status_force_deserializes`: `{"kind":"status","items":[],"force":true}` gives `Status { force: true, .. }`; without `force` gives `false`. Fix the existing :5206 pattern with `..`.
  - `activities_day_counter_resets_and_warns_once`: from `(10, 399)`, `bump(…,10)` gives `(400, false)`, next gives `(401, true)`, next `(402, false)`; `bump(…,11)` gives `(1, false)`.
  - `latest_cour_prefers_watching_then_newest_id`: three anime rows sharing imdb `tt1`, statuses completed (anilist 100), watching (anilist 200), completed (anilist 300): pick anilist 200. With all completed: pick 300. A no-season anime status query for `tt1` through `status_results` now returns that row instead of no row; a query WITH a season keeps today's behaviour (existing `a_detail_query_follows_the_selected_season_cour` still passes).
- [ ] **Step 2: Run** `cd src-tauri && cargo test --lib scrobble_simkl`; expected: new tests fail to compile / fail.
- [ ] **Step 3: Implement.**
  - `force: bool` with `#[serde(default)]` on `Status`. The arm passes `if force { FORCED_MIN_GAP } else { ACTIVITIES_MIN_GAP }` as `max_age`.
  - `checked_wall_ms: u64` on `ListSnapshot`, set beside both `checked = Instant::now()` sites; a `fn snapshot_checked_ms(scope: &str) -> u64` read under `snapshots()`; the Status arm inserts `"checkedAtMs"` into the returned object.
  - A `static ACTIVITIES_DAY: Mutex<(i64, u32)>` bumped right before the single `get_raw(.., ACTIVITIES_PATH, ..)` at :2466, `today` = local day number from `crate::devlog::local_utc_offset_minutes()` (same derivation as `scrobble_anilist::today_local`). Log `devlog!(info, "simkl", "activities calls today: {n}")` each call and `devlog!(warn, "simkl", "activities calls today passed 400 (free limit about 500)")` when the bump says so.
  - `pick_latest_cour` used by the status path only, when `kind == "anime"`, the query has no season, and no single-row group exists. Destructive write paths keep `unique_list_item`.
  - Add `simkl` to the conventions label list ("Simkl activities call counter").
- [ ] **Step 4: Run** `cargo check --message-format=short && cargo test --lib`; all pass.
- [ ] **Step 5: Commit** `feat(simkl): forced status check, read time, daily call count, latest cour`.

### Task 3: Store read times, failure state and force entry points

**Files:**
- Modify: `src/anilistStore.ts` (media cache :1338, `putMedia` :1367, snapshot catch :735, `dropAccountData` :410)
- Modify: `src/simklStore.ts` (`Cached` :180, `SimklTitleState` :98, `load` :358-366, `noteSimklRated` :578)
- Modify: `src/AnilistDetailBlock.tsx:1293` (export `SIMKL_PROGRESS` from simklStore instead; import it back)

**Interfaces:**
- Produces (anilistStore):
  - `anilistSnapshotFreshness(): { readAt: number; failedAt: number }` (readAt = `snapshot?.fetchedAt ?? 0`; failedAt = `lastSnapshotFailAt` only if later than readAt, else 0)
  - `anilistMediaReadAt(id: number): number` (new `readAt` on each `mediaCache` value, set to `Date.now()` in `putMedia` regardless of `ts`; 0 when absent)
  - `heldAnilistMediaIds(): number[]` (keys of `mountedMedia`)
  - `ensureAnilistSnapshot(true)` and `ensureAnilistMedia(id, true)` are reused unchanged.
- Produces (simklStore):
  - `SimklTitleState.readAt: number` (from the reply's `checkedAtMs`, 0 when unknown)
  - `simklFreshness(): { readAt: number; failedAt: number }` (max `readAt` across cache entries of the current scope; failedAt = last load failure time if later)
  - `forceSimklCheck(): Promise<void>`: zero every entry's `ts` (the `noteSimklRated` pattern), then load each key with a mounted subscriber passing `force: true`, joined through `inFlight`; with no mounted key, send one forced status call with `items: []` so the Rust snapshot still refreshes.
  - `export const SIMKL_PROGRESS`.
- Both stores already emit through their `subscribe`; the scheduler subscribes to both.

- [ ] **Step 1:** Implement the AniList pieces; `dropAccountData` leaves no read time behind (snapshot null, media cache cleared).
- [ ] **Step 2:** Implement the Simkl pieces; `drop()` clears `failedAt`.
- [ ] **Step 3: Run** `pnpm exec tsc --noEmit`; clean.
- [ ] **Step 4: Manual check** in `pnpm tauri dev`: open a Detail page and confirm with a temporary `console.debug` (removed before commit) that both `readAt` values update after a read.
- [ ] **Step 5: Commit** `feat(freshness): read times and force reads in the list stores`.

### Task 4: The shared scheduler

**Files:**
- Create: `src/freshnessRules.ts` (no imports; pure decisions)
- Create: `src/listFreshness.ts` (module state + React hooks)
- Test: scratch `freshnessRules.check.ts`

**Interfaces:**
- Consumes: Task 3 exports; `subscribeWindowVisibility`, `isWindowHidden`, `isWindowFocused` (`src/windowVisibility.ts:107-133`); `subscribeScrobbleConnections`.
- Produces (`freshnessRules.ts`):
  - `export const RECHECK_MS = 300_000, RETURN_STALE_MS = 60_000, CLICK_THROTTLE_MS = 15_000, FAIL_RETRY_MS = 120_000`
  - `nextCheckAt(s: { readAt: number; failedAt: number }): number` (`failedAt > readAt ? failedAt + FAIL_RETRY_MS : readAt + RECHECK_MS`; `readAt === 0 && failedAt === 0` gives 0 meaning "check now")
  - `dueOnReturn(readAt: number, now: number): boolean` (`now - readAt > RETURN_STALE_MS`)
  - `clickAllowed(lastForcedAt: number, now: number): boolean`
- Produces (`listFreshness.ts`):
  - `type ListService = "anilist" | "simkl"`
  - `useFreshnessConsumer(service: ListService, enabled: boolean): void` (refcount; first consumer arms the scheduler, last disarms)
  - `useListFreshness(service: ListService, anilistMediaId?: number | null): { readAt: number; nextAt: number; busy: boolean; failed: boolean; justRead: boolean }` (`readAt` for AniList on Detail is `max(snapshot.readAt, anilistMediaReadAt(id))`; `justRead` true for 700 ms after a read the user started lands)
  - `checkListNow(service: ListService): void` (throttled; the ring and "Check now" call it)
- Scheduler rules: one `setTimeout` to the earliest `nextCheckAt` across services with consumers; skipped while `isWindowHidden()`; on visible or focus, each service with `dueOnReturn` checks ONCE (no catch-up burst). AniList check = `ensureAnilistSnapshot(true)` then `ensureAnilistMedia(id, true)` for each `heldAnilistMediaIds()`. Simkl check = `forceSimklCheck()`. One in-flight promise per service; triggers join it. A scope change resets all state.

- [ ] **Step 1: Write the check** for the rules: `nextCheckAt({readAt:1000,failedAt:0}) === 301_000`; `nextCheckAt({readAt:1000,failedAt:5000}) === 125_000`; `nextCheckAt({readAt:0,failedAt:0}) === 0`; `dueOnReturn(0, 61_000) === true`; `dueOnReturn(10_000, 60_000) === false`; `clickAllowed(100_000, 114_999) === false`; `clickAllowed(100_000, 115_000) === true`.
- [ ] **Step 2: Run** with node; fails.
- [ ] **Step 3: Implement** `freshnessRules.ts`; run the check; passes.
- [ ] **Step 4: Implement** `listFreshness.ts` as a thin layer over the rules (it imports React, so it is not node-loadable; Review Focus 2, 3 and 5 are covered by the rules check plus the manual check in Task 6).
- [ ] **Step 5: Run** `pnpm exec tsc --noEmit`; commit `feat(freshness): shared re-check scheduler`.

### Task 5: FreshnessRing component and styles

**Files:**
- Create: `src/FreshnessRing.tsx`, `src/styles/freshness-ring.css` (import it where `glass-anilist.css` is imported)
- Modify: `src/App.css` (`:root` add `--aura-warn-rgb: 252 211 77`; pause list at :2252-2266 add `.aura-fresh-ring .aura-fresh-arc` and `.aura-fresh-ring.is-busy svg`)
- Modify: `src/AnilistDetailBlock.tsx:449-475` (export `motionReduced` and `bounceGlyph`)

**Interfaces:**
- Consumes: `useListFreshness`, `checkListNow` (Task 4); `formatAgo`, `formatCheckCountdown`, `ringProgress` (Task 1); `Tooltip` (`text` stable, `content={<RingTip …/>}`, `pos="top"`).
- Produces: `export default function FreshnessRing(props: { service: ListService; anilistMediaId?: number | null; size: "row" | "line"; className?: string })`, a `<button type="button" class="aura-fresh-ring is-{size}">` with `aria-label` = the tip text (e.g. "AniList, read 2 min ago, next check in 3m 37s. Click to check now").
- Tip copy (exact): line 1 `"{AniList|Simkl} · read {formatAgo}"`; line 2 `"Next check in {formatCheckCountdown}"`, or on failure `"Couldn't reach {service}. Next try in {m:ss}"`; line 3 `"Click to check now"`.
- States from `useListFreshness`: `busy` gives `is-busy` (spinner); `justRead` gives `is-done` (check mark, then refill); `failed` gives `is-warn`; else draining. The drain: `@keyframes aura-fresh-drain { from { stroke-dashoffset: 0 } to { stroke-dashoffset: 44 } }` with `animation: aura-fresh-drain var(--d) steps(44) var(--delay) forwards`, `--d = nextAt - readAt`, `--delay = -(now - readAt)`, re-keyed when `readAt` changes.
- Reduced motion (`motionReduced()` and `html[data-reduced-motion="true"]`): no spin, no spring; state swaps are instant.
- Clear material: busy lights the arc only; no accent ring on the button (`html[data-glass="liquid"]`).

- [ ] **Step 1:** Implement (Task 6 is the first mount site).
- [ ] **Step 2: Run** `pnpm exec tsc --noEmit`; then `pnpm exec vite build --mode verify` and grep `dist/assets/index-*.css` for `aura-fresh-drain` and `--aura-warn-rgb`.
- [ ] **Step 3: Commit** `feat(freshness): countdown ring component`.

### Task 6: Rings on the Detail rows

**Files:**
- Modify: `src/styles/glass-anilist.css:163-192` (template `minmax(0,1fr) repeat(8, auto) minmax(0,1fr)`; `.aura-al-tier > .aura-al-dock > .aura-al-c-ring { grid-column: 9 }`; ring `margin-left: 3px`)
- Modify: `src/AnilistDetailBlock.tsx` (AnilistHeroDock :1060-1253, SimklHeroRow :1431-1638)

**Interfaces:**
- Consumes: `FreshnessRing` (`size="row"`, `className="aura-al-c-ring"`, AniList passes the dock's `anilistId`), `useFreshnessConsumer(service, connected)` called in each row.

- [ ] **Step 1:** Append the ring last in the listed, unlisted and unmatched branches of both rows and in AniList's "unavailable" branch and Simkl's error branch (warn shows there); none in loading. When a read lands and the status, EP or SCORE value differs from the previous render, call `bounceGlyph` on that cell (the spec's "values that change light up"; nothing new).
- [ ] **Step 2: Run** `pnpm exec tsc --noEmit`.
- [ ] **Step 3: Manual check** in `pnpm tauri dev` on an anime title with both services: rows stay 36 px, hairline before SCORE still fades on hover, ring drains (watch 1 min), hover tip ticks each second and stops when closed, click shows busy then check then refill, a second click within 15 s does nothing. Switch Matte / Clear (Settings > Theme > Material style) and screenshot both. Minimize for 6 min, restore: exactly one read per service (DevConsole `[simkl]` / `scrobble` lines and the Rust `simkl` counter rising by one).
- [ ] **Step 4: Commit** `feat(detail): freshness rings on the AniList and Simkl rows`.

### Task 7: Hover card Simkl line, YOUR LISTS label and rings

**Files:**
- Modify: `src/CatalogHoverCard.tsx` (`ShownContent` :696-701, gate :992-1077, `PanelContent` props :1422-1430, render :1552-1554, new `SimklLine` / `simklLineOf` / `SimklHoverLine` beside `AnilistHoverLine` :473)
- Modify: `src/styles/glass-anilist-labels.css` (`.aura-al-lists` wrapper takes the `margin-top: 10px`; lines inside get `margin-top: 6px`; `.aura-al-line > .aura-fresh-ring { margin-left: auto }` and `.aura-al-fav ~ .aura-fresh-ring { margin-left: 6px }`; grow-in: `.aura-al-grow { display: grid; grid-template-rows: 0fr; transition: grid-template-rows var(--aura-spring-snappy-dur) var(--aura-spring-snappy) } .aura-al-grow.is-in { grid-template-rows: 1fr }` with the content fading in after)

**Interfaces:**
- Consumes: `useSimklTitle`, `simklChipStatus`, `SIMKL_PROGRESS`, `simklItemFor(meta.id, meta.media_type, liveDetail)`; `FreshnessRing size="line"`; `useFreshnessConsumer(service, cardOpen && connected)`.
- Produces: `interface SimklLine { status: SimklStatus; watched: number | null; total: number | null; rating: number | null }`; `simklLineOf(t: SimklTitleState): SimklLine | null` (null unless `state === "ready" && row?.status`).

- [ ] **Step 1:** In HoverPanel: `simklRef` (memo, null until `detailReady`), `simklTitle = useSimklTitle(simklRef)`, `simklDone = !simklRef || simklTitle.state !== "loading"`; `settled` gains `&& simklDone` inside the existing `(ratingsDone && anilistDone)` clause; `simkl` gets the same prevShown retention as `anilist`.
- [ ] **Step 2:** Render, when `anilist || simkl`: wrapper `.aura-al-lists` holding a `Heading`-styled "YOUR LISTS" (no rule), then each line (ring last). A line whose value first appears after this card was already shown (prev line null, same meta id) renders inside `.aura-al-grow` and gets `is-in` on the next frame; a line present at first paint renders without the wrapper.
- [ ] **Step 3: Run** `pnpm exec tsc --noEmit`.
- [ ] **Step 4: Manual check:** an anime tracked on both (two lines, two rings), a movie tracked on Simkl (label + Simkl line only), an untracked movie (no block), a multi-cour anime (Simkl line present, Task 2 tie-break). Longest AniList line (tag + status + EP + SCORE + heart + ring) still fits at the tightest ladder level in Edge; if it overflows, add a fifth ladder level that hides the ring's hover padding rather than the heart. Both materials.
- [ ] **Step 5: Commit** `feat(hover): Simkl line, YOUR LISTS label and freshness rings`.

### Task 8: Queue sync status and import last-run stamp

**Files:**
- Modify: `src/listSync.ts` (state :282-298, `handleError` :661, `settleBatch` :714, `runPass` :1003-1072, cleanup :1240-1258, `onConnChange` :1103-1109)
- Modify: `src/listImport.ts` (final `set` :987 and the "nothing to import" `set` :808)

**Interfaces:**
- Produces (listSync):
  - `interface ListSyncStatus { enabled: boolean; lastRunAt: number; waiting: number; holdUntil: number; holdReason: "rate_limited" | "quota" | "failed" | null }`
  - `useListSyncStatus(service: "anilist" | "simkl"): ListSyncStatus` (`useSyncExternalStore`; one cached object per service, replaced only on change)
  - `waiting` = adds + removals left unsent at the end of that service's pass; `lastRunAt` stamped after each `passAnilist` / `passSimkl`; reset on scope change and stop.
- Produces (listImport):
  - `useListImportLastRun(service: ListImportService): { at: number; added: number } | null`
  - Stored at `aura:list-import-last:v1:<scope>` as `{ anilist?: {at, added}, simkl?: {at, added} }` via `safeSetItem`; at most 2 scopes kept (MRU list `aura:list-import-scopes:v1`, the `touchScope` pattern from `listSync.ts:258`). `added = counts.library + counts.queue`; "nothing to import" stores `added: 0`; a cancel stores nothing.

- [ ] **Step 1:** Implement both; `pnpm exec tsc --noEmit`.
- [ ] **Step 2: Commit** `feat(lists): expose Queue sync status and the last import`.

### Task 9: Settings status well and copy

**Files:**
- Modify: `src/ScrobbleAuthRow.tsx` (props :105-111, after :468)
- Modify: `src/views/SettingsView.tsx:5033,5064` (pass `showFreshness`)

**Interfaces:**
- Consumes: `FreshnessRing size="row"`, `useListFreshness`, `checkListNow`, `useFreshnessConsumer`, `useListSyncStatus`, `useListImportLastRun`, `formatAgo`, `formatCheckCountdown`.
- Produces: prop `showFreshness?: boolean` (default false; onboarding unchanged).

- [ ] **Step 1:** Well (only when `showFreshness && connected && !expired && !pending`), styled as `.aura-content-group` rows (content, not glass), three lines plus the copy:
  - `Your list: read {ago} · next check in {m:ss}` + ring (failure: `Your list: couldn't reach {service} · next try in {m:ss}`)
  - Queue sync: `off` when `!enabled`; else `last ran {ago} · nothing waiting` / `{n} waiting` plus, when `holdUntil > now`, ` (rate limited|daily limit reached|failed, retrying in {m:ss})`; `never ran` when `lastRunAt === 0`
  - `Import: last run {Mon D} · {n} added` or `Import: never run`
  - A "Check now" button (`.aura-glass-flat`) calling `checkListNow(service)`, disabled for the throttle window
  - The exact copy from Global Constraints, `text-white/55` minimum.
  - Countdown text here ticks once a second only while the well is on screen and the window is visible (`useIdleGatedInterval(…, 1000)` inside a small `Countdown` child).
- [ ] **Step 2:** Keep the row's `data-settings-*` attributes; add "freshness, last checked, refresh" to its description keywords if the search index reads them.
- [ ] **Step 3: Run** `pnpm exec tsc --noEmit`; manual check both materials, both services, a forced rate-limit hold if one can be provoked (otherwise read the code path).
- [ ] **Step 4: Commit** `feat(settings): list freshness, Queue sync and import status`.

### Task 10: Docs and final verification

**Files:**
- Modify: `docs/agents/codebase-map.md` (add `listFreshness.ts`, `freshnessRules.ts`, `freshTime.ts`, `FreshnessRing.tsx`)
- Modify: `.claude/rules/frontend-ui.md` (one paragraph: the ring, its drain is a stepped animation in the pause list, warn token)

- [ ] **Step 1:** Full gates: `cd src-tauri && cargo check --message-format=short && cargo test --lib && cd .. && pnpm exec tsc --noEmit && pnpm exec vite build --mode verify`; all green.
- [ ] **Step 2:** Grep the diff for em and en dashes (U+2014, U+2013); none.
- [ ] **Step 3: Commit** `docs: list freshness in the codebase map and UI rules`.
