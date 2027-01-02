// Decides what happens on a call: when to connect to the translator on this computer,
// and which voice the customer hears. Keeps no audio. The call's lines are held in memory, for the subtitles
// and (the last 3) for reconnecting, until translation goes off. The messages are described in docs/EXTENSION.md.

// The translator on this computer, unless a hosted one was set up: chrome.storage.local `hosted` = { server, key }.
const SERVER = 'ws://127.0.0.1:8080/ws';
// A copy made for clients names their server in its manifest. It never uses a translator on this computer.
const HOSTED_SERVER = chrome.runtime.getManifest?.().hosted_server;
async function openSetup() {
  const url = chrome.runtime.getURL('setup.html');
  const [open] = (await chrome.runtime.getContexts?.({ contextTypes: ['TAB'], documentUrls: [url] })) ?? [];
  if (open) chrome.tabs.update(open.tabId, { active: true });
  else chrome.tabs.create({ url });
}
// The extension-only edition translates inside this worker, with the same messages as the server. See pilot/.
const LocalGateway = /** @type {any} */ (globalThis).TcGateway;
const notSetUp = () => Boolean(HOSTED_SERVER) && !hosted;
if (HOSTED_SERVER) {
  chrome.runtime.onInstalled?.addListener(({ reason }) => reason === 'install' && openSetup());
  chrome.action?.onClicked.addListener(openSetup); // the way back, for a new key
}
/** Why a hosted translator turns a connection away. */
const REFUSED = {
  bad_key: 'Check your access key',
  access_ended: 'Your access has ended',
  not_set_up: "Translation isn't set up yet",
  update: 'Update the extension',
  in_use: 'Your key is in use on another computer',
};
// The names shown to the owner are in popup.js. A test keeps both lists equal to src/languages.ts.
const CUSTOMER_LANGS = ['hi', 'ta', 'kn', 'ml', 'mr', 'bn', 'gu', 'pa', 'od'];
const OWNER_LANGS = ['en', 'te'];
const VOICES = ['female', 'male'];
const BACKUP_MODEL = 'gemini-live-1'; // the server moves on to 3.8 Live when Google refuses this one
const NO_CREDIT = 'Translation credit is used up. Tell whoever set this up';
const NO_KEY = "The translation key doesn't work. Tell whoever set this up";
const MOST_LINES = 200; // of one call, for the conversation panel

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const PING_EVERY = 2 * SECOND;
const SERVER_SILENT = 4 * SECOND;
const RETRY_DELAYS = [500, 1000, 2000];
// Without a translator that works for this long, the owner's own voice comes back. It works once a voice has come
// from it, or once the connection has held this long: a server that keeps crashing also accepts connections.
const PATIENCE = 4 * SECOND;
const CUSTOMER_UNHEARD = 15 * SECOND;
// The owner's microphone sends sound all the time, silence too: none at all means it stopped.
const OWNER_UNHEARD = 5 * SECOND;
const NOTE_SHOWN = 6 * SECOND;
const RECONNECT_WHEN_QUIET = 50 * MINUTE;
const LOUD = 0.4; // of the popup's bars: someone is speaking
const RECONNECT_ANYWAY = 55 * MINUTE;
const MAX_UNSENT = 100_000; // bytes, about 2 seconds of audio

const relays = new Map(); // port -> { kind, call, translate, state }; the last two are what it was last told
// Chosen in the popup and remembered. The customer's language is not here: it belongs to the call, and is remembered
// for its chat, as voice messages do.
const langs = { ownerLang: 'en', voice: 'female' };
let ownAsked = false; // the owner has said, or been shown, which language they speak
let captions = true; // subtitles, as chosen in the popup
let lines = []; // the call's lines, for the subtitles; never stored
let linesVersion = 0; // incremented whenever `lines` mutates so show() avoids O(N) stringify on unchanged transcripts
let unavailable = []; // customer languages the translator says it can't do
let tiers = false;
let computer = null; // how the translator says this computer is doing, where it translates itself
let noKey = []; // models it has no key for
let saved = null; // { id, on, serverId }: enough to pick the call up again if this worker is restarted
// Ids of calls that were being translated, in memory only. One waiting behind a second call comes back off.
let translated = [];

// One call at a time: { port, id, connected, on, context, failed, offline, ... }.
// `on` is what the owner wants. `offline` says why it isn't happening for now, and `raw` that WhatsApp got a microphone we
// can't switch. `failed` is why it was switched off for them. `downSince`: when the translator last stopped working.
let call = null;
// One WebSocket: { ws, ready, pair, open, ... }. `open` means the customer's voice may be sent.
let link = null;
let attempts = 0;
let retryTimer, patienceTimer, noteTimer, backTimer;
let hosted = null; // { server, key }
let badHosted = false; // a hosted server was set up, but not so that it can be used

// The access key is for this worker and the extension's own pages, not the scripts inside WhatsApp's page.
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });

