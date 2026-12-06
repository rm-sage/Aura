// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// App version and auto-updater constants (moved verbatim out of App.tsx).


/** Current app version - kept in sync with package.json by hand. Read by
 *  the auto-updater on every Home visit (debounced to 1×/5min) to compare
 *  against the latest GitHub release tag. Sourced from `package.json`'s
 *  `version` field via the `VITE_APP_VERSION` define wired in
 *  vite.config.ts, so it stays in sync with every version bump without
 *  needing two extra Edit calls per release. Previously a hardcoded
 *  string here - that drifted from package.json once (constant got
 *  pre-bumped to a release that hadn't shipped yet, so binaries built in
 *  the interim believed they were already on the new version and the
 *  in-app "up to date" check silently stopped working). */
export const APP_VERSION = (import.meta.env.VITE_APP_VERSION as string | undefined) ?? "0.0.0";

/** The version as SHOWN (Settings > About, the DevConsole `version` command):
 *  APP_VERSION plus the dev server's build tag, e.g. "2.4.1-dev.3+282e962.dirty".
 *  Never compare or report this one: the updater and Sentry use APP_VERSION. */
export const APP_DISPLAY_VERSION = import.meta.env.VITE_APP_BUILD_TAG
  ? `${APP_VERSION}-${import.meta.env.VITE_APP_BUILD_TAG}`
  : APP_VERSION;

/** localStorage key for the most recent release tag the user has dismissed
 *  to the notifications bell. The auto-updater popup re-fires only when
 *  a NEWER tag is detected. Keep the key string in sync with the bell
 *  implementation - both halves read/write this same key. */
export const UPDATE_DISMISSED_KEY = "aura:update:dismissed-version";

/** Min interval between GitHub release polls. The check runs on entry to
 *  the Home view; this guard prevents a tab-flick spamming the API. */
export const UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000;
