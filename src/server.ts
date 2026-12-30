import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import type { ComputerReport } from "./computer.ts";
import { sarvamTranslators } from "./candidates/sarvam.ts";
import { loadEnginesConfig, loadSarvamConfig, loadConfig, renderTemplate, type AppConfig } from "./config.ts";
import { CUSTOMER_LANGS, greetingFor, LANGS, OWNER_LANGS } from "./languages.ts";
import { createLocalNotes } from "./local-notes.ts";
import { handleNote, MAX_NOTE_BYTES, NoteSchema, type NoteResult } from "./note.ts";
import { PREMIUM_MODEL } from "./engine-policy.ts";
import {
  CallSession,
  SARVAM_MODEL,
  type ClientMessage,
  type ServerEvent,
} from "./session.ts";
import { createGeminiLiveTranslator, GEMINI_LIVE_MODELS, type LiveTranslator } from "./vendors/gemini-live.ts";
import { createGeminiTtsProvider } from "./vendors/gemini-tts.ts";
import { createMockVendors } from "./vendors/mock.ts";
import type { SttEvent } from "./vendors/types.ts";
import { createSarvamTranscriber, type Transcriber } from "./vendors/sarvam-file-stt.ts";
import { createSarvamSttProvider } from "./vendors/sarvam-stt.ts";
import { withLocalPhrases } from "./vendors/local-phrases.ts";
import { createSarvamTtsProvider, DEFAULT_TTS_MODEL } from "./vendors/sarvam-tts.ts";
import { createTranslator } from "./vendors/translator.ts";
import type {
  SttProvider,
  TranslatorService,
  TtsProvider,
} from "./vendors/types.ts";

const MAX_WS_PAYLOAD_BYTES = 256 * 1024;

type AudioStats = Record<"stylist" | "shopper", { chunks: number; ms: number; peak: number; rmsSum: number; rates: number[]; maxGapMs: number; lastAt: number }>;
const newAudioStats = (): AudioStats => ({
  stylist: { chunks: 0, ms: 0, peak: 0, rmsSum: 0, rates: [], maxGapMs: 0, lastAt: 0 },
  shopper: { chunks: 0, ms: 0, peak: 0, rmsSum: 0, rates: [], maxGapMs: 0, lastAt: 0 },
});

/** What came of that audio, per side: what the speech service made of it and what was spoken. Counts only, no words. */
type HeardStats = { speech: number; partials: number; finals: number; chars: number; langs: string[]; errors: number; saidChars: number; voiceMs: number };
const newHeardSide = (): HeardStats => ({ speech: 0, partials: 0, finals: 0, chars: 0, langs: [], errors: 0, saidChars: 0, voiceMs: 0 });
const newHeardStats = () => ({ stylist: newHeardSide(), shopper: newHeardSide() });

function countHeard(s: HeardStats, ev: SttEvent): void {
  if (ev.type === "speech_start") s.speech++;
  else if (ev.type === "partial") s.partials++;
  else if (ev.type === "error" || ev.type === "reconnecting") s.errors++;
  else if (ev.type === "final") {
    s.finals++;
    s.chars += ev.text?.length ?? 0;
    if (ev.language && !s.langs.includes(ev.language)) s.langs.push(ev.language);
  }
}

/** Counts and levels of the audio the extension sends, per side. No audio is kept. */
function countAudio(stats: AudioStats, msg: { direction: "stylist" | "shopper"; sampleRate?: number; pcmBase64?: string }): void {
  const s = stats[msg.direction];
  if (!s || !msg.pcmBase64) return;
  const pcm = Buffer.from(msg.pcmBase64, "base64");
  const n = Math.floor(pcm.length / 2);
  if (!n) return;
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2) / 32768;
    peak = Math.max(peak, Math.abs(v));
    sum += v * v;
  }
  const rate = msg.sampleRate ?? 16000;
  if (!s.rates.includes(rate)) s.rates.push(rate);
  const now = Date.now();
  if (s.lastAt) s.maxGapMs = Math.max(s.maxGapMs, now - s.lastAt);
  s.lastAt = now;
  s.chunks++;
  s.ms += Math.round((n / rate) * 1000);
  s.peak = Math.max(s.peak, Math.round(peak * 1000) / 1000);
  s.rmsSum += Math.sqrt(sum / n);
}

