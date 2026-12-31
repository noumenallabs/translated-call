import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from './index.js';

const sockets = [];
class Socket {
  constructor(url, protocols) { this.url = url; this.protocols = protocols; this.readyState = 0; this.bufferedAmount = 0; this.listeners = {}; this.sent = []; sockets.push(this); }
  addEventListener(event, fn) { (this.listeners[event] ??= []).push(fn); }
  event(event, data = {}) { for (const fn of this.listeners[event] ?? []) fn(data); }
  open() { this.readyState = 1; this.event('open'); }
  send(data) { this.sent.push(JSON.parse(data)); }
  message(data) { this.event('message', { data: JSON.stringify(data) }); }
  close() { this.readyState = 3; this.event('close'); }
}
globalThis.WebSocket = Socket;
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
const pcm = btoa(String.fromCharCode(0xe8, 0x03, 0xe8, 0x03));
afterEach(() => { sockets.length = 0; });

test('both directions use authenticated Sarvam STT, translation and 16 kHz PCM output', async () => {
  const calls = [], output = [], costs = [], failures = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts, body: JSON.parse(opts.body) });
    return url.endsWith('/translate') ? new Response(JSON.stringify({ translated_text: 'hello' })) : new Response(new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0]));
  };
  const engine = createEngine({ key: 'secret', local: 'hi-IN', remote: 'en-IN', emit: (...args) => output.push(args), fail: e => failures.push(e), usage: u => costs.push(u) });
  assert.equal(sockets.length, 2);
  assert.deepEqual(sockets[0].protocols, ['api-subscription-key.secret']);
  assert.equal(new URL(sockets[0].url).searchParams.get('language_code'), 'hi-IN');
  engine.audio('out', pcm); sockets.forEach(s => s.open());
  assert.equal(sockets[0].sent[0].event, 'audio_input');
  sockets[0].message({ event: 'transcript.final', text: 'नमस्ते', utterance_idx: 1 });
  await tick();
  sockets[1].message({ event: 'transcript.final', text: 'hello', utterance_idx: 1 });
  await tick();
  assert.deepEqual(output.map(a => a[0]), ['out', 'in']);
  assert.equal(atob(output[0][1]).length, 8);
  assert.equal(calls[0].body.source_language_code, 'hi-IN');
  assert.equal(calls[2].body.source_language_code, 'en-IN');
  assert.equal(calls[1].body.model, 'bulbul:v4-flash');
  assert.equal(calls[0].opts.headers['api-subscription-key'], 'secret');
  assert.ok(costs.at(-1).estimatedInr > 0);
  assert.deepEqual(failures, []);
  engine.close();
});

test('new speech cancels stale synthesis and signals playback interruption', async () => {
  let release; const output = [], interrupts = [], failures = [];
  globalThis.fetch = async (url) => url.endsWith('/translate') ? new Response(JSON.stringify({ translated_text: 'hello' })) : new Promise(resolve => { release = resolve; });
  const engine = createEngine({ key: 'k', local: 'hi-IN', remote: 'en-IN', emit: (...a) => output.push(a), fail: e => failures.push(e), interrupt: d => interrupts.push(d) });
  sockets.forEach(s => s.open());
  sockets[0].message({ event: 'transcript.final', text: 'hello' });
  await tick();
  engine.audio('in', pcm);
  release(new Response(new Uint8Array([1, 0, 2, 0, 3, 0])));
  await tick();
  assert.deepEqual(output, []); assert.ok(interrupts.includes('out')); assert.deepEqual(failures, []);
  engine.close();
});

