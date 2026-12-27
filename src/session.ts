// One call. What each side says goes the same way: heard, held until it is a whole line, its price made sure of,
// translated and checked, then spoken to the other side. A line stops at the first step it fails, and the owner is told.
// Privacy: words live in memory while the call lasts and are never logged.
import { randomUUID } from "node:crypto";
import { getPaceForListener, getVoiceForLang, type StoreConfig } from "./config.ts";
import { langOfCode, SARVAM_CODE, sttCode, type CustomerLang, type Lang, type OwnerLang } from "./languages.ts";
import { isOpen, join } from "./line.ts";
import { createLoopGuard } from "./loop-guard.ts";
import { appendMetricsJsonl, summarizeCall, type CallMetrics, type TurnMetrics } from "./metrics.ts";
import { lockNumbers, settle, type Doubt, type LockedNumber } from "./numbers.ts";
import type { Gender } from "./prompt.ts";
import { isSayAgain } from "./say-again.ts";
import { withTimeouts } from "./vendors/stream-timeout.ts";
import type { Direction, SttEvent, SttProvider, SttStream, TranslationResult, TranslatorService, TtsChunk, TtsProvider } from "./vendors/types.ts";

/** How long an unfinished line waits for more words, and for words already being said. */
const HOLD_MS = 900;
const HOLD_SPEAKING_MS = 6_000;
/** Pieces of one line, at most. */
const MAX_PIECES = 4;
/** A voice for the customer waits while they talk, but no longer than this after their last word. */
const WAIT_FOR_CUSTOMER_MS = 1_500;
/** The owner is told that a line takes long. */
const SLOW_MS = 3_000;
/** How long the owner has to choose a price. */
const ASK_MS = 20_000;
/** Lines of one side on their way at once. More means the translator can't keep up. */
const MAX_LINES = 8;

export type SessionStatus = "idle" | "listening" | "busy" | "ended";
export type TurnFlag = "check_number" | "fallback" | "failed" | "say_again" | "loop_dropped" | "price_unclear";

export type ServerEvent =
  | { type: "pong"; ts?: number; serverTs: number }
  | { type: "session.ready"; mockMode: boolean; storeId: string; version: string; pair: StoreConfig["pair"] }
  | { type: "state"; callId?: string; callActive: boolean; status: SessionStatus }
  | { type: "transcript.partial"; direction: Direction; text: string }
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
      numbers: LockedNumber[];
      flags: TurnFlag[];
      durationMs: number;
      ts: number;
    }
  | { type: "tts.audio"; turnId: string; direction: Direction; languageCode: string; sampleRate: number; pcmBase64: string; isFinal: boolean; isRepeat?: boolean }
  /** The owner said a price that can be read in two ways. Nothing is spoken until they choose. */
  | { type: "price.ask"; id: string; heard: string; options: number[] }
  | { type: "price.done"; id: string }
  | { type: "tick"; kind: "check_number" | "alert" }
  /** `direction` is who spoke, and with voice_failed who should have heard. */
  | { type: "notice"; level: "info" | "warn" | "error"; code: string; message: string; direction?: Direction; reason?: TranslationResult["reason"] }
  | { type: "call.summary"; metrics: CallMetrics; metricsSaved: boolean };

export type ClientMessage =
  | { type: "ping"; ts?: number }
  | {
      type: "call.start";
      parentCallId?: string;
      shopperGender?: Gender;
      stylistGender?: Gender;
      pair?: { shopper?: CustomerLang; stylist?: OwnerLang };
    }
  | { type: "call.end" }
  /** The price the owner chose, or null to say it again. */
  | { type: "price.answer"; id: string; value: number | null }
  | { type: "audio.chunk"; direction: Direction; seq: number; sampleRate: number; pcmBase64: string }
  | { type: "demo.inject"; direction: Direction; text: string; final?: boolean };

export type SessionOptions = {
  store: StoreConfig;
  mockMode: boolean;
  stt: SttProvider;
  tts: TtsProvider;
  translator: TranslatorService;
  emit: (event: ServerEvent) => void;
  metricsDir?: string;
  holdMs?: number;
  waitForCustomerMs?: number;
  slowMs?: number;
  askMs?: number;
  now?: () => number;
};

