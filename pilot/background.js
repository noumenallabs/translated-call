import { createEngine } from './engine/index.js';
import { read, save } from './vault.js';
import { request, AccessError } from './access.js';
import { languages } from './config.js';

// A port belongs to exactly one top-level WhatsApp document. Only the
// extension action can authorize a specific observed call, once.
const documents = new Map();
let current;
let problem = '';
let usage;
let updating = false;
const now = () => Date.now();
const fresh = doc => doc && doc.call?.state === 'connected' && !!doc.call.id && !doc.call.raw && !doc.call.muted &&
  now() >= doc.seen && now() - doc.seen < 7000;
const post = (doc, msg) => {
  try { doc.port.postMessage(msg); } catch { /* tab gone */ }
};
const badge = text => chrome.action.setBadgeText({ text });
function stop(reason = '') {
  const session = current;
  if (!session) return;
  current = undefined;
  problem = reason;
  clearInterval(session.timer);
  post(session.doc, { type: 'stop' });
  badge(reason ? '!' : '');
  try { session.engine?.close(); } finally {
    if (session.lease) release(session);
  }
}
function release(session) {
  request('calls/release', session.token, session.lease).catch(() => {}); // otherwise expires
}
function valid(session) {
  if (session !== current) return false;
  if (!fresh(session.doc) || session.id !== session.doc.call.id || now() >= session.expires) {
    stop('Call or access expired. Check your connection and start again.');
    return false;
  }
  return true;
}
async function renew(session) {
  const sent = now();
  session.renewAt = sent + 30000;
  try {
    const reply = await request('calls/renew', session.token, session.lease);
    if (!valid(session)) return;
    if (reply.generation !== session.lease.generation || reply.ttl !== 90) throw new Error();
    session.expires = sent + 89000;
  } catch {
    if (session === current) stop('Could not renew access. Translation stopped.');
  }
}
function accessMessage(error) {
  if (error instanceof AccessError) {
    if (error.status === 409) return 'Shop already in use. Stop the other call or wait 90 seconds.';
    if ([400, 401, 403, 404, 410].includes(error.status)) return 'Access denied. Check your invite or contact the operator.';
    if (error.status === 426) return 'Update the extension before calling.';
  }
  return 'Service unavailable. Check your connection and try again.';
}
async function start(message) {
  const doc = [...documents.values()].find(d => d.handle === message.handle);
  if (current || updating || [...documents.values()].filter(fresh).length !== 1 || !fresh(doc) || !message.consent || !languages[message.local] ||
      !languages[message.remote] || message.local === message.remote) return;
  const session = { doc, id: doc.call.id, expires: Infinity, renewAt: Infinity, budget: {in: 0, out: 0} };
  current = session;
  usage = undefined;
  problem = '';
  session.timer = setInterval(() => {
    if (valid(session) && now() >= session.renewAt) void renew(session);
  }, 500);
  try {
    const { key, token } = await read();
    if (!valid(session)) return;
    if (!key || !token) return stop('Activate and save a Sarvam key first.');
    session.token = token;
    const callId = crypto.randomUUID(); // never forward a WhatsApp identifier
    const sent = now();
    const reply = await request('calls/acquire', token, { callId });
    if (!Number.isSafeInteger(reply.generation) || !Number.isInteger(reply.ttl) || reply.ttl < 1 || reply.ttl > 90) throw new Error();
    session.lease = { callId, generation: reply.generation };
    if (current !== session) return release(session);
    session.expires = sent + reply.ttl * 1000 - 1000;
    if (!valid(session)) return;
    session.renewAt = sent + 30000;
    const engine = createEngine({
      key, local: message.local, remote: message.remote,
      emit(direction, pcm) {
        if (valid(session) && !(direction === 'out' && doc.call.muted))
          post(doc, { type: 'audio', direction, pcm, sampleRate: 16000 });
      },
      interrupt(direction) {
        if (valid(session)) post(doc, { type: 'interrupt', direction });
      },
      usage(snapshot) { if (session === current) usage = snapshot; },
      fail(code) { if (session === current) stop(providerMessage(code)); },
    });
    if (!valid(session)) return engine.close();
    session.engine = engine;
    engine.mute(doc.call.muted);
    post(doc, { type: 'activate', enabled: true, id: session.id });
    badge('ON');
  } catch (error) {
    if (current === session) stop(accessMessage(error));
  }
}

