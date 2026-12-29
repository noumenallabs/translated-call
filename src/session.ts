import type { ComputerReport } from "./computer.ts";
import { randomUUID } from "node:crypto";
import { PREMIUM_MODEL } from "./engine-policy.ts";
import {
  getPaceForListener,
  getVoiceForLang,
  renderTemplate,
  type StoreConfig,
} from "./config.ts";
import { appendRequest, outcomeOf, type RequestRecord } from "./accounting.ts";
import { createLoopGuard, ECHO_LAG_MS } from "./loop-guard.ts";
import {
  appendMetricsJsonl,
  summarizeCall,
  type CallMetrics,
  type TurnMetrics,
} from "./metrics.ts";
import { lockNumbers } from "./numbers.ts";
import type { Cost } from "./prices.ts";
import {
  CUSTOMER_LINES,
  greetingFor,
  langOfCode,
  SARVAM_CODE,
  sttCode,
  type CustomerLang,
  type Lang,
  type OwnerLang,
} from "./languages.ts";
import type { Gender, Turn } from "./prompt.ts";
import { withTimeouts } from "./vendors/stream-timeout.ts";
import type {
  Direction,
  SttEvent,
  SttProvider,
  SttStream,
  TranslationResult,
  TranslatorService,
  TtsChunk,
  TtsProvider,
} from "./vendors/types.ts";
import { isOpen, join } from "./line.ts";
import type { LiveEvent, LiveStream, LiveTranslator } from "./vendors/gemini-live.ts";

export type SessionStatus =
  | "idle"
  | "greeting"
  | "listening"
  | "shopper_speaking"
  | "translating"
  | "speaking_to_shopper"
  | "speaking_to_stylist"
  | "your_turn"
  | "paused"
  | "ended";

export type TurnFlag =
  | "fallback"
  | "failed"
  | "loop_dropped"
  | "voice_failed";

/** The popup's name for the speech to text, translation and speech pipeline, as a choice beside the live models. */
export const SARVAM_MODEL = "sarvam";

export type ServerEvent =
  | { type: "pong"; ts?: number; serverTs: number }
  | {
      type: "session.ready";
      mockMode: boolean;
      storeId: string;
      version: string;
      pair: StoreConfig["pair"];
      /** Customer languages that can't be used with the keys given. */
      unavailable?: CustomerLang[];
      /** Models that can't be chosen with the keys given. */
      noKey?: string[];
      tiers?: boolean;
      /** Translation runs on the owner's computer, which can be asked how it is doing. */
      local?: boolean;
    }
  | ({ type: "computer.status" } & ComputerReport)
  | {
      type: "state";
      callId?: string;
      callActive: boolean;
      paused: boolean;
      shopperOpen: boolean;
      greetingDone: boolean;
      status: SessionStatus;
      duckOriginal: boolean;
      elapsedMs: number;
      lastTurnMs: number | null;
      reconnecting?: boolean;
    }
  /** What the call has cost so far, before tax: Sarvam's part in rupees, Google's in dollars. */
  | { type: "cost"; inr: number; usd: number }
  | {
      type: "chime";
      reason: "stylist_turn_end" | "repeat";
      turnId?: string;
    }
  | {
      type: "transcript.partial";
      direction: Direction;
      text: string;
    }
  | {
      type: "turn.final";
      turnId: string;
      seq: number;
      direction: Direction;
      srcLang: Lang;
      dstLang: Lang;
      sourceText: string;
      translatedText: string;
      displayText: string;
      flags: TurnFlag[];
      durationMs: number;
      fallbackUsed: boolean;
      ts: number;
    }
  | {
      type: "tts.audio";
      turnId: string;
      direction: Direction;
      languageCode: string;
      sampleRate: number;
      pcmBase64: string;
      isFinal: boolean;
      isGreeting?: boolean;
      isRepeat?: boolean;
      text?: string;
    }
  | {
      /** For subtitles: what was spoken to the customer, translated back into the owner's language. */
      type: "turn.back";
      turnId: string;
      text: string;
    }
  | {
      type: "tick";
      kind: "your_turn" | "alert";
    }
  | {
      type: "notice";
      level: "info" | "warn" | "error";
      code: string;
      message: string;
      direction?: Direction;
      /** With voice_failed: the lines that were not heard. */
      turnIds?: string[];
      /** With translation_failed: the translator was too slow; the service itself works. */
      reason?: TranslationResult["reason"];
    }
  | {
      type: "call.summary";
      thankYouText: string;
      metrics: CallMetrics;
      metricsSaved?: boolean;
    };

export type ClientMessage =
  | { type: "ping"; ts?: number }
  | {
      type: "call.start";
      captions?: boolean;
      audioStreamId?: string;
      parentCallId?: string;
      shopperName?: string;
      shopperGender?: Gender;
      stylistGender?: Gender;
      pair?: { shopper?: CustomerLang; stylist?: OwnerLang };
      /** The model the owner chose, a live one or SARVAM_MODEL; the translator's own when absent. */
      model?: string;
      context?: Turn[];
    }
  | { type: "call.greet"; shopperName?: string }
  | { type: "call.greeting_done" }
  | { type: "call.repeat" }
  | { type: "call.pause"; paused?: boolean }
  | { type: "call.stop_voice" }
  | { type: "call.end" }
  | { type: "call.duck_original"; enabled: boolean }
  /** Reverse translation is enabled: also send `turn.back` for the owner's lines. */
  | { type: "call.captions"; on: boolean }
  | {
      type: "audio.chunk";
      direction: Direction;
      seq: number;
      sampleRate: number;
      pcmBase64: string;
      codec?: string;
    }
  | {
      type: "demo.inject";
      direction: Direction;
      text: string;
      final?: boolean;
    };

export type SessionOptions = {
  /** How long an unfinished line waits for the words that belong to it. */
  holdMs?: number;
  store: StoreConfig;
  mockMode: boolean;
  stt: SttProvider;
  tts: TtsProvider;
  translator: TranslatorService;
  /** Speech-to-speech engine. Used for the language pairs it supports instead of STT, translate, TTS. */
  live?: LiveTranslator;
  /** False when there is no STT, translator and TTS pipeline to fall back to (no Sarvam key). */
  pipeline?: boolean;
  callLimits?: Cost;
  /** Isolate Premium and Economy for the lifetime of each call. */
  tiers?: boolean;
  /** True when words reach a service that may keep them, so the notice must not promise otherwise. */
  sharesWithGoogle?: boolean;
  emit: (event: ServerEvent) => void;
  metricsDir?: string;
  /** Max wait (ms) for playback to the customer while shopper is speaking with no new text (SPEC 7.6: 1500ms). */
  turnTakingCapMs?: number;
  /** Optional clock override for deterministic unit tests. */
  now?: () => number;
  /** Whether the greeting may promise that nothing is saved. Defaults to mock mode, which sends nothing anywhere. */
  promiseNothingKept?: boolean;
};

type CachedAudio = {
  turnId: string;
  text: string;
  languageCode: string;
  chunks: Array<{ pcm16: Buffer; sampleRate: number; isFinal: boolean }>;
};

/** A line being spoken by the live engine. */
type LiveLine = {
  turnId: string;
  seq: number;
  startedMs: number;
  voiceGen: number;
  chunks: Array<{ pcm16: Buffer; sampleRate: number; isFinal: boolean }>;
  /** Sends audio once the listener's earlier voices are done. */
  play: (chunk: { pcm16: Buffer; sampleRate: number; isFinal: boolean }) => void;
  /** When the voices before it are done. */
  turn: Promise<void>;
  /** Gives the listener's voice queue back. */
  done: () => void;
};

/** Words of a transcript, for comparing lines across the two sides. A number, in digits or words, is one word. */
function wordsOf(text: string): string[] {
  const { masked, numbers } = lockNumbers(text);
  const values = new Map(numbers.map((n) => [n.id, `#${n.value}`]));
  return masked
    .replace(/⟦(N\d+)⟧/g, (_, id: string) => ` ${values.get(id) ?? "#"} `)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}#\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** True when most words of the translation are words of the line itself. */
function repeats(line: string, translation: string): boolean {
  const said = new Set(wordsOf(line));
  const words = wordsOf(translation);
  return words.length > 0 && words.filter((w) => said.has(w)).length >= words.length * 0.7;
}
// How long after the owner spoke their words may still come back through the customer's phone.
const OWNER_ECHO_MS = 10_000;

/**
 * An echo must be a long repeat: losing a real line, such as a counter-offer made in the owner's own words, is worse
 * than letting an occasional echo through. Owner-bound voice waits for this many heard words.
 */
const ECHO_CHECK_WORDS = 5;
/**
 * An echo is heard while the voice still plays or just after, too soon for anyone to have answered in this many words.
 * Only then may a few words differ, as speech recognition writes an echo a little differently.
 */
const ECHO_SOON_MS = 2_000;
const ECHO_SHARE = 0.8;
/** Later than that, up to this long, only the same words are an echo: a new word is a person talking. */
const ECHO_WINDOW_MS = 6_000;

type SpeakOptions = {
  turnId: string;
  direction: Direction;
  lang: Lang;
  voice: string;
  pace: number;
  text: string;
  isGreeting?: boolean;
  isRepeat?: boolean;
  cacheForRepeat?: boolean;
  callGen: number;
  voiceGen: number;
  slot?: VoiceSlot;
  onFirstChunk?: () => void;
  /** No credit, a refused key or a service that hangs: asking again only makes everyone wait. */
  onRefused?: () => void;
  /** Too much was asked for at once: soon it isn't. */
  onBusy?: (retryAfterMs?: number) => void;
};

const MAX_CONTEXT_TURNS = 3;
const DEFAULT_TURN_TAKING_CAP_MS = 1500;
/** Lines that may wait behind a slow one, per direction. Older ones are given up. */
const MAX_WAITING_LINES = 8;

/**
 * The customer languages in which the privacy notice was made for a call, across its reconnects.
 * After a restart of this process they are unknown, and the customer is greeted again.
 * Holds only random ids and language codes.
 */
const noticesByCall = new Map<string, Set<Lang>>();
const MAX_REMEMBERED_CALLS = 500;

function noticesFor(callId: string, parentCallId = ""): Set<Lang> {
  const notices = noticesByCall.get(parentCallId) ?? new Set<Lang>();
  noticesByCall.set(callId, notices);
  if (noticesByCall.size > MAX_REMEMBERED_CALLS) noticesByCall.delete(noticesByCall.keys().next().value!);
  return notices;
}

