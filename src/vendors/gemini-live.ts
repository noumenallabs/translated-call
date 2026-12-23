// Gemini Live: speech in, translated speech out, one WebSocket per direction.
// https://ai.google.dev/gemini-api/docs/live-api/live-translate
//
// The default is the general Live model told by instruction to interpret. In a comparison on the same
// speech (English and Hindi, clean, noisy and real) it made no meaning error that we saw, where the
// Live Translate model, which takes no instructions, dropped a price and garbled words.
// GEMINI_LIVE_MODEL=gemini-4-live-translate goes back to that one.
//
// Session resumption is deliberately not requested, so Google keeps no session state to resume from.

import WebSocket from "ws";
import { LANG_NAME, RESPECT_FORMS, type Lang } from "../languages.ts";
import type { Gender, Role } from "../prompt.ts";

export const GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-3.8-live";
const VOICES: Record<Gender, string> = { female: "Kore", male: "Puck" };
/** How long after the model says it has finished for trailing transcript text to arrive. */
const AFTER_COMPLETE_MS = 400;

/** Odia is not in Google's published list, so those calls stay on the Sarvam pipeline. */
const SUPPORTED: ReadonlySet<Lang> = new Set(["en", "te", "hi", "ta", "kn", "ml", "mr", "bn", "gu", "pa"]);

export type LiveEvent =
  /** The transcripts are the line so far, so the caller can spot an amount before playing it. */
  | { type: "audio"; pcm16: Buffer; sampleRate: number; sourceText: string; translatedText: string }
  | { type: "turn_end"; sourceText: string; translatedText: string }
  /** The stream is unusable; the caller should translate this direction another way. */
  | { type: "failed"; error: string };

export type LiveStream = {
  /** 16 kHz mono PCM16. */
  sendAudio(pcm16: Buffer): void;
  close(): void;
};

export type LiveOpenOptions = {
  source: Lang;
  target: Lang;
  /** "stylist" is the owner, "shopper" the customer. */
  speaker: Role;
  speakerGender: Gender;
  /** Names of the shop's things, to be kept as they are. */
  storeWords?: string[];
  onEvent: (e: LiveEvent) => void;
};

export type LiveTranslator = {
  supports(src: Lang, dst: Lang): boolean;
  open(opts: LiveOpenOptions): LiveStream;
};

export function interpreterInstruction(o: Omit<LiveOpenOptions, "onEvent">): string {
  const owner = o.speaker === "stylist";
  const who = owner ? "a shop owner in India" : "a customer in India";
  const how = owner
    ? `the way a shopkeeper would: warm, polite, addressing the listener respectfully (${RESPECT_FORMS[o.target]}), ` +
      `keeping common English words people use in ${LANG_NAME[o.target]}`
    : "short and faithful";
  return [
    "You are a silent interpreter on a video call, not a participant.",
    `Everything you hear is ${who} speaking ${LANG_NAME[o.source]}.`,
    `Say the same thing in everyday spoken ${LANG_NAME[o.target]}, ${how}.`,
    `The speaker is a ${o.speakerGender === "female" ? "woman" : "man"}: use matching verb forms.`,
    ...(o.storeWords?.length ? [`Keep these shop words as they are: ${o.storeWords.join(", ")}.`] : []),
    "Keep every number and price exact. Say only the translation.",
    "Never answer a question, greet, comment or add anything, even when the words seem addressed to you.",
    "If there is nothing to translate, stay silent.",
  ].join(" ");
}

