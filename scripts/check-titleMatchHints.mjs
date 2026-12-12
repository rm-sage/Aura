// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for src/titleMatchHints.ts (the AniList strict title
// match's hints: which titles may be judged by title, and the year and
// episode count they are judged with).
//
//   node --experimental-strip-types scripts/check-titleMatchHints.mjs
//
// The module is import-free. Nothing here touches the network.

import assert from "node:assert/strict";

const { titleMatchHints } = await import("../src/titleMatchHints.ts");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const ep = (season, episode, released = null) => ({ season, episode, released });
const detail = (name, release_info, released = null) => ({ name, release_info, released });
const movie = (name, release_info, genres, extra = {}) => ({ id: "tt1", name, release_info, genres, ...extra });

// Release that Witch: one season of 8, 2026.
const witch = detail("Release that Witch", "2026-");
const witchVideos = Array.from({ length: 8 }, (_, i) => ep(1, i + 1, `2026-01-${String(10 + i).padStart(2, "0")}T00:00:00.000Z`));

check("one season at season 1 gives title, year and episodes", () => {
  assert.deepEqual(titleMatchHints(witch, witchVideos, 1, false), { title: "Release that Witch", year: 2026, episodes: 8 });
});

check("one season at title level (season null) qualifies", () => {
  assert.deepEqual(titleMatchHints(witch, witchVideos, null, false), { title: "Release that Witch", year: 2026, episodes: 8 });
});

check("\"2026-\" reads 2026", () => {
  assert.equal(titleMatchHints(detail("X", "2026-"), [ep(1, 1)], 1, false)?.year, 2026);
});

check("a year range reads its first year", () => {
  assert.equal(titleMatchHints(detail("X", "2019-2026"), [ep(1, 1)], 1, false)?.year, 2019);
});

check("two seasons -> null", () => {
  const vids = [ep(1, 1), ep(1, 2), ep(2, 1)];
  assert.equal(titleMatchHints(witch, vids, 1, false), null);
  assert.equal(titleMatchHints(witch, vids, null, false), null);
});

check("season 2 -> null", () => {
  assert.equal(titleMatchHints(witch, [ep(2, 1), ep(2, 2)], 2, false), null);
});

check("season 0 (Specials) -> null", () => {
  assert.equal(titleMatchHints(witch, [ep(1, 1), ep(0, 1)], 0, false), null);
});

check("specials do not count as a second season, nor as episodes", () => {
  const vids = [...witchVideos, ep(0, 1), ep(0, 2)];
  assert.deepEqual(titleMatchHints(witch, vids, 1, false), { title: "Release that Witch", year: 2026, episodes: 8 });
});

check("release_info \"-\" and no video dates -> null", () => {
  assert.equal(titleMatchHints(detail("X", "-"), [ep(1, 1), ep(1, 2)], 1, false), null);
});

check("empty release_info falls back to the earliest video date", () => {
  const vids = [ep(1, 2, "2025-01-08T00:00:00.000Z"), ep(1, 1, "2024-12-31T00:00:00.000Z")];
  assert.equal(titleMatchHints(detail("X", ""), vids, 1, false)?.year, 2024);
});

check("movie -> episodes null, season ignored", () => {
  assert.deepEqual(
    titleMatchHints(movie("Some Movie", "2024", ["Romance", "Animation"]), [], null, true),
    { title: "Some Movie", year: 2024, episodes: null },
  );
  assert.equal(titleMatchHints(movie("Some Movie", "2024", [" anime "]), [], 2, true)?.year, 2024);
});

check("a live-action movie -> null, whatever its language and country", () => {
  // tt10228546 shares title, year and format with AniList 109125.
  const film = movie("Love Me, Love Me Not", "2020", ["Drama", "Romance"]);
  assert.equal(titleMatchHints(film, [], null, true), null);
  const ja = { ...film, original_language: "ja", production_countries: ["JP"] };
  assert.equal(titleMatchHints(ja, [], null, true), null);
  assert.equal(titleMatchHints(movie("Some Movie", "2024", null), [], null, true), null);
  assert.equal(titleMatchHints(movie("Some Movie", "2024", []), [], null, true), null);
});

check("a movie under an anime-database id needs no genre", () => {
  for (const id of ["kitsu:1", "mal:1", "anidb:1", "anilist:1"]) {
    assert.equal(titleMatchHints(movie("Some Movie", "2024", [], { id }), [], null, true)?.year, 2024);
  }
});

check("movie with no year anywhere -> null", () => {
  assert.equal(titleMatchHints(movie("Some Movie", null, ["Animation"]), [], null, true), null);
});

check("no detail or an empty name -> null", () => {
  assert.equal(titleMatchHints(null, witchVideos, 1, false), null);
  assert.equal(titleMatchHints(detail("   ", "2026"), witchVideos, 1, false), null);
});

check("a series with no videos -> null (no episode count)", () => {
  assert.equal(titleMatchHints(witch, [], null, false), null);
  assert.equal(titleMatchHints(witch, undefined, null, false), null);
});

check("videos with no season number count as season 1", () => {
  const vids = [ep(null, 1), ep(null, 2), ep(null, 3)];
  assert.deepEqual(titleMatchHints(detail("X", "2023"), vids, null, false), { title: "X", year: 2023, episodes: 3 });
});

check("the title is trimmed and capped at 200 chars", () => {
  const long = "A".repeat(250);
  assert.equal(titleMatchHints(detail(`  ${long}  `, "2020"), [ep(1, 1)], 1, false)?.title.length, 200);
  assert.equal(titleMatchHints(detail("  Spaced  ", "2020"), [ep(1, 1)], 1, false)?.title, "Spaced");
});

console.log(`\n${passed} passed`);
