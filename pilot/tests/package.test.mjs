import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

test('release archive is reproducible, tightly scoped, and includes no test or localhost configuration', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pilot-package-'));
  t.after(() => rmSync(cwd, {recursive:true,force:true}));
  for (const name of ['pilot','extension']) symlinkSync(resolve(name),join(cwd,name),'dir');
  const archive = join(cwd,'dist/production.zip');
  const origin = 'https://pilot.example.org';
  const build = () => {
    execFileSync(process.execPath, ['pilot/package.mjs', 'production'], {cwd,env:{...process.env, CONTROL_ORIGIN:origin}});
    return readFileSync(archive);
  };
  assert.deepEqual(build(),build());
  const files = execFileSync('unzip',['-Z1',archive], {encoding:'utf8'}).trim().split('\n');
  assert.deepEqual(files, ['access.js','background.js','bridge.js','config.js','engine/index.js',
    'icon128.png','icon16.png','icon32.png','icon48.png','manifest.json','page.js','popup.css','popup.html','popup.js','vault.js']);
  const manifest = JSON.parse(readFileSync(join(cwd,'dist/production/manifest.json')));
  assert.deepEqual(manifest.host_permissions,[origin + '/*','https://api.sarvam.ai/*']);
  assert.equal(manifest.permissions,undefined);
  assert.equal(manifest.key,undefined);
  assert.deepEqual(manifest.content_scripts.map(s => s.matches),[['https://web.whatsapp.com/*'],['https://web.whatsapp.com/*']]);
  assert.equal(manifest.externally_connectable,undefined);
  assert.equal(manifest.web_accessible_resources,undefined);
  assert.throws(() => execFileSync(process.execPath, ['pilot/package.mjs','production'], {
    cwd,env:{...process.env,CONTROL_ORIGIN:'https://example.org/path'},stdio:'pipe',
  }));
});
