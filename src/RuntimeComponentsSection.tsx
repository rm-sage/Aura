// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// RuntimeComponentsSection - Settings UI for the on-demand optional binaries
// (ffmpeg / ffprobe / yt-dlp). They aren't bundled in the installer (keeps
// ~314 MB out of every update); the user downloads them here once when they
// want the dependent features. Downloads are verified against a baked SHA-256
// on the Rust side and stored in a per-user dir that survives app updates.
// yt-dlp then keeps itself current from its signed upstream releases (Rust,
// at most one check a day); this row shows its version and offers "Update
// now". See runtimeDeps.ts + src-tauri/src/runtime_deps.rs.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ensureRuntimeDep,
  runtimeDepPresent,
  ytdlpStatus,
  RUNTIME_DEP_UPDATED_EVENT,
  type RuntimeDepName,
  type RuntimeDepProgress,
  type YtdlpStatus,
} from "./runtimeDeps";

interface DepUi {
  name: RuntimeDepName;
  label: string;
  approxMb: number;
  purpose: string;
}

const DEPS: DepUi[] = [
  { name: "ffmpeg.exe",  label: "FFmpeg",  approxMb: 97,  purpose: "Automatic OP/ED skip detection (theme song matching), finding where an episode really ends so autoplay reaches the end screen, Live Subtitle Sync on embedded subtitle tracks, and casting transmux." },
  { name: "ffprobe.exe", label: "FFprobe", approxMb: 97,  purpose: "Casting transmux (files a Chromecast can't natively decode, e.g. some MKVs) and Live Subtitle Sync's embedded-track probe." },
  { name: "yt-dlp.exe",  label: "yt-dlp",  approxMb: 24,  purpose: "Watch Trailer - resolves a title's YouTube trailer to a direct stream for Aura's player (downloaded automatically on first use)." },
];

const fmtMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(0)} MB`;

/** "just now" / "12 min ago" / "5 h ago" / "3 days ago". */
function fmtAgo(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/** The yt-dlp row's version / auto-update lines. */
function YtdlpStatusLines({ status, note, onDisk }: { status: YtdlpStatus; note: string | null; onDisk: boolean }) {
  const lines: string[] = [];
  if (status.installed) {
    const checked = status.last_checked_ms != null ? `, checked ${fmtAgo(status.last_checked_ms)}` : "";
    lines.push(`Version ${status.installed}. Updated automatically from yt-dlp's signed releases${checked}.`);
  } else if (onDisk) {
    lines.push("This copy isn't one Aura verified. Update now replaces it with the latest signed release.");
  } else {
    lines.push("Once installed, yt-dlp keeps itself up to date automatically.");
  }
  if (status.staged) {
    lines.push(`${status.staged} is downloaded and verified; it goes in within a few minutes once no trailer is loading, or use Update now.`);
  } else if (status.behind && status.latest) {
    lines.push(`${status.latest} is available and will install automatically, or use Update now.`);
  }
  if (status.last_error) lines.push(`Last update check failed: ${status.last_error}`);
  // The result of "Update now" (and the staged / available lines the
  // background updater changes) sit in polite live regions that stay mounted,
  // so a screen reader hears the text change.
  const [base, ...changing] = lines;
  return (
    <>
      <p className="text-white/55 text-[11.5px] leading-snug mt-1">{base}</p>
      <div role="status" aria-live="polite">
        {changing.map((l) => (
          <p key={l} className="text-white/55 text-[11.5px] leading-snug mt-1">{l}</p>
        ))}
        <p className="text-white/55 text-[11.5px] leading-snug mt-1 empty:hidden">{note ?? ""}</p>
      </div>
    </>
  );
}

