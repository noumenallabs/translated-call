import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSarvamConfig } from "../src/config.ts";

test("Sarvam-only startup excludes other engines and refuses mock mode or an unreachable port", () => {
  const env = { SARVAM_API_KEY: "test-only", GEMINI_API_KEY: "unused", TRANSLATION_ENGINE: "gemini-live" };
  const config = loadSarvamConfig(env);
  assert.equal(config.geminiLive, undefined);
  assert.equal(config.sharesWithGoogle, false);
  assert.equal(config.mockMode, false);
  assert.throws(() => loadSarvamConfig({ ...env, SARVAM_API_KEY: " " }), /SARVAM_API_KEY/);
  for (const key of ["MOCK_MODE", "ALLOW_MOCK_FALLBACK"]) {
    assert.throws(() => loadSarvamConfig({ ...env, [key]: "1" }), /MOCK_MODE/);
  }
  assert.throws(() => loadSarvamConfig({ ...env, PORT: "8000" }), /8080/);
});
