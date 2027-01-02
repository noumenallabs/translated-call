// Runs extension/background.js as Chrome would, with a fake `chrome` and a fake WhatsApp tab, against
// the real server with mock voices. Time in the worker runs 10 times faster.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, it } from "node:test";
import vm from "node:vm";
import WebSocket from "ws";
import { decodeAudioFrame } from "../src/audio-frame.ts";
import { loadConfig } from "../src/config.ts";
import { CUSTOMER_LANGS, OWNER_LANGS } from "../src/languages.ts";
import { createGatewayServer, EXTENSION_ORIGIN, type GatewayServerHandle, type VendorBundle } from "../src/server.ts";
import { createMockVendors, type MockVendors } from "../src/vendors/mock.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import type { SttEvent } from "../src/vendors/types.ts";

type Msg = Record<string, any>;
const SOURCE = readFileSync("extension/background.js", "utf8");
const SPEED = 10;
const MINUTE = 60_000;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(get: () => T, label: string): Promise<NonNullable<T>> {
  for (const start = Date.now(); Date.now() - start < 4000; await sleep(5)) {
    const value = get();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** One port to the worker, as relay.js opens it. */
class Relay {
  got: Msg[] = [];
  /** Plays voices at once and says so, like page.js. */
  playsVoices = true;
  /** Calls start with translation off; most tests want it on, so the owner switches it on once, as in the popup. */
  autoOn = true;
  switchedOn = false;
  closed = false;
  name = "call";
  toWorker: Array<(m: Msg) => void> = [];
  gone: Array<() => void> = [];
  onMessage = { addListener: (fn: (m: Msg) => void) => this.toWorker.push(fn) };
  onDisconnect = { addListener: (fn: () => void) => this.gone.push(fn) };

  postMessage(m: Msg) {
    if (this.closed) throw new Error("Attempting to use a disconnected port object");
    this.got.push(structuredClone(m));
    if (m.type === "voice" && m.last && this.playsVoices) {
      setTimeout(() => this.send({ type: "voice-end", to: m.to, id: m.id }), 5);
    }
  }
  /** Nothing is translated until the customer's language is said: where none is shown, the popup asks. Hindi here. */
  send(m: Msg) {
    if (m.type === "set" && m.on === true && !this.last("state")?.customerLang) m = { customerLang: "hi", ...m };
    for (const fn of this.toWorker) fn(m);
  }
  call(state: string, id: string | null = "call-1") {
    this.send({ type: "call", state, id, muted: false });
    if (state === "connected" && this.autoOn && !this.switchedOn) {
      this.switchedOn = true;
      this.send({ type: "set", on: true });
    }
  }
  say(from: "owner" | "customer") {
    this.send({ type: "audio", from, pcm: Buffer.alloc(640).toString("base64") });
  }
  close() {
    this.closed = true;
    for (const fn of this.gone) fn();
  }
  last(type: string): Msg | undefined {
    return this.got.findLast((m) => m.type === type);
  }
  of(type: string): Msg[] {
    return this.got.filter((m) => m.type === type);
  }
  /** What the page was told after the owner first switched translation on. Before that the call is a normal call. */
  sinceOn(type: string): Msg[] {
    const start = this.got.findIndex((m) => m.type === "translate" && m.on);
    return start < 0 ? [] : this.got.slice(start).filter((m) => m.type === type);
  }
  /** Greetings are the only voices here whose id starts like this. */
  greetings(): Msg[] {
    return this.got.filter((m) => m.type === "voice" && m.last && m.id.startsWith("greet-"));
  }
}

type Storage = { local: Msg; session: Msg };
const noStorage = (): Storage => ({ local: {}, session: {} });

/** Starts the service worker. `kill` is Chrome stopping it: no goodbyes. */
function startWorker(port: () => number, storage = noStorage(), hostedServer?: string, changeOnStart = false) {
  const sent: Msg[] = [];
  const sockets = new Set<WebSocket>();
  const timers = new Set<NodeJS.Timeout>();
  const slow = new Map<number, () => void>();
  const connected: Array<(p: Relay) => void> = [];
  let alive = true;
  let changeStorage: (changes: Msg, area: string) => void = () => {};
  const startedAt = Date.now();

  const area = (data: Msg) => ({
    get: async (keys: string | string[]) =>
      structuredClone(Object.fromEntries([keys].flat().filter((k) => k in data).map((k) => [k, data[k]]))),
    set: async (values: Msg) => void Object.assign(data, structuredClone(values)),
    remove: async (key: string) => void delete data[key],
  });
  class ExtensionWebSocket extends WebSocket {
    constructor(url: string) {
      assert.equal(url, "ws://127.0.0.1:8080/ws");
      super(`ws://127.0.0.1:${port()}/ws`, { headers: { Origin: EXTENSION_ORIGIN } });
      sockets.add(this);
    }
    override send(data: string | Uint8Array) {
      if (typeof data === "string") {
        sent.push(JSON.parse(data) as Msg);
      } else {
        const frame = decodeAudioFrame(data);
        if (frame) {
          sent.push({
            type: "audio.chunk",
            direction: frame.direction,
            seq: frame.seq,
            sampleRate: frame.sampleRate,
            pcmBase64: frame.pcm.toString("base64"),
          });
        }
      }
      super.send(data);
    }
  }
  const schedule = (start: typeof setTimeout | typeof setInterval) => (fn: () => void, ms: number) => {
    if (ms >= 10 * MINUTE) {
      slow.set(ms, fn);
      return undefined;
    }
    const timer = start(() => alive && fn(), ms / SPEED) as NodeJS.Timeout;
    timers.add(timer);
    return timer;
  };
  const clear = (timer?: NodeJS.Timeout) => clearTimeout(timer);

  const openedTabs: string[] = [];

  vm.runInNewContext(SOURCE, {
    chrome: {
      runtime: {
        onConnect: { addListener: (fn: (p: Relay) => void) => connected.push(fn) },
        getManifest: () => ({ version: "1.0.0", hosted_server: hostedServer }),
        getURL: (path: string) => `chrome-extension://id/${path}`,
      },
      tabs: { create: ({ url }: { url: string }) => openedTabs.push(url) },
      storage: { local: area(storage.local), session: area(storage.session), onChanged: { addListener: (fn: typeof changeStorage) => { changeStorage = fn; if (changeOnStart) fn({ hosted: { newValue: null } }, "local"); } } },
    },
    WebSocket: ExtensionWebSocket,
    atob: globalThis.atob,
    crypto,
    TextEncoder,
    setTimeout: schedule(setTimeout),
    setInterval: schedule(setInterval),
    clearTimeout: clear,
    clearInterval: clear,
    Date: { now: () => startedAt + (Date.now() - startedAt) * SPEED },
  });

  const worker = {
    openedTabs,
    sent,
    changeHosted: (value: unknown) => changeStorage({ hosted: { newValue: value } }, "local"),
    sockets,
    storage,
    types: () => sent.map((m) => m.type).filter((t) => t !== "ping"),
    count: (type: string) => sent.filter((m) => m.type === type).length,
    chunks: (direction: string) => sent.filter((m) => m.type === "audio.chunk" && m.direction === direction).length,
    open(kind: "tab" | "popout" = "tab") {
      const relay = new Relay();
      for (const fn of connected) fn(relay);
      relay.send({ type: "window", kind });
      return relay;
    },
    after(ms: number) {
      slow.get(ms)!();
    },
    kill() {
      alive = false;
      for (const t of timers) clearTimeout(t);
      for (const s of sockets) {
        s.onmessage = s.onclose = null;
        s.terminate();
      }
    },
  };
  cleanups.push(() => worker.kill());
  return worker;
}

/** The real server. `voices` can break a vendor. Stop it and start it again on the same port. */
async function startServer(voices: (mock: MockVendors) => Partial<VendorBundle> = () => ({})) {
  const mock = createMockVendors();
  const vendors: VendorBundle = {
    stt: mock.stt,
    tts: mock.tts,
    translator: createTranslator({ primary: mock.primaryTranslator, fallback: mock.fallbackTranslator, timeoutMs: 2000, storeWords: [] }),
    ...voices(mock),
  };
  // Counts speech streams the server opens, so a test can wait for the server, not only for what was sent to it.
  let opened = 0;
  const stt = vendors.stt;
  vendors.stt = { ...stt, openStream: (o) => (opened++, stt.openStream(o)) };
  let handle: GatewayServerHandle | null = null;
  let port = 0;
  const server = {
    port: () => port,
    opened: () => opened,
    hears: (who: "shopper" | "stylist", text: string) => mock.inject(who, text),
    async start() {
      handle = createGatewayServer({ config: loadConfig({ PORT: String(port), MOCK_MODE: "1", METRICS_DIR: "" }), vendors });
      ({ port } = await handle.start());
    },
    async stop() {
      const h = handle;
      handle = null;
      if (!h) return;
      for (const s of h.wss.clients) s.terminate();
      await h.close();
    },
  };
  cleanups.push(() => server.stop());
  await server.start();
  return server;
}

async function startCall(server: { port: () => number; opened: () => number }, storage?: Storage) {
  const before = server.opened();
  const worker = startWorker(server.port, storage);
  const tab = worker.open();
  tab.call("connected");
  await until(() => worker.count("call.greeting_done"), "both sides open");
  await until(() => server.opened() >= before + 2, "both sides open on the server");
  return { worker, tab };
}

it("opens both sides at once when switched on: no spoken greeting", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const tab = worker.open();
  await until(() => tab.last("hello"), "hello");
  tab.call("ringing");
  await sleep(50);
  assert.equal(tab.of("translate").some((m) => m.on), false, "a call starts with translation off");
  tab.switchedOn = true;
  tab.send({ type: "set", on: true });
  await until(() => tab.last("translate")?.on, "translate on while ringing");
  assert.deepEqual(worker.types(), [], "nothing is sent while it rings");
  tab.call("connected");
  await until(() => worker.count("call.greeting_done"), "open");
  assert.deepEqual(worker.types(), ["call.start", "call.greeting_done"]);
  tab.say("customer");
  tab.say("owner");
  await until(() => worker.chunks("shopper") && worker.chunks("stylist"), "both sides sent");
  assert.equal(tab.of("voice").length, 0, "nothing played to the customer before anyone spoke");
  assert.deepEqual([tab.last("state")!.status, tab.last("state")!.on, tab.last("state")!.problem], ["live", true, null]);
});

it("keeps its language codes, and the names in popup.js, equal to src/languages.ts", async () => {
  const { LANG_NAME } = await import("../src/languages.ts");
  const list = (source: string, name: string) =>
    vm.runInNewContext(source.match(new RegExp(`const ${name} = (\\[[^;]*\\]);`))![1]!) as unknown[];
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x)) as unknown;
  const popup = readFileSync("extension/popup.js", "utf8");
  for (const [name, codes] of Object.entries({ CUSTOMER_LANGS, OWNER_LANGS })) {
    assert.deepEqual(plain(list(SOURCE, name)), codes);
    assert.deepEqual(plain(list(popup, name)), codes.map((c) => [c, LANG_NAME[c]]));
  }
  const notes = readFileSync("extension/notes.js", "utf8");
  assert.deepEqual(plain(list(notes, "CUSTOMER")), CUSTOMER_LANGS);
});

