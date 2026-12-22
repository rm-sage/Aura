// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// GlassSelect: the ONE dropdown (select-only combobox) in the app, in place of
// the native <select>, whose open list is an OS popup that follows neither
// material. SeasonSelect (episode panels) keeps its own two-part labels.
//
// Trigger: `.aura-glass-flat.aura-glass-select` (the chevron rides --lg-deco);
// the caller's `className` gives the size, radius and type. Focus NEVER leaves
// it: the list is pointed at with aria-activedescendant.
//
// List: portalled to <body>, fixed, `.aura-float-glass` (or, `overPlayer`,
// `.aura-glass-player`: over the video there is nothing for a backdrop pass to
// sample), rows `.aura-glass-row` under one shared droplet. It opens down and
// flips up when there is no room. It is mounted only while open and owns every
// listener, so closing drops them all.
//
// Keys, as on a native select: arrows (which also open it), Home / End,
// PageUp / PageDown, typing a label, Enter / Space to pick, Tab to leave,
// Escape to close. While open they are taken in a window CAPTURE listener, so
// neither the player's shortcuts nor the page under the list sees them.
//
// Hosts: the list carries `data-aura-context-menu`, the house exemption that
// outside-press guards honour and Escape owners look for before closing
// themselves. A host whose own Escape listener is in the capture phase MUST
// check it: its listener was registered first, so it runs first.
// ---------------------------------------------------------------------------

import {
  memo, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useListDroplet } from "./glassListDroplet";

/** Between the trigger and the list. */
const GAP = 6;
/** Kept clear at the window's edges (and under the 36 px title bar). */
const EDGE = 8;
const TITLE_BAR_H = 36;
const MAX_H = 352;
/** Widest list, unless the trigger itself is wider. */
const MAX_W = 420;
/** A pause this long starts a new typed prefix (Chromium's own value). */
const TYPE_RESET_MS = 1000;
/** The list's own scroll padding, kept visible past the first and last row. */
const PAD = 6;

export interface GlassSelectOption<T extends string = string> {
  value: T;
  label: string;
}

interface GlassSelectProps<T extends string> {
  /** A value no option carries shows the first option, as a native select did. */
  value: T;
  options: readonly GlassSelectOption<T>[];
  /** Only for a pick that changes the value. */
  onChange: (value: T) => void;
  ariaLabel: string;
  ariaDescribedBy?: string;
  disabled?: boolean;
  /** Over the mpv video: the player material (no backdrop pass). */
  overPlayer?: boolean;
  /** As wide as the widest option, so the width does not change with the pick.
   *  For a trigger that is not stretched to its parent. */
  sizeToOptions?: boolean;
  /** Size, padding, radius and type classes of the trigger. */
  className?: string;
}

interface Typed { text: string; at: number }

/** Named keys a select owns; every other named key (F keys, media keys) and
 *  every Ctrl / Meta chord goes through to the app. */
const NAMED_KEYS = /^(?:Arrow(?:Up|Down|Left|Right)|Home|End|Page(?:Up|Down)|Enter)$/;

function isSelectKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean {
  if (e.ctrlKey || e.metaKey) return false;
  return NAMED_KEYS.test(e.key) || (e.key.length === 1 && !e.altKey);
}

/** The option the typed prefix lands on, or -1. One letter repeated steps
 *  through the options that start with it. */
function findTyped(
  options: readonly GlassSelectOption[], typed: Typed, ch: string, from: number, now: number,
): number {
  typed.text = now - typed.at > TYPE_RESET_MS ? ch : typed.text + ch;
  typed.at = now;
  const q = typed.text.toLocaleLowerCase();
  const repeated = [...q].every((c) => c === q[0]);
  const needle = repeated ? q[0] : q;
  const start = Math.max(0, repeated ? from + 1 : from);
  for (let k = 0; k < options.length; k++) {
    const i = (start + k) % options.length;
    if (options[i].label.toLocaleLowerCase().startsWith(needle)) return i;
  }
  return -1;
}

