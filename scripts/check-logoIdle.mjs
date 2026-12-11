// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for src/logoIdleMath.ts (the logo's idle motion: the
// tide crossfade and the cursor handover).
//
//   node --experimental-strip-types scripts/check-logoIdle.mjs
//
// The module is import-free. Nothing here touches the network or a browser.

import assert from "node:assert/strict";

const { TIDE_PERIOD_S, tideCopies, tideWeights, idleMix } = await import("../src/logoIdleMath.ts");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
}
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

// ---- tide -------------------------------------------------------------------

check("copies per size: 4 below 40, 6 to 63, 8 from 64", () => {
  assert.deepEqual([22, 36, 39, 40, 63, 64, 92, 96].map(tideCopies), [4, 4, 4, 6, 6, 8, 8, 8]);
});

check("the weights land exactly on each copy at its phase", () => {
  for (const K of [4, 6, 8]) {
    for (let k = 0; k < K; k++) {
      const { k: got, w } = tideWeights((k * TIDE_PERIOD_S) / K, K);
      assert.equal(got, k);
      assert.ok(near(w, 0, 1e-9), `K=${K} k=${k} w=${w}`);
    }
  }
});

check("the crossfade is monotonic and continuous across a whole turn", () => {
  for (const K of [4, 6, 8]) {
    let prev = null;
    for (let i = 0; i <= 4000; i++) {
      const ph = (i / 4000) * TIDE_PERIOD_S;
      const { k, w } = tideWeights(ph, K);
      assert.ok(w >= 0 && w < 1 + 1e-12);
      // The colour mix as a position on the ring of copies: k + w.
      const pos = k + w;
      if (prev !== null && pos >= prev) assert.ok(pos - prev < 0.02, `K=${K} jump at ${ph}`);
      prev = pos;
    }
  }
});

check("the midpoint of a step is half and half (symmetric curve)", () => {
  for (const K of [4, 6, 8]) {
    const { w } = tideWeights((0.5 * TIDE_PERIOD_S) / K, K);
    assert.ok(near(w, 0.5, 1e-9));
  }
});

check("the phase wraps: one turn later and negative phases agree", () => {
  for (const ph of [0.3, 4.1, 17.9]) {
    const x = tideWeights(ph, 6), y = tideWeights(ph + TIDE_PERIOD_S * 3, 6);
    assert.equal(x.k, y.k);
    assert.ok(near(x.w, y.w, 1e-9));
    const a = tideWeights(ph - TIDE_PERIOD_S, 8), b = tideWeights(ph, 8);
    assert.equal(a.k, b.k);
    assert.ok(near(a.w, b.w, 1e-9));
  }
});

// ---- handover -------------------------------------------------------------------

check("idle is full with no glint, or far away, or Cursor glow off", () => {
  assert.equal(idleMix(0, 10, 10, 40), 1);
  assert.equal(idleMix(1, NaN, 10, 40), 1);
  assert.equal(idleMix(1, -500, 20, 40), 1);
});

check("idle is gone with the pointer on the logo at full fade", () => {
  assert.equal(idleMix(1, 20, 20, 40), 0);
  assert.equal(idleMix(1, 0, 0, 92), 0);
});

check("the fall is max(96 px, 2 x size) from the box", () => {
  assert.equal(idleMix(1, 22 + 96, 11, 22), 1);
  assert.ok(idleMix(1, 22 + 95, 11, 22) < 1);
  assert.equal(idleMix(1, 92 + 184, 46, 92), 1);
  assert.ok(idleMix(1, 92 + 183, 46, 92) < 1);
});

check("the handover eases monotonically with distance and with the fade", () => {
  let prev = -1;
  for (let d = 0; d <= 200; d++) {
    const m = idleMix(1, 40 + d, 20, 40);
    assert.ok(m >= prev - 1e-12);
    prev = m;
  }
  prev = 2;
  for (let a = 0; a <= 1; a += 0.01) {
    const m = idleMix(a, 50, 20, 40);
    assert.ok(m <= prev + 1e-12);
    prev = m;
  }
});

console.log(`check-logoIdle: ${passed} cases passed`);