it("plays each side's words to the other side only", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  server.hears("stylist", "The price is ₹18,500.");
  await until(() => tab.of("voice").some((m) => m.to === "customer" && !m.id.startsWith("greet-") && m.last), "to customer");
  assert.equal(tab.of("voice").some((m) => m.to === "owner"), false);
  server.hears("shopper", "नमस्ते जी, आवाज़ आ रही है?");
  await until(() => tab.of("voice").some((m) => m.to === "owner" && m.last), "to owner");
});

it("sends nothing once switched off, and doesn't greet again when switched on", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  tab.send({ type: "set", on: false });
  await until(() => tab.last("translate")!.on === false, "translate off");
  assert.ok(tab.last("stop"));
  assert.equal(worker.types().at(-1), "call.end");
  const before = worker.sent.length;
  tab.say("owner");
  tab.say("customer");
  await sleep(400);
  assert.equal(worker.sent.length, before);
  assert.ok([...worker.sockets].every((s) => s.readyState >= WebSocket.CLOSING));
  assert.deepEqual([tab.last("state")!.on, tab.last("state")!.status], [false, "off"]);

  tab.send({ type: "set", on: true });
  await until(() => worker.count("call.start") === 2, "second session");
  assert.deepEqual(worker.types().slice(-2), ["call.start", "call.greeting_done"]);
  assert.equal(tab.greetings().length, 0);
  assert.equal(tab.last("translate")!.on, true);
});

