// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ToggleSwitch } from "./settingsControls";
import {
  LIST_IMPORT_LIST_LABEL,
  LIST_IMPORT_SERVICE_LABEL,
  type ListImportChoice,
  type ListImportOffer,
} from "./listImport";

// ---------------------------------------------------------------------------
// ListImportDialog - "Import from AniList?" / "Import from Simkl?" with each
// list as its own switch row (Watching to Library, Planning / Plan to Watch
// to Queue). Both on by default; a list with no new titles is off and
// disabled; Import is disabled while nothing is picked.
//
// The same card, classes and key handling as ConfirmDialog.tsx (so it looks
// identical in Matte and Clear): an .aura-float-glass card over a SIBLING dim
// + blur, portalled to document.body (ContextMenuHost renders inline at
// z-[200] inside the app shell). Escape cancels in a window CAPTURE listener
// with stopPropagation, Tab is trapped inside the card, focus starts on
// Import and returns to where it was when the dialog closes.
// ---------------------------------------------------------------------------

function titlesText(n: number): string {
  return `${n} ${n === 1 ? "title" : "titles"}`;
}

export default function ListImportDialog({
  offer, onAnswer, returnFocus,
}: {
  offer: ListImportOffer;
  onAnswer: (choice: ListImportChoice | null) => void;
  /** Where focus goes when the dialog closes. */
  returnFocus?: React.RefObject<HTMLElement | null>;
}) {
  const name = LIST_IMPORT_SERVICE_LABEL[offer.service];
  const lists = LIST_IMPORT_LIST_LABEL[offer.service];
  const [library, setLibrary] = useState(offer.library > 0);
  const [queue, setQueue] = useState(offer.queueAlone > 0);
  // With the Library list off, Planning entries held back for their Watching
  // title are queued too, so the Queue count follows the Library switch.
  const queueCount = library && offer.library > 0 ? offer.queue : offer.queueAlone;
  const cardRef = useRef<HTMLDivElement>(null);
  const importRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const answered = useRef(false);
  const nothing = !(library && offer.library > 0) && !(queue && queueCount > 0);

  const answer = (choice: ListImportChoice | null) => {
    if (answered.current) return;
    answered.current = true;
    onAnswer(choice);
  };
  const answerRef = useRef(answer);
  answerRef.current = answer;

  // Focus once per opening, and give it back on close: to `returnFocus`
  // (the row's Import button) when given and still in the page, else to
  // whatever had focus when the dialog opened.
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null;
    (importRef.current && !importRef.current.disabled ? importRef.current : cancelRef.current)?.focus();
    return () => {
      const back = returnFocus?.current;
      if (back && back.isConnected) back.focus();
      else if (prev && prev.isConnected) prev.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // stopPropagation: App's Escape ladder (a window bubble listener) would
      // otherwise also close the page under the dialog.
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        answerRef.current(null);
      } else if (e.key === "Tab") {
        // Keep focus inside the card: the page behind an aria-modal card is
        // not reachable.
        e.preventDefault();
        e.stopPropagation();
        const card = cardRef.current;
        if (!card) return;
        const items = [...card.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        if (items.length === 0) return;
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = at < 0
          ? 0
          : (at + (e.shiftKey ? -1 : 1) + items.length) % items.length;
        items[next].focus();
      } else if (e.key === "Enter" || e.key === " ") {
        // The focused button acts on its own (its native click); the page's
        // own key bindings must not see the key too.
        e.stopPropagation();
      }
    };
    // Capture phase: the player overlay and other surfaces bind their own
    // window-level key handlers, and a modal question must win over them.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const notes: string[] = [];
  if (offer.unmatched > 0) {
    notes.push(
      `${titlesText(offer.unmatched)} ${offer.unmatched === 1 ? "has" : "have"} no match in Aura and `
        + `${offer.unmatched === 1 ? "is" : "are"} skipped.`,
    );
  }
  if (library) {
    notes.push("Library additions are saved to your Stremio account, so other Stremio apps show them too.");
  }

  const row = (
    key: "library" | "queue",
    from: string,
    to: string,
    count: number,
    value: boolean,
    setValue: (v: boolean) => void,
  ) => {
    const disabled = count === 0;
    const on = value && !disabled;
    return (
      <button
        key={key}
        type="button"
        role="switch"
        aria-checked={on}
        disabled={disabled}
        onClick={() => { if (!disabled) setValue(!value); }}
        className={`aura-content-row w-full flex items-center justify-between gap-4 px-3 py-2.5 text-left
                    disabled:cursor-default ${disabled ? "opacity-50" : ""}`}
      >
        <span className="min-w-0 flex flex-col">
          <span className="aura-glass-choice-label text-[13px] font-medium text-white/85">
            {from}<span className="text-white/55"> to </span>{to}
          </span>
          <span className="text-[12px] text-white/55 mt-0.5">
            {disabled ? "Nothing new" : (
              <><span className="font-mono tabular-nums text-white/80">{count}</span> new {count === 1 ? "title" : "titles"}</>
            )}
          </span>
        </span>
        <ToggleSwitch decorative size="sm" value={on} />
      </button>
    );
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center"
      onClick={() => answer(null)}
    >
      {/* The dim + blur is a SIBLING layer, not the wrapper: a backdrop-filter
          (or a fading opacity) on an ancestor would blind the card's own glass. */}
      <div aria-hidden className="aura-modal-backdrop-in absolute inset-0 bg-black/60 backdrop-blur-sm" />
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Import from ${name}`}
        className="aura-modal-card-in aura-float-glass relative rounded-3xl px-7 py-6 w-full max-w-[430px] mx-4
                   flex flex-col gap-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-col gap-2">
          <h2 className="text-white text-lg font-semibold tracking-tight">Import from {name}?</h2>
          <p className="text-white/70 text-sm leading-relaxed">Pick the lists to import.</p>
        </div>

        <div className="aura-content-group" role="group" aria-label="Lists to import">
          {row("library", lists.library, "Library", offer.library, library, setLibrary)}
          {row("queue", lists.queue, "Queue", queueCount, queue, setQueue)}
        </div>

        {notes.length > 0 && (
          <ul className="flex flex-col gap-1.5 -mt-1">
            {notes.map((p, i) => (
              <li key={i} className="flex gap-2.5 text-white/70 text-[12.5px] leading-relaxed">
                <span aria-hidden className="mt-[0.6em] h-1 w-1 shrink-0 rounded-full bg-white/50" />
                <span>{p}</span>
              </li>
            ))}
          </ul>
        )}

        <div className="flex items-center justify-end gap-2.5">
          <button
            ref={cancelRef}
            type="button"
            onClick={() => answer(null)}
            className="aura-glass-flat aura-glass-press px-4 py-1.5 rounded-full text-xs font-medium
                       text-white/70 hover:text-white"
          >
            Cancel
          </button>
          <button
            ref={importRef}
            type="button"
            disabled={nothing}
            onClick={() => answer({ library: library && offer.library > 0, queue: queue && queueCount > 0 })}
            className={`aura-glass-flat aura-glass-press is-cta text-ln-accent-ink px-4 py-1.5 rounded-full
                        text-xs font-semibold disabled:cursor-not-allowed ${nothing ? "opacity-50" : ""}`}
          >
            Import
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
