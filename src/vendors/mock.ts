// Fully offline mock vendors for dev, CI, and demo mode (zero API keys required).
// Loads test-set/telugu-hindi-60.csv when available, with a minimal built-in fallback map.
import { readFileSync } from "node:fs";
import { parseCsv } from "../csv.ts";
import { lockNumbers } from "../numbers.ts";
import type { Candidate } from "../candidates/types.ts";
import { DEMO_LINES, LANGS, type Lang } from "../languages.ts";
import type { TranslateInput } from "../prompt.ts";
import { DEFAULT_TTS_SAMPLE_RATE, normalizePcmLoudness } from "./sarvam-tts.ts";
import type { Direction, SttEvent, SttProvider, SttStream, TtsChunk, TtsProvider } from "./types.ts";

export type MockVendorsOptions = {
  csvPath?: string | URL;
  ttsLatencyMs?: number;
  translatorLatencyMs?: number;
  fallbackPrefix?: boolean;
};

export type MockInjectOptions = {
  partial?: boolean;
  emitVad?: boolean;
};

export type MockVendors = {
  stt: SttProvider;
  tts: TtsProvider;
  primaryTranslator: Candidate;
  fallbackTranslator: Candidate;
  inject(direction: Direction, text: string, opts?: MockInjectOptions): void;
  getSampleUtterances(): { te: string[]; hi: string[] };
};

const BUILTIN_PAIRS: Array<{ lang: Lang; src: string; ref: string }> = [
  {
    lang: "te",
    src: "నమస్కారం అండీ, వినిపిస్తుందా?",
    ref: "नमस्ते जी, आवाज़ आ रही है?",
  },
  {
    lang: "te",
    src: "దీని ధర ఎంత?",
    ref: "इसकी कीमत कितनी है?",
  },
  {
    lang: "te",
    src: "పదిహేను వేలకి ఇస్తారా?",
    ref: "पंद्रह हज़ार में देंगी?",
  },
  {
    lang: "te",
    src: "మళ్ళీ చెప్పండి",
    ref: "फिर से बोलिए",
  },
  {
    lang: "hi",
    src: "नमस्ते आंटी जी, मैं रितु बोल रही हूँ, पद्मा सिल्क्स से।",
    ref: "నమస్తే ఆంటీ గారు, నేను పద్మా సిల్క్స్ నుండి రీతూ మాట్లాడుతున్నాను.",
  },
  {
    lang: "hi",
    src: "इसकी कीमत अठारह हज़ार पाँच सौ रुपये है।",
    ref: "దీని ధర పద్దెనిమిది వేల ఐదు వందల రూపాయలు.",
  },
  {
    lang: "hi",
    src: "बॉर्डर चार इंच का है, असली ज़री का काम है।",
    ref: "అంచు నాలుగు అంగుళాలు, అసలైన జరీ పని.",
  },
];

function normLookupKey(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[.,!?।,;:"'()\[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function loadDictionary(csvPath?: string | URL): {
  map: Map<string, string>;
  teSamples: string[];
  hiSamples: string[];
} {
  const map = new Map<string, string>();
  const teSamples: string[] = [];
  const hiSamples: string[] = [];

  const registerPair = (srcLang: Lang, dstLang: Lang, src: string, dst: string) => {
    const sTrim = src.trim();
    const dTrim = dst.trim();
    if (!sTrim || !dTrim) return;

    map.set(`${srcLang}:${dstLang}:${normLookupKey(sTrim)}`, dTrim);

    // Also index number-locked masked forms so translator.ts hits exact CSV entries
    const lockedSrc = lockNumbers(sTrim);
    const lockedDst = lockNumbers(dTrim);
    if (
      lockedSrc.numbers.length > 0 &&
      lockedSrc.numbers.length === lockedDst.numbers.length
    ) {
      map.set(`${srcLang}:${dstLang}:${normLookupKey(lockedSrc.masked)}`, lockedDst.masked);
    }
  };

  let loadedFromCsv = false;
  const resolvedPath =
    csvPath ?? new URL("../../test-set/telugu-hindi-60.csv", import.meta.url);

  try {
    const raw = readFileSync(resolvedPath, "utf8");
    const rows = parseCsv(raw);
    for (const row of rows) {
      const lang = row["language"]?.trim();
      const src = row["line to say"]?.trim();
      const ref = row["reference translation (Claude, check with a native speaker)"]?.trim();
      if ((lang !== "te" && lang !== "hi") || !src || !ref) continue;
      const other: Lang = lang === "te" ? "hi" : "te";
      registerPair(lang, other, src, ref);
      registerPair(other, lang, ref, src);
      if (lang === "te") teSamples.push(src);
      else hiSamples.push(src);
      loadedFromCsv = true;
    }
  } catch {
    // Fall back to built-in minimal map
  }

  if (!loadedFromCsv) {
    for (const p of BUILTIN_PAIRS) {
      const other: Lang = p.lang === "te" ? "hi" : "te";
      registerPair(p.lang, other, p.src, p.ref);
      registerPair(other, p.lang, p.ref, p.src);
      if (p.lang === "te") teSamples.push(p.src);
      else hiSamples.push(p.src);
    }
  }

  // Demo lines: every language to every other, so any owner/customer pair can be tried offline.
  for (const src of LANGS) {
    for (const dst of LANGS) {
      if (src === dst) continue;
      registerPair(src, dst, DEMO_LINES[src].askPrice, DEMO_LINES[dst].askPrice);
      registerPair(src, dst, DEMO_LINES[src].price, DEMO_LINES[dst].price);
    }
  }

  return { map, teSamples, hiSamples };
}

function generatePleasantTonePcm(text: string, sampleRate: number, pace: number): Int16Array {
  const safePace = Math.max(0.5, Math.min(2.0, Number.isFinite(pace) ? pace : 1.0));
  const baseDurationS = Math.min(0.9, Math.max(0.32, text.length * 0.015));
  const durationS = baseDurationS / safePace;
  const totalSamples = Math.floor(sampleRate * durationS);
  const samples = new Int16Array(totalSamples);

  const f1 = 329.63; // E4
  const f2 = 392.0; // G4
  const fadeSamples = Math.min(Math.floor(sampleRate * 0.015), Math.floor(totalSamples / 4));

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const progress = i / totalSamples;
    // Gentle 3-syllable speech-like cadence envelope
    const cadence = 0.45 + 0.55 * Math.pow(Math.sin(Math.PI * 3 * progress), 2);
    const freq = progress < 0.5 ? f1 : f2;
    const tone =
      0.75 * Math.sin(2 * Math.PI * freq * t) + 0.25 * Math.sin(2 * Math.PI * freq * 1.5 * t);

    let env = cadence;
    if (i < fadeSamples) env *= i / fadeSamples;
    else if (i > totalSamples - fadeSamples) env *= (totalSamples - i) / fadeSamples;

    samples[i] = Math.round(tone * env * 12000);
  }

  return normalizePcmLoudness(samples, -16);
}

