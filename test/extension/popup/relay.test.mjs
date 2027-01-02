import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { CALL, CALL_PAGE, LIVE, ORIGIN, launch, pill, player, until } from './helpers.mjs';

let chrome;
let tab;
before(async () => (chrome = await launch()));
after(() => chrome.close());
beforeEach(async () => {
  for (const page of chrome.context.pages().slice(1)) await page.close();
  await chrome.worker.evaluate(() => Object.assign(self, { got: [], refuse: false, state: null }));
  tab = chrome.context.pages()[0];
  await tab.evaluate(() => window.w?.close());
  await tab.goto(`${ORIGIN}/`);
  await until(async () => (await chrome.got()).some((m) => m.type === 'window'), 'the relay to connect');
});

const setPlayer = (html) => tab.evaluate((h) => (document.querySelector('#call').innerHTML = h), html);
const openWindow = async (url, write) => {
  const opened = chrome.context.waitForEvent('page');
  await tab.evaluate(([u, html]) => {
    window.w = window.open(u, '', 'popup,width=900,height=640');
    if (html) {
      w.document.write(html);
      w.document.close();
    }
  }, [url, write]);
  return opened;
};
const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 1, `${what}: ${a} is not ${b}`);

test("sits on WhatsApp's in-tab player and follows it", async () => {
  await setPlayer(player(300, 100, 500, 440));
  assert.equal(await pill(tab), null, 'nothing before a call');
  await tab.locator('#chat').focus();
  await chrome.tell(LIVE);
  let at = await until(() => pill(tab), 'the popup');
  near(at.middle, 550, 'middle');
  near(at.bottom, 800 - 100 - 48 - 16, 'bottom');
  assert.equal(await tab.evaluate(() => document.activeElement.id), 'chat');
  await tab.evaluate(() => (document.querySelector('[data-testid]').style.left = '500px'));
  await until(async () => Math.abs((await pill(tab)).middle - 750) <= 1, 'the popup to follow', 300);

  await setPlayer(player(300, 100, 500, 120)); // a voice call's player: a name and a row of buttons
  await until(async () => Math.abs((at = await pill(tab)).bottom - (800 - 220 - 8)) <= 1, 'the popup above the small player');
  await setPlayer(player(300, 670, 500, 120));
  await until(async () => Math.abs((at = await pill(tab)).top - (130 + 8)) <= 1, 'the popup below it at the top of the window');

  await chrome.tell({ ...LIVE, call: false });
  await until(async () => !(await pill(tab)), 'the popup to go');
});

test('bottom centre when the player is not found, and never over an open WhatsApp menu', async () => {
  await chrome.tell(LIVE);
  await tab.waitForTimeout(500);
  assert.equal(await pill(tab), null, 'waits for WhatsApp to draw the call');
  const at = await until(() => pill(tab), 'the popup');
  near(at.middle, 640, 'middle');
  near(at.bottom, 800 - 92, 'bottom');
  await tab.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div role="menu" style="position:fixed;inset:500px 400px 80px"></div>'));
  await until(async () => !(await pill(tab)), 'the popup to make room');
  await tab.evaluate(() => document.querySelector('[role=menu]').remove());
  await until(() => pill(tab), 'the popup back');
});

