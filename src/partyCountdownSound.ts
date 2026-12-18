// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The Watch Party countdown's sound: three soft ticks, a low swell into the
// start and a short chord on it, synthesised with Web Audio (no files).
//
// Loudness: it follows the PLAYER's volume (0 to 150, mpv percent; 0 is
// muted), capped at 100%, under a low base gain, so it sits well under the
// film that starts right after it whatever the Windows volume is. No
// compressor: a DynamicsCompressorNode adds automatic makeup gain (about 3.5x
// at the settings a limiter needs), which made it louder, not safer. The peak
// is bounded by the sum of the voices' amplitudes instead: at 100% player
// volume the ticks reach at most 0.108 of full scale (about -19 dBFS) and the
// closing chord 0.151 (about -16 dBFS). Muted player: no sound at all. The
// context is closed once the chord has rung out.

/** Master gain at 100% player volume. */
const BASE_GAIN = 0.1;

/** Schedule the countdown against `atMs` (a `performance.now()` time: the
 *  start), with ticks at `atMs - 3000`, `- 2000` and `- 1000`. Events already
 *  in the past are skipped (a member who joined mid-countdown hears the
 *  rest). Returns a stop function. */
export function playPartyCountdown(atMs: number, playerVolume: number): () => void {
  const level = Math.max(0, Math.min(100, playerVolume)) / 100;
  if (level <= 0 || typeof AudioContext === "undefined") return () => {};
  let ctx: AudioContext;
  try { ctx = new AudioContext(); } catch { return () => {}; }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(closer);
    void ctx.close().catch(() => {});
  };
  if (ctx.state === "suspended") void ctx.resume().catch(() => {});

  // Player volume is a percent of loudness; a square law is closer to how it
  // sounds than a straight line.
  const master = ctx.createGain();
  master.gain.value = BASE_GAIN * level * level;
  master.connect(ctx.destination);

  const nowMs = performance.now();
  const t0 = ctx.currentTime;
  const at = (ms: number) => t0 + (ms - nowMs) / 1000;

  const tone = (at0: number, freq: number, peak: number, decay: number, type: OscillatorType = "sine") => {
    if (at0 < t0 - 0.01) return;
    // A beat a few ms gone plays now: Web Audio throws on a negative time.
    const when = Math.max(at0, t0);
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.value = freq;
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(peak, when + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, when + decay);
    o.connect(g).connect(master);
    o.start(when);
    o.stop(when + decay + 0.05);
  };

  try {
    // Ticks: a soft sine with a quiet octave, rising a step each beat.
    const ticks: [number, number][] = [[3000, 523.25], [2000, 587.33], [1000, 659.25]];
    for (const [before, f] of ticks) {
      const w = at(atMs - before);
      tone(w, f, 0.9, 0.22);
      tone(w, f * 2, 0.18, 0.12, "triangle");
    }

    // The swell: filtered noise rising through the last second.
    const swellAt = at(atMs - 1000);
    const swellStart = Math.max(swellAt, t0);
    if (swellAt >= t0 - 0.01) {
      const len = Math.ceil(ctx.sampleRate * 1.05);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.Q.value = 0.9;
      bp.frequency.setValueAtTime(300, swellStart);
      bp.frequency.exponentialRampToValueAtTime(2400, swellStart + 1);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, swellStart);
      g.gain.exponentialRampToValueAtTime(0.32, swellStart + 0.95);
      g.gain.linearRampToValueAtTime(0, swellStart + 1.04);
      src.connect(bp).connect(g).connect(master);
      src.start(swellStart);
      src.stop(swellStart + 1.05);
    }

    // The start: a short major chord that gets out of the film's way.
    const go = at(atMs);
    for (const [f, p] of [[523.25, 0.55], [659.25, 0.42], [783.99, 0.38], [1046.5, 0.16]] as const) {
      tone(go, f, p, 1.1);
    }
  } catch {
    // Decoration only: a scheduling failure must never reach React.
    void ctx.close().catch(() => {});
    return () => {};
  }

  const closer = setTimeout(close, Math.max(0, atMs - nowMs) + 1600);
  return close;
}