/** Only an encrypted connection may carry the key, except to this computer. */
function setHosted(stored) {
  // A client's copy takes only the key from storage, so a new copy can move to a new address.
  const value = stored && HOSTED_SERVER ? { ...stored, server: HOSTED_SERVER } : stored;
  const ok = value && typeof value.key === 'string' && value.key
    && /^(wss:\/\/|ws:\/\/127\.0\.0\.1[:/])/.test(value.server ?? '');
  hosted = ok ? { server: value.server, key: value.key } : null;
  badHosted = Boolean(value) && !ok; // never fall back to a translator on this computer
}

let hostedChanged = false;
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !changes.hosted) return;
  hostedChanged = true;
  saved = null;
  chrome.storage.session.remove('call');
  setHosted(changes.hosted.newValue);
  if (call) {
    call.failed = '';
    call.on = false;
    call.serverId = undefined;
    call.context = [];
    call.input = undefined;
    call.cost = null;
    call.backup = false;
    tiers = false;
    noKey = [];
    unavailable = [];
    remember(call.id, false);
    save();
    update();
  }
});

const loaded = Promise.all([
  chrome.storage.local.get(['ownerLang', 'voice', 'captions', 'hosted']),
  chrome.storage.session.get('call'),
]).then(([local, session]) => {
  setLangs(local);
  ownAsked = OWNER_LANGS.includes(String(local.ownerLang));
  if (!hostedChanged) setHosted(local.hosted);
  captions = local.captions !== false;
  saved = hostedChanged ? null : session.call ?? null;
}, () => {});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'call') return;
  port.onMessage.addListener((m) => loaded.then(() => fromRelay(port, m)));
  port.onDisconnect.addListener(() => loaded.then(() => {
    const hadCall = port === call?.port;
    relays.delete(port);
    followCall();
    if (hadCall && !call) forget(); // the tab is gone, and its call with it
  }));
  loaded.then(() => {
    relays.set(port, { kind: 'tab', call: null });
    post(port, { type: 'hello' });
    show();
  });
});

/* ---------- from WhatsApp and the popup ---------- */

function fromRelay(port, m) {
  const relay = relays.get(port);
  if (!relay) return;
  const isCall = port === call?.port;
  switch (m.type) {
    case 'window':
      relay.kind = m.kind;
      followCall();
      break;
    case 'call':
      if (isCall && m.state === 'none') forget();
      relay.call = m;
      followCall();
      break;
    case 'audio':
      if (isCall) sendAudio(m);
      break;
    case 'level':
      if (isCall && m.value > LOUD) call.loudAt = Date.now();
      if (isCall) {
        const who = m.who === 'owner' || m.who === 'customer' ? m.who : undefined;
        for (const p of relays.keys()) post(p, { type: 'level', value: m.value, ...(who && { who }) });
      }
      break;
    case 'voice-end':
      // Only the active tab can acknowledge audio that this connection actually sent.
      if (isCall && link && link.playing.get(m.id) === m.to) {
        link.playing.delete(m.id);
        reconnectIfQuiet();
      }
      break;
    case 'voice-lost':
      if (isCall && call.on) {
        const text = 'Sound paused. A line may be lost';
        if (call.note !== text) toPage({ type: 'tick', kind: 'alert' });
        note(text);
      }
      break;
    case 'mic-quiet':
      if (isCall && call.micQuiet !== m.quiet) {
        call.micQuiet = m.quiet;
        show();
      }
      break;
    case 'debug':
      if (isCall && link?.ws) {
        send({ type: 'client.debug', stats: { ...m.stats, bg: {
          on: call.on, offline: call.offline, failed: call.failed, muted: call.muted, pair: link.pair, ready: link.ready,
          open: link.open, voices: link.voices.size, kind: relay.kind,
          audio: audioStats, ending: link.ending, buffered: link.ws.bufferedAmount,
        } } });
      }
      break;
    case 'set':
      {
        const mine = call && (isCall || relay.kind === 'popout');
        const changed = setLangs(m);
        if (changed) chrome.storage.local.set({ ...langs });
        const picked = mine && CUSTOMER_LANGS.includes(m.customerLang) ? m.customerLang : null;
        const relanguaged = Boolean(picked) && call.lang !== picked;
        if (picked) {
          call.lang = picked;
          rememberLang(call.peer, picked);
          if (!ownAsked) chrome.storage.local.set({ ...langs }); // shown beside the first choice, and left as it was
          ownAsked = true;
          save();
        }
        if (OWNER_LANGS.includes(m.ownerLang)) ownAsked = true;
        // The other translator is for this call only, so it is kept with the call.
        const switched = mine && typeof m.backup === 'boolean' && call.backup !== m.backup;
        if (switched) {
          call.backup = m.backup;
          save();
        }
        if ((changed || relanguaged || switched || picked) && call?.failed && !notSetUp()) {
          Object.assign(call, { failed: '', final: false, on: Boolean(call.lang) }); // choosing is trying again
        }
      }
      if (typeof m.captions === 'boolean') {
        // On a video call they start hidden, so as not to cover what is being shown, and the choice is that call's.
        if (call?.peer?.video) call.videoCaptions = m.captions;
        else {
          captions = m.captions;
          chrome.storage.local.set({ captions });
        }
      }
      if (call && typeof m.on === 'boolean' && (isCall || relay.kind === 'popout')) {
        // Nothing is translated until someone has said what the customer speaks.
        call.on = m.on && Boolean(call.lang);
        call.failed = '';
        call.final = false;
        call.back = false;
        if (!m.on) {
          call.context = [];
          remember(call.id, false);
        }
        save();
      } else if (!call && saved) {
        // Chosen while this worker was being restarted; the tab reports its call next.
        if (typeof m.on === 'boolean') saved.on = m.on;
        if (typeof m.backup === 'boolean') saved.backup = m.backup;
      }
      update();
      break;
  }
}

