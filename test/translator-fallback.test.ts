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
