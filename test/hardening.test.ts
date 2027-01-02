// Regression tests for security, reliability, performance, hosted-mode, local-worker, and extension fixes.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getEventListeners, once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import WebSocket, { WebSocketServer } from "ws";
import { decodeAudioFrame, encodeAudioFrame, measurePcm16 } from "../src/audio-frame.ts";
import { chatReply } from "../src/candidates/sarvam.ts";
import { loadConfig, loadStoreConfig } from "../src/config.ts";
import { appendUsage, newKey, usageFile, writeAccess } from "../src/hosted/access.ts";
import { createGate, isOlderVersion } from "../src/hosted/gate.ts";
import { appendMetricsBatch } from "../src/metrics.ts";
import { createGatewayServer, EXTENSION_ORIGIN } from "../src/server.ts";
import { CallRegistry, CallSession, type ServerEvent } from "../src/session.ts";
import { createGeminiLiveTranslator, type LiveEvent } from "../src/vendors/gemini-live.ts";
import { localWorker } from "../src/vendors/local-worker.ts";
import { createMockVendors } from "../src/vendors/mock.ts";
import { createTranslator } from "../src/vendors/translator.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const store = loadStoreConfig("config/store.example.json");

describe("binary audio frame codec and single-pass PCM measurement", () => {
  it("round-trips binary audio frames and rejects malformed headers", () => {
    const pcm = Buffer.alloc(1280);
    for (let i = 0; i < 640; i++) pcm.writeInt16LE(i % 2 ? 8000 : -8000, i * 2);
    const encoded = encodeAudioFrame({ direction: "shopper", seq: 42, sampleRate: 16000, pcm });
    const decoded = decodeAudioFrame(encoded);
    assert.ok(decoded);
    assert.equal(decoded.direction, "shopper");
    assert.equal(decoded.seq, 42);
    assert.equal(decoded.sampleRate, 16000);
    assert.equal(decoded.pcm.equals(pcm), true);
    assert.equal(Math.round(decoded.metrics.rmsInt16), 8000);
    assert.ok(Math.abs(decoded.metrics.peak - 8000 / 32768) < 1e-6);

    // Malformed frames: bad magic, bad version, bad direction, bad sampleRate, odd PCM length, empty payload.
    const badMagic = Buffer.from(encoded); badMagic[0] = 0x00;
    assert.equal(decodeAudioFrame(badMagic), null);
    const badVer = Buffer.from(encoded); badVer[2] = 9;
    assert.equal(decodeAudioFrame(badVer), null);
    const badDir = Buffer.from(encoded); badDir[3] = 2;
    assert.equal(decodeAudioFrame(badDir), null);
    const badRate = Buffer.from(encoded); badRate.writeUInt32LE(96000, 8);
    assert.equal(decodeAudioFrame(badRate), null);
    assert.equal(decodeAudioFrame(encoded.subarray(0, encoded.length - 1)), null);
    assert.equal(decodeAudioFrame(encoded.subarray(0, 12)), null);
    assert.deepEqual(measurePcm16(Buffer.alloc(0)), { sampleCount: 0, peak: 0, rmsInt16: 0, rmsNorm: 0 });
  });

  it("streams binary audio frames into CallSession with precomputed RMS", async () => {
    const seen: Array<{ len: number; rms?: number }> = [];
    const mock = createMockVendors();
    const server = createGatewayServer({
      config: loadConfig({ PORT: "0", MOCK_MODE: "1", METRICS_DIR: "" }),
      vendors: {
        stt: {
          openStream: () => ({
            sendAudio(pcm, rms) {
              seen.push({ len: pcm.byteLength, rms });
            },
            flush() {},
            close() {},
          }),
        },
        tts: mock.tts,
        translator: createTranslator({ primary: mock.primaryTranslator }),
      },
    });
    const { port } = await server.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: EXTENSION_ORIGIN } });
    try {
      await once(ws, "open");
      ws.send(JSON.stringify({ type: "call.start" }));
      ws.send(JSON.stringify({ type: "call.greeting_done" }));
      const pcm = Buffer.alloc(1280);
      for (let i = 0; i < 640; i++) pcm.writeInt16LE(4000, i * 2);
      ws.send(encodeAudioFrame({ direction: "stylist", seq: 1, sampleRate: 16000, pcm }));
      for (let i = 0; i < 100 && seen.length === 0; i++) await sleep(10);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.len, 1280);
      assert.equal(seen[0]!.rms, 4000);
    } finally {
      ws.close();
      await server.close();
    }
  });
});

