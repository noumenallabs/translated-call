import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { extname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { claude } from "./candidates/claude.ts";
import { gemini } from "./candidates/gemini.ts";
import { sarvamChat, sarvamTranslate } from "./candidates/sarvam.ts";
import type { Candidate } from "./candidates/types.ts";
import {
  loadConfig,
  toPublicStoreInfo,
  type AppConfig,
} from "./config.ts";
import { CUSTOMER_LANGS, DEFAULT_VOICES, LANGS, OWNER_LANGS } from "./languages.ts";
import { appendMetricsJsonl, type CallMetrics } from "./metrics.ts";
import {
  CallSession,
  type ClientMessage,
  type ServerEvent,
} from "./session.ts";
import { createGeminiLiveTranslator, type LiveTranslator } from "./vendors/gemini-live.ts";
import { createMockVendors } from "./vendors/mock.ts";
import { createSarvamSttProvider } from "./vendors/sarvam-stt.ts";
import { createSarvamTtsProvider } from "./vendors/sarvam-tts.ts";
import { createTranslator } from "./vendors/translator.ts";
import type {
  SttProvider,
  TranslatorService,
  TtsProvider,
} from "./vendors/types.ts";

const SESSION_COOKIE_NAME = "tc_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_WS_PAYLOAD_BYTES = 256 * 1024;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

const AuthBodySchema = z.object({
  token: z.string().min(1),
  pin: z.string().min(1),
});

// Strict whitelist of non-PII metric fields only (SPEC 10), matching src/metrics.ts.
const CallMetricsBodySchema = z
  .object({
    type: z.literal("call").default("call"),
    callId: z.string().min(1).max(64),
    parentCallId: z.string().min(1).max(64).optional(),
    storeId: z.string().min(1).max(64),
    startMs: z.number().nonnegative(),
    endMs: z.number().nonnegative(),
    pair: z.string().min(1).max(32),
    turns: z.number().int().nonnegative(),
    p50DelayMs: z.number().nonnegative(),
    p95DelayMs: z.number().nonnegative(),
    numberFlags: z.number().int().nonnegative(),
    failedTurns: z.number().int().nonnegative(),
    loopDrops: z.number().int().nonnegative(),
  })
  .strip();

const ClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping"), ts: z.number().optional() }),
  z.object({
    type: z.literal("call.start"),
    parentCallId: z.string().min(1).max(64).optional(),
    shopperName: z.string().max(80).optional(),
    shopperGender: z.enum(["female", "male"]).optional(),
    stylistGender: z.enum(["female", "male"]).optional(),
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
  z.object({ type: z.literal("call.repeat") }),
  z.object({ type: z.literal("call.pause"), paused: z.boolean().optional() }),
  z.object({ type: z.literal("call.stop_voice") }),
  z.object({ type: z.literal("call.end") }),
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
};

export type GatewayServerOptions = {
  config?: AppConfig;
  publicDir?: string;
  vendors?: VendorBundle;
};

export type GatewayServerHandle = {
  server: Server;
  wss: WebSocketServer;
  config: AppConfig;
  start: () => Promise<{ port: number }>;
  close: () => Promise<void>;
};

function timingSafeEqualsString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    // Compare against itself to keep branch timing balanced
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function parseCookies(header: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      map.set(key, decodeURIComponent(val));
    } catch {
      map.set(key, val);
    }
  }
  return map;
}

function extractSessionToken(req: IncomingMessage, url: URL): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const xToken = req.headers["x-session-token"];
  if (typeof xToken === "string" && xToken.trim()) {
    return xToken.trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  const fromCookie = cookies.get(SESSION_COOKIE_NAME);
  if (fromCookie) return fromCookie;

  // Query param supported for WS clients that cannot attach custom headers
  if (url.pathname === "/ws") {
    const fromQuery = url.searchParams.get("session")?.trim();
    if (fromQuery) return fromQuery;
  }
  return null;
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  applySecurityHeaders(res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(raw));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", () => reject(new Error("read_error")));
  });
}

function pickPrimaryCandidate(): Candidate {
  // Prefer low-latency LLM candidates with written credentials; fall back to Sarvam chat/translate.
  if (gemini.unavailable() === null) return gemini;
  if (claude.unavailable() === null) return claude;
  if (sarvamChat.unavailable() === null) return sarvamChat;
  return sarvamTranslate;
}

