// The skip chain's MAL cour resolution, shared by the live chain (the skip
// chain in src/app/playStream.ts, every episode load) and the next-episode
// pre-scan (src/app/useNextEpisodePrescan.ts, nextPrescan.ts). Both MUST pick the same cour: the detector's result cache
// serves a request only for the MAL id it was computed for, so a pre-scan that
// resolved the cour any other way would warm an entry the load never reads.
//
// The cascade is the live chain's, moved here unchanged (steps, order, network
// calls and log lines). Side effects that belong to a LOAD (markAnimeId, the
// skipCourRef the theme prefetch reads) stay at the live call site.

import { invoke } from "@tauri-apps/api/core";
import type { AddonEntry, MetaDetail, VideoEntry } from "./types";
import { getAnilistPick, getTargetPick, pickSeasonOf, type MatchPick, type PickTarget } from "./anilistMatches";
import { getMetaDetailFallback, peekCachedDetailById } from "./metaCache";
import { seasonHasSharedAnilistId } from "./pickOverride";
import { readSplitCour, splitCourQuery, type SplitCourAnswer, type SplitCourQuery } from "./skipCourSplit";

/** The split-season step (`skip_detect` `cour`, skipCourSplit.ts): the cour
 *  and LOCAL episode of an episode of an IMDb season Fribb splits into several
 *  entries. A call that fails, or answers something unreadable, is the verb's
 *  own `notReady` answer, never "not split": whether the season is split is
 *  unknown, so the skip paths fail closed (no pick, no season-level id) and
 *  the scrobble paths keep the user's pick. Reads the in-memory Fribb map; the
 *  network only for a cour row with an AniList id and no MAL id. */
export async function resolveSplitCour(q: SplitCourQuery): Promise<SplitCourAnswer> {
  let answer: SplitCourAnswer | null = null;
  try {
    answer = readSplitCour(await invoke<unknown>("skip_detect", {
      action: { op: "cour", imdb_id: q.imdb, season: q.season, episode: q.episode },
    }));
  } catch { /* no answer, below */ }
  return answer ?? { split: true, malId: null, episode: null, notReady: true };
}

/** The cour of the next episode (`q`) when the playing one's season was read
 *  as split, for the Next-Up theme prefetch: its own, since it may open the
 *  next part. A season that answers "not split" here was read as split only
 *  because its check had no answer then (`notReady`), so the playing cour
 *  counted on by one episode (`playing`) stands, as in any unsplit season.
 *  Null while there is still no answer. */
export async function nextEpisodeCour(
  q: SplitCourQuery,
  playing: { malId: number; episode: number },
): Promise<{ malId: number; episode: number } | null> {
  const { split, malId, episode } = await resolveSplitCour(q);
  if (!split) return playing;
  return malId != null && episode != null ? { malId, episode } : null;
}

// ---- the episode list a season 1 pick waits for ----------------------------
//
// An episode with no season number takes the user's season 1 pick only once
// its title's list shows no season numbers (`pickSeasonOf`). A list that cannot
// be had, or that has no episodes, leaves that UNKNOWN, which is never "no
// pick": the automatic match is what the pick replaced. So the sends refuse the
// row (pickSend.ts) and the skip paths name no AniSkip entry.

const noAddons = (): AddonEntry[] => [];
let readAddons = noAddons;

/** App hands over its addon list, which loading an episode list needs. Returns
 *  the way to take it back. */
export function provideListAddons(read: () => AddonEntry[]): () => void {
  readAddons = read;
  return () => { readAddons = noAddons; };
}

/** Whether only the episode list can say which pick `target` takes: nothing
 *  names its season, `videos` is missing or empty, and a season 1 pick is held
 *  (`read`). A title-level pick beside that one does not answer instead: a
 *  loaded list gives the season 1 pick or none (`getTargetPick`). */
export function pickNeedsList(
  target: PickTarget,
  videos?: readonly unknown[] | null,
  read: typeof getAnilistPick = getAnilistPick,
): boolean {
  return !videos?.length && pickSeasonOf(target) === undefined
    && read(target.series_id ?? target.id, 1) != null;
}

/** At most `waitMs` in all, with one more try after each of `pausesMs`. */
export interface ListWait {
  waitMs: number;
  pausesMs: readonly number[];
  /** Ends the wait at once. */
  signal?: AbortSignal;
}

