// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useId, useRef, useState } from "react";
import ListImportDialog from "./ListImportDialog";
import { simklQuotaSentence } from "./simklBudget";
import { useIdleGatedInterval } from "./useIdleGate";
import {
  LIST_IMPORT_SERVICE_LABEL,
  answerListImport,
  registerListImportHost,
  runListImport,
  useListImport,
  useListImportOffer,
  type ListImportService,
  type ListImportState,
} from "./listImport";

// ---------------------------------------------------------------------------
// ListImportRow - the Settings row "Import from AniList" / "Import from
// Simkl": one action button, its inline result, and (while the run asks) the
// list picker dialog. The job itself (one run per service, the reads, the
// writes, the toasts) is listImport.ts; this starts it, answers its question
// and shows its state.
// ---------------------------------------------------------------------------

const DESCRIPTIONS: Record<ListImportService, string> = {
  anilist:
    "Adds your AniList Watching list to your Library and your Planning list to your Queue; you pick which lists. Titles Aura cannot match are listed, never guessed.",
  simkl:
    "Adds your Simkl Watching list to your Library and your Plan to Watch list to your Queue (shows, anime and movies); you pick which lists. Titles Aura cannot match are listed, never guessed.",
};

/** Appended without a Stremio sign-in: a guest can connect AniList or Simkl
 *  (scrobbling works), but the import writes the account's Library and
 *  Queue, so it does not run. */
const GUEST_NOTE = " Sign in to your Stremio account to use this.";

/** How many unmatched titles the inline result names before "and N more". */
const UNMATCHED_SHOWN = 12;

/** A Simkl daily-limit refusal's line, read against the present: "Resets in"
 *  counts down (the text has minute precision, so a 30 s tick), and once the
 *  reset has passed the line says the import can run again. Not a live
 *  region: the toast host already spoke the refusal, and a status region
 *  would re-announce every minute. */
function QuotaLine({ until }: { until: number }) {
  // Reads the clock during render: opted out of the React Compiler trial,
  // which would cache the text on `until` alone.
  "use no memo";
  const [, tick] = useState(0);
  const now = Date.now();
  useIdleGatedInterval(() => tick((n) => n + 1), 30_000, { runOnResume: true });
  return until > now
    ? <p className="text-[12px] text-rose-300/90">{simklQuotaSentence(until, now)}</p>
    : <p className="text-[12px] text-white/70">Simkl's daily limit has reset. Try the import again.</p>;
}

/** The import's result, under its row: content text (white 0.55 or brighter),
 *  counts in mono tabular figures, the unmatched titles in a short wrapped
 *  list. Nothing while idle or before the lists are read. */
function ListImportResult({ service, state }: { service: ListImportService; state: ListImportState }) {
  const name = LIST_IMPORT_SERVICE_LABEL[service];
  if (state.phase === "error") {
    if (state.quotaUntil) return <QuotaLine until={state.quotaUntil} />;
    return (
      <p role="status" className="text-[12px] text-rose-300/90">
        {state.error ?? `Could not import your ${name} lists. Try again later.`}
      </p>
    );
  }
  if (state.phase !== "done" && state.phase !== "confirm" && state.phase !== "writing") return null;
  const { counts, unmatched, chose } = state;
  const shown = unmatched.slice(0, UNMATCHED_SHOWN);
  const more = Math.max(0, counts.unmatched - shown.length);
  const n = (v: number) => <span className="font-mono tabular-nums text-white/90">{v}</span>;
  const titles = (v: number) => (v === 1 ? "title" : "titles");
  const done = state.phase === "done";
  // Done with no choice made: nothing new was found, so nothing was asked.
  const nothingNew = done && !chose;
  let summary: React.ReactNode;
  if (nothingNew) {
    // "Already in Aura" only when something was; never for a run where no
    // title matched or the lists are empty.
    summary = counts.already > 0 ? <p>Your {name} lists are already in Aura.</p>
      : counts.unmatched > 0 ? <p>None of your {name} titles could be matched in Aura.</p>
      : <p>Your {name} lists have nothing to import.</p>;
  } else if (done && chose) {
    const lib = chose.library && !state.libraryFailed;
    summary = (
      <p>
        {lib && chose.queue ? (
          <>Added {n(counts.library)} to your Library and {n(counts.queue)} to your Queue.</>
        ) : lib ? (
          <>Added {n(counts.library)} to your Library.</>
        ) : chose.queue ? (
          <>Added {n(counts.queue)} to your Queue.</>
        ) : null}
        {counts.already > 0 && <> {n(counts.already)} {counts.already === 1 ? "was" : "were"} already in Aura.</>}
      </p>
    );
  } else if (state.phase === "writing" && chose) {
    summary = (
      <p>
        Importing{" "}
        {chose.library && chose.queue ? (
          <>{n(counts.library)} {titles(counts.library)} to your Library and {n(counts.queue)} to your Queue.</>
        ) : chose.library ? (
          <>{n(counts.library)} {titles(counts.library)} to your Library.</>
        ) : (
          <>{n(counts.queue)} {titles(counts.queue)} to your Queue.</>
        )}
      </p>
    );
  } else {
    summary = (
      <p>
        Found {n(counts.library)} {titles(counts.library)} for your Library and {n(counts.queue)} for your Queue.
      </p>
    );
  }
  return (
    <div role="status" className="space-y-1.5 text-[12px] text-white/70">
      {summary}
      {done && state.libraryFailed && (
        <p className="text-rose-300/90">
          The Library part could not be saved to your Stremio account. Try the import again.
        </p>
      )}
      {counts.unmatched > 0 && (
        <div>
          <p>
            {n(counts.unmatched)} {titles(counts.unmatched)} with no match in Aura, skipped:
          </p>
          <p className="mt-0.5 text-white/55 leading-relaxed">
            {shown.join(", ")}
            {more > 0 && <>, and <span className="font-mono tabular-nums">{more}</span> more</>}
          </p>
        </div>
      )}
    </div>
  );
}