const otherSide = (d: Direction): Direction => (d === "shopper" ? "stylist" : "shopper");

/** One side of the call: what they said and is not a whole line yet. */
type Side = {
  stream: SttStream | null;
  speaking: boolean;
  lastWordAt: number;
  held: { text: string; lang: Lang; pieces: number; timer: NodeJS.Timeout | null } | null;
  /** Lines on their way to the other side. */
  lines: number;
};
const newSide = (): Side => ({ stream: null, speaking: false, lastWordAt: 0, held: null, lines: 0 });

type Line = { direction: Direction; text: string; src: Lang; dst: Lang; seq: number; turnId: string; startMs: number };
type Ask = { id: string; line: Line; doubt: Doubt; timer: NodeJS.Timeout };
type Spoken = { turnId: string; languageCode: string; chunks: TtsChunk[] };

export class CallSession {
  private readonly o: SessionOptions;
  private readonly now: () => number;
  private readonly echo = createLoopGuard();

  private callId = "";
  private parentCallId?: string;
  private startMs = 0;
  private active = false;
  private disposed = false;
  private status: SessionStatus = "idle";
  /** Ends everything that belongs to a call: checked after every wait. */
  private over = new AbortController();

  private langs: { shopper: CustomerLang; stylist: OwnerLang };
  private genders: Record<Direction, Gender>;
  private sides: Record<Direction, Side> = { shopper: newSide(), stylist: newSide() };
  /** Settles when the last voice for that listener has been sent. */
  private voices: Record<Direction, Promise<void>> = { shopper: Promise.resolve(), stylist: Promise.resolve() };
  private ask: Ask | null = null;
  private lastForCustomer: Spoken | null = null;
  private seq = 0;
  private metrics: TurnMetrics[] = [];
  private saved = false;

  constructor(opts: SessionOptions) {
    this.o = opts;
    this.now = opts.now ?? (() => Date.now());
    const { shopper, stylist } = opts.store.pair;
    this.langs = { shopper: shopper.language, stylist: stylist.language };
    this.genders = { shopper: shopper.gender, stylist: stylist.gender };
  }

  public getState() {
    return { callId: this.callId || undefined, callActive: this.active, status: this.status };
  }

  public async handleMessage(msg: ClientMessage): Promise<void> {
    if (this.disposed) return;
    switch (msg.type) {
      case "ping":
        this.o.emit({ type: "pong", ts: msg.ts, serverTs: this.now() });
        return;
      case "call.start":
        return this.startCall(msg);
      case "call.end":
        return this.endCall();
      case "price.answer":
        return this.answer(msg.id, msg.value);
      case "audio.chunk": {
        if (!this.active || !msg.pcmBase64) return;
        const pcm = Buffer.from(msg.pcmBase64, "base64");
        if (pcm.length) this.sides[msg.direction].stream?.sendAudio(pcm);
        return;
      }
      case "demo.inject": {
        if (!this.o.mockMode) return this.notice("warn", "demo_disabled", "demo.inject is only enabled in MOCK_MODE=1.");
        if (!this.active) return this.notice("warn", "call_not_active", "Start the call before injecting text.");
        this.onSpeech({ type: msg.final === false ? "partial" : "final", direction: msg.direction, text: msg.text.trim() });
        return;
      }
    }
  }

  /* ---------- the call ---------- */

  private startCall(msg: Extract<ClientMessage, { type: "call.start" }>): void {
    if (this.active && this.metrics.length) this.saveMetrics();
    this.stopEverything();
    this.over = new AbortController();
    this.callId = `call-${randomUUID().slice(0, 8)}`;
    this.parentCallId = msg.parentCallId?.trim() || undefined;
    this.startMs = this.now();
    this.active = true;
    this.saved = false;
    this.seq = 0;
    this.metrics = [];
    const { shopper, stylist } = this.o.store.pair;
    this.langs = { shopper: msg.pair?.shopper ?? shopper.language, stylist: msg.pair?.stylist ?? stylist.language };
    this.genders = { shopper: msg.shopperGender ?? shopper.gender, stylist: msg.stylistGender ?? stylist.gender };
    this.listen("stylist");
    this.listen("shopper");
    this.showStatus(true);
  }

