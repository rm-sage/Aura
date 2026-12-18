// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The Watch Party avatar picker, opened from the party panel. Three ways to
// pick: a character from an anime in the user's library (the default; the
// most recently touched anime is open first), any anime character on AniList
// by name, or an uploaded picture. AniList only, anime only. A pick applies at
// once (setPartyAvatar) and closes the picker.
//
// AniList's budget is shared with scrobbling, so the library tab asks for one
// title's cast only when that title is opened (cached a week), never the whole
// library; the search waits for a pause in typing. Pictures are AniList's own
// small images, loaded lazily and only for the tab on screen.
//
// Portalled to document.body above the panel (z-[10060]). Over the player it
// takes the player material; elsewhere the menu tier. Escape and outside
// presses are handled by the panel that owns it (WatchTogetherPanel), which
// closes the picker first.

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLibraryMap } from "./LibraryContext";
import { isAnimeLibraryItem, isAnimeMeta } from "./aiometadata";
import { peekRichestCachedDetailById } from "./metaCache";
import { SegmentedControl } from "./settingsControls";
import { keepPanelKeysFromPlayer } from "./downloadsPanel";
import { getPartyAvatar, setPartyAvatar } from "./watchTogether/store";
import {
  type AnimeCharacter, type CharacterSearch, type TitleCast, cachedTitleCast, characterErrorText, loadTitleCast,
  makeAvatarImage, rememberCharacters, searchCharacters, useOwnAvatarSrc,
} from "./partyAvatars";
import { AvatarPicture } from "./PartyAvatar";
import type { LibraryItem } from "./types";

type Tab = "library" | "search" | "upload";
const LIBRARY_TITLES_MAX = 60;
const SEARCH_DELAY_MS = 450;

