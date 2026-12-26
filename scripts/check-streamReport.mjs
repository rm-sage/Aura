// Aura - (c) 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Checks src/streamReport.ts against messages in AIOStreams' own wording
// (its statistics.ts, filterer.ts and fetcher.ts). Run: node scripts/check-streamReport.mjs
import assert from "node:assert/strict";
import { buildSearchReport } from "../src/streamReport.ts";

const S = "AIOStreams";
const m = (title, description, addon_name = S) => ({ title, description, addon_name });
const run = (p) => buildSearchReport({ errors: [], warnings: [], info: [], stats: [], ...p });
const summary = (dot, name, streams, time, details = "Successfully fetched streams.") => m(
  `${dot} [${name}] Scrape Summary`,
  `✔ Status      : ${dot === "🟢" ? "SUCCESS" : "PARTIAL SUCCESS"}\n📦 Streams    : ${streams}\n📋 Details    : ${details}\n⏱️ Time       : ${time}`);

// Nothing sent.
assert.equal(run({}).empty, true);
assert.equal(run({}).hasProblem, false);

// Filter reasons: one message per rule, largest first, details kept.
{
  const r = run({ warnings: [
    m("🔍 Removal Reasons", "📌 Excluded Resolution (96)\n    • 71× 480p\n    • 25× 360p"),
    m("🔍 Removal Reasons", "📌 Title Matching (148)\n    • 148× Dune (1984): a remake\nwrapped"),
    m("🔍 Included Reasons", "📌 Required SEL (3)\n    • 3× cached(streams)"),
  ] });
  assert.deepEqual(r.removed.map((x) => [x.label, x.count]), [["Title matching", 148], ["Excluded resolution", 96]]);
  assert.deepEqual(r.removed[1].details, [{ count: 71, text: "480p" }, { count: 25, text: "360p" }]);
  assert.equal(r.removed[0].details[0].text, "Dune (1984): a remake wrapped");
  assert.equal(r.removedTotal, 244);
  assert.deepEqual(r.included.map((x) => [x.label, x.count]), [["Required SEL", 3]]);
  assert.equal(r.notes.length, 0);
}

// Older shape: every rule in one message.
assert.equal(run({ warnings: [m("🔍 Removal Reasons", "📌 A Rule (2)\n  • 2× x\n\n  📌 B Rule (5)\n  • 5× y")] }).removed.length, 2);

// Addons: clean, partial (its error is also sent alone: once in the report), failed, timed out.
{
  const r = run({
    errors: [
      summary("🟠", "Comet | RD", 144, "2.9s", "Fetched streams with errors:\n    • Comet: Rate limited"),
      m("[❌] Comet", "Rate limited"),
      m("[❌] Zilean", "Request to https://user:pw@z.test/eyJhcGkiOiJ0b2tlbiJ9/stream timed out after 5000ms"),
      m("[❌] Knaben", "fetch failed"),
    ],
    stats: [summary("🟢", "Torrentio", 210, "1.1s")],
  });
  assert.deepEqual(r.addons.map((a) => [a.name, a.state, a.streams, a.time]), [
    ["Zilean", "failed", null, null], ["Knaben", "failed", null, null],
    ["Comet | RD", "partial", 143, "2.9s"], ["Torrentio", "ok", 210, "1.1s"]]);
  assert.equal(r.addons[0].timedOut, true);
  assert.equal(r.addons[1].timedOut, false);
  assert.equal(r.addons[0].detail, "Request to https://z.test timed out after 5000ms");
  assert.equal(r.addons[2].detail, "Comet: Rate limited");
  assert.equal(r.found, 353);
  assert.deepEqual(r.foundSources, [S]);
  assert.equal(r.hasProblem, true);
}

// Two addons failing with the same words: both stay. An untitled error is told
// once, and an addon that only sent an error returned no streams.
{
  const words = "The operation was aborted due to timeout";
  const r = run({ errors: [
    summary("🟠", "Comet", 1, "2.9s", `Fetched streams with errors:\n    • Unknown error: ${words}`),
    m("[❌] Comet", words), m("[❌] Zilean", words)] });
  assert.deepEqual(r.addons.map((a) => [a.name, a.state, a.streams]), [["Zilean", "failed", null], ["Comet", "partial", 0]]);
}

// No part of an address after its host is shown, whatever it holds.
for (const [url, want] of [
  ["https://a.test/x=(cam)|rd=KEY/manifest.json", "https://a.test"], ["https://a.test/it's/KEY", "https://a.test"],
  ["(see https://a.test/KEY).", "(see https://a.test)."], ["<https://a.test/KEY>", "<https://a.test>"],
  ["stremio://a.test/KEY?q=KEY#KEY now", "stremio://a.test now"], ['"https://a.test/KEY", then', '"https://a.test", then'],
]) assert.equal(run({ errors: [m("[❌] A", url)] }).addons[0].detail, want);

// Timing, sub lines, plain lines and the total.
{
  const r = run({ stats: [
    m("⏱️ Pipeline Timing", "📥 Fetch: 2.9s\n🔍 Filter: 120ms\n────────────────────\n⏱️ Total: ~3.2s"),
    m("🔗 Service Wrap Breakdown", "⏱️ Total: 80ms (1 service)\n────────────────────\n☁️ RD (120 torrents | ✅ 12 cached)\n    • Magnet check: 60ms"),
  ] });
  assert.equal(r.totalTime, "3.2s");
  assert.deepEqual(r.timings[0].rows[0], { label: "Fetch", value: "2.9s", sub: false });
  assert.equal(r.timings[0].rows.length, 3);
  assert.deepEqual(r.timings[1].rows.slice(1), [
    { label: "RD (120 torrents | ✅ 12 cached)", value: null, sub: false },
    { label: "Magnet check", value: "60ms", sub: true }]);
}

// Unknown messages are kept as written, in every bucket.
{
  const r = run({
    warnings: [m("🧩 Config Variants", "🧩 anime (auto)"), m("🔍 Removal Reasons", "a shape from the future")],
    info: [m("📅 Early Release", "Verified")],
    stats: [m("Cache", "Total entries: 40"), m("🟢 [New] Scrape Summary", "something else")],
    errors: [m(null, "Invalid config", "Other")],
  });
  assert.deepEqual(r.notes.map((n) => [n.title, n.text]), [
    ["Config Variants", "anime (auto)"], ["Removal Reasons", "a shape from the future"], ["Early Release", "Verified"],
    ["Cache", "Total entries: 40"], ["[New] Scrape Summary", "something else"]]);
  assert.deepEqual([r.addons[0].name, r.addons[0].detail], ["Other", "Invalid config"]);
  assert.equal(r.found, null);
}

// A summary without a count: no total is claimed. Two sources: no single time.
assert.equal(run({ stats: [summary("🟢", "A", "n/a", "1s"), summary("🟢", "B", 4, "1s")] }).found, null);
assert.equal(run({ stats: [m("⏱️ Pipeline Timing", "⏱️ Total: ~3s"), m("⏱️ Pipeline Timing", "⏱️ Total: ~4s", "Two")] }).totalTime, null);

console.log("streamReport: all checks passed");
