// Voice messages in the chat: a Translate button under each one received, and a voice reply that is shown before it is
// sent. Draws in closed shadow roots, so WhatsApp's page can't read a translation. Words and sound stay in memory only.

(() => {
  if (window.top !== window || !chrome.runtime?.id) return;

  const LOOK_MS = 900; // how often the chat is looked over
  const MAX_SECONDS = 5 * 60;
  const NAMES = { en: 'English', te: 'Telugu', hi: 'Hindi', ta: 'Tamil', kn: 'Kannada', ml: 'Malayalam', mr: 'Marathi', bn: 'Bengali', gu: 'Gujarati', pa: 'Punjabi', od: 'Odia' };
  const ENGINES = [['sarvam', 'Sarvam'], ['computer', 'This computer (Sarvam translates)'], ['offline', 'Fully offline (experimental)']];
  const CUSTOMER = ['hi', 'ta', 'kn', 'ml', 'mr', 'bn', 'gu', 'pa', 'od'];
  const OWN_NAMES = { hi: 'हिन्दी', ta: 'தமிழ்', kn: 'ಕನ್ನಡ', ml: 'മലയാളം', mr: 'मराठी', bn: 'বাংলা', gu: 'ગુજરાતી', pa: 'ਪੰਜਾਬੀ', od: 'ଓଡ଼ିଆ' };
  const WHY = {
    not_running: "The translator isn't running on this computer.",
    no_key: 'Voice messages need the Sarvam key.',
    not_installed: "This computer isn't set up for that. See docs/HYBRID.md, or choose Sarvam.",
    hosted: 'Voice messages work with the translator on this computer only.',
    no_words: "Couldn't make out any words.",
    too_long: 'This is longer than 5 minutes.',
    mic: "Can't use your microphone.",
    send: "It didn't send. Check the chat before sending again.",
    'other-chat': 'Open the same chat to send this.',
    gone: "Couldn't get this message. Play it once, then try again.",
  };

  const CSS = `
:host{all:initial}
*{box-sizing:border-box;margin:0}
.root{font:400 14.5px/20px Roboto,"Helvetica Neue",Helvetica,sans-serif;color:#e9edef;-webkit-font-smoothing:antialiased}
button,select{font:500 13.5px/20px Roboto,"Helvetica Neue",Helvetica,sans-serif;border:0;border-radius:18px;height:36px;padding:0 14px;background:#363c3c;color:#e9edef;cursor:pointer}
button:focus-visible,select:focus-visible{outline:2px solid #21c063;outline-offset:2px}
.go{background:#21c063;color:#0b1014}
.chip{background:#0b141a;border:1px solid #2f8f63;color:#21c063;height:30px}
.card,.sheet{background:#232828;border-radius:14px;padding:12px 14px;box-shadow:0 2px 12px #0006}
.card{width:320px;max-width:100%}
.said{white-space:pre-wrap;overflow-wrap:anywhere}
.quiet{color:#9aa4a6;font-size:13.5px;white-space:pre-wrap;overflow-wrap:anywhere;margin-top:6px}
.label{color:#9aa4a6;font-size:12px;margin-top:10px}
.warn{color:#ffd279}
.row{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:12px}
.head{display:flex;justify-content:space-between;align-items:center;gap:8px;font-weight:500}
.head span{font-weight:400;color:#9aa4a6;font-size:13px}
.engine{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:10px;color:#9aa4a6;font-size:13px}
.pill{display:flex;align-items:center;gap:8px;background:#232828;box-shadow:0 2px 10px #0006;font-weight:400}
.pill i,.dot{width:8px;height:8px;border-radius:4px;background:#21c063}
.sheet{width:100%;max-height:70vh;overflow-y:auto}
.pills{display:flex;gap:6px;justify-content:flex-end}
.pill.change{padding:0 12px;color:#9aa4a6}
.langs{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:10px}
.langs button{height:auto;padding:6px 4px;border-radius:10px;line-height:18px}
.langs button span{display:block;font-weight:400;font-size:12px;color:#9aa4a6}
.langs button[aria-pressed=true]{background:#21c063;color:#0b1014}
.langs button[aria-pressed=true] span{color:#0b1014}
.from{display:flex;justify-content:space-between;align-items:center;gap:8px;color:#9aa4a6;font-size:12px;margin-bottom:6px}
.from button{height:24px;padding:0 10px;font-size:12px}
.rec{display:flex;gap:10px;align-items:center;margin-top:14px}
.dot{background:#f15c6d}
.meter{flex:1;height:6px;border-radius:3px;background:#363c3c;overflow:hidden}
.meter b{display:block;height:100%;width:0;background:#e9edef}
`;

  /* ---------- talking to the page and the worker ---------- */

  const waiting = new Map();
  let seq = 0;
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin || e.data?.__tc !== 'note-page') return;
    waiting.get(e.data.req)?.(e.data);
  });
  function page(action, more = {}, ms = 60_000) {
    const req = ++seq;
    return new Promise((resolve) => {
      const done = (reply) => {
        clearTimeout(timer);
        waiting.delete(req);
        resolve(reply);
      };
      const timer = setTimeout(() => done({ ok: false, error: 'silent' }), ms);
      waiting.set(req, done);
      window.postMessage({ __tc: 'note-ext', action, req, ...more }, location.origin);
    });
  }

  async function worker(message) {
    try {
      return (await chrome.runtime.sendMessage(message)) ?? { ok: false, code: 'failed' };
    } catch {
      return { ok: false, code: 'failed' };
    }
  }

  /* ---------- sound ---------- */

  /** Any recording the browser can play, as 16 kHz mono PCM16. */
  async function pcm16(sound) {
    const ctx = new OfflineAudioContext(1, 1, 16_000);
    const decoded = await ctx.decodeAudioData(sound.slice(0));
    const out = new Int16Array(decoded.length);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      const data = decoded.getChannelData(c);
      for (let i = 0; i < data.length; i++) out[i] += Math.max(-1, Math.min(1, data[i])) * (32767 / decoded.numberOfChannels);
    }
    return out.buffer;
  }

  function base64(buffer) {
    const bytes = new Uint8Array(buffer);
    let text = '';
    for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(text);
  }
  const bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer;

  let player = null; // { ctx, button }
  function stopPlaying() {
    if (!player) return;
    player.ctx.close();
    player.button.textContent = player.label;
    player = null;
  }
  function play(button, audio) {
    const again = player?.button === button;
    stopPlaying();
    if (again) return;
    const samples = new Int16Array(bytes(audio.pcmBase64));
    const ctx = new AudioContext();
    const buffer = ctx.createBuffer(1, Math.max(1, samples.length), audio.sampleRate);
    buffer.getChannelData(0).set(Float32Array.from(samples, (v) => v / 32768));
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    player = { ctx, button, label: button.textContent };
    button.textContent = 'Stop';
    source.onended = () => player?.ctx === ctx && stopPlaying();
    source.start();
  }

  /* ---------- small DOM ---------- */

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    const { onClick, ...rest } = props;
    Object.assign(node, rest);
    if (onClick) node.addEventListener('click', onClick);
    node.append(...children.filter(Boolean));
    return node;
  }
  const button = (label, onClick, className = '') => el('button', { type: 'button', className, onClick }, label);
  const row = (...children) => el('div', { className: 'row' }, ...children);
  const text = (className, value) => el('div', { className, dir: 'auto' }, value);

  /** The languages a customer may speak, each in its own script too. Nothing is picked unless this chat has one. */
  const picker = (chosen, pick) =>
    el('div', { className: 'langs' }, ...CUSTOMER.map((code) => {
      const choice = button(NAMES[code], () => pick(code));
      choice.append(el('span', {}, OWN_NAMES[code]));
      choice.setAttribute('aria-pressed', String(code === chosen));
      return choice;
    }));

  /** Kept for this chat from now on. */
  async function remember(where, lang) {
    picks++;
    if (chat?.id === where.id) language = lang;
    await worker({ type: 'note.lang', chat: where.id, lang });
  }

  function shadowHost(name) {
    const host = el('div');
    host.dataset.tcNote = name;
    const shadow = host.attachShadow({ mode: 'closed' });
    const root = el('div', { className: 'root' });
    shadow.append(el('style', {}, CSS), root);
    return { host, root };
  }

  /* ---------- their voice messages ---------- */

  const cards = new Map(); // row id -> { host, root, state }
  const voice = new Map(); // row id -> whether it is a voice message

  function drawCard(id) {
    const { root, state } = cards.get(id);
    root.replaceChildren();
    if (state.at === 'idle') return void root.append(button('Translate', () => translate(id), 'chip'));
    if (state.at === 'sent') return void root.append(el('div', { className: 'card' }, text('quiet', `Sent in ${NAMES[state.to]}. You said: “${state.heard}”`)));
    const card = el('div', { className: 'card' });
    card.setAttribute('role', 'status');
    root.append(card);
    if (state.at === 'ask') {
      const back = () => {
        cards.get(id).state = state.done;
        drawCard(id);
      };
      card.append(
        text('', state.chat.single ? `Which language does ${state.chat.name} speak?` : 'Which language is this in?'),
        picker(state.done?.from, async (lang) => {
          if (lang === state.done?.from) return back(); // nothing to translate again
          // A group's members may each speak their own, so only a person's chat keeps one.
          if (state.chat.single) await remember(state.chat, lang);
          translate(id, lang);
        }),
        ...(state.done ? [row(button('Cancel', back))] : []),
      );
      return;
    }
    if (state.at === 'working') return void card.append(text('quiet', 'Translating…'));
    if (state.at === 'failed') {
      card.append(
        text('warn', "Couldn't translate this message."),
        text('quiet', WHY[state.code] ?? 'Try again in a moment.'),
        // Set up wrongly or not at all: the way back is here.
        ...(state.code === 'not_installed' ? [engine(choices.engine, () => translate(id, state.picked))] : []),
        row(button('Try again', () => translate(id, state.picked))),
      );
      return;
    }
    const listen = button(`Listen in ${NAMES[state.to]}`, async () => {
      if (!state.audio) {
        listen.disabled = true;
        const result = await worker({ type: 'note', note: { direction: 'shopper', from: state.to, to: state.to, text: state.said, speak: true, engine: state.used } });
        listen.disabled = false;
        if (!result.ok) return void (listen.textContent = "Couldn't play. Try again");
        state.audio = result.audio;
        listen.textContent = `Listen in ${NAMES[state.to]}`;
      }
      play(listen, state.audio);
    });
    const change = button('Change', () => {
      stopPlaying();
      cards.get(id).state = { at: 'ask', chat: state.chat, done: state };
      drawCard(id);
    });
    change.setAttribute('aria-label', 'Change their language');
    card.append(
      el('div', { className: 'from' }, el('div', {}, `Translated from ${NAMES[state.from]}`), change),
      text('said', state.said),
      text('quiet', state.heard),
      ...(WHERE[state.used] ? [text('label', WHERE[state.used])] : []),
      row(listen, state.single && button(`Reply in ${NAMES[state.from]}`, () => record(state.from), 'go')),
    );
  }

  async function translate(id, picked) {
    const card = cards.get(id);
    if (card.state.at === 'working') return;
    card.state = { at: 'working' };
    drawCard(id);
    const fail = (code) => {
      card.state = { at: 'failed', code, picked };
      drawCard(id);
    };
    const where = await page('chat');
    if (!where.chat) return fail('gone');
    const now = await worker({ type: 'note.choices', chat: where.chat.id });
    choices = now;
    if (now.ok === false) return fail(now.code);
    if (now.hosted) return fail('hosted');
    const from = picked ?? (where.chat.single ? now.lang : null);
    if (!from) {
      card.state = { at: 'ask', chat: where.chat };
      return drawCard(id);
    }
    const got = await page('audio', { id });
    if (!got.ok || !(got.sound instanceof ArrayBuffer)) return fail('gone');
    let pcm;
    try {
      pcm = await pcm16(got.sound);
    } catch {
      return fail('gone');
    }
    if (pcm.byteLength > MAX_SECONDS * 32_000) return fail('too_long');
    const { ownerLang: to = 'en' } = now;
    const result = await worker({ type: 'note', note: { direction: 'shopper', from, to, gender: now.voice, engine: now.engine, pcmBase64: base64(pcm) } });
    if (!result.ok) return fail(result.code);
    card.state = { at: 'done', heard: result.heard, said: result.said, from, to, single: where.chat.single && !now.hosted, chat: where.chat, used: now.engine };
    drawCard(id);
  }

  /** Puts the cards under the voice messages on screen. WhatsApp redraws rows, so this runs again after each change. */
  async function look() {
    const rows = new Map([.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#main [data-id]'))].map((node) => [node.dataset.id, node]));
    const unknown = [...rows.keys()].filter((id) => !voice.has(id));
    if (unknown.length) {
      const reply = await page('which', { ids: unknown }, 5000);
      // A row can be on screen before WhatsApp holds its message: that one is asked about again.
      if (reply.ok && Array.isArray(reply.voice) && Array.isArray(reply.known)) {
        for (const id of unknown) if (reply.known.includes(id)) voice.set(id, reply.voice.includes(id));
      }
    }
    for (const [id, node] of rows) {
      if (!voice.get(id) && !cards.has(id)) continue;
      let card = cards.get(id);
      if (!card) {
        card = { ...shadowHost('card'), state: { at: 'idle' } };
        card.host.style.cssText = 'display:flex;padding:4px 9% 2px';
        cards.set(id, card);
        drawCard(id);
      }
      if (card.state.at === 'sent') card.host.style.justifyContent = 'flex-end';
      if (card.host.parentNode !== node) node.append(card.host);
    }
    await lookForChat();
  }

  /* ---------- the voice reply ---------- */

  const pill = shadowHost('pill');
  const sheet = shadowHost('sheet');
  pill.host.style.cssText = 'position:fixed;z-index:2147483646';
  sheet.host.style.cssText = 'position:fixed;z-index:2147483647';
  let chat = null; // the open chat: { id, name, single }
  let language = null; // the open chat's, once it has one
  /** @type {any} */
  let reply = null; // the reply being made: { chat, to, from, gender, pcm, stop, sending }
  let choices = {}; // the owner's choices and the open chat's language
  let looks = 0;
  let picks = 0; // languages picked since the page loaded

  async function lookForChat() {
    const footer = document.querySelector('#main footer');
    const where = footer ? await page('chat', {}, 5000) : {};
    // The worker is only woken when the chat changes, and now and then in case another tab changed something.
    if (where.chat && (where.chat.id !== chat?.id || ++looks >= 10)) {
      const before = picks;
      choices = await worker({ type: 'note.choices', chat: where.chat.id });
      // An answer asked for before a language was picked is out of date: it is asked for again.
      if (before === picks) language = choices.lang ?? null;
      looks = before === picks ? 0 : 10;
    }
    chat = where.chat ?? null;
    if (reply && !reply.sending && reply.chat.id !== chat?.id) discard();
    if (!footer || !chat?.single || choices.hosted) {
      pill.host.remove();
      return;
    }
    const box = footer.getBoundingClientRect();
    const label = language ? `Voice reply in ${NAMES[language]}` : 'Voice reply';
    if (pill.root.firstElementChild?.firstElementChild?.textContent !== label) {
      const open = button(label, () => (language ? record(language) : choose(record)), 'pill');
      open.prepend(el('i'));
      const change = language && button('Change', () => choose(), 'pill change');
      if (change) change.setAttribute('aria-label', 'Change their language');
      pill.root.replaceChildren(el('div', { className: 'pills' }, open, change));
    }
    pill.host.style.right = `${Math.max(8, innerWidth - box.right + 12)}px`;
    pill.host.style.bottom = `${innerHeight - box.top + 8}px`;
    pill.host.style.display = reply ? 'none' : 'block';
    if (!pill.host.isConnected) document.body.append(pill.host);
    if (reply && sheet.root.hasChildNodes()) placeSheet(box);
  }

  function placeSheet(box = document.querySelector('#main footer')?.getBoundingClientRect()) {
    if (!box) return;
    const width = Math.min(440, box.width - 16);
    Object.assign(sheet.host.style, { left: `${box.right - width - 8}px`, width: `${width}px`, bottom: `${innerHeight - box.top + 8}px` });
    if (!sheet.host.isConnected) document.body.append(sheet.host);
  }

  function show(...children) {
    const box = el('div', { className: 'sheet' }, ...children);
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Voice reply');
    sheet.root.replaceChildren(box);
    placeSheet();
    pill.host.style.display = 'none';
    // Among languages, only the chat's own is focused: a second Enter must not choose one.
    const first = box.querySelector('.langs') ? '[aria-pressed=true], .row button' : 'button.go, button';
    box.querySelector(first)?.focus();
  }

  /** Who listens, speaks and translates for voice messages. Kept by the worker. */
  function engine(chosen, onChange) {
    const pick = el('select', {}, ...ENGINES.map(([value, label]) => el('option', { value, selected: value === chosen }, label)));
    pick.addEventListener('change', () => {
      chrome.runtime.sendMessage({ type: 'note.engine', engine: pick.value })?.catch?.(() => {});
      choices = { ...choices, engine: pick.value };
      onChange(pick.value);
    });
    return el('label', { className: 'engine' }, 'Voice messages use', pick);
  }
  const WHERE = { computer: 'Heard on this computer', offline: 'Translated on this computer, fully offline' };

  const head = (title, aside) => el('div', { className: 'head' }, el('div', {}, title), aside);

  function discard() {
    if (reply?.sending) return; // its result has to be seen
    stopPlaying();
    reply?.stop?.();
    reply = null;
    sheet.root.replaceChildren();
    sheet.host.remove();
    pill.host.style.display = 'block';
  }

  function problem(code, again) {
    show(text('warn', WHY[code] ?? "Couldn't translate your reply."), row(button('Discard', discard), again && button('Try again', again, 'go')));
  }

  /** Asks which language the open chat's customer speaks, then carries on with `then`. */
  function choose(then) {
    const where = chat;
    if (!where?.single || reply?.sending) return;
    discard();
    reply = { chat: where };
    show(
      text('', `Which language does ${where.name} speak?`),
      text('quiet', 'Remembered for this chat.'),
      picker(language, async (lang) => {
        await remember(where, lang);
        if (chat?.id !== where.id) return;
        discard();
        then?.(lang);
      }),
      row(button('Cancel', discard)),
    );
  }

  async function record(to) {
    if (!chat?.single || reply?.sending) return;
    discard();
    const mine = (reply = /** @type {any} */ ({ chat, to }));
    const own = await worker({ type: 'note.choices' });
    mine.from = own.ownerLang ?? 'en';
    mine.gender = own.voice ?? 'female';
    mine.engine = own.engine ?? 'sarvam';
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      if (reply === mine) problem('mic', () => record(to));
      return;
    }
    if (reply !== mine) return stream.getTracks().forEach((t) => t.stop());

    const recorder = new MediaRecorder(stream);
    const parts = [];
    recorder.ondataavailable = (e) => parts.push(e.data);
    const ctx = new AudioContext();
    const meter = ctx.createAnalyser();
    ctx.createMediaStreamSource(stream).connect(meter);
    const level = new Float32Array(meter.fftSize);
    const clock = el('span', {}, '0:00');
    const bar = el('b');
    const started = Date.now();
    const timer = setInterval(() => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      clock.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      meter.getFloatTimeDomainData(level);
      bar.style.width = `${Math.min(100, Math.max(...level.map(Math.abs)) * 200)}%`;
      if (seconds >= MAX_SECONDS) done();
    }, 100);
    mine.stop = () => {
      clearInterval(timer);
      if (recorder.state !== 'inactive') recorder.stop();
      stream.getTracks().forEach((t) => t.stop());
      if (ctx.state !== 'closed') ctx.close();
    };
    function done() {
      recorder.onstop = async () => {
        try {
          mine.pcm = (await pcm16(await new Blob(parts).arrayBuffer())).slice(0, MAX_SECONDS * 32_000);
        } catch {
          if (reply === mine) problem('mic', () => record(to));
          return;
        }
        prepare(mine);
      };
      mine.stop();
    }
    recorder.start();
    show(
      head(`Voice reply to ${mine.chat.name}`, el('span', {}, `You speak ${NAMES[mine.from]}`)),
      el('div', { className: 'rec' }, el('i', { className: 'dot' }), clock, el('div', { className: 'meter' }, bar)),
      engine(mine.engine, (value) => (mine.engine = value)),
      row(button('Cancel', discard), button('Done', done, 'go')),
    );
  }

  /** Translates the recording and shows it. Nothing is sent from here. */
  async function prepare(mine) {
    if (reply !== mine) return;
    stopPlaying();
    const to = mine.to;
    const used = mine.engine;
    show(head('Before you send'), text('quiet', `Translating into ${NAMES[to]}…`), row(button('Discard', discard)));
    const result = await worker({
      type: 'note',
      note: { direction: 'stylist', from: mine.from, to, gender: mine.gender, engine: used, pcmBase64: base64(mine.pcm), back: true, speak: true },
    });
    if (reply !== mine || mine.to !== to || mine.engine !== used) return;
    const redo = (value) => {
      mine.engine = value;
      prepare(mine);
    };
    if (!result.ok) {
      return show(
        text('warn', WHY[result.code] ?? "Couldn't translate your reply."),
        engine(mine.engine, redo),
        row(button('Discard', discard), button('Try again', () => (result.code === 'no_words' ? record(to) : prepare(mine)), 'go')),
      );
    }

    const pick = el('select', { ariaLabel: 'Their language' }, ...CUSTOMER.map((code) => el('option', { value: code, selected: code === to }, `to ${NAMES[code]}`)));
    pick.addEventListener('change', () => {
      mine.to = pick.value;
      remember(mine.chat, mine.to);
      prepare(mine);
    });
    const listen = button('Play', () => play(listen, result.audio));
    const send = button('Send', async () => {
      stopPlaying();
      mine.sending = true;
      // Nothing to press until it is known whether it went: no second Send, and no way to lose the answer.
      show(head('Before you send'), text('quiet', `Sending to ${mine.chat.name}…`));
      const sent = await page('send', { chatId: mine.chat.id, pcm: bytes(result.audio.pcmBase64), sampleRate: result.audio.sampleRate });
      mine.sending = false;
      // No second Send from here: the first one may have gone.
      if (!sent.ok) return problem(sent.error === 'other-chat' ? 'other-chat' : 'send');
      for (const id of Array.isArray(sent.ids) ? sent.ids : []) {
        const card = { ...shadowHost('card'), state: { at: 'sent', to, heard: result.heard } };
        card.host.style.cssText = 'display:flex;padding:4px 9% 2px';
        cards.set(id, card);
        drawCard(id);
      }
      discard();
    }, 'go');
    show(
      head('Before you send', pick),
      text('label', 'Heard from your recording'),
      text('said', result.heard),
      text('label', `${mine.chat.name} will hear`),
      text('said', result.said),
      result.back && text('quiet', `Means: “${result.back}”`),
      row(listen),
      engine(mine.engine, redo),
      row(button('Discard', discard), button('Record again', () => record(to)), send),
    );
  }

  sheet.root.addEventListener('keydown', (e) => {
    e.stopPropagation(); // WhatsApp's shortcuts stay out of the sheet
    if (e.key === 'Escape') discard();
  });

  let timer = 0;
  let looking = false;
  async function tick() {
    if (!chrome.runtime?.id) {
      clearInterval(timer);
      discard();
      pill.host.remove();
      return;
    }
    if (looking) return;
    looking = true;
    try {
      await look();
    } finally {
      looking = false;
    }
  }
  timer = setInterval(tick, LOOK_MS);
})();
