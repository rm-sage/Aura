// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Watch Party avatars: AniList anime characters and uploaded pictures.
//
// A member's avatar reaches the room as a tag ("al:<character id>" or
// "c:<hash>", store.ts). For an AniList pick each client looks the picture up
// itself (`useCharacter`, batched into one `anilist_characters` byIds call)
// and loads AniList's own small image straight from AniList's CDN: no member
// hands another an address, and Aura never copies or re-hosts the art. Only
// addresses on AniList's character CDN are ever shown (`isCharacterImage`,
// checked in Rust too).
//
// Caches (bounded, device-local, never synced, cleared through
// clearPersistentCache): characters by id (30 days, 600) and a library title's
// cast (7 days, 40 titles). Failures are never cached: a lookup that failed
// waits 2 minutes, a real miss an hour, both in memory (capped).

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useSyncExternalStore } from "react";
import { getOwnAvatarVersion, getPartyAvatar, getPartyAvatarImage, subscribeOwnAvatar } from "./watchTogether/store";
import { PersistentCache } from "./persistentCache";
import { AVATAR_IMG_MAX, isAvatarImage } from "./watchTogether/store";

export interface AnimeCharacter {
  id: number;
  name: string;
  image: string;
  /** AniList's bigger picture, for the hover preview. */
  large?: string;
  /** The anime it is from (search results only). */
  anime?: string;
}

const IMAGE_RE = /^https:\/\/s4\.anilist\.co\/file\/anilistcdn\/character\/[A-Za-z0-9/_.-]+$/;
export function isCharacterImage(u: unknown): u is string {
  return typeof u === "string" && u.length <= 300 && IMAGE_RE.test(u) && !u.includes("..");
}

function cleanCharacters(raw: unknown): AnimeCharacter[] {
  if (!Array.isArray(raw)) return [];
  const out: AnimeCharacter[] = [];
  for (const c of raw as Array<Record<string, unknown>>) {
    const id = c?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || !isCharacterImage(c.image)) continue;
    out.push({
      id,
      name: typeof c.name === "string" ? c.name.slice(0, 80) : "",
      image: c.image,
      ...(isCharacterImage(c.large) ? { large: c.large } : {}),
      ...(typeof c.anime === "string" ? { anime: c.anime.slice(0, 120) } : {}),
    });
  }
  return out;
}

// ── Characters by id ─────────────────────────────────────────────────────────

type StoredCharacter = { n: string; i: string; l?: string };
// v2 keeps the bigger picture too. v1 never shipped (built and dropped
// during development); its leftover blob, with no live cache, just goes.
try {
  localStorage.removeItem("aura:anilist-characters:v1");
  localStorage.removeItem("aura:anilist-title-cast:v1");
} catch { /* ignore */ }
const characters = new PersistentCache<StoredCharacter>({
  storageKey: "aura:anilist-characters:v2",
  ttlMs: 30 * 24 * 60 * 60 * 1000,
  maxEntries: 600,
});

