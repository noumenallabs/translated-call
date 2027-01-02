// Manages speech-to-speech live streams (Gemini Live), their stats, turn buffering, and failover to the STT pipeline.
import { SARVAM_CODE, type CustomerLang, type Lang, type OwnerLang } from "../languages.ts";
import type { TurnMetrics } from "../metrics.ts";
import type { Cost } from "../prices.ts";
import type { Gender, Turn } from "../prompt.ts";
import { SARVAM_MODEL, type ServerEvent, type SessionStatus, type TurnFlag } from "../protocol.ts";
import type { LiveEvent, LiveStream, LiveTranslator } from "../vendors/gemini-live.ts";
import type { Direction } from "../vendors/types.ts";
import type { EchoTracker } from "./echo.ts";
import type { VoiceManager, VoiceSlot } from "./voice-queue.ts";

type LiveLine = {
  turnId: string;
  seq: number;
  startedMs: number;
  voiceGen: number;
  chunks: Array<{ pcm16: Buffer; sampleRate: number; isFinal: boolean }>;
  play: (chunk: { pcm16: Buffer; sampleRate: number; isFinal: boolean }) => void;
  turn: Promise<void>;
  done: () => void;
};

export type LiveBridgeHost = {
  live?: LiveTranslator;
  now: () => number;
  echo: EchoTracker;
  voice: VoiceManager;
  hasPipeline: () => boolean;
  isPremium: () => boolean;
  isPaused: () => boolean;
  isActiveGen: (gen: number) => boolean;
  getCallId: () => string;
  getVoiceGen: () => number;
  getLiveModel: () => string | undefined;
  getPair: () => { shopper: CustomerLang; stylist: OwnerLang };
  getGenders: () => { shopper: Gender; stylist: Gender };
  nextSeq: () => number;
  streamCounter: (stage: "live", service: string, direction: Direction) => (cost: Cost) => void;
  emit: (event: ServerEvent) => void;
  emitTurnFinal: (event: Extract<ServerEvent, { type: "turn.final" }>) => void;
  emitFailure: (code: "translation_failed" | "voice_failed", direction: Direction) => void;
  setStatus: (status: SessionStatus) => void;
  pushTurnMetrics: (m: TurnMetrics) => void;
  pushContext: (t: Turn) => void;
  fallbackToPipeline: (direction: Direction, unanswered?: Buffer[]) => void;
  queuePipelineLine: (direction: Direction, text: string, lang: Lang, slot?: VoiceSlot) => void;
  endCall: () => void;
};

export class LiveBridge {
  private readonly host: LiveBridgeHost;
  private streams: Partial<Record<Direction, LiveStream>> = {};
  private lines: Partial<Record<Direction, LiveLine>> = {};
  private failed = new Set<Direction>();
  private stats = this.emptyStats();

  constructor(host: LiveBridgeHost) {
    this.host = host;
  }

  private emptyStats() {
    return {
      opened: { shopper: 0, stylist: 0 },
      audio: { shopper: 0, stylist: 0 },
      turnEnd: { shopper: 0, stylist: 0 },
      emptyEnd: { shopper: 0, stylist: 0 },
      failed: { shopper: 0, stylist: 0 },
      ignored: { shopper: 0, stylist: 0 },
    };
  }

  public reset(): void {
    this.close();
    this.failed.clear();
  }

  public getStream(direction: Direction): LiveStream | undefined {
    return this.streams[direction];
  }

  public takeStats(paused: boolean, shopperOpen: boolean): object {
    const out = { ...this.stats, streams: Object.keys(this.streams), paused, shopperOpen };
    this.stats = this.emptyStats();
    return out;
  }

  public close(): void {
    this.streams.shopper?.close();
    this.streams.stylist?.close();
    this.streams = {};
    for (const line of Object.values(this.lines)) line.done();
    this.lines = {};
  }

