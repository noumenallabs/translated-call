// What a call costs, counted against stand-ins: no paid service is asked anything here.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { once } from "node:events";
import { describe, it } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { sarvamTranslators } from "../src/candidates/sarvam.ts";
import { loadStoreConfig } from "../src/config.ts";
import type { Turn } from "../src/prompt.ts";
import { chatReplyCost, heardSeconds, liveAnswerCost, spokenText, translatedText, type Cost, type OnCost } from "../src/prices.ts";
import { CallSession, type ServerEvent } from "../src/session.ts";
import { createGeminiLiveTranslator } from "../src/vendors/gemini-live.ts";
import { createSarvamSttProvider } from "../src/vendors/sarvam-stt.ts";
import { createSarvamTtsProvider } from "../src/vendors/sarvam-tts.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import { FakeStt, fakeSarvam } from "./fake-sarvam.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const near = (got: number, wanted: number) => assert.ok(Math.abs(got - wanted) < 1e-9, `${got}, not ${wanted}`);

function counter() {
  const total = { inr: 0, usd: 0 };
  const onCost: OnCost = ({ inr = 0, usd = 0 }: Cost) => {
    total.inr += inr;
    total.usd += usd;
  };
  return { total, onCost };
}

describe("Sarvam's part", () => {
  it("counts the sound sent on each connection, by the started second", async () => {
    const perSecond = 0.49 / 60;
    for (const languageCode of ["te-IN", "auto"]) {
      const sockets: FakeStt[] = [];
      const { total, onCost } = counter();
      const stream = createSarvamSttProvider({ apiKey: "k", reconnectDelayMs: 1, createWebSocket: (u, p) => { const s = new FakeStt(u, p); sockets.push(s); return s; } })
        .openStream({ direction: "stylist", languageCode, onEvent() {}, onCost });
      await sleep(0);
      for (let i = 0; i < 25; i++) stream.sendAudio(Buffer.alloc(3200, 20)); // 2.5 s
      near(total.inr, 3 * perSecond);
      sockets[0]!.message({ event: "transcript.final", utterance_idx: 0, text: "one" }); // nothing left to send again
      sockets[0]!.close(1006);
      await sleep(15);
      stream.sendAudio(Buffer.alloc(3200, 20));
      near(total.inr, 4 * perSecond);
      stream.close();
    }
  });

  it("ends on the seconds that Sarvam says it charges for, also after the call", async () => {
    const sockets: FakeStt[] = [];
    const { total, onCost } = counter();
    const stream = createSarvamSttProvider({ apiKey: "k", deafMs: 60_000, createWebSocket: (u, p) => { const s = new FakeStt(u, p); sockets.push(s); return s; } })
      .openStream({ direction: "stylist", languageCode: "te-IN", onEvent() {}, onCost });
    await sleep(0);
    for (let i = 0; i < 52; i++) stream.sendAudio(Buffer.alloc(3200, 20)); // 5.2 s, so 6 are counted
    stream.close();
    assert.equal(sockets[0]!.readyState, 1, "waits for the bill");
    sockets[0]!.message({ event: "session.end", request_id: "r", audio_duration_s: 4.6 });
    near(total.inr, 5 * (0.49 / 60));
    assert.equal(sockets[0]!.readyState, 3);
  });

  it("goes by the plan and by the voice model", () => {
    near(spokenText("x".repeat(1000), "bulbul:v4-flash")!.inr!, 2);
    near(spokenText("x".repeat(1000), "bulbul:v3")!.inr!, 3);
    assert.equal(spokenText("x", "bulbul:v9"), undefined, "no price is made up");
    process.env.SARVAM_PLAN = "growth";
    try {
      near(heardSeconds(60).inr!, 0.41);
      near(translatedText("x".repeat(1000)).inr!, 1.5);
      near(spokenText("x".repeat(1000), "bulbul:v4-flash")!.inr!, 1.7);
    } finally {
      delete process.env.SARVAM_PLAN;
    }
  });

  it("counts the words translated and spoken, and nothing for a request that is refused", async () => {
    const fake = fakeSarvam({ "This is silk.": "यह सिल्क है।" });
    try {
      const { total, onCost } = counter();
      const { primary, fallback } = sarvamTranslators("k");
      const translator = createTranslator({ primary, fallback });
      const line = { direction: "stylist", src: "en", dst: "hi", speakerGender: "female", listenerGender: "female", text: "This is silk.", context: [] as Turn[], onCost } as const;

      await translator.translate(line);
      near(total.inr, (100 * 10 + 20 * 25) / 1e6); // the fake says 100 tokens in, 20 out

      total.inr = 0;
      fake.state.chatDown = true;
      await translator.translate(line);
      near(total.inr, (13 / 1000) * 2); // 13 characters through the plain translator

      total.inr = 0;
      const tts = createSarvamTtsProvider({ apiKey: "k" });
      const say = async () => { for await (const _ of tts.synthesize({ text: "यह सिल्क है।", languageCode: "hi-IN", voice: "ritu", pace: 1, onCost })); };
      await say();
      near(total.inr, ([..."यह सिल्क है।"].length / 1000) * 2); // Bulbul v4 Flash
      fake.state.refused["/text-to-speech/stream"] = 402;
      const before = total.inr;
      await assert.rejects(say());
      assert.equal(total.inr, before);
    } finally {
      fake.restore();
    }
  });

  it("takes cached tokens at their own price", () => {
    near(chatReplyCost({ prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 600 } }).inr!, (400 * 10 + 600 * 0.25 + 100 * 25) / 1e6);
    assert.equal(chatReplyCost(undefined).inr, 0);
  });
});