  private listen(direction: Direction): void {
    const { signal } = this.over;
    // The owner may speak another language than the one set. Forced into that one, the words come out garbled
    // and the translation invents from them. The customer's language is the one picked for the call.
    const languageCode = direction === "stylist" ? "auto" : sttCode(this.langs.shopper);
    this.sides[direction].stream = this.o.stt.openStream({
      direction,
      languageCode,
      onEvent: (ev) => { if (!signal.aborted) this.onSpeech(ev); },
    });
  }

  private endCall(): void {
    if (!this.active) return;
    const metrics = this.summary();
    const metricsSaved = this.saveMetrics(metrics);
    if (this.o.metricsDir && !metricsSaved) this.notice("warn", "metrics_write_failed", "Failed to persist metrics file.");
    this.stopEverything();
    this.active = false;
    this.status = "ended";
    this.o.emit({ type: "state", ...this.getState() });
    this.o.emit({ type: "call.summary", metrics, metricsSaved });
  }

  /** The connection is gone, perhaps in the middle of a call. */
  public async dispose(): Promise<void> {
    if (this.disposed) return;
    if (this.active && this.metrics.length) this.saveMetrics();
    this.disposed = true;
    this.active = false;
    this.stopEverything();
  }

  /** Stops every line, voice and stream, and forgets what was said. */
  private stopEverything(): void {
    this.over.abort();
    for (const side of Object.values(this.sides)) {
      if (side.held?.timer) clearTimeout(side.held.timer);
      side.stream?.close();
    }
    this.sides = { shopper: newSide(), stylist: newSide() };
    this.voices = { shopper: Promise.resolve(), stylist: Promise.resolve() };
    if (this.ask) clearTimeout(this.ask.timer);
    this.ask = null;
    this.lastForCustomer = null;
    this.echo.reset();
  }

  private summary(): CallMetrics {
    return summarizeCall(this.callId, this.o.store.storeId, this.startMs, this.now(), `${this.langs.shopper}-${this.langs.stylist}`, this.metrics, this.parentCallId);
  }

  private saveMetrics(metrics = this.summary()): boolean {
    if (!this.o.metricsDir || this.saved) return this.saved;
    try {
      for (const record of [metrics, ...this.metrics]) appendMetricsJsonl(this.o.metricsDir, record);
      this.saved = true;
    } catch {
      // The call matters more than its numbers.
    }
    return this.saved;
  }

  private showStatus(force = false): void {
    if (!this.active) return;
    const busy = Object.values(this.sides).some((s) => s.speaking || s.held || s.lines > 0) || !!this.ask;
    const status = busy ? "busy" : "listening";
    if (status === this.status && !force) return;
    this.status = status;
    this.o.emit({ type: "state", ...this.getState() });
  }

  private notice(level: "info" | "warn" | "error", code: string, message: string, direction?: Direction, reason?: TranslationResult["reason"]): void {
    this.o.emit({ type: "notice", level, code, message, ...(direction && { direction }), ...(reason && { reason }) });
  }

  /* ---------- hearing ---------- */

  private onSpeech(ev: SttEvent): void {
    if (this.disposed || !this.active) return;
    const { direction } = ev;
    const side = this.sides[direction];
    switch (ev.type) {
      case "reconnecting":
        this.notice("warn", "stt_reconnecting", "Reconnecting speech stream...", direction);
        return;
      case "error":
        this.notice("error", "stt_error", ev.error ?? "Speech recognition error.", direction);
        return;
      case "speech_start":
      case "partial":
        side.speaking = true;
        side.lastWordAt = this.now();
        if (side.held) this.hold(direction, HOLD_SPEAKING_MS); // more is coming
        if (ev.type === "partial" && ev.text) this.o.emit({ type: "transcript.partial", direction, text: ev.text });
        break;
      case "speech_end":
        side.speaking = false;
        break;
      case "final":
        side.speaking = false;
        side.lastWordAt = this.now();
        if (ev.text?.trim()) this.piece(direction, ev.text.trim(), (ev.language && langOfCode(ev.language)) || this.langs[direction]);
        break;
    }
    this.showStatus();
  }

