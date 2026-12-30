import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { afterEach, describe, it } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { loadConfig, loadStoreConfig, renderTemplate } from "../src/config.ts";
import { CallSession, type ServerEvent } from "../src/session.ts";
import { createGeminiLiveTranslator, type LiveEvent } from "../src/vendors/gemini-live.ts";
import { createGeminiTtsProvider } from "../src/vendors/gemini-tts.ts";
import { createMockVendors } from "../src/vendors/mock.ts";
import { CUSTOMER_LANGS, greetingFor } from "../src/languages.ts";
import { createTranslator } from "../src/vendors/translator.ts";

const store = loadStoreConfig("config/store.example.json");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const loud = Buffer.alloc(3200, 0x10); // 100 ms
const pause = Buffer.alloc(3200);

async function until(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cond() && Date.now() < deadline) await sleep(10);
  assert.ok(cond(), "timed out");
}

const fakeServers = new Set<WebSocketServer>();

afterEach(async () => {
  const servers = [...fakeServers];
  fakeServers.clear();
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
    for (const ws of server.clients) ws.terminate();
    server.close(() => resolve());
  })));
});

/** Stand-in for Google's Live API endpoint. */
async function fakeGemini({ autoSetup = true, setupAfterFirst = false } = {}) {
  const server = new WebSocketServer({ port: 0 });
  fakeServers.add(server);
  await once(server, "listening");
  const sockets: Array<{ ws: WebSocket; received: any[]; key?: string }> = [];
  server.on("connection", (ws, req) => {
    const entry = { ws, received: [] as any[], key: new URL(req.url!, "http://localhost").searchParams.get("key") ?? undefined };
    sockets.push(entry);
    ws.on("message", (d) => {
      const msg = JSON.parse(d.toString());
      entry.received.push(msg);
      if (msg.setup && (autoSetup || (setupAfterFirst && sockets.indexOf(entry) > 0))) ws.send(JSON.stringify({ setupComplete: {} }));
    });
  });
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  const say = (ws: WebSocket, serverContent: object) => ws.send(JSON.stringify({ serverContent }));
  const audio = (pcm: Buffer) => ({
    modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm.toString("base64") } }] },
  });
  return { server, sockets, url, say, audio, close: () => server.close() };
}

describe("Gemini Live Translate stream", () => {
  it("copies the customer's voice instead of picking one", async () => {
    const g = await fakeGemini();
    const live = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-4-live-translate" });
    const stream = live.open({ source: "hi", target: "en", speaker: "shopper", speakerGender: "female", onEvent: () => {} });
    await until(() => g.sockets[0]?.received.length === 1);
    assert.equal(g.sockets[0]!.received[0].setup.generationConfig.speechConfig, undefined);
    stream.close();
    await g.close();
  });

  it("closes a connection whose setup never finishes, on time-out and when the call ends", async () => {
    const g = await fakeGemini({ autoSetup: false });
    const events: LiveEvent[] = [];
    const options = { apiKey: "k", url: g.url, model: "gemini-4-live-translate" };
    const open = () => ({ source: "en" as const, target: "hi" as const, speaker: "stylist" as const, speakerGender: "female" as const, onEvent: (e: LiveEvent) => events.push(e) });
    const closed = () => g.sockets.filter((s) => s.ws.readyState === s.ws.CLOSED).length;

    const timed = createGeminiLiveTranslator({ ...options, setupTimeoutMs: 200, retryMs: [1] }).open(open());
    timed.sendAudio(loud);
    await until(() => g.sockets.length === 1);
    await until(() => closed() === g.sockets.length);
    assert.ok(g.sockets.length >= 1, "a connection was opened");
    timed.close();

    const before = g.sockets.length;
    const ended = createGeminiLiveTranslator(options).open(open());
    ended.sendAudio(loud);
    await until(() => g.sockets[before]?.received.length === 1);
    ended.close();
    await until(() => closed() === g.sockets.length);
  });

  it("sends setup, buffers early audio, and groups output into lines", async () => {
    const g = await fakeGemini();
    const events: LiveEvent[] = [];
    const live = createGeminiLiveTranslator({ apiKey: "k", url: g.url, turnGapMs: 40, model: "gemini-4-live-translate" });
    const stream = live.open({ source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e) });
    stream.sendAudio(loud);

    await until(() => g.sockets[0]?.received.length === 2);
    const [setup, chunk] = g.sockets[0]!.received;
    assert.equal(g.sockets[0]!.key, "k");
    assert.equal(setup.setup.model, "models/gemini-4-live-translate");
    assert.deepEqual(setup.setup.generationConfig.translationConfig, {
      targetLanguageCode: "hi",
      echoTargetLanguage: false,
    });
    assert.equal(setup.setup.sessionResumption, undefined);
    assert.equal(setup.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
    assert.equal(chunk.realtimeInput.audio.mimeType, "audio/pcm;rate=16000");

    const ws = g.sockets[0]!.ws;
    g.say(ws, g.audio(Buffer.alloc(480))); // silence outside a line is ignored
    g.say(ws, { inputTranscription: { text: "Hello " } });
    g.say(ws, { outputTranscription: { text: "नमस्ते" } });
    g.say(ws, g.audio(loud));
    await until(() => events.some((e) => e.type === "turn_end"));
    assert.deepEqual(events.map((e) => e.type), ["audio", "turn_end"]);
    assert.deepEqual(events[1], { type: "turn_end", sourceText: "Hello", translatedText: "नमस्ते" });

    // After goAway the next audio opens a fresh session.
    ws.send(JSON.stringify({ goAway: { timeLeft: "50s" } }));
    await until(() => ws.readyState === ws.CLOSED);
    stream.sendAudio(loud);
    await until(() => g.sockets[1]?.received.length === 2);
    stream.close();
    g.close();
  });

  it("ignores delayed setup and close from a timed-out connection", async () => {
    const g = await fakeGemini({ autoSetup: false, setupAfterFirst: true });
    const events: LiveEvent[] = [];
    const live = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-4-live-translate", setupTimeoutMs: 2000, retryMs: [1] });
    const stream = live.open({ source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e) });
    try {
      stream.sendAudio(loud);
      await until(() => g.sockets[0]?.received.length === 1);
      await sleep(2100);
      stream.sendAudio(loud);
      await until(() => (g.sockets[1]?.received.length ?? 0) >= 1);
      const old = g.sockets[0]!;
      const current = g.sockets[1]!;
      await until(() => current.received.length === 3);
      old.ws.send(JSON.stringify({ setupComplete: {} }));
      await until(() => old.ws.readyState === old.ws.CLOSED);
      assert.equal(old.received.length, 1, "timed-out session must not receive speech");
      stream.sendAudio(loud);
      await until(() => current.received.length === 4);
      assert.equal(g.sockets.length, 2, "stale close must not replace the current session");
      assert.equal(events.some((e) => e.type === "failed"), false);
    } finally {
      stream.close();
      for (const s of g.sockets) s.ws.terminate();
      g.close();
    }
  });

  it("does not send buffered speech when setup finishes after shutdown", async () => {
    const g = await fakeGemini({ autoSetup: false });
    const events: LiveEvent[] = [];
    const live = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-4-live-translate" });
    const stream = live.open({ source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e) });
    try {
      stream.sendAudio(loud);
      await until(() => g.sockets[0]?.received.length === 1);
      stream.close();
      const old = g.sockets[0]!;
      old.ws.send(JSON.stringify({ setupComplete: {} }));
      await until(() => old.ws.readyState === old.ws.CLOSED);
      assert.equal(old.received.length, 1);
      assert.deepEqual(events, []);
    } finally {
      stream.close();
      for (const s of g.sockets) s.ws.terminate();
      g.close();
    }
  });

  it("reports failure when it cannot connect", async () => {
    const events: LiveEvent[] = [];
    const live = createGeminiLiveTranslator({ apiKey: "k", url: "ws://127.0.0.1:1", retryMs: [1] });
    const stream = live.open({ source: "hi", target: "en", speaker: "shopper", speakerGender: "female", onEvent: (e) => events.push(e) });
    // Both the default model and its stand-in have to fail first.
    for (let i = 0; i < 50 && !events.length; i++) {
      stream.sendAudio(loud);
      await sleep(20);
    }
    assert.equal(events[0]!.type, "failed");
    stream.close();
  });

  it("does not claim Odia", () => {
    const live = createGeminiLiveTranslator({ apiKey: "k" });
    assert.equal(live.supports("en", "te"), true);
    assert.equal(live.supports("en", "od"), false);
  });
});

