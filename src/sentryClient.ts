// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The Sentry SDK (about 240 KB, mostly replay) in its own chunk. main.tsx
// imports this module only after its dev gate and the user's consent, so
// everyone else never loads it. Named imports: a dynamic import of the package
// itself would keep all of it.

import {
  browserTracingIntegration, captureConsoleIntegration, init, replayIntegration,
} from "@sentry/react";

export function startSentry(dsn: string): void {
  init({
    dsn,
    // ── Privacy ────────────────────────────────────────────────────
    // SDK-level: no automatic PII attachment.
    // Server-level: pair this with the project-level "Prevent
    // Storing of IP Addresses" toggle in Sentry → Settings →
    // Security & Privacy.
    sendDefaultPii: false,

    // ── Breadcrumb cap (RAM) ──────────────────────────────────────
    // Default is ~100 breadcrumbs retained in memory per session.
    // Aura is a multi-hour app whose console capture (warn/error) +
    // fetch/navigation auto-instrumentation churn breadcrumbs steadily
    // - 30 keeps enough lead-up context for a crash without the
    // long-session bloat.
    maxBreadcrumbs: 30,

    // ── Tracing (performance) ─────────────────────────────────────
    // 10 % of events get a transaction trace attached. Tauri's IPC
    // bridge makes most "spans" worth tracing local: set higher if
    // you want to debug a specific UI hot path, or 0 to disable
    // entirely. browserTracingIntegration auto-instruments fetch /
    // history navigations.
    tracesSampleRate: 0.1,
    integrations: [
      browserTracingIntegration(),
      // Replay: records DOM mutations + network metadata so an
      // Issue can be played back as a video. Heavy masking by
      // default (every text node redacted, every input blocked) so
      // a session replay never exfiltrates a real password or
      // stream URL. Sent only with an error (sample rates below).
      replayIntegration({
        maskAllText:  true,
        blockAllMedia: true,
      }),
      // Console capture → Sentry Issues / Logs. Capped to `error`
      // and `warn` deliberately: at `info`/`debug` every routine
      // breadcrumb (e.g. `[release-search] batch n=120 …`,
      // `[library-sync] focus → loadLibrary`) becomes its own
      // Sentry event and floods Issues with non-actionable noise.
      // Anything genuinely worth tracking should be logged at
      // `error` or `warn` at the call site instead.
      captureConsoleIntegration({
        levels: ["error", "warn"],
      }),
    ],

    // ── Replay sampling ───────────────────────────────────────────
    // Errors only (the user's call, 2026-12-26): no session is recorded
    // and uploaded just for being sampled. With the on-error rate above 0
    // the SDK still keeps about the last minute in memory in EVERY
    // session, so an error can be sent with its lead-up.
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 1.0,

    release: import.meta.env.VITE_APP_VERSION as string | undefined,
    beforeSend(event) {
      // Privacy clamp: Sentry's ingest server can derive an IP from
      // the inbound TCP connection independently of the SDK, so set
      // ip_address explicitly here so the server has nothing to
      // fall back on. Strip request + geo for the same reason.
      if (event.user) {
        event.user.ip_address = "0.0.0.0";
        delete event.user.email;
        delete event.user.username;
      } else {
        event.user = { ip_address: "0.0.0.0" };
      }
      delete event.request;
      if (event.contexts) {
        delete (event.contexts as Record<string, unknown>).geo;
      }
      return event;
    },
  });
}
