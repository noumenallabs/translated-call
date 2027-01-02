// The door of a hosted translator: the first message must carry an access key, and each client gets their own
// translation services, records and limits. The server on the owner's own computer does not use this.

import { statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type { WebSocket } from "ws";
import { z } from "zod";
import type { DecodedAudioFrame } from "../audio-frame.ts";
import type { AppConfig } from "../config.ts";
import type { ClientMessage, ServerEvent } from "../protocol.ts";
import { CallRegistry } from "../session.ts";
import type { Seat, VendorBundle } from "../server.ts";
import { appendUsage, findKey, hasEnded, readAccess, type AccessFile, type Client, type Refusal } from "./access.ts";

const AUTH_MS = 3000;
const MAX_AUTH_BYTES = 1000;
/** How often open calls are checked against the access file (one shared timer across all calls). */
const RECHECK_MS = 10_000;
const USAGE_EVERY_MS = 60_000;
/** Audio may arrive in bursts after a stall, but not much faster than it is spoken. */
const AUDIO_SPARE_MS = 15_000;
const AUDIO_SPEED = 1.5;
/** A call sends about 30 messages a second. */
const MESSAGES_PER_SECOND = 200;
const MAX_OWN_CALLS = 500;
const DEFAULT_MAX_PENDING_AUTH = 64;
const DEFAULT_AUTH_WINDOW_MS = 60_000;
const DEFAULT_MAX_AUTH_PER_IP = 30;
const MAX_TRACKED_IPS = 4_096;

const AuthSchema = z.object({
  type: z.literal("auth"),
  key: z.string().min(1).max(200),
  version: z.string().max(20).optional(),
  check: z.boolean().optional(),
});

export type GateOptions = {
  config: AppConfig;
  accessFile: string;
  env?: NodeJS.ProcessEnv;
  /** Oldest extension version let in (strict MAJOR.MINOR.PATCH[-prerelease]). */
  minVersion?: string;
  vendorsFor: (config: AppConfig) => VendorBundle;
  /** One line per event, for monitoring: ids, codes and seconds only. */
  log?: (event: Record<string, unknown>) => void;
  authMs?: number;
  recheckMs?: number;
  /** Maximum concurrent unauthenticated sockets awaiting an auth message. */
  maxPendingAuth?: number;
  /** Maximum auth attempts per remote IP within `authWindowMs`. */
  maxAuthPerIp?: number;
  authWindowMs?: number;
};

type Semver = { major: number; minor: number; patch: number; pre: string };

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseSemver(raw: string): Semver | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? "" };
}

/** Returns true if `version` is invalid or strictly older than `than`. */
export function isOlderVersion(version: string, than: string): boolean {
  const a = parseSemver(version);
  const b = parseSemver(than);
  if (!b) return false;
  if (!a) return true;
  if (a.major !== b.major) return a.major < b.major;
  if (a.minor !== b.minor) return a.minor < b.minor;
  if (a.patch !== b.patch) return a.patch < b.patch;
  // Prerelease is older than release (1.0.0-beta < 1.0.0).
  if (!a.pre && !b.pre) return false;
  if (!a.pre) return false;
  if (!b.pre) return true;
  return a.pre.localeCompare(b.pre, "en", { numeric: true }) < 0;
}

function ipOf(req?: IncomingMessage): string {
  if (!req) return "unknown";
  const forwarded = req.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
  const parts = raw?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  // Behind edge proxies (Cloud Run/GFE), the rightmost entry is appended by the trusted proxy; leftmost is client-spoofable.
  return parts.at(-1) || req.socket?.remoteAddress || "unknown";
}