const listeners = new Set<() => void>();
let version = 0;
function notify() {
  version += 1;
  for (const l of listeners) l();
}
function subscribe(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** Keep what a list or search showed, so picking one needs no lookup. */
export function rememberCharacters(list: AnimeCharacter[]): void {
  let changed = false;
  for (const c of list) {
    if (!isCharacterImage(c.image)) continue;
    const key = String(c.id);
    const had = characters.get(key);
    const large = c.large && isCharacterImage(c.large) ? c.large : undefined;
    if (had?.i === c.image && had.n === c.name && had.l === large) continue;
    characters.set(key, large ? { n: c.name, i: c.image, l: large } : { n: c.name, i: c.image });
    changed = true;
  }
  if (changed) notify();
}

const BATCH = 25;
/** Ids waiting for a lookup, at most. A room shows a handful of members, and
 *  each member's avatar changes are rate-limited by the relay; past this an id
 *  is simply asked for on a later render. */
const PENDING_MAX = 50;
const pending = new Set<number>();
const inFlight = new Set<number>();
/** id -> do not ask before this (ms). Oldest dropped past RETRY_CAP. */
const retryAt = new Map<number, number>();
const RETRY_CAP = 300;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function holdOff(id: number, ms: number) {
  retryAt.delete(id);
  retryAt.set(id, Date.now() + ms);
  while (retryAt.size > RETRY_CAP) {
    const first = retryAt.keys().next().value;
    if (first === undefined) break;
    retryAt.delete(first);
  }
}

function request(id: number) {
  if (characters.has(String(id)) || pending.has(id) || inFlight.has(id)) return;
  const wait = retryAt.get(id);
  if (wait != null && wait > Date.now()) return;
  if (pending.size >= PENDING_MAX) return;
  pending.add(id);
  flushTimer ??= setTimeout(flush, 250);
}

async function flush() {
  flushTimer = null;
  const ids = [...pending].slice(0, BATCH);
  for (const id of ids) { pending.delete(id); inFlight.add(id); }
  if (pending.size > 0) flushTimer = setTimeout(flush, 1500);
  try {
    const res = await invoke<{ characters?: unknown }>("anilist_characters", { action: { kind: "byIds", ids } });
    const found = cleanCharacters(res?.characters);
    rememberCharacters(found);
    const got = new Set(found.map((c) => c.id));
    // Gone from AniList or no picture: not worth asking again soon.
    for (const id of ids) if (!got.has(id)) holdOff(id, 60 * 60 * 1000);
  } catch {
    for (const id of ids) holdOff(id, 2 * 60 * 1000);
  } finally {
    for (const id of ids) inFlight.delete(id);
    notify();
  }
}

/** A character's name and picture, looked up when not cached. */
export function useCharacter(id: number | null): { name: string; image: string; large: string | null } | null {
  useSyncExternalStore(subscribe, () => version);
  const hit = id == null ? undefined : characters.get(String(id));
  const missing = id != null && !hit;
  // Keyed on `missing` too: an entry the bounded cache evicted while this
  // stayed mounted (the User Panel row, after a few searches) is asked for
  // again rather than showing the letters until a restart.
  useEffect(() => {
    if (id != null && missing) request(id);
  }, [id, missing]);
  return hit && isCharacterImage(hit.i)
    ? { name: hit.n, image: hit.i, large: isCharacterImage(hit.l) ? hit.l : null }
    : null;
}

/** The character id of an "al:" tag, else null. */
export function characterIdOfTag(tag: string | null | undefined): number | null {
  const m = typeof tag === "string" ? /^al:([1-9][0-9]{0,8})$/.exec(tag) : null;
  return m ? Number(m[1]) : null;
}

// ── A library title's cast ───────────────────────────────────────────────────

export interface TitleCast {
  anilistId: number | null;
  title: string | null;
  characters: AnimeCharacter[];
}
type StoredCast = { a: number | null; t: string | null; c: Array<[number, string, string, string?]> };
const casts = new PersistentCache<StoredCast>({
  storageKey: "aura:anilist-title-cast:v2",
  ttlMs: 7 * 24 * 60 * 60 * 1000,
  maxEntries: 40,
});
const castLoads = new Map<string, Promise<TitleCast>>();

export function cachedTitleCast(key: string): TitleCast | null {
  const hit = casts.get(key);
  if (!hit) return null;
  return {
    anilistId: hit.a,
    title: hit.t,
    characters: cleanCharacters(hit.c.map(([id, name, image, large]) => ({ id, name, image, large }))),
  };
}

/** The characters of one library title. Only a non-empty cast is cached. */
export function loadTitleCast(ref: { id: string; mediaType?: string; title?: string; anilistId?: number | null }): Promise<TitleCast> {
  const key = ref.id;
  const hit = cachedTitleCast(key);
  if (hit) return Promise.resolve(hit);
  const running = castLoads.get(key);
  if (running) return running;
  const p = invoke<{ anilistId?: unknown; title?: unknown; characters?: unknown }>("anilist_characters", {
    action: { kind: "forTitle", id: ref.id, mediaType: ref.mediaType ?? null, title: ref.title ?? null, anilistId: ref.anilistId ?? null },
  })
    .then((res) => {
      const cast: TitleCast = {
        anilistId: typeof res?.anilistId === "number" ? res.anilistId : null,
        title: typeof res?.title === "string" ? res.title : null,
        characters: cleanCharacters(res?.characters),
      };
      if (cast.characters.length > 0) {
        casts.set(key, { a: cast.anilistId, t: cast.title, c: cast.characters.map((c) => [c.id, c.name, c.image, c.large]) });
      }
      rememberCharacters(cast.characters);
      return cast;
    })
    .finally(() => { castLoads.delete(key); });
  castLoads.set(key, p);
  return p;
}

/** One anime whose title matched a search, with its cast (characters an
 *  earlier match already listed are left out). `exact`: a title IS the query. */
export interface TitleMatch {
  anilistId: number | null;
  title: string;
  exact: boolean;
  characters: AnimeCharacter[];
}
export interface CharacterSearch {
  /** Characters whose name matched. */
  characters: AnimeCharacter[];
  /** Anime whose title matched, best first. */
  titles: TitleMatch[];
}

/** Anime characters by name, and the casts of anime by title (two
 *  characters or more), in one AniList request. */
export async function searchCharacters(query: string): Promise<CharacterSearch> {
  const res = await invoke<{ characters?: unknown; titles?: unknown }>("anilist_characters", { action: { kind: "search", query } });
  const titles: TitleMatch[] = [];
  if (Array.isArray(res?.titles)) {
    for (const t of res.titles as Array<Record<string, unknown>>) {
      const characters = cleanCharacters(t?.characters);
      if (typeof t?.title !== "string" || characters.length === 0) continue;
      titles.push({
        anilistId: typeof t.anilistId === "number" ? t.anilistId : null,
        title: t.title.slice(0, 120),
        exact: t.exact === true,
        characters,
      });
    }
  }
  const characters = cleanCharacters(res?.characters);
  rememberCharacters(characters);
  for (const t of titles) rememberCharacters(t.characters);
  return { characters, titles };
}

/** The picture of this device's own avatar (a character's or an upload),
 *  or null for none or one not looked up yet. Follows changes. */
export function useOwnAvatarSrc(): string | null {
  useSyncExternalStore(subscribeOwnAvatar, getOwnAvatarVersion);
  const a = getPartyAvatar();
  const ch = useCharacter(a?.source === "anilist" ? a.characterId : null);
  if (a?.source === "custom") return getPartyAvatarImage();
  return ch?.image ?? null;
}

/** What a failed AniList read tells the user. */
export function characterErrorText(e: unknown): string {
  return String(e).includes("rate_limited") || String(e).includes("busy")
    ? "AniList is busy right now. Try again in a minute."
    : "Couldn't reach AniList. Try again.";
}

// ── Uploaded pictures ────────────────────────────────────────────────────────

const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
const UPLOAD_MAX_PIXELS = 40_000_000;

/** A picture file squared from its middle and shrunk to a small WebP data:
 *  address under the relay's cap. Throws a user-facing message. */
export async function makeAvatarImage(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("That file is not a picture.");
  if (file.size > UPLOAD_MAX_BYTES) throw new Error("That picture is too large (20 MB at most).");
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error("That picture could not be opened.");
  }
  try {
    if (bmp.width * bmp.height > UPLOAD_MAX_PIXELS) throw new Error("That picture is too large.");
    const side = Math.min(bmp.width, bmp.height);
    const sx = (bmp.width - side) / 2;
    const sy = Math.max(0, (bmp.height - side) / 2.6); // a little above the middle: faces sit high
    for (const [px, q] of [[96, 0.86], [96, 0.72], [80, 0.7], [64, 0.62]] as const) {
      const c = document.createElement("canvas");
      c.width = px;
      c.height = px;
      const g = c.getContext("2d");
      if (!g) break;
      g.imageSmoothingQuality = "high";
      g.drawImage(bmp, sx, sy, side, side, 0, 0, px, px);
      const url = c.toDataURL("image/webp", q);
      c.width = c.height = 0;
      if (url.length <= AVATAR_IMG_MAX && isAvatarImage(url)) return url;
    }
    throw new Error("That picture could not be made small enough.");
  } finally {
    bmp.close();
  }
}
