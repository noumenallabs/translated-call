// Sarvam as the owner's choice: the real server and its own vendors, with a stand-in for api.sarvam.ai.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import WebSocket from "ws";
import { loadConfig } from "../src/config.ts";
import { createGatewayServer, EXTENSION_ORIGIN, type GatewayServerHandle } from "../src/server.ts";
import type { ClientMessage, ServerEvent } from "../src/session.ts";
import { GEMINI_LIVE_MODELS } from "../src/vendors/gemini-live.ts";
import { createSarvamSttProvider } from "../src/vendors/sarvam-stt.ts";
import { createSarvamTtsProvider } from "../src/vendors/sarvam-tts.ts";
import type { SttEvent } from "../src/vendors/types.ts";
import { fakeSarvam, FakeStt } from "./fake-sarvam.ts";

const PRICE = "The price is ₹18,500.";
const PRICE_HI = "इसकी कीमत ₹18,500 है।";
const TRANSLATIONS = {
  "The price is #.": "इसकी कीमत # है।",
  "इसकी कीमत # है।": "The price is #.",
  "Do you like this blue one with the border?": "क्या आपको बॉर्डर वाली यह नीली पसंद है?",
  "क्या आपको बॉर्डर वाली यह नीली पसंद है?": "Do you like this blue one with the border?",
};

let server: GatewayServerHandle | undefined;
let fake: ReturnType<typeof fakeSarvam> | undefined;
afterEach(async () => {
  await server?.close();
  fake?.restore();
});

async function until<T>(get: () => T | undefined | false, label: string): Promise<T> {
  for (const start = Date.now(); Date.now() - start < 3000; ) {
    const value = get();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function call(env: Record<string, string>, model: string) {
  fake = fakeSarvam(TRANSLATIONS);
  process.env.SARVAM_API_KEY = env.SARVAM_API_KEY ?? ""; // the translation calls read it from here, as with .env
  server = createGatewayServer({ config: loadConfig({ PORT: "0", METRICS_DIR: "", ...env }) });
  const { port } = await server.start();
  const events: ServerEvent[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: EXTENSION_ORIGIN } });
  ws.on("message", (data) => events.push(JSON.parse(data.toString())));
  await new Promise((resolve) => ws.once("open", resolve));
  const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
  send({ type: "call.start", pair: { shopper: "hi", stylist: "en" }, model });
  send({ type: "call.greeting_done" });
  const ready = await until(() => events.find((e) => e.type === "session.ready"), "session.ready");
  const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.code] : []));
  const spoken = (to: string) => events.filter((e) => e.type === "tts.audio" && e.direction === to);
  const turns = () => events.flatMap((e) => (e.type === "turn.final" ? [e] : []));
  return { events, send, ready, notices, spoken, turns };
}

