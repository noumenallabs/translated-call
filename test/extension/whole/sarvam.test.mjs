// Sarvam chosen in the popup: the real extension in Chrome, the real server and its own Sarvam vendors, a stand-in
// WhatsApp call, and a stand-in for api.sarvam.ai. Set SHOTS to a folder to keep pictures.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../../src/config.ts';
import { buildDefaultVendors, createGatewayServer } from '../../../src/server.ts';
import { fakeSarvam } from '../../fake-sarvam.ts';
import { rmsDb, steady, tone, wait, wav, whatsApp } from '../page/stand-in.mjs';
import { CALL_PAGE, chromium, ORIGIN, pill, until } from '../popup/helpers.mjs';

const MIC = 3100;
const PRICE_HI = 'इसकी कीमत ₹18,500 है।';
let server, sarvam, dir, context, page;

before(async () => {
  sarvam = fakeSarvam({ 'The price is ₹18,500.': PRICE_HI, [PRICE_HI]: 'The price is ₹18,500.' });
  process.env.SARVAM_API_KEY = 'test-key';
  dir = mkdtempSync(join(tmpdir(), 'tc-sarvam-'));
});
after(async () => {
  await context?.close();
  await server?.close();
  sarvam.restore();
  rmSync(dir, { recursive: true, force: true });
});

async function open(env) {
  const config = loadConfig({ PORT: '0', METRICS_DIR: '', ...env });
  const vendors = buildDefaultVendors(config);
  // The language menu needs Gemini's real capability list, never a live connection.
  if (vendors.live) vendors.live.open = () => ({ sendAudio() {}, close() {} });
  server = createGatewayServer({ config, vendors });
  const { port } = await server.start();
  cpSync(fileURLToPath(new URL('../../../extension/', import.meta.url)), dir, { recursive: true });
  const worker = readFileSync(join(dir, 'background.js'), 'utf8');
  writeFileSync(join(dir, 'background.js'), worker.replace('127.0.0.1:8080', `127.0.0.1:${port}`));
  writeFileSync(join(dir, 'mic.wav'), wav(tone(MIC, 1, 48000, 0.3), 48000));
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    viewport: { width: 1120, height: 760 },
    deviceScaleFactor: 2,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`, '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${join(dir, 'mic.wav')}`, '--autoplay-policy=no-user-gesture-required'],
  });
  const headers = { 'content-type': 'text/html', 'content-security-policy': "default-src 'self' blob:;script-src 'self' blob:;style-src 'self' 'unsafe-inline'" };
  await context.route(`${ORIGIN}/**`, (route) => route.fulfill({ headers, body: CALL_PAGE }));
  await context.addInitScript(whatsApp, { module: true, CUSTOMER: 900 });
  page = await context.newPage();
  await page.goto(ORIGIN);
  await page.waitForFunction(() => wa.calls.has('change:activeCall'));
  await page.evaluate(async () => { wa.setCall('call-1', 3); await wa.capture(); });
  await until(() => pill(page), 'popup while ringing');
  await page.evaluate(async () => { wa.setState(6); await wa.play(); });
}
async function close() {
  await context.close();
  for (const socket of server.wss.clients) socket.terminate();
  await server.close();
  context = server = undefined;
}

