// Week-0 translator bake-off (SPEC 13.1 item 3).
// Runs the 60-line Telugu/Hindi test set through each candidate, checks the number lock,
// measures delay, and writes a blind scoring sheet for native speakers.
//
//   npm run bakeoff                          all candidates whose keys are set
//   npm run bakeoff -- --only claude-haiku,sarvam-translate
//   npm run bakeoff -- --limit 5 --raw      first 5 lines, numbers left in words (no lock)
//   npm run bakeoff:dry                      no keys, no network: checks the pipeline end to end

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { parseCsv, toCsv } from "../src/csv.ts";
import { lockNumbers, checkPlaceholders, restoreNumbers, numberValues } from "../src/numbers.ts";
import type { Gender, Lang, Role, TranslateInput, Turn } from "../src/prompt.ts";
import { CANDIDATES, type Candidate } from "../src/candidates/index.ts";
import { mockFrom } from "../src/candidates/mock.ts";

const { values: args } = parseArgs({
  options: {
    only: { type: "string" },
    limit: { type: "string" },
    raw: { type: "boolean", default: false },
    "no-context": { type: "boolean", default: false },
    dry: { type: "boolean", default: false },
    set: { type: "string", default: "test-set/telugu-hindi-60.csv" },
    out: { type: "string" },
  },
});

type Config = {
  shopper: { gender: Gender; language: Lang };
  stylist: { gender: Gender; language: Lang };
  storeWords: string[];
  contextTurns: number;
  timeoutMs: number;
  budgetMs: number;
  shuffleSeed: number;
};
const config: Config = JSON.parse(readFileSync("bakeoff.config.json", "utf8"));

const REF = "reference translation (Claude, check with a native speaker)";
type Row = { id: string; role: Role; topic: string; lang: Lang; text: string; reference: string; mustStay: string };
const rows: Row[] = parseCsv(readFileSync(args.set!, "utf8")).map((r) => ({
  id: r["id"], role: r["speaker"] as Role, topic: r["topic"], lang: r["language"] as Lang,
  text: r["line to say"], reference: r[REF] ?? "", mustStay: r["must stay exactly right"] ?? "",
}));
const lines = args.limit ? rows.slice(0, Number(args.limit)) : rows;
const lockOn = !args.raw;

function buildInput(row: Row, index: number): { input: TranslateInput; numbers: ReturnType<typeof lockNumbers>["numbers"] } {
  const listener: Role = row.role === "shopper" ? "stylist" : "shopper";
  const dst = config[listener].language;
  const locked = lockOn ? lockNumbers(row.text) : { masked: row.text, numbers: [] };
  const context: Turn[] = args["no-context"]
    ? []
    : rows.slice(Math.max(0, index - config.contextTurns), index).map((r) => ({ role: r.role, lang: r.lang, text: r.text }));
  return {
    numbers: locked.numbers,
    input: {
      src: row.lang, dst,
      speakerRole: row.role, speakerGender: config[row.role].gender,
      listenerRole: listener, listenerGender: config[listener].gender,
      text: locked.masked, placeholders: locked.numbers.map((n) => n.id),
      context, storeWords: config.storeWords,
    },
  };
}

let candidates: Candidate[];
if (args.dry) {
  const refs = new Map(lines.map((r) => [buildInput(r, rows.indexOf(r)).input.text, r.reference]));
  candidates = [mockFrom(refs)];
} else {
  const wanted = args.only?.split(",").map((s) => s.trim());
  candidates = CANDIDATES.filter((c) => !wanted || wanted.includes(c.name));
  for (const c of candidates) {
    const why = c.unavailable();
    if (why) console.log(`skip ${c.name}: ${why}`);
  }
  candidates = candidates.filter((c) => !c.unavailable());
}
if (!candidates.length) {
  console.error("No candidate can run. Fill in .env (see .env.example) or use npm run bakeoff:dry.");
  process.exit(1);
}

type Result = {
  candidate: string; id: string; role: Role; topic: string; source: string; reference: string; mustStay: string;
  masked: string; output: string; final: string; error: string; ms: number;
  numbersInLine: number; numbersOk: boolean | null; numberDetail: string;
};

