import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CALL, POPUP, chromium } from './helpers.mjs';

let browser;
before(async () => (browser = await chromium.launch()));
after(() => browser.close());

async function open({ width = 1120, height = 760, state = {}, reducedMotion = 'no-preference' } = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(3000);
  await page.emulateMedia({ reducedMotion });
  await page.setContent(`<style>body{margin:0}</style>${CALL}<div id="box" contenteditable style="position:fixed;top:0">hi</div>`);
  await page.evaluate(() => {
    window.leaked = [];
    for (const type of ['keydown', 'keyup', 'click', 'mousedown', 'pointerdown']) document.addEventListener(type, () => leaked.push(type));
    document.querySelector('#mute').onclick = () => (window.muted = true);
    document.querySelector('#box').focus();
  });
  await page.addScriptTag({ path: POPUP });
  await page.evaluate((next) => {
    window.sets = [];
    window.popup = TcPopup.mount(document, { onSet: (change) => sets.push(change) });
    popup.update({ on: true, status: 'live', problem: null, customerLang: 'ta', ownerLang: 'en', ...next });
    popup.place({ x: innerWidth / 2, bottom: innerHeight - 72 });
  }, state);
  return page;
}
const sets = (page) => page.evaluate(() => sets);
const focused = (page) => page.evaluate(() => popup.host.shadowRoot.activeElement?.textContent ?? document.activeElement.id);

test('toggle, language choice and closing by mouse', async () => {
  const page = await open();
  assert.equal(await focused(page), 'box', 'mounting leaves the focus alone');
  await page.getByRole('switch', { name: 'Translate this call', checked: true }).click();
  assert.deepEqual(await sets(page), [{ on: false }]);
  const button = page.getByRole('button', { name: 'Languages: Tamil and English' });
  await button.click();
  assert.equal(await page.getByRole('menuitemradio').count(), 13);
  assert.equal(await page.getByRole('menuitemradio', { checked: true }).count(), 3);
  await page.getByRole('menuitemcheckbox', { name: /backup translator/, checked: false }).click();
  assert.deepEqual((await sets(page)).at(-1), { backup: true });
  await button.click();
  await page.getByRole('menuitemradio', { name: 'Kannada' }).click();
  assert.deepEqual((await sets(page)).at(-1), { customerLang: 'kn' });
  assert.equal(await page.getByRole('menu').count(), 0);
  assert.equal(await focused(page), 'box', 'the message box has the focus back');
  await button.click();
  await page.getByRole('menuitemradio', { name: 'Telugu' }).click();
  assert.deepEqual((await sets(page)).at(-1), { ownerLang: 'te' });
  assert.deepEqual(await page.evaluate(() => leaked), []);

  await button.click();
  await page.getByRole('menuitemradio', { name: 'Male', exact: true }).click();
  assert.deepEqual((await sets(page)).at(-1), { voice: 'male' });

  await button.click();
  await page.locator('#mute').click();
  assert.equal(await page.getByRole('menu').count(), 0, "a click on WhatsApp's own button closes the list");
  assert.equal(await page.evaluate(() => window.muted), true, 'and still does its job');
  await page.close();
});

test('keyboard', async () => {
  const page = await open();
  await page.keyboard.press('Tab');
  const ring = () => page.evaluate(() => getComputedStyle(popup.host.shadowRoot.activeElement).outlineStyle);
  assert.equal(await ring(), 'solid');
  await page.evaluate(() => (leaked.length = 0));
  await page.keyboard.press('Enter');
  assert.match(await focused(page), /^Tamil/);
  await page.keyboard.press('ArrowDown');
  assert.match(await focused(page), /^Kannada/);
  await page.keyboard.press('End');
  assert.match(await focused(page), /^Use backup translator/);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('p');
  assert.match(await focused(page), /^Punjabi/);
  await page.keyboard.press('Enter');
  assert.deepEqual(await sets(page), [{ customerLang: 'pa' }]);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('menu').count(), 0);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  assert.deepEqual((await sets(page)).at(-1), { captions: false });
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  assert.deepEqual((await sets(page)).at(-1), { on: false });
  assert.deepEqual(await page.evaluate(() => leaked), [], "WhatsApp's shortcuts hear nothing");
  await page.locator('#box').click();
  await page.locator('.lang').click();
  assert.equal(await ring(), 'none', 'no ring after a mouse click');
  await page.close();
});

