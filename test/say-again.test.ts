import { test } from "node:test";
import assert from "node:assert/strict";
import { isSayAgain, SAY_AGAIN_PHRASES } from "../src/say-again.ts";

test("exact matches for all SPEC 7.3 phrases", () => {
  for (const phrase of SAY_AGAIN_PHRASES) {
    const res = isSayAgain(phrase);
    assert.equal(res.matched, true, `expected match for "${phrase}"`);
    assert.equal(res.phrase, phrase);
    assert.equal(res.score, 1);
  }
});

test("normalization handles case, punctuation, and extra spaces", () => {
  assert.equal(isSayAgain("  Once   More!  ").matched, true);
  assert.equal(isSayAgain("REPEAT?").matched, true);
  assert.equal(isSayAgain("again...").matched, true);
  assert.equal(isSayAgain("మళ్ళీ చెప్పండి.").matched, true);
  assert.equal(isSayAgain("ఏమన్నారు?").matched, true);
  assert.equal(isSayAgain("వినిపించలేదు!").matched, true);
});

test("fuzzy matching accepts small spelling/STT variants >= 0.85", () => {
  const variant = isSayAgain("మళ్లీ చెప్పండి");
  assert.equal(variant.matched, true);
  assert.equal(variant.phrase, "మళ్ళీ చెప్పండి");
  assert.ok(variant.score >= 0.85);

  const typo = isSayAgain("మళ్ళీ చెప్పండీ");
  assert.equal(typo.matched, true);
  assert.ok(typo.score >= 0.85);

  const enTypo = isSayAgain("once mor");
  assert.equal(enTypo.matched, true);
  assert.ok(enTypo.score >= 0.85);
});

test("longer sentences (> 4 words) containing the phrase do NOT match", () => {
  const cases = [
    "please repeat the price of this saree again",
    "I did not hear, say it once more please",
    "మళ్ళీ చెప్పండి ఈ చీర ధర ఎంత మరియు పొడవు ఎంత",
    "వినిపించలేదు కొంచెం గట్టిగా చెప్పండి ఈ చీర రంగు ఏమిటి",
    "అర్థం కాలేదు మీరు ఇంకొకసారి నెమ్మదిగా చెప్పగలరా దయచేసి",
  ];
  for (const line of cases) {
    const res = isSayAgain(line);
    assert.equal(res.matched, false, `expected no match for "${line}"`);
    assert.equal(res.score, 0);
  }
});

test("short unrelated transcripts and 4-word sentences do NOT match", () => {
  assert.equal(isSayAgain("").matched, false);
  assert.equal(isSayAgain("   !!! ").matched, false);
  assert.equal(isSayAgain("I will come again").matched, false);
  assert.equal(isSayAgain("repeat the price please").matched, false);
  assert.equal(isSayAgain("దీని ధర ఎంత?").matched, false);
  assert.equal(isSayAgain("ok fine").matched, false);
});