describe("CallSession with a live engine", () => {
  function setup(url: string) {
    const events: ServerEvent[] = [];
    const mock = createMockVendors({ ttsLatencyMs: 0, translatorLatencyMs: 0 });
    const session = new CallSession({
      store,
      mockMode: true,
      stt: mock.stt,
      tts: mock.tts,
      translator: createTranslator({
        primary: mock.primaryTranslator,
        fallback: mock.fallbackTranslator,
        timeoutMs: 2000,
        storeWords: [],
      }),
      live: createGeminiLiveTranslator({ apiKey: "k", url, turnGapMs: 40, retryMs: [1], model: "gemini-3.8-live" }),
      emit: (e) => events.push(e),
    });
    return { session, events };
  }
  const chunk = (direction: "stylist" | "shopper") =>
    ({ type: "audio.chunk", direction, seq: 0, sampleRate: 16000, pcmBase64: loud.toString("base64") }) as const;

  it("sends each side to its own session and holds the customer until the greeting ends", async () => {
    const g = await fakeGemini();
    const { session, events } = setup(g.url);
    await session.handleMessage({ type: "call.start", pair: { stylist: "en", shopper: "hi" } });
    await session.handleMessage(chunk("shopper"));
    await until(() => g.sockets.length === 1);
    await sleep(30);
    assert.equal(g.sockets[0]!.received.length, 1, "no customer audio before the greeting");

    await session.handleMessage({ type: "call.greet" });
    await session.handleMessage({ type: "call.greeting_done" });
    await until(() => g.sockets.length === 2);
    const target = (i: number) => /in everyday spoken (\w+)/.exec(g.sockets[i]!.received[0]?.setup.systemInstruction.parts[0].text ?? "")?.[1];
    await until(() => Boolean(target(1)));
    assert.deepEqual([target(0), target(1)], ["Hindi", "English"]);

    await session.handleMessage(chunk("stylist"));
    await until(() => g.sockets[0]!.received.length === 3); // setup, activityStart, audio
    const ws = g.sockets[0]!.ws;
    g.say(ws, { inputTranscription: { text: "The price is 1500" } });
    g.say(ws, { outputTranscription: { text: "कीमत 500 है" } });
    g.say(ws, g.audio(loud));
    await until(() => events.some((e) => e.type === "turn.final"));

    // A line is played once it is whole, as the model said it.
    await until(() => events.some((e) => e.type === "tts.audio" && e.isFinal && !e.isGreeting));
    const said = events.filter((e) => e.type === "tts.audio" && !e.isGreeting);
    assert.deepEqual(said.map((e) => e.type === "tts.audio" && [e.direction, e.isFinal]), [["shopper", false], ["shopper", true]]);
    assert.ok(!events.some((e) => e.type === "notice" && e.code === "translation_failed"));

    // Pausing closes both Gemini sessions; resuming opens new ones.
    await session.handleMessage({ type: "call.pause", paused: true });
    await until(() => g.sockets.every((x) => x.ws.readyState === x.ws.CLOSED));
    await session.handleMessage({ type: "call.pause", paused: false });
    await until(() => g.sockets.length === 4);
    await session.dispose();
    g.close();
  });

  it("uses the pipeline for Odia and when Gemini is unreachable", async () => {
    const g = await fakeGemini();
    const odia = setup(g.url);
    await odia.session.handleMessage({ type: "call.start", pair: { stylist: "en", shopper: "od" } });
    await sleep(30);
    assert.equal(g.sockets.length, 0);
    await odia.session.dispose();
    g.close();

    const down = setup("ws://127.0.0.1:1");
    await down.session.handleMessage({ type: "call.start" });
    await sleep(50);
    await down.session.handleMessage(chunk("stylist"));
    await until(() => down.events.some((e) => e.type === "notice" && e.code === "live_unavailable"));
    await down.session.dispose();
  });

  it("needs a key when selected", () => {
    const env = { SARVAM_API_KEY: "s", TRANSLATION_ENGINE: "gemini-live" };
    assert.throws(() => loadConfig(env), /GEMINI_API_KEY/);
    assert.equal(loadConfig({ ...env, GEMINI_API_KEY: "g" }).geminiLive?.apiKey, "g");
    assert.equal(loadConfig({ ...env, TRANSLATION_ENGINE: "sarvam" }).geminiLive, undefined);
    // With both keys the popup chooses, per call.
    assert.equal(loadConfig({ SARVAM_API_KEY: "s", GEMINI_API_KEY: "g" }).geminiLive?.apiKey, "g");
    const alone = loadConfig({ GEMINI_API_KEY: "g", TRANSLATION_ENGINE: "" });
    assert.deepEqual([alone.geminiLive?.apiKey, alone.mockMode, alone.sharesWithGoogle], ["g", false, true]);
  });
});