/** Appends one line of the extension's diagnostics to debug.jsonl in the metrics folder (or the working folder). */
// The page's diagnostics are counts and levels, a few hundred bytes every 2 s. Anything larger is not
// written, and a full file becomes the old one, in place of the one before it, so it can't fill the disk.
const DEBUG_LINE_BYTES = 8_000;
const DEBUG_FILE_BYTES = 20_000_000;

function writeDebug(metricsDir: string, stats: Record<string, unknown>): void {
  try {
    const dir = metricsDir || ".";
    const file = join(dir, "debug.jsonl");
    // WhatsApp's own id for the call could lead back to it, and who it is with is their name and number. Nothing here
    // needs either, and an extension that sends them is not to be trusted to have left them out.
    const call = stats.call && typeof stats.call === "object" ? { ...stats.call, id: undefined, peer: undefined } : undefined;
    const line = JSON.stringify({ ts: new Date().toISOString(), ...stats, call }) + "\n";
    if (Buffer.byteLength(line) > DEBUG_LINE_BYTES) return;
    mkdirSync(dir, { recursive: true });
    if (existsSync(file) && statSync(file).size > DEBUG_FILE_BYTES) renameSync(file, join(dir, "debug.old.jsonl"));
    appendFileSync(file, line);
  } catch {
    // diagnostics only
  }
}

/** What the program answers at its own address, by which a second one knows it. */
const RUNNING = "Call translation is running.\n";

/** Our extension. `key` in extension/manifest.json fixes this id, and a web page can't fake its origin. */
export const EXTENSION_ORIGIN = "chrome-extension://klhghhmbmphpcbkaajfojcckhaaciffi";

const ClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping"), ts: z.number().optional() }),
  z.object({
    type: z.literal("call.start"),
    captions: z.boolean().optional(),
    audioStreamId: z.uuid().optional(),
    parentCallId: z.string().min(1).max(64).optional(),
    shopperName: z.string().max(80).optional(),
    shopperGender: z.enum(["female", "male"]).optional(),
    stylistGender: z.enum(["female", "male"]).optional(),
    model: z.enum([...GEMINI_LIVE_MODELS, SARVAM_MODEL]).optional(),
    pair: z
      .object({
        shopper: z.enum(CUSTOMER_LANGS).optional(),
        stylist: z.enum(OWNER_LANGS).optional(),
      })
      .optional(),
    context: z
      .array(
        z.object({
          role: z.enum(["shopper", "stylist"]),
          lang: z.enum(LANGS),
          text: z.string().max(1000),
        }),
      )
      .max(3)
      .optional(),
  }),
  z.object({
    type: z.literal("call.greet"),
    shopperName: z.string().max(80).optional(),
  }),
  z.object({ type: z.literal("call.greeting_done") }),
  z.object({ type: z.literal("call.captions"), on: z.boolean() }),
  z.object({ type: z.literal("call.repeat") }),
  // Asked for by the popup where translation runs on this computer.
  z.object({ type: z.literal("computer.status") }),
  z.object({ type: z.literal("call.pause"), paused: z.boolean().optional() }),
  z.object({ type: z.literal("call.stop_voice") }),
  z.object({ type: z.literal("call.end") }),
  // Diagnostics from the extension: counts and levels only, never audio or words. Written to debug.jsonl.
  z.object({ type: z.literal("client.debug"), stats: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal("call.duck_original"), enabled: z.boolean() }),
  z.object({
    type: z.literal("audio.chunk"),
    direction: z.enum(["shopper", "stylist"]),
    seq: z.number().int().nonnegative(),
    sampleRate: z.number().int().positive().max(48000),
    pcmBase64: z.string().max(200_000),
    codec: z.string().max(32).optional(),
  }),
  z.object({
    type: z.literal("demo.inject"),
    direction: z.enum(["shopper", "stylist"]),
    text: z.string().min(1).max(1000),
    final: z.boolean().optional(),
  }),
]);

