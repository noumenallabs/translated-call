// Sarvam as the owner's choice: the real server and its own vendors, with a stand-in for api.sarvam.ai.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import WebSocket from "ws";
import { linesFor, runCheck } from "../scripts/sarvam-check.ts";
import { loadConfig } from "../src/config.ts";
import { chatReply } from "../src/candidates/sarvam.ts";
import { createGatewayServer, EXTENSION_ORIGIN, type GatewayServerHandle } from "../src/server.ts";
import type { ClientMessage, ServerEvent } from "../src/session.ts";
import { CUSTOMER_LANGS, DEFAULT_VOICES, DEMO_LINES, LANGS, OWNER_LANGS, SARVAM_CODE, sttCode, type CustomerLang, type OwnerLang } from "../src/languages.ts";
import { GEMINI_LIVE_MODELS } from "../src/vendors/gemini-live.ts";
import { createSarvamSttProvider } from "../src/vendors/sarvam-stt.ts";
import { createSarvamTtsProvider } from "../src/vendors/sarvam-tts.ts";
import type { SttEvent } from "../src/vendors/types.ts";
import { fakeSarvam, FakeStt } from "./fake-sarvam.ts";

const PRICE = "The price is ₹18,500.";
const PRICE_HI = "इसकी कीमत ₹18,500 है।";
const TRANSLATIONS = {
  [PRICE]: PRICE_HI,
  [PRICE_HI]: PRICE,
  "Do you like this blue one with the border?": "क्या आपको बॉर्डर वाली यह नीली पसंद है?",
  "क्या आपको बॉर्डर वाली यह नीली पसंद है?": "Do you like this blue one with the border?",
};

let server: GatewayServerHandle | undefined;
let fake: ReturnType<typeof fakeSarvam> | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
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

