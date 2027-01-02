// The packaged extension-only edition in Chrome: its setup page, the real access service on this computer, the
// server's own call handling inside the extension's worker, a stand-in WhatsApp call and a stand-in api.sarvam.ai.
// Run `npm run package:pilot` first. Set SHOTS to a folder to keep pictures.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { handle } from '../../control/worker.js';
import { rmsDb, steady, tone, wait, wav, whatsApp } from '../../test/extension/page/stand-in.mjs';
import { CALL_PAGE, chromium, ORIGIN, pill, until } from '../../test/extension/popup/helpers.mjs';

const MIC = 3100; // Hz, away from the stand-in voices
const PRICE_HI = 'इसकी कीमत ₹18,500 है।';
const KEY = 'canary-sarvam-key';
const INVITE = 'a'.repeat(64);
const root = (path) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/** control/worker.js as Cloudflare would run it, with SQLite standing in for D1. */
function accessService() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(root('control/migrations/0001_init.sql'), 'utf8'));
  const DB = {
    prepare: (sql) => ({
      bind: (...args) => ({
        first: async () => db.prepare(sql).get(...args) ?? null,
        runSync: () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
        async run() { return this.runSync(); },
      }),
    }),
    async batch(statements) {
      db.exec('BEGIN');
      const results = statements.map((statement) => statement.runSync());
      db.exec('COMMIT');
      return results;
    },
  };
  db.prepare('INSERT INTO invites(hash, shop_id, expires_at) VALUES (?, ?, ?)')
    .run(createHash('sha256').update(INVITE).digest('hex'), 'asha', Math.floor(Date.now() / 1000) + 3600);
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push(`${req.method} ${req.url} ${body}`);
    const request = new Request(`http://127.0.0.1:8787${req.url}`, { method: req.method, headers: req.headers, ...(body && { body }) });
    const reply = await handle(request, { DB, RELEASE_ENABLED: 'true', MIN_PROTOCOL: '1' });
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(await reply.text());
  });
  return {
    db, seen,
    start: () => new Promise((done) => server.listen(8787, '127.0.0.1', done)),
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

let dir, context, page, worker, service;

before(async () => {
  service = accessService();
  await service.start();
  dir = mkdtempSync(join(tmpdir(), 'tc-pilot-'));
  writeFileSync(join(dir, 'mic.wav'), wav(tone(MIC, 1, 48000, 0.3), 48000));
  const extension = resolve('dist/development');
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    viewport: { width: 1120, height: 760 },
    deviceScaleFactor: 2,
    // Nothing but this computer resolves: the test can't reach a real service.
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--no-proxy-server', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${join(dir, 'mic.wav')}`, '--autoplay-policy=no-user-gesture-required'],
  });
  const headers = { 'content-type': 'text/html', 'content-security-policy': "default-src 'self' blob:;script-src 'self' blob:;style-src 'self' 'unsafe-inline'" };
  await context.route('https://**', (route) => route.request().url().startsWith(ORIGIN)
    ? route.fulfill({ headers, body: CALL_PAGE }) : route.abort());
  await context.addInitScript(whatsApp, { module: true, CUSTOMER: 900 });
  worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  // The same stand-in for api.sarvam.ai as the desktop tests, put inside the extension's worker.
  const shim = await build({
    entryPoints: [root('test/fake-sarvam.ts')], bundle: true, write: false, format: 'iife', globalName: 'Fake',
    inject: [root('pilot/shims/buffer.js')],
  });
  await worker.evaluate(shim.outputFiles[0].text + ';globalThis.Fake = Fake;');
  await worker.evaluate((lines) => { self.sarvam = globalThis.Fake.fakeSarvam(lines); },
    { 'The price is ₹18,500.': PRICE_HI, [PRICE_HI]: 'The price is ₹18,500.' });
  page = await context.newPage();
  await page.goto(ORIGIN);
  await page.waitForFunction(() => wa.calls.has('change:activeCall'));
});
after(async () => {
  await context?.close();
  service?.close();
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
const shot = async (target, name) => { if (process.env.SHOTS) await target.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
const stream = (language) => worker.evaluate((l) => self.sarvam.stream(l)?.audioBytes ?? 0, language);
const say = (language, text) => worker.evaluate(([l, t]) => self.sarvam.stream(l).hear(t), [language, text]);

test('set up with an invitation and the shop\'s key, a call is translated both ways until access is taken away', { timeout: 90000 }, async () => {
  const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
  assert.deepEqual(manifest.content_scripts.flatMap((script) => script.js).filter((file) => file.startsWith('notes')), [], 'no voice messages without the program');
  await page.evaluate(async () => { wa.setCall('private-wa-id', 3); await wa.capture(); });
  await until(() => pill(page), 'popup while ringing');
  await page.evaluate(async () => { wa.setState(6); await wa.play(); });
  await until(async () => (await ownVoice()) > 0.2, 'own voice while translation is off');

  // Not set up: switching on says so, opens the setup page, and the owner keeps their voice.
  await press('.sw');
  await press('[data-code=hi]'); // the first time, the card asks what the customer speaks
  await until(async () => (await label()) === "Translation isn't set up yet", 'why it stayed off');
  const setup = await until(() => context.pages().find((p) => p.url().endsWith('/setup.html')), 'the setup page');
  assert.ok((await ownVoice()) > 0.2);

  await setup.fill('#invite', INVITE);
  await setup.click('#activate button');
  await setup.fill('#key', KEY);
  await setup.click('#save button');
  await setup.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Ready'));
  await shot(setup, 'pilot-1-setup');
  const stored = await worker.evaluate(async () => JSON.stringify([await chrome.storage.local.get(), await chrome.storage.session.get()]));
  assert.doesNotMatch(stored, /canary/, 'the key is only in the vault');
  await page.bringToFront();

  await press('.sw');
  await until(async () => (await ownVoice()) < 0.02, 'own voice gone once on');
  await until(async () => (await stream('auto')) > 3200 && (await stream('hi-IN')) > 3200, 'both voices at Sarvam');
  await say('auto', 'The price is ₹18,500.');
  await until(async () => rmsDb(await hear('customer', 100)) > -40, 'the translation to the customer');
  await wait(800);
  await say('hi-IN', PRICE_HI);
  await until(async () => rmsDb(await hear('owner', 100)) > -40, 'the translation to the owner');
  await shot(page, 'pilot-2-on');

  const requests = await worker.evaluate(() => self.sarvam.requests);
  assert.ok(requests.length >= 4);
  assert.ok(requests.every((r) => r.key === KEY));
  assert.doesNotMatch(service.seen.join('\n'), /canary|private-wa-id/, 'the access service learns nothing of the call or the key');
  assert.equal(service.db.prepare('SELECT count(*) AS n FROM leases WHERE expires_at > unixepoch()').get().n, 1);
  assert.doesNotMatch(await page.evaluate(() => document.documentElement.outerHTML + JSON.stringify({ ...localStorage })), /canary/);

  // The operator takes the shop's access away: the next renewal is refused.
  service.db.prepare('UPDATE devices SET revoked_at = unixepoch()').run();
  await until(async () => (await label()) === 'Your access has ended', 'why it stopped', 40000);
  await until(async () => (await ownVoice()) > 0.2, 'own voice back');
  await until(() => worker.evaluate(() => self.sarvam.sockets.every((s) => s.readyState === 3)), 'every stream to Sarvam closed');
  await shot(page, 'pilot-3-ended');
});
