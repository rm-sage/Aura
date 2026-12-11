// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// AuraLogo: the neon glass A (replaces AuraLogoA).
//
// The mark is the vector in src/brand/auraMark.ts, drawn as inline SVG:
//   - its OWN light: the strokes in the fixed purple-to-mint neon, a soft
//     bloom (a blurred copy inside the SVG, never a CSS drop-shadow on a
//     moving element) and the fixed top-left key light the static renders
//     use, so the rail A and the app icon read as one mark;
//   - the CURSOR as a second light: the root carries
//     data-glass-light="logo", glassGlint.ts's imageless "logo" tier, which
//     writes --gx / --gy / --gnx / --gny / --lg-glint-a on the root while the
//     pointer is in reach (no rim ring, no interior light). The CSS
//     (styles/aura-logo.css) turns those into a white-hot radial over the
//     strokes at the pointer (the outline nearest it brightens toward white)
//     and leans the bloom toward it. Nothing runs for a resting pointer.
//
// Cursor glow off, High Contrast (no glint there) or reduced motion: the
// neon, bloom and key light only, never following the pointer.
//
// SMALL below 36 px (outer outlines only, so 22 px stays legible), FULL at
// 36 and up; the tile (dark rounded square, neon border) at 40 and up. The
// neon is FIXED brand colour: never the theme or the custom accent. Filter
// ids are per instance (useId) and every filter region is the viewBox, so
// nothing paints (or repaints) outside the logo box: the tile clips the bloom
// to its outline, and the bare mark masks it with an edge fade (BLOOM_FADE_PX),
// which also bounds the lean, so its glow ends softly at the box edge rather
// than cut square there.
//
// `tier="bevel"` is for the large uses (boot splash, landing, About): the
// strokes and the tile border are raised by BEVEL (auraMark.ts, shared with
// markSvg so the index.html splash hands over exactly): a height field lit by
// an fePointLight. The light rests at the fixed top-left key; while the
// cursor light is on the logo it moves toward the pointer, blended by the
// glint's fade. It is moved by a MutationObserver on the root's style (the
// glint's own writes), never by a loop of its own: a resting pointer runs
// nothing. Reduced motion keeps it at the key.
//
// `breathe`: a slow stepped swell of the bloom (styles/aura-logo.css, in
// App.css's pause lists, off with reduced motion). Unused since the boot
// splash took the prism sweep (2026-12-11); kept for a future large use.
//
// IDLE MOTION (`idle`, default on; BootSplash passes false, so the React
// splash stays identical to the static index.html one): while the cursor
// is not near, the mark draws itself from pre-rendered copies inside an
// isolated face, driven by ONE shared JS clock (src/logoIdle.ts, never CSS
// keyframes; the measured reason is there):
//   - the AURORA TIDE: tideCopies(size) copies of the whole mark, the neon
//     gradient rotated 360 / K degrees apart, crossfaded with plus-lighter
//     (an exact crossfade: the weights sum to 1, so the bloom never doubles
//     and the tile fill never brightens), so purple and mint travel round
//     the letter and the tile border and trade places every 9 s;
//   - the SPARK (36 px and up): the cursor's white-hot core, masked to the
//     strokes, runs the outline (src/logoIdleMath.ts sampleOutline, baked
//     once from MARK_PARTS) while a window onto a full-strength bloom copy
//     travels with it, so the bloom swells where it passes; 3 s every 27 s.
// The base mark (this file's SVG, with the cursor light and the bevel) sits
// under them at 1 - m, the idle group at m, both plus-lighter in the face:
// m = idleMix of the glint's own writes (1 far, 0 with the pointer on the
// logo), so the logo eases back to the shipped lit look under the cursor.
// Still (the base alone, as before) under reduced motion, with hardware
// acceleration off, in High Contrast; held in place while scrolling, away,
// user-idle or hidden.
// ---------------------------------------------------------------------------

import { useEffect, useId, useLayoutEffect, useRef, type CSSProperties, type RefObject } from "react";
import {
  BEVEL,
  KEY_LIGHT,
  MARK_FULL,
  MARK_SMALL,
  markStrokeUnits,
  MARK_VIEWBOX,
  NEON_STOPS,
  TILE,
  TILE_FILL,
  bevelSurfaceScale,
} from "./brand/auraMark";
import { registerLogoIdle, setLogoMix } from "./logoIdle";
import { SPARK_MIN_SIZE, idleMix, tideCopies } from "./logoIdleMath";

