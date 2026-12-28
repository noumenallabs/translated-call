import assert from "node:assert/strict";
import { test } from "node:test";
import { createSarvamSttProvider } from "../src/vendors/sarvam-stt.ts";

test("speech recognition gets no word hints, which it writes on unclear sound though nobody said them", () => {
  let url = "";
  const stream = createSarvamSttProvider({
    apiKey: "k",
    createWebSocket: (target) => {
      url = target;
      return { readyState: 0, send() {}, close() {}, addEventListener() {} } as never;
    },
  }).openStream({ direction: "stylist", languageCode: "auto", onEvent: () => {} });
  stream.close();
  assert.deepEqual([...new URL(url).searchParams.keys()].filter((key) => /keyterm|prompt/.test(key)), []);
  assert.ok(url);
});