describe("Gemini on its own", () => {
  function setup(url: string) {
    const events: ServerEvent[] = [];
    const absent = (): never => {
      throw new Error("the pipeline must not be used");
    };
    const session = new CallSession({
      store,
      mockMode: false,
      stt: { openStream: absent },
      translator: { translate: absent },
      tts: createMockVendors({ ttsLatencyMs: 0 }).tts,
      live: createGeminiLiveTranslator({ apiKey: "k", url, retryMs: [1], model: "gemini-3.8-live" }),
      pipeline: false,
      sharesWithGoogle: true,
      emit: (e) => events.push(e),
    });
    const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.code] : []));
    return { session, events, notices };
  }

  it("never promises that words are not saved", async () => {
    for (const lang of CUSTOMER_LANGS) {
      assert.notEqual(greetingFor(lang, { sharesWithGoogle: true, promiseNothingKept: false }), greetingFor(lang, { sharesWithGoogle: false, promiseNothingKept: true }), lang);
    }
    const g = await fakeGemini();
    const { session, events } = setup(g.url);
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greet" });
    const spoken = events.find((e) => e.type === "tts.audio");
    assert.equal(spoken?.type === "tts.audio" && spoken.text, renderTemplate(greetingFor("hi", { sharesWithGoogle: true, promiseNothingKept: false }), {}));
    await session.dispose();
    g.close();
  });

  it("refuses Odia before greeting, and says when Gemini is down", async () => {
    const odia = setup("ws://127.0.0.1:1");
    await odia.session.handleMessage({ type: "call.start", pair: { shopper: "od" } });
    await odia.session.handleMessage({ type: "call.greet" });
    assert.ok(odia.notices().includes("language_unavailable"));
    assert.equal(odia.events.some((e) => e.type === "tts.audio"), false);
    await odia.session.dispose();

    const down = setup("ws://127.0.0.1:1");
    await down.session.handleMessage({ type: "call.start" });
    await sleep(50);
    await down.session.handleMessage({
      type: "audio.chunk", direction: "stylist", seq: 0, sampleRate: 16000, pcmBase64: loud.toString("base64"),
    });
    await until(() => down.notices().includes("engine_failed"));
    await down.session.dispose();
  });

  it("gives up on a connection that is accepted and then closed, as with a spent quota", async () => {
    const g = await fakeGemini();
    g.server.on("connection", (ws) => ws.on("message", () => setTimeout(() => ws.close(1011, "quota"), 10)));
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-3.8-live" }).open({
      source: "en", speaker: "stylist", speakerGender: "female",
      target: "hi",
      onEvent: (e) => events.push(e),
    });
    for (let i = 0; i < 50 && !events.length; i++) {
      stream.sendAudio(loud);
      await sleep(20);
    }
    assert.equal(events[0]?.type, "failed");
    stream.close();
    g.close();
  });
});