  private piece(direction: Direction, text: string, lang: Lang): void {
    const side = this.sides[direction];
    const { held } = side;
    if (held?.timer) clearTimeout(held.timer);
    const whole = held ? join(held.text, text, lang) : text;
    const pieces = (held?.pieces ?? 0) + 1;
    side.held = { text: whole, lang, pieces, timer: null };
    if (pieces < MAX_PIECES && isOpen(whole, lang)) this.hold(direction, this.o.holdMs ?? HOLD_MS);
    else this.release(direction);
  }

  private hold(direction: Direction, ms: number): void {
    const { held } = this.sides[direction];
    if (!held) return;
    if (held.timer) clearTimeout(held.timer);
    held.timer = setTimeout(() => {
      this.release(direction);
      this.showStatus();
    }, ms);
  }

  private release(direction: Direction): void {
    const side = this.sides[direction];
    const { held } = side;
    if (!held) return;
    if (held.timer) clearTimeout(held.timer);
    side.held = null;
    const seq = ++this.seq;
    void this.takeLine({
      direction,
      text: held.text,
      src: held.lang,
      dst: this.langs[otherSide(direction)],
      seq,
      turnId: `${this.callId}-t${seq}`,
      startMs: this.now(),
    });
  }

  /* ---------- one line ---------- */

  private async takeLine(line: Line): Promise<void> {
    if (this.echo.isEcho(line.direction, line.text, line.startMs)) {
      this.finish(line, ["loop_dropped"]);
      return this.notice("warn", "loop_dropped", "Possible audio loop detected and dropped.", line.direction);
    }
    if (line.direction === "shopper" && isSayAgain(line.text).matched) return this.sayAgain(line);

    const { doubts, numbers } = lockNumbers(line.text, line.src);
    if (doubts?.length) return this.askPrice(line, doubts);
    // The owner said it again, clearly: the question is answered.
    if (line.direction === "stylist" && this.ask && numbers.some((n) => n.value >= 10)) this.closeAsk();
    await this.pass(line);
  }

  /** A price that can be read in two ways is never spoken as it stands. */
  private askPrice(line: Line, doubts: Doubt[]): void {
    this.tick("check_number");
    const [doubt] = doubts;
    if (line.direction === "stylist" && doubts.length === 1 && doubt.options.length) {
      this.closeAsk();
      const id = line.turnId;
      const timer = setTimeout(() => this.answer(id, null), this.o.askMs ?? ASK_MS);
      this.ask = { id, line, doubt, timer };
      this.o.emit({ type: "price.ask", id, heard: line.text, options: doubt.options });
      return this.showStatus();
    }
    this.finish(line, ["price_unclear"]);
    this.notice("warn", "price_unclear", "The price was not clear, so nothing was said.", line.direction);
  }

  private async answer(id: string, value: number | null): Promise<void> {
    const { ask } = this;
    if (!ask || ask.id !== id) return;
    this.closeAsk();
    if (value === null || !ask.doubt.options.includes(value)) {
      this.finish(ask.line, ["price_unclear"]);
      return this.notice("warn", "price_unclear", "The price was not clear, so nothing was said.", "stylist");
    }
    await this.pass({ ...ask.line, text: settle(ask.line.text, ask.doubt, value), startMs: this.now() });
  }

  private closeAsk(): void {
    if (!this.ask) return;
    clearTimeout(this.ask.timer);
    const { id } = this.ask;
    this.ask = null;
    this.o.emit({ type: "price.done", id });
    this.showStatus();
  }

