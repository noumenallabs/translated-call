// Measures the translator against the pass mark, on the 300 lines in scoring/lines.ts. Each line is played into the real
// server as a call would play it, and what the other side would hear is compared with what was said. Uses paid APIs.
//
//   npm run measure                                    the lines, spoken by Sarvam's own voices
//   npm run measure -- --recordings <folder>           recordings of people: te001.wav, or te001-anything.wav
//   npm run measure -- --only price,pause --limit 20   some of them
//   npm run measure -- --judged a.csv --judged b.csv   adds what the judges wrote to the last run's result
//   npm run measure -- --sheet                         writes the reading sheets for volunteers; free
//
// docs/SCORING.md says how to use it.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { SCORE_LINES, type LineKind, type ScoreLine } from "../scoring/lines.ts";
import { getVoiceForLang, loadConfig } from "../src/config.ts";
import { parseCsv, toCsv } from "../src/csv.ts";
import { SARVAM_CODE } from "../src/languages.ts";
import { lockNumbers } from "../src/numbers.ts";
import { createGatewayServer, EXTENSION_ORIGIN } from "../src/server.ts";
import type { ServerEvent } from "../src/session.ts";
import { createSarvamTtsProvider } from "../src/vendors/sarvam-tts.ts";
import { FRAME_BYTES, RATE, readWav, resample, silence, sleep } from "./audio.ts";

export type Outcome =
  /** Spoken, and every number is right. */
  | "right"
  /** Spoken with a wrong, missing or added number. */
  | "wrong number"
  /** Not spoken, and somebody was told. */
  | "held back"
  /** Not spoken, and nobody was told. */
  | "lost";

export type Measured = {
  id: string;
  sound: string;
  speaker: ScoreLine["speaker"];
  kind: LineKind;
  line: string;
  heard: string;
  said: string;
  outcome: Outcome;
  /** The owner was asked which price it was. */
  asked: boolean;
  /** What the owner was told, or why it failed. */
  told: string;
  /** From the end of the speech to the first sound of the translation. */
  delayMs: number | null;
  meaningKept?: boolean;
  reversed?: boolean;
};

export type MeasureOptions = {
  apiKey: string;
  outDir: string;
  lines?: readonly ScoreLine[];
  /** A folder of .wav files. Without it, Sarvam's voices say the lines. */
  recordings?: string;
  /** Calls at the same time. Sarvam allows 50 translations a minute; four calls stay below that. */
  calls?: number;
  trailingSilenceMs?: number;
  /** Sound is sent this many times faster than it plays. The real service needs 1. */
  speed?: number;
  timeoutMs?: number;
  settleMs?: number;
  log?: (text: string) => void;
};

const PAUSE_MS = 700;
const UNSPOKEN = new Set<string>(["failed", "price_unclear", "loop_dropped", "say_again"]);

/** Whether what was spoken has the numbers of the line: none missing, none changed, none added. */
export function sameNumbers(line: ScoreLine, said: string): boolean {
  const lang = line.lang === "te" ? "hi" : "te";
  const got = lockNumbers(said, lang).numbers.map((n) => n.value);
  const wanted = [...line.numbers];
  for (const value of got) {
    const at = wanted.indexOf(value);
    if (at >= 0) wanted.splice(at, 1);
    else if (value > 12 && !line.numbers.includes(value)) return false; // "one", "two" are everyday words
  }
  return wanted.length === 0;
}

class AccountError extends Error {}
type Job = { line: ScoreLine; sound: string; audio: () => Promise<Buffer> };

