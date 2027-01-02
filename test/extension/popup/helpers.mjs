// A stand-in WhatsApp call: the parts of its markup the extension relies on, without its code.
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function load(name) {
  const require = createRequire(import.meta.url);
  try {
    return require(name);
  } catch {
    return require(join(execSync('npm root -g').toString().trim(), name)); // installed globally
  }
}
export const { chromium } = load('playwright');

const EXTENSION = fileURLToPath(new URL('../../../extension/', import.meta.url));
export const POPUP = join(EXTENSION, 'popup.js');
export const ORIGIN = 'https://web.whatsapp.com';
export const LIVE = { type: 'state', call: true, on: true, status: 'live', problem: null, customerLang: 'ta', ownerLang: 'en', popout: false };

const BAR = '<div class="bar" role="toolbar" aria-label="Call controls" style="height:56px;flex:none;background:#081016"><button id="mute">mute</button></div>';
export const CALL = `<div id="app" style="height:100vh;display:flex;flex-direction:column;background:#081016"><div id="stage" style="flex:1;background:#1d2323"></div>${BAR}</div>`;
export const CALL_PAGE = `<!doctype html><html><head><style>body{margin:0}</style></head><body>${CALL}</body></html>`;
export const player = (left, bottom, width, height) =>
  `<div data-testid="move_resize_component" role="application" style="position:fixed;left:${left}px;bottom:${bottom}px;width:${width}px;height:${height}px;display:flex;flex-direction:column;background:#1d2323"><div style="flex:1"></div>${BAR.replace('56px', '48px')}</div>`;
const TAB_PAGE = '<!doctype html><html><head><style>body{margin:0;background:#fff}</style></head><body><div id="chat" contenteditable style="position:absolute;bottom:0;width:100%;height:60px"></div><div id="call"></div></body></html>';

const BACKGROUND = `
self.ports = []; self.got = []; self.refuse = false; self.state = null;
chrome.runtime.onConnect.addListener((port) => {
  if (self.refuse) return port.disconnect();
  self.ports.push(port);
  port.onDisconnect.addListener(() => (self.ports = self.ports.filter((p) => p !== port)));
  port.onMessage.addListener((m) => {
    self.got.push(m);
    if (m.type === 'window') { port.kind = m.kind; if (self.state) port.postMessage(self.state); }
  });
});
self.tell = (m) => { if (m.type === 'state') self.state = m; for (const p of self.ports) p.postMessage(m); };
`;
const PAGE = `
window.fromExt = [];
const listen = () => window.addEventListener('message', note);
const note = (e) => { if (e.data?.__tc === 'ext') window.fromExt.push(e.data); };
listen(); window.listenAgain = listen;
`;

/** Chrome with the real relay.js and popup.js, a scripted background and a page.js that only takes notes. */
export async function launch() {
  const dir = mkdtempSync(join(tmpdir(), 'tc-popup-'));
  const manifest = JSON.parse(readFileSync(join(EXTENSION, 'manifest.json'), 'utf8'));
  manifest.background = { service_worker: 'background.js' };
  // The call's scripts only: voice messages have their own test.
  manifest.content_scripts = manifest.content_scripts.filter((s) => !s.js.some((file) => file.startsWith('notes')));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'background.js'), BACKGROUND);
  writeFileSync(join(dir, 'page.js'), PAGE);
  for (const file of ['popup.js', 'relay.js']) copyFileSync(join(EXTENSION, file), join(dir, file));
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    viewport: { width: 1280, height: 800 },
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  const headers = {
    'content-type': 'text/html',
    'cross-origin-opener-policy': 'same-origin-allow-popups',
    'content-security-policy': "default-src 'self' blob:;script-src 'self';style-src 'self' 'unsafe-inline'",
  };
  await context.route(`${ORIGIN}/**`, (route) =>
    route.fulfill({ headers, body: route.request().url().includes('/call/popout') ? CALL_PAGE : TAB_PAGE }));
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  return {
    context,
    worker,
    tell: (message) => worker.evaluate((m) => self.tell(m), message),
    got: () => worker.evaluate(() => self.got),
    async close() {
      await context.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting: ${what}`);
    await new Promise((done) => setTimeout(done, 40));
  }
}

/** Where the pill is in a page, or null when it isn't showing. */
export const pill = (page) =>
  page.evaluate(() => {
    const all = [...document.documentElement.children].map((el) => el.shadowRoot?.querySelector('.pop')).filter(Boolean);
    if (all.length > 1) throw new Error('more than one popup');
    if (!all[0] || all[0].style.visibility === 'hidden') return null;
    const { left, right, top, bottom } = all[0].getBoundingClientRect();
    return { left, right, top, bottom, middle: (left + right) / 2 };
  });