it("greets in a new customer language, once each, and not for a new owner language", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const sessions = () => worker.sent.filter((m) => m.type === "call.start").map((m) => `${m.pair.shopper}-${m.pair.stylist}`);

  tab.send({ type: "set", ownerLang: "te" });
  await until(() => sessions().length === 2, "new session");
  await until(() => worker.count("call.greeting_done") === 2, "open again");
  assert.equal(tab.greetings().length, 0);

  tab.send({ type: "set", customerLang: "ta" });
  await until(() => worker.count("call.greeting_done") === 3, "Tamil greeting");
  assert.equal(tab.greetings().length, 0);

  tab.send({ type: "set", customerLang: "hi" });
  await until(() => worker.count("call.greeting_done") === 4, "back to Hindi");
  assert.equal(tab.greetings().length, 0);
  assert.deepEqual(sessions(), ["hi-en", "hi-te", "ta-te", "hi-te"]);
  assert.deepEqual(worker.storage.local, { ownerLang: "te", voice: "female" }, "no model is stored, and no language for a person not known");

  tab.send({ type: "set", customerLang: "klingon" });
  await sleep(50);
  assert.equal(sessions().length, 4);
});

it("starts a new session for another voice, and keeps the choice", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const voices = () => worker.sent.filter((m) => m.type === "call.start").map((m) => m.stylistGender);

  tab.send({ type: "set", voice: "male" });
  await until(() => worker.count("call.greeting_done") === 2, "open again");
  assert.deepEqual(voices(), ["female", "male"]);
  assert.equal(worker.storage.local.voice, "male");
  assert.equal(tab.last("state")!.voice, "male");

  tab.send({ type: "set", voice: "robot" });
  await sleep(50);
  assert.equal(voices().length, 2);
});

it("switches to the backup translator for this call only", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const models = () => worker.sent.filter((m) => m.type === "call.start").map((m) => m.model);

  tab.send({ type: "set", backup: true });
  await until(() => worker.count("call.greeting_done") === 2, "open again");
  assert.deepEqual(models(), ["sarvam", "gemini-live-1"]);
  assert.equal(tab.last("state")!.backup, true);
  assert.equal("backup" in worker.storage.local, false, "not remembered");
  assert.equal(worker.storage.session.call.backup, true, "kept with the call, in case the worker restarts");

  // Gemini doesn't do Odia, and the next call starts without the backup.
  tab.send({ type: "set", customerLang: "od" });
  await until(() => models().length === 3, "Odia");
  assert.equal(models().at(-1), "sarvam");
  tab.send({ type: "set", customerLang: "hi" });
  await until(() => models().length === 4, "Hindi again");
  assert.equal(models().at(-1), "gemini-live-1");
  tab.send({ type: "call", state: "none", id: null, muted: false });
  tab.send({ type: "call", state: "connected", id: "next", muted: false });
  tab.send({ type: "set", customerLang: "hi", on: true });
  await until(() => models().length === 5, "the next call");
  assert.equal(models().at(-1), "sarvam");
});

it("uses Gemini when Sarvam has no key", async () => {
  const server = await startServer(() => ({ noKey: ["sarvam"] }));
  const { worker, tab } = await startCall(server);
  const last = () => worker.sent.filter((m) => m.type === "call.start").at(-1)!.model;

  await until(() => last() === "gemini-live-1", "moved to Gemini");
  assert.equal(tab.last("state")!.model, "gemini-live-1");
});

it("gives the owner's voice back when the server isn't running, and translates once it is", async () => {
  const server = await startServer();
  await server.stop();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.call("connected");
  await until(() => tab.last("translate")?.on, "translate on");
  await until(() => tab.last("state")!.problem === "Translator isn't running. The customer hears your own voice. Trying again", "problem");
  assert.equal(tab.last("translate")!.on, false);
  assert.deepEqual([tab.last("state")!.on, tab.last("state")!.status], [true, "off"]);
  assert.equal(tab.sinceOn("translate").length, 2, "no flapping");

  await server.start();
  await until(() => worker.count("call.greeting_done"), "a session once the server came back");
  await until(() => tab.last("translate")!.on, "translation back after a few steady seconds");
  assert.equal(tab.last("state")!.problem, null);
});

it("says a line may be lost when the connection drops in the middle of one", async () => {
  // A translation that never comes back, so the line is still on its way when the server goes.
  const server = await startServer(() => ({
    translator: createTranslator({ primary: { name: "stuck", kind: "llm", unavailable: () => null, translate: () => new Promise<string>(() => {}) }, timeoutMs: 60_000 }),
  }));
  const { tab } = await startCall(server);
  const lost = () => tab.of("state").some((s) => s.problem === "Connection dropped. A line may be lost");
  server.hears("stylist", "Hello");
  await sleep(100);
  await server.stop();
  await until(lost, "the owner to be told");
});

