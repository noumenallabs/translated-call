import assert from "node:assert/strict";
import { test } from "node:test";
import { loadStoreConfig, StoreConfigSchema } from "../src/config.ts";
import {
  CUSTOMER_LANGS,
  DEMO_LINES,
  LANGS,
  OWNER_LANGS,
  SARVAM_CODE,
  sttCode,
} from "../src/languages.ts";
import { systemPrompt } from "../src/prompt.ts";
import { CallSession, type ServerEvent } from "../src/session.ts";
import { createMockVendors } from "../src/vendors/mock.ts";
import { createTranslator } from "../src/vendors/translator.ts";

const store = loadStoreConfig("config/store.example.json");

test("every owner and customer pair works both ways, each side in its own language", async () => {
  for (const owner of OWNER_LANGS) {
    for (const customer of CUSTOMER_LANGS) {
      const events: ServerEvent[] = [];
      const sttCodes: Record<string, string> = {};
      const mock = createMockVendors({ ttsLatencyMs: 0, translatorLatencyMs: 0 });
      const session = new CallSession({
        store,
        mockMode: true,
        stt: {
          openStream: (o) => {
            sttCodes[o.direction] = o.languageCode;
            return mock.stt.openStream(o);
          },
        },
        tts: mock.tts,
        translator: createTranslator({ primary: mock.primaryTranslator }),
        emit: (e) => events.push(e),
      });
      const say = (direction: "shopper" | "stylist", text: string) =>
        session.handleMessage({ type: "demo.inject", direction, text });

      await session.handleMessage({ type: "call.start", pair: { shopper: customer, stylist: owner } });
      await say("shopper", DEMO_LINES[customer].askPrice);
      await say("stylist", DEMO_LINES[owner].price);

      for (let i = 0; i < 200 && events.filter((e) => e.type === "tts.audio" && e.isFinal).length < 2; i++) await new Promise((r) => setTimeout(r, 5));

      const label = `${owner}/${customer}`;
      assert.deepEqual(sttCodes, { stylist: "auto", shopper: sttCode(customer) }, label);
      const turns = events.filter((e) => e.type === "turn.final").sort((a, b) => a.seq - b.seq);
      assert.deepEqual(
        turns.map((t) => t.displayText),
        [DEMO_LINES[owner].askPrice, DEMO_LINES[customer].price],
        label,
      );
      // The page plays audio by direction, so direction and language must always agree.
      const audio = events.filter((e) => e.type === "tts.audio");
      assert.ok(audio.some((a) => a.direction === "stylist") && audio.some((a) => a.direction === "shopper"));
      for (const a of audio) {
        assert.equal(a.languageCode, SARVAM_CODE[a.direction === "shopper" ? customer : owner], label);
      }
      await session.dispose();
    }
  }
});

test("Odia uses or-IN for speech recognition and od-IN elsewhere", () => {
  assert.equal(sttCode("od"), "or-IN");
  assert.equal(SARVAM_CODE.od, "od-IN");
});

test("the prompt names the right languages for every pair", () => {
  for (const src of LANGS) {
    const prompt = systemPrompt({
      src, dst: "ta", speakerRole: "stylist", speakerGender: "female", listenerRole: "shopper",
      listenerGender: "male", text: "", placeholders: [], context: [], storeWords: [],
    });
    assert.match(prompt, /female shop owner.*male customer/);
    assert.match(prompt, /into Tamil/);
    assert.doesNotMatch(prompt, /store words/);
  }
});

test("config rejects a customer language on the owner's side", () => {
  const bad = { ...store, pair: { ...store.pair, stylist: { language: "ta", gender: "female" } } };
  assert.equal(StoreConfigSchema.safeParse(bad).success, false);
});
