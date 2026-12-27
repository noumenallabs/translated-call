import { test } from "node:test";
import assert from "node:assert/strict";
import { createSarvamSttProvider } from "../src/vendors/sarvam-stt.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import { isPriceOffer, translateOnly } from "../src/candidates/sarvam.ts";
import type { Lang } from "../src/languages.ts";

test("an offer to sell at a price is told to the translator, and other lines are not", () => {
  const offers: Array<[string, Lang]> = [
    ["మీకోసం ⟦N1⟧ కి ఇస్తాను.", "te"],
    ["I'll give it for ⟦N1⟧.", "en"],
    ["क्या आप इसे ⟦N1⟧ में देंगे?", "hi"],
    ["ഇത് രണ്ടായിരത്തി അഞ്ഞൂറിന് തരുമോ?", "ml"],
    ["हे अडीच हजारात द्याल का?", "mr"],
  ];
  for (const [line, src] of offers) assert.ok(isPriceOffer(line, src), line);
  const others: Array<[string, Lang]> = [
    ["I'll give you ⟦N1⟧ metres.", "en"],
    ["मुझे ⟦N1⟧ साड़ी दीजिए।", "hi"],
    ["సైజు ⟦N1⟧ ఇస్తాను.", "te"],
    ["The price is ⟦N1⟧.", "en"],
  ];
  for (const [line, src] of others) assert.ok(!isPriceOffer(line, src), line);
  const prompt = (text: string) => translateOnly({ src: "te", dst: "hi", text, placeholders: ["N1"], speakerGender: "female", listenerGender: "female" } as never);
  assert.match(prompt("మీకోసం ⟦N1⟧ కి ఇస్తాను."), /selling price.*"में"/);
  assert.doesNotMatch(prompt("సైజు ⟦N1⟧ ఇస్తాను."), /selling price/);
});

test("the Telugu ending for 'at a price' reaches the translator with the number", async () => {
  let got = "";
  const primary = { name: "x", kind: "llm" as const, unavailable: () => null, translate: async (x: { text: string }) => { got = x.text; return "⟦N1⟧ में दूँगी"; } };
  await createTranslator({ primary }).translate({ text: "మీకోసం పదిహేను వందలకు ఇస్తాను", src: "te", dst: "hi", direction: "stylist", speakerGender: "female", listenerGender: "female", context: [] } as never);
  assert.equal(got, "మీకోసం ⟦N1⟧కు ఇస్తాను");
});

test("only the owner's words are taken as said", () => {
  const urls: string[] = [];
  const stt = createSarvamSttProvider({ apiKey: "k", createWebSocket: (url) => {
    urls.push(url);
    return { readyState: 0, send() {}, close() {}, addEventListener() {} };
  } });
  for (const direction of ["stylist", "shopper"] as const) stt.openStream({ direction, languageCode: "te-IN", onEvent: () => {} }).close();
  assert.deepEqual(urls.map((u) => new URL(u).searchParams.get("mode")), ["verbatim", "codemix"]);
});
