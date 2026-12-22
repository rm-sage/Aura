// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// nativeTitleTip.ts: every native `title` in the app, drawn as the glass tip
// (Tooltip.tsx) instead of the OS tooltip.
//
// Idle cost is ONE delegated `pointerover` listener. The timer, the two
// observers (on the ONE hovered element) and the dismiss listeners live only
// while a titled element is under the pointer.
//
// While hovered the title is BLANKED, not removed. An empty title is the HTML
// way to say "no tooltip here": a missing one would let the OS show a titled
// ancestor's instead, and removing a missing attribute queues no mutation
// record, so React dropping the title mid-hover would go unseen.
//
// A press, a key or a window blur hides the tip until the pointer leaves; a
// wheel, scroll or resize only until it next moves. Either way the title comes
// back only when the pointer leaves: put back under a resting pointer, it
// would bring up the OS tooltip on the next move.

import { computePos, TIP_CLASS, TIP_WRAP_CLASS } from "./Tooltip";

/** Many titles sit on truncated rows: instant tips would flicker on a sweep. */
const SHOW_DELAY_MS = 400;
/** A side longer than this is aimed at by the pointer, not by its middle: the
 *  centre of a full-width row or a video tile can be far from the cursor. */
const AIM_MAX_W = 280;
const AIM_MAX_H = 72;
const AIM_BAND = 20;
/** Such a tip lies on the element's own content (a Live TV tile's video), so
 *  it does not stay for as long as the pointer rests there. */
const AIMED_HIDE_MS = 8000;

/** Tooltip.tsx marks its trigger, with the value "open" while its tip is up. */
const TRIGGER = "[data-aura-tip]";
const OPEN_TRIGGER = '[data-aura-tip="open"]';

interface Held {
  el: HTMLElement;
  /** What the app last set as the title; null once it took the title away. */
  text: string | null;
  /** The element's aria-label is our stand-in for a name only the title gave. */
  labelled: boolean;
  /** No tip until the pointer leaves (a press, a key, a blur, its time is up). */
  dismissed: boolean;
  /** No tip until the pointer really moves (a wheel, a scroll, a resize). */
  scrolled: boolean;
  /** The pointer is over a Tooltip trigger inside the element. */
  covered: boolean;
  /** Seen on screen once, so "not intersecting" now means gone. */
  seen: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  tip: HTMLElement | null;
}

/** The element whose title a native tooltip would show. An empty title stops
 *  the walk as it does natively (PartyAvatar.tsx relies on it), except the one
 *  blanked here. */
function titledFrom(target: EventTarget | null, held: HTMLElement | null): HTMLElement | null {
  if (!(target instanceof Element) || target instanceof HTMLIFrameElement) return null;
  let el = target.closest("[title]");
  // A title attribute on an SVG element makes no native tooltip.
  while (el && !(el instanceof HTMLElement)) el = el.parentElement?.closest("[title]") ?? null;
  if (!el || el === held) return el;
  return el.getAttribute("title")?.trim() ? el : null;
}

/** Whether the element's content gives it an accessible name. */
function speaks(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) return !!node.nodeValue?.trim();
  if (!(node instanceof Element) || node.getAttribute("aria-hidden") === "true") return false;
  if (node.getAttribute("aria-label") || node.getAttribute("alt")) return true;
  return Array.from(node.childNodes).some(speaks);
}

/** Whether the title is the element's only accessible name. */
function namedByTitle(el: HTMLElement): boolean {
  if (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") || el.getAttribute("alt")) return false;
  if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
    return !el.labels?.length;
  }
  return !Array.from(el.childNodes).some(speaks);
}

/** The rect the tip hangs off: the element, or on a long side the spot under
 *  the pointer (also when it has no box of its own). */
function aimRect(el: HTMLElement, px: number, py: number): DOMRect {
  const r = el.getBoundingClientRect();
  const side = (start: number, size: number, max: number, p: number): [number, number] =>
    size > 0 && size <= max ? [start, size] : [p - AIM_BAND / 2, AIM_BAND];
  const [x, w] = side(r.left, r.width, AIM_MAX_W, px);
  const [y, h] = side(r.top, r.height, AIM_MAX_H, py);
  return new DOMRect(x, y, w, h);
}

/** Take in what the app wrote on the held element since the last look. */
function absorb(h: Held, records: MutationRecord[]): void {
  if (records.some((r) => r.attributeName === "aria-label")) h.labelled = false;
  if (records.some((r) => r.attributeName === "title")) {
    const title = h.el.getAttribute("title");
    h.text = title?.trim() ? title : null;
  }
}

