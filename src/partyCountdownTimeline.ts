// Aura - © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// The Watch Party start countdown's one timeline, in ms from its start (the
// relay's `at` minus PARTY_COUNTDOWN_MS). Import-free: the store, the waiting
// room and the sound read it, and the keyframes in styles/glass-player.css
// ("Watch Party waiting room") are written against the same numbers (a
// percent there is ms / 60). Change one, change them all.
//
//   0      the leader fades in
//   500    5   (a number every second, each with an 808 hit)
//   1500   4
//   2500   3   (the riser starts under it)
//   3500   2
//   4500   1   (the big hit, ringing out under the black)
//   0-5300 the art dims to black
//   5400   the leader is gone: the screen is black
//   5600   the black fades up onto the held first frame
//   5950   the frame is uncovered
//   6000   playback starts on every client

/** The whole countdown. The relay clamps a request to 2 to 6 s: never more. */
export const PARTY_COUNTDOWN_MS = 6000;
/** When the first number ("5") lands. */
export const COUNTDOWN_LEAD_MS = 500;
/** How many numbers (5 down to 1). */
export const COUNTDOWN_BEATS = 5;
/** One number's length. */
export const COUNTDOWN_BEAT_MS = 1000;
