// Draws the call popup (voice animation, languages, on/off, the last lines, a doubtful price) into a document. No audio or network here.

const CUSTOMER_LANGS = [['hi', 'Hindi'], ['ta', 'Tamil'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['mr', 'Marathi'], ['bn', 'Bengali'], ['gu', 'Gujarati'], ['pa', 'Punjabi'], ['od', 'Odia']];
const OWNER_LANGS = [['en', 'English'], ['te', 'Telugu']];
const VOICES = [['female', 'Female'], ['male', 'Male']]; // the voice the customer hears for the owner

(() => {
  const SWAP = 'M273-160 80-353l193-193 42 42-121 121h316v60H194l121 121-42 42Zm414-254-42-42 121-121H450v-60h316L645-758l42-42 193 193-193 193Z';
  const CHECK = 'M378-246 154-470l43-43 181 181 384-384 43 43-427 427Z';
  const icon = (path, size) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 -960 960 960" fill="currentColor"><path d="${path}"/></svg>`;
  const REST = [9, 17, 23, 14, 20, 8]; // the bars standing still
  const EDGE = 8; // closest to the window's edge
  const nameOf = (list, code) => list.find(([c]) => c === code)?.[1] ?? '';

  // Colours are WhatsApp's dark call screen, which is dark in both themes.
  const CSS = `
:host{all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important}
*{box-sizing:border-box}
[hidden]{display:none!important}
.root{font:400 14.5px/20px "Roboto Variable",Roboto,"Helvetica Neue",Helvetica,sans-serif;color:#e9edef;-webkit-font-smoothing:antialiased;user-select:none}
svg{display:block;flex:none}
button{all:unset;box-sizing:border-box;cursor:pointer;-webkit-tap-highlight-color:transparent}
.pop{position:absolute;pointer-events:auto;display:flex;align-items:center;height:52px;border-radius:14px;background:#232828;padding:0 14px 0 16px;box-shadow:0 2px 12px #0006}
.wave{flex:none;display:flex;align-items:center;gap:3px;height:24px;width:33px}
.wave b{width:3px;height:3px;border-radius:2px;background:#667072}
.live .wave b{background:#21c063}
.busy .wave b{height:6px;background:#8a9496;animation:pulse 1.4s ease-in-out infinite}
@keyframes pulse{50%{opacity:.3}}
.lang{display:flex;align-items:center;gap:7px;height:36px;border-radius:18px;padding:0 12px;margin:0 10px 0 8px;font-weight:500;white-space:nowrap}
.lang:hover{background:#2d3333}
.lang[aria-expanded=true]{background:#363c3c}
.swap{color:#9aa4a6}
.tri{margin-left:4px}
.off .lang{color:#9aa4a6}
.msg{color:#ffd279;max-width:260px;overflow:hidden;text-overflow:ellipsis}
.narrow .swap,.narrow .own{display:none}
.narrow .msg{max-width:calc(100vw - 180px);font-size:13px;line-height:16px;white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.sw{flex:none;width:38px;height:22px;border-radius:11px;background:#21c063;position:relative;transition:background-color .15s,box-shadow .15s}
.sw:before{content:'';position:absolute;inset:-9px -8px}
.sw:after{content:'';position:absolute;top:3px;left:19px;width:16px;height:16px;border-radius:50%;background:#0a1014;transition:all .15s}
.off .sw{background:none;box-shadow:inset 0 0 0 2px #8a9496}
.off .sw:after{left:4px;top:5px;width:12px;height:12px;background:#8a9496}
.talk{position:absolute;pointer-events:auto;width:340px;max-width:calc(100vw - 16px);max-height:min(38vh,260px);display:flex;flex-direction:column;justify-content:flex-end;overflow:hidden;background:#232828f2;border-radius:14px;padding:4px 14px 10px;box-shadow:0 2px 12px #0006}
.line{padding-top:8px;overflow-wrap:anywhere}
.line+.line{margin-top:8px;border-top:1px solid #3a4141}
.who{color:#9aa4a6;font-size:12px;line-height:16px}
.heard{color:#9aa4a6;font-size:13px;line-height:18px}
.said{line-height:20px}
.lost .said{color:#ffd279}
.ask{padding-top:8px}
.ask .q{color:#ffd279}
.picks{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.picks button{height:36px;border-radius:18px;padding:0 16px;background:#363c3c;font-weight:500}
.picks button:first-child{background:#21c063;color:#0a1014}
.picks button:focus-visible{outline:2px solid #e9edef;outline-offset:2px}
.menu{position:absolute;z-index:1;pointer-events:auto;width:264px;max-width:calc(100vw - 16px);background:#232828;border-radius:14px;padding:8px;box-shadow:0 2px 16px #0008;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#4a5252 transparent}
.item{width:100%;height:36px;border-radius:8px;display:flex;align-items:center;gap:7px;padding:0 10px}
.item:focus{background:#363c3c}
.short{padding:4px}
.short .item{height:26px}
.short hr{margin:4px 10px}
.short .head{padding:0 10px}
.tick{margin-left:auto;color:#21c063}
hr{border:0;border-top:1px solid #3a4141;margin:8px 10px}
.head{color:#9aa4a6;font-size:13px;padding:2px 10px 4px}
.keys button:focus{outline:2px solid #21c063;outline-offset:2px}
.keys .item:focus{outline-offset:-2px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
@media (prefers-reduced-motion:reduce){.busy .wave b{animation:none}.sw,.sw:after{transition:none}}
`;

  function mount(doc, { onSet, onPrice = () => {} }) {
    const win = doc.defaultView;
    const calm = win.matchMedia('(prefers-reduced-motion: reduce)');
    const host = doc.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${CSS}</style><div class="root"><div class="talk" role="group" aria-label="What was said" hidden><div class="lines"></div><div class="ask" role="alertdialog" aria-label="Which price?" hidden></div></div><div class="pop off" role="group" aria-label="Call translation">
<div class="wave" aria-hidden="true">${'<b></b>'.repeat(REST.length)}</div>
<button class="lang" aria-haspopup="menu" aria-expanded="false"><span class="cust"></span><span class="swap">${icon(SWAP, 18)}</span><span class="own"></span><span class="msg" hidden></span><svg class="tri" aria-hidden="true" width="10" height="5" viewBox="0 0 10 5" fill="currentColor"><path d="M0 0h10L5 5z"/></svg></button>
<button class="sw" role="switch" aria-checked="false" aria-label="Translate this call"></button>
</div><span class="sr" role="status"></span></div>`;
    const $ = (selector) => shadow.querySelector(selector);
    const root = $('.root');
    const pop = $('.pop');
    const lang = $('.lang');
    const toggle = $('.sw');
    const bars = [...shadow.querySelectorAll('.wave b')];

    let state = { on: false, status: 'off', problem: null, customerLang: 'hi', ownerLang: 'en', voice: 'female', words: true, lines: [], ask: null };
    const talk = $('.talk');
    let drawn = '';
    let spot = null; // where the pill's bottom centre goes, or null while it must not show
    let menu = null;
    let focusBefore = null;

    // --- voice animation ---
    let frame = 0;
    let heard = 0;
    let heardAt = 0;
    let loud = 0;
    let before = 0;
    let phase = 0;
    function draw(now) {
      frame = win.requestAnimationFrame(draw);
      const passed = Math.min(100, now - before);
      before = now;
      const target = now - heardAt < 300 ? heard : 0;
      loud += (target - loud) * (1 - Math.exp(-passed / (target > loud ? 60 : 220)));
      phase += (passed / 480) * (0.35 + 0.65 * loud); // slower while nobody speaks
      const talk = 0.14 + 0.86 * loud;
      bars.forEach((bar, i) => {
        const swing = Math.abs(Math.sin(phase * (3 + (i % 3)) + i * 1.3));
        bar.style.height = `${(4 + 20 * talk * swing * (1 - Math.abs(i - 2.5) / 5)).toFixed(1)}px`;
      });
    }
    function animate() {
      const live = pop.classList.contains('live');
      const run = live && !!spot && !calm.matches;
      if (run && !frame) {
        before = win.performance.now();
        frame = win.requestAnimationFrame(draw);
      } else if (!run) {
        win.cancelAnimationFrame(frame);
        frame = 0;
        bars.forEach((bar, i) => (bar.style.height = live ? `${REST[i]}px` : ''));
      }
    }

    // --- position ---
    function layout() {
      pop.style.visibility = talk.style.visibility = spot ? '' : 'hidden';
      if (!spot) return closeMenu();
      const { innerWidth: width, innerHeight: height } = win;
      pop.classList.remove('narrow');
      if (pop.offsetWidth > width - 2 * EDGE) pop.classList.add('narrow');
      const popWidth = pop.getBoundingClientRect().width; // not rounded, so the centre is exact
      const clamp = (value, size, room) => Math.max(EDGE, Math.min(value, room - size - EDGE));
      const popTop = clamp(spot.bottom - pop.offsetHeight, pop.offsetHeight, height);
      pop.style.left = `${clamp(spot.x - popWidth / 2, popWidth, width)}px`;
      pop.style.top = `${popTop}px`;
      placeTalk(popTop, clamp);
      if (!menu) return;
      menu.style.maxHeight = '';
      menu.classList.remove('short');
      const wanted = menu.offsetHeight;
      const popBottom = popTop + pop.offsetHeight;
      const above = popTop - 2 * EDGE;
      const below = height - popBottom - 2 * EDGE;
      const up = wanted <= above || above >= below;
      if (wanted <= Math.max(above, below)) {
        menu.style.top = `${up ? popTop - EDGE - wanted : popBottom + EDGE}px`;
      } else {
        // A small window: over the pill, and tighter.
        menu.classList.add('short');
        menu.style.maxHeight = `${height - 2 * EDGE}px`;
        menu.style.top = `${clamp(popBottom - menu.offsetHeight, menu.offsetHeight, height)}px`;
      }
      menu.style.left = `${clamp(spot.x - menu.offsetWidth / 2, menu.offsetWidth, width)}px`;
    }

    // --- what was said ---
    /** Above the pill, or under it where there is more room. */
    function placeTalk(popTop, clamp) {
      if (talk.hidden) return;
      const above = popTop - 2 * EDGE;
      const below = win.innerHeight - popTop - pop.offsetHeight - 2 * EDGE;
      const up = talk.offsetHeight <= above || above >= below;
      talk.style.visibility = Math.max(above, below) < 60 && !state.ask ? 'hidden' : '';
      talk.style.top = `${up ? Math.max(EDGE, popTop - EDGE - talk.offsetHeight) : popTop + pop.offsetHeight + EDGE}px`;
      talk.style.left = `${clamp(spot.x - talk.offsetWidth / 2, talk.offsetWidth, win.innerWidth)}px`;
    }
    const part = (name, text) => {
      const el = doc.createElement('div');
      el.className = name;
      el.textContent = text; // what people say is never markup
      return el;
    };
    function drawTalk() {
      const { lines, ask } = state;
      const now = JSON.stringify([lines, ask]);
      if (now === drawn) return;
      drawn = now;
      talk.hidden = !lines.length && !ask;
      $('.lines').replaceChildren(...lines.slice(-2).map((line) => {
        const el = doc.createElement('div');
        el.className = line.lost ? 'line lost' : 'line';
        el.append(part('who', line.who === 'me' ? 'You' : 'They'), part('heard', line.heard),
          part('said', line.said || (line.lost ? 'Not said' : '')));
        return el;
      }));
      const box = $('.ask');
      const hadFocus = box.contains(shadow.activeElement);
      box.hidden = !ask;
      if (ask) {
        const picks = doc.createElement('div');
        picks.className = 'picks';
        for (const value of [...ask.options, null]) {
          const button = doc.createElement('button');
          button.textContent = value === null ? "I'll say it again" : `₹${value.toLocaleString('en-IN')}`;
          button.addEventListener('click', () => onPrice({ id: ask.id, value }));
          picks.append(button);
        }
        box.replaceChildren(part('q', 'Which price did you mean?'), part('heard', ask.heard), picks);
        if (hadFocus) picks.firstChild.focus({ preventScroll: true });
      } else box.replaceChildren();
    }

    // --- language list ---
    function openMenu() {
      const own = nameOf(OWNER_LANGS, state.ownerLang);
      const item = (key, code, label, current) => {
        return `<button class="item" role="menuitemradio" tabindex="-1" aria-checked="${current}" data-key="${key}" data-code="${code}">${label}${current ? `<span class="tick">${icon(CHECK, 20)}</span>` : ''}</button>`;
      };
      menu = doc.createElement('div');
      menu.className = 'menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', 'Languages, voice and words');
      menu.innerHTML = `<div role="group" aria-label="They speak">${CUSTOMER_LANGS.map(([code, name]) =>
        item('customerLang', code, `${name}<span class="swap">${icon(SWAP, 16)}</span>${own}`, code === state.customerLang)).join('')}</div>
<hr><div role="group" aria-label="You speak"><div class="head" aria-hidden="true">You speak</div>${OWNER_LANGS.map(([code, name]) =>
        item('ownerLang', code, name, code === state.ownerLang)).join('')}</div>
<hr><div role="group" aria-label="Your voice"><div class="head" aria-hidden="true">Your voice</div>${VOICES.map(([code, name]) =>
        item('voice', code, name, code === state.voice)).join('')}</div>
<hr><div role="group" aria-label="What was said"><div class="head" aria-hidden="true">What was said</div>${[['true', 'Show'], ['false', 'Hide']].map(([code, name]) =>
        item('words', code, name, code === String(state.words))).join('')}</div>`;
      focusBefore = shadow.activeElement ?? doc.activeElement;
      root.prepend(menu);
      lang.setAttribute('aria-expanded', 'true');
      layout();
      (menu.querySelector('[aria-checked=true]') ?? menu.querySelector('.item')).focus();
    }
    function closeMenu(giveFocusBack = false) {
      if (!menu) return;
      menu.remove();
      menu = null;
      lang.setAttribute('aria-expanded', 'false');
      if (giveFocusBack) focusBefore?.focus?.({ preventScroll: true });
      focusBefore = null;
    }

    root.addEventListener('click', (e) => {
      const item = e.target.closest('.item');
      if (item) {
        const { key, code } = item.dataset;
        closeMenu(true);
        if (String(state[key]) !== code) onSet({ [key]: key === 'words' ? code === 'true' : code });
      } else if (e.target.closest('.lang')) {
        if (menu) closeMenu(true);
        else openMenu();
      } else if (e.target.closest('.sw')) {
        closeMenu();
        onSet({ on: !state.on });
      } else if (!e.target.closest('.menu')) closeMenu();
    });
    root.addEventListener('pointermove', (e) => {
      const item = e.target.closest('.item');
      if (item && item !== shadow.activeElement) item.focus({ preventScroll: true });
    });
    // A mouse press here must not take the focus out of WhatsApp's message box.
    root.addEventListener('mousedown', (e) => e.preventDefault());
    root.addEventListener('pointerdown', () => root.classList.remove('keys'));
    root.addEventListener('focusin', (e) => {
      if (!menu && e.target.matches(':focus-visible')) root.classList.add('keys');
    });
    root.addEventListener('keydown', (e) => {
      if (!menu) {
        if (!e.target.closest('.lang') || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
        e.preventDefault();
        return openMenu();
      }
      const items = [...menu.querySelectorAll('.item')];
      const at = items.indexOf(shadow.activeElement);
      let next;
      if (e.key === 'ArrowDown') next = items[(at + 1) % items.length];
      else if (e.key === 'ArrowUp') next = items.at(at <= 0 ? -1 : at - 1);
      else if (e.key === 'Home') next = items[0];
      else if (e.key === 'End') next = items.at(-1);
      else if (e.key === 'Escape' || e.key === 'Tab') closeMenu(true);
      else if (/^\p{L}$/u.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const starts = (el) => el.textContent.toLowerCase().startsWith(e.key.toLowerCase());
        next = [...items.slice(at + 1), ...items].find(starts);
      } else return;
      e.preventDefault();
      if (next) {
        root.classList.add('keys');
        next.focus();
      }
    });
    // WhatsApp's own shortcuts and click handlers listen further out.
    for (const type of ['keydown', 'keyup', 'keypress', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'wheel', 'touchstart', 'touchend', 'focusin', 'focusout']) {
      host.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
    }

    const onOutside = (e) => {
      if (menu && !e.composedPath().includes(host)) closeMenu();
    };
    const onEscape = (e) => {
      if (!menu || e.key !== 'Escape' || e.composedPath().includes(host)) return;
      e.stopImmediatePropagation();
      closeMenu(true);
    };
    win.addEventListener('pointerdown', onOutside, true);
    win.addEventListener('keydown', onEscape, true);
    // In full screen only the top layer shows.
    const onFullscreen = () => {
      const full = !!doc.fullscreenElement;
      host.popover = full ? 'manual' : null;
      if (full) host.showPopover();
    };
    win.addEventListener('resize', layout);
    doc.addEventListener('fullscreenchange', onFullscreen);
    calm.addEventListener('change', animate);
    // Outside <body>, whose content WhatsApp replaces.
    doc.documentElement.append(host);
    onFullscreen();

    function update(next) {
      state = { ...state, ...next };
      const live = state.on && state.status === 'live';
      pop.classList.toggle('off', !state.on);
      pop.classList.toggle('live', live);
      pop.classList.toggle('busy', state.on && !live && !state.problem);
      toggle.setAttribute('aria-checked', String(state.on));
      const customer = nameOf(CUSTOMER_LANGS, state.customerLang);
      const own = nameOf(OWNER_LANGS, state.ownerLang);
      $('.cust').textContent = customer;
      $('.own').textContent = own;
      $('.msg').textContent = $('.msg').title = state.problem ?? '';
      $('.msg').hidden = !state.problem;
      for (const part of ['.cust', '.swap', '.own']) lang.querySelector(part).hidden = !!state.problem;
      lang.setAttribute('aria-label', `${state.problem ? `${state.problem}. ` : ''}Languages: ${customer} and ${own}`);
      if ($('.sr').textContent !== (state.problem ?? '')) $('.sr').textContent = state.problem ?? '';
      drawTalk();
      layout();
      animate();
    }

    update({});
    return {
      host,
      update,
      level(value) {
        heard = Math.max(0, Math.min(1, value));
        heardAt = win.performance.now();
      },
      /** The point under the middle of the pill's bottom edge, or null to hide the popup. */
      place(point) {
        if (point?.x === spot?.x && point?.bottom === spot?.bottom) return;
        spot = point;
        layout();
        animate();
      },
      isOpen: () => !!menu,
      remove() {
        win.cancelAnimationFrame(frame);
        win.removeEventListener('pointerdown', onOutside, true);
        win.removeEventListener('keydown', onEscape, true);
        win.removeEventListener('resize', layout);
        doc.removeEventListener('fullscreenchange', onFullscreen);
        calm.removeEventListener('change', animate);
        host.remove();
      },
    };
  }

  globalThis.TcPopup = { mount };
})();
