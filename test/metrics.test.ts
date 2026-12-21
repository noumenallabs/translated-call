import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  percentile,
  summarizeCall,
  appendMetricsJsonl,
  type TurnMetrics,
  type CallMetrics,
} from "../src/metrics.ts";

test("percentile handles empty, single, sorted, and unsorted arrays", () => {
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile([Number.NaN, Number.POSITIVE_INFINITY], 95), 0);
  assert.equal(percentile([42], 50), 42);
  assert.equal(percentile([42], 95), 42);
  assert.equal(percentile([50, 10, 40, 20, 30], 50), 30);
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 48);
  assert.equal(percentile([100, 200, 300, 400], 50), 250);
  assert.equal(percentile([100, 200, 300, 400], 0), 100);
  assert.equal(percentile([100, 200, 300, 400], 100), 400);
});

test("summarizeCall computes counts and p50/p95 delay accurately", () => {
  const turns: TurnMetrics[] = [
    { callId: "c1", seq: 1, direction: "shopper", timings: { totalMs: 1000 }, flagged: false, fallbackUsed: false },
    { callId: "c1", seq: 2, direction: "stylist", timings: { totalMs: 1500 }, flagged: true, numberFlag: true, fallbackUsed: false },
    { callId: "c1", seq: 3, direction: "shopper", timings: { totalMs: 2000 }, flagged: true, failed: true, fallbackUsed: true },
    { callId: "c1", seq: 4, direction: "stylist", timings: { totalMs: 3000 }, flagged: true, loopDropped: true, fallbackUsed: false },
  ];

  const summary = summarizeCall("c1", "store-hyd-01", 1000, 61000, "te-hi", turns);
  assert.deepEqual(summary, {
    type: "call",
    callId: "c1",
    storeId: "store-hyd-01",
    startMs: 1000,
    endMs: 61000,
    pair: "te-hi",
    turns: 4,
    p50DelayMs: 1750,
    p95DelayMs: 2850,
    numberFlags: 1,
    failedTurns: 1,
    loopDrops: 1,
  });
});

test("appendMetricsJsonl strictly strips private fields (names, phones, transcripts, text, audio)", () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-metrics-"));
  try {
    const leakyTurn = {
      callId: "c-priv",
      seq: 1,
      direction: "shopper" as const,
      timings: {
        eosMs: 400,
        sttFinalMs: 200,
        translateMs: 500,
        ttsFirstAudioMs: 300,
        playbackStartMs: 150,
        totalMs: 1550,
        transcript: "SECRET_TRANSCRIPT",
      },
      flagged: false,
      fallbackUsed: false,
      name: "Lakshmi",
      phone: "+919876543210",
      text: "పదిహేను వేలకి",
      sourceText: "SECRET_SOURCE",
      translatedText: "SECRET_TRANSLATED",
      displayText: "SECRET_DISPLAY",
      audio: Buffer.from("SECRET_AUDIO").toString("base64"),
    } as unknown as TurnMetrics;

    const leakyCall = {
      type: "call" as const,
      callId: "c-priv",
      storeId: "store-1",
      startMs: 1000,
      endMs: 5000,
      pair: "te-hi",
      turns: 1,
      p50DelayMs: 1550,
      p95DelayMs: 1550,
      numberFlags: 0,
      failedTurns: 0,
      loopDrops: 0,
      shopperName: "Lakshmi",
      phoneNumber: "+919876543210",
      audioBytes: "raw-audio",
    } as unknown as CallMetrics;

    const path1 = appendMetricsJsonl(dir, leakyTurn);
    const path2 = appendMetricsJsonl(dir, leakyCall);
    assert.equal(path1, path2);

    const raw = readFileSync(path1, "utf8");
    for (const forbidden of [
      "Lakshmi",
      "9876543210",
      "SECRET_TRANSCRIPT",
      "SECRET_SOURCE",
      "SECRET_TRANSLATED",
      "SECRET_DISPLAY",
      "SECRET_AUDIO",
      "పదిహేను",
      "raw-audio",
    ]) {
      assert.equal(raw.includes(forbidden), false, `privacy leak detected: ${forbidden}`);
    }

    const lines = raw.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.deepEqual(Object.keys(lines[0]).sort(), ["callId", "direction", "fallbackUsed", "flagged", "seq", "timings", "type"]);
    assert.deepEqual(Object.keys(lines[0].timings).sort(), ["eosMs", "playbackStartMs", "sttFinalMs", "totalMs", "translateMs", "ttsFirstAudioMs"]);
    assert.deepEqual(Object.keys(lines[1]).sort(), [
      "callId",
      "endMs",
      "failedTurns",
      "loopDrops",
      "numberFlags",
      "p50DelayMs",
      "p95DelayMs",
      "pair",
      "startMs",
      "storeId",
      "turns",
      "type",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