interface Props {
  /** Logical px of the square box. */
  size: number;
  tier?: "lit" | "bevel";
  className?: string;
  /** Accessible name; without one the logo is decorative (aria-hidden). */
  title?: string;
  /** A slow bloom swell (unused since the splash's prism sweep). */
  breathe?: boolean;
  /** The idle motion (tide, spark); default on. False for the boot splash,
   *  which must match the static index.html mark. */
  idle?: boolean;
}

/** Below this the SMALL variant draws; the tile starts at TILE_MIN. */
const FULL_MIN = 36;
const TILE_MIN = 40;
/** The bare mark's bloom fades to nothing over this many screen px at each
 *  box edge (the leg feet sit 130 viewBox units from the bottom, well inside
 *  the blur's reach), so the glow stays in the box without a square cut. Wider
 *  than the lean, on a smoothstep ramp, or a leaning glow reads as cut. */
const BLOOM_FADE_PX = 4;
/** Smoothstep stops for the fade ramp (offset within the ramp, opacity). */
const FADE_RAMP = [0, 0.25, 0.5, 0.75, 1].map((t) => [t, t * t * (3 - 2 * t)] as const);
/** How far the bloom leans toward the pointer, in screen px. */
const LEAN_PX = 2.5;

/** The stroke mask the pointer highlight is clipped to: the same paths (and
 *  the tile border), white on transparent, as a data URL. A handful of keys
 *  at most (variant x rounded stroke x tile), capped anyway. */
const MASKS = new Map<string, string>();
const MASK_CAP = 16;
function strokeMask(small: boolean, sw: number, tile: boolean): string {
  const key = `${small ? "s" : "f"}:${sw.toFixed(1)}:${tile ? 1 : 0}`;
  let url = MASKS.get(key);
  if (url) return url;
  const paths = (small ? MARK_SMALL : MARK_FULL).map((d) => `<path d="${d}"/>`).join("");
  const { x, y, w, h, r } = TILE.rect;
  const border = tile
    ? `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" stroke-width="${TILE.border}"/>`
    : "";
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${MARK_VIEWBOX}">` +
    `<g fill="none" stroke="#fff" stroke-width="${(sw * 1.25).toFixed(1)}" ` +
    `stroke-linecap="round" stroke-linejoin="miter" stroke-miterlimit="8">${paths}${border}</g></svg>`;
  url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  if (MASKS.size >= MASK_CAP) MASKS.delete(MASKS.keys().next().value as string);
  MASKS.set(key, url);
  return url;
}

/** One observer on the glint's own writes (--gx / --gy / --lg-glint-a and
 *  data-glint-lit on the root), never a loop of its own: a resting pointer
 *  runs nothing. It moves the bevel's point lights from the fixed key toward
 *  the pointer (bevel tier) and hands the idle motion over to the cursor
 *  light (setLogoMix). Skips a write that changes nothing. */
