import assert from "node:assert/strict";
import { test } from "node:test";
import { loadStoreConfig, renderTemplate, StoreConfigSchema } from "../src/config.ts";
import {
  CUSTOMER_LANGS,
  CUSTOMER_LINES,
  DEMO_LINES,
  LANGS,
  OWNER_LANGS,
  SARVAM_CODE,
  sttCode,
} from "../src/languages.ts";
import { systemPrompt } from "../src/prompt.ts";
import { isSayAgain } from "../src/say-again.ts";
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
        holdMs: 0, // the demo price lines end on the price
        emit: (e) => events.push(e),
      });
      const say = (direction: "shopper" | "stylist", text: string) =>
        session.handleMessage({ type: "demo.inject", direction, text });

      await session.handleMessage({ type: "call.start", pair: { shopper: customer, stylist: owner } });
      await session.handleMessage({ type: "call.greet" });
      await session.handleMessage({ type: "call.greeting_done" });
      await say("shopper", DEMO_LINES[customer].askPrice);
      await say("stylist", DEMO_LINES[owner].price);

      const label = `${owner}/${customer}`;
      assert.deepEqual(sttCodes, { stylist: owner === "te" ? "te-IN" : "auto", shopper: sttCode(customer) }, label);
      const turns = events.filter((e) => e.type === "turn.final");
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

test("each greeting teaches a phrase that the say-again matcher accepts", () => {
  for (const lang of CUSTOMER_LANGS) {
    const phrase = /'([^']+)'/.exec(CUSTOMER_LINES[lang].greeting)?.[1];
    assert.ok(phrase, lang);
    assert.equal(isSayAgain(phrase).matched, true, lang);
  }
});

test("fixed lines read cleanly with and without a name", () => {
  for (const lang of CUSTOMER_LANGS) {
    for (const template of Object.values(CUSTOMER_LINES[lang])) {
      assert.ok(renderTemplate(template, { name: "Asha" }).includes(" Asha"), lang);
      assert.doesNotMatch(renderTemplate(template, {}), /[{}]|\s[.।]|\s{2}/, lang);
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

test("the greeting promises nothing is saved only when that is confirmed", async () => {
  const { greetingFor, CUSTOMER_LANGS, CUSTOMER_LINES } = await import("../src/languages.ts");
  for (const lang of CUSTOMER_LANGS) {
    assert.equal(greetingFor(lang, { sharesWithGoogle: false, promiseNothingKept: true }), CUSTOMER_LINES[lang].greeting);
    const without = greetingFor(lang, { sharesWithGoogle: false, promiseNothingKept: false });
    const google = greetingFor(lang, { sharesWithGoogle: true, promiseNothingKept: true });
    assert.notEqual(google, CUSTOMER_LINES[lang].greeting, `${lang}: Google wins over the promise`);
    assert.ok(without.length < CUSTOMER_LINES[lang].greeting.length, `${lang}: promise left out`);
    assert.ok(!/\s{2,}/.test(without), `${lang}: no double spaces`);
    assert.ok(/'[^']+'/.test(without), `${lang}: still teaches the say-again phrase`);
  }
});

test("the promise needs NOTHING_KEPT_CONFIRMED, and never holds with a Gemini API key", async () => {
  const { loadConfig } = await import("../src/config.ts");
  const base = { SARVAM_API_KEY: "test", METRICS_DIR: "" };
  assert.equal(loadConfig(base).promiseNothingKept, false);
  assert.equal(loadConfig({ ...base, NOTHING_KEPT_CONFIRMED: "1" }).promiseNothingKept, true);
  assert.equal(loadConfig({ ...base, NOTHING_KEPT_CONFIRMED: "1", GEMINI_API_KEY: "x" }).promiseNothingKept, false);
  assert.equal(loadConfig({ MOCK_MODE: "1", METRICS_DIR: "" }).promiseNothingKept, true);
});
