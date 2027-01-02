// A page that uses audio the way WhatsApp Web's call code does (same nodes, names and constraints), with page.js in it.
// `customer` is what WhatsApp would send to the customer, `owner` what reaches the owner's speaker.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function loadPlaywright() {
  const localRequire = createRequire(import.meta.url);
  try {
    return localRequire('playwright');
  } catch {
    return localRequire(join(execSync('npm root -g').toString().trim(), 'playwright'));
  }
}
const { chromium } = loadPlaywright();

export const MIC = 500; // Hz, the owner's voice
export const CUSTOMER = 900;
export const VOICE = 1500; // translations
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 16-bit samples of one or more tones, each `amplitude` loud. */
export function tone(hertz, seconds, rate = 24000, amplitude = 0.4) {
  const all = [hertz].flat();
  return Int16Array.from({ length: Math.round(seconds * rate) }, (_, i) =>
    32767 * amplitude * all.reduce((sum, f) => sum + Math.sin((2 * Math.PI * f * i) / rate), 0));
}
export const base64 = (samples) => Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64');

/** How loud one frequency is in some samples: 1 for a full-scale sine. */
export function loudness(samples, hertz, rate = 16000) {
  let re = 0, im = 0, weight = 0;
  for (let i = 0; i < samples.length; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (samples.length - 1));
    re += w * samples[i] * Math.cos((2 * Math.PI * hertz * i) / rate);
    im += w * samples[i] * Math.sin((2 * Math.PI * hertz * i) / rate);
    weight += w;
  }
  return (2 * Math.hypot(re, im)) / weight;
}
/** The same from the middle one of many short pieces: the fake microphone skips a little when its file starts again. */
export function steady(samples, hertz, rate) {
  const pieces = Array.from({ length: Math.floor(samples.length / 800) }, (_, i) => loudness(samples.slice(i * 800, i * 800 + 800), hertz, rate));
  return pieces.sort((a, b) => a - b)[pieces.length >> 1];
}
export const rmsDb = (samples) => 10 * Math.log10(samples.reduce((sum, s) => sum + s * s, 0) / samples.length);
export const pcmOf = (frames) => frames.flatMap(({ pcm }) => {
  const bytes = Buffer.from(pcm, 'base64');
  return Array.from({ length: bytes.length / 2 }, (_, i) => bytes.readInt16LE(i * 2) / 32768);
});

