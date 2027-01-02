// A microphone that gives next to nothing (a muted or wrong device) is reported in the popup.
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
  writeFileSync(join(dir, 'mic.wav'), wav(tone(MIC, 1, 48000, 0.002), 48000)); // a microphone giving next to nothing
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
/** The first time, the card asks what the customer speaks, and picking it starts translating. */
const translate = async (code = 'hi') => {
  await press('.sw');
  await press(`[data-code=${code}]`);
};
const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
const opened = () => page.evaluate(() => wa.said.filter((m) => m.type === 'voice-end' && m.to === 'customer').length);

test('a nearly silent microphone: the popup says so', async () => {
  await page.evaluate(async () => { wa.setCall('call-q', 3); await wa.capture(); });
  await until(() => pill(page), 'popup while ringing');
  await page.evaluate(async () => { wa.setState(6); await wa.play(); });
  await translate();
  await until(async () => (await label()) === "Can't hear your microphone", 'the warning', 20000);
  await page.evaluate(() => wa.endCall());
  await until(async () => !(await pill(page)), 'popup gone');
});