/** @param {{ ownerLang?: any, voice?: any }} chosen */
function setLangs({ ownerLang, voice }) {
  const before = Object.values(langs).join();
  if (OWNER_LANGS.includes(ownerLang)) langs.ownerLang = ownerLang;
  if (VOICES.includes(voice)) langs.voice = voice;
  return before !== Object.values(langs).join();
}

/**
 * Who translates now: Sarvam, or Gemini where the owner switched the backup on for this call. Where the program has
 * no Sarvam key, Gemini. Gemini doesn't do Odia.
 */
function model() {
  if (tiers) return call?.backup ? BACKUP_MODEL : "sarvam";
  if (noKey.includes('sarvam')) return BACKUP_MODEL;
  return call?.backup && !noKey.includes(BACKUP_MODEL) && call?.lang !== 'od' ? BACKUP_MODEL : 'sarvam';
}

function decodeBase64(b64) {
  if (typeof b64 !== 'string' || !b64) return null;
  if (typeof atob === 'function') {
    let bin;
    try {
      bin = atob(b64);
    } catch {
      return null;
    }
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = b64.replace(/=+$/, '');
  if (clean.length % 4 === 1) return null;
  const out = new Uint8Array((clean.length * 3) >> 2);
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = chars.indexOf(clean[i]);
    const b = chars.indexOf(clean[i + 1]);
    const c = i + 2 < clean.length ? chars.indexOf(clean[i + 2]) : 0;
    const d = i + 3 < clean.length ? chars.indexOf(clean[i + 3]) : 0;
    if (a < 0 || b < 0 || c < 0 || d < 0) return null;
    out[p++] = (a << 2) | (b >> 4);
    if (i + 2 < clean.length) out[p++] = ((b & 15) << 4) | (c >> 2);
    if (i + 3 < clean.length) out[p++] = ((c & 3) << 6) | d;
  }
  return out;
}

/** Encodes a 16 kHz PCM16 chunk as a compact binary WebSocket frame (12-byte header + raw PCM). */
function encodeAudioFrame(direction, seq, sampleRate, pcm) {
  const frame = new Uint8Array(12 + pcm.length);
  frame[0] = 0x54; // 'T'
  frame[1] = 0x43; // 'C'
  frame[2] = 1;
  frame[3] = direction === 'shopper' ? 1 : 0;
  const view = new DataView(frame.buffer);
  view.setUint32(4, seq >>> 0, true);
  view.setUint32(8, sampleRate >>> 0, true);
  frame.set(pcm, 12);
  return frame;
}

/** Picks the call to translate. A connected call wins over a ringing one, then the one we already have. */
function followCall() {
  const tabs = [...relays].filter(([, r]) => r.kind === 'tab' && r.call && r.call.state !== 'none');
  const rank = ([port, r]) => (r.call.state === 'connected' ? 2 : 0) + (port === call?.port ? 1 : 0);
  const [port, relay] = tabs.sort((a, b) => rank(b) - rank(a))[0] ?? [];

  // WhatsApp may report the id a little after the call starts.
  const sameCall = call && relay && ((call.id && relay.call.id && call.id === relay.call.id) || (call.port === port && (!call.id || !relay.call.id)));
  if (call && !sameCall) {
    hangUp();
    call = null;
  }
  if (relay) {
    const { id, state, muted, raw, stuck, peer } = relay.call;
    if (!call) {
      // A new call starts with translation off: the owner switches it on for a customer. Personal calls are never
      // sent anywhere unless the owner asks.
      const known = id && saved?.id === id ? saved : { on: false, serverId: undefined, backup: false };
      const lang = CUSTOMER_LANGS.includes(known.lang) ? known.lang : null;
      call = { port, id, connected: false, on: known.on && Boolean(lang), lang, backup: Boolean(known.backup), context: [],
        serverId: known.serverId, failed: '', offline: '', downSince: 0, unheard: false, ownerGone: false, note: '', misses: 0, customerAt: 0, ownerAt: 0, muted: true };
    }
    call.port = port;
    call.id = id ?? call.id;
    if (peer) meet(call, peer);
    call.connected = state === 'connected';
    if (call.muted && muted === false) call.ownerAt = Date.now();
    call.muted = muted !== false;
    if (!call.muted) call.waits = false;
    if (raw && !call.raw && call.on) toPage({ type: 'tick', kind: 'alert' });
    call.raw = Boolean(raw);
    // Also with translation off: their own voice goes the same way.
    if (stuck && !call.stuck) toPage({ type: 'tick', kind: 'alert' });
    call.stuck = Boolean(stuck);
    save();
    if (call.id && !call.seen) {
      call.seen = true;
      if (!call.on && translated.includes(call.id)) sayItIsOff();
    }
  }
  update();
}

