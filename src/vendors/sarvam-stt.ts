// Sarvam Saaras v4 Realtime Streaming STT provider (SPEC 7.2).
// Uses Node 22 global WebSocket with subprotocol auth so no `ws` dependency is needed.
// Privacy: never logs transcript text or raw audio.
import { heardSeconds } from "../prices.ts";
import type { SttEvent, SttProvider, SttStream } from "./types.ts";

export const DEFAULT_SARVAM_STT_WS_URL = "wss://api.sarvam.ai/speech-to-text-realtime/ws";
export const STT_SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;
const MAX_AUDIO_FRAME_BYTES = 16000; // 500ms at 16kHz mono linear16 (Sarvam cap)
const DEFAULT_SOFT_FLUSH_MS = 6000;
const DEFAULT_PAUSE_FLUSH_MS = 250;
const DEFAULT_HARD_CAP_MS = 12000;
const DEFAULT_RECONNECT_DELAY_MS = 1000;
/** A whole line, up to where it is cut: with less, one that a drop interrupts would lose its first words. */
const DEFAULT_REPLAY_BUFFER_MS = DEFAULT_HARD_CAP_MS;
const DEFAULT_KEEPALIVE_MS = 25000;
const DEFAULT_SILENCE_RMS_THRESHOLD = 300;
const DEFAULT_SILENCE_MS = 600;
/** Without a connection for this long, the service is out of reach and the owner gets their own voice back. */
const DEFAULT_GIVE_UP_MS = 6000;
/** A connection has come about once it held this long: one that is refused also opens first. */
const HELD_MS = 1000;
/** Speech sent for this long without a word back: the connection is dead, though nothing says so. */
const DEFAULT_DEAF_MS = 5000;
const SPEECH_RMS = 650;
/** Sound below this is a quiet room: half of what counts as silence above, so that soft speech is well over it. A longer
 *  stretch of it is not sent, as every second sent is charged for. */
const QUIET_RMS = 150;
/** Quiet kept back and sent when sound returns, so that the start of a word is not cut. */
const PRE_ROLL_BYTES = (STT_SAMPLE_RATE / 2) * BYTES_PER_SAMPLE;
/** More than this waiting to go out (about 5 s of sound): the internet here is too slow. */
const SLOW_BYTES = 215_000;
const SAY_SLOW_EVERY_MS = 10_000;
/** Audio that stops this long in the middle of speech, as on muting, will not bring the pause that ends the line. */
const AUDIO_GAP_MS = 700;
const FATAL_CLOSE_CODES = new Set([4000]);
// Sent after 60 s without audio, e.g. while the owner is muted. Connecting again waits for audio.
const IDLE = 1008;
// Sarvam closes with 1003 for a bad key, but also when too much is asked at once. Only the "error"
// message before it tells them apart, so a 1003 is tried again unless that message names the key.
const REFUSED = 1003;
const BAD_KEY = "invalid_subscription_key";
const DEFAULT_REFUSED_DELAYS_MS = [2000, 4000, 8000, 16000];
/** How long to wait, once a stream is over, for the service to say how much sound it charges for. */
const BILL_MS = 2000;
const WORKED_AFTER_MS = 10_000; // a connection that lasted this long was not refused

export type WebSocketLike = {
  readyState: number;
  bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (ev: any) => void): void;
};

export type CreateSarvamSttOptions = {
  apiKey: string;
  wsUrl?: string;
  model?: string;
  /** Words to listen for. The service takes 50. */
  mode?: "transcribe" | "translate" | "verbatim" | "translit" | "codemix";
  streamType?: "fast" | "balanced" | "simulated";
  silenceDurationMs?: number;
  minSpeechDurationMs?: number;
  softFlushMs?: number;
  pauseFlushMs?: number;
  hardCapMs?: number;
  reconnectDelayMs?: number;
  /** Waits before trying again after a rate limit. After the last one the stream gives up. */
  refusedDelaysMs?: number[];
  replayBufferMs?: number;
  keepaliveMs?: number;
  /** How long to go on trying to connect. */
  giveUpMs?: number;
  silenceRmsThreshold?: number;
  /** How much speech may go unanswered before the connection is taken for dead. */
  deafMs?: number;
  now?: () => number;
  createWebSocket?: (url: string, protocols: string[]) => WebSocketLike;
};

type ReplayFrame = { ts: number; data: Buffer };

function toPcmBuffer(pcm16: Buffer | Int16Array): Buffer {
  if (Buffer.isBuffer(pcm16)) return pcm16;
  return Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
}

