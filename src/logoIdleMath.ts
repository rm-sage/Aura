// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// logoIdleMath: the pure numbers behind the logo's idle motion (logoIdle.ts,
// AuraLogo.tsx). Import-free on purpose, so scripts/check-logoIdle.mjs runs it
// under plain node with hand-written cases.
//
//   - the TIDE: K pre-rendered copies of the mark, the neon gradient rotated
//     360 / K degrees apart, crossfaded so the colours travel round the A
//     (tideWeights);
//   - the SPARK: a white-hot point running the A's outline, at points baked
//     once from the path data (sampleOutline, sparkAt);
//   - the HANDOVER to the cursor light (idleMix).
// ---------------------------------------------------------------------------

/** One full turn of the tide, in seconds: purple and mint trade places every
 *  half turn. */
export const TIDE_PERIOD_S = 18;

/** Copies per size: 4 below 40 px (the rail A and the popover mark, where a
 *  90 degree step does not read), 6 for the 40 px tile, 8 from 64 px. The
 *  crossfade's colour dip (two neon colours averaged) scales with the step:
 *  worst-case OKLab chroma dip 17.6 / 10.6 / 7.3 % for 4 / 6 / 8. */
export function tideCopies(size: number): number {
  return size < 40 ? 4 : size < 64 ? 6 : 8;
}

/** How much smoothstep the crossfade takes (0 linear, 1 full smoothstep). It
 *  shortens the time spent near the crossfade's midpoint (the chroma dip)
 *  without deepening it; full only at 4 copies, where the dip is deepest
 *  (time-averaged dip 10.6 to 7.7 %), half from 6 (6.5 to 5.8 %, 3.9 to 3.4 %
 *  at 8), so the colour never visibly dwells and rushes. */
export function tideCurveMix(copies: number): number {
  return copies <= 4 ? 1 : 0.5;
}

/** The two copies showing at a phase (seconds, any value) and the weight of
 *  the second: copy `k` at 1 - w, copy `(k + 1) % copies` at w. */
export function tideWeights(phaseS: number, copies: number): { k: number; w: number } {
  const turn = (((phaseS / TIDE_PERIOD_S) % 1) + 1) % 1;
  const ph = turn * copies;
  // A hair of tolerance, so a phase computed as k x period / copies lands on
  // copy k (weight 0) rather than on copy k - 1 at a weight of 0.9999999.
  const k = Math.min(copies - 1, Math.floor(ph + 1e-9));
  const f = Math.max(0, ph - k);
  const mix = tideCurveMix(copies);
  const w = (1 - mix) * f + mix * f * f * (3 - 2 * f);
  return { k, w };
}

/** The neon's rotation at a phase, degrees (copy k is drawn at 360 k / K). */
export function tideAngle(phaseS: number): number {
  return ((((phaseS / TIDE_PERIOD_S) % 1) + 1) % 1) * 360;
}

/** The spark: a SPARK_RUN_S run every SPARK_PERIOD_S (about 24 s of rest). */
export const SPARK_RUN_S = 3;
export const SPARK_PERIOD_S = 27;
/** Sizes below this never spark (the 22 px rail A). */
export const SPARK_MIN_SIZE = 36;
/** Per-logo run offsets (seconds into the period), taken by slot in mount
 *  order: the first four are 6.75 s apart, so two logos never run together
 *  (a run is 3 s); later slots halve the gaps. */
export const SPARK_SLOT_OFFSETS_S: readonly number[] = [0, 13.5, 6.75, 20.25, 3.375, 16.875, 10.125, 23.625];
/** The leg spark's window inside a run (it climbs the detached right leg as
 *  the main one rounds the bowl). */
export const SPARK_LEG_T0 = 1.95;
export const SPARK_LEG_T1 = 2.95;

/** Seconds into this logo's spark period. */
export function sparkLocal(phaseS: number, offsetS: number): number {
  return (((phaseS - offsetS) % SPARK_PERIOD_S) + SPARK_PERIOD_S) % SPARK_PERIOD_S;
}

/** Eased progress along the outline: in-out cubic with a linear share, so
 *  the light never quite stops. */
export function sparkEase(u: number): number {
  const c = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
  return c * 0.86 + u * 0.14;
}

export type Pt = readonly [number, number];

/** The spark at `t` seconds into a run, on points `pts` (viewBox units)
 *  between t0 and t1: [x, y, opacity]; opacity 0 outside the window, faded
 *  in over the first 12 % and out over the last 18 %. */
