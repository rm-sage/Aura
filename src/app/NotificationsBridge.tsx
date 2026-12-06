// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { memo, useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { useNotifications } from "../NotificationsContext";
import NotificationsScanner from "../NotificationsScanner";
import { showAppToast } from "../AppToast";
import { isNewer } from "../updater";
import { useWindowHidden } from "../windowVisibility";
import { useScrobbleAuthAlerts } from "../useScrobbleAuthAlerts";
import { useHdrPassthroughOffer } from "../useHdrPassthroughOffer";
import { useMaterialNotice } from "../useMaterialNotice";
import { useAudioOrderNotice } from "../useAudioOrderNotice";
import {
  SCROBBLE_ONBOARDING_SUBTITLE, connectedServices, useScrobbleConnections,
} from "../scrobbleConn";
import type { LibraryItem } from "../types";
import { APP_VERSION } from "./appVersion";


// ---------------------------------------------------------------------------
// NotificationsBridge - thin component rendered INSIDE NotificationsProvider
// so it can call useNotifications() to push entries from external events.
//
// Two responsibilities:
//   1. Listen for `aura:update-dismissed-to-bell` (fired by UpdatePopup's
//      Dismiss handler above) and add a kind:'update' notification.
//   2. Listen for `aura:open-meta` (fired by NotificationsPanel row clicks)
//      and route to the App's openDetail via the parent prop.
//   3. Mount the NotificationsScanner - it has to live inside the provider
//      so its useNotifications() hook can resolve the context.
// ---------------------------------------------------------------------------

