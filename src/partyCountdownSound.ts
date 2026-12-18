// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The Watch Party countdown's sound: a cinematic bass impact on every number
// (a deep sine that swells in and falls slowly in pitch, with a low rumble
// under it and a dark room tail), a riser under the last three, and a bigger,
// deeper impact on "1" that rings out under the black. Synthesised with Web
// Audio (no files). No click and no fast pitch drop: those read as a kick
// drum's "pop" (the first version), where an impact is a soft, heavy swell.
//
// Loudness: it follows the PLAYER's volume (0 to 150, mpv percent; 0 is
// muted), capped at 100%, under a low base gain, so it sits under the film
// that starts right after it whatever the Windows volume is. Every voice, the
// room tail included, is summed into ONE soft clipper (a tanh WaveShaper,
// whose output never passes full scale), then a gentle low-pass, so the peak
// is bounded however the tails overlap: about BASE_GAIN at 100% player volume
// (0.12 of full scale, about -18 dBFS). The clipper is also what makes a sub
// audible on laptop speakers: it adds the low harmonics a small driver can
// play; the low-pass after it keeps them warm instead of buzzy. No
// compressor: a DynamicsCompressorNode adds automatic makeup gain, which made
// an earlier version louder, not safer. Muted player: no sound at all. The
// big impact is about 50 dB down by the start, so nothing of the film's
// opening is masked. The context is closed once it has rung out.

import {
  PARTY_COUNTDOWN_MS, COUNTDOWN_LEAD_MS, COUNTDOWN_BEATS, COUNTDOWN_BEAT_MS,
} from "./partyCountdownTimeline";

/** Peak output at 100% player volume (the clipper's ceiling times this). */
const BASE_GAIN = 0.12;
/** The clipper's drive: tanh(k x) / tanh(k). */
const DRIVE = 2.2;
/** The low-pass after the clipper (Butterworth, no resonant bump). */
const TONE_HZ = 1400;
/** The room tail: length, decay time constant, and how much of it is heard. */
const ROOM_S = 1.8;
const ROOM_TAU = 0.28;
const ROOM_WET = 0.55;

/** Schedule the countdown against `atMs` (a `performance.now()` time: the
 *  start). Events already in the past are skipped (a member who joined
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

/** Build the whole countdown into `out` on any context. `origin` is the
 *  context time of the countdown's own 0 (the leader appearing); nothing is
 *  scheduled before `floor` (a fresh context's clock starts near 0, and Web
 *  Audio throws on a negative time). Exported so an offline render can be
 *  listened to before a build; the app only calls it through
 *  `playPartyCountdown`. */
