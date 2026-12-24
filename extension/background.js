// Decides what happens on a call: when to connect to the translator on this computer, when to greet,
// and which voice the customer hears. Keeps no words and no audio, except the last 3 lines of the
// call in memory for reconnecting. The messages are described in docs/EXTENSION.md.

const SERVER = 'ws://127.0.0.1:8080/ws';
// The names shown to the owner are in popup.js. A test keeps both lists equal to src/languages.ts.
const CUSTOMER_LANGS = ['hi', 'ta', 'kn', 'ml', 'mr', 'bn', 'gu', 'pa', 'od'];
const OWNER_LANGS = ['en', 'te'];
const MODELS = ['gemini-live-1', 'gemini-3.8-live', 'gemini-4-live-translate'];

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const PING_EVERY = 2 * SECOND;
const SERVER_SILENT = 4 * SECOND;
const RETRY_DELAYS = [500, 1000, 2000];
// Without a translator that works for this long, the owner's own voice comes back. It works once a voice has come
// from it, or once the connection has held this long: a server that keeps crashing also accepts connections.
const PATIENCE = 4 * SECOND;
const GREETING_STALL = 10 * SECOND;
const GREETING_SHORTEST = 1 * SECOND; // less than this can't have been the whole notice
const CUSTOMER_UNHEARD = 15 * SECOND;
const NOTE_SHOWN = 6 * SECOND;
const RECONNECT_WHEN_QUIET = 50 * MINUTE;
const RECONNECT_ANYWAY = 55 * MINUTE;
const MAX_UNSENT = 100_000; // bytes, about 2 seconds of audio

const relays = new Map(); // port -> { kind, call, translate, state }; the last two are what it was last told
const langs = { customerLang: 'hi', ownerLang: 'en', model: MODELS[0] }; // everything chosen in the popup
let unavailable = []; // customer languages the translator says it can't do
let saved = null; // { id, on, greeted, serverId }: enough to pick the call up again if this worker is restarted

// One call at a time: { port, id, connected, on, greeted, greeting, context, failed, offline, ... }.
// `on` is what the owner wants. `offline` says why it isn't happening for now, and `raw` that WhatsApp got a microphone we
// can't switch. `failed` is why it was switched off for them. `downSince`: when the translator last stopped working.
let call = null;
// One WebSocket: { ws, ready, pair, open, ... }. `open` means the customer's voice may be sent.
let link = null;
let attempts = 0;
let retryTimer, patienceTimer, noteTimer, greetingTimer;

