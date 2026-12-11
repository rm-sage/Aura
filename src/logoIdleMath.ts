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