export function wav(samples, rate) {
  const head = Buffer.alloc(44);
  head.write('RIFF'); head.writeUInt32LE(36 + samples.byteLength, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([head, Buffer.from(samples.buffer)]);
}

export async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'tc-page-'));
  // Chromium inserts silence when the fake WAV loops. Keep it longer than any
  // single case so a loop cannot look like the start of the mute ramp.
  const second = tone(MIC, 1, 48000, 0.3);
  const continuous = new Int16Array(second.length * 32);
  for (let i = 0; i < continuous.length; i += second.length) continuous.set(second, i);
  writeFileSync(join(dir, 'mic.wav'), wav(continuous, 48000));
  const server = createServer((_, res) => res.setHeader('content-type', 'text/html').end('<!doctype html><title>stand-in</title>'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch({
    channel: 'chromium',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${join(dir, 'mic.wav')}`,
      '--autoplay-policy=no-user-gesture-required'],
  });
  const code = readFileSync(new URL('../../../extension/page.js', import.meta.url), 'utf8');
  return {
    url,
    async open({ module = true } = {}) {
      const context = await browser.newContext();
      await context.addInitScript(whatsApp, { module, CUSTOMER });
      await context.addInitScript(code);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (!/ScriptProcessorNode is deprecated/.test(m.text())) errors.push(m.text()); });
      await page.goto(url);
      const run = (f, arg) => page.evaluate(f, arg);
      if (module) await page.waitForFunction(() => wa.calls.has('change:activeCall'));
      return {
        page, context, run, errors,
        tell: (type, fields) => run((m) => postMessage({ __tc: 'ext', ...m }, location.origin), { type, ...fields }),
        voice: (to, id, samples, sampleRate = 24000, last = true) =>
          run((m) => postMessage({ __tc: 'ext', ...m }, location.origin), { type: 'voice', to, id, pcm: base64(samples), sampleRate, last }),
        said: (type) => run((t) => wa.said.filter((m) => m.type === t), type),
        forget: () => run(() => { wa.said.length = 0; }),
        /** What was heard in the last or the next `ms`, at 16 kHz. */
        hear: async (who, ms = 250) => {
          await run((w) => { wa[w].length = 0; }, who);
          await wait(ms);
          return run((w) => wa[w].flat(), who);
        },
        connected: () => run(async () => { wa.setCall('call-1', 6); await wa.capture(); await wa.play(); }),
      };
    },
    async close() {
      await browser.close();
      server.close();
      rmSync(dir, { recursive: true });
    },
  };
}

/** Runs in the page, before page.js. */
export function whatsApp({ module, CUSTOMER }) {
  if (window.opener) return;
  const recorder = `registerProcessor('recorder', class extends AudioWorkletProcessor {
    constructor() { super(); this.block = []; }
    process([[input]]) {
      this.block.push(...(input ?? new Float32Array(128)));
      if (this.block.length >= 512) { this.port.postMessage(this.block); this.block = []; }
      return true;
    }
  });
  registerProcessor('voip-shared-buffer-playback-processor', class extends AudioWorkletProcessor {
    constructor({ processorOptions: o }) { super(); this.o = o; }
    process(_, [[out]]) {
      for (let i = 0; i < 128; i++) for (const f of this.o.hertz) out[i] = (f === this.o.hertz[0] ? 0 : out[i]) + 0.3 * Math.sin(2 * Math.PI * f * (currentFrame + i) / sampleRate);
      return true;
    }
  });
  registerProcessor('something-else', class extends AudioWorkletProcessor { process(_, [[out]]) { out.fill(0.1); return true; } });`;
  const moduleUrl = URL.createObjectURL(new Blob([recorder], { type: 'text/javascript' }));

  class Emitter {
    listeners = {};
    has(event) { return Boolean(this.listeners[event]?.length); }
    on(event, f) { (this.listeners[event] ??= []).push(f); }
    off(event, f) { this.listeners[event] = (this.listeners[event] ?? []).filter((g) => g !== f); }
    trigger(event, ...args) { for (const f of this.listeners[event] ?? []) f(...args); }
  }

  const calls = Object.assign(new Emitter(), { isInConnectedCall: false, pendingOutgoingCall: null });
  if (module) setTimeout(() => { window.require = (name) => (name === 'WAWebCallCollection' ? calls
    : name === 'WAWebCollections' ? { Chat: { get: (jid) => wa.chats[jid] } } : null); }, 300);

  // Everything that reaches a speaker is also recorded. page.js never sees this.
  const connect = AudioNode.prototype.connect;
  const speakers = new WeakMap();
  AudioNode.prototype.connect = function (to, ...rest) {
    if (to instanceof AudioDestinationNode && speakers.has(to.context)) connect.call(this, speakers.get(to.context));
    return connect.call(this, to, ...rest);
  };
  const disconnect = AudioNode.prototype.disconnect;
  AudioNode.prototype.disconnect = function (to, ...rest) {
    if (to instanceof AudioDestinationNode && speakers.has(to.context)) disconnect.call(this, speakers.get(to.context));
    return to === undefined ? disconnect.call(this) : disconnect.call(this, to, ...rest);
  };
  const native = navigator.mediaDevices.getUserMedia;
  navigator.mediaDevices.getUserMedia = async function (constraints) {
    wa.opened++;
    const stream = await native.call(this, constraints);
    wa.real.push(...stream.getAudioTracks());
    return stream;
  };

  async function record(ctx, into) {
    const node = new AudioWorkletNode(ctx, 'recorder', { numberOfOutputs: 0 });
    node.port.onmessage = (e) => { if (into) into.push(e.data); };
    return node;
  }

  window.wa = {
    calls, chats: {}, said: [], customer: [], owner: [], real: [], opened: 0,
    constraints: { video: false, audio: { sampleRate: 16000, channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } },
    setCall(id, state = 6, muted = false, who = {}) {
      const call = Object.assign(new Emitter(), { id, selfMicMuted: muted, state, getState() { return this.state; }, ...who });
      calls.activeCall = call;
      calls.trigger('change:activeCall', call);
      wa.setState(state);
      return call;
    },
    setState(state) {
      calls.activeCall.state = state;
      calls.activeCall.trigger('change:state');
      calls.isInConnectedCall = state === 6;
      calls.trigger('change:isInConnectedCall', state === 6);
    },
    mute(muted) {
      calls.activeCall.selfMicMuted = muted;
      calls.activeCall.trigger('change:selfMicMuted');
    },
    endCall() {
      calls.activeCall = null;
      calls.trigger('change:activeCall', null);
      calls.isInConnectedCall = false;
      calls.trigger('change:isInConnectedCall', false);
    },
    async capture(devices = navigator.mediaDevices, constraints = wa.constraints) {
      const stream = await devices.getUserMedia(constraints);
      if (!wa.captureContext) {
        wa.captureContext = new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' });
        await wa.captureContext.audioWorklet.addModule(moduleUrl);
        wa.captureNode = await record(wa.captureContext, wa.customer);
      }
      wa.source?.disconnect();
      wa.source = wa.captureContext.createMediaStreamSource(stream);
      wa.source.connect(wa.captureNode);
      wa.stream = stream;
      return stream;
    },
    async play({ sampleRate = 16000, hertz = [CUSTOMER], route = 'direct' } = {}) {
      const ctx = new AudioContext({ sampleRate, latencyHint: 'interactive' });
      await ctx.audioWorklet.addModule(moduleUrl);
      const speaker = await record(ctx, wa.owner);
      const node = route === 'script' ? ctx.createScriptProcessor(256, 1, 1)
        : new AudioWorkletNode(ctx, 'voip-shared-buffer-playback-processor', { numberOfInputs: 0, outputChannelCount: [1], processorOptions: { hertz } });
      if (route === 'script') {
        let at = 0;
        node.onaudioprocess = (e) => { const out = e.outputBuffer.getChannelData(0); for (let i = 0; i < out.length; i++) out[i] = 0.3 * Math.sin(2 * Math.PI * hertz[0] * at++ / sampleRate); };
      }
      wa.playback = { ctx, node, speaker };
      await wa.route(route === 'direct' ? 'direct' : 'element');
      return ctx;
    },
    route(route) {
      const { ctx, node, speaker } = wa.playback;
      if (route === 'direct') {
        speakers.set(ctx, speaker);
        node.connect(ctx.destination);
        return;
      }
      const out = ctx.createMediaStreamDestination();
      node.connect(out);
      const element = new Audio();
      element.srcObject = out.stream;
      // The recorder listens to what the element plays.
      ctx.createMediaStreamSource(out.stream).connect(speaker);
      Object.assign(wa.playback, { out, element });
      return element.play();
    },
    stopPlayback() {
      wa.playback.node.disconnect();
      return wa.playback.ctx.close();
    },
    moduleUrl,
  };
  addEventListener('message', (e) => { if (e.data?.__tc === 'page') wa.said.push({ ...e.data, at: performance.now() }); });
}