describe("Gemini speech", () => {
  it("streams the audio, marks the end, and asks once per line", async () => {
    let requests = 0;
    const part = (n: number) =>
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;rate=24000", data: Buffer.alloc(n * 4800).toString("base64") } }] } }] })}\r\n\r\n`;
    const tts = createGeminiTtsProvider({
      apiKey: "k",
      fetch: async () => {
        requests++;
        return new Response(part(4) + part(6));
      },
    });
    for (let round = 0; round < 2; round++) {
      const got: Array<[number, boolean]> = [];
      for await (const c of tts.synthesize({ text: "hello", languageCode: "hi-IN", voice: "", pace: 1 })) {
        got.push([c.pcm16.length, c.isFinal]);
      }
      assert.deepEqual(got, [[19_200, false], [28_800, true]]);
    }
    assert.equal(requests, 1);
  });
});

describe("what a real run turned up", () => {
  it("keeps a line open while the speaker is still being transcribed", async () => {
    const g = await fakeGemini();
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, turnGapMs: 80, model: "gemini-3.8-live" }).open({
      source: "en", speaker: "stylist", speakerGender: "female",
      target: "hi",
      onEvent: (e) => events.push(e),
    });
    await until(() => g.sockets[0]?.received.length === 1);
    const ws = g.sockets[0]!.ws;
    g.say(ws, g.audio(loud));
    for (let i = 0; i < 6; i++) {
      await sleep(30);
      g.say(ws, { inputTranscription: { text: "word " } });
    }
    assert.equal(events.some((e) => e.type === "turn_end"), false);
    await until(() => events.some((e) => e.type === "turn_end"));
    stream.close();
    g.close();
  });

  it("keeps a nameless greeting on disk, and no other line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "notices-"));
    let requests = 0;
    const provider = () =>
      createGeminiTtsProvider({
        apiKey: "k",
        cacheDir: dir,
        mayStore: (text) => text === "hello",
        fetch: async () => {
          requests++;
          const inlineData = { mimeType: "audio/L16;rate=24000", data: Buffer.alloc(48_000).toString("base64") };
          return new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData }] } }] })}\n`);
        },
      });
    for (const text of ["hello", "hello", "hello Asha", "hello Asha"]) {
      for await (const c of provider().synthesize({ text, languageCode: "hi-IN", voice: "", pace: 1 })) {
        assert.equal(c.pcm16.length, 48_000);
      }
    }
    assert.equal(requests, 3);
    assert.equal(readdirSync(dir).length, 1);
    rmSync(dir, { recursive: true });
  });
});

describe("a notice that was cut off", () => {
  it("is not passed on as finished, and is not saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cut-"));
    const notice = renderTemplate(greetingFor("hi", { sharesWithGoogle: true, promiseNothingKept: false }), {});
    for (const [seconds, finishReason] of [[6, "STOP"], [20, "MAX_TOKENS"]] as const) {
      const inlineData = { mimeType: "audio/L16;rate=24000", data: Buffer.alloc(seconds * 48_000).toString("base64") };
      const tts = createGeminiTtsProvider({
        apiKey: "k",
        cacheDir: dir,
        mayStore: () => true,
        fetch: async () =>
          new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData }] }, finishReason }] })}\n`),
      });
      await assert.rejects(async () => {
        for await (const c of tts.synthesize({ text: notice, languageCode: "hi-IN", voice: "", pace: 1 })) {
          assert.equal(c.isFinal, false);
        }
      }, /incomplete/);
    }
    assert.equal(readdirSync(dir).length, 0);
    rmSync(dir, { recursive: true });
  });
});

describe("the interpreter model", () => {
  it("is told the languages, marks its own utterances, and ends a line when it has finished", async () => {
    const g = await fakeGemini();
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, turnGapMs: 5000, model: "gemini-3.8-live" }).open({
      source: "en",
      target: "hi",
      speaker: "stylist",
      speakerGender: "male",
      onEvent: (e) => events.push(e),
    });
    await until(() => g.sockets[0]?.received.length === 1);
    const { setup } = g.sockets[0]!.received[0];
    assert.equal(setup.model, "models/gemini-3.8-live");
    assert.deepEqual(setup.realtimeInputConfig, { automaticActivityDetection: { disabled: true } });
    assert.equal(setup.generationConfig.translationConfig, undefined);
    const text = setup.systemInstruction.parts[0].text;
    assert.match(text, /speaking English\. Say exactly what was said in everyday spoken Hindi: every part of it, and nothing that was not said/);
    assert.match(text, /a man/);
    assert.doesNotMatch(text, /shop words/); // a list of them is something the model can recite

    const ws = g.sockets[0]!.ws;
    assert.doesNotMatch(text, /shopkeeper|warm|जी|zari/);
    g.say(ws, { inputTranscription: { text: "one" } });
    g.say(ws, g.audio(loud));
    g.say(ws, { generationComplete: true });
    g.say(ws, { outputTranscription: { text: "एक" } });
    g.say(ws, { inputTranscription: { text: "two" } });
    await until(() => events.some((e) => e.type === "turn_end"));
    g.say(ws, g.audio(loud));
    g.say(ws, { generationComplete: true });
    await until(() => events.filter((e) => e.type === "turn_end").length === 2);
    const ends = events.flatMap((e) => (e.type === "turn_end" ? [[e.sourceText, e.translatedText]] : []));
    assert.deepEqual(ends, [["one", "एक"], ["two", ""]]);
    stream.close();
    g.close();
  });
});

