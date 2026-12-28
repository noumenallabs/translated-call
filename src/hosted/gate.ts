// The door of a hosted translator: the first message must carry an access key, and each client gets their own
// translation services, records and limits. The server on the owner's own computer does not use this.

import type { WebSocket } from "ws";
import { createAccountHealth, type AccountHealth } from "../vendors/health.ts";
import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { ClientMessage, ServerEvent } from "../session.ts";
import type { Seat, VendorBundle } from "../server.ts";
import { appendUsage, findKey, hasEnded, readAccess, type AccessFile, type Client, type Refusal } from "./access.ts";

const AUTH_MS = 3000;
const MAX_AUTH_BYTES = 1000;
/** How often open calls are checked against the access file. */
const RECHECK_MS = 10_000;
const USAGE_EVERY_MS = 60_000;
/** Audio may arrive in bursts after a stall, but not much faster than it is spoken. */
const AUDIO_SPARE_MS = 15_000;
const AUDIO_SPEED = 1.5;
/** A call sends about 30 messages a second. */
const MESSAGES_PER_SECOND = 200;
const MAX_OWN_CALLS = 500;

const AuthSchema = z.object({ type: z.literal("auth"), key: z.string().min(1).max(200), version: z.string().max(20).optional(), check: z.boolean().optional() });

export type GateOptions = {
  config: AppConfig;
  accessFile: string;
  env?: NodeJS.ProcessEnv;
  /** Oldest extension version let in. */
  minVersion?: string;
  vendorsFor: (config: AppConfig, health: AccountHealth) => VendorBundle;
  /** One line per event, for monitoring: ids, codes and seconds only. */
  log?: (event: Record<string, unknown>) => void;
  authMs?: number;
  recheckMs?: number;
};

const older = (version: string, than: string) => version.localeCompare(than, "en", { numeric: true }) < 0;

