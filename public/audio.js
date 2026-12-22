/*
 * Browser audio routing, capture, playback, chimes, ducking, mic gate,
 * silent-input alarm, and Cable A/B loopback self-tests.
 * Per docs/SPEC.md v1.2 §6, §7.1, §7.5, §7.6.
 *
 * Privacy: localStorage stores ONLY audio device labels and IDs (never text, names, or audio).
 */

const DEVICE_STORAGE_KEY = 'tc.audioDevices.v1';
const SILENT_ALARM_MS = 20_000;
const SILENT_RMS_THRESHOLD = 0.004;

export function loadSavedDevices() {
  try {
    const raw = localStorage.getItem(DEVICE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveDeviceSelection(selection) {
  try {
    localStorage.setItem(DEVICE_STORAGE_KEY, JSON.stringify(selection));
  } catch {
    // Ignore storage quota errors
  }
}

export function resolveDeviceId(devices, savedEntry, fallbackPatterns = []) {
  if (savedEntry) {
    // Prefer exact label match first because Chrome deviceIds can change after reboot (§6.2)
    if (savedEntry.label) {
      const byLabel = devices.find((d) => d.label && d.label === savedEntry.label);
      if (byLabel) return byLabel.deviceId;
    }
    if (savedEntry.deviceId) {
      const byId = devices.find((d) => d.deviceId === savedEntry.deviceId);
      if (byId) return byId.deviceId;
    }
  }
  for (const pat of fallbackPatterns) {
    const found = devices.find((d) => d.label && pat.test(d.label));
    if (found) return found.deviceId;
  }
  return devices[0]?.deviceId || '';
}

function pcm16ToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToInt16(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 2));
}

function int16ToFloat32(int16) {
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    out[i] = int16[i] < 0 ? int16[i] / 32768 : int16[i] / 32767;
  }
  return out;
}

async function applySinkId(ctx, deviceId) {
  if (!ctx || typeof ctx.setSinkId !== 'function') {
    return { supported: false, applied: false };
  }
  if (!deviceId || deviceId === 'default') {
    try {
      await ctx.setSinkId('');
      return { supported: true, applied: true };
    } catch {
      return { supported: true, applied: false };
    }
  }
  try {
    await ctx.setSinkId(deviceId);
    return { supported: true, applied: true };
  } catch {
    return { supported: true, applied: false };
  }
}

export class ConsoleAudioEngine {
  constructor({ onAudioChunk, onLevels, onSilentAlarm, onMicGateChange, bridge = null } = {}) {
    this.onAudioChunk = onAudioChunk || (() => {});
    // 'whatsapp-web': call runs in WhatsApp Web with the bridge extension (no virtual cables).
    // 'cables': WhatsApp for Windows with VB-CABLE A/B (SPEC §6.1).
    this.bridge = bridge;
    this.mode = 'cables';
    this._bridgeShopperEndMs = 0;
    this._bridgeTimers = new Set();
    this._lastDuckVolume = null;
    this._autoStylistId = '';
    this._knownInputIds = null;
    this._deviceChangeHandler = null;
    this.onLevels = onLevels || (() => {});
    this.onSilentAlarm = onSilentAlarm || (() => {});
    this.onMicGateChange = onMicGateChange || (() => {});

    this.devices = {
      shopperIn: '',   // Cable A output
      stylistIn: '',   // Headset mic
      shopperOut: '',  // Cable B input
      stylistOut: '',  // Headset output
    };

    this.running = false;
    this.hearWhatSheHears = false;
    this.duckOriginal = true;
    this.micGated = false;
    this.ownerPlayingCount = 0;
    this.customerPlayingCount = 0;
    this.greetingDone = false;
    this.lastShopperSoundMs = 0;
    this.silentAlarmActive = false;
    this._silentCheckTimer = null;

    this._captureCtx = null;
    this._shopperOutCtx = null; // Cable B
    this._stylistOutCtx = null; // Headset

    this._shopperStream = null;
    this._stylistStream = null;
    this._shopperWorklet = null;
    this._stylistWorklet = null;
    this._shopperMonitorGain = null;

    this._shopperNextTime = 0;
    this._stylistNextTime = 0;
    this._activeShopperSources = new Set();
    this._activeStylistSources = new Set();
    this._activeMirrorSources = new Set();

    this._shopperLevel = 0;
    this._stylistLevel = 0;
    this._levelEmitTs = 0;
    this._seq = { shopper: 0, stylist: 0 };
  }

