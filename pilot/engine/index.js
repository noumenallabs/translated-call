// Browser-only Sarvam speech pipeline. No audio, text, provider errors or keys are logged.
const STT = 'wss://api.sarvam.ai/speech-to-text-realtime/ws';
const API = 'https://api.sarvam.ai';
const MAX_FRAME = 16000, MAX_WAITING = 32000 * 3, MAX_SOCKET_BUFFER = 215000;
const MAX_TEXT = 4000, MAX_PCM = 24000 * 2 * 60;
const RETRY = [250, 750, 1500];
const VOICES = { 'en-IN': 'shubh_enhi_companion', 'te-IN': 'tarun_te_narration', 'hi-IN': 'shubh_hi_customer', 'ta-IN': 'vijay_ta_narration', 'kn-IN': 'chetan_kn_conversation', 'ml-IN': 'sreejith_ml_customer', 'mr-IN': 'nilesh_mr_conversation', 'bn-IN': 'arnab_bn_conversation', 'gu-IN': 'bhavik_gu_conversation', 'pa-IN': 'anand_pa_conversation', 'od-IN': 'manas_or_customer' };

function decode64(s) {
  const binary = atob(s);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function encode64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
function loud(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0, count = bytes.length / 2;
  for (let i = 0; i < bytes.length; i += 2) sum += v.getInt16(i, true) ** 2;
  return count && Math.sqrt(sum / count) >= 300;
}
function resample(bytes) {
  if (!bytes.length || bytes.length % 2) throw Error('invalid_audio');
  const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = bytes.length / 2, out = new Uint8Array(Math.floor(n * 2 / 3) * 2), view = new DataView(out.buffer);
  for (let i = 0; i < out.length / 2; i++) {
    const pos = i * 1.5, j = Math.floor(pos), frac = pos - j;
    const a = input.getInt16(j * 2, true), b = input.getInt16(Math.min(j + 1, n - 1) * 2, true);
    view.setInt16(i * 2, Math.round(a * (1 - frac) + b * frac), true);
  }
  return out;
}

export function createEngine({ key, local, remote, emit, fail, interrupt = (_direction) => {}, usage = (_snapshot) => {} }) {
  let closed = false, muted = false, failed = false;
  const totals = { sttSeconds: 0, translationCharacters: 0, ttsCharacters: 0, estimatedInr: 0 };
  const states = {};
  const report = () => {
    totals.estimatedInr = totals.sttSeconds * 0.49 / 60 + (totals.translationCharacters + totals.ttsCharacters) * 2 / 1000;
    try { usage({ ...totals }); } catch { /* consumer callback */ }
  };
  const terminal = code => {
    if (closed || failed) return;
    failed = true;
    close();
    try { fail(code); } catch { /* consumer callback */ }
  };
  const invalidate = state => {
    state.generation++;
    state.queue.length = 0;
    if (state.abort) state.abort.abort();
    try { interrupt(state.direction); } catch { /* consumer callback */ }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    for (const s of Object.values(states)) {
      invalidate(s);
      clearTimeout(s.timer); clearTimeout(s.connectTimer); clearTimeout(s.healthyTimer); clearInterval(s.ping);
      s.pending.length = 0; s.pendingBytes = 0;
      try { s.ws?.close(); } catch { /* already closed */ }
    }
  };
  const request = async (path, body, state, signal, count) => {
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted || closed) throw Error('cancelled');
      let response;
      try {
        // Count every attempted request: retries and aborted requests can be billed.
        totals[count] += [...(body.input ?? body.text)].length; report();
        response = await fetch(API + path, { method: 'POST', headers: { 'api-subscription-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body), signal, redirect: 'error', credentials: 'omit' });
      } catch {
        if (signal.aborted || closed) throw Error('cancelled');
        throw Error('network_error');
      }
      if (response?.ok) return response;
      // Some quota errors are returned as HTTP 429; inspect only the structured code, never the text.
      let providerCode = '';
      try { const error = await response.clone().json(); providerCode = error?.error?.code ?? error?.code ?? ''; } catch { /* unstructured provider error */ }
      if (['insufficient_quota', 'quota_exceeded', 'insufficient_balance'].includes(providerCode)) throw Error('quota_exhausted');
      if (['invalid_subscription_key', 'invalid_api_key', 'unauthorized'].includes(providerCode)) throw Error('authentication_failed');
      if (response && response.status !== 429) throw Error(response.status === 401 || response.status === 403 ? 'authentication_failed' : response.status === 402 ? 'quota_exhausted' : 'provider_error');
      if (attempt >= RETRY.length) throw Error('provider_unavailable');
      await new Promise((resolve, reject) => {
        const id = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(undefined); }, RETRY[attempt] * (0.75 + Math.random() * 0.5));
        const abort = () => { clearTimeout(id); reject(Error('cancelled')); };
        signal.addEventListener('abort', abort, { once: true });
      });
    }
  };
  const processQueue = async state => {
    if (state.running || closed) return;
    state.running = true;
    while (state.queue.length && !closed) {
      const { text, generation } = state.queue.shift();
      const controller = new AbortController(); state.abort = controller;
      const deadline = setTimeout(() => controller.abort(), 20000);
      try {
        const tr = await request('/translate', { input: text, source_language_code: state.source, target_language_code: state.target, model: 'mayura:v1', mode: 'classic-colloquial', speaker_gender: 'Male', numerals_format: 'international' }, state, controller.signal, 'translationCharacters');
        const translated = (await tr.json()).translated_text;
        if (typeof translated !== 'string' || !translated.trim() || translated.length > MAX_TEXT) throw Error('invalid_translation');
        if (generation !== state.generation || closed) continue;
        const speech = await request('/text-to-speech/stream', { text: translated, language_code: state.target, model: 'bulbul:v4-flash', speaker: VOICES[state.target], output_audio_codec: 'linear16', speech_sample_rate: 24000, pace: 1, temperature: 0.2, enable_preprocessing: true }, state, controller.signal, 'ttsCharacters');
        let size = 0, carry = new Uint8Array(0), produced = false;
        const deliver = bytes => {
          if (!bytes.length) return;
          size += bytes.length;
          if (size > MAX_PCM) throw Error('invalid_audio');
          const joined = new Uint8Array(carry.length + bytes.length);
          joined.set(carry); joined.set(bytes, carry.length);
          // Three input samples produce two output samples, keeping the resampling phase across chunks.
          const aligned = joined.length - joined.length % 6;
          carry = joined.slice(aligned);
          if (!aligned) return;
          const pcm = resample(joined.subarray(0, aligned));
          for (let i = 0; i < pcm.length; i += 32000) {
            if (closed || controller.signal.aborted || generation !== state.generation || (state.direction === 'out' && muted)) return;
            emit(state.direction, encode64(pcm.subarray(i, i + 32000))); produced = true;
          }
        };
        if (speech.body) {
          const reader = speech.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (closed || controller.signal.aborted || generation !== state.generation) break;
              deliver(value);
            }
          } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        } else deliver(new Uint8Array(await speech.arrayBuffer()));
        if (!closed && !controller.signal.aborted && generation === state.generation) {
          if (carry.length % 2 || (!produced && !carry.length)) throw Error('invalid_audio');
          if (carry.length >= 2) {
            const tail = resample(carry);
            if (tail.length) emit(state.direction, encode64(tail));
          }
        }
      } catch (error) {
        if (!closed && generation === state.generation) terminal(controller.signal.aborted ? 'request_timeout' : (['authentication_failed', 'quota_exhausted', 'provider_error', 'provider_unavailable', 'network_error', 'invalid_audio', 'invalid_translation'].includes(error.message) ? error.message : 'provider_error'));
      } finally { clearTimeout(deadline); if (state.abort === controller) state.abort = null; }
    }
    state.running = false;
  };
  const enqueue = (state, text) => {
    text = text.trim();
    if (!text) return;
    if (text.length > MAX_TEXT || state.queue.length >= 8) return terminal('queue_overflow');
    state.queue.push({ text, generation: state.generation });
    processQueue(state);
  };
  const send = (state, bytes) => {
    if (state.ws.bufferedAmount > MAX_SOCKET_BUFFER) return terminal('slow_upload');
    for (let i = 0; i < bytes.length; i += MAX_FRAME) {
      const chunk = bytes.subarray(i, i + MAX_FRAME);
      state.ws.send(JSON.stringify({ event: 'audio_input', audio: encode64(chunk) }));
      state.sentBytes += chunk.length;
      const seconds = Math.ceil(state.sentBytes / 32000);
      totals.sttSeconds += seconds - state.countedSeconds; state.countedSeconds = seconds;
    }
    report();
  };
  const connect = state => {
    if (closed) return;
    const url = new URL(STT);
    for (const [k, v] of Object.entries({ language_code: state.source === 'od-IN' ? 'or-IN' : state.source, model: 'saaras:v4', mode: state.direction === 'out' ? 'verbatim' : 'codemix', stream_type: 'fast', encoding: 'linear16', sample_rate: '16000', endpointing: 'vad', silence_duration_ms: '600', min_speech_duration_ms: '250' })) url.searchParams.set(k, v);
    let socket;
    try { socket = new WebSocket(url.toString(), [`api-subscription-key.${key}`]); } catch { return terminal('connection_failed'); }
    state.idle = false; state.ws = socket; state.sentBytes = 0; state.countedSeconds = 0; state.ids.clear();
    state.connectTimer = setTimeout(() => { if (state.ws === socket && socket.readyState !== 1) { try { socket.close(); } catch {} terminal('connection_failed'); } }, 6000);
    socket.addEventListener('open', () => {
      if (closed || state.ws !== socket) return;
      clearTimeout(state.connectTimer);
      state.healthyTimer = setTimeout(() => { if (state.ws === socket && socket.readyState === 1) state.retries = 0; }, 10000);
      while (state.pending.length && !closed) send(state, state.pending.shift());
      state.pendingBytes = 0;
      state.ping = setInterval(() => { if (!closed && socket.readyState === 1) socket.send(JSON.stringify({ event: 'ping' })); }, 25000);
    });
    socket.addEventListener('message', event => {
      if (closed || state.ws !== socket || typeof event.data !== 'string') return;
      let msg; try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.event === 'error') {
        const code = msg.code ?? msg.error?.code;
        if (['invalid_subscription_key', 'invalid_api_key', 'unauthorized'].includes(code)) return terminal('authentication_failed');
        if (['insufficient_quota', 'quota_exceeded', 'insufficient_balance'].includes(code)) return terminal('quota_exhausted');
        if (code === 'inactivity_timeout') { state.idle = true; try { socket.close(); } catch { terminal('connection_failed'); } return; }
        return terminal('provider_error');
      }
      if (msg.event === 'vad.speech_start') {
        if (!state.speaking) { state.speaking = true; invalidate(state); invalidate(states[state.direction === 'out' ? 'in' : 'out']); }
      } else if (msg.event === 'vad.speech_end') state.speaking = false;
      else if (msg.event === 'transcript.final' && typeof msg.text === 'string') {
        if (muted && state.direction === 'out') return;
        if (msg.utterance_idx != null) { if (state.ids.has(msg.utterance_idx)) return; state.ids.add(msg.utterance_idx); if (state.ids.size > 256) state.ids.delete(state.ids.values().next().value); }
        enqueue(state, msg.text);
      } else if (msg.event === 'session.end' && Number.isFinite(msg.audio_duration_s) && msg.audio_duration_s >= 0) {
        const seconds = Math.ceil(msg.audio_duration_s); totals.sttSeconds += seconds - state.countedSeconds; state.countedSeconds = seconds; report();
      }
    });
    socket.addEventListener('error', () => {
      if (closed || state.ws !== socket) return;
      try { socket.close(); } catch { terminal('connection_failed'); }
    });
    socket.addEventListener('close', event => {
      if (closed || state.ws !== socket) return;
      clearTimeout(state.connectTimer); clearTimeout(state.healthyTimer); clearInterval(state.ping); state.ws = null;
      // Already-sent audio is never replayed; a provider idle timeout waits for new speech.
      if (state.idle || event.code === 1008) { state.idle = true; state.pending.length = 0; state.pendingBytes = 0; state.speaking = false; return; }
      if (event.code === 4000) return terminal('connection_failed');
      if (state.retries >= RETRY.length) return terminal('connection_failed');
      state.timer = setTimeout(() => connect(state), RETRY[state.retries++] * (0.75 + Math.random() * 0.5));
    });
  };
  for (const [direction, source, target] of [['out', local, remote], ['in', remote, local]]) states[direction] = { direction, source, target, ws: null, pending: [], pendingBytes: 0, queue: [], generation: 0, running: false, abort: null, retries: 0, idle: false, ids: new Set(), speaking: false, silenceBytes: 0 };
  if (!key || !VOICES[local] || !VOICES[remote] || typeof emit !== 'function' || typeof fail !== 'function') queueMicrotask(() => terminal('invalid_configuration'));
  else for (const state of Object.values(states)) connect(state);
  return {
    audio(direction, base64Pcm16k) {
      const state = states[direction];
      if (closed || !state || (muted && direction === 'out')) return;
      let bytes; try { bytes = decode64(base64Pcm16k); } catch { return terminal('invalid_audio'); }
      if (!bytes.length || bytes.length % 2 || bytes.length > MAX_WAITING) return terminal('invalid_audio');
      const voiced = loud(bytes);
      if (state.idle && !voiced) return;
      if (voiced) {
        state.silenceBytes = 0;
        if (!state.speaking) { state.speaking = true; invalidate(state); invalidate(states[direction === 'out' ? 'in' : 'out']); }
      } else {
        state.silenceBytes += bytes.length;
        if (state.silenceBytes >= 19200) state.speaking = false;
        if (state.silenceBytes > 35200) return;
      }
      if (state.idle && !state.ws) connect(state);
      if (state.ws?.readyState === 1) { try { send(state, bytes); } catch { terminal('connection_failed'); } }
      else { if (state.pendingBytes + bytes.length > MAX_WAITING) return terminal('queue_overflow'); state.pending.push(bytes); state.pendingBytes += bytes.length; }
    },
    mute(value) { muted = !!value; if (muted) { invalidate(states.out); states.out.pending.length = 0; states.out.pendingBytes = 0; } },
    close,
  };
}
