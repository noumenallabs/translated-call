// Runs in WhatsApp Web's own page context (MAIN world) before WhatsApp's scripts.
// 1. Microphone swap: any getUserMedia() call that asks for audio gets a track that carries
//    ONLY the interpreter's translated voice and chime, never the real microphone. Video is untouched.
// 2. Shopper tap: audio tracks received from the call's RTCPeerConnection are resampled to
//    16 kHz mono PCM16 and sent to the interpreter console.
// 3. Ducking: the console can lower the volume of WhatsApp's own playback of the shopper.
// Privacy: nothing is stored; audio only flows between this tab and the console tab.
(() => {
  if (window.__tcBridgeInstalled) return;
  window.__tcBridgeInstalled = true;

  const TO_PAGE = "tc-to-wa";
  const FROM_PAGE = "tc-from-wa";
  const TARGET_RATE = 16000;

  let ctx = null;
  let dest = null; // carries the translated voice into WhatsApp's "mic"
  let voiceGain = null;
  let captureBus = null; // mixes all remote audio tracks
  let captureNode = null;
  let nextTime = 0;
  const activeSources = new Set();
  const remoteTracks = new Set();
  const remoteMediaElements = new Set();
  let duckVolume = 1;
  let micSwapped = false;

  function post(msg) {
    window.postMessage({ ...msg, __tc: FROM_PAGE }, "*");
  }

  function postStatus() {
    post({
      type: "wa-status",
      micSwapped,
      remoteAudioTracks: [...remoteTracks].filter((t) => t.readyState === "live").length,
    });
  }

  function ensureCtx() {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: "interactive" });
      dest = ctx.createMediaStreamDestination();
      voiceGain = ctx.createGain();
      voiceGain.gain.value = 1;
      voiceGain.connect(dest);
    }
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    return ctx;
  }

  // Resume on any user gesture in case the context was created before one happened.
  for (const ev of ["pointerdown", "keydown"]) {
    window.addEventListener(ev, () => { if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {}); }, true);
  }

  // ---------- 1. Microphone swap ----------
  const md = navigator.mediaDevices;
  if (md && typeof md.getUserMedia === "function") {
    const originalGetUserMedia = md.getUserMedia.bind(md);
    const swapped = async function getUserMedia(constraints) {
      if (!constraints || !constraints.audio) {
        return originalGetUserMedia(constraints);
      }
      ensureCtx();
      const stream = constraints.video
        ? await originalGetUserMedia({ video: constraints.video })
        : new MediaStream();
      const track = dest.stream.getAudioTracks()[0].clone();
      stream.addTrack(track);
      micSwapped = true;
      postStatus();
      return stream;
    };
    try {
      Object.defineProperty(md, "getUserMedia", { value: swapped, configurable: true, writable: true });
    } catch {
      md.getUserMedia = swapped;
    }
  }

  // ---------- 2. Shopper tap ----------
  function ensureCapture() {
    ensureCtx();
    if (captureNode) return;
    captureBus = ctx.createGain();
    // ScriptProcessor (not AudioWorklet) because WhatsApp's CSP may block worklet module URLs.
    captureNode = ctx.createScriptProcessor(4096, 1, 1);
    const ratio = ctx.sampleRate / TARGET_RATE;
    let pos = 0; // fractional read position carried across buffers
    let carry = new Float32Array(0);
    captureNode.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      const buf = new Float32Array(carry.length + input.length);
      buf.set(carry, 0);
      buf.set(input, carry.length);
      const outLen = Math.floor((buf.length - pos) / ratio);
      if (outLen <= 0) { carry = buf; return; }
      const out = new Int16Array(outLen);
      let sumSq = 0;
      for (let i = 0; i < outLen; i++) {
        const start = pos + i * ratio;
        const end = start + ratio;
        let acc = 0;
        let n = 0;
        for (let j = Math.floor(start); j < Math.min(Math.ceil(end), buf.length); j++) { acc += buf[j]; n++; }
        const v = n ? acc / n : 0; // box filter ≈ anti-alias before decimation
        sumSq += v * v;
        const s = Math.max(-1, Math.min(1, v));
        out[i] = s < 0 ? s * 32768 : s * 32767;
      }
      const consumed = pos + outLen * ratio;
      const whole = Math.floor(consumed);
      pos = consumed - whole;
      carry = buf.slice(whole);
      const bytes = new Uint8Array(out.buffer);
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      post({ type: "shopper-pcm", sampleRate: TARGET_RATE, pcmBase64: btoa(bin), rms: Math.sqrt(sumSq / outLen) });
    };
    const sink = ctx.createGain();
    sink.gain.value = 0; // processor must be connected to run; keep it silent
    captureBus.connect(captureNode);
    captureNode.connect(sink);
    sink.connect(ctx.destination);
  }

  function tapRemoteTrack(track) {
    if (!track || track.kind !== "audio" || remoteTracks.has(track)) return;
    remoteTracks.add(track);
    ensureCapture();
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    src.connect(captureBus);
    track.addEventListener("ended", () => {
      try { src.disconnect(); } catch { /* ignore */ }
      remoteTracks.delete(track);
      postStatus();
    });
    postStatus();
  }

  const OriginalPC = window.RTCPeerConnection;
  if (typeof OriginalPC === "function") {
    class TappedPeerConnection extends OriginalPC {
      constructor(...args) {
        super(...args);
        this.addEventListener("track", (e) => tapRemoteTrack(e.track));
      }
    }
    window.RTCPeerConnection = TappedPeerConnection;
    if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = TappedPeerConnection;
  }

  // ---------- 3. Ducking WhatsApp's own playback of the shopper ----------
  const srcObjectDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
  if (srcObjectDesc && srcObjectDesc.set) {
    Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
      configurable: true,
      enumerable: srcObjectDesc.enumerable,
      get() { return srcObjectDesc.get.call(this); },
      set(value) {
        srcObjectDesc.set.call(this, value);
        if (value && typeof value.getAudioTracks === "function" && value.getAudioTracks().length > 0) {
          remoteMediaElements.add(this);
          try { this.volume = duckVolume; } catch { /* ignore */ }
        }
      },
    });
  }

  // ---------- translated voice playback into the swapped mic ----------
  function playPcm(pcmBase64, sampleRate) {
    ensureCtx();
    const bin = atob(pcmBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const int16 = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
    if (!int16.length) return;
    const floats = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) floats[i] = int16[i] < 0 ? int16[i] / 32768 : int16[i] / 32767;
    const buffer = ctx.createBuffer(1, floats.length, sampleRate || 24000);
    buffer.copyToChannel(floats, 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(voiceGain);
    const startAt = Math.max(ctx.currentTime + 0.02, nextTime);
    nextTime = startAt + buffer.duration;
    activeSources.add(src);
    src.onended = () => activeSources.delete(src);
    src.start(startAt);
  }

  function playChime() {
    ensureCtx();
    const now = ctx.currentTime + 0.01;
    for (const n of [{ f: 523.25, s: 0, d: 0.13 }, { f: 659.25, s: 0.11, d: 0.14 }]) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(n.f, now + n.s);
      g.gain.setValueAtTime(0.0001, now + n.s);
      g.gain.exponentialRampToValueAtTime(0.16, now + n.s + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + n.s + n.d);
      osc.connect(g);
      g.connect(voiceGain);
      osc.start(now + n.s);
      osc.stop(now + n.s + n.d + 0.02);
    }
  }

  function stopVoice() {
    for (const s of activeSources) { try { s.stop(); } catch { /* ended */ } }
    activeSources.clear();
    if (ctx) nextTime = ctx.currentTime;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.__tc !== TO_PAGE) return;
    switch (msg.type) {
      case "tts":
        if (typeof msg.pcmBase64 === "string") playPcm(msg.pcmBase64, Number(msg.sampleRate) || 24000);
        break;
      case "chime":
        playChime();
        break;
      case "stop":
        stopVoice();
        break;
      case "duck":
        duckVolume = Math.max(0, Math.min(1, Number(msg.volume)));
        if (!Number.isFinite(duckVolume)) duckVolume = 1;
        for (const el of remoteMediaElements) {
          if (!el.isConnected && !el.srcObject) { remoteMediaElements.delete(el); continue; }
          try { el.volume = duckVolume; } catch { /* ignore */ }
        }
        break;
      case "status?":
        postStatus();
        break;
      default:
        break;
    }
  });

  postStatus();
})();
