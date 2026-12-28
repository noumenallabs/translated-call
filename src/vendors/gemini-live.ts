// Gemini Live: speech in, translated speech out, one WebSocket per direction.
// https://ai.google.dev/gemini-api/docs/live-api/live-translate
//
// The default is Gemini Live 1, told by instruction to interpret, with our own utterance cutting. On the
// same 40 English and Hindi lines (clean, noisy and real) it made no meaning error that we saw and lost no
// price; gemini-3.8-live made one error, gemini-4-live two, and gemini-4-live-translate, which takes no
// instructions, garbled lines badly. GEMINI_LIVE_MODEL picks another; a "translate" model is sent the
// stream as it comes, with Google's own pause detection.
//
// Session resumption is deliberately not requested, so Google keeps no session state to resume from.

import WebSocket from "ws";
import { LANG_NAME, POLITE_YOU, type Lang } from "../languages.ts";
import { liveAnswerCost, liveTranslateCost, type OnCost } from "../prices.ts";
import type { Gender, Role } from "../prompt.ts";
import { createUtteranceQueue, type Utterance } from "./utterances.ts";

export const GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-live-1";
/**
 * Google caps gemini-live-1 much harder on the free tier: a few dozen short sessions used it up. A
 * direction it refuses carries on with this model.
 */
const FALLBACKS: Readonly<Record<string, string>> = { "gemini-live-1": "gemini-3.8-live" };
/** How long a refused model is left alone before it is tried again. */
const REFUSED_FOR_MS = 10 * 60_000;
/** Something to say: a transcript of only punctuation ("---") is noise given a voice. */
const HAS_WORDS = /[\p{L}\p{N}]/u;
/** None of our languages uses these; on noise the model transcribes Spanish and then answers it. */
const FOREIGN_MARKS = /[¿¡ñáíóú]/i;
const reallyHeard = (text: string) => HAS_WORDS.test(text) && !FOREIGN_MARKS.test(text);
/** What an assistant says to be talked to: the model answering the speaker instead of translating. */
const STOCK_REPLIES = [
  "जी बताइए", "जी बताइये", "हाँ जी बताइए", "बताइए", "जी बोलिए", "हाँ बोलिए", "बोलिए", "जी कहिए", "कहिए",
  "yes tell me", "tell me", "yes go ahead", "go ahead", "how can i help", "how can i help you",
  "how can i help you today", "how may i help you",
].map((t) => plain(t));
/** The speaker may have said such a thing themselves. */
const ASKS_TO_BE_TOLD = /tell|go ahead|say|speak|help|बता|बोल|कह|मदद/i;
function plain(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
}
/** The model talking about its translation: arrows, brackets, or "the user said". No spoken line has these. */
const COMMENTARY = /->|→|[()[\]]|\bthe user\b/i;
const VOICES: Record<Gender, string> = { female: "Kore", male: "Puck" };
/** How long after the model says it has finished for trailing transcript text to arrive. */
const AFTER_COMPLETE_MS = 400;

/** Odia is not in Google's published list, so those calls stay on the Sarvam pipeline. */
const SUPPORTED: ReadonlySet<Lang> = new Set(["en", "te", "hi", "ta", "kn", "ml", "mr", "bn", "gu", "pa"]);

/** The models the owner can choose between in the popup, which names them (extension/popup.js). */
export const GEMINI_LIVE_MODELS = ["gemini-live-1", "gemini-3.8-live", "gemini-4-live-translate"] as const;
export type GeminiLiveModel = (typeof GEMINI_LIVE_MODELS)[number];

export type LiveEvent =
  /** The transcripts are the line so far, so the caller can spot an amount before playing it. */
  | { type: "audio"; pcm16: Buffer; sampleRate: number; sourceText: string; translatedText: string }
  | { type: "turn_end"; sourceText: string; translatedText: string }
  /** The line being sent was not a translation after all: drop what of it hasn't been played. */
  | { type: "retract" }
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
  /** The owner's choice for this call, in place of the translator's own model. */
  model?: string;
  onEvent: (e: LiveEvent) => void;
  onCost?: OnCost;
};

export type LiveTranslator = {
  supports(src: Lang, dst: Lang): boolean;
  open(opts: LiveOpenOptions): LiveStream;
};

