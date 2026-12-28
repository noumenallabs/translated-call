import { test } from "node:test";
import assert from "node:assert/strict";
import { createLoopGuard } from "../src/loop-guard.ts";

const LINE = "ఈ పట్టు చీర చాలా బాగుంది, అంచు అసలైన జరీ పని";

test("drops our own voice when it comes back during or right after playback", () => {
  const guard = createLoopGuard();
  guard.recordPlayed("shopper", LINE, 1_000, 2_000);
  assert.equal(guard.isEcho("shopper", LINE, 2_000), true);
  assert.equal(guard.isEcho("shopper", LINE.replace(",", ""), 6_000), true);
  assert.equal(guard.isEcho("shopper", "నాకు మెరూన్ రంగు చీర కావాలి అండీ ఇప్పుడే", 2_000), false);
  assert.equal(guard.isEcho("shopper", LINE, 7_001), false, "too late to be an echo");
  assert.equal(guard.isEcho("stylist", LINE, 2_000), false, "the other microphone");
  guard.reset();
  assert.equal(guard.isEcho("shopper", LINE, 2_000), false);
});

test("an echo may be written differently: digits or words, ज़ or ज, spacing", () => {
  const guard = createLoopGuard();
  guard.recordPlayed("shopper", "इस रेशमी साड़ी की आख़िरी कीमत 18,500 है जी", 0, 2_000);
  assert.equal(guard.isEcho("shopper", "इस रेशमी साडी की आखिरी कीमत अठारह हज़ार पाँच सौ है जी।", 2_500), true);
});

test("counts from when a line is heard: lines wait for the one before them", () => {
  const guard = createLoopGuard();
  guard.recordPlayed("shopper", "నమస్కారం అండీ, మీకు ఏ రంగు ఇష్టం", 0, 8_000);
  guard.recordPlayed("shopper", LINE, 500, 3_000);
  guard.recordPlayed("shopper", LINE, 900, 3_000); // its length is known now
  assert.equal(guard.isEcho("shopper", LINE, 5_000), false, "not played yet");
  assert.equal(guard.isEcho("shopper", LINE, 14_000), true);
  assert.equal(guard.isEcho("shopper", LINE, 15_100), false);
});

test("never drops a reply that only resembles the line, or a short one", () => {
  const cases: Array<[played: string, reply: string]> = [
    // another person
    ["आपको लाल रंग पसंद है", "मुझे लाल रंग पसंद है"],
    ["तो क्या आपको यह लाल रंग वाली साड़ी पसंद है", "तो क्या मुझको यह लाल रंग वाली साड़ी पसंद है"],
    ["இந்த சிவப்பு பட்டு புடவை உங்களுக்கு ரொம்ப நல்லா இருக்கும்", "இந்த சிவப்பு பட்டு புடவை எங்களுக்கு ரொம்ப நல்லா இருக்கும்"],
    // a question
    ["इस साड़ी की कीमत पाँच सौ रुपये है जी", "क्या इस साड़ी की कीमत पाँच सौ रुपये है जी"],
    ["इस साड़ी की कीमत पाँच सौ रुपये है जी", "इस साड़ी की कीमत पाँच सौ रुपये है जी?"],
    [LINE, LINE.replace("బాగుంది", "బాగుందా")],
    // another price
    ["इस रेशमी साड़ी की आख़िरी कीमत 900 रुपये है", "इस रेशमी साड़ी की आख़िरी कीमत 700 रुपये है"],
    ["या रेशमी साडीची शेवटची किंमत पाचशे रुपये आहे", "या रेशमी साडीची शेवटची किंमत चारशे रुपये आहे"],
    // part of it
    [LINE, LINE.split(" ").slice(0, 7).join(" ")],
    // short lines are repeated to confirm them
    ["ठीक है", "ठीक है"],
    ["कीमत 500 रुपये है", "कीमत 500 रुपये है"],
    ["किंमत पाचशे रुपये आहे", "किंमत पाचशे रुपये आहे"],
    ["यह साड़ी कितने की है", "यह साड़ी कितने की है"],
  ];
  for (const [played, reply] of cases) {
    const guard = createLoopGuard();
    guard.recordPlayed("shopper", played, 0, 2_000);
    assert.equal(guard.isEcho("shopper", reply, 1_500), false, reply);
  }
});

test("the same words begun after the voice has ended are an answer, not its echo", () => {
  const guard = createLoopGuard();
  guard.recordPlayed("shopper", LINE, 1_000, 2_000); // until 3,000
  assert.equal(guard.isEcho("shopper", LINE, 5_500, 1_400), true, "began while it played");
  assert.equal(guard.isEcho("shopper", LINE, 5_500, 3_500), true, "the phone network is a little late");
  assert.equal(guard.isEcho("shopper", LINE, 6_500, 4_300), false);
});
