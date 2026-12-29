import assert from "node:assert/strict";
import { it } from "node:test";
import { loadEnginesConfig } from "../src/config.ts";
import { CallSession, type ServerEvent } from "../src/session.ts";
import type { LiveOpenOptions } from "../src/vendors/gemini-live.ts";
import { heardSeconds, liveAnswerCost, type Cost, type OnCost } from "../src/prices.ts";

const env = { SARVAM_API_KEY: "test", GEMINI_API_KEY: "test" };
const pair = { stylist: "en", shopper: "hi" } as const;
const premium = { type: "call.start", pair, model: "gemini-live-1", captions: true } as const;

function harness(callLimits?: Cost) {
  const events: ServerEvent[] = [];
  const live: LiveOpenOptions[] = [];
  const local: OnCost[] = [];
  let voices = 0, translations = 0, closed = 0;
  const session = new CallSession({
    tiers: true, callLimits, mockMode: false, store: loadEnginesConfig(env).store,
    emit: event => events.push(event),
    stt: { openStream(options) {
      local.push(options.onCost!);
      return { sendAudio() {}, close() {}, flush() {} };
    } },
    translator: { async translate() { translations++; throw Error("unexpected translation"); } },
    tts: { async *synthesize() { voices++; throw Error("unexpected synthesis"); } },
    live: {
      supports: (src, dst) => src !== "od" && dst !== "od",
      open(options) {
        live.push(options);
        return { sendAudio() {}, close() { closed++; } };
      },
    },
  });
  return {
    session, live, local, events,
    notice: (code: string) => events.some(e => e.type === "notice" && e.code === code),
    totals: () => ({ voices, translations, closed }),
  };
}

it("requires both keys and rejects mock, conflicting models and malformed cost limits", () => {
  for (const changes of [{ SARVAM_API_KEY: "" }, { GEMINI_API_KEY: " " }, { MOCK_MODE: "1" },
    { ALLOW_MOCK_FALLBACK: "1" }, { GEMINI_LIVE_MODEL: "gemini-3.8-live" }, { CALL_LIMIT_INR: "0" },
    { CALL_LIMIT_USD: "Infinity" }, { CALL_LIMIT_INR: "abc" }]) {
    assert.throws(() => loadEnginesConfig({ ...env, ...changes }));
  }
  assert.deepEqual(loadEnginesConfig({ ...env, CALL_LIMIT_USD: "0.25" }).callLimits, { usd: 0.25, inr: undefined });
});

it("defaults to Economy and rejects unavailable Premium pairs and legacy models before opening streams", async () => {
  const h = harness();
  await h.session.handleMessage({ ...premium, pair: { ...pair, shopper: "od" } });
  assert.ok(h.notice("language_unavailable"));
  await h.session.handleMessage({ ...premium, model: "gemini-3.8-live" });
  await h.session.handleMessage({ type: "call.greeting_done" });
  assert.equal(h.session.getState().callActive, false);
  assert.equal(h.local.length + h.live.length, 0);
  await h.session.handleMessage({ type: "call.start", pair });
  await h.session.handleMessage({ type: "call.greeting_done" });
  assert.equal(h.local.length, 2);
  assert.equal(h.live.length, 0);
  h.session.dispose();
});

it("keeps Premium audio, omissions, captions and outages out of Economy and closes both sides", async () => {
  const h = harness();
  await h.session.handleMessage(premium);
  await h.session.handleMessage({ type: "call.greet" });
  assert.ok(h.notice("greeting_unavailable"));
  await h.session.handleMessage({ type: "call.greeting_done" });
  assert.deepEqual(h.live.map(l => l.model), ["gemini-live-1", "gemini-live-1"]);
  const owner = h.live[0]!;
  owner.onEvent({ type: "turn_end", sourceText: "Hello", translatedText: "नमस्ते" });
  owner.onEvent({ type: "turn_end", sourceText: "Five", translatedText: "" });
  owner.onEvent({ type: "failed", error: "quota", unanswered: [Buffer.alloc(3200)] });
  assert.ok(h.notice("engine_failed"));
  assert.equal(h.local.length, 0);
  assert.equal(h.session.getState().callActive, false);
  assert.deepEqual(h.totals(), { voices: 0, translations: 0, closed: 2 });
  h.session.dispose();
});

for (const currency of ["inr", "usd"] as const) {
  it(`stops a linked session on late ${currency} usage from the preceding session`, async () => {
    // Exercise the same price functions as Sarvam STT and Gemini Live on their respective fake streams.
    const charge = currency === "inr" ? heardSeconds(60) : liveAnswerCost("gemini-live-1", {
      promptTokensDetails: [{ modality: "AUDIO", tokenCount: 1_000_000 }],
    })!;
    const limit = charge[currency]!;
    const old = harness({ [currency]: limit });
    const linked = harness({ [currency]: limit });
    await old.session.handleMessage(currency === "inr" ? { type: "call.start", pair } : premium);
    const parentCallId = old.session.getState().callId;
    const late = currency === "inr" ? old.local[0]! : old.live[0]!.onCost!;
    await old.session.dispose();
    const oldEventCount = old.events.length;
    await linked.session.handleMessage({ ...premium, parentCallId });
    assert.equal(linked.session.getState().callActive, true);
    late(charge);
    await Promise.resolve();
    assert.equal(old.events.length, oldEventCount);
    assert.equal(linked.session.getState().callActive, false);
    assert.ok(linked.notice("call_limit"));
    assert.ok(linked.events.some(e => e.type === "cost" && e[currency] === limit));
    const liveCount = linked.live.length;
    await linked.session.handleMessage({ ...premium, parentCallId });
    assert.equal(linked.live.length, liveCount);
    assert.equal(linked.session.getState().callActive, false);
    await linked.session.dispose();
  });
}

it("does not apply late usage or a queued limit stop to an unrelated new call", async () => {
  const h = harness({ inr: heardSeconds(60).inr });
  await h.session.handleMessage({ type: "call.start", pair });
  const late = h.local[0]!;
  late(heardSeconds(60));
  // Start a fresh call synchronously before the prior call's queued limit check runs.
  const started = h.session.handleMessage({ type: "call.start", pair });
  await started;
  late(heardSeconds(60));
  await Promise.resolve();
  assert.equal(h.session.getState().callActive, true);
  assert.equal(h.notice("call_limit"), false);
  const costs = h.events.filter(e => e.type === "cost");
  assert.equal(costs.length, 1);
  await h.session.dispose();
});