/** The title's detail WITH an episode list, through the meta cache (as the live
 *  stamp reads it); null when there is none to be had in time. Never rejects.
 *  The cache keeps a miss for 90 s, so each further try asks for a zero age. */
export async function loadListDetail(root: string, mediaType: string, wait: ListWait): Promise<MetaDetail | null> {
  let over = false;
  let end = () => {};
  const ended = new Promise<null>((resolve) => { end = () => { over = true; resolve(null); }; });
  const deadline = setTimeout(end, wait.waitMs);
  let pause: ReturnType<typeof setTimeout> | undefined;
  wait.signal?.addEventListener("abort", end);
  if (wait.signal?.aborted) end();
  const tries = async (): Promise<MetaDetail | null> => {
    for (let i = 0; !over; i++) {
      const load = i === 0
        ? getMetaDetailFallback(readAddons(), mediaType, root)
        : getMetaDetailFallback(readAddons(), mediaType, root, { maxAgeMs: 0 });
      const detail = await load.catch(() => null);
      if (detail?.videos?.length) return detail;
      const cached = peekCachedDetailById(root);
      if (cached?.videos?.length) return cached;
      if (over || i >= wait.pausesMs.length) break;
      await Promise.race([ended, new Promise<void>((resolve) => { pause = setTimeout(resolve, wait.pausesMs[i]); })]);
    }
    return null;
  };
  try {
    return await Promise.race([ended, tries()]);
  } finally {
    over = true;
    clearTimeout(deadline);
    clearTimeout(pause);
    wait.signal?.removeEventListener("abort", end);
  }
}

/** The skip windows wait for this one, so it is short. The second try is the
 *  real one when the first is answered by a cached miss. */
const SKIP_LIST_WAIT: ListWait = { waitMs: 5_000, pausesMs: [0] };

/** The detail the skip paths place the pick with: `detail` itself, unless the
 *  pick waits for an episode list it lacks, which is then loaded. `unknown`: it
 *  could not be, so no AniSkip entry may be named (a wrong submit cannot be
 *  undone). Not asked when App's stamp answers (`skipCourPick`). */
export async function skipPickDetail(
  target: SkipCourTarget,
  detail: MetaDetail | null,
): Promise<{ detail: MetaDetail | null; unknown: boolean }> {
  if (!pickNeedsList(target, detail?.videos) || stampedSeasonOnePick(target)) return { detail, unknown: false };
  const loaded = await loadListDetail(target.series_id ?? target.id, target.media_type || "series", SKIP_LIST_WAIT);
  return { detail: loaded ?? detail, unknown: loaded == null };
}

/** The parts of a playback target the cascade reads. */
export interface SkipCourTarget {
  id: string;
  series_id?: string;
  media_type?: string;
  season?: number;
  episode_num?: number;
  /** The pick App stamped on the playing target (useScrobble.ts), which only
   *  `skipCourPick` reads, and only without an episode list. */
  anilist_id?: number | null;
  anilist_from_pick?: boolean;
}

export interface SkipCour {
  /** The cour's MAL id, or null when nothing resolved (live action, or an
   *  anime no step could name). */
  malId: number | null;
  /** "aiometadata" (the video's own pair), "anilist" (its AniList pair
   *  resolved), "user-match" (the user's AniList pick), "fribb-split" (a
   *  split season's cour), else null (the caller logs "aniskip"). */
  malSource: string | null;
  /** The episode LOCAL to the cour, from Step 0's pair, the user's pick
   *  (the season's episode number) or the split step; null otherwise. */
  courEpisode: number | null;
  /** The series-level steps (2 and 3) were skipped, since every one of them
   *  names the first cour: a tt-keyed season > 1, or a tt-keyed season Fribb
   *  splits into several cours (`splitSeason`, any season number). Every step
   *  was, when the pick's episode list could not be had (`skipPickDetail`). */
  laterSeasonTt: boolean;
  /** A tt-keyed season Fribb splits into several entries (Slime S2): the cour
   *  and `courEpisode` are the episode's own, from Step 0 or the split step
   *  (none at all when that has no answer). Also set when the question could
   *  not be answered (`notReady`, or no episode list for the pick), so
   *  `laterSeasonTt` is too. The next episode can be in another cour, so the
   *  Next-Up theme prefetch asks again for it. */
  splitSeason: boolean;
  /** The id's last segment as a number (NaN when it is not one). */
  idEpisode: number;
  /** The addon's own episode number within its season (TVDB / TMDB
   *  shaped): PublicMetaDB is keyed by it. May be NaN. */
  seasonEpisodeNum: number;
  /** The episode LOCAL to the MAL entry (AniSkip, its cache key, skip_ref,
   *  the neighbour profile, theme songs, the detector's mal_episode). May be
   *  NaN. */
  episodeNum: number;
}