export function sparkAt(pts: readonly Pt[], t: number, t0: number, t1: number): [number, number, number] {
  const u = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
  const e = sparkEase(u) * (pts.length - 1);
  const j = Math.min(pts.length - 2, Math.floor(e));
  const f = e - j;
  const x = pts[j][0] + (pts[j + 1][0] - pts[j][0]) * f;
  const y = pts[j][1] + (pts[j + 1][1] - pts[j][1]) * f;
  const op = t < t0 || t > t1 ? 0 : Math.max(0, Math.min(1, u / 0.12, (1 - u) / 0.18));
  return [x, y, op];
}

/** The idle layers' share as the cursor light nears: 1 far, 0 on the logo.
 *  `a` is the glint's fade (--lg-glint-a), `gx` / `gy` the pointer in px
 *  from the box's top-left (may lie outside it). Falls over
 *  max(96 px, 2 x size) from the box, on a smoothstep of 1.25 x a x
 *  proximity, so the idle look is gone a little before the cursor light
 *  reaches full strength and comes back the same way. */
export function idleMix(a: number, gx: number, gy: number, size: number): number {
  if (!(a > 0) || !Number.isFinite(gx) || !Number.isFinite(gy)) return 1;
  const fall = Math.max(96, size * 2);
  const dx = gx < 0 ? -gx : gx > size ? gx - size : 0;
  const dy = gy < 0 ? -gy : gy > size ? gy - size : 0;
  const t = Math.min(1, a) * Math.max(0, 1 - Math.hypot(dx, dy) / fall);
  const s = Math.min(1, t * 1.25);
  return 1 - s * s * (3 - 2 * s);
}

// ---- path sampling ---------------------------------------------------------

/** Flattens an absolute M / L / Q / C / Z path (auraMark's grammar) into a
 *  polyline, 24 steps per curve. */
function flatten(d: string): Pt[] {
  const tok = d.trim().split(/[\s,]+|(?=[A-Za-z])|(?<=[A-Za-z])/).filter(Boolean);
  const out: Pt[] = [];
  let i = 0;
  let cx = 0, cy = 0, sx = 0, sy = 0;
  const num = () => Number(tok[i++]);
  const STEPS = 24;
  while (i < tok.length) {
    const c = tok[i++];
    if (c === "M") { cx = num(); cy = num(); sx = cx; sy = cy; out.push([cx, cy]); }
    else if (c === "L") { cx = num(); cy = num(); out.push([cx, cy]); }
    else if (c === "Q") {
      const x1 = num(), y1 = num(), x = num(), y = num();
      for (let s = 1; s <= STEPS; s++) {
        const t = s / STEPS, m = 1 - t;
        out.push([m * m * cx + 2 * m * t * x1 + t * t * x, m * m * cy + 2 * m * t * y1 + t * t * y]);
      }
      cx = x; cy = y;
    } else if (c === "C") {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x = num(), y = num();
      for (let s = 1; s <= STEPS; s++) {
        const t = s / STEPS, m = 1 - t;
        out.push([
          m * m * m * cx + 3 * m * m * t * x1 + 3 * m * t * t * x2 + t * t * t * x,
          m * m * m * cy + 3 * m * m * t * y1 + 3 * m * t * t * y2 + t * t * t * y,
        ]);
      }
      cx = x; cy = y;
    } else if (c === "Z" || c === "z") {
      if (cx !== sx || cy !== sy) out.push([sx, sy]);
      cx = sx; cy = sy;
    } else {
      throw new Error(`sampleOutline: unsupported path command ${c}`);
    }
  }
  return out;
}

/**
 * `n` points evenly spaced by arc length along path `d`, starting at the
 * point of the path nearest `from` and running `span` of the path's length
 * (wrapping round a closed path), forward or `reverse`. Pure maths over the
 * path data: no DOM, run once per path at load.
 */
export function sampleOutline(d: string, n: number, from: Pt, reverse = false, span = 1): Pt[] {
  const poly = flatten(d);
  const cum = [0];
  for (let i = 1; i < poly.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]));
  }
  const L = cum[cum.length - 1];
  const at = (s: number): Pt => {
    s = ((s % L) + L) % L;
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
    const seg = cum[hi] - cum[lo];
    const f = seg > 0 ? (s - cum[lo]) / seg : 0;
    return [poly[lo][0] + (poly[hi][0] - poly[lo][0]) * f, poly[lo][1] + (poly[hi][1] - poly[lo][1]) * f];
  };
  let start = 0, best = Infinity;
  const probes = 800;
  for (let i = 0; i < probes; i++) {
    const s = (i / probes) * L;
    const q = at(s);
    const dd = Math.hypot(q[0] - from[0], q[1] - from[1]);
    if (dd < best) { best = dd; start = s; }
  }
  const out: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const f = n > 1 ? i / (n - 1) : 0;
    out.push(at(start + (reverse ? -1 : 1) * f * span * L));
  }
  return out;
}
