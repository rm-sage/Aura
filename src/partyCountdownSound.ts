// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The Watch Party countdown's sound: one deep, round sub throb on every
// number (silence between them, each a little heavier), and on "1" one
// last, longer pulse that starts on the same note and sinks into the sub as
// it fades. Synthesised with Web Audio (no files). The user picked this over
// a drum-like 808 and a riser ("the whoosh needs to go, just keep the bass").
//
// Every voice's loudness and pitch are drawn as curves on the countdown's
// own timeline (`partyCountdownTimeline.ts`), so each throb lands exactly
// on its number and the gaps are really silent.
//
// Loudness: it follows the PLAYER's volume (0 to 150, mpv percent; 0 is
// muted), capped at 100%, under a low base gain, so it sits under the film
// that starts right after it whatever the Windows volume is. The voices go
// through a tanh clipper (warmth) and, in parallel, a hard-driven copy kept
// only between 70 and 300 Hz (the harmonics a small speaker can play, so a
// laptop still hears the sub), then ONE final soft limiter whose output
// never passes full scale: the peak is at most BASE_GAIN at 100% player
// volume (0.12 of full scale, about -18 dBFS). No compressor: a
// DynamicsCompressorNode adds automatic makeup gain, which made an earlier
// version louder, not safer. Muted player: no sound at all. Everything is
// silent by 5.95 s, before the film starts. The context is closed after.

import {
  PARTY_COUNTDOWN_MS, COUNTDOWN_LEAD_MS, COUNTDOWN_BEATS, COUNTDOWN_BEAT_MS,
} from "./partyCountdownTimeline";

/** Peak output at 100% player volume (the limiter's ceiling times this). */
const BASE_GAIN = 0.12;
/** The warm clipper's drive, and the low-pass after it. */
const DRIVE = 2.4;
const TONE_HZ = 900;
/** How much of the 70 to 300 Hz harmonic copy is mixed in. */
const WEIGHT = 0.6;
/** The throb's note (Hz), and where the last pulse sinks to. */
const NOTE_HZ = 40;
const LOW_HZ = 30;
/** The last sound ends here (ms on the timeline), before the film. */
const SOUND_END_MS = PARTY_COUNTDOWN_MS - 50;

/** Schedule the countdown against `atMs` (a `performance.now()` time: the
 *  start). What is already past is skipped (a member who joined
 *  mid-countdown hears the rest). Returns a stop function. */
export function playPartyCountdown(atMs: number, playerVolume: number): () => void {
  const level = Math.max(0, Math.min(100, playerVolume)) / 100;
  if (level <= 0 || typeof AudioContext === "undefined") return () => {};
  let ctx: AudioContext;
  try { ctx = new AudioContext(); } catch { return () => {}; }
  let closed = false;
  let closer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    if (closer) clearTimeout(closer);
    void ctx.close().catch(() => {});
  };
  if (ctx.state === "suspended") void ctx.resume().catch(() => {});

  const nowMs = performance.now();
  const t0 = ctx.currentTime;
  const startMs = atMs - PARTY_COUNTDOWN_MS;
  try {
    // Player volume is a percent of loudness; a square law is closer to how
    // it sounds than a straight line.
    buildPartyCountdown(ctx, ctx.destination, BASE_GAIN * level * level, t0 + (startMs - nowMs) / 1000, t0);
  } catch {
    // Decoration only: a scheduling failure must never reach React.
    close();
    return () => {};
  }

  closer = setTimeout(close, Math.max(0, atMs - nowMs) + 1200);
  return close;
}

function shaper(ctx: BaseAudioContext, drive: number): WaveShaperNode {
  const n = 2048;
  const curve = new Float32Array(n);
  const norm = Math.tanh(drive);
  for (let i = 0; i < n; i++) curve[i] = Math.tanh(drive * ((i / (n - 1)) * 2 - 1)) / norm;
  const s = ctx.createWaveShaper();
  s.curve = curve;
  s.oversample = "4x";
  return s;
}

