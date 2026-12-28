// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The seek bar's preview frames: the one caller of Rust `extract_thumbnail` and
// `release_thumbnails`.

import { invoke } from "@tauri-apps/api/core";

export interface HoverThumb { data_url: string; at: number }

/** The stream the loader was last asked to open, null once told to let go. */
let askedUrl: string | null = null;

/** Close the loader's connection and give up on any frame still being made. An
 *  open file keeps downloading ahead long after its frame was delivered. */
export function releaseHoverThumbs(): void {
  if (askedUrl == null) return;
  askedUrl = null;
  void invoke("release_thumbnails").catch(() => {});
}

export function hoverThumb(url: string, atSeconds: number): Promise<HoverThumb | null> {
  askedUrl = url;
  return invoke<HoverThumb | null>("extract_thumbnail", { url, atSeconds }).catch(() => null);
}

/** Opens the stream in the loader ahead of the first hover. Not once a hover
 *  did it already: Rust answers only the NEWEST queued request, so a late
 *  warm-up would take the place of the frame the user is waiting for. */
export function prewarmHoverThumbs(url: string): void {
  if (askedUrl === url) return;
  askedUrl = url;
  void invoke("extract_thumbnail", { url, atSeconds: 1, prewarm: true }).catch(() => {});
}
