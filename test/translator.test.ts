import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candidate } from "../src/candidates/types.ts";
import type { Lang } from "../src/languages.ts";
import type { TranslateInput } from "../src/prompt.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import { chatReply, translateOnly } from "../src/candidates/sarvam.ts";
import { systemPrompt } from "../src/prompt.ts";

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
  it("passes the line as said, with the last 3 context turns, genders and store words", async () => {
    let seenInput: TranslateInput | undefined;
    const primary = makeCandidate("p", async (x) => {
      seenInput = x;
      return "దీని ధర ₹18,500 మరియు 5.5 మీటర్లు.";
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
    assert.equal(seenInput.text, "इसकी कीमत ₹18,500 है और 5.5 मीटर लंबाई।");
    assert.deepEqual(seenInput.placeholders, []);
    assert.equal(res.fallbackUsed, false);
    assert.deepEqual(res.flags, []);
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

  const ask = (tr: ReturnType<typeof createTranslator>, text: string, src: Lang = "en", dst: Lang = "hi") =>
    tr.translate({ direction: "stylist", src, dst, speakerGender: "female", listenerGender: "female", text, context: [] });

  it("doesn't wait for a translator that ignores its signal", async () => {
    const primary = makeCandidate("p", () => new Promise(() => {}));
    const tr = createTranslator({ primary, timeoutMs: 20 });
    const keepAlive = setTimeout(() => {}, 1000);
    assert.equal((await ask(tr, "hello")).error, "primary:timeout");
    clearTimeout(keepAlive);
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

describe("what the Sarvam runs showed", () => {
  const line = { src: "hi" as const, dst: "en" as const, direction: "shopper" as const, speakerGender: "female" as const, listenerGender: "female" as const, context: [] };

  it("names only the store words the line has, so the list is not recited", () => {
    const input = { src: "en" as const, dst: "ta" as const, speakerRole: "stylist" as const, speakerGender: "female" as const, listenerRole: "shopper" as const, listenerGender: "female" as const, placeholders: [], context: [], storeWords: ["Kanjeevaram", "pallu"] };
    assert.doesNotMatch(systemPrompt({ ...input, text: "The price is ⟦N1⟧." }), /store words|Kanjeevaram|pallu/);
    assert.match(systemPrompt({ ...input, text: "Look at the Pallu." }), /spelled in the target script: pallu\./);
  });

  it("tells the chat model only to translate, with nothing to add from", () => {
    const input = { src: "hi" as const, dst: "en" as const, speakerRole: "shopper" as const, speakerGender: "female" as const, listenerRole: "stylist" as const, listenerGender: "female" as const, text: "क्या चल रहा है?", placeholders: [], context: [{ role: "stylist" as const, lang: "en" as const, text: "Pure silk." }], storeWords: ["zari"] };
    assert.match(translateOnly(input), /nothing that was not said/);
    assert.doesNotMatch(translateOnly(input), /Pure silk|zari|warm|⟦/);
  });

  it("takes the chat model's translation, and not its talk about it", () => {
    assert.equal(chatReply("प्योर सिल्क जी।", "Pure silk అండి.", "hi"), "प्योर सिल्क जी।");
    assert.equal(chatReply('{"text": "Hello"}', "नमस्ते", "en"), "Hello");
    assert.throws(() => chatReply("Sure! Here is the translation:\nHello", "नमस्ते", "en"));
    assert.throws(() => chatReply(`Hello. ${"We also have many other things. ".repeat(5)}`, "नमस्ते", "en"));
  });

  it("gives Mayura the line as it was said", async () => {
    let asked = "";
    const mayura = { name: "m", kind: "mt" as const, unavailable: () => null, translate: async (x: TranslateInput) => { asked = x.text; return "कीमत 2,500 रुपये है।"; } };
    const result = await createTranslator({ primary: mayura, storeWords: [] }).translate({ ...line, src: "en", dst: "hi", text: "The price is ₹2,500." });
    assert.equal(asked, "The price is ₹2,500.");
    assert.match(result.translatedText, /2,500/);
    assert.deepEqual(result.flags, []);
  });

  it("refuses a mixed line handed back as English, so that the stand-in translates it", () => {
    const text = "Payment मैं UPI से कर दूँगी, आप account details WhatsApp पे send कर दीजिए।";
    assert.throws(() => chatReply(text, text, "en"), /not translated/);
    assert.equal(chatReply("Is this the बनारसी one?", "क्या यह वाली बनारसी है?", "en"), "Is this the बनारसी one?");
  });
});