it("says nothing about a lost line when the connection drops in a quiet moment", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  await server.stop();
  await until(() => tab.of("state").some((s) => s.status === "connecting"), "the loss to be noticed");
  await sleep(100);
  assert.ok(!tab.of("state").some((s) => String(s.problem).includes("lost")));
});

it("stays off when the owner switches off while the server is gone", async () => {
  const server = await startServer();
  await server.stop();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.call("connected");
  await until(() => tab.last("state")?.problem, "problem");
  tab.send({ type: "set", on: false });
  await until(() => !tab.last("state")!.on, "off");
  await server.start();
  await sleep(400);
  assert.deepEqual([tab.last("translate")!.on, tab.last("state")!.problem, worker.types().length], [false, null, 0]);
});

it("recovers from a short drop without giving the voice back, greeting again or saving up audio", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  server.hears("stylist", "What is the price of this?");
  await until(() => tab.of("voice").some((m) => !m.id.startsWith("greet-") && m.last), "a line");
  await server.stop();
  await until(() => tab.last("state")!.status === "connecting", "connecting");
  for (let i = 0; i < 20; i++) tab.say("customer");
  const chunks = worker.chunks("shopper");
  await server.start();
  await until(() => worker.count("call.start") === 2, "reconnected");
  await sleep(30);
  assert.equal(worker.chunks("shopper"), chunks);
  assert.deepEqual(worker.types().slice(-2), ["call.start", "call.greeting_done"]);
  assert.deepEqual(worker.sent.findLast((m) => m.type === "call.start")!.context, [
    { role: "stylist", lang: "en", text: "What is the price of this?" },
  ]);
  assert.equal(tab.greetings().length, 0);
  assert.equal(tab.sinceOn("translate").some((m) => !m.on), false);
});

it("gives the voice back when the server stays away mid-call", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  await server.stop();
  await until(() => tab.last("state")!.problem === "Translator isn't running. The customer hears your own voice. Trying again", "problem");
  assert.equal(tab.last("translate")!.on, false);
});

it("picks the call up after Chrome restarts the worker, without greeting again", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  // The server's id arrives in a message of its own, which may still be on its way.
  await until(() => worker.storage.session.call?.serverId, "the server's id for the call");
  worker.kill();
  assert.deepEqual(worker.storage.session, {
    call: { id: "call-1", on: true, lang: "hi", serverId: worker.storage.session.call.serverId },
  });

  const next = startWorker(server.port, worker.storage);
  const again = next.open();
  again.autoOn = false; // it was on before the restart
  again.call("connected");
  await until(() => next.count("call.greeting_done"), "picked up");
  assert.equal(next.count("call.greet"), 0);
  assert.deepEqual(again.of("translate"), [{ type: "translate", on: true }], "the own voice never slips out");
  assert.equal(again.of("state").every((m) => m.call), true);
  assert.equal(tab.greetings().length, 0);

  // Another call gets its own session, and nothing about the last one is kept.
  again.call("none", null);
  await until(() => !next.storage.session.call, "forgotten");
  again.autoOn = true;
  again.call("connected", "call-2");
  await until(() => next.count("call.start") === 2, "a session for the next call");
  assert.equal(next.count("call.greet"), 0);
});

it("remembers across a worker restart that the owner switched off", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  tab.send({ type: "set", on: false });
  await until(() => worker.storage.session.call.on === false, "saved");
  worker.kill();
  const next = startWorker(server.port, worker.storage);
  const again = next.open();
  again.autoOn = false;
  again.call("connected");
  await sleep(100);
  assert.deepEqual([again.last("translate")!.on, again.last("state")!.on, next.sent.length], [false, false, 0]);

  // Switched on while the worker was down: relay.js sends the choice before the call.
  next.kill();
  const third = startWorker(server.port, worker.storage);
  const later = third.open();
  later.autoOn = false;
  later.send({ type: "set", on: true });
  later.call("connected");
  await until(() => third.count("call.greeting_done"), "on again");
  assert.equal(third.count("call.greet"), 0);
});

it("reconnects on purpose before the 55th minute, between two lines", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  await sleep(50);
  worker.after(50 * MINUTE);
  await until(() => worker.count("call.start") === 2, "new session");
  assert.equal(worker.sockets.size, 2);
  assert.equal(tab.greetings().length, 0);
  assert.equal(tab.sinceOn("translate").some((m) => !m.on), false);
});

it("says so when the customer isn't heard at all, and stops saying so when they are", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  const talking = setInterval(() => tab.say("owner"), 50);
  cleanups.push(() => clearInterval(talking));
  await until(() => tab.last("state")!.problem === "Can't hear the customer", "problem");
  assert.equal(tab.last("translate")!.on, true);
  tab.say("customer");
  await until(() => tab.last("state")!.problem === null, "cleared");
});

it("gives the voice back when the speech service is down", async () => {
  const listeners: Array<(e: SttEvent) => void> = [];
  const server = await startServer(() => ({
    stt: {
      openStream({ onEvent }) {
        listeners.push(onEvent);
        return { sendAudio() {}, flush() {}, close() {} };
      },
    },
  }));
  const { tab } = await startCall(server);
  listeners[0]!({ type: "reconnecting", direction: "stylist" });
  await sleep(30);
  assert.equal(tab.last("translate")!.on, true, "one drop is normal");
  for (let i = 0; i < 3; i++) listeners[0]!({ type: "reconnecting", direction: "stylist" });
  await until(() => tab.last("state")!.problem === "Speech service isn't working", "problem");
  assert.equal(tab.last("translate")!.on, false);
});

