// Sarvam Bulbul v4 Flash HTTP Streaming TTS provider (SPEC 7.5).
// Linear PCM 24kHz mono with loudness normalization targeting -16 LUFS without clipping.
// Privacy: never logs synthesized text content.
import { retryAfterMs, type AccountHealth } from "./health.ts";
import { spokenText } from "../prices.ts";
import type { TtsChunk, TtsProvider } from "./types.ts";

export const DEFAULT_SARVAM_TTS_URL = "https://api.sarvam.ai/text-to-speech/stream";
export const DEFAULT_TTS_MODEL = "bulbul:v4-flash";
export const DEFAULT_TTS_SAMPLE_RATE = 24000;
export const DEFAULT_TTS_PACE = { shopper: 0.9, stylist: 1.0 } as const;
export const DEFAULT_TARGET_LUFS = -16;

const INT16_MAX = 32767;
const INT16_MIN = -32768;
const PEAK_CEILING = 0.95; // ~-0.45 dBFS headroom to avoid clipping
const MAX_GAIN_LINEAR = Math.pow(10, 24 / 20); // +24 dB cap so near-silence isn't blasted
const MIN_GAIN_LINEAR = 0.05;

export type CreateSarvamTtsOptions = {
  health?: AccountHealth;
  apiKey: string;
  apiUrl?: string;
  model?: string;
  sampleRate?: number;
  targetLufs?: number;
  pingTimeoutMs?: number;
  pingVoice?: string;
  pingLanguageCode?: string;
  pingText?: string;
  fetchImpl?: typeof fetch;
};

/** Quieter than this is a pause: its loudness says nothing about the voice's. */
const VOICED_PEAK = 1000;

/**
 * Levels a voice that arrives in pieces. Each piece levelled on its own would pump, and pauses would be turned
 * into hiss, so one gain holds for the line and only ever goes down.
 */
function createLeveller(targetLufs: number): (samples: Int16Array) => Int16Array {
  let gain = Infinity;
  return (samples) => {
    let sumSq = 0;
    let peak = 0;
    for (const s of samples) {
      sumSq += (s / 32768) ** 2;
      peak = Math.max(peak, Math.abs(s));
    }
    if (peak >= VOICED_PEAK) {
      const wanted = 10 ** (targetLufs / 20) / Math.sqrt(sumSq / samples.length);
      gain = Math.min(gain, Math.max(MIN_GAIN_LINEAR, Math.min(MAX_GAIN_LINEAR, wanted)), (INT16_MAX * PEAK_CEILING) / peak);
    }
    const applied = gain === Infinity ? 1 : gain;
    return samples.map((s) => Math.max(INT16_MIN, Math.min(INT16_MAX, Math.round(s * applied))));
  };
}

/**
 * Simple RMS + peak loudness normalizer for 16-bit PCM targeting `targetLufs` (default -16 LUFS)
 * without clipping. Returns a new Int16Array without mutating the input.
 */
export function normalizePcmLoudness(
  pcm16: Int16Array,
  targetLufs: number = DEFAULT_TARGET_LUFS,
): Int16Array {
  const out = new Int16Array(pcm16.length);
  if (pcm16.length === 0) return out;

  let sumSq = 0;
  let maxAbsSample = 0;
  for (let i = 0; i < pcm16.length; i++) {
    const absSample = Math.abs(pcm16[i]);
    const norm = pcm16[i] / 32768;
    sumSq += norm * norm;
    if (absSample > maxAbsSample) maxAbsSample = absSample;
  }

  const rms = Math.sqrt(sumSq / pcm16.length);
  if (rms === 0 || maxAbsSample === 0) {
    return out; // pure silence
  }

  const currentDb = 20 * Math.log10(rms);
  let gain = Math.pow(10, (targetLufs - currentDb) / 20);
  gain = Math.max(MIN_GAIN_LINEAR, Math.min(MAX_GAIN_LINEAR, gain));

  // Prevent clipping even on spiky transients
  const maxAllowedSample = Math.floor(INT16_MAX * PEAK_CEILING);
  if (maxAbsSample * gain > maxAllowedSample) {
    gain = maxAllowedSample / maxAbsSample;
  }

  for (let i = 0; i < pcm16.length; i++) {
    const scaled = Math.round(pcm16[i] * gain);
    out[i] = scaled > INT16_MAX ? INT16_MAX : scaled < INT16_MIN ? INT16_MIN : scaled;
  }
  return out;
}

function clampPace(pace: number): number {
  if (!Number.isFinite(pace)) return 1.0;
  return Math.max(0.5, Math.min(2.0, pace));
}

function bufferToInt16(buf: Buffer): Int16Array {
  const count = Math.floor(buf.length / 2);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = buf.readInt16LE(i * 2);
  }
  return out;
}