  /** Translates a line and speaks it. The next line is translated meanwhile, and spoken after this one. */
  private async pass(line: Line): Promise<void> {
    const { signal } = this.over;
    const side = this.sides[line.direction];
    const listener = otherSide(line.direction);
    if (side.lines >= MAX_LINES) return this.lost(line, "translation_failed", { reason: "slow" });

    side.lines++;
    const before = this.voices[listener];
    let done!: () => void;
    this.voices[listener] = new Promise((resolve) => { done = resolve; });
    const slow = setTimeout(() => this.notice("info", "slow", "This line is taking long.", line.direction), this.o.slowMs ?? SLOW_MS);
    this.showStatus();
    try {
      const result = await this.o.translator.translate({
        direction: line.direction,
        src: line.src,
        dst: line.dst,
        speakerGender: this.genders[line.direction],
        listenerGender: this.genders[listener],
        text: line.text,
        context: [],
        signal,
      });
      if (signal.aborted) return;
      const translateMs = this.now() - line.startMs;
      if (result.flags.includes("failed")) return this.lost(line, "translation_failed", { ...result, translateMs });
      if (result.flags.includes("check_number")) {
        this.tick("check_number");
        this.notice("warn", "check_number", "Check number on this turn.", line.direction);
      }
      this.finish(line, result.flags, result);

      await before;
      if (listener === "shopper") await this.customerPause(signal);
      if (signal.aborted) return;
      const spoken = await this.speak(line, listener, result.translatedText, () => clearTimeout(slow));
      if (signal.aborted) return;
      this.measure(line, result.flags, { translateMs, ttsFirstAudioMs: spoken?.firstMs }, !spoken, result.fallbackUsed);
      if (!spoken) this.failed("voice_failed", listener);
    } catch {
      if (!signal.aborted) this.lost(line, "translation_failed");
    } finally {
      clearTimeout(slow);
      side.lines--;
      void before.then(done); // the voice before this one may still be speaking
      this.showStatus();
    }
  }

  /** A line that is not spoken: shown as such, counted, and the owner is told what to do. */
  private lost(line: Line, code: "translation_failed", why: Partial<TranslationResult> & { translateMs?: number } = {}): void {
    this.finish(line, ["failed"]);
    this.measure(line, ["failed"], { translateMs: why.translateMs }, true, why.fallbackUsed ?? false);
    this.failed(code, line.direction, why.reason);
    this.reportAccountProblem(why.error, line.direction);
  }

  private failed(code: "translation_failed" | "voice_failed", direction: Direction, reason?: TranslationResult["reason"]): void {
    this.tick("alert");
    this.notice("error", code, code === "voice_failed" ? "The voice failed." : "Please say that again.", direction, reason);
  }

  private tick(kind: "check_number" | "alert"): void {
    this.o.emit({ type: "tick", kind });
  }

  private finish(line: Line, flags: TurnFlag[], result?: TranslationResult): void {
    const { direction, seq, turnId, src, dst, text } = line;
    if (flags[0] === "loop_dropped" || flags[0] === "say_again" || flags[0] === "price_unclear") this.measure(line, flags, {}, false, false);
    this.o.emit({
      type: "turn.final",
      turnId,
      seq,
      direction,
      srcLang: src,
      dstLang: dst,
      sourceText: text,
      translatedText: result?.translatedText ?? "",
      displayText: result?.displayText ?? "",
      numbers: result?.numbers ?? [],
      flags,
      durationMs: this.now() - line.startMs,
      ts: this.now(),
    });
  }

  private measure(line: Line, flags: TurnFlag[], timings: { translateMs?: number; ttsFirstAudioMs?: number }, failed: boolean, fallbackUsed: boolean): void {
    this.metrics.push({
      type: "turn",
      callId: this.callId,
      seq: line.seq,
      direction: line.direction,
      timings: { ...timings, totalMs: this.now() - line.startMs },
      flagged: failed || flags.some((f) => f !== "fallback" && f !== "say_again"),
      numberFlag: flags.includes("check_number") || flags.includes("price_unclear"),
      failed,
      loopDropped: flags.includes("loop_dropped"),
      fallbackUsed,
    });
  }

