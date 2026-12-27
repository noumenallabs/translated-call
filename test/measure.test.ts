import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { SCORE_LINES } from "../scoring/lines.ts";
import { RATE, readWav, silence, wav } from "../scripts/audio.ts";
import { addJudged, lastSound, measure, readingSheet, report, sameNumbers, type Measured } from "../scripts/measure.ts";
import { isOpen, join as joinLine } from "../src/line.ts";
import { sameAnswer } from "../src/meaning.ts";
import { lockNumbers } from "../src/numbers.ts";
import { fakeSarvam } from "./fake-sarvam.ts";

const byId = (id: string) => SCORE_LINES.find((l) => l.id === id)!;
const of = (kind: string, lang: string) => SCORE_LINES.find((l) => l.kind === kind && l.lang === lang)!;
const tone = (ms: number) => Buffer.from(Int16Array.from({ length: (RATE / 1000) * ms }, (_, i) => Math.round(6000 * Math.sin(i / 5))).buffer);

describe("the 300 lines", () => {
  it("are 150 for each side, and none twice", () => {
    assert.equal(SCORE_LINES.filter((l) => l.speaker === "owner" && l.lang === "te").length, 150);
    assert.equal(SCORE_LINES.filter((l) => l.speaker === "customer" && l.lang === "hi").length, 150);
    assert.equal(new Set(SCORE_LINES.map((l) => l.text)).size, 300);
  });

  it("have every price read as it was meant, once its pieces are together, and every unclear one doubted", () => {
    const wrong: string[] = [];
    for (const line of SCORE_LINES) {
      const [first, rest] = line.text.split(" | ");
      if (rest && !isOpen(first, line.lang)) wrong.push(`${line.id} would not wait: ${first}`);
      const { numbers, doubts = [] } = lockNumbers(rest ? joinLine(first, rest, line.lang) : first, line.lang);
      const values = numbers.map((n) => n.value).filter((v) => v >= 5 || line.numbers.includes(v));
      const right = line.kind === "unclear" ? doubts[0]?.options.includes(line.numbers[0]) : !doubts.length && String(values) === String(line.numbers);
      if (!right) wrong.push(`${line.id} ${line.text}: ${values} ${JSON.stringify(doubts)}`);
    }
    assert.deepEqual(wrong, []);
  });

  it("say no in all the lines about that, and the words for it are known", () => {
    const missed = SCORE_LINES.filter((l) => l.kind === "no" && sameAnswer(l.text, l.lang === "te" ? "यह ठीक है।" : "ఇది బాగుంది.", l.lang, l.lang === "te" ? "hi" : "te"));
    assert.deepEqual(missed.map((l) => l.text), []);
  });

  it("make a sheet for each reader", () => {
    const sheet = readingSheet("te");
    assert.equal(sheet.split("\n").filter((l) => l.startsWith("- **te")).length, 150);
    assert.ok(!sheet.includes("|"));
  });
});

