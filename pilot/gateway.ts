// The translator, inside the extension's service worker. It is the server's own CallSession with the same Sarvam
// services, so every fix to how calls are translated reaches both editions. background.js talks to it as it talks to
// the server's WebSocket. The shop's own Sarvam key is used, and a lease from the access service must be held.
import { decodeAudioFrame } from "../src/audio-frame.ts";
import store from "../config/store.example.json" with { type: "json" };
import { sarvamTranslators } from "../src/candidates/sarvam.ts";
import type { StoreConfig } from "../src/config.ts";
import { CallSession, type ClientMessage, type ServerEvent } from "../src/session.ts";
import { createSarvamSttProvider } from "../src/vendors/sarvam-stt.ts";
import { createSarvamTtsProvider } from "../src/vendors/sarvam-tts.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import { createLease, type Lease } from "./lease.js";
import { read } from "./vault.js";

declare const chrome: { storage: { session: { get(key: string): Promise<Record<string, unknown>>; set(items: object): Promise<void> } } };

/** One name for as long as the browser is open. */
async function leaseId(): Promise<string> {
  const kept = (await chrome.storage.session.get("leaseId")).leaseId as string | undefined;
  const id = kept ?? crypto.randomUUID();
  if (!kept) await chrome.storage.session.set({ leaseId: id });
  return id;
}
const lease: Lease = createLease({ id: leaseId });

export class Gateway {
  /** As a WebSocket's: 0 connecting, 1 open, 3 closed. */
  readyState = 0;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private session: CallSession | null = null;
  private leave: (() => void) | null = null;

  constructor() {
    this.open().catch(() => this.drop());
  }

  private async open(): Promise<void> {
    const { key, token } = await read();
    if (this.readyState === 3) return;
    if (!key || !token) return this.refuse("not_set_up");
    const held = await lease.join(token, {
      refused: (reason) => this.refuse(reason),
      lost: () => this.drop(),
    });
    if (typeof held === "string") return this.refuse(held);
    if (this.readyState === 3) return held();
    this.leave = held;

    const translator = createTranslator({ ...sarvamTranslators(key), timeoutMs: 4000, storeWords: store.storeWords });
    this.session = new CallSession({
      store: { ...store, voices: {} } as StoreConfig,
      mockMode: false,
      stt: createSarvamSttProvider({ apiKey: key }),
      tts: createSarvamTtsProvider({ apiKey: key }),
      translator,
      emit: (event) => this.emit(event),
    });
    this.readyState = 1;
    this.onopen?.();
    this.emit({
      type: "session.ready",
      mockMode: false,
      storeId: store.storeId,
      version: "pilot",
      pair: store.pair,
      noKey: ["gemini-live-1"], // the backup translator needs the desktop program
    } as ServerEvent);
  }

  /** Never in the middle of the sender's own work, as with a socket. */
  private emit(event: ServerEvent | { type: "auth.refused"; reason: string }): void {
    const data = JSON.stringify(event);
    queueMicrotask(() => {
      if (this.readyState !== 3) this.onmessage?.({ data });
    });
  }

  /** Text is a message, as to the server. Bytes are a frame of sound. */
  send(data: string | Uint8Array): void {
    if (typeof data !== "string") {
      const frame = decodeAudioFrame(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      const current = this.session;
      if (frame) queueMicrotask(() => void current?.handleAudioFrame(frame));
      return;
    }
    const message = JSON.parse(data) as ClientMessage | { type: "client.debug" | "computer.status" };
    if (message.type === "client.debug" || message.type === "computer.status") return;
    const session = this.session;
    queueMicrotask(() => void session?.handleMessage(message as ClientMessage));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const session = this.session;
    // After what was sent just before, such as call.end.
    queueMicrotask(() => void session?.dispose());
    this.leave?.();
  }

  /** The owner must do something first: background.js switches translation off and says what. */
  private refuse(reason: string): void {
    this.emit({ type: "auth.refused", reason });
  }

  /** As a lost connection: background.js gives the owner's voice back and tries again. */
  private drop(): void {
    if (this.readyState === 3) return;
    this.close();
    this.onclose?.();
  }
}

Object.assign(globalThis, { TcGateway: Gateway });