test('fits every window size, and the whole list can be reached', async () => {
  for (const [width, height] of [[1120, 760], [640, 540], [320, 320], [280, 280]]) {
    const page = await open({ width, height });
    const inside = (selector) => page.locator(selector).evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
    });
    for (const customerLang of ['ta', 'ml']) {
      for (const problem of [null, 'Translator not running on this laptop']) {
        await page.evaluate((next) => popup.update(next), { customerLang, problem });
        for (const part of ['.pop', '.lang', '.sw']) assert.ok(await inside(part), `${part} at ${width}: ${customerLang} ${problem}`);
      }
    }
    await page.locator('.lang').click();
    assert.ok(await inside('.menu'), `list at ${width}x${height}`);
    await page.getByRole('menuitemradio', { name: 'Telugu' }).click();
    assert.deepEqual(await sets(page), [{ ownerLang: 'te' }]);
    await page.close();
  }
});

test('opens downward when there is no room above', async () => {
  const page = await open({ width: 1120, height: 900 });
  await page.evaluate(() => popup.place({ x: 560, bottom: 70 }));
  await page.locator('.lang').click();
  const [menu, pop] = [await page.locator('.menu').boundingBox(), await page.locator('.pop').boundingBox()];
  assert.equal(Math.round(menu.y - pop.y - pop.height), 8);
  await page.close();
});

test('the animation follows the voice and rests when off', async () => {
  const page = await open();
  const heights = () => page.locator('.wave b').evaluateAll((all) => all.map((el) => el.offsetHeight));
  const tallest = async (value) => {
    let top = 0;
    for (let i = 0; i < 12; i++) {
      await page.evaluate((v) => popup.level(v), value);
      await page.waitForTimeout(50);
      top = Math.max(top, ...(await heights()));
    }
    return top;
  };
  const loud = await tallest(1);
  assert.ok(loud >= 16, `loud ${loud}`);
  await page.waitForTimeout(800);
  const quiet = await tallest(0);
  assert.ok(quiet <= 8, `quiet ${quiet}`);

  const framesIn = () => page.evaluate(async () => {
    const real = window.requestAnimationFrame;
    let count = 0;
    window.requestAnimationFrame = (f) => (count++, real.call(window, f));
    await new Promise((done) => setTimeout(done, 200));
    window.requestAnimationFrame = real;
    return count;
  });
  assert.ok((await framesIn()) > 0);
  await page.evaluate(() => popup.place(null));
  assert.equal(await framesIn(), 0, 'hidden');
  await page.evaluate(() => (popup.place({ x: 500, bottom: 500 }), popup.update({ on: false, status: 'off' })));
  assert.equal(await framesIn(), 0, 'off');
  assert.deepEqual(await heights(), [3, 3, 3, 3, 3, 3]);
  await page.close();

  const calm = await open({ reducedMotion: 'reduce' });
  assert.deepEqual(await calm.locator('.wave b').evaluateAll((all) => all.map((el) => el.offsetHeight)), [9, 17, 23, 14, 20, 8]);
  await calm.close();
});

