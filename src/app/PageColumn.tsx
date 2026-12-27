// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The page column App renders under the player (moved verbatim out of
// App.tsx).

import { memo, type ReactNode } from "react";
import type { NavView } from "../NavSidebar";
import HomeView from "../views/HomeView";
import {
  AddonsView, AiringView, CalendarView, DiscoverView, HistoryView, LibraryView, LiveView, QueueView,
  SettingsView, useShownPage,
} from "../lazyViews";
import type { AddonEntry, LibraryItem, MetaPreview } from "../types";
import type { UserSession } from "../LoginView";
import { useLibraryPerRead } from "./libraryReads";


type PageViewProps<C> = C extends (props: infer P) => unknown ? P : never;

interface PageColumnProps {
  activeView: NavView;
  covered: boolean;
  playerActive: boolean;
  heroPaused: boolean;
  addons: AddonEntry[];
  session: UserSession | null;
  library: LibraryItem[];
  libraryKnown: boolean;
  libraryLoadFailed: boolean;
  homeResetKey: number;
  deepLinkSearch: string | null;
  onDeepLinkConsumed: () => void;
  onSelectMeta: (meta: MetaPreview) => void;
  onSelectFromCW: (meta: MetaPreview) => void;
  onRetryLoad: () => void;
  onRemoveItem: PageViewProps<typeof LibraryView>["onRemoveItem"];
  onAutoRemoveSweep: PageViewProps<typeof LibraryView>["onAutoRemoveSweep"];
  onAddonAdd: PageViewProps<typeof AddonsView>["onAdd"];
  onAddonRemove: PageViewProps<typeof AddonsView>["onRemove"];
  onAddonRefreshed: PageViewProps<typeof AddonsView>["onRefreshed"];
  onAddonsReorder: PageViewProps<typeof AddonsView>["onReorder"];
  onAccountChanged: PageViewProps<typeof AddonsView>["onAccountChanged"];
  isAddonListSynced: PageViewProps<typeof AddonsView>["isAddonListSynced"];
  currentSession: PageViewProps<typeof AddonsView>["currentSession"];
  onLoginSuccess: PageViewProps<typeof AddonsView>["onLoginSuccess"];
  onLogout: PageViewProps<typeof AddonsView>["onLogout"];
  onSessionExpired: PageViewProps<typeof AddonsView>["onSessionExpired"];
  onPlayChannel: PageViewProps<typeof LiveView>["onPlayChannel"];
}

/** The library pages below re-check on every library read what the clock can
 *  change (Calendar and Airing refetch metas past their TTL, Library and Queue
 *  filter by air date). Home follows its stores and countdowns by itself. */
function PerLibraryRead({ library, children }: {
  library: LibraryItem[];
  children: (library: LibraryItem[]) => ReactNode;
}) {
  return children(useLibraryPerRead(library));
}

/** While a video plays, the page column stays mounted (hidden) under the
 *  player, and App re-renders on every playback position tick (~30x/sec,
 *  usePlayback's `time`). Every page but Home re-rendered with it, so playing
 *  something opened from Library, Calendar, Queue, Discover or Live re-ran
 *  that whole page for the length of the video. Skipped ONLY while playing
 *  and only when every prop is identical (the callbacks App passes are
 *  stable); outside playback it re-renders exactly as before, so nothing a
 *  page shows can go stale. A page's own state, contexts and stores still
 *  re-render it directly. */