describe("CallSession bug fixes", () => {
  it("persists segment costInr and costUsd on dispose() when disconnected mid-call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-dispose-cost-"));
    try {
      const mock = createMockVendors({ ttsLatencyMs: 0, translatorLatencyMs: 0 });
      const session = new CallSession({
        store,
        mockMode: true,
        metricsDir: dir,
        stt: mock.stt,
        tts: {
          async *synthesize({ onCost }) {
            onCost?.({ inr: 1.5, usd: 0.025 });
            yield { pcm16: Buffer.alloc(64), sampleRate: 24000, isFinal: true };
          },
        },
        translator: {
          async translate({ text, onCost }) {
            onCost?.({ inr: 0.75 });
            return { sourceText: text, translatedText: text, displayText: text, flags: [], durationMs: 1, fallbackUsed: false };
          },
        },
        emit: () => {},
        holdMs: 0,
      });
      await session.handleMessage({ type: "call.start" });
      await session.handleMessage({ type: "call.greeting_done" });
      await session.handleMessage({ type: "demo.inject", direction: "stylist", text: "Hello customer." });
      await session.dispose();

      const rows = readFileSync(join(dir, "metrics.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const callRow = rows.find((r) => r.type === "call");
      assert.ok(callRow);
      assert.equal(callRow.costInr, 2.25);
      assert.equal(callRow.costUsd, 0.025);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts ownerJustSaid cross-phone echoes in CallMetrics.loopDrops", async () => {
    const events: ServerEvent[] = [];
    const mock = createMockVendors({ ttsLatencyMs: 0, translatorLatencyMs: 0 });
    let t = 10_000;
    const session = new CallSession({
      store,
      mockMode: true,
      stt: mock.stt,
      tts: mock.tts,
      translator: {
        async translate({ text, direction }) {
          const out = direction === "stylist" ? "यह प्योर सिल्क है" : "This is pure silk";
          return { sourceText: text, translatedText: out, displayText: out, flags: [], durationMs: 1, fallbackUsed: false };
        },
      },
      emit: (e) => events.push(e),
      now: () => t,
      holdMs: 0,
    });
    await session.handleMessage({ type: "call.start", pair: { stylist: "en", shopper: "hi" } });
    await session.handleMessage({ type: "call.greeting_done" });
    await session.handleMessage({ type: "demo.inject", direction: "stylist", text: "This is pure silk" });
    t += 500;
    // 4 words (< loopGuard 7 and < isLiveEcho 5) so only ownerJustSaid catches this cross-phone echo.
    await session.handleMessage({ type: "demo.inject", direction: "shopper", text: "This is pure silk" });
    await session.handleMessage({ type: "call.end" });

    const dropped = events.find((e) => e.type === "turn.final" && e.direction === "shopper");
    assert.ok(dropped && dropped.type === "turn.final");
    assert.deepEqual(dropped.flags, ["loop_dropped"]);
    const summary = events.find((e) => e.type === "call.summary");
    assert.ok(summary && summary.type === "call.summary");
    assert.equal(summary.metrics.loopDrops, 1);
  });

  it("uses LRU eviction in CallRegistry so active calls survive 500 newer calls", () => {
    const reg = new CallRegistry(3);
    const active = reg.costFor("c0");
    active.inr = 9;
    reg.costFor("c1");
    reg.costFor("c2");
    // Touch c0 via parentCallId before inserting c3 -> c1 (oldest idle) should be evicted, not c0.
    const linked = reg.costFor("c0-reconnected", "c0");
    reg.costFor("c3");
    assert.equal(linked, active);
    assert.equal(reg.costFor("c0-again", "c0-reconnected"), active);
    assert.equal(reg.costFor("c1-check", "c1").inr, 0);
  });

  it("enforces single active call in hybrid/local mode even without tiers", async () => {
    const mock = createMockVendors();
    const report = { memory: { used: 1, total: 2 }, cpu: 1, disk: { used: 1, free: 2 }, downloads: [], lineMs: null, slow: false };
    const server = createGatewayServer({
      config: loadConfig({ PORT: "0", MOCK_MODE: "1", METRICS_DIR: "" }),
      vendors: { stt: mock.stt, tts: mock.tts, translator: createTranslator({ primary: mock.primaryTranslator }), computer: () => report },
    });
    const { port } = await server.start();
    const open = () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: EXTENSION_ORIGIN } });
      const events: ServerEvent[] = [];
      ws.on("message", (d) => events.push(JSON.parse(d.toString())));
      return { ws, events };
    };
    const first = open();
    const second = open();
    try {
      await Promise.all([once(first.ws, "open"), once(second.ws, "open")]);
      first.ws.send(JSON.stringify({ type: "call.start" }));
      for (let i = 0; i < 100 && !first.events.some((e) => e.type === "state" && e.callActive); i++) await sleep(10);
      second.ws.send(JSON.stringify({ type: "call.start" }));
      for (let i = 0; i < 100 && !second.events.some((e) => e.type === "notice" && e.code === "call_busy"); i++) await sleep(10);
      assert.ok(second.events.some((e) => e.type === "notice" && e.code === "call_busy"));
    } finally {
      first.ws.close();
      second.ws.close();
      await server.close();
    }
  });
});