/**
 * Resolve the COUR-SPECIFIC MAL id. AniSkip keys by MAL anime id and MAL
 * splits multi-cour shows into separate entries: Frieren's cour 1 is MAL 52991
 * (eps 1-28), cour 2 is MAL 59978 (eps 1-10 LOCAL). Querying cour 1's MAL id
 * with the absolute episode 37 returns 404 (cour 1 ends at 28); querying cour
 * 2's MAL id with local episode 9 returns the correct timings.
 *
 * Resolution priority:
 *   0. The playing video's own cour ids from the addon (mal_id/mal_episode,
 *      else anilist_id/anilist_episode), used only as a whole pair.
 *   0.5. The user's AniList "Fix match" pick for this title and season
 *      (`skipCourPick`): its MAL id (else its AniList id resolved) with the
 *      season's episode number. Before Step 2, so a wrong addon id never wins.
 *      Never on a split season (Step 1.25 decides those). When only the episode
 *      list can say whether it applies, a missing one is loaded before Step 0,
 *      and with none to be had NO step runs (`skipPickDetail`).
 *   1. Anime-prefix video id (kitsu/mal/anidb/anilist): extract the
 *      cour-specific show id from target.id and resolve via yuna.moe.
 *      AIOMetadata's cour-aggregation patch encodes the cour-specific provider
 *      id directly, so this is exact.
 *   1.25. A tt-keyed season Fribb splits into several entries: the episode's
 *      own cour and its LOCAL episode (skipCourSplit.ts), any season number.
 *   1.5. A tt-keyed season > 1 (not split): the season-aware resolver.
 *   2. detail.mal_id / detail.kitsu_id / detail.anidb_id / detail.anilist_id:
 *      show-root anime ids from the meta detail. These are typically cour 1's
 *      ids for multi-cour shows, so they only match for cour 1 playback.
 *   3. Title-based search: last-resort exact-title match.
 * 2 and 3 never run for a tt-keyed season > 1 or a split season
 * (laterSeasonTt): they name the first cour.
 *
 * `log: false` silences the cascade's `[aniskip]` lines (the pre-scan logs its
 * own summary instead, so a background resolve is not mistaken for the
 * playing episode's).
 */
