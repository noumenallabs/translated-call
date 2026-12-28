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

  const ask = (tr: ReturnType<typeof createTranslator>, text: string, src: Lang = "en", dst: Lang = "hi") =>
    tr.translate({ direction: "stylist", src, dst, speakerGender: "female", listenerGender: "female", text, context: [] });

  it("never returns a translation with a lost, changed, repeated or invented number", async () => {
    const cases: Array<[text: string, wrong: string]> = [
      ["500 rupees", "पाँच हज़ार"],
      ["700 rupees", "ठीक है"],
      ["100 rupees", "900 नहीं, ⟦N1⟧"],
      ["100 rupees", "नौ सौ नहीं, ⟦N1⟧"],
      ["100 rupees", "⟦N1⟧ और ⟦N1⟧"],
      ["100 rupees", "⟦N1⟧ ⟦N9⟧"],
      ["100 rupees", "⟦N1⟧ हज़ार"],
      ["100 rupees", "⟦N1"],
      ["it is ready", "₹५०० में तैयार है"],
    ];
    for (const [text, wrong] of cases) {
      const primary = makeCandidate("p", async () => wrong);
      const alone = await ask(createTranslator({ primary }), text);
      assert.deepEqual([alone.flags, alone.translatedText, alone.error], [["failed"], "", "primary:numbers_changed"], wrong);

      const fallback = makeCandidate("f", async (x) => `जी ${x.text}`);
      const saved = await ask(createTranslator({ primary, fallback }), text);
      assert.deepEqual([saved.flags, saved.fallbackUsed], [["fallback"], true], wrong);

      const other = makeCandidate("o", async () => "₹7,777 ⟦N1⟧");
      const both = await ask(createTranslator({ primary, fallback: other }), text);
      assert.deepEqual([both.flags, both.translatedText], [["failed"], ""], wrong);
    }
  });

  it("believes two translators that read a number alike over its own list of words", async () => {
    const says = (out: string) => makeCandidate("x", async () => out);
    const both = await ask(createTranslator({ primary: says("I will come on the 45th"), fallback: says("I'll come on 45") }), "ମୁଁ ପଇଁଚାଳିଶ ତାରିଖରେ ଆସିବି", "od", "en");
    assert.deepEqual([both.translatedText, both.flags], ["I will come on the 45th", ["check_number"]]);
    const differ = await ask(createTranslator({ primary: says("I will come on the 45th"), fallback: says("I'll come on 54") }), "ମୁଁ ପଇଁଚାଳିଶ ତାରିଖରେ ଆସିବି", "od", "en");
    assert.deepEqual(differ.flags, ["failed"]);
  });

  it("speaks prices that the other language puts the other way round", async () => {
    const turned = makeCandidate("p", async () => "⟦N2⟧ की जगह ⟦N1⟧ में दूँगी");
    const r = await ask(createTranslator({ primary: turned, fallback: turned }), "I'll give it for 2,000 instead of 2,500");
    assert.deepEqual([r.translatedText, r.flags], ["2,500 की जगह 2,000 में दूँगी", []]);
  });

  it("flags an amount in words that couldn't be locked, and speaks it only with a number", async () => {
    const say = (out: string) => ask(createTranslator({ primary: makeCandidate("p", async () => out) }), "पाचशे रुपये", "mr", "en");
    assert.deepEqual((await say("500 rupees")).flags, ["check_number"]);
    assert.deepEqual((await say("five hundred rupees")).flags, ["check_number"]);
    assert.deepEqual((await say("5,000 rupees")).flags, ["failed"]);
    assert.deepEqual((await say("rupees")).flags, ["failed"]);
  });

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
  const says = (reply: string) => ({ name: "fake", kind: "llm" as const, unavailable: () => null, translate: async () => reply });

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

  it("asks the plain translator when the chat model adds words, and never holds the line for it", async () => {
    const owner = { ...line, src: "en" as const, dst: "hi" as const, direction: "stylist" as const };
    const added = "यह शुद्ध सिल्क है और हम घर पर मुफ़्त पहुँचा देंगे।";
    const said = async (first: string, second?: string) => {
      const t = createTranslator({ primary: says(first), ...(second && { fallback: says(second) }) });
      const { translatedText, flags } = await t.translate({ ...owner, text: "It is silk." });
      return [translatedText, flags];
    };
    assert.deepEqual(await said(added, "यह सिल्क है।"), ["यह सिल्क है।", ["fallback"]]);
    assert.deepEqual(await said("यह सिल्क है।", added), ["यह सिल्क है।", []]);
    assert.deepEqual(await said(added, `${added} ${added}`), [added, []], "the shorter one");
    assert.deepEqual(await said(added), [added, []], "nobody else to ask");
    const customer = createTranslator({ primary: says("Yes, please send me that saree today."), fallback: says("Yes, that.") });
    assert.equal((await customer.translate({ ...line, text: "हाँ वो" })).translatedText, "Yes, that.");
  });

  it("takes the chat model's translation, and not its talk about it", () => {
    assert.equal(chatReply("प्योर सिल्क जी।", "Pure silk అండి.", "hi"), "प्योर सिल्क जी।");
    assert.equal(chatReply('{"text": "Hello"}', "नमस्ते", "en"), "Hello");
    assert.throws(() => chatReply("Sure! Here is the translation:\nHello", "नमस्ते", "en"));
    assert.throws(() => chatReply(`Hello. ${"We also have many other things. ".repeat(5)}`, "नमस्ते", "en"));
  });

  it("gives Mayura the digits and checks them as it gives them back", async () => {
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
