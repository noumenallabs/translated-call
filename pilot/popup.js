import { languages, origin } from './config.js';
const el = id => document.getElementById(id);
const input = id => /** @type {HTMLInputElement} */ (el(id));
const select = id => /** @type {HTMLSelectElement} */ (el(id));
const toggle = /** @type {HTMLButtonElement} */ (el('toggle'));
const settings = /** @type {HTMLDetailsElement} */ (el('settings'));
el('privacy').setAttribute('href', origin + '/privacy');
for (const id of ['local', 'remote']) {
  for (const [code, name] of Object.entries(languages)) select(id).add(new Option(name, code));
  select(id).value = localStorage.getItem(id) || (id === 'local' ? 'en-IN' : 'hi-IN');
  select(id).onchange = () => {
    localStorage.setItem(id, select(id).value);
    input('consent').checked = false;
    render();
  };
}
let state, busy = false, polling = false;
function render() {
  if (!state) return;
  const { activated, saved, active, pending, handle, multiple, usage } = state;
  const ready = activated && saved;
  el('status').textContent = !activated ? 'Activate with your shop invitation.' : !saved ? 'Save your Sarvam key to get started.' :
    pending ? 'Connecting…' : active ? 'Translation is on' : multiple ? 'Keep only one call open.' :
      handle ? 'Call detected · Translation off' : 'Waiting for a connected, unmuted WhatsApp Web call.';
  el('controls').hidden = !ready;
  select('local').disabled = select('remote').disabled = active;
  el('permission').hidden = active;
  toggle.textContent = active ? 'Stop translation' : 'Start translation';
  toggle.disabled = busy || (!active && (!handle || !input('consent').checked || select('local').value === select('remote').value));
  settings.hidden = active;
  if (!ready) settings.open = true;
  el('activate').hidden = activated;
  el('save').hidden = el('revoke').hidden = !activated;
  el('delete').hidden = !saved;
  el('keyLabel').textContent = saved ? 'Replace saved Sarvam key' : 'Sarvam API key';
  el('usage').hidden = !usage;
  if (usage) el('usage').textContent = 'This session · ₹' + usage.estimatedInr.toFixed(2) + ' estimated before tax · ' + usage.sttSeconds + 's audio sent';
}
async function command(type, data = {}) {
  const poll = type === 'status';
  if (busy || (poll && polling)) return;
  if (poll) polling = true;
  else { busy = true; el('error').textContent = ''; render(); }
  const previous = state;
  try {
    const result = await chrome.runtime.sendMessage({ type, ...data });
    if (poll && (state !== previous || busy)) return;
    if (result.error) { el('error').textContent = result.error; return; }
    if (state?.handle !== result.handle || state?.active !== result.active || type === 'start') input('consent').checked = false;
    if (state?.problem !== result.problem || !poll) el('error').textContent = result.problem || '';
    state = result;
    if (type === 'save') settings.open = false;
  } catch { el('error').textContent = 'Reopen the extension and try again.'; }
  finally {
    if (poll) polling = false;
    else busy = false;
    render();
  }
}
input('consent').onchange = render;
toggle.onclick = () => command(state.active ? 'stop' : 'start', {
  handle: state.handle, consent: input('consent').checked, local: select('local').value, remote: select('remote').value,
});
for (const [form, field] of [['activate', 'invite'], ['save', 'key']]) {
  el(form).onsubmit = event => {
    event.preventDefault();
    const value = input(field).value.trim();
    input(field).value = '';
    void command(form, { [field]: value });
  };
}
el('delete').onclick = () => command('delete');
el('revoke').onclick = () => {
  if (confirm('Erase both credentials? You will need a new invitation.')) void command('revoke');
};
void command('status');
setInterval(() => command('status'), 1000);