for (const [name, url, write] of [
  ['/call/popout', '/call/popout?x=1', null],
  ['about:blank', '', CALL_PAGE],
]) {
  test(`pop-out window: ${name}`, async () => {
    await setPlayer(player(300, 100, 500, 440));
    await chrome.tell(LIVE);
    await until(() => pill(tab), 'the popup in the tab');
    const win = await openWindow(url, write);
    await until(async () => (await chrome.got()).some((m) => m.type === 'window' && m.kind === 'popout'), 'the pop-out to report');
    await chrome.tell({ ...LIVE, popout: true });
    await until(async () => !(await pill(tab)), 'the tab to hand over');
    const at = await until(() => pill(win), 'the popup in the pop-out');
    const size = await win.evaluate(() => [innerWidth, innerHeight]);
    near(at.middle, size[0] / 2, 'middle');
    near(at.bottom, size[1] - 56 - 16, 'bottom');

    // What WhatsApp does to this window: rewrite it, replace the body, change the address.
    await win.evaluate((html) => {
      document.open();
      document.write(html);
      document.close();
      window.listenAgain?.();
    }, CALL_PAGE);
    await until(() => pill(win), 'the popup after document.write');
    await win.evaluate((html) => {
      history.replaceState(null, '', '/');
      document.body.innerHTML = html;
    }, CALL);
    await win.locator('.sw').click();
    await until(async () => (await chrome.got()).some((m) => m.type === 'set' && m.on === false), 'the toggle to work');
    await win.evaluate(() => window.postMessage({ __tc: 'page', type: 'level', value: 0.5 }, origin));
    await until(async () => (await chrome.got()).some((m) => m.type === 'level' && m.value === 0.5), 'messages after document.write');

    await win.close();
    await chrome.tell(LIVE);
    await until(() => pill(tab), 'the popup back in the tab');
  });
}

// WhatsApp without its service worker: the window is rewritten before its address has loaded.
test('pop-out window written to before it loads', async () => {
  await tab.evaluate((html) => {
    window.w = window.open('/call/popout', '', 'popup,width=900,height=640');
    w.document.write(html);
    w.document.close();
  }, CALL_PAGE);
  await until(async () => (await chrome.got()).some((m) => m.type === 'window' && m.kind === 'popout'), 'the pop-out to report');
  await chrome.tell({ ...LIVE, popout: true });
  await until(() => tab.evaluate(() => [...w.document.documentElement.children].filter((el) => el.shadowRoot).length === 1), 'the popup');
  await tab.evaluate(() => w.close());
});

test('picture-in-picture window', async () => {
  await setPlayer(player(300, 100, 500, 440));
  await chrome.tell(LIVE);
  await until(() => pill(tab), 'the popup in the tab');
  await tab.evaluate((html) => {
    document.addEventListener('click', async () => {
      window.pip = await documentPictureInPicture.requestWindow({ width: 503, height: 400 });
      pip.document.body.innerHTML = html;
      pip.document.body.style.margin = 0;
    }, { once: true });
  }, CALL);
  await tab.mouse.click(10, 10);
  const shown = () => tab.evaluate(() => {
    const pop = [...(window.pip?.document.documentElement.children ?? [])].map((el) => el.shadowRoot?.querySelector('.pop')).filter(Boolean);
    return pop.length === 1 && pop[0].style.visibility !== 'hidden' && pip.innerHeight - pop[0].getBoundingClientRect().bottom;
  });
  near(await until(shown, 'the popup in picture-in-picture'), 72, 'bottom');
  assert.equal(await pill(tab), null);
  await tab.evaluate(() => {
    const root = [...pip.document.documentElement.children].find((el) => el.shadowRoot).shadowRoot;
    root.querySelector('.lang').click();
    root.querySelector('[data-code=bn]').click();
  });
  await until(async () => (await chrome.got()).some((m) => m.customerLang === 'bn'), 'the choice');
  assert.equal((await chrome.got()).filter((m) => m.type === 'window').length, 1, 'only the tab talks to the background');
  await tab.evaluate(() => pip.close());
  await until(() => pill(tab), 'the popup back in the tab');
});