export function buildPartyCountdown(
  ctx: BaseAudioContext, out: AudioNode, gain: number, origin: number, floor: number,
): void {
  /** A point on the countdown's timeline (ms from its start), in ctx time. */
  const tl = (ms: number) => origin + ms / 1000;
  /** Skip what is over; clamp what is a few ms gone. */
  const when = (at: number): number | null => (at < floor - 0.01 ? null : Math.max(at, floor));

  const master = ctx.createGain();
  master.gain.value = gain;
  master.connect(out);

  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = TONE_HZ;
  tone.Q.value = Math.SQRT1_2;
  tone.connect(master);

  const clip = ctx.createWaveShaper();
  const n = 2048;
  const curve = new Float32Array(n);
  const norm = Math.tanh(DRIVE);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(DRIVE * x) / norm;
  }
  clip.curve = curve;
  clip.oversample = "2x";
  clip.connect(tone);

  // The dry bus, and the room: a short, dark, stereo tail made from decaying
  // noise, fed from the bus and summed back BEFORE the clipper (so the bound
  // still holds).
  const bus = ctx.createGain();
  bus.connect(clip);
  const sr = ctx.sampleRate;
  const room = ctx.createConvolver();
  const ir = ctx.createBuffer(2, Math.round(ROOM_S * sr), sr);
  for (let c = 0; c < 2; c++) {
    const d = ir.getChannelData(c);
    // A one-pole low-pass that closes as the tail decays (a big room loses
    // its top first).
    let y = 0;
    for (let i = 0; i < d.length; i++) {
      const t = i / sr;
      const a = 0.12 * Math.exp(-t / 0.5) + 0.02;
      y += a * ((Math.random() * 2 - 1) - y);
      d[i] = y * Math.exp(-t / ROOM_TAU);
    }
  }
  room.normalize = true;
  room.buffer = ir;
  const wet = ctx.createGain();
  // The room closes while the picture fades up (5.4 to 5.95 s), so its tail
  // is gone by the start.
  const roomEnd = when(tl(PARTY_COUNTDOWN_MS - 600));
  if (roomEnd == null) {
    wet.gain.value = 0;
  } else {
    wet.gain.setValueAtTime(ROOM_WET, roomEnd);
    wet.gain.linearRampToValueAtTime(0, Math.max(roomEnd, tl(PARTY_COUNTDOWN_MS - 50)));
  }
  bus.connect(room).connect(wet).connect(clip);

  // One second of white noise, shared by the rumbles and the riser.
  const noise = ctx.createBuffer(1, sr, sr);
  const nd = noise.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

  /** A bass impact: a sine swelling in over `attack` s while its pitch falls
   *  from `f0` to `f1` over `sweep` s, decaying to silence over `decay` s,
   *  with a low rumble (low-passed noise) under it at `rumble`. */
  const impact = (
    at: number, f0: number, f1: number, sweep: number,
    peak: number, attack: number, decay: number, rumble: number,
  ) => {
    const w = when(at);
    if (w == null) return;
    const o = ctx.createOscillator();
    o.type = "sine";
    o.frequency.setValueAtTime(f0, w);
    o.frequency.exponentialRampToValueAtTime(f1, w + sweep);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, w);
    g.gain.linearRampToValueAtTime(peak, w + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, w + decay);
    o.connect(g).connect(bus);
    o.start(w);
    o.stop(w + decay + 0.05);

    const r = ctx.createBufferSource();
    r.buffer = noise;
    r.loop = true;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.Q.value = 0.5;
    lp.frequency.setValueAtTime(260, w);
    lp.frequency.exponentialRampToValueAtTime(70, w + decay * 0.6);
    const rg = ctx.createGain();
    rg.gain.setValueAtTime(0, w);
    rg.gain.linearRampToValueAtTime(rumble, w + attack * 1.5);
    rg.gain.exponentialRampToValueAtTime(0.0001, w + decay * 0.75);
    r.connect(lp).connect(rg).connect(bus);
    r.start(w, Math.random() * 0.5);
    r.stop(w + decay * 0.75 + 0.05);
  };

  // 5, 4, 3, 2: a steady impact, a little heavier each beat.
  for (let i = 0; i < COUNTDOWN_BEATS - 1; i++) {
    impact(tl(COUNTDOWN_LEAD_MS + i * COUNTDOWN_BEAT_MS), 82, 38, 0.4, 0.3 + 0.06 * i, 0.022, 1.0, 0.55 + 0.1 * i);
  }

  // The riser: dark band-passed noise and a low drone climbing from "3"
  // into "1", cut just before it so the big impact lands on silence.
  const riseFrom = COUNTDOWN_LEAD_MS + 2 * COUNTDOWN_BEAT_MS;
  const lastBeat = COUNTDOWN_LEAD_MS + (COUNTDOWN_BEATS - 1) * COUNTDOWN_BEAT_MS;
  // Joined after it began: no riser.
  const rStart = when(tl(riseFrom));
  const r1 = tl(lastBeat - 40);
  if (rStart != null && r1 > rStart + 0.05) {
    const src = ctx.createBufferSource();
    src.buffer = noise;
    src.loop = true;
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.Q.value = 0.9;
    bp.frequency.setValueAtTime(110, rStart);
    bp.frequency.exponentialRampToValueAtTime(700, r1);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, rStart);
    g.gain.exponentialRampToValueAtTime(0.2, r1);
    g.gain.linearRampToValueAtTime(0, r1 + 0.03);
    src.connect(bp).connect(g).connect(bus);
    src.start(rStart);
    src.stop(r1 + 0.04);

    const drone = ctx.createOscillator();
    drone.type = "triangle";
    drone.frequency.setValueAtTime(36, rStart);
    drone.frequency.linearRampToValueAtTime(36 * 1.5, r1);
    const dg = ctx.createGain();
    dg.gain.setValueAtTime(0.0001, rStart);
    dg.gain.exponentialRampToValueAtTime(0.09, r1);
    dg.gain.linearRampToValueAtTime(0, r1 + 0.03);
    drone.connect(dg).connect(bus);
    drone.start(rStart);
    drone.stop(r1 + 0.04);
  }

  // "1": the big impact, deeper and slower, ringing out under the black
  // (about 50 dB down by the start).
  impact(tl(lastBeat), 74, 27, 1.1, 0.95, 0.014, 2.0, 1.5);
}