describe("hosted gate hardening", () => {
  it("compares semver strictly and rejects malformed versions", () => {
    assert.equal(isOlderVersion("1.0.0", "1.0.0"), false);
    assert.equal(isOlderVersion("1.10.0", "1.2.0"), false);
    assert.equal(isOlderVersion("1.2.0", "1.10.0"), true);
    assert.equal(isOlderVersion("1.0.0-beta", "1.0.0"), true);
    assert.equal(isOlderVersion("1.0.0", "1.0.0-beta"), false);
    assert.equal(isOlderVersion("9", "1.0.0"), true);
    assert.equal(isOlderVersion("z", "1.0.0"), true);
    assert.equal(isOlderVersion("", "1.0.0"), true);
  });

  it("rate-limits pre-auth bursts per IP, caches vendors on reconnect, and enforces binary audio budgets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-gate-hardening-"));
    const accessFile = join(dir, "access.json");
    const client = { id: "asha", name: "Asha Sarees", keys: [] };
    const { key } = newKey(client, "laptop");
    writeAccess(accessFile, { clients: [client] });
    const config = loadConfig({ PORT: "0", MOCK_MODE: "1", METRICS_DIR: dir });
    let vendorBuilds = 0;
    const mock = createMockVendors({ ttsLatencyMs: 0, translatorLatencyMs: 0 });
    const gate = createGate({
      config,
      accessFile,
      maxAuthPerIp: 2,
      authWindowMs: 60_000,
      recheckMs: 500,
      log: () => {},
      vendorsFor: () => {
        vendorBuilds++;
        return { stt: mock.stt, tts: mock.tts, translator: createTranslator({ primary: mock.primaryTranslator }) };
      },
    });
    const server = createGatewayServer({ config, hosted: { admit: gate.admit, host: "127.0.0.1", origins: [EXTENSION_ORIGIN] } });
    const { port } = await server.start();
    const connectFrom = (ip: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: EXTENSION_ORIGIN, "x-forwarded-for": ip } });
      const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
      const msgs: any[] = [];
      ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
      return { ws, closed, msgs };
    };
    try {
      // Same key connecting twice from two distinct IPs reuses the cached VendorBundle.
      const c1 = connectFrom("198.51.100.1");
      await once(c1.ws, "open");
      c1.ws.send(JSON.stringify({ type: "auth", key, version: "1.0.0" }));
      for (let i = 0; i < 100 && !c1.msgs.some((m) => m.type === "session.ready"); i++) await sleep(10);

      const c2 = connectFrom("198.51.100.2");
      await once(c2.ws, "open");
      c2.ws.send(JSON.stringify({ type: "auth", key, version: "1.0.0" }));
      for (let i = 0; i < 100 && !c2.msgs.some((m) => m.type === "session.ready"); i++) await sleep(10);
      assert.equal(vendorBuilds, 1, "reconnecting key reuses cached VendorBundle");

      // Binary audio frames are deduplicated & rate-limited through allowAudioFrame.
      c2.ws.send(JSON.stringify({ type: "call.start", audioStreamId: "6f573215-f86d-456f-b331-a65c27f31965" }));
      const oneSecond = Buffer.alloc(32_000, 5);
      for (let seq = 1; seq <= 30; seq++) {
        c2.ws.send(encodeAudioFrame({ direction: "stylist", seq, sampleRate: 16000, pcm: oneSecond }));
      }
      assert.equal(await c2.closed, 1008, "binary audio flood closes with 1008");

      // Third auth attempt from the same rightmost (edge-proxy) IP within the window is rate-limited
      // even when the attacker spoofs random leftmost X-Forwarded-For values.
      const bad1 = connectFrom("10.0.0.1, 203.0.113.50");
      await once(bad1.ws, "open");
      bad1.ws.send(JSON.stringify({ type: "auth", key: "tc_bad", version: "1.0.0" }));
      assert.equal(await bad1.closed, 4003);

      const bad2 = connectFrom("10.0.0.2, 203.0.113.50");
      await once(bad2.ws, "open");
      bad2.ws.send(JSON.stringify({ type: "auth", key: "tc_bad", version: "1.0.0" }));
      assert.equal(await bad2.closed, 4003);

      const bad3 = connectFrom("10.0.0.3, 203.0.113.50");
      assert.equal(await bad3.closed, 1008, "third pre-auth attempt from same proxy-appended IP is rejected with 1008");
    } finally {
      gate.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("log rotation for metrics.jsonl and usage.jsonl", () => {
  it("rotates metrics.jsonl and usage.jsonl past maxBytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-rotate-"));
    try {
      const sample = {
        type: "call" as const,
        callId: "c1",
        storeId: "s1",
        startMs: 1,
        endMs: 2,
        pair: "hi-en",
        turns: 1,
        p50DelayMs: 100,
        p95DelayMs: 100,
        failedTurns: 0,
        loopDrops: 0,
      };
      appendMetricsBatch(dir, [sample], 50);
      appendMetricsBatch(dir, [{ ...sample, callId: "c2" }], 50);
      assert.equal(existsSync(join(dir, "metrics.old.jsonl")), true);
      assert.match(readFileSync(join(dir, "metrics.jsonl"), "utf8"), /"c2"/);

      appendUsage(dir, { client: "a", key: "k", start: "2026-01-01T00:00:00Z", seconds: 10 }, 20);
      appendUsage(dir, { client: "b", key: "k", start: "2026-01-01T00:01:00Z", seconds: 20 }, 20);
      assert.equal(existsSync(join(dir, "usage.old.jsonl")), true);
      assert.match(readFileSync(usageFile(dir), "utf8"), /"client":"b"/);

      // scripts/access.ts reads rotated usage.old.jsonl and deletes both rotated records & per-client metrics on remove.
      const { execFileSync } = await import("node:child_process");
      const accessPath = join(dir, "access.json");
      writeAccess(accessPath, { clients: [{ id: "a", name: "Asha", keys: [] }, { id: "b", name: "Bina", keys: [] }] });
      appendMetricsBatch(join(dir, "clients", "a"), [sample]);
      const usageOut = execFileSync(process.execPath, ["scripts/access.ts", "usage", "2026-01"], {
        env: { ...process.env, ACCESS_FILE: accessPath, METRICS_DIR: dir },
        encoding: "utf8",
      });
      assert.match(usageOut, /\ba\s+1\b/);
      assert.match(usageOut, /\bb\s+1\b/);
      execFileSync(process.execPath, ["scripts/access.ts", "remove", "a"], {
        env: { ...process.env, ACCESS_FILE: accessPath, METRICS_DIR: dir },
        encoding: "utf8",
      });
      assert.equal(existsSync(join(dir, "clients", "a")), false);
      assert.doesNotMatch(readFileSync(join(dir, "usage.old.jsonl"), "utf8"), /"client":"a"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("translator & Gemini commentary edge cases", () => {
  it("accepts identical short universal loanwords like OK/XL while still rejecting English sentences", () => {
    assert.equal(chatReply("OK", "OK", "hi"), "OK");
    assert.equal(chatReply("XL", "XL", "ta"), "XL");
    assert.throws(() => chatReply("This is OK.", "This is OK.", "hi"), /not translated/);
  });

  it("allows parenthetical product details in Gemini Live while still rejecting meta-commentary", async () => {
    const wss = new WebSocketServer({ port: 0 });
    await once(wss, "listening");
    const sockets: WebSocket[] = [];
    wss.on("connection", (ws) => {
      sockets.push(ws);
      ws.on("message", (d) => {
        const msg = JSON.parse(d.toString());
        if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
      });
    });
    const { port } = wss.address() as { port: number };
    const events: LiveEvent[] = [];
    const stream = createGeminiLiveTranslator({ apiKey: "k", url: `ws://127.0.0.1:${port}`, model: "gemini-3.8-live" }).open({
      source: "en",
      target: "hi",
      speaker: "stylist",
      speakerGender: "female",
      onEvent: (e) => events.push(e),
    });
    try {
      for (let i = 0; i < 100 && sockets.length === 0; i++) await sleep(10);
      const loud = Buffer.alloc(3200, 0x10);
      const pause = Buffer.alloc(3200);
      for (let i = 0; i < 5; i++) stream.sendAudio(loud);
      for (let i = 0; i < 8; i++) stream.sendAudio(pause);
      await sleep(30);
      const ws = sockets[0]!;
      ws.send(JSON.stringify({ serverContent: { inputTranscription: { text: "Five hundred including blouse" } } }));
      ws.send(JSON.stringify({ serverContent: { outputTranscription: { text: "पाँच सौ रुपये (ब्लाउज़ सहित)" } } }));
      ws.send(JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: loud.toString("base64") } }] } } }));
      ws.send(JSON.stringify({ serverContent: { generationComplete: true, turnComplete: true } }));
      for (let i = 0; i < 100 && !events.some((e) => e.type === "turn_end"); i++) await sleep(10);
      assert.equal(events.some((e) => e.type === "retract"), false);
      const end = events.find((e) => e.type === "turn_end");
      assert.ok(end && end.type === "turn_end");
      assert.equal(end.translatedText, "पाँच सौ रुपये (ब्लाउज़ सहित)");
    } finally {
      stream.close();
      for (const s of sockets) s.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});