test('subtitles', async () => {
  const page = await browser.newPage({ viewport: { width: 1120, height: 760 } });
  await page.setContent(`<style>body{margin:0}</style>${CALL}`);
  // Closed to WhatsApp's page; opened here to read it.
  await page.evaluate(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function () {
      const root = attach.call(this, { mode: 'open' });
      if (this.className === 'captions') window.captions = root;
      return root;
    };
  });
  await page.addScriptTag({ path: POPUP });
  await page.evaluate(() => {
    window.sets = [];
    window.popup = TcPopup.mount(document, { onSet: (change) => sets.push(change) });
    popup.update({ on: true, status: 'live', customerLang: 'ta', ownerLang: 'en', captions: true, lines: [
      { id: '1', who: 'customer', heard: 'அந்த சேலை எவ்வளவு?', said: 'How much is that saree?', problem: '' },
      { id: '2', who: 'owner', heard: 'It is 850 rupees.', said: 'அது 850 ரூபாய்.', back: 'That is <b>850</b> rupees.', problem: '' },
      { id: '3', who: 'owner', heard: 'Eight nine.', said: '', problem: 'failed' },
    ] });
    popup.place({ x: innerWidth / 2, bottom: innerHeight - 72 });
  });
  const rows = () => page.evaluate(() => [...captions.querySelectorAll('.row')].map((row) => [...row.children].map((el) => el.textContent)));
  assert.deepEqual(await rows(), [
    ['Customer', 'How much is that saree?', 'அந்த சேலை எவ்வளவு?'],
    ['You', 'It is 850 rupees.', 'Customer hears: “That is <b>850</b> rupees.”'],
    ['You · not said', 'Eight nine.', 'Say it another way.'],
  ]);
  const boxes = () => page.evaluate(() => [captions.host, popup.host.shadowRoot.querySelector('.pop')].map((el) => el.getBoundingClientRect().toJSON()));
  let [caps, pill] = await boxes();
  assert.ok(caps.bottom <= pill.top && caps.top >= 0 && caps.width === 520, JSON.stringify({ caps, pill }));

  // Hidden while a menu of WhatsApp's is there, and under the pill where the pill is under the call.
  await page.evaluate(() => popup.place({ x: innerWidth / 2, bottom: innerHeight - 72, quiet: true }));
  assert.equal(await page.evaluate(() => captions.host.hidden), true);
  await page.evaluate(() => popup.place({ x: innerWidth / 2, bottom: 200, under: true }));
  [caps, pill] = await boxes();
  assert.ok(caps.top >= pill.bottom && caps.height <= 380, JSON.stringify({ caps, pill }));

  // A small pop-out window keeps them inside it, newest at the bottom.
  await page.setViewportSize({ width: 360, height: 300 });
  await page.evaluate(() => popup.place({ x: innerWidth / 2, bottom: innerHeight - 72 }));
  [caps, pill] = await boxes();
  assert.ok(caps.left >= 0 && caps.right <= 360 && caps.top >= 0 && caps.bottom <= pill.top, JSON.stringify({ caps, pill }));

  await page.getByRole('button', { name: 'Subtitles', pressed: true }).click();
  assert.deepEqual(await page.evaluate(() => sets), [{ captions: false }]);
  await page.evaluate(() => popup.update({ captions: false }));
  assert.equal(await page.evaluate(() => captions.host.hidden), true);
  await page.evaluate(() => popup.update({ captions: true, on: false }));
  assert.equal(await page.evaluate(() => captions.host.hidden), true);
  assert.equal(await page.getByRole('button', { name: 'Subtitles' }).count(), 0);
  await page.close();
});

test('shows what the call has cost, each service in its own currency', async () => {
  const page = await open();
  const cost = () => page.evaluate(() => {
    const el = popup.host.shadowRoot.querySelector('.cost');
    return el.getBoundingClientRect().width ? el.textContent : null;
  });
  assert.equal(await cost(), null, 'nothing before anything is spent');
  for (const [spent, shown] of [
    [{ inr: 3.456, usd: 0 }, '₹3.46'], [{ inr: 0, usd: 0.0214 }, '~$0.021'], [{ inr: 1.2, usd: 1.5 }, '₹1.20 + ~$1.50'],
  ]) {
    await page.evaluate((next) => popup.update({ cost: next }), spent);
    assert.equal(await cost(), shown);
  }
  await page.evaluate(() => popup.update({ on: false }));
  assert.equal(await cost(), '₹1.20 + ~$1.50', 'still there when translation is switched off');
  await page.evaluate(() => popup.update({ cost: null }));
  assert.equal(await cost(), null, 'gone with the next call');
  await page.close();
});

