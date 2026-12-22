// Decides what happens on a call: when to connect to the translator on this computer, when to greet,
// and which voice the customer hears. Keeps no words and no audio, except the last 3 lines of the
// call in memory for reconnecting. The messages are described in docs/EXTENSION.md.

const SERVER = 'ws://127.0.0.1:8080/ws';
// The names shown to the owner are in popup.js. A test keeps both lists equal to src/languages.ts.
const CUSTOMER_LANGS = ['hi', 'ta', 'kn', 'ml', 'mr', 'bn', 'gu', 'pa', 'od'];
const OWNER_LANGS = ['en', 'te'];

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const PING_EVERY = 2 * SECOND;
const SERVER_SILENT = 8 * SECOND;
const RETRY_DELAYS = [500, 1000, 2000];
const PATIENCE = 4 * SECOND; // without a server for this long, the owner's own voice comes back
const GREETING_STALL = 10 * SECOND;
const CUSTOMER_UNHEARD = 15 * SECOND;
const NOTE_SHOWN = 6 * SECOND;
const RECONNECT_WHEN_QUIET = 50 * MINUTE;
const RECONNECT_ANYWAY = 55 * MINUTE;
const MAX_UNSENT = 100_000; // bytes, about 2 seconds of audio

const relays = new Map(); // port -> { kind, call, translate, state }; the last two are what it was last told
const langs = { customerLang: 'hi', ownerLang: 'en' };
let saved = null; // { id, on, greeted }: enough to pick the call up again if this worker is restarted

// One call at a time: { port, id, connected, on, greeted, greeting, context, failed, offline, ... }.
// `on` is what the owner wants. `failed` and `offline` say why it isn't happening.
let call = null;
// One WebSocket: { ws, ready, pair, open, ... }. `open` means the customer's voice may be sent.
let link = null;
let attempts = 0;
let retryTimer, patienceTimer, noteTimer, greetingTimer;

const loaded = Promise.all([
  chrome.storage.local.get(['customerLang', 'ownerLang']),
  chrome.storage.session.get('call'),
]).then(([local, session]) => {
  setLangs(local);
  saved = session.call ?? null;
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
      if (isCall) for (const p of relays.keys()) post(p, { type: 'level', value: m.value });
      break;
    case 'voice-end':
      if (isCall) voiceEnded(m);
      break;
    case 'set':
      if (setLangs(m)) {
        chrome.storage.local.set({ ...langs });
        if (call) call.failed = '';
      }
      if (call && typeof m.on === 'boolean' && (isCall || relay.kind === 'popout')) {
        call.on = m.on;
        call.failed = '';
        if (!m.on) call.context = [];
        save();
      } else if (!call && saved && typeof m.on === 'boolean') {
        saved.on = m.on; // chosen while this worker was being restarted; the tab reports its call next
      }
      update();
      break;
  }
}

function setLangs({ customerLang, ownerLang }) {
  const before = langs.customerLang + langs.ownerLang;
  if (CUSTOMER_LANGS.includes(customerLang)) langs.customerLang = customerLang;
  if (OWNER_LANGS.includes(ownerLang)) langs.ownerLang = ownerLang;
  return before !== langs.customerLang + langs.ownerLang;
}

/** Picks the call to translate. A connected call wins over a ringing one, then the one we already have. */
function followCall() {
  const tabs = [...relays].filter(([, r]) => r.kind === 'tab' && r.call && r.call.state !== 'none');
  const rank = ([port, r]) => (r.call.state === 'connected' ? 2 : 0) + (port === call?.port ? 1 : 0);
  const [port, relay] = tabs.sort((a, b) => rank(b) - rank(a))[0] ?? [];

  // WhatsApp may report the id a little after the call starts.
  const sameCall = call && relay && (call.id === relay.call.id || (call.port === port && (!call.id || !relay.call.id)));
  if (call && !sameCall) {
    hangUp();
    call = null;
  }
  if (relay) {
    const { id, state, muted } = relay.call;
    if (!call) {
      const known = id && saved?.id === id ? saved : { on: true, greeted: [] };
      call = { port, id, connected: false, on: known.on, greeted: [...known.greeted], greeting: null, context: [],
        failed: '', offline: false, unheard: false, note: '', misses: 0, customerAt: 0 };
    }
    call.port = port;
    call.id = id ?? call.id;
    call.connected = state === 'connected';
    if (call.muted && !muted && call.greeting?.last) waitForGreeting(GREETING_STALL + call.greeting.ms);
    call.muted = muted;
    save();
  }
  update();
}

function save() {
  if (!call.id) return;
  saved = { id: call.id, on: call.on, greeted: call.greeted };
  chrome.storage.session.set({ call: saved });
}

function forget() {
  saved = null;
  chrome.storage.session.remove('call');
}