/** Every call starts with translation off. On one that had it on, the owner may not notice, so they are told. */
function sayItIsOff() {
  call.back = true;
  toPage({ type: 'tick', kind: 'alert' });
  clearTimeout(backTimer);
  backTimer = setTimeout(() => {
    if (call) call.back = false;
    show();
  }, NOTE_SHOWN);
}

/** Who the call is with, as WhatsApp says. The language last chosen for their chat is theirs again. */
function meet(current, { id, name, group, video }) {
  // A name that is only a number says nothing beside the call, which shows it already.
  const called = typeof name === 'string' && !/^\+?[\d\s()-]+$/.test(name) ? name : '';
  // A group's members may each speak their own, so nothing is remembered for one.
  const key = !group && typeof id === 'string' && id ? id : '';
  const other = key !== (current.peer?.key ?? '');
  current.peer = { key, name: group ? '' : called, video: Boolean(video) };
  if (!other || !key) return;
  // Picked before WhatsApp had said who this is: it is theirs.
  if (current.lang) return void rememberLang(current.peer, current.lang);
  savingLang
    .then(async () => (await chatLangs())[await chatKey(key)])
    .then((lang) => {
      // What the owner has picked meanwhile stands.
      if (call !== current || current.lang || !CUSTOMER_LANGS.includes(lang)) return;
      current.lang = lang;
      save();
      update();
    }, () => {});
}

function rememberLang(peer, lang) {
  if (!peer?.key) return Promise.resolve(false);
  const written = savingLang.then(async () => chrome.storage.local.set({ noteLangs: { ...(await chatLangs()), [await chatKey(peer.key)]: lang } }));
  savingLang = written.then(() => {}, () => {}); // one failed write must not stop the later ones
  return written.then(() => true, () => false);
}

/** The customer, by name where WhatsApp gives one. */
const them = () => call?.peer?.name || 'the customer';
const Them = () => call?.peer?.name || 'The customer';

function remember(id, on) {
  if (!id || translated.includes(id) === on) return;
  translated = on ? [...translated, id].slice(-5) : translated.filter((other) => other !== id);
}

function save() {
  if (!call.id) return;
  if (call.on) remember(call.id, true);
  saved = { id: call.id, on: call.on, lang: call.lang, serverId: call.serverId, ...(call.backup && { backup: true }) };
  chrome.storage.session.set({ call: saved });
}

function forget() {
  saved = null;
  chrome.storage.session.remove('call');
}

/* ---------- what should be happening now ---------- */

function update() {
  if (!call?.on || call.raw) hangUp();
  else if (!link) connect();
  show();
  if (link?.ready && call.connected) startSession();
  show();
}

/** Tells every window what changed. */
function show() {
  const translating = Boolean(call?.on && !call.raw && !call.offline);
  const popout = [...relays.values()].some((r) => r.kind === 'popout');
  // Until a tab has answered `hello` we don't know its call. Saying "off" would let the owner's own voice
  // through, and hide the popup, each time Chrome restarts this worker during a call.
  const known = [...relays.values()].some((r) => r.kind === 'tab' && r.call);
  for (const [port, relay] of relays) {
    if (relay.kind === 'tab' ? !relay.call : !known) continue;
    const mine = Boolean(call) && (relay.kind === 'popout' || port === call.port);
    if (relay.kind === 'tab' && relay.translate !== (mine && translating)) {
      relay.translate = mine && translating;
      post(port, { type: 'translate', on: relay.translate });
    }
    const meta = {
      type: 'state',
      call: mine,
      on: mine ? call.on : false,
      status: !mine || !translating ? 'off' : link?.pair ? 'live' : 'connecting',
      problem: !mine ? null : call.on || call.failed || call.stuck ? problem() : call.back ? 'Translation is off. Tap Translate' : null,
      ...langs,
      customerLang: (mine && call.lang) || null,
      askOwn: !ownAsked,
      person: (mine && call.peer?.name) || '',
      known: Boolean(mine && call.peer?.key),
      video: Boolean(mine && call.peer?.video),
      ringing: Boolean(mine && !call.connected),
      final: Boolean(mine && call.final),
      model: model(),
      backup: mine ? call.backup : false,
      unavailable,
      noKey,
      tiers,
      computer: mine && call.on ? computer : null,
      popout,
      captions: subtitled(),
      cost: (mine && call.cost) || null,
    };
    const showLines = mine && call.on && subtitled();
    const key = `${JSON.stringify(meta)}#${showLines ? linesVersion : 0}`;
    if (relay.state !== key) {
      relay.state = key;
      post(port, { ...meta, lines: showLines ? lines : [] });
    }
  }
}

