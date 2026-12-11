// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for src/brand/auraMark.ts (the logo's path data, tile,
// neon stops and the static `markSvg` string).
//
//   node --experimental-strip-types scripts/check-auraMark.mjs
//
// The module is import-free, so it loads directly. Nothing here touches the
// network or a browser; the visual comparison against the source PNG is
// scripts/logo/overlay.mjs.

import assert from "node:assert/strict";
import fs from "node:fs";

const mark = await import("../src/brand/auraMark.ts");
const {
  MARK_VIEWBOX, MARK_FULL, MARK_SMALL, MARK_STROKE, TILE, NEON_STOPS, TILE_FILL, markSvg,
  BEVEL, BOOT_SPLASH_MARK, bevelSurfaceScale, markStrokeUnits, MIN_STROKE_PX,
} = mark;

let cases = 0;
const check = (name, fn) => { fn(); cases++; void name; };

// ---- viewBox ---------------------------------------------------------------

const [vx, vy, vw, vh] = MARK_VIEWBOX.split(" ").map(Number);
check("viewBox is 0 0 1024 1024", () => {
  assert.deepEqual([vx, vy, vw, vh], [0, 0, 1024, 1024]);
});

// ---- path grammar ----------------------------------------------------------

// Argument counts per command (absolute commands only).
const ARITY = { M: 2, L: 2, Q: 4, C: 6, A: 7, Z: 0 };

/** Parses a path `d` into commands; throws on anything outside M L A C Q Z. */
function parsePath(d) {
  const tokens = d.trim().split(/[\s,]+|(?=[A-Za-z])|(?<=[A-Za-z])/).filter(Boolean);
  const cmds = [];
  let i = 0;
  while (i < tokens.length) {
    const c = tokens[i++];
    assert.ok(c in ARITY, `unexpected command ${JSON.stringify(c)} in ${d}`);
    const n = ARITY[c];
    const args = tokens.slice(i, i + n).map(Number);
    i += n;
    assert.equal(args.length, n, `${c} needs ${n} numbers`);
    for (const a of args) assert.ok(Number.isFinite(a), `non-finite number in ${d}`);
    cmds.push({ c, args });
  }
  assert.equal(cmds[0]?.c, "M", "a path starts with M");
  return cmds;
}

/** Every coordinate (A flags and radii excepted) lies inside the viewBox. */
function assertInside(d) {
  for (const { c, args } of parsePath(d)) {
    const pts = c === "A" ? [args.slice(5, 7)] : [];
    if (c !== "A") for (let k = 0; k < args.length; k += 2) pts.push(args.slice(k, k + 2));
    for (const [x, y] of pts) {
      assert.ok(x >= vx && x <= vx + vw && y >= vy && y <= vy + vh, `(${x}, ${y}) outside the viewBox`);
    }
  }
}

check("FULL paths parse and stay inside", () => {
  assert.ok(MARK_FULL.length > 0);
  for (const d of MARK_FULL) assertInside(d);
});
check("SMALL paths parse and stay inside", () => {
  assert.ok(MARK_SMALL.length > 0);
  for (const d of MARK_SMALL) assertInside(d);
});
check("SMALL drops the inner parallels", () => {
  assert.ok(MARK_SMALL.length < MARK_FULL.length);
  for (const d of MARK_SMALL) assert.ok(MARK_FULL.includes(d), "SMALL is a subset of FULL");
});
check("parser rejects relative and unknown commands", () => {
  assert.throws(() => parsePath("M 0 0 l 10 10"));
  assert.throws(() => parsePath("M 0 0 H 10"));
  assert.throws(() => parsePath("M 0 0 L 10 NaN"));
});

// ---- stroke, tile, colours ---------------------------------------------------

check("stroke widths are positive", () => {
  assert.ok(MARK_STROKE.full > 0 && MARK_STROKE.small > 0);
  assert.ok(MARK_STROKE.small >= MARK_STROKE.full, "SMALL is drawn at least as heavy");
});
check("tile fits the viewBox", () => {
  const { x, y, w, h, r } = TILE.rect;
  assert.ok(TILE.border > 0);
  assert.ok(x - TILE.border / 2 >= 0 && y - TILE.border / 2 >= 0);
  assert.ok(x + w + TILE.border / 2 <= vw && y + h + TILE.border / 2 <= vh);
  assert.ok(r > 0 && r <= Math.min(w, h) / 2);
});
const HEX = /^#[0-9a-f]{6}$/i;
check("neon stops are sorted in 0..1", () => {
  assert.ok(NEON_STOPS.length >= 2);
  let prev = -Infinity;
  for (const s of NEON_STOPS) {
    assert.ok(s.at >= 0 && s.at <= 1, `stop at ${s.at}`);
    assert.ok(s.at >= prev, "stops sorted by at");
    assert.match(s.color, HEX);
    prev = s.at;
  }
  assert.equal(NEON_STOPS[0].at, 0);
  assert.equal(NEON_STOPS[NEON_STOPS.length - 1].at, 1);
});
check("tile fill is a hex colour", () => assert.match(TILE_FILL, HEX));

