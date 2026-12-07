// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { bumpImageEpoch } from "./imageCacheBust";
import { reloadScrobbledFromStorage } from "./scrobbledStore";
import { clearPersistentCache } from "./persistentCache";
import { clearMetaCache } from "./metaCache";

/** storage.rs IMAGE_ID: posters and artwork. Its Clear also bumps the image
 *  epoch, so every mounted image refetches rather than repainting a cached copy. */
const IMAGE_DISK_ID = "image-cache";

// ---------------------------------------------------------------------------
// StorageReport - Settings > Storage.
//
// Only what is big, or worth clearing to fix stale data or to test with
// (trimmed 2026-12): the Rust-side disk rows (`get_storage_report`: poster
// cache, MPV log, skip detection cache, downloaded tools) and the
// localStorage caches below. Every row here rebuilds itself; user data
// (watch history, marks, Queue) is cleared from its own page, preferences
// through Backup & Restore > Reset all settings.
// ---------------------------------------------------------------------------

interface StorageEntry {
  id: string;
  label: string;
  description: string;
  path: string;
  bytes: number;
  exists: boolean;
}

interface StorageReportPayload {
  entries: StorageEntry[];
  total_bytes: number;
}

interface LocalStorageEntry {
  /** The catalogue prefix: what the row's bytes add up, and what Clear removes. */
  prefix: string;
  label: string;
  description: string;
  bytes: number;
}

/** The localStorage caches worth a Clear: each can hold stale data a clear
 *  fixes, and each rebuilds on use. Prefix-matched, so per-scope keys add up. */
const LOCAL_STORAGE_CATALOGUE: { prefix: string; label: string; description: string }[] = [
  {
    prefix:      "aura:meta-cache:v2",
    label:       "Title details",
    description: "Episode lists, cast and runtimes. Clear it if a title shows an old episode list.",
  },
  {
    prefix:      "aura:ratings-cache:v1",
    label:       "Ratings",
    description: "IMDb, Rotten Tomatoes, MAL and other scores, kept 7 days.",
  },
  {
    prefix:      "aura:anime-extras:v1",
    label:       "Anime extras",
    description: "Theme songs, staff, characters, relations and score charts, kept 7 days.",
  },
  {
    prefix:      "aura:story-arcs:v8",
    label:       "Story arcs",
    description: "Story arcs per series, kept a day.",
  },
  {
    prefix:      "aura:aniskip-cache:v1",
    label:       "AniSkip times",
    description: "Opening and ending times from AniSkip, kept 3 days. Clear it to pick up a fresh correction now. Times Aura found itself (theme match) are in the skip detection cache; to redo one episode, use Scan again in the player's AuraSkip menu.",
  },
  {
    prefix:      "aura:scrobbled:",
    label:       "Scrobbled history",
    description: "Which History rows were already sent to AniList and Simkl, so Scrobble All skips them. Clearing only resends them; neither service counts a play twice.",
  },
  {
    prefix:      "aura:scrobble-ineligible:",
    label:       "Refused scrobbles",
    description: "Plays AniList or Simkl refused (no match), skipped for 30 days. Clear it to retry them now.",
  },
];

function formatBytes(n: number): string {
  if (n === 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Walk localStorage and bucket each Aura-prefixed key against the
 *  catalogue above. Keys matching the same prefix (e.g. multiple
 *  manual-state scopes) collapse into one entry whose bytes is the
 *  sum across all matches. */
function enumerateLocalStorage(): LocalStorageEntry[] {
  const out: LocalStorageEntry[] = [];
  const acc = new Map<string, number>();
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (!key || !key.startsWith("aura:")) continue;
    const match = LOCAL_STORAGE_CATALOGUE.find((c) =>
      key === c.prefix || key.startsWith(c.prefix),
    );
    if (!match) continue;
    const value = localStorage.getItem(key) ?? "";
    acc.set(match.prefix, (acc.get(match.prefix) ?? 0) + new Blob([value]).size);
  }
  for (const c of LOCAL_STORAGE_CATALOGUE) {
    out.push({
      prefix:      c.prefix,
      label:       c.label,
      description: c.description,
      bytes:       acc.get(c.prefix) ?? 0,
    });
  }
  return out;
}

function clearLocalStoragePrefix(prefix: string): void {
  const toRemove: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (!key) continue;
    if (key === prefix || key.startsWith(prefix)) toRemove.push(key);
  }
  for (const k of toRemove) localStorage.removeItem(k);
}