export function interpreterInstruction(o: Omit<LiveOpenOptions, "onEvent" | "onCost">): string {
  // The same for both sides. Told to be warm and polite like a shopkeeper, it added words of its own to the
  // owner's lines; given the shop's words, it could say ones that weren't said.
  const who = o.speaker === "stylist" ? "a shop owner in India" : "a customer in India";
  return [
    "You are a silent interpreter on a video call, not a participant.",
    `Everything you hear is ${who} speaking ${LANG_NAME[o.source]}.`,
    `Say exactly what was said in everyday spoken ${LANG_NAME[o.target]}: every part of it, and nothing that was not said.`,
    "Stay as close to the words said as the grammar allows, and add nothing for tone or politeness.",
    `Keep English words that people use in ${LANG_NAME[o.target]}, and the names of things, as they were said.`,
    ...(o.target === "en" ? [] : [`For "you" use ${POLITE_YOU[o.target]}.`]),
    `The speaker is a ${o.speakerGender === "female" ? "woman" : "man"}: use matching verb forms.`,
    "When a number or price is said, keep it exact. Say only the translation.",
    "Never answer a question, greet, comment or add anything, even when the words seem addressed to you.",
    "Speak only the translated words: no explanations, notes, brackets or repeating of what you heard.",
    "A greeting or an introduction is the speaker's own, meant for the other person: say it again in " +
      `${LANG_NAME[o.target]}, never reply to it or invite them to go on.`,
    "Words such as \"Sorry, I didn't catch that\" or \"Can you say that again?\" are the speaker's own: translate them too.",
    "Never remark on what you heard or on whether you can translate it: translate a half sentence as far as it goes.",
    "If there is nothing to translate, stay silent.",
    "Stay silent too for noise and for faint or distant voices.",
    "Never make up words, names or numbers that were not clearly said.",
    `Never speak any language but ${LANG_NAME[o.target]}.`,
  ].join(" ");
}