describe("speech to the interpreter model", () => {
  it("goes one utterance at a time, the next after turnComplete", async () => {
    const g = await fakeGemini();
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-3.8-live" }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e),
    });
    await until(() => g.sockets[0]?.received.length === 1);
    const { ws, received } = g.sockets[0]!;
    assert.equal(received[0].setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
    const kinds = () =>
      received.slice(1).map((m) => Object.keys(m.realtimeInput)[0]).filter((k) => k !== "audio");
    const say = () => {
      for (let i = 0; i < 5; i++) stream.sendAudio(loud);
      for (let i = 0; i < 8; i++) stream.sendAudio(pause);
    };
    say();
    say();
    say();
    await until(() => kinds().length === 2);
    await sleep(30);
    assert.deepEqual(kinds(), ["activityStart", "activityEnd"]);
    g.say(ws, { inputTranscription: { text: "one" } });
    g.say(ws, g.audio(loud));
    g.say(ws, { generationComplete: true });
    g.say(ws, { turnComplete: true });
    await until(() => kinds().length === 4);
    assert.equal(events.filter((e) => e.type === "turn_end").length, 1);
    g.say(ws, { turnComplete: true });
    await until(() => kinds().length === 6);
    stream.close();
    g.close();
  });

  it("sends nothing for a quiet room, and ends an utterance when the audio stops", async () => {
    const g = await fakeGemini();
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-3.8-live" }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: () => {},
    });
    await until(() => g.sockets[0]?.received.length === 1);
    const { received } = g.sockets[0]!;
    for (let i = 0; i < 20; i++) stream.sendAudio(pause);
    await sleep(30);
    assert.equal(received.length, 1);
    stream.sendAudio(loud);
    stream.sendAudio(loud);
    await until(() => Boolean(received.at(-1).realtimeInput?.activityEnd));
    stream.close();
    g.close();
  });
});

describe("answers from the interpreter model", () => {
  async function open() {
    const g = await fakeGemini();
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-3.8-live" }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e),
    });
    await until(() => g.sockets[0]?.received.length === 1);
    const { ws, received } = g.sockets[0]!;
    const ends = () => received.filter((m) => m.realtimeInput?.activityEnd).length;
    const speak = () => {
      for (let i = 0; i < 5; i++) stream.sendAudio(loud);
      for (let i = 0; i < 8; i++) stream.sendAudio(pause);
    };
    return { g, ws, events, ends, speak, stream };
  }

  it("drops a no-speech marker, voice and all, and asks once more", async () => {
    const { g, ws, events, ends, speak, stream } = await open();
    speak();
    await until(() => ends() === 1);
    for (const attempt of [2, 2]) {
      g.say(ws, g.audio(loud));
      g.say(ws, { outputTranscription: { text: "<no speech detected>" } });
      g.say(ws, g.audio(loud));
      g.say(ws, { turnComplete: true });
      await until(() => ends() === attempt);
    }
    await sleep(30);
    assert.equal(ends(), 2);
    assert.deepEqual(events, []);
    stream.close();
    g.close();
  });

  it("drops an answer that is only punctuation", async () => {
    const { g, ws, events, ends, speak, stream } = await open();
    speak();
    await until(() => ends() === 1);
    g.say(ws, { outputTranscription: { text: "---" } });
    g.say(ws, g.audio(loud));
    g.say(ws, { generationComplete: true });
    g.say(ws, { turnComplete: true });
    await until(() => ends() === 2); // asked once more
    assert.equal(events.length, 0);
    stream.close();
    g.close();
  });

  it("says nothing when the model speaks but heard no words", async () => {
    const { g, ws, events, ends, speak, stream } = await open();
    speak();
    await until(() => ends() === 1);
    g.say(ws, { outputTranscription: { text: "आपकी जन्म तारीख क्या है?" } });
    g.say(ws, g.audio(loud));
    g.say(ws, { generationComplete: true });
    g.say(ws, { turnComplete: true });
    await sleep(60);
    assert.equal(events.length, 0);
    assert.equal(ends(), 1, "noise is not asked about again");
    // Nor a voice without words, nor an answer to something transcribed as Spanish.
    for (const [heard, said] of [["what", ""], ["¿Qué te pasó?", "क्या हुआ?"]]) {
      const n = ends() + 1;
      speak();
      await until(() => ends() === n);
      g.say(ws, { inputTranscription: { text: heard } });
      if (said) g.say(ws, { outputTranscription: { text: said } });
      g.say(ws, g.audio(loud));
      g.say(ws, { generationComplete: true });
      g.say(ws, { turnComplete: true });
      await sleep(60);
    }
    assert.equal(events.filter((e) => e.type === "audio").length, 0);
    assert.equal(events.some((e) => e.type === "turn_end" && e.translatedText !== ""), false);
    stream.close();
    g.close();
  });

  it("takes back a line that turns into commentary, and asks once more", async () => {
    const { g, ws, events, ends, speak, stream } = await open();
    speak();
    await until(() => ends() === 1);
    g.say(ws, { inputTranscription: { text: "Hello." } });
    g.say(ws, { outputTranscription: { text: "नमस्ते। " } });
    g.say(ws, g.audio(loud));
    g.say(ws, { outputTranscription: { text: 'the user said: "Hello." -> "नमस्ते।"' } });
    g.say(ws, g.audio(loud));
    g.say(ws, { generationComplete: true });
    g.say(ws, { turnComplete: true });
    await until(() => ends() === 2);
    assert.deepEqual(events.map((e) => e.type), ["audio", "retract"]);
    stream.close();
    g.close();
  });

  it("goes on after generationComplete, and ignores that turn's late turnComplete", async () => {
    const { g, ws, ends, speak, stream } = await open();
    speak();
    speak();
    speak();
    await until(() => ends() === 1);
    g.say(ws, { outputTranscription: { text: "एक" } });
    g.say(ws, g.audio(loud));
    g.say(ws, { generationComplete: true });
    await until(() => ends() === 2);
    g.say(ws, { interrupted: true });
    g.say(ws, { turnComplete: true });
    await sleep(50);
    assert.equal(ends(), 2);
    stream.close();
    g.close();
  });
});