export type VendorBundle = {
  stt: SttProvider;
  tts: TtsProvider;
  translator: TranslatorService;
  live?: LiveTranslator;
  /** Speech to text for voice messages. Without it they can't be translated. */
  transcribe?: Transcriber;
  /** False when stt and translator are absent and only `live` translates. */
  pipeline?: boolean;
  tiers?: boolean;
  /** Models in the popup's list that can't be chosen with the keys given. */
  noKey?: string[];
  /** Only where translation runs on this computer: what it is using of it. */
  computer?: () => ComputerReport;
};

/** What one connection works with. On the owner's computer there is one for all; a hosted server has one per client. */
export type Seat = {
  vendors: VendorBundle;
  store: AppConfig["store"];
  metricsDir: string;
  sharesWithGoogle: boolean;
  /** Each message before it is handled: changed, or dropped with null. */
  allow?: (message: ClientMessage) => ClientMessage | null;
  onEvent?: (event: ServerEvent) => void;
};

export type GatewayServerOptions = {
  config?: AppConfig;
  vendors?: VendorBundle;
  /** Set for a hosted server: it asks a new connection who it is, and turns it away by returning null. */
  hosted?: {
    admit: (ws: WebSocket) => Promise<Seat | null>;
    /** Where to listen. Without `hosted` it is this computer only. */
    host: string;
    origins: string[];
  };
};

export type GatewayServerHandle = {
  server: Server;
  wss: WebSocketServer;
  config: AppConfig;
  start: () => Promise<{ port: number }>;
  close: () => Promise<void>;
};

/** Only our extension, and only from this computer without a proxy or tunnel in between. */
function isOurExtension(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress ?? "";
  const loopback = address === "::1" || /^(::ffff:)?127\./.test(address);
  const proxied = "forwarded" in req.headers || "x-forwarded-for" in req.headers;
  return loopback && !proxied && req.headers.origin === EXTENSION_ORIGIN;
}

export function buildDefaultVendors(config: AppConfig): VendorBundle {
  if (config.mockMode) {
    const mock = createMockVendors();
    return {
      stt: mock.stt,
      tts: mock.tts,
      transcribe: async ({ direction }) => (direction === "stylist" ? "Yes, we have it in green." : "इसकी कीमत कितनी है?"),
      translator: createTranslator({
        primary: mock.primaryTranslator,
        fallback: mock.fallbackTranslator,
        timeoutMs: config.translatorTimeoutMs,
        storeWords: config.store.storeWords,
      }),
    };
  }

  if (!config.sarvamApiKey && config.geminiLive) {
    const absent = (): never => {
      throw new Error("no_pipeline_without_sarvam");
    };
    const nameless = new Set(CUSTOMER_LANGS.map((lang) => renderTemplate(greetingFor(lang, { sharesWithGoogle: true, promiseNothingKept: false }), {})));
    return {
      pipeline: false,
      noKey: [SARVAM_MODEL],
      stt: { openStream: absent },
      translator: { translate: absent },
      tts: createGeminiTtsProvider({
        apiKey: config.geminiLive.apiKey,
        model: config.geminiLive.ttsModel,
        cacheDir: "cache/notices",
        // Only greetings with no name in them.
        mayStore: (text) => nameless.has(text),
      }),
      live: createGeminiLiveTranslator(config.geminiLive),
    };
  }

  if (!config.sarvamApiKey) {
    throw new Error(
      "No key found. Put SARVAM_API_KEY or GEMINI_API_KEY in the .env file and start again.",
    );
  }

  // Choosing Sarvam means Sarvam does every step, whatever other keys are set.
  return {
    stt: createSarvamSttProvider({ apiKey: config.sarvamApiKey }),
    transcribe: createSarvamTranscriber({ apiKey: config.sarvamApiKey }),
    tts: createSarvamTtsProvider({ apiKey: config.sarvamApiKey }),
    live: config.geminiLive && createGeminiLiveTranslator(config.geminiLive),
    noKey: config.geminiLive ? [] : [...GEMINI_LIVE_MODELS],
    translator: createTranslator({
      ...sarvamTranslators(config.sarvamApiKey),
      timeoutMs: config.translatorTimeoutMs,
      storeWords: config.store.storeWords,
    }),
  };
}