describe("extension background.js silent-call and malformed-frame fixes", () => {
  it("restores own voice on fatal local stt_error and ignores malformed server JSON", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(wss, "listening");
    const { port } = wss.address() as { port: number };
    let serverSocket!: WebSocket;
    wss.on("connection", (ws) => {
      serverSocket = ws;
      ws.send(JSON.stringify({ type: "session.ready", mockMode: true, storeId: "s", version: "1.0.0", pair: store.pair }));
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString());
        if (msg.type === "call.start") ws.send(JSON.stringify({ type: "state", callId: "c1", callActive: true, status: "listening" }));
      });
    });

    const source = readFileSync("extension/background.js", "utf8");
    const received: any[] = [];
    const listeners: Array<(m: any) => void> = [];
    const timers: NodeJS.Timeout[] = [];
    const sockets: WebSocket[] = [];
    class FakeWs extends WebSocket {
      constructor() {
        super(`ws://127.0.0.1:${port}/ws`);
        sockets.push(this);
      }
    }
    const relayPort = {
      name: "call",
      postMessage: (m: any) => received.push(structuredClone(m)),
      onMessage: { addListener: (fn: (m: any) => void) => listeners.push(fn) },
      onDisconnect: { addListener: () => {} },
    };
    let onConnect!: (p: any) => void;
    vm.runInNewContext(source, {
      chrome: {
        runtime: {
          onConnect: { addListener: (fn: any) => (onConnect = fn) },
          getManifest: () => ({ version: "1.0.0" }),
          getURL: (p: string) => `chrome-extension://id/${p}`,
        },
        storage: {
          local: { get: async () => ({}), set: async () => {} },
          session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
          onChanged: { addListener: () => {} },
        },
      },
      WebSocket: FakeWs,
      atob: globalThis.atob,
      setTimeout: (fn: any, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); timers.push(t); return t; },
      setInterval: (fn: any, ms: number) => { const t = setInterval(fn, ms); t.unref?.(); timers.push(t); return t; },
      clearTimeout,
      clearInterval,
      Date,
    });
    try {
      onConnect(relayPort);
      await sleep(10);
      for (const fn of listeners) fn({ type: "window", kind: "tab" });
      for (const fn of listeners) fn({ type: "call", state: "connected", id: "call-1", muted: false });
      for (const fn of listeners) fn({ type: "set", customerLang: "hi", on: true });
      for (let i = 0; i < 100 && !received.some((m) => m.type === "state" && m.status === "live"); i++) await sleep(10);

      // Malformed server JSON and malformed page base64 audio must not crash the worker.
      serverSocket.send("{not valid json");
      for (const fn of listeners) fn({ type: "audio", from: "owner", pcm: "%%%not-base64%%%" });
      await sleep(20);
      assert.equal(received.findLast((m) => m.type === "state")?.status, "live");

      // Local STT fatal error must switch translation off and restore the owner's voice.
      serverSocket.send(JSON.stringify({
        type: "notice",
        level: "error",
        code: "stt_error",
        message: "Local recognition stopped. Restart the call.",
        direction: "shopper",
      }));
      for (let i = 0; i < 100 && received.findLast((m) => m.type === "state")?.on !== false; i++) await sleep(10);
      const lastState = received.findLast((m) => m.type === "state");
      assert.equal(lastState.on, false);
      assert.equal(lastState.problem, "Speech service isn't working");
      assert.equal(received.findLast((m) => m.type === "translate")?.on, false);
    } finally {
      timers.forEach((t) => clearTimeout(t));
      sockets.forEach((s) => s.terminate());
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});