/** What each call has cost so far, across its reconnects and changes of language or model. Kept like the notices above. */
const costByCall = new Map<string, Required<Cost>>();
// Listeners exist only while their sessions are active; late provider usage can arrive after a reconnect.
const costListeners = new WeakMap<Required<Cost>, Set<() => void>>();

function costFor(callId: string, parentCallId = ""): Required<Cost> {
  const cost = costByCall.get(parentCallId) ?? { inr: 0, usd: 0 };
  costByCall.set(callId, cost);
  if (costByCall.size > MAX_REMEMBERED_CALLS) costByCall.delete(costByCall.keys().next().value!);
  return cost;
}

/** How long an unfinished line waits for more words, and for words already being said. */
const HOLD_MS = 900;
const HOLD_SPEAKING_MS = 6_000;
/** And for the words of speech that has just ended. A knock ends too, and brings none. */
const HOLD_ENDED_MS = 1_500;
/** Before a voice is asked for again after the service said it was busy. */
const VOICE_RETRY_MS = 600;
/** A service may ask for longer. Past this, the line would be too late to be of use. */
const VOICE_RETRY_MAX_MS = 3_000;
/** Pieces of one line, at most. */
const MAX_PIECES = 4;

/** When the line's last sound arrived and when its words came back, for the timings. */
type Heard = { soundAt?: number; wordsAt?: number };

type HeldLine = Heard & { text: string; lang: Lang; pieces: number; startedAt?: number; timer?: NodeJS.Timeout };

/** A whole line waiting to be translated, with the language it was heard in. */
type WaitingLine = Heard & {
  text: string;
  lang: Lang;
  /** When its speaker began, when the speech service says so. */
  startedAt?: number;
  /** The place in the listener's voice queue of a live engine's line, which this one is said in instead. */
  slot?: VoiceSlot;
};

/** A place in a listener's voice queue. `turn` comes when the voices before it are done. */
type VoiceSlot = { turn: Promise<void>; done: () => void };

/** A frame counts as sound, for the timings, at this level and this share of the line's loudest. */
const SOUND_MIN_RMS = 100;
const SOUND_OF_PEAK = 0.3;

const between = (from?: number, to?: number) => (from === undefined || to === undefined ? undefined : Math.max(0, to - from));

function rmsOf(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return samples ? Math.sqrt(sum / samples) : 0;
}

/** Speech this loud (16-bit RMS), this much of it, should come back as words. */
const LOUD_RMS = 650;
const SPOKE_MS = 1_200;
/** Words are expected by this long after the voice stops, or after it starts when it doesn't stop. */
const WORDS_AFTER_QUIET_MS = 5_000;
const WORDS_AFTER_START_MS = 16_000;

type StreamTotal = Pick<RequestRecord, "stage" | "service" | "direction" | "callId"> &
  Required<Cost> & { id: string; flushed?: boolean; sequence: number };

export class CallSession {
  private readonly store: StoreConfig;
  private readonly mockMode: boolean;
  private readonly stt: SttProvider;
  private readonly tts: TtsProvider;
  private readonly translator: TranslatorService;
  private readonly live?: LiveTranslator;
  private readonly callLimits?: Cost;
  private readonly hasPipeline: boolean;
  private readonly tiers: boolean;
  private get premium(): boolean {
    return this.tiers && this.liveModel === PREMIUM_MODEL;
  }
  private get pipeline(): boolean {
    return this.hasPipeline && !this.premium;
  }
  private readonly sharesWithGoogle: boolean;
  private liveStreams: Partial<Record<Direction, LiveStream>> = {};
  private liveLines: Partial<Record<Direction, LiveLine>> = {};
  /** Directions whose live stream failed during this call. */
  private liveFailed = new Set<Direction>();
  /**
   * What each side said and was played, recently. A line whose words match what its own speaker was just played
   * (a speaker heard by a microphone) or what the other side just said (two phones in one room) is an echo.
   */
  private liveHeard: Array<{ who: Direction; kind: "said" | "played"; words: string[]; asks: boolean; until: number }> = [];
  /** Diagnostics: what the live engine did per direction since the last report. Counts only. */
  private liveStats = { opened: { shopper: 0, stylist: 0 }, audio: { shopper: 0, stylist: 0 }, turnEnd: { shopper: 0, stylist: 0 },
    emptyEnd: { shopper: 0, stylist: 0 }, failed: { shopper: 0, stylist: 0 }, ignored: { shopper: 0, stylist: 0 } };
  public takeLiveStats(): object {
    const out = { ...this.liveStats, streams: Object.keys(this.liveStreams), paused: this.paused, shopperOpen: this.shopperOpen };
    this.liveStats = { opened: { shopper: 0, stylist: 0 }, audio: { shopper: 0, stylist: 0 }, turnEnd: { shopper: 0, stylist: 0 },
      emptyEnd: { shopper: 0, stylist: 0 }, failed: { shopper: 0, stylist: 0 }, ignored: { shopper: 0, stylist: 0 } };
    return out;
  }
  private readonly emit: (event: ServerEvent) => void;
  private readonly metricsDir?: string;
  private readonly turnTakingCapMs: number;
  private readonly now: () => number;
  private readonly loopGuard = createLoopGuard();
  /** Speech of each side whose words haven't come yet: when it began, and ended. */
  private utterances: Record<Direction, Array<{ start: number; end?: number }>> = { shopper: [], stylist: [] };
  private readonly promiseNothingKept: boolean;

  private callId = "";
  private parentCallId: string | undefined = undefined;
  private callGen = 0;
  private voiceGen = 0;
  private metricsPersistedForCall = false;
  private startMs = 0;
  private callActive = false;
  private paused = false;
  private shopperOpen = false;
  private greetingDone = false;
  private liveModel: string | undefined;
  private notices = new Set<Lang>();
  private duckOriginal = false;
  private captions = false;
  private status: SessionStatus = "idle";
  private lastTurnMs: number | null = null;
  private reconnecting = false;

  private shopperLang: CustomerLang;
  private stylistLang: OwnerLang;
  private shopperGender: Gender;
  private stylistGender: Gender;
  /** Held strictly in memory for the duration of the call; dropped on call.end. */
  private shopperName = "";
  /** Last 3 turns held in memory only; never logged or saved; dropped on call.end. */
  private context: Turn[] = [];

  private shopperStream: SttStream | null = null;
  private stylistStream: SttStream | null = null;

  private seq = 0;
  private turnMetrics: TurnMetrics[] = [];
  private lastCustomerAudio: CachedAudio | null = null;
  private lastCustomerText: string | null = null;

  private shopperSpeaking = false;
  private pendingShopperWait: {
    texts: string[];
    timer: NodeJS.Timeout | null;
    turnIds: string[];
    soundAt: Array<number | undefined>;
    lastShopperTextAt: number;
    startedWaitingAt: number;
  } | null = null;

  /** The last time each side made a sound, for the timings. Cleared when its words come. */
  private sound: Partial<Record<Direction, { peak: number; at: number }>> = {};
  /** The owner's speech that no words have come back for yet. */
  private unworded = { loudMs: 0, since: 0, last: 0 };
  private pendingQueue: Record<Direction, WaitingLine[]> = {
    shopper: [],
    stylist: [],
  };
  /** What a side has said that is not a whole line yet: the speech service also ends one at a pause inside a price. */
  private held: Partial<Record<Direction, HeldLine>> = {};
  private ownerLines: Array<{ words: string[]; at: number; voicedAt?: number }> = [];
  private customerHeardAt = 0;
  private cost: Required<Cost> = { inr: 0, usd: 0 };
  private costBefore: Required<Cost> = { inr: 0, usd: 0 };
  private unsubscribeCost?: () => void;
  /** What each side's speech and live streams have cost, written down when the call ends. */
  private streamed = new Map<string, StreamTotal>();
  private readonly holdMs: number;
  private flushingDirection: Record<Direction, boolean> = {
    shopper: false,
    stylist: false,
  };

  /** Settles when the last voice for that listener has been sent. */
  private voiceQueue: Record<Direction, Promise<void>> = {
    shopper: Promise.resolve(),
    stylist: Promise.resolve(),
  };

  private readonly activeTtsAborts = new Set<AbortController>();
  private readonly activeTranslateAborts = new Set<AbortController>();
  private disposed = false;

  constructor(opts: SessionOptions) {
    this.store = opts.store;
    this.holdMs = opts.holdMs ?? HOLD_MS;
    this.mockMode = opts.mockMode;
    this.stt = opts.stt;
    this.tts = opts.tts;
    this.translator = opts.translator;
    this.live = opts.live;
    this.callLimits = opts.callLimits;
    this.hasPipeline = opts.pipeline ?? true;
    this.tiers = opts.tiers ?? false;
    this.sharesWithGoogle = opts.sharesWithGoogle ?? false;
    this.emit = (event) => {
      opts.emit(event);
      if (event.type === "turn.final") void this.sayBack(event);
    };
    this.metricsDir = opts.metricsDir;
    this.turnTakingCapMs = opts.turnTakingCapMs ?? DEFAULT_TURN_TAKING_CAP_MS;
    this.now = opts.now ?? (() => Date.now());
    this.promiseNothingKept = opts.promiseNothingKept ?? opts.mockMode;

    this.shopperLang = opts.store.pair.shopper.language;
    this.stylistLang = opts.store.pair.stylist.language;
    this.shopperGender = opts.store.pair.shopper.gender;
    this.stylistGender = opts.store.pair.stylist.gender;
  }

  public getState() {
    return {
      callId: this.callId || undefined,
      callActive: this.callActive,
      paused: this.paused,
      shopperOpen: this.shopperOpen,
      greetingDone: this.greetingDone,
      status: this.status,
      duckOriginal: this.duckOriginal,
      elapsedMs: this.callActive ? Math.max(0, this.now() - this.startMs) : 0,
      lastTurnMs: this.lastTurnMs,
      reconnecting: this.reconnecting,
    };
  }

  /**
   * The owner may not read the customer's language. So their subtitle shows what was spoken translated back,
   * which costs one more text translation. It never delays the voice, and without it the line just has less.
   */
  private async sayBack(turn: Extract<ServerEvent, { type: "turn.final" }>): Promise<void> {
    if (this.premium || !this.captions || turn.direction !== "stylist" || !turn.translatedText || turn.srcLang === turn.dstLang) return;
    if (turn.flags.some((f) => f === "failed" || f === "loop_dropped")) return;
    const gen = this.callGen;
    const abort = new AbortController(); // ending the call or Stop Voice cancels it with the others
    this.activeTranslateAborts.add(abort);
    let text = ""; // tells the popup it couldn't be done
    try {
      const result = await this.translator.translate({
        direction: "stylist",
        src: turn.dstLang,
        dst: turn.srcLang,
        speakerGender: this.stylistGender,
        listenerGender: this.shopperGender,
        text: turn.translatedText,
        context: [],
        signal: abort.signal,
        onCost: this.counter(),
        onRequest: this.requestLog("stylist", true),
      });
      text = result.displayText;
    } catch {
      // No key for text translation, or it failed.
    } finally {
      this.activeTranslateAborts.delete(abort);
    }
    if (abort.signal.aborted || this.disposed || !this.callActive || this.callGen !== gen) return;
    this.emit({ type: "turn.back", turnId: turn.turnId, text });
  }

