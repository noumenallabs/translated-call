import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createMockVendors } from "../src/vendors/mock.ts";
import {
  createSarvamSttProvider,
  type WebSocketLike,
} from "../src/vendors/sarvam-stt.ts";
import {
  createSarvamTtsProvider,
  normalizePcmLoudness,
} from "../src/vendors/sarvam-tts.ts";
import { withTimeouts } from "../src/vendors/stream-timeout.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import type { SttEvent, TtsChunk } from "../src/vendors/types.ts";

function makeSinePcm(samples: number, amplitude: number, sampleRate = 16000): Int16Array {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude);
  }
  return out;
}

function rmsDb(pcm: Int16Array): number {
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i++) {
    const x = pcm[i] / 32768;
    sumSq += x * x;
  }
  return 20 * Math.log10(Math.sqrt(sumSq / pcm.length));
}

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  sent: string[] = [];
  closed = false;
  url: string;
  protocols: string[];
  private listeners = new Map<string, Array<(ev: any) => void>>();

  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
  }

  addEventListener(type: "open" | "message" | "error" | "close", listener: (ev: any) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closed = true;
    this.readyState = 3;
    this.emit("close", { code: code ?? 1000 });
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  serverMessage(obj: unknown): void {
    this.emit("message", { data: JSON.stringify(obj) });
  }

  serverClose(code: number): void {
    this.readyState = 3;
    this.emit("close", { code });
  }

  private emit(type: string, ev: any): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

/** The pause lengths asked for with config.update. */
const updates = (ws: FakeWebSocket) =>
  ws.sent.map((m) => JSON.parse(m)).filter((m) => m.event === "config.update").map((m) => m.silence_duration_ms);

describe("withTimeouts", () => {
  const chunk: TtsChunk = { pcm16: Buffer.alloc(2), sampleRate: 24000, isFinal: false };
  it("gives up on a voice that never starts or stops half-way, and cancels it", async () => {
    for (const pieces of [0, 2]) {
      const abort = new AbortController();
      const got: TtsChunk[] = [];
      await assert.rejects(async () => {
        for await (const c of withTimeouts(async function* () {
          for (let i = 0; i < pieces; i++) yield chunk;
          await new Promise(() => {});
        }, abort, 30, 20)) got.push(c);
      }, /tts_stopped/);
      assert.equal(got.length, pieces);
      assert.equal(abort.signal.aborted, true);
    }
  });
  it("doesn't count the time its listener takes", async () => {
    let got = 0;
    for await (const _ of withTimeouts(async function* () { yield chunk; yield chunk; }, new AbortController(), 10, 10)) {
      got++;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(got, 2);
  });
});

describe("normalizePcmLoudness", () => {
  it("boosts quiet audio toward -16 LUFS without mutating input", () => {
    const quiet = makeSinePcm(2400, 1500, 24000);
    const beforeFirst = quiet[100];
    const norm = normalizePcmLoudness(quiet, -16);
    assert.equal(quiet[100], beforeFirst);
    const db = rmsDb(norm);
    assert.ok(db > -17.0 && db < -15.0, `expected ~-16 dB, got ${db}`);
  });

  it("attenuates overly loud audio toward -16 LUFS", () => {
    const loud = makeSinePcm(2400, 30000, 24000);
    const norm = normalizePcmLoudness(loud, -16);
    const db = rmsDb(norm);
    assert.ok(db > -17.0 && db < -15.0, `expected ~-16 dB, got ${db}`);
  });

  it("prevents clipping on spiky transients", () => {
    const spiky = new Int16Array(1000);
    spiky.fill(100);
    spiky[500] = 32700;
    spiky[501] = -32700;
    const norm = normalizePcmLoudness(spiky, -6);
    let maxAbs = 0;
    for (let i = 0; i < norm.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(norm[i]));
    }
    assert.ok(maxAbs <= 32767 * 0.95 + 1, `expected peak <= 0.95 FS, got ${maxAbs}`);
  });

  it("handles pure silence and empty buffers cleanly", () => {
    const zero = new Int16Array(100);
    const norm = normalizePcmLoudness(zero, -16);
    assert.equal(norm.every((s) => s === 0), true);
    assert.equal(normalizePcmLoudness(new Int16Array(0), -16).length, 0);
  });
});

describe("createSarvamTtsProvider", () => {
  it("streams 24kHz linear16 PCM, handles odd-byte splits, and marks final chunk", async () => {
    const pcm = makeSinePcm(600, 4000, 24000); // 1200 bytes
    const fullBytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          // Intentionally split at odd byte offsets
          controller.enqueue(fullBytes.slice(0, 501));
          controller.enqueue(fullBytes.slice(501, 1001));
          controller.enqueue(fullBytes.slice(1001));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "audio/pcm" } });
    };

    const tts = createSarvamTtsProvider({ apiKey: "test-key", fetchImpl: fakeFetch });
    const chunks: TtsChunk[] = [];
    for await (const c of tts.synthesize({
      text: "నమస్కారం",
      languageCode: "te-IN",
      voice: "shubh_enhi_ads",
      pace: 0.9,
    })) {
      chunks.push(c);
    }

    assert.equal(capturedUrl, "https://api.sarvam.ai/text-to-speech/stream");
    const reqBody = JSON.parse(String(capturedInit?.body));
    assert.equal(reqBody.model, "bulbul:v4-flash");
    assert.equal(reqBody.output_audio_codec, "linear16");
    assert.equal(reqBody.speech_sample_rate, 24000);
    assert.equal(reqBody.pace, 0.9);
    assert.equal(chunks.length, 3);
    let totalBytes = 0;
    for (let i = 0; i < chunks.length; i++) {
      assert.equal(chunks[i].sampleRate, 24000);
      assert.equal(chunks[i].pcm16.length % 2, 0);
      assert.equal(chunks[i].isFinal, i === chunks.length - 1);
      totalBytes += chunks[i].pcm16.length;
    }
    assert.equal(totalBytes, 1200);
  });

  it("supports ping() and returns non-negative RTT", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(new Uint8Array([0, 0, 1, 0]), { status: 200 });
    const tts = createSarvamTtsProvider({ apiKey: "test-key", fetchImpl: fakeFetch });
    const rtt = await tts.ping!();
    assert.ok(rtt >= 0);
  });

  it("sanitizes HTTP error messages without leaking text", async () => {
    const secret = "PRIVATE_TTS_TEXT";
    const fakeFetch: typeof fetch = async () =>
      new Response(`bad input: ${secret}`, { status: 400 });
    const tts = createSarvamTtsProvider({ apiKey: "test-key", fetchImpl: fakeFetch });
    await assert.rejects(
      async () => {
        for await (const _ of tts.synthesize({
          text: secret,
          languageCode: "te-IN",
          voice: "v1",
          pace: 1.0,
        })) {
          // noop
        }
      },
      (err: Error) => {
        assert.equal(err.message, "Sarvam TTS HTTP 400");
        assert.equal(err.message.includes(secret), false);
        return true;
      },
    );
  });
});

