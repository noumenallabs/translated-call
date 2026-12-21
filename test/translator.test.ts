import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candidate } from "../src/candidates/types.ts";
import type { TranslateInput } from "../src/prompt.ts";
import { createTranslator } from "../src/vendors/translator.ts";

function makeCandidate(
  name: string,
  impl: (x: TranslateInput, signal: AbortSignal) => Promise<string>,
): Candidate {
  return {
    name,
    kind: "llm",
    unavailable: () => null,
    translate: impl,
  };
}

describe("createTranslator", () => {
  it("locks numbers, passes last 3 context turns/genders/storeWords, and restores digits + ₹", async () => {
    let seenInput: TranslateInput | undefined;
    const primary = makeCandidate("p", async (x) => {
      seenInput = x;
      return `దీని ధర ${x.text.includes("⟦N1⟧") ? "⟦N1⟧" : ""} మరియు ⟦N2⟧ మీటర్లు.`;
    });

    const tr = createTranslator({
      primary,
      storeWords: ["Kanjeevaram", "pallu"],
      timeoutMs: 500,
    });

    const res = await tr.translate({
      direction: "stylist",
      src: "hi",
      dst: "te",
      speakerGender: "female",
      listenerGender: "female",
      text: "इसकी कीमत ₹18,500 है और 5.5 मीटर लंबाई।",
      context: [
        { role: "shopper", lang: "te", text: "t1" },
        { role: "stylist", lang: "hi", text: "t2" },
        { role: "shopper", lang: "te", text: "t3" },
        { role: "stylist", lang: "hi", text: "t4" },
      ],
    });

    assert.ok(seenInput);
    assert.equal(seenInput.speakerRole, "stylist");
    assert.equal(seenInput.listenerRole, "shopper");
    assert.equal(seenInput.speakerGender, "female");
    assert.equal(seenInput.listenerGender, "female");
    assert.deepEqual(seenInput.storeWords, ["Kanjeevaram", "pallu"]);
    assert.equal(seenInput.context.length, 3);
    assert.deepEqual(
      seenInput.context.map((t) => t.text),
      ["t2", "t3", "t4"],
    );
    assert.deepEqual(seenInput.placeholders, ["N1", "N2"]);
    assert.equal(res.fallbackUsed, false);
    assert.deepEqual(res.flags, []);
    assert.equal(res.numbers.length, 2);
    assert.match(res.displayText, /₹18,500/);
    assert.match(res.displayText, /5\.5/);
    assert.match(res.translatedText, /₹18,500/);
    assert.ok(res.durationMs >= 0);
  });

  it("retries once with fallback when primary times out", async () => {
    let fallbackCalls = 0;
    const primary = makeCandidate("slow", async (_x, signal) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 500);
        signal.addEventListener("abort", () => {
          clearTimeout(t);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
      return "too late";
    });
    const fallback = makeCandidate("fb", async (x) => {
      fallbackCalls += 1;
      return `హలో ${x.text}`;
    });

    const tr = createTranslator({ primary, fallback, timeoutMs: 40 });
    const res = await tr.translate({
      direction: "stylist",
      src: "hi",
      dst: "te",
      speakerGender: "female",
      listenerGender: "female",
      text: "कीमत ₹2,500",
      context: [],
    });

    assert.equal(fallbackCalls, 1);
    assert.equal(res.fallbackUsed, true);
    assert.deepEqual(res.flags, ["fallback"]);
    assert.match(res.displayText, /₹2,500/);
  });

  it("retries with fallback when primary throws", async () => {
    const primary = makeCandidate("err", async () => {
      throw new Error("HTTP 503: upstream exploded");
    });
    const fallback = makeCandidate("fb", async () => "అవును అండీ");

    const tr = createTranslator({ primary, fallback, timeoutMs: 500 });
    const res = await tr.translate({
      direction: "stylist",
      src: "hi",
      dst: "te",
      speakerGender: "female",
      listenerGender: "female",
      text: "हाँ जी",
      context: [],
    });

    assert.equal(res.fallbackUsed, true);
    assert.deepEqual(res.flags, ["fallback"]);
    assert.equal(res.translatedText, "అవును అండీ");
  });

  it("returns failed flag with empty text and sanitized error when both fail", async () => {
    const secretLine = "SECRET_SHOPPER_TEXT_12345";
    const primary = makeCandidate("p", async () => {
      throw new Error(`reply was not JSON with "text": ${secretLine}`);
    });
    const fallback = makeCandidate("fb", async () => {
      throw new Error(`boom ${secretLine}`);
    });

    const tr = createTranslator({ primary, fallback, timeoutMs: 500 });
    const res = await tr.translate({
      direction: "shopper",
      src: "te",
      dst: "hi",
      speakerGender: "female",
      listenerGender: "female",
      text: secretLine,
      context: [],
    });

    assert.deepEqual(res.flags, ["failed"]);
    assert.equal(res.translatedText, "");
    assert.equal(res.displayText, "");
    assert.equal(res.fallbackUsed, true);
    assert.ok(res.error);
    assert.equal(res.error.includes(secretLine), false);
  });

  it("flags check_number when placeholder is missing", async () => {
    const primary = makeCandidate("p", async () => "कीमत बहुत कम है");
    const tr = createTranslator({ primary, timeoutMs: 500 });
    const res = await tr.translate({
      direction: "shopper",
      src: "te",
      dst: "hi",
      speakerGender: "female",
      listenerGender: "female",
      text: "ధర ₹15,000",
      context: [],
    });

    assert.equal(res.fallbackUsed, false);
    assert.deepEqual(res.flags, ["check_number"]);
    assert.equal(res.numbers[0]?.value, 15000);
  });

  it("flags check_number when placeholder is duplicated", async () => {
    const primary = makeCandidate("p", async () => "कीमत ⟦N1⟧ और ⟦N1⟧ है");
    const tr = createTranslator({ primary, timeoutMs: 500 });
    const res = await tr.translate({
      direction: "shopper",
      src: "te",
      dst: "hi",
      speakerGender: "female",
      listenerGender: "female",
      text: "ధర ₹15,000",
      context: [],
    });

    assert.deepEqual(res.flags, ["check_number"]);
    assert.equal(res.displayText, "कीमत ₹15,000 और ₹15,000 है");
  });

  it("flags check_number when placeholder is unknown and strips stray bracket marker from spoken text", async () => {
    const primary = makeCandidate("p", async () => "कीमत ⟦N1⟧ ⟦N9⟧ है");
    const tr = createTranslator({ primary, timeoutMs: 500 });
    const res = await tr.translate({
      direction: "shopper",
      src: "te",
      dst: "hi",
      speakerGender: "female",
      listenerGender: "female",
      text: "ధర ₹15,000",
      context: [],
    });

    assert.deepEqual(res.flags, ["check_number"]);
    assert.equal(res.translatedText.includes("⟦N9⟧"), false);
    assert.match(res.translatedText, /₹15,000/);
  });

  it("short-circuits blank input without calling primary", async () => {
    let called = false;
    const primary = makeCandidate("p", async () => {
      called = true;
      return "should not run";
    });
    const tr = createTranslator({ primary });
    const res = await tr.translate({
      direction: "shopper",
      src: "te",
      dst: "hi",
      speakerGender: "female",
      listenerGender: "female",
      text: "   ",
      context: [],
    });

    assert.equal(called, false);
    assert.equal(res.translatedText, "");
    assert.deepEqual(res.flags, []);
  });
});