it("gives the voice back after three lines in a row that didn't reach the customer", async () => {
  const server = await startServer(() => ({
    tts: {
      synthesize() {
        throw new Error("down");
      },
    },
  }));
  const { tab } = await startCall(server);
  for (const line of ["What is the price of this?", "The price is ₹18,500 today."]) {
    server.hears("stylist", line);
    await sleep(80);
  }
  assert.equal(tab.last("state")!.problem, "Not translated. Say it another way");
  assert.equal(tab.last("translate")!.on, true);
  server.hears("stylist", "Shall I send it to you tomorrow?");
  await until(() => tab.last("state")!.problem === "Translation isn't working", "problem");
  assert.equal(tab.last("translate")!.on, false);
});

for (const [status, says] of [[402, "Translation credit is used up. Tell whoever set this up"], [403, "The translation key doesn't work. Tell whoever set this up"]] as const) {
  it(`gives the voice back and says "${says}" on a ${status}`, async () => {
    const server = await startServer(() => ({
      tts: {
        synthesize() {
          throw new Error(`Sarvam TTS HTTP ${status}`);
        },
      },
    }));
    const { tab } = await startCall(server);
    server.hears("stylist", "The price is ₹18,500.");
    await until(() => tab.last("state")!.problem === says, "problem");
    assert.equal(tab.last("translate")!.on, false);
  });
}

it("shows the call in a pop-out window and takes the switch from there", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const popout = worker.open("popout");
  await until(() => popout.last("state")?.call, "state in the pop-out");
  assert.equal(tab.last("state")!.popout, true);
  popout.call("none", null); // its own page has no call
  tab.send({ type: "level", value: 0.5 });
  await until(() => popout.last("level")?.value === 0.5, "level");
  assert.equal(popout.of("voice").length + popout.of("translate").length, 0);
  popout.send({ type: "set", on: false });
  await until(() => tab.last("translate")!.on === false, "off");
  popout.close();
  await until(() => tab.last("state")!.popout === false, "pop-out closed");
});

it("shows what the call has cost, through a change of language, and nothing on the next call", async () => {
  const charge: Array<((cost: { inr?: number; usd?: number }) => void) | undefined> = [];
  const server = await startServer((mock) => ({
    stt: { openStream: (o) => (charge.push(o.onCost), mock.stt.openStream(o)) },
  }));
  const { worker, tab } = await startCall(server);
  assert.equal(tab.last("state")!.cost, null);
  charge.at(-1)!({ inr: 1.5 });
  await until(() => tab.last("state")!.cost?.inr === 1.5, "the first part");

  tab.send({ type: "set", customerLang: "ta" });
  await until(() => worker.count("call.greeting_done") === 2 && charge.length === 4, "Tamil");
  charge.at(-1)!({ inr: 1, usd: 0.25 });
  await until(() => tab.last("state")!.cost?.usd === 0.25, "the second part");
  assert.deepEqual(tab.last("state")!.cost, { inr: 2.5, usd: 0.25 });

  tab.call("none", null);
  tab.call("connected", "another");
  await until(() => tab.last("state")!.call && tab.last("state")!.cost === null, "the next call");
});

it("asks a translator on this computer how it is doing, and warns when it is slow", async () => {
  let slow = false;
  const server = await startServer(() => ({
    computer: () => ({ memory: { used: 1, total: 2 }, cpu: 3, disk: { used: 4, free: 5 }, downloads: [], lineMs: 300, slow }),
  }));
  const { worker, tab } = await startCall(server);
  await until(() => tab.last("state")!.computer?.lineMs === 300, "the first report");
  assert.equal(tab.last("state")!.problem, null);
  slow = true;
  await until(() => tab.last("state")!.problem === "This computer is busy. Translation is slow", "the warning");
  slow = false;
  await until(() => tab.last("state")!.problem === null, "the warning going");
  tab.send({ type: "set", on: false });
  await until(() => tab.last("state")!.computer === null, "nothing once off");
  assert.ok(worker.count("computer.status") > 1);
});

it("starts every call with translation off: no greeting, nothing sent, until the owner switches it on", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.autoOn = false;
  tab.call("connected");
  for (let i = 0; i < 5; i++) {
    tab.say("customer");
    tab.say("owner");
  }
  await sleep(150);
  assert.deepEqual(worker.types(), [], "nothing reaches the server");
  assert.equal(tab.greetings().length, 0);
  assert.equal(tab.of("translate").some((m) => m.on), false);
  assert.equal(tab.last("state")!.on, false);

  tab.send({ type: "set", on: true });
  await until(() => worker.count("call.greeting_done"), "greeting once switched on");
  assert.equal(tab.greetings().length, 0);
});

it("handles one call at a time across two WhatsApp tabs", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const second = worker.open();
  second.call("connected", "call-2");
  await sleep(100);
  assert.equal(second.last("translate")!.on, false);
  assert.equal(second.last("state")!.call, false);
  second.say("customer");
  second.send({ type: "set", on: false });
  await sleep(30);
  assert.equal(worker.chunks("shopper"), 0);
  assert.equal(tab.last("translate")!.on, true);

  tab.close(); // the tab is gone: its session ends and the other call takes over, still off
  await sleep(50);
  assert.equal(second.last("translate")!.on, false, "the other call starts with translation off");
  second.send({ type: "set", on: true });
  await until(() => second.last("translate")!.on, "second call");
  assert.ok(worker.count("call.end"));
  await until(() => worker.count("call.greeting_done") === 2, "its own session");
});

it("does nothing outside calls", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.call("none", null);
  await sleep(50);
  assert.equal(worker.sockets.size, 0);
  assert.equal(tab.last("translate")!.on, false);
  assert.equal(tab.last("state")!.call, false);
});

