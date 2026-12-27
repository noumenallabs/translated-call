// Everything together: the real extension in Chrome, the real server with mock voices, and a stand-in WhatsApp call.
// Set SHOTS to a folder to keep pictures.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../../src/config.ts';
import { createGatewayServer } from '../../../src/server.ts';
import { createMockVendors } from '../../../src/vendors/mock.ts';
import { createTranslator } from '../../../src/vendors/translator.ts';
import { loudness, rmsDb, steady, tone, wait, wav, whatsApp } from '../page/stand-in.mjs';
import { CALL_PAGE, chromium, ORIGIN, pill, until } from '../popup/helpers.mjs';

const MIC = 3100; // Hz, away from the mock voices
const mock = createMockVendors();
let server, port, dir, context, page;

async function startServer() {
  server = createGatewayServer({
    config: loadConfig({ PORT: String(port ?? 0), MOCK_MODE: '1', METRICS_DIR: '' }),
    vendors: {
      stt: mock.stt, tts: mock.tts,
      translator: createTranslator({ primary: mock.primaryTranslator, fallback: mock.fallbackTranslator, timeoutMs: 2000, storeWords: [] }),
    },
  });
  ({ port } = await server.start());
}
async function stopServer() {
  for (const socket of server.wss.clients) socket.terminate();
  await server.close();
}

before(async () => {
  await startServer();
  dir = mkdtempSync(join(tmpdir(), 'tc-whole-'));
  cpSync(fileURLToPath(new URL('../../../extension/', import.meta.url)), dir, { recursive: true });
  const worker = readFileSync(join(dir, 'background.js'), 'utf8');
  assert.ok(worker.includes('127.0.0.1:8080'));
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
});
after(async () => {
  await context?.close();
  await stopServer();
  rmSync(dir, { recursive: true, force: true });
});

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
  const at = await inPopup((root, s) => { const b = root.querySelector(s).getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; }, selector);
  await page.mouse.click(...at);
};
const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
const opened = () => page.evaluate(() => wa.said.filter((m) => m.type === 'voice-end' && m.to === 'customer').length);

test('a call: off at first, both directions once on, off, languages, server gone and back, hang up', async () => {
  assert.equal(await pill(page), null);
  await page.evaluate(async () => { wa.setCall('call-1', 3); await wa.capture(); });
  await until(() => pill(page), 'popup while ringing');
  await page.evaluate(async () => { wa.setState(6); await wa.play(); });

  // Every call starts with translation off: a normal call until the owner switches it on.
  await until(async () => (await ownVoice()) > 0.2, 'own voice while translation is off');
  await press('.sw');
  await until(async () => (await ownVoice()) < 0.02, 'own voice gone once on');
  await until(async () => (await label()) === 'Hindi', 'languages in the popup');
  await until(async () => rmsDb(await hear('customer', 100)) < -55, 'nothing said yet');
  await shot('1-on');

  await wait(200);
  mock.inject('stylist', 'The price is ₹18,500.');
  await until(async () => rmsDb(await hear('customer', 100)) > -40, 'the translation to the customer');
  assert.ok(await ownVoice() < 0.02, 'own voice during a translation');
  await until(async () => (await opened()) === 1, 'it to end', 15000);
  mock.inject('shopper', 'नमस्ते जी, आवाज़ आ रही है?');
  await until(async () => loudness(await hear('owner', 100), 900) < 0.15, "the customer's own voice lowered under the translation");

  const shown = (selector) => inPopup((root, s) => [...root.querySelectorAll(s)].filter((el) => el.getClientRects().length).map((el) => el.textContent), selector);
  await until(async () => (await shown('.heard')).includes('नमस्ते जी, आवाज़ आ रही है?'), 'the words on screen');
  await wait(1500);
  const before = await opened();
  mock.inject('stylist', 'I can give it for eighteen five.');
  await until(async () => (await shown('.picks button')).includes('₹18,500'), 'the question');
  assert.equal(await opened(), before, 'nothing is said before the answer');
  await shot('5-price');
  await press('.picks button');
  await until(async () => (await opened()) === before + 1, 'the line after the answer', 15000);
  assert.deepEqual(await shown('.picks button'), []);

  await press('.sw');
  await until(async () => (await ownVoice()) > 0.2, 'own voice when off');
  await shot('2-off');
  await press('.sw');
  await until(async () => (await ownVoice()) < 0.02, 'own voice gone when on');
  await press('.lang');
  await shot('3-list');
  await press('[data-code=ta]');
  await until(async () => (await label()) === 'Tamil', 'Tamil');
  await wait(500);

  await stopServer();
  const gone = Date.now();
  await until(async () => (await ownVoice()) > 0.2, 'own voice when the server is gone', 9000);
  assert.ok(Date.now() - gone < 6500);
  assert.equal(await label(), "Translator isn't running");
  await shot('4-problem');
  await startServer();
  await until(async () => (await ownVoice()) < 0.02, 'translation back by itself', 15000);

  await page.evaluate(() => wa.endCall());
  await until(async () => !(await pill(page)), 'popup gone');
  await until(async () => (await ownVoice()) > 0.2, 'microphone back to normal');
});
