// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Hand-written cases for src/pickOverride.ts (when AIOMetadata's exact season
// AniList id beats the user's Fix match pick).
//
//   node --experimental-strip-types scripts/check-pickOverride.mjs
//
// The module is import-free. Nothing here touches the network.

import assert from "node:assert/strict";

const { seasonHasSharedAnilistId, pickOverriddenByExactId } = await import("../src/pickOverride.ts");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const v = (season, anilist_id) => ({ season, anilist_id });

check("one id on every video of the season is exact", () => {
  assert.equal(seasonHasSharedAnilistId([v(1, 5), v(1, 5), v(2, 9)], 1), true);
});

check("a split cour (two ids) is not exact", () => {
  assert.equal(seasonHasSharedAnilistId([v(1, 5), v(1, 6)], 1), false);
});

check("one video without an id is not exact", () => {
  assert.equal(seasonHasSharedAnilistId([v(1, 5), v(1, null)], 1), false);
});

check("no videos, or none in the season, is not exact", () => {
  assert.equal(seasonHasSharedAnilistId([], 1), false);
  assert.equal(seasonHasSharedAnilistId(null, 1), false);
  assert.equal(seasonHasSharedAnilistId([v(2, 9)], 1), false);
});

check("a video with no season counts as season 0", () => {
  assert.equal(seasonHasSharedAnilistId([v(null, 3)], 0), true);
});

check("nothing cached leaves the pick alone", () => {
  assert.equal(pickOverriddenByExactId(null, 1), false);
  assert.equal(pickOverriddenByExactId({ media_type: "series" }, 1), false);
});

check("a movie's pick always stands", () => {
  assert.equal(pickOverriddenByExactId({ media_type: "movie", videos: [v(1, 5)] }, 0), false);
});

check("a title-level pick on a series reads season 1", () => {
  assert.equal(pickOverriddenByExactId({ media_type: "series", videos: [v(1, 5), v(1, 5)] }, 0), true);
  assert.equal(pickOverriddenByExactId({ media_type: "series", videos: [v(1, 5), v(1, null)] }, 0), false);
});

check("a season pick reads its own season", () => {
  assert.equal(pickOverriddenByExactId({ media_type: "series", videos: [v(1, 5), v(2, 7)] }, 2), true);
  assert.equal(pickOverriddenByExactId({ media_type: "series", videos: [v(1, 5), v(2, null)] }, 2), false);
});

console.log(`\n${passed} checks passed`);