it("gives the voice back when the server keeps crashing", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  let crashing = true;
  const crash = (async () => {
    while (crashing) {
      await sleep(150); // 1.5 s for the worker
      await server.stop();
      await server.start();
    }
  })();
  await until(() => tab.last("state")!.problem === "Translator isn't running. The customer hears your own voice. Trying again", "problem");
  assert.equal(tab.last("translate")!.on, false);
  const told = tab.of("translate").length;
  await sleep(600);
  assert.equal(tab.of("translate").length, told, "no flapping");
  crashing = false;
  await crash;
  await until(() => tab.last("translate")!.on, "back by itself");
});

it("translates the customer after a worker restart, also when the server was restarted without knowing", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  worker.kill();
  const next = startWorker(server.port, worker.storage);
  const again = next.open();
  again.call("connected");
  await until(() => next.count("call.greeting_done"), "picked up");
  await sleep(50);
  server.hears("shopper", "नमस्ते जी, आवाज़ आ रही है?");
  await until(() => again.of("voice").some((m) => m.to === "owner" && m.last), "the customer's line");
  assert.equal(tab.greetings().length + again.greetings().length, 0);

  next.kill();
  delete next.storage.session.call.serverId;
  const third = startWorker(server.port, next.storage);
  const later = third.open();
  later.call("connected");
  await until(() => third.count("call.greeting_done"), "open");
  assert.equal(later.greetings().length, 0);
});

it("says so when WhatsApp has a microphone we can't switch", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  tab.send({ type: "call", state: "connected", id: "call-1", muted: false, raw: true });
  await until(() => !tab.last("translate")!.on, "own voice");
  assert.deepEqual([tab.last("state")!.status, tab.last("state")!.problem], ["off", "Can't use this microphone"]);
  tab.call("connected");
  await until(() => tab.last("translate")!.on, "translating again");
});

it("tells the owner when paused sound loses a line or leaves them silent, also with translation off", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  const alerts = () => tab.of("tick").filter((m) => m.kind === "alert").length;
  const before = alerts();
  tab.send({ type: "voice-lost" });
  tab.send({ type: "voice-lost" });
  await until(() => tab.last("state")!.problem === "Sound paused. A line may be lost", "the note");
  assert.equal(alerts(), before + 1, "one sound for one pause");

  tab.send({ type: "set", on: false });
  tab.send({ type: "call", state: "connected", id: "call-1", muted: false, raw: false, stuck: true });
  await until(() => tab.last("state")!.problem === "Your mic stopped. End the call and call again", "the warning");
  assert.equal(alerts(), before + 2);
  tab.send({ type: "call", state: "connected", id: "call-1", muted: false, raw: false, stuck: false });
  await until(() => tab.last("state")!.problem === null, "gone once it works");
});

it("gives a second drop the same patience as the first", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  await sleep(450);
  for (let i = 1; i <= 2; i++) {
    for (const s of worker.sockets) s.close();
    await until(() => worker.count("call.start") === i + 1, "reconnected");
    await sleep(450); // 4.5 s for the worker
  }
  assert.equal(tab.sinceOn("translate").some((m) => !m.on), false);
});

it("tells the owner when a line is left out as an echo", async () => {
  const played = "यह साड़ी कांचीपुरम की शुद्ध रेशम है";
  const server = await startServer(() => ({
    translator: {
      translate: async (r) => ({
        sourceText: r.text, translatedText: played, displayText: played, numbers: [], flags: [], durationMs: 1, fallbackUsed: false,
      }),
    },
  }));
  const { tab } = await startCall(server);
  server.hears("stylist", "This saree is pure silk from Kanchipuram");
  await until(() => tab.of("voice").some((m) => m.to === "customer"), "the line");
  server.hears("shopper", played);
  await until(() => tab.last("state")!.problem === "Skipped an echo", "the note");
  assert.equal(tab.of("voice").some((m) => m.to === "owner"), false);
  for (let i = 0; i < 20; i++, await sleep(50)) for (const who of ["owner", "customer"] as const) tab.say(who);
  assert.equal(tab.last("state")!.problem, null, "the note goes away");
});

it("does not forward owner audio when mute is unknown or true", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  for (const muted of [undefined, null, true]) {
    tab.send({ type: "call", state: "connected", id: "call-1", muted });
    tab.say("owner");
  }
  await sleep(50);
  assert.equal(worker.chunks("stylist"), 0);
  assert.match(tab.last("state")!.problem, /muted or unavailable/);
  tab.send({ type: "call", state: "connected", id: "call-1", muted: false });
  tab.say("owner");
  await until(() => worker.chunks("stylist"), "unmuted owner audio");
});

it("does not carry translation between unidentified calls in different tabs", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const first = worker.open();
  first.call("connected", null);
  await until(() => first.last("translate")?.on, "first call on");
  const second = worker.open();
  second.autoOn = false;
  second.call("connected", null);
  first.close();
  await until(() => second.last("state")?.call, "second call selected");
  assert.equal(second.last("translate")?.on, false);
});