export async function measure(opts: MeasureOptions): Promise<Measured[]> {
  const { apiKey, outDir, speed = 1, timeoutMs = 20_000, trailingSilenceMs = 2000, settleMs = 1500, calls = 4, log = () => {} } = opts;
  const lines = opts.lines ?? SCORE_LINES;
  mkdirSync(join(outDir, "voices"), { recursive: true });

  process.env.SARVAM_API_KEY = apiKey; // the translation calls read it from here
  const config = loadConfig({ PORT: "0", METRICS_DIR: "", SARVAM_API_KEY: apiKey });
  const tts = createSarvamTtsProvider({ apiKey });

  /** Kept, so that a second run doesn't pay for the same voices again. */
  const spoken = async (line: ScoreLine): Promise<Buffer> => {
    const file = join(outDir, "voices", `${line.id}.pcm`);
    if (existsSync(file)) return readFileSync(file);
    const parts: Buffer[] = [];
    for (const text of line.text.split("|").map((t) => t.trim())) {
      if (parts.length) parts.push(silence(PAUSE_MS));
      const voice = getVoiceForLang(config.store, line.lang, "male");
      let rate = RATE;
      const chunks: Buffer[] = [];
      for await (const chunk of tts.synthesize({ text, languageCode: SARVAM_CODE[line.lang], voice, pace: 1 })) {
        chunks.push(Buffer.from(chunk.pcm16));
        rate = chunk.sampleRate;
      }
      parts.push(resample(Buffer.concat(chunks), rate, RATE));
    }
    const pcm = Buffer.concat(parts);
    writeFileSync(file, pcm);
    return pcm;
  };

  const { recordings } = opts;
  const files = recordings ? readdirSync(recordings).filter((f) => /\.wav$/i.test(f)).sort() : [];
  const jobs: Job[] = recordings
    ? files.flatMap((file) => {
        const line = lines.find((l) => file.toLowerCase().startsWith(l.id) && !/\d/.test(file[l.id.length] ?? ""));
        return line ? [{ line, sound: file, audio: async () => readWav(readFileSync(join(recordings, file))) }] : [];
      })
    : lines.map((line) => ({ line, sound: "Sarvam voice", audio: () => spoken(line) }));

  const server = createGatewayServer({ config });
  const { port } = await server.start();
  const results: Measured[] = [];
  let next = 0;
  let stopped: AccountError | undefined;

  const oneCall = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: EXTENSION_ORIGIN } });
    const events: Array<ServerEvent & { at: number }> = [];
    ws.on("message", (data) => events.push({ ...(JSON.parse(data.toString()) as ServerEvent), at: Date.now() }));
    await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
    ws.send(JSON.stringify({ type: "call.start", pair: { shopper: "hi", stylist: "te" } }));
    let seq = 0;
    while (next < jobs.length && !stopped) {
      const { line, sound, audio } = jobs[next++]!;
      const direction = line.speaker === "owner" ? "stylist" : "shopper";
      const listener = line.speaker === "owner" ? "shopper" : "stylist";
      const row: Measured = { id: line.id, sound, speaker: line.speaker, kind: line.kind, line: line.text, heard: "", said: "", outcome: "lost", asked: false, told: "", delayMs: null };
      results.push(row);
      try {
        const pcm = await audio();
        const from = events.length;
        const since = () => events.slice(from);
        const send = async (sound: Buffer) => {
          const started = Date.now();
          for (let at = 0, n = 1; at < sound.length; at += FRAME_BYTES, n++) {
            ws.send(JSON.stringify({ type: "audio.chunk", direction, seq: ++seq, sampleRate: RATE, pcmBase64: sound.subarray(at, at + FRAME_BYTES).toString("base64") }));
            await sleep(started + (n * 40) / speed - Date.now()); // by the clock: short waits add up
          }
        };
        const finished = lastSound(pcm);
        const started = Date.now();
        await send(pcm);
        const ended = started + finished / speed;
        await send(silence(trailingSilenceMs)); // a microphone goes on sending, and the end of the line is heard in it

        const voices = () => since().flatMap((e) => (e.type === "tts.audio" && e.direction === listener ? [e] : []));
        const turns = () => since().flatMap((e) => (e.type === "turn.final" && e.direction === direction ? [e] : []));
        const over = () =>
          turns().every((t) => t.flags.some((f) => UNSPOKEN.has(f)) || voices().some((v) => v.turnId === t.turnId && v.isFinal)) && turns().length > 0;
        const settled = () => over() && Date.now() - events.at(-1)!.at >= settleMs;
        for (const start = Date.now(); Date.now() - start < timeoutMs && !settled(); await sleep(20)) {
          const ask = since().findLast((e) => e.type === "price.ask");
          if (ask?.type === "price.ask" && !row.asked) {
            row.asked = true;
            // The owner knows what they meant, and presses it when it is offered.
            const right = ask.options.find((v) => line.numbers.includes(v)) ?? null;
            ws.send(JSON.stringify({ type: "price.answer", id: ask.id, value: right }));
          }
        }

        row.heard = turns().map((t) => t.sourceText).join(" / ");
        const heardVoices = new Set(voices().map((v) => v.turnId));
        row.said = turns().filter((t) => heardVoices.has(t.turnId)).map((t) => t.displayText || t.translatedText).join(" ");
        const told = since().flatMap((e) => (e.type === "notice" && e.code !== "slow" ? [e] : []));
        const account = told.find((n) => n.code === "no_credit" || n.code === "bad_key");
        if (account) throw new AccountError(account.message);
        row.told = [...new Set(told.map((n) => (n.reason ? `${n.code} (${n.reason})` : n.code)))].join(", ");
        const quiet = turns().some((t) => !heardVoices.has(t.turnId));
        if (row.said) {
          row.outcome = sameNumbers(line, row.said) ? "right" : quiet && told.length ? "held back" : "wrong number";
          // Part of the line was held back, and what was spoken has a number the line doesn't: that is wrong all the same.
          if (row.outcome === "held back" && addsNumber(line, row.said)) row.outcome = "wrong number";
          const first = voices()[0]!;
          if (!row.asked) row.delayMs = Math.max(0, Math.round(first.at - ended));
        } else row.outcome = told.length ? "held back" : "lost";
      } catch (error) {
        row.told = error instanceof Error ? error.message : String(error);
        if (error instanceof AccountError || /HTTP 40[23]\b/.test(row.told)) stopped = new AccountError(row.told);
      }
      log(`${results.length}/${jobs.length} ${row.id} ${row.outcome}${row.delayMs === null ? "" : `, ${row.delayMs} ms`}`);
    }
    ws.send(JSON.stringify({ type: "call.end" }));
    ws.close();
  };

  try {
    await Promise.all(Array.from({ length: Math.min(calls, jobs.length) }, oneCall));
  } finally {
    await server.close();
  }
  results.sort((a, b) => a.sound.localeCompare(b.sound) || a.id.localeCompare(b.id));
  save(outDir, results);
  if (stopped) throw stopped;
  return results;
}

