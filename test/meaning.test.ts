import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { DEMO_LINES, LANGS, type Lang } from "../src/languages.ts";
import { parseCsv } from "../src/csv.ts";
import { sameAnswer } from "../src/meaning.ts";

describe("a lost or added no", () => {
  const cases: Array<[Lang, Lang, string, string, boolean]> = [
    ["en", "hi", "This is not pure silk.", "यह शुद्ध सिल्क नहीं है।", true],
    ["en", "hi", "This is not pure silk.", "यह शुद्ध सिल्क है।", false],
    ["hi", "en", "नहीं चाहिए।", "I want it.", false],
    ["hi", "te", "मुझे नहीं चाहिए", "నాకు వద్దు", true],
    ["te", "hi", "ఇది వాపసు తీసుకోము", "हम इसे वापस नहीं लेते", true],
    ["te", "hi", "ధర తగ్గించను", "मैं दाम कम करूँगा", false],
    ["te", "hi", "ధర తగ్గిస్తాను", "मैं दाम कम करूँगा", true],
    ["te", "en", "రంగు పోదు", "The colour will fade.", false],
    ["te", "en", "రంగు పోదు", "The colour won't fade.", true],
    ["te", "hi", "ఇంట్లో ఉతకకండి", "घर पर धोइए", false],
    ["te", "hi", "తీసుకోండి", "ले लीजिए", true],
    ["te", "hi", "అందరూ కొంటారు", "सब खरीदते हैं", true],
    ["hi", "te", "अच्छा है ना?", "బాగుంది కదా?", true],
    ["en", "ta", "It is not available.", "அது கிடைக்கும்.", false],
    ["en", "kn", "I don't have it.", "ನನ್ನ ಬಳಿ ಇಲ್ಲ.", true],
    ["en", "gu", "This is not cotton.", "આ કોટન નથી.", true],
  ];
  for (const [src, dst, line, translation, same] of cases) {
    it(`${same ? "agrees" : "differs"}: ${line} / ${translation}`, () => assert.equal(sameAnswer(line, translation, src, dst), same));
  }

  it("agrees on the project's own lines in every language", () => {
    const wrong: string[] = [];
    for (const a of LANGS) for (const b of LANGS) for (const key of Object.keys(DEMO_LINES[a]) as Array<keyof (typeof DEMO_LINES)["en"]>) {
      if (!sameAnswer(DEMO_LINES[a][key], DEMO_LINES[b][key], a, b)) wrong.push(`${a} ${b} ${DEMO_LINES[a][key]}`);
    }
    for (const row of parseCsv(readFileSync("test-set/telugu-hindi-60.csv", "utf8")).slice(1)) {
      const [, , , lang, line, translation] = Object.values(row) as string[];
      if (lang !== "te" && lang !== "hi") continue;
      if (!sameAnswer(line, translation, lang, lang === "te" ? "hi" : "te")) wrong.push(line);
    }
    assert.deepEqual(wrong, []);
  });

  // Made up by a reviewer, not yet read by native speakers. [language, line, language, translation]
  const set = JSON.parse(readFileSync("test-set/yes-and-no.json", "utf8")) as Record<"right" | "lostNot", Array<[Lang, string, Lang, string]>>;
  it("lets every right translation through, also where a word for something else looks like a no", () => {
    assert.deepEqual(set.right.filter(([src, line, dst, said]) => !sameAnswer(line, said, src, dst)), []);
  });
  it("notices every lost not", () => {
    assert.deepEqual(set.lostNot.filter(([src, line, dst, said]) => sameAnswer(line, said, src, dst)), []);
  });
});