const subtitled = () => (call?.peer?.video ? Boolean(call.videoCaptions) : captions);

function problem() {
  return (call.stuck && 'Your mic stopped. End the call and call again')
    || call.failed
    || (call.raw && "Can't use this microphone")
    || (call.offline && `${call.offline}. ${Them()} hears your own voice. Trying again`)
    || (call.muted && call.waits && `Unmute. ${Them()} has not heard your last words`)
    || (call.muted && 'Your microphone is muted or unavailable')
    || (call.ownerGone && "Can't hear your microphone")
    || call.note // for a few seconds, so ahead of what may stay for the whole call
    || (call.unheard && `Can't hear ${them()}`)
    || (call.micQuiet && "Can't hear your microphone")
    || (computer?.slow && 'This computer is busy. Translation is slow')
    || null;
}

/** A problem with one line. It goes away by itself. */
function note(text) {
  call.note = text;
  clearTimeout(noteTimer);
  if (text) {
    noteTimer = setTimeout(() => {
      if (call) call.note = '';
      show();
    }, NOTE_SHOWN);
  }
  show();
}

/** Switches off and says why. The owner can switch on again, unless that can't help (`final`). */
function fail(text, final = false) {
  call.failed = text;
  call.final = final;
  call.on = false;
  save();
  toPage({ type: 'tick', kind: 'alert' });
  update();
}

function post(port, m) {
  try {
    port.postMessage(m);
  } catch {
    // The window has just closed
  }
}

function toPage(m) {
  if (call) post(call.port, m);
}

/* ---------- the connection to the translator ---------- */

function connect() {
  if (retryTimer) return;
  losePatience();
  if (badHosted) return fail('Check the server address');
  if (notSetUp()) {
    openSetup(); // the owner has just switched translation on
    return fail('Finish setting up translation');
  }

  const ws = LocalGateway ? new LocalGateway() : new WebSocket(hosted?.server ?? SERVER);
  const l = { ws, ready: false, pair: null, open: false, ending: false, seq: 0, heardAt: Date.now(), voices: new Map(), playing: new Map(),
    due: false, drops: { shopper: [], stylist: [] }, local: false, started: false, quiet: false, busy: false, intervals: [], timeouts: [] };
  link = l;
  ws.onmessage = (e) => {
    if (link !== l) return;
    l.heardAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    if (msg && typeof msg === 'object') fromServer(msg);
  };
  if (hosted) {
    const { key } = hosted;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', key, version: chrome.runtime.getManifest().version }));
  }
  ws.onerror = () => {}; // onclose follows
  ws.onclose = () => lost(l);
  l.intervals.push(
    // The pings also keep Chrome from stopping this worker during a call.
    setInterval(() => {
      if (Date.now() - l.heardAt > SERVER_SILENT) lost(l);
      else {
        send({ type: 'ping' });
        if (l.local) send({ type: 'computer.status' });
        checkHeard();
        reconnectIfQuiet();
      }
    }, PING_EVERY),
  );
  l.timeouts.push(
    setTimeout(() => {
      l.due = true;
      reconnectIfQuiet();
    }, RECONNECT_WHEN_QUIET),
    setTimeout(() => reconnect(), RECONNECT_ANYWAY),
  );
}

/** Forgets the connection and lets the page finish what it already has. */
function dropLink() {
  const l = link;
  link = null;
  l.intervals.forEach(clearInterval);
  l.timeouts.forEach(clearTimeout);
  l.ws.close();
  closeVoices(l);
}

function lost(l) {
  if (link !== l) return;
  // A line someone was saying, or that was on its way, goes with the connection. The new one can't get it back.
  const cut = l.pair && call.connected && (l.busy || l.voices.size > 0 || Date.now() - call.loudAt < 2 * SECOND);
  dropLink();
  call.downSince ||= l.heardAt;
  if (cut) {
    toPage({ type: 'tick', kind: 'alert' });
    note('Connection dropped. A line may be lost');
  }
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    update();
  }, RETRY_DELAYS[Math.min(attempts++, RETRY_DELAYS.length - 1)]);
  losePatience();
  show();
}

function losePatience() {
  call.downSince ||= Date.now();
  clearTimeout(patienceTimer);
  const left = call.downSince + PATIENCE - Date.now();
  if (left > 0) {
    patienceTimer = setTimeout(() => {
      if (!link?.ready) noTranslator(); // else it works soon, or is lost again
    }, left);
  } else if (!link?.ready) noTranslator();
}