const addsNumber = (line: ScoreLine, said: string) =>
  lockNumbers(said, line.lang === "te" ? "hi" : "te").numbers.some((n) => n.value > 12 && !line.numbers.includes(n.value));

/** When the speech in a recording ends, in ms: people leave a silence before they press stop. */
export function lastSound(pcm: Buffer): number {
  const frames = Math.floor(pcm.length / FRAME_BYTES);
  const loud = Array.from({ length: frames }, (_, f) => {
    let sum = 0;
    for (let i = f * FRAME_BYTES; i < (f + 1) * FRAME_BYTES; i += 2) sum += pcm.readInt16LE(i) ** 2;
    return Math.sqrt(sum / (FRAME_BYTES / 2));
  });
  const limit = Math.max(...loud, 0) * 0.05;
  const last = loud.findLastIndex((v) => v > limit);
  return last < 0 ? (pcm.length / 2 / RATE) * 1000 : (last + 1) * 40;
}

/* ---------- the result ---------- */

const JUDGE = { id: "id", said: "said by the speaker", other: "said to the other side", kept: "same meaning? (yes/no)", reversed: "opposite meaning? (yes/no)", notes: "notes" };

function save(outDir: string, results: Measured[]): void {
  writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
  writeFileSync(join(outDir, "report.md"), report(results));
  const spoken = results.filter((r) => r.said);
  writeFileSync(join(outDir, "judge.csv"), toCsv(Object.values(JUDGE),
    spoken.map((r) => ({ [JUDGE.id]: `${r.id} ${r.sound}`, [JUDGE.said]: r.line.replace(" | ", " "), [JUDGE.other]: r.said }))));
}