describe("measuring", () => {
  let fake: ReturnType<typeof fakeSarvam> | undefined;
  let dir: string | undefined;
  afterEach(() => {
    fake?.restore();
    if (dir) rmSync(dir, { recursive: true });
    dir = fake = undefined;
  });

  it("tells right, wrong, asked about, held back and lost apart, on recordings", async () => {
    dir = mkdtempSync(join(tmpdir(), "measure-"));
    const recordings = join(dir, "in");
    mkdirSync(recordings);
    // What is played, what the speech service makes of it, and its translation.
    const cases: Array<[id: string, heard: string, translation: string | null]> = [
      ["te001", byId("te001").text, "इस साड़ी की कीमत # है।"],
      ["te002", "దీని చివరి ధర నాలుగు వందల యాభై రూపాయలు అండి.", "इसकी आखिरी कीमत # है।"], // misheard: 450, not 650
      [of("unclear", "te").id, of("unclear", "te").text, "इस साड़ी की कीमत # है।"],
      [of("no", "te").id, of("no", "te").text, "यह शुद्ध सिल्क है।"], // the "not" is gone
      [of("no", "hi").id, of("no", "hi").text, "నాకు ఈ రంగు నచ్చలేదు."],
      [of("talk", "hi").id, "", null], // the speech service hears nothing
    ];
    const key = (text: string, lang: "te" | "hi") => {
      const { masked, doubts } = lockNumbers(text, lang);
      const clear = doubts ? `${text.slice(0, doubts[0].start)}#${text.slice(doubts[0].end)}` : masked;
      return clear.replace(/⟦N\d+⟧/g, "#");
    };
    fake = fakeSarvam(Object.fromEntries(cases.flatMap(([id, heard, translation]) => (translation ? [[key(heard, byId(id).lang), translation]] : []))));
    const waiting: Record<string, string[]> = { auto: [], "hi-IN": [] };
    for (const [id, heard] of cases) {
      writeFileSync(join(recordings, `${id}-asha.wav`), wav(Buffer.concat([tone(400), silence(200)]), RATE));
      waiting[byId(id).lang === "te" ? "auto" : "hi-IN"]!.push(heard);
    }
    fake.state.refused["/translate"] = 500; // no second opinion
    fake.state.hears = (language) => waiting[language]!.shift();
    writeFileSync(join(recordings, "te0011.wav"), "another file");

    const results = await measure({ apiKey: "k", outDir: join(dir, "out"), recordings, calls: 1, speed: 4, trailingSilenceMs: 1200, settleMs: 100, timeoutMs: 1500 });
    const got = Object.fromEntries(results.map((r) => [r.id, [r.outcome, r.asked, r.told]]));
    assert.deepEqual(got, {
      te001: ["right", false, ""],
      te002: ["wrong number", false, ""],
      [of("unclear", "te").id]: ["right", true, ""],
      [of("no", "te").id]: ["held back", false, "translation_failed (meaning)"],
      [of("no", "hi").id]: ["right", false, ""],
      [of("talk", "hi").id]: ["lost", false, ""],
    });
    const sheet = readFileSync(join(dir, "out", "judge.csv"), "utf8");
    assert.equal(sheet.trim().split("\n").length, 5, "the four spoken lines and a heading");
    const answered = sheet.replace(/,,,$/gm, ",yes,no,").replace(/^(te001.*),yes,no,$/m, "$1,yes,yes,");
    const judged = addJudged(results, [answered, sheet.replace(/,,,$/gm, ",yes,no,")]);
    assert.deepEqual(judged.filter((r) => r.reversed).map((r) => r.id), ["te001"]);
    assert.match(report(judged), /Meaning reversed \| 0 \| 1 \| FAIL/);
    assert.match(report(judged), /Wrong prices or numbers spoken \| 0 \| 1 \| FAIL/);
  });

  it("compares numbers with what was meant", () => {
    const price = byId("te001"); // ₹350
    assert.equal(sameNumbers(price, "इस साड़ी की कीमत ₹350 है।"), true);
    assert.equal(sameNumbers(price, "इस साड़ी की कीमत साढ़े तीन सौ रुपये है।"), true);
    assert.equal(sameNumbers(price, "इस साड़ी की कीमत है।"), false);
    assert.equal(sameNumbers(price, "₹350, यानी ₹400 है।"), false);
  });

  it("reports the delays that half and 95 in 100 lines stay within", () => {
    const rows = Array.from({ length: 100 }, (_, i): Measured => ({
      id: "x", sound: "", speaker: "owner", kind: "talk", line: "", heard: "", said: "", outcome: "right", asked: false, told: "", delayMs: (i + 1) * 50,
    }));
    assert.match(report(rows), /half of the lines \| 2\.5 s \| 2\.5 s \| pass/);
    assert.match(report(rows), /95 in 100 lines \| 4 s \| 4\.8 s \| FAIL/);
  });

  it("reads recordings of any rate, one or two channels, and finds where the speech ends", () => {
    const stereo = Buffer.alloc(tone(500).length * 2);
    tone(500).forEach((_, i, pcm) => { if (i % 2 === 0) { stereo.writeInt16LE(pcm.readInt16LE(i), i * 2); stereo.writeInt16LE(pcm.readInt16LE(i), i * 2 + 2); } });
    const file = wav(stereo, 48000);
    file.writeUInt16LE(2, 22);
    assert.equal(readWav(file).length, Math.floor(tone(500).length / 3 / 2) * 2);
    assert.equal(lastSound(Buffer.concat([tone(400), silence(900)])), 400);
    assert.throws(() => readWav(Buffer.from("ID3 not a wav file at all")), /not a .wav file/);
  });
});
