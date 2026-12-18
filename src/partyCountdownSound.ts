// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The Watch Party countdown's sound: a cinematic 808 on every number (a sine
// whose pitch drops fast into a sub, with a short knock for the attack), a
// riser under the last three, and a big sub drop on "1" that rings out under
// the black. Synthesised with Web Audio (no files).
//
// Loudness: it follows the PLAYER's volume (0 to 150, mpv percent; 0 is
// muted), capped at 100%, under a low base gain, so it sits under the film
// that starts right after it whatever the Windows volume is. Every voice is
// summed into ONE soft clipper (a tanh WaveShaper, whose output never passes
// full scale), so the peak is bounded however the tails overlap: at most
// BASE_GAIN at 100% player volume (0.12 of full scale, about -18 dBFS). The
// clipper is also what makes an 808 audible on laptop speakers: it adds the
// harmonics a small driver can play, where raising the gain would only add
// sub energy. No compressor: a DynamicsCompressorNode adds automatic makeup
// gain, which made an earlier version louder, not safer. Muted player: no
// sound at all. The big hit's tail is about 50 dB down by the start, so nothing of
// the film's opening is masked. The context is closed once it has rung out.

import {
  PARTY_COUNTDOWN_MS, COUNTDOWN_LEAD_MS, COUNTDOWN_BEATS, COUNTDOWN_BEAT_MS,
} from "./partyCountdownTimeline";

/** Peak output at 100% player volume (the clipper's ceiling times this). */
const BASE_GAIN = 0.12;
/** The clipper's drive: tanh(k x) / tanh(k). */
const DRIVE = 1.8;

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
  /** A point on the countdown's timeline (ms from its start), in ctx time. */
  const tl = (ms: number) => t0 + (startMs + ms - nowMs) / 1000;

  try {
    // Player volume is a percent of loudness; a square law is closer to how
    // it sounds than a straight line.
    const master = ctx.createGain();
    master.gain.value = BASE_GAIN * level * level;
    master.connect(ctx.destination);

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
    clip.connect(master);
    const bus = ctx.createGain();
    bus.connect(clip);

    // One second of white noise, shared by the knocks and the riser.
    const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const nd = noise.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

    /** Skip what is over; clamp what is a few ms gone (Web Audio throws on
     *  a negative time). */
    const when = (at: number): number | null => (at < t0 - 0.01 ? null : Math.max(at, t0));

    /** An 808: pitch from `f0` down to `f1` over `sweep` s, decaying to
     *  silence over `decay` s, plus a short filtered knock. */
    const hit = (at: number, f0: number, f1: number, sweep: number, peak: number, decay: number) => {
      const w = when(at);
      if (w == null) return;
      const o = ctx.createOscillator();
      o.type = "sine";
      o.frequency.setValueAtTime(f0, w);
      o.frequency.exponentialRampToValueAtTime(f1, w + sweep);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, w);
      g.gain.linearRampToValueAtTime(peak, w + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, w + decay);
      o.connect(g).connect(bus);
      o.start(w);
      o.stop(w + decay + 0.05);

      // The knock: 15 ms of band-passed noise, the attack a small speaker
      // hears before the sub.
      const k = ctx.createBufferSource();
      k.buffer = noise;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 1500;
      bp.Q.value = 0.8;
      const kg = ctx.createGain();
      kg.gain.setValueAtTime(0, w);
      kg.gain.linearRampToValueAtTime(0.22, w + 0.002);
      kg.gain.exponentialRampToValueAtTime(0.0001, w + 0.03);
      k.connect(bp).connect(kg).connect(bus);
      k.start(w, Math.random() * 0.5);
      k.stop(w + 0.04);
    };

    // 5, 4, 3, 2: a steady 808, a little firmer each beat.
    for (let i = 0; i < COUNTDOWN_BEATS - 1; i++) {
      hit(tl(COUNTDOWN_LEAD_MS + i * COUNTDOWN_BEAT_MS), 150, 46, 0.09, 0.55 + 0.07 * i, 0.8);
    }

    // The riser: band-passed noise and a low drone climbing from "3" into
    // "1", cut just before it so the big hit lands on silence.
    const riseFrom = COUNTDOWN_LEAD_MS + 2 * COUNTDOWN_BEAT_MS;
    const lastBeat = COUNTDOWN_LEAD_MS + (COUNTDOWN_BEATS - 1) * COUNTDOWN_BEAT_MS;
    // Joined after it began: no riser (a fresh context's clock starts near 0,
    // so a past start would be a negative time).
    const rStart = when(tl(riseFrom));
    const r1 = tl(lastBeat - 40);
    if (rStart != null && r1 > rStart + 0.05) {
      const src = ctx.createBufferSource();
      src.buffer = noise;
      src.loop = true;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.Q.value = 1.1;
      bp.frequency.setValueAtTime(180, rStart);
      bp.frequency.exponentialRampToValueAtTime(1600, r1);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, rStart);
      g.gain.exponentialRampToValueAtTime(0.2, r1);
      g.gain.linearRampToValueAtTime(0, r1 + 0.03);
      src.connect(bp).connect(g).connect(bus);
      src.start(rStart);
      src.stop(r1 + 0.04);

      const drone = ctx.createOscillator();
      drone.type = "triangle";
      drone.frequency.setValueAtTime(41, rStart);
      drone.frequency.linearRampToValueAtTime(41 * 1.5, r1);
      const dg = ctx.createGain();
      dg.gain.setValueAtTime(0.0001, rStart);
      dg.gain.exponentialRampToValueAtTime(0.16, r1);
      dg.gain.linearRampToValueAtTime(0, r1 + 0.03);
      drone.connect(dg).connect(bus);
      drone.start(rStart);
      drone.stop(r1 + 0.04);
    }

    // "1": the big hit, a deep sub drop driven into the clipper, ringing out
    // under the black (about 50 dB down by the start).
    hit(tl(lastBeat), 170, 33, 0.45, 1.15, 2.4);
  } catch {
    // Decoration only: a scheduling failure must never reach React.
    close();
    return () => {};
  }

  closer = setTimeout(close, Math.max(0, atMs - nowMs) + 1200);
  return close;
}