const hear = async (who, ms = 250) => {
  await page.evaluate((w) => { wa[w].length = 0; }, who);
  await wait(ms);
  return page.evaluate((w) => wa[w].flat(), who);
};
const ownVoice = async () => steady(await hear('customer'), MIC);
const inPopup = (f, arg) => page.evaluate(([code, a]) => {
  const host = [...document.documentElement.children].find((el) => el.shadowRoot?.querySelector('.pop'));
  return host ? new Function('root', 'arg', `return (${code})(root, arg)`)(host.shadowRoot, a) : null;
}, [f.toString(), arg]);
const label = () => inPopup((root) => [root.querySelector('.msg'), root.querySelector('.cust')].find((el) => !el.hidden).textContent);
const press = async (selector) => {
  const at = await inPopup((root, s) => {
    const el = root.querySelector(s);
    el.scrollIntoView({ block: 'nearest' });
    const b = el.getBoundingClientRect();
    return [b.x + b.width / 2, b.y + b.height / 2];
  }, selector);
  await page.mouse.click(...at);
};
const item = (code) => inPopup((root, c) => {
  const el = root.querySelector(`[data-code="${c}"]`);
  return el && { checked: el.getAttribute('aria-checked') === 'true', off: el.getAttribute('aria-disabled') === 'true', text: el.textContent };
}, code);
/** The words of the subtitles. Their shadow root is closed to the page, so they are read through DevTools. */
async function subtitles() {
  const devtools = await context.newCDPSession(page);
  const { root } = await devtools.send('DOM.getDocument', { depth: -1, pierce: true });
  await devtools.detach();
  const find = (node) => node.attributes?.includes('caps') ? node : [...(node.children ?? []), ...(node.shadowRoots ?? [])].map(find).find(Boolean);
  const text = (node) => node.nodeType === 3 ? node.nodeValue : (node.children ?? []).map(text).join('|');
  const caps = find(root);
  return caps ? text(caps) : '';
}
const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };

test('Sarvam only: chosen by itself, Gemini shown as not set up, both directions', async () => {
  await open({ SARVAM_API_KEY: 'test-key' });
  await press('.sw');
  await until(async () => (await ownVoice()) < 0.02, 'own voice gone once on');
  await until(() => sarvam.stream('auto')?.audioBytes > 3200 && sarvam.stream('hi-IN')?.audioBytes > 3200, 'both voices at Sarvam');

  await press('.lang');
  await until(async () => await item('ta'), 'the settings');
  assert.equal(await item('backup'), null, 'no backup without a Gemini key');
  await shot('sarvam-only');
  await press('.lang');

  sarvam.stream('auto').hear('The price is ₹18,500.');
  await until(async () => rmsDb(await hear('customer', 100)) > -40, 'the translation to the customer');
  assert.ok(await ownVoice() < 0.02, 'own voice during a translation');
  assert.equal(sarvam.requests.at(-1).body.text, PRICE_HI);
  await wait(800);
  sarvam.stream('hi-IN').hear(PRICE_HI);
  await until(async () => rmsDb(await hear('owner', 100)) > -40, 'the translation to the owner');

  await until(async () => (await subtitles()).includes('Customer hears'), 'the subtitles');
  assert.equal(await subtitles(), `You|The price is ₹18,500.|Customer hears: “The price is ₹18,500.”|Customer|The price is ₹18,500.|${PRICE_HI}`);
  await shot('subtitles');
  await press('.cc');
  await until(async () => (await subtitles()) === '', 'subtitles hidden');
  await press('.cc');
  await until(async () => (await subtitles()).startsWith('You|'), 'subtitles back');
  await close();
});

test('Gemini key only: no translator to choose', async () => {
  await open({ GEMINI_API_KEY: 'g' });
  await press('.sw');
  await until(async () => (await ownVoice()) < 0.02, 'own voice gone once on');
  await wait(500);
  await press('.lang');
  await until(async () => await item('ta'), 'the settings');
  assert.equal(await item('backup'), null);
  await shot('sarvam-no-key');
  await close();
});

test('both keys, Odia: Sarvam translates, and the backup is greyed out', async () => {
  await open({ SARVAM_API_KEY: 'test-key', GEMINI_API_KEY: 'g' });
  await press('.lang');
  await press('[data-code="od"]');
  await press('.sw');
  await until(() => sarvam.stream('or-IN')?.audioBytes > 3200, 'the customer at Sarvam');
  await press('.lang');
  await until(async () => (await item('backup'))?.off, 'no backup for Odia');
  await close();
});