function samePageColumnProps(a: PageColumnProps, b: PageColumnProps): boolean {
  if (!a.playerActive || !b.playerActive) return false;
  for (const k of Object.keys(b) as (keyof PageColumnProps)[]) {
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}

const PageColumn = memo(function PageColumn({
  activeView, covered, playerActive, heroPaused, addons, session, library,
  libraryKnown, libraryLoadFailed, homeResetKey, deepLinkSearch, onDeepLinkConsumed,
  onSelectMeta, onSelectFromCW, onRetryLoad, onRemoveItem, onAutoRemoveSweep,
  onAddonAdd, onAddonRemove, onAddonRefreshed, onAddonsReorder, onAccountChanged,
  isAddonListSynced, currentSession, onLoginSuccess, onLogout, onSessionExpired,
  onPlayChannel,
}: PageColumnProps) {
  // Lags activeView only while that page's chunk is still loading (a click in
  // the first moments after launch): the old page stays up until then.
  const shown = useShownPage(activeView);
  // `key={shown}` is what makes the fade replay: only one view is
  // mounted at a time and switching already unmounts the old one, so the key
  // changes nothing structurally, it just gives the wrapper a fresh identity
  // per view so the enter animation re-triggers. .aura-view-enter is
  // opacity-only ON PURPOSE - see the note on it in App.css before adding any
  // transform here.
  return (
    <div
      key={shown}
      className="aura-view-enter flex-1 flex flex-col min-w-0 overflow-hidden"
      // Home reaches up through the body's 12 px top padding to the title
      // bar (HomeView adds the 12 px back inside): its page scrolls UNDER the
      // floating search bar, and clipped 12 px short of the title bar it left
      // a band of bare background there whenever the hero or a row scrolled
      // up (2026-11-25, the user: "a thin bar under the window title bar
      // that's persistently there").
      style={shown === "home" ? { marginTop: -12 } : undefined}
      data-glass-covered={covered ? "" : undefined}
    >
      {shown === "home" && (
        <HomeView
          addons={addons}
          session={session}
          library={library}
          onSelectMeta={onSelectMeta}
          onSelectFromCW={onSelectFromCW}
          resetKey={homeResetKey}
          externalQuery={deepLinkSearch}
          onExternalQueryConsumed={onDeepLinkConsumed}
          heroPaused={heroPaused}
        />
      )}
      {shown === "library" && (
        <PerLibraryRead library={library}>
          {(rows) => (
            <LibraryView
              library={libraryKnown ? rows : undefined}
              loadFailed={libraryLoadFailed}
              onRetryLoad={onRetryLoad}
              session={session}
              onSelectMeta={onSelectMeta}
              onRemoveItem={onRemoveItem}
              onAutoRemoveSweep={onAutoRemoveSweep}
            />
          )}
        </PerLibraryRead>
      )}
      {shown === "addons" && (
        <AddonsView
          addons={addons}
          session={session}
          onAdd={onAddonAdd}
          onRemove={onAddonRemove}
          onRefreshed={onAddonRefreshed}
          onReorder={onAddonsReorder}
          onAccountChanged={onAccountChanged}
          isAddonListSynced={isAddonListSynced}
          currentSession={currentSession}
          onLoginSuccess={onLoginSuccess}
          onLogout={onLogout}
          onSessionExpired={onSessionExpired}
        />
      )}
      {shown === "discover" && (
        <DiscoverView addons={addons} onSelectMeta={onSelectMeta} />
      )}
      {shown === "live" && (
        <LiveView
          active={shown === "live"}
          playerActive={playerActive}
          onPlayChannel={onPlayChannel}
        />
      )}
      {shown === "calendar" && (
        <PerLibraryRead library={library}>
          {(rows) => <CalendarView library={rows} addons={addons} onSelectMeta={onSelectMeta} />}
        </PerLibraryRead>
      )}
      {shown === "history" && (
        <HistoryView onSelectMeta={onSelectMeta} />
      )}
      {shown === "queue" && (
        <PerLibraryRead library={library}>
          {(rows) => (
            <QueueView
              library={rows}
              libraryLoaded={libraryKnown && !libraryLoadFailed}
              loadFailed={libraryLoadFailed}
              onRetryLoad={onRetryLoad}
              addons={addons}
              onSelectMeta={onSelectMeta}
            />
          )}
        </PerLibraryRead>
      )}
      {shown === "airing" && (
        <PerLibraryRead library={library}>
          {(rows) => <AiringView library={rows} addons={addons} onSelectMeta={onSelectMeta} />}
        </PerLibraryRead>
      )}
      {shown === "settings" && (
        <SettingsView addons={addons} session={session} />
      )}
    </div>
  );
}, samePageColumnProps);
export default PageColumn;
