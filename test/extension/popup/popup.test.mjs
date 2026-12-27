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
    window.prices = [];
    window.popup = TcPopup.mount(document, { onSet: (change) => sets.push(change), onPrice: (answer) => prices.push(answer) });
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
  assert.equal(await page.getByRole('menuitemradio').count(), 15);
  assert.equal(await page.getByRole('menuitemradio', { checked: true }).count(), 4);
  await page.getByRole('menuitemradio', { name: 'Kannada English' }).click();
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
  await page.getByRole('menuitemradio', { name: 'Hide' }).click();
  assert.deepEqual((await sets(page)).at(-1), { words: false });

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
  assert.match(await focused(page), /^Hide/);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('p');
  assert.match(await focused(page), /^Punjabi/);
  await page.keyboard.press('Enter');
  assert.deepEqual(await sets(page), [{ customerLang: 'pa' }]);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('menu').count(), 0);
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

const LINES = [
  { id: '1', who: 'me', heard: 'It is not pure silk.', said: 'यह शुद्ध सिल्क नहीं है।', lost: false },
  { id: '2', who: 'them', heard: '<b>दाम कम कीजिए</b>', said: '', lost: true },
];
const ASK = { id: 'q1', heard: 'The price is eighteen five', options: [18500, 1805] };

test('shows the last lines as text, and which one was not said', async () => {
  const page = await open();
  assert.equal(await page.locator('.talk').isVisible(), false);
  await page.evaluate((lines) => popup.update({ lines }), [{ id: '0', who: 'me', heard: 'old', said: 'पुराना', lost: false }, ...LINES]);
  assert.deepEqual(await page.locator('.line').evaluateAll((all) => all.map((el) => [...el.children].map((part) => part.textContent))), [
    ['You', 'It is not pure silk.', 'यह शुद्ध सिल्क नहीं है।'],
    ['They', '<b>दाम कम कीजिए</b>', 'Not said'],
  ]);
  assert.equal(await page.locator('.line.lost').count(), 1);
  const [talk, pop] = [await page.locator('.talk').boundingBox(), await page.locator('.pop').boundingBox()];
  assert.equal(Math.round(pop.y - talk.y - talk.height), 8, 'just above the pill');
  await page.evaluate(() => popup.update({ lines: [] }));
  assert.equal(await page.locator('.talk').isVisible(), false);
  assert.equal(await focused(page), 'box');
  await page.close();
});

test('asks which price, by mouse and by keyboard', async () => {
  for (const [width, height] of [[1120, 760], [320, 320], [280, 280]]) {
    const page = await open({ width, height, state: { lines: LINES, ask: ASK } });
    assert.equal(await focused(page), 'box', 'the question leaves the focus alone');
    for (const button of await page.locator('.picks button').all()) {
      const box = await button.boundingBox();
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, `${await button.textContent()} at ${width}`);
    }
    await page.getByRole('button', { name: '₹18,500' }).click();
    await page.getByRole('button', { name: "I'll say it again" }).focus();
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => prices), [{ id: 'q1', value: 18500 }, { id: 'q1', value: null }]);
    assert.deepEqual(await page.evaluate(() => leaked.filter((type) => type !== 'keyup')), []);
    await page.evaluate(() => popup.update({ ask: null }));
    assert.equal(await page.locator('.ask').isVisible(), false);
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