describe("localWorker crash recovery and error diagnostics", () => {
  it("surfaces error class without leaking text, and automatically restarts after an unexpected mid-run crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-worker-restart-"));
    const fakeWorker = join(dir, "fake-worker.mjs");
    writeFileSync(
      fakeWorker,
      `import { createInterface } from "node:readline";
console.log(JSON.stringify({ ready: true, usage: { memory: 1234, cpuSeconds: 0.1 } }));
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.op === "boom") {
    console.log(JSON.stringify({ id: req.id, failed: true, error: "ValueError" }));
  } else if (req.op === "crash") {
    process.stderr.write("fatal internal error\\n");
    process.exit(2);
  } else {
    console.log(JSON.stringify({ id: req.id, result: "ok:" + req.op }));
  }
}
`,
    );
    const diagnostics: Array<{ kind: string; event: string; code?: number | null; error?: string }> = [];
    const w = localWorker("translation", dir, "", {
      command: { exe: process.execPath, args: [fakeWorker] },
      restartDelayMs: 20,
      maxRestarts: 2,
      onDiagnostic: (ev) => diagnostics.push(ev),
    });
    try {
      await w.started;
      const shared = new AbortController();
      for (let i = 0; i < 10; i++) {
        assert.equal(await w.request({ op: `hello-${i}` }, shared.signal), `ok:hello-${i}`);
      }
      assert.equal(getEventListeners(shared.signal, "abort").length, 0, "abort listeners must detach when jobs leave queue");

      // Job failure reports only exception class name via onDiagnostic, never secret text.
      await assert.rejects(w.request({ op: "boom", text: "SECRET_PRICE_99999" }), /unavailable/);
      assert.ok(diagnostics.some((d) => d.event === "job_failed" && d.error === "ValueError"));
      assert.doesNotMatch(JSON.stringify(diagnostics), /SECRET_PRICE_99999/);

      // Unexpected mid-run crash rejects in-flight request, then automatically restarts so the next request succeeds.
      await assert.rejects(w.request({ op: "crash" }), /unavailable/);
      for (let i = 0; i < 100 && !diagnostics.some((d) => d.event === "worker_restarted"); i++) await sleep(15);
      assert.ok(diagnostics.some((d) => d.event === "worker_exit" && d.code === 2));
      assert.ok(diagnostics.some((d) => d.event === "worker_restarted"));
      assert.equal(await w.request({ op: "after-restart" }), "ok:after-restart");
    } finally {
      w.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