function int16ToBuffer(samples: Int16Array): Buffer {
  const buf = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], i * 2);
  }
  return buf;
}

export function createSarvamTtsProvider(opts: CreateSarvamTtsOptions): TtsProvider {
  const {
    apiKey,
    apiUrl = DEFAULT_SARVAM_TTS_URL,
    model = DEFAULT_TTS_MODEL,
    sampleRate = DEFAULT_TTS_SAMPLE_RATE,
    targetLufs = DEFAULT_TARGET_LUFS,
    pingTimeoutMs = 5000,
    pingVoice = "shubh_enhi_ads",
    pingLanguageCode = "te-IN",
    pingText = "నమస్తే",
    fetchImpl = fetch,
  } = opts;

  return {
    name: model,
    async *synthesize({ text, languageCode, voice, pace, signal, onCost }): AsyncIterable<TtsChunk> {
      if (!text.trim()) {
        yield { pcm16: Buffer.alloc(0), sampleRate, isFinal: true };
        return;
      }

      const refusal = opts.health?.refused();
      if (refusal) throw Object.assign(new Error("Sarvam TTS HTTP " + refusal.slice(-3)), { notDispatched: true });
      const wait = opts.health?.voiceWait();
      if (wait) throw Object.assign(new Error("Sarvam TTS HTTP 429"), { retryAfterMs: wait, notDispatched: true });
      const res = await fetchImpl(apiUrl, {
        method: "POST",
        headers: {
          "api-subscription-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          text,
          language_code: languageCode,
          model,
          speaker: voice,
          output_audio_codec: "linear16",
          speech_sample_rate: sampleRate,
          pace: clampPace(pace),
          temperature: 0.2, // reads what is written: higher is livelier, with sounds of its own
          enable_preprocessing: true, // says "₹2,500" and dates as words
        }),
        signal,
      });

      if (!res.ok) {
        // Never include response text or input text in errors. An empty balance may come as 429 rather than 402.
        const empty = (await res.text().catch(() => "")).includes("insufficient_quota");
        const error = new Error(`Sarvam TTS HTTP ${empty ? 402 : res.status}`);
        const delay = retryAfterMs(res.headers.get("retry-after"));
        if (!empty && res.status === 429) opts.health?.busyVoice(delay ?? 600);
        else opts.health?.refuse(`http_${empty ? 402 : res.status}`);
        throw Object.assign(error, { retryAfterMs: delay });
      }

      const cost = spokenText(text, model);
      if (cost) onCost?.(cost);
      if (!res.body) {
        const arr = new Uint8Array(await res.arrayBuffer());
        if (!arr.byteLength || arr.byteLength % 2) throw new Error("Sarvam TTS returned invalid PCM");
        const evenLen = arr.byteLength;
        const raw = Buffer.from(arr.buffer, arr.byteOffset, evenLen);
        const norm = int16ToBuffer(normalizePcmLoudness(bufferToInt16(raw), targetLufs));
        yield { pcm16: norm, sampleRate, isFinal: true };
        return;
      }

      const reader = res.body.getReader();
      let carry: Buffer | null = null;
      let pending: Buffer | null = null;
      const level = createLeveller(targetLufs);

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          const incoming = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          const merged: Buffer = carry ? Buffer.concat([carry, incoming]) : incoming;
          const evenLen = merged.length - (merged.length % 2);

          if (evenLen < merged.length) {
            carry = Buffer.from(merged.subarray(evenLen));
          } else {
            carry = null;
          }

          if (evenLen === 0) continue;

          const aligned = merged.subarray(0, evenLen);
          const outBuf = int16ToBuffer(level(bufferToInt16(aligned)));

          if (pending) {
            yield { pcm16: pending, sampleRate, isFinal: false };
          }
          pending = outBuf;
        }
      } finally {
        await reader.cancel().catch(() => {}); // a listener that stopped early leaves the connection open
        reader.releaseLock();
      }

      if (carry || !pending) throw new Error("Sarvam TTS returned invalid PCM");
      yield { pcm16: pending, sampleRate, isFinal: true };
    },

    async ping(): Promise<number> {
      const startedAt = Date.now();
      const res = await fetchImpl(apiUrl, {
        method: "POST",
        headers: {
          "api-subscription-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          text: pingText,
          language_code: pingLanguageCode,
          model,
          speaker: pingVoice,
          output_audio_codec: "linear16",
          speech_sample_rate: sampleRate,
          pace: 1.0,
        }),
        signal: AbortSignal.timeout(pingTimeoutMs),
      });

      if (!res.ok) {
        throw new Error(`Sarvam TTS ping HTTP ${res.status}`);
      }

      if (res.body) {
        const reader = res.body.getReader();
        try {
          await reader.read();
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      return Math.max(0, Date.now() - startedAt);
    },
  };
}
