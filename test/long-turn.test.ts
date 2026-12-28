import assert from "node:assert/strict";
import { test } from "node:test";
import { createSarvamSttProvider } from "../src/vendors/sarvam-stt.ts";

const frame = (level: number) => Buffer.from(new Int16Array(640).fill(level).buffer); // 40 ms
const LOUD = frame(3000), QUIET = frame(20);

function start() {
  let at = 0;
  const pauses: Array<{ at: number; ms: number }> = [];
  const stream = createSarvamSttProvider({
    apiKey: "k",
    now: () => at,
    deafMs: 60_000, // this stand-in never answers, which would otherwise look like a dead connection
    createWebSocket: () => ({
      readyState: 1,
      send(data: unknown) {
        const message = JSON.parse(String(data));
        if (message.event === "config.update") pauses.push({ at, ms: message.silence_duration_ms });
      },
      close() {},
      addEventListener() {},
    }) as never,
  }).openStream({ direction: "stylist", languageCode: "auto", onEvent: () => {} });
  const send = (sound: Buffer, ms: number) => {
    for (const end = at + ms; at < end; at += 40) stream.sendAudio(sound);
  };
  return { stream, send, pauses };
}

test("a click or a short sound doesn't start the clock that cuts the sentence after it", () => {
  const { stream, send, pauses } = start();
  send(LOUD, 80); // a click, which brings no words back
  send(QUIET, 5000);
  send(LOUD, 4000); // one sentence, well under 6 s
  assert.deepEqual(pauses, []);
  stream.close();
});

test("after 6 s of speech without a real pause, a short pause ends the line", () => {
  const { stream, send, pauses } = start();
  for (let i = 0; i < 4; i++) {
    send(LOUD, 1600);
    send(QUIET, 320); // a breath
  }
  assert.equal(pauses[0]?.ms, 250);
  assert.ok(pauses[0]!.at >= 6000 && pauses[0]!.at < 6100);
  stream.close();
});
