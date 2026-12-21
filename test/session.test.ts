import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadStoreConfig } from "../src/config.ts";
import { CallSession, type ServerEvent } from "../src/session.ts";
import { createMockVendors } from "../src/vendors/mock.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import type { TranslatorService, TtsProvider } from "../src/vendors/types.ts";

const store = loadStoreConfig("config/store.example.json");

function makeSession(opts?: {
  translator?: TranslatorService;
  tts?: TtsProvider;
  mockMode?: boolean;
  metricsDir?: string;
  turnTakingCapMs?: number;
}) {
  const events: ServerEvent[] = [];
  const mock = createMockVendors({ ttsLatencyMs: 0, translatorLatencyMs: 0 });
  const translator =
    opts?.translator ??
    createTranslator({
      primary: mock.primaryTranslator,
      fallback: mock.fallbackTranslator,
      timeoutMs: 2000,
      storeWords: store.storeWords,
    });
  const session = new CallSession({
    store,
    mockMode: opts?.mockMode ?? true,
    stt: mock.stt,
    tts: opts?.tts ?? mock.tts,
    translator,
    emit: (e) => events.push(e),
    metricsDir: opts?.metricsDir,
    turnTakingCapMs: opts?.turnTakingCapMs,
  });
  return { session, events, mock };
}