function int16ToBuffer(samples: Int16Array): Buffer {
  const buf = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], i * 2);
  }
  return buf;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createMockVendors(opts: MockVendorsOptions = {}): MockVendors {
  const { map, teSamples, hiSamples } = loadDictionary(opts.csvPath);
  const ttsLatencyMs = opts.ttsLatencyMs ?? 15;
  const translatorLatencyMs = opts.translatorLatencyMs ?? 10;
  const fallbackPrefix = opts.fallbackPrefix ?? true;

  type StreamEntry = {
    direction: Direction;
    onEvent: (e: SttEvent) => void;
    active: boolean;
  };
  const streams = new Set<StreamEntry>();

  const stt: SttProvider = {
    openStream({ direction, onEvent }): SttStream {
      const entry: StreamEntry = { direction, onEvent, active: true };
      streams.add(entry);
      return {
        sendAudio(_pcm16: Buffer | Int16Array): void {
          // Mock STT accepts audio silently; tests/gateway inject text via inject().
        },
        flush(): void {
          if (entry.active) {
            entry.onEvent({ type: "speech_end", direction });
          }
        },
        close(): void {
          entry.active = false;
          streams.delete(entry);
        },
      };
    },
  };

  const tts: TtsProvider = {
    async *synthesize({ text, pace, signal }): AsyncIterable<TtsChunk> {
      if (ttsLatencyMs > 0) await delay(ttsLatencyMs, signal);
      if (signal?.aborted) {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      const pcm = generatePleasantTonePcm(text, DEFAULT_TTS_SAMPLE_RATE, pace);
      const chunkCount = 4;
      const samplesPerChunk = Math.ceil(pcm.length / chunkCount);

      for (let i = 0; i < chunkCount; i++) {
        if (signal?.aborted) {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }
        const start = i * samplesPerChunk;
        const end = Math.min(pcm.length, start + samplesPerChunk);
        const slice = pcm.subarray(start, end);
        const isFinal = i === chunkCount - 1 || end >= pcm.length;
        yield {
          pcm16: int16ToBuffer(slice),
          sampleRate: DEFAULT_TTS_SAMPLE_RATE,
          isFinal,
        };
        if (isFinal) break;
      }
    },
    async ping(): Promise<number> {
      return 12;
    },
  };

  const translateLookup = async (
    x: TranslateInput,
    signal: AbortSignal,
    isFallback: boolean,
  ): Promise<string> => {
    if (translatorLatencyMs > 0) await delay(translatorLatencyMs, signal);
    const hit = map.get(`${x.src}:${x.dst}:${normLookupKey(x.text)}`);
    if (hit) return hit;

    // Fallback text for unseen lines keeps every placeholder intact so number lock passes.
    const prefix = isFallback && fallbackPrefix
      ? "[fallback] "
      : "";
    return `${prefix}${x.text}`;
  };

  const primaryTranslator: Candidate = {
    name: "mock-primary",
    kind: "llm",
    unavailable: () => null,
    translate: (x, signal) => translateLookup(x, signal, false),
  };

  const fallbackTranslator: Candidate = {
    name: "mock-fallback",
    kind: "mt",
    unavailable: () => null,
    translate: (x, signal) => translateLookup(x, signal, true),
  };

  return {
    stt,
    tts,
    primaryTranslator,
    fallbackTranslator,
    inject(direction: Direction, text: string, injectOpts: MockInjectOptions = {}): void {
      const { partial = true, emitVad = true } = injectOpts;
      const targets = [...streams].filter((s) => s.active && s.direction === direction);
      for (const s of targets) {
        if (emitVad) s.onEvent({ type: "speech_start", direction });
        if (partial && text.length > 0) {
          const words = text.split(/\s+/);
          const partialText = words.length > 1 ? words.slice(0, Math.ceil(words.length / 2)).join(" ") : text;
          s.onEvent({ type: "partial", direction, text: partialText });
        }
        s.onEvent({ type: "final", direction, text });
        if (emitVad) s.onEvent({ type: "speech_end", direction });
      }
    },
    getSampleUtterances(): { te: string[]; hi: string[] } {
      return { te: [...teSamples], hi: [...hiSamples] };
    },
  };
}