  private limitReached(): boolean {
    return this.cost.inr >= (this.callLimits?.inr ?? Infinity) || this.cost.usd >= (this.callLimits?.usd ?? Infinity);
  }

  private stopForLimit(): void {
    if (this.disposed || !this.callActive || !this.limitReached()) return;
    this.emit({ type: "notice", code: "call_limit", level: "error", message: "Call spending limit reached." });
    void this.endCall();
  }

  private watchCost(): void {
    const cost = this.cost;
    const gen = this.callGen;
    const listeners = costListeners.get(cost) ?? new Set<() => void>();
    costListeners.set(cost, listeners);
    const onChange = () => {
      if (this.disposed || !this.callActive || this.cost !== cost || this.callGen !== gen) return;
      this.emit({ type: "cost", ...cost });
      // Closing a stream may itself report usage. Finish this callback before tearing down.
      if (this.limitReached()) queueMicrotask(() => {
        if (this.cost === cost && this.callGen === gen) this.stopForLimit();
      });
    };
    listeners.add(onChange);
    this.unsubscribeCost = () => { listeners.delete(onChange); };
  }

  /** For the services to say what they charge, as it happens. What comes late still belongs to the call it was for. */
  private counter(): (cost: Cost) => void {
    const { cost } = this;
    return ({ inr = 0, usd = 0 }) => {
      cost.inr += inr;
      cost.usd += usd;
      for (const listener of costListeners.get(cost) ?? []) listener();
    };
  }

  private streamCounter(stage: "speech" | "live", service: string, direction: Direction): (cost: Cost) => void {
    const count = this.counter();
    const key = `${stage} ${service} ${direction}`;
    const sum = this.streamed.get(key) ?? { stage, service, direction, inr: 0, usd: 0, id: randomUUID(), sequence: 0, callId: this.callId };
    this.streamed.set(key, sum);
    return (cost) => {
      if (sum.flushed) {
        appendRequest(this.metricsDir ?? "", { callId: sum.callId, stage, service, direction, outcome: "ok", id: `${sum.id}:${++sum.sequence}`, adjustment: true, ...cost });
      } else {
        sum.inr += cost.inr ?? 0;
        sum.usd += cost.usd ?? 0;
      }
      count(cost);
    };
  }

  /** For the translator to say what it asked for, noted against the call it was asked in. */
  private requestLog(direction: Direction, reverse = false): (request: Omit<RequestRecord, "callId" | "stage" | "direction">) => void {
    const callId = this.callId;
    return (request) => appendRequest(this.metricsDir ?? "", { callId, stage: "translate", direction, ...request, reverse, service: request.service + (reverse ? " subtitle" : "") });
  }

  private recordStreams(): void {
    for (const sum of this.streamed.values()) {
      appendRequest(this.metricsDir ?? "", { ...sum, outcome: "ok" });
      sum.flushed = true;
    }
    this.streamed.clear();
  }

  private emitState(): void {
    this.emit({
      type: "state",
      ...this.getState(),
    });
  }

  private pushContext(turn: Turn): void {
    this.context.push(turn);
    if (this.context.length > MAX_CONTEXT_TURNS) {
      this.context.splice(0, this.context.length - MAX_CONTEXT_TURNS);
    }
  }

  private openSttStream(direction: Direction): void {
    if (this.openLiveStream(direction) || !this.pipeline) return;
    const lang = direction === "shopper" ? this.shopperLang : this.stylistLang;
    // The owner may speak another language than the one set. Forced into that one, the words come out garbled
    // and the translation invents from them. The customer's language is the one picked for the call.
    // Except for Telugu: detected, it comes out in Latin letters labelled English, with words that were never said.
    const languageCode = direction === "stylist" && lang !== "te" ? "auto" : sttCode(lang);
    const gen = this.callGen;
    const existing = direction === "shopper" ? this.shopperStream : this.stylistStream;
    if (existing) return;

    const stream = this.stt.openStream({
      direction,
      languageCode,
      onCost: this.streamCounter("speech", this.stt.name ?? "sarvam-stt", direction),
      onEvent: (ev: SttEvent) => {
        if (this.callGen === gen) void this.handleSttEvent(ev);
      },
    });

    if (direction === "shopper") {
      this.shopperStream = stream;
    } else {
      this.stylistStream = stream;
    }
  }

  private closeSttStreams(): void {
    try {
      this.shopperStream?.close();
    } catch {
      // ignore close errors
    }
    try {
      this.stylistStream?.close();
    } catch {
      // ignore close errors
    }
    this.shopperStream = null;
    this.stylistStream = null;
    this.closeLiveStreams();
  }

  private closeLiveStreams(): void {
    this.liveStreams.shopper?.close();
    this.liveStreams.stylist?.close();
    this.liveStreams = {};
    for (const line of Object.values(this.liveLines)) line.done();
    this.liveLines = {};
  }

  private openLiveStream(direction: Direction): boolean {
    if (!this.live || this.liveModel === SARVAM_MODEL || this.liveFailed.has(direction)) return false;
    const src: Lang = direction === "shopper" ? this.shopperLang : this.stylistLang;
    const dst: Lang = direction === "shopper" ? this.stylistLang : this.shopperLang;
    if (!this.live.supports(src, dst)) return false;
    if (this.liveStreams[direction]) return true;
    this.liveStats.opened[direction]++;

    const gen = this.callGen;
    this.liveStreams[direction] = this.live.open({
      source: src,
      target: dst,
      speaker: direction,
      speakerGender: direction === "shopper" ? this.shopperGender : this.stylistGender,
      model: this.liveModel,
      onCost: this.streamCounter("live", this.liveModel ?? "gemini", direction),
      onEvent: (ev) => this.handleLiveEvent(direction, ev, gen),
    });
    return true;
  }

  /** Without the pipeline, Sarvam can't be chosen, and a language the live engine lacks can't be translated at all. */
  private refuseUnavailableLanguage(): boolean {
    if (this.pipeline) return false;
    if (this.liveModel === SARVAM_MODEL) {
      this.emit({
        type: "notice",
        level: "error",
        code: "no_key",
        message: "Sarvam has no API key.",
        direction: "shopper",
      });
      return true;
    }
    if (this.live?.supports(this.stylistLang, this.shopperLang)) return false;
    this.emit({
      type: "notice",
      level: "error",
      code: "language_unavailable",
      message: "This language is not available.",
      direction: "shopper",
    });
    return true;
  }

  private noteOwnerLine(text: string): void {
    this.ownerLines = [...this.ownerLines.filter((l) => this.now() - l.at <= OWNER_ECHO_MS), { words: wordsOf(text), at: this.now() }];
  }

  /**
   * True when the customer's line, put into the owner's language, is what the owner said a moment ago, and it was
   * heard before the customer could have heard it from us. Then it is the owner's own voice, come back through the
   * other phone in whatever letters it was written down. One word is never enough.
   */
  private ownerJustSaid(translation: string, inEnglish: boolean, startedAt?: number): boolean {
    const words = wordsOf(translation);
    if (words.length < 2) return false;
    // "Okay, thank you" is what both of them say.
    const english = inEnglish && words.length > 3;
    return this.ownerLines.some((line) => {
      if (this.now() - line.at > OWNER_ECHO_MS) return false;
      // Begun once the owner had finished: an answer, however many of the owner's words are in it.
      if (startedAt !== undefined && startedAt > line.at) return false;
      if (!english && line.voicedAt !== undefined && this.customerHeardAt > line.voicedAt) return false;
      const said = new Set(line.words);
      const fresh = words.filter((w) => !said.has(w));
      return fresh.length <= words.length * (english ? 0.5 : 0.3) && !fresh.some((w) => w.startsWith("#"));
    });
  }

  /** Remembers a line that can come back through a microphone, until its voice has played. */
  private rememberLine(who: Direction, kind: "said" | "played", text: string, durationMs = 0, startedAt = this.now()): void {
    const now = this.now();
    // Lines to one listener are played one after the other.
    const busyUntil = Math.max(startedAt, ...this.liveHeard.filter((e) => e.kind === "played" && e.who === who).map((e) => e.until));
    this.liveHeard.push({ who, kind, words: wordsOf(text), asks: text.includes("?"), until: kind === "played" ? busyUntil + durationMs : now });
  }

  /**
   * `heardAt` is when the speaker had finished, or the first of its translation came. `startedAt` is when they began, if
   * that is known: an echo begins while the voice still plays, and an answer after it, though it may use the same words
   * ("Is this pure silk?" "This is pure silk").
   */
  private isLiveEcho(direction: Direction, text: string, heardAt: number, startedAt?: number, customersLanguage = false): boolean {
    const words = wordsOf(text);
    this.liveHeard = this.liveHeard.filter((e) => this.now() - e.until <= 4 * ECHO_WINDOW_MS);
    const during = (e: { until: number }) => startedAt === undefined || startedAt <= e.until + ECHO_LAG_MS[direction];
    // The customer's own voice from the laptop's speaker, heard in the customer's language, however short.
    if (customersLanguage && startedAt !== undefined && this.liveHeard.some((e) =>
      e.kind === "said" && e.who !== direction && during(e) && words.every((w) => e.words.includes(w)))) return true;
    if (words.length < ECHO_CHECK_WORDS) return false;
    return this.liveHeard.some((e) => {
      if (!during(e)) return false;
      // Anything played, to this speaker or as their own translation to the listener, and what the
      // other side said. Only the speaker's own earlier words may be repeated.
      if (e.kind === "said" && e.who === direction) return false;
      const late = heardAt - e.until;
      if (late > ECHO_WINDOW_MS) return false;
      const known = new Set(e.words);
      const fresh = words.filter((w) => !known.has(w));
      // Another price is never an echo, however much of the line is the same.
      if (fresh.some((w) => w.startsWith("#"))) return false;
      if (words.length - fresh.length < ECHO_CHECK_WORDS) return false;
      if (late <= ECHO_SOON_MS) return (words.length - fresh.length) / words.length >= ECHO_SHARE;
      // The same words asked back ("this one is 18,500?") want an answer.
      return fresh.length === 0 && (e.asks || !text.includes("?"));
    });
  }