function noTranslator() {
  giveOwnVoiceBack(hosted || LocalGateway ? "Can't reach the translator" : "Translator isn't running");
}

/** Keeps trying: translation comes back by itself unless the owner switches it off. */
function giveOwnVoiceBack(why) {
  if (call.offline) return;
  call.offline = why;
  toPage({ type: 'tick', kind: 'alert' });
  show();
}

function works() {
  attempts = 0;
  call.downSince = 0;
  if (call.offline) resume();
}

/** The sound is there because the owner may be talking, and their own voice stops here. */
function resume() {
  call.offline = '';
  call.ownerAt = Date.now(); // nothing was sent while their own voice was back
  toPage({ type: 'tick', kind: 'alert' });
  show();
}

/** Off, failed or over: nothing more is sent and nothing more is played. */
function hangUp() {
  if (lines.length) {
    lines = [];
    linesVersion++;
  }
  computer = null;
  clearTimeout(retryTimer);
  clearTimeout(patienceTimer);
  clearTimeout(noteTimer);
  retryTimer = patienceTimer = undefined;
  attempts = 0;
  if (!call) return;
  if (link) {
    if (link.pair) send({ type: 'call.end' });
    dropLink();
    toPage({ type: 'stop' });
  }
  call.offline = '';
  call.downSince = 0;
  call.unheard = false;
  call.ownerGone = false;
  call.waits = false;
  call.note = '';
  call.misses = 0;
}

function reconnectIfQuiet() {
  if (link?.due && link.voices.size === 0 && link.playing.size === 0 && (!link.pair || link.quiet) && !(Date.now() - call.loudAt < 2 * SECOND)) reconnect();
}

function reconnect() {
  if (link.pair) send({ type: 'call.end' });
  dropLink();
  update();
}

function send(m) {
  if (link?.ws.readyState === 1) link.ws.send(JSON.stringify(m));
}

/* ---------- one translation session: a pair of languages on one connection ---------- */

function startSession() {
  const { pair } = link;
  const shown = subtitled();
  if (pair && pair.captions !== shown) {
    pair.captions = shown;
    send({ type: 'call.captions', on: shown });
  }
  const { ownerLang, voice } = langs;
  const customerLang = call.lang;
  if (!customerLang) return;
  const chosen = model();
  if (pair?.customerLang === customerLang) {
    if (pair.ownerLang === ownerLang && pair.voice === voice && pair.model === chosen) return;
  }
  if (pair) {
    send({ type: 'call.end' });
    link.ending = true; // what is still on its way belongs to the old languages
    if (pair.customerLang === customerLang) closeVoices(link);
    else toPage({ type: 'stop' });
    link.voices.clear();
    link.playing.clear();
  }
  link.pair = { customerLang, ownerLang, voice, model: chosen, captions: shown };
  link.open = false;
  link.started = false;
  link.quiet = false;
  call.customerAt = call.ownerAt = Date.now();
  // Sequence numbers survive a socket reconnect. A worker restart creates a fresh
  // input stream because the worker never persists or replays microphone data.
  if (hosted) call.input ??= { id: crypto.randomUUID(), seq: 0 };
  send({
    type: 'call.start',
    ...(call.input && { audioStreamId: call.input.id }),
    pair: { shopper: customerLang, stylist: ownerLang },
    stylistGender: voice,
    model: chosen,
    captions: shown,
    context: call.context,
    ...(call.serverId && { parentCallId: call.serverId }),
  });
  // No spoken greeting (Hemanth, 24 Dec): both sides are translated from the start.
  link.open = true;
  send({ type: 'call.greeting_done' });
}

function sendAudio({ from, pcm }) {
  if (!call?.on || !call.connected || (from !== 'owner' && from !== 'customer') || (from === 'owner' && call.muted !== false)) return;
  if (from === 'customer') {
    call.customerAt = Date.now();
    if (call.unheard) {
      call.unheard = false;
      show();
    }
  } else {
    call.ownerAt = Date.now();
    if (call.ownerGone) {
      call.ownerGone = false;
      show();
    }
  }
  const allowed = from === 'customer' ? link?.open : link?.pair;
  const side = from === 'customer' ? 'customer' : 'owner';
  if (!allowed || link.ws.bufferedAmount > MAX_UNSENT) {
    audioStats.held[side]++;
    return;
  }
  const pcmBytes = decodeBase64(pcm);
  if (!pcmBytes || pcmBytes.length === 0 || pcmBytes.length % 2 !== 0) return;
  const direction = from === 'customer' ? 'shopper' : 'stylist';
  const seq = call.input ? ++call.input.seq : ++link.seq;
  audioStats.sent[side]++;
  if (link.ws.readyState === 1) {
    link.ws.send(encodeAudioFrame(direction, seq, 16000, pcmBytes));
  }
}

const audioStats = { sent: { owner: 0, customer: 0 }, held: { owner: 0, customer: 0 } };