describe("createSarvamSttProvider", () => {
  it("lets a 250ms pause end the turn after 6s of speech", () => {
    let clock = 0;
    const sockets: FakeWebSocket[] = [];
    const events: SttEvent[] = [];

    const stt = createSarvamSttProvider({
      apiKey: "sk-test",
      now: () => clock,
      hardCapMs: 12000,
      createWebSocket: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });

    const stream = stt.openStream({
      direction: "shopper",
      languageCode: "te-IN",
      onEvent: (e) => events.push(e),
    });

    const ws = sockets[0];
    assert.ok(ws.url.includes("model=saaras%3Av4"));
    assert.ok(ws.url.includes("mode=verbatim"));
    assert.ok(ws.url.includes("language_code=te-IN"));
    assert.deepEqual(ws.protocols, ["api-subscription-key.sk-test"]);

    ws.open();
    const loud = makeSinePcm(320, 8000, 16000);

    // Speech starts at t=0 and continues past 6000ms
    stream.sendAudio(loud);
    assert.deepEqual(updates(ws), []);
    clock = 6100;
    stream.sendAudio(loud);
    stream.sendAudio(loud);
    assert.deepEqual(updates(ws), [250], "from now on a short pause ends the turn");
    assert.equal(ws.sent.some((m) => JSON.parse(m).event === "flush"), false, "flush does nothing with vad endpointing");

    ws.serverMessage({ event: "vad.speech_end" });
    assert.deepEqual(updates(ws), [250, 600], "the next turn may pause again");

    stream.close();
  });

  it("ends the turn after 12s even without any pause", () => {
    let clock = 0;
    const sockets: FakeWebSocket[] = [];
    const stt = createSarvamSttProvider({
      apiKey: "sk-test",
      now: () => clock,
      hardCapMs: 12000,
      createWebSocket: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });

    const stream = stt.openStream({
      direction: "stylist",
      languageCode: "hi-IN",
      onEvent: () => {},
    });
    const ws = sockets[0];
    ws.open();

    const loud = makeSinePcm(320, 8000, 16000);
    stream.sendAudio(loud);
    clock = 11900;
    stream.sendAudio(loud);
    const silence = () => ws.sent.map((m) => JSON.parse(m)).filter((m) => m.event === "audio_input")
      .map((m) => Buffer.from(m.audio, "base64")).filter((b) => b.every((x) => x === 0));
    assert.equal(silence().length, 0);

    clock = 12000;
    stream.sendAudio(loud);
    assert.deepEqual(silence().map((b) => b.length / 32), [400], "400ms of silence, more than the 250ms that end a turn");
    assert.deepEqual(updates(ws), [250]);

    stream.close();
  });

  it("reconnects after drop and replays only the last 3s of audio", async () => {
    let clock = 0;
    const sockets: FakeWebSocket[] = [];
    const events: SttEvent[] = [];

    const stt = createSarvamSttProvider({
      apiKey: "sk-test",
      now: () => clock,
      reconnectDelayMs: 25,
      replayBufferMs: 3000,
      createWebSocket: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });

    const stream = stt.openStream({
      direction: "shopper",
      languageCode: "te-IN",
      onEvent: (e) => events.push(e),
    });

    const ws1 = sockets[0];
    ws1.open();

    // Frame at t=0 (will fall outside 3s window)
    const oldFrame = Buffer.from([1, 2, 3, 4]);
    stream.sendAudio(oldFrame);

    // Frame at t=2500 (inside 3s window at t=4000)
    clock = 2500;
    const recentFrame1 = Buffer.from([5, 6, 7, 8]);
    stream.sendAudio(recentFrame1);

    // Drop connection at t=4000
    clock = 4000;
    ws1.serverClose(1011);

    // Frame sent while reconnecting
    const recentFrame2 = Buffer.from([9, 10, 11, 12]);
    stream.sendAudio(recentFrame2);

    assert.equal(events.some((e) => e.type === "reconnecting"), true);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sockets.length, 2);
    const ws2 = sockets[1];
    ws2.open();

    const replayed = ws2.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.event === "audio_input")
      .map((m) => Buffer.from(m.audio, "base64"));

    assert.deepEqual(replayed, [recentFrame1, recentFrame2]);

    stream.close();
  });

  const openStt = (extra: object = {}) => {
    const sockets: FakeWebSocket[] = [];
    const events: SttEvent[] = [];
    const stt = createSarvamSttProvider({
      apiKey: "sk-test",
      reconnectDelayMs: 5,
      refusedDelaysMs: [5, 5],
      createWebSocket: (url, protocols) => {
        sockets.push(new FakeWebSocket(url, protocols));
        return sockets.at(-1)!;
      },
      ...extra,
    });
    const stream = stt.openStream({ direction: "shopper", languageCode: "te-IN", onEvent: (e) => events.push(e) });
    return { sockets, events, stream };
  };
  const errors = (events: SttEvent[]) => events.filter((e) => e.type === "error").map((e) => e.error);
  const soon = () => new Promise((r) => setTimeout(r, 30));

  it("tries again after a rate limit (1003), but not for ever", async () => {
    const { sockets, events, stream } = openStt();
    for (let i = 0; i < 3; i++) {
      assert.equal(sockets.length, i + 1);
      assert.deepEqual(errors(events), []);
      sockets[i].open();
      sockets[i].serverClose(1003);
      await soon();
    }
    assert.equal(sockets.length, 3);
    assert.deepEqual(errors(events), ["ws_closed_1003"]);
    stream.close();
  });

  it("gives up at once on a bad key or bad settings", async () => {
    for (const [code, error] of [[1003, "invalid_subscription_key"], [4000, "invalid_request"]] as const) {
      const { sockets, events, stream } = openStt();
      sockets[0].open();
      sockets[0].serverMessage({ event: "error", code: error, is_fatal: true });
      sockets[0].serverClose(code);
      await soon();
      assert.equal(sockets.length, 1);
      assert.deepEqual(errors(events), [error, `ws_closed_${code}`]);
      stream.close();
    }
  });

  it("keeps what is said while the first connection opens", () => {
    const { sockets, stream } = openStt();
    const frames = [Buffer.from([1, 2]), Buffer.from([3, 4])];
    for (const f of frames) stream.sendAudio(f);
    assert.deepEqual(sockets[0].sent, []);
    sockets[0].open();
    stream.sendAudio(Buffer.from([5, 6]));
    assert.deepEqual(
      sockets[0].sent.map((m) => Buffer.from(JSON.parse(m).audio, "base64")),
      [...frames, Buffer.from([5, 6])],
    );
    stream.close();
  });

  it("clears replay buffer on transcript.final so finalized audio is not replayed on reconnect", async () => {
    let clock = 0;
    const sockets: FakeWebSocket[] = [];

    const stt = createSarvamSttProvider({
      apiKey: "sk-test",
      now: () => clock,
      reconnectDelayMs: 25,
      replayBufferMs: 3000,
      createWebSocket: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });

    const stream = stt.openStream({
      direction: "shopper",
      languageCode: "te-IN",
      onEvent: () => {},
    });

    const ws1 = sockets[0];
    ws1.open();

    const beforeFinal = Buffer.from([1, 2, 3, 4]);
    stream.sendAudio(beforeFinal);

    clock = 500;
    ws1.serverMessage({ event: "transcript.final", text: "నమస్కారం" });

    clock = 800;
    const afterFinal = Buffer.from([5, 6, 7, 8]);
    stream.sendAudio(afterFinal);

    clock = 1000;
    ws1.serverClose(1011);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sockets.length, 2);
    const ws2 = sockets[1];
    ws2.open();

    const replayed = ws2.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.event === "audio_input")
      .map((m) => Buffer.from(m.audio, "base64"));

    assert.deepEqual(replayed, [afterFinal]);
    stream.close();
  });
});

