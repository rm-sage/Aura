// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for the Simkl daily-limit pieces of the import-free list
// freshness helpers: the hold's schedule and spread (src/freshnessRules.ts)
// and the relative reset text (src/freshTime.ts). Spec:
// docs/superpowers/specs/2026-12-10-simkl-daily-limit-design.md
//
//   node --experimental-strip-types scripts/check-freshnessQuota.mjs
//
// Both modules are import-free. Nothing here touches the network.

import assert from "node:assert/strict";

const {
  QUOTA_SPREAD_MIN_MS,
  QUOTA_SPREAD_SPAN_MS,
  quotaSpreadMs,
  quotaSchedule,
  nextCheckAt,
  manualAllowedAt,
  lowBudgetStands,
  joinedClickNeedsRead,
} = await import("../src/freshnessRules.ts");
const { formatResetIn } = await import("../src/freshTime.ts");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const MIN = 60_000;
const HOUR = 60 * MIN;

check("the spread is 1 to 3 min for any seed", () => {
  assert.equal(quotaSpreadMs(0), QUOTA_SPREAD_MIN_MS);
  assert.equal(QUOTA_SPREAD_MIN_MS, MIN);
  assert.equal(QUOTA_SPREAD_MIN_MS + QUOTA_SPREAD_SPAN_MS, 3 * MIN);
  assert.equal(quotaSpreadMs(0.5), 2 * MIN);
  for (const seed of [0.999999, 1, 7, -3, Number.NaN, Infinity]) {
    const s = quotaSpreadMs(seed);
    assert.ok(s >= MIN && s < 3 * MIN, `seed ${seed} gave ${s}`);
  }
});

check("no hold: no hold schedule", () => {
  assert.equal(quotaSchedule({ quotaUntil: 0, quotaFrom: 0, spreadMs: MIN }, 1_000), null);
});

check("a hold: due at the reset plus the spread, drain from when it was seen, manual at the reset", () => {
  const now = 10 * HOUR;
  const q = { quotaUntil: now + 6 * HOUR, quotaFrom: now - 5 * MIN, spreadMs: 90_000 };
  assert.deepEqual(quotaSchedule(q, now), {
    due: now + 6 * HOUR + 90_000,
    from: now - 5 * MIN,
    manualAt: now + 6 * HOUR,
  });
});

check("between the reset and its spread the next check still waits", () => {
  const until = 20 * HOUR;
  const q = { quotaUntil: until, quotaFrom: until - HOUR, spreadMs: 2 * MIN };
  const s = quotaSchedule(q, until + MIN);
  assert.ok(s);
  assert.equal(s.due, until + 2 * MIN);
  // The manual gate opened at the reset itself.
  assert.ok(s.manualAt <= until + MIN);
});

check("past the reset and its spread the hold is over", () => {
  const until = 20 * HOUR;
  const q = { quotaUntil: until, quotaFrom: until - HOUR, spreadMs: 2 * MIN };
  assert.equal(quotaSchedule(q, until + 2 * MIN), null);
  assert.equal(quotaSchedule(q, until + HOUR), null);
});

check("a hold with no seen time drains from now, never from after its due", () => {
  const now = 5 * HOUR;
  const s = quotaSchedule({ quotaUntil: now + HOUR, quotaFrom: 0, spreadMs: MIN }, now);
  assert.equal(s.from, now);
  const late = quotaSchedule({ quotaUntil: now + HOUR, quotaFrom: now + 2 * HOUR, spreadMs: MIN }, now);
  assert.equal(late.from, now);
  assert.ok(late.from < late.due);
});

check("the ordinary rules are unchanged", () => {
  assert.equal(nextCheckAt({ readAt: 0, failedAt: 0 }), 0);
  assert.equal(nextCheckAt({ readAt: 1_000, failedAt: 0 }), 1_000 + 5 * MIN);
  assert.equal(nextCheckAt({ readAt: 1_000, failedAt: 2_000 }), 2_000 + 2 * MIN);
  assert.equal(manualAllowedAt(1_000, 0, 0), 31_000);
});

check("the reset reads as words, minutes rounded up", () => {
  assert.equal(formatResetIn(0), "under a minute");
  assert.equal(formatResetIn(-5_000), "under a minute");
  assert.equal(formatResetIn(1), "1 min");
  assert.equal(formatResetIn(59 * MIN + 1), "1 h");
  assert.equal(formatResetIn(12 * MIN), "12 min");
  assert.equal(formatResetIn(6 * HOUR + 12 * MIN), "6 h 12 min");
  assert.equal(formatResetIn(6 * HOUR + 11 * MIN + 1), "6 h 12 min");
  assert.equal(formatResetIn(3 * HOUR), "3 h");
  // Never a dash of any kind.
  assert.ok(!/[\u2013\u2014]/.test(formatResetIn(5 * HOUR + 3 * MIN)));
});

check("the low-budget flag lapses at the reset Rust names", () => {
  const now = 10 * HOUR;
  assert.equal(lowBudgetStands(true, now + MIN, now), true);
  assert.equal(lowBudgetStands(true, now, now), false);
  assert.equal(lowBudgetStands(true, now - 1, now), false);
  // No lapse time (a hold standing: Rust sends 0): never stands.
  assert.equal(lowBudgetStands(true, 0, now), false);
  assert.equal(lowBudgetStands(false, now + HOUR, now), false);
});

check("a click that joined an automatic check gets its own read only after a reserve answer", () => {
  const base = {
    joined: true, sentAutomatic: true, readBefore: 1_000, readAfter: 1_000,
    reserveBefore: 0, reserveAfter: 5_000, failed: false, held: false,
  };
  assert.equal(joinedClickNeedsRead(base), true);
  // The automatic check really read: the click is answered.
  assert.equal(joinedClickNeedsRead({ ...base, readAfter: 6_000 }), false);
  // A click that started the check was sent as a click.
  assert.equal(joinedClickNeedsRead({ ...base, sentAutomatic: false }), false);
  assert.equal(joinedClickNeedsRead({ ...base, joined: false }), false);
  // Failed, held, or a stall (nothing moved): no chained read.
  assert.equal(joinedClickNeedsRead({ ...base, failed: true }), false);
  assert.equal(joinedClickNeedsRead({ ...base, held: true }), false);
  assert.equal(joinedClickNeedsRead({ ...base, reserveAfter: 0 }), false);
});

console.log(`\n${passed} checks passed`);