export default function RuntimeComponentsSection() {
  const [present, setPresent] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<RuntimeDepName | null>(null);
  const [progress, setProgress] = useState<RuntimeDepProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ytdlp, setYtdlp] = useState<YtdlpStatus | null>(null);
  const [ytdlpUpdating, setYtdlpUpdating] = useState(false);
  const [ytdlpNote, setYtdlpNote] = useState<string | null>(null);

  const refreshYtdlp = useCallback(() => {
    // Re-read the file too: Settings > Storage's "Downloaded tools" Clear can
    // delete yt-dlp under this row, and a stale `present` keeps it on
    // "Update now", which fails for a missing file instead of reinstalling.
    runtimeDepPresent("yt-dlp.exe")
      .then((ok) => setPresent((p) => ({ ...p, ["yt-dlp.exe"]: ok })))
      .catch(() => {});
    return ytdlpStatus()
      .then((s) => setYtdlp(s))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let alive = true;
    for (const d of DEPS) {
      runtimeDepPresent(d.name)
        .then((ok) => { if (alive) setPresent((p) => ({ ...p, [d.name]: ok })); })
        .catch(() => {});
    }
    ytdlpStatus()
      .then((s) => { if (alive) setYtdlp(s); })
      .catch(() => {});
    // The background updater swapped a new yt-dlp in while this was open.
    let unlisten: (() => void) | undefined;
    listen(RUNTIME_DEP_UPDATED_EVENT, () => {
      if (alive) void refreshYtdlp();
    })
      .then((u) => { if (alive) unlisten = u; else u(); })
      .catch(() => {});
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [refreshYtdlp]);

  const download = async (name: RuntimeDepName) => {
    setError(null);
    setBusy(name);
    setProgress(null);
    try {
      await ensureRuntimeDep(name, (p) => setProgress(p));
      setPresent((p) => ({ ...p, [name]: true }));
      if (name === "yt-dlp.exe") void refreshYtdlp();
    } catch (e) {
      setError(`Download failed: ${String(e)}`);
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const updateYtdlp = async () => {
    setError(null);
    setYtdlpNote(null);
    setYtdlpUpdating(true);
    try {
      const s = await ytdlpStatus("update");
      setYtdlp(s);
      if (s.updated && s.installed) setYtdlpNote(`Updated to ${s.installed}.`);
      else if (!s.behind && !s.staged && !s.last_error && s.installed) setYtdlpNote("Already up to date.");
    } catch (e) {
      setError(`yt-dlp update failed: ${String(e)}`);
      void refreshYtdlp();
    } finally {
      setYtdlpUpdating(false);
    }
  };

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <p className="text-white/55 text-[12.5px] leading-relaxed mb-4">
        These components aren&apos;t bundled with Aura - download them once to enable the
        features below. They&apos;re stored separately and survive app updates, so you
        won&apos;t re-download them on the next version.
      </p>

      <div className="flex flex-col gap-2.5">
        {DEPS.map((d) => {
          const installed = present[d.name];
          const downloading = busy === d.name;
          const isYtdlp = d.name === "yt-dlp.exe";
          // An installed yt-dlp is kept current upstream, so its button
          // checks for a newer release instead of re-fetching the pin.
          const updateMode = isYtdlp && installed && !downloading;
          const working = downloading || (isYtdlp && ytdlpUpdating);
          const pct =
            downloading && progress && progress.total > 0
              ? Math.round((progress.downloaded / progress.total) * 100)
              : null;
          return (
            <div
              key={d.name}
              className="flex items-start gap-3 rounded-lg border border-white/8 bg-white/[0.02] px-3.5 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-white/90 text-[13.5px] font-medium">{d.label}</span>
                  {installed ? (
                    <span className="text-[10.5px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                      Installed
                    </span>
                  ) : (
                    <span className="text-white/55 text-[11px] font-mono tabular-nums">~{d.approxMb} MB</span>
                  )}
                </div>
                <p className="text-white/55 text-[11.5px] leading-snug mt-0.5">{d.purpose}</p>
                {isYtdlp && ytdlp && <YtdlpStatusLines status={ytdlp} note={ytdlpNote} onDisk={!!installed} />}
                {downloading && (
                  <div className="mt-2">
                    <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                      <div
                        className="h-full bg-ln-accent transition-[width] duration-300 ease-linear"
                        style={{ width: `${pct ?? 0}%` }}
                      />
                    </div>
                    <span className="text-white/55 text-[11px] font-mono tabular-nums mt-1 inline-block">
                      {pct != null
                        ? `${pct}% · ${fmtMb(progress!.downloaded)} / ${fmtMb(progress!.total)}`
                        : "Starting…"}
                    </span>
                  </div>
                )}
              </div>
              <button
                type="button"
                disabled={working}
                onClick={() => (updateMode ? updateYtdlp() : download(d.name))}
                className={`flex-shrink-0 px-3.5 py-1.5 rounded-lg text-[12.5px] font-medium tracking-wide transition-colors
                            ${working
                              ? "text-white/55 bg-white/[0.04] border border-white/8 cursor-progress"
                              : "text-ln-accent bg-ln-accent/15 border border-ln-accent/35 hover:bg-ln-accent/25 hover:border-ln-accent/55"}`}
              >
                {downloading
                  ? "Downloading…"
                  : isYtdlp && ytdlpUpdating
                    ? "Checking…"
                    : updateMode
                      ? "Update now"
                      : installed ? "Re-download" : "Download"}
              </button>
            </div>
          );
        })}
      </div>

      {/* Mounted at all times, so a failed download or update is announced. */}
      <div role="alert" aria-live="assertive">
        {error && (
          <p className="text-amber-300/90 text-[12px] leading-snug mt-3">{error}</p>
        )}
      </div>
    </div>
  );
}
