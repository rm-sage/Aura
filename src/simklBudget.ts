// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// simklBudget - what Rust last said about the user's Simkl DAILY budget, for
// every surface that shows Simkl state (spec
// docs/superpowers/specs/2026-12-10-simkl-daily-limit-design.md). Rust owns
// the hold and the reserve (scrobble_simkl.rs "The daily request budget");
// this only keeps its answers, so the frontend never works out the reset.
//
// API
//   noteSimklBudget(scope, reply)   any `simkl_list` reply carrying the budget
//       fields (`quotaUntil`, `budget`, `lowBudget`, `lowUntil`: status and planSync
//       replies, the `budget` action)
//   refreshSimklBudget(scope) -> Promise<void>   the `budget` action (local in
//       Rust, nothing is sent to Simkl); what a caller does after a "quota"
//       error, since an error is a bare code
//   simklQuotaUntil(scope, now?) -> ms epoch, 0 with no hold standing
//   simklBudgetState(scope) -> { quotaUntil, quotaFrom, low, lowUntil, limit, remaining }
//       (`quotaUntil` raw: it stays after the reset passes, for the
//       scheduler's spread; `quotaFrom` when this hold was first seen; `low`
//       raw: read it through `lowBudgetStands(low, lowUntil, now)`, which
//       drops it at the reset Rust named)
//   simklQuotaSentence(until, now) -> "Simkl's daily limit is used up. Resets in 6 h 12 min."
//   subscribeSimklBudget(cb), clearSimklBudget()
//
// One record (the last scope it was told about), in memory only, never
// stored or synced: a restart learns the hold again from Rust's first answer.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { formatResetIn } from "./freshTime";

export interface SimklBudgetState {
  /** When Simkl's daily limit resets (ms epoch), 0 when no hold was seen. */
  quotaUntil: number;
  /** When this hold was first seen (ms epoch): where the ring's drain starts. */
  quotaFrom: number;
  /** At or below Rust's reserve: background checks answer from the snapshot.
   *  Raw (false while a hold stands): it stands only until `lowUntil`. */
  low: boolean;
  /** When the reserve lapses on its own (ms epoch; Rust's next US Eastern
   *  midnight after `remaining` was read), 0 when not low. */
  lowUntil: number;
  limit: number | null;
  remaining: number | null;
}

const EMPTY: SimklBudgetState = Object.freeze({
  quotaUntil: 0, quotaFrom: 0, low: false, lowUntil: 0, limit: null, remaining: null,
});

/** A `quotaUntil` further out than this is not believed (Rust caps a hold at
 *  25 h; a stamp past that is from a clock that has since stepped). */
const MAX_HOLD_MS = 26 * 3600 * 1000;

let record: { scope: string; state: SimklBudgetState } | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function subscribeSimklBudget(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

/** Take the budget fields from a `simkl_list` reply. A reply without them
 *  changes nothing. */
export function noteSimklBudget(scope: string, res: unknown): void {
  if (!res || typeof res !== "object") return;
  const r = res as Record<string, unknown>;
  if (!("quotaUntil" in r)) return;
  const now = Date.now();
  const rawUntil = num(r.quotaUntil) ?? 0;
  const until = rawUntil > now && rawUntil - now <= MAX_HOLD_MS ? rawUntil : 0;
  const prev = record && record.scope === scope ? record.state : EMPTY;
  const b = r.budget && typeof r.budget === "object" ? r.budget as Record<string, unknown> : null;
  // A hold Rust no longer reports (released) keeps its old `quotaUntil` so
  // the scheduler can still read its spread; a new one starts its drain now.
  const quotaUntil = until > 0 ? until : prev.quotaUntil;
  const quotaFrom = until > 0 ? (until === prev.quotaUntil && prev.quotaFrom > 0 ? prev.quotaFrom : now) : prev.quotaFrom;
  const next: SimklBudgetState = {
    quotaUntil,
    quotaFrom,
    low: r.lowBudget === true,
    lowUntil: num(r.lowUntil) ?? 0,
    limit: b ? num(b.limit) : null,
    remaining: b ? num(b.remaining) : null,
  };
  if (prev.quotaUntil === next.quotaUntil && prev.quotaFrom === next.quotaFrom && prev.low === next.low
    && prev.lowUntil === next.lowUntil && prev.limit === next.limit && prev.remaining === next.remaining && record?.scope === scope) {
    return;
  }
  record = { scope, state: next };
  emit();
}

/** Ask Rust what it knows (no Simkl request). Failures are ignored. */
export async function refreshSimklBudget(scope: string): Promise<void> {
  try {
    noteSimklBudget(scope, await invoke("simkl_list", { scope, action: { kind: "budget" } }));
  } catch {
    // Not connected (or no Simkl in this build): nothing to know.
  }
}

export function simklBudgetState(scope: string): SimklBudgetState {
  return record && record.scope === scope ? record.state : EMPTY;
}

/** When the hold standing for `scope` ends, 0 with none. */
export function simklQuotaUntil(scope: string, now = Date.now()): number {
  const u = simklBudgetState(scope).quotaUntil;
  return u > now ? u : 0;
}

/** The one line every surface shows for the hold (never a clock time). */
export function simklQuotaSentence(until: number, now = Date.now()): string {
  return until > now
    ? `Simkl's daily limit is used up. Resets in ${formatResetIn(until - now)}.`
    : "Simkl's daily limit is used up. Try again after it resets.";
}

export function clearSimklBudget(): void {
  if (!record) return;
  record = null;
  emit();
}
