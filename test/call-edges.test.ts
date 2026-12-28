// Gaps found on 27 Dec 2026: each of these lost a line, changed a price or left the owner unheard without saying so.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadStoreConfig } from "../src/config.ts";
import { cutPrice, isOpen } from "../src/line.ts";
import type { Lang } from "../src/languages.ts";
import { CallSession, type ServerEvent } from "../src/session.ts";
import { createMockVendors } from "../src/vendors/mock.ts";
import { createSarvamSttProvider } from "../src/vendors/sarvam-stt.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import type { SttEvent } from "../src/vendors/types.ts";
import { FakeStt } from "./fake-sarvam.ts";

const store = loadStoreConfig("config/store.example.json");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A call whose speech and translator are in the test's hands. The translator says the line as it got it. */
async function call(opts: { holdMs?: number; delayMs?: number; now?: () => number } = {}) {
  const events: ServerEvent[] = [];
  const listeners: Partial<Record<"stylist" | "shopper", (e: SttEvent) => void>> = {};
  const session = new CallSession({
    store,
    mockMode: true,
    stt: {
      openStream({ direction, onEvent }) {
        listeners[direction] = onEvent;
        return { sendAudio() {}, flush() {}, close() {} };
      },
    },
    tts: createMockVendors({ ttsLatencyMs: 0 }).tts,
    translator: createTranslator({
      primary: {
        name: "same", kind: "llm", unavailable: () => null,
        translate: async (x) => {
          await sleep(opts.delayMs ?? 0);
          return `अनुवाद ${x.src === "te" ? "(te) " : ""}${x.text}`;
        },
      },
    }),
    emit: (e) => events.push(e),
    holdMs: opts.holdMs ?? 0,
    now: opts.now,
  });
  await session.handleMessage({ type: "call.start", pair: { shopper: "hi", stylist: "en" } });
  await session.handleMessage({ type: "call.greeting_done" });
  const hears = (text: string, direction: "stylist" | "shopper" = "stylist") => listeners[direction]!({ type: "final", direction, text });
  const lines = () => events.flatMap((e) => (e.type === "turn.final" ? [e] : []));
  return { session, events, listeners, hears, lines };
}

describe("a price cut in two by a pause", () => {
  const cut: Array<[Lang, string, string]> = [
    ["en", "The price is eighteen.", "Five hundred."],
    ["en", "It's twelve", "hundred"],
    ["en", "The price is two thousand.", "fifty only"],
    ["hi", "इसका दाम पंद्रह", "सौ"],
    ["hi", "ढाई", "हज़ार रुपये"],
    ["te", "దీని ధర పద్దెనిమిది", "ఐదు వందలు"],
    ["hi", "इसका दाम डेढ़", "हज़ार"],
    ["ta", "விலை 18", "500"],
    ["ta", "விலை பதினைந்து", "நூறு"],
    ["kn", "ಬೆಲೆ 18", "500"],
    ["ml", "വില 18", "500"],
    ["mr", "किंमत पंधरा", "शंभर"],
    ["bn", "দাম 18", "500"],
    ["gu", "ભાવ 18", "500"],
    ["pa", "ਕੀਮਤ 18", "500"],
    ["od", "ଦାମ 18", "500"],
  ];
  for (const [lang, first, next] of cut) {
    it(`waits for the rest and does not guess: ${first} | ${next}`, () => {
      assert.equal(isOpen(first, lang), true);
      assert.equal(cutPrice(first, next, lang), true);
    });
  }

  const clear: Array<[Lang, string, string]> = [
    ["en", "It's two thousand.", "800 rupees."],
    ["en", "We have 18 pieces,", "500 each."],
    ["en", "We have 18,", "500 pieces."],
    ["en", "The size is 38", "500 rupees."],
    ["en", "The price is 500", "and delivery is free."],
    ["en", "Is it 2000?", "800 is too little."],
    ["hi", "दाम पांच सौ", "दो ना"],
    ["hi", "क्या आप इसे 2000?", "₹800 में देंगे?"],
  ];
  for (const [lang, first, next] of clear) {
    it(`leaves clear words alone: ${first} | ${next}`, () => assert.equal(cutPrice(first, next, lang), false));
  }

  for (const direction of ["stylist", "shopper"] as const) {
    it(`is said as it was heard, whichever side said it, and the owner is told to check it (${direction})`, async () => {
      const t = await call({ holdMs: 100 });
      t.hears("इसका दाम पंद्रह", direction);
      await sleep(20);
      t.hears("सौ", direction);
      await sleep(250);
      assert.deepEqual(t.lines().map((l) => [l.translatedText, l.flags]), [["अनुवाद इसका दाम 15, 100", ["check_number"]]]);
      assert.equal(t.events.some((e) => e.type === "tts.audio"), true);
      assert.equal(t.events.some((e) => e.type === "notice" && e.code === "check_number"), true);
      await t.session.dispose();
    });
  }
});

