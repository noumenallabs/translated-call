// Offline end-to-end check. No credentials or network transport.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { hybridVendors } from "../src/hybrid.ts";
import { loadStoreConfig } from "../src/config.ts";
import { CallSession, type ServerEvent } from "../src/session.ts";
import { createSarvamTtsProvider } from "../src/vendors/sarvam-tts.ts";
import { readWav } from "./audio.ts";

const file = readWav(readFileSync(process.argv[2] ?? "test/fixtures/bn-500-synthetic.wav"));
const pcm = Buffer.concat([file, Buffer.alloc(32000)]);
let requests = 0;
const voice = createSarvamTtsProvider({
  apiKey: "offline",
  fetchImpl: async (_, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "bulbul:v4-flash");
    assert.equal(body.language_code, "te-IN");
    assert.match(body.text, /[\u0c00-\u0c7f]/u);
    requests++;
    return new Response(Buffer.alloc(4800, 4));
  },
});
const runtime = await hybridVendors(process.env.LOCAL_MODELS || "cache/hybrid", process.env.LOCAL_PYTHON || (process.platform === "win32" ? "cache/hybrid/venv/Scripts/python.exe" : "cache/hybrid/venv/bin/python"), voice, 10000);
const events: ServerEvent[] = [];
const session = new CallSession({
  ...runtime.vendors, store: loadStoreConfig("config/store.example.json"), mockMode: false,
  emit: event => events.push(event),
});
try {
  const translated = await runtime.vendors.translator.translate({
    text: "নমস্কার।", src: "bn", dst: "te", direction: "shopper", context: [],
    speakerGender: "female", listenerGender: "female",
  });
  assert.match(translated.translatedText, /[\u0c00-\u0c7f]/u);
  await session.handleMessage({ type: "call.start", pair: { shopper: "bn", stylist: "te" } });
  await session.handleMessage({ type: "call.greeting_done" });
  for (let i = 0; i < pcm.length; i += 1280) {
    await session.handleMessage({ type: "audio.chunk", sampleRate: 16000, direction: "shopper", seq: i / 1280,
      pcmBase64: pcm.subarray(i, i + 1280).toString("base64") });
    await wait(40);
  }
  for (let i = 0; i < 300 && !events.some(e => e.type === "tts.audio"); i++) await wait(50);
  assert.equal(requests, 1);
  assert.ok(events.some(e => e.type === "tts.audio"));
  console.log("Bengali → English → Telugu translation and local audio → simulated Bulbul playback passed.");
} finally {
  await session.dispose();
  runtime.close();
}