test("passes on the page's messages, and nothing else's", async () => {
  await tab.evaluate(() => {
    const post = (message) => postMessage(message, origin);
    post({ __tc: 'page', type: 'set', on: false });
    post({ __tc: 'page', type: 'window', kind: 'popout' });
    post({ type: 'call', state: 'ringing' });
    const fake = { data: { __tc: 'page', type: 'call', state: 'fake' }, origin };
    dispatchEvent(new MessageEvent('message', { ...fake, source: null }));
    dispatchEvent(new MessageEvent('message', { ...fake, source: window, origin: 'https://example.com' }));
    post({ __tc: 'page', type: 'call', state: 'connected', id: 'a', muted: false });
  });
  await until(async () => (await chrome.got()).some((m) => m.type === 'call'), 'the call');
  assert.deepEqual(await chrome.got(), [{ type: 'window', kind: 'tab' }, { type: 'call', state: 'connected', id: 'a', muted: false }]);
  await chrome.tell({ type: 'voice', to: 'customer', id: 'v', pcm: 'AAA=', sampleRate: 24000, last: true });
  await until(() => tab.evaluate(() => fromExt.some((m) => m.type === 'voice' && m.id === 'v')), 'the voice');
  assert.ok(await tab.evaluate(() => fromExt.some((m) => m.type === 'hello')));
});

test('every field and message the call page sends reaches the translator', async () => {
  // The relay copies only what it knows, so a field it forgets is lost without any error.
  const call = { type: 'call', state: 'connected', id: 'a', muted: false, raw: false, stuck: true,
    peer: { id: '91999@c.us', name: 'Asha', group: false, video: true } };
  await tab.evaluate((message) => {
    postMessage({ __tc: 'page', ...message }, origin);
    postMessage({ __tc: 'page', type: 'voice-lost' }, origin);
  }, call);
  await until(async () => (await chrome.got()).some((m) => m.type === 'voice-lost'), 'the lost voice');
  assert.deepEqual((await chrome.got()).filter((m) => m.type !== 'window'), [call, { type: 'voice-lost' }]);
});

test('a short break is silent, a long one gives the own voice back', async () => {
  await setPlayer(player(300, 100, 500, 440));
  await chrome.tell(LIVE);
  await until(() => pill(tab), 'the popup');
  const off = () => tab.evaluate(() => fromExt.filter((m) => (m.type === 'translate' && !m.on) || m.type === 'stop').length);
  const drop = (refuse) => chrome.worker.evaluate((r) => {
    self.refuse = r;
    for (const port of self.ports.splice(0)) port.disconnect();
  }, refuse);
  await drop(false);
  await until(async () => (await chrome.got()).filter((m) => m.type === 'window').length === 2, 'the relay to reconnect');
  await tab.waitForTimeout(2200);
  assert.equal(await off(), 0);

  await drop(true);
  await tab.waitForTimeout(1200);
  assert.equal(await off(), 0);
  await until(off, 'the own voice', 1500);
  assert.equal(await tab.locator('.msg').textContent(), 'Translation stopped');
  await tab.locator('.sw').click();
  await chrome.worker.evaluate(() => (self.refuse = false));
  await until(async () => (await chrome.got()).some((m) => m.type === 'set' && m.on === false), 'the choice made meanwhile');
  await until(async () => await tab.locator('.msg').isHidden(), 'the problem to clear');
});

// Last: it takes the extension away.
test('extension reloaded or removed: the own voice comes back, the popup says so until the call ends', async () => {
  await setPlayer(player(300, 100, 500, 440));
  await chrome.tell(LIVE);
  await until(() => pill(tab), 'the popup');
  const errors = [];
  tab.on('pageerror', (e) => errors.push(e.message));
  tab.on('console', (m) => errors.push(m.text()));
  chrome.worker.evaluate(() => chrome.runtime.reload()).catch(() => {});
  const text = () => tab.evaluate(() => [...document.documentElement.children].at(-1).shadowRoot?.querySelector('.msg').textContent);
  await until(async () => (await text()) === 'Reload WhatsApp after this call', 'the message');
  assert.deepEqual(await tab.evaluate(() => fromExt.slice(-3).map((m) => [m.type, m.on ?? m.kind])), [['translate', false], ['stop', undefined], ['tick', 'alert']]);
  await tab.evaluate(() => postMessage({ __tc: 'page', type: 'call', state: 'none', id: null, muted: false }, origin));
  await until(async () => !(await pill(tab)), 'the popup to go');
  await tab.waitForTimeout(1200);
  assert.equal(await tab.evaluate(() => document.documentElement.children.length), 2);
  assert.deepEqual(errors, []);
});