function useLogoLight(
  bevel: boolean,
  idle: boolean,
  size: number,
  root: RefObject<HTMLSpanElement | null>,
  lights: RefObject<(SVGFEPointLightElement | null)[]>,
) {
  useEffect(() => {
    const el = root.current;
    if ((!bevel && !idle) || !el) return;
    const k = BEVEL.key;
    const u = 1024 / size;
    const fall = Math.max(BEVEL.fallMinPx, size * BEVEL.fallK);
    let last = `${k.x},${k.y},${k.z}`;
    let lastM = -1;
    const apply = () => {
      let lx: number = k.x, ly: number = k.y, lz: number = k.z;
      let m = 1;
      const a = Number.parseFloat(el.style.getPropertyValue("--lg-glint-a"));
      const gx = Number.parseFloat(el.style.getPropertyValue("--gx"));
      const gy = Number.parseFloat(el.style.getPropertyValue("--gy"));
      if (
        el.hasAttribute("data-glint-lit") && a > 0 && Number.isFinite(gx) && Number.isFinite(gy)
        && document.documentElement.getAttribute("data-reduced-motion") !== "true"
      ) {
        m = idleMix(a, gx, gy, size);
        if (bevel) {
          // The pointer's distance to the box (px): the light leaves the key
          // only as the pointer comes within `fall` of the logo, so a logo the
          // reach lights from far off keeps its resting look.
          const dx = gx < 0 ? -gx : gx > size ? gx - size : 0;
          const dy = gy < 0 ? -gy : gy > size ? gy - size : 0;
          const t = Math.min(1, a) * Math.max(0, 1 - Math.hypot(dx, dy) / fall);
          // Where the light goes: toward the pointer from the centre, at most
          // BEVEL.pointerReach units out, so a pointer beside the logo lights
          // the facing side without dropping the far side into the dark.
          let vx = gx * u - 512, vy = gy * u - 512;
          const len = Math.hypot(vx, vy);
          if (len > BEVEL.pointerReach) { vx *= BEVEL.pointerReach / len; vy *= BEVEL.pointerReach / len; }
          lx = k.x + t * (512 + vx - k.x);
          ly = k.y + t * (512 + vy - k.y);
          lz = k.z + t * (BEVEL.pointerZ - k.z);
        }
      }
      if (idle) {
        const mq = Math.round(m * 1000) / 1000;
        if (mq !== lastM) { lastM = mq; setLogoMix(el, mq); }
      }
      if (!bevel) return;
      const next = `${Math.round(lx)},${Math.round(ly)},${Math.round(lz)}`;
      if (next === last) return;
      last = next;
      const [sx, sy, sz] = next.split(",");
      for (const l of lights.current ?? []) {
        if (!l) continue;
        l.setAttribute("x", sx);
        l.setAttribute("y", sy);
        l.setAttribute("z", sz);
      }
    };
    const mo = new MutationObserver(apply);
    mo.observe(el, { attributes: true, attributeFilter: ["style", "data-glint-lit"] });
    apply();
    return () => mo.disconnect();
  }, [bevel, idle, size, root, lights]);
}

interface LayerProps {
  /** Id prefix (per instance and per copy). */
  p: string;
  size: number;
  small: boolean;
  tile: boolean;
  bevel: boolean;
  /** The base mark: the one the cursor light leans and swells (CSS classes)
   *  and whose bevel lights move. The idle copies are static rasters. */
  base?: boolean;
  /** The neon gradient's rotation about the centre, degrees (tide copies). */
  angle?: number;
  /** "all": tile, bloom, strokes, key light. "bloom": the bloom alone, at
   *  full strength (the spark's window). */
  part?: "all" | "bloom";
  lightRefs?: RefObject<(SVGFEPointLightElement | null)[]>;
  className?: string;
}

