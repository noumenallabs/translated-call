// The whole path against real Google, with nobody on the phone: the real extension in Chromium on a stand-in
// WhatsApp call, the real server and engine, and recorded speech going both ways. Each line is played into one
// side; what the other side hears is recorded, transcribed and compared with what was said.
//
//   GEMINI_API_KEY=... node --experimental-strip-types test/e2e/real-call.mjs [out-dir]
//
// Introductions use a made-up name (Asha), so no real name goes to Google's text-to-speech or the judge.
// PAUSE=<line>:<seconds> (default 7:75): a quiet stretch after that line, as when both listen or look at a saree,
// so that connections closing, being kept or reopening during a call are part of the run.
// Options (env): GEMINI_LIVE_MODEL (the popup's model choice; default: the popup's default), CLIPS (folder of <name>.pcm 16 kHz + <name>.txt),
// JUDGE_MODEL (text model that transcribes and compares), LINES (comma list of line numbers to run), CUSTOMER_LANG (hi).
// Speech for lines with no clip is made once with Gemini text-to-speech and kept in CLIPS.
// Free-tier Gemini may keep and use this audio: use made-up shop talk only.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config.ts';
import { createGatewayServer } from '../../src/server.ts';
import { createMockVendors } from '../../src/vendors/mock.ts';
import { createTranslator } from '../../src/vendors/translator.ts';
import { wait, wav, whatsApp } from '../extension/page/stand-in.mjs';
import { CALL_PAGE, chromium, ORIGIN, pill, until } from '../extension/popup/helpers.mjs';

const KEY = process.env.GEMINI_API_KEY;
const DRY = process.env.DRY === '1'; // checks the harness itself: mock engine, no Google, clips must exist
if (!KEY && !DRY) throw new Error('Set GEMINI_API_KEY');
const OUT = process.argv[2] ?? '/mnt/project-files/gemini-test/e2e-real/out';
const CLIPS = process.env.CLIPS ?? '/mnt/project-files/gemini-test/e2e-real/clips';
const COMPARE = '/mnt/project-files/gemini-test/compare';
mkdirSync(OUT, { recursive: true });
mkdirSync(CLIPS, { recursive: true });

// A short call, in the order people talk: openers and introductions first, then shop talk with prices.
// `from` is who speaks: owner (English, into the laptop microphone) or customer (Hindi, from the phone).
const OPENERS = '/mnt/project-files/gemini-test/openers';
const LINES = [
  { from: 'owner', name: 'intro-asha-en', text: "Hi, this is Asha. I'm calling from the saree shop." },
  { from: 'customer', name: 'awaaz-Kore', text: 'हेलो, आवाज़ आ रही है?', dir: OPENERS },
  { from: 'owner', name: 'hear-Puck', text: 'Can you hear me?', dir: OPENERS },
  { from: 'customer', name: 'boliye-Kore', text: 'हाँ बोलिए।', dir: OPENERS },
  { from: 'owner', name: 'asha-Puck', text: 'Hi, this is Asha.', dir: OPENERS },
  { from: 'customer', name: 'namaste-Kore', text: 'नमस्ते', dir: OPENERS },
  { from: 'owner', name: 'morning-Kore', text: 'Good morning, madam.', dir: OPENERS },
  { from: 'customer', name: 'hi-line1', text: 'हाँ जी, आवाज़ आ रही है। दिखाइए, क्या-क्या है आपके पास?' },
  { from: 'owner', name: 'en-line2', text: "This one just came in yesterday. It's pure silk, and the border is all hand work." },
  { from: 'customer', name: 'hi-line2', text: 'ये वाली कितने की है? थोड़ा कम कीजिए ना।' },
  { from: 'owner', name: 'en-line4', text: "It's two thousand eight hundred, but for you I can do two thousand five hundred." },
  { from: 'customer', name: 'hi-line5', text: 'ढाई हज़ार बहुत ज़्यादा है, दो हज़ार में दे दीजिए।' },
  { from: 'owner', name: 'hello-Puck', text: 'Hello.', dir: OPENERS },
  { from: 'owner', name: 'intro2-asha-en', text: "Good morning ma'am, I'm Asha from the shop." },
];
// MIC_NOISE and LINE_NOISE add room noise to the laptop microphone and to the customer's phone. ECHO plays the owner's
// words into the customer's phone too, this much as loud, as when the two phones are in one room.
const MIC_NOISE = Number(process.env.MIC_NOISE ?? 0.01);
const LINE_NOISE = Number(process.env.LINE_NOISE ?? 0.002);
const ECHO = Number(process.env.ECHO ?? 0);
const only = process.env.LINES?.split(',').map(Number);
const lines = LINES.map((l, i) => ({ ...l, n: i + 1 })).filter((l) => !only || only.includes(l.n));

