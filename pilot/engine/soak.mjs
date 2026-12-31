// Offline 25-engine simulation; --realtime runs the same 120-minute workload in wall time.
import assert from 'node:assert/strict';
import { createEngine } from './index.js';
const realtime = process.argv.includes('--realtime');
const realSetTimeout = globalThis.setTimeout;
let now = 0, nextId = 1, peakTimers = 0, peakSockets = 0, liveSockets = 0, peakRequests = 0, requests = 0;
const timers = new Map();
if (!realtime) {
  globalThis.setTimeout = (fn, ms = 0) => schedule(fn, ms, 0);
  globalThis.setInterval = (fn, ms = 0) => schedule(fn, ms, ms);
  globalThis.clearTimeout = globalThis.clearInterval = id => timers.delete(id);
}
function schedule(fn, ms, interval) {
  const id = nextId++; timers.set(id, { fn, at: now + ms, interval }); peakTimers = Math.max(peakTimers, timers.size); return id;
}
async function advance(ms) {
  if (realtime) return new Promise(resolve => realSetTimeout(resolve, ms));
  const end = now + ms;
  for (;;) {
    let next, id;
    for (const [i, t] of timers) if (t.at <= end && (!next || t.at < next.at)) { next = t; id = i; }
    if (!next) break;
    now = next.at;
    if (next.interval) next.at += next.interval; else timers.delete(id);
    next.fn();
  }
  now = end;
}
class FakeSocket {
  static all = []; static slots = []; static free = [];
  constructor(url) { const parity = new URL(url).searchParams.get('language_code') === 'hi-IN' ? 0 : 1; const available = FakeSocket.free.findIndex(slot => slot % 2 === parity); this.slot = available < 0 ? FakeSocket.slots.length : FakeSocket.free.splice(available, 1)[0]; FakeSocket.slots[this.slot] = this; this.readyState = 0; this.bufferedAmount = 0; this.handlers = {}; this.sent = 0; FakeSocket.all.push(this); liveSockets++; peakSockets = Math.max(peakSockets, liveSockets); queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.event('open'); } }); }
  addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
  event(type, data = {}) { for (const fn of this.handlers[type] ?? []) fn(data); }
  send(data) { if (JSON.parse(data).event === 'audio_input') this.sent++; }
  message(value) { this.event('message', { data: JSON.stringify(value) }); }
  close() { if (this.readyState === 3) return; this.readyState = 3; liveSockets--; FakeSocket.free.push(this.slot); this.event('close'); }
}
globalThis.WebSocket = FakeSocket;
globalThis.fetch = async url => {
  requests++; peakRequests = Math.max(peakRequests, requests);
  try { return url.endsWith('/translate') ? new Response(JSON.stringify({ translated_text: 'hello' })) : new Response(new Uint8Array([1, 0, 2, 0, 3, 0])); }
  finally { requests--; }
};
const speech = btoa(String.fromCharCode(0xe8, 3, 0xe8, 3));
const silence = btoa('\0'.repeat(19200));
const errors = [], engines = [], outputs = { out: 0, in: 0 };
for (let i = 0; i < 25; i++) engines.push(createEngine({ key: 'offline-fake', local: 'hi-IN', remote: 'en-IN', emit: d => outputs[d]++, fail: e => errors.push(e) }));
const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
await settle();
for (let minute = 0; minute < 120; minute++) {
  for (let i = 0; i < engines.length; i++) {
    const engine = engines[i], direction = minute % 2 ? 'in' : 'out';
    if (minute % 20 === 0) { engine.mute(true); engine.audio('out', speech); engine.mute(false); }
    engine.audio(direction, silence);
    engine.audio(direction, speech);
    const socket = FakeSocket.slots[i * 2 + (direction === 'in' ? 1 : 0)];
    assert.ok(socket, 'both recognition sockets stay available');
    socket.message({ event: 'transcript.final', text: 'hello', utterance_idx: minute });
    engine.audio(direction, silence);
  }
  await settle();
  // One socket disconnects every 15 minutes; wait through bounded retry.
  if (minute % 15 === 14) {
    for (const socket of FakeSocket.all.filter(s => s.readyState === 1).slice(0, 1)) socket.close();
    await advance(2000); await settle();
  }
  await advance(60000 - (minute % 15 === 14 ? 2000 : 0)); await settle();
  assert.equal(errors.length, 0, `terminal errors at minute ${minute}`);
  assert.equal(liveSockets, 50);
  assert.ok(!timers.size || timers.size <= 100, 'bounded timers');
}
assert.deepEqual(outputs, { out: 1500, in: 1500 }, 'every synthetic transcript produced speech');
for (const engine of engines) engine.close();
await settle();
assert.equal(liveSockets, 0);
if (!realtime) assert.equal(timers.size, 0);
console.log(JSON.stringify({ engines: engines.length, simulatedMinutes: 120, realtime, outputs, peakSockets, peakTimers: realtime ? 'not instrumented' : peakTimers, peakRequests, errors: errors.length, remainingSockets: liveSockets, remainingTimers: realtime ? 'not instrumented' : timers.size }));