describe("createMockVendors end-to-end", () => {
  it("loads CSV pairs, preserves numbers, emits STT events and 24kHz PCM16 TTS chunks", async () => {
    const mock = createMockVendors({ ttsLatencyMs: 0, translatorLatencyMs: 0 });
    const samples = mock.getSampleUtterances();
    assert.ok(samples.te.length >= 20, "expected Telugu CSV lines");
    assert.ok(samples.hi.length >= 20, "expected Hindi CSV lines");

    const received: SttEvent[] = [];
    const stream = mock.stt.openStream({
      direction: "shopper",
      languageCode: "te-IN",
      onEvent: (e) => received.push(e),
    });

    const line = "పదిహేను వేలకి ఇస్తారా?";
    mock.inject("shopper", line);
    stream.close();

    assert.deepEqual(
      received.map((e) => e.type),
      ["speech_start", "partial", "final", "speech_end"],
    );
    const finalEvent = received.find((e) => e.type === "final")!;
    assert.equal(finalEvent.text, line);

    const translator = createTranslator({
      primary: mock.primaryTranslator,
      fallback: mock.fallbackTranslator,
    });
    const tr = await translator.translate({
      direction: "shopper",
      src: "te",
      dst: "hi",
      speakerGender: "female",
      listenerGender: "female",
      text: finalEvent.text!,
      context: [],
    });

    assert.equal(tr.fallbackUsed, false);
    assert.deepEqual(tr.flags, []);
    assert.match(tr.displayText, /15,000/);

    const chunks: TtsChunk[] = [];
    for await (const c of mock.tts.synthesize({
      text: tr.translatedText,
      languageCode: "hi-IN",
      voice: "mock-hi",
      pace: 1.0,
    })) {
      chunks.push(c);
    }

    assert.ok(chunks.length >= 2);
    assert.equal(chunks.every((c) => c.sampleRate === 24000 && c.pcm16.length % 2 === 0), true);
    assert.equal(chunks.at(-1)?.isFinal, true);
    assert.ok((await mock.tts.ping!()) >= 0);
  });

  it("falls back cleanly to built-in map when CSV path does not exist", async () => {
    const mock = createMockVendors({
      csvPath: "/nonexistent/missing.csv",
      ttsLatencyMs: 0,
      translatorLatencyMs: 0,
    });
    const samples = mock.getSampleUtterances();
    assert.ok(samples.te.length >= 1);
    const translator = createTranslator({
      primary: mock.primaryTranslator,
      fallback: mock.fallbackTranslator,
    });
    const tr = await translator.translate({
      direction: "shopper",
      src: "te",
      dst: "hi",
      speakerGender: "female",
      listenerGender: "female",
      text: "దీని ధర ఎంత?",
      context: [],
    });
    assert.equal(tr.translatedText, "इसकी कीमत कितनी है?");
  });
});
