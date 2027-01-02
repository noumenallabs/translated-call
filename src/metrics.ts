// Privacy-strict call and turn metrics (SPEC 10).
// Only numeric, ID, direction, pair, and boolean flag fields are ever written.
// Names, phone numbers, transcripts, text, and audio are strictly excluded.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

/** A full file becomes `metrics.old.jsonl`, in place of the one before it. */
export const METRICS_FILE_BYTES = 20_000_000;

export type MetricsDirection = "shopper" | "stylist";

export type TurnStageTimings = {
  eosMs?: number;
  /** From the last sound of the line to its words coming back. */
  sttFinalMs?: number;
  /** From the words to the start of translating them: the wait for the rest of a line, and for the line before. */
  holdMs?: number;
  /** From the last sound of the line to the first sound of its translation leaving the server. */
  speechToVoiceMs?: number;
  translateMs?: number;
  ttsFirstAudioMs?: number;
  playbackStartMs?: number;
  totalMs: number;
};

export type TurnMetrics = {
  type?: "turn";
  callId: string;
  seq: number;
  direction: MetricsDirection;
  timings: TurnStageTimings;
  flagged: boolean;
  failed?: boolean;
  loopDropped?: boolean;
  fallbackUsed: boolean;
};

export type CallMetrics = {
  type: "call";
  callId: string;
  parentCallId?: string;
  storeId: string;
  startMs: number;
  endMs: number;
  pair: string;
  turns: number;
  p50DelayMs: number;
  p95DelayMs: number;
  failedTurns: number;
  loopDrops: number;
  /** What the services charged, before tax: Sarvam in rupees, Google in dollars. */
  costInr?: number;
  costUsd?: number;
};

export type MetricsRecord = CallMetrics | TurnMetrics;

function finiteNum(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function optionalFiniteNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Linear-interpolated percentile over xs for p in [0, 100].
 * Returns 0 for an empty or all-non-finite array.
 */
export function percentile(xs: number[], p: number): number {
  const valid = xs.filter((x) => typeof x === "number" && Number.isFinite(x));
  if (valid.length === 0) return 0;
  const sorted = [...valid].sort((a, b) => a - b);
  const clamped = Math.min(100, Math.max(0, p));
  const idx = (sorted.length - 1) * (clamped / 100);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/** Build a strictly whitelisted CallMetrics summary from turn records. */
export function summarizeCall(
  callId: string,
  storeId: string,
  startMs: number,
  endMs: number,
  pair: string,
  turns: TurnMetrics[],
  parentCallId?: string,
): CallMetrics {
  const delays = turns
    .map((t) => t.timings?.totalMs)
    .filter((d): d is number => typeof d === "number" && Number.isFinite(d) && d >= 0);

  const out: CallMetrics = {
    type: "call",
    callId: String(callId),
    storeId: String(storeId),
    startMs: finiteNum(startMs),
    endMs: finiteNum(endMs),
    pair: String(pair),
    turns: turns.length,
    p50DelayMs: Math.round(percentile(delays, 50)),
    p95DelayMs: Math.round(percentile(delays, 95)),
    failedTurns: turns.filter((t) => t.failed === true).length,
    loopDrops: turns.filter((t) => t.loopDropped === true).length,
  };
  if (typeof parentCallId === "string" && parentCallId.trim()) {
    out.parentCallId = parentCallId.trim();
  }
  return out;
}

function sanitizeTimings(raw: TurnStageTimings): TurnStageTimings {
  const out: TurnStageTimings = { totalMs: finiteNum(raw?.totalMs) };
  const eosMs = optionalFiniteNum(raw?.eosMs);
  const sttFinalMs = optionalFiniteNum(raw?.sttFinalMs);
  const translateMs = optionalFiniteNum(raw?.translateMs);
  const ttsFirstAudioMs = optionalFiniteNum(raw?.ttsFirstAudioMs);
  const playbackStartMs = optionalFiniteNum(raw?.playbackStartMs);
  if (eosMs !== undefined) out.eosMs = eosMs;
  if (sttFinalMs !== undefined) out.sttFinalMs = sttFinalMs;
  if (translateMs !== undefined) out.translateMs = translateMs;
  if (ttsFirstAudioMs !== undefined) out.ttsFirstAudioMs = ttsFirstAudioMs;
  if (playbackStartMs !== undefined) out.playbackStartMs = playbackStartMs;
  const holdMs = optionalFiniteNum(raw?.holdMs);
  const speechToVoiceMs = optionalFiniteNum(raw?.speechToVoiceMs);
  if (holdMs !== undefined) out.holdMs = holdMs;
  if (speechToVoiceMs !== undefined) out.speechToVoiceMs = speechToVoiceMs;
  return out;
}

function sanitizeRecord(record: MetricsRecord): CallMetrics | (TurnMetrics & { type: "turn" }) {
  if (record.type === "call" || "storeId" in record) {
    const r = record as CallMetrics;
    const out: CallMetrics = {
      type: "call",
      callId: String(r.callId),
      storeId: String(r.storeId),
      startMs: finiteNum(r.startMs),
      endMs: finiteNum(r.endMs),
      pair: String(r.pair),
      turns: finiteNum(r.turns),
      p50DelayMs: finiteNum(r.p50DelayMs),
      p95DelayMs: finiteNum(r.p95DelayMs),
      failedTurns: finiteNum(r.failedTurns),
      loopDrops: finiteNum(r.loopDrops),
      ...(r.costInr !== undefined && { costInr: finiteNum(r.costInr) }),
      ...(r.costUsd !== undefined && { costUsd: finiteNum(r.costUsd) }),
    };
    if (typeof r.parentCallId === "string" && r.parentCallId.trim()) {
      out.parentCallId = r.parentCallId.trim();
    }
    return out;
  }

  const t = record as TurnMetrics;
  const direction: MetricsDirection = t.direction === "stylist" ? "stylist" : "shopper";
  const out: TurnMetrics & { type: "turn" } = {
    type: "turn",
    callId: String(t.callId),
    seq: finiteNum(t.seq),
    direction,
    timings: sanitizeTimings(t.timings),
    flagged: Boolean(t.flagged),
    fallbackUsed: Boolean(t.fallbackUsed),
  };
  if (typeof t.failed === "boolean") out.failed = t.failed;
  if (typeof t.loopDropped === "boolean") out.loopDropped = t.loopDropped;
  return out;
}

/**
 * Append a strictly whitelisted metrics record as a single JSON line to `<dir>/metrics.jsonl`.
 * Any non-whitelisted properties (names, phone numbers, transcripts, text, audio) are stripped.
 */
export function appendMetricsJsonl(dir: string, record: MetricsRecord, maxBytes = METRICS_FILE_BYTES): string {
  return appendMetricsBatch(dir, [record], maxBytes);
}

/** Append multiple sanitized metrics records in one synchronous write, rotating at `maxBytes`. */
export function appendMetricsBatch(dir: string, records: MetricsRecord[], maxBytes = METRICS_FILE_BYTES): string {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, "metrics.jsonl");
  if ((statSync(filePath, { throwIfNoEntry: false })?.size ?? 0) > maxBytes) {
    renameSync(filePath, join(dir, "metrics.old.jsonl"));
  }
  if (records.length === 0) return filePath;
  const payload = records.map((r) => JSON.stringify(sanitizeRecord(r))).join("\n") + "\n";
  appendFileSync(filePath, payload, "utf8");
  return filePath;
}
