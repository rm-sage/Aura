// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Deep-link routing: the Tauri `deep-link` event (aura:// and stremio://
// urls) to the AniList / Simkl OAuth landing, search and detail routes.
//
// The lines below were moved verbatim out of App.tsx (the App split, 2026-12).
// App calls this hook at the exact position the code used to sit, so every
// hook it declares keeps its place in App's hook order and its effects keep
// their order relative to App's own. Inputs arrive as `ctx`, App's values
// from the same render, so each effect closes over exactly what it did inline;
// the dependency arrays are unchanged. State declared here is still App's
// state (a custom hook's state lives in its caller's fiber).

import { showAppToast } from "../AppToast";
import { type NavView } from "../NavSidebar";
import { isScrobbleService, SCROBBLE_LABELS } from "../scrobbleConn";
import { type MetaPreview } from "../types";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { type Dispatch, type SetStateAction, useEffect } from "react";
import type { CatalogTarget } from "./appHelpers";

export interface DeepLinkRoutingCtx {
  openDetail: (meta: MetaPreview) => void;
  setActiveCatalog: Dispatch<SetStateAction<CatalogTarget | null>>;
  setActiveView: Dispatch<SetStateAction<NavView>>;
  setDeepLinkSearch: Dispatch<SetStateAction<string | null>>;
}

export function useDeepLinkRouting(ctx: DeepLinkRoutingCtx) {
  const {
    openDetail, setActiveCatalog, setActiveView, setDeepLinkSearch,
  } = ctx;
  // ── Deep-link routing ──
  // Rust emits the `deep-link` Tauri event for both `aura://` and
  // `stremio://` protocol URLs. Routes:
  //   aura://search?q=<query>             → navigate to Home and run a search
  //   stremio://detail/<type>/<id>        → open the matching DetailView
  //   aura://detail/<type>/<id>           → same (alias)
  useEffect(() => {
    const p = listen<string>("deep-link", ({ payload }) => {
      try {
        const url = new URL(payload);
        // OAuth callback from the VPS proxy at aura.animasec.dev. The
        // proxy exchanges the provider's authorization code for an
        // access_token (using the client_secret it holds), then
        // redirects the browser at `aura://oauth/anilist?...`
        // with the token + refresh + expires + username in query
        // params. We persist the token via the Tauri command and
        // surface a toast so the user knows the connection landed.
        // Simkl arrives here too, as `aura://oauth/simkl?...`, re-emitted
        // by the loopback listener after IT exchanged the code (PKCE, no
        // proxy). Its `expires` is absolute unix seconds, the same unit
        // the proxy sends for AniList, so it is stored as is.
        if (url.hostname === "oauth") {
          const service = url.pathname.replace(/^\//, "").toLowerCase();
          if (!isScrobbleService(service)) return;
          const access_token  = url.searchParams.get("token");
          const refresh_token = url.searchParams.get("refresh");
          const expiresStr    = url.searchParams.get("expires");
          const username      = url.searchParams.get("user");
          if (!access_token) {
            showAppToast(`${service} OAuth callback missing token`, { duration: 5000 });
            return;
          }
          // Recover the scope SettingsView stashed under the per-
          // provider pending slot when the user clicked Connect.
          // The proxy's deep-link doesn't round-trip any
          // identifier, so this slot is the only way to know which
          // Stremio account to write the token under. Falling back
          // to "guest" covers edge cases (manual nav to
          // aura://oauth/..., user restarted Aura mid-flow) without
          // dropping the token.
          const stashKey   = `aura:oauth:pending:${service}`;
          const stateScope = sessionStorage.getItem(stashKey) ?? "guest";
          sessionStorage.removeItem(stashKey);
          const expires_at = expiresStr ? Number(expiresStr) : null;
          invoke("set_scrobble_auth_token", {
            service,
            scope: stateScope,
            accessToken:  access_token,
            refreshToken: refresh_token ?? null,
            expiresAt:    Number.isFinite(expires_at) ? expires_at : null,
            username:     username ?? null,
          })
            .then(() => {
              showAppToast(
                `Connected to ${SCROBBLE_LABELS[service]}` +
                (username ? ` as ${username}` : ""),
                { duration: 4000 },
              );
              window.dispatchEvent(new CustomEvent("aura:scrobble-auth-changed", { detail: { service } }));
            })
            .catch((err) => {
              showAppToast(`${service} token store failed: ${String(err)}`, { duration: 6000 });
            });
          return;
        }
        if (url.hostname === "search") {
          const q = url.searchParams.get("q") ?? "";
          if (q) {
            setActiveView("home");
            setActiveCatalog(null);
            setDeepLinkSearch(q);
          }
          return;
        }
        if (url.hostname === "detail") {
          // Stremio's canonical detail URL is /detail/<type>/<id>; the
          // `id` may itself contain colons (e.g. `tt0903747:1:5` for an
          // episode), but pathname.split('/') tolerates that - the path
          // is `/series/tt0903747` not `/series/tt0903747:1:5` because
          // Stremio strips the episode segment before routing the
          // detail page. Anything past the second segment is ignored.
          const parts = url.pathname.split("/").filter(Boolean);
          const type = parts[0];
          const id   = parts[1];
          if (!type || !id) return;
          // Build a minimal MetaPreview stub - DetailView fetches the
          // full meta-detail itself, so the missing poster / name etc.
          // get filled in within ~100 ms after the detail mounts.
          // Closing detail and re-opening with new state in the same
          // tick would race with the fade-out animation; setSelectedMeta
          // alone handles the swap cleanly because the close handler
          // resets state to null first when detail closes.
          setActiveView("home");
          setActiveCatalog(null);
          openDetail({
            id,
            name: "",
            media_type: type,
            poster: null,
            background: null,
            fanart: null,
            backdrop: null,
            logo: null,
            release_info: null,
            description: null,
            imdb_rating: null,
          } as MetaPreview);
        }
      } catch {}
    });
    return () => { p.then((fn) => fn()).catch(() => {}); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}
