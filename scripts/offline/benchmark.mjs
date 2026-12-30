// Offline development benchmark. Use trusted local model data only.
import { createRequire } from 'node:module';
import { mkdtempSync, copyFileSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir, cpus } from 'node:os';
import { join, resolve, basename } from 'node:path';
import { execFileSync } from 'node:child_process';

const [model, modules] = process.argv.slice(2);
if (!model || !modules) throw Error('Usage: node scripts/offline/benchmark.mjs TAMIL_MODEL NODE_MODULES');
const require = createRequire(join(execFileSync('npm', ['root', '-g']).toString().trim(), 'lab.js'));
const { chromium } = require('playwright');
const dir = mkdtempSync(join(tmpdir(), 'tc-lab-'));
const dist = resolve(modules, 'onnxruntime-web/dist');
const assets = [
  resolve(model, 'config.json'),
  ...['text_encoder', 'flow_decoder', 'vocoder'].map((n) => resolve(model, 'onnx', n + '.onnx')),
  join(dist, 'ort-wasm-simd-threaded.wasm'),
];
const write = (name, data) => writeFileSync(join(dir, name), data);
let context;
try {
  write(
    'manifest.json',
    JSON.stringify({
      name: 'Speech lab',
      version: '1',
      manifest_version: 3,
      background: { service_worker: 'bg.js' },
      content_security_policy: {
        extension_pages:
          "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'none'; object-src 'none'",
      },
    }),
  );
  write('bg.js', 'chrome.runtime.onInstalled.addListener(()=>{});');
  write('index.html', '<input type=file multiple>');
  for (const file of ['worker.js', 'synth.js']) copyFileSync(new URL(file, import.meta.url), join(dir, file));
  for (const file of ['ort.wasm.min.js', 'ort-wasm-simd-threaded.mjs'])
    copyFileSync(join(dist, file), join(dir, file));
  write(
    'fft.js',
    'var module={exports:{}};\n' +
      readFileSync(require.resolve(resolve(modules, 'fft.js')), 'utf8') +
      '\n;self.FFTImpl=module.exports;',
  );
  const sha256 = Object.fromEntries(
    assets.map((file) => [basename(file), createHash('sha256').update(readFileSync(file)).digest('hex')]),
  );
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-extensions-except=' + dir,
      '--load-extension=' + dir,
    ],
  });
  const bg = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 10000 }));
  await context.setOffline(true);
  const page = await context.newPage();
  await page.goto(new URL('index.html', bg.url()).href);
  await page.setInputFiles('input', assets);
  await page.evaluate(async () => {
    if (navigator.onLine) throw Error('Expected offline context');
    const root = await navigator.storage.getDirectory();
    for (const file of document.querySelector('input').files) {
      const handle = await root.getFileHandle(file.name, { create: true });
      await file.stream().pipeTo(await handle.createWritable());
    }
  });
  await page.reload();
  const runs = [];
  for (const level of ['all', 'basic', 'basic', 'all']) {
    runs.push(
      await page.evaluate(
        (level) =>
          new Promise((resolve, reject) => {
            const worker = new Worker('worker.js');
            const timeout = setTimeout(() => {
              worker.terminate();
              reject(Error('worker timeout'));
            }, 60000);
            worker.onmessage = ({ data }) => {
              clearTimeout(timeout);
              worker.terminate();
              if (data.error) reject(Error(data.error));
              else {
                window.references ??= [];
                for (const row of data.samples) {
                  const reference = (window.references[row.phrase] ??= row.pcm);
                  if (row.pcm.length !== reference.length) return reject(Error('Duration changed'));
                  let squared = 0,
                    peak = 0;
                  for (let i = 0; i < reference.length; i++) {
                    const delta = Math.abs(reference[i] - row.pcm[i]);
                    peak = Math.max(peak, delta);
                    squared += delta * delta;
                  }
                  row.errorRms = Math.sqrt(squared / reference.length);
                  row.errorPeak = peak;
                  delete row.pcm;
                }
                resolve(data);
              }
            };
            worker.onerror = (e) => reject(Error(e.message));
            worker.postMessage(level);
          }),
        level,
      ),
    );
  }
  const summary = ['all', 'basic'].flatMap((level) =>
    [0, 1].map((phrase) => {
      const rows = runs
        .filter((r) => r.level === level)
        .flatMap((r) => r.samples)
        .filter((x) => x.warm && x.phrase === phrase);
      const times = rows.map((x) => x.ms).sort((a, b) => a - b);
      return {
        level,
        phrase,
        n: rows.length,
        medianMs: (times[times.length / 2 - 1] + times[times.length / 2]) / 2,
        maxMs: times.at(-1),
        peakDifference: Math.max(...rows.map((x) => x.errorPeak)),
        identicalToFirst: rows.every((x) => x.sha256 === runs[0].samples[phrase].sha256),
      };
    }),
  );
  console.log(
    JSON.stringify(
      { cpu: cpus()[0].model, browser: context.browser().version(), sha256, summary, runs },
      null,
      2,
    ),
  );
} finally {
  await context?.close();
  rmSync(dir, { recursive: true, force: true });
}
