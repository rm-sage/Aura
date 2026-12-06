// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The catalog card right-click menu: the "aura:card-context" listener that
// builds the menu from the library and the session and opens it.
//
// The lines below were moved verbatim out of App.tsx (the App split, 2026-12).
// App calls this hook at the exact position the code used to sit, so every
// hook it declares keeps its place in App's hook order and its effects keep
// their order relative to App's own. Inputs arrive as `ctx`, App's values
// from the same render, so each effect closes over exactly what it did inline;
// the dependency arrays are unchanged. State declared here is still App's
// state (a custom hook's state lives in its caller's fiber).

import { isAnimeMeta, markAnimeId } from "../aiometadata";
import { askConfirm } from "../ConfirmDialog";
import { type ContextMenuItem, openContextMenu } from "../ContextMenu";
import { openSourceLink, sourcesForMeta } from "../externalSources";
import { showFlyUpToast } from "../FlyUpToast";
import { type UserSession } from "../LoginView";
import {
  getManualWatchedState, setManualWatchedMany, setManualWatchedState,
} from "../manualWatched";
import { getMetaDetailFallback, peekCachedDetailById } from "../metaCache";
import { type AddonEntry, isVideoAired, type LibraryItem, type MetaPreview } from "../types";
import { getWatchState, startVote } from "../watchTogether/store";
import { useEffect } from "react";

export interface CardContextMenuCtx {
  addons: AddonEntry[];
  handleLibraryToggle: (meta: MetaPreview, originPoint?: { x: number; y: number; } | undefined) => Promise<void>;
  library: LibraryItem[];
  session: UserSession | null;
}

