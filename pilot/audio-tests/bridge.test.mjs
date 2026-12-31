import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const code = readFileSync(new URL('../bridge.js', import.meta.url), 'utf8');
function setup() {
  const listeners = {}, sent = [], page = [];
  const callbacks = {};
  const port = { postMessage: m => sent.push(m), disconnect() {},
    onMessage: { addListener: f => callbacks.message = f }, onDisconnect: { addListener: f => callbacks.disconnect = f } };
  const window = { addEventListener: (name, fn) => listeners[name] = fn, postMessage: m => page.push(m) };
  window.top = window;
  const context = { window, globalThis: { origin: 'https://web.whatsapp.com' }, chrome: { runtime: { connect: ({name}) => { assert.equal(name, 'pilot'); return port; } } }, setInterval: f => (callbacks.heartbeat = f, 1), clearInterval() {}, setTimeout: f => (callbacks.retry = f, 2), clearTimeout() {} };
  vm.runInNewContext(code, context);
  const fromPage = data => listeners.message({ source: window, origin: 'https://web.whatsapp.com', data: {__tc:'page', ...data} });
  return { sent, page, callbacks, fromPage, listeners };
}
test('call-bound activation, bounded audio, heartbeat and disconnect', () => {
  const s = setup();
  s.fromPage({type:'call', state:'connected', id:'c1', muted:false, raw:false, muteRead:'whatsapp'});
  s.callbacks.message({type:'activate', enabled:true, id:'old'});
  assert.equal(s.page.at(-2).on, false);
  s.callbacks.message({type:'activate', enabled:true, id:'c1'});
  assert.equal(s.page.at(-1).on, true);
  s.fromPage({type:'audio', from:'owner', pcm:'AAAA'});
  assert.equal(s.sent.at(-1).direction, 'out');
  const n = s.sent.length;
  s.fromPage({type:'audio', from:'owner', pcm:'A'.repeat(131076)});
  assert.equal(s.sent.length, n);
  s.callbacks.message({type:'audio', direction:'in', pcm:'AAAA', sampleRate:16000});
  assert.equal(s.page.at(-1).to, 'owner');
  s.callbacks.message({type:'interrupt', direction:'out'});
  assert.equal(s.page.at(-1).type, 'interrupt');
  s.callbacks.heartbeat();
  assert.equal(s.page.at(-1).type, 'hello');
  s.callbacks.disconnect();
  assert.equal(s.page.at(-2).on, false);
  assert.equal(s.page.at(-1).type, 'stop');
  s.callbacks.retry();
  assert.equal(s.page.at(-1).type, 'hello');
  const afterDisconnect = s.sent.length;
  s.fromPage({type:'audio', from:'owner', pcm:'AAAA'});
  assert.equal(s.sent.length, afterDisconnect);
});
test('mute and call replacement deactivate and flush', () => {
  const s = setup();
  s.fromPage({type:'call', state:'connected', id:'c1', muteRead:'whatsapp'});
  s.callbacks.message({type:'activate', enabled:true, id:'c1'});
  s.fromPage({type:'call', state:'connected', id:'c1', muted:true, muteRead:'whatsapp'});
  assert.equal(s.page.at(-1).type, 'stop');
  const n = s.sent.length;
  s.fromPage({type:'audio', from:'owner', pcm:'AAAA'});
  assert.equal(s.sent.length, n);
  s.fromPage({type:'call', state:'connected', id:'c2', muted:false, muteRead:'whatsapp'});
  s.callbacks.message({type:'activate', enabled:true, id:'c1'});
  assert.equal(s.page.at(-2).on, false);
});
test('unreadable mute rejects activation and page heartbeats are authoritative', () => {
  const s = setup();
  s.fromPage({type:'call', state:'connected', id:'c1', muted:false, raw:false, muteRead:'guess'});
  assert.equal(s.sent.at(-1).raw, true);
  s.callbacks.message({type:'activate', enabled:true, id:'c1'});
  assert.equal(s.sent.at(-1).type, 'stop');
  assert.equal(s.page.at(-2).on, false);
  const n = s.sent.length;
  s.callbacks.heartbeat();
  assert.equal(s.sent.length, n);
  assert.equal(s.page.at(-1).type, 'hello');
});
