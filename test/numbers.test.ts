import { test } from "node:test";
import assert from "node:assert/strict";
import { lockNumbers, checkPlaceholders, restoreNumbers } from "../src/numbers.ts";

const values = (s: string) => lockNumbers(s).numbers.map((n) => n.value);

test("Hindi prices, scales and fractions", () => {
  assert.deepEqual(values("इसकी कीमत अठारह हज़ार पाँच सौ रुपये है।"), [18500]);
  assert.deepEqual(values("पंद्रह हज़ार में तो नहीं हो पाएगा, सत्रह हज़ार आख़िरी है।"), [15000, 17000]);
  assert.deepEqual(values("साढ़े चार हज़ार"), [4500]);
  assert.deepEqual(values("सवा दो सौ"), [225]);
  assert.deepEqual(values("पौने दो लाख"), [175000]);
  assert.deepEqual(values("डेढ़ सौ"), [150]);
  assert.deepEqual(values("ढाई हजार"), [2500]);
  assert.deepEqual(values("पांच दशमलव पांच मीटर"), [5.5]);
});

test("Telugu with fused endings, halves and ordinals", () => {
  assert.deepEqual(values("పదిహేను వేలకి ఇస్తారా?"), [15000]);
  assert.deepEqual(values("పద్దెనిమిది వేల ఐదు వందల రూపాయలు"), [18500]);
  assert.deepEqual(values("ఐదున్నర మీటర్లు"), [5.5]);
  assert.deepEqual(values("పెళ్లి వచ్చే నెల పదో తారీఖు"), [10]);
  assert.deepEqual(values("ఇరవైఐదు వేలు"), [25000]);
  assert.deepEqual(values("నాలుగు నుంచి ఐదు రోజుల్లో"), [4, 5]);
});

test("English and digits in code-mixed speech", () => {
  assert.deepEqual(values("it is fifteen thousand only"), [15000]);
  assert.deepEqual(values("twenty-five hundred"), [2500]);
  assert.deepEqual(values("five point five meters"), [5.5]);
  assert.deepEqual(values("నా సైజు 38"), [38]);
  assert.deepEqual(values("₹18,500 ఇస్తాను"), [18500]);
  assert.deepEqual(values("Rs. 2,50,000"), [250000]);
  assert.deepEqual(values("५००० रुपये"), [5000]);
});

test("words that only look like numbers stay as words", () => {
  assert.deepEqual(values("थोड़ा और दिखा दो"), []); // दो = give
  assert.deepEqual(values("एक मिनट, मैं स्टॉक चेक करके बताती हूँ।"), []);
  assert.deepEqual(values("ఒక్క నిమిషం ఆగండి"), []);
  assert.deepEqual(values("సరే, ఈ రెండూ ఫైనల్ చేయండి."), []); // both
  assert.deepEqual(values("ఒకటే రంగు కాదు"), []); // the same colour
  assert.deepEqual(values("దాన్ని ఆరబెట్టండి"), []);
  assert.deepEqual(values("show this one"), []);
});

test("small numbers lock next to a unit, a range or alone when unambiguous", () => {
  assert.deepEqual(values("रानी पिंक में सिर्फ़ एक पीस बचा है।"), [1]);
  assert.deepEqual(values("हैदराबाद में चार से पाँच दिन में"), [4, 5]);
  assert.deepEqual(values("तीन लेंगी तो हर साड़ी पर पाँच प्रतिशत छूट"), [3, 5]);
  assert.deepEqual(values("మూడు తీసుకుంటే ఏమైనా డిస్కౌంట్ ఉందా?"), [3]);
});

test("placeholder check and restore", () => {
  const { masked, numbers } = lockNumbers("पंद्रह हज़ार में तो नहीं, सत्रह हज़ार आख़िरी है।");
  assert.equal(masked, "⟦N1⟧ में तो नहीं, ⟦N2⟧ आख़िरी है।");
  assert.equal(checkPlaceholders("⟦N1⟧కి కుదరదు, ⟦N2⟧ చివరి ధర.", numbers).ok, true);
  assert.deepEqual(checkPlaceholders("⟦N1⟧కి కుదరదు, ⟦N1⟧ చివరి.", numbers), { ok: false, missing: ["N2"], duplicated: ["N1"], unknown: [] });
  assert.deepEqual(checkPlaceholders("⟦ N1 ⟧ ⟦N2⟧ ⟦N3⟧", numbers).unknown, ["N3"]);
  assert.equal(restoreNumbers("⟦N1⟧కి కుదరదు, ⟦N2⟧ చివరి ధర.", numbers), "15,000కి కుదరదు, 17,000 చివరి ధర.");
  assert.equal(restoreNumbers("x ⟦N1⟧", lockNumbers("Rs 125000").numbers), "x ₹1,25,000");
});

test("spoken currency words set currency flag and avoid double currency", () => {
  const hi1 = lockNumbers("इसकी कीमत अठारह हज़ार पाँच सौ रुपये है।");
  assert.equal(hi1.masked, "इसकी कीमत ⟦N1⟧ है।");
  assert.equal(hi1.numbers[0].value, 18500);
  assert.equal(hi1.numbers[0].currency, true);
  assert.equal(restoreNumbers("దీని ధర ⟦N1⟧.", hi1.numbers), "దీని ధర ₹18,500.");

  const hi2 = lockNumbers("पांच सौ रुपए");
  assert.equal(hi2.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", hi2.numbers), "₹500");

  const hi3 = lockNumbers("पांच सौ रूपये");
  assert.equal(hi3.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", hi3.numbers), "₹500");

  const te = lockNumbers("పద్దెనిమిది వేల ఐదు వందల రూపాయలు");
  assert.equal(te.masked, "⟦N1⟧");
  assert.equal(te.numbers[0].value, 18500);
  assert.equal(te.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", te.numbers), "₹18,500");

  const en = lockNumbers("five hundred rupees only");
  assert.equal(en.masked, "⟦N1⟧ only");
  assert.equal(en.numbers[0].value, 500);
  assert.equal(en.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", en.numbers), "₹500");

  const devanagari = lockNumbers("५००० रुपये");
  assert.equal(devanagari.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", devanagari.numbers), "₹5,000");

  // Lone currency word without a number is untouched
  assert.deepEqual(lockNumbers("रुपये में बताइए").numbers, []);
});

test("Telugu fused suffix and ordinal metadata", () => {
  const bargain = lockNumbers("పదిహేను వేలకి ఇస్తారా?");
  assert.equal(bargain.numbers[0].value, 15000);
  assert.equal(bargain.numbers[0].suffix, "కి");
  assert.equal(bargain.numbers[0].ordinal, undefined);
  assert.equal(restoreNumbers("⟦N1⟧ में देंगी?", bargain.numbers), "15,000 में देंगी?");

  const date = lockNumbers("పెళ్లి వచ్చే నెల పదో తారీఖు");
  assert.equal(date.numbers[0].value, 10);
  assert.equal(date.numbers[0].ordinal, true);
  assert.equal(date.numbers[0].suffix, "ో");

  const plain = lockNumbers("ఇరవైఐదు వేలు");
  assert.equal(plain.numbers[0].suffix, undefined);
  assert.equal(plain.numbers[0].ordinal, undefined);

  // Telugu gram unit still locks small number after deduplicating గ్రాము
  assert.deepEqual(values("ఒక గ్రాము జరీ"), [1]);
});

