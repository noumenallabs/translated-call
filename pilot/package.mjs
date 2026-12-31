import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, chmodSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { LANGS, SARVAM_CODE, LANG_NAME } from '../src/languages.ts';

const environment = process.argv[2] ?? 'development';
if (!['development', 'staging', 'production'].includes(environment)) throw Error('Unknown environment');
const dev = environment === 'development';
const origin = dev ? 'http://127.0.0.1:8787' : process.env.CONTROL_ORIGIN;
if (!dev && (!origin || !/^https:\/\/[a-z0-9.-]+$/.test(origin) || new URL(origin).origin !== origin))
  throw Error('Set CONTROL_ORIGIN to a bare HTTPS origin');
const out = resolve('dist', environment);
const zip = out + '.zip';
rmSync(out, { recursive: true, force: true });
rmSync(zip, { force: true });
mkdirSync(join(out, 'engine'), { recursive: true });
const desktop = JSON.parse(readFileSync('extension/manifest.json'));
const icons = Object.fromEntries([16,32,48,128].map(size => [size, 'icon' + size + '.png']));
const manifest = {
  manifest_version: 3, version: '1.1.0', minimum_chrome_version: '120',
  name: 'Call translation' + (environment === 'production' ? '' : ' · ' + environment),
  description: 'Translate WhatsApp Web voice calls with your own Sarvam account. Shop invitation required.',
  icons, action: { default_popup: 'popup.html', default_icon: icons },
  background: desktop.background,
  host_permissions: [origin + '/*', 'https://api.sarvam.ai/*'],
  content_security_policy: { extension_pages: "default-src 'self'; object-src 'none'; connect-src " + origin + " https://api.sarvam.ai wss://api.sarvam.ai" },
  content_scripts: [desktop.content_scripts[0], {
    matches: ['https://web.whatsapp.com/*'], js: ['bridge.js'], run_at: 'document_start',
  }],
};
const languages = Object.fromEntries(LANGS.map(lang => [SARVAM_CODE[lang], LANG_NAME[lang]]));
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
writeFileSync(join(out, 'config.js'), 'export const origin = ' + JSON.stringify(origin) +
  ';\nexport const languages = ' + JSON.stringify(languages) + ';\n');
const files = ['access.js','background.js','vault.js','engine/index.js','bridge.js','popup.html','popup.js','popup.css'];
for (const file of files) cpSync(join('pilot',file), join(out,file));
for (const file of Object.values(icons)) cpSync(join('pilot/icons',file), join(out,file));
cpSync('extension/page.js', join(out,'page.js'));
files.push(...Object.values(icons), 'page.js','config.js','manifest.json');
for (const file of files) {
  const path = join(out,file);
  if (!file.endsWith('.png')) {
    const text = readFileSync(path,'utf8');
    if (/-----BEGIN .*PRIVATE KEY-----|(?:gh[pousr]_|sk_live_|sk_[a-z]+_)[a-zA-Z0-9]{20,}|(?:sarvam_api_key|api-subscription-key)\s*[:=]\s*['"][\w-]{12,}/i.test(text) ||
        (!dev && /localhost|127\.0\.0\.1|MOCK_MODE/.test(text))) throw Error('Forbidden content in ' + file);
  }
  chmodSync(path, 0o644);
  utimesSync(path, 946684800, 946684800);
}
execFileSync('zip', ['-X','-q',zip,...files.sort()], {cwd: out, env: {...process.env,TZ:'UTC'}});
console.log(createHash('sha256').update(readFileSync(zip)).digest('hex'), zip);