test('the status line names who is speaking, and a problem takes its place', async () => {
  const page = await open({ state: { cost: { inr: 4.12, usd: 0 } } });
  const status = () => page.locator('.status > :visible').allInnerTexts().then((all) => all.join(' · '));
  assert.equal(await status(), 'Listening · ₹4.12');
  await page.evaluate(() => popup.level(0.8, 'customer'));
  assert.equal(await status(), 'Customer is speaking · ₹4.12');
  await page.evaluate(() => popup.level(0.8, 'owner'));
  assert.equal(await status(), 'You are speaking · ₹4.12');
  await page.waitForTimeout(1100);
  assert.equal(await status(), 'Listening · ₹4.12');
  await page.evaluate(() => popup.update({ problem: "Can't hear your microphone" }));
  assert.equal(await status(), "Can't hear your microphone");
  assert.equal(await page.locator('.cust').innerText(), 'Tamil', 'the languages stay');
  await page.evaluate(() => popup.update({ problem: null, on: false, status: 'off', cost: null }));
  assert.equal(await status(), 'Translation is off');
  assert.equal(await page.locator('.lang').innerText().then((t) => t.replace(/\s+/g, ' ').trim()), 'Customer speaks Tamil');
  await page.close();
});

test('the backup translator is offered only with both keys, and not for Odia', async () => {
  const page = await open();
  const backup = page.getByRole('menuitemcheckbox', { name: /backup translator/ });
  for (const [next, count] of [[{ noKey: ['sarvam'] }, 0], [{ noKey: ['gemini-live-1'] }, 0], [{ noKey: [], customerLang: 'od' }, 1]]) {
    await page.evaluate((n) => popup.update(n), next);
    await page.locator('.lang').click();
    assert.equal(await backup.count(), count);
    if (count) assert.equal(await backup.getAttribute('aria-disabled'), 'true');
    await page.keyboard.press('Escape');
  }
  await page.close();
});

test('the whole conversation opens down the side and goes back', async () => {
  const page = await browser.newPage({ viewport: { width: 1120, height: 760 } });
  await page.setContent(`<style>body{margin:0}</style>${CALL}`);
  await page.evaluate(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function () {
      const root = attach.call(this, { mode: 'open' });
      if (this.className === 'captions') window.captions = root;
      return root;
    };
  });
  await page.addScriptTag({ path: POPUP });
  await page.evaluate(() => {
    window.sets = [];
    window.popup = TcPopup.mount(document, { onSet: (change) => sets.push(change) });
    const lines = Array.from({ length: 30 }, (_, i) => ({ id: `${i}`, who: i % 2 ? 'owner' : 'customer', heard: `line ${i}`, said: `said ${i}`, problem: '' }));
    popup.update({ on: true, status: 'live', customerLang: 'ta', ownerLang: 'en', captions: false, lines });
    popup.place({ x: innerWidth / 2, bottom: innerHeight - 72 });
  });
  const count = () => page.evaluate(() => captions.querySelectorAll('.row').length);
  const box = () => page.evaluate(() => [popup.host.shadowRoot.querySelector('.pop'), captions.host].map((el) => el.getBoundingClientRect().toJSON()));
  await page.getByRole('button', { name: 'Whole conversation' }).click();
  assert.deepEqual(await page.evaluate(() => sets), [{ captions: true }], 'opening it turns the subtitles on');
  await page.evaluate(() => popup.update({ captions: true }));
  assert.equal(await count(), 30);
  let [card, body] = await box();
  assert.ok(card.right === 1112 && card.top === 8 && body.left === card.left && body.top === card.bottom && body.bottom === 688, JSON.stringify({ card, body }));
  const atEnd = () => page.evaluate(() => { const c = captions.querySelector('.caps'); return c.scrollHeight - c.scrollTop - c.clientHeight < 2 && c.scrollTop > 0; });
  assert.ok(await atEnd(), 'newest in view');
  await page.locator('.lang').click();
  await page.keyboard.press('Escape');
  assert.ok(await atEnd(), 'still the newest after the settings');
  // Someone reading further up stays there.
  await page.evaluate(() => (captions.querySelector('.caps').scrollTop = 0));
  await page.locator('.lang').click();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => captions.querySelector('.caps').scrollTop), 0);
  // A menu of WhatsApp's down that side puts it away.
  await page.evaluate(() => popup.place({ x: innerWidth / 2, bottom: innerHeight - 72, crowded: true }));
  [card] = await box();
  assert.equal(card.width, 420);
  await page.evaluate(() => popup.place({ x: innerWidth / 2, bottom: innerHeight - 72 }));
  [card] = await box();
  assert.equal(card.width, 340);
  // Never where the call is not below the card.
  await page.evaluate(() => popup.place({ x: innerWidth / 2, bottom: 200 }));
  assert.equal(await page.evaluate(() => popup.panel()), null);
  await page.evaluate(() => popup.place({ x: innerWidth / 2, bottom: innerHeight - 72 }));
  await page.getByRole('button', { name: 'Back to the small card' }).click();
  assert.equal(await count(), 3);
  [card] = await box();
  assert.equal(card.width, 420);
  await page.getByRole('button', { name: 'Whole conversation' }).click();
  await page.evaluate(() => popup.update({ on: false }));
  [card, body] = await box();
  assert.equal(card.width, 420, 'off closes it');
  // No room for it in a small window.
  await page.evaluate(() => popup.update({ on: true }));
  await page.setViewportSize({ width: 360, height: 500 });
  await page.evaluate(() => popup.place({ x: 180, bottom: 428 }));
  assert.equal(await page.getByRole('button', { name: 'Whole conversation' }).count(), 0);
  await page.close();
});

