// The arrival bubble's FUSE (NotificationsBell `ArrivalBubble`, glass-notify.css
// "The hold rim"): the geometry, burn curve and star twinkle, kept pure.
//
// Import-free on purpose (checked under node with hand-written cases, like
// skipWindows.ts): every number the rim draws comes from here, NotificationsBell
// only writes the results as CSS custom properties.
//
// The rim is two MIRRORED arms in the bubble's padding box (w x h, inner corner
// radius R): both start on the left edge's middle (where the rail's beam lands,
// the bubble is centred on the Notifications row) and run round the top and the
// bottom to the right edge's middle. The bottom arm is the top one reflected
// (y -> h - y), so the two tips are always level and meet as the hold ends.

/** One arm's outline, as an SVG path in padding-box px. */
export function armPath(w: number, h: number, R: number, down: boolean): string {
  const ym = h / 2;
  const f = (n: number) => n.toFixed(2);
  const y = (v: number) => f(down ? h - v : v);
  const sweep = down ? 0 : 1;
  return `M0 ${f(ym)}V${y(R)}A${f(R)} ${f(R)} 0 0 ${sweep} ${f(R)} ${y(0)}`
    + `H${f(w - R)}A${f(R)} ${f(R)} 0 0 ${sweep} ${f(w)} ${y(R)}V${f(ym)}`;
}

/** The corner radius an arm can actually take in a w x h box. */
export function armRadius(w: number, h: number, r: number): number {
  return Math.max(0, Math.min(r, w / 2, h / 2));
}

/** An arm's length in px. */
export function armLength(w: number, h: number, R: number): number {
  return Math.max(0, 2 * (h / 2 - R) + Math.PI * R + (w - 2 * R));
}

export interface ArmPoint {
  /** The TOP arm's tip (the bottom one is at h - y). */
  x: number;
  y: number;
  /** 0..1, peaking halfway round either corner (0 on the straight runs). */
  corner: number;
}

/** Where the top arm's tip is at `p` (0..1 of the arm's length). */
export function armPoint(w: number, h: number, R: number, p: number): ArmPoint {
  const ym = h / 2;
  const a = Math.max(0, ym - R);
  const arc = (Math.PI * R) / 2;
  const b = Math.max(0, w - 2 * R);
  const L = 2 * a + 2 * arc + b;
  if (!(L > 0)) return { x: 0, y: ym, corner: 0 };
  let d = Math.min(1, Math.max(0, p)) * L;
  if (d <= a) return { x: 0, y: ym - d, corner: 0 };
  d -= a;
  if (d <= arc && arc > 0) {
    const s = d / arc;
    const phi = (Math.PI / 2) * s;
    return { x: R - R * Math.cos(phi), y: R - R * Math.sin(phi), corner: Math.sin(Math.PI * s) };
  }
  d -= arc;
  if (d <= b) return { x: R + d, y: 0, corner: 0 };
  d -= b;
  if (d <= arc && arc > 0) {
    const s = d / arc;
    const phi = (Math.PI / 2) * s;
    return { x: w - R + R * Math.sin(phi), y: R - R * Math.cos(phi), corner: Math.sin(Math.PI * s) };
  }
  d -= arc;
  return { x: w, y: Math.min(ym, R + d), corner: 0 };
}

/** The burn curve: how far round the outline (0..1) the fuse is after `u`
 *  (0..1) of its time. Not a flat linear crawl: it catches slowly, burns
 *  fastest mid-run and eases into the meeting point, never stopping or going
 *  back (the slope 1 - K cos(2 pi u) stays above zero for K < 1), and it still
 *  starts at 0 and ends at exactly 1, so the arms meet as the hold ends. */
export const FUSE_EASE_K = 0.22;
export function fuseEase(u: number): number {
  const c = Math.min(1, Math.max(0, u));
  return c - (FUSE_EASE_K / (2 * Math.PI)) * Math.sin(2 * Math.PI * c);
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** The brightness surge (0..1): rounding a corner, and the last stretch
 *  before the tips meet. */
export function fuseSurge(corner: number, p: number): number {
  return Math.max(0.7 * Math.min(1, Math.max(0, corner)), smoothstep(0.86, 1, p));
}

/** The star's twinkle period (ms) and its faster shimmer. */
export const STAR_PULSE_MS = 1_500;
export const STAR_SHIMMER_MS = 530;

/** The tip's twinkle at time `ms`: `tw` (0..1) its brightness and size, `fl`
 *  (0..1) the four-point glint, lit only round the pulse's peak. Two periods
 *  that never line up, so it reads as a star rather than a metronome. */
export function starTwinkle(ms: number): { tw: number; fl: number } {
  const pulse = 0.5 - 0.5 * Math.cos((2 * Math.PI * ms) / STAR_PULSE_MS);
  const shimmer = 0.5 - 0.5 * Math.cos((2 * Math.PI * ms) / STAR_SHIMMER_MS);
  const tw = Math.min(1, Math.max(0, 0.8 * pulse + 0.2 * shimmer));
  const fl = smoothstep(0.8, 1, pulse);
  return { tw, fl };
}