  private handleLiveEvent(direction: Direction, ev: LiveEvent, gen: number): void {
    if (this.disposed || !this.callActive || this.callGen !== gen) {
      this.liveStats.ignored[direction]++;
      return;
    }
    if (ev.type === "failed") this.liveStats.failed[direction]++;
    else if (ev.type === "audio") this.liveStats.audio[direction]++;
    else if (ev.type === "turn_end") {
      this.liveStats.turnEnd[direction]++;
      if (!this.liveLines[direction]) this.liveStats.emptyEnd[direction]++;
    }

    if (ev.type === "unanswered") {
      if (direction === "stylist") {
        this.emit({ type: "tick", kind: "alert" });
        this.emit({ type: "notice", level: "warn", code: "not_heard", message: "No answer came for that speech.", direction });
      } else this.emitFailure("translation_failed", direction);
      return;
    }

    if (ev.type === "failed") {
      this.liveStreams[direction]?.close();
      delete this.liveStreams[direction];
      this.liveLines[direction]?.done();
      delete this.liveLines[direction];
      this.liveFailed.add(direction);
      if (!this.pipeline) {
        this.emit({
          type: "notice",
          level: "error",
          code: "engine_failed",
          message: "Gemini is unavailable.",
          direction,
        });
        if (this.premium) void this.endCall();
        return;
      }
      this.emit({
        type: "notice",
        level: "warn",
        code: "live_unavailable",
        message: "Gemini is unavailable. Using the other translator.",
        direction,
      });
      this.openSttStream(direction);
      // What Gemini hadn't answered yet.
      const stream = direction === "shopper" ? this.shopperStream : this.stylistStream;
      for (const pcm of ev.unanswered ?? []) stream?.sendAudio(pcm);
      return;
    }

    if (this.paused) return;
    const listener: Direction = direction === "stylist" ? "shopper" : "stylist";
    const srcLang: Lang = direction === "shopper" ? this.shopperLang : this.stylistLang;
    const dstLang: Lang = direction === "shopper" ? this.stylistLang : this.shopperLang;
    let line = this.liveLines[direction];

    if (ev.type === "retract") {
      if (!line) return;
      delete this.liveLines[direction];
      line.done();
      this.status = "listening";
      this.emitState();
      return;
    }

    if (ev.type === "audio") {
      if (!line) {
        const seq = ++this.seq;
        line = {
          turnId: `${this.callId}-t${seq}`,
          seq,
          startedMs: this.now(),
          voiceGen: this.voiceGen,
          chunks: [],
          ...this.queueLiveVoice(`${this.callId}-t${seq}`, listener, dstLang, this.voiceGen, gen),
        };
        this.liveLines[direction] = line;
        this.status = listener === "shopper" ? "speaking_to_shopper" : "speaking_to_stylist";
        this.emitState();
      }
      // Stop Voice silences the rest of the line that was playing.
      if (line.voiceGen !== this.voiceGen) return;
      line.chunks.push({ pcm16: ev.pcm16, sampleRate: ev.sampleRate, isFinal: false });
      // Neither side may hear a wrong price or words nobody said, and the transcript can trail the voice, so a
      // line is kept back until it is complete and checked.
      return;
    }

    delete this.liveLines[direction];
    const { sourceText, translatedText } = ev;
    if (!line) {
      // Heard, and nothing said for it. Sarvam says it, or passes it on when it is in the listener's language already.
      if (translatedText || !/\p{L}|\p{N}/u.test(sourceText)) return;
      if (this.pipeline) void this.queueLine(direction, { text: sourceText.trim(), lang: srcLang });
      return;
    }
    const stopped = line.voiceGen !== this.voiceGen;
    const sampleRate = line.chunks[0]?.sampleRate ?? 24000;
    if (this.isLiveEcho(direction, sourceText, line.startedMs)) {
      // Close whatever of it was queued, and say nothing more.
      if (!stopped) line.play({ pcm16: Buffer.alloc(Math.round(sampleRate / 100) * 2), sampleRate, isFinal: true });
      line.done();
      this.turnMetrics.push({
        type: "turn",
        callId: this.callId,
        seq: line.seq,
        direction,
        timings: { totalMs: this.now() - line.startedMs },
        flagged: true,
        loopDropped: true,
        fallbackUsed: false,
      });
      this.emit({
        type: "turn.final",
        turnId: line.turnId,
        seq: line.seq,
        direction,
        srcLang,
        dstLang,
        sourceText,
        translatedText,
        displayText: translatedText,
        flags: ["loop_dropped"],
        durationMs: this.now() - line.startedMs,
        fallbackUsed: false,
        ts: this.now(),
      });
      this.status = "listening";
      this.emitState();
      return;
    }
    const failed = !translatedText;
    // The words heard are known, so Sarvam translates those. Nobody has to say them again.
    if (failed && this.pipeline && /\p{L}|\p{N}/u.test(sourceText)) {
      // In its own place, so that it isn't heard after the line that followed it.
      if (stopped) line.done();
      else void this.queueLine(direction, { text: sourceText.trim(), lang: srcLang, slot: line });
      return;
    }
    const voiceMs = (line.chunks.reduce((sum, c) => sum + c.pcm16.length / 2, 0) / sampleRate) * 1000;
    this.rememberLine(direction, "said", sourceText);
    this.rememberLine(listener, "played", translatedText, voiceMs);
    // With no Sarvam and no words for what was said, the customer hears nothing of it.
    const blocked = listener === "shopper" && failed;
    const flags: TurnFlag[] = blocked ? ["failed"] : [];
    if (!stopped) {
      if (!blocked) line.chunks.forEach(line.play);
      // Close the voice the client has queued under this turnId.
      const silence = Buffer.alloc(Math.round(sampleRate / 100) * 2);
      const closing = { pcm16: silence, sampleRate, isFinal: true };
      line.chunks.push(closing);
      line.play(closing);
    }
    line.done();
    if (blocked) this.emitFailure("translation_failed", direction);

    const elapsed = this.now() - line.startedMs;
    this.turnMetrics.push({
      type: "turn",
      callId: this.callId,
      seq: line.seq,
      direction,
      timings: { totalMs: elapsed },
      flagged: blocked,
      failed: blocked,
      fallbackUsed: false,
    });
    this.emit({
      type: "turn.final",
      turnId: line.turnId,
      seq: line.seq,
      direction,
      srcLang,
      dstLang,
      sourceText,
      translatedText,
      displayText: translatedText,
      flags,
      durationMs: elapsed,
      fallbackUsed: false,
      ts: this.now(),
    });

    if (stopped || blocked) {
      this.status = "listening";
      this.emitState();
      return;
    }
    if (sourceText) this.pushContext({ role: direction, lang: srcLang, text: sourceText });

    const samples = line.chunks.reduce((sum, c) => sum + c.pcm16.length / 2, 0);
    this.loopGuard.recordPlayed(listener, translatedText, this.now(), Math.round((samples / sampleRate) * 1000));
    if (listener === "shopper") {
      this.lastCustomerText = translatedText || null;
      this.lastCustomerAudio = {
        turnId: line.turnId,
        text: translatedText,
        languageCode: SARVAM_CODE[dstLang],
        chunks: line.chunks,
      };
      this.status = "your_turn";
      this.emit({ type: "tick", kind: "your_turn" });
    } else {
      this.status = "listening";
    }
    this.emitState();
  }

  /** Takes a place in the listener's voice queue for a line that is still being generated. */
  private queueLiveVoice(
    turnId: string,
    listener: Direction,
    lang: Lang,
    voiceGen: number,
    callGen: number,
  ): Pick<LiveLine, "play" | "turn" | "done"> {
    type Chunk = { pcm16: Buffer; sampleRate: number; isFinal: boolean };
    const waiting: Chunk[] = [];
    let open = false;
    let done!: () => void;
    const finished = new Promise<void>((resolve) => { done = resolve; });
    let come!: () => void;
    const turn = new Promise<void>((resolve) => { come = resolve; });
    const send = ({ pcm16, sampleRate, isFinal }: Chunk) => {
      if (this.disposed || !this.callActive || this.callGen !== callGen || this.voiceGen !== voiceGen) return;
      this.emit({
        type: "tts.audio",
        turnId,
        direction: listener,
        languageCode: SARVAM_CODE[lang],
        sampleRate,
        pcmBase64: pcm16.toString("base64"),
        isFinal,
        text: "",
      });
    };
    void this.inTurn(listener, () => {
      open = true;
      come();
      waiting.splice(0).forEach(send);
      return finished;
    });
    return { play: (chunk) => (open ? send(chunk) : void waiting.push(chunk)), turn, done };
  }

