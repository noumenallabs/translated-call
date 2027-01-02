// Draws the call popup (the card on the call, its sheet, subtitles, conversation panel) into a document. No audio or
// network here. It looks like WhatsApp: dark on the call, and beside the chats the panel follows WhatsApp's theme.

const CUSTOMER_LANGS = [['hi', 'Hindi'], ['ta', 'Tamil'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['mr', 'Marathi'], ['bn', 'Bengali'], ['gu', 'Gujarati'], ['pa', 'Punjabi'], ['od', 'Odia']];
const OWNER_LANGS = [['en', 'English'], ['te', 'Telugu']];
const VOICES = [['female', 'Female'], ['male', 'Male']]; // the voice the customer hears for the owner
const OWN_NAMES = { hi: 'हिन्दी', ta: 'தமிழ்', kn: 'ಕನ್ನಡ', ml: 'മലയാളം', mr: 'मराठी', bn: 'বাংলা', gu: 'ગુજરાતી', pa: 'ਪੰਜਾਬੀ', od: 'ଓଡ଼ିଆ' };
// Sarvam translates. This one can be switched on instead for a single call, where the translator has both keys.
const BACKUP_MODEL = 'gemini-live-1';

(() => {
  const REST = [9, 17, 23, 14, 20, 8]; // the bars standing still
  const CARD_HEIGHT = 80; // one height for every state, so that nothing above it jumps
  const EDGE = 8; // closest to the window's edge
  const CARD = 420; // the card's width, where the window has room
  const PANEL = 340;
  const PANEL_WINDOW = { width: 700, floor: 320 }; // the narrowest window, and highest call buttons, with room for the whole conversation
  const SPEAKING = 900; // ms the status goes on naming a speaker after their last loud moment
  const line = (path, size = 20) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  // Line icons on a 24 grid, the same family as the voice messages'.
  const EXPAND = 'M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7';
  const CLOSE = 'M6 6l12 12M18 6L6 18';
  const DOWN = 'M7 10l5 5 5-5';
  const NEXT = 'M9 6l6 6-6 6';
  const BACK = 'M15 6l-6 6 6 6';
  const CHECK = 'M5 12.5l4.5 4.5L19 7';
  const ALERT = 'M12 3.5l9 16H3zM12 10v4M12 17v.1';
  const MIC = 'M12 3.5a3 3 0 0 0-3 3V11a3 3 0 0 0 6 0V6.5a3 3 0 0 0-3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21';
  const TRANSLATE = 'M4 6h9M8.5 4v2M11 6c-1 4-3.5 6.5-7 8M6 9c1.5 2.5 3.5 4 6 5M12.5 20l4-9 4 9M14 17h5';
  const CC = 'M4 6h16v12H4zM10.5 10.5a2 2 0 1 0 0 3M17 10.5a2 2 0 1 0 0 3';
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
  const escape = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const nameOf = (list, code) => list.find(([c]) => c === code)?.[1] ?? '';

  // Colours and shapes are WhatsApp's: its dark call screen, which is dark in both themes.
  const FONT = '"Roboto Variable",Roboto,"Helvetica Neue",Helvetica,sans-serif';
  const DARK = '--panel:#1d1f1f;--tint:#2e2f2f;--hover:rgba(255,255,255,.1);--text:#fafafa;--soft:rgba(255,255,255,.6);--action:#21c063;--brand:#21c063;--on:#0a0a0a;--line:rgba(255,255,255,.1);--warn:#ffd279';
  const CSS = `
:host{all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;${DARK}}
*{box-sizing:border-box}
[hidden]{display:none!important}
.root{font:400 14.2px/20px ${FONT};color:var(--text);-webkit-font-smoothing:antialiased;user-select:none}
svg{display:block;flex:none}
button{all:unset;box-sizing:border-box;cursor:pointer;-webkit-tap-highlight-color:transparent}
.pop{position:absolute;pointer-events:auto;display:flex;align-items:center;gap:10px;height:${CARD_HEIGHT}px;padding:0 14px 0 12px;border-radius:24px;background:var(--panel);box-shadow:0 4px 18px rgba(0,0,0,.45);color:var(--text)}
.badge{flex:none;width:44px;height:44px;border-radius:22px;display:flex;align-items:center;justify-content:center;background:var(--tint);color:var(--soft)}
.badge>svg{display:none}
.wave{display:flex;align-items:center;gap:3px;height:24px}
.wave b{width:3px;height:3px;border-radius:2px;background:currentColor}
.live .badge{background:rgba(33,192,99,.18);color:var(--brand)}
.live[data-who=customer] .badge{background:rgba(83,189,235,.18);color:#53bdeb}
.busy .wave b{height:8px;animation:pulse 1.4s ease-in-out infinite}
.warn .badge{background:rgba(255,210,121,.15);color:var(--warn)}
.warn .wave{display:none}
.warn .badge>.alert,.warn.muted .badge>.mic{display:block}
.warn.muted .badge>.alert{display:none}
/* Off, the button says it all: the voice mark only takes the room its words need. */
.off:not(.warn) .badge{display:none}
.off:not(.warn){padding-left:18px}
@keyframes pulse{50%{opacity:.3}}
.info{flex:1;min-width:0;display:flex;flex-direction:column;align-items:flex-start}
.lang{display:flex;align-items:center;max-width:100%;border-radius:8px;font-size:15px;line-height:20px;font-weight:500;white-space:nowrap}
.lang:hover{background:var(--hover);box-shadow:0 0 0 4px var(--hover)}
.name{min-width:0;overflow:hidden;text-overflow:ellipsis}
.speaks,.cust{flex:none;white-space:pre}
.tri{color:var(--soft);transition:transform .15s}
.lang[aria-expanded=true] .tri{transform:rotate(180deg)}
.status{max-width:100%;font-size:13px;line-height:17px;color:var(--soft)}
.live .status{color:var(--action)}
.live[data-who=customer] .status{color:#53bdeb}
.warn .status,.pop.wait .status{color:var(--warn)}
.state{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.msg{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;font-size:12.5px;line-height:16px}
.round{flex:none;width:36px;height:36px;border-radius:18px;display:flex;align-items:center;justify-content:center;color:var(--soft)}
.round:hover{background:var(--hover)}
.cc[aria-pressed=true]{background:var(--hover);color:var(--text)}
.go{flex:none;display:flex;align-items:center;gap:6px;height:36px;padding:0 16px;border-radius:18px;background:var(--brand);color:var(--on);font-weight:500;white-space:nowrap}
.go:hover{filter:brightness(1.07)}
.sw{flex:none;width:44px;height:26px;border-radius:13px;background:var(--brand);position:relative;transition:background-color .15s,box-shadow .15s}
.sw:before{content:'';position:absolute;inset:-9px -6px}
.sw:after{content:'';position:absolute;top:3px;left:21px;width:20px;height:20px;border-radius:50%;background:var(--on);transition:all .15s}
.sw svg,.sw span{display:none}
.sw.go{width:auto;height:36px;border-radius:18px}
.sw.go:before,.sw.go:after{display:none}
.sw.go svg,.sw.go span{display:block}
.narrow{gap:8px;padding:0 12px 0 10px}
.narrow .badge{width:36px;height:36px;border-radius:18px}
.narrow .name{display:none}
.narrow .speaks{text-transform:capitalize}
.narrow .lang{font-size:14px}
.narrow .go svg{display:none}
.tiny .badge{display:none}
.docked{gap:10px;border-radius:0;padding-left:16px;box-shadow:none;border-bottom:1px solid var(--line)}
.docked .badge,.docked .cc{display:none}
.expand{position:absolute;z-index:1;pointer-events:auto;display:flex;align-items:center;gap:6px;height:28px;padding:0 12px;border-radius:14px;background:var(--panel);color:var(--soft);font-size:12.5px;box-shadow:0 2px 8px rgba(0,0,0,.35);white-space:nowrap}
.pop .expand{position:static;width:36px;height:36px;padding:0;justify-content:center;border-radius:18px;background:var(--hover);color:var(--text);box-shadow:none}
.captions{position:absolute}
.menu{position:absolute;z-index:2;pointer-events:auto;width:376px;max-width:calc(100vw - 16px);background:var(--panel);border-radius:24px;padding:10px 10px 4px;display:flex;flex-direction:column;box-shadow:0 8px 32px rgba(0,0,0,.6);overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#4a5252 transparent}
.menu>*{flex:none}
.top{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 0 0 8px;font-size:15px;font-weight:500}
.top .title{flex:1;min-width:0}
.hint{padding:0 8px;font-size:12.5px;line-height:17px;color:var(--soft)}
.chips{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;padding:6px 2px 8px}
.chips .item{height:44px;border-radius:12px;background:var(--tint);display:flex;flex-direction:column;align-items:center;justify-content:center;font-size:13.5px;line-height:17px;text-align:center}
.chips .item small{font-size:11.5px;line-height:15px;color:var(--soft)}
.chips .item[aria-checked=true]{background:rgba(33,192,99,.22);box-shadow:inset 0 0 0 1.5px var(--brand);font-weight:500}
.chips .item:hover:not([aria-disabled=true]):not([aria-checked=true]){background:#3a3c3c}
.set{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:46px;padding:5px 8px;border-top:1px solid var(--line)}
.set small,.pc small,.stat small{display:block;font-size:12.5px;line-height:17px;color:var(--soft)}
.seg>div{display:flex;background:var(--tint);border-radius:18px;padding:3px}
.seg .item{min-width:80px;height:30px;border-radius:15px;text-align:center;line-height:30px;font-size:13.5px;color:var(--soft)}
.seg .item[aria-checked=true]{background:#484949;color:var(--text);font-weight:500}
.paid{font-variant-numeric:tabular-nums;color:var(--soft)}
.backup i{flex:none;width:44px;height:26px;border-radius:13px;position:relative;box-shadow:inset 0 0 0 2px var(--soft)}
.backup i:after{content:'';position:absolute;left:6px;top:6px;width:14px;height:14px;border-radius:50%;background:var(--soft)}
.backup[aria-checked=true] i{background:var(--brand);box-shadow:none}
.backup[aria-checked=true] i:after{left:21px;top:3px;width:20px;height:20px;background:var(--on)}
.item[aria-disabled=true],.item[aria-disabled=true] small{color:rgba(255,255,255,.35);cursor:default}
.item:not([aria-disabled=true]):hover,.keys .item:focus{filter:brightness(1.3)}
.back{display:flex;align-items:center;gap:6px}
.stat{display:flex;justify-content:space-between;gap:12px;padding:8px 8px 0;border-top:1px solid var(--line)}
.stat em{font-style:normal;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--soft)}
.meter{height:6px;border-radius:3px;background:var(--hover);overflow:hidden;margin:6px 8px 10px}
.meter i{display:block;height:100%;border-radius:3px;background:var(--brand)}
.slow .meter i{background:var(--warn)}
.stats>.stat:last-child{padding-bottom:10px}
.keys button:focus{outline:2px solid var(--brand);outline-offset:2px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
/* Beside the chats of a light WhatsApp. */
.pop.docked.light{--panel:#fff;--tint:#f7f5f3;--hover:rgba(194,189,184,.18);--text:#0a0a0a;--soft:rgba(0,0,0,.6);--action:#1b8755;--brand:#1daa61;--on:#fff;--line:rgba(0,0,0,.1);--warn:#8a5a00}
@media (prefers-reduced-motion:reduce){.busy .wave b{animation:none}.sw,.sw:after,.tri{transition:none}}
`;

  // The subtitles have their own closed shadow root: WhatsApp's page can't read what was said.
  const CAPTION_CSS = `
.box{display:flex;flex-direction:column;font:400 14.2px/20px ${FONT};color:var(--text);-webkit-font-smoothing:antialiased;--in:#242626;--out:#144d37;--bar:#1d1f1f;--wall:#161717;--text:#fafafa;--soft:rgba(255,255,255,.6);--line:rgba(255,255,255,.1);--warn:#ffd279}
.box.panel.light{--in:#fff;--out:#d9fdd3;--bar:#fff;--wall:#f5f1eb;--text:#0a0a0a;--soft:rgba(0,0,0,.6);--line:rgba(0,0,0,.1);--warn:#8a5a00}
.caps{display:flex;flex-direction:column;justify-content:flex-end;gap:8px;overflow:hidden}
.row{flex:none;max-width:86%;border-radius:8px;padding:6px 10px 7px;background:var(--in);box-shadow:0 1px .5px rgba(11,20,26,.13);overflow-wrap:anywhere}
.customer{align-self:flex-start;border-top-left-radius:2px}
.owner{align-self:flex-end;border-top-right-radius:2px;background:var(--out)}
.who{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:500;line-height:18px;color:var(--warn)}
.who:before{content:'⚠'}
.sub{margin-top:5px;padding-top:5px;border-top:1px solid var(--line);font-size:13px;line-height:18px;color:var(--soft)}
.foot,.empty{display:none}
.panel{height:100%;background:var(--wall);overflow:hidden;pointer-events:auto;border-left:1px solid var(--line)}
.panel .caps{flex:1;min-height:0;justify-content:flex-start;overflow-y:auto;overscroll-behavior:contain;padding:12px;scrollbar-width:thin;scrollbar-color:#8888 transparent}
.panel .caps>.row:first-child{margin-top:auto}
.panel .empty{display:block;margin:auto;padding:0 24px;text-align:center;font-size:13.5px;color:var(--soft)}
.panel .empty[hidden]{display:none}
.panel .caps:empty{display:none}
.panel .foot{display:block;flex:none;padding:10px 16px;text-align:center;background:var(--bar);border-top:1px solid var(--line);font-size:12px;line-height:17px;color:var(--soft)}
`;
  const WHY = {
    owner: { failed: 'Not said. Say it another way', voice: 'The voice failed. Say it again' },
    customer: { failed: 'Missed. Ask again', voice: 'The voice failed. Ask again' },
  };

  /** What one line of the subtitles says. The owner reads their own language first. */
  function words({ who, heard, said, back, problem }) {
    const why = WHY[who][problem];
    const lost = problem === 'failed' || problem === 'voice';
    // Not translated back: what was spoken is shown as it is. Nothing yet while that is still on its way.
    const under = who === 'owner' ? back !== undefined && (back || said) && `Means: “${back || said}”`
      : said && said !== heard ? heard : '';
    return {
      why: why ?? '',
      main: who === 'owner' || lost || !said ? heard : said,
      sub: lost ? '' : under,
    };
  }

  function mount(doc, { onSet, themed = true }) {
    const win = doc.defaultView;
    const calm = win.matchMedia('(prefers-reduced-motion: reduce)');
    const host = doc.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${CSS}</style><div class="root"><div class="pop off" role="group" aria-label="Call translation">
<div class="badge" aria-hidden="true"><div class="wave">${'<b></b>'.repeat(REST.length)}</div>${line(ALERT, 22).replace('<svg', '<svg class="alert"')}${line(MIC, 22).replace('<svg', '<svg class="mic"')}</div>
<div class="info"><button class="lang" aria-haspopup="menu" aria-expanded="false"><span class="name"></span><span class="speaks"></span><span class="cust"></span>${line(DOWN, 16).replace('<svg', '<svg class="tri"')}</button>
<div class="status"><span class="state"></span><span class="msg" hidden></span></div></div>
<button class="round cc" aria-label="Subtitles" aria-pressed="true" hidden>${line(CC)}</button>
<button class="sw" role="switch" aria-checked="false" aria-label="Translate this call">${line(TRANSLATE, 18)}<span>Translate</span></button>
</div><button class="expand" aria-pressed="false" hidden></button><span class="sr" role="status"></span></div>`;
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

    let state = { on: false, status: 'off', problem: null, customerLang: null, ownerLang: 'en', voice: 'female', backup: false };
    let firstTime = false; // the sheet is asking for the customer's language, which starts translating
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
    // WhatsApp marks its dark theme on the page.
    const light = () => themed && !doc.body?.classList.contains('dark') && !doc.documentElement.classList.contains('dark');

    function layout() {
      pop.style.visibility = spot ? '' : 'hidden';
      if (!spot) {
        captionHost.hidden = true;
        expand.hidden = true;
        return closeMenu();
      }
      const { innerWidth: width, innerHeight: height } = win;
      const clamp = (value, size, room) => Math.max(EDGE, Math.min(value, room - size - EDGE));
      // A menu or dialog of WhatsApp's down that side puts the conversation away until it closes.
      docked = expanded && roomForPanel() && !spot.crowded;
      const popWidth = docked ? PANEL : Math.min(CARD, width - 2 * EDGE);
      pop.classList.toggle('docked', docked);
      pop.classList.toggle('light', docked && light());
      pop.classList.toggle('narrow', !docked && popWidth < 360);
      pop.classList.toggle('tiny', popWidth < 280);
      pop.style.width = `${popWidth}px`;
      // In the card while the conversation is down the side, over the subtitles otherwise.
      if (docked && expand.parentNode !== pop) pop.insertBefore(expand, toggle);
      else if (!docked && expand.parentNode !== root) root.append(expand);
      const popLeft = docked ? width - popWidth - EDGE : clamp(spot.x - popWidth / 2, popWidth, width);
      const popTop = docked ? EDGE : clamp(spot.bottom - CARD_HEIGHT, CARD_HEIGHT, height);
      pop.style.left = `${popLeft}px`;
      pop.style.top = `${popTop}px`;
      placeCaptions(popTop, width, height);
      if (!menu) return;
      menu.style.maxHeight = '';
      const wanted = menu.offsetHeight;
      const popBottom = popTop + CARD_HEIGHT;
      const above = popTop - 2 * EDGE;
      const below = height - popBottom - 2 * EDGE;
      // Beside the card, never over it: its status and switch stay. Where there isn't room, the sheet scrolls.
      const up = wanted <= above || above >= below;
      const tall = Math.min(wanted, up ? above : below);
      menu.style.maxHeight = `${tall}px`;
      menu.style.top = `${up ? popTop - EDGE - tall : popBottom + EDGE}px`;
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
      box.classList.toggle('light', docked && light());
      // The way to the whole conversation sits on the subtitles, so it shows only with them.
      const chip = () => !docked && state.on && shown && !menu && !spot.quiet && roomForPanel();
      expand.hidden = !(docked || chip());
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
      const taken = chip() ? 28 + EDGE : 0;
      const room = Math.min(height / 2, up ? popTop - 2 * EDGE : height - popBottom - 2 * EDGE) - taken;
      captionHost.hidden = !shown || !!menu || !!spot.quiet || room < CAPTIONS_MIN;
      if (captionHost.hidden) {
        expand.hidden = true;
        return;
      }
      if (taken) {
        expand.style.left = `${Math.max(EDGE, Math.min(spot.x - expand.offsetWidth / 2, width - expand.offsetWidth - EDGE))}px`;
        expand.style.top = `${up ? popTop - EDGE - 28 : popBottom + EDGE}px`;
      }
      const wide = Math.min(520, width - 2 * EDGE);
      captionHost.style.width = `${wide}px`;
      captionHost.style.left = `${Math.max(EDGE, Math.min(spot.x - wide / 2, width - wide - EDGE))}px`;
      captionHost.style.top = up ? '' : `${popBottom + EDGE + taken}px`;
      captionHost.style.bottom = up ? `${height - popTop + EDGE + taken}px` : '';
      caps.style.maxHeight = `${room}px`;
    }
    function fillRow(row, line) {
      const { why, main, sub } = words(line);
      row.className = `row ${line.who}${why ? ' warn' : ''}`;
      // Sides and colours say who spoke; a screen reader is told.
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', line.who === 'owner' ? 'You' : state.person || 'Customer');
      const children = [];
      for (const [part, text] of [['who', why], ['main', main], ['sub', sub]]) {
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
      // On a video call only the latest line, so as not to cover what is being shown.
      const lines = expanded ? all : all.slice(state.video ? -1 : -3);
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
        const sig = `${state.person ?? ''}\0${line.who}\0${line.heard ?? ''}\0${line.said ?? ''}\0${line.back === undefined ? '0' : `1${line.back}`}\0${line.problem ?? ''}`;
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
      const person = state.person || 'the customer';
      pop.dataset.who = who ?? '';
      const waiting = state.on && !live && !state.ringing;
      pop.classList.toggle('wait', waiting);
      // Until it connects the customer hears nothing, so the owner is told to wait.
      const text = !state.on ? (state.customerLang ? 'Translation is off' : '') : state.ringing ? `Starts when ${person} answers`
        : !live ? 'Connecting… wait to speak'
        : who === 'owner' ? 'You are speaking' : who === 'customer' ? `${state.person || 'Customer'} is speaking` : 'Listening';
      $('.state').textContent = state.problem ? '' : text;
      $('.state').hidden = !!state.problem || !text;
    }

    // --- settings ---
    function openMenu() {
      focusBefore = shadow.activeElement ?? doc.activeElement;
      firstTime = !state.customerLang;
      menu = doc.createElement('div');
      menu.className = 'menu';
      menu.setAttribute('role', 'menu');
      fillMenu();
      root.prepend(menu);
      lang.setAttribute('aria-expanded', 'true');
      layout();
      // Among languages none is picked for them: the first is only where the keyboard starts.
      (menu.querySelector('.chips [aria-checked=true]') ?? menu.querySelector('.item')).focus({ preventScroll: true });
    }
    /** The settings, or "This computer" in their place. */
    function fillMenu() {
      const close = `<button class="round close" tabindex="-1" aria-label="Close">${line(CLOSE, 18)}</button>`;
      if (computerOpen && state.computer) {
        menu.setAttribute('aria-label', 'This computer');
        menu.innerHTML = `<div class="top"><div class="title"><button class="item back" role="menuitem" tabindex="-1" data-key="computer" data-code="back" aria-label="Back to settings">${line(BACK, 18)}This computer</button></div>${close}</div><div class="hint health"></div><div class="stats"></div>`;
        return drawComputer();
      }
      computerOpen = false;
      const item = (key, code, label, current, why = '', under = '') =>
        `<button class="item" role="menuitemradio" tabindex="-1" aria-checked="${current}" aria-label="${label}${why ? `, ${why.toLowerCase()}" aria-disabled="true" title="${why}` : ''}" data-key="${key}" data-code="${code}">${label}${under && `<small aria-hidden="true">${under}</small>`}</button>`;
      const choice = (key, title, list) => `<div class="set seg" role="group" aria-label="${title}"><span aria-hidden="true">${title}</span><div>${list.map(([code, name]) =>
        item(key, code, name, code === state[key])).join('')}</div></div>`;
      // The other translator is offered only where the program has both keys.
      const two = !state.noKey?.includes('sarvam') && !state.noKey?.includes(BACKUP_MODEL);
      const odia = state.customerLang === 'od';
      const premium = state.tiers && state.backup && !odia;
      const label = state.tiers ? 'Premium · Gemini Live 1' : 'Use backup translator';
      const detail = state.tiers
        ? (premium ? 'Experimental. Audio goes to Google.' : 'Experimental. Premium sends audio to Google.')
        : 'This call only. Costs over twice as much.';
      const backup = !two ? '' : `<button class="item set backup" role="menuitemcheckbox" tabindex="-1" aria-checked="${state.backup && !odia}"${odia ? ' aria-disabled="true"' : ''} data-key="backup" data-code="backup"><span>${label}<small>${odia ? 'Not for Odia.' : detail}</small></span><i aria-hidden="true"></i></button>`;
      const computer = !state.computer ? '' : `<button class="item set pc" role="menuitem" tabindex="-1" data-key="computer" data-code="open"><span>This computer<small class="health">${health(state.computer)}</small></span>${line(NEXT, 18)}</button>`;
      const cost = !state.cost ? '' : `<div class="set cost"><span>This call so far</span><span class="paid" title="Before tax. The dollar part, for Gemini, is an estimate.">${money(state.cost)}</span></div>`;
      const whose = state.person || 'the customer';
      const title = state.customerLang ? `${state.person || 'Customer'} speaks` : `Which language does ${whose} speak?`;
      menu.setAttribute('aria-label', 'Languages and voice');
      menu.classList.remove('slow');
      // The first time, only what has to be said before translating.
      const rest = firstTime ? (state.askOwn ? choice('ownerLang', 'You speak', OWNER_LANGS) : '')
        : `${choice('ownerLang', 'You speak', OWNER_LANGS)}${choice('voice', 'Your voice', VOICES)}${backup}${cost}${computer}`;
      menu.innerHTML = `<div class="top"><span class="title" aria-hidden="true">${escape(title)}</span>${close}</div>${state.known || state.customerLang ? '' : '<div class="hint">Asked each call.</div>'}<div class="chips" role="group" aria-label="${escape(title)}">${CUSTOMER_LANGS.map(([code, name]) =>
        item('customerLang', code, name, code === state.customerLang, premium && code === 'od' ? 'Switch to Economy first' : state.unavailable?.includes(code) ? 'Not available' : '', OWN_NAMES[code])).join('')}</div>${rest}`;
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
      if (e.target.closest('.close')) return closeMenu(true);
      const item = e.target.closest('.item');
      if (item) {
        if (item.getAttribute('aria-disabled') === 'true') return;
        const { key, code } = item.dataset;
        if (key === 'computer') {
          computerOpen = code === 'open';
          fillMenu();
          layout();
          return menu.querySelector(computerOpen ? '.back' : '[data-code=open]')?.focus({ preventScroll: true });
        }
        // Saying which language you speak, on the way to choosing theirs, keeps the question open.
        if (firstTime && key === 'ownerLang') {
          if (state[key] !== code) onSet({ [key]: code });
          update({ [key]: code, askOwn: true });
          fillMenu();
          layout();
          return menu.querySelector(`[data-code=${code}]`)?.focus({ preventScroll: true });
        }
        const start = firstTime && key === 'customerLang';
        closeMenu(true);
        if (key === 'backup') onSet({ backup: !state.backup });
        else if (start) onSet({ customerLang: code, on: true });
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
        // Nothing is translated until someone has said what the customer speaks.
        if (!state.on && !state.customerLang) return menu ? closeMenu(true) : openMenu();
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
      // Off it is a button that says what it does; on, a switch. A failure it can't get past leaves no button.
      toggle.classList.toggle('go', !state.on);
      toggle.hidden = !state.on && !!state.final;
      if (state.on) {
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-checked', 'true');
      } else {
        toggle.removeAttribute('role');
        toggle.removeAttribute('aria-checked');
      }
      pop.classList.toggle('muted', /micro|[Mm]ic\b/.test(state.problem ?? ''));
      cc.hidden = !state.on;
      cc.setAttribute('aria-pressed', String(state.captions !== false));
      if (!state.on) expanded = false;
      expand.setAttribute('aria-pressed', String(expanded));
      expand.setAttribute('aria-label', expanded ? 'Back to the small card' : 'Whole conversation');
      if (lastExpanded !== expanded) {
        lastExpanded = expanded;
        expand.innerHTML = expanded ? line(CLOSE, 18) : `Whole conversation ${line(EXPAND, 14)}`;
      }
      drawCaptions();
      const customer = nameOf(CUSTOMER_LANGS, state.customerLang);
      const own = nameOf(OWNER_LANGS, state.ownerLang);
      const person = state.person || 'Customer';
      $('.name').textContent = customer ? person : '';
      $('.speaks').textContent = customer ? ' speaks ' : 'Translate this call';
      $('.cust').textContent = customer;
      $('.tri').style.display = customer ? '' : 'none';
      $('.msg').textContent = $('.msg').title = state.problem ?? '';
      $('.msg').hidden = !state.problem;
      lang.setAttribute('aria-label', `${state.problem ? `${state.problem}. ` : ''}${customer ? `${person} speaks ${customer}, you speak ${own}` : 'Choose their language'}`);
      if ($('.sr').textContent !== (state.problem ?? '')) $('.sr').textContent = state.problem ?? '';
      drawStatus();
      // Who is on the call, or their language, may become known while the sheet is open.
      if (menu && !computerOpen && (next.customerLang !== undefined && firstTime && state.customerLang)) closeMenu();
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