function buildDefaultVendors(config: AppConfig): VendorBundle {
  if (config.mockMode) {
    const mock = createMockVendors();
    return {
      stt: mock.stt,
      tts: mock.tts,
      translator: createTranslator({
        primary: mock.primaryTranslator,
        fallback: mock.fallbackTranslator,
        timeoutMs: config.translatorTimeoutMs,
        storeWords: config.store.storeWords,
      }),
    };
  }

  if (!config.sarvamApiKey) {
    throw new Error(
      "SARVAM_API_KEY is required when MOCK_MODE is off (or set ALLOW_MOCK_FALLBACK=1 / MOCK_MODE=1).",
    );
  }

  const primary = pickPrimaryCandidate();
  return {
    stt: createSarvamSttProvider({ apiKey: config.sarvamApiKey }),
    tts: createSarvamTtsProvider({ apiKey: config.sarvamApiKey }),
    live: config.geminiLive && createGeminiLiveTranslator(config.geminiLive),
    translator: createTranslator({
      primary,
      fallback: sarvamTranslate,
      timeoutMs: config.translatorTimeoutMs,
      storeWords: config.store.storeWords,
    }),
  };
}

function isSecureRequest(req: IncomingMessage): boolean {
  const proto = req.headers["x-forwarded-proto"];
  if (typeof proto === "string" && proto.split(",")[0]?.trim() === "https") {
    return true;
  }
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function safeSendWs(ws: WebSocket, event: ServerEvent): void {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(event));
  } catch {
    // ignore send error on closing socket
  }
}