describe("a model that answers at the pace it speaks", () => {
  it("reserves the first line for the primary while setup is delayed", async () => {
    const g = await fakeGemini({ autoSetup: false, setupAfterFirst: true });
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-4-live" }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: () => {},
    });
    try {
      await until(() => g.sockets[0]?.received.length === 1);
      for (let line = 0; line < 2; line++) {
        for (let i = 0; i < 5; i++) stream.sendAudio(loud);
        for (let i = 0; i < 8; i++) stream.sendAudio(pause);
      }
      await sleep(50);
      assert.equal(g.sockets.length, 1, "the spare must not claim the first line during setup");
      g.sockets[0]!.ws.send(JSON.stringify({ setupComplete: {} }));
      const ends = (i: number) => g.sockets[i]?.received.filter((m) => m.realtimeInput?.activityEnd).length ?? 0;
      await until(() => ends(0) === 1 && ends(1) === 1);
    } finally {
      stream.close();
    }
  });

  it("delivers a buffered later answer after retrying a failed first line", async () => {
    const g = await fakeGemini();
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-4-live" }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e),
    });
    try {
      await until(() => g.sockets[0]?.received.length === 1);
      for (let line = 0; line < 3; line++) {
        for (let i = 0; i < 5; i++) stream.sendAudio(loud);
        for (let i = 0; i < 8; i++) stream.sendAudio(pause);
      }
      const ends = (i: number) => g.sockets[i]?.received.filter((m) => m.realtimeInput?.activityEnd).length ?? 0;
      await until(() => ends(0) === 1 && ends(1) === 1);
      const answer = (ws: WebSocket, text: string) => {
        g.say(ws, { inputTranscription: { text: "line" } });
        g.say(ws, { outputTranscription: { text } });
        g.say(ws, g.audio(loud));
        g.say(ws, { turnComplete: true });
      };
      answer(g.sockets[1]!.ws, "दो");
      await until(() => ends(1) === 2);
      assert.equal(events.length, 0);
      g.sockets[0]!.ws.close(1011, "You exceeded your current quota");
      answer(g.sockets[1]!.ws, "तीन");
      await until(() => ends(1) === 3);
      answer(g.sockets[1]!.ws, "एक");
      await until(() => events.filter((e) => e.type === "turn_end").length === 3);
      assert.deepEqual(events.filter((e) => e.type === "turn_end").map((e) => e.translatedText), ["एक", "दो", "तीन"]);
    } finally {
      stream.close();
    }
  });

  it("gives the next line to a spare connection, and keeps the order spoken", async () => {
    const g = await fakeGemini();
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model: "gemini-4-live" }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e),
    });
    await until(() => g.sockets[0]?.received.length === 1);
    await sleep(30);
    assert.equal(g.sockets.length, 1, "the spare waits until a line has to wait");
    const ends = (i: number) => g.sockets[i]?.received.filter((m) => m.realtimeInput?.activityEnd).length ?? 0;
    for (let line = 0; line < 3; line++) {
      for (let i = 0; i < 5; i++) stream.sendAudio(loud);
      for (let i = 0; i < 8; i++) stream.sendAudio(pause);
    }
    await until(() => ends(0) === 1 && ends(1) === 1);
    const [first, second] = g.sockets.map((s) => s.ws);
    const answer = (ws: WebSocket, text: string) => {
      g.say(ws, { inputTranscription: { text: "line" } });
      g.say(ws, { outputTranscription: { text } });
      g.say(ws, g.audio(loud));
      g.say(ws, { generationComplete: true });
      g.say(ws, { turnComplete: true });
    };
    answer(second!, "दो");
    await until(() => ends(1) === 2); // free again, so it takes the third line
    assert.equal(events.length, 0, "the second line waits for the first");
    answer(first!, "एक");
    await until(() => events.filter((e) => e.type === "turn_end").length === 2);
    answer(second!, "तीन");
    await until(() => events.filter((e) => e.type === "turn_end").length === 3);
    assert.deepEqual(
      events.map((e) => e.type === "turn_end" && e.translatedText).filter(Boolean),
      ["एक", "दो", "तीन"],
    );
    stream.close();
    g.close();
  });
});

describe("when the default model is refused for quota", () => {
  it("carries on with gemini-3.8-live, and starts there next time", async () => {
    const g = await fakeGemini();
    g.server.on("connection", (ws) =>
      ws.on("message", (d) => {
        const setup = JSON.parse(d.toString()).setup;
        if (setup?.model === "models/gemini-live-1") ws.close(1011, "You exceeded your current quota");
      }),
    );
    const events: LiveEvent[] = [];
    const live = createGeminiLiveTranslator({ apiKey: "k", url: g.url });
    const options = {
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e: LiveEvent) => events.push(e),
    } as const;
    const asked = () => g.sockets.map((s) => s.received[0]?.setup.model);
    const stream = live.open(options);
    await until(() => asked().includes("models/gemini-3.8-live"));
    const before = g.sockets.length;
    const next = live.open(options);
    await until(() => asked().length > before && Boolean(asked().at(-1)));
    assert.equal(asked().at(-1), "models/gemini-3.8-live");
    assert.equal(events.length, 0);
    stream.close();
    next.close();
    g.close();
  });
});