  public open(direction: Direction, callGen: number): boolean {
    const live = this.host.live;
    const liveModel = this.host.getLiveModel();
    if (!live || liveModel === SARVAM_MODEL || this.failed.has(direction)) return false;
    const pair = this.host.getPair();
    const src: Lang = direction === "shopper" ? pair.shopper : pair.stylist;
    const dst: Lang = direction === "shopper" ? pair.stylist : pair.shopper;
    if (!live.supports(src, dst)) return false;
    if (this.streams[direction]) return true;
    this.stats.opened[direction]++;

    const genders = this.host.getGenders();
    this.streams[direction] = live.open({
      source: src,
      target: dst,
      speaker: direction,
      speakerGender: direction === "shopper" ? genders.shopper : genders.stylist,
      model: liveModel,
      onCost: this.host.streamCounter("live", liveModel ?? "gemini", direction),
      onEvent: (ev) => this.handleEvent(direction, ev, callGen),
    });
    return true;
  }

  private handleEvent(direction: Direction, ev: LiveEvent, gen: number): void {
    if (!this.host.isActiveGen(gen)) {
      this.stats.ignored[direction]++;
      return;
    }
    if (ev.type === "failed") this.stats.failed[direction]++;
    else if (ev.type === "audio") this.stats.audio[direction]++;
    else if (ev.type === "turn_end") {
      this.stats.turnEnd[direction]++;
      if (!this.lines[direction]) this.stats.emptyEnd[direction]++;
    }

    if (ev.type === "unanswered") {
      if (direction === "stylist") {
        this.host.emit({ type: "tick", kind: "alert" });
        this.host.emit({
          type: "notice",
          level: "warn",
          code: "not_heard",
          message: "No answer came for that speech.",
          direction,
        });
      } else this.host.emitFailure("translation_failed", direction);
      return;
    }

    if (ev.type === "failed") {
      this.streams[direction]?.close();
      delete this.streams[direction];
      this.lines[direction]?.done();
      delete this.lines[direction];
      this.failed.add(direction);
      if (!this.host.hasPipeline()) {
        this.host.emit({
          type: "notice",
          level: "error",
          code: "engine_failed",
          message: "Gemini is unavailable.",
          direction,
        });
        if (this.host.isPremium()) this.host.endCall();
        return;
      }
      this.host.emit({
        type: "notice",
        level: "warn",
        code: "live_unavailable",
        message: "Gemini is unavailable. Using the other translator.",
        direction,
      });
      this.host.fallbackToPipeline(direction, ev.unanswered);
      return;
    }

    if (this.host.isPaused()) return;
    const listener: Direction = direction === "stylist" ? "shopper" : "stylist";
    const pair = this.host.getPair();
    const srcLang: Lang = direction === "shopper" ? pair.shopper : pair.stylist;
    const dstLang: Lang = direction === "shopper" ? pair.stylist : pair.shopper;
    let line = this.lines[direction];

    if (ev.type === "retract") {
      if (!line) return;
      delete this.lines[direction];
      line.done();
      this.host.setStatus("listening");
      return;
    }

    if (ev.type === "audio") {
      if (!line) {
        const seq = this.host.nextSeq();
        const turnId = `${this.host.getCallId()}-t${seq}`;
        const voiceGen = this.host.getVoiceGen();
        line = {
          turnId,
          seq,
          startedMs: this.host.now(),
          voiceGen,
          chunks: [],
          ...this.host.voice.queueLiveVoice(turnId, listener, dstLang, voiceGen, gen),
        };
        this.lines[direction] = line;
        this.host.setStatus(listener === "shopper" ? "speaking_to_shopper" : "speaking_to_stylist");
      }
      // Stop Voice silences the rest of the line that was playing.
      if (line.voiceGen !== this.host.getVoiceGen()) return;
      line.chunks.push({ pcm16: ev.pcm16, sampleRate: ev.sampleRate, isFinal: false });
      return;
    }

    delete this.lines[direction];
    const { sourceText, translatedText } = ev;
    if (!line) {
      // Heard, and nothing said for it. Sarvam says it, or passes it on when it is in the listener's language already.
      if (translatedText || !/\p{L}|\p{N}/u.test(sourceText)) return;
      if (this.host.hasPipeline()) this.host.queuePipelineLine(direction, sourceText.trim(), srcLang);
      return;
    }
    const stopped = line.voiceGen !== this.host.getVoiceGen();
    const sampleRate = line.chunks[0]?.sampleRate ?? 24000;
    if (this.host.echo.isLiveEcho(direction, sourceText, line.startedMs)) {
      // Close whatever of it was queued, and say nothing more.
      if (!stopped) line.play({ pcm16: Buffer.alloc(Math.round(sampleRate / 100) * 2), sampleRate, isFinal: true });
      line.done();
      const elapsed = this.host.now() - line.startedMs;
      this.host.pushTurnMetrics({
        type: "turn",
        callId: this.host.getCallId(),
        seq: line.seq,
        direction,
        timings: { totalMs: elapsed },
        flagged: true,
        loopDropped: true,
        fallbackUsed: false,
      });
      this.host.emitTurnFinal({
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
        durationMs: elapsed,
        fallbackUsed: false,
        ts: this.host.now(),
      });
      this.host.setStatus("listening");
      return;
    }
    const failed = !translatedText;
    // The words heard are known, so Sarvam translates those. Nobody has to say them again.
    if (failed && this.host.hasPipeline() && /\p{L}|\p{N}/u.test(sourceText)) {
      if (stopped) line.done();
      else this.host.queuePipelineLine(direction, sourceText.trim(), srcLang, line);
      return;
    }
    const voiceMs = (line.chunks.reduce((sum, c) => sum + c.pcm16.length / 2, 0) / sampleRate) * 1000;
    this.host.echo.rememberLine(direction, "said", sourceText);
    this.host.echo.rememberLine(listener, "played", translatedText, voiceMs, this.host.now(), line.turnId);
    // With no Sarvam and no words for what was said, the customer hears nothing of it.
    const blocked = listener === "shopper" && failed;
    const flags: TurnFlag[] = blocked ? ["failed"] : [];
    if (!stopped) {
      if (!blocked) line.chunks.forEach(line.play);
      const silence = Buffer.alloc(Math.round(sampleRate / 100) * 2);
      const closing = { pcm16: silence, sampleRate, isFinal: true };
      line.chunks.push(closing);
      line.play(closing);
    }
    line.done();
    if (blocked) this.host.emitFailure("translation_failed", direction);

    const elapsed = this.host.now() - line.startedMs;
    this.host.pushTurnMetrics({
      type: "turn",
      callId: this.host.getCallId(),
      seq: line.seq,
      direction,
      timings: { totalMs: elapsed },
      flagged: blocked,
      failed: blocked,
      fallbackUsed: false,
    });
    this.host.emitTurnFinal({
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
      ts: this.host.now(),
    });

    if (stopped || blocked) {
      this.host.setStatus("listening");
      return;
    }
    if (sourceText) this.host.pushContext({ role: direction, lang: srcLang, text: sourceText });

    const samples = line.chunks.reduce((sum, c) => sum + c.pcm16.length / 2, 0);
    this.host.echo.recordPlayed(listener, translatedText, this.host.now(), Math.round((samples / sampleRate) * 1000));
    if (listener === "shopper") {
      this.host.voice.lastCustomerText = translatedText || null;
      this.host.voice.lastCustomerAudio = {
        turnId: line.turnId,
        text: translatedText,
        languageCode: SARVAM_CODE[dstLang],
        chunks: line.chunks,
      };
      this.host.emit({ type: "tick", kind: "your_turn" });
      this.host.setStatus("your_turn");
    } else {
      this.host.setStatus("listening");
    }
  }
}