it("isolates audio across seeded call lifecycles", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  let seed = 0x324abc;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  let checks = 0;
  for (let cycle = 0; cycle < 12; cycle++) {
    const active = worker.open();
    const other = worker.open();
    active.autoOn = false;
    other.autoOn = false;
    active.call("connected", `seed-${cycle}`);
    other.call("connected", `other-${cycle}`);
    const on = random() > 0.35;
    const muted = random() > 0.5;
    active.send({ type: "call", state: "connected", id: `seed-${cycle}`, muted });
    if (on) {
      active.send({ type: "set", on: true });
      await until(() => active.last("state")?.status === "live", "seeded call live");
    }
    if (on) {
      const start = worker.sent.length;
      active.say("owner");
      active.say("customer");
      await Promise.resolve();
      const forwarded = worker.sent.slice(start).filter(m => m.type === "audio.chunk").map(m => m.direction);
      assert.deepEqual(forwarded, muted ? ["shopper"] : ["stylist", "shopper"], "only eligible speakers get through");
    }
    const before = worker.sent.length;
    other.say("owner");
    other.say("customer");
    if (!on || muted) active.say("owner");
    if (!on) active.say("customer");
    await Promise.resolve(); // fromRelay runs in a promise callback
    assert.equal(worker.sent.slice(before).filter((m) => m.type === "audio.chunk").length, 0, `cycle ${cycle}: inactive, off or muted audio`);
    checks++;
    active.call("none", null);
    const ended = worker.sent.length;
    active.say("owner");
    active.say("customer");
    await Promise.resolve();
    assert.equal(worker.sent.slice(ended).filter((m) => m.type === "audio.chunk").length, 0, `cycle ${cycle}: ended call`);
    checks++;
    other.close();
    active.close();
  }
  assert.equal(checks, 24);
});

it("says translation is off on a call that comes back after a second one", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  const before = tab.of("tick").length;
  tab.call("none", null); // the page says the first is gone before it reports the second
  tab.call("connected", "call-2");
  await until(() => tab.last("translate")!.on === false, "off on the second call");
  assert.equal(tab.of("tick").length, before, "a new call is off without a word");
  tab.call("none", null);
  tab.call("connected", "call-1");
  await until(() => tab.last("state")!.problem === "Translation is off. Tap Translate", "notice");
  assert.equal(tab.last("translate")!.on, false);
  assert.equal(tab.of("tick").length, before + 1);
  tab.send({ type: "set", on: true });
  await until(() => tab.last("state")!.problem !== "Translation is off. Tap Translate" && tab.last("translate")!.on, "on again");
});

it("says nothing on coming back to a call the owner had switched off", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  tab.send({ type: "set", on: false });
  await until(() => tab.last("translate")!.on === false, "off");
  const before = tab.of("tick").length;
  tab.call("none", null); // the page says the first is gone before it reports the second
  tab.call("connected", "call-2");
  tab.call("none", null);
  tab.call("connected", "call-1");
  await sleep(100);
  assert.equal(tab.last("state")!.problem, null);
  assert.equal(tab.of("tick").length, before);
});

it("says so when the owner's microphone stops sending, not while they are muted", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  const talking = setInterval(() => tab.say("customer"), 50);
  cleanups.push(() => clearInterval(talking));
  tab.send({ type: "call", state: "connected", id: "call-1", muted: true });
  await sleep(900);
  assert.equal(tab.last("state")!.problem, "Your microphone is muted or unavailable");
  assert.equal(tab.of("tick").some((m) => m.kind === "alert"), false);
  tab.send({ type: "call", state: "connected", id: "call-1", muted: false });
  await sleep(50);
  assert.equal(tab.last("state")!.problem, null);
  await until(() => tab.last("state")!.problem === "Can't hear your microphone", "problem");
  assert.ok(tab.of("tick").some((m) => m.kind === "alert"));
  tab.say("owner");
  await until(() => tab.last("state")!.problem === null, "cleared");
});

/** Both microphones on a call send sound all the time. */
function keepsSending(tab: Relay) {
  const timer = setInterval(() => { tab.say("customer"); tab.say("owner"); }, 50);
  cleanups.push(() => clearInterval(timer));
}

it("tells a muted owner that the customer hasn't heard their last line yet", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  keepsSending(tab);
  server.hears("stylist", "This saree is pure silk");
  tab.send({ type: "call", state: "connected", id: "call-1", muted: true });
  await until(() => tab.last("state")!.problem === "Unmute. The customer has not heard your last words", "the note");
  tab.send({ type: "call", state: "connected", id: "call-1", muted: false });
  await until(() => tab.last("state")!.problem === null, "cleared");
});

it("waits with its planned reconnect until nobody is speaking", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const talking = setInterval(() => tab.send({ type: "level", value: 0.7 }), 30);
  cleanups.push(() => clearInterval(talking));
  await sleep(50);
  worker.after(50 * MINUTE);
  await sleep(600);
  assert.equal(worker.count("call.start"), 1);
  clearInterval(talking);
  await until(() => worker.count("call.start") === 2, "new session");
});

it("says to update when the program refuses the start of a call, and shrugs off any later refusal", async () => {
  const { WebSocketServer } = await import("ws");
  for (const starts of [false, true]) {
    const old = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => old.once("listening", r));
    cleanups.push(() => new Promise((r) => { old.clients.forEach((c) => c.terminate()); old.close(r); }));
    old.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "session.ready" }));
      ws.on("message", (data) => {
        const { type } = JSON.parse(data.toString());
        if (type !== "call.start") return;
        if (starts) ws.send(JSON.stringify({ type: "state", callId: "c1", status: "listening" }));
        ws.send(JSON.stringify({ type: "notice", code: "invalid_message" }));
      });
    });
    const worker = startWorker(() => (old.address() as { port: number }).port);
    const tab = worker.open();
    tab.call("connected");
    await until(() => worker.count("call.start"), "start");
    await sleep(60);
    assert.equal(tab.last("state")!.problem, starts ? null : "Update the translator");
    assert.equal(tab.last("translate")!.on, starts);
  }
});

it("a client's copy that isn't set up opens setup, and never uses a translator on this computer", async () => {
  const worker = startWorker(() => 0, noStorage(), "wss://translator.example/ws");
  const tab = worker.open();
  await until(() => tab.last("hello"), "hello");
  tab.call("connected");
  await until(() => tab.last("state")?.problem === "Finish setting up translation", "why it is off");
  assert.deepEqual(worker.openedTabs, ["chrome-extension://id/setup.html"]);
  assert.equal(worker.sockets.size, 0);
  assert.equal(tab.of("translate").some((m) => m.on), false, "the owner's own voice stays");
});