describe("the model chosen in the popup", () => {
  it("is used in place of the translator's own", async () => {
    const g = await fakeGemini();
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: () => {},
      model: "gemini-4-live-translate",
    });
    await until(() => g.sockets[0]?.received.length === 1);
    assert.equal(g.sockets[0]!.received[0].setup.model, "models/gemini-4-live-translate");
    stream.close();
    g.close();
  });
});

describe("connections spent on a call", () => {
  it("is not reopened by a quiet microphone after Google closes it", async () => {
    const g = await fakeGemini();
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: () => {},
    });
    await until(() => g.sockets[0]?.received.length === 1);
    g.sockets[0]!.ws.close(1000);
    await sleep(50);
    for (let i = 0; i < 30; i++) stream.sendAudio(pause);
    await sleep(50);
    assert.equal(g.sockets.length, 1);
    for (let i = 0; i < 5; i++) stream.sendAudio(loud);
    for (let i = 0; i < 8; i++) stream.sendAudio(pause);
    await until(() => Boolean(g.sockets[1]?.received.at(-1)?.realtimeInput?.activityEnd));
    assert.equal(g.sockets.length, 2);
    stream.close();
    g.close();
  });
});

describe("when the spare connection is refused in the middle of a line", () => {
  it("does not retract a waiting line that has not produced audio", async () => {
    const g = await fakeGemini({ autoSetup: false });
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e),
    });
    try {
      await until(() => g.sockets[0]?.received.length === 1);
      const primary = g.sockets[0]!;
      primary.ws.send(JSON.stringify({ setupComplete: {} }));
      const speak = () => {
        for (let i = 0; i < 5; i++) stream.sendAudio(loud);
        for (let i = 0; i < 8; i++) stream.sendAudio(pause);
      };
      const ends = () => primary.received.filter((m) => m.realtimeInput?.activityEnd).length;
      speak();
      await until(() => ends() === 1);
      speak();
      await until(() => g.sockets[1]?.received.length === 1);
      g.say(primary.ws, { inputTranscription: { text: "one" } });
      g.say(primary.ws, { outputTranscription: { text: "एक" } });
      g.say(primary.ws, g.audio(loud));
      g.say(primary.ws, { turnComplete: true });
      await until(() => events.some((e) => e.type === "turn_end"));
      g.sockets[1]!.ws.close(1011, "You exceeded your current quota");
      await until(() => ends() === 2);
      assert.deepEqual(events.map((e) => e.type), ["audio", "turn_end"]);
    } finally {
      stream.close();
    }
  });

  it("finishes that line, and gives the first connection the next one too", async () => {
    const g = await fakeGemini();
    g.server.on("connection", (ws) => {
      if (g.sockets.length === 2) ws.on("message", () => ws.close(1011, "You exceeded your current quota"));
    });
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url }).open({
      source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e),
    });
    await until(() => g.sockets[0]?.received.length === 1);
    const say = () => {
      for (let i = 0; i < 5; i++) stream.sendAudio(loud);
      for (let i = 0; i < 8; i++) stream.sendAudio(pause);
    };
    say();
    const { ws, received } = g.sockets[0]!;
    const ends = () => received.filter((m) => m.realtimeInput?.activityEnd).length;
    await until(() => ends() === 1);
    g.say(ws, { inputTranscription: { text: "one" } });
    g.say(ws, { outputTranscription: { text: "एक" } });
    g.say(ws, g.audio(loud));
    await until(() => events.length === 1);
    say(); // has to wait, so the spare connects and is refused
    await until(() => g.sockets[1]?.ws.readyState === g.sockets[1]?.ws.CLOSED);
    g.say(ws, { turnComplete: true });
    await until(() => ends() === 2);
    g.say(ws, { inputTranscription: { text: "two" } });
    g.say(ws, { outputTranscription: { text: "दो" } });
    g.say(ws, g.audio(loud));
    g.say(ws, { turnComplete: true });
    await until(() => events.filter((e) => e.type === "turn_end").length === 2);
    assert.deepEqual(events.map((e) => e.type), ["audio", "turn_end", "audio", "turn_end"]);
    stream.close();
    g.close();
  });
});