  /** No credit or a refused key fails every line until the owner acts, so say which it is. */
  private reportAccountProblem(error: unknown, direction: Direction): void {
    // A translation's error lists each attempt. One that failed for another reason shows the key and credit work.
    const attempts = (error instanceof Error ? error.message : String(error ?? "")).split(";");
    const statuses = attempts.map((attempt) => /http[ _](402|403)\b/i.exec(attempt)?.[1]);
    if (!statuses.every(Boolean)) return;
    if (statuses.includes("402")) this.notice("error", "no_credit", "Sarvam credit is used up.", direction);
    else this.notice("error", "bad_key", "Sarvam refused the API key.", direction);
  }

  /* ---------- speaking ---------- */

  /** Waits for a gap in what the customer says. */
  private async customerPause(signal: AbortSignal): Promise<void> {
    const limit = this.o.waitForCustomerMs ?? WAIT_FOR_CUSTOMER_MS;
    const { shopper } = this.sides;
    while (!signal.aborted && shopper.speaking && this.now() - shopper.lastWordAt < limit) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }

  /** Speaks to one side. A voice that fails before its first sound is asked for once more. */
  private async speak(line: Line, to: Direction, text: string, onSound: () => void): Promise<{ firstMs: number } | null> {
    const { signal } = this.over;
    const lang = this.langs[to];
    const startMs = this.now();
    const spoken: Spoken = { turnId: line.turnId, languageCode: SARVAM_CODE[lang], chunks: [] };
    // Recorded with a guess at its length, so that its echo is known while it plays.
    this.echo.recordPlayed(to, text, startMs, Math.max(1500, text.length * 70));
    let firstMs: number | undefined;
    let problem: unknown;
    for (let tries = 0; tries < 2 && firstMs === undefined && !signal.aborted; tries++) {
      const stop = new AbortController();
      const abort = () => stop.abort();
      signal.addEventListener("abort", abort, { once: true });
      try {
        const voice = getVoiceForLang(this.o.store, lang, this.genders[otherSide(to)]);
        const pace = getPaceForListener(this.o.store, to);
        for await (const chunk of withTimeouts(() => this.o.tts.synthesize({ text, languageCode: spoken.languageCode, voice, pace, signal: stop.signal }), stop)) {
          if (signal.aborted) return null;
          if (firstMs === undefined && chunk.pcm16.length) {
            firstMs = this.now() - startMs;
            onSound();
          }
          spoken.chunks.push({ ...chunk, pcm16: Buffer.from(chunk.pcm16) });
          this.play(spoken, chunk, to);
        }
        problem = undefined;
      } catch (error) {
        problem = error;
        if (/http[ _]40[23]\b/i.test(String(error))) break;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
    if (signal.aborted) return null;
    if (problem) this.reportAccountProblem(problem, to);
    if (problem || firstMs === undefined) return null;
    const samples = spoken.chunks.reduce((sum, c) => sum + c.pcm16.length / 2, 0);
    this.echo.recordPlayed(to, text, this.now(), Math.round((samples / spoken.chunks[0].sampleRate) * 1000));
    if (to === "shopper") this.lastForCustomer = spoken;
    return { firstMs };
  }

  private play({ turnId, languageCode }: Spoken, chunk: TtsChunk, to: Direction, isRepeat = false): void {
    this.o.emit({
      type: "tts.audio",
      turnId,
      direction: to,
      languageCode,
      sampleRate: chunk.sampleRate,
      pcmBase64: chunk.pcm16.toString("base64"),
      isFinal: chunk.isFinal,
      ...(isRepeat && { isRepeat }),
    });
  }

  /** The customer asked to hear it again: the same voice, not a new translation. The owner sees that they asked. */
  private async sayAgain(line: Line): Promise<void> {
    const { signal } = this.over;
    this.finish(line, ["say_again"]);
    this.notice("info", "say_again", "They asked to hear it again.", "shopper");
    await this.voices.shopper;
    const last = this.lastForCustomer;
    if (signal.aborted || !last) return;
    for (const chunk of last.chunks) this.play({ ...last, turnId: line.turnId }, chunk, "shopper", true);
  }
}