/* ---------- what should be happening now ---------- */

function update() {
  if (!call?.on || call.failed) hangUp();
  else if (!link) connect();
  show();
  if (link?.ready && call.connected) startSession();
  show();
}

/** Tells every window what changed. */
function show() {
  const translating = Boolean(call?.on && !call.failed && !call.offline);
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
    const state = {
      type: 'state',
      call: mine,
      on: mine ? call.on : true,
      status: !mine || !translating ? 'off' : link?.pair ? 'live' : 'connecting',
      problem: mine && call.on ? problem() : null,
      ...langs,
      popout,
    };
    const key = JSON.stringify(state);
    if (relay.state !== key) {
      relay.state = key;
      post(port, state);
    }
  }
}

function problem() {
  return call.failed
    || (call.offline && "Translator isn't running")
    || (call.unheard && "Can't hear the customer")
    || call.note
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

/** Gives the owner's own voice back until they change the switch or a language. */
function fail(text) {
  call.failed = text;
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
  if (!call.offline && !patienceTimer) patienceTimer = setTimeout(giveOwnVoiceBack, PATIENCE);

  const ws = new WebSocket(SERVER);
  const l = { ws, ready: false, pair: null, open: false, ending: false, seq: 0, heardAt: Date.now(), voices: new Map(),
    due: false, drops: { shopper: [], stylist: [] } };
  link = l;
  ws.onmessage = (e) => {
    if (link !== l) return;
    l.heardAt = Date.now();
    fromServer(JSON.parse(e.data));
  };
  ws.onerror = () => {}; // onclose follows
  ws.onclose = () => lost(l);
  l.timers = [
    // The pings also keep Chrome from stopping this worker during a call.
    setInterval(() => {
      if (Date.now() - l.heardAt > SERVER_SILENT) lost(l);
      else {
        send({ type: 'ping' });
        checkCustomerHeard();
      }
    }, PING_EVERY),
    setTimeout(() => {
      l.due = true;
      reconnectIfQuiet();
    }, RECONNECT_WHEN_QUIET),
    setTimeout(() => reconnect(), RECONNECT_ANYWAY),
  ];
}

/** Forgets the connection and lets the page finish what it already has. */
function dropLink() {
  const l = link;
  link = null;
  l.timers.forEach(clearTimeout);
  l.ws.close();
  closeVoices(l);
  if (call.greeting && !call.greeting.last) cancelGreeting();
}

function lost(l) {
  if (link !== l) return;
  dropLink();
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    update();
  }, RETRY_DELAYS[Math.min(attempts++, RETRY_DELAYS.length - 1)]);
  if (!call.offline && !patienceTimer) patienceTimer = setTimeout(giveOwnVoiceBack, PATIENCE);
  show();
}

function giveOwnVoiceBack() {
  patienceTimer = undefined;
  call.offline = true;
  cancelGreeting();
  toPage({ type: 'tick', kind: 'alert' });
  show(); // and keep trying: translation comes back by itself unless the owner switches it off
}

/** Off, failed or over: nothing more is sent and nothing more is played. */
function hangUp() {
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
  cancelGreeting();
  call.offline = call.unheard = false;
  call.note = '';
  call.misses = 0;
}

function reconnectIfQuiet() {
  if (link?.due && link.voices.size === 0 && !call.greeting && (!link.pair || link.quiet)) reconnect();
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
  const { customerLang, ownerLang } = langs;
  if (pair?.customerLang === customerLang) {
    if (pair.ownerLang === ownerLang) return;
    // Only the owner's language changed. Let the greeting finish; voiceEnded comes back here.
    if (call.greeting) return;
  }
  if (pair) {
    send({ type: 'call.end' });
    link.ending = true; // what is still on its way belongs to the old languages
    if (pair.customerLang === customerLang) closeVoices(link);
    else toPage({ type: 'stop' });
    link.voices.clear();
  }
  link.pair = { customerLang, ownerLang };
  link.open = false;
  link.quiet = false;
  call.customerAt = Date.now();
  send({
    type: 'call.start',
    pair: { shopper: customerLang, stylist: ownerLang },
    context: call.context,
    ...(call.serverId && { parentCallId: call.serverId }),
  });
  if (call.greeted.includes(customerLang)) hearCustomer();
  else if (call.greeting?.lang !== customerLang) greet(1);
}

function greet(attempt) {
  if (attempt > 1) send({ type: 'call.stop_voice' });
  toPage({ type: 'stop' });
  link.voices.clear();
  call.greeting = { lang: langs.customerLang, attempt, id: null, last: false, ms: 0 };
  waitForGreeting(GREETING_STALL);
  send({ type: 'call.greet' });
}

function waitForGreeting(ms) {
  clearTimeout(greetingTimer);
  greetingTimer = setTimeout(greetingFailed, ms);
}