export function createGate(opts: GateOptions) {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((event) => console.log(JSON.stringify(event)));
  let access: AccessFile = readAccess(opts.accessFile);

  /** The file is read again each time, so a cancelled key stops working without a restart. */
  function current(): AccessFile {
    try {
      access = readAccess(opts.accessFile);
    } catch {
      log({ event: "access_file_unreadable", severity: "ERROR" }); // the last good one stays in force
    }
    return access;
  }

  const healthByCredential = new Map<string, AccountHealth>();

  // One high-water mark per seat. Never compare words or retain the audio.
  const inputs = new Map<string, { id: string; seq: number }>();
  /** The open call of each access key. */
  const calls = new Map<string, { close: (reason: Refusal | "replaced") => void; flush: () => void }>();
  /** Call ids each client was given, so no client can continue another's. */
  const ownCalls = new Map<string, Set<string>>();

  function seatFor(ws: WebSocket, client: Client, keyId: string, vendors: VendorBundle, config: AppConfig): Seat {
    const slot = `${client.id}/${keyId}`;
    const mine = ownCalls.get(client.id) ?? new Set<string>();
    ownCalls.set(client.id, mine);
    const connectedAt = Date.now();
    let activeSince: number | undefined;
    // Audio still allowed, in ms of speech. It refills with time and never holds more than the spare.
    let allowance = AUDIO_SPARE_MS;
    let refilledAt = connectedAt;
    let second = 0;
    let messages = 0;
    let open = true;
    let input: { id: string; seq: number } | undefined;

    const flush = () => {
      const now = Date.now();
      if (activeSince === undefined || now <= activeSince) return;
      const from = activeSince;
      const seconds = (now - from) / 1000;
      const usage = { client: client.id, key: keyId, start: new Date(from).toISOString(), seconds };
      activeSince = now;
      log({ event: "usage", ...usage });
      try {
        if (config.metricsDir) appendUsage(config.metricsDir, usage);
      } catch {
        log({ event: "usage_not_saved", severity: "ERROR", client: client.id });
      }
    };

    const timers = [
      setInterval(flush, USAGE_EVERY_MS),
      setInterval(() => {
        const now = current().clients.find((c) => c.id === client.id);
        if (!now?.keys.some((k) => k.id === keyId && !k.revoked)) end("bad_key");
        else if (hasEnded(now)) end("access_ended");
      }, opts.recheckMs ?? RECHECK_MS),
    ];

    const done = () => {
      if (!open) return;
      open = false;
      timers.forEach(clearInterval);
      flush();
      activeSince = undefined;
      log({ event: "connection_closed", client: client.id, key: keyId, connectedMs: Date.now() - connectedAt });
      if (calls.get(slot) === entry) calls.delete(slot);
    };

    function end(reason: Refusal | "replaced") {
      done();
      log({ event: "call_ended_by_server", client: client.id, key: keyId, reason });
      // A replaced connection is the same computer reconnecting, or a second one using the same key.
      refuse(ws, reason === "replaced" ? "in_use" : reason);
    }

    const entry = { close: end, flush };
    calls.get(slot)?.close("replaced");
    calls.set(slot, entry);
    ws.once("close", done);
    ws.once("error", done);

    return {
      vendors,
      sharesWithGoogle: Boolean(config.geminiLive),
      store: { ...config.store, storeId: client.id, storeWords: client.storeWords ?? [] },
      metricsDir: "", // kept per client below, not in the shared folder
      allow(message: ClientMessage): ClientMessage | null {
        // Messages still arrive while a connection we ended is closing.
        if (!open) return null;
        const now = Math.floor(Date.now() / 1000);
        if (now !== second) [second, messages] = [now, 0];
        if (++messages > MESSAGES_PER_SECOND) return tooFast();
        // Diagnostics are written to disk, injected text and greetings cost money: none is for the internet.
        if ((message.type as string) === "client.debug" || message.type === "demo.inject" || message.type === "call.greet") return null;
        if (message.type === "call.start") {
          const previous = inputs.get(slot);
          const id = message.audioStreamId;
          input = !id ? undefined : previous?.id === id ? previous : { id, seq: -1 };
          if (input) inputs.set(slot, input);
        }
        if (message.type === "call.start" && message.parentCallId && !mine.has(message.parentCallId)) {
          return { ...message, parentCallId: undefined };
        }
        if (message.type === "audio.chunk") {
          if (message.sampleRate !== 16000) return null;
          if (input && message.seq <= input.seq) return null;
          if (input) input.seq = message.seq;
          const at = Date.now();
          // Two sides, both talking all the time.
          allowance = Math.min(AUDIO_SPARE_MS, allowance + (at - refilledAt) * AUDIO_SPEED * 2);
          refilledAt = at;
          allowance -= Buffer.byteLength(message.pcmBase64, "base64") / 32;
          if (allowance < 0) return tooFast();
        }
        return message;
      },
      onEvent(event: ServerEvent) {
        if (!open) return;
        // A socket can outlive several translation sessions.
        if (event.type === "state") {
          if (event.callActive && !event.paused) activeSince ??= Date.now();
          else if (activeSince !== undefined) {
            flush();
            activeSince = undefined;
          }
        }
        if (event.type === "state" && event.callId) {
          mine.add(event.callId);
          if (mine.size > MAX_OWN_CALLS) mine.delete(mine.values().next().value!);
        }
        if (event.type === "notice" && event.level !== "info") {
          log({ event: "call_problem", severity: event.level === "error" ? "ERROR" : "WARNING", client: client.id, code: event.code });
        }
      },
    };

    function tooFast(): null {
      log({ event: "call_too_fast", severity: "WARNING", client: client.id, key: keyId });
      done();
      ws.close(1008, "Too fast");
      return null;
    }
  }

  function refuse(ws: WebSocket, reason: Refusal): void {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ type: "auth.refused", reason }));
    ws.close(4003, reason);
  }

  /** Reads the key and answers with what this client may use, or closes the connection. */
  function admit(ws: WebSocket): Promise<Seat | null> {
    return new Promise((resolve) => {
      const give = (seat: Seat | null) => {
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
      const onFirst = (data: Buffer) => {
        if (data.length > MAX_AUTH_BYTES) return turnAway("bad_key");
        let auth;
        try {
          auth = AuthSchema.parse(JSON.parse(data.toString("utf8")));
        } catch {
          return turnAway("bad_key");
        }
        const found = findKey(current(), auth.key);
        if (!found.ok) return turnAway(found.reason);
        if (opts.minVersion && older(auth.version ?? "0", opts.minVersion)) return turnAway("update");
        const { client, keyId } = found;
        // A client with a key of their own must never fall back to ours: we would pay for their calls.
        const sarvamApiKey = client.sarvamKeyEnv ? env[client.sarvamKeyEnv]?.trim() || undefined : opts.config.sarvamApiKey;
        const config: AppConfig = { ...opts.config, sarvamApiKey, geminiLive: client.gemini ? opts.config.geminiLive : undefined };
        if (!config.mockMode && !sarvamApiKey && (client.sarvamKeyEnv || !config.geminiLive)) return turnAway("not_set_up");
        // The setup screen only asks whether the key works: an open call with this key goes on.
        if (auth.check) {
          ws.send(JSON.stringify({ type: "auth.ok" }));
          ws.close(1000);
          return give(null);
        }
        const credential = sarvamApiKey ?? "";
        const health = healthByCredential.get(credential) ?? createAccountHealth();
        healthByCredential.set(credential, health);
        const vendors = opts.vendorsFor({ ...config, store: { ...config.store, storeWords: client.storeWords ?? [] } }, health);
        give(seatFor(ws, client, keyId, vendors, config));
      };
      const timer = setTimeout(() => {
        ws.close(4008, "No key");
        give(null);
      }, opts.authMs ?? AUTH_MS);
      ws.on("message", onFirst);
      ws.on("close", onClose);
    });
  }

  return {
    admit,
    /** Saves the time of the open calls, before the process ends. */
    flush: () => calls.forEach((c) => c.flush()),
  };
}
