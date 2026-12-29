// A call with things going wrong: the real server and vendors, with scripted faults in the stand-in for api.sarvam.ai.
// Each case says how many requests each service may get, and what the two sides hear.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import WebSocket from "ws";
import { costsReport } from "../scripts/costs.ts";
import { timingsReport } from "../scripts/timings.ts";
import { loadConfig } from "../src/config.ts";
import { createGatewayServer, EXTENSION_ORIGIN, type GatewayServerHandle } from "../src/server.ts";
import type { ClientMessage, ServerEvent } from "../src/session.ts";
import { fakeSarvam, type FakeStt } from "./fake-sarvam.ts";

const LINE = "Do you like this blue one?";
const LINE_HI = "क्या आपको यह नीली पसंद है?";
const CHAT = "/v2/chat/completions";
const BACKUP = "/translate";
const VOICE = "/text-to-speech/stream";

let server: GatewayServerHandle | undefined;
let fake: ReturnType<typeof fakeSarvam> | undefined;
let dir = "";
afterEach(async () => {
  await server?.close();
  server = undefined;
  fake?.restore();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(get: () => T | undefined | false, label: string): Promise<T> {
  for (const start = Date.now(); Date.now() - start < 5000; await sleep(10)) {
    const value = get();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function call() {
  dir = mkdtempSync(join(tmpdir(), "scenario-"));
  fake = fakeSarvam({ [LINE]: LINE_HI, [LINE_HI]: LINE });
  server = createGatewayServer({ config: loadConfig({ PORT: "0", METRICS_DIR: dir, SARVAM_API_KEY: "k" }) });
  const { port } = await server.start();
  const events: ServerEvent[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: EXTENSION_ORIGIN } });
  ws.on("message", (data) => events.push(JSON.parse(data.toString())));
  await new Promise((resolve) => ws.once("open", resolve));
  const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
  send({ type: "call.start", pair: { shopper: "hi", stylist: "en" }, model: "sarvam" });
  send({ type: "call.greeting_done" });
  const owner = (): Promise<FakeStt> => until(() => fake!.stream("auto"), "the owner's speech stream");
  await owner();
  return {
    events,
    send,
    syncSettings: async () => {
      const ts = events.length;
      send({ type: "ping", ts });
      await until(() => events.some(e => e.type === "pong" && e.ts === ts), "settings applied");
    },
    owner,
    requests: (path: string) => fake!.requests.filter((r) => r.path === path).length,
    /** Pieces of voice the customer got. */
    voice: () => events.filter((e) => e.type === "tts.audio" && e.direction === "shopper"),
    /** The request records so far, once there are `count` of them. */
    records: (count: number) =>
      until(() => {
        try {
          const lines = readFileSync(join(dir, "requests.jsonl"), "utf8").split("\n").filter(Boolean);
          return lines.length >= count && lines.map((line) => JSON.parse(line));
        } catch {
          return false;
        }
      }, `${count} request records`),
    voiced: () => until(() => events.some((e) => e.type === "tts.audio" && e.direction === "shopper" && e.isFinal), "the whole voice"),
    notice: (code: string) => until(() => events.some((e) => e.type === "notice" && e.code === code), code),
  };
}

describe("a call with faults", () => {
  it("a slow translator: the backup answers and the slow request is cancelled", async () => {
    const c = await call();
    fake!.state.faults[CHAT] = [{ delayMs: 3000 }];
    (await c.owner()).hear(LINE);
    await c.voiced();
    assert.deepEqual([c.requests(CHAT), c.requests(BACKUP), c.requests(VOICE)], [1, 1, 1]);
    assert.deepEqual(fake!.state.cancelled, [CHAT]);
  });

  it("both translators down: nothing is spoken and the owner is told", async () => {
    const c = await call();
    fake!.state.faults[CHAT] = [{ status: 500 }];
    fake!.state.faults[BACKUP] = [{ status: 500 }];
    (await c.owner()).hear(LINE);
    await c.notice("translation_failed");
    assert.deepEqual([c.requests(CHAT), c.requests(BACKUP), c.requests(VOICE)], [1, 1, 0]);
    assert.equal(c.voice().length, 0);
  });

  it("a voice refused as too fast is asked for once more", async () => {
    const c = await call();
    fake!.state.faults[VOICE] = [{ status: 429 }];
    (await c.owner()).hear(LINE);
    await c.voiced();
    assert.equal(c.requests(VOICE), 2);
  });

  it("a voice that breaks off is not started again", async () => {
    const c = await call();
    fake!.state.faults[VOICE] = [{ cut: true }];
    (await c.owner()).hear(LINE);
    await c.notice("voice_failed");
    assert.equal(c.requests(VOICE), 1);
  });

  it("1,000 copies of one final trigger one synthesis", async () => {
    const c = await call();
    const stream = await c.owner();
    const final = { event: "transcript.final", utterance_idx: 0, text: LINE };
    for (let i = 0; i < 1000; i++) stream.message(final);
    await c.voiced();
    await sleep(100);
    assert.equal(c.requests(VOICE), 1);
  });

  it("stopping the voice during a translation leaves nothing to play", async () => {
    const c = await call();
    fake!.state.faults[CHAT] = [{ delayMs: 500 }];
    (await c.owner()).hear(LINE);
    await until(() => c.requests(CHAT) === 1, "the translation request");
    c.send({ type: "call.stop_voice" });
    await sleep(700);
    assert.deepEqual([c.requests(VOICE), c.voice().length], [0, 0]);
    assert.deepEqual(fake!.state.cancelled, [CHAT]);
  });

  it("a lost speech connection is opened again and the next line is spoken", async () => {
    const c = await call();
    const first = await c.owner();
    first.close(1006);
    await until(() => fake!.stream("auto") !== undefined && fake!.stream("auto") !== first, "a new speech stream");
    (await c.owner()).hear(LINE);
    await c.voiced();
    assert.equal(c.requests(VOICE), 1);
  });

  it("a translator that keeps failing is left alone, and the lines still go through", async () => {
    const c = await call();
    fake!.state.faults[CHAT] = [{ status: 503 }, { status: 503 }, { status: 503 }];
    const stream = await c.owner();
    for (let line = 1; line <= 5; line++) {
      stream.hear(LINE);
      await until(() => c.requests(VOICE) === line, `line ${line}`);
    }
    assert.deepEqual([c.requests(CHAT), c.requests(BACKUP)], [3, 5]);
  });

  it("a paused translator stays paused when the backup fails", async () => {
    const c = await call();
    fake!.state.faults[CHAT] = [{ status: 429, retryAfter: 60 }];
    const stream = await c.owner();
    stream.hear(LINE);
    await until(() => c.requests(VOICE) === 1, "the first line");
    fake!.state.faults[BACKUP] = [{ status: 500 }];
    stream.hear(LINE);
    await c.notice("translation_failed");
    assert.deepEqual([c.requests(CHAT), c.requests(BACKUP), c.requests(VOICE)], [1, 2, 1]);
  });

  it("a voice refused as too fast waits as long as it is asked to", async () => {
    const c = await call();
    fake!.state.faults[VOICE] = [{ status: 429, retryAfter: 1 }];
    const started = Date.now();
    (await c.owner()).hear(LINE);
    await c.voiced();
    assert.ok(Date.now() - started >= 950, "asked again too soon");
  });

  it("skips long voice cooldowns instead of retrying early or blocking the next turn", async () => {
    const c = await call();
    fake!.state.faults[VOICE] = [{ status: 429, retryAfter: 60 }];
    const stream = await c.owner();
    stream.hear(LINE);
    await c.notice("voice_failed");
    stream.hear(LINE);
    await until(() => c.events.filter(e => e.type === "notice" && e.code === "voice_failed").length === 2, "second missed voice");
    assert.equal(c.requests(VOICE), 1);
    assert.equal((await c.records(3)).filter(r => r.stage === "voice").length, 1);
  });

  it("reports reverse translations separately and stops requesting them when disabled", async () => {
    const c = await call();
    const stream = await c.owner();
    c.send({ type: "call.captions", on: true });
    await c.syncSettings();
    stream.hear(LINE);
    await until(() => c.events.some(e => e.type === "turn.back"), "back translation");
    const first = await c.records(3);
    assert.equal(first.filter(r => r.reverse).length, 1);
    assert.match(costsReport(first.map(r => JSON.stringify(r)).join("\n")), /translate-back sarvam-chat/);
    c.send({ type: "call.captions", on: false });
    await c.syncSettings();
    stream.hear(LINE);
    await until(() => c.requests(VOICE) === 2, "second spoken line");
    assert.equal(c.requests(CHAT), 3);
  });

  it("groups legacy and current subtitle records without changing totals", () => {
    const base = { at: "2026-01-01T00:00:00Z", stage: "translate", outcome: "ok" };
    const records = [
      { ...base, service: "sarvam-chat", inr: 1, usd: 0.1 },
      { ...base, service: "sarvam-chat", reverse: true, inr: 2, usd: 0.2 },
      { ...base, service: "sarvam-chat subtitle", inr: 3, usd: 0.3 },
      { ...base, service: "sarvam-chat subtitle", reverse: true, inr: 4, usd: 0.4 },
    ];
    const report = costsReport(records.map(r => JSON.stringify(r)).join("\n"));
    assert.match(report, /2026-01-01 \(UTC\): ₹10\.00 \+ \$1\.0000 before tax/);
    assert.match(report, /translate-back sarvam-chat\s+3 requests, 0 failed, 0 cancelled, ₹9\.00 \+ \$0\.9000/);
    assert.match(report, /translate sarvam-chat\s+1 requests, 0 failed, 0 cancelled, ₹1\.00 \+ \$0\.1000/);
    assert.doesNotMatch(report, /subtitle/);
  });

  it("records every request with its outcome and cost, and no words", async () => {
    const c = await call();
    fake!.state.faults[CHAT] = [{ delayMs: 3000 }];
    fake!.state.faults[VOICE] = [{ status: 429 }];
    (await c.owner()).hear(LINE);
    await c.voiced();
    c.send({ type: "call.end" });
    const records = await c.records(4);
    const rows = records.filter((r) => r.stage !== "speech").map((r) => `${r.stage} ${r.service} ${r.outcome}`).sort();
    assert.deepEqual(rows, ["translate sarvam-chat cancelled", "translate sarvam-mayura ok", "voice bulbul:v4-flash http_429", "voice bulbul:v4-flash ok"]);
    const voice = records.find((r) => r.stage === "voice" && r.outcome === "ok");
    assert.equal(voice.letters, [...LINE_HI].length);
    assert.ok(voice.inr > 0);
    const text = readFileSync(join(dir, "requests.jsonl"), "utf8");
    assert.ok(!text.includes("blue") && !text.includes("नीली") && !text.includes('"k"'), "words or a key in the records");
    assert.match(costsReport(text), /before tax[\s\S]*voice bulbul:v4-flash\s+2 requests, 1 failed, 0 cancelled/);
  });

  it("tells the translation for the subtitle apart from the one that is spoken", async () => {
    const c = await call();
    c.send({ type: "call.captions", on: true });
    await c.syncSettings();
    (await c.owner()).hear(LINE);
    await c.voiced();
    const records = await c.records(3);
    const services = records.filter((r) => r.stage === "translate").map((r) => r.service).sort();
    assert.deepEqual(services, ["sarvam-chat", "sarvam-chat subtitle"]);
  });

  it("goes on when the records can't be written", async () => {
    const c = await call();
    mkdirSync(join(dir, "requests.jsonl")); // a folder where the file should be
    (await c.owner()).hear(LINE);
    await c.voiced();
  });

  it("records where the wait before the voice went, and no words", async () => {
    const c = await call();
    fake!.state.faults[CHAT] = [{ delayMs: 200 }];
    const stream = await c.owner();
    const frame = (value: number, seq: number) =>
      c.send({ type: "audio.chunk", direction: "stylist", seq, sampleRate: 16000, pcmBase64: Buffer.alloc(1280, value).toString("base64") });
    frame(9, 1); // 2313 as a 16-bit level
    await until(() => stream.audioBytes === 1280, "the sound");
    await sleep(300);
    frame(0, 2);
    stream.hear(LINE);
    await c.voiced();
    c.send({ type: "call.end" });
    const file = join(dir, "metrics.jsonl");
    const jsonl = await until(() => { try { return readFileSync(file, "utf8"); } catch { return false; } }, "the metrics file");
    const turn = jsonl.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((r) => r.type === "turn");
    const { sttFinalMs, holdMs, translateMs, speechToVoiceMs } = turn.timings;
    assert.ok(sttFinalMs >= 280 && sttFinalMs < 2000, `words back ${sttFinalMs}`);
    assert.ok(translateMs >= 190, `translating ${translateMs}`);
    assert.ok(speechToVoiceMs >= sttFinalMs + holdMs + translateMs - 5, `speech to voice ${speechToVoiceMs}`);
    assert.ok(!jsonl.includes("blue") && !jsonl.includes("नीली"), "words in the metrics file");
    assert.match(timingsReport(jsonl), /Owner to customer: 1 lines, 0 failed[\s\S]*speech to voice/);
  });
});

it("cost report reconciles late adjustments once without adding requests", () => {
  const base = { at: "2026-01-01T00:00:00Z", stage: "live", service: "gemini", outcome: "ok" };
  const entries = [
    { ...base, id: "stream", usd: 0.1 },
    { ...base, id: "stream:1", adjustment: true, usd: 0.05 },
    { ...base, id: "stream:1", adjustment: true, usd: 0.05 },
  ];
  const report = costsReport(entries.map((entry) => JSON.stringify(entry)).join("\n"));
  assert.match(report, /1 requests, 0 failed, 0 cancelled/);
  assert.match(report, /\$0\.1500/);
});
