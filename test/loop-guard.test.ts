import { test } from "node:test";
import assert from "node:assert/strict";
import { createLoopGuard } from "../src/loop-guard.ts";

test("drops exact and near-exact echoes within 10s (threshold 0.8)", () => {
  const guard = createLoopGuard();
  const t0 = 1_000;
  guard.recordPlayed("shopper", "ఈ చీర ధర పదిహేను వేల రూపాయలు", t0, 2_000);

  // After playing + 1s grace (t = 5000), threshold should be 0.8
  const exact = guard.checkTranscript("shopper", "ఈ చీర ధర పదిహేను వేల రూపాయలు", t0 + 5_000);
  assert.equal(exact.drop, true);
  assert.equal(exact.threshold, 0.8);
  assert.equal(exact.similarity, 1);
  assert.ok(exact.reason);

  const near = guard.checkTranscript("shopper", "ఈ చీర ధర పదిహేను వేలు రూపాయలు", t0 + 6_000);
  assert.equal(near.drop, true);
  assert.equal(near.threshold, 0.8);
  assert.ok(near.similarity >= 0.8);

  const unrelated = guard.checkTranscript("shopper", "నాకు మెరూన్ రంగు కావాలి", t0 + 6_000);
  assert.equal(unrelated.drop, false);
  assert.equal(unrelated.threshold, 0.8);
});

test("uses lower threshold 0.6 while playing + 1s grace, then 0.8 afterwards", () => {
  const guard = createLoopGuard();
  const t0 = 10_000;
  guard.recordPlayed("shopper", "ఈ చీర ధర పదిహేను వేల రూపాయలు", t0, 3_000);

  // Partial echo (~0.667 similarity)
  const partialEcho = "ఈ చీర ధర పదిహేను";

  // While playing
  const during = guard.checkTranscript("shopper", partialEcho, t0 + 1_500);
  assert.equal(during.threshold, 0.6);
  assert.equal(during.drop, true);
  assert.ok(during.similarity >= 0.6 && during.similarity < 0.8);

  // Within +1s grace after playback ends (ends at t0 + 3000, grace ends at t0 + 4000)
  const grace = guard.checkTranscript("shopper", partialEcho, t0 + 3_900);
  assert.equal(grace.threshold, 0.6);
  assert.equal(grace.drop, true);

  // After grace period ends, threshold returns to 0.8 so partial echo is NOT dropped
  const afterGrace = guard.checkTranscript("shopper", partialEcho, t0 + 4_500);
  assert.equal(afterGrace.threshold, 0.8);
  assert.equal(afterGrace.drop, false);
});

test("expires played lines after 10s", () => {
  const guard = createLoopGuard();
  const t0 = 50_000;
  guard.recordPlayed("stylist", "इसकी कीमत अठारह हज़ार है", t0, 1_000);

  const within = guard.checkTranscript("stylist", "इसकी कीमत अठारह हज़ार है", t0 + 10_000);
  assert.equal(within.drop, true);

  const expired = guard.checkTranscript("stylist", "इसकी कीमत अठारह हज़ार है", t0 + 10_001);
  assert.equal(expired.drop, false);
  assert.equal(expired.similarity, 0);
  assert.equal(expired.threshold, 0.8);
});

test("keeps shopper and stylist directions isolated and supports reset()", () => {
  const guard = createLoopGuard();
  const t0 = 0;
  guard.recordPlayed("shopper", "నమస్కారం అండీ", t0, 1_000);

  // Stylist direction must not be affected by shopper playback
  const otherDir = guard.checkTranscript("stylist", "నమస్కారం అండీ", t0 + 500);
  assert.equal(otherDir.drop, false);
  assert.equal(otherDir.threshold, 0.8);
  assert.equal(otherDir.similarity, 0);

  guard.reset();
  const afterReset = guard.checkTranscript("shopper", "నమస్కారం అండీ", t0 + 500);
  assert.equal(afterReset.drop, false);
  assert.equal(afterReset.similarity, 0);
});
