import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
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
  holdMs?: number;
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
    holdMs: opts?.holdMs ?? 0, // most lines here end on a number or a letter, which would wait for more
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

  it("passes on a customer's \"I didn't get it\" to the owner, and answers nothing by itself", async () => {
    const { session, events } = makeSession({ translator: {
      async translate({ text }) {
        const said = text === "समझ नहीं आया" ? "I didn't understand" : "यह साड़ी सुंदर है";
        return { sourceText: text, translatedText: said, displayText: said, numbers: [], flags: [], durationMs: 1, fallbackUsed: false };
      },
    } });
    await session.handleMessage({ type: "call.start", pair: { shopper: "hi", stylist: "en" } });
    await session.handleMessage({ type: "call.greeting_done" });
    await session.handleMessage({ type: "demo.inject", direction: "stylist", text: "This saree is beautiful" });
    events.length = 0;
    await session.handleMessage({ type: "demo.inject", direction: "shopper", text: "समझ नहीं आया" });
    const audio = events.filter((e) => e.type === "tts.audio");
    assert.deepEqual([...new Set(audio.map((e) => `${e.direction}: ${e.text}`))], ["stylist: I didn't understand"]);
    await session.dispose();
  });

  it("drops echoed transcripts via loop guards in both directions", async () => {
    const fixedTranslator: TranslatorService = {
      async translate(req) {
        return {
          sourceText: req.text,
          translatedText:
            req.direction === "stylist"
              ? "ఈ పట్టు చీర చాలా బాగుంది, ధర పద్దెనిమిది వేల రూపాయలు"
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
    await session.handleMessage({ type: "call.greet" });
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
      text: "ఈ పట్టు చీర చాలా బాగుంది, ధర పద్దెనిమిది వేల రూపాయలు",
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
    await session.handleMessage({ type: "call.greet" });
    await session.handleMessage({ type: "call.greeting_done" });
    spokenTexts.length = 0;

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
    await session.handleMessage({ type: "call.greet" });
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

  const quiet: TtsProvider = {
    async *synthesize() {
      yield { pcm16: Buffer.alloc(480), sampleRate: 24000, isFinal: true };
    },
  };
  const say = (session: CallSession, direction: "shopper" | "stylist", text: string) =>
    session.handleMessage({ type: "demo.inject", direction, text });
  const codes = (events: ServerEvent[]) => events.flatMap((e) => (e.type === "notice" ? [e.code] : []));
  const alerts = (events: ServerEvent[]) => events.filter((e) => e.type === "tick" && e.kind === "alert").length;

  it("speaks nothing and alerts the owner when every translation has a wrong price", async () => {
    const translator = createTranslator({
      primary: { name: "p", kind: "llm", unavailable: () => null, translate: async () => "कीमत पाँच हज़ार रुपये" },
      fallback: { name: "f", kind: "mt", unavailable: () => null, translate: async () => "ठीक है" },
    });
    const { session, events } = makeSession({ translator });
    await session.handleMessage({ type: "call.start", pair: { shopper: "hi", stylist: "en" } });
    await say(session, "stylist", "500 rupees");
    assert.equal(events.some((e) => e.type === "tts.audio"), false);
    assert.deepEqual(events.filter((e) => e.type === "notice"), [
      { type: "notice", level: "error", code: "translation_failed", message: "Please say that again.", direction: "stylist", reason: "number" },
    ]);
    assert.equal(alerts(events), 1);
    await session.dispose();
  });

  it("opens the customer's side as soon as the extension says so, with no greeting", async () => {
    const { session, events } = makeSession({ tts: quiet });
    const send = (m: Parameters<CallSession["handleMessage"]>[0]) => session.handleMessage(m);
    const open = () => session.getState().shopperOpen;
    await send({ type: "call.start", pair: { shopper: "hi", stylist: "en" } });
    assert.equal(open(), false);
    await send({ type: "call.greeting_done" });
    assert.equal(open(), true);
    await send({ type: "call.start", pair: { shopper: "ta", stylist: "en" }, parentCallId: session.getState().callId! });
    assert.equal(open(), false, "each session opens again");
    await send({ type: "call.greeting_done" });
    assert.equal(open(), true);
    assert.deepEqual(codes(events), []);
    await session.dispose();
  });

  it("a service that is down is not reported as a number problem", async () => {
    const down = async () => { throw new Error("HTTP 503"); };
    const translator = createTranslator({ primary: { name: "p", kind: "llm", unavailable: () => null, translate: down } });
    const { session, events } = makeSession({ translator });
    await session.handleMessage({ type: "call.start", pair: { shopper: "hi", stylist: "en" } });
    await say(session, "stylist", "500 rupees");
    const notice = events.find((e) => e.type === "notice");
    assert.ok(notice?.type === "notice" && notice.code === "translation_failed" && notice.reason === undefined);
    await session.dispose();
  });

  /** Translates each line to itself, when told to. */
  const heldTranslator = () => {
    const release = new Map<string, () => void>();
    const translator: TranslatorService = {
      async translate({ text }) {
        await new Promise<void>((r) => release.set(text, r));
        return { sourceText: text, translatedText: text, displayText: text, numbers: [], flags: [], durationMs: 1, fallbackUsed: false };
      },
    };
    return { translator, release };
  };
  const spokenIn = (events: ServerEvent[]) => events.flatMap((e) => (e.type === "tts.audio" && e.isFinal && !e.isGreeting ? [e.text] : []));
  const settle = () => new Promise((r) => setTimeout(r, 10));

  it("call.stop_voice also drops the lines that wait behind the one being translated", async () => {
    const { translator, release } = heldTranslator();
    const { session, events } = makeSession({ translator, tts: quiet });
    await session.handleMessage({ type: "call.start" });
    const first = say(session, "stylist", "first");
    await say(session, "stylist", "second");
    await session.handleMessage({ type: "call.stop_voice" });
    release.get("first")!();
    await first;
    await settle();
    assert.deepEqual([...release.keys()], ["first"], "the second is not even translated");
    const third = say(session, "stylist", "third");
    release.get("third")!();
    await third;
    assert.deepEqual(spokenIn(events), ["third"]);
    await session.dispose();
  });

  it("plays lines to one listener in the order they were said", async () => {
    const translator: TranslatorService = {
      translate: async ({ text }) => ({ sourceText: text, translatedText: text, displayText: text, numbers: [], flags: [], durationMs: 1, fallbackUsed: false }),
    };
    const slowFirst: TtsProvider = {
      async *synthesize({ text }) {
        if (text === "first") await settle();
        yield { pcm16: Buffer.alloc(480), sampleRate: 24000, isFinal: false };
        yield { pcm16: Buffer.alloc(480), sampleRate: 24000, isFinal: true };
      },
    };
    const { session, events } = makeSession({ translator, tts: slowFirst, turnTakingCapMs: 20 });
    const send = (m: Parameters<CallSession["handleMessage"]>[0]) => session.handleMessage(m);
    await send({ type: "call.start" });
    await send({ type: "call.greet" });
    await send({ type: "call.greeting_done" });
    const talk = () => send({ type: "demo.inject", direction: "shopper", text: "hm", final: false });

    // The first waits for the customer to finish; the second comes when they have.
    await talk();
    await say(session, "stylist", "first");
    await say(session, "shopper", "I see");
    await say(session, "stylist", "second");
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(spokenIn(events).filter((t) => t !== "I see"), ["first second"]);

    // The first is still being made when the second and a repeat are ready.
    events.length = 0;
    const lines = [say(session, "stylist", "first"), send({ type: "call.repeat" })];
    await Promise.all(lines);
    await settle();
    const ids = events.flatMap((e) => (e.type === "tts.audio" ? [`${e.text}${e.isRepeat ? " again" : ""}`] : []));
    assert.equal(ids.filter((id, k) => id !== ids[k - 1]).length, new Set(ids).size, `mixed: ${ids}`);
    await session.dispose();
  });

  it("doesn't count a failed or a silent greeting", async () => {
    const failing: TtsProvider = { synthesize: () => { throw new Error("HTTP 500"); } };
    const silent: TtsProvider = {
      async *synthesize() {
        yield { pcm16: Buffer.alloc(0), sampleRate: 24000, isFinal: true };
      },
    };
    for (const tts of [failing, silent]) {
      const { session, events } = makeSession({ tts });
      await session.handleMessage({ type: "call.start" });
      await session.handleMessage({ type: "call.greet" });
      assert.deepEqual(codes(events), ["greeting_tts_failed"]);
      await session.dispose();
    }
  });

  it("recovers when the voice service hangs", async (t) => {
    let hang = true;
    const tts: TtsProvider = {
      async *synthesize() {
        if (hang) await new Promise(() => {}); // ignores its signal too
        yield { pcm16: Buffer.alloc(480), sampleRate: 24000, isFinal: true };
      },
    };
    const { session, events, mock } = makeSession({ tts });
    await session.handleMessage({ type: "call.start" });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = say(session, "stylist", "यह साड़ी बहुत सुंदर है");
    for (let i = 0; i < 50 && !events.some((e) => e.type === "turn.final"); i++) await flushed(t);
    // More lines than may wait: the oldest are given up, and the owner is told.
    for (let i = 0; i < 10; i++) mock.inject("stylist", `line ${"abcdefghij"[i]}`, { partial: false, emitVad: false });
    assert.equal(codes(events).filter((c) => c === "translation_failed").length, 2);
    hang = false;
    t.mock.timers.tick(5000);
    for (let i = 0; i < 50 && !events.some((e) => e.type === "tts.audio"); i++) await flushed(t);
    t.mock.timers.reset();
    await first;
    assert.equal(codes(events).filter((c) => c === "voice_failed").length, 1);
    assert.equal(events.some((e) => e.type === "tts.audio"), true, "the next line is spoken");
    await session.dispose();
  });

  it("drops what is under way when paused, and works again afterwards", async () => {
    let release = () => {};
    let calls = 0;
    const translator: TranslatorService = {
      async translate(req) {
        if (++calls === 1) await new Promise<void>((r) => (release = r)); // ignores its signal
        return { sourceText: req.text, translatedText: req.text, displayText: req.text, numbers: [], flags: [], durationMs: 1, fallbackUsed: false };
      },
    };
    const { session, events } = makeSession({ translator, tts: quiet });
    await session.handleMessage({ type: "call.start" });
    const first = say(session, "stylist", "first line");
    await say(session, "stylist", "waiting line");
    await session.handleMessage({ type: "call.pause", paused: true });
    const before = events.length;
    await session.handleMessage({ type: "call.pause", paused: false });
    await say(session, "stylist", "after the pause");
    release();
    await first;
    const finals = events.slice(before).flatMap((e) => (e.type === "turn.final" ? [e.sourceText] : []));
    assert.deepEqual(finals, ["after the pause"]);
    await session.dispose();
  });

  it("tells the owner when a line that waited for the customer, or a repeat, gets no voice", async () => {
    let fail = false;
    const tts: TtsProvider = {
      async *synthesize(o) {
        if (fail) throw new Error("HTTP 500");
        yield* quiet.synthesize(o);
      },
    };
    const { session, events } = makeSession({ tts, turnTakingCapMs: 20 });
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "call.greet" });
    await session.handleMessage({ type: "call.greeting_done" });
    fail = true;
    await session.handleMessage({ type: "demo.inject", direction: "shopper", text: "అంటే", final: false });
    await say(session, "stylist", "यह साड़ी बहुत सुंदर है");
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(codes(events), ["voice_failed"]);
    assert.equal(alerts(events), 1);
    await session.handleMessage({ type: "call.end" });
    const summary = events.find((e) => e.type === "call.summary");
    assert.ok(summary?.type === "call.summary");
    await session.dispose();
  });
});

/** Lets promises settle while setTimeout is mocked. */
const flushed = (t: TestContext) => {
  t.mock.timers.tick(0);
  return new Promise((r) => setImmediate(r));
};

describe("whole lines and unclear prices", () => {
  const spoken = (events: ServerEvent[]) => events.flatMap((e) => (e.type === "turn.final" ? [e] : []));

  it("joins a price cut in two by a pause, and speaks it once", async () => {
    const { session, events, mock } = makeSession({ holdMs: 30 });
    await session.handleMessage({ type: "call.start" });
    mock.inject("stylist", "ఈ చీర ధర రెండు వేల", { partial: false, emitVad: false });
    mock.inject("stylist", "ఎనిమిది వందల రూపాయలు.", { partial: false, emitVad: false });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const turns = spoken(events);
    assert.equal(turns.length, 1);
    assert.match(turns[0].sourceText, /2,800/);
    await session.dispose();
  });

  it("speaks an unfinished line when nothing follows", async () => {
    const { session, events, mock } = makeSession({ holdMs: 30 });
    await session.handleMessage({ type: "call.start" });
    mock.inject("stylist", "I can send it but", { partial: false, emitVad: false });
    assert.equal(spoken(events).length, 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(spoken(events).length, 1);
    await session.dispose();
  });

  it("forgets a held line when the call ends", async () => {
    const { session, events, mock } = makeSession({ holdMs: 30 });
    await session.handleMessage({ type: "call.start" });
    mock.inject("stylist", "I can send it but", { partial: false, emitVad: false });
    await session.handleMessage({ type: "call.end" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(spoken(events).length, 0);
    await session.dispose();
  });

  it("says a price that can be read in two ways as it was heard, and tells the owner to check it", async () => {
    const { session, events } = makeSession();
    await session.handleMessage({ type: "call.start" });
    await session.handleMessage({ type: "demo.inject", direction: "stylist", text: "దీని చివరి ధర ఫోర్ ఫైవ్" });
    assert.ok(spoken(events)[0].flags.includes("check_number"));
    assert.ok(events.some((e) => e.type === "notice" && e.code === "check_number"));
    assert.equal(events.some((e) => e.type === "tts.audio"), true);
    await session.dispose();
  });
});

describe("the owner's own English coming back on the customer's side", () => {
  const giving = (text: string): TranslatorService => ({
    async translate(req) {
      return { sourceText: req.text, translatedText: text, displayText: text, numbers: [], flags: [], durationMs: 1, fallbackUsed: false };
    },
  });
  const run = async (heard: string, translation: string) => {
    const { session, events } = makeSession({ translator: giving(translation) });
    await session.handleMessage({ type: "call.start", pair: { shopper: "hi", stylist: "en" } });
    await session.handleMessage({ type: "call.greeting_done" });
    await session.handleMessage({ type: "demo.inject", direction: "shopper", text: heard });
    await session.dispose();
    return events;
  };

  it("is not spoken again, also when a few words of it were heard differently", async () => {
    for (const heard of ["Can you hear me now?", "Can you hear men ow?"]) {
      const { session, events } = makeSession({ translator: giving(heard) });
      await session.handleMessage({ type: "call.start", pair: { shopper: "hi", stylist: "en" } });
      await session.handleMessage({ type: "call.greeting_done" });
      await Promise.all([
        session.handleMessage({ type: "demo.inject", direction: "stylist", text: "Can you hear me now?" }),
        session.handleMessage({ type: "demo.inject", direction: "shopper", text: heard }),
      ]);
      await session.dispose();
      assert.ok(events.some((e) => e.type === "notice" && e.code === "loop_dropped"), heard);
      assert.equal(events.some((e) => e.type === "tts.audio" && e.direction === "stylist"), false);
    }
  });

  it("is told from a thank you that both of them say", async () => {
    const { session, events } = makeSession({ translator: giving("Okay, thank you.") });
    await session.handleMessage({ type: "call.start", pair: { shopper: "hi", stylist: "en" } });
    await session.handleMessage({ type: "call.greeting_done" });
    await session.handleMessage({ type: "demo.inject", direction: "stylist", text: "Okay, thank you." });
    await new Promise((r) => setTimeout(r, 5));
    await session.handleMessage({ type: "demo.inject", direction: "shopper", text: "Okay, thank you." });
    await session.dispose();
    assert.ok(events.some((e) => e.type === "tts.audio" && e.direction === "stylist"));
  });

  it("is told from a customer who says something in English", async () => {
    for (const line of ["Okay", "Can you send me a photo?"]) {
      const events = await run(line, line);
      assert.ok(events.some((e) => e.type === "tts.audio" && e.direction === "stylist"), line);
    }
  });

  it("is not spoken when it was written in the customer's letters", async () => {
    const said = "It is pure silk and all handwork.";
    const { session, events } = makeSession({ translator: giving(said) });
    await session.handleMessage({ type: "call.start", pair: { shopper: "hi", stylist: "en" } });
    await session.handleMessage({ type: "call.greeting_done" });
    // The customer's phone hears the owner as they speak, before our translation can be played.
    await Promise.all([
      session.handleMessage({ type: "demo.inject", direction: "stylist", text: said }),
      session.handleMessage({ type: "demo.inject", direction: "shopper", text: "इट इज़ प्योर सिल्क एंड ऑल हैंडवर्क।" }),
    ]);
    await session.dispose();
    assert.ok(events.some((e) => e.type === "turn.final" && e.direction === "shopper" && e.flags.includes("loop_dropped")));
  });

  it("does not hold back the customer's language written in Latin letters", async () => {
    const events = await run("Haan, boliye.", "Yes, go ahead.");
    assert.ok(events.some((e) => e.type === "tts.audio"));
  });
});

describe("call failure simulations", () => {
  const identity: TranslatorService = {
    async translate({ text }) {
      return { sourceText: text, translatedText: text, displayText: text, numbers: [], flags: [], durationMs: 0, fallbackUsed: false };
    },
  };
  const audio = (events: ServerEvent[]) => events.flatMap(e => e.type === "tts.audio" ? [e.text] : []);

  it("retries a corrected quote after a voice failure without replaying the previous price", async () => {
    const requests: string[] = [];
    const { session, events } = makeSession({ translator: identity, tts: {
      async *synthesize({ text }) {
        requests.push(text);
        if (requests.length === 2 || requests.length === 3) throw new Error("HTTP 503"); // asked for twice, then given up
        yield { pcm16: Buffer.from([1, 2]), sampleRate: 24000, isFinal: true };
      },
    } });
    try {
      await session.handleMessage({ type: "call.start" });
      await session.handleMessage({ type: "call.greeting_done" });
      for (const text of ["Price is 500", "Correction, price is 700"]) {
        await session.handleMessage({ type: "demo.inject", direction: "stylist", text });
      }
      assert.deepEqual(audio(events), ["Price is 500"]);
      events.length = 0;
      await Promise.all(Array.from({ length: 3 }, () => session.handleMessage({ type: "call.repeat" })));
      assert.deepEqual(audio(events), Array(3).fill("Correction, price is 700"));
      assert.equal(requests.length, 4, "reuse the successful retry on subsequent repeats");
      await session.handleMessage({ type: "call.pause", paused: true });
      await session.handleMessage({ type: "call.repeat" });
      assert.equal(audio(events).length, 3, "no playback while paused");
    } finally { await session.dispose(); }
  });

  it("isolates 1,000 overlapping call transitions from late text and voice completions", async () => {
    let enter!: () => void;
    let barrier: Promise<void>;
    let atTts = false;
    let syntheses = 0;
    const { session, events } = makeSession({
      translator: { async translate(req) {
        if (!atTts) { enter(); await barrier; }
        return identity.translate(req);
      } },
      tts: { async *synthesize() {
        syntheses++;
        enter();
        await barrier;
        yield { pcm16: Buffer.from([1, 2]), sampleRate: 24000, isFinal: true };
      } },
    });
    try {
      for (let i = 0; i < 1000; i++) {
        const direction = i % 2 ? "stylist" : "shopper";
        atTts = !!(i & 2);
        const action = (["call.stop_voice", "call.pause", "call.end", "call.start"] as const)[(i >> 2) % 4];
        let release!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        barrier = new Promise<void>(resolve => { release = resolve; });
        const before = syntheses;
        await session.handleMessage({ type: "call.start" });
        await session.handleMessage({ type: "call.greeting_done" });
        const pending = session.handleMessage({ type: "demo.inject", text: direction === "shopper" ? "यह कितने का है?" : "Previous call", direction });
        await Promise.race([entered, pending.then(() => { throw new Error("Turn ended before the delay at iteration " + i); })]);
        await session.handleMessage({ type: action });
        events.length = 0;
        release();
        await pending;
        assert.equal(syntheses - before, Number(atTts), "cancelled text must not trigger synthesis");
        assert.deepEqual(audio(events), [], "late audio after " + action);
        assert.ok(!events.some(e => e.type === "turn.final" || e.type === "notice"), "stale result after " + action);
      }
      assert.equal(syntheses, 500);
    } finally { await session.dispose(); }
  });
});
