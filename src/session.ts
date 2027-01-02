import { randomUUID } from "node:crypto";
import { measurePcm16, type DecodedAudioFrame } from "./audio-frame.ts";
import { PREMIUM_MODEL } from "./engine-policy.ts";
import {
  getPaceForListener,
  getVoiceForLang,
  renderTemplate,
  type StoreConfig,
} from "./config.ts";
import { isOpen, join } from "./line.ts";
import {
  CUSTOMER_LINES,
  greetingFor,
  langOfCode,
  sttCode,
  type CustomerLang,
  type Lang,
  type OwnerLang,
} from "./languages.ts";
import {
  appendMetricsBatch,
  summarizeCall,
  type CallMetrics,
  type TurnMetrics,
} from "./metrics.ts";
import type { Cost } from "./prices.ts";
import type { Gender, Turn } from "./prompt.ts";
import {
  SARVAM_MODEL,
  type ClientMessage,
  type ServerEvent,
  type SessionStatus,
  type TurnFlag,
} from "./protocol.ts";
import { CallRegistry, CostTracker, defaultCallRegistry } from "./session/cost.ts";
import { EchoTracker, repeats } from "./session/echo.ts";
import { LiveBridge } from "./session/live-bridge.ts";
import { SpeechMonitor } from "./session/speech-monitor.ts";
import { VoiceManager, type VoiceSlot } from "./session/voice-queue.ts";
import type { LiveTranslator } from "./vendors/gemini-live.ts";
import type {
  Direction,
  SttEvent,
  SttProvider,
  SttStream,
  TranslationResult,
  TranslatorService,
  TtsProvider,
} from "./vendors/types.ts";

export { SARVAM_MODEL, type ClientMessage, type ServerEvent, type SessionStatus, type TurnFlag };
export { CallRegistry };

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
  /** Scoped registry for cross-reconnect cost & notice state; defaults to a shared process registry. */
  registry?: CallRegistry;
  /** Max wait (ms) for playback to the customer while shopper is speaking with no new text (SPEC 7.6: 1500ms). */
  turnTakingCapMs?: number;
  /** Optional clock override for deterministic unit tests. */
  now?: () => number;
  /** Whether the greeting may promise that nothing is saved. Defaults to mock mode, which sends nothing anywhere. */
  promiseNothingKept?: boolean;
};

const MAX_CONTEXT_TURNS = 3;
const DEFAULT_TURN_TAKING_CAP_MS = 1500;
/** Lines that may wait behind a slow one, per direction. Older ones are given up. */
const MAX_WAITING_LINES = 8;
/** How long an unfinished line waits for more words, and for words already being said. */
const HOLD_MS = 900;
const HOLD_SPEAKING_MS = 6_000;
/** And for the words of speech that has just ended. A knock ends too, and brings none. */
const HOLD_ENDED_MS = 1_500;
/** Pieces of one line, at most. */
const MAX_PIECES = 4;

type Heard = { soundAt?: number; wordsAt?: number };
type HeldLine = Heard & { text: string; lang: Lang; pieces: number; startedAt?: number; timer?: NodeJS.Timeout };
type WaitingLine = Heard & { text: string; lang: Lang; startedAt?: number; slot?: VoiceSlot };

const between = (from?: number, to?: number) => (from === undefined || to === undefined ? undefined : Math.max(0, to - from));

export class CallSession {
  private readonly store: StoreConfig;
  private readonly mockMode: boolean;
  private readonly stt: SttProvider;
  private readonly tts: TtsProvider;
  private readonly translator: TranslatorService;
  private readonly live?: LiveTranslator;
  private readonly hasPipeline: boolean;
  private readonly tiers: boolean;
  private readonly sharesWithGoogle: boolean;
  private readonly emit: (event: ServerEvent) => void;
  private readonly metricsDir?: string;
  private readonly registry: CallRegistry;
  private readonly turnTakingCapMs: number;
  private readonly now: () => number;
  private readonly promiseNothingKept: boolean;
  private readonly holdMs: number;

  private readonly echo: EchoTracker;
  private readonly costs: CostTracker;
  private readonly speech: SpeechMonitor;
  private readonly voice: VoiceManager;
  private readonly liveBridge: LiveBridge;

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
  private shopperSpeaking = false;
  private activeDirectionTurns = 0;