describe("CallSession", () => {
  it("keeps shopper direction closed until call.greeting_done", async () => {
    const { session, events } = makeSession();
    await session.handleMessage({ type: "call.start", shopperName: "లక్ష్మి" });
    assert.equal(session.getState().shopperOpen, false);

    // Shopper speaks before greeting finishes -> blocked!
    await session.handleMessage({
      type: "demo.inject",
      direction: "shopper",
      text: "నమస్కారం అండీ, వినిపిస్తుందా?",
    });
    assert.equal(
      events.some((e) => e.type === "turn.final"),
      false,
      "shopper turn must not be translated before greeting finishes",
    );
    assert.equal(
      events.some((e) => e.type === "notice" && e.code === "greeting_gate_blocked"),
      true,
    );

    // Greet keeps shopper closed until call.greeting_done
    await session.handleMessage({ type: "call.greet" });
    assert.equal(session.getState().shopperOpen, false);
    assert.equal(
      events.some((e) => e.type === "tts.audio" && e.isGreeting === true),
      true,
    );

    // Complete greeting -> shopper opens
    await session.handleMessage({ type: "call.greeting_done" });
    assert.equal(session.getState().shopperOpen, true);

    await session.handleMessage({
      type: "demo.inject",
      direction: "shopper",
      text: "నమస్కారం అండీ, వినిపిస్తుందా?",
    });
    assert.equal(
      events.some((e) => e.type === "turn.final" && e.direction === "shopper"),
      true,
    );

    await session.dispose();
  });

  it("emits chime immediately when stylist turn starts translating", async () => {
    const order: string[] = [];
    let releaseTranslate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseTranslate = r;
    });

    const slowTranslator: TranslatorService = {
      async translate(req) {
        order.push("translate_start");
        await gate;
        order.push("translate_end");
        return {
          sourceText: req.text,
          translatedText: "ఈ చీర ధర పద్దెనిమిది వేల ఐదు వందల రూపాయలు",
          displayText: "ఈ చీర ధర ₹18,500",
          numbers: [{ id: "N1", source: "18500", value: 18500, currency: true }],
          flags: [],
          durationMs: 25,
          fallbackUsed: false,
        };
      },
    };

    const events: ServerEvent[] = [];
    const mock = createMockVendors({ ttsLatencyMs: 0 });
    const session = new CallSession({
      store,
      mockMode: true,
      stt: mock.stt,
      tts: mock.tts,
      translator: slowTranslator,
      emit: (e) => {
        if (e.type === "chime") order.push("chime");
        if (e.type === "turn.final") order.push("turn.final");
        events.push(e);
      },
    });

    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greeting_done" });

    const pending = session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "इस साड़ी की कीमत ₹18,500 है",
    });

    // Chime must already be emitted BEFORE translate resolves!
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(order.includes("chime"), "chime should fire before translation completes");
    assert.ok(
      order.indexOf("chime") < order.indexOf("translate_end") ||
        !order.includes("translate_end"),
    );
    assert.equal(order.includes("turn.final"), false);

    releaseTranslate();
    await pending;
    assert.ok(order.indexOf("chime") < order.indexOf("turn.final"));

    await session.dispose();
  });

  it("handles say-again on short shopper finals without translating", async () => {
    let translateCalls = 0;
    const countingTranslator: TranslatorService = {
      async translate(req) {
        translateCalls++;
        return {
          sourceText: req.text,
          translatedText: req.direction === "stylist" ? "ఈ చీర చాలా బాగుంది" : "हाँ जी",
          displayText: req.direction === "stylist" ? "ఈ చీర చాలా బాగుంది" : "हाँ जी",
          numbers: [],
          flags: [],
          durationMs: 5,
          fallbackUsed: false,
        };
      },
    };

    const { session, events } = makeSession({ translator: countingTranslator });
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greeting_done" });

    // First stylist line so there is Telugu audio to replay
    await session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "यह साड़ी बहुत सुंदर है",
    });
    assert.equal(translateCalls, 1);

    events.length = 0;
    await session.handleMessage({
      type: "demo.inject",
      direction: "shopper",
      text: "మళ్ళీ చెప్పండి",
    });
    assert.equal(translateCalls, 1, "say-again must NOT call translator");
    assert.equal(
      events.some((e) => e.type === "chime" && e.reason === "say_again"),
      true,
    );
    assert.equal(
      events.some((e) => e.type === "tts.audio" && e.isRepeat === true),
      true,
    );
    assert.equal(
      events.some((e) => e.type === "turn.final" && e.flags.includes("say_again")),
      true,
    );

    // Longer sentence containing phrase MUST translate normally
    await session.handleMessage({
      type: "demo.inject",
      direction: "shopper",
      text: "ఆ చీర ధర ఎంత అని మళ్ళీ చెప్పండి అండీ",
    });
    assert.equal(translateCalls, 2, "longer sentence containing say-again must translate");

    await session.dispose();
  });

  it("drops echoed transcripts via loop guards in both directions", async () => {
    const fixedTranslator: TranslatorService = {
      async translate(req) {
        return {
          sourceText: req.text,
          translatedText:
            req.direction === "stylist"
              ? "ఈ పట్టు చీర పద్దెనిమిది వేల రూపాయలు"
              : "इस रेशम साड़ी की कीमत अठारह हज़ार है",
          displayText:
            req.direction === "stylist"
              ? "ఈ పట్టు చీర ₹18,000"
              : "इस रेशम साड़ी की कीमत ₹18,000 है",
          numbers: [],
          flags: [],
          durationMs: 5,
          fallbackUsed: false,
        };
      },
    };

    const { session, events } = makeSession({ translator: fixedTranslator });
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greeting_done" });

    // Stylist speaks -> Telugu played to shopper
    await session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "यह साड़ी बहुत अच्छी है",
    });
    // Shopper echoes back the exact Telugu line -> dropped!
    await session.handleMessage({
      type: "demo.inject",
      direction: "shopper",
      text: "ఈ పట్టు చీర పద్దెనిమిది వేల రూపాయలు",
    });

    assert.equal(
      events.some(
        (e) =>
          e.type === "turn.final" &&
          e.direction === "shopper" &&
          e.flags.includes("loop_dropped"),
      ),
      true,
    );

    await session.handleMessage({ type: "call.end" });
    const summary = events.find((e) => e.type === "call.summary");
    assert.ok(summary && summary.type === "call.summary");
    assert.equal(summary.metrics.loopDrops, 1);

    await session.dispose();
  });

  it("holds Telugu playback while shopper is speaking up to cap and merges lines", async () => {
    const spokenTexts: string[] = [];
    const trackingTts: TtsProvider = {
      async *synthesize(opts) {
        spokenTexts.push(opts.text);
        yield { pcm16: Buffer.alloc(480), sampleRate: 24000, isFinal: true };
      },
      async ping() {
        return 1;
      },
    };
    const echoTranslator: TranslatorService = {
      async translate(req) {
        return {
          sourceText: req.text,
          translatedText: req.text,
          displayText: req.text,
          numbers: [],
          flags: [],
          durationMs: 2,
          fallbackUsed: false,
        };
      },
    };

    const { session } = makeSession({
      translator: echoTranslator,
      tts: trackingTts,
      turnTakingCapMs: 80,
    });
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greeting_done" });

    // Shopper starts speaking (partial keeps shopperSpeaking = true)
    await session.handleMessage({
      type: "demo.inject",
      direction: "shopper",
      text: "అంటే...",
      final: false,
    });

    // Two stylist lines arrive while shopper is speaking -> queued & merged!
    await session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "पहली लाइन",
    });
    await session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "दूसरी लाइन",
    });

    assert.equal(spokenTexts.length, 0, "should wait while shopper is speaking");

    // Wait past cap -> flushed merged as a single utterance
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(spokenTexts.length, 1);
    assert.equal(spokenTexts[0], "पहली लाइन दूसरी लाइन");

    await session.dispose();
  });

  it("drops context and shopper name on call.end and persists non-PII metrics only", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-metrics-"));
    try {
      const seenContexts: number[] = [];
      const spyTranslator: TranslatorService = {
        async translate(req) {
          seenContexts.push(req.context.length);
          return {
            sourceText: req.text,
            translatedText: "అనువాదం",
            displayText: "అనువాదం",
            numbers: [],
            flags: [],
            durationMs: 4,
            fallbackUsed: false,
          };
        },
      };

      const { session, events } = makeSession({
        translator: spyTranslator,
        metricsDir: tmpDir,
      });

      const secretName = "పద్మావతిసీక్రెట్";
      const secretLine = "SECRET_UTTERANCE_NEVER_PERSIST";

      await session.handleMessage({ type: "call.start", shopperName: secretName });
      await session.handleMessage({ type: "call.greeting_done" });

      for (let i = 0; i < 4; i++) {
        await session.handleMessage({
          type: "demo.inject",
          direction: "stylist",
          text: `${secretLine}_${i}`,
        });
      }
      // Context window capped at 3 turns
      assert.deepEqual(seenContexts, [0, 1, 2, 3]);

      await session.handleMessage({ type: "call.end" });

      const summary = events.find((e) => e.type === "call.summary");
      assert.ok(summary && summary.type === "call.summary");
      assert.ok(summary.thankYouText.includes(secretName));
      assert.equal(summary.metrics.type, "call");
      assert.equal(summary.metrics.turns, 4);

      const jsonl = readFileSync(join(tmpDir, "metrics.jsonl"), "utf8");
      assert.equal(jsonl.includes(secretName), false, "shopper name must never be persisted");
      assert.equal(jsonl.includes(secretLine), false, "transcript text must never be persisted");

      // Starting a new call must have empty context (previous call dropped)
      await session.handleMessage({ type: "call.start" });
      await session.handleMessage({ type: "call.greeting_done" });
      await session.handleMessage({
        type: "demo.inject",
        direction: "stylist",
        text: "नई कॉल",
      });
      assert.equal(seenContexts[4], 0, "context must be cleared on call.end");

      await session.dispose();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects demo.inject when mockMode is false", async () => {
    const { session, events } = makeSession({ mockMode: false });
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greeting_done" });
    await session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "hello",
    });
    assert.equal(
      events.some((e) => e.type === "notice" && e.code === "demo_disabled"),
      true,
    );
    assert.equal(
      events.some((e) => e.type === "turn.final"),
      false,
    );
    await session.dispose();
  });

  it("drops in-flight translation cleanly on call.end with no post-end error, audio, or status leak", async () => {
    let releaseTranslate!: () => void;
    let ttsCalled = false;
    const slowTranslator: TranslatorService = {
      async translate(req) {
        await new Promise<void>((r) => {
          releaseTranslate = r;
          req.signal?.addEventListener("abort", () => r(), { once: true });
        });
        return {
          sourceText: req.text,
          translatedText: "should not play",
          displayText: "should not play",
          numbers: [],
          flags: req.signal?.aborted ? ["failed"] : [],
          durationMs: 10,
          fallbackUsed: false,
        };
      },
    };
    const spyTts: TtsProvider = {
      async *synthesize() {
        ttsCalled = true;
        yield { pcm16: Buffer.alloc(4), sampleRate: 24000, isFinal: true };
      },
    };

    const { session, events } = makeSession({ translator: slowTranslator, tts: spyTts });
    await session.handleMessage({ type: "call.start", shopperName: "లక్ష్మి" });
    await session.handleMessage({ type: "call.greeting_done" });

    const inFlight = session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "इसकी कीमत बताती हूँ",
    });

    await session.handleMessage({ type: "call.end" });
    const eventsAtEnd = events.length;
    releaseTranslate();
    await inFlight;

    const afterEnd = events.slice(eventsAtEnd);
    assert.equal(afterEnd.some((e) => e.type === "notice" && e.code === "translation_failed"), false);
    assert.equal(afterEnd.some((e) => e.type === "turn.final"), false);
    assert.equal(afterEnd.some((e) => e.type === "state" && e.status === "your_turn"), false);
    assert.equal(ttsCalled, false);
    assert.equal(session.getState().callActive, false);
    await session.dispose();
  });

  it("cancels both concurrent shopper and stylist translations on call.stop_voice without false errors", async () => {
    const abortedDirs: string[] = [];
    let releaseAll!: () => void;
    const gate = new Promise<void>((r) => {
      releaseAll = r;
    });

    const slowTranslator: TranslatorService = {
      async translate(req) {
        await new Promise<void>((r) => {
          void gate.then(r);
          req.signal?.addEventListener(
            "abort",
            () => {
              abortedDirs.push(req.direction);
              r();
            },
            { once: true },
          );
        });
        return {
          sourceText: req.text,
          translatedText: "x",
          displayText: "x",
          numbers: [],
          flags: req.signal?.aborted ? ["failed"] : [],
          durationMs: 10,
          fallbackUsed: false,
        };
      },
    };

    const { session, events } = makeSession({ translator: slowTranslator });
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greeting_done" });

    const p1 = session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "यह साड़ी बहुत सुंदर है",
    });
    const p2 = session.handleMessage({
      type: "demo.inject",
      direction: "shopper",
      text: "దీని ధర ఎంత అండీ?",
    });

    await session.handleMessage({ type: "call.stop_voice" });
    releaseAll();
    await Promise.all([p1, p2]);

    assert.deepEqual(abortedDirs.sort(), ["shopper", "stylist"]);
    assert.equal(events.some((e) => e.type === "notice" && e.code === "translation_failed"), false);
    assert.equal(events.some((e) => e.type === "turn.final" && e.flags.includes("failed")), false);
    await session.dispose();
  });

  it("isolates a new call.start from an old call's in-flight translation", async () => {
    let releaseOld!: () => void;
    let calls = 0;
    const translator: TranslatorService = {
      async translate(req) {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((r) => {
            releaseOld = r;
          });
          return {
            sourceText: req.text,
            translatedText: "OLD_CALL_LEAK",
            displayText: "OLD_CALL_LEAK",
            numbers: [],
            flags: [],
            durationMs: 5,
            fallbackUsed: false,
          };
        }
        return {
          sourceText: req.text,
          translatedText: "NEW_CALL_OK",
          displayText: "NEW_CALL_OK",
          numbers: [],
          flags: [],
          durationMs: 5,
          fallbackUsed: false,
        };
      },
    };

    const { session, events } = makeSession({ translator });
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greeting_done" });

    const oldTurn = session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "old call line",
    });

    // Restart call while old translation resolves normally (simulating resolve race)
    await session.handleMessage({ type: "call.start" });
    releaseOld();
    await oldTurn;

    assert.equal(
      events.some((e) => e.type === "turn.final" && e.translatedText === "OLD_CALL_LEAK"),
      false,
    );
    assert.equal(session.getState().status, "idle");
    assert.equal(session.getState().shopperOpen, false);
    await session.dispose();
  });

  it("persists non-PII metrics on dispose() when disconnected mid-call", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-dispose-metrics-"));
    try {
      const { session } = makeSession({ metricsDir: tmpDir });
      await session.handleMessage({ type: "call.start", shopperName: "రమ" });
      await session.handleMessage({ type: "call.greeting_done" });
      await session.handleMessage({
        type: "demo.inject",
        direction: "stylist",
        text: "इसकी कीमत अठारह हज़ार पाँच सौ रुपये है।",
      });

      // Disconnect without call.end (e.g. 55-min reconnect or network blip)
      await session.dispose();

      const jsonl = readFileSync(join(tmpDir, "metrics.jsonl"), "utf8");
      const lines = jsonl.trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(lines.some((l) => l.type === "call" && l.turns === 1), true);
      assert.equal(lines.some((l) => l.type === "turn"), true);
      assert.equal(jsonl.includes("రమ"), false);
      assert.equal(jsonl.includes("अठारह"), false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("drains the first turn of a new call even when the old call's translator ignores abort", async () => {
    let releaseOld!: () => void;
    let calls = 0;
    const translator: TranslatorService = {
      async translate(req) {
        calls += 1;
        if (calls === 1) {
          // Deliberately ignore req.signal (mirrors async vertexToken() before fetch).
          await new Promise<void>((r) => {
            releaseOld = r;
          });
          return {
            sourceText: req.text,
            translatedText: "OLD_IGNORED_ABORT",
            displayText: "OLD_IGNORED_ABORT",
            numbers: [],
            flags: [],
            durationMs: 10,
            fallbackUsed: false,
          };
        }
        return {
          sourceText: req.text,
          translatedText: "NEW_CALL_FIRST_TURN",
          displayText: "NEW_CALL_FIRST_TURN",
          numbers: [],
          flags: [],
          durationMs: 10,
          fallbackUsed: false,
        };
      },
    };

    const { session, events } = makeSession({ translator });
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greeting_done" });

    const oldTurn = session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "old call line",
    });

    // Restart while old turn is still blocked inside translate()
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greeting_done" });

    await session.handleMessage({
      type: "demo.inject",
      direction: "stylist",
      text: "new call first line",
    });

    assert.equal(
      events.some((e) => e.type === "turn.final" && e.translatedText === "NEW_CALL_FIRST_TURN"),
      true,
      "first turn of new call must not be stranded by stale flushingDirection",
    );

    releaseOld();
    await oldTurn;
    assert.equal(
      events.some((e) => e.type === "turn.final" && e.translatedText === "OLD_IGNORED_ABORT"),
      false,
    );
    await session.dispose();
  });

  it("links reconnected call metrics to the original call via parentCallId", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-parent-id-"));
    try {
      const { session, events } = makeSession({ metricsDir: tmpDir });
      await session.handleMessage({ type: "call.start", parentCallId: "call-orig1234" });
      await session.handleMessage({ type: "call.greeting_done" });
      await session.handleMessage({ type: "call.end" });

      const summary = events.find((e) => e.type === "call.summary");
      assert.ok(summary && summary.type === "call.summary");
      assert.equal(summary.metrics.parentCallId, "call-orig1234");
      assert.notEqual(summary.metrics.callId, "call-orig1234");

      const jsonl = readFileSync(join(tmpDir, "metrics.jsonl"), "utf8");
      const record = JSON.parse(jsonl.trim().split("\n")[0]!) as { parentCallId?: string };
      assert.equal(record.parentCallId, "call-orig1234");
      await session.dispose();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

