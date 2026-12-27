import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { Candidate } from "../src/candidates/types.ts";
import { loadStoreConfig } from "../src/config.ts";
import { CallSession, type ServerEvent, type SessionOptions } from "../src/session.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import type { Direction, SttEvent, TranslationResult, TranslatorService, TtsProvider } from "../src/vendors/types.ts";

const store = loadStoreConfig("config/store.example.json");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => unknown, what: string, ms = 2000): Promise<void> {
  for (const start = Date.now(); !check(); await wait(5)) if (Date.now() - start > ms) throw new Error(`Timed out: ${what}`);
}

/** Translates by a list, keeping the placeholders. A number is how long that line takes. */
const byList = (list: Record<string, string>, delays: Record<string, number> = {}): Candidate => ({
  name: "list", kind: "llm", unavailable: () => null,
  async translate({ text }) {
    const key = text.replace(/⟦N\d+⟧/g, "#");
    if (delays[key]) await wait(delays[key]);
    if (!(key in list)) throw new Error(`no translation for ${key}`);
    const kept = text.match(/⟦N\d+⟧/g) ?? [];
    return list[key].replace(/#/g, () => kept.shift() ?? "");
  },
});

const beep: TtsProvider = {
  async *synthesize() {
    yield { pcm16: Buffer.alloc(480, 1), sampleRate: 24000, isFinal: false };
    yield { pcm16: Buffer.alloc(480, 1), sampleRate: 24000, isFinal: true };
  },
};

const open: CallSession[] = [];
afterEach(async () => { for (const s of open.splice(0)) await s.dispose(); });

function call(translator: Candidate | TranslatorService, more: Partial<SessionOptions> = {}, pair = { shopper: "hi", stylist: "en" } as const) {
  const events: ServerEvent[] = [];
  const said: string[] = [];
  const hear: Partial<Record<Direction, (e: SttEvent) => void>> = {};
  const tts = more.tts ?? beep;
  const session = new CallSession({
    store, mockMode: false, holdMs: 60, waitForCustomerMs: 80,
    stt: { openStream: ({ direction, onEvent }) => { hear[direction] = onEvent; return { sendAudio() {}, flush() {}, close() {} }; } },
    translator: "kind" in translator ? createTranslator({ primary: translator, storeWords: [] }) : translator,
    emit: (e) => events.push(e),
    ...more,
    tts: { synthesize(o) { said.push(o.text); return tts.synthesize(o); } },
  });
  open.push(session);
  void session.handleMessage({ type: "call.start", pair });
  const turns = () => events.flatMap((e) => (e.type === "turn.final" ? [e] : []));
  return {
    session, events, said, turns,
    say: (direction: Direction, text: string, language?: string) => hear[direction]!({ type: "final", direction, text, ...(language && { language }) }),
    talk: (direction: Direction, text = "...") => hear[direction]!({ type: "partial", direction, text }),
    notices: () => events.flatMap((e) => (e.type === "notice" ? [e.code] : [])),
    ask: () => events.flatMap((e) => (e.type === "price.ask" ? [e] : [])).at(-1),
  };
}

describe("whole lines", () => {
  it("puts a price together that was said with a pause in it", async () => {
    const c = call(byList({ "I can give it for #.": "मैं इसे # में दे सकती हूँ।" }));
    c.say("stylist", "I can give it for two thousand");
    c.say("stylist", "eight hundred rupees.");
    await until(() => c.said.length, "the voice");
    assert.deepEqual(c.said, ["मैं इसे ₹2,800 में दे सकती हूँ।"]);
  });

  it("waits longer while the rest is being said, and not at all for a finished line", async () => {
    const c = call(byList({ "You can come but not today.": "आप आ सकते हैं पर आज नहीं।", "Take this one.": "यह लीजिए।" }));
    c.say("stylist", "Take this one.");
    assert.equal(c.turns().length + c.events.filter((e) => e.type === "state" && e.status === "busy").length > 0, true);
    await until(() => c.said.length === 1, "the finished line");
    c.say("stylist", "You can come but");
    c.talk("stylist", "not");
    await wait(120); // twice the ordinary wait
    assert.equal(c.said.length, 1);
    c.say("stylist", "Not today.");
    await until(() => c.said.length === 2, "the joined line");
    assert.equal(c.said[1], "आप आ सकते हैं पर आज नहीं।");
  });

  it("speaks a line that ends on a number when nothing follows", async () => {
    const c = call(byList({ "It's #.": "यह # का है।" }));
    c.say("stylist", "It's 2,000.");
    await until(() => c.said.length, "the voice");
    assert.deepEqual(c.said, ["यह 2,000 का है।"]);
  });
});

describe("a price that can be read in two ways", () => {
  const list = byList({ "# is the last price.": "# आख़िरी दाम है।" });

  it("is spoken only after the owner has chosen", async () => {
    const c = call(list);
    c.say("stylist", "Eighteen five is the last price.");
    const ask = c.ask()!;
    assert.deepEqual(ask.options, [18500]);
    await wait(30);
    assert.deepEqual(c.said, []);
    await c.session.handleMessage({ type: "price.answer", id: ask.id, value: 18500 });
    assert.deepEqual(c.said, ["₹18,500 आख़िरी दाम है।"]);
    assert.ok(c.events.some((e) => e.type === "price.done" && e.id === ask.id));
  });

  it("is not spoken when the owner says no, answers something else or doesn't answer", async () => {
    const c = call(list, { askMs: 60 });
    for (const value of [null, 12]) {
      c.say("stylist", "Eighteen five is the last price.");
      await c.session.handleMessage({ type: "price.answer", id: c.ask()!.id, value });
    }
    c.say("stylist", "Eighteen five is the last price.");
    await until(() => c.notices().length === 3, "the time to run out");
    assert.deepEqual(c.notices(), ["price_unclear", "price_unclear", "price_unclear"]);
    assert.deepEqual(c.said, []);
  });

  it("is dropped when the owner says it again, clearly", async () => {
    const c = call(list);
    c.say("stylist", "Eighteen five is the last price.");
    const { id } = c.ask()!;
    c.say("stylist", "₹18,500 is the last price.");
    await until(() => c.said.length, "the voice");
    await c.session.handleMessage({ type: "price.answer", id, value: 18500 });
    assert.equal(c.said.length, 1);
  });

  it("from the customer is shown and not spoken", async () => {
    const c = call(list);
    c.say("shopper", "अट्ठारह पाँच सौ में दोगे?");
    assert.deepEqual(c.notices(), ["price_unclear"]);
    assert.equal(c.turns()[0].sourceText, "अट्ठारह पाँच सौ में दोगे?");
    assert.deepEqual(c.turns()[0].flags, ["price_unclear"]);
    assert.deepEqual(c.said, []);
  });
});

describe("one line after another", () => {
  it("translates together and speaks in the order things were said", async () => {
    const c = call(byList({ Look: "एक बात", Wait: "दूसरी बात", Listen: "तीसरी बात" }, { Look: 90 }));
    for (const line of ["Look", "Wait", "Listen"]) c.say("stylist", line);
    const start = Date.now();
    await until(() => c.said.length === 3, "three voices");
    assert.deepEqual(c.said, ["एक बात", "दूसरी बात", "तीसरी बात"]);
    assert.ok(Date.now() - start < 170);
  });

  it("does not let the line after a failed one talk over the one before it", async () => {
    const slowVoice: TtsProvider = {
      async *synthesize({ text }) {
        yield { pcm16: Buffer.alloc(480, 1), sampleRate: 24000, isFinal: false };
        if (text === "एक बात") await wait(80);
        yield { pcm16: Buffer.alloc(480, 1), sampleRate: 24000, isFinal: true };
      },
    };
    const c = call(byList({ Look: "एक बात", Listen: "तीसरी बात" }), { tts: slowVoice });
    for (const line of ["Look", "Wait", "Listen"]) c.say("stylist", line);
    await until(() => c.events.filter((e) => e.type === "tts.audio" && e.isFinal).length === 2, "both voices");
    const ids = c.events.flatMap((e) => (e.type === "tts.audio" ? [e.turnId] : []));
    assert.deepEqual(ids.map((id) => id.slice(-1)), ["1", "1", "3", "3"]);
    assert.deepEqual(c.notices(), ["translation_failed"]);
  });

  it("waits for a gap in what the customer says, but not for ever", async () => {
    const c = call(byList({ Hello: "नमस्ते" }));
    c.talk("shopper");
    c.say("stylist", "Hello");
    await wait(40);
    assert.deepEqual(c.said, []);
    await until(() => c.said.length, "the voice");
  });

  it("tells the owner when a line takes long, and when it never comes", async () => {
    const c = call({ translate: async (): Promise<TranslationResult> => { await wait(90); return { sourceText: "", translatedText: "", displayText: "", numbers: [], flags: ["failed"], durationMs: 0, fallbackUsed: true, reason: "slow" }; } }, { slowMs: 30 });
    c.say("stylist", "Hello");
    await until(() => c.notices().length === 2, "both notices");
    assert.deepEqual(c.notices(), ["slow", "translation_failed"]);
    assert.ok(c.events.some((e) => e.type === "tick" && e.kind === "alert"));
  });
});

describe("what is not spoken", () => {
  it("a wrong price", async () => {
    const wrong = byList({ "The price is #.": "कीमत 12,000 है।" });
    const c = call(wrong);
    c.say("stylist", "The price is ₹18,500.");
    await until(() => c.notices().length, "the notice");
    assert.ok(c.events.some((e) => e.type === "notice" && e.reason === "number"));
    assert.deepEqual(c.said, []);
  });

  it("a translation that says the opposite", async () => {
    const c = call(byList({ "This is not pure silk.": "यह शुद्ध सिल्क है।" }));
    c.say("stylist", "This is not pure silk.");
    await until(() => c.notices().length, "the notice");
    assert.ok(c.events.some((e) => e.type === "notice" && e.reason === "meaning"));
    assert.deepEqual(c.said, []);
  });

  it("our own voice coming back through the customer's phone", async () => {
    const back = "यह साड़ी कांचीपुरम की शुद्ध रेशम से बनी है";
    const c = call(byList({ "This saree is pure silk from Kanchipuram": back }));
    c.say("stylist", "This saree is pure silk from Kanchipuram");
    await until(() => c.said.length, "the voice");
    c.say("shopper", back);
    assert.deepEqual(c.turns().at(-1)!.flags, ["loop_dropped"]);
    assert.equal(c.said.length, 1);
  });
});

describe("the voice", () => {
  it("is played again when the customer asks, without a new translation", async () => {
    const c = call(byList({ Hello: "नमस्ते" }));
    c.say("shopper", "फिर से बोलिए");
    c.say("stylist", "Hello");
    await until(() => c.said.length, "the voice");
    c.say("shopper", "फिर से बोलिए");
    await until(() => c.events.some((e) => e.type === "tts.audio" && e.isRepeat && e.isFinal), "the repeat");
    assert.equal(c.said.length, 1);
    assert.ok(!c.events.some((e) => e.type === "tts.audio" && e.direction === "stylist"));
  });

  it("is asked for once more when it fails before its first sound, and then reported", async () => {
    let tries = 0;
    const c = call(byList({ Hello: "नमस्ते", Bye: "अलविदा" }), {
      tts: { async *synthesize({ text }) { if (++tries === 1 || text === "अलविदा") throw new Error("HTTP 500"); yield* beep.synthesize({} as never); } },
    });
    c.say("stylist", "Hello");
    await until(() => c.events.some((e) => e.type === "tts.audio"), "the second try");
    c.say("stylist", "Bye");
    await until(() => c.notices().includes("voice_failed"), "the notice");
    assert.equal(tries, 4);
  });
});

describe("the call", () => {
  it("leaves nothing behind when it ends, or another begins, in the middle of a line", async () => {
    const c = call(byList({ Hello: "नमस्ते" }, { Hello: 40 }));
    c.say("stylist", "Hello");
    await c.session.handleMessage({ type: "call.start", pair: { shopper: "ta", stylist: "te" } });
    c.say("stylist", "Hello");
    await c.session.handleMessage({ type: "call.end" });
    const count = c.events.length;
    await wait(80);
    assert.equal(c.events.length, count);
    assert.deepEqual(c.said, []);
    assert.equal(c.events.at(-1)!.type, "call.summary");
  });

  it("writes times and counts, never words, and links a call to the one it goes on from", async () => {
    const dir = mkdtempSync(join(tmpdir(), "metrics-"));
    try {
      const c = call(byList({ "The price is #.": "कीमत # है।" }), { metricsDir: dir });
      await c.session.handleMessage({ type: "call.start", parentCallId: "call-1", pair: { shopper: "hi", stylist: "en" } });
      c.say("stylist", "The price is ₹18,500.");
      await until(() => c.events.some((e) => e.type === "tts.audio" && e.isFinal), "the voice");
      await wait(5);
      await c.session.dispose(); // as when the connection drops
      const text = readFileSync(join(dir, "metrics.jsonl"), "utf8");
      const [record, turn] = text.trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(record.parentCallId, "call-1");
      assert.equal(record.turns, 1);
      assert.ok(turn.timings.totalMs >= turn.timings.translateMs);
      assert.doesNotMatch(text, /price|कीमत|18,?500/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes typed lines only in mock mode", async () => {
    const c = call(byList({}));
    await c.session.handleMessage({ type: "demo.inject", direction: "stylist", text: "Hello" });
    assert.deepEqual(c.notices(), ["demo_disabled"]);
  });
});
