// After native speakers fill in blind-sheet.csv: npm run score -- results/<run>
// Reveals which candidate wrote each line and averages the scores.
import { readFileSync } from "node:fs";
import { parseCsv } from "../src/csv.ts";

const dir = process.argv[2];
if (!dir) { console.error("usage: npm run score -- results/<run> [filled-sheet.csv]"); process.exit(1); }
const sheetPath = process.argv[3] ?? `${dir}/blind-sheet.csv`;
const key: Record<string, string> = JSON.parse(readFileSync(`${dir}/key.json`, "utf8"));
const rows = parseCsv(readFileSync(sheetPath, "utf8"));

type Acc = { n: number; meaning: number; natural: number; factsYes: number; factsScored: number; zeros: string[] };
const acc = new Map<string, Acc>();
for (const r of rows) {
  const who = key[r["code"]];
  if (!who) continue;
  const a = acc.get(who) ?? { n: 0, meaning: 0, natural: 0, factsYes: 0, factsScored: 0, zeros: [] };
  const m = r["meaning 0-2"].trim(), nat = r["sounds natural to an older shopper 0-2"].trim(), f = r["facts kept? (yes/no)"].trim().toLowerCase();
  if (m !== "" && nat !== "") {
    a.n++; a.meaning += Number(m); a.natural += Number(nat);
    if (Number(m) === 0) a.zeros.push(r["code"].split("-")[0]);
  }
  if (f) { a.factsScored++; if (f.startsWith("y")) a.factsYes++; }
  acc.set(who, a);
}
console.log("| Candidate | Lines scored | Meaning (0-2) | Natural (0-2) | Facts kept | Lines with meaning 0 |");
console.log("|---|---|---|---|---|---|");
for (const [who, a] of [...acc].sort((x, y) => y[1].meaning / (y[1].n || 1) - x[1].meaning / (x[1].n || 1))) {
  const avg = (x: number) => (a.n ? (x / a.n).toFixed(2) : "-");
  console.log(`| ${who} | ${a.n} | ${avg(a.meaning)} | ${avg(a.natural)} | ${a.factsYes}/${a.factsScored} | ${a.zeros.join(", ") || "none"} |`);
}