export default function GlassSelect<T extends string>({
  value, options, onChange, ariaLabel, ariaDescribedBy, disabled = false,
  overPlayer = false, sizeToOptions = false, className = "",
}: GlassSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  // The active row is marked only after a key: under the pointer the row's own
  // hover (Matte) or the droplet (Clear) shows it.
  const [kbdNav, setKbdNav] = useState(false);
  const typed = useRef<Typed>({ text: "", at: -Infinity });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();

  const selected = options.findIndex((o) => o.value === value);
  const shown = open && !disabled && options.length > 0;
  const at = Math.max(0, Math.min(active, options.length - 1));

  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  const openAt = (index: number, byKey: boolean) => {
    setActive(Math.max(0, index));
    setKbdNav(byKey);
    setOpen(true);
  };
  const pick = (index: number) => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
    const o = options[index];
    // A value no option carries (a list still loading) shows the first option.
    // Re-picking what is shown writes nothing, as in a native select, so it
    // cannot replace the saved value.
    if (o && index !== Math.max(0, selected)) onChange(o.value);
  };

  /** Closed only: while open, the list's window listener has every key. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (shown || !isSelectKey(e)) return;
    // The app's shortcuts stood aside for a focused <select>: keep it so (an
    // arrow would seek, Space would pause).
    e.stopPropagation();
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key.startsWith("Page")) return;
    e.preventDefault();
    if (e.repeat || options.length === 0) return;
    if (e.key === "Home") openAt(0, true);
    else if (e.key === "End") openAt(options.length - 1, true);
    else if (e.key === " " || e.key.length > 1) {
      typed.current.at = -Infinity;
      openAt(selected, true);
    } else {
      const i = findTyped(options, typed.current, e.key, selected, e.timeStamp);
      if (i >= 0) openAt(i, true);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={shown}
        aria-controls={shown ? listId : undefined}
        aria-activedescendant={shown ? `${listId}-${at}` : undefined}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        disabled={disabled}
        onClick={() => { if (shown) setOpen(false); else openAt(selected, false); }}
        onKeyDown={onKeyDown}
        // Focus went to something else (Ctrl+F, a click on a field).
        onBlur={(e) => { if (e.relatedTarget) setOpen(false); }}
        className={`aura-glass-flat aura-glass-select text-left cursor-pointer disabled:cursor-not-allowed
                    outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2
                    focus-visible:outline-[color:var(--ln-accent-mark)] ${className}`}
      >
        <span className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)]">
          <span className="truncate min-w-0">{(options[selected] ?? options[0])?.label ?? ""}</span>
          {/* Every label on a line of its own, no height: one text node whose
              width is the widest label's. */}
          {sizeToOptions && (
            <span aria-hidden className="invisible h-0 min-w-0 overflow-hidden whitespace-pre">
              {options.map((o) => o.label).join("\n")}
            </span>
          )}
        </span>
      </button>
      {shown && (
        <GlassSelectList
          id={listId}
          options={options}
          selected={selected}
          active={at}
          kbdNav={kbdNav}
          overPlayer={overPlayer}
          ariaLabel={ariaLabel}
          triggerRef={triggerRef}
          typedRef={typed}
          onActive={(i, byKey) => { setActive(i); setKbdNav(byKey); }}
          onPick={pick}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

interface ListProps {
  id: string;
  options: readonly GlassSelectOption[];
  selected: number;
  active: number;
  kbdNav: boolean;
  overPlayer: boolean;
  ariaLabel: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  typedRef: RefObject<Typed>;
  onActive: (index: number, byKey: boolean) => void;
  onPick: (index: number) => void;
  onClose: () => void;
}

interface Place {
  left: number;
  top: number | null;
  bottom: number | null;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
  scrolls: boolean;
  origin: string;
}

const PLACE_KEYS = ["left", "top", "bottom", "minWidth", "maxWidth", "maxHeight", "scrolls", "origin"] as const;

function rowIndex(target: EventTarget): number {
  const row = target instanceof Element ? target.closest<HTMLElement>("[data-index]") : null;
  return row ? Number(row.dataset.index) : -1;
}

function GlassSelectList(props: ListProps) {
  const { id, options, selected, active, kbdNav, overPlayer, ariaLabel, triggerRef, typedRef } = props;
  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const droplet = useListDroplet();
  const hideDroplet = droplet.hide;
  const [place, setPlace] = useState<Place | null>(null);

  // The listeners below are attached once per opening and read this commit's
  // props through a ref.
  const live = useRef(props);
  useLayoutEffect(() => { live.current = props; });

  // After every commit on purpose: a host that re-renders with new content
  // (search results arriving above) moves the trigger. Set only on a change.
  useLayoutEffect(() => {
    const trigger = triggerRef.current, pop = popRef.current, list = listRef.current;
    if (!trigger || !pop || !list) return;
    const r = trigger.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const natural = list.scrollHeight + pop.offsetHeight - pop.clientHeight;
    const below = vh - EDGE - (r.bottom + GAP);
    const above = r.top - GAP - (TITLE_BAR_H + EDGE);
    const up = below < Math.min(MAX_H, natural) && above > below;
    const maxHeight = Math.max(72, Math.min(MAX_H, Math.floor(up ? above : below)));
    const maxWidth = Math.min(vw - 2 * EDGE, Math.max(MAX_W, Math.round(r.width)));
    const minWidth = Math.min(maxWidth, Math.round(r.width));
    const width = Math.max(minWidth, Math.min(maxWidth, pop.offsetWidth));
    const left = Math.max(EDGE, Math.min(Math.round(r.left), vw - EDGE - width));
    const next: Place = {
      left, minWidth, maxWidth, maxHeight,
      top: up ? null : Math.round(r.bottom + GAP),
      bottom: up ? Math.round(vh - r.top + GAP) : null,
      scrolls: natural > maxHeight,
      origin: `${Math.round(r.left + r.width / 2 - left)}px ${up ? "100%" : "0%"}`,
    };
    setPlace((p) => (p && PLACE_KEYS.every((k) => p[k] === next[k]) ? p : next));
  });

  // Opens with the selected row in the middle of the list (once placed: before
  // that the list has its full height and cannot scroll).
  const placed = place !== null;
  useLayoutEffect(() => {
    const list = listRef.current, row = list?.children[live.current.active + 1] as HTMLElement | undefined;
    if (!placed || !list || !row) return;
    list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
  }, [placed]);

  // A key move keeps the row in view through the list's own scrollTop:
  // scrollIntoView could scroll the page as well.
  useLayoutEffect(() => {
    const list = listRef.current, row = list?.children[active + 1] as HTMLElement | undefined;
    if (!kbdNav || !list || !row) return;
    const top = row.offsetTop - PAD, bottom = row.offsetTop + row.offsetHeight + PAD;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [active, kbdNav]);

  useEffect(() => {
    const close = () => live.current.onClose();
    const start = triggerRef.current?.getBoundingClientRect();

    const onKey = (e: KeyboardEvent) => {
      // Not stopped: focus moves on from the trigger, which kept it.
      if (e.key === "Tab") { close(); return; }
      if (e.key !== "Escape" && !isSelectKey(e)) return;
      e.preventDefault();
      // Immediate: a host's own capture listener that was re-registered after
      // this one must not close the page or the dialog on the same key.
      e.stopImmediatePropagation();
      const { options, active, onActive, onPick } = live.current;
      const last = options.length - 1;
      const go = (i: number) => {
        hideDroplet();
        onActive(Math.max(0, Math.min(last, i)), true);
      };
      const page = () => {
        const list = listRef.current, row = list?.children[1] as HTMLElement | undefined;
        return list && row ? Math.max(1, Math.floor(list.clientHeight / row.offsetHeight) - 1) : 1;
      };
      switch (e.key) {
        case "Escape":
          triggerRef.current?.focus({ preventScroll: true });
          close();
          return;
        case "ArrowDown":
        case "ArrowUp":
          // Alt + arrow toggles a native select.
          if (e.altKey) close();
          else go(active + (e.key === "ArrowDown" ? 1 : -1));
          return;
        case "Home": go(0); return;
        case "End": go(last); return;
        case "PageDown": go(active + page()); return;
        case "PageUp": go(active - page()); return;
        // A held key that opened the list must not pick from it.
        case "Enter": if (!e.repeat) onPick(active); return;
        case "ArrowLeft":
        case "ArrowRight": return;
      }
      const typing = e.timeStamp - typedRef.current.at <= TYPE_RESET_MS;
      if (e.key === " " && (e.repeat || !typing)) {
        if (!e.repeat) onPick(active);
        return;
      }
      const i = findTyped(options, typedRef.current, e.key, active, e.timeStamp);
      if (i >= 0) go(i);
      // A space the typed prefix does not continue with is a pick.
      else if (e.key === " ") onPick(active);
    };

    const inList = (t: EventTarget | null) =>
      t instanceof Element && (!!popRef.current?.contains(t) || !!t.closest("[data-perf-monitor]"));
    const onDown = (e: PointerEvent) => {
      // A press on the trigger is its own click's to toggle.
      if (!inList(e.target) && !triggerRef.current?.contains(e.target as Node)) close();
    };
    const onWheel = (e: WheelEvent) => { if (!inList(e.target)) close(); };
    // Only a scroll that carried the trigger away: scroll anchoring also fires
    // one when content above grows and the trigger stays put.
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node) || !e.target.contains(triggerRef.current)) return;
      const now = triggerRef.current?.getBoundingClientRect();
      if (!start || !now || Math.abs(now.top - start.top) > 1 || Math.abs(now.left - start.left) > 1) close();
    };

    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("wheel", onWheel, { capture: true });
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [triggerRef, typedRef, hideDroplet]);

  // React events bubble through the portal to the host, whose own handlers
  // (AuraSkip's scrim, the player's click layer) must not see them. Stopping
  // here also keeps the native event from window's bubble listeners.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return createPortal(
    <div
      ref={popRef}
      data-aura-context-menu=""
      data-glass-select=""
      // Above every host (the player dialogs, the z 10600 modals), below
      // Tooltip's 10700.
      className={`${overPlayer ? "aura-glass-player" : "aura-float-glass"} aura-glass-pop-in fixed z-[10650]
                  flex flex-col overflow-hidden rounded-2xl select-none`}
      style={{
        left: place?.left ?? 0,
        top: place ? place.top ?? undefined : 0,
        bottom: place?.bottom ?? undefined,
        width: "max-content",
        minWidth: place?.minWidth,
        maxWidth: place?.maxWidth ?? MAX_W,
        maxHeight: place?.maxHeight,
        "--lg-origin": place?.origin,
      } as CSSProperties}
      // The press must not take focus from the trigger.
      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onMouseUp={stop}
      onPointerDown={stop}
      onPointerUp={stop}
      onClick={stop}
      onDoubleClick={stop}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onWheel={(e) => {
        // A list that fits scrolls nothing, and the player would take the
        // wheel as volume. One that scrolls goes on to the wheel smoother.
        const list = listRef.current;
        if (!list || list.scrollHeight <= list.clientHeight) e.stopPropagation();
      }}
    >
      <div
        ref={listRef}
        id={id}
        role="listbox"
        aria-label={ariaLabel}
        tabIndex={-1}
        className="relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-1.5 outline-none"
        style={{
          overscrollBehavior: "contain",
          scrollbarWidth: "thin",
          scrollbarColor: `rgba(255,255,255,${overPlayer ? 0.25 : 0.12}) transparent`,
          // Room for the bar in the list's own width, or it would cut the
          // widest label.
          scrollbarGutter: place?.scrolls ? "stable" : undefined,
        }}
        {...droplet.listProps}
        onPointerMove={(e) => {
          droplet.listProps.onPointerMove(e);
          const i = rowIndex(e.target);
          if (i < 0 || (i === active && !kbdNav)) return;
          // Back to the pointer after a key hid the droplet.
          if (kbdNav) droplet.listProps.onPointerOver(e);
          props.onActive(i, false);
        }}
        onClick={(e) => {
          droplet.hide();
          const i = rowIndex(e.target);
          if (i >= 0) props.onPick(i);
        }}
      >
        <span
          ref={droplet.ref}
          aria-hidden
          className={`aura-glass-hl ${overPlayer ? "aura-player-hl" : "aura-glass-hl-inset"}`}
          style={overPlayer ? { borderRadius: 10 } : undefined}
        />
        {options.map((o, i) => (
          <OptionRow
            key={o.value}
            id={`${id}-${i}`}
            index={i}
            label={o.label}
            selected={i === selected}
            marked={kbdNav && i === active}
            overPlayer={overPlayer}
          />
        ))}
      </div>
    </div>,
    document.body,
  );
}

/** Memoized, with its events handled on the list: a move in a list of hundreds
 *  re-renders two rows. */
const OptionRow = memo(function OptionRow({ id, index, label, selected, marked, overPlayer }: {
  id: string;
  index: number;
  label: string;
  selected: boolean;
  marked: boolean;
  overPlayer: boolean;
}) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      data-index={index}
      // The player's selected row is a rim the cursor light draws (glass-player.css).
      data-glass-light={overPlayer && selected ? "rim" : undefined}
      className={`aura-glass-row relative pl-2.5 pr-8 py-[7px] rounded-[10px] cursor-pointer leading-snug
                  ${overPlayer ? "text-[13.5px]" : "text-[13px]"}
                  ${selected ? "" : overPlayer ? "text-white/90" : "text-white/85"}
                  ${marked ? "is-match outline outline-1 -outline-offset-1 outline-white/30" : ""}`}
    >
      <span className="block truncate">{label}</span>
      {selected && (
        <svg
          width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[color:var(--ln-accent-mark-text)]"
        >
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
      )}
    </div>
  );
});