export async function resolveSkipCour(
  target: SkipCourTarget,
  detail: MetaDetail | null,
  opts: { log?: boolean } = {},
): Promise<SkipCour> {
  const log = opts.log !== false;
  const list = await skipPickDetail(target, detail);
  detail = list.detail;
  if (list.unknown) {
    if (log) console.info(`[aniskip] no episode list for ${target.id}, so the user match cannot be placed; no AniSkip entry`);
    return {
      malId: null, malSource: null, courEpisode: null, laterSeasonTt: true, splitSeason: true,
      ...skipCourEpisodes(target, null),
    };
  }
  let malId: number | null = null;
  const tryResolve = async (src: "kitsu" | "anidb" | "anilist", id: number | null | undefined) => {
    if (!id) return null;
    try {
      return await invoke<number | null>("resolve_mal_id", { source: src, id });
    } catch { return null; }
  };
  // Step 0: the playing episode's OWN cour ids, from the addon.
  // AIOMetadata stamps every video with the MAL entry of its cour
  // (`_malId` / `_malEpisode`, parsed as mal_id / mal_episode) and
  // the AniList one (anilistId / anilistEpisode). Either pair names
  // the exact AniSkip entry and its LOCAL episode, so it beats every
  // step below. A pair is used only whole: a cour id with some other
  // episode number is the very mis-pairing this exists to prevent.
  // Read from detail.videos, not `target`: the enrichment effect
  // stamps the AniList pair onto activeTarget only later.
  let courEpisode: number | null = null;
  const playingVideo = detail?.videos?.find((v) => v.id === target.id) ?? null;
  // Where the cour MAL id came from, for the detector's log:
  // "aiometadata" (the video's own pair), "anilist" (its AniList pair
  // resolved), else "aniskip" (this pipeline's AniSkip resolution).
  let malSource: string | null = null;
  if (playingVideo?.mal_id && playingVideo.mal_episode) {
    malId = playingVideo.mal_id;
    courEpisode = playingVideo.mal_episode;
    malSource = "aiometadata";
  } else if (playingVideo?.anilist_id && playingVideo.anilist_episode) {
    const viaAnilist = await tryResolve("anilist", playingVideo.anilist_id);
    if (viaAnilist) {
      malId = viaAnilist;
      courEpisode = playingVideo.anilist_episode;
      malSource = "anilist";
    }
  }
  if (malId && log) {
    console.info(
      `[aniskip] per-episode ids from the addon -> mal=${malId} ep=${courEpisode}`,
    );
  }
  // The split-season answer (Step 1.25's `cour` query, with the episode),
  // asked at most once per resolve: Step 0.5 needs it before a pick applies,
  // Step 1.25 reads the same answer. Undefined = not asked yet; null = nothing
  // to ask (a failed question is never null: resolveSplitCour).
  const splitQ = splitCourQuery(target);
  let splitAnswer: SplitCourAnswer | null | undefined;
  const askSplit = async (): Promise<SplitCourAnswer | null> => {
    if (splitAnswer === undefined) splitAnswer = splitQ ? await resolveSplitCour(splitQ) : null;
    return splitAnswer;
  };
  // Step 0.5: the user's "Fix match" pick for this title and season
  // (anilistMatches.ts). A deliberate choice, offered only where no exact
  // source matched, so it comes right after the addon's own pair and before
  // every other step: a wrong AniDB / Kitsu id from the addon (Step 2) never
  // beats it. Its MAL id, else its AniList id resolved, with the episode
  // number of the season. NEVER on a season Fribb splits into cours (the
  // Detail row offers no pick there either): the pick names ONE entry, and
  // an episode of the other part would take it with the season's episode
  // number (Part 1's MAL id with S1E13). Step 1.25 decides such a season.
  if (!malId) {
    const pick = skipCourPick(target, detail?.videos);
    if (pick && (await askSplit())?.split) {
      if (log) {
        console.info(`[aniskip] user match skipped: season s${splitQ?.season} `
          + (splitAnswer?.notReady ? "cannot be told apart from a split one" : "is split into cours"));
      }
    } else if (pick) {
      const viaPick = pick.m ?? await tryResolve("anilist", pick.a);
      if (viaPick) {
        malId = viaPick;
        courEpisode = Number.isFinite(target.episode_num as number) ? (target.episode_num as number) : null;
        malSource = "user-match";
        if (log) console.info(`[aniskip] user match -> mal=${malId} ep=${courEpisode}`);
      }
    }
  }
  // Step 1: parse cour-specific show id from target.id.
  // `kitsu:49240:9` -> ("kitsu", 49240); `mal:59978:9` is
  // already the MAL id (no round-trip needed).
  const idSegments = target.id.split(":");
  if (!malId && idSegments.length === 3) {
    const provider = idSegments[0].toLowerCase();
    const showId = Number(idSegments[1]);
    if (Number.isFinite(showId)) {
      if (provider === "mal") {
        malId = showId;
      } else if (provider === "kitsu" || provider === "anidb" || provider === "anilist") {
        malId = await tryResolve(provider as "kitsu" | "anidb" | "anilist", showId);
      }
    }
  }
  // Step 1.25: a SPLIT season (one IMDb season, several MAL entries: Slime
  // S2 is MAL 39551 for episodes 1-12 and MAL 41487 from S2E13, its own
  // episode 1). The cour is the EPISODE's, and AniSkip, its cache key, the
  // theme match, theme songs and the detector's mal_episode all read the
  // episode LOCAL to it, exactly like Step 0's pair. Asked for every tt-keyed
  // season (season 1 splits too: Spy x Family). When the season is split and
  // the episode has no cour, nothing below may stand in (they all name the
  // first cour): the detector then runs without a MAL id, as for any
  // unresolved later season. Unsplit seasons answer `split: false` and the
  // cascade below runs exactly as before.
  let splitSeason = false;
  if (!malId) {
    const q = splitQ;
    const split = await askSplit();
    if (q && split?.split) {
      splitSeason = true;
      if (split.malId != null && split.episode != null) {
        malId = split.malId;
        courEpisode = split.episode;
        malSource = "fribb-split";
      }
      if (log) {
        console.info(
          malId
            ? `[aniskip] split season s${q.season}: e${q.episode} -> mal=${malId} local ep=${courEpisode}`
            : `[aniskip] split season s${q.season}: no cour for e${q.episode ?? "?"}; ` +
              `not borrowing a season-level id, which names the first cour`,
        );
      }
    }
  } else {
    // Step 0 named the cour (an anime-provider id never has a query): the
    // season is still split for the prefetch's next-episode shortcut. A
    // pick (Step 0.5) already asked, and applied only on a season not split.
    if (splitAnswer !== undefined) splitSeason = splitAnswer?.split === true;
    else if (splitQ) splitSeason = (await resolveSplitCour({ ...splitQ, episode: null }))?.split === true;
  }
  // Step 1.5: SEASON-AWARE resolver for IMDb-keyed multi-season
  // anime. `detail.mal_id` (Step 2) is the SERIES-ROOT entry, which
  // MAL treats as season 1: for a season-2 IMDb id (tt...:2:E) it would
  // pair season 1's MAL id with a season-local episode and fetch
  // season 1's OP/ED; applied to season 2 those land mid-content and
  // (with OP on auto) yank the playhead partway through the episode.
  // `resolve_mal_for_aniskip` keys Fribb by (imdb, season) and returns
  // the SEASON-specific entry: the exact resolver the in-player
  // AniSkip menu already uses, which is why the menu showed the correct
  // mal=55825 for Hell's Paradise S2 while this auto-stamp used 46569
  // (S1). Gated to tt-style ids with season > 1: season 1 and anime-
  // prefix ids (Step 1) already resolve correctly. When it fails, the
  // series-level steps below are SKIPPED for these ids (see
  // laterSeasonTt): every one of them names the first cour.
  const laterSeasonTt = splitSeason || (target.id.startsWith("tt")
    && Number.isFinite(target.season as number) && (target.season as number) > 1);
  // A split season already asked the episode's cour above; the season-level
  // resolver has no answer for it (resolve_mal_for_aniskip returns null).
  if (!malId && laterSeasonTt && !splitSeason) {
    const seriesImdb = target.series_id?.startsWith("tt")
      ? target.series_id
      : target.id.split(":")[0];
    try {
      malId = await invoke<number | null>("resolve_mal_for_aniskip", {
        targetId:   target.id,
        seriesImdb,
        season:     target.season ?? null,
        title:      detail?.name ?? null,
      });
      if (malId && log) {
        console.info(
          `[aniskip] season-aware resolve (s${target.season}) → mal=${malId} ` +
          `(overrides series-root detail.mal_id=${detail?.mal_id ?? "none"})`,
        );
      }
    } catch (e) {
      if (log) console.warn(`[aniskip] season-aware resolve threw: ${String(e)}`);
    }
    if (!malId && log) {
      console.info(
        `[aniskip] no cour-specific MAL id for ${target.id} (season ${target.season}); ` +
        `not borrowing the series-level id, which names the first cour`,
      );
    }
  }
  // Step 2: meta-detail anime ids. Only hit when nothing above
  // resolved (legacy tt-style ids or unrecognised prefix), and
  // NEVER for a tt-keyed season > 1: every id here (mal, kitsu,
  // anidb, anilist, and the title search) is the SERIES entry,
  // which MAL treats as the first cour, and pairing it with a later
  // season's local episode fetched another cour's timings. Bleach
  // TYBW S3E7 (part 3) was stamped with part 1 ep 7's opening, tens
  // of seconds off. No window beats a wrong auto-skip.
  if (!malId && !laterSeasonTt) {
    malId = detail?.mal_id ?? null;
  }
  if (!malId && !laterSeasonTt) {
    malId = await tryResolve("kitsu",   detail?.kitsu_id)
         ?? await tryResolve("anidb",   detail?.anidb_id)
         ?? await tryResolve("anilist", (detail as { anilist_id?: number | null } | null)?.anilist_id);
  }
  if (!malId && !laterSeasonTt && detail?.name) {
    // Year hint from `release_info` ("2023" or "2023-2024").
    // Jikan's TV-only filter plus exact-title scoring keeps
    // false positives at bay; we never accept a fuzzy match.
    const yearMatch = (detail.release_info ?? "").match(/\b(19|20)\d{2}\b/);
    const year = yearMatch ? Number(yearMatch[0]) : null;
    try {
      malId = await invoke<number | null>("resolve_mal_id_by_title", {
        title: detail.name,
        year,
      });
    } catch { /* leave null, falls through to skip log */ }
  }
  return { malId, malSource, courEpisode, laterSeasonTt, splitSeason, ...skipCourEpisodes(target, courEpisode) };
}

