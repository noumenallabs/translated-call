/*
 * Link to the "Translated Call bridge" Chrome extension (extension/ folder).
 * With it, the call runs in WhatsApp Web in Chrome and no virtual audio cables are needed:
 *   - translated voice + chime go into WhatsApp's microphone (the extension swaps it),
 *   - the shopper's voice comes back from the call as 16 kHz PCM16.
 * Messages travel page <-> extension via window.postMessage on this page's own origin.
 */

export class WhatsAppBridge {
  constructor() {
    this.extensionReady = false;
    this.waConnected = false;
    this.micSwapped = false;
    this.remoteAudioTracks = 0;
    this.onShopperPcm = null;
    this._statusListeners = new Set();
    this._helloTimer = null;

    window.addEventListener('message', (event) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const msg = event.data;
      if (!msg || msg.__tc !== 'from-ext') return;
      this._handle(msg);
    });

    this._sayHello();
  }

  _sayHello() {
    let tries = 0;
    const hello = () => {
      if (this.extensionReady || tries++ > 20) {
        clearInterval(this._helloTimer);
        return;
      }
      this.send({ type: 'hello' });
    };
    hello();
    this._helloTimer = setInterval(hello, 500);
  }

  _handle(msg) {
    switch (msg.type) {
      case 'ext-ready':
        this.extensionReady = true;
        this.send({ type: 'status?' });
        this._emitStatus();
        break;
      case 'status':
        this.extensionReady = true;
        this.waConnected = Boolean(msg.waConnected);
        if (!this.waConnected) {
          this.micSwapped = false;
          this.remoteAudioTracks = 0;
        }
        this._emitStatus();
        break;
      case 'wa-status':
        this.extensionReady = true;
        this.waConnected = true;
        this.micSwapped = Boolean(msg.micSwapped) || this.micSwapped;
        this.remoteAudioTracks = Number(msg.remoteAudioTracks) || 0;
        this._emitStatus();
        break;
      case 'shopper-pcm':
        if (this.onShopperPcm && typeof msg.pcmBase64 === 'string') {
          this.onShopperPcm(msg);
        }
        break;
      default:
        break;
    }
  }

  _emitStatus() {
    for (const fn of this._statusListeners) {
      try { fn(this.status()); } catch { /* ignore */ }
    }
  }

  onStatus(fn) {
    this._statusListeners.add(fn);
    return () => this._statusListeners.delete(fn);
  }

  status() {
    return {
      extensionReady: this.extensionReady,
      waConnected: this.waConnected,
      micSwapped: this.micSwapped,
      remoteAudioTracks: this.remoteAudioTracks,
    };
  }

  /** Resolves true once the extension answers, false after timeoutMs. */
  waitForExtension(timeoutMs = 2500) {
    if (this.extensionReady) return Promise.resolve(true);
    return new Promise((resolve) => {
      const off = this.onStatus((s) => {
        if (s.extensionReady) {
          off();
          clearTimeout(timer);
          resolve(true);
        }
      });
      const timer = setTimeout(() => {
        off();
        resolve(this.extensionReady);
      }, timeoutMs);
      this.send({ type: 'hello' });
    });
  }

  send(msg) {
    window.postMessage({ ...msg, __tc: 'to-ext' }, window.location.origin);
  }

  playToCustomer(pcmBase64, sampleRate) {
    this.send({ type: 'tts', pcmBase64, sampleRate });
  }

  chime() {
    this.send({ type: 'chime' });
  }

  stopVoice() {
    this.send({ type: 'stop' });
  }

  duck(volume) {
    this.send({ type: 'duck', volume });
  }
}
