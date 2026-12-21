/*
 * AudioWorkletProcessor: downmixes input channels to mono, resamples to 16 kHz,
 * and posts 20 ms Int16 PCM frames (320 samples) to the main thread.
 * Per docs/SPEC.md v1.2 §7.1: continuous streaming, no client-side noise gate.
 */

const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 320; // 20 ms at 16 kHz

class Pcm16ResamplerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._ratio = sampleRate / TARGET_SAMPLE_RATE;
    this._phase = 0;
    this._prevSample = 0;
    this._hasPrev = false;
    this._out = new Int16Array(FRAME_SAMPLES);
    this._outPos = 0;
    this._energySum = 0;
    this._energyCount = 0;
    this._frameSeq = 0;
    this._active = true;

    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'stop') {
        this._active = false;
      } else if (event.data && event.data.type === 'start') {
        this._active = true;
      }
    };
  }

  _emitSample(s) {
    const clamped = Math.max(-1, Math.min(1, s));
    this._energySum += clamped * clamped;
    this._energyCount += 1;
    this._out[this._outPos++] = clamped < 0
      ? Math.round(clamped * 32768)
      : Math.round(clamped * 32767);

    if (this._outPos >= FRAME_SAMPLES) {
      const rms = Math.sqrt(this._energySum / Math.max(1, this._energyCount));
      const frame = new Int16Array(this._out);
      this.port.postMessage(
        {
          type: 'pcm',
          seq: this._frameSeq++,
          sampleRate: TARGET_SAMPLE_RATE,
          rms,
          pcm: frame.buffer,
        },
        [frame.buffer],
      );
      this._outPos = 0;
      this._energySum = 0;
      this._energyCount = 0;
    }
  }

  process(inputs) {
    if (!this._active) return true;
    const input = inputs[0];
    if (!input || input.length === 0) return true;

    const channels = input.length;
    const frameLength = input[0].length;
    if (frameLength === 0) return true;

    // Fast path: already 16 kHz
    if (Math.abs(this._ratio - 1) < 1e-6) {
      for (let i = 0; i < frameLength; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) sum += input[c][i];
        this._emitSample(sum / channels);
      }
      return true;
    }

    // Linear interpolation resampling to 16 kHz
    const mono = new Float32Array(frameLength);
    for (let i = 0; i < frameLength; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += input[c][i];
      mono[i] = sum / channels;
    }

    let pos = this._phase;
    while (pos < frameLength) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      let s0;
      let s1;
      if (idx < 0) {
        s0 = this._hasPrev ? this._prevSample : mono[0];
        s1 = mono[0];
      } else {
        s0 = mono[idx];
        s1 = idx + 1 < frameLength ? mono[idx + 1] : mono[frameLength - 1];
      }
      this._emitSample(s0 + (s1 - s0) * frac);
      pos += this._ratio;
    }

    this._phase = pos - frameLength;
    this._prevSample = mono[frameLength - 1];
    this._hasPrev = true;
    return true;
  }
}

registerProcessor('pcm16-resampler', Pcm16ResamplerProcessor);
