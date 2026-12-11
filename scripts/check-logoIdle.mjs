// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for src/logoIdleMath.ts (the logo's idle motion: the
// tide crossfade, the spark path and schedule, the cursor handover).
//
//   node --experimental-strip-types scripts/check-logoIdle.mjs
//
// The module is import-free; the path data comes from auraMark.ts (also
// import-free). Nothing here touches the network or a browser.

import assert from "node:assert/strict";

const M = await import("../src/logoIdleMath.ts");
const { MARK_PARTS } = await import("../src/brand/auraMark.ts");
const {
  TIDE_PERIOD_S, tideCopies, tideWeights, tideAngle,
  SPARK_RUN_S, SPARK_PERIOD_S, SPARK_MIN_SIZE, SPARK_SLOT_OFFSETS_S, SPARK_LEG_T0, SPARK_LEG_T1,
  sparkLocal, sparkEase, sparkAt, idleMix, sampleOutline,
} = M;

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

check("the tide angle is a turn per period; purple and mint swap at half", () => {
  assert.ok(near(tideAngle(0), 0));
  assert.ok(near(tideAngle(TIDE_PERIOD_S / 2), 180));
  assert.ok(near(tideAngle(TIDE_PERIOD_S * 1.25), 90));
});

// ---- spark schedule -----------------------------------------------------------

check("runs are 3 s every 27 s, never on the 22 px rail A", () => {
  assert.equal(SPARK_RUN_S, 3);
  assert.equal(SPARK_PERIOD_S, 27);
  assert.ok(SPARK_MIN_SIZE > 22 && SPARK_MIN_SIZE <= 36);
});

check("the first four slots never run together", () => {
  const slots = SPARK_SLOT_OFFSETS_S.slice(0, 4);
  for (let t = 0; t < SPARK_PERIOD_S; t += 0.01) {
    const on = slots.filter((o) => sparkLocal(t, o) < SPARK_RUN_S).length;
    assert.ok(on <= 1, `two runs at ${t}`);
  }
});

check("every slot offset lies inside the period and is distinct", () => {
  assert.equal(new Set(SPARK_SLOT_OFFSETS_S).size, SPARK_SLOT_OFFSETS_S.length);
  for (const o of SPARK_SLOT_OFFSETS_S) assert.ok(o >= 0 && o < SPARK_PERIOD_S);
});

check("sparkLocal wraps into the period", () => {
  assert.ok(near(sparkLocal(0, 0), 0));
  assert.ok(near(sparkLocal(28, 0), 1));
  assert.ok(near(sparkLocal(1, 6.75), SPARK_PERIOD_S - 5.75));
});

check("the ease runs 0 to 1, monotonic, never quite stopping", () => {
  assert.ok(near(sparkEase(0), 0) && near(sparkEase(1), 1));
  let prev = -1;
  for (let i = 0; i <= 1000; i++) {
    const e = sparkEase(i / 1000);
    assert.ok(e > prev);
    prev = e;
  }
});

// ---- spark path ---------------------------------------------------------------

const main = sampleOutline(MARK_PARTS.main, 240, [140, 852], false, 1);
const leg = sampleOutline(MARK_PARTS.rightLeg, 80, [884, 852], true, 0.42);

check("the main run is one closed loop from the left foot", () => {
  assert.equal(main.length, 240);
  assert.ok(Math.hypot(main[0][0] - 140, main[0][1] - 852) < 12, `start ${main[0]}`);
  assert.ok(Math.hypot(main[239][0] - main[0][0], main[239][1] - main[0][1]) < 1, "ends where it starts");
});

check("the points are evenly spaced along the outline", () => {
  const steps = main.slice(1).map((p, i) => Math.hypot(p[0] - main[i][0], p[1] - main[i][1]));
  const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
  // Chords cut corners a little; nothing near zero, nothing much longer.
  for (const s of steps) assert.ok(s > mean * 0.6 && s < mean * 1.15, `step ${s} vs ${mean}`);
});

check("the main run first climbs the left leg (up and right)", () => {
  const p = main[12];
  assert.ok(p[1] < main[0][1] - 40 && p[0] > main[0][0], `${p}`);
});

check("every point stays inside the viewBox", () => {
  for (const p of [...main, ...leg]) assert.ok(p[0] >= 0 && p[0] <= 1024 && p[1] >= 0 && p[1] <= 1024);
});

check("the leg run starts at its foot and climbs toward the tip", () => {
  assert.equal(leg.length, 80);
  assert.ok(Math.hypot(leg[0][0] - 884, leg[0][1] - 852) < 12, `start ${leg[0]}`);
  assert.ok(leg[79][1] < leg[0][1] - 150, `end ${leg[79]}`);
});

check("sparkAt: dark outside its window, faded at the ends, full mid-run", () => {
  assert.equal(sparkAt(main, -0.1, 0, 3)[2], 0);
  assert.equal(sparkAt(main, 3.1, 0, 3)[2], 0);
  assert.equal(sparkAt(leg, 1.0, SPARK_LEG_T0, SPARK_LEG_T1)[2], 0);
  assert.ok(near(sparkAt(main, 0, 0, 3)[2], 0));
  assert.ok(near(sparkAt(main, 1.5, 0, 3)[2], 1));
  const [x0, y0] = sparkAt(main, 0, 0, 3);
  assert.ok(near(x0, main[0][0]) && near(y0, main[0][1]));
});

check("sampleOutline rejects a command outside auraMark's grammar", () => {
  assert.throws(() => sampleOutline("M 0 0 A 1 1 0 0 1 10 10", 4, [0, 0]));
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