/** One SVG copy of the mark. The base is exactly the mark as it shipped. */
function MarkLayer({ p, size, small, tile, bevel, base, angle, part = "all", lightRefs, className }: LayerProps) {
  const paths = small ? MARK_SMALL : MARK_FULL;
  const sw = markStrokeUnits(small ? "small" : "full", size);
  const unitsPerPx = 1024 / size;
  const neon = `${p}-neon`;
  const key = `${p}-key`;
  const bloom = `${p}-bloom`;
  const clip = `${p}-clip`;
  const fade = `${p}-fade`;
  const bev = `${p}-bevel`;
  const fadeAt = Math.min(0.25, (BLOOM_FADE_PX * unitsPerPx) / 1024);
  const fadeStops = [
    ...FADE_RAMP.map(([t, o]) => [t * fadeAt, o] as const),
    ...FADE_RAMP.map(([t, o]) => [1 - t * fadeAt, o] as const).reverse(),
  ].map(([at, o], i) => <stop key={i} offset={+at.toFixed(4)} stopColor="#fff" stopOpacity={+o.toFixed(3)} />);
  const { x, y, w, h, r } = TILE.rect;
  const all = part === "all";
  const bevelOn = bevel && all;
  const ss = bevelSurfaceScale(size);
  const K = BEVEL.key;
  const pathEls = paths.map((d, i) => <path key={i} d={d} />);
  return (
    <svg viewBox={MARK_VIEWBOX} width={size} height={size} aria-hidden focusable="false" className={className}>
      <defs>
        <linearGradient id={neon} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="1024" y2="0"
                        gradientTransform={angle ? `rotate(${+angle.toFixed(3)} 512 512)` : undefined}>
          {NEON_STOPS.map((s) => <stop key={s.at} offset={s.at} stopColor={s.color} />)}
        </linearGradient>
        {all && (
          <radialGradient id={key} gradientUnits="userSpaceOnUse" cx={KEY_LIGHT.cx} cy={KEY_LIGHT.cy} r={KEY_LIGHT.r}>
            <stop offset="0" stopColor="#ffffff" stopOpacity="0.7" />
            <stop offset="0.55" stopColor="#ffffff" stopOpacity="0.18" />
            <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
          </radialGradient>
        )}
        <filter id={bloom} filterUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
          <feGaussianBlur stdDeviation={sw * 2.6} />
        </filter>
        {bevelOn && (
          <filter id={bev} filterUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024"
                  colorInterpolationFilters="sRGB">
            <feGaussianBlur in="SourceAlpha" stdDeviation={+(sw * BEVEL.blur).toFixed(2)} result="h" />
            <feDiffuseLighting in="h" surfaceScale={ss} diffuseConstant={BEVEL.diffuseConstant}
                               lightingColor="#ffffff" result="d">
              <fePointLight ref={lightRefs ? (n) => { lightRefs.current[0] = n; } : undefined} x={K.x} y={K.y} z={K.z} />
            </feDiffuseLighting>
            <feSpecularLighting in="h" surfaceScale={ss} specularConstant={BEVEL.specularConstant}
                                specularExponent={BEVEL.specularExponent} lightingColor="#ffffff" result="s">
              <fePointLight ref={lightRefs ? (n) => { lightRefs.current[1] = n; } : undefined} x={K.x} y={K.y} z={K.z} />
            </feSpecularLighting>
            <feComposite in="SourceGraphic" in2="d" operator="arithmetic"
                         k1={BEVEL.shadeK} k2={BEVEL.shadeBase} k3={0} k4={0} result="sh" />
            <feComposite in="s" in2="SourceAlpha" operator="in" result="si" />
            <feComposite in="sh" in2="si" operator="arithmetic"
                         k1={BEVEL.tintK} k2={1} k3={BEVEL.whiteK} k4={0} />
          </filter>
        )}
        {!tile && (
          <>
            <linearGradient id={`${fade}-h`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="1024" y2="0">
              {fadeStops}
            </linearGradient>
            <linearGradient id={`${fade}-v`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="1024">
              {fadeStops}
            </linearGradient>
            <mask id={`${fade}-hm`} maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
              <rect width="1024" height="1024" fill={`url(#${fade}-h)`} />
            </mask>
            <mask id={fade} maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
              <rect width="1024" height="1024" fill={`url(#${fade}-v)`} mask={`url(#${fade}-hm)`} />
            </mask>
          </>
        )}
        {tile && (
          <clipPath id={clip}>
            <rect x={x - TILE.border / 2} y={y - TILE.border / 2}
                  width={w + TILE.border} height={h + TILE.border} rx={r + TILE.border / 2} />
          </clipPath>
        )}
      </defs>
      {all && tile && (bevel
        ? <rect x={x} y={y} width={w} height={h} rx={r} fill={TILE_FILL} />
        : <rect x={x} y={y} width={w} height={h} rx={r}
                fill={TILE_FILL} stroke={`url(#${neon})`} strokeWidth={TILE.border} />)}
      <g fill="none" strokeLinecap="round" strokeLinejoin="miter" strokeMiterlimit={8}>
        <g clipPath={tile ? `url(#${clip})` : undefined} mask={tile ? undefined : `url(#${fade})`}>
          {/* The lean moves the copy INSIDE the filtered group, so the
              filter region stays on the box while the glow follows. Only
              the base leans (an idle copy is a static raster). */}
          <g className={base ? "aura-logo-bloom-glow" : undefined} filter={`url(#${bloom})`}
             stroke={`url(#${neon})`} strokeWidth={sw * 3}
             opacity={base ? undefined : all ? 0.5 : 1}>
            <g className={base ? "aura-logo-bloom" : undefined}>
              {pathEls}
              {tile && <rect x={x} y={y} width={w} height={h} rx={r} strokeWidth={TILE.border} />}
            </g>
          </g>
        </g>
        {all && (
          <>
            <g filter={bevelOn ? `url(#${bev})` : undefined} stroke={`url(#${neon})`} strokeWidth={sw}>
              {pathEls}
              {bevelOn && tile && <rect x={x} y={y} width={w} height={h} rx={r} strokeWidth={TILE.border} />}
            </g>
            <g stroke={`url(#${key})`} strokeWidth={sw * 0.5}>{pathEls}</g>
          </>
        )}
      </g>
    </svg>
  );
}

/** Registers the idle layers with the shared clock (before the first paint,
 *  so the first frame already shows the shared phase). */
function useLogoIdle(on: boolean, spark: boolean, copies: number, root: RefObject<HTMLSpanElement | null>) {
  useLayoutEffect(() => {
    const el = root.current;
    if (!on || !el) return;
    const q = <T extends Element = HTMLElement>(sel: string) => [...el.querySelectorAll<T>(sel)] as T[];
    const base = el.querySelector<HTMLElement>(".aura-logo-base");
    const idle = el.querySelector<HTMLElement>(".aura-logo-idle");
    if (!base || !idle) return;
    return registerLogoIdle({
      root: el,
      base,
      idle,
      copies: q(".aura-logo-tide"),
      spark: spark
        ? {
            move: [q('[data-spark="main"]:not(.aura-logo-spark-inner)'), q('[data-spark="leg"]:not(.aura-logo-spark-inner)')],
            inv: [q('.aura-logo-spark-inner[data-spark="main"]'), q('.aura-logo-spark-inner[data-spark="leg"]')],
            grads: q<SVGLinearGradientElement>('.aura-logo-spark-inner linearGradient[id$="-neon"]'),
          }
        : null,
    });
  }, [on, spark, copies, root]);
}

export default function AuraLogo({ size, tier = "lit", className, title, breathe, idle = true }: Props) {
  const raw = useId();
  const p = `al${raw.replace(/[^A-Za-z0-9_-]/g, "")}`;
  const small = size < FULL_MIN;
  const tile = size >= TILE_MIN;
  const sw = markStrokeUnits(small ? "small" : "full", size);
  const unitsPerPx = 1024 / size;
  const bevel = tier === "bevel";
  const rootRef = useRef<HTMLSpanElement>(null);
  const lightRefs = useRef<(SVGFEPointLightElement | null)[]>([]);
  const copies = idle ? tideCopies(size) : 0;
  const spark = idle && size >= SPARK_MIN_SIZE;
  useLogoLight(bevel, idle, size, rootRef, lightRefs);
  useLogoIdle(idle, spark, copies, rootRef);

  const style = {
    width: size,
    height: size,
    "--logo-lean": `${(LEAN_PX * unitsPerPx).toFixed(1)}px`,
    "--logo-hot-r": `${Math.max(9, size * 0.5).toFixed(1)}px`,
    "--logo-warm-r": `${Math.max(28, size * 2).toFixed(1)}px`,
    "--logo-mask": strokeMask(small, sw, tile),
    ...(spark ? { "--logo-spark-r": `${Math.max(5, size * 0.2).toFixed(1)}px` } : null),
  } as CSSProperties;

  const layer = { size, small, tile, bevel };
  const baseMark = (
    <MarkLayer p={p} {...layer} base lightRefs={lightRefs} className={idle ? "aura-logo-base" : undefined} />
  );

  return (
    <span
      ref={rootRef}
      className={`aura-logo${breathe ? " aura-logo-breathe" : ""} ${className ?? ""}`}
      data-glass-light="logo"
      data-logo-tier={tier}
      data-logo-variant={small ? "small" : "full"}
      style={style}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      {idle ? (
        <span className="aura-logo-face" aria-hidden>
          {baseMark}
          <span className="aura-logo-idle">
            {Array.from({ length: copies }, (_, k) => (
              <MarkLayer key={k} p={`${p}-t${k}`} {...layer} angle={(360 / copies) * k} className="aura-logo-tide" />
            ))}
            {spark && (
              <>
                {(["main", "leg"] as const).map((part) => (
                  <span key={part} className="aura-logo-spark-win" data-spark={part}>
                    <span className="aura-logo-spark-inner" data-spark={part}>
                      <MarkLayer p={`${p}-s${part}`} {...layer} part="bloom" />
                    </span>
                  </span>
                ))}
                <span className="aura-logo-spark-core">
                  <span className="aura-logo-spark-dot" data-spark="main" />
                  <span className="aura-logo-spark-dot" data-spark="leg" />
                </span>
              </>
            )}
          </span>
        </span>
      ) : baseMark}
      <span className="aura-logo-hot" aria-hidden />
    </span>
  );
}
