import type { OnCost } from "../prices.ts";
import type { Gender, Lang, Turn } from "../prompt.ts";

export type Direction = "shopper" | "stylist";

export type SttEventType =
  | "partial"
  | "final"
  | "speech_start"
  | "speech_end"
  | "reconnecting"
  | "error";

export type SttEvent = {
  type: SttEventType;
  direction: Direction;
  text?: string;
  /** With "final": the language code the speech was heard in, when the recogniser was left to find it. */
  language?: string;
  error?: string;
};

export type SttStream = {
  reset?(): void;
  sendAudio(pcm16: Buffer | Int16Array, rmsInt16?: number): void;
  flush(): void;
  close(): void;
};

export type SttProvider = {
  name?: string;
  openStream(opts: {
    direction: Direction;
    languageCode: string;
    onEvent: (e: SttEvent) => void;
    onCost?: OnCost;
  }): SttStream;
};

export type TtsChunk = {
  pcm16: Buffer;
  sampleRate: number;
  isFinal: boolean;
};

export type TtsProvider = {
  /** The model or service, for the request records. */
  name?: string;
  synthesize(opts: {
    onLocalPlayback?: () => void;
    text: string;
    languageCode: string;
    voice: string;
    pace: number;
    signal?: AbortSignal;
    onCost?: OnCost;
  }): AsyncIterable<TtsChunk>;
  ping?(): Promise<number>;
};

export type TranslationFlag = "fallback" | "failed";

export type TranslationResult = {
  sourceText: string;
  translatedText: string;
  displayText: string;
  flags: TranslationFlag[];
  durationMs: number;
  fallbackUsed: boolean;
  error?: string;
  reason?: "slow";
};

export type TranslatorService = {
  translate(opts: {
    direction: Direction;
    src: Lang;
    dst: Lang;
    speakerGender: Gender;
    listenerGender: Gender;
    text: string;
    context: Turn[];
    signal?: AbortSignal;
    onCost?: OnCost;
    /** Told of each translator asked, when it has finished or given up. */
    onRequest?: (request: { service: string; outcome: string; ms: number; letters: number; inr: number; usd: number }) => void;
  }): Promise<TranslationResult>;
};
