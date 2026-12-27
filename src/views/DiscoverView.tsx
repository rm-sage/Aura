// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AddonEntry, MetaPreview } from "../types";
import type { CatalogInfo } from "../CatalogPicker";
import ImageLoader from "../ImageLoader";
import { shrinkPoster } from "../posterSize";
import ErrorBoundary from "../ErrorBoundary";
import WatchedBadge from "../WatchedBadge";
import { FilterMenu, applyFilters, DEFAULT_FILTERS, type FilterState } from "../FilterBar";
import { useListDroplet } from "../glassListDroplet";
import { useHoverCardActivation } from "../useHoverCardActivation";
import { closeHoverNow } from "../catalogHoverStore";
import { useRowWindow } from "../useRowWindow";
import { PAGE_CONTENT_MAX_W } from "../pageLayout";
import { mayServe } from "../addonElection";
import { sheet } from "../glassSheet";

// ---------------------------------------------------------------------------
// DiscoverView — browse any addon's catalogs, including ones the addon has
// flagged "enabled but hidden from home" (the AIOMetadata convention plus
// every Stremio Discover-only catalog: required-without-default extras).
//
// Two pill dropdowns (Addon → Catalog) drive a Library-style poster grid.
// Selecting a catalog walks its pages (walkCatalog) for the maximum list the
// addon will produce, painting each page as it lands. Filter & sort sit in
// the same FilterBar sidebar that CatalogPageView uses, so any tweak there
// flows through here.
// ---------------------------------------------------------------------------

interface AddonManifest {
  name: string;
  catalogs: CatalogInfo[];
  has_search: boolean;
}

/** Composite key for a catalog: the bare `id` is NOT unique (Cinemeta
 *  exposes "top" / "year" / "imdbRating" for both movies and series),
 *  so combining `media_type` + `id` gives the disambiguator React needs
 *  for stable reconciliation in the dropdown options list. */
function catalogKey(c: { media_type: string; id: string }): string {
  return `${c.media_type}:${c.id}`;
}

// ---------------------------------------------------------------------------
// Catalog-item cache + last-selection memory (module-level → survives the
// view unmount/remount you get from navigating away and back, and a refresh
// that restores the Discover route; cleared on a full app restart). Without
// it, leaving Discover and returning re-fired the whole page walk every
// time — Home's rows stay warm, so this brings Discover to parity.
//
// Bounded + TTL per the project's cache discipline (never an unbounded Map).
// ---------------------------------------------------------------------------
interface DiscoverCacheEntry { items: MetaPreview[]; ts: number; }
const DISCOVER_TTL_MS = 30 * 60 * 1000;  // 30 min — Discover catalogs shift slowly
const DISCOVER_MAX_ENTRIES = 32;          // ≤32 catalogs × ≤100 metas → a few-MB ceiling
const discoverItemsCache = new Map<string, DiscoverCacheEntry>();

function discoverCacheKey(addonUrl: string, type: string, id: string): string {
  return `${addonUrl}::${type}::${id}`;
}
function getDiscoverItems(key: string): MetaPreview[] | null {
  const hit = discoverItemsCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts >= DISCOVER_TTL_MS) { discoverItemsCache.delete(key); return null; }
  return hit.items;
}
function putDiscoverItems(key: string, items: MetaPreview[]): void {
  discoverItemsCache.set(key, { items, ts: Date.now() });
  if (discoverItemsCache.size > DISCOVER_MAX_ENTRIES) {
    // Evict oldest-by-ts down to the cap.
    const ordered = [...discoverItemsCache.entries()].sort((a, b) => a[1].ts - b[1].ts);
    for (const [k] of ordered.slice(0, discoverItemsCache.size - DISCOVER_MAX_ENTRIES)) {
      discoverItemsCache.delete(k);
    }
  }
}

/** Items one catalog loads at most, and pages it may take to reach them. */
const CATALOG_TARGET = 100;
const CATALOG_MAX_PAGES = 10;

/** Load a catalog page by page, handing `onPage` the list so far after each
 *  one. Same rules as Rust's `fetch_catalog_paginated` (stremio.rs: the step is
 *  the first page's length; an empty page, a page of only repeats or a page
 *  shorter than the one before ends the list), walked here so a catalog of
 *  small pages shows its first one at once instead of after the last. */
