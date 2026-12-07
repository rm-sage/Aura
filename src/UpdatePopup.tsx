// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// UpdatePopup.tsx ───────────────────────────────────────────────────────────
//
// Centered, screen-dimming "Update Available" modal. Surfaced from App.tsx
// whenever checkForUpdate() returns a tag newer than the running app version
// AND that tag has not already been dismissed to the notifications bell.
//
// The new version's notes render at top via the shared ReleaseNotesBody. When
// the running app is more than one version behind, the notes of every version
// it skipped follow, newest to oldest (loaded from GitHub when the popup
// opens). A "View earlier versions" control then lazily loads the releases
// from the installed one down (RELEASES_PAGE_SIZE at a time), so the popup
// doubles as a quick changelog.
//
// Two ways to dismiss: backdrop click and Esc (suppressed while installing).
// We do NOT close on the "Install" button — the parent handles that after the
// plugin relaunches.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { isImageLightboxOpen } from "./ImageLightbox";
import type { UpdateInfo } from "./updaterPlugin";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ReleaseNotesBody } from "./releaseNotesRender";
import { BackToTop, ReleaseJumpMenu, type JumpItem } from "./ReleaseJump";
import { compareVersions, fetchReleasePage, formatReleaseDate, RELEASES_PAGE_SIZE, type ReleaseNote } from "./changelogApi";

interface Props {
  release:        UpdateInfo;
  currentVersion: string;
  /** Primary action — kicks off the in-app signed download + install via
   *  tauri-plugin-updater. Returns true on success (the app relaunches, so
   *  the success branch typically never paints) and false on any failure. */
  onUpdate:       () => Promise<boolean>;
  onDismiss:      () => void;
}

/** No frontend cap on the new-version notes: the notes are already bounded
 *  server-side (release.ps1 caps the latest.json body at 8000), and the popup's
 *  notes region scrolls (max-h-[50vh] overflow-y-auto), so the whole changelog
 *  shows without a trip to GitHub. Matches the prior-versions list + the
 *  Settings changelog, both of which render at Infinity. */
const NOTES_MAX = Infinity;
/** How far back the skipped versions are looked for when the popup opens
 *  (pages of RELEASES_PAGE_SIZE): 50 releases, about a year of them. One page
 *  covers almost every case, and pages are cached for the session. */
const MISSED_MAX_PAGES = 5;

/** One release's heading and notes card (the offered version, a skipped one,
 *  or an earlier one). */
function ReleaseSection({ version, date, notes, badge, domId }: {
  version: string; date: string; notes: string; badge?: string;
  /** The heading's id, the "Jump to version" target. */
  domId: string;
}) {
  return (
    <section className="space-y-2.5">
      <div className="flex items-baseline gap-2.5">
        <h3 id={domId} tabIndex={-1} className="text-white text-[15px] font-semibold tracking-tight outline-none">Aura {version}</h3>
        {badge && (
          <span className="px-1.5 py-px rounded text-[9px] font-bold uppercase tracking-wider
                           bg-ln-accent/20 text-ln-accent border border-ln-accent/30">
            {badge}
          </span>
        )}
        {formatReleaseDate(date) && (
          <span className="text-white/35 text-[11px] font-mono ml-auto">{formatReleaseDate(date)}</span>
        )}
      </div>
      <div className="rounded-xl bg-white/[0.03] border border-white/[0.08] px-5 py-4">
        {notes.trim()
          ? <ReleaseNotesBody notes={notes} max={NOTES_MAX} />
          : <p className="text-white/40 text-[13px] italic">No notes for this release.</p>}
      </div>
    </section>
  );
}