function checkHeard() {
  if (!link.pair || !call.connected) return;
  const unheard = !call.unheard && Date.now() - call.customerAt >= CUSTOMER_UNHEARD;
  const ownerGone = !call.ownerGone && !call.muted && !call.offline && Date.now() - call.ownerAt >= OWNER_UNHEARD;
  if (!unheard && !ownerGone) return;
  call.unheard ||= unheard;
  call.ownerGone ||= ownerGone;
  toPage({ type: 'tick', kind: 'alert' });
  show();
}

/** Ends voices whose remaining audio will never come, so the page doesn't wait for it. */
function closeVoices(l, only) {
  for (const [id, to] of l.voices) {
    if (only && to !== only) continue;
    toPage({ type: 'voice', to, id, pcm: '', sampleRate: 24000, last: true });
    l.voices.delete(id);
  }
}

/* ---------- from the translator. There, "stylist" is the owner and "shopper" the customer. ---------- */

function fromServer(m) {
  if (m.type === 'auth.refused') {
    // Trying again with the same key would get the same answer.
    if (LocalGateway && m.reason === 'not_set_up') openSetup();
    fail(REFUSED[m.reason] ?? "Translation isn't working");
    return;
  }
  if (link.ending) {
    if (m.type === 'call.summary') link.ending = false;
    return;
  }
  switch (m.type) {
    case 'session.ready':
      link.ready = true;
      unavailable = m.unavailable ?? [];
      tiers = m.tiers === true;
      noKey = m.noKey ?? [];
      link.local = m.local === true;
      if (link.local) send({ type: 'computer.status' });
      else computer = null;
      link.timeouts.push(setTimeout(works, PATIENCE));
      update();
      break;
    case 'state':
      if (m.callId) link.started = true;
      if (m.callId && m.callId !== call.serverId) {
        call.serverId = m.callId;
        save();
      }
      link.quiet = m.status === 'listening' || m.status === 'your_turn';
      link.busy = ['shopper_speaking', 'translating', 'speaking_to_shopper', 'speaking_to_stylist'].includes(m.status);
      reconnectIfQuiet();
      break;
    case 'computer.status': {
      const { type, ...report } = m;
      computer = report;
      show();
      break;
    }
    case 'tts.audio':
      playVoice(m);
      break;
    case 'turn.final':
      addLine(m);
      if (m.flags.includes('loop_dropped')) {
        if (!call.note) note('Skipped an echo');
      } else {
        call.context = [...call.context, { role: m.direction, lang: m.srcLang, text: m.sourceText.slice(0, 1000) }].slice(-3);
      }
      show();
      break;
    case 'cost':
      call.cost = { inr: m.inr, usd: m.usd };
      show();
      break;
    case 'turn.back':
      lines = lines.map((line) => (line.id === m.turnId ? { ...line, back: m.text } : line));
      linesVersion++;
      show();
      break;
    case 'tick':
      // "your_turn" has no sound of its own in WhatsApp.
      if (m.kind !== 'your_turn') toPage({ type: 'tick', kind: m.kind });
      break;
    case 'notice':
      noticed(m);
      break;
  }
}

/** One line of the subtitles: who spoke, what was heard, what was said for it, and what went wrong. */
function addLine({ turnId, direction, sourceText, translatedText, flags }) {
  if (flags.includes('loop_dropped')) return; // the app hearing itself: nobody spoke
  const has = (flag) => flags.includes(flag);
  const problem = has('failed') ? 'failed' : '';
  const who = direction === 'shopper' ? 'customer' : 'owner';
  const line = { id: turnId, who, heard: sourceText, said: translatedText, problem };
  lines = [...lines.filter((other) => other.id !== turnId), line].slice(-MOST_LINES);
  linesVersion++;
}

function playVoice(m) {
  const to = m.direction === 'shopper' ? 'customer' : 'owner'; // who should hear it
  const voice = { type: 'voice', to, id: m.turnId, pcm: m.pcmBase64, sampleRate: m.sampleRate, last: m.isFinal };
  if (to === 'customer') {
    call.misses = 0;
    if (call.muted && !call.waits) {
      call.waits = true; // the page plays it once they unmute
      show();
    }
  }
  call.downSince = 0;
  if (m.isFinal) {
    link.voices.delete(m.turnId);
    // The final chunk may still be queued behind an earlier line or a muted mic.
    link.playing.set(m.turnId, to);
    if (link.playing.size > 64) link.playing.delete(link.playing.keys().next().value);
  }
  else link.voices.set(m.turnId, to);
  toPage(voice);
}