  async ensureMicPermission() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('this browser has no microphone access');
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
  }

  async listDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return { inputs: [], outputs: [], setSinkIdSupported: false };
    }
    const all = await navigator.mediaDevices.enumerateDevices();
    return {
      inputs: all.filter((d) => d.kind === 'audioinput'),
      outputs: all.filter((d) => d.kind === 'audiooutput'),
      setSinkIdSupported: typeof AudioContext !== 'undefined' && typeof AudioContext.prototype.setSinkId === 'function',
    };
  }

  setDevices(ids) {
    this.devices = { ...this.devices, ...ids };
    if (this._shopperOutCtx && ids.shopperOut !== undefined) {
      void applySinkId(this._shopperOutCtx, this.devices.shopperOut);
    }
    if (this._stylistOutCtx && ids.stylistOut !== undefined) {
      void applySinkId(this._stylistOutCtx, this.devices.stylistOut);
    }
  }

  setMode(mode) {
    this.mode = mode === 'whatsapp-web' ? 'whatsapp-web' : 'cables';
  }

  get usesBridge() {
    return this.mode === 'whatsapp-web' && Boolean(this.bridge);
  }

  setHearWhatSheHears(enabled) {
    this.hearWhatSheHears = Boolean(enabled);
  }

  setDuckOriginal(enabled) {
    this.duckOriginal = Boolean(enabled);
    this._updateShopperMonitorGain();
  }

  markGreetingDone(isDone = true) {
    this.greetingDone = Boolean(isDone);
    if (isDone) {
      this.lastShopperSoundMs = Date.now();
      this._setSilentAlarm(false);
    } else {
      this._setSilentAlarm(false);
    }
  }

  _setSilentAlarm(active) {
    if (this.silentAlarmActive === active) return;
    this.silentAlarmActive = active;
    this.onSilentAlarm(active);
  }

  _updateShopperMonitorGain() {
    if (this.usesBridge) {
      // WhatsApp Web itself plays the shopper into the headset; duck it under the translation (§6.3).
      let volume = 1;
      if (this.running && this.ownerPlayingCount > 0) volume = this.duckOriginal ? 0.3 : 0.0;
      if (volume !== this._lastDuckVolume) {
        this._lastDuckVolume = volume;
        this.bridge.duck(volume);
      }
      return;
    }
    if (!this._shopperMonitorGain || !this._stylistOutCtx) return;
    const now = this._stylistOutCtx.currentTime;
    let target = 0;
    if (this.running) {
      if (this.ownerPlayingCount > 0) {
        // Duck shopper's own voice to 30% under the translation (§6.3)
        target = this.duckOriginal ? 0.3 : 0.0;
      } else {
        target = 0.85;
      }
    }
    try {
      this._shopperMonitorGain.gain.cancelScheduledValues(now);
      this._shopperMonitorGain.gain.setTargetAtTime(target, now, 0.04);
    } catch {
      this._shopperMonitorGain.gain.value = target;
    }
  }

  _updateMicGate() {
    const shouldGate = this.ownerPlayingCount > 0;
    if (shouldGate !== this.micGated) {
      this.micGated = shouldGate;
      this.onMicGateChange(shouldGate);
    }
    this._updateShopperMonitorGain();
  }

  async _ensureOutputContexts() {
    if (!this._shopperOutCtx || this._shopperOutCtx.state === 'closed') {
      this._shopperOutCtx = new AudioContext({ latencyHint: 'interactive' });
      await applySinkId(this._shopperOutCtx, this.devices.shopperOut);
    }
    if (this._shopperOutCtx.state === 'suspended') {
      await this._shopperOutCtx.resume();
    }

    if (!this._stylistOutCtx || this._stylistOutCtx.state === 'closed') {
      this._stylistOutCtx = new AudioContext({ latencyHint: 'interactive' });
      await applySinkId(this._stylistOutCtx, this.devices.stylistOut);
    }
    if (this._stylistOutCtx.state === 'suspended') {
      await this._stylistOutCtx.resume();
    }
  }

  async startCallAudio() {
    if (this.running) return;
    await this._ensureOutputContexts();

    this._captureCtx = new AudioContext({ latencyHint: 'interactive' });
    await this._captureCtx.audioWorklet.addModule('/worklet.js');

    if (this.usesBridge) {
      // Shopper's voice arrives from the WhatsApp Web call through the extension (already 16 kHz PCM16).
      this.bridge.onShopperPcm = (msg) => {
        this._handleShopperPcm({ rms: Number(msg.rms) || 0, sampleRate: msg.sampleRate, pcmBase64: msg.pcmBase64 });
      };
    } else {
      // Cable A (shopper): ALL browser processing OFF (§7.1)
      const shopperConstraints = {
        audio: {
          ...(this.devices.shopperIn ? { deviceId: { exact: this.devices.shopperIn } } : {}),
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      };
      this._shopperStream = await navigator.mediaDevices.getUserMedia(shopperConstraints);
      const shopperSrc = this._captureCtx.createMediaStreamSource(this._shopperStream);
      this._shopperWorklet = new AudioWorkletNode(this._captureCtx, 'pcm16-resampler');
      shopperSrc.connect(this._shopperWorklet);
      this._shopperWorklet.port.onmessage = (event) => {
        const msg = event.data;
        if (!msg || msg.type !== 'pcm') return;
        this._handleShopperPcm({ rms: msg.rms, sampleRate: msg.sampleRate, pcmBase64: pcm16ToBase64(msg.pcm) });
      };

      // Optional live shopper monitor into stylist headset (ducked to 30% under the translation)
      const monitorSrc = this._stylistOutCtx.createMediaStreamSource(this._shopperStream);
      this._shopperMonitorGain = this._stylistOutCtx.createGain();
      this._shopperMonitorGain.gain.value = 0.85;
      monitorSrc.connect(this._shopperMonitorGain);
      this._shopperMonitorGain.connect(this._stylistOutCtx.destination);
    }

    await this._openStylistCapture();
    this._watchDeviceChanges();

    this.running = true;
    this.lastShopperSoundMs = Date.now();
    this._lastDuckVolume = null;
    this._updateShopperMonitorGain();

    // 20 s silent-input alarm after Greet (§6.4)
    this._silentCheckTimer = setInterval(() => {
      if (!this.running || !this.greetingDone) return;
      const elapsedSilent = Date.now() - this.lastShopperSoundMs;
      if (elapsedSilent >= SILENT_ALARM_MS) {
        this._setSilentAlarm(true);
      }
    }, 1000);
  }

  _handleShopperPcm({ rms, sampleRate, pcmBase64 }) {
    this._shopperLevel = Math.min(1, rms * 5);
    if (rms > SILENT_RMS_THRESHOLD) {
      this.lastShopperSoundMs = Date.now();
      if (this.silentAlarmActive) this._setSilentAlarm(false);
    }
    this._maybeEmitLevels();
    if (!this.running) return;
    this.onAudioChunk({
      direction: 'shopper',
      seq: this._seq.shopper++,
      sampleRate,
      pcmBase64,
    });
  }

  /** The stylist mic to use: the chosen device, else the last one plugged in, else the system default. */
  _stylistDeviceId() {
    return this.devices.stylistIn || this._autoStylistId || '';
  }

  async _openStylistCapture() {
    try { this._stylistWorklet?.disconnect(); } catch { /* ignore */ }
    this._stylistStream?.getTracks().forEach((t) => t.stop());

    const deviceId = this._stylistDeviceId();
    // Headset mic (stylist): noiseSuppression ON, echoCancellation OFF, autoGainControl OFF (§7.1)
    const constraints = (id) => ({
      audio: {
        ...(id ? { deviceId: { exact: id } } : {}),
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: false,
      },
    });
    try {
      this._stylistStream = await navigator.mediaDevices.getUserMedia(constraints(deviceId));
    } catch (err) {
      if (!deviceId) throw err;
      // Chosen or plugged-in device went away: fall back to the system default mic.
      this._stylistStream = await navigator.mediaDevices.getUserMedia(constraints(''));
    }

    const stylistSrc = this._captureCtx.createMediaStreamSource(this._stylistStream);
    this._stylistWorklet = new AudioWorkletNode(this._captureCtx, 'pcm16-resampler');
    stylistSrc.connect(this._stylistWorklet);
    this._stylistWorklet.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'pcm') return;
      this._stylistLevel = Math.min(1, msg.rms * 5);
      this._maybeEmitLevels();
      // Mic gate while a translation is playing in the headset (§6.4)
      if (!this.running || this.micGated) return;
      this.onAudioChunk({
        direction: 'stylist',
        seq: this._seq.stylist++,
        sampleRate: msg.sampleRate,
        pcmBase64: pcm16ToBase64(msg.pcm),
      });
    };
  }

  /** Follow headsets being plugged in or out during a call when no fixed mic is chosen. */
  _watchDeviceChanges() {
    const md = navigator.mediaDevices;
    if (!md || typeof md.addEventListener !== 'function' || this._deviceChangeHandler) return;
    const snapshot = async () => {
      const all = await md.enumerateDevices().catch(() => []);
      return all.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
    };
    void snapshot().then((inputs) => {
      this._knownInputIds = new Set(inputs.map((d) => d.deviceId));
    });
    this._deviceChangeHandler = async () => {
      const inputs = await snapshot();
      const ids = new Set(inputs.map((d) => d.deviceId));
      const added = inputs.filter((d) => this._knownInputIds && !this._knownInputIds.has(d.deviceId));
      this._knownInputIds = ids;
      const before = this._stylistDeviceId();
      if (added.length > 0) {
        this._autoStylistId = added[added.length - 1].deviceId;
      } else if (this._autoStylistId && !ids.has(this._autoStylistId)) {
        this._autoStylistId = '';
      }
      const fixedGone = this.devices.stylistIn && !ids.has(this.devices.stylistIn);
      if (fixedGone) this.devices.stylistIn = '';
      if (this.running && (this._stylistDeviceId() !== before || fixedGone)) {
        await this._openStylistCapture().catch(() => {});
      }
    };
    md.addEventListener('devicechange', this._deviceChangeHandler);
  }

  _maybeEmitLevels() {
    const now = performance.now();
    if (now - this._levelEmitTs < 80) return;
    this._levelEmitTs = now;
    this.onLevels({
      shopper: this._shopperLevel,
      stylist: this._stylistLevel,
    });
  }

  async stopCallAudio() {
    this.running = false;
    if (this._deviceChangeHandler) {
      navigator.mediaDevices?.removeEventListener?.('devicechange', this._deviceChangeHandler);
      this._deviceChangeHandler = null;
    }
    if (this.bridge) this.bridge.onShopperPcm = null;
    this.greetingDone = false;
    this._setSilentAlarm(false);

    if (this._silentCheckTimer) {
      clearInterval(this._silentCheckTimer);
      this._silentCheckTimer = null;
    }

    this.stopAllVoice();

    try {
      this._shopperWorklet?.disconnect();
      this._stylistWorklet?.disconnect();
      this._shopperMonitorGain?.disconnect();
    } catch {
      // Ignore disconnect errors
    }

    this._shopperStream?.getTracks().forEach((t) => t.stop());
    this._stylistStream?.getTracks().forEach((t) => t.stop());
    this._shopperStream = null;
    this._stylistStream = null;
    this._shopperWorklet = null;
    this._stylistWorklet = null;
    this._shopperMonitorGain = null;

    if (this._captureCtx && this._captureCtx.state !== 'closed') {
      await this._captureCtx.close().catch(() => {});
    }
    this._captureCtx = null;
    this.ownerPlayingCount = 0;
    this.customerPlayingCount = 0;
    this._updateMicGate();
  }

  /* 250 ms soft two-note chime to shopper on Cable B (§7.5) */
  async playChime() {
    try {
      await this._ensureOutputContexts();
      if (this.usesBridge) {
        this.bridge.chime();
      } else {
        this._playTwoNoteChimeOnContext(this._shopperOutCtx);
      }
      if (this.hearWhatSheHears) {
        this._playTwoNoteChimeOnContext(this._stylistOutCtx, 0.25);
      }
    } catch {
      // Non-fatal in mock/headless browsers
    }
  }

  _playTwoNoteChimeOnContext(ctx, gainScale = 0.16) {
    const now = ctx.currentTime + 0.01;
    const notes = [
      { freq: 523.25, start: 0.0, dur: 0.13 }, // C5
      { freq: 659.25, start: 0.11, dur: 0.14 }, // E5
    ];
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(gainScale, now + n.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
  }

  /* Headset ticks (§6.3, §7.4, §7.6, §12): your_turn | check_number | warning | reconnect */
  async playTick(kind = 'your_turn') {
    try {
      await this._ensureOutputContexts();
      const ctx = this._stylistOutCtx;
      const now = ctx.currentTime + 0.01;
      const schedulePulse = (offset, freq, dur, amp) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now + offset);
        gain.gain.setValueAtTime(0.0001, now + offset);
        gain.gain.exponentialRampToValueAtTime(amp, now + offset + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + offset);
        osc.stop(now + offset + dur + 0.02);
      };

      if (kind === 'check_number') {
        // Distinct double tick for Check number (§7.4)
        schedulePulse(0, 880, 0.075, 0.14);
        schedulePulse(0.115, 740, 0.09, 0.14);
      } else if (kind === 'warning' || kind === 'alarm') {
        schedulePulse(0, 440, 0.11, 0.16);
        schedulePulse(0.16, 392, 0.14, 0.16);
      } else if (kind === 'reconnect') {
        schedulePulse(0, 520, 0.08, 0.11);
      } else {
        // Soft "your turn" single tick (§7.6)
        schedulePulse(0, 660, 0.07, 0.09);
      }
    } catch {
      // Ignore if audio context blocked
    }
  }

  /* Play streamed TTS PCM16 chunk. target: "shopper" (into the call) | "stylist" (owner's headset) */
  async playTtsPcm({ target, pcmBase64, sampleRate = 24000 }) {
    if (!pcmBase64) return;
    await this._ensureOutputContexts();

    const int16 = base64ToInt16(pcmBase64);
    if (int16.length === 0) return;
    const floats = int16ToFloat32(int16);

    if (target === 'shopper' && this.usesBridge) {
      // The translated voice goes into WhatsApp Web's (swapped) mic via the extension.
      this.bridge.playToCustomer(pcmBase64, sampleRate);
      const durMs = (int16.length / sampleRate) * 1000;
      const now = performance.now();
      const startMs = Math.max(now + 20, this._bridgeShopperEndMs);
      this._bridgeShopperEndMs = startMs + durMs;
      this.customerPlayingCount += 1;
      const timer = setTimeout(() => {
        this._bridgeTimers.delete(timer);
        this.customerPlayingCount = Math.max(0, this.customerPlayingCount - 1);
      }, this._bridgeShopperEndMs - now);
      this._bridgeTimers.add(timer);
      if (this.hearWhatSheHears) this._mirrorToStylist(floats, sampleRate);
    } else if (target === 'shopper') {
      const ctx = this._shopperOutCtx;
      const buf = ctx.createBuffer(1, floats.length, sampleRate);
      buf.copyToChannel(floats, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      const startAt = Math.max(ctx.currentTime + 0.02, this._shopperNextTime);
      this._shopperNextTime = startAt + buf.duration;
      this.customerPlayingCount += 1;
      this._activeShopperSources.add(src);
      src.onended = () => {
        this._activeShopperSources.delete(src);
        this.customerPlayingCount = Math.max(0, this.customerPlayingCount - 1);
      };
      src.start(startAt);

      // Optional mirror to stylist headset ("Hear what she hears")
      if (this.hearWhatSheHears) {
        const mCtx = this._stylistOutCtx;
        const mBuf = mCtx.createBuffer(1, floats.length, sampleRate);
        mBuf.copyToChannel(floats, 0);
        const mSrc = mCtx.createBufferSource();
        const mGain = mCtx.createGain();
        mGain.gain.value = 0.72;
        mSrc.buffer = mBuf;
        mSrc.connect(mGain);
        mGain.connect(mCtx.destination);
        const mStart = Math.max(mCtx.currentTime + 0.02, this._stylistNextTime);
        mSrc.start(mStart);
        this._activeMirrorSources.add(mSrc);
        mSrc.onended = () => this._activeMirrorSources.delete(mSrc);
      }
    } else {
      const ctx = this._stylistOutCtx;
      const buf = ctx.createBuffer(1, floats.length, sampleRate);
      buf.copyToChannel(floats, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      const startAt = Math.max(ctx.currentTime + 0.02, this._stylistNextTime);
      this._stylistNextTime = startAt + buf.duration;
      this.ownerPlayingCount += 1;
      this._activeStylistSources.add(src);
      this._updateMicGate();
      src.onended = () => {
        this._activeStylistSources.delete(src);
        this.ownerPlayingCount = Math.max(0, this.ownerPlayingCount - 1);
        this._updateMicGate();
      };
      src.start(startAt);
    }
  }

  _mirrorToStylist(floats, sampleRate) {
    const mCtx = this._stylistOutCtx;
    if (!mCtx) return;
    const mBuf = mCtx.createBuffer(1, floats.length, sampleRate);
    mBuf.copyToChannel(floats, 0);
    const mSrc = mCtx.createBufferSource();
    const mGain = mCtx.createGain();
    mGain.gain.value = 0.72;
    mSrc.buffer = mBuf;
    mSrc.connect(mGain);
    mGain.connect(mCtx.destination);
    mSrc.start(Math.max(mCtx.currentTime + 0.02, this._stylistNextTime));
    this._activeMirrorSources.add(mSrc);
    mSrc.onended = () => this._activeMirrorSources.delete(mSrc);
  }

  getRemainingShopperMs() {
    if (this.usesBridge) {
      return Math.max(0, Math.round(this._bridgeShopperEndMs - performance.now()));
    }
    if (!this._shopperOutCtx) return 0;
    return Math.max(0, Math.round((this._shopperNextTime - this._shopperOutCtx.currentTime) * 1000));
  }

  stopShopperVoice() {
    if (this.bridge) {
      this.bridge.stopVoice();
      for (const t of this._bridgeTimers) clearTimeout(t);
      this._bridgeTimers.clear();
      this._bridgeShopperEndMs = 0;
    }
    for (const src of this._activeShopperSources) {
      try { src.stop(); } catch { /* already ended */ }
    }
    this._activeShopperSources.clear();
    for (const src of this._activeMirrorSources) {
      try { src.stop(); } catch { /* already ended */ }
    }
    this._activeMirrorSources.clear();
    this.customerPlayingCount = 0;
    if (this._shopperOutCtx) {
      this._shopperNextTime = this._shopperOutCtx.currentTime;
    }
  }

  stopAllVoice() {
    this.stopShopperVoice();
    for (const src of this._activeStylistSources) {
      try { src.stop(); } catch { /* already ended */ }
    }
    this._activeStylistSources.clear();
    this.ownerPlayingCount = 0;
    if (this._stylistOutCtx) {
      this._stylistNextTime = this._stylistOutCtx.currentTime;
    }
    this._updateMicGate();
  }

  /* Self-test §6.4 steps 1 & 2: Play 1 kHz tone into outputDeviceId, measure RMS on inputDeviceId */
  async runLoopbackTest({ inputDeviceId, outputDeviceId, freq = 997, durationMs = 650 }) {
    if (!inputDeviceId || !outputDeviceId) {
      return { ok: false, peakRms: 0, reason: 'device_missing' };
    }
    let outCtx;
    let inCtx;
    let stream;
    try {
      outCtx = new AudioContext();
      const sinkRes = await applySinkId(outCtx, outputDeviceId);
      if (sinkRes.supported && !sinkRes.applied) {
        return { ok: false, peakRms: 0, reason: 'sink_failed' };
      }

      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: inputDeviceId },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      inCtx = new AudioContext();
      const src = inCtx.createMediaStreamSource(stream);
      const analyser = inCtx.createAnalyser();
      analyser.fftSize = 1024;
      src.connect(analyser);

      const bins = new Float32Array(analyser.frequencyBinCount);
      const binWidth = inCtx.sampleRate / analyser.fftSize;
      const targetBin = Math.round(freq / binWidth);

      // Baseline check
      await new Promise((r) => setTimeout(r, 80));
      analyser.getFloatFrequencyData(bins);
      const baselineDb = bins[targetBin] ?? -100;

      // Play pure tone into virtual cable
      const osc = outCtx.createOscillator();
      const gain = outCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.value = 0.22;
      osc.connect(gain);
      gain.connect(outCtx.destination);
      osc.start();

      let maxTargetDb = -120;
      let maxRms = 0;
      const timeData = new Float32Array(analyser.fftSize);
      const start = performance.now();
      while (performance.now() - start < durationMs) {
        await new Promise((r) => setTimeout(r, 60));
        analyser.getFloatFrequencyData(bins);
        analyser.getFloatTimeDomainData(timeData);
        const localPeak = Math.max(
          bins[Math.max(0, targetBin - 1)] ?? -120,
          bins[targetBin] ?? -120,
          bins[Math.min(bins.length - 1, targetBin + 1)] ?? -120,
        );
        if (localPeak > maxTargetDb) maxTargetDb = localPeak;
        let sum = 0;
        for (let i = 0; i < timeData.length; i++) sum += timeData[i] * timeData[i];
        const rms = Math.sqrt(sum / timeData.length);
        if (rms > maxRms) maxRms = rms;
      }

      osc.stop();
      const riseDb = maxTargetDb - baselineDb;
      const ok = (maxTargetDb > -52 && riseDb > 12) || maxRms > 0.03;
      return { ok, peakRms: maxRms, targetDb: Math.round(maxTargetDb), riseDb: Math.round(riseDb) };
    } catch (err) {
      return { ok: false, peakRms: 0, reason: err?.name || 'error' };
    } finally {
      stream?.getTracks().forEach((t) => t.stop());
      await outCtx?.close().catch(() => {});
      await inCtx?.close().catch(() => {});
    }
  }

  /* Self-test §6.4 step 3: 2-second headset mic level meter */
  async runMicLevelTest({ inputDeviceId, durationMs = 2000, onLevel }) {
    let ctx;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(inputDeviceId ? { deviceId: { exact: inputDeviceId } } : {}),
          echoCancellation: false,
          noiseSuppression: true,
          autoGainControl: false,
        },
      });
      ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      let peak = 0;
      const start = performance.now();
      while (performance.now() - start < durationMs) {
        await new Promise((r) => setTimeout(r, 50));
        analyser.getFloatTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / data.length);
        const norm = Math.min(1, rms * 5.5);
        if (norm > peak) peak = norm;
        if (onLevel) onLevel(norm, (performance.now() - start) / durationMs);
      }
      return { ok: peak > 0.06, peak };
    } catch (err) {
      return { ok: false, peak: 0, reason: err?.name || 'error' };
    } finally {
      stream?.getTracks().forEach((t) => t.stop());
      await ctx?.close().catch(() => {});
    }
  }
}