// Memoized: rendered by App, which re-renders on every playback tick, while
// every prop it takes is stable through playback.
const NotificationsBridge = memo(function NotificationsBridge({
  library, authKey, popupSuppressed, hdrOfferEligible,
  onOpenMeta,
}: {
  library: LibraryItem[];
  /** First-12-char prefix is derived inside the alerts hook; pass the
   *  raw auth_key (or null when signed out / guest). */
  authKey: string | null;
  /** True while the rail is not visible (a Detail page, playback, the
   *  wizard, the landing screen, the login modal, the boot splash: see the
   *  call site). With the window hidden (read here) it is forwarded to
   *  NotificationsContext, which holds the arrival bubble until then. */
  popupSuppressed: boolean;
  /** The app is past the landing screen and the setup wizard, so the
   *  one-time HDR offer (useHdrPassthroughOffer), the new look options
   *  notice (useMaterialNotice) and the audio order notice
   *  (useAudioOrderNotice) may run. */
  hdrOfferEligible: boolean;
  onOpenMeta: (metaId: string, mediaType?: string, videoId?: string) => void;
}) {
  const { addNotification, setPopupHold, notifications, dismissNotification, dismissDevTests } = useNotifications();

  // Stale-update-notification cleanup. A `kind: "update"` entry with
  // `data.tagName === "v0.6.11"` is dead weight once the user is
  // already running 0.6.11+ - it would suggest "click to install a
  // version you already have." Sync replicates these entries across
  // devices, so a manual install on one device (which never went
  // through the dismiss-to-bell handler) leaves an orphan on the
  // others until something prunes. Runs on mount and on the
  // notifications array change so a freshly-pulled stale entry from
  // the cloud also gets cleared.
  useEffect(() => {
    for (const n of notifications) {
      if (n.kind !== "update") continue;
      const tag = (n.data?.tagName as string | undefined) ?? "";
      if (!tag) continue;
      // isNewer normalises the leading "v" + strips pre-release
      // suffixes, so vX.Y.Z and X.Y.Z compare cleanly.
      if (!isNewer(tag, APP_VERSION)) {
        dismissNotification(n.id);
      }
    }
  }, [notifications, dismissNotification]);
  // Mirror the prop into the context whenever it flips. Doing this
  // here (inside the provider tree) is the only way App.tsx can
  // reach setPopupHold without lifting the provider above
  // App's hook chain. The window being hidden (tray, minimized) holds it
  // too, read here so only this memoized bridge re-renders on the flip: a
  // bubble that played out in the tray retracted unseen.
  const windowHidden = useWindowHidden();
  useEffect(() => {
    setPopupHold(windowHidden ? "window" : popupSuppressed ? "page" : "none");
  }, [popupSuppressed, windowHidden, setPopupHold]);
  // Scrobble-auth bell alerts: surfaces expired AniList / Simkl tokens
  // in the bell so the user notices without opening Settings. Mounted
  // here (inside NotificationsProvider) so its useNotifications() call
  // resolves the context. The earlier App-body placement crashed at
  // first render - the provider hadn't been entered yet.
  useScrobbleAuthAlerts(authKey);
  useHdrPassthroughOffer(hdrOfferEligible);
  useMaterialNotice(hdrOfferEligible);
  // The one-time audio order repair's notice (with Undo), same gate.
  useAudioOrderNotice(hdrOfferEligible);

  // aura:update-dismissed-to-bell - owned by another agent's auto-updater.
  // Detail shape is documented in NotificationsContext: { tagName, htmlUrl,
  // body, publishedAt }.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        tagName?: string;
        htmlUrl?: string;
        body?: string;
        publishedAt?: string;
      } | undefined;
      if (!detail || typeof detail.tagName !== "string") return;
      addNotification({
        // ID keyed on tagName so the same release can't get added twice if
        // the user dismisses the popup, the bell, then encounters the same
        // tag again on a re-poll.
        id: `update:${detail.tagName}`,
        kind: "update",
        title: `Aura update available: ${detail.tagName}`,
        subtitle: "Click to download from GitHub",
        data: {
          tagName:     detail.tagName,
          htmlUrl:     detail.htmlUrl ?? "",
          body:        detail.body ?? "",
          publishedAt: detail.publishedAt ?? "",
        },
      });
    };
    window.addEventListener("aura:update-dismissed-to-bell", handler);
    return () => window.removeEventListener("aura:update-dismissed-to-bell", handler);
  }, [addNotification]);

  // aura:notify-scrobble-onboarding: fired by OnboardingView's finish ONLY
  // on the FIRST completion, when the wizard's tracking step was never
  // reached and no scrobble service is connected (guests included). A
  // one-time bell entry pointing at Settings > Scrobbling. Stable id makes
  // a re-fire on rapid remount idempotent.
  useEffect(() => {
    const onPing = () => {
      addNotification({
        id: "notice:scrobble-onboarding",
        kind: "notice",
        title: "Track your watch history",
        subtitle: SCROBBLE_ONBOARDING_SUBTITLE,
        data: { settingsSection: "sec-scrobble" },
      });
    };
    window.addEventListener("aura:notify-scrobble-onboarding", onPing);
    return () => window.removeEventListener("aura:notify-scrobble-onboarding", onPing);
  }, [addNotification]);
  // ...and it goes away once any service is connected: a sign-in still
  // pending when the wizard finished, a connection snapshot that had not
  // resolved yet at Finish, or a connection made later from Settings.
  const scrobbleConn = useScrobbleConnections();
  const anyScrobbleConnected = connectedServices(scrobbleConn).length > 0;
  useEffect(() => {
    if (!anyScrobbleConnected) return;
    if (notifications.some((n) => n.id === "notice:scrobble-onboarding")) {
      dismissNotification("notice:scrobble-onboarding");
    }
  }, [anyScrobbleConnected, notifications, dismissNotification]);

  // aura:script-fallback - fired by the Rust player::init_mpv when its
  // first init attempt fails and the retry-without-script succeeds. We
  // surface this as a one-time amber warning in the bell PLUS a top-
  // center toast so the user knows immediately. The notification is
  // dismissable like every non-update kind.
  useEffect(() => {
    const tauriListen = listen<{ feature?: string; reason?: string }>(
      "aura:script-fallback",
      ({ payload }) => {
        const feature = payload?.feature ?? "Optional script";
        const reason  = payload?.reason  ?? "unknown error";
        const subtitle =
          `${feature} couldn't be loaded into MPV. Aura started without it. ` +
          `OP/ED auto-skip will be inactive for this session. ` +
          `Restart Aura to retry. (Detail: ${reason})`;
        addNotification({
          // Stable id so a re-fire in the same session doesn't double-up.
          id: `warning:script-fallback`,
          kind: "warning",
          title: `${feature} unavailable`,
          subtitle,
        });
        showAppToast(`${feature} unavailable; see notifications bell for details`, {
          tone: "danger",
          duration: 6000,
        });
      },
    );
    return () => { tauriListen.then((unlisten) => unlisten()).catch(() => {}); };
  }, [addNotification]);

  // aura:open-meta - fired by NotificationsPanel row clicks. The detail
  // payload is `{ metaId, videoId?, mediaType? }`. We thread `videoId` through
  // so an episode-release notification lands on the right season and scrolls
  // to + rings that episode (onOpenMeta sets the season/scroll hint AND the
  // notification-only selection ring).
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        metaId?: string;
        mediaType?: string;
        videoId?: string;
      } | undefined;
      if (!detail?.metaId) return;
      onOpenMeta(detail.metaId, detail.mediaType, detail.videoId);
    };
    window.addEventListener("aura:open-meta", handler);
    return () => window.removeEventListener("aura:open-meta", handler);
  }, [onOpenMeta]);

  // aura:notify-force - DevConsole `notifysend` path (bursts and `notifysend <tt id>`). Bypasses
  // the scanner + cloud entirely and pushes a synthesized notification
  // through addNotification directly. Detail shape mirrors what the
  // scanner would emit: { id, kind, title, subtitle?, data? }. Used to
  // validate the bell/popup pipeline end-to-end when the cloud signal
  // is empty (or the user just wants to see the UI fire).
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        id?: string;
        kind?: "release" | "episode" | "notice" | "success" | "warning" | "error";
        title?: string;
        subtitle?: string;
        data?: Record<string, unknown>;
      } | undefined;
      if (!detail?.id || !detail.kind || !detail.title) return;
      addNotification({
        id:       detail.id,
        kind:     detail.kind,
        title:    detail.title,
        subtitle: detail.subtitle,
        data:     detail.data,
      });
    };
    window.addEventListener("aura:notify-force", handler);
    return () => window.removeEventListener("aura:notify-force", handler);
  }, [addNotification]);

  // aura:notify-dev-clear - DevConsole `notifysend clear`. Removes every test
  // notification (`notifysend`, ids under DEV_NOTIF_PREFIX) and nothing else,
  // in one pass (dismissDevTests) so a waiting bubble and its folded arrivals,
  // the ones the caps already dropped included, lose them too. `detail.reply`
  // receives how many list entries were removed.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as { reply?: (removed: number) => void } | undefined;
      const removed = dismissDevTests();
      detail?.reply?.(removed);
    };
    window.addEventListener("aura:notify-dev-clear", handler);
    return () => window.removeEventListener("aura:notify-dev-clear", handler);
  }, [dismissDevTests]);

  return (
    <NotificationsScanner
      library={library}
    />
  );
});
export default NotificationsBridge;