async function walkCatalog(
  catalog: { addonUrl: string; catalogType: string; catalogId: string },
  cancelled: () => boolean,
  onPage: (items: MetaPreview[], done: boolean) => void,
): Promise<void> {
  const seen = new Set<string>();
  let items: MetaPreview[] = [];
  let step = CATALOG_TARGET;
  let prevLen = 0;
  for (let page = 0; page < CATALOG_MAX_PAGES; page++) {
    const got = await invoke<MetaPreview[]>("fetch_catalog", {
      ...catalog,
      skip: page === 0 ? undefined : page * step,
    });
    if (cancelled()) return;
    if (page === 0 && got.length > 0) step = Math.min(got.length, CATALOG_TARGET);
    const fresh = got.filter((m) => {
      const k = `${m.media_type}:${m.id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    items = [...items, ...fresh].slice(0, CATALOG_TARGET);
    const done = fresh.length === 0 || (page > 0 && got.length < prevLen)
      || items.length >= CATALOG_TARGET || page === CATALOG_MAX_PAGES - 1;
    prevLen = got.length;
    onPage(items, done);
    if (done) return;
  }
}

// Last (addon, catalog) the user viewed — restored on remount so Discover
// reopens where they left off. sessionStorage so an in-app navigation OR a
// route-restoring refresh both round-trip; cleared on app restart (matching
// the in-memory item cache's lifetime).
const DISCOVER_SEL_KEY = "aura:discover-selection:v1";
function loadDiscoverSelection(): { addonUrl: string | null; catalogId: string | null } {
  try {
    const raw = sessionStorage.getItem(DISCOVER_SEL_KEY);
    if (!raw) return { addonUrl: null, catalogId: null };
    const p = JSON.parse(raw);
    return {
      addonUrl:  typeof p?.addonUrl  === "string" ? p.addonUrl  : null,
      catalogId: typeof p?.catalogId === "string" ? p.catalogId : null,
    };
  } catch { return { addonUrl: null, catalogId: null }; }
}
function saveDiscoverSelection(addonUrl: string | null, catalogId: string | null): void {
  try { sessionStorage.setItem(DISCOVER_SEL_KEY, JSON.stringify({ addonUrl, catalogId })); }
  catch { /* sessionStorage unavailable / quota — selection memory is best-effort */ }
}

interface Props {
  addons: AddonEntry[];
  onSelectMeta?: (meta: MetaPreview) => void;
}

export default function DiscoverView(props: Props) {
  return (
    <ErrorBoundary scope="Discover">
      <DiscoverBody {...props} />
    </ErrorBoundary>
  );
}

function DiscoverBody({ addons, onSelectMeta }: Props) {
  // Only addons that can serve the `catalog` resource belong in the picker.
  // Stream-only addons (Torrentio etc.) have no catalogs to discover. The
  // shared gate matches case-insensitively and keeps an entry with no
  // recorded resources (a stale cache, not a proof of absence).
  const catalogAddons = useMemo(
    () => addons.filter((a) => mayServe(a, "catalog")),
    [addons],
  );

  // Restore the last-viewed (addon, catalog). The snapshot is read ONCE via
  // the lazy state initializer (no per-render sessionStorage cost); the
  // catalog hint lives in a ref so it can be consumed after the first restore.
  const [restored] = useState(loadDiscoverSelection);
  const pendingCatalogId = useRef(restored.catalogId);

  const [selectedAddonUrl, setSelectedAddonUrl] = useState<string | null>(() => {
    const r = restored.addonUrl;
    if (r && catalogAddons.some((a) => a.url === r)) return r;
    return catalogAddons[0]?.url ?? null;
  });
  const [manifest, setManifest] = useState<AddonManifest | null>(null);
  const [manifestErr, setManifestErr] = useState<string | null>(null);
  const [selectedCatalogId, setSelectedCatalogId] = useState<string | null>(null);
  const [items, setItems] = useState<MetaPreview[] | null>(null);
  const [itemsErr, setItemsErr] = useState<string | null>(null);
  // More pages of the shown catalog are still on their way.
  const [loadingMore, setLoadingMore] = useState(false);
  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);

  // Re-pick when the current selection is empty or stale (uninstalled, signed
  // out, or addons loaded after mount on a refresh that landed on Discover).
  // Prefer the restored addon if it's now available, else the first one.
  useEffect(() => {
    if (selectedAddonUrl && catalogAddons.some((a) => a.url === selectedAddonUrl)) return;
    const restoredOk = restored.addonUrl && catalogAddons.some((a) => a.url === restored.addonUrl);
    setSelectedAddonUrl(restoredOk ? restored.addonUrl : catalogAddons[0]?.url ?? null);
  }, [catalogAddons, selectedAddonUrl, restored.addonUrl]);

  // Fetch the manifest whenever the addon changes. Cached on the Rust
  // side (24 h TTL via stremio.rs::MANIFEST_CACHE) so flipping back
  // between two addons within the cache window never re-hits the wire.
  useEffect(() => {
    if (!selectedAddonUrl) {
      setManifest(null);
      setManifestErr(null);
      return;
    }
    let cancelled = false;
    setManifest(null);
    setManifestErr(null);
    invoke<AddonManifest>("get_addon_manifest", { addonUrl: selectedAddonUrl })
      .then((m) => {
        if (cancelled) return;
        setManifest(m);
        // Browseable = everything except the is_search_only family (no point
        // loading a row that requires a query). Hidden-from-home catalogs ARE
        // valid here — that's the whole reason this view exists.
        const browseable = m.catalogs.filter((c) => !c.is_search_only);
        // Restore the saved catalog ONLY when this manifest belongs to the
        // addon it was saved against — a generic id like "movie:top" must not
        // be applied to a different addon that happens to expose the same id
        // (e.g. the saved addon was uninstalled and we fell back to another).
        // Consume the hint after the first resolution either way, so a later
        // addon switch auto-picks the first catalog.
        const restoredCatalogId =
          selectedAddonUrl === restored.addonUrl ? pendingCatalogId.current : null;
        pendingCatalogId.current = null;
        const restoredHit = restoredCatalogId
          ? browseable.find((c) => catalogKey(c) === restoredCatalogId)
          : undefined;
        const pick = restoredHit ?? browseable[0] ?? null;
        setSelectedCatalogId(pick ? catalogKey(pick) : null);
      })
      .catch((e) => {
        if (cancelled) return;
        setManifest(null);
        setManifestErr(String(e));
      });
    return () => { cancelled = true; };
  }, [selectedAddonUrl]);

  const selectedAddon = catalogAddons.find((a) => a.url === selectedAddonUrl) ?? null;
  // selectedCatalogId is `${media_type}:${id}` so two catalogs that
  // share the bare id (e.g. Cinemeta's "top" exposed for both movies
  // and series) round-trip distinctly through React's reconciler. Use
  // `catalogKey` to encode and decode at the lookup boundary.
  const selectedCatalog =
    manifest?.catalogs.find((c) => catalogKey(c) === selectedCatalogId) ?? null;

  // Fetch the catalog whenever a new (addon, catalog) pair settles.
  useEffect(() => {
    // Switching catalog/addon unmounts every card in the current grid.
    // Closing the hover panel here guarantees a stale anchor (left over
    // from a brief hover that armed the open just before the click)
    // can't survive into the new grid as a stuck panel in the corner.
    closeHoverNow();
    setLoadingMore(false);
    if (!selectedAddon || !selectedCatalog) {
      setItems(null);
      setItemsErr(null);
      return;
    }
    const cacheKey = discoverCacheKey(
      selectedAddon.url, selectedCatalog.media_type, selectedCatalog.id,
    );
    // Cache hit → render instantly, no skeleton, no refetch. This is the
    // parity fix: leaving Discover and returning re-mounts the view, and the
    // restored (addon, catalog) lands straight on its cached items.
    const cached = getDiscoverItems(cacheKey);
    if (cached) {
      setItems(cached);
      setItemsErr(null);
      setFilters(DEFAULT_FILTERS);
      return;
    }
    let cancelled = false;
    setItems(null);
    setItemsErr(null);
    setFilters(DEFAULT_FILTERS);
    // Every item the addon will produce, up to 100. A single page is whatever
    // the addon's natural page size is (10 for AI Search, 14-47 for Cinemeta),
    // which felt half-empty even though the catalog had more behind it.
    walkCatalog(
      {
        addonUrl:    selectedAddon.url,
        catalogType: selectedCatalog.media_type,
        catalogId:   selectedCatalog.id,
      },
      () => cancelled,
      (list, done) => {
        setItems(list);
        setLoadingMore(!done);
        // Only a finished walk is cached, so a partial one is retried.
        if (done) putDiscoverItems(cacheKey, list);
      },
    ).catch((e) => {
      if (cancelled) return;
      // A later page failing keeps the pages already shown.
      setItems((prev) => prev ?? []);
      setLoadingMore(false);
      setItemsErr(String(e));
    });
    return () => { cancelled = true; };
  }, [selectedAddon, selectedCatalog]);

  // Persist the selection on every change (including the auto-picked first
  // catalog) so a later remount reopens exactly where the user left off.
  useEffect(() => {
    saveDiscoverSelection(selectedAddonUrl, selectedCatalogId);
  }, [selectedAddonUrl, selectedCatalogId]);

  const filtered = useMemo(() => {
    if (!items) return [];
    return applyFilters(items, filters);
  }, [items, filters]);

  // Row-virtualization: only mount viewport rows of the (up to 100-item) grid.
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridWrapperRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  // While pages are still landing, skeleton tiles hold the end of the grid.
  const gridCount = filtered.length
    + (loadingMore && items ? Math.min(24, CATALOG_TARGET - items.length) : 0);
  const win = useRowWindow(scrollRef, gridWrapperRef, gridRef, gridCount, {
    gap: 20, minCardW: 180, estRowStride: 320,
  });
  const visible = filtered.slice(win.start, win.end);
  const skeletons = Math.max(0, Math.min(win.end, gridCount) - Math.max(win.start, filtered.length));
  // Reset scroll when the visible set changes (new catalog / filter), or a deep
  // scroll position would leave the window pointing past the shorter new list.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [selectedAddonUrl, selectedCatalogId, filters]);

  return (
    <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
      <div
        ref={scrollRef}
        className="aura-page-scroller flex-1 overflow-y-auto"
        style={{ scrollbarWidth: "thin", scrollbarColor: "rgba(255,255,255,0.08) transparent" }}
      >
        <div className="mx-auto px-6 py-6 space-y-5" style={{ maxWidth: PAGE_CONTENT_MAX_W }}>
          {/* Header */}
          <div className="flex items-end justify-between gap-4 flex-wrap">
            <div>
              <h1 data-glass-light="text" className="aura-row-title text-3xl font-semibold tracking-tight">
                Discover
              </h1>
              <p className="text-white/55 text-sm mt-1">
                Browse every catalog your addons expose, including the ones
                hidden from your home page.
              </p>
            </div>
            {items && items.length > 0 && (
              <FilterMenu items={items} state={filters} onChange={setFilters} />
            )}
          </div>

          {/* Pill dropdowns — addon then catalog. Catalog list updates as
              soon as the manifest resolves, so the selection chain feels
              continuous without a "loading…" placeholder for short waits. */}
          <div className="flex items-center gap-3 flex-wrap">
            <PillDropdown
              label="Addon"
              value={selectedAddon?.name ?? "No addons with catalogs"}
              disabled={catalogAddons.length === 0}
              options={catalogAddons.map((a) => ({
                id:    a.url,
                label: a.name,
                hint:  hostnameOf(a.url),
              }))}
              activeId={selectedAddonUrl}
              onPick={(id) => setSelectedAddonUrl(id)}
            />
            <PillDropdown
              label="Catalog"
              value={selectedCatalog?.name ?? (manifest ? "Pick a catalog" : "Loading…")}
              disabled={!manifest || manifest.catalogs.length === 0}
              options={(manifest?.catalogs ?? [])
                .filter((c) => !c.is_search_only)
                .map((c) => ({
                  // Composite key disambiguates same-id catalogs across
                  // media types (Cinemeta's "top" appears for both
                  // movies and series — bare-id keying made React warn
                  // about duplicate keys).
                  id:    catalogKey(c),
                  label: c.name,
                  hint:  c.media_type,
                  badge: c.is_hidden_from_home ? "hidden from home" : undefined,
                }))}
              activeId={selectedCatalogId}
              onPick={(id) => setSelectedCatalogId(id)}
            />
          </div>

          {manifestErr && (
            <div {...sheet("rounded-[20px] px-5 py-4", { tone: "danger" })}>
              <p className="text-red-300/85 text-xs font-mono break-all">
                Couldn't load addon manifest: {manifestErr}
              </p>
            </div>
          )}
          {itemsErr && (
            <div {...sheet("rounded-[20px] px-5 py-4", { tone: "danger" })}>
              <p className="text-red-300/85 text-xs font-mono break-all">
                Couldn't load catalog: {itemsErr}
              </p>
            </div>
          )}

          {/* Grid */}
          {!selectedAddon || !selectedCatalog ? (
            <div {...sheet("rounded-[20px] px-6 py-10 text-center")}>
              <p className="text-white/55 text-sm">
                Pick an addon and a catalog to browse its full list.
              </p>
            </div>
          ) : items === null ? (
            <SkeletonGrid />
          ) : gridCount === 0 ? (
            <div {...sheet("rounded-[20px] px-6 py-10 text-center")}>
              <p className="text-white/55 text-sm">
                {items.length === 0
                  ? "No items returned by the addon for this catalog."
                  : "No items match the current filter."}
              </p>
            </div>
          ) : (
            <div ref={gridWrapperRef} className="aura-window-spacer" style={{ position: "relative", height: win.totalHeight }}>
              <div
                ref={gridRef}
                className="grid gap-5 aura-poster-grid"
                style={{
                  position: "absolute",
                  top: win.offsetY,
                  left: 0,
                  right: 0,
                  gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))",
                }}
              >
                {visible.map((m) => (
                  <DiscoverPosterCard
                    key={`${m.media_type}:${m.id}`}
                    meta={m}
                    onSelect={onSelectMeta}
                  />
                ))}
                {Array.from({ length: skeletons }, (_, i) => <SkeletonCard key={`pending-${i}`} />)}
              </div>
            </div>
          )}
        </div>
      </div>

    </div>
  );
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// PillDropdown — the round-pill style from HomeView's source picker, scaled
// up slightly. Renders the active label, opens to a vertical option list
// on click, closes on outside click or Esc. The chevron flips on open.
// ---------------------------------------------------------------------------

interface PillOption {
  id: string;
  label: string;
  hint?: string;
  badge?: string;
}

function PillDropdown({
  label, value, disabled, options, activeId, onPick,
}: {
  label: string;
  value: string;
  disabled?: boolean;
  options: PillOption[];
  activeId: string | null;
  onPick: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  // Liquid's shared hover droplet over the options (inert in Frosted).
  const droplet = useListDroplet<HTMLDivElement>();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => !disabled && setOpen((o) => !o)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        // A flat glass control (App.css GLASS SYSTEM); open is a brighter
        // neutral face (aria-expanded, src/styles/glass-search.css), never
        // an accent: it marks a menu, not a choice.
        className={`aura-glass-flat aura-pill-dd flex items-center gap-2 pl-3 pr-2 py-1.5 rounded-full
                    min-w-[180px]
                    ${disabled
                      ? "text-white/30 cursor-not-allowed opacity-60"
                      : open
                        ? "text-white"
                        : "text-white/85"
                    }`}
      >
        <span className="text-[10px] font-semibold tracking-[0.18em] uppercase text-white/60">
          {label}
        </span>
        <span className="text-[12.5px] font-medium truncate max-w-[260px]">{value}</span>
        <span className="ml-auto text-white/40 text-[10px] leading-none"
              style={{ transform: open ? "rotate(180deg)" : undefined, transition: "transform 150ms" }}>
          ▾
        </span>
      </button>

      {open && options.length > 0 && (
        <div
          role="listbox"
          className="absolute left-0 mt-1 w-[320px] max-h-[60vh] overflow-y-auto z-30
                     aura-float-glass aura-glass-pop-in rounded-xl p-1.5"
          {...droplet.listProps}
        >
          <span
            ref={droplet.ref}
            aria-hidden
            className="aura-glass-hl"
            style={{ left: 6, right: 6, borderRadius: 6 }}
          />
          {options.map((o) => {
            const active = o.id === activeId;
            return (
              <button
                key={o.id}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => { onPick(o.id); setOpen(false); }}
                // .aura-glass-row: hover and the selected face (aria-selected)
                // come from the class, never an accent fill.
                className={`aura-glass-row relative w-full text-left px-3 py-2 rounded-md flex items-center gap-2
                            ${active ? "" : "text-white/85 hover:text-white"}`}
              >
                <span className="text-[13px] font-medium truncate flex-1 min-w-0">{o.label}</span>
                {o.badge && (
                  <span className="text-[9px] font-semibold tracking-wider uppercase
                                   px-1.5 py-0.5 rounded bg-amber-400/15 text-amber-200/85
                                   border border-amber-300/30">
                    {o.badge}
                  </span>
                )}
                {o.hint && (
                  <span className="text-[10.5px] font-mono text-white/40 truncate max-w-[120px]">
                    {o.hint}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// DiscoverPosterCard — same poster shape LibraryView uses, minus the in-
// library quick-remove affordance. Click selects the meta and routes to
// DetailView.
// ---------------------------------------------------------------------------

const DiscoverPosterCard = memo(function DiscoverPosterCard({
  meta, onSelect,
}: {
  meta: MetaPreview;
  onSelect?: (meta: MetaPreview) => void;
}) {
  const handleClick = useCallback(() => { closeHoverNow(); onSelect?.(meta); }, [meta, onSelect]);
  const hover = useHoverCardActivation(meta);

  return (
    <button
      type="button"
      onClick={handleClick}
      // Same right-click → context-menu plumbing every other catalog
      // surface uses (Home / Library / Calendar / Search / Catalog
      // page). The `data-meta-card` attribute is used by the global
      // capture-phase contextmenu listener installed in main.tsx for
      // diagnostic logging; the dispatch is what actually opens the
      // menu via the card-context handler (src/app/useCardContextMenu.tsx).
      onContextMenu={(e) => {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("aura:card-context", {
          detail: { meta, x: e.clientX, y: e.clientY },
        }));
      }}
      {...hover}
      data-meta-card={`${meta.media_type}:${meta.id}`}
      className="aura-poster-card group relative block w-full text-left rounded-xl
                 transition-transform"
    >
      <div className="relative rounded-xl overflow-hidden bg-white/4"
           style={{ aspectRatio: "2 / 3" }}>
        {meta.poster ? (
          <ImageLoader catalog
            src={shrinkPoster(meta.poster)}
            alt={meta.name}
            className="w-full h-full object-cover"
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center text-white/30 text-xs">
            No poster
          </div>
        )}
        <WatchedBadge metaId={meta.id} mediaType={meta.media_type} material="frost"
          className="absolute top-2 left-2 z-10" />
        <span aria-hidden className="aura-card-bezel" data-glass-light="rim" />
      </div>
      {/* Fixed-height label block so every card is the SAME total height —
          the windowing hook derives row stride from one measured card. */}
      <div className="px-0.5 h-14 overflow-hidden mt-2">
        <p className="aura-poster-title text-white/85 text-[13px] mx-1 line-clamp-2 leading-snug">
          {meta.name}
        </p>
        {meta.release_info && (
          <p className="text-white/55 text-[11px] font-mono mx-1">{meta.release_info}</p>
        )}
      </div>
    </button>
  );
});

/** A tile of a page still loading. Same height as DiscoverPosterCard: the
 *  windowing hook may measure either one for its row stride. */
function SkeletonCard() {
  return (
    <div aria-hidden>
      <div className="rounded-xl image-loader-skeleton" style={{ aspectRatio: "2 / 3" }} />
      <div className="h-14 mt-2">
        <div className="h-3 mx-3 rounded image-loader-skeleton" />
      </div>
    </div>
  );
}

function SkeletonGrid() {
  return (
    <div className="grid gap-5 pb-6"
         style={{ gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))" }}>
      {Array.from({ length: 24 }).map((_, i) => (
        <div key={i} className="space-y-2">
          <div className="rounded-xl image-loader-skeleton" style={{ aspectRatio: "2 / 3" }} />
          <div className="h-3 mx-3 rounded image-loader-skeleton" />
        </div>
      ))}
    </div>
  );
}