// ---- markSvg -------------------------------------------------------------

function ids(svg) {
  return [...svg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
}
function refs(svg) {
  return [...svg.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);
}

for (const variant of ["full", "small"]) {
  for (const tile of [true, false]) {
    const prefix = `t-${variant}-${tile ? "tile" : "bare"}`;
    const svg = markSvg({ variant, tile, size: 96, idPrefix: prefix });
    check(`${prefix}: no NaN / undefined`, () => {
      assert.ok(!/NaN|undefined|Infinity/.test(svg), svg);
    });
    check(`${prefix}: is one svg element with the size`, () => {
      assert.ok(svg.startsWith("<svg") && svg.endsWith("</svg>"));
      assert.ok(svg.includes('width="96"') && svg.includes('height="96"'));
      assert.ok(svg.includes(`viewBox="${MARK_VIEWBOX}"`));
    });
    check(`${prefix}: ids unique, prefixed, every ref resolves`, () => {
      const list = ids(svg);
      assert.ok(list.length > 0);
      assert.equal(new Set(list).size, list.length, "ids unique");
      for (const id of list) assert.ok(id.startsWith(`${prefix}-`), `id ${id} carries the prefix`);
      for (const r of refs(svg)) assert.ok(list.includes(r), `url(#${r}) resolves`);
    });
    check(`${prefix}: tile rect only with tile`, () => {
      assert.equal(svg.includes('data-part="tile"'), tile);
    });
    check(`${prefix}: draws the variant's paths`, () => {
      const set = variant === "full" ? MARK_FULL : MARK_SMALL;
      for (const d of set) assert.ok(svg.includes(`d="${d}"`));
      if (variant === "small") {
        for (const d of MARK_FULL) if (!MARK_SMALL.includes(d)) assert.ok(!svg.includes(`d="${d}"`));
      }
    });
  }
}

check("two prefixes never share an id", () => {
  const a = ids(markSvg({ variant: "full", tile: true, size: 40, idPrefix: "a" }));
  const b = ids(markSvg({ variant: "full", tile: true, size: 40, idPrefix: "b" }));
  for (const id of a) assert.ok(!b.includes(id));
});
check("bad idPrefix is refused", () => {
  assert.throws(() => markSvg({ variant: "full", tile: true, size: 40, idPrefix: 'x"y' }));
  assert.throws(() => markSvg({ variant: "full", tile: true, size: 40, idPrefix: "" }));
});
check("bad size is refused", () => {
  assert.throws(() => markSvg({ variant: "full", tile: true, size: 0, idPrefix: "a" }));
  assert.throws(() => markSvg({ variant: "full", tile: true, size: Number.NaN, idPrefix: "a" }));
});

// ---- bevel -----------------------------------------------------------------

check("bevel defaults to the tile", () => {
  const withTile = markSvg({ variant: "full", tile: true, size: 96, idPrefix: "bv" });
  const bare = markSvg({ variant: "full", tile: false, size: 96, idPrefix: "bv" });
  assert.ok(withTile.includes('id="bv-bevel"') && withTile.includes("fePointLight"));
  assert.ok(!bare.includes("bevel") && !bare.includes("fePointLight"));
});
check("bevel can be forced either way", () => {
  const off = markSvg({ variant: "small", tile: true, size: 32, idPrefix: "bo", bevel: false });
  const on = markSvg({ variant: "full", tile: false, size: 96, idPrefix: "bo", bevel: true });
  assert.ok(!off.includes("fePointLight"));
  assert.ok(on.includes("fePointLight"));
});
check("bevel lights from the fixed key, inside the viewBox plane", () => {
  const svg = markSvg({ variant: "full", tile: true, size: 96, idPrefix: "bk" });
  const lights = [...svg.matchAll(/<fePointLight x="([^"]+)" y="([^"]+)" z="([^"]+)"\/>/g)];
  assert.equal(lights.length, 2, "diffuse and specular each take one light");
  for (const [, x, y, z] of lights) {
    assert.deepEqual([+x, +y, +z], [BEVEL.key.x, BEVEL.key.y, BEVEL.key.z]);
  }
  assert.ok(BEVEL.key.x >= 0 && BEVEL.key.x < 512 && BEVEL.key.y >= 0 && BEVEL.key.y < 512, "top-left key");
  assert.ok(BEVEL.key.z > 0 && BEVEL.pointerZ > 0);
});
check("bevel surface scale follows the size", () => {
  assert.equal(bevelSurfaceScale(96), BEVEL.surfaceScale96);
  assert.ok(bevelSurfaceScale(1024) > bevelSurfaceScale(96));
  assert.ok(bevelSurfaceScale(40) < bevelSurfaceScale(96));
});

// ---- stroke floor and the icon tunings ---------------------------------------

check("stroke floor: base width at 96 and up, raised below", () => {
  assert.equal(markStrokeUnits("full", 96), MARK_STROKE.full);
  assert.equal(markStrokeUnits("full", 1024), MARK_STROKE.full);
  assert.ok(Math.abs(markStrokeUnits("full", 36) - (MIN_STROKE_PX * 1024) / 36) < 1e-9);
  assert.ok(markStrokeUnits("small", 16, 1) > markStrokeUnits("small", 16));
});
check("icon tunings: defaults leave markSvg unchanged", () => {
  const base = { variant: "full", tile: true, size: 96, idPrefix: "t" };
  assert.equal(markSvg({ ...base, bloom: 0.5, minBorderPx: 0, minStrokePx: MIN_STROKE_PX }), markSvg(base));
});
check("a floored tile border grows inward, outer edge fixed", () => {
  const svg = markSvg({ variant: "small", tile: true, size: 16, idPrefix: "t", minBorderPx: 1 });
  const bw = 1024 / 16;
  const m = svg.match(/<rect data-part="tile" x="([\d.]+)" y="([\d.]+)" width="([\d.]+)"/);
  assert.ok(m, "tile rect present");
  const [x, , w] = m.slice(1).map(Number);
  assert.ok(Math.abs(x - bw / 2) < 1e-9, "outer edge at 0");
  assert.ok(Math.abs(x + w + bw / 2 - 1024) < 1e-9, "outer edge at 1024");
  assert.ok(svg.includes(`opacity="0.5"`), "default bloom opacity");
  assert.ok(!svg.includes("NaN"));
});

// ---- index.html boot splash --------------------------------------------------

check("index.html inlines markSvg(BOOT_SPLASH_MARK) unchanged", () => {
  assert.equal(BOOT_SPLASH_MARK.size, 96);
  const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const BEGIN = "<!-- aura-logo:begin -->";
  const END = "<!-- aura-logo:end -->";
  const a = html.indexOf(BEGIN);
  const b = html.indexOf(END);
  assert.ok(a >= 0 && b > a, "index.html carries the logo markers");
  assert.equal(html.indexOf(BEGIN, a + 1), -1, "one logo block");
  assert.equal(html.slice(a + BEGIN.length, b), markSvg({ ...BOOT_SPLASH_MARK }),
    "stale splash logo: run node --experimental-strip-types scripts/logo/splash.mjs");
});

// ---- small icon geometry (scripts/logo/small.mjs) ----------------------------

const { MARK_PARTS, MARK_FOLD, MARK_COUNTER_HOLE } = mark;
check("MARK_PARTS names MARK_FULL in order", () => {
  assert.deepEqual([MARK_PARTS.main, MARK_PARTS.band, MARK_PARTS.counter, MARK_PARTS.rightLeg], [...MARK_FULL]);
});
check("the fold is COUNTER's opening cubic", () => {
  const cmds = parsePath(MARK_FOLD);
  assert.deepEqual(cmds.map((c) => c.c), ["M", "C"]);
  assert.ok(MARK_PARTS.counter.startsWith(MARK_FOLD + " L "), "COUNTER continues straight after the fold");
  assertInside(MARK_FOLD);
});
check("the counter hole is COUNTER past the fold, closed", () => {
  const fold = parsePath(MARK_FOLD);
  const end = fold[fold.length - 1].args.slice(-2);
  const hole = parsePath(MARK_COUNTER_HOLE);
  assert.deepEqual(hole[0], { c: "M", args: end }, "starts where the fold ends");
  assert.equal(hole[hole.length - 1].c, "Z", "closed");
  assert.ok(!hole.slice(1, -1).some((c) => c.c === "M" || c.c === "Z"), "one subpath");
  const rest = MARK_PARTS.counter.slice(MARK_FOLD.length).trim();
  assert.ok(MARK_COUNTER_HOLE.includes(rest), "every COUNTER segment after the fold");
  assertInside(MARK_COUNTER_HOLE);
});

console.log(`check-auraMark: ${cases} cases passed`);
