import { test } from "node:test";
import assert from "node:assert/strict";
import { createLoopGuard } from "../src/loop-guard.ts";

const LINE = "ఈ పట్టు చీర చాలా బాగుంది, అంచు అసలైన జరీ పని";

test("drops our own voice when it comes back during or right after playback", () => {
  const guard = createLoopGuard();
  guard.recordPlayed("shopper", LINE, 1_000, 2_000);
  assert.equal(guard.checkTranscript("shopper", LINE, 2_000).drop, true);
  assert.equal(guard.checkTranscript("shopper", LINE.replace("బాగుంది", "బాగున్నది"), 6_000).drop, true);
  assert.equal(guard.checkTranscript("shopper", "నాకు మెరూన్ రంగు చీర కావాలి", 2_000).drop, false);
  assert.equal(guard.checkTranscript("shopper", LINE, 7_001).drop, false, "too late to be an echo");
});

test("a part of the line is an echo only while it plays", () => {
  const guard = createLoopGuard();
  const part = LINE.split(" ").slice(0, 6).join(" ");
  guard.recordPlayed("shopper", LINE, 10_000, 3_000);
  assert.equal(guard.checkTranscript("shopper", part, 11_500).drop, true);
  assert.equal(guard.checkTranscript("shopper", part, 13_900).drop, true);
  assert.equal(guard.checkTranscript("shopper", part, 14_500).drop, false);
});

test("counts from when a line is heard: lines wait for the one before them", () => {
  const guard = createLoopGuard();
  guard.recordPlayed("shopper", "నమస్కారం అండీ, మీకు ఏ రంగు ఇష్టం", 0, 8_000);
  guard.recordPlayed("shopper", LINE, 500, 3_000);
  guard.recordPlayed("shopper", LINE, 900, 3_000); // its length is known now
  assert.equal(guard.checkTranscript("shopper", LINE, 5_000).drop, false, "not played yet");
  assert.equal(guard.checkTranscript("shopper", LINE, 14_000).drop, true);
  assert.equal(guard.checkTranscript("shopper", LINE, 15_100).drop, false);
});

test("never drops a short reply with a price or a question", () => {
  const cases: Array<[played: string, reply: string]> = [
    ["कीमत 500 रुपये है", "500 रुपये है?"],
    ["कीमत 500 रुपये है", "कीमत 500 रुपये है"],
    ["कीमत पाँच सौ रुपये है", "कीमत पाँच सौ रुपये है"],
    ["किंमत पाचशे रुपये आहे", "किंमत पाचशे रुपये आहे"],
    ["यह साड़ी कितने की है", "यह साड़ी कितने की है"],
    ["यह साड़ी अच्छी है", "यह साड़ी अच्छी है?"],
  ];
  for (const [played, reply] of cases) {
    const guard = createLoopGuard();
    guard.recordPlayed("shopper", played, 0, 2_000);
    assert.equal(guard.checkTranscript("shopper", reply, 2_500).drop, false, reply);
  }
});

test("the same long sentence with another price is a counter-offer", () => {
  const guard = createLoopGuard();
  guard.recordPlayed("shopper", "इस रेशमी साड़ी की आख़िरी कीमत 900 रुपये है", 0, 2_000);
  assert.equal(guard.checkTranscript("shopper", "इस रेशमी साड़ी की आख़िरी कीमत 700 रुपये है", 2_500).drop, false);
  assert.equal(guard.checkTranscript("shopper", "इस रेशमी साड़ी की आख़िरी कीमत 900 रुपये है", 2_500).drop, true);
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

test("does not drop short 1-2 word acknowledgements even at similarity 1.0", () => {
  const guard = createLoopGuard();
  const t0 = 2_000;
  guard.recordPlayed("stylist", "ठीक है", t0, 800);

  const reply = guard.checkTranscript("stylist", "ठीक है", t0 + 4_000);
  assert.equal(reply.drop, false);
  assert.equal(reply.similarity, 1);

  guard.recordPlayed("shopper", "సరే", t0, 500);
  assert.equal(guard.checkTranscript("shopper", "సరే", t0 + 300).drop, false);
});

test("does not drop exact 0.6 partial price repeat during playback tail", () => {
  const guard = createLoopGuard();
  const t0 = 5_000;
  // Exact repro from PR review: shopper repeating the price scores exactly 0.6 during playback tail.
  guard.recordPlayed("shopper", "దీని ధర పద్దెనిమిది వేల ఐదు వందల రూపాయలు", t0, 2_000);
  const priceEcho = guard.checkTranscript("shopper", "పద్దెనిమిది వేల ఐదు వందల", t0 + 2_500);
  assert.equal(priceEcho.threshold, 0.6);
  assert.equal(priceEcho.similarity, 0.6);
  assert.equal(priceEcho.drop, false);
});