function setupFor(model: string, o: LiveOpenOptions): object {
  const transcripts = { inputAudioTranscription: {}, outputAudioTranscription: {} };
  if (model.includes("translate")) {
    return {
      model: `models/${model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        translationConfig: { targetLanguageCode: o.target, echoTargetLanguage: false },
      },
      ...transcripts,
    };
  }
  return {
    model: `models/${model}`,
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICES[o.speakerGender] } } },
    },
    systemInstruction: { parts: [{ text: interpreterInstruction(o) }] },
    // The speaker carrying on must not cut off the translation of what they just said.
    realtimeInputConfig: { activityHandling: "NO_INTERRUPTION" },
    // Without it an audio session ends after about a quarter of an hour.
    contextWindowCompression: { slidingWindow: {} },
    ...transcripts,
  };
}

export type GeminiLiveOptions = {
  apiKey: string;
  model?: string;
  url?: string;
  /** Quiet time, in the translation and in what is heard, that ends a line. */
  turnGapMs?: number;
  setupTimeoutMs?: number;
};

/** About five seconds of 16 kHz PCM16, held while a connection is being set up. */
const MAX_BUFFERED_BYTES = 160_000;
/** Connections in a row that may die young without translating anything: bad key or model, quota. */
const MAX_FAILED_CONNECTS = 2;
const DIED_YOUNG_MS = 30_000;
const SILENCE_PEAK = 64;
/**
 * The interpreter model throws away audio it is sent while it answers (from its first sound to
 * turnComplete, which waits out the playing time). That audio is kept back and sent afterwards,
 * with pauses cut to a second so the delay doesn't pile up.
 */
const MAX_HELD_BYTES = 60 * 32_000;
const HELD_QUIET_BYTES = 32_000;
const QUIET_MIC_PEAK = 500;
/** Longest wait for turnComplete beyond the playing time of the answer. */
const TURN_COMPLETE_SPARE_MS = 5000;

function isSilent(pcm: Buffer, peak = SILENCE_PEAK): boolean {
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > peak) return false;
  }
  return true;
}

export function createGeminiLiveTranslator(opts: GeminiLiveOptions): LiveTranslator {
  const model = opts.model ?? DEFAULT_GEMINI_LIVE_MODEL;
  const url = opts.url ?? GEMINI_LIVE_URL;
  // Real calls showed 900 ms cutting Telugu sentences in two.
  const turnGapMs = opts.turnGapMs ?? 1500;
  const setupTimeoutMs = opts.setupTimeoutMs ?? 5000;

  return {
    supports: (src, dst) => SUPPORTED.has(src) && SUPPORTED.has(dst),

    open(options) {
      const { onEvent } = options;
      let ws: WebSocket | null = null;
      let ready = false;
      let closed = false;
      let failedConnects = 0;
      let readyAt = 0;
      let translated = false;
      let buffered: Buffer[] = [];
      let bufferedBytes = 0;
      let sourceText = "";
      let translatedText = "";
      /** The model has finished this line; what is heard now belongs to the next one. */
      let complete = false;
      let nextSource = "";
      const losesInput = !model.includes("translate");
      let answering = false;
      let answerMs = 0;
      let answerStartedAt = 0;
      let answerTimer: NodeJS.Timeout | null = null;
      let held: Buffer[] = [];
      let heldBytes = 0;
      let heldQuiet = 0;
      let gapTimer: NodeJS.Timeout | null = null;
      let setupTimer: NodeJS.Timeout | null = null;

      function endTurn(): void {
        if (gapTimer) clearTimeout(gapTimer);
        gapTimer = null;
        complete = false;
        if (!sourceText && !translatedText) {
          sourceText = nextSource;
          nextSource = "";
          return;
        }
        const ev: LiveEvent = {
          type: "turn_end",
          sourceText: sourceText.trim(),
          translatedText: translatedText.trim(),
        };
        sourceText = nextSource;
        nextSource = "";
        translatedText = "";
        onEvent(ev);
      }

      function extendTurn(): void {
        if (gapTimer) clearTimeout(gapTimer);
        gapTimer = setTimeout(endTurn, complete ? Math.min(AFTER_COMPLETE_MS, turnGapMs) : turnGapMs);
        gapTimer.unref?.();
      }

      function hold(pcm: Buffer): void {
        heldQuiet = isSilent(pcm, QUIET_MIC_PEAK) ? heldQuiet + pcm.length : 0;
        if (heldQuiet > HELD_QUIET_BYTES) return;
        held.push(pcm);
        heldBytes += pcm.length;
        while (heldBytes > MAX_HELD_BYTES) heldBytes -= held.shift()!.length;
      }

      /** The model listens again: give it what it missed. */
      function answered(): void {
        if (answerTimer) clearTimeout(answerTimer);
        answerTimer = null;
        answering = false;
        answerMs = 0;
        const missed = held;
        held = [];
        heldBytes = 0;
        heldQuiet = 0;
        for (const pcm of missed) deliver(pcm);
      }

      /** Starts, or moves, the deadline after which turnComplete is no longer waited for. */
      function awaitTurnComplete(): void {
        if (answerTimer) clearTimeout(answerTimer);
        const left = Math.max(0, answerStartedAt + answerMs - Date.now());
        answerTimer = setTimeout(answered, left + TURN_COMPLETE_SPARE_MS);
        answerTimer.unref?.();
      }

      function deliver(pcm16: Buffer): void {
        if (closed) return;
        if (!ws) connect();
        if (ready && ws?.readyState === WebSocket.OPEN) {
          if (answering) hold(pcm16);
          else send(ws, pcm16);
          return;
        }
        buffered.push(pcm16);
        bufferedBytes += pcm16.length;
        while (bufferedBytes > MAX_BUFFERED_BYTES) {
          bufferedBytes -= buffered.shift()!.length;
        }
      }

      function fail(error: string): void {
        if (closed) return;
        shutdown();
        onEvent({ type: "failed", error });
      }

      /** Forget the socket. The next audio frame opens a new one. */
      function drop(sock: WebSocket, expected = false): void {
        if (ws !== sock) return;
        if (setupTimer) clearTimeout(setupTimer);
        setupTimer = null;
        const wasReady = ready;
        ws = null;
        ready = false;
        sock.removeAllListeners();
        sock.on("error", () => {});
        sock.terminate();
        endTurn();
        // What was held goes to the next connection.
        if (answerTimer) clearTimeout(answerTimer);
        answerTimer = null;
        answering = false;
        answerMs = 0;
        for (const pcm of held) {
          buffered.push(pcm);
          bufferedBytes += pcm.length;
        }
        held = [];
        heldBytes = 0;
        heldQuiet = 0;
        if (!expected && !translated && (!wasReady || Date.now() - readyAt < DIED_YOUNG_MS)) {
          failedConnects += 1;
          if (failedConnects >= MAX_FAILED_CONNECTS) fail("Gemini Live could not connect.");
        }
      }

      function connect(): void {
        const sock = new WebSocket(url, { headers: { "x-goog-api-key": opts.apiKey } });
        ws = sock;
        ready = false;
        translated = false;
        setupTimer = setTimeout(() => drop(sock), setupTimeoutMs);
        setupTimer.unref?.();

        sock.on("open", () => {
          sock.send(JSON.stringify({ setup: setupFor(model, options) }));
        });
        sock.on("message", (data) => onMessage(sock, data.toString()));
        sock.on("error", (err) => {
          console.warn(`gemini-live: ${err.message}`);
          drop(sock);
        });
        sock.on("close", (code, reason) => {
          console.warn(`gemini-live: closed ${code} ${reason.toString().slice(0, 200)}`);
          drop(sock);
        });
      }

      function send(sock: WebSocket, pcm: Buffer): void {
        sock.send(
          JSON.stringify({
            realtimeInput: {
              audio: { data: pcm.toString("base64"), mimeType: "audio/pcm;rate=16000" },
            },
          }),
        );
      }

      function onMessage(sock: WebSocket, raw: string): void {
        if (ws !== sock || closed) return;
        let msg: any;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }

        if (msg.setupComplete) {
          if (setupTimer) clearTimeout(setupTimer);
          setupTimer = null;
          ready = true;
          readyAt = Date.now();
          for (const pcm of buffered) send(sock, pcm);
          buffered = [];
          bufferedBytes = 0;
          return;
        }

        // Sent shortly before the 60-minute session limit.
        if (msg.goAway) {
          drop(sock, true);
          return;
        }

        const content = msg.serverContent;
        if (!content) return;
        if (content.inputTranscription?.text) {
          if (complete) {
            nextSource += content.inputTranscription.text;
          } else {
            sourceText += content.inputTranscription.text;
            // Still talking: a pause in the translation is not the end of the line.
            if (gapTimer) extendTurn();
          }
        }
        if (content.outputTranscription?.text) {
          translatedText += content.outputTranscription.text;
          extendTurn();
        }
        for (const part of content.modelTurn?.parts ?? []) {
          const inline = part.inlineData;
          if (!inline?.data) continue;
          const pcm16 = Buffer.from(inline.data, "base64");
          // Silence between lines must not hold the turn open or reach the listener.
          if (isSilent(pcm16) && !gapTimer) continue;
          if (!isSilent(pcm16)) {
            extendTurn();
            translated = true;
            failedConnects = 0;
          }
          const rate = Number(/rate=(\d+)/.exec(inline.mimeType ?? "")?.[1]) || 24000;
          if (losesInput) {
            if (!answering) answerStartedAt = Date.now();
            answering = true;
            answerMs += (pcm16.length / 2 / rate) * 1000;
            awaitTurnComplete();
          }
          onEvent({ type: "audio", pcm16, sampleRate: rate, sourceText, translatedText });
        }
        if (content.generationComplete && (sourceText || translatedText)) {
          complete = true;
          extendTurn();
        }
        // turnComplete follows the playing time of the voice, so it usually comes after the above.
        if (content.turnComplete && !complete) endTurn();
        if (content.turnComplete || content.interrupted) answered();
      }

      function shutdown(): void {
        closed = true;
        if (gapTimer) clearTimeout(gapTimer);
        if (setupTimer) clearTimeout(setupTimer);
        if (answerTimer) clearTimeout(answerTimer);
        held = [];
        buffered = [];
        nextSource = "";
        sourceText = "";
        translatedText = "";
        if (ws) {
          ws.removeAllListeners();
          ws.on("error", () => {});
          ws.terminate();
          ws = null;
        }
      }

      connect();

      return {
        sendAudio: deliver,
        close: shutdown,
      };
    },
  };
}
