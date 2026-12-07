// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Changelog.tsx ──────────────────────────────────────────────────────────────
//
// Full release history modal, opened from the version line in Settings. Loads
// the GitHub release notes RELEASES_PAGE_SIZE versions at a time ("View more"),
// rendering each with the shared release-notes renderer so it matches the
// update popup. Esc / backdrop-click dismiss; pages are cached for the session.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { isImageLightboxOpen } from "./ImageLightbox";
import { createPortal } from "react-dom";
import { openUrl } from "@tauri-apps/plugin-opener";
import { fetchReleasePage, formatReleaseDate, RELEASES_PAGE_SIZE, type ReleaseNote } from "./changelogApi";
import { ReleaseNotesBody } from "./releaseNotesRender";
import { BackToTop, ReleaseJumpMenu } from "./ReleaseJump";

export default function Changelog({
  currentVersion,
  onClose,
}: {
  currentVersion: string;
  onClose: () => void;
}) {
  const [releases, setReleases] = useState<ReleaseNote[]>([]);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True once a page returns fewer than a full batch — no older releases left.
  const [done, setDone] = useState(false);
  // The notes' scroller (Back to top) and the jump menu's open state (it owns
  // Escape while open, see the key handler below).
  const scrollRef = useRef<HTMLDivElement>(null);
  const jumpOpenRef = useRef(false);
  const uid = useId();
  const versionId = (v: string) => `${uid}-v-${v}`;

  // A page fetch in flight. A ref, not `loading`: StrictMode runs the mount
  // effect twice before the state update lands, and both runs fetched page 1,
  // so every version was listed twice (in the notes and in Jump to version).
  const inFlightRef = useRef(false);

  const loadMore = useCallback(async () => {
    if (inFlightRef.current || loading || done) return;
    inFlightRef.current = true;
    setLoading(true);
    setError(null);
    const next = page + 1;
    try {
      const batch = await fetchReleasePage(next);
      // Merge by tag: a release never shows twice, whatever answers twice.
      setReleases((prev) => {
        const seen = new Set(prev.map((r) => r.tag));
        return [...prev, ...batch.items.filter((r) => !seen.has(r.tag) && (seen.add(r.tag), true))];
      });
      setPage(next);
      if (!batch.full) setDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [loading, done, page]);

  // First page on mount.
  useEffect(() => { void loadMore(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A screenshot viewer opened from the notes owns this Escape.
      // So does the open "Jump to version" menu (it closes itself on this key).
      if (e.key === "Escape" && !e.defaultPrevented && !isImageLightboxOpen() && !jumpOpenRef.current) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const node = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Changelog"
      className="fixed inset-0 z-[60] flex items-center justify-center"
    >
      {/* Dim + blur on a sibling layer, never the wrapper: an ancestor's
          backdrop-filter (or fading opacity) would blind the card's glass.
          A click on it is a click outside the card. */}
      <div
        aria-hidden
        className="aura-update-backdrop absolute inset-0 bg-black/60 backdrop-blur-md"
        onClick={onClose}
      />
      <div
        className="aura-update-card aura-float-glass relative rounded-2xl w-full max-w-[680px] mx-4
                   flex flex-col max-h-[82vh]"
        // The shared floating glass (neutral, never the per-theme accent tint of
        // --ln-glass-3), so the accent shows only in the headers.
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-7 pt-6 pb-4 border-b border-white/8">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-[var(--text-primary)] text-xl font-medium tracking-wide">
              <span className="text-ln-accent">Changelog</span>
            </h2>
            <p className="text-white/45 text-xs tracking-wide">Currently on Aura {currentVersion}</p>
          </div>
          <div className="flex items-center gap-2">
          {releases.length >= 2 && (
            <ReleaseJumpMenu
              openRef={jumpOpenRef}
              items={releases.map((r) => ({
                version: r.version,
                domId: versionId(r.version),
                date: r.date,
                badge: r.version === currentVersion ? "Installed" : r.preview ? "Preview" : undefined,
              }))}
            />
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="aura-glass-item flex items-center justify-center w-8 h-8 rounded-lg text-white/50
                       hover:text-white"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M18.3 5.71 12 12l6.3 6.29-1.41 1.42L10.59 13.4 5.7 18.3l-1.42-1.42L9.17 12 4.29 5.71 5.7 4.29l4.89 4.88 4.88-4.88z" />
            </svg>
          </button>
          </div>
        </div>

        {/* Scrollable body. Thin translucent scrollbar (the app-wide convention)
            so it reads as part of the frosted glass instead of the default chunky
            WebView2 bar that crowded the release cards. */}
        <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollRef}
          tabIndex={-1}
          className="flex-1 min-h-0 overflow-y-auto px-7 py-5 space-y-5 outline-none"
          style={{ scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.08) transparent" }}
        >
          {releases.map((r) => (
            <section key={r.tag} className="space-y-2.5">
              <div className="flex items-baseline gap-2.5">
                <h3 id={versionId(r.version)} tabIndex={-1} className="text-white text-[15px] font-semibold tracking-tight outline-none">Aura {r.version}</h3>
                {r.version === currentVersion && (
                  <span className="px-1.5 py-px rounded text-[9px] font-bold uppercase tracking-wider
                                   bg-ln-accent/20 text-ln-accent border border-ln-accent/30">
                    Installed
                  </span>
                )}
                {r.preview && (
                  <span className="px-1.5 py-px rounded text-[9px] font-bold uppercase tracking-wider
                                   bg-amber-400/15 text-amber-200 border border-amber-300/30">
                    Local preview
                  </span>
                )}
                {formatReleaseDate(r.date) && (
                  <span className="text-white/35 text-[11px] font-mono ml-auto">{formatReleaseDate(r.date)}</span>
                )}
              </div>
              <div className="rounded-xl bg-white/[0.03] border border-white/[0.08] px-5 py-4">
                {r.notes.trim()
                  ? <ReleaseNotesBody notes={r.notes} max={Infinity} />
                  : <p className="text-white/40 text-[13px] italic">No notes for this release.</p>}
              </div>
            </section>
          ))}

          {error && (
            <div className="rounded-lg border border-red-400/30 bg-red-500/8 px-3 py-2">
              <p className="text-red-200/90 text-[12px] leading-snug">{error}</p>
            </div>
          )}

          {!loading && releases.length === 0 && !error && (
            <p className="text-white/40 text-[13px] italic text-center py-6">No releases found.</p>
          )}

          {/* Pager */}
          <div className="flex items-center justify-center pt-1 pb-1">
            {loading ? (
              <span className="text-white/40 text-[12px]">Loading…</span>
            ) : done ? (
              releases.length > 0 && (
                <span className="text-white/30 text-[11px]">You've reached the first release.</span>
              )
            ) : (
              <button
                type="button"
                onClick={() => void loadMore()}
                className="aura-glass-flat aura-glass-press px-4 py-2 rounded-xl text-[12.5px] font-medium text-white/80"
              >
                {error ? "Retry" : `View ${RELEASES_PAGE_SIZE} more`}
              </button>
            )}
          </div>
        </div>
        <BackToTop scrollerRef={scrollRef} />
        </div>

        {/* Footer */}
        <div className="px-7 py-3 border-t border-white/8 flex justify-end">
          <button
            type="button"
            onClick={() => openUrl("https://github.com/rm-sage/Aura/releases").catch(() => {})}
            className="aura-glass-item px-3 py-1.5 rounded-lg text-[11px] text-white/45 hover:text-white/75"
          >
            All releases on GitHub
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(node, document.body);
}
