// Test the exact development package. Block DNS and substitute both transports
// inside the service worker before entering any (synthetic) credentials.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, ORIGIN, CALL_PAGE } from '../../test/extension/popup/helpers.mjs';
import { whatsApp } from '../../test/extension/page/stand-in.mjs';

test('packaged MV3 extension translates only with consent and keeps both secrets out of the page', {timeout:65000}, async () => {
  const dir = resolve('dist/development');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir,
      '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    await context.route('https://**', r => r.request().url() === ORIGIN + '/' ?
      r.fulfill({contentType:'text/html',body:CALL_PAGE}) : r.abort());
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    await worker.evaluate(() => {
      self.sockets = []; self.controls = []; self.calls = [];
      self.WebSocket = class extends EventTarget {
        constructor(url, protocols) {
          super(); this.url = url; this.protocols = protocols; this.bufferedAmount = 0; this.frames = 0;
          sockets.push(this);
          queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
        }
        send(payload) { if (JSON.parse(payload).event === 'audio_input') this.frames++; }
        close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
      };
      self.fetch = async (url, options) => {
        if (url.startsWith('http://127.0.0.1:8787/v1/')) {
          controls.push([url, options.body, options.headers]);
          if (url.endsWith('acquire') && self.busy) return Response.json({}, {status:409});
          if (url.endsWith('acquire') && self.block) await new Promise(resolve => {self.finish = resolve;});
          if (url.endsWith('renew') && self.revoked) return Response.json({}, {status:401});
          if (url.endsWith('activate')) return Response.json({token:'synthetic-device-secret'});
          return Response.json({generation:1,ttl:90});
        }
        calls.push([url, options.headers['api-subscription-key']]);
        if (url.endsWith('/translate')) return Response.json({translated_text:'hello'});
        if (url.endsWith('/text-to-speech/stream')) return new Response(new Int16Array(4800).fill(2000));
        throw Error('unexpected network');
      };
    });
    const page = await context.newPage();
    await page.addInitScript(whatsApp, {module:true,CUSTOMER:900});
    await page.addInitScript(() => {
      window.messages = [];
      addEventListener('message', e => {
        if (e.data?.__tc) messages.push(e.data.type === 'audio' ? {type:'audio'} : e.data);
      });
    });
    await page.goto(ORIGIN);
    await page.waitForFunction(() => wa.calls.has('change:activeCall'));
    await page.evaluate(async () => { wa.setCall('private-wa-id'); await wa.capture(); await wa.play(); });
    const popup = await context.newPage();
    popup.setDefaultTimeout(7000);
    await popup.goto(new URL('popup.html',worker.url()).href);
    const screenshot = async name => {
      if (!process.env.SHOTS) return;
      mkdirSync(process.env.SHOTS, {recursive:true});
      await popup.setViewportSize({width:1280,height:800});
      await popup.screenshot({path:resolve(process.env.SHOTS, name+'.png')});
    };
    await popup.waitForSelector('#activate');
    await screenshot('activate');
    await popup.fill('#invite','a'.repeat(64));
    await popup.click('#activate button');
    await popup.fill('#key','canary-api-secret');
    await popup.click('#save button');
    await popup.waitForSelector('#controls');
    await popup.reload();
    await popup.waitForSelector('#controls');
    assert.equal(await popup.isDisabled('#toggle'), true);
    assert.equal(await worker.evaluate(() => sockets.length), 0);
    await popup.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Call detected'));
    await screenshot('consent');
    const vault = await worker.evaluate(async () => {
      const request = indexedDB.open('pilot');
      const db = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
      const get = db.transaction('vault').objectStore('vault').get('credentials');
      const record = await new Promise(resolve => { get.onsuccess = () => resolve(get.result); });
      db.close();
      return {extractable:record.key.extractable, fields:Object.keys(record).sort()};
    });
    assert.deepEqual(vault,{extractable:false,fields:['ciphertext','installation','iv','key']});
    await popup.check('#consent');
    await popup.click('#toggle');
    await popup.waitForFunction(() => document.querySelector('#status').textContent === 'Translation is on');
    await page.waitForFunction(() => messages.some(m => m.type === 'audio'));
    await page.waitForTimeout(400);
    const socketInfo = await worker.evaluate(() => sockets.map(s => [s.protocols,s.frames]));
    assert.equal(socketInfo.length, 2);
    for (const [auth, frames] of socketInfo) {
      assert.deepEqual(auth,['api-subscription-key.canary-api-secret']);
      assert.ok(frames > 0);
    }
    await worker.evaluate(() => sockets.forEach(socket => socket.dispatchEvent(new MessageEvent('message',
      { data: JSON.stringify({event:'transcript.final',text:'test',utterance_idx:1}) }))));
    await page.waitForFunction(() => ['owner','customer'].every(to => messages.some(m => m.type === 'voice' && m.to === to)));
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(messages)), /canary-api-secret|synthetic-device-secret/);
    const [calls,controls] = await worker.evaluate(() => [self.calls,self.controls]);
    assert.equal(calls.length, 4);
    assert.ok(calls.every(c => c[1] === 'canary-api-secret'));
    assert.doesNotMatch(JSON.stringify(controls), /private-wa-id|canary-api-secret/);
    await page.evaluate(() => wa.mute(true));
    await popup.waitForFunction(() => document.querySelector('#toggle').textContent === 'Start translation');
    assert.ok(await worker.evaluate(() => sockets.every(s => s.readyState === 3) && controls.some(c => c[0].endsWith('/release'))));
    await page.evaluate(() => wa.mute(false));
    await popup.waitForTimeout(1100);
    assert.equal(await popup.isChecked('#consent'),false);
    assert.equal(await worker.evaluate(() => sockets.length),2);
    // A denied acquisition must never open a provider connection.
    await worker.evaluate(() => { self.busy = true; });
    await popup.check('#consent');
    await popup.click('#toggle');
    await popup.waitForFunction(() => document.querySelector('#error').textContent.includes('already in use'));
    assert.equal(await worker.evaluate(() => sockets.length),2);
    // Cancelling while the lease is in flight releases the late result.
    await worker.evaluate(() => { self.busy = false; self.block = true; });
    await popup.check('#consent');
    await popup.click('#toggle');
    await popup.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Connecting'));
    await popup.click('#toggle');
    await worker.evaluate(() => { self.block = false; self.finish(); });
    await popup.waitForTimeout(200);
    assert.equal(await worker.evaluate(() => sockets.length),2);
    assert.equal(await worker.evaluate(() => controls.filter(c => c[0].endsWith('/release')).length),2);
    // Keep a real browser call active through a complete renewal interval.
    await worker.evaluate(() => { self.revoked = true; });
    await popup.check('#consent');
    await popup.click('#toggle');
    await popup.waitForFunction(() => document.querySelector('#status').textContent === 'Translation is on');
    await popup.waitForFunction(() => document.querySelector('#error').textContent.includes('renew access'), null, {timeout:35000});
    assert.ok(await worker.evaluate(() => sockets.length === 4 && sockets.every(s => s.readyState === 3)));
    await popup.click('summary');
    await popup.click('#delete');
    await popup.waitForSelector('#controls',{state:'hidden'});
    await popup.reload();
    await popup.waitForSelector('#save');
    assert.equal(await popup.isVisible('#controls'),false);
  } finally { await context.close(); }
});
