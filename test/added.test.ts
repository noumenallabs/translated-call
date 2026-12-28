import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { addsWords } from "../src/added.ts";
import { parseCsv } from "../src/csv.ts";
import { DEMO_LINES, LANGS, type Lang } from "../src/languages.ts";

test("a true translation is never taken for one with added words", () => {
  const pairs: Array<[line: string, translation: string, src: Lang, dst: Lang]> = [];
  for (const a of LANGS) for (const b of LANGS) for (const key of Object.keys(DEMO_LINES[a]) as Array<keyof (typeof DEMO_LINES)["en"]>) {
    if (a !== b) pairs.push([DEMO_LINES[a][key], DEMO_LINES[b][key], a, b]);
  }
  for (const row of parseCsv(readFileSync("test-set/telugu-hindi-60.csv", "utf8"))) {
    const [, , , lang, line, translation] = Object.values(row) as [string, string, string, Lang, string, string];
    const other = lang === "te" ? "hi" : "te";
    pairs.push([line, translation, lang, other], [translation, line, other, lang]);
  }
  assert.equal(pairs.length, 340);
  assert.deepEqual(pairs.filter((p) => addsWords(...p)), []);
  assert.equal(addsWords("It is ₹18,500.", "इसकी कीमत अठारह हज़ार पाँच सौ रुपये है।", "en", "hi"), false, "an amount in words");
});

test("words nobody said are noticed, both ways", () => {
  const cases: Array<[line: string, translation: string, src: Lang, dst: Lang]> = [
    ["It is silk.", "यह शुद्ध सिल्क है और हम घर पर मुफ़्त पहुँचा देंगे।", "en", "hi"],
    ["that the um colour is the", "यह रंग आप पर बहुत अच्छा लगेगा, ज़रूर लीजिए।", "en", "hi"],
    ["This is a Kanjeevaram.", "जी मैडम, यह कांजीवरम साड़ी है, आपको बहुत पसंद आएगी।", "en", "hi"],
    ["ఇది పట్టు చీర", "जी, यह बहुत सुंदर शुद्ध रेशमी साड़ी है", "te", "hi"],
    ["हाँ वो आ", "Yes, please send me that saree today.", "hi", "en"],
    ["ధర ఎంత", "Hello madam, may I know what the price of this saree is please?", "te", "en"],
  ];
  assert.deepEqual(cases.filter((c) => !addsWords(...c)), []);
});
