// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// imageMemory.ts: which images a windowed list has already shown.
//
// A windowed list unmounts the rows it scrolls past. Mounted again, a tile would
// start over (skeleton, then ImageLoader's fade) although the list never went
// away, so ImageLoader's `memory` prop asks here first. Holds URLs only, never
// pixels: the bytes come back out of the browser's own cache.

/** Past the longest list Aura shows (One Piece, about 1200 episodes). */
const MAX_URLS = 1500;

export interface ImageMemory {
  has(url: string): boolean;
  add(url: string): void;
  delete(url: string): void;
}

/** One per list on screen: it goes away with the list. The oldest URL goes first. */
export function createImageMemory(): ImageMemory {
  const urls = new Set<string>();
  return {
    has: (url) => urls.has(url),
    add: (url) => {
      urls.delete(url);
      urls.add(url);
      if (urls.size > MAX_URLS) urls.delete(urls.values().next().value as string);
    },
    delete: (url) => { urls.delete(url); },
  };
}