function filter(ctx: BaseAudioContext, type: BiquadFilterType, hz: number): BiquadFilterNode {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = hz;
  f.Q.value = Math.SQRT1_2;
  return f;
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** A throb: a rise of `rise` s on a sine-squared curve, then an exponential
 *  fall with time constant `tau`, faded to exactly 0 between `cutA` and
 *  `cutB` s. */
const pulse = (x: number, rise: number, tau: number, cutA: number, cutB: number) => {
  if (x < 0) return 0;
  const up = x < rise ? Math.sin((Math.PI / 2) * (x / rise)) ** 2 : Math.exp(-(x - rise) / tau);
  return up * (1 - smoothstep(cutA, cutB, x));
};

/** Build the whole countdown into `out` on any context. `origin` is the
 *  context time of the countdown's own 0 (the leader appearing); nothing is
 *  scheduled before `floor` (a fresh context's clock starts near 0, and Web
 *  Audio throws on a negative time). Exported so an offline render can be
 *  listened to before a build; the app only calls it through
 *  `playPartyCountdown`. */
export function buildPartyCountdown(
  ctx: BaseAudioContext, out: AudioNode, gain: number, origin: number, floor: number,
): void {
  const master = ctx.createGain();
  master.gain.value = gain;
  master.connect(out);
  const limiter = shaper(ctx, 1.4);
  limiter.connect(master);
  const sum = ctx.createGain();
  sum.gain.value = 1 / (1 + WEIGHT);
  sum.connect(limiter);

  const bus = ctx.createGain();
  bus.connect(shaper(ctx, DRIVE)).connect(filter(ctx, "lowpass", TONE_HZ)).connect(sum);
  const weight = ctx.createGain();
  weight.gain.value = WEIGHT;
  bus.connect(shaper(ctx, 8))
    .connect(filter(ctx, "highpass", 70))
    .connect(filter(ctx, "lowpass", 300))
    .connect(weight)
    .connect(sum);

  /** One voice from `fromMs` to `toMs` on the timeline: loudness `amp(ms)`,
   *  pitch `freq(ms)` and the octave's level `octave(ms)` drawn as curves, a
   *  sine plus its octave. A voice joined late starts where the timeline is
   *  now, faded in over 20 ms. */
  const voice = (
    fromMs: number, toMs: number, amp: (ms: number) => number, freq: (ms: number) => number,
    octave: (ms: number) => number = () => 0.35,
  ) => {
    const nowMs = (floor - origin) * 1000 + 5;
    const from = Math.max(fromMs, nowMs);
    if (toMs - from < 30) return;
    const late = from > fromMs;
    const t = origin + from / 1000;
    const dur = (toMs - from) / 1000;
    const n = Math.ceil(dur * 1000) + 1;
    const ac = new Float32Array(n);
    const fc = new Float32Array(n);
    const oc = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const ms = from + (i / (n - 1)) * (toMs - from);
      ac[i] = amp(ms) * (late ? smoothstep(from, from + 20, ms) : 1);
      fc[i] = freq(ms);
      oc[i] = octave(ms);
    }
    const g = ctx.createGain();
    g.gain.value = 0;
    g.gain.setValueCurveAtTime(ac, t, dur);
    g.connect(bus);
    for (const k of [1, 2]) {
      const o = ctx.createOscillator();
      o.type = "sine";
      o.frequency.setValueCurveAtTime(k === 1 ? fc : fc.map((f) => f * 2), t, dur);
      const og = ctx.createGain();
      if (k === 1) og.gain.value = 1;
      else og.gain.setValueCurveAtTime(oc, t, dur);
      o.connect(og).connect(g);
      o.start(t);
      o.stop(t + dur);
    }
  };

  // 5, 4, 3, 2: one round throb each, heavier every beat, silent between.
  const lastBeat = COUNTDOWN_LEAD_MS + (COUNTDOWN_BEATS - 1) * COUNTDOWN_BEAT_MS;
  voice(COUNTDOWN_LEAD_MS, lastBeat, (ms) => {
    const i = Math.floor((ms - COUNTDOWN_LEAD_MS) / COUNTDOWN_BEAT_MS);
    const x = (ms - COUNTDOWN_LEAD_MS - i * COUNTDOWN_BEAT_MS) / 1000;
    return (0.5 + 0.12 * i) * pulse(x, 0.14, 0.17, 0.6, 0.88);
  }, () => NOTE_HZ);

  // 1: a longer pulse that starts on the same note and only sinks. It never
  // starts above the others: a version that began at 58 Hz, with a quiet
  // overtone left holding at 90 Hz in its tail, was heard as rising. Most of
  // the fall happens while it is loud, where a small speaker still plays it.
  // It stops at 30 Hz and its octave thins as it sinks: deeper, the octave
  // (above the throbs' 40 Hz) would outlast a fundamental a speaker cannot
  // play, and read as going up.
  voice(lastBeat, SOUND_END_MS, (ms) => {
    const x = (ms - lastBeat) / 1000;
    return 1.05 * pulse(x, 0.07, 0.21, 1.05, (SOUND_END_MS - lastBeat) / 1000 - 0.01);
  }, (ms) => {
    const x = (ms - lastBeat) / 1000;
    return LOW_HZ + (NOTE_HZ - LOW_HZ) * Math.exp(-x / 0.4);
  }, (ms) => 0.35 * Math.exp(-((ms - lastBeat) / 1000) / 0.35));
}
