// Passes messages between page.js and background.js, and puts the popup where the call shows.

(() => {
  const FROM_PAGE = new Set(['call', 'audio', 'level', 'voice-end', 'voice-lost', 'debug', 'mic-quiet']);
  const RETRY_MS = 500;
  const DOWN_MS = 2000; // without the extension's worker for this long, the owner's own voice comes back
  const LOOK_MS = 400;
  const PLAYER_MS = 3000; // how long to wait for WhatsApp to draw the call before using the fallback place
  const BAR_HEIGHT = 76;
  const GAP = 16;

  // Self-origin, because location.origin is "null" on about:blank.
  const origin = globalThis.origin;
  const blank = location.href === 'about:blank';
  const kind = isPopout() ? 'popout' : 'tab';
  // The tab draws into its own picture-in-picture window; other blank windows are no call.
  if ((blank && kind === 'tab') || matchMedia('(display-mode: picture-in-picture)').matches) return;

  function isPopout() {
    try {
      if (!opener || opener.origin !== origin) return false;
      // Written to before it loads, the window already has the tab's address; a popup has no menu bar.
      return blank || location.pathname.startsWith('/call/popout') || !menubar.visible;
    } catch {
      return false; // opened by another site
    }
  }

  let port = null;
  let gone = false; // the extension that this script belongs to
  let downTimer = 0;
  let retryTimer = 0;
  let lookTimer = 0;
  let missed = {}; // the popup's choices made while the port was down
  let state = { call: false };
  let view = null; // { doc, popup, since }
  let followed = null;

  // --- messages ---
  const toPage = (message) => window.postMessage({ ...message, __tc: 'ext' }, origin);

  /** Validates messages from the untrusted page world before forwarding to the service worker. */
  function sanitizePageMessage(data) {
    if (!data || typeof data !== 'object') return null;
    switch (data.type) {
      case 'call': {
        if (data.state !== 'none' && data.state !== 'ringing' && data.state !== 'connected') return null;
        if (data.id !== null && data.id !== undefined && (typeof data.id !== 'string' || data.id.length > 200)) return null;
        return {
          type: /** @type {const} */ ('call'),
          state: data.state,
          id: data.id ?? null,
          ...(typeof data.muted === 'boolean' && { muted: data.muted }),
          ...(typeof data.raw === 'boolean' && { raw: data.raw }),
          ...(typeof data.stuck === 'boolean' && { stuck: data.stuck }),
          ...(data.peer && typeof data.peer === 'object' && typeof data.peer.id === 'string' && data.peer.id.length <= 200 && {
            peer: { id: data.peer.id, name: String(data.peer.name ?? '').slice(0, 200), group: data.peer.group === true, video: data.peer.video === true },
          }),
        };
      }
      case 'audio':
        if ((data.from !== 'owner' && data.from !== 'customer') || typeof data.pcm !== 'string' || data.pcm.length > 200_000) return null;
        return { type: /** @type {const} */ ('audio'), from: data.from, pcm: data.pcm };
      case 'level':
        if (typeof data.value !== 'number' || !Number.isFinite(data.value)) return null;
        return {
          type: /** @type {const} */ ('level'),
          value: Math.max(0, Math.min(1, data.value)),
          ...(data.who === 'owner' || data.who === 'customer' ? { who: data.who } : {}),
        };
      case 'voice-end':
        if ((data.to !== 'owner' && data.to !== 'customer') || typeof data.id !== 'string' || data.id.length > 128) return null;
        return { type: /** @type {const} */ ('voice-end'), to: data.to, id: data.id };
      case 'mic-quiet':
        if (typeof data.quiet !== 'boolean') return null;
        return { type: /** @type {const} */ ('mic-quiet'), quiet: data.quiet };
      case 'voice-lost':
        return { type: /** @type {const} */ ('voice-lost') };
      case 'debug':
        if (!data.stats || typeof data.stats !== 'object' || Array.isArray(data.stats)) return null;
        return { type: /** @type {const} */ ('debug'), stats: data.stats };
      default:
        return null;
    }
  }

  function onPageMessage(e) {
    if (e.source !== window || e.origin !== origin || e.data?.__tc !== 'page' || !FROM_PAGE.has(e.data.type)) return;
    const message = sanitizePageMessage(e.data);
    if (!message) return;
    if (!send(message) && message.type === 'call' && message.state === 'none') {
      state = { ...state, call: false };
      if (gone) leave();
      else show();
    }
  }

  function send(message) {
    if (!port) return false;
    try {
      port.postMessage(message);
      return true;
    } catch {
      return false; // the port closed just now; onDisconnect follows
    }
  }

  function ownVoiceBack() {
    toPage({ type: 'translate', on: false });
    toPage({ type: 'stop' });
  }

  function connect() {
    try {
      if (!chrome.runtime?.id) return quit();
      port = chrome.runtime.connect({ name: 'call' });
    } catch {
      return quit(); // "Extension context invalidated"
    }
    port.onMessage.addListener(onExtensionMessage);
    port.onDisconnect.addListener(onPortClosed);
    send({ type: 'window', kind });
    if (Object.keys(missed).length) send({ type: 'set', ...missed });
    missed = {};
    toPage({ type: 'hello' });
  }

  function onExtensionMessage(message) {
    clearTimeout(downTimer);
    downTimer = 0;
    if (message.type === 'state') {
      state = message;
      show();
    } else if (message.type === 'level') {
      view?.popup.level(message.value, message.who);
    } else {
      toPage(message);
    }
  }

  function onPortClosed() {
    port = null;
    if (!chrome.runtime?.id) return quit();
    downTimer ||= setTimeout(() => {
      ownVoiceBack();
      state = { ...state, status: 'off', problem: 'Translation stopped', lines: [] };
      show();
    }, DOWN_MS);
    retryTimer = setTimeout(connect, RETRY_MS);
  }

  /** The extension was reloaded or removed. Say so for as long as this call lasts, then leave WhatsApp alone. */
  function quit() {
    port = null;
    gone = true;
    for (const timer of [downTimer, retryTimer]) clearTimeout(timer);
    ownVoiceBack();
    if (state.call) {
      if (state.on) toPage({ type: 'tick', kind: 'alert' });
      state = { ...state, on: false, status: 'off', problem: 'Reload WhatsApp after this call', final: true, lines: [] };
      return show();
    }
    leave();
  }

  function leave() {
    state = { call: false };
    show();
    watcher.disconnect();
    window.removeEventListener('message', onPageMessage);
    pip?.removeEventListener('enter', onPip);
  }

  // --- popup ---
  const pip = kind === 'tab' ? globalThis.documentPictureInPicture : undefined;
  function onPip({ window: win }) {
    win.addEventListener('pagehide', () => setTimeout(show));
    show();
  }

  function whereToDraw() {
    if (!state.call) return null;
    if (kind === 'popout') return document;
    if (state.popout) return null;
    return (pip?.window ?? window).document;
  }

  function show() {
    const doc = whereToDraw();
    if (view && (view.doc !== doc || view.popup.host.parentNode !== doc.documentElement)) {
      view.popup.remove();
      view.listeners.abort();
      view = null;
      follow([]);
    }
    if (doc?.documentElement && !view) {
      // Only in the tab does the conversation sit beside the chats, and take their light or dark.
      const popup = TcPopup.mount(doc, { onSet: choose, themed: kind === 'tab' && doc === document });
      const listeners = new AbortController();
      const { signal } = listeners;
      view = { doc, popup, since: Date.now(), listeners };
      doc.defaultView.addEventListener('resize', place, { signal });
      // WhatsApp's menus open and close on these.
      for (const type of ['pointerup', 'keyup']) doc.defaultView.addEventListener(type, placeSoon, { capture: true, signal });
    }
    clearInterval(lookTimer);
    if (doc) lookTimer = setInterval(look, LOOK_MS);
    view?.popup.update(state);
    place();
  }

  function look() {
    if (view?.popup.host.parentNode === view?.doc.documentElement && view?.doc === whereToDraw()) place();
    else show();
  }

  function choose(change) {
    if (gone || send({ type: 'set', ...change })) return;
    Object.assign(missed, change); // sent once the worker is back
    state = { ...state, ...change };
    show();
  }

  // --- place ---
  /** WhatsApp's row of call buttons, and in the tab the floating player around it. */
  function findCall(doc) {
    const inTab = doc === document && kind === 'tab';
    const bars = doc.querySelectorAll(`${inTab ? '[data-testid="move_resize_component"] ' : ''}[role="toolbar"][aria-label]`);
    let found = null;
    for (const bar of bars) {
      const box = bar.getBoundingClientRect();
      if (box.height >= 30 && box.height <= 100 && box.width > (found?.box.width ?? 0)) found = { bar, box };
    }
    if (found && inTab) found.player = found.bar.closest('[data-testid="move_resize_component"]');
    return found;
  }

  function place() {
    const win = view?.doc.defaultView;
    if (!win) return;
    const { doc, popup, since } = view;
    const pill = popup.host.shadowRoot.querySelector('.pop').offsetHeight;
    const call = findCall(doc);
    follow(call ? [call.bar, call.player] : []);
    let point = null;
    if (call) {
      point = { x: call.box.left + call.box.width / 2, bottom: call.box.top - GAP };
      const player = call.player?.getBoundingClientRect();
      // A voice call's player is only a name and a row of buttons: sit next to it, not on the name.
      if (player && call.box.top - player.top < 3 * pill) {
        point.under = player.top - pill - GAP <= 0; // subtitles then go on down, away from the call
        point.bottom = point.under ? player.bottom + GAP / 2 + pill : player.top - GAP / 2;
      }
    } else if (Date.now() - since > PLAYER_MS) {
      point = { x: win.innerWidth / 2, bottom: win.innerHeight - BAR_HEIGHT - GAP };
    }
    if (point && isCovered(doc, popup.host, call?.bar, point.x, point.bottom - pill / 2)) point = null;
    // The subtitles reach further than the pill, so a menu or dialog of WhatsApp's there hides them.
    const reach = point?.under ? [40, 120, 200] : [-pill - 40, -pill - 120, -pill - 200];
    if (point) point.quiet = reach.some((dy) => isCovered(doc, popup.host, call?.bar, point.x, point.bottom + dy));
    // The conversation panel reaches further still, down the side of the window.
    const side = point && popup.panel();
    if (side) {
      point.crowded = [side.top + 40, (side.top + side.bottom) / 2, side.bottom - 40].some((y) => isCovered(doc, popup.host, call?.bar, (side.left + side.right) / 2, y));
    }
    popup.place(point);
  }

  /** One of WhatsApp's own menus or dialogs is open where the popup sits. */
  function isCovered(doc, host, bar, x, y) {
    const under = [-100, 0, 100].map((dx) => doc.elementsFromPoint(x + dx, y).find((el) => el !== host));
    return under.some((el) => {
      const over = el?.closest('[role="menu"],[role="listbox"],[role="dialog"],[popover],[id$="popover-portal"],#wa-popovers-bucket');
      return over && !over.contains(bar ?? null); // the call itself can be a dialog
    });
  }

  function placeSoon() {
    for (const wait of [30, 150, 350]) setTimeout(place, wait);
  }

  // The player is moved and resized through its style.
  const moved = new MutationObserver(place);
  const resized = new ResizeObserver(place);
  function follow(elements) {
    const next = elements.filter(Boolean);
    if (next.length === (followed?.length ?? 0) && next.every((el, i) => el === followed[i])) return;
    followed = next;
    moved.disconnect();
    resized.disconnect();
    for (const el of next) {
      moved.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
      resized.observe(el);
    }
  }

  // --- start ---
  function listen() {
    window.addEventListener('message', onPageMessage);
  }
  // WhatsApp may rewrite the pop-out with document.write, which drops our listeners and the popup.
  const watcher = new MutationObserver(() => {
    listen();
    show();
  });
  watcher.observe(document, { childList: true });
  listen();
  pip?.addEventListener('enter', onPip);
  connect();
})();
