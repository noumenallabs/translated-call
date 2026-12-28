import type { LockedNumber } from "../numbers.ts";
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
  sendAudio(pcm16: Buffer | Int16Array): void;
  flush(): void;
  close(): void;
};

export type SttProvider = {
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
  synthesize(opts: {
    text: string;
    languageCode: string;
    voice: string;
    pace: number;
    signal?: AbortSignal;
    onCost?: OnCost;
  }): AsyncIterable<TtsChunk>;
  ping?(): Promise<number>;
};

/** `check_line`: both translators gave it a "not" that the line doesn't seem to have, or the other way round. */
export type TranslationFlag = "check_number" | "check_line" | "fallback" | "failed";

export type TranslationResult = {
  sourceText: string;
  translatedText: string;
  displayText: string;
  numbers: LockedNumber[];
  flags: TranslationFlag[];
  durationMs: number;
  fallbackUsed: boolean;
  error?: string;
  /** With "failed": held back because of its numbers or its meaning (the service itself works), or too slow. */
  reason?: "number" | "meaning" | "slow";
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
  }): Promise<TranslationResult>;
};