function computeRms(buf: Buffer): number {
  const sampleCount = Math.floor(buf.length / BYTES_PER_SAMPLE);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = buf.readInt16LE(i * BYTES_PER_SAMPLE);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / sampleCount);
}

function sendAudioFrame(ws: WebSocketLike, data: Buffer): void {
  if (ws.readyState !== 1) return;
  for (let offset = 0; offset < data.length; offset += MAX_AUDIO_FRAME_BYTES) {
    let end = Math.min(offset + MAX_AUDIO_FRAME_BYTES, data.length);
    // Keep 16-bit sample alignment when slicing
    if (end < data.length && (end - offset) % 2 !== 0) end -= 1;
    if (end <= offset) break;
    const slice = data.subarray(offset, end);
    ws.send(JSON.stringify({ event: "audio_input", audio: slice.toString("base64") }));
  }
}

function buildSttUrl(baseUrl: string, languageCode: string, opts: CreateSarvamSttOptions): string {
  const url = new URL(baseUrl);
  url.searchParams.set("language_code", languageCode);
  url.searchParams.set("model", opts.model ?? "saaras:v4");
  url.searchParams.set("mode", opts.mode ?? "codemix");
  url.searchParams.set("stream_type", opts.streamType ?? "fast");
  url.searchParams.set("encoding", "linear16");
  url.searchParams.set("sample_rate", String(STT_SAMPLE_RATE));
  url.searchParams.set("endpointing", "vad");
  url.searchParams.set("silence_duration_ms", String(opts.silenceDurationMs ?? DEFAULT_SILENCE_MS));
  url.searchParams.set("min_speech_duration_ms", String(opts.minSpeechDurationMs ?? 250));
  // No word hints (keyterms): on unclear sound Saaras writes a hinted word that nobody said, such as a saree name.
  return url.toString();
}