test('mute blocks local sound without blocking remote playback; authentication errors are safe', async () => {
  const out = [], failures = [];
  globalThis.fetch = async url => url.endsWith('/translate') ? new Response(JSON.stringify({ translated_text: 'hello' })) : new Response(new Uint8Array([1, 0, 2, 0, 3, 0]));
  const e = createEngine({ key: 'secret', local: 'hi-IN', remote: 'en-IN', emit: (...a) => out.push(a), fail: x => failures.push(x) });
  sockets.forEach(s => s.open()); e.mute(true); e.audio('out', pcm);
  assert.equal(sockets[0].sent.length, 0);
  sockets[1].message({ event: 'transcript.final', text: 'hello' }); await tick();
  assert.equal(out[0][0], 'in');
  sockets[0].message({ event: 'error', code: 'invalid_subscription_key', message: 'secret' });
  assert.deepEqual(failures, ['authentication_failed']);
  e.close();
});

test('bounded socket backpressure fails once with no provider text or secret', () => {
  const failures = [];
  const e = createEngine({ key: 'secret', local: 'hi-IN', remote: 'en-IN', emit() {}, fail: x => failures.push(x) });
  sockets.forEach(s => s.open()); sockets[0].bufferedAmount = 300000;
  e.audio('out', pcm); e.audio('out', pcm);
  assert.deepEqual(failures, ['slow_upload']);
  assert.equal(sockets.every(s => s.readyState === 3), true);
});

test('emits bounded PCM chunks before the speech stream ends', async () => {
  let controller; const out = [];
  globalThis.fetch = async url => url.endsWith('/translate') ? new Response(JSON.stringify({ translated_text: 'hello' })) : new Response(new ReadableStream({ start(c) { controller = c; } }));
  const engine = createEngine({ key: 'k', local: 'hi-IN', remote: 'en-IN', emit: (...a) => out.push(a), fail: assert.fail });
  sockets.forEach(s => s.open()); sockets[0].message({ event: 'transcript.final', text: 'hello' });
  await tick(); controller.enqueue(new Uint8Array(60000)); await tick();
  assert.equal(out.length, 2); assert.ok(out.every(a => atob(a[1]).length <= 32000));
  controller.close(); await tick(); engine.close();
});

test('idle close waits for new speech, then reconnects without replaying old audio', async () => {
  const failures = [];
  const engine = createEngine({ key: 'k', local: 'hi-IN', remote: 'en-IN', emit() {}, fail: x => failures.push(x) });
  sockets.forEach(s => s.open());
  engine.audio('out', pcm);
  const original = sockets[0]; original.readyState = 3; original.event('close', { code: 1008 });
  for (let i = 0; i < 5; i++) engine.audio('out', btoa('\0\0'));
  assert.equal(sockets.length, 2);
  engine.audio('out', pcm);
  assert.equal(sockets.length, 3); sockets[2].open();
  assert.equal(sockets[2].sent.filter(m => m.event === 'audio_input').length, 1);
  assert.deepEqual(failures, []); engine.close();
});

test('structured STT errors terminate with safe authentication and quota codes', () => {
  for (const [code, expected] of [['invalid_api_key', 'authentication_failed'], ['insufficient_quota', 'quota_exhausted'], ['unknown', 'provider_error']]) {
    const failures = [];
    const e = createEngine({ key: 'k', local: 'hi-IN', remote: 'en-IN', emit() {}, fail: x => failures.push(x) });
    const socket = sockets.at(-2); socket.open(); socket.message({ event: 'error', error: { code, message: 'private text' } });
    assert.deepEqual(failures, [expected]); e.close();
  }
});

test('structured HTTP 429 quota errors do not retry or leak response text', async () => {
  const failures = []; let requests = 0;
  globalThis.fetch = async () => { requests++; return new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'private' } }), { status: 429 }); };
  const e = createEngine({ key: 'k', local: 'hi-IN', remote: 'en-IN', emit() {}, fail: x => failures.push(x) });
  sockets.forEach(s => s.open()); sockets[0].message({ event: 'transcript.final', text: 'hello' });
  await tick(); assert.deepEqual(failures, ['quota_exhausted']); assert.equal(requests, 1); e.close();
});