describe("Gemini's part", () => {
  const usage = {
    promptTokenCount: 564, responseTokenCount: 36, thoughtsTokenCount: 52,
    promptTokensDetails: [{ modality: "TEXT", tokenCount: 317 }, { modality: "AUDIO", tokenCount: 222 }],
    responseTokensDetails: [{ modality: "AUDIO", tokenCount: 36 }],
  };
  const answer = (317 * 0.75 + 222 * 3 + 36 * 12 + 52 * 4.5) / 1e6;

  it("prices each kind of token, and cached ones at their own price", () => {
    near(liveAnswerCost("gemini-3.8-live", usage)!.usd!, answer);
    const cached = { ...usage, cacheTokensDetails: [{ modality: "AUDIO", tokenCount: 200 }] };
    near(liveAnswerCost("gemini-live-1", cached)!.usd!, answer - (200 * (3 - 0.15)) / 1e6);
    assert.equal(liveAnswerCost("some-new-model", usage), undefined, "no price is made up");
    near(liveAnswerCost("gemini-3.8-live", usage, 90)!.usd!, answer + (30 * 4.5) / 1e6); // 90 letters of transcripts
    const listed = { ...usage, responseTokensDetails: [...usage.responseTokensDetails, { modality: "TEXT", tokenCount: 25 }] };
    near(liveAnswerCost("gemini-3.8-live", listed, 90)!.usd!, answer + (25 * 4.5) / 1e6); // Google counted them
  });

  async function open(model: string) {
    const server = new WebSocketServer({ port: 0 });
    await once(server, "listening");
    const { total, onCost } = counter();
    let ws!: WebSocket;
    const ready = new Promise<void>((resolve) => server.on("connection", (socket) => {
      ws = socket;
      socket.once("message", () => { socket.send(JSON.stringify({ setupComplete: {} })); resolve(); });
    }));
    const { port } = server.address() as { port: number };
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: `ws://127.0.0.1:${port}`, model })
      .open({ source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent() {}, onCost });
    await ready;
    await sleep(20);
    return { total, stream, say: (m: object) => ws.send(JSON.stringify(m)), close: () => { stream.close(); server.close(); } };
  }

  it("counts an answer once, whether its use is told before, with or after its end", async () => {
    const g = await open("gemini-3.8-live");
    g.say({ usageMetadata: { ...usage, responseTokensDetails: [{ modality: "AUDIO", tokenCount: 10 }] } }); // half-way
    g.say({ usageMetadata: usage, serverContent: { turnComplete: true } });
    await sleep(20);
    near(g.total.usd, answer);
    g.say({ serverContent: { turnComplete: true } });
    g.say({ usageMetadata: usage });
    await sleep(20);
    near(g.total.usd, 2 * answer);
    g.say({ usageMetadata: usage });
    await sleep(20);
    g.close(); // cut off in the middle of an answer
    near(g.total.usd, 3 * answer);
  });

  it("counts the translate model by the seconds heard and spoken", async () => {
    const g = await open("gemini-4-live-translate");
    for (let i = 0; i < 20; i++) g.stream.sendAudio(Buffer.alloc(3200, 20)); // 2 s
    g.say({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(72_000, 1).toString("base64") } }] } } }); // 1.5 s
    g.say({ usageMetadata: usage, serverContent: { turnComplete: true } }); // not counted a second time
    await sleep(30);
    near(g.total.usd, (2 * 25 * 3.5 + 1.5 * 25 * 21) / 1e6);
    g.close();
  });
});