export default function UpdatePopup({
  release,
  currentVersion,
  onUpdate,
  onDismiss,
}: Props) {
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  // Prior versions, lazily loaded from the GitHub releases API on demand.
  const [prior, setPrior] = useState<ReleaseNote[]>([]);
  const [priorPage, setPriorPage] = useState(0);
  const [priorLoading, setPriorLoading] = useState(false);
  const [priorError, setPriorError] = useState<string | null>(null);
  const [priorDone, setPriorDone] = useState(false);
  const [showPrior, setShowPrior] = useState(false);
  /** The versions between the installed one and the offered one, newest
   *  first: shown under the offered version without asking. */
  const [missed, setMissed] = useState<ReleaseNote[]>([]);
  const [missedLoading, setMissedLoading] = useState(true);
  const [missedError, setMissedError] = useState(false);
  // The notes' scroller (Back to top), the jump menu's open state (it owns
  // Escape while open) and the per-version heading ids.
  const scrollRef = useRef<HTMLDivElement>(null);
  const jumpOpenRef = useRef(false);
  const uid = useId();
  const versionId = (v: string) => `${uid}-v-${v}`;

  // On open (and on Retry after a failed one): read release pages until one
  // reaches the installed version (or the list ends). Everything newer than it
  // but older than the offered version was skipped; the rest seeds the
  // earlier-versions list, which the pager then reveals without a second
  // fetch and continues from. The popup is keyed on the offered version
  // (App.tsx), so a newer offer starts over in a fresh instance.
  const openRun = useRef(0);
  const loadOpening = useCallback(async () => {
    const run = ++openRun.current;
    setMissedLoading(true);
    setMissedError(false);
    const all: ReleaseNote[] = [];
    let page = 0, full = true;
    try {
      while (full && page < MISSED_MAX_PAGES) {
        const batch = await fetchReleasePage(page + 1);
        page++;
        all.push(...batch.items);
        full = batch.full;
        if (batch.items.some((r) => compareVersions(r.version, currentVersion) <= 0)) break;
      }
    } catch {
      if (run === openRun.current) { setMissedError(true); setMissedLoading(false); }
      return;
    }
    if (run !== openRun.current) return;
    const seen = new Set<string>();
    const uniq = all.filter((r) => !seen.has(r.version) && (seen.add(r.version), true));
    setMissed(uniq
      .filter((r) => compareVersions(r.version, currentVersion) > 0 && compareVersions(r.version, release.version) < 0)
      .sort((a, b) => compareVersions(b.version, a.version)));
    setPrior(uniq.filter((r) => compareVersions(r.version, currentVersion) <= 0));
    setPriorPage(page);
    setPriorDone(!full);
    setMissedLoading(false);
  }, [currentVersion, release.version]);
  useEffect(() => {
    void loadOpening();
    // An unmount drops a load still in flight.
    return () => { openRun.current++; };
  }, [loadOpening]);

  const loadMorePrior = useCallback(async () => {
    // The first press shows what the open already loaded.
    if (!showPrior && prior.length > 0) { setShowPrior(true); return; }
    if (priorLoading || priorDone) return;
    setPriorLoading(true);
    setPriorError(null);
    const next = priorPage + 1;
    try {
      const batch = await fetchReleasePage(next);
      // The offered version and the skipped ones already show above.
      setPrior((p) => [...p, ...batch.items.filter((r) =>
        r.version !== release.version && !missed.some((m) => m.version === r.version)
        && !p.some((q) => q.version === r.version))]);
      setPriorPage(next);
      if (!batch.full) setPriorDone(true);
      setShowPrior(true);
    } catch (e) {
      setPriorError(e instanceof Error ? e.message : String(e));
    } finally {
      setPriorLoading(false);
    }
  }, [showPrior, prior.length, priorLoading, priorDone, priorPage, release.version, missed]);

  // Esc dismiss — suppressed while installing (the plugin holds file handles).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // A screenshot viewer opened from the notes owns this Escape.
        // So does the open "Jump to version" menu (it closes itself on this key).
        if (installing || e.defaultPrevented || isImageLightboxOpen() || jumpOpenRef.current) return;
        e.stopPropagation();
        onDismiss();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onDismiss, installing]);

  const targetTag = `v${release.version}`;
  // Every version whose notes are on screen, in their order: the offered one,
  // the skipped ones, then the earlier ones once revealed.
  const jumpItems: JumpItem[] = [
    { version: release.version, domId: versionId(release.version), date: release.date ?? "", badge: "New" },
    ...missed.map((r) => ({ version: r.version, domId: versionId(r.version), date: r.date })),
    ...(showPrior ? prior.map((r) => ({
      version: r.version, domId: versionId(r.version), date: r.date,
      badge: r.version === currentVersion ? "Installed" : undefined,
    })) : []),
  ];
  const releasePageUrl = `https://github.com/rm-sage/Aura/releases/tag/${targetTag}`;

  const handleInstall = async () => {
    if (installing) return;
    setInstallError(null);
    setInstalling(true);
    try {
      const ok = await onUpdate();
      if (!ok) {
        setInstallError("Install failed: the signed download or signature check didn't succeed. Use \"View on GitHub\" to download the installer manually.");
      }
    } catch (e) {
      setInstallError(String(e));
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="aura-update-title"
      className="fixed inset-0 z-[60] flex items-center justify-center"
    >
      {/* Dim + blur on a sibling layer, never the wrapper: an ancestor's
          backdrop-filter (or fading opacity) would blind the card's glass.
          A click on it is a click outside the card. */}
      <div
        aria-hidden
        className="aura-update-backdrop absolute inset-0 bg-black/60 backdrop-blur-md"
        onClick={() => { if (!installing) onDismiss(); }}
      />
      <div
        className="aura-update-card aura-float-glass relative rounded-2xl
                   px-8 py-7 w-full max-w-[680px] mx-4
                   flex flex-col gap-5"
        // The shared floating glass (neutral, never the per-theme accent tint of
        // --ln-glass-3), so the accent shows only in the title + section headers.
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2
            id="aura-update-title"
            className="text-[var(--text-primary)] text-xl font-medium
                       tracking-wide flex items-center gap-2"
          >
            <span className="text-ln-accent">Update Available</span>
          </h2>
          <p className="text-white/55 text-xs tracking-wide">
            Aura {currentVersion}
            <span className="px-1.5 text-white/35">→</span>
            <span className="text-white/85 font-medium">{targetTag}</span>
            {missed.length > 0 && (
              <span className="text-white/45"> · {missed.length + 1} new versions</span>
            )}
          </p>
        </div>
        {jumpItems.length >= 2 && <ReleaseJumpMenu openRef={jumpOpenRef} items={jumpItems} />}
        </div>

        {/* Notes — the new version at top, then lazily-loaded prior versions.
            Mirrors the Settings changelog (Changelog.tsx): each release is a
            headed inner card floating on the neutral-glass panel, instead of
            one flat bordered box with hairline dividers (the old style). The
            scroll container itself is transparent so the cards read the same
            in both surfaces. Thin translucent scrollbar matches the app-wide
            convention (and the Settings changelog) instead of the default chunky
            WebView2 bar. */}
        <div className="relative">
        <div
          ref={scrollRef}
          tabIndex={-1}
          className="max-h-[50vh] overflow-y-auto space-y-5 outline-none"
          style={{ scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.08) transparent" }}
        >
          {/* The version being offered. */}
          <ReleaseSection version={release.version} date={release.date ?? ""} notes={release.body ?? ""} badge="New"
            domId={versionId(release.version)} />

          {/* Every version skipped since the installed one, newest first. */}
          {missed.map((r) => (
            <ReleaseSection key={r.tag} version={r.version} date={r.date} notes={r.notes} domId={versionId(r.version)} />
          ))}
          {missedError && (
            <div className="flex flex-col items-center gap-1.5">
              <p className="text-white/55 text-[11px] text-center">
                Could not load the notes of the versions since yours.
              </p>
              <button
                type="button"
                onClick={() => void loadOpening()}
                className="aura-glass-flat aura-glass-press px-3 py-1.5 rounded-lg text-[11.5px] font-medium text-white/75"
              >
                Retry
              </button>
            </div>
          )}

          {/* Earlier versions, revealed by the pager below. */}
          {showPrior && prior.map((r) => (
            <ReleaseSection key={r.tag} version={r.version} date={r.date} notes={r.notes}
              badge={r.version === currentVersion ? "Installed" : undefined} domId={versionId(r.version)} />
          ))}

          {/* Pager — reveals the changelog of earlier versions inline. */}
          <div className="flex flex-col items-center gap-1.5 pt-1">
            {missedLoading || missedError ? null : priorLoading ? (
              <span className="text-white/40 text-[11px]">Loading…</span>
            ) : priorDone && (showPrior || prior.length === 0) ? (
              prior.length > 0 && <span className="text-white/30 text-[10.5px]">Showing all earlier versions.</span>
            ) : (
              <button
                type="button"
                onClick={() => void loadMorePrior()}
                className="aura-glass-flat aura-glass-press px-3 py-1.5 rounded-lg text-[11.5px] font-medium text-white/75"
              >
                {priorError ? "Retry" : showPrior ? `View ${RELEASES_PAGE_SIZE} more` : "View earlier versions"}
              </button>
            )}
            {priorError && <span className="text-red-200/80 text-[10.5px]">{priorError}</span>}
          </div>
        </div>
        <BackToTop scrollerRef={scrollRef} />
        </div>

        {/* Inline install error. */}
        {installError && (
          <div className="rounded-lg border border-red-400/30 bg-red-500/8 px-3 py-2">
            <p className="text-red-200/90 text-[11px] leading-snug">{installError}</p>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-1">
          <button
            type="button"
            onClick={() => openUrl(releasePageUrl).catch(() => {})}
            disabled={installing}
            className="aura-glass-item px-3 py-2 rounded-xl text-[11px] text-white/45
                       hover:text-white/75
                       disabled:opacity-40 disabled:cursor-not-allowed"
          >
            View on GitHub
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onDismiss}
              disabled={installing}
              className="aura-glass-item px-4 py-2 rounded-xl text-sm text-white/60
                         hover:text-white/90
                         disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Dismiss
            </button>
            <button
              type="button"
              onClick={handleInstall}
              disabled={installing}
              className="aura-glass-flat aura-glass-press is-cta px-4 py-2 rounded-xl text-sm font-medium text-ln-accent-ink
                         disabled:opacity-60 disabled:cursor-progress"
            >
              {installing ? "Installing…" : "Install"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