describe("Sarvam as the chosen model", () => {
  it("translates both ways with Sarvam only, even with a Gemini key set", async () => {
    const c = await call({ SARVAM_API_KEY: "sarvam-key", GEMINI_API_KEY: "gemini-key" }, "sarvam");
    assert.ok(c.ready.type === "session.ready" && !c.ready.noKey && !c.ready.unavailable);
    const owner = await until(() => fake!.stream("en-IN"), "the owner's speech stream");
    const customer = await until(() => fake!.stream("hi-IN"), "the customer's speech stream");
    assert.deepEqual(owner.protocols, ["api-subscription-key.sarvam-key"]);

    c.send({ type: "audio.chunk", direction: "stylist", seq: 1, sampleRate: 16000, pcmBase64: Buffer.alloc(1280, 9).toString("base64") });
    await until(() => owner.audioBytes === 1280, "the owner's audio at Sarvam");
    owner.hear(PRICE);
    await until(() => c.spoken("shopper").some((e) => e.type === "tts.audio" && e.isFinal), "a voice for the customer");
    customer.hear(PRICE_HI);
    await until(() => c.spoken("stylist").some((e) => e.type === "tts.audio" && e.isFinal), "a voice for the owner");

    assert.deepEqual(c.turns().map((t) => t.translatedText), [PRICE_HI, PRICE]);
    assert.deepEqual(fake!.requests.map((r) => r.path), ["/v2/chat/completions", "/text-to-speech/stream", "/v2/chat/completions", "/text-to-speech/stream"]);
    assert.ok(fake!.requests.every((r) => r.key === "sarvam-key"));
    const [chat, tts] = fake!.requests;
    assert.equal(chat!.body.model, "sarvam-105b-conversations");
    assert.equal(tts!.body.language_code, "hi-IN");
    assert.equal(tts!.body.speaker, "aparna_hi_customer");
  });

  it("uses Mayura when the chat model is down", async () => {
    const c = await call({ SARVAM_API_KEY: "k" }, "sarvam");
    fake!.state.chatDown = true;
    (await until(() => fake!.stream("en-IN"), "stream")).hear(PRICE);
    await until(() => c.turns()[0], "the line");
    assert.equal(c.turns()[0]!.translatedText, PRICE_HI);
    const mayura = fake!.requests.find((r) => r.path === "/translate")!.body;
    assert.deepEqual([mayura.model, mayura.mode, mayura.source_language_code, mayura.target_language_code], ["mayura:v1", "modern-colloquial", "en-IN", "hi-IN"]);
  });

  it("drops a translation that comes back through the other side's microphone", async () => {
    const c = await call({ SARVAM_API_KEY: "k" }, "sarvam");
    const owner = await until(() => fake!.stream("en-IN"), "owner");
    const customer = await until(() => fake!.stream("hi-IN"), "customer");
    customer.hear("क्या आपको बॉर्डर वाली यह नीली पसंद है?");
    await until(() => c.turns().length === 1, "the line");
    owner.hear("Do you like this blue one with the border"); // the laptop's speaker, heard by its microphone
    await until(() => c.turns().length === 2, "the echo");
    assert.deepEqual(c.turns()[1]!.flags, ["loop_dropped"]);
    assert.equal(c.spoken("shopper").length, 0);
  });

  it("says which models have no key, and refuses Sarvam without one", async () => {
    const c = await call({ GEMINI_API_KEY: "g" }, "sarvam");
    assert.ok(c.ready.type === "session.ready");
    assert.deepEqual(c.ready.noKey, ["sarvam"]);
    await until(() => c.notices().includes("no_key"), "the notice");
    assert.equal(fake!.sockets.length, 0);
    assert.equal(fake!.requests.length, 0);
  });

  it("marks the Gemini models as having no key when only Sarvam's is set", async () => {
    const c = await call({ SARVAM_API_KEY: "k" }, "sarvam");
    assert.ok(c.ready.type === "session.ready");
    assert.deepEqual(c.ready.noKey, [...GEMINI_LIVE_MODELS]);
  });
});

describe("Sarvam speech to text", () => {
  it("does not reconnect while there is no audio, and does when audio comes back", async () => {
    const sockets: FakeStt[] = [];
    const events: SttEvent[] = [];
    const stream = createSarvamSttProvider({
      apiKey: "k",
      reconnectDelayMs: 1,
      createWebSocket: (url, protocols) => (sockets.push(new FakeStt(url, protocols)), sockets.at(-1)!),
    }).openStream({ direction: "stylist", languageCode: "en-IN", onEvent: (e) => events.push(e) });
    await new Promise((r) => setTimeout(r, 5));
    sockets[0]!.message({ event: "error", code: "inactivity_timeout", is_fatal: true, message: "idle" });
    sockets[0]!.close(1008);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets.length, 1);
    assert.deepEqual(events, []);
    stream.sendAudio(Buffer.alloc(640, 1));
    await until(() => sockets[1]?.audioBytes === 640, "the audio on a new connection");
    stream.close();
  });
});

describe("Sarvam text to speech", () => {
  it("holds one level over the pieces of a line and leaves pauses quiet", async () => {
    const tone = (peak: number) => Buffer.from(Int16Array.from({ length: 2400 }, (_, i) => Math.round(peak * Math.sin(i / 5))).buffer);
    const pieces = [tone(4000), tone(50), tone(2000)];
    const tts = createSarvamTtsProvider({
      apiKey: "k",
      fetchImpl: (async () => new Response(new ReadableStream({
        pull(c) {
          const piece = pieces.shift();
          if (piece) c.enqueue(new Uint8Array(piece));
          else c.close();
        },
      }))) as typeof fetch,
    });
    const peaks: number[] = [];
    for await (const chunk of tts.synthesize({ text: "x", languageCode: "hi-IN", voice: "v", pace: 1 })) {
      let peak = 0;
      for (let i = 0; i < chunk.pcm16.length; i += 2) peak = Math.max(peak, Math.abs(chunk.pcm16.readInt16LE(i)));
      peaks.push(peak);
    }
    const [loud, pause, soft] = peaks as [number, number, number];
    assert.ok(loud > 4000, "raised");
    assert.ok(Math.abs(pause / 50 - loud / 4000) < 0.05, "the pause is raised no more than the voice");
    assert.ok(Math.abs(soft / loud - 0.5) < 0.01, "a softer piece stays softer");
  });
});
