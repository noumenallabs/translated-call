import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { CallSession, type ServerEvent } from "../src/session.ts";
import type { LiveOpenOptions } from "../src/vendors/gemini-live.ts";
import { createMockVendors } from "../src/vendors/mock.ts";
import { createTranslator } from "../src/vendors/translator.ts";

async function start(now?: () => number) {
  const config = loadConfig({ MOCK_MODE: "1", METRICS_DIR: "" });
  const mock = createMockVendors();
  const streams: Partial<Record<string, LiveOpenOptions>> = {};
  const events: ServerEvent[] = [];
  const session = new CallSession({
    store: config.store, mockMode: false, stt: mock.stt, tts: mock.tts,
    translator: createTranslator({ primary: mock.primaryTranslator, fallback: mock.fallbackTranslator, timeoutMs: 2000, storeWords: [] }),
    live: { supports: () => true, open(o) { streams[o.speaker] = o; return { sendAudio() {}, close() {} }; } },
    pipeline: false,
    now,
    emit: (e) => events.push(e),
  });
  await session.handleMessage({ type: "call.start", pair: { shopper: "hi", stylist: "en" } } as never);
  await session.handleMessage({ type: "call.greet" } as never);
  await session.handleMessage({ type: "call.greeting_done" } as never);
  const say = (speaker: "stylist" | "shopper", heard: string, translated: string, partials: string[] = []) => {
    const s = streams[speaker]!;
    const pcm16 = Buffer.alloc(4800, 1);
    for (const p of [...partials, heard]) s.onEvent({ type: "audio", pcm16, sampleRate: 24000, sourceText: p, translatedText: "" });
    s.onEvent({ type: "turn_end", sourceText: heard, translatedText: translated });
  };
  const voices = (to: "stylist" | "shopper") =>
    events.filter((e): e is Extract<ServerEvent, { type: "tts.audio" }> => e.type === "tts.audio" && e.direction === to && !e.isGreeting);
  const finals = () => events.filter((e): e is Extract<ServerEvent, { type: "turn.final" }> => e.type === "turn.final");
  return { say, voices, finals, events };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("live: the owner's words picked up by the customer's phone are not played back to the owner", async () => {
  const c = await start();
  c.say("stylist", "This saree is pure silk from Kanchipuram", "यह साड़ी कांचीपुरम की शुद्ध रेशम है");
  await wait(20);
  assert.ok(c.voices("shopper").length > 0, "the owner's line reaches the customer");
  // The other phone, in the same room, hears the owner and sends it back as the customer's speech.
  c.say("shopper", "this saree is pure silk from kanchipuram", "This saree is pure silk from Kanchipuram", ["this saree is"]);
  await wait(20);
  assert.equal(c.voices("stylist").length, 1, "only the closing of the dropped echo");
  assert.equal(c.voices("stylist")[0]!.pcmBase64.length > 0 && c.voices("stylist")[0]!.isFinal, true);
  assert.deepEqual(c.finals().at(-1)!.flags, ["loop_dropped"]);
});

test("live: a translation heard again by the owner's microphone is not sent to the customer", async () => {
  const c = await start();
  c.say("shopper", "क्या यह रंग दूसरे साइज़ में भी है", "Do you have this colour in another size", ["क्या यह रंग"]);
  await wait(20);
  const toOwner = c.voices("stylist").length;
  assert.ok(toOwner > 1);
  // The laptop speaker's English is picked up by the owner's mic.
  c.say("stylist", "do you have this colour in another size", "क्या यह रंग दूसरे साइज़ में है");
  await wait(20);
  assert.equal(c.voices("shopper").length, 1, "only the closing");
  assert.deepEqual(c.finals().at(-1)!.flags, ["loop_dropped"]);
});

test("live: ordinary lines both ways still play, and owner-bound voice waits for five heard words", async () => {
  const c = await start();
  const s = c.events.length;
  c.say("shopper", "नमस्ते जी", "Hello", []);
  await wait(20);
  assert.ok(c.voices("stylist").length >= 2, "a short line still plays at its end");
  c.say("shopper", "मुझे लाल साड़ी चाहिए", "I want a red saree", ["मुझे", "मुझे लाल"]);
  await wait(20);
  assert.ok(c.voices("stylist").length >= 6);
  c.say("stylist", "Yes we have red ones in stock", "हाँ, हमारे पास लाल वाली हैं");
  await wait(20);
  assert.ok(c.voices("shopper").length >= 2);
  assert.ok(c.finals().every((f) => !f.flags.includes("loop_dropped")), JSON.stringify(c.events.slice(s).filter((e) => e.type === "turn.final")));
});

test("live: a customer repeating a price to agree to it is not an echo", async () => {
  const c = await start();
  c.say("stylist", "The price is 2500 rupees", "इसकी कीमत दो हज़ार पाँच सौ रुपये है");
  await wait(20);
  const before = c.voices("stylist").length;
  c.say("shopper", "दो हज़ार पाँच सौ, ठीक है।", "Two thousand five hundred, okay.", ["दो हज़ार", "दो हज़ार पाँच सौ"]);
  await wait(20);
  assert.ok(c.voices("stylist").length > before + 1, "the confirmation reaches the owner");
  c.say("shopper", "Two thousand five hundred is too much? Okay.", "Two thousand five hundred is too much? Okay.", ["Two thousand", "Two thousand five hundred is"]);
  await wait(20);
  const last = c.voices("stylist").filter((v) => v.turnId === c.finals().at(-1)!.turnId);
  assert.equal(last.length, 4, "all of the line: three pieces and its end");
  assert.ok(c.finals().every((f) => !f.flags.includes("loop_dropped")));
});

test("live: a speaker's own translated line, coming back into their mic, is not said again", async () => {
  const c = await start();
  c.say("stylist", "This saree is pure silk from Kanchipuram", "यह साड़ी कांचीपुरम की शुद्ध रेशम है");
  await wait(20);
  const before = c.voices("shopper").length;
  // The customer's phone, in the same room, speaks the Hindi and the owner's mic picks it up.
  c.say("stylist", "यह साड़ी कांचीपुरम की शुद्ध रेशम है", "यह साड़ी कांचीपुरम की शुद्ध रेशम है");
  await wait(20);
  assert.deepEqual(c.finals().at(-1)!.flags, ["loop_dropped"]);
  assert.equal(c.voices("shopper").length, before + 1, "only the closing of the dropped echo");
});

test("live: a customer who starts by repeating what they just heard and goes on with something new is heard", async () => {
  const c = await start();
  c.say("stylist", "This saree is pure silk from Kanchipuram", "यह साड़ी कांचीपुरम की शुद्ध रेशम है");
  await wait(20);
  // The first five words match what was just played to them; the rest is new.
  const opening = "यह साड़ी कांचीपुरम की शुद्ध रेशम है";
  const whole = `${opening}, तो इसका दाम क्या है और क्या इसमें हरा रंग भी मिलेगा`;
  c.say("shopper", whole, "This saree is pure Kanchipuram silk, so what is its price and does it come in green too",
    ["यह साड़ी कांचीपुरम की शुद्ध", opening, `${opening}, तो इसका दाम क्या है`]);
  await wait(20);
  assert.ok(c.voices("stylist").length >= 3, "their line reaches the owner");
  assert.deepEqual(c.finals().at(-1)!.flags, []);
});

const SAREE = ["This saree costs 18,500", "इस साड़ी की कीमत ₹18,500 है।"] as const;

/** Says a line to one side, then has the other side's microphone hear something `afterMs` later. */
async function heardAfter(afterMs: number, first: [who: "stylist" | "shopper", heard: string, said: string], heard: string) {
  let t = 1_000_000;
  const c = await start(() => t);
  c.say(first[0], first[1], first[2]);
  await wait(20);
  t += afterMs;
  c.say(first[0] === "stylist" ? "shopper" : "stylist", heard, "something else");
  await wait(20);
  return c.finals().at(-1)!.flags.includes("loop_dropped");
}

test("live: a reply made of the other side's words but with something changed is never an echo", async () => {
  for (const [first, reply] of [
    [["stylist", ...SAREE], "इस साड़ी की कीमत सोलह हज़ार पाँच सौ है"],
    [["stylist", "This red saree is pure silk", "यह लाल साड़ी शुद्ध रेशम की है"], "यह लाल साड़ी शुद्ध रेशम की नहीं है"],
    [["shopper", "क्या आपके पास यह साड़ी लाल में है", "Do you have this saree in red"], "I do have this saree in red"],
    [["stylist", ...SAREE], "इस साड़ी की कीमत अठारह हज़ार पाँच सौ है?"],
  ] as Array<[["stylist" | "shopper", string, string], string]>) {
    assert.equal(await heardAfter(4000, first, reply), false, reply);
  }
});

test("live: another price is not an echo even while the voice still plays", async () => {
  assert.equal(await heardAfter(100, ["stylist", ...SAREE], "इस साड़ी की कीमत सोलह हज़ार पाँच सौ है"), false);
});

test("live: an echo is dropped while the voice plays or just after, also when a word was heard wrong", async () => {
  const line: ["stylist", string, string] = ["stylist", "This saree is pure silk from Kanchipuram", "यह साड़ी कांचीपुरम की शुद्ध रेशम है"];
  assert.equal(await heardAfter(1000, line, "यह साड़ी कांचीपुरम की शुद्ध रेशम है"), true);
  assert.equal(await heardAfter(1000, line, "यह साड़ी कांचीपुरम की शुद्ध रेशमी है"), true);
  assert.equal(await heardAfter(4000, line, "यह साड़ी कांचीपुरम की शुद्ध रेशम है"), true);
  assert.equal(await heardAfter(12_000, line, "यह साड़ी कांचीपुरम की शुद्ध रेशम है"), false);
});

/** The Sarvam way, with speech that starts when the test says so and voices of 0.3 s. */
async function pipeline(shopper = "hi") {
  const config = loadConfig({ MOCK_MODE: "1", METRICS_DIR: "" });
  const mock = createMockVendors();
  const hear: Record<string, (e: any) => void> = {};
  const events: ServerEvent[] = [];
  const session = new CallSession({
    store: config.store, mockMode: false,
    stt: { openStream: (o) => ((hear[o.direction] = o.onEvent), { sendAudio() {}, flush() {}, close() {} }) },
    tts: { async *synthesize() { yield { pcm16: Buffer.alloc(14_400, 1), sampleRate: 24_000, isFinal: true }; }, ping: async () => 1 },
    translator: { translate: async (r) => {
      const said = r.src === "en" ? "यह साड़ी शुद्ध रेशम की है" : "Is this saree pure silk?";
      return { sourceText: r.text, translatedText: said, displayText: said, numbers: [], flags: [], durationMs: 1, fallbackUsed: false };
    } },
    emit: (e) => events.push(e),
  });
  await session.handleMessage({ type: "call.start", pair: { shopper, stylist: "en" } } as never);
  await session.handleMessage({ type: "call.greeting_done" } as never);
  const starts = (direction: string) => hear[direction]!({ type: "speech_start", direction });
  const ends = (direction: string, text: string, language: string) => {
    hear[direction]!({ type: "speech_end", direction });
    hear[direction]!({ type: "final", direction, text, language });
  };
  const last = () => events.filter((e): e is Extract<ServerEvent, { type: "turn.final" }> => e.type === "turn.final").at(-1)!;
  return { session, starts, ends, last };
}

test("an answer in the question's own words is said when it begins after the voice, and dropped as an echo when it doesn't", async () => {
  for (const [pause, flags] of [[700, []], [50, ["loop_dropped"]]] as const) {
    const c = await pipeline();
    c.starts("shopper");
    c.ends("shopper", "क्या यह साड़ी शुद्ध रेशम की है?", "hi-IN");
    await wait(pause);
    c.starts("stylist");
    await wait(30);
    c.ends("stylist", "This saree is pure silk", "en-IN");
    await wait(60);
    assert.equal(c.last().direction, "stylist");
    assert.deepEqual(c.last().flags, flags);
    await c.session.dispose();
  }
});

test("a price is waited for while its speaker goes on, though the pause inside it was long", async () => {
  const c = await pipeline();
  c.starts("stylist");
  c.ends("stylist", "I can give it for two thousand", "en-IN");
  await wait(600);
  c.starts("stylist"); // still inside the wait
  await wait(1500);
  c.ends("stylist", "eight hundred rupees", "en-IN");
  await wait(1200); // it ends on a price again
  assert.equal(c.last().sourceText, "I can give it for two thousand eight hundred rupees");
  await c.session.dispose();
});
