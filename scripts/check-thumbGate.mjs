// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for src/thumbGate.ts: when the seek bar's preview loader
// may use its own connection, for its warm-up and for a hover.
//
//   node --experimental-strip-types scripts/check-thumbGate.mjs

import assert from "node:assert/strict";
import {
  thumbHealthy, thumbsHeld, thumbStarving, thumbStreak, THUMB_HOLD_CACHE_S, THUMB_PREWARM_CACHE_S,
  THUMB_PREWARM_HEALTHY_FOR_MS, THUMB_RELEASE_CACHE_S,
} from "../src/thumbGate.ts";

const good = {
  started: true,
  buffering: false, seeking: false, streamBroken: false, streamTruncated: false,
  demuxEof: false, cacheSeconds: 60, cacheFresh: true,
};
/** Feeds [ms, changes] samples; the time the warm-up would run, or null. */
const run = (samples) => {
  let since = null;
  for (const [t, over] of samples) {
    const r = thumbStreak(since, { ...good, ...over }, t);
    since = r.since;
    if (r.msLeft === 0) return t;
  }
  return null;
};
const every = (from, to, over) => {
  const out = [];
  for (let t = from; t <= to; t += 500) out.push([t, typeof over === "function" ? over(t) : over]);
  return out;
};

assert.equal(thumbHealthy(good), true);
for (const bad of [
  { started: false },
  { buffering: true }, { seeking: true }, { streamBroken: true }, { streamTruncated: true },
  { cacheFresh: false }, { cacheSeconds: null }, { cacheSeconds: THUMB_PREWARM_CACHE_S - 0.1 },
]) assert.equal(thumbHealthy({ ...good, ...bad }), false, JSON.stringify(bad));
// A short file read to its end needs no readahead, but a stall still counts.
assert.equal(thumbHealthy({ ...good, demuxEof: true, cacheSeconds: 2 }), true);
assert.equal(thumbHealthy({ ...good, demuxEof: true, buffering: true }), false);

// A quick stream: warmed up as soon as the streak is long enough.
assert.equal(run(every(1000, 20_000, {})), 1000 + THUMB_PREWARM_HEALTHY_FOR_MS);
// One bad sample restarts the wait.
assert.equal(run(every(0, 20_000, (t) => (t === 4500 ? { buffering: true } : {}))), 5000 + THUMB_PREWARM_HEALTHY_FOR_MS);

// The 2026-12-28 stream (0.7 MB/s for a 4.9 MB/s file), ms since the first
// frame: stalls of 35, 19 and 26 s with about 5 s of playback between them and
// never more than about 4 s buffered. Then it recovered and filled up.
const stalled = (t) => t < 35_000 || (t >= 40_600 && t < 59_700) || (t >= 64_000 && t < 90_000);
const slow = every(0, 90_000, (t) => ({ buffering: stalled(t), cacheSeconds: 4 }));
assert.equal(run(slow), null);
const filled = every(90_500, 130_000, (t) => ({ cacheSeconds: 4 + (t - 90_000) / 1000 }));
assert.equal(run([...slow, ...filled]), 101_000 + THUMB_PREWARM_HEALTHY_FOR_MS);

// Hovers. Anything that leaves the player waiting holds them, however full the
// last reading said the buffer was.
for (const bad of [
  { started: false }, { buffering: true }, { seeking: true }, { streamBroken: true }, { streamTruncated: true },
]) {
  assert.equal(thumbStarving({ ...good, ...bad }), true);
  assert.equal(thumbsHeld(false, { ...good, ...bad, demuxEof: true }), true, JSON.stringify(bad));
}
// Right after a seek or a load nothing is known yet.
assert.equal(thumbsHeld(false, { ...good, cacheSeconds: null }), true);
assert.equal(thumbsHeld(true, { ...good, demuxEof: true, cacheSeconds: null }), false);
// Between the two bars the answer stays what it was.
assert.equal(thumbsHeld(true, { ...good, cacheSeconds: THUMB_RELEASE_CACHE_S }), false);
assert.equal(thumbsHeld(true, { ...good, cacheSeconds: THUMB_RELEASE_CACHE_S - 0.1 }), true);
assert.equal(thumbsHeld(false, { ...good, cacheSeconds: THUMB_HOLD_CACHE_S }), false);
assert.equal(thumbsHeld(false, { ...good, cacheSeconds: THUMB_HOLD_CACHE_S - 0.1 }), true);

/** [ms, held] at every change of the answer, starting held. */
const changes = (samples) => {
  const out = [];
  let held = true;
  for (const [t, over] of samples) {
    const next = thumbsHeld(held, { ...good, ...over });
    if (next !== held) out.push([t, next]);
    held = next;
  }
  return out;
};
// The 2026-12-28 stream never lets a hover through while it stalls, and does
// so once, for good, when 8 s are buffered.
assert.deepEqual(changes([...slow, ...filled]), [[94_000, false]]);
// A seek on a quick stream: held until the first reading after it, then free.
assert.deepEqual(changes([
  [0, {}], [500, { seeking: true, cacheSeconds: null }], [900, { cacheSeconds: null }], [1600, { cacheSeconds: 30 }],
]), [[0, false], [500, true], [1600, false]]);

console.log("thumbGate: all cases pass");
