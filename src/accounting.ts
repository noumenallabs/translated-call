// What was asked of each service during calls, how it went and what it cost: one JSON line each in
// `<metrics>/requests.jsonl`, to compare with the services' own usage pages. Only counts, times and the names of
// services are written, never words, names or keys. Nothing here limits spending or can stop a call.
//
// Speech to text and the live models charge by the stream, so each gets one line per side when the call ends.
// A request still running when the program is killed leaves no line.

import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

/** A full file becomes `requests.old.jsonl`, in place of the one before it. */
export const REQUESTS_FILE_BYTES = 20_000_000;

export type RequestRecord = {
  callId: string;
  id?: string;
  adjustment?: boolean;
  reverse?: boolean;
  stage: "speech" | "translate" | "voice" | "live";
  /** Which service or model, e.g. "sarvam-chat". */
  service: string;
  direction: "stylist" | "shopper";
  /** "ok", "cancelled", "timeout", "http_429" or "failed". */
  outcome: string;
  ms?: number;
  /** Letters sent, for the services that charge by them. */
  letters?: number;
  /** As worked out here, before tax: Sarvam in rupees, Google in dollars. */
  inr?: number;
  usd?: number;
};

/** The outcome of a request that threw, from the words of its error. */
export function outcomeOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const status = /\bHTTP[ _](\d{3})\b/i.exec(message)?.[1];
  return status ? `http_${status}` : /timeout/i.test(message) ? "timeout" : "failed";
}

const round = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

export function appendRequest(dir: string, r: RequestRecord, at = new Date()): void {
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "requests.jsonl");
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > REQUESTS_FILE_BYTES) renameSync(file, join(dir, "requests.old.jsonl"));
    const line = {
      at: at.toISOString(),
      callId: String(r.callId),
      id: r.id ?? randomUUID(),
      ...(r.adjustment && { adjustment: true }),
      stage: r.stage,
      ...(r.reverse && { reverse: true }),
      service: String(r.service).slice(0, 60),
      direction: r.direction,
      outcome: String(r.outcome).slice(0, 20),
      ...(r.ms !== undefined && { ms: Math.round(r.ms) }),
      ...(r.letters !== undefined && { letters: r.letters }),
      ...(r.inr ? { inr: round(r.inr) } : {}),
      ...(r.usd ? { usd: round(r.usd) } : {}),
    };
    appendFileSync(file, JSON.stringify(line) + "\n", "utf8");
  } catch {
    // A full or unwritable disk must not touch the call.
  }
}