export function createGate(opts: GateOptions) {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((event) => console.log(JSON.stringify(event)));
  const maxPendingAuth = opts.maxPendingAuth ?? DEFAULT_MAX_PENDING_AUTH;
  const maxAuthPerIp = opts.maxAuthPerIp ?? DEFAULT_MAX_AUTH_PER_IP;
  const authWindowMs = opts.authWindowMs ?? DEFAULT_AUTH_WINDOW_MS;

  const initialStat = statSync(opts.accessFile);
  let access: AccessFile = readAccess(opts.accessFile);
  let accessStamp = `${initialStat.ino}:${initialStat.size}:${initialStat.mtimeMs}:${initialStat.ctimeMs}`;

  /** Re-reads access.json whenever inode, size, mtime, or ctime changed (catches same-size atomic replacements). */
  function current(): AccessFile {
    try {
      const st = statSync(opts.accessFile);
      const stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      if (stamp !== accessStamp) {
        access = readAccess(opts.accessFile);
        accessStamp = stamp;
      }
    } catch {
      log({ event: "access_file_unreadable", severity: "ERROR" }); // the last good one stays in force
    }
    return access;
  }

  /** One shared cache of VendorBundle per client config signature so reconnects keep circuit-breaker & quota state. */
  const vendorCache = new Map<string, { sig: string; vendors: VendorBundle }>();
  /** Per-client scoped CallRegistry so clients never share costByCall/noticesByCall maps. */
  const clientRegistries = new Map<string, CallRegistry>();
  const registryFor = (clientId: string) => {
    let reg = clientRegistries.get(clientId);
    if (!reg) {
      reg = new CallRegistry();
      clientRegistries.set(clientId, reg);
    }
    return reg;
  };

  function getVendors(client: Client, keyId: string, config: AppConfig): VendorBundle {
    const slot = `${client.id}/${keyId}`;
    const sig = JSON.stringify([
      slot,
      config.sarvamApiKey ?? "",
      config.sarvamPlan ?? "",
      config.sarvamChatModel ?? "",
      Boolean(config.geminiLive),
      client.storeWords ?? [],
    ]);
    const cached = vendorCache.get(slot);
    if (cached && cached.sig === sig) {
      vendorCache.delete(slot);
      vendorCache.set(slot, cached);
      return cached.vendors;
    }
    const vendors = opts.vendorsFor({ ...config, store: { ...config.store, storeWords: client.storeWords ?? [] } });
    vendorCache.set(slot, { sig, vendors });
    if (vendorCache.size > MAX_OWN_CALLS) {
      const oldest = vendorCache.keys().next().value;
      if (oldest !== undefined) vendorCache.delete(oldest);
    }
    return vendors;
  }

  // Sliding-window auth rate limiter per remote IP.
  const authAttemptsByIp = new Map<string, number[]>();
  function allowAuthAttempt(ip: string): boolean {
    if (ip === "unknown") return true;
    const now = Date.now();
    const cutoff = now - authWindowMs;
    const recent = (authAttemptsByIp.get(ip) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= maxAuthPerIp) {
      authAttemptsByIp.set(ip, recent);
      return false;
    }
    recent.push(now);
    authAttemptsByIp.delete(ip);
    authAttemptsByIp.set(ip, recent);
    if (authAttemptsByIp.size > MAX_TRACKED_IPS) {
      const oldest = authAttemptsByIp.keys().next().value;
      if (oldest !== undefined) authAttemptsByIp.delete(oldest);
    }
    return true;
  }

  let pendingAuth = 0;

  // One high-water mark per seat. Never compare words or retain the audio.
  const inputs = new Map<string, { id: string; seq: number }>();
  /** The open call of each access key. */
  const calls = new Map<string, { clientId: string; keyId: string; close: (reason: Refusal | "replaced") => void; flush: () => void }>();
  /** Call ids each client was given, so no client can continue another's. */
  const ownCalls = new Map<string, Set<string>>();

  // Single shared revocation/expiry checker across all active calls (instead of N per-call file reads).
  const recheckTimer = setInterval(() => {
    if (calls.size === 0) return;
    const data = current();
    for (const entry of [...calls.values()]) {
      const now = data.clients.find((c) => c.id === entry.clientId);
      if (!now?.keys.some((k) => k.id === entry.keyId && !k.revoked)) entry.close("bad_key");
      else if (hasEnded(now)) entry.close("access_ended");
    }
  }, opts.recheckMs ?? RECHECK_MS);
  recheckTimer.unref?.();

  function seatFor(ws: WebSocket, client: Client, keyId: string, vendors: VendorBundle, config: AppConfig): Seat {
    const slot = `${client.id}/${keyId}`;
    const mine = ownCalls.get(client.id) ?? new Set<string>();
    ownCalls.set(client.id, mine);
    let from = Date.now();
    // Audio still allowed, in ms of speech. It refills with time and never holds more than the spare.
    let allowance = AUDIO_SPARE_MS;
    let refilledAt = from;
    let second = 0;
    let messages = 0;
    let open = true;
    let input: { id: string; seq: number } | undefined;

    const flush = () => {
      const now = Date.now();
      const seconds = Math.round((now - from) / 1000);
      if (!seconds) return;
      const usage = { client: client.id, key: keyId, start: new Date(from).toISOString(), seconds };
      from = now;
      log({ event: "usage", ...usage });
      try {
        if (config.metricsDir) appendUsage(config.metricsDir, usage);
      } catch {
        log({ event: "usage_not_saved", severity: "ERROR", client: client.id });
      }
    };

    const usageTimer = setInterval(flush, USAGE_EVERY_MS);
    usageTimer.unref?.();

    const done = () => {
      if (!open) return;
      open = false;
      clearInterval(usageTimer);
      flush();
      if (calls.get(slot) === entry) calls.delete(slot);
    };

    function end(reason: Refusal | "replaced") {
      done();
      log({ event: "call_ended_by_server", client: client.id, key: keyId, reason });
      // A replaced connection is the same computer reconnecting, or a second one using the same key.
      refuse(ws, reason === "replaced" ? "in_use" : reason);
    }

    const entry = { clientId: client.id, keyId, close: end, flush };
    calls.get(slot)?.close("replaced");
    calls.set(slot, entry);
    ws.once("close", done);
    ws.once("error", done);

    function checkRate(): boolean {
      const now = Math.floor(Date.now() / 1000);
      if (now !== second) [second, messages] = [now, 0];
      if (++messages > MESSAGES_PER_SECOND) {
        tooFast();
        return false;
      }
      return true;
    }

    function checkAudioBudget(seq: number, sampleRate: number, pcmBytes: number): boolean {
      if (sampleRate !== 16000) return false;
      if (input && seq <= input.seq) return false;
      if (input) input.seq = seq;
      const at = Date.now();
      // Two sides, both talking all the time.
      allowance = Math.min(AUDIO_SPARE_MS, allowance + (at - refilledAt) * AUDIO_SPEED * 2);
      refilledAt = at;
      allowance -= pcmBytes / 32;
      if (allowance < 0) {
        tooFast();
        return false;
      }
      return true;
    }

    function tooFast(): null {
      log({ event: "call_too_fast", severity: "WARNING", client: client.id, key: keyId });
      done();
      ws.close(1008, "Too fast");
      return null;
    }

    return {
      vendors,
      sharesWithGoogle: Boolean(config.geminiLive),
      store: { ...config.store, storeId: client.id, storeWords: client.storeWords ?? [] },
      // Isolated per-client metrics directory (never shared across clients).
      metricsDir: config.metricsDir ? join(config.metricsDir, "clients", client.id) : "",
      registry: registryFor(client.id),
      allow(message: ClientMessage): ClientMessage | null {
        if (!open || !checkRate()) return null;
        // Diagnostics are written to disk, injected text and greetings cost money: none is for the internet.
        if (message.type === "client.debug" || message.type === "demo.inject" || message.type === "call.greet") return null;
        if (message.type === "call.start") {
          const previous = inputs.get(slot);
          const id = message.audioStreamId;
          input = !id ? undefined : previous?.id === id ? previous : { id, seq: -1 };
          if (input) inputs.set(slot, input);
          if (message.parentCallId && !mine.has(message.parentCallId)) {
            return { ...message, parentCallId: undefined };
          }
        }
        if (message.type === "audio.chunk") {
          const bytes = Buffer.byteLength(message.pcmBase64, "base64");
          if (!checkAudioBudget(message.seq, message.sampleRate, bytes)) return null;
        }
        return message;
      },
      allowAudioFrame(frame: DecodedAudioFrame): boolean {
        if (!open || !checkRate()) return false;
        return checkAudioBudget(frame.seq, frame.sampleRate, frame.pcm.length);
      },
      onEvent(event: ServerEvent) {
        if (event.type === "state" && event.callId) {
          mine.add(event.callId);
          if (mine.size > MAX_OWN_CALLS) mine.delete(mine.values().next().value!);
        }
        if (event.type === "notice" && event.level !== "info") {
          log({ event: "call_problem", severity: event.level === "error" ? "ERROR" : "WARNING", client: client.id, code: event.code });
        }
        if (event.type === "call.summary") {
          const { callId, turns, failedTurns, loopDrops, p50DelayMs, p95DelayMs, costInr, costUsd } = event.metrics;
          log({
            event: "call_summary",
            client: client.id,
            key: keyId,
            callId,
            turns,
            failedTurns,
            loopDrops,
            p50DelayMs,
            p95DelayMs,
            ...(costInr !== undefined && { costInr }),
            ...(costUsd !== undefined && { costUsd }),
          });
        }
      },
    };
  }

  function refuse(ws: WebSocket, reason: Refusal): void {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ type: "auth.refused", reason }));
    ws.close(4003, reason);
  }

  /** Reads the key and answers with what this client may use, or closes the connection. */
  function admit(ws: WebSocket, req?: IncomingMessage): Promise<Seat | null> {
    const ip = ipOf(req);
    if (pendingAuth >= maxPendingAuth || !allowAuthAttempt(ip)) {
      log({ event: "auth_rate_limited", severity: "WARNING" });
      ws.close(1008, "Too many attempts");
      return Promise.resolve(null);
    }
    pendingAuth += 1;

    return new Promise((resolve) => {
      let settled = false;
      const give = (seat: Seat | null) => {
        if (settled) return;
        settled = true;
        pendingAuth = Math.max(0, pendingAuth - 1);
        clearTimeout(timer);
        ws.off("message", onFirst);
        ws.off("close", onClose);
        resolve(seat);
      };
      const turnAway = (reason: Refusal) => {
        log({ event: "refused", severity: "WARNING", reason });
        refuse(ws, reason);
        give(null);
      };
      const onClose = () => give(null);
      const onFirst = (data: Buffer, isBinary?: boolean) => {
        if (isBinary || data.length > MAX_AUTH_BYTES) return turnAway("bad_key");
        let auth;
        try {
          auth = AuthSchema.parse(JSON.parse(data.toString("utf8")));
        } catch {
          return turnAway("bad_key");
        }
        const found = findKey(current(), auth.key);
        if (!found.ok) return turnAway(found.reason);
        if (opts.minVersion && isOlderVersion(auth.version ?? "", opts.minVersion)) return turnAway("update");
        const { client, keyId } = found;
        // A client with a key of their own must never fall back to ours: we would pay for their calls.
        const sarvamApiKey = client.sarvamKeyEnv ? env[client.sarvamKeyEnv]?.trim() || undefined : opts.config.sarvamApiKey;
        const sarvamPlan = client.sarvamPlan ?? opts.config.sarvamPlan;
        const config: AppConfig = {
          ...opts.config,
          sarvamApiKey,
          sarvamPlan,
          geminiLive: client.gemini ? opts.config.geminiLive : undefined,
        };
        if (!config.mockMode && !sarvamApiKey && (client.sarvamKeyEnv || !config.geminiLive)) return turnAway("not_set_up");
        // The setup screen only asks whether the key works: an open call with this key goes on.
        if (auth.check) {
          ws.send(JSON.stringify({ type: "auth.ok" }));
          ws.close(1000);
          return give(null);
        }
        const vendors = getVendors(client, keyId, config);
        give(seatFor(ws, client, keyId, vendors, config));
      };
      const timer = setTimeout(() => {
        ws.close(4008, "No key");
        give(null);
      }, opts.authMs ?? AUTH_MS);
      timer.unref?.();
      ws.on("message", onFirst);
      ws.on("close", onClose);
    });
  }

  return {
    admit,
    /** Saves the time of the open calls, before the process ends. */
    flush: () => calls.forEach((c) => c.flush()),
    close: () => {
      clearInterval(recheckTimer);
      calls.forEach((c) => c.flush());
    },
  };
}
