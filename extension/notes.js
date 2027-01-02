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
    unsure: 'WhatsApp is slow to answer. Check the chat: it may still send.',
    'other-chat': 'Open the same chat to send this.',
    gone: "Couldn't get this message. Play it once, then try again.",
  };

  // WhatsApp's own colour tokens, which follow its light and dark theme. The second value is used if it renames one.
  const TOKENS = {
    bubble: ['systems-bubble-surface-incoming', '#ffffff', '#242626'],
    mine: ['systems-bubble-surface-outgoing', '#d9fdd3', '#144d37'],
    panel: ['surface-elevated-default', '#ffffff', '#1d1f1f'],
    composer: ['systems-chat-surface-composer', '#ffffff', '#242626'],
    tint: ['surface-emphasized', '#f7f5f3', '#2e2f2f'],
    hover: ['surface-highlight', 'rgba(194,189,184,.15)', 'rgba(255,255,255,.1)'],
    text: ['content-default', '#0a0a0a', '#fafafa'],
    soft: ['content-deemphasized', 'rgba(0,0,0,.6)', 'rgba(255,255,255,.6)'],
    action: ['content-action-emphasized', '#1b8755', '#21c063'],
    brand: ['persistent-always-branded', '#1daa61', '#21c063'],
    onBrand: ['content-on-accent', '#ffffff', '#0a0a0a'],
    line: ['lines-divider', 'rgba(0,0,0,.1)', 'rgba(255,255,255,.1)'],
    bad: ['secondary-negative', '#ea0038', '#fb5061'],
  };
  const theme = (column) => Object.entries(TOKENS).map(([name, t]) => `--${name}:var(--WDS-${t[0]},${t[column]})`).join(';');

  const CSS = `
:host{all:initial;${theme(1)}}
:host([data-dark]){${theme(2)}}
*{box-sizing:border-box;margin:0;padding:0}
.root{font-size:14.2px;line-height:20px;color:var(--text);-webkit-font-smoothing:antialiased;text-align:start}
button,select{font:inherit;font-weight:500;color:inherit;background:none;border:0;cursor:pointer}
button{display:inline-flex;align-items:center;justify-content:center;gap:6px;border-radius:24px;min-height:36px;padding:0 14px;transition:background-color .15s,filter .15s}
button:hover{background:var(--hover)}
button:active{filter:brightness(.94)}
button:disabled{cursor:default;opacity:.5}
button:focus-visible,select:focus-visible{outline:2px solid var(--brand);outline-offset:-2px}
svg{width:20px;height:20px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.small svg{width:16px;height:16px}
.filled{background:var(--brand);color:var(--onBrand)}
.filled:hover{background:var(--brand);filter:brightness(1.06)}
.link{color:var(--action)}
.round{width:40px;min-width:40px;height:40px;padding:0;border-radius:50%}
.icon{color:var(--soft)}

.card{width:336px;max-width:100%;background:var(--bubble);border-radius:8px;box-shadow:0 1px .5px rgba(11,20,26,.13);overflow:hidden;animation:in .16s ease-out}
.pad{padding:8px 10px}
.said{white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:plaintext}
.original{margin-top:6px;padding-top:6px;border-top:1px solid var(--line);color:var(--soft);font-size:13px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere}
.meta{color:var(--soft);font-size:12px;line-height:16px}
.card .meta{margin-top:6px}
button.from{min-height:24px;margin:-2px 0 4px -6px;padding:0 6px;gap:2px;font-size:12px;font-weight:400;color:var(--soft)}
.actions{display:flex;border-top:1px solid var(--line)}
.actions button{flex:1;min-height:40px;border-radius:0;color:var(--action);padding:0 8px}
.actions button+button{border-left:1px solid var(--line)}
button.chip{min-height:30px;padding:0 12px 0 10px;background:var(--bubble);color:var(--action);font-size:13px;box-shadow:0 1px .5px rgba(11,20,26,.13)}
button.chip:hover{background:linear-gradient(var(--hover),var(--hover)),var(--bubble)}
.sent{background:var(--mine);padding:6px 10px}
.title{font-weight:500;font-size:14.2px}
.error{display:flex;gap:8px;align-items:flex-start}
.error svg{color:var(--bad);width:18px;height:18px;margin-top:1px}
.bones{display:flex;flex-direction:column;gap:8px;padding:4px 0 8px}
.bones i{height:10px;border-radius:5px;background:var(--hover);animation:pulse 1.1s ease-in-out infinite alternate}
.bones i+i{width:62%}

.langs{display:flex;flex-direction:column;max-height:min(372px,56vh);overflow-y:auto;margin:6px -4px 0}
.langs button{justify-content:flex-start;gap:12px;min-height:40px;flex:none;border-radius:10px;padding:0 10px;font-weight:400;text-align:start}
.langs button span{color:var(--soft);font-size:13px}
.langs button svg{margin-inline-start:auto;color:var(--action);visibility:hidden}
.langs [aria-pressed=true]{background:var(--hover)}
.langs [aria-pressed=true] svg{visibility:visible}

.pills{display:flex;justify-content:flex-end;background:var(--panel);border-radius:24px;box-shadow:0 2px 8px rgba(11,20,26,.18);padding:2px;animation:in .16s ease-out}
.pills button{min-height:36px}
.pills button:first-child svg{color:var(--action)}
.pills .change{width:34px;padding:0;margin-inline-start:2px;color:var(--soft)}

.sheet{background:var(--panel);border-radius:24px;box-shadow:0 2px 12px rgba(11,20,26,.2);max-height:76vh;overflow-y:auto;animation:in .18s cubic-bezier(.1,.8,.2,1)}
.body{padding:14px 16px 4px;display:flex;flex-direction:column;gap:10px}
.head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.head .title{font-size:16px}
.head button{min-height:28px;padding:0 6px 0 10px;gap:2px;background:var(--tint);font-size:13px}
.bar{display:flex;align-items:center;gap:6px;padding:6px 8px;min-height:52px}
.bar .space{flex:1}
.bar .meta{padding:0 8px}
.clock{font-variant-numeric:tabular-nums;font-size:16px;min-width:38px}
.dot{width:10px;height:10px;border-radius:50%;background:var(--bad);margin:0 2px 0 6px;animation:pulse .8s ease-in-out infinite alternate}
.wave{flex:1;display:flex;align-items:center;justify-content:flex-end;gap:2px;height:32px;min-width:0;overflow:hidden}
.wave i{flex:none;width:3px;height:3px;border-radius:2px;background:var(--soft)}
.bubble{align-self:flex-end;width:min(100%,420px);background:var(--mine);border-radius:8px;padding:6px 10px 8px}
.voice{display:flex;align-items:center;gap:8px;margin-bottom:4px}
.voice button{color:var(--soft)}
.voice svg{fill:currentColor;stroke:none;width:24px;height:24px}
.voice .wave{justify-content:space-between;gap:1px}
.voice .wave i{width:2px;opacity:.55}
.voice .wave i.on{background:var(--brand);opacity:1}
.foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 16px 0;color:var(--soft);font-size:12px}
select{color:var(--text);background:var(--tint);border-radius:14px;height:28px;padding:0 8px;font-size:12px;font-weight:400;max-width:100%}
option{background:var(--panel)}
.spin{width:18px;height:18px;margin:0 8px;border-radius:50%;border:2px solid var(--line);border-top-color:var(--brand);animation:turn .8s linear infinite}
@keyframes in{from{opacity:0;transform:translateY(6px)}}
@keyframes pulse{to{opacity:.35}}
@keyframes turn{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

  // Line icons drawn for this extension, on a 24 by 24 grid.
  const ICONS = {
    translate: 'M4 6h9M8.5 4v2M11 6c-1 4-3.500 6.500-7 8M6 9c1.500 2.500 3.500 4 6 5M12.500 20l4-9 4 9M14 17h5',
    speaker: 'M4 9.500v5h3.500L12 19V5L7.500 9.500zM15.500 9a4 4 0 0 1 0 6M18 6.500a7.500 7.500 0 0 1 0 11',
    mic: 'M12 3.500a3 3 0 0 0-3 3V11a3 3 0 0 0 6 0V6.500a3 3 0 0 0-3-3zM5.500 11a6.500 6.500 0 0 0 13 0M12 17.500V21',
    play: 'M8 5l11 7-11 7z',
    stop: 'M7 7h10v10H7z',
    trash: 'M4.500 7h15M9.500 7V4.500h5V7M6.500 7l1 12.500h9l1-12.500M10 10.500v5.500M14 10.500v5.500',
    send: 'M4 4.500l17 7.500-17 7.500 2.500-7.500zM6.500 12H12',
    check: 'M5 12.500l4.500 4.500L19 7',
    down: 'M7 10l5 5 5-5',
    alert: 'M12 3.500l9 16H3zM12 10v4M12 17v.100',
  };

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

  let player = null; // { ctx, button, rest }
  function stopPlaying() {
    if (!player) return;
    player.ctx.close();
    player.rest();
    player = null;
  }
  /** Plays, or stops what this button started. `progress` hears how far it has come, from 0 to 1. */
  function play(button, audio, progress) {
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
    const was = { icon: button.dataset.icon, label: button.dataset.label };
    player = { ctx, button, rest: () => (face(button, was.label, was.icon), progress?.(0)) };
    face(button, 'Stop', 'stop');
    source.onended = () => player?.ctx === ctx && stopPlaying();
    source.start();
    const follow = () => {
      if (player?.ctx !== ctx) return;
      progress?.(Math.min(1, ctx.currentTime / buffer.duration));
      requestAnimationFrame(follow);
    };
    if (progress) follow();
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
  function icon(name) {
    const make = (tag) => document.createElementNS('http://www.w3.org/2000/svg', tag);
    const svg = make('svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = make('path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }
  /** What a button shows. A round one shows the icon alone and keeps the words as its name. */
  function face(node, label, name) {
    Object.assign(node.dataset, { label, icon: name ?? '' });
    const bare = node.classList.contains('round') || node.classList.contains('change');
    if (bare) {
      node.setAttribute('aria-label', label);
      node.title = label;
    }
    node.replaceChildren(...[name && icon(name), !bare && el('span', {}, label)].filter(Boolean));
  }
  function button(label, onClick, className = '', name = '') {
    const node = el('button', { type: 'button', className, onClick });
    face(node, label, name);
    return node;
  }
  /** A button whose words come first, with a chevron after: it opens a choice. */
  function opener(label, onClick, className = '') {
    const node = button(label, onClick, `small ${className}`);
    node.append(icon('down'));
    return node;
  }
  const row = (...children) => el('div', { className: 'bar' }, ...children);
  const space = () => el('div', { className: 'space' });
  const text = (className, value) => el('div', { className, dir: 'auto' }, value);
  const problemText = (title, detail) =>
    el('div', { className: 'error' }, icon('alert'), el('div', {}, text('title', title), detail && text('meta', detail)));
  const bones = () => el('div', { className: 'bones' }, el('i'), el('i'));

  /** The languages a customer may speak, each in its own script too. Nothing is picked unless this chat has one. */
  const picker = (chosen, pick) =>
    el('div', { className: 'langs' }, ...CUSTOMER.map((code) => {
      const choice = el('button', { type: 'button', onClick: () => pick(code) }, NAMES[code], el('span', {}, OWN_NAMES[code]), icon('check'));
      choice.setAttribute('aria-pressed', String(code === chosen));
      return choice;
    }));

  /** Kept for this chat from now on. */
  async function remember(where, lang) {
    picks++;
    if (chat?.id === where.id) language = lang;
    await worker({ type: 'note.lang', chat: where.id, lang });
  }

  const hosts = new Set();
  function shadowHost(name) {
    const host = el('div');
    host.dataset.tcNote = name;
    const shadow = host.attachShadow({ mode: 'closed' });
    const root = el('div', { className: 'root' });
    root.style.fontFamily = getComputedStyle(document.body).fontFamily;
    shadow.append(el('style', {}, CSS), root);
    hosts.add(host);
    return { host, root };
  }
  /** WhatsApp's theme, for the colours that aren't taken from its own tokens. */
  function followTheme() {
    const dark = document.body.classList.contains('dark') || document.documentElement.classList.contains('dark');
    for (const host of hosts) host.toggleAttribute('data-dark', dark);
  }

  /* ---------- their voice messages ---------- */

  const cards = new Map(); // row id -> { host, root, state }
  const voice = new Map(); // row id -> whether it is a voice message

  function drawCard(id) {
    const { root, state } = cards.get(id);
    root.replaceChildren();
    if (state.at === 'idle') return void root.append(button('Translate', () => translate(id), 'chip small', 'translate'));
    if (state.at === 'sent') {
      return void root.append(el('div', { className: 'card sent' }, text('meta', `Sent in ${NAMES[state.to]}. You said: “${state.heard}”`)));
    }
    const card = el('div', { className: 'card' });
    card.setAttribute('role', 'status');
    root.append(card);
    const pad = el('div', { className: 'pad' });
    card.append(pad);
    const actions = (...buttons) => card.append(el('div', { className: 'actions small' }, ...buttons.filter(Boolean)));

    if (state.at === 'ask') {
      const back = () => {
        cards.get(id).state = state.done;
        drawCard(id);
      };
      pad.append(
        text('title', state.chat.single ? `Which language does ${state.chat.name} speak?` : 'Which language is this in?'),
        picker(state.done?.from, async (lang) => {
          if (lang === state.done?.from) return back(); // nothing to translate again
          // A group's members may each speak their own, so only a person's chat keeps one.
          if (state.chat.single) await remember(state.chat, lang);
          translate(id, lang);
        }),
      );
      if (state.done) actions(button('Cancel', back));
      return;
    }
    if (state.at === 'working') return void pad.append(bones(), text('meta', 'Translating…'));
    if (state.at === 'failed') {
      pad.append(problemText("Couldn't translate this message", WHY[state.code] ?? 'Try again in a moment.'));
      // Set up wrongly or not at all: the way back is here.
      if (state.code === 'not_installed') pad.append(engine(choices.engine, () => translate(id, state.picked)));
      return void actions(button('Try again', () => translate(id, state.picked)));
    }
    const listen = button(`Listen in ${NAMES[state.to]}`, async () => {
      if (!state.audio) {
        listen.disabled = true;
        const result = await worker({ type: 'note', note: { direction: 'shopper', from: state.to, to: state.to, text: state.said, speak: true, engine: state.used } });
        listen.disabled = false;
        if (!result.ok) {
          pad.querySelector('.why')?.remove();
          pad.append(text('meta why', WHY[result.code] ?? 'Try again in a moment.'));
          return face(listen, "Couldn't play. Try again", 'alert');
        }
        pad.querySelector('.why')?.remove();
        state.audio = result.audio;
        face(listen, `Listen in ${NAMES[state.to]}`, 'speaker');
      }
      play(listen, state.audio);
    }, '', 'speaker');
    const change = opener(`Translated from ${NAMES[state.from]}`, () => {
      stopPlaying();
      cards.get(id).state = { at: 'ask', chat: state.chat, done: state };
      drawCard(id);
    }, 'from');
    change.setAttribute('aria-label', `Translated from ${NAMES[state.from]}. Change their language`);
    change.title = 'Change their language';
    pad.append(change, text('said', state.said), text('original', state.heard));
    if (WHERE[state.used]) pad.append(text('meta', WHERE[state.used]));
    actions(listen, state.single && button(`Reply in ${NAMES[state.from]}`, () => record(state.from), '', 'mic'));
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
        card.host.style.cssText = 'display:flex;padding:3px 9% 2px';
        cards.set(id, card);
        drawCard(id);
      }
      if (card.state.at === 'sent') card.host.style.justifyContent = 'flex-end';
      if (card.host.parentNode !== node) node.append(card.host);
    }
    await lookForChat();
    followTheme();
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
    drawPill();
    pill.host.style.right = `${Math.max(8, innerWidth - box.right + 12)}px`;
    pill.host.style.bottom = `${innerHeight - box.top + 8}px`;
    pill.host.style.display = reply ? 'none' : 'block';
    if (!pill.host.isConnected) document.body.append(pill.host);
    if (reply && sheet.root.hasChildNodes()) placeSheet(box);
  }

  function drawPill() {
    const label = language ? `Voice reply in ${NAMES[language]}` : 'Voice reply';
    if (pill.root.firstElementChild?.firstElementChild?.textContent === label) return;
    const open = button(label, () => (language ? record(language) : choose(record)), '', 'mic');
    const change = language && button('Change their language', () => choose(), 'change small', 'down');
    pill.root.replaceChildren(el('div', { className: 'pills' }, open, change));
  }

  /** The sheet lies where WhatsApp's message box is, as its own recording bar does. */
  function placeSheet(box = document.querySelector('#main footer')?.getBoundingClientRect()) {
    if (!box) return;
    const width = box.width;
    Object.assign(sheet.host.style, { left: `${box.right - width}px`, width: `${width}px`, bottom: `${Math.max(0, innerHeight - box.bottom)}px` });
    if (!sheet.host.isConnected) document.body.append(sheet.host);
  }

  let escape = null; // where Escape goes from a view inside the reply, instead of dropping it

  function show(...children) {
    const box = el('div', { className: 'sheet' }, ...children.filter(Boolean));
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Voice reply');
    // A redraw of the same sheet doesn't slide in again.
    if (sheet.root.firstElementChild) box.style.animation = 'none';
    sheet.root.replaceChildren(box);
    placeSheet();
    followTheme();
    pill.host.style.display = 'none';
    // Among languages, only the chat's own is focused: a second Enter must not choose one.
    // (A selector list would give whichever comes first in the sheet, so the one wanted is asked for by itself.)
    const list = box.querySelector('.langs');
    const first = /** @type {HTMLElement | null} */ (list
      ? (list.querySelector('[aria-pressed=true]') ?? box.querySelector('.cancel'))
      : (box.querySelector('.filled') ?? box.querySelector('button')));
    first?.scrollIntoView({ block: 'nearest' });
    first?.focus({ preventScroll: true });
    escape = null;
  }
  const body = (...children) => el('div', { className: 'body' }, ...children.filter(Boolean));

  /** Who listens, speaks and translates for voice messages. Kept by the worker. */
  function engine(chosen, onChange) {
    const pick = el('select', {}, ...ENGINES.map(([value, label]) => el('option', { value, selected: value === chosen }, label)));
    pick.addEventListener('change', () => {
      chrome.runtime.sendMessage({ type: 'note.engine', engine: pick.value })?.catch?.(() => {});
      choices = { ...choices, engine: pick.value };
      onChange(pick.value);
    });
    return el('label', { className: 'foot' }, 'Voice messages use', pick);
  }
  const WHERE = { computer: 'Heard on this computer', offline: 'Translated on this computer, fully offline' };

  const head = (title, aside) => el('div', { className: 'head' }, text('title', title), aside);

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
    show(
      body(problemText(code === 'unsure' ? 'Not sure your reply was sent' : "Your reply wasn't sent", WHY[code] ?? "Couldn't translate your reply.")),
      row(space(), button('Discard', discard, 'link'), again && button('Try again', again, 'filled')),
    );
  }

  /** Asks which language the open chat's customer speaks, then carries on with `then`. */
  function choose(then) {
    const where = chat;
    if (!where?.single || reply?.sending) return;
    discard();
    reply = { chat: where };
    show(
      body(
        el('div', {}, text('title', `Which language does ${where.name} speak?`), text('meta', 'Remembered for this chat.')),
        picker(language, async (lang) => {
          await remember(where, lang);
          if (chat?.id !== where.id) return;
          discard();
          then?.(lang);
        }),
      ),
      row(space(), button('Cancel', discard, 'link cancel')),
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
    const clock = el('span', { className: 'clock' }, '0:00');
    const wave = el('div', { className: 'wave' });
    const started = Date.now();
    const timer = setInterval(() => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      clock.textContent = time(seconds);
      meter.getFloatTimeDomainData(level);
      // The sound of the last moments, newest on the right.
      const bar = el('i');
      bar.style.height = `${3 + Math.min(1, Math.max(...level.map(Math.abs)) * 2.5) * 25}px`;
      wave.append(bar);
      if (wave.childElementCount > 120) wave.firstElementChild?.remove();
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
      body(
        el('div', {}, text('title', `Voice reply to ${mine.chat.name}`), text('meta', `Speak ${NAMES[mine.from]}. They will hear ${NAMES[mine.to]}.`)),
      ),
      row(button('Cancel', discard, 'round icon', 'trash'), el('i', { className: 'dot' }), clock, wave, button('Done', done, 'round filled', 'check')),
    );
  }

  const time = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

  /** The reply as it will sit in the chat: play, the shape of its sound, and how long it is. */
  function voiceRow(audio) {
    const samples = new Int16Array(bytes(audio.pcmBase64));
    const step = Math.max(1, Math.floor(samples.length / 48));
    const peaks = Array.from({ length: 48 }, (_, i) => {
      let top = 0;
      for (let j = i * step; j < Math.min(samples.length, (i + 1) * step); j += 8) top = Math.max(top, Math.abs(samples[j]));
      return top;
    });
    const loudest = Math.max(1, ...peaks);
    const bars = peaks.map((peak) => {
      const bar = el('i');
      bar.style.height = `${3 + (peak / loudest) * 21}px`;
      return bar;
    });
    const listen = button('Play', () => play(listen, audio, (at) => bars.forEach((bar, i) => bar.classList.toggle('on', i < at * bars.length))), 'round', 'play');
    return el('div', { className: 'voice' }, listen, el('div', { className: 'wave' }, ...bars), el('span', { className: 'meta' }, time(Math.max(1, Math.round(samples.length / audio.sampleRate)))));
  }

  /** Translates the recording and shows it. Nothing is sent from here. */
  async function prepare(mine) {
    if (reply !== mine) return;
    stopPlaying();
    const to = mine.to;
    const used = mine.engine;
    show(
      body(head('Before you send'), bones(), text('meta', `Translating into ${NAMES[to]}…`)),
      row(button('Discard', discard, 'round icon', 'trash')),
    );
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
        body(problemText("Couldn't translate your reply", WHY[result.code] ?? 'Try again in a moment.')),
        engine(mine.engine, redo),
        row(space(), button('Discard', discard, 'link'), button('Try again', () => (result.code === 'no_words' ? record(to) : prepare(mine)), 'filled')),
      );
    }

    const review = () => {
      const change = opener(NAMES[to], () => {
        stopPlaying();
        show(
          body(
            text('title', `Which language does ${mine.chat.name} speak?`),
            picker(to, (lang) => {
              if (lang === to) return review();
              mine.to = lang;
              remember(mine.chat, lang);
              prepare(mine);
            }),
          ),
          row(space(), button('Cancel', review, 'link cancel')),
        );
        escape = review;
      });
      change.setAttribute('aria-label', `${NAMES[to]}. Change their language`);
      const send = button('Send', async () => {
        stopPlaying();
        mine.sending = true;
        // Nothing to press until it is known whether it went: no second Send, and no way to lose the answer.
        show(row(el('i', { className: 'spin' }), el('span', {}, `Sending to ${mine.chat.name}…`)));
        const sent = await page('send', { chatId: mine.chat.id, pcm: bytes(result.audio.pcmBase64), sampleRate: result.audio.sampleRate });
        mine.sending = false;
        // No second Send from here: the first one may have gone.
        if (!sent.ok) return problem(sent.error === 'other-chat' ? 'other-chat' : sent.error === 'silent' ? 'unsure' : 'send');
        for (const id of Array.isArray(sent.ids) ? sent.ids : []) {
          const card = { ...shadowHost('card'), state: { at: 'sent', to, heard: result.heard } };
          card.host.style.cssText = 'display:flex;padding:3px 9% 2px';
          cards.set(id, card);
          drawCard(id);
        }
        discard();
      }, 'round filled', 'send');
      show(
        body(
          head('Before you send', change),
          el('div', { className: 'bubble' }, text('meta', `${mine.chat.name} will hear`), voiceRow(result.audio), text('said', result.said), result.back && text('original', `Means: “${result.back}”`)),
          el('div', {}, text('meta', 'Heard from your recording'), text('said', result.heard)),
        ),
        engine(mine.engine, redo),
        row(
          button('Discard', discard, 'round icon', 'trash'),
          button('Record again', () => record(to), 'link small', 'mic'),
          space(),
          send,
        ),
      );
    };
    review();
  }

  sheet.root.addEventListener('keydown', (e) => {
    e.stopPropagation(); // WhatsApp's shortcuts stay out of the sheet
    if (e.key === 'Escape') (escape ?? discard)();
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