export function createGatewayServer(
  opts: GatewayServerOptions = {},
): GatewayServerHandle {
  const config = opts.config ?? loadConfig();
  const publicDir = resolve(opts.publicDir ?? "public");
  const vendors = opts.vendors ?? buildDefaultVendors(config);

  const sessions = new Map<string, number>(); // token -> expiresAtMs
  const activeCallSessions = new Set<CallSession>();
  const activeSockets = new Set<WebSocket>();
  const savedCallIds = new Set<string>();
  const authFailures = new Map<string, { count: number; resetAt: number }>();

  const AUTH_MAX_FAILURES = 10;
  const AUTH_WINDOW_MS = 5 * 60 * 1000;
  const MAX_AUTH_FAILURE_KEYS = 2000;
  const MAX_SAVED_CALL_IDS = 1000;
  const trustProxy = Boolean(process.env.K_SERVICE) || process.env.TRUST_PROXY === "1";

  function markCallIdSaved(callId: string): void {
    if (!callId) return;
    if (savedCallIds.has(callId)) return;
    if (savedCallIds.size >= MAX_SAVED_CALL_IDS) {
      const oldest = savedCallIds.values().next().value;
      if (oldest) savedCallIds.delete(oldest);
    }
    savedCallIds.add(callId);
  }

  function pruneAuthFailures(now = Date.now()): void {
    for (const [k, v] of authFailures.entries()) {
      if (v.resetAt <= now) authFailures.delete(k);
    }
    while (authFailures.size >= MAX_AUTH_FAILURE_KEYS) {
      const oldest = authFailures.keys().next().value;
      if (!oldest) break;
      authFailures.delete(oldest);
    }
  }

  function getClientKey(req: IncomingMessage): string {
    if (trustProxy) {
      const fwd = req.headers["x-forwarded-for"];
      if (typeof fwd === "string" && fwd.trim()) {
        // Cloud Run / proxy appends the real client IP last; ignore earlier client-controlled entries.
        const parts = fwd.split(",").map((p) => p.trim()).filter(Boolean);
        if (parts.length > 0) return parts[parts.length - 1]!;
      }
    }
    return req.socket.remoteAddress || "unknown";
  }

  function checkAuthRateLimit(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const entry = authFailures.get(key);
    if (!entry || entry.resetAt <= now) {
      if (entry) authFailures.delete(key);
      return { allowed: true, retryAfterSec: 0 };
    }
    if (entry.count >= AUTH_MAX_FAILURES) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  function recordAuthFailure(key: string): void {
    const now = Date.now();
    const entry = authFailures.get(key);
    if (!entry || entry.resetAt <= now) {
      pruneAuthFailures(now);
      authFailures.set(key, { count: 1, resetAt: now + AUTH_WINDOW_MS });
      return;
    }
    entry.count += 1;
  }

  function clearAuthFailures(key: string): void {
    authFailures.delete(key);
  }

  function pruneExpiredSessions(): void {
    const now = Date.now();
    for (const [token, expiresAt] of sessions.entries()) {
      if (expiresAt <= now) sessions.delete(token);
    }
  }

  function createSession(): string {
    pruneExpiredSessions();
    const token = randomBytes(32).toString("hex");
    sessions.set(token, Date.now() + SESSION_TTL_MS);
    return token;
  }

  function isValidSession(token: string | null): boolean {
    if (!token) return false;
    const expiresAt = sessions.get(token);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      sessions.delete(token);
      return false;
    }
    return true;
  }

  function serveStatic(res: ServerResponse, relPath: string): void {
    const normalizedRel = relPath === "/" ? "index.html" : relPath.replace(/^\/+/, "");
    const candidatePath = resolve(publicDir, normalizedRel);

    // Strictly block path traversal outside publicDir.
    if (
      candidatePath !== publicDir &&
      !candidatePath.startsWith(publicDir + sep)
    ) {
      sendJson(res, 403, { ok: false, error: "Forbidden" });
      return;
    }

    if (!existsSync(candidatePath) || !statSync(candidatePath).isFile()) {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }

    const ext = extname(candidatePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const data = readFileSync(candidatePath);
    applySecurityHeaders(res);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=300",
    });
    res.end(data);
  }

  const server = createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    let url: URL;
    try {
      url = new URL(rawUrl, `http://${req.headers.host ?? "localhost"}`);
    } catch {
      sendJson(res, 400, { ok: false, error: "Bad request" });
      return;
    }

    // 1. Health check (no auth required)
    if (method === "GET" && url.pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        mockMode: config.mockMode,
        version: config.version,
      });
      return;
    }

    // 2. Auth endpoint (per-store link token + 6-digit PIN)
    if (method === "POST" && url.pathname === "/api/auth") {
      const clientKey = getClientKey(req);
      const limit = checkAuthRateLimit(clientKey);
      if (!limit.allowed) {
        sendJson(
          res,
          429,
          { ok: false, error: "Too many failed attempts. Please wait and try again." },
          { "Retry-After": String(limit.retryAfterSec) },
        );
        return;
      }

      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, {
          ok: false,
          error: "Invalid request body",
        });
        return;
      }

      const parsed = AuthBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, { ok: false, error: "Token and 6-digit PIN are required." });
        return;
      }

      const tokenOk = timingSafeEqualsString(
        parsed.data.token.trim(),
        config.storeLinkToken,
      );
      const pinOk = timingSafeEqualsString(
        parsed.data.pin.trim(),
        config.storePin,
      );

      if (!tokenOk || !pinOk) {
        recordAuthFailure(clientKey);
        sendJson(res, 401, { ok: false, error: "Invalid store link or PIN." });
        return;
      }

      clearAuthFailures(clientKey);
      const sessionToken = createSession();
      const secureFlag = isSecureRequest(req) ? "; Secure" : "";
      const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureFlag}`;

      sendJson(
        res,
        200,
        {
          ok: true,
          sessionToken,
          mockMode: config.mockMode,
        },
        { "Set-Cookie": cookie },
      );
      return;
    }

    // 3. Public store config (auth required; NO secrets/PIN/token)
    if (method === "GET" && url.pathname === "/api/store") {
      const token = extractSessionToken(req, url);
      if (!isValidSession(token)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      sendJson(res, 200, toPublicStoreInfo(config));
      return;
    }

    // 4. Self-test TTS ping (auth required)
    if (method === "POST" && url.pathname === "/api/self-test/ping") {
      const token = extractSessionToken(req, url);
      if (!isValidSession(token)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      const start = Date.now();
      try {
        let rttMs: number;
        if (typeof vendors.tts.ping === "function") {
          rttMs = await vendors.tts.ping();
        } else {
          // Fallback: time first chunk of a one-word synthesis.
          const stream = vendors.tts.synthesize({
            text: "Hello",
            languageCode: "en-IN",
            voice: DEFAULT_VOICES.en.female,
            pace: 1.0,
          });
          for await (const _chunk of stream) {
            break;
          }
          rttMs = Date.now() - start;
        }
        sendJson(res, 200, {
          ok: true,
          rttMs: Math.max(0, Math.round(rttMs)),
          mockMode: config.mockMode,
        });
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          rttMs: Math.max(0, Date.now() - start),
          mockMode: config.mockMode,
          error: err instanceof Error ? err.message : "TTS ping failed",
        });
      }
      return;
    }

    // 5. Save non-PII call metrics (auth required)
    if (method === "POST" && url.pathname === "/api/metrics") {
      const token = extractSessionToken(req, url);
      if (!isValidSession(token)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad_body";
        sendJson(res, msg === "payload_too_large" ? 413 : 400, {
          ok: false,
          error: "Invalid request body",
        });
        return;
      }

      const parsed = CallMetricsBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, { ok: false, error: "Invalid metrics payload." });
        return;
      }

      const record: CallMetrics = parsed.data;
      if (!config.metricsDir) {
        sendJson(res, 200, { ok: true, saved: false });
        return;
      }

      if (savedCallIds.has(record.callId)) {
        sendJson(res, 200, { ok: true, saved: true, duplicate: true });
        return;
      }

      try {
        appendMetricsJsonl(config.metricsDir, record);
        markCallIdSaved(record.callId);
        sendJson(res, 200, { ok: true, saved: true });
      } catch {
        sendJson(res, 500, { ok: false, error: "Failed to save metrics." });
      }
      return;
    }

    // Reject unknown API routes with JSON 404
    if (url.pathname.startsWith("/api/")) {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }

    // Static assets + SPA routes (/ and /s/:token)
    if (method === "GET" || method === "HEAD") {
      if (url.pathname === "/" || /^\/s\/[^/]+\/?$/.test(url.pathname)) {
        serveStatic(res, "index.html");
        return;
      }
      serveStatic(res, url.pathname);
      return;
    }

    sendJson(res, 405, { ok: false, error: "Method not allowed" });
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (url.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = extractSessionToken(req, url);
    if (!isValidSession(token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket) => {
    activeSockets.add(ws);

    const session = new CallSession({
      store: config.store,
      mockMode: config.mockMode,
      stt: vendors.stt,
      tts: vendors.tts,
      translator: vendors.translator,
      live: vendors.live,
      metricsDir: config.metricsDir || undefined,
      onMetricsSaved: markCallIdSaved,
      emit: (event) => safeSendWs(ws, event),
    });
    activeCallSessions.add(session);

    safeSendWs(ws, {
      type: "session.ready",
      mockMode: config.mockMode,
      storeId: config.store.storeId,
      version: config.version,
      pair: config.store.pair,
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

      void session.handleMessage(parsed.data as ClientMessage);
    });

    const cleanup = () => {
      activeSockets.delete(ws);
      activeCallSessions.delete(session);
      void session.dispose();
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  return {
    server,
    wss,
    config,
    start: () =>
      new Promise((resolvePromise, reject) => {
        server.once("error", reject);
        server.listen(config.port, () => {
          server.off("error", reject);
          const addr = server.address();
          const port =
            addr && typeof addr === "object" ? addr.port : config.port;
          resolvePromise({ port });
        });
      }),
    close: async () => {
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
  const gateway = createGatewayServer();
  const { port } = await gateway.start();

  // Privacy: never log secrets, PIN, tokens, transcripts, or shopper names.
  console.log(
    JSON.stringify({
      event: "server_started",
      port,
      storeId: gateway.config.store.storeId,
      mockMode: gateway.config.mockMode,
      version: gateway.config.version,
    }),
  );
  if (gateway.config.mockMode) {
    console.log(
      JSON.stringify({
        event: "mock_dev_hint",
        url: `http://localhost:${port}/s/${gateway.config.storeLinkToken}`,
        pinHint: "mock default pin enabled",
      }),
    );
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ event: "server_stopping", signal }));
    await gateway.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

const isEntrypoint =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        event: "server_fatal",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    process.exit(1);
  });
}