it("turns translation off when hosted settings change and does not restore it after restart", async () => {
  const server = await startServer();
  const storage = noStorage();
  const { worker, tab } = await startCall(server, storage);
  server.hears("stylist", "The price is ₹18,500.");
  await until(() => tab.last("state")?.lines.length, "prior context");
  worker.changeHosted(null);
  await until(() => tab.last("translate")?.on === false, "translation off");
  assert.equal(storage.session.call?.on, false);
  const before = worker.count("audio.chunk");
  tab.say("owner");
  tab.say("customer");
  assert.equal(worker.count("audio.chunk"), before);
  tab.send({ type: "set", on: true });
  await until(() => worker.count("call.start") === 2, "explicit restart");
  const start = worker.sent.findLast(m => m.type === "call.start")!;
  assert.deepEqual(start.context, []);
  assert.equal(start.parentCallId, undefined);
  worker.changeHosted(null);
  worker.kill();
  const restarted = startWorker(server.port, storage);
  const again = restarted.open();
  again.autoOn = false;
  again.call("connected");
  await until(() => again.last("translate"), "restart state");
  assert.equal(again.last("translate")!.on, false);
});

it("does not restore an enabled call when hosted settings change during startup", async () => {
  const server = await startServer();
  const storage = noStorage();
  storage.session.call = { id: "call-1", on: true };
  const worker = startWorker(server.port, storage, undefined, true);
  const tab = worker.open();
  tab.autoOn = false;
  tab.call("connected");
  await until(() => tab.last("translate"), "startup state");
  assert.equal(tab.last("translate")!.on, false);
  assert.equal(worker.count("call.start"), 0);
});

it("defers planned reconnect until queued playback ends on the right side", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  tab.playsVoices = false;
  server.hears("stylist", "The price is ₹18,500.");
  const last = await until(() => tab.of("voice").find(m => m.last), "last chunk");
  await sleep(50);
  worker.after(50 * MINUTE);
  tab.send({ type: "voice-end", to: "owner", id: last.id });
  await sleep(50);
  assert.equal(worker.count("call.start"), 1);
  tab.send({ type: "voice-end", to: "customer", id: last.id });
  await until(() => worker.count("call.start") === 2, "reconnect after playback");
});

it("advertises tiers and blocks a competing desktop call before opening workers", async () => {
  const liveModels: string[] = [];
  const server = await startServer(() => ({
    tiers: true,
    live: {
      supports: () => true,
      open(options) {
        liveModels.push(options.model!);
        return { sendAudio() {}, close() {} };
      },
    },
  }));
  const { worker, tab } = await startCall(server);
  assert.equal(tab.last("state")!.tiers, true);
  assert.equal(worker.sent.find(m => m.type === "call.start")?.model, "sarvam");
  const second = startWorker(server.port).open();
  second.call("connected");
  await until(() => second.last("state")?.problem === "Another call is active", "competing call refused");
  assert.equal(server.opened(), 2);
  tab.send({ type: "set", backup: true });
  await until(() => liveModels.length === 2, "Premium opened");
  assert.deepEqual(liveModels, ["gemini-live-1", "gemini-live-1"]);
  assert.equal(server.opened(), 2);
});

const asha = { id: "919800000001@c.us", name: "Asha", group: false, video: false };
const withPeer = (peer: Msg, id: string) => ({ type: "call", state: "connected", id, muted: false, peer });

it("asks each person's language once, and never carries one over to someone else", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.autoOn = false;
  tab.send(withPeer(asha, "a"));
  await until(() => tab.last("state")?.person === "Asha", "who it is");
  assert.deepEqual([tab.last("state")!.customerLang, tab.last("state")!.askOwn], [null, true]);
  // Without a language nothing is switched on.
  for (const fn of tab.toWorker) fn({ type: "set", on: true });
  await sleep(50);
  assert.deepEqual([tab.last("state")!.on, worker.sockets.size], [false, 0]);

  tab.send({ type: "set", customerLang: "ta", on: true });
  await until(() => worker.count("call.greeting_done"), "translating");
  assert.equal(Object.values(worker.storage.local.noteLangs)[0], "ta");
  assert.equal(worker.storage.local.ownerLang, "en", "not asked again");
  assert.equal(JSON.stringify(worker.storage.local).includes("9198"), false, "the number itself is not kept");

  tab.send(withPeer({ ...asha, id: "919800000002@c.us", name: "+91 98000 00002" }, "b"));
  await until(() => tab.last("state")!.customerLang === null && !tab.last("state")!.on, "someone else is asked");
  assert.equal(tab.last("state")!.person, "", "a bare number is no name");

  tab.send(withPeer(asha, "c"));
  await until(() => tab.last("state")!.customerLang === "ta", "remembered");
  assert.equal(tab.last("state")!.on, false, "and still starts off");
});

it("remembers nothing for a group, and keeps subtitles off a video call until asked", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.autoOn = false;
  tab.send(withPeer({ id: "1@g.us", name: "Family", group: true, video: true }, "g"));
  await until(() => tab.last("state")?.video, "a video call");
  assert.deepEqual([tab.last("state")!.captions, tab.last("state")!.person, tab.last("state")!.known], [false, "", false]);
  tab.send({ type: "set", customerLang: "hi", on: true });
  await until(() => worker.count("call.greeting_done"), "translating");
  assert.equal(worker.sent.find((m) => m.type === "call.start")!.captions, false);
  tab.send({ type: "set", captions: true });
  await until(() => tab.last("state")!.captions, "shown");
  assert.equal(worker.storage.local.noteLangs, undefined);
  assert.equal(worker.storage.local.captions, undefined, "the choice for voice calls is untouched");
});