describe("lines that wait behind a slow one", () => {
  it("are all said, also the one with an unclear price", async () => {
    const t = await call({ delayMs: 80 });
    for (const line of ["We have it in red.", "The price is four five.", "Delivery is free."]) {
      t.hears(line);
      await sleep(5);
    }
    await sleep(400);
    const spoken = t.lines().filter((l) => l.translatedText).map((l) => l.sourceText);
    assert.deepEqual(spoken, ["We have it in red.", "The price is four five.", "Delivery is free."]);
    assert.deepEqual(t.lines().filter((l) => l.flags.includes("check_number")).map((l) => l.sourceText), ["The price is four five."]);
    await t.session.dispose();
  });
});

describe("speech that nothing comes of", () => {
  const loud = () => {
    const pcm = Buffer.alloc(3200); // 100 ms
    for (let i = 0; i < 1600; i++) pcm.writeInt16LE(i % 2 ? 4000 : -4000, i * 2);
    return pcm.toString("base64");
  };
  const quiet = Buffer.alloc(3200).toString("base64");

  async function talk(t: Awaited<ReturnType<typeof call>>, clock: { ms: number }, chunks: number, pcmBase64: string) {
    for (let i = 0; i < chunks; i++) {
      clock.ms += 100;
      await t.session.handleMessage({ type: "audio.chunk", direction: "stylist", seq: i, sampleRate: 16000, pcmBase64 });
    }
  }
  const warned = (t: { events: ServerEvent[] }) => t.events.filter((e) => e.type === "notice" && e.code === "not_heard").length;

  it("tells the owner once when they spoke and no words came back", async () => {
    const clock = { ms: 0 };
    const t = await call({ now: () => clock.ms });
    await talk(t, clock, 20, loud());
    await talk(t, clock, 100, quiet);
    assert.equal(warned(t), 1);
    assert.ok(t.events.some((e) => e.type === "tick" && e.kind === "alert"));
    await t.session.dispose();
  });

  it("tells them while they are still talking", async () => {
    const clock = { ms: 0 };
    const t = await call({ now: () => clock.ms });
    await talk(t, clock, 170, loud());
    assert.equal(warned(t), 1);
    await t.session.dispose();
  });

  it("says nothing when words came, for silence, or for a cough", async () => {
    const clock = { ms: 0 };
    const t = await call({ now: () => clock.ms });
    await talk(t, clock, 20, loud());
    t.listeners.stylist!({ type: "partial", direction: "stylist", text: "hello" });
    await talk(t, clock, 100, quiet);
    await talk(t, clock, 5, loud());
    await talk(t, clock, 200, quiet);
    assert.equal(warned(t), 0);
    await t.session.dispose();
  });
});

describe("the speech service", () => {
  const loud = Buffer.from(Int16Array.from({ length: 1600 }, (_, i) => (i % 2 ? 8000 : -8000)).buffer);

  it("gives up when it can't be reached, even if each try just hangs", async () => {
    const events: SttEvent[] = [];
    const hanging = { readyState: 0, send() {}, close() {}, addEventListener() {} };
    const stream = createSarvamSttProvider({ apiKey: "k", giveUpMs: 100, createWebSocket: () => hanging })
      .openStream({ direction: "stylist", languageCode: "auto", onEvent: (e) => events.push(e) });
    await sleep(250);
    assert.deepEqual(events.map((e) => [e.type, e.error]), [["error", "ws_closed_unreachable"]]);
    stream.close();
  });

  it("does not give up on a connection that opens", async () => {
    const events: SttEvent[] = [];
    const stream = createSarvamSttProvider({ apiKey: "k", giveUpMs: 100, createWebSocket: (u, p) => new FakeStt(u, p) })
      .openStream({ direction: "stylist", languageCode: "auto", onEvent: (e) => events.push(e) });
    await sleep(250);
    assert.deepEqual(events, []);
    stream.close();
  });

  it("finishes a line when the audio stops, as on muting", async () => {
    const events: SttEvent[] = [];
    const stream = createSarvamSttProvider({
      apiKey: "k",
      createWebSocket: (u, p) => {
        const socket = new FakeStt(u, p);
        socket.heard = () => "last price is two thousand";
        return socket;
      },
    }).openStream({ direction: "stylist", languageCode: "auto", onEvent: (e) => events.push(e) });
    await sleep(10);
    for (let i = 0; i < 5; i++) stream.sendAudio(loud);
    await sleep(1000);
    assert.equal(events.filter((e) => e.type === "final").length, 1);
    stream.close();
  });
});

describe("lines that wait behind a slow one", () => {
  it("keep the language they were heard in, and aren't merged across languages", async () => {
    const t = await call({ delayMs: 40 });
    const says = (text: string, language: string) => t.listeners.stylist!({ type: "final", direction: "stylist", text, language });
    says("This is silk.", "en-IN");
    says("It is red.", "en-IN");
    says("ఇది ఎరుపు.", "te-IN");
    says("It is new.", "en-IN");
    await sleep(300);
    assert.deepEqual(t.lines().map((l) => [l.srcLang, l.translatedText]), [
      ["en", "अनुवाद This is silk."], ["en", "अनुवाद It is red."], ["te", "अनुवाद (te) ఇది ఎరుపు."], ["en", "अनुवाद It is new."],
    ]);
    await t.session.dispose();
  });
});
