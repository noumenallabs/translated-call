// Gemini Live Translate: speech in, translated speech out, one WebSocket per direction.
// https://ai.google.dev/gemini-api/docs/live-api/live-translate
//
// Session resumption is deliberately not requested, so Google keeps no session state to resume from.

import WebSocket from "ws";
import type { Lang } from "../languages.ts";

export const GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-4-live-translate";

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

export type LiveTranslator = {
  supports(src: Lang, dst: Lang): boolean;
  open(opts: { target: Lang; onEvent: (e: LiveEvent) => void }): LiveStream;
};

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

function isSilent(pcm: Buffer): boolean {
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > SILENCE_PEAK) return false;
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

    open({ target, onEvent }) {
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
      let gapTimer: NodeJS.Timeout | null = null;
      let setupTimer: NodeJS.Timeout | null = null;

      function endTurn(): void {
        if (gapTimer) clearTimeout(gapTimer);
        gapTimer = null;
        if (!sourceText && !translatedText) return;
        const ev: LiveEvent = {
          type: "turn_end",
          sourceText: sourceText.trim(),
          translatedText: translatedText.trim(),
        };
        sourceText = "";
        translatedText = "";
        onEvent(ev);
      }

      function extendTurn(): void {
        if (gapTimer) clearTimeout(gapTimer);
        gapTimer = setTimeout(endTurn, turnGapMs);
        gapTimer.unref?.();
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
        if (!expected && !translated && (!wasReady || Date.now() - readyAt < DIED_YOUNG_MS)) {
          failedConnects += 1;
          if (failedConnects >= MAX_FAILED_CONNECTS) fail("Gemini Live Translate could not connect.");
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
          sock.send(
            JSON.stringify({
              setup: {
                model: `models/${model}`,
                generationConfig: {
                  responseModalities: ["AUDIO"],
                  translationConfig: { targetLanguageCode: target, echoTargetLanguage: false },
                },
                inputAudioTranscription: {},
                outputAudioTranscription: {},
              },
            }),
          );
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
          sourceText += content.inputTranscription.text;
          // Still talking: a pause in the translation is not the end of the line.
          if (gapTimer) extendTurn();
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
          onEvent({ type: "audio", pcm16, sampleRate: rate, sourceText, translatedText });
        }
        if (content.turnComplete) endTurn();
      }

      function shutdown(): void {
        closed = true;
        if (gapTimer) clearTimeout(gapTimer);
        if (setupTimer) clearTimeout(setupTimer);
        buffered = [];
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
        sendAudio(pcm16) {
          if (closed) return;
          if (!ws) connect();
          if (ready && ws?.readyState === WebSocket.OPEN) {
            send(ws, pcm16);
            return;
          }
          buffered.push(pcm16);
          bufferedBytes += pcm16.length;
          while (bufferedBytes > MAX_BUFFERED_BYTES) {
            bufferedBytes -= buffered.shift()!.length;
          }
        },
        close: shutdown,
      };
    },
  };
}