  private pendingShopperWait: {
    texts: string[];
    timer: NodeJS.Timeout | null;
    turnIds: string[];
    soundAt: Array<number | undefined>;
    lastShopperTextAt: number;
    startedWaitingAt: number;
  } | null = null;

  private pendingQueue: Record<Direction, WaitingLine[]> = { shopper: [], stylist: [] };
  private held: Partial<Record<Direction, HeldLine>> = {};
  private flushingDirection: Record<Direction, boolean> = { shopper: false, stylist: false };
  private readonly activeTranslateAborts = new Set<AbortController>();
  private disposed = false;

  private get premium(): boolean {
    return this.tiers && this.liveModel === PREMIUM_MODEL;
  }
  private get pipeline(): boolean {
    return this.hasPipeline && !this.premium;
  }

  constructor(opts: SessionOptions) {
    this.store = opts.store;
    this.holdMs = opts.holdMs ?? HOLD_MS;
    this.mockMode = opts.mockMode;
    this.stt = opts.stt;
    this.tts = opts.tts;
    this.translator = opts.translator;
    this.live = opts.live;
    this.hasPipeline = opts.pipeline ?? true;
    this.tiers = opts.tiers ?? false;
    this.sharesWithGoogle = opts.sharesWithGoogle ?? false;
    this.emit = opts.emit;
    this.metricsDir = opts.metricsDir;
    this.registry = opts.registry ?? defaultCallRegistry;
    this.turnTakingCapMs = opts.turnTakingCapMs ?? DEFAULT_TURN_TAKING_CAP_MS;
    this.now = opts.now ?? (() => Date.now());
    this.promiseNothingKept = opts.promiseNothingKept ?? opts.mockMode;

    this.shopperLang = opts.store.pair.shopper.language;
    this.stylistLang = opts.store.pair.stylist.language;
    this.shopperGender = opts.store.pair.shopper.gender;
    this.stylistGender = opts.store.pair.stylist.gender;

    this.echo = new EchoTracker(this.now);
    this.costs = new CostTracker({
      registry: this.registry,
      metricsDir: this.metricsDir,
      callLimits: opts.callLimits,
    });
    this.speech = new SpeechMonitor(this.now);
    this.voice = new VoiceManager({
      tts: this.tts,
      metricsDir: this.metricsDir,
      now: this.now,
      echo: this.echo,
      isPremium: () => this.premium,
      isAlive: (gen, vGen) => !this.disposed && this.callActive && this.callGen === gen && this.voiceGen === vGen,
      getCallGen: () => this.callGen,
      getVoiceGen: () => this.voiceGen,
      getCallId: () => this.callId,
      isPaused: () => this.paused,
      counter: () => this.costs.counter(),
      emit: this.emit,
      setStatus: (status) => {
        this.status = status;
        this.emitState();
      },
      reportAccountProblem: (error, direction, serviceName) => this.reportAccountProblem(error, direction, serviceName),
    });
    this.liveBridge = new LiveBridge({
      live: this.live,
      now: this.now,
      echo: this.echo,
      voice: this.voice,
      hasPipeline: () => this.pipeline,
      isPremium: () => this.premium,
      isPaused: () => this.paused,
      isActiveGen: (gen) => !this.disposed && this.callActive && this.callGen === gen,
      getCallId: () => this.callId,
      getVoiceGen: () => this.voiceGen,
      getLiveModel: () => this.liveModel,
      getPair: () => ({ shopper: this.shopperLang, stylist: this.stylistLang }),
      getGenders: () => ({ shopper: this.shopperGender, stylist: this.stylistGender }),
      nextSeq: () => ++this.seq,
      streamCounter: (stage, service, direction) => this.costs.streamCounter(this.callId, stage, service, direction),
      emit: this.emit,
      emitTurnFinal: (ev) => this.emitTurnFinal(ev),
      emitFailure: (code, direction) => this.emitFailure(code, direction),
      setStatus: (status) => {
        this.status = status;
        this.emitState();
      },
      pushTurnMetrics: (m) => this.turnMetrics.push(m),
      pushContext: (t) => this.pushContext(t),
      fallbackToPipeline: (direction, unanswered) => {
        this.openSttStream(direction);
        const stream = direction === "shopper" ? this.shopperStream : this.stylistStream;
        for (const pcm of unanswered ?? []) stream?.sendAudio(pcm);
      },
      queuePipelineLine: (direction, text, lang, slot) => {
        void this.queueLine(direction, { text, lang, slot });
      },
      endCall: () => {
        void this.endCall();
      },
    });
  }

