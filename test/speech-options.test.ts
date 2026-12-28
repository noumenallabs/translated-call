import assert from "node:assert/strict";
import test from "node:test";
import { wav } from "../scripts/audio.ts";
import { googleVoiceCandidate } from "../scripts/google-voice-candidate.ts";
import { compare } from "../scripts/speech-options.ts";
import { DEFAULT_VOICES, LANGS, SARVAM_CODE } from "../src/languages.ts";
import type { TtsChunk } from "../src/vendors/types.ts";

const scenario = { owner: "en", customer: "hi", minutes: 10, charsPerSide: 200, inrPerUsd: 90, streams: 2, turns: 10 } as const;
test("two-way speech prices count both speakers", () => {
  const costs = compare(scenario);
  assert.deepEqual(Object.values(costs).map(n => n?.toFixed(2)), ["17.80", "11.24", "5.04", "2.64", "2.36", undefined, "6.56"]);
});
test("local customer synthesis saves one voice only for the four reviewed models", () => {
  for (const customer of ["od", "ml", "ta", "bn"] as const) {
    const costs = compare({ ...scenario, customer, owner: "te" });
    assert.equal(costs.sarvamWithTinyCustomer?.toFixed(2), "13.80");
    assert.equal(compare({ ...scenario, customer, minutes: 5 }).sarvamWithTinyCustomer?.toFixed(2), "6.90");
  }
  for (const customer of ["hi", "kn", "mr", "pa", "gu"] as const)
    assert.equal(compare({ ...scenario, customer }).sarvamWithTinyCustomer, null);
});
test("Odia retains Flash in one direction and excludes unverified recognition options", () => {
  const costs = compare({ ...scenario, owner: "te", customer: "od" });
  assert.equal(costs.sarvamGoogle.toFixed(2), "14.52");
  assert.equal(costs.sonioxGoogle, null);
  assert.equal(costs.groqGoogle, null);
  assert.equal(costs.cloudflareGoogle, null);
});
test("less submitted audio leaves session lengths and short clip minimums intact", () => {
  const costs = compare({ ...scenario, streams: 0.5 });
  assert.equal(costs.sonioxGoogle, compare(scenario).sonioxGoogle);
  assert.equal(costs.groqGoogle?.toFixed(2), "2.44");
  assert.equal(costs.sarvam.toFixed(2), "10.45");
});
test("reject impossible scenarios", () => {
  for (const bad of [{ minutes: NaN }, { turns: -1 }, { streams: 3 }, { inrPerUsd: Infinity }])
    assert.throws(() => compare({ ...scenario, ...bad }));
});

const request = { languageCode: "hi-IN", voice: DEFAULT_VOICES.hi.female, text: "दो", pace: 1 };
const audioContent = wav(Buffer.alloc(9602, 2), 24000).toString("base64");
async function collect(stream: AsyncIterable<TtsChunk>) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}
test("maps each supported voice and frames header-free audio with one cost event", async () => {
  for (const lang of LANGS) {
    if (lang === "od") continue;
    for (const gender of ["male", "female"] as const) {
      const languageCode = SARVAM_CODE[lang];
      const provider = googleVoiceCandidate(async body => {
        assert.equal(body.voice.name, languageCode + "-Standard-" + (gender === "female" ? "A" : "B"));
        assert.equal(body.audioConfig.sampleRateHertz, 24000);
        assert.equal(body.input.text, request.text);
        return { audioContent };
      });
      const costs: unknown[] = [];
      const chunks = await collect(provider.synthesize({ ...request, languageCode, voice: DEFAULT_VOICES[lang][gender], onCost: c => costs.push(c) }));
      assert.deepEqual(costs, [{ usd: 0.000008 }]);
      assert.deepEqual(chunks.map(c => [c.pcm16.length, c.isFinal]), [[4800, false], [4800, false], [2, true]]);
    }
  }
});
test("invalid or cancelled input never reaches transport", async () => {
  let calls = 0;
  const provider = googleVoiceCandidate(async () => { calls++; return { audioContent }; });
  for (const invalid of [{ signal: AbortSignal.abort() }, { languageCode: "od-IN" }, { languageCode: "or-IN" },
    { voice: "unknown" }, { text: " " }, { text: "क".repeat(1700) }, { pace: NaN }])
    await assert.rejects(collect(provider.synthesize({ ...request, ...invalid })));
  assert.equal(calls, 0);
});
test("late responses are counted but never played", async () => {
  const controller = new AbortController();
  const provider = googleVoiceCandidate(async (_, signal) => {
    assert.equal(signal, controller.signal);
    controller.abort();
    return { audioContent };
  });
  let billed = 0;
  const stream = provider.synthesize({ ...request, signal: controller.signal, onCost: () => billed++ });
  await assert.rejects(stream[Symbol.asyncIterator]().next(), { name: "AbortError" });
  assert.equal(billed, 1);
});
test("reject damaged, empty or wrong-rate audio", async () => {
  for (const bad of ["?", audioContent.slice(0, -4), wav(Buffer.alloc(0), 24000).toString("base64"),
    wav(Buffer.alloc(8), 16000).toString("base64")]) {
    const provider = googleVoiceCandidate(async () => ({ audioContent: bad }));
    await assert.rejects(collect(provider.synthesize(request)), /Invalid Google voice audio/);
  }
});