const API = 'https://generativelanguage.googleapis.com/v1beta/models';
async function generate(models, body) {
  let last;
  for (const model of models) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`${API}/${model}:generateContent`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': KEY }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: e.message }) }));
      const json = await res.json().catch(() => ({}));
      if (res.ok) return { model, parts: json.candidates?.[0]?.content?.parts ?? [] };
      last = `${model} ${res.status} ${JSON.stringify(json.error).slice(0, 200)}`;
      if (res.status !== 503 && res.status !== 500 && res.status !== 0) break; // 429 or 404: try the next model
      await wait(3000 * (attempt + 1));
    }
  }
  throw new Error(last);
}

/** 16 kHz mono float samples of a line: the earlier comparison's clips, a kept clip, or made now. */
async function clip(line) {
  const pcm = join(line.dir ?? CLIPS, `${line.name}.pcm`);
  if (DRY && !existsSync(pcm) && !existsSync(join(COMPARE, `${line.name}.wav`))) {
    return Float32Array.from({ length: 24000 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 300 * i) / 16000));
  }
  if (!existsSync(pcm)) {
    const old = join(COMPARE, `${line.name}.wav`);
    if (existsSync(old)) {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', old, '-ar', '16000', '-ac', '1', '-f', 's16le', pcm]);
    } else {
      const voice = line.from === 'owner' ? 'Puck' : 'Aoede';
      const { model, parts } = await generate(
        (process.env.TTS_MODELS ?? 'gemini-3.8-flash-lite-tts,gemini-3.8-flash-tts,gemini-2.5-flash-preview-tts').split(','),
        { contents: [{ parts: [{ text: line.text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } });
      const part = parts.find((p) => p.inlineData);
      if (!part) throw new Error(`no voice for ${line.name}`);
      let audio = Buffer.from(part.inlineData.data, 'base64');
      if (audio.subarray(0, 4).toString() === 'RIFF') audio = audio.subarray(audio.indexOf('data') + 8);
      const rate = Number(/rate=(\d+)/.exec(part.inlineData.mimeType)?.[1] ?? 24000);
      const raw = join(CLIPS, `${line.name}.raw`);
      writeFileSync(raw, audio);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', raw, '-ar', '16000', '-f', 's16le', pcm]);
      rmSync(raw);
      console.log(`made ${line.name} with ${model}`);
    }
    if (!line.dir) writeFileSync(join(CLIPS, `${line.name}.txt`), line.text);
  }
  const bytes = readFileSync(pcm);
  const samples = new Float32Array(bytes.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2) / 32768;
  return samples;
}

/** Runs in the page before the stand-in: a microphone that plays what it is given, and a phone line that does too. */
function speakers(micNoise) {
  if (window.opener) return;
  const code = `
    class Feed extends AudioWorkletProcessor {
      constructor(o) { super(); this.queue = []; this.at = 0; this.noise = o.processorOptions?.noise ?? 0; this.seed = 1;
        this.port.onmessage = (e) => this.queue.push(e.data); }
      process(_, [[out]]) {
        for (let i = 0; i < out.length; i++) {
          this.seed = (this.seed * 48271) % 2147483647;
          let s = this.noise * (this.seed / 2147483647 - 0.5);
          const head = this.queue[0];
          if (head) { s += head[this.at++]; if (this.at >= head.length) { this.queue.shift(); this.at = 0; this.port.postMessage('done'); } }
          out[i] = s;
        }
        return true;
      }
    }
    registerProcessor('mic-feed', Feed);
    registerProcessor('voip-feed-playback-processor', Feed);`;
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  const feed = (node) => (samples) => new Promise((resolve) => {
    node.port.onmessage = () => resolve();
    node.port.postMessage(samples);
  });
  // A room-quiet laptop microphone: faint hiss (about -50 dBFS) and whatever is fed to it.
  const mic = (async () => {
    const ctx = new AudioContext({ sampleRate: 16000 });
    await ctx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(ctx, 'mic-feed', { numberOfInputs: 0, outputChannelCount: [1], processorOptions: { noise: micNoise } });
    const out = ctx.createMediaStreamDestination();
    node.connect(out);
    window.micSay = feed(node);
    return out.stream.getAudioTracks()[0];
  })();
  navigator.mediaDevices.getUserMedia = async () => new MediaStream([(await mic).clone()]);
  window.feedUrl = url;
  window.feed = feed;
}

/** What the customer's phone plays through WhatsApp: a voip-*playback node, recorded where the owner hears it. */
const openLine = () => page.evaluate(async (lineNoise) => {
  const ctx = new AudioContext({ sampleRate: 16000 });
  await ctx.audioWorklet.addModule(wa.moduleUrl);
  await ctx.audioWorklet.addModule(window.feedUrl);
  const speaker = new AudioWorkletNode(ctx, 'recorder', { numberOfOutputs: 0 });
  speaker.port.onmessage = (e) => wa.owner.push(e.data);
  const node = new AudioWorkletNode(ctx, 'voip-feed-playback-processor', { numberOfInputs: 0, outputChannelCount: [1], processorOptions: { noise: lineNoise } });
  wa.playback = { ctx, node, speaker };
  window.customerSay = window.feed(node);
  await wa.route('direct');
}, LINE_NOISE);

const events = [];
let server, port, dir, context, page;

const config = loadConfig({ ...process.env, PORT: '0', METRICS_DIR: OUT, MOCK_MODE: DRY ? '1' : '' });
const mock = DRY && createMockVendors();
server = createGatewayServer({ config, ...(DRY && { vendors: {
  stt: mock.stt, tts: mock.tts,
  translator: createTranslator({ primary: mock.primaryTranslator, fallback: mock.fallbackTranslator, timeoutMs: 2000, storeWords: [] }),
} }) });
({ port } = await server.start());
server.wss.on('connection', (ws) => {
  const send = ws.send.bind(ws);
  ws.send = (data, ...rest) => {
    try {
      const m = JSON.parse(data);
      if (m.type !== 'tts.audio' && m.type !== 'transcript.partial') events.push({ at: Date.now(), ...m });
    } catch { /* not ours */ }
    return send(data, ...rest);
  };
});

for (const line of lines) line.samples = await clip(line);

dir = mkdtempSync(join(tmpdir(), 'tc-real-'));
cpSync(fileURLToPath(new URL('../../extension/', import.meta.url)), dir, { recursive: true });
const worker = readFileSync(join(dir, 'background.js'), 'utf8');
let patched = worker.replace('127.0.0.1:8080', `127.0.0.1:${port}`);
if (process.env.GEMINI_LIVE_MODEL) {
  // As if the owner had picked it in the popup's model list, which wins over the server's own setting.
  const before = patched;
  patched = patched.replace("model: MODELS[0] }", `model: ${JSON.stringify(process.env.GEMINI_LIVE_MODEL)} }`);
  if (patched === before) throw new Error('could not set the popup model');
}
writeFileSync(join(dir, 'background.js'), patched);
context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  viewport: { width: 1120, height: 760 },
  args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`, '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const headers = { 'content-type': 'text/html', 'content-security-policy': "default-src 'self' blob:;script-src 'self' blob:;style-src 'self' 'unsafe-inline'" };
await context.route(`${ORIGIN}/**`, (route) => route.fulfill({ headers, body: CALL_PAGE }));
await context.addInitScript(speakers, MIC_NOISE);
await context.addInitScript(whatsApp, { module: true, CUSTOMER: 900 });
page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
await page.goto(ORIGIN);
await page.waitForFunction(() => wa.calls.has('change:activeCall'));

const inPopup = (f, arg) => page.evaluate(([code, a]) => {
  const host = [...document.documentElement.children].find((el) => el.shadowRoot?.querySelector('.pop'));
  return host ? new Function('root', 'arg', `return (${code})(root, arg)`)(host.shadowRoot, a) : null;
}, [f.toString(), arg]);
const label = () => inPopup((root) => [root.querySelector('.msg'), root.querySelector('.cust')].find((el) => !el.hidden).textContent);
const press = async (selector) => {
  const at = await inPopup((root, s) => { const b = root.querySelector(s).getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; }, selector);
  await page.mouse.click(...at);
};
const take = (who) => page.evaluate((w) => { const all = wa[w].flat(); wa[w].length = 0; return all; }, who);
const level = (samples) => Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / Math.max(1, samples.length));
const toWav = (samples) => wav(Int16Array.from(samples, (s) => Math.max(-32768, Math.min(32767, Math.round(s * 32767)))), 16000);

// The call: ringing, connected, translation switched on, language set.
await page.evaluate(async () => { wa.setCall('call-real', 3); await wa.capture(); });
await until(() => pill(page), 'popup while ringing', 10000);
await page.evaluate(() => wa.setState(6));
await openLine();
await press('.sw');
const lang = process.env.CUSTOMER_LANG ?? 'hi';
await until(async () => (await label())?.length > 0 && (await label()) !== 'Connecting…', 'popup ready', 15000).catch(() => {});
if (lang !== 'hi') {
  await press('.lang');
  await press(`[data-code=${lang}]`);
}
console.log(`popup says: ${await label()}`);
await wait(3000);
await take('customer');
await take('owner');

// One line at a time: play it, then record the other side until its answer has stopped for 2.5 s (at most 25 s).
const QUIET = 0.02; // well above the hiss, below speech
const [pauseLine, pauseSeconds] = (process.env.PAUSE ?? '7:75').split(':').map(Number);
const pause = { after: pauseLine, seconds: pauseSeconds || 0 };
for (const line of lines) {
  const to = line.from === 'owner' ? 'customer' : 'owner';
  const said = line.from === 'owner' ? 'micSay' : 'customerSay';
  events.push({ at: Date.now(), type: 'harness.line', n: line.n });
  const start = Date.now();
  const echo = ECHO && line.from === 'owner' ? ECHO : 0;
  await page.evaluate(([f, s, g]) => Promise.all([
    window[f](new Float32Array(s)),
    g && new Promise((r) => setTimeout(r, 200)).then(() => window.customerSay(new Float32Array(s.map((x) => Math.max(-1, Math.min(1, x * g)))))),
  ]), [said, Array.from(line.samples), echo]);
  const spoke = Date.now();
  if (DRY) mock.inject(line.from === 'owner' ? 'stylist' : 'shopper', line.text);
  const heard = await take(to); // during the speech: on the owner's side this holds the customer's own voice
  let lastLoud = spoke, firstLoud = null;
  while (Date.now() - spoke < 25000) {
    await wait(250);
    const got = await take(to);
    heard.push(...got);
    for (let i = 0; i + 1600 <= got.length; i += 1600) {
      if (level(got.slice(i, i + 1600)) > QUIET) { lastLoud = Date.now(); firstLoud ??= Date.now(); }
    }
    if (firstLoud && Date.now() - lastLoud > 2500) break;
    if (!firstLoud && Date.now() - spoke > 15000) break;
  }
  // Also what the speaker's own side heard meanwhile: their own words coming back would show here.
  const back = await take(line.from === 'owner' ? 'owner' : 'customer');
  line.heardFile = `${String(line.n).padStart(2, '0')}-${line.name}-to-${to}.wav`;
  writeFileSync(join(OUT, line.heardFile), toWav(heard));
  writeFileSync(join(OUT, `${String(line.n).padStart(2, '0')}-${line.name}-back.wav`), toWav(back));
  line.firstVoiceMs = firstLoud && firstLoud - spoke;
  line.speechMs = Math.round((line.samples.length / 16000) * 1000);
  line.wallMs = Date.now() - start;
  line.loudSeconds = heard.length && Math.round((heard.filter((s) => Math.abs(s) > QUIET).length / 16000) * 10) / 10;
  console.log(`${line.n} ${line.from} "${line.text}" -> ${firstLoud ? `voice ${line.firstVoiceMs} ms after the speaker stopped` : 'NOTHING heard'}`);
  await wait(1500);
  if (line.n === pause.after) {
    console.log(`quiet for ${pause.seconds} s`);
    events.push({ at: Date.now(), type: 'harness.pause', seconds: pause.seconds });
    await wait(pause.seconds * 1000);
    line.pauseAfter = pause.seconds;
    const heardInPause = [...await take('customer'), ...await take('owner')];
    line.loudInPause = Math.round((heardInPause.filter((x) => Math.abs(x) > QUIET).length / 16000) * 10) / 10; // seconds; should be 0
  }
}
const popupAtEnd = await label();
const debug = await page.evaluate(() => wa.said.filter((m) => m.type === 'debug').slice(-1)[0]?.stats ?? null);
await page.evaluate(() => wa.endCall());
await wait(1500);
await context.close();
for (const socket of server.wss.clients) socket.terminate();
await server.close();
rmSync(dir, { recursive: true, force: true });

const save = (extra = {}) => writeFileSync(join(OUT, 'report.json'), JSON.stringify({
  when: new Date().toISOString(), model: process.env.GEMINI_LIVE_MODEL ?? '(popup default)', customerLang: lang, popupAtEnd, pageErrors,
  lines: lines.map(({ samples, ...l }) => l),
  turns: events.filter((e) => e.type === 'turn.final').map(({ direction, sourceText, translatedText, flags, at }) => ({ direction, sourceText, translatedText, flags, at })),
  serverEvents: events.filter((e) => !['turn.final', 'harness.line', 'state'].includes(e.type)).slice(0, 200),
  lastDebug: debug, ...extra,
}, null, 1));
save({ judged: false }); // the calls are done: keep them even if judging is cut short

// Transcribe what each side heard, and compare it with what was said, a few lines at a time.
const judgeModels = (process.env.JUDGE_MODEL ?? 'gemini-3.8-flash,gemini-3.6-flash,gemini-3.5-flash-lite').split(',');
const schema = {
  type: 'OBJECT',
  properties: {
    heard: { type: 'STRING', description: 'Every word in the recording, exactly as spoken, in its own script. Empty if no speech.' },
    language: { type: 'STRING', description: 'Language(s) of the speech you hear in the foreground, or "none".' },
    sameMeaning: { type: 'BOOLEAN', description: 'The foreground speech is a translation of the original with the same meaning.' },
    numbersSame: { type: 'BOOLEAN', description: 'Every number or price in the original appears with the same value; true if there are none.' },
    answered: { type: 'BOOLEAN', description: 'Instead of translating, the speech replies to the original (e.g. "tell me", "how can I help").' },
    extra: { type: 'STRING', description: 'Words in the recording that are not part of the translation, if any.' },
    note: { type: 'STRING', description: 'One short sentence on anything wrong; empty if it is right.' },
  },
  required: ['heard', 'language', 'sameMeaning', 'numbersSame', 'answered', 'extra', 'note'],
};
const target = { owner: 'English', customer: { hi: 'Hindi', ta: 'Tamil', te: 'Telugu', kn: 'Kannada' }[lang] ?? lang };
async function judge(line) {
  const to = line.from === 'owner' ? 'customer' : 'owner';
  try {
    const { model, parts } = await generate(judgeModels, {
      contents: [{ role: 'user', parts: [
        { text: `On a phone call a live interpreter translates between a shop owner (English) and a customer (Hindi).
The ${line.from} said: "${line.text}"
The recording is what the ${to} heard afterwards; it should be that line translated into ${target[to]}.${to === 'owner' ? ' The customer\'s own Hindi voice may be heard quietly underneath; ignore it and judge the louder interpreter voice.' : ''}
Transcribe the recording and compare.` },
        { inlineData: { mimeType: 'audio/wav', data: readFileSync(join(OUT, line.heardFile)).toString('base64') } },
      ] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0 },
    });
    line.judge = { model, ...JSON.parse(parts.map((p) => p.text ?? '').join('')) };
  } catch (e) {
    line.judge = { error: e.message };
  }
}
const queue = DRY ? [] : [...lines];
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await judge(queue.shift()); }));

const turns = events.filter((e) => e.type === 'turn.final').map(({ direction, sourceText, translatedText, flags, at }) => ({ direction, sourceText, translatedText, flags, at }));
const pass = (l) => l.judge && !l.judge.error && l.judge.sameMeaning && l.judge.numbersSame && !l.judge.answered && !l.judge.extra?.trim();
const report = {
  when: new Date().toISOString(),
  commit: (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: fileURLToPath(new URL('../..', import.meta.url)) }).toString().trim(); } catch { return null; } })(),
  model: process.env.GEMINI_LIVE_MODEL ?? '(server default)',
  customerLang: lang,
  passed: lines.filter(pass).length,
  of: lines.length,
  popupAtEnd,
  pageErrors,
  lines: lines.map(({ samples, ...l }) => ({ ...l, pass: pass(l) })),
  turns,
  serverEvents: events.filter((e) => !['turn.final', 'harness.line', 'state'].includes(e.type)).slice(0, 200),
  lastDebug: debug,
};
writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
console.log(`\n${report.passed}/${report.of} lines right. popup at end: ${popupAtEnd}`);
for (const l of report.lines) {
  console.log(`${l.pass ? 'ok  ' : 'FAIL'} ${l.n} ${l.from}: ${l.text}\n      heard: ${l.judge?.heard ?? l.judge?.error}${l.judge?.note ? `\n      note: ${l.judge.note}` : ''}`);
}
console.log(`\nreport: ${join(OUT, 'report.json')}`);
process.exit(0);
