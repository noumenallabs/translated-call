// What the services were asked for and what that cost, per day, from requests.jsonl. Free: it only reads a file.
// Compare it with the usage page of the service: the bill there is the one that counts.
//
//   npm run costs                        metrics/requests.jsonl
//   npm run costs -- <requests.jsonl>

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function costsReport(jsonl: string): string {
  const days = new Map<string, Map<string, { requests: number; cancelled: number; failed: number; inr: number; usd: number }>>();
  const seen = new Set<string>();
  for (const line of jsonl.split("\n")) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue; // empty, or half written
    }
    if (typeof r?.at !== "string") continue;
    if (typeof r.id === "string") {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
    }
    const day = r.at.slice(0, 10);
    const services = days.get(day) ?? days.set(day, new Map()).get(day)!;
    const subtitle = r.stage === "translate" && typeof r.service === "string" && r.service.endsWith(" subtitle");
    const service = subtitle ? r.service.slice(0, -" subtitle".length) : r.service;
    const key = `${r.reverse || subtitle ? "translate-back" : r.stage} ${service}`;
    const sum = services.get(key) ?? services.set(key, { requests: 0, cancelled: 0, failed: 0, inr: 0, usd: 0 }).get(key)!;
    if (!r.adjustment) {
      sum.requests++;
      if (r.outcome === "cancelled") sum.cancelled++;
      else if (r.outcome !== "ok") sum.failed++;
    }
    sum.inr += Number(r.inr) || 0;
    sum.usd += Number(r.usd) || 0;
  }
  const money = (inr: number, usd: number) => [`₹${inr.toFixed(2)}`, ...(usd ? [`$${usd.toFixed(4)}`] : [])].join(" + ");
  return [...days].sort().flatMap(([day, services]) => {
    const all = [...services.values()];
    return [
      `${day} (UTC): ${money(all.reduce((n, s) => n + s.inr, 0), all.reduce((n, s) => n + s.usd, 0))} before tax`,
      ...[...services].sort().map(([name, s]) =>
        `  ${name.padEnd(34)} ${s.requests} requests, ${s.failed} failed, ${s.cancelled} cancelled, ${money(s.inr, s.usd)}`),
    ];
  }).join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(costsReport(readFileSync(process.argv[2] ?? join("metrics", "requests.jsonl"), "utf8")));
}