/** The season 1 pick, when App stamped it on the playing target (which it does
 *  only with the episode list in hand) and it is still the one held. */
function stampedSeasonOnePick(target: SkipCourTarget): MatchPick | null {
  if (!target.anilist_from_pick) return null;
  const first = getAnilistPick(target.series_id ?? target.id, 1);
  return first && first.a === target.anilist_id ? first : null;
}

/** The user's AniList pick that names this target's cour: the pick for the
 *  title's root and the target's season (`getTargetPick`, which also says what
 *  an episode with no season reads). A pick is keyed per season, so it
 *  names that season's cour on any season above 0 (season 2 of a show whose
 *  later season Fribb does not list yet included). Season 0 never: a pick
 *  there is the title-level one (a movie). A season Fribb splits into cours
 *  never takes it: every caller asks the split step first (`askSplit` here,
 *  the AniSkip menu's split query, animeExtras' `pickMal`). Nor a season whose
 *  `videos` all carry AIOMetadata's same `anilist_id`: that exact id beats a
 *  pick, as on the Detail row, which then offers no Fix match to clear it
 *  (Step 0 can still miss it when that AniList entry has no MAL id yet).
 *  With no season and no list, App's stamp answers for the list it read when
 *  the episode loaded: the cached one can expire mid-episode. Only while it
 *  still names the season 1 pick: the stamp outlives a pick changed or cleared
 *  since. With no such stamp the skip chain and the menu load the list first
 *  (`skipPickDetail`).
 *  Shared by the skip chain, the AniSkip menu and the Details tabs
 *  (animeExtras.ts). */
