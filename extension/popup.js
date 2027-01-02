// Draws the call popup (status card, settings, subtitles, conversation panel) into a document. No audio or network here.

const CUSTOMER_LANGS = [['hi', 'Hindi'], ['ta', 'Tamil'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['mr', 'Marathi'], ['bn', 'Bengali'], ['gu', 'Gujarati'], ['pa', 'Punjabi'], ['od', 'Odia']];
const OWNER_LANGS = [['en', 'English'], ['te', 'Telugu']];
const VOICES = [['female', 'Female'], ['male', 'Male']]; // the voice the customer hears for the owner
// Sarvam translates. This one can be switched on instead for a single call, where the translator has both keys.
const BACKUP_MODEL = 'gemini-live-1';

(() => {
  const SWAP = 'M273-160 80-353l193-193 42 42-121 121h316v60H194l121 121-42 42Zm414-254-42-42 121-121H450v-60h316L645-758l42-42 193 193-193 193Z';
  const CHECK = 'M378-246 154-470l43-43 181 181 384-384 43 43-427 427Z';
  const icon = (path, size) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 -960 960 960" fill="currentColor"><path d="${path}"/></svg>`;
  const REST = [9, 17, 23, 14, 20, 8]; // the bars standing still
  const EDGE = 8; // closest to the window's edge
  const CARD = 420; // the card's width, where the window has room
  const PANEL = 340;
  const PANEL_WINDOW = { width: 700, floor: 320 }; // the narrowest window, and highest call buttons, with room for the whole conversation
  const SPEAKING = 900; // ms the status goes on naming a speaker after their last loud moment
  const line = (path, size = 17) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  const EXPAND = 'M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7';
  const CLOSE = 'M6 6l12 12M18 6L6 18';
  const CAPTIONS_MIN = 60; // less room than this shows no subtitles
  /** Sarvam's part in rupees and Gemini's in dollars, as each is billed. */
  const money = ({ inr, usd }) =>
    [inr > 0 && `₹${inr.toFixed(2)}`, usd > 0 && `~$${usd.toFixed(usd < 1 ? 3 : 2)}`].filter(Boolean).join(' + ');
  const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  const mb = (bytes) => bytes >= 1024 ** 3 ? gb(bytes) : `${Math.round(bytes / 1024 ** 2)} MB`;
  /** How this computer is doing, in the words of the row and of its own view. */
  const health = ({ slow, lineMs }) => slow ? 'Busy. Translation is slow' : lineMs ? `Running well · about ${(lineMs / 1000).toFixed(1)} s a line` : 'Ready';
  /** Safely renders "This computer" stats using DOM APIs instead of innerHTML. */
  function renderComputerStats(doc, container, { memory, cpu, disk, downloads }) {
    const frag = doc.createDocumentFragment();
    const appendRow = (name, value, under = '') => {
      const div = doc.createElement('div');
      div.className = 'stat';
      const span = doc.createElement('span');
      span.textContent = name;
      if (under) {
        const small = doc.createElement('small');
        small.textContent = under;
        span.append(small);
      }
      const em = doc.createElement('em');
      em.textContent = value;
      div.append(span, em);
      frag.append(div);
    };
    const appendMeter = (name, value, share) => {
      appendRow(name, value);
      const meter = doc.createElement('div');
      meter.className = 'meter';
      meter.setAttribute('aria-hidden', 'true');
      const fill = doc.createElement('i');
      fill.style.width = `${Math.max(1, Math.min(100, share)).toFixed(0)}%`;
      meter.append(fill);
      frag.append(meter);
    };
    const missing = downloads.filter((d) => !d.bytes).map((d) => d.name);
    appendMeter('Memory', `${(memory.used / 1024 ** 3).toFixed(1)} of ${Math.round(memory.total / 1024 ** 3)} GB`, (memory.used / memory.total) * 100);
    appendMeter('Processor', `${cpu}%`, cpu);
    appendMeter('Disk', `${gb(disk.used)} · ${Math.round(disk.free / 1024 ** 3)} GB free`, (disk.used / (disk.used + disk.free)) * 100);
    appendRow('Downloaded', missing.length ? 'Not all' : 'All ✓', downloads.map((d) => `${d.name} ${mb(d.bytes)}`).join(', '));
    container.replaceChildren(frag);
  }
  const nameOf = (list, code) => list.find(([c]) => c === code)?.[1] ?? '';

  // Colours are WhatsApp's dark call screen, which is dark in both themes.
  const FONT = '"Roboto Variable",Roboto,"Helvetica Neue",Helvetica,sans-serif';
  const CSS = `
:host{all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important}
*{box-sizing:border-box}
[hidden]{display:none!important}
.root{font:400 14.5px/20px ${FONT};color:#e9edef;-webkit-font-smoothing:antialiased;user-select:none}
svg{display:block;flex:none}
button{all:unset;box-sizing:border-box;cursor:pointer;-webkit-tap-highlight-color:transparent}
.pop{position:absolute;pointer-events:auto;display:flex;align-items:center;gap:12px;min-height:68px;padding:10px 16px 10px 12px;border-radius:20px;background:#232828;box-shadow:0 6px 24px #0007}
.badge{flex:none;width:44px;height:44px;border-radius:22px;display:flex;align-items:center;justify-content:center;background:#2e3434;color:#7d888a}
.wave{display:flex;align-items:center;gap:3px;height:24px}
.wave b{width:3px;height:3px;border-radius:2px;background:currentColor}
.live .badge{background:#1b332a;color:#21c063}
.live[data-who=owner] .badge{background:#123a2a}
.live[data-who=customer] .badge{background:#0f3340;color:#53bdeb}
.busy .wave b{height:8px;background:#9aa4a6;animation:pulse 1.4s ease-in-out infinite}
.warn .badge{background:#3d3320;color:#ffd279}
@keyframes pulse{50%{opacity:.3}}
.info{flex:1;min-width:0;display:flex;flex-direction:column;align-items:flex-start;gap:2px}
.lang{display:flex;align-items:center;gap:6px;max-width:100%;border-radius:8px;font-size:15.5px;font-weight:500;white-space:nowrap}
.lang:hover{background:#2e3434;box-shadow:0 0 0 4px #2e3434}
.prefix,.cust,.own{overflow:hidden;text-overflow:ellipsis}
.swap,.tri{color:#a3adaf}
.tri{transition:transform .15s}
.lang[aria-expanded=true] .tri{transform:rotate(180deg)}
.status{display:flex;align-items:baseline;gap:4px;max-width:100%;font-size:13px;line-height:17px;color:#a3adaf}
.live .status{color:#21c063}
.live[data-who=customer] .status{color:#53bdeb}
.warn .status{color:#ffd279}
.state,.msg{min-width:0}
.state{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.msg{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.cost{flex:none;font-variant-numeric:tabular-nums;white-space:nowrap}
.state~.cost:before{content:'·';margin-right:4px}
.warn .cost{display:none}
.round{flex:none;width:34px;height:34px;border-radius:17px;display:flex;align-items:center;justify-content:center;background:#2e3434}
.round:hover{background:#3a4141}
.cc{font-size:11px;font-weight:700;color:#a3adaf}
.cc[aria-pressed=true]{background:#e9edef;color:#0b1014}
.sw{flex:none;width:44px;height:26px;border-radius:13px;background:#21c063;position:relative;transition:background-color .15s,box-shadow .15s}
.sw:before{content:'';position:absolute;inset:-9px -6px}
.sw:after{content:'';position:absolute;top:3px;left:21px;width:20px;height:20px;border-radius:50%;background:#0b1014;transition:all .15s}
.off .sw{background:none;box-shadow:inset 0 0 0 2px #8a9496}
.off .sw:after{left:6px;top:6px;width:14px;height:14px;background:#8a9496}
.narrow{gap:8px;padding:10px 12px 10px 10px}
.narrow .badge{width:36px;height:36px;border-radius:18px}
.narrow .swap,.narrow .own,.narrow .cost,.narrow .expand,.narrow .prefix{display:none}
.narrow .lang{font-size:14px}
.tiny .badge{display:none}
.docked{gap:10px;border-radius:18px 18px 0 0;background:#111619;border-bottom:1px solid #2a3236;box-shadow:none}
.docked .badge,.docked .cc{display:none}
.docked{padding-left:16px;padding-right:12px}
.captions{position:absolute}
.menu{position:absolute;z-index:1;pointer-events:auto;width:380px;max-width:calc(100vw - 16px);background:#232828;border-radius:20px;padding:16px;display:flex;flex-direction:column;gap:12px;box-shadow:0 8px 32px #0009;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#4a5252 transparent}
.menu>*{flex:none}
.head{color:#a3adaf;font-size:13px;line-height:18px}
.chips{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:8px}
.chips .item{height:40px;border-radius:12px;background:#2e3434;display:flex;align-items:center;justify-content:center;font-size:14px;text-align:center}
.chips .item[aria-checked=true]{background:#103d2b;box-shadow:inset 0 0 0 1.5px #21c063;color:#d9fdd3;font-weight:500}
.seg{display:flex;align-items:center;justify-content:space-between;gap:12px}
.seg>div{display:flex;background:#0b1014;border-radius:12px;padding:3px}
.seg .item{min-width:88px;height:32px;border-radius:9px;text-align:center;line-height:32px;font-size:14px;color:#a3adaf}
.seg .item[aria-checked=true]{background:#4a5353;color:#e9edef;font-weight:500}
.backup{display:flex;align-items:center;justify-content:space-between;gap:12px;border-radius:8px}
.backup small{display:block;font-size:12.5px;line-height:17px;color:#a3adaf}
.backup i{flex:none;width:44px;height:26px;border-radius:13px;position:relative;box-shadow:inset 0 0 0 2px #8a9496}
.backup i:after{content:'';position:absolute;left:6px;top:6px;width:14px;height:14px;border-radius:50%;background:#8a9496}
.backup[aria-checked=true] i{background:#21c063;box-shadow:none}
.backup[aria-checked=true] i:after{left:21px;top:3px;width:20px;height:20px;background:#0b1014}
.backup[aria-disabled=true]{color:#6f797b;cursor:default}
.backup[aria-disabled=true] small{color:#6f797b}
.item[aria-disabled=true]{color:#6f797b;cursor:default}
.item:focus{filter:brightness(1.3)}
.chips .item:hover:not([aria-disabled=true]):not([aria-checked=true]){background:#3a4141}
hr{border:0;border-top:1px solid #3a4141;margin:0;width:100%}
.pc{display:flex;align-items:center;justify-content:space-between;gap:12px;border-radius:8px}
.pc small,.stat small{display:block;font-size:12.5px;line-height:17px;color:#a3adaf}
.stat{display:flex;justify-content:space-between;gap:12px;margin-bottom:6px}
.stat em{font-style:normal;white-space:nowrap;font-variant-numeric:tabular-nums;color:#c3ced0}
.meter{height:6px;border-radius:3px;background:#1d3a2e;overflow:hidden;margin-bottom:12px}
.meter i{display:block;height:100%;border-radius:3px;background:#21c063}
.slow .meter{background:#3d3320}
.slow .meter i{background:#ffd279}
.short{padding:10px;gap:6px}
.short .chips{gap:4px;margin-top:4px}
.short .chips .item{height:28px;font-size:13px}
.short .seg .item{height:26px;line-height:26px;min-width:72px}
.keys button:focus{outline:2px solid #21c063;outline-offset:2px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
@media (prefers-reduced-motion:reduce){.busy .wave b{animation:none}.sw,.sw:after,.tri{transition:none}}
`;

  // The subtitles have their own closed shadow root: WhatsApp's page can't read what was said.
  const CAPTION_CSS = `
.box{display:flex;flex-direction:column;font:400 16px/22px ${FONT};color:#e9edef;-webkit-font-smoothing:antialiased}
.caps{display:flex;flex-direction:column;justify-content:flex-end;gap:8px;overflow:hidden}
.row{flex:none;max-width:85%;border-radius:14px;padding:8px 12px 9px;background:#2a3236f2;overflow-wrap:anywhere}
.customer{align-self:flex-start;border-top-left-radius:4px}
.owner{align-self:flex-end;border-top-right-radius:4px;background:#005c4bf2}
.who{font-size:12px;font-weight:500;line-height:16px;color:#53bdeb}
.owner .who{color:#8fdcc0}
.sub,.note{font-size:13.5px;line-height:19px;color:#c3ced0}
.row.warn{background:#3d3320f2}
.warn .who,.warn .note{color:#ffd279}
.foot,.empty{display:none}
.panel{height:100%;background:#111619;border-radius:0 0 18px 18px;overflow:hidden;pointer-events:auto}
.panel .caps{flex:1;min-height:0;justify-content:flex-start;overflow-y:auto;overscroll-behavior:contain;padding:12px;scrollbar-width:thin;scrollbar-color:#4a5252 transparent}
.panel .caps>.row:first-child{margin-top:auto}
.panel .empty{display:block;margin:auto;padding:0 24px;text-align:center;font-size:13.5px;color:#a3adaf}
.panel .empty[hidden]{display:none}
.panel .caps:empty{display:none}
.panel .foot{display:block;flex:none;padding:10px 16px;border-top:1px solid #2a3236;font-size:12.5px;line-height:17px;color:#a3adaf}
`;
  const WHY = {
    owner: { failed: 'Say it another way.', voice: 'The voice failed. Say it again.' },
    customer: { failed: 'Not translated. Ask them again.', voice: 'The voice failed. Ask them again.' },
  };

  /** What one line of the subtitles says. The owner reads their own language first. */
  function words({ who, heard, said, back, problem }) {
    const name = who === 'owner' ? 'You' : 'Customer';
    const lost = problem === 'failed' || problem === 'voice';
    const why = WHY[who][problem];
    // Not translated back: what was spoken is shown as it is. Nothing yet while that is still on its way.
    const under = who === 'owner' ? back !== undefined && (back || said) && `Customer hears: “${back || said}”`
      : said && said !== heard ? heard : '';
    return {
      name: lost ? `${name} · ${who === 'owner' ? 'not said' : 'missed'}` : name,
      warn: !!why,
      note: why,
      main: who === 'owner' || lost || !said ? heard : said,
      sub: lost ? '' : under,
    };
  }

  function mount(doc, { onSet }) {
    const win = doc.defaultView;
    const calm = win.matchMedia('(prefers-reduced-motion: reduce)');
    const host = doc.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${CSS}</style><div class="root"><div class="pop off" role="group" aria-label="Call translation">
<div class="badge" aria-hidden="true"><div class="wave">${'<b></b>'.repeat(REST.length)}</div></div>
<div class="info"><button class="lang" aria-haspopup="menu" aria-expanded="false"><span class="prefix">Customer speaks</span><span class="cust"></span><span class="swap">${icon(SWAP, 16)}</span><span class="own"></span><span class="tri">${line('M6 9l6 6 6-6', 16)}</span></button>
<div class="status"><span class="state"></span><span class="msg" hidden></span><span class="cost" title="Spent on this call so far, before tax. The dollar part, for Gemini, is an estimate." hidden></span></div></div>
<button class="round expand" aria-label="Whole conversation" aria-pressed="false" hidden>${line(EXPAND)}</button>
<button class="round cc" aria-label="Subtitles" aria-pressed="true" hidden>CC</button>
<button class="sw" role="switch" aria-checked="false" aria-label="Translate this call"></button>
</div><span class="sr" role="status"></span></div>`;
    const $ = (selector) => shadow.querySelector(selector);
    const root = $('.root');
    const pop = $('.pop');
    const lang = $('.lang');
    const toggle = $('.sw');
    const cc = $('.cc');
    const expand = $('.expand');
    const captionHost = doc.createElement('div');
    captionHost.className = 'captions';
    const captionRoot = captionHost.attachShadow({ mode: 'closed' });
    captionRoot.innerHTML = `<style>${CAPTION_CSS}</style><div class="box"><div class="caps" role="log" aria-live="off" aria-label="Subtitles" tabindex="-1"></div><div class="empty">What you both say shows here.</div><div class="foot">Not saved. Cleared when translation goes off.</div></div>`;
    const caps = captionRoot.querySelector('.caps');
    const box = captionRoot.querySelector('.box');
    let expanded = false; // the whole conversation, down the side
    let docked = false; // expanded, and the window has room for it
    let readAt = null; // where in the conversation someone is reading, when not at its end
    let speaking = null; // 'owner' or 'customer', while one of them is heard
    let speakingTimer = 0;
    root.append(captionHost);
    let shown = false; // whether any caption lines are currently rendered
    let lastExpanded = null;
    const rowCache = new Map(); // line.id -> { sig, el }
    const bars = [...shadow.querySelectorAll('.wave b')];

    let state = { on: false, status: 'off', problem: null, customerLang: 'hi', ownerLang: 'en', voice: 'female', backup: false };
    let spot = null; // where the pill's bottom centre goes, or null while it must not show
    let menu = null;
    let computerOpen = false; // the settings are showing "This computer"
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
    // The panel stops at the card's own lower edge, so the call's buttons under it stay free.
    const roomForPanel = () => !!spot && !spot.under && win.innerWidth >= PANEL_WINDOW.width && spot.bottom >= PANEL_WINDOW.floor;
    const panelArea = () => ({ left: win.innerWidth - PANEL - EDGE, right: win.innerWidth - EDGE, top: EDGE, bottom: Math.min(spot.bottom, win.innerHeight - EDGE) });

    function layout() {
      pop.style.visibility = spot ? '' : 'hidden';
      if (!spot) {
        captionHost.hidden = true;
        return closeMenu();
      }
      const { innerWidth: width, innerHeight: height } = win;
      const clamp = (value, size, room) => Math.max(EDGE, Math.min(value, room - size - EDGE));
      // A menu or dialog of WhatsApp's down that side puts the conversation away until it closes.
      docked = expanded && roomForPanel() && !spot.crowded;
      const popWidth = docked ? PANEL : Math.min(CARD, width - 2 * EDGE);
      pop.classList.toggle('docked', docked);
      pop.classList.toggle('narrow', !docked && popWidth < CARD);
      pop.classList.toggle('tiny', popWidth < 280);
      pop.style.width = `${popWidth}px`;
      expand.hidden = !state.on || !roomForPanel();
      const popLeft = docked ? width - popWidth - EDGE : clamp(spot.x - popWidth / 2, popWidth, width);
      const popTop = docked ? EDGE : clamp(spot.bottom - pop.offsetHeight, pop.offsetHeight, height);
      pop.style.left = `${popLeft}px`;
      pop.style.top = `${popTop}px`;
      placeCaptions(popTop, width, height);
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
        // A small window: over the card, and tighter.
        menu.classList.add('short');
        menu.style.maxHeight = `${height - 2 * EDGE}px`;
        menu.style.top = `${clamp(popBottom - menu.offsetHeight, menu.offsetHeight, height)}px`;
      }
      menu.style.left = `${clamp(popLeft + popWidth / 2 - menu.offsetWidth / 2, menu.offsetWidth, width)}px`;
    }

    // --- subtitles ---
    /**
     * Over the card, away from the call's buttons, or under it where the card itself sits under the call.
     * At most half the window; the oldest words are cut first. Expanded, they fill the side under the card and scroll.
     */
    function placeCaptions(popTop, width, height) {
      const popBottom = popTop + pop.offsetHeight;
      if (!captionHost.hidden && box.classList.contains('panel')) {
        readAt = caps.scrollHeight - caps.scrollTop - caps.clientHeight < 40 ? null : caps.scrollTop;
      }
      box.classList.toggle('panel', docked);
      if (docked) {
        const floor = panelArea().bottom;
        captionHost.hidden = !!menu || !!spot.quiet;
        Object.assign(captionHost.style, { width: `${PANEL}px`, left: `${width - PANEL - EDGE}px`, top: `${popBottom}px`, bottom: '', height: `${floor - popBottom}px` });
        caps.style.maxHeight = '';
        if (!captionHost.hidden) caps.scrollTop = readAt ?? caps.scrollHeight;
        return;
      }
      captionHost.style.height = '';
      const up = !spot.under;
      const room = Math.min(height / 2, up ? popTop - 2 * EDGE : height - popBottom - 2 * EDGE);
      captionHost.hidden = !shown || !!menu || !!spot.quiet || room < CAPTIONS_MIN;
      if (captionHost.hidden) return;
      const wide = Math.min(520, width - 2 * EDGE);
      captionHost.style.width = `${wide}px`;
      captionHost.style.left = `${Math.max(EDGE, Math.min(spot.x - wide / 2, width - wide - EDGE))}px`;
      captionHost.style.top = up ? '' : `${popBottom + EDGE}px`;
      captionHost.style.bottom = up ? `${height - popTop + EDGE}px` : '';
      caps.style.maxHeight = `${room}px`;
    }
    function fillRow(row, line) {
      const { name, warn, main, sub, note } = words(line);
      row.className = `row ${line.who}${warn ? ' warn' : ''}`;
      const children = [];
      for (const [part, text] of [['who', name], ['main', main], ['sub', sub], ['note', note]]) {
        if (!text) continue;
        const el = doc.createElement('div');
        el.className = part;
        el.textContent = text;
        if (part !== 'who') el.dir = 'auto';
        children.push(el);
      }
      row.replaceChildren(...children);
    }

    function drawCaptions() {
      const all = state.on && state.captions !== false ? state.lines ?? [] : [];
      const lines = expanded ? all : all.slice(-3);
      captionRoot.querySelector('.empty').hidden = lines.length > 0;
      shown = lines.length > 0;
      // Someone reading further up is left there.
      const following = caps.scrollHeight - caps.scrollTop - caps.clientHeight < 40;
      const keep = new Set(lines.map((l) => l.id));
      let changed = false;
      for (const [id, entry] of rowCache) {
        if (!keep.has(id)) {
          entry.el.remove();
          rowCache.delete(id);
          changed = true;
        }
      }
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const sig = `${line.who}\0${line.heard ?? ''}\0${line.said ?? ''}\0${line.back === undefined ? '0' : `1${line.back}`}\0${line.problem ?? ''}`;
        let entry = rowCache.get(line.id);
        if (!entry) {
          const el = doc.createElement('div');
          fillRow(el, line);
          entry = { sig, el };
          rowCache.set(line.id, entry);
          changed = true;
        } else if (entry.sig !== sig) {
          fillRow(entry.el, line);
          entry.sig = sig;
          changed = true;
        }
        if (caps.children[i] !== entry.el) {
          caps.insertBefore(entry.el, caps.children[i] ?? null);
          changed = true;
        }
      }
      if (changed && following) caps.scrollTop = caps.scrollHeight;
    }

    // --- status ---
    /** The one line under the languages: what is happening to the call now. */
    function drawStatus() {
      const live = state.on && state.status === 'live';
      const who = live && !state.problem ? speaking : null;
      pop.dataset.who = who ?? '';
      const text = !state.on ? 'Translation is off' : !live ? 'Connecting…'
        : who === 'owner' ? 'You are speaking' : who === 'customer' ? 'Customer is speaking' : 'Listening';
      $('.state').textContent = state.problem ? '' : text;
      $('.state').hidden = !!state.problem;
      $('.cost').textContent = state.cost ? money(state.cost) : '';
      $('.cost').hidden = !state.cost;
    }

    // --- settings ---
    function openMenu() {
      focusBefore = shadow.activeElement ?? doc.activeElement;
      menu = doc.createElement('div');
      menu.className = 'menu';
      menu.setAttribute('role', 'menu');
      fillMenu();
      root.prepend(menu);
      lang.setAttribute('aria-expanded', 'true');
      layout();
      (menu.querySelector('[aria-checked=true]') ?? menu.querySelector('.item')).focus();
    }
    /** The settings, or "This computer" in their place. */
    function fillMenu() {
      if (computerOpen && state.computer) {
        menu.setAttribute('aria-label', 'This computer');
        menu.innerHTML = `<button class="item pc" role="menuitem" tabindex="-1" data-key="computer" data-code="back"><span>‹ This computer<small class="health"></small></span></button><div class="stats"></div>`;
        return drawComputer();
      }
      computerOpen = false;
      const item = (key, code, label, current, why = '') =>
        `<button class="item" role="menuitemradio" tabindex="-1" aria-checked="${current}"${why ? ` aria-disabled="true" aria-label="${label}, ${why.toLowerCase()}" title="${why}"` : ''} data-key="${key}" data-code="${code}">${label}</button>`;
      const choice = (key, title, list) => `<div class="seg" role="group" aria-label="${title}"><span aria-hidden="true">${title}</span><div>${list.map(([code, name]) =>
        item(key, code, name, code === state[key])).join('')}</div></div>`;
      // The other translator is offered only where the program has both keys.
      const two = !state.noKey?.includes('sarvam') && !state.noKey?.includes(BACKUP_MODEL);
      const odia = state.customerLang === 'od';
      const premium = state.tiers && state.backup && !odia;
      const label = state.tiers ? 'Premium · Gemini Live 1' : 'Use backup translator';
      const detail = state.tiers
        ? (premium ? 'Experimental. Audio goes to Google.' : 'Experimental. Premium sends audio to Google.')
        : 'This call only. Costs over twice as much.';
      const backup = !two ? '' : `<hr><button class="item backup" role="menuitemcheckbox" tabindex="-1" aria-checked="${state.backup && !odia}"${odia ? ' aria-disabled="true"' : ''} data-key="backup" data-code="backup"><span>${label}<small>${odia ? 'Not for Odia.' : detail}</small></span><i aria-hidden="true"></i></button>`;
      menu.setAttribute('aria-label', 'Languages and voice');
      const computer = !state.computer ? '' : `<hr><button class="item pc" role="menuitem" tabindex="-1" data-key="computer" data-code="open"><span>This computer<small class="health">${health(state.computer)}</small></span><span aria-hidden="true">›</span></button>`;
      menu.classList.remove('slow');
      menu.innerHTML = `<div role="group" aria-label="Customer speaks"><div class="head" aria-hidden="true">Customer speaks</div><div class="chips">${CUSTOMER_LANGS.map(([code, name]) =>
        item('customerLang', code, name, code === state.customerLang, premium && code === 'od' ? 'Switch to Economy first' : state.unavailable?.includes(code) ? 'Not available' : '')).join('')}</div></div>
<hr>${choice('ownerLang', 'You speak', OWNER_LANGS)}${choice('voice', 'Your voice', VOICES)}${backup}${computer}`;
    }
    /** The figures change while they are looked at, and the focus stays where it is. */
    function drawComputer() {
      if (!menu || !state.computer) return;
      menu.querySelector('.health').textContent = health(state.computer);
      const stats = menu.querySelector('.stats');
      if (!stats) return;
      menu.classList.toggle('slow', !!state.computer.slow);
      renderComputerStats(doc, stats, state.computer);
    }
    function closeMenu(giveFocusBack = false) {
      if (!menu) return;
      menu.remove();
      menu = null;
      computerOpen = false;
      lang.setAttribute('aria-expanded', 'false');
      layout();
      if (giveFocusBack) focusBefore?.focus?.({ preventScroll: true });
      focusBefore = null;
    }

    root.addEventListener('click', (e) => {
      const item = e.target.closest('.item');
      if (item) {
        if (item.getAttribute('aria-disabled') === 'true') return;
        const { key, code } = item.dataset;
        if (key === 'computer') {
          computerOpen = code === 'open';
          fillMenu();
          layout();
          return menu.querySelector(computerOpen ? '.pc' : '[data-code=open]')?.focus({ preventScroll: true });
        }
        closeMenu(true);
        if (key === 'backup') onSet({ backup: !state.backup });
        else if (state[key] !== code) onSet({ [key]: code });
      } else if (e.target.closest('.lang')) {
        if (menu) closeMenu(true);
        else openMenu();
      } else if (e.target.closest('.expand')) {
        closeMenu();
        expanded = !expanded;
        readAt = null; // it opens at the newest line
        // The conversation is its subtitles.
        if (expanded && state.captions === false) onSet({ captions: true });
        update({});
      } else if (e.target.closest('.cc')) {
        closeMenu();
        onSet({ captions: state.captions === false });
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
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = items[(at + 1) % items.length];
      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = items.at(at <= 0 ? -1 : at - 1);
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
      pop.classList.toggle('live', live && !state.problem);
      pop.classList.toggle('warn', !!state.problem);
      pop.classList.toggle('busy', state.on && !live && !state.problem);
      toggle.setAttribute('aria-checked', String(state.on));
      cc.hidden = !state.on;
      cc.setAttribute('aria-pressed', String(state.captions !== false));
      if (!state.on) expanded = false;
      expand.setAttribute('aria-pressed', String(expanded));
      expand.setAttribute('aria-label', expanded ? 'Back to the small card' : 'Whole conversation');
      if (lastExpanded !== expanded) {
        lastExpanded = expanded;
        expand.innerHTML = line(expanded ? CLOSE : EXPAND);
      }
      drawCaptions();
      const customer = nameOf(CUSTOMER_LANGS, state.customerLang);
      const own = nameOf(OWNER_LANGS, state.ownerLang);
      $('.cust').textContent = customer;
      $('.own').textContent = own;
      // Off, the card asks to check the customer's language. On, it shows both.
      $('.prefix').hidden = state.on;
      $('.swap').style.display = $('.own').style.display = state.on ? '' : 'none';
      $('.msg').textContent = $('.msg').title = state.problem ?? '';
      $('.msg').hidden = !state.problem;
      lang.setAttribute('aria-label', `${state.problem ? `${state.problem}. ` : ''}Languages: ${customer} and ${own}`);
      if ($('.sr').textContent !== (state.problem ?? '')) $('.sr').textContent = state.problem ?? '';
      drawStatus();
      if (menu && next.computer !== undefined) {
        // It went away with the connection: back to the settings.
        if (computerOpen && !state.computer) fillMenu();
        else drawComputer();
      }
      layout();
      animate();
    }

    update({});
    return {
      host,
      update,
      level(value, who) {
        heard = Math.max(0, Math.min(1, value));
        heardAt = win.performance.now();
        if (who !== 'owner' && who !== 'customer') return;
        win.clearTimeout(speakingTimer);
        speakingTimer = win.setTimeout(() => {
          speaking = null;
          drawStatus();
        }, SPEAKING);
        if (speaking === who) return;
        speaking = who;
        drawStatus();
      },
      /** The point under the middle of the pill's bottom edge, or null to hide the popup. */
      place(point) {
        if (['x', 'bottom', 'under', 'quiet', 'crowded'].every((key) => point?.[key] === spot?.[key]) && !point === !spot) return;
        spot = point;
        layout();
        animate();
      },
      isOpen: () => !!menu,
      /** Where the whole conversation is, or would be, while it is asked for. */
      panel: () => (expanded && roomForPanel() ? panelArea() : null),
      remove() {
        win.cancelAnimationFrame(frame);
        win.clearTimeout(speakingTimer);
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
