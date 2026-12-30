// Voice messages: the real extension in Chrome, a stand-in chat with WhatsApp's own names for its parts, and the
// server with mock voices. Set SHOTS to a folder to keep pictures.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../../src/config.ts';
import { createGatewayServer } from '../../../src/server.ts';
import { tone, wav } from '../page/stand-in.mjs';
import { chromium, ORIGIN, until } from '../popup/helpers.mjs';

// A stand-in for WhatsApp Web's chat, coloured with the values of its own tokens (read from its styles, December 2026).
const CHAT = `<!doctype html><html><head><meta charset="utf-8"><style>
body{--WDS-surface-elevated-default:#fff;--WDS-surface-emphasized:#f7f5f3;--WDS-systems-bubble-surface-incoming:#fff;--WDS-systems-bubble-surface-outgoing:#d9fdd3;
--WDS-content-default:#0a0a0a;--WDS-content-deemphasized:rgba(0,0,0,.6);--WDS-content-action-emphasized:#1b8755;--WDS-persistent-always-branded:#1daa61;
--WDS-content-on-accent:#fff;--WDS-lines-divider:rgba(0,0,0,.1);--WDS-surface-highlight:rgba(194,189,184,.22);--bg:#f5f1eb;--top:#fff;
margin:0;background:var(--bg);color:var(--WDS-content-default);font:14.2px/20px "Segoe UI",Helvetica,Arial,sans-serif}
body.dark{--WDS-surface-elevated-default:#1d1f1f;--WDS-surface-emphasized:#2e2f2f;--WDS-systems-bubble-surface-incoming:#242626;--WDS-systems-bubble-surface-outgoing:#144d37;
--WDS-content-default:#fafafa;--WDS-content-deemphasized:rgba(255,255,255,.6);--WDS-content-action-emphasized:#21c063;--WDS-persistent-always-branded:#21c063;
--WDS-content-on-accent:#0a0a0a;--WDS-lines-divider:rgba(255,255,255,.1);--WDS-surface-highlight:rgba(255,255,255,.1);--WDS-secondary-negative:#fb5061;--bg:#161717;--top:#1d1f1f}
#main{height:100vh;display:flex;flex-direction:column}header{background:var(--top);padding:20px 24px;font-weight:600}
#rows{flex:1;display:flex;flex-direction:column;justify-content:flex-end;padding-bottom:64px}
.b{margin:3px 9%;width:300px;background:var(--WDS-systems-bubble-surface-incoming);border-radius:8px;padding:14px 12px;box-shadow:0 1px .5px rgba(11,20,26,.13)}
footer{background:var(--top);margin:0 12px 12px;border-radius:26px;padding:16px 22px;color:var(--WDS-content-deemphasized)}</style></head>
<body><div id="main"><header>Lakshmi</header><div id="rows">
<div data-id="false_91@c.us_AAA"><div class="b">▶ ılıılllıılıllıı 0:02</div></div>
<div data-id="false_91@c.us_TXT"><div class="b">Hello</div></div>
</div><footer>Type a message</footer></div></body></html>`;

/** What WhatsApp Web offers its own code, as far as notes-page.js asks for it. */
function whatsApp(sound) {
  const wa = (window.wa = { sent: [], open: '91@c.us', fail: false });
  const id = (part, fromMe) => ({ _serialized: `${fromMe}_91@c.us_${part}`, id: part, fromMe });
  const blob = new Blob([new Uint8Array(sound)], { type: 'audio/wav' });
  const messages = [
    { id: id('AAA', false), type: 'ptt', mediaData: {}, async downloadMedia() { this.mediaData.mediaBlob = { forceToBlob: () => blob }; } },
    { id: id('TXT', false), type: 'chat' },
  ];
  const chats = { '91@c.us': 'Lakshmi', '92@g.us': 'Family', '93@c.us': 'Meena' };
  const modules = {
    WAWebCollections: {
      Msg: { get: (key) => messages.find((m) => m.id._serialized === key), getModelsArray: () => messages },
      Chat: { getActive: () => ({ id: { _serialized: wa.open }, formattedTitle: chats[wa.open], msgs: { getModelsArray: () => messages } }) },
    },
    WAWebMediaOpaqueData: { createFromData: async (data, type) => ({ data, type }) },
    WAWebPrepRawMedia: {
      prepRawMedia: (data, options) => ({
        async sendToChat({ chat }) {
          while (wa.hold) await new Promise((r) => setTimeout(r, 50));
          if (wa.fail) return { messageSendResult: 'ERROR_UNKNOWN' };
          wa.sent.push({ ...data, options, chat: chat.id._serialized });
          const key = `OUT${wa.sent.length}`;
          messages.push({ id: id(key, true), type: 'ptt' });
          const row = document.createElement('div');
          row.dataset.id = `true_91@c.us_${key}`;
          row.innerHTML = '<div class="b" style="margin-left:auto;background:var(--WDS-systems-bubble-surface-outgoing)">Voice message</div>';
          document.getElementById('rows').append(row);
          return { messageSendResult: 'OK' };
        },
      }),
    },
  };
  window.require = (name) => modules[name];
}

