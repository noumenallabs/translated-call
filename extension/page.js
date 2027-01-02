// Runs in WhatsApp Web's own page, before WhatsApp's code. Gives WhatsApp a microphone we can switch between
// the owner's voice and the translated one, listens to the customer's voice, and says when there is a call.
// The messages are described in docs/EXTENSION.md. If anything here fails, WhatsApp gets what it asked for, untouched.
(() => {
  const KEY = Symbol.for('translated-call');
  const FRAME = 0.04; // seconds of audio in one message
  const FADE = 0.008; // between the owner's voice and the translated one: no click, and no syllable gets through
  const DUCKED = 0.3; // the customer's own voice under its translation
  const ECHO = 0.3; // seconds the customer's own voice stays lowered after a translation, and the longest gap inside one
  const HISS = 0.0012; // see hiss()
  const PAUSED_TOO_LONG = 2000; // ms; see keepRunning()

  if (window[KEY] || window.top !== window) return;

  // The call window's code runs in the tab, and so must its microphone. All it needs is the hook.
  try {
    // A window WhatsApp wrote to before it loaded has the tab's own address. A popup has no menu bar.
    const isCallWindow = location.href === 'about:blank' || location.pathname.startsWith('/call/popout') || !menubar.visible;
    if (isCallWindow && window.opener?.[KEY]) {
      window.opener[KEY](window);
      return;
    }
  } catch {
    // An opener on another site
  }
  Object.defineProperty(window, KEY, { value: hookMicrophone });

  const none = { state: 'none', id: null, muted: false, raw: false, stuck: false };
  let call = none;
  let on = false; // translation: the customer hears only the translated voice
  let mixer = null; // { ctx, voice, translated }, while there is a call
  let raw = null; // the real microphone, when WhatsApp got it because ours failed
  const mics = new Set(); // microphones WhatsApp has open for the call, the newest last
  const outputs = new Set(); // WhatsApp's connected playback nodes for the call, the newest last
  const toCustomer = createPlayer('customer');
  const toOwner = createPlayer('owner', duck);

  const newest = (set) => [...set].pop();

  // Diagnostics: counts and levels sent with the call every 2 seconds, so a silent side can be traced. No audio, no words.
  const stats = { gum: 0, gumForCall: 0, mixed: 0, mixFailed: 0, mixError: '', voiceMsgs: { customer: 0, owner: 0 },
    voiceDropped: 0, heard: { owner: 0, customer: 0 }, sent: { owner: 0, customer: 0 },
    gated: { off: 0, muted: 0 }, heardPeak: { owner: 0, customer: 0 }, samplesIn: { customer: 0, owner: 0 }, planned: { customer: 0, owner: 0 }, ended: { customer: 0, owner: 0 } };
  const peakOf = (analyser) => {
    if (!analyser) return null;
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let peak = 0;
    for (const v of data) peak = Math.max(peak, Math.abs(v));
    return Math.round(peak * 1000) / 1000;
  };

  function post(message) {
    window.postMessage({ __tc: 'page', ...message }, location.origin);
  }

  /* ---------- the microphone WhatsApp gets ---------- */

  function hookMicrophone(win) {
    const devices = win.navigator.mediaDevices;
    if (!devices?.getUserMedia) return;
    const native = devices.getUserMedia;
    devices.getUserMedia = function getUserMedia(constraints) {
      const opening = native.apply(this, arguments);
      stats.gum++;
      if (!isForCall(constraints)) return opening;
      stats.gumForCall++;
      return opening.then((real) => mix(real, !constraints.audio.sampleRate).catch((e) => {
        stats.mixFailed++;
        stats.mixError = String(e?.message ?? e).slice(0, 80);
        raw = real.getAudioTracks()[0];
        update();
        return real;
      }));
    };
  }

  /**
   * WhatsApp opens the microphone for a call with a sample rate, often before it says there is a call. Voice notes ask
   * for `audio: true` and are refused during a call, so then a plain request is for the call too (a permission given late).
   */
  function isForCall(constraints) {
    const audio = constraints?.audio;
    return Boolean(audio && (audio.sampleRate || calls?.activeCall || calls?.pendingOutgoingCall));
  }

  async function mix(stream, plain) {
    const real = stream.getAudioTracks()[0];
    if (!real) return stream;
    const { ctx, voice, translated } = await openMixer();
    const source = ctx.createMediaStreamSource(new MediaStream([real]));
    const own = ctx.createGain();
    own.gain.value = ownVoice({ plain });
    const out = ctx.createMediaStreamDestination();
    out.channelCount = 1;
    source.connect(own).connect(out);
    translated.connect(out);
    const meter = ctx.createAnalyser();
    meter.fftSize = 2048;
    own.connect(meter);
    translated.connect(meter);
    stats.mixed++;

    const track = out.stream.getAudioTracks()[0];
    const stop = track.stop.bind(track);
    const mic = { real, own, plain, meter, track };
    const stopListening = listen(source, voice, (sound) => mic === newest(mics) && heard('owner', sound));
    function close() {
      if (!mics.delete(mic)) return;
      stop();
      real.stop(); // Chrome's recording dot goes away
      stopListening();
      source.disconnect();
      translated.disconnect(out);
      translated.disconnect(meter);
      apply();
    }
    mics.add(mic);
    loudFrames = 0;
    ownerHeard = false; // another microphone, such as a headset just put on, may give nothing
    ownerLoudAt = 0;
    apply();

    // WhatsApp reads the device and what the browser already cleans up from the track, and watches for it to end or go mute.
    track.stop = close;
    for (const name of ['getSettings', 'getCapabilities', 'getConstraints', 'applyConstraints']) {
      track[name] = real[name].bind(real);
    }
    for (const name of ['label', 'muted']) Object.defineProperty(track, name, { get: () => real[name] });
    for (const name of ['mute', 'unmute']) real.addEventListener(name, () => track.dispatchEvent(new Event(name)));
    mic.lost = () => {
      if (!mics.has(mic)) return;
      close();
      track.dispatchEvent(new Event('ended'));
    };
    real.addEventListener('ended', mic.lost);
    return new MediaStream([track, ...stream.getVideoTracks()]);
  }

  /** A plain microphone opened while it still rings is for a voice note, not for the call. */
  function ownVoice({ plain }) {
    return on && !(plain && call.state === 'ringing') ? 0 : 1;
  }

  async function openMixer() {
    if (!mixer) {
      // No sound device of its own, so changing speakers can't stop it.
      const ctx = new AudioContext({ latencyHint: 'interactive', sinkId: { type: 'none' } });
      const voice = ctx.createGain();
      const translated = ctx.createGain();
      translated.gain.value = on ? 1 : 0;
      voice.connect(translated);
      hiss(ctx).connect(translated);
      const opened = { ctx, voice, translated, ran: false, announced: false, stuck: false, retry: 0, giveUp: 0 };
      mixer = opened;
      ctx.onstatechange = () => keepRunning(opened);
    }
    const { ctx } = mixer;
    if (ctx.state !== 'running') {
      await Promise.race([ctx.resume(), new Promise((resolve) => setTimeout(resolve, 500))]);
      if (ctx.state !== 'running') throw new Error('No audio');
    }
    mixer.ran = true;
    return mixer;
  }

  /**
   * The owner's voice goes to WhatsApp through this context, so while the browser has it paused the customer hears
   * nothing, and Off can't change that. It is started again, and what was waiting to be said is dropped: said late, it
   * would answer something else. If it won't start, the owner is told.
   */
  function keepRunning(opened) {
    if (mixer !== opened) return; // closed
    const running = opened.ctx.state === 'running';
    // The first news of it running is its start. It may arrive before the microphone is added, so nothing is done.
    if (running && !opened.announced) {
      opened.announced = opened.ran = true;
      return;
    }
    if (!opened.ran) return; // still starting: openMixer() waits for it
    // Anything else is a pause, also one that is over by the time we hear of it.
    opened.announced = true;
    lose(toCustomer.stop());
    if (running) {
      stopRetrying(opened);
      opened.stuck = false;
    } else {
      const resume = () => void opened.ctx.resume().catch(() => {});
      opened.retry ||= setInterval(resume, 500);
      opened.giveUp ||= setTimeout(() => {
        opened.stuck = true;
        update();
      }, PAUSED_TOO_LONG);
      resume();
    }
    apply();
    update();
  }

  function stopRetrying(opened) {
    clearInterval(opened.retry);
    clearTimeout(opened.giveUp);
    opened.retry = opened.giveUp = 0;
  }

  const isPaused = () => Boolean(mixer?.ran && mixer.ctx.state !== 'running');
  const lostVoices = new Set(); // ids of lines the customer will not hear, so that no tail of one plays later

  function lose(ids) {
    if (!ids.length) return;
    for (const id of ids) lostVoices.add(id);
    post({ type: 'voice-lost' });
  }

  /**
   * Between translations the customer would get digital silence, which WhatsApp takes for a broken microphone. It wants
   * more than -75 dBFS (WAWebVoipMicrophoneInputState), measured at 16 kHz. This is about -68 dBFS there: not audible.
   */
  function hiss(ctx) {
    const buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = (Math.random() * 2 - 1) * HISS;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.start();
    return source;
  }

  /** Puts `on`, the call and the open microphones into effect. */
  function apply() {
    if (!mixer) return;
    const { ctx, voice, translated } = mixer;
    fade(translated.gain, on ? 1 : 0, ctx);
    for (const mic of mics) fade(mic.own.gain, ownVoice(mic), ctx);
    // Without a microphone, or muted in WhatsApp, the customer hears nothing. Translated voices wait instead of getting lost.
    toCustomer.playInto(mics.size && !call.muted && ctx.state === 'running' ? { ctx, node: voice } : null);
    if (!mics.size && call.state === 'none') {
      stopRetrying(mixer);
      mixer = null;
      ctx.close();
    }
  }

  function fade(gain, value, ctx) {
    gain.cancelScheduledValues(ctx.currentTime);
    gain.setValueAtTime(gain.value, ctx.currentTime);
    gain.linearRampToValueAtTime(value, ctx.currentTime + FADE);
  }

  /* ---------- the customer's voice, on its way to the owner's ears ---------- */

  const connect = /** @type {(this: AudioNode, ...args: any[]) => any} */ (AudioNode.prototype.connect);
  const disconnect = /** @type {(this: AudioNode, ...args: any[]) => any} */ (AudioNode.prototype.disconnect);
  const callNodes = new WeakSet();
  const wired = new WeakMap(); // playback node -> output

  const NativeWorkletNode = window.AudioWorkletNode;
  window.AudioWorkletNode = new Proxy(NativeWorkletNode, {
    construct(target, args, newTarget) {
      const node = Reflect.construct(target, args, newTarget);
      if (/^voip-.*playback/.test(args[1])) callNodes.add(node);
      return node;
    },
  });

  AudioNode.prototype.connect = /** @type {any} */ (/** @this {AudioNode} */ function (destination, output, input) {
    // WhatsApp's fallback for old browsers is the only ScriptProcessor it connects to a stream.
    const isCallVoice = callNodes.has(this)
      || (this instanceof ScriptProcessorNode && destination instanceof MediaStreamAudioDestinationNode);
    if (isCallVoice && destination instanceof AudioNode && (output === undefined || output === 0)) {
      try {
        return wire(this, destination, input);
      } catch {
        // Then as WhatsApp asked
      }
    }
    return connect.call(this, ...arguments);
  });

  AudioNode.prototype.disconnect = /** @this {AudioNode} */ function () {
    const output = wired.get(this);
    if (!output) return disconnect.call(this, ...arguments);
    if (typeof arguments[0] === 'number' && arguments[0] !== 0) return disconnect.call(this, ...arguments);
    unwire(output, arguments[0] instanceof AudioNode ? arguments[0] : undefined);
  };

  function wire(node, destination, input) {
    let output = wired.get(node);
    if (!output) {
      const ctx = node.context;
      output = { ctx, source: node, own: ctx.createGain(), voice: ctx.createGain(), to: new Set() };
      wired.set(node, output);
    }
    if (!output.to.size) {
      connect.call(node, output.own);
      output.stopListening = listen(node, output.voice, (sound) => output === newest(outputs) && heard('customer', sound));
    }
    if (input === undefined) {
      output.own.connect(destination);
      output.voice.connect(destination);
    } else {
      output.own.connect(destination, 0, input);
      output.voice.connect(destination, 0, input);
    }
    output.to.add(destination);
    outputs.delete(output);
    outputs.add(output);
    followOutput();
    return destination;
  }

  function unwire(output, destination) {
    for (const to of destination instanceof AudioNode ? [destination] : [...output.to]) {
      if (!output.to.delete(to)) continue;
      output.own.disconnect(to);
      output.voice.disconnect(to);
    }
    if (output.to.size) return;
    disconnect.call(output.source);
    output.stopListening();
    outputs.delete(output);
    followOutput();
  }

  // Translations for the owner go where WhatsApp plays the call, so they always use the speaker chosen there.
  function followOutput() {
    const output = newest(outputs);
    toOwner.playInto(output ? { ctx: output.ctx, node: output.voice } : null);
    if (output && waitingTick) tick(waitingTick);
    update();
  }

  /** Lowers the customer's own voice until `end`, or gives it back now. */
  function duck(end) {
    const output = newest(outputs);
    if (!output) return;
    const { gain } = output.own;
    const now = output.ctx.currentTime;
    gain.cancelScheduledValues(now);
    if (end) gain.setTargetAtTime(DUCKED, now, 0.015);
    gain.setTargetAtTime(1, end ? end + ECHO : now, 0.06);
  }

  let waitingTick = null;

  function tick(kind) {
    const output = newest(outputs);
    waitingTick = output ? null : kind; // while it rings there is nothing to play it in
    if (!output) return;
    const { ctx, voice } = output;
    for (const [at, hertz] of kind === 'alert' ? [[0, 440], [0.16, 392]] : [[0, 880], [0.12, 740]]) {
      const start = ctx.currentTime + 0.01 + at;
      const tone = ctx.createOscillator();
      const level = ctx.createGain();
      tone.frequency.value = hertz;
      level.gain.setValueAtTime(0.0001, start);
      level.gain.exponentialRampToValueAtTime(0.15, start + 0.01);
      level.gain.exponentialRampToValueAtTime(0.0001, start + 0.1);
      tone.connect(level).connect(voice);
      tone.start(start);
      tone.stop(start + 0.1);
    }
  }

  /* ---------- translated voices ---------- */

  /** Plays voices one after another. Without anywhere to play they wait, and go on from the same place later. */
  /** @param {string} to @param {(end?: number) => void} [onPlan] */
  function createPlayer(to, onPlan = () => {}) {
    let place = null; // { ctx, node }
    let queue = []; // { id, last, samples, rate, source?, start? }
    let end = -Infinity; // when the last one planned will have finished
    let resampler = null; // { id, from, rate, run }

    function plan(voice) {
      const { ctx, node } = place;
      const buffer = ctx.createBuffer(1, Math.max(1, voice.samples.length), voice.rate);
      buffer.copyToChannel(voice.samples, 0);
      voice.source = ctx.createBufferSource();
      voice.source.buffer = buffer;
      voice.source.connect(node);
      stats.planned[to] += voice.samples.length;
      voice.source.onended = () => {
        stats.ended[to]++;
        queue = queue.filter((other) => other !== voice);
        if (voice.last) post({ type: 'voice-end', to, id: voice.id });
      };
      voice.start = Math.max(end, ctx.currentTime + 0.03);
      end = voice.start + buffer.duration;
      voice.source.start(voice.start);
      onPlan(end);
    }

    function halt() {
      for (const { source } of queue) {
        if (!source) continue;
        source.onended = null;
        source.stop();
        source.disconnect();
      }
      end = -Infinity;
      onPlan();
    }

    return {
      add({ id, pcm, sampleRate, last }) {
        const rate = place?.ctx.sampleRate ?? 48000;
        if (resampler?.id !== id || resampler.from !== sampleRate || resampler.rate !== rate) {
          resampler = { id, from: sampleRate, rate, run: makeResampler(sampleRate, rate, makeFilterBank(sampleRate, rate)) };
        }
        const voice = { id, last, rate, samples: new Float32Array(resampler.run(fromBase64(pcm))) };
        stats.samplesIn[to] += voice.samples.length;
        queue.push(voice);
        if (place) plan(voice);
      },
      /** Returns the ids of the voices that had not finished. */
      stop() {
        halt();
        const dropped = queue.map((voice) => voice.id);
        queue = [];
        return dropped;
      },
      playInto(next) {
        if (next?.node === place?.node) return;
        if (place) {
          const now = place.ctx.currentTime;
          for (const voice of queue) {
            voice.samples = voice.samples.subarray(Math.max(0, Math.round((now - voice.start) * voice.rate)));
          }
          halt();
        }
        place = next;
        if (place) queue.forEach(plan);
      },
      // `rate` is what `planned` and `samplesIn` are counted at. It is often 16000 for the owner and 48000 for the customer.
      debug: () => ({ place: Boolean(place), rate: place?.ctx.sampleRate ?? null, queued: queue.length, unplanned: queue.filter((v) => !v.source).length,
        ahead: place ? Math.round((end - place.ctx.currentTime) * 100) / 100 : null }),
    };
  }

  /* ---------- listening ---------- */

  const modules = new WeakMap(); // context -> our worklet, loading
  let moduleUrl;

  /** Hands over what `node` plays as 16 kHz audio, and how loud `translation` is. Returns a function that stops it. */
  function listen(node, translation, onSound) {
    const ctx = node.context;
    let tap = null;
    let stopped = false;
    if (!modules.has(ctx)) {
      moduleUrl ??= URL.createObjectURL(new Blob([`(${worklet})(${makeResampler}, ${FRAME})`], { type: 'text/javascript' }));
      modules.set(ctx, ctx.audioWorklet.addModule(moduleUrl));
    }
    modules.get(ctx).then(() => {
      if (stopped) return;
      tap = new NativeWorkletNode(ctx, 'translated-call', {
        numberOfInputs: 2, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit',
      });
      tap.port.onmessage = (e) => onSound(e.data);
      connect.call(node, tap, 0, 0);
      connect.call(translation, tap, 0, 1);
    }).catch(() => {});
    return () => {
      stopped = true;
      if (!tap) return;
      tap.port.onmessage = null;
      tap.port.postMessage('stop');
      disconnect.call(translation, tap);
    };
  }

  let loudest = 0;
  const sides = { owner: 0, customer: 0 }; // the loudest of each since the last report, to say who is speaking
  const SPEECH = 0.011; // about -39 dBFS
  let levelDue = 0;
  // The owner's microphone giving next to nothing for a while: a muted or wrong device, often a Bluetooth headset.
  const QUIET = 0.01; // about -40 dBFS: speech close to any working microphone is louder
  const QUIET_FOR = 10_000; // ms of translation on without one louder moment
  let ownerLoudAt = 0;
  let ownerHeard = false;
  let loudFrames = 0; // A single click must not suppress the quiet-mic warning for the entire call.
  let micQuiet = false;
  function checkMicQuiet(loudness) {
    const now = performance.now();
    if (!ownerLoudAt || loudness >= QUIET) ownerLoudAt = now;
    const quiet = !ownerHeard && now - ownerLoudAt > QUIET_FOR;
    if (quiet !== micQuiet) {
      micQuiet = quiet;
      post({ type: 'mic-quiet', quiet });
    }
  }

  function heard(from, { pcm, loudness, translation }) {
    if (call.state !== 'connected') return;
    stats.heard[from]++;
    if (from === 'owner' && !ownerHeard) {
      loudFrames = !call.muted && loudness >= QUIET && translation <= SPEECH ? loudFrames + 1 : 0;
      ownerHeard = loudFrames >= 2;
    }
    if (from === 'owner' && on && !call.muted) checkMicQuiet(loudness);
    else if (from === 'owner') ownerLoudAt = 0;
    stats.heardPeak[from] = Math.max(stats.heardPeak[from], Math.round(loudness * 1000) / 1000);
    const isMuted = from === 'owner' && call.muted;
    loudest = Math.max(loudest, isMuted ? 0 : loudness, translation);
    // While a translation plays, what the owner's microphone picks up may only be that.
    if (!isMuted && !(from === 'owner' && translation > SPEECH)) sides[from] = Math.max(sides[from], loudness);
    if (performance.now() >= levelDue) {
      // -55 dBFS, a quiet room, is 0. -15 dBFS, a loud voice, is 1.
      const who = sides.owner >= sides.customer ? 'owner' : 'customer';
      post({ type: 'level', value: Math.min(1, Math.max(0, (20 * Math.log10(loudest) + 55) / 40)), ...(sides[who] > SPEECH && { who }) });
      loudest = sides.owner = sides.customer = 0;
      levelDue = performance.now() + 60;
    }
    // Both sides are always heard, even while a translation plays: the translator drops an echo of one
    // (the laptop's speaker heard by the owner's microphone) itself.
    if (!on || isMuted) {
      stats.gated[!on ? 'off' : 'muted']++;
      return;
    }
    stats.sent[from]++;
    post({ type: 'audio', from, pcm: toBase64(pcm) });
  }

  /** Runs in the audio thread. */
  function worklet(makeResampler, seconds) {
    registerProcessor('translated-call', class extends AudioWorkletProcessor {
      constructor() {
        super();
        this.input = new Float32Array(Math.round(sampleRate * seconds));
        this.filled = 0;
        this.power = [0, 0];
        this.resample = makeResampler(sampleRate, 16000);
        this.port.onmessage = () => { this.stopped = true; };
      }

      process([[voice], [translation]]) {
        for (let i = 0; i < 128; i++) {
          const v = voice ? voice[i] : 0;
          const t = translation ? translation[i] : 0;
          this.input[this.filled++] = v;
          this.power[0] += v * v;
          this.power[1] += t * t;
          if (this.filled === this.input.length) this.send();
        }
        return !this.stopped;
      }

      send() {
        const out = this.resample(this.input);
        const pcm = new Int16Array(out.length);
        for (let i = 0; i < out.length; i++) {
          const s = out[i];
          pcm[i] = (s > 1 ? 1 : s < -1 ? -1 : s) * 32767;
        }
        const buf = pcm.buffer;
        const loudness = Math.sqrt(this.power[0] / this.filled);
        const translation = Math.sqrt(this.power[1] / this.filled);
        this.port.postMessage({ pcm: buf, loudness, translation }, [buf]);
        this.filled = 0;
        this.power[0] = 0;
        this.power[1] = 0;
      }
    });
  }

  const filterBanks = new Map(); // "from:to" -> stateless polyphase windowed-sinc filter bank

  /** Builds or reuses polyphase windowed-sinc filter tables for a sample-rate pair. */
  function makeFilterBank(from, to) {
    if (from === to) return null;
    const key = `${from}:${to}`;
    const cached = filterBanks.get(key);
    if (cached) return cached;
    const divisor = (a, b) => (b ? divisor(b, a % b) : a);
    const up = to / divisor(from, to);
    const down = from / divisor(from, to);
    const cutoff = Math.min(1, to / from) * 0.92;
    const half = Math.ceil(20 / cutoff);
    const filters = Array.from({ length: up }, (_, phase) => {
      const filter = Float32Array.from({ length: 2 * half }, (_, tap) => {
        const x = tap - half + 1 - phase / up;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
        return sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / half));
      });
      const sum = filter.reduce((a, b) => a + b);
      return filter.map((tap) => tap / sum);
    });
    const bank = { up, down, half, filters };
    filterBanks.set(key, bank);
    return bank;
  }

  /**
   * Changes the sample rate of a stream of blocks using pre-allocated scratch buffers so the
   * real-time audio thread avoids per-frame allocations. Used here (with cached `bank`) and, as text, in the worklet.
   */
  function makeResampler(from, to, bank) {
    if (from === to) return (block) => block;
    const { up, down, half, filters } = bank ?? (() => {
      const divisor = (a, b) => (b ? divisor(b, a % b) : a);
      const u = to / divisor(from, to);
      const d = from / divisor(from, to);
      const cutoff = Math.min(1, to / from) * 0.92;
      const h = Math.ceil(20 / cutoff);
      const f = Array.from({ length: u }, (_, phase) => {
        const filter = Float32Array.from({ length: 2 * h }, (_, tap) => {
          const x = tap - h + 1 - phase / u;
          const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
          return sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / h));
        });
        const sum = filter.reduce((a, b) => a + b);
        return filter.map((tap) => tap / sum);
      });
      return { up: u, down: d, half: h, filters: f };
    })();
    const tapLen = 2 * half;
    const overlap = tapLen - 1;
    let joined = new Float32Array(overlap + 2048);
    let filled = overlap;
    let outBuf = new Float32Array(2048);
    let at = 0; // where the next output sample starts in `joined`, in steps of 1/up
    return (block) => {
      const total = filled + block.length;
      if (total > joined.length) {
        const grown = new Float32Array(total);
        grown.set(joined.subarray(0, filled));
        joined = grown;
      }
      joined.set(block, filled);
      const maxOut = Math.ceil((total * up) / down) + 2;
      if (maxOut > outBuf.length) outBuf = new Float32Array(maxOut);
      let written = 0;
      for (; Math.floor(at / up) + tapLen <= total; at += down) {
        const first = Math.floor(at / up);
        const filter = filters[at % up];
        let sum = 0;
        for (let i = 0; i < tapLen; i++) sum += joined[first + i] * filter[i];
        outBuf[written++] = sum;
      }
      const used = Math.min(Math.floor(at / up), total);
      const rem = total - used;
      joined.copyWithin(0, used, total);
      filled = rem;
      at -= used * up;
      return outBuf.subarray(0, written);
    };
  }

  /** Stack-safe ArrayBuffer -> base64 encoder (avoids spreading 1,280+ bytes onto the JS call stack). */
  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  function fromBase64(text) {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    return Float32Array.from(new Int16Array(bytes.buffer, 0, bytes.length >> 1), (s) => s / 32768);
  }

  /* ---------- the call ---------- */

  // WAWebVoipWaCallEnums.CallState
  const RINGING = [1, 2, 3, 4, 5, 8, 12, 15];
  const OVER = [7, 13];

  let calls = null; // WhatsApp's WAWebCallCollection
  let model = null; // its active call
  let modelId = null;

  function findCalls() {
    try {
      const found = window.require?.('WAWebCallCollection');
      const collection = found?.default ?? found;
      if (!collection || !('isInConnectedCall' in collection)) return; // activeCall is missing until the first call
      for (const event of ['change:activeCall', 'change:isInConnectedCall']) collection.on(event, update);
      calls = collection;
    } catch {
      // Not loaded yet
    }
  }

  function readCall() {
    if (!calls) findCalls();
    if (!calls) return guessCall();
    const active = calls.activeCall ?? null;
    if (active !== model) {
      const events = ['change:state', 'change:selfMicMuted'];
      for (const event of events) model?.off?.(event, update);
      model = active;
      modelId = null;
      for (const event of events) model?.on?.(event, update);
    }
    const state = model?.getState?.();
    if (!model || OVER.includes(state)) return none;
    modelId ??= model.id ? String(model.id) : null; // it can change when an outgoing call meets an incoming one
    // Between two calls isInConnectedCall can still be about the first.
    const isConnected = calls.isInConnectedCall && !RINGING.includes(state);
    const peer = readPeer(model);
    return { state: isConnected ? 'connected' : 'ringing', id: modelId, muted: Boolean(model.selfMicMuted), raw: isRaw(), stuck: isStuck(), ...(peer && { peer }) };
  }

  /**
   * Who the call is with: their chat's id, the name WhatsApp shows for it, and whether it is a group or has video.
   * Nothing where WhatsApp doesn't say, and then the language is asked on each call.
   */
  function readPeer({ peerJid, isGroup, isVideo }) {
    if (!peerJid) return null;
    let chat = null;
    try {
      chat = window.require('WAWebCollections').Chat.get(peerJid);
    } catch {
      // Not there: the id alone still remembers the language for calls
    }
    const id = chat?.id ?? peerJid;
    return { id: id?._serialized ?? String(id), name: String(chat?.formattedTitle ?? chat?.name ?? ''), group: Boolean(isGroup), video: Boolean(isVideo) };
  }

  const isRaw = () => raw?.readyState === 'live';
  const isStuck = () => Boolean(mixer?.stuck && mics.size);

  /** How `call.muted` was come by, for the log: WhatsApp's own word, a field it no longer has, or no access at all. */
  const muteRead = () => (!calls ? 'guess' : typeof model?.selfMicMuted === 'boolean' ? 'whatsapp' : 'unreadable');

  /** Without WhatsApp's own word for it: a call is when its playback and its microphone are both open. */
  function guessCall() {
    if (!(mics.size || isRaw()) || !outputs.size) return none;
    // Mute can't be read here, and a call that is silently not translated is worse: the owner is translated.
    return { state: 'connected', id: null, muted: false, raw: isRaw(), stuck: isStuck() };
  }

  function update() {
    try {
      const next = readCall();
      if (next.state === call.state && next.id === call.id && next.muted === call.muted && next.raw === call.raw && next.stuck === call.stuck
        && JSON.stringify(next.peer) === JSON.stringify(call.peer)) return;
      const isSame = next.state !== 'none' && (next.id === call.id || call.id === null);
      if (!isSame && call.state !== 'none') setCall(none);
      if (next.state !== 'none') setCall(next);
    } catch {
      // WhatsApp's own event handlers must go on
    }
  }

  function setCall(next) {
    call = next;
    if (call.state === 'none') {
      waitingTick = null;
      ownerLoudAt = 0;
      loudFrames = 0;
      ownerHeard = false;
      micQuiet = false;
    }
    post({ type: 'call', ...call });
    if (call.state === 'none') translate(false);
    else apply();
  }

  function translate(value) {
    on = value && call.state !== 'none';
    if (!on) {
      toCustomer.stop();
      toOwner.stop();
    }
    apply();
  }

  window.addEventListener('message', ({ source, data }) => {
    if (source !== window || data?.__tc !== 'ext') return;
    try {
      switch (data.type) {
        case 'hello':
          update();
          post({ type: 'call', ...call });
          break;
        case 'translate':
          translate(data.on === true);
          break;
        case 'voice':
          if (data.to !== 'customer' && data.to !== 'owner') break;
          if (typeof data.pcm !== 'string' || typeof data.sampleRate !== 'number' || data.sampleRate <= 0) break;
          stats.voiceMsgs[data.to]++;
          if (!on) stats.voiceDropped++;
          else if (data.to !== 'customer') toOwner.add(data);
          else if (isPaused() || lostVoices.has(data.id)) {
            stats.voiceDropped++;
            lose([data.id]);
          } else toCustomer.add(data);
          break;
        case 'stop':
          toCustomer.stop();
          toOwner.stop();
          break;
        case 'tick':
          tick(data.kind);
          break;
      }
    } catch {
      // Nothing of ours may stop the call
    }
  });

  hookMicrophone(window);
  window.documentPictureInPicture?.addEventListener('enter', (e) => hookMicrophone(e.window));

  // The loudest the customer's side of each microphone got since the last report (sampled every 100 ms).
  setInterval(() => {
    if (call.state === 'none') return;
    for (const m of mics) m.maxPeak = Math.max(m.maxPeak ?? 0, peakOf(m.meter) ?? 0);
  }, 100);

  setInterval(() => {
    if (call.state === 'none') return;
    try {
      post({ type: 'debug', stats: {
        // Who the call is with stays out: these go into the translator's log.
        ...stats, on, call: { ...call, peer: undefined }, muteRead: muteRead(), mics: mics.size, outputs: outputs.size, raw: isRaw(),
        mixer: mixer && { state: mixer.ctx.state, rate: mixer.ctx.sampleRate, t: Math.round(mixer.ctx.currentTime),
          translatedGain: Math.round(mixer.translated.gain.value * 100) / 100 },
        micList: [...mics].map((m) => ({ own: Math.round(m.own.gain.value * 100) / 100, plain: m.plain, peak: m.maxPeak ?? 0,
          track: { state: m.track.readyState, enabled: m.track.enabled }, real: { state: m.real.readyState, muted: m.real.muted, enabled: m.real.enabled,
            // The kind of microphone, not its name: a headset's call mic is the usual reason for a silent one.
            headset: /bluetooth|hands-free|headset|buds|airpods/i.test(m.real.label),
            settings: (({ sampleRate, channelCount, echoCancellation, noiseSuppression, autoGainControl }) =>
              ({ sampleRate, channelCount, echoCancellation, noiseSuppression, autoGainControl }))(m.real.getSettings()) } })),
        micQuiet,
        toCustomer: toCustomer.debug(), toOwner: toOwner.debug(),
      } });
      for (const m of mics) m.maxPeak = 0;
      stats.heardPeak = { owner: 0, customer: 0 };
    } catch {
      // diagnostics only
    }
  }, 2000);

  setInterval(() => {
    // A closed call window ends its microphone without an event.
    for (const mic of [...mics]) if (mic.real.readyState === 'ended') mic.lost();
    update();
  }, 1000);
})();
