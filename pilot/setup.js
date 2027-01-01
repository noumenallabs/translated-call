// Where a shop pastes its invitation and its Sarvam key. The translator reads them from the vault on each call.
import { request, AccessError } from './access.js';
import { read, save } from './vault.js';

const el = (id) => document.getElementById(id);
const value = (id) => /** @type {HTMLInputElement} */ (el(id));

async function show(problem = '') {
  const { token, key } = await read();
  el('status').textContent = !token ? 'Activate with your shop invitation.' : !key ? 'Save your Sarvam key to get started.'
    : 'Ready. Start a WhatsApp Web call and use the switch on it.';
  el('activate').hidden = Boolean(token);
  el('save').hidden = el('revoke').hidden = !token;
  el('forget').hidden = !key;
  el('keyLabel').textContent = key ? 'Replace saved Sarvam key' : 'Sarvam API key';
  el('error').textContent = problem;
}

async function activate(invite) {
  const { token } = await request('activate', null, { invite });
  if (!token) throw Error();
  try {
    await save({ ...(await read()), token });
  } catch (error) {
    await request('device/revoke', token, {}).catch(() => {});
    throw error;
  }
}

async function revoke() {
  const { token } = await read();
  try {
    await request('device/revoke', token, {});
  } catch (error) {
    if (![401, 403].includes(error.status)) throw error;
  }
  await save({});
}

let busy = false;
async function act(work) {
  if (busy) return;
  busy = true;
  el('error').textContent = '';
  try {
    await work();
    await show();
  } catch (error) {
    await show(error instanceof AccessError && error.status < 500
      ? 'Access denied. Check your invitation or contact the operator.'
      : error.message === 'bad_key' ? 'Check the key format.' : 'Service unavailable. Check your connection and try again.');
  } finally {
    busy = false;
  }
}

function submit(form, field, work) {
  el(form).onsubmit = (event) => {
    event.preventDefault();
    const text = value(field).value.trim();
    value(field).value = '';
    void act(() => work(text));
  };
}
submit('activate', 'invite', activate);
submit('save', 'key', async (key) => {
  if (!/^[A-Za-z0-9._~-]{8,512}$/.test(key)) throw Error('bad_key'); // it goes into a WebSocket header
  await save({ ...(await read()), key });
});
el('forget').onclick = () => void act(async () => save({ token: (await read()).token }));
el('revoke').onclick = () => {
  if (confirm('Erase both credentials? You will need a new invitation.')) void act(revoke);
};
el('privacy').setAttribute('href', __CONTROL_ORIGIN__ + '/privacy');
void show();
