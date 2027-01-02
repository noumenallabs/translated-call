// The setup screens of a copy made for a hosted translator: consent, then the access key. This is the extension's own
// page, so the key is never typed where WhatsApp's page could read it. A copy without `hosted_server` in its manifest
// uses the translator on this computer and has nothing to set up.

const SERVER = chrome.runtime.getManifest().hosted_server;
const WAIT = 8000;
const PROBLEMS = {
  bad_key: 'That key didn’t work. Check it and try again.',
  access_ended: 'Your access has ended. Ask the person who set this up.',
  not_set_up: 'Translation isn’t set up for you yet. Ask the person who set this up.',
  update: 'Update the extension, then try again.',
};
const UNREACHABLE = 'Can’t reach the translator. Check your internet and try again.';
// Typed as an input, which has every property the screens use.
const $ = (id) => /** @type {HTMLInputElement} */ (document.getElementById(id));

function show(id) {
  for (const section of document.querySelectorAll('section')) section.hidden = section.id !== id;
  /** @type {HTMLElement} */ ($(id).querySelector('input, h1[tabindex]'))?.focus();
}

// The same rule as background.js: only an encrypted connection may carry the key, except to this computer.
const SAFE = /^(wss:\/\/|ws:\/\/127\.0\.0\.1[:/])/;

/** Asks the translator about a key. Answers with nothing when it works, else with what to tell the user. */
function check(key) {
  if (!SAFE.test(SERVER)) return Promise.resolve(UNREACHABLE);
  return new Promise((resolve) => {
    const ws = new WebSocket(SERVER);
    const answer = (problem) => {
      clearTimeout(timer);
      ws.onmessage = ws.onclose = null;
      ws.close();
      resolve(problem);
    };
    const timer = setTimeout(answer, WAIT, UNREACHABLE);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', key, version: chrome.runtime.getManifest().version, check: true }));
    ws.onmessage = (e) => {
      let message;
      try {
        message = JSON.parse(e.data);
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;
      if (message.type === 'auth.ok') answer();
      else if (message.type === 'auth.refused') answer(PROBLEMS[message.reason] ?? UNREACHABLE);
    };
    ws.onclose = () => answer(UNREACHABLE);
  });
}

$('tell').onchange = () => ($('agree').disabled = !$('tell').checked);
$('agree').onclick = async () => {
  await chrome.storage.local.set({ consent: new Date().toISOString() });
  show('connect');
};
$('key').oninput = () => {
  $('problem').textContent = '';
  $('key').removeAttribute('aria-invalid');
};
document.querySelector('form').onsubmit = async (e) => {
  e.preventDefault();
  const key = $('key').value.trim();
  if (!key) return;
  $('go').disabled = true;
  $('go').textContent = 'Connecting…';
  const problem = await check(key);
  $('go').disabled = false;
  $('go').textContent = 'Connect';
  if (problem) {
    $('problem').textContent = problem;
    $('key').setAttribute('aria-invalid', 'true');
    return;
  }
  await chrome.storage.local.set({ hosted: { server: SERVER, key } });
  $('key').value = '';
  show('ready');
};

if (!SERVER) show('local');
else chrome.storage.local.get('consent').then(({ consent }) => show(consent ? 'connect' : 'consent'));
