// Builds the extension-only edition into dist/<environment> and a zip of it.
import { cpSync, mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync, chmodSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';

const environment = process.argv[2] ?? 'development';
if (!['development', 'staging', 'production'].includes(environment)) throw Error('Unknown environment');
const origin = environment === 'development' ? 'http://127.0.0.1:8787' : process.env.CONTROL_ORIGIN;
if (environment !== 'development' && (!origin || !/^https:\/\/[a-z0-9.-]+$/.test(origin) || new URL(origin).origin !== origin))
  throw Error('Set CONTROL_ORIGIN to a bare HTTPS origin');
const out = resolve('dist', environment);
const zip = out + '.zip';
rmSync(out, { recursive: true, force: true });
rmSync(zip, { force: true });
mkdirSync(out, { recursive: true });

const shim = (name) => resolve('pilot/shims', name + '.js');
const options = {
  outdir: out,
  bundle: true,
  format: /** @type {const} */ ('esm'),
  platform: /** @type {const} */ ('browser'),
  target: 'chrome120',
  charset: /** @type {const} */ ('utf8'),
  define: { __CONTROL_ORIGIN__: JSON.stringify(origin), 'process.env': '{}' },
  logLevel: /** @type {const} */ ('warning'),
};
// The server's code expects a few things of Node, which the worker gets stand-ins for.
await build({
  ...options,
  entryPoints: { worker: 'pilot/worker.js' },
  alias: { 'node:crypto': shim('crypto'), 'node:fs': shim('fs'), 'node:path': shim('path') },
  inject: [shim('buffer')],
});
await build({ ...options, entryPoints: { setup: 'pilot/setup.js' } });

const desktop = JSON.parse(readFileSync('extension/manifest.json'));
const icons = Object.fromEntries([16, 32, 48, 128].map((size) => [size, 'icon' + size + '.png']));
// Voice messages are sent to the program on the computer, which this edition doesn't have.
const scripts = desktop.content_scripts.filter((script) => !script.js.some((file) => file.startsWith('notes')));
const manifest = {
  manifest_version: 3, version: '1.1.0', minimum_chrome_version: desktop.minimum_chrome_version,
  name: 'Call translation' + (environment === 'production' ? '' : ' · ' + environment),
  description: 'Translate WhatsApp Web voice calls with your own Sarvam account. Shop invitation required.',
  icons, action: { default_icon: icons },
  background: { service_worker: 'worker.js', type: 'module' },
  permissions: desktop.permissions,
  host_permissions: [origin + '/*', 'https://api.sarvam.ai/*'],
  content_security_policy: { extension_pages: "default-src 'self'; object-src 'none'; connect-src " + origin + ' https://api.sarvam.ai wss://api.sarvam.ai' },
  content_scripts: scripts,
};
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
// The same scripts in WhatsApp's page as the desktop edition.
for (const file of scripts.flatMap((script) => script.js)) cpSync(join('extension', file), join(out, file));
for (const file of ['setup.html', 'setup.css']) cpSync(join('pilot', file), join(out, file));
for (const file of Object.values(icons)) cpSync(join('pilot/icons', file), join(out, file));

const files = readdirSync(out).sort();
for (const file of files) {
  const path = join(out, file);
  if (!file.endsWith('.png') && /-----BEGIN .*PRIVATE KEY-----|(?:gh[pousr]_|sk_live_|sk_[a-z]+_)[a-zA-Z0-9]{20,}/.test(readFileSync(path, 'utf8')))
    throw Error('Forbidden content in ' + file);
  chmodSync(path, 0o644);
  utimesSync(path, 946684800, 946684800);
}
execFileSync('zip', ['-X', '-q', zip, ...files], { cwd: out, env: { ...process.env, TZ: 'UTC' } });
console.log(createHash('sha256').update(readFileSync(zip)).digest('hex'), zip);