test('the two-engine desktop discloses the providers and keeps Odia on Economy', async () => {
  const page = await open({ state: { tiers: true } });
  for (const backup of [false, true]) {
    await page.evaluate(value => popup.update({ backup: value }), backup);
    await page.locator('.lang').click();
    const option = page.getByRole('menuitemcheckbox', { name: /Premium · Gemini Live 1/, checked: backup });
    assert.match(await option.innerText(), backup ? /Audio goes to Google/ : /Experimental.*Premium.*Google/);
    if (backup) assert.equal(await page.getByRole('menuitemradio', { name: /Odia/ }).getAttribute('aria-disabled'), 'true');
    await page.keyboard.press('Escape');
  }
  await page.close();
});

test('where translation runs on this computer, the settings show how it is doing', async () => {
  const computer = {
    memory: { used: 1.2 * 1024 ** 3, total: 16 * 1024 ** 3 }, cpu: 30, disk: { used: 1.1 * 1024 ** 3, free: 119 * 1024 ** 3 },
    downloads: [{ name: 'Hearing speech', bytes: 180 * 1024 ** 2 }, { name: 'Translating', bytes: 480 * 1024 ** 2 }], lineMs: 400, slow: false,
  };
  const page = await open({ state: { computer } });
  await page.getByRole('button', { name: 'Languages: Tamil and English' }).click();
  await page.getByRole('menuitem', { name: /This computer.*about 0.4 s a line/ }).click();
  const menu = page.getByRole('menu', { name: 'This computer' });
  assert.match(await menu.innerText(), /1\.2 of 16 GB[\s\S]*30%[\s\S]*119 GB free[\s\S]*All ✓/);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/computer.png` });
  await page.evaluate((next) => popup.update({ computer: next }), { ...computer, cpu: 97, slow: true });
  assert.match(await menu.innerText(), /Busy\. Translation is slow[\s\S]*97%/);
  assert.match(await focused(page), /^‹ This computer/, 'new figures leave the focus where it is');
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/computer-slow.png` });
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('menuitemradio').count(), 13, 'back to the settings');
  await page.keyboard.press('Escape');
  await page.evaluate(() => popup.update({ computer: null }));
  await page.getByRole('button', { name: 'Languages: Tamil and English' }).click();
  assert.equal(await page.getByRole('menuitem', { name: /This computer/ }).count(), 0);
  assert.deepEqual(await sets(page), [], 'looking changes nothing');
  await page.close();
});
