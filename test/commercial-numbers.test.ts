import { sameAnswer } from "../src/meaning.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { sameNumbers } from "../src/session.ts";
import { createTranslator } from "../src/vendors/translator.ts";

test("live translation preserves small counts, percentages and repeated prices", () => {
  for (const [source, output] of [
    ["2 metres", "3 मीटर"], ["5%", "9%"], ["3 days", "5 दिन"],
    ["500 and 500", "500"],
  ]) assert.equal(sameNumbers(source, output, "en", "hi"), false, `${source} / ${output}`);
  assert.equal(sameNumbers("500 for 2 metres", "2 मीटर 500 में", "en", "hi"), true);
  assert.equal(sameNumbers("500 and 500", "500 और 500", "en", "hi"), true);
});

test("plain translation rejects changed and missing locked numbers", async () => {
  for (const [source, output] of [
    ["2 metres", "3 मीटर"], ["5%", "9%"], ["3 days", "5 दिन"],
    ["500 and 500", "500"],
  ]) {
    const primary = { name: "plain", kind: "mt" as const, unavailable: () => null, translate: async () => output };
    const result = await createTranslator({ primary }).translate({
      text: source, src: "en", dst: "hi", direction: "stylist", speakerGender: "female", listenerGender: "female", context: [],
    });
    assert.equal(result.translatedText, "", source);
    assert.ok(result.flags.includes("failed"), source);
  }
});

test("generated plain primary and fallback preserve commercial quantities", async () => {
  let valid = 0, rejected = 0;
  for (const [unit, translated] of [["metres", "मीटर"], ["days", "दिन"], ["percent", "प्रतिशत"], ["rupees", "रुपये"]]) {
    for (const amount of [2, 5, 15, 500]) {
      const source = `${amount} ${unit}`;
      const correct = `${amount} ${translated}`;
      const altered = `${amount + 1} ${translated}`;
      for (const useFallback of [false, true]) {
        const candidate = (text: string) => ({ name: "plain", kind: "mt" as const, unavailable: () => null, translate: async () => text });
        const req = { text: source, src: "en" as const, dst: "hi" as const, direction: "stylist" as const, speakerGender: "female" as const, listenerGender: "female" as const, context: [] };
        const service = createTranslator({ primary: candidate(useFallback ? altered : correct), ...(useFallback ? { fallback: candidate(correct) } : {}) });
        const result = await service.translate(req);
        assert.match(result.translatedText, new RegExp(`\\b${amount}\\b`), `${source}, fallback=${useFallback}`);
        assert.equal(result.fallbackUsed, useFallback);
        valid++;
        const bad = await createTranslator({ primary: candidate(altered) }).translate(req);
        assert.equal(bad.translatedText, "", `${source} -> ${altered}`);
        rejected++;
      }
    }
  }
  assert.equal(valid, 32);
  assert.equal(rejected, 32);
});

test("Sarvam credit exhaustion avoids a second request on the account", async () => {
  let calls = 0;
  const primary = { name: "sarvam-chat", kind: "mt" as const, unavailable: () => null, translate: async () => { throw new Error("HTTP 402"); } };
  const fallback = { ...primary, name: "sarvam-mayura", translate: async () => { calls++; return "नमस्ते"; } };
  const result = await createTranslator({ primary, fallback }).translate({ text: "hello", src: "en", dst: "hi", direction: "stylist", speakerGender: "female", listenerGender: "female", context: [] });
  assert.equal(calls, 0);
  assert.ok(result.flags.includes("failed"));
});

test("a lost \"not\" is not spoken on one translator's word; when a second says the same, it is, and the owner is told", async () => {
  const says = (text: string) => ({ name: "test", kind: "mt" as const, unavailable: () => null, translate: async () => text });
  const ask = (primary: string, fallback?: string) => createTranslator({ primary: says(primary), ...(fallback && { fallback: says(fallback) }) })
    .translate({ text: "Do not pay", src: "en", dst: "hi", direction: "stylist", speakerGender: "female", listenerGender: "female", context: [] });
  const alone = await ask("भुगतान करें");
  assert.deepEqual([alone.translatedText, alone.reason], ["", "meaning"]);
  assert.equal((await ask("भुगतान करें", "भुगतान मत करें")).translatedText, "भुगतान मत करें");
  // The lists in meaning.ts are not complete: they stopped most Kannada and Bengali lines.
  const both = await ask("भुगतान करें", "पैसे दीजिए");
  assert.deepEqual([both.translatedText, both.flags], ["भुगतान करें", ["check_line"]]);
});

test("winning hedge cancels the outstanding request", async () => {
  let aborted = false;
  const primary = { name: "slow", kind: "mt" as const, unavailable: () => null, translate: async (_x: unknown, signal: AbortSignal) => new Promise<string>((_resolve, reject) => signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); })) };
  const fallback = { name: "fast", kind: "mt" as const, unavailable: () => null, translate: async () => "नमस्ते" };
  const result = await createTranslator({ primary, fallback, hedgeMs: 1 }).translate({ text: "hello", src: "en", dst: "hi", direction: "stylist", speakerGender: "female", listenerGender: "female", context: [] });
  assert.equal(result.translatedText, "नमस्ते");
  assert.equal(aborted, true);
});

test("an ordinary line is not held as if it had lost a \"not\"", () => {
  assert.ok(sameAnswer("मैं ₹3,500 दे सकती हूँ।", "నేను ₹3,500 ఇవ్వగలను.", "hi", "te"));
  assert.ok(sameAnswer("इसमें कोई दाग तो नहीं है?", "ఇందులో ఏమైనా మచ్చ ఉందా?", "hi", "te"));
  assert.ok(!sameAnswer("मैं ₹3,500 नहीं दे सकती।", "నేను ₹3,500 ఇవ్వగలను.", "hi", "te"));
});