function greetingFailed() {
  if (!call?.greeting) return;
  // The page holds the greeting back while the owner is muted in WhatsApp.
  if (call.muted && call.greeting.last) return waitForGreeting(GREETING_STALL + call.greeting.ms);
  if (call.greeting.attempt === 1 && link?.pair?.customerLang === langs.customerLang) greet(2);
  else fail("Greeting didn't play");
}

function cancelGreeting() {
  clearTimeout(greetingTimer);
  if (!call.greeting) return;
  call.greeting = null;
  toPage({ type: 'stop' });
}

function voiceEnded({ to, id }) {
  const g = call.greeting;
  if (to !== 'customer' || !g?.last || g.id !== id) return;
  clearTimeout(greetingTimer);
  call.greeting = null;
  call.greeted.push(g.lang);
  save();
  if (link?.pair?.customerLang === g.lang && link.pair.ownerLang === langs.ownerLang) hearCustomer();
  else update();
}

function hearCustomer() {
  link.open = true;
  send({ type: 'call.greeting_done' });
}

function sendAudio({ from, pcm }) {
  if (from === 'customer') {
    call.customerAt = Date.now();
    if (call.unheard) {
      call.unheard = false;
      show();
    }
  }
  // The customer only after the greeting. The owner once the greeting is ahead of them in the queue.
  const allowed = from === 'customer' ? link?.open : link?.pair && (!call.greeting || call.greeting.last);
  if (!allowed || link.ws.bufferedAmount > MAX_UNSENT) return;
  send({
    type: 'audio.chunk',
    direction: from === 'customer' ? 'shopper' : 'stylist',
    seq: ++link.seq,
    sampleRate: 16000,
    pcmBase64: pcm,
  });
}

function checkCustomerHeard() {
  if (!link.pair || call.unheard || Date.now() - call.customerAt < CUSTOMER_UNHEARD) return;
  call.unheard = true;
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
  if (link.ending) {
    if (m.type === 'call.summary') link.ending = false;
    return;
  }
  switch (m.type) {
    case 'session.ready':
      link.ready = true;
      attempts = 0;
      clearTimeout(patienceTimer);
      patienceTimer = undefined;
      call.offline = false;
      update();
      break;
    case 'state':
      if (m.callId) call.serverId = m.callId;
      link.quiet = m.status === 'listening' || m.status === 'your_turn';
      reconnectIfQuiet();
      break;
    case 'tts.audio':
      playVoice(m);
      break;
    case 'turn.final':
      if (!m.flags.includes('loop_dropped')) {
        call.context = [...call.context, { role: m.direction, lang: m.srcLang, text: m.sourceText.slice(0, 1000) }].slice(-3);
      }
      if (call.note && !m.flags.some((f) => f === 'failed' || f === 'check_number')) note('');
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

function playVoice(m) {
  const to = m.direction === 'shopper' ? 'customer' : 'owner'; // who should hear it
  if (m.isGreeting) {
    const g = call.greeting;
    if (!g) return;
    g.id = m.turnId;
    g.last = m.isFinal;
    g.ms += (m.pcmBase64.length * 3) / 8 / (m.sampleRate / 1000);
    waitForGreeting(GREETING_STALL + (g.last ? g.ms : 0));
  } else if (to === 'customer') {
    call.misses = 0;
  }
  if (m.isFinal) link.voices.delete(m.turnId);
  else link.voices.set(m.turnId, to);
  toPage({ type: 'voice', to, id: m.turnId, pcm: m.pcmBase64, sampleRate: m.sampleRate, last: m.isFinal });
}

function noticed({ code, direction, message }) {
  switch (code) {
    case 'greeting_tts_failed':
      greetingFailed();
      break;
    case 'check_number':
      note('Check the number');
      break;
    case 'translation_failed':
      if (direction === 'shopper') note('Missed that. Ask them again');
      else missed();
      break;
    case 'voice_failed': {
      const to = direction === 'shopper' ? 'customer' : 'owner';
      closeVoices(link, to);
      if (to === 'owner') note('Missed that. Ask them again');
      else missed();
      break;
    }
    case 'stt_reconnecting': {
      // One drop heals by itself. Several in a row mean the speech service is down.
      const drops = link.drops[direction].filter((at) => Date.now() - at < 10 * SECOND);
      link.drops[direction] = [...drops, Date.now()];
      if (drops.length >= 3) fail("Speech service isn't working");
      break;
    }
    case 'stt_error':
      // These closes are final: the server doesn't try again.
      if (message.startsWith('ws_closed_')) fail("Speech service isn't working");
      break;
  }
}

/** A line of the owner's that the customer didn't hear. Three in a row and translation is no use. */
function missed() {
  call.misses += 1;
  if (call.misses >= 3) fail("Translation isn't working");
  else note('Not translated. Say it again');
}
