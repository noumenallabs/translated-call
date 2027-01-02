import { strict as assert } from "node:assert";
import { it } from "node:test";
import { createSarvamSttProvider } from "../src/vendors/sarvam-stt.ts";
import { FakeStt } from "./fake-sarvam.ts";

it("retains the newest audio when one frame exceeds the replay limit", async () => {
  const sockets: FakeStt[] = [];
  const stream = createSarvamSttProvider({ apiKey: "k", replayBufferMs: 1000, createWebSocket: (u, p) => { const s = new FakeStt(u, p); sockets.push(s); return s; } }).openStream({ direction: "stylist", languageCode: "en-IN", onEvent() {} });
  stream.sendAudio(Buffer.alloc(64000, 1));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sockets[0]!.audioBytes, 32000);
  stream.close();
});

it("ignores repeated final events and stale events after a disconnect", async () => {
  const sockets: FakeStt[] = [];
  const events: string[] = [];
  const stream = createSarvamSttProvider({ apiKey: "k", reconnectDelayMs: 1, createWebSocket: (u, p) => { const s = new FakeStt(u, p); sockets.push(s); return s; } }).openStream({ direction: "stylist", languageCode: "en-IN", onEvent(e) { if (e.type === "final") events.push(e.text ?? ""); } });
  await new Promise((r) => setTimeout(r, 0));
  sockets[0]!.message({ event: "transcript.final", utterance_idx: 1, text: "one" });
  sockets[0]!.message({ event: "transcript.final", utterance_idx: 1, text: "one" });
  sockets[0]!.close(1006);
  await new Promise((r) => setTimeout(r, 10));
  sockets[0]!.message({ event: "transcript.final", utterance_idx: 2, text: "stale" });
  sockets[1]!.message({ event: "transcript.final", utterance_idx: 1, text: "two" });
  assert.deepEqual(events, ["one", "two"]);
  stream.close();
});

it("bounds sixty seconds of digital silence while preserving quiet speech", async () => {
  const sockets: FakeStt[] = [];
  const stream = createSarvamSttProvider({ apiKey: "k", createWebSocket: (u, p) => { const s = new FakeStt(u, p); sockets.push(s); return s; } }).openStream({ direction: "stylist", languageCode: "en-IN", onEvent() {} });
  await new Promise((r) => setTimeout(r, 0));
  const soft = Buffer.from(new Int16Array(320).fill(200).buffer); // quiet speech, above the room's noise
  stream.sendAudio(soft);
  for (let i = 0; i < 3000; i++) stream.sendAudio(Buffer.alloc(640));
  assert.equal(sockets[0]!.audioBytes, 640 + 35200);
  stream.sendAudio(soft);
  assert.equal(sockets[0]!.audioBytes, 1280 + 35200);
  stream.close();
});

it("simulates an hour of short turns and idle reconnects with an audio byte budget", async () => {
  let now = 0;
  const sockets: FakeStt[] = [];
  const heard: string[] = [];
  const stream = createSarvamSttProvider({
    apiKey: "k",
    now: () => now,
    createWebSocket(url, protocols) {
      const socket = new FakeStt(url, protocols);
      sockets.push(socket);
      return socket;
    },
  }).openStream({
    direction: "shopper",
    languageCode: "hi-IN",
    onEvent(event) { if (event.type === "final") heard.push(event.text ?? ""); },
  });
  try {
    await Promise.resolve();
    const quiet = Buffer.alloc(3200);
    const speech = Buffer.alloc(3200, 8);
    for (let turn = 0; turn < 30; turn++) {
      // 2 seconds talking, 118 seconds of zeros, idle close a minute after the last audio.
      for (let step = 0; step < 1200; step++) {
        stream.sendAudio(step < 20 ? speech : quiet);
        if (step === 0) await Promise.resolve();
        if (step === 30) {
          const msg = { event: "transcript.final", utterance_idx: 0, text: "turn " + turn };
          sockets.at(-1)!.message(msg);
          sockets.at(-1)!.message(msg);
        }
        if (step === 640) sockets.at(-1)!.close(1008);
        now += 100;
      }
    }
    assert.equal(now, 3_600_000);
    assert.equal(sockets.length, 30, "only new speech should reopen an idle stream");
    assert.deepEqual(heard, Array.from({ length: 30 }, (_, i) => "turn " + i));
    assert.ok(sockets.every(socket => socket.audioBytes === 64_000 + 35_200));
  } finally { stream.close(); }
});

it("gives a new connection the whole of a line that a drop cut into", async () => {
  const sockets: FakeStt[] = [];
  let t = 0;
  const stream = createSarvamSttProvider({ apiKey: "k", now: () => t, reconnectDelayMs: 1, createWebSocket: (u, p) => { const s = new FakeStt(u, p); sockets.push(s); return s; } }).openStream({ direction: "stylist", languageCode: "en-IN", onEvent() {} });
  await new Promise((r) => setTimeout(r, 0));
  const second = Buffer.alloc(32_000, 20);
  for (let i = 0; i < 5; i++, t += 1000) stream.sendAudio(second);
  sockets[0]!.close(1006);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sockets[1]!.audioBytes, 5 * second.length);
  stream.close();
});

const talk = Buffer.from(Int16Array.from({ length: 1600 }, (_, i) => (i % 2 ? 6000 : -6000)).buffer); // 100 ms

it("replaces a connection that takes speech and answers nothing, and sends the speech again", async () => {
  const sockets: FakeStt[] = [];
  const events: string[] = [];
  const stream = createSarvamSttProvider({ apiKey: "k", createWebSocket: (u, p) => { const s = new FakeStt(u, p); sockets.push(s); return s; } })
    .openStream({ direction: "stylist", languageCode: "auto", onEvent: (e) => events.push(e.type) });
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 49; i++) stream.sendAudio(talk);
  assert.equal(sockets.length, 1);
  stream.sendAudio(talk); // 5 s
  assert.equal(sockets.length, 2);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sockets[1]!.audioBytes, 50 * talk.length, "nothing said is lost");
  assert.deepEqual(events, ["reconnecting"]);
  // Music or a loud fan brings no words either: it isn't replaced again as soon.
  for (let i = 0; i < 60; i++) stream.sendAudio(talk);
  assert.equal(sockets.length, 2);
  stream.close();
});

it("keeps a connection that answers, however long the speech", async () => {
  const sockets: FakeStt[] = [];
  const stream = createSarvamSttProvider({ apiKey: "k", createWebSocket: (u, p) => { const s = new FakeStt(u, p); sockets.push(s); return s; } })
    .openStream({ direction: "stylist", languageCode: "auto", onEvent() {} });
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 300; i++) {
    if (i % 30 === 0) sockets[0]!.message({ event: "transcript.partial", utterance_idx: 0, text: "this saree" });
    stream.sendAudio(talk);
  }
  assert.equal(sockets.length, 1);
  stream.close();
});

it("says when the internet here is too slow for the sound, once in a while", async () => {
  const events: unknown[] = [];
  let socket!: FakeStt & { bufferedAmount?: number };
  const stream = createSarvamSttProvider({ apiKey: "k", createWebSocket: (u, p) => (socket = new FakeStt(u, p)) })
    .openStream({ direction: "stylist", languageCode: "auto", onEvent: (e) => events.push(e.error) });
  await new Promise((r) => setTimeout(r, 0));
  socket.bufferedAmount = 300_000;
  for (let i = 0; i < 80; i++) stream.sendAudio(talk);
  assert.deepEqual(events, ["slow_upload"]);
  stream.close();
});
