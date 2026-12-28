import { createAccountHealth } from "../src/vendors/health.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTranslator } from "../src/vendors/translator.ts";

test("Sarvam credit exhaustion avoids a second request on the account", async () => {
  let calls = 0;
  const primary = { name: "sarvam-chat", kind: "mt" as const, unavailable: () => null, translate: async () => { throw new Error("HTTP 402"); } };
  const fallback = { ...primary, name: "sarvam-mayura", translate: async () => { calls++; return "नमस्ते"; } };
  const result = await createTranslator({ primary, fallback }).translate({ text: "hello", src: "en", dst: "hi", direction: "stylist", speakerGender: "female", listenerGender: "female", context: [] });
  assert.equal(calls, 0);
  assert.ok(result.flags.includes("failed"));
});

test("winning hedge cancels the outstanding request", async () => {
  let aborted = false;
  const primary = { name: "slow", kind: "mt" as const, unavailable: () => null, translate: async (_x: unknown, signal: AbortSignal) => new Promise<string>((_resolve, reject) => signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); })) };
  const fallback = { name: "fast", kind: "mt" as const, unavailable: () => null, translate: async () => "नमस्ते" };
  const result = await createTranslator({ primary, fallback, hedgeMs: 1 }).translate({ text: "hello", src: "en", dst: "hi", direction: "stylist", speakerGender: "female", listenerGender: "female", context: [] });
  assert.equal(result.translatedText, "नमस्ते");
  assert.equal(aborted, true);
});

test("100 concurrent callers share one recovery probe across reconnects, isolated by account", async () => {
  let now = 100;
  const health = createAccountHealth(() => now);
  const request = { text: "hello", src: "en", dst: "hi", direction: "stylist", speakerGender: "female", listenerGender: "female", context: [] } as const;
  let calls = 0;
  const primary = { name: "sarvam-chat", kind: "mt" as const, unavailable: () => null, async translate() {
    if (++calls === 1) throw Object.assign(new Error("HTTP 429"), { retryAfterMs: 120_000 });
    return "नमस्ते";
  }};
  const run = (account = health) => createTranslator({ primary, health: account }).translate({ ...request, context: [] });
  await run();
  now += 119_999;
  await run();
  assert.equal(calls, 1);
  await run(createAccountHealth());
  assert.equal(calls, 2);
  now++;
  await Promise.all(Array.from({ length: 100 }, () => run()));
  assert.equal(calls, 3);
  await run();
  assert.equal(calls, 4);
});

test("a rate limited fallback cannot be used again when the primary fails", async () => {
  let calls = 0;
  const primary = { name: "sarvam-chat", kind: "mt" as const, unavailable: () => null, async translate() { throw Error("HTTP 503"); } };
  const fallback = { ...primary, name: "sarvam-mayura", async translate() { calls++; throw Error("HTTP 429"); } };
  const translator = createTranslator({ primary, fallback });
  for (let i = 0; i < 2; i++) {
    await translator.translate({ text: "hello", src: "en", dst: "hi", direction: "stylist", speakerGender: "female", listenerGender: "female", context: [] });
  }
  assert.equal(calls, 1);
});
