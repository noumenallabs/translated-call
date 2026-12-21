// Sarvam Saaras v4 Realtime Streaming STT provider (SPEC 7.2).
// Uses Node 22 global WebSocket with subprotocol auth so no `ws` dependency is needed.
// Privacy: never logs transcript text or raw audio.
import type { SttEvent, SttProvider, SttStream } from "./types.ts";

export const DEFAULT_SARVAM_STT_WS_URL = "wss://api.sarvam.ai/speech-to-text-realtime/ws";
export const STT_SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;
const MAX_AUDIO_FRAME_BYTES = 16000; // 500ms at 16kHz mono linear16 (Sarvam cap)
const DEFAULT_SOFT_FLUSH_MS = 6000;
const DEFAULT_PAUSE_FLUSH_MS = 250;
const DEFAULT_HARD_CAP_MS = 12000;
const DEFAULT_RECONNECT_DELAY_MS = 1000;
const DEFAULT_REPLAY_BUFFER_MS = 3000;
const DEFAULT_KEEPALIVE_MS = 25000;
const DEFAULT_SILENCE_RMS_THRESHOLD = 300;
const FATAL_CLOSE_CODES = new Set([1003, 4000]);

export type WebSocketLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (ev: any) => void): void;
};

export type CreateSarvamSttOptions = {
  apiKey: string;
  wsUrl?: string;
  model?: string;
  mode?: "transcribe" | "translate" | "verbatim" | "translit" | "codemix";
  streamType?: "fast" | "balanced" | "simulated";
  silenceDurationMs?: number;
  minSpeechDurationMs?: number;
  softFlushMs?: number;
  pauseFlushMs?: number;
  hardCapMs?: number;
  reconnectDelayMs?: number;
  replayBufferMs?: number;
  keepaliveMs?: number;
  silenceRmsThreshold?: number;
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
  url.searchParams.set("silence_duration_ms", String(opts.silenceDurationMs ?? 600));
  url.searchParams.set("min_speech_duration_ms", String(opts.minSpeechDurationMs ?? 250));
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
    replayBufferMs = DEFAULT_REPLAY_BUFFER_MS,
    keepaliveMs = DEFAULT_KEEPALIVE_MS,
    silenceRmsThreshold = DEFAULT_SILENCE_RMS_THRESHOLD,
    now = () => Date.now(),
    createWebSocket = (url, protocols) => new WebSocket(url, protocols) as unknown as WebSocketLike,
  } = opts;

  const maxReplayBytes = STT_SAMPLE_RATE * BYTES_PER_SAMPLE * Math.ceil(replayBufferMs / 1000);

  return {
    openStream({ direction, languageCode, onEvent }): SttStream {
      let ws: WebSocketLike | null = null;
      let closed = false;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
      let hardCapTimer: ReturnType<typeof setTimeout> | null = null;
      let replayBytes = 0;
      const replayBuffer: ReplayFrame[] = [];

      // Turn flush state (SPEC 7.2: 6s continuous speech -> flush on next >=250ms pause, 12s hard cap)
      let speechActive = false;
      let speechStartMs: number | null = null;
      let silenceStartMs: number | null = null;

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
        silenceStartMs = null;
        clearHardCapTimer();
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
        const copy = Buffer.from(data);
        replayBuffer.push({ ts, data: copy });
        replayBytes += copy.length;
        pruneReplayBuffer(ts);
      };

      const sendFlush = () => {
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ event: "flush" }));
        }
        resetTurnState();
      };

      const markSpeechStart = (ts: number, notify: boolean) => {
        if (speechActive) return;
        speechActive = true;
        speechStartMs = ts;
        silenceStartMs = null;
        clearHardCapTimer();
        hardCapTimer = setTimeout(() => {
          if (!closed && speechActive) {
            sendFlush();
          }
        }, hardCapMs);
        hardCapTimer.unref?.();
        if (notify) {
          emit({ type: "speech_start", direction });
        }
      };

      const clearKeepalive = () => {
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
      };

      const scheduleReconnect = () => {
        if (closed || reconnectTimer) return;
        emit({ type: "reconnecting", direction });
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!closed) connect(true);
        }, reconnectDelayMs);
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
        if (ev === "vad.speech_start") {
          markSpeechStart(now(), true);
        } else if (ev === "vad.speech_end") {
          resetTurnState();
          emit({ type: "speech_end", direction });
        } else if (ev === "transcript.partial" && typeof msg.text === "string") {
          emit({ type: "partial", direction, text: msg.text });
        } else if (ev === "transcript.final" && typeof msg.text === "string") {
          resetTurnState();
          // Avoid replaying audio that already produced a final transcript if the socket drops next.
          replayBuffer.length = 0;
          replayBytes = 0;
          emit({ type: "final", direction, text: msg.text });
        } else if (ev === "error") {
          // Expose only error code / fatal marker, never transcript text.
          const code = typeof msg.code === "string" ? msg.code : "stt_error";
          emit({ type: "error", direction, error: code });
        }
      };

      const connect = (isReconnect: boolean) => {
        if (closed) return;
        const url = buildSttUrl(wsUrl, languageCode, opts);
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

        socket.addEventListener("open", () => {
          if (closed || ws !== socket) return;
          if (isReconnect) {
            pruneReplayBuffer(now());
            for (const frame of replayBuffer) {
              sendAudioFrame(socket, frame.data);
            }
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
          ws = null;
          if (closed) return;
          const code = typeof ev?.code === "number" ? ev.code : 0;
          if (FATAL_CLOSE_CODES.has(code)) {
            emit({ type: "error", direction, error: `ws_closed_${code}` });
            return;
          }
          scheduleReconnect();
        });
      };

      connect(false);

      return {
        sendAudio(pcm16: Buffer | Int16Array): void {
          if (closed) return;
          const buf = toPcmBuffer(pcm16);
          if (buf.length === 0) return;

          const ts = now();
          pushReplayBuffer(buf, ts);

          if (ws && ws.readyState === 1) {
            sendAudioFrame(ws, buf);
          }

          // Track continuous speech duration & pause flush locally as a safety net (SPEC 7.2).
          const rms = computeRms(buf);
          const isSilent = rms < silenceRmsThreshold;

          if (!speechActive) {
            if (!isSilent) {
              markSpeechStart(ts, false);
            }
            return;
          }

          const elapsed = ts - (speechStartMs ?? ts);
          if (elapsed >= hardCapMs) {
            sendFlush();
            return;
          }

          if (elapsed >= softFlushMs) {
            if (isSilent) {
              if (silenceStartMs === null) {
                silenceStartMs = ts;
              } else if (ts - silenceStartMs >= pauseFlushMs) {
                sendFlush();
              }
            } else {
              silenceStartMs = null;
            }
          } else {
            silenceStartMs = null;
          }
        },

        flush(): void {
          if (closed) return;
          sendFlush();
        },

        close(): void {
          if (closed) return;
          closed = true;
          clearKeepalive();
          clearHardCapTimer();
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
            try {
              if (socket.readyState === 1) {
                socket.send(JSON.stringify({ event: "end" }));
              }
              socket.close(1000, "client_close");
            } catch {
              // ignore close errors
            }
          }
        },
      };
    },
  };
}