export function createSarvamSttProvider(opts: CreateSarvamSttOptions): SttProvider {
  const {
    apiKey,
    wsUrl = DEFAULT_SARVAM_STT_WS_URL,
    softFlushMs = DEFAULT_SOFT_FLUSH_MS,
    pauseFlushMs = DEFAULT_PAUSE_FLUSH_MS,
    hardCapMs = DEFAULT_HARD_CAP_MS,
    reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS,
    refusedDelaysMs = DEFAULT_REFUSED_DELAYS_MS,
    silenceDurationMs = DEFAULT_SILENCE_MS,
    replayBufferMs = DEFAULT_REPLAY_BUFFER_MS,
    keepaliveMs = DEFAULT_KEEPALIVE_MS,
    silenceRmsThreshold = DEFAULT_SILENCE_RMS_THRESHOLD,
    giveUpMs = DEFAULT_GIVE_UP_MS,
    deafMs = DEFAULT_DEAF_MS,
    now = () => Date.now(),
    createWebSocket = (url, protocols) => new WebSocket(url, protocols) as unknown as WebSocketLike,
  } = opts;

  const maxReplayBytes = STT_SAMPLE_RATE * BYTES_PER_SAMPLE * Math.ceil(replayBufferMs / 1000);

  return {
    openStream({ direction, languageCode, onEvent, onCost }): SttStream {
      let ws: WebSocketLike | null = null;
      let closed = false;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
      let hardCapTimer: ReturnType<typeof setTimeout> | null = null;
      let replayBytes = 0;
      const replayBuffer: ReplayFrame[] = [];

      let heldTimer: ReturnType<typeof setTimeout> | null = null;
      /** Speech sent since the service last said anything, and how much of it is too much. It doubles, as it may be music. */
      let unansweredMs = 0;
      let deafAfterMs = deafMs;
      let saidSlowAt = 0;
      /** When the last line's speech ended: what came after it belongs to the next. */
      let speechEndedAt: number | null = null;

      let refusals = 0;
      let openedAt: number | null = null;
      let lastErrorCode = "";
      let idle = false;
      // Keep enough quiet for the server to find the end of the line, then stop sending until there is sound again.
      let quietBytesSent = 0;
      const quietTailBytes = Math.ceil((silenceDurationMs + 500) * STT_SAMPLE_RATE / 1000) * BYTES_PER_SAMPLE;
      /** The last of the quiet that was not sent. */
      const preRoll: Buffer[] = [];
      let preRollBytes = 0;
      const finalIds = new Set<number>();

      // Long turns (SPEC 7.2): after 6s of speech a 250ms pause ends the turn, after 12s it ends anyway.
      // Sarvam's "flush" works only with endpointing=manual, so this is done through its own pause detection.
      let speechActive = false;
      let speechStartMs: number | null = null;
      let lastLoudMs = 0;
      let shortPause = false;
      let giveUpTimer: ReturnType<typeof setTimeout> | null = null;
      let gapTimer: ReturnType<typeof setTimeout> | null = null;

      // Sarvam charges for the sound it gets on a connection, by the second. This is counted as it is sent. At the end of
      // the connection the service says what it charges for (`audio_duration_s`), and that is what stays counted.
      const sent = new WeakMap<WebSocketLike, { bytes: number; seconds: number }>();
      const countSeconds = (count: { seconds: number }, seconds: number) => {
        if (seconds === count.seconds) return;
        onCost?.(heardSeconds(seconds - count.seconds));
        count.seconds = seconds;
      };
      const sendSound = (socket: WebSocketLike, data: Buffer) => {
        if (socket.readyState !== 1) return;
        sendAudioFrame(socket, data);
        const count = sent.get(socket)!;
        count.bytes += data.length;
        countSeconds(count, Math.ceil(count.bytes / (STT_SAMPLE_RATE * BYTES_PER_SAMPLE)));
      };
      const bill = (socket: WebSocketLike, raw: unknown) => {
        if (typeof raw !== "string" || !raw.includes('"session.end"')) return;
        try {
          const { event, audio_duration_s: seconds } = JSON.parse(raw);
          if (event === "session.end" && Number.isFinite(seconds) && seconds >= 0) countSeconds(sent.get(socket)!, Math.ceil(seconds));
        } catch {
          // not ours to read
        }
      };

      const holdBack = (data: Buffer) => {
        preRoll.push(Buffer.from(data));
        preRollBytes += data.length;
        while (preRollBytes > PRE_ROLL_BYTES) preRollBytes -= preRoll.shift()!.length;
      };

      const dropPreRoll = () => {
        preRoll.length = 0;
        preRollBytes = 0;
      };

      const emit = (event: SttEvent) => {
        if (!closed) onEvent(event);
      };

      const clearHardCapTimer = () => {
        if (hardCapTimer) {
          clearTimeout(hardCapTimer);
          hardCapTimer = null;
        }
      };

      const resetTurnState = () => {
        speechActive = false;
        speechStartMs = null;
        clearHardCapTimer();
      };

      const send = (message: object) => {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(message));
      };

      const setShortPause = (on: boolean) => {
        if (shortPause === on) return;
        shortPause = on;
        send({ event: "config.update", silence_duration_ms: on ? Math.min(pauseFlushMs, silenceDurationMs) : silenceDurationMs });
      };

      const pruneReplayBuffer = (ts: number) => {
        const cutoff = ts - replayBufferMs;
        while (
          replayBuffer.length > 0 &&
          (replayBuffer[0].ts < cutoff || replayBytes > maxReplayBytes)
        ) {
          const dropped = replayBuffer.shift()!;
          replayBytes -= dropped.data.length;
        }
      };

      const pushReplayBuffer = (data: Buffer, ts: number) => {
        if (data.length === 0) return;
        const copy = Buffer.from(data.subarray(Math.max(0, data.length - maxReplayBytes)));
        replayBuffer.push({ ts, data: copy });
        replayBytes += copy.length;
        pruneReplayBuffer(ts);
      };

      /** Ends the turn now: the server hears a pause long enough to end it. */
      const endTurn = () => {
        setShortPause(true);
        if (ws) sendSound(ws, Buffer.alloc(STT_SAMPLE_RATE * BYTES_PER_SAMPLE * ((pauseFlushMs + 150) / 1000)));
        resetTurnState();
      };

      const markSpeechStart = (ts: number, notify: boolean) => {
        // The service's word is passed on also when the sound itself had already shown it here.
        if (notify) emit({ type: "speech_start", direction });
        if (speechActive) return;
        speechActive = true;
        speechStartMs = ts;
        clearHardCapTimer();
        hardCapTimer = setTimeout(() => {
          if (!closed && speechActive) endTurn();
        }, hardCapMs);
        hardCapTimer.unref?.();
      };

      const clearKeepalive = () => {
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
      };

      const scheduleReconnect = (delayMs = reconnectDelayMs) => {
        if (closed || reconnectTimer) return;
        emit({ type: "reconnecting", direction });
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!closed) connect();
        }, delayMs);
        reconnectTimer.unref?.();
      };

      const handleServerMessage = (raw: unknown) => {
        if (typeof raw !== "string") return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        const ev = msg.event;
        if (ev !== "error") unansweredMs = 0;
        if (ev === "transcript.partial" || ev === "transcript.final") deafAfterMs = deafMs;
        if (ev === "vad.speech_start") {
          setShortPause(false);
          markSpeechStart(now(), true);
        } else if (ev === "vad.speech_end") {
          speechEndedAt = now();
          resetTurnState();
          setShortPause(false);
          emit({ type: "speech_end", direction });
        } else if (ev === "transcript.partial" && typeof msg.text === "string") {
          emit({ type: "partial", direction, text: msg.text });
        } else if (ev === "transcript.final" && typeof msg.text === "string") {
          if (typeof msg.utterance_idx === "number") {
            if (finalIds.has(msg.utterance_idx)) return;
            finalIds.add(msg.utterance_idx);
            if (finalIds.size > 256) finalIds.delete(finalIds.values().next().value!);
          }
          resetTurnState();
          setShortPause(false);
          // Audio that has become words isn't sent again if the connection drops next. A sentence begun since is.
          const until = speechEndedAt ?? now();
          speechEndedAt = null;
          while (replayBuffer.length && replayBuffer[0].ts <= until) replayBytes -= replayBuffer.shift()!.data.length;
          emit({ type: "final", direction, text: msg.text, ...(typeof msg.language === "string" && { language: msg.language }) });
        } else if (ev === "error") {
          // Expose only error code / fatal marker, never transcript text.
          const code = typeof msg.code === "string" ? msg.code : "stt_error";
          lastErrorCode = code;
          if (code === "inactivity_timeout") return;
          emit({ type: "error", direction, error: code });
        }
      };

      const stopGivingUp = () => {
        if (giveUpTimer) clearTimeout(giveUpTimer);
        if (heldTimer) clearTimeout(heldTimer);
        giveUpTimer = heldTimer = null;
      };

      const close = () => {
        if (closed) return;
        closed = true;
        clearKeepalive();
        clearHardCapTimer();
        stopGivingUp();
        if (gapTimer) clearTimeout(gapTimer);
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        replayBuffer.length = 0;
        replayBytes = 0;
        resetTurnState();
        const socket = ws;
        ws = null;
        if (socket) {
          const shut = () => {
            try {
              socket.close(1000, "client_close");
            } catch {
              // ignore close errors
            }
          };
          try {
            if (socket.readyState !== 1) return shut();
            // It answers with what is left and the bill, and leaves the closing to us.
            socket.send(JSON.stringify({ event: "end" }));
            const timer = setTimeout(shut, BILL_MS);
            socket.addEventListener("message", (ev: { data?: unknown }) => {
              if (typeof ev?.data !== "string" || !ev.data.includes('"session.end"')) return;
              clearTimeout(timer);
              shut();
            });
          } catch {
            shut();
          }
        }
      };

      const connect = () => {
        if (closed) return;
        // Runs over every try until one opens: a try may also just hang.
        giveUpTimer ??= setTimeout(() => {
          emit({ type: "error", direction, error: "ws_closed_unreachable" });
          close();
        }, giveUpMs);
        giveUpTimer.unref?.();
        // The owner's words are taken as said, because the owner names the prices: otherwise "eighteen five" arrives
        // as 185. The customer's are not, because that drops the question marks, and their questions come without
        // the words that would still mark them.
        const url = buildSttUrl(wsUrl, languageCode, { ...opts, mode: opts.mode ?? (direction === "stylist" ? "verbatim" : "codemix") });
        const protocols = apiKey ? [`api-subscription-key.${apiKey}`] : [];
        let socket: WebSocketLike;
        try {
          socket = createWebSocket(url, protocols);
        } catch {
          emit({ type: "error", direction, error: "ws_connect_failed" });
          scheduleReconnect();
          return;
        }
        ws = socket;
        finalIds.clear();
        openedAt = null;
        lastErrorCode = "";
        shortPause = false;
        sent.set(socket, { bytes: 0, seconds: 0 });

        socket.addEventListener("open", () => {
          if (closed || ws !== socket) return;
          openedAt = now();
          if (heldTimer) clearTimeout(heldTimer);
          heldTimer = setTimeout(stopGivingUp, Math.min(HELD_MS, giveUpMs / 6));
          heldTimer.unref?.();
          unansweredMs = 0;
          // What was said while connecting: the first words of the call, or those during a drop.
          pruneReplayBuffer(openedAt);
          for (const frame of replayBuffer) {
            sendSound(socket, frame.data);
          }
          clearKeepalive();
          keepaliveTimer = setInterval(() => {
            if (!closed && ws === socket && socket.readyState === 1) {
              socket.send(JSON.stringify({ event: "ping" }));
            }
          }, keepaliveMs);
          keepaliveTimer.unref?.();
        });

        socket.addEventListener("message", (ev: { data?: unknown }) => {
          bill(socket, ev?.data);
          if (closed || ws !== socket) return;
          handleServerMessage(ev?.data);
        });

        socket.addEventListener("error", () => {
          if (closed || ws !== socket) return;
          emit({ type: "error", direction, error: "ws_error" });
        });

        socket.addEventListener("close", (ev: { code?: number }) => {
          if (ws !== socket) return;
          clearKeepalive();
          if (heldTimer) clearTimeout(heldTimer);
          heldTimer = null;
          ws = null;
          if (closed) return;
          const code = typeof ev?.code === "number" ? ev.code : 0;
          if (openedAt !== null && now() - openedAt >= WORKED_AFTER_MS) refusals = 0;
          if (code === IDLE) {
            idle = true;
            stopGivingUp();
            resetTurnState();
            return;
          }
          const retryRefused = code === REFUSED && lastErrorCode !== BAD_KEY && refusals < refusedDelaysMs.length;
          if (retryRefused) return scheduleReconnect(refusedDelaysMs[refusals++]);
          if (code === REFUSED || FATAL_CLOSE_CODES.has(code)) {
            emit({ type: "error", direction, error: `ws_closed_${code}` });
            return;
          }
          scheduleReconnect();
        });
      };

      connect();

      return {
        sendAudio(pcm16: Buffer | Int16Array): void {
          if (closed) return;
          let buf = toPcmBuffer(pcm16);
          if (buf.length === 0) return;
          if (gapTimer) clearTimeout(gapTimer);
          gapTimer = setTimeout(() => {
            if (!closed && speechActive) endTurn();
          }, AUDIO_GAP_MS);
          gapTimer.unref?.();
          const rms = computeRms(buf);
          const ts = now();
          if (rms < QUIET_RMS) {
            const room = Math.max(0, quietTailBytes - quietBytesSent);
            const rest = buf.subarray(room);
            buf = buf.subarray(0, room);
            quietBytesSent += buf.length;
            // Exact digital silence, as of a muted microphone, holds no start of a word.
            if (rest.length) rms === 0 ? dropPreRoll() : holdBack(rest);
            if (!buf.length) return;
          } else {
            quietBytesSent = 0;
            for (const held of preRoll) {
              pushReplayBuffer(held, ts);
              if (ws) sendSound(ws, held);
            }
            dropPreRoll();
          }

          pushReplayBuffer(buf, ts);

          if (ws && ws.readyState === 1) {
            sendSound(ws, buf);
          } else if (idle) {
            idle = false;
            connect(); // sends what is buffered once open
          }

          // Track continuous speech duration locally (SPEC 7.2).
          const isSilent = rms < silenceRmsThreshold;
          if (rms >= SPEECH_RMS && ws?.readyState === 1) {
            if ((ws.bufferedAmount ?? 0) > SLOW_BYTES) {
              if (ts - saidSlowAt >= SAY_SLOW_EVERY_MS) {
                saidSlowAt = ts;
                emit({ type: "error", direction, error: "slow_upload" });
              }
            } else unansweredMs += (buf.length / BYTES_PER_SAMPLE / STT_SAMPLE_RATE) * 1000;
            if (unansweredMs >= deafAfterMs) {
              // A laptop that changed its Wi-Fi keeps a connection that goes nowhere. What was said is sent to a new one.
              deafAfterMs *= 2;
              unansweredMs = 0;
              const dead = ws;
              ws = null;
              clearKeepalive();
              resetTurnState();
              emit({ type: "reconnecting", direction });
              connect();
              try {
                dead.close(1000, "no answer");
              } catch {
                // it is gone
              }
              return;
            }
          }

          // The 6 s and 12 s are of speech without a real pause. Counted from any earlier sound, such as a click that
          // brought no words, they would cut the next sentence into pieces.
          if (!isSilent) lastLoudMs = ts;
          else if (speechActive && ts - lastLoudMs >= silenceDurationMs) {
            resetTurnState();
            setShortPause(false);
          }

          if (!speechActive) {
            if (!isSilent) {
              markSpeechStart(ts, false);
            }
            return;
          }

          const elapsed = ts - (speechStartMs ?? ts);
          if (elapsed >= hardCapMs) endTurn();
          else if (elapsed >= softFlushMs) setShortPause(true);
        },

        flush(): void {
          if (closed) return;
          endTurn();
        },

        close,
      };
    },
  };
}