it("a call's cost goes on through a change of language, and another call starts at nothing", async (t) => {
  const metricsDir = mkdtempSync(join(tmpdir(), "late-cost-"));
  t.after(() => rmSync(metricsDir, { recursive: true, force: true }));
  const events: ServerEvent[] = [];
  const charge: OnCost[] = [];
  const session = new CallSession({
    store: loadStoreConfig("config/store.example.json"),
    mockMode: true, metricsDir,
    stt: { openStream({ onCost }) { charge.push(onCost!); return { sendAudio() {}, flush() {}, close() {} }; } },
    tts: { async *synthesize({ onCost }) { onCost!({ inr: 2 }); yield { pcm16: Buffer.alloc(2), sampleRate: 24000, isFinal: true }; } },
    translator: {
      async translate({ text, onCost }) {
        onCost!({ inr: 1 });
        return { sourceText: text, translatedText: text, displayText: text, numbers: [], flags: [], durationMs: 0, fallbackUsed: false };
      },
    },
    emit: (e) => events.push(e),
  });
  const cost = () => events.findLast((e) => e.type === "cost");
  const callId = () => { const s = events.findLast((e) => e.type === "state"); return s?.type === "state" ? s.callId! : ""; };
  await session.handleMessage({ type: "call.start" });
  charge[0]!({ usd: 0.5 });
  await session.handleMessage({ type: "demo.inject", direction: "stylist", text: "This is silk." });
  assert.deepEqual(cost(), { type: "cost", inr: 3, usd: 0.5 });
  const first = callId();
  await session.handleMessage({ type: "call.end" });
  const summary = events.findLast((e) => e.type === "call.summary");
  assert.ok(summary?.type === "call.summary");
  assert.deepEqual([summary.metrics.costInr, summary.metrics.costUsd], [3, 0.5]);

  charge[0]!({ inr: 1 }); // told late, by a connection of the first call
  await session.handleMessage({ type: "call.start", parentCallId: first });
  charge.at(-1)!({ inr: 10 });
  assert.deepEqual(cost(), { type: "cost", inr: 14, usd: 0.5 });

  await session.handleMessage({ type: "call.start" });
  charge.at(-1)!({ inr: 5 });
  assert.deepEqual(cost(), { type: "cost", inr: 5, usd: 0 });
  charge[0]!({ usd: -0.25 });
  await session.dispose();
  const rows = readFileSync(join(metricsDir, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const corrections = rows.filter(r => r.adjustment);
  assert.deepEqual(corrections.map(r => [r.callId, r.inr, r.usd]), [[first, 1, undefined], [first, undefined, -0.25]]);
  assert.equal(new Set(corrections.map(r => r.id)).size, 2);
});