/** Adds the judges' answers. A line keeps its meaning when every judge says so, and is reversed when one does. */
export function addJudged(results: Measured[], sheets: string[]): Measured[] {
  const answers = sheets.map((sheet) => new Map(parseCsv(sheet).map((row) => [row[JUDGE.id], row])));
  return results.map((r) => {
    const rows = answers.map((a) => a.get(`${r.id} ${r.sound}`)).filter((row) => row !== undefined);
    const say = (row: Record<string, string>, column: string) => /^\s*(y|yes|1|true)\s*$/i.test(row[column] ?? "");
    const answered = rows.length === sheets.length && rows.every((row) => (row[JUDGE.kept] ?? "").trim());
    return answered ? { ...r, meaningKept: rows.every((row) => say(row, JUDGE.kept)), reversed: rows.some((row) => say(row, JUDGE.reversed)) } : r;
  });
}

export function report(results: Measured[]): string {
  const count = (f: (r: Measured) => unknown) => results.filter(f).length;
  // A price that can be read in two ways should be asked about or held back.
  const clear = results.filter((r) => r.kind !== "unclear");
  const heldGood = clear.filter((r) => r.outcome === "held back" || (r.asked && r.outcome !== "wrong number")).length;
  const delays = results.flatMap((r) => (r.delayMs === null ? [] : [r.delayMs])).sort((a, b) => a - b);
  const within = (share: number) => (delays.length ? delays[Math.min(delays.length - 1, Math.ceil(delays.length * share) - 1)]! : null);
  const judged = results.filter((r) => r.meaningKept !== undefined);
  const kept = judged.filter((r) => r.meaningKept).length;
  const percent = (n: number, of: number) => (of ? `${Math.round((n / of) * 1000) / 10} in 100` : "-");
  const seconds = (ms: number | null) => (ms === null ? "-" : `${(ms / 1000).toFixed(1)} s`);
  const mark = (ok: boolean | null) => (ok === null ? "not judged yet" : ok ? "pass" : "FAIL");
  const [half, most] = [within(0.5), within(0.95)];
  const wrong = count((r) => r.outcome === "wrong number"), lost = count((r) => r.outcome === "lost"), reversed = count((r) => r.reversed);
  const rows: Array<[string, string, string, string]> = [
    ["Wrong prices or numbers spoken", "0", String(wrong), mark(wrong === 0)],
    ["Meaning reversed", "0", judged.length ? String(reversed) : "-", mark(judged.length ? reversed === 0 : null)],
    ["Meaning kept", "95 in 100", percent(kept, judged.length), mark(judged.length ? kept / judged.length >= 0.95 : null)],
    ["Clear lines held back or asked about", "under 5 in 100", percent(heldGood, clear.length), mark(heldGood / Math.max(1, clear.length) < 0.05)],
    ["Lines lost with nobody told", "0", String(lost), mark(lost === 0)],
    ["Delay, half of the lines", "2.5 s", seconds(half), mark(half !== null && half <= 2500)],
    ["Delay, 95 in 100 lines", "4 s", seconds(most), mark(most !== null && most <= 4000)],
  ];
  const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
  const bad = results.filter((r) => r.outcome !== "right" || r.reversed || r.meaningKept === false);
  return [
    "# Measured against the pass mark", "",
    `${results.length} lines${results.length < SCORE_LINES.length ? ` of ${SCORE_LINES.length}: too few for a verdict` : ""}. ${judged.length} judged.`,
    results.some((r) => r.sound === "Sarvam voice") ? "Spoken by Sarvam's own voices, which are clearer than people on a call. Only recordings of people count for the pass mark." : "",
    "", "| What | Has to be | Is | |", "|---|---|---|---|",
    ...rows.map((r) => `| ${r.join(" | ")} |`),
    "", "The delay is measured inside this computer. WhatsApp adds its own.", "",
    "## By kind of line", "", "| Kind | Lines | Right | Wrong number | Held back | Asked | Lost |", "|---|---|---|---|---|---|---|",
    ...(["price", "pause", "unclear", "no", "talk", "size"] as const).map((kind) => {
      const of = results.filter((r) => r.kind === kind);
      const n = (o: Outcome) => of.filter((r) => r.outcome === o).length;
      return `| ${kind} | ${of.length} | ${n("right")} | ${n("wrong number")} | ${n("held back")} | ${of.filter((r) => r.asked).length} | ${n("lost")} |`;
    }),
    "", "## Lines to look at", "", "| Line | What happened | Said | Heard | Spoken to the other side | Told |", "|---|---|---|---|---|---|",
    ...bad.map((r) => `| ${[`${r.id} ${r.sound}`, r.reversed ? "meaning reversed" : r.meaningKept === false ? "meaning lost" : r.outcome, r.line, r.heard, r.said, r.told].map(cell).join(" | ")} |`),
    "",
  ].join("\n");
}