export function useCardContextMenu(ctx: CardContextMenuCtx) {
  const {
    addons, handleLibraryToggle, library, session,
  } = ctx;
  // ── Card right-click - listens for "aura:card-context" events fired by
  //     CatalogCard / ContinueWatchingCard / PosterCard. App builds the menu
  //     items here because only it knows the library state and the session.
  useEffect(() => {
    console.info("[ctx] App card-context listener installed");
    const onCardContext = (e: Event) => {
      const ev = e as CustomEvent<{
        meta: MetaPreview;
        x: number;
        y: number;
        /** Where the right-click originated. Drives the menu mix -
         *  CW cards show "Remove from Continue Watching" instead of
         *  "Remove from Library". */
        source?: "cw" | "catalog" | "library";
        /** Raw library item - only present for cw/library card sources;
         *  used by the CW-clear handler to write the rewind state. */
        item?: LibraryItem;
      }>;
      const { meta, x, y, source, item } = ev.detail;
      console.info(
        `[ctx] App received card-context: ${meta.media_type}:${meta.id} "${meta.name}" @ (${x},${y}) source=${source ?? "default"}`,
      );
      const inLib = library.some((i) => i.id === meta.id && !i.removed);
      // Anime detection at right-click time: a stripped library / CW
      // preview often lacks the genres isAnimeMeta needs, but the hover
      // panel / CW / Calendar usually warmed metaCache for this id
      // already. Consult that cached detail (genres / language / mal·
      // kitsu·anidb ids) synchronously, and persist a positive via
      // markAnimeId so a later cold-cache right-click still resolves -
      // that also makes sourcesForMeta's own isAnimeMeta hit the cache.
      const cachedDetail = peekCachedDetailById(meta.id);
      const isAnime =
        isAnimeMeta(meta) ||
        (cachedDetail != null &&
          (cachedDetail.mal_id != null ||
            cachedDetail.kitsu_id != null ||
            cachedDetail.anidb_id != null ||
            isAnimeMeta({
              media_type: cachedDetail.media_type,
              id: cachedDetail.id,
              genres: cachedDetail.genres,
              original_language: cachedDetail.original_language,
              production_countries: cachedDetail.production_countries,
            })));
      if (isAnime) markAnimeId(meta.id);
      console.info(
        `[anime] check id=${meta.id} type=${meta.media_type} ` +
          `genres=${JSON.stringify(meta.genres ?? [])} → ${isAnime ? "ANIME" : "non-anime"}`,
      );

      const items: ContextMenuItem[] = [];

      // ── "Open in…" submenu ─────────────────────────────────────────
      // Collapses every external-source link into one parent row that
      // expands on hover. Anime metas surface AniList / MAL / Kitsu;
      // everything else surfaces IMDb / TMDB / RT / Metacritic
      // / Letterboxd (movies-only).
      // Hand the richer anime verdict AND the cached detail down: the detail
      // carries mal / kitsu / tmdb ids, which is what turns most of these rows
      // from a title search into a direct link to the title's own page. On a
      // cache miss it is simply null and each source falls back to search.
      const sources = sourcesForMeta(meta, { detail: cachedDetail, isAnime });
      if (sources.length > 0) {
        items.push({
          kind: "submenu",
          label: "Open in…",
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7zM19 19H5V5h7V3H5c-1.11 0-2 .9-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2v-7h-2v7z" />
            </svg>
          ),
          items: sources.map((s) => ({
            label: s.label,
            onClick: () => { void openSourceLink(s); },
          })),
        });
      }

      // ── Mark watched / in-progress / planned (4-state, manual) ──
      // The user can flip the same id between the four states. We
      // surface ALL state buttons so flipping doesn't require an
      // extra click - clicking "Mark as Watched" on an already-
      // watched item flips it back to null.
      const manualState = getManualWatchedState(meta.id);
      const isWatched   = manualState === "watched";
      const isProgress  = manualState === "in-progress";
      const isPlanned   = manualState === "planned";
      items.push({
        kind: "action",
        label: isWatched ? "Unmark Watched" : "Mark as Watched",
        tone: "success",
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
          </svg>
        ),
        onClick: () => {
          const next = isWatched ? null : "watched";
          // Series-level flip is synchronous so the UI updates
          // instantly. For series, also fan out to every episode under
          // the title so the detail-page episode rows + Continue
          // Watching reflect the bulk change. We fetch the meta detail
          // async to avoid blocking the menu close - episode marks
          // arrive a few hundred ms later when AIOMetadata's response
          // lands. Movies have no `videos[]` so the fan-out is a
          // no-op for them; gating on media_type avoids the round-trip
          // entirely.
          setManualWatchedState(meta.id, next);
          showFlyUpToast(
            next ? `Marked watched · ${meta.name}` : `Unmarked · ${meta.name}`,
            { x, y, tone: next ? "success" : "default" },
          );
          if (meta.media_type === "series" || meta.media_type === "anime") {
            void (async () => {
              try {
                const detail = await getMetaDetailFallback(addons, meta.media_type, meta.id);
                // When MARKING as watched, restrict the fan-out to
                // episodes that have actually aired. Without this
                // filter, a 52-video meta like Frieren (S3 not yet
                // fully aired) ends up with every future episode
                // green-checked. When UN-marking we don't filter -
                // the unmark needs to be able to reach any stale
                // future-episode marks a previous bug may have
                // written.
                const candidates = next === "watched"
                  ? (detail?.videos ?? []).filter(isVideoAired)
                  : (detail?.videos ?? []);
                const episodeIds = candidates
                  .map((v) => v.id)
                  .filter((id): id is string => typeof id === "string" && id.length > 0);
                if (episodeIds.length > 0) {
                  // setManualWatchedMany dedupes per-id no-ops, so an
                  // already-watched episode within the series doesn't
                  // generate a sync diff or a CHANGE_EVENT redraw.
                  setManualWatchedMany(episodeIds, next);
                }
              } catch {
                // Best-effort - if meta fetch fails, the series-level
                // mark stays but episode-level fan-out doesn't happen.
                // User can right-click in DetailView to mark individually.
              }
            })();
          }
        },
      });
      items.push({
        kind: "action",
        label: isProgress ? "Unmark In Progress" : "Mark as In Progress",
        tone: "warning",
        icon: (
          <span className="inline-block w-[10px] h-[10px] rounded-full bg-current" />
        ),
        onClick: () => {
          const next = isProgress ? null : "in-progress";
          setManualWatchedState(meta.id, next);
          showFlyUpToast(
            next ? `Marked in progress · ${meta.name}` : `Unmarked · ${meta.name}`,
            { x, y, tone: next ? "success" : "default" },
          );
        },
      });
      // Mark as Planned - only for catalog-level items (NOT episodes).
      // The right-click handler in App.tsx is wired by every card-level
      // surface (catalog/library/CW/search/hero); episodes use their
      // own handler in DetailView, so this branch is naturally
      // catalog-only. Marking as planned ALSO adds the item to the
      // user's library so the rest of Aura sees it.
      items.push({
        kind: "action",
        label: isPlanned ? "Unmark Planned" : "Mark as Planned",
        tone: "notice",
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z" />
          </svg>
        ),
        onClick: () => {
          const next = isPlanned ? null : "planned";
          setManualWatchedState(meta.id, next);
          showFlyUpToast(
            next ? `Added to Queue · ${meta.name}` : `Removed from Queue · ${meta.name}`,
            { x, y, tone: next ? "success" : "default" },
          );
          // Auto-add to library on planned. Skip when already in lib
          // to avoid the toggle's confirm-toast firing for a no-op.
          if (next === "planned" && session?.auth_key && !inLib) {
            handleLibraryToggle(meta);
          }
        },
      });

      // ── Vote to Watch (party only) ────────────────────────────────
      // Only present while connected to a watch party. Proposes a poll
      // for this title; the relay caps it at 3 concurrent (startVote also
      // pre-checks + surfaces the error). Title-level only (this listener
      // never fires for episode rows - those use DetailView's own menu).
      if (getWatchState().status === "connected") {
        items.push({
          kind: "action",
          label: "Vote to Watch",
          tone: "notice",
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M2 21h4V9H2v12zm20-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L13.17 1 6.59 7.59C6.22 7.95 6 8.45 6 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z" />
            </svg>
          ),
          onClick: () => {
            const ok = startVote({
              metaId: meta.id,
              mediaType: meta.media_type,
              title: meta.name,
              poster: meta.poster ?? null,
            });
            if (ok) showFlyUpToast(`Vote started · ${meta.name}`, { x, y, tone: "success" });
          },
        });
      }

      // ── Bottom-anchored danger row ────────────────────────────────
      // Always last, always preceded by a divider. Layout discipline
      // here is what stops the user mis-clicking destructive options
      // in muscle memory - you have to consciously skip past the
      // mark-watched group to reach the remove button.
      items.push({ kind: "divider" });
      // ── Reset Progress (round 12) ──────────────────────────────────
      // Stremio's "Rewind" on any card with a saved position (the poster's
      // progress bar, a CW member: CW membership IS timeOffset > 0). The
      // same `aura:cw-clear` path as the CW card's X: an optimistic zero in
      // `library` (LibraryContext, so every bar and mark drops at once) and
      // the raw snapshot, then libraryClearProgress writes the RAW records
      // with only timeOffset zeroed (video_id kept), so it syncs to every
      // Stremio client. A CW card already offers this as "Remove from
      // Continue Watching" below, so it is not offered twice there.
      // A removed record is skipped (LibraryContext drops it, so no bar or
      // mark shows for it). A finished position (ratio >= 0.9, the
      // LibraryContext watched rule) shows a watched check instead of a
      // bar, and the reset clears that check too (unless a hand-set watched
      // mark holds it): the hint says so.
      //
      // Gated behind askConfirm (user's call: the consequences reach past the
      // card). Every line of that dialog states what libraryClearProgress
      // really does: it zeroes ONLY state.timeOffset on the raw records and
      // writes them to the Stremio account (library_put), so `removed`,
      // `temp`, `video_id` (the episode the user was on, which also drives the
      // watched checks inferred for earlier episodes) and the hand-set
      // watched marks (manualWatched) all survive, and watch history is never
      // touched. Cancel takes focus, so Enter alone cancels; the event fires
      // only on an explicit confirm, once.
      const progressItem = item && !item.removed ? item : library.find((i) => i.id === meta.id && !i.removed);
      const savedOffset = progressItem?.state?.timeOffset;
      if (source !== "cw" && progressItem && typeof savedOffset === "number" && savedOffset > 0) {
        const savedDur = progressItem.state?.duration;
        const finished = typeof savedDur === "number" && savedDur > 0 && savedOffset / savedDur >= 0.9;
        const checkGoes = finished && !isWatched;
        const isSeries = progressItem.media_type !== "movie";
        const onEpisode = isSeries && typeof progressItem.state?.video_id === "string" && progressItem.state.video_id.length > 0;
        const points = [
          checkGoes
            ? "The saved playback position is cleared. You had reached the end, so the watched check on its art goes too."
            : finished
              ? "The saved playback position is cleared."
              : "The saved playback position is cleared and the progress bar disappears from its art.",
          "It leaves Continue Watching.",
          "The change is saved to your Stremio account, so the official Stremio apps and your other signed-in devices update too.",
        ];
        if (onEpisode) {
          points.push("Kept: watched episodes stay watched, and the episode you were on stays your place in the series. It will play from the start.");
        } else if (isSeries) {
          points.push("Kept: episodes you marked as watched stay watched.");
        }
        items.push({
          kind: "action",
          label: "Reset Progress",
          hint: checkGoes
            ? "Clears the saved position (Stremio's Rewind): the watched check goes and the title leaves Continue Watching."
            : "Clears the saved position (Stremio's Rewind): the progress bar goes and the title leaves Continue Watching.",
          disabled: !session,
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z" />
            </svg>
          ),
          onClick: () => {
            void askConfirm({
              title: `Reset progress for ${meta.name}?`,
              message: "Aura forgets where you stopped watching. Here is what happens:",
              points,
              detail: "Your Library and watch history are not changed. The cleared position cannot be brought back.",
              confirmLabel: "Reset Progress",
              tone: "danger",
              defaultFocus: "cancel",
            }).then((ok) => {
              if (!ok) return;
              window.dispatchEvent(new CustomEvent("aura:cw-clear", { detail: { item: progressItem } }));
              showFlyUpToast(`Progress reset · ${meta.name}`, { x, y, tone: "success" });
            });
          },
        });
      }
      if (source === "cw" && item) {
        items.push({
          kind: "action",
          label: "Remove from Continue Watching",
          tone: "danger",
          onClick: () => window.dispatchEvent(new CustomEvent("aura:cw-clear", { detail: { item } })),
        });
      } else {
        items.push({
          kind: "action",
          label: inLib ? "Remove from Library" : "Add to Library",
          tone: inLib ? "danger" : "default",
          disabled: !session,
          onClick: () => handleLibraryToggle(meta, { x, y }),
        });
      }

      openContextMenu(x, y, items);
    };
    window.addEventListener("aura:card-context", onCardContext);
    return () => window.removeEventListener("aura:card-context", onCardContext);
  }, [library, session, handleLibraryToggle]);
}
