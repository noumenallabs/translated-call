// The real extension in Chrome with an access key, against the hosted server with mock voices and a stand-in
// WhatsApp call. Set SHOTS to a folder to keep pictures.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../../src/config.ts';
import { newKey, readAccess, writeAccess } from '../../../src/hosted/access.ts';
import { createGate } from '../../../src/hosted/gate.ts';
import { createGatewayServer, EXTENSION_ORIGIN } from '../../../src/server.ts';
import { createMockVendors } from '../../../src/vendors/mock.ts';
import { createTranslator } from '../../../src/vendors/translator.ts';
import { loudness, rmsDb, steady, tone, wait, wav, whatsApp } from '../page/stand-in.mjs';
import { CALL_PAGE, chromium, ORIGIN, pill, until } from '../popup/helpers.mjs';

const MIC = 3100; // Hz, away from the mock voices
const mock = createMockVendors();
let server, port, dir, context, page, accessFile, key;

async function startServer() {
  accessFile = join(dir, 'access.json');
  const client = { id: 'asha', name: 'Asha Sarees', keys: [] };
  key = newKey(client, 'shop laptop').key;
  writeAccess(accessFile, { clients: [client] });
  const config = loadConfig({ PORT: '0', MOCK_MODE: '1', METRICS_DIR: '' });
  const gate = createGate({
    config, accessFile, recheckMs: 200, log: () => {},
    vendorsFor: () => ({
      stt: mock.stt, tts: mock.tts,
      translator: createTranslator({ primary: mock.primaryTranslator, fallback: mock.fallbackTranslator, timeoutMs: 2000, storeWords: [] }),
    }),
  });
  server = createGatewayServer({ config, hosted: { admit: gate.admit, host: '127.0.0.1', origins: [EXTENSION_ORIGIN] } });
  ({ port } = await server.start());
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tc-hosted-ext-'));
  await startServer();
  cpSync(fileURLToPath(new URL('../../../extension/', import.meta.url)), dir, { recursive: true });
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
  // What the setup page will do: keep the server's address and the key.
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await worker.evaluate((hosted) => chrome.storage.local.set({ hosted }), { server: `ws://127.0.0.1:${port}/ws`, key });
  page = await context.newPage();
  await page.goto(ORIGIN);
  await page.waitForFunction(() => wa.calls.has('change:activeCall'));
});
after(async () => {
  await context?.close();
  for (const socket of server.wss.clients) socket.terminate();
  await server.close();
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
/** The first time, the card asks what the customer speaks, and picking it starts translating. */
const translate = async (code = 'hi') => {
  await press('.sw');
  await press(`[data-code=${code}]`);
};
const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
const opened = () => page.evaluate(() => wa.said.filter((m) => m.type === 'voice-end' && m.to === 'customer').length);

test('with a key the call is translated; once the key is revoked the owner is told, with their own voice back', async () => {
  await page.evaluate(async () => { wa.setCall('call-1', 3); await wa.capture(); });
  await until(() => pill(page), 'popup while ringing');
  await page.evaluate(async () => { wa.setState(6); await wa.play(); });
  await until(async () => (await ownVoice()) > 0.2, 'own voice while translation is off');
  await translate();
  await until(async () => (await ownVoice()) < 0.02, 'own voice gone once on');
  await wait(1500);
  mock.inject('stylist', 'The price is ₹18,500.');
  await until(async () => rmsDb(await hear('customer', 100)) > -40, 'the translation to the customer');
  await shot('hosted-1-on');

  const data = readAccess(accessFile);
  data.clients[0].keys[0].revoked = true;
  writeAccess(accessFile, data);
  await until(async () => (await label()) === 'Check your access key', 'why it stopped');
  await until(async () => (await ownVoice()) > 0.2, 'own voice back');
  await shot('hosted-2-revoked');
});
