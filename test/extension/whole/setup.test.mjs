// The setup screens in Chrome, as a client's copy of the extension shows them, against the hosted server. Set SHOTS to a
// folder to keep pictures.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../../src/config.ts';
import { newKey, writeAccess } from '../../../src/hosted/access.ts';
import { createGate } from '../../../src/hosted/gate.ts';
import { createGatewayServer, EXTENSION_ORIGIN } from '../../../src/server.ts';
import { createMockVendors } from '../../../src/vendors/mock.ts';
import { createTranslator } from '../../../src/vendors/translator.ts';
import { chromium, until } from '../popup/helpers.mjs';

let server, port, dir, context, key;
let made = 0;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tc-setup-'));
  const client = { id: 'asha', name: 'Asha Sarees', keys: [] };
  key = newKey(client, 'shop laptop').key;
  writeAccess(join(dir, 'access.json'), { clients: [client] });
  const config = loadConfig({ PORT: '0', MOCK_MODE: '1', METRICS_DIR: '' });
  const mock = createMockVendors();
  const gate = createGate({
    config, accessFile: join(dir, 'access.json'), log: () => {},
    vendorsFor: () => (made++, {
      stt: mock.stt, tts: mock.tts,
      translator: createTranslator({ primary: mock.primaryTranslator, fallback: mock.fallbackTranslator, timeoutMs: 2000, storeWords: [] }),
    }),
  });
  server = createGatewayServer({ config, hosted: { admit: gate.admit, host: '127.0.0.1', origins: [EXTENSION_ORIGIN] } });
  ({ port } = await server.start());

  cpSync(fileURLToPath(new URL('../../../extension/', import.meta.url)), dir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, hosted_server: `ws://127.0.0.1:${port}/ws` }));
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    viewport: { width: 760, height: 600 },
    deviceScaleFactor: 2,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
});
after(async () => {
  await context?.close();
  for (const socket of server.wss.clients) socket.terminate();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

test('installing opens setup: consent, then a key that the server accepts', async () => {
  const page = await until(() => context.pages().find((p) => p.url().endsWith('/setup.html')), 'the setup tab');
  const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
  const stored = () => page.evaluate(() => chrome.storage.local.get(['consent', 'hosted']));

  const agree = page.getByRole('button', { name: 'Agree and continue' });
  await agree.waitFor();
  assert.equal(await agree.isDisabled(), true, 'not before the promise is ticked');
  await shot('setup-1-consent');
  await page.getByRole('checkbox').check();
  await agree.click();

  await page.getByLabel('Enter your access key').fill('tc_wrong');
  await page.getByRole('button', { name: 'Connect' }).click();
  await page.getByText('That key didn’t work').waitFor();
  assert.equal((await stored()).hosted, undefined, 'a refused key is not kept');
  await shot('setup-2-wrong-key');

  await page.getByLabel('Enter your access key').fill(` ${key} `);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'You’re ready' }).waitFor();
  await shot('setup-3-ready');
  const { consent, hosted } = await stored();
  assert.ok(consent);
  assert.deepEqual(hosted, { server: `ws://127.0.0.1:${port}/ws`, key });
  assert.equal(made, 0, 'checking a key opens no translation services and takes no seat');
});