/** Re-read the in-memory mirror of a store just cleared, or its next write
 *  puts every cleared entry back. */
function reloadMirrorOf(prefix: string): void {
  if (prefix === "aura:scrobbled:" || prefix === "aura:scrobble-ineligible:") {
    reloadScrobbledFromStorage();
  }
}

interface PendingClear {
  kind: "disk" | "local";
  /** disk: storage entry id. local: localStorage prefix. */
  target: string;
  label: string;
}

export default function StorageReport() {
  const [diskReport, setDiskReport]     = useState<StorageReportPayload | null>(null);
  const [localEntries, setLocalEntries] = useState<LocalStorageEntry[]>([]);
  const [busy, setBusy]                 = useState(false);
  const [error, setError]               = useState<string | null>(null);
  const [pendingClear, setPendingClear] = useState<PendingClear | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await invoke<StorageReportPayload>("get_storage_report");
      setDiskReport(r);
      setLocalEntries(enumerateLocalStorage());
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const performClear = useCallback(async (pending: PendingClear) => {
    setPendingClear(null);
    if (pending.kind === "disk") {
      setBusy(true);
      try {
        await invoke("clear_storage_item", { id: pending.target });
        // Fresh cache keys too, so what is on screen refetches now.
        if (pending.target === IMAGE_DISK_ID) bumpImageEpoch();
        // WebView2 clears its cache asynchronously: read sizes a beat later.
        if (pending.target === IMAGE_DISK_ID) await new Promise((r) => setTimeout(r, 800));
        await refresh();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    } else {
      // A key owned by a live in-memory cache must be cleared THROUGH that
      // cache, or its next write puts every cleared entry back.
      if (pending.target === "aura:meta-cache:v2") clearMetaCache();
      else if (!clearPersistentCache(pending.target)) {
        clearLocalStoragePrefix(pending.target);
        reloadMirrorOf(pending.target);
      }
      setLocalEntries(enumerateLocalStorage());
    }
  }, [refresh]);

  return (
    <div className="space-y-6">
      <div className="text-white/55 text-xs leading-relaxed">
        What Aura keeps on this PC that is worth clearing: everything here rebuilds
        on its own. Watch history and your marks are cleared from their own pages;
        to reset preferences, use Backup &amp; Restore &gt; Reset all settings.
      </div>

      {error && (
        <div className="text-rose-300 text-xs px-3 py-2 rounded-md bg-rose-500/10 border border-rose-400/20">
          {error}
        </div>
      )}

      {/* ── On disk (Rust) ── */}
      <div className="space-y-2">
        <div className="flex items-baseline justify-between">
          <p className="text-white/85 text-sm font-semibold tracking-wide">On disk</p>
          <p className="text-white/45 text-xs font-mono tabular-nums">
            {diskReport ? `Total: ${formatBytes(diskReport.total_bytes)}` : ""}
          </p>
        </div>
        <div className="divide-y divide-white/8 rounded-md border border-white/10 overflow-hidden">
          {(diskReport?.entries ?? []).map((e) => (
            <div key={e.id} className="flex items-start gap-3 px-3 py-2.5">
              <div className="flex-1 min-w-0">
                <p className="text-white/90 text-[13px] font-medium leading-tight">{e.label}</p>
                <p className="text-white/55 text-[11px] mt-0.5 leading-snug">{e.description}</p>
              </div>
              <div className="flex flex-col items-end gap-1.5 flex-shrink-0">
                <span className={`text-[11px] font-mono tabular-nums ${e.exists ? "text-white/85" : "text-white/55"}`}>
                  {formatBytes(e.bytes)}
                </span>
                {e.exists && (
                  <ClearButton
                    busy={busy}
                    onClick={() => setPendingClear({ kind: "disk", target: e.id, label: e.label })}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* ── In-app caches (localStorage) ── */}
      <div className="space-y-2">
        <div className="flex items-baseline justify-between">
          <p className="text-white/85 text-sm font-semibold tracking-wide">In-app caches</p>
          <button
            type="button"
            onClick={refresh}
            disabled={busy}
            className="text-[11px] px-2 py-1 rounded-md text-white/55 hover:text-white/85 hover:bg-white/8 transition-colors disabled:opacity-40"
          >
            Refresh
          </button>
        </div>
        <div className="divide-y divide-white/8 rounded-md border border-white/10 overflow-hidden">
          {localEntries.map((e) => (
            <div key={e.prefix} className="flex items-start gap-3 px-3 py-2.5">
              <div className="flex-1 min-w-0">
                <p className="text-white/90 text-[13px] font-medium leading-tight">{e.label}</p>
                <p className="text-white/55 text-[11px] mt-0.5 leading-snug">{e.description}</p>
              </div>
              <div className="flex flex-col items-end gap-1.5 flex-shrink-0">
                <span className={`text-[11px] font-mono tabular-nums ${e.bytes > 0 ? "text-white/85" : "text-white/55"}`}>
                  {formatBytes(e.bytes)}
                </span>
                {e.bytes > 0 && (
                  <ClearButton
                    busy={false}
                    onClick={() => setPendingClear({ kind: "local", target: e.prefix, label: e.label })}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {pendingClear && (
        <ClearConfirmModal
          pending={pendingClear}
          onCancel={() => setPendingClear(null)}
          onConfirm={() => performClear(pendingClear)}
        />
      )}
    </div>
  );
}

/** Single-click button that arms the parent's confirm popup. */
function ClearButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="aura-glass-flat aura-glass-press text-[10px] px-2 py-1 rounded-md text-white/75 hover:text-white disabled:opacity-40"
    >
      Clear
    </button>
  );
}

/** What each disk row's confirm says happens next. */
function confirmText(p: PendingClear): string {
  if (p.kind === "local") return `Clear ${p.label.toLowerCase()}? Aura fetches it again when it next needs it.`;
  switch (p.target) {
    case IMAGE_DISK_ID:
      return "Every poster, backdrop and logo is downloaded again from its source at the current size. Uses bandwidth.";
    case "mpv-log":
      return "Deletes the player's log. Only needed for troubleshooting.";
    case "skipdetect-cache":
      return "The next play of each episode scans its audio for the opening and ending again.";
    case "runtime-tools":
      return "Deletes ffmpeg, ffprobe and yt-dlp. Each is downloaded again the next time a feature needs it.";
    default:
      return `Clear ${p.label.toLowerCase()}?`;
  }
}

/** Centred modal popup confirming a Clear. Esc and click-outside cancel. */
function ClearConfirmModal({
  pending, onCancel, onConfirm,
}: {
  pending: PendingClear;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const node = (
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center p-6"
      onClick={onCancel}
    >
      {/* Dim + blur on a sibling layer: on the wrapper it would blind the
          card's own glass (an ancestor backdrop-filter is a backdrop root). */}
      <div aria-hidden className="aura-modal-backdrop-in absolute inset-0 bg-black/60 backdrop-blur-sm" />
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="aura-float-glass aura-modal-card-in relative max-w-[400px] w-full rounded-2xl aura-glass-tone-warning p-6 space-y-4"
      >
        <div className="space-y-1.5">
          <h3 className="text-white font-semibold text-[15px] leading-tight">Clear {pending.label.toLowerCase()}?</h3>
          <p className="text-white/70 text-[13px] leading-relaxed">{confirmText(pending)}</p>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="aura-glass-flat aura-glass-press px-4 py-1.5 rounded-lg text-white/80 text-[12px] font-medium"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            autoFocus
            className="aura-glass-flat aura-glass-press is-warning is-strong px-4 py-1.5 rounded-lg text-[12px] font-medium"
          >
            Clear
          </button>
        </div>
      </div>
    </div>
  );
  return createPortal(node, document.body);
}