function noticed({ code, direction, message, turnIds = [] }) {
  switch (code) {
    case 'language_unavailable':
      fail('Language not available');
      break;
    case 'call_limit':
      fail('Call spending limit reached');
      break;
    case 'call_busy':
      fail('Another call is active');
      break;
    case 'engine_failed':
      fail("Translation isn't working");
      break;
    case 'no_key':
      fail(NO_KEY, true);
      break;
    case 'no_credit':
      fail(NO_CREDIT, true);
      break;
    case 'bad_key':
      fail(NO_KEY, true);
      break;
    case 'live_unavailable':
      note('Backup failed. Using the usual translator');
      break;
    case 'not_heard':
      note("Didn't catch that. Say it again");
      break;
    case 'invalid_message':
      // It refused even the start: the program and the extension are from different versions.
      if (link.pair && !link.started) fail('Update the translator');
      break;
    case 'translation_failed':
      if (direction === 'shopper') note(`Missed that. Ask ${them()} again`);
      else missed();
      break;
    case 'voice_failed': {
      const to = direction === 'shopper' ? 'customer' : 'owner';
      closeVoices(link, to);
      lines = lines.map((line) => (turnIds.includes(line.id) ? { ...line, problem: 'voice' } : line));
      linesVersion++;
      show();
      if (to === 'owner') note(`Missed that. Ask ${them()} again`);
      else missed();
      break;
    }
    case 'stt_reconnecting': {
      // One drop heals by itself. Several in a row mean the speech service is down.
      const drops = link.drops[direction].filter((at) => Date.now() - at < 10 * SECOND);
      link.drops[direction] = [...drops, Date.now()];
      if (drops.length >= 3) fail("Speech service isn't working");
      else if (drops.length) note('Reconnecting');
      break;
    }
    case 'stt_error':
      // Fatal STT failures must restore the owner's own voice instead of leaving a silent call.
      if (message === 'slow_upload') note('Your internet is slow');
      else if (message === 'invalid_subscription_key') fail(NO_KEY, true);
      else if (/quota|credit/.test(message)) fail(NO_CREDIT, true);
      else if ((message.startsWith('ws_closed_') || /^Local recognition/i.test(message)) && !call.failed) {
        fail("Speech service isn't working");
      }
      break;
  }
}

/** A line of the owner's that the customer didn't hear. Three in a row and translation is no use. */
function missed() {
  if (call.failed) return; // already off, and the reason shown says more
  call.misses += 1;
  if (call.misses >= 3) fail("Translation isn't working");
  else note('Not translated. Say it another way');
}

/* ---------- voice messages ---------- */

// notes.js asks for one translation at a time. Only who does the work and each chat's language (by a fingerprint of the
// chat's id) are remembered.
/** Sarvam; this computer with Sarvam translating; this computer alone. */
const NOTE_ENGINES = ['sarvam', 'computer', 'offline'];
/** @param {unknown} id */
async function chatKey(id) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(id)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
let savingLang = Promise.resolve(); // one write at a time, so that none is lost
/** @returns {Promise<Record<string, string>>} */
const chatLangs = async () => /** @type {any} */ ((await chrome.storage.local.get('noteLangs')).noteLangs ?? {});
const NOTE_URL = SERVER.replace('ws://', 'http://').replace('/ws', '/note');

chrome.runtime.onMessage?.addListener((m, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !['note', 'note.choices', 'note.lang', 'note.engine'].includes(m?.type)) return false;
  if (m.type === 'note.lang') {
    if (!m.chat || !CUSTOMER_LANGS.includes(m.lang)) return false;
    rememberLang({ key: m.chat }, m.lang).then((ok) => reply({ ok }));
    return true;
  }
  if (m.type === 'note.engine') {
    if (NOTE_ENGINES.includes(m.engine)) chrome.storage.local.set({ noteEngine: m.engine });
    return false;
  }
  loaded.then(async () => {
    // The customer's language is the chat's own, never the one last used on a call.
    const { ownerLang, voice } = langs;
    // Never on this computer for a copy that is hosted, or waits to be set up as one.
    const elsewhere = Boolean(hosted || badHosted || notSetUp());
    const { noteEngine } = await chrome.storage.local.get('noteEngine');
    const stored = NOTE_ENGINES.includes(String(noteEngine)) ? String(noteEngine) : 'sarvam';
    // What the card or sheet shows is what is done, even if another tab has changed the choice since.
    const engine = NOTE_ENGINES.includes(m.note?.engine) ? m.note.engine : stored;
    if (m.type === 'note.choices') {
      await savingLang; // a language just picked
      const lang = m.chat ? (await chatLangs())[await chatKey(m.chat)] : undefined;
      return reply({ lang, ownerLang, voice, engine: stored, hosted: elsewhere });
    }
    // A hosted translator takes calls only.
    if (elsewhere) return reply({ ok: false, code: 'hosted' });
    // A long message takes longer than Chrome waits before it stops an idle worker.
    const awake = setInterval(() => chrome.runtime.getPlatformInfo?.(), 20 * SECOND);
    try {
      const res = await fetch(NOTE_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...m.note, engine }) });
      reply(await res.json());
    } catch {
      reply({ ok: false, code: 'not_running' });
    } finally {
      clearInterval(awake);
    }
  });
  return true; // the reply comes later
});