  public async handleMessage(msg: ClientMessage): Promise<void> {
    if (this.disposed) return;

    switch (msg.type) {
      case "ping": {
        this.emit({ type: "pong", ts: msg.ts, serverTs: this.now() });
        return;
      }

      case "call.start": {
        this.unsubscribeCost?.();
        this.unsubscribeCost = undefined;
        this.callGen += 1;
        this.recordStreams();
        this.closeSttStreams();
        this.dropLines();
        this.utterances = { shopper: [], stylist: [] };
        this.loopGuard.reset();
        this.liveHeard = [];

        this.callId = `call-${randomUUID()}`;
        this.parentCallId =
          typeof msg.parentCallId === "string" && msg.parentCallId.trim()
            ? msg.parentCallId.trim()
            : undefined;
        this.notices = noticesFor(this.callId, this.parentCallId);
        this.cost = costFor(this.callId, this.parentCallId);
        this.costBefore = { ...this.cost };
        this.metricsPersistedForCall = false;
        this.startMs = this.now();
        this.callActive = true;
        this.paused = false;
        // SPEC 11 & 4.5: shopper direction stays closed until greeting completes.
        this.shopperOpen = false;
        this.greetingDone = false;
        this.status = "idle";
        this.lastTurnMs = null;
        this.reconnecting = false;
        this.seq = 0;
        this.turnMetrics = [];
        this.lastCustomerAudio = null;
        this.lastCustomerText = null;
        this.shopperSpeaking = false;
        this.liveFailed.clear();
        this.wordsCame();

        this.shopperLang = msg.pair?.shopper ?? this.store.pair.shopper.language;
        this.stylistLang = msg.pair?.stylist ?? this.store.pair.stylist.language;
        this.shopperGender = msg.shopperGender ?? this.store.pair.shopper.gender;
        this.stylistGender = msg.stylistGender ?? this.store.pair.stylist.gender;
        this.shopperName = (msg.shopperName ?? "").trim();
        this.liveModel = msg.model ?? (this.tiers ? SARVAM_MODEL : undefined);
        if (this.tiers && this.liveModel !== SARVAM_MODEL &&
            (!this.premium || !this.live?.supports(this.stylistLang, this.shopperLang))) {
          this.callActive = false;
          this.clearSensitiveMemory();
          this.emitState();
          this.emit({ type: "notice", level: "error", code: this.premium ? "language_unavailable" : "engine_failed",
            message: "This engine or language is unavailable." });
          return;
        }
        this.captions = msg.captions === true;

        // Allow 55-minute reconnect to restore up to last 3 turns context in memory.
        this.context = Array.isArray(msg.context)
          ? msg.context.slice(-MAX_CONTEXT_TURNS).map((t) => ({
              role: t.role,
              lang: t.lang,
              text: t.text,
            }))
          : [];

        if (this.limitReached()) return this.stopForLimit();
        this.watchCost();
        // Open ONLY stylist STT stream initially. Shopper stream opens on call.greeting_done.
        this.openSttStream("stylist");
        this.emitState();
        this.refuseUnavailableLanguage();
        return;
      }

      case "call.greet": {
        // The extension uses greeting_done. A legacy greeting must never invoke Bulbul on Premium.
        if (this.premium) {
          this.emit({ type: "notice", level: "warn", code: "greeting_unavailable", message: "Premium has no spoken greeting." });
          return;
        }
        if (!this.callActive) {
          this.emit({
            type: "notice",
            level: "warn",
            code: "call_not_active",
            message: "Start the call before greeting.",
          });
          return;
        }
        if (typeof msg.shopperName === "string") {
          this.shopperName = msg.shopperName.trim();
        }
        if (this.refuseUnavailableLanguage()) return;
        const gen = this.callGen;
        const voiceGen = this.voiceGen;
        const greetingText = renderTemplate(
          greetingFor(this.shopperLang, { sharesWithGoogle: !this.tiers && this.sharesWithGoogle, promiseNothingKept: this.promiseNothingKept }),
          { name: this.shopperName },
        );
        const greetingTurnId = `greet-${randomUUID().slice(0, 8)}`;
        this.status = "greeting";
        this.emitState();

        const voice = getVoiceForLang(
          this.store,
          this.shopperLang,
          this.stylistGender,
        );
        const pace = this.store.paces.greeting;
        const ok = await this.synthesizeAndEmit({
          turnId: greetingTurnId,
          direction: "shopper",
          lang: this.shopperLang,
          voice,
          pace,
          text: greetingText,
          isGreeting: true,
          cacheForRepeat: true,
          callGen: gen,
          voiceGen,
        });

        if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) {
          return;
        }

        if (!ok) {
          this.emit({
            type: "notice",
            level: "error",
            code: "greeting_tts_failed",
            message: "Greeting audio failed. You can retry Greet.",
            direction: "shopper",
          });
        } else {
          this.notices.add(this.shopperLang);
        }
        return;
      }

      case "call.greeting_done": {
        if (!this.callActive) return;
        // No spoken greeting any more: the customer side opens when the extension says so.
        this.greetingDone = true;
        this.shopperOpen = true;
        this.loopGuard.reset(); // the greeting has been heard; the next voice starts at once
        this.status = this.paused ? "paused" : "listening";
        // Open shopper STT stream ONLY after greeting finishes (SPEC 4.5, 11).
        this.openSttStream("shopper");
        this.emitState();
        return;
      }

      case "call.repeat": {
        if (!this.callActive) return;
        await this.replayLastLine();
        return;
      }

      case "call.pause": {
        if (!this.callActive) return;
        this.paused = typeof msg.paused === "boolean" ? msg.paused : !this.paused;
        if (this.paused) {
          this.wordsCame();
          this.dropLines();
          this.shopperSpeaking = false;
          this.closeLiveStreams();
        } else {
          if (!this.liveStreams.stylist) this.openLiveStream("stylist");
          if (this.shopperOpen && !this.liveStreams.shopper) this.openLiveStream("shopper");
        }
        this.status = this.paused
          ? "paused"
          : this.greetingDone
            ? "listening"
            : "idle";
        this.emitState();
        return;
      }

      case "call.stop_voice": {
        this.dropLines();
        if (this.callActive) {
          this.status = this.paused
            ? "paused"
            : this.greetingDone
              ? "your_turn"
              : "idle";
          this.emitState();
        }
        return;
      }

      case "call.captions": {
        this.captions = msg.on;
        return;
      }

      case "call.duck_original": {
        this.duckOriginal = Boolean(msg.enabled);
        this.emitState();
        return;
      }

      case "audio.chunk": {
        if (!this.callActive || this.paused) return;
        // Greeting gate: never forward shopper audio before greeting completes.
        if (msg.direction === "shopper" && !this.shopperOpen) return;
        if (!msg.pcmBase64) return;
        const pcmBuf = Buffer.from(msg.pcmBase64, "base64");
        if (pcmBuf.length === 0) return;

        if (msg.direction === "stylist" && this.stylistStream) this.expectWords(pcmBuf, msg.sampleRate);

        this.noteSound(msg.direction, pcmBuf);

        const stream =
          this.liveStreams[msg.direction] ??
          (msg.direction === "shopper" ? this.shopperStream : this.stylistStream);
        stream?.sendAudio(pcmBuf);
        return;
      }

      case "demo.inject": {
        if (!this.mockMode) {
          this.emit({
            type: "notice",
            level: "warn",
            code: "demo_disabled",
            message: "demo.inject is only enabled in MOCK_MODE=1.",
          });
          return;
        }
        if (!this.callActive) {
          this.emit({
            type: "notice",
            level: "warn",
            code: "call_not_active",
            message: "Start the call before injecting text.",
          });
          return;
        }
        if (this.paused) return;
        const text = (msg.text ?? "").trim();
        if (!text) return;

        if (msg.final === false) {
          await this.handleSttEvent({
            type: "partial",
            direction: msg.direction,
            text,
          });
        } else {
          await this.handleSttEvent({
            type: "final",
            direction: msg.direction,
            text,
          });
        }
        return;
      }

      case "call.end": {
        await this.endCall();
        return;
      }
    }
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    // Persist non-PII metrics if the socket closes mid-call (e.g. network blip or 55-min reconnect).
    if (this.callActive && this.turnMetrics.length > 0 && !this.metricsPersistedForCall) {
      const endMs = this.now();
      const pairLabel = `${this.shopperLang}-${this.stylistLang}`;
      const callId = this.callId || `call-${randomUUID()}`;
      const startMs = this.startMs || endMs;
      const turnsSnapshot = [...this.turnMetrics];
      const metrics = summarizeCall(
        callId,
        this.store.storeId,
        startMs,
        endMs,
        pairLabel,
        turnsSnapshot,
        this.parentCallId,
      );
      this.persistCallMetrics(metrics, turnsSnapshot);
    }
    this.recordStreams();
    this.disposed = true;
    this.unsubscribeCost?.();
    this.unsubscribeCost = undefined;
    this.callGen += 1;
    this.callActive = false;
    this.dropLines();
    this.closeSttStreams();
    this.clearSensitiveMemory();
  }

  private clearSensitiveMemory(): void {
    this.ownerLines = [];
    this.customerHeardAt = 0;
    // SPEC 11: context, names, and cached audio are held in memory only and dropped on end.
    this.context = [];
    this.shopperName = "";
    this.lastCustomerAudio = null;
    this.lastCustomerText = null;
    this.liveHeard = [];
    this.loopGuard.reset();
  }

  /** Drops every line that waits, is being translated or is being spoken. */
  private dropLines(): void {
    this.stylistStream?.reset?.();
    this.shopperStream?.reset?.();
    this.voiceGen += 1;
    this.sound = {};
    for (const ctrl of this.activeTtsAborts) {
      ctrl.abort();
    }
    this.activeTtsAborts.clear();
    for (const ctrl of this.activeTranslateAborts) {
      ctrl.abort();
    }
    this.activeTranslateAborts.clear();
    if (this.pendingShopperWait?.timer) clearTimeout(this.pendingShopperWait.timer);
    this.pendingShopperWait = null;
    for (const line of Object.values(this.held)) clearTimeout(line.timer);
    this.held = {};
    this.pendingQueue = { shopper: [], stylist: [] };
    this.flushingDirection = { shopper: false, stylist: false };
    this.voiceQueue = { shopper: Promise.resolve(), stylist: Promise.resolve() };
  }

  /** Lines to one listener are spoken one after the other, in the order they came. */
  private async inTurn<T>(direction: Direction, speak: () => T | Promise<T>): Promise<T> {
    const before = this.voiceQueue[direction];
    let done!: () => void;
    this.voiceQueue[direction] = new Promise((resolve) => { done = resolve; });
    try {
      await before;
      return await speak();
    } finally {
      done();
    }
  }

  private persistCallMetrics(metrics: CallMetrics, turns: TurnMetrics[]): boolean {
    if (!this.metricsDir || this.metricsPersistedForCall) return this.metricsPersistedForCall;
    try {
      appendMetricsJsonl(this.metricsDir, metrics);
      for (const tm of turns) {
        appendMetricsJsonl(this.metricsDir, tm);
      }
      this.metricsPersistedForCall = true;
      return true;
    } catch {
      return false;
    }
  }

  private async endCall(): Promise<void> {
    if (!this.callActive && this.status === "ended") return;

    const endMs = this.now();
    const thankYouText = renderTemplate(CUSTOMER_LINES[this.shopperLang].thankYou, {
      name: this.shopperName,
    });
    const pairLabel = `${this.shopperLang}-${this.stylistLang}`;
    const callId = this.callId || `call-${randomUUID()}`;
    const startMs = this.startMs || endMs;
    const turnsSnapshot = [...this.turnMetrics];

    const metrics = summarizeCall(
      callId,
      this.store.storeId,
      startMs,
      endMs,
      pairLabel,
      turnsSnapshot,
      this.parentCallId,
    );
    metrics.costInr = Math.round((this.cost.inr - this.costBefore.inr) * 100) / 100;
    metrics.costUsd = Math.round((this.cost.usd - this.costBefore.usd) * 10_000) / 10_000;

    const metricsSaved = this.metricsDir
      ? this.persistCallMetrics(metrics, turnsSnapshot)
      : false;
    if (this.metricsDir && !metricsSaved) {
      // Non-fatal: report warning without leaking any call data
      this.emit({
        type: "notice",
        level: "warn",
        code: "metrics_write_failed",
        message: "Failed to persist metrics file.",
      });
    }

    this.recordStreams();
    this.unsubscribeCost?.();
    this.unsubscribeCost = undefined;
    this.callGen += 1;
    this.callActive = false;
    this.parentCallId = undefined;
    this.paused = false;
    this.shopperOpen = false;
    this.greetingDone = false;
    this.shopperSpeaking = false;
    this.status = "ended";

    this.dropLines();
    this.closeSttStreams();
    this.clearSensitiveMemory();

    this.emitState();
    this.emit({
      type: "call.summary",
      thankYouText,
      metrics,
      metricsSaved,
    });
  }

  /**
   * Judged against the loudest sound of the line, as microphones differ widely. With noise close to the level of
   * the voice the end can't be told apart, and the timings from it come out short.
   */
  private noteSound(direction: Direction, pcm: Buffer): void {
    const rms = rmsOf(pcm);
    const heard = this.sound[direction];
    const peak = Math.max(rms, heard?.peak ?? 0);
    if (rms >= Math.max(SOUND_MIN_RMS, peak * SOUND_OF_PEAK)) this.sound[direction] = { peak, at: this.now() };
  }

  private wordsCame(): void {
    this.unworded = { loudMs: 0, since: 0, last: 0 };
  }

  /** The speech service can hear a whole sentence and give nothing back. The owner has to be told. */
  private expectWords(pcm: Buffer, sampleRate: number): void {
    const now = this.now();
    const samples = Math.floor(pcm.length / 2);
    const heard = this.unworded;
    // A cough or a knock is not speech, and doesn't add up to it over a long while.
    if (heard.loudMs < SPOKE_MS && now - heard.last > WORDS_AFTER_QUIET_MS) this.wordsCame();
    if (rmsOf(pcm) >= LOUD_RMS) {
      this.unworded.loudMs += (samples / sampleRate) * 1000;
      this.unworded.since ||= now;
      this.unworded.last = now;
    }
    const { loudMs, since, last } = this.unworded;
    if (loudMs < SPOKE_MS || (now - last < WORDS_AFTER_QUIET_MS && now - since < WORDS_AFTER_START_MS)) return;
    this.wordsCame();
    this.emit({ type: "tick", kind: "alert" });
    this.emit({ type: "notice", level: "warn", code: "not_heard", message: "No words came back for that speech.", direction: "stylist" });
  }

  private async handleSttEvent(ev: SttEvent): Promise<void> {
    if (ev.direction === "stylist" && (ev.type === "partial" || ev.type === "final")) this.wordsCame();
    if (this.disposed || !this.callActive || this.paused) return;

    // Greeting gate: drop/block shopper events until greeting finishes!
    if (ev.direction === "shopper" && !this.shopperOpen) {
      if (ev.type === "final" || ev.type === "partial") {
        this.emit({
          type: "notice",
          level: "info",
          code: "greeting_gate_blocked",
          message: "Shopper audio is held until greeting finishes.",
          direction: "shopper",
        });
      }
      return;
    }

    switch (ev.type) {
      case "reconnecting": {
        this.reconnecting = true;
        this.emit({
          type: "notice",
          level: "warn",
          code: "stt_reconnecting",
          message: "Reconnecting speech stream...",
          direction: ev.direction,
        });
        this.emitState();
        return;
      }

      case "error": {
        this.emit({
          type: "notice",
          level: "error",
          code: "stt_error",
          message: ev.error ?? "Speech recognition error.",
          direction: ev.direction,
        });
        return;
      }

      case "speech_start": {
        const spoken = this.utterances[ev.direction];
        if (!spoken.length || spoken.at(-1)!.end !== undefined) spoken.push({ start: this.now() });
        this.wait(ev.direction);
        if (ev.direction === "shopper") {
          this.shopperSpeaking = true;
          this.status = "shopper_speaking";
          this.emitState();
        }
        return;
      }

      case "speech_end": {
        const spoken = this.utterances[ev.direction].at(-1);
        if (spoken) spoken.end = this.now();
        this.hold(ev.direction, Math.max(this.holdMs, HOLD_ENDED_MS));
        if (ev.direction === "shopper") {
          this.shopperSpeaking = false;
          if (this.pendingShopperWait) {
            void this.flushPendingShopperAudio();
          } else if (this.status === "shopper_speaking") {
            this.status = "listening";
            this.emitState();
          }
        }
        return;
      }

      case "partial": {
        if (!ev.text) return;
        this.reconnecting = false;
        this.wait(ev.direction);
        if (ev.direction === "shopper") {
          this.shopperSpeaking = true;
          if (this.pendingShopperWait) {
            this.pendingShopperWait.lastShopperTextAt = this.now();
            this.schedulePendingShopperFlush();
          }
        }
        this.emit({
          type: "transcript.partial",
          direction: ev.direction,
          text: ev.text,
        });
        return;
      }

      case "final": {
        const text = (ev.text ?? "").trim();
        const startedAt = this.beganAt(ev.direction);
        if (!text) return;
        this.reconnecting = false;
        if (ev.direction === "shopper") {
          this.shopperSpeaking = false;
          if (this.pendingShopperWait) {
            this.pendingShopperWait.lastShopperTextAt = this.now();
          }
        }

        const lang = (ev.language && langOfCode(ev.language)) || (ev.direction === "shopper" ? this.shopperLang : this.stylistLang);
        const held = this.held[ev.direction];
        clearTimeout(held?.timer);
        const line: HeldLine = {
          text: held ? join(held.text, text) : text,
          lang,
          pieces: (held?.pieces ?? 0) + 1,
          startedAt: held ? held.startedAt : startedAt,
          soundAt: this.sound[ev.direction]?.at ?? held?.soundAt,
          wordsAt: this.now(),
        };
        delete this.sound[ev.direction];
        this.held[ev.direction] = line;
        if (this.holdMs > 0 && line.pieces < MAX_PIECES && isOpen(line.text, lang)) {
          this.hold(ev.direction, this.holdMs);
          return;
        }
        await this.release(ev.direction);
        return;
      }
    }
  }

  /** When the speech began whose words have just come: the last that ended. Sounds before it had no words. */
  private beganAt(direction: Direction): number | undefined {
    const spoken = this.utterances[direction];
    const at = spoken.findLastIndex((u) => u.end !== undefined);
    return spoken.splice(0, at < 0 ? 1 : at + 1).at(-1)?.start;
  }

  private hold(direction: Direction, ms: number): void {
    const held = this.held[direction];
    if (!held) return;
    clearTimeout(held.timer);
    held.timer = setTimeout(() => void this.release(direction), ms);
  }

  /** They are speaking again: what is held waits for it. */
  private wait(direction: Direction): void {
    this.hold(direction, Math.max(this.holdMs, HOLD_SPEAKING_MS));
  }

  /** Puts a whole line in its side's queue. */
  private async release(direction: Direction): Promise<void> {
    const held = this.held[direction];
    if (!held) return;
    clearTimeout(held.timer);
    delete this.held[direction];
    if (direction === "stylist") {
      this.noteOwnerLine(held.text);
    } else {
      this.customerHeardAt = this.now();
    }

    const { text, lang, startedAt, soundAt, wordsAt } = held;
    await this.queueLine(direction, { text, lang, startedAt, soundAt, wordsAt });
  }

  /** Lines of one direction queue while one is processed. */
  private async queueLine(direction: Direction, line: WaitingLine): Promise<void> {
    const waiting = this.pendingQueue[direction];
    waiting.push(line);
    if (waiting.length > MAX_WAITING_LINES) {
      waiting.shift()?.slot?.done();
      this.emitFailure("translation_failed", direction);
    }
    if (!this.flushingDirection[direction]) {
      await this.drainDirectionQueue(direction);
    }
  }

  private async drainDirectionQueue(direction: Direction): Promise<void> {
    const gen = this.callGen;
    const flushing = this.flushingDirection; // replaced when lines are dropped
    flushing[direction] = true;
    try {
      while (
        this.pendingQueue[direction].length > 0 &&
        this.callActive &&
        !this.disposed &&
        this.callGen === gen &&
        this.flushingDirection === flushing
      ) {
        const line = this.takeLines(direction);
        try {
          if (line.text) await this.processFinalTurn(direction, line, gen);
        } finally {
          line.slot?.done();
        }
      }
    } finally {
      flushing[direction] = false;
    }
  }

  /** The next of the waiting lines, merged with those after it in the same language (SPEC 7.5). */
  private takeLines(direction: Direction): WaitingLine {
    const waiting = this.pendingQueue[direction];
    const line = { ...waiting.shift()! };
    while (waiting[0]?.lang === line.lang && !line.slot && !waiting[0].slot) {
      const next = waiting.shift()!;
      line.text = `${line.text} ${next.text}`;
      line.soundAt = next.soundAt;
      line.wordsAt = next.wordsAt;
    }
    return { ...line, text: line.text.trim() };
  }

  /** Tells the owner, also by sound, that a line didn't get through. Nothing was spoken for it. */
  private emitFailure(code: "translation_failed" | "voice_failed", direction: Direction, reason?: TranslationResult["reason"], turnIds?: string[]): void {
    this.emit({ type: "tick", kind: "alert" });
    this.emit({
      type: "notice",
      level: "error",
      code,
      message: code === "voice_failed" ? "Voice failed. Repeat to retry." : "Please say that again.",
      direction,
      ...(reason && { reason }),
      ...(turnIds && { turnIds }),
    });
  }

  /** No credit or a refused key fails every line until the owner acts, so say which it is. */
  private reportAccountProblem(error: unknown, direction: Direction): boolean {
    // A translation's error lists each attempt. One that failed for another reason shows the key and credit work.
    const attempts = (error instanceof Error ? error.message : String(error ?? "")).split(";");
    const statuses = attempts.map((attempt) => /http[ _](401|402|403)\b/i.exec(attempt)?.[1]);
    if (!statuses.every(Boolean)) return false;
    const status = statuses.includes("402") ? "402" : "403";
    this.emit({
      type: "notice",
      level: "error",
      code: status === "402" ? "no_credit" : "bad_key",
      message: status === "402" ? "Sarvam credit is used up." : "Sarvam refused the API key.",
      direction,
    });
    return true;
  }

  private async processFinalTurn(
    direction: Direction,
    { text: sourceText, lang: srcLang, startedAt, soundAt, wordsAt, slot }: WaitingLine,
    gen = this.callGen,
  ): Promise<void> {
    if (this.disposed || !this.callActive || this.callGen !== gen) return;
    const voiceGen = this.voiceGen;
    const turnStartMs = this.now();
    const seq = ++this.seq;
    const turnId = `${this.callId || "call"}-t${seq}`;
    const dstLang: Lang = direction === "shopper" ? this.stylistLang : this.shopperLang;
    const speakerGender: Gender =
      direction === "shopper" ? this.shopperGender : this.stylistGender;
    const listenerGender: Gender =
      direction === "shopper" ? this.stylistGender : this.shopperGender;

    // 1. Loop guard check on both directions (SPEC 6.4).
    if (this.loopGuard.isEcho(direction, sourceText, turnStartMs, startedAt) ||
      this.isLiveEcho(direction, sourceText, turnStartMs, startedAt, direction === "stylist" && srcLang === dstLang)) {
      this.turnMetrics.push({
        type: "turn",
        callId: this.callId,
        seq,
        direction,
        timings: { totalMs: this.now() - turnStartMs },
        flagged: true,
        loopDropped: true,
        fallbackUsed: false,
      });
      this.emit({
        type: "notice",
        level: "warn",
        code: "loop_dropped",
        message: "Possible audio loop detected and dropped.",
        direction,
      });
      this.emit({
        type: "turn.final",
        turnId,
        seq,
        direction,
        srcLang,
        dstLang,
        sourceText,
        translatedText: "",
        displayText: "",
        flags: ["loop_dropped"],
        durationMs: this.now() - turnStartMs,
        fallbackUsed: false,
        ts: this.now(),
      });
      return;
    }

    // 3. Emit chime IMMEDIATELY when stylist turn ends and translation starts (SPEC 7.5).
    if (direction === "stylist") {
      this.emit({
        type: "chime",
        reason: "stylist_turn_end",
        turnId,
      });
    }

    this.status = "translating";
    this.emitState();

    // 4. Translate with last 3 turns context.
    const translateAbort = new AbortController();
    this.activeTranslateAborts.add(translateAbort);
    const translateStart = this.now();
    let result;
    try {
      result = await this.translator.translate({
        direction,
        src: srcLang,
        dst: dstLang,
        speakerGender,
        listenerGender,
        text: sourceText,
        context: [...this.context],
        signal: translateAbort.signal,
        onCost: this.counter(),
        onRequest: this.requestLog(direction),
      });
    } catch {
      // Cancelled by Stop Voice, End, or a new call.start: drop silently.
      if (
        translateAbort.signal.aborted ||
        this.disposed ||
        !this.callActive ||
        this.callGen !== gen ||
        this.voiceGen !== voiceGen
      ) {
        return;
      }
      const elapsed = this.now() - turnStartMs;
      this.turnMetrics.push({
        type: "turn",
        callId: this.callId,
        seq,
        direction,
        timings: {
          translateMs: this.now() - translateStart,
          totalMs: elapsed,
        },
        flagged: true,
        failed: true,
        fallbackUsed: false,
      });
      this.emitFailure("translation_failed", direction);
      this.emit({
        type: "turn.final",
        turnId,
        seq,
        direction,
        srcLang,
        dstLang,
        sourceText,
        translatedText: "",
        displayText: "",
        flags: ["failed"],
        durationMs: elapsed,
        fallbackUsed: false,
        ts: this.now(),
      });
      this.status = "your_turn";
      this.emitState();
      return;
    } finally {
      this.activeTranslateAborts.delete(translateAbort);
    }

    // Bail silently if Stop Voice, End, or a new call.start fired while translating.
    if (
      translateAbort.signal.aborted ||
      this.disposed ||
      !this.callActive ||
      this.callGen !== gen ||
      this.voiceGen !== voiceGen
    ) {
      return;
    }

    const translateMs = this.now() - translateStart;
    const flags: TurnFlag[] = [...result.flags];
    const hasFailed = flags.includes("failed");

    if (hasFailed) {
      const elapsed = this.now() - turnStartMs;
      this.turnMetrics.push({
        type: "turn",
        callId: this.callId,
        seq,
        direction,
        timings: {
          translateMs,
          totalMs: elapsed,
        },
        flagged: true,
        failed: true,
        fallbackUsed: result.fallbackUsed,
      });
      this.emitFailure("translation_failed", direction, result.reason);
      this.reportAccountProblem(result.error, direction);
      this.emit({
        type: "turn.final",
        turnId,
        seq,
        direction,
        srcLang,
        dstLang,
        sourceText,
        translatedText: "",
        displayText: "",
        flags,
        durationMs: elapsed,
        fallbackUsed: result.fallbackUsed,
        ts: this.now(),
      });
      this.status = "your_turn";
      this.emitState();
      return;
    }

    // The owner's own words, come back through the other phone. In Latin letters more of them may differ, as that is
    // English and not the language picked for the customer. A customer who really says something in English is heard.
    const english = !/[\u0900-\u0D7F]/.test(sourceText) && repeats(sourceText, result.translatedText);
    if (direction === "shopper" && this.ownerJustSaid(result.translatedText, english, startedAt)) {
      this.turnMetrics.push({
        type: "turn",
        callId: this.callId,
        seq,
        direction,
        timings: { translateMs, totalMs: this.now() - turnStartMs },
        flagged: false,
        fallbackUsed: result.fallbackUsed,
      });
      this.emit({
        type: "turn.final",
        turnId,
        seq,
        direction,
        srcLang,
        dstLang,
        sourceText,
        translatedText: "",
        displayText: "",
        flags: ["loop_dropped"],
        durationMs: this.now() - turnStartMs,
        fallbackUsed: result.fallbackUsed,
        ts: this.now(),
      });
      this.emit({ type: "notice", level: "warn", code: "loop_dropped", message: "Possible audio loop detected and dropped.", direction });
      this.status = "your_turn";
      this.emitState();
      return;
    }

    // Store source turn in memory-only rolling 3-turn context.
    this.pushContext({
      role: direction,
      lang: srcLang,
      text: sourceText,
    });

    const elapsedBeforeTts = this.now() - turnStartMs;
    this.lastTurnMs = elapsedBeforeTts;

    this.emit({
      type: "turn.final",
      turnId,
      seq,
      direction,
      srcLang,
      dstLang,
      sourceText,
      translatedText: result.translatedText,
      displayText: result.displayText,
      flags,
      durationMs: elapsedBeforeTts,
      fallbackUsed: result.fallbackUsed,
      ts: this.now(),
    });

    this.rememberLine(direction, "said", sourceText);
    // The voice isn't made yet: the same estimate as the loop guard's.
    this.rememberLine(direction === "stylist" ? "shopper" : "stylist", "played", result.translatedText,
      Math.max(1500, result.translatedText.length * 70));

    // 5. Output audio direction: each line plays to the other side, in that side's language.
    const playbackDirection: Direction = direction === "stylist" ? "shopper" : "stylist";

    if (!slot && playbackDirection === "shopper" && (this.shopperSpeaking || this.pendingShopperWait)) {
      // Turn-taking (SPEC 7.6): wait while shopper is speaking, capped at 1.5s if no new text arrives.
      // A line may not overtake the ones already waiting.
      this.enqueueShopperPlayback(result.translatedText, turnId, soundAt);
      this.turnMetrics.push({
        type: "turn",
        callId: this.callId,
        seq,
        direction,
        timings: {
          sttFinalMs: between(soundAt, wordsAt),
          holdMs: between(wordsAt, turnStartMs),
          translateMs,
          totalMs: this.now() - turnStartMs,
        },
        flagged: false,
        fallbackUsed: result.fallbackUsed,
      });
      return;
    }

    const ttsStart = this.now();
    let ttsFirstChunkMs: number | undefined;
    let voiceAt: number | undefined;
    const voice =
      playbackDirection === "shopper"
        ? getVoiceForLang(this.store, dstLang, this.stylistGender)
        : getVoiceForLang(this.store, dstLang, this.shopperGender);
    const pace = getPaceForListener(this.store, playbackDirection);

    const ok = await this.synthesizeAndEmit({
      turnId,
      direction: playbackDirection,
      lang: dstLang,
      voice,
      pace,
      text: result.translatedText,
      cacheForRepeat: playbackDirection === "shopper",
      callGen: gen,
      voiceGen,
      slot,
      onFirstChunk: () => {
        voiceAt = this.now();
        ttsFirstChunkMs = voiceAt - ttsStart;
      },
    });

    // Cancelled by Stop Voice, End, or a new call.start during synthesis: do not record failed metrics/notices.
    if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) {
      return;
    }

    const totalMs = this.now() - turnStartMs;
    this.lastTurnMs = totalMs;

    this.turnMetrics.push({
      type: "turn",
      callId: this.callId,
      seq,
      direction,
      timings: {
        sttFinalMs: between(soundAt, wordsAt),
        holdMs: between(wordsAt, turnStartMs),
        translateMs,
        ttsFirstAudioMs: ttsFirstChunkMs,
        speechToVoiceMs: between(soundAt, voiceAt),
        totalMs,
      },
      flagged: !ok,
      failed: !ok,
      fallbackUsed: result.fallbackUsed,
    });

    if (!ok) {
      this.emitFailure("voice_failed", playbackDirection, undefined, [turnId]);
    }

    if (playbackDirection === "shopper" && !this.paused) {
      this.status = "your_turn";
      this.emit({ type: "tick", kind: "your_turn" });
      this.emitState();
    } else if (!this.paused) {
      this.status = "listening";
      this.emitState();
    }
  }

  private enqueueShopperPlayback(text: string, turnId: string, soundAt: number | undefined): void {
    const now = this.now();
    if (!this.pendingShopperWait) {
      this.pendingShopperWait = {
        texts: [text],
        turnIds: [turnId],
        soundAt: [soundAt],
        timer: null,
        lastShopperTextAt: now,
        startedWaitingAt: now,
      };
    } else {
      // Merge waiting lines instead of dropping (SPEC 7.5).
      this.pendingShopperWait.texts.push(text);
      this.pendingShopperWait.turnIds.push(turnId);
      this.pendingShopperWait.soundAt.push(soundAt);
    }
    if (this.pendingShopperWait.texts.length >= MAX_WAITING_LINES) void this.flushPendingShopperAudio();
    else this.schedulePendingShopperFlush();
  }

  private schedulePendingShopperFlush(): void {
    const wait = this.pendingShopperWait;
    if (!wait) return;
    if (wait.timer) {
      clearTimeout(wait.timer);
      wait.timer = null;
    }
    const elapsedSinceText = this.now() - wait.lastShopperTextAt;
    const remaining = Math.max(0, this.turnTakingCapMs - elapsedSinceText);
    wait.timer = setTimeout(() => {
      void this.flushPendingShopperAudio();
    }, remaining);
    wait.timer.unref?.();
  }

  private async flushPendingShopperAudio(): Promise<void> {
    const wait = this.pendingShopperWait;
    if (!wait) return;
    if (wait.timer) {
      clearTimeout(wait.timer);
      wait.timer = null;
    }
    this.pendingShopperWait = null;

    if (!this.callActive || this.disposed) return;
    const gen = this.callGen;
    const voiceGen = this.voiceGen;

    const mergedText = wait.texts.join(" ").trim();
    const turnId = wait.turnIds[wait.turnIds.length - 1] ?? `merged-${randomUUID().slice(0, 6)}`;
    if (!mergedText) return;

    const voice = getVoiceForLang(this.store, this.shopperLang, this.stylistGender);
    const pace = getPaceForListener(this.store, "shopper");
    const ok = await this.synthesizeAndEmit({
      turnId,
      direction: "shopper",
      lang: this.shopperLang,
      voice,
      pace,
      text: mergedText,
      cacheForRepeat: true,
      callGen: gen,
      voiceGen,
      onFirstChunk: () => {
        wait.turnIds.forEach((id, i) => {
          const waited = this.turnMetrics.find((t) => `${this.callId}-t${t.seq}` === id);
          if (waited) waited.timings.speechToVoiceMs = between(wait.soundAt[i], this.now());
        });
      },
    });

    if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) {
      return;
    }

    if (!ok) {
      const turn = this.turnMetrics.find((t) => `${this.callId}-t${t.seq}` === turnId);
      if (turn) turn.failed = turn.flagged = true;
      this.emitFailure("voice_failed", "shopper", undefined, wait.turnIds);
    }

    if (!this.paused) {
      this.status = "your_turn";
      this.emit({ type: "tick", kind: "your_turn" });
      this.emitState();
    }
  }

  private async replayLastLine(): Promise<void> {
    if (this.paused) return;
    const gen = this.callGen;
    const voiceGen = this.voiceGen;
    // Check the cache only after earlier synthesis finishes. Concurrent repeats share one retry.
    return this.inTurn("shopper", async () => {
      if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) return;
      if (!this.lastCustomerAudio && !this.lastCustomerText) {
        this.emit({
          type: "notice",
          level: "info",
          code: "nothing_to_repeat",
          message: "No previous line to repeat yet.",
          direction: "shopper",
        });
        return;
      }

      const turnId = this.lastCustomerAudio?.turnId ?? `repeat-${randomUUID().slice(0, 6)}`;
      this.emit({ type: "chime", reason: "repeat", turnId });

      if (this.lastCustomerAudio && this.lastCustomerAudio.chunks.length > 0) {
        this.replayAudio(this.lastCustomerAudio, turnId, gen, voiceGen);
        return;
      }

      // Fallback: previous TTS failed, so re-synthesize from lastCustomerText
      if (this.lastCustomerText) {
        const voice = getVoiceForLang(this.store, this.shopperLang, this.stylistGender);
        const pace = getPaceForListener(this.store, "shopper");
        const ok = await this.speak({
          turnId,
          direction: "shopper",
          lang: this.shopperLang,
          voice,
          pace,
          text: this.lastCustomerText,
          isRepeat: true,
          cacheForRepeat: true,
          callGen: gen,
          voiceGen,
        });
        if (!ok && !this.disposed && this.callActive && this.callGen === gen && this.voiceGen === voiceGen) {
          this.emitFailure("voice_failed", "shopper");
        }
        if (!this.paused && this.callActive && this.callGen === gen && this.voiceGen === voiceGen) {
          this.status = "your_turn";
          this.emit({ type: "tick", kind: "your_turn" });
          this.emitState();
        }
      }
    });
  }

  private replayAudio(audio: CachedAudio | null, turnId: string, gen: number, voiceGen: number): void {
    if (!audio || this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) return;
    this.status = "speaking_to_shopper";
    this.emitState();

    const totalSamples = audio.chunks.reduce(
      (sum, c) => sum + c.pcm16.length / 2,
      0,
    );
    const sampleRate = audio.chunks[0]?.sampleRate || 24000;
    const durationMs = Math.round((totalSamples / sampleRate) * 1000);
    this.loopGuard.recordPlayed("shopper", audio.text, this.now(), durationMs);

    for (const chunk of audio.chunks) {
      if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) {
        return;
      }
      this.emit({
        type: "tts.audio",
        turnId,
        direction: "shopper",
        languageCode: audio.languageCode,
        sampleRate: chunk.sampleRate,
        pcmBase64: chunk.pcm16.toString("base64"),
        isFinal: chunk.isFinal,
        isRepeat: true,
        text: audio.text,
      });
    }

    if (!this.paused && this.callActive && this.callGen === gen && this.voiceGen === voiceGen) {
      this.status = "your_turn";
      this.emit({ type: "tick", kind: "your_turn" });
      this.emitState();
    }
  }

  private synthesizeAndEmit(opts: SpeakOptions): Promise<boolean> {
    const { slot } = opts;
    const inTurn = slot ? async (say: () => Promise<boolean>) => { await slot.turn; return say(); } : (say: () => Promise<boolean>) => this.inTurn(opts.direction, say);
    return inTurn(async () => {
      let final = false;
      let busy = false;
      let asked = VOICE_RETRY_MS;
      const speak = () => this.speak({ ...opts, onFirstChunk: () => { final = true; opts.onFirstChunk?.(); }, onRefused: () => { final = true; }, onBusy: (ms) => { busy = true; asked = Math.min(VOICE_RETRY_MAX_MS, Math.max(VOICE_RETRY_MS, ms ?? 0)); } });
      // The words are known, so a voice that failed before a sound came is asked for once more, not the speaker.
      if (await speak()) return true;
      if (final) return false;
      if (busy) await new Promise((resolve) => setTimeout(resolve, asked));
      return speak();
    });
  }

  private async speak(opts: SpeakOptions): Promise<boolean> {
    if (this.premium) return false;
    const { callGen: gen, voiceGen: vGen } = opts;
    if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== vGen) {
      return false;
    }

    if (opts.cacheForRepeat) {
      // A failed correction must never replay audio for an earlier quote.
      this.lastCustomerAudio = null;
      this.lastCustomerText = opts.text;
    }

    const abort = new AbortController();
    this.activeTtsAborts.add(abort);
    const languageCode = SARVAM_CODE[opts.lang];
    let voiceService = this.tts.name ?? "voice";
    const cachedChunks: Array<{ pcm16: Buffer; sampleRate: number; isFinal: boolean }> = [];
    let totalSamples = 0;
    let sampleRate = 24000;
    let firstSeen = false;
    let firstAt = 0;
    const count = this.counter();
    const callId = this.callId;
    const askedAt = this.now();
    const spent = { inr: 0, usd: 0 };
    let outcome = "cancelled";

    this.status =
      opts.isGreeting
        ? "greeting"
        : opts.direction === "shopper"
          ? "speaking_to_shopper"
          : "speaking_to_stylist";
    this.emitState();

    // Record immediately with estimated duration so that its echo is recognised while it plays.
    const estimatedDurationMs = Math.max(1500, opts.text.length * 70);
    this.loopGuard.recordPlayed(opts.direction, opts.text, this.now(), estimatedDurationMs);

    try {
      const stream: AsyncIterable<TtsChunk> = withTimeouts(
        () =>
          this.tts.synthesize({
            onLocalPlayback: () => { voiceService = "indic-tiny-local"; },
            text: opts.text,
            languageCode,
            voice: opts.voice,
            pace: opts.pace,
            signal: abort.signal,
            onCost: (cost) => {
              spent.inr += cost.inr ?? 0;
              spent.usd += cost.usd ?? 0;
              count(cost);
            },
          }),
        abort,
      );

      for await (const chunk of stream) {
        if (
          abort.signal.aborted ||
          this.disposed ||
          !this.callActive ||
          this.callGen !== gen ||
          this.voiceGen !== vGen
        ) {
          return false;
        }
        if (!firstSeen) {
          firstSeen = true;
          firstAt = this.now();
          if (opts.direction === "shopper") for (const line of this.ownerLines) line.voicedAt ??= this.now();
          opts.onFirstChunk?.();
        }
        sampleRate = chunk.sampleRate || 24000;
        totalSamples += chunk.pcm16.length / 2;
        if (opts.cacheForRepeat) {
          cachedChunks.push({
            pcm16: Buffer.from(chunk.pcm16),
            sampleRate,
            isFinal: chunk.isFinal,
          });
        }
        this.emit({
          type: "tts.audio",
          turnId: opts.turnId,
          direction: opts.direction,
          languageCode,
          sampleRate,
          pcmBase64: chunk.pcm16.toString("base64"),
          isFinal: chunk.isFinal,
          isGreeting: opts.isGreeting,
          isRepeat: opts.isRepeat,
          text: opts.text,
        });
      }

      if (
        abort.signal.aborted ||
        this.disposed ||
        !this.callActive ||
        this.callGen !== gen ||
        this.voiceGen !== vGen
      ) {
        return false;
      }

      if (opts.cacheForRepeat && totalSamples > 0 && cachedChunks.at(-1)?.isFinal) {
        this.lastCustomerAudio = {
          turnId: opts.turnId,
          text: opts.text,
          languageCode,
          chunks: cachedChunks,
        };
      }

      if (totalSamples > 0) {
        const actualDurationMs = Math.round((totalSamples / sampleRate) * 1000);
        this.loopGuard.recordPlayed(opts.direction, opts.text, this.now(), actualDurationMs);
        // Its end was a guess until now, and says whether what is heard next is its echo or an answer.
        const played = this.liveHeard.filter((e) => e.kind === "played" && e.who === opts.direction);
        const at = played.findLastIndex((e) => e.words.join(" ") === wordsOf(opts.text).join(" "));
        if (at >= 0) played[at]!.until = Math.max(firstAt, played[at - 1]?.until ?? 0) + actualDurationMs;
      }

      outcome = totalSamples > 0 ? "ok" : "failed";
      return totalSamples > 0;
    } catch (error) {
      // Stopped by the owner or the call ending, the signal is aborted and the request didn't fail.
      const stopped = this.callGen !== gen || this.voiceGen !== vGen;
      if (!stopped) outcome = error instanceof Error && error.message === "tts_stopped" ? "timeout" : outcomeOf(error);
      const refused = this.callGen === gen && this.reportAccountProblem(error, opts.direction);
      if (refused || (error instanceof Error && error.message === "tts_stopped")) opts.onRefused?.();
      if (error instanceof Error && /HTTP 429/.test(error.message)) opts.onBusy?.((error as { retryAfterMs?: number }).retryAfterMs);
      return false;
    } finally {
      appendRequest(this.metricsDir ?? "", {
        callId, stage: "voice", service: voiceService, direction: opts.direction, outcome,
        ms: this.now() - askedAt, letters: [...opts.text].length, ...spent,
      });
      this.activeTtsAborts.delete(abort);
    }
  }
}