/** What a volunteer reads out, line by line. */
export function readingSheet(lang: ScoreLine["lang"]): string {
  const name = lang === "te" ? "Telugu, as the shop owner" : "Hindi, as the customer";
  return [
    `# Lines to read: ${name}`, "",
    "Say each line the way you would on a phone call, not like reading. Use your phone, in a normal room, a hand's width away.",
    "One recording for each line, named by its number. Where you see …, stop for about a second and go on.", "",
    ...SCORE_LINES.filter((l) => l.lang === lang).map((l) => `- **${l.id}** ${l.text.replace(" | ", " … ")}`), "",
  ].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({
    options: {
      recordings: { type: "string" }, only: { type: "string" }, limit: { type: "string" }, calls: { type: "string", default: "4" },
      judged: { type: "string", multiple: true }, sheet: { type: "boolean", default: false }, out: { type: "string", default: "results/measure" },
    },
  });
  const outDir = values.out;
  mkdirSync(outDir, { recursive: true });
  if (values.sheet) {
    for (const lang of ["te", "hi"] as const) writeFileSync(join(outDir, `read-${lang}.md`), readingSheet(lang));
    console.log(`Wrote ${join(outDir, "read-te.md")} and read-hi.md.`);
  } else if (values.judged) {
    const results = JSON.parse(readFileSync(join(outDir, "results.json"), "utf8")) as Measured[];
    const judged = addJudged(results, values.judged.map((file) => readFileSync(file, "utf8")));
    writeFileSync(join(outDir, "results.json"), JSON.stringify(judged, null, 2));
    writeFileSync(join(outDir, "report.md"), report(judged));
    console.log(report(judged).split("\n## ")[0]);
  } else {
    const apiKey = process.env.SARVAM_API_KEY?.trim();
    if (!apiKey) {
      console.error("Put SARVAM_API_KEY in the .env file, or in the environment, and run this again.");
      process.exit(1);
    }
    const kinds = values.only?.split(",");
    let lines = SCORE_LINES.filter((l) => !kinds || kinds.includes(l.kind));
    if (values.limit) {
      // Spread over both speakers and every kind.
      const step = Math.max(1, Math.floor(lines.length / Number(values.limit)));
      lines = lines.filter((_, i) => i % step === 0).slice(0, Number(values.limit));
    }
    console.log(`Up to ${lines.length} lines${values.recordings ? " for each person" : ""}. Rough cost: ₹${Math.ceil(lines.length * 0.35)}${values.recordings ? " a person" : ""}.`);
    const results = await measure({ apiKey, outDir, lines, recordings: values.recordings, calls: Number(values.calls), log: console.log })
      .catch((error: Error) => {
        console.error(`Stopped: ${error.message}. 402 means no Sarvam credit, 403 a refused key.`);
        process.exit(1);
      });
    console.log(`\n${report(results).split("\n## ")[0]}\nSee ${join(outDir, "report.md")}. judge.csv is for the two judges.`);
  }
}