let server, dir, context, page;

before(async () => {
  process.env.LOCAL_MODELS = 'no-such-folder'; // nothing installed, whatever this computer has
  server = createGatewayServer({ config: loadConfig({ PORT: '0', MOCK_MODE: '1', METRICS_DIR: '' }) });
  const { port } = await server.start();
  dir = mkdtempSync(join(tmpdir(), 'tc-notes-'));
  cpSync(fileURLToPath(new URL('../../../extension/', import.meta.url)), dir, { recursive: true });
  const edit = (file, from, to) => {
    const code = readFileSync(join(dir, file), 'utf8');
    assert.ok(code.includes(from), `${file}: ${from}`);
    writeFileSync(join(dir, file), code.replaceAll(from, to));
  };
  edit('background.js', '127.0.0.1:8080', `127.0.0.1:${port}`);
  edit('background.js', "customerLang: 'hi', ownerLang", "customerLang: 'ml', ownerLang"); // as if a call last used Malayalam
  edit('notes.js', "mode: 'closed'", "mode: 'open'"); // so that the test can reach the buttons
  writeFileSync(join(dir, 'mic.wav'), wav(tone(600, 1, 48000, 0.3), 48000));
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    viewport: { width: 760, height: 760 },
    deviceScaleFactor: 2,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`, '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${join(dir, 'mic.wav')}`, '--autoplay-policy=no-user-gesture-required'],
  });
  const headers = { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self' blob:;script-src 'self' blob:;style-src 'self' 'unsafe-inline'" };
  await context.route(`${ORIGIN}/**`, (route) => route.fulfill({ headers, body: CHAT }));
  await context.addInitScript(whatsApp, [...wav(tone(300, 1, 16000, 2), 16000)]);
  page = await context.newPage();
  await page.goto(ORIGIN);
});
after(async () => {
  await context?.close();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

const shot = async (name) => {
  if (!process.env.SHOTS) return;
  for (const look of ['light', 'dark']) {
    await page.evaluate((dark) => document.body.classList.toggle('dark', dark), look === 'dark');
    await page.waitForTimeout(1100); // the next look follows the theme, and animations end
    await page.screenshot({ path: join(process.env.SHOTS, `${name}-${look}.png`) });
  }
  await page.evaluate(() => document.body.classList.remove('dark'));
};
const card = (id) => page.locator(`[data-id$="${id}"] [data-tc-note="card"]`);
const pill = () => page.locator('[data-tc-note="pill"] button').first();
const sheet = () => page.locator('[data-tc-note="sheet"]');
const press = (where, name) => where.getByRole('button', { name, exact: true }).click();
const sees = (where, words) => where.getByText(words).first().waitFor({ timeout: 8000 });

test('only a voice message gets Translate; the translation can be read and heard', async () => {
  await card('AAA').waitFor();
  assert.equal(await card('TXT').count(), 0);
  await shot('1-their-message');
  // The call's language is Malayalam (set above): a chat with no language of its own must not take it over.
  assert.equal(await pill().textContent(), 'Voice reply');
  await press(card('AAA'), 'Translate');
  await sees(card('AAA'), 'Which language does Lakshmi speak?');
  assert.equal(await card('AAA').locator('[aria-pressed="true"]').count(), 0);
  await shot('2-ask');
  await card('AAA').getByRole('button', { name: /^Hindi/ }).click();
  await sees(card('AAA'), 'इसकी कीमत कितनी है?');
  await press(card('AAA'), 'Listen in English');
  await card('AAA').getByRole('button', { name: 'Stop' }).waitFor();
  await sees(card('AAA'), 'Translated from Hindi');
  await shot('2-translated');
  assert.doesNotMatch(await card('AAA').textContent(), /undefined|false/);
});

test('a reply is shown before it is sent, and sent once as an Ogg Opus voice message', async () => {
  await until(async () => (await pill().textContent()) === 'Voice reply in Hindi', 'the pill names the language');
  await pill().click();
  await sees(sheet(), 'Voice reply to Lakshmi');
  await page.waitForTimeout(1200);
  await shot('3-recording');
  await press(sheet(), 'Done');
  await sees(sheet(), 'Yes, we have it in green.');
  await sees(sheet(), 'Lakshmi will hear');
  assert.equal((await page.evaluate(() => wa.sent.length)), 0);
  await shot('4-check');
  await press(sheet(), 'Send');
  await until(async () => (await page.evaluate(() => wa.sent.length)) === 1, 'the message sent');
  const sent = await page.evaluate(async () => {
    const { data, type, options, chat } = wa.sent[0];
    const head = new TextDecoder().decode((await data.arrayBuffer()).slice(0, 64));
    const sound = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await data.arrayBuffer());
    return { type, chat, head, seconds: sound.duration, peak: Math.max(...sound.getChannelData(0).map(Math.abs)),
      isPtt: options.isPtt, duration: options.precomputedFields.duration, bars: options.precomputedFields.waveform.length };
  });
  assert.equal(sent.type, 'audio/ogg; codecs=opus');
  assert.equal(sent.chat, '91@c.us');
  assert.ok(sent.head.startsWith('OggS') && sent.head.includes('OpusHead'));
  assert.equal(sent.isPtt, true);
  assert.equal(sent.bars, 64);
  assert.ok(Math.abs(sent.seconds - sent.duration) <= 1.1, `${sent.seconds} s, said to be ${sent.duration}`);
  assert.ok(sent.peak > 0.05, `peak ${sent.peak}`);
  await sees(card('OUT1'), /Sent in Hindi/);
  await shot('5-sent');
});

test('each chat keeps its own language, and it can be changed', async () => {
  await page.evaluate(() => (wa.open = '93@c.us'));
  await until(async () => (await pill().textContent()) === 'Voice reply', 'a new chat has no language');
  await pill().click();
  await sees(sheet(), 'Which language does Meena speak?');
  await shot('7-new-chat');
  await sheet().getByRole('button', { name: /^Tamil/ }).click();
  await sees(sheet(), 'Voice reply to Meena');
  await press(sheet(), 'Cancel');
  await until(async () => (await pill().textContent()) === 'Voice reply in Tamil', 'Tamil remembered');
  await page.evaluate(() => (wa.open = '91@c.us'));
  await until(async () => (await pill().textContent()) === 'Voice reply in Hindi', 'Hindi still');
  await page.locator('[data-tc-note="pill"]').getByRole('button', { name: /Change their language/ }).click();
  assert.equal(await sheet().locator('[aria-pressed="true"]').textContent(), 'Hindiहिन्दी');
  await shot('8-change');
  await press(sheet(), 'Cancel');
});

test('this computer can be chosen, says when it is not set up, and Sarvam is one choice away', async () => {
  await pill().click();
  await page.waitForTimeout(600);
  await press(sheet(), 'Done');
  await sees(sheet(), 'Heard from your recording');
  const pick = sheet().getByLabel('Voice messages use');
  assert.equal(await pick.inputValue(), 'sarvam');
  await pick.selectOption('computer');
  await sees(sheet(), "This computer isn't set up for that.");
  await sheet().getByLabel('Voice messages use').selectOption('sarvam');
  await sees(sheet(), 'Lakshmi will hear');
  await shot('7-choice');
  await press(sheet(), 'Discard');
});

test('nothing can be pressed while a reply is on its way', async () => {
  await page.evaluate(() => (wa.hold = true));
  await pill().click();
  await page.waitForTimeout(600);
  await press(sheet(), 'Done');
  await press(sheet(), 'Send');
  await sees(sheet(), 'Sending to Lakshmi');
  assert.equal(await sheet().getByRole('button').count(), 0);
  await page.evaluate(() => (wa.hold = false));
  await until(async () => (await sheet().count()) === 0, 'the sheet closed');
  assert.equal(await page.evaluate(() => wa.sent.length), 2);
});

test('a send that fails says so and offers no second Send', async () => {
  await page.evaluate(() => (wa.fail = true));
  await pill().click();
  await page.waitForTimeout(600);
  await press(sheet(), 'Done');
  await press(sheet(), 'Send');
  await sees(sheet(), "It didn't send");
  assert.equal(await sheet().getByRole('button', { name: 'Send' }).count(), 0);
  await press(sheet(), 'Discard');
});

test('a reply is dropped when another chat is opened, and a group gets no voice reply', async () => {
  await pill().click();
  await sees(sheet(), 'Voice reply to Lakshmi');
  await page.evaluate(() => (wa.open = '92@g.us'));
  await until(async () => (await sheet().count()) === 0 && (await pill().count()) === 0, 'no reply in a group');
  await page.evaluate(() => (wa.open = '91@c.us'));
});

test('with the translator stopped it says why, and tries again', async () => {
  await page.reload();
  await card('AAA').waitFor();
  const { port } = server.server.address();
  await server.close();
  await press(card('AAA'), 'Translate');
  await sees(card('AAA'), "The translator isn't running on this computer.");
  await shot('6-failed');
  server = createGatewayServer({ config: loadConfig({ PORT: String(port), MOCK_MODE: '1', METRICS_DIR: '' }) });
  await server.start();
  await press(card('AAA'), 'Try again');
  await sees(card('AAA'), 'इसकी कीमत कितनी है?');
});
