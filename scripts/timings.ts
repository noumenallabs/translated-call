// Where the wait before a translation goes, from the timings a call leaves behind. Free: it only reads a file.
//
//   npm run timings                        metrics/metrics.jsonl
//   npm run timings -- <metrics.jsonl>
//
// speech to voice = words back + held + translating + first sound of the voice. It ends when the sound leaves the
// server, so playing it and WhatsApp's own delay come on top.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { percentile, type TurnMetrics, type TurnStageTimings } from "../src/metrics.ts";

const STAGES: Array<[keyof TurnStageTimings, string]> = [
  ["sttFinalMs", "words back"],
  ["holdMs", "held"],
  ["translateMs", "translating"],
  ["ttsFirstAudioMs", "first sound of voice"],
  ["speechToVoiceMs", "speech to voice"],
];

export function timingsReport(jsonl: string): string {
  const turns = jsonl.split("\n").flatMap((line) => {
    try {
      const record = JSON.parse(line);
      return record?.type === "turn" ? [record as TurnMetrics] : [];
    } catch {
      return []; // a half-written last line
    }
  });
  const out: string[] = [];
  for (const [direction, label] of [["stylist", "Owner to customer"], ["shopper", "Customer to owner"]] as const) {
    const of = turns.filter((t) => t.direction === direction && !t.loopDropped);
    out.push(`${label}: ${of.length} lines, ${of.filter((t) => t.failed).length} failed`);
    for (const [key, name] of STAGES) {
      const ms = of.flatMap((t) => (t.failed || typeof t.timings?.[key] !== "number" ? [] : [t.timings[key]]));
      if (ms.length) out.push(`  ${name.padEnd(22)} half ${Math.round(percentile(ms, 50))} ms, 95 in 100 ${Math.round(percentile(ms, 95))} ms (${ms.length} lines)`);
    }
  }
  return out.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(timingsReport(readFileSync(process.argv[2] ?? join("metrics", "metrics.jsonl"), "utf8")));
}