const results: Result[] = [];
for (const c of candidates) {
  console.log(`\n${c.name} (${lines.length} lines)`);
  for (const row of lines) {
    const { input, numbers } = buildInput(row, rows.indexOf(row));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), config.timeoutMs);
    const t0 = performance.now();
    let output = "", error = "";
    try {
      output = await c.translate(input, ac.signal);
    } catch (e) {
      error = ac.signal.aborted ? `timeout after ${config.timeoutMs} ms` : String((e as Error).message ?? e);
    } finally {
      clearTimeout(timer);
    }
    const ms = Math.round(performance.now() - t0);
    let final = output, numbersOk: boolean | null = null, numberDetail = "";
    if (!error) {
      if (lockOn && numbers.length) {
        const chk = checkPlaceholders(output, numbers);
        numbersOk = chk.ok;
        if (!chk.ok) numberDetail = [chk.missing.length && `missing ${chk.missing}`, chk.duplicated.length && `twice ${chk.duplicated}`, chk.unknown.length && `invented ${chk.unknown}`].filter(Boolean).join("; ");
        final = restoreNumbers(output, numbers);
      } else if (!lockOn) {
        const want = numberValues(row.text), got = numberValues(output);
        if (want.length) {
          numbersOk = JSON.stringify(want) === JSON.stringify(got);
          if (!numbersOk) numberDetail = `source ${want.join(", ")} → output ${got.join(", ") || "none found"}`;
        }
      }
    }
    const mark = error ? "ERR" : numbersOk === false ? "NUM" : "ok ";
    console.log(`  ${mark} #${row.id.padStart(2)} ${String(ms).padStart(5)} ms  ${error || final}`);
    results.push({
      candidate: c.name, id: row.id, role: row.role, topic: row.topic, source: row.text, reference: row.reference,
      mustStay: row.mustStay, masked: input.text, output, final, error, ms,
      numbersInLine: lockOn ? numbers.length : numberValues(row.text).length, numbersOk, numberDetail,
    });
  }
}

// ---- write results ----
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const dir = args.out ?? `results/${args.dry ? "dry-" : ""}${stamp}`;
mkdirSync(dir, { recursive: true });

writeFileSync(`${dir}/results.jsonl`, results.map((r) => JSON.stringify(r)).join("\n") + "\n");

const pct = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const summary: string[] = [
  `# Translator bake-off, ${stamp}${args.dry ? " (dry run, mock candidate)" : ""}`,
  "",
  `Lines: ${lines.length}. Number lock: ${lockOn ? "on" : "off (numbers compared after translation)"}. Context turns: ${args["no-context"] ? 0 : config.contextTurns}.`,
  `Delay is measured from wherever this ran; SPEC wants it measured from Mumbai (asia-south1). Budget p95 ≤ ${config.budgetMs} ms.`,
  "",
  "| Candidate | Done | Errors | Lines with numbers | Numbers kept | p50 ms | p95 ms | Over budget |",
  "|---|---|---|---|---|---|---|---|",
];
for (const c of candidates) {
  const rs = results.filter((r) => r.candidate === c.name);
  const ok = rs.filter((r) => !r.error);
  const withNum = ok.filter((r) => r.numbersOk !== null);
  const ms = ok.map((r) => r.ms);
  summary.push(`| ${c.name} | ${ok.length}/${rs.length} | ${rs.length - ok.length} | ${withNum.length} | ${withNum.filter((r) => r.numbersOk).length}/${withNum.length} | ${pct(ms, 50)} | ${pct(ms, 95)} | ${ms.filter((m) => m > config.budgetMs).length} |`);
}
const problems = results.filter((r) => r.error || r.numbersOk === false);
if (problems.length) {
  summary.push("", "## Errors and number failures", "");
  for (const r of problems) summary.push(`- ${r.candidate} #${r.id}: ${r.error || r.numberDetail}`);
}
summary.push("", "Next: give `blind-sheet.csv` to native speakers (do not open `key.json`), then run `npm run score -- " + dir + "`.");
writeFileSync(`${dir}/summary.md`, summary.join("\n") + "\n");

// Blind sheet: every output for a line sits together in a shuffled order, labelled only by a code.
let seed = config.shuffleSeed;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const key: Record<string, string> = {};
const sheet: Record<string, unknown>[] = [];
for (const row of lines) {
  const outs = results.filter((r) => r.id === row.id && !r.error);
  for (let i = outs.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [outs[i], outs[j]] = [outs[j], outs[i]]; }
  outs.forEach((r, i) => {
    const code = `${row.id}-${String.fromCharCode(65 + i)}`;
    key[code] = r.candidate;
    sheet.push({
      code, speaker: row.role, "line said": row.text, "reference (check with a native speaker)": row.reference,
      "must stay exactly right": row.mustStay, translation: r.final,
      "facts kept? (yes/no)": "", "meaning 0-2": "", "sounds natural to an older shopper 0-2": "", notes: "",
    });
  });
}
writeFileSync(`${dir}/blind-sheet.csv`, toCsv(Object.keys(sheet[0] ?? { code: "" }), sheet));
writeFileSync(`${dir}/key.json`, JSON.stringify(key, null, 2) + "\n");

console.log(`\n${summary.slice(5, 5 + candidates.length + 2).join("\n")}\n\nWrote ${dir}/ (summary.md, results.jsonl, blind-sheet.csv, key.json)`);