function providerMessage(code) {
  if (code === 'quota_exhausted') return 'Check your balance and top up at Sarvam.';
  if (code === 'authentication_failed') return 'Check your Sarvam key and account access.';
  if (code === 'provider_unavailable') return 'Sarvam is busy. Try again later.';
  return 'Speech service stopped. Check your key, balance and network.';
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'pilot' || port.sender?.frameId !== 0 ||
      !port.sender.url?.startsWith('https://web.whatsapp.com/')) return port.disconnect();
  const doc = { port };
  documents.set(port, doc);
  port.onDisconnect.addListener(() => {
    documents.delete(port);
    if (current?.doc === doc) stop();
  });
  port.onMessage.addListener(msg => {
    if (msg.type === 'stop' && current?.doc === doc) stop('Audio interrupted. Check the call and start again.');
    if (msg.type === 'call') {
      if (!fresh(doc) || msg.id !== doc.call.id) {
        if (current?.doc === doc) stop();
        doc.handle = crypto.randomUUID();
      }
      const previous = doc.call;
      doc.call = msg;
      doc.seen = now();
      if (current?.doc === doc) {
        if (!fresh(doc)) stop(msg.muted ? 'Muted. Start again after unmuting.' : '');
        else if (previous?.muted !== msg.muted) current.engine?.mute(msg.muted);
      }
    } else if (msg.type === 'audio' && current?.doc === doc && current.engine && valid(current)) {
      if (msg.direction === 'out' && doc.call.muted) return;
      // The page can forge events. Permit at most two seconds of burst
      // above the real-time 40 ms frame rate, separately for each speaker.
      const t = performance.now();
      const next = Math.max(t, current.budget[msg.direction]) + 40;
      if (next > t + 2000 || msg.pcm.length > 1800) return stop('Unexpected audio rate.');
      current.budget[msg.direction] = next;
      current.engine.audio(msg.direction, msg.pcm);
    }
  });
});

async function command(message) {
  if (message.type === 'stop') stop();
  if (message.type === 'start') void start(message);
  if (['activate', 'save', 'delete', 'revoke'].includes(message.type)) {
    if (updating || current) return { error: 'Stop translation before changing settings.' };
    updating = true;
    try {
      const values = await read();
      if (message.type === 'activate') {
        if (values.token) return { error: 'Remove your current activation first.' };
        const { token } = await request('activate', null, { invite: message.invite }).catch(error => {
          if (error.status === 409) throw new AccessError(400);
          throw error;
        });
        if (!token) throw new Error();
        try { await save({ ...values, token }); }
        catch (error) {
          await request('device/revoke', token, {}).catch(() => {});
          throw error;
        }
      } else if (message.type === 'revoke') {
        try { await request('device/revoke', values.token, {}); }
        catch (e) { if (![401, 403].includes(e.status)) throw e; }
        await save({});
      } else if (message.type === 'delete') {
        await save({ token: values.token });
      } else {
        if (!/^[A-Za-z0-9._~-]{8,512}$/.test(message.key)) return { error: 'Check the key format.' };
        await save({ ...values, key: message.key });
      }
      problem = '';
    } finally { updating = false; }
  }
  const values = await read();
  const calls = [...documents.values()].filter(fresh);
  return { activated: !!values.token, saved: !!values.key, active: !!current, pending: !!current && !current.engine,
    handle: calls.length === 1 ? calls[0].handle : null, multiple: calls.length > 1, problem, usage };
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('popup.html') || sender.id !== chrome.runtime.id) return false;
  command(message).then(respond, e => respond({ error: accessMessage(e) }));
  return true;
});