  public takeLiveStats(): object {
    return this.liveBridge.takeStats(this.paused, this.shopperOpen);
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

  private emitState(): void {
    this.emit({ type: "state", ...this.getState() });
  }

  private emitTurnFinal(event: Extract<ServerEvent, { type: "turn.final" }>): void {
    this.emit(event);
    void this.sayBack(event);
  }

  /**
   * The owner may not read the customer's language. So their subtitle shows what was spoken translated back,
   * which costs one more text translation. It never delays the voice, and without it the line just has less.
   */
  private async sayBack(turn: Extract<ServerEvent, { type: "turn.final" }>): Promise<void> {
    if (this.premium || !this.captions || turn.direction !== "stylist" || !turn.translatedText || turn.srcLang === turn.dstLang) return;
    if (turn.flags.some((f) => f === "failed" || f === "loop_dropped")) return;
    const gen = this.callGen;
    const abort = new AbortController();
    this.activeTranslateAborts.add(abort);
    let text = "";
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
        onCost: this.costs.counter(),
        onRequest: this.costs.requestLog(this.callId, "stylist", true),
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

  private stopForLimit(): void {
    if (this.disposed || !this.callActive || !this.costs.limitReached()) return;
    this.emit({ type: "notice", code: "call_limit", level: "error", message: "Call spending limit reached." });
    void this.endCall();
  }

  private watchCost(): void {
    const gen = this.callGen;
    const cost = this.costs.current();
    this.costs.watch((updated) => {
      if (this.disposed || !this.callActive || this.callGen !== gen || this.costs.current() !== cost) return;
      this.emit({ type: "cost", ...updated });
      // Closing a stream may itself report usage. Finish this callback before tearing down.
      if (this.costs.limitReached()) {
        queueMicrotask(() => {
          if (this.costs.current() === cost && this.callGen === gen) this.stopForLimit();
        });
      }
    });
  }

  private pushContext(turn: Turn): void {
    this.context.push(turn);
    if (this.context.length > MAX_CONTEXT_TURNS) {
      this.context.splice(0, this.context.length - MAX_CONTEXT_TURNS);
    }
  }

  private openSttStream(direction: Direction): void {
    if (this.liveBridge.open(direction, this.callGen) || !this.pipeline) return;
    const lang = direction === "shopper" ? this.shopperLang : this.stylistLang;
    // The owner may speak another language than the one set. Forced into that one, the words come out garbled
    // and the translation invents from them. Except Telugu: detected, it comes out in Latin letters labelled English.
    const languageCode = direction === "stylist" && lang !== "te" ? "auto" : sttCode(lang);
    const gen = this.callGen;
    const existing = direction === "shopper" ? this.shopperStream : this.stylistStream;
    if (existing) return;

    const stream = this.stt.openStream({
      direction,
      languageCode,
      onCost: this.costs.streamCounter(this.callId, "speech", this.stt.name ?? "sarvam-stt", direction),
      onEvent: (ev: SttEvent) => {
        if (this.callGen === gen) void this.handleSttEvent(ev);
      },
    });

    if (direction === "shopper") this.shopperStream = stream;
    else this.stylistStream = stream;
  }

  private closeSttStreams(): void {
    try { this.shopperStream?.close(); } catch { /* ignore */ }
    try { this.stylistStream?.close(); } catch { /* ignore */ }
    this.shopperStream = null;
    this.stylistStream = null;
    this.liveBridge.close();
  }

  private refuseUnavailableLanguage(): boolean {
    if (this.pipeline) return false;
    if (this.liveModel === SARVAM_MODEL) {
      this.emit({ type: "notice", level: "error", code: "no_key", message: "Sarvam has no API key.", direction: "shopper" });
      return true;
    }
    if (this.live?.supports(this.stylistLang, this.shopperLang)) return false;
    this.emit({ type: "notice", level: "error", code: "language_unavailable", message: "This language is not available.", direction: "shopper" });
    return true;
  }

  /** Fast path for already-decoded audio frames (binary WS frames or pre-measured JSON chunks). */
  public handleAudioFrame(frame: DecodedAudioFrame): void {
    if (this.disposed || !this.callActive || this.paused) return;
    if (frame.direction === "shopper" && !this.shopperOpen) return;
    if (frame.pcm.length === 0) return;

    const { pcm, sampleRate, direction, metrics } = frame;
    if (direction === "stylist" && this.stylistStream) {
      if (this.speech.checkUnworded(pcm, sampleRate, metrics.rmsInt16)) {
        this.emit({ type: "tick", kind: "alert" });
        this.emit({
          type: "notice",
          level: "warn",
          code: "not_heard",
          message: "No words came back for that speech.",
          direction: "stylist",
        });
      }
    }

    this.speech.noteSound(direction, pcm, metrics.rmsInt16);

    const liveStream = this.liveBridge.getStream(direction);
    if (liveStream) {
      liveStream.sendAudio(pcm);
      return;
    }
    const sttStream = direction === "shopper" ? this.shopperStream : this.stylistStream;
    sttStream?.sendAudio(pcm, metrics.rmsInt16);
  }

  public async handleMessage(msg: ClientMessage): Promise<void> {
    if (this.disposed) return;

    switch (msg.type) {
      case "ping": {
        this.emit({ type: "pong", ts: msg.ts, serverTs: this.now() });
        return;
      }

      case "call.start": {
        this.callGen += 1;
        this.closeSttStreams();
        this.dropLines();
        this.speech.reset();
        this.echo.reset();
        this.liveBridge.reset();

        this.callId = `call-${randomUUID()}`;
        this.parentCallId =
          typeof msg.parentCallId === "string" && msg.parentCallId.trim()
            ? msg.parentCallId.trim()
            : undefined;
        this.notices = this.registry.noticesFor(this.callId, this.parentCallId);
        this.costs.begin(this.callId, this.parentCallId);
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
        this.voice.clearCache();
        this.shopperSpeaking = false;
        this.activeDirectionTurns = 0;

        this.shopperLang = msg.pair?.shopper ?? this.store.pair.shopper.language;
        this.stylistLang = msg.pair?.stylist ?? this.store.pair.stylist.language;
        this.shopperGender = msg.shopperGender ?? this.store.pair.shopper.gender;
        this.stylistGender = msg.stylistGender ?? this.store.pair.stylist.gender;
        this.shopperName = (msg.shopperName ?? "").trim();
        this.liveModel = msg.model ?? (this.tiers ? SARVAM_MODEL : undefined);
        if (
          this.tiers &&
          this.liveModel !== SARVAM_MODEL &&
          (!this.premium || !this.live?.supports(this.stylistLang, this.shopperLang))
        ) {
          this.callActive = false;
          this.clearSensitiveMemory();
          this.emitState();
          this.emit({
            type: "notice",
            level: "error",
            code: this.premium ? "language_unavailable" : "engine_failed",
            message: "This engine or language is unavailable.",
          });
          return;
        }
        this.captions = msg.captions === true;

        // Allow 55-minute reconnect to restore up to last 3 turns context in memory.
        this.context = Array.isArray(msg.context)
          ? msg.context.slice(-MAX_CONTEXT_TURNS).map((t) => ({ role: t.role, lang: t.lang, text: t.text }))
          : [];

        if (this.costs.limitReached()) return this.stopForLimit();
        this.watchCost();
        // Open ONLY stylist STT stream initially. Shopper stream opens on call.greeting_done.
        this.openSttStream("stylist");
        this.emitState();
        this.refuseUnavailableLanguage();
        return;
      }

      case "call.greet": {
        if (this.premium) {
          this.emit({ type: "notice", level: "warn", code: "greeting_unavailable", message: "Premium has no spoken greeting." });
          return;
        }
        if (!this.callActive) {
          this.emit({ type: "notice", level: "warn", code: "call_not_active", message: "Start the call before greeting." });
          return;
        }
        if (typeof msg.shopperName === "string") this.shopperName = msg.shopperName.trim();
        if (this.refuseUnavailableLanguage()) return;
        const gen = this.callGen;
        const voiceGen = this.voiceGen;
        const greetingText = renderTemplate(
          greetingFor(this.shopperLang, {
            sharesWithGoogle: !this.tiers && this.sharesWithGoogle,
            promiseNothingKept: this.promiseNothingKept,
          }),
          { name: this.shopperName },
        );
        const greetingTurnId = `greet-${randomUUID().slice(0, 8)}`;
        this.status = "greeting";
        this.emitState();

        const voice = getVoiceForLang(this.store, this.shopperLang, this.stylistGender);
        const pace = this.store.paces.greeting;
        const ok = await this.voice.synthesizeAndEmit({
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

        if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) return;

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
        this.greetingDone = true;
        this.shopperOpen = true;
        this.echo.resetLoopGuard();
        this.status = this.paused ? "paused" : "listening";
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
          this.speech.wordsCame();
          this.dropLines();
          this.shopperSpeaking = false;
          this.liveBridge.close();
        } else {
          if (!this.liveBridge.getStream("stylist")) this.liveBridge.open("stylist", this.callGen);
          if (this.shopperOpen && !this.liveBridge.getStream("shopper")) this.liveBridge.open("shopper", this.callGen);
        }
        this.status = this.paused ? "paused" : this.greetingDone ? "listening" : "idle";
        this.emitState();
        return;
      }

      case "call.stop_voice": {
        this.dropLines();
        if (this.callActive) {
          this.status = this.paused ? "paused" : this.greetingDone ? "your_turn" : "idle";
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
        if (msg.direction === "shopper" && !this.shopperOpen) return;
        if (!msg.pcmBase64) return;
        const pcm = Buffer.from(msg.pcmBase64, "base64");
        if (pcm.length === 0) return;
        this.handleAudioFrame({
          direction: msg.direction,
          seq: msg.seq,
          sampleRate: msg.sampleRate,
          pcm,
          metrics: measurePcm16(pcm),
        });
        return;
      }

      case "demo.inject": {
        if (!this.mockMode) {
          this.emit({ type: "notice", level: "warn", code: "demo_disabled", message: "demo.inject is only enabled in MOCK_MODE=1." });
          return;
        }
        if (!this.callActive) {
          this.emit({ type: "notice", level: "warn", code: "call_not_active", message: "Start the call before injecting text." });
          return;
        }
        if (this.paused) return;
        const text = (msg.text ?? "").trim();
        if (!text) return;
        await this.handleSttEvent({
          type: msg.final === false ? "partial" : "final",
          direction: msg.direction,
          text,
        });
        return;
      }

      case "call.end": {
        await this.endCall();
        return;
      }

      case "client.debug":
      case "computer.status":
        return;
    }
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    // Persist non-PII metrics (including segment cost) if the socket closes mid-call.
    if (this.callActive && this.turnMetrics.length > 0 && !this.metricsPersistedForCall) {
      const endMs = this.now();
      const pairLabel = `${this.shopperLang}-${this.stylistLang}`;
      const callId = this.callId || `call-${randomUUID()}`;
      const startMs = this.startMs || endMs;
      const turnsSnapshot = [...this.turnMetrics];
      const metrics = summarizeCall(callId, this.store.storeId, startMs, endMs, pairLabel, turnsSnapshot, this.parentCallId);
      Object.assign(metrics, this.costs.segmentTotals());
      this.persistCallMetrics(metrics, turnsSnapshot);
    }
    this.costs.recordStreams();
    this.disposed = true;
    this.costs.unsubscribe();
    this.callGen += 1;
    this.callActive = false;
    this.dropLines();
    this.closeSttStreams();
    this.clearSensitiveMemory();
  }

  private clearSensitiveMemory(): void {
    this.context = [];
    this.shopperName = "";
    this.voice.clearCache();
    this.echo.reset();
  }

  /** Drops every line that waits, is being translated or is being spoken. */
  private dropLines(): void {
    this.stylistStream?.reset?.();
    this.shopperStream?.reset?.();
    this.voiceGen += 1;
    this.speech.clearSound();
    this.voice.abortAndResetQueues();
    for (const ctrl of this.activeTranslateAborts) ctrl.abort();
    this.activeTranslateAborts.clear();
    if (this.pendingShopperWait?.timer) clearTimeout(this.pendingShopperWait.timer);
    this.pendingShopperWait = null;
    for (const line of Object.values(this.held)) clearTimeout(line.timer);
    this.held = {};
    this.pendingQueue = { shopper: [], stylist: [] };
    this.flushingDirection = { shopper: false, stylist: false };
    this.activeDirectionTurns = 0;
  }

  private persistCallMetrics(metrics: CallMetrics, turns: TurnMetrics[]): boolean {
    if (!this.metricsDir || this.metricsPersistedForCall) return this.metricsPersistedForCall;
    try {
      appendMetricsBatch(this.metricsDir, [metrics, ...turns]);
      this.metricsPersistedForCall = true;
      return true;
    } catch {
      return false;
    }
  }

  private async endCall(): Promise<void> {
    if (!this.callActive && this.status === "ended") return;

    const endMs = this.now();
    const thankYouText = renderTemplate(CUSTOMER_LINES[this.shopperLang].thankYou, { name: this.shopperName });
    const pairLabel = `${this.shopperLang}-${this.stylistLang}`;
    const callId = this.callId || `call-${randomUUID()}`;
    const startMs = this.startMs || endMs;
    const turnsSnapshot = [...this.turnMetrics];

    const metrics = summarizeCall(callId, this.store.storeId, startMs, endMs, pairLabel, turnsSnapshot, this.parentCallId);
    Object.assign(metrics, this.costs.segmentTotals());

    const metricsSaved = this.metricsDir ? this.persistCallMetrics(metrics, turnsSnapshot) : false;
    if (this.metricsDir && !metricsSaved) {
      this.emit({ type: "notice", level: "warn", code: "metrics_write_failed", message: "Failed to persist metrics file." });
    }

    this.costs.recordStreams();
    this.costs.unsubscribe();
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
    this.emit({ type: "call.summary", thankYouText, metrics, metricsSaved });
  }

  private async handleSttEvent(ev: SttEvent): Promise<void> {
    if (ev.direction === "stylist" && (ev.type === "partial" || ev.type === "final")) this.speech.wordsCame();
    if (this.disposed || !this.callActive || this.paused) return;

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
        this.emit({ type: "notice", level: "warn", code: "stt_reconnecting", message: "Reconnecting speech stream...", direction: ev.direction });
        this.emitState();
        return;
      }

      case "error": {
        this.emit({ type: "notice", level: "error", code: "stt_error", message: ev.error ?? "Speech recognition error.", direction: ev.direction });
        return;
      }

      case "speech_start": {
        this.speech.speechStart(ev.direction);
        this.wait(ev.direction);
        if (ev.direction === "shopper") {
          this.shopperSpeaking = true;
          this.status = "shopper_speaking";
          this.emitState();
        }
        return;
      }

      case "speech_end": {
        this.speech.speechEnd(ev.direction);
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
        this.emit({ type: "transcript.partial", direction: ev.direction, text: ev.text });
        return;
      }

      case "final": {
        const text = (ev.text ?? "").trim();
        const startedAt = this.speech.beganAt(ev.direction);
        if (!text) return;
        this.reconnecting = false;
        if (ev.direction === "shopper") {
          this.shopperSpeaking = false;
          if (this.pendingShopperWait) this.pendingShopperWait.lastShopperTextAt = this.now();
        }

        const lang = (ev.language && langOfCode(ev.language)) || (ev.direction === "shopper" ? this.shopperLang : this.stylistLang);
        const held = this.held[ev.direction];
        clearTimeout(held?.timer);
        const line: HeldLine = {
          text: held ? join(held.text, text) : text,
          lang,
          pieces: (held?.pieces ?? 0) + 1,
          startedAt: held ? held.startedAt : startedAt,
          soundAt: this.speech.takeSoundAt(ev.direction) ?? held?.soundAt,
          wordsAt: this.now(),
        };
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

  private hold(direction: Direction, ms: number): void {
    const held = this.held[direction];
    if (!held) return;
    clearTimeout(held.timer);
    held.timer = setTimeout(() => void this.release(direction), ms);
  }

  private wait(direction: Direction): void {
    this.hold(direction, Math.max(this.holdMs, HOLD_SPEAKING_MS));
  }

  private async release(direction: Direction): Promise<void> {
    const held = this.held[direction];
    if (!held) return;
    clearTimeout(held.timer);
    delete this.held[direction];
    if (direction === "stylist") this.echo.noteOwnerLine(held.text);
    else this.echo.noteCustomerHeard();

    const { text, lang, startedAt, soundAt, wordsAt } = held;
    await this.queueLine(direction, { text, lang, startedAt, soundAt, wordsAt });
  }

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
    const flushing = this.flushingDirection;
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

  private emitFailure(
    code: "translation_failed" | "voice_failed",
    direction: Direction,
    reason?: TranslationResult["reason"],
    turnIds?: string[],
  ): void {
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
  private reportAccountProblem(error: unknown, direction: Direction, serviceName?: string): boolean {
    const raw = error instanceof Error ? error.message : String(error ?? "");
    const attempts = raw.split(";");
    const statuses = attempts.map((attempt) => /http[ _](401|402|403)\b/i.exec(attempt)?.[1]);
    if (!statuses.every(Boolean)) return false;
    const status = statuses.includes("402") ? "402" : "403";
    const isSarvam =
      !serviceName ||
      /sarvam|bulbul/i.test(serviceName) ||
      /sarvam/i.test(raw) ||
      this.tts.name === undefined ||
      /sarvam|bulbul/i.test(this.tts.name);
    const provider = isSarvam ? "Sarvam" : "Translation service";
    this.emit({
      type: "notice",
      level: "error",
      code: status === "402" ? "no_credit" : "bad_key",
      message: status === "402" ? `${provider} credit is used up.` : `${provider} refused the API key.`,
      direction,
    });
    return true;
  }

  private settleStatus(idleStatus: "your_turn" | "listening"): void {
    if (this.paused) {
      this.status = "paused";
      this.emitState();
      return;
    }
    if (this.activeDirectionTurns > 0) return;
    this.status = idleStatus;
    this.emitState();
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
    const speakerGender: Gender = direction === "shopper" ? this.shopperGender : this.stylistGender;
    const listenerGender: Gender = direction === "shopper" ? this.stylistGender : this.shopperGender;

    // 1. Loop guard check on both directions (SPEC 6.4).
    if (this.echo.isPipelineEcho(direction, sourceText, turnStartMs, startedAt, direction === "stylist" && srcLang === dstLang)) {
      const elapsed = this.now() - turnStartMs;
      this.turnMetrics.push({
        type: "turn",
        callId: this.callId,
        seq,
        direction,
        timings: { totalMs: elapsed },
        flagged: true,
        loopDropped: true,
        fallbackUsed: false,
      });
      this.emit({ type: "notice", level: "warn", code: "loop_dropped", message: "Possible audio loop detected and dropped.", direction });
      this.emitTurnFinal({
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
        durationMs: elapsed,
        fallbackUsed: false,
        ts: this.now(),
      });
      return;
    }

    this.activeDirectionTurns += 1;
    try {
      // 2. Emit chime IMMEDIATELY when stylist turn ends and translation starts (SPEC 7.5).
      if (direction === "stylist") {
        this.emit({ type: "chime", reason: "stylist_turn_end", turnId });
      }

      this.status = "translating";
      this.emitState();

      // 3. Translate with last 3 turns context.
      const translateAbort = new AbortController();
      this.activeTranslateAborts.add(translateAbort);
      const translateStart = this.now();
      let result: TranslationResult;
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
          onCost: this.costs.counter(),
          onRequest: this.costs.requestLog(this.callId, direction),
        });
      } catch {
        if (translateAbort.signal.aborted || this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) {
          return;
        }
        const elapsed = this.now() - turnStartMs;
        this.turnMetrics.push({
          type: "turn",
          callId: this.callId,
          seq,
          direction,
          timings: { translateMs: this.now() - translateStart, totalMs: elapsed },
          flagged: true,
          failed: true,
          fallbackUsed: false,
        });
        this.emitFailure("translation_failed", direction);
        this.emitTurnFinal({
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
        this.activeDirectionTurns = Math.max(0, this.activeDirectionTurns - 1);
        this.settleStatus("your_turn");
        this.activeDirectionTurns += 1;
        return;
      } finally {
        this.activeTranslateAborts.delete(translateAbort);
      }

      if (translateAbort.signal.aborted || this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) {
        return;
      }

      const translateMs = this.now() - translateStart;
      const flags: TurnFlag[] = [...result.flags];
      if (flags.includes("failed")) {
        const elapsed = this.now() - turnStartMs;
        this.turnMetrics.push({
          type: "turn",
          callId: this.callId,
          seq,
          direction,
          timings: { translateMs, totalMs: elapsed },
          flagged: true,
          failed: true,
          fallbackUsed: result.fallbackUsed,
        });
        this.emitFailure("translation_failed", direction, result.reason);
        this.reportAccountProblem(result.error, direction);
        this.emitTurnFinal({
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
        this.activeDirectionTurns = Math.max(0, this.activeDirectionTurns - 1);
        this.settleStatus("your_turn");
        this.activeDirectionTurns += 1;
        return;
      }

      // 4. Cross-phone echo check: the owner's own words coming back through the other phone.
      const english = !/[\u0900-\u0D7F]/.test(sourceText) && repeats(sourceText, result.translatedText);
      if (direction === "shopper" && this.echo.ownerJustSaid(result.translatedText, english, startedAt)) {
        const elapsed = this.now() - turnStartMs;
        this.turnMetrics.push({
          type: "turn",
          callId: this.callId,
          seq,
          direction,
          timings: { translateMs, totalMs: elapsed },
          flagged: true,
          loopDropped: true,
          fallbackUsed: result.fallbackUsed,
        });
        this.emitTurnFinal({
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
          durationMs: elapsed,
          fallbackUsed: result.fallbackUsed,
          ts: this.now(),
        });
        this.emit({ type: "notice", level: "warn", code: "loop_dropped", message: "Possible audio loop detected and dropped.", direction });
        this.activeDirectionTurns = Math.max(0, this.activeDirectionTurns - 1);
        this.settleStatus("your_turn");
        this.activeDirectionTurns += 1;
        return;
      }

      this.pushContext({ role: direction, lang: srcLang, text: sourceText });

      const elapsedBeforeTts = this.now() - turnStartMs;
      this.lastTurnMs = elapsedBeforeTts;

      this.emitTurnFinal({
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

      const playbackDirection: Direction = direction === "stylist" ? "shopper" : "stylist";
      this.echo.rememberLine(direction, "said", sourceText);
      this.echo.rememberLine(
        playbackDirection,
        "played",
        result.translatedText,
        Math.max(1500, result.translatedText.length * 70),
        this.now(),
        turnId,
      );

      // 5. Turn-taking (SPEC 7.6): wait while shopper is speaking, capped at 1.5s.
      if (!slot && playbackDirection === "shopper" && (this.shopperSpeaking || this.pendingShopperWait)) {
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

      const ok = await this.voice.synthesizeAndEmit({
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

      if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) return;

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
        this.emit({ type: "tick", kind: "your_turn" });
      }
      this.activeDirectionTurns = Math.max(0, this.activeDirectionTurns - 1);
      this.settleStatus(playbackDirection === "shopper" ? "your_turn" : "listening");
      this.activeDirectionTurns += 1;
    } finally {
      this.activeDirectionTurns = Math.max(0, this.activeDirectionTurns - 1);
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
    const ok = await this.voice.synthesizeAndEmit({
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

    if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) return;

    if (!ok) {
      const turn = this.turnMetrics.find((t) => `${this.callId}-t${t.seq}` === turnId);
      if (turn) turn.failed = turn.flagged = true;
      this.emitFailure("voice_failed", "shopper", undefined, wait.turnIds);
    }

    if (!this.paused) {
      this.emit({ type: "tick", kind: "your_turn" });
      this.settleStatus("your_turn");
    }
  }

  private async replayLastLine(): Promise<void> {
    if (this.paused) return;
    const gen = this.callGen;
    const voiceGen = this.voiceGen;
    return this.voice.inTurn("shopper", async () => {
      if (this.disposed || !this.callActive || this.callGen !== gen || this.voiceGen !== voiceGen) return;
      if (!this.voice.lastCustomerAudio && !this.voice.lastCustomerText) {
        this.emit({ type: "notice", level: "info", code: "nothing_to_repeat", message: "No previous line to repeat yet.", direction: "shopper" });
        return;
      }

      const turnId = this.voice.lastCustomerAudio?.turnId ?? `repeat-${randomUUID().slice(0, 6)}`;
      this.emit({ type: "chime", reason: "repeat", turnId });

      if (this.voice.lastCustomerAudio && this.voice.lastCustomerAudio.chunks.length > 0) {
        this.voice.replayAudio(this.voice.lastCustomerAudio, turnId, gen, voiceGen);
        return;
      }

      if (this.voice.lastCustomerText) {
        const voice = getVoiceForLang(this.store, this.shopperLang, this.stylistGender);
        const pace = getPaceForListener(this.store, "shopper");
        const ok = await this.voice.speak({
          turnId,
          direction: "shopper",
          lang: this.shopperLang,
          voice,
          pace,
          text: this.voice.lastCustomerText,
          isRepeat: true,
          cacheForRepeat: true,
          callGen: gen,
          voiceGen,
        });
        if (!ok && !this.disposed && this.callActive && this.callGen === gen && this.voiceGen === voiceGen) {
          this.emitFailure("voice_failed", "shopper");
        }
        if (!this.paused && this.callActive && this.callGen === gen && this.voiceGen === voiceGen) {
          this.emit({ type: "tick", kind: "your_turn" });
          this.settleStatus("your_turn");
        }
      }
    });
  }
}