export function skipCourPick(
  target: SkipCourTarget,
  videos?: readonly VideoEntry[] | null,
): MatchPick | null {
  const season = pickSeasonOf(target, videos);
  if (season === undefined && !videos?.length) {
    const first = stampedSeasonOnePick(target);
    if (first) return first;
  }
  if (season != null && seasonHasSharedAnilistId(videos, season)) return null;
  return getTargetPick(target, videos);
}

/**
 * Episode numbers for the resolved cour. Two numbers, never mixed.
 * `seasonEpisodeNum` is the addon's own, within its season (TVDB / TMDB
 * shaped): PublicMetaDB is keyed by it. `episodeNum` is LOCAL to the MAL
 * entry: AniSkip, its cache key, skip_ref, the neighbour profile and theme
 * songs are keyed by it, and the addon's cour-local number (Step 0) wins when
 * used. They differ whenever one season spans several MAL entries (Spy x
 * Family 1:15 is MAL Part 2 ep 3).
 *
 * The cascade already picked the cour-specific entry, so the matching episode
 * is VideoEntry's `episode_num` (cour-relative for cour-aggregated shows),
 * falling back to the id's trailing segment for shows whose VideoEntry lacks
 * the field.
 */
export function skipCourEpisodes(
  target: SkipCourTarget,
  courEpisode: number | null,
): { idEpisode: number; seasonEpisodeNum: number; episodeNum: number } {
  const idParts = target.id.split(":");
  const idEpisode = Number(idParts[idParts.length - 1]);
  const seasonEpisodeNum = Number.isFinite(target.episode_num as number)
    ? (target.episode_num as number)
    : idEpisode;
  const episodeNum = courEpisode != null ? courEpisode : seasonEpisodeNum;
  return { idEpisode, seasonEpisodeNum, episodeNum };
}