describe("when Gemini goes wrong in the middle of a call", () => {
  async function talk(model = "gemini-3.8-live") {
    const g = await fakeGemini();
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: g.url, model, turnGapMs: 60 }).open({
      source: "te", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: (e) => events.push(e),
    });
    await until(() => g.sockets[0]?.received.length === 1);
    const say = () => {
      for (let i = 0; i < 5; i++) stream.sendAudio(loud);
      for (let i = 0; i < 8; i++) stream.sendAudio(pause);
    };
    const asked = (i = 0) => g.sockets[i]?.received.filter((m) => m.realtimeInput?.activityEnd).length ?? 0;
    const ends = () => events.flatMap((e) => (e.type === "turn_end" ? [[e.sourceText, e.translatedText]] : []));
    return { g, events, say, asked, ends, close: () => { stream.close(); g.close(); } };
  }

  it("doesn't take a pause in an answer for its end", async () => {
    const t = await talk();
    t.say();
    await until(() => t.asked() === 1);
    const { ws } = t.g.sockets[0]!;
    t.g.say(ws, { inputTranscription: { text: "ఇది సిల్క్. ఫోటో పంపుతాను" } });
    t.g.say(ws, { outputTranscription: { text: "यह सिल्क है।" } });
    t.g.say(ws, t.g.audio(loud));
    await sleep(150); // longer than the gap that ends a line of the translate model
    t.g.say(ws, { outputTranscription: { text: " फोटो भेजूँगी।" } });
    t.g.say(ws, t.g.audio(loud));
    t.g.say(ws, { turnComplete: true });
    await until(() => t.ends().length > 0);
    assert.deepEqual(t.ends(), [["ఇది సిల్క్. ఫోటో పంపుతాను", "यह सिल्क है। फोटो भेजूँगी।"]]);
    t.close();
  });

  it("asks again when the connection breaks in the middle of an answer, and finishes one when it is told to go", async () => {
    const t = await talk();
    t.say();
    await until(() => t.asked() === 1);
    const first = t.g.sockets[0]!.ws;
    t.g.say(first, { inputTranscription: { text: "ఇది సిల్క్" } });
    t.g.say(first, { outputTranscription: { text: "यह" } });
    t.g.say(first, t.g.audio(loud));
    await until(() => t.events.length === 1);
    first.terminate();
    t.say();
    await until(() => t.asked(1) === 1);
    const second = t.g.sockets[1]!.ws;
    t.g.say(second, { inputTranscription: { text: "ఇది సిల్క్" } });
    t.g.say(second, { goAway: { timeLeft: "50s" } });
    t.g.say(second, { outputTranscription: { text: "यह सिल्क है" } });
    t.g.say(second, t.g.audio(loud));
    t.g.say(second, { turnComplete: true });
    await until(() => t.ends().length === 1);
    assert.deepEqual(t.ends(), [["ఇది సిల్క్", "यह सिल्क है"]]);
    t.close();
  });

  it("waits a moment for the words heard when the answer comes before them", async () => {
    const t = await talk();
    t.say();
    await until(() => t.asked() === 1);
    const { ws } = t.g.sockets[0]!;
    t.g.say(ws, { outputTranscription: { text: "यह सिल्क है" } });
    t.g.say(ws, t.g.audio(loud));
    t.g.say(ws, { turnComplete: true });
    t.g.say(ws, { inputTranscription: { text: "ఇది సిల్క్" } });
    await until(() => t.ends().length === 1);
    assert.deepEqual(t.ends(), [["ఇది సిల్క్", "यह सिल्क है"]]);
    t.close();
  });

  it("lets a speaker say \"tell me\" in their own language", async () => {
    const t = await talk();
    t.say();
    await until(() => t.asked() === 1);
    const { ws } = t.g.sockets[0]!;
    t.g.say(ws, { inputTranscription: { text: "చెప్పండి" } });
    t.g.say(ws, { outputTranscription: { text: "बताइए" } });
    t.g.say(ws, t.g.audio(loud));
    t.g.say(ws, { turnComplete: true });
    await until(() => t.ends().length === 1);
    assert.deepEqual(t.ends(), [["చెప్పండి", "बताइए"]]);
    t.close();
  });
});

it("uses Gemini Live 1 by default", async () => {
  const { DEFAULT_GEMINI_LIVE_MODEL } = await import("../src/vendors/gemini-live.ts");
  assert.equal(DEFAULT_GEMINI_LIVE_MODEL, "gemini-live-1");
  assert.equal(loadConfig({ GEMINI_API_KEY: "g", METRICS_DIR: "" }).geminiLive?.model, undefined, "no override: the default applies");
});

it("pinned Live 1 never tries another model after a quota refusal", async () => {
  const g = await fakeGemini();
  const events: LiveEvent[] = [];
  const live = createGeminiLiveTranslator({ apiKey: "k", url: g.url, allowModelFallback: false });
  const stream = live.open({ source: "en", target: "hi", speaker: "stylist", speakerGender: "female", onEvent: e => events.push(e) });
  try {
    await until(() => !!g.sockets[0]?.received.length);
    g.sockets[0]!.ws.close(1011, "You exceeded your current quota");
    await until(() => events.some(e => e.type === "failed"));
    assert.equal(g.sockets.length, 1);
  } finally {
    stream.close();
    g.close();
  }
});

it("receives transcript languages and billable token details through the Live SDK", async () => {
  const g = await fakeGemini();
  const costs: number[] = [];
  const live = createGeminiLiveTranslator({ apiKey: "k", url: g.url, allowModelFallback: false });
  const stream = live.open({
    source: "en", target: "hi", speaker: "stylist", speakerGender: "female",
    onEvent() {}, onCost: cost => costs.push(cost.usd!),
  });
  try {
    await until(() => !!g.sockets[0]?.received.length);
    const { ws, received } = g.sockets[0]!;
    assert.deepEqual(received[0].setup.inputAudioTranscription.languageCodes, ["en-IN"]);
    assert.deepEqual(received[0].setup.outputAudioTranscription.languageCodes, ["hi-IN"]);
    ws.send(JSON.stringify({ usageMetadata: { responseTokensDetails: [{ modality: "AUDIO", tokenCount: 100 }] },
      serverContent: { turnComplete: true } }));
    await until(() => costs.length > 0);
    assert.ok(costs[0]! > 0);
  } finally {
    stream.close();
    g.close();
  }
  assert.equal(costs.length, 1);
});