async function call(
  env: Record<string, string>,
  model: string,
  { customer = "hi", owner = "en" }: { customer?: CustomerLang; owner?: OwnerLang } = {},
  translations = TRANSLATIONS as Record<string, string>,
) {
  fake = fakeSarvam(translations);
  server = createGatewayServer({ config: loadConfig({ PORT: "0", METRICS_DIR: "", ...env }) });
  const { port } = await server.start();
  const events: ServerEvent[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: EXTENSION_ORIGIN } });
  ws.on("message", (data) => events.push(JSON.parse(data.toString())));
  await new Promise((resolve) => ws.once("open", resolve));
  const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
  send({ type: "call.start", pair: { shopper: customer, stylist: owner }, model });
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
    const owner = await until(() => fake!.stream("auto"), "the owner's speech stream");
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

  it("with subtitles on, translates what was said to the customer back for the owner", async () => {
    const c = await call({ SARVAM_API_KEY: "k" }, "sarvam");
    const owner = await until(() => fake!.stream("auto"), "the owner's speech stream");
    const backs = () => c.events.flatMap((e) => (e.type === "turn.back" ? [e] : []));
    owner.hear(PRICE);
    await until(() => c.spoken("shopper").some((e) => e.type === "tts.audio" && e.isFinal), "a voice for the customer");
    assert.equal(fake!.requests.length, 2, "off unless asked for: one translation and one voice");

    c.send({ type: "call.captions", on: true });
    owner.hear(PRICE);
    const back = await until(() => backs()[0], "the line translated back");
    assert.equal(back.text, PRICE);
    assert.equal(back.turnId, c.turns()[1]!.turnId);

    // The customer's lines are already in the owner's language.
    (await until(() => fake!.stream("hi-IN"), "stream")).hear(PRICE_HI);
    await until(() => c.spoken("stylist").some((e) => e.type === "tts.audio" && e.isFinal), "a voice for the owner");
    assert.equal(backs().length, 1);
  });

  it("uses Mayura when the chat model is down", async () => {
    const c = await call({ SARVAM_API_KEY: "k" }, "sarvam");
    fake!.state.chatDown = true;
    (await until(() => fake!.stream("auto"), "stream")).hear(PRICE);
    await until(() => c.turns()[0], "the line");
    assert.equal(c.turns()[0]!.translatedText, PRICE_HI);
    const mayura = fake!.requests.find((r) => r.path === "/translate")!.body;
    assert.deepEqual([mayura.model, mayura.mode, mayura.source_language_code, mayura.target_language_code], ["mayura:v1", "classic-colloquial", "en-IN", "hi-IN"]);
  });

  for (const [status, code] of [[402, "no_credit"], [403, "bad_key"]] as const) {
    for (const path of ["/translation", "/text-to-speech/stream"]) {
      it(`says ${code} when ${path.slice(1)} answers ${status}`, async () => {
        const c = await call({ SARVAM_API_KEY: "k" }, "sarvam");
        const paths = path === "/translation" ? ["/v2/chat/completions", "/translate"] : [path];
        for (const p of paths) fake!.state.refused[p] = status;
        (await until(() => fake!.stream("auto"), "stream")).hear(PRICE);
        await until(() => c.notices().includes(code), "the notice");
        assert.equal(c.spoken("shopper").length, 0);
      });
    }
  }

  it("does not blame the key when only the chat model refuses it", async () => {
    const c = await call({ SARVAM_API_KEY: "k" }, "sarvam");
    fake!.state.refused["/v2/chat/completions"] = 403;
    fake!.state.chatDown = false;
    (await until(() => fake!.stream("auto"), "stream")).hear("Something the stand-in cannot translate.");
    await until(() => c.notices().includes("translation_failed"), "the failure");
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!c.notices().includes("bad_key"));
  });

  it("translates from the language the owner is heard speaking, not the one set", async () => {
    const c = await call({ SARVAM_API_KEY: "k" }, "sarvam", {}, { "ధర ఎంత": "कीमत कितनी है?" });
    (await until(() => fake!.stream("auto"), "stream")).hear("ధర ఎంత?", "te-IN");
    await until(() => c.turns()[0], "the line");
    assert.match(fake!.requests[0]!.body.messages[0].content, /from Telugu into Hindi/);
    assert.equal(c.turns()[0]!.srcLang, "te");
  });

  it("says a line in the customer's own language as it was heard", async () => {
    const c = await call({ SARVAM_API_KEY: "k" }, "sarvam");
    (await until(() => fake!.stream("auto"), "stream")).hear(PRICE_HI, "hi-IN");
    await until(() => c.spoken("shopper").some((e) => e.type === "tts.audio" && e.isFinal), "a voice");
    assert.equal(c.turns()[0]!.translatedText, PRICE_HI);
    assert.deepEqual(fake!.requests.map((r) => r.path), ["/text-to-speech/stream"]);
  });

  it("drops a translation that comes back through the other side's microphone", async () => {
    const c = await call({ SARVAM_API_KEY: "k" }, "sarvam");
    const owner = await until(() => fake!.stream("auto"), "owner");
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

describe("Sarvam in every language the app offers", () => {
  // Each side's price line, answered with the other side's own line, so numbers pass through in every script.
  const lines = Object.fromEntries(LANGS.map((l) => [l, DEMO_LINES[l].price]));

  for (const owner of OWNER_LANGS) {
    for (const customer of CUSTOMER_LANGS) {
      it(`${owner} and ${customer}, both ways`, async () => {
        // A different price, or repeating the line just played to them would rightly count as its echo.
        const reply = (line: string) => line.replace("18,500", "2,300");
        const c = await call({ SARVAM_API_KEY: "k" }, "sarvam", { customer, owner }, {
          [lines[owner]!]: lines[customer]!,
          [reply(lines[customer]!)]: reply(lines[owner]!),
        });
        const mine = await until(() => fake!.stream(owner === "te" ? "te-IN" : "auto"), "the owner's stream");
        const theirs = await until(() => fake!.stream(sttCode(customer)), "the customer's stream");
        mine.hear(lines[owner]!);
        await until(() => c.spoken("shopper").some((e) => e.type === "tts.audio" && e.isFinal), "a voice for the customer");
        theirs.hear(reply(lines[customer]!));
        await until(() => c.spoken("stylist").some((e) => e.type === "tts.audio" && e.isFinal), "a voice for the owner");

        assert.deepEqual(c.turns().map((t) => [t.translatedText, t.flags]), [[lines[customer], []], [reply(lines[owner]!), []]]);
        const voices = fake!.requests.filter((r) => r.path === "/text-to-speech/stream").map((r) => [r.body.language_code, r.body.speaker]);
        assert.deepEqual(voices, [
          [SARVAM_CODE[customer], DEFAULT_VOICES[customer].female],
          [SARVAM_CODE[owner], DEFAULT_VOICES[owner].female],
        ]);
      });
    }
  }
});

describe("The real-service check", () => {
  it("reports both ways of a pair, the price and the voices, run against the stand-in", async () => {
    const owner = linesFor("en", "owner");
    const customer = linesFor("hi", "customer");
    const asSaid = (line: string) => line.replace("2,300", "18,500");
    const asHeard = (line: string) => line.replace("18,500", "2,300");
    fake = fakeSarvam(Object.fromEntries([0, 1].flatMap((i) => [
      [owner[i]!, asSaid(customer[i]!)],
      [customer[i]!, asHeard(owner[i]!)],
    ])));
    const waiting: Record<string, string[]> = { auto: [...owner], "hi-IN": [...customer] };
    fake.state.hears = (language) => waiting[language]!.shift();
    const outDir = mkdtempSync(join(tmpdir(), "sarvam-check-"));
    const { lines, report } = await runCheck({
      apiKey: "k", owners: ["en"], customers: ["hi"], outDir, speed: 4, trailingSilenceMs: 200, timeoutMs: 3000, settleMs: 100,
    });
    assert.deepEqual(lines.map((l) => [l.speaker, l.result, l.said]), [
      ["owner", "ok", customer[0]!.replace("2,300", "18,500")],
      ["owner", "ok", customer[1]],
      ["customer", "ok", owner[0]!.replace("18,500", "2,300")],
      ["customer", "ok", owner[1]],
    ]);
    assert.ok(lines.every((l) => l.delayMs !== null));
    assert.match(report, /4 of 4 lines ok/);
    assert.match(report, /4 received audio.*p95 was \d+ ms/);
    assert.equal(readdirSync(outDir).filter((f) => f.endsWith(".wav")).length, 4);
    rmSync(outDir, { recursive: true });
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

describe("The quiet that is not sent to Sarvam", () => {
  /** 40 ms of sound at one level, as the extension sends it. */
  const frame = (level: number) => Buffer.from(new Int16Array(640).fill(level).buffer);
  const NOISE = 80;
  const SOFT_SPEECH = 300;

  async function open() {
    const sockets: FakeStt[] = [];
    const levels: number[] = [];
    class Recording extends FakeStt {
      override send(data: string): void {
        const m = JSON.parse(data);
        if (m.event !== "audio_input") return;
        const pcm = Buffer.from(m.audio, "base64");
        for (let i = 0; i < pcm.length; i += 1280) levels.push(pcm.readInt16LE(i));
      }
    }
    const stream = createSarvamSttProvider({
      apiKey: "k",
      createWebSocket: (url, protocols) => (sockets.push(new Recording(url, protocols)), sockets.at(-1)!),
    }).openStream({ direction: "stylist", languageCode: "en-IN", onEvent: () => {} });
    await new Promise((r) => setTimeout(r, 5));
    const send = (level: number, frames: number) => {
      for (let i = 0; i < frames; i++) stream.sendAudio(frame(level));
    };
    /** The levels of what reached the service, one per 40 ms. */
    return { stream, send, got: () => levels };
  }
  const times = (level: number, n: number) => new Array(n).fill(level);

  it("stops after 1.1 s of a quiet room, and sends the last half second before sound that comes back", async () => {
    const { stream, send, got } = await open();
    send(NOISE, 250);
    assert.equal(got().length * 40, 1120, "1.1 s, to the next whole frame");
    send(SOFT_SPEECH, 10);
    const sent = [...got()];
    assert.ok(sent.length * 40 <= 1120 + 500 + 400);
    assert.deepEqual(sent.slice(-22), [...times(NOISE, 12), ...times(SOFT_SPEECH, 10)]);
    stream.close();
  });

  it("sends speech and its short pauses whole", async () => {
    const { stream, send, got } = await open();
    for (let i = 0; i < 5; i++) {
      send(SOFT_SPEECH, 20);
      send(NOISE, 25);
    }
    assert.equal(got().length, 225);
    stream.close();
  });

  it("keeps nothing from before a muted microphone", async () => {
    const { stream, send, got } = await open();
    send(NOISE, 100);
    send(0, 100);
    const before = got().length;
    send(SOFT_SPEECH, 1);
    assert.equal(got().length, before + 1);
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


it("rejects an empty Sarvam translation", () => {
  assert.throws(() => chatReply("   ", "hello", "hi"), /empty translation/);
});

it("rejects empty and truncated Sarvam PCM streams", async () => {
  for (const bytes of [[], [1]]) {
    const tts = createSarvamTtsProvider({
      apiKey: "k",
      fetchImpl: (async () => new Response(new Uint8Array(bytes))) as typeof fetch,
    });
    await assert.rejects(async () => {
      for await (const _chunk of tts.synthesize({ text: "hello", languageCode: "hi-IN", voice: "v", pace: 1 })) {}
    }, /invalid PCM/);
  }
});