const loaded = Promise.all([
  chrome.storage.local.get(['customerLang', 'ownerLang', 'model']),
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
    case 'mic-quiet':
      if (isCall && call.micQuiet !== m.quiet) {
        call.micQuiet = m.quiet;
        show();
      }
      break;
    case 'voice-end':
      if (isCall) voiceEnded(m);
      break;
    case 'debug':
      if (isCall && link?.ws) {
        const g = call.greeting;
        send({ type: 'client.debug', stats: { ...m.stats, bg: {
          on: call.on, offline: call.offline, failed: call.failed, muted: call.muted, pair: link.pair, ready: link.ready,
          open: link.open, voices: link.voices.size, greeted: call.greeted, kind: relay.kind,
          greeting: g && { lang: g.lang, attempt: g.attempt, last: g.last, ms: Math.round(g.ms) },
          audio: audioStats, ending: link.ending, buffered: link.ws.bufferedAmount,
        } } });
      }
      break;
    case 'set':
      if (setLangs(m)) {
        chrome.storage.local.set({ ...langs });
        if (call?.failed) Object.assign(call, { failed: '', on: true }); // choosing a language is trying again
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

function setLangs({ customerLang, ownerLang, model }) {
  const before = Object.values(langs).join();
  if (MODELS.includes(model)) langs.model = model;
  if (CUSTOMER_LANGS.includes(customerLang)) langs.customerLang = customerLang;
  if (OWNER_LANGS.includes(ownerLang)) langs.ownerLang = ownerLang;
  return before !== Object.values(langs).join();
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
    const { id, state, muted, raw } = relay.call;
    if (!call) {
      // A new call starts with translation off: the owner switches it on for a customer. Personal calls are never
      // greeted or sent anywhere unless the owner asks.
      const known = id && saved?.id === id ? saved : { on: false, greeted: [], serverId: undefined };
      call = { port, id, connected: false, on: known.on, greeted: [...known.greeted], greeting: null, context: [],
        serverId: known.serverId, failed: '', offline: '', downSince: 0, unheard: false, note: '', misses: 0, customerAt: 0 };
    }
    call.port = port;
    call.id = id ?? call.id;
    call.connected = state === 'connected';
    if (call.muted && !muted && call.greeting?.last) waitForGreeting(GREETING_STALL + call.greeting.ms);
    call.muted = muted;
    if (raw && !call.raw && call.on) toPage({ type: 'tick', kind: 'alert' });
    call.raw = Boolean(raw);
    save();
  }
  update();
}

function save() {
  if (!call.id) return;
  saved = { id: call.id, on: call.on, greeted: call.greeted, serverId: call.serverId };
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
    const state = {
      type: 'state',
      call: mine,
      on: mine ? call.on : true,
      status: !mine || !translating ? 'off' : link?.pair ? 'live' : 'connecting',
      problem: mine && (call.on || call.failed) ? problem() : null,
      ...langs,
      ...(unavailable.length && { unavailable }),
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
    || (call.raw && "Can't use this microphone")
    || call.offline
    || (call.unheard && "Can't hear the customer")
    || (call.micQuiet && "Can't hear your microphone")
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

/** Switches off and says why. The owner can switch on again. */
function fail(text) {
  call.failed = text;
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
  call.downSince ||= l.heardAt;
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
  cancelGreeting();
  giveOwnVoiceBack("Translator isn't running");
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
  if (!call.offline || call.greeting) return; // the greeting switches it back on when it is there
  resume();
}

/** The sound is there because the owner may be talking, and their own voice stops here. */
function resume() {
  call.offline = '';
  toPage({ type: 'tick', kind: 'alert' });
  show();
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
  call.offline = '';
  call.downSince = 0;
  call.unheard = false;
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
  const { customerLang, ownerLang, model } = langs;
  if (pair?.customerLang === customerLang) {
    if (pair.ownerLang === ownerLang && pair.model === model) return;
    // Only the owner's language or the model changed. Let the greeting finish; voiceEnded comes back here.
    if (call.greeting) return;
  }
  if (pair) {
    send({ type: 'call.end' });
    link.ending = true; // what is still on its way belongs to the old languages
    if (pair.customerLang === customerLang) closeVoices(link);
    else toPage({ type: 'stop' });
    link.voices.clear();
  }
  if (call.greeting && call.greeting.lang !== customerLang) cancelGreeting();
  link.pair = { customerLang, ownerLang, model };
  link.open = false;
  link.quiet = false;
  call.customerAt = Date.now();
  send({
    type: 'call.start',
    pair: { shopper: customerLang, stylist: ownerLang },
    model,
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
  const since = call.greeting?.since ?? Date.now();
  call.greeting = { lang: langs.customerLang, attempt, since, id: null, last: false, ms: 0, held: [] };
  waitForGreeting(call.offline ? GREETING_STALL : Math.max(0, since + PATIENCE - Date.now()));
  send({ type: 'call.greet' });
}

function waitForGreeting(ms) {
  clearTimeout(greetingTimer);
  greetingTimer = setTimeout(greetingLate, ms);
}

/** Slow at first: the owner's own voice comes back, and the same greeting is still welcome. Then it has failed. */
function greetingLate() {
  if (!call?.greeting) return;
  if (call.offline || call.greeting.ms) return greetingFailed();
  giveOwnVoiceBack('Greeting is delayed');
  waitForGreeting(GREETING_STALL - PATIENCE);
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
  const { pair } = link ?? {};
  if (pair?.customerLang === g.lang && pair.ownerLang === langs.ownerLang && pair.model === langs.model) hearCustomer();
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
  const side = from === 'customer' ? 'customer' : 'owner';
  if (!allowed || link.ws.bufferedAmount > MAX_UNSENT) {
    audioStats.held[side]++;
    return;
  }
  audioStats.sent[side]++;
  send({
    type: 'audio.chunk',
    direction: from === 'customer' ? 'shopper' : 'stylist',
    seq: ++link.seq,
    sampleRate: 16000,
    pcmBase64: pcm,
  });
}

const audioStats = { sent: { owner: 0, customer: 0 }, held: { owner: 0, customer: 0 } };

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
      unavailable = m.unavailable ?? [];
      link.timers.push(setTimeout(works, PATIENCE));
      update();
      break;
    case 'state':
      if (m.callId && m.callId !== call.serverId) {
        call.serverId = m.callId;
        save();
      }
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
  const voice = { type: 'voice', to, id: m.turnId, pcm: m.pcmBase64, sampleRate: m.sampleRate, last: m.isFinal };
  if (m.isGreeting) {
    const g = call.greeting;
    if (!g) return;
    g.id = m.turnId;
    g.ms += (m.pcmBase64.length * 3) / 8 / (m.sampleRate / 1000);
    if (m.isFinal && g.ms < GREETING_SHORTEST) return greetingFailed();
    g.last = m.isFinal;
    waitForGreeting(GREETING_STALL + (g.last ? g.ms : 0));
    if (call.offline) {
      // The owner's own voice stays until the whole greeting is here.
      g.held.push(voice);
      if (!g.last) return;
      resume();
      for (const part of g.held.slice(0, -1)) toPage(part);
    }
    if (g.last) call.downSince = 0;
  } else {
    if (to === 'customer') call.misses = 0;
    call.downSince = 0;
  }
  if (m.isFinal) link.voices.delete(m.turnId);
  else link.voices.set(m.turnId, to);
  toPage(voice);
}

function noticed({ code, direction, message, reason }) {
  switch (code) {
    case 'greeting_tts_failed':
      greetingFailed();
      break;
    case 'language_unavailable':
      fail('Language not available');
      break;
    case 'engine_failed':
      fail("Translation isn't working");
      break;
    case 'greeting_missing':
      // The server was restarted and doesn't know that this customer was greeted.
      link.open = false;
      call.greeted = call.greeted.filter((lang) => lang !== langs.customerLang);
      greet(1);
      break;
    case 'check_number':
      note('Check the number');
      break;
    case 'translation_failed':
      if (direction === 'shopper') note('Missed that. Ask them again');
      else if (reason === 'number') note('Not translated. Say it again'); // held back for safety, nothing is broken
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
      else if (drops.length) note('Reconnecting');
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