export default function PartyAvatarPicker({ onClose, overPlayer }: { onClose: () => void; overPlayer: boolean }) {
  const [tab, setTab] = useState<Tab>("library");
  const current = getPartyAvatar();
  useEffect(() => keepPanelKeysFromPlayer("[data-party-avatar-picker]"), []);

  const pickCharacter = (c: AnimeCharacter) => {
    rememberCharacters([c]);
    if (setPartyAvatar({ source: "anilist", characterId: c.id })) onClose();
  };

  return createPortal(
    <div className="fixed inset-0 z-[10060] flex items-center justify-center" data-party-avatar-picker="">
      <div aria-hidden className="aura-modal-backdrop-in absolute inset-0 bg-black/50" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Choose an avatar"
        className={`aura-modal-card-in relative w-[620px] max-w-[94vw] h-[min(600px,88vh)] rounded-3xl p-5 flex flex-col gap-4 ${
          overPlayer ? "aura-glass-player" : "aura-float-glass"}`}
        data-liquid={overPlayer ? "off" : undefined}
      >
        <div className="flex items-center gap-3">
          <CurrentAvatar />
          <div className="min-w-0 flex-1">
            <h2 className="text-white text-[16px] font-semibold leading-tight">Choose an avatar</h2>
            <p className="text-white/60 text-[12px] leading-snug">Shown on your User Panel and to your Watch Party.</p>
          </div>
          {current && (
            <button
              type="button"
              onClick={() => { if (setPartyAvatar(null)) onClose(); }}
              className="aura-glass-flat h-8 px-3 rounded-lg text-[12.5px] font-medium text-white/85 hover:text-white"
            >
              Use initials
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 rounded-full flex items-center justify-center text-white/65 hover:text-white"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"
                 strokeLinecap="round" aria-hidden><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>

        <SegmentedControl<Tab>
          value={tab}
          onChange={setTab}
          ariaLabel="Where to pick from"
          fill
          options={[
            { value: "library", label: "Your anime" },
            { value: "search", label: "Search AniList" },
            { value: "upload", label: "Upload" },
          ]}
        />

        <div className="flex-1 min-h-0">
          {tab === "library" && <LibraryTab onPick={pickCharacter} onSearch={() => setTab("search")} />}
          {tab === "search" && <SearchTab onPick={pickCharacter} />}
          {tab === "upload" && <UploadTab onDone={onClose} />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** The avatar in use now, at the picker's top left. */
function CurrentAvatar() {
  const src = useOwnAvatarSrc();
  return (
    <span className="relative w-[51px] h-[51px] rounded-full flex-shrink-0 overflow-hidden bg-white/10 flex items-center justify-center">
      {src ? <AvatarPicture src={src} className="w-full h-full rounded-full" />
        : <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
               className="text-white/55" aria-hidden><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></svg>}
    </span>
  );
}

function CharacterGrid({ list, onPick, showAnime }: { list: AnimeCharacter[]; onPick: (c: AnimeCharacter) => void; showAnime?: boolean }) {
  const a = getPartyAvatar();
  const selectedId = a?.source === "anilist" ? a.characterId : null;
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-1.5">
      {list.map((c) => (
        <li key={c.id}>
          <button
            type="button"
            onClick={() => onPick(c)}
            aria-pressed={c.id === selectedId}
            title={showAnime && c.anime ? `${c.name} (${c.anime})` : c.name}
            className="aura-glass-item w-full rounded-xl px-1 pt-2 pb-1.5 flex flex-col items-center gap-1.5"
          >
            <AvatarPicture src={c.image} className="w-16 h-16 rounded-full" />
            <span className="w-full text-center text-[11.5px] leading-tight text-white/85 line-clamp-2">{c.name}</span>
            {showAnime && c.anime && (
              <span className="w-full text-center text-[10.5px] leading-tight text-white/55 truncate">{c.anime}</span>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="text-white/60 text-[12.5px] leading-relaxed px-1 py-6 text-center">{children}</p>;
}

function LibraryTab({ onPick, onSearch }: { onPick: (c: AnimeCharacter) => void; onSearch: () => void }) {
  const byId = useLibraryMap();
  const titles = useMemo(() => {
    const out: LibraryItem[] = [];
    for (const it of byId.values()) {
      if (it.removed || it.temp) continue;
      // A library record carries no genres: an IMDb-id'd anime is known by
      // its cached detail when the id alone does not say.
      if (!isAnimeLibraryItem(it)) {
        const d = peekRichestCachedDetailById(it.id);
        if (!d || !isAnimeMeta(d)) continue;
      }
      out.push(it);
    }
    out.sort((x, y) => String(y.mtime ?? "").localeCompare(String(x.mtime ?? "")));
    return out.slice(0, LIBRARY_TITLES_MAX);
  }, [byId]);
  const [openId, setOpenId] = useState<string | null>(titles[0]?.id ?? null);
  const open = titles.find((t) => t.id === openId) ?? titles[0] ?? null;
  const [cast, setCast] = useState<TitleCast | null>(() => (open ? cachedTitleCast(open.id) : null));
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const openKey = open?.id ?? null;
  useEffect(() => {
    if (!open) return;
    let live = true;
    const hit = cachedTitleCast(open.id);
    setCast(hit);
    setError(null);
    if (hit) return;
    setLoading(true);
    loadTitleCast({ id: open.id, mediaType: open.media_type, title: open.name })
      .then((c) => { if (live) setCast(c); })
      .catch((e) => { if (live) setError(characterErrorText(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [openKey]);

  if (titles.length === 0) {
    return (
      <div className="flex flex-col items-center">
        <Note>No anime in your library yet.</Note>
        <button type="button" onClick={onSearch} className="aura-glass-flat h-8 px-3 rounded-lg text-[12.5px] font-medium text-white/90">
          Search AniList
        </button>
      </div>
    );
  }
  return (
    <div className="h-full flex gap-3">
      <ul className="w-[11.5rem] flex-shrink-0 overflow-y-auto pr-1 space-y-0.5" aria-label="Anime in your library">
        {titles.map((t) => (
          <li key={t.id}>
            <button
              type="button"
              onClick={() => setOpenId(t.id)}
              aria-current={t.id === open?.id ? "true" : undefined}
              title={t.name}
              className="aura-glass-row w-full text-left rounded-lg px-2.5 py-1.5 text-[12.5px] text-white/85 truncate"
            >
              {t.name}
            </button>
          </li>
        ))}
      </ul>
      <div className="flex-1 min-w-0 overflow-y-auto pr-1">
        {loading && !cast && <Note>Loading characters…</Note>}
        {error && <Note>{error}</Note>}
        {cast && cast.characters.length === 0 && !loading && (
          <Note>AniList has no characters for this title. Try Search AniList.</Note>
        )}
        {cast && cast.characters.length > 0 && <CharacterGrid list={cast.characters} onPick={onPick} />}
      </div>
    </div>
  );
}

function SearchTab({ onPick }: { onPick: (c: AnimeCharacter) => void }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<CharacterSearch | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    const query = q.trim();
    const mine = ++seq.current;
    if (query.length < 2) {
      setResults(null);
      setError(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    const t = setTimeout(() => {
      searchCharacters(query)
        .then((r) => {
          if (seq.current !== mine) return;
          setResults(r);
          setError(null);
        })
        .catch((e) => { if (seq.current === mine) setError(characterErrorText(e)); })
        .finally(() => { if (seq.current === mine) setBusy(false); });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [q]);
  return (
    <div className="h-full flex flex-col gap-3">
      <input
        autoFocus
        value={q}
        onChange={(e) => setQ(e.target.value.slice(0, 80))}
        placeholder="Search for an anime character"
        aria-label="Search for an anime character"
        className="aura-glass-field w-full h-9 px-3 rounded-xl text-[13.5px] text-white/90 placeholder:text-white/45 focus:outline-none"
      />
      <div className="flex-1 min-h-0 overflow-y-auto pr-1">
        {error && <Note>{error}</Note>}
        {!error && busy && !results && <Note>Searching…</Note>}
        {!error && results && results.characters.length === 0 && results.titles.length === 0 && !busy && (
          <Note>No anime or characters found.</Note>
        )}
        {!error && results && <SearchResults results={results} onPick={onPick} />}
        {!results && !busy && !error && <Note>Type a character or an anime, like Frieren or Cowboy Bebop.</Note>}
      </div>
    </div>
  );
}

/** A search's answer in sections: a show whose title IS the query first
 *  ("Bleach"), then characters by name ("Ichigo"), then the other shows the
 *  title search found. */
function SearchResults({ results, onPick }: { results: CharacterSearch; onPick: (c: AnimeCharacter) => void }) {
  const exact = results.titles.filter((t) => t.exact);
  const near = results.titles.filter((t) => !t.exact);
  const show = (t: CharacterSearch["titles"][number]) => (
    <section key={`t${t.anilistId ?? t.title}`} aria-label={t.title}>
      <h3 className="text-white/75 text-[12.5px] font-semibold mb-1.5 px-1 truncate">{t.title}</h3>
      <CharacterGrid list={t.characters} onPick={onPick} />
    </section>
  );
  return (
    <div className="space-y-4">
      {exact.map(show)}
      {results.characters.length > 0 && (
        <section aria-label="Characters">
          <h3 className="text-white/55 text-[11px] font-semibold uppercase tracking-wider mb-1.5 px-1">Characters</h3>
          <CharacterGrid list={results.characters} onPick={onPick} showAnime />
        </section>
      )}
      {near.map(show)}
    </div>
  );
}

function UploadTab({ onDone }: { onDone: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [img, setImg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onFile = (f: File | undefined) => {
    if (!f) return;
    setBusy(true);
    setError(null);
    makeAvatarImage(f)
      .then((url) => setImg(url))
      .catch((e) => { setImg(null); setError(e instanceof Error ? e.message : "That picture could not be used."); })
      .finally(() => setBusy(false));
  };
  return (
    <div className="h-full flex flex-col items-center justify-center gap-4 text-center">
      <span className="w-[110px] h-[110px] rounded-full overflow-hidden bg-white/10 flex items-center justify-center">
        {img ? <AvatarPicture src={img} className="w-full h-full rounded-full" />
          : <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
                 className="text-white/45" aria-hidden><rect x="3" y="3" width="18" height="18" rx="4" />
              <circle cx="9" cy="9" r="2" /><path d="m21 15-5-5L5 21" /></svg>}
      </span>
      <p className="text-white/60 text-[12.5px] leading-relaxed max-w-[22rem]">
        A square from the middle of your picture is used, shrunk to a small image.
      </p>
      {error && <p className="text-amber-200/90 text-[12.5px]">{error}</p>}
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ""; }}
      />
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => input.current?.click()}
          className="aura-glass-flat h-9 px-3.5 rounded-xl text-[13px] font-medium text-white/90 disabled:opacity-40"
        >
          {img ? "Choose another" : "Choose a picture"}
        </button>
        {img && (
          <button
            type="button"
            onClick={() => { if (setPartyAvatar({ source: "custom" }, img)) onDone(); }}
            className="aura-glass-flat is-primary h-9 px-3.5 rounded-xl text-[13px] font-medium"
          >
            Use this picture
          </button>
        )}
      </div>
    </div>
  );
}