export function installNativeTitleTip(): () => void {
  if (typeof document === "undefined") return () => {};
  const root = document.documentElement;
  let held: Held | null = null;
  let listeners: AbortController | null = null;
  let px = 0;
  let py = 0;

  const place = (h: Held) => {
    if (!h.tip) return;
    h.tip.textContent = h.text;
    const size = h.tip.getBoundingClientRect();
    const { left, top } = computePos("top", aimRect(h.el, px, py), size.width, size.height);
    h.tip.style.left = `${left}px`;
    h.tip.style.top = `${top}px`;
  };

  const show = (h: Held) => {
    h.timer = undefined;
    if (!h.el.matches(":hover")) { release(); return; }
    // The element's own Tooltip is up: never two tips.
    if (h.el.closest(OPEN_TRIGGER) || h.el.querySelector(OPEN_TRIGGER)) return;
    const tip = document.createElement("span");
    tip.setAttribute("role", "tooltip");
    tip.className = `${TIP_CLASS} ${TIP_WRAP_CLASS} whitespace-pre-line`;
    tip.style.color = "var(--text-primary)";
    tip.style.opacity = "0";
    document.body.appendChild(tip);
    h.tip = tip;
    // The measuring read inside also gives the fade its starting frame.
    place(h);
    tip.style.opacity = "1";
    if (h.el.offsetWidth > AIM_MAX_W || h.el.offsetHeight > AIM_MAX_H) h.timer = setTimeout(dismiss, AIMED_HIDE_MS);
  };

  const hide = (h: Held) => {
    if (h.timer !== undefined) { clearTimeout(h.timer); h.timer = undefined; }
    h.tip?.remove();
    h.tip = null;
  };

  /** Blank the title, and stand in for a name that came only from it. */
  const cover = (h: Held) => {
    if (h.text === null) return;
    h.el.setAttribute("title", "");
    if (h.labelled || namedByTitle(h.el)) {
      h.el.setAttribute("aria-label", h.text);
      h.labelled = true;
    }
    // Our own writes are not the app's.
    mo.takeRecords();
  };

  const mo = new MutationObserver((records) => {
    const h = held;
    if (!h) return;
    absorb(h, records);
    if (h.text === null) {
      release();
      // The pointer is still here: a titled ancestor is next in line.
      point(h.el, h.dismissed);
      return;
    }
    cover(h);
    place(h);
  });

  // Gone from the page (removed, hidden or scrolled out) under a still pointer.
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!held || e.target !== held.el) continue;
      if (e.isIntersecting) held.seen = true;
      else if (held.seen) release();
    }
  });

  const dismiss = () => {
    if (!held) return;
    held.dismissed = true;
    hide(held);
  };
  const rest = () => {
    if (!held) return;
    held.scrolled = true;
    hide(held);
  };
  const onScroll = (e: Event) => {
    if (held && e.target instanceof Node && e.target.contains(held.el)) rest();
  };
  const arm = (h: Held) => {
    if (h.dismissed || h.scrolled || h.covered) hide(h);
    else if (!h.tip && h.timer === undefined) h.timer = setTimeout(() => show(h), SHOW_DELAY_MS);
  };
  const onMove = (e: PointerEvent) => {
    // Chromium also sends a move without one when content slides underneath.
    const moved = e.clientX !== px || e.clientY !== py;
    px = e.clientX;
    py = e.clientY;
    if (moved && held?.scrolled) { held.scrolled = false; arm(held); }
  };
  const onVisibility = () => { if (document.hidden) release(); };

  const hold = (el: HTMLElement, dismissed: boolean) => {
    const h: Held = {
      el, text: el.getAttribute("title"), labelled: false,
      dismissed, scrolled: false, covered: false, seen: false, timer: undefined, tip: null,
    };
    cover(h);
    held = h;
    mo.observe(el, { attributes: true, attributeFilter: ["title", "aria-label"] });
    io.observe(el);
    listeners = new AbortController();
    const signal = listeners.signal;
    const early = { capture: true, passive: true, signal };
    window.addEventListener("pointermove", onMove, early);
    window.addEventListener("pointerdown", dismiss, early);
    window.addEventListener("wheel", rest, early);
    window.addEventListener("scroll", onScroll, early);
    window.addEventListener("keydown", dismiss, early);
    window.addEventListener("resize", rest, { signal });
    // Never in capture: that would also hear every blur and leave inside.
    window.addEventListener("blur", dismiss, { signal });
    root.addEventListener("pointerleave", release, { signal });
    document.addEventListener("visibilitychange", onVisibility, { signal });
  };

  /** Let go of the held element and give back what the app last set. */
  const release = () => {
    const h = held;
    if (!h) return;
    held = null;
    hide(h);
    listeners?.abort();
    listeners = null;
    // A write not delivered yet is newer than ours.
    absorb(h, mo.takeRecords());
    mo.disconnect();
    io.disconnect();
    if (h.labelled) h.el.removeAttribute("aria-label");
    if (h.text !== null) h.el.setAttribute("title", h.text);
  };

  const point = (target: EventTarget | null, pressed: boolean) => {
    const el = titledFrom(target, held?.el ?? null);
    if (!held || el !== held.el) {
      release();
      if (el) hold(el, pressed);
    }
    const h = held as Held | null;
    if (!h || !(target instanceof Element)) return;
    const trigger = target.closest(TRIGGER);
    h.covered = !!trigger && h.el.contains(trigger);
    arm(h);
  };

  // Pointer events, not mouse events: a disabled button gets only the former,
  // and its title is often the reason it is disabled.
  const onOver = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    px = e.clientX;
    py = e.clientY;
    point(e.target, e.buttons !== 0);
  };
  const over = { capture: true, passive: true };
  document.addEventListener("pointerover", onOver, over);

  return () => {
    document.removeEventListener("pointerover", onOver, over);
    release();
  };
}