export default function ListImportRow({
  service, connected, guest,
}: {
  service: ListImportService;
  connected: boolean;
  guest: boolean;
}) {
  const state = useListImport(service);
  const offer = useListImportOffer(service);
  useEffect(() => registerListImportHost(service), [service]);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const descId = useId();

  const name = LIST_IMPORT_SERVICE_LABEL[service];
  const label = `Import from ${name}`;
  const busy = state.phase === "reading" || state.phase === "confirm" || state.phase === "writing";
  const disabled = !connected || guest;
  const description = guest ? DESCRIPTIONS[service] + GUEST_NOTE : DESCRIPTIONS[service];
  const buttonLabel = state.phase === "reading" ? "Reading"
    : state.phase === "writing" ? "Importing"
    : "Import";
  // The visible text alone ("Import") would be the same for both rows in
  // Settings > Scrobbling, so the accessible name carries the service, and
  // the description (with the guest note) is read as its description.
  const buttonAriaLabel = state.phase === "reading" ? `Reading your ${name} lists`
    : state.phase === "writing" ? `Importing from ${name}`
    : label;
  return (
    <div
      className={`space-y-2.5 ${disabled ? "opacity-40" : ""}`}
      data-settings-row=""
      data-settings-label={label}
      data-settings-description={description}
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex-1 min-w-0">
          <p className="text-white/75 text-sm font-medium">{label}</p>
          <p id={descId} className="text-white/55 text-xs mt-0.5">{description}</p>
        </div>
        {/* While busy the button is aria-disabled, never natively disabled:
            a natively disabled button drops focus to the body, and the
            dialog would hand focus back there on close. */}
        <button
          ref={buttonRef}
          type="button"
          disabled={disabled}
          aria-label={buttonAriaLabel}
          aria-describedby={descId}
          aria-disabled={busy || undefined}
          aria-busy={busy || undefined}
          onClick={() => { if (!busy) void runListImport(service); }}
          className={`aura-glass-flat aura-glass-press flex-shrink-0 min-w-[84px] px-3 py-1.5 rounded-lg
                     text-white/80 text-[12px] font-medium tracking-wide
                     disabled:cursor-not-allowed ${busy ? "opacity-70 cursor-default" : ""}`}
        >
          {buttonLabel}
        </button>
      </div>
      {connected && !guest && <ListImportResult service={service} state={state} />}
      {offer && offer.service === service && (
        <ListImportDialog
          key={`${offer.service}:${offer.library}:${offer.queue}:${offer.queueAlone}`}
          offer={offer}
          onAnswer={(choice) => answerListImport(service, choice)}
          returnFocus={buttonRef}
        />
      )}
    </div>
  );
}