function safeSendWs(ws: WebSocket, event: ServerEvent): void {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(event));
  } catch {
    // ignore send error on closing socket
  }
}

/** The Python that `npm run setup:local` sets up. */
function localPython(): string {
  return process.platform === "win32" ? "cache/hybrid/venv/Scripts/python.exe" : "cache/hybrid/venv/bin/python";
}

export function createGatewayServer(
  opts: GatewayServerOptions = {},
): GatewayServerHandle {
  const config = opts.config ?? loadConfig();
  const { hosted } = opts;
  // A hosted server makes these per client, when their key has been checked.
  const own = hosted ? null : (opts.vendors ?? buildDefaultVendors(config));
  const approved = process.env.LOCAL_PHRASE_IDS;
  if (own && !opts.vendors && !config.mockMode && own.tts.name === DEFAULT_TTS_MODEL && approved) {
    own.tts = withLocalPhrases(own.tts, "cache/local-phrases", approved);
  }

  // Voice messages worked out on this computer. Nothing is loaded until one asks for it.
  const localNotes = createLocalNotes(process.env.LOCAL_MODELS || "cache/hybrid", process.env.LOCAL_PYTHON || localPython());

  const activeCallSessions = new Set<CallSession>();
  const activeSockets = new Set<WebSocket>();

  /** A voice message from our extension. Only on the owner's computer: a hosted server has no way to take one yet. */
  async function note(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const type = { "Content-Type": "application/json; charset=utf-8" };
    const answer = (status: number, body: NoteResult) => {
      if (!res.headersSent) res.writeHead(status, type);
      res.end(JSON.stringify(body));
    };
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      // Read to the end all the same, or the answer is lost with the connection.
      if (size <= MAX_NOTE_BYTES) chunks.push(chunk);
    }
    if (size > MAX_NOTE_BYTES) return answer(413, { ok: false, code: "too_long" });
    let parsed;
    try {
      parsed = NoteSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      return answer(400, { ok: false, code: "failed" });
    }
    if (!parsed.success) return answer(400, { ok: false, code: "failed" });
    // Sent ahead: Chrome stops an extension worker that waits over 30 s for the start of an answer.
    res.writeHead(200, type);
    res.flushHeaders();
    answer(200, await handleNote(parsed.data, own!, config.store, localNotes));
  }

  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/note") {
      if (!own || !isOurExtension(req)) return void res.writeHead(403).end();
      return void note(req, res).catch(() => res.destroy());
    }
    const found = req.method === "GET" && req.url === "/";
    res.writeHead(found ? 200 : 404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(found ? RUNNING : "Not found\n");
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {}); // a client that hangs up early must not stop the server
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
    if (req.url !== "/ws") return refuse("404 Not Found");
    // Over the internet the origin only keeps web pages out: any program can send it. The access key is the check.
    const allowed = hosted ? hosted.origins.includes(req.headers.origin ?? "") : isOurExtension(req);
    if (!allowed) return refuse("403 Forbidden");
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket) => {
    activeSockets.add(ws);
    ws.on("close", () => activeSockets.delete(ws));
    ws.on("error", () => activeSockets.delete(ws));
    if (own) {
      const { store, metricsDir, sharesWithGoogle } = config;
      return serve(ws, { vendors: own, store, metricsDir, sharesWithGoogle });
    }
    void hosted!.admit(ws).then((seat) => {
      if (seat && ws.readyState === ws.OPEN) serve(ws, seat);
    });
  });

  function serve(ws: WebSocket, seat: Seat): void {
    const { vendors } = seat;
    let audioStats = newAudioStats();
    let heardStats = newHeardStats();
    const stt: VendorBundle["stt"] = {
      ...vendors.stt,
      openStream: (o) => vendors.stt.openStream({ ...o, onEvent: (ev) => { countHeard(heardStats[o.direction], ev); o.onEvent(ev); } }),
    };

    const session = new CallSession({
      store: seat.store,
      mockMode: config.mockMode,
      stt,
      tts: vendors.tts,
      translator: vendors.translator,
      live: vendors.live,
      pipeline: vendors.pipeline,
      tiers: vendors.tiers,
      callLimits: config.callLimits,
      sharesWithGoogle: seat.sharesWithGoogle,
      metricsDir: seat.metricsDir || undefined,
      promiseNothingKept: config.promiseNothingKept,
      emit: (event) => {
        if (event.type === "turn.final") heardStats[event.direction].saidChars += event.translatedText.length;
        // A voice goes to the listener; it is counted with the side whose line it is.
        else if (event.type === "tts.audio") heardStats[event.direction === "shopper" ? "stylist" : "shopper"].voiceMs += Math.round((Buffer.byteLength(event.pcmBase64, "base64") / 2 / event.sampleRate) * 1000);
        seat.onEvent?.(event);
        safeSendWs(ws, event);
      },
    });
    activeCallSessions.add(session);

    safeSendWs(ws, {
      type: "session.ready",
      mockMode: config.mockMode,
      storeId: seat.store.storeId,
      version: config.version,
      pair: seat.store.pair,
      ...(vendors.tiers && { tiers: true }),
      ...(vendors.computer && { local: true }),
      ...(vendors.noKey?.length && { noKey: vendors.noKey }),
      ...(vendors.pipeline === false && {
        unavailable: CUSTOMER_LANGS.filter((lang) => !vendors.live!.supports("en", lang)),
      }),
    });
    safeSendWs(ws, {
      type: "state",
      ...session.getState(),
    });

    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(data.toString("utf8"));
      } catch {
        safeSendWs(ws, {
          type: "notice",
          level: "warn",
          code: "invalid_message",
          message: "Invalid JSON message.",
        });
        return;
      }

      const parsed = ClientMessageSchema.safeParse(rawJson);
      if (!parsed.success) {
        safeSendWs(ws, {
          type: "notice",
          level: "warn",
          code: "invalid_message",
          message: "Unsupported or malformed message.",
        });
        return;
      }

      if (parsed.data.type === "computer.status") {
        if (vendors.computer) safeSendWs(ws, { type: "computer.status", ...vendors.computer() });
        return;
      }

      const message = seat.allow ? seat.allow(parsed.data as ClientMessage) : (parsed.data as ClientMessage);
      if (!message) return;
      if (vendors.tiers && message.type === "call.start" &&
          [...activeCallSessions].some(other => other !== session && other.getState().callActive)) {
        safeSendWs(ws, { type: "notice", level: "error", code: "call_busy", message: "Another call is active." });
        return;
      }
      if (parsed.data.type === "client.debug") {
        writeDebug(seat.metricsDir, { ...parsed.data.stats, server: { audio: audioStats, live: session.takeLiveStats(), heard: heardStats } });
        audioStats = newAudioStats();
        heardStats = newHeardStats();
        return;
      }
      if (parsed.data.type === "audio.chunk") countAudio(audioStats, parsed.data);
      void session.handleMessage(message);
    });

    const cleanup = () => {
      activeCallSessions.delete(session);
      void session.dispose();
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  return {
    server,
    wss,
    config,
    start: () =>
      new Promise((resolvePromise, reject) => {
        server.once("error", reject);
        server.listen(config.port, hosted?.host ?? "127.0.0.1", () => {
          server.off("error", reject);
          const addr = server.address();
          const port =
            addr && typeof addr === "object" ? addr.port : config.port;
          resolvePromise({ port });
        });
      }),
    close: async () => {
      localNotes.close();
      for (const s of activeCallSessions) {
        await s.dispose();
      }
      activeCallSessions.clear();
      for (const ws of activeSockets) {
        try {
          ws.close(1001, "Server shutting down");
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      await new Promise<void>((resolvePromise) => {
        wss.close(() => {
          server.close(() => resolvePromise());
        });
      });
    },
  };
}

async function main(): Promise<void> {
  const sarvamOnly = process.argv.includes("--sarvam-only");
  const tiers = process.argv.includes("--engines");
  const hybrid = tiers || process.argv.includes("--hybrid");
  if ((sarvamOnly && hybrid) || (tiers && process.argv.includes("--hybrid"))) {
    throw Error("Choose one of --sarvam-only, --hybrid and --engines.");
  }
  const config = tiers ? loadEnginesConfig() : sarvamOnly || hybrid ? loadSarvamConfig() : loadConfig();
  const local = hybrid ? await (async () => {
    if (!config.sarvamApiKey) throw Error("SARVAM_API_KEY is required for local calls.");
    return (await import("./hybrid.ts")).hybridVendors(
      process.env.LOCAL_MODELS || "cache/hybrid", process.env.LOCAL_PYTHON || localPython(),
      createSarvamTtsProvider({ apiKey: config.sarvamApiKey }),
      config.translatorTimeoutMs, process.env.LOCAL_PHRASE_IDS,
    );
  })() : undefined;
  let vendors: VendorBundle | undefined = local?.vendors;
  if (tiers) {
    if (!local || !config.geminiLive) throw Error("Both local and Premium providers are required for dual-engine calls.");
    vendors = {
      ...local.vendors,
      tiers: true,
      live: createGeminiLiveTranslator({ ...config.geminiLive, allowModelFallback: false }),
      noKey: GEMINI_LIVE_MODELS.filter(model => model !== PREMIUM_MODEL),
    };
  }
  const gateway = createGatewayServer({ config, vendors });
  if (local) process.once("exit", local.close);
  const { port } = await gateway.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ event: "server_stopping", signal }));
    local?.close();
    await gateway.close();
    if (!local) process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  // Privacy: never log keys, transcripts or names.
  console.log(
    JSON.stringify({
      event: "server_started",
      sarvamOnly,
      tiers,
      hybrid,
      port,
      storeId: gateway.config.store.storeId,
      mockMode: gateway.config.mockMode,
      version: gateway.config.version,
    }),
  );
  if (hybrid) console.log("This is an experimental local mode. Do not use it for customer calls yet.");
  console.log("Call translation is running. Leave this window open while you make calls.");
}

/** Whether this file was started, also through a linked folder: without that it would end at once and say nothing. */
function isStarted(): boolean {
  const path = process.argv[1];
  if (!path) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolve(path))).href;
  } catch {
    return false;
  }
}

/** The extension looks for the program at this port alone. */
export async function whyPortIsTaken(port: number): Promise<string> {
  const ours = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })
    .then((res) => res.text())
    .then((text) => text === RUNNING, () => false);
  return ours
    ? "Call translation is already running in another window."
    : `Another program on this computer uses port ${port}. Close it, then start this again.`;
}

if (isStarted()) {
  main().catch(async (err: NodeJS.ErrnoException & { port?: number }) => {
    const why = err?.code === "EADDRINUSE" ? await whyPortIsTaken(err.port ?? 8080) : err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: "server_fatal", error: why }));
    process.exit(1);
  });
}