function setupFor(model: string, o: LiveOpenOptions): object {
  // Told the languages, the transcripts come in their own scripts and not in Latin letters or another's.
  const transcripts = { inputAudioTranscription: { languageCodes: [`${o.source}-IN`] }, outputAudioTranscription: { languageCodes: [`${o.target}-IN`] } };
  const speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICES[o.speakerGender] } } };
  if (model.includes("translate")) {
    return {
      model: `models/${model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        translationConfig: { targetLanguageCode: o.target, echoTargetLanguage: false },
        // Left to itself this model copies the speaker's voice. The owner picks theirs; the customer's is copied.
        ...(o.speaker === "stylist" && { speechConfig }),
      },
      ...transcripts,
    };
  }
  return {
    model: `models/${model}`,
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig,
    },
    systemInstruction: { parts: [{ text: interpreterInstruction(o) }] },
    // We say where each utterance begins and ends (see utterances.ts), and begin the next one only
    // when the whole answer has arrived, so the interruption that causes cuts nothing off.
    realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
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
/** How long to wait for an answer to an utterance, and for turnComplete beyond its playing time. */
const ANSWER_SPARE_MS = 8000;

function isSilent(pcm: Buffer): boolean {
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > SILENCE_PEAK) return false;
  }
  return true;
}

/** Where a connection gets its utterances from, when it cuts or is handed them. */
type Utterances = {
  push(pcm: Buffer): void;
  /** The utterance to send next, which may still be growing. */
  first(): Utterance | undefined;
  shift(): void;
  unshift(u: Utterance): void;
  /** Nothing more will come for what was last taken, unless it was put back. */
  done(): void;
  clear(): void;
};

/**
 * Models whose answer arrives only as fast as it is spoken. Sending them the next utterance cuts that
 * answer off, so each direction keeps a spare connection to translate the next line meanwhile.
 */
const SPOKEN_PACE_MODELS = /^gemini-(?:4-live|live-1)(?!.*translate)/;
const CONNECTIONS = 2;

export function createGeminiLiveTranslator(opts: GeminiLiveOptions): LiveTranslator {
  const model = opts.model ?? DEFAULT_GEMINI_LIVE_MODEL;
  const url = opts.url ?? GEMINI_LIVE_URL;
  // Real calls showed 900 ms cutting Telugu sentences in two.
  const turnGapMs = opts.turnGapMs ?? 1500;
  const setupTimeoutMs = opts.setupTimeoutMs ?? 5000;

  const refusedUntil = new Map<string, number>();

  return {
    supports: (src, dst) => SUPPORTED.has(src) && SUPPORTED.has(dst),
    open: openWithFallback,
  };

  function openModel(name: string, options: LiveOpenOptions): LiveStream {
    return SPOKEN_PACE_MODELS.test(name) ? openInTurns(name, options) : connection(name, options);
  }

  function openWithFallback(options: LiveOpenOptions): LiveStream {
    const chosen = options.model ?? model;
    const fallback = FALLBACKS[chosen];
    if (!fallback) return openModel(chosen, options);
    if (Date.now() < (refusedUntil.get(chosen) ?? 0)) return openModel(fallback, options);
    let closed = false;
    /** Voice of a line has been passed on and its end has not. */
    let midLine = false;
    let stream = openModel(chosen, {
      ...options,
      onEvent: (e) => {
        if (e.type !== "failed" || closed) {
          midLine = e.type === "audio";
          return options.onEvent(e);
        }
        // Its end will never come, and the stand-in's next line must not join it.
        if (midLine) options.onEvent({ type: "retract" });
        console.warn(`gemini-live: ${chosen} is not answering, using ${fallback}`);
        refusedUntil.set(chosen, Date.now() + REFUSED_FOR_MS);
        stream = openModel(fallback, options);
      },
    });
    return {
      sendAudio: (pcm16) => stream.sendAudio(pcm16),
      close() {
        closed = true;
        stream.close();
      },
    };
  }

  /** Shares the utterances between connections, and hands on their lines in the order spoken. */
  function openInTurns(model: string, { onEvent, ...options }: LiveOpenOptions): LiveStream {
    type Line = { events: LiveEvent[]; done: boolean };
    const lines: Line[] = [];
    const queue = createUtteranceQueue(() => connections.forEach((c) => c.pump()));

    function finish(line: Line): void {
      line.done = true;
      while (lines[0]?.done) {
        lines.shift();
        for (const e of lines[0]?.events.splice(0) ?? []) onEvent(e);
      }
    }

    function close(): void {
      queue.clear();
      lines.length = 0;
      for (const c of connections) c.close();
    }

    const connections = Array.from({ length: CONNECTIONS }, (_, index) => {
      let taken: Utterance | undefined;
      let line: Line | undefined;
      return connection(
        model,
        {
          ...options,
          onEvent: (e) => {
            if (e.type === "failed") {
              close();
              onEvent(e);
            } else if (!line || line === lines[0]) onEvent(e);
            else line.events.push(e);
          },
        },
        {
          push: () => {},
          first() {
            if (!taken && (taken = queue.first())) {
              queue.shift();
              lines.push((line = { events: [], done: false }));
            }
            return taken;
          },
          shift: () => void (taken = undefined),
          unshift: (u) => void (taken = u),
          done() {
            if (taken || !line) return;
            const finished = line;
            line = undefined;
            finish(finished);
          },
          clear: () => void (taken = undefined),
        },
        // The spare connects only once a line has to wait.
        index === 0,
      );
    });

    return {
      sendAudio(pcm16) {
        // Cut first: a connection that is closed opens only if there is something for it.
        queue.push(pcm16);
        for (const c of connections) c.sendAudio(pcm16);
      },
      close,
    };
  }

  /** One WebSocket session at a time. */
  function connection(
    model: string,
    options: LiveOpenOptions,
    shared?: Utterances,
    connectNow = true,
  ): LiveStream & { pump(): void } {
      const { onEvent, onCost } = options;
      const translateModel = model.includes("translate");
      /** What the latest answer used, as Google counts it, until that answer is over. */
      let usage: unknown;
      /** Letters of the transcripts since the last answer was charged. */
      let transcribed = 0;
      /** An answer is over, and what it used has not been told yet. */
      let owed = false;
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
      /**
       * The interpreter model throws away audio sent while it answers, so it gets one utterance at
       * a time, the next once it has answered. The translate model takes the stream as it comes.
       */
      const own = () => {
        const queue = createUtteranceQueue(() => pump());
        return { ...queue, done: () => {} };
      };
      const utterances: Utterances | null = shared ?? (translateModel ? null : own());
      /** An utterance has been sent whole and its turnComplete has not come. */
      let answering = false;
      /** How much of the first waiting utterance this connection has been sent. */
      let sentChunks = 0;
      let answerMs = 0;
      let answerStartedAt = 0;
      let answerTimer: NodeJS.Timeout | null = null;
      /** The utterance being answered, kept in case the answer has to be asked for again. */
      let asked: Utterance | null = null;
      /** We went on before the last turn's turnComplete, which is still to come. */
      let stale = false;
      /** The answer is a marker such as "<no speech detected>": nobody gets it. */
      let junk = false;
      /** Voice that arrived before any of its words, which might turn out to be a marker's. */
      let unread: Array<{ pcm16: Buffer; sampleRate: number }> = [];
      /** Some of the current line's voice has been handed on. */
      let voiced = false;
      let gapTimer: NodeJS.Timeout | null = null;
      let setupTimer: NodeJS.Timeout | null = null;

      /** Adds what the last answer cost. The count comes with or around its end, and may come more than once before it. */
      function charge(): void {
        const cost = usage && !translateModel ? liveAnswerCost(model, usage, transcribed) : undefined;
        if (cost) onCost?.(cost);
        transcribed = 0;
        usage = undefined;
        owed = false;
      }

      function endTurn(): void {
        if (gapTimer) clearTimeout(gapTimer);
        gapTimer = null;
        complete = false;
        voiced = false;
        if (utterances) {
          // The interpreter model can answer noise with a sentence of its own: what it did not also
          // transcribe as heard is nobody's words.
          const heard = reallyHeard(sourceText);
          if (heard && HAS_WORDS.test(translatedText)) playUnread();
          unread = [];
          if (!heard) {
            translatedText = "";
            sourceText = "";
          }
        }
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

      function stopWaiting(): void {
        if (answerTimer) clearTimeout(answerTimer);
        answerTimer = null;
        answering = false;
        answerMs = 0;
        answerStartedAt = 0;
        junk = false;
        unread = [];
      }

      /** Starts, or moves, the deadline after which the model is no longer waited for. */
      function awaitAnswer(): void {
        if (answerTimer) clearTimeout(answerTimer);
        const left = answerStartedAt ? Math.max(0, answerStartedAt + answerMs - Date.now()) : 0;
        answerTimer = setTimeout(answered, left + ANSWER_SPARE_MS);
        answerTimer.unref?.();
      }

      /** The words so far could be, or are, a stock reply to what was heard. */
      function mayBeReply(whole = false): boolean {
        const said = plain(translatedText);
        if (!utterances || !said || ASKS_TO_BE_TOLD.test(sourceText)) return false;
        return STOCK_REPLIES.some((r) => (whole ? r === said : r.startsWith(said)));
      }

      function play(pcm16: Buffer, sampleRate: number): void {
        voiced = true;
        onEvent({ type: "audio", pcm16, sampleRate, sourceText, translatedText });
      }

      function playUnread(): void {
        for (const { pcm16, sampleRate } of unread.splice(0)) play(pcm16, sampleRate);
      }

      /** Drop the answer, and ask once more in case it stood for real speech. */
      function reject(): void {
        junk = true;
        unread = [];
        if (voiced) onEvent({ type: "retract" });
        voiced = false;
        sourceText = "";
        translatedText = "";
        if (gapTimer) clearTimeout(gapTimer);
        gapTimer = null;
        if (asked && !asked.retried) {
          asked.retried = true;
          utterances!.unshift(asked);
        }
        asked = null;
      }

      /** The model can be given the next utterance. */
      function answered(): void {
        // The line is over; the answer to the next utterance must not join it, and nor may words
        // transcribed late.
        endTurn();
        stopWaiting();
        if (utterances) sourceText = "";
        utterances?.done();
        pump();
      }

      /** Sends what there is of the first waiting utterance. */
      function pump(): void {
        if (closed || answering || !ready || ws?.readyState !== WebSocket.OPEN) return;
        const next = utterances?.first();
        if (!next) return;
        if (!sentChunks) {
          owed = false;
          ws.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
        }
        while (sentChunks < next.chunks.length) send(ws, next.chunks[sentChunks++]!);
        if (!next.ended) return;
        ws.send(JSON.stringify({ realtimeInput: { activityEnd: {} } }));
        utterances!.shift();
        asked = next;
        sentChunks = 0;
        answering = true;
        awaitAnswer();
      }

      function deliver(pcm16: Buffer): void {
        if (closed) return;
        if (utterances) {
          utterances.push(pcm16);
          // Google counts connections against a daily allowance, so none is opened to sit quiet.
          if (!ws && !answering && utterances.first()) connect();
          return;
        }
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
      }

      function fail(error: string): void {
        if (closed) return;
        shutdown();
        onEvent({ type: "failed", error });
      }

      /** Forget the socket. The next audio frame opens a new one. */
      function drop(sock: WebSocket, expected = false): void {
        if (ws !== sock) return;
        charge();
        if (setupTimer) clearTimeout(setupTimer);
        setupTimer = null;
        const wasReady = ready;
        ws = null;
        ready = false;
        sock.removeAllListeners();
        sock.on("error", () => {});
        sock.terminate();
        // Lost before any of its answer was passed on: ask the next connection.
        const unanswered = answering && !voiced && !asked?.retried ? asked : null;
        endTurn();
        // An utterance cut off by this is sent again from its start to the next connection.
        stopWaiting();
        sentChunks = 0;
        stale = false;
        if (unanswered) {
          unanswered.retried = true;
          utterances!.unshift(unanswered);
        }
        utterances?.done();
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
          // Trying again would only be refused again.
          if (/exceeded your current quota/i.test(reason.toString())) fail("Gemini quota is used up.");
        });
      }

      function send(sock: WebSocket, pcm: Buffer): void {
        if (translateModel) onCost?.(liveTranslateCost(pcm.length / 32_000, 0));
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
          pump();
          return;
        }

        // Sent shortly before the 60-minute session limit.
        if (msg.goAway) {
          drop(sock, true);
          return;
        }

        const content = msg.serverContent;
        transcribed += (content?.inputTranscription?.text?.length ?? 0) + (content?.outputTranscription?.text?.length ?? 0);
        if (msg.usageMetadata) {
          usage = msg.usageMetadata;
          if (owed) charge();
        }
        if (content?.turnComplete) {
          if (usage) charge();
          else owed = true;
        }
        if (!content) return;
        // The marker, and whatever comes with it, up to the end of its turn.
        if (junk) {
          if (content.turnComplete) answered();
          return;
        }
        if (content.inputTranscription?.text) {
          if (complete && !(utterances && !HAS_WORDS.test(sourceText))) {
            nextSource += content.inputTranscription.text;
          } else {
            sourceText += content.inputTranscription.text;
            // Still talking: a pause in the translation is not the end of the line.
            if (gapTimer) extendTurn();
            if (HAS_WORDS.test(translatedText) && reallyHeard(sourceText) && !mayBeReply()) playUnread();
          }
        }
        if (content.outputTranscription?.text) {
          translatedText += content.outputTranscription.text;
          if (utterances && (translatedText.trimStart().startsWith("<") || COMMENTARY.test(translatedText))) {
            reject();
            if (content.turnComplete) answered();
            return;
          }
          if (HAS_WORDS.test(translatedText) && reallyHeard(sourceText) && !mayBeReply()) playUnread();
          extendTurn();
        }
        for (const part of content.modelTurn?.parts ?? []) {
          const inline = part.inlineData;
          if (!inline?.data) continue;
          const pcm16 = Buffer.from(inline.data, "base64");
          const rate = Number(/rate=(\d+)/.exec(inline.mimeType ?? "")?.[1]) || 24000;
          if (translateModel) onCost?.(liveTranslateCost(0, pcm16.length / 2 / rate));
          // Silence between lines must not hold the turn open or reach the listener.
          if (isSilent(pcm16) && !gapTimer) continue;
          if (!isSilent(pcm16)) {
            extendTurn();
            translated = true;
            failedConnects = 0;
          }
          if (answering) {
            answerStartedAt ||= Date.now();
            answerMs += (pcm16.length / 2 / rate) * 1000;
            awaitAnswer();
          }
          if (utterances && !(HAS_WORDS.test(translatedText) && reallyHeard(sourceText) && !mayBeReply())) unread.push({ pcm16, sampleRate: rate });
          else play(pcm16, rate);
        }
        const whole = content.generationComplete || content.turnComplete;
        if (whole && utterances && translatedText && (!HAS_WORDS.test(translatedText) || mayBeReply(true))) {
          reject();
          if (content.turnComplete) answered();
          return;
        }
        if (content.generationComplete && (sourceText || translatedText)) {
          complete = true;
          extendTurn();
          // Don't wait for turnComplete, which waits out the playing time. Allow for late words.
          if (answering) {
            if (answerTimer) clearTimeout(answerTimer);
            answerTimer = setTimeout(() => {
              stale = true;
              answered();
            }, AFTER_COMPLETE_MS);
            answerTimer.unref?.();
          }
        }
        // turnComplete follows the playing time of the voice, so it usually comes after the above.
        if (content.turnComplete && stale) {
          stale = false;
          return;
        }
        if (content.turnComplete && !complete) endTurn();
        if (answering && content.turnComplete) answered();
      }

      function shutdown(): void {
        charge();
        closed = true;
        if (gapTimer) clearTimeout(gapTimer);
        if (setupTimer) clearTimeout(setupTimer);
        stopWaiting();
        utterances?.clear();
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

      if (connectNow) connect();

      return {
        sendAudio: deliver,
        close: shutdown,
        pump,
      };
  }
}
