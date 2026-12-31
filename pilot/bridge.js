// Isolated-world relay: only the call state and bounded PCM cross the extension boundary.
(() => {
  if (window.top !== window) return;
  const origin = globalThis.origin;
  const MAX_PCM = 131072;
  const validPcm = (pcm) => typeof pcm === 'string' && pcm.length > 0 && pcm.length <= MAX_PCM && pcm.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(pcm);
  const direction = (value) => value === 'out' || value === 'in';
  let port;
  let active = false;
  let call = { state: 'none', id: null, muted: false, raw: false };
  let closed = false;
  let retry = null;
  const page = (message) => window.postMessage({ __tc: 'ext', ...message }, origin);
  function send(message) {
    try { port?.postMessage(message); } catch { disconnected(); }
  }
  function disable() {
    active = false;
    page({ type: 'translate', on: false });
    page({ type: 'stop' });
  }
  function disconnected() {
    const previous = port;
    port = null;
    try { previous?.disconnect(); } catch {}
    call = { state: 'none', id: null, muted: false, raw: false };
    disable();
    if (!closed && !retry) retry = setTimeout(() => { retry = null; connect(); }, 500);
  }
  function shutdown() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(retry);
    disable();
    try { port?.disconnect(); } catch {}
    port = null;
  }
  function connect() {
    if (closed || port) return;
    try {
      const next = chrome.runtime.connect({ name: 'pilot' });
      port = next;
      next.onMessage.addListener(receivePort);
      next.onDisconnect.addListener(() => { if (port === next) disconnected(); });
      page({ type: 'hello' });
    } catch { disconnected(); }
  }
  function receivePage(event) {
    if (event.source !== window || event.origin !== origin || event.data?.__tc !== 'page') return;
    const data = event.data;
    if (data.type === 'call' && ['none', 'ringing', 'connected'].includes(data.state)
      && (data.id === null || (typeof data.id === 'string' && data.id.length <= 256))) {
      if (active && (data.state !== 'connected' || data.id !== call.id || data.muted || data.raw || data.muteRead !== 'whatsapp')) {
        active = false;
        page({ type: 'translate', on: false });
        page({ type: 'stop' });
      }
      call = { state: data.state, id: data.id, muted: data.muted === true, raw: data.raw === true || (data.state === 'connected' && data.muteRead !== 'whatsapp') };
      send({ type: 'call', ...call });
    } else if (data.type === 'audio' && active && call.state === 'connected' && validPcm(data.pcm)) {
      if (data.from === 'owner' || data.from === 'customer') send({ type: 'audio', direction: data.from === 'owner' ? 'out' : 'in', pcm: data.pcm, sampleRate: 16000 });
    } else if (data.type === 'safety-stop') {
      active = false;
      send({ type: 'stop' });
    }
  }
  function receivePort(data) {
    if (!data || typeof data !== 'object') return;
    if (data.type === 'activate') {
      active = data.enabled === true && call.state === 'connected' && typeof call.id === 'string' && call.id.length > 0 && !call.muted && !call.raw && data.id === call.id;
      page({ type: 'translate', on: active });
      if (!active) { page({ type: 'stop' }); if (data.enabled === true) send({ type: 'stop' }); }
    } else if (data.type === 'audio' && active && direction(data.direction) && data.sampleRate === 16000 && validPcm(data.pcm)) {
      page({ type: 'voice', to: data.direction === 'out' ? 'customer' : 'owner', pcm: data.pcm, sampleRate: 16000,
        id: typeof data.id === 'string' ? data.id.slice(0, 128) : 'pilot', last: data.last === true });
    } else if (data.type === 'interrupt' && direction(data.direction)) {
      page({ type: 'interrupt', to: data.direction === 'out' ? 'customer' : 'owner' });
    } else if (data.type === 'stop' || (data.type === 'mute' && data.muted === true)) {
      active = false;
      page({ type: 'translate', on: false });
      page({ type: 'stop' });
    }
  }
  window.addEventListener('message', receivePage);
  window.addEventListener('pagehide', shutdown, { once: true });
  const heartbeat = setInterval(() => { page({ type: 'hello' }); }, 2000);
  connect();
})();
